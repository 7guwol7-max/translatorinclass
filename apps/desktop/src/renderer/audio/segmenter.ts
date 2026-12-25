import { concatWithGap } from '../../shared/wav';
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
  /**
   * 쉼에서 말 한 덩이가 끝남 (길어서 강제로 자른 곳은 끝이 아니다). 0.3초만 쉬어도 부르므로 문장의 끝은 아니다: 문장은 LiveEngine 이 잇는다.
   * kept: 이 말 덩이에서 보낸 구간이 있는지. false 면 잡음·여럿이 떠드는 소리·너무 짧은 소리로 보고 버렸으니 Live 도 자막을 내지 않는다
   */
  end(utterance: number, kept: boolean): void;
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
/** 처음 몇 문장은 더 큰 목소리를 빨리 따라가고(교사), 작은 목소리 쪽으로는 천천히 내려간다 */
const VOICE_RISE = 0.5;
const VOICE_FALL = 0.1;
/**
 * 이만큼 배운 뒤에는(지난 수업에서 배운 크기로 시작한 때도) 큰 목소리도 천천히 따라간다.
 * 빨리 따라가면 "조용히 하세요!"처럼 서너 문장 크게 말한 뒤 평소 목소리가 '멀리서 떠드는 소리'로 걸러져 자막이 끊겼다.
 */
const VOICE_SETTLED = 4;
const VOICE_RISE_SETTLED = 0.12;
/**
 * 배운 크기가 실제 목소리보다 높게 어긋나면(마이크를 멀리 옮김, 학생이 마이크에 대고 크게 말함) 교사 말이 모두 걸러진다.
 * 가까이에서 또렷하게 한 말(처음 목소리를 익힐 때와 같은 조건)이 RELEARN_WINDOW_MS 안에 비슷한 크기로 RELEARN_COUNT 번 들렸고,
 * 그동안 배운 크기의 목소리가 한 번도 없었으면 그 크기로 다시 맞춘다.
 */
const RELEARN_COUNT = 4;
const RELEARN_WINDOW_MS = 60_000;
/**
 * 이번 수업에서 배운 크기의 목소리를 이만큼 넘게 들었으면 그 크기가 맞는 것이다. 그 뒤에 거듭 들리는 작은 말은
 * 학생이 말하거나 교사가 멀리 간 것일 때가 많아, 훨씬 오래 이어질 때만 다시 맞춘다.
 */
const RELEARN_TRUSTED_AFTER = 8;
const RELEARN_COUNT_TRUSTED = 10;
const RELEARN_WINDOW_TRUSTED_MS = 120_000;
/**
 * 다시 맞춘 크기는 이만큼 확인될 때까지 '확인 중'이다: 가까이에서 또렷하게 들린 말만 교사 말로 보고(나머지는 doubtful),
 * 저장하지도 Live 로 흘려 보내지도 않는다. 떠드는 소리에 잘못 맞췄을 때 잡담이 그대로 자막이 되지 않게 한다.
 */
const RELEARN_CONFIRM = 8;
const RELEARN_SPREAD_DB = 8;
/** 다시 맞출 때 말을 나누는 쉼(약 0.4초)과 한 번에 보는 최대 길이(약 5초) */
const RELEARN_GAP_FRAMES = 12;
const RELEARN_MAX_FRAMES = 156;
/** 한 번에 이만큼(dB)까지만 올린다 (갑자기 크게 소리친 한 번에 기준이 확 올라가지 않게) */
const VOICE_MAX_STEP_DB = 6;
/**
 * 수업 중 처음 익힐 때(목소리를 모를 때): 한 사람이 마이크 가까이에서 또렷하게 말한 소리여야 교사 목소리로 익힌다.
 * - 말소리가 0.8초 이상
 * - 주변 소리(최근 3초의 하위 20%)보다 13dB 이상 큼: 모둠 활동 소리 위로 뚜렷하게 들림
 * - 말소리의 선형예측 잔차 첨도가 3.5 이상: 성대 떨림이 울림·여러 목소리에 묻히지 않고 또렷함
 * 멀리서 떠드는 소리는 주변 소리와 크기가 비슷하고, 울림과 여러 목소리가 섞여 첨도도 낮다.
 * (크기 폭만 보면 조용한 방에서 멀리 혼자 떠드는 학생 소리로 익히기도 해서 쓰지 않는다)
 */
