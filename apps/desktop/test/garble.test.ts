import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GarbleCheck, WordFilter, rareHangul, unknownRussianWords } from '../src/shared/garble';

const russian = new WordFilter(new Uint8Array(readFileSync(new URL('../src/main/lexicon/ru-words.bloom', import.meta.url))));
const ru = (text: string) => ({ lang: 'ko', transcript: '', translations: { ru: text } });

describe('완성형에 없는 한글 음절', () => {
  it('고장 난 받아쓰기의 음절을 찾는다 (실제 점검에서 나온 글)', () => {
    expect(rareHangul('입읐영녹체에섖행빛을이용해이산화탄소와물로')).toEqual(['읐', '섖']);
    expect(rareHangul('개먄 이는 사라믄 손을 뎔어 쥬서예.')).toEqual(['먄']);
  });

  it('보통 받아쓰기에는 없다', () => {
    for (const s of ['오늘은 식물의 광합성에 대해서 배워 볼 거예요.', '교과서 32쪽을 펴고 그림을 같이 봅시다.', '똑똑한 친구들, 쉿! 조용히 해요.', '꿰뚫어 봐요, 뭘 했니?', 'OK, 여러분']) {
      expect(rareHangul(s)).toEqual([]);
    }
  });
});

describe('러시아어 낱말 표', () => {
  it('직접 만든 표: 넣은 낱말은 있고, 안 넣은 낱말은 거의 없다', () => {
    const words = ['давайте', 'учебник', 'страница'];
    const f = new WordFilter(WordFilter.build(words, words.length, 12));
    for (const w of words) expect(f.has(w)).toBe(true);
    expect(f.has('адвайте')).toBe(false);
  });

  it('형식이 다르거나 길이가 맞지 않는 파일은 받지 않는다', () => {
    expect(() => new WordFilter(new Uint8Array(32))).toThrow();
    const good = WordFilter.build(['давайте'], 1, 12);
    expect(() => new WordFilter(good)).not.toThrow();
    const longer = new Uint8Array(good.length + 1); // 줄 끝이 CRLF 로 바뀌면 길어진다
    longer.set(good);
    expect(() => new WordFilter(longer)).toThrow();
    expect(() => new WordFilter(good.subarray(0, good.length - 1))).toThrow();
  });

  it('사전 낱말 꼴(격·활용)은 있다', () => {
    for (const w of ['давайте', 'откройте', 'учебники', 'странице', 'поднимите', 'фотосинтезе', 'хлоропластах', 'углекислого', 'глюкозу', 'еще', 'все']) {
      expect(russian.has(w)).toBe(true);
    }
  });
});

describe('사전에 없는 러시아어 낱말', () => {
  const known = (w: string) => russian.has(w);

  it('받는 중에는 덜 온 마지막 낱말을 보지 않는다', () => {
    expect(unknownRussianWords('Если у вас есть вопр', known, true)).toEqual([]);
    expect(unknownRussianWords('Если у вас есть вопр', known, false)).toEqual(['вопр']);
    expect(unknownRussianWords('Все адвайте ведущ', known, true)).toEqual(['адвайте']);
  });

  it('이름(대문자)·숫자에 붙은 꼴·붙임표 조사는 보지 않는다', () => {
    for (const s of [
      'Лоуэлл в Флагстаффе, штат Аризона,',
      'Минджун, прочитай, пожалуйста, первое предложение.',
      'Откройте учебники на 32-й странице и давайте посмотрим на картинки.',
      'Если у кого-то есть вопросы, поднимите руки, пожалуйста.',
      'Во-первых, прочитайте текст. Кое-кто опять забыл учебник дома.',
      'Пожалуйста, говорите по-корейски медленнее. Скажи-ка, сколько будет семью восемь?',
    ]) {
      expect(unknownRussianWords(s, known, false)).toEqual([]);
    }
  });
});

describe('GarbleCheck (실제 점검에서 나온 답)', () => {
  const g = new GarbleCheck(russian);

  it('고장 난 번역은 알아본다', () => {
    expect(g.check(ru('Все адвайте ведущие действитегии...'), false)).toEqual(['адвайте', 'действитегии']);
    expect(g.check(ru('В грудах, будфте'), false)).toEqual(['будфте']);
    expect(g.check(ru('Давайте авестий действие, ребра? Давайте зададий ветву?'), false)).toEqual(['авестий', 'зададий', 'ветву']);
    expect(g.check(ru('С исадуждейи и вади в хгавае все саздаёед гезусари.'), false).length).toBeGreaterThanOrEqual(4);
    expect(g.check(ru('В Фигстафе, Аризва, США, известау астразиа Аризва'), false)).toEqual(['известау', 'астразиа']);
    expect(g.check(ru('адада'), false)).toEqual(['адада']);
    expect(g.check({ lang: 'ko', transcript: '입읐영녹체에섖행빛을이용해이산화탄소와물로', translations: {} }, false)).toEqual(['읐', '섖']);
  });

  it('멀쩡한 번역은 그대로 둔다', () => {
    for (const s of [
      'Сегодня мы узнаем о фотосинтезе растений.',
      'Откройте учебник на странице 32 и давайте посмотрим на картинку вместе.',
      'В хлоропластах листьев с помощью солнечного света из углекислого газа и воды образуется глюкоза.',
      'По группам',
      'Пожалуйста, запишите результаты экспериментов по группам в рабочие листы и представьте их.',
      'Домашнее задание нужно сдать до следующего вторника.',
      'У кого-нибудь есть вопросы?',
      'Геологическая служба США, отдел астрогеологии и команда в Флагстаффе, штат Аризона...',
      'Ещё раз повторите за мной: «Здравствуйте». Всё, урок окончен. До свидания!',
      'Сегодня в столовой на обед кимчи, рис и суп. На Чхусок мы едим сонпхён и надеваем ханбок.',
    ]) {
      expect(g.check(ru(s), false)).toEqual([]);
    }
  });

  it('용어집 낱말은 아는 낱말로 본다', () => {
    const withGlossary = new GarbleCheck(russian, () => '해녀 = хэнё\n윷놀이 = юттори');
    expect(withGlossary.check(ru('Мы играли в юттори.'), false)).toEqual([]);
    expect(new GarbleCheck(russian).check(ru('Мы играли в юттори.'), false)).toEqual(['юттори']);
  });

  it('다른 모델도 똑같이 쓴 낱말은 그 뒤로 다시 묻지 않는다', () => {
    const c = new GarbleCheck(russian);
    expect(c.check(ru('Мы играли в юттори.'), false)).toEqual(['юттори']);
    c.accept(ru('Мы играли в юттори на празднике.'));
    expect(c.check(ru('Давайте сыграем в юттори.'), false)).toEqual([]);
  });

  it('낱말 표가 없으면 러시아어는 보지 않는다', () => {
    expect(new GarbleCheck(null).check(ru('Все адвайте ведущие'), false)).toEqual([]);
  });
});
