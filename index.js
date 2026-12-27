import makeWASocket, {
  DisconnectReason,
  Browsers,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  downloadContentFromMessage,
  normalizeMessageContent
} from '@rexxhayanasi/elaina-baileys';
import pino from 'pino';
import readline from 'readline';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { config } from './config.js';
import { log, color } from './lib/color.js';
import { groupCache, msgRetryCounterCache, safeReply, sendSoundSticker, rateLimiter, delay } from './lib/antiBan.js';
import {
  generateMenu,
  askAI,
  getGempa,
  getCuaca,
  getRandomQuote,
  getRandomFakta,
  getRandomPantun,
  calculateMath
} from './lib/features.js';
import { createSticker, createSoundSticker, stickerToImage } from './lib/sticker.js';
import { startDashboard, updateDashboardStatus, incrementMetric, addDashboardLog, setActiveWhatsAppSocket, getActiveWhatsAppSocket, getDashboardApp } from './lib/dashboard.js';
import { sendMenfess, addOptOut } from './lib/menfess.js';
import { processNLP } from './lib/nlp.js';
import {
  isOwner,
  getActiveChannel,
  saveActiveChannel,
  resolveChannelTarget,
  listChannels,
  publishChannelStatus,
  publishChannelPost
} from './lib/channel.js';
import {
  getGroupSettings,
  isGroupBotEnabled,
  getGroupRoles,
  cacheGroupMessageForAntiDelete,
  popCachedDeletedMessage,
  runGroupAutoMod,
  handleGroupParticipantsEvent
} from './lib/groupManager.js';
import { handleGroupCommand } from './lib/groupCommands.js';
import { handleAgentCommand } from './lib/agentCommands.js';
import { handleStickerAnnotationCommand } from './lib/stickerAnnotation.js';
import { handleMiniBrowserCommand, attachBrowserWebSocket } from './lib/miniBrowser.js';
import { handleChessCommand, closeRookEngine } from './lib/chessGame.js';
import { attachChessRoutes, attachChessWebSocket } from './lib/chessArena.js';
import {
  useSafeMultiFileAuthState,
  clearAuthFilesOnly,
  loadFallbackWaVersion,
  saveCachedWaVersion,
  formatDisconnectReason
} from './lib/safeAuthState.js';
import { recordAgentChatMessage } from './src/agent/guard.ts';

async function downloadMedia(targetMessage, type) {
  const stream = await downloadContentFromMessage(targetMessage, type);
  let buffer = Buffer.from([]);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
  }
  return buffer;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sessionDir = path.join(__dirname, 'session');

const getPhoneNumberPrompt = async () => {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  const question = (query) => new Promise((resolve) => rl.question(query, resolve));
  let phoneNumber = await question(`${color.green}? Masukkan nomor WhatsApp Anda: ${color.reset}`);
  phoneNumber = phoneNumber.replace(/[^0-9]/g, '');

  while (!phoneNumber || phoneNumber.length < 10) {
    log.error('Format nomor tidak valid! Minimal 10 digit angka.');
    phoneNumber = await question(`${color.green}? Masukkan kembali nomor WhatsApp Anda: ${color.reset}`);
    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
  }
  rl.close();
  return phoneNumber;
};

let reconnectAttempts = 0;
let dashboardStarted = false;
let activeSock = null;
let activeFlushAuth = null;
let isShuttingDown = false;
let reconnectTimer = null;

function cleanupActiveSocket() {
  if (!activeSock) return;
  const old = activeSock;
  activeSock = null;
  try {
    old.ev.removeAllListeners();
  } catch {}
  try {
    old.ws?.close();
  } catch {}
}

