import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const arenaHtmlPath = path.join(__dirname, 'chessArena.html');
import { config } from '../config.js';
import { addDashboardLog } from './dashboard.js';
import {
  parseFen,
  getLegalMoves,
  applyUciMove,
  getGameStatus,
  queryRookBestMove,
  isInCheck
} from './chessGame.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const ROOM_ID_RE = /^[a-f0-9]{8}$/;
const MOVE_UCI_RE = /^[a-h][1-8][a-h][1-8][nbrq]?$/i;
const MAX_ROOMS = 40;
const FINISHED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WS_CLIENTS = 60;
const MAX_CHAT_HISTORY = 30;

const roomsFilePath = path.join(process.cwd(), 'session', 'chess_rooms.json');
const ratingsFilePath = path.join(process.cwd(), 'session', 'chess_ratings.json');

let roomsMap = null;
let ratingsMap = null;
const roomClients = new Map(); // roomId -> Set<ws>
let globalWaSockGetter = () => null;
let clockTicker = null;

function atomicWriteJson(filePath, data) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {}
}

function loadRooms() {
  if (roomsMap) return roomsMap;
  roomsMap = new Map();
  try {
    if (fs.existsSync(roomsFilePath)) {
      const raw = JSON.parse(fs.readFileSync(roomsFilePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [id, room] of Object.entries(raw)) {
          if (ROOM_ID_RE.test(id) && room && room.fen) {
            roomsMap.set(id, room);
          }
        }
      }
    }
  } catch {}
  return roomsMap;
}

function saveRooms() {
  const rooms = loadRooms();
  const now = Date.now();
  for (const [id, r] of rooms.entries()) {
    if (r.result?.over && now - (r.updatedAt || 0) > FINISHED_TTL_MS) {
      rooms.delete(id);
      roomClients.delete(id);
    }
  }
  while (rooms.size > MAX_ROOMS) {
    const oldest = rooms.keys().next().value;
    if (!oldest) break;
    rooms.delete(oldest);
    roomClients.delete(oldest);
  }
  atomicWriteJson(roomsFilePath, Object.fromEntries(rooms));
}

function loadRatings() {
  if (ratingsMap) return ratingsMap;
  ratingsMap = {};
  try {
    if (fs.existsSync(ratingsFilePath)) {
      const raw = JSON.parse(fs.readFileSync(ratingsFilePath, 'utf8'));
      if (raw && typeof raw === 'object') ratingsMap = raw;
    }
  } catch {}
  return ratingsMap;
}

function saveRatings() {
  atomicWriteJson(ratingsFilePath, loadRatings());
}

