import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AssociationType,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys';
import { config } from '../config.js';
import { safeReply, delay } from './antiBan.js';
import { addDashboardLog, incrementMetric } from './dashboard.js';
import { isOwner } from './channel.js';
import { createSticker } from './sticker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const stickersDir = path.join(__dirname, '..', 'session', 'annotation_stickers');
const metaFile = path.join(stickersDir, 'index.json');

export const MAX_ANNOTATION_COUNT = 40;
export const DEFAULT_ANNOTATION_INTERVAL_MS = 1100;
export const MIN_ANNOTATION_INTERVAL_MS = 700;

function ensureDir() {
  if (!fs.existsSync(stickersDir)) {
    fs.mkdirSync(stickersDir, { recursive: true });
  }
}

function loadMeta() {
  try {
    if (fs.existsSync(metaFile)) {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Abaikan jika corrupt
  }
  return {};
}

function saveMeta(meta) {
  ensureDir();
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
}

export function normalizeSlotName(raw = 'default') {
  const cleaned = String(raw || 'default')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 20);
  return cleaned || 'default';
}

export function isAnimatedWebp(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return false;
  }
  return buffer.includes(Buffer.from('ANIM')) || buffer.includes(Buffer.from('ANMF'));
}

export function saveAnnotationSticker(webpBuffer, slotName = 'default', options = {}) {
  if (!Buffer.isBuffer(webpBuffer) || !webpBuffer.length) {
    throw new Error('Buffer stiker kosong.');
  }
  ensureDir();
  const slot = normalizeSlotName(slotName);
  const filePath = path.join(stickersDir, `${slot}.webp`);
  fs.writeFileSync(filePath, webpBuffer);

  const isAnimated = typeof options.isAnimated === 'boolean'
    ? options.isAnimated
    : isAnimatedWebp(webpBuffer);

  const meta = loadMeta();
  meta[slot] = {
    slot,
    isAnimated,
    sizeBytes: webpBuffer.length,
    savedAt: new Date().toISOString()
  };
  saveMeta(meta);
  return meta[slot];
}

export function loadAnnotationSticker(slotName = 'default') {
  const slot = normalizeSlotName(slotName);
  const filePath = path.join(stickersDir, `${slot}.webp`);
  if (!fs.existsSync(filePath)) return null;
  const buffer = fs.readFileSync(filePath);
  const meta = loadMeta()[slot] || {};
  return {
    slot,
    buffer,
    isAnimated: typeof meta.isAnimated === 'boolean' ? meta.isAnimated : isAnimatedWebp(buffer),
    sizeBytes: buffer.length
  };
}

export function listAnnotationStickers() {
  const meta = loadMeta();
  return Object.values(meta).filter((item) => {
    const filePath = path.join(stickersDir, `${item.slot}.webp`);
    return fs.existsSync(filePath);
  });
}

export function deleteAnnotationSticker(slotName) {
  const slot = normalizeSlotName(slotName);
  const filePath = path.join(stickersDir, `${slot}.webp`);
  const existed = fs.existsSync(filePath);
  if (existed) fs.unlinkSync(filePath);
  const meta = loadMeta();
  if (meta[slot]) {
    delete meta[slot];
    saveMeta(meta);
  }
  return existed;
}

function bareDigits(jid = '') {
  return String(jid).split('@')[0].split(':')[0];
}

/**
 * Ekstrak MessageKey dari pesan yang di-reply untuk dijadikan parentMessageKey.
 */
export function buildParentMessageKey(senderJid, msgContent, sock) {
  const ctx =
    msgContent?.extendedTextMessage?.contextInfo ||
    msgContent?.imageMessage?.contextInfo ||
    msgContent?.videoMessage?.contextInfo ||
    msgContent?.stickerMessage?.contextInfo ||
    msgContent?.documentMessage?.contextInfo;

  if (!ctx?.stanzaId) return null;

  const isGroup = senderJid.endsWith('@g.us');
  const participant = ctx.participant || undefined;
  const botIds = new Set(
    [sock?.user?.id, sock?.user?.lid].filter(Boolean).map(bareDigits)
  );
  const fromMe = Boolean(participant && botIds.has(bareDigits(participant)));

  return {
    remoteJid: senderJid,
    fromMe,
    id: ctx.stanzaId,
    ...(isGroup && participant ? { participant } : {})
  };
}

/**
 * Parse argumen seperti:
 * - ["10"] -> [{ count: 10, slot: null }]
 * - ["10", "troll"] -> [{ count: 10, slot: "troll" }]
 * - ["18", "troll", "18", "naga"] -> [{ count: 18, slot: "troll" }, { count: 18, slot: "naga" }]
 */
