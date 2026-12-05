# Spesifikasi User Journey, Alur Navigasi & Batas Izin Berbasis Peran (MAS V4)

> **Cakupan Peran Aktual dari `Code.gs`:**
> 1. `SISWA` — Peserta Ujian Resmi
> 2. `STUDENT_PORTAL` — Peserta Latihan Mandiri *(peran sesi portal terpisah sebelum memilih paket `LAT-*`)*
> 3. `PENGAWAS` — Pengawas Ruang Ujian Resmi &/atau Monitoring Latihan Mandiri
> 4. `ADMIN` — Administrator Sekolah

---

## 1. Perbandingan Matriks Hak Akses & Batas Izin (Permissions Boundary)

| Sumber Daya / Aksi | `SISWA` (Ujian Resmi) | `STUDENT_PORTAL` (Latihan) | `PENGAWAS` | `ADMIN` |
|---|---|---|---|---|
| Lihat & kelola Master Siswa, Sesi, Ruang, Pengawas, Bank Soal | ❌ | ❌ | ❌ | ✅ |
| Lihat `questions.kunci_jawaban` saat ujian | ❌ *(diblokir RLS/kolom)* | ❌ *(diblokir RLS/kolom)* | ❌ | ✅ |
| Lihat paket latihan yang tidak ditugaskan (`PAKET_PESERTA`) | ❌ | ❌ | ❌ *(sesuai penugasan)* | ✅ |
| Mulai attempt ujian resmi / latihan & simpan jawaban sendiri | ✅ *(hanya milik sendiri, belum selesai/diblokir)* | ✅ *(hanya attempt `LAT-*` sendiri)* | ❌ | ❌ |
| Lihat monitoring Ujian Resmi | ❌ | ❌ | ✅ *(hanya `sesi_id` + `ruang_id` ditugaskan)* | ✅ *(semua sesi & ruang)* |
| Terbitkan Token Re-entry & Token Pelanggaran | ❌ | ❌ | ✅ *(hanya peserta ruang tugasnya)* | ✅ *(opsional/dukungan)* |
| Reset & Hentikan peserta | ❌ | ❌ | ✅ *(`Reset` & `Hentikan` pada ruang tugasnya)* | ✅ *(individual & massal)* |
| Lihat monitoring Latihan Mandiri | ❌ | ❌ | ✅ *(hanya `kelas` + `paket_id` ditugaskan)* | ✅ *(semua kelas & paket)* |
| Lihat nilai akhir & Unduh Lengkap 6-sheet Excel | ❌ *(nilai disembunyikan bila `SHOW_SCORE_AFTER_SUBMIT=false`)* | ✅ *(riwayat nilai latihan sendiri)* | ❌ *(nilai latihan saja di monitoring)* | ✅ |
| Cetak Kartu, Berita Acara, Daftar Hadir, Pengaturan Sekolah | ❌ | ❌ | ❌ | ✅ |

---

## 2. Journey 1 — Siswa Ujian Resmi (`SISWA`)

### 2.1 Diagram Alur & State Machine Ujian Resmi
```mermaid
flowchart TD
  A["Portal Kejujuran"] --> B["Pilih Login Peserta -> Ujian Resmi"]
  B --> C["Input Username/NIS + Password + Token Sesi"]
  C -->|Valid| D{"Perlu Re-entry?<br/>(firstLoginAt & started & !continuity)"}
  D -->|Tidak| E["Layar Konfirmasi Data, Jadwal & Tata Tertib"]
  D -->|Ya| F["Verifikasi Token Re-entry 6 Digit<br/>(Kuota Tak Terbatas)"]
  F -->|Sah| E
  E -->|Centang Setuju + Mulai| G["Ruang Pengerjaan Soal<br/>(IndexedDB + Sync + Timer Server)"]
  G -->|Keluar Tab/Fokus > 10s| H["Dialog Toleransi 25 Detik"]
  H -->|Kembali <= 25s| G
  H -->|Habis > 25s: ke-1..3| I["Akses Tertahan: Wajib Token Pelanggaran (Maks 3x)"]
  I -->|Token Sah| G
  H -->|Habis > 25s: ke-4| J["Auto-Submit DIBERHENTIKAN<br/>(Merge Jawaban Terakhir + Server)"]
  G -->|Klik Selesai & Konfirmasi / Waktu Habis| K["Submit Final & Penilaian Server"]
  K --> L["Layar Ringkasan Selesai"]
```

