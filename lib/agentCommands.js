import { config } from '../config.js';
import { safeReply, groupCache, randomDelay } from './antiBan.js';
import { addDashboardLog, incrementMetric } from './dashboard.js';
import {
  isOwner,
  listChannels,
  resolveChannelTarget,
  publishChannelPost,
  publishChannelStatus
} from './channel.js';
import { getGroupSettings, updateGroupSetting, bareJidId } from './groupManager.js';
import {
  getAgentConfig,
  resolveGeminiApiKey,
  setAgentApiKey,
  setAgentModel,
  allowAgentUser,
  revokeAgentUser,
  isAgentAuthorized
} from '../src/agent/auth.ts';
import {
  getReportTargets,
  isReportTargetEnabled,
  enableReportTarget,
  disableReportTarget
} from './reportAgent.js';

function resolveTargetIdentifier(m, msgContent, args) {
  const ctx =
    msgContent?.extendedTextMessage?.contextInfo ||
    msgContent?.imageMessage?.contextInfo ||
    msgContent?.videoMessage?.contextInfo;

  if (ctx?.mentionedJid?.length) return ctx.mentionedJid[0];
  if (ctx?.participant) return ctx.participant;
  if (args[0]) return args[0];
  return '';
}

/**
 * Menangani seluruh perintah Agentic AI berbasis Google ADK (@google/adk).
 * Mengembalikan true jika command ditangani, false jika bukan perintah agent.
 */
