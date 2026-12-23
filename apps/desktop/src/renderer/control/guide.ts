// 사용 방법 화면: '사용 방법' 메뉴와 처음 실행 안내를 그린다 (글은 guide-content.ts)
import { CHAPTERS, SHORTCUTS, TROUBLES, parseGuideText, type GuideChapter, type GuideCheck, type GuideFigure } from './guide-content';

type Child = Node | string;

function h(tag: string, className = '', ...children: Child[]): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function icon(name: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** 표시가 든 글 → 화면 조각 (글자는 항상 글자로만 넣는다) */
function rich(text: string): Child[] {
  return parseGuideText(text).flatMap((t): Child[] => {
    if (t.kind === 'text') return [t.text];
    if (t.kind === 'keys') return t.text.split('+').map((k) => h('kbd', '', k));
    return [h('b', '', t.text)];
  });
}

const list = (tag: 'ol' | 'ul', className: string, items: string[]) => h(tag, className, ...items.map((i) => h('li', '', ...rich(i))));

// ── 그림 ───────────────────────────────────────────────────────

const LINE: Record<string, [string, string]> = {
  vi: ['c0', 'Hôm nay chúng ta học về quang hợp.'],
  ru: ['c1', 'Сегодня мы изучаем фотосинтез.'],
};
const translated = (code: string) => {
  const p = h('p', LINE[code][0], LINE[code][1]);
  p.lang = code;
  return p;
};
const num = (n: number) => h('span', 'fig-num', String(n));

const FIGURES: Record<GuideFigure, () => Child[]> = {
  talk: () => [
    h('div', 'fig-say', '오늘은 광합성을 배울 거예요.'),
    h('div', 'fig-cap', h('p', '', '오늘은 광합성을 배울 거예요.'), translated('vi'), translated('ru')),
  ],
  need: () => [
    h('div', 'fig-list',
      h('div', '', icon('mic'), h('span', '', '마이크', h('small', '', '선생님 가까이에 두기'))),
      h('div', '', icon('globe'), h('span', '', '인터넷', h('small', '', '수업 내내 연결'))),
      h('div', '', icon('key'), h('span', '', 'Google 계정', h('small', '', '무료 키를 만들 때 사용'))),
      h('div', '', icon('overlay'), h('span', '', '프로젝터나 TV', h('small', '', '학생들이 자막을 볼 화면')))),
  ],
  key: () => [
    h('div', 'fig-key', h('span', '', 'AIza····················7Qx4'), h('b', '', '저장')),
    h('p', 'fig-note', '키는 AIza… 또는 AQ.… 로 시작하는 긴 글자예요.'),
  ],
  langs: () => [
    h('div', 'fig-flow', h('span', 'fig-btn', '베트남어'), h('span', 'fig-btn', '러시아어'), h('span', 'fig-note', '눌러서 고르고, 다시 누르면 빠져요.')),
  ],
  mic: () => {
    const bars = h('div', 'fig-bars', h('s'));
    for (const v of [12, 14, 10, 18, 26, 22, 14, 60, 82, 94, 78, 88, 66, 90, 72, 58, 16, 12, 22, 28, 18, 12]) {
      const i = h('i', v > 42 ? 'on' : '');
      i.style.height = `${v}%`;
      bars.append(i);
    }
    return [bars, h('p', 'fig-note', '초록: 말소리로 알아들은 소리, 회색: 그 밖의 소리. 점선보다 작은 소리는 보내지 않아요.')];
  },
  class: () => [
    h('div', 'fig-flow', h('span', 'fig-btn', icon('mic'), '수업 시작'), h('span', '', '누르고 평소처럼 말하기')),
    h('div', 'fig-cap', h('p', '', '교과서 32쪽을 펴세요.'), (() => {
      const p = h('p', 'c0', 'Các em mở sách giáo khoa trang 32.');
      p.lang = 'vi';
      return p;
    })()),
  ],
  tools: () => [
    h('div', 'fig-tools', h('span', '', num(1), '멈춤'), h('span', 'move', num(2), icon('grip'), '이동'), h('span', '', num(3), 'A−  A+'), h('span', '', num(4), icon('hide'))),
    h('div', 'fig-cap', h('p', '', '오늘은 광합성을 배울 거예요.'), translated('vi')),
    h('div', 'fig-corner', num(5), icon('corner')),
  ],
  student: () => {
    const say = h('div', 'fig-say student', 'Em không hiểu ạ.');
    say.lang = 'vi';
    return [say, h('div', 'fig-cap', h('small', '', '학생 (베트남어)'), h('p', '', '잘 모르겠어요.'))];
  },
  link: () => [
    h('div', 'fig-key', h('span', '', 'http://192.168.0.12:8787/s/abcd2345/'), h('b', '', '복사')),
    (() => {
      const cap = h('div', 'fig-cap', translated('ru'));
      cap.append(h('p', 'fig-sub', '오늘은 광합성을 배울 거예요.'));
      return cap;
    })(),
  ],
  quota: () => [
    h('p', 'fig-big', '약 3시간 21분'),
    h('div', 'fig-gauge', h('i')),
    h('p', 'fig-note', '지금 속도로 더 수업할 수 있는 시간'),
  ],
  privacy: () => [
    h('div', 'fig-list',
      h('div', '', icon('globe'), h('span', '', 'Google로 보내는 것', h('small', '', '수업 중 말소리, 용어집에 적은 낱말'))),
      h('div', '', icon('key'), h('span', '', '이 PC에 남는 것', h('small', '', '설정, 목소리 크기, 사용량과 모델 속도, 암호화된 키')))),
  ],
};

// ── 장 하나 ────────────────────────────────────────────────────

function chapterView(c: GuideChapter, heading: 'h1' | 'h2', goto: (page: string) => void): HTMLElement {
  const box = h('article', 'chapter');
  const title = h(heading, '', c.title);
  if (c.check) {
    const badge = h('span', 'badge ok done hidden', '완료');
    badge.dataset.check = c.check;
    title.append(badge);
  }
  box.append(title, h('p', 'lead', ...rich(c.lead)), h('div', 'figure', ...FIGURES[c.figure]()));
  (box.querySelector('.figure') as HTMLElement).setAttribute('aria-hidden', 'true');
  if (c.steps) box.append(list('ol', 'steps', c.steps));
  if (c.points) box.append(list('ul', 'points', c.points));
  if (c.tip) box.append(h('p', 'tip', ...rich(c.tip)));
  if (c.go) {
    const { page, label } = c.go;
    const b = h('button', 'btn go', label) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', () => goto(page));
    box.append(b);
  }
  return box;
}

/** 이미 마친 준비에 '완료' 를 붙인다 */
export function markGuideDone(done: Record<GuideCheck, boolean>): void {
  document.querySelectorAll<HTMLElement>('.chapter .done').forEach((n) => n.classList.toggle('hidden', !done[n.dataset.check as GuideCheck]));
}

// ── '사용 방법' 메뉴 ───────────────────────────────────────────

export function renderGuidePage(goto: (page: string) => void): void {
  const body = document.getElementById('guideBody') as HTMLElement;
  const toc = document.getElementById('guideToc') as HTMLElement;
  const scroller = document.getElementById('content') as HTMLElement;

  const trouble = h('article', 'chapter', h('h2', '', '잘 안 될 때'), h('p', 'lead', '겪고 있는 일을 누르면 해결 방법이 나와요.'));
  for (const t of TROUBLES) trouble.append(h('details', 'qa', h('summary', '', t.q), list('ul', '', t.a)));
  const shortcuts = h('article', 'chapter', h('h2', '', '단축키'), h('p', 'lead', '다른 프로그램을 쓰는 중에도 눌러져요.'));
  shortcuts.append(h('table', 'keys-table', h('tbody', '', ...SHORTCUTS.map((s) => h('tr', '', h('td', '', ...rich(s.keys)), h('td', '', s.what))))));

  const sections: [string, HTMLElement][] = [
    ...CHAPTERS.map((c): [string, HTMLElement] => [c.title, chapterView(c, 'h2', goto)]),
    ['잘 안 될 때', trouble],
    ['단축키', shortcuts],
  ];
  body.replaceChildren(...sections.map(([, node]) => node));
  const links = sections.map(([title, node]) => {
    const b = h('button', '', title) as HTMLButtonElement;
    b.type = 'button';
    b.addEventListener('click', () => {
      node.scrollIntoView({ block: 'start' });
      mark(b);
    });
    return b;
  });
  const mark = (on: HTMLElement) => links.forEach((l) => l.classList.toggle('active', l === on));
  toc.replaceChildren(...links);
  // 읽고 있는 장을 차례에 표시한다 (끝까지 내리면 마지막 장)
  const follow = () => {
    if (!body.offsetParent) return;
    const line = scroller.getBoundingClientRect().top + 120;
    let index = sections.findLastIndex(([, node]) => node.getBoundingClientRect().top <= line);
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) index = sections.length - 1;
    mark(links[Math.max(0, index)]);
  };
  scroller.addEventListener('scroll', follow, { passive: true });
  mark(links[0]);
}

