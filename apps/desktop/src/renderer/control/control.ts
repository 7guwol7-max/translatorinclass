// 교사용 컨트롤 창: 처음 안내와 처음 설정, 수업 화면(칠판 모양 자막 기록·시작 버튼), 사용 방법, 설정 화면들
import type {
  AihubDataset,
  AihubDetail,
  Caption,
  ModelInfo,
  Channel,
  DisplayInfo,
  KeyProvider,
  LatencyMode,
  LiveStatus,
  MicSensitivity,
  OverlayAnchor,
  QuotaPressure,
  QuotaStatus,
  Settings,
  StatusMessage,
  StudentLinkStatus,
  UpdateStatus,
} from '../../shared/types';
import { MAX_OVERLAY_LANGUAGES, MAX_STUDENT_LANGUAGES, STUDENT_LANGUAGES, languageInfo, toggleStudentLanguage } from '../../shared/languages';
import { MicCapture, listMicrophones } from '../audio/capture';
import { CLAUDE_MODELS } from '../../shared/claude-models';
import { liveTranslateModels } from '../../shared/live';
import { GuideTour, markGuideDone, renderGuidePage } from './guide';
import { releaseNotesUrl, updateView } from './update';
import '../global';

const api = window.api;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let settings: Settings;
let listening = false;
/** 수업 상태. 시작·끝내기는 겹치지 않게 이 값으로 막는다 (겹치면 마이크가 두 번 열려 같은 말을 두 번 보낸다) */
let phase: 'idle' | 'starting' | 'on' | 'stopping' = 'idle';
/** 시작하는 도중에 멈추라고 했다 */
let startCancelled = false;
let captures: MicCapture[] = [];
let pressure: QuotaPressure = 'normal';
let overlayVisible = true;
let displays: DisplayInfo[] = [];
let liveStatus: LiveStatus | null = null;
/** 처음 쓰는 교사 마이크: 선생님 목소리를 익힐 때까지 자막을 보내지 않는 중 (heldFrames: 그동안 말소리로 받은 칸 수) */
let voiceLearning: { capture: MicCapture; heldFrames: number; hinted: boolean } | null = null;
/** 목소리를 익히지 못한 채 말소리를 이만큼(약 8초) 받으면 마이크 가까이에서 말하거나 바로 시작하라고 알린다 */
const VOICE_LEARN_HINT_FRAMES = 250;
/** 목소리를 익힌 때 (익혔다는 안내를 몇 초 동안 수업 화면에 둔다) */
let voiceLearnedAt = -Infinity;
const VOICE_LEARNED_NOTE = '목소리를 익혔어요 ✓ 이제 말하면 자막이 떠요. 이보다 한참 작은 소리(멀리서 떠드는 소리)는 보내지 않아요.';
const LISTENING_NOTE = '평소처럼 말하세요. 말이 끝나고 보통 1~2초 뒤 자막이 떠요.';
const levels = { teacher: -90, student: -90 };
/** 마이크마다 지금 말소리로 받는 문턱(dB)과 마지막으로 말소리를 받은 시각 */
const gates = { teacher: -90, student: -90 };
const speakingAt = { teacher: 0, student: 0 };

const ANCHOR_LABEL: Record<OverlayAnchor, string> = {
  'top-left': '위 왼쪽', 'top-center': '위 가운데', 'top-right': '위 오른쪽',
  'middle-left': '가운데 왼쪽', 'middle-center': '한가운데', 'middle-right': '가운데 오른쪽',
  'bottom-left': '아래 왼쪽', 'bottom-center': '아래 가운데', 'bottom-right': '아래 오른쪽',
};

// ── 공통 ───────────────────────────────────────────────────────

async function save(patch: Partial<Settings>): Promise<void> {
  const micChanged = 'teacherMicId' in patch || 'studentMicId' in patch || 'teacherMicMode' in patch;
  settings = await api.updateSettings(patch);
  render();
  if ('latencyMode' in patch) applyTuning();
  if ('micSensitivity' in patch) {
    for (const c of [...captures, micTest, wizCapture]) c?.setSensitivity(settings.micSensitivity);
  }
  if (micChanged && phase !== 'idle') await restartCaptures('마이크 설정을 바꿔 다시 연결했습니다.');
}

// ── 마이크별 교사 목소리 크기 (먼 잡담을 거르는 기준) ───────────

/** 마지막으로 본 마이크 목록에서 'Windows 기본 마이크'가 실제로 어느 장치인지 */
let defaultMicId = '';
function noteDefaultMic(devices: MediaDeviceInfo[]): void {
  const base = devices.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
  const same = devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications' && base?.groupId && d.groupId === base.groupId);
  // 한 사운드 카드에 입력이 여러 개면 묶음이 같다: 이름이 '기본값 - (이름)'처럼 끝나는 쪽을 고른다
  defaultMicId = (same.find((d) => d.label !== '' && base?.label.endsWith(d.label)) ?? (same.length === 1 ? same[0] : undefined))?.deviceId ?? '';
}

/** 목소리 크기는 실제 마이크마다 따로 기억한다 ('기본 마이크'로 골랐으면 지금 기본인 장치) */
const micKey = (deviceId: string) => deviceId || defaultMicId || 'default';

function voiceLevelFor(deviceId: string): number | null {
  return settings.micVoiceLevels[micKey(deviceId)] ?? null;
}

const pendingVoice = new Map<string, number>();
async function saveVoiceLevels(): Promise<void> {
  if (pendingVoice.size === 0) return;
  const next = { ...settings.micVoiceLevels };
  // 최근에 쓴 마이크가 뒤로 가게 (설정에는 10개까지만 남는다)
  for (const [key, db] of pendingVoice) {
    delete next[key];
    next[key] = db;
  }
  pendingVoice.clear();
  await save({ micVoiceLevels: next }).catch(() => undefined); // 저장하지 못해도 수업은 시작할 수 있게
}
const flushVoiceLevels = debounce(() => void saveVoiceLevels(), 5_000);

/** key: 마이크를 연 때의 micKey (여는 동안 Windows 기본 마이크가 바뀌어도 들은 장치에 적는다) */
function rememberVoiceLevel(key: string, db: number): void {
  pendingVoice.set(key, Math.round(db * 10) / 10);
  // 처음 익힌 목소리는 바로 저장한다 (곧바로 끄더라도 다음 수업에 다시 익히지 않게)
  if (settings.micVoiceLevels[key] === undefined) void saveVoiceLevels();
  else flushVoiceLevels();
}

function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function showPage(name: string): void {
  document.querySelectorAll<HTMLElement>('.nav').forEach((b) => {
    b.classList.toggle('active', b.dataset.page === name);
    b.toggleAttribute('aria-current', b.dataset.page === name);
  });
  document.querySelectorAll<HTMLElement>('.page').forEach((p) => p.classList.toggle('active', p.dataset.page === name));
  document.body.dataset.page = name;
  $('content').scrollTop = 0;
  if (name === 'live') $('log').scrollTop = $('log').scrollHeight; // 숨은 동안 온 자막까지
  if (name !== 'mic') void stopMicTest();
}

/** 안내·설정 창이 떠 있는 동안 뒤 화면은 누르거나 Tab 으로 갈 수 없게 */
function syncModal(): void {
  $('shell').inert = [...document.querySelectorAll('.modal')].some((m) => !m.classList.contains('hidden'));
}

// ── 화면 그리기 ────────────────────────────────────────────────

function chip(label: string, sub: string, checked: boolean, onChange: (on: boolean) => void, disabled = false, lang = ''): HTMLLabelElement {
  const wrap = el('label', 'chip');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => onChange(input.checked));
  const span = el('span', '', label);
  if (sub) {
    const small = el('small', '', sub);
    if (lang) small.lang = lang;
    span.append(small);
  }
  wrap.append(input, span);
  return wrap;
}

/** 학생 언어 고르기 칩 (학생 언어 화면·처음 설정 공용). 바꿀 수 없으면 원래대로 다시 그린다 */
function languageChip(l: (typeof STUDENT_LANGUAGES)[number], redraw: () => void): HTMLLabelElement {
  const checked = settings.studentLanguages.includes(l.code);
  const full = settings.studentLanguages.length >= MAX_STUDENT_LANGUAGES;
  return chip(l.ko, l.native, checked, (on) => {
    const next = toggleStudentLanguage(settings, l.code, on);
    if (next) void save(next).then(redraw);
    else redraw(); // 최소 하나는 남긴다
  }, full && !checked, l.code);
}

function languageLimitNote(): string {
  const n = settings.studentLanguages.length;
  return n >= MAX_STUDENT_LANGUAGES ? `${MAX_STUDENT_LANGUAGES}개까지 고를 수 있어요. 다른 언어를 고르려면 하나를 빼 주세요.` : `${n}개 골랐어요 (최대 ${MAX_STUDENT_LANGUAGES}개)`;
}

function renderLanguages(): void {
  $('studentLangs').replaceChildren(
    ...STUDENT_LANGUAGES.map((l) =>
      languageChip(l, render),
    ),
  );
  $('langLimit').textContent = languageLimitNote();
  $('overlayLangs').replaceChildren(
    ...settings.studentLanguages.map((code) => {
      const on = settings.overlayLanguages.includes(code);
      const info = languageInfo(code);
      return chip(info?.ko ?? code, info?.native ?? '', on, (checked) => {
        const next = checked ? [...settings.overlayLanguages, code] : settings.overlayLanguages.filter((c) => c !== code);
        void save({ overlayLanguages: next });
      }, !on && settings.overlayLanguages.length >= MAX_OVERLAY_LANGUAGES, code);
    }),
  );
}