const FIRST_VOICE_MIN_SPEECH_SEC = 0.8;
const FIRST_VOICE_MIN_ABOVE_AMBIENT_DB = 13;
const FIRST_VOICE_MIN_KURTOSIS = 3.5;
/** 주변 소리: 최근 3초 소리 크기의 하위 20% — 모둠 활동처럼 계속 떠드는 소리도 여기에 잡힌다 */
const AMBIENT_FRAMES = 94;
const AMBIENT_PERCENTILE = 0.2;
/** 문턱은 주변 소리보다 이만큼은 크다 (교사 목소리가 주변 소리를 뚫고 들릴 때만 말로 본다) */
const AMBIENT_MARGIN_DB = 6;
/** 처음 약 1초는 배경 소음 크기를 빨리 맞춘다 */
const WARMUP_FRAMES = 31;
const TAIL_KEEP_FRAMES = 6; // 끝부분 쉼은 약 0.2초만 남긴다
/** 목소리를 익히기 전에 들린 구간은 최근 3개까지, 10초 안의 것만 (목소리를 익히는 순간 함께 보낸다) */
const HELD_MAX = 3;
const HELD_MAX_AGE_MS = 10_000;
/** 최대 길이에 가까워지면(이만큼 남으면) 짧은 숨 쉼(약 0.1초)에서도 자른다 */
const SOFT_CUT_WINDOW_SEC = 1.5;
const SOFT_CUT_FRAMES = 3;
/** 쉼 없이 최대 길이에 닿으면 마지막 약 0.5초 중 가장 조용한 곳에서 자른다 */
const HARD_CUT_SEARCH_FRAMES = 15;
/**
 * 길어서 자른 바로 뒤(약 0.4초 안)에 이어진 말은 문장 끝 조각이다. 짧아도 보낸다: 한국어는 뜻을 가르는 말("…하지 마세요")이 맨 끝에 온다.
 * 문턱도 자르기 전 것을 넘지 않게 한다 (방금 한 교사 말이 주변 소리로 세어져 문턱이 올라가 있다).
 */
const AFTER_CUT_FRAMES = 12;
const AFTER_CUT_MIN_SPEECH_SEC = 0.16;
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
/**
 * 확실하지 않은 구간(배운 목소리보다 한참 작은 소리)은 교사가 또렷하게 한 말이 끝난 뒤 이 시간 안에 시작한 것만 보낸다.
 * 교사가 한동안 말하지 않는 동안 들린 작은 말소리는 학생들끼리 하는 말로 보고 보내지 않는다.
 * 모델에게 '가까이서 또렷하게 말했는지' 물어도, 멀리서 한 사람 목소리가 또렷하게 들리면 가려내지 못했다 (실제 Gemini 점검에서 잡담 3번 모두 통과).
 * 수업 중 고개를 돌리거나 물러나 작게 한 말은 대개 또렷한 말 바로 뒤라 그대로 보낸다.
 * '작은 목소리도' 감도에서는 시간과 상관없이 보낸다 (칠판 앞처럼 멀리서만 말해도 받도록. 대신 떠드는 소리도 더 받는다).
 */
const DOUBT_AFTER_SURE_MS = 6_000;
/**
 * 교사가 DOUBT_AFTER_SURE_MS 넘게 또렷하게 말하지 않다가 들린, 말소리가 이보다 짧은 구간 하나는 (교사 목소리 크기라도) 보내지 않는다.
 * 칠판 앞에서 멀리 한 문장은 첫 낱말만 크게 들리고 나머지는 작아 걸러져, '모둠별로' 같은 조각만 엉뚱하게 번역되곤 했다
 * (같은 소리로 한 실제 점검 4번 모두 이 조각이 나왔고, 한 번은 번역이 'В грудах, будфте'). 마이크 가까이에서 학생이 짧게 외친 말도 거른다.
 * 그 뒤 이어지는 교사 말(이보다 긴 구간)은 그대로 보낸다. '작은 목소리도' 감도에서는 보지 않는다.
 */
