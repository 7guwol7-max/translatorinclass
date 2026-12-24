// 엔진 오류를 파이프라인이 다루기 쉬운 몇 가지 종류로 나눈다

export type ProviderErrorKind =
  | 'rate_limit' // 분당 한도 → 기다렸다 다시
  | 'daily_quota' // 일일 한도 소진 → 대체 모델 또는 중단
  | 'auth' // 키가 잘못됨
  | 'model_not_found'
  | 'bad_request'
  | 'network'
  | 'server'
  | 'refusal'
  | 'aborted' // 다른 모델이 먼저 답해서 이쪽 요청을 끊음
  | 'other';

/** 429 응답에 담긴 무료 한도 정보 (QuotaFailure.violations) */
export interface QuotaHint {
  scope: 'daily' | 'perMinute' | 'tokens';
  /** 한도 값 (예: 하루 1000회) — 응답에 없으면 undefined */
  limit?: number;
}

export class ProviderError extends Error {
  /** 이 오류를 낸 모델 (한 구간을 여러 모델로 보내므로, 한도·없는 모델 오류를 처음 보낸 모델 탓으로 돌리지 않게 남긴다) */
  model?: string;

  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly retryAfterMs?: number,
    readonly quota?: QuotaHint,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** 429 본문의 quotaId·quotaValue 에서 어떤 한도에 걸렸는지 읽는다. 여러 개면 가장 오래 막히는 것(하루 → 분당 → 토큰) */
export function parseQuotaHint(message: string): QuotaHint | undefined {
  const text = message.replace(/\\+"/g, '"'); // 본문이 한 번 더 감싸여 오면 따옴표가 \" 로 온다
  const hints: QuotaHint[] = [];
  const ids = [...text.matchAll(/"?quotaId"?\s*[:=]\s*"?([A-Za-z0-9_-]+)/g)];
  const values = [...text.matchAll(/"?quotaValue"?\s*[:=]\s*"?(\d+)/g)];
  ids.forEach(([, id], i) => {
    const limit = ids.length === values.length ? Number(values[i][1]) : ids.length === 1 && values[0] ? Number(values[0][1]) : undefined;
    if (/Token/i.test(id)) hints.push({ scope: 'tokens', limit });
    else if (/PerDay/i.test(id)) hints.push({ scope: 'daily', limit });
    else if (/PerMinute/i.test(id)) hints.push({ scope: 'perMinute', limit });
  });
  return hints.find((h) => h.scope === 'daily') ?? hints.find((h) => h.scope === 'perMinute') ?? hints[0];
}

interface StatusLike {
  status?: unknown;
  message?: unknown;
}

/** @google/genai 의 ApiError(status + 응답 본문이 담긴 message) 와 fetch 오류를 분류한다 */
export function classifyGeminiError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const e = (error ?? {}) as StatusLike;
  const status = typeof e.status === 'number' ? e.status : undefined;
  const message = typeof e.message === 'string' ? e.message : String(error);

  // 우리가 끊은 요청은 gemini.ts 가 signal 로 먼저 걸러 낸다. 여기 오는 AbortError 는 SDK 의 시간 초과다.
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) return new ProviderError('network', 'Gemini 응답이 너무 늦습니다');
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(message)) {
    const retry = /\\*"retryDelay\\*"\s*:\s*\\*"(\d+(?:\.\d+)?)s/.exec(message);
    const retryAfterMs = retry ? Math.ceil(Number(retry[1]) * 1000) : undefined;
    const quota = parseQuotaHint(message) ?? (/PerDay/i.test(message) ? { scope: 'daily' as const } : undefined);
    if (quota?.scope === 'daily') return new ProviderError('daily_quota', '오늘 무료 요청 한도를 다 썼습니다', retryAfterMs, quota);
    return new ProviderError('rate_limit', '요청이 많아 잠시 기다립니다', retryAfterMs, quota);
  }
  if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(message)) {
    return new ProviderError('auth', 'Gemini API 키가 올바르지 않거나 권한이 없습니다');
  }
  if (status === 404 || /no longer available|is not found for API version|NOT_FOUND/.test(message)) {
    return new ProviderError('model_not_found', '이 키로 쓸 수 없는 모델입니다');
  }
  if (status === 400) return new ProviderError('bad_request', `잘못된 요청입니다: ${shorten(message)}`);
  if ((status !== undefined && status >= 500) || /UNAVAILABLE|overloaded|Bad Gateway|upstream|INTERNAL/i.test(message)) {
    return new ProviderError('server', 'Gemini 서버가 일시적으로 응답하지 않습니다');
  }
  // 스트리밍 응답이 중간에 끊긴 경우 (SDK 가 남은 JSON 조각을 읽지 못함)
  if (/Incomplete JSON|Unexpected end of JSON|terminated|other side closed/i.test(message)) {
    return new ProviderError('server', '응답이 중간에 끊겼습니다');
  }
  if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|aborted|timeout/i.test(message)) {
    return new ProviderError('network', '인터넷 연결을 확인해 주세요');
  }
  return new ProviderError('other', shorten(message));
}

export function shorten(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