export function parseAnnotationPlan(args = []) {
  if (!args.length) return { ok: false, error: 'EMPTY' };

  const plan = [];
  let i = 0;
  while (i < args.length) {
    const token = String(args[i] || '').trim();
    if (/^\d+$/.test(token)) {
      const count = parseInt(token, 10);
      if (count < 1) return { ok: false, error: 'Jumlah minimal 1 stiker.' };
      const next = args[i + 1];
      if (next && !/^\d+$/.test(String(next))) {
        plan.push({ count, slot: normalizeSlotName(next) });
        i += 2;
      } else {
        plan.push({ count, slot: null });
        i += 1;
      }
    } else {
      plan.push({ count: 1, slot: normalizeSlotName(token) });
      i += 1;
    }
  }

  const total = plan.reduce((sum, step) => sum + step.count, 0);
  if (total < 1) return { ok: false, error: 'Jumlah minimal 1 stiker.' };
  if (total > MAX_ANNOTATION_COUNT) {
    return {
      ok: false,
      error: `Batas aman maksimal *${MAX_ANNOTATION_COUNT} stiker* per perintah (kamu meminta ${total}).`
    };
  }
  return { ok: true, plan, total };
}

/**
 * Upload satu WebP sekali lalu relay sebagai STICKER_ANNOTATION (associationType 11)
 * ke parentMessageKey sebanyak `count` kali dengan jeda Anti-Ban.
 */
export async function sendStickerAnnotations({
  sock,
  jid,
  parentMessageKey,
  webpBuffer,
  isAnimated = false,
  count = 1,
  startIndex = 0,
  intervalMs = DEFAULT_ANNOTATION_INTERVAL_MS,
  uploadFn,
  relayFn,
  prepareMediaFn = prepareWAMessageMedia,
  generateContentFn = generateWAMessageFromContent,
  sleepFn = delay
}) {
  if (!parentMessageKey?.id || !parentMessageKey?.remoteJid) {
    throw new Error('parentMessageKey tidak valid.');
  }
  if (!Buffer.isBuffer(webpBuffer) || !webpBuffer.length) {
    throw new Error('Buffer stiker WebP kosong.');
  }

  const safeCount = Math.min(Math.max(parseInt(count, 10) || 1, 1), MAX_ANNOTATION_COUNT);
  const safeInterval = Math.max(parseInt(intervalMs, 10) || DEFAULT_ANNOTATION_INTERVAL_MS, MIN_ANNOTATION_INTERVAL_MS);
  const upload = uploadFn || sock?.waUploadToServer;
  const relay = relayFn || sock?.relayMessage?.bind(sock);

  if (typeof upload !== 'function' || typeof relay !== 'function') {
    throw new Error('Socket WhatsApp tidak mendukung upload/relay stiker.');
  }

  // Upload media SEKALI saja agar hemat kuota & cepat
  const prepared = await prepareMediaFn({ sticker: webpBuffer }, { upload });
  const baseStickerMsg = prepared?.stickerMessage;
  if (!baseStickerMsg) {
    throw new Error('Gagal menyiapkan payload stickerMessage.');
  }

  baseStickerMsg.isAnimated = Boolean(isAnimated);
  baseStickerMsg.width = baseStickerMsg.width || 512;
  baseStickerMsg.height = baseStickerMsg.height || 512;

  const sentIds = [];
  for (let i = 0; i < safeCount; i++) {
    const stickerMessage = {
      ...baseStickerMsg,
      stickerSentTs: Date.now()
    };

    const msg = generateContentFn(
      jid,
      {
        stickerMessage,
        messageContextInfo: {
          messageAssociation: {
            associationType: AssociationType.STICKER_ANNOTATION,
            parentMessageKey,
            messageIndex: startIndex + i
          }
        }
      },
      { userJid: sock?.user?.id }
    );

    await relay(jid, msg.message, { messageId: msg.key.id });
    sentIds.push(msg.key.id);

    if (i < safeCount - 1) {
      const jitter = Math.floor(Math.random() * 250);
      await sleepFn(safeInterval + jitter);
    }
  }

  return {
    sentCount: sentIds.length,
    nextIndex: startIndex + sentIds.length,
    sentIds
  };
}

const ANNOTATION_COMMANDS = new Set([
  'sreact',
  'keliling',
  'anotasi',
  'setstiker',
  'sreactset',
  'sreactlist',
  'delstiker'
]);