const LONE_SHORT_SPEECH_SEC = 0.5;
/**
 * 시끄러운 모둠 활동 중 말이 끝난 것 알기. 떠드는 소리가 교사 말의 쉼을 메워 '쉼'이 오지 않으면 최대 길이 가까이 가서야 잘려,
 * 짧은 문장은 말이 끝나고 2~3초 뒤에야 보내졌다 (실제 Gemini 점검).
 * 말을 시작할 때 최근 주변 소리의 NOISY_SHARE 이상이 말소리 문턱을 넘었으면(떠드는 소리가 쉼을 메우는 교실), 교사 목소리 크기(배운 크기와
 * 이번 구간에서 가장 크게 말한 소리 중 작은 쪽)에서 TAIL_BELOW_VOICE_DB 안에 드는 소리가 TAIL_QUIET_MS(속도 설정의 쉼보다 짧지는 않게) 동안
 * 없으면 교사가 말을 마친 것으로 본다. 조용한 교실·떠드는 소리가 문턱 아래인 교실에서는 쓰지 않는다 (작게 말한 부분에서 문장을 잘라 요청만 늘어난다).
 * 주변 소리 '크기'(중앙값)로 정하면 문턱 아래에서만 웅성대는 교실에서도 켜져 문장이 쪼개지고, 정작 실제 점검의 모둠 활동(중앙값이 목소리보다
 * 18dB 작음)에서는 켜지지 않았다.
 * TAIL_BELOW_VOICE_DB 를 7dB 로 하면 큰 목소리 문장 바로 뒤에 작게 이어 한 말(고개를 돌린 말·흐린 말끝)에서 잘랐고, 그 뒤는 새 구간을 시작하지
 * 못하거나 떠드는 소리로 버려져 빠졌다 (모의 강의에서 작게 이어 한 문장 1개, 실제 녹음한 긴 문장의 끝 2.3초).
 */
const TAIL_BELOW_VOICE_DB = 10;
const TAIL_QUIET_MS = 400;
const NOISY_SHARE = 0.2;
/**
 * '좀… 느리게 나오는 거 같지?'처럼 첫 낱말만 짧게 말하고 쉬면 그 낱말은 잡음으로 보고 버린다. 버린 소리가 교사 목소리 크기의 짧은 말소리였고
 * HEAD_WITHIN_MS 안에 보낼 만한 말이 이어지면 그 구간 앞에 붙여 보낸다. 혼자 난 소리는 그대로 버린다 (자막이 늘지 않는다).
 */
const HEAD_WITHIN_MS = 1_500;
const HEAD_MAX_SEC = 1.5;
const HEAD_MIN_SPEECH_FRAMES = 3;
/** 주변 소리: 말 구간 밖에서 들린 소리(버린 구간 포함, 보낸 구간은 뺌) 최근 약 3초. 15초보다 오래된 것은 쓰지 않는다 */
const BG_FRAMES = 94;
const BG_MAX_AGE_MS = 15_000;
/** 말 한 덩이 번호 (마이크가 여러 개여도 겹치지 않게 모듈 전체에서 센다) */
let nextUtterance = 1;

interface HeldSegment {
  pcm: Float32Array;
  speechSec: number;
  level: number;
  utterance: number;
  /** 말이 끝난 칸 (framesSeen 기준) */
  endFrame: number;
}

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

function joinFrames(frames: Frame[]): Float32Array {
  const out = new Float32Array(frames.length * FRAME);
  frames.forEach((f, i) => out.set(f.samples, i * FRAME));
  return out;
}

