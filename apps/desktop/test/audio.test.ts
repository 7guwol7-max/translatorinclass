import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
    expect(shout.voice).toBeCloseTo(-19, 1); // 한 번에 6dB 까지만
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

  it('처음 쓰는 마이크: 선생님 목소리를 익힐 때까지 보내지 않고, 익힌 구간부터 보낸다', () => {
    // 짧은 말(0.5초: 목소리를 배우기엔 짧음) → 한 문장(배움) → 한 문장
    const pieces = [quiet(1), speech(0.5), quiet(1), speech(3), quiet(1), speech(3), quiet(1)];
    const plain = run(pieces, { params: FAST_PARAMS });
    expect(plain.segments.map((s) => s.info.doubtful)).toEqual([true, true, false]);
    const held = run(pieces, { params: FAST_PARAMS, hold: true });
    // 짧은 말은 보내지 않고, 목소리를 익힌 문장은 '확실하지 않음'으로, 그다음은 평소처럼
    expect(held.segments.map((s) => s.info.doubtful)).toEqual([true, false]);
    expect(held.segments[0].sec).toBeGreaterThan(2.5);
    expect(held.seg.isHolding()).toBe(false);
    expect(held.voice).not.toBeNull();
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
      stream: { audio: (utterance, pcm) => audio.push({ utterance, len: pcm.length }), end: (utterance) => ends.push(utterance) },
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
    });
    for (let i = 0; i < signal.length; i += 777) seg.push(signal.subarray(i, i + 777));
    seg.flush();
    expect(events.filter((e) => e.startsWith('seg')).length).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.startsWith('end'))).toHaveLength(1);
    expect(events.at(-1)?.startsWith('end')).toBe(true);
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
