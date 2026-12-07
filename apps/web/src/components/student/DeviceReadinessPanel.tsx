import { useEffect, useState } from 'react';
import { CheckCircle2, CircleHelp, TriangleAlert, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  browserReadinessEnv,
  evaluateDeviceReadiness,
  summarizeReadiness,
  type ReadinessCheck,
  type ReadinessEnv,
} from '@/lib/sl6/deviceReadiness';

const ICON = {
  OK: <CheckCircle2 className="h-4 w-4 text-[var(--status-success)]" aria-hidden="true" />,
  WARN: <TriangleAlert className="h-4 w-4 text-[var(--status-warning)]" aria-hidden="true" />,
  FAIL: <XCircle className="h-4 w-4 text-[var(--status-danger)]" aria-hidden="true" />,
  UNVERIFIABLE: <CircleHelp className="h-4 w-4 text-[var(--fg-muted)]" aria-hidden="true" />,
} as const;

const LEVEL_TEXT = { OK: 'Siap', WARN: 'Perhatikan', FAIL: 'Belum siap', UNVERIFIABLE: 'Tidak dapat diperiksa' } as const;

/** Advisory checklist shown before an exam; never blocks the official start (the server decides eligibility). */
export function DeviceReadinessPanel({ env }: { env?: ReadinessEnv }) {
  const [checks, setChecks] = useState<ReadinessCheck[] | null>(null);
  const [run, setRun] = useState(0);
  useEffect(() => {
    let alive = true;
    void evaluateDeviceReadiness(env ?? browserReadinessEnv()).then((c) => alive && setChecks(c));
    return () => {
      alive = false;
    };
  }, [env, run]);

  const summary = checks ? summarizeReadiness(checks) : null;
  return (
    <section aria-labelledby="sl6-device-readiness-title" className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3" data-testid="device-readiness">
      <div className="flex items-center justify-between gap-2">
        <h3 id="sl6-device-readiness-title" className="text-sm font-semibold text-[var(--fg-primary)]">
          Kesiapan Perangkat
        </h3>
        <Button type="button" size="xs" variant="outline" onClick={() => setRun((n) => n + 1)}>
          Periksa Ulang
        </Button>
      </div>
      {summary ? (
        <p className="text-xs text-[var(--fg-secondary)]" role="status">
          {summary === 'READY'
            ? 'Perangkat siap dipakai.'
            : summary === 'READY_WITH_NOTES'
              ? 'Perangkat dapat dipakai, perhatikan catatan di bawah.'
              : 'Ada pemeriksaan yang belum siap. Lapor ke Pengawas Ruang sebelum mulai.'}
        </p>
      ) : (
        <p className="text-xs text-[var(--fg-secondary)]">Memeriksa perangkat…</p>
      )}
      {checks ? (
        <ul className="space-y-1.5">
          {checks.map((c) => (
            <li key={c.id} className="flex items-start gap-2 text-xs" data-level={c.level}>
              <span className="mt-0.5 shrink-0">{ICON[c.level]}</span>
              <span>
                <strong className="text-[var(--fg-primary)]">{c.label}</strong>
                <span className="text-[var(--fg-muted)]"> · {LEVEL_TEXT[c.level]}</span>
                <span className="block text-[var(--fg-secondary)]">{c.detail}</span>
                {c.recoveryHint ? (
                  <span className="mt-0.5 block font-medium text-[var(--fg-primary)]">
                    Saran pemulihan: {c.recoveryHint}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
