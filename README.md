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

## Prinsip yang dijaga kode

- Frame video tidak pernah melewati JavaScript; JS hanya mengirim JSON project dan patch (WARN-01).
- Logika warna/efek/transisi ditulis sekali di KSL; Android dan iOS memakai output generator yang sama dan diuji dengan golden frame (WARN-14).
- Interpolasi keyframe, kurva, jendela transisi, dan animasi teks punya satu implementasi acuan (TS) yang dipakai sebagai test vector oleh Kotlin dan Swift (TUGAS 4.1).
- File project ditulis atomik (temp + fsync + rename) di setiap perubahan (WARN-07).
- Status Pro hanya dari verifikasi receipt di server (WARN-04).

Lihat `docs/decisions.md` untuk keputusan teknis dan `docs/reports/` untuk laporan tiap fase.
