import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const channelConfigFile = path.join(__dirname, '..', 'session', 'channel_config.json');

let lastChannelPostAt = 0;

/**
 * Normalisasi nomor HP (08xxx -> 628xxx) untuk pencocokan owner
 */
function normalizeDigits(raw = '') {
  let d = String(raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  if (d.startsWith('08')) d = '628' + d.slice(2);
  return d;
}

/**
 * Memeriksa apakah pengirim adalah Owner bot (mendukung PN, LID Alt, dan Self-Chat)
 */
export function isOwner(senderJid, m, sock) {
  if (m?.key?.fromMe) return true;

  const candidates = [
    m?.key?.participantAlt,
    m?.key?.remoteJidAlt,
    m?.key?.participant,
    senderJid
  ]
    .filter(Boolean)
    .map(normalizeDigits)
    .filter(Boolean);

  const botDigits = normalizeDigits(sock?.user?.id || '');
  const owners = (config.ownerNumber || []).map(normalizeDigits).filter(Boolean);

  return candidates.some((num) => owners.includes(num) || (botDigits && num === botDigits));
}

/**
 * Membaca JID Saluran (Channel) aktif dari session/channel_config.json atau config.js
 */
export function getActiveChannel() {
  try {
    if (fs.existsSync(channelConfigFile)) {
      const data = JSON.parse(fs.readFileSync(channelConfigFile, 'utf8'));
      if (data?.jid && data.jid.endsWith('@newsletter')) {
        return data;
      }
    }
  } catch (e) {}

  if (config.channel?.defaultChannelJid?.endsWith('@newsletter')) {
    return { jid: config.channel.defaultChannelJid, name: 'Default Channel' };
  }
  return null;
}

/**
 * Menyimpan JID Saluran default ke disk
 */
export function saveActiveChannel(jid, name = 'Saluran WhatsApp') {
  const dir = path.dirname(channelConfigFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const payload = { jid, name, updatedAt: new Date().toISOString() };
  fs.writeFileSync(channelConfigFile, JSON.stringify(payload, null, 2));
  return payload;
}

/**
 * Mengurai target saluran dari link https://whatsapp.com/channel/... atau JID @newsletter
 */
export async function resolveChannelTarget(sock, rawInput) {
  const input = (rawInput || '').replace(/[`'"]/g, '').trim();
  if (!input) {
    throw new Error('Masukkan link saluran atau ID saluran (@newsletter)!');
  }

  if (input.endsWith('@newsletter')) {
    try {
      const meta = await sock.newsletterMetadata('JID', input);
      return {
        jid: meta?.id || input,
        name: meta?.thread_metadata?.name?.text || meta?.name || input
      };
    } catch {
      return { jid: input, name: input };
    }
  }

  const inviteMatch = input.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  if (inviteMatch) {
    const code = inviteMatch[1];
    const meta = await sock.newsletterMetadata('INVITE', code);
    if (!meta?.id) {
      throw new Error('Gagal menemukan saluran dari link undangan tersebut.');
    }
    return {
      jid: meta.id,
      name: meta?.thread_metadata?.name?.text || meta?.name || meta.id
    };
  }

  const digits = input.replace(/[^0-9]/g, '');
  if (digits.length >= 10) {
    const jid = `${digits}@newsletter`;
    try {
      const meta = await sock.newsletterMetadata('JID', jid);
      return {
        jid: meta?.id || jid,
        name: meta?.thread_metadata?.name?.text || meta?.name || jid
      };
    } catch {
      return { jid, name: jid };
    }
  }

  throw new Error('Format saluran tidak dikenali! Gunakan link saluran (https://whatsapp.com/channel/...) atau ID ...@newsletter');
}

/**
 * Mengambil daftar saluran yang diikuti/dikelola akun ini
 */
export async function listChannels(sock) {
  const raw = await sock.newsletterSubscribed({ fetchStatusMetadata: true });
  const list = Array.isArray(raw) ? raw : (raw?.newsletters || []);
  return list.map((item) => ({
    id: item?.id,
    name: item?.thread_metadata?.name?.text || item?.name || 'Tanpa Nama',
    role: item?.viewer_metadata?.role || 'SUBSCRIBER',
    subscribers: item?.thread_metadata?.subscribers_count || '-'
  }));
}

/**
 * Cek cooldown Anti-Ban khusus update saluran
 */
function checkChannelCooldown() {
  const cooldownMs = config.channel?.cooldownMs ?? 15000;
  const elapsed = Date.now() - lastChannelPostAt;
  if (elapsed < cooldownMs) {
    return Math.ceil((cooldownMs - elapsed) / 1000);
  }
  return 0;
}

/**
 * Mempublikasikan Status Saluran WhatsApp (Channel Status Update) via sendNewsletterStatus
 */
export async function publishChannelStatus(sock, channelJid, content, { force = false } = {}) {
  const waitSec = checkChannelCooldown();
  if (waitSec > 0) {
    const err = new Error(`⏳ Jeda anti-ban saluran aktif. Tunggu *${waitSec} detik* lagi sebelum update status saluran berikutnya.`);
    err.code = 'COOLDOWN';
    throw err;
  }

  // Periksa kapabilitas saluran bila didukung oleh server
  let cap = { canPost: true, capabilities: [] };
  if (!force) {
    try {
      cap = await sock.newsletterCanPostStatus(channelJid);
    } catch {
      // Tetap lanjutkan jika query capability tidak tersedia/timeout; server ack akan jadi penentu
    }

    if (cap.capabilities?.length > 0 && !cap.canPost) {
      const err = new Error(
        `Saluran ini belum memiliki kapabilitas *CHANNEL_STATUS_PRODUCER* dari WhatsApp.\n` +
        `Kapabilitas tersedia: ${cap.capabilities.join(', ') || '-'}\n\n` +
        `💡 Gunakan *.postsaluran* untuk posting ke feed saluran, atau cek saluran lain milikmu (*.listsaluran*).`
      );
      err.code = 'NO_CAPABILITY';
      throw err;
    }
  }

  const res = await sock.sendNewsletterStatus(channelJid, content);
  lastChannelPostAt = Date.now();
  return {
    messageId: res?.key?.id,
    serverId: res?.newsletterStatusServerId
  };
}

/**
 * Mengirim postingan biasa ke feed Saluran WhatsApp
 */
export async function publishChannelPost(sock, channelJid, content) {
  const waitSec = checkChannelCooldown();
  if (waitSec > 0) {
    const err = new Error(`⏳ Jeda anti-ban saluran aktif. Tunggu *${waitSec} detik* lagi sebelum posting berikutnya.`);
    err.code = 'COOLDOWN';
    throw err;
  }

  const res = await sock.sendMessage(channelJid, content);
  lastChannelPostAt = Date.now();
  return {
    messageId: res?.key?.id
  };
}
