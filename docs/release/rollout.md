# Checklist build rilis & staged rollout (TUGAS 7.3)

## Sebelum build rilis
- [ ] Gate beta terpenuhi: crash-free ≥ 99%, export success ≥ 97%, tidak ada bug P0 (PRD §8.7)
- [ ] `docs/spike-report.md` terisi dari perangkat fisik; gate performa lulus
- [ ] Golden-frame test lulus di ≥ 1 Android fisik per vendor chipset (Snapdragon, MediaTek, Exynos) + 1 iPhone
- [x] Alur hapus akun di app (`DELETE /v1/me`)
- [ ] Halaman web permintaan hapus akun (wajib Play) — **belum ada**
- [ ] Kebijakan privasi final (ditinjau hukum) dipublikasikan di URL publik
- [ ] Data safety form (Play) & App Privacy (App Store) diisi dari `data-safety.md`
- [ ] Produk langganan `klipr_pro_monthly`, `klipr_pro_yearly` dibuat di Play Console & App Store Connect; RTDN Pub/Sub dan App Store Server Notifications V2 diarahkan ke `/v1/webhooks/{google,apple}`
- [ ] Secret production terpasang (JWT, DB, S3, Sentry, service account Play); `APPLE_ENVIRONMENT=Production`
- [ ] Store listing id/en: screenshot, video promo, kata kunci ASO "edit video", "color grading", "LUT"

## Build
```bash
cd apps/mobile
eas build --profile production --platform all
eas submit --profile production --platform android   # track production, status draft, rollout 10%
eas submit --profile production --platform ios
```

## Staged rollout
| Tahap | Persentase | Tahan minimal | Lanjut jika | Hentikan / rollback jika |
|---|---|---|---|---|
| 1 | 10% | 48 jam | crash-free ≥ 99.5%, export success ≥ 98%, tidak ada lonjakan error API | crash-free < 99% atau bug P0 |
| 2 | 50% | 72 jam | sama | sama |
| 3 | 100% | — | | |

Android: Play Console → Production → "Manage rollout". iOS: Phased Release for Automatic Updates (7 hari) + jeda manual bila perlu.

Pantau: Sentry (app & API), dashboard export_started/export_completed, latensi & error rate API, log webhook billing.
