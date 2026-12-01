# Google Play Data Safety & App Store Privacy — jawaban yang disiapkan

Diturunkan dari perilaku kode saat ini; perbarui bila fitur berubah.

| Kategori Play | Dikumpulkan? | Dibagikan? | Opsional? | Tujuan | Catatan kode |
|---|---|---|---|---|---|
| Info pribadi: Email | Ya (jika login) | Tidak | Ya (app bisa dipakai tanpa akun) | Manajemen akun | `POST /v1/auth/*` |
| Info pribadi: Nama | Ya (jika diisi / dari Apple) | Tidak | Ya | Manajemen akun | |
| Foto & video | **Tidak** secara default; Ya hanya bila backup diaktifkan | Tidak | Ya | Fungsionalitas app (backup) | `POST /v1/media/upload-url` menolak tanpa `userConsent: true` (WARN-05) |
| Audio | Tidak (voice-over tetap lokal) | — | — | — | |
| File & dokumen (project, LUT, preset) | Ya (jika login) | Tidak | Ya | Fungsionalitas app (sinkron) | |
| Info pembelian | Ya (Pro) | Tidak | Ya | Fungsionalitas app | verifikasi receipt di server (WARN-04) |
| Crash log & diagnostik | Ya | Tidak (Sentry sebagai pemroses) | Tidak | Analitik/perbaikan | Sentry `sendDefaultPii: false`, path & email disamarkan |
| ID perangkat | Ya (UUID acak per instalasi untuk sesi) | Tidak | Tidak | Keamanan akun | bukan Android ID/IDFA |
| Lokasi, kontak, SMS, ID iklan | Tidak | — | — | — | |

- Data dienkripsi saat transit: **Ya** (HTTPS).
- Pengguna dapat meminta penghapusan data: **Ya** — Akun → Hapus akun (`DELETE /v1/me`: menghapus akun, project, riwayat, aset, backup media, catatan langganan, sesi, dan objek storage). Play juga mewajibkan URL web untuk permintaan hapus akun — **belum dibuat**.

App Store "Data Used to Track You": **tidak ada**. "Data Linked to You": Contact Info (email, nama), User Content (project — bila login), Purchases, Identifiers (user id). "Data Not Linked": Diagnostics.
