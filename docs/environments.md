# Lingkungan dev / staging / production (TUGAS 0.3)

| | dev | staging | production |
|---|---|---|---|
| App | `eas build --profile development` (dev client) | profile `staging` (APK/ad-hoc internal) | profile `production` (AAB/App Store) |
| `EXPO_PUBLIC_APP_ENV` | dev | staging | production |
| API | lokal `http://10.0.2.2:8080` (emulator) | `https://staging-api.<domain>` | `https://api.<domain>` |
| Backend `APP_ENV` | dev (S3/Sentry opsional) | staging (S3 + Sentry wajib) | production (S3 + Sentry wajib) |
| DB | docker compose | PostgreSQL terkelola | PostgreSQL terkelola + backup harian |
| Sentry | opsional | proyek `klipr-app` / `klipr-api`, env `staging` | env `production` |

## Secret

- Tidak ada secret di repo (WARN-03). Hanya `backend/.env.example` dan `apps/mobile/.env.example` yang di-commit; `.gitignore` menolak `.env*` lainnya.
- Backend: `JWT_SECRET`, `DATABASE_URL`, `S3_*`, `SENTRY_DSN`, `GOOGLE_SERVICE_ACCOUNT_JSON` disuntik dari secret manager platform (mis. Fly secrets / Google Secret Manager) sebagai env var.
- App: hanya nilai publik (`EXPO_PUBLIC_*`) di EAS environment variables. `SENTRY_AUTH_TOKEN` untuk upload source map hanya di secret CI/EAS.
- GitHub: buat environment `staging` dan `production` dengan secret di atas; job deploy memakai environment protection rule.

## Uji Sentry (DoD 0.3)

- App: Settings → "Kirim error uji" (hanya build non-production).
- Backend: `SENTRY_DSN=... APP_ENV=staging go run ./cmd/sentrytest`.
- Belum dijalankan: butuh DSN proyek Sentry milik tim.

## Hosting backend

Belum dipilih (Cloud Run / Fly.io / VPS + Docker — PRD). Image dibangun oleh job `docker` di CI dari `backend/Dockerfile` (distroless, non-root).
