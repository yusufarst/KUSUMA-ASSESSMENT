# MlatiGrade — Identitas Visual Global & Sistem Warna **Nordic Navy — Pure White Edition**

- **ID Dokumen:** `MAS-V4-DESIGN-SYSTEM-021`
- **Status Keputusan:** **`OWNER-APPROVED`** *(dicatat `2026-11-30` pada koreksi `SL5`; implementasi aktual dijadwalkan di `SL6`)*
- **Arah Desain:** *Clean Premium Enterprise SaaS* — tenang, elegan, bersih, modern, profesional, mudah digunakan.
- **Cakupan dokumen ini:** pencatatan keputusan, kontrak token, inventaris dampak terhadap repositori aktual, varian pendukung aksesibel, serta rencana eksekusi & verifikasi `SL6`–`SL11`. **Tidak ada perubahan UI di `SL5`.**
- **Batas kewenangan:** keputusan ini **hanya** soal presentasi visual. Tidak mengizinkan perubahan autentikasi, otorisasi, `SAS`/`ACX`, keamanan ujian, penjadwalan, otorisasi soal/media, alur revisi, integritas jawaban/nilai, pemulihan, audit, dialog konfirmasi, skema database, kontrak API, data produksi, infrastruktur, maupun deployment produksi. Deployment hanya dengan otorisasi terpisah.

---

## 1. Keputusan Pemilik

Pemilik proyek secara resmi memilih **Nordic Navy — Pure White Edition** sebagai standar warna otoritatif seluruh aplikasi MlatiGrade. Keputusan ini **menggantikan** seluruh usulan palet sebelumnya (Teal, Powder Blue, Frost White, dan alternatif lain). Tiga warna inti **tidak boleh** ditafsirkan ulang, diganti, atau dimodifikasi tanpa persetujuan eksplisit pemilik.

## 2. Palet Inti Mengikat

| Warna | HEX | Peran Semantik |
| :--- | :---: | :--- |
| Nordic Navy | **`#344D67`** | Primer |
| Soft Steel | **`#DFE8F1`** | Sekunder |
| Pure White | **`#FFFFFF`** | Latar & permukaan |

- Soft Steel **harus** `#DFE8F1` — **bukan** Powder Blue `#D8E5F0`.
- Pure White **harus** `#FFFFFF` — **bukan** Frost White `#F4F6F9`, *off-white*, *ivory*, atau abu-abu.
- Nordic Navy **harus** `#344D67`.
- **Sidebar wajib Pure White** (`#FFFFFF`).

## 3. Token Pendukung (kontrak pemilik)

| Token | HEX | | Token | HEX |
| :--- | :---: | :---: | :--- | :---: |
| Primary | `#344D67` | | Text Primary | `#1E293B` |
| Primary Foreground | `#FFFFFF` | | Text Secondary | `#64748B` |
| Primary Hover | `#293E53` | | Border / Separator | `#DCE3EA` |
| Secondary | `#DFE8F1` | | Focus Ring | `#344D67` |
| Secondary Foreground | `#344D67` | | Accent | `#DFE8F1` |
| Background / Surface / Card / Popover | `#FFFFFF` | | Accent Foreground | `#344D67` |

| Status | Foreground | Background |
| :--- | :---: | :---: |
| Success | `#28784F` | `#EAF5EE` |
| Warning | `#986715` | `#FFF5E3` |
| Error / Destructive | `#B33D42` | `#FBEBEC` |
| Inactive / Neutral | `#64748B` | `#F1F3F5` |
| Information | `#344D67` | `#DFE8F1` |

Warna status adalah indikator fungsional, **bukan** warna merek tambahan.

**Kontrak token CSS referensi** (semantik; diadaptasi ke arsitektur repositori aktual, bukan ditimpa buta): `--primary #344D67`, `--primary-foreground #FFFFFF`, `--primary-hover #293E53`, `--secondary #DFE8F1`, `--secondary-foreground #344D67`, `--background #FFFFFF`, `--foreground #1E293B`, `--card`/`--popover #FFFFFF` (foreground `#1E293B`), `--muted #DFE8F1`, `--muted-foreground #64748B`, `--accent #DFE8F1`, `--accent-foreground #344D67`, `--border`/`--input #DCE3EA`, `--ring #344D67`, `--success #28784F` / `--success-surface #EAF5EE`, `--warning #986715` / `--warning-surface #FFF5E3`, `--destructive #B33D42` / `--destructive-foreground #FFFFFF` / `--destructive-surface #FBEBEC`, `--disabled-surface #F1F3F5`, `--sidebar #FFFFFF`, `--sidebar-foreground #1E293B`, `--sidebar-primary #344D67`, `--sidebar-primary-foreground #FFFFFF`, `--sidebar-accent #DFE8F1`, `--sidebar-accent-foreground #344D67`, `--sidebar-border #DCE3EA`, `--sidebar-ring #344D67`.