function setRadio(name: string, value: string): void {
  document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`).forEach((r) => (r.checked = r.value === value));
}

function setValue(id: string, value: string | number): void {
  const input = $<HTMLInputElement>(id);
  if (document.activeElement !== input) input.value = String(value);
}

function renderOverlaySettings(): void {
  setValue('widthPct', settings.overlayWidthPct);
  setValue('heightPx', settings.overlayHeight);
  setValue('fontSize', settings.overlayFontSize);
  $('widthValue').textContent = `${settings.overlayWidthPct}%`;
  $('heightValue').textContent = `${settings.overlayHeight}px`;
  $('fontSizeValue').textContent = `${settings.overlayFontSize}px`;
  $('fontNow').textContent = String(settings.overlayFontSize);
  $<HTMLInputElement>('showKorean').checked = settings.showKoreanOnOverlay;
  document.querySelectorAll<HTMLButtonElement>('#anchorGrid button').forEach((b) => b.classList.toggle('active', b.dataset.anchor === settings.overlayAnchor));
  $('anchorNote').textContent = settings.overlayAnchor ? `${ANCHOR_LABEL[settings.overlayAnchor]}에 붙어 있어요` : '직접 옮긴 위치에 있어요';
  renderDisplays();
}

function renderDisplays(): void {
  const box = $('displayList');
  if (displays.length <= 1) {
    box.replaceChildren(el('span', 'hint', displays[0] ? `${displays[0].label} (화면이 하나예요)` : '화면 정보를 불러오는 중'));
    return;
  }
  const current = settings.overlayDisplayId;
  box.replaceChildren(
    ...displays.map((d) => {
      const b = el('button', '', d.label);
      b.type = 'button';
      b.classList.toggle('active', d.id === current || (current === null && !d.primary));
      b.addEventListener('click', () => void place({ displayId: d.id, anchor: settings.overlayAnchor ?? 'bottom-center' }));
      return b;
    }),
  );
}

function render(): void {
  renderLanguages();
  renderOverlaySettings();
  setRadio('micMode', settings.teacherMicMode);
  setRadio('micSensitivity', settings.micSensitivity);
  setRadio('translator', settings.translator);
  setRadio('latency', settings.latencyMode);
  setRadio('modelPref', settings.modelPreference);
  $<HTMLInputElement>('hedge').checked = settings.hedgeRequests;
  $<HTMLInputElement>('liveMode').checked = settings.liveMode;
  renderLiveModels();
  const manual = settings.geminiModelMode === 'manual';
  $<HTMLInputElement>('manualModel').checked = manual;
  $<HTMLInputElement>('geminiModel').disabled = !manual;
  $<HTMLInputElement>('geminiFallback').disabled = !manual;
  $<HTMLSelectElement>('claudeModel').value = settings.claudeModel;
  $<HTMLSelectElement>('claudeModel').disabled = settings.translator !== 'claude';
  setValue('geminiModel', settings.geminiModel);
  setValue('geminiFallback', settings.geminiFallbackModel);
  setValue('dailyLimit', settings.dailyRequestLimit);
  setValue('rpm', settings.requestsPerMinute);
  setValue('glossary', settings.glossary);
  $<HTMLInputElement>('linkEnabled').checked = settings.studentLinkEnabled;
  setValue('linkPort', settings.studentLinkPort);
  $<HTMLSelectElement>('teacherMic').value = settings.teacherMicId;
  $<HTMLSelectElement>('studentMic').value = settings.studentMicId;
  $('meterStudentWrap').classList.toggle('hidden', !settings.studentMicId);
  renderQuick();
  renderGuideDone();
  renderUpdate();
}

let update: UpdateStatus = { phase: 'idle', version: '', percent: 0 };
let version = '';

function renderUpdate(): void {
  const view = updateView(update, settings.autoUpdate, phase !== 'idle');
  $<HTMLInputElement>('autoUpdate').checked = settings.autoUpdate;
  $('updateTitle').textContent = view.title;
  $('updateNote').textContent = view.note;
  $('updateNote').classList.toggle('hidden', !view.note);
  $('updateInstall').classList.toggle('hidden', !view.install);
  $('updateGet').classList.toggle('hidden', !view.get);
  $('updateGet').textContent = view.get?.label ?? '';
  $('updateCheck').classList.toggle('hidden', !view.check);
  $('updateProgress').classList.toggle('hidden', update.phase !== 'downloading');
  ($('updateProgress').firstElementChild as HTMLElement).style.width = `${update.percent}%`;
  $('updateVersion').textContent = `지금 쓰는 버전 ${version}`;
  $('updateCard').classList.toggle('hidden', view.card === null);
  $('updateCardTitle').textContent = `새 버전 ${update.version}`;
  $('updateCardNote').textContent = view.card ?? '';
  $('updateCardButton').textContent = view.install ? '지금 설치' : '보기';
}

/** 수업 화면 위쪽 빠른 설정 칸 */
function renderQuick(): void {
  const langs = settings.studentLanguages.map((c) => languageInfo(c)?.ko ?? c);
  $('quickLangs').textContent = langs.length > 3 ? `${langs.slice(0, 3).join(', ')} 외 ${langs.length - 3}` : langs.join(', ');
  const mic = $<HTMLSelectElement>('teacherMic');
  const micName = mic.selectedOptions[0]?.textContent || '기본 마이크';
  $('quickMic').textContent = `${micName}${settings.teacherMicMode === 'auto' ? '' : ' (교사 전용)'}`;
  $('quickMic').title = micName;
  const where = settings.overlayAnchor ? ANCHOR_LABEL[settings.overlayAnchor] : '직접 옮긴 곳';
  $('quickOverlay').textContent = `${where}${overlayVisible ? '' : ' (숨김)'}`;
}

async function renderMics(): Promise<MediaDeviceInfo[]> {
  const mics = await listMicrophones();
  noteDefaultMic(mics);
  const option = (value: string, label: string) => Object.assign(el('option'), { value, textContent: label });
  const named = mics.map((m, i) => option(m.deviceId === 'default' ? '' : m.deviceId, m.label || `마이크 ${i + 1}`));
  const teacher = $<HTMLSelectElement>('teacherMic');
  teacher.replaceChildren(...(mics.some((m) => m.deviceId === 'default') ? [] : [option('', '시스템 기본 마이크')]), ...named);
  const student = $<HTMLSelectElement>('studentMic');
  student.replaceChildren(option('', '사용 안 함'), ...named.map((o) => o.cloneNode(true) as HTMLOptionElement).filter((o) => o.value !== ''));
  teacher.value = settings.teacherMicId;
  student.value = settings.studentMicId;
  return mics;
}

let lastQuota: QuotaStatus | null = null;

/** 152 → "2시간 32분", 40 → "40분" */
function formatMinutes(m: number): string {
  if (m <= 0) return '거의 없음';
  if (m < 60) return `약 ${m}분`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest >= 5 ? `약 ${h}시간 ${rest}분` : `약 ${h}시간`;
}

const MODEL_STATE: Record<ModelInfo['state'], string> = {
  ready: '사용 가능',
  limited: '잠시 대기 (분당 한도)',
  cooldown: '잠시 쉼 (오류)',
  exhausted: '오늘 다 씀',
  gone: '이 키로 못 씀',
};

function renderQuota(q: QuotaStatus): void {
  lastQuota = q;
  pressure = q.pressure;
  const leftPct = q.limit > 0 ? Math.max(0, Math.min(100, (q.remaining / q.limit) * 100)) : 0;
  const resetAt = new Date(q.resetAt);
  const day = resetAt.toDateString() === new Date().toDateString() ? '오늘' : '내일';
  const reset = `${day} ${resetAt.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })}`;
  const minutes = q.pressure === 'exhausted' ? '오늘 다 씀' : formatMinutes(q.minutesLeft);

  $('quotaBar').style.width = `${leftPct}%`;
  $('quotaText').textContent = minutes;
  const box = $('quota');
  box.classList.toggle('saving', q.pressure === 'saving');
  box.classList.toggle('exhausted', q.pressure === 'exhausted');
  box.title = `오늘 ${q.used.toLocaleString()} / ${q.limit.toLocaleString()}회 사용, ${reset}에 다시 채워짐`;

  $('usageReset').textContent = `${reset}에 다시 채워져요`;
  const ready = q.models.filter((m) => m.state !== 'gone' && m.state !== 'exhausted').length;
  $('usageSummary').textContent = q.pressure === 'exhausted'
    ? `오늘 무료 사용량을 모두 썼어요. ${reset}에 다시 채워져요.`
    : `지금 속도로 ${formatMinutes(q.minutesLeft)} 더 수업할 수 있어요. 모델 ${ready}개를 쓰는 중이에요.`;
  $('modelRows').replaceChildren(
    ...q.models.map((m) => {
      const tr = el('tr', `st-${m.state}${m.id === q.model ? ' current' : ''}`);
      const name = el('td', 'name', m.id);
      if (m.id === q.model) name.append(el('em', 'tag', '지금 쓰는 중'));
      tr.append(
        name,
        el('td', 'state', MODEL_STATE[m.state]),
        el('td', 'num', `${m.used.toLocaleString()} / ${m.dailyLimit.toLocaleString()}`),
        el('td', 'num', m.latencyMs === null ? '—' : `${(m.latencyMs / 1000).toFixed(1)}초`),
      );
      return tr;
    }),
  );

  renderLatency(q.recentLatencyMs);
  applyTuning();
}

/** Live 번역 모델 고르기: 이 키로 쓸 수 있는 것 + 지금 고른 것 */
function renderLiveModels(): void {
  const select = $<HTMLSelectElement>('liveModel');
  const models = [...new Set([...liveTranslateModels(settings.liveModels), settings.liveModel])];
  const listed = new Set(liveTranslateModels(settings.liveModels));
  const same = [...select.options].map((o) => o.value).join() === models.join();
  if (!same) {
    select.replaceChildren(...models.map((m) => Object.assign(el('option'), {
      value: m,
      textContent: listed.has(m) || settings.liveModels.length === 0 ? m : `${m} (이 키 목록에 없음)`,
    })));
  }
  select.value = settings.liveModel;
}

const LIVE_BADGE: Record<LiveStatus['state'], string> = {
  off: '꺼짐',
  idle: '켜짐, 수업 시작 때 연결',
  connecting: '연결 중',
  on: 'Live 로 자막 만드는 중',
  fallback: '지금 방식으로 바뀜',
};

function renderLive(status: LiveStatus): void {
  liveStatus = status;
  const badge = $('liveBadge');
  const count = status.wanted > 0 && (status.state === 'on' || status.state === 'connecting') ? ` (${status.ready}/${status.wanted})` : '';
  badge.textContent = LIVE_BADGE[status.state] + count;
  badge.classList.toggle('ok', status.state === 'on');
  badge.classList.toggle('warn', status.state === 'fallback');
  badge.title = status.message;
  renderLatency(lastQuota?.recentLatencyMs ?? null);
}

function renderLatency(ms: number | null): void {
  const live = liveStatus?.state === 'on' ? 'Live 모드: ' : '';
  const text = listening && ms !== null ? `${live}말이 끝나고 약 ${(ms / 1000).toFixed(1)}초 뒤 번역이 보여요` : '';
  // 목소리를 익히는 동안과 막 익힌 뒤 잠깐, 마이크를 기다리는 동안은 그 안내를 그대로 둔다
  if (!listening || voiceLearning || waitingForMic) return;
  $('heroSub').textContent =
    performance.now() - voiceLearnedAt < 10_000 ? VOICE_LEARNED_NOTE : text || LISTENING_NOTE;
}

function renderLink(link: StudentLinkStatus): void {
  const box = $('linkBox');
  box.replaceChildren();
  if (link.error) {
    box.append(el('p', 'notice warn', link.error));
    return;
  }
  if (!link.enabled) return;
  if (link.urls.length === 0) {
    box.append(el('p', 'notice warn', '네트워크 주소를 찾지 못했습니다. 교사 PC 가 학교 네트워크에 연결돼 있는지 확인하세요.'));
  }
  for (const url of link.urls) {
    const row = el('div', 'url');
    const code = el('code', '', url);
    const copy = el('button', 'btn primary', '복사');
    copy.type = 'button';
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(url).then(() => {
        copy.textContent = '복사됨 ✓';
        setTimeout(() => (copy.textContent = '복사'), 1500);
      });
    });
    row.append(code, copy);
    box.append(row);
  }
  box.append(el('span', 'count', `지금 접속한 학생 PC: ${link.clients}대`));
}

// ── 실시간 자막 기록 ───────────────────────────────────────────

const MAX_LOG = 200;
const shown = new Map<string, HTMLElement>();

function captionCard(c: Caption): HTMLElement {
  const box = el('article', `cap ${c.speaker}${c.final ? '' : ' partial'}`);
  box.dataset.seq = String(c.seq);
  const meta = el('div', 'meta');
  meta.append(
    el('span', 'who', c.speaker === 'teacher' ? '교사' : `학생 (${languageInfo(c.lang)?.ko ?? c.lang})`),
    el('span', '', new Date(c.ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
  );
  if (c.final) {
    const took = el('span', '', `${(c.latencyMs / 1000).toFixed(1)}초`);
    took.title = '말이 끝나고 자막이 나오기까지 걸린 시간';
    meta.append(took);
  }
  const text = el('div', 'text', c.transcript);
  text.lang = c.lang;
  box.append(meta, text);
  for (const [code, value] of Object.entries(c.translations)) {
    // 자막 창에 뜨는 언어는 자막 창과 같은 색으로
    const color = settings.overlayLanguages.indexOf(code);
    const tr = el('div', `tr${color >= 0 ? ` c${color}` : ''}`);
    const body = el('span', '', value);
    body.lang = code;
    tr.append(el('b', '', languageInfo(code)?.ko ?? code), body);
    if (languageInfo(code)?.rtl) body.dir = 'rtl';
    box.append(tr);
  }
  return box;
}

function addCaption(c: Caption): void {
  if (c.removed) {
    // 받는 중에 보여줬지만 잡음으로 판단된 자막
    shown.get(c.id)?.remove();
    shown.delete(c.id);
    if (shown.size === 0) showEmptyLog();
    return;
  }
  const log = $('log');
  log.querySelector('.empty-state')?.remove();
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 60;
  const card = captionCard(c);
  const existing = shown.get(c.id);
  if (existing) {
    existing.replaceWith(card);
  } else {
    // 동시에 보낸 요청은 끝나는 순서가 바뀔 수 있으므로 말한 순서(seq)대로 끼워 넣는다
    const after = [...log.children].find((n) => Number((n as HTMLElement).dataset.seq) > c.seq);
    if (after) log.insertBefore(card, after);
    else log.append(card);
  }
  shown.set(c.id, card);
  while (log.children.length > MAX_LOG) {
    const first = log.firstElementChild as HTMLElement;
    for (const [id, node] of shown) if (node === first) shown.delete(id);
    first.remove();
  }
  if (atBottom) log.scrollTop = log.scrollHeight;
  renderBoard();
}

/** 시작 전이고 자막 기록도 없으면 칠판 한가운데에 시작 버튼을 크게 둔다 */
function renderBoard(): void {
  $('board').classList.toggle('ready', !listening && shown.size === 0);
  $('clearLog').classList.toggle('hidden', shown.size === 0);
}

function showEmptyLog(): void {
  shown.clear();
  $('log').replaceChildren(el('p', 'empty-state', '말하면 여기에 자막이 쌓여요.'));
  renderBoard();
}

function addMessage(m: StatusMessage): void {
  const box = $('messages');
  const div = el('div', `msg ${m.level}`);
  div.append(el('time', '', new Date(m.ts).toLocaleTimeString('ko-KR')), document.createTextNode(m.text));
  box.prepend(div); // 최신이 위로
  while (box.children.length > 60) box.lastElementChild?.remove();
  if (m.level !== 'info') toast(m.level, m.text);
}

/** 어느 화면에 있든 보이도록 오른쪽 아래에 잠깐 띄운다 (같은 문구는 겹쳐 띄우지 않음) */
function toast(level: 'warn' | 'error' | 'ok', text: string): void {
  const box = $('toasts');
  if ([...box.children].some((n) => n.textContent === text)) return;
  const t = el('div', `toast ${level}`, text);
  box.append(t);
  while (box.children.length > 3) box.firstElementChild?.remove();
  setTimeout(() => t.classList.add('out'), level === 'error' ? 9000 : 6000);
  setTimeout(() => t.remove(), level === 'error' ? 9400 : 6400);
}

function note(level: StatusMessage['level'], text: string): void {
  addMessage({ level, text, ts: Date.now() });
}

// ── 듣기 시작/정지 ─────────────────────────────────────────────

function renderListening(): void {
  const starting = phase === 'starting';
  $('startStop').classList.toggle('stop', listening);
  $('startStopLabel').textContent = starting ? '시작하는 중' : listening ? '수업 끝내기' : '수업 시작';
  $('bigStartLabel').textContent = starting ? '시작하는 중' : listening ? '수업 끝내기' : hasGeminiKey ? '수업 시작' : '처음 설정 열기';
  $('board').classList.toggle('no-key', !hasGeminiKey);
  $('meters').classList.toggle('hidden', !listening);
  renderBoard();
  renderUpdate();
  const learning = listening && voiceLearning !== null;
  $('state').className = `status ${listening ? 'on' : 'off'}`;
  $('stateText').textContent = starting ? '시작하는 중' : learning ? '목소리 익히는 중' : listening ? '듣는 중' : '대기 중';
  $('bigStart').classList.toggle('stop', listening);
  $('skipVoiceLearn').classList.toggle('hidden', !learning);
  if (listening && waitingForMic) {
    $('state').className = 'status lost';
    $('stateText').textContent = '마이크 없음';
    $('heroTitle').textContent = '마이크를 꽂아 주세요';
    $('heroSub').textContent = '연결된 마이크가 없어요. 꽂으면 이어서 자막을 띄워요.';
    renderLatency(null);
    return;
  }
  if (learning) {
    $('heroTitle').textContent = '선생님 목소리를 익히는 중이에요';
    $('heroSub').textContent = voiceLearning?.hinted
      ? '아직 목소리를 익히지 못했어요. 마이크 가까이에서 평소처럼 한 문장 말하거나, 아래 버튼을 눌러 바로 시작하세요.'
      : '이 마이크로는 처음이라 목소리 크기부터 익혀요. 평소 수업하듯 한 문장 말해 주세요. 익히면 바로 자막이 떠요.';
    renderLatency(null);
    return;
  }
  $('heroTitle').textContent = listening ? '듣고 있어요' : hasGeminiKey ? '수업을 시작할 준비가 됐어요' : '먼저 Gemini 키가 필요해요';
  $('heroSub').textContent = listening
    ? LISTENING_NOTE
    : hasGeminiKey ? '수업 시작을 누르고 말하면 학생 언어 자막이 떠요.' : '처음 설정에서 무료 키를 넣으면 바로 쓸 수 있어요. 3분이면 끝나요.';
  renderLatency(lastQuota?.recentLatencyMs ?? null);
}

/** 사용 방법의 준비 항목 가운데 이미 마친 것 */
function renderGuideDone(): void {
  markGuideDone({ key: hasGeminiKey, mic: voiceLevelFor(settings.teacherMicId) !== null });
}

// ── 소리 크기 막대 ─────────────────────────────────────────────

const BAR_COUNT = 24;
/** 이 시간 안에 말소리를 받았으면 '말하는 중'으로 칠한다 */
const SPEAKING_HOLD_MS = 200;

/** 소리 크기 막대: 말소리로 알아들은 막대는 초록. 문턱 선(gate) 아래의 소리는 자막으로 보내지 않는다 */
interface LevelView {
  bars: HTMLElement[];
  history: { v: number; on: boolean }[];
  gate: HTMLElement | null;
}

function makeBars(id: string, withGate = false): LevelView {
  const box = $(id);
  const bars = Array.from({ length: BAR_COUNT }, () => el('i'));
  box.replaceChildren(...bars);
  let gate: HTMLElement | null = null;
  if (withGate) {
    gate = el('s', 'gate hidden'); // 마이크를 여는 동안만 보인다
    gate.title = '이 선보다 작은 소리는 자막으로 보내지 않아요';
    box.append(gate);
    box.classList.add('with-gate');
  }
  return { bars, history: [], gate };
}

const levelValue = (db: number) => Math.max(0, Math.min(1, (db + 65) / 50));

/** dB 를 막대 높이로. 오래된 값이 왼쪽으로 흘러가게 그린다 */
function pushLevel(view: LevelView, db: number, speaking = false, gateDb?: number): void {
  view.history.push({ v: levelValue(db), on: speaking });
  while (view.history.length > view.bars.length) view.history.shift();
  view.bars.forEach((b, i) => {
    const h = view.history[i];
    b.style.height = `${Math.round(8 + (h?.v ?? 0) * 92)}%`;
    b.classList.toggle('on', Boolean(h?.on));
  });
  if (view.gate && gateDb !== undefined) {
    view.gate.style.bottom = `${8 + levelValue(gateDb) * 92}%`;
    view.gate.classList.remove('hidden');
  }
}

/** 마이크를 닫으면 막대를 비우고 문턱 선을 숨긴다 */
function clearLevel(view: LevelView | null): void {
  if (!view) return;
  view.history = [];
  view.bars.forEach((b) => {
    b.style.height = '8%';
    b.classList.remove('on');
  });
  view.gate?.classList.add('hidden');
}

let hero: LevelView | null = null;
let frameCount = 0;

function meterUpdate(): void {
  const width = (db: number) => `${Math.max(0, Math.min(100, ((db + 70) / 60) * 100))}%`;
  const now = performance.now();
  for (const m of ['teacher', 'student'] as const) {
    const id = m === 'teacher' ? 'meterTeacher' : 'meterStudent';
    $(id).style.width = width(levels[m]);
    $(id).classList.toggle('speaking', now - speakingAt[m] < SPEAKING_HOLD_MS);
    const gate = $(`${id}Gate`);
    gate.style.left = width(gates[m]);
    gate.classList.toggle('hidden', !listening);
  }
  // 수업 화면의 큰 막대는 초당 15번쯤만 옮긴다
  const speaking = listening && now - Math.max(speakingAt.teacher, speakingAt.student) < SPEAKING_HOLD_MS;
  if (hero && ++frameCount % 4 === 0) pushLevel(hero, listening ? Math.max(levels.teacher, levels.student) : -90, speaking);
  levels.teacher -= 3;
  levels.student -= 3;
  requestAnimationFrame(meterUpdate);
}

function applyTuning(): void {
  if (!settings) return;
  for (const c of captures) c.setTuning(settings.latencyMode, pressure);
}

/** 마이크를 열고 닫는 일은 한 번에 하나씩 */
let captureWork: Promise<unknown> = Promise.resolve();
function inTurn(work: () => Promise<void>): Promise<void> {
  const run = captureWork.then(work);
  captureWork = run.catch(() => undefined);
  return run;
}

/** 지금 듣는 마이크 (저장된 마이크가 빠져 있으면 설정과 다르다) */
let usingTeacherMic = '';
let usingStudentMic = '';
/** '기본 마이크'로 듣는 중이면 그때 실제로 연 장치 */
let openedDefaultMic = '';
/** 기본 마이크로 듣다가 빠진 장치: 다시 꽂혀 기본 마이크가 되면 돌아간다 */
let lostDefaultMic = '';
/** 수업 중인데 쓸 마이크가 하나도 없어 꽂기를 기다리는 중 */
let waitingForMic = false;

async function audioInputs(): Promise<MediaDeviceInfo[]> {
  return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
}

async function startCaptures(): Promise<void> {
  // 저장된 마이크가 빠져 있으면: 교사 마이크는 기본 마이크로, 학생 마이크는 건너뛴다
  const devices = await audioInputs();
  const present = new Set(devices.map((d) => d.deviceId));
  noteDefaultMic(devices);
  let teacherMic = settings.teacherMicId;
  if (teacherMic && !present.has(teacherMic)) {
    note('warn', '설정한 교사 마이크를 찾지 못해 기본 마이크를 씁니다.');
    teacherMic = '';
  }
  let studentMic = settings.studentMicId;
  if (studentMic && !present.has(studentMic)) {
    note('warn', '설정한 학생 마이크를 찾지 못해 학생 마이크 없이 시작합니다.');
    studentMic = '';
  }
  const teacherChannel: Channel = settings.teacherMicMode === 'auto' ? 'auto' : 'teacher';
  const specs: { deviceId: string; channel: Channel; meter: 'teacher' | 'student' }[] = [
    { deviceId: teacherMic, channel: teacherChannel, meter: 'teacher' },
  ];
  usingStudentMic = studentMic;
  // '기본 마이크'는 이름만 다를 뿐 다른 항목과 같은 장치일 수 있다: 같은 마이크를 두 번 열면 한 말이 자막 두 개로 나온다
  if (studentMic && studentMic === (teacherMic || defaultMicId)) {
    note('warn', '교사 마이크와 학생 마이크가 같은 장치라 하나로만 듣습니다. 한 마이크를 같이 쓰면 마이크 화면에서 교사·학생 같이 쓰기를 골라 주세요.');
    studentMic = '';
  }
  usingTeacherMic = teacherMic;
  openedDefaultMic = teacherMic === '' ? defaultMicId : '';
  if (openedDefaultMic === lostDefaultMic) lostDefaultMic = '';
  if (studentMic && studentMic !== teacherMic) specs.push({ deviceId: studentMic, channel: 'student', meter: 'student' });
  for (const spec of specs) {
    let warmAt = 0;
    let streamed = -1;
    let streamLive = false;
    const key = micKey(spec.deviceId);
    // 교사 마이크인데 이 마이크의 목소리 크기를 아직 모르면, 한 문장 들어 익힐 때까지 자막을 보내지 않는다
    const hold = spec.meter === 'teacher' && voiceLevelFor(spec.deviceId) === null;
    const capture: MicCapture = new MicCapture({
      deviceId: spec.deviceId,
      onSegment: (pcm, info) => api.sendSegment(spec.channel, pcm, info),
      onLevel: (db, speaking, gate) => {
        levels[spec.meter] = Math.max(levels[spec.meter], db);
        gates[spec.meter] = gate;
        if (!speaking) return;
        if (voiceLearning?.capture === capture && ++voiceLearning.heldFrames >= VOICE_LEARN_HINT_FRAMES && !voiceLearning.hinted) {
          voiceLearning.hinted = true;
          renderListening();
        }
        const now = performance.now();
        speakingAt[spec.meter] = now;
        // 말하는 동안 1초마다 알려 연결을 미리 열어 둔다 (말이 끝나면 바로 보내도록)
        if (now - warmAt >= 1_000) {
          warmAt = now;
          api.noteSpeaking(spec.channel);
        }
      },
      sensitivity: settings.micSensitivity,
      voiceDb: voiceLevelFor(spec.deviceId),
      onVoiceLevel: (db) => {
        rememberVoiceLevel(key, db);
        if (voiceLearning?.capture === capture && !capture.isHolding()) endVoiceLearning('learned');
      },
      holdUntilVoice: hold,
      onLost: () => void micLost(),
      // Live 모드면 말하는 동안 소리를 바로 보낸다. 말하는 도중에 켜면 다음 말부터 (앞부분이 빠진 자막이 나오지 않게)
      stream: {
        audio: (utterance, pcm) => {
          if (utterance !== streamed) {
            streamed = utterance;
            streamLive = settings.liveMode;
          }
          if (streamLive && settings.liveMode) api.sendAudio(spec.channel, utterance, pcm);
        },
        end: (utterance, kept) => {
          if (utterance === streamed && streamLive && settings.liveMode) api.endAudio(spec.channel, utterance, kept);
        },
      },
    });
    capture.setTuning(settings.latencyMode, pressure);
    captures.push(capture); // 여는 도중에 멈춰도 닫을 수 있게 먼저 넣는다
    if (!(await capture.start())) return;
    if (hold && capture.isHolding()) voiceLearning = { capture, heldFrames: 0, hinted: false };
    if (capture.fallback) {
      note('warn', '말소리 판별 모델을 불러오지 못해 간단한 방식으로 말소리를 구분합니다. 잡음이 자막으로 나올 수 있어요. 프로그램을 다시 설치해 주세요.');
    }
  }
  renderQuota(await api.getQuota());
}

async function stopCaptures(): Promise<void> {
  const current = captures;
  captures = [];
  voiceLearning = null;
  await Promise.all(current.map((c) => c.stop()));
}

async function restartCaptures(message: string): Promise<void> {
  try {
    await inTurn(async () => {
      if (phase !== 'on') return;
      await stopCaptures();
      waitingForMic = (await audioInputs()).length === 0;
      if (waitingForMic) {
        // 하나뿐인 마이크가 빠졌다: 수업을 끝내지 않고 다시 꽂기를 기다린다 (devicesChanged)
        renderListening();
        note('error', '연결된 마이크가 없어 자막을 만들지 못합니다. 마이크를 꽂으면 이어서 듣습니다.');
        return;
      }
      await startCaptures();
      renderListening();
      note('info', message);
    });
  } catch (error) {
    await stop(`마이크를 열지 못해 듣기를 멈췄습니다. 마이크 연결을 확인하고 다시 시작해 주세요. (${String(error)})`);
  }
}

/** 수업 중에 마이크가 빠짐: 남은 마이크로 이어 간다 */
async function micLost(): Promise<void> {
  if (phase !== 'on') return;
  note('warn', '마이크 연결이 끊겼습니다. 다른 마이크를 찾습니다.');
  await new Promise((done) => setTimeout(done, 500)); // Windows 가 장치 목록을 고칠 시간
  // 돌아갈 곳은 빠진 그 마이크뿐이다: 기본 마이크가 바뀔 때마다 따라가면, 수업 중에 꽂은 헤드셋이 잘 되던 마이크를 밀어낸다
  if (openedDefaultMic !== '' && !(await audioInputs()).some((d) => d.deviceId === openedDefaultMic)) lostDefaultMic = openedDefaultMic;
  await restartCaptures('연결된 마이크로 이어서 듣습니다.');
}

/** 마이크를 꽂거나 뺌: 목록을 고치고, 빠졌던 마이크가 돌아왔으면 그 마이크로 돌아간다 */
const devicesChanged = debounce(() => {
  void (async () => {
    const mics = await renderMics();
    renderQuick();
    const back = (wanted: string, using: string) => wanted !== '' && wanted !== using && mics.some((m) => m.deviceId === wanted);
    if (phase !== 'on') return;
    const defaultBack = settings.teacherMicId === '' && lostDefaultMic !== '' && defaultMicId === lostDefaultMic;
    if (waitingForMic) {
      if (mics.length > 0) await restartCaptures('마이크가 연결돼 이어서 듣습니다.');
    } else if (defaultBack || back(settings.teacherMicId, usingTeacherMic) || (usingStudentMic === '' && back(settings.studentMicId, usingStudentMic))) {
      await restartCaptures('쓰던 마이크가 다시 연결돼 그 마이크로 듣습니다.');
    }
  })();
}, 1_000);

async function start(): Promise<void> {
  if (phase !== 'idle') return;
  phase = 'starting';
  startCancelled = false;
  waitingForMic = false;
  lostDefaultMic = '';
  renderListening();
  try {
    await stopMicTest();
    await stopWizMic();
    const result = await api.startSession();
    if (!result.ok) {
      note('error', result.message);
      if (result.message.includes('Gemini API 키')) openWizard(1);
      else if (result.message.includes('키')) showPage('keys');
      return;
    }
    try {
      await inTurn(startCaptures);
    } catch (error) {
      await inTurn(stopCaptures);
      await api.stopSession();
      note('error', `마이크를 열지 못했습니다. 마이크 연결과 Windows 개인정보 설정(마이크 접근 허용)을 확인하세요. (${String(error)})`);
      return;
    }
    if (startCancelled) {
      await inTurn(stopCaptures);
      await api.stopSession();
      note('info', '듣기 멈춤');
      return;
    }
    listening = true;
    phase = 'on';
    note('info', voiceLearning ? '듣기 시작. 이 마이크로는 처음이라 선생님 목소리부터 익힙니다' : '듣기 시작');
    if (!settings.consentAcknowledged) note('warn', '학생·보호자 동의 안내를 아직 확인하지 않았어요. 사용 방법에서 처음 설정 다시 하기를 눌러 첫 단계에 표시해 주세요.');
  } finally {
    if (phase === 'starting') phase = 'idle';
    renderListening();
  }
}

/** 목소리 익히기를 마친다: learned(한 문장 듣고 익힘) 또는 skipped(선생님이 바로 시작을 누름) */
function endVoiceLearning(how: 'learned' | 'skipped'): void {
  const learning = voiceLearning;
  if (!learning) return;
  voiceLearning = null;
  if (how === 'skipped') {
    learning.capture.releaseHold();
    note('warn', '목소리를 익히지 않고 시작합니다. 익히기 전에는 멀리서 떠드는 소리가 자막으로 나올 수 있어요.');
  } else {
    voiceLearnedAt = performance.now();
    note('info', '선생님 목소리를 익혔어요. 이제부터 자막을 띄웁니다');
  }
  renderListening();
}

async function stop(reason?: string): Promise<void> {
  if (phase === 'starting') startCancelled = true;
  if (phase !== 'on') return;
  phase = 'stopping';
  try {
    await inTurn(stopCaptures); // 남은 말을 먼저 보내고
    void saveVoiceLevels();
    voiceLearnedAt = -Infinity;
    await api.stopSession();
  } finally {
    listening = false;
    phase = 'idle';
    renderListening();
  }
  note(reason ? 'error' : 'info', reason ?? '듣기 멈춤');
}

let toggledAt = -Infinity;

/** 시작/끝내기 버튼·단축키. 두 번 누른 것(더블클릭)은 한 번으로 본다 */
async function toggle(): Promise<void> {
  if (performance.now() - toggledAt < 800) return;
  toggledAt = performance.now();
  if (phase === 'idle') await start();
  else await stop();
}

// ── AI 허브 데이터 ─────────────────────────────────────────────

let hasAihubKey = false;
let hasGeminiKey = false;
let aihubSelected: string | null = null;
let aihubTurn = 0;

function formatBytes(n: number | null): string {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)}${units[i]}`;
}