export function normalizePlayerId(jid = '') {
  return String(jid || '').split('@')[0].split(':')[0].trim();
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getPlayerRatingEntry(jid, fallbackName = 'Pemain') {
  const ratings = loadRatings();
  const key = normalizePlayerId(jid);
  if (!key) return null;
  if (!ratings[key]) {
    ratings[key] = {
      name: String(fallbackName || key).slice(0, 28),
      rating: 1200,
      wins: 0,
      draws: 0,
      losses: 0,
      updatedAt: Date.now()
    };
  } else if (fallbackName && fallbackName !== 'Putih' && fallbackName !== 'Hitam' && fallbackName !== 'Pemain') {
    ratings[key].name = String(fallbackName).slice(0, 28);
  }
  return ratings[key];
}

function applyEloResult(room) {
  if (room.eloApplied || room.mode !== 'pvp') return null;
  const wId = normalizePlayerId(room.white?.jid);
  const bId = normalizePlayerId(room.black?.jid);
  if (!wId || !bId || wId === bId) return null;

  const wEntry = getPlayerRatingEntry(wId, room.white?.name);
  const bEntry = getPlayerRatingEntry(bId, room.black?.name);
  if (!wEntry || !bEntry) return null;

  const wBefore = wEntry.rating;
  const bBefore = bEntry.rating;
  const wGames = wEntry.wins + wEntry.draws + wEntry.losses;
  const bGames = bEntry.wins + bEntry.draws + bEntry.losses;
  const kW = wGames < 30 ? 32 : 24;
  const kB = bGames < 30 ? 32 : 24;

  const expW = 1 / (1 + Math.pow(10, (bBefore - wBefore) / 400));
  const expB = 1 - expW;
  let scoreW = 0.5;
  let scoreB = 0.5;
  if (room.result?.code === '1-0') { scoreW = 1; scoreB = 0; wEntry.wins++; bEntry.losses++; }
  else if (room.result?.code === '0-1') { scoreW = 0; scoreB = 1; wEntry.losses++; bEntry.wins++; }
  else { wEntry.draws++; bEntry.draws++; }

  wEntry.rating = Math.max(400, Math.round(wBefore + kW * (scoreW - expW)));
  bEntry.rating = Math.max(400, Math.round(bBefore + kB * (scoreB - expB)));
  wEntry.updatedAt = Date.now();
  bEntry.updatedAt = Date.now();
  saveRatings();

  const summary = {
    whiteBefore: wBefore,
    whiteAfter: wEntry.rating,
    blackBefore: bBefore,
    blackAfter: bEntry.rating
  };
  room.eloDelta = summary;
  room.eloApplied = true;
  return summary;
}

export function listLeaderboard(limit = 10) {
  const ratings = loadRatings();
  return Object.entries(ratings)
    .map(([id, data]) => ({ id, ...data, games: (data.wins || 0) + (data.draws || 0) + (data.losses || 0) }))
    .filter((x) => x.games > 0)
    .sort((a, b) => b.rating - a.rating || b.wins - a.wins)
    .slice(0, limit);
}

export function formatLeaderboardText() {
  const rows = listLeaderboard(10);
  if (!rows.length) {
    return '*LEADERBOARD CATUR*\n\nBelum ada pertandingan PvP selesai. Mulai dengan *.catur pvp @teman* atau *.catur online*!';
  }
  const lines = rows.map((r, i) => `${i + 1}. *${r.name}* — *${r.rating}* Elo (${r.wins}W/${r.draws}D/${r.losses}L)`);
  return `*LEADERBOARD CATUR ELO*\n\n${lines.join('\n')}`;
}

export function parseTimeControl(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return { initialMs: 5 * 60_000, incrementMs: 0, label: '5+0' };
  if (s === '0' || s === 'none' || s === 'unlimited' || s === 'bebas') {
    return { initialMs: 0, incrementMs: 0, label: 'Bebas' };
  }
  const m = s.match(/^(\d{1,2})\+(\d{1,2})$/);
  if (m) {
    const mins = Math.max(1, Math.min(60, Number(m[1])));
    const inc = Math.max(0, Math.min(60, Number(m[2])));
    return { initialMs: mins * 60_000, incrementMs: inc * 1000, label: `${mins}+${inc}` };
  }
  const minsOnly = s.match(/^(\d{1,2})m(?:enit)?$/);
  if (minsOnly) {
    const mins = Math.max(1, Math.min(60, Number(minsOnly[1])));
    return { initialMs: mins * 60_000, incrementMs: 0, label: `${mins}+0` };
  }
  return null;
}

export function buildArenaPublicUrl(roomId, seatToken = '') {
  let origin = (config.chess?.publicUrl || process.env.CHESS_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!origin) {
    const wsUrl = config.browser?.wsUrl || 'wss://app.daffadev.my.id/ws/browser';
    try {
      const u = new URL(wsUrl);
      origin = `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${u.host}`;
    } catch {
      origin = 'https://app.daffadev.my.id';
    }
  }
  const base = `${origin}/chess/${roomId}`;
  return seatToken ? `${base}?seat=${encodeURIComponent(seatToken)}` : base;
}

export function buildChessWsUrl() {
  const explicit = (config.chess?.wsUrl || process.env.CHESS_WS_URL || '').trim();
  if (explicit) return explicit;
  const wsBase = config.browser?.wsUrl || 'wss://app.daffadev.my.id/ws/browser';
  try {
    const u = new URL(wsBase);
    return `${u.protocol}//${u.host}/ws/chess`;
  } catch {
    return 'wss://app.daffadev.my.id/ws/chess';
  }
}

export function createArenaRoom({
  chatJid = '',
  mode = 'pvp',
  white = {},
  black = {},
  timeControl = { initialMs: 5 * 60_000, incrementMs: 0, label: '5+0' },
  elo = 1800,
  limitStrength = true,
  movetimeMs = 500,
  openSeat = true
} = {}) {
  const rooms = loadRooms();
  const id = crypto.randomBytes(4).toString('hex');
  const tc = timeControl && typeof timeControl.initialMs === 'number'
    ? timeControl
    : { initialMs: 5 * 60_000, incrementMs: 0, label: '5+0' };

  const room = {
    id,
    chatJid: String(chatJid || ''),
    mode: mode === 'rook' ? 'rook' : 'pvp',
    openSeat: Boolean(openSeat),
    fen: START_FEN,
    moves: [],
    positions: [START_FEN.split(' ').slice(0, 4).join(' ')],
    white: {
      jid: white.jid || '',
      name: String(white.name || 'Putih').slice(0, 28),
      token: white.token || crypto.randomBytes(14).toString('base64url'),
      claimed: Boolean(white.claimed)
    },
    black: {
      jid: black.jid || '',
      name: String(black.name || (mode === 'rook' ? 'Rook-NNUE 3.0' : 'Hitam')).slice(0, 28),
      token: black.token || crypto.randomBytes(14).toString('base64url'),
      claimed: Boolean(black.claimed)
    },
    timeControl: tc,
    clocks: {
      w: tc.initialMs,
      b: tc.initialMs,
      lastTickAt: null,
      running: false
    },
    drawOffer: null,
    eval: { cpWhite: 0, mateWhite: null, depth: 0, bestmove: null },
    result: { over: false, code: '*', reason: '', winner: '' },
    elo,
    limitStrength: limitStrength !== false,
    movetimeMs: Math.max(100, Math.min(3000, movetimeMs || 500)),
    eloApplied: false,
    eloDelta: null,
    chat: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  rooms.set(id, room);
  saveRooms();
  return room;
}

export function getArenaRoom(roomId) {
  if (!ROOM_ID_RE.test(String(roomId || ''))) return null;
  return loadRooms().get(roomId) || null;
}

export function getLatestRoomByChat(chatJid) {
  const rooms = loadRooms();
  let best = null;
  for (const r of rooms.values()) {
    if (r.chatJid !== chatJid) continue;
    if (!best || (r.updatedAt || 0) > (best.updatedAt || 0)) best = r;
  }
  return best;
}

export function getLatestRoomByPlayer(actorJid) {
  const actorId = normalizePlayerId(actorJid);
  if (!actorId) return null;
  const rooms = loadRooms();
  let best = null;
  for (const r of rooms.values()) {
    const match =
      (r.white?.jid && normalizePlayerId(r.white.jid) === actorId) ||
      (r.black?.jid && normalizePlayerId(r.black.jid) === actorId);
    if (!match) continue;
    if (!best) {
      best = r;
      continue;
    }
    const rActive = !r.result?.over;
    const bActive = !best.result?.over;
    if (rActive && !bActive) best = r;
    else if (rActive === bActive && (r.updatedAt || 0) > (best.updatedAt || 0)) best = r;
  }
  return best;
}

function tickRoomClock(room, now = Date.now()) {
  if (!room || room.result?.over || !room.timeControl?.initialMs || !room.clocks?.running || !room.clocks.lastTickAt) {
    return false;
  }
  const state = parseFen(room.fen);
  const elapsed = Math.max(0, now - room.clocks.lastTickAt);
  room.clocks.lastTickAt = now;
  room.clocks[state.turn] = Math.max(0, room.clocks[state.turn] - elapsed);
  if (room.clocks[state.turn] <= 0) {
    room.clocks.running = false;
    room.clocks.lastTickAt = null;
    const loser = state.turn === 'w' ? 'Putih' : 'Hitam';
    const winnerCode = state.turn === 'w' ? '0-1' : '1-0';
    room.result = {
      over: true,
      code: winnerCode,
      reason: `Waktu habis — ${state.turn === 'w' ? 'Hitam' : 'Putih'} menang! (${loser} flag)`,
      winner: state.turn === 'w' ? 'b' : 'w'
    };
    room.updatedAt = now;
    applyEloResult(room);
    saveRooms();
    return true;
  }
  return false;
}

export function generatePgn(room) {
  const date = new Date(room.createdAt || Date.now()).toISOString().slice(0, 10).replace(/-/g, '.');
  const headers = [
    `[Event "NexusBot Live Arena"]`,
    `[Site "WhatsApp Bot"]`,
    `[Date "${date}"]`,
    `[White "${room.white?.name || 'Putih'}"]`,
    `[Black "${room.black?.name || 'Hitam'}"]`,
    `[TimeControl "${room.timeControl?.label || '-'}"]`,
    `[Result "${room.result?.code || '*'}"]`
  ];
  const pairs = [];
  for (let i = 0; i < (room.moves || []).length; i += 2) {
    const num = Math.floor(i / 2) + 1;
    const wMove = room.moves[i];
    const bMove = room.moves[i + 1];
    pairs.push(bMove ? `${num}. ${wMove} ${bMove}` : `${num}. ${wMove}`);
  }
  return `${headers.join('\n')}\n\n${pairs.join(' ')} ${room.result?.code || '*'}`.trim();
}

function getSpectatorCount(roomId) {
  const set = roomClients.get(roomId);
  return set ? set.size : 0;
}

function buildPublicRoomState(room, seat = 'spec') {
  const state = parseFen(room.fen);
  const status = getGameStatus(room.fen, room.positions || []);
  const canSeeHint = room.mode === 'rook' || room.result?.over || seat === 'spec';
  return {
    id: room.id,
    mode: room.mode,
    fen: room.fen,
    turn: state.turn,
    check: status.check,
    legalMoves: status.over ? [] : status.legal.map((m) => [m.from, m.to, m.promo || '', m.capture ? 1 : 0]),
    moves: room.moves || [],
    lastMove: room.moves?.length ? room.moves[room.moves.length - 1] : '',
    white: {
      name: room.white?.name || 'Putih',
      claimed: Boolean(room.white?.claimed),
      rating: room.white?.jid ? (getPlayerRatingEntry(room.white.jid, room.white.name)?.rating || 1200) : null
    },
    black: {
      name: room.black?.name || 'Hitam',
      claimed: Boolean(room.black?.claimed),
      rating: room.mode === 'rook'
        ? (room.limitStrength ? room.elo : 'Full')
        : (room.black?.jid ? (getPlayerRatingEntry(room.black.jid, room.black.name)?.rating || 1200) : null)
    },
    timeControl: room.timeControl,
    clocks: {
      w: room.clocks?.w || 0,
      b: room.clocks?.b || 0,
      running: Boolean(room.clocks?.running)
    },
    drawOffer: room.drawOffer,
    eval: {
      cpWhite: room.eval?.cpWhite ?? 0,
      mateWhite: room.eval?.mateWhite ?? null,
      depth: room.eval?.depth || 0,
      bestmove: canSeeHint ? (room.eval?.bestmove || null) : null
    },
    result: room.result,
    eloDelta: room.eloDelta || null,
    pgn: generatePgn(room),
    chat: (room.chat || []).slice(-MAX_CHAT_HISTORY),
    viewers: getSpectatorCount(room.id),
    openSeat: Boolean(room.openSeat),
    serverTime: Date.now()
  };
}

function sendWsJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(payload)); } catch {}
  }
}

