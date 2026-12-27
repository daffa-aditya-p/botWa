import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { MB } from '@rexxhayanasi/elaina-baileys';
import { config } from '../config.js';
import { safeReply } from './antiBan.js';
import { addDashboardLog } from './dashboard.js';
import { isSafePublicUrl } from '../src/agent/guard.ts';
import { performMultiSourceWebSearch } from '../src/agent/tools.ts';

const MAX_TOKENS = 100;
const MAX_CACHE_ENTRIES = 20;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 120 * 1024;
const MAX_REDIRECT_HOPS = 4;
const PAGE_CACHE_TTL_MS = 90_000;
const FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_WS_CONNECTIONS = 10;
const DEFAULT_OPEN_COOLDOWN_MS = 8_000;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const tokenStore = new Map();
const pageCache = new Map();
const userOpenCooldown = new Map();

function pruneTokens() {
  const now = Date.now();
  for (const [token, entry] of tokenStore.entries()) {
    if (entry.expiresAt <= now) tokenStore.delete(token);
  }
  while (tokenStore.size >= MAX_TOKENS) {
    const oldest = tokenStore.keys().next().value;
    if (!oldest) break;
    tokenStore.delete(oldest);
  }
}

export function issueBrowserToken(ttlMs = config.browser?.tokenTtlMs || DEFAULT_TOKEN_TTL_MS) {
  pruneTokens();
  const token = crypto.randomBytes(18).toString('base64url');
  tokenStore.set(token, { expiresAt: Date.now() + ttlMs });
  return token;
}

export function verifyBrowserToken(token) {
  if (!token || typeof token !== 'string') return false;
  const entry = tokenStore.get(token);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    tokenStore.delete(token);
    return false;
  }
  return true;
}

export function isPrivateOrReservedIp(ip = '') {
  const clean = String(ip).trim().toLowerCase().split('%')[0];
  if (!clean) return true;
  if (
    clean === '::1' ||
    clean === '::' ||
    clean === '0:0:0:0:0:0:0:1' ||
    clean === '0:0:0:0:0:0:0:0' ||
    clean.startsWith('fe80:') ||
    clean.startsWith('fc') ||
    clean.startsWith('fd')
  ) {
    return true;
  }
  const v4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split('.').map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

async function assertSafeUrlWithDns(rawUrl) {
  const baseCheck = isSafePublicUrl(rawUrl);
  if (!baseCheck.safe || !baseCheck.url) {
    return { safe: false, reason: baseCheck.reason || 'URL tidak diizinkan.' };
  }
  const hostname = baseCheck.url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      return { safe: false, reason: 'Akses ke IP privat/lokal diblokir.' };
    }
    return { safe: true, url: baseCheck.url };
  }
  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
      return { safe: false, reason: 'Domain mengarah ke alamat IP privat/internal.' };
    }
  } catch {
    return { safe: false, reason: `Domain "${hostname}" tidak dapat di-resolve.` };
  }
  return { safe: true, url: baseCheck.url };
}

export function normalizeOpenInput(rawInput = '') {
  const trimmed = String(rawInput || '').trim().slice(0, 2000);
  if (!trimmed) return { kind: 'empty', value: '' };

  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: 'url', value: trimmed };
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(trimmed) && !/\s/.test(trimmed)) {
    return { kind: 'url', value: `https://${trimmed}` };
  }
  return { kind: 'search', value: trimmed };
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(html = '') {
  return decodeHtmlEntities(String(html).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaTag(html, attrValue) {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${attrValue}["'][^>]+content=["']([^"']*)["'][^>]*>|<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${attrValue}["'][^>]*>`,
    'i'
  );
  const m = html.match(re);
  return m ? decodeHtmlEntities(m[1] || m[2] || '').trim() : '';
}

function extractYoutubeVideoId(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  if (host === 'youtu.be') {
    const id = urlObj.pathname.split('/').filter(Boolean)[0] || '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    const v = urlObj.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const match = urlObj.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    if (match) return match[1];
  }
  return '';
}

async function readStreamWithLimit(response, maxBytes, { allowTruncate = false } = {}) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (!allowTruncate && Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length <= maxBytes) return buf;
    return allowTruncate ? buf.subarray(0, maxBytes) : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      if (total + chunk.byteLength > maxBytes) {
        if (allowTruncate) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(chunk.subarray(0, remain));
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        return null;
      }
      total += chunk.byteLength;
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function safeFetchWithRedirects(rawUrl, { accept = 'text/html,*/*;q=0.8', dnsCheck = assertSafeUrlWithDns } = {}) {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const check = await dnsCheck(currentUrl);
    if (!check.safe) {
      throw new Error(check.reason || 'URL diblokir oleh kebijakan keamanan.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept': accept,
          'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
        }
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) throw new Error(`Redirect tanpa lokasi (HTTP ${res.status}).`);
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { res, finalUrl: currentUrl };
  }
  throw new Error('Terlalu banyak redirect.');
}

