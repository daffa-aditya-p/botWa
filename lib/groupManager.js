import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import util from 'util';
import { fileURLToPath } from 'url';
import { isToxicText } from './nlp.js';
import { groupCache, delay, randomDelay } from './antiBan.js';
import { isOwner } from './channel.js';

const execFilePromise = util.promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const settingsFile = path.join(__dirname, '..', 'session', 'group_settings.json');

const DEFAULT_GROUP_SETTINGS = {
  botEnabled: true,
  antilink: false,
  antitoxic: false,
  antivirtex: true,
  antitagall: false,
  antidelete: false,
  welcome: false,
  goodbye: false,
  welcomeText: 'Halo {user}! 👋 Selamat datang di *{group}* (Member ke-{count}). Jangan lupa baca deskripsi grup ya!',
  goodbyeText: 'Selamat jalan {user}! 👋 Semoga sukses selalu.',
  mutedUsers: [],
  warns: {}
};

// Muat konfigurasi per-grup dari disk
let groupSettingsMap = {};
try {
  if (fs.existsSync(settingsFile)) {
    groupSettingsMap = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {};
  }
} catch {
  groupSettingsMap = {};
}

function persistSettings() {
  try {
    const dir = path.dirname(settingsFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpFile = `${settingsFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmpFile, JSON.stringify(groupSettingsMap, null, 2));
    fs.renameSync(tmpFile, settingsFile);
  } catch (e) {
    console.error('[GroupSettings Save Error]:', e.message);
  }
}

export function getGroupSettings(groupJid) {
  if (!groupSettingsMap[groupJid]) {
    groupSettingsMap[groupJid] = {
      ...DEFAULT_GROUP_SETTINGS,
      mutedUsers: [],
      warns: {}
    };
  }
  const s = groupSettingsMap[groupJid];
  if (typeof s.botEnabled !== 'boolean') s.botEnabled = true;
  if (!Array.isArray(s.mutedUsers)) s.mutedUsers = [];
  if (!s.warns || typeof s.warns !== 'object') s.warns = {};
  return s;
}

export function isGroupBotEnabled(groupJid) {
  if (!groupJid?.endsWith('@g.us')) return true;
  return getGroupSettings(groupJid).botEnabled !== false;
}

export function setGroupBotEnabled(groupJid, enabled) {
  return updateGroupSetting(groupJid, 'botEnabled', Boolean(enabled));
}

export function listDisabledGroups() {
  return Object.entries(groupSettingsMap)
    .filter(([jid, cfg]) => jid.endsWith('@g.us') && cfg?.botEnabled === false)
    .map(([jid]) => jid);
}

export function updateGroupSetting(groupJid, key, value) {
  const s = getGroupSettings(groupJid);
  s[key] = value;
  persistSettings();
  return s;
}

/**
 * Ekstrak digit dasar dari JID (@s.whatsapp.net / @lid / :device)
 */
export function bareJidId(jid = '') {
  return String(jid).split('@')[0].split(':')[0];
}

/**
 * Cek peran User, Bot, dan Owner di dalam Grup (mendukung PN & LID)
 */
export function getGroupRoles(groupMetadata, senderJid, m, sock) {
  const participants = groupMetadata?.participants || [];

  const userCandidates = new Set(
    [m?.key?.participantAlt, m?.key?.participant, m?.key?.remoteJidAlt, senderJid]
      .filter(Boolean)
      .map(bareJidId)
  );

  const botCandidates = new Set(
    [sock?.user?.id, sock?.user?.lid]
      .filter(Boolean)
      .map(bareJidId)
  );

  let isUserAdmin = false;
  let isUserSuperAdmin = false;
  let isBotAdmin = false;

  for (const p of participants) {
    const pIds = [p.id, p.jid, p.phoneNumber, p.lid].filter(Boolean).map(bareJidId);
    const adminFlag = p.admin === 'admin' || p.admin === 'superadmin';

    if (pIds.some((id) => userCandidates.has(id))) {
      if (adminFlag) isUserAdmin = true;
      if (p.admin === 'superadmin') isUserSuperAdmin = true;
    }

    if (pIds.some((id) => botCandidates.has(id))) {
      if (adminFlag) isBotAdmin = true;
    }
  }

  const isOwnerUser = isOwner(senderJid, m, sock);
  return {
    isUserAdmin: isUserAdmin || isOwnerUser,
    isRawGroupAdmin: isUserAdmin,
    isUserSuperAdmin,
    isBotAdmin,
    isOwnerUser
  };
}

/**
 * Resolve target JIDs dari @mention, reply/quote pesan, atau ketik nomor manual
 */
export function resolveTargetUsers(m, msgContent, args = []) {
  const ctx = msgContent?.extendedTextMessage?.contextInfo
    || msgContent?.imageMessage?.contextInfo
    || msgContent?.videoMessage?.contextInfo;

  if (Array.isArray(ctx?.mentionedJid) && ctx.mentionedJid.length > 0) {
    return [...new Set(ctx.mentionedJid)];
  }

  if (ctx?.participant) {
    return [ctx.participant];
  }

  const resolved = [];
  for (const arg of args) {
    let digits = arg.replace(/[^0-9]/g, '');
    if (digits.startsWith('08')) digits = '628' + digits.slice(2);
    if (digits.length >= 10 && digits.length <= 15) {
      resolved.push(`${digits}@s.whatsapp.net`);
    }
  }
  return [...new Set(resolved)];
}

/**
 * Menambah warn anggota; mengembalikan count baru & status autoKick (>= 3)
 */
export function addUserWarn(groupJid, userJid) {
  const s = getGroupSettings(groupJid);
  const key = bareJidId(userJid);
  s.warns[key] = (s.warns[key] || 0) + 1;
  const count = s.warns[key];
  const shouldKick = count >= 3;
  if (shouldKick) {
    delete s.warns[key];
  }
  persistSettings();
  return { count, shouldKick };
}

export function clearUserWarn(groupJid, userJid, decrementOnly = false) {
  const s = getGroupSettings(groupJid);
  const key = bareJidId(userJid);
  const current = s.warns[key] || 0;
  if (current <= 0) return 0;
  if (decrementOnly && current > 1) {
    s.warns[key] = current - 1;
  } else {
    delete s.warns[key];
  }
  persistSettings();
  return s.warns[key] || 0;
}

export function setMutedUser(groupJid, userJid, muted = true) {
  const s = getGroupSettings(groupJid);
  const key = bareJidId(userJid);
  if (muted) {
    if (!s.mutedUsers.includes(key)) s.mutedUsers.push(key);
  } else {
    s.mutedUsers = s.mutedUsers.filter((id) => id !== key);
  }
  persistSettings();
  return s.mutedUsers;
}

export function isUserMuted(groupJid, senderIds = []) {
  const s = getGroupSettings(groupJid);
  if (!s.mutedUsers.length) return false;
  return senderIds.map(bareJidId).some((id) => s.mutedUsers.includes(id));
}

// ==================== ANTI-DELETE IN-MEMORY CACHE ====================
// Simpan maksimal 150 pesan terakhir per grup (ringan di RAM Termux)
const recentGroupMessages = new Map();

export function cacheGroupMessageForAntiDelete(groupJid, m, textBody, senderJid) {
  if (!textBody || !m?.key?.id) return;
  const settings = getGroupSettings(groupJid);
  if (!settings.antidelete) return;

  if (!recentGroupMessages.has(groupJid)) {
    recentGroupMessages.set(groupJid, new Map());
  }
  const map = recentGroupMessages.get(groupJid);
  map.set(m.key.id, {
    id: m.key.id,
    sender: senderJid,
    pushName: m.pushName || bareJidId(senderJid),
    text: textBody.slice(0, 1500),
    ts: Date.now()
  });

  if (map.size > 150) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

export function popCachedDeletedMessage(groupJid, messageId) {
  const map = recentGroupMessages.get(groupJid);
  if (!map) return null;
  const entry = map.get(messageId);
  if (entry) map.delete(messageId);
  return entry || null;
}

// ==================== AUTO-MODERATION PIPELINE ====================
const modWarnCooldown = new Map();

function canSendModNotice(groupJid, userId) {
  const k = `${groupJid}:${userId}`;
  const now = Date.now();
  const prev = modWarnCooldown.get(k) || 0;
  if (now - prev < 10000) return false;
  modWarnCooldown.set(k, now);
  return true;
}

const WA_LINK_REGEX = /(?:https?:\/\/)?(?:chat\.whatsapp\.com\/[A-Za-z0-9]{10,}|whatsapp\.com\/channel\/[A-Za-z0-9_-]{10,})/i;
const GENERIC_URL_REGEX = /https?:\/\/[^\s]+/i;

/**
 * Evaluasi Auto-Moderation pada pesan masuk grup (non-admin).
 * Mengembalikan true jika pesan diblokir/dihapus oleh moderator otomatis.
 */
export async function runGroupAutoMod({ sock, groupJid, m, msgContent, body, roles, senderActorJid }) {
  if (!isGroupBotEnabled(groupJid)) return false;
  if (roles.isUserAdmin) return false;

  const settings = getGroupSettings(groupJid);
  const actorDigits = bareJidId(senderActorJid);

  // 1. Shadow Mute (Auto-delete semua pesan user yang di-mute)
  if (isUserMuted(groupJid, [m.key.participant, m.key.participantAlt, senderActorJid])) {
    if (roles.isBotAdmin) {
      await sock.sendMessage(groupJid, { delete: m.key }).catch(() => {});
    }
    return true;
  }

  // 2. Anti-Virtex / Anti-Crash Spam (> 3500 karakter atau simbol repetitif berat)
  if (settings.antivirtex && body && body.length > 3500) {
    if (roles.isBotAdmin) {
      await sock.sendMessage(groupJid, { delete: m.key }).catch(() => {});
      await sock.groupParticipantsUpdate(groupJid, [senderActorJid], 'remove').catch(() => {});
    }
    if (canSendModNotice(groupJid, actorDigits)) {
      await sock.sendMessage(groupJid, {
        text: `🛡️ *ANTI-VIRTEX AKTIF!* Pesan berlebih dari @${actorDigits} telah dihapus dan pengirim dikeluarkan demi keamanan grup.`,
        mentions: [senderActorJid]
      }).catch(() => {});
    }
    return true;
  }

  // 3. Anti-Tagall (Cegah member biasa mention massal > 5 orang sekaligus)
  if (settings.antitagall) {
    const mentions = msgContent?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    if (mentions.length > 5) {
      if (roles.isBotAdmin) {
        await sock.sendMessage(groupJid, { delete: m.key }).catch(() => {});
      }
      if (canSendModNotice(groupJid, actorDigits)) {
        await sock.sendMessage(groupJid, {
          text: `⚠️ *ANTI-TAGALL:* @${actorDigits}, anggota biasa dilarang mention massal di grup ini!`,
          mentions: [senderActorJid]
        }).catch(() => {});
      }
      return true;
    }
  }

  // 4. Anti-Link (Deteksi link grup WA / link saluran / URL eksternal)
  if (settings.antilink && body && (WA_LINK_REGEX.test(body) || GENERIC_URL_REGEX.test(body))) {
    if (roles.isBotAdmin) {
      await sock.sendMessage(groupJid, { delete: m.key }).catch(() => {});
    }
    const { count, shouldKick } = addUserWarn(groupJid, senderActorJid);
    if (shouldKick && roles.isBotAdmin) {
      await sock.groupParticipantsUpdate(groupJid, [senderActorJid], 'remove').catch(() => {});
      await sock.sendMessage(groupJid, {
        text: `🚫 *ANTI-LINK:* @${actorDigits} mencapai *3/3 peringatan* dan otomatis dikeluarkan dari grup.`,
        mentions: [senderActorJid]
      }).catch(() => {});
    } else if (canSendModNotice(groupJid, actorDigits)) {
      await sock.sendMessage(groupJid, {
        text: `🔗 *ANTI-LINK:* @${actorDigits}, dilarang mengirim tautan di grup! (Peringatan: *${count}/3*)`,
        mentions: [senderActorJid]
      }).catch(() => {});
    }
    return true;
  }

  // 5. Anti-Toxic (Filter kata kasar)
  if (settings.antitoxic && body && isToxicText(body)) {
    if (roles.isBotAdmin) {
      await sock.sendMessage(groupJid, { delete: m.key }).catch(() => {});
    }
    const { count, shouldKick } = addUserWarn(groupJid, senderActorJid);
    if (shouldKick && roles.isBotAdmin) {
      await sock.groupParticipantsUpdate(groupJid, [senderActorJid], 'remove').catch(() => {});
      await sock.sendMessage(groupJid, {
        text: `🚫 *ANTI-TOXIC:* @${actorDigits} mencapai *3/3 peringatan* dan dikeluarkan dari grup.`,
        mentions: [senderActorJid]
      }).catch(() => {});
    } else if (canSendModNotice(groupJid, actorDigits)) {
      await sock.sendMessage(groupJid, {
        text: `🤬 *ANTI-TOXIC:* Jaga sopan santun di grup ya @${actorDigits}! (Peringatan: *${count}/3*)`,
        mentions: [senderActorJid]
      }).catch(() => {});
    }
    return true;
  }

  return false;
}

/**
 * Handler Welcome & Goodbye saat anggota masuk/keluar grup (Batch + Anti-Ban Delay)
 */
export async function handleGroupParticipantsEvent(sock, event) {
  const { id: groupJid, participants = [], action } = event;
  if (!groupJid?.endsWith('@g.us') || !participants.length) return;

  // Segarkan cache metadata grup
  groupCache.del(groupJid);

  if (!isGroupBotEnabled(groupJid)) return;

  const settings = getGroupSettings(groupJid);
  if ((action === 'add' && !settings.welcome) || ((action === 'remove' || action === 'leave') && !settings.goodbye)) {
    return;
  }

  let metadata;
  try {
    metadata = await sock.groupMetadata(groupJid);
    groupCache.set(groupJid, metadata);
  } catch {
    return;
  }

  const groupName = metadata?.subject || 'Grup Ini';
  const memberCount = metadata?.participants?.length || 0;
  const targetJids = participants.map((p) => (typeof p === 'string' ? p : p?.id || p?.jid)).filter(Boolean);
  if (!targetJids.length) return;

  const mentionText = targetJids.map((j) => `@${bareJidId(j)}`).join(', ');
  const template = action === 'add' ? settings.welcomeText : settings.goodbyeText;
  const message = template
    .replace(/\{user\}/gi, mentionText)
    .replace(/\{group\}/gi, groupName)
    .replace(/\{count\}/gi, String(memberCount));

  // Jeda acak manusia agar aman dari anti-spam saat event masuk/keluar grup
  await randomDelay(1500, 2800);
  await sock.sendMessage(groupJid, {
    text: message,
    mentions: targetJids
  }).catch(() => {});
}

/**
 * Mengubah gambar menjadi JPEG 720x720 via FFmpeg lalu mengunggah foto profil grup (tanpa perlu sharp/jimp)
 */
export async function updateGroupPictureWithFfmpeg(sock, groupJid, imageBuffer) {
  const rand = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inFile = path.join(os.tmpdir(), `pp_in_${rand}.png`);
  const outFile = path.join(os.tmpdir(), `pp_out_${rand}.jpg`);

  try {
    await fs.promises.writeFile(inFile, imageBuffer);
    await execFilePromise('ffmpeg', [
      '-y', '-i', inFile,
      '-vf', 'scale=720:720:force_original_aspect_ratio=increase,crop=720:720',
      '-q:v', '3',
      outFile
    ]);
    const jpegBuffer = await fs.promises.readFile(outFile);
    await sock.query({
      tag: 'iq',
      attrs: {
        to: 's.whatsapp.net',
        type: 'set',
        xmlns: 'w:profile:picture',
        target: groupJid
      },
      content: [
        {
          tag: 'picture',
          attrs: { type: 'image' },
          content: jpegBuffer
        }
      ]
    });
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inFile),
      fs.promises.unlink(outFile)
    ]);
  }
}
