// 앱 안의 '사용 방법'에 적은 이름·화면이 실제 앱에 있는지 본다 (화면 글자를 바꾸고 안내를 안 고치는 일을 막는다)
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { CHAPTERS, SHORTCUTS, TROUBLES, parseGuideText } from '../src/renderer/control/guide-content';
import { sanitizeSettings } from '../src/main/settings';
import { DEFAULT_SETTINGS } from '../src/shared/types';

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const html = read('renderer/control/index.html');
const screens = [html, read('renderer/overlay/index.html'), read('student/index.html'), read('renderer/control/control.ts'), read('renderer/overlay/overlay.ts')]
  .join('\n').replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&');

/** 안내 데이터 안의 모든 글 */
function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(strings);
  return [];
}

describe("앱 안의 '사용 방법'", () => {
  it('중괄호로 적은 버튼·메뉴 이름이 모두 화면에 있다', () => {
    const names = new Set(strings([CHAPTERS, TROUBLES, SHORTCUTS]).flatMap((t) => [...t.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])));
    expect(names.size).toBeGreaterThan(15);
    expect([...names].filter((n) => !screens.includes(n))).toEqual([]);
  });

  it('바로 가기가 여는 화면이 모두 있다', () => {
    const pages = new Set([...html.matchAll(/class="page[^"]*" data-page="([a-z-]+)"/g)].map((m) => m[1]));
    expect(pages.has('guide')).toBe(true);
    const targets = JSON.stringify([CHAPTERS, TROUBLES]).matchAll(/"page":"([^"]+)"/g);
    const wanted = [...targets].map((m) => m[1]);
    expect(wanted.length).toBeGreaterThan(3);
    expect(wanted.filter((p) => !pages.has(p))).toEqual([]);
  });

  it('표시(이름·굵게·단축키)를 읽고, 짝이 안 맞는 표시가 없다', () => {
    expect(parseGuideText('먼저 {수업 시작}을 **꼭** 누르고 [Ctrl+Alt+P]').map((x) => x.text).join('')).toBe('먼저 수업 시작을 꼭 누르고 Ctrl+Alt+P');
    for (const t of strings([CHAPTERS, TROUBLES, SHORTCUTS])) {
      const plain = parseGuideText(t).map((x) => x.text).join('');
      expect(plain, t).not.toMatch(/[{}]|\*\*/);
    }
  });

  it('처음 실행에서는 안내를 보지 않은 상태이고, 본 뒤에는 저장된다', () => {
    expect(DEFAULT_SETTINGS.guideSeen).toBe(false);
    expect(sanitizeSettings({ guideSeen: true }).guideSeen).toBe(true);
    expect(sanitizeSettings({ guideSeen: 'yes' as never }).guideSeen).toBe(false);
  });
});