/** "필리핀어(타갈로그어)" → "필리핀어": 괄호 설명은 검색어에서 뺀다 */
function aihubLanguageWord(code: string): string {
  return (languageInfo(code)?.ko ?? code).replace(/\(.*\)/, '').trim();
}

function renderAihubChips(): void {
  const words = [
    // AI 허브 검색은 낱말이 그대로 들어간 데이터만 찾아서, 언어 이름만 쓰는 편이 더 많이 찾는다
    ...settings.studentLanguages.map(aihubLanguageWord),
    '다국어 통번역',
    '통번역',
    '병렬 말뭉치',
  ];
  $('aihubChips').replaceChildren(
    ...words.map((w) => {
      const b = el('button', '', w);
      b.type = 'button';
      b.addEventListener('click', () => {
        $<HTMLInputElement>('aihubQuery').value = w;
        void aihubSearch(w);
      });
      return b;
    }),
  );
}

function datasetRow(d: AihubDataset): HTMLElement {
  const row = el('button', `ds${d.id === aihubSelected ? ' active' : ''}`);
  row.type = 'button';
  row.dataset.id = d.id;
  const body = el('div', 'ds-body');
  body.append(el('div', 'ds-name', d.name));
  const meta = el('div', 'ds-meta');
  for (const t of [d.realm, d.year && `${d.year}년`, ...d.types, formatBytes(d.fileSizeBytes), d.downloads && `다운로드 ${d.downloads}`]) {
    if (t) meta.append(el('span', '', t));
  }
  body.append(meta);
  row.append(body);
  row.addEventListener('click', () => void aihubShow(d.id));
  return row;
}

