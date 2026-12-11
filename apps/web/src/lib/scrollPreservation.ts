/**
 * Context-scoped non-sensitive UI & scroll restoration across browser reloads.
 *
 * Security invariants:
 * - Keyed strictly by (userId, role, routeKey, periodId, sessionId, roomId).
 * - Persists ONLY non-sensitive UI preferences (scrollY, viewMode, seatCols, animationsEnabled, pageIndex).
 * - NEVER stores credentials, tokens, answers, answer keys, or student personal data.
 * - Cleared immediately on logout, account switch, role switch, authorization revocation, or invalid scope.
 */

const STORAGE_PREFIX = 'mas-v4-ui-ctx:';
const MAX_STATE_AGE_MS = 30 * 60_000;

export interface ScopedUiContextKey {
  readonly userId: string | null | undefined;
  readonly role: string | null | undefined;
  readonly routeKey: string;
  readonly periodId?: string | null;
  readonly sessionId?: string | null;
  readonly roomId?: string | null;
}

export interface PersistedScopedUiState {
  readonly scrollY?: number;
  readonly viewMode?: 'list' | 'seat';
  readonly seatCols?: number;
  readonly animationsEnabled?: boolean;
  readonly pageIndex?: number;
  readonly savedAtMs?: number;
}

function cleanSeg(val: string | null | undefined, fallback = 'NONE'): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) return fallback;
  return s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
}

export function buildScopedUiStorageKey(ctx: ScopedUiContextKey): string | null {
  if (!ctx.userId || !ctx.role) return null;
  return [
    STORAGE_PREFIX + cleanSeg(ctx.userId),
    cleanSeg(ctx.role),
    cleanSeg(ctx.routeKey),
    cleanSeg(ctx.periodId, 'ALL'),
    cleanSeg(ctx.sessionId, 'ALL'),
    cleanSeg(ctx.roomId, 'ALL'),
  ].join(':');
}

export function readScopedUiState(ctx: ScopedUiContextKey): PersistedScopedUiState | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  const key = buildScopedUiStorageKey(ctx);
  if (!key) return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const savedAt = typeof rec.savedAtMs === 'number' ? rec.savedAtMs : 0;
    if (savedAt <= 0 || Date.now() - savedAt > MAX_STATE_AGE_MS) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    const out: PersistedScopedUiState = {
      ...(typeof rec.scrollY === 'number' && Number.isFinite(rec.scrollY) && rec.scrollY >= 0
        ? { scrollY: Math.min(200_000, Math.round(rec.scrollY)) }
        : {}),
      ...(rec.viewMode === 'list' || rec.viewMode === 'seat' ? { viewMode: rec.viewMode } : {}),
      ...(typeof rec.seatCols === 'number' && rec.seatCols >= 4 && rec.seatCols <= 8
        ? { seatCols: Math.round(rec.seatCols) }
        : {}),
      ...(typeof rec.animationsEnabled === 'boolean' ? { animationsEnabled: rec.animationsEnabled } : {}),
      ...(typeof rec.pageIndex === 'number' && Number.isInteger(rec.pageIndex) && rec.pageIndex >= 0
        ? { pageIndex: rec.pageIndex }
        : {}),
      savedAtMs: savedAt,
    };
    return out;
  } catch {
    return null;
  }
}

export function writeScopedUiState(ctx: ScopedUiContextKey, patch: Partial<PersistedScopedUiState>): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  const key = buildScopedUiStorageKey(ctx);
  if (!key) return;
  try {
    const prev = readScopedUiState(ctx) ?? {};
    const next: PersistedScopedUiState = {
      ...prev,
      ...(typeof patch.scrollY === 'number' && Number.isFinite(patch.scrollY) && patch.scrollY >= 0
        ? { scrollY: Math.min(200_000, Math.round(patch.scrollY)) }
        : {}),
      ...(patch.viewMode === 'list' || patch.viewMode === 'seat' ? { viewMode: patch.viewMode } : {}),
      ...(typeof patch.seatCols === 'number' && patch.seatCols >= 4 && patch.seatCols <= 8
        ? { seatCols: Math.round(patch.seatCols) }
        : {}),
      ...(typeof patch.animationsEnabled === 'boolean' ? { animationsEnabled: patch.animationsEnabled } : {}),
      ...(typeof patch.pageIndex === 'number' && Number.isInteger(patch.pageIndex) && patch.pageIndex >= 0
        ? { pageIndex: patch.pageIndex }
        : {}),
      savedAtMs: Date.now(),
    };
    window.sessionStorage.setItem(key, JSON.stringify(next));
  } catch {
    // Ignore quota/storage errors safely
  }
}

export function clearScopedUiState(ctx: ScopedUiContextKey): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  const key = buildScopedUiStorageKey(ctx);
  if (!key) return;
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/** Clears all persisted UI scroll/view contexts (used on logout, role switch, or 401/403 revocation). */
export function clearAllScopedUiStates(): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && (k.startsWith(STORAGE_PREFIX) || k.startsWith('mas-v4-filters:'))) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.sessionStorage.removeItem(k);
    }
  } catch {
    // ignore
  }
}
