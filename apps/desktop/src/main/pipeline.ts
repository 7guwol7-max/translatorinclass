// 발화 구간 대기열 → Gemini(받아쓰기·번역) → (선택) Claude 번역 → 자막.
// - 요청을 최대 2개까지 동시에 보내고, 응답은 스트리밍으로 받아 받아쓰기부터 바로 보여준다.
// - 모델 묶음(ModelPool)에서 지금 가장 빠른 모델로 보내고, 첫 글자가 늦으면 다른 모델로 한 번 더 보내
//   먼저 온 답을 쓴다 (무료 등급은 같은 모델도 요청마다 1~13초까지 들쭉날쭉함).
// - 한 모델이 분당/일일 한도에 걸리거나 오류가 나면 다른 모델로 바로 이어간다.
// - 모든 모델이 바쁜 동안 쌓인 같은 채널 구간은 하나로 합쳐 요청 수를 줄인다.
// - 잡음에서 모델이 지어낸 글(군말·영상 끝인사·소리 길이에 비해 너무 긴 글)은 자막으로 내지 않고, 이미 보여준 것은 지운다.

import type { Caption, Channel, QuotaPressure, QuotaStatus, Settings, StatusMessage } from '../shared/types';
import { buildSegmentPrompt, contextLine, mostlyHangul, scriptMismatch, speakerFor, translationTargets, type SegmentResult } from '../shared/prompts';
import { keepsPrevious } from '../shared/continuation';
import { appendText, guessLanguage, letterCount, looksFinished } from '../shared/live';
import { holdPartial, isGlitch, noiseReason, stripSoundTags } from '../shared/filters';
import type { GarbleCheck } from '../shared/garble';
import { concatWithGap, durationSec, encodeWav } from '../shared/wav';
import { ProviderError } from './providers/errors';
import { nextPacificMidnight, type QuotaTracker } from './quota';
import type { ModelPool } from './model-pool';
import type { TranslateInput } from './providers/claude';

/** 한 요청에 합칠 최대 오디오 길이 */
const MAX_BATCH_SEC = 30;
/** 대기열이 이보다 길어지면 오래된 것부터 버린다 (인터넷이 끊긴 경우 등) */
const MAX_QUEUE_SEC = 180;
/** 인터넷이 끊기면 이만큼 뒤에 다시 보내 본다. 말한 지 OFFLINE_KEEP_MS 가 지나면 늦은 자막이라 버린다 */
const OFFLINE_RETRY_MS = 1_500;
const OFFLINE_KEEP_MS = 60_000;
const CONTEXT_SENTENCES = 3;
/** 동시에 보낼 요청 수 (한 요청이 끝나길 기다리지 않아 지연이 줄어든다) */
const MAX_IN_FLIGHT = 2;
/** 받는 중 자막을 화면에 다시 그리는 최소 간격 */
const PARTIAL_INTERVAL_MS = 120;
/** 끊긴 문장을 이어받을 수 있는 시간 (이보다 오래 쉬면 새 문장으로 본다) */
const CONTINUE_WITHIN_MS = 8_000;
/** 이어 붙일 최대 구간 수 */
const MAX_JOINED_PARTS = 4;
const NOT_COUNTED = new Set(['rate_limit', 'daily_quota', 'auth', 'model_not_found', 'network']);
/** 다른 모델로 바로 넘겨 다시 보낼 오류 */
const FAILOVER = new Set(['network', 'server']);
/** 그 모델을 한동안 못 쓰는 오류 */
const MODEL_BLOCKED = new Set(['rate_limit', 'daily_quota', 'model_not_found']);
/** 남은 시간 계산에 쓰는, 말을 계속할 때 분당 요청 수 (잰 값이 없을 때) */
const DEFAULT_RPM_BY_MODE = { fast: 12, balanced: 7, saving: 3 } as const;
/** 최근 자막 지연 평균에 쓰는 개수 */
const LATENCY_WINDOW = 8;
/** 첫 글자가 이 안에 안 오면 그 요청은 포기하고 다른 모델로 넘긴다 (무료 등급은 가끔 30초 넘게 멈춤) */
const FIRST_TOKEN_TIMEOUT_MS = 10_000;
/**
 * 첫 글자가 온 뒤 답을 다 받기까지 기다리는 시간: 3초 + 소리 1초·번역 언어 하나마다 0.1초.
 * 그 안에 안 끝나면 멈췄거나 같은 번역을 끝없이 되풀이하는 것으로 보고 그 요청은 버리고 다른 모델로 넘긴다
 * (실제로 한 요청이 30초 동안 번역을 되풀이하며 엉뚱한 글을 보여 준 적이 있다. 보통은 첫 글자 뒤 1초 안에 끝난다)
 */
const ANSWER_BASE_MS = 3_000;
const ANSWER_PER_SEC_MS = 100;
/** 한 구간에 보낼 최대 요청 수 (처음 + 한 번 더 + 오류 시 넘기기) */
const MAX_ATTEMPTS = 3;
/** 연결 오류는 모델 탓이 아니므로 바로 한 번만 더 보내 보고, 그래도 안 되면 OFFLINE_RETRY_MS 뒤에 보낸다 */
const MAX_NETWORK_ATTEMPTS = 2;
/** 없는 낱말이 섞인 답을 버리고 다시 받을 때, 다른 모델이 이 안에 답을 시작하지 않으면 버린 답이라도 쓴다 */
const SPARE_WAIT_MS = 4_000;
/** '한 번 더 보내기'는 최근 3분 동안 보낸 요청의 이 비율까지만 (무료 한도를 너무 빨리 쓰지 않게) */
const HEDGE_BUDGET = 0.25;
const HEDGE_WINDOW_MS = 180_000;
/** 연결이 이만큼 쉬었으면 말하는 동안 미리 열어 둔다 (Node 는 4초 쉰 연결을 닫음) */
const WARM_IDLE_MS = 3_000;
/** 말 끝에서 구간이 나오기까지 기다린 시간으로 믿을 최대값 */
const MAX_ENDED_AGO_MS = 5_000;

/** 자막 자리 (Live 모드가 먼저 보여준 자막을 기존 방식 결과로 바꿔 쓸 때) */
export interface CaptionSlot {
  id: string;
  seq: number;
  ts: number;
  /** 말이 끝난 시각 (자막 지연 계산 기준) */
  endedAt?: number;
  /**
   * Live 가 받은 데까지의 자막 (문장 끝이 오지 않아 다시 받는 중). 화면에 이미 떠 있으므로 새 답이 이만큼 길어질 때까지 그대로 두고,
   * 끝내 새로 받지 못하면 이것으로 확정한다
   */
  shown?: Pick<Caption, 'speaker' | 'lang' | 'transcript' | 'translations'>;
}

/** 화면이 구간과 함께 보내는 정보 */
export interface SegmentMeta {
  /** 말소리로 들린 길이 (초). 없으면 구간 전체 길이 */
  speechSec?: number;
  /** 말이 끝난 뒤 구간이 나오기까지 기다린 시간 (ms) — 자막 지연을 실제 말 끝부터 잰다 */
  endedAgoMs?: number;
  /** 교사 목소리를 아직 모르거나 그보다 한참 작은 소리: 모델이 '또렷한 말 없음'(clear=false)이라 하면 버린다 */
  doubtful?: boolean;
}

