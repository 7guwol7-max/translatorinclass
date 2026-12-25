// main / preload / renderer 가 함께 쓰는 타입과 기본값
import { DEFAULT_LIVE_MODEL } from './live';

/** 마이크 채널: 교사 전용(한국어), 학생 전용, 자동(한 마이크를 같이 씀 → 언어로 구분) */
export type Channel = 'teacher' | 'student' | 'auto';
export type Speaker = 'teacher' | 'student';
export type TranslatorEngine = 'gemini' | 'claude';
export type KeyProvider = 'gemini' | 'claude' | 'aihub';

/** 자막 창을 화면의 어디에 붙일지 (3×3) */
export type OverlayAnchor =
  | 'top-left' | 'top-center' | 'top-right'
  | 'middle-left' | 'middle-center' | 'middle-right'
  | 'bottom-left' | 'bottom-center' | 'bottom-right';

/** 자막 속도: 빠르게(문장마다 바로) / 보통 / 절약(길게 묶어 한도 아낌) */
export type LatencyMode = 'fast' | 'balanced' | 'saving';

/** 말소리 감도: low = 가까이에서 말한 큰 목소리만 / normal / high = 작은 목소리도 */
export type MicSensitivity = 'low' | 'normal' | 'high';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Settings {
  /** auto: 키로 쓸 수 있는 모델 여러 개를 묶어 가장 빠른 것을 자동으로 / manual: geminiModel(+대체 모델)만 */
  geminiModelMode: 'auto' | 'manual';
  /** 자동일 때: fast = 빠르고 무료 한도가 넉넉한 Flash-Lite 우선, quality = 더 자연스러운 Flash 우선 */
  modelPreference: 'fast' | 'quality';
  /** 첫 응답이 늦으면 다른 모델로 한 번 더 보내 먼저 온 답을 쓴다 (무료 한도는 조금 더 씀) */
  hedgeRequests: boolean;
  /** (시험) Gemini Live 로 말하는 동안 바로 번역. 안 되면 기존 방식으로 자동으로 바뀐다 */
  liveMode: boolean;
  /** Live 실시간 번역 모델 */
  liveModel: string;
  /** 마지막 연결 테스트에서 받은, 이 키로 쓸 수 있는 Live 모델 목록 */
  liveModels: string[];
  /** 처음 설정(키·언어·마이크)을 마쳤는지 */
  onboarded: boolean;
  /** 처음 실행 때 뜨는 사용 방법 안내를 봤는지 (예전부터 쓰던 사람도 한 번은 본다) */
  guideSeen: boolean;
  /** 새 버전을 미리 받아 두었다가 프로그램을 닫을 때 설치한다 */
  autoUpdate: boolean;
  /** 학생·보호자 동의 안내를 확인했는지 */
  consentAcknowledged: boolean;
  geminiModel: string;
  /** 마지막 연결 테스트에서 받은, 이 키로 쓸 수 있는 모델 목록 */
  geminiModels: string[];
  /** 일일 한도를 다 쓰면 넘어갈 모델 ('' = 사용 안 함) */
  geminiFallbackModel: string;
  translator: TranslatorEngine;
  claudeModel: string;
  /** 학급 학생들의 언어 = 교사 발화를 번역할 언어 */
  studentLanguages: string[];
  /** 오버레이에 보여줄 번역 언어 (studentLanguages 의 일부, 최대 3개) */
  overlayLanguages: string[];
  showKoreanOnOverlay: boolean;
  /** '' = 시스템 기본 마이크 */
  teacherMicId: string;
  /** '' = 학생 마이크 없음 */
  studentMicId: string;
  /** teacher: 교사 마이크는 한국어 고정 / auto: 한 마이크로 교사·학생 모두 (언어로 구분) */
  teacherMicMode: 'teacher' | 'auto';
  /** 말소리 감도: 배운 교사 목소리 크기보다 얼마나 작은 소리까지 받을지 */
  micSensitivity: MicSensitivity;
  /** 마이크마다 배운 교사 목소리 크기 (dB). 장치 id → 값 ('' = 기본 마이크) */
  micVoiceLevels: Record<string, number>;
  /** 모델별 일일 요청 한도 기본값 (Google 이 429 로 알려 주면 그 값을 배워 씀) */
  dailyRequestLimit: number;
  /** 모델별 분당 요청 한도 기본값 */
  requestsPerMinute: number;
  /** 한 줄에 하나: 한국어 = 번역어 (예: 광합성 = photosynthesis) */
  glossary: string;
  overlayFontSize: number;
  overlayBounds: Bounds | null;
  /** 마지막으로 고른 위치 버튼 (직접 끌어 옮기면 null) */
  overlayAnchor: OverlayAnchor | null;
  /** 자막 창을 띄울 화면 (null = 프로젝터가 있으면 프로젝터) */
  overlayDisplayId: number | null;
  /** 화면 너비 대비 자막 창 너비 (%) */
  overlayWidthPct: number;
  overlayHeight: number;
  latencyMode: LatencyMode;
  studentLinkEnabled: boolean;
  studentLinkPort: number;
  /** 설정 파일 형식 버전 (이전 버전 기본값을 바꿀 때 사용) */
  settingsVersion: number;
}

