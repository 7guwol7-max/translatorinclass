// Live 모드: 말하는 동안 소리를 Gemini Live(실시간 번역 모델)로 흘려 보내 자막을 바로 만든다.
// - 목표 언어마다 세션 하나 (교사 말 → 학생 언어들, 학생 말 → 한국어)
// - 서버는 소리가 들어오는 만큼만 답을 내놓는다. 말이 끝났다고 소리를 끊으면 마지막 낱말들을 쥐고 있다가 다음 말이 시작될 때
//   내놓아, 문장 끝이 다음 자막 앞에 붙었다. 그래서 말이 끝난 뒤에도 답이 다 올 때까지 조용한 소리를 이어 보낸다
// - 자막 한 줄은 '쉼'이 아니라 '문장'으로 나눈다. 화면은 0.3초만 쉬어도 말을 끊어 알려 오므로, 문장이 안 끝났으면 다음 말을 같은
//   자막에 잇고, 쉬지 않고 여러 문장을 말하면 받아쓰기와 번역이 함께 끝난 문장에서 자막을 나눈다
// - 같은 말의 구간 녹음도 받아 두었다가, Live 가 답하지 않거나 문장이 끝까지 오지 않으면 기존 방식(구간 → 요청)이 같은 자리에 쓴다
// - 연결이 안 되거나 여러 번 연달아 답이 없으면 이번 수업은 기존 방식으로 바꾼다
// - 서버가 세션 길이·문맥 크기를 제한하므로, 오래됐거나 곧 끊는다고 알려 오면 말이 없을 때 새로 연다

import type { Caption, Channel, LiveStatus, Settings, Speaker, StatusMessage } from '../shared/types';
import { appendText, endsWithStop, freshText, guessLanguage, letterCount, liveTargets, looksFinished, sentenceEnds } from '../shared/live';
import { mostlyHangul, speakerFor } from '../shared/prompts';
import { concatWithGap, durationSec } from '../shared/wav';
import type { LiveConnection, LiveHandlers } from './providers/gemini-live';
import { ProviderError } from './providers/errors';
import type { CaptionSlot, SegmentMeta } from './pipeline';

/** 받는 중 자막을 다시 그리는 최소 간격 */
const PARTIAL_INTERVAL_MS = 120;
/** 말이 끝난 뒤 이만큼 새 글자가 없으면 그 자막을 확정한다 */
const SETTLE_MS = 1_200;
/** 말이 끝나고 이 안에 글자가 하나도 없으면 그 말은 기존 방식으로 넘긴다 */
const NO_TEXT_MS = 4_000;
/** 문장이 덜 온 채 글자가 멈추면 이만큼 더 기다린다: 그사이 말을 이으면 같은 자막에 잇고, 끝내 안 오면 기존 방식으로 다시 받는다 */
const UNFINISHED_MS = 3_000;
/** 한 말에 글자가 오다가 이만큼 멈춘 뒤 온 글자는 다음 말 것으로 본다 */
const QUIET_MS = 1_500;
/** 한 글자도 없이 말이 끝나고 이만큼 지났으면, 그 뒤 글자는 다음 말 것으로 본다 (자기 언어라 번역이 없는 세션 등) */
const SILENT_ADVANCE_MS = 3_000;
/**
 * 새 말의 소리(말 시작 앞 0.3초 포함)를 이만큼도 안 들려줬는데 온 글자는 새 말 것일 수 없다: 앞 말의 끝이다.
 * 앞 문장이 덜 왔으면 받아쓰기는 LATE_IN_SEC, 번역은 LATE_OUT_SEC 까지 문장 끝이 올 때까지 앞 말에 붙인다.
 */
const EARLY_SEC = 0.9;
/** 화면이 버린 소리가 이보다 짧으면(앞뒤 조용한 소리 포함) 한두 음절이다: 떠드는 소리가 아니라 '좀', '자' 같은 첫 낱말일 때가 많다 */
const SHORT_SEC = 1.25;
const LATE_IN_SEC = 2;
const LATE_OUT_SEC = 3;
/** 쉬었다가 이 안에 다시 말하면, 앞 자막이 다 끝나지 않은 한 같은 자막에 잇는다. 함께 쓰는 마이크는 다른 사람이 말할 수 있어 짧게 */
const JOIN_MS = 3_000;
const JOIN_AUTO_MS = 600;
/** 자막이 다 왔는지는 말이 끝나고 이만큼은 지나야 믿는다 (받아쓰기가 그만큼 늦게 온다) */
const CAUGHT_UP_MS = 1_000;
/** 말을 이어 가는 중에 자막을 나누는 길이 (글자 수): 이만큼 찼고 문장과 번역이 함께 끝난 곳에서 */
const CUT_LETTERS = 20;
/** 번역이 원문의 짝인지 확실하지 않아도 이만큼 길어지면 길이가 가장 잘 맞는 문장 끝에서 나눈다. 그래도 길면 다음 쉼에서 새 자막으로 */
const FORCE_CUT_LETTERS = 80;
const MAX_LETTERS = 110;
/**
 * 원문 문장 끝과 번역 문장 끝의 짝: 번역이 한 문장을 둘로 나누거나 두 문장을 하나로 합치기도 해서 수만 세면 어긋난다.
 * 번역 끝은 원문 끝보다 먼저 올 수 없고(PAIR_EARLY_MS 까지는 봐준다), 길이가 이 수업의 번역/원문 비율에 가까워야 짝으로 본다.
 */
const PAIR_EARLY_MS = 150;
const PAIR_SAME = [0.65, 1.5] as const;
const PAIR_OTHER = [0.75, 1.35] as const;
const RATIO_MIN_LETTERS = 8;
/** 말이 끝난 뒤 이어 보내는 조용한 소리: 한 번에 0.096초(화면이 보내는 크기와 같음), 적어도 TAIL_MIN_MS, 답이 다 올 때까지 */
const TAIL_CHUNK = 1_536;
const TAIL_CHUNK_MS = 96;
const TAIL_MIN_MS = 1_500;
const TAIL_MAX_MS = 8_000;
/** 서버는 2분 넘게 소리가 없는 세션을 끊는다: 그 전에 조용한 소리를 한 번씩 보낸다 */
const KEEP_ALIVE_MS = 45_000;
/** 이만큼 조용하다가 끊겼으면 오류로 세지 않고 다시 연다 */
const IDLE_CLOSE_MS = 60_000;
/** 이만큼 길게 말했는데 답이 없으면 '놓침'으로 센다 (기침·잡음은 세지 않음) */
const MISS_MIN_SEC = 1.5;
const MAX_MISSES = 3;
/** 연결 실패가 이만큼 이어지면 이번 수업은 기존 방식으로 */
const MAX_CONNECT_FAILURES = 2;
const RECONNECT_DELAY_MS = 1_000;
const ROTATE_AGE_MS = 8 * 60_000;
const ROTATE_TOKENS = 10_000;
/** 연결되는 동안 모아 둘 최대 소리 */
const MAX_PENDING_SEC = 20;
/** 수업을 끝낸 뒤 남은 자막을 기다리는 시간 */
const STOP_GRACE_MS = 5_000;
const KEEP_UTTERANCES = 30;

