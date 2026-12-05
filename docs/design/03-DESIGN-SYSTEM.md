# Spesifikasi Design System MAS V4

> **Basis Implementasi:** Tailwind CSS v3.4 + shadcn/ui (Radix UI Primitives) + CSS Custom Properties Semantik  
> **Kepatuhan:** WCAG 2.2 AA, *Modern Web Guidance* (`color`, `dark-mode`, `typography`, `dialog`, `responsive-table`, `visually-stable-mixed-fonts`)

---

## 1. Semantic Design Tokens & CSS Variables

Mengacu pada *Modern Web Guidance (`dark-mode` & `color`)*, root dokumen mendeklarasikan `<meta name="color-scheme" content="light dark">` dan `color-scheme: light dark` di `:root` agar scrollbar serta kontrol native browser sinkron. Token warna didefinisikan pada `:root` (default Light Academic) dan `.dark` (serta `@media (prefers-color-scheme: dark)` sebagai fallback otomatis bila preferensi sistem aktif), ditambah dukungan `@media (forced-colors: active)`.

```css
:root {
  color-scheme: light;
  /* Surfaces */
  --bg-canvas: #F5F7FA;          /* Latar utama aplikasi */
  --bg-surface: #FFFFFF;         /* Kartu, tabel, modal */
  --bg-reading: #FCFCFA;         /* Permukaan kertas lembut soal ujian */
  --bg-subtle: #EDF1F6;          /* Header tabel, bar sekunder, hover halus */

  /* Ink / Text */
  --fg-primary: #141B29;         /* Teks utama & stem soal (rasio > 14:1 di --bg-reading) */
  --fg-secondary: #475569;       /* Label sekunder, metadata (rasio ~7.1:1 di #FFF) */
  --fg-muted: #5B6779;           /* Hint/caption (rasio ~5.4:1 di #FFF — lolos AA 4.5:1) */

  /* Borders & Focus */
  --border-subtle: #DCE3EC;      /* Pembatas antar baris/bagian */
  --border-control: #8594A6;     /* Border input/opsi (>= 3.05:1 terhadap #FFF untuk WCAG 1.4.11) */
  --ring-focus: #1D4ED8;         /* Focus ring jelas (>= 4.5:1) */

  /* Brand Accent (Academic Navy / Cobalt — Restrained) */
  --brand-primary: #163F7A;      /* Aksi primer, identitas SMA Negeri 1 Mlati */
  --brand-primary-hover: #102F5C;
  --brand-primary-fg: #FFFFFF;   /* Rasio ~9.8:1 di atas --brand-primary */
  --brand-tint: #EAF1FB;         /* Highlight opsi terpilih */
  --brand-tint-border: #1D4ED8;

  /* Semantic Status */
  --status-success: #166534;     /* Sudah dijawab / Selesai */
  --status-success-bg: #ECFDF5;
  --status-warning: #9A3412;     /* Peringatan < 10 menit / Ragu-ragu teks (kontras tinggi) */
  --status-warning-bg: #FEF3C7;
  --status-warning-border: #D97706;
  --status-danger: #B91C1C;      /* Pelanggaran / Hentikan / Sisa < 2 menit */
  --status-danger-bg: #FEF2F2;
  --status-info: #1E40AF;
  --status-info-bg: #EFF6FF;
}

.dark {
  color-scheme: dark;
  --bg-canvas: #0D1420;
  --bg-surface: #131C2B;
  --bg-reading: #162030;
  --bg-subtle: #1D293D;

  --fg-primary: #F1F5F9;         /* Rasio ~14.5:1 di --bg-reading */
  --fg-secondary: #CBD5E1;       /* Rasio ~10.2:1 */
  --fg-muted: #94A3B8;           /* Rasio ~5.8:1 */

  --border-subtle: #283548;
  --border-control: #64748B;     /* Border kontrol >= 3.2:1 di #131C2B */
  --ring-focus: #60A5FA;

  --brand-primary: #60A5FA;
  --brand-primary-hover: #93C5FD;
  --brand-primary-fg: #0B1220;   /* Rasio ~7.9:1 */
  --brand-tint: #1E3354;
  --brand-tint-border: #60A5FA;

  --status-success: #4ADE80;
  --status-success-bg: #0F291E;
  --status-warning: #FBBF24;
  --status-warning-bg: #2E210A;
  --status-warning-border: #F59E0B;
  --status-danger: #F87171;
  --status-danger-bg: #311216;
  --status-info: #93C5FD;
  --status-info-bg: #172542;
}
```

