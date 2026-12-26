import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  proto,
  initAuthCreds,
  BufferJSON,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason
} from '@rexxhayanasi/elaina-baileys';

const PRESERVED_CONFIG_FILES = new Set([
  'report_agent.json',
  'group_settings.json',
  'agent_config.json',
  'channel_config.json'
]);

const PRESERVED_DIRS = new Set([
  'annotation_stickers'
]);

const AUTH_FILE_PREFIXES = [
  'pre-key-',
  'session-',
  'sender-key-',
  'identity-key-',
  'app-state-sync-',
  'device-list-',
  'tctoken-',
  'lid-mapping-'
];

const AUTH_EXACT_FILES = new Set([
  'creds.json',
  'creds.json.bak',
  '_lid_map.json',
  '_lid_map.json.bak',
  '_wa_version.json'
]);

/**
 * Tulis file secara atomik (tulis ke file sementara lalu rename)
 * agar tidak pernah corrupt / 0-byte saat bot dimatikan mendadak (Ctrl+C / mati daya).
 */
export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Baca JSON Baileys dengan pemulihan otomatis dari file .bak jika file utama corrupt/kosong.
 */
async function readJsonWithBackup(filePath) {
  const tryParse = async (target) => {
    const raw = await readFile(target, 'utf8');
    if (!raw || !raw.trim()) throw new Error('File kosong');
    return JSON.parse(raw, BufferJSON.reviver);
  };

  try {
    return await tryParse(filePath);
  } catch (primaryErr) {
    const bakPath = `${filePath}.bak`;
    if (existsSync(bakPath)) {
      try {
        const recovered = await tryParse(bakPath);
        await atomicWriteFile(filePath, JSON.stringify(recovered, BufferJSON.replacer)).catch(() => {});
        console.warn(`[AUTH RECOVERY] "${path.basename(filePath)}" corrupt/kosong, dipulihkan dari backup (.bak)!`);
        return recovered;
      } catch {
        // Backup juga gagal
      }
    }
    if (primaryErr?.code !== 'ENOENT') {
      console.warn(`[AUTH WARN] Gagal membaca "${path.basename(filePath)}": ${primaryErr.message}`);
    }
    return null;
  }
}

/**
 * Auth State anti-corrupt (pengganti drop-in useMultiFileAuthState tanpa mengubah node_modules):
 * - Atomic write (temp + rename) untuk semua file kunci & creds.json
 * - Backup otomatis creds.json.bak + auto-recovery saat startup
 * - Konsolidasi lid-mapping baru ke satu file _lid_map.json (tetap bisa baca file lama)
 * - Method flush() agar shutdown (Ctrl+C / SIGTERM) menunggu semua tulisan selesai
 */
