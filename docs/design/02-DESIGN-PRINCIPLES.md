# Prinsip Desain MAS V4 — Calm Academic Interface

> **Identitas Institusi:** SMA Negeri 1 Mlati — *PORTAL KEJUJURAN: Mlati Asesmen Sistem (MAS)*  
> **Slogan:** *"Menanam Akar Tradisi, Menuai Buah Prestasi"*

---

## 1. Filosofi Inti: Calm Academic Interface

Ujian sekolah berlangsung 60 hingga 120 menit di bawah tekanan waktu. Setiap gangguan visual—gradien mencolok, kartu bertumpuk tanpa tujuan, bayangan tebal, warna peringatan prematur, atau elemen melompat—meningkatkan kelelahan mata (*visual fatigue*) dan beban kognitif (*extraneous cognitive load*) siswa.

**MAS V4** mengusung prinsip **Calm Academic Interface**:
1. **Tenang & Fokus pada Tugas (*Distraction-Minimized*):** Antarmuka pengerjaan soal meniru kertas ujian akademik berkualitas tinggi—permukaan hangat lembut (*soft paper tint*), tipografi tegas, garis batas tipis teratur, dan ruang napas yang proporsional.
2. **Hierarki Informasi Jelas:** Pada satu waktu, pengguna hanya melihat kontrol yang benar-benar diperlukan untuk tugas saat ini (siswa fokus pada satu soal dan status simpan; pengawas fokus pada status penyimpangan & tombol token; admin fokus pada daftar operasional yang terstruktur).
3. **Anti-AI-Slop & Disiplin Minimalis:**
   - **Dilarang:** Gradien dekoratif di header/tombol, *glassmorphism*, *glow*, kartu KPI penuh ikon lingkaran warna-warni tanpa kepadatan bermakna, animasi memantul (*bouncy motion*), atau sudut membulat berlebihan.
   - **Diutamakan:** Keterbacaan tipografi, keselarasan grid yang presisi, pembatas halus (`1px solid`), tabel operasional yang bersih di desktop, dan hierarki tugas yang sengaja dirancang untuk layar sentuh di mobile.
4. **Ketahanan Lebih Penting dari Efek Visual:** Tidak ada animasi transisi yang menunda respons klik soal/opsi (`INP ≤ 200ms`), tidak ada dialog pemblokir bawaan browser (`alert`/`confirm`), dan seluruh indikator status (*Tersimpan*, *Offline*, *Waktu*) selalu jujur serta tenang.

---

## 2. Prinsip Desain Khusus Asesmen

### 2.1 Kenyamanan Baca Jangka Panjang (*Sustained Reading*)
- **Mode Terang Hangat sebagai Default:** Latar kanvas lembut (`#F6F7F9`) dengan permukaan baca soal putih hangat (`#FCFCFA`) dan tinta gelap berkarbon (`#141B29`, bukan `#000000` murni yang menyilaukan), mengurangi silau layar Chromebook/HP dalam durasi ujian 2 jam.
- **Tema Gelap Opsional (*Low-Glare Dark Theme*):** Tersedia untuk pengguna yang memilih preferensi sistem gelap atau mengaktifkannya secara manual di pengaturan tampilan—menggunakan slate gelap tenang (`#0F172A` / `#162032`), bukan hitam pekat, dengan `color-scheme: light dark` agar scrollbar dan kontrol browser selaras.
- **Panjang Baris Ideal (`60ch–72ch`):** Naskah soal dan opsi dibatasi agar mata tidak kelelahan menyapu baris terlalu lebar pada monitor desktop `1920×1080`.

### 2.2 Semantik Warna yang Terkendali (*Restrained Semantics*)
- **Timer Tidak Memicu Panik Prematur:** Selama sisa waktu > 10 menit, timer tampil dengan warna netral berwibawa (`--foreground`) dengan angka monospasial tetap (`font-variant-numeric: tabular-nums`). Timer berubah ke amber hangat (`--warning`) pada `< 10 menit`, dan merah semantik (`--danger`) hanya pada `< 2 menit`.
- **Pembeda Status Tanpa Mengandalkan Warna Saja:** Nomor soal selalu memadukan warna + bentuk/ikon/atribut teks (*Dijawab*, *Ragu-ragu*, *Aktif*, *Belum dijawab*), memenuhi WCAG 1.4.1 (*Use of Color*) dan ramah bagi peserta buta warna.

