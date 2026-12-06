# Panduan teknis pemilik KUSUMA ASSESSMENT

## Posisi kandidat

L42P-R2 tetap menjadi baseline produksi 42/42 yang tidak tersentuh. Kode penerus memiliki ledger resmi 44/44: langkah 43 untuk koordinasi pemeliharaan (`0023_sl9_exam_maintenance_coordination.sql`) dan langkah 44 untuk inspeksi serta pemulihan penanda pemeliharaan media (`0024_sl9_media_maintenance_fence_recovery.sql`). Secara fisik terdapat 21 berkas di `migrations/` (satu skrip InsForge-spesifik `20261127060000` dikecualikan ke `0002`, menyisakan 20 langkah historis) dan 24 berkas di `apps/server/db/standalone-migrations/` (termasuk varian bootstrap produksi `0003p`), sebagaimana dipetakan di catatan pemetaan migrasi. Produksi sekolah tetap berstatus NO-GO sampai staging terisolasi untuk kandidat yang sama dan penerimaan pemilik selesai.

## Arsitektur dan konfigurasi

Aplikasi memakai frontend React/Vite di `apps/web`, layanan Node.js/Fastify di `apps/server`, dan PostgreSQL 16. Gerbang Nginx sekolah menangani HTTPS, berkas versi aplikasi, dan pengiriman internal media yang sudah diotorisasi. Migrasi historis ada di `migrations`. Langkah PostgreSQL mandiri dan ledger resmi berada di `apps/server/db/standalone-migrations` dan `apps/server/src/db/migrationManifest.ts`. Skrip operasional dan runner sintetis masing-masing berada di `scripts/ops/school-local` dan `scripts/ci` (kolektor kesehatan host tetap privat dan tidak dipublikasikan ke cermin publik).

Gunakan hanya origin, lokasi media privat, sertifikat, endpoint basis data, dan kredensial sesuai lingkungan. Backend memverifikasi sesi serta cakupan peran untuk setiap operasi. Siswa memiliki satu sesi aktif. Akun staf dapat memiliki sesi independen dan beralih peran sesuai penugasan. Token sesi ujian digunakan untuk masuk ujian resmi. Otorisasi media mengikuti sesi dan kepemilikan percobaan. Simpan konfigurasi sensitif di penyimpanan rahasia lingkungan yang sesuai.

## Verifikasi PostgreSQL 16

CI terisolasi lulus penuh (9/9 tonggak) pada PostgreSQL 16.16 untuk bootstrap 44 langkah dan upgrade 42→44 (`https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47638587046`, commit `497bcac7ad247a86525de724a6cd3c157a8211a8`). Uji memeriksa hash ledger 44 langkah, rollback pada 43/44 sebelum pencatatan langkah, preservasi jawaban sebelumnya, proteksi lintas sesi dari koneksi independen (masuk/lanjut ujian resmi, perubahan periode ketika ujian aktif, masuk latihan saat pemeliharaan, pencabutan otorisasi), rencana indeks PostgreSQL 16 (`Index Scan` pada `exam_answers` dan `exam_attempts`), orkestrasi 3 pekerja media lintas proses termasuk SIGKILL, pencabutan sesi, karantina unggahan tak terkomit, pemindahan pensiunan, audit `MEDIA_RECONCILE_RECOVER`, serta pencadangan dan pemulihan terisolasi `pg_dump`/`psql`.

Untuk mengulang pada mesin uji lokal, runner `scripts/ci/uji-pg16-koordinasi.mjs` menerima direktori biner native PostgreSQL 16 di dalam workspace. Runner membuat klaster sintetis baru pada loopback port 18644, membatasi koneksi dan memeriksa versi serta direktori data sebelum menjalankan SQL. Pada pemeriksaan lokal Windows biner native PostgreSQL 16 belum tersedia sehingga pembuktian PG16 mengandalkan runner CI GitHub Actions tersebut.

## Pemeliharaan media dan penanda

Penanda yang sudah disimpan tetap berlaku jika pekerja terputus (`UNKNOWN` fail-closed untuk mutasi destruktif dan penerimaan ujian baru). Operator Admin sah dapat memeriksa penanda lewat `GET /api/media/reconcile/fence` dan menjalankan pemulihan berpagar lewat `POST /api/media/reconcile/recover` (wajib status `INACTIVE`, konfirmasi eksplisit `X-Action-Confirmed`, `Idempotency-Key`, re-autentikasi `X-Reauth-Password`, alasan 10–300 karakter, serta penanda `takeover_revoked_session` eksplisit hanya setelah sesi pemilik sebelumnya dipastikan dicabut/berakhir). Rotasi atomik `fence_id` dan jurnal rekonsiliasi menjaga keutuhan berkas aktif serta jawaban sebelum mengizinkan masuk ujian kembali.

## Penerimaan terisolasi

Verifikasi identitas kandidat dan hash payload. Uji ledger, pemeliharaan, pemulihan sesi, integritas jawaban, dan tanda terima dengan data sintetis. Jalankan uji kapasitas serta ketahanan hanya di staging yang disetujui. Simpan hasil sesuai cakupan lingkungan.

## Batas diagnostik

Pemeriksaan peramban dan emulasi Windows Git Bash tidak mengesahkan kondisi host Linux sekolah atau status perangkat fisik (root, jailbreak, emulator). Status kontinuitas tanpa penyaring periode pada kode penerus memakai seluruh periode. Validasi integritas dan kemampuan pulih cadangan host nyata harus mengikuti uji pulih di staging/host. Pengelolaan layanan istimewa masih memerlukan kontrak alat dan pengujian pemilik. Split DNS dan penerimaan pemulihan setelah boot masih menunggu keputusan operasional.

## Pemantauan dan pemulihan

Periksa waktu snapshot, status layanan, sertifikat, ukuran ruang tersisa, penanda pemeliharaan media, dan antrian basis data dari dasbor Admin (`Sistem & Pengaturan › Kesehatan Server`). Nilai kosong atau tidak valid perlu ditelusuri ke sumber diagnostik. Snapshot lama tidak cukup untuk keputusan pemeliharaan. Cadangkan konfigurasi dan data sesuai prosedur sekolah dan uji pemulihan di lingkungan terpisah dengan data sintetis. Simpan hasil pemeriksaan hash, pemulihan, dan status cadangan.

Sebelum pembaruan, cocokkan hash kandidat dan ledger, pastikan prasyarat runtime serta reversibilitas paket, dan verifikasi penerimaan pemilik. Jika terdapat gangguan pada penyimpanan jawaban atau kesehatan layanan, hentikan perubahan lanjutan, pertahankan bukti, dan gunakan prosedur pemulihan yang telah disetujui.
