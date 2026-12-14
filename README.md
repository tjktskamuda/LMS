# LMS Sekolah

Learning Management System bergaya Moodle untuk sekolah, dengan tampilan **kaca optik** (Liquid Glass).

| Bagian | Teknologi | Lokasi |
|---|---|---|
| Tampilan (frontend) | HTML + CSS + JavaScript murni | repo ini, di-hosting **GitHub Pages** |
| Login | **Supabase Auth** | akun dibuat otomatis oleh LMS |
| Backend API | **Supabase Edge Function** `lms` (Deno) | [`supabase/functions/lms/`](supabase/functions/lms/) |
| Database | **Supabase PostgreSQL** | skema `lms`, dibuat otomatis |
| Berkas unggahan | **Google Drive** sekolah | lewat jembatan Apps Script [`backend/Drive.gs`](backend/Drive.gs); semua jenis berkas termasuk PowerPoint (.ppt/.pptx), maks 25 MB per berkas, dikirim per potongan ±3 MB dengan persentase |

```
GitHub Pages  ⇄  Supabase (Auth · Edge Function "lms" · PostgreSQL)  ⇄  Google Drive (Drive.gs)
```

- **Aplikasi:** `https://<akun>.github.io/LMS/`
- **Panduan pemasangan:** `https://<akun>.github.io/LMS/setup.html`
- **Demo tanpa server:** `https://<akun>.github.io/LMS/demo.html` (data hanya di browser)

## Pemasangan singkat

1. Supabase → proyek baru → **Edge Functions → Deploy a new function → Via Editor**, nama `lms`.
   Tempel isi [`supabase/functions/lms/index.ts`](supabase/functions/lms/index.ts) → **Deploy**.
   Di tab **Settings** function: matikan **Verify JWT with legacy secret**.
2. **Authentication**: matikan *Allow new users to sign up*; naikkan **Rate Limits** sign-in & token refresh (mis. 1000 / 5 menit).
3. Tempel URL function (`https://<ref>.supabase.co/functions/v1/lms`) ke [`assets/js/config.js`](assets/js/config.js).
4. Buka situs, masuk `admin` / `admin123`, segera ganti password.
5. Google Drive: tempel [`backend/Drive.gs`](backend/Drive.gs) di Apps Script → Deployment baru (Aplikasi web, akses *Siapa saja*)
   → di LMS **Admin › Pengaturan › Google Drive** tempel URL-nya → **Hubungkan**.
6. Pindah dari LMS lama (Google Sheets): pasang Drive.gs di Apps Script **milik spreadsheet lama**, lalu
   **Admin › Pengaturan → Pindahkan data dari Google Sheets**. Password lama tetap berlaku.

Tabel database dan akun admin awal dibuat sendiri oleh function pada panggilan pertama — tidak perlu menjalankan SQL.

## Fitur

- **Siswa:** dasbor & linimasa tenggat, kalender, katalog dan daftar mandiri dengan kunci, progres per mapel, tugas (teks + berkas), kuis dengan timer, forum, laporan nilai.
- **Guru:** mata pelajaran dengan topik, mode edit, **Sembunyikan…** per topik/aktivitas (semua siswa, tidak ada siswa, hanya siswa tertentu, atau semua kecuali siswa tertentu), 7 jenis aktivitas (Tugas, Kuis, Ujian, Forum, Halaman, Berkas, Tautan URL, Teks & Media), penilaian tugas, bank soal (PG, PG kompleks, benar/salah, isian), impor soal dari **Excel** atau **Aiken**, buku nilai + ekspor Excel (.xlsx) / CSV (juga hasil kuis/ujian & kiriman tugas), impor siswa dari **Excel**.
- **Ujian:** token, layar penuh, deteksi keluar aplikasi/tab, satu perangkat, halaman lain terkunci, kunci otomatis, log pelanggaran, opsi **siswa hanya melihat nilai** (soal & jawaban tidak dikirim ke siswa setelah selesai), jam server yang dijeda saat listrik/router lab padam tetapi tetap berjalan bila siswa memutus Wi-Fi sendirian.
- **Admin:** kelola pengguna (impor & ekspor Excel/CSV, reset password, nonaktifkan), kategori, semua mapel, pengumuman, pengaturan situs, Google Drive, pemindahan data dari LMS lama.

## Struktur

```
index.html                     aplikasi
setup.html                     panduan pemasangan + uji koneksi
demo.html                      demo (backend lama disimulasikan di browser)
assets/js/config.js            URL server (API_URL)
assets/js/app.js               aplikasi (SPA, hash router)
assets/js/glass.js             kaca optik (WebGL)
assets/demo/                   mesin demo (Code.gs lama + simulasi Apps Script)
backend/Drive.gs               jembatan Google Drive + pembaca data LMS lama (Apps Script)
supabase/functions/lms/src/    kode backend (sunting di sini)
supabase/functions/lms/index.ts   berkas deploy (hasil build.mjs — satu berkas)
supabase/functions/lms/test/   uji lokal: API, kesetaraan dengan v2.6, tampilan (Playwright)
templates/*.xlsx               templat impor siswa & soal kuis
```

## Cara kerja API

Frontend mengirim `POST` ke URL function dengan `Content-Type: text/plain` dan isi
`{"action":"...","token":"<JWT Supabase Auth>","payload":{...}}`. Server selalu membalas JSON
`{"ok":true,"data":...}` atau `{"ok":false,"error":"..."}`. `GET ?action=ping` untuk cek koneksi.
Login (`login`) mengembalikan token akses (±1 jam) dan refresh token; tampilan memperbarui token otomatis.

## Mengembangkan backend

```
node supabase/functions/lms/build.mjs                 # src/*.js → index.ts (deploy) + dist/core.mjs (uji)
node supabase/functions/lms/test/server.mjs &         # PostgreSQL lokal + Auth & Drive tiruan, port 8787/8766
node supabase/functions/lms/test/api.test.mjs         # 29 skenario API
node supabase/functions/lms/test/parity.test.mjs      # jawaban sama persis dengan backend v2.6
python3 supabase/functions/lms/test/ui_test.py        # uji tampilan di Chrome
```
