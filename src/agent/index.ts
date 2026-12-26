import {
  Gemini,
  InMemorySessionService,
  LlmAgent,
  ReflectAndRetryToolPlugin,
  Runner,
  isFinalResponse,
  stringifyContent
} from '@google/adk';
import {
  getAgentConfig,
  resolveGeminiApiKey,
  resolveGroqApiKey,
  setAgentApiKey,
  setAgentModel,
  allowAgentUser,
  revokeAgentUser,
  isAgentAuthorized,
  normalizePhoneDigits,
  reloadAgentConfigFromDisk
} from './auth.ts';
import {
  AgentSafetyGuard,
  globalSafetyGuard,
  recordAgentChatMessage,
  getRecentAgentChatMessages,
  isSafePublicUrl
} from './guard.ts';
import { type AgentBotContext, createWhatsAppAgentTools } from './tools.ts';
import { stripThinkTags, formatWhatsAppMarkdown } from './groqLlm.ts';
import { AutoFailoverLlm } from './failoverLlm.ts';

export {
  getAgentConfig,
  resolveGeminiApiKey,
  setAgentApiKey,
  setAgentModel,
  allowAgentUser,
  revokeAgentUser,
  isAgentAuthorized,
  normalizePhoneDigits,
  reloadAgentConfigFromDisk,
  AgentSafetyGuard,
  globalSafetyGuard,
  recordAgentChatMessage,
  getRecentAgentChatMessages,
  isSafePublicUrl
};

const APP_NAME = 'NexusBot_ADK_Agent';
const sharedSessionService = new InMemorySessionService();
const userLocks = new Map<string, Promise<unknown>>();

function withUserMutex<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const prev = userLocks.get(userId) || Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (userLocks.get(userId) === next) {
      userLocks.delete(userId);
    }
  });
  userLocks.set(userId, next);
  return next;
}

export async function resetUserAgentSession(userId: string): Promise<void> {
  const sessionId = `wa_session_${userId}`;
  try {
    await sharedSessionService.deleteSession({
      appName: APP_NAME,
      userId,
      sessionId
    });
  } catch {
    // Abaikan jika sesi memang belum ada
  }
}

export interface RunAgentPromptInput {
  prompt: string;
  userId: string;
  pushName: string;
  isOwner: boolean;
  apiKeyOverride?: string;
  groqApiKeyOverride?: string;
  botCtx: Omit<AgentBotContext, 'budget'>;
}

export interface RunAgentPromptResult {
  ok: boolean;
  text: string;
  toolsUsed: string[];
  errorCode?: 'NO_API_KEY' | 'AGENT_DISABLED' | 'TIMEOUT' | 'RUNTIME_ERROR';
}

