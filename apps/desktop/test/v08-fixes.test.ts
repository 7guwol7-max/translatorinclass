// v0.8.0 점검에서 찾은 오류가 다시 생기지 않는지 본다
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TranslateInput } from '../src/main/providers/claude';
import { Pipeline, type PipelineDeps } from '../src/main/pipeline';
import { QuotaTracker, type QuotaState } from '../src/main/quota';
import { ModelPool } from '../src/main/model-pool';
import { SettingsStore } from '../src/main/settings';
import { ProviderError, classifyGeminiError, parseQuotaHint } from '../src/main/providers/errors';
import { DEFAULT_SETTINGS, type Caption, type Settings, type StatusMessage } from '../src/shared/types';
import type { SegmentResult } from '../src/shared/prompts';
import { GarbleCheck, WordFilter, isFormOf } from '../src/shared/garble';
import { isFillerOnly, isGlitch } from '../src/shared/filters';
import { keepsPrevious } from '../src/shared/continuation';
import { MAX_STUDENT_LANGUAGES, STUDENT_LANGUAGES, toggleStudentLanguage } from '../src/shared/languages';

const second = (n: number) => new Float32Array(16000 * n);
type Reply = (n: number, model: string, prompt: string, onPartial?: (p: SegmentResult) => void) => Promise<SegmentResult>;

const quotaWith = (limits = { daily: 100, perMinute: 60 }, saved: QuotaState | null = null) => {
  const box = { saved };
  return new QuotaTracker({ load: () => box.saved, save: (s) => { box.saved = JSON.parse(JSON.stringify(s)); } }, () => limits);
};

function setup(models: string[], reply: Reply, settings: Partial<Settings> = {}, extra: Partial<PipelineDeps> = {}) {
  const s: Settings = { ...DEFAULT_SETTINGS, requestsPerMinute: 60, dailyRequestLimit: 100, hedgeRequests: true, ...settings };
  const quota = quotaWith({ daily: s.dailyRequestLimit, perMinute: s.requestsPerMinute });
  const pool = new ModelPool(quota, { load: () => null, save: () => undefined });
  pool.setCandidates(models, 'fast');
  const captions: Caption[] = [];
  const statuses: StatusMessage[] = [];
  const calls: { at: number; model: string; prompt: string }[] = [];
  const began = Date.now();
  const pipeline = new Pipeline({
    getSettings: () => s,
    transcribe: (model, _wav, prompt, onPartial) => {
      calls.push({ at: Date.now() - began, model, prompt });
      return reply(calls.length, model, prompt, onPartial);
    },
    getTranslator: () => null,
    quota,
    pool,
    onCaption: (c) => captions.push(c),
    onStatus: (m) => statuses.push(m),
    onQuota: () => undefined,
    onFatal: () => undefined,
    ...extra,
  });
  /** 화면에 남은 자막 (말한 순서) */
  const screen = () => {
    const shown = new Map<string, Caption>();
    for (const c of captions) if (c.removed) shown.delete(c.id); else shown.set(c.id, c);
    return [...shown.values()].sort((a, b) => a.seq - b.seq);
  };
  return { pipeline, quota, pool, captions, statuses, calls, screen, settings: s };
}