export interface LiveEngineDeps {
  getSettings(): Settings;
  /** 세션을 연다. 실패하면 ProviderError 로 reject */
  connect(model: string, target: string, handlers: LiveHandlers): Promise<LiveConnection>;
  onCaption(caption: Caption): void;
  onStatus(message: StatusMessage): void;
  onLiveStatus(status: LiveStatus): void;
  /** 기존 방식으로 처리 (slot 이 있으면 같은 자막 자리에 쓴다). meta: 화면이 보낸 구간 정보 ('확실하지 않음'이면 모델이 또렷한 말인지 확인) */
  fallback(channel: Channel, pcm: Float32Array, slot?: CaptionSlot, meta?: SegmentMeta): void;
  /** 자막 순서 번호 (기존 방식과 같은 순서를 쓴다) */
  nextSeq(): number;
  /** 말이 끝난 뒤 자막이 다 나오기까지 걸린 시간 (화면의 '자막 지연') */
  noteLatency(ms: number): void;
  /** 기존 방식으로 지금 요청을 보낼 수 있는지 (무료 한도를 다 썼으면 받은 데까지만 쓴다) */
  canAsk?(): boolean;
  /** 문제 보고용 기록. 말한 내용은 넣지 않는다 (길이와 시각만) */
  log?(line: string): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Track {
  /** 지금 글자를 받는 자막 (Utterance.key) */
  cur: number | null;
  lastAt: number;
  /** 서버가 끝났다고 알린 자막 */
  done: Set<number>;
  /** 이번 차례에 지금까지 온 글 (서버가 전체를 다시 보내는지 본다) */
  seen: string;
  /** 앞 글자 뒤에 차례가 끝났다: 다음 글자는 띄어 붙인다 */
  gap: boolean;
}

interface Session {
  target: string;
  conn: LiveConnection | null;
  state: 'connecting' | 'ready' | 'closed';
  /** 연결할 때마다 올린다 (예전 연결에서 늦게 온 메시지 무시) */
  gen: number;
  openedAt: number;
  tokens: number;
  rotate: boolean;
  failures: number;
  /** 연결되는 동안 모은 소리 */
  pending: { part: number; pcm: Float32Array }[];
  pendingSec: number;
  input: Track;
  output: Track;
  retryTimer: unknown;
  /** 말이 끝난 뒤 조용한 소리를 보내는 중 (또는 끊기지 않게 가끔 보내는 중) */
  tailTimer: unknown;
  tailFrom: number;
  tailSent: number;
  /** 마지막으로 소리를 보낸 때 */
  sentAt: number;
}

/** 화면이 쉼에서 끊어 알려 온 말 한 토막. 자막 하나에 여러 토막이 들어간다 */
interface Part {
  id: number;
  startedAt: number;
  endedAt: number | null;
  /** 서버에 들려준 소리 길이 */
  heardSec: number;
  /** 이 토막의 글자가 올 수 있게 된 때(EARLY_SEC)의 글 길이. 화면이 이 토막을 버리면 그 뒤에 온 글자를 떼어 낸다 */
  mark: Lengths | null;
}

interface Lengths {
  in: number;
  out: Record<string, number>;
}

interface Segment {
  part: number;
  pcm: Float32Array;
  speechSec: number;
  /** 교사 목소리보다 한참 작게 들림 (멀리서 들린 말일 수 있음) */
  doubtful: boolean;
}

interface Stop {
  pos: number;
  at: number;
}

/** 자막 한 줄 */
interface Utterance {
  key: number;
  slot: CaptionSlot;
  parts: Part[];
  /** 이 자막에 이어 쓴, 화면이 버린 짧은 소리를 서버에 들려준 길이 */
  carriedSec: number;
  /** 마지막 토막이 끝난 때 (말하는 중이면 null) */
  endedAt: number | null;
  transcript: string;
  /** 받아쓰기를 가져오는 세션 (처음 보낸 세션 하나만 쓴다) */
  transcriptFrom: string | null;
  lang: string;
  outputs: Record<string, string>;
  inAt: number;
  outAt: Record<string, number>;
  /** 받아쓰기를 보낸 세션들 */
  inBy: Set<string>;
  inDone: boolean;
  outDone: Set<string>;
  segments: Segment[];
  /** 받아쓰기에서 문장이 끝난 자리, 그 글자가 온 시각, 그때까지 받은 구간 수 */
  stops: (Stop & { segments: number })[];
  /** 번역마다 문장이 끝난 자리 */
  outStops: Record<string, Stop[]>;
  /** 이 말을 받던 연결이 도중에 끊겼다: 온 글자가 반쪽일 수 있어 녹음으로 다시 받는다 */
  broken: boolean;
  /** dropped: 화면이 잡음·떠드는 소리로 보고 버린 말 (자막을 내지 않는다) */
  state: 'open' | 'final' | 'fallback' | 'dropped';
  shownAt: number;
  showTimer: unknown;
  checkTimer: unknown;
}

interface ChannelState {
  channel: Channel;
  sessions: Map<string, Session>;
  utterances: Utterance[];
  /** 포기한 이유 (null 이면 Live 로 처리 중) */
  failed: string | null;
  misses: number;
}

interface View {
  speaker: Speaker;
  lang: string;
  translations: Record<string, string>;
  /** 번역이 있어야 하는 언어 */
  needed: string[];
}

function newTrack(): Track {
  return { cur: null, lastAt: 0, done: new Set(), seen: '', gap: false };
}

export class LiveEngine {
  private channels = new Map<Channel, ChannelState>();
  private running = false;
  private stopTimer: unknown = null;
  private lastStatus = '';
  private nextKey = 1;
  /** 언어마다 번역 글자 수 / 원문 글자 수 (쉼에서 끝나 짝이 확실한 자막으로 잰다) */
  private ratio = new Map<string, number>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: LiveEngineDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** 이 채널의 소리를 Live 로 처리하는지 (아니면 구간은 기존 방식으로 바로 간다) */
  handles(channel: Channel): boolean {
    return this.running && this.deps.getSettings().liveMode && !this.channels.get(channel)?.failed;
  }

  /** 수업 시작: 쓸 채널의 세션을 미리 연다 (다른 채널은 소리가 오면 연다) */
  start(channels: Channel[]): void {
    if (this.stopTimer !== null) this.clearTimer(this.stopTimer);
    this.stopTimer = null;
    this.running = true;
    for (const ch of this.channels.values()) {
      ch.failed = null; // 새 수업에서는 다시 해 본다
      ch.misses = 0;
    }
    if (this.deps.getSettings().liveMode) for (const c of channels) this.sync(this.channel(c));
    this.publish();
  }

  /**
   * 수업 끝: 남은 자막을 조금 기다렸다가 세션을 닫는다.
   * switched: 수업 중에 Live 만 끔 → 말하는 중이던 말은 거둔다 (곧 기존 방식이 전체를 새 자막으로 낸다)
   */
  stop(switched = false): void {
    if (!this.running) return;
    this.running = false;
    for (const ch of this.channels.values()) {
      if (switched) for (const u of ch.utterances) if (u.state === 'open' && u.endedAt === null) this.handOver(ch, u);
      for (const u of [...ch.utterances]) if (u.state === 'open' && u.endedAt === null) this.end(ch.channel, u.parts[u.parts.length - 1].id);
    }
    if (this.stopTimer !== null) this.clearTimer(this.stopTimer);
    this.stopTimer = this.setTimer(() => {
      this.stopTimer = null;
      this.closeAll();
    }, STOP_GRACE_MS);
    this.publish();
  }

  /** 말하는 동안의 소리 (약 0.1초씩) */
  audio(channel: Channel, id: number, pcm: Float32Array): void {
    if (!this.handles(channel) || pcm.length === 0) return;
    const ch = this.channel(channel);
    this.sync(ch);
    const u = this.find(ch, id) ?? this.begin(ch, id);
    const part = u.parts.find((p) => p.id === id);
    if (!part || part.endedAt !== null) return;
    part.heardSec += durationSec(pcm);
    if (part.mark === null && part.heardSec >= EARLY_SEC) part.mark = lengths(u);
    for (const s of ch.sessions.values()) this.send(ch, s, u, id, pcm);
  }

