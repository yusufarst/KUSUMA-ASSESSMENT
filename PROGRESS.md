# Ringkasan Pembaruan Cermin Publik KUSUMA ASSESSMENT (RC6 CI2 — Perbaikan Seed Cakupan Guru S14)

Perbaikan 1 baris fixture sintetis `S14` pada `scripts/ci/uji-integrasi-pg16-lengkap.mjs`:

- Paket non-mapel guru (`INF-CI`, `BIO-CI`) pada benih 1.020 paket aktif kini memakai `owner_staff_id = NULL` (`CASE WHEN g % 3 = 1 THEN $3 ELSE NULL END`) agar sesuai kebijakan RLS guru (`0016`: `owner_staff_id = current_teacher_id() OR mapel IN assigned_mapel`) dan menguji isolasi tepat 340 paket `MTK-CI` serta penegasan `packageMeta === null` untuk paket di luar mapel guru.
- Zero perubahan pada kode produksi aplikasi atau migrasi database.

Penerapan ke server produksi tetap **NO-GO**.