function broadcastRoom(room, type = 'state', extra = {}) {
  const clients = roomClients.get(room.id);
  if (!clients || !clients.size) return;
  for (const client of clients) {
    const seat = client.chessSeat || 'spec';
    if (type === 'state') {
      sendWsJson(client, { type: 'state', yourSeat: seat, state: buildPublicRoomState(room, seat), ...extra });
    } else {
      sendWsJson(client, { type, ...extra });
    }
  }
}

async function notifyWhatsAppGameOver(room) {
  const sock = globalWaSockGetter();
  if (!sock || !room.chatJid || !room.result?.over) return;
  let eloText = '';
  if (room.eloDelta) {
    const dw = room.eloDelta.whiteAfter - room.eloDelta.whiteBefore;
    const db = room.eloDelta.blackAfter - room.eloDelta.blackBefore;
    eloText = `\n*Perubahan Elo:*\n• ${room.white.name}: ${room.eloDelta.whiteBefore} → *${room.eloDelta.whiteAfter}* (${dw >= 0 ? `+${dw}` : dw})\n• ${room.black.name}: ${room.eloDelta.blackBefore} → *${room.eloDelta.blackAfter}* (${db >= 0 ? `+${db}` : db})`;
  }
  const text =
    `*CATUR SELESAI — ${room.result.code}*\n` +
    `${room.white.name} vs ${room.black.name}\n` +
    `Hasil: *${room.result.reason}*\n` +
    `Jumlah langkah: ${Math.ceil((room.moves?.length || 0) / 2)}${eloText}\n\n` +
    `Arena & PGN: ${buildArenaPublicUrl(room.id)}`;
  try {
    await sock.sendMessage(room.chatJid, { text });
  } catch {}
}

