import { useEffect, useState } from 'react';
import { HumanReadableErrorAlert } from '@/components/patterns/HumanReadableErrorAlert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { extractAdminErrorInfo } from '@/lib/adminApi';
import { fetchCurrentExamPeriod } from '@/lib/periodScope';
import { detectScheduleConflicts, loadScheduleConflictInputs, type ScheduleConflict } from '@/lib/sl6/scheduleConflicts';

const KIND_LABEL: Record<ScheduleConflict['kind'], string> = {
  STUDENT_DOUBLE_BOOKED: 'Siswa bentrok',
  PROCTOR_DOUBLE_BOOKED: 'Pengawas bentrok',
  ROOM_DOUBLE_BOOKED: 'Ruang bentrok',
};

/** F16 — read-only conflict report for the current period (sessions, students, proctors, rooms). */
export function ScheduleConflictsDialog({ open, accessToken, onClose }: { open: boolean; accessToken: string; onClose: () => void }) {
  const [conflicts, setConflicts] = useState<ScheduleConflict[] | null>(null);
  const [counts, setCounts] = useState<{ sessions: number; participants: number } | null>(null);
  const [error, setError] = useState<{ title: string; hint: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setConflicts(null);
    setError(null);
    void (async () => {
      try {
        const period = await fetchCurrentExamPeriod(accessToken);
        const data = await loadScheduleConflictInputs(accessToken, period?.period_id ?? null);
        if (!alive) return;
        setCounts({ sessions: data.sessions.length, participants: data.participants.length });
        setConflicts(detectScheduleConflicts(data));
      } catch (err) {
        if (alive) setError(extractAdminErrorInfo(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [open, accessToken]);

  return (
    <NativeDialog open={open} onOpenChange={(o) => !o && onClose()} title="Periksa Bentrok Jadwal" description="Siswa, pengawas, dan ruang pada sesi yang jamnya bertumpuk." closedBy="any">
      <div className="space-y-3 text-sm" data-testid="schedule-conflicts">
        {!conflicts && !error ? <p className="text-[var(--fg-secondary)]">Memeriksa jadwal…</p> : null}
        {conflicts ? (
          <p className="text-xs text-[var(--fg-secondary)]" role="status">
            {counts ? `${counts.sessions} sesi dan ${counts.participants} penempatan diperiksa. ` : ''}
            {conflicts.length === 0 ? 'Tidak ada bentrok jadwal.' : `${conflicts.length} bentrok ditemukan.`} Dua kelompok (A/B) dalam satu ruang fisik tidak dihitung bentrok.
          </p>
        ) : null}
        {conflicts && conflicts.length > 0 ? (
          <ul className="max-h-80 space-y-1.5 overflow-auto rounded-lg border border-[var(--border-subtle)] p-2 text-xs">
            {conflicts.map((c, i) => (
              <li key={`${c.kind}-${c.subject}-${i}`} className="space-y-0.5">
                <Badge variant="warning">{KIND_LABEL[c.kind]}</Badge>
                <p className="text-[var(--fg-secondary)]">{c.detail}</p>
              </li>
            ))}
          </ul>
        ) : null}
        {error ? <HumanReadableErrorAlert whatHappened={error.title} whatToDoNext={error.hint} /> : null}
        <div className="flex justify-end">
          <Button onClick={onClose}>Tutup</Button>
        </div>
      </div>
    </NativeDialog>
  );
}
