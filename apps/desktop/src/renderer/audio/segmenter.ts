import type { LatencyMode, MicSensitivity, QuotaPressure, SegmentInfo } from '../../shared/types';
import { VAD_WINDOW } from './vad';

// 말소리 구간 묶기 (16kHz mono, 0.032초 단위).
// 두 가지를 함께 봐야 '말 시작'으로 본다:
//  1) 말소리 판별기(Silero VAD)가 사람 말소리라고 본다 → 선풍기·의자·책상·기침·박수 같은 소리는 보내지 않는다.
//  2) 소리 크기가 문턱을 넘는다 → 문턱은 이 마이크에서 들린 교사 목소리 크기를 배워 스스로 정한다.
//     멀리서 학생들끼리 작게 하는 말은 교사 목소리보다 한참 작아서 보내지 않는다.
// 말이 끝난 쉼에서 자르되, 너무 짧으면 다음 말과 합치고 너무 길면 숨 쉬는 곳에서 자른다.

export interface SegmenterParams {
  /** 말한 길이가 이 이상이면 쉼(pauseMs)에서 바로 보낸다 */
  minSegmentSec: number;
  /** 이 길이에 닿으면 말하는 중이라도 자른다 */
  maxSegmentSec: number;
  /** 문장 끝으로 볼 쉼 길이 */
  pauseMs: number;
  /** 짧은 말이라도 이만큼 조용하면 보낸다 */
  flushSilenceMs: number;
  /** 말소리로 판별된 길이가 이보다 짧으면 버린다 (기침·한 음절 소리) */
  minSpeechSec: number;
  /** 말 시작 전 포함할 앞부분 */
  preRollMs: number;
}

/** 빠르게: 짧은 쉼(0.3초)에서 바로 보내고, 쉬지 않고 말해도 6초 안에는 보낸다 (요청 수는 늘어남) */
export const FAST_PARAMS: SegmenterParams = {
  minSegmentSec: 0.8,
  maxSegmentSec: 6,
  pauseMs: 300,
  flushSilenceMs: 450,
  minSpeechSec: 0.35,
  preRollMs: 320,
};

export const NORMAL_PARAMS: SegmenterParams = {
  minSegmentSec: 2,
  maxSegmentSec: 9,
  pauseMs: 450,
  flushSilenceMs: 900,
  minSpeechSec: 0.45,
  preRollMs: 320,
};

export const SAVING_PARAMS: SegmenterParams = {
  minSegmentSec: 6,
  maxSegmentSec: 16,
  pauseMs: 600,
  flushSilenceMs: 1500,
  minSpeechSec: 0.5,
  preRollMs: 320,
};

const MODE_ORDER: LatencyMode[] = ['fast', 'balanced', 'saving'];
const MODE_PARAMS: Record<LatencyMode, SegmenterParams> = { fast: FAST_PARAMS, balanced: NORMAL_PARAMS, saving: SAVING_PARAMS };

/** 속도 설정과 무료 한도 상황으로 구간 길이를 정한다 (한도가 빠듯하면 한 단계 아껴서, 다 쓰면 절약) */
export function paramsFor(mode: LatencyMode, pressure: QuotaPressure): SegmenterParams {
  const step = pressure === 'normal' ? 0 : pressure === 'saving' ? 1 : MODE_ORDER.length;
  const index = Math.min(MODE_ORDER.length - 1, MODE_ORDER.indexOf(mode) + step);
  return MODE_PARAMS[MODE_ORDER[Math.max(0, index)]];
}

/** 말소리 판별기: 512 샘플(0.032초)마다 말소리일 확률 0~1 */
export interface SpeechDetector {
  process(window: Float32Array): number;
  reset(): void;
}

/** Live 모드: 말하는 동안의 소리를 흘려 보낸다. 같은 말의 구간(onSegment)과 같은 번호를 쓴다 */
export interface SegmenterStream {
  /** 약 0.1초씩 (말 시작 직전 소리 포함) */
  audio(utterance: number, pcm: Float32Array): void;
  /** 쉼에서 말 한 덩이가 끝남 (길어서 강제로 자른 곳은 끝이 아니다) */
  end(utterance: number): void;
}

export type { SegmentInfo };

