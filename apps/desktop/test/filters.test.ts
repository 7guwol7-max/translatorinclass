import { describe, expect, it } from 'vitest';
import { holdPartial, isBoilerplate, isFillerOnly, noiseReason, speechUnits, stripSoundTags, tooLongFor } from '../src/shared/filters';

describe('받아쓰기 거르기', () => {
  it('소리 표시만 있으면 빈 글로 본다', () => {
    expect(stripSoundTags('[음악] (웃음) ♪♪')).toBe('');
    expect(stripSoundTags('(웃음) 자, 시작합시다')).toBe('자, 시작합시다');
    expect(noiseReason({ transcript: '[Music]', speechSec: 2 })).toBe('empty');
    expect(noiseReason({ transcript: '*кашель*', speechSec: 1 })).toBe('empty');
  });

  it('군말뿐이면 거르고, 대답(네·예)은 남긴다', () => {
    for (const t of ['음...', '어', '아아', '음, 어…', '흠', 'Um.', 'uh', 'hmm', 'Эм...', 'ну', 'ừm', 'えーと', '嗯', '하하하']) {
      expect(isFillerOnly(t), t).toBe(true);
    }
    for (const t of ['네', '예.', '아니요', '아 네', '그러니까', 'OK', 'Да', 'Vâng', '자, 시작해요']) {
      expect(isFillerOnly(t), t).toBe(false);
    }
  });

  it('영상 끝인사·자막 제작 문구를 거른다', () => {
    for (const t of [
      '시청해 주셔서 감사합니다.',
      '구독과 좋아요 부탁드립니다!',
      'MBC 뉴스 이덕영입니다.',
      'Thank you for watching!',
      'Субтитры сделал DimaTorzok',
      'Продолжение следует...',
      '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目',
      'ご視聴ありがとうございました',
      'Cảm ơn các bạn đã theo dõi',
    ]) {
      expect(isBoilerplate(t), t).toBe(true);
    }
  });

  it('수업에서 할 만한 말은 끝인사 문구가 들어 있어도 남긴다', () => {
    for (const t of [
      '감사합니다.',
      '다음 시간에 만나요.',
      '오늘은 영상에 자막 제작하는 법을 배울 거예요.',
      'MBC 뉴스에 따르면 오늘 비가 많이 온대요.',
      '여러분, 조용히 하세요.',
    ]) {
      expect(isBoilerplate(t), t).toBe(false);
    }
  });

  it('소리 길이에 비해 너무 긴 글을 거른다', () => {
    expect(speechUnits('오늘은 광합성')).toBe(6);
    expect(speechUnits('Hôm nay')).toBe(3);
    expect(tooLongFor('오늘은 광합성을 배워요', 1.5)).toBe(false);
    const looped = '감사합니다 '.repeat(12);
    expect(noiseReason({ transcript: looped, speechSec: 2 })).toBe('too-long');
    expect(noiseReason({ transcript: '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요', speechSec: 3 })).toBeNull();
  });

  it('짧은 소리에 앞 문장을 그대로 되풀이하면 거르고, 다시 말한 것이면 남긴다', () => {
    const recent = ['오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요.'];
    expect(noiseReason({ transcript: '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요', speechSec: 1.5, recent })).toBe('echo');
    expect(noiseReason({ transcript: '오늘은 식물이 햇빛으로 양분을 만드는 과정을 배워요', speechSec: 3.2, recent })).toBeNull();
    expect(noiseReason({ transcript: '조용히 하세요', speechSec: 0.9, recent: ['조용히 하세요.'] })).toBeNull();
  });

  it('받는 중 자막: 군말·끝인사 앞부분이면 기다리고, 말이 시작되면 보여준다', () => {
    expect(holdPartial('음', 1)).toBe(true);
    expect(holdPartial('시청해', 1)).toBe(true);
    expect(holdPartial('Thank you for', 1)).toBe(true);
    expect(holdPartial('자, 오늘은', 1)).toBe(false);
    expect(holdPartial('오늘은 광합성을', 1)).toBe(false);
  });
});
