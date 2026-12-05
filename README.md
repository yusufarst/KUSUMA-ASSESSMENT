# KUSUMA ASSESSMENT

Cermin tinjauan kode KUSUMA ASSESSMENT untuk alur asesmen, antarmuka React dan Vite, serta backend Node.js dan PostgreSQL.

Repositori sumber pengembangan terpisah. Cermin ini memuat kode terpilih, kontrak API, definisi skema, serta bukti penerimaan yang telah disanitasi. Host produksi, catatan sekolah, materi soal resmi, logo, Media, dan otomasi penerapan berada di luar cermin.

## Orientasi pengembangan

- `apps/web/src` memuat alur antarmuka Admin, Guru, Pengawas, dan Siswa.
- `apps/server/src` memuat aturan sesi, ruang lingkup peran, ujian, dan diagnostik.
- `migrations` dan `apps/server/db` memuat migrasi yang disetujui untuk tinjauan kode. Baca manifest sumber pelaksana saat merekonstruksi ledger.
- Dependensi mempertahankan berkas penguncian paket. Siapkan backend sintetis yang terisolasi dan isi `VITE_INSFORGE_URL` dengan alamat lokal tersebut sebelum menjalankan aplikasi. Sebagian uji integrasi dan aset sekolah memerlukan repositori sumber.
- Lihat `PROGRESS.md` dan `evidence/` untuk status verifikasi, cakupan publik, dan batas penerimaan.
