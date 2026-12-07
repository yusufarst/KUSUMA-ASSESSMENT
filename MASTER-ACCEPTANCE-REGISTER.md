# Penerimaan KUSUMA ASSESSMENT

Penerapan produksi **NO-GO**. Kandidat penerus imutabel **MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7** (`b6a785131e8f3c51123036892a38cba348806fafdf8329979bdc0904b13a5bed`, mempertahankan L42P-R2 & RC4..RC6 utuh di disk) tervalidasi bersama perkakas operasional **SL10-RC7-R3** (`MAS-V4-SL10-RC7-R3-1000U-7200S`, melestarikan 26/26 pin `SL10-RC7-R2`) serta lulus penuh CI PostgreSQL 16.16 Native run `47735218892` (`agy-rc7-r3-ci2`, Step 5, Step 6 `14/14`, Step 7 `R2 20/20 + 4`, Step 8 `uji-sl10-rc7-r3-pg16.mjs` PASS, `hostExecutionOccurred=false`, `acceptanceEligible=false`, `enduranceAccepted=false`); penerapan produksi tetap **NO-GO** menunggu provisioning & uji beban host staging A10 berizin, uji perangkat fisik A11, dan persetujuan pemilik.

**Tiga indikator capaian workstream:**
- Baseline historis pra-penangguhan A07 (RC4): **4/11 (36,4%)**
- Capaian keseluruhan (MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7): **3/11 (27,3%)** (1 `OWNER DEFERRED`)
- Capaian aktif non-ditangguhkan (tanpa A07 `OWNER DEFERRED`): **3/10 (30,0%)**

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

CI PostgreSQL 16.16 native run 47692767106 (agy-rc7-r2-ci4 commit c7a55c52dc0e69cd82c090b0ab2ef20480c95419) & run 47682936158 (agy-rc7-ci3) lulus penuh: Step 5 koordinasi, Step 6 14/14 integrasi PASS, Step 7 20/20 SL10-RC7-R2 (bootstrap 0->44 sekali pakai, tolak L35 UNSUPPORTED_LEDGER_35, L42/L44 compatibility, fail-loud cleanup) PASS; dilengkapi regresi unit backend 27/27 berkas (230/230 test, regresi-backend-unit-v17-rc7.log) dan baseline historis run 47665182423 & 47673304984. Dilengkapi CI PostgreSQL 16.16 native SL10-RC7-R3 run 47735218892 (commit e0f89cdd386f5df69fdfae3265bd9c4416d5d2e7): skrip Bash single-tx REPEATABLE READ READ ONLY, konsistensi snapshot antartabel + visibilitas pg_locks live, peer Unix socket + RLS, L42_PROD->L44_PROD upgrade, & pembatalan mid-run watchdog lulus; host sekolah tetap belum dieksekusi.

Eksekusi pada host staging sekolah nyata dan konkurensi pekerja produksi sesungguhnya belum dijalankan.

Aksi berikutnya: Jalankan validasi A01 lintas pekerja dan pemulihan pada staging nyata bersama A10.

## A02 — Seluruh 35 persyaratan kinerja

11 PASS, 0 FAIL, 20 NOT VERIFIED, 4 NOT APPLICABLE (35,5% berlaku). CLS lab Edge v16 turun drastis 0,1285 -> 0,0007 (maxClsRoute=0,0131 /siswa 1440px, seluruh 14 sel <= 0,1, LCP lab 276 ms, INP lab 16 ms), PERF-06 PASS (1.050 dataset, legacyLimit500Calls=0, crossPageSelectedVisible=true), PERF-20 teruji S14 PG16 (exS14PackagesPage=0,26 ms, exS14QuestionsPage=0,211 ms, indexUsed=true), PERF-32 & PERF-33 PASS, profil terbatas 4xCPU/150ms uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms, entry index-B-dgPjd5.js 629.369 B raw (189.355 B gzip-9).

20 butir yang bergantung pada host staging nyata (Nginx/Brotli, ramp & endurance 1.000 pengguna / 7.200 detik SL10-RC7-R2 untuk kandidat RC7), CWV lapangan (PERF-34), dan perangkat fisik (PERF-35) masih terbuka.

Aksi berikutnya: Eksekusi `sl10-rc7-r3-provision.ps1 -Action Provision` lalu lanjutkan uji beban SL10-RC7-R3 pada staging nyata (A10) dan perangkat fisik (A11) untuk RC7.

## A03 — Penerimaan fitur empat peran

Browser Edge sintetis v16 lulus 53/53 pemeriksaan fungsional (0 gagal, 0 overflow pada 80 sel viewport, 0 axe serius/kritis), login v16 lulus 15/15, ujian/PWA v16 lulus 6/6, aksesibilitas 4 peran 12/12, uji kinerja/paginasi/CLS v16 lulus penuh, Vitest frontend 42/42 berkas (314/314 test), 42/42 pola rute terverifikasi sintetis, dan hotfix RC7 GET /api/exam/continuity/status mengembalikan 200 (ADMIN/GURU/PENGAWAS), 403 (SISWA), 401 (anonim/cabut sesi) pada unit 27/27 (230/230) & CI PG16 47682936158.

