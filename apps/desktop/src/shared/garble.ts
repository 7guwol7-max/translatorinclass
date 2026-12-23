// 모델이 고장 나 만든 글(없는 낱말·거의 안 쓰는 글자)을 알아본다.
// 실제 점검: 가장 빠른 모델이 10번에 1번꼴로 멀쩡한 소리를 'Все адвайте ведущие действитегии...'(교과서 32쪽을 펴고…),
// 'В Фигстафе, Аризва, США, известау астразиа' 처럼 없는 러시아어 낱말로 번역하거나 '입읐영녹체에섖행빛을…' 처럼 받아썼다.
// 온도(temperature)를 0 으로 내려도 똑같이 나왔다 (15번 중 3번). 이런 답은 버리고 다른 모델로 다시 받는다.

/** 자주 쓰는 한글 2350자 (KS X 1001 완성형). 가(U+AC00)부터 한 글자에 1비트 */
const COMMON_HANGUL_B64 = [
  'kwf/PhGwAxMBKBARAACTBXseEbADlwE7EhGgAJOVazBRsAIRATIwEbACEQEKMHm4BhMBMBAAgAATAQsQEQAAkwMrEAAAAJMFa3RRsCMTATswEAAAAAAA',
  'cBGwAxMAKRARgCEBAAAwFbAOAwEwMAAAAhEBIxAAAAATgWsQEAADEwETEBEwAAEAADBVuCIAAAAwEbAClwf7OhGwAxMBIQAAAAAbDTs4EbADEwEzEQEA',
  'ABMFKxwRAAEAAAAQEbAAEwEqMBmwAgEAEBAAAAARAQMwEDACEwdrFBEAABMFK3T5uI8TATsQAAAAAAAAcNmwShMBOxARAAMRAAAwWbEqEQEAEAAAAREB',
  'CxAAAAATASsQAAABAQAgEBGgAhEBITBZsAIBAAAwGbAHEwE7OBGwAwAAAAAAAAATDTs4EbADAQAQAAAAABMBIBAQAAABAAAQAQAAAAAAMBEYAgAAABAA',
  'AAARASMAAAAAkwELEBEwABEBKzARsMcTATswAYACAAAAMBGwgxMBKzARsAMRAAowEbACEQAgAAAAAREBKxARoAITASsQAAABAQAAMBGQAhMBKzARsGYA',
  'AAAwEbAC0wdrOhGwBwMBIAAAAAATBWs4EbADEwG4EAAAABsFKxABAAMAAAAQEaACEQEKcHmwohEBChAAAAARAQAQEZAAEQEJAAAAAJMFu/L5sCITATsy',
  'ASAAAAAAMFmwBpMBOzARoCMRAABwEbACEQAQEAAAARMBAxABAACTBysWEAABAQAAMBEAAhEBKTARsAAAAAAwUbAOEwU7OBGwAwMAAQAAAACTATkQAAAC',
  'AwA7AAAAABMBIwAAAAAAAAAQAAAAAQAgMBGQAgAAAAAAAAAAAAAQAAACEQEDAAAAABMBK7B5sCMTATswEbACEQEh8NmwQxMBOzARsAMRASBwUbAiEwEg',
  'EBGQAREBCzARsAKTAasWAAABEwEhMBGwAgMBKTAxsAIAAAAwGbhCGwEzOBEwAwAAIAAAAAATBTMQEQAAAAAAAAEAAJMFIzABAAEBABAQETAAAQAAMBEw',
  'AgEAEBAAAAARAAAAAAACE4UDEBEQABMBKzB3uGMTATswkbCiEQECMHvwVxMBK3DR8OMRARswcbkKEwE7MAGQAhMBKzARsAITByswETADEwEjMBGwAhMB',
  'qzARtP4RAQkwcbhH0wV7MBGwA1MBIRARAAATBWswEbACEQEzEAAAABMF6zgQoAIBADAQEbACEwAgMHGwAgEAEBAAAAATAQsQERAAEwErAAAAAJMFazaV',
  'sAMTATsQAQACAAAAMBGwAwEAIBAAAAEAAAAwEbAKAwEQEAAAAREBAwAAAAITASMQAAADAAAAEAAAAAEAABAAkAIAAAAwETCGUwF7MBGwA1EBIQAAAAAT',
  'ATswEbACEQAQEAEAAhMBKxARAAIAAAAQEbACAQABMBGwAgEAEBABAAARASsQERACEwErAAAAAJMDKzARsAITATswAAACAAAAMBmwAxMBKxARsAMBAAAw',
  'EbACEwEhEAAAAgEBABAAAAATASsQEQACAQAgMBGwAhEBATARMAIAAAAwEbACEwM7MBGwAwEAIAAAAAATBTswEbACEQAQEAEAABMBKxQBAAABAAAQAYAC',
  'AQAAMBGwAgEAEBAAAAATASMQERACkwULEBEwABMBK3BRsCMTATswAAAAAAAAMBGwAxMBKxARMAMBAQowEbACAQAgAAAAABEAABARoACTBSsQAAACAAAA',
  'EBGQABEBKRARsAAAAAAwEbACEyErMBGwAwEAIAAAAAATBSswEbACEwE7EBEgABMhKzIRgAITACgwEaACEQEKMBGSAhEBITARAAITASswEZAC0wMrEhEw',
  'AhMBKwA=',
].join('');

