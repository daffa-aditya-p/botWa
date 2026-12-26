import { askAI } from './features.js';

/**
 * Hybrid NLP Engine untuk Bot WhatsApp:
 * 1. Intent Matcher Cepat (Regex & Rules untuk sapaan, identitas, bantuan umum)
 * 2. Intent Fuzzy Command (Mendeteksi maksud perintah walau tanpa prefix)
 * 3. Conversational AI Fallback (Menjawab obrolan bebas layaknya asisten pintar)
 */

// Kamus Pola Intent Percakapan Cepat (Respon Instan Tanpa Delay API)
const QUICK_INTENTS = [
  {
    pattern: /^(halo|hai|hey|hei|p|halo bot|assalamualaikum|samlikum)\b/i,
    handler: (name) => `Halo kak ${name}! 👋 Ada yang bisa kubantu hari ini? Ketik *.menu* untuk melihat fitur lengkapku ya!`
  },
  {
    pattern: /^(siapa kamu|kamu siapa|nama kamu siapa|bot apa ini)\b/i,
    handler: () => `Aku adalah *NexusBot*, asisten WhatsApp pintar bertenaga AI yang siap membantumu dengan berbagai fitur menarik! 🤖✨`
  },
  {
    pattern: /^(siapa pemilikmu|siapa owner(mu)?|yang buat kamu siapa)\b/i,
    handler: () => `Aku dibuat dan dikembangkan oleh *Dapa*! Ketik *.owner* untuk informasi kontak lengkapnya ya. 👑`
  },
  {
    pattern: /^(terima kasih|makasih|thanks|tengkyu|arigato)\b/i,
    handler: (name) => `Sama-sama, kak ${name}! Senang bisa membantu. Kalau butuh bantuan lagi, panggil aku saja ya! 😊`
  },
  {
    pattern: /^(lagi apa|sedang apa|lagi sibuk ga)\b/i,
    handler: () => `Aku lagi standby 24 jam nih buat nemenin kamu dan ngebantuin berbagai tugas di WhatsApp! Ada apa nih? 🚀`
  },
  {
    pattern: /^(selamat pagi|pagi)\b/i,
    handler: (name) => `Selamat pagi kak ${name}! 🌅 Semoga harimu menyenangkan dan penuh semangat!`
  },
  {
    pattern: /^(selamat malam|malam)\b/i,
    handler: (name) => `Selamat malam kak ${name}! 🌙 Jangan lupa istirahat yang cukup ya!`
  }
];

// Deteksi Maksud Perintah Alami (Tanpa Prefix '.')
const COMMAND_SUGGESTIONS = [
  {
    keywords: ['stiker suara', 'stiker bersuara', 'stiker ada suara', 'sound sticker', 'stiker video suara'],
    suggestion: 'Mau bikin Sound Sticker (gambar + suara)? Kirim atau reply video bersuara dengan caption *.svid* (maks 5 detik), atau reply foto dengan *.svid <teks suara>*!'
  },
  {
    keywords: ['bikin stiker', 'buat stiker', 'jadikan stiker', 'ubah jadi stiker', 'convert stiker'],
    suggestion: 'Kamu ingin membuat stiker? Kirim foto atau video singkat dengan caption *.s* atau reply foto dengan ketik *.s* ya!'
  },
  {
    keywords: ['info gempa', 'gempa hari ini', 'gempa terkini', 'ada gempa'],
    command: 'gempa'
  },
  {
    keywords: ['quotes hari ini', 'kata motivasi', 'minta quotes'],
    command: 'quote'
  },
  {
    keywords: ['fakta unik', 'fakta dunia', 'bagi fakta'],
    command: 'fakta'
  },
  {
    keywords: ['pantun lucu', 'minta pantun', 'bacain pantun'],
    command: 'pantun'
  },
  {
    keywords: ['buka menu', 'lihat menu', 'daftar fitur', 'list menu'],
    command: 'menu'
  }
];

// Filter Kata Kasar / Toksik untuk Keamanan & Anti-Ban
const TOXIC_WORDS = ['lonte', 'kontol', 'memek', 'jembut', 'anjing', 'babi', 'bajingan', 'bangsat', 'tolol'];
export function isToxicText(text) {
  const lower = text.toLowerCase();
  return TOXIC_WORDS.some((word) => lower.includes(word));
}

/**
 * Proses pesan masuk menggunakan NLP Engine
 * @param {string} text - Isi pesan pengguna
 * @param {string} senderName - Nama pengguna pengirim
 * @returns {Promise<{ type: 'reply' | 'command' | 'ai', content: string }>}
 */
export async function processNLP(text, senderName = 'Sahabat') {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Cek Quick Intent Matcher
  for (const intent of QUICK_INTENTS) {
    if (intent.pattern.test(trimmed)) {
      return {
        type: 'reply',
        content: intent.handler(senderName)
      };
    }
  }

  // 2. Cek Command Intent Alami
  const lowerText = trimmed.toLowerCase();
  for (const item of COMMAND_SUGGESTIONS) {
    if (item.keywords.some((k) => lowerText.includes(k))) {
      if (item.command) {
        return {
          type: 'command',
          command: item.command
        };
      }
      return {
        type: 'reply',
        content: item.suggestion
      };
    }
  }

  // 3. Conversational Generative AI
  // Tambahkan prompt sistem agar AI berperilaku sebagai asisten WhatsApp yang sopan dan ramah
  const aiPrompt = `Kamu adalah asisten virtual WhatsApp pintar bernama NexusBot buatan Dapa. Balas pesan berikut secara natural, ramah, ringkas, dan santun dalam Bahasa Indonesia. Pesan dari ${senderName}: "${trimmed}"`;

  try {
    const aiResponse = await askAI(aiPrompt);
    return {
      type: 'ai',
      content: aiResponse
    };
  } catch (err) {
    return {
      type: 'reply',
      content: `Halo kak ${senderName}! Pesanmu sudah kubaca. Ada yang bisa kubantu? Ketik *.menu* untuk panduan fitur lengkap!`
    };
  }
}