const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
const ko = (transcript: string, vi_: string, complete = true): SegmentResult => ({ lang: 'ko', transcript, translations: vi_ ? { vi: vi_ } : {}, complete });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-12T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('인터넷이 잠깐 끊김', () => {
  it('끊긴 동안 한 말을 버리지 않고, 연결되면 말한 순서대로 이어서 낸다. 요청을 마구 보내지도, 모델을 쉬게 하지도 않는다', async () => {
    const t = setup(['a', 'b', 'c'], async (n, _m, _p) => {
      if (Date.now() < online) throw new ProviderError('network', 'fetch failed');
      return ko(`문장 ${n}`, `câu ${n}`);
    });
    const online = Date.now() + 8_000;
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(1_000);
    t.pipeline.enqueue('student', second(1));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(t.screen()).toHaveLength(0);
    expect(t.calls.length).toBeLessThan(30);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.screen().map((c) => c.speaker)).toHaveLength(2);
    expect(t.screen()[0].seq).toBeLessThan(t.screen()[1].seq);
    expect(['a', 'b', 'c'].every((m) => t.pool.isReady(m))).toBe(true);
    expect(t.statuses.filter((m) => m.text.includes('인터넷 연결'))).toHaveLength(1);
    // 서버에 닿지 못한 요청은 분당 한도를 쓰지 않는다
    expect(t.quota.used('a')).toBeLessThanOrEqual(2);
  });

  it('1분 넘게 끊겨도 최근 1분 동안 이어서 한 말은 모두 낸다 (한 묶음에 든 오래된 말 때문에 새 말까지 버리지 않는다)', async () => {
    const heard: number[] = [];
    const t = setup(['a', 'b', 'c'], async () => ko('문장이에요.', 'câu'), {}, {
      transcribe: async (_model, wav) => {
        if (Date.now() < online) throw new ProviderError('network', 'fetch failed');
        // 구간마다 다른 값으로 채워 두어 어느 말이 닿았는지 본다
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
        for (let at = 44; at + 1 < wav.byteLength; at += 3_200) heard.push(Math.round(view.getInt16(at, true) / 32));
        return ko('문장이에요.', 'câu');
      },
    });
    const outage = 75;
    const online = Date.now() + outage * 1_000;
    for (let sec = 3; sec <= outage; sec += 3) {
      await vi.advanceTimersByTimeAsync(3_000);
      t.pipeline.enqueue('teacher', second(3).fill((sec * 32) / 32768));
    }
    await vi.advanceTimersByTimeAsync(10_000);
    const missing = Array.from({ length: outage / 3 }, (_v, i) => (i + 1) * 3).filter((sec) => outage - sec < 58 && !heard.includes(sec));
    expect(missing).toEqual([]);
  });

  it('서버에 닿지 못한 요청은 남은 시간 계산에 넣지 않는다', async () => {
    const run = async (offlineMs: number) => {
      const online = Date.now() + offlineMs;
      const t = setup(['a', 'b', 'c'], async () => {
        if (Date.now() < online) throw new ProviderError('network', 'fetch failed');
        return ko('문장이에요.', 'câu');
      }, { dailyRequestLimit: 500 });
      for (let i = 0; i < 60; i++) {
        await vi.advanceTimersByTimeAsync(3_000);
        t.pipeline.enqueue('teacher', second(3));
      }
      await vi.advanceTimersByTimeAsync(3_000);
      return t.pipeline.quotaStatus().minutesLeft;
    };
    const normal = await run(0);
    expect(await run(120_000)).toBeGreaterThanOrEqual(normal * 0.9);
  });

  it('1분 넘게 끊기면 오래된 말은 버린다 (뒤늦은 자막이 쏟아지지 않게)', async () => {
    const t = setup(['a'], async () => { throw new ProviderError('network', 'fetch failed'); });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(70_000);
    const n = t.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.calls.length).toBe(n);
    expect(t.pipeline.quotaStatus().queued).toBe(0);
  });
});

