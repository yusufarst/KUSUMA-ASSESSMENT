# Panduan Administrator KUSUMA ASSESSMENT

Masuk lewat Staf Sekolah. Pilih menu berdasarkan pekerjaan. Nama akun di pojok membuka Profil saya (termasuk pilihan ukuran teks antarmuka non-ujian), panduan peran, dan perubahan kata sandi, sedangkan tombol Notifikasi menampilkan pengumuman aktif dan status bacanya.

## Menyiapkan ujian

1. Periksa periode, siswa, guru, dan pengawas. Lengkapi paket, sesi, ruang, peserta, dan penugasan sesuai urutan persiapan beranda Admin.
2. Buka Persiapan Ujian › Kesiapan Ujian. Pilih ruang dan sesi untuk melihat kelompok, pembagian paket, serta pengawas. Gunakan Semua Tanggal untuk meninjau sesi lama dan Pemeriksaan Bentrok Jadwal sebelum aktivasi.
3. Tinjau ringkasan sebelum menyetujui perubahan. Baca kembali dampak dan identitas yang terpengaruh bila sistem meminta konfirmasi.

## Pelaksanaan dan hasil

Gunakan Pelaksanaan untuk pemantauan, denah kursi, penangguhan/pemulihan perangkat, dan dokumen resmi A4. Gunakan Hasil & Laporan untuk nilai dan ekspor buku kerja Excel. Pilih periode yang sesuai sebelum meninjau atau mengekspor. Batasi akses dokumen sesuai tugas sekolah.

## Kesehatan layanan dan pemeliharaan media

Buka Sistem & Pengaturan › Kesehatan Server. Pilih Muat ulang untuk memperbarui pembacaan. Buka Diagnostik layanan dan cadangan untuk melihat tanggal pembacaan. Jika keadaan ujian belum diketahui atau ujian berjalan, pemeliharaan media tidak tersedia. Hubungi pengelola sistem untuk memeriksa layanan atau memvalidasi cadangan.

Di bagian Pemeliharaan media, periksa status penanda pemeliharaan sebelum menyelaraskan jurnal. Bila penanda masih aktif akibat pekerja sebelumnya terhenti dan status ujian sudah dipastikan tidak aktif, gunakan tombol Pulihkan Penanda Media dengan mengisi alasan tertulis dan konfirmasi ulang kata sandi Admin. Jika penanda dimiliki sesi Admin lain yang masih aktif, cabut sesi pemilik terlebih dahulu di menu Akun & Sesi Aktif sebelum melakukan pengambilalihan.

Periksa waktu pembacaan dan status setiap sumber sebelum mengambil tindakan. Simpan pesan penolakan dan waktu kejadian untuk panitia bila rekonsiliasi media terputus. Hindari pengulangan permintaan selama panitia memeriksa penyelesaiannya. Uji CI PostgreSQL 16 terisolasi mencakup penolakan pemeliharaan selama ujian lintas periode serta pemulihan penanda antar-pekerja. Penanganan rekonsiliasi host nyata tetap memerlukan verifikasi di staging/host.

## Identitas, izin, dan laporan

Cocokkan periode, ruang, dan kelompok yang ditampilkan sebelum mengubah daftar peserta atau tugas pengawas. Gunakan filter untuk membatasi dasbor dan laporan. Data siswa, kode sesi, dan hasil ujian hanya dibagikan kepada pihak berwenang. Bila akses ditolak, periksa peran yang aktif dan minta koreksi penugasan melalui pengelola akun sekolah.

Tampilan kesehatan menyajikan waktu pembacaan terakhir. Status lama atau gagal dibaca memerlukan rujukan ke pengelola sistem. Tanggal cadangan menunjukkan usia berkas. Kemampuan memulihkan isinya membutuhkan pemeriksaan tersendiri.