async function aihubSearch(keyword: string): Promise<void> {
  const status = $('aihubStatus');
  if (!hasAihubKey) {
    status.textContent = '먼저 API 키 화면에서 AI 허브 키를 저장해 주세요.';
    return;
  }
  if (!keyword) {
    status.textContent = '찾을 말을 입력해 주세요. 예: 러시아어';
    return;
  }
  status.textContent = '찾는 중…';
  const turn = ++aihubTurn;
  const result = await api.aihubSearch(keyword);
  if (turn !== aihubTurn) return; // 그사이 다른 말로 찾았다
  if (!result.ok) status.textContent = result.message;
  else status.textContent = result.items.length ? `'${keyword}' 검색: ${result.message}` : `'${keyword}' 이(가) 들어간 데이터셋이 없어요. '다국어 통번역' 처럼 여러 언어를 묶은 데이터도 찾아 보세요.`;
  $('aihubResults').replaceChildren(...result.items.map(datasetRow));
}

/** 파일 경로에서 모든 파일에 공통인 앞 폴더(데이터셋 이름)는 뺀다 */
function trimCommonFolder(paths: string[]): string[] {
  const first = paths[0]?.split('/') ?? [];
  let n = 0;
  while (n < first.length - 1 && paths.every((p) => p.split('/')[n] === first[n])) n++;
  return paths.map((p) => p.split('/').slice(n).join('/'));
}

