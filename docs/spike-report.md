# Spike report — Fase 1 (engine video)

> **Status: BELUM DIUKUR.** Gate fase 1 (preview 1080p ≥ 30 fps di HP mid-range) **belum terbukti**. Pengembangan dilakukan di Windows tanpa perangkat fisik maupun Mac. Angka di bawah wajib diisi dari perangkat fisik (WARN-13); angka emulator tidak sah.

## Yang sudah terverifikasi tanpa perangkat

| Pemeriksaan | Hasil | Bukti |
|---|---|---|
| Kotlin engine terkompilasi terhadap Media3 1.11.1 + Expo SDK 58 | lulus | `:klipr-engine-android:compileDebugKotlin` |
| Unit test JVM engine Android (vector bersama, parser, patch, plan) | 16/16 lulus | `testDebugUnitTest` |
| Interpolasi TS = Kotlin (toleransi 1e-9) | lulus | `SharedVectorsTest` |
| Referensi CPU grading + golden frame | 31 test lulus, 12 golden | `packages/shaders` |
| Kompilasi GLSL/Metal hasil generator | **belum** (glslang diblokir di mesin dev; jalan di CI) | job `shaders`, `metal` |
| Engine iOS terkompilasi | **belum** (butuh macOS; jalan di CI) | job `ios` |
| Golden frame di GPU | **belum** (butuh perangkat/emulator GPU) | `GoldenFrameTest`, `SharedVectorsTests.testGradingGoldenFrames` |

## Prosedur pengukuran

1. Build release (`eas build --profile staging`), pasang di perangkat.
2. Settings → Benchmark performa → pilih video uji **1080p30, 60 detik, H.264** (file sama untuk semua perangkat).
3. Skenario otomatis: exposure + kurva + LUT 33 titik + 2 efek (vignette, grain).
4. "Jalankan uji preview (20 dtk)", lalu "Jalankan uji ekspor". Ketuk "Salin hasil" dan tempel JSON ke tabel di bawah.
5. Ulangi setelah HP dingin; catat suhu ruangan.

## Hasil

| Perangkat | Chipset | Kelas | Preview tinggi | FPS rata-rata / min | Dropped | Frame time | RAM maks | Seek | Export 60 dtk 1080p30 | Thermal |
|---|---|---|---|---|---|---|---|---|---|---|
| _(isi)_ | | low | | | | | | | | |
| _(isi)_ | | mid | | | | | | | | |
| _(isi)_ | | high | | | | | | | | |
| _(isi iPhone)_ | | — | | | | | | | | |

## Gate

- [ ] Preview 1080p ≥ 30 fps di HP mid-range (Snapdragon 7-series / A14+)
- [ ] Export 60 dtk 1080p30 < 60 dtk di HP mid-range
- [ ] RAM < 600 MB saat editing normal

Jika gate gagal: berhenti sebelum Fase 3, tulis analisis (profil GPU per pass dengan Android GPU Inspector / Xcode Metal capture; kandidat: gabungkan pass efek+grade, turunkan preview ke 720p, engine C++ bersama).
