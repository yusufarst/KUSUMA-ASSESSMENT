# Pembaruan Cermin Publik KUSUMA ASSESSMENT (agy-rc7-r2-ci4: Konsolidasi Fix `env.ts` CI & Kunci Sesi Lintas Restart `S18`)

Menyatukan seluruh perbaikan teruji dari revisi `ci2` ([`47691989813`](https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47691989813)) dan `ci3` ([`47692355152`](https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47692355152)) secara serempak:

- **`scripts/ci/sl10-rc7-r2-session-core.mjs`:**
  1. Mempertahankan `sanitizedPublicMirrorEnvTsSha256` (`0c411c1909275b694c8037ae8896c4ddc5565e5735b0ba27d06d052d664839ea`) secara ketat **hanya** untuk bounded CI smoke (`smokeOnly: true && hostExecutionOccurred !== true`), sementara eksekusi host staging tetap mengunci hash `a387afff441bee8c648c9e9e5a3967a266fc289b294406a676bc2788ff581c72`.
  2. Mengangkat `sessionJwtSecret` dan `sessionCookieSecret` ke cakupan sesi `runSl10Rc7R2SessionCore` sehingga pekerja pengganti setelah restart terkendali `S18_CONTROLLED_WORKER_FAULT` tetap memvalidasi token sesi aktif pada `S19`, `S20`, `S11`, dan `S12`.
- **`scripts/ci/uji-sl10-rc7-r2-smoke-pg16.mjs`:** Menggunakan `NATIVE_STAGING_PROFILE.rootIdentityFile` langsung dari `apps/server/dist/db/isolationGuard.js` tanpa string jalur privat serta menyertakan pesan error kontekstual pada asersi tabrakan `DISPOSABLE_DB_ALREADY_EXISTS`.
- **Invarian Terjaga:** Zero perubahan terhadap `apps/**`, `migrations/**`, `docs/panduan/**`, `evidence/**`, `sl10-rc6-r2*`, dan `sl10-rc7-*`; produksi tetap **NO-GO**.
