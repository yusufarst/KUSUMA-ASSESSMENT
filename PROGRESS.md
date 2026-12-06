# Ringkasan Pembaruan Cermin Publik KUSUMA ASSESSMENT (RC5 CI PG16 — Remediasi S04, S08, S11, dan S12)

Perbaikan asersi respons Fastify/PostgreSQL pada `scripts/ci/uji-integrasi-pg16-lengkap.mjs`:
- `S04`: Membaca `logoutGuru2.statusCode` secara langsung dari hasil `app.inject()`.
- `S08` & `S12`: Menggunakan status percobaan resmi `'SUBMITTED'` sesuai constraint `exam_attempts`.
- `S11`: Memverifikasi field `readiness: 'ready'` dan `database: 'ok'` dari `/readyz`.

Penerapan ke server produksi tetap **NO-GO**.
