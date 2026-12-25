// Live 모드 모의 수업: 선생님이 한 말의 끝 낱말까지 그 자막에 나오는지 (다음 자막 앞에 붙지 않는지) 본다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveEngine } from '../src/main/live';
import type { LiveConnection, LiveHandlers } from '../src/main/providers/gemini-live';
import { ProviderError } from '../src/main/providers/errors';
import type { CaptionSlot, SegmentMeta } from '../src/main/pipeline';
import { DEFAULT_SETTINGS, type Caption, type Channel, type Settings } from '../src/shared/types';
import { HOLDING, LECTURE, runClass, SCREENSHOT, whole, type ClassResult, type Line, type ServerModel } from './helpers/live-class';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-25T01:00:00Z'));
});
afterEach(() => vi.useRealTimers());

const spoken = (lines: Line[]) => lines.filter((l) => !l.noise);

/** 문장마다 원문과 번역이 같은 자막 하나에 통째로 들어 있어야 한다 */
function expectWhole(r: ClassResult, lines: Line[], langs = ['ru']): void {
  const shown = r.captions.map((c) => `${c.transcript} / ${Object.values(c.translations).join(' / ')}`).join('\n');
  for (const l of spoken(lines)) {
    const c = r.captions.find((x) => x.transcript.includes(l.ko));
    expect(c, `'${l.ko}' 가 한 자막에 없음\n${shown}`).toBeDefined();
    for (const lang of langs) expect(c!.translations[lang], shown).toContain(l.tr[lang]);
  }
  expect(r.captions.every((c) => c.final), shown).toBe(true);
}

/** 원문이 겹치거나 사라지지 않았는지 */
function expectSameWords(r: ClassResult, lines: Line[]): void {
  expect(r.captions.map((c) => c.transcript).join(' ')).toBe(spoken(lines).map((l) => l.ko).join(' '));
}

const SERVERS: [string, ServerModel][] = [
  ['소리가 끊기면 끝말을 쥐고 있는 서버', HOLDING],
  ['끝을 알리면 바로 내놓는 서버', { ...HOLDING, flushOnEnd: true }],
  ['조용하면 차례를 마쳤다고 알리는 서버', { ...HOLDING, turnAfterSilence: 0.8 }],
  ['소리와 상관없이 답하는 서버', { ...HOLDING, wallClock: true }],
  ['느린 서버', { lagIn: 1.2, lagOut: 2.8 }],
];

