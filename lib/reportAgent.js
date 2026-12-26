import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomDelay } from './antiBan.js';
import { formatWhatsAppMarkdown } from './whatsappFormat.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const reportFilePath = path.join(__dirname, '..', 'session', 'report_agent.json');

let cachedTargets = null;

function loadTargets() {
  if (cachedTargets) return cachedTargets;
  try {
    if (fs.existsSync(reportFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(reportFilePath, 'utf8'));
      cachedTargets = Array.isArray(parsed?.targets)
        ? [...new Set(parsed.targets.map((v) => String(v).trim()).filter(Boolean))]
        : [];
    } else {
      cachedTargets = [];
    }
  } catch {
    cachedTargets = [];
  }
  return cachedTargets;
}

function saveTargets(targets) {
  cachedTargets = [...new Set(targets.map((v) => String(v).trim()).filter(Boolean))];
  try {
    const dir = path.dirname(reportFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpFile = `${reportFilePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpFile, JSON.stringify({ targets: cachedTargets }, null, 2));
    fs.renameSync(tmpFile, reportFilePath);
  } catch (err) {
    console.error('[ReportAgent Save Error]:', err.message);
  }
  return cachedTargets;
}

export function reloadReportTargets() {
  cachedTargets = null;
  return loadTargets();
}

export function getReportTargets() {
  return [...loadTargets()];
}

export function isReportTargetEnabled(jid) {
  return loadTargets().includes(String(jid || '').trim());
}

export function enableReportTarget(jid) {
  const clean = String(jid || '').trim();
  if (!clean) return { changed: false, targets: getReportTargets() };
  const list = loadTargets();
  const already = list.includes(clean);
  if (!already) {
    saveTargets([...list, clean]);
  }
  return { changed: !already, targets: getReportTargets() };
}

export function disableReportTarget(jid) {
  const clean = String(jid || '').trim();
  const list = loadTargets();
  const next = list.filter((t) => t !== clean);
  const changed = next.length < list.length;
  if (changed) saveTargets(next);
  return { changed, targets: getReportTargets() };
}

/**
 * Format JSON { judul, desc } menjadi pesan WhatsApp yang rapi (aman terhadap *, **, ##, backtick, dll).
 */
export function formatAgentReportMessage({ judul, desc }) {
  const cleanJudul = String(judul ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\*/g, '')
    .trim();
  const formattedDesc = formatWhatsAppMarkdown(String(desc ?? '').replace(/\r\n/g, '\n'));
  const maxDescLen = 3500;
  const safeDesc =
    formattedDesc.length > maxDescLen
      ? `${formattedDesc.slice(0, maxDescLen)}\n\n_... (ringkasan dipotong karena batas karakter WhatsApp)_`
      : formattedDesc;

  const waktuWib = new Date().toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour12: false
  });

  return (
    `📣 *${cleanJudul}*\n\n` +
    `${safeDesc}\n\n` +
    `────────────────────\n` +
    `🤖 _Agent Report • ${waktuWib} WIB_`
  );
}

/**
 * Mengirim laporan REST API ke seluruh grup/chat yang mengaktifkan .reportagent on
 * dengan jeda acak Anti-Ban antar pengiriman.
 */
export async function dispatchAgentReport({ judul, desc, sock, onLog }) {
  const targets = getReportTargets();
  const text = formatAgentReportMessage({ judul, desc });

  if (!targets.length) {
    onLog?.('REPORT', `Report "${judul}" diterima, tetapi belum ada chat/grup dengan .reportagent on`);
    return {
      ok: true,
      delivered: 0,
      failed: 0,
      targetsCount: 0,
      message: 'Laporan diterima, tetapi belum ada grup/chat yang mengaktifkan .reportagent on.',
      formattedPreview: text
    };
  }

  if (!sock || typeof sock.sendMessage !== 'function') {
    onLog?.('REPORT', `Report "${judul}" gagal dikirim: koneksi WhatsApp belum siap`);
    return {
      ok: false,
      delivered: 0,
      failed: targets.length,
      targetsCount: targets.length,
      error: 'Socket WhatsApp belum terhubung/siap.',
      formattedPreview: text
    };
  }

  let delivered = 0;
  let failed = 0;
  const errors = [];

  for (let i = 0; i < targets.length; i++) {
    const jid = targets[i];
    try {
      if (i > 0) {
        await randomDelay(1000, 1800);
      }
      await sock.sendMessage(jid, { text });
      delivered++;
    } catch (err) {
      failed++;
      errors.push({ jid, error: err?.message || String(err) });
    }
  }

  onLog?.('REPORT', `Agent report "${judul}" terkirim ke ${delivered}/${targets.length} target`);
  return {
    ok: delivered > 0 || failed === 0,
    delivered,
    failed,
    targetsCount: targets.length,
    errors: errors.length ? errors : undefined,
    formattedPreview: text
  };
}
