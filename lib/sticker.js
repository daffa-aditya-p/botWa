import webpmux from 'node-webpmux';
import { execFile } from 'child_process';
import util from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';

const execFilePromise = util.promisify(execFile);
const TARGET_SAFE_WEBP_BYTES = 490 * 1024; // Di bawah batas 500KB WA agar lancar kirim & bisa di-Save
const HARD_MAX_WEBP_BYTES = 850 * 1024;    // Batas aman maksimal kirim stiker via bot

const ANIM_COMPRESSION_LADDER = [
  { scale: 512, fps: 12, quality: 58 },
  { scale: 512, fps: 10, quality: 42 },
  { scale: 384, fps: 9, quality: 38 },
  { scale: 320, fps: 8, quality: 30 },
  { scale: 288, fps: 6, quality: 22 }
];

/**
 * Menyuntikkan metadata EXIF WhatsApp Sticker (Pack Name & Author) ke dalam file/buffer WebP
 */
async function injectStickerExif(webpSource, options = {}, idSeed = Date.now().toString()) {
  const packName = options.pack || 'NexusBot';
  const authorName = options.author || 'by Dapa';
  const emojis = options.emojis || ['✨', '🤖'];

  const img = new webpmux.Image();
  await img.load(webpSource);

  const exifJson = {
    'sticker-pack-id': `sticker-${idSeed}`,
    'sticker-pack-name': packName,
    'sticker-pack-publisher': authorName,
    'emojis': emojis
  };

  const stringifiedJson = JSON.stringify(exifJson);
  const jsonLength = Buffer.byteLength(stringifiedJson, 'utf8');

  // Header EXIF TIFF little-endian khusus format stiker WhatsApp
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00,
    0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00,
    0x00, 0x00
  ]);
  exifHeader.writeUInt32LE(jsonLength, 14);

  const exifPayload = Buffer.from(stringifiedJson, 'utf8');
  img.exif = Buffer.concat([exifHeader, exifPayload]);

  return img.save(null);
}

/**
 * Memeriksa stream audio/video & durasi media menggunakan ffprobe
 */
export async function probeMediaInfo(filePath) {
  const { stdout } = await execFilePromise('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath
  ]);
  const parsed = JSON.parse(stdout || '{}');
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const hasVideo = streams.some((s) => s.codec_type === 'video');
  const duration = parseFloat(parsed.format?.duration || '0') || 0;
  return { hasAudio, hasVideo, duration };
}

/**
 * Mengonversi file gambar/video menjadi WebP 512x512 (tanpa mempercepat video, maks 10 detik)
 * Menggunakan kompresi adaptif bertahap agar tetap di bawah batas ukuran WA tanpa rusak
 */
async function encodeWebpFromFile(inputFile, outputFile, { isVideo = false, maxSeconds = 10, sourceDuration = 0 } = {}) {
  if (!isVideo) {
    await execFilePromise('ffmpeg', [
      '-y', '-i', inputFile,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      outputFile
    ]);
    return;
  }

  const effectiveDur = sourceDuration > 0 ? Math.min(sourceDuration, maxSeconds) : maxSeconds;
  // Mulai langsung dari preset yang realistis sesuai durasi agar cepat di HP Termux
  const startIdx = effectiveDur > 8 ? 2 : effectiveDur > 5 ? 1 : 0;

  const runVideoEncode = async ({ scale, fps, quality }, durationLimit) => {
    await execFilePromise('ffmpeg', [
      '-y', '-i', inputFile,
      '-ss', '00:00:00',
      '-t', String(durationLimit),
      '-vf', `scale=${scale}:${scale}:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=${fps}`,
      '-loop', '0',
      '-c:v', 'libwebp_anim',
      '-lossless', '0',
      '-compression_level', '5',
      '-q:v', String(quality),
      '-an',
      '-fps_mode', 'passthrough',
      outputFile
    ]);
    const stat = await fs.promises.stat(outputFile);
    return stat.size;
  };

  let bestBytes = Infinity;
  let bestPreset = ANIM_COMPRESSION_LADDER[startIdx];

  for (let i = startIdx; i < ANIM_COMPRESSION_LADDER.length; i++) {
    const preset = ANIM_COMPRESSION_LADDER[i];
    const size = await runVideoEncode(preset, maxSeconds);
    if (size < bestBytes) {
      bestBytes = size;
      bestPreset = preset;
    }
    if (size <= TARGET_SAFE_WEBP_BYTES) {
      return;
    }
  }

  // Jika video 10 detik sangat kompleks melebihi batas keras 850KB di semua preset,
  // turunkan durasi sedikit (8s -> 6s) hanya sebagai pengaman terakhir agar tidak gagal kirim
  if (bestBytes > HARD_MAX_WEBP_BYTES) {
    for (const fallbackSec of [8, 6]) {
      if (fallbackSec >= maxSeconds) continue;
      const size = await runVideoEncode({ scale: 320, fps: 8, quality: 28 }, fallbackSec);
      if (size <= HARD_MAX_WEBP_BYTES) return;
    }
    await runVideoEncode(bestPreset, maxSeconds);
  }
}

/**
 * Mengubah teks menjadi audio MP3 TTS (untuk Sound Sticker dari gambar statis + teks)
 */