async function safeFetchImageDataUri(rawImgUrl, baseUrl, dnsCheck = assertSafeUrlWithDns) {
  if (!rawImgUrl) return '';
  let resolved;
  try {
    resolved = new URL(rawImgUrl, baseUrl).toString();
  } catch {
    return '';
  }
  try {
    const maxImg = config.browser?.maxImageBytes || MAX_IMAGE_BYTES;
    const { res } = await safeFetchWithRedirects(resolved, { accept: 'image/webp,image/jpeg,image/png,image/gif,*/*;q=0.5', dnsCheck });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return '';
    }
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(mime)) return '';
    const buf = await readStreamWithLimit(res, maxImg);
    if (!buf || !buf.length) return '';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

export function parseHtmlToReaderView(html, finalUrl) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title =
    extractMetaTag(html, 'og:title') ||
    (titleMatch ? stripTags(titleMatch[1]) : '') ||
    finalUrl;
  const siteName = extractMetaTag(html, 'og:site_name') || new URL(finalUrl).hostname;
  const description =
    extractMetaTag(html, 'og:description') ||
    extractMetaTag(html, 'description') ||
    '';
  const imageUrl = extractMetaTag(html, 'og:image') || extractMetaTag(html, 'twitter:image') || '';

  // Kumpulkan tautan penting sebelum strip nav/footer agar halaman navigasi tetap interaktif
  const links = [];
  const seenUrls = new Set([finalUrl]);
  for (const m of html.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (links.length >= 16) break;
    const rawHref = decodeHtmlEntities(m[1]).trim();
    if (!rawHref || /^(javascript|mailto|tel|data):/i.test(rawHref)) continue;
    let absUrl;
    try {
      absUrl = new URL(rawHref, finalUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absUrl) || seenUrls.has(absUrl)) continue;
    const label = stripTags(m[2]).slice(0, 72);
    if (label.length < 2) continue;
    seenUrls.add(absUrl);
    links.push({ label, url: absUrl });
  }

  // Bersihkan elemen non-konten (termasuk tag yang terpotong saat truncating HTML besar)
  const cleaned = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<script\b[\s\S]*$/i, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<style\b[\s\S]*$/i, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<svg\b[\s\S]*$/i, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!--[\s\S]*$/g, ' ');

  const blocks = [];
  const seenText = new Set();
  for (const m of cleaned.matchAll(/<(h1|h2|h3|p|li|blockquote)[^>]*>([\s\S]*?)<\/\1>/gi)) {
    if (blocks.length >= 24) break;
    const tag = m[1].toLowerCase();
    const text = stripTags(m[2]);
    if (text.length < 10) continue;
    const key = text.toLowerCase().slice(0, 80);
    if (seenText.has(key)) continue;
    seenText.add(key);
    blocks.push({
      type: tag.startsWith('h') ? 'heading' : tag === 'li' ? 'item' : tag === 'blockquote' ? 'quote' : 'text',
      text: text.slice(0, 420)
    });
  }

  return {
    kind: 'page',
    url: finalUrl,
    siteName: siteName.slice(0, 60),
    title: title.slice(0, 140),
    description: description.slice(0, 320),
    rawImageUrl: imageUrl,
    imageDataUri: '',
    blocks,
    links,
    notice: ''
  };
}

