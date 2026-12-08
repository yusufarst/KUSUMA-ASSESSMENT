# Checkpoint Publikasi CI PostgreSQL 16 — `agy-rc11-ci1`

Checkpoint tersanitasi ini menyiapkan kode sumber server, migrasi SQL `0029`, dan skrip uji terisolasi untuk verifikasi **PostgreSQL 16 nyata** pada GitHub Actions (`.github/workflows/penerimaan-pg16.yml`) bagi kandidat rilis:

- **Release ID:** `MAS-V4-SL9-RELEASE-2026-12-08-L49P-KUSUMA-RC11`
- **Backend Candidate SHA-256:** `f706e3ecbf015458fb1c16455c6696502fb29e1c9808feceb348880b7ca1b750`
- **SQL Migration 0029 SHA-256:** `890c28e47197fd2dc181c32709f7f150cabbbcf73db9a980ffcedc4f58109556`
- **Ledger Target:** 49/49 (`staging: 74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86`, `production: 13afe33e73e00949d14a5f1c81e74fc14c4df57a848e3146884b0b58f67be0f8`)
- **Status Penerapan Produksi:** `NO-GO` (menunggu hasil CI PostgreSQL 16, penerimaan staging host sekolah, uji perangkat fisik, dan persetujuan pemilik).

## Cakupan Perubahan Terhadap `agy-rc8-ci6`
1. Penambahan migrasi SQL `0029_sl11_rc11_unified_monitoring_projections.sql` dan langkah ke-49 pada `migrationManifest.ts` (langkah 1..48 identik).
2. Mesin pemantauan terpadu di server (`projectionCache.ts`, `rpcRegistry.ts`, `gateway/routes.ts`, `apiAdmissionLimiter.ts`, `realtime/hub.ts`, `healthRoutes.ts`, `app.ts`, dan unit test `sl11-rc11-monitoring-engine.unit.test.ts`).
3. Skrip uji PostgreSQL 16 nyata `scripts/ci/uji-sl11-rc11-pg16.mjs` beserta ketergantungan seeder sintetis RC11 (`sl10-rc11-r1-{ack-contract,continuity-contract,adapter,session-core}.mjs`), pembaruan langkah ledger 49 pada skrip uji PG16 sebelumnya, dan pendaftaran langkah uji pada `.github/workflows/penerimaan-pg16.yml`.
