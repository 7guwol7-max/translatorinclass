// 학생 PC 화면: 내 언어를 골라 교사 자막을 실시간으로 본다 (읽기 전용)

interface StudentLanguage { code: string; native: string; ko: string; rtl: boolean }
interface CaptionData {
  id: string;
  seq: number;
  final: boolean;
  ts: number;
  speaker: 'teacher' | 'student';
  lang: string;
  transcript: string;
  translations: Record<string, string>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const select = $<HTMLSelectElement>('language');
const list = $<HTMLElement>('captions');
const empty = $<HTMLElement>('empty');
const conn = $<HTMLElement>('conn');
const connText = $<HTMLElement>('connText');
const showKorean = $<HTMLInputElement>('showKorean');

const MAX_SHOWN = 30;
const captions: CaptionData[] = [];
let languages: StudentLanguage[] = [];

function load(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function save(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* 저장소를 못 쓰면 이번 접속에만 적용 */ }
}

let fontSize = Number(load('fontSize')) || 28;
document.documentElement.style.setProperty('--size', `${fontSize}px`);
showKorean.checked = load('showKorean') !== '0';

function chosen(): string {
  return select.value || languages[0]?.code || 'ko';
}

function renderLanguages(): void {
  const previous = load('language');
  select.replaceChildren(...languages.map((l) => {
    const o = document.createElement('option');
    o.value = l.code;
    o.textContent = `${l.native} (${l.ko})`;
    return o;
  }));
  if (previous && languages.some((l) => l.code === previous)) select.value = previous;
}

function line(className: string, text: string, lang = '', rtl = false): HTMLElement {
  const div = document.createElement('div');
  div.className = className;
  div.textContent = text; // 항상 textContent (HTML 로 해석하지 않음)
  if (lang) div.lang = lang; // 한자는 그 언어의 글꼴로
  if (rtl) div.dir = 'rtl';
  return div;
}

function renderCaption(c: CaptionData): HTMLElement {
  const lang = chosen();
  const rtl = languages.find((l) => l.code === lang)?.rtl ?? false;
  const box = document.createElement('article');
  box.className = `cap ${c.speaker}${c.final === false ? ' partial' : ''}`;
  if (c.speaker === 'teacher') {
    const translated = c.translations[lang];
    box.append(translated ? line('main', translated, lang, rtl) : line('main', c.transcript, 'ko'));
    if (showKorean.checked && translated) box.append(line('sub', c.transcript, 'ko'));
  } else {
    box.append(line('who', '학생'));
    if (c.lang === lang) {
      box.append(line('main', c.transcript, lang, rtl));
      if (showKorean.checked && c.translations.ko) box.append(line('sub', c.translations.ko, 'ko'));
    } else {
      box.append(c.translations.ko ? line('main', c.translations.ko, 'ko') : line('main', c.transcript, c.lang));
      if (c.translations.ko) box.append(line('sub', c.transcript, c.lang));
    }
  }
  return box;
}

function renderAll(): void {
  captions.sort((a, b) => a.seq - b.seq);
  list.replaceChildren(...captions.map(renderCaption));
  empty.classList.toggle('hidden', captions.length > 0);
}

/** 부드럽게 내리지 않는다: 내리는 도중에 다음 자막이 오면 '올려 읽는 중'으로 잘못 보고 따라가기를 멈춘다 */
function toBottom(): void {
  window.scrollTo({ top: document.body.scrollHeight });
}

/** 맨 아래(새 자막)를 보고 있는지. 지난 자막을 올려 읽는 중이면 새 자막이 와도 그 자리에 둔다 */
function atBottom(): boolean {
  return window.innerHeight + window.scrollY >= document.body.scrollHeight - 160;
}

/** 새 자막은 말한 순서대로 끼워 넣고, 같은 id(받는 중 → 확정)는 그 자리에서 바꾼다 */
function addCaption(c: CaptionData): void {
  const follow = atBottom();
  const index = captions.findIndex((x) => x.id === c.id);
  if (index >= 0) {
    captions[index] = c;
    const node = list.children[index];
    if (node) node.replaceWith(renderCaption(c));
    else renderAll();
  } else {
    captions.push(c);
    captions.sort((a, b) => a.seq - b.seq);
    while (captions.length > MAX_SHOWN) captions.shift();
    renderAll();
  }
  empty.classList.add('hidden');
  if (follow) toBottom();
}

function removeCaption(id: string): void {
  const index = captions.findIndex((x) => x.id === id);
  if (index < 0) return;
  captions.splice(index, 1);
  renderAll();
}

select.addEventListener('change', () => { save('language', select.value); renderAll(); toBottom(); });
showKorean.addEventListener('change', () => { save('showKorean', showKorean.checked ? '1' : '0'); renderAll(); });
$('smaller').addEventListener('click', () => resize(-4));
$('bigger').addEventListener('click', () => resize(4));

function resize(delta: number): void {
  const follow = atBottom();
  fontSize = Math.max(16, Math.min(72, fontSize + delta));
  document.documentElement.style.setProperty('--size', `${fontSize}px`);
  save('fontSize', String(fontSize));
  if (follow) toBottom();
}

const events = new EventSource('events');
events.addEventListener('open', () => {
  conn.classList.add('ok');
  connText.textContent = '연결됨';
});
events.addEventListener('error', () => {
  conn.classList.remove('ok');
  // 주소가 바뀌었거나(선생님이 링크를 다시 켬) 접속이 꽉 찼으면 브라우저가 다시 시도하지 않는다
  const closed = events.readyState === EventSource.CLOSED;
  connText.textContent = closed ? '연결 끊김' : '다시 연결 중';
  $('closed').classList.toggle('hidden', !closed);
});
events.addEventListener('config', (e) => {
  // 다시 연결되거나 선생님이 언어를 바꿔도, 지난 자막을 읽던 학생은 그 자리에 둔다
  const follow = atBottom();
  languages = (JSON.parse((e as MessageEvent<string>).data) as { languages: StudentLanguage[] }).languages;
  renderLanguages();
  renderAll();
  if (follow) toBottom();
});
// 연결할 때마다 지금 있는 자막 전체를 받는다 (끊긴 사이에 지워진 자막이 남지 않게)
events.addEventListener('history', (e) => {
  const follow = atBottom() || captions.length === 0;
  captions.splice(0, captions.length, ...(JSON.parse((e as MessageEvent<string>).data) as CaptionData[]));
  renderAll();
  if (follow) toBottom();
});
events.addEventListener('caption', (e) => addCaption(JSON.parse((e as MessageEvent<string>).data) as CaptionData));
// 받는 중에 보여줬지만 잡음으로 판단된 자막
events.addEventListener('remove', (e) => removeCaption((JSON.parse((e as MessageEvent<string>).data) as { id: string }).id));
