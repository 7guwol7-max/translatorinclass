// 모의 수업: 실제 Segmenter(쉼에서 말 나누기)와 LiveEngine 을 가짜 Live 서버에 이어, 자막이 언제 어떻게 나오는지 본다.
// 가짜 서버는 실제 수업에서 본 모습을 따른다: 소리가 들어오는 만큼만 답이 나아가서, 소리가 끊기면 마지막 낱말들을 쥐고 있다가
// 소리가 다시 들어올 때(다음 말) 내놓는다.
import { vi } from 'vitest';
import { FAST_PARAMS, Segmenter, type SegmenterParams } from '../../src/renderer/audio/segmenter';
import { LiveEngine } from '../../src/main/live';
import type { LiveConnection, LiveHandlers } from '../../src/main/providers/gemini-live';
import type { CaptionSlot, SegmentMeta } from '../../src/main/pipeline';
import { DEFAULT_SETTINGS, type Caption, type Channel, type Settings } from '../../src/shared/types';

const FRAME = 512;
const FRAME_MS = 32;
/** 칸 번호를 첫 샘플에 아주 작게 적어, 서버가 어느 칸의 소리인지 안다 (조용한 소리로 채운 칸은 0) */
const MARK = 1e-7;

export interface Line {
  ko: string;
  /** 언어마다 번역 (낱말마다 따로 온다) */
  tr: Record<string, string>;
  /** 이 문장 앞의 쉼 (초) */
  gap?: number;
  /** 문장 가운데 쉼: { 낱말 순서: 초 } — 그 낱말 뒤에서 쉰다 */
  rest?: Record<number, number>;
  /** 말이 아닌 소리 (화면이 버릴 만큼 짧음) */
  noise?: boolean;
  /** 목소리 크기 (dB, 보통 -20) */
  db?: number;
}

export interface ServerModel {
  /** 받아쓰기·번역이 소리보다 늦는 만큼 (서버에 들어온 소리 시간 기준, 초) */
  lagIn: number;
  lagOut: number;
  /** audioStreamEnd 를 받으면 쥐고 있던 것을 바로 내놓는지 (실제로는 아니었다) */
  flushOnEnd?: boolean;
  /** 조용한 소리로는 나아가지 않고 말소리가 와야만 나아가는지 (가장 나쁜 경우) */
  needsSpeech?: boolean;
  /** 이만큼(초) 조용한 소리가 들어오면 차례를 마쳤다고 알리는지 (0 이면 알리지 않음) */
  turnAfterSilence?: number;
  /** 소리가 끊겨도 시간만 지나면 나아가는지 */
  wallClock?: boolean;
}

export const HOLDING: ServerModel = { lagIn: 0.7, lagOut: 1.6 };

interface Event {
  /** 이 칸의 소리를 들은 뒤 */
  frame: number;
  lag: number;
  kind: 'in' | 'out';
  text: string;
  lang: string;
}

class FakeLive implements LiveConnection {
  /** 서버가 들은 칸 수 */
  clock = 0;
  silence = 0;
  sentSilence = 0;
  ends = 0;
  closed = false;
  private due: { at: number; e: Event }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private heard = new Set<Event>();
  private turned = true;

  constructor(readonly target: string, private readonly h: LiveHandlers, private readonly events: Event[], private readonly model: ServerModel) {
    if (model.wallClock) {
      this.timer = setInterval(() => {
        this.clock++;
        this.flush();
      }, FRAME_MS);
    }
  }

  sendAudio(pcm: Float32Array): void {
    for (let i = 0; i + FRAME <= pcm.length + FRAME - 1; i += FRAME) {
      const frame = Math.round(pcm[i] / MARK);
      const quiet = frame === 0;
      if (quiet) this.sentSilence += Math.min(FRAME, pcm.length - i) / 16000;
      this.silence = quiet ? this.silence + 1 : 0;
      if (!quiet) this.turned = false;
      if (!this.model.wallClock && !(quiet && this.model.needsSpeech)) this.clock++;
      for (const e of this.events) {
        if (quiet || e.frame !== frame || this.heard.has(e)) continue; // 보내지 않은 소리는 듣지 못한다
        this.heard.add(e);
        this.due.push({ at: this.clock + Math.round((e.lag * 1000) / FRAME_MS), e });
      }
      this.flush();
      if (this.model.turnAfterSilence && !this.turned && this.due.length === 0 && this.silence * FRAME_MS >= this.model.turnAfterSilence * 1000) {
        this.turned = true;
        this.h.onTurnEnd();
      }
    }
  }

  endAudio(): void {
    this.ends++;
    if (this.model.flushOnEnd) this.flush(true);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }

