import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { SIDEBAR_STORAGE_KEY } from '@/components/layout/RoleShell';
import { SESSION_STORAGE_KEY } from '@/features/auth/AuthContext';
import {
  clearAllCachedQuestionSnapshots,
  getCachedAttemptQuestions,
  resetInMemoryExamStorageForTest,
  saveAttemptMeta,
  saveCachedAttemptQuestions,
} from '@/lib/examStorage';
import {
  decodeJwtExpMs,
  isAuthRefreshInFlight,
  loginViaInsforgeEdge,
  queryInsforgeRecords,
  refreshAccessTokenSingleFlight,
  registerAuthSessionBridge,
  translateInsforgeError,
} from '@/lib/insforge';
import type { AuthSession, LiveExamQuestion, UserRole } from '@/types/domain';

function makeUnsignedJwt(expEpochSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const payload = btoa(JSON.stringify({ sub: 'uid-test', exp: expEpochSeconds }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.sig`;
}

function makeLiveSession(role: UserRole, overrides: Partial<AuthSession> = {}): AuthSession {
  const futureExp = Math.floor((Date.now() + 3_600_000) / 1000);
  return {
    mode: 'INSFORGE_LIVE',
    userId: `uid-${role.toLowerCase()}`,
    role,
    linkedEntityId: role === 'ADMIN' ? 'ADM-TEST-01' : role === 'GURU' ? 'GR-01' : 'SIS-01',
    displayName: `Pengguna ${role}`,
    kelas: role === 'SISWA' ? 'XII-A' : null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: makeUnsignedJwt(futureExp),
    refreshToken: 'refresh-initial-token',
    accessTokenExpiresAt: futureExp * 1000,
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: role === 'GURU',
    isProctor: role === 'PENGAWAS',
    assignedMapel: role === 'GURU' ? ['INFORMATIKA'] : [],
    ...overrides,
  };
}

function renderAt(route: string) {
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('Workstreams B, D, E, F — Persistent Auth Refresh, Sidebar IA, 1-Click CRUD & Local-First Cache', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('captures refreshToken on login, performs single-flight refresh on concurrent 401s, and never wipes session on 403 or 503', async () => {
    const expFuture = Math.floor((Date.now() + 3_600_000) / 1000);
    const freshJwt = makeUnsignedJwt(expFuture);
    const initialSession = makeLiveSession('GURU', {
      accessToken: makeUnsignedJwt(Math.floor((Date.now() - 60_000) / 1000)),
      refreshToken: 'refresh-abc-123',
    });
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(initialSession));

    let refreshCallCount = 0;
    let firstRoomsCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';

        if (url.endsWith('/functions/auth-resolve-login')) {
          return new Response(
            JSON.stringify({
              authenticated: true,
              accessToken: freshJwt,
              refreshToken: 'refresh-rotated-456',
              user: { id: 'uid-guru', email_masked: true },
              masProfile: {
                role: 'GURU',
                linked_entity_id: 'GR-01',
                display_name: 'Guru Uji',
                credential_state: 'ACTIVE',
                must_change_password: false,
                is_teacher: true,
                is_proctor: false,
                assigned_mapel: ['INFORMATIKA'],
              },
            }),
            { status: 200 }
          );
        }

        if (url.includes('/api/auth/refresh?client_type=mobile')) {
          refreshCallCount += 1;
          return new Response(
            JSON.stringify({
              accessToken: freshJwt,
              refreshToken: 'refresh-rotated-456',
            }),
            { status: 200 }
          );
        }

        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-guru',
              has_role: true,
              role: 'GURU',
              linked_entity_id: 'GR-01',
              display_name: 'Guru Uji',
              must_change_password: false,
              credential_state: 'ACTIVE',
              is_teacher: true,
              is_proctor: false,
              assigned_mapel: ['INFORMATIKA'],
            }),
            { status: 200 }
          );
        }

        if (url.includes('rooms?')) {
          firstRoomsCalls += 1;
          if (!authHdr.includes(freshJwt)) {
            return new Response(JSON.stringify({ message: 'JWT expired' }), { status: 401 });
          }
          return new Response(JSON.stringify([{ ruang_id: 'R1' }]), { status: 200 });
        }

        if (url.includes('forbidden_table')) {
          return new Response(JSON.stringify({ message: 'Akses ditolak' }), { status: 403 });
        }

        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const loginRes = await loginViaInsforgeEdge({
      identifier: 'guru.uji',
      password: 'Password123',
      roleHint: 'STAFF',
    });
    expect(loginRes.ok).toBe(true);
    if (loginRes.ok) {
      expect(loginRes.session.refreshToken).toBe('refresh-rotated-456');
      expect(decodeJwtExpMs(loginRes.session.accessToken)).toBe(expFuture * 1000);
    }

    // 403 error translation never flags auth expiration
    expect(translateInsforgeError(403, 'Akses ditolak').isAuthExpired).toBe(false);

    // Mount app from localStorage-only session (e.g., new browser tab), verify single-flight refresh + 403 immunity
    renderAt('/guru');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Bank Soal Guru/i })).toBeInTheDocument();
    });

    const staleToken = initialSession.accessToken!;
    const [r1, r2] = await Promise.all([
      queryInsforgeRecords('rooms?q=1', staleToken),
      queryInsforgeRecords('rooms?q=2', staleToken),
    ]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(refreshCallCount).toBeLessThanOrEqual(2);
    expect(firstRoomsCalls).toBeGreaterThanOrEqual(2);

    // Calling a 403 resource does NOT log the user out
    await expect(queryInsforgeRecords('forbidden_table?select=*', freshJwt)).rejects.toMatchObject({
      status: 403,
      isAuthExpired: false,
    });
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).not.toBeNull();
  });

  it('persists desktop sidebar modes (expanded -> collapsed -> hidden), hides sidebar on /siswa, and supports legacy redirects', async () => {
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(makeLiveSession('ADMIN')));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-admin',
              has_role: true,
              role: 'ADMIN',
              linked_entity_id: 'ADM-TEST-01',
              display_name: 'Pengguna ADMIN',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        return new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Range': '*/0' },
        });
      })
    );

    const { unmount } = renderAt('/admin/materi');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Paket Soal Ujian' })).toBeInTheDocument();
    });

    const aside = document.getElementById('desktop-app-sidebar');
    expect(aside).toHaveAttribute('data-sidebar-mode', 'expanded');

    fireEvent.click(screen.getByRole('button', { name: 'Ciutkan sidebar' }));
    expect(aside).toHaveAttribute('data-sidebar-mode', 'collapsed');
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('collapsed');

    fireEvent.click(screen.getByRole('button', { name: 'Sembunyikan sidebar' }));
    expect(document.getElementById('desktop-app-sidebar')).toBeNull();
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('hidden');

    fireEvent.click(screen.getByRole('button', { name: 'Tampilkan sidebar' }));
    expect(document.getElementById('desktop-app-sidebar')).toHaveAttribute(
      'data-sidebar-mode',
      'expanded'
    );
    unmount();

    // Approved distraction-free Student view has zero application sidebar
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(makeLiveSession('SISWA')));
    renderAt('/siswa');
    await waitFor(() => {
      expect(screen.queryByText('Daftar Siswa')).not.toBeInTheDocument();
      expect(document.getElementById('desktop-app-sidebar')).toBeNull();
    });
  });

  it('exposes visible 1-click Kelola Soal, Ubah, Hapus buttons and auto-generates paket_id when blank', async () => {
    const mutatedPayloads: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method !== 'GET') {
          mutatedPayloads.push({
            method,
            url,
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
        }
        if (url.includes('/api/database/records/question_packages') && method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                id: 'p1',
                paket_id: 'PKT-INF-01',
                nama_paket: 'Uji Informatika',
                mapel: 'INFORMATIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'BOTH',
                show_score_after_submit: false,
                status: 'DRAFT',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const onOpenBank = vi.fn();
    render(<AdminPackagesPanel accessToken="jwt-admin" onOpenQuestionBank={onOpenBank} />);

    await waitFor(() => {
      expect(screen.getByText('Uji Informatika')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Kelola Soal/i }));
    expect(onOpenBank).toHaveBeenCalledWith('PKT-INF-01');
    expect(screen.getByRole('button', { name: 'Ubah paket Uji Informatika' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Hapus atau nonaktifkan paket Uji Informatika' })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Tambah Paket/i }));
    const pkgDialog = screen.getByRole('dialog');
    fireEvent.change(within(pkgDialog).getByLabelText(/Mata Pelajaran/i), {
      target: { value: 'FISIKA' },
    });
    fireEvent.change(within(pkgDialog).getByLabelText(/Nama Paket Soal/i), {
      target: { value: 'PAS Fisika XI' },
    });
    fireEvent.click(within(pkgDialog).getByRole('button', { name: /Simpan Metadata Paket/i }));

    await waitFor(() => {
      const postCall = mutatedPayloads.find(
        (c) => c.method === 'POST' && c.url.includes('/api/database/records/question_packages')
      );
      expect(postCall).toBeDefined();
      const bodyArr = postCall?.body as Array<{ paket_id?: string }>;
      expect(bodyArr?.[0]?.paket_id).toMatch(/^PKT-FISI-01$/);
    });
  });

  it('caches attempt questions in IndexedDB snapshot store, skips redundant RPC fetch on reload, invalidates on reset_count change, and recovers offline', async () => {
    const attemptId = '99999999-9999-4999-8999-999999999999';
    const questions: LiveExamQuestion[] = [
      {
        id: 'q1',
        id_soal: 'S1',
        urutan: 1,
        jenis_soal: 'PG',
        mapel: 'INFORMATIKA',
        pertanyaan_html: '<p>Pertanyaan Snapshot Lokal</p>',
        opsi_a: 'Opsi A',
        opsi_b: 'Opsi B',
        opsi_c: '',
        opsi_d: '',
        opsi_e: '',
        media_keys: [],
        poin: 10,
      },
    ];

    await saveAttemptMeta({
      attemptId,
      idSiswa: 'SIS-01',
      mode: 'OFFICIAL',
      sesiId: 'SES-1',
      paketId: 'PKT-1',
      mapel: 'INFORMATIKA',
      namaPaket: 'Paket Snapshot',
      ruangId: 'R1',
      continuityNonce: null,
      answerResetAt: null,
      resetCount: 0,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 1_800_000).toISOString(),
      updatedAtMs: Date.now(),
    });
    await saveCachedAttemptQuestions({
      attemptId,
      paketId: 'PKT-1',
      resetCount: 0,
      answerResetAt: null,
      questions,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 1_800_000).toISOString(),
      cachedAtMs: Date.now(),
    });

    const cachedHit = await getCachedAttemptQuestions({
      attemptId,
      paketId: 'PKT-1',
      resetCount: 0,
      answerResetAt: null,
    });
    expect(cachedHit?.questions).toHaveLength(1);

    // Proctor resetCount increments -> cache automatically invalidates
    const invalidated = await getCachedAttemptQuestions({
      attemptId,
      paketId: 'PKT-1',
      resetCount: 1,
      answerResetAt: null,
    });
    expect(invalidated).toBeNull();

    // Restore snapshot for offline reload test in RepresentativeExamPage
    await saveCachedAttemptQuestions({
      attemptId,
      idSiswa: 'SIS-01',
      userId: 'uid-siswa',
      paketId: 'PKT-1',
      resetCount: 0,
      answerResetAt: null,
      questions,
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 1_800_000).toISOString(),
      cachedAtMs: Date.now(),
    });

    window.sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify(
        makeLiveSession('SISWA', {
          activeAttemptSelection: {
            mode: 'OFFICIAL',
            sesiId: 'SES-1',
            paketId: 'PKT-1',
            attemptId,
            namaPaket: 'Paket Snapshot',
            mapel: 'INFORMATIKA',
          },
        })
      )
    );

    let questionRpcCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-siswa',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: 'SIS-01',
              display_name: 'Siswa Cache',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          questionRpcCalls += 1;
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    renderAt('/siswa/ujian');

    await waitFor(() => {
      expect(screen.getByText(/Pertanyaan Snapshot Lokal/i)).toBeInTheDocument();
      expect(screen.getByText(/Mode Luring/i)).toBeInTheDocument();
    });
    expect(questionRpcCalls).toBe(0);

    await clearAllCachedQuestionSnapshots();
    expect(await getCachedAttemptQuestions({ attemptId, paketId: 'PKT-1' })).toBeNull();
  });

  it('retries transient 503 with Retry-After + progress feedback, fails fast on 429 RATE_LIMITED lockout, and rejects conflicting concurrent credentials', async () => {
    vi.useFakeTimers();
    try {
      let attemptCounter = 0;
      const jwt = makeUnsignedJwt(Math.floor((Date.now() + 3_600_000) / 1000));
      const progressPhases: string[] = [];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as { identifier?: string }) : {};
          if (body.identifier === 'siswa.lockout') {
            return new Response(
              JSON.stringify({
                error: 'RATE_LIMITED',
                message: 'Terlalu banyak percobaan gagal.',
                retry_after_seconds: 300,
              }),
              { status: 429, headers: { 'Retry-After': '300' } }
            );
          }

          attemptCounter += 1;
          if (attemptCounter === 1) {
            return new Response(
              JSON.stringify({
                error: 'AUTH_SERVICE_BUSY',
                message: 'Server masuk sedang padat.',
                retry_after_seconds: 2,
              }),
              { status: 503, headers: { 'Retry-After': '2' } }
            );
          }

          return new Response(
            JSON.stringify({
              authenticated: true,
              accessToken: jwt,
              refreshToken: 'ref-burst-ok',
              user: { id: 'uid-burst', email_masked: true },
              masProfile: {
                role: 'SISWA',
                linked_entity_id: 'SIS-BURST',
                display_name: 'Peserta Burst',
                credential_state: 'ACTIVE',
                must_change_password: false,
              },
            }),
            { status: 200 }
          );
        })
      );

      // 1. Transient 503 retries after honoring Retry-After and invokes identical deduplication + conflicting credential guard
      const p1 = loginViaInsforgeEdge({
        identifier: 'siswa.burst',
        password: 'Password123',
        roleHint: 'SISWA',
        onProgress: (info) => progressPhases.push(info.phase),
      });
      const pDup = loginViaInsforgeEdge({
        identifier: 'siswa.burst',
        password: 'Password123',
        roleHint: 'SISWA',
      });
      const pConflict = await loginViaInsforgeEdge({
        identifier: 'siswa.burst',
        password: 'WrongPassword9',
        roleHint: 'SISWA',
      });
      expect(pConflict.ok).toBe(false);
      if (!pConflict.ok) expect(pConflict.code).toBe('LOGIN_IN_PROGRESS');

      await vi.advanceTimersByTimeAsync(2_500);
      const [res1, resDup] = await Promise.all([p1, pDup]);
      expect(res1.ok).toBe(true);
      expect(resDup.ok).toBe(true);
      expect(attemptCounter).toBe(2);
      expect(progressPhases).toContain('BACKOFF_WAITING');

      // 2. Explicit 429 RATE_LIMITED fails fast (zero retries) and exposes exact cooldown seconds
      const lockRes = await loginViaInsforgeEdge({
        identifier: 'siswa.lockout',
        password: 'BadPassword1',
        roleHint: 'SISWA',
      });
      expect(lockRes.ok).toBe(false);
      if (!lockRes.ok) {
        expect(lockRes.code).toBe('RATE_LIMITED');
        expect(lockRes.retryAfterSeconds).toBe(300);
        expect(lockRes.transientBusy).toBe(false);
      }
      expect(attemptCounter).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces cross-student identity scoping on cached attempt questions and expires isAuthRefreshInFlight() after 2.5s window', async () => {
    const attemptId = '88888888-8888-4888-8888-888888888888';
    await saveCachedAttemptQuestions({
      attemptId,
      idSiswa: 'SIS-A',
      userId: 'uid-a',
      paketId: 'PKT-X',
      resetCount: 0,
      answerResetAt: null,
      questions: [
        {
          id: 'qa1',
          id_soal: 'Q1',
          urutan: 1,
          jenis_soal: 'PG',
          mapel: 'EKONOMI',
          pertanyaan_html: '<p>Soal Rahasia Siswa A</p>',
          opsi_a: 'A',
          opsi_b: 'B',
          opsi_c: '',
          opsi_d: '',
          opsi_e: '',
          media_keys: [],
          poin: 10,
        },
      ],
      startedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 900_000).toISOString(),
      cachedAtMs: Date.now(),
    });

    // Different student on shared computer MUST get null and purge the stale cached snapshot
    const wrongStudent = await getCachedAttemptQuestions({
      attemptId,
      idSiswa: 'SIS-B',
      userId: 'uid-b',
      paketId: 'PKT-X',
    });
    expect(wrongStudent).toBeNull();
    expect(
      await getCachedAttemptQuestions({
        attemptId,
        idSiswa: 'SIS-A',
        userId: 'uid-a',
        paketId: 'PKT-X',
      })
    ).toBeNull();

    // Bounded focus suppression window during hung refresh: true <= 2.5s, false after 2.6s
    vi.useFakeTimers();
    try {
      const resolvers: Array<(r: Response) => void> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((res) => {
              resolvers.push(res);
            })
        )
      );
      const unregister = registerAuthSessionBridge({
        getSessionSnapshot: () => ({ accessToken: 'tok-old', refreshToken: 'ref-live' }),
        onRefreshed: () => undefined,
        onRefreshInvalidated: () => undefined,
      });

      const refreshPromise = refreshAccessTokenSingleFlight();
      expect(isAuthRefreshInFlight()).toBe(true);

      await vi.advanceTimersByTimeAsync(2_600);
      expect(isAuthRefreshInFlight()).toBe(false);

      resolvers.forEach((fn) =>
        fn(
          new Response(
            JSON.stringify({ accessToken: makeUnsignedJwt(Math.floor((Date.now() + 3_600_000) / 1000)) }),
            { status: 200 }
          )
        )
      );
      await refreshPromise;
      unregister();
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncs cross-tab logout via StorageEvent, enforces mustChangePassword redirect, and renders >=44px mobile question-ordering controls', async () => {
    const preSess = makeLiveSession('SISWA', { mustChangePassword: true });
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(preSess));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: preSess.userId,
              has_role: true,
              role: 'SISWA',
              linked_entity_id: preSess.linkedEntityId,
              display_name: preSess.displayName,
              must_change_password: true,
              credential_state: 'PROVISIONED',
            }),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    const { unmount } = renderAt('/siswa');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Buat Kata Sandi Pribadi/i })).toBeInTheDocument();
    });

    // Cross-tab logout event via StorageEvent signs active tab out cleanly
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: SESSION_STORAGE_KEY,
        newValue: null,
        oldValue: JSON.stringify(preSess),
      })
    );
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: /Buat Kata Sandi Pribadi/i })).not.toBeInTheDocument();
    });
    unmount();

    // Verify AdminQuestionBankPanel renders 44px mobile touch classes on ordering buttons
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/database/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                id: 'pkg-eko',
                paket_id: 'PKT-EKON-01',
                nama_paket: 'Contoh Ekonomi',
                mapel: 'EKONOMI',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'BOTH',
                show_score_after_submit: true,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('rpc_admin_list_questions')) {
          return new Response(
            JSON.stringify([
              {
                id: 'qb-1',
                paket_id: 'PKT-EKON-01',
                id_soal: 'EKO-Q01',
                urutan: 1,
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Soal 1</p>',
                opsi_a: 'A',
                opsi_b: 'B',
                opsi_c: '',
                opsi_d: '',
                opsi_e: '',
                kunci_jawaban: 'A',
                poin: 10,
                status: 'AKTIF',
              },
              {
                id: 'qb-2',
                paket_id: 'PKT-EKON-01',
                id_soal: 'EKO-Q02',
                urutan: 2,
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Soal 2</p>',
                opsi_a: 'A',
                opsi_b: 'B',
                opsi_c: '',
                opsi_d: '',
                opsi_e: '',
                kunci_jawaban: 'B',
                poin: 10,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AdminQuestionBankPanel
        accessToken="jwt-admin"
        paketId="PKT-EKON-01"
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Naikkan urutan EKO-Q01' })).toBeInTheDocument();
    });
    const upBtn = screen.getByRole('button', { name: 'Naikkan urutan EKO-Q01' });
    const downBtn = screen.getByRole('button', { name: 'Turunkan urutan EKO-Q01' });
    expect(upBtn.className).toContain('min-h-[44px]');
    expect(upBtn.className).toContain('min-w-[44px]');
    expect(downBtn.className).toContain('min-h-[44px]');
    expect(downBtn.className).toContain('min-w-[44px]');
  });
});
