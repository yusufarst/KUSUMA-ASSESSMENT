# Penerimaan KUSUMA ASSESSMENT

Penerapan produksi **NO-GO**. Kandidat penerus imutabel **MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7** (`b6a785131e8f3c51123036892a38cba348806fafdf8329979bdc0904b13a5bed`, mempertahankan L42P-R2 & RC4..RC6 utuh di disk) disegel lokal beserta CI PG16 run `47682936158` (`14/14`) dan runner real-app `SL10-RC7` (`MAS-V4-SL10-RC7-1000U-7200S`, `20/20` smoke + Dual-Ledger L42/L44 compatibility + `continuityRouteRegression`, `acceptanceEligible=false`); penerapan produksi tetap NO-GO menunggu preflight baca-saja staging, staging A10, uji perangkat fisik A11, dan persetujuan pemilik.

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

CI PostgreSQL 16.16 native run 47682936158 (agy-rc7-ci3 commit a7e77ffcecc98591a23c2344bdb962206629db14) lulus penuh: Step 5 koordinasi, Step 6 14/14 integrasi PASS, Step 7 20/20 SL10-RC7 + ledger42Compatibility + ledger44Compatibility + continuityRouteRegression langsung GET /api/exam/continuity/status (200/403/401/409, tanpa HTTP 500) PASS; dilengkapi regresi unit backend 27/27 berkas (230/230 test, regresi-backend-unit-v17-rc7.log) dan baseline historis run 47665182423 & 47673304984.

Eksekusi pada host staging sekolah nyata dan konkurensi pekerja produksi sesungguhnya belum dijalankan.

Aksi berikutnya: Jalankan validasi A01 lintas pekerja dan pemulihan pada staging nyata bersama A10.

## A02 — Seluruh 35 persyaratan kinerja

11 PASS, 0 FAIL, 20 NOT VERIFIED, 4 NOT APPLICABLE (35,5% berlaku). CLS lab Edge v16 turun drastis 0,1285 -> 0,0007 (maxClsRoute=0,0131 /siswa 1440px, seluruh 14 sel <= 0,1, LCP lab 276 ms, INP lab 16 ms), PERF-06 PASS (1.050 dataset, legacyLimit500Calls=0, crossPageSelectedVisible=true), PERF-20 teruji S14 PG16 (exS14PackagesPage=0,26 ms, exS14QuestionsPage=0,211 ms, indexUsed=true), PERF-32 & PERF-33 PASS, profil terbatas 4xCPU/150ms uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms, entry index-B-dgPjd5.js 629.369 B raw (189.355 B gzip-9).

20 butir yang bergantung pada host staging nyata (Nginx/Brotli, ramp & endurance 1.000 pengguna / 7.200 detik SL10-RC6), CWV lapangan (PERF-34), dan perangkat fisik (PERF-35) masih terbuka.

Aksi berikutnya: Eksekusi profil beban SL10-RC7 (1.000 pengguna / 7.200s) pada staging nyata (A10) dan perangkat fisik (A11).

## A03 — Penerimaan fitur empat peran

Browser Edge sintetis v16 lulus 53/53 pemeriksaan fungsional (0 gagal, 0 overflow pada 80 sel viewport, 0 axe serius/kritis), login v16 lulus 15/15, ujian/PWA v16 lulus 6/6, aksesibilitas 4 peran 12/12, uji kinerja/paginasi/CLS v16 lulus penuh, Vitest frontend 42/42 berkas (314/314 test), 42/42 pola rute terverifikasi sintetis, dan hotfix RC7 GET /api/exam/continuity/status mengembalikan 200 (ADMIN/GURU/PENGAWAS), 403 (SISWA), 401 (anonim/cabut sesi) pada unit 27/27 (230/230) & CI PG16 47682936158.

Penerimaan ujung-ke-ujung pada host staging nyata dan perangkat fisik (58/58 berlaku) masih terbuka menunggu A10 dan A11.

Aksi berikutnya: Eksekusi skenario empat peran lengkap pada kandidat RC7 di staging dan perangkat fisik.

