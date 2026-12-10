// 말소리 판별기 (Silero VAD v6.3, MIT 라이선스 — LICENSE-silero-vad.txt).
// 0.032초(512 샘플, 16kHz)마다 '사람 말소리일 확률'을 낸다. 선풍기·의자 끄는 소리·책상 두드림·기침처럼
// 크기는 커도 말이 아닌 소리를 걸러 낸다. 원래 모델(ONNX)의 16kHz 부분을 그대로 옮긴 것이라
// 따로 실행기(onnxruntime) 없이 돌아간다. 가중치는 silero-vad-16k.bin (약 1MB).
// 첫 층(STFT)은 모델 안에 행렬로 들어 있지만 Hann 창을 씌운 푸리에 변환과 같으므로 FFT 로 계산한다.

export const VAD_WINDOW = 512;

const CONTEXT = 64; // 앞 창의 끝 64샘플을 붙여서 넣는다 (원래 실행 코드와 같게)
const INPUT = CONTEXT + VAD_WINDOW; // 576
const REFLECT = 64; // 오른쪽 끝을 거울처럼 64샘플 늘린다
const PADDED = INPUT + REFLECT; // 640
const N_FFT = 256;
const HOP = 128;
const BINS = N_FFT / 2 + 1; // 129
const FRAMES = (PADDED - N_FFT) / HOP + 1; // 4
const HIDDEN = 128;
const MAGIC = 0x44415653; // 'SVAD'

interface ConvLayer {
  w: Float32Array;
  b: Float32Array;
  cin: number;
  cout: number;
  stride: number;
  inLen: number;
  outLen: number;
}

export interface VadWeights {
  layers: ConvLayer[];
  wIh: Float32Array; // (512, 128)
  wHh: Float32Array; // (512, 128)
  bias: Float32Array; // b_ih + b_hh (512)
  decW: Float32Array; // (128)
  decB: number;
}

const LAYERS: { cin: number; cout: number; stride: number }[] = [
  { cin: BINS, cout: 128, stride: 1 },
  { cin: 128, cout: 64, stride: 2 },
  { cin: 64, cout: 64, stride: 2 },
  { cin: 64, cout: 128, stride: 1 },
];

/** silero-vad-16k.bin 을 읽는다 ('SVAD', 판 1, float32 배열들). 모양이 다르면 오류 */
export function parseVadWeights(buffer: ArrayBuffer): VadWeights {
  const head = new DataView(buffer);
  if (buffer.byteLength < 8 || head.getUint32(0, true) !== MAGIC || head.getUint32(4, true) !== 1) {
    throw new Error('말소리 판별 모델 파일 형식이 다릅니다');
  }
  let offset = 8;
  const take = (n: number): Float32Array => {
    if (offset + n * 4 > buffer.byteLength) throw new Error('말소리 판별 모델 파일이 잘렸습니다');
    const out = new Float32Array(buffer.slice(offset, offset + n * 4));
    offset += n * 4;
    return out;
  };
  let len = FRAMES;
  const layers = LAYERS.map((l) => {
    const outLen = Math.floor((len + 2 - 3) / l.stride) + 1;
    const layer = { ...l, inLen: len, outLen, w: take(l.cout * l.cin * 3), b: take(l.cout) };
    len = outLen;
    return layer;
  });
  const wIh = take(4 * HIDDEN * HIDDEN);
  const wHh = take(4 * HIDDEN * HIDDEN);
  const bIh = take(4 * HIDDEN);
  const bHh = take(4 * HIDDEN);
  const decW = take(HIDDEN);
  const decB = take(1)[0];
  if (offset !== buffer.byteLength) throw new Error('말소리 판별 모델 파일 크기가 다릅니다');
  const bias = new Float32Array(4 * HIDDEN).map((_, i) => bIh[i] + bHh[i]);
  return { layers, wIh, wHh, bias, decW, decB };
}

// FFT 준비물 (256점, 주기형 Hann 창)
const HANN = new Float64Array(N_FFT).map((_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT));
const TW_RE = new Float64Array(N_FFT / 2).map((_, k) => Math.cos((2 * Math.PI * k) / N_FFT));
const TW_IM = new Float64Array(N_FFT / 2).map((_, k) => -Math.sin((2 * Math.PI * k) / N_FFT));
const BITREV = new Uint16Array(N_FFT).map((_, i) => {
  let r = 0;
  for (let b = 0, v = i; b < 8; b++, v >>= 1) r = (r << 1) | (v & 1);
  return r;
});

