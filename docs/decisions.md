# Keputusan teknis

Keputusan yang tidak ditentukan PRD. Semua bisa ditinjau ulang; yang ditandai **perlu konfirmasi** adalah pertanyaan terbuka.

| # | Keputusan | Alasan | Status |
|---|---|---|---|
| D1 | Monorepo npm workspaces | pnpm tidak tersedia di mesin dev; npm workspaces cukup untuk 7 paket | final |
| D2 | Expo SDK 58 (RN 0.88, React 19.3), Expo Modules API untuk modul native | PRD merekomendasikan Expo; Expo Modules memakai JSI di New Architecture (setara Turbo Module) | final |
| D3 | **Target iOS minimum 16.4** (PRD: iOS 15+) | Template modul Expo SDK 58 menetapkan iOS 16.4; RN 0.88 tidak mendukung iOS 15 | **perlu konfirmasi** |
| D4 | Android minSdk 26 sesuai PRD | — | final |
| D5 | Engine Android: Media3 1.11.1 `CompositionPlayer` (preview) + `Transformer` (export) dengan efek per-klip `GlEffect` | Satu pipeline untuk preview & export (PRD §6), encoder/decoder HW + fallback dari Media3 | final |
| D6 | Engine iOS: `AVMutableComposition` + custom `AVVideoCompositing` + Metal; preview `MTKView` menarik frame dari `AVPlayerItemVideoOutput`; export `AVAssetExportSession` | Sesuai TUGAS 1.3 | final, **bitrate kustom iOS butuh jalur AVAssetWriter (belum)** |
| D7 | Bahasa shader satu sumber "KSL" + generator Node → GLSL ES 3.00 & MSL; uniform hanya array `vec4` | WARN-14: logika identik di dua platform, layout memori uniform identik | final |
| D8 | Transisi dipecah menjadi `tro_*` (klip keluar) dan `tri_*` (klip masuk) yang digabung *source-over*; varian `trot_*`/`trib_*` bila urutan lapisan terbalik | Kompositor Media3 tidak bisa diganti (kelas package-private) dan hanya mem-blend; dengan dekomposisi ini kedua platform memakai matematika yang sama | final; batasan: klip masuk yang transparan (diskalakan kecil) di jendela transisi tertentu dianggap opak |
| D9 | Transisi memakai "handle" (footage di luar in/out). Jendela dipusatkan di potongan bila handle cukup, bergeser bila tidak, dipersingkat bila keduanya kurang (`transitionWindowFor`) | Tidak memendekkan timeline dan tidak perlu freeze-frame | final, UI menampilkan peringatan "dipersingkat" |
| D10 | Gap di sequence Media3 diisi item gambar transparan, bukan `addGap` | Media3 mengisi gap dengan frame **hitam opak** (dicek di source 1.11.1) yang akan menutupi track di bawahnya | final |
| D11 | Color pipeline: input Rec.709 gamma (Media3 `WORKING_COLOR_SPACE_ORIGINAL`, iOS BGRA 8-bit), WB+exposure di linear (BT.1886 γ2.4), sisanya di ruang gamma; LUT diasumsikan input Rec.709 gamma | Kelola color space secara eksplisit (WARN-14); LUT .cube umum dibuat untuk Rec.709 | final; HDR/10-bit ditunda (pertanyaan terbuka PRD) |
| D12 | Waktu dalam detik (float) dan dikuantisasi ke grid frame kanvas oleh setiap perintah timeline | Presisi per frame (F-02) tanpa mengubah format PRD | final |
| D13 | Diff ke engine = patch Immer (add/replace/remove + path) yang diterapkan ke pohon JSON native | PRD §6: "hanya mengirim diff" | final |
| D14 | Rebuild komposisi native hanya untuk perubahan struktural; parameter (grade, efek, transform, teks, volume di Android) dibaca efek per frame | Slider responsif tanpa re-prepare player | final |
| D15 | Media yang diimpor disalin ke penyimpanan app (`documents/media/<hash>`) | URI picker bisa hilang setelah restart; tetap lokal (WARN-05) | final; biaya ruang disk ganda — **perlu konfirmasi** |
| D16 | Autosave setiap perubahan (tanpa debounce), tulisan diserialkan per project + salinan `.bak` | DoD 3.5 "kill app = tidak ada perubahan hilang" | final |
| D17 | Backend: chi + pgx + sqlc + goose; JWT HS256 (secret dari env); refresh token acak 256-bit disimpan sebagai SHA-256, dirotasi, pemakaian ulang mencabut semua sesi user | TUGAS 2.3 | final |
| D18 | Login OAuth tidak auto-link ke akun email yang sama (balas 409 `account_exists`) | Mencegah pengambilalihan akun | final |
| D19 | Verifikasi IAP sendiri di Go (StoreKit 2 JWS dengan rantai ke Apple Root CA G3; Google `subscriptionsv2` + acknowledge), bukan RevenueCat | Tanpa vendor tambahan; bisa diganti nanti | **perlu konfirmasi** (pertanyaan terbuka PRD) |
| D20 | Backup media asli = presigned PUT tunggal (≤ 5 GiB) + `complete` yang memverifikasi ukuran; wajib `userConsent: true` | PRD menyebut multipart; single PUT cukup untuk MVP | **perlu konfirmasi** apakah backup masuk MVP |
| D21 | Rate limit auth: fixed window per IP (Redis bila ada, memori bila tidak), 10/menit default; header IP klien hanya dari proxy tepercaya (`CLIENT_IP_HEADER`) | TUGAS 2.5 | final |
| D22 | PUT dengan If-Match = versi terkini pada project yang sudah di-soft-delete akan memulihkannya | Agar pilihan "pakai versi saya" pada konflik `project_deleted` tidak berputar | final |
| D23 | expo-iap (OpenIAP) untuk pembelian di app | Satu API untuk Play Billing + StoreKit 2, lisensi MIT | final |
| D24 | Nama kerja "Klipr", bundle id `app.klipr.mobile` | PRD: nama kerja diisi nanti | **perlu konfirmasi** |

## Asumsi engine yang harus diverifikasi di perangkat (spike)

1. Timestamp yang diterima `GlEffect` di sequence Media3 = waktu timeline (offset item ditambahkan sebelum efek). Dicek dari source (`DefaultVideoFrameProcessor` menambahkan `offsetToAddUs`), belum diverifikasi di perangkat.
2. Prosesor audio Media3 melihat audio sebelum perubahan speed (fade presisi hanya pada speed 1×; pada speed lain posisi fade bergeser proporsional).
3. Item gambar transparan mempertahankan alpha sampai efek pertama.
