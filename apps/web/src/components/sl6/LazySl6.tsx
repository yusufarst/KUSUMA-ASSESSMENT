import { Suspense, lazy, type ComponentProps } from 'react';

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

export function LazyDeviceReadinessPanel(props: ReadinessProps) {
  return (
    <Suspense fallback={<p className="text-xs text-[var(--fg-secondary)]">Memeriksa perangkat…</p>}>
      <DeviceReadinessPanelLazy {...props} />
    </Suspense>
  );
}

export function LazyPeriodDuplicateCard(props: PeriodProps) {
  return (
    <Suspense fallback={null}>
      <PeriodDuplicateCardLazy {...props} />
    </Suspense>
  );
}
