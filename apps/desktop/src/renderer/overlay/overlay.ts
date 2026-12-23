// 자막 오버레이: 다른 창 위에 떠 있는 투명 창. 최근 자막 2개를 말한 순서대로 보여준다.
// 마우스를 올리면 도구 막대(이동·크기·글자·숨기기)가 나타나고, 그 위에서만 클릭을 받는다.
import type { Caption, Settings } from '../../shared/types';
import { languageInfo } from '../../shared/languages';
import '../global';

const api = window.api;
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const stack = $('stack');
const frame = $('frame');

const SHOWN = 2;
/** 이 시간 동안 새 자막이 없으면 자막을 숨겨 화면을 가리지 않는다 */
const FADE_AFTER_MS = 20_000;
const HOVER_HIDE_MS = 1800;

let settings: Settings | null = null;
const captions = new Map<string, Caption>();
let fadeTimer: ReturnType<typeof setTimeout> | undefined;

function line(className: string, text: string, lang: string, tag?: string): HTMLElement {
  const div = document.createElement('div');
  div.className = `line ${className}`;
  if (tag) {
    const t = document.createElement('span');
    t.className = 'tag';
    t.textContent = tag;
    div.append(t);
  }
  const body = document.createElement('span');
  body.textContent = text;
  body.lang = lang; // 한자는 그 언어의 글꼴로
  div.append(body);
  if (languageInfo(lang)?.rtl) div.dir = 'rtl';
  return div;
}

function renderCaption(c: Caption): HTMLElement {
  const box = document.createElement('div');
  box.className = `cap ${c.speaker}${c.final ? '' : ' partial'}`;
  const s = settings;
  if (!s) return box;
  if (c.speaker === 'teacher') {
    if (s.showKoreanOnOverlay || s.overlayLanguages.length === 0) box.append(line('ko', c.transcript, 'ko'));
    s.overlayLanguages.forEach((code, i) => {
      // 교사가 학생 언어로 한 말은 번역이 따로 없다: 원문 줄을 껐으면 그 언어 줄에 원문을 보여 준다
      const text = c.translations[code] ?? (c.final && !s.showKoreanOnOverlay && c.lang === code ? c.transcript : '');
      if (text) box.append(line(`tr c${i}`, text, code, languageInfo(code)?.native ?? code));
    });
  } else {
    const info = languageInfo(c.lang);
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = `학생 (${info?.ko ?? c.lang})`;
    box.append(who, c.translations.ko ? line('ko', c.translations.ko, 'ko') : line('ko', c.transcript, c.lang));
    if (c.translations.ko) box.append(line('orig', c.transcript, c.lang));
  }
  return box;
}

function render(): void {
  // 보여줄 줄이 아직 없는 자막(한국어 줄을 껐는데 번역이 아직 안 온 경우)은 빈 상자로 띄우지 않는다
  const boxes = [...captions.values()].sort((a, b) => a.seq - b.seq).map(renderCaption).filter((box) => box.childElementCount > 0).slice(-SHOWN);
  boxes.forEach((box, i) => box.classList.toggle('old', i < boxes.length - 1));
  stack.replaceChildren(...boxes);
}

function show(c: Caption): void {
  if (c.removed) {
    // 받는 중에 보여줬지만 잡음으로 판단된 자막
    if (captions.delete(c.id)) render();
    return;
  }
  captions.set(c.id, c);
  revealed = false;
  // 오래된 자막은 지운다
  const keep = new Set([...captions.values()].sort((a, b) => b.seq - a.seq).slice(0, SHOWN + 2).map((x) => x.id));
  for (const id of captions.keys()) if (!keep.has(id)) captions.delete(id);
  render();
  armFade(FADE_AFTER_MS);
}

/** 자막을 보이고, ms 뒤 다시 숨긴다 */
function armFade(ms: number): void {
  stack.classList.remove('faded');
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    // 옮기는 중이면 지금은 그대로 두고, 옮기기가 끝나면 다시 센다 (unreveal)
    if (frame.classList.contains('moving')) revealed = true;
    else stack.classList.add('faded');
  }, ms);
}

