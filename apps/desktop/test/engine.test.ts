import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pipeline, type PipelineDeps } from '../src/main/pipeline';
import { QuotaTracker, type QuotaState } from '../src/main/quota';
import { ModelPool } from '../src/main/model-pool';
import { ProviderError, classifyGeminiError, parseQuotaHint } from '../src/main/providers/errors';
import { rankGeminiCandidates } from '../src/shared/models';
import { migrateSettings } from '../src/main/settings';
import { DEFAULT_SETTINGS, type Caption, type Settings, type StatusMessage } from '../src/shared/types';
import type { SegmentResult } from '../src/shared/prompts';
import { readFileSync } from 'node:fs';
import { GarbleCheck, WordFilter } from '../src/shared/garble';

const second = (n: number) => new Float32Array(16000 * n);

function memoryStore() {
  let saved: QuotaState | null = null;
  return { load: () => saved, save: (s: QuotaState) => { saved = JSON.parse(JSON.stringify(s)); }, peek: () => saved };
}

interface Call {
  model: string;
  signal?: AbortSignal;
}

/** 모델마다 응답 방식을 정하는 가짜 Gemini */
type Behavior = (call: Call, onPartial?: (p: SegmentResult) => void) => Promise<SegmentResult>;

const ok = (text: string): SegmentResult => ({ lang: 'ko', transcript: text, translations: { vi: `vi:${text}` } });
const after = (ms: number, fn: () => SegmentResult | Promise<SegmentResult>, signal?: AbortSignal) =>
  new Promise<SegmentResult>((resolve, reject) => {
    const t = setTimeout(() => Promise.resolve().then(fn).then(resolve, reject), ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new ProviderError('aborted', 'aborted'));
    });
  });