  /**
   * 쉼에서 말 한 토막이 끝남. 바로 이어 말하면 같은 자막에 잇는다.
   * kept=false: 화면이 그 말을 잡음·여럿이 떠드는 소리·너무 짧은 소리로 보고 버렸다 → 자막을 내지 않는다 (띄운 자막은 지운다).
   * 받은 구간이 모두 '확실하지 않음'(멀리서 들린 말일 수 있음)이면 Live 자막을 쓰지 않고, 기존 방식으로 같은 자리에 다시 받는다 (모델이 또렷한 말인지 확인).
   */
  end(channel: Channel, id: number, kept = true): void {
    const ch = this.channels.get(channel);
    const u = ch ? this.find(ch, id) : undefined;
    const part = u?.parts.find((p) => p.id === id);
    if (!ch || !u || !part || part.endedAt !== null) return;
    part.endedAt = this.now();
    u.endedAt = part.endedAt;
    for (const s of ch.sessions.values()) this.keepListening(ch, s);
    if (u.state !== 'open') return;
    const own = u.segments.filter((x) => x.part === id);
    const doubtful = own.length > 0 && own.every((x) => x.doubtful);
    if (u.parts.length > 1 && (!kept || doubtful)) this.dropPart(ch, u, part, doubtful);
    else if (!kept) this.discard(ch, u);
    else if (u.segments.length > 0 && u.segments.every((x) => x.doubtful)) this.recheck(ch, u);
    else this.check(ch, u);
  }

  /** 같은 말을 구간으로도 받는다: Live 가 그 말을 못 받으면 이걸로 기존 방식 처리 */
  segment(channel: Channel, id: number, pcm: Float32Array, meta: SegmentMeta = {}): void {
    const ch = this.channels.get(channel);
    const u = ch ? this.find(ch, id) : undefined;
    if (!u) {
      const last = ch?.utterances[ch.utterances.length - 1];
      if (ch && last && !meta.doubtful && this.continuesUnheard(ch, last, pcm, meta)) {
        // 문장 가운데서 쉬었다가 작게 이어 말해 흘려 보내지 않은 뒷부분: 앞부분과 합쳐 같은 자막에 다시 받는다
        last.segments.push({ part: id, pcm, speechSec: meta.speechSec ?? durationSec(pcm), doubtful: false });
        last.endedAt = this.now() - (meta.endedAgoMs ?? 0);
        this.log('흘려 보내지 않은 뒷말과 합쳐 다시 받음');
        this.refill(ch, last);
        return;
      }
      // 흘려 보내지 않은 말 (목소리를 익히기 전·멀리서 들린 말): 기존 방식으로
      this.deps.fallback(channel, pcm, undefined, meta);
      return;
    }
    if (u.state === 'open') {
      u.segments.push({ part: id, pcm, speechSec: meta.speechSec ?? durationSec(pcm), doubtful: meta.doubtful === true });
    } else if (u.state === 'fallback') {
      this.deps.fallback(channel, pcm, undefined, meta);
    }
    // final: Live 가 이미 자막을 만들었다 / dropped: 버린 말
  }

  status(): LiveStatus {
    const s = this.deps.getSettings();
    const base = { model: s.liveModel, ready: 0, wanted: 0, message: '' };
    if (!s.liveMode) return { ...base, state: 'off' };
    const chans = [...this.channels.values()];
    const failed = chans.find((c) => c.failed);
    if (failed) return { ...base, state: 'fallback', message: failed.failed ?? '' };
    if (!this.running) return { ...base, state: 'idle' };
    const sessions = chans.flatMap((c) => [...c.sessions.values()]);
    const ready = sessions.filter((x) => x.state === 'ready').length;
    const connecting = sessions.some((x) => x.state === 'connecting' || x.retryTimer !== null);
    return { ...base, state: connecting || sessions.length === 0 ? 'connecting' : 'on', ready, wanted: sessions.length };
  }

  // ── 세션 ─────────────────────────────────────────────────────

  private channel(channel: Channel): ChannelState {
    let ch = this.channels.get(channel);
    if (!ch) {
      ch = { channel, sessions: new Map(), utterances: [], failed: null, misses: 0 };
      this.channels.set(channel, ch);
    }
    return ch;
  }

  /** 학생 언어 설정에 맞춰 세션을 열고 닫는다 */
  private sync(ch: ChannelState): void {
    if (ch.failed) return;
    const targets = liveTargets(ch.channel, this.deps.getSettings().studentLanguages);
    for (const [target, s] of ch.sessions) {
      if (!targets.includes(target)) {
        this.drop(s);
        ch.sessions.delete(target);
      }
    }
    for (const target of targets) {
      if (ch.sessions.has(target)) continue;
      const s: Session = {
        target, conn: null, state: 'closed', gen: 0, openedAt: 0, tokens: 0, rotate: false, failures: 0,
        pending: [], pendingSec: 0, input: newTrack(), output: newTrack(), retryTimer: null,
        tailTimer: null, tailFrom: 0, tailSent: 0, sentAt: 0,
      };
      ch.sessions.set(target, s);
      this.connect(ch, s);
    }
  }

  private connect(ch: ChannelState, s: Session): void {
    const gen = ++s.gen;
    s.state = 'connecting';
    s.conn = null;
    s.retryTimer = null;
    this.stopTail(s);
    s.input = newTrack();
    s.output = newTrack();
    const alive = () => gen === s.gen && !ch.failed;
    const handlers: LiveHandlers = {
      onInput: (text, lang, finished) => {
        if (alive()) this.onInput(ch, s, text, lang, finished);
      },
      onOutput: (text, finished) => {
        if (alive()) this.onOutput(ch, s, text, finished);
      },
      onTurnEnd: () => {
        if (alive()) this.onTurnEnd(ch, s);
      },
      onUsage: (tokens) => {
        if (!alive()) return;
        s.tokens = tokens;
        if (tokens > ROTATE_TOKENS) s.rotate = true;
      },
      onGoAway: () => {
        if (!alive()) return;
        s.rotate = true;
        this.maybeRotate(ch);
      },
      onClose: (error) => {
        if (!alive()) return;
        s.state = 'closed';
        s.conn = null;
        this.stopTail(s);
        this.markBroken(ch, s);
        const idle = !ch.utterances.some((u) => u.state === 'open') && this.now() - Math.max(s.sentAt, s.openedAt) >= IDLE_CLOSE_MS;
        this.log(`연결 끊김 ${s.target}${idle ? ' (오래 조용함)' : ''} ${error?.message ?? ''}`);
        if (error && !idle) this.connectFailed(ch, s, error);
        else if (idle && this.running) this.connect(ch, s); // 오래 조용해서 끊긴 것: 다음 말이 바로 나가게 다시 연다
        else if (s.pending.length > 0 || this.speaking(ch)) this.connect(ch, s); // 말하는 중이면 바로 다시 연다
        this.publish();
      },
    };
    this.publish();
    this.deps.connect(this.deps.getSettings().liveModel, s.target, handlers).then(
      (conn) => {
        if (!alive()) {
          conn.close();
          return;
        }
        s.conn = conn;
        s.state = 'ready';
        s.openedAt = this.now();
        s.tokens = 0;
        s.rotate = false;
        s.failures = 0;
        const pending = s.pending;
        s.pending = [];
        s.pendingSec = 0;
        // 연결을 기다리다 기존 방식으로 넘긴 말은 보내지 않는다 (늦은 답이 다음 말에 붙는다)
        let sent = false;
        for (const p of pending) {
          const u = this.find(ch, p.part);
          if (u?.state !== 'open') continue;
          this.send(ch, s, u, p.part, p.pcm);
          sent = true;
        }
        if (!this.speaking(ch)) this.keepListening(ch, s, sent);
        this.publish();
      },
      (error: unknown) => {
        if (!alive()) return;
        s.state = 'closed';
        this.connectFailed(ch, s, error instanceof ProviderError ? error : new ProviderError('other', String(error)));
        this.publish();
      },
    );
  }

  private send(ch: ChannelState, s: Session, u: Utterance, part: number, pcm: Float32Array): void {
    if (s.state === 'ready' && s.conn) {
      // 이 세션이 처음 듣는 말부터 글자를 붙인다
      if (s.input.cur === null) s.input.cur = u.key;
      if (s.output.cur === null) s.output.cur = u.key;
      this.stopTail(s);
      s.sentAt = this.now();
      s.conn.sendAudio(pcm);
      return;
    }
    s.pendingSec += durationSec(pcm);
    // 너무 오래 연결이 안 되면 오래된 소리부터 버린다 (그 말은 기존 방식이 맡는다)
    while (s.pendingSec > MAX_PENDING_SEC && s.pending.length > 0) s.pendingSec -= durationSec(s.pending.shift()!.pcm);
    s.pending.push({ part, pcm });
    if (s.state === 'closed' && s.retryTimer === null) this.connect(ch, s);
  }

