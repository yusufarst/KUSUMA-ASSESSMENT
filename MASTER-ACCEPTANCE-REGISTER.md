# Penerimaan KUSUMA ASSESSMENT

Penerapan produksi **NO-GO**. Kandidat imutabel **MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC6** (`963562dadc116704163d23e51593a75a2b9aa8a81c2755aa00bae32f5be32376`) disegel lokal beserta CI PG16 run `47665182423` dan runner `SL10-RC6` (`MAS-V4-SL10-RC6-1000U-7200S`); penerapan produksi tetap NO-GO menunggu staging A10, uji perangkat fisik A11, dan persetujuan pemilik.

**Tiga indikator capaian workstream:**
- Baseline historis pra-penangguhan A07 (RC4): **4/11 (36,4%)**
- Capaian keseluruhan (MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC6): **3/11 (27,3%)** (1 `OWNER DEFERRED`)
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

CI PostgreSQL 16.16 run 47665182423 (commit ad3cc10dbbb6978675b417867baa4edf6df8d222, S01..S14 14/14 PASS) melengkapi run 47656672513 & 47638587046, plus 26/26 unit server (224 test) dan 425/425 validasi statis.

Eksekusi pada host staging sekolah nyata dan konkurensi pekerja produksi sesungguhnya belum dijalankan.

Aksi berikutnya: Jalankan validasi A01 lintas pekerja dan pemulihan pada staging nyata bersama A10.

## A02 — Seluruh 35 persyaratan kinerja

11 PASS, 0 FAIL, 20 NOT VERIFIED, 4 NOT APPLICABLE (35,5% berlaku). CLS lab Edge v16 turun drastis 0,1285 -> 0,0007 (maxClsRoute=0,0131 /siswa 1440px, seluruh 14 sel <= 0,1, LCP lab 276 ms, INP lab 16 ms), PERF-06 PASS (1.050 dataset, legacyLimit500Calls=0, crossPageSelectedVisible=true), PERF-20 teruji S14 PG16 (exS14PackagesPage=0,26 ms, exS14QuestionsPage=0,211 ms, indexUsed=true), PERF-32 & PERF-33 PASS, profil terbatas 4xCPU/150ms uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms, entry index-B-dgPjd5.js 629.369 B raw (189.355 B gzip-9).

20 butir yang bergantung pada host staging nyata (Nginx/Brotli, ramp & endurance 1.000 pengguna / 7.200 detik SL10-RC6), CWV lapangan (PERF-34), dan perangkat fisik (PERF-35) masih terbuka.

Aksi berikutnya: Eksekusi profil beban SL10-RC6 (1.000 pengguna / 7.200s) pada staging nyata (A10) dan perangkat fisik (A11).

## A03 — Penerimaan fitur empat peran

Browser Edge sintetis v16 lulus 53/53 pemeriksaan fungsional (0 gagal, 0 overflow pada 80 sel viewport, 0 axe serius/kritis), login v16 lulus 15/15, ujian/PWA v16 lulus 6/6, aksesibilitas 4 peran 12/12, uji kinerja/paginasi/CLS v16 lulus penuh (reachedQ1050=true, crossPageSelectedVisible=true, legacyLimit500Calls=0), Vitest frontend 42/42 berkas (314/314 test), dan 42/42 pola rute terverifikasi sintetis.

Penerimaan ujung-ke-ujung pada host staging nyata dan perangkat fisik (58/58 berlaku) masih terbuka menunggu A10 dan A11.

Aksi berikutnya: Eksekusi skenario empat peran lengkap pada kandidat RC6 di staging dan perangkat fisik.

## A04 — Pemantauan dan optimasi infrastruktur

26/26 unit server (224 test) PASS, 42/42 Vitest web (314 test) PASS, CI PG16 S13 observability PASS (33 request/14 bucket, 2 sampel RUM), Edge v16 kartu Observabilitas & RUM Lokal PASS (0->1, 14 sampel), dan uji-kolektor-lokal.mjs lulus emulasi Git Bash (emulationOnly: true).

Eksekusi kolektor pada host Linux sekolah nyata dan verifikasi integritas/pemulihan cadangan nyata belum dijalankan.

Aksi berikutnya: Verifikasi konektor kolektor & cadangan nyata saat otorisasi staging A10 dibuka.

## A05 — Sinkronisasi GitHub publik tersanitasi

Cermin publik GitHub main terverifikasi pada rantai RC6: agy-rc6-ci3 commit ad3cc10dbbb6978675b417867baa4edf6df8d222 (manifest 0eca1f79c5d239b5e3fcf62b686cb740fb01c4728416601c0837253f084efc6e, 386 berkas, CI PG16 run 47665182423 14/14 PASS) dilanjutkan sinkronisasi akhir agy-rc6-final.

Sinkronisasi tetap diperlukan saat ada checkpoint berikut. Register publik telah disanitasi.