function scheduleLiveRookEval(room) {
  if (!room || room.result?.over) return;
  const moveSnapshot = (room.moves || []).length;
  const fenSnap = room.fen;
  const movesSnap = (room.moves || []).slice();
  const stateBefore = parseFen(fenSnap);

  queryRookBestMove({
    moves: movesSnap,
    fen: fenSnap,
    movetimeMs: 220,
    elo: 2800,
    limitStrength: false
  })
    .then((res) => {
      const live = getArenaRoom(room.id);
      if (!live || live.moves.length !== moveSnapshot || live.result?.over) return;
      const sign = stateBefore.turn === 'w' ? 1 : -1;
      live.eval = {
        cpWhite: typeof res.scoreCp === 'number' ? res.scoreCp * sign : (live.eval?.cpWhite ?? 0),
        mateWhite: typeof res.scoreMate === 'number' ? res.scoreMate * sign : null,
        depth: res.depth || 0,
        bestmove: res.bestmove || null
      };
      broadcastRoom(live, 'state');
    })
    .catch(() => {});
}

async function scheduleRookAiMove(room) {
  if (!room || room.mode !== 'rook' || room.result?.over) return;
  const turn = parseFen(room.fen).turn;
  const aiSeat = room.white.name === 'Rook-NNUE 3.0' ? 'w' : 'b';
  if (turn !== aiSeat) return;

  const moveSnapshot = room.moves.length;
  try {
    const res = await queryRookBestMove({
      moves: room.moves,
      fen: room.fen,
      movetimeMs: room.movetimeMs || 500,
      elo: room.elo || 1800,
      limitStrength: room.limitStrength !== false
    });
    const live = getArenaRoom(room.id);
    if (!live || live.result?.over || live.moves.length !== moveSnapshot || !res.bestmove) return;
    const stateBefore = parseFen(live.fen);
    const applied = applyUciMove(live.fen, res.bestmove);
    live.fen = applied.fen;
    live.moves.push(applied.move.uci);
    live.positions.push(live.fen.split(' ').slice(0, 4).join(' '));
    const sign = stateBefore.turn === 'w' ? 1 : -1;
    live.eval = {
      cpWhite: typeof res.scoreCp === 'number' ? res.scoreCp * sign : (live.eval?.cpWhite ?? 0),
      mateWhite: typeof res.scoreMate === 'number' ? res.scoreMate * sign : null,
      depth: res.depth || 0,
      bestmove: null
    };
    const now = Date.now();
    if (live.timeControl?.initialMs && live.moves.length >= 2) {
      live.clocks.running = true;
      live.clocks.lastTickAt = now;
    }
    const status = getGameStatus(live.fen, live.positions);
    if (status.over) {
      live.clocks.running = false;
      live.clocks.lastTickAt = null;
      live.result = {
        over: true,
        code: status.result,
        reason: status.reason,
        winner: status.result === '1-0' ? 'w' : status.result === '0-1' ? 'b' : 'draw'
      };
      saveRooms();
      broadcastRoom(live, 'state');
      notifyWhatsAppGameOver(live);
      return;
    }
    live.updatedAt = now;
    saveRooms();
    broadcastRoom(live, 'state');
  } catch (err) {
    broadcastRoom(room, 'error', { error: err?.message || 'Rook-NNUE gagal menghitung langkah.' });
  }
}