export interface SegmenterOptions {
  params: SegmenterParams;
  detector: SpeechDetector;
  onSegment(pcm: Float32Array, info: SegmentInfo): void;
  /** 0.032초마다: 소리 크기(dB), 말소리로 받는 중인지, 지금 문턱(dB) */
  onLevel?(db: number, speaking: boolean, gateDb: number): void;
  stream?: SegmenterStream;
  /** 말이 시작됨 */
  onOnset?(): void;
  sensitivity?: MicSensitivity;
  /** 지난번에 배운 이 마이크의 교사 목소리 크기 (dB) */
  voiceDb?: number | null;
  /** 배운 목소리 크기가 바뀜 */
  onVoiceLevel?(db: number): void;
  /**
   * 교사 목소리 크기를 아직 모르면 배울 때까지 구간을 보내지 않는다 (처음 쓰는 마이크).
   * 목소리를 모를 때는 멀리서 떠드는 소리와 교사 말을 소리만으로 확실히 가를 수 없어, 교사가 한 문장 말해 목소리를 익힐 때까지 기다린다.
   * 목소리를 익힌 그 구간은 '확실하지 않음'으로 보내고, 그다음부터는 평소처럼 보낸다.
   */
  holdUntilVoice?: boolean;
  /**
   * 마이크 시험처럼 교사가 직접 말하는 중: 처음 들린 또렷한 말로 바로 목소리를 익힌다.
   * 수업 중에는 처음 익힐 때 '마이크 가까이에서 한 사람이 말한 소리'인지 더 엄하게 본다 (멀리서 떠드는 소리를 교사 목소리로 익히지 않게).
   */
  calibrating?: boolean;
}

const SAMPLE_RATE = 16000;
const FRAME = VAD_WINDOW; // 512 = 0.032초
const FRAME_MS = (FRAME / SAMPLE_RATE) * 1000;
/** 말 시작: 확률이 이 이상이고 문턱을 넘는 칸이 ONSET_HITS 번 (사이에 아닌 칸은 1번까지) */
const ONSET_P = 0.5;
const ONSET_HITS = 3;
const ONSET_MAX_MISSES = 1;
/** 말하는 중: 확률이 이 아래로 내려가면 쉼으로 센다 (Silero 권장값) */
const CONTINUE_P = 0.35;
/** 말하는 중: 이 구간에서 가장 크게 말한 소리보다 이만큼 작은 소리는 쉼으로 센다 (말이 끝난 뒤 뒤에서 떠드는 소리로 늘어지지 않게) */
const CONTINUE_BELOW_PEAK_DB = 18;
/** 배경 소음 크기는 말소리가 아닌 게 분명한 칸으로만 잰다 */
const NOISE_P = 0.15;
/** 문턱은 배경 소음보다 이만큼은 크다 */
const NOISE_MARGIN_DB = 10;
/** 아무리 조용한 방이어도 이보다 작은 소리는 말 시작으로 보지 않는다 */
const ABS_MIN_GATE_DB = -58;
/** 문턱이 이보다 높아지지는 않는다 */
const MAX_GATE_DB = -15;
/** 감도: 배운 교사 목소리 크기보다 이만큼(dB) 작은 소리까지 받는다 */
export const VOICE_RANGE_DB: Record<MicSensitivity, number> = { low: 10, normal: 15, high: 22 };
/** 목소리 크기는 한 사람이 또렷하게 말한 구간(말소리 0.6초 이상, 크기 폭 18dB 이상)으로만 배운다 */
const LEARN_MIN_SPEECH_SEC = 0.6;
const LEARN_MIN_RANGE_DB = 18;
/** 더 큰 목소리는 빨리 따라가고(교사), 작은 목소리 쪽으로는 천천히 내려간다 */
const VOICE_RISE = 0.5;
const VOICE_FALL = 0.1;
/** 한 번에 이만큼(dB)까지만 올린다 (갑자기 크게 소리친 한 번에 기준이 확 올라가지 않게) */
const VOICE_MAX_STEP_DB = 6;
/**
 * 수업 중 처음 익힐 때(목소리를 모를 때): 크기 폭이 이 이상이거나(말과 말 사이가 조용할 만큼 가까이에서 말함),
 * 말소리의 선형예측 잔차 첨도가 이 이상이어야(성대 떨림이 울림·여러 목소리에 묻히지 않고 또렷함) 교사 목소리로 익힌다.
 * 멀리서 떠드는 소리는 울림과 여러 목소리가 섞여 둘 다 낮다.
 */