function renderAihubFiles(d: AihubDetail): HTMLElement {
  const det = el('details');
  det.open = true;
  det.append(el('summary', '', `파일 ${d.fileCount}개 (${formatBytes(d.fileTotalBytes) || '크기 정보 없음'})`));
  if (d.fileCount === 0) {
    det.append(el('p', 'hint', 'API 로 받을 수 있는 파일 정보가 없어요. AI 허브 페이지에서 확인해 주세요.'));
    return det;
  }
  const list = el('ul', 'files');
  const names = trimCommonFolder(d.files.map((f) => f.path));
  d.files.forEach((f, i) => {
    const li = el('li');
    li.append(el('span', 'path', names[i]), el('span', 'size', formatBytes(f.size)));
    list.append(li);
  });
  det.append(list);
  if (d.fileCount > d.files.length) det.append(el('p', 'hint', `… 외 ${d.fileCount - d.files.length}개는 AI 허브 페이지에서 볼 수 있어요.`));
  det.append(el('p', 'hint', '데이터 파일은 AI 허브에서 이용 신청 후 받습니다. 대부분 재배포가 금지되어 있으니 이 PC 안에서만 쓰세요.'));
  return det;
}

function renderAihubDetail(d: AihubDetail): void {
  const box = $('aihubDetail');
  box.replaceChildren();
  box.append(el('h2', '', d.name));
  if (d.keywords.length) {
    const kw = el('div', 'ds-meta');
    for (const k of d.keywords.slice(0, 12)) kw.append(el('span', '', k));
    box.append(kw);
  }
  if (d.intro) box.append(el('p', 'intro', d.intro));
  const actions = el('div', 'btn-row');
  const open = el('button', 'btn primary', 'AI 허브에서 열기·이용 신청');
  open.type = 'button';
  open.addEventListener('click', () => void api.openExternal(d.url));
  actions.append(open);
  box.append(actions);
  for (const section of d.sections) {
    const det = el('details');
    // 구축량·라벨링 형식이 담긴 묶음을 먼저 펼쳐 둔다
    if (section.title.includes('메타데이터')) det.open = true;
    det.append(el('summary', '', section.title));
    const dl = el('dl');
    for (const item of section.items.slice(0, 80)) dl.append(el('dt', '', item.label), el('dd', '', item.value));
    det.append(dl);
    box.append(det);
  }
  box.append(renderAihubFiles(d));
}