describe('끊긴 문장 이어 붙이기', () => {
  it('앞 구간의 답이 늦게 와도 뒷부분과 한 자막으로 합치고, 다음 말은 바로 앞말에 붙는다', async () => {
    const t = setup(['a'], async (n) => {
      if (n === 1) return later(3_500, ko('오늘은 식물이', 'Hôm nay cây', false));
      if (n === 2) return later(500, ko('햇빛으로 양분을', 'Bằng ánh nắng, dưỡng chất', false));
      return later(500, ko('만드는 과정을 배워요.', 'Hôm nay học cách cây tạo dưỡng chất bằng ánh nắng.'));
    }, { hedgeRequests: false });
    t.pipeline.enqueue('teacher', second(1));
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(4_000);
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.calls[2].prompt).toContain('«오늘은 식물이 햇빛으로 양분을»');
    expect(t.screen()).toMatchObject([{ final: true, transcript: '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요.', translations: { vi: 'Hôm nay học cách cây tạo dưỡng chất bằng ánh nắng.' } }]);
  });

  it('모델이 새 말만 번역했으면(이어진 말이 아님) 앞 자막의 번역을 지우지 않고 새 자막으로 낸다', async () => {
    const t = setup(['a'], async (n) => (n === 1
      ? ko('오늘은 식물의 광합성을', 'Hôm nay chúng ta học quang hợp của thực vật', false)
      : ko('질문 있는 사람은 손을 들어 주세요.', 'Ai có câu hỏi hãy giơ tay.')));
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(t.screen().map((c) => c.translations.vi)).toEqual(['Hôm nay chúng ta học quang hợp của thực vật', 'Ai có câu hỏi hãy giơ tay.']);
  });

  it('이어 붙인 문장의 답에 빠진 언어가 있으면 앞서 보여 준 번역은 남긴다', async () => {
    for (const [second_, kept] of [[{ vi: 'Hôm nay học quang hợp của thực vật.' }, 'Hôm nay học quang hợp của thực vật.'], [{}, 'Hôm nay của thực vật']] as [Record<string, string>, string][]) {
      const t = setup(['a'], async (n) => (n === 1
        ? { lang: 'ko', transcript: '오늘은 식물의', translations: { vi: 'Hôm nay của thực vật', zh: '今天我们学习植物的' }, complete: false }
        : { lang: 'ko', transcript: '광합성을 배워요.', translations: second_, complete: true }), { studentLanguages: ['vi', 'zh'] });
      t.pipeline.enqueue('teacher', second(1));
      await vi.advanceTimersByTimeAsync(100);
      t.pipeline.enqueue('teacher', second(1));
      await vi.advanceTimersByTimeAsync(100);
      expect(t.screen()).toHaveLength(1);
      expect(t.screen()[0]).toMatchObject({ transcript: '오늘은 식물의 광합성을 배워요.', translations: { vi: kept, zh: '今天我们学习植物的' } });
    }
  });

  it('Claude 로 옮길 때도 빠진 언어의 앞 번역은 남긴다', async () => {
    const answers = [{ vi: 'Hôm nay của thực vật', zh: '今天我们学习植物的' }, { vi: 'Hôm nay học quang hợp của thực vật.' }];
    const t = setup(['a'], async (n) => ({ lang: 'ko', transcript: n === 1 ? '오늘은 식물의' : '광합성을 배워요.', translations: {}, complete: n !== 1 }), { studentLanguages: ['vi', 'zh'], translator: 'claude' }, {
      getTranslator: () => async () => answers.shift() ?? {},
    });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(t.screen().map((c) => c.translations)).toEqual([{ vi: 'Hôm nay học quang hợp của thực vật.', zh: '今天我们学习植物的' }]);
  });

  it('판단 기준: 앞 번역의 낱말이 남아 있으면 이어진 말', () => {
    expect(keepsPrevious({ ru: 'Сегодня мы будем изучать фотосинтез' }, { ru: 'Сегодня мы будем изучать фотосинтез растений.' })).toBe(true);
    expect(keepsPrevious({ ru: 'Сегодня мы будем изучать фотосинтез' }, { ru: 'Поднимите руку, у кого есть вопросы.' })).toBe(false);
    expect(keepsPrevious({ zh: '今天我们学习植物的' }, { zh: '今天我们学习植物的光合作用。' })).toBe(true);
    expect(keepsPrevious({ zh: '今天我们学习植物的' }, { zh: '有问题的人请举手。' })).toBe(false);
  });
});