const FIRST_VOICE_MIN_RANGE_DB = 24;
const FIRST_VOICE_MIN_KURTOSIS = 3.45;
/** 주변 소리: 최근 3초 소리 크기의 하위 20% — 모둠 활동처럼 계속 떠드는 소리도 여기에 잡힌다 */
const AMBIENT_FRAMES = 94;
const AMBIENT_PERCENTILE = 0.2;
/** 문턱은 주변 소리보다 이만큼은 크다 (교사 목소리가 주변 소리를 뚫고 들릴 때만 말로 본다) */
const AMBIENT_MARGIN_DB = 6;
/** 처음 약 1초는 배경 소음 크기를 빨리 맞춘다 */
const WARMUP_FRAMES = 31;
const TAIL_KEEP_FRAMES = 6; // 끝부분 쉼은 약 0.2초만 남긴다
/** 최대 길이에 가까워지면(이만큼 남으면) 짧은 숨 쉼(약 0.1초)에서도 자른다 */
const SOFT_CUT_WINDOW_SEC = 1.5;
const SOFT_CUT_FRAMES = 3;
/** 쉼 없이 최대 길이에 닿으면 마지막 약 0.5초 중 가장 조용한 곳에서 자른다 */
const HARD_CUT_SEARCH_FRAMES = 15;
/** 흘려 보낼 때 묶는 칸 수 (약 0.1초) */
const STREAM_FRAMES = 3;
const STEADY_NOISE_STD_DB = 2.5;
/**
 * 여러 명이 한꺼번에 떠드는 소리는 쉬는 틈이 없어 크기가 고르다 (한 사람 말은 음절·쉼마다 크게 오르내림).
 * 구간 안 소리 크기의 폭(상위 10%와 하위 10% 차이)이 이보다 좁고 교사 목소리보다 작으면 떠드는 소리로 본다.
 */
const BABBLE_RANGE_DB = 12;
const BABBLE_BELOW_VOICE_DB = 6;
/**
 * 배운 교사 목소리보다 이만큼(dB) 넘게 작은 구간, 또는 목소리를 아직 모를 때의 구간은 '확실하지 않음'으로 표시한다.
 * 이런 구간은 보내되, 모델이 '가까이서 또렷하게 말한 사람이 없다'고 하면 자막으로 내지 않는다 (멀리서 떠드는 소리를 받아 지어낸 글).
 */
const DOUBT_BELOW_VOICE_DB = 8;
/** 말 한 덩이 번호 (마이크가 여러 개여도 겹치지 않게 모듈 전체에서 센다) */
let nextUtterance = 1;

export function frameDb(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / Math.max(1, frame.length));
  return rms > 0 ? 20 * Math.log10(rms) : -120;
}

interface Frame {
  samples: Float32Array;
  db: number;
  /** 말소리일 확률 */
  p: number;
}

export class Segmenter {
  private params: SegmenterParams;
  private sensitivity: MicSensitivity;
  private pending = new Float32Array(0);
  private noiseDb = -70;
  private framesSeen = 0;
  private voiceDb: number | null = null;
  /** 최근 소리 크기들 (주변 소리 크기를 재는 데 씀) */
  private recentDbs: number[] = [];
  private preRoll: Frame[] = [];
  private onset: Frame[] = [];
  private onsetHits = 0;
  private onsetMisses = 0;
  private active = false;
  private frames: Frame[] = [];
  /** 이번 구간을 시작할 때의 문턱 */
  private segGate = 0;
  /** 이번 구간에서 가장 크게 말한 소리 (약 0.1초 평균, dB) */
  private segPeak = -120;
  private trailingSilence = 0;
  /** 말소리 확률이 0.5 아래인 칸이 이어진 수 (최대 길이 가까이에서 숨 쉼을 찾는 데 씀) */
  private softQuiet = 0;
  private utterance = 0;
  private streamBuf: Frame[] = [];
  /** 목소리를 익힐 때까지 구간을 보내지 않는 중 */
  private holding: boolean;
  /** 이번 말 덩이를 Live 로 흘려 보내는 중 (기다리는 동안 시작한 말은 흘려 보내지 않는다) */
  private streaming = false;

