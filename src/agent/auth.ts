import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Saat dikompilasi ke dist/agent/, root proyek berada 2 level di atasnya
const projectRoot = path.resolve(__dirname, '..', '..');
const configFilePath = path.join(projectRoot, 'session', 'agent_config.json');

export interface AgentStoredConfig {
  enabled: boolean;
  apiKey: string;
  model: string;
  allowedUsers: string[];
}

const DEFAULT_AGENT_CONFIG: AgentStoredConfig = {
  enabled: true,
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  allowedUsers: []
};

let cachedConfig: AgentStoredConfig | null = null;

export function normalizePhoneDigits(raw: string = ''): string {
  const base = String(raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  if (!base) return '';
  if (base.startsWith('08')) return `62${base.slice(1)}`;
  return base;
}

export function getAgentConfig(): AgentStoredConfig {
  if (!cachedConfig) {
    try {
      if (fs.existsSync(configFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(configFilePath, 'utf8'));
        cachedConfig = {
          enabled: parsed.enabled !== false,
          apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
          model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : DEFAULT_AGENT_CONFIG.model,
          allowedUsers: Array.isArray(parsed.allowedUsers)
            ? [...new Set(parsed.allowedUsers.map((v: unknown) => normalizePhoneDigits(String(v))).filter(Boolean))]
            : []
        };
      } else {
        cachedConfig = { ...DEFAULT_AGENT_CONFIG, allowedUsers: [] };
      }
    } catch {
      cachedConfig = { ...DEFAULT_AGENT_CONFIG, allowedUsers: [] };
    }
  }
  return cachedConfig;
}

function persistAgentConfig(cfg: AgentStoredConfig): void {
  cachedConfig = cfg;
  try {
    const dir = path.dirname(configFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configFilePath, JSON.stringify(cfg, null, 2));
  } catch (err) {
    console.error('[AgentConfig Save Error]:', err instanceof Error ? err.message : String(err));
  }
}

export function reloadAgentConfigFromDisk(): AgentStoredConfig {
  cachedConfig = null;
  return getAgentConfig();
}

export function resolveGeminiApiKey(configOverride?: string): string {
  const stored = getAgentConfig();
  const storedKey = stored.apiKey?.trim() || '';
  if (storedKey && !storedKey.startsWith('gsk_')) return storedKey;
  if (configOverride?.trim() && !configOverride.trim().startsWith('gsk_')) return configOverride.trim();
  return (
    process.env.GOOGLE_GENAI_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    storedKey ||
    configOverride?.trim() ||
    process.env.GROQ_API_KEY?.trim() ||
    ''
  );
}

export function resolveGroqApiKey(configGroqOverride?: string, configPrimaryOverride?: string): string {
  const stored = getAgentConfig();
  const storedKey = stored.apiKey?.trim() || '';
  if (storedKey.startsWith('gsk_')) return storedKey;
  if (configGroqOverride?.trim()) return configGroqOverride.trim();
  if (configPrimaryOverride?.trim().startsWith('gsk_')) return configPrimaryOverride.trim();
  return process.env.GROQ_API_KEY?.trim() || '';
}

export function setAgentApiKey(apiKey: string): AgentStoredConfig {
  const cfg = getAgentConfig();
  cfg.apiKey = apiKey.trim();
  persistAgentConfig(cfg);
  return cfg;
}

export function setAgentModel(model: string): AgentStoredConfig {
  const cfg = getAgentConfig();
  cfg.model = model.trim() || DEFAULT_AGENT_CONFIG.model;
  persistAgentConfig(cfg);
  return cfg;
}

export function allowAgentUser(target: string): { added: boolean; digits: string; allowedUsers: string[] } {
  const digits = normalizePhoneDigits(target);
  const cfg = getAgentConfig();
  if (!digits || digits.length < 7) {
    return { added: false, digits: '', allowedUsers: cfg.allowedUsers };
  }
  const already = cfg.allowedUsers.includes(digits);
  if (!already) {
    cfg.allowedUsers.push(digits);
    persistAgentConfig(cfg);
  }
  return { added: !already, digits, allowedUsers: [...cfg.allowedUsers] };
}

export function revokeAgentUser(target: string): { removed: boolean; digits: string; allowedUsers: string[] } {
  const digits = normalizePhoneDigits(target);
  const cfg = getAgentConfig();
  const before = cfg.allowedUsers.length;
  cfg.allowedUsers = cfg.allowedUsers.filter((u) => u !== digits);
  const removed = cfg.allowedUsers.length < before;
  if (removed) persistAgentConfig(cfg);
  return { removed, digits, allowedUsers: [...cfg.allowedUsers] };
}

export interface MinimalMessageForAuth {
  key?: {
    fromMe?: boolean | null;
    participant?: string | null;
    participantAlt?: string | null;
    remoteJidAlt?: string | null;
  };
}

export function isAgentAuthorized(
  senderJid: string,
  m: MinimalMessageForAuth | null | undefined,
  sock: unknown,
  isOwnerFn: (senderJid: string, m: unknown, sock: unknown) => boolean
): { authorized: boolean; isOwner: boolean; actorDigits: string } {
  const ownerCheck = isOwnerFn(senderJid, m, sock);
  const candidateRaws = [
    m?.key?.participantAlt,
    m?.key?.participant,
    m?.key?.remoteJidAlt,
    senderJid
  ].filter((v): v is string => Boolean(v));

  const candidateDigits = candidateRaws.map(normalizePhoneDigits).filter(Boolean);
  const actorDigits = candidateDigits[0] || '';

  if (ownerCheck) {
    return { authorized: true, isOwner: true, actorDigits };
  }

  const cfg = getAgentConfig();
  if (!cfg.enabled) {
    return { authorized: false, isOwner: false, actorDigits };
  }

  const allowed = candidateDigits.some((d) => cfg.allowedUsers.includes(d));
  return { authorized: allowed, isOwner: false, actorDigits };
}
