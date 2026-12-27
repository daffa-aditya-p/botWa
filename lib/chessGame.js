import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MB } from '@rexxhayanasi/elaina-baileys';
import { config } from '../config.js';
import { safeReply } from './antiBan.js';
import { addDashboardLog } from './dashboard.js';
import {
  createArenaRoom,
  getLatestRoomByChat,
  getLatestRoomByPlayer,
  applyArenaMove,
  applyWaMoveToArena,
  joinArenaRoomFromWa,
  playInitialRookMoveIfNeeded,
  resignArenaRoom,
  handleDrawAction,
  getPrivateSeatUrl,
  buildArenaPublicUrl,
  parseTimeControl,
  formatLeaderboardText,
  normalizePlayerId
} from './chessArena.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const FILES = 'abcdefgh';
const PIECE_VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const PIECE_GLYPHS = {
  K: '\u2654', Q: '\u2655', R: '\u2656', B: '\u2657', N: '\u2658', P: '\u2659',
  k: '\u265A', q: '\u265B', r: '\u265C', b: '\u265D', n: '\u265E', p: '\u265F'
};
const MOVE_UCI_RE = /^[a-h][1-8][a-h][1-8][nbrq]?$/i;

const gamesFilePath = path.join(process.cwd(), 'session', 'chess_games.json');
let gamesCache = null;

function loadGames() {
  if (gamesCache) return gamesCache;
  try {
    if (fs.existsSync(gamesFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(gamesFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        gamesCache = parsed;
        return gamesCache;
      }
    }
  } catch {}
  gamesCache = {};
  return gamesCache;
}

function saveGames() {
  try {
    const dir = path.dirname(gamesFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${gamesFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(loadGames(), null, 2), 'utf8');
    fs.renameSync(tmp, gamesFilePath);
  } catch {}
}

function sqToRC(sq) {
  return [8 - Number(sq[1]), FILES.indexOf(sq[0])];
}

function rcToSq(r, c) {
  return `${FILES[c]}${8 - r}`;
}

function inBounds(r, c) {
  return r >= 0 && r < 8 && c >= 0 && c < 8;
}

function isWhitePiece(p) {
  return Boolean(p) && p === p.toUpperCase();
}

function pieceColor(p) {
  if (!p) return null;
  return isWhitePiece(p) ? 'w' : 'b';
}

export function parseFen(fen = START_FEN) {
  const parts = String(fen || START_FEN).trim().split(/\s+/);
  const rows = (parts[0] || '').split('/');
  if (rows.length !== 8) throw new Error('FEN tidak valid.');
  const board = Array.from({ length: 8 }, () => Array(8).fill(''));
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') c += Number(ch);
      else if ('pnbrqkPNBRQK'.includes(ch) && c < 8) board[r][c++] = ch;
      else throw new Error('FEN tidak valid.');
    }
    if (c !== 8) throw new Error('FEN tidak valid.');
  }
  return {
    board,
    turn: parts[1] === 'b' ? 'b' : 'w',
    castling: parts[2] || '-',
    ep: parts[3] && parts[3] !== '-' ? parts[3] : null,
    halfmove: Math.max(0, parseInt(parts[4] || '0', 10) || 0),
    fullmove: Math.max(1, parseInt(parts[5] || '1', 10) || 1)
  };
}

export function toFen(state) {
  const rows = [];
  for (let r = 0; r < 8; r++) {
    let empty = 0;
    let row = '';
    for (let c = 0; c < 8; c++) {
      const p = state.board[r][c];
      if (!p) empty++;
      else {
        if (empty) {
          row += String(empty);
          empty = 0;
        }
        row += p;
      }
    }
    if (empty) row += String(empty);
    rows.push(row);
  }
  return `${rows.join('/')} ${state.turn} ${state.castling || '-'} ${state.ep || '-'} ${state.halfmove} ${state.fullmove}`;
}

function cloneState(state) {
  return {
    board: state.board.map((row) => row.slice()),
    turn: state.turn,
    castling: state.castling,
    ep: state.ep,
    halfmove: state.halfmove,
    fullmove: state.fullmove
  };
}

function findKing(board, color) {
  const target = color === 'w' ? 'K' : 'k';
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (board[r][c] === target) return [r, c];
    }
  }
  return null;
}

function isSquareAttacked(board, tr, tc, byColor) {
  const pawnDir = byColor === 'w' ? 1 : -1;
  const pawnChar = byColor === 'w' ? 'P' : 'p';
  for (const dc of [-1, 1]) {
    const r = tr + pawnDir;
    const c = tc + dc;
    if (inBounds(r, c) && board[r][c] === pawnChar) return true;
  }
  const knightChar = byColor === 'w' ? 'N' : 'n';
  for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
    const r = tr + dr;
    const c = tc + dc;
    if (inBounds(r, c) && board[r][c] === knightChar) return true;
  }
  const kingChar = byColor === 'w' ? 'K' : 'k';
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const r = tr + dr;
      const c = tc + dc;
      if (inBounds(r, c) && board[r][c] === kingChar) return true;
    }
  }
  const bishopChar = byColor === 'w' ? 'B' : 'b';
  const queenChar = byColor === 'w' ? 'Q' : 'q';
  for (const [dr, dc] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    let r = tr + dr;
    let c = tc + dc;
    while (inBounds(r, c)) {
      const p = board[r][c];
      if (p) {
        if (p === bishopChar || p === queenChar) return true;
        break;
      }
      r += dr;
      c += dc;
    }
  }
  const rookChar = byColor === 'w' ? 'R' : 'r';
  for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
    let r = tr + dr;
    let c = tc + dc;
    while (inBounds(r, c)) {
      const p = board[r][c];
      if (p) {
        if (p === rookChar || p === queenChar) return true;
        break;
      }
      r += dr;
      c += dc;
    }
  }
  return false;
}

export function isInCheck(state, color = state.turn) {
  const k = findKing(state.board, color);
  if (!k) return false;
  return isSquareAttacked(state.board, k[0], k[1], color === 'w' ? 'b' : 'w');
}

function generatePseudoMoves(state) {
  const moves = [];
  const { board, turn, castling, ep } = state;
  const enemy = turn === 'w' ? 'b' : 'w';
  const push = (r1, c1, r2, c2, promo = '', flags = {}) => {
    moves.push({
      from: rcToSq(r1, c1),
      to: rcToSq(r2, c2),
      promo,
      uci: `${rcToSq(r1, c1)}${rcToSq(r2, c2)}${promo}`,
      ...flags
    });
  };
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c];
      if (!p || pieceColor(p) !== turn) continue;
      const lower = p.toLowerCase();
      if (lower === 'p') {
        const dir = turn === 'w' ? -1 : 1;
        const startRow = turn === 'w' ? 6 : 1;
        const promoRow = turn === 'w' ? 0 : 7;
        const nr = r + dir;
        if (inBounds(nr, c) && !board[nr][c]) {
          if (nr === promoRow) {
            for (const pr of ['q', 'r', 'b', 'n']) push(r, c, nr, c, pr);
          } else {
            push(r, c, nr, c);
            if (r === startRow && !board[r + dir * 2][c]) push(r, c, r + dir * 2, c, '', { doublePawn: true });
          }
        }
        for (const dc of [-1, 1]) {
          const nc = c + dc;
          if (!inBounds(nr, nc)) continue;
          const target = board[nr][nc];
          if (target && pieceColor(target) === enemy) {
            if (nr === promoRow) {
              for (const pr of ['q', 'r', 'b', 'n']) push(r, c, nr, nc, pr, { capture: true });
            } else {
              push(r, c, nr, nc, '', { capture: true });
            }
          } else if (ep && rcToSq(nr, nc) === ep) {
            push(r, c, nr, nc, '', { capture: true, enPassant: true });
          }
        }
      } else if (lower === 'n') {
        for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
          const nr = r + dr;
          const nc = c + dc;
          if (!inBounds(nr, nc)) continue;
          const t = board[nr][nc];
          if (!t || pieceColor(t) === enemy) push(r, c, nr, nc, '', { capture: Boolean(t) });
        }
      } else if (lower === 'b' || lower === 'r' || lower === 'q') {
        const dirs = [];
        if (lower === 'b' || lower === 'q') dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
        if (lower === 'r' || lower === 'q') dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
        for (const [dr, dc] of dirs) {
          let nr = r + dr;
          let nc = c + dc;
          while (inBounds(nr, nc)) {
            const t = board[nr][nc];
            if (!t) push(r, c, nr, nc);
            else {
              if (pieceColor(t) === enemy) push(r, c, nr, nc, '', { capture: true });
              break;
            }
            nr += dr;
            nc += dc;
          }
        }
      } else if (lower === 'k') {
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (!dr && !dc) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (!inBounds(nr, nc)) continue;
            const t = board[nr][nc];
            if (!t || pieceColor(t) === enemy) push(r, c, nr, nc, '', { capture: Boolean(t) });
          }
        }
        if (turn === 'w' && r === 7 && c === 4 && !isSquareAttacked(board, 7, 4, 'b')) {
          if (castling.includes('K') && !board[7][5] && !board[7][6] && board[7][7] === 'R' && !isSquareAttacked(board, 7, 5, 'b') && !isSquareAttacked(board, 7, 6, 'b')) push(7, 4, 7, 6, '', { castle: 'K' });
          if (castling.includes('Q') && !board[7][3] && !board[7][2] && !board[7][1] && board[7][0] === 'R' && !isSquareAttacked(board, 7, 3, 'b') && !isSquareAttacked(board, 7, 2, 'b')) push(7, 4, 7, 2, '', { castle: 'Q' });
        } else if (turn === 'b' && r === 0 && c === 4 && !isSquareAttacked(board, 0, 4, 'w')) {
          if (castling.includes('k') && !board[0][5] && !board[0][6] && board[0][7] === 'r' && !isSquareAttacked(board, 0, 5, 'w') && !isSquareAttacked(board, 0, 6, 'w')) push(0, 4, 0, 6, '', { castle: 'k' });
          if (castling.includes('q') && !board[0][3] && !board[0][2] && !board[0][1] && board[0][0] === 'r' && !isSquareAttacked(board, 0, 3, 'w') && !isSquareAttacked(board, 0, 2, 'w')) push(0, 4, 0, 2, '', { castle: 'q' });
        }
      }
    }
  }
  return moves;
}

