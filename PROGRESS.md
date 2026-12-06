# Pembaruan Cermin Publik KUSUMA ASSESSMENT (SL10-RC7 CI Fix Skrip Uji Kontinuitas L42)

Perbaikan minimal pada skrip uji CI `scripts/ci/uji-sl10-rc7-smoke-pg16.mjs` (kandidat imutabel `MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7` dan sumber server tidak berubah):

- Mengubah nilai status fixture uji kontradiksi heartbeat L42 pada `public.exam_attempts` dari `'SELESAI'` menjadi `'SUBMITTED'` agar sesuai constraint `exam_attempts_status_check`, serta menerima kode penolakan pemeliharaan `[409, 423, 503]` pada verifikasi `/api/media/reconcile`.