export const SETTINGS_VERSION = 3;

export const DEFAULT_SETTINGS: Settings = {
  geminiModelMode: 'auto',
  modelPreference: 'fast',
  hedgeRequests: true,
  liveMode: false,
  liveModel: DEFAULT_LIVE_MODEL,
  liveModels: [],
  onboarded: false,
  guideSeen: false,
  autoUpdate: true,
  consentAcknowledged: false,
  geminiModel: 'gemini-3.1-flash-lite',
  geminiModels: [],
  geminiFallbackModel: '',
  translator: 'gemini',
  claudeModel: 'claude-opus-5-5',
  studentLanguages: ['vi', 'zh'],
  overlayLanguages: ['vi', 'zh'],
  showKoreanOnOverlay: true,
  teacherMicId: '',
  studentMicId: '',
  teacherMicMode: 'auto',
  micSensitivity: 'normal',
  micVoiceLevels: {},
  dailyRequestLimit: 500,
  requestsPerMinute: 15,
  glossary: '',
  overlayFontSize: 30,
  overlayBounds: null,
  overlayAnchor: 'bottom-center',
  overlayDisplayId: null,
  overlayWidthPct: 90,
  overlayHeight: 280,
  latencyMode: 'fast',
  studentLinkEnabled: false,
  studentLinkPort: 8787,
  settingsVersion: SETTINGS_VERSION,
};

export interface UpdateStatus {
  /**
   * off 쓸 수 없는 실행, idle 아직 확인 안 함, latest 최신, waiting 수업이 끝나면 받음, ready 설치할 준비 됨,
   * manual 선생님이 직접 받아야 함
   */
  phase: 'off' | 'idle' | 'checking' | 'latest' | 'waiting' | 'downloading' | 'ready' | 'manual' | 'error';
  /** 새 버전 번호 (없으면 '') */
  version: string;
  percent: number;
  /** manual 인 까닭: 압축판 / 저절로 설치되지 않음 */
  reason?: 'portable' | 'failed';
}

export interface Caption {
  id: string;
  /** 말한 순서 (동시에 여러 요청을 보내므로 화면은 이 순서로 정렬) */
  seq: number;
  ts: number;
  speaker: Speaker;
  /** 말한 언어 (ISO 639-1) */
  lang: string;
  transcript: string;
  /** 언어 코드 → 번역문 */
  translations: Record<string, string>;
  latencyMs: number;
  /** false 면 아직 받는 중 (같은 id 로 다시 온다) */
  final: boolean;
  /** true 면 이 자막을 지운다 (받는 중에 보여줬지만 잡음·지어낸 글로 판단됨) */
  removed?: boolean;
}

/** 화면이 끊은 말 구간의 정보 */
export interface SegmentInfo {
  /** 쉼에서 끊은 말 한 덩이 번호 (길어서 강제로 자른 구간들은 같은 번호). Live 모드에서 같은 말의 소리와 구간을 잇는다 */
  utterance: number;
  /** 말소리로 판별된 길이 (초) */
  speechSec: number;
  /** 말이 끝난 뒤 쉼을 확인하느라 기다린 시간 (ms, 말하는 중에 자른 구간은 0) */
  endedAgoMs: number;
  /** 교사 목소리 크기를 아직 모르거나 그보다 한참 작은 소리 (멀리서 들린 말·떠드는 소리일 수 있다) */
  doubtful?: boolean;
}

