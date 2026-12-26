export interface ChatHistoryEntry {
  sender: string;
  pushName: string;
  text: string;
  timestamp: number;
}

const chatMemory = new Map<string, ChatHistoryEntry[]>();
const MAX_MESSAGES_PER_CHAT = 30;
const MAX_CHATS_TRACKED = 100;

export function recordAgentChatMessage(chatJid: string, sender: string, pushName: string, text: string): void {
  if (!chatJid || !text) return;
  const cleanText = text.trim().slice(0, 800);
  if (!cleanText) return;

  if (!chatMemory.has(chatJid)) {
    if (chatMemory.size >= MAX_CHATS_TRACKED) {
      const oldestKey = chatMemory.keys().next().value;
      if (oldestKey) chatMemory.delete(oldestKey);
    }
    chatMemory.set(chatJid, []);
  }

  const list = chatMemory.get(chatJid)!;
  list.push({
    sender,
    pushName: pushName || 'User',
    text: cleanText,
    timestamp: Date.now()
  });
  if (list.length > MAX_MESSAGES_PER_CHAT) {
    list.shift();
  }
}

export function getRecentAgentChatMessages(chatJid: string, limit = 15): ChatHistoryEntry[] {
  const list = chatMemory.get(chatJid) || [];
  return list.slice(-Math.max(1, Math.min(limit, MAX_MESSAGES_PER_CHAT)));
}

/**
 * Validasi URL publik untuk mencegah SSRF ke jaringan lokal/internal.
 */
export function isSafePublicUrl(urlStr: string): { safe: boolean; reason?: string; url?: URL } {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { safe: false, reason: 'URL tidak valid' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: 'Hanya protokol HTTP/HTTPS yang diizinkan' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { safe: false, reason: 'Akses ke host lokal diblokir demi keamanan' };
  }

  // Blokir IPv4 privat & link-local
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return { safe: false, reason: 'Akses ke IP privat/internal diblokir' };
    }
  }

  return { safe: true, url: parsed };
}

/**
 * Anti-Ban Action Guard untuk membatasi laju aksi agentic WhatsApp di Production.
 */
export class AgentSafetyGuard {
  private outboundTimestamps: number[] = [];
  private lastStatusPostAt = 0;
  private maxOutboundPerMinute: number;
  private statusCooldownMs: number;

  constructor(opts?: { maxOutboundPerMinute?: number; statusCooldownMs?: number }) {
    this.maxOutboundPerMinute = opts?.maxOutboundPerMinute ?? 10;
    this.statusCooldownMs = opts?.statusCooldownMs ?? 30_000;
  }

  createTurnBudget(maxMutations = 5): TurnActionBudget {
    return new TurnActionBudget(this, maxMutations);
  }

  checkAndRecordOutbound(): { ok: boolean; error?: string } {
    const now = Date.now();
    this.outboundTimestamps = this.outboundTimestamps.filter((ts) => now - ts < 60_000);
    if (this.outboundTimestamps.length >= this.maxOutboundPerMinute) {
      return {
        ok: false,
        error: `Anti-Ban Rate Limit: Maksimal ${this.maxOutboundPerMinute} aksi keluar per menit tercapai. Tunggu sebentar.`
      };
    }
    this.outboundTimestamps.push(now);
    return { ok: true };
  }

  checkAndRecordStatusPost(): { ok: boolean; error?: string } {
    const now = Date.now();
    const elapsed = now - this.lastStatusPostAt;
    if (elapsed < this.statusCooldownMs) {
      const waitSec = Math.ceil((this.statusCooldownMs - elapsed) / 1000);
      return {
        ok: false,
        error: `Anti-Ban Status Cooldown: Tunggu ${waitSec} detik sebelum memposting Status WA lagi.`
      };
    }
    this.lastStatusPostAt = now;
    return { ok: true };
  }
}

export class TurnActionBudget {
  private used = 0;
  public readonly toolsExecuted: string[] = [];
  private readonly globalGuard: AgentSafetyGuard;
  private readonly maxMutations: number;

  constructor(globalGuard: AgentSafetyGuard, maxMutations: number) {
    this.globalGuard = globalGuard;
    this.maxMutations = maxMutations;
  }

  consumeMutation(toolName: string, isStatusPost = false): { ok: boolean; error?: string } {
    if (this.used >= this.maxMutations) {
      return {
        ok: false,
        error: `Anti-Ban Turn Limit: Maksimal ${this.maxMutations} aksi mutasi WhatsApp dalam 1 perintah tercapai.`
      };
    }
    const globalCheck = this.globalGuard.checkAndRecordOutbound();
    if (!globalCheck.ok) return globalCheck;

    if (isStatusPost) {
      const statusCheck = this.globalGuard.checkAndRecordStatusPost();
      if (!statusCheck.ok) return statusCheck;
    }

    this.used += 1;
    this.toolsExecuted.push(toolName);
    return { ok: true };
  }

  recordReadTool(toolName: string): void {
    this.toolsExecuted.push(toolName);
  }
}

export const globalSafetyGuard = new AgentSafetyGuard();