  /**
   * 말이 끝난 뒤: 마이크를 켜 둔 것처럼 조용한 소리를 이어 보내 서버가 쥐고 있는 마지막 낱말과 번역을 내놓게 한다.
   * 다시 말하면 멈추고(그 소리가 이어진다), 답이 다 와서 자막을 확정하면 끝을 알린다. 그 뒤로는 끊기지 않게 가끔만 보낸다.
   */
  private keepListening(ch: ChannelState, s: Session, tail = true): void {
    this.stopTail(s);
    s.tailFrom = this.now();
    s.tailSent = 0;
    if (tail) this.tailTick(ch, s);
    else this.keepAlive(ch, s);
  }

  private tailTick(ch: ChannelState, s: Session): void {
    s.tailTimer = null;
    if (s.state !== 'ready' || !s.conn) return;
    const elapsed = this.now() - s.tailFrom;
    if (elapsed >= TAIL_MAX_MS || (elapsed >= TAIL_MIN_MS && !ch.utterances.some((u) => u.state === 'open'))) {
      s.conn.endAudio();
      this.keepAlive(ch, s);
      return;
    }
    // 타이머가 늦어도 실제 시간만큼 보낸다
    for (; s.tailSent * TAIL_CHUNK_MS <= elapsed; s.tailSent++) s.conn.sendAudio(new Float32Array(TAIL_CHUNK));
    s.sentAt = this.now();
    s.tailTimer = this.setTimer(() => this.tailTick(ch, s), Math.max(1, s.tailSent * TAIL_CHUNK_MS - elapsed));
  }

  private keepAlive(ch: ChannelState, s: Session): void {
    s.tailTimer = this.setTimer(() => {
      s.tailTimer = null;
      if (!this.running || s.state !== 'ready' || !s.conn) return;
      s.conn.sendAudio(new Float32Array(TAIL_CHUNK));
      s.conn.endAudio();
      s.sentAt = this.now();
      this.maybeRotate(ch);
      if (s.state === 'ready') this.keepAlive(ch, s);
    }, KEEP_ALIVE_MS);
  }

  private stopTail(s: Session): void {
    if (s.tailTimer !== null) this.clearTimer(s.tailTimer);
    s.tailTimer = null;
  }

  private connectFailed(ch: ChannelState, s: Session, error: ProviderError): void {
    const retry = error.kind === 'network' || error.kind === 'server';
    if (retry && s.failures + 1 < MAX_CONNECT_FAILURES) {
      s.failures++;
      s.retryTimer = this.setTimer(() => {
        s.retryTimer = null;
        if (!ch.failed && (this.running || s.pending.length > 0)) this.connect(ch, s);
      }, RECONNECT_DELAY_MS);
      return;
    }
    this.giveUp(ch, error.message);
  }

  /** 세션을 닫고 늦게 오는 메시지는 무시한다 */
  private drop(s: Session): void {
    s.gen++;
    this.stopTail(s);
    if (s.retryTimer !== null) this.clearTimer(s.retryTimer);
    s.retryTimer = null;
    s.conn?.close();
    s.conn = null;
    s.state = 'closed';
    s.pending = [];
    s.pendingSec = 0;
  }

  private giveUp(ch: ChannelState, reason: string): void {
    if (ch.failed) return;
    ch.failed = reason;
    for (const s of ch.sessions.values()) {
      this.markBroken(ch, s);
      this.drop(s);
    }
    ch.sessions.clear();
    this.deps.onStatus({ level: 'warn', text: `Live 모드가 안 돼서 이번 수업은 지금까지 쓰던 방식으로 자막을 만듭니다 — ${reason}`, ts: this.now() });
    // 끝난 말은 지금 마무리하고, 말하는 중인 말은 끝날 때 기존 방식으로 넘긴다
    for (const u of [...ch.utterances]) if (u.state === 'open' && u.endedAt !== null) this.check(ch, u);
    this.publish();
  }

  /** 연결이 끊길 때 이 세션에서 아직 다 받지 못한 말을 표시한다 */
  private markBroken(ch: ChannelState, s: Session): void {
    for (const u of ch.utterances) {
      if (u.state === 'open' && !u.outDone.has(s.target) && this.relevant(ch, u, s.target) !== false) u.broken = true;
    }
  }

  /** 말이 없을 때, 오래됐거나 서버가 끊는다고 한 세션을 새로 연다 */
  private maybeRotate(ch: ChannelState): void {
    if (ch.failed || ch.utterances.some((u) => u.state === 'open')) return;
    const now = this.now();
    for (const s of ch.sessions.values()) {
      if (s.state !== 'ready' || !(s.rotate || now - s.openedAt > ROTATE_AGE_MS)) continue;
      s.conn?.close();
      this.connect(ch, s);
    }
  }

  private closeAll(): void {
    for (const ch of this.channels.values()) {
      for (const u of ch.utterances) {
        if (u.state !== 'open') continue;
        if (u.endedAt === null) u.endedAt = this.now();
        this.settle(ch, u);
      }
      for (const s of ch.sessions.values()) this.drop(s);
    }
    this.channels.clear();
    this.publish();
  }

  private speaking(ch: ChannelState): boolean {
    return ch.utterances.some((u) => u.parts.some((p) => p.endedAt === null));
  }

  // ── 자막 한 줄 ───────────────────────────────────────────────

  /** 이 토막이 들어 있는 자막 */
  private find(ch: ChannelState, part: number): Utterance | undefined {
    return ch.utterances.find((u) => u.parts.some((p) => p.id === part));
  }

  private byKey(ch: ChannelState, key: number | null): Utterance | undefined {
    return key === null ? undefined : ch.utterances.find((u) => u.key === key);
  }

  /** 말을 시작함: 앞 자막이 아직 끝나지 않았으면 거기에 잇고, 아니면 새 자막 */
  private begin(ch: ChannelState, id: number): Utterance {
    const now = this.now();
    const part: Part = { id, startedAt: now, endedAt: null, heardSec: 0, mark: null };
    const last = ch.utterances[ch.utterances.length - 1];
    if (last && last.state === 'dropped' && heardSince(last) < SHORT_SEC && now - last.endedAt! < (ch.channel === 'auto' ? JOIN_AUTO_MS : JOIN_MS)) {
      // '좀', '자'처럼 짧아서 화면이 버린 소리 바로 뒤에 말이 이어졌다: 첫 낱말이었으므로 그 글자를 새 자막의 처음으로 쓴다
      this.log('버린 짧은 소리에 이음');
      last.state = 'open';
      last.slot = { ...this.create(part, now).slot };
      last.carriedSec = heardSince(last);
      last.parts = [part];
      last.shownAt = 0;
      last.endedAt = null;
      return last;
    }
    if (last && this.continues(ch, last, now)) {
      this.log(`말 이음 (${((now - last.endedAt!) / 1000).toFixed(1)}초 쉼)`);
      last.parts.push(part);
      last.endedAt = null;
      // 앞 토막이 끝났다는 알림은 이제 이 자막의 끝이 아니다
      last.inDone = false;
      last.outDone.clear();
      for (const s of ch.sessions.values()) {
        s.input.done.delete(last.key);
        s.output.done.delete(last.key);
      }
      return last;
    }
    const u = this.create(part, now);
    ch.utterances.push(u);
    while (ch.utterances.length > KEEP_UTTERANCES && ch.utterances[0].state !== 'open') ch.utterances.shift();
    return u;
  }