export type QuotaPressure = 'normal' | 'saving' | 'exhausted';

/** 묶음 안 모델 하나의 상태 (화면 표시용) */
export interface ModelInfo {
  id: string;
  /** ready: 바로 씀 / limited: 분당 한도로 잠시 대기 / cooldown: 오류가 이어져 잠시 쉼 / exhausted: 오늘 한도 소진 / gone: 이 키로 못 씀 */
  state: 'ready' | 'limited' | 'cooldown' | 'exhausted' | 'gone';
  used: number;
  dailyLimit: number;
  /** 최근 응답 시간 (ms), 잰 적이 없으면 null */
  latencyMs: number | null;
}

export interface QuotaStatus {
  /** 오늘 쓴 요청 (묶음 전체) */
  used: number;
  /** 오늘 한도 (묶음 전체, 일부는 기본값으로 짐작한 값) */
  limit: number;
  remaining: number;
  /** 남은 요청으로 수업을 대략 몇 분 더 할 수 있는지 */
  minutesLeft: number;
  /** 한도 기준 날짜 (태평양 시간, Google 일일 한도 초기화 기준) */
  day: string;
  /** 다음 초기화 시각 (ms) */
  resetAt: number;
  pressure: QuotaPressure;
  /** 모든 모델이 한도로 기다리는 중이면 다시 보낼 수 있는 시각 (ms) */
  waitUntil: number | null;
  queued: number;
  /** 지금 주로 쓰는 모델 */
  model: string;
  models: ModelInfo[];
  /** 최근 자막이 말이 끝난 뒤 나오기까지 걸린 시간 (ms, 평균) */
  recentLatencyMs: number | null;
}

/** Live 모드 상태 (화면 표시용) */
export interface LiveStatus {
  /** off: 꺼짐 / idle: 켜짐, 수업 전 / connecting: 연결 중 / on: Live 로 자막을 만드는 중 / fallback: 안 돼서 기존 방식으로 */
  state: 'off' | 'idle' | 'connecting' | 'on' | 'fallback';
  model: string;
  /** 연결된 세션 수 / 연 세션 수 (목표 언어마다 하나) */
  ready: number;
  wanted: number;
  /** fallback 이면 그 이유 */
  message: string;
}

export interface StatusMessage {
  level: 'info' | 'warn' | 'error';
  text: string;
  ts: number;
}

/** 저장된 키를 가린 형태 (예: AIza…x9Qk). 없으면 null */
export interface KeyStatus {
  gemini: string | null;
  claude: string | null;
  aihub: string | null;
}

/** AI 허브 데이터셋 (검색 결과 한 줄) */
export interface AihubDataset {
  id: string;
  name: string;
  url: string;
  realm: string;
  year: string;
  types: string[];
  fileSizeBytes: number | null;
  downloads: string;
}

export interface AihubSection {
  title: string;
  items: { key: string; label: string; value: string }[];
}

export interface AihubFile {
  path: string;
  size: number;
}

export interface AihubDetail {
  id: string;
  name: string;
  url: string;
  intro: string;
  keywords: string[];
  sections: AihubSection[];
  /** API 로 받을 수 있는 파일 (경로순, 앞부분만) */
  files: AihubFile[];
  fileCount: number;
  fileTotalBytes: number;
}

export interface AihubSearchResult {
  ok: boolean;
  message: string;
  total: number;
  items: AihubDataset[];
}

export interface StudentLinkStatus {
  enabled: boolean;
  urls: string[];
  clients: number;
  error: string | null;
}

export interface DisplayInfo {
  id: number;
  label: string;
  primary: boolean;
}

export interface OverlayPlacement {
  displayId: number | null;
  anchor: OverlayAnchor | null;
  widthPct: number;
  height: number;
}

export interface TestResult {
  ok: boolean;
  message: string;
  /** Gemini: 이 키로 쓸 수 있는 모델 목록 */
  models?: string[];
  /** Gemini: 이 키로 쓸 수 있는 Live 모델 목록 */
  liveModels?: string[];
  recommendedModel?: string;
}

