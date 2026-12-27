import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MB } from '@rexxhayanasi/elaina-baileys';
import { config } from '../config.js';
import { safeReply } from './antiBan.js';
import { addDashboardLog } from './dashboard.js';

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
  const f = FILES.indexOf(sq[0]);
  const r = 8 - Number(sq[1]);
  return [r, f];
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
      if (ch >= '1' && ch <= '8') {
        c += Number(ch);
      } else if ('pnbrqkPNBRQK'.includes(ch) && c < 8) {
        board[r][c++] = ch;
      } else {
        throw new Error('FEN tidak valid.');
      }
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
      if (!p) {
        empty++;
      } else {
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
  const castling = state.castling && state.castling !== '' ? state.castling : '-';
  return `${rows.join('/')} ${state.turn} ${castling} ${state.ep || '-'} ${state.halfmove} ${state.fullmove}`;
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
  // Pawn attacks
  const pawnDir = byColor === 'w' ? 1 : -1;
  const pawnChar = byColor === 'w' ? 'P' : 'p';
  for (const dc of [-1, 1]) {
    const r = tr + pawnDir;
    const c = tc + dc;
    if (inBounds(r, c) && board[r][c] === pawnChar) return true;
  }

  // Knight attacks
  const knightChar = byColor === 'w' ? 'N' : 'n';
  for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
    const r = tr + dr;
    const c = tc + dc;
    if (inBounds(r, c) && board[r][c] === knightChar) return true;
  }

  // King attacks
  const kingChar = byColor === 'w' ? 'K' : 'k';
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const r = tr + dr;
      const c = tc + dc;
      if (inBounds(r, c) && board[r][c] === kingChar) return true;
    }
  }

  // Diagonal sliders (bishop/queen)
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

  // Orthogonal sliders (rook/queen)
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
  const pushMove = (r1, c1, r2, c2, promo = '', flags = {}) => {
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
            for (const pr of ['q', 'r', 'b', 'n']) pushMove(r, c, nr, c, pr);
          } else {
            pushMove(r, c, nr, c);
            if (r === startRow && !board[r + dir * 2][c]) {
              pushMove(r, c, r + dir * 2, c, '', { doublePawn: true });
            }
          }
        }

        for (const dc of [-1, 1]) {
          const nc = c + dc;
          if (!inBounds(nr, nc)) continue;
          const target = board[nr][nc];
          if (target && pieceColor(target) === enemy) {
            if (nr === promoRow) {
              for (const pr of ['q', 'r', 'b', 'n']) pushMove(r, c, nr, nc, pr, { capture: true });
            } else {
              pushMove(r, c, nr, nc, '', { capture: true });
            }
          } else if (ep && rcToSq(nr, nc) === ep) {
            pushMove(r, c, nr, nc, '', { capture: true, enPassant: true });
          }
        }
      } else if (lower === 'n') {
        for (const [dr, dc] of [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]]) {
          const nr = r + dr;
          const nc = c + dc;
          if (!inBounds(nr, nc)) continue;
          const target = board[nr][nc];
          if (!target || pieceColor(target) === enemy) {
            pushMove(r, c, nr, nc, '', { capture: Boolean(target) });
          }
        }
      } else if (lower === 'b' || lower === 'r' || lower === 'q') {
        const dirs = [];
        if (lower === 'b' || lower === 'q') dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
        if (lower === 'r' || lower === 'q') dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
        for (const [dr, dc] of dirs) {
          let nr = r + dr;
          let nc = c + dc;
          while (inBounds(nr, nc)) {
            const target = board[nr][nc];
            if (!target) {
              pushMove(r, c, nr, nc);
            } else {
              if (pieceColor(target) === enemy) pushMove(r, c, nr, nc, '', { capture: true });
              break;
            }
            nr += dr;
            nc += dc;
          }
        }
      } else if (lower === 'k') {
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (!inBounds(nr, nc)) continue;
            const target = board[nr][nc];
            if (!target || pieceColor(target) === enemy) {
              pushMove(r, c, nr, nc, '', { capture: Boolean(target) });
            }
          }
        }

        // Castling
        if (turn === 'w' && r === 7 && c === 4 && !isSquareAttacked(board, 7, 4, 'b')) {
          if (castling.includes('K') && !board[7][5] && !board[7][6] && board[7][7] === 'R' &&
              !isSquareAttacked(board, 7, 5, 'b') && !isSquareAttacked(board, 7, 6, 'b')) {
            pushMove(7, 4, 7, 6, '', { castle: 'K' });
          }
          if (castling.includes('Q') && !board[7][3] && !board[7][2] && !board[7][1] && board[7][0] === 'R' &&
              !isSquareAttacked(board, 7, 3, 'b') && !isSquareAttacked(board, 7, 2, 'b')) {
            pushMove(7, 4, 7, 2, '', { castle: 'Q' });
          }
        } else if (turn === 'b' && r === 0 && c === 4 && !isSquareAttacked(board, 0, 4, 'w')) {
          if (castling.includes('k') && !board[0][5] && !board[0][6] && board[0][7] === 'r' &&
              !isSquareAttacked(board, 0, 5, 'w') && !isSquareAttacked(board, 0, 6, 'w')) {
            pushMove(0, 4, 0, 6, '', { castle: 'k' });
          }
          if (castling.includes('q') && !board[0][3] && !board[0][2] && !board[0][1] && board[0][0] === 'r' &&
              !isSquareAttacked(board, 0, 3, 'w') && !isSquareAttacked(board, 0, 2, 'w')) {
            pushMove(0, 4, 0, 2, '', { castle: 'q' });
          }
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
  if (move.enPassant) {
    next.board[r1][c2] = '';
  }
  if (move.promo) {
    next.board[r2][c2] = next.turn === 'w' ? move.promo.toUpperCase() : move.promo.toLowerCase();
  } else {
    next.board[r2][c2] = piece;
  }

  if (move.castle === 'K') {
    next.board[7][5] = 'R';
    next.board[7][7] = '';
  } else if (move.castle === 'Q') {
    next.board[7][3] = 'R';
    next.board[7][0] = '';
  } else if (move.castle === 'k') {
    next.board[0][5] = 'r';
    next.board[0][7] = '';
  } else if (move.castle === 'q') {
    next.board[0][3] = 'r';
    next.board[0][0] = '';
  }

  let castling = next.castling === '-' ? '' : next.castling;
  if (piece === 'K') castling = castling.replace(/[KQ]/g, '');
  if (piece === 'k') castling = castling.replace(/[kq]/g, '');
  if (move.from === 'h1' || move.to === 'h1') castling = castling.replace('K', '');
  if (move.from === 'a1' || move.to === 'a1') castling = castling.replace('Q', '');
  if (move.from === 'h8' || move.to === 'h8') castling = castling.replace('k', '');
  if (move.from === 'a8' || move.to === 'a8') castling = castling.replace('q', '');
  next.castling = castling || '-';

  next.ep = move.doublePawn ? rcToSq((r1 + r2) / 2, c1) : null;
  if (piece.toLowerCase() === 'p' || captured || move.enPassant) {
    next.halfmove = 0;
  } else {
    next.halfmove++;
  }
  if (next.turn === 'b') next.fullmove++;
  next.turn = next.turn === 'w' ? 'b' : 'w';
  return next;
}

