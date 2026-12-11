import { Suspense, lazy, useState, type ComponentProps } from 'react';
import { MonitorCheck } from 'lucide-react';

/**
 * Lazy entry points for SL6 additions that live on eagerly loaded pages (login, student pages, settings), so the
 * shared entry chunk does not grow: each chunk downloads only when its control is actually rendered.
 */
const UnlockQrScannerLazy = lazy(() => import('@/components/unlock/UnlockQrScanner').then((m) => ({ default: m.UnlockQrScanner })));
const DeviceReadinessPanelLazy = lazy(() => import('@/components/student/DeviceReadinessPanel').then((m) => ({ default: m.DeviceReadinessPanel })));
const PeriodDuplicateCardLazy = lazy(() => import('@/components/admin/PeriodDuplicateCard').then((m) => ({ default: m.PeriodDuplicateCard })));

type ScannerProps = ComponentProps<typeof import('@/components/unlock/UnlockQrScanner').UnlockQrScanner>;
type ReadinessProps = ComponentProps<typeof import('@/components/student/DeviceReadinessPanel').DeviceReadinessPanel>;
type PeriodProps = ComponentProps<typeof import('@/components/admin/PeriodDuplicateCard').PeriodDuplicateCard>;

export function LazyUnlockQrScanner(props: ScannerProps) {
  return (
    <Suspense fallback={null}>
      <UnlockQrScannerLazy {...props} />
    </Suspense>
  );
}

export function OptionalDeviceReadiness(props: ReadinessProps) {
  const [opened, setOpened] = useState(false);
  return (
    <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-3.5 text-xs"
      onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
      <summary className="min-h-11 cursor-pointer py-3 font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]">
        <span className="inline-flex items-center gap-1.5">
          <MonitorCheck className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
          Kesiapan Perangkat (opsional)
        </span>
      </summary>
      {opened && <div className="pb-3 pt-1">
        <Suspense fallback={<p role="status" className="text-xs text-[var(--fg-secondary)]">Memeriksa perangkat…</p>}>
          <DeviceReadinessPanelLazy {...props} />
        </Suspense>
      </div>}
    </details>
  );
}

export function LazyPeriodDuplicateCard(props: PeriodProps) {
  return (
    <Suspense fallback={null}>
      <PeriodDuplicateCardLazy {...props} />
    </Suspense>
  );
}
