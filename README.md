# Klipr — editor video mobile (React Native + Go)

Monorepo untuk aplikasi editor video Android/iOS dengan color grading berbasis GPU, keyframe, efek/transisi, dan backend Go untuk akun, sinkron project, aset, dan billing. Sumber kebenaran fitur: PRD (`PRD-Video-Editor-RN-Go.pdf`).

```
apps/mobile                 Aplikasi Expo (SDK 58, RN 0.88, New Architecture) — UI & state
packages/project-model      Skema project JSON (zod), migrasi, interpolasi keyframe, kurva, perintah timeline, undo/redo
packages/shaders            Shader KSL satu sumber -> GLSL ES 3.0 + Metal, referensi CPU grading, parser .cube, golden frame
packages/engine-js          Kontrak TypeScript modul native VideoEngine
packages/engine-android     Engine Android (Kotlin, Media3 Transformer/CompositionPlayer + GLES 3)
packages/engine-ios         Engine iOS (Swift, AVFoundation custom compositor + Metal)
packages/api-client         Client TypeScript hasil generate dari api/openapi.yaml
backend/                    API Go (chi, pgx, sqlc, goose, PostgreSQL, Redis, S3/R2)
api/openapi.yaml            Kontrak API v1
docs/                       Keputusan teknis, laporan fase, spike report, rilis
loadtest/                   Uji beban k6 endpoint sinkron
```

## Bahasa & teknologi

| Bahasa / teknologi | Dipakai di | Keterangan |
|---|---|---|
| TypeScript / TSX | `apps/mobile`, `packages/project-model`, `packages/engine-js`, `packages/shaders`, `packages/api-client` | UI React Native (Expo), state, skema project, perintah timeline, kontrak modul native |
| Kotlin | `packages/engine-android` | Engine Android: Media3 Transformer/CompositionPlayer + GLES 3.0 |
| Swift | `packages/engine-ios` | Engine iOS: AVFoundation custom compositor + Metal |
| Go | `backend/` | API (chi, pgx, sqlc, goose), auth, sinkron project, billing |
| JavaScript | `loadtest/`, `packages/project-model/scripts`, `packages/shaders/scripts` | Uji beban k6 dan skrip generator test vector/shader |
| GLSL ES 3.0 & Metal Shading Language | `packages/shaders` (hasil generator) | Shader grading/efek/transisi untuk Android dan iOS |
| SQL | `backend/db/migrations`, `backend/db/queries` | Skema PostgreSQL dan query sqlc |
| YAML / JSON | `api/openapi.yaml`, `app.json`, `eas.json` | Kontrak API dan konfigurasi build |

Toolchain: Node.js 22, JDK 21, Android SDK 36 + NDK, Xcode 17 (iOS), Go 1.27, Docker.

## Menjalankan

Prasyarat: Node 22, Go 1.27, JDK 21, Android SDK (API 36), Xcode 17 (untuk iOS, macOS saja), Docker (opsional).

```bash
npm ci

# Backend
cd backend && docker compose up -d     # postgres, redis, minio
cp .env.example .env                    # isi JWT_SECRET (>= 32 byte), dst.
go run ./cmd/api                        # GET http://localhost:8080/healthz -> {"status":"ok"}
go test ./...                           # integration test: Docker (testcontainers) atau TEST_DATABASE_URL

# App
cd apps/mobile
npx expo run:android                    # dev build di emulator/perangkat
npx expo run:ios                        # macOS saja

# Generate ulang (wajib di commit yang sama bila sumbernya berubah)
npm run gen -w @klipr/shaders           # KSL -> GLSL/Metal + konstanta Kotlin/Swift
npm run gen:vectors -w @klipr/project-model
npm run gen:goldens -w @klipr/shaders
npm run gen -w @klipr/api-client        # setelah mengubah api/openapi.yaml (WARN-15)
```

## APK Android

### Build

```bash
cd apps/mobile/android
export ANDROID_HOME=/path/to/Android/Sdk   # atau isi sdk.dir di local.properties

# APK universal (arm64-v8a, armeabi-v7a, x86, x86_64)
SENTRY_DISABLE_AUTO_UPLOAD=true ./gradlew :app:assembleRelease

# Hasil: app/build/outputs/apk/release/app-release.apk
```

`SENTRY_DISABLE_AUTO_UPLOAD=true` diperlukan untuk build lokal tanpa auth token Sentry; tanpa itu langkah upload source map menggagalkan build.

APK juga bisa dibuat per-arsitektur agar jauh lebih kecil (mis. hanya HP 64-bit):

```bash
./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a
```

APK release saat ini ditandatangani dengan debug keystore (`apps/mobile/android/app/build.gradle`) — cukup untuk instalasi manual/testing, **bukan** untuk Play Store. Untuk rilis toko, buat keystore produksi dan ganti `signingConfigs.release`.

File APK tidak disimpan di git; bagikan hasil build secara terpisah (mis. `Klipr-<versi>-release.apk`).

### Instalasi

1. Salin `app-release.apk` ke perangkat (kabel USB, Google Drive, atau unduhan langsung).
2. Buka file APK; bila diminta, izinkan **Install unknown apps** untuk aplikasi file manager/browser.
3. Setujui instalasi. Package: `app.klipr.mobile`, minimum Android 8.0 (API 26).
4. Lewat ADB: `adb install -r app-release.apk`.

Catatan konfigurasi: `app.json` memakai `apiUrl = http://10.0.2.2:8080` yang hanya bisa dijangkau dari emulator. Di HP fisik, login/sinkron ke server akan gagal; build ulang dengan `EXPO_PUBLIC_API_URL=http://<IP-server>:8080`. Editing, preview, dan export tetap berjalan offline.

### Cara pakai

1. Buka **Klipr** → **New project**, pilih rasio kanvas (9:16, 1:1, atau 16:9).
2. Tekan **Import** untuk menambah video/gambar dari galeri, **Add audio** untuk musik, atau tombol mic untuk voice-over.
3. Di timeline: tap klip untuk memilih, geser untuk scrub, tarik tepi klip untuk trim, pinch untuk zoom. Toolbar berisi **Split**, **Duplicate**, dan **Delete**.
4. Panel properti: **Edit** (speed, transform, keyframe), **Color** (exposure, curve, HSL, LUT, preset), **Effects**, **Transitions**, **Audio** (volume/fade), dan **Text**.
5. **Play** untuk preview. Bila preview berhenti, banner error muncul di atas video dengan tombol **Retry**.
6. Tombol export di header → pilih resolusi, FPS, codec, dan bitrate → **Export**. Izinkan akses media library agar hasil tersimpan ke galeri.
7. **Undo/Redo** ada di header; setiap perubahan project tersimpan otomatis.

## Prinsip yang dijaga kode

- Frame video tidak pernah melewati JavaScript; JS hanya mengirim JSON project dan patch (WARN-01).
- Logika warna/efek/transisi ditulis sekali di KSL; Android dan iOS memakai output generator yang sama dan diuji dengan golden frame (WARN-14).
- Interpolasi keyframe, kurva, jendela transisi, dan animasi teks punya satu implementasi acuan (TS) yang dipakai sebagai test vector oleh Kotlin dan Swift (TUGAS 4.1).
- File project ditulis atomik (temp + fsync + rename) di setiap perubahan (WARN-07).
- Status Pro hanya dari verifikasi receipt di server (WARN-04).

Lihat `docs/decisions.md` untuk keputusan teknis dan `docs/reports/` untuk laporan tiap fase.
