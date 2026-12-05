/**
 * SL6 F15 — events recorded by the system for one room/session page of the Berita Acara. `violation_logs` also holds
 * non-violation records (supervised unlocks, exhausted unlock attempts); they are reported separately so the official
 * violation count is not inflated. Purely derived from already-loaded rows; no extra requests.
 */
export interface RoomEventSummary {
  violations: number;
  unlocks: number;
  reentries: number;
  exhaustedAttempts: number;
}

export function summarizeRoomEvents(logs: ReadonlyArray<{ jenis?: string | null }>): RoomEventSummary {
  const out: RoomEventSummary = { violations: 0, unlocks: 0, reentries: 0, exhaustedAttempts: 0 };
  for (const l of logs) {
    const j = String(l.jenis ?? '').toUpperCase();
    if (j === 'REDEEM_TOKEN_VIOLATION') out.unlocks += 1;
    else if (j === 'REDEEM_TOKEN_REENTRY') out.reentries += 1;
    else if (j === 'PROCTOR_TOKEN_ATTEMPTS_EXHAUSTED') out.exhaustedAttempts += 1;
    else out.violations += 1;
  }
  return out;
}

export function describeRoomEvents(s: RoomEventSummary): string {
  const parts: string[] = [];
  if (s.unlocks > 0) parts.push(`${s.unlocks} buka blokir oleh Pengawas`);
  if (s.reentries > 0) parts.push(`${s.reentries} masuk lagi (ganti perangkat/browser)`);
  if (s.exhaustedAttempts > 0) parts.push(`${s.exhaustedAttempts} kode buka kunci salah 5 kali`);
  return parts.length > 0 ? parts.join('; ') : 'tidak ada';
}
