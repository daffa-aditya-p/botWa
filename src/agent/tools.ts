import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { normalizePhoneDigits } from './auth.ts';
import {
  getRecentAgentChatMessages,
  isSafePublicUrl,
  type TurnActionBudget
} from './guard.ts';

export interface AgentBotContext {
  sock: {
    user?: { id?: string; lid?: string; name?: string };
    sendPresenceUpdate: (type: string, jid: string) => Promise<void>;
    sendMessage: (jid: string, content: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
    onWhatsApp: (...jids: string[]) => Promise<Array<{ exists?: boolean; jid?: string }>>;
    groupCreate: (subject: string, participants: string[]) => Promise<{ id: string; subject?: string }>;
    groupFetchAllParticipating: () => Promise<Record<string, Record<string, unknown>>>;
    groupMetadata: (jid: string) => Promise<Record<string, unknown>>;
    groupParticipantsUpdate: (jid: string, participants: string[], action: string) => Promise<unknown>;
    groupSettingUpdate: (jid: string, setting: string) => Promise<void>;
    groupUpdateSubject: (jid: string, subject: string) => Promise<void>;
    groupUpdateDescription: (jid: string, description: string) => Promise<void>;
    groupJoinApprovalMode: (jid: string, mode: string) => Promise<void>;
    groupInviteCode: (jid: string) => Promise<string>;
    groupRevokeInvite: (jid: string) => Promise<string>;
    groupAcceptInvite: (code: string) => Promise<string | undefined>;
  };
  chatJid: string;
  callerJid: string;
  callerDigits: string;
  isGroup: boolean;
  ownerNumbers: string[];
  groupCache: {
    get: (key: string) => Record<string, unknown> | undefined;
    set: (key: string, val: unknown) => void;
    del: (key: string) => void;
  };
  randomDelay: (min?: number, max?: number) => Promise<void>;
  listChannels: (sock: unknown) => Promise<Array<{ id: string; name: string; role: string; subscribers: number }>>;
  resolveChannelTarget: (sock: unknown, targetInput: string) => Promise<{ id: string; name: string }>;
  publishChannelPost: (sock: unknown, jid: string, content: Record<string, unknown>) => Promise<unknown>;
  publishChannelStatus: (sock: unknown, jid: string, content: Record<string, unknown>) => Promise<unknown>;
  getGroupSettings: (groupJid: string) => Record<string, unknown>;
  updateGroupSetting: (groupJid: string, key: string, value: unknown) => Record<string, unknown>;
  addDashboardLog: (type: string, message: string) => void;
  geminiApiKey?: string;
  budget: TurnActionBudget;
}

function toUserJid(input: string): string {
  const trimmed = input.trim();
  if (trimmed.includes('@')) return trimmed;
  const digits = normalizePhoneDigits(trimmed);
  return digits ? `${digits}@s.whatsapp.net` : '';
}

function resolveGroupOrChatJid(input: string | undefined, fallbackChatJid: string): string {
  const trimmed = (input || '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'current' || trimmed.toLowerCase() === 'ini') {
    return fallbackChatJid;
  }
  if (trimmed.endsWith('@g.us') || trimmed.endsWith('@s.whatsapp.net')) return trimmed;
  return `${trimmed}@g.us`;
}

function decodeXmlEntities(text: string = ''): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml: string, limit = 5): Array<{ title: string; url: string; snippet: string; pubDate?: string }> {
  const items: Array<{ title: string; url: string; snippet: string; pubDate?: string }> = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    if (items.length >= limit) break;
    const block = m[1];
    const title = decodeXmlEntities(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
    const link = decodeXmlEntities(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '');
    const desc = decodeXmlEntities(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '');
    const pubDate = decodeXmlEntities(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '');
    if (title || link) {
      items.push({ title, url: link, snippet: desc.slice(0, 260), ...(pubDate ? { pubDate } : {}) });
    }
  }
  return items;
}