// ── 처음 실행 안내 ─────────────────────────────────────────────

/** 한 장씩 넘겨 보는 안내 창. onClose 는 끝까지 봤는지(finished)를 알려 준다 */
export class GuideTour {
  private chapters: GuideChapter[] = [];
  private step = 0;
  private lastLabel = '';
  private readonly root = document.getElementById('tour') as HTMLElement;
  private readonly body = document.getElementById('tourBody') as HTMLElement;
  private readonly steps = document.getElementById('tourSteps') as HTMLElement;
  private readonly skip = document.getElementById('tourSkip') as HTMLButtonElement;
  private readonly back = document.getElementById('tourBack') as HTMLButtonElement;
  private readonly next = document.getElementById('tourNext') as HTMLButtonElement;

  constructor(private readonly onClose: () => void, private readonly onDraw: () => void) {
    this.skip.addEventListener('click', () => this.close());
    this.back.addEventListener('click', () => this.go(this.step - 1));
    this.next.addEventListener('click', () => (this.step === this.chapters.length - 1 ? this.close() : this.go(this.step + 1)));
  }

  get isOpen(): boolean {
    return !this.root.classList.contains('hidden');
  }

  /** beforeSetup: 이어서 처음 설정을 하는 사람. 설정에서 할 준비는 빼고 보여 준다 */
  open(beforeSetup: boolean): void {
    this.chapters = CHAPTERS.filter((c) => !c.menuOnly && !(beforeSetup && c.setup));
    this.lastLabel = beforeSetup ? '처음 설정 시작' : '다 봤어요';
    this.skip.textContent = beforeSetup ? '건너뛰고 설정하기' : '닫기';
    this.steps.replaceChildren(...this.chapters.map((c, i) => {
      const b = h('button', '', c.title) as HTMLButtonElement;
      b.type = 'button';
      b.addEventListener('click', () => this.go(i));
      return h('li', '', b);
    }));
    this.root.classList.remove('hidden');
    this.go(0);
  }

  close(): void {
    if (!this.isOpen) return;
    this.root.classList.add('hidden');
    this.onClose();
  }

  private go(step: number): void {
    this.step = Math.max(0, Math.min(this.chapters.length - 1, step));
    const view = chapterView(this.chapters[this.step], 'h1', () => undefined);
    (view.querySelector('h1') as HTMLElement).id = 'tourTitle';
    this.body.replaceChildren(view);
    this.body.scrollTop = 0;
    [...this.steps.children].forEach((li, i) => {
      li.classList.toggle('done', i < this.step);
      li.classList.toggle('active', i === this.step);
      li.firstElementChild?.toggleAttribute('aria-current', i === this.step);
    });
    this.back.classList.toggle('hidden', this.step === 0);
    this.next.textContent = this.step === this.chapters.length - 1 ? this.lastLabel : '다음';
    this.next.focus();
    this.onDraw();
  }
}