### 2.3 Aksesibilitas & Inklusivitas Aksara Lokal
- **WCAG 2.2 Level AA sebagai Batas Minimum Wajib:** Navigasi keyboard penuh, `:focus-visible` kontras tinggi, native/Radix dialog dengan manajemen fokus, pengumuman `aria-live` terpusat, dan dukungan *Forced Colors Mode* (`@media (forced-colors: active)`).
- **Penghormatan Multiskrip Nusantara & Global:** Aksara Jawa (*Noto Sans Javanese*, *Javanese Text*, *Ngayogyan*), Arab (*Noto Naskh Arabic*), dan notasi matematika (MathML/MathJax) harus merender dengan *line-height* lapang dan isolasi arah teks (`dir="auto"`) tanpa merusak keterbacaan teks Latin di sekitarnya.

---

## 3. Strategi Bahasa Antarmuka (Default Bahasa Indonesia + Opsi English)

- **Default:** Bahasa Indonesia (`id`), mempertahankan istilah resmi asesmen SMA Negeri 1 Mlati (*Portal Kejujuran, Ujian Resmi, Latihan Mandiri, Token Ujian, Token Re-entry, Token Pelanggaran, Ragu-ragu, Berita Acara, Daftar Hadir*).
- **Opsi Pengalih Bahasa (`ID | EN`):** Tersedia di pojok pengaturan portal/profil (tidak memenuhi ruang kerja ujian yang sedang berlangsung), berbasis kamus i18n bertipe ketat (*typed translation keys*) tanpa mengubah isi naskah soal/paket yang dibuat guru.
- **Aturan Kepatuhan Layout:** Desain komponen dan tombol menggunakan `min-inline-size` / `min-block-size` (bukan lebar/tinggi tetap) agar label Bahasa Inggris maupun Bahasa Indonesia dapat memanjang/membungkus secara rapi tanpa terpotong.

---

## 4. Prinsip Kemudahan Ekstrem (*Extreme Ease of Use*) — 5 Pertanyaan Wajib di Setiap Layar

Untuk memastikan pengguna non-teknis (siswa, guru, pengawas, dan staf TU) tidak pernah tersesat atau ragu mengambil tindakan, **setiap layar** di MAS V4 wajib menjawab 5 pertanyaan berikut secara visual dan tekstual:

1. **Di mana saya sekarang? (*Where am I?*)**
   - Setiap halaman staf menampilkan breadcrumb yang jelas (contoh: `Beranda Admin › Persiapan Ujian › Jadwal & Ruang`) serta judul halaman deskriptif dan badge peran aktif (*Mode: Pengawas Ruang 1*).
   - Layar siswa selalu menampilkan nama ujian/latihan dan nomor soal saat ini (`Soal 5 dari 30`).
2. **Apa yang bisa saya lakukan di sini? (*What can I do here?*)**
   - Di bawah judul halaman selalu tersedia 1 kalimat penjelasan ringkas dalam Bahasa Indonesia sehari-hari (contoh: *"Atur waktu ujian, ruang, dan kode masuk ujian yang akan diberikan kepada siswa."*).
   - Aksi utama langsung terlihat tanpa tersembunyi di balik ikon tanpa teks atau menu klik kanan.
3. **Apa yang harus saya lakukan selanjutnya? (*What should I do next?*)**
   - Setiap layar memiliki maksimal **satu tombol aksi utama (Primary CTA)** yang paling menonjol (mis. *"Simpan & Lanjut Tempatkan Siswa"*, *"Beri Kode Buka Blokir"*, *"Mulai Ujian Sekarang"*).
   - Layar kosong (*empty state*) dan halaman beranda admin menampilkan langkah berikutnya secara langsung.
4. **Bagaimana cara saya kembali? (*How do I go back?*)**
   - Tersedia tombol kembali yang konsisten di kiri atas dengan nama halaman tujuan eksplisit (mis. `← Kembali ke Daftar Paket Latihan` atau `← Kembali ke Beranda Pengawas`), tanpa memaksa pengguna menekan tombol Back browser yang berisiko memutus alur.
