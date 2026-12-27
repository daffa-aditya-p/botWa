import express from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { groupCache, msgRetryCounterCache } from './antiBan.js';
import { config } from '../config.js';
import { processNLP } from './nlp.js';
import { getCuaca, getGempa, getRandomQuote, getRandomFakta, getRandomPantun, calculateMath } from './features.js';
import { dispatchAgentReport, getReportTargets } from './reportAgent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const htmlFilePath = path.join(__dirname, 'dashboard.html');

const app = express();
app.use(express.json({ limit: '1mb' }));

let activeWaSocket = null;
export function setActiveWhatsAppSocket(sock) {
  activeWaSocket = sock || null;
}
export function getActiveWhatsAppSocket() {
  return activeWaSocket;
}
export function getDashboardApp() {
  return app;
}

// Middleware opsional API Token untuk endpoint mutasi/webhook (aktif bila config.dashboard.apiToken atau env DASHBOARD_API_TOKEN diisi)
function requireOptionalApiToken(req, res, next) {
  const configuredToken = (config.dashboard?.apiToken || process.env.DASHBOARD_API_TOKEN || '').trim();
  if (!configuredToken) return next();

  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const headerKey = String(req.headers['x-api-key'] || '').trim();

  if (bearer === configuredToken || headerKey === configuredToken) {
    return next();
  }
  return res.status(401).json({ success: false, error: 'Unauthorized: API token tidak valid.' });
}

export const dashboardState = {
  status: 'CONNECTING',
  botName: config.botName || 'NexusBot',
  botNumber: '-',
  startTime: Date.now(),
  lastSnapshotTime: 0,
  metrics: {
    totalMessages: 0,
    totalCommands: 0,
    totalMenfess: 0,
    totalStickers: 0,
    totalNLP: 0
  },
  metricHistory: [],
  logs: []
};

// Snapshot time-series data untuk grafik sparkline
function recordMetricSnapshot() {
  const mem = process.memoryUsage();
  dashboardState.metricHistory.push({
    time: new Date().toLocaleTimeString('id-ID', { hour12: false }),
    timestamp: Date.now(),
    messages: dashboardState.metrics.totalMessages,
    commands: dashboardState.metrics.totalCommands,
    stickers: dashboardState.metrics.totalStickers,
    menfess: dashboardState.metrics.totalMenfess,
    nlp: dashboardState.metrics.totalNLP,
    rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
    heapMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1))
  });
  if (dashboardState.metricHistory.length > 25) {
    dashboardState.metricHistory.shift();
  }
}

// Pre-seed snapshot awal agar grafik sparkline terisi saat startup
for (let i = 5; i >= 0; i--) {
  const pastTime = new Date(Date.now() - i * 5000).toLocaleTimeString('id-ID', { hour12: false });
  const mem = process.memoryUsage();
  dashboardState.metricHistory.push({
    time: pastTime,
    timestamp: Date.now() - i * 5000,
    messages: 0,
    commands: 0,
    stickers: 0,
    menfess: 0,
    nlp: 0,
    rssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
    heapMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1))
  });
}

// Rekam snapshot metrik berkala setiap 5 detik
const snapshotInterval = setInterval(recordMetricSnapshot, 5000);
if (snapshotInterval.unref) {
  snapshotInterval.unref();
}

export function addDashboardLog(type, message) {
  const now = new Date();
  const timestamp = now.toLocaleTimeString('id-ID', { hour12: false });
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp,
    iso: now.toISOString(),
    type: String(type || 'INFO').toUpperCase(),
    message: String(message || '')
  };
  dashboardState.logs.unshift(entry);
  if (dashboardState.logs.length > 150) {
    dashboardState.logs.pop();
  }
  return entry;
}

export function incrementMetric(key) {
  if (dashboardState.metrics[key] !== undefined) {
    dashboardState.metrics[key]++;
  }
}

export function updateDashboardStatus(status, botData = {}) {
  dashboardState.status = status;
  if (botData.name) dashboardState.botName = botData.name;
  if (botData.number) dashboardState.botNumber = botData.number;
}