### 2.2 Langkah Detail & Kriteria UX
1. **Login Ujian Resmi:** Input `Username / NIS / ID Siswa`, `Password` (dengan tombol show/hide), dan `Token Ujian` (otomatis huruf kapital). Error spesifik ditampilkan inline (mis. *Jadwal belum mulai pukul HH:mm*, *Waktu berakhir*, *Sudah menyelesaikan ujian*, atau *Dihentikan Pengawas*).
2. **Layar Konfirmasi & Re-entry:**
   - Menampilkan tabel ringkas: Nama, Kelas, Sesi, Mapel, Ruang, Durasi, Jumlah Soal, Waktu Berakhir (WIB).
   - Jika `recoveryRequired === true`: tampilkan banner & input OTP 6 digit **Token Re-entry** secara langsung (diingatkan bahwa *re-entry bukan pelanggaran dan tidak memotong kuota pelanggaran*).
   - Jika sebelumnya terjadi pelanggaran tak terselesaikan saat menutup tab, arahkan ke verifikasi Token Pelanggaran.
3. **Layar Pengerjaan Soal:**
   - Soal dimuat berurutan deterministik sesuai `question_seed`.
   - Siswa dapat berpindah nomor lewat tombol `Sebelumnya`/`Berikutnya` atau `Navigasi Soal` (desktop sidebar / mobile bottom sheet).
   - Tombol `⚑ Ragu-ragu` tersimpan ke IndexedDB & server.
   - Untuk soal `BS`, tersedia tombol *"Kosongkan"* per baris jika siswa ingin mengembalikan pernyataan ke keadaan belum dijawab (`KOSONG`).
   - Tombol `↻ Refresh` memperbarui metadata/revisi soal tanpa mengubah urutan soal aktif dan tanpa mereset timer.
4. **Alur Pelanggaran (10s + 25s + Maks 3 Token):**
   - Keluar fokus/tab (atau keluar fullscreen di desktop) memulai timer lokal diam-diam selama **10 detik**. Jika kembali `< 10s`, batal tanpa peringatan.
   - Melewati **10s** -> mengirim `report_violation_pending`, lalu membuka `AlertDialog` **Peringatan 25 Detik** dengan hitung mundur jelas dan tombol utama *"Kembali ke Mode Ujian"*.
   - Menekan *"Kembali ke Mode Ujian"* dalam `<= 25s` langsung memulihkan tampilan (*optimistic UI*) dan memverifikasi ke server (`release_violation_grace`).
   - Jika `> 25s` -> hitungan pelanggaran naik (ke-1, ke-2, ke-3) -> layar menampilkan input **Token Pelanggaran 6 Digit** beserta informasi sisa kuota token (`Sisa jatah: ... dari 3`).
   - Pada pelanggaran terverifikasi **ke-4** -> flush antrean jawaban terakhir -> `submit_exam_attempt` berstatus `DIBERHENTIKAN`.
5. **Pengumpulan Akhir:**
   - Menekan *Selesai & Kumpulkan* membuka `ConfirmSubmitDialog` yang menampilkan jumlah soal terjawab, ragu-ragu, dan belum dijawab (dengan chip klik untuk melompat ke soal kosong).
   - Setelah konfirmasi, tampil layar progres submit (dengan tombol *Coba Kirim Ulang* bila koneksi putus), lalu layar hasil (`Benar`, `Salah`, `Kosong`; nilai akhir disembunyikan untuk ujian resmi bila `show_score = false`).

---

## 3. Journey 2 — Siswa Latihan Mandiri (`STUDENT_PORTAL`)

1. **Login Portal Latihan:** Hanya meminta `Username / NIS` dan `Password` (tanpa kolom Token).
2. **Dashboard Paket Latihan (`/practice`):**
   - Header profil ringkas + tombol *Perbarui*, tombol *Pengaturan Tampilan (Terang/Gelap, Bahasa)*, dan *Keluar*.
   - Kartu daftar paket yang ditugaskan (`PAKET_PESERTA` berstatus `AKTIF`), menampilkan Mapel, Nama Paket, Deskripsi, Jumlah Soal, Durasi, dan tombol **Pilih Paket**.
   - Tabel/kartu **Riwayat Latihan** di bawahnya menampilkan skor dan statistik pengerjaan terdahulu.
   - Sesi portal dipertahankan via token InsForge Auth agar siswa dapat mengerjakan beberapa paket berurutan tanpa login ulang.
