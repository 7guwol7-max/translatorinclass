import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StreamingDownsampler } from '../src/renderer/audio/resampler';
import {
  FAST_PARAMS,
  NORMAL_PARAMS,
  SAVING_PARAMS,
  PeriodicityDetector,
  Segmenter,
  frameDb,
  paramsFor,
  residualKurtosis,
  type SegmentInfo,
  type SegmenterParams,
  type SpeechDetector,
} from '../src/renderer/audio/segmenter';
import { SileroVad, VAD_WINDOW, parseVadWeights } from '../src/renderer/audio/vad';
import { normalize } from '../src/renderer/audio/capture';
import { concatWithGap, encodeWav } from '../src/shared/wav';
import type { MicSensitivity } from '../src/shared/types';

const SR = 16000;
const FRAME = VAD_WINDOW;
const FRAME_SEC = FRAME / SR;
const root = path.resolve(__dirname, '..');

function readWav(file: string): Float32Array {
  const buf = readFileSync(file);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    if (id === 'data') {
      const out = new Float32Array(size / 2);
      for (let i = 0; i < out.length; i++) out[i] = view.getInt16(offset + 8 + i * 2, true) / 32768;
      return out;
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('data chunk 없음');
}

function loadVad(): SileroVad {
  const bin = readFileSync(path.join(root, 'src/renderer/audio/silero-vad-16k.bin'));
  return new SileroVad(parseVadWeights(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength)));
}

// ── 시험용 소리: 0.032초(512 샘플) 칸마다 크기와 '말소리 확률'을 정해 만든다 ──

interface Piece {
  sec: number;
  /** 평균 크기 (dBFS) */
  db: number;
  /** 판별기가 낼 말소리 확률 */
  p: number;
  /** 음절처럼 크기가 오르내리는 폭 (±dB) */
  wobble?: number;
}

const speech = (sec: number, db = -20): Piece => ({ sec, db, p: 0.95, wobble: 10 });
const quiet = (sec: number, db = -65): Piece => ({ sec, db, p: 0.02, wobble: 1 });

/** 소리와, 칸마다 판별기가 낼 확률 */
function build(pieces: Piece[]): { signal: Float32Array; probs: number[] } {
  const probs: number[] = [];
  const frames: Float32Array[] = [];
  let k = 0;
  for (const piece of pieces) {
    const n = Math.round(piece.sec / FRAME_SEC);
    for (let i = 0; i < n; i++, k++) {
      const db = piece.db + (piece.wobble ?? 0) * Math.sin((2 * Math.PI * k) / 8);
      const amp = Math.SQRT2 * 10 ** (db / 20);
      const f = new Float32Array(FRAME);
      for (let j = 0; j < FRAME; j++) f[j] = amp * Math.sin((2 * Math.PI * 220 * (k * FRAME + j)) / SR);
      frames.push(f);
      probs.push(piece.p);
    }
  }
  return { signal: concatWithGap(frames, 0), probs };
}

/** 정해 둔 확률을 차례로 내는 판별기 */
function scripted(probs: number[]): SpeechDetector {
  let i = 0;
  return { process: () => probs[i++] ?? 0, reset: () => undefined };
}

interface Run {
  segments: { sec: number; info: SegmentInfo }[];
  voice: number | null;
  seg: Segmenter;
}

function run(
  pieces: Piece[],
  opts: { params?: SegmenterParams; sensitivity?: MicSensitivity; voiceDb?: number | null; hold?: boolean; seg?: Segmenter } = {},
): Run {
  const { signal, probs } = build(pieces);
  const segments: Run['segments'] = [];
  const seg =
    opts.seg ??
    new Segmenter({
      params: opts.params ?? NORMAL_PARAMS,
      detector: scripted(probs),
      onSegment: (pcm, info) => segments.push({ sec: pcm.length / SR, info }),
      sensitivity: opts.sensitivity,
      voiceDb: opts.voiceDb,
      holdUntilVoice: opts.hold,
    });
  for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
  seg.flush();
  return { segments, voice: seg.voiceLevel(), seg };
}

// 몇 분짜리 소리를 실제 판별 모델로 돌리는 시험이라 느린 PC 에서는 기본 5초를 넘길 수 있다
vi.setConfig({ testTimeout: 30_000 });

describe('StreamingDownsampler', () => {
  it('48kHz 를 16kHz 로 줄이고 샘플 수를 보존한다', () => {
    const ds = new StreamingDownsampler(48000, 16000);
    const input = new Float32Array(48000).map((_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000));
    let total = 0;
    const out: number[] = [];
    for (let i = 0; i < input.length; i += 1000) {
      const r = ds.process(input.subarray(i, i + 1000));
      total += r.length;
      out.push(...r);
    }
    expect(total).toBeGreaterThanOrEqual(15999);
    expect(total).toBeLessThanOrEqual(16000);
    const peak = Math.max(...out.slice(100, 2000).map(Math.abs));
    expect(peak).toBeGreaterThan(0.9);
  });

  it('44.1kHz 처럼 나누어떨어지지 않는 비율도 처리한다', () => {
    const ds = new StreamingDownsampler(44100, 16000);
    let total = 0;
    for (let i = 0; i < 44100; i += 512) total += ds.process(new Float32Array(Math.min(512, 44100 - i))).length;
    expect(Math.abs(total - 16000)).toBeLessThanOrEqual(1);
  });
});