app.get('/', (req, res) => {
  if (fs.existsSync(htmlFilePath)) {
    res.sendFile(htmlFilePath);
  } else {
    res.status(404).send('Dashboard UI file not found.');
  }
});

app.get('/api/status', (req, res) => {
  const uptimeSec = Math.floor((Date.now() - dashboardState.startTime) / 1000);
  const memUsage = process.memoryUsage();
  const totalMemMb = Math.round(os.totalmem() / 1024 / 1024);
  const freeMemMb = Math.round(os.freemem() / 1024 / 1024);

  res.json({
    status: dashboardState.status,
    botName: dashboardState.botName,
    botNumber: dashboardState.botNumber,
    prefix: config.prefix,
    uptimeSec,
    startTime: dashboardState.startTime,
    memory: {
      rssMb: (memUsage.rss / 1024 / 1024).toFixed(1),
      heapMb: (memUsage.heapUsed / 1024 / 1024).toFixed(1),
      heapTotalMb: (memUsage.heapTotal / 1024 / 1024).toFixed(1),
      systemTotalMb: totalMemMb,
      systemFreeMb: freeMemMb
    },
    system: {
      platform: `${os.platform()} (${os.arch()})`,
      nodeVersion: process.version,
      cpuCount: typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 1),
      pid: process.pid,
      uptime: Math.floor(os.uptime())
    },
    antiBan: {
      simulateTyping: config.antiBan.simulateTyping,
      minTypingDelayMs: config.antiBan.minTypingDelayMs || 1200,
      maxTypingDelayMs: config.antiBan.maxTypingDelayMs || 3000,
      cooldownMs: config.antiBan.userCooldownMs,
      groupMetadataCacheTTL: config.antiBan.groupMetadataCacheTTL || 300,
      markOnlineOnConnect: config.antiBan.markOnlineOnConnect,
      syncFullHistory: config.antiBan.syncFullHistory,
      cacheKeysCount: groupCache.keys().length,
      retryCacheKeysCount: msgRetryCounterCache.keys().length
    },
    metrics: dashboardState.metrics,
    metricHistory: dashboardState.metricHistory,
    logs: dashboardState.logs.slice(0, 60)
  });
});

app.get('/api/logs', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 150);
  const type = req.query.type ? req.query.type.toUpperCase() : null;
  const search = req.query.search ? req.query.search.toLowerCase() : null;

  let filtered = dashboardState.logs;
  if (type && type !== 'ALL') {
    filtered = filtered.filter((l) => l.type === type);
  }
  if (search) {
    filtered = filtered.filter((l) => l.message.toLowerCase().includes(search) || l.type.toLowerCase().includes(search));
  }

  res.json({
    total: dashboardState.logs.length,
    filteredCount: filtered.length,
    logs: filtered.slice(0, limit)
  });
});