  private flush(all = false): void {
    const ready = this.due.filter((d) => all || d.at <= this.clock);
    this.due = this.due.filter((d) => !ready.includes(d));
    for (const { e } of ready) {
      if (e.kind === 'in') this.h.onInput(e.text, 'ko', false);
      else if (e.lang === this.target) this.h.onOutput(e.text, false);
    }
  }
}

export interface ClassResult {
  /** 화면에 남은 자막 (말한 순서) */
  captions: Caption[];
  /** 자막 자리마다 지금까지 온 것 모두 */
  history: { at: number; caption: Caption }[];
  fallbacks: { samples: number; slot?: CaptionSlot; meta?: SegmentMeta }[];
  conns: FakeLive[];
  /** 문장마다: 말이 끝난 시각 */
  spokenAt: number[];
  /** 문장마다 마지막 낱말이 화면에 나올 때까지 (초). 나오지 않으면 Infinity */
  tailDelay: number[];
  /** 번역의 마지막 낱말 */
  tailDelayTr: Record<string, number[]>;
  log: string[];
}

/** 자막 하나에 이 문장이 통째로 들어 있는지 */
export function whole(captions: Caption[], line: Line, lang?: string): boolean {
  const text = lang ? line.tr[lang] : line.ko;
  return captions.some((c) => (lang ? c.translations[lang] ?? '' : c.transcript).includes(text));
}

export async function runClass(lines: Line[], opts: { model?: ServerModel; langs?: string[]; params?: SegmenterParams; tailSec?: number; settings?: Partial<Settings>; answer?: (slot: CaptionSlot) => Partial<Caption> | null } = {}): Promise<ClassResult> {
  const model = opts.model ?? HOLDING;
  const langs = opts.langs ?? ['ru'];
  // 소리와 낱말 시각을 만든다: 한 음절 0.17초
  const frames: { db: number; p: number }[] = [];
  const events: Event[] = [];
  const spokenFrame: number[] = [];
  const quiet = (sec: number) => {
    for (let i = 0; i < Math.round((sec * 1000) / FRAME_MS); i++) frames.push({ db: -65, p: 0.02 });
  };
  quiet(1);
  for (const line of lines) {
    quiet(line.gap ?? 0.6);
    const words = line.ko.split(' ');
    const ends: number[] = [];
    words.forEach((w, i) => {
      const n = line.noise ? 6 : Math.max(5, Math.round(([...w.replace(/[^\p{L}\p{N}]/gu, '')].length * 170) / FRAME_MS));
      for (let k = 0; k < n; k++) frames.push({ db: (line.db ?? -20) + 8 * Math.cos((2 * Math.PI * k) / 8), p: 0.95 });
      ends.push(frames.length);
      if (line.rest?.[i]) quiet(line.rest[i]);
    });
    spokenFrame.push(ends[ends.length - 1]);
    if (line.noise) continue;
    words.forEach((w, i) => events.push({ frame: ends[i], lag: model.lagIn, kind: 'in', text: `${i === 0 && events.length === 0 ? '' : ' '}${w}`, lang: '' }));
    for (const lang of langs) {
      const tr = (line.tr[lang] ?? '').split(' ').filter(Boolean);
      tr.forEach((w, j) => events.push({ frame: ends[Math.min(words.length - 1, Math.ceil(((j + 1) / tr.length) * words.length) - 1)], lag: model.lagOut, kind: 'out', text: ` ${w}`, lang }));
    }
  }
  quiet(opts.tailSec ?? 10);

  const settings: Settings = { ...DEFAULT_SETTINGS, liveMode: true, studentLanguages: langs, ...opts.settings };
  const history: ClassResult['history'] = [];
  const latest = new Map<string, Caption>();
  const fallbacks: ClassResult['fallbacks'] = [];
  const conns: FakeLive[] = [];
  const log: string[] = [];
  let t0 = Date.now();
  let seq = 0;
  const onCaption = (caption: Caption) => {
    history.push({ at: Date.now(), caption });
    if (caption.removed) latest.delete(caption.id);
    else latest.set(caption.id, caption);
  };
  const engine = new LiveEngine({
    getSettings: () => settings,
    connect: async (_m, target, h) => {
      const c = new FakeLive(target, h, events, model);
      conns.push(c);
      return c;
    },
    onCaption,
    onStatus: () => undefined,
    onLiveStatus: () => undefined,
    fallback: (_c, pcm, slot, meta) => {
      fallbacks.push({ samples: pcm.length, slot, meta });
      const a = slot && opts.answer?.(slot);
      if (slot && a) setTimeout(() => onCaption({ ...slot, speaker: 'teacher', lang: 'ko', transcript: '', translations: {}, latencyMs: 0, final: true, ...a }), 1_200);
    },
    nextSeq: () => seq++,
    noteLatency: () => undefined,
    log: (line) => log.push(`${((Date.now() - t0) / 1000).toFixed(2)} ${line}`),
  });
  let at = 0;
  const seg = new Segmenter({
    params: opts.params ?? FAST_PARAMS,
    detector: { process: () => frames[at]?.p ?? 0, reset: () => undefined },
    voiceDb: -14,
    onSegment: (pcm, info) => engine.segment('teacher' as Channel, info.utterance, pcm, info),
    stream: {
      audio: (id, pcm) => engine.audio('teacher', id, pcm),
      end: (id, kept) => engine.end('teacher', id, kept),
    },
  });
  engine.start(['teacher']);
  await vi.advanceTimersByTimeAsync(0);
  t0 = Date.now();
  for (at = 0; at < frames.length; at++) {
    const f = new Float32Array(FRAME);
    const amp = Math.SQRT2 * 10 ** (frames[at].db / 20);
    for (let j = 1; j < FRAME; j++) f[j] = amp * Math.sin((2 * Math.PI * 220 * (at * FRAME + j)) / 16000);
    f[0] = (at + 1) * MARK;
    await vi.advanceTimersByTimeAsync(FRAME_MS);
    seg.push(f);
  }
  engine.stop();
  await vi.advanceTimersByTimeAsync(6_000);

  const spokenAt = spokenFrame.map((n) => t0 + n * FRAME_MS);
  const real = lines.map((l, i) => ({ l, i })).filter(({ l }) => !l.noise);
  /** 이 문장의 끝까지가 한 자막에 처음 나온 시각 */
  const tail = (get: (c: Caption) => string, text: string, i: number) => {
    const hit = history.find((h) => h.at >= spokenAt[i] - 3_000 && get(h.caption).includes(text));
    return hit ? Math.max(0, (hit.at - spokenAt[i]) / 1000) : Infinity;
  };
  return {
    captions: [...latest.values()].sort((a, b) => a.seq - b.seq),
    history,
    fallbacks,
    conns,
    spokenAt,
    log,
    tailDelay: real.map(({ l, i }) => tail((c) => c.transcript, l.ko, i)),
    tailDelayTr: Object.fromEntries(langs.map((lang) => [lang, real.map(({ l, i }) => tail((c) => c.translations[lang] ?? '', l.tr[lang], i))])),
  };
}