  private create(part: Part, now: number): Utterance {
    const key = this.nextKey++;
    return {
      key,
      // 한순간에 자막을 두 번 나누기도 하므로 토막 번호가 아니라 자막 번호로 구분한다
      slot: { id: `live-${now.toString(36)}-${key.toString(36)}`, seq: this.deps.nextSeq(), ts: now },
      parts: [part],
      carriedSec: 0,
      endedAt: part.endedAt,
      transcript: '',
      transcriptFrom: null,
      lang: '',
      outputs: {},
      inAt: 0,
      outAt: {},
      inBy: new Set(),
      inDone: false,
      outDone: new Set(),
      segments: [],
      stops: [],
      outStops: {},
      broken: false,
      state: 'open',
      shownAt: 0,
      showTimer: null,
      checkTimer: null,
    };
  }

  /** 새 말을 앞 자막에 이을지: 앞 자막의 글과 번역이 문장 끝까지 다 왔으면 새 자막, 아직이면(문장 가운데서 쉼·답이 늦음) 잇는다 */
  private continues(ch: ChannelState, u: Utterance, now: number): boolean {
    if (u.state !== 'open' || u.endedAt === null || u.broken) return false;
    const pause = now - u.endedAt;
    if (pause >= (ch.channel === 'auto' ? JOIN_AUTO_MS : JOIN_MS) || letterCount(u.transcript) >= MAX_LETTERS) return false;
    const v = this.view(ch, u);
    return !(v && pause >= CAUGHT_UP_MS && this.finished(u, v));
  }

  /** 흘려 보내지 않은 이 구간이 아직 덜 끝난 앞 자막의 뒷부분인지 */
  private continuesUnheard(ch: ChannelState, u: Utterance, pcm: Float32Array, meta: SegmentMeta): boolean {
    if (ch.channel === 'auto' || u.state !== 'open' || u.endedAt === null || u.segments.length === 0 || !(this.deps.canAsk?.() ?? true)) return false;
    const pause = this.now() - (meta.endedAgoMs ?? 0) - durationSec(pcm) * 1000 - u.endedAt;
    return pause < JOIN_MS && u.transcript.trim() !== '' && !looksFinished(u.transcript, u.lang || 'ko');
  }

  /** 받아쓰기와 필요한 번역이 모두 문장 끝까지 왔는지 (받아쓰기에 부호가 없으면 번역에도 없을 수 있다) */
  private finished(u: Utterance, v: View): boolean {
    const marked = endsWithStop(u.transcript);
    return looksFinished(u.transcript, v.lang) && v.needed.every((t) => (marked ? looksFinished(u.outputs[t] ?? '', t) : Boolean(v.translations[t])));
  }

  /** 말한 사람·언어와 보여줄 번역 (아직 누가 말했는지 모르면 null) */
  private view(ch: ChannelState, u: Utterance): View | null {
    const langs = this.deps.getSettings().studentLanguages;
    let lang = u.lang;
    const guessed = guessLanguage(u.transcript, ['ko', ...langs]);
    if (!lang) lang = guessed || (ch.channel === 'teacher' ? 'ko' : '');
    if (!lang && ch.channel === 'auto') return null;
    const speaker = speakerFor(ch.channel, lang);
    // 교사가 학생 언어로 말하면(영어 수업 등) 그 언어 세션은 옮길 것이 없어 답하지 않는다: 기다리지 않는다 (번역이 왔으면 쓴다)
    const spoken = guessed === 'ko' ? 'ko' : u.lang || guessed;
    const needed = speaker === 'teacher'
      ? liveTargets(ch.channel, langs).filter((t) => t !== 'ko' && (t !== spoken || Boolean(u.outputs[t]?.trim())))
      : lang === 'ko' ? [] : ['ko'];
    const translations: Record<string, string> = {};
    for (const t of needed) {
      const text = u.outputs[t]?.trim();
      if (text) translations[t] = text;
    }
    return { speaker, lang, translations, needed };
  }

  /** 이 세션의 번역이 이 말에 쓰이는지 (모르면 null) */
  private relevant(ch: ChannelState, u: Utterance, target: string): boolean | null {
    const v = this.view(ch, u);
    return v ? v.needed.includes(target) : null;
  }

  /**
   * 이 글자 조각이 어느 자막 것인지 정한다. 세션은 말한 순서대로 답하므로 지금 자막에 붙이다가, 그 말이 끝났고 서버가 끝을 알렸거나
   * 한동안 조용했으면(또는 이 세션 번역이 필요 없는 말이면) 다음 자막으로 넘어간다.
   * 다음 말이 막 시작됐을 때 온 글자는 앞 말의 끝이다. 앞 문장이 덜 왔으면 문장이 끝나는 데까지만 앞 자막에 붙이고 나머지를 다음 자막에 준다.
   */
  private route(ch: ChannelState, s: Session, kind: 'in' | 'out', text: string): [Utterance, string][] {
    const track = kind === 'in' ? s.input : s.output;
    const list = ch.utterances;
    if (track.cur === null || list.length === 0) return [];
    // 붙이던 말이 너무 오래돼 목록에서 빠졌으면 남은 것 중 가장 오래된 말부터 찾는다
    // (교사 말만 이어지면 한국어 세션은 할 말이 없어 첫 말에 머물러 있다가, 학생이 말할 때 글자를 모두 버렸다)
    let i = Math.max(0, list.findIndex((u) => u.key === track.cur));
    const now = this.now();
    let tail = false;
    while (i + 1 < list.length) {
      const u = list[i];
      if (u.endedAt === null) break;
      const got = kind === 'in' ? u.inBy.has(s.target) : u.outAt[s.target] !== undefined;
      // 한국어가 섞인 교사 말("따라 해 보세요. How are you?")은 그 언어 세션도 옮긴다: 늦게 온 글자를 다음 말에 붙이지 않는다
      const mixed = s.target !== 'ko' && (u.transcript.match(/\p{Script=Hangul}/gu)?.length ?? 0) >= 4;
      const skip = kind === 'out' && this.relevant(ch, u, s.target) === false && !mixed && !got;
      if (!track.done.has(u.key) && !skip) {
        const heard = heardSince(list[i + 1]);
        // 서버가 이 말을 듣고 있었는지: 받아쓰기가 왔으면 번역은 아직 안 왔어도 곧 온다
        const alive = got || (kind === 'out' && u.transcript !== '' && u.state !== 'dropped');
        const late = heard < (kind === 'in' ? LATE_IN_SEC : LATE_OUT_SEC);
        if (heard < EARLY_SEC || (alive && late)) {
          tail = alive && !this.ended(u, kind, s.target);
          if (tail || heard < EARLY_SEC) break;
        }
        // 새 말을 넉넉히 들려줬으면 그 뒤 글자는 새 말 것이다 (쉬지 않고 오는 글자를 앞 자막이 다 가져가지 않게)
        const quiet = got ? !late || now - Math.max(u.endedAt, track.lastAt) >= QUIET_MS : u.state === 'dropped' || now - u.endedAt >= SILENT_ADVANCE_MS;
        if (!quiet && !(got && u.state !== 'open')) break;
      }
      i++;
    }
    track.lastAt = now;
    track.cur = list[i].key;
    if (!tail) return [[list[i], text]];
    const end = sentenceEnds(text)[0] ?? text.length;
    const rest = text.slice(end);
    if (!rest.trim()) return [[list[i], text]];
    track.cur = list[i + 1].key;
    return [[list[i], text.slice(0, end)], [list[i + 1], rest.trimStart()]];
  }

  /** 이 자막의 받아쓰기(또는 이 세션의 번역)가 문장 끝까지 왔는지 */
  private ended(u: Utterance, kind: 'in' | 'out', target: string): boolean {
    return kind === 'in' ? looksFinished(u.transcript, u.lang || 'ko') : looksFinished(u.outputs[target] ?? '', target);
  }