export class SileroVad {
  private readonly input = new Float64Array(PADDED);
  private readonly context = new Float64Array(CONTEXT);
  private readonly re = new Float64Array(N_FFT);
  private readonly im = new Float64Array(N_FFT);
  private readonly bufs: Float64Array[];
  private readonly acc = new Float64Array(FRAMES);
  private readonly h = new Float64Array(HIDDEN);
  private readonly c = new Float64Array(HIDDEN);
  private readonly gates = new Float64Array(4 * HIDDEN);

  constructor(private readonly weights: VadWeights) {
    this.bufs = [new Float64Array(BINS * FRAMES), ...weights.layers.map((l) => new Float64Array(l.cout * l.outLen))];
  }

  reset(): void {
    this.context.fill(0);
    this.h.fill(0);
    this.c.fill(0);
  }

  /** 512 샘플 → 말소리일 확률 (0~1) */
  process(window: Float32Array): number {
    if (window.length !== VAD_WINDOW) throw new Error(`VAD 창은 ${VAD_WINDOW} 샘플이어야 합니다`);
    const x = this.input;
    x.set(this.context, 0);
    for (let i = 0; i < VAD_WINDOW; i++) x[CONTEXT + i] = window[i];
    for (let k = 0; k < REFLECT; k++) x[INPUT + k] = x[INPUT - 2 - k];
    for (let i = 0; i < CONTEXT; i++) this.context[i] = x[INPUT - CONTEXT + i];

    // STFT 크기 (129 × 4)
    const spec = this.bufs[0];
    const re = this.re;
    const im = this.im;
    for (let f = 0; f < FRAMES; f++) {
      const start = f * HOP;
      for (let n = 0; n < N_FFT; n++) {
        re[BITREV[n]] = x[start + n] * HANN[n];
        im[n] = 0;
      }
      fft(re, im);
      for (let bin = 0; bin < BINS; bin++) spec[bin * FRAMES + f] = Math.sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
    }

    // 1차원 합성곱 4층 (커널 3, 양쪽 1칸 채움) + ReLU
    let input = spec;
    const acc = this.acc;
    this.weights.layers.forEach((layer, li) => {
      const out = this.bufs[li + 1];
      const { w, b, cin, cout, stride, inLen, outLen } = layer;
      for (let o = 0; o < cout; o++) {
        acc.fill(b[o], 0, outLen);
        for (let i = 0; i < cin; i++) {
          const wo = (o * cin + i) * 3;
          const w0 = w[wo];
          const w1 = w[wo + 1];
          const w2 = w[wo + 2];
          const xo = i * inLen;
          for (let t = 0; t < outLen; t++) {
            const mid = t * stride; // 가운데 칸은 늘 안쪽
            let s = w1 * input[xo + mid];
            if (mid > 0) s += w0 * input[xo + mid - 1];
            if (mid + 1 < inLen) s += w2 * input[xo + mid + 1];
            acc[t] += s;
          }
        }
        for (let t = 0; t < outLen; t++) out[o * outLen + t] = acc[t] > 0 ? acc[t] : 0;
      }
      input = out;
    });

    // LSTM 한 칸 (입력·잊기·후보·출력 문 순서)
    const feat = input; // 128 × 1
    const { wIh, wHh, bias, decW, decB } = this.weights;
    const g = this.gates;
    const h = this.h;
    const c = this.c;
    for (let j = 0; j < 4 * HIDDEN; j++) {
      let sum = bias[j];
      const row = j * HIDDEN;
      for (let k = 0; k < HIDDEN; k++) sum += wIh[row + k] * feat[k] + wHh[row + k] * h[k];
      g[j] = sum;
    }
    let logit = decB;
    for (let k = 0; k < HIDDEN; k++) {
      const ig = sigmoid(g[k]);
      const fg = sigmoid(g[HIDDEN + k]);
      const cg = Math.tanh(g[2 * HIDDEN + k]);
      const og = sigmoid(g[3 * HIDDEN + k]);
      c[k] = fg * c[k] + ig * cg;
      h[k] = og * Math.tanh(c[k]);
      if (h[k] > 0) logit += decW[k] * h[k];
    }
    return sigmoid(logit);
  }
}

/** 제자리 복소 FFT (입력은 이미 비트 뒤집기 순서로 놓여 있어야 한다) */
function fft(re: Float64Array, im: Float64Array): void {
  for (let size = 2; size <= N_FFT; size <<= 1) {
    const half = size >> 1;
    const step = N_FFT / size;
    for (let start = 0; start < N_FFT; start += size) {
      for (let j = 0; j < half; j++) {
        const a = start + j;
        const b = a + half;
        const wr = TW_RE[j * step];
        const wi = TW_IM[j * step];
        const tr = wr * re[b] - wi * im[b];
        const ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

function sigmoid(v: number): number {
  return 1 / (1 + Math.exp(-v));
}