  constructor(private readonly opts: SegmenterOptions) {
    this.params = opts.params;
    this.sensitivity = opts.sensitivity ?? 'normal';
    const stored = opts.voiceDb;
    if (typeof stored === 'number' && Number.isFinite(stored)) this.voiceDb = Math.max(-80, Math.min(0, stored));
    this.holding = opts.holdUntilVoice === true && this.voiceDb === null;
  }

  /** 목소리를 익힐 때까지 구간을 보내지 않는 중인지 */
  isHolding(): boolean {
    return this.holding;
  }

  /** 목소리를 익히지 않고 바로 보내기 시작한다 (그동안의 구간은 '확실하지 않음'으로 보낸다) */
  releaseHold(): void {
    this.holding = false;
  }

  setParams(params: SegmenterParams): void {
    this.params = params;
  }

  setSensitivity(sensitivity: MicSensitivity): void {
    this.sensitivity = sensitivity;
  }

  /** 지금 배운 교사 목소리 크기 (dB, 모르면 null) */
  voiceLevel(): number | null {
    return this.voiceDb;
  }

  /** 지금 말 시작으로 보는 소리 크기 (dB) */
  gateDb(): number {
    let gate = Math.max(this.noiseDb + NOISE_MARGIN_DB, ABS_MIN_GATE_DB, this.ambientDb() + AMBIENT_MARGIN_DB);
    if (this.voiceDb !== null) gate = Math.max(gate, this.voiceDb - VOICE_RANGE_DB[this.sensitivity]);
    return Math.min(gate, MAX_GATE_DB);
  }

  private ambientDb(): number {
    return this.recentDbs.length < 10 ? -120 : percentile(this.recentDbs, AMBIENT_PERCENTILE);
  }

  /** 16kHz 샘플을 아무 길이로나 넣는다 */
  push(samples: Float32Array): void {
    const buf = new Float32Array(this.pending.length + samples.length);
    buf.set(this.pending, 0);
    buf.set(samples, this.pending.length);
    let offset = 0;
    while (offset + FRAME <= buf.length) {
      this.processFrame(buf.slice(offset, offset + FRAME));
      offset += FRAME;
    }
    this.pending = buf.slice(offset);
  }

  /** 정지할 때: 남은 구간을 내보낸다 */
  flush(): void {
    if (this.active) this.finish(true);
    this.pending = new Float32Array(0);
    this.resetOnset();
  }

  private processFrame(samples: Float32Array): void {
    const db = frameDb(samples);
    const p = this.opts.detector.process(samples);
    const frame: Frame = { samples, db, p };
    this.framesSeen++;
    if (p < NOISE_P) this.updateNoise(db);
    this.recentDbs.push(db);
    if (this.recentDbs.length > AMBIENT_FRAMES) this.recentDbs.shift();

    if (!this.active) {
      const gate = this.gateDb();
      this.opts.onLevel?.(db, false, gate);
      const hit = p >= ONSET_P && db >= gate;
      if (!hit && this.onset.length === 0) {
        this.rememberPreRoll(frame);
        return;
      }
      this.onset.push(frame);
      if (hit) this.onsetHits++;
      else this.onsetMisses++;
      if (this.onsetMisses > ONSET_MAX_MISSES) {
        // 말 시작이 아니었다 (짧은 소리) → 앞부분 버퍼로 돌린다
        for (const f of this.onset) this.rememberPreRoll(f);
        this.resetOnset();
      } else if (this.onsetHits >= ONSET_HITS) {
        this.begin(gate);
      }
      return;
    }

    this.frames.push(frame);
    this.streamPush([frame]);
    this.notePeak();
    // 말하는 중에도 문턱 아래 소리·이 말보다 한참 작은 소리(뒤에서 떠드는 소리)는 쉼으로 센다 → 말이 끝나면 바로 끊긴다
    const audible = db >= Math.max(this.segGate, this.segPeak - CONTINUE_BELOW_PEAK_DB);
    const speech = audible && p >= CONTINUE_P;
    this.trailingSilence = speech ? 0 : this.trailingSilence + 1;
    this.softQuiet = audible && p >= ONSET_P ? 0 : this.softQuiet + 1;
    this.opts.onLevel?.(db, speech, this.segGate);

    const pr = this.params;
    const silenceMs = this.trailingSilence * FRAME_MS;
    const voicedSec = ((this.frames.length - this.trailingSilence) * FRAME_MS) / 1000;
    const totalSec = (this.frames.length * FRAME_MS) / 1000;
    const nearMax = totalSec >= pr.maxSegmentSec - SOFT_CUT_WINDOW_SEC;

    if (silenceMs >= pr.pauseMs && voicedSec >= pr.minSegmentSec) {
      this.finish(false);
    } else if (silenceMs >= pr.flushSilenceMs) {
      this.finish(false);
    } else if (nearMax && this.softQuiet >= SOFT_CUT_FRAMES && voicedSec >= pr.minSegmentSec) {
      // 길어지기 전에 숨 쉬는 곳에서 자른다 (단어 중간에서 강제로 자르는 일을 줄인다)
      this.finish(false);
    } else if (totalSec >= pr.maxSegmentSec) {
      const stillSpeaking = this.trailingSilence === 0;
      // 말하는 중에 잘라야 하면 마지막 0.5초 중 가장 조용한 곳(음절 사이)에서 자르고, 뒷부분은 다음 구간 앞에 붙인다
      const carry = stillSpeaking ? this.takeAfterQuietest() : [];
      const gate = this.segGate;
      this.finish(false, stillSpeaking);
      if (stillSpeaking) {
        this.begin(gate, true); // 말이 계속되면 바로 다음 구간 시작 (같은 말 덩이, 소리는 이미 보냄)
        this.frames.push(...carry);
      }
    }
  }