export async function playInitialRookMoveIfNeeded(room) {
  await scheduleRookAiMove(room);
  return getArenaRoom(room.id) || room;
}

export function applyArenaMove(room, uciMove, { bypassTurnCheck = false, seat = null, skipAi = false } = {}) {
  if (!room || room.result?.over) throw new Error('Game sudah selesai.');
  const now = Date.now();
  if (tickRoomClock(room, now)) {
    broadcastRoom(room, 'state');
    notifyWhatsAppGameOver(room);
    throw new Error(room.result.reason);
  }
  const state = parseFen(room.fen);
  if (!bypassTurnCheck && seat !== state.turn) {
    throw new Error(`Sekarang giliran ${state.turn === 'w' ? 'Putih' : 'Hitam'}.`);
  }

  const applied = applyUciMove(room.fen, uciMove);
  if (room.timeControl?.initialMs) {
    if (room.moves.length >= 1) {
      room.clocks[state.turn] += room.timeControl.incrementMs || 0;
    }
    room.clocks.running = true;
    room.clocks.lastTickAt = now;
  }

  room.fen = applied.fen;
  room.moves.push(applied.move.uci);
  room.positions.push(room.fen.split(' ').slice(0, 4).join(' '));
  room.drawOffer = null;
  room.updatedAt = now;

  const status = getGameStatus(room.fen, room.positions);
  if (status.over) {
    room.clocks.running = false;
    room.clocks.lastTickAt = null;
    room.result = {
      over: true,
      code: status.result,
      reason: status.reason,
      winner: status.result === '1-0' ? 'w' : status.result === '0-1' ? 'b' : 'draw'
    };
    applyEloResult(room);
    saveRooms();
    broadcastRoom(room, 'state');
    notifyWhatsAppGameOver(room);
    return { applied, gameOver: true };
  }

  saveRooms();
  broadcastRoom(room, 'state');
  if (room.mode === 'rook') {
    if (!skipAi) scheduleRookAiMove(room);
  } else {
    scheduleLiveRookEval(room);
  }
  return { applied, gameOver: false };
}