export interface PipelineDeps {
  getSettings(): Settings;
  transcribe(
    model: string,
    wav: Uint8Array,
    prompt: string,
    onPartial?: (partial: SegmentResult) => void,
    signal?: AbortSignal,
  ): Promise<SegmentResult>;
  /** Claude 키가 없으면 null */
  getTranslator(): ((model: string, input: TranslateInput) => Promise<Record<string, string>>) | null;
  quota: QuotaTracker;
  pool: ModelPool;
  onCaption(caption: Caption): void;
  onStatus(message: StatusMessage): void;
  onQuota(status: QuotaStatus): void;
  /** 키 오류처럼 계속할 수 없는 문제 */
  onFatal(message: string): void;
  /** 연결(TLS)을 미리 열어 둔다 (무료 요청 수에 잡히지 않는 가벼운 요청) */
  warmUp?(model: string): void;
  /** 모델 고장으로 나온 글(없는 러시아어 낱말·거의 안 쓰는 한글 음절)을 알아본다 */
  garble?: Pick<GarbleCheck, 'check' | 'accept'>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface OpenSentence {
  id: string;
  seq: number;
  ts: number;
  transcript: string;
  translations: Record<string, string>;
  parts: number;
  endedAt: number;
  latencyMs: number;
  /** 이 문장에 마지막으로 붙은 구간의 순서 번호 */
  lastSeq: number;
  /** 답이 다 오기 전에 다음 구간이 이어받은 문장: 다음 구간이 이 자리에 문장 전체를 쓰기 시작했다 */
  taken?: boolean;
  /** 이어받은 뒤에 앞 구간의 답이 버려졌다 (잡음·오류) */
  dead?: boolean;
}

/**
 * 답을 받는 중인 교사 구간. 잠깐 쉬었다 이어 말하면 앞 구간의 답이 오기 전에 뒷부분을 보내게 되는데,
 * 그대로 두면 문장 끝이 따로 떨어진 자막으로 나온다
 */
interface Running {
  /** 받아쓰기가 다 왔는데 문장이 안 끝났으면, 답이 다 오기 전이라도 다음 구간이 이어받을 수 있게 내준다 */
  early(): OpenSentence | null;
  /** 앞 구간의 답이 이제 와서 문장이 안 끝난 것을 알았다: 이 구간을 그 자막에 잇는다 */
  adopt(open: OpenSentence): void;
}

/** 앞 구간보다 먼저 끝난 교사 구간 */
interface Finished {
  seq: number;
  id: string;
  lang: string;
  transcript: string;
  translations: Record<string, string>;
  latencyMs: number;
}

interface QueueItem {
  channel: Channel;
  pcm: Float32Array;
  /** 말소리로 들린 길이 (초) — 받아쓰기가 소리에 비해 너무 긴지 볼 때 쓴다 */
  speechSec: number;
  /** 멀리서 들린 소리일 수 있는 구간 (SegmentMeta.doubtful). 묶으면 모두 그럴 때만 */
  doubtful: boolean;
  retried: boolean;
  /** 이 모델에서 실패해 다시 보내는 중이면 다른 모델을 먼저 쓴다 */
  avoid?: string;
  /** 구간이 들어온 시각 = 말이 끝난 직후 (자막 지연 계산 기준) */
  enqueuedAt: number;
  /** 묶은 구간 가운데 가장 나중에 한 말의 시각 (인터넷이 끊겼을 때 얼마나 지난 말인지) */
  newestAt: number;
  slot?: CaptionSlot;
}

export class Pipeline {
  private queue: QueueItem[] = [];
  private inFlight = 0;
  private timer: unknown = null;
  private timerAt = 0;
  /** 인터넷이 끊겨 이때까지 보내지 않는다 */
  private offlineUntil = 0;
  /** 이어받을 수 있는 교사 구간 가운데 요청을 시작한 가장 뒤 순서 (늦게 온 답이 지난 문장을 다시 열지 않게) */
  private newestJoinSeq = -1;
  /** 마지막으로 clear() 한 때 */
  private clearedAt = -Infinity;
  private context: { id: string; line: string; transcript: string }[] = [];
  /** 중간에서 끊긴 마지막 교사 문장 (다음 구간이 이어받음) */
  private open: OpenSentence | null = null;
  /** 답을 받는 중인 교사 구간 (순서 번호로) */
  private running = new Map<number, Running>();
  /** 마지막으로 끝난 교사 구간 (이어받지 않고 자기 자막을 낸 것만) */
  private finished: Finished | null = null;
  private exhaustedNotified = false;
  private waitNotifiedAt = 0;
  private offlineNotifiedAt = -Infinity;
  private fatalReported = false;
  private seq = 0;
  /** 최근 10분 동안 보낸 (첫) 요청 시각 — 남은 시간 계산용 */
  private requestTimes: number[] = [];
  private latencies: number[] = [];
  /** 최근에 '한 번 더 보내기'를 한 시각 */
  private hedgeTimes: number[] = [];
  /** 마지막으로 요청을 보내거나 받은 시각 (연결 미리 열기 판단용) */
  private lastNetAt = 0;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: PipelineDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  enqueue(channel: Channel, pcm: Float32Array, slot?: CaptionSlot, meta: SegmentMeta = {}): void {
    if (pcm.length === 0) return;
    const endedAgo = Math.min(MAX_ENDED_AGO_MS, Math.max(0, meta.endedAgoMs ?? 0));
    const speechSec = meta.speechSec !== undefined && meta.speechSec > 0 ? Math.min(meta.speechSec, durationSec(pcm)) : durationSec(pcm);
    const enqueuedAt = slot?.endedAt ?? this.now() - endedAgo;
    this.queue.push({ channel, pcm, speechSec, doubtful: meta.doubtful === true, retried: false, enqueuedAt, newestAt: enqueuedAt, slot });
    let total = this.queue.reduce((n, q) => n + durationSec(q.pcm), 0);
    let dropped = 0;
    while (total > MAX_QUEUE_SEC && this.queue.length > 1) {
      const old = this.queue.shift()!;
      total -= durationSec(old.pcm);
      this.discard([old]);
      dropped++;
    }
    if (dropped > 0) this.status('warn', `처리가 밀려 오래된 발화 ${dropped}개를 건너뛰었습니다`);
    this.publishQuota();
    void this.pump();
  }

  /** 교사가 말하는 중: 연결이 오래 쉬었으면 미리 열어, 말이 끝났을 때 연결을 새로 맺는 시간을 없앤다 */
  speaking(): void {
    if (!this.deps.warmUp || this.inFlight > 0) return;
    const now = this.now();
    if (now - this.lastNetAt < WARM_IDLE_MS) return;
    const model = this.deps.pool.best();
    if (!model) return;
    this.lastNetAt = now;
    this.deps.warmUp(model);
  }

  /** 수업을 끝낸 뒤: 기다리던 구간을 버린다 (보낸 요청은 마저 받는다) */
  clear(): void {
    this.clearedAt = this.now();
    this.dropQueue();
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.publishQuota();
  }