async function aihubShow(id: string): Promise<void> {
  aihubSelected = id;
  document.querySelectorAll<HTMLElement>('#aihubResults .ds').forEach((n) => n.classList.toggle('active', n.dataset.id === id));
  const box = $('aihubDetail');
  box.classList.remove('hidden');
  document.querySelector('.aihub-grid')?.classList.add('with-detail');
  box.replaceChildren(el('p', 'hint', '불러오는 중…'));
  const result = await api.aihubDetail(id);
  if (aihubSelected !== id) return; // 그사이 다른 데이터를 골랐다
  if (!result.ok || !result.detail) {
    box.replaceChildren(el('p', 'notice warn', result.message || '불러오지 못했습니다.'));
    return;
  }
  renderAihubDetail(result.detail);
}

function bindAihub(): void {
  const input = $<HTMLInputElement>('aihubQuery');
  $('aihubSearch').addEventListener('click', () => void aihubSearch(input.value.trim()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void aihubSearch(input.value.trim());
  });
  document.querySelector<HTMLElement>('.nav[data-page="aihub"]')?.addEventListener('click', () => {
    renderAihubChips();
    if (!input.value && hasAihubKey && settings.studentLanguages[0]) {
      input.value = aihubLanguageWord(settings.studentLanguages[0]);
      void aihubSearch(input.value);
    }
  });
}

// ── 자막 창 위치 ───────────────────────────────────────────────

async function place(patch: { displayId?: number | null; anchor?: OverlayAnchor | null; widthPct?: number; height?: number }): Promise<void> {
  await api.placeOverlay({
    displayId: patch.displayId !== undefined ? patch.displayId : settings.overlayDisplayId,
    anchor: patch.anchor !== undefined ? patch.anchor : settings.overlayAnchor,
    widthPct: patch.widthPct ?? settings.overlayWidthPct,
    height: patch.height ?? settings.overlayHeight,
  });
}

function renderOverlayVisible(visible: boolean): void {
  overlayVisible = visible;
  const b = $('toggleOverlay');
  b.querySelector('span')!.textContent = visible ? '자막 숨기기' : '자막 보이기';
  if (settings) renderQuick();
}

// ── 키 ─────────────────────────────────────────────────────────

function keyResult(ok: boolean, text: string): void {
  const node = $('keyResult');
  node.textContent = text;
  node.className = `result ${ok ? 'ok' : 'err'}`;
}

async function refreshKeys(): Promise<void> {
  const status = await api.getKeyStatus();
  for (const p of ['gemini', 'claude', 'aihub'] as const) {
    const badge = $(`${p}Masked`);
    badge.textContent = status[p] ? `저장됨 ${status[p]}` : '없음';
    badge.classList.toggle('ok', Boolean(status[p]));
  }
  hasGeminiKey = Boolean(status.gemini);
  $('aihubNoKey').classList.toggle('hidden', Boolean(status.aihub));
  hasAihubKey = Boolean(status.aihub);
  $('keyDot').classList.toggle('hidden', Boolean(status.gemini));
  if (settings) {
    renderGuideDone();
    renderListening();
  }
}

function bindKey(provider: KeyProvider): void {
  const input = $<HTMLInputElement>(`${provider}Key`);
  $(`${provider}Save`).addEventListener('click', async () => {
    try {
      await api.saveKey(provider, input.value);
      input.value = '';
      await refreshKeys();
      keyResult(true, '키를 이 PC 에 암호화해 저장했습니다. 연결 테스트를 눌러 확인하세요.');
    } catch (error) {
      keyResult(false, cleanError(error));
    }
  });
  $(`${provider}Clear`).addEventListener('click', async () => {
    await api.clearKey(provider);
    await refreshKeys();
    keyResult(true, '키를 삭제했습니다.');
  });
  $(`${provider}Test`).addEventListener('click', async () => {
    keyResult(true, '확인 중…');
    const result = await api.testKey(provider);
    keyResult(result.ok, result.message);
    if (provider === 'gemini' && result.models) {
      $('geminiModels').replaceChildren(...result.models.map((m) => Object.assign(el('option'), { value: m })));
      if (settings.geminiModelMode === 'manual' && result.recommendedModel && !result.models.includes(settings.geminiModel)) {
        await save({ geminiModel: result.recommendedModel });
        keyResult(true, `${result.message} 추천 모델(${result.recommendedModel})로 바꿨습니다.`);
      }
      renderQuota(await api.getQuota());
    }
  });
}