> **Catatan *Modern Web Guidance (`color`)*:** Jangan menggunakan `color-mix(in oklch, ...)` untuk campuran warna netral/tint ber-chroma rendah karena bug Chromium (*powerless hue* yang bergeser menjadi kemerahan). Gunakan token eksplisit di atas atau `color-mix(in oklab, ...)` bila dibutuhkan. Jangan pula menganimasikan `scrollbar-color` untuk menghindari *flicker* pada WebKit.

---

## 2. Verifikasi Rasio Kontras Aksesibilitas (WCAG 2.2 AA)

| Pasangan Token | Mode Terang | Mode Gelap | Target WCAG 2.2 AA |
|---|---|---|---|
| `--fg-primary` pada `--bg-reading` | `#141B29` / `#FCFCFA` (> 14:1) | `#F1F5F9` / `#162030` (~14.5:1) | Lolos AAA & AA ($\ge 4.5:1$) |
| `--fg-muted` pada `--bg-surface` | `#5B6779` / `#FFFFFF` (~5.4:1) | `#94A3B8` / `#131C2B` (~5.8:1) | Lolos AA ($\ge 4.5:1$) |
| `--brand-primary-fg` pada `--brand-primary` | `#FFFFFF` / `#163F7A` (~9.8:1) | `#0B1220` / `#60A5FA` (~7.9:1) | Lolos AAA & AA |
| `--border-control` pada `--bg-surface` | `#8594A6` / `#FFFFFF` (~3.05:1) | `#64748B` / `#131C2B` (~3.2:1) | Lolos Non-text ($\ge 3:1$) |
| `--status-warning` pada `--status-warning-bg` | `#9A3412` / `#FEF3C7` (~6.6:1) | `#FBBF24` / `#2E210A` (~9.4:1) | Lolos AA (teks status *Ragu-ragu* tidak lagi hitam di atas kuning silau) |

---

## 3. Skala Tipografi, Metrik & Dukungan Multiskrip

### 3.1 Skala Tipografi UI (`rem`-based, skalabel hingga zoom 200%)
- **Font UI Utama:** `'Plus Jakarta Sans', 'Inter', system-ui, -apple-system, sans-serif` (disajikan lokal/bundled via `@fontsource` agar zero network jitter dan bebas FOUT di ruang ujian dengan internet terbatas).
- **Font Angka / Timer / Token:** `font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1;` sehingga detik countdown (`01:14:59`) dan angka di tabel hasil rata vertikal sempurna tanpa pergeseran horizontal.
- **Hierarki Ukuran:**
  - `Display / Portal Title`: `1.5rem` (24px) — `line-height: 1.25`, `font-weight: 700`, `text-wrap: balance`.
  - `Page / Section Heading (h1/h2)`: `1.25rem` (20px) — `line-height: 1.3`, `font-weight: 700`.
  - `Card / Group Title (h3)`: `1rem` (16px) — `line-height: 1.4`, `font-weight: 600`.
  - `UI Body / Table / Forms`: `0.9375rem`–`1rem` (15–16px) — `line-height: 1.5`.
  - `Caption / Metadata`: `0.8125rem` (13px) — `line-height: 1.4` *(hindari teks di bawah `12px` pada kontrol interaktif)*.

### 3.2 Tipografi Baca Soal & Opsi (3 Preset + Multiskrip)
- **Preset Ukuran Soal (`--exam-font-size`):**
  - `Standar`: `1.125rem` (18px), `line-height: 1.65`
  - `Menengah`: `1.3125rem` (21px), `line-height: 1.7`
  - `Besar`: `1.5rem` (24px), `line-height: 1.75`