export function applyWaMoveToArena({ chatJid, actorJid, uciMove }) {
  const room = getLatestRoomByChat(chatJid);
  if (!room || room.result?.over || room.mode !== 'pvp') return null;
  const actorId = normalizePlayerId(actorJid);
  const wId = normalizePlayerId(room.white?.jid);
  const bId = normalizePlayerId(room.black?.jid);
  const turn = parseFen(room.fen).turn;
  let seat = null;
  if (wId && actorId === wId) seat = 'w';
  else if (bId && actorId === bId) seat = 'b';
  if (!seat) {
    throw new Error(`Kamu bukan pemain aktif di duel *${room.white.name} vs ${room.black.name}*.`);
  }
  if (seat !== turn) {
    throw new Error(`Sekarang giliran *${turn === 'w' ? room.white.name : room.black.name}* (${turn === 'w' ? 'Putih' : 'Hitam'}).`);
  }
  return { room, ...applyArenaMove(room, uciMove, { seat }) };
}

export function joinArenaRoomFromWa({ chatJid, actorJid, actorName }) {
  const room = getLatestRoomByChat(chatJid);
  if (!room || room.result?.over || room.mode !== 'pvp') return null;
  const actorId = normalizePlayerId(actorJid);
  if (normalizePlayerId(room.white.jid) === actorId) return { room, seat: 'w', already: true };
  if (normalizePlayerId(room.black.jid) === actorId) return { room, seat: 'b', already: true };
  if (room.black.jid) throw new Error('Duel sudah penuh (Putih & Hitam sudah terisi).');
  room.black.jid = actorJid;
  room.black.name = String(actorName || 'Hitam').slice(0, 28);
  room.updatedAt = Date.now();
  saveRooms();
  broadcastRoom(room, 'state');
  return { room, seat: 'b', already: false };
}

export function resignArenaRoom(room, seat) {
  if (!room || room.result?.over) return false;
  if (seat !== 'w' && seat !== 'b') return false;
  room.clocks.running = false;
  room.clocks.lastTickAt = null;
  const winner = seat === 'w' ? 'b' : 'w';
  room.result = {
    over: true,
    code: winner === 'w' ? '1-0' : '0-1',
    reason: `${seat === 'w' ? room.white.name : room.black.name} menyerah — ${winner === 'w' ? room.white.name : room.black.name} menang!`,
    winner
  };
  room.updatedAt = Date.now();
  applyEloResult(room);
  saveRooms();
  broadcastRoom(room, 'state');
  notifyWhatsAppGameOver(room);
  return true;
}

export function handleDrawAction(room, seat, action) {
  if (!room || room.result?.over || (seat !== 'w' && seat !== 'b')) return null;
  if (action === 'offer') {
    room.drawOffer = seat;
    saveRooms();
    broadcastRoom(room, 'state');
    return 'offered';
  }
  if (action === 'accept' && room.drawOffer && room.drawOffer !== seat) {
    room.clocks.running = false;
    room.clocks.lastTickAt = null;
    room.drawOffer = null;
    room.result = { over: true, code: '1/2-1/2', reason: 'Remis (kesepakatan bersama).', winner: 'draw' };
    room.updatedAt = Date.now();
    applyEloResult(room);
    saveRooms();
    broadcastRoom(room, 'state');
    notifyWhatsAppGameOver(room);
    return 'accepted';
  }
  if (action === 'decline' && room.drawOffer) {
    room.drawOffer = null;
    saveRooms();
    broadcastRoom(room, 'state');
    return 'declined';
  }
  return null;
}