describe('말소리 판별 모델 (Silero VAD)', () => {
  it('원래 모델(onnxruntime)과 같은 확률을 낸다', () => {
    // 고정 자료: 한국어 수업 문장 (합성 음성, 16kHz) 과 onnxruntime 으로 구한 칸별 확률
    const audio = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const ref = JSON.parse(readFileSync(path.join(root, 'test/fixtures/speech-ko.vad.json'), 'utf8')) as { probs: number[] };
    const vad = loadVad();
    const probs: number[] = [];
    for (let s = 0; s + FRAME <= audio.length; s += FRAME) probs.push(vad.process(audio.subarray(s, s + FRAME)));
    expect(probs).toHaveLength(ref.probs.length);
    const maxDiff = Math.max(...probs.map((p, i) => Math.abs(p - ref.probs[i])));
    expect(maxDiff).toBeLessThan(1e-3);
    expect(Math.max(...probs)).toBeGreaterThan(0.95); // 말하는 곳
  });

  it('무음·고른 잡음은 말소리로 보지 않는다', () => {
    const vad = loadVad();
    const silence = new Float32Array(FRAME);
    for (let i = 0; i < 30; i++) expect(vad.process(silence)).toBeLessThan(0.1);
    vad.reset();
    let x = 7;
    const probs: number[] = [];
    for (let k = 0; k < 60; k++) {
      const w = new Float32Array(FRAME);
      for (let i = 0; i < FRAME; i++) {
        x = (x * 1103515245 + 12345) % 2147483648;
        w[i] = ((x / 2147483648) * 2 - 1) * 0.05;
      }
      probs.push(vad.process(w));
    }
    expect(probs.filter((p) => p >= 0.5).length).toBeLessThan(3);
  });

  it('모델 파일이 아니면 알기 쉬운 오류를 낸다', () => {
    expect(() => parseVadWeights(new ArrayBuffer(16))).toThrow(/말소리 판별 모델/);
  });

  it('진짜 말소리를 앞뒤 쉼과 함께 한 구간으로 보낸다', () => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const signal = concatWithGap([new Float32Array(SR), talk, new Float32Array(SR)], 0);
    const segments: SegmentInfo[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), onSegment: (_pcm, info) => segments.push(info) });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(segments.length).toBeGreaterThanOrEqual(1);
    const speechSec = segments.reduce((n, s) => n + s.speechSec, 0);
    expect(speechSec).toBeGreaterThan(1.2);
    expect(speechSec).toBeLessThan(talk.length / SR + 0.2);
  });
});

