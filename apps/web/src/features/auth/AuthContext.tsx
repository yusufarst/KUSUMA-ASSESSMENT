import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  InsforgeApiError,
  clearInFlightReadRequests,
  decodeJwtExpMs,
  fetchMyAuthContext,
  queryInsforgeRecords,
  refreshAccessTokenSingleFlight,
  registerAuthSessionBridge,
  releaseServerSession,
  switchMyStaffRoleViaInsforge,
} from '@/lib/insforge';
import { clearInFlightAdminReadinessRequests } from '@/lib/adminReadinessRequests';
import { clearActiveAnnouncementsCache } from '@/lib/l41Api';
import { clearAllScopedUiStates } from '@/lib/scrollPreservation';
import type { ActiveAttemptSelection, AuthLifecycleState, AuthSession } from '@/types/domain';

export const SESSION_STORAGE_KEY = 'mas-v4-auth-session-v1';
const AUTH_SYNC_THROTTLE_MS = 30_000;
const PROACTIVE_REFRESH_BUFFER_MS = 90_000;

interface AuthContextValue {
  session: AuthSession | null;
  authState: AuthLifecycleState;
  restoringSession: boolean;
  expiredNotice: string | null;
  clearExpiredNotice: () => void;
  setLiveSession: (sess: AuthSession) => void;
  setPendingSessionToken: (token: string | null) => void;
  setActiveAttemptSelection: (sel: ActiveAttemptSelection | null) => void;
  completeMandatoryPasswordChange: (
    newToken: string,
    newRefreshToken?: string | null,
    newUserId?: string | null
  ) => void;
  switchStaffRole: (targetRole: 'GURU' | 'PENGAWAS') => Promise<'GURU' | 'PENGAWAS'>;
  refreshAuthContext: () => Promise<void>;
  logout: (expiredReason?: string) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function normalizeLoadedSession(parsed: unknown): AuthSession | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const candidate = parsed as AuthSession;
  if (candidate.mode !== 'INSFORGE_LIVE' || !candidate.accessToken) return null;
  return {
    ...candidate,
    accessTokenExpiresAt:
      typeof candidate.accessTokenExpiresAt === 'number'
        ? candidate.accessTokenExpiresAt
        : decodeJwtExpMs(candidate.accessToken),
  };
}

function loadStoredLiveSession(): AuthSession | null {
  if (typeof window === 'undefined') return null;
  const storages: Array<Storage | undefined> = [window.sessionStorage, window.localStorage];
  for (let i = 0; i < storages.length; i += 1) {
    const store = storages[i];
    if (!store) continue;
    try {
      const raw = store.getItem(SESSION_STORAGE_KEY);
      if (!raw) continue;
      const parsed = normalizeLoadedSession(JSON.parse(raw));
      if (parsed) {
        if (i === 1 && window.sessionStorage) {
          try {
            window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
          } catch {
            // ignore quota issues
          }
        }
        return parsed;
      }
    } catch {
      // ignore storage errors
    }
  }
  return null;
}

