try {
  process.loadEnvFile?.();
} catch {}

const envOwners = process.env.OWNER_NUMBER
  ? process.env.OWNER_NUMBER.split(',').map((v) => v.trim()).filter(Boolean)
  : [];

export const config = {
  botName: 'NexusBot',
  ownerNumber: envOwners.length ? envOwners : ['628xxxxxxxxxx'],
  prefix: '.',

  sticker: {
    packName: 'By Bot',
    authorName: 'by Dapa',
    maxDurationSec: 10
  },

  channel: {
    defaultChannelJid: '',
    cooldownMs: 15000
  },

  dashboard: {
    enabled: true,
    port: 3000,
    // Isi via DASHBOARD_API_TOKEN di .env jika dashboard/webhook diekspos ke publik
    apiToken: process.env.DASHBOARD_API_TOKEN || ''
  },

  // Mini Browser in-bubble (Reader Mode default karena CSP WebView WA memblokir connect-src 'none')
  browser: {
    enabled: true,
    liveWs: false,
    wsUrl: process.env.BROWSER_WS_URL || 'wss://app.daffadev.my.id/ws/browser',
    tokenTtlMs: 30 * 60 * 1000,
    maxConnections: 10,
    maxImageBytes: 120 * 1024,
    cooldownMs: 8000
  },

  // Catur in-bubble berbasis Rook-NNUE 3.0 (native C++ UCI di Termux)
  chess: {
    rookBin: process.env.ROOK_BIN || '/data/data/com.termux/files/home/rook-nnue/rook-v3-cl',
    rookEval: process.env.ROOK_EVAL || '/data/data/com.termux/files/home/rook-nnue/rook-nnue.bin',
    defaultElo: 1800,
    defaultMovetimeMs: 500
  },

  nlp: {
    autoReplyPrivate: true,
    replyMentionsGroup: true
  },

  // Konfigurasi Agentic AI (Google ADK + failover Gemini <-> Groq)
  agent: {
    enabled: true,
    model: 'gemini-3.5-flash-lite',
    apiKey: process.env.GOOGLE_GENAI_API_KEY || '',
    groqApiKey: process.env.GROQ_API_KEY || ''
  },

  menfess: {
    enabled: true,
    cooldownMs: 120000
  },

  // Pengaman Anti-Ban dasar
  antiBan: {
    markOnlineOnConnect: false,
    syncFullHistory: false,
    simulateTyping: true,
    minTypingDelayMs: 1200,
    maxTypingDelayMs: 3000,
    userCooldownMs: 3500,
    groupMetadataCacheTTL: 300,
    reconnectDelayMs: 5000,
    maxReconnectAttempts: 5
  }
};
