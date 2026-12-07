# Pembaruan CI Cermin Publik KUSUMA ASSESSMENT (`SL10-RC8` — `agy-rc8-ci2`)

Perbaikan terarah pasca-temuan pada **GitHub Actions PG16 Run `47793446562` (`agy-rc8-ci1`)**:

- **Yang sudah lulus pada `47793446562`:** Step 4 (`npm ci` + `npm run build` backend TypeScript pada Node 24 / Ubuntu 24.04) **LULUS**.
- **Akar masalah Step 5 (`scripts/ci/uji-ledger-pg16.mjs`):** `fixtureRows()` menggunakan `SELECT *` pada `public.exam_attempts` dan `public.exam_answers` sebelum loop peningkatan `42 -> 48`. Karena migrasi `0025..0028` menambahkan kolom baru pada kedua tabel tersebut, `SELECT *` mengubah jumlah kunci objek setelah migrasi `45` diterapkan.
- **Perbaikan `agy-rc8-ci2`:** Memproyeksikan daftar kolom eksplisit baseline `seqNo 42` pada `fixtureRows()` agar seluruh nilai rekaman inti tetap terverifikasi ketat di setiap rollback dan reaplikasi `43..48`, sementara seluruh 433 berkas aplikasi, kontrak, migrasi `0025..0028`, dan pengujian tetap identik byte-per-byte terhadap `agy-rc8-ci1`.
- **Status Produksi:** Tetap **`NO-GO`**.
