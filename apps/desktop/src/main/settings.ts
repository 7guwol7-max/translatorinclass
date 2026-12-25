// 설정 저장/불러오기 (userData/settings.json). 들어온 값은 항상 검증해서 저장한다.
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, SETTINGS_VERSION, type Bounds, type OverlayAnchor, type Settings } from '../shared/types';
import { MAX_OVERLAY_LANGUAGES, MAX_STUDENT_LANGUAGES, isKnownLanguage } from '../shared/languages';

const MODEL_ID = /^[a-z0-9][a-z0-9.\-]{1,80}$/;

export function sanitizeSettings(input: Partial<Settings>, base: Settings = DEFAULT_SETTINGS): Settings {
  const s: Settings = { ...base };
  const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  const int = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : undefined;

  if (input.geminiModelMode === 'auto' || input.geminiModelMode === 'manual') s.geminiModelMode = input.geminiModelMode;
  if (input.modelPreference === 'fast' || input.modelPreference === 'quality') s.modelPreference = input.modelPreference;
  if (typeof input.hedgeRequests === 'boolean') s.hedgeRequests = input.hedgeRequests;
  if (typeof input.liveMode === 'boolean') s.liveMode = input.liveMode;
  const lm = str(input.liveModel)?.trim().replace(/^models\//, '');
  if (lm && MODEL_ID.test(lm)) s.liveModel = lm;
  if (Array.isArray(input.liveModels)) {
    s.liveModels = input.liveModels.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m)).slice(0, 100);
  }
  if (typeof input.onboarded === 'boolean') s.onboarded = input.onboarded;
  if (typeof input.guideSeen === 'boolean') s.guideSeen = input.guideSeen;
  if (typeof input.autoUpdate === 'boolean') s.autoUpdate = input.autoUpdate;
  if (typeof input.consentAcknowledged === 'boolean') s.consentAcknowledged = input.consentAcknowledged;
  const gm = str(input.geminiModel)?.trim();
  if (gm && MODEL_ID.test(gm)) s.geminiModel = gm;
  if (Array.isArray(input.geminiModels)) {
    s.geminiModels = input.geminiModels.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m)).slice(0, 200);
  }
  const gf = str(input.geminiFallbackModel)?.trim();
  if (gf !== undefined && (gf === '' || MODEL_ID.test(gf))) s.geminiFallbackModel = gf;
  if (input.translator === 'gemini' || input.translator === 'claude') s.translator = input.translator;
  const cm = str(input.claudeModel)?.trim();
  if (cm && MODEL_ID.test(cm)) s.claudeModel = cm;

  if (Array.isArray(input.studentLanguages)) {
    const langs = [...new Set(input.studentLanguages.filter((l): l is string => typeof l === 'string' && isKnownLanguage(l) && l !== 'ko'))];
    if (langs.length > 0) s.studentLanguages = langs.slice(0, MAX_STUDENT_LANGUAGES);
  }
  const overlay = Array.isArray(input.overlayLanguages) ? input.overlayLanguages : s.overlayLanguages;
  s.overlayLanguages = [...new Set(overlay.filter((l): l is string => typeof l === 'string' && s.studentLanguages.includes(l)))].slice(0, MAX_OVERLAY_LANGUAGES);

  if (typeof input.showKoreanOnOverlay === 'boolean') s.showKoreanOnOverlay = input.showKoreanOnOverlay;
  const tm = str(input.teacherMicId, 300);
  if (tm !== undefined) s.teacherMicId = tm;
  const sm = str(input.studentMicId, 300);
  if (sm !== undefined) s.studentMicId = sm;
  if (input.teacherMicMode === 'teacher' || input.teacherMicMode === 'auto') s.teacherMicMode = input.teacherMicMode;
  if (input.micSensitivity === 'low' || input.micSensitivity === 'normal' || input.micSensitivity === 'high') s.micSensitivity = input.micSensitivity;
  if (input.micVoiceLevels && typeof input.micVoiceLevels === 'object' && !Array.isArray(input.micVoiceLevels)) {
    // 마이크별로 배운 교사 목소리 크기 (dB). 최근에 쓴 마이크 10개까지
    const levels: Record<string, number> = {};
    for (const [id, db] of Object.entries(input.micVoiceLevels as Record<string, unknown>).slice(-10)) {
      if (id.length <= 300 && typeof db === 'number' && Number.isFinite(db)) levels[id] = Math.round(Math.min(0, Math.max(-90, db)) * 10) / 10;
    }
    s.micVoiceLevels = levels;
  }
  s.dailyRequestLimit = int(input.dailyRequestLimit, 1, 100_000) ?? s.dailyRequestLimit;
  s.requestsPerMinute = int(input.requestsPerMinute, 1, 1_000) ?? s.requestsPerMinute;
  const glossary = str(input.glossary, 20_000);
  if (glossary !== undefined) s.glossary = glossary;
  s.overlayFontSize = int(input.overlayFontSize, 16, 96) ?? s.overlayFontSize;
  if (input.overlayBounds === null) s.overlayBounds = null;
  else if (isBounds(input.overlayBounds)) s.overlayBounds = input.overlayBounds;
  if (input.overlayAnchor === null) s.overlayAnchor = null;
  else if (typeof input.overlayAnchor === 'string' && ANCHORS.includes(input.overlayAnchor)) s.overlayAnchor = input.overlayAnchor;
  if (input.overlayDisplayId === null) s.overlayDisplayId = null;
  else if (typeof input.overlayDisplayId === 'number' && Number.isFinite(input.overlayDisplayId)) s.overlayDisplayId = input.overlayDisplayId;
  s.overlayWidthPct = int(input.overlayWidthPct, 30, 100) ?? s.overlayWidthPct;
  s.overlayHeight = int(input.overlayHeight, 100, 900) ?? s.overlayHeight;
  if (input.latencyMode === 'fast' || input.latencyMode === 'balanced' || input.latencyMode === 'saving') s.latencyMode = input.latencyMode;
  if (typeof input.studentLinkEnabled === 'boolean') s.studentLinkEnabled = input.studentLinkEnabled;
  s.studentLinkPort = int(input.studentLinkPort, 1024, 65535) ?? s.studentLinkPort;
  return s;
}

