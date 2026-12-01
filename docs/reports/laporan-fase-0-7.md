# Laporan Fase 0–7

Tanggal: 2 Desember 2026. Dikerjakan dalam satu sesi atas permintaan "kerjakan dari 0 sampai selesai" (menyimpang dari aturan kerja no. 1 "satu fase per sesi" — atas instruksi langsung pemilik).

Lingkungan: Windows 11, tanpa perangkat Android fisik, tanpa Mac, tanpa Docker, tanpa remote GitHub. Konsekuensinya dijelaskan per fase.

## 1. Ringkasan

| Fase | Selesai | Belum / tidak bisa diverifikasi di sini |
|---|---|---|
| 0 Fondasi | Monorepo (app Expo SDK 58, engine Android/iOS, backend Go, openapi), CI GitHub Actions (JS, shader, backend, Docker, Android, iOS), `.env.example`, Sentry di app & backend (+ `cmd/sentrytest`), konfigurasi env dev/staging/production (`eas.json`, `docs/environments.md`) | App **belum dijalankan di emulator**: build C++ RN gagal karena batas path 260 karakter Windows (bukan kode kita). Simulator iOS butuh Mac. `GET /healthz` lulus via test, belum via `go run` (butuh Postgres). CI belum pernah jalan (belum ada remote/PR). Uji Sentry butuh DSN tim. |
| 1 Spike engine | Modul `VideoEngine` (loadProject, applyPatches, play/pause/seek, export, event); engine Android Media3 + GLES (exposure, kurva, LUT 3D, efek, transisi, teks); engine iOS AVFoundation + Metal + MTKView; halaman benchmark (fps, dropped, frame time, RAM, seek, export) | **Gate ≥ 30 fps belum diukur** (WARN-13). `docs/spike-report.md` berisi prosedur & tabel kosong. Engine iOS belum dikompilasi. |
| 2 Backend | OpenAPI semua endpoint v1 + client TS; migrasi 7 tabel + sqlc; auth email/Google/Apple, JWT 15 mnt + refresh 30 hari (hash, rotasi, deteksi reuse); sinkron If-Match/409; aset & presigned URL S3/R2; backup media dengan consent; rate limit auth; billing + webhook; hapus akun | Integration test dijalankan dengan PostgreSQL lokal (embedded), bukan testcontainers (tidak ada Docker); CI menjalankan testcontainers. |
| 3 Timeline & state | Skema zod + migrasi per `schemaVersion`; store Zustand+Immer, undo/redo 100 langkah + coalescing gesture; timeline Skia (3 video + 2 audio + teks, trim per frame, split, drag antar track, snap, zoom); impor ≤ 50 item, thumbnail, proxy 720p; autosave atomik tiap perubahan + `.bak` | "Scrubbing < 100 ms" dan "kill app = tidak ada perubahan hilang" belum diuji di perangkat. |
| 4 Animasi, efek, grading | Interpolasi identik TS/Kotlin/Swift dengan vector bersama; 15 transisi + 20 efek satu sumber KSL; grading WB/exposure → tone → kurva → HSL 8 warna → LUT; panel kurva interaktif, before/after; impor .cube 17/33/65, preset look | Golden-frame di GPU (Android/iOS) belum dijalankan. Sinkron library LUT/preset ke backend: endpoint siap, **antrean upload dari app belum dibuat**. |
| 5 Teks, audio, export | Layer teks (font, warna, outline, shadow, animasi in/out, keyframe posisi); musik, voice-over, volume & fade, crossfade audio di transisi; export 720p/1080p/4K, 24/30/60, H.264/HEVC + fallback, 9:16/1:1/16:9, background + notifikasi, batal, ke galeri, watermark Free | Target "60 dtk 1080p30 < 60 dtk" dan "≥ 98% dari 100 export otomatis" belum diukur. iOS: bitrate kustom belum (ExportSession pakai preset). Export 60 fps dari sumber 30 fps di Android tetap 30 fps (Media3 tidak menaikkan frame rate). |
| 6 Akun, sinkron, billing | Login di app, token di SecureStore; sinkron offline-first (antrean di SQLite, backoff eksponensial + jitter, pilihan konflik simpan saya/server/keduanya); IAP expo-iap + verifikasi server, status Pro dari `/v1/me` | Belum diuji dengan akun Play/App Store sungguhan. |
| 7 QA & rilis | Flow Maestro import→edit→grading→export; k6 untuk endpoint sinkron; checklist rilis & staged rollout; draf kebijakan privasi; data safety | Maestro dan k6 belum dijalankan (butuh perangkat & staging). Halaman web hapus akun (syarat Play) belum ada. |

## 2. File utama

