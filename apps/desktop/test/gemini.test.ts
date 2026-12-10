import { describe, expect, it } from 'vitest';
import { ThinkingLevel } from '@google/genai';
import { GeminiClient, thinkingOptions } from '../src/main/providers/gemini';
import { ProviderError } from '../src/main/providers/errors';

const REPLY = '{"lang":"ko","transcript":"안녕하세요","translations":[{"lang":"ru","text":"Здравствуйте"}],"complete":true}';
const rejected = (level: string) =>
  new Error(`{"error":{"code":400,"message":"Thinking level ${level} is not supported for this model. Please retry with other thinking level.","status":"INVALID_ARGUMENT"}}`);

/** 실제로 보내지 않고, 보낸 생각 옵션을 기록하는 클라이언트 */
function fakeClient(reject: (level: string | null) => boolean) {
  const client = new GeminiClient('test-key');
  const sent: (string | number | null)[] = [];
  (client as any).ai.models.generateContentStream = async (req: { config: { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } } }) => {
    const t = req.config.thinkingConfig;
    const level = t?.thinkingLevel ?? null;
    sent.push(level ?? t?.thinkingBudget ?? null);
    if (reject(level)) throw rejected(String(level));
    return (async function* () {
      yield { text: REPLY };
    })();
  };
  return { client, sent };
}

const wav = new Uint8Array(44);

describe('Gemini 생각 단계', () => {
  it('MINIMAL 을 거부하는 모델은 생각 옵션을 빼지 않고 LOW 로 다시 보내며, 다음부터는 바로 LOW', async () => {
    const { client, sent } = fakeClient((level) => level === ThinkingLevel.MINIMAL);
    const r = await client.transcribe('gemini-3.8-flash', wav, 'p');
    expect(r.transcript).toBe('안녕하세요');
    expect(r.translations.ru).toBe('Здравствуйте');
    await client.transcribe('gemini-3.8-flash', wav, 'p');
    expect(sent).toEqual([ThinkingLevel.MINIMAL, ThinkingLevel.LOW, ThinkingLevel.LOW]);
  });

  it('MINIMAL 을 받는 모델은 처음부터 끝까지 MINIMAL', async () => {
    const { client, sent } = fakeClient(() => false);
    await client.transcribe('gemini-3.1-flash-lite', wav, 'p');
    await client.transcribe('gemini-3.1-flash-lite', wav, 'p');
    expect(sent).toEqual([ThinkingLevel.MINIMAL, ThinkingLevel.MINIMAL]);
  });

  it('LOW 까지 거부하면 그때만 생각 옵션 없이 보낸다', async () => {
    const { client, sent } = fakeClient((level) => level !== null);
    await client.transcribe('gemini-3.9-flash', wav, 'p');
    expect(sent).toEqual([ThinkingLevel.MINIMAL, ThinkingLevel.LOW, null]);
  });

  it('생각과 상관없는 오류는 다시 보내지 않고 알린다', async () => {
    const client = new GeminiClient('test-key');
    let calls = 0;
    (client as any).ai.models.generateContentStream = async () => {
      calls++;
      throw Object.assign(new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'), { status: 503 });
    };
    await expect(client.transcribe('gemini-3.1-flash-lite', wav, 'p')).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toBe(1);
  });

  it('모델별 생각 옵션 순서', () => {
    expect(thinkingOptions('gemini-2.5-flash')).toEqual([{ thinkingBudget: 0 }, undefined]);
    expect(thinkingOptions('gemini-3.5-flash-lite')[0]).toEqual({ thinkingLevel: ThinkingLevel.MINIMAL });
    expect(thinkingOptions('gemini-3.5-flash-lite')[1]).toEqual({ thinkingLevel: ThinkingLevel.LOW });
    expect(thinkingOptions('other-model')).toEqual([undefined]);
  });
});