app.get('/api/logs/export', (req, res) => {
  const data = JSON.stringify(dashboardState.logs, null, 2);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="bot-audit-logs-${Date.now()}.json"`);
  res.send(data);
});

app.post('/api/actions/clear-cache', (req, res) => {
  const groupCount = groupCache.keys().length;
  const retryCount = msgRetryCounterCache.keys().length;
  groupCache.flushAll();
  msgRetryCounterCache.flushAll();
  addDashboardLog('ANTI-BAN', `Cache dibersihkan (${groupCount} group keys, ${retryCount} retry keys).`);
  res.json({
    success: true,
    message: `Cache berhasil dibersihkan (${groupCount} group metadata, ${retryCount} retry keys)!`
  });
});

app.post('/api/actions/clear-logs', (req, res) => {
  dashboardState.logs = [];
  res.json({ success: true, message: 'Seluruh log audit berhasil dibersihkan.' });
});

app.post('/api/actions/test-nlp', async (req, res) => {
  try {
    const text = (req.body.text || '').trim();
    const senderName = req.body.senderName || 'Tester';
    if (!text) {
      return res.status(400).json({ success: false, error: 'Teks uji tidak boleh kosong' });
    }

    const t0 = Date.now();
    const result = await processNLP(text, senderName);
    const latencyMs = Date.now() - t0;

    res.json({
      success: true,
      text,
      senderName,
      result: result || { type: 'none', content: 'Tidak ada kecocokan intent' },
      latencyMs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Internal error' });
  }
});

app.post('/api/actions/test-feature', async (req, res) => {
  try {
    const feature = (req.body.feature || '').toLowerCase();
    const param = (req.body.param || '').trim();
    const t0 = Date.now();
    let result = null;

    if (feature === 'gempa') {
      result = await getGempa();
    } else if (feature === 'cuaca') {
      result = await getCuaca(param || 'Jakarta');
    } else if (feature === 'calc') {
      result = calculateMath(param || '100 * 5 + 25');
    } else if (feature === 'quote') {
      result = getRandomQuote();
    } else if (feature === 'fakta') {
      result = getRandomFakta();
    } else if (feature === 'pantun') {
      result = getRandomPantun();
    } else {
      return res.status(400).json({ success: false, error: 'Fitur tidak valid' });
    }

    const latencyMs = Date.now() - t0;
    res.json({
      success: true,
      feature,
      result,
      latencyMs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Error executing feature' });
  }
});

app.post('/api/actions/simulate-activity', (req, res) => {
  const sampleEvents = [
    { type: 'CMD', msg: '.menu (6281234567890)' },
    { type: 'STICKER', msg: 'Stiker berhasil dibuat untuk Alex' },
    { type: 'NLP', msg: 'Auto-reply ke Rina' },
    { type: 'MENFESS', msg: 'Menfess terkirim ke +6289876543210' },
    { type: 'ANTI-BAN', msg: 'User rate limiter cooldown aktif untuk 6285551234' }
  ];
  const rand = sampleEvents[Math.floor(Math.random() * sampleEvents.length)];
  addDashboardLog(rand.type, rand.msg);
  incrementMetric('totalMessages');
  if (rand.type === 'CMD') incrementMetric('totalCommands');
  if (rand.type === 'STICKER') incrementMetric('totalStickers');
  if (rand.type === 'MENFESS') incrementMetric('totalMenfess');
  if (rand.type === 'NLP') incrementMetric('totalNLP');

  res.json({
    success: true,
    message: `Event [${rand.type}] berhasil disimulasikan!`,
    event: rand
  });
});

// Webhook REST API untuk laporan dari agent eksternal
app.get('/api/agent-report/status', (_req, res) => {
  const targets = getReportTargets();
  res.json({
    success: true,
    whatsappConnected: Boolean(activeWaSocket),
    enabledTargetsCount: targets.length,
    targets
  });
});

async function handleAgentReportWebhook(req, res) {
  try {
    const body = req.body || {};
    const judulRaw = body.judul ?? body.title;
    const descRaw = body.desc ?? body.description;

    if (typeof judulRaw !== 'string' || !judulRaw.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Field "judul" (string tidak kosong) wajib diisi.'
      });
    }
    if (typeof descRaw !== 'string' || !descRaw.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Field "desc" (string tidak kosong) wajib diisi.'
      });
    }

    const result = await dispatchAgentReport({
      judul: judulRaw.trim(),
      desc: descRaw,
      sock: activeWaSocket,
      onLog: addDashboardLog
    });

    if (!result.ok && result.targetsCount > 0 && result.delivered === 0) {
      return res.status(503).json({
        success: false,
        ...result
      });
    }

    return res.json({
      success: true,
      ...result
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Gagal memproses agent report.'
    });
  }
}

app.post('/api/agent-report', requireOptionalApiToken, handleAgentReportWebhook);
app.post('/api/report', requireOptionalApiToken, handleAgentReportWebhook);

// Tangani JSON payload tidak valid dengan response JSON rapi
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      error: 'Format JSON tidak valid. Pastikan karakter khusus pada "judul"/"desc" di-escape dalam JSON.'
    });
  }
  return next(err);
});

export function startDashboard(port = 3000) {
  return new Promise((resolve, reject) => {
    try {
      const server = app.listen(port, '0.0.0.0', () => {
        resolve(server);
      });
      server.on('error', (err) => {
        reject(err);
      });
    } catch (e) {
      reject(e);
    }
  });
}