**Identitas Masuk (`L40P`):** Merek tampilan publik **`MLATIGRADE`**, institusi **`SMA Negeri 1 Mlati`**, semboyan resmi **`"Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi"`**, panel split kiri `#344D67` di desktop dan header ringkas tunggal di seluler dengan kartu formulir `#FFFFFF` tanpa gradien maupun glassmorphism.

**Distribusi visual (pedoman, bukan rasio CSS):** ±80% Pure White, ±13% Soft Steel, ±7% Nordic Navy. Hindari panel gelap besar, latar penuh navy, kartu berwarna berlebihan, dan dekorasi yang tidak perlu.

## 4. Standar Global & Aturan Komponen

| Properti | Ketentuan |
| :--- | :--- |
| Bahasa desain | Clean Premium Enterprise SaaS |
| Font | Inter — bobot 400, 500, 600, 700 |
| Radius | 8 px (standar) |
| Bayangan | Minimal, nyaris tak terlihat |
| Border | Halus, netral, aksesibel |
| Ikon | Lucide |
| Gradien / Glassmorphism | Tidak ada |
| Animasi | Terbatas dan bertujuan; hormati *reduced motion* |
| Tema | **Hanya terang** |
| Strategi responsif | *Mobile-first* |
| Bahasa antarmuka | Indonesia |