function setup(models: string[], behaviors: Record<string, Behavior>, overrides: Partial<Settings> = {}, extra: Partial<PipelineDeps> = {}) {
  const settings: Settings = { ...DEFAULT_SETTINGS, requestsPerMinute: 60, dailyRequestLimit: 100, hedgeRequests: true, ...overrides };
  const store = memoryStore();
  const quota = new QuotaTracker(store, () => ({ daily: settings.dailyRequestLimit, perMinute: settings.requestsPerMinute }));
  const pool = new ModelPool(quota, { load: () => null, save: () => undefined });
  pool.setCandidates(models, settings.modelPreference);
  const calls: Call[] = [];
  const captions: Caption[] = [];
  const statuses: StatusMessage[] = [];
  const fatal: string[] = [];
  const transcribe: PipelineDeps['transcribe'] = (model, _wav, _prompt, onPartial, signal) => {
    const call = { model, signal };
    calls.push(call);
    return behaviors[model](call, onPartial);
  };
  const pipeline = new Pipeline({
    getSettings: () => settings,
    transcribe,
    getTranslator: () => null,
    quota,
    pool,
    onCaption: (c) => captions.push(c),
    onStatus: (m) => statuses.push(m),
    onQuota: () => undefined,
    onFatal: (m) => fatal.push(m),
    ...extra,
  });
  return { pipeline, quota, pool, calls, captions, statuses, fatal, store, settings };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-12T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('ModelPool', () => {
  const quota = () => new QuotaTracker(memoryStore(), () => ({ daily: 100, perMinute: 10 }));

  it('잰 값이 없으면 처음 순서대로, 재면 더 빠른 모델을 고른다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b', 'c'], 'fast');
    expect(pool.pick()).toBe('a');
    pool.recordSuccess('a', 11_000, 12_000);
    pool.recordSuccess('a', 11_000, 12_000);
    pool.recordSuccess('b', 1_200, 1_600);
    expect(pool.pick()).toBe('b');
    expect(pool.pick(new Set(['b']))).toBe('c'); // 잰 적 없는 c(처음 짐작 3.3초)가 느린 a(12초)보다 먼저
  });

  it('한도 시계가 1ms 앞서 읽혀도 막힌 게 없는 가장 빠른 모델을 고른다 (분당 한도가 찼을 때만 기다린다)', () => {
    // 앱에서는 묶음과 한도가 시계를 따로 읽어, 그 사이 1ms 가 넘어가면 빠른 모델이 '아직 못 보냄'으로 보였다
    const q = new QuotaTracker(memoryStore(), () => ({ daily: 100, perMinute: 2 }), () => Date.now() + 1);
    const pool = new ModelPool(q, { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b', 'c'], 'fast');
    pool.recordSuccess('a', 900, 1_100);
    pool.recordSuccess('a', 900, 1_100);
    expect(pool.isReady('a')).toBe(true);
    expect(pool.pick()).toBe('a');
    expect(pool.pick(new Set(['a']))).toBe('b');
    expect(pool.info().map((m) => m.state)).toEqual(['ready', 'ready', 'ready']);
    q.noteSent('a');
    q.noteSent('a');
    expect(pool.isReady('a')).toBe(false); // 분당 2번을 다 썼으면 기다린다
    expect(pool.pick()).toBe('b');
    expect(pool.info()[0].state).toBe('limited');
    vi.advanceTimersByTime(60_000);
    expect(pool.pick()).toBe('a');
  });

  it('오류가 두 번 이어지면 30초 쉬고, 쉼이 끝나도 오류가 잦아들 때까지 뒤로 미루며, 없어진 모델은 빼고, 저장된 속도를 이어 쓴다', () => {
    const pool = new ModelPool(quota(), { load: () => ({ b: { ttftMs: 900, totalMs: 1_000, samples: 5, updatedAt: Date.now() } }), save: () => undefined });
    pool.setCandidates(['a', 'b'], 'fast');
    expect(pool.pick()).toBe('b');
    pool.recordFailure('b');
    pool.recordFailure('b');
    expect(pool.isReady('b')).toBe(false);
    expect(pool.pick()).toBe('a');
    vi.advanceTimersByTime(31_000);
    expect(pool.isReady('b')).toBe(true);
    expect(pool.pick()).toBe('a');
    vi.advanceTimersByTime(30 * 60_000); // 오류가 멎은 뒤 30분이면 다시 써 본다
    expect(pool.pick()).toBe('b');
    pool.markGone('b');
    expect(pool.list()).toEqual(['a']);
    expect(pool.info().find((m) => m.id === 'b')?.state).toBe('gone');
  });

  it('없어진 모델은 저장해 두고 다음 실행에서도 빼며, 7일 뒤 다시 써 본다', () => {
    let saved: Record<string, import('../src/main/model-pool').ModelStat> = {};
    const store = { load: () => saved, save: (s: typeof saved) => { saved = JSON.parse(JSON.stringify(s)); } };
    const q = quota();
    const first = new ModelPool(q, store);
    first.setCandidates(['a', 'b'], 'fast');
    first.markGone('a');
    const second = new ModelPool(q, store);
    second.setCandidates(['a', 'b'], 'fast');
    expect(second.list()).toEqual(['b']);
    vi.advanceTimersByTime(8 * 86_400_000);
    const later = new ModelPool(q, store);
    later.setCandidates(['a', 'b'], 'fast');
    expect(later.list()).toEqual(['a', 'b']);
  });

  it('서버 오류·무응답이 이어진 모델은 쉼이 끝나도 느려도 답하는 모델 뒤로 미루고, 시간이 지나면 다시 써 본다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b', 'c'], 'fast');
    pool.recordSuccess('c', 4_000, 5_500);
    pool.recordSuccess('c', 4_000, 5_500);
    expect(pool.pick()).toBe('a'); // 잰 적 없는 a 는 처음 짐작(2.5초)으로 빠르다고 본다
    pool.recordFailure('a'); // 한 번은 조금만 미룬다
    expect(pool.pick()).toBe('b');
    pool.recordFailure('b');
    expect(pool.pick()).toBe('a');
    pool.recordFailure('a'); // 이어지면 오래 미룬다 (+ 30초 쉼)
    expect(pool.pick()).toBe('b');
    pool.recordFailure('b');
    expect(pool.pick()).toBe('c');
    vi.advanceTimersByTime(31_000); // 30초 쉼이 끝나도
    expect(pool.pick()).toBe('c');
    vi.advanceTimersByTime(30 * 60_000);
    expect(pool.pick()).toBe('a');
    expect(pool.info().map((m) => m.latencyMs)).toEqual([null, null, 5_500]);
  });

  it('이번에 답한 모델은 서버 오류 한 번으로는 미루지 않고 두 번 이어지면 미루며, 연결 오류는 넣지 않고, 답하면 오류 기록을 지운다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b'], 'fast');
    pool.recordSuccess('a', 1_000, 1_500);
    pool.recordSuccess('a', 1_000, 1_500);
    pool.recordFailure('a', 'network');
    expect(pool.expectedMs('a')).toBe(1_500);
    pool.recordFailure('a');
    expect(pool.expectedMs('a')).toBe(1_500);
    vi.advanceTimersByTime(31_000); // 두 번 이어진 오류로 30초 쉰 뒤
    expect(pool.pick()).toBe('a');
    pool.recordFailure('a'); // 서버 오류가 두 번 이어짐
    expect(pool.pick()).toBe('b');
    pool.recordSuccess('a', 1_000, 1_500);
    expect(pool.expectedMs('a')).toBe(1_500);
    expect(pool.pick()).toBe('a');
  });

  it('쉬는 중인 모델이라도 (동시에 보낸 요청으로) 답하면 바로 다시 쓴다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b'], 'fast');
    pool.recordFailure('a');
    pool.recordFailure('a');
    expect(pool.isReady('a')).toBe(false);
    pool.recordSuccess('a', 1_000, 1_500);
    expect(pool.isReady('a')).toBe(true);
  });

  it('다른 모델이 먼저 답해 끊긴 요청은 지금 보는 시간보다 빠르게 기록하지 않는다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b'], 'fast');
    const before = pool.expectedMs('b');
    pool.recordSlow('b', 700); // 0.7초 만에 끊겼다고 1초짜리 모델이 되면 안 된다
    expect(pool.expectedMs('b')).toBe(before);
    pool.recordSlow('b', 4_000);
    expect(pool.expectedMs('b')).toBeGreaterThan(before);
  });

  it('더 자연스러운 번역을 고르면 빠른 Lite 보다 Flash 를 먼저 쓴다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['gemini-3.6-flash', 'gemini-3.1-flash-lite'], 'quality');
    pool.recordSuccess('gemini-3.1-flash-lite', 1_000, 1_500);
    pool.recordSuccess('gemini-3.1-flash-lite', 1_000, 1_500);
    pool.recordSuccess('gemini-3.6-flash', 1_800, 2_400);
    pool.recordSuccess('gemini-3.6-flash', 1_800, 2_400);
    expect(pool.pick()).toBe('gemini-3.6-flash');
  });

  it('다른 모델로 한 번 더 보내기까지 2.5~5초 사이에서 그 모델의 첫 글자 시간의 2배로 정한다', () => {
    const pool = new ModelPool(quota(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b', 'c'], 'fast');
    pool.recordSuccess('a', 1_000, 1_400);
    pool.recordSuccess('a', 1_000, 1_400);
    expect(pool.hedgeDelayMs('a')).toBe(2_500);
    pool.recordSuccess('c', 2_000, 2_400);
    pool.recordSuccess('c', 2_000, 2_400);
    expect(pool.hedgeDelayMs('c')).toBe(4_000);
    pool.recordSuccess('b', 9_000, 9_500);
    pool.recordSuccess('b', 9_000, 9_500);
    expect(pool.hedgeDelayMs('b')).toBe(5_000);
  });
});

