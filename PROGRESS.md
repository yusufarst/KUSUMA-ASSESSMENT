# Pembaruan Cermin Publik KUSUMA ASSESSMENT (SL10-RC7 CI Fix Isolasi Sesi Probe & Urutan Uji L44)

Perbaikan minimal pada skrip uji CI `scripts/ci/uji-sl10-rc7-smoke-pg16.mjs` (kandidat imutabel `MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7` dan sumber aplikasi tidak berubah):

- Memisahkan akun siswa uji khusus (`STU-PROBE`) serta menutup sesi regresif Bagian B sebelum skenario `S01_SYNC_LOGIN_1000` dimulai (agar SAS Global Single Active Session pada kohort siswa `S01..S20` bersih tanpa konflik `409 ACTIVE_SESSION_EXISTS`).
- Menjalankan uji hash ledger L44 termodifikasi (`UNSUPPORTED_SCHEMA`) sebelum uji penghapusan tabel (`MISSING_REQUIRED_OBJECT`).