export class Segmenter {
  private params: SegmenterParams;
  private sensitivity: MicSensitivity;
  private pending = new Float32Array(0);
  private noiseDb = -70;
  private framesSeen = 0;
  private voiceDb: number | null = null;
  /** 목소리를 배운 횟수 (VOICE_SETTLED 부터는 천천히 따라간다) */
  private voiceCount = 0;
  /** 배운 크기보다 한참 작은 말소리: 가까이에서 한 말이면 크기를 적어 둔다 (기준이 어긋났는지 보려고) */
  private lowFrames: Frame[] = [];
  private lowGap = 0;
  /** 이번에 교사 목소리 크기로 들린 구간 수 (다시 맞추면 0 부터) */
  private sureCount = 0;
  /** 어긋난 크기를 다시 맞춘 뒤 확인하는 중 */
  private confirming = false;
  /** 다시 맞추기 전에 알던 목소리 크기 (confirming 동안만 본다) */
  private beforeRelearn = 0;
  private lowCloseLevels: { frame: number; level: number }[] = [];
  /** 길어서 자른 곳과 그때의 문턱 */
  private lengthCut: { frame: number; gate: number } | null = null;
  /** 이번 구간이 길어서 자른 바로 뒤에 이어진 말인지 */
  private segAfterCut = false;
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
  /** 이번 말 덩이에서 보낸 구간이 있는지 */
  private uttKept = false;
  /** 목소리를 익히기 전에 들린 구간들 (목소리를 익히는 순간 바로 앞에 한 교사 말도 보내려고 잠깐 둔다) */
  private held: HeldSegment[] = [];
  /** 교사 목소리 크기로 들린(확실한) 마지막 구간이 끝난 칸 (framesSeen 기준) */
  private lastSureFrame = Number.NEGATIVE_INFINITY;
  /** 이번 구간이 시작한 칸 */
  private segStartFrame = 0;
  /** 말 구간 밖에서 들린 소리 크기 (주변이 얼마나 시끄러운지) */
  private bgDbs: { frame: number; db: number }[] = [];
  /** 이번 구간을 시작할 때 주변이 시끄러웠는지 */
  private segNoisy = false;
  /** 이번 구간 앞부분 중 이미 주변 소리로 센 칸 수 (말 시작 직전 소리) */
  private segBgSkip = 0;
  /** 방금 버린 짧은 말소리 (바로 말이 이어지면 그 첫 낱말이다) */
  private droppedHead: { frames: Frame[]; endFrame: number } | null = null;
  /** 이번 구간 앞에 붙일 첫 낱말 */
  private segHead: Frame[] = [];
  /** 교사 목소리 크기 근처의 소리가 마지막으로 들린 뒤 지난 칸 수 */
  private sinceVoice = 0;
  /** 시끄러운 교실에서 교사 목소리가 끊겨 자르는 중 */
  private voiceTailCut = false;

  constructor(private readonly opts: SegmenterOptions) {
    this.params = opts.params;
    this.sensitivity = opts.sensitivity ?? 'normal';
    const stored = opts.voiceDb;
    if (typeof stored === 'number' && Number.isFinite(stored)) {
      this.voiceDb = Math.max(-80, Math.min(0, stored));
      this.voiceCount = VOICE_SETTLED;
    }
    this.holding = opts.holdUntilVoice === true && this.voiceDb === null;
  }

  /** 목소리를 익힐 때까지 구간을 보내지 않는 중인지 */
  isHolding(): boolean {
    return this.holding;
  }

  /** 목소리를 익히지 않고 바로 보내기 시작한다 (그동안의 구간은 '확실하지 않음'으로 보낸다). 바로 앞에 들린 말 하나도 보낸다 */
  releaseHold(): void {
    if (!this.holding) return;
    this.holding = false;
    this.sendHeld(true);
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
    this.watchLowVoice(frame);

    if (!this.active) {
      const gate = this.afterCut(this.framesSeen) ? Math.min(this.gateDb(), this.lengthCut!.gate) : this.gateDb();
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
    if (this.voiceDb !== null) this.sinceVoice = db >= Math.min(this.voiceDb, this.segPeak) - TAIL_BELOW_VOICE_DB ? 0 : this.sinceVoice + 1;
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
    } else if (this.voiceEnded() && voicedSec >= pr.minSegmentSec) {
      // 시끄러운 교실: 떠드는 소리가 쉼을 메워도 교사 목소리가 끊겼으면 말이 끝난 것으로 본다
      this.voiceTailCut = true;
      this.finish(false);
    } else if (nearMax && this.softQuiet >= SOFT_CUT_FRAMES && voicedSec >= pr.minSegmentSec) {
      // 길어지기 전에 숨 쉬는 곳에서 자른다 (단어 중간에서 강제로 자르는 일을 줄인다)
      this.lengthCut = { frame: this.framesSeen, gate: this.segGate };
      this.finish(false);
    } else if (totalSec >= pr.maxSegmentSec) {
      const stillSpeaking = this.trailingSilence === 0;
      // 말하는 중에 잘라야 하면 마지막 0.5초 중 가장 조용한 곳(음절 사이)에서 자르고, 뒷부분은 다음 구간 앞에 붙인다
      const carry = stillSpeaking ? this.takeAfterQuietest() : [];
      const gate = this.segGate;
      this.lengthCut = { frame: this.framesSeen, gate };
      this.finish(false, stillSpeaking);
      if (stillSpeaking) {
        this.begin(gate, true); // 말이 계속되면 바로 다음 구간 시작 (같은 말 덩이, 소리는 이미 보냄)
        this.frames.push(...carry);
      }
    }
  }