function getCachedPage(key) {
  const entry = pageCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    pageCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedPage(key, data) {
  while (pageCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = pageCache.keys().next().value;
    if (!oldest) break;
    pageCache.delete(oldest);
  }
  pageCache.set(key, { expiresAt: Date.now() + PAGE_CACHE_TTL_MS, data });
}

export async function fetchBrowserPage(rawInput, { dnsCheck = assertSafeUrlWithDns } = {}) {
  const normalized = normalizeOpenInput(rawInput);
  if (normalized.kind === 'empty') {
    throw new Error('Masukkan URL atau kata kunci pencarian.');
  }

  const cacheKey = `${normalized.kind}:${normalized.value}`;
  const cached = getCachedPage(cacheKey);
  if (cached) return { ...cached, cached: true };

  // Mode pencarian jika input bukan URL
  if (normalized.kind === 'search') {
    const searchRes = await performMultiSourceWebSearch(
      normalized.value,
      config.agent?.apiKey?.startsWith('gsk_') ? '' : config.agent?.apiKey,
      8
    );
    const view = {
      kind: 'search',
      url: `search://${normalized.value}`,
      siteName: 'Pencarian Web',
      title: `Hasil: ${normalized.value}`,
      description: searchRes.summary ? searchRes.summary.slice(0, 360) : `Ditemukan ${searchRes.results.length} hasil (${searchRes.source}).`,
      imageDataUri: '',
      blocks: searchRes.summary
        ? [{ type: 'text', text: searchRes.summary.slice(0, 800) }]
        : searchRes.results.map((r) => ({ type: 'item', text: `${r.title}${r.snippet ? ' — ' + r.snippet : ''}` })),
      links: searchRes.results.map((r) => ({ label: r.title.slice(0, 72), url: r.url })),
      notice: searchRes.ok ? '' : (searchRes.error || 'Tidak ada hasil ditemukan.'),
      fetchedAt: Date.now()
    };
    if (searchRes.ok) {
      setCachedPage(cacheKey, view);
    }
    return view;
  }

  const check = await dnsCheck(normalized.value);
  if (!check.safe || !check.url) {
    throw new Error(check.reason || 'URL tidak diizinkan.');
  }

  // Mode khusus YouTube video (oEmbed ringan + thumbnail data URI)
  const ytId = extractYoutubeVideoId(check.url);
  if (ytId) {
    const watchUrl = `https://www.youtube.com/watch?v=${ytId}`;
    try {
      const { res } = await safeFetchWithRedirects(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
        { accept: 'application/json', dnsCheck }
      );
      if (res.ok) {
        const metaBuf = await readStreamWithLimit(res, 64 * 1024);
        const meta = metaBuf ? JSON.parse(metaBuf.toString('utf8')) : {};
        const thumbUri = await safeFetchImageDataUri(meta.thumbnail_url, watchUrl, dnsCheck);
        const view = {
          kind: 'youtube_video',
          url: watchUrl,
          siteName: 'YouTube',
          title: String(meta.title || 'Video YouTube').slice(0, 140),
          description: `Channel: ${meta.author_name || '-'}`,
          imageDataUri: thumbUri,
          blocks: [
            { type: 'text', text: `Video oleh ${meta.author_name || '-'}. WebView WhatsApp memblokir iframe & streaming eksternal, jadi thumbnail & detail dimuat lewat WebSocket.` }
          ],
          links: [
            ...(meta.author_url ? [{ label: `Channel: ${meta.author_name}`, url: meta.author_url }] : []),
            { label: 'Beranda YouTube', url: 'https://m.youtube.com' }
          ],
          notice: 'Untuk memutar video penuh, ketuk tombol "Buka di YouTube".',
          fetchedAt: Date.now()
        };
        setCachedPage(cacheKey, view);
        return view;
      }
      await res.body?.cancel().catch(() => {});
    } catch {
      // Lanjut fallback HTML parser biasa
    }
  }

  const { res, finalUrl } = await safeFetchWithRedirects(normalized.value, { dnsCheck });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Halaman mengembalikan HTTP ${res.status}.`);
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (ALLOWED_IMAGE_TYPES.has(contentType.split(';')[0].trim())) {
    const maxImg = config.browser?.maxImageBytes || MAX_IMAGE_BYTES;
    const imgBuf = await readStreamWithLimit(res, maxImg);
    if (!imgBuf) throw new Error('Ukuran gambar melebihi batas aman.');
    const mime = contentType.split(';')[0].trim();
    const view = {
      kind: 'image',
      url: finalUrl,
      siteName: new URL(finalUrl).hostname,
      title: pathBasenameFromUrl(finalUrl),
      description: `Gambar (${(imgBuf.length / 1024).toFixed(1)} KB)`,
      imageDataUri: `data:${mime};base64,${imgBuf.toString('base64')}`,
      blocks: [],
      links: [],
      notice: '',
      fetchedAt: Date.now()
    };
    setCachedPage(cacheKey, view);
    return view;
  }

  const buf = await readStreamWithLimit(res, MAX_HTML_BYTES, { allowTruncate: true });
  const html = buf ? buf.toString('utf8') : '';
  if (!html) {
    throw new Error('Isi halaman kosong.');
  }

  let view;
  if (contentType.includes('application/json') || contentType.startsWith('text/plain')) {
    view = {
      kind: 'text',
      url: finalUrl,
      siteName: new URL(finalUrl).hostname,
      title: pathBasenameFromUrl(finalUrl),
      description: '',
      imageDataUri: '',
      blocks: [{ type: 'text', text: html.slice(0, 2000) }],
      links: [],
      notice: '',
      fetchedAt: Date.now()
    };
  } else {
    view = parseHtmlToReaderView(html, finalUrl);
    if (view.rawImageUrl) {
      view.imageDataUri = await safeFetchImageDataUri(view.rawImageUrl, finalUrl, dnsCheck);
    }
    delete view.rawImageUrl;

    if (/(?:^|\.)youtube\.com$/i.test(new URL(finalUrl).hostname) && !view.blocks.length) {
      view.notice = 'YouTube memakai aplikasi SPA berat; ketik kata kunci pencarian atau paste link video untuk preview thumbnail & channel.';
    }
  }

  view.fetchedAt = Date.now();
  setCachedPage(cacheKey, view);
  return view;
}

function pathBasenameFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    return seg ? decodeURIComponent(seg).slice(0, 80) : u.hostname;
  } catch {
    return urlStr.slice(0, 80);
  }
}

function safeJsonForInlineScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Membangun HTML Mini Browser ringan untuk dirender di dalam bubble chat Android WhatsApp.
 * Komunikasi live memakai WebSocket (wss://) karena fetch/XHR/iframe diblokir oleh WebView WA.
 */
export function buildMiniBrowserHtml({ initialPage, wsUrl, token, height = 460, liveWs = false }) {
  const safeData = safeJsonForInlineScript({
    initialPage,
    wsUrl: liveWs ? wsUrl : '',
    token: liveWs ? token : '',
    liveWs: Boolean(liveWs),
    prefix: config.prefix || '.'
  });

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: ${height}px;
    overflow: hidden;
    background: #0d0f12;
    color: #eef1f4;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 13px;
  }
  .shell {
    display: flex;
    flex-direction: column;
    height: ${height}px;
    width: 100%;
    border: 1px solid #262a33;
    border-radius: 12px;
    overflow: hidden;
    background: #0d0f12;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px;
    background: #15181e;
    border-bottom: 1px solid #262a33;
    flex-shrink: 0;
  }
  .btn {
    border: 1px solid #2f3542;
    background: #1d222b;
    color: #e4e7ec;
    border-radius: 8px;
    min-width: 30px;
    height: 30px;
    padding: 0 8px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .btn:disabled { opacity: 0.4; }
  .log-toggle {
    border: 1px solid #2f3542;
    background: #1a1f28;
    color: #9aa3b2;
    border-radius: 5px;
    padding: 1px 6px;
    font-size: 9px;
    cursor: pointer;
    margin-left: 6px;
  }
  .diag-log {
    display: none;
    max-height: 115px;
    overflow-y: auto;
    background: #090b0e;
    border-bottom: 1px solid #262a33;
    padding: 6px 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10px;
    line-height: 1.35;
    color: #fca5a5;
    white-space: pre-wrap;
    word-break: break-all;
    flex-shrink: 0;
    user-select: text;
    -webkit-user-select: text;
  }
  .diag-log.show { display: block; }
  .url-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid #2f3542;
    background: #0d0f12;
    color: #f3f4f6;
    font-size: 12px;
  }
  .status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 10px;
    background: #12151a;
    border-bottom: 1px solid #1f232b;
    font-size: 10px;
    color: #9aa3b2;
    flex-shrink: 0;
  }
  .dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    margin-right: 5px;
    background: #f59e0b;
    vertical-align: middle;
  }
  .dot.ok { background: #10b981; }
  .dot.err { background: #ef4444; }
  .view {
    flex: 1;
    overflow-y: auto;
    padding: 12px;
    line-height: 1.5;
  }
  .site { font-size: 11px; color: #38bdf8; margin-bottom: 3px; word-break: break-all; }
  .title { font-size: 16px; font-weight: 700; color: #f8fafc; margin-bottom: 8px; line-height: 1.3; }
  .desc { font-size: 12px; color: #cbd5e1; margin-bottom: 10px; }
  .notice {
    font-size: 11px;
    color: #fcd34d;
    background: #27200f;
    border: 1px solid #594418;
    border-radius: 8px;
    padding: 7px 9px;
    margin-bottom: 10px;
  }
  .hero {
    width: 100%;
    max-height: 185px;
    object-fit: cover;
    border-radius: 8px;
    margin-bottom: 10px;
    border: 1px solid #262a33;
    display: block;
  }
  .ext-link {
    display: inline-block;
    background: #2563eb;
    color: #ffffff;
    text-decoration: none;
    padding: 7px 11px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 600;
    margin-bottom: 12px;
  }
  .blk-h { font-size: 13px; font-weight: 700; color: #f1f5f9; margin: 10px 0 4px; }
  .blk-p { font-size: 12px; color: #cbd5e1; margin-bottom: 7px; word-break: break-word; }
  .blk-li { font-size: 12px; color: #cbd5e1; margin: 0 0 5px 14px; }
  .blk-q {
    font-size: 12px;
    color: #94a3b8;
    border-left: 2px solid #38bdf8;
    padding-left: 8px;
    margin: 6px 0;
  }
  .cmd-box {
    display: none;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    background: #131c2b;
    border-bottom: 1px solid #263854;
    font-size: 11px;
    color: #dbeafe;
    flex-shrink: 0;
  }
  .cmd-box.show { display: flex; }
  .cmd-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10px;
  }
  .cmd-action {
    border: 1px solid #3b82f6;
    background: #2563eb;
    color: #ffffff;
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 10px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    flex-shrink: 0;
  }
  .cmd-action.alt {
    background: #1d222b;
    border-color: #374151;
    color: #e5e7eb;
  }
  .links-title {
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px solid #262a33;
    font-size: 11px;
    font-weight: 700;
    color: #94a3b8;
    margin-bottom: 6px;
  }
  .link-btn {
    display: block;
    width: 100%;
    text-align: left;
    background: #171b22;
    color: #7dd3fc;
    border: 1px solid #262c38;
    border-radius: 8px;
    padding: 7px 9px;
    margin-bottom: 5px;
    font-size: 12px;
    cursor: pointer;
    word-break: break-word;
  }
</style>
</head>
<body>
<div class="shell">
  <form class="bar" id="navForm">
    <button type="button" class="btn" id="btnBack" title="Kembali">&larr;</button>
    <button type="button" class="btn" id="btnFwd" title="Maju">&rarr;</button>
    <button type="button" class="btn" id="btnReload" title="Muat ulang">&#8635;</button>
    <input type="text" class="url-input" id="urlInput" placeholder="Ketik URL atau cari..." autocomplete="off">
    <button type="submit" class="btn">Go</button>
  </form>
  <div class="status">
    <span><span class="dot" id="wsDot"></span><span id="wsLabel">${liveWs ? 'WS menghubungkan...' : 'Reader Mode'}</span></span>
    <span><span id="pageMeta">Ready</span><button type="button" class="log-toggle" id="btnLog">Log</button></span>
  </div>
  <div class="cmd-box" id="cmdBox">
    <span class="cmd-text" id="cmdText"></span>
    <a class="cmd-action alt" id="cmdOpen" href="#" target="_blank" rel="noopener noreferrer">Buka</a>
    <button type="button" class="cmd-action" id="cmdCopy">Salin</button>
  </div>
  <pre class="diag-log" id="diagLog"></pre>
  <div class="view" id="view"></div>
</div>
<script>
(function () {
  var BOOT = ${safeData};
  var historyStack = [BOOT.initialPage];
  var historyIdx = 0;
  var ws = null;
  var wsReady = false;
  var retries = 0;
  var maxRetries = 4;

  var viewEl = document.getElementById('view');
  var inputEl = document.getElementById('urlInput');
  var btnBack = document.getElementById('btnBack');
  var btnFwd = document.getElementById('btnFwd');
  var btnReload = document.getElementById('btnReload');
  var wsDot = document.getElementById('wsDot');
  var wsLabel = document.getElementById('wsLabel');
  var pageMeta = document.getElementById('pageMeta');
  var diagLogEl = document.getElementById('diagLog');
  var btnLog = document.getElementById('btnLog');
  var cmdBox = document.getElementById('cmdBox');
  var cmdText = document.getElementById('cmdText');
  var cmdOpen = document.getElementById('cmdOpen');
  var cmdCopy = document.getElementById('cmdCopy');
  var diagLines = [];
  var tStart = Date.now();
  var activeCmd = '';

  function copyText(str) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(str).then(function () {
        cmdCopy.textContent = 'Tersalin';
      }).catch(function () {
        fallbackCopy(str);
      });
      return;
    }
    fallbackCopy(str);
  }

  function fallbackCopy(str) {
    try {
      var ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      cmdCopy.textContent = 'Tersalin';
    } catch (e) {
      cmdCopy.textContent = 'Select';
    }
  }

  function showCommandBar(target) {
    var clean = String(target || '').trim();
    if (!clean) return;
    activeCmd = (BOOT.prefix || '.') + 'openlink ' + clean;
    cmdText.textContent = activeCmd;
    cmdCopy.textContent = 'Salin';
    if (/^https?:\\/\\//i.test(clean)) {
      cmdOpen.href = clean;
      cmdOpen.style.display = 'inline-block';
    } else {
      cmdOpen.style.display = 'none';
    }
    cmdBox.className = 'cmd-box show';
  }

  cmdCopy.addEventListener('click', function () {
    if (activeCmd) copyText(activeCmd);
  });

  function addLog(msg, autoShow) {
    var sec = ((Date.now() - tStart) / 1000).toFixed(1);
    diagLines.push('[' + sec + 's] ' + msg);
    if (diagLines.length > 30) diagLines.shift();
    diagLogEl.textContent = diagLines.join('\\n');
    diagLogEl.scrollTop = diagLogEl.scrollHeight;
    if (autoShow) diagLogEl.className = 'diag-log show';
  }

  btnLog.addEventListener('click', function () {
    diagLogEl.className = diagLogEl.className.indexOf('show') === -1 ? 'diag-log show' : 'diag-log';
  });

  window.addEventListener('error', function (e) {
    addLog('WINERR: ' + (e.message || e.type), true);
  });
  window.addEventListener('unhandledrejection', function (e) {
    addLog('REJECT: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)), true);
  });
  document.addEventListener('securitypolicyviolation', function (e) {
    var uri = String(e.blockedURI || '?').replace(/token=[^&\\s]+/gi, 'token=***');
    addLog('CSP: ' + (e.effectiveDirective || e.violatedDirective) + ' blocked ' + uri, true);
    if (e.originalPolicy) addLog('POLICY: ' + String(e.originalPolicy).slice(0, 260), true);
  });

  addLog('env online=' + navigator.onLine + ' ws=' + (typeof WebSocket) + ' origin=' + (window.origin || '-') + ' href=' + String(location.href).slice(0, 48));
  addLog('vis=' + document.visibilityState + ' ua=' + String(navigator.userAgent || '').slice(0, 64));

  function setStatus(state, text) {
    wsDot.className = 'dot' + (state === 'ok' ? ' ok' : state === 'err' ? ' err' : '');
    wsLabel.textContent = text;
  }

  function updateNavButtons() {
    btnBack.disabled = historyIdx <= 0;
    btnFwd.disabled = historyIdx >= historyStack.length - 1;
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function renderPage(page) {
    inputEl.value = page.url && page.url.indexOf('search://') === 0 ? page.url.slice(9) : (page.url || '');
    viewEl.textContent = '';
    updateNavButtons();

    if (page.siteName) viewEl.appendChild(el('div', 'site', page.siteName));
    if (page.title) viewEl.appendChild(el('div', 'title', page.title));

    if (page.imageDataUri && /^data:image\\/(jpeg|png|webp|gif);base64,/i.test(page.imageDataUri)) {
      var img = document.createElement('img');
      img.className = 'hero';
      img.src = page.imageDataUri;
      img.alt = page.title || 'preview';
      viewEl.appendChild(img);
    }

    if (page.url && /^https?:\\/\\//i.test(page.url)) {
      var a = document.createElement('a');
      a.className = 'ext-link';
      a.href = page.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = page.kind === 'youtube_video' ? 'Buka di YouTube' : 'Buka di Browser HP';
      viewEl.appendChild(a);
    }

    if (page.notice) viewEl.appendChild(el('div', 'notice', page.notice));
    if (page.description) viewEl.appendChild(el('div', 'desc', page.description));

    var blocks = Array.isArray(page.blocks) ? page.blocks : [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (!b || !b.text) continue;
      if (b.type === 'heading') viewEl.appendChild(el('div', 'blk-h', b.text));
      else if (b.type === 'item') viewEl.appendChild(el('div', 'blk-li', '• ' + b.text));
      else if (b.type === 'quote') viewEl.appendChild(el('div', 'blk-q', b.text));
      else viewEl.appendChild(el('div', 'blk-p', b.text));
    }

    var links = Array.isArray(page.links) ? page.links : [];
    if (links.length) {
      viewEl.appendChild(el('div', 'links-title', 'Tautan di Halaman (' + links.length + ')'));
      for (var j = 0; j < links.length; j++) {
        (function (lk) {
          var btn = el('button', 'link-btn', lk.label || lk.url);
          btn.type = 'button';
          btn.onclick = function () { navigateTo(lk.url); };
          viewEl.appendChild(btn);
        })(links[j]);
      }
    }

    viewEl.scrollTop = 0;
    pageMeta.textContent = page.cached ? 'Cached' : 'Loaded';
  }

  var tokenExpired = false;
  var reconnectTimer = null;

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function connectWs() {
    if (tokenExpired) {
      addLog('skip connect: tokenExpired=true');
      return;
    }
    if (document.hidden) {
      addLog('skip connect: document.hidden=true');
      return;
    }
    if (!BOOT.wsUrl) {
      setStatus('err', 'WS URL kosong');
      addLog('err: BOOT.wsUrl kosong', true);
      return;
    }
    clearReconnectTimer();
    var wsAttemptAt = Date.now();
    try {
      setStatus('', 'WS menghubungkan...');
      var sep = BOOT.wsUrl.indexOf('?') === -1 ? '?' : '&';
      addLog('connect try=' + (retries + 1) + ' url=' + BOOT.wsUrl + sep + 'token=***');
      ws = new WebSocket(BOOT.wsUrl + sep + 'token=' + encodeURIComponent(BOOT.token));
      ws.onopen = function () {
        wsReady = true;
        retries = 0;
        setStatus('ok', 'WS LIVE');
        addLog('onopen ok in ' + (Date.now() - wsAttemptAt) + 'ms');
      };
      ws.onmessage = function (ev) {
        try {
          var msg = JSON.parse(ev.data);
          if (msg.type === 'ready') {
            addLog('recv ready');
          } else if (msg.type === 'page' && msg.data) {
            if (msg.mode === 'replace') {
              historyStack[historyIdx] = msg.data;
            } else {
              historyStack = historyStack.slice(0, historyIdx + 1);
              historyStack.push(msg.data);
              if (historyStack.length > 10) {
                historyStack.shift();
              } else {
                historyIdx++;
              }
            }
            renderPage(msg.data);
          } else if (msg.type === 'error') {
            pageMeta.textContent = 'Error';
            addLog('srv err: ' + (msg.error || '?'), true);
            viewEl.insertBefore(el('div', 'notice', msg.error || 'Gagal memuat halaman.'), viewEl.firstChild);
          }
        } catch (e) {
          addLog('msg parse err: ' + e.message, true);
        }
      };
      ws.onclose = function (ev) {
        wsReady = false;
        var code = ev && typeof ev.code === 'number' ? ev.code : 0;
        var reason = ev && ev.reason ? String(ev.reason) : '';
        var clean = ev && typeof ev.wasClean === 'boolean' ? ev.wasClean : '?';
        addLog('onclose code=' + code + ' clean=' + clean + ' reason=' + (reason || '-') + ' dt=' + (Date.now() - wsAttemptAt) + 'ms', code !== 1000);
        if (code === 1008) {
          tokenExpired = true;
          setStatus('err', 'Sesi habis, kirim .openlink lagi');
          return;
        }
        if (document.hidden) {
          setStatus('', 'WS jeda');
          return;
        }
        if (retries < maxRetries) {
          retries++;
          setStatus('', 'Reconnect ' + retries + '/' + maxRetries + (code ? ' (' + code + ')' : '') + '...');
          reconnectTimer = setTimeout(connectWs, 2000 * retries);
        } else {
          setStatus('err', 'WS offline' + (code ? ' (code ' + code + ')' : ''));
        }
      };
      ws.onerror = function (ev) {
        var rs = ws ? ws.readyState : '?';
        addLog('onerror rs=' + rs + ' online=' + navigator.onLine + ' type=' + (ev && ev.type ? ev.type : '?') + ' dt=' + (Date.now() - wsAttemptAt) + 'ms', true);
        setStatus('err', 'WS gagal' + (retries < maxRetries ? ' (retry...)' : ''));
      };
    } catch (e) {
      addLog('ctor err: ' + (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : String(e)), true);
      setStatus('err', 'WS error');
    }
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      clearReconnectTimer();
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
        try { ws.close(1000, 'hidden'); } catch (e) {}
      }
    } else if (!tokenExpired && !wsReady) {
      retries = 0;
      connectWs();
    }
  });

  function navigateTo(target, mode) {
    var val = String(target || '').trim();
    if (!val) return;
    if (!BOOT.liveWs) {
      showCommandBar(val);
      pageMeta.textContent = 'Salin cmd';
      return;
    }
    if (!wsReady || !ws) {
      showCommandBar(val);
      viewEl.insertBefore(el('div', 'notice', 'Koneksi live diblokir WebView WA. Ketuk "Buka" atau salin perintah di atas.'), viewEl.firstChild);
      return;
    }
    pageMeta.textContent = 'Memuat...';
    ws.send(JSON.stringify({ type: 'navigate', target: val, mode: mode || 'push' }));
  }

  document.getElementById('navForm').addEventListener('submit', function (e) {
    e.preventDefault();
    navigateTo(inputEl.value, 'push');
  });
  btnBack.addEventListener('click', function () {
    if (historyIdx > 0) {
      historyIdx--;
      renderPage(historyStack[historyIdx]);
    }
  });
  btnFwd.addEventListener('click', function () {
    if (historyIdx < historyStack.length - 1) {
      historyIdx++;
      renderPage(historyStack[historyIdx]);
    }
  });
  btnReload.addEventListener('click', function () {
    var cur = historyStack[historyIdx];
    if (cur && cur.url) navigateTo(cur.url.indexOf('search://') === 0 ? cur.url.slice(9) : cur.url, 'replace');
  });

  renderPage(BOOT.initialPage);
  if (BOOT.liveWs) {
    connectWs();
  } else {
    setStatus('ok', 'Reader Mode');
    addLog('mode=reader (liveWs disabled: CSP connect-src none di WebView WA)');
  }
})();
</script>
</body>
</html>`;
}

/**
 * Pasang WebSocketServer ringan di HTTP server Express yang sudah ada (path: /ws/browser).
 * Tanpa port baru, tanpa browser headless (hemat RAM di Termux).
 */
export function attachBrowserWebSocket(server, { path = '/ws/browser', fetchPageFn = fetchBrowserPage, noServer = false } = {}) {
  const maxConnections = config.browser?.maxConnections || DEFAULT_MAX_WS_CONNECTIONS;
  const wss = new WebSocketServer(
    noServer
      ? { noServer: true, maxPayload: 8 * 1024 }
      : { server, path, maxPayload: 8 * 1024 }
  );

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {}
    }
  }, 45_000);
  if (heartbeat.unref) heartbeat.unref();

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});

    if (wss.clients.size > maxConnections) {
      ws.close(1013, 'Server busy');
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      ws.close(1008, 'Bad request');
      return;
    }

    const token = reqUrl.searchParams.get('token') || '';
    if (!verifyBrowserToken(token)) {
      addDashboardLog('BROWSER', `WS ditolak (token tidak valid) origin=${req.headers.origin || '-'}`);
      ws.close(1008, 'Invalid or expired token');
      return;
    }

    addDashboardLog('BROWSER', `WS terhubung origin=${req.headers.origin || '-'}`);
    let lastNavAt = 0;
    ws.send(JSON.stringify({ type: 'ready' }));

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        ws.send(JSON.stringify({ type: 'error', error: 'Format pesan tidak valid.' }));
        return;
      }

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }

      if (msg.type === 'navigate' || msg.type === 'search') {
        const now = Date.now();
        if (now - lastNavAt < 900) {
          ws.send(JSON.stringify({ type: 'error', error: 'Tunggu sebentar sebelum membuka tautan berikutnya.' }));
          return;
        }
        lastNavAt = now;

        const target = String(msg.target || msg.url || msg.query || '').trim();
        if (!target) {
          ws.send(JSON.stringify({ type: 'error', error: 'URL atau kata kunci kosong.' }));
          return;
        }

        try {
          const page = await fetchPageFn(target);
          ws.send(JSON.stringify({ type: 'page', mode: msg.mode === 'replace' ? 'replace' : 'push', data: page }));
        } catch (err) {
          ws.send(JSON.stringify({ type: 'error', error: err?.message || 'Gagal memuat halaman.' }));
        }
      }
    });
  });

  if (server) {
    server.on('close', () => {
      clearInterval(heartbeat);
      try {
        wss.close();
      } catch {}
    });
  }

  return wss;
}