async function fetchTTAudioBuffer(text, lang = 'id') {
  const cleanText = text.trim().slice(0, 180);
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(cleanText)}&tl=${encodeURIComponent(lang)}&client=tw-ob`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    throw new Error(`TTS HTTP ${res.status}`);
  }
  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

/**
 * Mengubah Buffer Gambar / Video menjadi Sticker WebP WhatsApp dengan Watermark EXIF kustom
 * @param {Buffer} buffer - Buffer file media
 * @param {boolean} isVideo - true jika berupa video pendek / GIF
 * @param {object} options - { pack: 'Nama Pack', author: 'by Dapa', emojis: ['🤖'] }
 * @returns {Promise<Buffer>} - Buffer WebP siap kirim
 */
export async function createSticker(buffer, isVideo = false, options = {}) {
  const maxSeconds = Math.min(options.maxSeconds || 10, 10);
  const randomId = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const inputExt = isVideo ? 'mp4' : 'png';
  const inputFile = path.join(os.tmpdir(), `input_${randomId}.${inputExt}`);
  const outputFile = path.join(os.tmpdir(), `output_${randomId}.webp`);

  try {
    await fs.promises.writeFile(inputFile, buffer);
    let sourceDuration = 0;
    if (isVideo) {
      const info = await probeMediaInfo(inputFile).catch(() => ({ duration: 0 }));
      sourceDuration = info.duration || 0;
    }
    await encodeWebpFromFile(inputFile, outputFile, { isVideo, maxSeconds, sourceDuration });
    return await injectStickerExif(outputFile, options, randomId);
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inputFile),
      fs.promises.unlink(outputFile)
    ]);
  }
}

/**
 * Membuat WhatsApp Sound Sticker (gambar/animasi + audio OGG Opus) untuk fitur .svid
 * - Video bersuara: ekstrak visual WebP (maks 10 detik, 1:1 tanpa dipercepat) + audio OGG/Opus (maks 10 detik)
 * - Gambar statis + ttsText: konversi gambar WebP + suara TTS (maks 10 detik)
 * @param {Buffer} buffer - Buffer video MP4 atau gambar/stiker
 * @param {object} options - { isVideo, ttsText, pack, author, emojis, maxSeconds }
 * @returns {Promise<{ webpBuffer: Buffer, audioBuffer: Buffer, seconds: number, isAnimated: boolean }>}
 */
export async function createSoundSticker(buffer, options = {}) {
  const isVideo = Boolean(options.isVideo);
  const ttsText = (options.ttsText || '').trim();
  const maxSeconds = Math.min(options.maxSeconds || 10, 10);

  const randomId = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const inputExt = isVideo ? 'mp4' : 'png';
  const inputFile = path.join(os.tmpdir(), `svid_in_${randomId}.${inputExt}`);
  const webpFile = path.join(os.tmpdir(), `svid_out_${randomId}.webp`);
  const ttsMp3File = path.join(os.tmpdir(), `svid_tts_${randomId}.mp3`);
  const audioFile = path.join(os.tmpdir(), `svid_aud_${randomId}.ogg`);

  try {
    await fs.promises.writeFile(inputFile, buffer);

    if (isVideo) {
      const info = await probeMediaInfo(inputFile);
      if (!info.hasAudio) {
        const err = new Error('Video tidak memiliki saluran audio/suara.');
        err.code = 'NO_AUDIO';
        throw err;
      }

      // Encode visual animasi (1:1 maks 10s) & ekstrak audio OGG/Opus secara paralel
      await Promise.all([
        encodeWebpFromFile(inputFile, webpFile, { isVideo: true, maxSeconds, sourceDuration: info.duration || 0 }),
        execFilePromise('ffmpeg', [
          '-y', '-i', inputFile,
          '-ss', '00:00:00',
          '-t', String(maxSeconds),
          '-vn',
          '-c:a', 'libopus',
          '-b:a', '32k',
          '-ar', '48000',
          '-ac', '1',
          '-f', 'ogg',
          audioFile
        ])
      ]);
    } else {
      if (!ttsText) {
        const err = new Error('Dibutuhkan teks suara untuk gambar statis.');
        err.code = 'NEED_TTS_OR_VIDEO';
        throw err;
      }

      const [ttsMp3Buffer] = await Promise.all([
        fetchTTAudioBuffer(ttsText, options.lang || 'id'),
        encodeWebpFromFile(inputFile, webpFile, { isVideo: false })
      ]);

      await fs.promises.writeFile(ttsMp3File, ttsMp3Buffer);
      await execFilePromise('ffmpeg', [
        '-y', '-i', ttsMp3File,
        '-t', String(maxSeconds),
        '-vn',
        '-c:a', 'libopus',
        '-b:a', '48k',
        '-ar', '48000',
        '-ac', '1',
        '-f', 'ogg',
        audioFile
      ]);
    }

    const [webpBuffer, audioBuffer, audioInfo] = await Promise.all([
      injectStickerExif(webpFile, options, randomId),
      fs.promises.readFile(audioFile),
      probeMediaInfo(audioFile)
    ]);

    const seconds = Math.max(1, Math.min(maxSeconds, Math.round(audioInfo.duration || 1)));
    return {
      webpBuffer,
      audioBuffer,
      seconds,
      isAnimated: isVideo
    };
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inputFile),
      fs.promises.unlink(webpFile),
      fs.promises.unlink(ttsMp3File),
      fs.promises.unlink(audioFile)
    ]);
  }
}

/**
 * Mengubah Stiker WebP menjadi Gambar PNG biasa (.toimg)
 * @param {Buffer} stickerBuffer - Buffer stiker WebP
 * @returns {Promise<Buffer>} - Buffer gambar PNG
 */
export async function stickerToImage(stickerBuffer) {
  const randomId = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const inputFile = path.join(os.tmpdir(), `stk_${randomId}.webp`);
  const outputFile = path.join(os.tmpdir(), `img_${randomId}.png`);

  try {
    await fs.promises.writeFile(inputFile, stickerBuffer);
    await execFilePromise('ffmpeg', ['-y', '-i', inputFile, outputFile]);
    return await fs.promises.readFile(outputFile);
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(inputFile),
      fs.promises.unlink(outputFile)
    ]);
  }
}
