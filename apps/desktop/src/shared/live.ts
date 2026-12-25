// Live 모드에서 main 과 화면이 같이 쓰는 순수 함수 (테스트 대상)
import type { Channel } from './types';

/** 기본 Live 번역 모델 (키 목록에 없으면 목록에서 고른다) */
export const DEFAULT_LIVE_MODEL = 'gemini-3.5-live-translate-preview';

/**
 * 채널마다 열 Live 세션의 목표 언어. 실시간 번역 모델은 세션 하나가 목표 언어 하나만 맡는다.
 * - 교사 마이크: 한국어 → 학생 언어마다 하나
 * - 학생 마이크: 학생 말 → 한국어 하나
 * - 함께 쓰는 마이크: 둘 다 (자기 언어로 말하면 그 세션은 아무것도 내지 않는다)
 */
export function liveTargets(channel: Channel, studentLanguages: string[]): string[] {
  const langs = [...new Set(studentLanguages.filter((l) => l && l !== 'ko'))];
  if (channel === 'teacher') return langs;
  if (channel === 'student') return ['ko'];
  return [...langs, 'ko'];
}

/** 이 키의 Live 모델 중 실시간 번역 모델 (안정판 먼저, 최신 버전 먼저) */
export function liveTranslateModels(names: string[]): string[] {
  const version = (id: string) => Number(/^gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? 0);
  return [...new Set(names.map((n) => n.replace(/^models\//, '')))]
    .filter((id) => /live/.test(id) && /translate/.test(id))
    .sort((a, b) => Number(/preview|exp/.test(a)) - Number(/preview|exp/.test(b)) || version(b) - version(a));
}

/** 쓸 Live 모델: 지금 고른 것이 목록에 있으면 그대로, 아니면 목록의 첫 번역 모델 (목록이 비었으면 그대로) */
export function pickLiveModel(names: string[], current: string): string {
  const usable = liveTranslateModels(names);
  if (usable.length === 0 || usable.includes(current)) return current;
  return usable[0];
}

/**
 * 이번 차례에 지금까지 온 글(seen)을 보고, 새 조각에서 새로 온 부분만 돌려준다.
 * 서버가 새 글자만 보내지 않고 지금까지의 전체를 다시 보내면 앞부분을 뗀다.
 */
export function freshText(seen: string, next: string): string {
  return seen && next.length > seen.length && next.startsWith(seen) ? next.slice(seen.length) : next;
}

/** 띄어쓰기 없이 쓰는 글자 (문장 사이에 빈칸을 넣지 않는다) */
const UNSPACED_START = /^[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;

/** 자막에 새 글자를 잇는다. 앞 문장이 끝났거나 말이 한 번 끊긴 자리(gap)인데 빈칸 없이 왔으면 빈칸을 넣는다 */
export function appendText(prev: string, next: string, gap = false): string {
  if (!prev) return next.trimStart();
  if (/\s$/.test(prev) || !/^[\p{L}\p{N}"'«“(¿¡]/u.test(next) || UNSPACED_START.test(next)) return prev + next;
  return gap || (/[.!?…]["'”’»)]*$/.test(prev) && /^[\p{L}"'«“(¿¡]/u.test(next)) ? `${prev} ${next}` : prev + next;
}

/** 문장 끝 부호 (뒤에 닫는 따옴표·괄호가 올 수 있다). '1.' '3.5' 처럼 숫자 뒤의 점은 문장 끝으로 세지 않는다 */
const SENTENCE_END = /(?:(?<![\p{N}.])\.|[!?…]|\.{2,})+["'”’»)\]]*(?=\s|$)|[。！？｡।۔။។]+["'”’»」』）)\]]*/gu;

/** 글 안에서 문장이 끝난 자리들 (부호 바로 뒤) */
export function sentenceEnds(text: string): number[] {
  return [...text.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length);
}

/** 문장 부호를 거의 쓰지 않는 언어: 부호가 없어도 덜 온 글로 보지 않는다 */
const NO_STOPS = new Set(['th', 'lo', 'km', 'my']);
/** 부호 없이 와도 문장이 끝난 것이 분명한 한국어 끝말. '확인하지'·'보고'처럼 뒤가 더 올 수 있는 말은 넣지 않는다 */
const KOREAN_ENDING = /(?:요|죠|까|니다|(?:는|었|았|했|겠|였|졌|렸|됐)다|세요|십시오)$|^(?:네|예|응|자|그래|좋아|맞아|아니|아니야)$/u;
const STOP_AT_END = /[.!?…。！？｡।۔။។]["'”’»」』）)\]]*$/u;

/** 문장 부호로 끝났는지 */
export function endsWithStop(text: string): boolean {
  return STOP_AT_END.test(text.trim());
}

/** 문장이 끝까지 온 글인지 (문장 부호로 끝나거나, 부호가 없어도 끝난 것이 분명한 말) */
export function looksFinished(text: string, lang: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (NO_STOPS.has(lang)) return true;
  return STOP_AT_END.test(t) || (lang === 'ko' && KOREAN_ENDING.test(t));
}

/** 글자·숫자 수 (빈칸·부호 뺌) */
export function letterCount(text: string): number {
  return [...text].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
}

const VIETNAMESE = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i;
const LATIN_LANGS = ['vi', 'en', 'uz', 'tl', 'id', 'tr', 'es', 'pt', 'fr', 'de'];
const CYRILLIC_LANGS = ['ru', 'mn', 'kk', 'ky', 'uk'];

/**
 * 받아쓴 글의 글자로 언어를 짐작한다 (Live 가 언어 코드를 안 줄 때). candidates 는 이 학급에서 나올 수 있는 언어.
 * 모르겠으면 ''.
 */
export function guessLanguage(text: string, candidates: string[]): string {
  const letters = [...text].filter((ch) => /\p{L}/u.test(ch));
  if (letters.length < 2) return '';
  const share = (re: RegExp) => letters.filter((ch) => re.test(ch)).length / letters.length;
  const among = (langs: string[]) => langs.filter((l) => candidates.includes(l));
  const only = (langs: string[]) => (among(langs).length === 1 ? among(langs)[0] : '');

  if (share(/\p{Script=Hangul}/u) > 0.5) return 'ko';
  if (share(/[\p{Script=Hiragana}\p{Script=Katakana}]/u) > 0.1) return 'ja';
  if (share(/\p{Script=Han}/u) > 0.5) return candidates.includes('zh') || !candidates.includes('ja') ? 'zh' : 'ja';
  if (share(/\p{Script=Cyrillic}/u) > 0.5) {
    if (/[әғқңұһі]/i.test(text) && candidates.includes('kk')) return 'kk';
    if (/[өү]/i.test(text) && candidates.includes('mn')) return 'mn';
    if (/[їєґ]/i.test(text) && candidates.includes('uk')) return 'uk';
    return among(CYRILLIC_LANGS)[0] ?? 'ru';
  }
  const scripts: [RegExp, string[]][] = [
    [/\p{Script=Thai}/u, ['th']],
    [/\p{Script=Khmer}/u, ['km']],
    [/\p{Script=Myanmar}/u, ['my']],
    [/\p{Script=Bengali}/u, ['bn']],
    [/\p{Script=Devanagari}/u, ['ne', 'hi']],
    [/\p{Script=Arabic}/u, ['ur', 'ar', 'fa']],
  ];
  for (const [re, langs] of scripts) if (share(re) > 0.5) return among(langs)[0] ?? langs[0];
  if (share(/\p{Script=Latin}/u) > 0.5) {
    if (VIETNAMESE.test(text) && candidates.includes('vi')) return 'vi';
    return only(LATIN_LANGS.filter((l) => l !== 'vi' || VIETNAMESE.test(text)));
  }
  return '';
}
