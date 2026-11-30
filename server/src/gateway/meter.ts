/**
 * Token 计量与成本核算（设计文档 3.3）
 * 支持：非流式 JSON、Anthropic SSE、OpenAI SSE、Responses API SSE。
 * SSE 中 usage 是「累计值」，因此统一取 max。
 */
import type { Protocol } from '../domain/types.ts';

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // 粗略估算：英文 ~4 字符/token，中文 ~1.5 字符/token
  let cjk = 0;
  for (const ch of text) if (ch.charCodeAt(0) > 0x2e80) cjk++;
  const latin = text.length - cjk;
  return Math.max(1, Math.round(cjk / 1.5 + latin / 4));
}

export interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  counted: boolean;
}

/** 从任意上游响应体（JSON 或 SSE data 行）中抽取 usage */
export function extractUsage(json: unknown): UsageSnapshot | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, any>;

  const model: string | null =
    (typeof o.model === 'string' && o.model) ||
    (o.message && typeof o.message.model === 'string' && o.message.model) ||
    (o.response && typeof o.response.model === 'string' && o.response.model) ||
    null;

  const candidates = [o.usage, o.message?.usage, o.response?.usage].filter(Boolean) as Record<string, any>[];
  for (const u of candidates) {
    const input = u.input_tokens ?? u.prompt_tokens;
    const output = u.output_tokens ?? u.completion_tokens;
    if (typeof input === 'number' || typeof output === 'number') {
      return {
        inputTokens: typeof input === 'number' ? input : 0,
        outputTokens: typeof output === 'number' ? output : 0,
        model,
        counted: true,
      };
    }
  }
  return model ? { inputTokens: 0, outputTokens: 0, model, counted: false } : null;
}

export class UsageMeter {
  private buffer = '';
  private snap: UsageSnapshot = { inputTokens: 0, outputTokens: 0, model: null, counted: false };
  private fullBody = '';
  private textChars = 0;
  private protocol: Protocol;
  private fallbackInputTokens: number;
  streamed = false;

  constructor(protocol: Protocol, fallbackInputTokens: number) {
    this.protocol = protocol;
    this.fallbackInputTokens = fallbackInputTokens;
  }

  feed(chunk: Buffer, isSse: boolean): void {
    const text = chunk.toString('utf8');
    if (isSse) {
      this.streamed = true;
      this.buffer += text;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          this.merge(extractUsage(json));
          // 统计输出文本长度，用于无 usage 时的兜底估算
          const deltaText =
            json?.delta?.text ??
            json?.delta?.content ??
            json?.choices?.[0]?.delta?.content ??
            json?.content_block?.text ??
            '';
          if (typeof deltaText === 'string') this.textChars += deltaText.length;
        } catch {
          /* 忽略非 JSON 事件行 */
        }
      }
    } else {
      this.fullBody += text;
    }
  }

  private merge(s: UsageSnapshot | null): void {
    if (!s) return;
    this.snap = {
      inputTokens: Math.max(this.snap.inputTokens, s.inputTokens),
      outputTokens: Math.max(this.snap.outputTokens, s.outputTokens),
      model: s.model ?? this.snap.model,
      counted: this.snap.counted || s.counted,
    };
  }

  finish(): UsageSnapshot & { estimatedOutput: number; estimatedInput: number } {
    if (!this.streamed && this.fullBody) {
      try {
        const json = JSON.parse(this.fullBody);
        this.merge(extractUsage(json));
        const content = JSON.stringify(json?.content ?? json?.choices ?? json?.output ?? '');
        this.textChars = Math.max(this.textChars, content.length);
      } catch {
        /* 非 JSON 响应（错误页等） */
      }
    }
    const estimatedOutput = this.snap.counted ? this.snap.outputTokens : estimateTokens('x'.repeat(this.textChars));
    return {
      ...this.snap,
      inputTokens: this.snap.inputTokens || this.fallbackInputTokens,
      outputTokens: this.snap.counted ? this.snap.outputTokens : estimatedOutput,
      estimatedInput: this.fallbackInputTokens,
      estimatedOutput,
    };
  }
}

/** 每百万 Token 价格 → 单次成本（与入参同币种；调用方保证入参是人民币） */
export function costOf(inputTokens: number, outputTokens: number, inputPrice: number, outputPrice: number): number {
  return (inputTokens / 1e6) * inputPrice + (outputTokens / 1e6) * outputPrice;
}
