# Verifikasi CI Cermin Publik KUSUMA ASSESSMENT (`SL10-RC8` — `agy-rc8-ci1`)

Cabang sinkronisasi cermin publik **`agy-rc8-ci1`** untuk menjalankan uji penerimaan penuh **PostgreSQL 16.16 Native** pada GitHub Actions atas pembaruan aplikasi **SL10-RC8 (`L48P`, ledger `48/48`)** tanpa menyentuh server produksi sekolah maupun mengubah status **NO-GO**:

- **Dasar & invarian tetap utuh:** Berasal dari `agy-rc7-r3-final` (`dd75cd46c491bb822ab8627ca5888ea09bb4be65`), menjaga `migrations/**`, kontrak API `apps/server/contracts/**`, migrasi `seqNo 1..44`, serta skrip uji historis `uji-sl10-rc6-r2-smoke-pg16.mjs`, `uji-sl10-rc7-smoke-pg16.mjs`, `uji-sl10-rc7-r2-smoke-pg16.mjs`, dan `uji-sl10-rc7-r3-pg16.mjs` tanpa perubahan.
- **Pembaruan aplikasi SL10-RC8 (`seqNo 45..48`):**
  1. `0025_sl10_wp01_wp03_authoritative_answer_incident_integrity.sql`: integritas jawaban otoritatif, anti-multi-tab, pencabutan refresh token, dan pengelompokan insiden.
  2. `0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql`: tata kelola pengawas (force-finish, perpanjangan, mark-finished-not-cheating, pembukaan penguncian), penahanan nilai hasil saat aktif, dan log insiden siswa.
  3. `0027_sl10_wp07_deterministic_question_option_stimulus_order.sql`: urutan soal, opsi, dan grup stimulus deterministik tersimpan di `exam_attempts`.
  4. `0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql`: tinjauan pasca-ujian, analitik item, dan ekspor forensik percobaan ujian.
  5. Pembaruan server (`apps/server/src/**`, `trustedIp.ts`, `apiAdmissionLimiter.ts`) dan antarmuka (`apps/web/src/**`, `_headers`, `index.html`, `vite.config.ts`) dengan nol pengecualian pemindai rahasia (`exceptions: []`).
- **Rangkaian Uji CI PG 16.16 (`penerimaan-pg16.yml`):**
  - `scripts/ci/uji-pg16-koordinasi.mjs` + `uji-ledger-pg16.mjs` (48 langkah segar `0 -> 48`, rollback & reaplikasi `43..48`).
  - `scripts/ci/uji-integrasi-pg16-lengkap.mjs` (eksekusi lengkap 48 migrasi + S01..S14 dengan parameter kontinuitas terbaru).
  - `scripts/ci/uji-sl10-rc8-pg16.mjs` (`R01..R06`: dual-schema bootstrap `0->48` staging + `0003p` prod, upgrade `L42/L44 -> 48`, audit privilige helper, seluruh RPC `0025..0028`, pembatas laju `429`, redaksi jawaban F12, allowlist `#142`, dan streaming SSE nyata).
- **Status Penerimaan:** `NO-GO`. Uji ini memverifikasi kandidat RC8 pada PG 16.16 Linux CI sintetis sebelum penyegelan arsip kandidat RC8 dan penyusunan perkakas pendamping offline `SL10-RC8-R1`.