  /** 최근 3칸(약 0.1초)이 모두 말소리면 그 평균 크기로 이번 구간의 가장 큰 소리를 올린다 */
  private notePeak(): void {
    const n = this.frames.length;
    if (n < 3) return;
    const last = this.frames.slice(n - 3);
    if (last.some((f) => f.p < ONSET_P)) return;
    const avg = 10 * Math.log10(last.reduce((sum, f) => sum + 10 ** (f.db / 10), 0) / 3);
    if (avg > this.segPeak) this.segPeak = avg;
  }

  /** 마지막 HARD_CUT_SEARCH_FRAMES 안에서 가장 조용한 칸 뒤를 떼어 낸다 */
  private takeAfterQuietest(): Frame[] {
    const from = Math.max(1, this.frames.length - HARD_CUT_SEARCH_FRAMES);
    let quietest = this.frames.length - 1;
    for (let i = from; i < this.frames.length; i++) if (this.frames[i].db < this.frames[quietest].db) quietest = i;
    return this.frames.splice(quietest + 1);
  }

  private updateNoise(db: number): void {
    // 조용한 쪽으로는 빠르게 내려가고, 시끄러운 쪽(선풍기·냉난방 소음)으로는 천천히 올라간다
    const warm = this.framesSeen <= WARMUP_FRAMES;
    const rate = db < this.noiseDb ? (warm ? 0.3 : 0.08) : warm ? 0.2 : 0.01;
    this.noiseDb = clampFloor(this.noiseDb + (db - this.noiseDb) * rate);
  }

  private rememberPreRoll(frame: Frame): void {
    this.preRoll.push(frame);
    const max = Math.ceil(this.params.preRollMs / FRAME_MS);
    while (this.preRoll.length > max) this.preRoll.shift();
  }

  private resetOnset(): void {
    this.onset = [];
    this.onsetHits = 0;
    this.onsetMisses = 0;
  }

  /** continued: 길어서 강제로 자른 뒤 이어지는 구간 (같은 말 덩이) */
  private begin(gate: number, continued = false): void {
    if (!continued) {
      this.utterance = nextUtterance++;
      this.streaming = !this.holding;
      this.streamPush([...this.preRoll, ...this.onset]);
      this.opts.onOnset?.();
    }
    this.active = true;
    this.segGate = gate;
    if (!continued) this.segPeak = -120;
    this.frames = continued ? [] : [...this.preRoll, ...this.onset];
    this.trailingSilence = 0;
    this.softQuiet = 0;
    this.preRoll = [];
    this.resetOnset();
  }

