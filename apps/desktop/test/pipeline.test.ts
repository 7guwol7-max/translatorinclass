import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pipeline, type PipelineDeps } from '../src/main/pipeline';
import { QuotaTracker, nextPacificMidnight, pacificDay, type QuotaState } from '../src/main/quota';
import { ModelPool } from '../src/main/model-pool';
import { ProviderError, classifyGeminiError } from '../src/main/providers/errors';
import type { Caption, Settings, StatusMessage } from '../src/shared/types';
import { DEFAULT_SETTINGS } from '../src/shared/types';
import { parsePartialSegment, parseSegmentResult, type SegmentResult } from '../src/shared/prompts';

const second = (n: number) => new Float32Array(16000 * n);

function memoryStore() {
  let saved: QuotaState | null = null;
  return { load: () => saved, save: (s: QuotaState) => { saved = JSON.parse(JSON.stringify(s)); }, peek: () => saved };
}

function makePool(quota: QuotaTracker, models: string[]) {
  const pool = new ModelPool(quota, { load: () => null, save: () => undefined });
  pool.setCandidates(models, 'fast');
  return pool;
}

function setup(overrides: Partial<Settings> = {}, transcribe?: PipelineDeps['transcribe'], models?: string[]) {
  const settings: Settings = { ...DEFAULT_SETTINGS, requestsPerMinute: 60, dailyRequestLimit: 100, hedgeRequests: false, ...overrides };
  const quota = new QuotaTracker(memoryStore(), () => ({ daily: settings.dailyRequestLimit, perMinute: settings.requestsPerMinute }));
  const pool = makePool(quota, models ?? [settings.geminiModel, settings.geminiFallbackModel].filter(Boolean));
  const captions: Caption[] = [];
  const statuses: StatusMessage[] = [];
  const fatal: string[] = [];
  const calls: { model: string; prompt: string; wavBytes: number }[] = [];
  const defaultTranscribe: PipelineDeps['transcribe'] = async (model, wav, prompt) => {
    calls.push({ model, prompt, wavBytes: wav.length });
    return { lang: 'ko', transcript: `문장 ${calls.length}`, translations: { vi: `câu ${calls.length}`, zh: `句子 ${calls.length}`, en: 'extra' } };
  };
  const pipeline = new Pipeline({
    getSettings: () => settings,
    transcribe: transcribe ?? defaultTranscribe,
    getTranslator: () => null,
    quota,
    pool,
    onCaption: (c) => captions.push(c),
    onStatus: (m) => statuses.push(m),
    onQuota: () => undefined,
    onFatal: (m) => fatal.push(m),
  });
  return { pipeline, settings, quota, pool, captions, statuses, fatal, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-12T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('Pipeline', () => {
  it('구간 하나를 받아쓰고 학생 언어로만 번역한 자막을 낸다', async () => {
    const { pipeline, captions, calls } = setup();
    pipeline.enqueue('teacher', second(3));
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain('teacher speaking Korean');
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({ speaker: 'teacher', lang: 'ko', transcript: '문장 1', translations: { vi: 'câu 1', zh: '句子 1' }, final: true, seq: 0 });
    expect(captions[0].translations.en).toBeUndefined();
  });

  it('자막 자리가 정해진 구간(Live 가 놓친 말)은 그 자리에 쓰고, 다른 구간과 합치지 않는다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { pipeline, captions, calls } = setup({}, async (model, wav, prompt) => {
      calls.push({ model, prompt, wavBytes: wav.length });
      if (calls.length <= 2) await gate;
      return { lang: 'ko', transcript: `문장 ${calls.length}`, translations: { vi: 'câu' } };
    });
    expect(pipeline.nextSeq()).toBe(0); // Live 가 먼저 자리를 잡는다
    pipeline.enqueue('teacher', second(1)); // 바쁘게 만들기
    pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(0);
    const endedAt = Date.now() - 4_000;
    pipeline.enqueue('teacher', second(2), { id: 'live-a', seq: 0, ts: 123, endedAt });
    pipeline.enqueue('teacher', second(2));
    release();
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(4); // 자리가 정해진 구간은 뒤 구간과 합치지 않았다
    const slotted = captions.find((c) => c.id === 'live-a' && c.final)!;
    expect(slotted).toMatchObject({ seq: 0, ts: 123 });
    expect(slotted.latencyMs).toBeGreaterThanOrEqual(4_000); // 말이 끝난 때부터 잰다
    expect(captions.filter((c) => c.final).map((c) => c.seq).sort()).toEqual([0, 1, 2, 3]);
  });

  describe('Live 가 문장을 끝까지 받지 못해 다시 받는 자막', () => {
    const shown = { speaker: 'teacher' as const, lang: 'ko', transcript: '내용을 아직 확인하지', translations: { vi: 'Cô vẫn chưa' } };
    const slot = () => ({ id: 'live-a', seq: 0, ts: 1, endedAt: Date.now(), shown: { ...shown } });
    const whole: SegmentResult = { lang: 'ko', transcript: '내용을 아직 확인하지 않았어요.', translations: { vi: 'Cô vẫn chưa kiểm tra.' } };

    it('새 답이 화면의 글만큼 길어질 때까지 그대로 두고, 다 오면 문장 전체로 바꾼다', async () => {
      const { pipeline, captions } = setup({ studentLanguages: ['vi'] }, async (_m, _w, _p, onPartial) => {
        onPartial?.({ lang: 'ko', transcript: '내용을', translations: {} });
        await new Promise((r) => setTimeout(r, 200));
        onPartial?.({ lang: 'ko', transcript: '내용을 아직 확인하지 않았', translations: {} });
        await new Promise((r) => setTimeout(r, 200));
        return whole;
      });
      pipeline.enqueue('teacher', second(2), slot());
      await vi.runAllTimersAsync();
      expect(captions.every((c) => c.id === 'live-a' && c.transcript.length >= shown.transcript.length && !c.removed)).toBe(true);
      expect(captions[0]).toMatchObject({ final: false, translations: { vi: 'Cô vẫn chưa' } }); // 번역도 비우지 않는다
      expect(captions.at(-1)).toMatchObject({ final: true, ...whole });
    });

    it('받지 못하거나 더 짧게 오면 Live 가 받은 데까지로 확정한다', async () => {
      const answers: PipelineDeps['transcribe'][] = [
        async () => { throw new ProviderError('bad_request', '못 받음'); },
        async () => ({ lang: 'ko', transcript: '내용', translations: { vi: 'Nội dung' } }),
        async () => ({ lang: 'ko', transcript: '', translations: {} }),
      ];
      for (const answer of answers) {
        const { pipeline, captions } = setup({ studentLanguages: ['vi'] }, answer);
        pipeline.enqueue('teacher', second(2), slot());
        await vi.runAllTimersAsync();
        expect(captions.at(-1)).toMatchObject({ id: 'live-a', final: true, ...shown });
        expect(captions.some((c) => c.removed)).toBe(false);
      }
    });

    it('기다리던 앞 문장에 이어 붙이지 않고 그 자리에 쓴다', async () => {
      let n = 0;
      const { pipeline, captions } = setup({ studentLanguages: ['vi'] }, async () => (n++ === 0
        ? { lang: 'ko', transcript: '교과서를', translations: { vi: 'Sách' }, complete: false }
        : { ...whole, complete: true }));
      pipeline.enqueue('teacher', second(1));
      await vi.advanceTimersByTimeAsync(100);
      pipeline.enqueue('teacher', second(2), { ...slot(), seq: pipeline.nextSeq() });
      await vi.runAllTimersAsync();
      expect(captions.filter((c) => c.id === 'live-a').at(-1)).toMatchObject({ final: true, ...whole });
      expect(captions.filter((c) => c.id !== 'live-a').at(-1)).toMatchObject({ transcript: '교과서를' });
    });
  });

  describe('앞 구간의 답이 오기 전에 문장 뒷부분을 보냈을 때', () => {
    interface Step { partialAt?: number; doneAt: number; result: SegmentResult; error?: ProviderError; partial?: SegmentResult }
    const ko = (transcript: string, viText: string, complete = true): SegmentResult => ({ lang: 'ko', transcript, translations: { vi: viText }, complete });
    /** 구간 1 을 보내고 0.4초 뒤 구간 2 를 보낸다 */
    async function run(steps: Step[], settings: Partial<Settings> = {}) {
      const prompts: string[] = [];
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const t = setup({ studentLanguages: ['vi'], ...settings }, async (_m, _w, prompt, onPartial) => {
        const step = steps[prompts.push(prompt) - 1] ?? steps.at(-1)!;
        if (step.partialAt !== undefined) {
          await wait(step.partialAt);
          onPartial?.(step.partial ?? step.result);
        }
        await wait(step.doneAt - (step.partialAt ?? 0));
        if (step.error) throw step.error;
        return step.result;
      });
      t.pipeline.enqueue('teacher', second(1));
      await vi.advanceTimersByTimeAsync(400);
      t.pipeline.enqueue('teacher', second(1));
      await vi.runAllTimersAsync();
      const screen = new Map<string, Caption>();
      for (const c of t.captions) if (c.removed) screen.delete(c.id); else screen.set(c.id, c);
      return { ...t, prompts, screen: [...screen.values()].sort((a, b) => a.seq - b.seq) };
    }

    it('앞 구간의 받아쓰기가 문장 가운데서 멈춘 것이 보이면 바로 이어받아 문장 전체를 번역한다', async () => {
      const first = ko('아직 확인하지', 'Vẫn chưa', false);
      for (const doneAt of [600, 3_000]) { // 앞 답이 먼저 끝나든, 뒷부분보다 늦게 끝나든
        const r = await run([{ partialAt: 200, doneAt, result: first }, { doneAt: 800, result: ko('않았어요.', 'Cô vẫn chưa kiểm tra.') }]);
        expect(r.prompts[1]).toContain('«아직 확인하지»');
        expect(r.screen).toMatchObject([{ final: true, seq: 0, transcript: '아직 확인하지 않았어요.', translations: { vi: 'Cô vẫn chưa kiểm tra.' } }]);
        expect(r.calls.length + r.prompts.length).toBe(2);
      }
    });

    it('뒷부분을 이미 보낸 뒤에 알았으면 두 자막을 한 줄로 합친다 (요청을 더 보내지 않는다)', async () => {
      const first = ko('아직 확인하지', 'Vẫn chưa', false);
      for (const [a, b] of [[900, 1_500], [2_500, 800]]) { // 뒷부분을 받는 중에, 또는 다 받은 뒤에
        const r = await run([{ doneAt: a, result: first }, { partialAt: 300, doneAt: b, result: ko('않았어요.', 'kiểm tra.') }]);
        expect(r.prompts).toHaveLength(2);
        expect(r.screen).toMatchObject([{ final: true, seq: 0, transcript: '아직 확인하지 않았어요.', translations: { vi: 'Vẫn chưa kiểm tra.' } }]);
      }
    });

    it('앞 문장이 끝났으면 합치지 않는다', async () => {
      const r = await run([{ partialAt: 200, doneAt: 1_500, result: ko('책을 펴세요.', 'Mở sách ra.') }, { doneAt: 500, result: ko('시작할게요.', 'Bắt đầu nhé.') }]);
      expect(r.screen.map((c) => c.transcript)).toEqual(['책을 펴세요.', '시작할게요.']);
    });

    it('이어받은 뒤 앞 구간의 답이 실패하면 앞 구간은 다시 받고, 뒷부분은 자기 자막으로 낸다', async () => {
      const r = await run([
        { partialAt: 200, doneAt: 600, result: ko('아직 확인하지', 'Vẫn chưa', false), error: new ProviderError('rate_limit', '429') },
        { doneAt: 900, result: ko('않았어요.', 'kiểm tra.') },
        { doneAt: 300, result: ko('아직 확인하지', 'Vẫn chưa', false) },
      ]);
      expect(r.screen.map((c) => c.transcript).join(' ')).toBe('아직 확인하지 않았어요.');
      expect(r.screen.every((c) => c.final)).toBe(true);
    });

    it('이어받아 쓰기 시작한 뒷부분이 버려지거나 실패해도, 앞 자막은 다 받은 글로 남는다', async () => {
      const early = ko('아직 확인하지', 'Vẫn', false);
      const whole = ko('아직 확인하지', 'Vẫn chưa kiểm', false);
      for (const doneAt of [600, 2_500]) { // 앞 답이 뒷부분보다 먼저 끝나든, 나중에 끝나든
        const noise = await run([{ partialAt: 200, partial: early, doneAt, result: whole }, { partialAt: 300, partial: ko('않았', 'Vẫn chưa kiểm tra'), doneAt: 900, result: ko('시청해 주셔서 감사합니다.', 'Cảm ơn đã xem.') }]);
        expect(noise.screen).toMatchObject([{ final: true, transcript: '아직 확인하지', translations: { vi: 'Vẫn chưa kiểm' } }]);
        const failed = await run([
          { partialAt: 200, partial: early, doneAt, result: whole },
          { partialAt: 300, partial: ko('않았', 'Vẫn chưa kiểm tra'), doneAt: 900, result: whole, error: new ProviderError('rate_limit', '429') },
          { doneAt: 300, result: ko('않았어요.', 'Vẫn chưa kiểm tra xong.') },
        ]);
        expect(failed.screen.map((c) => c.transcript).join(' ')).toBe('아직 확인하지 않았어요.');
        expect(failed.screen.every((c) => c.final)).toBe(true);
        expect(failed.screen[0].translations.vi).toContain('Vẫn chưa kiểm');
      }
    });

    it('뒷부분이 잡음이었으면 앞 자막을 그대로 둔다', async () => {
      const r = await run([{ partialAt: 200, doneAt: 1_200, result: ko('아직 확인하지', 'Vẫn chưa', false) }, { doneAt: 500, result: ko('', '') }]);
      expect(r.screen).toMatchObject([{ final: true, transcript: '아직 확인하지', translations: { vi: 'Vẫn chưa' } }]);
    });
  });

  it('요청 2개를 동시에 보내 앞 요청이 끝나길 기다리지 않는다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started: number[] = [];
    const { pipeline, captions } = setup({}, async () => {
      started.push(Date.now());
      if (started.length === 1) await gate; // 첫 요청이 오래 걸려도
      return { lang: 'ko', transcript: `t${started.length}`, translations: {} };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.advanceTimersByTimeAsync(0);
    pipeline.enqueue('teacher', second(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(2); // 두 번째는 바로 출발
    expect(captions.filter((c) => c.final).map((c) => c.seq)).toEqual([1]); // 뒤 문장이 먼저 끝날 수 있어 seq 로 정렬
    release();
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final).map((c) => c.seq).sort()).toEqual([0, 1]);
  });

  it('두 요청이 다 바쁜 동안 쌓인 같은 채널 구간은 한 요청으로 합친다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const calls: number[] = [];
    const { pipeline } = setup({}, async (_m, wav) => {
      calls.push(wav.length);
      if (calls.length <= 2) await gate;
      return { lang: 'ko', transcript: 'x', translations: {} };
    });
    pipeline.enqueue('teacher', second(3));
    pipeline.enqueue('teacher', second(3));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i++) pipeline.enqueue('teacher', second(3));
    release();
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(3); // 6개 구간 → 요청 3번
    expect(calls[2]).toBeGreaterThan(calls[0] * 3.5);
  });

  it('받는 중인 받아쓰기·번역을 먼저 보내고 마지막에 확정본을 보낸다', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      onPartial?.({ lang: 'ko', transcript: '오늘은', translations: {} });
      onPartial?.({ lang: 'ko', transcript: '오늘은 광', translations: {} }); // 120ms 안에 또 오면 건너뜀
      vi.setSystemTime(Date.now() + 200);
      onPartial?.({ lang: 'ko', transcript: '오늘은 광합성을 배워요', translations: { vi: 'Hôm nay' } });
      vi.setSystemTime(Date.now() + 200);
      return { lang: 'ko', transcript: '오늘은 광합성을 배워요', translations: { vi: 'Hôm nay học quang hợp', zh: '今天学习光合作用' } };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(captions.map((c) => [c.final, c.transcript])).toEqual([
      [false, '오늘은'],
      [false, '오늘은 광합성을 배워요'],
      [true, '오늘은 광합성을 배워요'],
    ]);
    expect(new Set(captions.map((c) => c.id)).size).toBe(1); // 같은 자막을 고쳐 쓴다
    expect(captions[2].translations).toEqual({ vi: 'Hôm nay học quang hợp', zh: '今天学习光合作用' });
  });

  it('다른 채널은 합치지 않고 말한 순서를 지킨다', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { pipeline } = setup({}, async (_m, _w, prompt) => {
      order.push(prompt.includes('This clip is a student') ? 'student' : 'teacher');
      if (order.length === 1) await gate;
      return { lang: 'vi', transcript: 'y', translations: {} };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.advanceTimersByTimeAsync(0);
    pipeline.enqueue('student', second(2));
    pipeline.enqueue('teacher', second(2));
    release();
    await vi.runAllTimersAsync();
    expect(order).toEqual(['teacher', 'student', 'teacher']);
  });

  it('분당 한도 안에서는 기다리지 않고, 넘으면 60초 창이 빌 때까지 기다린다', async () => {
    const times: number[] = [];
    const { pipeline } = setup({ requestsPerMinute: 2 }, async () => {
      times.push(Date.now());
      return { lang: 'ko', transcript: 'z', translations: {} };
    });
    const t0 = Date.now();
    for (const ch of ['teacher', 'student', 'teacher'] as const) {
      pipeline.enqueue(ch, second(1));
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.runAllTimersAsync();
    expect(times).toHaveLength(3);
    expect(times[1] - t0).toBeLessThan(100); // 두 번째도 바로
    expect(times[2] - t0).toBeGreaterThanOrEqual(60_000); // 세 번째는 첫 요청 60초 뒤
  });

  it('429 를 받으면 안내된 시간만큼 기다렸다가 같은 구간을 다시 보낸다', async () => {
    let n = 0;
    const times: number[] = [];
    const { pipeline, captions, statuses, quota } = setup({}, async () => {
      times.push(Date.now());
      if (n++ === 0) throw new ProviderError('rate_limit', 'busy', 20_000);
      return { lang: 'ko', transcript: 'ok', translations: {} };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(20_000);
    expect(captions).toHaveLength(1);
    expect(statuses.some((s) => s.text.includes('분당 요청 한도') && s.text.includes('20초'))).toBe(true);
    expect(quota.used(DEFAULT_SETTINGS.geminiModel)).toBe(1); // 429 는 사용량에 안 잡힘
  });

  it('일일 한도를 다 쓰면 대체 모델로 넘어간다', async () => {
    const models: string[] = [];
    const { pipeline, captions } = setup({ geminiFallbackModel: 'gemini-backup' }, async (model) => {
      models.push(model);
      if (model === DEFAULT_SETTINGS.geminiModel) throw new ProviderError('daily_quota', 'done');
      return { lang: 'ko', transcript: 'ok', translations: {} };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(models).toEqual([DEFAULT_SETTINGS.geminiModel, 'gemini-backup']);
    expect(captions).toHaveLength(1);
  });

  it('Google 이 오늘 한도를 다 썼다고 답하면 더 보내지 않고 알린다', async () => {
    let n = 0;
    const { pipeline, statuses } = setup({ dailyRequestLimit: 2 }, async () => {
      if (n++ >= 3) throw new ProviderError('daily_quota', '한도', undefined, { scope: 'daily', limit: 3 });
      return { lang: 'ko', transcript: `문장 ${n}`, translations: {} };
    });
    for (let i = 0; i < 6; i++) {
      pipeline.enqueue(i % 2 ? 'student' : 'teacher', second(1));
      await vi.runAllTimersAsync();
    }
    expect(n).toBe(4); // 설정의 짐작값(2)을 넘겨도 받아 주는 동안은 보내고, 거절된 뒤에는 보내지 않는다
    expect(statuses.some((s) => s.level === 'error' && s.text.includes('한도'))).toBe(true);
    expect(pipeline.quotaStatus().pressure).toBe('exhausted');
  });

  it('키 오류는 대기열을 비우고 치명적 오류로 알린다', async () => {
    const { pipeline, fatal } = setup({}, async () => { throw new ProviderError('auth', '키가 올바르지 않습니다'); });
    pipeline.enqueue('teacher', second(1));
    pipeline.enqueue('teacher', second(1));
    await vi.runAllTimersAsync();
    expect(fatal).toHaveLength(1);
    expect(pipeline.quotaStatus().queued).toBe(0);
    expect(pipeline.quotaStatus().used).toBe(0); // 잘못된 키 요청은 사용량에 안 잡힘
  });

  it('네트워크 오류는 한 번 다시 시도한다', async () => {
    let n = 0;
    const { pipeline, captions } = setup({}, async () => {
      if (n++ === 0) throw new ProviderError('network', 'offline');
      return { lang: 'ko', transcript: 'back', translations: {} };
    });
    pipeline.enqueue('teacher', second(1));
    await vi.runAllTimersAsync();
    expect(n).toBe(2);
    expect(captions[0].transcript).toBe('back');
  });

  it('모든 모델이 서버 오류로 쉬는 동안은 분당 한도가 아니라 연결 문제라고 알린다', async () => {
    const { pipeline, statuses } = setup({}, async () => { throw new ProviderError('server', 'Gemini 서버가 일시적으로 응답하지 않습니다'); });
    pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    const texts = statuses.map((s) => s.text);
    expect(texts.some((t) => t.includes('잠시 연결되지 않아 30초 뒤'))).toBe(true);
    expect(texts.some((t) => t.includes('분당 요청 한도'))).toBe(false);
  });

  it('확실하지 않은 구간(멀리서 들린 소리일 수 있음)은 모델도 또렷한 말이 없다고 하면 받는 중에도 보이지 않고 버린다', async () => {
    const reply = '{"clear":false,"lang":"ko","transcript":"여러분, 오늘 수업은 이것으로 마치고 다음 시간에 이어서 합시다.","translations":[{"lang":"vi","text":"Các em"}],"complete":true}';
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      for (let i = 20; i <= reply.length; i += 20) onPartial?.(parsePartialSegment(reply.slice(0, i)));
      await new Promise((r) => setTimeout(r, 300));
      return parseSegmentResult(reply);
    });
    pipeline.enqueue('teacher', second(3), undefined, { speechSec: 3, doubtful: true });
    await vi.runAllTimersAsync();
    expect(captions).toHaveLength(0);
  });

  it('확실한 구간(배운 교사 목소리 크기)은 모델이 clear=false 라고 해도 자막으로 낸다', async () => {
    const { pipeline, captions } = setup({}, async () => ({ clear: false, lang: 'ko', transcript: '조용히 하고 앞을 보세요.', translations: { vi: 'Các em trật tự.' } }));
    pipeline.enqueue('teacher', second(3), undefined, { speechSec: 3, doubtful: false });
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final)).toHaveLength(1);
  });

  it('확실하지 않은 구간도 모델이 또렷하다고 하거나(clear=true) 판단이 없으면 자막으로 낸다', async () => {
    const replies: SegmentResult[] = [
      { clear: true, lang: 'ko', transcript: '교과서 32쪽을 펴세요.', translations: { vi: 'Mở sách trang 32.' } },
      { lang: 'ko', transcript: '질문 있나요?', translations: { vi: 'Có câu hỏi không?' } },
    ];
    let n = 0;
    const { pipeline, captions } = setup({}, async () => replies[n++]);
    pipeline.enqueue('teacher', second(3), undefined, { speechSec: 3, doubtful: true });
    await vi.runAllTimersAsync();
    pipeline.enqueue('teacher', second(2), undefined, { speechSec: 2, doubtful: true });
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final).map((c) => c.transcript)).toEqual(['교과서 32쪽을 펴세요.', '질문 있나요?']);
  });

  it('밀려서 묶은 구간은 모두 확실하지 않을 때만 확실하지 않은 것으로 본다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    const { pipeline, captions } = setup({}, async () => {
      n++;
      if (n <= 2) await gate;
      return { clear: false, lang: 'ko', transcript: `문장 ${n}`, translations: { vi: 'câu' } };
    });
    pipeline.enqueue('teacher', second(1), undefined, { speechSec: 1, doubtful: true });
    pipeline.enqueue('teacher', second(1), undefined, { speechSec: 1, doubtful: true });
    await vi.advanceTimersByTimeAsync(0); // 두 요청이 바쁜 동안
    pipeline.enqueue('teacher', second(1), undefined, { speechSec: 1, doubtful: true });
    pipeline.enqueue('teacher', second(1), undefined, { speechSec: 1, doubtful: false }); // 교사 목소리 → 묶음은 확실
    release();
    await vi.runAllTimersAsync();
    expect(n).toBe(3);
    expect(captions.filter((c) => c.final).map((c) => c.transcript)).toEqual(['문장 3']);
  });

  it('말소리가 없으면 자막을 내지 않지만 사용량에는 잡힌다', async () => {
    const { pipeline, captions, quota } = setup({}, async () => ({ lang: '', transcript: '', translations: {} }));
    pipeline.enqueue('teacher', second(1));
    await vi.runAllTimersAsync();
    expect(captions).toHaveLength(0);
    expect(quota.used(DEFAULT_SETTINGS.geminiModel)).toBe(1);
  });

  it('자동 채널에서 외국어면 학생 자막(→한국어)으로 낸다', async () => {
    const { pipeline, captions } = setup({}, async () => ({ lang: 'vi', transcript: 'Em không hiểu', translations: { ko: '이해가 안 돼요' } }));
    pipeline.enqueue('auto', second(2));
    await vi.runAllTimersAsync();
    expect(captions[0]).toMatchObject({ speaker: 'student', lang: 'vi', translations: { ko: '이해가 안 돼요' } });
  });

  it('끊긴 교사 문장은 다음 구간이 이어받아 문장 전체 번역으로 같은 자막을 바꾼다', async () => {
    const prompts: string[] = [];
    const replies: SegmentResult[] = [
      { lang: 'ko', transcript: '오늘은 식물이', translations: { vi: 'Hôm nay cây' }, complete: false },
      { lang: 'ko', transcript: '햇빛으로 양분을 만들어요.', translations: { vi: 'Hôm nay cây tạo chất dinh dưỡng từ ánh sáng.' }, complete: true },
      { lang: 'ko', transcript: '다음 문장이에요.', translations: { vi: 'Câu tiếp theo.' }, complete: true },
    ];
    const { pipeline, captions } = setup({}, async (_m, _w, prompt) => {
      prompts.push(prompt);
      return replies[prompts.length - 1];
    });
    for (let i = 0; i < 3; i++) {
      pipeline.enqueue('auto', second(2));
      await vi.runAllTimersAsync();
    }
    const finals = captions.filter((c) => c.final);
    expect(prompts[1]).toContain('«오늘은 식물이»');
    expect(prompts[2]).not.toContain('«'); // 앞 문장이 끝났으므로 이어받지 않음
    expect(finals[1].id).toBe(finals[0].id); // 같은 자막 자리
    expect(finals[1].transcript).toBe('오늘은 식물이 햇빛으로 양분을 만들어요.');
    expect(finals[1].translations.vi).toBe('Hôm nay cây tạo chất dinh dưỡng từ ánh sáng.');
    expect(finals[2].id).not.toBe(finals[0].id);
    expect(prompts[2]).toContain('오늘은 식물이 햇빛으로 양분을 만들어요. | vi: Hôm nay cây tạo'); // 문맥엔 합친 문장과 번역
  });

  it('작게 들린(확실하지 않은) 구간은 끊긴 교사 문장을 이어받지 않고, 그 뒤 교사 구간이 이어받는다', async () => {
    const prompts: string[] = [];
    const replies: SegmentResult[] = [
      { lang: 'ko', transcript: '미국 지질조사국 천문지질학팀 및', translations: { vi: 'Nhóm địa chất thiên văn và' }, complete: false },
      { lang: 'ko', transcript: '모둠별로', translations: { vi: 'Theo nhóm' }, complete: false, clear: true },
      { lang: 'ko', transcript: '로웰 천문대가 함께 만들었어요.', translations: { vi: 'Nhóm địa chất thiên văn và đài thiên văn Lowell cùng làm.' }, complete: true },
    ];
    const { pipeline, captions } = setup({}, async (_m, _w, prompt) => {
      prompts.push(prompt);
      return replies[prompts.length - 1];
    });
    pipeline.enqueue('auto', second(2), undefined, { speechSec: 2, doubtful: false });
    await vi.runAllTimersAsync();
    pipeline.enqueue('auto', second(1), undefined, { speechSec: 1, doubtful: true }); // 학생들 말이 작게 들림
    await vi.runAllTimersAsync();
    pipeline.enqueue('auto', second(2), undefined, { speechSec: 2, doubtful: false });
    await vi.runAllTimersAsync();
    const finals = captions.filter((c) => c.final && !c.removed);
    expect(prompts[1]).not.toContain('«'); // 작게 들린 구간은 이어받지 않는다
    expect(finals[1].id).not.toBe(finals[0].id);
    expect(prompts[2]).toContain('«미국 지질조사국 천문지질학팀 및»'); // 교사 구간이 이어받는다
    const teacher = finals.filter((c) => c.id === finals[0].id).at(-1)!;
    expect(teacher.transcript).toBe('미국 지질조사국 천문지질학팀 및 로웰 천문대가 함께 만들었어요.');
    expect(teacher.translations.vi).toBe('Nhóm địa chất thiên văn và đài thiên văn Lowell cùng làm.');
  });

  it('기다리는 교사 문장이 없으면 확실하지 않은 구간(새 마이크의 첫 구간 등)의 끊긴 문장도 다음 교사 구간이 이어받는다', async () => {
    const prompts: string[] = [];
    const replies: SegmentResult[] = [
      { lang: 'ko', transcript: '오늘은 식물의', translations: { vi: 'Hôm nay thực vật' }, complete: false, clear: true },
      { lang: 'ko', transcript: '광합성에 대해서 배워 볼 거예요.', translations: { vi: 'Hôm nay chúng ta học về quang hợp của thực vật.' }, complete: true },
    ];
    const { pipeline, captions } = setup({}, async (_m, _w, prompt) => {
      prompts.push(prompt);
      return replies[prompts.length - 1];
    });
    pipeline.enqueue('auto', second(3), undefined, { speechSec: 3, doubtful: true });
    await vi.runAllTimersAsync();
    pipeline.enqueue('auto', second(2), undefined, { speechSec: 2, doubtful: false });
    await vi.runAllTimersAsync();
    const finals = captions.filter((c) => c.final);
    expect(prompts[1]).toContain('«오늘은 식물의»');
    expect(finals[1].id).toBe(finals[0].id);
    expect(finals[1].transcript).toBe('오늘은 식물의 광합성에 대해서 배워 볼 거예요.');
  });

  it('학생이 끼어들거나 오래 쉬면 이어받지 않는다', async () => {
    const prompts: string[] = [];
    const replies: SegmentResult[] = [
      { lang: 'ko', transcript: '그러니까', translations: {}, complete: false },
      { lang: 'vi', transcript: 'Em hỏi ạ', translations: { ko: '질문 있어요' }, complete: true },
      { lang: 'ko', transcript: '좋아요', translations: {}, complete: false },
      { lang: 'ko', transcript: '시작해요', translations: {}, complete: true },
    ];
    const { pipeline } = setup({}, async (_m, _w, prompt) => {
      prompts.push(prompt);
      return replies[prompts.length - 1];
    });
    pipeline.enqueue('auto', second(1));
    await vi.runAllTimersAsync();
    pipeline.enqueue('auto', second(1)); // 학생 → 교사 문장을 이어받지 않는다 (학생 말은 학생 말로)
    await vi.runAllTimersAsync();
    pipeline.enqueue('auto', second(1));
    await vi.runAllTimersAsync();
    vi.setSystemTime(Date.now() + 10_000); // 10초 쉼
    pipeline.enqueue('auto', second(1));
    await vi.runAllTimersAsync();
    expect(prompts[1]).toContain('«그러니까»'); // 보내는 쪽은 이어받을 수 있다고 알려주지만
    expect(prompts[2]).not.toContain('«'); // 학생 말이 오면 끊긴 문장은 버린다
    expect(prompts[3]).not.toContain('«좋아요»'); // 오래 쉬면 새 문장
  });

  it('Claude 번역을 켜면 Gemini 에는 받아쓰기만 요청하고 Claude 결과를 쓴다', async () => {
    const settings: Settings = { ...DEFAULT_SETTINGS, translator: 'claude', requestsPerMinute: 60 };
    const claudeQuota = new QuotaTracker(memoryStore(), () => ({ daily: 100, perMinute: 60 }));
    const prompts: string[] = [];
    const translateCalls: { model: string; targets: string[] }[] = [];
    const captions: Caption[] = [];
    const pipeline = new Pipeline({
      getSettings: () => settings,
      transcribe: async (_m, _w, prompt): Promise<SegmentResult> => {
        prompts.push(prompt);
        return { lang: 'ko', transcript: '광합성을 배워요', translations: {} };
      },
      getTranslator: () => async (model, input) => {
        translateCalls.push({ model, targets: input.targets });
        return { vi: 'Học quang hợp', zh: '学习光合作用' };
      },
      quota: claudeQuota,
      pool: makePool(claudeQuota, [settings.geminiModel]),
      onCaption: (c) => captions.push(c),
      onStatus: () => undefined,
      onQuota: () => undefined,
      onFatal: () => undefined,
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(prompts[0]).toContain('Do not translate');
    expect(translateCalls).toEqual([{ model: 'claude-opus-5-5', targets: ['vi', 'zh'] }]);
    expect(captions.map((c) => c.final)).toEqual([false, true]); // 받아쓰기가 Claude 를 기다리지 않고 먼저
    expect(captions[0].translations).toEqual({});
    expect(captions[1].translations).toEqual({ vi: 'Học quang hợp', zh: '学习光合作用' });
  });
});