  /** 버리는 구간: Live 가 먼저 띄운 '받는 중' 자막이 화면에 남지 않게 지운다 (Live 가 문장 대부분을 받았으면 받은 데까지로 확정한다) */
  private discard(items: QueueItem[]): void {
    for (const { slot } of items) {
      if (!slot) continue;
      if (slot.shown) {
        this.deps.onCaption({ id: slot.id, seq: slot.seq, ts: slot.ts, ...slot.shown, latencyMs: 0, final: true });
        continue;
      }
      this.deps.onCaption({
        id: slot.id, seq: slot.seq, ts: slot.ts, speaker: 'teacher', lang: 'ko', transcript: '', translations: {}, latencyMs: 0, final: true, removed: true,
      });
    }
  }

  private dropQueue(): void {
    const items = this.queue;
    this.queue = [];
    this.discard(items);
  }

  /** 다시 보낼 구간을 말한 순서에 맞춰 대기열에 넣는다 */
  private requeue(item: QueueItem): void {
    if (item.enqueuedAt <= this.clearedAt) return this.discard([item]); // 끝낸 수업에서 한 말
    const at = this.queue.findIndex((q) => q.enqueuedAt > item.enqueuedAt);
    this.queue.splice(at < 0 ? this.queue.length : at, 0, item);
  }

  resetContext(): void {
    this.context = [];
    this.open = null;
    this.finished = null;
    this.fatalReported = false;
  }

  /** 다음 자막 순서 번호 (Live 모드도 같은 번호를 써서 말한 순서대로 보인다) */
  nextSeq(): number {
    return this.seq++;
  }

  /** Live 모드 자막의 지연도 '최근 자막 지연' 평균에 넣는다 */
  noteLatency(ms: number): void {
    this.latencies.push(ms);
    while (this.latencies.length > LATENCY_WINDOW) this.latencies.shift();
  }

  /** 지금 주로 쓰는 모델 (화면 표시용) */
  currentModel(): string | null {
    return this.deps.pool.best();
  }

  /** 말을 계속할 때 분당 요청 수: 수업 중 잰 값, 없으면 속도 설정에 따른 짐작 */
  private requestsPerMinute(): number {
    const now = this.now();
    this.requestTimes = this.requestTimes.filter((t) => t > now - 600_000);
    const s = this.deps.getSettings();
    const guess = DEFAULT_RPM_BY_MODE[s.latencyMode];
    if (this.requestTimes.length < 10) return guess;
    const minutes = Math.max(2, (now - this.requestTimes[0]) / 60_000);
    // 쉬는 시간이 섞여 낮게 나오는 걸 막으려고 짐작값의 절반 아래로는 내리지 않는다
    return Math.max(guess / 2, this.requestTimes.length / minutes);
  }

  quotaStatus(): QuotaStatus {
    const { quota, pool } = this.deps;
    const models = pool.list();
    const used = models.reduce((n, m) => n + quota.used(m), 0);
    const limit = models.reduce((n, m) => n + quota.limits(m).daily, 0);
    const remaining = models.reduce((n, m) => n + quota.remaining(m), 0);
    // 대기열이 밀려도 구간 길이는 바꾸지 않는다 (밀린 구간은 보낼 때 하나로 합친다). 길게 끊으면 지연만 늘어난다
    const pressure: QuotaPressure = quota.pressure(models);
    const anyReady = models.some((m) => pool.isReady(m));
    const latency = this.latencies.length ? Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length) : null;
    return {
      used,
      limit,
      remaining,
      minutesLeft: Math.floor(remaining / this.requestsPerMinute()),
      day: quota.day(),
      resetAt: nextPacificMidnight(this.now()),
      pressure,
      waitUntil: anyReady ? null : pool.nextAvailableAt(),
      queued: this.queue.length,
      model: pool.best() ?? this.deps.getSettings().geminiModel,
      models: pool.info(),
      recentLatencyMs: latency,
    };
  }

  private publishQuota(): void {
    this.deps.onQuota(this.quotaStatus());
  }

  private status(level: StatusMessage['level'], text: string): void {
    this.deps.onStatus({ level, text, ts: this.now() });
  }