export function getLegalMoves(state) {
  const pseudo = generatePseudoMoves(state);
  const legal = [];
  for (const m of pseudo) {
    const next = applyMoveUnchecked(state, m);
    if (!isInCheck(next, state.turn)) {
      legal.push(m);
    }
  }
  return legal;
}

export function applyUciMove(fen, uciMove) {
  const clean = String(uciMove || '').trim().toLowerCase();
  const state = parseFen(fen);
  const legal = getLegalMoves(state);
  let matched = legal.find((m) => m.uci === clean);
  // Jika user tidak menyebut promosi untuk pion ke baris akhir, otomatis ratu
  if (!matched && clean.length === 4) {
    matched = legal.find((m) => m.uci === `${clean}q`);
  }
  if (!matched) {
    throw new Error(`Langkah "${clean}" tidak legal pada posisi ini.`);
  }
  const next = applyMoveUnchecked(state, matched);
  return {
    move: matched,
    fen: toFen(next),
    state: next
  };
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
  if (pieces.length === 0) return true;
  if (pieces.length === 1 && (pieces[0] === 'n' || pieces[0] === 'b')) return true;
  return false;
}

export function getGameStatus(fen, moveHistory = []) {
  const state = parseFen(fen);
  const legal = getLegalMoves(state);
  const check = isInCheck(state, state.turn);
  if (legal.length === 0) {
    if (check) {
      return {
        over: true,
        result: state.turn === 'w' ? '0-1' : '1-0',
        reason: state.turn === 'w' ? 'Skakmat — Hitam menang!' : 'Skakmat — Putih menang!',
        check: true,
        legal
      };
    }
    return { over: true, result: '1/2-1/2', reason: 'Remis (Stalemate)!', check: false, legal };
  }
  if (state.halfmove >= 100) {
    return { over: true, result: '1/2-1/2', reason: 'Remis (50 langkah)!', check, legal };
  }
  if (hasInsufficientMaterial(state.board)) {
    return { over: true, result: '1/2-1/2', reason: 'Remis (materi tidak cukup)!', check, legal };
  }
  const curPos = fen.split(' ').slice(0, 4).join(' ');
  const repeats = moveHistory.filter((h) => h === curPos).length;
  if (repeats >= 3) {
    return { over: true, result: '1/2-1/2', reason: 'Remis (pengulangan 3x)!', check, legal };
  }
  return { over: false, result: '*', reason: '', check, legal };
}

