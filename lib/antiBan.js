import NodeCache from 'node-cache';
import { randomBytes } from 'crypto';
import {
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@rexxhayanasi/elaina-baileys';
import { config } from '../config.js';

// Cache untuk metadata grup (mengurangi query repetitif ke server WA)
export const groupCache = new NodeCache({
  stdTTL: config.antiBan.groupMetadataCacheTTL,
  checkperiod: 60,
  useClones: false
});

// Cache untuk menangani retry pesan gagal didekripsi (menghentikan retry loop mencurigakan)
export const msgRetryCounterCache = new NodeCache({
  stdTTL: 600,
  checkperiod: 120
});

// Utility delay sederhana
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Delay acak dalam rentang min - max (meniru kebiasaan manusia)
export const randomDelay = (min = 1000, max = 2500) => {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return delay(ms);
};

// Rate limiter berbasis user JID
class UserRateLimiter {
  constructor(cooldownMs = 3000) {
    this.cooldownMs = cooldownMs;
    this.timestamps = new Map();
  }

  isSpamming(jid) {
    const now = Date.now();
    const lastTime = this.timestamps.get(jid) || 0;
    if (now - lastTime < this.cooldownMs) {
      return true; // Terlalu cepat (spam)
    }
    this.timestamps.set(jid, now);
    return false;
  }

  // Bersihkan entri lama setiap 10 menit agar hemat memori
  cleanup() {
    const now = Date.now();
    for (const [jid, time] of this.timestamps.entries()) {
      if (now - time > this.cooldownMs * 5) {
        this.timestamps.delete(jid);
      }
    }
  }
}

export const rateLimiter = new UserRateLimiter(config.antiBan.userCooldownMs);
setInterval(() => rateLimiter.cleanup(), 10 * 60 * 1000).unref();

/**
 * Simulasi baca pesan & mengetik manusia sebelum mengirim balasan (Anti-Ban)
 */
async function simulateHumanPresence(sock, jid, quotedMessage = null) {
  if (quotedMessage?.key) {
    try {
      await sock.readMessages([quotedMessage.key]);
    } catch (e) {
      // Abaikan jika gagal mark read (misal pesan lama)
    }
  }

  if (config.antiBan.simulateTyping) {
    await sock.sendPresenceUpdate('composing', jid);
    await randomDelay(config.antiBan.minTypingDelayMs, config.antiBan.maxTypingDelayMs);
    await sock.sendPresenceUpdate('paused', jid);
  }
}

/**
 * Mengirim pesan dengan proteksi Anti-Ban
 */
export async function safeReply(sock, jid, content, quotedMessage = null, extraOptions = {}) {
  try {
    await simulateHumanPresence(sock, jid, quotedMessage);

    const options = {
      ...(quotedMessage ? { quoted: quotedMessage } : {}),
      ...extraOptions
    };
    return await sock.sendMessage(jid, content, options);
  } catch (err) {
    console.error(`[SafeReply Error] Gagal kirim pesan ke ${jid}:`, err?.message || err);
    return null;
  }
}

/**
 * Mengirim WhatsApp Sound Sticker (audioStickerMessage = field 134 -> StickerMessage + AudioMessage field 26)
 * dengan proteksi Anti-Ban penuh
 */
export async function sendSoundSticker(sock, jid, soundStickerData, quotedMessage = null, logger = undefined) {
  await simulateHumanPresence(sock, jid, quotedMessage);

  const { webpBuffer, audioBuffer, seconds, isAnimated } = soundStickerData;

  // Upload media visual WebP & media audio OGG Opus ke server WA secara paralel
  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: webpBuffer, isAnimated },
      { upload: sock.waUploadToServer, logger }
    ),
    prepareWAMessageMedia(
      {
        audio: audioBuffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: false,
        seconds
      },
      { upload: sock.waUploadToServer, logger }
    )
  ]);

  stickerMedia.stickerMessage.width = 512;
  stickerMedia.stickerMessage.height = 512;
  stickerMedia.stickerMessage.isAnimated = Boolean(isAnimated);
  stickerMedia.stickerMessage.stickerSentTs = Date.now();
  stickerMedia.stickerMessage.audioMessage = audioMedia.audioMessage;

  const rawContent = {
    audioStickerMessage: {
      message: {
        stickerMessage: stickerMedia.stickerMessage
      }
    },
    messageContextInfo: {
      messageSecret: randomBytes(32)
    }
  };

  const fullMsg = generateWAMessageFromContent(jid, rawContent, {
    userJid: sock.user?.id,
    quoted: quotedMessage || undefined
  });

  await sock.relayMessage(jid, fullMsg.message, { messageId: fullMsg.key.id });
  return fullMsg;
}
