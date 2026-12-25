import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateManager, isNewer, type InstallRecord, type UpdateDeps, type UpdateEngine } from '../src/main/update';
import { sanitizeSettings } from '../src/main/settings';
import { updateView } from '../src/renderer/control/update';
import { DEFAULT_SETTINGS, type UpdateStatus } from '../src/shared/types';

const HOUR = 60 * 60_000;

function setup(opts: Partial<{ latest: string | null; current: string; portable: boolean; auto: boolean; record: InstallRecord | null; engine: null }> = {}) {
  const world = {
    latest: opts.latest === undefined ? '0.9.1' : opts.latest,
    auto: opts.auto ?? true,
    busy: false,
    record: opts.record ?? null as InstallRecord | null,
    fail: null as Error | null,
    checks: 0,
    installs: 0,
    onQuit: false,
    seen: [] as UpdateStatus[],
    downloads: [] as { finish(): void; fail(e: Error): void; percent(p: number): void; cancelled: boolean }[],
  };
  const engine: UpdateEngine = {
    check: async () => {
      world.checks++;
      if (world.fail) throw world.fail;
      return world.latest;
    },
    download: (onPercent) => {
      let finish!: () => void;
      let fail!: (e: Error) => void;
      const done = new Promise<void>((res, rej) => {
        finish = res;
        fail = rej;
      });
      const d = { finish, fail, percent: onPercent, cancelled: false };
      world.downloads.push(d);
      return {
        done,
        cancel: () => {
          d.cancelled = true;
          fail(new Error('cancelled'));
        },
      };
    },
    installOnQuit: (on) => {
      world.onQuit = on;
    },
    installNow: () => {
      world.installs++;
    },
  };
  const deps: UpdateDeps = {
    engine: opts.engine === null ? null : engine,
    current: opts.current ?? '0.9.0',
    portable: opts.portable ?? false,
    auto: () => world.auto,
    busy: () => world.busy,
    record: { load: () => world.record, save: (r) => void (world.record = r) },
    onStatus: (s) => world.seen.push(s),
  };
  return { world, manager: new UpdateManager(deps) };
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('자동 업데이트', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('버전 번호를 숫자로 견준다', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true);
    expect(isNewer('1.0.0', '0.99.0')).toBe(true);
    expect(isNewer('0.9.0', '0.9.0')).toBe(false);
    expect(isNewer('0.8.9', '0.9.0')).toBe(false);
  });

  it('켜고 나서 확인하고, 받은 뒤 닫으면 설치한다', async () => {
    const { world, manager } = setup();
    manager.start();
    await wait(4_000);
    expect(world.checks).toBe(0); // 켜자마자는 하지 않는다
    await wait(2_000);
    expect(manager.status()).toMatchObject({ phase: 'downloading', version: '0.9.1' });
    world.downloads[0].percent(41.7);
    expect(manager.status().percent).toBe(41);
    world.downloads[0].finish();
    await wait(0);
    expect(manager.status()).toMatchObject({ phase: 'ready', version: '0.9.1' });
    expect(world.onQuit).toBe(true);
    manager.quitting();
    expect(world.record).toMatchObject({ version: '0.9.1', tries: 1 });
  });

  it('최신이면 받지 않고 6시간마다 다시 본다', async () => {
    const { world, manager } = setup({ latest: null });
    manager.start();
    await wait(6_000);
    expect(manager.status().phase).toBe('latest');
    await wait(6 * HOUR);
    expect(world.checks).toBe(2);
    expect(world.downloads).toHaveLength(0);
  });

  it('더 낮은 버전으로는 바꾸지 않는다', async () => {
    const { world, manager } = setup({ latest: '0.8.0' });
    await manager.check(true);
    expect(manager.status().phase).toBe('latest');
    expect(world.downloads).toHaveLength(0);
  });

  it('수업 중에는 받지 않고, 끝나면 받는다', async () => {
    const { world, manager } = setup();
    manager.start();
    world.busy = true;
    manager.classStarted();
    await wait(6_000);
    expect(manager.status()).toMatchObject({ phase: 'waiting', version: '0.9.1' });
    await wait(7 * HOUR);
    expect(world.downloads).toHaveLength(0);
    world.busy = false;
    manager.classEnded();
    await wait(5_000);
    expect(world.downloads).toHaveLength(0); // 마지막 자막이 나올 시간을 둔다
    await wait(4_000);
    expect(manager.status().phase).toBe('downloading');
  });

  it('받는 중에 수업을 시작하면 멈췄다가, 끝나면 다시 받는다', async () => {
    const { world, manager } = setup();
    void manager.check();
    await wait(0);
    world.busy = true;
    manager.classStarted();
    await wait(0);
    expect(world.downloads[0].cancelled).toBe(true);
    expect(manager.status().phase).toBe('waiting'); // 오류로 보이지 않는다
    world.busy = false;
    manager.classEnded();
    await wait(3_000);
    world.busy = true; // 곧바로 다시 수업을 시작했다
    manager.classStarted();
    await wait(60_000);
    expect(world.downloads).toHaveLength(1);
    world.busy = false;
    manager.classEnded();
    await wait(9_000);
    world.downloads[1].finish();
    await wait(0);
    expect(manager.status().phase).toBe('ready');
  });

  it('수업 중에는 지금 설치를 하지 않는다', async () => {
    const { world, manager } = setup();
    void manager.check();
    await wait(0);
    world.downloads[0].finish();
    await wait(0);
    world.busy = true;
    expect(manager.installNow()).toBe(false);
    expect(world.installs).toBe(0);
    expect(world.record).toBeNull();
    world.busy = false;
    expect(manager.installNow()).toBe(true);
    expect(world.installs).toBe(1);
    expect(world.record).toMatchObject({ version: '0.9.1', tries: 1 });
  });

  it('두 번 맡겨도 옛 버전이면 직접 받도록 알리고, 확인을 누르면 다시 해 본다', async () => {
    const { world, manager } = setup({ record: { version: '0.9.1', tries: 2, at: 0 } });
    manager.start();
    await wait(6_000);
    expect(manager.status()).toEqual({ phase: 'manual', version: '0.9.1', percent: 0, reason: 'failed' });
    expect(world.downloads).toHaveLength(0);
    void manager.check(true);
    await wait(0);
    expect(manager.status().phase).toBe('downloading');
  });

  it('한 번 실패한 것은 다시 받고, 더 새 버전이 나오면 처음부터 센다', async () => {
    const { world, manager } = setup({ latest: '0.9.2', record: { version: '0.9.1', tries: 2, at: 0 } });
    void manager.check();
    await wait(0);
    world.downloads[0].finish();
    await wait(0);
    manager.quitting();
    expect(world.record).toMatchObject({ version: '0.9.2', tries: 1 });
  });

  it('새 버전으로 켜지면 설치 기록을 지운다', () => {
    const { world } = setup({ current: '0.9.1', record: { version: '0.9.1', tries: 1, at: 0 } });
    expect(world.record).toBeNull();
  });

  it('압축판은 알려 주기만 한다', async () => {
    const { world, manager } = setup({ portable: true });
    await manager.check();
    expect(manager.status()).toMatchObject({ phase: 'manual', reason: 'portable', version: '0.9.1' });
    expect(world.downloads).toHaveLength(0);
  });

  it('인터넷이 막히면 오류로 두고 30분 뒤 다시 본다', async () => {
    const { world, manager } = setup();
    world.fail = Object.assign(new Error('net::ERR_CONNECTION_REFUSED\n자세히'), { code: 'ECONN' });
    manager.start();
    await wait(6_000);
    expect(manager.status().phase).toBe('error');
    expect(manager.lastError).toBe('ECONN: net::ERR_CONNECTION_REFUSED');
    world.fail = null;
    await wait(31 * 60_000);
    expect(manager.status().phase).toBe('downloading');
    world.downloads[0].fail(new Error('끊김'));
    await wait(0);
    expect(manager.status().phase).toBe('error');
    await wait(31 * 60_000);
    expect(world.downloads).toHaveLength(2);
  });

  it('자동 업데이트를 끄면 찾지도, 닫을 때 설치하지도 않는다. 확인을 누르면 받는다', async () => {
    const { world, manager } = setup({ auto: false });
    manager.start();
    await wait(7 * HOUR);
    expect(world.checks).toBe(0);
    void manager.check(true);
    await wait(0);
    world.downloads[0].finish();
    await wait(0);
    expect(manager.status().phase).toBe('ready');
    expect(world.onQuit).toBe(false);
    manager.quitting();
    expect(world.record).toBeNull();
  });

  it('설정을 바꾸면 바로 따른다', async () => {
    const { world, manager } = setup({ auto: false });
    world.auto = true;
    manager.autoChanged();
    await wait(0);
    expect(manager.status().phase).toBe('downloading');
    world.auto = false;
    manager.autoChanged();
    await wait(0);
    expect(world.downloads[0].cancelled).toBe(true);
    expect(manager.status().phase).toBe('idle');
    world.auto = true;
    manager.autoChanged();
    await wait(0);
    world.downloads[1].finish();
    await wait(0);
    expect(world.onQuit).toBe(true);
    world.auto = false;
    manager.autoChanged();
    expect(world.onQuit).toBe(false);
  });

  it('개발용 실행에서는 아무것도 하지 않는다', async () => {
    const { world, manager } = setup({ engine: null });
    manager.start();
    await manager.check(true);
    await wait(7 * HOUR);
    expect(manager.status().phase).toBe('off');
    expect(world.checks).toBe(0);
  });

  it('설정: 기본은 켜짐, 켜고 끈 값만 받는다', () => {
    expect(DEFAULT_SETTINGS.autoUpdate).toBe(true);
    expect(sanitizeSettings({ autoUpdate: false }).autoUpdate).toBe(false);
    expect(sanitizeSettings({ autoUpdate: 'no' as unknown as boolean }).autoUpdate).toBe(true);
  });

  it('화면: 수업 중에는 카드와 지금 설치를 숨기고, 직접 받아야 하면 맞는 파일을 연다', () => {
    const ready: UpdateStatus = { phase: 'ready', version: '0.9.1', percent: 100 };
    expect(updateView(ready, true, false)).toMatchObject({ install: true, card: '닫으면 설치돼요' });
    expect(updateView(ready, true, true)).toMatchObject({ install: false, card: null });
    expect(updateView(ready, false, false).card).toBe('설치할 수 있어요');
    expect(updateView({ ...ready, phase: 'manual', reason: 'portable' }, true, false).get?.url).toMatch(/Portable-win-x64\.zip$/);
    expect(updateView({ ...ready, phase: 'manual', reason: 'failed' }, true, false).get?.url).toMatch(/Setup\.exe$/);
    expect(updateView({ ...ready, phase: 'downloading', percent: 41 }, true, false)).toMatchObject({ card: null, check: false });
  });
});