function materialEvalCp(state) {
  let score = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = state.board[r][c];
      if (!p) continue;
      const val = PIECE_VALUES[p.toLowerCase()] || 0;
      score += isWhitePiece(p) ? val : -val;
    }
  }
  return score;
}

// Engine UCI worker tunggal untuk Rook-NNUE 3.0 (auto-close saat idle agar hemat RAM)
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
  rookIdleTimer = setTimeout(() => {
    closeRookEngine();
  }, IDLE_CLOSE_MS);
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
    try {
      proc.stdin.write('quit\n');
    } catch {}
    setTimeout(() => {
      try {
        proc.kill('SIGTERM');
      } catch {}
    }, 300).unref?.();
  }
}

function readNextLine(timeoutMs = 10_000) {
  if (rookQueuedLines.length) {
    return Promise.resolve(rookQueuedLines.shift());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rookLineWaiters = rookLineWaiters.filter((w) => w.resolve !== wrappedResolve);
      reject(new Error('Timeout menunggu respon Rook-NNUE 3.0.'));
    }, timeoutMs);
    const wrappedResolve = (line) => {
      clearTimeout(timer);
      resolve(line);
    };
    const wrappedReject = (err) => {
      clearTimeout(timer);
      reject(err);
    };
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
  if (!fs.existsSync(bin)) {
    throw new Error(`Binary Rook-NNUE tidak ditemukan di ${bin}`);
  }
  if (!fs.existsSync(evalFile)) {
    throw new Error(`File bobot NNUE tidak ditemukan di ${evalFile}`);
  }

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
      if (rookLineWaiters.length) {
        const w = rookLineWaiters.shift();
        w.resolve(line);
      } else {
        rookQueuedLines.push(line);
      }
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
  while (true) {
    const line = await readNextLine(8000);
    if (line === 'readyok') break;
  }
  resetIdleTimer();
}

export function queryRookBestMove({ moves = [], fen = START_FEN, movetimeMs = 500, elo = 1800, limitStrength = true } = {}) {
  const task = async () => {
    await ensureRookStarted();
    const lim = Boolean(limitStrength);
    const eloClamped = Math.max(1000, Math.min(2800, parseInt(elo, 10) || 1800));
    const mt = Math.max(100, Math.min(3000, parseInt(movetimeMs, 10) || 500));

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
    if (safeMoves.length) {
      writeUci(`position startpos moves ${safeMoves.join(' ')}`);
    } else {
      writeUci(`position fen ${fen}`);
    }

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
        if (mcp) {
          scoreCp = Number(mcp[1]);
          scoreMate = null;
        }
        if (mm) {
          scoreMate = Number(mm[1]);
          scoreCp = null;
        }
      } else if (line.startsWith('bestmove ')) {
        const tok = line.split(/\s+/)[1];
        bestmove = tok && tok !== '0000' && tok !== '(none)' ? tok.toLowerCase() : null;
        break;
      }
    }

    resetIdleTimer();
    return {
      engine: rookName,
      bestmove,
      depth,
      scoreCp,
      scoreMate,
      timeMs: Date.now() - t0
    };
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

function formatEvalText(evalCpWhite, scoreMateWhite) {
  if (typeof scoreMateWhite === 'number') {
    return scoreMateWhite > 0 ? `+M${scoreMateWhite}` : `-M${Math.abs(scoreMateWhite)}`;
  }
  const cp = typeof evalCpWhite === 'number' ? evalCpWhite : 0;
  const val = (cp / 100).toFixed(2);
  return cp >= 0 ? `+${val}` : val;
}

function evalFillPercent(evalCpWhite, scoreMateWhite) {
  if (typeof scoreMateWhite === 'number') return scoreMateWhite > 0 ? 96 : 4;
  const cp = Math.max(-1000, Math.min(1000, typeof evalCpWhite === 'number' ? evalCpWhite : 0));
  return Math.round(50 + (cp / 1000) * 44);
}

