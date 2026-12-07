# Pembaruan CI Cermin Publik KUSUMA ASSESSMENT (`SL10-RC8` — `agy-rc8-ci3`)

Perbaikan terarah pada skrip uji **`scripts/ci/uji-sl10-rc8-pg16.mjs`** pasca-verifikasi **GitHub Actions PG16 Run `47795274145` (`agy-rc8-ci2`)**:

- **Status Step 4–6 pada `47795274145`:** Build backend TypeScript (`Step 4`), klaster baru & ledger 48 + upgrade `42->48` + pekerja media lintas proses + backup Linux (`Step 5`), serta `14/14` integrasi backend PG16 + EXPLAIN ANALYZE + PERF-32/33 (`Step 6`) seluruhnya **LULUS PENUH**.
- **6 Perbaikan Presisi pada `scripts/ci/uji-sl10-rc8-pg16.mjs` (`Step 7`, `R01..R06`):**
  1. `has_function_privilege('public', ...)` huruf kecil menggantikan literal `'PUBLIC'` (`42704`).
  2. Verifikasi `environment_class === 'MAS_V4_PRODUCTION'` sesuai kontrak migrasi `0015`.
  3. Mengirim `p_expected_answer_reset_at: resetAt2` pasca-reset generasi `att2`.
  4. Menggunakan `p_reason_code: 'PROCTOR_INSPECTION_CLEARED'` sesuai daftar alasan resmi `0026`.
  5. Mempertahankan `p_new_continuity_nonce: n2b` saat menebus token pelanggaran antar-strike.
  6. Menjalankan uji hapus/truncate tabel append-only `exam_flag_reviews` tepat setelah baris ulasan tercipta.
- Seluruh 433 berkas aplikasi, kontrak, migrasi `0025..0028`, dan pengujian lain tetap identik byte-per-byte; status produksi tetap **`NO-GO`**.
