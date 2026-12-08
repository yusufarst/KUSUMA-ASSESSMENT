# Checkpoint Koreksi Uji CI PostgreSQL 16 — `agy-rc11-ci2`

Checkpoint tersanitasi ini menerapkan **koreksi khusus skrip uji** (zero perubahan aplikasi atau artefak rilis RC11 tersegel) setelah kegagalan asersi ledger `49 !== 48` pada `scripts/ci/uji-pg16-koordinasi.mjs` (`uji-ledger-pg16.mjs`) di GitHub Actions run `48125643578`:

- **Release ID:** `MAS-V4-SL9-RELEASE-2026-12-08-L49P-KUSUMA-RC11` (tidak berubah)
- **Backend Candidate SHA-256:** `f706e3ecbf015458fb1c16455c6696502fb29e1c9808feceb348880b7ca1b750` (tidak berubah)
- **SQL Migration 0029 SHA-256:** `890c28e47197fd2dc181c32709f7f150cabbbcf73db9a980ffcedc4f58109556` (tidak berubah)
- **Ledger Target:** 49/49 (`staging: 74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86`)
- **Status Penerapan Produksi:** `NO-GO`

## Koreksi Khusus Uji pada `agy-rc11-ci2`
1. `scripts/ci/uji-ledger-pg16.mjs`: memperbarui ekspektasi ledger penuh RC11 dari `48` ke `49`, menambahkan validasi independen SHA-256 langkah ke-49 (`890c28e4...`) dan digest ledger staging 49 (`74b8ecdba...`), serta tetap mempertahankan uji upgrade historis `L42 -> L49` dengan simulasi rollback `43..49`.
2. `scripts/ci/uji-sl11-rc11-pg16.mjs`: menyelaraskan nama kolom SQL sintetis (`exam_sessions.token` + `show_score_after_submit`, `violation_logs.nama/kelas/mapel`, dan `reset_generation` dari `rpc_start_official_exam`) agar seluruh 4 suite PG16 dapat berjalan tuntas pada PostgreSQL 16.16.
