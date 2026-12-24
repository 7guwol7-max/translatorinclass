// 끊긴 교사 문장을 이어받았다고 볼 수 있는지 (순수 함수 — 테스트 대상).
// 이어받는 요청에는 '앞부분까지 합친 문장 전체'를 번역하라고 하지만, 새 말이 앞 문장과 상관없으면 모델은 새 말만 번역한다.
// 그 답을 앞 자막 자리에 쓰면 앞 문장의 번역이 사라지므로, 앞 번역의 낱말이 새 번역에 남아 있는지 보고 정한다.

/** 띄어쓰기 없이 쓰는 글자: 낱말 대신 두 글자씩 본다 */
const UNSPACED = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;
/** 앞 번역 낱말이 이 비율 넘게 남아 있으면 이어진 문장 */
const KEPT_SHARE = 0.3;

/** 비교 단위: 낱말의 앞 4글자 (어미가 바뀌어도 같은 낱말로 본다), 띄어쓰기 없는 글은 이어진 두 글자 */
function units(text: string): Set<string> {
  const out = new Set<string>();
  for (const [word] of text.normalize('NFC').toLowerCase().matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const chars = [...word];
    if (UNSPACED.test(word)) for (let i = 0; i + 1 < Math.max(2, chars.length); i++) out.add(chars.slice(i, i + 2).join(''));
    else out.add(chars.slice(0, 4).join(''));
  }
  return out;
}

/** 앞 번역들의 내용이 새 번역들에 남아 있는지. 견줄 번역이 없으면 이어진 것으로 본다 */
export function keepsPrevious(previous: Record<string, string>, next: Record<string, string>): boolean {
  let compared = 0;
  let kept = 0;
  for (const [lang, text] of Object.entries(previous)) {
    const before = units(text);
    if (before.size === 0 || !next[lang]) continue;
    const after = units(next[lang]);
    compared++;
    if ([...before].filter((u) => after.has(u)).length / before.size >= KEPT_SHARE) kept++;
  }
  return compared === 0 || kept * 2 >= compared;
}
