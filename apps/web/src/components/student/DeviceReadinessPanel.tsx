import { useEffect, useState } from 'react';
import { CheckCircle2, TriangleAlert, XCircle } from 'lucide-react';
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
} as const;

const LEVEL_TEXT = { OK: 'Siap', WARN: 'Perlu perhatian', FAIL: 'Belum siap' } as const;

const BASIC_CHECKS = {
  BROWSER: { label: 'Kompatibilitas perangkat', action: 'Buka kembali halaman ini dengan peramban versi terbaru.' },
  STORAGE: { label: 'Penyimpanan jawaban', action: 'Gunakan jendela peramban biasa dan pastikan ruang penyimpanan cukup.' },
  NETWORK: { label: 'Koneksi jaringan', action: 'Sambungkan ke jaringan ujian sekolah, lalu periksa ulang.' },
  SCREEN: { label: 'Tampilan layar', action: 'Putar perangkat atau perlebar tampilan halaman ujian.' },
  BATTERY: { label: 'Daya baterai', action: 'Sambungkan pengisi daya sebelum memulai ujian.' },
} as const;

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

  const compatibility = checks?.find((check) => check.id === 'OS_COMPATIBILITY' && check.level === 'WARN');
  const visibleChecks = checks?.filter((check): check is ReadinessCheck & {
    id: keyof typeof BASIC_CHECKS;
    level: keyof typeof LEVEL_TEXT;
  } => check.id in BASIC_CHECKS && check.level !== 'UNVERIFIABLE');
  const summary = visibleChecks ? summarizeReadiness(compatibility ? [...visibleChecks, compatibility] : visibleChecks) : null;
  return (
    <section aria-label="Hasil kesiapan perangkat" className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3" data-testid="device-readiness">
      <div role="status" className="text-xs text-[var(--fg-secondary)]">
        <p className="text-sm font-semibold text-[var(--fg-primary)]">
          {!summary ? 'Memeriksa perangkat…' : summary === 'READY'
            ? 'Perangkat siap digunakan.'
            : summary === 'NOT_READY' ? 'Perangkat belum siap.' : 'Ada yang perlu diperiksa.'}
        </p>
        {summary === 'READY' && <p>Pemeriksaan kesiapan dasar berhasil.</p>}
        {summary === 'NOT_READY' && <p>Mintalah bantuan pengawas jika kendala berlanjut.</p>}
      </div>
      {visibleChecks && <ul className="space-y-2">
        {visibleChecks.map(({ id, level: observedLevel }) => {
          const check = BASIC_CHECKS[id];
          const level = observedLevel === 'OK' && id === 'BROWSER' && compatibility ? 'WARN' : observedLevel;
          const action = id === 'BROWSER' && compatibility
            ? 'Perbarui peramban dan gunakan satu tab ujian.' : check.action;
          return (
            <li key={id} className="flex items-start gap-2 text-xs" data-level={level}>
              <span className="shrink-0">{ICON[level]}</span>
              <span className="flex-1">
                <span className="flex flex-wrap justify-between gap-x-2">
                  <strong className="text-[var(--fg-primary)]">{check.label}</strong>
                  <span className="text-[var(--fg-muted)]">{LEVEL_TEXT[level]}</span>
                </span>
                {level !== 'OK' && <span className="block text-[var(--fg-secondary)]">{action}</span>}
              </span>
            </li>
          );
        })}
      </ul>}
      <p className="text-xs text-[var(--fg-secondary)]">Hasil pemeriksaan hanya tersedia di perangkat ini. Ikuti tata tertib ujian dan arahan pengawas.</p>
      <Button type="button" size="xs" variant="outline" className="min-h-11" disabled={!checks} onClick={() => {
        setChecks(null);
        setRun((number) => number + 1);
      }}>
        Periksa Ulang
      </Button>
    </section>
  );
}