- `backend/` — `cmd/api`, `internal/{auth,project,asset,billing,http,platform}`, `db/migrations/00001_init.sql`, `db/queries/*.sql`
- `api/openapi.yaml`, `packages/api-client`
- `packages/project-model/src/{schema,migrations,interpolate,curves,timeline,history,transition-window,text-anim}.ts`, `test-vectors/*.json`
- `packages/shaders/src/ksl/*.ksl`, `scripts/gen.ts`, `src/reference/grade.ts`, `goldens/`
- `packages/engine-android/android/src/main/java/app/klipr/engine/**` (Engine, VideoEngineModule, render/, media/, core/)
- `packages/engine-ios/ios/**` (Engine, VideoEngineModule, Render/, Media/, Core/)
- `apps/mobile/src/{app,lib,panels,timeline,ui,locales}`
- `.github/workflows/ci.yml`, `apps/mobile/.maestro/`, `loadtest/sync.js`, `docs/`

## 3. Hasil test

| Suite | Hasil | Tempat jalan |
|---|---|---|
| project-model (Jest) | 70/70 lulus | lokal |
| shaders: referensi grading, parser .cube, PNG, golden up-to-date (Jest) | 31/31 lulus | lokal |
| app: store editor, backoff sinkron, ukuran export (jest-expo) | 6/6 lulus | lokal |
| backend unit + integration (go test) | 19 fungsi test lulus (10 integration API: auth, OAuth, rate limit, sinkron 409, paging, aset/media, Apple, Google, hapus akun, healthz) | lokal, PostgreSQL 16 |
| engine Android JVM (JUnit) | 16/16 lulus (vector bersama = TS ±1e-9, parser, JSON patch, plan komposisi) | lokal |
| Kompilasi Kotlin engine vs Media3 1.11.1 | lulus | lokal |
| typecheck semua workspace, ESLint app, go vet, golangci-lint | bersih | lokal |
| GLSL (glslang), Metal (`xcrun metal`), build iOS + XCTest, build APK, ktlint, SwiftLint, golden frame GPU, Maestro, k6 | **belum dijalankan** | CI / perangkat |

Angka performa: **tidak ada** (tidak ada perangkat fisik; WARN-13).

## 4. Pelanggaran / penyimpangan WARN & aturan

- **Aturan kerja 1 & gate Fase 1**: semua fase dikerjakan sekaligus atas instruksi; Fase 3+ dikerjakan **tanpa** gate performa Fase 1 terbukti. Bila spike gagal di perangkat, arsitektur engine mungkin harus ditinjau (lihat `docs/spike-report.md`).
- **Aturan kerja 5 (berhenti & tanya)**: keputusan di luar PRD diambil dan dicatat di `docs/decisions.md`; yang perlu persetujuan ditandai **perlu konfirmasi**.
- **WARN-14**: logika satu sumber terpenuhi; golden-frame lintas platform **belum** dijalankan di GPU. Batasan yang diketahui: transisi saat klip masuk berada di roll bawah menganggap klip masuk opak (D8).
- **WARN-19**: tidak ada test yang dimatikan. Aturan lint `react-hooks/refs` dinonaktifkan di 3 file gesture dengan alasan tertulis (callback Gesture Handler hanya jalan saat event).
- Tidak ada pelanggaran WARN level KRITIS yang diketahui: tidak ada frame lewat JS, tidak ada FFmpeg, tidak ada secret di repo, Pro hanya dari server, upload media butuh consent, schemaVersion + migrasi, tulis atomik, tidak ada migrasi destruktif.

## 5. Asumsi & pertanyaan untuk pemilik produk

1. Setuju minimum **iOS 16.4** (PRD: 15+)? Expo SDK 58 tidak mendukung 15.
2. Verifikasi IAP sendiri (sudah dibuat) atau RevenueCat?
3. Backup media asli masuk MVP? (endpoint & consent sudah ada, UI toggle belum)
4. Salin media yang diimpor ke penyimpanan app (aman tapi memakan ruang ganda) — setuju?
5. Nama app & bundle id final (sementara "Klipr", `app.klipr.mobile`), domain API, hosting backend (Cloud Run / Fly.io / VPS).
6. Persona utama MVP, Android dulu atau bersamaan, harga — pertanyaan terbuka PRD masih berlaku.

## 6. Usulan langkah berikutnya (urut prioritas)

1. Push ke GitHub, buka PR pertama → perbaiki apa pun yang merah di job `shaders`, `metal`, `ios`, `android` (kode iOS dan shader belum pernah dikompilasi).
2. Aktifkan long path di Windows (`LongPathsEnabled=1`, perlu admin) atau build di CI, pasang APK di emulator untuk cek smoke test UI.
3. **Jalankan spike di 3 Android fisik + 1 iPhone** (halaman Benchmark), isi `docs/spike-report.md`, putuskan gate.
4. Jalankan golden-frame test di perangkat; kalibrasi toleransi.
5. Lengkapi: antrean sinkron library LUT/preset, toggle backup media, bitrate kustom iOS (AVAssetWriter), halaman web hapus akun.
6. Isi DSN Sentry & secret staging, deploy backend staging, jalankan k6 (naikkan `AUTH_RATE_LIMIT_PER_MINUTE` selama uji karena registrasi berasal dari 1 IP).