/** IPC 오류 메시지에서 Electron 이 붙이는 앞부분을 뗀다 */
function cleanError(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ── 처음 설정 (마법사) ─────────────────────────────────────────

const WIZ_STEPS = 5;
let wizStep = 0;
let wizKeyOk = false;
let wizCapture: MicCapture | null = null;
let wizView: LevelView | null = null;

function openWizard(step = 0): void {
  if (!settings.consentAcknowledged) step = 0; // 동의 안내를 아직 확인하지 않았으면 처음부터
  void stopMicTest();
  wizKeyOk = hasGeminiKey;
  $('wizard').classList.remove('hidden');
  tour?.close(); // 안내를 보다가 시작을 눌러 열렸으면 안내는 닫는다
  syncModal();
  $<HTMLInputElement>('wizConsent').checked = settings.consentAcknowledged;
  wizGo(step);
}

async function closeWizard(done: boolean): Promise<void> {
  await stopWizMic();
  $('wizard').classList.add('hidden');
  syncModal();
  if (done || !settings.onboarded) await save({ onboarded: true });
}

function wizCanNext(): boolean {
  if (wizStep === 0) return $<HTMLInputElement>('wizConsent').checked;
  if (wizStep === 1) return wizKeyOk;
  if (wizStep === 2) return settings.studentLanguages.length > 0;
  return true;
}

function wizRender(): void {
  document.querySelectorAll<HTMLElement>('.wiz-step').forEach((sec) => sec.classList.toggle('active', Number(sec.dataset.step) === wizStep));
  [...$('wizSteps').children].forEach((li, i) => {
    li.classList.toggle('done', i < wizStep);
    li.classList.toggle('active', i === wizStep);
  });
  $('wizBack').classList.toggle('hidden', wizStep === 0);
  const next = $<HTMLButtonElement>('wizNext');
  next.textContent = wizStep === WIZ_STEPS - 1 ? '수업 화면으로' : '다음';
  next.disabled = !wizCanNext();
  if (wizStep === 1) {
    const r = $('wizKeyResult');
    if (wizKeyOk && !r.textContent) {
      r.textContent = '저장된 키가 있어요 ✓ 그대로 다음으로 가도 됩니다.';
      r.className = 'result ok';
    }
  }
}

function wizGo(step: number): void {
  const prev = wizStep;
  wizStep = Math.max(0, Math.min(WIZ_STEPS - 1, step));
  if (prev === 3 && wizStep !== 3) void stopWizMic();
  if (wizStep === 2) renderWizLangs();
  if (wizStep === 3) void startWizMic();
  wizRender();
}

function renderWizLangs(): void {
  $('wizLangs').replaceChildren(
    ...STUDENT_LANGUAGES.map((l) =>
      languageChip(l, () => {
        renderWizLangs();
        wizRender();
      }),
    ),
  );
  $('wizLangLimit').textContent = languageLimitNote();
}

async function startWizMic(): Promise<void> {
  await stopWizMic();
  await renderMics(); // 앱을 켠 뒤에 꽂은 마이크도 보이게
  if (wizStep !== 3 || $('wizard').classList.contains('hidden')) return;
  const select = $<HTMLSelectElement>('wizMic');
  select.replaceChildren(...[...$<HTMLSelectElement>('teacherMic').options].map((o) => o.cloneNode(true) as HTMLOptionElement));
  select.value = settings.teacherMicId;
  setRadio('wizMicMode', settings.teacherMicMode);
  if (phase !== 'idle') {
    $('wizMicNote').textContent = '수업 중에는 마이크 시험을 건너뜁니다.';
    return;
  }
  let heard = false;
  const deviceId = settings.teacherMicId;
  const key = micKey(deviceId);
  const capture = new MicCapture({
    deviceId,
    onSegment: () => undefined, // 시험 중에는 아무것도 보내지 않는다
    onLevel: (db, speaking, gate) => {
      if (wizView) pushLevel(wizView, db, speaking, gate);
      if (speaking && !heard) {
        heard = true;
        $('wizMicNote').textContent = '잘 들려요 ✓ 초록 막대는 말소리로 알아들은 부분이에요. 선 위로 넉넉히 올라오면 좋아요.';
      }
    },
    sensitivity: settings.micSensitivity,
    // 처음부터 다시 배운다: 이번에 말한 목소리 크기를 이 마이크의 기준으로 기억한다
    onVoiceLevel: (db) => rememberVoiceLevel(key, db),
    calibrating: true,
  });
  await stopWizMic(); // 거의 동시에 두 번 불렸으면 앞의 것을 닫는다
  wizCapture = capture;
  try {
    if (await capture.start()) $('wizMicNote').textContent = '';
  } catch (error) {
    if (wizCapture !== capture) return;
    wizCapture = null;
    $('wizMicNote').textContent = `마이크를 열지 못했어요. 연결과 Windows 마이크 권한을 확인해 주세요. (${String(error)})`;
  }
}

async function stopWizMic(): Promise<void> {
  const c = wizCapture;
  wizCapture = null;
  if (c) {
    await c.stop();
    await saveVoiceLevels();
  }
  clearLevel(wizView);
}

function bindWizard(): void {
  wizView = makeBars('wizLevel', true);
  $<HTMLInputElement>('wizConsent').addEventListener('change', (e) => {
    void save({ consentAcknowledged: (e.target as HTMLInputElement).checked });
    wizRender();
  });
  $('wizBack').addEventListener('click', () => wizGo(wizStep - 1));
  $('wizNext').addEventListener('click', () => {
    if (!wizCanNext()) return;
    if (wizStep === WIZ_STEPS - 1) {
      void closeWizard(true);
      showPage('live');
    } else {
      wizGo(wizStep + 1);
    }
  });
  $('wizSkip').addEventListener('click', () => void closeWizard(false));
  $('wizKeySave').addEventListener('click', async () => {
    const input = $<HTMLInputElement>('wizKey');
    const r = $('wizKeyResult');
    const entered = input.value.trim() !== '';
    r.className = 'result';
    r.textContent = entered ? '저장하고 연결을 확인하는 중…' : '연결을 확인하는 중…';
    try {
      if (entered || !hasGeminiKey) await api.saveKey('gemini', input.value); // 비워 두면 저장된 키를 확인한다
      input.value = '';
      const result = await api.testKey('gemini');
      wizKeyOk = result.ok;
      r.className = `result ${result.ok ? 'ok' : 'err'}`;
      r.textContent = result.ok ? `연결됐어요 ✓ ${result.message}` : result.message;
      await refreshKeys();
      if (result.ok) renderQuota(await api.getQuota());
    } catch (error) {
      wizKeyOk = hasGeminiKey; // 새로 넣은 키가 잘못돼도 저장된 키는 그대로다
      r.className = 'result err';
      r.textContent = cleanError(error);
    }
    wizRender();
  });
  $<HTMLSelectElement>('wizMic').addEventListener('change', (e) => {
    void save({ teacherMicId: (e.target as HTMLSelectElement).value }).then(() => startWizMic());
  });
  document.querySelectorAll<HTMLInputElement>('input[name="wizMicMode"]').forEach((r) =>
    r.addEventListener('change', () => void save({ teacherMicMode: r.value as Settings['teacherMicMode'] })));
}

// ── 처음 안내 (사용 방법을 한 장씩) ────────────────────────────

let tour: GuideTour | null = null;

function openTour(): void {
  tour?.open(!settings.onboarded);
  syncModal();
}

/** 안내를 닫으면 본 것으로 기억하고, 처음 쓰는 사람은 이어서 처음 설정을 한다 */
function tourClosed(): void {
  syncModal();
  if (!settings.guideSeen) void save({ guideSeen: true });
  if (!settings.onboarded && $('wizard').classList.contains('hidden')) openWizard(0);
}

function bindGuide(): void {
  renderGuidePage(showPage);
  tour = new GuideTour(tourClosed, renderGuideDone);
  $('openTour').addEventListener('click', openTour);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (tour?.isOpen) tour.close();
    else if (!$('wizard').classList.contains('hidden')) void closeWizard(false);
  });
}

// ── 마이크 시험 (마이크 화면) ──────────────────────────────────

let micTest: MicCapture | null = null;
let micTestView: LevelView | null = null;
let micTestPeak = -90;
/** 시험하는 동안 말소리로 받은 횟수 (0.032초 단위) */
let micTestSpeech = 0;

/** 마이크 시험 결과 문구 */
function micTestResult(voiceDb: number | null): string {
  if (micTestSpeech === 0) {
    return micTestPeak > -45
      ? '소리는 들리지만 말소리로 잡히지 않았어요. 마이크 가까이에서 평소 목소리로 다시 말해 보세요.'
      : '소리가 거의 안 들려요. 마이크 연결과 Windows 마이크 권한을 확인해 보세요.';
  }
  if (voiceDb === null) return '잘 들려요 ✓ 한 문장을 조금 더 길게 말하면 목소리 크기를 기억해 둡니다.';
  if (voiceDb < -48) return "들리긴 하지만 목소리가 작게 들려요. 마이크를 입 가까이 두세요. 학생들이 조용히 듣는 수업이면 '작은 목소리도'도 됩니다.";
  return '잘 들려요 ✓ 이 마이크로 들린 목소리 크기를 기억했어요. 이보다 한참 작은 소리(멀리서 떠드는 소리)는 자막으로 보내지 않아요.';
}

async function stopMicTest(): Promise<void> {
  const c = micTest;
  micTest = null;
  if (c) {
    await c.stop();
    await saveVoiceLevels(); // 곧바로 수업을 시작해도 방금 들은 크기를 쓰게
  }
  clearLevel(micTestView);
  $('micTest').textContent = '마이크 시험하기';
}

function bindMicTest(): void {
  micTestView = makeBars('micTestLevel', true);
  $('micTest').addEventListener('click', async () => {
    if (micTest) {
      const voiceDb = micTest.voiceLevel();
      await stopMicTest();
      $('micTestNote').textContent = micTestResult(voiceDb);
      return;
    }
    if (phase !== 'idle') {
      $('micTestNote').textContent = '수업 중에는 왼쪽 아래 막대로 소리 크기를 볼 수 있어요.';
      return;
    }
    micTestPeak = -90;
    micTestSpeech = 0;
    const deviceId = settings.teacherMicId;
    const key = micKey(deviceId);
    const capture = new MicCapture({
      deviceId,
      onSegment: () => undefined,
      onLevel: (db, speaking, gate) => {
        micTestPeak = Math.max(micTestPeak, db);
        if (speaking) micTestSpeech++;
        if (micTestView) pushLevel(micTestView, db, speaking, gate);
      },
      sensitivity: settings.micSensitivity,
      // 처음부터 다시 배운다: 이번에 말한 목소리 크기를 이 마이크의 기준으로 기억한다
      onVoiceLevel: (db) => rememberVoiceLevel(key, db),
      calibrating: true,
    });
    micTest = capture;
    $('micTest').textContent = '시험 끝내기';
    $('micTestNote').textContent = '마이크를 여는 중…';
    try {
      if (await capture.start()) $('micTestNote').textContent = '평소 수업할 때처럼 한두 문장 말해 보세요. 초록 막대는 말소리로 알아들은 부분이에요. 선 위로 넉넉히 올라오면 좋아요.';
    } catch (error) {
      if (micTest !== capture) return;
      await stopMicTest();
      $('micTestNote').textContent = `마이크를 열지 못했어요 (${String(error)})`;
    }
  });
}

// ── 이벤트 연결 ────────────────────────────────────────────────