describe('Live 모드: 문장이 끝까지 한 자막에', () => {
  it.each(SERVERS)('사용자 화면의 말 — %s', async (_name, model) => {
    const r = await runClass(SCREENSHOT, { model });
    expectWhole(r, SCREENSHOT);
    expectSameWords(r, SCREENSHOT);
    expect(r.fallbacks).toHaveLength(0); // 무료 요청을 더 쓰지 않는다
    expect(Math.max(...r.tailDelay)).toBeLessThan(model.lagIn + 0.3);
    expect(Math.max(...r.tailDelayTr.ru)).toBeLessThan(model.lagOut + 0.3);
  });

  it.each(SERVERS)('짧게 쉬며 이어 가는 설명 — %s', async (_name, model) => {
    const r = await runClass(LECTURE, { model });
    expectWhole(r, LECTURE);
    expectSameWords(r, LECTURE);
    expect(r.fallbacks).toHaveLength(0);
    expect(r.captions.length).toBeGreaterThanOrEqual(3); // 한 자막에 다 몰아넣지 않는다
    expect(Math.max(...r.captions.map((c) => c.transcript.length))).toBeLessThan(80);
  });

  it('조용한 소리로는 나아가지 않는 서버: 끝말이 안 오면 녹음으로 다시 받아 같은 자막을 채운다', async () => {
    const answer = (slot: CaptionSlot) => {
      const line = SCREENSHOT.find((l) => slot.shown && l.ko.startsWith(slot.shown.transcript.split(' ')[0]));
      const joined = line?.ko.startsWith('좀') ? [SCREENSHOT[2], SCREENSHOT[3]] : line ? [line] : [];
      return joined.length ? { transcript: joined.map((l) => l.ko).join(' '), translations: { ru: joined.map((l) => l.tr.ru).join(' ') } } : { transcript: SCREENSHOT[0].ko, translations: SCREENSHOT[0].tr };
    };
    const r = await runClass(SCREENSHOT, { model: { ...HOLDING, needsSpeech: true }, answer });
    expectWhole(r, SCREENSHOT);
    expect(r.fallbacks.every((f) => f.slot)).toBe(true); // 새 자막이 아니라 그 자리에
    expect(r.fallbacks.length).toBeLessThanOrEqual(4);
  });

  it('학생 언어가 둘이면 두 번역 모두 그 문장의 자막에', async () => {
    const uz = ['Bugun oʻsimlik qanday ozuqa hosil qilishini oʻrganamiz.', 'Oʻsimlik quyosh nuridan oʻzi ozuqa yaratadi.', 'Bu jarayon fotosintez deyiladi.', 'Ellik ikkinchi betni ochib, rasmni birga koʻramizmi?', 'Bargdagi yashil donachalarni koʻryapsizmi?', 'Shu yerda quyosh nuri yigʻilib ozuqaga aylanadi.'];
    const lines = LECTURE.map((l, i) => ({ ...l, tr: { ...l.tr, uz: uz[i] } }));
    const r = await runClass(lines, { langs: ['ru', 'uz'] });
    expectWhole(r, lines, ['ru', 'uz']);
    expect(r.fallbacks).toHaveLength(0);
  });

  it('문장 사이의 짧은 잡음은 자막이 되지 않고, 앞뒤 문장도 건드리지 않는다', async () => {
    const lines: Line[] = [
      SCREENSHOT[1],
      { ko: '쿵', tr: {}, gap: 0.6, noise: true },
      { ...LECTURE[3], gap: 2 },
      { ko: '쿵', tr: {}, gap: 4, noise: true },
      { ...LECTURE[0], gap: 4 },
    ];
    const r = await runClass(lines);
    expectWhole(r, lines);
    expectSameWords(r, lines);
    expect(r.fallbacks).toHaveLength(0);
  });

  it('선생님이 말하지 않는 동안에는 자막도 요청도 없다', async () => {
    const r = await runClass([{ ko: '쿵', tr: {}, gap: 3, noise: true }, { ko: '쿵', tr: {}, gap: 5, noise: true }], { tailSec: 20 });
    expect(r.history.filter((h) => !h.caption.removed)).toHaveLength(0);
    expect(r.fallbacks).toHaveLength(0);
  });

  it('문장 부호 없이 길게 이어 말해도 사라지거나 겹치는 낱말이 없다', async () => {
    const lines: Line[] = Array.from({ length: 7 }, (_, i) => ({
      ko: `${i}번째로 색깔을 칠하고 이름을 적은 다음 앞으로 가져오고`, tr: { ru: `${i} раскрасьте напишите имя и принесите вперёд` }, gap: 0.5,
    }));
    const r = await runClass(lines);
    expectSameWords(r, lines);
    expect(r.captions.map((c) => c.translations.ru).join(' ')).toBe(lines.map((l) => l.tr.ru).join(' '));
    expect(r.captions.length).toBeGreaterThan(1);
  });

  it('무작위로 만든 수업 24개: 원문은 모두 한 자막에 온전하고, 번역도 거의 모두 같은 자막에 있다', async () => {
    let sentences = 0;
    let together = 0;
    let asked = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const { lines, model } = randomClass(seed);
      const r = await runClass(lines, { model });
      expectSameWords(r, lines);
      for (const l of lines) {
        sentences++;
        expect(whole(r.captions, l), `${seed}: ${l.ko}`).toBe(true);
        if (r.captions.some((c) => c.transcript.includes(l.ko) && c.translations.ru?.includes(l.tr.ru))) together++;
      }
      asked += r.fallbacks.length;
    }
    expect(together / sentences).toBeGreaterThan(0.97);
    expect(asked).toBe(0);
  });
});