describe('한도', () => {
  it('배운 하루 한도에 닿아도 미리 막지 않고, 그보다 많이 답해 주면 배운 값을 버린다 (결제를 연결했거나 키를 바꾼 경우)', () => {
    const quota = quotaWith({ daily: 1000, perMinute: 60 }, { day: '2026-10-11', used: { a: 19 }, limits: { a: { daily: 20 } } });
    // 실패하거나 중간에 끊은 요청은 받아 준 것인지 알 수 없다: 배운 값을 그대로 둔다
    for (let i = 0; i < 5; i++) quota.count('a');
    expect(quota.used('a')).toBe(24);
    expect(quota.limits('a').daily).toBe(20);
    expect(quota.isExhausted('a')).toBe(false);
    for (let i = 0; i < 20; i++) quota.count('a', true);
    expect(quota.limits('a').daily).toBe(20);
    quota.count('a', true);
    expect(quota.limits('a').daily).toBe(1000);
    quota.markExhausted('a');
    expect(quota.isExhausted('a')).toBe(true);
    quota.reset();
    expect(quota.isExhausted('a')).toBe(false);
    expect(quota.used('a')).toBe(0);
  });

  it('수업마다 프로그램을 껐다 켜도 오늘 답한 수를 이어 센다', () => {
    const box: { saved: QuotaState | null } = { saved: { day: '2026-10-11', used: {}, limits: { a: { daily: 250 } } } };
    const open = () => new QuotaTracker({ load: () => box.saved, save: (s) => { box.saved = JSON.parse(JSON.stringify(s)); } }, () => ({ daily: 2000, perMinute: 60 }));
    const first = open();
    for (let i = 0; i < 200; i++) first.count('a', true);
    expect(first.limits('a').daily).toBe(250);
    const next = open();
    for (let i = 0; i < 200; i++) next.count('a', true);
    expect(next.limits('a').daily).toBe(2000);
    expect(next.remaining('a')).toBe(1600);
  });

  it('배운 분당 한도는 날이 바뀌면 다시 배운다', () => {
    const quota = quotaWith({ daily: 1000, perMinute: 60 });
    quota.learn('a', 'perMinute', 5);
    quota.learn('a', 'daily', 500);
    expect(quota.limits('a')).toEqual({ daily: 500, perMinute: 5 });
    vi.advanceTimersByTime(24 * 3_600_000);
    quota.used('a');
    expect(quota.limits('a')).toEqual({ daily: 500, perMinute: 60 });
  });

  it('429 본문에 위반이 여러 개면 가장 오래 막히는 것을 읽고, 값은 같은 항목의 것만 쓴다', () => {
    const v = (id: string, value?: number) => `{"quotaId":"${id}"${value ? `,"quotaValue":"${value}"` : ''}}`;
    const minute = v('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', 15);
    const day = v('GenerateRequestsPerDayPerProjectPerModel-FreeTier', 500);
    const tokens = v('GenerateContentInputTokensPerModelPerMinute-FreeTier', 250000);
    expect(parseQuotaHint(`[${tokens},${minute},${day}]`)).toEqual({ scope: 'daily', limit: 500 });
    expect(parseQuotaHint(`[${minute},${tokens}]`)).toEqual({ scope: 'perMinute', limit: 15 });
    expect(parseQuotaHint(`[${v('GenerateRequestsPerDayPerProjectPerModel-FreeTier')},${minute}]`)).toEqual({ scope: 'daily', limit: undefined });
    const escaped = JSON.stringify(`[${minute},${day}]{"retryDelay":"17s"}`);
    expect(parseQuotaHint(escaped)).toEqual({ scope: 'daily', limit: 500 });
    expect(classifyGeminiError({ status: 429, message: escaped }).kind).toBe('daily_quota');
  });

  it('연결 테스트에서 다시 보이는 모델은 못 쓰는 표시를 지운다', () => {
    const pool = new ModelPool(quotaWith(), { load: () => null, save: () => undefined });
    pool.setCandidates(['a', 'b'], 'fast');
    pool.markGone('a');
    pool.markGone('b');
    expect(pool.list()).toHaveLength(0);
    pool.restore(['b']);
    expect(pool.list()).toEqual(['b']);
  });
});

describe('동시에 보낸 요청', () => {
  it('빈 답이 먼저 와도 아직 받는 중인 다른 답을 기다리고, 그쪽이 실패하면 빈 답으로 끝낸다', async () => {
    const reply = (main: () => Promise<SegmentResult>): Reply => (n) => (n === 1 ? main() : later(300, ko('', '')));
    const good = setup(['a', 'b'], reply(() => later(6_000, ko('교과서 32쪽을 펴세요.', 'Hãy mở trang 32.'))));
    good.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(good.screen().map((c) => c.transcript)).toEqual(['교과서 32쪽을 펴세요.']);
    const bad = setup(['a', 'b'], reply(() => later(6_000, null).then(() => { throw new ProviderError('server', '503'); })));
    bad.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(bad.screen()).toHaveLength(0);
    expect(bad.statuses.filter((s) => s.level === 'error')).toHaveLength(0);
  });

  it('한 번 더 보낸 모델이 오늘 한도를 다 썼으면 바로 기억하고, 남은 모델로 바꿔 보낸다', async () => {
    const t = setup(['a', 'b', 'c'], (_n, model) => {
      if (model === 'a') return new Promise(() => undefined); // 답이 없다
      if (model === 'b') return Promise.reject(new ProviderError('daily_quota', '한도', undefined, { scope: 'daily', limit: 20 }));
      return later(500, ko('자, 시작할게요.', 'Nào, bắt đầu.'));
    });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(6_500);
    expect(t.calls.map((c) => c.model)).toEqual(['a', 'b', 'c']);
    expect(t.screen()).toHaveLength(1);
    expect(t.quota.isExhausted('b')).toBe(true);
  });

  it('없는 낱말이 섞여 버린 답도, 다른 모델이 답하지 못하면 되살려 쓴다 (문장을 잃지 않는다)', async () => {
    const russian = new WordFilter(new Uint8Array(readFileSync(new URL('../src/main/lexicon/ru-words.bloom', import.meta.url))));
    const t = setup(['a', 'b'], (_n, model) => (model === 'a'
      ? later(500, { lang: 'ko', transcript: '교과서를 펴세요.', translations: { ru: 'Все адвайте учебник.' } })
      : later(200, null).then(() => { throw new ProviderError('server', '503'); })),
    { studentLanguages: ['ru'], hedgeRequests: false }, { garble: new GarbleCheck(russian) });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.screen().map((c) => c.translations.ru)).toEqual(['Все адвайте учебник.']);
  });

  it('받는 중에 고장 난 것이 드러나면, 화면에 보이던 이상한 번역을 바로 거둔다', async () => {
    const russian = new WordFilter(new Uint8Array(readFileSync(new URL('../src/main/lexicon/ru-words.bloom', import.meta.url))));
    const t = setup(['a', 'b'], (_n, model, _p, onPartial) => {
      if (model === 'b') return later(3_000, { lang: 'ko', transcript: '교과서를 펴세요.', translations: { ru: 'Откройте учебник.' } });
      setTimeout(() => onPartial?.({ lang: 'ko', transcript: '교과서를 펴세요.', translations: { ru: 'Все адвайт' } }), 300);
      setTimeout(() => onPartial?.({ lang: 'ko', transcript: '교과서를 펴세요.', translations: { ru: 'Все адвайте учебник.' } }), 700);
      return new Promise(() => undefined);
    }, { studentLanguages: ['ru'], hedgeRequests: false }, { garble: new GarbleCheck(russian) });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.screen()[0].translations.ru).toBe('Все адвайт');
    await vi.advanceTimersByTimeAsync(400);
    expect(t.screen()[0]).toMatchObject({ transcript: '교과서를 펴세요.', translations: {} });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.screen()[0]).toMatchObject({ final: true, translations: { ru: 'Откройте учебник.' } });
  });
});

