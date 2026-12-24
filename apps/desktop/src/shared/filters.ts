// 받아쓰기가 실제로 한 말인지 거르는 규칙 (순수 함수 — 테스트 대상).
// 교실 잡음·먼 말소리를 받으면 모델이 말을 지어내는 일이 있다:
// - 소리 표시만 있는 글: [음악] (웃음) ♪
// - 군말만 있는 글: "음…", "어"
// - 영상 끝인사·자막 제작 문구: "시청해 주셔서 감사합니다", "Субтитры сделал…", "字幕由…"
// - 소리 길이에 비해 너무 긴 글 (같은 말을 되풀이하는 등)
// - 바로 앞 문장을 그대로 되풀이한 글 (문맥으로 준 문장을 다시 받아씀)
// - 모델 고장으로 나온 글: 같은 글자 한두 개만 되풀이 ("ʆʆʆʆ ʆʆʆʆʆʆ"), 되풀이 표시 〃 ("〃〃포도당을 만들어요.") — 둘 다 실제로 교사 문장에서 나온 적이 있다

export type NoiseReason = 'empty' | 'filler' | 'boilerplate' | 'too-long' | 'echo' | 'glitch';

/** 소리 표시로 보는 괄호 안 글 최대 길이 */
const MAX_TAG_CHARS = 24;
/** 1초에 말할 수 있는 최대 글자 단위 (빠른 한국어도 1초에 7~8음절) + 여유 */
const UNITS_PER_SEC = 10;
const UNITS_SLACK = 8;
/** 앞 문장 되풀이로 볼 때: 그 문장을 다시 말하기에 소리가 이보다 짧으면 */
const ECHO_UNITS_PER_SEC = 6;
const ECHO_SLACK = 3;
/** 끝인사 문구가 글의 이 비율 넘게 차지하면 지어낸 글로 본다 */
const BOILERPLATE_SHARE = 0.6;

