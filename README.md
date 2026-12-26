# botWa

Bot WhatsApp berbasis Node.js (ESM) menggunakan `@rexxhayanasi/elaina-baileys` dengan login Pairing Code, manajemen grup, stiker (termasuk Sound Sticker sampai 10 detik dan Sticker Annotation), Agentic AI berbasis Google ADK, web dashboard, serta webhook REST API untuk laporan agent eksternal.

## Kebutuhan

- Node.js 22+ (disarankan Node.js 26 karena `src/agent/*.ts` dijalankan langsung tanpa proses build)
- FFmpeg (untuk konversi stiker, sound sticker, dan foto profil grup)
- npm

## Instalasi

```bash
git clone https://github.com/daffa-aditya-p/botWa.git
cd botWa
npm install --allow-git=all
cp .env.example .env
```

Isi `.env`:

```env
OWNER_NUMBER=628xxxxxxxxxx
GOOGLE_GENAI_API_KEY=isi_api_key_gemini
GROQ_API_KEY=isi_api_key_groq
DASHBOARD_API_TOKEN=opsional_token_webhook
BROWSER_WS_URL=wss://domain-anda/ws/browser
```

Jalankan bot:

```bash
npm start
```

Saat pertama kali dijalankan tanpa folder `session/`, terminal akan meminta nomor WhatsApp untuk membuat Pairing Code 8 digit. Matikan bot dengan `Ctrl+C` sekali dan tunggu pesan sesi tersimpan agar `creds.json` dan kunci Signal selesai ditulis ke disk.

## Fitur Utama

### Stiker dan Media
- `.s` / `.sticker` — Ubah gambar atau video (maks 10 detik, tanpa dipercepat) menjadi stiker WebP dengan kompresi adaptif.
- `.svid` — Buat Sound Sticker (`audioStickerMessage`) sampai 10 detik dari video bersuara atau gambar/stiker + teks TTS.
- `.toimg` — Ubah stiker kembali menjadi gambar.
- `.setstiker [slot]` — Simpan stiker (statis atau animasi) ke slot untuk anotasi pesan (khusus owner).
- `.sreact <jumlah> [slot]` / `.keliling` / `.anotasi` — Tempel stiker mengelilingi bubble pesan target memakai `AssociationType.STICKER_ANNOTATION` (`11`), mendukung multi-slot seperti `.sreact 18 troll 18 naga` (khusus owner, maks 40 per perintah).
- `.sreactlist` / `.delstiker <slot>` — Lihat atau hapus slot stiker anotasi (khusus owner).

### Manajemen Grup
- Auto-moderasi per grup: `.antilink`, `.antitoxic`, `.antivirtex`, `.antitagall`, `.antidelete`, `.welcome`, `.goodbye` (`on`/`off`).
- Kontrol anggota: `.kick`, `.add`, `.promote`, `.demote`, `.warn` (3x auto-kick), `.unwarn`, `.resetwarn`, `.listwarn`, `.muteuser`, `.unmuteuser`, `.listmute`, `.del`. Bot dan owner dilindungi dari aksi kick/demote/warn/mute.
- Pengaturan grup: `.group open/close`, `.lockinfo on/off`, `.setname`, `.setdesc`, `.setppgrup`, `.ephemeral`, `.addmode`, `.approve`, `.reqlist`, `.reqacc`, `.reqtolak`, `.linkgrup`, `.resetlink`, `.pin`, `.unpin`, `.setwelcome`, `.setgoodbye`.
- Interaksi & utilitas: `.tagall`, `.hidetag`, `.tagadmin`, `.poll`, `.quiz`, `.rvo` (buka media view-once di DM maupun grup), `.infogrup`, `.botkeluar` (khusus owner).
- Kontrol bot per grup (khusus DM owner, diam total di dalam grup agar tidak mengganggu bot lain):
  - `.listgrup` — Lihat daftar grup beserta status `ON/OFF` dan ID `@g.us`.
  - `.botoff <id_grup>` — Nonaktifkan seluruh respons, auto-mod, anti-delete, dan welcome/goodbye di grup tersebut.
  - `.boton <id_grup>` — Aktifkan kembali bot di grup tersebut.
  - `.listbotoff` — Lihat grup yang sedang dinonaktifkan.

### Saluran WhatsApp (Owner)
- `.listsaluran`, `.setchannel <link/id>`, `.ceksaluran`, `.swsaluran`, `.postsaluran`.

### Agentic AI (Google ADK)
Dibangun dengan `@google/adk` (`src/agent/`) dan memiliki failover otomatis lintas model/provider (`gemini-3.5-flash-lite` -> `gemini-3.1-flash-lite` -> `gemini-flash-lite-latest` -> `qwen/qwen3.8-27b` -> `openai/gpt-oss-120b` -> `openai/gpt-oss-20b`).

- `.ai <instruksi>` / `.agent <instruksi>` — Jalankan agen untuk kirim pesan, update status WA, buat grup, gabung grup via link, tag anggota, kelola grup/saluran, polling/kuis, serta pencarian web (`web_search`, `web_fetch_summary` dengan filter anti-SSRF termasuk validasi redirect).
- `.aiallow <nomor/@mention/reply>` / `.airevoke` / `.ailist` — Kelola whitelist pengguna AI (khusus owner).
- `.setapikey <key>` (hanya DM owner) / `.setaimodel <model>` / `.airesetsession`.
- Output otomatis dibersihkan dari tag `<think>` dan dikonversi dari Markdown standar (`**`, `###`) ke format WhatsApp.