  private onInput(ch: ChannelState, s: Session, raw: string, lang: string, finished: boolean): void {
    const track = s.input;
    const text = raw && freshText(track.seen, raw);
    track.seen = finished ? '' : track.seen + text;
    const gap = track.gap;
    track.gap = finished;
    for (const [to, piece] of this.route(ch, s, 'in', text)) {
      let u = to;
      if (piece) {
        u = this.speakerChanged(ch, u, piece);
        u.inBy.add(s.target);
        u.transcriptFrom ??= s.target;
        if (u.transcriptFrom === s.target) {
          u.transcript = appendText(u.transcript, piece, gap);
          if (lang) u.lang = lang;
          u.inAt = this.now();
          u.stops = sentenceEnds(u.transcript).map((pos) => u.stops.find((x) => x.pos === pos) ?? { pos, segments: u.segments.length, at: u.inAt });
          this.touched(ch, u);
          this.maybeCut(ch, u);
        }
      }
      if (finished) this.inputDone(ch, s, u);
    }
  }

  private onOutput(ch: ChannelState, s: Session, raw: string, finished: boolean): void {
    const track = s.output;
    const text = raw && freshText(track.seen, raw);
    track.seen = finished ? '' : track.seen + text;
    const gap = track.gap;
    track.gap = finished;
    for (const [u, piece] of this.route(ch, s, 'out', text)) {
      if (piece) {
        u.outputs[s.target] = appendText(u.outputs[s.target] ?? '', piece, gap);
        u.outAt[s.target] = this.now();
        const known = u.outStops[s.target] ?? [];
        u.outStops[s.target] = sentenceEnds(u.outputs[s.target]).map((pos) => known.find((x) => x.pos === pos) ?? { pos, at: this.now() });
        this.touched(ch, u);
        this.maybeCut(ch, u);
      }
      if (finished) this.outputDone(ch, s, u);
    }
  }

  /** 서버가 한 차례를 마침: 끝난 말이면 이 세션은 그 말을 다 보냈다 */
  private onTurnEnd(ch: ChannelState, s: Session): void {
    for (const track of [s.input, s.output]) {
      track.seen = '';
      track.gap = true;
    }
    const out = this.byKey(ch, s.output.cur);
    if (out) this.outputDone(ch, s, out);
    const inp = this.byKey(ch, s.input.cur);
    if (inp) this.inputDone(ch, s, inp);
  }

  private inputDone(ch: ChannelState, s: Session, u: Utterance): void {
    if (u.endedAt === null || !answered(u, u.inAt)) return;
    s.input.done.add(u.key);
    if (u.transcriptFrom === s.target) u.inDone = true;
    this.check(ch, u);
  }

  private outputDone(ch: ChannelState, s: Session, u: Utterance): void {
    if (u.endedAt === null || !answered(u, u.outAt[s.target] ?? 0)) return;
    s.output.done.add(u.key);
    u.outDone.add(s.target);
    this.check(ch, u);
  }

  // ── 자막 나누기 ──────────────────────────────────────────────

  /** 쉬지 않고 여러 문장을 말하는 중: 다 옮긴 문장까지 자막 한 줄로 확정하고 나머지는 새 자막으로 */
  private maybeCut(ch: ChannelState, u: Utterance): void {
    if (u.state !== 'open' || u.endedAt !== null || u.broken) return;
    const v = this.view(ch, u);
    if (!v || !this.complete(v)) return;
    const forced = letterCount(u.transcript) >= FORCE_CUT_LETTERS;
    let best: { stop: Utterance['stops'][number]; ends: Record<string, Stop>; off: number } | null = null;
    for (const [i, stop] of u.stops.entries()) {
      const letters = letterCount(u.transcript.slice(0, stop.pos));
      // 뒤에 새 문장이 와 있어야 나눈다 (말을 마친 것뿐이면 나눌 것이 없다)
      if (letters < CUT_LETTERS || !u.transcript.slice(stop.pos).trim()) continue;
      const pairs = v.needed.map((t) => ({ t, end: this.pair(u, t, i, letters, forced) }));
      if (pairs.some((p) => p.end === null)) continue;
      const off = Math.max(...pairs.map((p) => p.end!.off));
      if (!best || off < best.off) best = { stop, ends: Object.fromEntries(pairs.map((p) => [p.t, p.end!.end])), off };
      if (!forced) break; // 확실한 짝이면 앞 문장부터
    }
    if (!best) return;
    const { stop, ends } = best;
    const at: Lengths = { in: stop.pos, out: Object.fromEntries(Object.entries(ends).map(([t, end]) => [t, end.pos])) };
    const next = this.split(ch, u, at, stop.segments);
    for (const s of ch.sessions.values()) {
      if (s.input.cur === u.key) s.input.cur = next.key;
      if (s.output.cur === u.key) s.output.cur = next.key;
    }
    const spoken = u.parts.map((p) => p.endedAt).filter((t): t is number => t !== null && t <= stop.at);
    u.endedAt = spoken.length > 0 ? Math.max(...spoken) : stop.at;
    u.inAt = stop.at;
    for (const [t, end] of Object.entries(ends)) u.outAt[t] = end.at;
    this.finish(ch, u, v, '문장에서 나눔');
    this.touched(ch, next);
    this.maybeCut(ch, next);
  }

  /**
   * 원문의 i 번째 문장까지(letters 글자)를 옮긴 번역이 끝난 자리와 길이가 어긋난 정도. 아직 오지 않았거나 짝인지 확실하지 않으면 null.
   * forced: 자막이 너무 길다 → 확실하지 않아도 길이가 가장 가까운 끝
   */
  private pair(u: Utterance, target: string, i: number, letters: number, forced: boolean): { end: Stop; off: number } | null {
    const ends = u.outStops[target] ?? [];
    const early = u.stops[i].at - PAIR_EARLY_MS;
    let ratio = this.ratio.get(target);
    if (ratio === undefined) {
      // 비율을 아직 모르면 원문과 번역의 문장 수가 똑같을 때만
      if (!forced) return ends[i] && ends[i].at >= early && ends.length === u.stops.length && i === ends.length - 1 ? { end: ends[i], off: 0 } : null;
      ratio = letterCount(u.outputs[target] ?? '') / letterCount(u.transcript);
    }
    let best: { end: Stop; off: number } | null = null;
    for (const [j, end] of ends.entries()) {
      if (end.at < early) continue;
      const fit = letterCount(u.outputs[target].slice(0, end.pos)) / letters / ratio;
      const [low, high] = i === j ? PAIR_SAME : PAIR_OTHER;
      const off = Math.abs(Math.log(fit));
      if ((forced || (fit >= low && fit <= high)) && (!best || off < best.off)) best = { end, off };
    }
    return best;
  }

  /** 쉼에서 끝난 자막으로 번역/원문 길이 비율을 잰다 */
  private learnRatio(u: Utterance, v: View): void {
    const letters = letterCount(u.transcript);
    if (letters < RATIO_MIN_LETTERS || !this.finished(u, v)) return;
    for (const [t, text] of Object.entries(v.translations)) {
      const r = letterCount(text) / letters;
      const before = this.ratio.get(t);
      if (r > 0) this.ratio.set(t, before === undefined ? r : before + (r - before) * 0.3);
    }
  }

  /** 자막을 둘로 나눈다: at 까지는 그대로 두고, 그 뒤 글자와 마지막 토막은 새 자막이 가져간다 */
  private split(ch: ChannelState, u: Utterance, at: Lengths, segments: number): Utterance {
    const part = u.parts[u.parts.length - 1];
    const next = this.create(part, this.now());
    next.slot.ts = part.startedAt;
    next.lang = u.lang;
    next.transcriptFrom = u.transcriptFrom;
    next.transcript = u.transcript.slice(at.in).trimStart();
    if (next.transcript) {
      next.inBy = new Set(u.inBy);
      next.inAt = u.inAt;
    }
    const skipped = u.transcript.length - next.transcript.length;
    next.stops = u.stops.filter((x) => x.pos > at.in).map((x) => ({ ...x, pos: x.pos - skipped, segments: Math.max(0, x.segments - segments) }));
    u.transcript = u.transcript.slice(0, at.in).trimEnd();
    u.stops = u.stops.filter((x) => x.pos <= at.in);
    for (const [t, text] of Object.entries(u.outputs)) {
      const rest = text.slice(at.out[t] ?? text.length).trimStart();
      const cut = text.length - rest.length;
      const stops = u.outStops[t] ?? [];
      u.outStops[t] = stops.filter((x) => x.pos <= (at.out[t] ?? text.length));
      u.outputs[t] = text.slice(0, at.out[t] ?? text.length).trimEnd();
      if (!rest) continue;
      next.outputs[t] = rest;
      next.outStops[t] = stops.filter((x) => x.pos > (at.out[t] ?? text.length)).map((x) => ({ ...x, pos: x.pos - cut }));
      next.outAt[t] = u.outAt[t];
    }
    next.segments = u.segments.slice(segments);
    u.segments = u.segments.slice(0, segments);
    u.parts = u.parts.filter((p) => p !== part);
    u.endedAt = u.parts.length > 0 ? u.parts[u.parts.length - 1].endedAt : this.now();
    ch.utterances.splice(ch.utterances.indexOf(u) + 1, 0, next);
    return next;
  }