3. **Konfirmasi & Pengerjaan Latihan:**
   - Memulai sesi membuat `attempt_code = LAT-...` dengan `deadline_at = now + durasi`.
   - Menggunakan kanvas soal yang sama nyamannya dengan Ujian Resmi.
   - **Perbedaan Penting:** Jika keluar tab/fokus, hanya menampilkan *banner/toast pengingat non-blocking* dan mencatat `PRACTICE_WARNING` di log—**tidak pernah memblokir layar, meminta token, atau auto-submit karena pelanggaran**.
   - Setelah submit, nilai tampil pada ringkasan dan tombol *"Kembali ke Daftar Latihan"* mengembalikan siswa ke dashboard paket.

---

## 4. Journey 3 — Pengawas (`PENGAWAS`)

1. **Login Staf & Pemilih Mode (`#proctorMode`):**
   - Staf memilih peran `Pengawas` (atau sistem mendeteksi peran otomatis dari akun terautentikasi).
   - Sistem memeriksa penugasan pada `proctor_session_assignments` dan `practice_proctor_assignments`. Hanya tombol mode yang aktif ditugaskan yang muncul (atau pesan informatif jika belum ada penugasan).
2. **Dashboard Ujian Resmi Pengawas:**
   - Filter `Sesi` dan `Ruang` (otomatis terisi dari ruang tugasnya saja).
   - KPI strip ringkas: `Total Peserta Ruang`, `Sedang Ujian`, `Menunggu Token / Peringatan`, `Selesai / Dihentikan`.
   - Tabel (desktop) / Kartu (mobile) menampilkan: Identitas peserta, Kelas, Mapel, Status badge + ikon, Jumlah & 12 Riwayat Pelanggaran terbaru (waktu WIB, jenis, tindakan), Waktu Mulai & Selesai (WIB), Status Online/Offline terakhir, dan Tombol Aksi:
     - **Token Re-entry:** Aktif bila `reentry_pending = true`; memunculkan modal berisi kode 6 digit besar + tombol Salin (tidak mengurangi jatah 3 token pelanggaran).
     - **Token Pelanggaran:** Aktif bila `is_blocked = true && violation_count BETWEEN 1 AND 3`; memunculkan modal kode 6 digit + counter pemberian ke-`N` dari `3`.
     - **Reset:** Membuka konfirmasi dialog non-blocking; melakukan reset bersih sambil mencatat histori di `violation_logs`.
   - Pembaruan real-time otomatis via **InsForge Realtime** tanpa kedipan UI.
3. **Dashboard Monitoring Latihan Mandiri Pengawas:**
   - Filter `Kelas`, `Paket Latihan`, `Status` (`BELUM MULAI`, `SEDANG MENGERJAKAN`, `TERPUTUS`, `SELESAI`, `WAKTU HABIS`), dan pencarian `Nama / NIS`.
   - Menampilkan jumlah percobaan, mulai/selesai (WIB), sisa waktu countdown live, aktivitas terakhir, dan nilai akhir.

---

## 5. Journey 4 — Administrator Sekolah (`ADMIN`)

1. **Login Admin & Struktur Navigasi 10 Modul:**
   - Mengganti pola "kartu grid menu + tombol kembali" yang memaksa admin bolak-balik ke halaman awal menjadi **Workspace Ber-Sidebar Responsif** (dengan halaman ringkasan KPI & tombol cepat *"Siapkan/Verifikasi Kesiapan Sesi"* di Overview).