5. **Apa yang terjadi jika saya menekan tombol ini? (*What happens if I perform this action?*)**
   - Tombol penting memiliki teks penjelas atau label aksi yang mencerminkan hasil nyata (bukan sekadar `"OK"` atau `"Proses"`).
   - Setiap aksi destruktif/berisiko (`Reset Peserta`, `Hentikan Ujian`, `Timpa Paket Soal`, `Hapus Sesi`) wajib menampilkan dialog konfirmasi berisi ringkasan dampak dalam poin yang jujur dan mudah dipahami.

---

## 5. Kamus Bahasa Indonesia Sederhana (Mengganti Jargon Teknis V3.12)

Seluruh teks antarmuka, tombol, instruksi, dan pesan kesalahan menghindari istilah sistem/database/bahasa Inggris teknis:

| Istilah Teknis / Membingungkan di MAS V3.12 | Padanan Bahasa Indonesia Jelas di MAS V4 |
|---|---|
| `Re-entry diperlukan` / `Kehilangan continuity` | **Lanjutkan Ujian Tertunda (Kode Masuk Lagi)** |
| `Token Pelanggaran` *(tanpa keterangan beda)* | **Kode Buka Blokir Pelanggaran (Maks. 3 Kali)** |
| `Firebase tersambung / belum tersinkron (permission_denied)` | **Jawaban Tersimpan Otomatis** / **Menunggu Internet (Jawaban Tetap Aman di Perangkat)** |
| `Siapkan Ujian 150+ Peserta` (dengan `prompt` ketik `sesi_id`) | **Cek Kesiapan & Aktifkan Sesi Ujian** *(dengan pilihan nama sesi langsung)* |
| `Input paket_id / sesi_id / ruang_id manual` | **Pilih Paket Soal / Pilih Jadwal Sesi / Pilih Ruang** *(dropdown bernama lengkap)* |
| `Status DIBERHENTIKAN` *(tanpa penjelasan)* | **Ujian Dihentikan** *(disertai keterangan penyebab: Pelanggaran ke-4 atau Dihentikan Pengawas)* |
| `Sesi login tidak valid atau sudah berakhir` | **Waktu login Anda sudah habis. Silakan masuk kembali untuk melanjutkan.** |
| `Periksa sheet SESI_UJIAN` *(tampil ke siswa!)* | **Jadwal ujian belum siap. Silakan lapor ke Pengawas di ruangan Anda.** |

---

## 6. Progressive Disclosure, Minimasi Klik & Onboarding Tanpa Tutorial Bertele-tele

- **Progressive Disclosure:** Pengaturan lanjutan atau jarang dipakai (*pilihan aksara Jawa/Arab*, *tema gelap*, *ganti bahasa EN*, *kolom teknis seperti pilihan_status atau bobot desimal*, *ekspor mentah*, *riwayat log lengkap per siswa*) disembunyikan rapi di balik popover/tab/accordion berlabel jelas agar tidak memenuhi layar kerja utama.
- **Anggaran Klik & Kedalaman Navigasi:** Tugas harian umum dapat diselesaikan dalam **maksimal 2 klik** dari dashboard peran masing-masing, dengan **maksimal 1 lapisan modal** (dilarang menumpuk modal di atas modal).
- **Onboarding Kontekstual Tanpa Popup Tur Mengganggu:** MAS V4 tidak memaksa pengguna membaca layar tutorial panjang saat login pertama. Sebagai gantinya, panduan hadir kontekstual tepat di titik kebutuhan:
  - *Beranda Admin pertama kali:* **Checklist Persiapan Ujian 4 Langkah** yang otomatis tercentang hijau ketika data soal, jadwal, ruang/pengawas, dan peserta sudah siap.
  - *Beranda Pengawas:* Pita petunjuk ringkas 1 baris yang menjelaskan kapan memakai *Kode Masuk Lagi* vs *Kode Buka Blokir*, yang dapat ditutup jika sudah paham.
  - *Layar Konfirmasi Siswa:* 3 poin aturan ujian yang singkat dan menenangkan sebelum menekan tombol Mulai.

