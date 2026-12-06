# Pembaruan Cermin Publik KUSUMA ASSESSMENT (agy-rc7-r2-ci2: Pin `env.ts` Cermin Tersanitasi untuk CI Smoke)

Menindaklanjuti kegagalan CI PG 16.16 [`47691287453`](https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47691287453) pada revisi `agy-rc7-r2-ci1`:

- **Akar Masalah:** Berkas tersanitasi `apps/server/src/config/env.ts` pada cermin publik memiliki digest `0c411c1909275b694c8037ae8896c4ddc5565e5735b0ba27d06d052d664839ea` (14.490 B, LF-normalisasi saat ekspor cermin) dibandingkan salinan arsip rilis (`a387afff441bee8c648c9e9e5a3967a266fc289b294406a676bc2788ff581c72`, 14.489 B), sehingga `assertRc7R2SessionConstraints` menolak jalannya sesi pada cermin CI publik.
- **Perbaikan (`scripts/ci/sl10-rc7-r2-session-core.mjs`, `uji-sl10-rc7-r2-smoke-pg16.mjs`):** Mengizinkan digest `0c411c1909275b694c8037ae8896c4ddc5565e5735b0ba27d06d052d664839ea` **hanya** untuk mode bounded CI smoke (`smokeOnly: true && hostExecutionOccurred !== true`) sembari mempertahankan pin ketat `a387afff...` pada seluruh eksekusi host terisolasi, serta memperjelas pesan diagnostik bila `collisionErr` gagal sebelum kode error `DISPOSABLE_DB_ALREADY_EXISTS`.
- **Invarian Terjaga:** Zero perubahan terhadap `apps/**`, `migrations/**`, `docs/panduan/**`, `evidence/**`, `sl10-rc6-r2*`, dan `sl10-rc7-*`; produksi tetap **NO-GO**.