export async function handleAgentCommand({
  sock,
  senderJid,
  isGroup,
  m,
  msgContent,
  command,
  args,
  roles,
  pushName
}) {
  const auth = isAgentAuthorized(senderJid, m, sock, isOwner);

  switch (command) {
    case 'ai':
    case 'agent': {
      if (!auth.authorized) {
        await safeReply(
          sock,
          senderJid,
          { text: '🔒 *Akses Ditolak:* Fitur *Agentic AI* hanya dapat digunakan oleh *Owner Bot* atau nomor yang diizinkan Owner.' },
          m
        );
        return true;
      }

      const prompt = args.join(' ').trim();
      if (!prompt) {
        const cfg = getAgentConfig();
        const hasKey = Boolean(resolveGeminiApiKey(config.agent?.apiKey));
        await safeReply(
          sock,
          senderJid,
          {
            text:
              `🤖 *NEXUSBOT AGENTIC AI (Google ADK)*\n\n` +
              `• *Model:* ${cfg.model}\n` +
              `• *API Key:* ${hasKey ? 'Terpasang ✅' : 'Belum diatur ⚠️'}\n` +
              `• *Status Akses:* ${auth.isOwner ? 'Owner Bot 👑' : 'User Terotorisasi ✅'}\n\n` +
              `*Contoh Perintah Agentic:*\n` +
              `• *${config.prefix}ai* kirim pesan ke 08123456789 bilang rapat mulai jam 8\n` +
              `• *${config.prefix}ai* buatkan status wa teks semangat pagi\n` +
              `• *${config.prefix}ai* buatkan grup Project Alpha dengan 08123456789\n` +
              `• *${config.prefix}ai* cek daftar grup lalu buat polling makan siang di grup ini\n` +
              `• *${config.prefix}airesetsession* (reset memori percakapan AI)`
          },
          m
        );
        return true;
      }

      try {
        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
        const { runAgentPrompt } = await import('../src/agent/index.ts');

        const result = await runAgentPrompt({
          prompt,
          userId: auth.actorDigits || bareJidId(senderJid),
          pushName,
          isOwner: auth.isOwner,
          apiKeyOverride: config.agent?.apiKey,
          groqApiKeyOverride: config.agent?.groqApiKey,
          botCtx: {
            sock,
            chatJid: senderJid,
            callerJid: m?.key?.participantAlt || m?.key?.participant || senderJid,
            callerDigits: auth.actorDigits,
            isGroup,
            ownerNumbers: config.ownerNumber || [],
            groupCache,
            randomDelay,
            listChannels,
            resolveChannelTarget,
            publishChannelPost,
            publishChannelStatus,
            getGroupSettings,
            updateGroupSetting,
            addDashboardLog
          }
        });

        const uniqueTools = [...new Set(result.toolsUsed || [])];
        const footer = uniqueTools.length
          ? `\n\n_⚙️ ADK Tools: ${uniqueTools.join(', ')}_`
          : '';

        await safeReply(sock, senderJid, { text: `${result.text}${footer}` }, m);
        incrementMetric('totalNLP');
        addDashboardLog('AGENT', `Agentic AI dijalankan oleh ${auth.actorDigits} (${uniqueTools.length} tool)`);
      } catch (err) {
        await safeReply(
          sock,
          senderJid,
          { text: `✖ Gagal menjalankan Agentic AI: ${err?.message || err}` },
          m
        );
      }
      return true;
    }

    case 'airesetsession': {
      if (!auth.authorized) {
        await safeReply(sock, senderJid, { text: '🔒 Akses ditolak.' }, m);
        return true;
      }
      const { resetUserAgentSession } = await import('../src/agent/index.ts');
      await resetUserAgentSession(auth.actorDigits || bareJidId(senderJid));
      await safeReply(sock, senderJid, { text: '🧹 Memori sesi *Agentic AI* Anda telah di-reset.' }, m);
      return true;
    }

    case 'aiallow': {
      if (!auth.isOwner) {
        await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot*!' }, m);
        return true;
      }
      const target = resolveTargetIdentifier(m, msgContent, args);
      if (!target) {
        await safeReply(
          sock,
          senderJid,
          { text: `Gunakan: *${config.prefix}aiallow <nomor / @mention / reply>*` },
          m
        );
        return true;
      }
      const res = allowAgentUser(target);
      if (!res.digits) {
        await safeReply(sock, senderJid, { text: '✖ Nomor target tidak valid.' }, m);
        return true;
      }
      addDashboardLog('AGENT', `Akses AI diberikan ke ${res.digits}`);
      await safeReply(
        sock,
        senderJid,
        { text: `✅ Nomor *${res.digits}* kini diizinkan mengakses *Agentic AI* (${config.prefix}ai).` },
        m
      );
      return true;
    }

    case 'airevoke': {
      if (!auth.isOwner) {
        await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot*!' }, m);
        return true;
      }
      const target = resolveTargetIdentifier(m, msgContent, args);
      if (!target) {
        await safeReply(
          sock,
          senderJid,
          { text: `Gunakan: *${config.prefix}airevoke <nomor / @mention / reply>*` },
          m
        );
        return true;
      }
      const res = revokeAgentUser(target);
      addDashboardLog('AGENT', `Akses AI dicabut dari ${res.digits}`);
      await safeReply(
        sock,
        senderJid,
        {
          text: res.removed
            ? `🚫 Akses *Agentic AI* untuk nomor *${res.digits}* telah dicabut.`
            : `ℹ️ Nomor *${res.digits}* tidak ada dalam daftar izin AI.`
        },
        m
      );
      return true;
    }

    case 'ailist': {
      if (!auth.isOwner) {
        await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot*!' }, m);
        return true;
      }
      const cfg = getAgentConfig();
      const rawKey = resolveGeminiApiKey(config.agent?.apiKey);
      const maskedKey = rawKey
        ? `${rawKey.slice(0, 6)}...${rawKey.slice(-4)}`
        : 'Belum diatur';
      const userList = cfg.allowedUsers.length
        ? cfg.allowedUsers.map((u, i) => `${i + 1}. ${u}`).join('\n')
        : '_Belum ada user tambahan (hanya Owner)_';

      await safeReply(
        sock,
        senderJid,
        {
          text:
            `🤖 *KONFIGURASI AGENTIC AI (Google ADK)*\n\n` +
            `• *Model Aktif:* ${cfg.model}\n` +
            `• *Gemini API Key:* ${maskedKey}\n` +
            `• *Owner:* ${(config.ownerNumber || []).join(', ') || '-'}\n\n` +
            `*Nomor Diizinkan (${cfg.allowedUsers.length}):*\n${userList}`
        },
        m
      );
      return true;
    }

    case 'setapikey': {
      if (!auth.isOwner) {
        await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot*!' }, m);
        return true;
      }
      if (isGroup) {
        await sock.sendMessage(senderJid, { delete: m.key }).catch(() => {});
        await safeReply(
          sock,
          senderJid,
          { text: '⚠️ Demi keamanan, kirim *.setapikey* melalui *Private Chat (DM)* ke bot, bukan di dalam grup!' },
          m
        );
        return true;
      }
      const key = args[0]?.trim();
      if (!key || key.length < 15) {
        await safeReply(sock, senderJid, { text: `Format: *${config.prefix}setapikey <GEMINI_API_KEY>*` }, m);
        return true;
      }
      setAgentApiKey(key);
      addDashboardLog('AGENT', 'Gemini API Key diperbarui oleh Owner via DM');
      await safeReply(
        sock,
        senderJid,
        { text: `✅ Gemini API Key berhasil disimpan (${key.slice(0, 6)}...${key.slice(-4)}). Sekarang Anda bisa memakai *${config.prefix}ai*!` },
        m
      );
      return true;
    }

    case 'setaimodel': {
      if (!auth.isOwner) {
        await safeReply(sock, senderJid, { text: '🔒 Perintah ini khusus *Owner Bot*!' }, m);
        return true;
      }
      const model = args[0]?.trim();
      if (!model) {
        await safeReply(
          sock,
          senderJid,
          { text: `Format: *${config.prefix}setaimodel qwen/qwen3.8-27b*\nContoh lain: *gemini-2.5-flash*, *llama-3.3-70b-versatile*` },
          m
        );
        return true;
      }
      setAgentModel(model);
      addDashboardLog('AGENT', `Model ADK diubah ke ${model}`);
      await safeReply(sock, senderJid, { text: `✅ Model Agentic AI diubah ke: *${model}*` }, m);
      return true;
    }

    case 'reportagent': {
      const canManageReport = isGroup
        ? Boolean(roles?.isUserAdmin || auth.isOwner)
        : Boolean(auth.authorized);

      if (!canManageReport) {
        await safeReply(
          sock,
          senderJid,
          { text: '🔒 Perintah *.reportagent* hanya untuk *Admin Grup*, *Owner*, atau user yang diizinkan Owner.' },
          m
        );
        return true;
      }

      const sub = (args[0] || '').toLowerCase();
      const port = config.dashboard?.port || 3000;

      if (sub === 'on' || sub === 'aktif') {
        enableReportTarget(senderJid);
        addDashboardLog('REPORT', `Report Agent diaktifkan untuk ${senderJid.split('@')[0]}`);
        await safeReply(
          sock,
          senderJid,
          {
            text:
              `✅ *AGENT REPORT DIAKTIFKAN!*\n\n` +
              `Chat/grup ini ditandai sebagai penerima laporan otomatis.\n` +
              `🌐 *Endpoint:* \`POST http://localhost:${port}/api/agent-report\`\n` +
              `📦 *Format JSON:* \`{"judul": "...", "desc": "..."}\``
          },
          m
        );
        return true;
      }

      if (sub === 'off' || sub === 'mati') {
        disableReportTarget(senderJid);
        addDashboardLog('REPORT', `Report Agent dimatikan untuk ${senderJid.split('@')[0]}`);
        await safeReply(
          sock,
          senderJid,
          { text: '🔕 *AGENT REPORT DIMATIKAN* untuk chat/grup ini.' },
          m
        );
        return true;
      }

      if (sub === 'list') {
        if (!auth.isOwner) {
          await safeReply(sock, senderJid, { text: '🔒 Sub-perintah *list* khusus Owner Bot.' }, m);
          return true;
        }
        const targets = getReportTargets();
        const txt = targets.length
          ? targets.map((t, i) => `${i + 1}. \`${t}\``).join('\n')
          : '_Belum ada grup/chat yang mengaktifkan .reportagent on_';
        await safeReply(
          sock,
          senderJid,
          { text: `📋 *DAFTAR PENERIMA AGENT REPORT (${targets.length}):*\n\n${txt}` },
          m
        );
        return true;
      }

      const enabledHere = isReportTargetEnabled(senderJid);
      const total = getReportTargets().length;
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `📡 *STATUS AGENT REPORT WEBHOOK*\n\n` +
            `• *Status Chat Ini:* ${enabledHere ? '✅ AKTIF' : '❌ MATI'}\n` +
            `• *Total Penerima Aktif:* ${total} chat/grup\n` +
            `• *Endpoint:* \`POST http://localhost:${port}/api/agent-report\`\n` +
            `• *Body JSON:* \`{"judul":"Task Selesai","desc":"Detail laporan..."}\`\n\n` +
            `_Gunakan *${config.prefix}reportagent on* atau *${config.prefix}reportagent off*._`
        },
        m
      );
      return true;
    }

    default:
      return false;
  }
}
