# Pembaruan Cermin Publik KUSUMA ASSESSMENT (Perbaikan Setup Klaster Uji CI `SL10-RC7-R3` — `agy-rc7-r3-ci2`)

Menindaklanjuti kegagalan penyiapan basis data pada eksekusi CI `47734339857` (`agy-rc7-r3-ci1`, commit `37a66ff6b9e5142c0d59814f402d618111d9d629`) yang menunjukkan langkah 5, 6, dan 7 lulus penuh sedangkan langkah 8 gagal pada baris 296 karena guard migrasi `0003p` (`SL9_PRODUCTION_BOOTSTRAP_VIOLATION` menolak pembuatan `mas_v4_sl2_test_run_*` di luar `mas_v4_prod` pada klaster staging), revisi `agy-rc7-r3-ci2` memutakhirkan:

1. `scripts/ci/uji-sl10-rc7-r3-pg16.mjs`:
   - Mengarahkan pengujian `L44_PROD` setelah rangkaian uji aktivitas & konsistensi snapshot `L42_PROD` dengan memutakhirkan `mas_v4_prod` pada klaster `16/mas_v4_prod` melalui langkah migrasi `43–44` dari `PRODUCTION_MIGRATION_MANIFEST` secara sah dan memeriksa `VERIFIED_INACTIVE_L44`.
   - Menempatkan aturan `local all postgres peer map=r3cipeer` pada awal `pg_hba.conf` sebelum aturan `scram-sha-256` bawaan `initdb`, serta menambah margin waktu uji `statement_timeout` dan *concurrent snapshot*.
2. `scripts/ci/sl10-rc7-r3-safety-lib.sh`:
   - Mengecualikan proses zombi Linux berstatus `Z` pada `r3_pgid_alive_count()` agar terminator grup proses terverifikasi tidak terpengaruh proses induk yang belum selesai `wait()`.

Seluruh kandidat penerus (`MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7`), `apps/**`, `migrations/**`, `package-lock.json`, `docs/panduan/01..05`, modul `sl10-rc7-r2-*`, serta bukti CI terdahulu tetap imutabel (`NO-GO`, `A07 = OWNER DEFERRED`, `Sustained500_90m = OWNER WAIVED / NOT TESTED`).