2. **Perjalanan per Modul:**
   - **Overview & Aktivitas Siswa:** Memantau seluruh sesi/ruang, melihat log pelanggaran, melakukan `Reset` / `Hentikan` individual maupun massal (dengan checkbox, pilih semua per halaman/filter, dan modal konfirmasi alasan).
   - **Manajemen Sesi:** Tambah/Edit/Hapus sesi dengan DatePicker (`dd/mm/yyyy`), TimePicker 24 jam (`HH:mm`), durasi, generate/edit token sesi, dan status (`DRAFT` | `AKTIF` | `NONAKTIF` | `SELESAI`).
   - **Peserta Ujian:** Penempatan siswa ke sesi, paket, mapel, ruang, dan `pilihan_status`.
   - **Pengawas, Ruang & Penugasan:** Terdiri dari 4 sub-tab jelas:
     1. *Data Pengawas* (CRUD pengawas + reset password aman)
     2. ***Data Ruang (Perbaikan HIGH-10!)*** (CRUD `RUANG` dengan kapasitas & status)
     3. *Penugasan Ruang Ujian Resmi*
     4. *Penugasan Monitoring Latihan Mandiri* (pengawas, kelas/`SEMUA`, paket)
   - **Data Siswa & Impor Master:** CRUD siswa + Wizard Impor XLSX/CSV untuk 5 jenis data master (`siswa`, `pengawas`, `sesi`, `peserta`, `penugasan`) dengan preview error baris sebelum commit.
   - **Bank Soal:**
     - Pilih paket -> daftar nomor soal dengan status (`AKTIF`/`NONAKTIF`) + tombol Preview Paket (me-render gambar, tabel, dan MathJax).
     - Editor per butir yang diperbarui (aman sanitasi DOMPurify, upload gambar ke InsForge Storage `exam-media` alih-alih Base64 49KB, penghitung karakter, pilihan `PG`/`PGK`/`BS`, dan validasi format kunci jawaban).
     - **Smart Import Wizard:** Mendukung `.xlsx`, `.xls`, `.csv`, `.docx` (konversi rumus `OMML → MathML` + upload gambar ke Storage), dan `.txt`, menampilkan preview 12 soal pertama & validasi lengkap sebelum *Simpan / Timpa Paket* (dengan proteksi blokir timpa jika paket sedang dipakai peserta aktif).
     - Unduh Template Excel & Template DOCX + Export Soal ke `.xlsx`.
   - **Paket Latihan:** CRUD metadata paket (`paket_id`, `nama_paket`, `mapel`, `durasi`, `deskripsi`, `status`) + Modal Penugasan Massal (*cari siswa, centang banyak, simpan sekaligus*).
   - **Hasil & Analisis:** Filter (`Sesi`, `Kelas`, `Mapel`, `Ruang`), tabel Rekap Nilai & Pelanggaran terpaginasi, dan tombol **Unduh Lengkap** menghasilkan workbook Excel 6 sheet (`Rekap Nilai`, `Jawaban Detail`, `Matriks Jawaban`, `Analisis Butir`, `Bank Soal`, `Riwayat Pelanggaran`) dengan pemrosesan non-blocking (`scheduler.yield()`).
   - **Administrasi Dokumen:** Mengambil data langsung dari server berdasarkan `Sesi` & `Ruang` terpilih (**memperbaiki bug ketergantungan `DB.mon`!**), lalu mencetak:
     - *Kartu Peserta Asesmen* (`4 / 6 / 8` per lembar A4)
     - *Kartu Pengawas Asesmen* (`8` per lembar A4)
     - *Berita Acara Pelaksanaan Ujian*
     - *Daftar Hadir Peserta*
   - **Pengaturan Sekolah:** Form terstruktur untuk identitas sekolah, NPSN, alamat, tahun pelajaran, Kepala Sekolah + NIP, dan Waka Kurikulum + NIP (unik per `key`).

---

## 6. Redesain Arsitektur Informasi (IA) Berbasis Tugas Nyata Sekolah (*Single-Purpose Routes & Sidebar*)

Alih-alih memajang 10+ modul yang mencerminkan nama sheet Google Sheets secara teknis atau mencampur tab berlebih di header horizontal, menu **Admin, Guru, dan Pengawas** menggunakan **Responsive Collapsible Sidebar** dengan sub-rute *single-purpose* (rincian lengkap pada [`06-RESPONSIVE-SIDEBAR-AND-SINGLE-PURPOSE-IA.md`](06-RESPONSIVE-SIDEBAR-AND-SINGLE-PURPOSE-IA.md)):

| Kelompok Sidebar Admin | Rute Single-Purpose | Fitur V3.12 yang Tercakup (100% Utuh) |
|---|---|---|
| **Beranda** | `/admin/beranda` (`/admin/persiapan`) | Ringkasan kesiapan riil (`computeAdminPrepReadiness`) & pintasan 1-klik tanpa duplikasi tabel. |
| **Data Pengguna** | `/admin/pengguna/{siswa,guru-pengawas,admin,aktivasi,impor}` | CRUD `SISWA` + Impor Master Excel + Rekonsiliasi Staf + Provisi & Pengelolaan Akun Ganda Guru/Pengawas (`GR-*`) & Admin (`ADM-*`). |
| **Akademik & Soal** | `/admin/paket-soal`, `/admin/bank-soal` | CRUD Paket (dengan tombol 1-klik `Kelola Soal`, `Ubah`, `Hapus`, auto-ID), Editor Butir Soal, Tampilan Siswa, Smart Import DOCX/XLSX/CSV/TXT, & Export Soal. |
| **Persiapan Ujian** | `/admin/ruang`, `/admin/sesi`, `/admin/peserta`, `/admin/penugasan-pengawas` | CRUD Ruang (`R1`–`R4`), CRUD Sesi & Jadwal + auto-token, Penempatan Peserta & per kelas, serta Penugasan Pengawas Resmi & Latihan. |
| **Pelaksanaan** | `/admin/monitoring`, `/admin/dokumen` | Pemantauan Lintas Ruang Live (`Reset`/`Hentikan` tunggal & massal) serta Cetak A4 (Kartu Peserta 4/6/8, Kartu Pengawas, Daftar Hadir, Berita Acara). |
| **Hasil & Laporan** | `/admin/hasil`, `/admin/ekspor`, `/admin/audit`, `/admin/pengaturan` | Rekap Nilai Aktif & Riwayat Arsip, Unduh Excel Lengkap 6-Sheet, Log Audit & Pelanggaran, serta Identitas Resmi Sekolah. |