/** 쉼의 길이, 문장 길이, 서버가 늦는 정도를 바꿔 가며 만든 수업 */
function randomClass(seed: number): { lines: Line[]; model: ServerModel } {
  let a = seed;
  const r = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list: string[]) => list[Math.floor(r() * list.length)];
  const KO = '오늘은 식물이 햇빛을 받아서 양분을 만드는 과정을 배워 교과서 그림을 같이 보면서 학생들이 모둠별로 활동지에 색깔을 칠하고 이름을 적은 다음 앞으로 가져오면 선생님이 하나씩 확인해서'.split(' ');
  const RU = 'сегодня растения свет получают питание создают процесс изучим учебник картинку вместе смотрим ученики группами листок цвет красят имя пишут потом вперёд принесут учитель каждый'.split(' ');
  const END = ['거예요.', '합니다.', '하세요.', '볼까요?', '않았어요.', '봅시다.'];
  const pace = r(); // 0 에 가까우면 이어 말하고, 1 에 가까우면 띄엄띄엄 말한다
  const lines = Array.from({ length: 8 }, (_, i): Line => {
    const n = 1 + Math.floor(r() * 7);
    const ko = [...Array.from({ length: n }, () => pick(KO)), pick(END)];
    ko[0] += i;
    const ru = Array.from({ length: Math.max(1, Math.round((n + 1) * (0.6 + r() * 0.5))) }, () => pick(RU));
    ru[0] += i;
    const rest: Record<number, number> = {};
    for (let j = 0; j < n; j++) if (r() < 0.12) rest[j] = 0.35 + r() * 1.3;
    return { ko: ko.join(' '), tr: { ru: `${ru.join(' ')}.` }, gap: r() < pace ? 1 + r() * 6 : 0.35 + r() * 0.8, rest };
  });
  return { lines, model: { lagIn: 0.4 + r() * 0.9, lagOut: 1.2 + r() * 1.8, turnAfterSilence: r() < 0.5 ? 0.6 + r() : 0 } };
}

// ── 엔진만 ───────────────────────────────────────────────────────

class Conn implements LiveConnection {
  sent: { at: number; quiet: boolean }[] = [];
  ends: number[] = [];
  closed = false;
  constructor(readonly target: string, readonly h: LiveHandlers) {}
  sendAudio(pcm: Float32Array): void {
    this.sent.push({ at: Date.now(), quiet: pcm.every((v) => v === 0) });
  }
  endAudio(): void {
    this.ends.push(Date.now());
  }
  close(): void {
    this.closed = true;
  }
}

