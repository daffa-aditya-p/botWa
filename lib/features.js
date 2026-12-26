import https from 'https';

// Helper fetch HTTP JSON/Text sederhana menggunakan native fetch bawaan Node 18+
export const getGreeting = () => {
  const hour = new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta', hour: 'numeric', hour12: false });
  const h = parseInt(hour, 10);
  if (h >= 4 && h < 11) return 'Selamat Pagi 🌅';
  if (h >= 11 && h < 15) return 'Selamat Siang ☀️';
  if (h >= 15 && h < 18) return 'Selamat Sore 🌇';
  return 'Selamat Malam 🌙';
};

// 1. AI Chat via Pollinations AI (Tanpa API Key, gratis & cepat)
export async function askAI(prompt) {
  try {
    const encoded = encodeURIComponent(prompt);
    const res = await fetch(`https://text.pollinations.ai/${encoded}?model=openai`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error('API AI sedang sibuk');
    const reply = await res.text();
    return reply.trim() || 'Maaf, AI tidak memberikan respon.';
  } catch (err) {
    return `Gagal menghubungi server AI: ${err.message || 'Timeout'}`;
  }
}

// 2. Info Gempa Terkini BMKG Realtime
export async function getGempa() {
  try {
    const res = await fetch('https://data.bmkg.go.id/DataMKG/TEWS/autogempa.json', {
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json();
    const g = data?.Infogempa?.gempa;
    if (!g) return 'Data gempa tidak ditemukan.';

    const text =
      `🚨 *INFO GEMPA TERKINI (BMKG)* 🚨\n\n` +
      `📅 *Waktu:* ${g.Tanggal} | ${g.Jam}\n` +
      `💥 *Magnitudo:* ${g.Magnitude} SR\n` +
      `🌊 *Kedalaman:* ${g.Kedalaman}\n` +
      `📍 *Koordinat:* ${g.Coordinates} (${g.Wilayah})\n` +
      `⚠️ *Potensi:* ${g.Potensi}\n` +
      `📊 *Dirasakan:* ${g.Dirasakan || '-'}`;

    const imageUrl = `https://data.bmkg.go.id/DataMKG/TEWS/${g.Shakemap}`;
    return { text, imageUrl };
  } catch (err) {
    return { text: `Gagal mengambil data gempa BMKG: ${err.message}` };
  }
}

// 3. Info Cuaca Realtime
export async function getCuaca(kota = 'Jakarta') {
  try {
    const res = await fetch(`https://wttr.in/${encodeURIComponent(kota)}?format=%l:+%C+%t+(Kelembaban:+%h,+Angin:+%w)`, {
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error('Kota tidak ditemukan');
    const data = await res.text();
    return `🌦️ *INFO CUACA REAL-TIME*\n\n📍 ${data.trim()}\n\n_Sumber: Wttr Global Weather_`;
  } catch (err) {
    return `Gagal memuat cuaca untuk "${kota}". Pastikan nama kota benar.`;
  }
}

// 4. Koleksi Quotes Motivasi
const quotes = [
  "“Hidup itu seperti mengendarai sepeda. Untuk menjaga keseimbangan, kamu harus tetap bergerak.” – Albert Einstein",
  "“Waktu terbaik untuk menanam pohon adalah 20 tahun yang lalu. Waktu terbaik kedua adalah sekarang.” – Pepatah",
  "“Jangan menunggu kesempatan datang, ciptakanlah kesempatan itu.” – Anonim",
  "“Kegagalan adalah satu-satunya kesempatan untuk memulai lagi dengan lebih cerdas.” – Henry Ford",
  "“Masa depan adalah milik mereka yang percaya pada keindahan mimpi-mimpi mereka.” – Eleanor Roosevelt",
  "“Fokuslah pada progres, bukan pada kesempurnaan.”",
  "“Bukan beban yang menghancurkanmu, tapi caramu membawanya.” – Lou Holtz"
];
export const getRandomQuote = () => quotes[Math.floor(Math.random() * quotes.length)];

// 5. Koleksi Fakta Unik Dunia
const fakta = [
  "Madu murni tidak pernah basi, bahkan yang berumur 3.000 tahun dari makam Mesir kuno masih bisa dimakan!",
  "Gurita memiliki tiga jantung dan sembilan otak.",
  "Venus adalah satu-satunya planet di tata surya yang berputar searah jarum jam.",
  "Sidik jari koala sangat mirip dengan manusia, bahkan ilmuwan forensik sempat terkecoh.",
  "Semut tidak pernah tidur dan tidak memiliki paru-paru.",
  "Air panas membeku lebih cepat daripada air dingin (dikenal sebagai efek Mpemba).",
  "Pisang secara botani tergolong sebagai buah beri, sedangkan stroberi bukan."
];
export const getRandomFakta = () => fakta[Math.floor(Math.random() * fakta.length)];

// 6. Koleksi Pantun Lucu & Gombal
const pantun = [
  "Beli beras di pasar Senen,\nJangan lupa beli rambutan.\nKalau kamu mau jadi yang terkeren,\nTetap rendah hati dan rajin senyum, kawan! 😆",
  "Makan siang pakai bakso urat,\nMinum es teh manis rasanya nikmat.\nMeski tugas numpuk berat,\nTetap semangat jangan sekarat! 🔥",
  "Bunga mawar bunga selasih,\nWarnanya indah dipandang mata.\nCukup sekian terima kasih,\nJangan lupa senyum bahagia! ✨",
  "Ke Surabaya naik kereta,\nJangan lupa beli onde-onde.\nKamu jangan banyak cerita,\nKalau disuruh bot, langsung gerak le! 🤖"
];
export const getRandomPantun = () => pantun[Math.floor(Math.random() * pantun.length)];

// 7. Kalkulator Matematika Aman (Evaluasi Ekspresi Angka Saja)
export function calculateMath(expression) {
  try {
    const sanitized = expression.replace(/[^0-9+\-*/().^%\s]/g, '');
    if (!sanitized) return 'Harap masukkan angka dan operator matematika yang valid (contoh: 25 * 4 + 10).';
    // Gunakan Function aman terbatas
    const result = Function(`"use strict"; return (${sanitized})`)();
    if (isNaN(result) || !isFinite(result)) return 'Hasil perhitungan tidak terhingga / invalid.';
    return `🧮 *HASIL KALKULATOR*\n\n📐 *Operasi:* \`${expression}\`\n✔ *Hasil:* *${result}*`;
  } catch (err) {
    return 'Format perhitungan matematika salah!';
  }
}

// 8. Generator Menu Terstruktur & Beragam
export function generateMenu(prefix, botName, userName = 'Sahabat', category = 'all') {
  const greeting = getGreeting();
  const uptime = Math.floor(process.uptime());
  const hours = Math.floor(uptime / 3600);
  const minutes = Math.floor((uptime % 3600) / 60);
  const seconds = uptime % 60;

  const header =
    `┏━━━「 *${botName.toUpperCase()}* 」━━━┓\n` +
    `┃ Hai, ${userName}! ${greeting}\n` +
    `┃ ⏱️ *Uptime:* ${hours}j ${minutes}m ${seconds}d\n` +
    `┃ 🔑 *Prefix:* [ ${prefix} ]\n` +
    `┃ 🛡️ *Anti-Ban:* Aktif & Terlindungi\n` +
    `┗━━━━━━━━━━━━━━━━━━━━━━┛\n\n`;

  const menuAI =
    `╭── 🤖 *AGENTIC AI (GOOGLE ADK)* ──\n` +
    `│ ✧ *${prefix}ai <instruksi>* / *${prefix}agent* : Asisten otonom (chat, SW, buat grup, saluran)\n` +
    `│ ✧ *${prefix}aiallow <nomor>* | *${prefix}airevoke <nomor>* : Atur izin akses AI (Owner)\n` +
    `│ ✧ *${prefix}ailist* | *${prefix}airesetsession* : Cek akses / reset memori AI\n` +
    `│ ✧ *${prefix}setapikey <key>* (DM) | *${prefix}setaimodel <model>* : Konfigurasi ADK\n` +
    `│ ✧ *${prefix}reportagent on/off* : Terima laporan REST API Agent eksternal\n` +
    `│ ✧ *${prefix}tanya <pertanyaan>* : Tanya jawab AI umum\n` +
    `│ ✧ *${prefix}draw <prompt>* : Buat gambar AI dari teks\n` +
    `╰─────────────────────────\n\n`;

  const menuMedia =
    `╭── 🖼️ *STIKER & MEDIA (UP TO 10s)* ──\n` +
    `│ ✧ *${prefix}s* / *${prefix}sticker* : Foto/video (maks 10s) jadi stiker (by Dapa)\n` +
    `│ ✧ *${prefix}svid* : Sound Sticker gambar + suara (video maks 10s / foto + teks)\n` +
    `│ ✧ *${prefix}toimg* : Ubah stiker balik jadi gambar foto\n` +
    `│ ✧ *${prefix}setstiker [slot]* : Simpan stiker anotasi (Owner)\n` +
    `│ ✧ *${prefix}sreact <jumlah> [slot]* : Tempel stiker keliling bubble pesan (Owner)\n` +
    `╰─────────────────────────\n\n`;

  const menuChannel =
    `╭── 📢 *SALURAN WA (OWNER)* ──\n` +
    `│ ✧ *${prefix}listsaluran* : Lihat daftar saluran & ID-nya\n` +
    `│ ✧ *${prefix}setchannel <link/id>* : Atur saluran target default\n` +
    `│ ✧ *${prefix}ceksaluran* : Cek izin Status Saluran (Capability)\n` +
    `│ ✧ *${prefix}swsaluran <teks/media>* : Update Status WA di Saluran\n` +
    `│ ✧ *${prefix}postsaluran <teks/media>* : Posting ke feed Saluran\n` +
    `╰─────────────────────────\n\n`;

  const menuMenfess =
    `╭── 💌 *MENFESS & ANONIM* ──\n` +
    `│ ✧ *${prefix}menfess nomor|from|pesan* : Kirim pesan rahasia anonim\n` +
    `│   _Contoh: ${prefix}menfess 08123456789|Secret Admirer|Semangat ya!_\n` +
    `╰─────────────────────────\n\n`;

  const menuTools =
    `╭── 🛠️ *TOOLS & INFORMASI* ──\n` +
    `│ ✧ *${prefix}gempa* : Info gempa terkini BMKG (Live Map)\n` +
    `│ ✧ *${prefix}cuaca <kota>* : Cek prakiraan cuaca kota\n` +
    `│ ✧ *${prefix}calc <angka>* : Kalkulator matematika pintar\n` +
    `│ ✧ *${prefix}openlink <url/cari>* : Buka Mini Browser interaktif di bubble WA (Android)\n` +
    `│ ✧ *${prefix}quote* : Kata-kata motivasi / inspirasi\n` +
    `│ ✧ *${prefix}fakta* : Fakta sains & dunia unik\n` +
    `│ ✧ *${prefix}pantun* : Pantun lucu & menghibur\n` +
    `╰─────────────────────────\n\n`;

  const menuFun =
    `╭── 🎲 *GAMES & HIBURAN* ──\n` +
    `│ ✧ *${prefix}dadu* : Lempar dadu angka (1-6)\n` +
    `│ ✧ *${prefix}koin* : Lempar koin (Gambar / Angka)\n` +
    `│ ✧ *${prefix}apakah <hal>* : Jawaban acak iya/tidak\n` +
    `│ ✧ *${prefix}rate <hal>* : Rating persentase acak (0-100%)\n` +
    `╰─────────────────────────\n\n`;

  const menuGroup =
    `╭── 👥 *SUPER-ADMIN GROUP SUITE* ──\n` +
    `│ 👑 *Kontrol Anggota & Moderasi:*\n` +
    `│ ✧ *${prefix}kick @user* | *${prefix}add <nomor>* : Keluarkan / tambah member\n` +
    `│ ✧ *${prefix}promote @user* | *${prefix}demote @user* : Jadikan / cabut admin\n` +
    `│ ✧ *${prefix}warn @user* | *${prefix}unwarn* | *${prefix}listwarn* : 3x warn auto-kick\n` +
    `│ ✧ *${prefix}muteuser @user* | *${prefix}unmuteuser* | *${prefix}listmute* : Shadow mute\n` +
    `│ ✧ *${prefix}del* (reply pesan) : Hapus pesan siapa saja\n` +
    `│ ✧ *${prefix}rvo* (reply View-Once) : Buka foto/video sekali lihat\n` +
    `│\n` +
    `│ 🛡️ *Auto-Moderasi 24/7 (on/off):*\n` +
    `│ ✧ *${prefix}antilink on/off* : Hapus link + warn otomatis\n` +
    `│ ✧ *${prefix}antitoxic on/off* : Filter kata kasar otomatis\n` +
    `│ ✧ *${prefix}antivirtex on/off* : Blokir pesan crash/virtex + kick\n` +
    `│ ✧ *${prefix}antitagall on/off* : Cegah spam tag massal member biasa\n` +
    `│ ✧ *${prefix}antidelete on/off* : Bongkar pesan yang dihapus\n` +
    `│ ✧ *${prefix}welcome on/off* | *${prefix}setwelcome <teks>*\n` +
    `│ ✧ *${prefix}goodbye on/off* | *${prefix}setgoodbye <teks>*\n` +
    `│\n` +
    `│ ⚙️ *Pengaturan & Antrean Grup:*\n` +
    `│ ✧ *${prefix}group open/close* | *${prefix}lockinfo on/off*\n` +
    `│ ✧ *${prefix}setname <nama>* | *${prefix}setdesc <teks>* | *${prefix}setppgrup*\n` +
    `│ ✧ *${prefix}ephemeral <24h/7d/90d/off>* : Pesan sementara\n` +
    `│ ✧ *${prefix}addmode <admin/all>* | *${prefix}approve <on/off>*\n` +
    `│ ✧ *${prefix}reqlist* | *${prefix}reqacc [all]* | *${prefix}reqtolak [all]*\n` +
    `│ ✧ *${prefix}linkgrup* | *${prefix}resetlink* | *${prefix}pin* | *${prefix}unpin*\n` +
    `│\n` +
    `│ 📣 *Komunikasi, Polling & Info:*\n` +
    `│ ✧ *${prefix}tagall* | *${prefix}hidetag* | *${prefix}tagadmin*\n` +
    `│ ✧ *${prefix}poll judul|opsi1|opsi2* | *${prefix}quiz tanya|benar|salah1*\n` +
    `│ ✧ *${prefix}infogrup* : Status lengkap & settingan grup\n` +
    `│ ✧ *${prefix}botoff <id>* | *${prefix}boton <id>* : Matikan/nyalakan bot per grup (DM Owner)\n` +
    `│ ✧ *${prefix}listgrup* | *${prefix}listbotoff* : Daftar grup & status bot (DM Owner)\n` +
    `╰─────────────────────────\n\n`;

  const menuSystem =
    `╭── ⚙️ *SYSTEM & BOT* ──\n` +
    `│ ✧ *${prefix}ping* : Cek respon & status koneksi\n` +
    `│ ✧ *${prefix}speed* : Info detail RAM, server & speed\n` +
    `│ ✧ *${prefix}info* : Info proteksi Anti-Ban bot\n` +
    `│ ✧ *${prefix}owner* : Kontak WhatsApp pembuat bot\n` +
    `╰─────────────────────────\n\n` +
    `💡 *Tips Navigasi Menu:*\n` +
    `Ketik *${prefix}menu <kategori>* untuk menu spesifik:\n` +
    `• *${prefix}menu ai* (Kategori AI)\n` +
    `• *${prefix}menu stiker* (Kategori Stiker & Media)\n` +
    `• *${prefix}menu saluran* (Kategori Status Saluran)\n` +
    `• *${prefix}menu menfess* (Kategori Pesan Rahasia)\n` +
    `• *${prefix}menu tools* (Kategori Utilitas)\n` +
    `• *${prefix}menu fun* (Kategori Game)\n` +
    `• *${prefix}menu group* (Kategori Grup)\n` +
    `• *${prefix}menu all* (Tampilkan Semua)`;

  if (category === 'ai' || category === '1') {
    return header + menuAI + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'stiker' || category === 'sticker' || category === 'media' || category === '5') {
    return header + menuMedia + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'saluran' || category === 'channel' || category === '7') {
    return header + menuChannel + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'menfess' || category === 'confess' || category === '6') {
    return header + menuMenfess + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'tools' || category === '2') {
    return header + menuTools + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'fun' || category === '3') {
    return header + menuFun + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }
  if (category === 'group' || category === '4') {
    return header + menuGroup + `_Ketik ${prefix}menu untuk melihat kategori lainnya._`;
  }

  // Default: Tampilkan semua
  return header + menuMedia + menuChannel + menuMenfess + menuAI + menuTools + menuFun + menuGroup + menuSystem;
}