  private schedule(delayMs: number): void {
    const at = this.now() + Math.max(0, delayMs);
    if (this.timer !== null) {
      if (this.timerAt <= at) return;
      this.clearTimer(this.timer); // 더 일찍 보낼 수 있게 됐다
    }
    this.timerAt = at;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.pump();
    }, Math.max(0, delayMs));
  }

  /** 보낼 수 있는 만큼 요청을 보낸다 (최대 2개 동시) */
  async pump(): Promise<void> {
    const { pool } = this.deps;
    while (this.inFlight < MAX_IN_FLIGHT && this.queue.length > 0) {
      if (this.offlineUntil > this.now()) {
        this.schedule(this.offlineUntil - this.now());
        return;
      }
      if (pool.allExhausted()) {
        if (!this.exhaustedNotified) {
          this.exhaustedNotified = true;
          this.status('error', pool.list().length === 0
            ? '이 키로 쓸 수 있는 Gemini 모델이 없습니다. API 키 화면에서 연결 테스트를 눌러 주세요.'
            : '오늘 무료 요청 한도를 모든 모델에서 다 썼습니다. 한도는 매일 한국 시간 오후 4~5시에 초기화됩니다.');
        }
        this.dropQueue();
        this.publishQuota();
        return;
      }
      this.exhaustedNotified = false;

      const avoid = this.queue[0].avoid;
      const model = (avoid ? pool.pick(new Set([avoid])) : null) ?? pool.pick();
      if (!model) {
        const at = pool.nextAvailableAt();
        const wait = at === null ? 1_000 : Math.max(50, at - this.now());
        if (wait > 5_000 && this.now() - this.waitNotifiedAt > 30_000) {
          this.waitNotifiedAt = this.now();
          const sec = Math.ceil(wait / 1000);
          // 서버가 붐벼(503) 쉬는 중인데 '한도'라고 하면 무료 한도를 다 쓴 줄 안다
          this.status('warn', pool.waitingOnErrors()
            ? `Gemini 에 잠시 연결되지 않아 ${sec}초 뒤 다시 시도합니다`
            : `모든 모델이 분당 요청 한도에 걸려 ${sec}초 기다렸다 이어서 처리합니다`);
        }
        this.schedule(wait);
        return;
      }

      const batch = this.takeBatch();
      this.inFlight++;
      this.deps.quota.noteSent(model);
      this.requestTimes.push(this.now());
      this.lastNetAt = this.now();
      this.publishQuota();
      void this.run(model, batch);
    }
  }

  private async run(model: string, batch: QueueItem): Promise<void> {
    const startedAt = batch.enqueuedAt;
    const seq = batch.slot?.seq ?? this.seq++;
    try {
      await this.process(model, batch, startedAt, seq);
    } catch (error) {
      // 다른 모델로 넘겨 받다 난 오류면 그 모델 탓이다 (처음 모델을 없는 모델·한도 소진으로 잘못 보면 며칠씩 안 쓰게 된다)
      this.handleError(error instanceof ProviderError && error.model ? error.model : model, batch, error);
    } finally {
      this.running.delete(seq);
      this.inFlight--;
      this.lastNetAt = this.now();
      this.publishQuota();
      if (this.queue.length > 0) void this.pump();
    }
  }

  private async process(model: string, batch: QueueItem, startedAt: number, seq: number): Promise<void> {
    const s = this.deps.getSettings();
    const translator = s.translator === 'claude' ? this.deps.getTranslator() : null;
    const context = this.context.slice(-CONTEXT_SENTENCES).map((c) => c.line);

    // 앞 교사 문장이 중간에서 끊겼으면 이번 요청이 이어받아 문장 전체를 번역한다 (동시 요청이 겹쳐 받지 않게 바로 비운다)
    // 확실하지 않은 구간(교사 목소리보다 작게 들림)은 끊긴 교사 문장을 이어받지 않는다: 학생 말이면 교사 문장 끝에 붙어 번역까지 바뀐다
    // (실제 점검: '…천문지질학팀 및' 뒤에 학생들의 '모둠별로'가 붙어 번역이 '모둠별로 하세요'로 바뀜). 다음 교사 구간이 이어받게 그대로 둔다
    const canJoin = batch.channel !== 'student' && !batch.doubtful;
    if (canJoin) this.newestJoinSeq = Math.max(this.newestJoinSeq, seq);
    // 다음 교사 구간을 이미 보냈으면 이 구간은 지난 말이다 (답이 늦었거나 다시 보낸 것): 이어받지도, 이어받을 문장으로 남기지도 않는다
    const newest = () => seq >= this.newestJoinSeq;
    // Live 가 넘긴 구간은 바로 앞 자막에만 잇는다 (그사이에 Live 가 만든 자막이 있을 수 있다)
    const follows = !batch.slot || (!batch.slot.shown && this.open?.lastSeq === seq - 1);
    let open = canJoin && follows && newest() && this.open && this.open.lastSeq < seq && this.now() - this.open.endedAt < CONTINUE_WITHIN_MS ? this.open : null;
    if (canJoin && newest()) this.open = null;
    if (!open && canJoin && !batch.slot && newest()) open = this.running.get(seq - 1)?.early() ?? null;
    /** 답을 다 받기 전에 다음 구간이 이어받아 간 이 구간의 문장 */
    let handed = null as OpenSentence | null;
    /** 요청을 보낸 뒤에야 이어진 것을 알았다: 이 구간의 번역은 뒷부분만이라 앞 번역 뒤에 붙인다 */
    let late = false;
    /** 자막 자리를 정했다: 이제 앞 자막에 이을 수 없다 */
    let placed = false;
    const shown = batch.slot?.shown;
    /** 이어받지 않았으면 기다리던 앞 문장을 되돌려 다음 구간이 이어받게 한다 */
    const reopen = () => {
      if (open && !open.dead && newest()) this.open = open;
    };
    const pendingOpen = () => this.open !== null && this.now() - this.open.endedAt < CONTINUE_WITHIN_MS;

    const prompt = buildSegmentPrompt({
      channel: batch.channel,
      studentLanguages: s.studentLanguages,
      translate: translator === null,
      glossary: s.glossary,
      context,
      continuation: open?.transcript,
    });

    const ownId = batch.slot?.id ?? `${startedAt.toString(36)}-${seq.toString(36)}`;
    const ownTs = batch.slot?.ts ?? startedAt;
    /** 이어받은 경우 앞 자막 자리에 문장 전체를 다시 쓴다 */
    let separate = false;
    const target = (r: SegmentResult) => (open && !open.dead && !separate && speakerFor(batch.channel, r.lang) === 'teacher' ? open : null);
    const keep = (r: SegmentResult) => {
      const speaker = speakerFor(batch.channel, r.lang);
      const targets = translationTargets(speaker, r.lang || (speaker === 'teacher' ? 'ko' : ''), s.studentLanguages);
      const out: Record<string, string> = {};
      for (const t of targets) if (r.translations[t]) out[t] = r.translations[t];
      return out;
    };
    /** 화면에 보여준 자리 (잡음으로 판단되면 지우거나 앞 문장으로 되돌린다) */
    let shownOwn = batch.slot !== undefined; // Live 가 먼저 띄웠을 수 있다
    let shownJoined = false;
    /** 번역이 처음 화면에 나온 시각 (자막 지연 = 말 끝 → 학생이 번역을 보기 시작한 때) */
    let translatedAt = 0;
    const emit = (r: SegmentResult, translations: Record<string, string>, final: boolean) => {
      if (handed?.taken) return; // 다음 구간이 이 자리에 문장 전체를 쓰고 있다
      const speaker = speakerFor(batch.channel, r.lang);
      const lang = r.lang || (speaker === 'teacher' ? 'ko' : '');
      const joined = target(r);
      if (joined) {
        shownJoined = true;
        joined.taken = true;
      } else {
        shownOwn = true;
      }
      if (!translatedAt && (final || Object.values(keep(r)).some(Boolean))) translatedAt = this.now();
      this.deps.onCaption({
        id: joined ? joined.id : ownId,
        seq: joined ? joined.seq : seq,
        ts: joined ? joined.ts : ownTs,
        speaker,
        lang,
        transcript: joined ? `${joined.transcript} ${r.transcript}` : r.transcript,
        translations,
        latencyMs: this.now() - startedAt,
        final,
      });
    };
    /** 보여준 자막을 거둔다: 새 자리는 지우고, 이어받던 앞 문장은 원래대로 되돌린다 */
    const retract = (r: SegmentResult, keepJoined: boolean) => {
      if (shownOwn && shown) {
        // Live 가 받은 데까지의 자막으로 되돌린다
        this.deps.onCaption({ id: ownId, seq, ts: ownTs, ...shown, latencyMs: this.now() - startedAt, final: true });
      } else if (shownOwn) {
        this.deps.onCaption({
          id: ownId, seq, ts: ownTs, speaker: speakerFor(batch.channel, r.lang), lang: r.lang, transcript: '', translations: {},
          latencyMs: this.now() - startedAt, final: true, removed: true,
        });
      }
      if (open && shownJoined && !keepJoined && !open.dead) {
        open.taken = false; // 앞 구간의 답이 아직 오는 중이면 앞 구간이 이 자리를 마저 쓴다
        this.deps.onCaption({
          id: open.id, seq: open.seq, ts: open.ts, speaker: 'teacher', lang: 'ko', transcript: open.transcript,
          translations: open.translations, latencyMs: open.latencyMs, final: !this.running.has(open.lastSeq),
        });
      }
    };
    /** 받는 중에는 문장 전체 번역이 앞 번역만큼 나오기 전까지 앞 번역을 그대로 보여준다 (깜빡임 방지) */
    const partialTranslations = (r: SegmentResult) => {
      const fresh = keep(r);
      const joined = target(r);
      const before = joined?.translations ?? shown?.translations;
      if (!before) return fresh;
      if (joined && late) return append(before, fresh);
      const out: Record<string, string> = { ...before };
      for (const [l, t] of Object.entries(fresh)) if (t.length >= (out[l]?.length ?? 0) * 0.8) out[l] = t;
      return out;
    };

    // 받는 중: 받아쓰기·번역이 나오는 대로 (너무 자주 그리지 않게) 내보낸다
    let lastPartial: SegmentResult | null = null;
    let lastShownAt = 0;
    let lastShownKey = '';
    if (canJoin && !batch.slot) {
      this.running.set(seq, {
        early: () => {
          const p = lastPartial && lastShownKey ? cleanResult(lastPartial) : null;
          // 번역이 오기 시작했으면 받아쓰기는 다 온 것이다
          if (!p?.transcript || !Object.values(keep(p)).some(Boolean) || speakerFor(batch.channel, p.lang) !== 'teacher' || looksFinished(p.transcript, 'ko')) return null;
          const joined = target(p);
          const parts = (joined?.parts ?? 0) + 1;
          if (parts >= MAX_JOINED_PARTS) return null;
          handed = {
            lastSeq: seq, id: joined ? joined.id : ownId, seq: joined ? joined.seq : seq, ts: joined ? joined.ts : ownTs,
            transcript: joined ? `${joined.transcript} ${p.transcript}` : p.transcript, translations: partialTranslations(p), parts, endedAt: this.now(), latencyMs: this.now() - startedAt,
          };
          return handed;
        },
        adopt: (previous) => {
          if (open || placed) return;
          open = previous;
          late = true;
          if (!shownOwn) return;
          // 따로 띄운 뒷부분을 앞 자막으로 옮긴다
          const p = lastPartial ? cleanResult(lastPartial) : null;
          if (!p || !target(p)) return;
          retract(p, true);
          shownOwn = false;
          emit(p, translator ? previous.translations : partialTranslations(p), false);
        },
      });
    }
    const onPartial = (raw: SegmentResult) => {
      if (batch.channel === 'auto' && !raw.lang) return; // 누가 말했는지 알기 전에는 기다린다
      lastPartial = raw;
      // 군말·소리 표시뿐이거나 영상 끝인사로 이어질 수 있는 글은 확정될 때까지 보여주지 않는다
      if (holdPartial(raw.transcript, batch.speechSec)) return;
      // 한국어라고 했는데 한글이 거의 없는 글(멀리서 들린 짧은 소리를 'аде…'처럼 받아씀)은 다 받아 확인할 때까지 보여주지 않는다
      if (scriptMismatch(raw.lang, raw.transcript, 1)) return;
      // 멀리서 들린 소리일 수 있는데 모델도 또렷한 말이 아니라고 하면 보여주지 않는다
      if (batch.doubtful && raw.clear === false) return;
      const p = cleanResult(raw);
      // 화면에 있던 글보다 짧은 동안은 그대로 둔다 (자막이 줄었다 늘었다 하지 않게)
      if (shown && p.transcript.length < shown.transcript.length * 0.9) return;
      const key = p.transcript + JSON.stringify(p.translations);
      const now = this.now();
      if (key === lastShownKey || now - lastShownAt < PARTIAL_INTERVAL_MS) return;
      lastShownAt = now;
      lastShownKey = key;
      emit(p, translator ? (target(p)?.translations ?? {}) : partialTranslations(p), false);
    };

    /** 모델이 고장 나 그 답을 버릴 때: 보여준 번역을 바로 거둔다 (받아쓰기가 멀쩡하면 받아쓰기는 남긴다) */
    const onDrop = () => {
      if (!lastPartial || !lastShownKey || handed?.taken) return;
      const p: SegmentResult = { ...cleanResult(lastPartial), translations: {} };
      lastPartial = null;
      lastShownKey = '';
      lastShownAt = 0;
      translatedAt = 0;
      if (shown || this.deps.garble?.check(p, true).length) retract(p, false);
      else emit(p, target(p)?.translations ?? {}, false);
    };

    const wav = encodeWav(batch.pcm);
    const audioSec = durationSec(batch.pcm);
    let result: SegmentResult;
    try {
      // 다시 보낸 구간(앞 요청이 실패함)은 없는 낱말이 있어도 그대로 쓴다: 이미 늦은 문장이라 또 다시 받지 않는다
      result = cleanResult(await this.race(model, wav, audioSec, prompt, onPartial, onDrop, !batch.retried));
    } catch (error) {
      // 받는 중 보여준 자막을 남기지 않는다 (실제 점검: 응답이 끊겨 다시 보냈더니 처음 보여준 '미국 지질조사국'이 번역 없이 화면에 남음).
      // 이어받던 앞 문장은 원래대로 되돌려 다시 이어받게 하고, 다시 보내면 같은 자리(말한 순서)에 쓴다
      if (!handed?.taken) retract(lastPartial ?? { lang: '', transcript: '', translations: {} }, false);
      // 다음 구간이 이미 이 문장을 받아 썼으면 다시 받지 않는다
      if (handed?.taken) return;
      if (handed) handed.dead = true;
      reopen();
      batch.slot ??= { id: ownId, seq, ts: ownTs };
      throw error;
    }
    if (!result.transcript && lastPartial) result = cleanResult(lastPartial);
    let noise = this.noise(result, batch);
    // 문장 끝을 채우려고 다시 받았는데 오히려 한참 짧으면 Live 가 받은 글이 낫다
    if (!noise && shown && letterCount(result.transcript) < letterCount(shown.transcript) * 0.6) noise = 'shorter';
    // 언어를 잘못 붙였으면(예: 베트남어 문장을 ko 로) 화자를 정해 한 번 더 물어 필요한 번역을 받는다 (잡음이면 묻지 않는다)
    const fix = !noise && batch.channel === 'auto' ? scriptMismatch(result.lang, result.transcript) : null;
    if (fix && translator) {
      // Claude 가 번역하면 다시 물을 것 없이 누가 한 말인지만 바로잡는다
      result = { ...result, lang: fix === 'teacher' ? 'ko' : guessLanguage(result.transcript, s.studentLanguages), translations: {} };
    } else if (fix) {
      const ask = async (channel: 'teacher' | 'student'): Promise<SegmentResult | null> => {
        const again = buildSegmentPrompt({ channel, studentLanguages: s.studentLanguages, translate: true, glossary: s.glossary, context, continuation: channel === 'teacher' ? open?.transcript : undefined });
        const other = this.deps.pool.pick() ?? model;
        this.deps.quota.noteSent(other);
        try {
          const r = cleanResult(await this.race(other, wav, audioSec, again, () => undefined));
          return r.transcript ? r : null;
        } catch {
          return null; // 다시 묻기에 실패하면 앞의 답을 그대로 쓴다
        }
      };
      const second = await ask(fix);
      if (second && fix === 'student' && mostlyHangul(second.transcript)) {
        // 학생 말인 줄 알고 다시 물었는데 한국어였다: 교사 말이므로 학생 언어 번역까지 받는다
        const third = await ask('teacher');
        result = { ...(third && mostlyHangul(third.transcript) ? third : { ...second, translations: {} }), lang: 'ko' };
      } else {
        if (second) result = { ...second, lang: second.lang || (fix === 'teacher' ? 'ko' : result.lang) };
        if (fix === 'student' && result.lang === 'ko') result = { ...result, lang: guessLanguage(result.transcript, s.studentLanguages) };
      }
      noise = this.noise(result, batch);
    }
    if (noise) {
      if (handed?.taken) return;
      if (handed) handed.dead = true;
      retract(result, false);
      reopen();
      return;
    }

    const speaker = speakerFor(batch.channel, result.lang);
    const lang = result.lang || (speaker === 'teacher' ? 'ko' : '');
    // 모델이 새 말만 번역했으면 앞 문장과 이어진 말이 아니다: 앞 자막(번역 포함)은 그대로 두고 새 자막으로 낸다
    if (open && !late && !translator && target(result) && !keepsPrevious(open.translations, keep(result))) separate = true;
    placed = true;
    const joined = target(result);
    const fullTranscript = joined ? `${joined.transcript} ${result.transcript}` : result.transcript;
    // 받는 중에 보여준 자리와 최종 자리가 다르면 (말한 사람 판단이 바뀐 경우) 앞서 보여준 쪽을 거둔다
    if (joined) {
      if (shownOwn) retract(result, true);
    } else if (shownJoined) {
      const own = shownOwn;
      shownOwn = false;
      retract(result, false);
      shownOwn = own;
    }

    // 이어 붙인 문장의 새 답에 빠진 언어가 있으면 앞서 보여 준 번역이라도 남긴다
    let translations = joined && late
      ? append(joined.translations, keep(result))
      : { ...(joined?.translations ?? (shown?.speaker === speaker ? shown.translations : undefined)), ...keep(result) };
    if (translator) {
      emit(result, joined?.translations ?? {}, false); // 받아쓰기는 Claude 번역을 기다리지 않고 먼저 보여준다
      try {
        translations = {
          ...joined?.translations,
          ...(await translator(s.claudeModel, {
            transcript: fullTranscript,
            sourceLang: lang,
            targets: translationTargets(speaker, lang, s.studentLanguages),
            glossary: s.glossary,
            context,
          })),
        };
      } catch (error) {
        translations = joined?.translations ?? {};
        const message = error instanceof Error ? error.message : String(error);
        this.status('warn', `Claude 번역 실패 — 원문만 표시합니다 (${message})`);
      }
    }
    emit(result, translations, true);
    const latencyMs = this.now() - startedAt;
    this.noteLatency((translatedAt || this.now()) - startedAt);

    const id = joined ? joined.id : ownId;
    const remember = (transcript: string, tr: Record<string, string>) =>
      this.remember(id, transcript, contextLine(transcript, tr, s.overlayLanguages.length ? s.overlayLanguages : s.studentLanguages));
    if (handed) {
      // 다음 구간이 이 문장을 이어받았다: 다 온 글로 고쳐 준다 (이미 문장 전체를 쓰기 시작했으면 화면과 맥락은 다음 구간이 맡는다)
      Object.assign(handed, { transcript: fullTranscript, translations, latencyMs });
      if (!handed.taken) remember(fullTranscript, translations);
      return;
    }
    remember(fullTranscript, translations);
    // 교사 문장이 아직 안 끝났으면 다음 구간이 이어받는다 (너무 길어지면 끊는다)
    const parts = (joined?.parts ?? 0) + 1;
    const unfinished = speaker === 'teacher' && result.complete === false && parts < MAX_JOINED_PARTS;
    const sentence = (): OpenSentence => ({
      lastSeq: seq, id, seq: joined ? joined.seq : seq, ts: joined ? joined.ts : ownTs, transcript: fullTranscript, translations, parts, endedAt: this.now(), latencyMs,
    });
    // 확실하지 않은 구간은 기다리는 교사 문장 자리를 빼앗지 않는다 (새 마이크의 첫 구간처럼 기다리는 문장이 없으면 다음 구간이 이어받게 남긴다)
    if (unfinished && newest() && (canJoin || !pendingOpen())) this.open = sentence();
    else if (unfinished && canJoin && !batch.slot && this.newestJoinSeq === seq + 1) this.joinNext(sentence());
    if (canJoin && !batch.slot && !joined && speaker === 'teacher') this.finished = { seq, id, lang, transcript: fullTranscript, translations, latencyMs };
  }

  /** 답이 늦게 와서 문장이 안 끝난 것을 이제 알았는데 뒷부분은 벌써 보냈다: 받는 중이면 이 자막에 이어 쓰게 하고, 이미 나왔으면 두 자막을 합친다 */
  private joinNext(first: OpenSentence): void {
    const running = this.running.get(first.lastSeq + 1);
    if (running) {
      running.adopt(first);
      return;
    }
    const rest = this.finished;
    if (rest?.seq !== first.lastSeq + 1) return;
    const settings = this.deps.getSettings();
    const whole: OpenSentence = {
      ...first, lastSeq: rest.seq, parts: first.parts + 1, transcript: `${first.transcript} ${rest.transcript}`, translations: append(first.translations, rest.translations), endedAt: this.now(),
    };
    this.deps.onCaption({ id: rest.id, seq: rest.seq, ts: first.ts, speaker: 'teacher', lang: rest.lang, transcript: '', translations: {}, latencyMs: rest.latencyMs, final: true, removed: true });
    this.deps.onCaption({ id: whole.id, seq: whole.seq, ts: whole.ts, speaker: 'teacher', lang: rest.lang, transcript: whole.transcript, translations: whole.translations, latencyMs: first.latencyMs, final: true });
    this.context = this.context.filter((c) => c.id !== rest.id);
    this.remember(whole.id, whole.transcript, contextLine(whole.transcript, whole.translations, settings.overlayLanguages.length ? settings.overlayLanguages : settings.studentLanguages));
    this.finished = null;
    if (this.open?.id === rest.id) this.open = whole.parts < MAX_JOINED_PARTS ? whole : null;
  }

  /** 자막으로 내면 안 되는 받아쓰기인지 (없음·군말·영상 끝인사·소리에 비해 너무 김·앞 문장 되풀이) */
  private noise(r: SegmentResult, batch: QueueItem): string | null {
    if (!r.transcript) return 'empty';
    // 확실하지 않은 구간(멀리서 들린 소리일 수 있음)인데 모델도 가까이서 또렷하게 말한 사람이 없다고 하면 지어낸 글로 본다
    if (batch.doubtful && r.clear === false) return 'unclear';
    return noiseReason({ transcript: r.transcript, speechSec: batch.speechSec, recent: this.context.map((c) => c.transcript) });
  }

  /**
   * 한 구간을 받아쓴다. 첫 글자가 늦으면 다른 모델로 한 번 더 보내고(헤징), 연결·서버 오류면 다른 모델로 바로 넘긴다.
   * 먼저 받아쓰기를 보내기 시작한 쪽의 중간 결과만 화면에 내보내고, 먼저 끝난 쪽 답을 쓰며, 나머지는 끊는다.
   * 받는 중에 모델이 고장 난 것(같은 번역을 또 쓰기 시작함, 한두 글자만 되풀이)이 보이거나 첫 글자 뒤 답이 제때 끝나지 않으면
   * 그 요청은 버리고(화면에 보이지 않게) 다른 모델로 넘긴다.
   * checkGarble: 처음 보낸 요청의 답에 없는 낱말('адвайте', '입읐영녹체')이 보이면 그 답도 버리고 다른 모델로 다시 받는다.
   * 다른 모델의 답은 그대로 쓰고, 그 답에도 같은 낱말이 있으면 진짜 낱말(사전에 없는 이름·음역)로 기억한다.
   * 다 받은 답을 버린 경우, 다른 모델이 제때 답하지 못하면 버린 답을 쓴다 (낱말 하나가 이상해도 문장을 잃는 것보다 낫다).
   * onDrop: 화면에 내보내던 답을 고장으로 버릴 때 부른다.
   */
  private race(primary: string, wav: Uint8Array, audioSec: number, prompt: string, onPartial: (p: SegmentResult) => void, onDrop: () => void = () => undefined, checkGarble = false): Promise<SegmentResult> {
    const { pool, quota } = this.deps;
    const garble = checkGarble ? this.deps.garble : undefined;
    let garbleGaveUp = false;
    const s = this.deps.getSettings();
    const answerMs = ANSWER_BASE_MS + ANSWER_PER_SEC_MS * audioSec * Math.max(1, s.studentLanguages.length);
    interface Attempt {
      model: string;
      ctrl: AbortController;
      startedAt: number;
      firstAt: number;
      done: boolean;
      /** 늦거나 고장 나서 포기해 끊었는지 */
      timedOut: boolean;
      timer: unknown;
    }
    const attempts: Attempt[] = [];
    let leader: Attempt | null = null;
    let settled = false;
    let hedgeTimer: unknown = null;
    /** 다른 답이 없을 때 쓸 답 (없는 낱말이 섞인 답, 빈 답) */
    let spare: SegmentResult | null = null;
    let spareTimer: unknown = null;

    return new Promise<SegmentResult>((resolve, reject) => {
      const tried = () => new Set(attempts.map((a) => a.model));
      /** 처음 보낸 요청의 답만 본다 (다시 받은 답까지 버리면 한 문장에 요청을 계속 쓴다) */
      const garbled = (a: Attempt, p: SegmentResult, partial: boolean) => garble !== undefined && a === attempts[0] && garble.check(p, partial).length > 0;
      const finish = (fn: () => void) => {
        settled = true;
        if (hedgeTimer !== null) this.clearTimer(hedgeTimer);
        if (spareTimer !== null) this.clearTimer(spareTimer);
        for (const a of attempts) {
          if (a.timer !== null) this.clearTimer(a.timer);
          if (!a.done) {
            a.ctrl.abort();
            pool.recordSlow(a.model, this.now() - a.startedAt);
          }
        }
        fn();
      };
      /** 실패(또는 포기)한 뒤: 다른 쪽을 기다리거나, 안 써 본 모델로 넘기거나, 끝낸다 */
      const afterFailure = (err: ProviderError) => {
        if (settled) return;
        if (attempts.some((o) => !o.done)) {
          // 다른 쪽 답을 기다린다. 한 번 더 보낸 모델이 한도 초과·없는 모델이었고 다른 쪽도 아직 말이 없으면, 남은 모델로 바꿔 보낸다
          const other = !leader && !spare && attempts.length < MAX_ATTEMPTS && MODEL_BLOCKED.has(err.kind) ? pool.pick(tried()) : null;
          if (other) start(other, false);
          return;
        }
        const max = err.kind === 'network' ? MAX_NETWORK_ATTEMPTS : MAX_ATTEMPTS;
        // 다른 모델이 없으면, 답을 버린 경우에만 같은 모델로 한 번 더 받는다
        const next = FAILOVER.has(err.kind) && attempts.length < max ? pool.pick(tried()) ?? (spare?.transcript && attempts.length === 1 ? pool.pick() : null) : null;
        if (next) {
          start(next, false);
          return;
        }
        const last = spare;
        finish(() => (last ? resolve(last) : reject(err)));
      };
      /** 늦거나 고장 난 요청을 끊고 다른 모델로 넘긴다 (서버는 이미 처리했을 수 있어 사용량에 넣는다) */
      const giveUp = (a: Attempt, message: string, broken = false) => {
        if (settled || a.done) return;
        a.timedOut = true;
        a.done = true;
        if (a.timer !== null) this.clearTimer(a.timer);
        a.timer = null;
        a.ctrl.abort();
        quota.count(a.model);
        pool.recordFailure(a.model);
        pool.recordSlow(a.model, this.now() - a.startedAt);
        if (leader === a) {
          leader = null;
          if (broken) onDrop();
        }
        const err = new ProviderError('server', message);
        err.model = a.model;
        afterFailure(err);
      };
      const start = (model: string, counted: boolean) => {
        const a: Attempt = { model, ctrl: new AbortController(), startedAt: this.now(), firstAt: 0, done: false, timedOut: false, timer: null };
        attempts.push(a);
        if (!counted) quota.noteSent(model);
        // 너무 오래 아무것도 안 오면 끊고 다른 모델로
        a.timer = this.setTimer(() => {
          a.timer = null;
          if (!a.firstAt) giveUp(a, 'Gemini 응답이 너무 늦습니다');
        }, FIRST_TOKEN_TIMEOUT_MS);
        this.deps
          .transcribe(model, wav, prompt, (p) => {
            if (settled || a.done) return;
            if (p.looping || isGlitch(p.transcript)) {
              giveUp(a, 'Gemini 가 엉뚱한 글을 만들어 다른 모델로 다시 받습니다', true);
              return;
            }
            if (garbled(a, p, true)) {
              garbleGaveUp = true;
              giveUp(a, 'Gemini 가 없는 낱말을 만들어 다른 모델로 다시 받습니다', true);
              return;
            }
            if (!a.firstAt) {
              a.firstAt = this.now();
              // 첫 글자가 왔으면 이제 답이 제때 끝나는지 본다 (멈추거나 같은 번역을 되풀이하면 끝나지 않는다)
              if (a.timer !== null) this.clearTimer(a.timer);
              a.timer = this.setTimer(() => {
                a.timer = null;
                giveUp(a, 'Gemini 응답이 끝나지 않습니다');
              }, answerMs);
            }
            if (!leader) {
              leader = a;
              if (hedgeTimer !== null) this.clearTimer(hedgeTimer);
              hedgeTimer = null;
            }
            if (leader === a) onPartial(p);
          }, a.ctrl.signal)
          .then(
            (r) => {
              if (a.timedOut) return;
              // 받는 중에는 덜 온 마지막 낱말을 보지 않았으므로 다 받은 답을 한 번 더 본다
              if (garbled(a, r, false)) {
                garbleGaveUp = true;
                spare = r;
                spareTimer = this.setTimer(() => {
                  spareTimer = null;
                  if (!settled && !leader) finish(() => resolve(r));
                }, SPARE_WAIT_MS);
                giveUp(a, 'Gemini 가 없는 낱말을 만들어 다른 모델로 다시 받습니다', true);
                return;
              }
              a.done = true;
              if (a.timer !== null) this.clearTimer(a.timer);
              quota.count(model, true);
              const total = this.now() - a.startedAt;
              pool.recordSuccess(model, a.firstAt ? a.firstAt - a.startedAt : total, total);
              this.offlineUntil = 0;
              if (settled) return;
              if (!r.transcript) {
                // 말이 없다는 빈 답이 먼저 와도, 다른 쪽이 아직 받는 중이면 그 답을 기다린다
                if (attempts.some((o) => !o.done)) {
                  spare ??= r;
                  if (leader === a) leader = null;
                  return;
                }
                const last = spare ?? r;
                finish(() => resolve(last));
                return;
              }
              if (garbleGaveUp && a !== attempts[0]) garble?.accept(r);
              finish(() => resolve(r));
            },
            (error: unknown) => {
              if (a.timedOut) return;
              a.done = true;
              if (a.timer !== null) this.clearTimer(a.timer);
              const err = error instanceof ProviderError ? error : new ProviderError('other', String(error));
              err.model = model;
              if (err.kind === 'aborted') {
                quota.count(model); // 서버는 이미 처리했을 수 있어 사용량에 넣는다
                return;
              }
              // 한도 초과(429)·잘못된 키·연결 실패는 사용량에 잡히지 않는다
              if (!NOT_COUNTED.has(err.kind)) quota.count(model);
              if (err.kind === 'network') quota.unsend(model); // 서버에 닿지 않았다
              else this.offlineUntil = 0;
              if (err.kind === 'server') pool.recordFailure(model);
              this.noteBlocked(model, err);
              if (leader === a) leader = null;
              // 연결·서버 오류면 아직 안 써 본 다른 모델로 바로 넘긴다
              afterFailure(err);
            },
          );
      };

      start(primary, true);
      const hedgeAllowed = s.hedgeRequests && quota.pressure(pool.list()) === 'normal';
      if (hedgeAllowed) {
        hedgeTimer = this.setTimer(() => {
          hedgeTimer = null;
          if (settled || leader || attempts.length !== 1 || !this.hedgeBudgetLeft()) return;
          const other = pool.pick(tried());
          if (other) {
            this.hedgeTimes.push(this.now());
            start(other, false);
          }
        }, pool.hedgeDelayMs(primary));
      }
    });
  }

  /** 최근 3분 동안 한 번 더 보낸 수가 보낸 요청의 25% 보다 적은지 */
  private hedgeBudgetLeft(): boolean {
    const since = this.now() - HEDGE_WINDOW_MS;
    this.hedgeTimes = this.hedgeTimes.filter((t) => t > since);
    const sent = this.requestTimes.filter((t) => t > since).length;
    return this.hedgeTimes.length < Math.max(1, Math.floor(sent * HEDGE_BUDGET));
  }

  /** 문맥 기록 (이어받아 다시 쓴 문장은 같은 자리를 바꾼다) */
  private remember(id: string, transcript: string, line: string): void {
    const i = this.context.findIndex((c) => c.id === id);
    if (i >= 0) this.context[i] = { id, line, transcript };
    else this.context.push({ id, line, transcript });
    while (this.context.length > CONTEXT_SENTENCES) this.context.shift();
  }

  /** 한도 초과·없는 모델을 바로 기록한다 (다른 모델 답을 쓰게 되어 오류가 묻히는 경우에도) */
  private noteBlocked(model: string, err: ProviderError): void {
    const { quota, pool } = this.deps;
    if (err.kind === 'rate_limit') {
      if (err.quota?.scope === 'perMinute' && err.quota.limit) quota.learn(model, 'perMinute', err.quota.limit);
      quota.backoff(model, err.retryAfterMs ?? 30_000);
    } else if (err.kind === 'daily_quota') {
      if (err.quota?.limit) quota.learn(model, 'daily', err.quota.limit);
      quota.markExhausted(model);
    } else if (err.kind === 'model_not_found') {
      pool.markGone(model);
    }
  }

  private handleError(model: string, batch: QueueItem, error: unknown): void {
    const { pool } = this.deps;
    const err = error instanceof ProviderError ? error : new ProviderError('other', String(error));
    switch (err.kind) {
      case 'rate_limit':
        this.requeue(batch); // 다른 모델이 비어 있으면 바로 그쪽으로 간다
        this.schedule(0);
        break;
      case 'daily_quota': {
        this.requeue(batch);
        const next = pool.best();
        if (next && !pool.allExhausted()) this.status('warn', `${model} 의 오늘 무료 한도를 다 써서 ${next} 로 이어갑니다`);
        this.schedule(0);
        break;
      }
      case 'network': {
        // 연결될 때까지 잠깐씩 다시 보내 본다 (모델 탓이 아니라 다른 모델로 바꿔도 같다)
        this.offlineUntil = this.now() + OFFLINE_RETRY_MS;
        this.requestTimes.pop(); // 서버에 닿지 않았다: '지금 속도로 몇 분' 계산에서 뺀다
        if (this.now() - batch.newestAt < OFFLINE_KEEP_MS) {
          this.requeue(batch);
          this.schedule(OFFLINE_RETRY_MS);
        } else {
          this.discard([batch]);
        }
        if (this.now() - this.offlineNotifiedAt > 30_000) {
          this.offlineNotifiedAt = this.now();
          this.status('error', '인터넷 연결을 확인해 주세요. 연결되면 최근 1분 동안 한 말부터 이어서 자막을 만들어요.');
        }
        break;
      }
      case 'server':
        if (!batch.retried) {
          this.requeue({ ...batch, retried: true, avoid: model });
          this.schedule(pool.list().length > 1 ? 0 : 1_500);
        } else {
          this.discard([batch]);
          this.status('error', `${err.message} — 이 발화는 건너뜁니다`);
        }
        break;
      case 'model_not_found':
        if (pool.list().length === 0) {
          this.dropQueue();
          this.discard([batch]);
          this.fatal(`'${model}' 모델을 이 키로 쓸 수 없습니다. API 키 화면에서 '연결 테스트'를 눌러 주세요.`);
        } else {
          this.requeue(batch);
          this.status('warn', `'${model}' 모델을 더 이상 쓸 수 없어 다른 모델로 바꿉니다`);
          this.schedule(0);
        }
        break;
      case 'auth':
        this.dropQueue();
        this.discard([batch]);
        this.fatal(`${err.message}. 설정에서 키를 확인해 주세요.`);
        break;
      default:
        this.discard([batch]);
        this.status('error', `${err.message} — 이 발화는 건너뜁니다`);
    }
  }

  /** 동시에 보낸 요청이 둘 다 같은 오류로 실패해도 한 번만 알린다 */
  private fatal(message: string): void {
    if (this.fatalReported) return;
    this.fatalReported = true;
    this.deps.onFatal(message);
  }

  /** 맨 앞에서부터 같은 채널로 이어진 구간들을 최대 30초까지 하나로 합친다 (말한 순서 유지). 자막 자리가 정해진 구간은 합치지 않는다 */
  private takeBatch(): QueueItem {
    const channel = this.queue[0].channel;
    const slot = this.queue[0].slot;
    const parts: Float32Array[] = [];
    let total = 0;
    let speechSec = 0;
    let doubtful = true;
    let retried = false;
    const avoid = this.queue[0].avoid;
    const enqueuedAt = this.queue[0].enqueuedAt;
    let newestAt = enqueuedAt;
    let taken = 0;
    for (const item of this.queue) {
      const d = durationSec(item.pcm);
      if (item.channel !== channel || (parts.length > 0 && (total + d > MAX_BATCH_SEC || slot || item.slot))) break;
      parts.push(item.pcm);
      total += d;
      speechSec += item.speechSec;
      doubtful &&= item.doubtful;
      retried ||= item.retried;
      newestAt = Math.max(newestAt, item.newestAt);
      taken++;
    }
    this.queue = this.queue.slice(taken);
    return { channel, pcm: concatWithGap(parts), speechSec, doubtful, retried, avoid, enqueuedAt, newestAt, slot };
  }
}

/** 앞부분 번역 뒤에 뒷부분 번역을 붙인다 */
function append(before: Record<string, string>, after: Record<string, string>): Record<string, string> {
  const out = { ...before };
  for (const [l, t] of Object.entries(after)) out[l] = appendText(out[l] ?? '', t, true);
  return out;
}

/** 소리 표시([음악] (웃음) ♪)를 받아쓰기와 번역에서 지운다 */
function cleanResult(r: SegmentResult): SegmentResult {
  const translations: Record<string, string> = {};
  for (const [l, t] of Object.entries(r.translations)) {
    const clean = stripSoundTags(t);
    if (clean) translations[l] = clean;
  }
  return { ...r, transcript: stripSoundTags(r.transcript), translations };
}