  private afterCut(frame: number): boolean {
    return this.lengthCut !== null && frame - this.lengthCut.frame <= AFTER_CUT_FRAMES;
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

  /** 교사 목소리로 말하던 구간에서, 시끄러운 교실인데 교사 목소리 크기의 소리가 쉼 길이만큼 끊겼는지 */
  private voiceEnded(): boolean {
    if (!this.segNoisy || this.voiceDb === null || this.segPeak < this.voiceDb - DOUBT_BELOW_VOICE_DB) return false;
    return this.sinceVoice * FRAME_MS >= Math.max(TAIL_QUIET_MS, this.params.pauseMs);
  }

  private noteBackground(db: number): void {
    this.bgDbs.push({ frame: this.framesSeen, db });
    if (this.bgDbs.length > BG_FRAMES) this.bgDbs.shift();
  }

  /** 최근 주변 소리(말 구간 밖 소리) 가운데 문턱(gate) 이상인 칸의 비율 (1초 넘게 모이지 않았으면 모름) */
  private loudBackgroundShare(gate: number): number | null {
    const maxAge = BG_MAX_AGE_MS / FRAME_MS;
    const recent = this.bgDbs.filter((b) => this.framesSeen - b.frame <= maxAge);
    return recent.length >= WARMUP_FRAMES ? recent.filter((b) => b.db >= gate).length / recent.length : null;
  }

  private rememberPreRoll(frame: Frame): void {
    this.noteBackground(frame.db);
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
      this.uttKept = false;
      this.streaming = this.shouldStream();
      this.streamPush([...this.preRoll, ...this.onset]);
      this.opts.onOnset?.();
    }
    this.segStartFrame = continued ? this.framesSeen : this.framesSeen - this.onset.length;
    const head = this.droppedHead;
    this.droppedHead = null;
    this.segHead = head && !continued && (this.segStartFrame - head.endFrame) * FRAME_MS <= HEAD_WITHIN_MS ? head.frames : [];
    this.segAfterCut = continued || this.afterCut(this.segStartFrame);
    this.segBgSkip = continued ? 0 : this.preRoll.length;
    if (!continued) {
      const loud = this.loudBackgroundShare(gate);
      this.segNoisy = this.voiceDb !== null && loud !== null && loud >= NOISY_SHARE;
    }
    this.sinceVoice = 0;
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
    // 교사 목소리가 끊겨 자른 경우 떠드는 소리는 그대로 두되(말끝을 자르지 않게), 말이 끝난 때는 목소리가 끊긴 때로 본다
    const endedFrames = Math.max(this.trailingSilence, this.voiceTailCut ? this.sinceVoice : 0);
    const endedAgoMs = continuing ? 0 : Math.round(endedFrames * FRAME_MS);
    const allFrames = this.frames;
    const bgSkip = this.segBgSkip;
    const silentFrames = this.trailingSilence;
    this.voiceTailCut = false;
    this.active = false;
    this.frames = [];
    this.trailingSilence = 0;
    this.softQuiet = 0;
    const wasHolding = this.holding;
    const voiceBefore = this.voiceDb;
    let segment = this.keepSegment(frames, this.segGate, force);
    if (segment?.doubtful && voiceBefore !== null && this.quietTooLong()) segment = null;
    if (segment && !segment.doubtful && voiceBefore !== null && segment.speechSec < LONE_SHORT_SPEECH_SEC && this.quietTooLong()) segment = null;
    const head = this.segHead;
    this.segHead = [];
    if (segment && head.length > 0) {
      // 버릴지는 이 구간만 보고 정했다 (짧은 잡음 두 번이 합쳐져 말로 통과하지 않게)
      segment = { ...segment, pcm: concatWithGap([joinFrames(head), segment.pcm], 0.1), spokenSec: segment.spokenSec + (head.filter((f) => f.p >= ONSET_P).length * FRAME_MS) / 1000 };
    } else if (!segment && !continuing && this.isFirstWord(frames)) {
      this.droppedHead = { frames, endFrame: this.framesSeen - silentFrames };
    }
    // 주변 소리 크기에는 버린 구간과 보낸 구간 끝의 쉼을 넣는다 (교사 말은 넣지 않는다)
    for (const f of allFrames.slice(segment ? Math.max(bgSkip, keep) : bgSkip)) this.noteBackground(f.db);
    // 교사 목소리 크기로 들린 구간(또는 지금 목소리를 익힌 구간)이 끝난 때를 기억한다
    if (segment && (!segment.doubtful || (voiceBefore === null && this.voiceDb !== null))) {
      this.lastSureFrame = this.framesSeen - Math.round(endedAgoMs / FRAME_MS);
      this.lowCloseLevels = [];
      this.sureCount++;
      if (this.confirming && this.sureCount >= RELEARN_CONFIRM) {
        this.confirming = false;
        if (this.voiceDb !== null) this.opts.onVoiceLevel?.(this.voiceDb);
      }
    }
    if (segment && wasHolding && this.holding) {
      // 기다리는 중: 보내지 않고 잠깐 둔다
      this.held.push({ pcm: segment.pcm, speechSec: segment.speechSec, level: segment.level, utterance: this.utterance, endFrame: this.framesSeen - Math.round(endedAgoMs / FRAME_MS) });
      while (this.held.length > HELD_MAX) this.held.shift();
    } else if (segment) {
      // 이 구간으로 목소리를 익혔으면 바로 앞에 한 교사 말(같은 크기)도 먼저 보낸다
      if (wasHolding) this.sendHeld(false);
      this.uttKept = true;
      this.opts.onSegment(segment.pcm, { utterance: this.utterance, speechSec: segment.spokenSec, endedAgoMs, doubtful: segment.doubtful });
    }
    if (!continuing) this.streamEnd();
  }