### Menfess, Tools, dan Hiburan
- `.menfess nomor|from|pesan` (DM) dengan cek nomor WA, filter kata kasar, daftar opt-out (`STOP`), dan cooldown 2 menit setelah kirim berhasil.
- `.openlink <url/kata kunci>` / `.browse` / `.web` — Buka reader/mini browser interaktif langsung di dalam bubble chat WhatsApp Android (`MB.sendHtmlApp`) dengan navigasi live via WebSocket (`/ws/browser`), preview YouTube oEmbed + thumbnail inline, dan filter anti-SSRF (IP/DNS/redirect).
- `.tanya`, `.draw`, `.gempa`, `.cuaca`, `.calc`, `.quote`, `.fakta`, `.pantun`, `.dadu`, `.koin`, `.apakah`, `.rate`, `.ping`, `.speed`, `.info`, `.owner`.

## Web Dashboard dan Webhook Laporan

Saat bot aktif, server Express berjalan di port `3000` (ubah lewat `config.dashboard.port`).

- Dashboard: `http://localhost:3000`
- Status webhook: `GET /api/agent-report/status`
- Kirim laporan ke grup/chat yang mengaktifkan `.reportagent on`: `POST /api/agent-report` (alias `POST /api/report`)

Contoh payload:

```bash
curl -X POST http://localhost:3000/api/agent-report \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer token_anda_jika_diatur" \
  -d '{"judul":"Task selesai","desc":"### Ringkasan\n**Build lulus**\n* Detail: `index.js`"}'
```

Perintah `.reportagent on`, `.reportagent off`, `.reportagent status`, dan `.reportagent list` (owner) mengatur target penerima laporan. Jika `DASHBOARD_API_TOKEN` diisi di `.env`, endpoint webhook wajib menyertakan header `Authorization: Bearer <token>` atau `x-api-key`.

## Stabilitas Sesi

`lib/safeAuthState.js` menggantikan `useMultiFileAuthState` bawaan tanpa mengubah `node_modules`:

- Penulisan atomik (`temp` lalu `rename`) untuk `creds.json` dan kunci Signal.
- Backup `creds.json.bak` dengan pemulihan otomatis jika file utama rusak/kosong.
- Konsolidasi data `lid-mapping` baru ke satu file `_lid_map.json` (tetap membaca file `lid-mapping-*.json` lama).
- Cache versi WhatsApp Web terakhir yang berhasil dipakai (`_wa_version.json`).
- Saat `401 loggedOut`, hanya file autentikasi yang dibersihkan; konfigurasi di `session/` (`report_agent.json`, `group_settings.json`, `agent_config.json`, `channel_config.json`, `annotation_stickers/`) tidak dihapus.

## Struktur Direktori

```text
index.js                    Entry point socket Baileys, routing pesan, dan graceful shutdown
config.js                   Konfigurasi bot (membaca .env)
lib/
  safeAuthState.js          Penyimpanan sesi atomik, recovery backup, dan cache versi WA
  antiBan.js                Rate limiter, typing delay, metadata cache, helper sound sticker
  sticker.js                Konversi stiker WebP, EXIF watermark, dan sound sticker
  stickerAnnotation.js      Slot stiker dan relay STICKER_ANNOTATION (associationType 11)
  groupManager.js           State per grup, role PN/LID, warn, mute, anti-delete, auto-mod
  groupCommands.js          Perintah grup dan kontrol DM-only .botoff/.boton/.listgrup
  channel.js                Operasi saluran WhatsApp dan validasi owner
  agentCommands.js          Perintah .ai, whitelist, konfigurasi key/model, .reportagent
  reportAgent.js            Target penerima dan dispatcher laporan REST API
  miniBrowser.js            Mini browser in-bubble (HTML + WebSocket /ws/browser)
  whatsappFormat.js         Konversi Markdown standar ke format WhatsApp
  menfess.js                Pengiriman menfess, opt-out, dan cooldown
  nlp.js                    Deteksi intent lokal dan filter kata kasar
  features.js               Menu, kalkulator, cuaca, gempa BMKG, dan konten hiburan
  dashboard.js              Server Express untuk dashboard dan endpoint agent report
  dashboard.html            Antarmuka web dashboard
src/agent/
  index.ts                  Runner Google ADK, mutex per user, dan instruksi sistem
  tools.ts                  20 FunctionTool WhatsApp dan web search
  failoverLlm.ts            Auto-switch model dan provider saat rate limit
  groqLlm.ts                Adapter BaseLlm Groq dan strip tag <think>
  auth.ts                   Whitelist dan resolusi API key
  guard.ts                  Turn/rate budget, cooldown status, memori chat, dan anti-SSRF
```

## Catatan Anti-Ban

Detail perilaku aman dan pencegahan blokir akun ada di `ANTI_BAN_GUIDE.md`. Gunakan nomor yang sudah aktif dipakai normal, hindari broadcast ke nomor asing, dan jangan menjalankan dua instance bot pada sesi yang sama.