export async function runAgentPrompt(input: RunAgentPromptInput): Promise<RunAgentPromptResult> {
  const cfg = getAgentConfig();
  if (!cfg.enabled) {
    return {
      ok: false,
      errorCode: 'AGENT_DISABLED',
      text: '⚠️ Agentic AI sedang dinonaktifkan sementara.',
      toolsUsed: []
    };
  }

  const resolvedPrimaryKey = resolveGeminiApiKey(input.apiKeyOverride);
  const geminiKey = resolvedPrimaryKey.startsWith('gsk_') ? '' : resolvedPrimaryKey;
  const groqKey = resolveGroqApiKey(input.groqApiKeyOverride, input.apiKeyOverride);
  if (!geminiKey && !groqKey) {
    return {
      ok: false,
      errorCode: 'NO_API_KEY',
      text:
        '🔑 *Gemini API Key belum diatur!*\n\n' +
        'Owner dapat mengaturnya melalui salah satu cara:\n' +
        '1. Kirim di *Private Chat (DM)* ke bot: `.setapikey <API_KEY_ANDA>`\n' +
        '2. Atau set environment variable `GOOGLE_GENAI_API_KEY` sebelum menjalankan `npm start`.',
      toolsUsed: []
    };
  }

  return withUserMutex(input.userId, async () => {
    const budget = globalSafetyGuard.createTurnBudget(5);
    const fullCtx: AgentBotContext = { ...input.botCtx, geminiApiKey: geminiKey, budget };
    const tools = createWhatsAppAgentTools(fullCtx);

    const modelName = cfg.model || 'gemini-3.5-flash-lite';
    const model = new AutoFailoverLlm({
      primaryModel: modelName,
      geminiApiKey: geminiKey,
      groqApiKey: groqKey,
      onModelSwitch: (fromModel, toModel) => {
        input.botCtx.addDashboardLog('AGENT', `Auto-switch model: ${fromModel} -> ${toModel}`);
      }
    });

    const systemInstruction = [
      'Kamu adalah NexusBot Agentic AI, asisten otonom WhatsApp berbasis Google Agent Development Kit (ADK).',
      `Pengguna saat ini: ${input.pushName} (${input.isOwner ? 'OWNER BOT' : 'USER TEROTORISASI'}), ID: ${input.userId}.`,
      `Konteks chat saat ini: ${input.botCtx.chatJid} (${input.botCtx.isGroup ? 'Grup WhatsApp' : 'Private Chat'}).`,
      '',
      'ATURAN PRODUCTION & ANTI-BAN WAJIB:',
      '1. Gunakan tools secara efisien dan akurat. Jangan mengirim pesan duplikat atau spam ke banyak orang sekaligus.',
      '2. Jika diminta mengirim pesan ke nomor tertentu, langsung gunakan `send_whatsapp_message` (yang otomatis memverifikasi nomor & memberi jeda manusia).',
      '3. Jika diminta membuat grup, pastikan menyertakan judul dan minimal 1 nomor peserta valid.',
      '4. Jika diberi link grup (chat.whatsapp.com/...) untuk masuk, melihat anggota, atau menyapa/tag anggota, gunakan berurutan: `join_whatsapp_group_by_link` -> `get_group_members` -> `send_group_mention_message`.',
      '5. PENTING: Jangan pernah memasukkan JID bot sendiri (`isSelfBot: true`) saat melakukan `demote`, `remove`, atau `send_group_mention_message` target spesifik. Saat diminta tag orang tertentu berdasarkan nama/nomor, panggil `get_group_members` dulu untuk mencari JID/nomornya.',
      '6. Jika diminta membuat Status WA (SW), gunakan `post_whatsapp_status_text`.',
      '7. Jika suatu tool mengembalikan `{ ok: false, error: ... }`, jelaskan kendalanya dengan jujur tanpa mengarang hasil.',
      '8. FORMAT WHATSAPP WAJIB: Jangan pernah gunakan `**teks**` atau heading `###`. Gunakan HANYA format WhatsApp: *tebal*, _miring_, ~coret~, `kode`, ```blok kode```, dan > kutipan.'
    ].join('\n');

    const agent = new LlmAgent({
      name: 'nexus_whatsapp_agent',
      description: 'Asisten Agentic WhatsApp untuk mengelola chat, status, grup, dan saluran secara aman.',
      model,
      instruction: systemInstruction,
      tools
    });

    const runner = new Runner({
      appName: APP_NAME,
      agent,
      sessionService: sharedSessionService,
      autoCreateSession: true,
      plugins: [new ReflectAndRetryToolPlugin({ maxRetries: 2 })]
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 75_000);
    const sessionId = `wa_session_${input.userId}`;
    let finalText = '';
    let lastError = '';

    try {
      for await (const event of runner.runAsync({
        userId: input.userId,
        sessionId,
        newMessage: {
          role: 'user',
          parts: [{ text: input.prompt }]
        },
        abortSignal: controller.signal
      })) {
        if (event.errorMessage) {
          lastError = event.errorMessage;
        }
        if (isFinalResponse(event)) {
          const chunk = stripThinkTags(stringifyContent(event) || '');
          if (chunk) finalText = chunk;
        }
      }

      if (!finalText && lastError) {
        console.error('[ADK Agent Runtime Error]:', lastError);
        const isLimit = /ALL_MODELS_RATE_LIMITED|rate limit|itpm|tpm|rpm|quota/i.test(lastError);
        return {
          ok: false,
          errorCode: 'RUNTIME_ERROR',
          text: isLimit
            ? '⏳ Semua model AI sedang mencapai batas permintaan sementara. Coba lagi sebentar ya! _(Detail error dicatat di terminal)_'
            : '✖ Terjadi kendala sementara pada Agentic AI. Silakan cek log terminal untuk detailnya.',
          toolsUsed: [...budget.toolsExecuted]
        };
      }

      if (!finalText) {
        finalText = '✅ Perintah agentic selesai dijalankan.';
      }

      return {
        ok: true,
        text: formatWhatsAppMarkdown(finalText),
        toolsUsed: [...budget.toolsExecuted]
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAbort = controller.signal.aborted || /abort/i.test(msg);
      const isLimit = /ALL_MODELS_RATE_LIMITED|rate limit|itpm|tpm|rpm|quota/i.test(msg);
      if (!isAbort) {
        console.error('[ADK Agent Exception]:', msg);
      }
      return {
        ok: false,
        errorCode: isAbort ? 'TIMEOUT' : 'RUNTIME_ERROR',
        text: isAbort
          ? '⏱️ Permintaan Agentic AI melebihi batas waktu (75 detik). Coba sederhanakan instruksi Anda.'
          : isLimit
          ? '⏳ Semua model AI sedang mencapai batas permintaan sementara. Coba lagi sebentar ya! _(Detail error dicatat di terminal)_'
          : '✖ Terjadi kendala sementara pada Agentic AI. Silakan cek log terminal untuk detailnya.',
        toolsUsed: [...budget.toolsExecuted]
      };
    } finally {
      clearTimeout(timeoutId);
    }
  });
}