/**
 * Handler perintah Sticker Annotation / Sticker Reaction (Khusus Owner Bot).
 * Mengembalikan true jika command ditangani, false jika bukan perintah anotasi stiker.
 */
export async function handleStickerAnnotationCommand({
  sock,
  senderJid,
  m,
  msgContent,
  quoted,
  command,
  args,
  downloadMedia
}) {
  if (!ANNOTATION_COMMANDS.has(command)) return false;

  // Wajib Owner Bot saja
  if (!isOwner(senderJid, m, sock)) {
    await safeReply(
      sock,
      senderJid,
      { text: '🔒 *Akses Ditolak:* Fitur *Sticker Annotation* hanya khusus untuk *Owner Bot*.' },
      m
    );
    return true;
  }

  // .setstiker [nama_slot]
  if (command === 'setstiker' || command === 'sreactset') {
    const slot = normalizeSlotName(args[0] || 'default');
    const qSticker = quoted?.stickerMessage;
    const qImg = quoted?.imageMessage;
    const qVid = quoted?.videoMessage;
    const directImg = msgContent?.imageMessage;
    const directVid = msgContent?.videoMessage;

    if (!qSticker && !qImg && !qVid && !directImg && !directVid) {
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `🧩 *SIMPAN STIKER ANOTASI*\n\n` +
            `Reply *stiker / foto / video* dengan:\n` +
            `• *${config.prefix}setstiker* (simpan ke slot \`default\`)\n` +
            `• *${config.prefix}setstiker troll* (simpan ke slot \`troll\`)\n` +
            `• *${config.prefix}setstiker naga* (simpan ke slot \`naga\`)`
        },
        m
      );
      return true;
    }

    try {
      let webpBuffer;
      let isAnimated = false;
      if (qSticker) {
        webpBuffer = await downloadMedia(qSticker, 'sticker');
        isAnimated = typeof qSticker.isAnimated === 'boolean' ? qSticker.isAnimated : isAnimatedWebp(webpBuffer);
      } else {
        const mediaObj = qImg || directImg || qVid || directVid;
        const isVideo = Boolean(qVid || directVid);
        const rawBuf = await downloadMedia(mediaObj, isVideo ? 'video' : 'image');
        webpBuffer = await createSticker(rawBuf, isVideo);
        isAnimated = isVideo || isAnimatedWebp(webpBuffer);
      }

      const saved = saveAnnotationSticker(webpBuffer, slot, { isAnimated });
      addDashboardLog('STICKER', `Stiker anotasi slot "${saved.slot}" disimpan (${Math.round(saved.sizeBytes / 1024)}KB)`);
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `✔ Stiker anotasi berhasil disimpan ke slot *${saved.slot}*!\n` +
            `• Tipe: ${saved.isAnimated ? 'Animasi' : 'Statis'}\n` +
            `• Ukuran: ${(saved.sizeBytes / 1024).toFixed(1)} KB\n\n` +
            `_Reply pesan target lalu ketik *${config.prefix}sreact 10 ${saved.slot}*._`
        },
        m
      );
    } catch (err) {
      await safeReply(sock, senderJid, { text: `✖ Gagal menyimpan stiker anotasi: ${err.message}` }, m);
    }
    return true;
  }

  // .sreactlist
  if (command === 'sreactlist') {
    const list = listAnnotationStickers();
    if (!list.length) {
      await safeReply(
        sock,
        senderJid,
        { text: `📭 Belum ada stiker anotasi tersimpan.\nReply stiker lalu ketik *${config.prefix}setstiker <nama>*.` },
        m
      );
      return true;
    }
    const lines = list.map(
      (item, idx) => `${idx + 1}. *${item.slot}* (${item.isAnimated ? 'Animasi' : 'Statis'}, ${(item.sizeBytes / 1024).toFixed(1)} KB)`
    );
    await safeReply(
      sock,
      senderJid,
      { text: `🧩 *DAFTAR SLOT STIKER ANOTASI (${list.length})*\n\n${lines.join('\n')}` },
      m
    );
    return true;
  }

  // .delstiker <nama_slot>
  if (command === 'delstiker') {
    const slot = args[0];
    if (!slot) {
      await safeReply(sock, senderJid, { text: `Format: *${config.prefix}delstiker <nama_slot>*` }, m);
      return true;
    }
    const removed = deleteAnnotationSticker(slot);
    await safeReply(
      sock,
      senderJid,
      { text: removed ? `🗑️ Slot stiker *${normalizeSlotName(slot)}* berhasil dihapus.` : `ℹ️ Slot *${normalizeSlotName(slot)}* tidak ditemukan.` },
      m
    );
    return true;
  }

  // .sreact / .keliling / .anotasi [jumlah] [slot] ...
  const parsed = parseAnnotationPlan(args);
  if (!parsed.ok) {
    const saved = listAnnotationStickers().map((s) => `\`${s.slot}\``).join(', ') || '_kosong_';
    if (parsed.error === 'EMPTY') {
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `🎯 *STICKER ANNOTATION (OWNER ONLY)*\n\n` +
            `Menempelkan stiker mengelilingi pinggir bubble pesan (protokol \`STICKER_ANNOTATION\` = 11).\n\n` +
            `*Cara Pakai:*\n` +
            `1. Reply stiker → ketik *${config.prefix}setstiker troll*\n` +
            `2. Reply pesan target → ketik *${config.prefix}sreact 10 troll*\n` +
            `3. Multi-stiker sekaligus → *${config.prefix}sreact 18 troll 18 naga*\n` +
            `4. Atau langsung reply stiker → *${config.prefix}sreact 10*\n\n` +
            `• Batas aman: maks *${MAX_ANNOTATION_COUNT} stiker* / perintah (jeda ~1.1s)\n` +
            `• Slot tersimpan: ${saved}`
        },
        m
      );
    } else {
      await safeReply(sock, senderJid, { text: `⚠️ ${parsed.error}` }, m);
    }
    return true;
  }

  const parentMessageKey = buildParentMessageKey(senderJid, msgContent, sock);
  if (!parentMessageKey) {
    await safeReply(
      sock,
      senderJid,
      { text: `⚠️ *Reply/balas* pesan target yang ingin ditempeli stiker, lalu ketik *${config.prefix}${command} ${args.join(' ')}*.` },
      m
    );
    return true;
  }

  // Resolve buffer untuk setiap langkah plan terlebih dahulu (gagal cepat sebelum kirim apa pun)
  const resolvedSteps = [];
  for (const step of parsed.plan) {
    if (step.slot) {
      const saved = loadAnnotationSticker(step.slot);
      if (!saved) {
        await safeReply(
          sock,
          senderJid,
          { text: `✖ Slot stiker *${step.slot}* tidak ditemukan.\nReply stiker lalu ketik *${config.prefix}setstiker ${step.slot}* terlebih dahulu.` },
          m
        );
        return true;
      }
      resolvedSteps.push({ ...step, buffer: saved.buffer, isAnimated: saved.isAnimated });
    } else {
      const defaultSaved = loadAnnotationSticker('default');
      if (defaultSaved) {
        resolvedSteps.push({ ...step, slot: 'default', buffer: defaultSaved.buffer, isAnimated: defaultSaved.isAnimated });
      } else if (quoted?.stickerMessage) {
        try {
          const buf = await downloadMedia(quoted.stickerMessage, 'sticker');
          const anim = typeof quoted.stickerMessage.isAnimated === 'boolean'
            ? quoted.stickerMessage.isAnimated
            : isAnimatedWebp(buf);
          resolvedSteps.push({ ...step, slot: 'quoted', buffer: buf, isAnimated: anim });
        } catch (err) {
          await safeReply(sock, senderJid, { text: `✖ Gagal mengunduh stiker target: ${err.message}` }, m);
          return true;
        }
      } else {
        await safeReply(
          sock,
          senderJid,
          { text: `⚠️ Belum ada stiker slot \`default\`.\nReply stiker lalu ketik *${config.prefix}setstiker* terlebih dahulu.` },
          m
        );
        return true;
      }
    }
  }

  try {
    let cursorIndex = 0;
    let totalSent = 0;

    for (const step of resolvedSteps) {
      const res = await sendStickerAnnotations({
        sock,
        jid: senderJid,
        parentMessageKey,
        webpBuffer: step.buffer,
        isAnimated: step.isAnimated,
        count: step.count,
        startIndex: cursorIndex,
        intervalMs: DEFAULT_ANNOTATION_INTERVAL_MS
      });
      totalSent += res.sentCount;
      cursorIndex = res.nextIndex;
    }

    incrementMetric('totalStickers');
    addDashboardLog('STICKER', `Sticker Annotation: ${totalSent} stiker ditempel pada ${parentMessageKey.id}`);
    console.log(`[SREACT] ${totalSent} stiker anotasi berhasil dikirim ke ${parentMessageKey.id}`);
  } catch (err) {
    console.error('[SREACT Error]:', err?.message || err);
    await safeReply(sock, senderJid, { text: `✖ Gagal menempel stiker anotasi: ${err?.message || err}` }, m);
  }
  return true;
}
