// 마이크 하나를 열어 16kHz 로 바꾼 뒤 Segmenter 에 흘려 넣는다.
import { StreamingDownsampler } from './resampler';
import { FAST_PARAMS, PeriodicityDetector, Segmenter, paramsFor, type SegmentInfo, type SegmenterParams, type SegmenterStream, type SpeechDetector } from './segmenter';
import { SileroVad, parseVadWeights, type VadWeights } from './vad';
import type { LatencyMode, MicSensitivity, QuotaPressure } from '../../shared/types';

export interface MicCaptureOptions {
  deviceId: string;
  onSegment: (pcm16k: Float32Array, info: SegmentInfo) => void;
  /** 0.032초마다: 소리 크기(dB), 말소리로 받는 중인지, 지금 문턱(dB) */
  onLevel?: (db: number, speaking: boolean, gateDb: number) => void;
  /** Live 모드: 말하는 동안의 소리와 말 끝 */
  stream?: SegmenterStream;
  /** 말이 시작됨 */
  onOnset?: () => void;
  sensitivity?: MicSensitivity;
  /** 지난번에 배운 이 마이크의 교사 목소리 크기 (dB) */
  voiceDb?: number | null;
  onVoiceLevel?: (db: number) => void;
  /** 교사 목소리를 모르면 익힐 때까지 구간을 보내지 않는다 (처음 쓰는 마이크) */
  holdUntilVoice?: boolean;
  /** 수업 중에 마이크 연결이 끊김 (USB 수신기를 뺌, 블루투스가 끊김 등). stop() 으로 닫을 때는 부르지 않는다 */
  onLost?: () => void;
  /** 마이크 시험: 교사가 직접 말하는 중이라 처음 들린 또렷한 말로 바로 목소리를 익힌다 */
  calibrating?: boolean;
}

/** 보내기 전에 소리를 이 크기(최고점)까지 키운다 (자동 음량 조절을 끄므로 작게 들어온 마이크 대비) */
const TARGET_PEAK = 0.7;
const MAX_GAIN = 8; // +18dB

let weights: Promise<VadWeights | null> | null = null;

/** 말소리 판별 모델 (화면당 한 번만 불러온다). 못 불러오면 null → 단순 판별기를 쓴다 */
export function loadSpeechModel(): Promise<VadWeights | null> {
  weights ??= fetch('silero-vad-16k.bin')
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then(parseVadWeights)
    .catch((error: unknown) => {
      console.warn('말소리 판별 모델을 불러오지 못했습니다', error);
      return null;
    });
  return weights;
}

export class MicCapture {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private segmenter: Segmenter | null = null;
  private params: SegmenterParams = FAST_PARAMS;
  private sensitivity: MicSensitivity;
  /** 여는 도중에 stop() 을 불러도 마이크가 열린 채 남지 않게 */
  private stopped = false;
  /** 말소리 판별 모델 대신 단순 판별기를 쓰는 중 */
  fallback = false;

  constructor(private readonly options: MicCaptureOptions) {
    this.sensitivity = options.sensitivity ?? 'normal';
  }

  /** 마이크를 연다. 여는 동안 stop() 을 불렀으면 false */
  async start(): Promise<boolean> {
    const model = await loadSpeechModel();
    if (this.stopped) return false;
    const detector: SpeechDetector = model ? new SileroVad(model) : new PeriodicityDetector();
    this.fallback = model === null;
    this.segmenter = new Segmenter({
      params: this.params,
      detector,
      onSegment: (pcm, info) => this.options.onSegment(normalize(pcm), info),
      onLevel: this.options.onLevel,
      stream: this.options.stream,
      onOnset: this.options.onOnset,
      sensitivity: this.sensitivity,
      voiceDb: this.options.voiceDb ?? null,
      onVoiceLevel: this.options.onVoiceLevel,
      holdUntilVoice: this.options.holdUntilVoice,
      calibrating: this.options.calibrating,
    });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: this.options.deviceId ? { exact: this.options.deviceId } : undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        // 자동 음량 조절은 끈다: 교사가 말하지 않을 때 교실 소음·먼 말소리를 키워 말소리로 잘못 잡게 만든다.
        // 크기가 그대로여야 가까운 교사 목소리와 멀리서 떠드는 소리를 크기로 구분할 수 있다.
        autoGainControl: false,
      },
    });
    if (this.stopped) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    this.stream = stream;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (!this.stopped) this.options.onLost?.();
      });
    }
    // 48kHz 로 고정한다: 정하지 않으면 스피커·헤드셋의 속도를 따라가 8kHz 짜리 블루투스 헤드셋에서 시작하지 못했다
    const context = new AudioContext({ sampleRate: 48_000 });
    this.context = context;
    try {
      if (context.state === 'suspended') await context.resume();
      await context.audioWorklet.addModule('capture-worklet.js');
    } catch (error) {
      if (this.stopped) return false; // 여는 도중에 닫았다
      await this.stop();
      throw error;
    }
    if (this.stopped) return false;
    const downsampler = new StreamingDownsampler(context.sampleRate, 16000);
    const source = context.createMediaStreamSource(stream);
    this.node = new AudioWorkletNode(context, 'capture-processor', { numberOfOutputs: 1 });
    this.node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      this.segmenter?.push(downsampler.process(event.data));
    };
    // 출력은 소리 없이 destination 에 연결해야 브라우저가 노드를 계속 처리한다
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(this.node);
    this.node.connect(mute);
    mute.connect(context.destination);
    return true;
  }

  /** 속도 설정·한도 상황에 맞춰 구간 길이를 바꾼다 */
  setTuning(mode: LatencyMode, pressure: QuotaPressure): void {
    this.params = paramsFor(mode, pressure);
    this.segmenter?.setParams(this.params);
  }

  setSensitivity(sensitivity: MicSensitivity): void {
    this.sensitivity = sensitivity;
    this.segmenter?.setSensitivity(sensitivity);
  }

  /** 지금 배운 교사 목소리 크기 (dB) */
  voiceLevel(): number | null {
    return this.segmenter?.voiceLevel() ?? null;
  }

  /** 교사 목소리를 익힐 때까지 기다리는 중인지 */
  isHolding(): boolean {
    return this.segmenter?.isHolding() ?? false;
  }

  /** 목소리를 익히지 않고 바로 보내기 시작한다 */
  releaseHold(): void {
    this.segmenter?.releaseHold();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.segmenter?.flush();
    this.node?.port.close();
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.context?.close().catch(() => undefined);
    this.node = null;
    this.stream = null;
    this.context = null;
  }
}

/** 최고점을 TARGET_PEAK 까지 키운다 (줄이지는 않는다) */
export function normalize(pcm: Float32Array): Float32Array {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak <= 0) return pcm;
  const gain = Math.min(MAX_GAIN, TARGET_PEAK / peak);
  if (gain <= 1) return pcm;
  return pcm.map((v) => v * gain);
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (!devices.some((d) => d.kind === 'audioinput' && d.label)) {
    // 장치 이름을 보려면 한 번은 마이크 권한을 받아야 한다
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {
      // 권한이 없으면 이름 없이 목록만 보여준다
    }
  }
  return devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
}