function applySettings(next: Settings): void {
  settings = next;
  document.documentElement.style.setProperty('--size', `${next.overlayFontSize}px`);
  render();
}

// ── 마우스를 올리면 도구 막대 ──────────────────────────────────
// 창은 평소 클릭을 아래로 통과시키고, 도구 막대·모서리 위에 있을 때만 클릭을 받는다.
// 그 판단은 main 이 커서 자리로 한다. 이 화면의 마우스 이벤트로 판단하면, 클릭 통과를 켜고 끌 때마다
// '마우스가 창을 나감' 이벤트가 와서 클릭 가능/통과가 1초에 수십 번 오가고, 그 사이 누른 클릭은 뒤 창으로 가 버린다.

let dragging: 'move' | 'resize' | null = null;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;

/** 도구 막대·모서리의 자리(창 안 좌표)를 main 에 알린다 */
function reportTools(): void {
  const rects = [...document.querySelectorAll<HTMLElement>('.tool')].map((el) => ({ x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight }));
  api.setOverlayTools(rects);
}

/** 사라졌던 자막이 마우스·옮기기 때문에 다시 보였는지 (끝나면 다시 숨긴다) */
let revealed = false;

function reveal(): void {
  revealed ||= stack.classList.contains('faded');
  stack.classList.remove('faded');
}

function unreveal(): void {
  if (revealed) armFade(1_000);
  revealed = false;
}

function showTools(): void {
  frame.classList.add('hover');
  reveal();
  clearTimeout(hoverTimer);
}

function hideToolsSoon(ms: number): void {
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => {
    if (dragging) return;
    frame.classList.remove('hover');
    unreveal();
  }, ms);
}

api.onOverlayHover((on) => {
  if (on) showTools();
  else hideToolsSoon(HOVER_HIDE_MS);
});
window.addEventListener('resize', reportTools);

function pointerDrag(handle: HTMLElement, kind: 'move' | 'resize'): void {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId); // 창 밖으로 나가도 손을 뗀 것을 놓치지 않게
    dragging = kind;
    frame.classList.add('dragging');
    api.overlayPointer(kind, 'start');
  });
  const end = (e: PointerEvent) => {
    if (!dragging) return;
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    dragging = null;
    frame.classList.remove('dragging');
    api.overlayPointer(kind, 'end');
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  // 마우스 잡기가 풀렸는데 버튼도 떼어져 있으면(손을 뗀 것을 못 받은 경우) 끝낸다. 누르고 있는 중이면 계속 끈다
  handle.addEventListener('lostpointercapture', (e) => {
    if (e.buttons === 0) end(e);
  });
}

pointerDrag($('dragHandle'), 'move');
pointerDrag($('resizeGrip'), 'resize');
$('fontDown').addEventListener('click', () => api.nudgeOverlayFont(-1));
$('fontUp').addEventListener('click', () => api.nudgeOverlayFont(1));
// ── 듣기 멈춤 / 다시 시작 ──────────────────────────────────────
function renderListening(on: boolean): void {
  frame.classList.toggle('listening', on);
  $('listenLabel').textContent = on ? '멈춤' : '다시 시작';
  $('listenBtn').title = on ? '듣기 멈춤 (Ctrl+Alt+P) — 쉬는 시간이나 개인적인 이야기를 할 때' : '다시 듣기 시작 (Ctrl+Alt+P)';
}
$('listenBtn').addEventListener('click', () => api.requestToggleListening());
api.onListening(renderListening);
void api.getListening().then(renderListening);

$('hide').addEventListener('click', () => {
  void api.setOverlayVisible(false);
});

api.onSettings(applySettings);
api.onCaption(show);
api.onOverlayMoveMode((on) => {
  frame.classList.toggle('moving', on);
  $('moveHint').classList.toggle('hidden', !on);
  if (on) reveal();
  else unreveal();
});
void api.getSettings().then((s) => {
  applySettings(s);
  reportTools();
});