Aksi berikutnya: Sinkronkan ulang setelah ada penerimaan staging A10/A11 untuk kandidat RC6.

## A06 — Aksesibilitas empat peran

Edge v16 lulus 12/12 sesi aksesibilitas 4 peran (320/768/1440 px, skala teks 125%, 0 pelanggaran axe, 0 overflow, keyboard lengkap), 5/5 sapuan WCAG 2.2 AA lanjutan (bukti-a11y-lanjutan-v16.json, 0 pelanggaran, prefers-reduced-motion lulus), serta 80/80 sel route-viewport pada fitur-browser-v16 dengan 0 pelanggaran axe serius/kritis.

Pembaca layar pada perangkat nyata, semua alur setiap peran, kontras manual, serta kombinasi media, aksara, orientasi dan gerakan belum selesai diuji.

Aksi berikutnya: Uji pembaca layar nyata dan kombinasi gestur perangkat fisik bersama A11.

## A07 — Lima panduan berbahasa Indonesia

Status aktif saat ini OWNER DEFERRED (#C89A35). Cakupan historis v14 tetap tersimpan utuh: 5/5 panduan (01-Administrator s.d. 05-Teknis-pemilik) + bukti-panduan-indonesia-v14.json.

Penyelarasan akhir Manual Book v16/RC6 ditangguhkan sampai implementasi benar-benar selesai, pemilik meninjau aplikasi, puas atas fungsi & UX, dan memerintahkan penyusunan panduan final secara eksplisit.

Aksi berikutnya: Pertahankan berkas panduan utuh sampai pemilik memerintahkan penyusunan 5 buku panduan final.

## A08 — Kandidat penerus imutabel

verifikasi-rc6.json memverifikasi 184/184 anggota rilis, 158/158 payload sumber, ledger 44 langkah, pin env.ts identik (a387afff...), nol pelanggaran, dan origin produksi tunggal; sl10-rc6 --self-test & --mock-test PASS (hostExecutionOccurred=false); 26/26 unit server (224), 42/42 Vitest web (314), CI PG16 14/14, dan 5/5 Edge v16 PASS.

Eksekusi beban SL10-RC6 pada host staging nyata dan uji perangkat berada pada cakupan A10 dan A11.

Aksi berikutnya: Jalankan runner SL10-RC6 terpin pada staging host sekolah berizin saat A10 dimulai.

## A09 — PostgreSQL 16 native

CI GitHub Actions run 47665182423 pada commit ad3cc10dbbb6978675b417867baa4edf6df8d222 (PG 16.16) lulus Step 5 dan Step 6 (14/14 skenario PG16 PASS, Index Scan EXPLAIN S12+S14 termasuk exS14PackagesPage=0,26 ms & exS14QuestionsPage=0,211 ms, 33 trace / 2 sampel RUM S13); melengkapi run 47656672513.

Mesin lokal Windows tidak memiliki biner PG16 dan probe raw khusus Rocky Linux menunggu A10.

Aksi berikutnya: Eksekusi upgrade 42->44 sintetis pada staging host sekolah berizin saat A10 dimulai.

## A10 — Beban dan ketahanan representatif

Protokol PENERIMAAN-BEBAN-STAGING.md dipin ke RC6 (target 1.000 pengguna / 7.200 detik / 20 skenario; historis L39P MAX_SAFE=850/3600s non-transferable; Sustained500_90m tetap OWNER WAIVED / NOT TESTED). Verifikasi lokal PASS pada isolasi --self-test (8 permukaan, 10 penolakan negatif, hostExecutionOccurred=false), host-session --self-test, engine --self-test, dan --mock-test (20 skenario, classification=MOCK_ONLY_NOT_HOST_ACCEPTANCE, acceptanceEligible=false). Belum ada eksekusi host staging.

Belum ada eksekusi kandidat RC6 di host staging sekolah nyata untuk Ramp100..Ramp1000, kapasitas aman 1.000 pengguna, endurance 7.200s, serta pengaitan mock harness (/api/sl10-rc6/scenario/*) ke eksekusi endpoint live terautentikasi.

Aksi berikutnya: Otorisasi terpisah eksekusi staging terisolasi A10 kandidat MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC6 dengan runner SL10-RC6 pada host sekolah (pertahankan L42P-R2 & status NO-GO).

## A11 — Perangkat fisik dan PWA terpasang

5 suite Edge v16 lulus penuh (CLS lab p75 turun 0,1285 -> 0,0007; profil 4xCPU/150ms/200KBps uncompressed 4418/4519/6793 ms & gzip 1932/2027/2721 ms). Checklist dipin ke RC6; belum ada pengujian perangkat fisik Android/iOS nyata.

Skenario PWA terpasang dari ikon, rotasi layar fisik, jaringan Wi-Fi/seluler sekolah nyata, dan pembaca layar belum diverifikasi.

Aksi berikutnya: Uji kandidat RC6 pada perangkat fisik Android/iOS dengan akun sintetis saat staging A10 dibuka.