  /** continuing: 말이 이어져 바로 다음 구간을 시작한다 (Live 로는 끝을 알리지 않는다) */
  private finish(force: boolean, continuing = false): void {
    const keep = this.frames.length - Math.max(0, this.trailingSilence - TAIL_KEEP_FRAMES);
    const frames = this.frames.slice(0, keep);
    const endedAgoMs = continuing ? 0 : Math.round(this.trailingSilence * FRAME_MS);
    this.active = false;
    this.frames = [];
    this.trailingSilence = 0;
    this.softQuiet = 0;
    const wasHolding = this.holding;
    const segment = this.keepSegment(frames, this.segGate, force);
    // 기다리는 중에는 목소리를 익힌 구간(이 구간으로 기다림이 끝남)만 보낸다
    if (segment && !(wasHolding && this.holding)) this.opts.onSegment(segment.pcm, { utterance: this.utterance, speechSec: segment.speechSec, endedAgoMs, doubtful: segment.doubtful });
    if (!continuing) this.streamEnd();
  }

  /** 버릴 구간이면 null: 말소리가 너무 짧거나, 대부분 문턱보다 작은 말소리(멀리서 들린 말)거나, 여럿이 떠드는 소리거나, 크기가 일정한 소음 */
  private keepSegment(frames: Frame[], gate: number, force: boolean): { pcm: Float32Array; speechSec: number; doubtful: boolean } | null {
    const speechDbs = frames.filter((f) => f.p >= ONSET_P && f.db >= gate).map((f) => f.db);
    const speechSec = (speechDbs.length * FRAME_MS) / 1000;
    if (speechSec < this.params.minSpeechSec && !(force && speechSec >= 0.25)) return null;
    const level = percentile(speechDbs, 0.9);
    if (level < gate) return null;
    const dbs = frames.map((f) => f.db);
    if (stdDev(dbs) < STEADY_NOISE_STD_DB) return null;
    const range = percentile(dbs, 0.9) - percentile(dbs, 0.1);
    if (range < BABBLE_RANGE_DB && (this.voiceDb === null || level < this.voiceDb - BABBLE_BELOW_VOICE_DB)) return null;
    // 배우기 전의 목소리 크기로 판단한다 (이 구간으로 처음 배우는 경우도 확실하지 않음)
    const doubtful = this.voiceDb === null || level < this.voiceDb - DOUBT_BELOW_VOICE_DB;
    // 목소리는 교사 목소리 크기 근처의 또렷한 말로만 배운다: 한참 작은 소리(멀리서 떠드는 소리)로 배우면 기준이 내려가 잡담을 더 받게 된다
    if (speechSec >= LEARN_MIN_SPEECH_SEC && range >= LEARN_MIN_RANGE_DB) {
      const learn = this.voiceDb !== null ? !doubtful : this.opts.calibrating === true || this.looksClose(frames, level, range);
      if (learn) this.learnVoice(level);
    }
    const out = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => out.set(f.samples, i * FRAME));
    return { pcm: out, speechSec, doubtful };
  }

  /** 목소리를 처음 익힐 때: 마이크 가까이에서 한 사람이 또렷하게 말한 소리인지 */
  private looksClose(frames: Frame[], level: number, range: number): boolean {
    if (range >= FIRST_VOICE_MIN_RANGE_DB) return true;
    const loud = frames.filter((f) => f.p >= ONSET_P && f.db >= level - 15).map((f) => residualKurtosis(f.samples));
    return loud.length > 0 && percentile(loud, 0.5) >= FIRST_VOICE_MIN_KURTOSIS;
  }

  /** 받아들인 구간의 목소리 크기(크게 말한 부분)로 교사 목소리 크기를 배운다 */
  private learnVoice(level: number): void {
    const prev = this.voiceDb;
    const next = prev === null ? level : prev + Math.min(VOICE_MAX_STEP_DB, (level - prev) * (level > prev ? VOICE_RISE : VOICE_FALL));
    this.voiceDb = Math.round(next * 10) / 10;
    this.holding = false; // 목소리를 익혔으니 기다림 끝
    if (prev === null || Math.abs(this.voiceDb - prev) >= 0.3) this.opts.onVoiceLevel?.(this.voiceDb);
  }

  private streamPush(frames: Frame[]): void {
    if (!this.opts.stream || !this.streaming || frames.length === 0) return;
    this.streamBuf.push(...frames);
    if (this.streamBuf.length >= STREAM_FRAMES) this.streamFlush();
  }

  private streamFlush(): void {
    if (!this.opts.stream || this.streamBuf.length === 0) return;
    const out = new Float32Array(this.streamBuf.length * FRAME);
    this.streamBuf.forEach((f, i) => out.set(f.samples, i * FRAME));
    this.streamBuf = [];
    this.opts.stream.audio(this.utterance, out);
  }

  private streamEnd(): void {
    if (!this.opts.stream || !this.streaming) return;
    this.streamFlush();
    this.opts.stream.end(this.utterance);
    this.streaming = false;
  }
}

