# Ringkasan Pembaruan Cermin Publik KUSUMA ASSESSMENT (RC6 CI1 — Remediasi CLS, Paginasi Server Nyata & S14 PG16)

Pembaruan kode aplikasi dan integrasi CI PostgreSQL 16 untuk kandidat `RC6` (`L44P`, tanpa migrasi skema baru):

- Remediasi pergeseran tata letak (`CLS <= 0.1`): penstabilan metrik font `Inter Fallback`, reservasi tinggi motto & pemindahan peringatan offline di `LoginPage`, inisialisasi grup sidebar aktif & lazy dialog di `RoleShell` / `StudentDashboardPage`, lebar badge konstan di `DataSourceModeBadge`, tombol muat ulang stabil tanpa pergeseran ikon, serta tata letak kolom & tinggi minimum konsisten.
- Paginasi server-side nyata paket soal dan bank soal (`GET /api/admin/catalog/packages` dan `GET /api/admin/catalog/questions`) dengan penerapan cakupan peran (`ADMIN`/`GURU`) dan periode aktif sebelum `LIMIT`/`OFFSET`, agregasi `facets`/`summary` akurat dari database, serta penghapusan batas 500 baris pada `listAdminPackages`.
- Penambahan skenario `S14` pada `scripts/ci/uji-integrasi-pg16-lengkap.mjs` untuk memverifikasi `1.020` paket aktif (`+30` paket periode lama terisolasi), `1.050` butir soal, penolakan `SISWA`/`PENGAWAS` (`403`), cakupan `GURU` sesuai mapel, escape `ILIKE`, dan `EXPLAIN ANALYZE` di PostgreSQL 16.

Penerapan ke server produksi tetap **NO-GO**.