describe('Segmenter', () => {
  it('조용한 방에서 쉼을 기준으로 문장을 자르고, 말소리 길이와 말 끝에서 기다린 시간을 알린다', () => {
    const { segments } = run([quiet(1), speech(4), quiet(1), speech(3.5), quiet(2)]);
    expect(segments).toHaveLength(2);
    expect(segments[0].sec).toBeGreaterThan(3.9);
    expect(segments[0].sec).toBeLessThan(4.9);
    expect(segments[0].info.speechSec).toBeGreaterThan(3.5);
    expect(segments[0].info.speechSec).toBeLessThanOrEqual(4.05);
    expect(segments[0].info.endedAgoMs).toBeGreaterThanOrEqual(NORMAL_PARAMS.pauseMs);
    expect(segments[0].info.endedAgoMs).toBeLessThan(NORMAL_PARAMS.pauseMs + 64);
    expect(segments[1].info.utterance).toBeGreaterThan(segments[0].info.utterance);
  });

  it('빠르게: 0.3초 쉼에서 바로 보낸다', () => {
    const { segments } = run([quiet(1), speech(1.5), quiet(0.4), speech(1.2), quiet(1)], { params: FAST_PARAMS });
    expect(segments).toHaveLength(2);
    expect(segments[0].info.endedAgoMs).toBeLessThan(FAST_PARAMS.pauseMs + 64);
  });

  it('짧은 말들은 최소 길이가 될 때까지 합친다 (보통)', () => {
    const { segments } = run([quiet(1), speech(0.8), quiet(0.35), speech(0.8), quiet(0.35), speech(1.5), quiet(2)]);
    expect(segments).toHaveLength(1);
    expect(segments[0].sec).toBeGreaterThan(3.5);
  });

  it('짧은 한마디도 조용해지면 보낸다', () => {
    expect(run([quiet(1), speech(1.2), quiet(2.5)]).segments).toHaveLength(1);
  });

  it('말소리가 아닌 큰 소리(책상·의자·박수)는 보내지 않는다', () => {
    const bangs: Piece[] = [quiet(1)];
    for (let i = 0; i < 8; i++) bangs.push({ sec: 0.3, db: -12, p: 0.1, wobble: 6 }, quiet(0.7));
    expect(run(bangs).segments).toHaveLength(0);
  });

  it('너무 짧은 소리(기침·한 음절)는 버린다', () => {
    expect(run([quiet(1), speech(0.2), quiet(2.5)]).segments).toHaveLength(0);
    // 말소리 확률이 두 칸만 높으면 말 시작으로 보지도 않는다
    expect(run([quiet(1), { sec: 0.064, db: -15, p: 0.9 }, quiet(2)]).segments).toHaveLength(0);
  });

  it('크기가 고른 소음(선풍기)은 말소리 판별이 흔들려도 보내지 않는다', () => {
    expect(run([quiet(0.5), { sec: 20, db: -30, p: 0.6, wobble: 0.5 }, quiet(1)]).segments).toHaveLength(0);
  });

  it('멀리서 여럿이 떠드는 소리(크기 폭이 좁음)는 보내지 않는다', () => {
    const chatter = (sec: number): Piece => ({ sec, db: -40, p: 0.8, wobble: 3 });
    expect(run([quiet(1), chatter(15), quiet(1)]).segments).toHaveLength(0);
  });

  it('교사 목소리를 배우면 그보다 한참 작은 말소리는 보내지 않는다 (감도에 따라)', () => {
    const far = (sec: number) => speech(sec, -33); // 크게 말한 곳이 교사보다 약 13dB 작은 말소리
    const normal = run([quiet(1), speech(3), quiet(1), far(3), quiet(1)]);
    expect(normal.voice).not.toBeNull();
    expect(normal.voice!).toBeGreaterThan(-16);
    expect(normal.segments).toHaveLength(1);
    const high = run([quiet(1), speech(3), quiet(1), far(3), quiet(1)], { sensitivity: 'high' });
    expect(high.segments).toHaveLength(2);
  });

  it('목소리를 아직 모르거나 배운 목소리보다 한참 작은 구간은 확실하지 않다고 알린다', () => {
    const far = (sec: number) => speech(sec, -33);
    // 처음 구간은 목소리를 모르는 채로 받으므로 확실하지 않음, 배운 뒤 같은 크기로 말하면 확실함
    const learned = run([quiet(1), speech(3), quiet(1), speech(3), quiet(1)]);
    expect(learned.segments.map((s) => s.info.doubtful)).toEqual([true, false]);
    // 작은 목소리도 받는 감도: 교사 목소리보다 13dB 작은 말은 보내지만 확실하지 않음
    const high = run([quiet(1), speech(3), quiet(1), far(3), quiet(1)], { sensitivity: 'high' });
    expect(high.segments.map((s) => s.info.doubtful)).toEqual([true, true]);
    // 지난번에 배운 목소리로 시작하면 첫 말부터 확실함
    const known = run([quiet(1), speech(3, -20), quiet(1)], { voiceDb: -18 });
    expect(known.segments.map((s) => s.info.doubtful)).toEqual([false]);
  });

  it('교사가 한동안 또렷하게 말하지 않을 때 들린 작은 말소리는 보내지 않는다 (또렷한 말 바로 뒤에 작게 한 말은 보낸다)', () => {
    const soft = (sec: number) => speech(sec, -30); // 크게 말한 곳이 교사보다 약 10dB 작다: 문턱은 넘지만 확실하지 않음
    // 또렷한 말 1초 뒤에 작게 한 말 (고개를 돌리거나 물러나 말함) → 보낸다, 모델이 한 번 더 확인
    const right = run([quiet(1), speech(3), quiet(1), soft(2), quiet(1)], { voiceDb: -10 });
    expect(right.segments.map((s) => s.info.doubtful)).toEqual([false, true]);
    // 또렷한 말이 끝나고 8초 뒤에 들린 작은 말소리 (학생들끼리 하는 말) → 보내지 않는다
    const later = run([quiet(1), speech(3), quiet(8), soft(2), quiet(1)], { voiceDb: -10 });
    expect(later.segments.map((s) => s.info.doubtful)).toEqual([false]);
    // 수업을 시작하고 아직 또렷하게 말한 적이 없을 때도 마찬가지
    expect(run([quiet(1), soft(2), quiet(1)], { voiceDb: -10 }).segments).toHaveLength(0);
    // 작은 소리로 기준을 낮추지 않으므로, 작은 말이 이어져도 계속 보내지 않는다
    expect(run([quiet(1), speech(3), quiet(8), soft(2), quiet(1), soft(2), quiet(1), soft(2), quiet(1)], { voiceDb: -10 }).segments).toHaveLength(1);
    // '작은 목소리도' 감도에서는 시간과 상관없이 보낸다 (칠판 앞 등 멀리서 말할 때)
    const high = run([quiet(1), speech(3), quiet(8), soft(2), quiet(1)], { voiceDb: -10, sensitivity: 'high' });
    expect(high.segments.map((s) => s.info.doubtful)).toEqual([false, true]);
  });

  it('교사가 한동안 말하지 않다가 들린 아주 짧은 소리 하나는 교사 목소리 크기라도 보내지 않고, 이어지는 교사 말은 보낸다', () => {
    // '빠르게' 속도는 0.35초 말소리부터 보낸다. speech(0.6) 은 말소리 0.384초로 잡힌다 (실제 점검의 조각과 같은 길이)
    // 칠판 앞에서 멀리 한 문장의 첫 낱말만 크게 들리고 나머지는 문턱 아래로 작게 들림 → 첫 낱말 조각만 보내 엉뚱하게 번역되던 것
    const board = run([quiet(1), speech(3), quiet(8), speech(0.6), speech(3, -45), quiet(1)], { voiceDb: -10, params: FAST_PARAMS });
    expect(board.segments.map((s) => s.info.doubtful)).toEqual([false]);
    // 짧은 소리 뒤 바로 교사가 또렷하게 이어 말하면 그 말은 보낸다
    const then = run([quiet(1), speech(3), quiet(8), speech(0.6), quiet(0.6), speech(2), quiet(1)], { voiceDb: -10, params: FAST_PARAMS });
    expect(then.segments).toHaveLength(2);
    expect(then.segments[1].info.speechSec).toBeGreaterThan(1);
    // 또렷한 말 바로 뒤의 짧은 대답('네')은 보낸다
    const reply = run([quiet(1), speech(3), quiet(1), speech(0.6), quiet(1)], { voiceDb: -10, params: FAST_PARAMS });
    expect(reply.segments).toHaveLength(2);
    // '작은 목소리도' 감도에서는 보낸다
    const high = run([quiet(1), speech(3), quiet(8), speech(0.6), quiet(1)], { voiceDb: -10, sensitivity: 'high', params: FAST_PARAMS });
    expect(high.segments).toHaveLength(2);
  });

  it('시끄러운 모둠 활동 중에는 떠드는 소리가 쉼을 메워도 교사 목소리가 끊기면 곧바로 보낸다 (조용한 교실에서는 작게 말한 곳에서 자르지 않는다)', () => {
    // 떠드는 소리: 교사 목소리(-10dB)보다 약 18dB 작고 쉬는 틈 없이 오르내리며, 큰 곳은 문턱을 넘는다 (예전에는 쉼으로 보지 않았다)
    const chatter = (sec: number): Piece => ({ sec, db: -28, p: 0.9, wobble: 5 });
    const noisy = run([chatter(6), quiet(0.6), speech(2), chatter(8), quiet(1)], { voiceDb: -10 });
    const teacher = noisy.segments.filter((x) => !x.info.doubtful);
    expect(teacher).toHaveLength(1);
    // 말 앞 0.3초 + 말 2초 + 교사 목소리가 끊긴 뒤 약 0.45초에서 자른다 (예전에는 최대 길이 근처 7.5초까지 이어졌다)
    expect(teacher[0].sec).toBeLessThan(3.2);
    expect(teacher[0].info.endedAgoMs).toBeGreaterThanOrEqual(400);
    // 조용한 교실: 문장 가운데를 작게 말해도(0.8초) 한 구간으로 보낸다
    const calm = run([quiet(1), speech(1.5), speech(0.8, -32), speech(1.5), quiet(1)], { voiceDb: -10 });
    expect(calm.segments).toHaveLength(1);
    expect(calm.segments[0].sec).toBeGreaterThan(3.8);
  });

  it('지난번에 배운 목소리 크기로 시작하면 첫 말부터 먼 말소리를 거른다', () => {
    const fresh = run([quiet(1), speech(3, -42), quiet(1)]);
    expect(fresh.segments).toHaveLength(1); // 아직 모르면 받는다
    const known = run([quiet(1), speech(3, -42), quiet(1)], { voiceDb: -18 });
    expect(known.segments).toHaveLength(0);
    expect(known.seg.gateDb()).toBeCloseTo(-18 - 15, 0);
    known.seg.setSensitivity('low');
    expect(known.seg.gateDb()).toBeCloseTo(-18 - 10, 0);
  });

  it('목소리를 익힌 뒤에는 한참 작은 말소리(멀리서 떠드는 소리)로 기준을 낮추지 않는다', () => {
    // 작은 목소리도 받는 감도라 교사보다 13dB 작은 말도 받지만, 그 말로 기준을 배우지는 않는다
    const far = (sec: number) => speech(sec, -33);
    const pieces: Piece[] = [quiet(1)];
    for (let i = 0; i < 12; i++) pieces.push(far(3), quiet(1));
    // speech(-20) 의 크게 말한 곳이 약 -10.5dB 이므로, 배운 교사 목소리 -10dB 와 같은 상황
    const r = run(pieces, { voiceDb: -10, sensitivity: 'high' });
    expect(r.segments.length).toBeGreaterThan(5);
    expect(r.segments.every((x) => x.info.doubtful)).toBe(true);
    expect(r.voice).toBe(-10);
  });

  it('갑자기 크게 소리친 한 번에 목소리 기준이 확 올라가지 않는다', () => {
    const shout = run([quiet(1), speech(3, -2), quiet(1)], { voiceDb: -25 });
    expect(shout.voice).toBeGreaterThan(-25);
    expect(shout.voice).toBeLessThan(-20);
    // 처음 익히는 동안은 빨리 따라가되 한 번에 6dB 까지만
    const first = run([quiet(1), speech(3, -30), quiet(1), speech(3, -6), quiet(1)]);
    expect(first.voice).toBeCloseTo(run([quiet(1), speech(3, -30), quiet(1)]).voice! + 6, 0);
  });

  /** 녹음한 말소리를 크기(dB)만 바꿔 되풀이한다 */
  const talkAt = (gains: number[], opts: { voiceDb?: number | null; hold?: boolean } = {}) => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), voiceDb: opts.voiceDb, holdUntilVoice: opts.hold, onSegment: () => sent[sent.length - 1]++ });
    const sent: number[] = [];
    seg.push(new Float32Array(SR));
    for (const gain of gains) {
      sent.push(0);
      seg.push(talk.map((v) => Math.max(-1, Math.min(1, v * 10 ** (gain / 20)))));
      seg.push(new Float32Array(Math.round(1.5 * SR)));
    }
    return { sent, voice: seg.voiceLevel() };
  };
  const repeat = (n: number, v: number) => Array.from({ length: n }, () => v);

  it('서너 문장을 크게 말한 뒤 평소 목소리로 돌아와도 자막이 끊기지 않는다', () => {
    const { sent } = talkAt([...repeat(5, -14), ...repeat(4, 0), ...repeat(10, -14)], { hold: true });
    expect(sent.slice(1).every((n) => n > 0)).toBe(true);
  });

  it('배운 크기가 실제 목소리보다 한참 높게 남아 있어도(마이크를 바꿈 등) 몇 문장 안에 다시 맞춘다', () => {
    const real = talkAt(repeat(2, -14), { hold: true }).voice!;
    const { sent, voice } = talkAt(repeat(10, -14), { voiceDb: real + 18 });
    expect(sent.slice(0, 3).every((n) => n === 0)).toBe(true); // 바로 믿지는 않는다 (학생 말일 수 있음)
    expect(sent.slice(5).every((n) => n > 0)).toBe(true);
    expect(Math.abs(voice! - real)).toBeLessThan(3);
  });

  it('이번 수업에서 선생님 목소리를 여러 번 들었으면, 그 뒤 작게 이어진 말은 훨씬 오래 들려야 그 크기로 다시 맞춘다', () => {
    const real = talkAt(repeat(2, 0), { hold: true }).voice!;
    // 12문장은 평소 크기, 그 뒤 14dB 작은 말 (학생이 말하거나 선생님이 멀리 간 것)
    const { sent } = talkAt([...repeat(12, 0), ...repeat(16, -14)], { voiceDb: real });
    const quiet = sent.slice(12);
    expect(sent.slice(0, 12).every((n) => n > 0)).toBe(true);
    // 처음(4번)보다 훨씬 많이 들릴 때까지 그대로 거른다. 바로 뒤(6초 안) 한 문장은 이어진 말로 볼 수 있다
    expect(quiet.slice(1, 7).every((n) => n === 0)).toBe(true);
    // 그래도 계속되면(마이크를 멀리 옮김) 끝내 맞춘다
    expect(quiet.slice(-3).every((n) => n > 0)).toBe(true);
  });

  it.each(['짧게 말해도', '주변이 시끄러워도'])('작게 말한 동안 낮게 다시 맞췄어도, 원래 크기로 돌아온 말은 %s 모두 받는다', (how) => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const scaled = (pcm: Float32Array, db: number) => pcm.map((v) => v * 10 ** (db / 20));
    const real = talkAt([0], { hold: true }).voice!;
    let say = Float32Array.from({ length: 8 * SR }, (_v, i) => (i < SR ? talk[i] : 0)); // 1초짜리 말을 8초마다
    if (how === '주변이 시끄러워도') {
      // 여럿이 떠드는 소리: 같은 말소리 넷을 어긋나게 겹쳐 교사보다 9dB 작게
      say = Float32Array.from({ length: 7 * SR }, (_v, i) => {
        let chatter = 0;
        for (const offset of [0.3, 0.9, 1.4, 2.1]) chatter += talk[(i + Math.round(offset * SR)) % talk.length] / 2;
        return (talk[i] ?? 0) + chatter * 10 ** (-9 / 20);
      });
    }
    const sent: number[] = [];
    const saved: number[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), voiceDb: real, onSegment: () => sent[sent.length - 1]++, onVoiceLevel: (db) => saved.push(db) });
    const push = (pcm: Float32Array, gap: number) => {
      sent.push(0);
      seg.push(pcm);
      seg.push(new Float32Array(Math.round(gap * SR)));
    };
    seg.push(new Float32Array(SR));
    for (let i = 0; i < 3; i++) push(talk, 1.5);
    for (let i = 0; i < 6; i++) push(scaled(talk, -14), 1.5);
    expect(seg.voiceLevel()!).toBeLessThan(real - 8); // 낮게 다시 맞췄다
    const from = sent.length;
    for (let i = 0; i < 9; i++) push(say, 0);
    expect(sent.slice(from).every((n) => n > 0), `${sent.slice(from)}`).toBe(true);
    expect(seg.voiceLevel()!).toBeGreaterThan(real - 8); // 기준도 원래 크기로 돌아온다
    expect(saved.every((db) => db > real - 8)).toBe(true); // 잘못 낮춘 크기는 저장하지 않는다
  });

  it.each([[0.7, 1.5], [0.7, 4], [1, 7]])('낮게 다시 맞춘 크기를 확인하는 동안 짧게(%s초, %s초 간격) 세 번 외쳐도 다음 평소 말들이 걸러지지 않는다', (sec, gap) => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const scaled = (pcm: Float32Array, db: number) => pcm.map((v) => Math.max(-1, Math.min(1, v * 10 ** (db / 20))));
    const real = talkAt([-14], { hold: true }).voice!;
    const sent: number[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), voiceDb: real + 12, onSegment: () => sent[sent.length - 1]++ });
    const push = (pcm: Float32Array, wait: number) => {
      sent.push(0);
      seg.push(pcm);
      seg.push(new Float32Array(Math.round(wait * SR)));
    };
    seg.push(new Float32Array(SR));
    for (let i = 0; i < 5; i++) push(scaled(talk, -14), 1.5);
    expect(Math.abs(seg.voiceLevel()! - real)).toBeLessThan(3); // 다시 맞췄다 (확인하는 중)
    for (let i = 0; i < 3; i++) push(scaled(talk.slice(0, Math.round(sec * SR)), -2), gap); // "조용!"
    const from = sent.length;
    for (let i = 0; i < 5; i++) push(scaled(talk, -14), 1.5);
    expect(sent.slice(from).every((n) => n > 0), `${sent.slice(from)}`).toBe(true);
  });

  it('마이크 시험에서는 처음 한 문장이 유난히 컸어도 그 뒤 평소 목소리로 다시 맞춰 바로 기억한다', () => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const saved: number[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), calibrating: true, onSegment: () => undefined, onVoiceLevel: (db) => saved.push(db) });
    seg.push(new Float32Array(SR));
    for (const gain of [0, ...repeat(6, -14)]) {
      seg.push(talk.map((v) => v * 10 ** (gain / 20)));
      seg.push(new Float32Array(Math.round(1.5 * SR)));
    }
    expect(saved[saved.length - 1]).toBeLessThan(saved[0] - 10);
    expect(saved[saved.length - 1]).toBeCloseTo(seg.voiceLevel()!, 0);
  });

  it('다시 맞춘 크기는 8번 확인될 때까지 저장하지 않고 Live 로도 보내지 않는다', () => {
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav')).map((v) => v * 10 ** (-14 / 20));
    const real = talkAt(repeat(2, -14), { hold: true }).voice!;
    const saved: number[] = [];
    let streamed = 0;
    const seg = new Segmenter({
      params: FAST_PARAMS,
      detector: loadVad(),
      voiceDb: real + 18,
      onSegment: () => undefined,
      onVoiceLevel: (db) => saved.push(db),
      stream: { audio: () => streamed++, end: () => undefined },
    });
    const say = (n: number) => {
      for (let i = 0; i < n; i++) {
        seg.push(talk);
        seg.push(new Float32Array(Math.round(1.5 * SR)));
      }
    };
    seg.push(new Float32Array(SR));
    say(6); // 다시 맞췄지만 아직 확인하는 중
    expect(Math.abs(seg.voiceLevel()! - real)).toBeLessThan(3);
    expect(saved).toEqual([]);
    expect(streamed).toBe(0);
    say(12);
    expect(saved.length).toBeGreaterThan(0);
    expect(Math.abs(saved[saved.length - 1] - real)).toBeLessThan(3);
    expect(streamed).toBeGreaterThan(0);
  });

  it('선형예측 잔차 첨도: 성대 떨림처럼 뾰족한 소리는 크고, 고른 잡음은 3 가까이', () => {
    const pulses = new Float32Array(FRAME);
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < FRAME; i++) {
      const x = i % 100 === 0 ? 1 : 0; // 160Hz 펄스를 공명(약 700Hz)에 통과
      const y = x + 1.8 * Math.cos((2 * Math.PI * 700) / SR) * 0.97 * y1 - 0.97 * 0.97 * y2;
      y2 = y1;
      y1 = y;
      pulses[i] = y;
    }
    expect(residualKurtosis(pulses)).toBeGreaterThan(6);
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const noise = Float32Array.from({ length: FRAME }, () => {
      let g = 0;
      for (let k = 0; k < 12; k++) g += rand();
      return (g - 6) * 0.1;
    });
    expect(residualKurtosis(noise)).toBeLessThan(3.45);
    expect(residualKurtosis(new Float32Array(FRAME))).toBe(3);
  });

  it('수업 중 처음 익힐 때: 멀리서 울려 들린 듯한 말로는 익히지 않는다 (마이크 시험에서는 익힌다)', () => {
    // 말과 말 사이가 조용하지 않고(크기 폭 약 21dB) 성대 떨림이 묻힌(고른 잡음 같은) 말소리
    let seed = 11;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const frames: Float32Array[] = [];
    const probs: number[] = [];
    const add = (db: number, p: number) => {
      const amp = 10 ** (db / 20) / 0.29;
      frames.push(Float32Array.from({ length: FRAME }, () => (rand() * 2 - 1) * amp));
      probs.push(p);
    };
    for (let i = 0; i < 40; i++) add(-38, 0.02);
    for (let b = 0; b < 12; b++) {
      for (let i = 0; i < 4; i++) add(-17, 0.95);
      for (let i = 0; i < 4; i++) add(-38, 0.95);
    }
    for (let i = 0; i < 40; i++) add(-38, 0.02);
    const signal = concatWithGap(frames, 0);
    const learnWith = (calibrating: boolean) => {
      const seg = new Segmenter({ params: FAST_PARAMS, detector: scripted(probs), onSegment: () => undefined, calibrating });
      for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
      seg.flush();
      return seg.voiceLevel();
    };
    expect(learnWith(false)).toBeNull();
    expect(learnWith(true)).not.toBeNull();
  });

  it('수업 중 처음 익힐 때: 조용한 방이어도 성대 떨림이 묻힌 말소리(멀리서 혼자 떠드는 소리)로는 익히지 않는다', () => {
    // 말과 말 사이가 아주 조용해 크기 폭은 크지만(약 40dB), 소리는 울림처럼 고르게 퍼진 말소리
    let seed = 5;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const frames: Float32Array[] = [];
    const probs: number[] = [];
    const add = (db: number, p: number) => {
      const amp = 10 ** (db / 20) / 0.29;
      frames.push(Float32Array.from({ length: FRAME }, () => (rand() * 2 - 1) * amp));
      probs.push(p);
    };
    for (let i = 0; i < 40; i++) add(-62, 0.02);
    for (let b = 0; b < 12; b++) {
      for (let i = 0; i < 4; i++) add(-22, 0.95);
      for (let i = 0; i < 3; i++) add(-62, 0.95);
    }
    for (let i = 0; i < 40; i++) add(-62, 0.02);
    const signal = concatWithGap(frames, 0);
    const seg = new Segmenter({ params: FAST_PARAMS, detector: scripted(probs), onSegment: () => undefined, holdUntilVoice: true });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(seg.voiceLevel()).toBeNull();
    expect(seg.isHolding()).toBe(true);
  });

  it('수업 중 처음 익힐 때: 모둠 활동 소리가 커도 마이크 가까이에서 또렷하게 말하면 바로 익힌다', () => {
    // 실제 말소리(가까이) 뒤에 여럿이 계속 떠드는 소리(크게 말한 곳보다 15dB 작게)가 깔려 말과 말 사이가 조용하지 않다
    const talk = readWav(path.join(root, 'test/fixtures/speech-ko.wav'));
    const speechDbs: number[] = [];
    for (let i = 0; i + FRAME <= talk.length; i += FRAME) speechDbs.push(frameDb(talk.subarray(i, i + FRAME)));
    const loud = [...speechDbs].sort((a, b) => a - b)[Math.floor(speechDbs.length * 0.9)];
    const signal = concatWithGap([new Float32Array(3 * SR), talk, new Float32Array(SR)], 0);
    // 여럿이 떠드는 소리: 같은 말소리 4개를 서로 어긋나게 겹친 것
    const babble = new Float32Array(signal.length);
    for (const offset of [0.3, 0.9, 1.4, 2.1]) {
      const shift = Math.round(offset * SR);
      for (let i = 0; i < babble.length; i++) babble[i] += talk[(i + shift) % talk.length];
    }
    let energy = 0;
    for (const v of babble) energy += v * v;
    const gain = 10 ** ((loud - 15) / 20) / Math.sqrt(energy / babble.length);
    for (let i = 0; i < signal.length; i++) signal[i] += babble[i] * gain;
    const got: SegmentInfo[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: loadVad(), onSegment: (_pcm, info) => got.push(info), holdUntilVoice: true });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(seg.voiceLevel()).not.toBeNull();
    expect(seg.isHolding()).toBe(false);
    // 목소리를 익힌 그 말은 '확실하지 않음'으로 보낸다
    expect(got.length).toBeGreaterThanOrEqual(1);
    expect(got[0].doubtful).toBe(true);
  });

  it('처음 쓰는 마이크: 목소리를 익힐 때까지 보내지 않다가, 익히는 순간 바로 앞에 같은 크기로 한 말도 함께 보낸다', () => {
    // 짧은 말(0.5초: 목소리를 배우기엔 짧음) → 한 문장(배움) → 한 문장
    const pieces = [quiet(1), speech(0.5), quiet(1), speech(3), quiet(1), speech(3), quiet(1)];
    const plain = run(pieces, { params: FAST_PARAMS });
    expect(plain.segments.map((s) => s.info.doubtful)).toEqual([true, true, false]);
    const held = run(pieces, { params: FAST_PARAMS, hold: true });
    // 짧은 말은 목소리를 익히는 순간 늦게(말이 끝난 지 몇 초 뒤) 보내고, 목소리를 익힌 문장도 '확실하지 않음'으로, 그다음은 평소처럼
    expect(held.segments.map((s) => s.info.doubtful)).toEqual([true, true, false]);
    expect(held.segments[0].sec).toBeLessThan(1.2);
    expect(held.segments[0].info.endedAgoMs).toBeGreaterThan(3000);
    expect(held.segments[1].sec).toBeGreaterThan(2.5);
    expect(held.seg.isHolding()).toBe(false);
    expect(held.voice).not.toBeNull();
  });

  it('처음 쓰는 마이크: 익히기 전에 한참 작게 들린 말·오래전 말은 익힌 뒤에도 보내지 않는다', () => {
    // 멀리서 들린 말(교사 목소리보다 20dB 작음)
    const far = run([quiet(1), speech(0.6, -40), quiet(1), speech(3), quiet(1)], { params: FAST_PARAMS, hold: true });
    expect(far.segments.map((s) => s.info.doubtful)).toEqual([true]);
    expect(far.segments[0].sec).toBeGreaterThan(2.5);
    // 10초보다 전에 한 말
    const old = run([quiet(1), speech(0.5), quiet(11), speech(3), quiet(1)], { params: FAST_PARAMS, hold: true });
    expect(old.segments).toHaveLength(1);
    expect(old.segments[0].sec).toBeGreaterThan(2.5);
  });

  it('처음 쓰는 마이크: 목소리를 익히기 전에 들린 짧은 말소리는 보내지 않는다', () => {
    // 선생님이 아직 말하지 않았을 때 멀리서 들린 짧은 말 (목소리를 익히기엔 짧음)
    const far = speech(0.5, -40);
    const pieces = [quiet(1), far, quiet(1), far, quiet(1), far, quiet(1)];
    expect(run(pieces, { params: FAST_PARAMS }).segments.length).toBeGreaterThan(0);
    const held = run(pieces, { params: FAST_PARAMS, hold: true });
    expect(held.segments).toHaveLength(0);
    expect(held.seg.isHolding()).toBe(true);
  });

  it('목소리를 이미 알거나 바로 시작을 누르면 기다리지 않는다', () => {
    const known = run([quiet(1), speech(0.5), quiet(1)], { params: FAST_PARAMS, voiceDb: -20, hold: true });
    expect(known.seg.isHolding()).toBe(false);
    expect(known.segments).toHaveLength(1);
    const { signal, probs } = build([quiet(1), speech(0.5), quiet(1)]);
    const got: SegmentInfo[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: scripted(probs), onSegment: (_pcm, info) => got.push(info), holdUntilVoice: true });
    expect(seg.isHolding()).toBe(true);
    seg.releaseHold();
    expect(seg.isHolding()).toBe(false);
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(got.map((i) => i.doubtful)).toEqual([true]);
  });

  it('바로 시작을 누르면 기다리는 동안 들린 가장 최근 말 하나를 보낸다 (확실하지 않음)', () => {
    const { signal, probs } = build([quiet(1), speech(0.5, -40), quiet(1), speech(0.5, -40), quiet(1)]);
    const got: SegmentInfo[] = [];
    const seg = new Segmenter({ params: FAST_PARAMS, detector: scripted(probs), onSegment: (_pcm, info) => got.push(info), holdUntilVoice: true });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    expect(got).toHaveLength(0);
    seg.releaseHold();
    expect(got).toHaveLength(1);
    expect(got[0].doubtful).toBe(true);
    expect(got[0].endedAgoMs).toBeGreaterThan(500);
    seg.releaseHold(); // 두 번 눌러도 다시 보내지 않는다
    expect(got).toHaveLength(1);
  });

  it('Live 모드: 목소리를 익히는 동안 시작한 말은 흘려 보내지 않는다', () => {
    const { signal, probs } = build([quiet(1), speech(3), quiet(1), speech(3), quiet(1)]);
    const segments: SegmentInfo[] = [];
    const streamed = new Set<number>();
    const ends: number[] = [];
    const seg = new Segmenter({
      params: FAST_PARAMS,
      detector: scripted(probs),
      onSegment: (_pcm, info) => segments.push(info),
      stream: { audio: (utterance) => streamed.add(utterance), end: (utterance) => ends.push(utterance) },
      holdUntilVoice: true,
    });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(segments).toHaveLength(2);
    // 첫 문장(목소리를 익힌 문장)은 구간으로만 보내고, 둘째 문장부터 흘려 보낸다
    expect([...streamed]).toEqual([segments[1].utterance]);
    expect(ends).toEqual([segments[1].utterance]);
  });

  it('교사가 말을 멈추면 뒤에서 떠드는 소리가 이어져도 바로 끊는다', () => {
    const chatter: Piece = { sec: 4, db: -42, p: 0.7, wobble: 3 };
    const { segments } = run([quiet(1), speech(2.5), chatter, quiet(1)], { params: FAST_PARAMS });
    expect(segments).toHaveLength(1);
    expect(segments[0].sec).toBeLessThan(2.5 + 0.32 + 0.6);
    expect(segments[0].info.endedAgoMs).toBeLessThan(FAST_PARAMS.pauseMs + 64);
  });

  it('쉬지 않고 길게 말하면 최대 길이 안에서 자른다', () => {
    const { segments } = run([quiet(1), { sec: 30, db: -20, p: 0.95, wobble: 7 }, quiet(2)]);
    expect(segments.length).toBeGreaterThanOrEqual(3);
    for (const s of segments) expect(s.sec).toBeLessThanOrEqual(NORMAL_PARAMS.maxSegmentSec + 0.5);
    // 말하는 중에 자른 구간은 기다린 시간이 없고, 같은 말 덩이다
    expect(segments.slice(0, -1).every((s) => s.info.endedAgoMs === 0)).toBe(true);
    expect(new Set(segments.map((s) => s.info.utterance)).size).toBe(1);
  });

  it('길어서 자른 뒤 남은 짧은 문장 끝도 보낸다 (뜻을 가르는 말이 맨 끝에 온다)', () => {
    const breath: Piece = { sec: 0.13, db: -45, p: 0.2, wobble: 1 };
    const end: Piece = { sec: 0.26, db: -20, p: 0.95, wobble: 10 };
    const { segments } = run([quiet(1), speech(5), breath, end, quiet(2)], { params: FAST_PARAMS, voiceDb: -12 });
    expect(segments).toHaveLength(2);
    // 따로 들린 그만큼 짧은 소리는 여전히 버린다
    expect(run([quiet(1), end, quiet(2)], { params: FAST_PARAMS, voiceDb: -12 }).segments).toHaveLength(0);
  });

  it('빠르게: 최대 길이에 가까우면 짧은 숨 쉼(약 0.1초)에서 자른다', () => {
    const breath: Piece = { sec: 0.13, db: -45, p: 0.2, wobble: 1 };
    const { segments } = run([quiet(1), speech(5), breath, speech(3), quiet(1)], { params: FAST_PARAMS });
    expect(segments[0].sec).toBeGreaterThan(5);
    expect(segments[0].sec).toBeLessThan(FAST_PARAMS.maxSegmentSec);
    expect(segments.every((s) => s.sec <= FAST_PARAMS.maxSegmentSec + 0.4)).toBe(true);
  });

  it('절약 모드에서는 더 길게 묶어 요청 수를 줄인다', () => {
    const parts: Piece[] = [quiet(1)];
    for (let i = 0; i < 10; i++) parts.push(speech(3), quiet(0.8));
    parts.push(quiet(3));
    expect(run(parts, { params: SAVING_PARAMS }).segments.length).toBeLessThan(run(parts).segments.length);
  });

  it('한도가 빠듯하면 한 단계만 느리게, 다 쓰면 절약으로', () => {
    expect(paramsFor('fast', 'normal')).toBe(FAST_PARAMS);
    expect(paramsFor('fast', 'saving')).toBe(NORMAL_PARAMS);
    expect(paramsFor('balanced', 'saving')).toBe(SAVING_PARAMS);
    expect(paramsFor('fast', 'exhausted')).toBe(SAVING_PARAMS);
  });

  it('Live 모드: 말하는 동안 소리를 0.1초씩 흘려 보내고, 쉼에서 끝을 알린다 (구간과 같은 번호)', () => {
    const { signal, probs } = build([quiet(1), speech(4), quiet(1), speech(3.5), quiet(2)]);
    const segments: SegmentInfo[] = [];
    const audio: { utterance: number; len: number }[] = [];
    const ends: number[] = [];
    const seg = new Segmenter({
      params: NORMAL_PARAMS,
      detector: scripted(probs),
      onSegment: (_pcm, info) => segments.push(info),
      stream: {
        audio: (utterance, pcm) => audio.push({ utterance, len: pcm.length }),
        end: (utterance, kept) => {
          ends.push(utterance);
          expect(kept).toBe(true);
        },
      },
      voiceDb: -11,
    });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(segments).toHaveLength(2);
    expect(ends).toEqual(segments.map((x) => x.utterance));
    for (const u of ends) {
      const sent = audio.filter((a) => a.utterance === u);
      expect(sent.reduce((n, a) => n + a.len, 0) / SR).toBeGreaterThan(3.4);
      expect(sent.slice(0, -1).every((a) => a.len >= 1536)).toBe(true);
    }
  });

  it('Live 모드: 길어서 강제로 자른 곳은 말 끝이 아니다 (끝은 한 번만 알린다)', () => {
    const { signal, probs } = build([quiet(1), speech(14), quiet(2)]);
    const events: string[] = [];
    const seg = new Segmenter({
      params: FAST_PARAMS,
      detector: scripted(probs),
      onSegment: (_pcm, info) => events.push(`seg${info.utterance}`),
      stream: { audio: () => undefined, end: (utterance) => events.push(`end${utterance}`) },
      // 작은 목소리도 받는 감도: 이 소리의 작은 음절(-30dB)도 말소리로 받아 숨 쉼으로 보지 않게
      voiceDb: -11,
      sensitivity: 'high',
    });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(events.filter((e) => e.startsWith('seg')).length).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.startsWith('end'))).toHaveLength(1);
    expect(events.at(-1)?.startsWith('end')).toBe(true);
  });

  it('Live 모드: 목소리를 모르거나 교사 목소리보다 한참 작게 시작한 말은 흘려 보내지 않는다 (구간으로만 보내 모델이 확인)', () => {
    const streamedWith = (voiceDb: number | null, pieces: Piece[]) => {
      const { signal, probs } = build(pieces);
      const streamed = new Set<number>();
      const segments: SegmentInfo[] = [];
      const seg = new Segmenter({
        params: FAST_PARAMS,
        detector: scripted(probs),
        onSegment: (_pcm, info) => segments.push(info),
        stream: { audio: (utterance) => streamed.add(utterance), end: () => undefined },
        voiceDb,
        sensitivity: 'high',
      });
      for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
      seg.flush();
      return { streamed: streamed.size, segments };
    };
    // 목소리를 알고 그 크기로 말함 → 흘려 보냄
    expect(streamedWith(-11, [quiet(1), speech(3), quiet(1)]).streamed).toBe(1);
    // 목소리를 모름 → 구간으로만
    const unknown = streamedWith(null, [quiet(1), speech(3), quiet(1)]);
    expect(unknown.streamed).toBe(0);
    expect(unknown.segments).toHaveLength(1);
    // 교사 목소리보다 약 13dB 작은 말 → 구간으로만 ('확실하지 않음')
    const far = streamedWith(-11, [quiet(1), speech(3, -33), quiet(1)]);
    expect(far.streamed).toBe(0);
    expect(far.segments.map((x) => x.doubtful)).toEqual([true]);
  });

  it('Live 모드: 흘려 보낸 말을 버리면(너무 짧은 소리 등) 끝을 알릴 때 버렸다고 알린다', () => {
    const { signal, probs } = build([quiet(1), speech(0.2), quiet(2.5), speech(3), quiet(1)]);
    const ends: { utterance: number; kept: boolean }[] = [];
    const segments: SegmentInfo[] = [];
    const seg = new Segmenter({
      params: NORMAL_PARAMS,
      detector: scripted(probs),
      onSegment: (_pcm, info) => segments.push(info),
      stream: { audio: () => undefined, end: (utterance, kept) => ends.push({ utterance, kept }) },
      voiceDb: -11,
    });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(segments).toHaveLength(1);
    expect(ends.map((e) => e.kept)).toEqual([false, true]);
    expect(ends[1].utterance).toBe(segments[0].utterance);
  });

  it('말 시작·말하는 중·문턱을 알린다 (화면의 소리 막대)', () => {
    const { signal, probs } = build([quiet(1), speech(1.5), quiet(1)]);
    let onsets = 0;
    const speaking: boolean[] = [];
    const gates: number[] = [];
    const seg = new Segmenter({
      params: FAST_PARAMS,
      detector: scripted(probs),
      onSegment: () => undefined,
      onOnset: () => onsets++,
      onLevel: (_db, s, gate) => {
        speaking.push(s);
        gates.push(gate);
      },
    });
    seg.push(signal);
    seg.flush();
    expect(onsets).toBe(1);
    expect(speaking.filter(Boolean).length).toBeGreaterThan(30);
    expect(Math.min(...gates)).toBeGreaterThanOrEqual(-58);
  });

  it('말소리 판별 모델이 없을 때의 단순 판별기: 목소리처럼 떨리는 소리와 잡음을 구분한다', () => {
    const det = new PeriodicityDetector();
    const voiced = new Float32Array(FRAME).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 180 * i) / SR));
    expect(det.process(voiced)).toBeGreaterThan(0.8);
    det.reset();
    let x = 3;
    const hiss = new Float32Array(FRAME).map(() => {
      x = (x * 1103515245 + 12345) % 2147483648;
      return ((x / 2147483648) * 2 - 1) * 0.1;
    });
    expect(det.process(hiss)).toBeLessThan(0.3);
  });
});

