# Ringkasan Pembaruan Cermin Publik KUSUMA ASSESSMENT (RC5 CI PG16)

Dokumen ini mencatat pembaruan kode dan otomasi pengujian terisolasi pada cermin publik tersanitasi **KUSUMA ASSESSMENT** untuk memverifikasi implementasi **RC5 (L44P)** pada lingkungan sintetis:

1. **Observabilitas Lokal & Pelacakan Operasi (`PERF-32`, `PERF-33`)**
   - Penambahan middleware pelacakan W3C `traceparent` berbatas memori (`apps/server/src/ops/tracing.ts`) tanpa mengubah `apps/server/src/config/env.ts`.
   - Penambahan kolektor RUM lokal agregat bebas PII dengan retensi 24 jam dan batas laju (`apps/server/src/ops/rumRoutes.ts`: `POST /api/ops/rum`, `GET /api/admin/observability`).
   - Penambahan pengamat klien pasif (`apps/web/src/lib/localRum.ts`) dan panel lazy `<details>` *"Observabilitas & RUM Lokal"* pada halaman kesehatan server Admin.

2. **Templat Paket Soal & Paginasi Terbatas (`ADD-GRU-06`, `PERF-06`, `PERF-20`)**
   - Penambahan modul templat struktur paket soal bawaan & tersimpan per lingkup pengguna (`apps/web/src/lib/packageTemplates.ts`).
   - Paginasi klien terbatas 25/50/100 baris dengan `AdminPaginationBar` pada Katalog Paket Soal (`limit=500`) dan Bank Soal.

3. **Ekspansi Pengujian Integrasi Native PostgreSQL 16 di CI (`S01..S13`)**
   - Penambahan `scripts/ci/uji-integrasi-pg16-lengkap.mjs` dan pembaruan `.github/workflows/penerimaan-pg16.yml` untuk mengeksekusi 12 padanan integrasi backend PG16, `EXPLAIN ANALYZE` indeks panas (`PERF-26..29`), serta uji langsung `traceparent` dan RUM pada klaster PostgreSQL 16.16 baru yang diisolasi.

Penerapan ke server produksi tetap **NO-GO** menunggu penyelesaian tahapan penerimaan staging dan persetujuan eksplisit pemilik.