  /** 버릴 구간이면 null: 말소리가 너무 짧거나, 대부분 문턱보다 작은 말소리(멀리서 들린 말)거나, 여럿이 떠드는 소리거나, 크기가 일정한 소음 */
  private keepSegment(frames: Frame[], gate: number, force: boolean): { pcm: Float32Array; speechSec: number; spokenSec: number; doubtful: boolean; level: number } | null {
    const speechDbs = frames.filter((f) => f.p >= ONSET_P && f.db >= gate).map((f) => f.db);
    const speechSec = (speechDbs.length * FRAME_MS) / 1000;
    const level = percentile(speechDbs, 0.9);
    // 길어서 자른 뒤의 끝 조각은 짧아도 받되, 교사 목소리 크기일 때만 (뒤에서 난 짧은 소리는 아니다)
    const tail = this.segAfterCut && this.voiceDb !== null && level >= this.voiceDb - DOUBT_BELOW_VOICE_DB;
    if (speechSec < (tail ? AFTER_CUT_MIN_SPEECH_SEC : this.params.minSpeechSec) && !(force && speechSec >= 0.25)) return null;
    if (level < gate) return null;
    const dbs = frames.map((f) => f.db);
    if (stdDev(dbs) < STEADY_NOISE_STD_DB) return null;
    const range = percentile(dbs, 0.9) - percentile(dbs, 0.1);
    if (range < BABBLE_RANGE_DB && (this.voiceDb === null || level < this.voiceDb - BABBLE_BELOW_VOICE_DB)) return null;
    // 낮게 다시 맞춘 뒤 그 전에 알던 크기의 말이 들리면 교사가 원래대로 말하는 것이다 (작게 말하다 돌아옴): 짧거나 주변이 시끄러워도 받고, 크기도 따라 올린다
    const asBefore = this.confirming && level >= this.beforeRelearn - DOUBT_BELOW_VOICE_DB;
    // 배우기 전의 목소리 크기로 판단한다 (이 구간으로 처음 배우는 경우도 확실하지 않음)
    const doubtful =
      this.voiceDb === null || level < this.voiceDb - DOUBT_BELOW_VOICE_DB || (this.confirming && !asBefore && !this.looksClose(frames, level, speechSec));
    // 목소리는 교사 목소리 크기 근처의 또렷한 말로만 배운다: 한참 작은 소리(멀리서 떠드는 소리)로 배우면 기준이 내려가 잡담을 더 받게 된다
    const clearSpeech = speechSec >= LEARN_MIN_SPEECH_SEC && range >= LEARN_MIN_RANGE_DB;
    if (this.voiceDb !== null ? (clearSpeech || asBefore) && !doubtful : this.opts.calibrating === true ? clearSpeech : this.looksClose(frames, level, speechSec)) {
      // 짧게 외친 말("조용!")로는 천천히 올린다: 두세 번에 확 올라가면 다음 평소 말이 걸러진다
      this.learnVoice(level, asBefore && !this.looksClose(frames, level, speechSec));
    }
    const out = joinFrames(frames);
    // 쉬지 않고 이어 말하면 교사 말이 주변 소리로 세어져 문턱이 오르고, 작게 난 음절이 빠져 말소리 길이가 절반으로 재어진다.
    // 그대로 알리면 받아쓴 글이 '소리에 비해 너무 길다'며 문장이 통째로 버려진다: 교사 목소리로 들린 구간은 이 말의 크기를 기준으로 다시 센다
    const spoken = doubtful ? 0 : frames.filter((f) => f.p >= ONSET_P && f.db >= level - CONTINUE_BELOW_PEAK_DB).length;
    return { pcm: out, speechSec, spokenSec: Math.max(speechSec, (spoken * FRAME_MS) / 1000), doubtful, level };
  }

