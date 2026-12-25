// 기본 방식 모의 수업: 실제 Segmenter(쉼에서 말 나누기)와 Pipeline 을 가짜 Gemini 에 이어, 문장이 끝까지 한 자막에 나오는지 본다.
// 답이 늦으면 문장 뒷부분을 앞 구간의 답이 오기 전에 보내게 되어, 끝말이 따로 떨어진 자막으로 나오곤 했다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAST_PARAMS, Segmenter } from '../src/renderer/audio/segmenter';
import { ModelPool } from '../src/main/model-pool';
import { Pipeline } from '../src/main/pipeline';
import { QuotaTracker } from '../src/main/quota';
import { DEFAULT_SETTINGS, type Caption } from '../src/shared/types';
import { LECTURE, SCREENSHOT, type Line } from './helpers/live-class';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-25T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const FRAME = 512;
const FRAME_MS = 32;
/** 낱말마다 소리 안에 적는 표식 (16비트 WAV 로 바꿔도 남는다): 큰 값 두 개 뒤에 칸 번호 */
const MARK = 32_111;

async function runClass(lines: Line[], answerSec: () => number) {
  const frames: { db: number; p: number }[] = [];
  const words: { frame: number; text: string; last: boolean }[] = [];
  const quiet = (sec: number) => {
    for (let i = 0; i < Math.round((sec * 1000) / FRAME_MS); i++) frames.push({ db: -65, p: 0.02 });
  };
  quiet(1);
  for (const line of lines) {
    quiet(line.gap ?? 0.6);
    line.ko.split(' ').forEach((text, i, all) => {
      const n = Math.max(5, Math.round(([...text].length * 170) / FRAME_MS));
      words.push({ frame: frames.length + Math.floor(n / 2), text, last: i === all.length - 1 });
      for (let k = 0; k < n; k++) frames.push({ db: -20 + 8 * Math.cos((2 * Math.PI * k) / 8), p: 0.95 });
      if (line.rest?.[i]) quiet(line.rest[i]);
    });
  }
  quiet(10);

  const quota = new QuotaTracker({ load: () => null, save: () => undefined }, () => ({ daily: 1_000, perMinute: 60 }));
  const pool = new ModelPool(quota, { load: () => null, save: () => undefined });
  pool.setCandidates(['gemini-3.5-flash-lite'], 'fast');
  const screen = new Map<string, Caption>();
  const speech: { sec: number; speechSec: number }[] = [];
  let requests = 0;
  const pipeline = new Pipeline({
    getSettings: () => ({ ...DEFAULT_SETTINGS, studentLanguages: ['ru'], hedgeRequests: false, requestsPerMinute: 60, dailyRequestLimit: 1_000 }),
    getTranslator: () => null,
    quota,
    pool,
    onCaption: (c) => (c.removed ? screen.delete(c.id) : screen.set(c.id, c)),
    onStatus: () => undefined,
    onQuota: () => undefined,
    onFatal: () => undefined,
    transcribe: async (_model, wav, prompt, onPartial) => {
      requests++;
      const view = new DataView(wav.buffer, wav.byteOffset);
      const heard = new Set<number>();
      for (let at = 44; at + 5 < wav.length; at += 2) {
        if (Math.abs(view.getInt16(at, true) - MARK) < 3 && Math.abs(view.getInt16(at + 2, true) + MARK) < 3) heard.add(view.getInt16(at + 4, true));
      }
      const got = words.filter((w) => heard.has(w.frame));
      const transcript = got.map((w) => w.text).join(' ');
      // '번역'은 원문을 그대로 쓴다: 번역도 문장 전체가 한 자막에 있는지 볼 수 있다
      const whole = [prompt.match(/«([^»]*)»/)?.[1], transcript].filter(Boolean).join(' ');
      const wait = answerSec() * 1000;
      await new Promise((r) => setTimeout(r, wait * 0.7));
      onPartial?.({ lang: 'ko', transcript, translations: { ru: whole.slice(0, Math.ceil(whole.length / 2)) } });
      await new Promise((r) => setTimeout(r, wait * 0.3));
      return { lang: 'ko', transcript, translations: { ru: whole }, complete: got.at(-1)?.last ?? true };
    },
  });

  let at = 0;
  const segmenter = new Segmenter({
    params: FAST_PARAMS,
    detector: { process: () => frames[at]?.p ?? 0, reset: () => undefined },
    voiceDb: -14,
    onSegment: (pcm, info) => {
      speech.push({ sec: pcm.length / 16_000, speechSec: info.speechSec });
      pipeline.enqueue('teacher', pcm, undefined, info);
    },
  });
  for (at = 0; at < frames.length; at++) {
    const f = new Float32Array(FRAME);
    const amp = Math.SQRT2 * 10 ** (frames[at].db / 20);
    for (let j = 0; j < FRAME; j++) f[j] = amp * Math.sin((2 * Math.PI * 220 * (at * FRAME + j)) / 16_000);
    if (frames[at].p > 0.5) f.set([(MARK + 0.4) / 32_767, -(MARK + 0.4) / 32_767, (at + 0.4) / 32_767], 10);
    await vi.advanceTimersByTimeAsync(FRAME_MS);
    segmenter.push(f);
  }
  await vi.advanceTimersByTimeAsync(20_000);
  return { captions: [...screen.values()].sort((a, b) => a.seq - b.seq), requests, speech };
}

