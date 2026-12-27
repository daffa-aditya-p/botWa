import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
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
  const safeCfg = JSON.stringify({ roomId, wsUrl }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#10161c">
<title>Live Chess Arena — NexusBot</title>
<style>
:root{--bg:#10161c;--panel:#192229;--border:#2d3c43;--text:#f2f5ef;--muted:#a4b3b5;--accent:#b3df82;--light:#dce3c5;--dark:#6d9278;--danger:#e05656}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;min-height:100vh}
header{max-width:960px;margin:auto;padding:12px 16px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:10px}
header h1{font-size:16px;letter-spacing:-.02em}
header h1 span{color:var(--accent)}
.pill{border:1px solid var(--border);border-radius:999px;padding:4px 10px;font-size:11px;color:var(--muted);display:flex;align-items:center;gap:6px}
.dot{width:7px;height:7px;border-radius:50%;background:#f59e0b;display:inline-block}
.dot.ok{background:#10b981}.dot.err{background:var(--danger)}
main{max-width:960px;margin:auto;padding:14px;display:grid;grid-template-columns:minmax(0,460px) minmax(260px,1fr);gap:16px;align-items:start}
@media(max-width:780px){main{grid-template-columns:1fr;padding:10px;gap:12px}}
.player-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:var(--panel);border:1px solid var(--border);border-radius:8px;margin:6px 0}
.player-info{min-width:0;display:flex;flex-direction:column}
.player-info strong{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.player-info small{font-size:11px;color:var(--muted)}
.clock{font-family:ui-monospace,Menlo,monospace;font-size:16px;font-weight:700;padding:5px 10px;border-radius:6px;background:#0d1318;border:1px solid var(--border);min-width:74px;text-align:center}
.clock.active{border-color:var(--accent);color:var(--accent)}
.clock.low{color:#fca5a5;border-color:var(--danger)}
.board-layout{display:flex;gap:8px;align-items:stretch;justify-content:center}
.eval-bar{width:14px;border-radius:5px;background:#0a1015;border:1px solid var(--border);position:relative;overflow:hidden;flex:0 0 14px}
.eval-fill{position:absolute;bottom:0;left:0;width:100%;height:50%;background:#ecefe6;transition:height .2s ease}
.eval-num{font-size:10px;color:var(--muted);font-family:ui-monospace,Menlo,monospace;text-align:center;margin-top:4px}
.board-wrap{width:100%;max-width:424px;border:2px solid var(--border);border-radius:6px;overflow:hidden;background:var(--dark);box-sizing:content-box}
.board{display:flex;flex-direction:column;width:100%}
.rk{display:flex;flex-wrap:nowrap;width:100%}
.sq{width:12.5%;aspect-ratio:1/1;border:0;padding:0;position:relative;display:flex;align-items:center;justify-content:center;background:var(--light);cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent}
.sq.dk{background:var(--dark)}
.sq.last{background:#cdd26a}.sq.dk.last{background:#aaa23a}
.sq.sel{background:var(--accent)}
.sq.chk{background:var(--danger)}
.sq svg{width:88%;height:88%;pointer-events:none;z-index:1}
.sq.dot:after{content:"";position:absolute;width:28%;height:28%;border-radius:50%;background:rgba(20,58,38,.45);z-index:2;pointer-events:none}
.sq.cap:after{content:"";position:absolute;width:88%;height:88%;border-radius:50%;border:4px solid rgba(20,58,38,.48);background:transparent;z-index:2;pointer-events:none}
.cd{position:absolute;font-size:9px;font-weight:700;color:#3c5b46;pointer-events:none;line-height:1}
.sq.dk .cd{color:var(--light)}
.cd.r{left:3px;top:3px}.cd.f{right:3px;bottom:2px}
.status{padding:9px 12px;border-radius:8px;background:#1f2d27;border:1px solid var(--border);color:#e0efd3;font-size:13px;margin:8px 0;text-align:center}
.claim-row,.btn-row{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
button{font:inherit;background:#243039;color:var(--text);border:1px solid var(--border);border-radius:7px;padding:7px 11px;font-size:12px;font-weight:700;cursor:pointer;flex:1;min-width:74px}
button:hover{border-color:var(--accent)}
button:disabled{opacity:.4;cursor:default}
button.accent{background:var(--accent);color:#1b2b1a;border-color:var(--accent)}
button.danger{color:#fca5a5;border-color:#6e3a38}
.panel{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:12px}
.panel h2{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin-bottom:8px}
.moves{max-height:180px;overflow-y:auto;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.7;color:#d6e0e2;word-break:break-word}
.chat-list{max-height:150px;overflow-y:auto;font-size:12px;display:flex;flex-direction:column;gap:5px;margin-bottom:8px}
.chat-item{background:#121920;border:1px solid #243138;border-radius:6px;padding:5px 8px;word-break:break-word}
.chat-item b{color:var(--accent)}
.chat-form{display:flex;gap:6px}
.chat-form input{flex:1;min-width:0;background:#0e141a;border:1px solid var(--border);border-radius:6px;padding:7px 9px;color:var(--text);font:inherit;font-size:12px}
.promo-modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.65);align-items:center;justify-content:center;z-index:20}
.promo-modal.show{display:flex}
.promo-box{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:16px;text-align:center}
.promo-box h3{margin-bottom:10px;font-size:14px}
.promo-grid{display:flex;gap:8px}
.hidden{display:none!important}
</style>
</head>
<body>
<header>
  <h1>NexusBot <span>Live Chess</span></h1>
  <div class="pill"><span class="dot" id="connDot"></span><span id="connLabel">Menghubungkan...</span><span id="viewerCount">· 0 penonton</span></div>
</header>
<main>
  <section>
    <div class="player-bar"><div class="player-info"><strong id="topName">Hitam</strong><small id="topMeta">-</small></div><div class="clock" id="topClock">--:--</div></div>
    <div class="board-layout">
      <div><div class="eval-bar" style="height:calc(100% - 18px)"><div class="eval-fill" id="evalFill"></div></div><div class="eval-num" id="evalNum">0.0</div></div>
      <div class="board-wrap"><div class="board" id="board"></div></div>
    </div>
    <div class="player-bar"><div class="player-info"><strong id="botName">Putih</strong><small id="botMeta">-</small></div><div class="clock" id="botClock">--:--</div></div>
    <div class="status" id="status">Memuat room...</div>
    <div class="claim-row hidden" id="claimRow">
      <button id="claimWhite" class="accent">Ambil Putih</button>
      <button id="claimBlack">Ambil Hitam</button>
    </div>
    <div class="btn-row">
      <button id="btnFlip">Putar</button>
      <button id="btnSound">Suara: ON</button>
      <button id="btnDraw">Remis</button>
      <button id="btnResign" class="danger">Menyerah</button>
      <button id="btnRematch" class="accent hidden">Rematch</button>
    </div>
    <div class="btn-row hidden" id="drawPrompt">
      <button id="btnAcceptDraw" class="accent">Terima Remis</button>
      <button id="btnDeclineDraw">Tolak</button>
    </div>
  </section>
  <aside>
    <div class="panel">
      <h2>Info & Notasi</h2>
      <div class="moves" id="moves">Belum ada langkah.</div>
      <div class="btn-row" style="margin-top:8px">
        <button id="btnCopyPgn">Salin PGN</button>
        <button id="btnCopyFen">Salin FEN</button>
        <button id="btnCopyLink">Salin Link</button>
      </div>
    </div>
    <div class="panel">
      <h2>Chat Room</h2>
      <div class="chat-list" id="chatList"></div>
      <form class="chat-form" id="chatForm">
        <input id="chatInput" maxlength="140" placeholder="Kirim pesan ke room..." autocomplete="off">
        <button type="submit" style="flex:0 0 64px">Kirim</button>
      </form>
    </div>
  </aside>
</main>
<div class="promo-modal" id="promoModal">
  <div class="promo-box">
    <h3>Pilih Promosi</h3>
    <div class="promo-grid">
      <button data-p="q">Ratu</button>
      <button data-p="r">Benteng</button>
      <button data-p="b">Gajah</button>
      <button data-p="n">Kuda</button>
    </div>
  </div>
</div>
<script>
(function(){
  var CFG = ${safeCfg};
  var FILES = 'abcdefgh';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var STORAGE_KEY = 'chess_seat_' + CFG.roomId;
  var urlParams = new URLSearchParams(location.search);
  var seatToken = urlParams.get('seat') || '';
  if (seatToken) { try { localStorage.setItem(STORAGE_KEY, seatToken); } catch (e) {} }
  else { try { seatToken = localStorage.getItem(STORAGE_KEY) || ''; } catch (e) {} }

  var ws = null;
  var room = null;
  var mySeat = 'spec';
  var flipped = false;
  var selected = '';
  var pendingPromo = null;
  var soundOn = true;
  var audioCtx = null;
  var clockOffsetMs = 0;

  var connDot = document.getElementById('connDot');
  var connLabel = document.getElementById('connLabel');
  var viewerCount = document.getElementById('viewerCount');
  var boardEl = document.getElementById('board');
  var topName = document.getElementById('topName');
  var topMeta = document.getElementById('topMeta');
  var topClock = document.getElementById('topClock');
  var botName = document.getElementById('botName');
  var botMeta = document.getElementById('botMeta');
  var botClock = document.getElementById('botClock');
  var evalFill = document.getElementById('evalFill');
  var evalNum = document.getElementById('evalNum');
  var statusEl = document.getElementById('status');
  var claimRow = document.getElementById('claimRow');
  var claimWhite = document.getElementById('claimWhite');
  var claimBlack = document.getElementById('claimBlack');
  var btnFlip = document.getElementById('btnFlip');
  var btnSound = document.getElementById('btnSound');
  var btnDraw = document.getElementById('btnDraw');
  var btnResign = document.getElementById('btnResign');
  var btnRematch = document.getElementById('btnRematch');
  var drawPrompt = document.getElementById('drawPrompt');
  var movesEl = document.getElementById('moves');
  var chatList = document.getElementById('chatList');
  var chatForm = document.getElementById('chatForm');
  var chatInput = document.getElementById('chatInput');
  var promoModal = document.getElementById('promoModal');

  function playTone(freq, dur, type){
    if (!soundOn) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      var osc = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      osc.type = type || 'triangle';
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.08, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
      osc.connect(g); g.connect(audioCtx.destination);
      osc.start(); osc.stop(audioCtx.currentTime + dur);
    } catch (e) {}
  }

  function svgPiece(p){
    var isW = p === p.toUpperCase();
    var k = p.toLowerCase();
    var fill = isW ? '#fffdf5' : '#23282d';
    var stroke = isW ? '#1e2428' : '#0f1215';
    var hi = isW ? '#d7ddd3' : '#6c7782';
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 45 45');
    function add(tag, attrs){ var el = document.createElementNS(SVG_NS, tag); for (var key in attrs) el.setAttribute(key, attrs[key]); svg.appendChild(el); }
    var base = { fill: fill, stroke: stroke, 'stroke-width': '1.6', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
    if (k === 'p') add('path', { d: 'M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47 1.47-1.19 2.41-3 2.41-5.03 0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z', fill: fill, stroke: stroke, 'stroke-width': '1.6' });
    else if (k === 'r') { add('path', Object.assign({ d: 'M9 39h27v-3H9v3zm3-3v-4h21v4H12zm-1-22V9h4v2h5V9h5v2h5V9h4v5l-3 3v11l3 3v1H11v-1l3-3V17l-3-3z' }, base)); add('path', { d: 'M14 29h17M14 17h17M11 14h23', fill: 'none', stroke: hi, 'stroke-width': '1.1' }); }
    else if (k === 'n') { add('path', Object.assign({ d: 'M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21' }, base)); add('path', Object.assign({ d: 'M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.99-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.99 2.5-3c1 0 1 3 1 3' }, base)); add('circle', { cx: '15', cy: '15.5', r: '1.2', fill: isW ? stroke : '#eef2f5' }); }
    else if (k === 'b') { add('path', Object.assign({ d: 'M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.35.49-2.32.47-3-.5 1.35-1.94 3-2 3-2zm6-4c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z' }, base)); add('circle', Object.assign({ cx: '22.5', cy: '8', r: '2.5' }, base)); add('path', { d: 'M17.5 26h10M15 30h15m-7.5-14.5v5M20 18h5', fill: 'none', stroke: hi, 'stroke-width': '1.3' }); }
    else if (k === 'q') { add('circle', Object.assign({ cx: '6', cy: '12', r: '2' }, base)); add('circle', Object.assign({ cx: '14', cy: '9', r: '2' }, base)); add('circle', Object.assign({ cx: '22.5', cy: '8', r: '2' }, base)); add('circle', Object.assign({ cx: '31', cy: '9', r: '2' }, base)); add('circle', Object.assign({ cx: '39', cy: '12', r: '2' }, base)); add('path', Object.assign({ d: 'M9 26c8.5-1.5 21-1.5 27 0l2-12-7 11V11l-5.5 13.5-3-15-3 15-5.5-14V25L7 14l2 12zm0 0c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z' }, base)); add('path', { d: 'M11.5 30c3.5-1 18.5-1 22 0M12 33.5c6-1 15-1 21 0', fill: 'none', stroke: hi, 'stroke-width': '1.1' }); }
    else if (k === 'k') { add('path', { d: 'M22.5 11.63V6M20 8h5', fill: 'none', stroke: stroke, 'stroke-width': '1.8', 'stroke-linecap': 'round' }); add('path', Object.assign({ d: 'M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5' }, base)); add('path', Object.assign({ d: 'M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10V37z' }, base)); add('path', { d: 'M11.5 30c5.5-3 15.5-3 21 0M11.5 33.5c5.5-3 15.5-3 21 0M11.5 37c5.5-3 15.5-3 21 0', fill: 'none', stroke: hi, 'stroke-width': '1.1' }); }
    return svg;
  }

  function parseBoard(fen){
    var rows = fen.split(' ')[0].split('/'), out = [];
    for (var r = 0; r < 8; r++) {
      var line = [];
      for (var i = 0; i < rows[r].length; i++) {
        var ch = rows[r][i];
        if (ch >= '1' && ch <= '8') for (var k = 0; k < Number(ch); k++) line.push('');
        else line.push(ch);
      }
      out.push(line);
    }
    return out;
  }
  function rcToSq(r, c){ return FILES[c] + (8 - r); }
  function fmtClock(ms){
    if (!room || !room.timeControl || !room.timeControl.initialMs) return '--:--';
    var s = Math.max(0, Math.ceil(ms / 1000));
    var m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  function updateClocks(){
    if (!room) return;
    var elapsed = room.clocks && room.clocks.running ? Math.max(0, Date.now() + clockOffsetMs - (room.serverTime || Date.now())) : 0;
    var wMs = (room.clocks.w || 0) - (room.turn === 'w' ? elapsed : 0);
    var bMs = (room.clocks.b || 0) - (room.turn === 'b' ? elapsed : 0);
    var topIsW = flipped;
    topClock.textContent = fmtClock(topIsW ? wMs : bMs);
    botClock.textContent = fmtClock(topIsW ? bMs : wMs);
    topClock.className = 'clock' + ((room.turn === (topIsW ? 'w' : 'b') && !room.result.over) ? ' active' : '') + (((topIsW ? wMs : bMs) < 20000 && room.timeControl.initialMs) ? ' low' : '');
    botClock.className = 'clock' + ((room.turn === (topIsW ? 'b' : 'w') && !room.result.over) ? ' active' : '') + (((topIsW ? bMs : wMs) < 20000 && room.timeControl.initialMs) ? ' low' : '');
  }
  setInterval(updateClocks, 200);

  function render(){
    if (!room) return;
    viewerCount.textContent = '· ' + (room.viewers || 0) + ' penonton';
    var topW = flipped;
    var wLabel = room.white.name + (room.white.rating ? ' (' + room.white.rating + ')' : '');
    var bLabel = room.black.name + (room.black.rating ? ' (' + room.black.rating + ')' : '');
    topName.textContent = topW ? wLabel : bLabel;
    botName.textContent = topW ? bLabel : wLabel;
    topMeta.textContent = (topW ? 'Putih' : 'Hitam') + (mySeat === (topW ? 'w' : 'b') ? ' · Kamu' : '');
    botMeta.textContent = (topW ? 'Hitam' : 'Putih') + (mySeat === (topW ? 'b' : 'w') ? ' · Kamu' : '');

    var cp = room.eval && typeof room.eval.cpWhite === 'number' ? room.eval.cpWhite : 0;
    var mate = room.eval ? room.eval.mateWhite : null;
    if (typeof mate === 'number') {
      evalNum.textContent = (mate > 0 ? '+M' : '-M') + Math.abs(mate);
      evalFill.style.height = (mate > 0 ? 96 : 4) + '%';
    } else {
      evalNum.textContent = (cp >= 0 ? '+' : '') + (cp / 100).toFixed(1);
      evalFill.style.height = Math.round(50 + (Math.max(-900, Math.min(900, cp)) / 900) * 44) + '%';
    }

    var canClaim = room.mode === 'pvp' && room.openSeat && mySeat === 'spec' && !room.result.over && (!room.white.claimed || !room.black.claimed);
    claimRow.className = canClaim ? 'claim-row' : 'claim-row hidden';
    claimWhite.disabled = room.white.claimed;
    claimBlack.disabled = room.black.claimed;
    btnDraw.disabled = room.result.over || mySeat === 'spec';
    btnResign.disabled = room.result.over || mySeat === 'spec';
    btnRematch.className = (room.result.over && mySeat !== 'spec') ? 'accent' : 'accent hidden';
    drawPrompt.className = (!room.result.over && room.drawOffer && mySeat !== 'spec' && room.drawOffer !== mySeat) ? 'btn-row' : 'btn-row hidden';

    if (room.result.over) {
      statusEl.textContent = room.result.code + ' · ' + room.result.reason;
    } else {
      var who = room.turn === 'w' ? 'Putih' : 'Hitam';
      statusEl.textContent = 'Giliran ' + who + (room.check ? ' (SKAK!)' : '') + (mySeat === room.turn ? ' — Giliran kamu' : (mySeat === 'spec' ? ' · Mode penonton' : ' — Menunggu lawan'));
    }

    var grid = parseBoard(room.fen);
    var lf = room.lastMove ? room.lastMove.slice(0, 2) : '';
    var lt = room.lastMove ? room.lastMove.slice(2, 4) : '';
    var chkSq = '';
    if (room.check) {
      var kt = room.turn === 'w' ? 'K' : 'k';
      for (var kr = 0; kr < 8; kr++) for (var kc = 0; kc < 8; kc++) if (grid[kr][kc] === kt) chkSq = rcToSq(kr, kc);
    }
    var targets = {};
    if (selected) {
      for (var i = 0; i < room.legalMoves.length; i++) {
        if (room.legalMoves[i][0] === selected) targets[room.legalMoves[i][1]] = room.legalMoves[i][3] ? 'cap' : 'dot';
      }
    }

    boardEl.textContent = '';
    for (var vr = 0; vr < 8; vr++) {
      var row = document.createElement('div');
      row.className = 'rk';
      for (var vc = 0; vc < 8; vc++) {
        var r = flipped ? 7 - vr : vr;
        var c = flipped ? 7 - vc : vc;
        var sq = rcToSq(r, c);
        var cls = 'sq' + (((r + c) % 2) ? ' dk' : '');
        if (sq === lf || sq === lt) cls += ' last';
        if (sq === selected) cls += ' sel';
        if (sq === chkSq) cls += ' chk';
        if (targets[sq]) cls += ' ' + targets[sq];
        var b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        if (vc === 0) { var cr = document.createElement('span'); cr.className = 'cd r'; cr.textContent = String(8 - r); b.appendChild(cr); }
        if (vr === 7) { var cf = document.createElement('span'); cf.className = 'cd f'; cf.textContent = FILES[c]; b.appendChild(cf); }
        if (grid[r][c]) b.appendChild(svgPiece(grid[r][c]));
        (function(s){ b.addEventListener('click', function(){ onTap(s); }); })(sq);
        row.appendChild(b);
      }
      boardEl.appendChild(row);
    }

    var pairs = [];
    for (var mi = 0; mi < room.moves.length; mi += 2) {
      pairs.push((mi / 2 + 1) + '. ' + room.moves[mi] + (room.moves[mi + 1] ? ' ' + room.moves[mi + 1] : ''));
    }
    movesEl.textContent = pairs.length ? pairs.join('   ') : 'Belum ada langkah.';

    chatList.textContent = '';
    (room.chat || []).forEach(function(cm){
      var d = document.createElement('div');
      d.className = 'chat-item';
      var bn = document.createElement('b');
      bn.textContent = cm.name + ': ';
      d.appendChild(bn);
      d.appendChild(document.createTextNode(cm.text));
      chatList.appendChild(d);
    });
    chatList.scrollTop = chatList.scrollHeight;
    updateClocks();
  }

  function send(msg){ if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

  function onTap(sq){
    if (!room || room.result.over) return;
    if (mySeat !== room.turn) return;
    if (selected) {
      var cands = room.legalMoves.filter(function(m){ return m[0] === selected && m[1] === sq; });
      if (cands.length) {
        if (cands.some(function(m){ return !!m[2]; })) {
          pendingPromo = { from: selected, to: sq };
          promoModal.className = 'promo-modal show';
          return;
        }
        send({ type: 'move', uci: selected + sq });
        selected = '';
        render();
        return;
      }
    }
    var grid = parseBoard(room.fen);
    var p = grid[8 - Number(sq[1])][FILES.indexOf(sq[0])];
    var own = p && ((mySeat === 'w' && p === p.toUpperCase()) || (mySeat === 'b' && p === p.toLowerCase()));
    if (own && room.legalMoves.some(function(m){ return m[0] === sq; })) {
      selected = selected === sq ? '' : sq;
      render();
    } else {
      selected = '';
      render();
    }
  }

  promoModal.addEventListener('click', function(e){
    var pr = e.target && e.target.getAttribute('data-p');
    if (!pr || !pendingPromo) return;
    send({ type: 'move', uci: pendingPromo.from + pendingPromo.to + pr });
    pendingPromo = null; selected = '';
    promoModal.className = 'promo-modal';
  });
  claimWhite.addEventListener('click', function(){
    var nm = prompt('Nama kamu untuk Putih:', (room && room.white.name) || 'Putih');
    if (nm !== null) send({ type: 'claim', seat: 'w', name: nm.trim() || 'Putih' });
  });
  claimBlack.addEventListener('click', function(){
    var nm = prompt('Nama kamu untuk Hitam:', (room && room.black.name) || 'Hitam');
    if (nm !== null) send({ type: 'claim', seat: 'b', name: nm.trim() || 'Hitam' });
  });
  btnFlip.addEventListener('click', function(){ flipped = !flipped; render(); });
  btnSound.addEventListener('click', function(){ soundOn = !soundOn; btnSound.textContent = 'Suara: ' + (soundOn ? 'ON' : 'OFF'); });
  btnDraw.addEventListener('click', function(){ send({ type: 'draw_offer' }); });
  btnResign.addEventListener('click', function(){ if (confirm('Yakin menyerah?')) send({ type: 'resign' }); });
  btnRematch.addEventListener('click', function(){ send({ type: 'rematch' }); });
  document.getElementById('btnAcceptDraw').addEventListener('click', function(){ send({ type: 'draw_accept' }); });
  document.getElementById('btnDeclineDraw').addEventListener('click', function(){ send({ type: 'draw_decline' }); });
  document.getElementById('btnCopyPgn').addEventListener('click', function(){ if (room) navigator.clipboard?.writeText(room.pgn); });
  document.getElementById('btnCopyFen').addEventListener('click', function(){ if (room) navigator.clipboard?.writeText(room.fen); });
  document.getElementById('btnCopyLink').addEventListener('click', function(){ navigator.clipboard?.writeText(location.origin + location.pathname); });
  chatForm.addEventListener('submit', function(e){
    e.preventDefault();
    var t = chatInput.value.trim();
    if (!t) return;
    send({ type: 'chat', text: t });
    chatInput.value = '';
  });

  function connect(){
    try {
      ws = new WebSocket(CFG.wsUrl);
      ws.onopen = function(){
        connDot.className = 'dot ok';
        connLabel.textContent = 'LIVE';
        send({ type: 'join', roomId: CFG.roomId, seatToken: seatToken });
      };
      ws.onmessage = function(ev){
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'seat_assigned' && msg.seatToken) {
          seatToken = msg.seatToken;
          mySeat = msg.seat;
          if (mySeat === 'b') flipped = true;
          try { localStorage.setItem(STORAGE_KEY, seatToken); } catch (e) {}
          render();
        } else if (msg.type === 'state' && msg.state) {
          var prevMoves = room ? room.moves.length : -1;
          var prevOver = room ? room.result.over : false;
          room = msg.state;
          if (msg.yourSeat) mySeat = msg.yourSeat;
          if (prevMoves === -1 && mySeat === 'b') flipped = true;
          clockOffsetMs = (room.serverTime || Date.now()) - Date.now();
          if (prevMoves !== -1 && room.moves.length > prevMoves) {
            if (room.result.over && !prevOver) playTone(520, 0.35, 'sawtooth');
            else if (room.check) playTone(660, 0.16, 'square');
            else playTone(380, 0.08, 'triangle');
          }
          render();
        } else if (msg.type === 'error' && msg.error) {
          statusEl.textContent = 'Error: ' + msg.error;
        }
      };
      ws.onclose = function(){
        connDot.className = 'dot err';
        connLabel.textContent = 'Reconnect...';
        setTimeout(connect, 2000);
      };
    } catch (e) {
      connDot.className = 'dot err';
      connLabel.textContent = 'WS Error';
    }
  }
  connect();
})();
</script>
</body>
</html>`;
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