describe('QuotaTracker', () => {
  it('태평양 시간 자정에 사용량을 초기화한다', () => {
    const store = memoryStore();
    let now = Date.parse('2026-10-12T06:30:00Z'); // LA 10/11 23:30
    const q = new QuotaTracker(store, () => ({ daily: 10, perMinute: 10 }), () => now);
    q.count('m');
    q.count('m');
    expect(q.used('m')).toBe(2);
    now = Date.parse('2026-10-12T07:30:00Z'); // LA 10/12 00:30
    expect(q.used('m')).toBe(0);
    expect(store.peek()?.day).toBe('2026-10-12');
  });

  it('저장된 오늘 사용량을 이어서 쓴다', () => {
    const store = memoryStore();
    const now = () => Date.parse('2026-10-12T01:00:00Z');
    store.save({ day: pacificDay(now()), used: { m: 8 } });
    const q = new QuotaTracker(store, () => ({ daily: 10, perMinute: 10 }), now);
    expect(q.used('m')).toBe(8);
    expect(q.pressure(['m'])).toBe('saving');
  });

  it('다음 초기화 시각은 한국 시간 오후 4시(서머타임) 또는 5시', () => {
    const summer = nextPacificMidnight(Date.parse('2026-07-01T03:00:00Z'));
    const winter = nextPacificMidnight(Date.parse('2026-12-01T03:00:00Z'));
    expect(new Date(summer).getUTCHours()).toBe(7); // KST 16시
    expect(new Date(winter).getUTCHours()).toBe(8); // KST 17시
  });
});