export function getPrivateSeatUrl(room, actorJid) {
  if (!room) return null;
  const id = normalizePlayerId(actorJid);
  if (room.white.jid && normalizePlayerId(room.white.jid) === id) {
    return { seat: 'Putih', url: buildArenaPublicUrl(room.id, room.white.token) };
  }
  if (room.black.jid && normalizePlayerId(room.black.jid) === id) {
    return { seat: 'Hitam', url: buildArenaPublicUrl(room.id, room.black.token) };
  }
  return null;
}

function resolveSeatFromToken(room, token) {
  if (!token) return 'spec';
  if (safeTokenEqual(token, room.white?.token)) return 'w';
  if (safeTokenEqual(token, room.black?.token)) return 'b';
  return 'spec';
}

function buildArenaHtml(roomId, wsUrl) {
  const safeCfg = JSON.stringify({ roomId, wsUrl })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const template = fs.readFileSync(arenaHtmlPath, "utf8");
  return template.replace("__ARENA_CONFIG__", safeCfg);
}

export function attachChessRoutes(app) {
  app.get('/api/chess/leaderboard', (_req, res) => {
    res.json({ success: true, leaderboard: listLeaderboard(20) });
  });

  app.get('/api/chess/rooms/:roomId', (req, res) => {
    const room = getArenaRoom(req.params.roomId);
    if (!room) return res.status(404).json({ success: false, error: 'Room tidak ditemukan.' });
    res.json({ success: true, state: buildPublicRoomState(room, 'spec') });
  });

  app.get('/chess/:roomId', (req, res) => {
    const room = getArenaRoom(req.params.roomId);
    if (!room) {
      return res.status(404).send('Room catur tidak ditemukan atau sudah kedaluwarsa.');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildArenaHtml(room.id, buildChessWsUrl()));
  });
}