  /** 버린 구간이 교사 목소리 크기로 짧게 말한 낱말일 수 있는지 */
  private isFirstWord(frames: Frame[]): boolean {
    if (this.voiceDb === null || this.confirming || (frames.length * FRAME_MS) / 1000 > HEAD_MAX_SEC) return false;
    const loud = frames.filter((f) => f.p >= ONSET_P && f.db >= this.voiceDb! - CONTINUE_BELOW_PEAK_DB).map((f) => f.db);
    return loud.length >= HEAD_MIN_SPEECH_FRAMES && percentile(loud, 0.9) >= this.voiceDb - DOUBT_BELOW_VOICE_DB;
  }

  /** 이번 구간이 교사가 또렷하게 말을 마친 지 한참 뒤에 시작했는지 ('작은 목소리도' 감도에서는 보지 않는다) */
  private quietTooLong(): boolean {
    return this.sensitivity !== 'high' && (this.segStartFrame - this.lastSureFrame) * FRAME_MS > DOUBT_AFTER_SURE_MS;
  }

  /**
   * 목소리를 익히기 전에 들어 둔 구간을 보낸다 (모두 '확실하지 않음' → 모델이 또렷한 말인지 한 번 더 본다).
   * 목소리를 익혔으면 최근 10초 안에 익힌 목소리 크기 근처로 들린 구간만(교사가 그 앞에 한 말), 바로 시작을 눌렀으면 가장 최근 구간 하나만.
   */
  private sendHeld(latestOnly: boolean): void {
    const held = latestOnly ? this.held.slice(-1) : this.held;
    this.held = [];
    for (const h of held) {
      const ageMs = Math.round((this.framesSeen - h.endFrame) * FRAME_MS);
      if (ageMs > HELD_MAX_AGE_MS) continue;
      if (this.voiceDb !== null && h.level < this.voiceDb - DOUBT_BELOW_VOICE_DB) continue;
      this.opts.onSegment(h.pcm, { utterance: h.utterance, speechSec: h.speechSec, endedAgoMs: ageMs, doubtful: true });
    }
  }

  /**
   * Live 로 흘려 보낼 말인지 (말을 시작할 때 정한다): 목소리를 익혔고, 시작 부분이 교사 목소리 크기 근처일 때만.
   * 목소리를 모르거나 한참 작게 들린 말(멀리서 떠드는 소리일 수 있음)은 흘려 보내지 않고 구간으로만 보낸다 → 모델이 또렷한 말인지 확인한다.
   * (흘려 보내면 Live 가 말하는 도중에 자막을 띄워 버린다)
   */
  private shouldStream(): boolean {
    if (!this.opts.stream || this.holding || this.voiceDb === null || this.confirming) return false;
    const start = this.onset.filter((f) => f.p >= ONSET_P).map((f) => f.db);
    return start.length > 0 && Math.max(...start) >= this.voiceDb - DOUBT_BELOW_VOICE_DB;
  }