describe('classifyGeminiError', () => {
  it('분당 한도와 재시도 시간을 읽는다', () => {
    const e = classifyGeminiError({ status: 429, message: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"41s"}]}}' });
    expect(e.kind).toBe('rate_limit');
    expect(e.retryAfterMs).toBe(41_000);
  });

  it('일일 한도를 구분한다', () => {
    const e = classifyGeminiError({ status: 429, message: 'quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier' });
    expect(e.kind).toBe('daily_quota');
  });

  it('잘못된 키를 구분한다', () => {
    expect(classifyGeminiError({ status: 400, message: 'API key not valid. Please pass a valid API key.' }).kind).toBe('auth');
    expect(classifyGeminiError({ status: 404, message: 'models/x is not found' }).kind).toBe('model_not_found');
    expect(classifyGeminiError(new TypeError('fetch failed')).kind).toBe('network');
  });
});

describe('Pipeline 잡음 거르기', () => {
  it('영상 끝인사·군말 같은 지어낸 받아쓰기는 자막으로 내지 않는다', async () => {
    const replies: SegmentResult[] = [
      { lang: 'ko', transcript: '시청해 주셔서 감사합니다.', translations: { vi: 'Cảm ơn đã xem' } },
      { lang: 'ko', transcript: '음...', translations: { vi: 'Ừm' } },
      { lang: '', transcript: '', translations: {} },
      { lang: 'ko', transcript: '[음악]', translations: {} },
      { lang: 'ko', transcript: '자, 시작합시다.', translations: { vi: 'Nào, bắt đầu thôi.' } },
    ];
    let n = 0;
    const { pipeline, captions } = setup({}, async () => replies[n++]);
    for (let i = 0; i < replies.length; i++) {
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
    }
    expect(captions.map((c) => c.transcript)).toEqual(['자, 시작합시다.']);
  });

  it('자동 채널에서 잡음이면 언어를 다시 묻지 않는다 (요청 낭비 없음)', async () => {
    const { pipeline, captions, calls } = setup({}, async (model, wav, prompt) => {
      calls.push({ model, prompt, wavBytes: wav.length });
      return { lang: 'ko', transcript: 'Thank you for watching!', translations: {} };
    });
    pipeline.enqueue('auto', second(2));
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
    expect(captions).toHaveLength(0);
  });

  it('말소리 길이에 비해 너무 긴 받아쓰기는 버린다', async () => {
    const long = '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요';
    const { pipeline, captions } = setup({}, async () => ({ lang: 'ko', transcript: long, translations: { vi: 'x' } }));
    pipeline.enqueue('teacher', second(3), undefined, { speechSec: 0.4 });
    await vi.runAllTimersAsync();
    expect(captions).toHaveLength(0);
    pipeline.enqueue('teacher', second(3), undefined, { speechSec: 2.5 });
    await vi.runAllTimersAsync();
    expect(captions.map((c) => c.transcript)).toEqual([long]);
  });

  it('군말뿐인 받는 중 자막은 보여주지 않고, 뜻 있는 말이 나오면 보여준다', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      onPartial?.({ lang: 'ko', transcript: '음', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      onPartial?.({ lang: 'ko', transcript: '음 오늘은', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      return { lang: 'ko', transcript: '음 오늘은 광합성', translations: { vi: 'Hôm nay quang hợp' } };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(captions.map((c) => [c.final, c.transcript])).toEqual([
      [false, '음 오늘은'],
      [true, '음 오늘은 광합성'],
    ]);
  });

  it('한국어라는데 한글이 거의 없는 받는 중 자막은 보여주지 않는다 (실제 점검: 멀리서 들린 0.4초 소리가 "аде…" 로 잠깐 보였다)', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      onPartial?.({ lang: 'ko', transcript: 'аде', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      onPartial?.({ lang: 'ko', transcript: 'адей будет', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      return { lang: 'ko', transcript: 'адей будет зависетсри ад где вудет статср', translations: { vi: 'x' } };
    });
    pipeline.enqueue('auto', second(1.2), undefined, { speechSec: 0.4 });
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => !c.removed && c.transcript)).toEqual([]);
  });

  it('영어 낱말로 시작한 교사 말은 한글이 나오면 받는 중에도 보여준다', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      onPartial?.({ lang: 'ko', transcript: 'OK', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      onPartial?.({ lang: 'ko', transcript: 'OK, 여러분', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      return { lang: 'ko', transcript: 'OK, 여러분 책을 펴세요', translations: { vi: 'OK, các em mở sách ra' } };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(captions.map((c) => [c.final, c.transcript])).toEqual([
      [false, 'OK, 여러분'],
      [true, 'OK, 여러분 책을 펴세요'],
    ]);
  });

  it('받는 중 자막을 보여준 요청이 실패하면 그 자막을 거두고, 다시 보낸 답은 같은 자리에 쓴다 (번역 없는 조각이 남지 않는다)', async () => {
    let n = 0;
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      n++;
      if (n === 1) {
        onPartial?.({ lang: 'ko', transcript: '미국 지질조사국', translations: {} });
        throw new ProviderError('server', '응답이 중간에 끊겼습니다');
      }
      if (n === 2) throw new ProviderError('server', 'Gemini 서버가 일시적으로 응답하지 않습니다');
      return { lang: 'ko', transcript: '미국 지질조사국 천문지질학팀', translations: { vi: 'Nhóm địa chất thiên văn Hoa Kỳ' } };
    });
    pipeline.enqueue('teacher', second(2));
    pipeline.enqueue('teacher', second(2), { id: 'next', seq: 99, ts: Date.now() }); // 따로 쓰이는 다음 구간
    await vi.runAllTimersAsync();
    const first = captions[0];
    expect(first).toMatchObject({ final: false, transcript: '미국 지질조사국' });
    expect(captions.some((c) => c.id === first.id && c.removed)).toBe(true);
    const last = new Map(captions.map((c) => [c.id, c]));
    const left = [...last.values()].filter((c) => !c.removed);
    expect(left.find((c) => c.id === first.id)).toMatchObject({ final: true, seq: first.seq, transcript: '미국 지질조사국 천문지질학팀' });
    expect(left.every((c) => c.final)).toBe(true);
  });

  it('받는 중에 보여준 자막이 끝에 지어낸 글로 판단되면 지운다', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      onPartial?.({ lang: 'ko', transcript: '오늘', translations: {} });
      vi.setSystemTime(Date.now() + 200);
      return { lang: 'ko', transcript: '오늘 시청해 주셔서 감사합니다', translations: {} };
    });
    pipeline.enqueue('teacher', second(2));
    await vi.runAllTimersAsync();
    expect(captions).toHaveLength(2);
    expect(captions[0]).toMatchObject({ final: false, transcript: '오늘' });
    expect(captions[1]).toMatchObject({ id: captions[0].id, removed: true, final: true });
  });

  it('이어받던 앞 문장 자리는 잡음이면 원래 문장으로 되돌리고, 다음 구간이 계속 이어받는다', async () => {
    const prompts: string[] = [];
    const { pipeline, captions } = setup({}, async (_m, _w, prompt, onPartial): Promise<SegmentResult> => {
      prompts.push(prompt);
      if (prompts.length === 1) return { lang: 'ko', transcript: '오늘은 식물이', translations: { vi: 'Hôm nay cây' }, complete: false };
      if (prompts.length === 2) {
        onPartial?.({ lang: 'ko', transcript: '햇빛', translations: {} });
        vi.setSystemTime(Date.now() + 200);
        return { lang: 'ko', transcript: 'MBC 뉴스 이덕영입니다.', translations: {} };
      }
      return { lang: 'ko', transcript: '햇빛으로 양분을 만들어요.', translations: { vi: 'Cây tạo chất dinh dưỡng.' }, complete: true };
    });
    for (let i = 0; i < 3; i++) {
      pipeline.enqueue('teacher', second(2));
      await vi.runAllTimersAsync();
    }
    const first = captions[0];
    expect(captions[1]).toMatchObject({ id: first.id, final: false, transcript: '오늘은 식물이 햇빛' });
    expect(captions[2]).toMatchObject({ id: first.id, final: true, transcript: '오늘은 식물이', translations: { vi: 'Hôm nay cây' } });
    expect(captions.some((c) => c.removed)).toBe(false);
    expect(prompts[2]).toContain('«오늘은 식물이»'); // 잡음 뒤에도 이어받는다
    expect(captions.at(-1)).toMatchObject({ id: first.id, final: true, transcript: '오늘은 식물이 햇빛으로 양분을 만들어요.' });
  });

  it('짧은 소리에 앞 문장을 그대로 되풀이한 받아쓰기는 버린다', async () => {
    const sentence = '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요.';
    const { pipeline, captions } = setup({}, async () => ({ lang: 'ko', transcript: sentence, translations: { vi: 'x' } }));
    pipeline.enqueue('teacher', second(4), undefined, { speechSec: 3.5 });
    await vi.runAllTimersAsync();
    pipeline.enqueue('teacher', second(2), undefined, { speechSec: 1.2 });
    await vi.runAllTimersAsync();
    expect(captions.filter((c) => c.final)).toHaveLength(1);
  });

  it('자막 지연은 실제 말 끝부터, 번역이 처음 보인 때까지 잰다', async () => {
    const { pipeline, captions } = setup({}, async (_m, _w, _p, onPartial) => {
      vi.setSystemTime(Date.now() + 600);
      onPartial?.({ lang: 'ko', transcript: '오늘은', translations: {} });
      vi.setSystemTime(Date.now() + 300);
      onPartial?.({ lang: 'ko', transcript: '오늘은 광합성을 배워요', translations: { vi: 'Hôm nay' } });
      vi.setSystemTime(Date.now() + 500);
      return { lang: 'ko', transcript: '오늘은 광합성을 배워요', translations: { vi: 'Hôm nay học quang hợp' } };
    });
    pipeline.enqueue('teacher', second(2), undefined, { speechSec: 1.8, endedAgoMs: 300 });
    await vi.runAllTimersAsync();
    expect(captions.at(-1)?.latencyMs).toBe(300 + 600 + 300 + 500);
    expect(pipeline.quotaStatus().recentLatencyMs).toBe(300 + 600 + 300);
  });

  it('대기열이 밀려도 절약 모드(긴 구간)로 바꾸지 않는다', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { pipeline } = setup({}, async () => {
      await gate;
      return { lang: 'ko', transcript: 'x', translations: {} };
    });
    for (let i = 0; i < 6; i++) pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.quotaStatus().queued).toBeGreaterThanOrEqual(3);
    expect(pipeline.quotaStatus().pressure).toBe('normal');
    release();
    await vi.runAllTimersAsync();
  });

  it('말하는 동안 연결이 3초 넘게 쉬었으면 한 번 미리 연다', async () => {
    const warmed: string[] = [];
    const settings: Settings = { ...DEFAULT_SETTINGS, requestsPerMinute: 60, dailyRequestLimit: 100, hedgeRequests: false };
    const quota = new QuotaTracker(memoryStore(), () => ({ daily: 100, perMinute: 60 }));
    const pipeline = new Pipeline({
      getSettings: () => settings,
      transcribe: async () => ({ lang: 'ko', transcript: '네', translations: {} }),
      getTranslator: () => null,
      quota,
      pool: makePool(quota, [settings.geminiModel]),
      onCaption: () => undefined,
      onStatus: () => undefined,
      onQuota: () => undefined,
      onFatal: () => undefined,
      warmUp: (m) => warmed.push(m),
    });
    pipeline.speaking();
    pipeline.speaking();
    expect(warmed).toEqual([settings.geminiModel]); // 처음 한 번만
    vi.setSystemTime(Date.now() + 1_000);
    pipeline.speaking();
    expect(warmed).toHaveLength(1);
    pipeline.enqueue('teacher', second(1));
    await vi.runAllTimersAsync();
    vi.setSystemTime(Date.now() + 2_000);
    pipeline.speaking(); // 방금 요청을 보냈으니 연결이 살아 있다
    expect(warmed).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1_500);
    pipeline.speaking();
    expect(warmed).toHaveLength(2);
  });
});