/**
 * 말소리 판별 모델을 불러오지 못했을 때 쓰는 단순 판별기: 성대가 떨리는 소리(80~400Hz 주기성)를 말소리로 어림한다.
 * 모델보다 훨씬 거칠지만 선풍기·책상 소리 같은 주기 없는 소음은 걸러 낸다.
 */
export class PeriodicityDetector implements SpeechDetector {
  private prev = 0;

  reset(): void {
    this.prev = 0;
  }

  process(w: Float32Array): number {
    let energy = 0;
    for (let i = 0; i < w.length; i++) energy += w[i] * w[i];
    let p = 0;
    if (energy / w.length > 1e-8) {
      let best = 0;
      for (let lag = 40; lag <= 200; lag++) {
        let num = 0;
        let e1 = 0;
        let e2 = 0;
        for (let i = 0; i + lag < w.length; i++) {
          num += w[i] * w[i + lag];
          e1 += w[i] * w[i];
          e2 += w[i + lag] * w[i + lag];
        }
        const r = num / Math.sqrt(e1 * e2 + 1e-12);
        if (r > best) best = r;
      }
      p = Math.max(0, Math.min(1, (best - 0.4) / 0.35));
    }
    this.prev = Math.max(p, this.prev * 0.6);
    return this.prev;
  }
}

/**
 * 선형예측(16차) 잔차의 첨도: 마이크 가까이에서 말한 목소리는 성대가 닫힐 때마다 잔차가 뾰족하게 튀어 크다 (보통 4~8).
 * 멀리서 울려 들리거나 여러 사람 목소리가 겹치면 잔차가 고르게 퍼져 3(고른 잡음) 가까이로 낮아진다.
 */
export function residualKurtosis(frame: Float32Array): number {
  const n = frame.length;
  const order = 16;
  const pre = new Float64Array(n);
  pre[0] = frame[0];
  for (let i = 1; i < n; i++) pre[i] = frame[i] - 0.97 * frame[i - 1];
  const r = new Float64Array(order + 1);
  for (let k = 0; k <= order; k++) {
    let sum = 0;
    for (let i = k; i < n; i++) sum += hamming(i, n) * pre[i] * hamming(i - k, n) * pre[i - k];
    r[k] = sum;
  }
  if (!(r[0] > 0)) return 3;
  r[0] *= 1 + 1e-9;
  // 레빈슨-더빈
  const a = new Float64Array(order + 1);
  a[0] = 1;
  let err = r[0];
  for (let i = 1; i <= order; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / err;
    const prev = a.slice();
    for (let j = 1; j < i; j++) a[j] = prev[j] + k * prev[i - j];
    a[i] = k;
    err *= 1 - k * k;
    if (err <= 0) break;
  }
  let m2 = 0;
  let m4 = 0;
  for (let i = order; i < n; i++) {
    let e = pre[i];
    for (let j = 1; j <= order; j++) e += a[j] * pre[i - j];
    const e2 = e * e;
    m2 += e2;
    m4 += e2 * e2;
  }
  const count = n - order;
  m2 /= count;
  m4 /= count;
  return m2 > 0 ? m4 / (m2 * m2) : 3;
}

function hamming(i: number, n: number): number {
  return 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
}

function percentile(values: number[], q: number): number {
  if (values.length === 0) return -120;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
}

function stdDev(values: number[]): number {
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
}

function clampFloor(db: number): number {
  return Math.max(-90, Math.min(-25, db));
}

export const SEGMENTER_SAMPLE_RATE = SAMPLE_RATE;