describe('Pipeline + 모델 묶음', () => {
  it('첫 글자가 늦으면 다른 모델로 한 번 더 보내 먼저 온 답을 쓰고, 늦은 요청은 끊는다', async () => {
    const { pipeline, calls, captions, pool, quota } = setup(['slow', 'fast'], {
      slow: (c) => after(12_000, () => ok('느린 답'), c.signal),
      fast: (_c, onPartial) => after(1_000, () => { onPartial?.(ok('빠른')); return ok('빠른 답'); }),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(calls.map((c) => c.model)).toEqual(['slow', 'fast']);
    expect(captions.filter((c) => c.final).map((c) => c.transcript)).toEqual(['빠른 답']);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(quota.used('slow') + quota.used('fast')).toBe(2); // 끊은 요청도 사용량에 넣는다
    expect(pool.pick()).toBe('fast'); // 다음부터는 빠른 모델 먼저
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final)).toHaveLength(1);
  });

  it('한 번 더 보내기는 최근 요청의 25%까지만 한다', async () => {
    const { pipeline, calls } = setup(['slow', 'fast'], {
      slow: (c) => after(9_000, () => ok('늦음'), c.signal),
      fast: (c) => after(9_000, () => ok('이쪽도 늦음'), c.signal),
    }, { requestsPerMinute: 1000 });
    for (let i = 0; i < 20; i++) {
      pipeline.enqueue('teacher', second(1));
      await vi.advanceTimersByTimeAsync(20_000);
    }
    const hedges = calls.length - 20;
    expect(hedges).toBeGreaterThan(0);
    expect(hedges).toBeLessThanOrEqual(5);
  });

  it('첫 글자가 제때 오면 한 번 더 보내지 않는다', async () => {
    const { pipeline, calls, captions } = setup(['a', 'b'], {
      a: (_c, onPartial) => after(800, () => { onPartial?.(ok('부분')); return after(3_000, () => ok('다 받음')); }),
      b: () => after(500, () => ok('b')),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(calls.map((c) => c.model)).toEqual(['a']);
    expect(captions.at(-1)?.transcript).toBe('다 받음');
  });

  it('무료 한도가 빠듯하거나 설정에서 끄면 한 번 더 보내지 않는다', async () => {
    const slow: Behavior = (c) => after(6_000, () => ok('a'), c.signal);
    const off = setup(['a', 'b'], { a: slow, b: () => after(100, () => ok('b')) }, { hedgeRequests: false });
    off.pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(off.calls.map((c) => c.model)).toEqual(['a']);

    const tight = setup(['a', 'b'], { a: slow, b: () => after(100, () => ok('b')) }, { dailyRequestLimit: 10 });
    for (let i = 0; i < 9; i++) { tight.quota.count('a'); tight.quota.count('b'); }
    tight.pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(tight.calls.map((c) => c.model)).toEqual(['a']);
  });

  it('연결·서버 오류는 기다리지 않고 다른 모델로 바로 넘긴다', async () => {
    const { pipeline, calls, captions, statuses } = setup(['a', 'b'], {
      a: () => after(300, () => { throw new ProviderError('server', '503'); }),
      b: () => after(500, () => ok('b 가 받음')),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(900);
    expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
    expect(captions.at(-1)).toMatchObject({ transcript: 'b 가 받음', final: true });
    expect(statuses.filter((s) => s.level === 'error')).toHaveLength(0);
  });

  it('한 번도 답하지 못하고 서버 오류를 낸 모델은 다음 구간부터 느려도 답한 모델 뒤로 미룬다', async () => {
    const { pipeline, calls, captions } = setup(['a', 'b'], {
      a: () => after(300, () => { throw new ProviderError('server', '503'); }),
      b: () => after(4_000, () => ok('b 가 받음')),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(5_000);
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.map((c) => c.model)).toEqual(['a', 'b', 'b']);
    expect(captions.filter((c) => c.final)).toHaveLength(2);
  });

  it('다른 모델로 넘겨 받다 모두 실패한 구간은, 마지막에 실패한 모델을 피해 잘 답하던 모델로 다시 보낸다', async () => {
    let n = 0;
    const down: Behavior = () => after(300, () => { throw new ProviderError('server', '503'); });
    const { pipeline, calls, captions, statuses } = setup(['a', 'b', 'c'], {
      a: () => (n++ === 1 ? down({ model: 'a' }) : after(2_000, () => ok(`a 의 답 ${n}`))),
      b: down,
      c: down,
    });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(3_000);
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.map((c) => c.model)).toEqual(['a', 'a', 'b', 'c', 'a']);
    expect(captions.at(-1)).toMatchObject({ final: true });
    expect(captions.at(-1)?.transcript).toContain('a 의 답 3');
    expect(statuses.some((s) => s.text.includes('건너뜁니다'))).toBe(false);
  });

  it('다른 모델로 넘겨 받다 난 없는 모델(404)·일일 한도(429) 오류는 처음 보낸 모델이 아니라 그 모델 탓으로 본다', async () => {
    const down: Behavior = () => after(300, () => { throw new ProviderError('server', '503'); });
    const gone = setup(['a', 'b', 'c'], { a: down, b: () => Promise.reject(new ProviderError('model_not_found', '404')), c: () => after(500, () => ok('c 가 받음')) });
    gone.pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(gone.calls.map((c) => c.model)).toEqual(['a', 'b', 'c']);
    expect(gone.pool.list()).toEqual(['a', 'c']);
    expect(gone.captions.at(-1)).toMatchObject({ transcript: 'c 가 받음', final: true });

    const spent = setup(['a', 'b', 'c'], { a: down, b: () => Promise.reject(new ProviderError('daily_quota', '429', undefined, { scope: 'daily', limit: 20 })), c: () => after(500, () => ok('c 가 받음')) });
    spent.pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(spent.quota.isExhausted('b')).toBe(true);
    expect(spent.quota.isExhausted('a')).toBe(false);
    expect(spent.statuses.some((m) => m.text.includes('b 의 오늘 무료 한도를 다 써서'))).toBe(true);
    expect(spent.captions.at(-1)).toMatchObject({ transcript: 'c 가 받음', final: true });
  });

  it('분당 한도(429)에 걸린 모델은 쉬게 하고 다른 모델로 바로 보내며, 알려준 한도 값을 배운다', async () => {
    let first = true;
    const { pipeline, calls, captions, quota } = setup(['a', 'b'], {
      a: () => {
        if (first) { first = false; return Promise.reject(new ProviderError('rate_limit', '429', 40_000, { scope: 'perMinute', limit: 15 })); }
        return Promise.resolve(ok('a'));
      },
      b: () => Promise.resolve(ok('b 가 받음')),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(10);
    expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
    expect(captions.at(-1)?.transcript).toBe('b 가 받음');
    expect(quota.limits('a').perMinute).toBe(15);
    expect(quota.waitUntil('a')).not.toBeNull();
  });

  it('일일 한도(429)는 그 모델만 오늘 끝으로 보고, 알려준 하루 한도를 저장한다', async () => {
    const { pipeline, calls, quota, store, statuses } = setup(['a', 'b'], {
      a: () => Promise.reject(new ProviderError('daily_quota', '429', undefined, { scope: 'daily', limit: 20 })),
      b: () => Promise.resolve(ok('b')),
    });
    pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
    expect(quota.isExhausted('a')).toBe(true);
    expect(store.peek()?.limits?.a?.daily).toBe(20);
    expect(statuses.some((s) => s.text.includes('a 의 오늘 무료 한도를 다 써서 b 로'))).toBe(true);
  });

  it('없어진 모델(404)은 빼고 다른 모델로 이어가며, 하나도 안 남을 때만 멈춘다', async () => {
    const gone: Behavior = () => Promise.reject(new ProviderError('model_not_found', '404'));
    const two = setup(['a', 'b'], { a: gone, b: () => Promise.resolve(ok('b')) });
    two.pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(two.captions.at(-1)?.transcript).toBe('b');
    expect(two.fatal).toEqual([]);
    expect(two.pool.list()).toEqual(['b']);

    const one = setup(['a'], { a: gone });
    one.pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(one.fatal).toHaveLength(1);
  });

  it('첫 글자가 10초 안에 안 오면 그 요청을 끊고 다른 모델로 넘긴다 (한 번 더 보내기를 꺼도)', async () => {
    const { pipeline, calls, captions } = setup(['stuck', 'b'], {
      stuck: (c) => after(60_000, () => ok('너무 늦은 답'), c.signal),
      b: () => after(800, () => ok('b 가 받음')),
    }, { hedgeRequests: false });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(calls.map((c) => c.model)).toEqual(['stuck', 'b']);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(captions.at(-1)).toMatchObject({ transcript: 'b 가 받음', final: true });
  });

  it('받는 중에 같은 번역을 또 쓰기 시작하면(모델 고장) 그 요청을 끊고 다른 모델 답을 쓴다', async () => {
    const looping = (text: string): SegmentResult => ({ ...ok(text), translations: { ru: 'Команда' }, looping: true });
    const { pipeline, calls, captions } = setup(['loop', 'b'], {
      loop: (c, onPartial) => after(700, () => {
        onPartial?.({ ...ok('지질조사국 천문지질학팀'), translations: { ru: 'Команда астрогеологии' } });
        return after(300, () => { onPartial?.(looping('지질조사국 천문지질학팀')); return after(30_000, () => ok('끝없음'), c.signal); }, c.signal);
      }, c.signal),
      b: () => after(900, () => ok('b 가 받음')),
    }, { hedgeRequests: false, studentLanguages: ['ru'] });
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(calls.map((c) => c.model)).toEqual(['loop', 'b']);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(captions.at(-1)).toMatchObject({ transcript: 'b 가 받음', final: true });
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final)).toHaveLength(1);
  });

  it('한두 글자만 되풀이한 받아쓰기(모델 고장)는 보여주지 않고 다른 모델로 다시 받는다', async () => {
    const { pipeline, calls, captions } = setup(['glitch', 'b'], {
      glitch: (c, onPartial) => after(600, () => {
        onPartial?.({ ...ok('ʆʆʆʆ ʆʆʆʆʆʆ'), translations: {} });
        return after(1_500, () => ok('ʆʆʆʆ ʆʆʆʆʆʆ ʆʆʆʆʆ ʆʆʆʆʆ'), c.signal);
      }, c.signal),
      b: () => after(900, () => ok('잎의 엽록체에서 햇빛을 이용해')),
    }, { hedgeRequests: false });
    pipeline.enqueue('auto', second(4));
    await vi.runAllTimersAsync();
    expect(calls.map((c) => c.model)).toEqual(['glitch', 'b']);
    expect(captions.some((c) => c.transcript.includes('ʆ'))).toBe(false);
    expect(captions.at(-1)).toMatchObject({ speaker: 'teacher', transcript: '잎의 엽록체에서 햇빛을 이용해', translations: { vi: 'vi:잎의 엽록체에서 햇빛을 이용해' }, final: true });
  });

  it('끊긴 문장을 이어받는 답에 되풀이 표시(〃)가 나오면 보여주지 않고 다른 모델로 문장 전체 번역을 다시 받는다', async () => {
    let aCalls = 0;
    const { pipeline, calls, captions } = setup(['a', 'b'], {
      a: (c, onPartial) => {
        aCalls++;
        if (aCalls === 1) return after(700, () => ({ lang: 'ko', transcript: '잎의 엽록체에서 물로', translations: { ru: 'В хлоропластах листьев из воды' }, complete: false }));
        return after(600, () => {
          onPartial?.({ lang: 'ko', transcript: '〃〃포도당을 만들', translations: {} });
          return after(400, () => ({ lang: 'ko', transcript: '〃〃포도당을 만들어요.', translations: { ru: 'С исадуждейи и вади' }, complete: true }), c.signal);
        }, c.signal);
      },
      b: () => after(900, () => ({ lang: 'ko', transcript: '포도당을 만들어요.', translations: { ru: 'В хлоропластах листьев из воды образуется глюкоза.' }, complete: true })),
    }, { hedgeRequests: false, studentLanguages: ['ru'] });
    pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(calls.map((c) => c.model)).toEqual(['a', 'a', 'b']);
    expect(calls[1].signal?.aborted).toBe(true);
    expect(captions.some((c) => c.transcript.includes('〃') || (c.translations.ru ?? '').includes('исадуждейи'))).toBe(false);
    const finals = captions.filter((c) => c.final);
    expect(finals.at(-1)).toMatchObject({ id: finals[0].id, transcript: '잎의 엽록체에서 물로 포도당을 만들어요.', translations: { ru: 'В хлоропластах листьев из воды образуется глюкоза.' } });
  });

  describe('없는 낱말 (모델 고장)', () => {
    const russian = new WordFilter(new Uint8Array(readFileSync(new URL('../src/main/lexicon/ru-words.bloom', import.meta.url))));
    const ruText = (transcript: string, ru: string): SegmentResult => ({ lang: 'ko', transcript, translations: { ru }, complete: true });
    const T2 = '교과서 32쪽을 펴고 그림을 같이 봅시다.';
    const GOOD = 'Откройте учебник на странице 32 и давайте посмотрим на картинку вместе.';

    it('처음 받은 답에 없는 러시아어 낱말이 보이면 보여주지 않고 다른 모델로 다시 받는다 (실제 점검: "Все адвайте ведущие действитегии...")', async () => {
      const { pipeline, calls, captions } = setup(['a', 'b'], {
        a: (c, onPartial) => after(600, () => {
          onPartial?.(ruText(T2, 'Все адвай'));
          onPartial?.(ruText(T2, 'Все адвайте ведущ'));
          return after(400, () => ruText(T2, 'Все адвайте ведущие действитегии...'), c.signal);
        }, c.signal),
        b: () => after(900, () => ruText(T2, GOOD)),
      }, { hedgeRequests: false, studentLanguages: ['ru'] }, { garble: new GarbleCheck(russian) });
      pipeline.enqueue('teacher', second(4));
      await vi.runAllTimersAsync();
      expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
      expect(calls[0].signal?.aborted).toBe(true); // 끝까지 기다리지 않고 끊었다
      expect(captions.some((c) => (c.translations.ru ?? '').includes('адвайте'))).toBe(false);
      expect(captions.filter((c) => c.final)).toHaveLength(1);
      expect(captions.at(-1)).toMatchObject({ transcript: T2, translations: { ru: GOOD }, final: true });
    });

    it('받는 동안은 몰랐어도 다 받은 답의 마지막 낱말이 없는 낱말이면 다른 모델로 다시 받는다 (실제 점검: "В грудах, будфте")', async () => {
      const { pipeline, calls, captions } = setup(['a', 'b'], {
        a: () => after(700, () => ruText('모둠별로', 'В грудах, будфте')),
        b: () => after(800, () => ruText('모둠별로', 'По группам')),
      }, { hedgeRequests: false, studentLanguages: ['ru'] }, { garble: new GarbleCheck(russian) });
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
      expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
      expect(captions.filter((c) => c.final).map((c) => c.translations.ru)).toEqual(['По группам']);
    });

    it('다른 모델도 같은 낱말을 쓰면 그 답을 쓰고, 그 수업 동안은 그 낱말로 다시 묻지 않는다 (사전에 없는 한국 문화 낱말)', async () => {
      const { pipeline, calls, captions } = setup(['a', 'b'], {
        a: () => after(700, () => ruText('윷놀이를 했어요.', 'Мы играли в юттори.')),
        b: () => after(800, () => ruText('윷놀이를 했어요.', 'Мы играли в юттори.')),
      }, { hedgeRequests: false, studentLanguages: ['ru'] }, { garble: new GarbleCheck(russian) });
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
      expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
      expect(captions.at(-1)).toMatchObject({ translations: { ru: 'Мы играли в юттори.' }, final: true });
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
      expect(calls).toHaveLength(3); // 두 번째 문장은 처음 받은 답을 그대로 썼다 (다시 묻지 않음)
      expect(captions.at(-1)).toMatchObject({ translations: { ru: 'Мы играли в юттори.' }, final: true });
    });

    it('쓸 수 있는 모델이 하나뿐이면 그 모델로 한 번만 더 받고, 그 답은 그대로 쓴다 (한 문장에 요청 2번까지)', async () => {
      let n = 0;
      const { pipeline, calls, captions } = setup(['a'], {
        a: () => after(700, () => ruText('모둠별로', ++n === 1 ? 'В грудах, будфте' : 'По грyппам, будфте')),
      }, { hedgeRequests: false, studentLanguages: ['ru'] }, { garble: new GarbleCheck(russian) });
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
      expect(calls.map((c) => c.model)).toEqual(['a', 'a']);
      expect(captions.filter((c) => c.final)).toHaveLength(1);
      expect(captions.at(-1)).toMatchObject({ translations: { ru: 'По грyппам, будфте' }, final: true });
    });

    it('한글 받아쓰기에 완성형에 없는 음절이 나오면 다른 모델로 다시 받는다 (실제 점검: "입읐영녹체에섖…")', async () => {
      const { pipeline, calls, captions } = setup(['a', 'b'], {
        a: (c, onPartial) => after(600, () => {
          onPartial?.({ lang: 'ko', transcript: '입읐영녹체에섖', translations: {} });
          return after(600, () => ruText('입읐영녹체에섖행빛을이용해', 'В листьях'), c.signal);
        }, c.signal),
        b: () => after(900, () => ruText('잎의 엽록체에서 햇빛을 이용해', 'В хлоропластах листьев с помощью солнечного света')),
      }, { hedgeRequests: false, studentLanguages: ['ru'] }, { garble: new GarbleCheck(russian) });
      pipeline.enqueue('teacher', second(3));
      await vi.runAllTimersAsync();
      expect(calls.map((c) => c.model)).toEqual(['a', 'b']);
      expect(captions.some((c) => c.transcript.includes('읐'))).toBe(false);
      expect(captions.at(-1)).toMatchObject({ transcript: '잎의 엽록체에서 햇빛을 이용해', final: true });
    });
  });

  it('첫 글자 뒤 답이 몇 초 안에 끝나지 않으면 그 요청을 끊고 다른 모델로 넘긴다', async () => {
    const { pipeline, calls, captions } = setup(['stall', 'b'], {
      stall: (c, onPartial) => after(800, () => { onPartial?.(ok('지질조사국')); return after(29_000, () => ok('너무 늦은 답'), c.signal); }, c.signal),
      b: () => after(1_200, () => ok('b 가 받음')),
    }, { hedgeRequests: false, studentLanguages: ['ru'] });
    pipeline.enqueue('teacher', second(3));
    // 첫 글자 0.8초 + 답 기다림 3.3초 → 4.1초에 넘기고, b 가 1.2초 뒤 답한다
    await vi.advanceTimersByTimeAsync(4_000);
    expect(calls.map((c) => c.model)).toEqual(['stall']);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(calls.map((c) => c.model)).toEqual(['stall', 'b']);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(captions.at(-1)).toMatchObject({ transcript: 'b 가 받음', final: true });
  });

  it('자동 채널에서 외국어 문장을 ko 로 잘못 붙이면 학생 말로 한 번 더 물어 한국어 번역을 받는다', async () => {
    const prompts: string[] = [];
    const settings: Settings = { ...DEFAULT_SETTINGS, requestsPerMinute: 60, dailyRequestLimit: 100, hedgeRequests: false };
    const quota = new QuotaTracker(memoryStore(), () => ({ daily: 100, perMinute: 60 }));
    const pool = new ModelPool(quota, { load: () => null, save: () => undefined });
    pool.setCandidates(['a'], 'fast');
    const captions: Caption[] = [];
    const pipeline = new Pipeline({
      getSettings: () => settings,
      transcribe: async (_m, _w, prompt): Promise<SegmentResult> => {
        prompts.push(prompt);
        return prompts.length === 1
          ? { lang: 'ko', transcript: 'Thưa cô, em chưa hiểu phần này ạ.', translations: { vi: 'Thưa cô, em chưa hiểu phần này ạ.' } }
          : { lang: 'vi', transcript: 'Thưa cô, em chưa hiểu phần này ạ.', translations: { ko: '선생님, 이 부분을 아직 이해 못 했어요.' } };
      },
      getTranslator: () => null,
      quota,
      pool,
      onCaption: (c) => captions.push(c),
      onStatus: () => undefined,
      onQuota: () => undefined,
      onFatal: () => undefined,
    });
    pipeline.enqueue('auto', second(3));
    await vi.runAllTimersAsync();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('student');
    expect(captions.at(-1)).toMatchObject({ speaker: 'student', lang: 'vi', translations: { ko: '선생님, 이 부분을 아직 이해 못 했어요.' } });
  });

  it('남은 사용량은 묶음 전체로, 남은 수업 시간은 분당 요청 수로 짐작한다', async () => {
    const { pipeline, quota } = setup(['a', 'b'], { a: () => Promise.resolve(ok('a')), b: () => Promise.resolve(ok('b')) }, { dailyRequestLimit: 120 });
    for (let i = 0; i < 20; i++) quota.count('a');
    const q = pipeline.quotaStatus();
    expect(q).toMatchObject({ used: 20, limit: 240, remaining: 220, pressure: 'normal' });
    expect(q.minutesLeft).toBe(Math.floor(220 / 12)); // 빠르게: 분당 약 12회
    expect(q.models.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('자막 지연은 구간이 들어온 때(말이 끝난 직후)부터 잰다', async () => {
    const { pipeline, captions } = setup(['a'], { a: () => after(1_500, () => ok('x')) });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(captions.at(-1)?.latencyMs).toBe(1_500);
    expect(pipeline.quotaStatus().recentLatencyMs).toBe(1_500);
  });
});

describe('429 한도 정보·후보 모델·설정 옮기기', () => {
  it('quotaId·quotaValue 에서 어떤 한도인지와 값을 읽는다', () => {
    const body = '{"error":{"code":429,"details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier","quotaValue":"1000"}]},{"retryDelay":"20s"}]}}';
    expect(parseQuotaHint(body)).toEqual({ scope: 'daily', limit: 1000 });
    const e = classifyGeminiError({ status: 429, message: body });
    expect(e.kind).toBe('daily_quota');
    expect(e.quota?.limit).toBe(1000);
    expect(classifyGeminiError({ status: 429, message: '"quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "quotaValue": "15"' }).quota).toEqual({ scope: 'perMinute', limit: 15 });
    expect(parseQuotaHint('"quotaId":"GenerateContentInputTokensPerModelPerMinute-FreeTier"')?.scope).toBe('tokens');
  });

  it('끊긴 스트림·502·없어진 모델을 알맞게 나눈다', () => {
    expect(classifyGeminiError(new Error('Incomplete JSON segment at the end')).kind).toBe('server');
    expect(classifyGeminiError({ message: '{"error":{"message":"upstream request failed","code":502}}' }).kind).toBe('server');
    expect(classifyGeminiError({ message: 'This model models/gemini-2.5-flash-lite is no longer available to new users.' }).kind).toBe('model_not_found');
  });

  it('후보: 오디오를 받는 Flash 계열만, 선호에 따라 Lite 또는 Flash 먼저', () => {
    const names = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash', 'gemini-3-flash-preview',
      'gemini-flash-lite-latest', 'gemini-3.8-flash-tts', 'gemini-3.8-live', 'gemini-3.5-transcribe', 'gemini-2.0-flash', 'gemini-3.1-pro-preview'];
    expect(rankGeminiCandidates(names, 'fast')).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash', 'gemini-3-flash-preview']);
    expect(rankGeminiCandidates(names, 'quality').slice(0, 2)).toEqual(['gemini-3.5-flash', 'gemini-3-flash-preview']);
  });

  it('v0.4 설정을 옮기면 자동 모델 묶음을 켜고, 예전에 고른 Flash 는 "자연스러운 번역" 선호로 옮긴다', () => {
    expect(migrateSettings({ settingsVersion: 2, geminiModel: 'gemini-3.5-flash' })).toMatchObject({ geminiModelMode: 'auto', modelPreference: 'quality', onboarded: true, settingsVersion: 3 });
    expect(migrateSettings({ settingsVersion: 2, geminiModel: 'gemini-3.5-flash-lite' })).toMatchObject({ modelPreference: 'fast', onboarded: true });
    expect(migrateSettings({})).toMatchObject({ settingsVersion: 3 });
    expect(migrateSettings({}).onboarded).toBeUndefined(); // 처음 설치는 처음 설정 화면을 보여준다
  });
});