  /**
   * 이어 붙인 토막을 화면이 버렸거나(잡음·떠드는 소리) 멀리서 들린 말로 봤다: 그 토막에서 온 글자를 자막에서 떼어 낸다.
   * 그 토막이 시작된 바로 뒤에 온 글자는 앞 말의 끝이라 그대로 둔다.
   */
  private dropPart(ch: ChannelState, u: Utterance, part: Part, doubtful: boolean): void {
    if (part.heardSec < SHORT_SEC && !doubtful) {
      // 아주 짧은 소리: 그사이 온 글자는 모두 앞 말의 것이다
      u.parts.pop();
      u.endedAt = u.parts[u.parts.length - 1].endedAt;
      this.check(ch, u);
      return;
    }
    const at = part.mark ?? lengths(u);
    const end = (text: string, from: number, lang: string) => {
      if (looksFinished(text.slice(0, from), lang)) return from;
      const stop = sentenceEnds(text).find((pos) => pos > from);
      return stop ?? from;
    };
    const cut: Lengths = { in: end(u.transcript, at.in, u.lang || 'ko'), out: {} };
    for (const [t, text] of Object.entries(u.outputs)) cut.out[t] = end(text, at.out[t] ?? 0, t);
    const next = this.split(ch, u, cut, u.segments.findIndex((x) => x.part === part.id) < 0 ? u.segments.length : u.segments.findIndex((x) => x.part === part.id));
    if (doubtful) this.recheck(ch, next);
    else this.discard(ch, next);
    if (u.shownAt > 0) this.emit(ch, u, false);
    this.check(ch, u);
  }

  /** 함께 쓰는 마이크: 이어 붙인 토막에서 말하는 언어가 바뀌었으면(교사 → 학생) 다른 사람이 말한 것이므로 자막을 나눈다 */
  private speakerChanged(ch: ChannelState, u: Utterance, piece: string): Utterance {
    if (ch.channel !== 'auto' || u.state !== 'open' || u.parts.length < 2 || letterCount(u.transcript) < 2 || letterCount(piece) < 2) return u;
    if (mostlyHangul(u.transcript) === mostlyHangul(piece)) return u;
    const last = u.parts[u.parts.length - 1];
    const first = u.segments.findIndex((x) => x.part === last.id);
    const next = this.split(ch, u, lengths(u), first < 0 ? u.segments.length : first);
    next.lang = '';
    next.transcriptFrom = null;
    for (const s of ch.sessions.values()) if (s.input.cur === u.key) s.input.cur = next.key;
    this.check(ch, u);
    return next;
  }

  /** 글자가 새로 옴: 받는 중 자막을 그리거나, 이미 확정한 자막이면 고쳐 쓴다 */
  private touched(ch: ChannelState, u: Utterance): void {
    if (u.state === 'fallback' && u.slot.shown) {
      // 다시 받는 중에 끝말이 늦게 왔다: 새 답을 받지 못하면 이것까지 넣어 확정한다
      const v = this.view(ch, u);
      if (v) Object.assign(u.slot.shown, { transcript: u.transcript.trim(), translations: v.translations });
      return;
    }
    if (u.state === 'final') {
      this.emit(ch, u, true);
      return;
    }
    if (u.state !== 'open') return;
    if (u.showTimer === null) {
      const wait = Math.max(0, u.shownAt + PARTIAL_INTERVAL_MS - this.now());
      u.showTimer = this.setTimer(() => {
        u.showTimer = null;
        if (u.state === 'open' && this.emit(ch, u, false)) u.shownAt = this.now();
      }, wait);
    }
    if (u.endedAt !== null) this.scheduleCheck(ch, u, SETTLE_MS);
  }

  private emit(ch: ChannelState, u: Utterance, final: boolean): boolean {
    const v = this.view(ch, u);
    const transcript = u.transcript.trim();
    if (!v || (!transcript && Object.keys(v.translations).length === 0)) return false;
    this.deps.onCaption({
      id: u.slot.id,
      seq: u.slot.seq,
      ts: u.slot.ts,
      speaker: v.speaker,
      lang: v.lang,
      transcript,
      translations: v.translations,
      latencyMs: final ? this.latency(u, v) : 0,
      final,
    });
    return true;
  }

  /** 말이 끝난 뒤 이 자막의 마지막 글자가 오기까지 (말하는 중에 다 왔으면 0) */
  private latency(u: Utterance, v: View): number {
    const last = this.lastText(u, v);
    return Math.max(0, last - (u.endedAt ?? last));
  }

  private scheduleCheck(ch: ChannelState, u: Utterance, ms: number): void {
    if (u.checkTimer !== null) this.clearTimer(u.checkTimer);
    u.checkTimer = this.setTimer(() => {
      u.checkTimer = null;
      this.check(ch, u);
    }, Math.max(0, ms));
  }

  /** 끝난 말: 다 받았거나 한동안 조용하면 확정하고, 답이 없거나 문장이 끝까지 오지 않으면 기존 방식으로 넘긴다 */
  private check(ch: ChannelState, u: Utterance): void {
    if (u.state !== 'open') return;
    const now = this.now();
    // 앞 토막에 4초 넘게 답이 없으면 말을 잇는 중이어도 기다리지 않는다
    const waiting = this.unanswered(u);
    if (waiting !== null && now - waiting >= NO_TEXT_MS) {
      this.settle(ch, u);
      return;
    }
    if (u.endedAt === null) {
      if (waiting !== null) this.scheduleCheck(ch, u, waiting + NO_TEXT_MS - now);
      return;
    }
    if (u.broken && u.segments.length > 0) {
      this.settle(ch, u);
      return;
    }
    const v = this.view(ch, u);
    const hasText = v !== null && (u.transcript.trim() !== '' || Object.keys(v.translations).length > 0);
    if (!hasText) {
      if (ch.failed || now - u.endedAt >= NO_TEXT_MS) this.settle(ch, u);
      else this.scheduleCheck(ch, u, u.endedAt + NO_TEXT_MS - now);
      return;
    }
    // 아직 안 온 언어가 있으면 더 기다려 본다. 끝내 안 오면 settle 이 기존 방식으로 넘긴다
    if (!ch.failed && Object.keys(v.translations).length > 0 && !this.complete(v) && now - u.endedAt < NO_TEXT_MS) {
      this.scheduleCheck(ch, u, u.endedAt + NO_TEXT_MS - now);
      return;
    }
    const quietFor = now - Math.max(this.lastText(u, v), u.endedAt);
    const allDone = u.inDone && v.needed.every((t) => u.outDone.has(t));
    const whole = looksFinished(u.transcript, v.lang);
    // 문장이 덜 왔으면 더 기다린다: 마저 오거나, 말을 이으면 같은 자막에 붙는다
    const wait = whole && allDone ? 0 : whole && this.finished(u, v) ? SETTLE_MS : UNFINISHED_MS;
    if (ch.failed || quietFor >= wait) this.settle(ch, u);
    else this.scheduleCheck(ch, u, wait - quietFor);
  }