let commonHangul: Uint8Array | null = null;

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 완성형 2350자에 없는 한글 음절 (예: 읐, 섖, 먄). 실제 받아쓰기 107개 가운데 고장 난 3개에만 있었다 */
export function rareHangul(text: string): string[] {
  commonHangul ??= decodeBase64(COMMON_HANGUL_B64);
  const out: string[] = [];
  for (const ch of text.normalize('NFC')) {
    const i = ch.charCodeAt(0) - 0xac00;
    if (i < 0 || i >= 11172) continue;
    if (!(commonHangul[i >> 3] & (1 << (i & 7)))) out.push(ch);
  }
  return out;
}

// ── 러시아어 낱말 목록 (블룸 필터) ──
// 러시아어 맞춤법 사전(Hunspell ru_RU, BSD)의 모든 소문자 낱말 꼴(약 140만 개)을 비트 표로 줄여 담았다 (scripts/build-lexicon.mjs).
// 표에 없다고 하면 확실히 사전에 없는 낱말이고, 있다고 하면 드물게(0.3%) 틀릴 수 있다 → 고장 난 낱말을 가끔 못 알아볼 뿐, 멀쩡한 낱말을 고장으로 보지는 않는다.

const MAGIC = 0x314d4c42; // 'BLM1'

function hashes(word: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < word.length; i++) {
    const c = word.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x5bd1e995) >>> 0;
    h2 ^= h2 >>> 15;
  }
  return [h1, (h2 | 1) >>> 0];
}

export class WordFilter {
  private readonly bits: Uint8Array;
  private readonly m: number;
  private readonly k: number;

  constructor(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 12 || view.getUint32(0, true) !== MAGIC) throw new Error('낱말 표 형식이 아닙니다');
    this.k = view.getUint32(4, true);
    this.m = view.getUint32(8, true);
    this.bits = bytes.subarray(12);
    // 길이가 한 바이트라도 다르면(잘리거나 줄 끝이 바뀜) 쓰지 않는다: 틀린 표는 멀쩡한 낱말을 없다고 볼 수 있다
    if (this.bits.length !== Math.ceil(this.m / 8) || this.k < 1) throw new Error('낱말 표 길이가 맞지 않습니다');
  }

  has(word: string): boolean {
    const [h1, h2] = hashes(word);
    for (let i = 0; i < this.k; i++) {
      const bit = (h1 + Math.imul(i, h2)) % this.m;
      const at = bit < 0 ? bit + this.m : bit;
      if (!(this.bits[at >> 3] & (1 << (at & 7)))) return false;
    }
    return true;
  }

  /** 낱말 목록으로 표를 만든다 (scripts/build-lexicon.mjs, 시험용) */
  static build(words: Iterable<string>, count: number, bitsPerWord: number): Uint8Array {
    const m = Math.max(64, Math.ceil(count * bitsPerWord));
    const k = Math.max(1, Math.round(bitsPerWord * Math.LN2));
    const out = new Uint8Array(12 + Math.ceil(m / 8));
    const view = new DataView(out.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, k, true);
    view.setUint32(8, m, true);
    const bits = out.subarray(12);
    for (const word of words) {
      const [h1, h2] = hashes(word);
      for (let i = 0; i < k; i++) {
        const bit = (h1 + Math.imul(i, h2)) % m;
        const at = bit < 0 ? bit + m : bit;
        bits[at >> 3] |= 1 << (at & 7);
      }
    }
    return out;
  }
}

/** 표에 넣고 찾을 때 같은 꼴로: 소문자, ё → е */
export function normalizeRussian(word: string): string {
  return word.toLowerCase().replace(/ё/g, 'е');
}

/** 붙임표 뒤에 붙는 조사 (кого-то, кто-нибудь, скажи-ка) */
const PARTICLES = new Set(['то', 'либо', 'нибудь', 'ка', 'таки', 'де']);
const WORD = /[\p{L}]+(?:-[\p{L}]+)*/gu;
const CYRILLIC_LOWER = /^[а-яё]+(?:-[а-яё]+)*$/;

/**
 * 러시아어 글에서 사전에 없는 소문자 낱말.
 * 대문자로 시작하는 낱말(사람·땅 이름: Минджун, Флагстафф, США)과 숫자에 붙은 꼴(32-й)은 보지 않는다.
 * partial: 받는 중인 글이면 아직 덜 온 마지막 낱말은 보지 않는다.
 */