export function attachChessWebSocket(server, { path: wsPath = '/ws/chess', noServer = false, getWaSock = () => null } = {}) {
  globalWaSockGetter = getWaSock;
  const wss = new WebSocketServer(
    noServer
      ? { noServer: true, maxPayload: 4 * 1024 }
      : { server, path: wsPath, maxPayload: 4 * 1024 }
  );

  const heartbeat = setInterval(() => {
    for (const c of wss.clients) {
      if (c.isAlive === false) { c.terminate(); continue; }
      c.isAlive = false;
      try { c.ping(); } catch {}
    }
  }, 30_000);
  if (heartbeat.unref) heartbeat.unref();

  if (clockTicker) clearInterval(clockTicker);
  clockTicker = setInterval(() => {
    const rooms = loadRooms();
    const now = Date.now();
    for (const room of rooms.values()) {
      if (!room.result?.over && room.timeControl?.initialMs && room.clocks?.running) {
        if (tickRoomClock(room, now)) {
          broadcastRoom(room, 'state');
          notifyWhatsAppGameOver(room);
        }
      }
    }
  }, 1000);
  if (clockTicker.unref) clockTicker.unref();

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.chessRoomId = null;
    ws.chessSeat = 'spec';
    ws.lastChatAt = 0;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});

    if (wss.clients.size > MAX_WS_CLIENTS) {
      ws.close(1013, 'Arena sedang penuh');
      return;
    }

    const detach = () => {
      if (!ws.chessRoomId) return;
      const set = roomClients.get(ws.chessRoomId);
      if (set) {
        set.delete(ws);
        if (!set.size) roomClients.delete(ws.chessRoomId);
        const room = getArenaRoom(ws.chessRoomId);
        if (room) broadcastRoom(room, 'state');
      }
      ws.chessRoomId = null;
    };

    ws.on('close', detach);

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch {
        sendWsJson(ws, { type: 'error', error: 'Format pesan tidak valid.' });
        return;
      }

      if (msg.type === 'join') {
        const room = getArenaRoom(msg.roomId);
        if (!room) {
          sendWsJson(ws, { type: 'error', error: 'Room tidak ditemukan.' });
          return;
        }
        detach();
        ws.chessRoomId = room.id;
        ws.chessSeat = resolveSeatFromToken(room, String(msg.seatToken || ''));
        if (!roomClients.has(room.id)) roomClients.set(room.id, new Set());
        roomClients.get(room.id).add(ws);
        broadcastRoom(room, 'state');
        return;
      }

      const room = getArenaRoom(ws.chessRoomId);
      if (!room) {
        sendWsJson(ws, { type: 'error', error: 'Belum tergabung ke room.' });
        return;
      }

      if (msg.type === 'claim') {
        if (!room.openSeat || room.mode !== 'pvp' || room.result?.over) {
          sendWsJson(ws, { type: 'error', error: 'Kursi tidak dapat diambil.' });
          return;
        }
        const seat = msg.seat === 'w' ? 'w' : msg.seat === 'b' ? 'b' : null;
        if (!seat) return;
        const target = seat === 'w' ? room.white : room.black;
        if (target.claimed) {
          sendWsJson(ws, { type: 'error', error: 'Kursi tersebut sudah diambil pemain lain.' });
          return;
        }
        target.claimed = true;
        target.name = String(msg.name || (seat === 'w' ? 'Putih' : 'Hitam')).trim().slice(0, 28) || (seat === 'w' ? 'Putih' : 'Hitam');
        target.token = crypto.randomBytes(14).toString('base64url');
        ws.chessSeat = seat;
        saveRooms();
        sendWsJson(ws, { type: 'seat_assigned', seat, seatToken: target.token });
        broadcastRoom(room, 'state');
        addDashboardLog('CHESS', `Arena ${room.id}: ${target.name} mengambil ${seat === 'w' ? 'Putih' : 'Hitam'}`);
        return;
      }

      if (msg.type === 'move') {
        try {
          applyArenaMove(room, String(msg.uci || ''), { seat: ws.chessSeat });
        } catch (err) {
          sendWsJson(ws, { type: 'error', error: err?.message || 'Langkah ditolak.' });
        }
        return;
      }

      if (msg.type === 'resign') {
        resignArenaRoom(room, ws.chessSeat);
        return;
      }
      if (msg.type === 'draw_offer') {
        handleDrawAction(room, ws.chessSeat, 'offer');
        return;
      }
      if (msg.type === 'draw_accept') {
        handleDrawAction(room, ws.chessSeat, 'accept');
        return;
      }
      if (msg.type === 'draw_decline') {
        handleDrawAction(room, ws.chessSeat, 'decline');
        return;
      }

      if (msg.type === 'rematch') {
        if (!room.result?.over || (ws.chessSeat !== 'w' && ws.chessSeat !== 'b')) return;
        const prevWhite = room.white;
        room.white = room.black;
        room.black = prevWhite;
        room.fen = START_FEN;
        room.moves = [];
        room.positions = [START_FEN.split(' ').slice(0, 4).join(' ')];
        room.clocks = { w: room.timeControl.initialMs, b: room.timeControl.initialMs, lastTickAt: null, running: false };
        room.drawOffer = null;
        room.eval = { cpWhite: 0, mateWhite: null, depth: 0, bestmove: null };
        room.result = { over: false, code: '*', reason: '', winner: '' };
        room.eloApplied = false;
        room.eloDelta = null;
        room.updatedAt = Date.now();
        // Tukar seat pada client yang terhubung agar warna ikut bertukar
        const clients = roomClients.get(room.id) || [];
        for (const c of clients) {
          if (c.chessSeat === 'w') c.chessSeat = 'b';
          else if (c.chessSeat === 'b') c.chessSeat = 'w';
        }
        saveRooms();
        broadcastRoom(room, 'state');
        if (room.mode === 'rook') scheduleRookAiMove(room);
        return;
      }

      if (msg.type === 'chat') {
        const now = Date.now();
        if (now - ws.lastChatAt < 1000) return;
        ws.lastChatAt = now;
        const text = String(msg.text || '').trim().slice(0, 140);
        if (!text) return;
        const name = ws.chessSeat === 'w' ? room.white.name : ws.chessSeat === 'b' ? room.black.name : 'Penonton';
        room.chat.push({ name, text, ts: now });
        if (room.chat.length > MAX_CHAT_HISTORY) room.chat.shift();
        saveRooms();
        broadcastRoom(room, 'state');
      }
    });
  });

  if (server) {
    server.on('close', () => {
      clearInterval(heartbeat);
      if (clockTicker) { clearInterval(clockTicker); clockTicker = null; }
      try { wss.close(); } catch {}
    });
  }
  return wss;
}
