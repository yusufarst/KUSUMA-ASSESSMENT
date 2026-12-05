import { useCallback, useEffect, useState } from 'react';
import { useOptionalAuth } from '@/features/auth/AuthContext';

export interface SessionFilterScopeOptions {
  routeKey: string;
  periodId?: string | null;
}

function buildFilterStorageKey(
  userId: string | undefined,
  role: string | undefined,
  periodId: string | null | undefined,
  routeKey: string
): string {
  return `mas-v4-filters:${userId || 'anon'}:${role || 'GUEST'}:${periodId || 'ALL'}:${routeKey}`;
}

/**
 * FD-UNI-02: Session-scoped filter persistence (`sessionStorage`) keyed by `userId + role + periodId + routeKey`.
 * Validates against caller schema defaults and never stores credential/token secrets.
 */
export function useSessionFilterState<T extends Record<string, string>>(
  routeKey: string,
  defaults: T,
  validators?: Partial<Record<keyof T, (val: unknown) => boolean>>,
  periodId?: string | null
): [T, (patch: Partial<T>) => void, () => void] {
  const auth = useOptionalAuth();
  const session = auth?.session ?? null;
  const storageKey = buildFilterStorageKey(session?.userId, session?.role, periodId, routeKey);

  const readValidated = useCallback((): T => {
    if (typeof window === 'undefined') return { ...defaults };
    try {
      const raw = window.sessionStorage?.getItem(storageKey);
      if (!raw) return { ...defaults };
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ...defaults };
      }
      const next: Record<string, string> = { ...defaults };
      for (const k of Object.keys(defaults)) {
        const candidate = (parsed as Record<string, unknown>)[k];
        if (typeof candidate !== 'string') continue;
        if (candidate.length > 200) continue;
        const validator = validators?.[k as keyof T];
        if (validator && !validator(candidate)) continue;
        next[k] = candidate;
      }
      return next as T;
    } catch {
      return { ...defaults };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  const [state, setState] = useState<T>(() => readValidated());

  useEffect(() => {
    setState(readValidated());
  }, [readValidated]);

  const updateFilters = useCallback(
    (patch: Partial<T>) => {
      setState((prev) => {
        const merged: Record<string, string> = { ...prev };
        for (const [k, v] of Object.entries(patch)) {
          if (typeof v === 'string' && Object.prototype.hasOwnProperty.call(defaults, k)) {
            merged[k] = v.slice(0, 200);
          }
        }
        if (typeof window !== 'undefined') {
          try {
            window.sessionStorage?.setItem(storageKey, JSON.stringify(merged));
          } catch {
            // ignore storage errors
          }
        }
        return merged as T;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey]
  );

  const resetFilters = useCallback(() => {
    const clean = { ...defaults };
    setState(clean);
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage?.removeItem(storageKey);
      } catch {
        // ignore storage errors
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  return [state, updateFilters, resetFilters];
}
