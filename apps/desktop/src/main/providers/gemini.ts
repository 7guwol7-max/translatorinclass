// Gemini: 오디오 한 구간 → 받아쓰기 + 언어 판별 + (선택) 번역 을 한 번에.
// 응답을 스트리밍으로 받아, 받아쓰기가 나오는 즉시 화면에 보여줄 수 있게 한다.
import { GoogleGenAI, ThinkingLevel, type Schema, type ThinkingConfig } from '@google/genai';
import {
  GEMINI_SYSTEM_INSTRUCTION,
  SEGMENT_RESPONSE_SCHEMA,
  parsePartialSegment,
  parseSegmentResult,
  type SegmentResult,
} from '../../shared/prompts';
import { ProviderError, classifyGeminiError } from './errors';

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * 지연을 줄이려고 '생각' 단계를 가장 낮게. 앞에서부터 써 보고, 모델이 거부하면(400) 다음 것으로 다시 보내고 기억한다.
 * 생각 옵션을 아예 빼면 모델 기본값(깊게 생각)이라 한참 늦으므로, 낮은 단계를 먼저 다 써 본다
 * (예: gemini-3.8-flash 는 MINIMAL 을 거부한다 → LOW).
 */
export function thinkingOptions(model: string): (ThinkingConfig | undefined)[] {
  if (/^gemini-2\.5-flash/.test(model)) return [{ thinkingBudget: 0 }, undefined];
  if (/^gemini-([3-9]|\d{2,})/.test(model)) return [{ thinkingLevel: ThinkingLevel.MINIMAL }, { thinkingLevel: ThinkingLevel.LOW }, undefined];
  return [undefined];
}

/** 생각 옵션을 거부한 오류인지 (예: "Thinking level MINIMAL is not supported for this model", 400) */
function rejectsThinking(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? error);
  return /thinking/i.test(message) && /\b400\b|INVALID_ARGUMENT|not supported/i.test(message);
}

export class GeminiClient {
  private readonly ai: GoogleGenAI;
  /** 모델마다 받아 준 생각 옵션 (thinkingOptions 의 몇 번째) */
  private readonly thinkingStep = new Map<string, number>();

  constructor(apiKey: string) {
    // 재시도는 파이프라인이 한도를 보면서 직접 한다 (SDK 가 429 를 자동 재시도하면 무료 한도가 낭비됨)
    this.ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: REQUEST_TIMEOUT_MS, retryOptions: { attempts: 1 } } });
  }

  /** signal: 다른 모델이 먼저 답하면 이 요청을 끊는 데 쓴다 */
  async transcribe(
    model: string,
    wav: Uint8Array,
    prompt: string,
    onPartial?: (partial: SegmentResult) => void,
    signal?: AbortSignal,
  ): Promise<SegmentResult> {
    const options = thinkingOptions(model);
    for (;;) {
      const step = Math.min(this.thinkingStep.get(model) ?? 0, options.length - 1);
      const thinking = options[step];
      try {
        return await this.stream(model, wav, prompt, thinking, onPartial, signal);
      } catch (error) {
        if (signal?.aborted) throw new ProviderError('aborted', '요청을 취소했습니다');
        if (thinking && step < options.length - 1 && rejectsThinking(error)) {
          this.thinkingStep.set(model, step + 1); // 거부된 요청은 무료 사용량에 잡히지 않는다
          continue;
        }
        throw classifyGeminiError(error);
      }
    }
  }

  /** 수업 시작 때 연결(TLS)을 미리 열어 둔다. generateContent 가 아니라 무료 요청 수에 잡히지 않는다 */
  async warmUp(model: string): Promise<void> {
    try {
      await this.ai.models.get({ model });
    } catch {
      // 미리 열기는 실패해도 괜찮다
    }
  }

  private async stream(
    model: string,
    wav: Uint8Array,
    prompt: string,
    thinking: ThinkingConfig | undefined,
    onPartial?: (partial: SegmentResult) => void,
    signal?: AbortSignal,
  ): Promise<SegmentResult> {
    const chunks = await this.ai.models.generateContentStream({
      model,
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/wav', data: Buffer.from(wav).toString('base64') } },
            { text: prompt },
          ],
        },
      ],
      config: {
        systemInstruction: GEMINI_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseSchema: SEGMENT_RESPONSE_SCHEMA as unknown as Schema,
        ...(thinking ? { thinkingConfig: thinking } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      },
    });
    let text = '';
    for await (const chunk of chunks) {
      if (signal?.aborted) throw new ProviderError('aborted', '요청을 취소했습니다');
      text += chunk.text ?? '';
      if (onPartial) {
        const partial = parsePartialSegment(text);
        if (partial.transcript) onPartial(partial);
      }
    }
    const result = parseSegmentResult(text);
    // 끝에서 JSON 이 깨졌다면 받은 데까지라도 쓴다
    return result.transcript ? result : parsePartialSegment(text);
  }

  /** 이 키로 쓸 수 있는 모델 ID: generateContent(구간 방식)용과 Live(bidiGenerateContent)용 */
  async listModels(): Promise<{ generate: string[]; live: string[] }> {
    try {
      const pager = await this.ai.models.list();
      const generate: string[] = [];
      const live: string[] = [];
      for await (const model of pager) {
        if (!model.name) continue;
        const id = model.name.replace(/^models\//, '');
        const actions = model.supportedActions ?? [];
        if (actions.length === 0 || actions.includes('generateContent')) generate.push(id);
        if (actions.includes('bidiGenerateContent')) live.push(id);
      }
      return { generate: generate.sort(), live: live.sort() };
    } catch (error) {
      throw classifyGeminiError(error);
    }
  }
}