---

## 7. Kriteria Keberterimaan UX Wajib (*Mandatory UX Acceptance Criteria*)

1. **Pemahaman Seketika:** Pengguna pertama kali dapat memahami tujuan setiap menu utama tanpa penjelasan lisan atau buku panduan.
2. **Mandiri Tanpa Bantuan:** Tugas umum harian (*login & ikut ujian, memberi kode pengawas, membuat jadwal & mengimpor soal, mengunduh nilai*) dapat diselesaikan tanpa instruksi eksternal.
3. **Konsistensi Istilah & Navigasi:** Penamaan tombol, status, posisi tombol kembali, dan pola konfirmasi konsisten di seluruh modul dan peran.
4. **Kompatibilitas Lintas Perangkat:** Seluruh tugas utama berjalan mulus pada ponsel (`360px+`), tablet (`768px+`), Chromebook (`1366px`), dan desktop.
5. **Pesan Kesalahan Berorientasi Solusi:** Setiap pesan error menjelaskan dengan jujur **apa yang terjadi** dan **tindakan konkret apa yang bisa langsung dilakukan pengguna**.
6. **Zero Feature Loss:** Tidak ada satu pun fitur MAS V3.12 yang dihapus demi menyederhanakan tampilan—fitur lanjutan ditata lewat *progressive disclosure*.
7. **Optimalisasi Sesuai Tanggung Jawab Peran:** Antarmuka Siswa fokus pada ketenangan baca soal; Pengawas fokus pada triase cepat siswa bermasalah; Admin fokus pada alur persiapan, pelaksanaan, dan laporan sekolah.

---

## 8. Standar Permanen Konsolidasi UI/UX Non-Siswa *(Berlaku Seterusnya)*

Aturan berikut menjadi standar desain mengikat bagi seluruh antarmuka **Admin, Guru, dan Pengawas** across desktop, laptop, tablet, dan ponsel (sementara layar Ujian Siswa yang sudah disetujui tetap dipertahankan utuh):

1. **Tanpa Redundansi Menu & Fitur:** Satu sumber kebenaran per entitas dan alur kerja—dilarang menggandakan direktori akun (`Siswa`/`Pengawas`/`Administrator`) maupun form pengaturan di beberapa menu sekaligus.
2. **Teks Minimal & Label Bahasa Indonesia Alami:** Hindari subjudul panjang berulang serta istilah teknis internal (`ruang_id`, `sesi_id`, `paket_id`, `RLS`, `Auth API`, `serviceKey`, `formula injection`, status mentah `IN_PROGRESS`, `disable_signup`) di antarmuka pengguna sekolah.
3. **Satu Aksi Utama per Konteks Tugas:** Setiap toolbar dan baris tabel menampilkan paling banyak satu tombol CTA utama (`variant="primary"`, tanpa teks terlipat/`whitespace-nowrap`) dan menata aksi sekunder ke dalam `ActionMenu` kontekstual.
4. **Ruang Napas & Hierarki Visual Rapat:** Hindari kartu bersarang (*nested card*) yang tidak perlu maupun ruang kosong berlebih; jaga penyelarasan kolom pencarian, filter, dan tombol tetap sejajar.
5. **Alur Kerja Terbimbing:** Halaman Persiapan selalu menghitung kesiapan operasional riil (`archived_at IS NULL`), tidak pernah menampilkan `100%` semu, dan menonjolkan tombol **Langkah Selanjutnya** yang akurat.
6. **Navigasi Sidebar Adaptif Single-Purpose (Non-Siswa):** Workspace Admin, Guru, dan Pengawas menggunakan sidebar responsif dengan mode desktop `expanded` / `collapsed` / `hidden` serta laci modal mobile, memetakan satu rute tujuan per tugas harian tanpa sidebar pada layar Ujian Siswa (rincian di [`06-RESPONSIVE-SIDEBAR-AND-SINGLE-PURPOSE-IA.md`](06-RESPONSIVE-SIDEBAR-AND-SINGLE-PURPOSE-IA.md)).
