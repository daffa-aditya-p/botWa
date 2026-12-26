import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk';
import type { Content, Part } from '@google/genai';
import { formatWhatsAppMarkdown } from '../../lib/whatsappFormat.js';

export { formatWhatsAppMarkdown };

export interface GroqLlmParams {
  model?: string;
  apiKey: string;
  baseUrl?: string;
  fallbackModels?: string[];
  onModelSwitch?: (fromModel: string, toModel: string, reason: string) => void;
}

export const DEFAULT_GROQ_FALLBACK_MODELS = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b'
];

// Simpan cooldown sementara per model saat terkena rate limit agar turn berikutnya langsung lompat
const modelCooldownUntil = new Map<string, number>();

export function clearGroqModelCooldowns(): void {
  modelCooldownUntil.clear();
}

export function isRateLimitError(status: number, message: string): boolean {
  if (status === 429) return true;
  return /ALL_MODELS_RATE_LIMITED|rate limit|too many requests|tokens per minute|itpm|tpm|rpm|tpd|quota/i.test(message);
}

function parseRetryAfterMs(message: string): number {
  const m = message.match(/try again in\s+([\d.]+)s/i);
  if (m) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(Math.max(Math.ceil(sec * 1000), 10_000), 120_000);
    }
  }
  return 45_000;
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

/**
 * Menghapus blok penalaran <think>...</think> (termasuk tag yang tidak tertutup) dari output model Qwen/reasoning.
 */
export function stripThinkTags(text: string = ''): string {
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

const NUMERIC_SCHEMA_KEYS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minimum',
  'maximum'
]);

/**
 * Mengonversi schema @google/genai (Type enum uppercase & numeric string bounds) menjadi JSON Schema standar untuk Groq.
 */
export function normalizeJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeJsonSchema);
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'type' && typeof v === 'string') {
        out[k] = v.toLowerCase();
      } else if (NUMERIC_SCHEMA_KEYS.has(k) && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) {
        out[k] = Number(v);
      } else if (v !== undefined) {
        out[k] = normalizeJsonSchema(v);
      }
    }
    return out;
  }
  return node;
}

