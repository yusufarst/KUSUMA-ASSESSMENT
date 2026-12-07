# Pembaruan Cermin Publik KUSUMA ASSESSMENT (Persiapan CI Native PostgreSQL 16 `SL10-RC7-R3` — `agy-rc7-r3-ci1`)

Menambahkan perangkat uji CI PostgreSQL 16 tersanitasi untuk **`SL10-RC7-R3`** (`MAS-V4-SL10-RC7-R3-1000U-7200S`) sambil mempertahankan keutuhan penuh kandidat penerus `MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7`, `apps/**`, `migrations/**`, `package-lock.json`, `docs/panduan/01..05`, seluruh modul `sl10-rc7-r2-*`, serta seluruh bukti CI terdahulu:

- `scripts/ci/sl10-rc7-r3-continuity-lib.sh`: inspeksi kontinuitas produksi & staging berbasis Bash + `psql` dalam transaksi tunggal `REPEATABLE READ READ ONLY`, penegakan `statement_timeout` & `lock_timeout`, verifikasi kanonik **23 kolom inti + 4 kolom pagar `exam_maintenance_fence`**, autentikasi `unix_peer`/`sudo_unix_peer`, dan penolakan fail-closed pada skema/ledger `L35_STAGING_LEGACY` maupun kegagalan kueri/kunci advisory.
- `scripts/ci/sl10-rc7-r3-safety-lib.sh`: pembantu ketahanan Linux bebas `mktemp` (`r3_assert_no_symlink_chain`, `r3_create_exclusive_run_dir`, `r3_safe_remove_run_owned_dir`, `r3_validate_tar_gz_safe`, `r3_verify_cgroup_v2_limits`, `r3_write_safety_state_atomic`, `r3_terminate_process_group_verified`).
- `scripts/ci/sl10-rc7-r3-continuity-contract.mjs`: kontrak kolom 23+4, digest manifest `L42`/`L44`/`L35`, validator timestamp UTC ketat, dan verifikator paritas Bash R3.
- `scripts/ci/uji-sl10-rc7-r3-pg16.mjs`: rangkaian uji PostgreSQL 16 native end-to-end di GitHub Actions Ubuntu (`ubuntu-24.04`) yang mengeksekusi langsung `sl10-rc7-r3-continuity-lib.sh` dan `sl10-rc7-r3-safety-lib.sh` terhadap instans PostgreSQL 16 nyata, menguji isolasi transaksi tunggal, peer Unix socket + RLS, penolakan `L35_STAGING_LEGACY`, serta abort mid-run oleh watchdog melalui `runSl10Rc7R2SessionCore`.
- `.github/workflows/penerimaan-pg16.yml`: menambahkan langkah ke-8 (`uji-sl10-rc7-r3-pg16.mjs`) dan unggahan artefak `hasil-sl10-rc7-r3-pg16-${{ github.sha }}`.

Status produksi tetap **`NO-GO`**, `A07 = OWNER DEFERRED (#C89A35)`, `Sustained500_90m = OWNER WAIVED / NOT TESTED`, dan eksekusi host/stres produksi belum dijalankan (`hostExecutionOccurred=false`).
