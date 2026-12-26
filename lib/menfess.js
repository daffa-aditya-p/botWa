import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isToxicText } from './nlp.js';
import { safeReply, delay } from './antiBan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const optOutFile = path.join(__dirname, '..', 'session', 'menfess_optout.json');

// Muat daftar nomor yang menolak menerima menfess (Blacklist / Opt-Out)
let optOutList = new Set();
try {
  if (fs.existsSync(optOutFile)) {
    const data = JSON.parse(fs.readFileSync(optOutFile, 'utf8'));
    optOutList = new Set(data);
  }
} catch (e) {
  optOutList = new Set();
}

function saveOptOutList() {
  try {
    const dir = path.dirname(optOutFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(optOutFile, JSON.stringify([...optOutList], null, 2));
  } catch (e) {
    console.error('[Menfess OptOut Save Error]:', e.message);
  }
}

// Cooldown khusus Menfess agar pengirim tidak melakukan spam beruntun (Anti-Ban)
const menfessCooldowns = new Map();
const MENFESS_COOLDOWN_MS = 2 * 60 * 1000; // 2 Menit

export function isMenfessCooldown(senderJid) {
  const lastTime = menfessCooldowns.get(senderJid) || 0;
  const now = Date.now();
  if (now - lastTime < MENFESS_COOLDOWN_MS) {
    const remainingSec = Math.ceil((MENFESS_COOLDOWN_MS - (now - lastTime)) / 1000);
    return remainingSec;
  }
  menfessCooldowns.set(senderJid, now);
  return 0;
}

/**
 * Mendaftarkan nomor ke daftar tolak menfess (User membalas STOP)
 */
export function addOptOut(number) {
  const cleanNumber = number.replace(/[^0-9]/g, '');
  optOutList.add(cleanNumber);
  saveOptOutList();
}

/**
 * Memeriksa apakah nomor target menolak menfess
 */
export function isOptedOut(number) {
  const cleanNumber = number.replace(/[^0-9]/g, '');
  return optOutList.has(cleanNumber);
}

/**
 * Membersihkan format nomor telepon Indonesia menjadi standar internasional
 * contoh: 08123456789 -> 628123456789
 */
export function formatPhoneNumber(inputNumber) {
  let cleaned = inputNumber.replace(/[^0-9]/g, '');
  if (cleaned.startsWith('08')) {
    cleaned = '628' + cleaned.slice(2);
  } else if (cleaned.startsWith('8')) {
    cleaned = '62' + cleaned;
  }
  return cleaned;
}

/**
 * Mengirim pesan Menfess rahasia ke target
 */
export async function sendMenfess(sock, senderJid, rawText, m) {
  // Format yang diharapkan: .menfess nomor|from|pesan
  const parts = rawText.split('|').map((p) => p.trim());

  if (parts.length < 3) {
    return {
      success: false,
      replyText:
        `📝 *FORMAT MENFESS TIDAK LENGKAP*\n\n` +
        `Ketik dengan format:\n` +
        `*.menfess nomor|nama_pengirim|isi_pesan*\n\n` +
        `*Contoh:* \n` +
        `*.menfess 081234567890|Secret Admirer|Hai, semangat ya buat ujian hari ini!*`
    };
  }

  const [rawTarget, fromName, messageContent] = parts;

  // 1. Validasi Nama Pengirim & Pesan
  if (!fromName || fromName.length < 2) {
    return { success: false, replyText: '⚠️ Nama pengirim (from) terlalu singkat! Minimal 2 karakter.' };
  }
  if (!messageContent || messageContent.length < 3) {
    return { success: false, replyText: '⚠️ Isi pesan terlalu singkat! Minimal 3 karakter.' };
  }

  // 2. Filter Toksik & Kata Kasar (Anti-Ban & Mencegah Pelecehan)
  if (isToxicText(fromName) || isToxicText(messageContent)) {
    return {
      success: false,
      replyText: '🚫 Pesan ditolak! Menfess tidak boleh mengandung kata-kata kasar atau penghinaan.'
    };
  }

  // 3. Format dan Validasi Nomor Target
  const targetNumber = formatPhoneNumber(rawTarget);
  if (targetNumber.length < 10 || targetNumber.length > 15) {
    return {
      success: false,
      replyText: '⚠️ Nomor WhatsApp target tidak valid! Pastikan nomor minimal 10 digit.'
    };
  }

  const senderNumber = formatPhoneNumber(senderJid.split('@')[0].split(':')[0]);
  if (targetNumber === senderNumber) {
    return { success: false, replyText: '😅 Tidak bisa mengirim pesan menfess ke nomor diri sendiri!' };
  }

  // 4. Periksa apakah target menolak menfess (Opt-Out)
  if (isOptedOut(targetNumber)) {
    return {
      success: false,
      replyText: '✖ Target telah menonaktifkan penerimaan pesan menfess dari bot ini.'
    };
  }

  // 5. Cek Cooldown Pengirim (belum dikonsumsi sampai pesan berhasil dikirim!)
  const lastTime = menfessCooldowns.get(senderJid) || 0;
  const now = Date.now();
  if (now - lastTime < MENFESS_COOLDOWN_MS) {
    const remainingSec = Math.ceil((MENFESS_COOLDOWN_MS - (now - lastTime)) / 1000);
    return {
      success: false,
      replyText: `⏳ Harap tunggu *${remainingSec} detik* lagi sebelum mengirim menfess berikutnya.`
    };
  }

  // 6. Verifikasi nomor target terdaftar di WhatsApp sebelum kirim (Anti-Ban)
  let targetJid = `${targetNumber}@s.whatsapp.net`;
  if (typeof sock?.onWhatsApp === 'function') {
    try {
      const check = await sock.onWhatsApp(targetJid);
      if (!check?.[0]?.exists) {
        return {
          success: false,
          replyText: `⚠️ Nomor *+${targetNumber}* tidak terdaftar di WhatsApp.`
        };
      }
      targetJid = check[0].jid || targetJid;
    } catch {
      // Lanjutkan jika query pengecekan sementara gagal
    }
  }

  // 7. Susun Pesan Menfess Estetik & Ramah
  const menfessCard =
    `┏━━━「 💌 *PESAN RAHASIA (MENFESS)* 」━━━┓\n\n` +
    `Halo kak! 👋 Seseorang telah mengirimkan pesan rahasia untukmu melalui bot:\n\n` +
    `👤 *Dari:* ${fromName}\n` +
    `💬 *Isi Pesan:*\n` +
    `"${messageContent}"\n\n` +
    `┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛\n\n` +
    `🔒 _Identitas pengirim 100% dirahasiakan oleh sistem._\n` +
    `⚠️ _Jika kamu merasa terganggu dan tidak ingin menerima menfess lagi, cukup balas chat ini dengan ketik: *STOP*._`;

  try {
    // Beri jeda pengetikan agar terkesan natural
    await sock.sendPresenceUpdate('composing', targetJid);
    await delay(2000);
    await sock.sendMessage(targetJid, { text: menfessCard });
    await sock.sendPresenceUpdate('paused', targetJid);
    menfessCooldowns.set(senderJid, Date.now());

    return {
      success: true,
      targetNumber,
      replyText:
        `✔ *MENFESS BERHASIL TERKIRIM!* 💌\n\n` +
        `• *Penerima:* +${targetNumber}\n` +
        `• *Nama Samaran:* ${fromName}\n` +
        `• *Status:* Terkirim aman & terjaga kerahasiaannya.`
    };
  } catch (err) {
    return {
      success: false,
      replyText: `✖ Gagal mengirim menfess: Pastikan nomor target terdaftar di WhatsApp (${err.message})`
    };
  }
}
