# Pembaruan CI Cermin Publik KUSUMA ASSESSMENT (`SL10-RC8` — `agy-rc8-ci6`)

Perbaikan terarah 1 alias SQL pada **migrasi `0028`** (`canonical_items`) dan pembaruan **`migrationManifest.ts`** (`seqNo 48`) pasca-verifikasi **GitHub Actions PG16 Run `47800326679` (`agy-rc8-ci5`)**:

- **Status Step 4–6 & `R01..R04` pada `47800326679`:** Build backend TypeScript (`Step 4`), ledger 48 & media/backup (`Step 5`), `14/14` integrasi backend PG16 (`Step 6`), serta seluruh suite `R01`, `R02`, `R03` (termasuk cakupan `GURU` MTK/BIO), dan `R04` (`suitesPassed: 4`) seluruhnya **LULUS**.
- **Perbaikan `agy-rc8-ci6` (`0028` & `migrationManifest.ts`):** Mengubah alias korelasi `CROSS JOIN LATERAL public._sl5_score_item(...) AS sc` -> `AS sct` (`sct.o_status`) agar tidak bertabrakan dengan alias `FROM sim_cohort sc` (`SQLSTATE 42712`) pada cabang `v_sample_size >= 5` di `R05`.
- Seluruh 432 berkas lainnya tetap identik byte-per-byte dari `agy-rc8-ci5`; status produksi tetap **`NO-GO`**.