export async function performMultiSourceWebSearch(
  query: string,
  geminiApiKey?: string,
  maxResults = 6
): Promise<{
  ok: boolean;
  source: string;
  summary?: string;
  results: Array<{ title: string; url: string; snippet: string; pubDate?: string }>;
  error?: string;
}> {
  // 1. Coba Google Search Grounding via Gemini API jika API key tersedia
  if (geminiApiKey?.trim()) {
    for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiApiKey.trim())}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: query }] }],
              tools: [{ google_search: {} }]
            }),
            signal: controller.signal
          }
        );
        clearTimeout(timer);
        const data = (await res.json()) as {
          error?: { message?: string };
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
            groundingMetadata?: {
              groundingChunks?: Array<{ web?: { title?: string; uri?: string } }>;
            };
          }>;
        };
        if (res.ok && !data.error && data.candidates?.[0]) {
          const cand = data.candidates[0];
          const summary = (cand.content?.parts || [])
            .map((p) => p.text || '')
            .join('\n')
            .trim();
          const chunks = cand.groundingMetadata?.groundingChunks || [];
          const results = chunks
            .filter((c) => c.web?.uri)
            .slice(0, maxResults)
            .map((c) => ({
              title: c.web?.title || 'Sumber Web',
              url: c.web?.uri || '',
              snippet: ''
            }));
          if (summary || results.length) {
            return { ok: true, source: `google_search:${model}`, summary, results };
          }
        }
      } catch {
        // Lanjut ke fallback berikutnya
      }
    }
  }

  // 2. Fallback Multi-Source (Bing Web RSS + Google News RSS ID + Wikipedia ID)
  const encoded = encodeURIComponent(query);
  const fetchWithTimeout = async (url: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const r = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'NexusBot-ADK-Agent/1.0' }
      });
      return r.ok ? r.text() : '';
    } finally {
      clearTimeout(timer);
    }
  };

  const [bingXml, gnewsXml, wikiRaw] = await Promise.allSettled([
    fetchWithTimeout(`https://www.bing.com/search?format=rss&q=${encoded}`),
    fetchWithTimeout(`https://news.google.com/rss/search?q=${encoded}&hl=id&gl=ID&ceid=ID:id`),
    fetchWithTimeout(`https://id.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=3&format=json`)
  ]);

  const results: Array<{ title: string; url: string; snippet: string; pubDate?: string }> = [];

  if (bingXml.status === 'fulfilled' && bingXml.value) {
    results.push(...parseRssItems(bingXml.value, 4));
  }
  if (gnewsXml.status === 'fulfilled' && gnewsXml.value) {
    results.push(...parseRssItems(gnewsXml.value, 4));
  }
  if (wikiRaw.status === 'fulfilled' && wikiRaw.value) {
    try {
      const wikiJson = JSON.parse(wikiRaw.value) as {
        query?: { search?: Array<{ title?: string; snippet?: string }> };
      };
      for (const item of wikiJson.query?.search || []) {
        if (item.title) {
          results.push({
            title: `${item.title} - Wikipedia`,
            url: `https://id.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
            snippet: decodeXmlEntities(item.snippet || '')
          });
        }
      }
    } catch {
      // Abaikan error parsing wiki
    }
  }

  const deduped = results.slice(0, maxResults);
  if (!deduped.length) {
    return { ok: false, source: 'fallback', results: [], error: 'Tidak ditemukan hasil pencarian web.' };
  }
  return { ok: true, source: 'web_rss_wikipedia', results: deduped };
}

function isBotSelfIdentifier(ctx: AgentBotContext, value: unknown): boolean {
  const botDigits = normalizePhoneDigits(ctx.sock.user?.id || '');
  const botLidDigits = normalizePhoneDigits(ctx.sock.user?.lid || '');
  const checkDigits = (raw: unknown): boolean => {
    const d = normalizePhoneDigits(String(raw || ''));
    return Boolean(d && ((botDigits && d === botDigits) || (botLidDigits && d === botLidDigits)));
  };
  if (value && typeof value === 'object') {
    const p = value as Record<string, unknown>;
    return [p.id, p.jid, p.phoneNumber, p.lid].some(checkDigits);
  }
  return checkDigits(value);
}

async function humanTypingJitter(ctx: AgentBotContext, targetJid: string): Promise<void> {
  try {
    await ctx.sock.sendPresenceUpdate('composing', targetJid);
    await ctx.randomDelay(1000, 2200);
    await ctx.sock.sendPresenceUpdate('paused', targetJid);
  } catch {
    await ctx.randomDelay(800, 1400);
  }
}

export function createWhatsAppAgentTools(ctx: AgentBotContext): FunctionTool<any>[] {
  const checkNumberTool = new FunctionTool({
    name: 'check_whatsapp_number',
    description: 'Cek apakah sebuah nomor telepon terdaftar di WhatsApp sebelum mengirim pesan atau membuat grup.',
    parameters: z.object({
      phone: z.string().min(6).describe('Nomor telepon target, misal 08123456789 atau 628123456789')
    }),
    execute: async ({ phone }) => {
      ctx.budget.recordReadTool('check_whatsapp_number');
      const jid = toUserJid(phone);
      if (!jid) return { ok: false, error: 'Nomor tidak valid.' };
      try {
        const res = await ctx.sock.onWhatsApp(jid);
        const match = res?.[0];
        return {
          ok: true,
          exists: Boolean(match?.exists),
          jid: match?.jid || jid
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const sendMessageTool = new FunctionTool({
    name: 'send_whatsapp_message',
    description: 'Kirim pesan teks WhatsApp ke nomor pribadi atau ke JID grup tertentu dengan proteksi Anti-Ban (verifikasi nomor + typing jitter).',
    parameters: z.object({
      target: z.string().min(3).describe('Nomor WA (08xxx / 628xxx), JID grup (xxx@g.us), atau "current" untuk chat saat ini.'),
      message: z.string().min(1).max(3000).describe('Isi pesan teks yang akan dikirim.')
    }),
    execute: async ({ target, message }) => {
      const targetJid =
        target.toLowerCase() === 'current'
          ? ctx.chatJid
          : target.includes('@')
          ? target.trim()
          : toUserJid(target);

      if (!targetJid) return { ok: false, error: 'Target nomor/JID tidak valid.' };

      const botDigits = normalizePhoneDigits(ctx.sock.user?.id || '');
      if (!targetJid.endsWith('@g.us') && botDigits && normalizePhoneDigits(targetJid) === botDigits) {
        return { ok: false, error: 'Anti-Loop: Tidak boleh mengirim pesan ke nomor bot sendiri.' };
      }

      const guard = ctx.budget.consumeMutation('send_whatsapp_message');
      if (!guard.ok) return guard;

      try {
        let finalJid = targetJid;
        if (!targetJid.endsWith('@g.us') && !targetJid.endsWith('@newsletter')) {
          const check = await ctx.sock.onWhatsApp(targetJid);
          if (!check?.[0]?.exists) {
            return { ok: false, error: `Nomor ${target} tidak terdaftar di WhatsApp.` };
          }
          finalJid = check[0].jid || targetJid;
        }

        await humanTypingJitter(ctx, finalJid);
        await ctx.sock.sendMessage(finalJid, { text: message });
        ctx.addDashboardLog('AGENT', `Kirim pesan ke ${finalJid.split('@')[0]}`);
        return { ok: true, sentTo: finalJid, preview: message.slice(0, 120) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const getRecentChatTool = new FunctionTool({
    name: 'get_recent_chat_context',
    description: 'Ambil ringkasan pesan-pesan terbaru dari chat saat ini atau JID chat tertentu.',
    parameters: z.object({
      chatJid: z.string().optional().describe('JID chat target, kosongkan untuk chat saat ini.'),
      limit: z.number().int().min(1).max(30).optional().describe('Jumlah pesan terbaru yang diambil (default 15).')
    }),
    execute: async ({ chatJid, limit }) => {
      ctx.budget.recordReadTool('get_recent_chat_context');
      const target = chatJid?.trim() || ctx.chatJid;
      const entries = getRecentAgentChatMessages(target, limit || 15);
      return {
        ok: true,
        chatJid: target,
        count: entries.length,
        messages: entries.map((e) => ({
          sender: e.pushName,
          text: e.text,
          time: new Date(e.timestamp).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })
        }))
      };
    }
  });

  const postStatusTool = new FunctionTool({
    name: 'post_whatsapp_status_text',
    description: 'Buat/posting Status WhatsApp (SW / Story) berupa teks dengan warna latar opsional. Terlindungi cooldown Anti-Ban 30 detik.',
    parameters: z.object({
      text: z.string().min(1).max(700).describe('Teks Status WhatsApp (SW).'),
      backgroundColor: z
        .string()
        .regex(/^#[0-9A-Fa-f]{6}$/)
        .optional()
        .describe('Warna latar hex 6 digit, misal #1E293B atau #0F766E.'),
      audiencePhones: z
        .array(z.string())
        .max(40)
        .optional()
        .describe('Daftar nomor tambahan yang bisa melihat SW (opsional; default owner + pemanggil).')
    }),
    execute: async ({ text, backgroundColor, audiencePhones }) => {
      const guard = ctx.budget.consumeMutation('post_whatsapp_status_text', true);
      if (!guard.ok) return guard;

      try {
        const jidSet = new Set<string>();
        for (const num of ctx.ownerNumbers) {
          const j = toUserJid(num);
          if (j) jidSet.add(j);
        }
        if (ctx.callerDigits) jidSet.add(`${ctx.callerDigits}@s.whatsapp.net`);
        for (const p of audiencePhones || []) {
          const j = toUserJid(p);
          if (j) jidSet.add(j);
        }

        const statusJidList = Array.from(jidSet).slice(0, 50);
        if (!statusJidList.length) {
          return { ok: false, error: 'Tidak ada daftar penerima statusJidList yang valid.' };
        }

        await ctx.randomDelay(1000, 1800);
        await ctx.sock.sendMessage(
          'status@broadcast',
          {
            text,
            backgroundColor: backgroundColor || '#0F172A',
            font: 1
          },
          { statusJidList }
        );
        ctx.addDashboardLog('AGENT', `Posting Status WA (${statusJidList.length} kontak)`);
        return {
          ok: true,
          statusPosted: true,
          audienceCount: statusJidList.length,
          text: text.slice(0, 120)
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const listChannelsTool = new FunctionTool({
    name: 'list_whatsapp_channels',
    description: 'Daftar semua Saluran WhatsApp (Channel / Newsletter) yang diikuti atau dimiliki bot.',
    parameters: z.object({}),
    execute: async () => {
      ctx.budget.recordReadTool('list_whatsapp_channels');
      try {
        const channels = await ctx.listChannels(ctx.sock);
        return { ok: true, count: channels.length, channels };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const postToChannelTool = new FunctionTool({
    name: 'post_to_channel',
    description: 'Kirim postingan feed atau status ke Saluran WhatsApp (Channel) menggunakan JID atau link saluran.',
    parameters: z.object({
      channelTarget: z.string().min(3).describe('JID saluran (xxx@newsletter) atau link saluran WhatsApp.'),
      text: z.string().min(1).max(3000).describe('Teks postingan saluran.'),
      mode: z.enum(['post', 'status']).optional().describe('"post" untuk feed biasa (default), "status" untuk status saluran.')
    }),
    execute: async ({ channelTarget, text, mode }) => {
      const guard = ctx.budget.consumeMutation('post_to_channel');
      if (!guard.ok) return guard;
      try {
        const resolved = await ctx.resolveChannelTarget(ctx.sock, channelTarget);
        if (mode === 'status') {
          await ctx.publishChannelStatus(ctx.sock, resolved.id, { text });
        } else {
          await ctx.publishChannelPost(ctx.sock, resolved.id, { text });
        }
        ctx.addDashboardLog('AGENT', `Post ke saluran ${resolved.name} (${mode || 'post'})`);
        return { ok: true, channelId: resolved.id, channelName: resolved.name, mode: mode || 'post' };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const createGroupTool = new FunctionTool({
    name: 'create_whatsapp_group',
    description: 'Buat grup WhatsApp baru dengan nama tertentu dan daftar nomor peserta awal (maksimal 10 peserta awal untuk Anti-Ban).',
    parameters: z.object({
      subject: z.string().min(1).max(100).describe('Nama/judul grup baru.'),
      participants: z.array(z.string()).min(1).max(10).describe('Daftar nomor WA peserta awal (08xxx / 628xxx).')
    }),
    execute: async ({ subject, participants }) => {
      const guard = ctx.budget.consumeMutation('create_whatsapp_group');
      if (!guard.ok) return guard;

      try {
        const validJids: string[] = [];
        for (const raw of participants) {
          const jid = toUserJid(raw);
          if (!jid) continue;
          const res = await ctx.sock.onWhatsApp(jid);
          if (res?.[0]?.exists && res[0].jid) {
            validJids.push(res[0].jid);
          }
        }
        if (!validJids.length) {
          return { ok: false, error: 'Tidak ada nomor peserta yang valid/terdaftar di WhatsApp.' };
        }

        await ctx.randomDelay(1200, 2200);
        const created = await ctx.sock.groupCreate(subject, validJids);
        let inviteLink = '';
        try {
          const code = await ctx.sock.groupInviteCode(created.id);
          if (code) inviteLink = `https://chat.whatsapp.com/${code}`;
        } catch {
          // Abaikan jika gagal mengambil invite link langsung
        }
        ctx.addDashboardLog('AGENT', `Grup dibuat: ${subject} (${created.id})`);
        return {
          ok: true,
          groupJid: created.id,
          subject: created.subject || subject,
          addedParticipants: validJids,
          inviteLink
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const listGroupsTool = new FunctionTool({
    name: 'list_joined_groups',
    description: 'Daftar semua grup WhatsApp yang diikuti bot beserta JID, jumlah member, dan status apakah bot menjadi admin.',
    parameters: z.object({}),
    execute: async () => {
      ctx.budget.recordReadTool('list_joined_groups');
      try {
        const all = await ctx.sock.groupFetchAllParticipating();
        const botDigits = normalizePhoneDigits(ctx.sock.user?.id || '');
        const botLidDigits = normalizePhoneDigits(ctx.sock.user?.lid || '');
        const groups = Object.values(all || {}).map((g) => {
          const participants = (g.participants as Array<Record<string, unknown>>) || [];
          const isBotAdmin = participants.some((p) => {
            const ids = [p.id, p.jid, p.phoneNumber, p.lid].filter(Boolean).map((v) => normalizePhoneDigits(String(v)));
            const match = ids.includes(botDigits) || (botLidDigits && ids.includes(botLidDigits));
            return match && (p.admin === 'admin' || p.admin === 'superadmin');
          });
          return {
            jid: String(g.id || ''),
            subject: String(g.subject || 'Tanpa Nama'),
            memberCount: participants.length,
            isBotAdmin
          };
        });
        return { ok: true, count: groups.length, groups };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const getGroupDetailsTool = new FunctionTool({
    name: 'get_group_details',
    description: 'Lihat detail grup (nama, deskripsi, jumlah admin/member, dan pengaturan auto-moderation).',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup (xxx@g.us) atau "current" untuk grup saat ini.')
    }),
    execute: async ({ groupJid }) => {
      ctx.budget.recordReadTool('get_group_details');
      const target = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!target.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };
      try {
        const meta = await ctx.sock.groupMetadata(target);
        ctx.groupCache.set(target, meta);
        const participants = (meta.participants as Array<Record<string, unknown>>) || [];
        return {
          ok: true,
          jid: target,
          subject: meta.subject,
          desc: meta.desc || '',
          memberCount: participants.length,
          adminCount: participants.filter((p) => p.admin).length,
          restrict: Boolean(meta.restrict),
          announce: Boolean(meta.announce),
          joinApprovalMode: Boolean(meta.joinApprovalMode),
          autoMod: ctx.getGroupSettings(target)
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const manageGroupMembersTool = new FunctionTool({
    name: 'manage_group_members',
    description: 'Tambah, keluarkan (kick), jadikan admin (promote), atau copot admin (demote) anggota di sebuah grup (otomatis melindungi bot agar tidak meng-kick/demote diri sendiri). Bot harus admin grup.',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup atau "current".'),
      action: z.enum(['add', 'remove', 'promote', 'demote']).describe('Aksi terhadap anggota grup.'),
      targets: z.array(z.string()).min(1).max(15).describe('Daftar nomor WA atau JID target (jangan masukkan JID bot sendiri).')
    }),
    execute: async ({ groupJid, action, targets }) => {
      const targetGroup = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!targetGroup.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };

      const rawJids = targets.map(toUserJid).filter(Boolean);
      const filteredJids = rawJids.filter((jid) => !isBotSelfIdentifier(ctx, jid));
      if (!filteredJids.length) {
        return {
          ok: false,
          error: 'Aksi dibatalkan: bot tidak boleh meng-kick, men-demote, atau memodifikasi dirinya sendiri.'
        };
      }

      const guard = ctx.budget.consumeMutation('manage_group_members');
      if (!guard.ok) return guard;

      try {
        await ctx.randomDelay(1000, 1800);
        const res = await ctx.sock.groupParticipantsUpdate(targetGroup, filteredJids, action);
        ctx.groupCache.del(targetGroup);
        ctx.addDashboardLog('AGENT', `Group ${action} pada ${filteredJids.length} user di ${targetGroup.split('@')[0]}`);
        return { ok: true, groupJid: targetGroup, action, targets: filteredJids, result: res };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const updateGroupSettingsTool = new FunctionTool({
    name: 'update_group_settings',
    description: 'Ubah pengaturan grup: buka/tutup chat, kunci/buka edit info, ubah nama grup, ubah deskripsi, atau aktif/matikan mode persetujuan masuk.',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup atau "current".'),
      chatMode: z.enum(['open', 'close']).optional().describe('open = semua member bisa chat, close = hanya admin.'),
      lockInfo: z.boolean().optional().describe('true = hanya admin bisa ubah info grup.'),
      subject: z.string().min(1).max(100).optional().describe('Nama grup baru.'),
      description: z.string().max(1500).optional().describe('Deskripsi grup baru.'),
      joinApproval: z.boolean().optional().describe('true = wajib ACC admin untuk masuk grup.')
    }),
    execute: async ({ groupJid, chatMode, lockInfo, subject, description, joinApproval }) => {
      const targetGroup = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!targetGroup.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };

      const guard = ctx.budget.consumeMutation('update_group_settings');
      if (!guard.ok) return guard;

      const applied: string[] = [];
      try {
        if (chatMode === 'open') {
          await ctx.sock.groupSettingUpdate(targetGroup, 'not_announcement');
          applied.push('chat=open');
        } else if (chatMode === 'close') {
          await ctx.sock.groupSettingUpdate(targetGroup, 'announcement');
          applied.push('chat=close');
        }
        if (typeof lockInfo === 'boolean') {
          await ctx.sock.groupSettingUpdate(targetGroup, lockInfo ? 'locked' : 'unlocked');
          applied.push(`lockInfo=${lockInfo}`);
        }
        if (subject) {
          await ctx.sock.groupUpdateSubject(targetGroup, subject);
          applied.push('subject_updated');
        }
        if (typeof description === 'string') {
          await ctx.sock.groupUpdateDescription(targetGroup, description);
          applied.push('description_updated');
        }
        if (typeof joinApproval === 'boolean') {
          await ctx.sock.groupJoinApprovalMode(targetGroup, joinApproval ? 'on' : 'off');
          applied.push(`joinApproval=${joinApproval}`);
        }
        ctx.groupCache.del(targetGroup);
        return { ok: true, groupJid: targetGroup, applied };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const manageAutoModTool = new FunctionTool({
    name: 'manage_group_automod',
    description: 'Aktifkan/nonaktifkan fitur Auto-Moderation 24/7 di sebuah grup (antilink, antitoxic, antivirtex, antitagall, antidelete, welcome, goodbye).',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup atau "current".'),
      feature: z.enum(['antilink', 'antitoxic', 'antivirtex', 'antitagall', 'antidelete', 'welcome', 'goodbye']),
      enabled: z.boolean()
    }),
    execute: async ({ groupJid, feature, enabled }) => {
      const targetGroup = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!targetGroup.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };
      ctx.budget.recordReadTool('manage_group_automod');
      const updated = ctx.updateGroupSetting(targetGroup, feature, enabled);
      return { ok: true, groupJid: targetGroup, feature, enabled: updated[feature] };
    }
  });

  const createPollOrQuizTool = new FunctionTool({
    name: 'create_group_poll_or_quiz',
    description: 'Buat Polling atau Kuis interaktif native WhatsApp di sebuah chat/grup.',
    parameters: z.object({
      targetJid: z.string().optional().describe('JID grup/chat atau "current".'),
      question: z.string().min(1).max(250).describe('Pertanyaan polling atau kuis.'),
      options: z.array(z.string().min(1)).min(2).max(12).describe('Daftar opsi pilihan (2-12).'),
      isQuiz: z.boolean().optional().describe('true untuk mode kuis (opsi pertama dianggap jawaban benar).')
    }),
    execute: async ({ targetJid, question, options, isQuiz }) => {
      const target = resolveGroupOrChatJid(targetJid, ctx.chatJid);
      const guard = ctx.budget.consumeMutation('create_group_poll_or_quiz');
      if (!guard.ok) return guard;

      try {
        await ctx.randomDelay(900, 1500);
        const pollPayload = isQuiz
          ? { name: question, values: options, selectableCount: 1, pollType: 1, correctAnswer: options[0] }
          : { name: question, values: options, selectableCount: 1 };
        await ctx.sock.sendMessage(target, { poll: pollPayload });
        return { ok: true, target, question, optionsCount: options.length, isQuiz: Boolean(isQuiz) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const groupInviteTool = new FunctionTool({
    name: 'get_or_reset_group_invite',
    description: 'Ambil atau reset link undangan grup WhatsApp.',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup atau "current".'),
      reset: z.boolean().optional().describe('true untuk mereset/revoke link lama dan membuat link baru.')
    }),
    execute: async ({ groupJid, reset }) => {
      const targetGroup = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!targetGroup.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };
      if (reset) {
        const guard = ctx.budget.consumeMutation('get_or_reset_group_invite');
        if (!guard.ok) return guard;
      } else {
        ctx.budget.recordReadTool('get_or_reset_group_invite');
      }
      try {
        const code = reset
          ? await ctx.sock.groupRevokeInvite(targetGroup)
          : await ctx.sock.groupInviteCode(targetGroup);
        return { ok: true, groupJid: targetGroup, inviteLink: `https://chat.whatsapp.com/${code}` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const joinGroupByLinkTool = new FunctionTool({
    name: 'join_whatsapp_group_by_link',
    description: 'Masuk ke grup WhatsApp menggunakan link undangan (https://chat.whatsapp.com/...) atau kode undangan, lalu mengembalikan JID grup dan daftar anggotanya.',
    parameters: z.object({
      inviteLink: z.string().min(6).describe('URL link grup WA (https://chat.whatsapp.com/xxxx) atau kode undangan grup.')
    }),
    execute: async ({ inviteLink }) => {
      const match = inviteLink.trim().match(/(?:https?:\/\/)?(?:chat\.whatsapp\.com\/)?([A-Za-z0-9]{15,30})/i);
      const code = match?.[1];
      if (!code) {
        return { ok: false, error: 'Link atau kode undangan grup WhatsApp tidak valid.' };
      }

      const guard = ctx.budget.consumeMutation('join_whatsapp_group_by_link');
      if (!guard.ok) return guard;

      try {
        await ctx.randomDelay(1200, 2200);
        const joinedJid = await ctx.sock.groupAcceptInvite(code);
        if (!joinedJid) {
          return {
            ok: true,
            pendingApproval: true,
            message: 'Permintaan bergabung telah dikirim (grup menggunakan mode persetujuan admin).'
          };
        }

        let subject = '';
        let members: Array<{ jid: string; id: string; admin: string | null }> = [];
        try {
          const meta = await ctx.sock.groupMetadata(joinedJid);
          ctx.groupCache.set(joinedJid, meta);
          subject = String(meta.subject || '');
          const participants = (meta.participants as Array<Record<string, unknown>>) || [];
          members = participants.map((p) => ({
            jid: String(p.id || p.jid || ''),
            id: normalizePhoneDigits(String(p.phoneNumber || p.id || p.jid || '')),
            admin: p.admin ? String(p.admin) : null
          }));
        } catch {
          // Abaikan jika metadata butuh jeda sesaat setelah join
        }

        ctx.addDashboardLog('AGENT', `Bot bergabung ke grup ${subject || joinedJid}`);
        return {
          ok: true,
          groupJid: joinedJid,
          subject,
          memberCount: members.length,
          members
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const getGroupMembersTool = new FunctionTool({
    name: 'get_group_members',
    description: 'Lihat daftar lengkap anggota di sebuah grup WhatsApp beserta JID, nama, status admin, dan penanda isSelfBot.',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup (xxx@g.us) atau "current" untuk grup saat ini.')
    }),
    execute: async ({ groupJid }) => {
      ctx.budget.recordReadTool('get_group_members');
      const target = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!target.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };
      try {
        const meta = await ctx.sock.groupMetadata(target);
        ctx.groupCache.set(target, meta);
        const participants = (meta.participants as Array<Record<string, unknown>>) || [];
        const members = participants.map((p) => ({
          jid: String(p.id || p.jid || ''),
          id: normalizePhoneDigits(String(p.phoneNumber || p.id || p.jid || '')),
          name: String(p.notify || p.name || ''),
          admin: p.admin ? String(p.admin) : null,
          isSelfBot: isBotSelfIdentifier(ctx, p)
        }));
        return {
          ok: true,
          groupJid: target,
          subject: String(meta.subject || ''),
          memberCount: members.length,
          members
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const sendGroupMentionTool = new FunctionTool({
    name: 'send_group_mention_message',
    description: 'Kirim pesan ke grup WhatsApp sambil men-tag (mention) semua anggota, hanya admin, atau anggota tertentu (otomatis melewati JID bot sendiri).',
    parameters: z.object({
      groupJid: z.string().optional().describe('JID grup (xxx@g.us) atau "current".'),
      message: z.string().min(1).max(2500).describe('Isi pesan yang akan dikirim ke grup.'),
      mentionMode: z.enum(['all', 'admins', 'specific']).optional().describe('"all" = tag semua member selain bot (default), "admins" = tag admin selain bot, "specific" = tag target tertentu.'),
      targetJids: z.array(z.string()).optional().describe('Daftar JID, nomor WA, atau nama anggota jika mentionMode="specific".'),
      showTagsInText: z.boolean().optional().describe('true = tampilkan @nomor di teks pesan (default true), false = hidetag senyap.')
    }),
    execute: async ({ groupJid, message, mentionMode = 'all', targetJids = [], showTagsInText = true }) => {
      const target = resolveGroupOrChatJid(groupJid, ctx.chatJid);
      if (!target.endsWith('@g.us')) return { ok: false, error: 'Target bukan grup WhatsApp.' };

      try {
        const meta = await ctx.sock.groupMetadata(target);
        ctx.groupCache.set(target, meta);
        const participants = ((meta.participants as Array<Record<string, unknown>>) || [])
          .filter((p) => !isBotSelfIdentifier(ctx, p));

        let mentions: string[] = [];
        if (mentionMode === 'specific') {
          for (const rawTarget of targetJids) {
            const needle = rawTarget.trim().toLowerCase();
            if (!needle) continue;
            const needleDigits = normalizePhoneDigits(rawTarget);
            const matched = participants.find((p) => {
              const pIds = [p.id, p.jid, p.phoneNumber, p.lid].filter(Boolean).map((v) => String(v));
              if (pIds.some((id) => id.toLowerCase() === needle)) return true;
              if (needleDigits && pIds.some((id) => normalizePhoneDigits(id) === needleDigits)) return true;
              const pName = String(p.notify || p.name || '').toLowerCase();
              return Boolean(pName && pName.includes(needle));
            });
            if (matched) {
              const mJid = String(matched.id || matched.jid || '');
              if (mJid && !mentions.includes(mJid)) mentions.push(mJid);
            } else if (needleDigits && !isBotSelfIdentifier(ctx, needleDigits)) {
              const fallbackJid = toUserJid(rawTarget);
              if (fallbackJid && !mentions.includes(fallbackJid)) mentions.push(fallbackJid);
            }
          }
          if (!mentions.length) {
            return {
              ok: false,
              error: 'Target anggota tidak ditemukan di grup (atau merujuk ke bot sendiri). Panggil get_group_members untuk melihat JID/nomor anggota yang valid.'
            };
          }
        } else {
          mentions = participants
            .filter((p) => (mentionMode === 'admins' ? Boolean(p.admin) : true))
            .map((p) => String(p.id || p.jid || ''))
            .filter(Boolean);
        }

        const guard = ctx.budget.consumeMutation('send_group_mention_message');
        if (!guard.ok) return guard;

        const tagLines = showTagsInText && mentions.length
          ? `\n\n${mentions.map((j) => `@${normalizePhoneDigits(j)}`).join(' ')}`
          : '';
        const finalText = `${message}${tagLines}`;

        await humanTypingJitter(ctx, target);
        await ctx.sock.sendMessage(target, { text: finalText, mentions });
        ctx.addDashboardLog('AGENT', `Kirim pesan tag ${mentions.length} member di ${target.split('@')[0]}`);
        return {
          ok: true,
          groupJid: target,
          mentionMode,
          mentionedCount: mentions.length,
          mentions
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  const systemStatusTool = new FunctionTool({
    name: 'get_bot_system_status',
    description: 'Ambil info status server bot (uptime, penggunaan RAM, waktu Jakarta saat ini, nomor bot).',
    parameters: z.object({}),
    execute: async () => {
      ctx.budget.recordReadTool('get_bot_system_status');
      const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(2);
      const uptimeSec = Math.floor(process.uptime());
      return {
        ok: true,
        botNumber: normalizePhoneDigits(ctx.sock.user?.id || ''),
        botName: ctx.sock.user?.name || 'NexusBot',
        ramMb: Number(memMb),
        uptimeSeconds: uptimeSec,
        jakartaTime: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
      };
    }
  });

  const webSearchTool = new FunctionTool({
    name: 'web_search',
    description: 'Cari informasi terbaru di internet (Google Search Grounding / Berita / Web / Wikipedia) untuk menjawab pertanyaan terkini seperti kurs, berita, cuaca, atau fakta terbaru.',
    parameters: z.object({
      query: z.string().min(2).describe('Kata kunci pencarian web.'),
      maxResults: z.number().int().min(1).max(10).optional().describe('Jumlah maksimal hasil (default 6).')
    }),
    execute: async ({ query, maxResults }) => {
      ctx.budget.recordReadTool('web_search');
      return performMultiSourceWebSearch(query, ctx.geminiApiKey, maxResults || 6);
    }
  });

  const webFetchTool = new FunctionTool({
    name: 'web_fetch_summary',
    description: 'Ambil cuplikan teks dari URL HTTPS publik (dengan proteksi anti-SSRF) untuk diringkas atau dianalisis.',
    parameters: z.object({
      url: z.string().url().describe('URL halaman web publik (http/https).')
    }),
    execute: async ({ url }) => {
      ctx.budget.recordReadTool('web_fetch_summary');
      const safety = isSafePublicUrl(url);
      if (!safety.safe) return { ok: false, error: safety.reason };

      try {
        let currentUrl = url;
        let res: Response | null = null;
        for (let hop = 0; hop <= 3; hop++) {
          const hopSafety = isSafePublicUrl(currentUrl);
          if (!hopSafety.safe) {
            return { ok: false, error: hopSafety.reason || 'Redirect ke URL tidak aman diblokir.' };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          res = await fetch(currentUrl, {
            signal: controller.signal,
            redirect: 'manual',
            headers: { 'User-Agent': 'NexusBot-ADK-Agent/1.0' }
          });
          clearTimeout(timer);

          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get('location');
            if (!loc) break;
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
          }
          break;
        }

        if (!res) return { ok: false, error: 'Gagal memuat URL.' };
        if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
        const raw = await res.text();
        const textOnly = raw
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 6000);
        return { ok: true, url: currentUrl, excerpt: textOnly };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  });

  return [
    checkNumberTool,
    sendMessageTool,
    getRecentChatTool,
    postStatusTool,
    listChannelsTool,
    postToChannelTool,
    createGroupTool,
    listGroupsTool,
    getGroupDetailsTool,
    manageGroupMembersTool,
    updateGroupSettingsTool,
    manageAutoModTool,
    createPollOrQuizTool,
    groupInviteTool,
    joinGroupByLinkTool,
    getGroupMembersTool,
    sendGroupMentionTool,
    systemStatusTool,
    webSearchTool,
    webFetchTool
  ];
}