function applyMoveUnchecked(state, move) {
  const next = cloneState(state);
  const [r1, c1] = sqToRC(move.from);
  const [r2, c2] = sqToRC(move.to);
  const piece = next.board[r1][c1];
  const captured = next.board[r2][c2];
  next.board[r1][c1] = '';
  if (move.enPassant) next.board[r1][c2] = '';
  next.board[r2][c2] = move.promo ? (next.turn === 'w' ? move.promo.toUpperCase() : move.promo.toLowerCase()) : piece;
  if (move.castle === 'K') { next.board[7][5] = 'R'; next.board[7][7] = ''; }
  else if (move.castle === 'Q') { next.board[7][3] = 'R'; next.board[7][0] = ''; }
  else if (move.castle === 'k') { next.board[0][5] = 'r'; next.board[0][7] = ''; }
  else if (move.castle === 'q') { next.board[0][3] = 'r'; next.board[0][0] = ''; }
  let castling = next.castling === '-' ? '' : next.castling;
  if (piece === 'K') castling = castling.replace(/[KQ]/g, '');
  if (piece === 'k') castling = castling.replace(/[kq]/g, '');
  if (move.from === 'h1' || move.to === 'h1') castling = castling.replace('K', '');
  if (move.from === 'a1' || move.to === 'a1') castling = castling.replace('Q', '');
  if (move.from === 'h8' || move.to === 'h8') castling = castling.replace('k', '');
  if (move.from === 'a8' || move.to === 'a8') castling = castling.replace('q', '');
  next.castling = castling || '-';
  next.ep = move.doublePawn ? rcToSq((r1 + r2) / 2, c1) : null;
  next.halfmove = piece.toLowerCase() === 'p' || captured || move.enPassant ? 0 : next.halfmove + 1;
  if (next.turn === 'b') next.fullmove++;
  next.turn = next.turn === 'w' ? 'b' : 'w';
  return next;
}

export function getLegalMoves(state) {
  const pseudo = generatePseudoMoves(state);
  const legal = [];
  for (const m of pseudo) {
    const next = applyMoveUnchecked(state, m);
    if (!isInCheck(next, state.turn)) legal.push(m);
  }
  return legal;
}

export function applyUciMove(fen, uciMove) {
  const clean = String(uciMove || '').trim().toLowerCase();
  const state = parseFen(fen);
  const legal = getLegalMoves(state);
  let matched = legal.find((m) => m.uci === clean);
  if (!matched && clean.length === 4) matched = legal.find((m) => m.uci === `${clean}q`);
  if (!matched) throw new Error(`Langkah "${clean}" tidak legal pada posisi ini.`);
  const next = applyMoveUnchecked(state, matched);
  return { move: matched, fen: toFen(next), state: next };
}

function hasInsufficientMaterial(board) {
  const pieces = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c];
      if (!p || p.toLowerCase() === 'k') continue;
      pieces.push(p.toLowerCase());
    }
  }
  return pieces.length === 0 || (pieces.length === 1 && (pieces[0] === 'n' || pieces[0] === 'b'));
}

export function getGameStatus(fen, moveHistory = []) {
  const state = parseFen(fen);
  const legal = getLegalMoves(state);
  const check = isInCheck(state, state.turn);
  if (legal.length === 0) {
    if (check) {
      return { over: true, result: state.turn === 'w' ? '0-1' : '1-0', reason: state.turn === 'w' ? 'Skakmat — Hitam menang!' : 'Skakmat — Putih menang!', check: true, legal };
    }
    return { over: true, result: '1/2-1/2', reason: 'Remis (Stalemate)!', check: false, legal };
  }
  if (state.halfmove >= 100) return { over: true, result: '1/2-1/2', reason: 'Remis (50 langkah)!', check, legal };
  if (hasInsufficientMaterial(state.board)) return { over: true, result: '1/2-1/2', reason: 'Remis (materi kurang)!', check, legal };
  const curPos = fen.split(' ').slice(0, 4).join(' ');
  if (moveHistory.filter((h) => h === curPos).length >= 3) return { over: true, result: '1/2-1/2', reason: 'Remis (pengulangan 3x)!', check, legal };
  return { over: false, result: '*', reason: '', check, legal };
}

function materialEvalCp(state) {
  let score = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = state.board[r][c];
      if (!p) continue;
      score += isWhitePiece(p) ? PIECE_VALUES[p.toLowerCase()] : -PIECE_VALUES[p.toLowerCase()];
    }
  }
  return score;
}

// Engine UCI worker tunggal untuk Rook-NNUE 3.0 (opsional via .catur rook / .catur <langkah>)
const DEFAULT_ROOK_BIN = '/data/data/com.termux/files/home/rook-nnue/rook-v3-cl';
const DEFAULT_ROOK_EVAL = '/data/data/com.termux/files/home/rook-nnue/rook-nnue.bin';
const IDLE_CLOSE_MS = 120_000;

let rookProc = null;
let rookName = 'Rook-NNUE 3.0';
let rookIdleTimer = null;
let rookQueue = Promise.resolve();
let rookStdoutBuffer = '';
let rookQueuedLines = [];
let rookLineWaiters = [];
let lastLimitStrength = null;
let lastElo = null;

function getRookPaths() {
  return {
    bin: process.env.ROOK_BIN || config.chess?.rookBin || DEFAULT_ROOK_BIN,
    evalFile: process.env.ROOK_EVAL || config.chess?.rookEval || DEFAULT_ROOK_EVAL
  };
}

function resetIdleTimer() {
  if (rookIdleTimer) clearTimeout(rookIdleTimer);
  rookIdleTimer = setTimeout(() => closeRookEngine(), IDLE_CLOSE_MS);
  if (rookIdleTimer.unref) rookIdleTimer.unref();
}

export function closeRookEngine() {
  if (rookIdleTimer) {
    clearTimeout(rookIdleTimer);
    rookIdleTimer = null;
  }
  const proc = rookProc;
  rookProc = null;
  rookStdoutBuffer = '';
  rookQueuedLines = [];
  const waiters = rookLineWaiters;
  rookLineWaiters = [];
  for (const w of waiters) w.reject(new Error('Engine Rook-NNUE dihentikan.'));
  if (proc && !proc.killed) {
    try { proc.stdin.write('quit\n'); } catch {}
    setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} }, 300).unref?.();
  }
}

function readNextLine(timeoutMs = 10_000) {
  if (rookQueuedLines.length) return Promise.resolve(rookQueuedLines.shift());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rookLineWaiters = rookLineWaiters.filter((w) => w.resolve !== wrappedResolve);
      reject(new Error('Timeout menunggu respon Rook-NNUE 3.0.'));
    }, timeoutMs);
    const wrappedResolve = (line) => { clearTimeout(timer); resolve(line); };
    const wrappedReject = (err) => { clearTimeout(timer); reject(err); };
    rookLineWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
  });
}

function writeUci(cmd) {
  if (!rookProc || rookProc.killed) throw new Error('Engine Rook-NNUE tidak berjalan.');
  rookProc.stdin.write(`${cmd}\n`);
}

async function ensureRookStarted() {
  if (rookProc && !rookProc.killed && rookProc.exitCode === null) {
    resetIdleTimer();
    return;
  }
  const { bin, evalFile } = getRookPaths();
  if (!fs.existsSync(bin)) throw new Error(`Binary Rook-NNUE tidak ditemukan di ${bin}`);
  if (!fs.existsSync(evalFile)) throw new Error(`File bobot NNUE tidak ditemukan di ${evalFile}`);
  rookStdoutBuffer = '';
  rookQueuedLines = [];
  rookLineWaiters = [];
  lastLimitStrength = null;
  lastElo = null;

  const proc = spawn(bin, [evalFile], { stdio: ['pipe', 'pipe', 'ignore'] });
  rookProc = proc;
  proc.stdout.on('data', (chunk) => {
    rookStdoutBuffer += chunk.toString('utf8');
    let nl;
    while ((nl = rookStdoutBuffer.indexOf('\n')) !== -1) {
      const line = rookStdoutBuffer.slice(0, nl).trim();
      rookStdoutBuffer = rookStdoutBuffer.slice(nl + 1);
      if (rookLineWaiters.length) rookLineWaiters.shift().resolve(line);
      else rookQueuedLines.push(line);
    }
  });
  const handleClose = () => {
    if (rookProc === proc) rookProc = null;
    const waiters = rookLineWaiters;
    rookLineWaiters = [];
    for (const w of waiters) w.reject(new Error('Proses Rook-NNUE berhenti.'));
  };
  proc.on('exit', handleClose);
  proc.on('error', handleClose);

  writeUci('uci');
  while (true) {
    const line = await readNextLine(8000);
    if (line.startsWith('id name ')) rookName = line.slice(8).trim();
    if (line === 'uciok') break;
  }
  writeUci('setoption name Hash value 32');
  writeUci('isready');
  while ((await readNextLine(8000)) !== 'readyok') {}
  resetIdleTimer();
}

export function queryRookBestMove({ moves = [], fen = START_FEN, movetimeMs = 500, elo = 1800, limitStrength = true } = {}) {
  const task = async () => {
    await ensureRookStarted();
    const lim = Boolean(limitStrength);
    const eloClamped = Math.max(1000, Math.min(2800, parseInt(elo, 10) || 1800));
    const mt = Math.max(100, Math.min(5000, parseInt(movetimeMs, 10) || 500));
    if (lastLimitStrength !== lim) {
      writeUci(`setoption name UCI_LimitStrength value ${lim ? 'true' : 'false'}`);
      lastLimitStrength = lim;
    }
    if (lastElo !== eloClamped) {
      writeUci(`setoption name UCI_Elo value ${eloClamped}`);
      lastElo = eloClamped;
    }
    writeUci('isready');
    while ((await readNextLine(8000)) !== 'readyok') {}

    const safeMoves = (moves || []).filter((m) => MOVE_UCI_RE.test(m));
    writeUci(safeMoves.length ? `position startpos moves ${safeMoves.join(' ')}` : `position fen ${fen}`);

    const t0 = Date.now();
    writeUci(`go movetime ${mt}`);
    let depth = 0;
    let scoreCp = null;
    let scoreMate = null;
    let bestmove = null;
    while (true) {
      const line = await readNextLine(mt + 8000);
      if (line.startsWith('info ')) {
        const md = line.match(/\bdepth (\d+)/);
        const mcp = line.match(/\bscore cp (-?\d+)/);
        const mm = line.match(/\bscore mate (-?\d+)/);
        if (md) depth = Number(md[1]);
        if (mcp) { scoreCp = Number(mcp[1]); scoreMate = null; }
        if (mm) { scoreMate = Number(mm[1]); scoreCp = null; }
      } else if (line.startsWith('bestmove ')) {
        const tok = line.split(/\s+/)[1];
        bestmove = tok && tok !== '0000' && tok !== '(none)' ? tok.toLowerCase() : null;
        break;
      }
    }
    resetIdleTimer();
    return { engine: rookName, bestmove, depth, scoreCp, scoreMate, timeMs: Date.now() - t0 };
  };
  const run = rookQueue.then(task, task);
  rookQueue = run.catch(() => {});
  return run;
}

function safeJsonForInlineScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTextBoard(fen) {
  const { board, turn } = parseFen(fen);
  const lines = [];
  for (let r = 0; r < 8; r++) {
    lines.push(`${8 - r} ${board[r].map((p) => (p ? PIECE_GLYPHS[p] : '.')).join(' ')}`);
  }
  lines.push('  a b c d e f g h');
  lines.push(`Giliran: ${turn === 'w' ? 'Putih' : 'Hitam'}`);
  return lines.join('\n');
}

