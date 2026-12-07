/**
 * FD-ADM-01: Single source of truth for student violation tolerance & display copy.
 * Matches server-enforced rule in database migrations:
 * - Violations 1..3 block the session until unlocked by Proctor/Admin (`maxUnlockQuota = 3`).
 * - Violation 4 automatically terminates the session (`autoStopThreshold = 4`).
 */
export const MAX_UNLOCKABLE_VIOLATIONS = 3;
export const AUTO_STOP_VIOLATION_THRESHOLD = 4;

export interface ViolationCountDisplay {
  count: number;
  unlockBadge: string;
  thresholdBadge: string;
  summaryText: string;
}

export function formatViolationPolicyDisplay(rawCount: number | null | undefined): ViolationCountDisplay {
  const count = Math.max(0, Math.trunc(Number(rawCount ?? 0) || 0));
  const unlockUsed = Math.min(count, MAX_UNLOCKABLE_VIOLATIONS);
  return {
    count,
    unlockBadge: `Buka Blokir ${unlockUsed}/${MAX_UNLOCKABLE_VIOLATIONS}`,
    thresholdBadge: `${count}/${AUTO_STOP_VIOLATION_THRESHOLD}`,
    summaryText:
      count >= AUTO_STOP_VIOLATION_THRESHOLD
        ? `${count}/${AUTO_STOP_VIOLATION_THRESHOLD} (Henti Otomatis)`
        : `${count} pelanggaran · buka blokir ${unlockUsed}/${MAX_UNLOCKABLE_VIOLATIONS} (henti otomatis ke-${AUTO_STOP_VIOLATION_THRESHOLD})`,
  };
}

export function formatReceiptCodeDisplay(code: string | null | undefined): string {
  const clean = String(code ?? '').trim().toUpperCase();
  return clean.length > 0 ? clean : 'Belum tersedia';
}

export const NON_CHEATING_SIGNAL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  NETWORK_DROP: 'Gangguan jaringan / putus koneksi (bukan pelanggaran)',
  NETWORK_RECONNECT: 'Koneksi tersambung kembali (bukan pelanggaran)',
  OFFLINE_QUEUE: 'Antrean sinkronisasi luring (bukan pelanggaran)',
  LOW_BATTERY: 'Peringatan daya perangkat rendah (bukan pelanggaran)',
  DEVICE_RESUME: 'Pemulihan sesi perangkat (bukan pelanggaran)',
  STORAGE_PRESSURE: 'Tekanan penyimpanan lokal peramban (bukan pelanggaran)',
  BROWSER_CRASH: 'Pemulihan setelah peramban tertutup (bukan pelanggaran)',
});