- **Panjang Baris:** `max-width: 68ch` pada `.exam-stem` dan `.exam-option-text` (dengan `text-wrap: pretty` pada paragraf panjang).
- **Pilihan Aksara Soal (Mempertahankan 5 Opsi V3.12 + Perbaikan BiDi & Fallback):**
  1. `Latin` (`normal`): UI Sans + `font-size-adjust: from-font` (dengan `@supports not (font-size-adjust: from-font)` fallback sesuai *Modern Web Guidance `visually-stable-mixed-fonts`*).
  2. `Jawa Noto` (`jawa-noto`): `'Noto Sans Javanese'`, dibundel lokal WOFF2 (atau preloaded on-demand), `line-height: 2.1` agar *sandhangan* atas/bawah tidak terpotong.
  3. `Jawa Text` (`jawa-text`): `'Javanese Text', 'Noto Sans Javanese', serif`, `line-height: 2.15`.
  4. `Ngayogyan` (`jawa-ngayogyan`): `'Nyk Ngayogyan', 'Noto Sans Javanese', serif`, `line-height: 2.15`. *Catatan:* UI memberi petunjuk ringan bila font lokal OS (`Javanese Text` / `Nyk Ngayogyan`) belum terpasang di perangkat siswa dan otomatis fallback ke `Noto Sans Javanese`.
  5. `Arab` (`arab`): `'Noto Naskh Arabic', 'Amiri', serif`, `line-height: 2.0`, menerapkan isolasi arah **`dir="auto"` / `unicode-bidi: plaintext`** pada konten soal/opsi serta `lang="ar"` pada segmen Arab—**bukan** membalik seluruh kotak soal dan huruf pilihan `A–E` secara paksa seperti V3.12.

---

## 4. Sistem Radius, Spasi, Elevasi & Ikonografi

- **Skala Spasi (4px base):** `4, 8, 12, 16, 20, 24, 32, 40, 48px`.
- **Radius Konsisten:**
  - Input / Tombol / Badge: `8px` (`rounded-lg`)
  - Kartu / Panel / Dialog: `12px` (`rounded-xl`) — meninggalkan radius jumbo `18px–20px` + shadow tebal pada V3.12.
  - Pill status: `9999px` (`rounded-full`).
- **Elevasi Datar Berbasis Border:** Gunakan `border: 1px solid var(--border-subtle)` sebagai pemisah utama; simpan `box-shadow` hanya untuk elemen mengambang (`Popover`, `Drawer`, `Dialog`, `Toast`).
- **Ikonografi:** Mengganti seluruh emoji dekoratif (`📝`, `👨‍🎓`, `🔐`, `📡`, `🟩`, `🟨`, `⬜`, `⚡`) pada tombol dan menu dengan **Lucide React** (`strokeWidth={1.75}`, konsisten `16px`/`20px`, selalu disertai `aria-hidden="true"` saat berdampingan dengan label teks).

---

## 5. Katalog Komponen UI (`shadcn/ui` + Komponen Khusus MAS)

