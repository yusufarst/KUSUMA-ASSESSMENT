export function DeviceMonitoringHelp() {
  return (
    <details className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--fg-secondary)]">
      <summary className="cursor-pointer font-medium text-[var(--fg-primary)]">Panduan pengawasan perangkat</summary>
      <div className="mt-2 space-y-2">
        <p>Pemeriksaan kesiapan berjalan di perangkat siswa. Hasil pemeriksaan tidak dikirim kepada petugas.</p>
        <p>Peramban tidak dapat memverifikasi root, jailbreak, USB debugging, atau keutuhan sistem operasi. Status yang tidak dapat diverifikasi bukan pelanggaran.</p>
        <p>Pengawas tetap memantau penggunaan layar terbagi, jendela melayang, Picture-in-Picture aplikasi lain, dan VPN sesuai tata tertib.</p>
      </div>
    </details>
  );
}