export async function useSafeMultiFileAuthState(folder) {
  const info = await stat(folder).catch(() => null);
  if (info && !info.isDirectory()) {
    throw new Error(`Path session "${folder}" bukan direktori.`);
  }
  if (!info) {
    await mkdir(folder, { recursive: true });
  }

  const fixFileName = (file) => String(file || '').replace(/\//g, '__').replace(/:/g, '-');
  const credsPath = path.join(folder, 'creds.json');
  const credsBakPath = path.join(folder, 'creds.json.bak');
  const lidMapPath = path.join(folder, '_lid_map.json');

  // Antrean serial per file + tracking semua promise aktif untuk flush() saat shutdown
  const fileQueues = new Map();
  const inFlight = new Set();

  const runSerial = (key, work) => {
    const prev = fileQueues.get(key) || Promise.resolve();
    const next = prev.then(work, work);
    inFlight.add(next);
    next.finally(() => {
      inFlight.delete(next);
      if (fileQueues.get(key) === next) {
        fileQueues.delete(key);
      }
    });
    fileQueues.set(key, next);
    return next;
  };

  // Load creds.json dengan pemulihan .bak otomatis
  const creds = (await readJsonWithBackup(credsPath)) || initAuthCreds();

  // Load cache LID mapping terkonsolidasi
  let lidMap = (await readJsonWithBackup(lidMapPath)) || {};
  let lidSaveTimer = null;
  let lidDirty = false;

  const flushLidMap = async () => {
    if (lidSaveTimer) {
      clearTimeout(lidSaveTimer);
      lidSaveTimer = null;
    }
    if (!lidDirty) return;
    lidDirty = false;
    const snapshot = JSON.stringify(lidMap);
    await runSerial(lidMapPath, () => atomicWriteFile(lidMapPath, snapshot));
  };

  const scheduleLidSave = () => {
    lidDirty = true;
    if (lidSaveTimer) return;
    lidSaveTimer = setTimeout(() => {
      lidSaveTimer = null;
      flushLidMap().catch(() => {});
    }, 1500);
    if (lidSaveTimer.unref) lidSaveTimer.unref();
  };

  const readKeyData = async (category, id) => {
    if (category === 'lid-mapping') {
      if (Object.hasOwn(lidMap, id)) {
        return lidMap[id];
      }
      // Kompatibilitas mundur dengan file lama lid-mapping-*.json
      const legacyPath = path.join(folder, fixFileName(`${category}-${id}.json`));
      const legacyVal = await readJsonWithBackup(legacyPath);
      if (legacyVal !== null) {
        lidMap[id] = legacyVal;
        scheduleLidSave();
      }
      return legacyVal;
    }

    const filePath = path.join(folder, fixFileName(`${category}-${id}.json`));
    return readJsonWithBackup(filePath);
  };

  const writeKeyData = async (category, id, value) => {
    if (category === 'lid-mapping') {
      if (value === null || value === undefined) {
        delete lidMap[id];
      } else {
        lidMap[id] = value;
      }
      scheduleLidSave();
      return;
    }

    const filePath = path.join(folder, fixFileName(`${category}-${id}.json`));
    if (value === null || value === undefined) {
      return runSerial(filePath, async () => {
        await unlink(filePath).catch(() => {});
      });
    }
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    return runSerial(filePath, () => atomicWriteFile(filePath, serialized));
  };

  const saveCreds = async () => {
    const serialized = JSON.stringify(creds, BufferJSON.replacer);
    return runSerial(credsPath, async () => {
      await atomicWriteFile(credsPath, serialized);
      // Simpan backup hanya jika sesi sudah terdaftar (atau belum ada backup)
      if (creds?.registered || !existsSync(credsBakPath)) {
        await atomicWriteFile(credsBakPath, serialized).catch(() => {});
      }
    });
  };

  const flush = async () => {
    await saveCreds().catch(() => {});
    await flushLidMap().catch(() => {});
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readKeyData(type, id);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              tasks.push(writeKeyData(category, id, data[category][id]));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds,
    flush
  };
}

/**
 * Hapus HANYA file sesi/kunci WhatsApp saat benar-benar logout (401),
 * tanpa menghapus konfigurasi bot (report_agent.json, group_settings.json, agent_config.json, channel_config.json, annotation_stickers/).
 */
export async function clearAuthFilesOnly(folder) {
  const { readdir } = await import('node:fs/promises');
  let entries = [];
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (PRESERVED_DIRS.has(entry.name)) continue;
      continue;
    }
    if (PRESERVED_CONFIG_FILES.has(entry.name)) continue;

    const isAuthFile =
      AUTH_EXACT_FILES.has(entry.name) ||
      entry.name.endsWith('.tmp') ||
      AUTH_FILE_PREFIXES.some((prefix) => entry.name.startsWith(prefix));

    if (isAuthFile) {
      await unlink(path.join(folder, entry.name)).catch(() => {});
      removed++;
    }
  }
  return removed;
}

/**
 * Simpan & muat versi WA Web terakhir yang berhasil dipakai agar tidak jatuh ke versi kuno 2024.
 */
export async function loadFallbackWaVersion(folder) {
  const verPath = path.join(folder, '_wa_version.json');
  try {
    const data = await readJsonWithBackup(verPath);
    if (Array.isArray(data?.version) && data.version.length === 3) {
      return data.version;
    }
  } catch {
    // Abaikan
  }
  return DEFAULT_CONNECTION_CONFIG.version;
}

export async function saveCachedWaVersion(folder, version) {
  if (!Array.isArray(version) || version.length !== 3) return;
  const verPath = path.join(folder, '_wa_version.json');
  await atomicWriteFile(verPath, JSON.stringify({ version, updatedAt: new Date().toISOString() })).catch(() => {});
}

export function formatDisconnectReason(statusCode) {
  switch (statusCode) {
    case DisconnectReason.loggedOut:
      return 'Perangkat di-logout dari WhatsApp di HP (401)';
    case DisconnectReason.forbidden:
      return 'Akses ditolak / sesi tidak sah (403)';
    case 405:
      return 'Versi WhatsApp Web ditolak / handshake gagal (405)';
    case DisconnectReason.timedOut:
    case DisconnectReason.connectionLost:
      return `Koneksi timeout/terputus (${statusCode})`;
    case DisconnectReason.connectionClosed:
      return 'Koneksi ditutup oleh server (428)';
    case DisconnectReason.connectionReplaced:
      return 'Sesi digantikan oleh instance bot lain yang berjalan bersamaan (440)';
    case DisconnectReason.badSession:
      return 'File sesi rusak / perlu sinkronisasi ulang (500)';
    case DisconnectReason.unavailableService:
      return 'Server WhatsApp sementara sibuk (503)';
    case DisconnectReason.restartRequired:
      return 'WhatsApp meminta restart koneksi (515)';
    default:
      return `Kode tidak dikenal (${statusCode || 'unknown'})`;
  }
}