function setup(overrides: Partial<Settings> = {}, deps: { canAsk?: () => boolean } = {}) {
  const settings: Settings = { ...DEFAULT_SETTINGS, liveMode: true, studentLanguages: ['ru'], ...overrides };
  const conns: Conn[] = [];
  const latest = new Map<string, Caption>();
  const fallbacks: { channel: Channel; samples: number; slot?: CaptionSlot; meta?: SegmentMeta }[] = [];
  const statuses: string[] = [];
  const log: string[] = [];
  let seq = 0;
  const engine = new LiveEngine({
    getSettings: () => settings,
    connect: async (_m, target, h) => {
      const c = new Conn(target, h);
      conns.push(c);
      return c;
    },
    onCaption: (c) => (c.removed ? latest.delete(c.id) : latest.set(c.id, c)),
    onStatus: (m) => statuses.push(m.text),
    onLiveStatus: () => undefined,
    fallback: (channel, pcm, slot, meta) => fallbacks.push({ channel, samples: pcm.length, slot, meta }),
    nextSeq: () => seq++,
    noteLatency: () => undefined,
    log: (line) => log.push(line),
    ...deps,
  });
  const conn = (target = 'ru') => conns.filter((c) => c.target === target).at(-1)!;
  const captions = () => [...latest.values()].sort((a, b) => a.seq - b.seq);
  /** 실제 속도로 말한다 (0.1초씩) */
  const speak = async (id: number, sec: number, channel: Channel = 'teacher') => {
    for (let i = 0; i < Math.round(sec * 10); i++) {
      engine.audio(channel, id, new Float32Array(1600).fill(0.1));
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  const stop = (id: number, sec: number, meta: SegmentMeta & { kept?: boolean } = {}, channel: Channel = 'teacher') => {
    const { kept = true, ...rest } = meta;
    if (kept) engine.segment(channel, id, new Float32Array(16000 * sec).fill(0.1), { speechSec: sec, ...rest });
    engine.end(channel, id, kept);
  };
  const start = async (channel: Channel = 'teacher') => {
    engine.start([channel]);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { engine, settings, conns, conn, captions, fallbacks, statuses, log, speak, stop, start };
}

describe('LiveEngine: 말이 끝난 뒤', () => {
  it('조용한 소리를 실제 속도로 이어 보내고, 자막이 확정되면 끝을 알린다. 다시 말하면 멈춘다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 1);
    t.stop(1, 1);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(1_000);
    const quiet = t.conn().sent.filter((x) => x.quiet);
    expect(quiet.length * 0.096).toBeGreaterThan(0.95);
    expect(quiet.length * 0.096).toBeLessThan(1.2);
    await t.speak(2, 1); // 이어 말함: 조용한 소리와 말소리를 섞지 않는다
    expect(t.conn().sent.filter((x) => x.quiet)).toHaveLength(quiet.length);
    t.conn().h.onInput('교과서를 펴세요.', 'ko', false);
    t.conn().h.onOutput('Откройте учебник.', false);
    t.stop(2, 1);
    expect(t.conn().ends).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.captions()).toMatchObject([{ final: true, transcript: '교과서를 펴세요.' }]);
    expect(t.conn().ends).toHaveLength(1);
    expect(t.conn().ends[0] - from).toBeGreaterThan(1_500);
  });

  it('답이 끝내 오지 않아도 조용한 소리는 8초까지만 보낸다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 1);
    t.engine.end('teacher', 1);
    await vi.advanceTimersByTimeAsync(20_000);
    const quiet = t.conn().sent.filter((x) => x.quiet).length * 0.096;
    expect(quiet).toBeLessThan(8.3);
    expect(t.conn().ends).toHaveLength(1);
  });

  it('오래 조용하면 끊기지 않게 가끔 보내고, 그래도 끊기면 알림 없이 다시 연다', async () => {
    const t = setup();
    await t.start();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(t.conn().sent.filter((x) => x.quiet)).toHaveLength(2);
    // 서버가 유휴로 끊음 (컴퓨터가 잠들었다 깬 경우 등)
    vi.setSystemTime(Date.now() + 130_000);
    t.conn().h.onClose(new ProviderError('bad_request', 'idle'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.conns).toHaveLength(2);
    expect(t.engine.handles('teacher')).toBe(true);
    expect(t.statuses).toHaveLength(0);
  });

  it('수업을 끝내면 더 보내지 않는다', async () => {
    const t = setup();
    await t.start();
    t.engine.stop();
    await vi.advanceTimersByTimeAsync(6_000);
    const n = t.conn().sent.length;
    expect(t.conn().closed).toBe(true);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(t.conn().sent).toHaveLength(n);
  });
});

describe('LiveEngine: 자막 잇기와 나누기', () => {
  it('늦게 온 끝말은 다음 말이 시작된 뒤라도 앞 자막에 붙고, 남은 글자만 다음 자막으로 간다', async () => {
    for (const canAsk of [false, true]) {
      const t = setup({}, { canAsk: () => canAsk });
      await t.start();
      await t.speak(1, 2);
      t.conn().h.onInput('내용을 아직 확인하지', 'ko', false);
      t.conn().h.onOutput('Я ещё не', false);
      t.stop(1, 2);
      await vi.advanceTimersByTimeAsync(3_050); // 이어 말했다고 보기에는 긴 쉼
      await t.speak(2, 1.2);
      t.conn().h.onInput(' 않았어요. 다음', 'ko', false);
      t.conn().h.onOutput(' проверил. Теперь', false);
      await t.speak(2, 0.6);
      t.conn().h.onInput(' 쪽을 보세요.', 'ko', false);
      t.conn().h.onOutput(' следующая страница.', false);
      t.stop(2, 1.8);
      await vi.advanceTimersByTimeAsync(5_000);
      // 다시 받는 중이면, 새 답을 받지 못할 때 쓸 글에 끝말을 넣어 둔다
      const first = canAsk ? t.fallbacks[0].slot!.shown! : t.captions()[0];
      expect([first, t.captions()[1]].map((c) => [c.transcript, c.translations.ru])).toEqual([
        ['내용을 아직 확인하지 않았어요.', 'Я ещё не проверил.'],
        ['다음 쪽을 보세요.', 'Теперь следующая страница.'],
      ]);
    }
  });

  it('이어 붙인 뒷부분이 떠드는 소리로 버려지면 그 글자만 떼어 낸다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 2);
    t.stop(1, 2);
    await vi.advanceTimersByTimeAsync(300);
    t.engine.audio('teacher', 2, new Float32Array(1600).fill(0.1));
    t.conn().h.onInput('교과서를 펴세요.', 'ko', false);
    t.conn().h.onOutput('Откройте учебник.', false);
    await t.speak(2, 2);
    t.conn().h.onInput(' 야 이거 봐', 'ko', false);
    t.conn().h.onOutput(' Эй, смотри', false);
    t.stop(2, 2, { kept: false });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.captions()).toMatchObject([{ final: true, transcript: '교과서를 펴세요.', translations: { ru: 'Откройте учебник.' } }]);
    expect(t.fallbacks).toHaveLength(0);
  });

  it('이어 붙인 뒷부분이 멀리서 들린 말 같으면 그 부분만 기존 방식으로 확인한다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 2);
    t.stop(1, 2);
    await vi.advanceTimersByTimeAsync(300);
    t.engine.audio('teacher', 2, new Float32Array(1600).fill(0.1));
    t.conn().h.onInput('교과서를 펴세요.', 'ko', false);
    t.conn().h.onOutput('Откройте учебник.', false);
    await t.speak(2, 2);
    t.conn().h.onInput(' 야 이거 봐', 'ko', false);
    t.stop(2, 2, { doubtful: true });
    expect(t.fallbacks).toMatchObject([{ samples: 32000, meta: { doubtful: true } }]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.captions()).toMatchObject([{ final: true, transcript: '교과서를 펴세요.' }]);
    expect(t.fallbacks[0].slot?.id).not.toBe(t.captions()[0].id);
  });

  it('함께 쓰는 마이크: 바로 이어서 학생이 대답해도 교사 자막과 섞지 않는다', async () => {
    const t = setup({ inputMode: 'single' } as Partial<Settings>);
    await t.start('auto');
    await t.speak(1, 1.5, 'auto');
    t.stop(1, 1.5, {}, 'auto');
    await vi.advanceTimersByTimeAsync(300);
    await t.speak(2, 0.3, 'auto'); // 쉼이 짧아 같은 자막에 이어졌다
    t.conn('ru').h.onInput('이해했어요?', 'ko', false);
    t.conn('ko').h.onInput('이해했어요?', 'ko', false);
    t.conn('ru').h.onOutput('Понятно?', false);
    await t.speak(2, 1.2, 'auto');
    t.conn('ru').h.onInput(' Да, я понял.', 'ru', false);
    t.conn('ko').h.onInput(' Да, я понял.', 'ru', false);
    t.conn('ko').h.onOutput('네, 이해했어요.', false);
    t.stop(2, 1.5, {}, 'auto');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.captions()).toMatchObject([
      { speaker: 'teacher', transcript: '이해했어요?', translations: { ru: 'Понятно?' } },
      { speaker: 'student', transcript: 'Да, я понял.', translations: { ko: '네, 이해했어요.' } },
    ]);
  });

  it('문장 가운데서 쉬었다가 작게 이어 말한 뒷부분은 앞부분과 합쳐 같은 자막에 다시 받는다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 2);
    t.conn().h.onInput('내용을 아직 확인하지', 'ko', false);
    t.conn().h.onOutput('Я ещё не', false);
    t.stop(1, 2);
    await vi.advanceTimersByTimeAsync(2_000);
    t.engine.segment('teacher', 2, new Float32Array(16000), { speechSec: 0.8, endedAgoMs: 300 });
    expect(t.fallbacks).toHaveLength(1);
    expect(t.fallbacks[0]).toMatchObject({ samples: 48000, slot: { shown: { transcript: '내용을 아직 확인하지', translations: { ru: 'Я ещё не' } } } });
    expect(t.captions()).toMatchObject([{ id: t.fallbacks[0].slot!.id, final: false, transcript: '내용을 아직 확인하지' }]);
  });

  it('문장 끝이 오지 않으면 받은 데까지 보여 준 채로 다시 받고, 무료 한도를 다 썼으면 받은 데까지로 확정한다', async () => {
    for (const canAsk of [true, false]) {
      const t = setup({}, { canAsk: () => canAsk });
      await t.start();
      await t.speak(1, 2);
      t.conn().h.onInput('내용을 아직 확인하지', 'ko', false);
      t.conn().h.onOutput('Я ещё не', false);
      t.stop(1, 2);
      await vi.advanceTimersByTimeAsync(2_800);
      expect(t.fallbacks).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(400);
      expect(t.fallbacks).toHaveLength(canAsk ? 1 : 0);
      expect(t.captions()).toMatchObject([{ final: !canAsk, transcript: '내용을 아직 확인하지', translations: { ru: 'Я ещё не' } }]);
    }
  });

  it('기록에는 말한 내용이 들어가지 않는다', async () => {
    const t = setup();
    await t.start();
    await t.speak(1, 2);
    t.conn().h.onInput('비밀 이야기예요.', 'ko', false);
    t.conn().h.onOutput('Это секрет.', false);
    t.stop(1, 2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.log.join('\n')).toContain('확정');
    expect(t.log.join('\n')).not.toMatch(/비밀|секрет/);
  });
});
