import {
  BaseLlm,
  Gemini,
  type BaseLlmConnection,
  type LlmRequest,
  type LlmResponse
} from '@google/adk';
import {
  GroqLlm,
  DEFAULT_GROQ_FALLBACK_MODELS,
  isRateLimitError,
  stripThinkTags
} from './groqLlm.ts';

export const DEFAULT_GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest'
];

export interface FailoverTarget {
  provider: 'gemini' | 'groq';
  model: string;
  apiKey: string;
}

export interface AutoFailoverLlmParams {
  primaryModel: string;
  geminiApiKey?: string;
  groqApiKey?: string;
  onModelSwitch?: (fromModel: string, toModel: string, reason: string) => void;
  customProviderFactory?: (target: FailoverTarget) => BaseLlm;
}

const failoverCooldownUntil = new Map<string, number>();

export function clearFailoverCooldowns(): void {
  failoverCooldownUntil.clear();
}

function parseCooldownMs(message: string): number {
  const m = message.match(/try again in\s+([\d.]+)s/i);
  if (m) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(Math.max(Math.ceil(sec * 1000), 10_000), 120_000);
    }
  }
  return 60_000;
}

export function buildFailoverTargets(params: {
  primaryModel: string;
  geminiApiKey?: string;
  groqApiKey?: string;
}): FailoverTarget[] {
  const targets: FailoverTarget[] = [];
  const geminiKey = params.geminiApiKey?.trim() || '';
  const groqKey = params.groqApiKey?.trim() || '';
  const primary = params.primaryModel?.trim() || 'gemini-3.5-flash-lite';
  const primaryIsGroq = !primary.startsWith('gemini-');

  if (primaryIsGroq && groqKey) {
    const groqList = [primary, ...DEFAULT_GROQ_FALLBACK_MODELS.filter((m) => m !== primary)];
    for (const model of groqList) targets.push({ provider: 'groq', model, apiKey: groqKey });
    if (geminiKey) {
      for (const model of DEFAULT_GEMINI_FALLBACK_MODELS) targets.push({ provider: 'gemini', model, apiKey: geminiKey });
    }
  } else {
    if (geminiKey) {
      const geminiList = primary.startsWith('gemini-')
        ? [primary, ...DEFAULT_GEMINI_FALLBACK_MODELS.filter((m) => m !== primary)]
        : DEFAULT_GEMINI_FALLBACK_MODELS;
      for (const model of geminiList) targets.push({ provider: 'gemini', model, apiKey: geminiKey });
    }
    if (groqKey) {
      for (const model of DEFAULT_GROQ_FALLBACK_MODELS) targets.push({ provider: 'groq', model, apiKey: groqKey });
    }
  }

  return targets;
}

function defaultCreateProviderLlm(target: FailoverTarget): BaseLlm {
  if (target.provider === 'gemini') {
    return new Gemini({ model: target.model, apiKey: target.apiKey });
  }
  return new GroqLlm({
    model: target.model,
    apiKey: target.apiKey,
    fallbackModels: [target.model]
  });
}

/**
 * Wrapper BaseLlm dengan Auto-Failover lintas model & provider (Gemini Flash-Lite <-> Groq).
 * Jika model terkena rate limit / quota, otomatis switch ke model cadangan dan mencatat error di terminal saja.
 */
export class AutoFailoverLlm extends BaseLlm {
  private readonly targets: FailoverTarget[];
  private readonly onModelSwitch?: (fromModel: string, toModel: string, reason: string) => void;
  private readonly createProviderLlm: (target: FailoverTarget) => BaseLlm;

  constructor(params: AutoFailoverLlmParams) {
    super({ model: params.primaryModel || 'gemini-3.5-flash-lite' });
    this.targets = buildFailoverTargets(params);
    this.onModelSwitch = params.onModelSwitch;
    this.createProviderLlm = params.customProviderFactory || defaultCreateProviderLlm;
  }

  private getReadyTargets(): FailoverTarget[] {
    const now = Date.now();
    const ready = this.targets.filter((t) => (failoverCooldownUntil.get(`${t.provider}:${t.model}`) || 0) <= now);
    return ready.length ? ready : [...this.targets];
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    stream?: boolean,
    abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    const candidates = this.getReadyTargets();
    if (!candidates.length) {
      throw new Error('Tidak ada API Key Gemini maupun Groq yang dikonfigurasi.');
    }

    let lastError = '';

    for (let i = 0; i < candidates.length; i++) {
      const target = candidates[i];
      const llm = this.createProviderLlm(target);
      const reqCopy: LlmRequest = { ...llmRequest, model: target.model };

      try {
        const collected: LlmResponse[] = [];
        for await (const resp of llm.generateContentAsync(reqCopy, stream, abortSignal)) {
          if (resp.errorCode || resp.errorMessage) {
            const errStr = `${resp.errorCode || ''} ${resp.errorMessage || ''}`.trim();
            throw new Error(errStr || 'Model error response');
          }
          // Pastikan tidak ada tag <think> bocor dari model reasoning mana pun
          if (resp.content?.parts?.length) {
            resp.content = {
              ...resp.content,
              parts: resp.content.parts.map((p) =>
                typeof p.text === 'string' ? { ...p, text: stripThinkTags(p.text) } : p
              )
            };
          }
          collected.push(resp);
        }

        for (const resp of collected) {
          yield resp;
        }
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        const statusMatch = msg.match(/\b(429|503)\b/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        const rateLimited =
          isRateLimitError(statusCode, msg) ||
          /resource_exhausted|too many requests|overloaded|unavailable/i.test(msg);

        if (rateLimited) {
          const cooldownMs = parseCooldownMs(msg);
          failoverCooldownUntil.set(`${target.provider}:${target.model}`, Date.now() + cooldownMs);
          console.error(`[ADK RateLimit] [${target.provider}] "${target.model}" limit: ${msg}`);

          const nextTarget = candidates[i + 1];
          if (nextTarget) {
            console.warn(
              `[ADK Auto-Switch] Beralih otomatis: ${target.provider}:${target.model} -> ${nextTarget.provider}:${nextTarget.model}`
            );
            this.onModelSwitch?.(target.model, nextTarget.model, msg);
            continue;
          }
          throw new Error('ALL_MODELS_RATE_LIMITED');
        }

        console.error(`[ADK Model Error] [${target.provider}] "${target.model}": ${msg}`);
        const nextTarget = candidates[i + 1];
        if (nextTarget && /model.*not found|unsupported|not available/i.test(msg)) {
          console.warn(`[ADK Auto-Switch] Model tidak tersedia, beralih ke ${nextTarget.provider}:${nextTarget.model}`);
          this.onModelSwitch?.(target.model, nextTarget.model, msg);
          continue;
        }
        throw err;
      }
    }

    throw new Error(lastError || 'ALL_MODELS_RATE_LIMITED');
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('AutoFailoverLlm tidak mendukung live bidirectional connection.');
  }
}