function extractSystemInstructionText(sys: unknown): string {
  if (!sys) return '';
  if (typeof sys === 'string') return sys;
  const content = sys as Content;
  if (Array.isArray(content.parts)) {
    return content.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function convertContentsToOpenAIMessages(contents: Content[], systemInstruction?: unknown): OpenAIMessage[] {
  const messages: OpenAIMessage[] = [];
  const sysText = extractSystemInstructionText(systemInstruction);
  if (sysText) {
    messages.push({ role: 'system', content: sysText });
  }

  let callCounter = 0;

  for (const c of contents || []) {
    const parts = c.parts || [];
    const role = c.role === 'model' ? 'assistant' : 'user';

    if (role === 'user') {
      const fnResponses = parts.filter((p) => p.functionResponse);
      for (const p of fnResponses) {
        const fr = p.functionResponse!;
        messages.push({
          role: 'tool',
          tool_call_id: fr.id || `call_${++callCounter}`,
          name: fr.name || 'tool',
          content: JSON.stringify(fr.response ?? {})
        });
      }

      const textParts = parts
        .filter((p) => typeof p.text === 'string' && p.text.trim())
        .map((p) => p.text!);
      if (textParts.length) {
        messages.push({ role: 'user', content: textParts.join('\n') });
      }
    } else {
      const textParts = parts
        .filter((p) => typeof p.text === 'string' && p.text.trim())
        .map((p) => stripThinkTags(p.text!))
        .filter(Boolean);

      const fnCalls = parts.filter((p) => p.functionCall);
      const toolCalls = fnCalls.map((p) => {
        const fc = p.functionCall!;
        return {
          id: fc.id || `call_${++callCounter}`,
          type: 'function' as const,
          function: {
            name: fc.name || 'unknown_tool',
            arguments: JSON.stringify(fc.args ?? {})
          }
        };
      });

      if (textParts.length || toolCalls.length) {
        messages.push({
          role: 'assistant',
          content: textParts.length ? textParts.join('\n') : null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {})
        });
      }
    }
  }

  return messages;
}

function convertToolsToOpenAI(llmRequest: LlmRequest): OpenAITool[] {
  const out: OpenAITool[] = [];
  const tools = (llmRequest.config?.tools as Array<{ functionDeclarations?: Array<Record<string, unknown>> }>) || [];
  for (const toolGroup of tools) {
    for (const decl of toolGroup.functionDeclarations || []) {
      if (!decl?.name) continue;
      out.push({
        type: 'function',
        function: {
          name: String(decl.name),
          description: decl.description ? String(decl.description) : undefined,
          parameters: decl.parameters
            ? (normalizeJsonSchema(decl.parameters) as Record<string, unknown>)
            : { type: 'object', properties: {} }
        }
      });
    }
  }
  return out;
}

/**
 * Adapter BaseLlm Google ADK untuk Groq Cloud API (kompatibel penuh dengan FunctionTool & Runner).
 */
export class GroqLlm extends BaseLlm {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fallbackModels: string[];
  private readonly onModelSwitch?: (fromModel: string, toModel: string, reason: string) => void;

  constructor({
    model = 'qwen/qwen3.8-27b',
    apiKey,
    baseUrl = 'https://api.groq.com/openai/v1',
    fallbackModels = DEFAULT_GROQ_FALLBACK_MODELS,
    onModelSwitch
  }: GroqLlmParams) {
    super({ model });
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fallbackModels = [model, ...fallbackModels.filter((m) => m !== model)];
    this.onModelSwitch = onModelSwitch;
  }

  private getCandidateModels(): string[] {
    const now = Date.now();
    const ready = this.fallbackModels.filter((m) => (modelCooldownUntil.get(m) || 0) <= now);
    return ready.length ? ready : [...this.fallbackModels];
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    _stream?: boolean,
    abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    const messages = convertContentsToOpenAIMessages(
      llmRequest.contents,
      llmRequest.config?.systemInstruction
    );
    const tools = convertToolsToOpenAI(llmRequest);

    const candidates = this.getCandidateModels();
    let lastErrorMsg = '';
    let data: {
      error?: { message?: string; code?: string };
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    } | null = null;

    for (let i = 0; i < candidates.length; i++) {
      const currentModel = candidates[i];
      const payload: Record<string, unknown> = {
        model: currentModel,
        messages,
        temperature: 0.6,
        max_completion_tokens: 2048,
        top_p: 0.95
      };

      if (tools.length) {
        payload.tools = tools;
        payload.tool_choice = 'auto';
      }

      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: abortSignal
      });

      const parsed = (await res.json()) as typeof data;
      if (!res.ok || parsed?.error) {
        lastErrorMsg = parsed?.error?.message || `Groq HTTP ${res.status}`;
        if (isRateLimitError(res.status, lastErrorMsg)) {
          const cooldownMs = parseRetryAfterMs(lastErrorMsg);
          modelCooldownUntil.set(currentModel, Date.now() + cooldownMs);
          console.error(`[ADK Groq RateLimit] Model "${currentModel}" terkena limit: ${lastErrorMsg}`);

          const nextModel = candidates[i + 1];
          if (nextModel) {
            console.warn(`[ADK Auto-Switch] Beralih otomatis dari "${currentModel}" -> "${nextModel}"`);
            this.onModelSwitch?.(currentModel, nextModel, lastErrorMsg);
            continue;
          }
          throw new Error('ALL_MODELS_RATE_LIMITED');
        }
        console.error(`[ADK Groq Error] Model "${currentModel}": ${lastErrorMsg}`);
        throw new Error(lastErrorMsg);
      }

      data = parsed;
      break;
    }

    if (!data) {
      throw new Error(lastErrorMsg || 'ALL_MODELS_RATE_LIMITED');
    }

    const msg = data.choices?.[0]?.message;
    const parts: Part[] = [];

    if (msg?.tool_calls?.length) {
      for (const tc of msg.tool_calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }
        parts.push({
          functionCall: {
            id: tc.id || `groq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: tc.function?.name || '',
            args: parsedArgs
          }
        });
      }
    }

    const cleanedText = stripThinkTags(msg?.content || '');
    if (cleanedText) {
      parts.push({ text: cleanedText });
    }

    if (!parts.length) {
      parts.push({ text: '✅ Selesai.' });
    }

    yield {
      content: {
        role: 'model',
        parts
      },
      turnComplete: true
    };
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('GroqLlm tidak mendukung live bidirectional streaming connection.');
  }
}
