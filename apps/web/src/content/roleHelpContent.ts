// Local static help topics aligned with L41P operational manuals (FD-UNI-04).
export interface HelpTopic {
  id: string;
  title: string;
  category: string;
  summary: string;
  steps: string[];
}

export interface RoleHelpBundle {
  roleLabel: string;
  manualRef: string;
  topics: HelpTopic[];
}

export const ROLE_HELP_CONTENT: Record<'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA', RoleHelpBundle> = {
  ADMIN: {
    roleLabel: 'Administrator Sekolah',
    manualRef: 'Panduan Administrator KUSUMA ASSESSMENT',
    topics: [
      {
        id: 'adm-prep',
        title: 'Memeriksa kesiapan ujian',
        category: 'Persiapan Ujian',
        summary: 'Verifikasi kelengkapan paket, ruang fisik, peserta, sesi, dan penugasan pengawas sebelum ujian dimulai.',
        steps: [
          'Buka menu Beranda Admin untuk melihat daftar periksa 6 langkah dan kartu ringkasan kesiapan periode aktif.',
          'Buka Persiapan Ujian › Kesiapan Ujian. Pilih sel ruang dan meninjau Kelompok A/B, distribusi paket, dan pengawas.',
          'Pastikan seluruh slot pengawas ruang fisik dan penempatan peserta bernilai siap (tanpa konflik ruang atau jadwal).',
        ],
      },
      {
        id: 'adm-health',
        title: 'Memantau Kesehatan Server & Jurnal Media',
        category: 'Operasional',
        summary: 'Periksa ketersediaan layanan, ruang penyimpanan, pembaruan ruang ujian, dan status media.',
        steps: [
          'Buka menu Kesehatan Server (/admin/kesehatan) lalu gunakan tombol Segarkan bila ingin pembacaan terbaru.',
          'Status TIDAK TERSEDIA atau USANG berarti pengumpul metrik host opsional belum terpasang atau melewati batas 15 menit.',
          'Gunakan tombol Rekonsiliasi Jurnal Media dan periksa ringkasan konfirmasi bila ada entri jurnal yang tertunda.',
        ],
      },
      {
        id: 'adm-sessions',
        title: 'Kelola Sesi Aktif Lintas Peran & Pencabutan Aman',
        category: 'Akun & Keamanan',
        summary: 'Filter sesi aktif Admin, Guru, Pengawas, maupun Siswa dan cabut sesi jika ada insiden perangkat.',
        steps: [
          'Buka Data Pengguna › Aktivasi & Reset lalu pilih tab Sesi Aktif Lintas Peran.',
          'Ingat: Siswa menerapkan satu sesi masuk aktif, sedangkan Staf (Admin/Guru/Pengawas) dapat membuka beberapa perangkat.',
          'Mencabut sesi siswa memaksa keluar perangkat lama; jawaban yang sudah tersimpan di server tetap utuh.',
        ],
      },
      {
        id: 'adm-announce',
        title: 'Mengelola Pengumuman Resmi Sekolah',
        category: 'Komunikasi',
        summary: 'Publikasikan pengumuman singkat teks biasa ke dasbor peran sasaran tanpa mengganggu layar ujian siswa.',
        steps: [
          'Buka Identitas Sekolah › Kelola Pengumuman lalu klik Buat Pengumuman.',
          'Pilih peran sasaran dan periode terkait; pengumuman hanya tampil di dasbor (tidak pernah tampil saat siswa mengerjakan soal).',
        ],
      },
    ],
  },
  GURU: {
    roleLabel: 'Guru Mata Pelajaran',
    manualRef: 'Panduan Guru Mata Pelajaran KUSUMA ASSESSMENT',
    topics: [
      {
        id: 'gru-soal',
        title: 'Mengunggah Gambar Soal & Mengatur Pembahasan Latihan',
        category: 'Bank Soal',
        summary: 'Gunakan unggah seret/tempel gambar terkompresi (300 KiB standar / 500 KiB pengecualian) dan pembahasan khusus latihan.',
        steps: [
          'Di editor soal, tempel gambar langsung dari papan klip atau pilih berkas PNG/JPG/WebP.',
          'Isi kolom Pembahasan bila paket dipakai untuk Latihan dan aktifkan Review Latihan pada pengaturan paket.',
          'Jika soal beririsan dengan paket Ujian Resmi yang aktif, server otomatis merahasiakan kunci dan pembahasan saat siswa me-review latihan.',
        ],
      },
      {
        id: 'gru-analisis',
        title: 'Membaca Hasil Nilai, Analisis Butir & Kandidat Remedial',
        category: 'Evaluasi & Nilai',
        summary: 'Tinjau capaian siswa pada mapel ampuannya, indeks kesukaran/daya pembeda, serta daftar kandidat remedial berdasarkan KKM.',
        steps: [
          'Buka menu Hasil & Analisis lalu filter Periode, Paket Soal, Kelas, atau Mode.',
          'Klik tab Analisis Butir untuk menghitung tingkat kesukaran (p), daya pembeda (D), korelasi butir-total, serta sebaran pengecoh.',
          'Pada sub-tab Remedial & Pengayaan, atur batas KKM/KKTP lalu ekspor daftar siswa di bawah KKM atau duplikat paket untuk susulan/remedial.',
        ],
      },
      {
        id: 'gru-lcr',
        title: 'Melakukan Koreksi Soal Langsung & Detail Revisi',
        category: 'Pelaksanaan',
        summary: 'Perbaiki redaksi soal atau kunci selama ujian berlangsung dengan jejak audit dan pemberitahuan netral ke siswa.',
        steps: [
          'Selalu lakukan Pratinjau Perubahan sebelum konfirmasi akhir agar dampak ke peserta terhitung akurat.',
          'Klik Lihat Detail Perubahan pada monitor revisi untuk membandingkan teks sebelum dan sesudah revisi.',
        ],
      },
    ],
  },
  PENGAWAS: {
    roleLabel: 'Pengawas Ruang',
    manualRef: 'Panduan Pengawas Ruang KUSUMA ASSESSMENT',
    topics: [
      {
        id: 'pgw-token',
        title: 'Menayangkan Proyektor Token Sesi & Menjaga Kode Buka Kunci Privat',
        category: 'Mulai Sesi',
        summary: 'Proyeksikan hanya token sesi aktif ke layar depan kelas; simpan kode buka kunci peserta secara privat.',
        steps: [
          'Klik tombol Proyeksikan Token di halaman Pengawas untuk menampilkan token dan kode QR ber-kontras tinggi.',
          'Tekan Esc atau klik Tutup untuk keluar dari layar proyektor.',
          'Kode pembuka kunci pelanggaran atau tiket pindah perangkat adalah tampilan privat dan dilarang diproyeksikan.',
        ],
      },
      {
        id: 'pgw-admin',
        title: 'Daftar Hadir Digital, Kejadian Ruang & Berita Acara',
        category: 'Administrasi Ruang',
        summary: 'Catat kehadiran manual pengawas terpisah dari status sistem, catat insiden teknis/ketertiban, lalu cetak Berita Acara.',
        steps: [
          'Buka tab Administrasi Ruang untuk memperbarui kehadiran (Hadir, Terlambat, Izin, Sakit, Alpa).',
          'Jika status sistem mencatat peserta aktif sementara daftar hadir bertanda Alpa/Sakit, selesaikan tanda Konflik Rekonsiliasi.',
          'Tambahkan catatan Kejadian Ruang bila ada kendala lalu isi Berita Acara dan klik Cetak Berita Acara.',
        ],
      },
      {
        id: 'pgw-monitor',
        title: 'Chip Filter Cepat & Peringatan 10 Menit Terakhir',
        category: 'Pengawasan Aktif',
        summary: 'Gunakan chip filter 1-klik untuk segera menemukan peserta Butuh Bantuan atau Belum Submit.',
        steps: [
          'Klik chip Butuh Bantuan untuk memfokuskan peserta yang terblokir atau meminta pembukaan kunci.',
          'Saat waktu sesi tersisa 10 menit atau kurang, periksa spanduk pengingat dan pastikan seluruh peserta melakukan Kirim Ujian.',
        ],
      },
    ],
  },
  SISWA: {
    roleLabel: 'Peserta Didik (Siswa)',
    manualRef: 'Panduan Peserta Didik KUSUMA ASSESSMENT',
    topics: [
      {
        id: 'sis-masuk',
        title: 'Masuk Akun Tanpa Token & Mencetak Kartu Ujian',
        category: 'Persiapan',
        summary: 'Masuk kapan saja menggunakan username/NIS dan kata sandi; token sesi hanya diminta ketika akan masuk ruang ujian resmi.',
        steps: [
          'Setelah masuk, periksa Daftar Ujian Resmi dengan hitungan mundur jadwal berdasarkan waktu server sekolah.',
          'Jika diizinkan sekolah, klik Lihat / Cetak Kartu Ujian untuk memeriksa identitas, ruang fisik, dan kelompok penempatan Anda.',
        ],
      },
      {
        id: 'sis-shortcut',
        title: 'Pintasan Keyboard Aman Saat Mengerjakan Ujian',
        category: 'Ruang Ujian',
        summary: 'Gunakan panah kiri/kanan berpindah nomor, tombol 1–5 atau A–E pada soal PG/PGK, R untuk Ragu-ragu, dan ? untuk bantuan.',
        steps: [
          'Pintasan otomatis nonaktif saat Anda sedang mengetik di kotak isian atau saat dialog terbuka.',
          'Pastikan menekan tombol Kirim Ujian hingga muncul konfirmasi selesai di server sebelum menutup aplikasi.',
        ],
      },
      {
        id: 'sis-latihan',
        title: 'Melihat Review & Pembahasan Paket Latihan',
        category: 'Latihan Mandiri',
        summary: 'Apabila guru mengaktifkan review pada paket Latihan yang sudah dikumpulkan, pelajari hasil dan pembahasan butir soal.',
        steps: [
          'Tombol Lihat Review Latihan hanya muncul pada riwayat Latihan berstatus Selesai yang diizinkan.',
          'Untuk soal yang sedang dipakai bersama pada ujian resmi aktif, kunci jawaban dan pembahasan otomatis dirahasiakan.',
        ],
      },
    ],
  },
};

