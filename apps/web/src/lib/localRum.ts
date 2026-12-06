import { useEffect, useRef } from 'react';
import { CSRF_HEADER_NAME, getPageCsrfToken } from '@/lib/csrfTransport';
import { INSFORGE_PUBLIC_CONFIG } from '@/lib/insforge';

export type RumDeviceClass = 'MOBILE' | 'TABLET' | 'DESKTOP';
export type RumRoleLabel = 'ANON' | 'ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA';

export interface LocalRumSample {
  readonly route: string;
  readonly role: RumRoleLabel;
  readonly deviceClass: RumDeviceClass;
  readonly lcpMs?: number;
  readonly cls?: number;
  readonly inpMs?: number;
  readonly ttfbMs?: number;
  readonly apiP95Ms?: number;
}

const RUM_ENDPOINT = '/api/ops/rum';
const FLUSH_DEBOUNCE_MS = 3_500;

/**
 * Collapses UUIDs, numeric IDs, and query parameters so RUM beacons remain
 * strictly PII-free and bounded inside the server schema.
 */
export function normalizeRumRoute(rawPathname: string): string {
  const pathOnly = (rawPathname || '/').split('?')[0]?.split('#')[0] ?? '/';
  const collapsed = pathOnly
    .toLowerCase()
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/g, '/id')
    .replace(/\/[0-9]+(?=\/|$)/g, '/n')
    .replace(/[^a-z0-9/_-]/g, '_');
  const trimmed = (collapsed.startsWith('/') ? collapsed : `/${collapsed}`).slice(0, 64);
  return trimmed.length > 0 ? trimmed : '/';
}

export function detectRumDeviceClass(): RumDeviceClass {
  if (typeof window === 'undefined') return 'DESKTOP';
  const width = window.innerWidth || 1280;
  if (width < 640) return 'MOBILE';
  if (width < 1024) return 'TABLET';
  return 'DESKTOP';
}

export async function flushLocalRumSamples(
  accessToken: string,
  samples: readonly LocalRumSample[]
): Promise<boolean> {
  if (!accessToken || samples.length === 0) return false;
  try {
    const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}${RUM_ENDPOINT}`, {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
        [CSRF_HEADER_NAME]: getPageCsrfToken(),
      },
      body: JSON.stringify({ samples: samples.slice(0, 20) }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface UseLocalRumObserverArgs {
  readonly pathname: string;
  readonly accessToken: string | null | undefined;
  readonly role?: RumRoleLabel | null;
}

/**
 * Passively collects Web Vitals (`LCP`, `CLS`, `INP`, `TTFB`) via native
 * PerformanceObserver and periodically sends compact aggregated beacons when
 * an authenticated session is active. Never throws or blocks exam UI.
 */
export function useLocalRumObserver(args: UseLocalRumObserverArgs): void {
  const { pathname, accessToken, role } = args;
  const route = normalizeRumRoute(pathname);
  const metricsRef = useRef<{
    lcpMs?: number;
    cls: number;
    inpMs?: number;
    ttfbMs?: number;
    dirty: boolean;
  }>({
    cls: 0,
    dirty: false,
  });
  const latestAuthRef = useRef<{
    accessToken: string | null | undefined;
    role: RumRoleLabel;
    route: string;
  }>({
    accessToken,
    role: role ?? 'ANON',
    route,
  });

  latestAuthRef.current = {
    accessToken,
    role: role ?? 'ANON',
    route,
  };

  useEffect(() => {
    metricsRef.current = { cls: 0, dirty: false };
    if (typeof window === 'undefined' || typeof performance === 'undefined') return;

    try {
      const navEntries = performance.getEntriesByType?.('navigation') as PerformanceNavigationTiming[] | undefined;
      const nav = navEntries?.[0];
      if (nav && Number.isFinite(nav.responseStart) && Number.isFinite(nav.requestStart)) {
        const ttfb = Math.max(0, Math.round(nav.responseStart - nav.requestStart));
        metricsRef.current.ttfbMs = Math.min(60_000, ttfb);
        metricsRef.current.dirty = true;
      }
    } catch {
      // ignore unsupported navigation timing
    }

    const observers: PerformanceObserver[] = [];
    if (typeof PerformanceObserver !== 'undefined') {
      const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
        ? PerformanceObserver.supportedEntryTypes
        : [];

      const attachObserver = (
        entryType: string,
        handler: (entries: PerformanceEntryList) => void,
        observeInit?: PerformanceObserverInit
      ) => {
        if (supported.length > 0 && !supported.includes(entryType)) return;
        try {
          const obs = new PerformanceObserver((list) => handler(list.getEntries()));
          obs.observe(observeInit ?? { type: entryType, buffered: true });
          observers.push(obs);
        } catch {
          // ignore browser-specific unsupported entry types
        }
      };

      attachObserver('largest-contentful-paint', (entries) => {
        const last = entries[entries.length - 1];
        if (last && Number.isFinite(last.startTime)) {
          metricsRef.current.lcpMs = Math.min(120_000, Math.max(0, Math.round(last.startTime)));
          metricsRef.current.dirty = true;
        }
      });

      attachObserver('layout-shift', (entries) => {
        for (const entry of entries as Array<PerformanceEntry & { value?: number; hadRecentInput?: boolean }>) {
          if (!entry.hadRecentInput && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
            metricsRef.current.cls = Number(Math.min(10, metricsRef.current.cls + entry.value).toFixed(4));
            metricsRef.current.dirty = true;
          }
        }
      });

      attachObserver(
        'event',
        (entries) => {
          for (const entry of entries as Array<PerformanceEntry & { duration?: number }>) {
            if (typeof entry.duration === 'number' && Number.isFinite(entry.duration)) {
              const dur = Math.min(60_000, Math.max(0, Math.round(entry.duration)));
              if (metricsRef.current.inpMs === undefined || dur > metricsRef.current.inpMs) {
                metricsRef.current.inpMs = dur;
                metricsRef.current.dirty = true;
              }
            }
          }
        },
        { type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit
      );
    }

    const sendCurrentSample = () => {
      const auth = latestAuthRef.current;
      const m = metricsRef.current;
      if (!auth.accessToken || !m.dirty) return;
      if (
        m.lcpMs === undefined &&
        m.ttfbMs === undefined &&
        m.inpMs === undefined &&
        m.cls === 0
      ) {
        return;
      }
      m.dirty = false;
      void flushLocalRumSamples(auth.accessToken, [
        {
          route: auth.route,
          role: auth.role,
          deviceClass: detectRumDeviceClass(),
          ...(m.lcpMs !== undefined ? { lcpMs: m.lcpMs } : {}),
          cls: m.cls,
          ...(m.inpMs !== undefined ? { inpMs: m.inpMs } : {}),
          ...(m.ttfbMs !== undefined ? { ttfbMs: m.ttfbMs } : {}),
        },
      ]);
    };

    const timer = window.setTimeout(sendCurrentSample, FLUSH_DEBOUNCE_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        sendCurrentSample();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      sendCurrentSample();
      for (const obs of observers) {
        try {
          obs.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }, [route, accessToken]);
}