/** 사용자가 보내 준 화면(04:24~04:25)의 말 */
export const SCREENSHOT: Line[] = [
  { ko: '이렇게도 해 보자.', tr: { ru: 'Давайте попробуем и так.' } },
  { ko: '팔 굽혀 펴기도 하고 윗몸 일으키기도 해 보자.', tr: { ru: 'Отжимания и упражнения на пресс.' }, gap: 5 },
  { ko: '좀 느리게 나오는 거 같지?', tr: { ru: 'Кажется, немного медленнее?' }, gap: 5, rest: { 0: 0.6 } },
  { ko: '학생 보호자 동의한 내용을 아직 확인하지 않았어요.', tr: { ru: 'Я ещё не проверил согласие родителей.' }, gap: 0.7 },
  { ko: '다음 시간에 같이 확인해 봅시다.', tr: { ru: 'Проверим вместе на следующем уроке.' }, gap: 6 },
];

/** 쉼이 짧게 이어지는 설명 */
export const LECTURE: Line[] = [
  { ko: '오늘은 식물이 어떻게 양분을 만드는지 배워 볼 거예요.', tr: { ru: 'Сегодня мы узнаем, как растения создают питательные вещества.' }, rest: { 3: 0.45 } },
  { ko: '식물은 햇빛을 받아서 스스로 양분을 만듭니다.', tr: { ru: 'Растения сами создают питание с помощью солнечного света.' }, gap: 0.5 },
  { ko: '이 과정을 광합성이라고 해요.', tr: { ru: 'Этот процесс называется фотосинтезом.' }, gap: 0.45, rest: { 1: 0.4 } },
  { ko: '교과서 오십이 쪽을 펴고 그림을 같이 볼까요?', tr: { ru: 'Откройте страницу пятьдесят два и посмотрим рисунок вместе.' }, gap: 0.8 },
  { ko: '잎에 있는 초록색 알갱이가 보이죠?', tr: { ru: 'Видите зелёные зёрнышки в листе?' }, gap: 0.6 },
  { ko: '여기에서 햇빛을 모아 양분으로 바꿉니다.', tr: { ru: 'Здесь солнечный свет собирается и превращается в питание.' }, gap: 0.5 },
];