/**
 * Membangun HTML Bubble papan catur ringkas berbasis tema Pawn Turbo Sentinel.
 * 100% offline & CSP-safe (tanpa WebSocket/fetch/external asset/aspect-ratio).
 */
export function buildChessBoardHtml(game, { statusNote = '', height = 438 } = {}) {
  const state = parseFen(game.fen);
  const status = getGameStatus(game.fen, game.positions || []);
  const legalList = status.over ? [] : status.legal.map((m) => [m.from, m.to, m.promo || '', m.capture ? 1 : 0]);
  const lastMove = game.moves?.length ? game.moves[game.moves.length - 1] : '';
  const evalWhite = typeof game.evalCpWhite === 'number' ? game.evalCpWhite : materialEvalCp(state);
  const evalMateWhite = typeof game.evalMateWhite === 'number' ? game.evalMateWhite : null;
  const flipped = game.mode === 'ai' && game.playerColor === 'b';
  const topName = flipped ? (game.playerName || 'Kamu') : (game.mode === 'ai' ? (game.engineName || 'Rook-NNUE 3.0') : 'Hitam');
  const bottomName = flipped ? (game.mode === 'ai' ? (game.engineName || 'Rook-NNUE 3.0') : 'Putih') : (game.playerName || 'Kamu');

  const payload = safeJsonForInlineScript({
    fen: game.fen,
    turn: state.turn,
    legal: legalList,
    lastFrom: lastMove ? lastMove.slice(0, 2) : '',
    lastTo: lastMove ? lastMove.slice(2, 4) : '',
    flipped,
    check: status.check,
    over: status.over,
    prefix: config.prefix || '.',
    glyphs: PIECE_GLYPHS
  });

  const evalLabel = formatEvalText(evalWhite, evalMateWhite);
  const evalPct = evalFillPercent(evalWhite, evalMateWhite);
  const statusLine = status.over
    ? status.reason
    : (statusNote || `${state.turn === 'w' ? 'Giliran Putih' : 'Giliran Hitam'}${status.check ? ' (SKAK!)' : ''}`);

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
  padding:8px;
  display:flex;
  flex-direction:column;
  align-items:center;
  background:#10161c;
  border:1px solid #2d3c43;
  border-radius:10px;
}
.player{
  width:294px;
  display:flex;
  justify-content:space-between;
  align-items:center;
  font-size:11px;
  font-weight:700;
  color:#f2f5ef;
  padding:2px 2px;
  flex-shrink:0;
}
.player small{
  font-weight:600;
  color:#a4b3b5;
  font-size:10px;
}
.layout{
  display:flex;
  align-items:center;
  gap:6px;
  margin:3px 0;
  flex-shrink:0;
}
.eval{
  width:10px;
  height:280px;
  border-radius:4px;
  background:#0a1015;
  border:1px solid #2d3c43;
  position:relative;
  overflow:hidden;
  flex-shrink:0;
}
.eval-fill{
  position:absolute;
  bottom:0;
  left:0;
  width:100%;
  height:${evalPct}%;
  background:#e9ece2;
}
.board{
  width:280px;
  height:280px;
  display:flex;
  flex-wrap:wrap;
  border-radius:5px;
  overflow:hidden;
  border:1px solid #2d3c43;
  user-select:none;
  -webkit-user-select:none;
}
.sq{
  width:35px;
  height:35px;
  border:0;
  padding:0;
  margin:0;
  position:relative;
  display:flex;
  align-items:center;
  justify-content:center;
  cursor:pointer;
  background:#dce3c5;
}
.sq.dark{background:#6d9278}
.sq.last{box-shadow:inset 0 0 0 35px #e0be3866}
.sq.sel{background:#c1d66e}
.sq.chk{background:#dc5c5c}
.piece{
  font-family:"DejaVu Sans","Segoe UI Symbol","Noto Sans Symbols 2",serif;
  font-size:25px;
  line-height:1;
  color:#17201d;
  pointer-events:none;
  z-index:1;
}
.piece.w{
  color:#fffdf2;
  -webkit-text-stroke:0.8px #26342d;
  text-shadow:0 1px 1px #14251d;
}
.sq.dot:after{
  content:"";
  position:absolute;
  width:10px;
  height:10px;
  border-radius:50%;
  background:#1a503788;
  z-index:2;
}
.sq.cap:after{
  content:"";
  position:absolute;
  width:30px;
  height:30px;
  border-radius:50%;
  border:3px solid #1a503788;
  background:transparent;
  z-index:2;
}
.coord{
  position:absolute;
  font-size:8px;
  font-weight:700;
  color:#213d2a;
  pointer-events:none;
  line-height:1;
}
.coord.r{left:2px;top:2px}
.coord.f{right:2px;bottom:1px}
.status{
  width:294px;
  padding:5px 8px;
  margin-top:4px;
  background:#25332d;
  border-radius:6px;
  font-size:11px;
  color:#e0efd3;
  text-align:center;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  flex-shrink:0;
}
.bar{
  width:294px;
  display:flex;
  align-items:center;
  gap:5px;
  margin-top:5px;
  flex-shrink:0;
}
.cmd{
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
.btn{
  background:#243039;
  border:1px solid #2d3c43;
  color:#f2f5ef;
  border-radius:6px;
  padding:5px 8px;
  font-size:10px;
  font-weight:700;
  cursor:pointer;
  flex-shrink:0;
}
.btn.primary{
  background:#b3df82;
  color:#1b2b1a;
  border-color:#b3df82;
}
.promo{
  width:294px;
  display:none;
  align-items:center;
  justify-content:center;
  gap:5px;
  margin-top:4px;
  flex-shrink:0;
}
.promo.show{display:flex}
.promo .btn{padding:4px 9px}
.meta{
  width:294px;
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
  <div class="player"><span>${escapeHtml(topName)}</span><small>${flipped ? 'Putih' : 'Hitam'} · Eval ${escapeHtml(evalLabel)}</small></div>
  <div class="layout">
    <div class="eval" title="Skor putih"><div class="eval-fill"></div></div>
    <div class="board" id="board"></div>
  </div>
  <div class="player"><span>${escapeHtml(bottomName)}</span><small>${flipped ? 'Hitam' : 'Putih'} · ${escapeHtml(game.mode === 'ai' ? `Elo ${game.limitStrength === false ? 'Full' : (game.elo || 1800)}` : 'PvP')}</small></div>
  <div class="status" id="status">${escapeHtml(statusLine)}</div>
  <div class="promo" id="promo">
    <span style="font-size:10px;color:#a4b3b5">Promosi:</span>
    <button type="button" class="btn" data-p="q">Q</button>
    <button type="button" class="btn" data-p="r">R</button>
    <button type="button" class="btn" data-p="b">B</button>
    <button type="button" class="btn" data-p="n">N</button>
  </div>
  <div class="bar">
    <div class="cmd" id="cmd">Ketuk bidak untuk pilih langkah</div>
    <button type="button" class="btn" id="btnFlip">Putar</button>
    <button type="button" class="btn" id="btnReset">Reset</button>
    <button type="button" class="btn primary" id="btnCopy">Salin</button>
  </div>
  <div class="meta">
    <span>Langkah #${Math.max(1, Math.ceil(((game.moves?.length || 0) + 1) / 2))}</span>
    <span>Terakhir: ${escapeHtml(lastMove || '-')}</span>
  </div>
</div>
<script>
(function(){
  var D = ${payload};
  var FILES = 'abcdefgh';
  var flipped = !!D.flipped;
  var selected = '';
  var pendingFrom = '';
  var pendingTo = '';
  var preview = null;
  var cmdStr = '';

  var boardEl = document.getElementById('board');
  var statusEl = document.getElementById('status');
  var cmdEl = document.getElementById('cmd');
  var promoEl = document.getElementById('promo');
  var btnCopy = document.getElementById('btnCopy');
  var btnFlip = document.getElementById('btnFlip');
  var btnReset = document.getElementById('btnReset');

  function parseBoard(fen){
    var rows = fen.split(' ')[0].split('/');
    var out = [];
    for (var r = 0; r < 8; r++) {
      var line = [];
      for (var i = 0; i < rows[r].length; i++) {
        var ch = rows[r][i];
        if (ch >= '1' && ch <= '8') {
          for (var k = 0; k < Number(ch); k++) line.push('');
        } else line.push(ch);
      }
      out.push(line);
    }
    return out;
  }

  function rcToSq(r, c){ return FILES[c] + (8 - r); }

  function legalFrom(sq){
    var out = [];
    for (var i = 0; i < D.legal.length; i++) {
      if (D.legal[i][0] === sq) out.push(D.legal[i]);
    }
    return out;
  }

  function findKingSq(grid, turn){
    var t = turn === 'w' ? 'K' : 'k';
    for (var r = 0; r < 8; r++) for (var c = 0; c < 8; c++) if (grid[r][c] === t) return rcToSq(r, c);
    return '';
  }

  function copyText(txt){
    if (!txt) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function(){ btnCopy.textContent = 'OK'; }).catch(function(){ fallback(txt); });
      return;
    }
    fallback(txt);
  }
  function fallback(txt){
    try {
      var ta = document.createElement('textarea');
      ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      document.execCommand('copy'); document.body.removeChild(ta);
      btnCopy.textContent = 'OK';
    } catch (e) { btnCopy.textContent = 'Copy!'; }
  }

  function setCmd(uci){
    cmdStr = D.prefix + 'catur ' + uci;
    cmdEl.textContent = cmdStr;
    btnCopy.textContent = 'Salin';
  }

  function applyPreview(grid, from, to, promo){
    var fR = 8 - Number(from[1]), fC = FILES.indexOf(from[0]);
    var tR = 8 - Number(to[1]), tC = FILES.indexOf(to[0]);
    var p = grid[fR][fC];
    grid[fR][fC] = '';
    grid[tR][tC] = promo ? (D.turn === 'w' ? promo.toUpperCase() : promo.toLowerCase()) : p;
  }

  function onTapSquare(sq, grid){
    if (D.over) return;
    if (selected) {
      var cands = legalFrom(selected).filter(function(m){ return m[1] === sq; });
      if (cands.length) {
        var needsPromo = cands.some(function(m){ return !!m[2]; });
        if (needsPromo) {
          pendingFrom = selected; pendingTo = sq;
          promoEl.className = 'promo show';
          statusEl.textContent = 'Pilih promosi untuk ' + selected + sq;
          return;
        }
        promoEl.className = 'promo';
        preview = { from: selected, to: sq, promo: '' };
        setCmd(selected + sq);
        statusEl.textContent = 'Preview ' + selected + sq + ' — ketuk Salin lalu kirim!';
        selected = '';
        render();
        return;
      }
    }
    var r = 8 - Number(sq[1]), c = FILES.indexOf(sq[0]);
    var p = grid[r][c];
    var isOwn = p && ((D.turn === 'w' && p === p.toUpperCase()) || (D.turn === 'b' && p === p.toLowerCase()));
    if (isOwn && legalFrom(sq).length) {
      preview = null; promoEl.className = 'promo';
      selected = selected === sq ? '' : sq;
      render();
    } else {
      selected = '';
      render();
    }
  }

  function render(){
    var grid = parseBoard(D.fen);
    if (preview) applyPreview(grid, preview.from, preview.to, preview.promo);
    var kingCheckSq = D.check && !preview ? findKingSq(grid, D.turn) : '';
    var targets = {};
    if (selected) {
      var lm = legalFrom(selected);
      for (var i = 0; i < lm.length; i++) targets[lm[i][1]] = lm[i][3] ? 'cap' : 'dot';
    }
    boardEl.textContent = '';
    for (var vr = 0; vr < 8; vr++) {
      for (var vc = 0; vc < 8; vc++) {
        var r = flipped ? 7 - vr : vr;
        var c = flipped ? 7 - vc : vc;
        var sq = rcToSq(r, c);
        var cls = 'sq' + (((r + c) % 2) ? ' dark' : '');
        var isLast = preview ? (sq === preview.from || sq === preview.to) : (sq === D.lastFrom || sq === D.lastTo);
        if (isLast) cls += ' last';
        if (sq === selected) cls += ' sel';
        if (sq === kingCheckSq) cls += ' chk';
        if (targets[sq]) cls += ' ' + targets[sq];
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = cls;
        if (vc === 0) {
          var cr = document.createElement('span');
          cr.className = 'coord r';
          cr.textContent = String(8 - r);
          btn.appendChild(cr);
        }
        if (vr === 7) {
          var cf = document.createElement('span');
          cf.className = 'coord f';
          cf.textContent = FILES[c];
          btn.appendChild(cf);
        }
        var piece = grid[r][c];
        if (piece) {
          var sp = document.createElement('span');
          sp.className = 'piece' + (piece === piece.toUpperCase() ? ' w' : '');
          sp.textContent = D.glyphs[piece] || piece;
          btn.appendChild(sp);
        }
        (function(s){
          btn.addEventListener('click', function(){ onTapSquare(s, parseBoard(D.fen)); });
        })(sq);
        boardEl.appendChild(btn);
      }
    }
  }

  promoEl.addEventListener('click', function(e){
    var pr = e.target && e.target.getAttribute('data-p');
    if (!pr || !pendingFrom || !pendingTo) return;
    preview = { from: pendingFrom, to: pendingTo, promo: pr };
    setCmd(pendingFrom + pendingTo + pr);
    statusEl.textContent = 'Preview ' + pendingFrom + pendingTo + pr + ' — ketuk Salin lalu kirim!';
    promoEl.className = 'promo';
    selected = ''; pendingFrom = ''; pendingTo = '';
    render();
  });
  btnCopy.addEventListener('click', function(){ copyText(cmdStr); });
  btnFlip.addEventListener('click', function(){ flipped = !flipped; render(); });
  btnReset.addEventListener('click', function(){
    preview = null; selected = ''; pendingFrom = ''; pendingTo = ''; cmdStr = '';
    promoEl.className = 'promo';
    cmdEl.textContent = 'Ketuk bidak untuk pilih langkah';
    btnCopy.textContent = 'Salin';
    render();
  });
  render();
})();
</script>
</body>
</html>`;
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
    const row = board[r].map((p) => (p ? PIECE_GLYPHS[p] : '.')).join(' ');
    lines.push(`${8 - r} ${row}`);
  }
  lines.push('  a b c d e f g h');
  lines.push(`Giliran: ${turn === 'w' ? 'Putih' : 'Hitam'}`);
  return lines.join('\n');
}

function pushPositionHistory(game, fen) {
  if (!Array.isArray(game.positions)) game.positions = [];
  game.positions.push(fen.split(' ').slice(0, 4).join(' '));
}

async function sendBoardBubble(sock, senderJid, game, statusNote = '') {
  const html = buildChessBoardHtml(game, { statusNote, height: 438 });
  const label = `${statusNote || 'Papan Catur'}\n${formatTextBoard(game.fen)}\nKetik ${config.prefix}catur <langkah> (contoh: ${config.prefix}catur e2e4)`;
  await MB.sendHtmlApp(sock, senderJid, html, {
    title: game.mode === 'ai' ? `${game.engineName || 'Rook-NNUE 3.0'}` : 'Catur PvP',
    label: label.slice(0, 480),
    height: 438,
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

  // Konversi score dari perspektif side-to-move (sebelum AI melangkah) ke perspektif Putih
  const sign = state.turn === 'w' ? 1 : -1;
  if (typeof res.scoreMate === 'number') {
    game.evalMateWhite = res.scoreMate * sign;
    game.evalCpWhite = null;
  } else if (typeof res.scoreCp === 'number') {
    game.evalCpWhite = res.scoreCp * sign;
    game.evalMateWhite = null;
  } else {
    game.evalCpWhite = materialEvalCp(applied.state);
    game.evalMateWhite = null;
  }
  return { ...res, appliedMove: applied.move.uci };
}

const CHESS_COMMANDS = new Set(['catur', 'chess']);

export async function handleChessCommand({ sock, senderJid, m, command, args, pushName }) {
  if (!CHESS_COMMANDS.has(command)) return false;

  const games = loadGames();
  const sub = (args[0] || '').toLowerCase();
  const p = config.prefix || '.';

  try {
    if (!sub || sub === 'help' || sub === 'menu') {
      const active = games[senderJid];
      if (!sub && active && active.fen) {
        await sendBoardBubble(sock, senderJid, active);
        return true;
      }
      await safeReply(
        sock,
        senderJid,
        {
          text:
            `*CATUR ROOK-NNUE 3.0*\n\n` +
            `• *${p}catur start [putih|hitam]* — Mulai game baru vs Rook-NNUE 3.0\n` +
            `• *${p}catur pvp* — Main 2 pemain di chat ini\n` +
            `• *${p}catur e2e4* — Jalankan langkah (promosi: e7e8q)\n` +
            `• *${p}catur board* — Tampilkan ulang papan\n` +
            `• *${p}catur undo* — Batalkan langkah terakhir\n` +
            `• *${p}catur hint* — Minta saran langkah dari Rook-NNUE\n` +
            `• *${p}catur elo <1000-2800|full>* — Atur kekuatan AI\n` +
            `• *${p}catur time <100-3000>* — Waktu pikir AI (ms)\n` +
            `• *${p}catur stop* — Akhiri game aktif`
        },
        m
      );
      return true;
    }

    if (sub === 'start' || sub === 'baru' || sub === 'new') {
      const colorArg = (args[1] || 'putih').toLowerCase();
      const playerColor = ['hitam', 'black', 'b'].includes(colorArg) ? 'b' : 'w';
      const game = {
        mode: 'ai',
        playerColor,
        playerName: pushName || 'Kamu',
        engineName: 'Rook-NNUE 3.0',
        elo: config.chess?.defaultElo || 1800,
        limitStrength: true,
        movetimeMs: config.chess?.defaultMovetimeMs || 500,
        fen: START_FEN,
        moves: [],
        positions: [START_FEN.split(' ').slice(0, 4).join(' ')],
        evalCpWhite: 0,
        evalMateWhite: null,
        updatedAt: Date.now()
      };

      let note = `Game dimulai (${playerColor === 'w' ? 'Putih' : 'Hitam'})`;
      if (playerColor === 'b') {
        await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
        const ai = await performRookReply(game);
        if (ai) note = `Rook-NNUE: ${ai.appliedMove} (${ai.timeMs}ms)`;
      }
      games[senderJid] = game;
      saveGames();
      await sendBoardBubble(sock, senderJid, game, note);
      addDashboardLog('CHESS', `${pushName} mulai catur vs Rook-NNUE (${playerColor})`);
      return true;
    }

    if (sub === 'pvp') {
      const game = {
        mode: 'pvp',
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
      await sendBoardBubble(sock, senderJid, game, 'Mode PvP dimulai — Giliran Putih');
      return true;
    }

    const game = games[senderJid];
    if (!game) {
      await safeReply(sock, senderJid, { text: `Belum ada game aktif. Ketik *${p}catur start* untuk mulai.` }, m);
      return true;
    }

    if (sub === 'board' || sub === 'papan') {
      await sendBoardBubble(sock, senderJid, game);
      return true;
    }

    if (sub === 'stop' || sub === 'reset' || sub === 'end') {
      delete games[senderJid];
      saveGames();
      await safeReply(sock, senderJid, { text: 'Game catur diakhiri.' }, m);
      return true;
    }

    if (sub === 'elo') {
      const val = (args[1] || '').toLowerCase();
      if (val === 'full' || val === 'max') {
        game.limitStrength = false;
        saveGames();
        await safeReply(sock, senderJid, { text: 'Kekuatan Rook-NNUE diatur ke *Full Strength*.' }, m);
      } else {
        const n = parseInt(val, 10);
        if (!Number.isFinite(n) || n < 1000 || n > 2800) {
          await safeReply(sock, senderJid, { text: `Gunakan *${p}catur elo 1000-2800* atau *${p}catur elo full*.` }, m);
          return true;
        }
        game.limitStrength = true;
        game.elo = n;
        saveGames();
        await safeReply(sock, senderJid, { text: `Kekuatan Rook-NNUE diatur ke *${n} Elo*.` }, m);
      }
      return true;
    }

    if (sub === 'time' || sub === 'waktu') {
      const n = parseInt(args[1], 10);
      if (!Number.isFinite(n) || n < 100 || n > 3000) {
        await safeReply(sock, senderJid, { text: `Gunakan *${p}catur time 100-3000* (dalam ms).` }, m);
        return true;
      }
      game.movetimeMs = n;
      saveGames();
      await safeReply(sock, senderJid, { text: `Waktu pikir AI diatur ke *${n} ms*.` }, m);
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
      game.updatedAt = Date.now();
      saveGames();
      await sendBoardBubble(sock, senderJid, game, `Undo ${steps} langkah`);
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
      await safeReply(
        sock,
        senderJid,
        { text: res.bestmove ? `Saran *Rook-NNUE 3.0*: \`${res.bestmove}\` (${res.timeMs}ms)` : 'Tidak ada langkah legal.' },
        m
      );
      return true;
    }

    // Parse langkah seperti "e2e4", "e2 e4", atau "e7e8q"
    let rawMove = sub;
    if (/^[a-h][1-8]$/.test(sub) && /^[a-h][1-8][nbrq]?$/i.test(args[1] || '')) {
      rawMove = `${sub}${args[1]}`.toLowerCase();
    }
    if (!MOVE_UCI_RE.test(rawMove)) {
      await safeReply(sock, senderJid, { text: `Format langkah tidak dikenali. Contoh: *${p}catur e2e4*` }, m);
      return true;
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
    if (!afterPlayer.over && game.mode === 'ai') {
      await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
      const ai = await performRookReply(game);
      if (ai) {
        const afterAi = getGameStatus(game.fen, game.positions);
        note = `${applied.move.uci} → ${ai.appliedMove} (${ai.timeMs}ms)${afterAi.check && !afterAi.over ? ' SKAK!' : ''}`;
      }
    } else if (afterPlayer.check && !afterPlayer.over) {
      note = `${applied.move.uci} (SKAK!)`;
    }

    saveGames();
    await sendBoardBubble(sock, senderJid, game, note);
    return true;
  } catch (err) {
    await safeReply(sock, senderJid, { text: `✖ Catur: ${err?.message || err}` }, m);
    return true;
  }
}