/** preload 가 window.api 로 노출하는 기능 */
export interface RendererApi {
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  getKeyStatus(): Promise<KeyStatus>;
  saveKey(provider: KeyProvider, key: string): Promise<KeyStatus>;
  clearKey(provider: KeyProvider): Promise<KeyStatus>;
  testKey(provider: KeyProvider): Promise<TestResult>;
  startSession(): Promise<{ ok: boolean; message: string }>;
  stopSession(): Promise<void>;
  sendSegment(channel: Channel, pcm16k: Float32Array, info?: SegmentInfo): void;
  /** 말하는 중 (약 1초마다): 연결을 미리 열어 둘 때 쓴다 */
  noteSpeaking(channel: Channel): void;
  /** Live 모드: 말하는 동안의 소리 (약 0.1초씩) */
  sendAudio(channel: Channel, utterance: number, pcm16k: Float32Array): void;
  /** Live 모드: 말 한 덩이가 끝남. kept=false 면 화면이 그 말을 잡음·떠드는 소리로 보고 버렸다 (자막을 내지 않는다) */
  endAudio(channel: Channel, utterance: number, kept: boolean): void;
  testLive(): Promise<TestResult>;
  getLiveStatus(): Promise<LiveStatus>;
  onLiveStatus(cb: (status: LiveStatus) => void): () => void;
  getQuota(): Promise<QuotaStatus>;
  getStudentLink(): Promise<StudentLinkStatus>;
  openExternal(url: string): Promise<void>;
  onCaption(cb: (caption: Caption) => void): () => void;
  onQuota(cb: (status: QuotaStatus) => void): () => void;
  onStatus(cb: (msg: StatusMessage) => void): () => void;
  onSettings(cb: (settings: Settings) => void): () => void;
  onStudentLink(cb: (status: StudentLinkStatus) => void): () => void;
  onToggleListening(cb: () => void): () => void;
  /** 키 오류 등으로 수업 듣기가 멈췄을 때 */
  onSessionStopped(cb: (reason: string) => void): () => void;
  /** 지금 듣는 중인지 (자막 창의 멈춤 버튼 표시용) */
  getListening(): Promise<boolean>;
  onListening(cb: (on: boolean) => void): () => void;
  /** 자막 창에서 멈춤/다시 시작을 누름 (Ctrl+Alt+P 와 같음) */
  requestToggleListening(): void;
  onOverlayMoveMode(cb: (on: boolean) => void): () => void;

  // AI 허브 (교사 본인 키)
  aihubSearch(keyword: string): Promise<AihubSearchResult>;
  aihubDetail(id: string): Promise<{ ok: boolean; message: string; detail?: AihubDetail }>;

  /** 프로그램 버전 (예: 0.6.2) */
  getVersion(): Promise<string>;
  getUpdate(): Promise<UpdateStatus>;
  checkUpdate(): Promise<void>;
  /** 지금 끝내고 새 버전을 설치한다 (준비되지 않았거나 수업 중이면 false) */
  installUpdate(): Promise<boolean>;
  onUpdate(cb: (status: UpdateStatus) => void): () => void;
  /** 자막 창 문제 보고용 정보 (화면 배치·자막 창 자리·최근 기록) */
  getOverlayReport(): Promise<string>;

  // 자막 창 위치·모양
  getDisplays(): Promise<DisplayInfo[]>;
  onDisplays(cb: (displays: DisplayInfo[]) => void): () => void;
  placeOverlay(placement: OverlayPlacement): Promise<void>;
  setOverlayVisible(visible: boolean): Promise<void>;
  onOverlayVisible(cb: (visible: boolean) => void): () => void;
  toggleMoveMode(): Promise<void>;

  // 자막 창(오버레이) 안에서만 쓰는 기능
  /** 도구 막대·모서리의 자리 (창 안 좌표) — main 이 커서가 그 위에 있을 때만 클릭을 받게 한다 */
  setOverlayTools(rects: Bounds[]): void;
  /** 커서가 자막 창 위에 올라왔는지 (main 이 커서 자리로 판단) */
  onOverlayHover(cb: (on: boolean) => void): () => void;
  overlayPointer(kind: 'move' | 'resize', phase: 'start' | 'end'): void;
  nudgeOverlayFont(delta: number): void;
}