function persistSession(sess: AuthSession | null): void {
  if (typeof window === 'undefined') return;
  const stores: Array<Storage | undefined> = [window.sessionStorage, window.localStorage];
  for (const store of stores) {
    if (!store) continue;
    try {
      if (sess && sess.mode === 'INSFORGE_LIVE') {
        store.setItem(SESSION_STORAGE_KEY, JSON.stringify(sess));
      } else {
        store.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }
}

function clearLocalCachesOnSignOut(): void {
  clearInFlightReadRequests();
  clearInFlightAdminReadinessRequests();
  clearActiveAnnouncementsCache();
  clearAllScopedUiStates();
  void import('../../lib/examMedia')
    .then((mod) => mod.clearAllMediaCache())
    .catch(() => undefined);
  void import('../../lib/examStorage')
    .then((mod) => {
      const fn = (mod as { clearAllCachedQuestionSnapshots?: () => Promise<void> })
        .clearAllCachedQuestionSnapshots;
      return typeof fn === 'function' ? fn() : undefined;
    })
    .catch(() => undefined);
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [initialSession] = useState<AuthSession | null>(() => loadStoredLiveSession());
  const [session, setSession] = useState<AuthSession | null>(initialSession);
  const [authState, setAuthStateState] = useState<AuthLifecycleState>(() =>
    initialSession ? 'AUTHENTICATED' : 'SIGNED_OUT'
  );
  const [restoringSession, setRestoringSession] = useState<boolean>(() => Boolean(initialSession));
  const [expiredNotice, setExpiredNotice] = useState<string | null>(null);
  const lastSyncRef = useRef<number>(0);
  const sessionRef = useRef<AuthSession | null>(initialSession);
  const authStateRef = useRef<AuthLifecycleState>(initialSession ? 'AUTHENTICATED' : 'SIGNED_OUT');

  const setAuthState = useCallback(
    (next: AuthLifecycleState | ((prev: AuthLifecycleState) => AuthLifecycleState)) => {
      setAuthStateState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        authStateRef.current = resolved;
        return resolved;
      });
    },
    []
  );

  const commitSession = useCallback((next: AuthSession | null) => {
    sessionRef.current = next;
    persistSession(next);
    setSession(next);
  }, []);

  const invalidateSessionWithNotice = useCallback(
    (reason: string, shouldClearCaches = true) => {
      commitSession(null);
      setAuthState('REAUTH_REQUIRED');
      setExpiredNotice(reason);
      if (shouldClearCaches) {
        clearLocalCachesOnSignOut();
      }
    },
    [commitSession, setAuthState]
  );

  useEffect(() => {
    return registerAuthSessionBridge({
      getSessionSnapshot: () => ({
        accessToken: sessionRef.current?.accessToken ?? null,
        refreshToken: sessionRef.current?.refreshToken ?? null,
        deviceId: sessionRef.current?.refreshDeviceId ?? null,
        role: sessionRef.current?.role ?? null,
      }),
      synchronizeStoredCredential: () => {
        const cur = sessionRef.current;
        if (!cur) return;
        try {
          const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
          const shared = raw && normalizeLoadedSession(JSON.parse(raw));
          if (shared && (shared.accessToken !== cur.accessToken || shared.refreshToken !== cur.refreshToken)) {
            sessionRef.current = shared;
            window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(shared));
            if (shared.userId !== cur.userId || shared.role !== cur.role) clearLocalCachesOnSignOut();
            setSession(shared);
          }
        } catch { /* Storage may be unavailable in private browsing. */ }
      },
      onRefreshed: ({ accessToken, refreshToken, accessTokenExpiresAt }) => {
        const cur = sessionRef.current;
        if (!cur || cur.mode !== 'INSFORGE_LIVE') return;
        const updated: AuthSession = {
          ...cur,
          accessToken,
          refreshToken: refreshToken !== undefined ? refreshToken : cur.refreshToken,
          accessTokenExpiresAt:
            accessTokenExpiresAt !== undefined ? accessTokenExpiresAt : decodeJwtExpMs(accessToken),
        };
        commitSession(updated);
        setAuthState('AUTHENTICATED');
        setExpiredNotice(null);
      },
      onRefreshInvalidated: (reason) => {
        invalidateSessionWithNotice(reason, true);
      },
      onTransientFailure: () => {
        setAuthState('TEMPORARILY_DISCONNECTED');
      },
    });
  }, [commitSession, invalidateSessionWithNotice, setAuthState]);

  const syncLiveAuthContext = useCallback(
    async (accessToken: string, isInitialMount = false) => {
      const expected = sessionRef.current;
      const currentScope = () => !!expected && sessionRef.current?.userId === expected.userId && sessionRef.current?.role === expected.role && sessionRef.current?.accessToken === expected.accessToken;
      lastSyncRef.current = Date.now();
      try {
        const ctx = await fetchMyAuthContext(accessToken);
        if (!currentScope() || (ctx.user_id && ctx.user_id !== expected?.userId)) return;
        if (ctx && typeof ctx.has_role === 'boolean' && (!ctx.has_role || ctx.credential_state === 'LOCKED')) {
          invalidateSessionWithNotice(
            'Hak akses akun Anda tidak lagi aktif atau akun sedang dinonaktifkan/dikunci oleh Administrator.',
            true
          );
          return;
        }

        const latest = sessionRef.current;
        if (!latest || latest.mode !== 'INSFORGE_LIVE') return;
        const serverRole =
          ctx.role === 'SISWA' && latest.role === 'STUDENT_PORTAL'
            ? 'STUDENT_PORTAL'
            : ctx.role || latest.role;
        const next: AuthSession = {
          ...latest,
          userId: ctx.user_id || latest.userId,
          role: serverRole,
          mustChangePassword:
            typeof ctx.must_change_password === 'boolean'
              ? ctx.must_change_password
              : latest.mustChangePassword,
          credentialState: ctx.credential_state || latest.credentialState,
          displayName: ctx.display_name || latest.displayName,
          linkedEntityId: ctx.linked_entity_id || latest.linkedEntityId,
          isTeacher: ctx.is_teacher !== undefined ? Boolean(ctx.is_teacher) : latest.isTeacher,
          isProctor: ctx.is_proctor !== undefined ? Boolean(ctx.is_proctor) : latest.isProctor,
          assignedMapel: Array.isArray(ctx.assigned_mapel) ? ctx.assigned_mapel : latest.assignedMapel,
        };
        commitSession(next);
        setAuthState('AUTHENTICATED');
      } catch (err) {
        if (!currentScope()) return;
        if (err instanceof InsforgeApiError) {
          if (err.status === 403) {
            setAuthState('AUTHENTICATED');
            return;
          }
          if (
            err.status === 0 ||
            err.status === 429 ||
            err.status >= 500 ||
            !err.isAuthExpired
          ) {
            setAuthState('TEMPORARILY_DISCONNECTED');
            return;
          }
          if (err.status === 401 && err.isAuthExpired) {
            invalidateSessionWithNotice(err.userMessage, !isInitialMount);
          }
        }
      }
    },
    [commitSession, invalidateSessionWithNotice, setAuthState]
  );

  useEffect(() => {
    if (!initialSession || !initialSession.accessToken) {
      setRestoringSession(false);
      return;
    }

    let active = true;
    const expMs = initialSession.accessTokenExpiresAt ?? decodeJwtExpMs(initialSession.accessToken);
    const shouldRefreshFirst =
      Boolean(initialSession.refreshToken) &&
      typeof expMs === 'number' &&
      Date.now() >= expMs - PROACTIVE_REFRESH_BUFFER_MS;

    const bootstrap = async () => {
      let tokenToVerify = initialSession.accessToken!;
      if (shouldRefreshFirst) {
        setAuthState('REFRESHING');
        const refreshed = await refreshAccessTokenSingleFlight();
        if (refreshed) {
          tokenToVerify = refreshed;
        }
      }
      if (sessionRef.current?.accessToken) {
        await syncLiveAuthContext(sessionRef.current.accessToken || tokenToVerify, true);
      }
    };

    void bootstrap().finally(() => {
      if (active) setRestoringSession(false);
    });

    return () => {
      active = false;
    };
  }, [initialSession, setAuthState, syncLiveAuthContext]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleExpired = (ev: Event) => {
      const custom = ev as CustomEvent<{ message?: string }>;
      invalidateSessionWithNotice(
        custom.detail?.message || 'Sesi masuk Anda telah berakhir. Silakan masuk kembali.',
        true
      );
    };
    window.addEventListener('mas:auth-expired', handleExpired);
    return () => window.removeEventListener('mas:auth-expired', handleExpired);
  }, [invalidateSessionWithNotice]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleStorageSync = (ev: StorageEvent) => {
      if (ev.key !== SESSION_STORAGE_KEY) return;
      if (!ev.newValue) {
        sessionRef.current = null;
        try {
          window.sessionStorage?.removeItem(SESSION_STORAGE_KEY);
        } catch {
          // ignore
        }
        setSession(null);
        setAuthState('SIGNED_OUT');
        clearLocalCachesOnSignOut();
        return;
      }
      try {
        const parsed = normalizeLoadedSession(JSON.parse(ev.newValue));
        if (parsed) {
          if (sessionRef.current?.userId !== parsed.userId || sessionRef.current?.role !== parsed.role) clearLocalCachesOnSignOut();
          sessionRef.current = parsed;
          try {
            window.sessionStorage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
          } catch {
            // ignore
          }
          setSession(parsed);
          setAuthState('AUTHENTICATED');
          setExpiredNotice(null);
        }
      } catch {
        // ignore invalid external payload
      }
    };
    window.addEventListener('storage', handleStorageSync);
    return () => window.removeEventListener('storage', handleStorageSync);
  }, [setAuthState]);

  useEffect(() => {
    if (!session || session.mode !== 'INSFORGE_LIVE' || !session.refreshToken) return;
    const expMs = session.accessTokenExpiresAt ?? decodeJwtExpMs(session.accessToken);
    if (!expMs) return;

    const msUntilRefresh = Math.max(5_000, expMs - Date.now() - PROACTIVE_REFRESH_BUFFER_MS);
    const boundedDelay = Math.min(msUntilRefresh, 12 * 3_600_000);
    const scheduledToken = session.accessToken;
    const timer = window.setTimeout(() => {
      if (sessionRef.current?.accessToken !== scheduledToken) return;
      setAuthState('REFRESHING');
      void refreshAccessTokenSingleFlight().then((fresh) => {
        if (fresh) {
          setAuthState('AUTHENTICATED');
        }
      });
    }, boundedDelay);

    return () => window.clearTimeout(timer);
  }, [session, setAuthState]);

  useEffect(() => {
    const token = session?.accessToken;
    if (!session || session.mode !== 'INSFORGE_LIVE' || !token) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const triggerSync = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastSyncRef.current < AUTH_SYNC_THROTTLE_MS) return;
      const latestToken = sessionRef.current?.accessToken || token;
      void syncLiveAuthContext(latestToken, false);
    };

    const handleOnline = () => {
      const latestToken = sessionRef.current?.accessToken;
      if (!latestToken) return;
      if (
        authStateRef.current === 'TEMPORARILY_DISCONNECTED' ||
        Date.now() - lastSyncRef.current >= AUTH_SYNC_THROTTLE_MS
      ) {
        void syncLiveAuthContext(latestToken, false);
      }
    };

    window.addEventListener('focus', triggerSync);
    document.addEventListener('visibilitychange', triggerSync);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('focus', triggerSync);
      document.removeEventListener('visibilitychange', triggerSync);
      window.removeEventListener('online', handleOnline);
    };
  }, [session, syncLiveAuthContext]);

  const studentScope =
    session?.mode === 'INSFORGE_LIVE' && session.accessToken && !session.mustChangePassword &&
    (session.role === 'SISWA' || session.role === 'STUDENT_PORTAL')
      ? JSON.stringify([session.userId, session.role, session.linkedEntityId])
      : '';

  useEffect(() => {
    if (!studentScope) return;
    let active = true;
    let loading = false;
    const loadIdentity = async () => {
      const current = sessionRef.current;
      if (loading || !current?.accessToken || current.studentNis !== undefined || !current.linkedEntityId) return;
      loading = true;
      const params = new URLSearchParams({
        select: 'id_siswa,nis,nama,kelas',
        id_siswa: `eq.${current.linkedEntityId}`,
        limit: '1',
      });
      try {
        const rows = await queryInsforgeRecords<{ id_siswa: string; nis: string | null; nama: string; kelas: string }>(
          `students?${params.toString()}`,
          current.accessToken
        );
        const profile = rows.find((row) => row.id_siswa === current.linkedEntityId);
        const latest = sessionRef.current;
        if (!active || !latest || latest.mustChangePassword || latest.mode !== 'INSFORGE_LIVE' ||
            latest.userId !== current.userId || latest.role !== current.role ||
            latest.linkedEntityId !== current.linkedEntityId || !profile) return;
        commitSession({
          ...latest,
          studentNis: typeof profile.nis === 'string' ? profile.nis.trim() || null : null,
          displayName: profile.nama?.trim() || latest.displayName,
          kelas: profile.kelas?.trim() || latest.kelas,
        });
      } catch {
        // Keep the session usable on a weak connection. An unknown NIS is never replaced by an internal ID.
      } finally {
        loading = false;
      }
    };
    void loadIdentity();
    window.addEventListener('online', loadIdentity);
    return () => {
      active = false;
      window.removeEventListener('online', loadIdentity);
    };
  }, [commitSession, studentScope]);

  const refreshAuthContext = useCallback(async () => {
    const token = sessionRef.current?.accessToken;
    if (!sessionRef.current || sessionRef.current.mode !== 'INSFORGE_LIVE' || !token) return;
    await syncLiveAuthContext(token, false);
  }, [syncLiveAuthContext]);

  const clearExpiredNotice = useCallback(() => {
    setExpiredNotice(null);
    setAuthState((prev) => (prev === 'REAUTH_REQUIRED' ? 'SIGNED_OUT' : prev));
  }, [setAuthState]);

  const setLiveSession = useCallback(
    (sess: AuthSession) => {
      const prev = sessionRef.current;
      const normalized: AuthSession = {
        ...sess,
        accessTokenExpiresAt:
          typeof sess.accessTokenExpiresAt === 'number'
            ? sess.accessTokenExpiresAt
            : decodeJwtExpMs(sess.accessToken),
      };
      if (
        prev &&
        (prev.userId !== normalized.userId || prev.linkedEntityId !== normalized.linkedEntityId)
      ) {
        clearLocalCachesOnSignOut();
      }
      lastSyncRef.current = Date.now();
      setExpiredNotice(null);
      setAuthState('AUTHENTICATED');
      commitSession(normalized);
    },
    [commitSession, setAuthState]
  );

  const setPendingSessionToken = useCallback(
    (token: string | null) => {
      const cur = sessionRef.current;
      if (!cur) return;
      commitSession({ ...cur, pendingSessionToken: token });
    },
    [commitSession]
  );

  const setActiveAttemptSelection = useCallback(
    (sel: ActiveAttemptSelection | null) => {
      const cur = sessionRef.current;
      if (!cur) return;
      commitSession({ ...cur, activeAttemptSelection: sel });
    },
    [commitSession]
  );

  const completeMandatoryPasswordChange = useCallback(
    (newToken: string, newRefreshToken?: string | null, newUserId?: string | null) => {
      const cur = sessionRef.current;
      if (!cur) return;
      const effectiveToken = cur.mode === 'INSFORGE_LIVE' ? newToken : cur.accessToken;
      commitSession({
        ...cur,
        userId: cur.mode === 'INSFORGE_LIVE' && newUserId ? newUserId : cur.userId,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: effectiveToken,
        refreshToken:
          cur.mode === 'INSFORGE_LIVE' && newRefreshToken !== undefined
            ? newRefreshToken
            : cur.refreshToken,
        accessTokenExpiresAt: decodeJwtExpMs(effectiveToken),
      });
      setAuthState('AUTHENTICATED');
    },
    [commitSession, setAuthState]
  );

  const switchStaffRole = useCallback(async (targetRole: 'GURU' | 'PENGAWAS'): Promise<'GURU' | 'PENGAWAS'> => {
    const cur = sessionRef.current;
    if (!cur || cur.mode !== 'INSFORGE_LIVE' || !cur.accessToken) {
      throw new Error('Sesi aktif diperlukan untuk berpindah peran.');
    }
    const res = await switchMyStaffRoleViaInsforge(cur.accessToken, targetRole);
    const latest = sessionRef.current;
    if (!latest || latest.userId !== cur.userId || latest.role !== cur.role || latest.accessToken !== cur.accessToken) throw new Error('Sesi telah berubah. Buka kembali halaman akun.');
    clearLocalCachesOnSignOut();
    const nextToken = res.accessToken || latest.accessToken;
    commitSession({
      ...latest,
      role: res.role,
      accessToken: nextToken,
      accessTokenExpiresAt: res.accessToken ? decodeJwtExpMs(res.accessToken) : latest.accessTokenExpiresAt,
      isTeacher: res.is_teacher !== undefined ? res.is_teacher : latest.isTeacher,
      isProctor: res.is_proctor !== undefined ? res.is_proctor : latest.isProctor,
      assignedMapel: Array.isArray(res.assigned_mapel) ? res.assigned_mapel : latest.assignedMapel,
    });
    return res.role;
  }, [commitSession]);

  const logout = useCallback(
    (expiredReason?: string) => {
      const leaving = sessionRef.current;
      // F44: an explicit sign-out releases the server-side single-active-session lease held by THIS browser (proof: its own
      // tokens). Skipped when the session already ended/expired (nothing left to release).
      if (!expiredReason && leaving && leaving.mode === 'INSFORGE_LIVE' && (leaving.accessToken || leaving.refreshToken)) {
        void releaseServerSession({ accessToken: leaving.accessToken ?? null, refreshToken: leaving.refreshToken ?? null });
      }
      commitSession(null);
      clearLocalCachesOnSignOut();
      if (expiredReason) {
        setAuthState('REAUTH_REQUIRED');
        setExpiredNotice(expiredReason);
      } else {
        setAuthState('SIGNED_OUT');
        setExpiredNotice(null);
      }
    },
    [commitSession, setAuthState]
  );

  return (
    <AuthContext.Provider
      value={{
        session,
        authState,
        restoringSession,
        expiredNotice,
        clearExpiredNotice,
        setLiveSession,
        setPendingSessionToken,
        setActiveAttemptSelection,
        completeMandatoryPasswordChange,
        switchStaffRole,
        refreshAuthContext,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

/** Non-throwing variant for components that may render outside the provider (e.g. isolated dialogs). */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