describe('보내기 전 소리 크기 맞추기', () => {
  it('작게 들어온 소리를 키우되 8배까지만, 큰 소리는 줄이지 않는다', () => {
    const small = new Float32Array([0.01, -0.02, 0.005]);
    expect(Math.max(...normalize(small).map(Math.abs))).toBeCloseTo(0.16, 5);
    const mid = new Float32Array([0.2, -0.35]);
    expect(Math.max(...normalize(mid).map(Math.abs))).toBeCloseTo(0.7, 5);
    const loud = new Float32Array([0.9, -0.5]);
    expect(normalize(loud)).toBe(loud);
  });
});

describe('wav', () => {
  it('16-bit PCM WAV 헤더를 쓴다', () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 0.5]));
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(8);
    expect(view.getInt16(46, true)).toBe(32767);
    expect(view.getInt16(48, true)).toBe(-32768);
  });

  it('구간 사이에 무음을 넣어 합친다', () => {
    const merged = concatWithGap([new Float32Array(100).fill(0.5), new Float32Array(50).fill(0.5)], 0.01);
    expect(merged.length).toBe(100 + 160 + 50);
    expect(merged[150]).toBe(0);
  });

  it('frameDb 는 무음을 매우 작은 값으로 본다', () => {
    expect(frameDb(new Float32Array(320))).toBe(-120);
    expect(frameDb(new Float32Array(320).fill(1))).toBeCloseTo(0);
  });
});
