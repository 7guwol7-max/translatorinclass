// 자동 업데이트의 순서를 정한다: 켤 때 확인 → 수업이 아닐 때 받기 → 닫을 때 설치.
// 실제로 받고 설치하는 일은 UpdateEngine(update-engine.ts)이 한다.
import type { UpdateStatus } from '../shared/types';

export interface UpdateEngine {
  /** 지금보다 새 버전이 있으면 그 번호 */
  check(): Promise<string | null>;
  download(onPercent: (percent: number) => void): { done: Promise<void>; cancel(): void };
  /** 받아 둔 새 버전을 프로그램이 끝날 때 저절로 설치할지 */
  installOnQuit(on: boolean): void;
  /** 지금 끝내고 설치한 뒤 다시 켠다 */
  installNow(): void;
}

/** 설치를 맡긴 기록. 다시 켰는데도 옛 버전이면 설치가 되지 않은 것이다 */
export interface InstallRecord {
  version: string;
  tries: number;
  at: number;
}

export interface InstallRecordStore {
  load(): InstallRecord | null;
  save(record: InstallRecord | null): void;
}

export interface UpdateDeps {
  /** null 이면 업데이트를 쓸 수 없는 실행(개발 중) */
  engine: UpdateEngine | null;
  current: string;
  /** 설치 없이 압축만 풀어 쓰는 판: 바꿔 넣을 수 없어 알려 주기만 한다 */
  portable: boolean;
  /** 자동 업데이트 설정 */
  auto(): boolean;
  /** 수업 중 */
  busy(): boolean;
  record: InstallRecordStore;
  onStatus(status: UpdateStatus): void;
}

const FIRST_CHECK_MS = 5_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
/** 확인하거나 받지 못했을 때 */
const RETRY_MS = 30 * 60_000;
/** 수업을 끝낸 뒤 마지막 자막이 나올 시간을 두고 받는다 */
const AFTER_CLASS_MS = 8_000;
/** 같은 버전을 이만큼 맡겨도 설치되지 않으면 직접 받도록 안내한다 (백신·보안 프로그램이 막는 PC) */
const MAX_TRIES = 2;