> **Catatan Guru & Pengawas:** Guru menavigasi `/guru/beranda`, `/guru/paket-soal`, dan `/guru/bank-soal` melalui sidebar; Pengawas menavigasi `/pengawas/ruang` dan `/pengawas/token` (prioritas bantuan segera); serta akun ganda Guru/Pengawas dapat berpindah peran dalam 1 klik tanpa logout. Layar Ujian Siswa (`/siswa*`) tetap bebas sidebar aplikasi.

### Alur Terpandu 4 Langkah Admin (*"Siapkan Ujian Resmi Baru"*)
Untuk admin baru/jarang mengoperasikan sistem, Beranda Admin menyediakan panduan progres visual langsung tanpa memaksa meninggalkan mode fleksibel:
1. **Langkah 1 — Pastikan Soal Tersedia:** Pilih paket dari Bank Soal *(tampilkan tanda hijau jika soal aktif `> 0`)*.
2. **Langkah 2 — Buat Jadwal & Kode Masuk Sesi:** Atur tanggal, jam, durasi, dan token sesi dengan form tervalidasi.
3. **Langkah 3 — Tempatkan Kelas & Pengawas ke Ruang:** Pilih kelas/siswa dan pengawas ruang lewat dropdown *(tampilkan peringatan otomatis jika jumlah peserta melebihi kapasitas ruang)*.
4. **Langkah 4 — Cetak Kartu & Aktifkan Sesi:** Cetak Kartu Peserta/Pengawas dan ubah status sesi menjadi **Aktif** (atau gunakan tombol *Cek Kesiapan Sesi*).

---

## 7. Kriteria Keberterimaan Kemudahan Penggunaan (*Usability Acceptance Criteria*) per Peran

| Peran | Kriteria Keberterimaan UX Terukur |
|---|---|
| **`SISWA` (Ujian Resmi)** | • Siswa pertama kali dapat memilih *Ujian Resmi*, mengisi username/NIS + password + kode sesi, memeriksa data diri, dan mulai mengerjakan soal tanpa bertanya ke pengawas.<br>• Saat tidak sengaja pindah tab atau keluar layar, siswa langsung mengerti harus menekan tombol **"Kembali ke Layar Ujian"** sebelum 25 detik.<br>• Status penyimpanan jawaban dan sisa waktu selalu terbaca jelas tanpa jargon teknis (`Firebase`/`buffer`).<br>• Pada soal yang masih kosong sebelum kumpul, siswa dapat mengetuk nomor soal kosong di dialog konfirmasi untuk langsung meninjaunya. |
| **`STUDENT_PORTAL` (Latihan Mandiri)** | • Siswa langsung melihat daftar paket yang ditugaskan lengkap dengan jumlah soal, durasi, dan riwayat nilai sebelumnya.<br>• Setelah selesai satu paket latihan, siswa dapat kembali memilih paket lain dalam 1 klik tanpa login ulang. |
| **`PENGAWAS`** | • Dalam $\le 5\text{ detik}$ setelah membuka dashboard, pengawas langsung melihat daftar siswa yang membutuhkan bantuan di paling atas layar.<br>• Pengawas non-teknis dapat membedakan dan memberikan **Kode Masuk Lagi (Re-entry)** vs **Kode Buka Blokir (Pelanggaran)** dengan tepat karena sistem menonjolkan tombol yang relevan dengan kondisi siswa.<br>• Kode 6 angka tampil besar agar mudah dibaca, disertai instruksi 1 kalimat apa yang harus dilakukan siswa selanjutnya. |
| **`ADMIN`** | • Guru/staf TU pertama kali dapat menemukan tempat untuk mengimpor soal, membuat ruang, mengatur jadwal, dan mencetak kartu peserta tanpa panduan manual.<br>• Kesalahan format pada impor Excel/DOCX dijelaskan dalam Bahasa Indonesia sehari-hari per nomor baris/soal sebelum data disimpan.<br>• Setiap aksi berisiko (`Reset`, `Hentikan`, `Timpa Paket`) menampilkan rincian dampak secara eksplisit sebelum dieksekusi. |
