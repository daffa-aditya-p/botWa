# Panduan Pencegahan Ban WhatsApp (Anti-Ban)

Pemblokiran akun WhatsApp umumnya dipicu oleh pola aktivitas yang tidak wajar dan laporan pengguna lain, bukan hanya karena library yang digunakan.

## 1. Penyebab Umum Akun Terkena Ban

1. **Laporan dan blokir dari penerima**: mengirim pesan ke orang asing yang tidak menyimpan nomor bot lalu dilaporkan sebagai spam.
2. **Kecepatan respon tidak wajar**: membalas instan dalam puluhan milidetik tanpa status mengetik, atau mengirim banyak pesan beruntun sekaligus.
3. **Status online nonstop**: menyalakan `markOnlineOnConnect: true` sepanjang hari.
4. **Nomor baru tanpa pemanasan**: langsung memakai kartu baru untuk aktivitas grup/bot massal.
5. **Reconnect loop**: menyambung ulang terus-menerus tanpa jeda saat jaringan terputus.

## 2. Proteksi di Repository Ini

- Fingerprint browser desktop (`Browsers.ubuntu('Chrome')`).
- `markOnlineOnConnect: false` dan `syncFullHistory: false`.
- Typing delay acak (`1.2 - 3` detik) dan read receipt sebelum membalas.
- Rate limiter per chat (`userCooldownMs: 3500`) dan pengabaian command tak dikenal.
- Cache metadata grup dan retry counter via `node-cache`.
- Backoff reconnect bertahap dengan batas `maxReconnectAttempts`, serta berhenti otomatis pada kode `440` (sesi digantikan instance lain).
- Verifikasi nomor via `onWhatsApp` sebelum mengirim menfess dan pesan agentic.
- Budget aksi keluar dan cooldown status pada engine Agentic AI.

## 3. Kebiasaan Aman

1. Gunakan nomor lama yang sudah aktif dipakai chat normal (atau warm-up 7-14 hari untuk nomor baru).
2. Hindari broadcast atau pesan ke kontak yang tidak mengenal bot.
3. Gunakan `.botoff <id_grup>` dari DM pada grup yang sudah memiliki bot lain agar tidak terjadi konflik respon.
4. Jangan menjalankan dua proses bot dengan folder `session/` yang sama.
5. Matikan bot dengan `Ctrl+C` sekali agar penulisan sesi selesai dengan aman.