async function startBot() {
  if (isShuttingDown) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupActiveSocket();

  log.antiBan('Memulai sistem dengan konfigurasi Anti-Banned...');

  if (config.dashboard?.enabled && !dashboardStarted) {
    dashboardStarted = true;
    startDashboard(config.dashboard.port)
      .then((server) => {
        attachChessRoutes(getDashboardApp());
        const browserWss = config.browser?.enabled !== false
          ? attachBrowserWebSocket(server, { noServer: true })
          : null;
        const chessWss = attachChessWebSocket(server, {
          noServer: true,
          getWaSock: () => getActiveWhatsAppSocket()
        });
        server.on('upgrade', (req, socket, head) => {
          let pathname = '/';
          try {
            pathname = new URL(req.url || '/', 'http://localhost').pathname;
          } catch {
            socket.destroy();
            return;
          }
          if (browserWss && pathname === '/ws/browser') {
            browserWss.handleUpgrade(req, socket, head, (ws) => browserWss.emit('connection', ws, req));
          } else if (pathname === '/ws/chess') {
            chessWss.handleUpgrade(req, socket, head, (ws) => chessWss.emit('connection', ws, req));
          } else {
            socket.destroy();
          }
        });
        if (browserWss) {
          log.success(`Mini Browser WS aktif di path: /ws/browser (target: ${config.browser?.wsUrl})`);
        }
        log.success(`Live Chess Arena aktif di path: /chess/:roomId & /ws/chess`);
        log.success(`Web Dashboard aktif di: http://localhost:${config.dashboard.port}`);
      })
      .catch((e) => log.warn(`Web Dashboard info: ${e.message}`));
  }

  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  // Load state auth anti-corrupt (atomic write + backup .bak + flush saat shutdown)
  const { state, saveCreds, flush } = await useSafeMultiFileAuthState(sessionDir);
  activeFlushAuth = flush;

  // Ambil versi WA Web terbaru atau fallback ke versi terakhir yang berhasil (bukan versi kuno 2024)
  let version = await loadFallbackWaVersion(sessionDir);
  try {
    const { version: latestVersion, isLatest } = await fetchLatestWaWebVersion();
    if (latestVersion && isLatest !== false) {
      version = latestVersion;
    }
  } catch (err) {
    log.warn(`Gagal fetch versi WA Web terbaru, memakai versi stabil cadangan: [${version.join(', ')}]`);
  }

  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: config.antiBan.markOnlineOnConnect,
    syncFullHistory: config.antiBan.syncFullHistory,
    msgRetryCounterCache,
    cachedGroupMetadata: async (jid) => groupCache.get(jid),
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000
  });

  activeSock = sock;

  // Hubungkan socket aktif untuk REST API Agent Report Webhook
  setActiveWhatsAppSocket(sock);

  sock.ev.on('creds.update', () => {
    saveCreds().catch((e) => log.warn(`Gagal menyimpan creds.json: ${e.message}`));
  });

  const isRegistered = Boolean(state.creds.registered);

  if (isRegistered) {
    log.success('Sesi login terdeteksi di folder ./session!');
    log.info('Menghubungkan otomatis ke WhatsApp tanpa perlu pairing code ulang...');
  } else {
    log.info('Belum ada sesi aktif. Memulai proses pairing code...');
    console.log('\n' + color.cyan + '===================================================' + color.reset);
    console.log(color.bold + '   🤖 WHATSAPP BOT PAIRING CODE (ANTI-BANNED MODE)  ' + color.reset);
    console.log(color.cyan + '===================================================' + color.reset);
    console.log(`${color.yellow}Tips Aman:${color.reset}`);
    console.log('1. Gunakan nomor yang sudah aktif dan pernah dipakai chat normal.');
    console.log('2. Masukkan nomor lengkap dengan kode negara tanpa spasi atau simbol (+).');
    console.log('   Contoh: 6281234567890\n');

    const phoneNumber = await getPhoneNumberPrompt();

    log.info(`Menghubungkan ke server WhatsApp untuk nomor: ${color.bold}${phoneNumber}${color.reset}...`);
    
    await delay(3000);

    try {
      const pairingCode = await sock.requestPairingCode(phoneNumber);
      const formattedCode = pairingCode?.match(/.{1,4}/g)?.join('-') || pairingCode;

      console.log('\n' + color.bgGreen + color.white + '  KODE PAIRING WHATSAPP ANDA:  ' + color.reset);
      console.log(color.bold + color.cyan + `\n      >>>  ${formattedCode}  <<<\n` + color.reset);
      console.log(`${color.white}Langkah tautkan perangkat di HP:${color.reset}`);
      console.log('1. Buka WhatsApp di HP Anda');
      console.log('2. Buka Menu (titik 3 di kanan atas) -> ' + color.bold + 'Perangkat tertaut' + color.reset);
      console.log('3. Klik ' + color.bold + 'Tautkan perangkat' + color.reset);
      console.log('4. Klik ' + color.bold + '"Tautkan dengan nomor telepon saja"' + color.reset + ' di bagian bawah');
      console.log('5. Masukkan 8 digit kode pairing di atas.\n');
    } catch (err) {
      log.error(`Gagal mendapatkan pairing code: ${err.message || err}`);
      log.warn('Silakan coba jalankan ulang script dengan: npm start');
    }
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'connecting') {
      updateDashboardStatus('CONNECTING');
      log.info('Sedang menghubungkan ke server WhatsApp...');
    } else if (connection === 'open') {
      reconnectAttempts = 0;
      await saveCachedWaVersion(sessionDir, version);
      await saveCreds().catch(() => {});
      updateDashboardStatus('ONLINE', {
        name: sock.user?.name || config.botName,
        number: sock.user?.id?.split(':')[0]
      });
      addDashboardLog('SYSTEM', `Bot aktif sebagai ${sock.user?.name || 'Bot'} (+${sock.user?.id?.split(':')[0]})`);

      console.log('\n' + color.bgBlue + color.white + '  STATUS: TERHUBUNG KE WHATSAPP!  ' + color.reset);
      log.success(`Bot berhasil aktif sebagai: ${sock.user?.name || 'Bot'} (${sock.user?.id?.split(':')[0]})`);
      log.antiBan(`Fitur proteksi aktif: Atomic Session, Typing delay, Rate Limiter, Cache Metadata.`);
      console.log(color.cyan + `Prefix aktif: "${config.prefix}" | Coba ketik: ${config.prefix}menu` + color.reset);
      if (config.dashboard?.enabled) {
        console.log(color.green + `📊 Web Dashboard: http://localhost:${config.dashboard.port}` + color.reset + '\n');
      }
    } else if (connection === 'close') {
      if (isShuttingDown || sock !== activeSock) return;

      updateDashboardStatus('DISCONNECTED');
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || '';
      const reasonText = formatDisconnectReason(statusCode);
      addDashboardLog('SYSTEM', `Koneksi terputus: ${reasonText}`);

      log.warn(`Koneksi terputus! ${reasonText}${errMsg ? ` — ${errMsg}` : ''}`);
      await flush().catch(() => {});

      if (statusCode === DisconnectReason.loggedOut) {
        log.error('Sesi telah di-Logout dari HP (401). Menghapus HANYA file auth WhatsApp (config & stiker tetap aman)...');
        const removed = await clearAuthFilesOnly(sessionDir);
        log.info(`${removed} file auth dibersihkan. Konfigurasi grup/report/agent/stiker tetap dipertahankan.`);
        console.log('Jalankan ulang script untuk menautkan perangkat baru: npm start');
        process.exit(0);
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        log.error('Terdeteksi instance bot lain memakai sesi yang sama (440). Hentikan proses duplikat lalu jalankan ulang.');
        process.exit(0);
      }

      if (statusCode === DisconnectReason.restartRequired) {
        log.info('Menyambung ulang cepat sesuai permintaan server (515)...');
        reconnectTimer = setTimeout(() => { startBot(); }, 1500);
        return;
      }

      const maxAttempts = config.antiBan.maxReconnectAttempts || 5;
      if (reconnectAttempts >= maxAttempts) {
        log.error(`Gagal reconnect setelah ${maxAttempts} percobaan. Silakan periksa internet lalu jalankan ulang: npm start`);
        process.exit(1);
      }

      reconnectAttempts++;
      const backoffDelay = Math.min(config.antiBan.reconnectDelayMs * reconnectAttempts, 30000);
      log.info(`Mencoba menghubungkan kembali dalam ${backoffDelay / 1000} detik (Percobaan ke-${reconnectAttempts}/${maxAttempts})...`);
      reconnectTimer = setTimeout(() => { startBot(); }, backoffDelay);
    }
  });

  // Listener Event Grup (Welcome / Goodbye & Invalidate Metadata Cache)
  sock.ev.on('group-participants.update', async (event) => {
    try {
      await handleGroupParticipantsEvent(sock, event);
    } catch (e) {
      log.warn(`Group participants event error: ${e.message}`);
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates || []) {
      if (u?.id) groupCache.del(u.id);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    try {
      if (type !== 'notify') return;

      for (const m of messages) {
        if (!m.message) continue;

        const senderJid = m.key.remoteJid;
        const isGroup = senderJid.endsWith('@g.us');
        const groupBotOff = isGroup && !isGroupBotEnabled(senderJid);
        const pushName = m.pushName || 'Sahabat';

        const msgContent = normalizeMessageContent(m.message) || m.message;

        // Tangkap event penghapusan pesan (Anti-Delete di Grup) sebelum filter !body
        if (isGroup && !m.key.fromMe && msgContent.protocolMessage?.type === 0 && msgContent.protocolMessage?.key?.id) {
          if (groupBotOff) continue;
          const settings = getGroupSettings(senderJid);
          if (settings.antidelete) {
            const cached = popCachedDeletedMessage(senderJid, msgContent.protocolMessage.key.id);
            if (cached) {
              const origSender = cached.sender || m.key.participant || m.key.participantAlt || senderJid;
              await sock.sendMessage(senderJid, {
                text: `🕵️ *ANTI-DELETE TERDETEKSI*\n👤 Pengirim: @${origSender.split('@')[0].split(':')[0]} (${cached.pushName})\n💬 Isi Pesan:\n${cached.text}`,
                mentions: [origSender]
              }).catch(() => {});
              addDashboardLog('MOD', `Anti-Delete di grup ${senderJid.split('@')[0]}`);
            }
          }
          continue;
        }

        const messageType = Object.keys(msgContent)[0];
        const body =
          messageType === 'conversation'
            ? msgContent.conversation
            : messageType === 'extendedTextMessage'
            ? msgContent.extendedTextMessage.text
            : messageType === 'imageMessage'
            ? msgContent.imageMessage.caption
            : messageType === 'videoMessage'
            ? msgContent.videoMessage.caption
            : '';

        // Muat metadata grup & peran member sekali saja untuk efisiensi + Auto-Mod 24/7
        let groupMetadata = null;
        let roles = null;
        if (isGroup && !m.key.fromMe && !groupBotOff) {
          groupMetadata = groupCache.get(senderJid);
          if (!groupMetadata) {
            try {
              groupMetadata = await sock.groupMetadata(senderJid);
              groupCache.set(senderJid, groupMetadata);
            } catch (e) {
              groupMetadata = null;
            }
          }
          const senderActorJid = m.key.participantAlt || m.key.participant || senderJid;
          roles = getGroupRoles(groupMetadata, senderJid, m, sock);

          const blockedByMod = await runGroupAutoMod({
            sock,
            groupJid: senderJid,
            m,
            msgContent,
            body,
            roles,
            senderActorJid
          });
          if (blockedByMod) {
            addDashboardLog('MOD', `Auto-Mod memblokir pesan dari ${senderActorJid.split('@')[0].split(':')[0]}`);
            continue;
          }

          if (body) {
            cacheGroupMessageForAntiDelete(senderJid, m, body, senderActorJid);
          }
        }

        if (!body) continue;

        const trimmedBody = body.trim();

        // Jika bot dinonaktifkan di grup ini, bungkam total (zero reply, zero typing, zero NLP)
        // Kontrol .botoff / .boton / .listbotoff / .listgrup hanya boleh via DM (tidak di grup)!
        if (groupBotOff) {
          continue;
        }

        // Di dalam grup mana pun, abaikan diam-diam perintah kontrol grup-bot (wajib dari DM)
        if (
          isGroup &&
          trimmedBody.startsWith(config.prefix) &&
          /^(boton|enablebot|unmutebot|botoff|disablebot|mutebot|listbotoff|listgrup)\b/i.test(
            trimmedBody.slice(config.prefix.length).trim()
          )
        ) {
          continue;
        }

        // Catat ringkasan pesan masuk untuk konteks Agentic AI (DM & Grup)
        if (!m.key.fromMe && !groupBotOff) {
          const actorJid = m.key.participantAlt || m.key.participant || senderJid;
          recordAgentChatMessage(senderJid, actorJid, pushName, body);
        }

        // Jangan merespon pesan bot sendiri, KECUALI perintah eksplisit ber-prefix di Self-Chat (Owner)
        if (m.key.fromMe) {
          const myNumber = sock.user?.id?.split(':')[0]?.split('@')[0];
          const senderBase = (m.key.remoteJidAlt || senderJid).split(':')[0].split('@')[0];
          const isSelfPrefixCmd = !isGroup && myNumber && senderBase === myNumber && trimmedBody.startsWith(config.prefix);
          if (!isSelfPrefixCmd) continue;
        }

        incrementMetric('totalMessages');

        if (!isGroup && /^(stop|berhenti|stop menfess)$/i.test(trimmedBody)) {
          addOptOut(senderJid);
          addDashboardLog('MENFESS', `Nomor ${senderJid.split('@')[0]} memilih opt-out menfess.`);
          await safeReply(
            sock,
            senderJid,
            {
              text: '✔ Nomor Anda telah dimasukkan ke daftar penolakan Menfess. Anda tidak akan lagi menerima pesan rahasia melalui bot ini.'
            },
            m
          );
          continue;
        }

        const hasPrefix = trimmedBody.startsWith(config.prefix);
        let command = '';
        let args = [];
        let rateChecked = false;

        if (hasPrefix) {
          args = trimmedBody.slice(config.prefix.length).trim().split(/\s+/);
          command = args.shift().toLowerCase();
        } else {
          if (!isGroup && config.nlp?.autoReplyPrivate) {
            if (rateLimiter.isSpamming(senderJid)) continue;
            rateChecked = true;
            const nlpRes = await processNLP(trimmedBody, pushName);
            if (nlpRes) {
              if (nlpRes.type === 'command') {
                command = nlpRes.command;
                args = [];
              } else if (nlpRes.content) {
                await safeReply(sock, senderJid, { text: nlpRes.content }, m);
                incrementMetric('totalNLP');
                addDashboardLog('NLP', `Auto-reply ke ${pushName}`);
                continue;
              }
            }
          }
          // 2. Di Grup Chat: Respon jika bot di-tag @bot atau pesannya di-reply (PN & @lid safe)
          else if (isGroup && config.nlp?.replyMentionsGroup) {
            const myNumber = sock.user?.id?.split(':')[0]?.split('@')[0] || '';
            const myLid = sock.user?.lid?.split(':')[0]?.split('@')[0] || '';
            const ctxInfo = msgContent.extendedTextMessage?.contextInfo;
            const mentionedList = Array.isArray(ctxInfo?.mentionedJid) ? ctxInfo.mentionedJid : [];
            const isMentioned = mentionedList.some((j) => {
              const bare = String(j).split(':')[0].split('@')[0];
              return (myNumber && bare === myNumber) || (myLid && bare === myLid);
            });
            const quotedBare = String(ctxInfo?.participant || '').split(':')[0].split('@')[0];
            const isQuotedMe = Boolean(quotedBare && ((myNumber && quotedBare === myNumber) || (myLid && quotedBare === myLid)));

            if (isMentioned || isQuotedMe) {
              if (rateLimiter.isSpamming(senderJid)) continue;
              rateChecked = true;
              let cleanText = trimmedBody;
              if (myNumber) cleanText = cleanText.replace(new RegExp(`@${myNumber}`, 'g'), '');
              if (myLid) cleanText = cleanText.replace(new RegExp(`@${myLid}`, 'g'), '');
              cleanText = cleanText.trim();
              if (cleanText) {
                const nlpRes = await processNLP(cleanText, pushName);
                if (nlpRes?.content) {
                  await safeReply(sock, senderJid, { text: nlpRes.content }, m);
                  incrementMetric('totalNLP');
                  addDashboardLog('NLP', `Group mention reply (${pushName})`);
                  continue;
                }
              }
            }
          }
        }

        if (!command) continue;

        if (!rateChecked && rateLimiter.isSpamming(senderJid)) {
          continue;
        }

        const senderNumber = (m.key.participant || senderJid).split('@')[0];
        console.log(
          `${color.magenta}[CMD]${color.reset} ${color.yellow}${hasPrefix ? config.prefix : ''}${command}${color.reset} dari ${color.cyan}${senderNumber}${color.reset} di ${isGroup ? 'Grup' : 'Private Chat'}`
        );
        incrementMetric('totalCommands');
        addDashboardLog('CMD', `${hasPrefix ? config.prefix : ''}${command} (${senderNumber})`);

        if (isGroup && !groupMetadata) {
          groupMetadata = groupCache.get(senderJid);
          if (!groupMetadata) {
            try {
              groupMetadata = await sock.groupMetadata(senderJid);
              groupCache.set(senderJid, groupMetadata);
            } catch (e) {
              groupMetadata = null;
            }
          }
          if (!roles) {
            roles = getGroupRoles(groupMetadata, senderJid, m, sock);
          }
        }

        // Ekstrak quoted message dari berbagai jenis pesan yang sudah dinormalisasi
        const rawQuoted =
          msgContent.extendedTextMessage?.contextInfo?.quotedMessage ||
          msgContent.imageMessage?.contextInfo?.quotedMessage ||
          msgContent.videoMessage?.contextInfo?.quotedMessage ||
          msgContent.stickerMessage?.contextInfo?.quotedMessage ||
          msgContent.documentMessage?.contextInfo?.quotedMessage;
        const quoted = rawQuoted ? (normalizeMessageContent(rawQuoted) || rawQuoted) : null;

        switch (command) {
          case 'menu':
          case 'help': {
            const subCategory = args[0]?.toLowerCase() || 'all';
            const menuText = generateMenu(config.prefix, config.botName, pushName, subCategory);
            await safeReply(sock, senderJid, { text: menuText }, m);
            break;
          }

          case 's':
          case 'stiker':
          case 'sticker': {
            const directImage = msgContent.imageMessage;
            const directVideo = msgContent.videoMessage;
            const quotedImage = quoted?.imageMessage;
            const quotedVideo = quoted?.videoMessage;

            const targetMedia = directImage || directVideo || quotedImage || quotedVideo;

            if (!targetMedia) {
              await safeReply(
                sock,
                senderJid,
                {
                  text:
                    `🖼️ *CARA MEMBUAT STIKER*\n\n` +
                    `1. Kirim foto atau video singkat dengan caption *${config.prefix}s*\n` +
                    `2. Atau balas/reply foto/video yang ada di chat dengan mengetik *${config.prefix}s*\n\n` +
                    `🔊 _Ingin stiker yang ada suaranya? Gunakan_ *${config.prefix}svid*\n` +
                    `✨ _Watermark:_ *${config.sticker?.packName || 'NexusBot'}* | *${config.sticker?.authorName || 'by Dapa'}*`
                },
                m
              );
              break;
            }

            const isVideo = Boolean(directVideo || quotedVideo);

            // Izinkan video input hingga 60 detik; otomatis diambil 10 detik pertama (1:1 tanpa dipercepat)
            if (isVideo && Number(targetMedia.seconds || 0) > 60) {
              await safeReply(sock, senderJid, { text: '⚠️ Video terlalu panjang (maksimal 60 detik input). Kirim potongan video yang lebih pendek ya kak!' }, m);
              break;
            }

            try {
              await sock.sendPresenceUpdate('composing', senderJid);
              const mediaBuffer = await downloadMedia(targetMedia, isVideo ? 'video' : 'image');

              const stickerBuffer = await createSticker(mediaBuffer, isVideo, {
                pack: config.sticker?.packName || 'NexusBot',
                author: config.sticker?.authorName || 'by Dapa',
                maxSeconds: config.sticker?.maxDurationSec || 10
              });

              await safeReply(sock, senderJid, { sticker: stickerBuffer }, m);
              incrementMetric('totalStickers');
              addDashboardLog('STICKER', `Stiker berhasil dibuat untuk ${pushName}`);
            } catch (err) {
              log.error(`Gagal membuat stiker: ${err.message || err}`);
              await safeReply(sock, senderJid, { text: `✖ Gagal membuat stiker: ${err.message || 'Format tidak didukung'}` }, m);
            }
            break;
          }

          case 'svid':
          case 'soundsticker':
          case 'stickersound':
          case 'stikersuara': {
            const directVideo = msgContent.videoMessage;
            const directImage = msgContent.imageMessage;
            const quotedVideo = quoted?.videoMessage;
            const quotedImage = quoted?.imageMessage;
            const quotedSticker = quoted?.stickerMessage;

            const targetMedia = directVideo || quotedVideo || directImage || quotedImage || quotedSticker;
            const ttsText = args.join(' ').trim();

            if (!targetMedia) {
              await safeReply(
                sock,
                senderJid,
                {
                  text:
                    `🔊 *WHATSAPP SOUND STICKER (.svid)*\n\n` +
                    `*Cara 1 (Dari Video Bersuara — Hingga 10 Detik):*\n` +
                    `• Kirim/reply video bersuara dengan caption *${config.prefix}svid*\n` +
                    `  _(Otomatis mengambil animasi & audio 10 detik pertama tanpa dipercepat)_\n\n` +
                    `*Cara 2 (Foto / Stiker + Suara Teks):*\n` +
                    `• Reply foto atau stiker dengan ketik *${config.prefix}svid halo semuanya!*\n\n` +
                    `✨ _Watermark:_ *${config.sticker?.packName || 'NexusBot'}* | *${config.sticker?.authorName || 'by Dapa'}*\n` +
                    `💡 _Catatan: Pastikan aplikasi WhatsApp di HP sudah versi terbaru agar tombol speaker stiker muncul._`
                },
                m
              );
              break;
            }

            const isVideo = Boolean(directVideo || quotedVideo);

            if (isVideo && Number(targetMedia.seconds || 0) > 60) {
              await safeReply(sock, senderJid, { text: '⚠️ Video terlalu panjang (maksimal 60 detik input). Kirim potongan video lebih pendek ya kak!' }, m);
              break;
            }

            if (!isVideo && !ttsText) {
              await safeReply(
                sock,
                senderJid,
                {
                  text: `🔊 Untuk foto atau stiker statis, tambahkan teks suaranya ya!\nContoh: *${config.prefix}svid halo cuy semangat!*`
                },
                m
              );
              break;
            }

            try {
              await sock.sendPresenceUpdate('composing', senderJid);

              let mediaBuffer;
              if (isVideo) {
                mediaBuffer = await downloadMedia(targetMedia, 'video');
              } else if (directImage || quotedImage) {
                mediaBuffer = await downloadMedia(targetMedia, 'image');
              } else {
                const stkBuf = await downloadMedia(quotedSticker, 'sticker');
                mediaBuffer = await stickerToImage(stkBuf);
              }

              const soundStickerData = await createSoundSticker(mediaBuffer, {
                isVideo,
                ttsText,
                pack: config.sticker?.packName || 'NexusBot',
                author: config.sticker?.authorName || 'by Dapa',
                maxSeconds: config.sticker?.maxDurationSec || 10
              });

              await sendSoundSticker(sock, senderJid, soundStickerData, m, logger);
              incrementMetric('totalStickers');
              addDashboardLog('STICKER', `Sound Sticker (.svid) dibuat untuk ${pushName} (${soundStickerData.seconds}s)`);
            } catch (err) {
              if (err.code === 'NO_AUDIO') {
                await safeReply(
                  sock,
                  senderJid,
                  {
                    text: `⚠️ Video ini tidak memiliki saluran suara/audio! Gunakan *${config.prefix}s* untuk stiker animasi tanpa suara, atau kirim video yang ada suaranya.`
                  },
                  m
                );
              } else {
                log.error(`Gagal membuat Sound Sticker: ${err.message || err}`);
                await safeReply(sock, senderJid, { text: `✖ Gagal membuat Sound Sticker: ${err.message || 'Terjadi kesalahan'}` }, m);
              }
            }
            break;
          }

          case 'toimg': {
            const quotedSticker = quoted?.stickerMessage;

            if (!quotedSticker) {
              await safeReply(
                sock,
                senderJid,
                { text: `⚠️ Balas/reply stiker yang ingin diubah kembali menjadi foto dengan mengetik *${config.prefix}toimg*` },
                m
              );
              break;
            }

            try {
              await sock.sendPresenceUpdate('composing', senderJid);
              const stickerBuffer = await downloadMedia(quotedSticker, 'sticker');
              const imageBuffer = await stickerToImage(stickerBuffer);
              await safeReply(sock, senderJid, { image: imageBuffer, caption: '✔ Berhasil mengubah stiker menjadi foto!' }, m);
            } catch (err) {
              log.error(`Gagal mengubah stiker ke gambar: ${err.message || err}`);
              await safeReply(sock, senderJid, { text: `✖ Gagal mengubah stiker: ${err.message}` }, m);
            }
            break;
          }

          case 'listsaluran':
          case 'listchannel': {
            if (!isOwner(senderJid, m, sock)) {
              await safeReply(sock, senderJid, { text: `🔒 Perintah ini khusus Owner bot (nomor Anda: ${senderNumber}).` }, m);
              break;
            }
            try {
              const channels = await listChannels(sock);
              if (!channels.length) {
                await safeReply(sock, senderJid, { text: '📭 Akun ini belum mengikuti atau mengelola saluran WhatsApp manapun.' }, m);
                break;
              }
              const active = getActiveChannel();
              let listText = `📢 *DAFTAR SALURAN WHATSAPP*\n\n`;
              for (const ch of channels) {
                const isActive = active?.jid === ch.id ? ' ✅ *(AKTIF)*' : '';
                listText += `• *${ch.name}*${isActive}\n  Role: ${ch.role} | Pengikut: ${ch.subscribers}\n  ID: \`${ch.id}\`\n\n`;
              }
              listText += `_Gunakan *${config.prefix}setchannel <id_atau_link>* untuk memilih saluran default._`;
              await safeReply(sock, senderJid, { text: listText }, m);
            } catch (err) {
              await safeReply(sock, senderJid, { text: `✖ Gagal mengambil daftar saluran: ${err.message}` }, m);
            }
            break;
          }

          case 'setchannel':
          case 'setsaluran': {
            if (!isOwner(senderJid, m, sock)) {
              await safeReply(sock, senderJid, { text: `🔒 Perintah ini khusus Owner bot (nomor Anda: ${senderNumber}).` }, m);
              break;
            }
            const targetInput = args.join(' ').trim();
            if (!targetInput) {
              const active = getActiveChannel();
              await safeReply(
                sock,
                senderJid,
                {
                  text:
                    `📢 *ATUR SALURAN TARGET*\n\n` +
                    `Saluran aktif saat ini: ${active ? `*${active.name}* (\`${active.jid}\`)` : '_Belum diatur_'}\n\n` +
                    `Cara atur:\n` +
                    `• *${config.prefix}setchannel https://whatsapp.com/channel/xxxx*\n` +
                    `• *${config.prefix}setchannel 120363xxxxxx@newsletter*\n` +
                    `• Ketik *${config.prefix}listsaluran* untuk melihat ID saluran Anda.`
                },
                m
              );
              break;
            }
            try {
              const resolved = await resolveChannelTarget(sock, targetInput);
              saveActiveChannel(resolved.jid, resolved.name);
              addDashboardLog('SYSTEM', `Saluran target disetel ke ${resolved.name} (${resolved.jid})`);
              await safeReply(
                sock,
                senderJid,
                {
                  text: `✔ Saluran default berhasil disetel!\n\n📢 *Nama:* ${resolved.name}\n🆔 *JID:* \`${resolved.jid}\`\n\nSekarang Anda bisa pakai *${config.prefix}swsaluran* atau *${config.prefix}postsaluran*.`
                },
                m
              );
            } catch (err) {
              await safeReply(sock, senderJid, { text: `✖ Gagal menyetel saluran: ${err.message}` }, m);
            }
            break;
          }

          case 'ceksaluran': {
            if (!isOwner(senderJid, m, sock)) {
              await safeReply(sock, senderJid, { text: `🔒 Perintah ini khusus Owner bot (nomor Anda: ${senderNumber}).` }, m);
              break;
            }
            const active = getActiveChannel();
            if (!active) {
              await safeReply(sock, senderJid, { text: `⚠️ Belum ada saluran aktif. Jalankan *${config.prefix}listsaluran* lalu *${config.prefix}setchannel <id/link>* dulu ya!` }, m);
              break;
            }
            try {
              const cap = await sock.newsletterCanPostStatus(active.jid);
              await safeReply(
                sock,
                senderJid,
                {
                  text:
                    `🔍 *STATUS KAPABILITAS SALURAN*\n\n` +
                    `📢 *Saluran:* ${active.name} (\`${active.jid}\`)\n` +
                    `• *Status Saluran (swsaluran):* ${cap.canPost ? '✅ Didukung' : '❌ Belum aktif (CHANNEL_STATUS_PRODUCER tidak tersedia)'}\n` +
                    `• *Musik Status:* ${cap.canPostMusic ? '✅ Didukung' : '❌ Tidak tersedia'}\n` +
                    `• *Kapabilitas:* ${cap.capabilities?.length ? cap.capabilities.join(', ') : '-'}\n\n` +
                    `_Catatan: ${config.prefix}postsaluran selalu bisa dipakai selama akun menjadi Admin/Owner saluran._`
                },
                m
              );
            } catch (err) {
              await safeReply(sock, senderJid, { text: `✖ Gagal mengecek kapabilitas saluran: ${err.message}` }, m);
            }
            break;
          }

          case 'swsaluran':
          case 'statussaluran':
          case 'chstatus':
          case 'postsaluran':
          case 'chpost': {
            if (!isOwner(senderJid, m, sock)) {
              await safeReply(sock, senderJid, { text: `🔒 Perintah ini khusus Owner bot (nomor Anda: ${senderNumber}).` }, m);
              break;
            }
            const isStatusMode = command === 'swsaluran' || command === 'statussaluran' || command === 'chstatus';
            const active = getActiveChannel();
            if (!active) {
              await safeReply(
                sock,
                senderJid,
                {
                  text: `⚠️ Belum ada saluran aktif!\n1. Ketik *${config.prefix}listsaluran* untuk melihat daftar saluran\n2. Ketik *${config.prefix}setchannel <id_atau_link>*`
                },
                m
              );
              break;
            }

            const isForce = args[0] === '--force' || args[0] === '-f';
            const cleanArgs = isForce ? args.slice(1) : args;
            const captionText = cleanArgs.join(' ').trim();
            const targetImg = msgContent.imageMessage || quoted?.imageMessage;
            const targetVid = msgContent.videoMessage || quoted?.videoMessage;
            const targetAud = quoted?.audioMessage;

            if (!targetImg && !targetVid && !targetAud && !captionText) {
              await safeReply(
                sock,
                senderJid,
                {
                  text:
                    `📢 *CARA ${isStatusMode ? 'UPDATE STATUS SALURAN' : 'POSTING FEED SALURAN'}*\n\n` +
                    `• Teks: *${config.prefix}${command} Halo pengikut saluran!*\n` +
                    `• Foto/Video: Kirim/reply foto atau video dengan *${config.prefix}${command} [caption]*\n` +
                    `• Audio/VN: Reply audio/VN dengan *${config.prefix}${command}*\n\n` +
                    `Target aktif: *${active.name}*`
                },
                m
              );
              break;
            }

            try {
              await sock.sendPresenceUpdate('composing', senderJid);
              let payload;
              if (targetImg) {
                const imgBuf = await downloadMedia(targetImg, 'image');
                payload = { image: imgBuf, ...(captionText ? { caption: captionText } : {}) };
              } else if (targetVid) {
                const vidBuf = await downloadMedia(targetVid, 'video');
                payload = {
                  video: vidBuf,
                  gifPlayback: Boolean(targetVid.gifPlayback),
                  ...(captionText ? { caption: captionText } : {})
                };
              } else if (targetAud) {
                const audBuf = await downloadMedia(targetAud, 'audio');
                payload = {
                  audio: audBuf,
                  mimetype: targetAud.mimetype || 'audio/ogg; codecs=opus',
                  ptt: Boolean(targetAud.ptt)
                };
              } else {
                payload = { text: captionText };
              }

              if (isStatusMode) {
                const res = await publishChannelStatus(sock, active.jid, payload, { force: isForce });
                addDashboardLog('CMD', `Update Status Saluran ke ${active.name} (ID: ${res.serverId || res.messageId})`);
                const serverNote = res.serverId
                  ? `📡 *Server ID:* \`${res.serverId}\``
                  : `⚠️ *Server ID:* Tidak dikembalikan (jika status tidak muncul di saluran, berarti server WA memang masih mengunci CHANNEL_STATUS_PRODUCER untuk saluran ini).`;
                await safeReply(
                  sock,
                  senderJid,
                  {
                    text:
                      `✔ *STATUS SALURAN DIKIRIM!*\n\n` +
                      `📢 *Saluran:* ${active.name}\n` +
                      `🆔 *Message ID:* \`${res.messageId || '-'}\`\n` +
                      `${serverNote}`
                  },
                  m
                );
              } else {
                const res = await publishChannelPost(sock, active.jid, payload);
                addDashboardLog('CMD', `Post Saluran ke ${active.name} (ID: ${res.messageId})`);
                await safeReply(
                  sock,
                  senderJid,
                  {
                    text:
                      `✔ *POSTINGAN SALURAN TERKIRIM!*\n\n` +
                      `📢 *Saluran:* ${active.name}\n` +
                      `🆔 *Message ID:* \`${res.messageId || '-'}\``
                  },
                  m
                );
              }
            } catch (err) {
              log.error(`Gagal ${command}: ${err.message || err}`);
              await safeReply(sock, senderJid, { text: `✖ Gagal memproses saluran:\n${err.message}` }, m);
            }
            break;
          }

          case 'menfess':
          case 'confess': {
            if (isGroup) {
              await safeReply(
                sock,
                senderJid,
                { text: 'Demi menjaga kerahasiaan identitas, gunakan perintah Menfess di chat pribadi (DM) bot ya kak!' },
                m
              );
              break;
            }
            const rawArgs = trimmedBody.slice(hasPrefix ? config.prefix.length + command.length : command.length).trim();
            const res = await sendMenfess(sock, senderJid, rawArgs, m);
            if (res.success) {
              incrementMetric('totalMenfess');
              addDashboardLog('MENFESS', `Menfess terkirim ke +${res.targetNumber}`);
            }
            await safeReply(sock, senderJid, { text: res.replyText }, m);
            break;
          }

          case 'tanya': {
            const query = args.join(' ');
            if (!query) {
              await safeReply(
                sock,
                senderJid,
                { text: `❓ *Contoh Penggunaan Tanya AI:*\n*${config.prefix}tanya Jelaskan cara kerja gravitasi secara singkat*` },
                m
              );
              break;
            }
            await sock.sendPresenceUpdate('composing', senderJid);
            const aiReply = await askAI(query);
            await safeReply(sock, senderJid, { text: `🤖 *AI ASSISTANT*\n\n${aiReply}` }, m);
            break;
          }

          case 'draw':
          case 'aiimg':
          case 'image': {
            const promptImg = args.join(' ');
            if (!promptImg) {
              await safeReply(
                sock,
                senderJid,
                { text: `🎨 *Contoh Pembuatan Gambar AI:*\n*${config.prefix}draw kucing astronot di luar angkasa bernuansa cyberpunk 4k*` },
                m
              );
              break;
            }
            const encodedPrompt = encodeURIComponent(promptImg);
            const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?width=800&height=800&nologo=true`;
            await safeReply(
              sock,
              senderJid,
              {
                image: { url: imageUrl },
                caption: `🎨 *AI IMAGE GENERATOR*\n✨ *Prompt:* ${promptImg}\n_Dibuat dengan Pollinations AI_`
              },
              m
            );
            break;
          }

          case 'gempa': {
            const gempaData = await getGempa();
            if (gempaData.imageUrl) {
              await safeReply(
                sock,
                senderJid,
                {
                  image: { url: gempaData.imageUrl },
                  caption: gempaData.text
                },
                m
              );
            } else {
              await safeReply(sock, senderJid, { text: gempaData.text }, m);
            }
            break;
          }

          case 'cuaca': {
            const kota = args.join(' ') || 'Jakarta';
            const cuacaText = await getCuaca(kota);
            await safeReply(sock, senderJid, { text: cuacaText }, m);
            break;
          }

          case 'calc':
          case 'hitung': {
            const expr = args.join(' ');
            const resultText = calculateMath(expr);
            await safeReply(sock, senderJid, { text: resultText }, m);
            break;
          }

          case 'quote':
          case 'quotes': {
            await safeReply(sock, senderJid, { text: `💡 *QUOTES HARI INI*\n\n${getRandomQuote()}` }, m);
            break;
          }

          case 'fakta': {
            await safeReply(sock, senderJid, { text: `🧠 *TAHUKAH KAMU?*\n\n${getRandomFakta()}` }, m);
            break;
          }

          case 'pantun': {
            await safeReply(sock, senderJid, { text: `🎭 *PANTUN*\n\n${getRandomPantun()}` }, m);
            break;
          }

          case 'dadu': {
            const daduNum = Math.floor(Math.random() * 6) + 1;
            const daduEmoji = ['⚀', '⚁', '⚂', '⚃', '⚄', '⚅'][daduNum - 1];
            await safeReply(
              sock,
              senderJid,
              { text: `🎲 *LEMPAR DADU*\n\nKamu mendapatkan angka: *${daduNum}* ${daduEmoji}` },
              m
            );
            break;
          }

          case 'koin': {
            const koin = Math.random() > 0.5 ? '🪙 GAMBAR' : '🪙 ANGKA';
            await safeReply(sock, senderJid, { text: `🪙 *LEMPAR KOIN*\n\nHasil lemparan: *${koin}*` }, m);
            break;
          }

          case 'apakah': {
            const q = args.join(' ');
            if (!q) {
              await safeReply(sock, senderJid, { text: `Contoh: *${config.prefix}apakah besok libur?*` }, m);
              break;
            }
            const answers = [
              'Iya banget! 😄',
              'Tentu saja tidak! 😅',
              'Bisa jadi iya, bisa jadi tidak 🤔',
              'Mungkin sekali! ✨',
              'Peluangnya sangat kecil 🙅‍♂️',
              'Coba tanyakan lagi nanti ya!'
            ];
            const randomAns = answers[Math.floor(Math.random() * answers.length)];
            await safeReply(
              sock,
              senderJid,
              { text: `🔮 *JAWABAN RAMALAN*\n\n❓ *Pertanyaan:* ${q}\n💬 *Jawaban:* *${randomAns}*` },
              m
            );
            break;
          }

          case 'rate': {
            const thing = args.join(' ');
            if (!thing) {
              await safeReply(sock, senderJid, { text: `Contoh: *${config.prefix}rate ketampanan saya*` }, m);
              break;
            }
            const rate = Math.floor(Math.random() * 101);
            await safeReply(
              sock,
              senderJid,
              { text: `📊 *RATING PERSENTASE*\n\n🎯 *Penilaian:* ${thing}\n⭐ *Skor:* *${rate}%*` },
              m
            );
            break;
          }

          case 'ping': {
            const startTime = Date.now();
            await safeReply(sock, senderJid, { text: '🏓 Pong!' }, m);
            const latency = Date.now() - startTime;
            log.info(`Ping latency: ${latency}ms`);
            break;
          }

          case 'speed': {
            const start = Date.now();
            const memory = (process.memoryUsage().rss / 1024 / 1024).toFixed(2);
            const uptime = Math.floor(process.uptime());
            const hours = Math.floor(uptime / 3600);
            const minutes = Math.floor((uptime % 3600) / 60);
            const seconds = uptime % 60;

            const speedText =
              `⚡ *STATUS SERVER BOT*\n\n` +
              `• Kecepatan Respon: ${Date.now() - start} ms\n` +
              `• Penggunaan RAM: ${memory} MB\n` +
              `• Bot Uptime: ${hours}j ${minutes}m ${seconds}d\n` +
              `• Platform: Linux (Node.js ${process.version})`;

            await safeReply(sock, senderJid, { text: speedText }, m);
            break;
          }

          case 'info': {
            const infoText =
              `🛡️ *INFORMASI SISTEM ANTI-BAN BOT*\n\n` +
              `Bot ini dirancang khusus dengan perlindungan ban berlapis:\n` +
              `1. *Browser Emulation*: Mengidentifikasi diri sebagai Chrome di Ubuntu Desktop resmi.\n` +
              `2. *No 24/7 Always Online*: Status online tidak dipaksa nyala terus menerus.\n` +
              `3. *Human Typing Jitter*: Mengetik dengan jeda acak 1.2s - 3s sebelum mengirim balasan.\n` +
              `4. *Anti-Flood Rate Limiter*: Mencegah eksekusi perintah bertubi-tubi.\n` +
              `5. *Metadata & Retry Cache*: Menahan spam query ke WhatsApp Server.\n\n` +
              `_Catatan: Tetap hindari broadcast pesan masal ke kontak yang tidak dikenal._`;

            await safeReply(sock, senderJid, { text: infoText }, m);
            break;
          }

          case 'owner': {
            const owner = config.ownerNumber[0] || 'Tidak diatur';
            const ownerText = `👑 *Kontak Pemilik Bot:*\nhttps://wa.me/${owner}`;
            await safeReply(sock, senderJid, { text: ownerText }, m);
            break;
          }

          default: {
            const chessActorJid = isGroup ? (m.key.participantAlt || m.key.participant || senderJid) : senderJid;
            const chessMentioned = msgContent[messageType]?.contextInfo?.mentionedJid || [];
            const handledChess = await handleChessCommand({
              sock,
              senderJid,
              isGroup,
              actorJid: chessActorJid,
              mentionedJids: chessMentioned,
              m,
              command,
              args,
              pushName
            });
            if (handledChess) break;

            const handledBrowser = await handleMiniBrowserCommand({
              sock,
              senderJid,
              m,
              command,
              args,
              pushName
            });
            if (handledBrowser) break;

            const handledAnnotation = await handleStickerAnnotationCommand({
              sock,
              senderJid,
              m,
              msgContent,
              quoted,
              command,
              args,
              downloadMedia
            });
            if (handledAnnotation) break;

            const handledGroup = await handleGroupCommand({
              sock,
              senderJid,
              isGroup,
              m,
              msgContent,
              quoted,
              rawQuoted,
              command,
              args,
              roles,
              groupMetadata,
              downloadMedia,
              pushName
            });
            if (!handledGroup) {
              await handleAgentCommand({
                sock,
                senderJid,
                isGroup,
                m,
                msgContent,
                command,
                args,
                roles,
                pushName
              });
            }
            break;
          }
        }
      }
    } catch (err) {
      console.error('[Messages Upsert Error]:', err?.message || err);
    }
  });
}

// Tangani shutdown graceful (flush creds.json & semua kunci sebelum keluar agar sesi tidak corrupt!)
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  log.warn(`Menerima ${signal}, menyimpan sesi secara aman sebelum berhenti...`);
  try {
    if (activeFlushAuth) await activeFlushAuth();
  } catch (e) {
    log.warn(`Flush auth warning: ${e.message}`);
  }
  cleanupActiveSocket();
  closeRookEngine();
  log.success('Sesi tersimpan aman. Bot berhenti.');
  process.exit(0);
}

process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]:', reason);
});

startBot();