/** a 가 b 보다 새 버전인지 (1.2.3 모양만) */
export function isNewer(a: string, b: string): boolean {
  const nums = (v: string) => v.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export class UpdateManager {
  private state: UpdateStatus;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private job: { cancel(): void } | null = null;
  /** 앞서 그만둔 받기가 완전히 끝났는지 */
  private settled: Promise<unknown> = Promise.resolve();
  /** 선생님이 직접 누른 확인인지 (자동 업데이트를 꺼 두었어도 받는다) */
  private manual = false;
  lastError = '';

  constructor(private readonly deps: UpdateDeps) {
    this.state = { phase: deps.engine ? 'idle' : 'off', version: '', percent: 0 };
    const record = deps.record.load();
    if (record && !isNewer(record.version, deps.current)) deps.record.save(null); // 잘 설치됐다
  }

  status(): UpdateStatus {
    return this.state;
  }

  start(): void {
    if (this.deps.engine) this.schedule(FIRST_CHECK_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.job?.cancel();
    this.job = null;
  }

  async check(manual = false): Promise<void> {
    const { engine, record, current } = this.deps;
    if (!engine || ['checking', 'downloading', 'ready'].includes(this.state.phase)) return;
    this.manual = manual;
    this.set({ phase: 'checking', version: '', percent: 0 });
    this.schedule(CHECK_EVERY_MS);
    let version: string | null;
    try {
      version = await engine.check();
    } catch (error) {
      this.failed(error);
      return;
    }
    if (!version || !isNewer(version, current)) {
      this.set({ phase: 'latest', version: '', percent: 0 });
      return;
    }
    if (this.deps.portable) {
      this.set({ phase: 'manual', version, percent: 0, reason: 'portable' });
      return;
    }
    const last = record.load();
    if (!manual && last?.version === version && last.tries >= MAX_TRIES) {
      this.set({ phase: 'manual', version, percent: 0, reason: 'failed' });
      return;
    }
    await this.download(version);
  }

  /** 수업을 시작했다: 받던 것을 멈춰 인터넷을 자막에 양보한다 */
  classStarted(): void {
    if (this.state.phase !== 'downloading') return;
    const { version } = this.state;
    this.cancel();
    this.set({ phase: 'waiting', version, percent: 0 });
  }

  classEnded(): void {
    if (this.state.phase === 'waiting') this.schedule(AFTER_CLASS_MS);
  }

  /** 자동 업데이트 설정을 바꿨다 */
  autoChanged(): void {
    const { engine } = this.deps;
    if (!engine) return;
    const on = this.deps.auto();
    const { phase } = this.state;
    if (phase === 'ready') engine.installOnQuit(on);
    else if (on && !['checking', 'downloading', 'waiting'].includes(phase)) void this.check();
    else if (!on && !this.manual && (phase === 'downloading' || phase === 'waiting')) {
      this.cancel();
      this.set({ phase: 'idle', version: '', percent: 0 });
    }
  }

  /** 지금 설치 (수업 중에는 하지 않는다) */
  installNow(): boolean {
    if (this.state.phase !== 'ready' || this.deps.busy()) return false;
    this.noteInstall();
    this.deps.engine?.installNow();
    return true;
  }

  /** 프로그램이 끝나는 중: 이어서 설치가 시작된다 */
  quitting(): void {
    if (this.state.phase === 'ready' && this.deps.auto()) this.noteInstall();
    this.stop();
  }

  private async download(version: string): Promise<void> {
    const { engine } = this.deps;
    if (!engine) return;
    if (this.deps.busy()) {
      this.set({ phase: 'waiting', version, percent: 0 });
      return;
    }
    this.set({ phase: 'downloading', version, percent: 0 });
    // 그만둔 받기가 아직 정리되는 중이면 끝난 뒤에 새로 받는다
    let cancelled = false;
    let running: ReturnType<UpdateEngine['download']> | null = null;
    const job = {
      cancel: () => {
        cancelled = true;
        running?.cancel();
      },
    };
    this.job = job;
    await this.settled;
    if (cancelled) return;
    running = engine.download((percent) => {
      const next = Math.max(0, Math.min(100, Math.floor(percent)));
      if (this.job === job && next !== this.state.percent) this.set({ phase: 'downloading', version, percent: next });
    });
    this.settled = running.done.catch(() => undefined);
    try {
      await running.done;
    } catch (error) {
      if (this.job === job) {
        this.job = null;
        this.failed(error);
      }
      return;
    }
    if (this.job !== job) return; // 다 받은 바로 그때 수업을 시작했다: 끝난 뒤 다시 확인하면 받아 둔 파일을 쓴다
    this.job = null;
    engine.installOnQuit(this.deps.auto());
    this.set({ phase: 'ready', version, percent: 100 });
  }

  private cancel(): void {
    const job = this.job;
    this.job = null;
    job?.cancel();
  }

  private failed(error: unknown): void {
    this.lastError = error instanceof Error ? `${(error as { code?: string }).code ?? error.name}: ${error.message.split('\n')[0].slice(0, 200)}` : String(error);
    this.set({ phase: 'error', version: '', percent: 0 });
    this.schedule(RETRY_MS);
  }

  private noteInstall(): void {
    const { record } = this.deps;
    const { version } = this.state;
    const last = record.load();
    record.save({ version, tries: (last?.version === version ? last.tries : 0) + 1, at: Date.now() });
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state.phase === 'waiting') {
        if (this.deps.busy()) return; // 다시 수업을 시작했다. 끝나면 또 부른다
        void this.download(this.state.version);
      } else if (this.deps.auto()) void this.check();
      else this.schedule(CHECK_EVERY_MS);
    }, ms);
  }

  private set(next: UpdateStatus): void {
    this.state = next;
    this.deps.onStatus(next);
  }
}