describe('누가 한 말인지 바로잡기', () => {
  it('학생 말인 줄 알고 다시 물었는데 한국어면, 교사 말로 한 번 더 물어 학생 언어 번역을 받는다', async () => {
    const t = setup(['a'], async (n) => {
      if (n === 1) return { lang: 'ko', transcript: 'Oneureun gwanghapseong eul baewoyo yeoreobun', translations: { vi: 'x' } };
      if (n === 2) return { lang: 'ko', transcript: '오늘은 광합성을 배워요, 여러분.', translations: {} };
      return ko('오늘은 광합성을 배워요, 여러분.', 'Hôm nay học quang hợp, các em.');
    }, { hedgeRequests: false });
    t.pipeline.enqueue('auto', second(3));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.screen()).toHaveLength(1);
    expect(t.screen()[0]).toMatchObject({ speaker: 'teacher', lang: 'ko', translations: { vi: 'Hôm nay học quang hợp, các em.' } });
  });

  it('Claude 번역에서도 언어를 잘못 붙인 말의 화자를 바로잡는다 (다시 묻지 않는다)', async () => {
    const asked: TranslateInput[] = [];
    const t = setup(['a'], async () => ({ lang: 'ko', transcript: 'Thưa thầy, em chưa hiểu bài này ạ', translations: {} }), { translator: 'claude' }, {
      getTranslator: () => async (_model, input) => {
        asked.push(input);
        return { ko: '선생님, 저는 이 부분을 이해하지 못했어요' };
      },
    });
    t.pipeline.enqueue('auto', second(3));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toHaveLength(1);
    expect(asked[0]).toMatchObject({ sourceLang: 'vi', targets: ['ko'] });
    expect(t.screen()[0]).toMatchObject({ speaker: 'student', lang: 'vi' });
  });
});

describe('수업을 끝낸 뒤·버리는 구간', () => {
  it('끝낸 뒤 정리하면 기다리던 말도, 실패해 다시 보낼 말도 더 보내지 않는다', async () => {
    const t = setup(['a'], (n) => later(4_000, null).then(() => { if (n === 1) throw new ProviderError('server', '503'); return ko('늦은 말', 'x'); }), { hedgeRequests: false });
    t.pipeline.enqueue('teacher', second(1));
    await vi.advanceTimersByTimeAsync(1_000);
    t.pipeline.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.calls).toHaveLength(1);
    expect(t.screen()).toHaveLength(0);
    t.pipeline.enqueue('teacher', second(1)); // 다음 수업
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.screen()).toHaveLength(1);
  });

  it('Live 가 먼저 띄운 자막은 기존 방식이 아무 말도 못 알아들었을 때 지운다', async () => {
    const t = setup(['a'], async () => ko('', ''));
    t.pipeline.enqueue('teacher', second(1), { id: 'live-1', seq: 3, ts: Date.now(), endedAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.captions.at(-1)).toMatchObject({ id: 'live-1', removed: true });
  });
});