Penerimaan ujung-ke-ujung pada host staging nyata dan perangkat fisik (58/58 berlaku) masih terbuka menunggu A10 dan A11.

Aksi berikutnya: Eksekusi skenario empat peran lengkap pada kandidat RC7 di staging dan perangkat fisik.

## A04 — Pemantauan dan optimasi infrastruktur

27/27 unit server (230 test) PASS, 42/42 Vitest web (314 test) PASS, CI PG16 S13 observability PASS (33 request/14 bucket, 2 sampel RUM) pada run 47682936158 & 47665182423, Edge v16 kartu Observabilitas & RUM Lokal PASS (0->1, 14 sampel), dan uji-kolektor-lokal.mjs lulus emulasi Git Bash (emulationOnly: true).

Eksekusi kolektor pada host Linux sekolah nyata dan verifikasi integritas/pemulihan cadangan nyata belum dijalankan.

Aksi berikutnya: Verifikasi konektor kolektor & cadangan nyata saat otorisasi staging A10 dibuka.

## A05 — Sinkronisasi GitHub publik tersanitasi

Cermin publik GitHub main terverifikasi pada rantai RC6/SL10-RC6-R2, RC7/SL10-RC7 (agy-rc7-final b4e9a4c228995eb743f458889a2259ab598db3b4), serta SL10-RC7-R2: agy-rc7-r2-ci4 commit c7a55c52dc0e69cd82c090b0ab2ef20480c95419 (CI PG16.16 run 47692767106 Step 5/6/7 LULUS PENUH), dilanjutkan proyeksi akhir agy-rc7-r2-final (tanpa berkas host privat SL10 dan tanpa mengubah apps/**, migrations/**, docs/panduan/01..05, sl10-rc6-r2-*, sl10-rc7-*, maupun bukti pg16 terdahulu).

Sinkronisasi tetap diperlukan saat ada checkpoint berikut. Register publik telah disanitasi.

Aksi berikutnya: Sinkronkan ulang setelah ada hasil preflight baca-saja SL10-RC7-R2 & penerimaan staging A10/A11 untuk kandidat RC7.

## A06 — Aksesibilitas empat peran

Edge v16 lulus 12/12 sesi aksesibilitas 4 peran (320/768/1440 px, skala teks 125%, 0 pelanggaran axe, 0 overflow, keyboard lengkap), 5/5 sapuan WCAG 2.2 AA lanjutan (bukti-a11y-lanjutan-v16.json, 0 pelanggaran, prefers-reduced-motion lulus), serta 80/80 sel route-viewport pada fitur-browser-v16 dengan 0 pelanggaran axe serius/kritis.

Pembaca layar pada perangkat nyata, semua alur setiap peran, kontras manual, serta kombinasi media, aksara, orientasi dan gerakan belum selesai diuji.

Aksi berikutnya: Uji pembaca layar nyata dan kombinasi gestur perangkat fisik bersama A11.

## A07 — Lima panduan berbahasa Indonesia

Status aktif saat ini OWNER DEFERRED (#C89A35). Cakupan historis v14 tetap tersimpan utuh: 5/5 panduan (01-Administrator s.d. 05-Teknis-pemilik) + bukti-panduan-indonesia-v14.json.

Penyelarasan akhir Manual Book v16/RC6 ditangguhkan sampai implementasi benar-benar selesai, pemilik meninjau aplikasi, puas atas fungsi & UX, dan memerintahkan penyusunan panduan final secara eksplisit.

Aksi berikutnya: Pertahankan berkas panduan utuh sampai pemilik memerintahkan penyusunan 5 buku panduan final.

## A08 — Kandidat penerus imutabel

verifikasi-rc7.json memverifikasi 184/184 anggota rilis, 159/159 payload sumber backend, ledger 44 langkah, webTreeSha256 identik release-web-rc6 (66459b82d1b97cc3df74a7394d60ede7ec5735931c7155f0926d9c40a761380a); sl10-rc7-r2-pins.mjs --verify-all lulus 26/26 (16 arsip/berkas kunci + 10 perkakas SL10-RC7-R2); 27/27 berkas unit backend (230/230 test), tsc --noEmit, eslint --max-warnings=0, build, 42/42 Vitest web (314/314), 5/5 Edge v16, dan CI PG16.16 run 47682936158 + 47692767106 (SL10-RC7-R2 20/20 + bootstrap 0->44 + fail-loud cleanup + tolak L35 PASS) semuanya lulus.

Eksekusi beban SL10-RC7 pada host staging nyata dan uji perangkat fisik berada pada cakupan terpisah A10 dan A11. Temuan HTTP 500 pada RC6 terdahulu kini telah ditutup secara teruji di kandidat penerus imutabel RC7.

Aksi berikutnya: Jalankan preflight baca-saja staging SL10-RC7-R2 lalu fase provisioning & runner terpin pada staging host sekolah berizin saat A10 dimulai.

## A09 — PostgreSQL 16 native

CI GitHub Actions run 47692767106 (agy-rc7-r2-ci4 commit c7a55c52dc0e69cd82c090b0ab2ef20480c95419, PG 16.16) lulus penuh Step 5, Step 6 (14/14 integrasi PASS), dan Step 7 (sl10-rc7-r2-session-core: reproduksi bug DB kosong MIGRATION_LEDGER_MISSING, bootstrap disetujui 0->44 + verifikasi digest exact, tolak L35_STAGING_LEGACY [mas_v4_sl2_dev & mas_v4_sl2_test] sebagai UNSUPPORTED_LEDGER_35 -> UNKNOWN tanpa mutasi, tolak 5 target + tabrakan DB tanpa DROP, cleanup fail-loud SL10_RC7_R2_CLEANUP_FAILED, 20/20 Mixed + 4 StudentOnly PASS, L42/L44 compatibility PASS), melengkapi run 47682936158 & baseline 47665182423/47673304984. Ditambah verifikasi PG 16.16 native SL10-RC7-R3 run 47735218892 (`agy-rc7-r3-ci2`, `e0f89cdd386f5df69fdfae3265bd9c4416d5d2e7`): rekonsiliasi katalog langsung **23 kolom inti (5+8+2+2+3+3) + 4 kolom fence**, kueri single-tx `REPEATABLE READ READ ONLY`, auth `unix_peer`, penolakan `L35_STAGING_LEGACY` (`mas_v4_sl2_dev`/`test` tetap utuh), upgrade `L42_PROD->L44_PROD`, dan pembatalan watchdog mid-run lewat `runSl10Rc7R2SessionCore` PASS penuh (setelah `agy-rc7-r3-ci1` `47734339857` gagal penyiapan DB `0003p`).

Mesin lokal Windows tidak memiliki biner PG16 dan probe spesifik host Linux nyata (/etc/os-release Ubuntu vs Rocky Linux & firewall) menunggu preflight serta staging A10.

Aksi berikutnya: Eksekusi upgrade 42->44 sintetis pada staging host sekolah berizin saat A10 dimulai.

## A10 — Beban dan ketahanan representatif

Lokal SL10-RC7-R3 PASS (19/19 Grup A/B/D/E/F/G, failed=0, `bukti-uji-lokal-sl10-rc7-r3.json`), pin R2 26/26 & R3 12/12 allMatched=true, Windows PowerShell PS 5.1 entrypoints (`preflight.ps1`, `provision.ps1`, `run.ps1`) + deterministic `tar.exe --format=ustar` + `Format-R3WinArg` + `Invoke-R3ProcessCapture` (`ProcessStartInfo`) lolos. CI GitHub Actions PG 16.16 native `agy-rc7-r3-ci2` run 47735218892 (`e0f89cdd386f5df69fdfae3265bd9c4416d5d2e7`) LULUS PENUH Steps 5, 6 (14/14), 7 (R2 20/20 + 4), dan Step 8 (`uji-sl10-rc7-r3-pg16.mjs`: 23+4 kolom PG16, single-tx snapshot, unix_peer, RLS, tolak L35, L42_PROD->L44_PROD upgrade, safety-lib PGID kill + canary, & mid-run safety abort lewat `runSl10Rc7R2SessionCore`), setelah jujur mencatat percobaan `agy-rc7-r3-ci1` (`47734339857`) gagal setup `0003p`. Melengkapi CI PG16 SL10-RC7-R2 run 47692767106. Eksekusi host staging nyata (`provision` dan beban 1.000U/7.200s) TETAP BELUM DILAKUKAN (`hostExecutionOccurred=false`, `acceptanceEligible=false`, `enduranceAccepted=false`, `NO-GO`).

Belum ada eksekusi beban staging nyata kandidat RC7 pada host sekolah untuk Ramp100..Ramp1000, Mixed1000 (960/20/15/5), StudentOnly1000, dan endurance 7.200 detik (staging runner/kandidat server masih perlu fase provisioning terpisah sesudah preflight).

Aksi berikutnya: powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops\school-local\sl10\sl10-rc7-r3-provision.ps1 -Action Provision

## A11 — Perangkat fisik dan PWA terpasang

5 suite Edge v16 lulus penuh (CLS lab p75 turun 0,1285 -> 0,0007; profil 4xCPU/150ms/200KBps uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms). Daftar periksa PENERIMAAN-PERANGKAT-DAN-PWA.md telah dipin ke kandidat RC7; belum ada pengujian perangkat fisik Android/iOS nyata.

Skenario PWA terpasang dari ikon, rotasi layar fisik, jaringan Wi-Fi/seluler sekolah nyata, dan pembaca layar pada kandidat RC7 belum diverifikasi.

Aksi berikutnya: Uji kandidat RC7 pada perangkat fisik Android/iOS dengan akun sintetis setelah `sl10-rc7-r3-provision.ps1 -Action Provision` & staging A10 dibuka.