function randomLines(seed: number): { lines: Line[]; random: () => number } {
  let a = seed;
  const random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const KO = '오늘은 식물이 햇빛을 받아서 양분을 만드는 과정을 배워 교과서 그림을 같이 보면서 학생들이 모둠별로 활동지에 색깔을 칠하고 이름을 적은 다음 앞으로 가져오면 선생님이 하나씩 확인해서'.split(' ');
  const END = ['거예요.', '합니다.', '하세요.', '볼까요?', '않았어요.', '봅시다.'];
  const pick = (list: string[]) => list[Math.floor(random() * list.length)];
  const pace = random();
  const lines = Array.from({ length: 8 }, (_, i): Line => {
    const n = 1 + Math.floor(random() * 7);
    const ko = [...Array.from({ length: n }, () => pick(KO)), pick(END)];
    ko[0] += i;
    const rest: Record<number, number> = {};
    for (let j = 0; j < n; j++) if (random() < 0.15) rest[j] = 0.35 + random() * 1.3;
    return { ko: ko.join(' '), tr: {}, gap: random() < pace ? 1 + random() * 6 : 0.35 + random() * 0.8, rest };
  });
  return { lines, random };
}

describe('기본 방식: 문장이 끝까지 한 자막에', () => {
  it.each([1, 1.7, 2.6])('문장 가운데서 쉬어도 끝말이 따로 떨어지지 않는다 — 답이 약 %s초 걸릴 때', async (sec) => {
    for (let seed = 1; seed <= 6; seed++) {
      const { lines, random } = randomLines(seed);
      const r = await runClass(lines, () => sec * (0.7 + random() * 0.8));
      const shown = r.captions.map((c) => `${c.transcript} / ${c.translations.ru}`).join('\n');
      expect(r.captions.map((c) => c.transcript).join(' '), shown).toBe(lines.map((l) => l.ko).join(' '));
      for (const l of lines) expect(r.captions.some((c) => c.final && c.transcript.includes(l.ko) && c.translations.ru.includes(l.ko)), `${seed}: ${l.ko}\n${shown}`).toBe(true);
    }
  });

  it('쉬지 않고 이어 말해도 말소리 길이를 제대로 재서, 긴 문장을 잡음으로 버리지 않는다', async () => {
    const lines = Array.from({ length: 6 }, (_, i): Line => ({ ko: `${i}번째로 식물이 양분을 만드는 과정을 교과서에서 같이 찾아 볼까요?`, tr: {}, gap: 0.46 }));
    const r = await runClass(lines, () => 1);
    expect(r.captions.map((c) => c.transcript).join(' ')).toBe(lines.map((l) => l.ko).join(' '));
    for (const s of r.speech) expect(s.speechSec / s.sec).toBeGreaterThan(0.7);
  });

  it('짧은 첫 낱말 뒤에 쉬어도 그 낱말이 빠지지 않는다. 혼자 난 짧은 소리는 보내지 않는다', async () => {
    const r = await runClass([SCREENSHOT[2], { ko: '쿵', tr: {}, gap: 4 }, { ...SCREENSHOT[3], gap: 4 }], () => 1);
    expect(r.captions.map((c) => c.transcript)).toEqual([SCREENSHOT[2].ko, SCREENSHOT[3].ko]);
    const noise = await runClass([{ ko: '쿵', tr: {}, gap: 3 }, { ko: '쿵', tr: {}, gap: 0.9 }, { ko: '쿵', tr: {}, gap: 5 }], () => 1);
    expect(noise.requests).toBe(0);
  });

  it('짧게 쉬며 이어 가는 설명', async () => {
    const r = await runClass(LECTURE, () => 2);
    expect(r.captions.map((c) => c.transcript)).toEqual(LECTURE.map((l) => l.ko));
  });
});