describe('걸러내기', () => {
  it('되풀이한 진짜 말은 고장으로 보지 않는다', () => {
    for (const s of ['조용, 조용, 조용, 조용!', '빨리빨리 빨리빨리', '안 돼, 안 돼, 안 돼, 안 돼', 'да, да, да, да, да', '네, 네, 네, 네, 네, 네, 네, 네']) expect(isGlitch(s), s).toBe(false);
    for (const s of ['ʆʆʆʆ ʆʆʆʆʆʆ ʆʆʆʆʆ', 'abab abab abab']) expect(isGlitch(s), s).toBe(true);
  });

  it('짧은 대답은 군말로 보지 않는다', () => {
    for (const s of ['うん', 'ううん', 'ừ', 'mhm']) expect(isFillerOnly(s), s).toBe(false);
    for (const s of ['うーん', 'ừm', 'mm', '음']) expect(isFillerOnly(s), s).toBe(true);
  });

  it('한국 문화 낱말·용어집 낱말은 격이 바뀌어도 고장으로 보지 않는다', () => {
    const russian = new WordFilter(new Uint8Array(readFileSync(new URL('../src/main/lexicon/ru-words.bloom', import.meta.url))));
    const check = new GarbleCheck(russian, () => '스마트콜론카=смартколонка\n똠얌꿍');
    const bad = (ru: string, transcript = '') => check.check({ lang: 'ko', transcript, translations: { ru } }, false);
    expect(bad('Сегодня мы говорим о ханбоке.')).toEqual([]);
    expect(bad('Мы едим кимчи и ттоки, возьмите смартколонку.')).toEqual([]);
    expect(bad('Все адвайте ведущие.')).toEqual(['адвайте']);
    expect(bad('', '똠얌꿍은 태국 음식이에요.')).toEqual([]);
    expect(isFormOf('ханбоков', 'ханбок')).toBe(true);
    expect(isFormOf('ханбократ', 'ханбок')).toBe(false);
  });
});

describe('설정 저장', () => {
  it('거의 동시에 여러 번 저장해도 파일이 깨지지 않고 마지막 설정이 남는다', async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(path.join(tmpdir(), 'settings-'));
    try {
      const store = new SettingsStore(dir);
      for (let round = 0; round < 15; round++) {
        await Promise.all([
          store.update({ glossary: '광합성=photosynthesis\n'.repeat(400) }),
          store.update({ glossary: `끝${round}` }),
          store.update({ teacherMicId: round % 2 ? '' : 'usb-1' }),
        ]);
        const read = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Settings;
        expect(read).toMatchObject({ glossary: `끝${round}`, teacherMicId: round % 2 ? '' : 'usb-1' });
      }
      expect(new SettingsStore(dir).get().glossary).toBe('끝14');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('학생 언어 고르기', () => {
  it('기본 두 언어를 다른 언어로 바꾸면 자막 창에도 새 언어가 나온다', () => {
    let s = { studentLanguages: ['vi', 'zh'], overlayLanguages: ['vi', 'zh'] };
    for (const [code, on] of [['ru', true], ['uz', true], ['mn', true], ['vi', false], ['zh', false]] as const) s = toggleStudentLanguage(s, code, on)!;
    expect(s.studentLanguages).toEqual(['ru', 'uz', 'mn']);
    expect([...s.overlayLanguages].sort()).toEqual(['mn', 'ru', 'uz']);
  });

  it('마지막 하나는 뺄 수 없고, 최대 수를 넘길 수 없다', () => {
    expect(toggleStudentLanguage({ studentLanguages: ['vi'], overlayLanguages: ['vi'] }, 'vi', false)).toBeNull();
    const many = STUDENT_LANGUAGES.map((l) => l.code);
    expect(many.length).toBeGreaterThan(MAX_STUDENT_LANGUAGES);
    expect(toggleStudentLanguage({ studentLanguages: many.slice(0, MAX_STUDENT_LANGUAGES), overlayLanguages: [] }, many[MAX_STUDENT_LANGUAGES], true)).toBeNull();
  });

  it('자막 창에서 일부러 뺀 언어는 다른 언어를 빼도 저절로 켜지지 않는다', () => {
    const s = toggleStudentLanguage({ studentLanguages: ['vi', 'zh', 'ru'], overlayLanguages: ['vi'] }, 'ru', false)!;
    expect(s.overlayLanguages).toEqual(['vi']);
  });
});