  /** 목소리를 처음 익힐 때: 마이크 가까이에서 한 사람이 또렷하게 말한 소리인지 */
  private looksClose(frames: Frame[], level: number, speechSec: number): boolean {
    if (speechSec < FIRST_VOICE_MIN_SPEECH_SEC || level - this.ambientDb() < FIRST_VOICE_MIN_ABOVE_AMBIENT_DB) return false;
    const loud = frames.filter((f) => f.p >= ONSET_P && f.db >= level - 15).map((f) => residualKurtosis(f.samples));
    return loud.length > 0 && percentile(loud, 0.5) >= FIRST_VOICE_MIN_KURTOSIS;
  }

  /** 받아들인 구간의 목소리 크기(크게 말한 부분)로 교사 목소리 크기를 배운다 */
  private learnVoice(level: number, slowly = false): void {
    const prev = this.voiceDb;
    const next = prev === null ? level : prev + Math.min(VOICE_MAX_STEP_DB, (level - prev) * (level < prev ? VOICE_FALL : this.voiceCount < VOICE_SETTLED && !slowly ? VOICE_RISE : VOICE_RISE_SETTLED));
    this.voiceDb = Math.round(next * 10) / 10;
    this.voiceCount++;
    this.holding = false; // 목소리를 익혔으니 기다림 끝
    if (!this.confirming && (prev === null || Math.abs(this.voiceDb - prev) >= 0.3)) this.opts.onVoiceLevel?.(this.voiceDb);
  }

  /**
   * 배운 크기보다 한참 작아 버려지는 말소리를 따로 살핀다 (말 시작 문턱 아래 소리도 본다).
   * 가까이에서 또렷하게 한 말이 비슷한 크기로 거듭 들리면 배운 크기가 어긋난 것이라 그 크기로 다시 맞춘다.
   */
  private watchLowVoice(frame: Frame): void {
    if (this.voiceDb === null) return;
    const floor = Math.max(this.noiseDb + NOISE_MARGIN_DB, ABS_MIN_GATE_DB, this.ambientDb() + AMBIENT_MARGIN_DB);
    if (frame.p >= ONSET_P && frame.db >= floor) {
      this.lowFrames.push(frame);
      this.lowGap = 0;
    } else if (this.lowFrames.length > 0) {
      this.lowGap++;
    }
    if (this.lowFrames.length === 0 || (this.lowGap < RELEARN_GAP_FRAMES && this.lowFrames.length < RELEARN_MAX_FRAMES)) return;
    const frames = this.lowFrames;
    this.lowFrames = [];
    this.lowGap = 0;
    const level = percentile(frames.map((f) => f.db), 0.9);
    // '작은 목소리도' 감도에서는 문턱을 넘는 작은 말도 이미 보내므로, 문턱에도 못 미치는 말만 본다
    const lostBelow = this.voiceDb - (this.sensitivity === 'high' ? VOICE_RANGE_DB.high : DOUBT_BELOW_VOICE_DB);
    if (level >= lostBelow || !this.looksClose(frames, level, (frames.length * FRAME_MS) / 1000)) return;
    this.lowCloseLevels.push({ frame: this.framesSeen, level });
    const trusted = this.sureCount > RELEARN_TRUSTED_AFTER;
    const count = trusted ? RELEARN_COUNT_TRUSTED : RELEARN_COUNT;
    const windowMs = trusted ? RELEARN_WINDOW_TRUSTED_MS : RELEARN_WINDOW_MS;
    this.lowCloseLevels = this.lowCloseLevels.filter((l) => (this.framesSeen - l.frame) * FRAME_MS <= windowMs);
    const recent = this.lowCloseLevels.slice(-count).map((l) => l.level);
    if (recent.length < count || Math.max(...recent) - Math.min(...recent) > RELEARN_SPREAD_DB) return;
    this.lowCloseLevels = [];
    if (!this.confirming) this.beforeRelearn = this.voiceDb;
    this.voiceDb = Math.round(percentile(recent, 0.5) * 10) / 10;
    this.sureCount = 0;
    // 마이크 시험에서는 말하는 사람이 교사이므로 확인을 기다리지 않고 바로 기억한다
    this.confirming = this.opts.calibrating !== true;
    if (!this.confirming) this.opts.onVoiceLevel?.(this.voiceDb);
    this.voiceCount = 1; // 다시 맞춘 크기는 처음처럼 빨리 따라간다
    this.lastSureFrame = this.framesSeen;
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
    this.opts.stream.end(this.utterance, this.uttKept);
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