- **Shell aplikasi:** latar, sidebar, dan navigasi atas Pure White; navigasi aktif latar Soft Steel dengan teks/ikon Nordic Navy; navigasi nonaktif teks netral terbaca; pemisah halus; perilaku *collapse/expand* sidebar dipertahankan.
- **Tombol:** primer Navy/teks putih/hover `#293E53`; sekunder Soft Steel/teks Navy; *outline* putih/Navy dengan border netral aksesibel; *ghost* bobot minimal; *destructive* warna semantik dengan dialog konfirmasi tetap. Jangan menjadikan setiap aksi tabel tombol primer solid.
- **Kartu statistik:** permukaan putih, border halus, nilai Navy, wadah ikon Soft Steel, tanpa gradien/border berwarna berlebihan.
- **Tabel:** latar putih; header Soft Steel dengan teks Navy; isi `#1E293B`; teks pendukung `#64748B` bila kontras memungkinkan; pemisah `#DCE3EA`; baris terpilih Soft Steel; aksi ringkas; sorting/filter/paginasi/seleksi/aksi massal/responsif dipertahankan.
- **Form, dropdown, dialog:** latar putih, batas input jelas, indikator fokus Navy, label & validasi terbaca, seluruh konfirmasi dan validasi server tetap.
- **Ruang ujian siswa:** latar & permukaan baca putih; teks soal `#1E293B`; jawaban terpilih latar Soft Steel + border/indikator Navy; tombol navigasi utama Navy/teks putih; wadah timer Soft Steel/teks Navy; progres Navy; nomor belum dijawab putih + border netral terlihat; sudah dijawab Soft Steel/teks Navy; soal aktif Navy/teks putih; ragu-ragu warna *warning*; timer kritis *warning*/*destructive*. Kontrol ukuran huruf, navigasi, autosave, *reconnect*, revisi soal, notifikasi, integritas nilai, dan seluruh pengaman ujian dipertahankan.
- **Notifikasi & status:** warna semantik terbatas; setiap status bermakna wajib punya label/ikon/indikator non-warna; status ujian/operasional **tidak pernah** hanya lewat warna. Notifikasi *dismissible* yang telah disetujui dipertahankan.
- **Toast pembaruan soal (`F30`, mengikat & mengesampingkan saran ikon notifikasi umum):** ringkas kanan-atas, netral, teks Indonesia sederhana "Pembaruan soal" / "Terdapat pembaruan pada soal nomor {n}. Jawaban Anda tetap tersimpan."; **tanpa** emoji, ikon dekoratif, simbol berlebihan, suara, warna mencolok, animasi berkedip/memantul, modal, atau *overlay* pemblokir; tombol X polos (= `DISMISSED`) dan "Baik, saya mengerti" (= `ACKNOWLEDGED`); tanpa batas waktu otomatis; aman *safe-area* seluler dan tidak menutupi timer, jawaban, atau navigasi; tidak merebut fokus dan tidak memicu penalti anti-curang; antrean terbatas tanpa notifikasi hilang; memakai token Information (Navy/Soft Steel) dan Pure White.
- **Identitas lintas peran & klien:** `ADMIN`, `Guru`, `Pengawas`, `Siswa` memakai identitas yang sama (diferensiasi lewat label, izin, navigasi, ikon, dan fungsi — bukan skema warna berbeda), mencakup login, dashboard, manajemen pengguna/akademik, Bank Soal, paket, editor soal & media, persiapan/penjadwalan/ruang, monitoring, ruang ujian, hasil/laporan, pengaturan, antarmuka manajemen & pemulihan, dialog, notifikasi, *loading/empty/error/offline*, serta web, PWA, dan klien native. Antarmuka pemulihan independen tetap independen secara fungsional — **tanpa** ketergantungan runtime baru demi berbagi token (salin nilai token, bukan impor modul bersama).

## 5. Aksesibilitas — Hasil Hitung Kontras (WCAG 2.2 AA)

Rasio dihitung dengan rumus luminans relatif WCAG pada nilai HEX kontrak (tidak ada klaim `PASS` UI karena UI belum diimplementasikan):

| Pasangan | Rasio | Penilaian |
| :--- | :---: | :--- |
| `#344D67` pada `#FFFFFF` | 8,74 | Lulus teks normal |
| `#FFFFFF` pada `#344D67` | 8,74 | Lulus (tombol primer) |
| `#293E53` pada `#FFFFFF` | 11,00 | Lulus |
| `#344D67` pada `#DFE8F1` | 7,05 | Lulus (navigasi aktif, header tabel, timer) |
| `#1E293B` pada `#FFFFFF` / `#DFE8F1` | 14,63 / 11,81 | Lulus |
| `#64748B` pada `#FFFFFF` | 4,76 | Lulus teks normal (tipis) |
| `#64748B` pada `#DFE8F1` | **3,84** | **Gagal teks normal** (hanya teks besar) |
| `#64748B` pada `#F1F3F5` (status Inactive) | **4,28** | **Gagal teks normal** |
| `#28784F` pada `#EAF5EE` | 4,83 | Lulus |
| `#986715` pada `#FFF5E3` | 4,53 | Lulus (margin tipis) |
| `#B33D42` pada `#FCEEEF` | 5,08 | Lulus |
| `#DCE3EA` vs `#FFFFFF` (border) | **1,29** | **Tidak cukup** untuk batas kontrol esensial (perlu ≥3:1) |
| `#DFE8F1` vs `#FFFFFF` (status terpilih) | **1,24** | **Tidak cukup** sebagai satu-satunya indikator non-teks |

**Varian pendukung yang diusulkan untuk `SL6` (warna inti tidak berubah; wajib diverifikasi dan dilaporkan):**

| Token pendukung | HEX | Kontras | Alasan |
| :--- | :---: | :--- | :--- |
| `--text-secondary-on-tint` | `#556275` | 5,00 pada `#DFE8F1`; 5,57 pada `#F1F3F5`; 6,19 pada `#FFFFFF` | Teks pendukung di atas Soft Steel dan teks status Inactive (pengganti `#64748B` pada permukaan berwarna saja). |
| `--border-control` | `#7A8A9C` | 3,53 pada `#FFFFFF` | Batas input/checkbox/radio esensial; `#DCE3EA` tetap untuk pemisah dekoratif. |
| Indikator terpilih | Navy `#344D67` | 8,74 / 7,05 | Jawaban/baris terpilih memakai latar Soft Steel **plus** border/indikator Navy (bukan latar saja). |

Pure White tetap latar utama wajib dan tidak diganti diam-diam.

## 6. Inventaris Dampak terhadap Repositori Aktual (read-only, `2026-11-30`)

- **Sumber token tunggal:** `apps/web/src/styles/globals.css` (blok `:root` baris 5–58) dengan nama token proyek sendiri (`--brand-primary #0f766e` teal, `--bg-canvas #f8fafc`, `--bg-surface #ffffff`, `--fg-primary #0f172a`, `--fg-muted #556275`, `--border-subtle #e2e8f0`, `--border-control #6b7b8f`, `--ring-focus #0f766e`, status success/warning/danger/info). Tailwind v3.4 (`apps/web/tailwind.config.ts`) memetakan warna ke variabel tersebut; `components.json` shadcn ada tetapi token standar shadcn (`--primary`, `--sidebar-*`) belum dipakai.
- **Penggunaan:** ±1.291 rujukan `[var(--…)]` di 57 berkas (terbanyak: `AdminReadinessInsights`, `RepresentativeExamPage`, `ProctorDashboardPage`, `AdminSmartImportDialog`, `RoleShell`); **hampir tanpa warna hardcoded** — 26 literal hex hanya di `AdminPrintDocumentsPanel.tsx` (cetak/dokumen resmi), 14 kelas palet Tailwind (`bg-white` ×11, `text-white`, `text-amber-600`, `bg-black/75` lightbox), 0 gradien, 0 varian `dark:`. Template DOCX `lib/smartImport/masterDocxTemplate.ts` memuat hex tanpa `#`.
- **Tema gelap saat ini ada** (`@media (prefers-color-scheme: dark)` + `:root[data-theme='dark']`, `public/theme-init.js`, `lib/theme.tsx`, toggle tema di `RoleShell.tsx` untuk staf, kunci i18n tema) → harus dihapus/dinonaktifkan untuk "hanya tema terang" di `SL6`, termasuk `meta color-scheme` dan tes yang membungkus `ThemeProvider`.
- **Font:** Inter sudah di-*self-host* (`@fontsource-variable/inter`, `main.tsx`); CSP `font-src 'self' data:` — tidak perlu CDN. Font aksara (Jawa/Arab) dipertahankan untuk konten soal.
- **Radius:** `rounded-lg` saat ini 12 px (paling sering dipakai); standar 8 px = `rounded-md` saat ini → penyesuaian konfigurasi radius, bukan per-komponen.
- **Komponen bersama:** `apps/web/src/components/ui/` (button, badge, alert, card, dialog, input, primitives, sheet, table, tabs) dan `components/patterns/`; shell tunggal `components/layout/RoleShell.tsx` (sidebar + header + dialog pengaturan).
- **Permukaan peran:** Admin (`pages/admin/*`, `components/admin/*`), Guru (`pages/teacher/TeacherWorkspacePage.tsx`), Pengawas (`pages/proctor/ProctorDashboardPage.tsx`), Siswa (`pages/student/*`, `components/exam/*` — timer, navigator soal, `OptionCard`, `StatementMatrix`, ragu-ragu, kontrol A−/A+). **Tidak ada** warna merek berbeda per peran saat ini.
- **Toast:** belum ada komponen toast; `DismissibleNotice` (`AdminSharedHelpers.tsx`) memakai ikon — toast `F30` harus komponen baru tanpa ikon dekoratif.
- **Klien lain:** PWA `apps/web/public/manifest.webmanifest` (`theme_color #0f766e`, `background_color #f8fafc`) dan ikon `public/icons/mas-icon.svg` (`#0f766e`) harus mengikuti palet; klien native `MlatiGrade` belum ada di repositori (`SL6B`–`SL6E`); UI Recovery Console/`SC` belum diimplementasikan (hanya persyaratan); klien lama `legacy/FIREBASEBELAJAR_ID` di luar lingkup kecuali diputuskan lain.
- **Variabel tak terdefinisi yang perlu dibereskan saat migrasi token:** `--text-secondary`, `--bg-surface-muted`, `--shadow-lg`.

## 7. Rencana Eksekusi & Verifikasi

| Fase | Pekerjaan | Bukti wajib |
| :--- | :--- | :--- |
| **`SL6`** | Migrasi token terpusat di `globals.css` (pemetaan `--brand-primary`→`#344D67`, `--bg-canvas`/`--bg-surface`/sidebar→`#FFFFFF`, Soft Steel sebagai sekunder/aktif/terpilih, varian pendukung §5), hapus tema gelap, radius 8 px, ganti hex hardcoded ke token, manifest PWA & ikon, toast `F30`, UI `LCR`/penilaian ulang/bonus/unggah Bank Soal, seluruh peran & klien native | Tangkapan layar sebelum/sesudah layar representatif tiap peran (login, dashboard, Bank Soal, monitoring, ruang ujian) pada desktop/tablet/seluler; konsistensi token; navigasi keyboard; status *loading/empty/error/disabled/hover/focus/selected*; regresi fungsional & pengaman ujian; tidak ada tata letak seluler yang disetujui berubah |
| **`SL8`** | Regresi keamanan & aksesibilitas | Kontras WCAG 2.2 AA terukur, fokus terlihat, status non-warna, tanpa *overflow* horizontal, uji *safe rendering* |
| **`SL9`** | Deployment visual | Hanya dengan otorisasi deployment terpisah |
| **`SL10`** | Kapasitas | Tidak ada regresi performa akibat aset visual |
| **`SL11`** | 5 panduan Bahasa Indonesia | Tangkapan layar panduan memakai identitas final |

Tidak ada klaim `PASS` visual sebelum bukti di atas tersedia.
