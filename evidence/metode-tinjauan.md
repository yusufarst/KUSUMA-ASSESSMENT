# Metode verifikasi dan publikasi

Setiap berkas publik masuk melalui manifest eksplisit. SHA-256 sumber, salinan dan blob Git diperiksa. Pemindaian rahasia memeriksa pohon yang benar-benar akan disebarkan. Isi yang memerlukan persetujuan atau pembuktian tambahan ditahan.

Sinkronisasi memerlukan peninjauan ulang perubahan, bukti pengujian yang relevan, SHA commit yang disetujui, dan pemeriksaan bahwa ref utama sama dengan keadaan yang diharapkan. Kandidat ini menggunakan riwayat baru untuk publikasi proyeksi sumber. Rilis operasional dan cadangan berdiri sendiri. Penerapan produksi berada dalam gerbang penerimaan terpisah.