function bind(): void {
  document.querySelectorAll<HTMLElement>('.nav').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page ?? 'live')));
  document.querySelectorAll<HTMLElement>('[data-goto]').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.goto ?? 'live')));
  document.querySelectorAll<HTMLElement>('[data-open]').forEach((b) => b.addEventListener('click', () => void api.openExternal(b.dataset.open ?? '')));

  $('startStop').addEventListener('click', () => void toggle());
  $('skipVoiceLearn').addEventListener('click', () => endVoiceLearning('skipped'));
  $('bigStart').addEventListener('click', () => {
    if (!hasGeminiKey && phase === 'idle') openWizard(1);
    else void toggle();
  });
  $('reopenWizard').addEventListener('click', () => openWizard(0));
  const installUpdate = async () => {
    if (!(await api.installUpdate())) note('warn', '수업을 끝낸 뒤에 설치할 수 있어요.');
  };
  $('updateInstall').addEventListener('click', () => void installUpdate());
  $('updateCheck').addEventListener('click', () => void api.checkUpdate());
  $('updateGet').addEventListener('click', () => void api.openExternal(updateView(update, settings.autoUpdate, false).get?.url ?? ''));
  $('updateNews').addEventListener('click', () => void api.openExternal(releaseNotesUrl(update.version || version)));
  $('updateCardButton').addEventListener('click', () => {
    if (update.phase === 'ready') void installUpdate();
    else showPage('update');
  });
  $('autoUpdate').addEventListener('change', (e) => void save({ autoUpdate: (e.target as HTMLInputElement).checked }));
  bindWizard();
  bindGuide();
  bindMicTest();
  bindKey('gemini');
  bindKey('claude');
  bindKey('aihub');
  bindAihub();

  const radios = (name: string, fn: (value: string) => void) =>
    document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`).forEach((r) => r.addEventListener('change', () => fn(r.value)));
  radios('micMode', (v) => void save({ teacherMicMode: v as Settings['teacherMicMode'] }));
  radios('micSensitivity', (v) => void save({ micSensitivity: v as MicSensitivity }));
  radios('translator', (v) => void save({ translator: v as Settings['translator'] }));
  radios('latency', (v) => void save({ latencyMode: v as LatencyMode }));
  radios('modelPref', (v) => void save({ modelPreference: v as Settings['modelPreference'] }));
  $<HTMLInputElement>('hedge').addEventListener('change', (e) => void save({ hedgeRequests: (e.target as HTMLInputElement).checked }));
  $<HTMLInputElement>('liveMode').addEventListener('change', (e) => {
    const on = (e.target as HTMLInputElement).checked;
    void save({ liveMode: on });
    note('info', on ? 'Live 모드를 켰어요. 연결이 안 되면 지금 방식으로 자동으로 바뀝니다.' : 'Live 모드를 껐어요.');
  });
  $<HTMLSelectElement>('liveModel').addEventListener('change', (e) => void save({ liveModel: (e.target as HTMLSelectElement).value }));
  $('liveTest').addEventListener('click', async () => {
    const r = $('liveResult');
    const button = $<HTMLButtonElement>('liveTest');
    r.className = 'result';
    r.textContent = '연결해 보는 중…';
    button.disabled = true;
    try {
      const result = await api.testLive();
      r.className = `result ${result.ok ? 'ok' : 'err'}`;
      r.textContent = result.message;
    } finally {
      button.disabled = false;
    }
  });
  $<HTMLInputElement>('manualModel').addEventListener('change', (e) => void save({ geminiModelMode: (e.target as HTMLInputElement).checked ? 'manual' : 'auto' }));

  $<HTMLSelectElement>('teacherMic').addEventListener('change', async (e) => {
    const teacherMicId = (e.target as HTMLSelectElement).value;
    const testing = micTest !== null;
    if (testing) await stopMicTest(); // 앞 마이크를 시험하던 것은 끝낸다
    await save({ teacherMicId });
    if (testing) $('micTestNote').textContent = '마이크를 바꿨어요. 마이크 시험하기를 다시 눌러 주세요.';
  });
  $<HTMLSelectElement>('studentMic').addEventListener('change', (e) => void save({ studentMicId: (e.target as HTMLSelectElement).value }));
  $('refreshMics').addEventListener('click', () => void renderMics());

  const claudeSelect = $<HTMLSelectElement>('claudeModel');
  claudeSelect.replaceChildren(...CLAUDE_MODELS.map((m) => Object.assign(el('option'), { value: m.id, textContent: m.label })));
  claudeSelect.addEventListener('change', () => void save({ claudeModel: claudeSelect.value }));

  const text = (id: string, key: keyof Settings) =>
    $<HTMLInputElement>(id).addEventListener('change', (e) => void save({ [key]: (e.target as HTMLInputElement).value.trim() }));
  text('geminiModel', 'geminiModel');
  text('geminiFallback', 'geminiFallbackModel');
  const num = (id: string, key: keyof Settings) =>
    $<HTMLInputElement>(id).addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      const value = Number(input.value);
      // 비웠거나 숫자가 아니면 바꾸지 않고, 범위를 벗어나 고쳐 저장했으면 그 값을 보여 준다
      const done = input.value.trim() !== '' && Number.isFinite(value) ? save({ [key]: value }) : Promise.resolve();
      void done.then(() => (input.value = String(settings[key])));
    });
  num('dailyLimit', 'dailyRequestLimit');
  num('rpm', 'requestsPerMinute');
  num('linkPort', 'studentLinkPort');

  const saveGlossary = debounce((value: string) => void save({ glossary: value }), 600);
  $<HTMLTextAreaElement>('glossary').addEventListener('input', (e) => saveGlossary((e.target as HTMLTextAreaElement).value));

  // 자막 창
  $('showKorean').addEventListener('change', (e) => void save({ showKoreanOnOverlay: (e.target as HTMLInputElement).checked }));
  document.querySelectorAll<HTMLButtonElement>('#anchorGrid button').forEach((b) =>
    b.addEventListener('click', () => void place({ anchor: b.dataset.anchor as OverlayAnchor })));
  const placeSize = debounce((patch: { widthPct?: number; height?: number }) => void place(patch), 120);
  const width = $<HTMLInputElement>('widthPct');
  width.addEventListener('input', () => {
    $('widthValue').textContent = `${width.value}%`;
    placeSize({ widthPct: Number(width.value) });
  });
  const height = $<HTMLInputElement>('heightPx');
  height.addEventListener('input', () => {
    $('heightValue').textContent = `${height.value}px`;
    placeSize({ height: Number(height.value) });
  });
  const font = $<HTMLInputElement>('fontSize');
  const saveFont = debounce((v: number) => void save({ overlayFontSize: v }), 120);
  font.addEventListener('input', () => {
    $('fontSizeValue').textContent = `${font.value}px`;
    saveFont(Number(font.value));
  });
  $('fontDown').addEventListener('click', () => void save({ overlayFontSize: settings.overlayFontSize - 2 }));
  $('fontUp').addEventListener('click', () => void save({ overlayFontSize: settings.overlayFontSize + 2 }));
  $('toggleOverlay').addEventListener('click', () => void api.setOverlayVisible(!overlayVisible));
  $('resetOverlay').addEventListener('click', () => void place({ displayId: null, anchor: 'bottom-center', widthPct: 90, height: 280 }));
  $('moveOverlay').addEventListener('click', () => void api.toggleMoveMode());
  $('overlayReport').addEventListener('click', async () => {
    $('overlayReportNote').textContent = '자막 창을 화면마다 옮겨 보는 중…';
    const report = await api.getOverlayReport();
    try {
      await navigator.clipboard.writeText(report);
      $('overlayReportNote').textContent = '복사했어요. 메신저나 메일에 붙여넣어(Ctrl+V) 보내 주세요.';
    } catch {
      $('overlayReportNote').textContent = '복사하지 못했어요. 잠시 뒤 다시 눌러 주세요.';
    }
  });

  $('linkEnabled').addEventListener('change', (e) => void save({ studentLinkEnabled: (e.target as HTMLInputElement).checked }));
  $('clearLog').addEventListener('click', showEmptyLog);

  api.onCaption(addCaption);
  api.onQuota(renderQuota);
  api.onUpdate((next) => {
    update = next;
    renderUpdate();
  });
  api.onStatus(addMessage);
  api.onStudentLink(renderLink);
  api.onLiveStatus(renderLive);
  api.onSettings((next) => {
    settings = next;
    render();
  });
  api.onDisplays((list) => {
    displays = list;
    renderDisplays();
  });
  api.onOverlayVisible(renderOverlayVisible);
  api.onToggleListening(() => void toggle());
  api.onSessionStopped(() => {
    // main 이 멈춤 (키 오류 등). 까닭은 상태 메시지로 이미 알렸다
    if (phase === 'starting') startCancelled = true;
    if (phase !== 'on') return;
    phase = 'stopping';
    void inTurn(stopCaptures).finally(() => {
      listening = false;
      phase = 'idle';
      renderListening();
    });
  });
  api.onOverlayMoveMode((on) => note('info', on ? '자막 전체를 끌어 옮기고 가장자리로 크기를 바꾸세요. 다 되면 Ctrl+Alt+M을 누르세요.' : '자막 위치를 저장했습니다.'));
}

async function init(): Promise<void> {
  settings = await api.getSettings();
  displays = await api.getDisplays();
  hero = makeBars('heroLevel');
  version = await api.getVersion();
  update = await api.getUpdate();
  await refreshKeys(); // 버튼을 누를 수 있게 되기 전에 키가 있는지부터 안다
  bind();
  render();
  showEmptyLog();
  renderListening();
  void renderMics().then(render); // 마이크 이름을 보려고 마이크를 잠깐 열므로 화면은 기다리지 않는다
  navigator.mediaDevices.addEventListener('devicechange', devicesChanged);
  renderQuota(await api.getQuota());
  renderLink(await api.getStudentLink());
  renderLive(await api.getLiveStatus());
  $('appVersion').textContent = `버전 ${version}`;
  requestAnimationFrame(meterUpdate);
  if (!settings.guideSeen) openTour();
  else if (!settings.onboarded) openWizard(0);
}

void init();