export function unknownRussianWords(text: string, known: (word: string) => boolean, partial: boolean): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WORD)) {
    const token = m[0];
    const at = m.index ?? 0;
    if (partial && at + token.length >= text.length) continue;
    if (!CYRILLIC_LOWER.test(token)) continue;
    if (at > 0 && text[at - 1] === '-' && /\d/.test(text[at - 2] ?? '')) continue;
    const parts = token.split('-');
    while (parts.length > 1 && PARTICLES.has(parts[parts.length - 1])) parts.pop();
    for (const part of parts) {
      if (part.length < 2) continue;
      if (!known(normalizeRussian(part))) out.push(part);
    }
  }
  return out;
}

/**
 * 사전에 없지만 한국 학교 수업에서 쓰는 러시아어 낱말 (한국 문화 낱말을 러시아 글자로 옮긴 것).
 * 여기에 없는 낱말도 다른 모델이 똑같이 쓰면 그 수업 동안은 아는 낱말로 기억한다 (GarbleCheck.accept)
 */
const KOREAN_TERMS_RU = [
  'кимчи', 'кимчхи', 'ханбок', 'чхусок', 'чусок', 'соллаль', 'кимбап', 'кимпап', 'пибимпап', 'бибимбап', 'пульгоги', 'бульгоги',
  'токпокки', 'ттокпокки', 'тток', 'ттеок', 'ттоккук', 'токкук', 'хангыль', 'хангуль', 'тхэквондо', 'тхэквон', 'кимджан', 'юннори', 'юнноль',
  'чосон', 'корё', 'кайагым', 'каягым', 'пхансори', 'самульнори', 'ханок', 'ондоль', 'сонбэ', 'хубэ', 'онни', 'оппа', 'нуна', 'хён',
  'сонпхён', 'сонпён', 'чапчхэ', 'чапчэ', 'пхаджон', 'хотток', 'самгёпсаль', 'кимчхиччигэ', 'норэбан', 'чимчильбан', 'хэнё',
];

/** 러시아어 명사·형용사의 격 어미 (ханбок → ханбоке, ханбоков) */
const ENDINGS = /^(?:[аяоёеуюыиьй]|[оеё]м|[оеё]в|[оеё]й|[аяиы]м|[аяиы]х|[аяиы]ми|[оеь]ю|ой|ый|ий|ая|ое|ые|ие|ого|его|ому|ему|ую|ей)?$/;

/** 아는 낱말(word)의 격 변화 꼴인지. 어간이 세 글자는 되어야 한다 */
export function isFormOf(token: string, word: string): boolean {
  if (token === word) return true;
  const stem = word.replace(/[аяоёеуюыиьй]$/, '');
  return stem.length >= 3 && token.startsWith(stem) && ENDINGS.test(token.slice(stem.length));
}

export interface GarbleSource {
  lang: string;
  transcript: string;
  translations: Record<string, string>;
}

/**
 * 받아쓰기·번역이 모델 고장으로 나온 글인지 본다.
 * 러시아어 번역: 사전에 없는 소문자 낱말 / 한국어 받아쓰기·번역: 완성형 2350자에 없는 음절.
 */
export class GarbleCheck {
  /** 다른 모델도 똑같이 쓴 낱말·음절 (그 수업 동안 다시 묻지 않는다) */
  private readonly learned = new Set<string>();

  constructor(
    private readonly russian: WordFilter | null,
    /** 교사가 넣은 용어집처럼 따로 아는 글 */
    private readonly extra: () => string = () => '',
  ) {
    for (const w of KOREAN_TERMS_RU) this.learned.add(normalizeRussian(w));
  }

  /** 고장으로 보이는 낱말·음절 (없으면 빈 배열). partial: 받는 중인 글 */
  check(r: GarbleSource, partial: boolean): string[] {
    const bad: string[] = [];
    const extraText = this.extra();
    for (const text of [r.transcript, r.translations.ko ?? '']) {
      for (const ch of rareHangul(text)) if (!this.learned.has(ch) && !extraText.includes(ch)) bad.push(ch);
    }
    const ru = r.translations.ru;
    if (ru && this.russian) {
      const terms = [...this.learned, ...(normalizeRussian(extraText).match(/[а-я]+/g) ?? [])];
      const known = (w: string) => this.russian!.has(w) || terms.some((t) => isFormOf(w, t));
      bad.push(...unknownRussianWords(ru, known, partial));
    }
    return bad;
  }

  /** 다른 모델에게 다시 받은 답을 썼으면, 그 답에 있는 처음 보는 낱말은 진짜 낱말로 기억한다 (예: 사전에 없는 '해녀(хэнё)' 같은 음역) */
  accept(r: GarbleSource): void {
    for (const w of this.check(r, false)) this.learned.add(/[가-힣]/.test(w) ? w : normalizeRussian(w));
  }
}
