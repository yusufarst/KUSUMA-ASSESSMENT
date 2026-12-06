# Panduan teknis pemilik KUSUMA ASSESSMENT

## Posisi kandidat

L42P-R2 tetap menjadi baseline 42/42. Kode kerja memiliki langkah ke-43 untuk koordinasi pemeliharaan. Kandidat penerus imutabel belum disegel. Produksi sekolah tetap berstatus NO-GO sampai staging terisolasi dan penerimaan pemilik selesai.

## Arsitektur dan konfigurasi

Aplikasi memakai frontend React/Vite di `apps/web`, layanan Node.js/Fastify di `apps/server`, dan PostgreSQL 16. Gerbang Nginx sekolah menangani HTTPS, berkas versi aplikasi, dan pengiriman internal media yang sudah diotorisasi. Migrasi historis ada di `migrations`. Langkah PostgreSQL mandiri dan ledger resmi berada di `apps/server/db/standalone-migrations` dan `apps/server/src/db/migrationManifest.ts`. Skrip operasional dan runner sintetis masing-masing berada di `scripts/ops/school-local` dan `scripts/ci`.

Gunakan hanya origin, lokasi media privat, sertifikat, endpoint basis data, dan kredensial sesuai lingkungan. Backend memverifikasi sesi serta cakupan peran untuk setiap operasi. Siswa memiliki satu sesi aktif. Akun staf dapat memiliki sesi independen dan beralih peran sesuai penugasan. Token sesi ujian digunakan untuk masuk ujian resmi. Otorisasi media mengikuti sesi dan kepemilikan percobaan. Simpan konfigurasi sensitif di penyimpanan rahasia lingkungan yang sesuai.

## Verifikasi PostgreSQL 16

CI terisolasi lulus pada PostgreSQL 16.16 untuk bootstrap 43 langkah dan upgrade 42→43. Uji memeriksa hash ledger, rollback sebelum pencatatan langkah, jawaban sebelumnya, serta proteksi lintas sesi dari koneksi independen. Termasuk uji masuk dan melanjutkan ujian resmi, perubahan periode ketika ujian aktif, masuk latihan saat pemeliharaan dan pencabutan otorisasi. [Hasil CI](https://github.com/yusufarst/KUSUMA-ASSESSMENT/actions/runs/47626080499).

Untuk mengulang pada mesin uji lokal, runner `scripts/ci/uji-pg16-koordinasi.mjs` menerima direktori biner native PostgreSQL 16 di dalam workspace. Runner membuat klaster sintetis baru pada loopback port 18644, membatasi koneksi dan memeriksa versi serta direktori data sebelum menjalankan SQL. Pada pemeriksaan terakhir biner lokal belum tersedia.

## Pemeliharaan media dan penanda

Penanda yang sudah disimpan tetap berlaku jika pekerja terputus. Tahan pemeliharaan lanjutan dan minta operator menyimpan identitas pekerjaan, waktu, serta statusnya. Verifikasi proses pemilik pekerjaan sudah berhenti dan cocokkan jurnal dengan lokasi berkas yang tercatat. Jika sesi asli telah dicabut, penanda tetap memblokir dan insiden memerlukan jalur pemulihan operator yang disetujui. Catat hasil validasi host dan integritas berkas sebelum mengizinkan masuk ujian kembali.

## Penerimaan terisolasi

Verifikasi identitas kandidat dan hash payload. Uji ledger, pemeliharaan, pemulihan sesi, integritas jawaban, dan tanda terima dengan data sintetis. Jalankan uji kapasitas serta ketahanan hanya di staging yang disetujui. Simpan hasil sesuai cakupan lingkungan.

## Batas diagnostik

Pemeriksaan peramban tidak mengesahkan status sistem operasi seperti root, jailbreak, atau emulator. Status kontinuitas tanpa penyaring periode pada kode penerus memakai seluruh periode. Validasi integritas dan kemampuan pulih cadangan harus mengikuti bukti terpisah. Status cadangan di UI hanya memakai umur pembacaan sumber. Pengelolaan layanan istimewa memerlukan kontrak alat dan pengujian pemilik. Split DNS dan penerimaan pemulihan setelah boot masih menunggu keputusan operasional.

## Pemantauan dan pemulihan

Periksa waktu snapshot, status layanan, sertifikat, ukuran ruang tersisa dan antrian basis data dari dasbor Admin. Nilai kosong atau tidak valid perlu ditelusuri ke sumber diagnostik. Snapshot lama tidak cukup untuk keputusan pemeliharaan. Cadangkan konfigurasi dan data sesuai prosedur sekolah dan uji pemulihan di lingkungan terpisah dengan data sintetis. Simpan hasil pemeriksaan hash, pemulihan, dan status cadangan. Jika transmisi bukti terputus, simpan log yang ada dan pastikan status pekerjaan sebelum mengulang.

Sebelum pembaruan, cocokkan hash kandidat dan ledger, pastikan prasyarat runtime serta reversibilitas paket, dan verifikasi penerimaan pemilik. Jika terdapat gangguan pada penyimpanan jawaban atau kesehatan layanan, hentikan perubahan lanjutan, pertahankan bukti, dan gunakan prosedur pemulihan yang telah disetujui.