| Komponen | Basis Primitive | Varian & State Wajib | Aturan Aksesibilitas & Sentuh |
|---|---|---|---|
| **Button** | `shadcn/ui Button` | `primary`, `secondary`, `outline`, `ghost`, `destructive`, `warning`; ukuran `xs` (`min-h-[28px]`), `icon-xs` (`28×28px`), `sm` (`min-h-[32px]`), `default` (`min-h-[36px]`), `lg` (`min-h-[44px]`), `icon` (`32×32px`) dengan `whitespace-nowrap shrink-0`. | `min-h-[44px]` pada mobile/aksi utama; `xs`/`icon-xs` (`28px`) dan `sm` (`32px`) wajib untuk tombol aksi baris tabel desktop (`TableActionGroup`). |
| **OptionCard (`PG`/`PGK`)** | Native `<input type="radio|checkbox">` di dalam `<label>` terstruktur | `unselected`, `hover`, `selected` (`--brand-tint` + border `2px` `--brand-tint-border` + badge huruf terisi), `focus-within`, `disabled`. | `min-h-[52px]`, padding `14px 16px`, mendukung navigasi panah dan shortcut opsional `A–E` / `1–5` saat fokus berada di area pilihan. |
| **StatementMatrix (`BS`)** | Tabel semantik `<th scope="col|row">` di desktop + kartu pernyataan bertumpuk di mobile (`@container`) | Setiap pernyataan punya radio `Benar` / `Salah` + tombol kecil **"Reset pilihan"** (atau toggle-able state) agar siswa dapat mengosongkan kembali jawaban (`KOSONG`, tidak dihitung salah!). | `min-h-[44px]` area ketuk per radio cell; `aria-labelledby` ke teks pernyataan. |
| **QuestionNavSheet** | Desktop: Panel kanan sticky; Mobile: `shadcn/ui Sheet` (Bottom Drawer) | Grid tombol nomor 1..N dengan 4 state jelas: `Belum dijawab` (outline netral), `Dijawab` (hijau solid + tanda centang sudut), `Ragu-ragu` (amber + ikon bendera), `Aktif` (ring focus navy 2px). | `aria-label="Soal 5, Sudah dijawab, Ragu-ragu"`, `aria-current="step"` untuk soal aktif; ukuran tombol grid mobile `44×44px`. |
| **ExamTopBar & SyncIndicator** | Header tunggal $\le 52\text{px}$ | Menampilkan: Judul ringkas Mapel/Sesi, Countdown `tabular-nums`, `SyncIndicator` (`Tersimpan lokal & server`, `Menyimpan...`, `Offline — tersimpan di perangkat`), Popover `Aa / Aksara`, dan tombol `Refresh`. | `SyncIndicator` terhubung ke `aria-live="polite"` (di-debounce agar tidak berisik). |
| **ViolationGraceDialog & TokenDialog** | Native `<dialog>` / `shadcn/ui AlertDialog` (non-dismissible via klik luar: `closedby="none"` + intercept `cancel` `Esc`) | Menampilkan alasan deteksi, progress bar & teks hitung mundur `25 detik`, tombol utama **"Kembali ke Mode Ujian"** (`min-h-[48px]`), dan transisi ke input **OTP 6-digit** saat batas 25 detik terlewati. | Fokus otomatis terkunci di dialog (`inert` pada latar belakang); mendukung paste 6 digit dan `inputmode="numeric"`. |
| **ResponsiveDataTable** | `shadcn/ui Table` + `@tanstack/react-table` + CSS `@container (width < 640px)` | Desktop: tabel kolom lengket (*sticky header*) dengan pagination, filter, search, dan bulk selection. Mobile: otomatis berubah menjadi **Stacked Operational Cards** dengan label kolom tersemat. | Wrapper memiliki `tabindex="0" role="region" aria-labelledby`; tanpa `onclick` string HTML; seluruh aksi pakai `<button>` atau `DropdownMenu`. |
| **ConfirmSubmitDialog** | `shadcn/ui AlertDialog` | Menampilkan ringkasan tepat sebelum kirim: `Sudah Dijawab`, `Ditandai Ragu-ragu`, dan `Belum Dijawab` (termasuk daftar nomor soal kosong yang bisa langsung diklik untuk melompat kembali). | Fokus awal diletakkan pada tombol aman *"Periksa Kembali"* (*Modern Web Guidance `dialog`*). |
| **Toast / Banner (`Sonner`)** | Non-blocking toast & inline `Alert` | Menggantikan seluruh `alert()`/`prompt()` legacy dengan status `info`, `success`, `warning`, `error`. | Tidak pernah memicu `window.blur` sehingga tidak berbenturan dengan detektor fokus ujian. |
| **PrintDocumentTemplates** | Komponen React khusus `@media print` | Template A4 bersih untuk **Kartu Peserta Asesmen** (4/6/8 per halaman), **Kartu Pengawas Asesmen**, **Berita Acara**, dan **Daftar Hadir**. | Menggunakan `@page { size: A4; margin: ... }`, `break-inside: avoid`, warna cetak hemat tinta (kontras hitam/abu-abu tegas tanpa background gelap). |

---

## 6. Pola Komponen Ramah Pengguna Non-Teknis (*Self-Explanatory UI Patterns*)

Untuk mewujudkan prinsip **Extreme Ease of Use** di seluruh layar dan peran, komponen berikut wajib diterapkan di atas primitif `shadcn/ui`:

| Pola Komponen | Tujuan UX (5 Pertanyaan Layar) | Perilaku & Detail Antarmuka |
|---|---|---|
| **`PageHeaderWithContext`** | Menjawab *"Di mana saya?"*, *"Apa yang bisa dilakukan?"*, dan *"Bagaimana kembali?"* | Menampilkan breadcrumb singkat, judul halaman berbahasa Indonesia jelas, 1 kalimat penjelasan tugas, tombol kembali eksplisit (`← Kembali ke [Nama Halaman]`), serta maksimal 1 tombol aksi utama (*Primary CTA*). |
| **`ProctorTriageBanner` & `SmartParticipantAction`** | Memastikan pengawas langsung tahu siapa yang butuh bantuan tanpa bingung memilih jenis token | Menyematkan kotak prioritas **"Butuh Tindakan Pengawas (N)"** di puncak daftar. Pada baris/kartu siswa, sistem menampilkan **1 tombol aksi yang direkomendasikan** sesuai status (*"Beri Kode Masuk Lagi"* untuk re-entry; *"Beri Kode Buka Blokir (Ke-N/3)"* untuk pelanggaran), sementara aksi sekunder (`Reset`, `Lihat Riwayat`) ditempatkan di tombol sekunder/menu rapi. Modal kode menampilkan **6 angka jumbo (`2.5rem`, spasi lebar)** agar mudah dibacakan ke siswa + tombol `Salin Kode`. |
| **`GuidedEmptyState`** | Menghilangkan kebingungan saat tabel/daftar belum berisi data | Menampilkan ikon netral, judul keadaan (*"Belum ada peserta di ruang ini"*), alasan singkat (*"Siswa dari kelas XII belum ditempatkan ke sesi ujian ini"*), dan tombol langsung (*[+ Tempatkan Satu Kelas Sekarang]* atau *[Impor dari Excel]*). |
| **`HumanReadableErrorAlert`** | Menjamin error mudah dipahami orang awam dan langsung memberi jalan keluar | Memakai format 2 bagian wajib: (1) **Apa yang terjadi** dalam bahasa sehari-hari (tanpa stack trace atau nama tabel), dan (2) **Langkah yang harus dilakukan** disertai tombol aksi pemulihan langsung (mis. *Coba Muat Ulang*, *Periksa Koneksi*, atau *Kembali ke Login*). |
| **`ConsequenceConfirmDialog`** | Menjawab *"Apa yang terjadi jika saya menekan tombol ini?"* sebelum aksi berisiko | Menggantikan `confirm()`/`prompt()` browser. Menampilkan daftar dampak eksplisit sebelum tombol konfirmasi ditekan—misalnya pada **Reset Peserta**: ✓ *Jawaban lama dihapus agar siswa mulai ulang*, ✓ *Catatan pelanggaran sebelumnya tetap aman tersimpan di laporan*, dan tombol konfirmasi berwarna sesuai tingkat risikonya. |
| **`ReadinessChecklistCard`** | Alur persiapan beranda Admin yang akurat | Menghitung prasyarat operasional aktif (Akun Sekolah, Paket & Soal Aktif, Ruang & Kapasitas, Jadwal Sesi, Penempatan Peserta, Penugasan Pengawas) dengan 1 tombol **"Langkah Selanjutnya"** otomatis menuju tahap yang masih kurang tanpa pernah menampilkan kesiapan semu. |
| **`ResponsiveToolbar`** | `role="toolbar"` dengan grup pencarian, filter adaptif, separator vertikal, dan grup aksi utama | Pencarian melebar fleksibel, filter berlipat rapi di ponsel melalui tombol toggle `Filter`, tombol aksi utama mempertahankan lebar intrinsik (`whitespace-nowrap`), serta navigasi panah kanan/kiri/Home/End. |
| **`ActionMenu`** | Tombol pembuka menu kontekstual (`⋮`) dengan native Top-Layer Popover API + fallback terukur viewport | Menyimpan aksi sekunder baris tabel (`Lihat Partisipasi`, `Reset PIN`, `Nonaktifkan`, `Impor`, `Ubah Pengaturan`) tanpa meluapkan lebar tabel maupun memotong sisi kanan/bawah viewport. Trigger teks memakai pemotongan aman (`truncate`) agar bebas tumpuk di layar sempit `320px+`. |
| **`AccessibleTabs` (Single Row)** | Tab horizontal tunggal (`flex-nowrap overflow-x-auto`) + garis indikator `aria-selected` | Mencegah barisan tab menumpuk acak di layar sempit (`320px–430px`), mendukung panah keyboard serta `scrollIntoView`. |
| **`RoleShell` (Adaptive App Sidebar)** | `<aside id="desktop-app-sidebar">` (`--mas-sidebar-expanded-width` / `--mas-sidebar-collapsed-width`) + `NativeSheet` `<dialog>` drawer | Sidebar desktop 3-mode (`expanded`/`collapsed`/`hidden` tersimpan di `localStorage`) dengan grup submenu `<button aria-expanded>` untuk Admin/Guru/Pengawas; otomatis nonaktif pada `/siswa*`. |
| **`TableActionGroup` & `DismissibleNotice`** | `inline-flex flex-nowrap whitespace-nowrap` & `Alert` persisten `localStorage` | Memastikan seluruh tombol aksi tabel desktop (`28–32px`) berada pada 1 baris sejajar (`0` wrapping) tanpa badge ganda, dan menyediakan pemberitahuan informasional bertombol tutup `X` persisten per `userId + periodId + noticeId + revisionKey` (blocker kritis tetap non-dismissible). |