/** [음악] (웃음) （拍手） *기침* ♪ 같은 소리 표시를 지운다 */
export function stripSoundTags(text: string): string {
  const max = MAX_TAG_CHARS;
  return text
    .replace(new RegExp(`\\[[^\\]]{0,${max}}\\]`, 'g'), ' ')
    .replace(new RegExp(`【[^】]{0,${max}}】`, 'g'), ' ')
    .replace(new RegExp(`\\([^)]{0,${max}}\\)`, 'g'), ' ')
    .replace(new RegExp(`（[^）]{0,${max}}）`, 'g'), ' ')
    .replace(new RegExp(`\\*[^*]{1,${max}}\\*`, 'g'), ' ')
    .replace(/[♪♫♬🎵🎶]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 비교용: 소문자, 글자·숫자만 */
export function normalizeText(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

const DENSE = /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-䶿一-鿿가-힣豈-﫿]/u;

/** 말 길이 짐작용 글자 단위: 한글·한자·가나·숫자는 1, 그 밖의 글자는 0.5 */
export function speechUnits(text: string): number {
  let units = 0;
  for (const ch of text.normalize('NFC')) {
    if (DENSE.test(ch) || /\p{N}/u.test(ch)) units += 1;
    else if (/\p{L}/u.test(ch)) units += 0.5;
  }
  return units;
}

/** 뜻 없는 군말 (말 전체가 이것뿐이면 자막으로 내지 않는다). 네·예·응·ừ·うん·mhm 같은 대답은 넣지 않는다 */
const FILLER = new RegExp(
  '^(?:' +
    [
      // 한국어
      '음+', '으+음*', '어+', '아+', '에+', '엄+', '흠+', '허+', '헉', '오+', '우+', '와+', '자+', '흐+음*', '휴+', '하+', '헤+', '호+', '히+', '그+',
      'ㅋ+', 'ㅎ+',
      // 영어
      'u+m+', 'u+h+m*', 'h+m+', 'm+', 'a+h+', 'o+h+', 'e+r+m*', 'e+h+',
      // 러시아어
      'э+м*', 'м+', 'а+', 'ну+', 'х+м+', 'о+', 'ой', 'ах',
      // 베트남어
      'ờ+', 'ừ+m+', 'à+', 'ơ+', 'ư+m+',
      // 일본어
      'え+ー*と?', 'えっと', 'あの+ー*', 'うー+ん', 'ん+', 'あ+ー*', 'お+ー*',
      // 중국어
      '嗯+', '啊+', '呃+', '哦+', '额+', '噢+', '唔+', '那个',
    ].join('|') +
    ')$',
  'u',
);

export function isFillerOnly(text: string): boolean {
  const tokens = stripSoundTags(text)
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => FILLER.test(t));
}

/** 잡음에서 모델이 자주 지어내는 문구 중 수업에서 거의 안 하는 말 (짧은 글에 들어 있으면 지어낸 글로 본다). 비교는 normalizeText 로 */
const STRONG = [
  // 한국어
  '시청해주셔서감사합니다', '시청해주셔서고맙습니다', '시청해주신여러분', '구독과좋아요', '좋아요와구독', '구독좋아요', '좋아요구독',
  '구독부탁드립니다',
  // 영어
  'thankyouforwatching', 'thanksforwatching', 'thankyouverymuchforwatching', 'likeandsubscribe', 'subscribetomychannel',
  'subtitlesby', 'captionsby', 'amaraorg',
  // 러시아어
  'субтитрысделал', 'субтитрысоздавал', 'субтитрыподготовил', 'редакторсубтитров', 'продолжениеследует', 'спасибозапросмотр',
  'подписывайтесьнаканал',
  // 일본어
  'ご視聴ありがとうございました', 'ご視聴ありがとうございます', 'チャンネル登録',
  // 중국어
  '字幕由', '字幕组', '字幕志愿者', '请不吝点赞', '点赞订阅', '订阅转发', '明镜与点点',
  // 베트남어
  'cảmơncácbạnđãtheodõi', 'hãyđăngkýkênh', 'đăngkýkênh', 'nhớđăngkýkênh',
].map(normalizeText);
/** 수업에서도 할 수 있는 말: 글 대부분을 차지할 때만 지어낸 글로 본다 */
const WEAK = [
  '끝까지시청', '알림설정', '다음영상에서', '자막제공', '자막제작', '한글자막', 'pleasesubscribe', 'субтитр', 'ставьтелайки',
  '高評価', '谢谢观看', '感谢观看', 'cảmơncácbạnđãxem',
].map(normalizeText);
/** 방송 맺음말: "MBC 뉴스 ○○○입니다" */
const SIGN_OFF = /(?:mbc|kbs|sbs|jtbc|ytn|obs|tbs|mbn|연합)뉴스[가-힣]{2,5}(?:기자)?입니다/u;
/** 이보다 짧은 글에 STRONG 문구가 있으면 지어낸 글 */
const STRONG_MAX_CHARS = 60;
/** 글자가 이만큼 넘게 있는데 서로 다른 글자가 GLITCH_MAX_DISTINCT 개 이하면 고장으로 본다 */
const GLITCH_MIN_LETTERS = 8;
const GLITCH_MAX_DISTINCT = 2;
/**
 * 말에는 없는 되풀이 표시(〃). 끊긴 문장을 이어받는 요청에서 모델이 앞부분을 "〃〃" 로 적고
 * 문장 전체 번역을 알아볼 수 없는 러시아어로 낸 적이 있다 (실제 Gemini 점검)
 */
const DITTO_MARK = /\u3003/u;

export function isBoilerplate(text: string): boolean {
  const all = normalizeText(stripSoundTags(text));
  if (!all) return false;
  if (all.length <= STRONG_MAX_CHARS && (STRONG.some((p) => all.includes(p)) || SIGN_OFF.test(all))) return true;
  let rest = all;
  for (const phrase of [...STRONG, ...WEAK]) rest = rest.split(phrase).join('');
  if (rest.length === all.length) return false;
  return rest.length <= 2 || rest.length <= all.length * (1 - BOILERPLATE_SHARE);
}

/** 받는 중인 글이 끝인사 문구의 앞부분일 수 있는지 (확정될 때까지 보여주지 않는다) */
function boilerplatePrefix(text: string): boolean {
  const t = normalizeText(text);
  return t.length >= 2 && [...STRONG, ...WEAK].some((p) => p.startsWith(t));
}

function letters(text: string): string[] {
  return [...text.normalize('NFC')].filter((ch) => /\p{L}/u.test(ch));
}

/**
 * 모델 고장으로 나온 글인지: 같은 글자 한두 개만 되풀이 (예: "ʆʆʆʆ ʆʆʆʆʆʆ ʆʆʆʆʆ"), 또는 되풀이 표시 〃 가 있음.
 * 소리는 멀쩡한데 모델이 잘못 낸 것이라 버리지 않고 다른 모델로 다시 받는다. 웃음·군말("하하하하", "ㅋㅋㅋ")은 군말로 따로 거른다
 */
export function isGlitch(text: string): boolean {
  const clean = stripSoundTags(text);
  if (DITTO_MARK.test(clean)) return true;
  const all = letters(clean);
  const kinds = new Set(all).size;
  if (all.length < GLITCH_MIN_LETTERS || kinds > GLITCH_MAX_DISTINCT || isFillerOnly(clean)) return false;
  // 짧은 낱말을 되풀이한 진짜 말은 남긴다: "조용, 조용, 조용, 조용!" "안 돼, 안 돼" "да, да, да, да" "네, 네, 네…"
  const syllables = all.every((ch) => DENSE.test(ch));
  const shortWords = clean.split(/[^\p{L}]+/u).every((w) => [...w].length <= 3);
  return !(kinds === 2 ? syllables || shortWords : syllables && shortWords);
}

/** 소리 길이(초)에 비해 글이 너무 긴지 */
export function tooLongFor(text: string, speechSec: number): boolean {
  return speechUnits(text) > UNITS_PER_SEC * Math.max(0, speechSec) + UNITS_SLACK;
}

export interface TranscriptCheck {
  transcript: string;
  /** 말소리로 들린 길이 (초) */
  speechSec: number;
  /** 최근 확정된 받아쓰기들 (되풀이 확인용) */
  recent?: string[];
}

/** 자막으로 내면 안 되는 이유. null 이면 내도 된다 */
export function noiseReason(input: TranscriptCheck): NoiseReason | null {
  const text = stripSoundTags(input.transcript);
  if (!normalizeText(text)) return 'empty';
  if (isFillerOnly(text)) return 'filler';
  if (isBoilerplate(text)) return 'boilerplate';
  if (isGlitch(text)) return 'glitch';
  if (tooLongFor(text, input.speechSec)) return 'too-long';
  const norm = normalizeText(text);
  const repeated = (input.recent ?? []).some((r) => normalizeText(r) === norm);
  if (repeated && speechUnits(text) > ECHO_UNITS_PER_SEC * input.speechSec + ECHO_SLACK) return 'echo';
  return null;
}

/** 받는 중 자막을 아직 보여주지 않을지 (군말·소리 표시뿐이거나, 끝인사 문구로 이어질 수 있거나, 이미 너무 길거나, 한 글자만 되풀이하면) */
export function holdPartial(text: string, speechSec: number): boolean {
  const clean = stripSoundTags(text);
  if (!normalizeText(clean)) return true;
  const all = letters(clean);
  const oneLetter = all.length >= 3 && new Set(all).size === 1;
  return isFillerOnly(clean) || isBoilerplate(clean) || boilerplatePrefix(clean) || tooLongFor(clean, speechSec) || oneLetter;
}
