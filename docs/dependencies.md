# Dependency (WARN-17)

Status maintenance = versi yang dipakai/terbaru saat ditambahkan (Desember 2026). Dampak ukuran adalah **perkiraan**; ukuran AAB rilis sebenarnya belum diukur (butuh build rilis).

## App (apps/mobile)

| Paket | Alasan | Lisensi | Status | Dampak ukuran (perkiraan) |
|---|---|---|---|---|
| expo 58, react-native 0.88 | Fondasi app (PRD) | MIT | aktif, rilis terbaru | basis ~25 MB AAB |
| expo-router | Navigasi berbasis file (template Expo) | MIT | aktif | < 0.5 MB |
| @shopify/react-native-skia | Timeline & editor kurva 60 fps (PRD §6) | MIT | aktif (2.x) | ~6–8 MB per ABI |
| react-native-reanimated, react-native-worklets | Prasyarat Skia/gesture (PRD §6) | MIT | aktif | ~1.5 MB |
| react-native-gesture-handler | Gesture timeline/slider | MIT | aktif | ~1 MB |
| react-native-safe-area-context, react-native-screens | Diperlukan expo-router | MIT | aktif | < 1 MB |
| zustand, immer | Store + patch undo/redo (PRD §6) | MIT | aktif | < 50 KB |
| zod | Validator project JSON (TUGAS 3.1) | MIT | aktif | < 60 KB |
| i18next, react-i18next | Lokalisasi id/en | MIT | aktif | < 100 KB |
| expo-sqlite | Indeks lokal + antrean sinkron (PRD §6) | MIT | aktif | ~1.5 MB |
| expo-file-system | File project/media | MIT | aktif | kecil |
| expo-secure-store | Token di Keychain/Keystore (WARN-16) | MIT | aktif | kecil |
| expo-image-picker, expo-document-picker | Impor media & .cube | MIT | aktif | kecil |
| expo-media-library | Simpan hasil export ke galeri | MIT | aktif | kecil |
| expo-audio | Rekam voice-over | MIT | aktif | kecil |
| expo-notifications | Notifikasi export selesai | MIT | aktif | ~0.5 MB |
| expo-localization, expo-crypto, expo-clipboard, expo-constants, expo-linking, expo-system-ui, expo-status-bar, expo-build-properties | Utilitas Expo | MIT | aktif | kecil |
| expo-apple-authentication | Sign in with Apple | MIT | aktif | kecil (iOS) |
| @react-native-google-signin/google-signin | Login Google | MIT | aktif (17.x) | ~1 MB (Play services auth) |
| expo-iap | Play Billing + StoreKit 2 | MIT | aktif (6.x) | ~0.5 MB |
| @sentry/react-native | Crash reporting (PRD observability) | MIT | aktif | ~2 MB |
| openapi-fetch | Client API bertipe | MIT | aktif | < 10 KB |

## Engine native

| Paket | Alasan | Lisensi | Status | Dampak |
|---|---|---|---|---|
| androidx.media3 transformer/effect/common/exoplayer 1.11.1 | Pipeline video Android (PRD) | Apache-2.0 | aktif (1.12 RC) | ~3 MB |
| kotlinx-coroutines-android | Pekerjaan latar di modul | Apache-2.0 | aktif | kecil |
| AVFoundation/Metal/CoreText (sistem) | Pipeline iOS | — | sistem | 0 |
| **FFmpeg tidak dipakai** (WARN-02) | | | | |

## Backend (Go)

| Modul | Alasan | Lisensi |
|---|---|---|
| go-chi/chi v5 | Router (PRD) | MIT |
| jackc/pgx v5 | Driver PostgreSQL (PRD) | MIT |
| pressly/goose v3 | Migrasi tertanam | MIT |
| golang-jwt/jwt v5 | JWT | MIT |
| coreos/go-oidc v3 | Verifikasi ID token Google/Apple | Apache-2.0 |
| golang.org/x/crypto (argon2id), x/oauth2 | Hash password, service account Play | BSD-3 |
| minio/minio-go v7 | Presigned URL S3/R2/MinIO | Apache-2.0 |
| redis/go-redis v9 | Rate limit terdistribusi | BSD-2 |
| getsentry/sentry-go | Error reporting | MIT |
| google/uuid | UUID | BSD-3 |
| testcontainers-go (test saja) | Integration test PostgreSQL | MIT |

## Dev tooling

jest/ts-jest/jest-expo (MIT), typescript (Apache-2.0), openapi-typescript via `npx` (MIT, tidak masuk lockfile karena peer TS 5), sqlc (MIT), golangci-lint (GPL-3.0, alat build saja), ktlint (MIT), SwiftLint (MIT).