const BROWSER_COMMANDS = new Set(['openlink', 'browse', 'web']);

/**
 * Handler command .openlink <url/kata kunci> (alias: .browse, .web).
 * Mengirim Mini App HTML+JS interaktif ke dalam bubble WhatsApp Android terhubung via WebSocket.
 */
export async function handleMiniBrowserCommand({ sock, senderJid, m, command, args, pushName }) {
  if (!BROWSER_COMMANDS.has(command)) return false;

  if (config.browser?.enabled === false) {
    await safeReply(sock, senderJid, { text: '⚠️ Fitur *.openlink* sedang dinonaktifkan.' }, m);
    return true;
  }

  const rawInput = args.join(' ').trim();
  if (!rawInput) {
    await safeReply(
      sock,
      senderJid,
      {
        text:
          `🌐 *IN-BUBBLE MINI BROWSER (.openlink)*\n\n` +
          `Membuka halaman web interaktif langsung di dalam bubble chat WhatsApp Android via WebSocket.\n\n` +
          `*Contoh:*\n` +
          `• *${config.prefix}openlink https://youtube.com*\n` +
          `• *${config.prefix}openlink https://id.wikipedia.org/wiki/Indonesia*\n` +
          `• *${config.prefix}openlink berita teknologi hari ini*\n\n` +
          `_Catatan: WhatsApp Web/Desktop hanya menampilkan teks ringkasan fallback._`
      },
      m
    );
    return true;
  }

  const cooldownMs = config.browser?.cooldownMs || DEFAULT_OPEN_COOLDOWN_MS;
  const now = Date.now();
  if (userOpenCooldown.size > 200) {
    for (const [jidKey, ts] of userOpenCooldown.entries()) {
      if (now - ts >= cooldownMs) userOpenCooldown.delete(jidKey);
    }
  }
  const prev = userOpenCooldown.get(senderJid) || 0;
  if (now - prev < cooldownMs) {
    const waitSec = Math.ceil((cooldownMs - (now - prev)) / 1000);
    await safeReply(sock, senderJid, { text: `⏳ Tunggu *${waitSec} detik* lagi sebelum membuka link baru.` }, m);
    return true;
  }
  userOpenCooldown.set(senderJid, now);

  try {
    await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
    const initialPage = await fetchBrowserPage(rawInput);
    const liveWs = Boolean(config.browser?.liveWs);
    const token = liveWs ? issueBrowserToken() : '';
    const wsUrl = liveWs ? (config.browser?.wsUrl || 'wss://app.daffadev.my.id/ws/browser') : '';
    const html = buildMiniBrowserHtml({ initialPage, wsUrl, token, height: 460, liveWs });
    const fallbackLabel = `${initialPage.title}\n${initialPage.url}\n(Buka di WhatsApp Android untuk Mini Browser interaktif.)`;

    const trustedSources = [];
    if (liveWs && wsUrl) {
      try {
        const parsedWs = new URL(wsUrl);
        const wsOrigin = parsedWs.origin;
        const wsHost = parsedWs.host;
        if (wsOrigin && wsOrigin !== 'null') {
          trustedSources.push(wsOrigin);
          if (wsOrigin.startsWith('wss://')) {
            trustedSources.push(wsOrigin.replace(/^wss:\/\//, 'https://'));
          }
        }
        if (wsHost) trustedSources.push(wsHost);
        trustedSources.push(`${wsOrigin}${parsedWs.pathname}`);
      } catch {}
    }

    await MB.sendHtmlApp(sock, senderJid, html, {
      title: initialPage.siteName || 'Mini Browser',
      label: fallbackLabel.slice(0, 400),
      trustedSources,
      height: 460,
      bypassDownload: false,
      guard: 'warn'
    });

    addDashboardLog('BROWSER', `${pushName} membuka ${initialPage.url}`);
  } catch (err) {
    userOpenCooldown.delete(senderJid);
    await safeReply(sock, senderJid, { text: `✖ Gagal membuka tautan: ${err?.message || err}` }, m);
  }
  return true;
}
