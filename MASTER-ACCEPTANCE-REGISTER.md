# Penerimaan KUSUMA ASSESSMENT

Penerapan produksi **NO-GO**. Kandidat imutabel **MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC5** (`5eb72deb9607b757405c41de2d3cd404dde71de4593d7d23f52dd46e8974a7de`) disegel lokal beserta CI PG16 run `47656672513`; penerapan produksi tetap NO-GO menunggu staging dan persetujuan pemilik.

**Tiga indikator capaian workstream:**
- Baseline historis pra-penangguhan A07 (RC4): **4/11 (36,4%)**
- Capaian keseluruhan (MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC5): **3/11 (27,3%)** (1 `OWNER DEFERRED`)
- Capaian aktif non-ditangguhkan (tanpa A07 `OWNER DEFERRED`): **3/10 (30%)**

| ID | Workstream | Implementasi | Penerimaan |
|---|---|---|---|
| A01 | Koordinasi pemeliharaan atomik lintas periode | IMPLEMENTED | NOT VERIFIED |
| A02 | Seluruh 35 persyaratan kinerja | IN PROGRESS | NOT VERIFIED |
| A03 | Penerimaan fitur empat peran | IMPLEMENTED | NOT VERIFIED |
| A04 | Pemantauan dan optimasi infrastruktur | IMPLEMENTED | NOT VERIFIED |
| A05 | Sinkronisasi GitHub publik tersanitasi | IMPLEMENTED | PASS |
| A06 | Aksesibilitas empat peran | IMPLEMENTED | NOT VERIFIED |
| A07 | Lima panduan berbahasa Indonesia | IMPLEMENTED | OWNER DEFERRED (#C89A35) |
| A08 | Kandidat penerus imutabel | IMPLEMENTED | PASS |
| A09 | PostgreSQL 16 native | IMPLEMENTED | PASS |
| A10 | Beban dan ketahanan representatif | IN PROGRESS | BLOCKED |
| A11 | Perangkat fisik dan PWA terpasang | IN PROGRESS | BLOCKED |

## A01 — Koordinasi pemeliharaan atomik lintas periode

CI PostgreSQL 16.16 run 47656672513 (commit e7f1150110e214b22af05fc5d918a9bbaec2868f) & run 47638587046 lulus penuh termasuk Step 5 koordinasi + Step 6 13/13 skenario (REVOKE ALL exam_maintenance_fence, RLS, RPC ujian, 3 pekerja SIGKILL media, pg_dump/psql), serta 25/25 unit server (220 test) dan 425/425 validasi statis.

Eksekusi pada host staging sekolah nyata dan konkurensi pekerja produksi sesungguhnya belum dijalankan.

Aksi berikutnya: Jalankan validasi A01 lintas pekerja dan pemulihan pada staging nyata bersama A10.

## A02 — Seluruh 35 persyaratan kinerja

11 PASS, 0 FAIL, 20 NOT VERIFIED, 4 NOT APPLICABLE (35,5% berlaku). PERF-06 (rowsPage1=25, rowsSize50=50, search500Ms=86 ms), PERF-32 (33 request/14 bucket CI PG16 + UI malas 0->1), dan PERF-33 (CI 2 sampel + Edge 12 sampel) lulus cakupan lokal/CI. Bundle RC5: entry assets/index-D3Cz2SKm.js 727.897 B raw (214.472 B gzip-9), CSS 58.057 B raw (12.445 B gzip-9), login v15 median 1.509 ms baru / 1.510 ms ulang, PG16 EXPLAIN Index Scan.

20 butir yang bergantung pada host staging nyata (Nginx/Brotli, ramp/kapasitas 100-850 sesi), CWV lapangan (PERF-34), dan perangkat fisik (PERF-35) masih terbuka.

Aksi berikutnya: Eksekusi profil beban SL10-RC5 pada staging nyata (A10) dan perangkat fisik (A11).

## A03 — Penerimaan fitur empat peran

Browser Edge sintetis v15 lulus 53/53 pemeriksaan fungsional (0 gagal, 0 overflow pada 80 sel viewport), login v15 lulus 15/15, ujian/PWA v15 lulus 6/6, uji kinerja/templat/RUM v15 lulus penuh (durasiAfterTpl=120), Vitest frontend lulus 41/41 berkas (310/310 test), dan 42/42 pola rute terverifikasi sintetis.

Penerimaan ujung-ke-ujung pada host staging nyata dan perangkat fisik (58/58 berlaku) masih terbuka menunggu A10 dan A11.

Aksi berikutnya: Eksekusi skenario empat peran lengkap pada kandidat RC5 di staging dan perangkat fisik.

## A04 — Pemantauan dan optimasi infrastruktur

25/25 unit server (220 test) PASS, admin-media-fence-recovery.test.tsx PASS, ops-tracing-and-rum.unit.test.ts PASS, CI PG16 S13 observability PASS, Edge v15 kartu Observabilitas & RUM Lokal PASS, dan uji-kolektor-lokal.mjs lulus emulasi Git Bash (ditandai emulationOnly: true).

Eksekusi kolektor pada host Linux sekolah nyata dan verifikasi integritas/pemulihan cadangan nyata belum dijalankan.

Aksi berikutnya: Verifikasi konektor kolektor & cadangan nyata saat otorisasi staging A10 dibuka.

## A05 — Sinkronisasi GitHub publik tersanitasi

Cermin publik GitHub main terverifikasi penuh pada rantai RC5: agy-rc5-ci7 commit e7f1150110e214b22af05fc5d918a9bbaec2868f (manifest beceaf5a16352d2fdc7c7597d18661c2672ba5d75312a0c982f02c5318dd3b49, 382 berkas, CI PG16 run 47656672513 13/13 PASS) diikuti sinkronisasi akhir agy-rc5-final.

Sinkronisasi tetap diperlukan saat ada checkpoint berikut. Register publik telah disanitasi.

Aksi berikutnya: Sinkronkan ulang setelah ada penerimaan staging A10/A11 untuk kandidat RC5.

## A06 — Aksesibilitas empat peran

Edge v15 lulus 12/12 sesi aksesibilitas 4 peran (320/768/1440 px, skala teks 125%, 0 pelanggaran axe, 0 overflow, keyboard lengkap), 5/5 sapuan WCAG 2.2 AA lanjutan (bukti-a11y-lanjutan-v15.json, 0 pelanggaran, prefers-reduced-motion lulus), serta 80/80 sel route-viewport pada fitur-browser-v15 dengan 0 pelanggaran axe serius/kritis.

Pembaca layar pada perangkat nyata, semua alur setiap peran, kontras manual, serta kombinasi media, aksara, orientasi dan gerakan belum selesai diuji.

Aksi berikutnya: Uji pembaca layar nyata dan kombinasi gestur perangkat fisik bersama A11.

## A07 — Lima panduan berbahasa Indonesia

Status aktif saat ini OWNER DEFERRED (#C89A35). Cakupan historis v14 tetap tersimpan utuh: 5/5 panduan (01-Administrator s.d. 05-Teknis-pemilik) + bukti-panduan-indonesia-v14.json.

Penyelarasan akhir Manual Book v15/RC5 ditangguhkan sampai implementasi benar-benar selesai, pemilik meninjau aplikasi, puas atas fungsi & UX, dan memerintahkan penyusunan panduan final secara eksplisit.

Aksi berikutnya: Pertahankan berkas panduan utuh sampai pemilik memerintahkan penyusunan 5 buku panduan final.

## A08 — Kandidat penerus imutabel

verifikasi-rc5.json memverifikasi 177/177 anggota rilis, 156/156 payload sumber, ledger 44 langkah, pin env.ts tidak berubah, nol pelanggaran pemindaian, dan origin produksi tunggal; sl10-rc5-staging-origin-isolation.mjs --self-test PASS (bukti-isolasi-sl10-rc5.json); 25/25 unit server (220), 41/41 Vitest web (310), CI PG16 13/13, dan 5/5 Edge v15 PASS.

Eksekusi beban SL10-RC5 pada host staging nyata dan uji perangkat berada pada cakupan A10 dan A11.

Aksi berikutnya: Jalankan runner SL10-RC5 terpin pada staging host sekolah berizin saat A10 dimulai.

## A09 — PostgreSQL 16 native

CI GitHub Actions run 47656672513 pada commit e7f1150110e214b22af05fc5d918a9bbaec2868f (PG 16.16) lulus Step 5 dan Step 6 (13/13 skenario PG16 PASS, Index Scan EXPLAIN S12, 33 trace / 2 sampel RUM S13); melengkapi run 47638587046.

Mesin lokal Windows tidak memiliki biner PG16 dan probe raw khusus Rocky Linux menunggu A10.

Aksi berikutnya: Eksekusi upgrade 42->44 sintetis pada staging host sekolah berizin saat A10 dimulai.

## A10 — Beban dan ketahanan representatif

Protokol PENERIMAAN-BEBAN-STAGING.md dipin ke MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC5 (MAX_SAFE=850, durasi 3600/3600 detik / 60 menit; Sustained500_90m tetap OWNER WAIVED / NOT TESTED) dan --self-test isolasi lulus (bukti-isolasi-sl10-rc5.json). Belum ada eksekusi host staging.

Belum ada eksekusi kandidat RC5 di host staging nyata untuk ramp, kapasitas, endurance 3600s, atau konsumsi sumber daya.

Aksi berikutnya: Otorisasi staging sekolah terisolasi dan jalankan runner SL10-RC5 (Ramp100/250/427 + endurance 60 menit).

## A11 — Perangkat fisik dan PWA terpasang

5 suite Edge v15 lulus penuh (fitur-browser-v15 80/80 + 53/53, login v15 15/15, ujian/PWA v15 6/6, aksesibilitas 4 peran 12/12, kinerja/a11y lanjutan v15 + constrained 4xCPU 4946/5159/7212 ms). Checklist dipin ke RC5; belum ada pengujian perangkat fisik Android/iOS nyata.

Skenario PWA terpasang dari ikon, rotasi layar fisik, jaringan Wi-Fi/seluler sekolah nyata, dan pembaca layar belum diverifikasi.

Aksi berikutnya: Uji kandidat RC5 pada perangkat fisik Android/iOS dengan akun sintetis saat staging A10 dibuka.