/**
 * Membangun HTML Bubble papan catur interaktif otomatis (Chess.com/Lichess-grade SVG + AI JS offline).
 * Catatan CSP WhatsApp Android: `script-src 'unsafe-inline'` tidak menyertakan `'wasm-unsafe-eval'`,
 * jadi engine catur dijalankan langsung sebagai pure JS (Alpha-Beta + Quiescence + PST + MVV-LVA)
 * agar 100% otomatis tanpa copy-paste dan nol error CSP.
 */
export function buildChessBoardHtml(game, { statusNote = '', height = 434, hideCopyBar = false } = {}) {
  const autoMode = game.engineMode !== 'rook';
  const payload = safeJsonForInlineScript({
    fen: game.fen || START_FEN,
    mode: game.mode || 'ai',
    autoMode,
    hideCopyBar: Boolean(hideCopyBar),
    playerColor: game.playerColor || 'w',
    playerName: game.playerName || 'Kamu',
    engineName: game.engineName || (autoMode ? 'In-Bubble JS AI' : 'Rook-NNUE 3.0'),
    elo: game.elo || 1800,
    limitStrength: game.limitStrength !== false,
    movetimeMs: Math.max(100, Math.min(3000, game.movetimeMs || 500)),
    lastMove: game.moves?.length ? game.moves[game.moves.length - 1] : '',
    evalCpWhite: typeof game.evalCpWhite === 'number' ? game.evalCpWhite : 0,
    evalMateWhite: typeof game.evalMateWhite === 'number' ? game.evalMateWhite : null,
    statusNote: statusNote || '',
    prefix: config.prefix || '.'
  });

  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{
  width:100%;
  height:${height}px;
  overflow:hidden;
  background:#10161c;
  color:#f2f5ef;
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  font-size:12px;
}
.card{
  width:100%;
  height:${height}px;
  padding:8px 6px;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  background:#10161c;
}
.player{
  width:304px;
  display:flex;
  justify-content:space-between;
  align-items:center;
  font-size:11px;
  font-weight:700;
  color:#f2f5ef;
  padding:2px 2px;
  flex-shrink:0;
}
.player small{font-weight:600;color:#a4b3b5;font-size:10px}
.board-row{
  width:304px;
  display:flex;
  align-items:center;
  gap:6px;
  margin:3px 0;
  flex-shrink:0;
}
.eval{
  width:10px;
  height:288px;
  border-radius:4px;
  background:#0a1015;
  border:1px solid #2d3c43;
  position:relative;
  overflow:hidden;
  flex:0 0 10px;
}
.eval-fill{
  position:absolute;
  bottom:0;
  left:0;
  width:100%;
  height:50%;
  background:#e9ece2;
  transition:height .18s ease;
}
.board-wrap{
  width:288px;
  height:288px;
  box-sizing:content-box;
  border:1px solid #2d3c43;
  border-radius:5px;
  overflow:hidden;
  flex:0 0 288px;
  background:#6d9278;
}
.board{
  width:288px;
  height:288px;
  display:flex;
  flex-direction:column;
}
.rk{
  display:flex;
  flex-wrap:nowrap;
  width:288px;
  height:36px;
  flex:0 0 36px;
}
.sq{
  width:36px;
  height:36px;
  flex:0 0 36px;
  border:0;
  padding:0;
  margin:0;
  position:relative;
  display:flex;
  align-items:center;
  justify-content:center;
  background:#dce3c5;
  cursor:pointer;
  -webkit-tap-highlight-color:transparent;
}
.sq.dk{background:#6d9278}
.sq.last{background:#cdd26a}
.sq.dk.last{background:#aaa23a}
.sq.sel{background:#b3df82}
.sq.chk{background:#e05656}
.sq svg{width:32px;height:32px;display:block;pointer-events:none;z-index:1}
.sq.dot:after{
  content:"";
  position:absolute;
  width:11px;
  height:11px;
  border-radius:50%;
  background:rgba(20,58,38,.42);
  z-index:2;
  pointer-events:none;
}
.sq.cap:after{
  content:"";
  position:absolute;
  width:32px;
  height:32px;
  border-radius:50%;
  border:3.5px solid rgba(20,58,38,.46);
  background:transparent;
  z-index:2;
  pointer-events:none;
}
.cd{
  position:absolute;
  font-size:8px;
  font-weight:700;
  line-height:1;
  color:#3c5b46;
  pointer-events:none;
  z-index:0;
}
.sq.dk .cd{color:#dce3c5}
.cd.r{left:2px;top:2px}
.cd.f{right:2px;bottom:1px}
.status{
  width:304px;
  padding:5px 8px;
  margin-top:4px;
  background:#223029;
  border:1px solid #2d3c43;
  border-radius:6px;
  font-size:11px;
  color:#e0efd3;
  text-align:center;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  flex-shrink:0;
}
.promo{
  width:304px;
  display:none;
  align-items:center;
  justify-content:center;
  gap:6px;
  margin-top:4px;
  flex-shrink:0;
}
.promo.show{display:flex}
.controls{
  width:304px;
  display:flex;
  align-items:center;
  gap:5px;
  margin-top:5px;
  flex-shrink:0;
}
.btn{
  flex:1;
  height:30px;
  background:#243039;
  border:1px solid #2d3c43;
  color:#f2f5ef;
  border-radius:6px;
  font-size:11px;
  font-weight:700;
  cursor:pointer;
}
.btn.accent{background:#b3df82;color:#1b2b1a;border-color:#b3df82}
.btn:disabled{opacity:.45}
.cmd-bar{
  width:304px;
  display:none;
  align-items:center;
  gap:5px;
  margin-top:5px;
  flex-shrink:0;
}
.cmd-bar.show{display:flex}
.cmd-txt{
  flex:1;
  min-width:0;
  background:#192229;
  border:1px solid #2d3c43;
  border-radius:6px;
  padding:5px 7px;
  font-family:ui-monospace,Menlo,monospace;
  font-size:10px;
  color:#b3df82;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.meta{
  width:304px;
  display:flex;
  justify-content:space-between;
  font-size:9px;
  color:#a4b3b5;
  margin-top:4px;
  flex-shrink:0;
}
</style>
</head>
<body>
<div class="card">
  <div class="player"><span id="topName"></span><small id="topMeta"></small></div>
  <div class="board-row">
    <div class="eval"><div class="eval-fill" id="evalFill"></div></div>
    <div class="board-wrap"><div class="board" id="board"></div></div>
  </div>
  <div class="player"><span id="botName"></span><small id="botMeta"></small></div>
  <div class="status" id="status"></div>
  <div class="promo" id="promo">
    <button type="button" class="btn" data-p="q">Ratu</button>
    <button type="button" class="btn" data-p="r">Benteng</button>
    <button type="button" class="btn" data-p="b">Gajah</button>
    <button type="button" class="btn" data-p="n">Kuda</button>
  </div>
  <div class="cmd-bar" id="cmdBar">
    <div class="cmd-txt" id="cmdTxt"></div>
    <button type="button" class="btn accent" style="flex:0 0 58px" id="btnCopy">Salin</button>
  </div>
  <div class="controls">
    <button type="button" class="btn" id="btnUndo">Undo</button>
    <button type="button" class="btn" id="btnFlip">Putar</button>
    <button type="button" class="btn" id="btnNew">Ulang</button>
  </div>
  <div class="meta"><span id="moveInfo">Langkah #1</span><span id="lastInfo">Terakhir: -</span></div>
</div>
<script>
(function(){
  var CFG = ${payload};
  var FILES = 'abcdefgh';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  // Crisp vector chess silhouettes (Lichess-inspired, 0 external requests)
  function svgPiece(p){
    var isW = p === p.toUpperCase();
    var k = p.toLowerCase();
    var fill = isW ? '#fffdf5' : '#23282d';
    var stroke = isW ? '#1e2428' : '#0f1215';
    var hi = isW ? '#d7ddd3' : '#6c7782';
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 45 45');
    function add(tag, attrs){
      var el = document.createElementNS(SVG_NS, tag);
      for (var key in attrs) el.setAttribute(key, attrs[key]);
      svg.appendChild(el);
    }
    var base = { fill: fill, stroke: stroke, 'stroke-width': '1.6', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
    if (k === 'p') {
      add('path', { d: 'M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47 1.47-1.19 2.41-3 2.41-5.03 0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z', fill: fill, stroke: stroke, 'stroke-width': '1.6' });
    } else if (k === 'r') {
      add('path', Object.assign({ d: 'M9 39h27v-3H9v3zm3-3v-4h21v4H12zm-1-22V9h4v2h5V9h5v2h5V9h4v5l-3 3v11l3 3v1H11v-1l3-3V17l-3-3z' }, base));
      add('path', { d: 'M14 29h17M14 17h17M11 14h23', fill: 'none', stroke: hi, 'stroke-width': '1.1' });
    } else if (k === 'n') {
      add('path', Object.assign({ d: 'M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21' }, base));
      add('path', Object.assign({ d: 'M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.99-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.99 2.5-3c1 0 1 3 1 3' }, base));
      add('circle', { cx: '15', cy: '15.5', r: '1.2', fill: isW ? stroke : '#eef2f5' });
    } else if (k === 'b') {
      add('path', Object.assign({ d: 'M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.35.49-2.32.47-3-.5 1.35-1.94 3-2 3-2zm6-4c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z' }, base));
      add('circle', Object.assign({ cx: '22.5', cy: '8', r: '2.5' }, base));
      add('path', { d: 'M17.5 26h10M15 30h15m-7.5-14.5v5M20 18h5', fill: 'none', stroke: hi, 'stroke-width': '1.3' });
    } else if (k === 'q') {
      add('circle', Object.assign({ cx: '6', cy: '12', r: '2' }, base));
      add('circle', Object.assign({ cx: '14', cy: '9', r: '2' }, base));
      add('circle', Object.assign({ cx: '22.5', cy: '8', r: '2' }, base));
      add('circle', Object.assign({ cx: '31', cy: '9', r: '2' }, base));
      add('circle', Object.assign({ cx: '39', cy: '12', r: '2' }, base));
      add('path', Object.assign({ d: 'M9 26c8.5-1.5 21-1.5 27 0l2-12-7 11V11l-5.5 13.5-3-15-3 15-5.5-14V25L7 14l2 12zm0 0c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z' }, base));
      add('path', { d: 'M11.5 30c3.5-1 18.5-1 22 0M12 33.5c6-1 15-1 21 0', fill: 'none', stroke: hi, 'stroke-width': '1.1' });
    } else if (k === 'k') {
      add('path', { d: 'M22.5 11.63V6M20 8h5', fill: 'none', stroke: stroke, 'stroke-width': '1.8', 'stroke-linecap': 'round' });
      add('path', Object.assign({ d: 'M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5' }, base));
      add('path', Object.assign({ d: 'M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10V37z' }, base));
      add('path', { d: 'M11.5 30c5.5-3 15.5-3 21 0M11.5 33.5c5.5-3 15.5-3 21 0M11.5 37c5.5-3 15.5-3 21 0', fill: 'none', stroke: hi, 'stroke-width': '1.1' });
    }
    return svg;
  }

  // Piece values & PeSTO-inspired PST (perspective White, rank 0=8..rank 7=1)
  var VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
  var PST = {
    p: [
      0,0,0,0,0,0,0,0,
      50,50,50,50,50,50,50,50,
      10,10,20,30,30,20,10,10,
      5,5,10,27,27,10,5,5,
      0,0,0,24,24,0,0,0,
      5,-5,-10,0,0,-10,-5,5,
      5,10,10,-22,-22,10,10,5,
      0,0,0,0,0,0,0,0
    ],
    n: [
      -50,-40,-30,-30,-30,-30,-40,-50,
      -40,-20,0,5,5,0,-20,-40,
      -30,5,10,15,15,10,5,-30,
      -30,0,15,20,20,15,0,-30,
      -30,5,15,20,20,15,5,-30,
      -30,0,10,15,15,10,0,-30,
      -40,-20,0,0,0,0,-20,-40,
      -50,-40,-30,-30,-30,-30,-40,-50
    ],
    b: [
      -20,-10,-10,-10,-10,-10,-10,-20,
      -10,5,0,0,0,0,5,-10,
      -10,10,10,10,10,10,10,-10,
      -10,0,10,10,10,10,0,-10,
      -10,5,5,10,10,5,5,-10,
      -10,0,5,10,10,5,0,-10,
      -10,0,0,0,0,0,0,-10,
      -20,-10,-10,-10,-10,-10,-10,-20
    ],
    r: [
      0,0,0,5,5,0,0,0,
      5,10,10,10,10,10,10,5,
      -5,0,0,0,0,0,0,-5,
      -5,0,0,0,0,0,0,-5,
      -5,0,0,0,0,0,0,-5,
      -5,0,0,0,0,0,0,-5,
      -5,0,0,0,0,0,0,-5,
      0,0,0,8,8,0,0,0
    ],
    q: [
      -20,-10,-10,-5,-5,-10,-10,-20,
      -10,0,0,0,0,0,0,-10,
      -10,0,5,5,5,5,0,-10,
      -5,0,5,5,5,5,0,-5,
      0,0,5,5,5,5,0,-5,
      -10,5,5,5,5,5,0,-10,
      -10,0,5,0,0,0,0,-10,
      -20,-10,-10,-5,-5,-10,-10,-20
    ],
    k: [
      -30,-40,-40,-50,-50,-40,-40,-30,
      -30,-40,-40,-50,-50,-40,-40,-30,
      -30,-40,-40,-50,-50,-40,-40,-30,
      -30,-40,-40,-50,-50,-40,-40,-30,
      -20,-30,-30,-40,-40,-30,-30,-20,
      -10,-20,-20,-20,-20,-20,-20,-10,
      20,20,0,0,0,0,20,20,
      20,30,10,0,0,10,30,20
    ]
  };

  function parseFen(fen){
    var p = fen.split(' ');
    var rows = p[0].split('/');
    var b = [];
    for (var r = 0; r < 8; r++) {
      var line = [];
      for (var i = 0; i < rows[r].length; i++) {
        var ch = rows[r][i];
        if (ch >= '1' && ch <= '8') { for (var k = 0; k < Number(ch); k++) line.push(''); }
        else line.push(ch);
      }
      b.push(line);
    }
    return { b: b, turn: p[1] === 'b' ? 'b' : 'w', cast: p[2] || '-', ep: p[3] && p[3] !== '-' ? p[3] : null, half: parseInt(p[4] || '0', 10) || 0, full: parseInt(p[5] || '1', 10) || 1 };
  }
  function cloneSt(s){ return { b: s.b.map(function(r){ return r.slice(); }), turn: s.turn, cast: s.cast, ep: s.ep, half: s.half, full: s.full }; }
  function rcToSq(r, c){ return FILES[c] + (8 - r); }
  function inB(r, c){ return r >= 0 && r < 8 && c >= 0 && c < 8; }
  function colOf(p){ return p ? (p === p.toUpperCase() ? 'w' : 'b') : null; }
  function findK(b, col){ var t = col === 'w' ? 'K' : 'k'; for (var r = 0; r < 8; r++) for (var c = 0; c < 8; c++) if (b[r][c] === t) return [r, c]; return null; }

  function attacked(b, tr, tc, by){
    var pd = by === 'w' ? 1 : -1, pc = by === 'w' ? 'P' : 'p';
    if (inB(tr + pd, tc - 1) && b[tr + pd][tc - 1] === pc) return true;
    if (inB(tr + pd, tc + 1) && b[tr + pd][tc + 1] === pc) return true;
    var nc = by === 'w' ? 'N' : 'n', nd = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
    for (var i = 0; i < 8; i++) { var r = tr + nd[i][0], c = tc + nd[i][1]; if (inB(r, c) && b[r][c] === nc) return true; }
    var kc = by === 'w' ? 'K' : 'k';
    for (var dr = -1; dr <= 1; dr++) for (var dc = -1; dc <= 1; dc++) { if (!dr && !dc) continue; var kr = tr + dr, kcc = tc + dc; if (inB(kr, kcc) && b[kr][kcc] === kc) return true; }
    var bc = by === 'w' ? 'B' : 'b', qc = by === 'w' ? 'Q' : 'q', rc = by === 'w' ? 'R' : 'r';
    var dd = [[-1,-1],[-1,1],[1,-1],[1,1]];
    for (var j = 0; j < 4; j++) { var r2 = tr + dd[j][0], c2 = tc + dd[j][1]; while (inB(r2, c2)) { var x = b[r2][c2]; if (x) { if (x === bc || x === qc) return true; break; } r2 += dd[j][0]; c2 += dd[j][1]; } }
    var oo = [[-1,0],[1,0],[0,-1],[0,1]];
    for (var j2 = 0; j2 < 4; j2++) { var r3 = tr + oo[j2][0], c3 = tc + oo[j2][1]; while (inB(r3, c3)) { var y = b[r3][c3]; if (y) { if (y === rc || y === qc) return true; break; } r3 += oo[j2][0]; c3 += oo[j2][1]; } }
    return false;
  }
  function inCheck(s, col){ var k = findK(s.b, col); return k ? attacked(s.b, k[0], k[1], col === 'w' ? 'b' : 'w') : false; }

  function applyRaw(s, m){
    var n = cloneSt(s), p = n.b[m.r1][m.c1], cap = n.b[m.r2][m.c2];
    n.b[m.r1][m.c1] = '';
    if (m.ep) n.b[m.r1][m.c2] = '';
    n.b[m.r2][m.c2] = m.pr ? (n.turn === 'w' ? m.pr.toUpperCase() : m.pr) : p;
    if (m.ca === 'K') { n.b[7][5] = 'R'; n.b[7][7] = ''; }
    else if (m.ca === 'Q') { n.b[7][3] = 'R'; n.b[7][0] = ''; }
    else if (m.ca === 'k') { n.b[0][5] = 'r'; n.b[0][7] = ''; }
    else if (m.ca === 'q') { n.b[0][3] = 'r'; n.b[0][0] = ''; }
    var ca = n.cast === '-' ? '' : n.cast;
    if (p === 'K') ca = ca.replace(/[KQ]/g, '');
    if (p === 'k') ca = ca.replace(/[kq]/g, '');
    if (m.from === 'h1' || m.to === 'h1') ca = ca.replace('K', '');
    if (m.from === 'a1' || m.to === 'a1') ca = ca.replace('Q', '');
    if (m.from === 'h8' || m.to === 'h8') ca = ca.replace('k', '');
    if (m.from === 'a8' || m.to === 'a8') ca = ca.replace('q', '');
    n.cast = ca || '-';
    n.ep = m.dp ? rcToSq((m.r1 + m.r2) / 2, m.c1) : null;
    n.half = (p.toLowerCase() === 'p' || cap || m.ep) ? 0 : n.half + 1;
    if (n.turn === 'b') n.full++;
    n.turn = n.turn === 'w' ? 'b' : 'w';
    return n;
  }

  function genLegal(s, capturesOnly){
    var out = [], b = s.b, t = s.turn, en = t === 'w' ? 'b' : 'w';
    function add(r1, c1, r2, c2, pr, cap, ep, ca, dp){
      var m = { r1: r1, c1: c1, r2: r2, c2: c2, from: rcToSq(r1, c1), to: rcToSq(r2, c2), pr: pr || '', cap: !!cap, ep: !!ep, ca: ca || '', dp: !!dp, uci: rcToSq(r1, c1) + rcToSq(r2, c2) + (pr || '') };
      var nx = applyRaw(s, m);
      if (!inCheck(nx, t)) out.push(m);
    }
    for (var r = 0; r < 8; r++) for (var c = 0; c < 8; c++) {
      var p = b[r][c]; if (!p || colOf(p) !== t) continue;
      var l = p.toLowerCase();
      if (l === 'p') {
        var dir = t === 'w' ? -1 : 1, sr = t === 'w' ? 6 : 1, prr = t === 'w' ? 0 : 7, nr = r + dir;
        if (inB(nr, c) && !b[nr][c]) {
          if (nr === prr) { ['q','r','b','n'].forEach(function(q){ add(r,c,nr,c,q,false); }); }
          else if (!capturesOnly) { add(r,c,nr,c,'',false); if (r === sr && !b[r + dir*2][c]) add(r,c,r+dir*2,c,'',false,false,'',true); }
        }
        [-1,1].forEach(function(dc){
          var nc = c + dc; if (!inB(nr, nc)) return;
          var tg = b[nr][nc];
          if (tg && colOf(tg) === en) { if (nr === prr) ['q','r','b','n'].forEach(function(q){ add(r,c,nr,nc,q,true); }); else add(r,c,nr,nc,'',true); }
          else if (s.ep && rcToSq(nr, nc) === s.ep) add(r,c,nr,nc,'',true,true);
        });
      } else if (l === 'n') {
        [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]].forEach(function(d){
          var nr = r + d[0], nc = c + d[1]; if (!inB(nr, nc)) return;
          var tg = b[nr][nc]; if (!tg && capturesOnly) return;
          if (!tg || colOf(tg) === en) add(r,c,nr,nc,'',!!tg);
        });
      } else if (l === 'b' || l === 'r' || l === 'q') {
        var dirs = [];
        if (l === 'b' || l === 'q') dirs.push([-1,-1],[-1,1],[1,-1],[1,1]);
        if (l === 'r' || l === 'q') dirs.push([-1,0],[1,0],[0,-1],[0,1]);
        dirs.forEach(function(d){
          var nr = r + d[0], nc = c + d[1];
          while (inB(nr, nc)) {
            var tg = b[nr][nc];
            if (!tg) { if (!capturesOnly) add(r,c,nr,nc,'',false); }
            else { if (colOf(tg) === en) add(r,c,nr,nc,'',true); break; }
            nr += d[0]; nc += d[1];
          }
        });
      } else if (l === 'k') {
        for (var dr = -1; dr <= 1; dr++) for (var dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          var nr = r + dr, nc = c + dc; if (!inB(nr, nc)) continue;
          var tg = b[nr][nc]; if (!tg && capturesOnly) continue;
          if (!tg || colOf(tg) === en) add(r,c,nr,nc,'',!!tg);
        }
        if (!capturesOnly) {
          if (t === 'w' && r === 7 && c === 4 && !attacked(b,7,4,'b')) {
            if (s.cast.indexOf('K') !== -1 && !b[7][5] && !b[7][6] && b[7][7] === 'R' && !attacked(b,7,5,'b') && !attacked(b,7,6,'b')) add(7,4,7,6,'',false,false,'K');
            if (s.cast.indexOf('Q') !== -1 && !b[7][3] && !b[7][2] && !b[7][1] && b[7][0] === 'R' && !attacked(b,7,3,'b') && !attacked(b,7,2,'b')) add(7,4,7,2,'',false,false,'Q');
          } else if (t === 'b' && r === 0 && c === 4 && !attacked(b,0,4,'w')) {
            if (s.cast.indexOf('k') !== -1 && !b[0][5] && !b[0][6] && b[0][7] === 'r' && !attacked(b,0,5,'w') && !attacked(b,0,6,'w')) add(0,4,0,6,'',false,false,'k');
            if (s.cast.indexOf('q') !== -1 && !b[0][3] && !b[0][2] && !b[0][1] && b[0][0] === 'r' && !attacked(b,0,3,'w') && !attacked(b,0,2,'w')) add(0,4,0,2,'',false,false,'q');
          }
        }
      }
    }
    return out;
  }

  function evaluate(s){
    var score = 0;
    for (var r = 0; r < 8; r++) for (var c = 0; c < 8; c++) {
      var p = s.b[r][c]; if (!p) continue;
      var l = p.toLowerCase(), isW = p === p.toUpperCase();
      var idx = isW ? (r * 8 + c) : ((7 - r) * 8 + c);
      var v = VAL[l] + (PST[l] ? PST[l][idx] : 0);
      score += isW ? v : -v;
    }
    return s.turn === 'w' ? score : -score;
  }

  function orderMoves(s, moves, bestUci){
    return moves.sort(function(a, b){
      if (a.uci === bestUci) return -1;
      if (b.uci === bestUci) return 1;
      var sa = (a.cap ? 1000 + (VAL[(s.b[a.r2][a.c2] || 'p').toLowerCase()] || 100) * 10 - VAL[(s.b[a.r1][a.c1] || 'p').toLowerCase()] : 0) + (a.pr ? 900 : 0);
      var sb = (b.cap ? 1000 + (VAL[(s.b[b.r2][b.c2] || 'p').toLowerCase()] || 100) * 10 - VAL[(s.b[b.r1][b.c1] || 'p').toLowerCase()] : 0) + (b.pr ? 900 : 0);
      return sb - sa;
    });
  }

  var searchDeadline = 0;
  var searchAborted = false;
  var nodesSearched = 0;

  function qsearch(s, alpha, beta, qply){
    if ((++nodesSearched & 255) === 0 && Date.now() >= searchDeadline) { searchAborted = true; return 0; }
    var stand = evaluate(s);
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
    if (qply <= 0) return alpha;
    var caps = orderMoves(s, genLegal(s, true), '');
    for (var i = 0; i < caps.length; i++) {
      var sc = -qsearch(applyRaw(s, caps[i]), -beta, -alpha, qply - 1);
      if (searchAborted) return 0;
      if (sc >= beta) return beta;
      if (sc > alpha) alpha = sc;
    }
    return alpha;
  }

  function negamax(s, depth, alpha, beta, ply){
    if ((++nodesSearched & 255) === 0 && Date.now() >= searchDeadline) { searchAborted = true; return 0; }
    var moves = genLegal(s, false);
    if (!moves.length) return inCheck(s, s.turn) ? (-29000 + ply) : 0;
    if (s.half >= 100) return 0;
    if (depth <= 0) return qsearch(s, alpha, beta, 3);
    orderMoves(s, moves, '');
    for (var i = 0; i < moves.length; i++) {
      var sc = -negamax(applyRaw(s, moves[i]), depth - 1, -beta, -alpha, ply + 1);
      if (searchAborted) return 0;
      if (sc >= beta) return beta;
      if (sc > alpha) alpha = sc;
    }
    return alpha;
  }

  function searchBest(s, movetimeMs, elo, limitStr){
    var t0 = Date.now();
    var legal = genLegal(s, false);
    if (!legal.length) return null;
    if (legal.length === 1) return { move: legal[0], score: 0, depth: 1, ms: 0 };

    // Elo scaling: lower Elo caps depth & adds mild randomness across top moves
    var maxDepth = 4;
    if (!limitStr || elo >= 2200) maxDepth = 4;
    else if (elo >= 1700) maxDepth = 3;
    else if (elo >= 1300) maxDepth = 2;
    else maxDepth = 1;

    searchDeadline = t0 + Math.max(80, Math.min(2500, movetimeMs || 450));
    searchAborted = false;
    nodesSearched = 0;
    var bestMove = legal[0], bestScore = -30000, reachedDepth = 0;

    for (var d = 1; d <= maxDepth; d++) {
      var ordered = orderMoves(s, legal.slice(), bestMove.uci);
      var scored = [];
      var curBest = null, curBestScore = -30000;
      for (var i = 0; i < ordered.length; i++) {
        var m = ordered[i];
        var sc = -negamax(applyRaw(s, m), d - 1, -30000, 30000, 1);
        if (searchAborted) break;
        scored.push({ m: m, sc: sc });
        if (sc > curBestScore) { curBestScore = sc; curBest = m; }
      }
      if (searchAborted) break;
      reachedDepth = d;
      if (curBest) {
        bestMove = curBest;
        bestScore = curBestScore;
        if (limitStr && elo < 1600 && d === maxDepth && scored.length >= 2) {
          scored.sort(function(a, b){ return b.sc - a.sc; });
          var spread = elo < 1250 ? 220 : 90;
          var pool = scored.filter(function(x){ return x.sc >= scored[0].sc - spread; });
          if (pool.length > 1) {
            var pick = pool[Math.floor(Math.random() * Math.min(pool.length, 4))];
            bestMove = pick.m; bestScore = pick.sc;
          }
        }
      }
    }
    var whiteScore = s.turn === 'w' ? bestScore : -bestScore;
    return { move: bestMove, whiteCp: whiteScore, depth: reachedDepth, ms: Date.now() - t0 };
  }

  // UI state
  var state = parseFen(CFG.fen);
  var snapshots = [];
  var flipped = CFG.mode === 'ai' && CFG.playerColor === 'b';
  var selected = '';
  var lastFrom = CFG.lastMove ? CFG.lastMove.slice(0, 2) : '';
  var lastTo = CFG.lastMove ? CFG.lastMove.slice(2, 4) : '';
  var pending = null;
  var thinking = false;
  var evalCpW = CFG.evalCpWhite || 0;
  var moveCount = 0;
  var cmdStr = '';

  var boardEl = document.getElementById('board');
  var statusEl = document.getElementById('status');
  var evalFillEl = document.getElementById('evalFill');
  var topNameEl = document.getElementById('topName');
  var topMetaEl = document.getElementById('topMeta');
  var botNameEl = document.getElementById('botName');
  var botMetaEl = document.getElementById('botMeta');
  var promoEl = document.getElementById('promo');
  var cmdBar = document.getElementById('cmdBar');
  var cmdTxt = document.getElementById('cmdTxt');
  var btnCopy = document.getElementById('btnCopy');
  var btnUndo = document.getElementById('btnUndo');
  var btnFlip = document.getElementById('btnFlip');
  var btnNew = document.getElementById('btnNew');
  var moveInfo = document.getElementById('moveInfo');
  var lastInfo = document.getElementById('lastInfo');

  function formatEval(cp){
    if (Math.abs(cp) > 20000) return (cp > 0 ? '+M' : '-M');
    var v = (cp / 100).toFixed(2);
    return cp >= 0 ? ('+' + v) : v;
  }

  function updateHeaders(){
    var aiLabel = CFG.mode === 'ai' ? (CFG.engineName + ' · ' + (CFG.limitStrength ? (CFG.elo + ' Elo') : 'Full')) : 'Hitam';
    if (flipped) {
      topNameEl.textContent = CFG.mode === 'ai' ? CFG.playerName : 'Putih';
      topMetaEl.textContent = 'Putih · ' + formatEval(evalCpW);
      botNameEl.textContent = aiLabel;
      botMetaEl.textContent = CFG.mode === 'ai' ? (CFG.movetimeMs + 'ms') : 'Hitam';
    } else {
      topNameEl.textContent = aiLabel;
      topMetaEl.textContent = (CFG.mode === 'ai' ? (CFG.movetimeMs + 'ms · ') : 'Hitam · ') + formatEval(evalCpW);
      botNameEl.textContent = CFG.mode === 'ai' ? CFG.playerName : 'Putih';
      botMetaEl.textContent = 'Putih';
    }
    var clamped = Math.max(-900, Math.min(900, evalCpW));
    evalFillEl.style.height = Math.round(50 + (clamped / 900) * 44) + '%';
    moveInfo.textContent = 'Langkah #' + (Math.floor(moveCount / 2) + 1);
    lastInfo.textContent = 'Terakhir: ' + (lastFrom && lastTo ? (lastFrom + lastTo) : '-');
    btnUndo.disabled = !snapshots.length || thinking;
    btnUndo.style.display = CFG.hideCopyBar ? 'none' : 'block';
    btnNew.style.display = CFG.autoMode ? 'block' : 'none';
  }

  function gameOverText(){
    var legal = genLegal(state, false);
    if (!legal.length) {
      if (inCheck(state, state.turn)) return 'Skakmat! ' + (state.turn === 'w' ? 'Hitam' : 'Putih') + ' menang!';
      return 'Remis (Stalemate)!';
    }
    if (state.half >= 100) return 'Remis (50 langkah)!';
    return '';
  }

  function render(){
    updateHeaders();
    var legal = genLegal(state, false);
    var chkSq = '';
    if (inCheck(state, state.turn)) {
      var k = findK(state.b, state.turn);
      if (k) chkSq = rcToSq(k[0], k[1]);
    }
    var targets = {};
    if (selected) {
      for (var i = 0; i < legal.length; i++) {
        if (legal[i].from === selected) targets[legal[i].to] = legal[i].cap ? 'cap' : 'dot';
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
        if (sq === lastFrom || sq === lastTo) cls += ' last';
        if (sq === selected) cls += ' sel';
        if (sq === chkSq) cls += ' chk';
        if (targets[sq]) cls += ' ' + targets[sq];
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = cls;
        if (vc === 0) {
          var cr = document.createElement('span');
          cr.className = 'cd r';
          cr.textContent = String(8 - r);
          btn.appendChild(cr);
        }
        if (vr === 7) {
          var cf = document.createElement('span');
          cf.className = 'cd f';
          cf.textContent = FILES[c];
          btn.appendChild(cf);
        }
        var p = state.b[r][c];
        if (p) btn.appendChild(svgPiece(p));
        (function(s){
          btn.addEventListener('click', function(){ onTap(s); });
        })(sq);
        row.appendChild(btn);
      }
      boardEl.appendChild(row);
    }
  }

  function showRookCmd(uci){
    if (CFG.hideCopyBar) return;
    cmdStr = CFG.prefix + 'catur ' + uci;
    cmdTxt.textContent = cmdStr;
    btnCopy.textContent = 'Salin';
    cmdBar.className = 'cmd-bar show';
  }

  function maybeAiMove(){
    if (!CFG.autoMode || CFG.mode !== 'ai') return;
    if (state.turn === CFG.playerColor) return;
    var over = gameOverText();
    if (over) { statusEl.textContent = over; return; }
    thinking = true;
    statusEl.textContent = CFG.engineName + ' berpikir...';
    updateHeaders();
    setTimeout(function(){
      var res = searchBest(state, CFG.movetimeMs, CFG.elo, CFG.limitStrength);
      thinking = false;
      if (res && res.move) {
        state = applyRaw(state, res.move);
        lastFrom = res.move.from;
        lastTo = res.move.to;
        moveCount++;
        evalCpW = res.whiteCp;
        var ov = gameOverText();
        statusEl.textContent = ov || (res.move.uci + ' (d' + res.depth + ', ' + res.ms + 'ms)' + (inCheck(state, state.turn) ? ' · SKAK!' : ''));
      }
      render();
    }, 30);
  }

  function commitMove(mv){
    if (!CFG.autoMode) {
      if (CFG.hideCopyBar) {
        statusEl.textContent = 'Buka link Live Arena di bawah untuk main otomatis!';
        selected = '';
        render();
        return;
      }
      lastFrom = mv.from; lastTo = mv.to;
      showRookCmd(mv.uci);
      statusEl.textContent = 'Mode Rook-NNUE: ketuk Salin lalu kirim';
      selected = '';
      render();
      return;
    }
    snapshots.push({ s: cloneSt(state), lf: lastFrom, lt: lastTo, ec: evalCpW, mc: moveCount });
    state = applyRaw(state, mv);
    lastFrom = mv.from; lastTo = mv.to;
    moveCount++;
    selected = '';
    evalCpW = state.turn === 'w' ? evaluate(state) : -evaluate(state);
    var ov = gameOverText();
    if (ov) {
      statusEl.textContent = ov;
      render();
      return;
    }
    if (CFG.mode === 'ai') {
      render();
      maybeAiMove();
    } else {
      statusEl.textContent = 'Giliran ' + (state.turn === 'w' ? 'Putih' : 'Hitam') + (inCheck(state, state.turn) ? ' · SKAK!' : '');
      render();
    }
  }

  function onTap(sq){
    if (thinking) return;
    if (gameOverText()) return;
    if (CFG.autoMode && CFG.mode === 'ai' && state.turn !== CFG.playerColor) return;
    var legal = genLegal(state, false);
    if (selected) {
      var cands = legal.filter(function(m){ return m.from === selected && m.to === sq; });
      if (cands.length) {
        if (cands.some(function(m){ return !!m.pr; })) {
          pending = cands;
          promoEl.className = 'promo show';
          statusEl.textContent = 'Pilih promosi bidak';
          return;
        }
        promoEl.className = 'promo';
        commitMove(cands[0]);
        return;
      }
    }
    var r = 8 - Number(sq[1]), c = FILES.indexOf(sq[0]);
    var p = state.b[r][c];
    if (p && colOf(p) === state.turn && legal.some(function(m){ return m.from === sq; })) {
      promoEl.className = 'promo';
      selected = selected === sq ? '' : sq;
      render();
    } else {
      selected = '';
      render();
    }
  }

  promoEl.addEventListener('click', function(e){
    var pr = e.target && e.target.getAttribute('data-p');
    if (!pr || !pending) return;
    var mv = pending.filter(function(m){ return m.pr === pr; })[0] || pending[0];
    pending = null; promoEl.className = 'promo';
    commitMove(mv);
  });
  btnFlip.addEventListener('click', function(){ flipped = !flipped; render(); });
  btnUndo.addEventListener('click', function(){
    if (thinking || !snapshots.length) return;
    var snap = snapshots.pop();
    state = snap.s; lastFrom = snap.lf; lastTo = snap.lt; evalCpW = snap.ec; moveCount = snap.mc;
    selected = ''; pending = null; promoEl.className = 'promo';
    statusEl.textContent = 'Undo — giliran ' + (state.turn === 'w' ? 'Putih' : 'Hitam');
    render();
  });
  btnNew.addEventListener('click', function(){
    if (thinking) return;
    state = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    snapshots = []; selected = ''; lastFrom = ''; lastTo = ''; pending = null; evalCpW = 0; moveCount = 0;
    promoEl.className = 'promo';
    statusEl.textContent = 'Game baru dimulai';
    render();
    maybeAiMove();
  });
  btnCopy.addEventListener('click', function(){
    if (!cmdStr) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmdStr).then(function(){ btnCopy.textContent = 'OK'; }).catch(function(){ fallbackCopy(); });
    } else fallbackCopy();
  });
  function fallbackCopy(){
    try {
      var ta = document.createElement('textarea');
      ta.value = cmdStr; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
      btnCopy.textContent = 'OK';
    } catch (e) { btnCopy.textContent = 'Copy'; }
  }

  var initialOver = gameOverText();
  statusEl.textContent = initialOver || CFG.statusNote || ('Giliran ' + (state.turn === 'w' ? 'Putih' : 'Hitam') + (inCheck(state, state.turn) ? ' · SKAK!' : ''));
  render();
  if (CFG.autoMode && CFG.mode === 'ai' && state.turn !== CFG.playerColor && !initialOver) {
    maybeAiMove();
  }
})();
</script>
</body>
</html>`;
}

function parseStartArgs(args = []) {
  let playerColor = 'w';
  let elo = config.chess?.defaultElo || 1800;
  let limitStrength = true;
  let eloSet = false;
  let movetimeMs = config.chess?.defaultMovetimeMs || 500;

  for (const raw of args) {
    const tok = String(raw || '').trim().toLowerCase();
    if (!tok) continue;
    if (['hitam', 'black', 'b'].includes(tok)) {
      playerColor = 'b';
    } else if (['putih', 'white', 'w'].includes(tok)) {
      playerColor = 'w';
    } else if (tok === 'full' || tok === 'max') {
      limitStrength = false;
      elo = 2800;
      eloSet = true;
    } else if (/^\d+ms$/i.test(tok)) {
      const ms = parseInt(tok, 10);
      if (ms >= 100 && ms <= 5000) movetimeMs = ms;
    } else if (/^\d+(?:\.\d+)?s$/i.test(tok)) {
      const ms = Math.round(parseFloat(tok) * 1000);
      if (ms >= 100 && ms <= 5000) movetimeMs = ms;
    } else if (/^\d+$/.test(tok)) {
      const num = parseInt(tok, 10);
      if (!eloSet && num >= 1000 && num <= 2800) {
        elo = num;
        limitStrength = true;
        eloSet = true;
      } else if (num >= 100 && num <= 5000) {
        movetimeMs = num;
      }
    }
  }
  return { playerColor, elo, limitStrength, movetimeMs };
}

function pushPositionHistory(game, fen) {
  if (!Array.isArray(game.positions)) game.positions = [];
  game.positions.push(fen.split(' ').slice(0, 4).join(' '));
}

async function sendBoardBubble(sock, senderJid, game, statusNote = '', { hideCopyBar = false } = {}) {
  const html = buildChessBoardHtml(game, { statusNote, height: hideCopyBar ? 412 : 434, hideCopyBar });
  const label = `${statusNote || 'Papan Catur'}\n${formatTextBoard(game.fen)}`;
  await MB.sendHtmlApp(sock, senderJid, html, {
    title: game.mode === 'pvp' ? 'Catur PvP' : (game.engineName || 'Rook-NNUE 3.0'),
    label: label.slice(0, 480),
    height: hideCopyBar ? 412 : 434,
    bypassDownload: false,
    guard: 'warn'
  });
}

async function performRookReply(game) {
  const state = parseFen(game.fen);
  const status = getGameStatus(game.fen, game.positions || []);
  if (status.over) return null;
  const res = await queryRookBestMove({
    moves: game.moves,
    fen: game.fen,
    movetimeMs: game.movetimeMs || 500,
    elo: game.elo || 1800,
    limitStrength: game.limitStrength !== false
  });
  if (!res.bestmove) return null;
  const applied = applyUciMove(game.fen, res.bestmove);
  game.engineName = res.engine || 'Rook-NNUE 3.0';
  game.fen = applied.fen;
  game.moves.push(applied.move.uci);
  pushPositionHistory(game, game.fen);
  const sign = state.turn === 'w' ? 1 : -1;
  if (typeof res.scoreMate === 'number') { game.evalMateWhite = res.scoreMate * sign; game.evalCpWhite = null; }
  else if (typeof res.scoreCp === 'number') { game.evalCpWhite = res.scoreCp * sign; game.evalMateWhite = null; }
  else { game.evalCpWhite = materialEvalCp(applied.state); game.evalMateWhite = null; }
  return { ...res, appliedMove: applied.move.uci };
}

const CHESS_COMMANDS = new Set(['catur', 'chess']);

export async function handleChessCommand({ sock, senderJid, isGroup = false, actorJid = '', mentionedJids = [], m, command, args, pushName }) {
  if (!CHESS_COMMANDS.has(command)) return false;

  const games = loadGames();
  const sub = (args[0] || '').toLowerCase();
  const p = config.prefix || '.';
  const effectiveActor = actorJid || senderJid;

  try {
    if (!sub || sub === 'help' || sub === 'menu') {
      if (!sub && games[senderJid]) {
        await sendBoardBubble(sock, senderJid, games[senderJid]);
        return true;
      }
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `*CATUR INTERAKTIF & LIVE ARENA*\n\n` +
            `*Main Online 2 Pemain (Live WebSocket + WA):*\n` +
            `• *${p}catur pvp @teman [5+0]* — Duel online + jam catur + eval Rook-NNUE\n` +
            `• *${p}catur online [5+0]* — Room terbuka (teman tinggal klik link / *.catur join*)\n` +
            `• *${p}catur key* — Ambil link kursi privat (kirim via DM)\n` +
            `• *${p}catur resign* / *draw* / *accept* / *rank*\n\n` +
            `*Main Full di WhatsApp (1 Bubble, Tanpa Link):*\n` +
            `• *${p}catur start [putih|hitam] [1000-2800|full] [ms]* — Otomatis langsung di bubble (JS AI offline)\n` +
            `• *${p}catur pvp* — Pass-and-play 2 pemain di 1 HP\n\n` +
            `*Main vs Rook-NNUE 3.0 Asli (Native C++):*\n` +
            `• *${p}catur rook [putih|hitam] [elo|full] [ms]* — Turn-by-turn di chat WA\n` +
            `• *${p}catur e2e4* / *hint* / *undo* / *board* / *stop*\n` +
            `• *(Opsional web)* *${p}catur live* / *${p}catur online*`
        },
        m
      );
      return true;
    }

    if (sub === 'embedtest' || sub === 'embeddedtest') {
      const wsUrl = (config.browser?.wsUrl || 'wss://app.daffadev.my.id/ws/browser').replace(/\/ws\/browser.*$/, '/ws/chess');
      const apiUrl = wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/ws\/chess.*$/, '/api/chess/leaderboard');
      const diagHtml = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#10161c;color:#f2f5ef;font:12px/1.45 ui-monospace,Menlo,monospace;padding:10px}
h3{font-size:13px;color:#b3df82;margin-bottom:6px}
pre{background:#090d11;border:1px solid #2d3c43;border-radius:8px;padding:8px;white-space:pre-wrap;word-break:break-all;min-height:140px;color:#e0efd3;user-select:text;-webkit-user-select:text}
button{margin-top:8px;margin-right:6px;padding:7px 11px;border-radius:6px;border:1px solid #2d3c43;background:#b3df82;color:#1b2b1a;font-weight:700;cursor:pointer}
</style></head><body>
<h3>Embedded Screen Diagnostic</h3>
<pre id="out">Menjalankan tes...</pre>
<button id="btnRun">Tes Ulang</button>
<script>
(function(){
  var out = document.getElementById('out');
  var lines = [];
  function log(s){ lines.push(s); out.textContent = lines.join('\\n'); }
  document.addEventListener('securitypolicyviolation', function(e){
    log('CSP: ' + (e.effectiveDirective || e.violatedDirective) + ' blocked ' + (e.blockedURI || '?'));
    if (e.originalPolicy) log('POLICY: ' + e.originalPolicy);
  });
  function run(){
    lines = [];
    log('origin=' + (window.origin || '-') + ' href=' + String(location.href).slice(0, 60));
    log('online=' + navigator.onLine + ' ws=' + (typeof WebSocket) + ' fetch=' + (typeof fetch));
    try {
      fetch(${JSON.stringify(apiUrl)}).then(function(r){
        log('FETCH OK HTTP ' + r.status);
      }).catch(function(e){
        log('FETCH ERR: ' + (e && e.message ? e.message : e));
      });
    } catch (e) { log('FETCH THROW: ' + e.message); }
    try {
      var ws = new WebSocket(${JSON.stringify(wsUrl)});
      ws.onopen = function(){ log('WS OPEN OK!'); ws.send(JSON.stringify({type:'join',roomId:'00000000'})); };
      ws.onmessage = function(ev){ log('WS MSG: ' + String(ev.data).slice(0, 120)); ws.close(); };
      ws.onerror = function(){ log('WS ERROR rs=' + ws.readyState); };
      ws.onclose = function(ev){ log('WS CLOSE code=' + ev.code + ' clean=' + ev.wasClean); };
    } catch (e) { log('WS THROW: ' + e.message); }
  }
  document.getElementById('btnRun').addEventListener('click', run);
  run();
})();
</script></body></html>`;

      const rich = new MB.AIRich(sock);
      rich.setTitle('Embedded Screen Test');
      const section = MB.htmlSection(diagHtml, {
        trustedSources: ['app.daffadev.my.id', 'https://app.daffadev.my.id', 'wss://app.daffadev.my.id'],
        height: 360
      });
      rich._addContent(
        section,
        { messageType: 2, messageText: 'Tap tombol di bawah untuk menguji Embedded Screen CSP & WebSocket.' }
      );
      if (typeof MB.embeddedScreen === 'function' && typeof rich.addEmbeddedScreen === 'function') {
        rich.addEmbeddedScreen(MB.embeddedScreen({
          title: 'Rook-NNUE Embedded Test',
          content: [section]
        }));
      }
      if (typeof MB.footerActionSection === 'function' && MB.FooterActionType?.OPEN_FULL_VIEW && typeof rich.addFooterSection === 'function') {
        rich.addFooterSection(MB.footerActionSection(MB.FooterActionType.OPEN_FULL_VIEW, {
          buttonText: 'Buka Embedded Screen'
        }));
      }
      await rich.send(senderJid, { bypassDownload: false });
      addDashboardLog('CHESS', `${pushName} menjalankan .catur embedtest`);
      return true;
    }

    if (sub === 'rank' || sub === 'top' || sub === 'leaderboard') {
      await safeReply(sock, senderJid, { text: formatLeaderboardText() }, m);
      return true;
    }

    if (sub === 'online' || sub === 'duel' || (sub === 'pvp' && (mentionedJids.length > 0 || args[1]))) {
      const rest = args.slice(1);
      const tcTok = rest.find((tok) => parseTimeControl(tok) !== null);
      const tc = (tcTok && parseTimeControl(tcTok)) || { initialMs: 5 * 60_000, incrementMs: 0, label: '5+0' };
      const opponentJid = mentionedJids.find((j) => normalizePlayerId(j) !== normalizePlayerId(effectiveActor)) || '';
      const opponentLabel = opponentJid ? `@${normalizePlayerId(opponentJid)}` : 'Hitam';

      const room = createArenaRoom({
        chatJid: senderJid,
        mode: 'pvp',
        white: { jid: effectiveActor, name: pushName || 'Putih', claimed: false },
        black: { jid: opponentJid, name: opponentJid ? normalizePlayerId(opponentJid) : 'Hitam', claimed: false },
        timeControl: tc,
        openSeat: true
      });
      const url = buildArenaPublicUrl(room.id);
      games[senderJid] = {
        mode: 'pvp',
        engineMode: 'auto',
        arenaRoomId: room.id,
        playerColor: 'w',
        playerName: room.white.name,
        fen: room.fen,
        moves: [],
        positions: room.positions.slice(),
        evalCpWhite: 0,
        evalMateWhite: null,
        updatedAt: Date.now()
      };
      saveGames();

      await sock.sendMessage(
        senderJid,
        {
          text:
            `*ARENA CATUR ONLINE — ${tc.label}*\n` +
            `Putih: ${pushName || 'Putih'}\n` +
            `Hitam: ${opponentJid ? opponentLabel : `Terbuka (ketik *${p}catur join* atau klik *Ambil Hitam*)`}\n\n` +
            `*Link Live Arena (Real-Time + Jam + Eval Rook-NNUE):*\n${url}\n\n` +
            `_Cara main: buka link lalu tap *Ambil Putih* / *Ambil Hitam*, atau main lewat chat (*${p}catur e2e4*). Penonton cukup buka link yang sama!_`,
          ...(opponentJid ? { mentions: [opponentJid] } : {})
        },
        { quoted: m }
      );
      addDashboardLog('CHESS', `Arena PvP ${room.id} dibuat oleh ${pushName} (${tc.label})`);
      return true;
    }

    if (sub === 'live') {
      const opts = parseStartArgs(args.slice(1));
      const tcTok = args.slice(1).find((tok) => /^\d+\+\d+$/.test(tok) || /^\d+m$/i.test(tok) || tok === 'bebas');
      const tc = (tcTok && parseTimeControl(tcTok)) || { initialMs: 10 * 60_000, incrementMs: 0, label: '10+0' };
      const playerWhite = opts.playerColor === 'w';
      const room = createArenaRoom({
        chatJid: senderJid,
        mode: 'rook',
        white: playerWhite
          ? { jid: effectiveActor, name: pushName || 'Kamu', claimed: true }
          : { jid: '', name: 'Rook-NNUE 3.0', claimed: true },
        black: playerWhite
          ? { jid: '', name: 'Rook-NNUE 3.0', claimed: true }
          : { jid: effectiveActor, name: pushName || 'Kamu', claimed: true },
        timeControl: tc,
        elo: opts.elo,
        limitStrength: opts.limitStrength,
        movetimeMs: opts.movetimeMs,
        openSeat: false
      });
      const token = playerWhite ? room.white.token : room.black.token;
      const playUrl = buildArenaPublicUrl(room.id, token);
      const specUrl = buildArenaPublicUrl(room.id);
      if (!playerWhite) {
        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
        await playInitialRookMoveIfNeeded(room);
      }
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `*LIVE ARENA vs ROOK-NNUE 3.0*\n` +
            `Warna kamu: *${playerWhite ? 'Putih' : 'Hitam'}*\n` +
            `Kekuatan: *${opts.limitStrength ? `${opts.elo} Elo` : 'Full Strength'}* · *${opts.movetimeMs}ms* · *${tc.label}*\n\n` +
            `*Link Main (Real-Time WebSocket):*\n${isGroup ? `${specUrl}\n_(Ketik *${p}catur key* di DM bot untuk link kursi privat)_` : playUrl}\n\n` +
            `Link Penonton:\n${specUrl}`
        },
        m
      );
      addDashboardLog('CHESS', `Arena Rook-NNUE ${room.id} (${playerWhite ? 'W' : 'B'}, ${opts.limitStrength ? opts.elo : 'full'})`);
      return true;
    }

    if (sub === 'join') {
      const joined = joinArenaRoomFromWa({ chatJid: senderJid, actorJid: effectiveActor, actorName: pushName });
      if (!joined) {
        await safeReply(sock, senderJid, { text: `Belum ada duel online terbuka. Buat dengan *${p}catur online* atau *${p}catur pvp @teman*.` }, m);
        return true;
      }
      const url = buildArenaPublicUrl(joined.room.id);
      await safeReply(
        sock,
        senderJid,
        {
          text: joined.already
            ? `Kamu sudah terdaftar sebagai *${joined.seat === 'w' ? 'Putih' : 'Hitam'}*.\nLive Arena: ${url}`
            : `*${pushName}* bergabung sebagai *Hitam*!\n\nPutih: *${joined.room.white.name}*\nHitam: *${joined.room.black.name}*\n\nLive Arena: ${url}\nMulai dengan *${p}catur e2e4* atau tap langsung di link!`
        },
        m
      );
      return true;
    }

    if (sub === 'key' || sub === 'link') {
      if (isGroup) {
        await safeReply(sock, senderJid, { text: `Demi keamanan kursi, ketik *${p}catur key* lewat DM (chat pribadi) ke bot.` }, m);
        return true;
      }
      // Cari room terbaru tempat user terdaftar sebagai Putih/Hitam
      const playerRoom = getLatestRoomByPlayer(effectiveActor);
      const seatInfo = getPrivateSeatUrl(playerRoom, effectiveActor);
      if (!seatInfo) {
        await safeReply(sock, senderJid, { text: 'Tidak ditemukan kursi aktif untuk akunmu di chat ini.' }, m);
        return true;
      }
      await safeReply(sock, senderJid, { text: `*Link Kursi Privat (${seatInfo.seat}):*\n${seatInfo.url}\n_Jangan bagikan link ini._` }, m);
      return true;
    }

    if (sub === 'resign' || sub === 'menyerah') {
      const room = getLatestRoomByChat(senderJid);
      if (!room || room.result?.over) {
        await safeReply(sock, senderJid, { text: 'Tidak ada duel online aktif di chat ini.' }, m);
        return true;
      }
      const id = normalizePlayerId(effectiveActor);
      const seat = id === normalizePlayerId(room.white.jid) ? 'w' : (id === normalizePlayerId(room.black.jid) ? 'b' : null);
      if (!seat) {
        await safeReply(sock, senderJid, { text: 'Kamu bukan pemain di duel ini.' }, m);
        return true;
      }
      resignArenaRoom(room, seat);
      return true;
    }

    if (sub === 'draw' || sub === 'remis') {
      const room = getLatestRoomByChat(senderJid);
      if (!room || room.result?.over) {
        await safeReply(sock, senderJid, { text: 'Tidak ada duel online aktif di chat ini.' }, m);
        return true;
      }
      const id = normalizePlayerId(effectiveActor);
      const seat = id === normalizePlayerId(room.white.jid) ? 'w' : (id === normalizePlayerId(room.black.jid) ? 'b' : null);
      if (!seat) {
        await safeReply(sock, senderJid, { text: 'Kamu bukan pemain di duel ini.' }, m);
        return true;
      }
      const res = handleDrawAction(room, seat, 'offer');
      await safeReply(sock, senderJid, { text: res ? `${pushName} menawarkan remis. Lawan ketik *${p}catur accept* atau *${p}catur decline*.` : 'Tidak bisa menawarkan remis saat ini.' }, m);
      return true;
    }

    if (sub === 'accept' || sub === 'terima' || sub === 'decline' || sub === 'tolak') {
      const room = getLatestRoomByChat(senderJid);
      if (!room || room.result?.over) {
        await safeReply(sock, senderJid, { text: 'Tidak ada duel online aktif di chat ini.' }, m);
        return true;
      }
      const id = normalizePlayerId(effectiveActor);
      const seat = id === normalizePlayerId(room.white.jid) ? 'w' : (id === normalizePlayerId(room.black.jid) ? 'b' : null);
      if (!seat) return true;
      const action = (sub === 'accept' || sub === 'terima') ? 'accept' : 'decline';
      const out = handleDrawAction(room, seat, action);
      if (out === 'declined') await safeReply(sock, senderJid, { text: 'Tawaran remis ditolak.' }, m);
      if (!out) await safeReply(sock, senderJid, { text: 'Tidak ada tawaran remis dari lawan.' }, m);
      return true;
    }

    if (sub === 'start' || sub === 'baru' || sub === 'new') {
      const opts = parseStartArgs(args.slice(1));
      const game = {
        mode: 'ai',
        engineMode: 'auto',
        engineName: 'In-Bubble JS AI',
        playerColor: opts.playerColor,
        playerName: pushName || 'Kamu',
        elo: opts.elo,
        limitStrength: opts.limitStrength,
        movetimeMs: opts.movetimeMs,
        fen: START_FEN,
        moves: [],
        positions: [START_FEN.split(' ').slice(0, 4).join(' ')],
        evalCpWhite: 0,
        evalMateWhite: null,
        updatedAt: Date.now()
      };
      games[senderJid] = game;
      saveGames();

      const note = `Otomatis WA · ${opts.playerColor === 'w' ? 'Putih' : 'Hitam'} · ${opts.limitStrength ? `${opts.elo} Elo` : 'Full'} · ${opts.movetimeMs}ms`;
      await sendBoardBubble(sock, senderJid, game, note);
      addDashboardLog('CHESS', `${pushName} mulai catur otomatis WA (${opts.playerColor}, ${opts.limitStrength ? opts.elo : 'full'}, ${opts.movetimeMs}ms)`);
      return true;
    }

    if (sub === 'pvp') {
      const game = {
        mode: 'pvp',
        engineMode: 'auto',
        playerColor: 'w',
        playerName: 'Putih',
        fen: START_FEN,
        moves: [],
        positions: [START_FEN.split(' ').slice(0, 4).join(' ')],
        evalCpWhite: 0,
        evalMateWhite: null,
        updatedAt: Date.now()
      };
      games[senderJid] = game;
      saveGames();
      await sendBoardBubble(sock, senderJid, game, 'PvP Otomatis — Giliran Putih');
      return true;
    }

    if (sub === 'rook') {
      const opts = parseStartArgs(args.slice(1));
      const game = {
        mode: 'ai',
        engineMode: 'rook',
        engineName: 'Rook-NNUE 3.0',
        playerColor: opts.playerColor,
        playerName: pushName || 'Kamu',
        elo: opts.elo,
        limitStrength: opts.limitStrength,
        movetimeMs: opts.movetimeMs,
        fen: START_FEN,
        moves: [],
        positions: [START_FEN.split(' ').slice(0, 4).join(' ')],
        evalCpWhite: 0,
        evalMateWhite: null,
        updatedAt: Date.now()
      };
      let note = `Rook-NNUE · ${opts.limitStrength ? `${opts.elo} Elo` : 'Full'} · ${opts.movetimeMs}ms`;
      if (opts.playerColor === 'b') {
        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
        const ai = await performRookReply(game);
        if (ai) note = `Rook-NNUE: ${ai.appliedMove} (${ai.timeMs}ms)`;
      }
      games[senderJid] = game;
      saveGames();
      await sendBoardBubble(sock, senderJid, game, note);
      return true;
    }

    const game = games[senderJid];
    if (!game) {
      await safeReply(sock, senderJid, { text: `Belum ada game aktif. Ketik *${p}catur start* atau *${p}catur pvp*.` }, m);
      return true;
    }

    if (sub === 'board' || sub === 'papan') {
      const liveArena = getLatestRoomByChat(senderJid);
      if (liveArena && game.arenaRoomId === liveArena.id) {
        game.fen = liveArena.fen;
        game.moves = liveArena.moves.slice();
        game.evalCpWhite = liveArena.eval?.cpWhite ?? 0;
        game.evalMateWhite = liveArena.eval?.mateWhite ?? null;
      }
      await sendBoardBubble(sock, senderJid, game);
      return true;
    }
    if (sub === 'stop' || sub === 'reset' || sub === 'end') {
      delete games[senderJid];
      saveGames();
      await safeReply(sock, senderJid, { text: 'Game catur diakhiri.' }, m);
      return true;
    }
    if (sub === 'hint' || sub === 'saran') {
      const res = await queryRookBestMove({
        moves: game.moves,
        fen: game.fen,
        movetimeMs: Math.max(250, Math.min(1000, game.movetimeMs || 500)),
        elo: 2800,
        limitStrength: false
      });
      await safeReply(sock, senderJid, { text: res.bestmove ? `Saran *Rook-NNUE 3.0*: \`${res.bestmove}\` (${res.timeMs}ms)` : 'Tidak ada langkah legal.' }, m);
      return true;
    }
    if (sub === 'undo') {
      const steps = game.mode === 'ai' && game.moves.length >= 2 ? 2 : 1;
      if (!game.moves.length) {
        await safeReply(sock, senderJid, { text: 'Belum ada langkah untuk dibatalkan.' }, m);
        return true;
      }
      const newMoves = game.moves.slice(0, Math.max(0, game.moves.length - steps));
      let fen = START_FEN;
      const positions = [START_FEN.split(' ').slice(0, 4).join(' ')];
      for (const mv of newMoves) {
        const ap = applyUciMove(fen, mv);
        fen = ap.fen;
        positions.push(fen.split(' ').slice(0, 4).join(' '));
      }
      game.fen = fen;
      game.moves = newMoves;
      game.positions = positions;
      game.evalCpWhite = materialEvalCp(parseFen(fen));
      game.evalMateWhite = null;
      saveGames();
      await sendBoardBubble(sock, senderJid, game, `Undo ${steps} langkah`);
      return true;
    }

    let rawMove = sub;
    if (/^[a-h][1-8]$/.test(sub) && /^[a-h][1-8][nbrq]?$/i.test(args[1] || '')) rawMove = `${sub}${args[1]}`.toLowerCase();
    if (!MOVE_UCI_RE.test(rawMove)) {
      await safeReply(sock, senderJid, { text: `Format tidak dikenali. Contoh: *${p}catur start putih 1800 500* atau *${p}catur e2e4*` }, m);
      return true;
    }

    // Cek apakah ada room online aktif (PvP atau Rook-NNUE 3.0) untuk sinkronisasi langkah WA
    const activeArena = getLatestRoomByChat(senderJid);
    if (activeArena && !activeArena.result?.over && games[senderJid]?.arenaRoomId === activeArena.id) {
      if (activeArena.mode === 'pvp') {
        const moved = applyWaMoveToArena({ chatJid: senderJid, actorJid: effectiveActor, uciMove: rawMove });
        if (moved) {
          const nextTurn = parseFen(moved.room.fen).turn;
          const nextJid = nextTurn === 'w' ? moved.room.white.jid : moved.room.black.jid;
          const nextName = nextTurn === 'w' ? moved.room.white.name : moved.room.black.name;
          const url = buildArenaPublicUrl(moved.room.id);
          games[senderJid].fen = moved.room.fen;
          games[senderJid].moves = moved.room.moves.slice();
          saveGames();
          if (!moved.gameOver) {
            await sock.sendMessage(
              senderJid,
              {
                text: `*${pushName}* memainkan \`${moved.applied.move.uci}\`\nGiliran: *${nextName}* ${nextJid ? `@${normalizePlayerId(nextJid)}` : ''}\nLive Arena: ${url}`,
                ...(nextJid ? { mentions: [nextJid] } : {})
              },
              { quoted: m }
            );
          }
          return true;
        }
      } else if (activeArena.mode === 'rook') {
        const humanSeat = activeArena.white.name === 'Rook-NNUE 3.0' ? 'b' : 'w';
        const moved = applyArenaMove(activeArena, rawMove, { seat: humanSeat, skipAi: true });
        if (!moved.gameOver) {
          await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
          await playInitialRookMoveIfNeeded(activeArena);
        }
        const synced = getLatestRoomByChat(senderJid) || activeArena;
        game.fen = synced.fen;
        game.moves = synced.moves.slice();
        game.positions = synced.positions.slice();
        game.evalCpWhite = synced.eval?.cpWhite ?? 0;
        game.evalMateWhite = synced.eval?.mateWhite ?? null;
        game.updatedAt = Date.now();
        saveGames();
        const lastAi = synced.moves[synced.moves.length - 1];
        const note = synced.moves.length >= 2 && lastAi !== moved.applied.move.uci
          ? `${moved.applied.move.uci} → ${lastAi} (Rook-NNUE 3.0)`
          : `Langkah: ${moved.applied.move.uci}`;
        await sendBoardBubble(sock, senderJid, game, note);
        return true;
      }
    }

    const applied = applyUciMove(game.fen, rawMove);
    game.fen = applied.fen;
    game.moves.push(applied.move.uci);
    pushPositionHistory(game, game.fen);
    game.evalCpWhite = materialEvalCp(applied.state);
    game.evalMateWhite = null;
    game.updatedAt = Date.now();

    let note = `Langkah: ${applied.move.uci}`;
    const afterPlayer = getGameStatus(game.fen, game.positions);
    if (!afterPlayer.over && game.mode === 'ai' && game.engineMode === 'rook') {
      await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
      const ai = await performRookReply(game);
      if (ai) {
        const afterAi = getGameStatus(game.fen, game.positions);
        note = `${applied.move.uci} → ${ai.appliedMove} (${ai.timeMs}ms)${afterAi.check && !afterAi.over ? ' SKAK!' : ''}`;
      }
    }
    saveGames();
    await sendBoardBubble(sock, senderJid, game, note);
    return true;
  } catch (err) {
    await safeReply(sock, senderJid, { text: `✖ Catur: ${err?.message || err}` }, m);
    return true;
  }
}
