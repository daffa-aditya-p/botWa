import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isTunnelOnly = process.argv.includes('--tunnel-only');
const isDryCheck = process.argv.includes('--check');

const configPath = process.env.CLOUDFLARED_CONFIG || path.join(os.homedir(), '.cloudflared', 'config.yml');
const watchArgs = [
  '--watch',
  '--watch-preserve-output',
  '--watch-path=index.js',
  '--watch-path=config.js',
  '--watch-path=lib',
  '--watch-path=src',
  'index.js'
];

let botProc = null;
let tunnelProc = null;
let tunnelRetryTimer = null;
let tunnelAttempts = 0;
let shuttingDown = false;

function hasCloudflared() {
  try {
    execSync('command -v cloudflared', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isTunnelAlreadyRunning() {
  try {
    const out = execSync('pgrep -x cloudflared || true', { encoding: 'utf8' }).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

function prefixStream(stream, label) {
  if (!stream) return;
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      if (line.includes('Registered tunnel connection')) {
        tunnelAttempts = 0;
      }
      // Ringkas log cloudflared agar output bot tetap mudah dibaca
      if (
        line.includes('Registered tunnel connection') ||
        line.includes('ERR') ||
        line.includes('FTL') ||
        line.includes('failed') ||
        line.includes('Cannot')
      ) {
        console.log(`[${label}] ${line}`);
      }
    }
  });
}

function startTunnel() {
  if (shuttingDown) return;
  if (!hasCloudflared()) {
    console.log('[TUNNEL] cloudflared tidak ditemukan, tunnel dilewati.');
    return;
  }
  if (!fs.existsSync(configPath)) {
    console.log(`[TUNNEL] Config tidak ditemukan di ${configPath}, tunnel dilewati.`);
    return;
  }
  if (isTunnelAlreadyRunning()) {
    console.log('[TUNNEL] cloudflared sudah berjalan di sesi lain, memakai tunnel yang aktif.');
    return;
  }

  console.log(`[TUNNEL] Menyalakan Cloudflare Tunnel (${configPath})...`);
  tunnelProc = spawn('cloudflared', ['tunnel', '--config', configPath, 'run'], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  prefixStream(tunnelProc.stdout, 'TUNNEL');
  prefixStream(tunnelProc.stderr, 'TUNNEL');

  tunnelProc.on('error', (err) => {
    console.log(`[TUNNEL] Gagal menjalankan cloudflared: ${err.message}`);
  });

  tunnelProc.on('exit', (code, signal) => {
    tunnelProc = null;
    if (shuttingDown) return;
    tunnelAttempts++;
    const delayMs = Math.min(3000 * tunnelAttempts, 15000);
    console.log(`[TUNNEL] Berhenti (code=${code ?? '-'}, signal=${signal ?? '-'}). Coba lagi dalam ${delayMs / 1000}s...`);
    tunnelRetryTimer = setTimeout(startTunnel, delayMs);
  });
}

function startBot() {
  if (shuttingDown || isTunnelOnly) return;
  console.log('[DEV] Menjalankan bot dengan auto-restart (node --watch)...');
  botProc = spawn(process.execPath, watchArgs, {
    stdio: 'inherit'
  });
  botProc.on('exit', (code) => {
    botProc = null;
    if (!shuttingDown) {
      shutdown('BOT_EXIT', code ?? 0);
    }
  });
}

function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (tunnelRetryTimer) {
    clearTimeout(tunnelRetryTimer);
    tunnelRetryTimer = null;
  }

  const pending = [];
  if (tunnelProc && !tunnelProc.killed) {
    const tp = tunnelProc;
    pending.push(
      new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          try { tp.kill('SIGKILL'); } catch {}
          resolve();
        }, 1800);
        if (forceTimer.unref) forceTimer.unref();
        tp.once('exit', () => { clearTimeout(forceTimer); resolve(); });
        try { tp.kill('SIGTERM'); } catch { clearTimeout(forceTimer); resolve(); }
      })
    );
  }
  if (botProc && !botProc.killed) {
    const bp = botProc;
    pending.push(
      new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          try { bp.kill('SIGKILL'); } catch {}
          resolve();
        }, 3500);
        if (forceTimer.unref) forceTimer.unref();
        bp.once('exit', () => { clearTimeout(forceTimer); resolve(); });
        try { bp.kill('SIGTERM'); } catch { clearTimeout(forceTimer); resolve(); }
      })
    );
  }

  if (signal !== 'BOT_EXIT') {
    console.log(`\n[DEV] Menerima ${signal}, menghentikan bot & tunnel secara aman...`);
  }
  Promise.all(pending).finally(() => process.exit(exitCode));
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

if (isDryCheck) {
  console.log(JSON.stringify({
    cloudflaredInstalled: hasCloudflared(),
    configExists: fs.existsSync(configPath),
    configPath,
    tunnelAlreadyRunning: isTunnelAlreadyRunning()
  }));
  process.exit(0);
}

startTunnel();
startBot();