const ANCHORS: OverlayAnchor[] = [
  'top-left', 'top-center', 'top-right',
  'middle-left', 'middle-center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right',
];

/** 이전 버전 설정 파일을 지금 형식으로 */
export function migrateSettings(raw: Partial<Settings>): Partial<Settings> {
  const out = { ...raw };
  const version = out.settingsVersion ?? (Object.keys(raw).length > 0 ? 1 : SETTINGS_VERSION);
  if (version < 2) {
    // v0.1.0 의 분당 10회 기본값 → 15회
    if (out.requestsPerMinute === 10) out.requestsPerMinute = DEFAULT_SETTINGS.requestsPerMinute;
  }
  if (version < 3) {
    // v0.5: 모델 하나 고정 → 여러 모델 자동. 예전에 고른 Flash/Flash-Lite 는 선호로 옮긴다.
    // 이미 쓰던 사람은 처음 설정 화면을 다시 보지 않는다.
    out.geminiModelMode = 'auto';
    out.modelPreference = typeof raw.geminiModel === 'string' && raw.geminiModel.includes('flash') && !raw.geminiModel.includes('flash-lite') ? 'quality' : 'fast';
    out.onboarded = true;
  }
  out.settingsVersion = SETTINGS_VERSION;
  return out;
}

function isBounds(v: unknown): v is Bounds {
  if (!v || typeof v !== 'object') return false;
  const b = v as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((k) => typeof b[k] === 'number' && Number.isFinite(b[k]));
}

export class SettingsStore {
  private current: Settings;
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    this.file = path.join(dir, 'settings.json');
    let loaded: Partial<Settings> = {};
    try {
      loaded = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Settings>;
    } catch {
      // 처음 실행이거나 파일이 깨졌으면 기본값
    }
    this.current = { ...sanitizeSettings(migrateSettings(loaded), DEFAULT_SETTINGS), settingsVersion: SETTINGS_VERSION };
  }

  get(): Settings {
    return this.current;
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    this.current = sanitizeSettings(patch, this.current);
    // 거의 동시에 두 번 저장해도 섞이지 않게 차례로 쓴다 (섞이면 파일이 깨져 다음에 설정이 모두 초기화된다)
    const turn = this.writing.then(() => this.write());
    this.writing = turn.catch(() => undefined);
    await turn;
    return this.current;
  }

  /** 임시 파일에 다 쓴 뒤 이름을 바꾼다: 쓰는 도중 PC 가 꺼져도 앞 설정이 남는다 */
  private async write(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const text = JSON.stringify(this.current, null, 2);
    const temp = `${this.file}.tmp`;
    try {
      await fs.writeFile(temp, text, 'utf8');
      await fs.rename(temp, this.file);
    } catch {
      await fs.writeFile(this.file, text, 'utf8'); // 백신 등이 이름 바꾸기를 막으면 바로 쓴다
    }
  }
}