## A04 — Pemantauan dan optimasi infrastruktur

27/27 unit server (230 test) PASS, 42/42 Vitest web (314 test) PASS, CI PG16 S13 observability PASS (33 request/14 bucket, 2 sampel RUM) pada run 47682936158 & 47665182423, Edge v16 kartu Observabilitas & RUM Lokal PASS (0->1, 14 sampel), dan uji-kolektor-lokal.mjs lulus emulasi Git Bash (emulationOnly: true).

Eksekusi kolektor pada host Linux sekolah nyata dan verifikasi integritas/pemulihan cadangan nyata belum dijalankan.

Aksi berikutnya: Verifikasi konektor kolektor & cadangan nyata saat otorisasi staging A10 dibuka.

## A05 — Sinkronisasi GitHub publik tersanitasi

Cermin publik GitHub main terverifikasi pada rantai RC6/SL10-RC6-R2 dan RC7/SL10-RC7: agy-rc6-final (6b0fc8fa0bde05608c73ffec772cf5990784b026), agy-rc6-r2-final (81527959c37e431a0a5ddf0b229c951b591372a0), agy-rc7-ci3 commit a7e77ffcecc98591a23c2344bdb962206629db14 (CI PG16.16 run 47682936158 Step 5/6/7: 14/14 integrasi + 20/20 smoke + L42/L44 compatibility PASS), dilanjutkan proyeksi akhir agy-rc7-final (tanpa berkas host privat SL10 dan tanpa mengubah apps/web/**, docs/panduan/01..05, sl10-rc6-r2-*, maupun bukti pg16 terdahulu).

Sinkronisasi tetap diperlukan saat ada checkpoint berikut. Register publik telah disanitasi.

Aksi berikutnya: Sinkronkan ulang setelah ada hasil preflight baca-saja & penerimaan staging A10/A11 untuk kandidat RC7.

## A06 — Aksesibilitas empat peran

Edge v16 lulus 12/12 sesi aksesibilitas 4 peran (320/768/1440 px, skala teks 125%, 0 pelanggaran axe, 0 overflow, keyboard lengkap), 5/5 sapuan WCAG 2.2 AA lanjutan (bukti-a11y-lanjutan-v16.json, 0 pelanggaran, prefers-reduced-motion lulus), serta 80/80 sel route-viewport pada fitur-browser-v16 dengan 0 pelanggaran axe serius/kritis.

Pembaca layar pada perangkat nyata, semua alur setiap peran, kontras manual, serta kombinasi media, aksara, orientasi dan gerakan belum selesai diuji.

Aksi berikutnya: Uji pembaca layar nyata dan kombinasi gestur perangkat fisik bersama A11.

## A07 — Lima panduan berbahasa Indonesia

Status aktif saat ini OWNER DEFERRED (#C89A35). Cakupan historis v14 tetap tersimpan utuh: 5/5 panduan (01-Administrator s.d. 05-Teknis-pemilik) + bukti-panduan-indonesia-v14.json.

Penyelarasan akhir Manual Book v16/RC6 ditangguhkan sampai implementasi benar-benar selesai, pemilik meninjau aplikasi, puas atas fungsi & UX, dan memerintahkan penyusunan panduan final secara eksplisit.

Aksi berikutnya: Pertahankan berkas panduan utuh sampai pemilik memerintahkan penyusunan 5 buku panduan final.

## A08 — Kandidat penerus imutabel

verifikasi-rc7.json memverifikasi 184/184 anggota rilis, 159/159 payload sumber backend, ledger 44 langkah, webTreeSha256 identik release-web-rc6 (66459b82d1b97cc3df74a7394d60ede7ec5735931c7155f0926d9c40a761380a); sl10-rc7-pins.mjs --verify-archives lulus 16/16 (0 pelanggaran); 27/27 berkas unit backend (230/230 test, +6 test jalur CLAIMS_ONLY & FULL_BEARER_FALLBACK), tsc --noEmit, eslint --max-warnings=0, build, 42/42 Vitest web (314/314), 5/5 Edge v16, dan CI PG16.16 run 47682936158 (14/14 integrasi + 20/20 smoke + L42/L44 compatibility + continuity route regression PASS) semuanya lulus.

Eksekusi beban SL10-RC7 pada host staging nyata dan uji perangkat fisik berada pada cakupan terpisah A10 dan A11. Temuan HTTP 500 pada RC6 terdahulu kini telah ditutup secara teruji di kandidat penerus imutabel RC7.

Aksi berikutnya: Jalankan preflight baca-saja staging lalu runner SL10-RC7 terpin pada staging host sekolah berizin saat A10 dimulai.

## A09 — PostgreSQL 16 native

CI GitHub Actions run 47682936158 (agy-rc7-ci3 commit a7e77ffcecc98591a23c2344bdb962206629db14, PG 16.16) lulus penuh Step 5, Step 6 (14/14 integrasi PASS, semua Index Scan/Limit), dan Step 7 (20/20 SL10-RC7 + ledger42Compatibility.allPassed=true [L42_STAGING & L42_PROD twin] + ledger44Compatibility.allPassed=true + continuityRouteRegression.allPassed=true [200/403/401/409], 0 lost answers, cleanupVerified=true), melengkapi baseline historis run 47665182423 & 47673304984.

Mesin lokal Windows tidak memiliki biner PG16 dan probe spesifik host Linux nyata (/etc/os-release Ubuntu vs Rocky Linux & firewall) menunggu preflight serta staging A10.

Aksi berikutnya: Eksekusi upgrade 42->44 sintetis pada staging host sekolah berizin saat A10 dimulai.

## A10 — Beban dan ketahanan representatif

Lokal PASS: sl10-rc7-pins.mjs --verify-archives 16/16 (0 pelanggaran), isolasi --self-test 8 permukaan/11 penolakan, continuity-contract --self-test, host-session --self-test, adapter --self-test, Git Bash bash -n & driver --self-test (Dual-Ledger L42/L44 + stop watchdog exit fail-closed). CI PG 16.16 native run 47682936158 (agy-rc7-ci3 commit a7e77ffcecc98591a23c2344bdb962206629db14) LULUS penuh 20/20 skenario nyata SL10-RC7 (18 normal + 2 fault S17/S18 terpisah + 4 StudentOnly) + ledger42Compatibility (L42_STAGING & L42_PROD twin) + ledger44Compatibility (L44_STAGING) + continuityRouteRegression (200/403/401/409 langsung) dengan usesRealAppEndpoints=true, hostExecutionOccurred=false, acceptanceEligible=false, enduranceAccepted=false, 0 lostAnswers, s18RecoveryTimeMs=262.7ms, cleanupVerified=true. Catatan jujur: ci1 (47682152218) dan ci2 (47682509615) gagal pada fixture/urutan uji CI sebelum ci3 lulus lengkap. Eksekusi host staging 1.000U/7.200s tetap BELUM DILAKUKAN.

Belum ada eksekusi preflight baca-saja maupun beban staging nyata kandidat RC7 pada host sekolah untuk Ramp100..Ramp1000, Mixed1000 (960/20/15/5), StudentOnly1000, dan endurance 7.200 detik.

Aksi berikutnya: Berikan otorisasi terpisah HANYA untuk preflight baca-saja staging (sl10-rc7-host-driver.sh preflight) terhadap kandidat imutabel MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7.

## A11 — Perangkat fisik dan PWA terpasang

5 suite Edge v16 lulus penuh (CLS lab p75 turun 0,1285 -> 0,0007; profil 4xCPU/150ms/200KBps uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms). Checklist dipin ke RC6; belum ada pengujian perangkat fisik Android/iOS nyata.

Skenario PWA terpasang dari ikon, rotasi layar fisik, jaringan Wi-Fi/seluler sekolah nyata, dan pembaca layar belum diverifikasi.

Aksi berikutnya: Uji kandidat RC7 pada perangkat fisik Android/iOS dengan akun sintetis saat staging A10 dibuka.