  /** 끝난 토막 가운데, 말한 뒤로 글자가 하나도 오지 않은 것이 있으면 그 토막이 끝난 때 */
  private unanswered(u: Utterance): number | null {
    const last = Math.max(u.inAt, ...Object.values(u.outAt));
    const part = u.parts.find((p) => p.endedAt !== null && p.endedAt > last && (last === 0 || (p.endedAt - Math.max(p.startedAt, last)) / 1000 >= MISS_MIN_SEC));
    return part?.endedAt ?? null;
  }

  private lastText(u: Utterance, v: View): number {
    return Math.max(u.inAt, ...v.needed.map((t) => u.outAt[t] ?? 0));
  }

  /** 말하는 도중에 Live 를 끔: 이미 받은 구간은 같은 자리에 기존 방식으로 받고, 없으면 거둔다 */
  private handOver(ch: ChannelState, u: Utterance): void {
    u.endedAt = this.now();
    for (const p of u.parts) p.endedAt ??= u.endedAt;
    if (u.segments.length > 0) {
      u.broken = true;
      this.settle(ch, u);
    } else {
      this.discard(ch, u);
    }
  }

  /** 화면이 버린 말: 받는 중 띄운 자막이 있으면 지운다 */
  private discard(ch: ChannelState, u: Utterance): void {
    this.stopTimers(u);
    this.log('버린 말 (잡음·떠드는 소리)');
    if (u.shownAt > 0) this.retract(ch, u);
    u.state = 'dropped';
    u.segments = [];
    this.maybeRotate(ch);
  }

  /** 멀리서 들린 말일 수 있음: 띄운 자막은 거두고, 같은 자리에 기존 방식으로 다시 받는다 (또렷한 말이 아니면 자막을 내지 않는다) */
  private recheck(ch: ChannelState, u: Utterance): void {
    this.stopTimers(u);
    if (u.shownAt > 0) this.retract(ch, u);
    u.state = 'fallback';
    this.log('멀리서 들린 말일 수 있어 기존 방식으로 확인');
    this.redo(ch, u, { doubtful: true });
    this.maybeRotate(ch);
  }

  private retract(ch: ChannelState, u: Utterance): void {
    const v = this.view(ch, u);
    this.deps.onCaption({
      id: u.slot.id,
      seq: u.slot.seq,
      ts: u.slot.ts,
      speaker: v?.speaker ?? 'teacher',
      lang: v?.lang ?? 'ko',
      transcript: '',
      translations: {},
      latencyMs: 0,
      final: true,
      removed: true,
    });
  }

  private stopTimers(u: Utterance): void {
    if (u.checkTimer !== null) this.clearTimer(u.checkTimer);
    if (u.showTimer !== null) this.clearTimer(u.showTimer);
    u.checkTimer = null;
    u.showTimer = null;
  }

  /** 필요한 언어 번역이 하나씩은 다 왔는지 */
  private complete(v: View): boolean {
    return v.needed.every((t) => Boolean(v.translations[t]));
  }

  /** 받아 둔 녹음을 기존 방식으로 보내 같은 자막 자리에 쓰게 한다 */
  private redo(ch: ChannelState, u: Utterance, extra: { doubtful?: boolean; shown?: CaptionSlot['shown'] } = {}): void {
    const { shown, ...meta } = extra;
    const slot: CaptionSlot = { ...u.slot, endedAt: u.endedAt ?? this.unanswered(u) ?? this.now() };
    if (shown) slot.shown = u.slot.shown = shown;
    const segments = u.segments;
    u.segments = [];
    this.deps.fallback(ch.channel, concatWithGap(segments.map((x) => x.pcm), 0), slot, { speechSec: segments.reduce((n, x) => n + x.speechSec, 0), ...meta });
  }

  /** Live 가 받은 데까지는 화면에 그대로 두고, 녹음으로 문장 전체를 다시 받는다 */
  private refill(ch: ChannelState, u: Utterance): void {
    this.stopTimers(u);
    const v = this.view(ch, u);
    if (u.shownAt > 0 || v) this.emit(ch, u, false);
    u.state = 'fallback';
    this.redo(ch, u, v ? { shown: { speaker: v.speaker, lang: v.lang, transcript: u.transcript.trim(), translations: v.translations } } : {});
    ch.misses = 0;
    this.maybeRotate(ch);
  }

  private finish(ch: ChannelState, u: Utterance, v: View, why: string): void {
    this.stopTimers(u);
    u.state = 'final';
    u.segments = [];
    const latency = this.latency(u, v);
    this.log(`${why}: 원문 ${letterCount(u.transcript)}자, 토막 ${u.parts.length}개, 말 끝나고 ${(latency / 1000).toFixed(1)}초${this.finished(u, v) ? '' : ', 문장 끝 없음'}`);
    this.emit(ch, u, true);
    this.deps.noteLatency(latency);
    ch.misses = 0;
    this.maybeRotate(ch);
  }

  /** 자막을 확정한다. 받은 것이 없거나, 번역이 빠진 언어가 있거나, 문장이 끝까지 오지 않았으면 기존 방식으로 넘긴다 */
  private settle(ch: ChannelState, u: Utterance): void {
    this.stopTimers(u);
    const v = this.view(ch, u);
    const translated = v !== null && Object.keys(v.translations).length > 0;
    const again = u.segments.length > 0;
    // 빠진 언어가 있거나 도중에 끊겼어도 다시 받을 소리가 없으면 받은 것까지만 쓴다
    const usable = v !== null && (this.complete(v) ? u.transcript.trim() !== '' || translated : translated && !again);
    if (v && usable && !(u.broken && again)) {
      // 마지막 낱말이 끝내 오지 않았을 수 있다: 녹음으로 한 번 더 받아 문장을 끝까지 채운다
      const cutOff = this.unanswered(u) !== null || (!this.finished(u, v) && !(u.inDone && looksFinished(u.transcript, v.lang)));
      if (!cutOff || !again || !(this.deps.canAsk?.() ?? true)) {
        this.learnRatio(u, v);
        this.finish(ch, u, v, '확정');
        return;
      }
      this.log(`문장이 끝까지 오지 않아 다시 받음: 원문 ${letterCount(u.transcript)}자, 토막 ${u.parts.length}개`);
      this.refill(ch, u);
      return;
    }
    u.state = 'fallback';
    const sec = u.segments.reduce((n, x) => n + durationSec(x.pcm), 0);
    this.log(`답이 없거나 빠져 기존 방식으로: ${sec.toFixed(1)}초${u.broken ? ', 연결 끊김' : ''}`);
    if (again) this.redo(ch, u);
    else if (u.shownAt > 0) this.retract(ch, u); // 다시 받을 소리가 없으면 번역 없는 자막을 남기지 않는다
    if (!ch.failed && this.running && sec >= MISS_MIN_SEC && ++ch.misses >= MAX_MISSES) {
      this.giveUp(ch, 'Live 가 여러 번 연달아 답하지 않았습니다');
    }
    this.maybeRotate(ch);
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }

  private publish(): void {
    const status = this.status();
    const key = JSON.stringify(status);
    if (key === this.lastStatus) return;
    this.lastStatus = key;
    this.deps.onLiveStatus(status);
  }
}

/** 지금까지 온 글의 길이 */
function lengths(u: Utterance): Lengths {
  return { in: u.transcript.length, out: Object.fromEntries(Object.entries(u.outputs).map(([t, text]) => [t, text.length])) };
}

/** 이 자막의 말을 서버에 들려준 길이 */
function heardSince(u: Utterance): number {
  return u.parts.reduce((n, p) => n + p.heardSec, u.carriedSec);
}

/** 서버가 알린 '끝'이 마지막 토막까지 답한 끝인지 (이어 말한 바로 뒤에 온 끝은 앞 토막의 끝이다) */
function answered(u: Utterance, textAt: number): boolean {
  return u.parts.length < 2 || textAt >= u.parts[u.parts.length - 1].startedAt + EARLY_SEC * 1000 - 400;
}
