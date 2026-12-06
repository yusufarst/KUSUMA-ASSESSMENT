# Pembaruan Cermin Publik KUSUMA ASSESSMENT (agy-rc7-r2-ci3: Persistensi Kunci Penandatanganan Sesi Lintas Restart S18)

Menindaklanjuti hasil CI PG 16.16 [`47691989813`](https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47691989813) pada revisi `agy-rc7-r2-ci2`:

- **Capaian Terverifikasi pada `ci2`:** `emptyDbDefectReproduction` (`MIGRATION_LEDGER_MISSING`), penolakan 5 target tidak aman + `DISPOSABLE_DB_DROP_FORBIDDEN`, penolakan tabrakan DB tanpa menghapus DB eksisting (`DISPOSABLE_DB_ALREADY_EXISTS`), pembersihan kegagalan bootstrap (`droppedDb=true`, `removedMediaRoot=true`), perambatan eksplisit `SL10_RC7_R2_CLEANUP_FAILED`, serta eksekusi `S01..S18` semuanya berjalan sukses.
- **Perbaikan (`scripts/ci/sl10-rc7-r2-session-core.mjs`):** Mengangkat pembuatan `sessionJwtSecret` dan `sessionCookieSecret` ke level sesi `runSl10Rc7R2SessionCore` (sekali per sesi), sehingga pekerja baru pasca-restart terkendali `S18_CONTROLLED_WORKER_FAULT` tetap memverifikasi token JWT/cookie aktif pada skenario `S19`, `S20`, `S11`, dan `S12` seperti restart layanan nyata.
- **Invarian Terjaga:** Zero perubahan terhadap `apps/**`, `migrations/**`, `docs/panduan/**`, `evidence/**`, `sl10-rc6-r2*`, dan `sl10-rc7-*`; produksi tetap **NO-GO**.
