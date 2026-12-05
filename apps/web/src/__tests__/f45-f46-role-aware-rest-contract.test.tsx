/**
 * F45 (Guru) / F46 (Pengawas) regression — found by the real-backend browser run 20261130T232031Z-659f3a.
 *
 * Symptom against the REAL backend: the Guru "Bank Soal" catalogue and the Pengawas room list stayed empty and a red banner said
 *   Kolom "archived_at" pada questions tidak diizinkan untuk filter oleh peran GURU.
 *   Kolom "archived_at" pada proctor_session_assignments tidak diizinkan untuk filter oleh peran PENGAWAS.
 * The Siswa dashboard reads were refused the same way (403 on exam_participants / rooms / practice_package_assignments /
 * question_packages / exam_results).
 * Cause: the accepted gateway contract lets only ADMIN read or filter `archived_at` (row-level security already hides archived rows from
 * every other role) while the client appended `archived_at=is.null` to every read for every role.
 *
 * OFFLINE CONTRACT TESTS. The "server" below is the REAL gateway contract code (table registry + query parser + RPC registry, via
 * helpers/realGatewayOracle.ts), not a hand-written mock. Production client loaders (listAdminPackages, fetchProctorAssignments,
 * fetchStudentDashboardBundle) run unchanged against it. This is NOT a real backend and NOT a real browser.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/App';
import { useAuth } from '@/features/auth/AuthContext';
import { listAdminPackages } from '@/lib/adminApi';
import { fetchStudentDashboardBundle } from '@/lib/examApi';
import { decodeJwtAppRole, registerAuthSessionBridge, queryInsforgeRecords, INSFORGE_PUBLIC_CONFIG } from '@/lib/insforge';
import { fetchProctorAssignments } from '@/lib/proctorApi';
import { shapeRecordsQueryForRole } from '@/lib/restRoleContract';
import type { UserRole } from '@/types/domain';
import { judgeRestRequest, judgeRpcRequest, type OracleRole } from './helpers/realGatewayOracle';

const ORIGIN = new URL(INSFORGE_PUBLIC_CONFIG.baseUrl).origin;

interface Hit {
  kind: 'REST' | 'RPC';
  name: string;
  query: string;
  status: number;
  code: string | null;
  message: string | null;
}

/** A JWT shaped like the real server token (claims `role: "authenticated"`, `app_role`). The signature is irrelevant to the client. */
function fakeJwt(appRole: string): string {
  const b = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ sub: 'u1', sid: 's1', role: 'authenticated', app_role: appRole, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
}

/** Caller role of a bearer: `tok-<ROLE>` placeholder tokens or a JWT carrying `app_role` (like the real server token). */
function roleOfBearer(authorization: string | null): OracleRole | undefined {
  const placeholder = /^Bearer tok-(ADMIN|GURU|PENGAWAS|SISWA)$/.exec(authorization ?? '')?.[1];
  if (placeholder) return placeholder as OracleRole;
  const claim = decodeJwtAppRole(/^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? null);
  return claim ? (claim as OracleRole) : undefined;
}

/** fetch() backed by the REAL gateway contract. */
function installContractFetch(rowsByTable: Record<string, unknown[]> = {}): Hit[] {
  const hits: Hit[] = [];
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, ORIGIN);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      if (url.pathname === '/api/auth/public-config') return json(200, { disableSignup: true, passwordMinLength: 8, requireNumber: true });
      const role = roleOfBearer(headers.get('authorization'));
      const rest = /^\/api\/database\/records\/([^/]+)$/.exec(url.pathname);
      if (rest) {
        if (!role) return json(401, { error: 'UNAUTHORIZED', message: 'Sesi terautentikasi diperlukan.' });
        const verdict = judgeRestRequest(role, method as 'GET', rest[1]!, url.searchParams, headers.get('prefer'));
        hits.push({ kind: 'REST', name: rest[1]!, query: url.search, status: verdict.status, code: verdict.body?.code ?? null, message: verdict.body?.message ?? null });
        if (!verdict.ok) return json(verdict.status, verdict.body);
        const rows = rowsByTable[rest[1]!] ?? [];
        return json(200, rows, headers.get('prefer')?.includes('count=exact') ? { 'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}` } : {});
      }
      const rpc = /^\/api\/database\/rpc\/([^/]+)$/.exec(url.pathname);
      if (rpc && method === 'POST') {
        if (!role) return json(401, { error: 'UNAUTHORIZED', message: 'Sesi terautentikasi diperlukan.' });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const name = rpc[1]!;
        if (name === 'rpc_get_my_auth_context') {
          return json(200, { user_id: `uid-${role}`, has_role: true, role, linked_entity_id: `UJI-${role}`, display_name: `Uji ${role}`, must_change_password: false, credential_state: 'ACTIVE', is_teacher: role === 'GURU', is_proctor: role === 'PENGAWAS', assigned_mapel: role === 'GURU' ? ['MTK'] : [] });
        }
        const verdict = judgeRpcRequest(role, name, body);
        hits.push({ kind: 'RPC', name, query: '', status: verdict.status, code: verdict.body?.code ?? null, message: verdict.body?.message ?? null });
        if (!verdict.ok) return json(verdict.status, verdict.body);
        return json(
          200,
          name === 'rpc_package_attempt_summary' || name === 'rpc_list_package_question_counts' ? [] : {}
        );
      }
      return json(404, { error: 'NOT_FOUND' });
    })
  );
  return hits;
}

/** Registers the live-session bridge exactly like AuthProvider does (token + ACTIVE role). */
function liveSessionAs(role: UserRole): { token: string; unregister: () => void } {
  const token = `tok-${role === 'STUDENT_PORTAL' ? 'SISWA' : role}`;
  const unregister = registerAuthSessionBridge({
    getSessionSnapshot: () => ({ accessToken: token, refreshToken: null, role }),
    onRefreshed: () => undefined,
    onRefreshInvalidated: () => undefined,
  });
  return { token, unregister };
}

const archivedHits = (hits: Hit[]) => hits.filter((h) => /archived_at/.test(h.query));
const rejectedHits = (hits: Hit[]) => hits.filter((h) => h.status >= 400);

describe('F45/F46 — the accepted gateway contract (REAL code) rejects archived_at for every non-ADMIN role', () => {
  it('reproduces the exact production messages seen in the real-backend run', () => {
    const guru = judgeRestRequest('GURU', 'GET', 'questions', 'select=paket_id,status&archived_at=is.null');
    expect(guru).toMatchObject({ ok: false, status: 403 });
    expect(guru.body?.code).toBe('FORBIDDEN_FILTER_OR_SORT_COLUMN');
    expect(guru.body?.message).toBe('Kolom "archived_at" pada questions tidak diizinkan untuk filter oleh peran GURU.');

    const pengawas = judgeRestRequest('PENGAWAS', 'GET', 'proctor_session_assignments', 'select=id_penugasan,sesi_id&status=eq.AKTIF&archived_at=is.null');
    expect(pengawas.body?.message).toBe('Kolom "archived_at" pada proctor_session_assignments tidak diizinkan untuk filter oleh peran PENGAWAS.');

    for (const [table, q] of [
      ['exam_participants', 'select=peserta_id&status=eq.AKTIF&archived_at=is.null'],
      ['rooms', 'select=ruang_id&archived_at=is.null'],
      ['practice_package_assignments', 'select=paket_id&archived_at=is.null'],
      ['question_packages', 'select=paket_id&archived_at=is.null'],
      ['exam_results', 'select=id_hasil&archived_at=is.null'],
    ] as const) {
      expect(judgeRestRequest('SISWA', 'GET', table, q).body?.code).toBe('FORBIDDEN_FILTER_OR_SORT_COLUMN');
    }
  });

  it('the same reads are accepted once the redundant predicate is absent, and ADMIN may still use it', () => {
    expect(judgeRestRequest('GURU', 'GET', 'questions', 'select=paket_id,status').ok).toBe(true);
    expect(judgeRestRequest('PENGAWAS', 'GET', 'proctor_session_assignments', 'select=id_penugasan,sesi_id&status=eq.AKTIF').ok).toBe(true);
    expect(judgeRestRequest('ADMIN', 'GET', 'questions', 'select=paket_id,status&archived_at=is.null').ok).toBe(true);
  });
});

describe('F45/F46 — shapeRecordsQueryForRole', () => {
  const NON_ADMIN: UserRole[] = ['GURU', 'PENGAWAS', 'SISWA', 'STUDENT_PORTAL'];

  it.each(NON_ADMIN)('removes only the redundant active-only predicate for %s (first, middle, last, alone)', (role) => {
    expect(shapeRecordsQueryForRole('questions?select=a,b&archived_at=is.null&status=eq.AKTIF', role)).toBe('questions?select=a,b&status=eq.AKTIF');
    expect(shapeRecordsQueryForRole('questions?archived_at=is.null&select=a', role)).toBe('questions?select=a');
    expect(shapeRecordsQueryForRole('questions?select=a&archived_at=is.null', role)).toBe('questions?select=a');
    expect(shapeRecordsQueryForRole('questions?archived_at=is.null', role)).toBe('questions');
    expect(shapeRecordsQueryForRole('questions?select=a&order=x.asc&limit=1', role)).toBe('questions?select=a&order=x.asc&limit=1');
    expect(shapeRecordsQueryForRole('questions', role)).toBe('questions');
  });

  it('never alters ADMIN, unknown-role (no live session) or any other use of archived_at', () => {
    const q = 'questions?select=a&archived_at=is.null';
    expect(shapeRecordsQueryForRole(q, 'ADMIN')).toBe(q);
    expect(shapeRecordsQueryForRole(q, null)).toBe(q);
    expect(shapeRecordsQueryForRole(q, undefined)).toBe(q);
    // asking for archived rows (or selecting the column) as a non-admin must still reach the server and be refused there
    expect(shapeRecordsQueryForRole('questions?select=id&archived_at=not.is.null', 'GURU')).toBe('questions?select=id&archived_at=not.is.null');
    expect(shapeRecordsQueryForRole('questions?select=id,archived_at', 'GURU')).toBe('questions?select=id,archived_at');
    expect(shapeRecordsQueryForRole('questions?select=id&archived_at=is.null.extra', 'GURU')).toBe('questions?select=id&archived_at=is.null.extra');
  });
});

describe('F45/F46 — production client loaders against the REAL gateway contract', () => {
  let unregister: (() => void) | null = null;
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    unregister?.();
    unregister = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('F45 GURU: the Bank Soal catalogue loader (incl. the follow-up attempt-summary RPC) is accepted by the contract and sends no archived_at predicate', async () => {
    const hits = installContractFetch({
      question_packages: [{ id: '10000000-0000-4000-8000-000000000001', paket_id: 'PKT-UJI-MTK', nama_paket: 'Matematika Uji (sintetis)', mapel: 'MTK', deskripsi: 'x', durasi_menit: 90, mode_default: 'OFFICIAL', show_score_after_submit: true, status: 'AKTIF', period_id: null, grade: 'X' }],
    });
    const live = liveSessionAs('GURU');
    unregister = live.unregister;
    const packages = await listAdminPackages(live.token, { teacherMode: true });
    expect(packages.map((p) => p.paket_id)).toEqual(['PKT-UJI-MTK']);
    expect(hits.some((h) => h.name === 'question_packages')).toBe(true);
    expect(hits.some((h) => h.kind === 'REST' && h.name === 'questions')).toBe(false);
    expect(hits.some((h) => h.kind === 'RPC' && h.name === 'rpc_list_package_question_counts' && h.status === 200)).toBe(true);
    expect(hits.some((h) => h.kind === 'RPC' && h.name === 'rpc_package_attempt_summary' && h.status === 200)).toBe(true);
    expect(archivedHits(hits)).toEqual([]);
    expect(rejectedHits(hits)).toEqual([]);
  });

  it('REPRODUCES F45 (the pre-fix request shape): without the role-aware shaping the same loader is refused with the production message', async () => {
    installContractFetch();
    // no bridge registered => role unknown => the request goes out unchanged, exactly like the pre-fix client
    await expect(listAdminPackages('tok-GURU', { teacherMode: true })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('archived_at'),
    });
  });

  it('F46 PENGAWAS: the room-assignment loader is accepted by the contract and sends no archived_at predicate', async () => {
    const hits = installContractFetch();
    const live = liveSessionAs('PENGAWAS');
    unregister = live.unregister;
    const result = await fetchProctorAssignments(live.token);
    expect(result).toEqual({ officialAssignments: [], practiceAssignments: [] });
    for (const table of ['proctor_session_assignments', 'practice_proctor_assignments', 'exam_sessions', 'physical_rooms', 'rooms', 'question_packages']) {
      expect(hits.some((h) => h.name === table), table).toBe(true);
    }
    expect(archivedHits(hits)).toEqual([]);
    expect(rejectedHits(hits)).toEqual([]);
  });

  it('REPRODUCES F46 (the pre-fix request shape): the same loader is refused for PENGAWAS', async () => {
    installContractFetch();
    await expect(fetchProctorAssignments('tok-PENGAWAS')).rejects.toMatchObject({ status: 403, message: expect.stringContaining('archived_at') });
  });

  it('SISWA: the dashboard bundle is accepted by the contract (5 reads were refused in the real run)', async () => {
    const hits = installContractFetch();
    const live = liveSessionAs('SISWA');
    unregister = live.unregister;
    const bundle = await fetchStudentDashboardBundle(live.token);
    expect(bundle.officialAssignments).toEqual([]);
    for (const table of ['exam_participants', 'rooms', 'practice_package_assignments', 'question_packages', 'exam_results']) {
      expect(hits.some((h) => h.name === table), table).toBe(true);
    }
    expect(archivedHits(hits)).toEqual([]);
    expect(rejectedHits(hits)).toEqual([]);
  });

  it('REPRODUCES the Siswa dashboard failure (pre-fix request shape)', async () => {
    installContractFetch();
    await expect(fetchStudentDashboardBundle('tok-SISWA')).rejects.toMatchObject({ status: 403, message: expect.stringContaining('archived_at') });
  });

  it('ADMIN is unchanged: the active-only predicate is still sent (and the contract accepts it for ADMIN)', async () => {
    const hits = installContractFetch();
    const live = liveSessionAs('ADMIN');
    unregister = live.unregister;
    await listAdminPackages(live.token, {});
    expect(archivedHits(hits).length).toBeGreaterThan(0);
    expect(rejectedHits(hits)).toEqual([]);
  });

  it.each(['GURU', 'PENGAWAS', 'SISWA'] as const)('HARD-LOAD RACE (found by the browser run): with NO live-session bridge registered yet, the server-minted app_role claim of a %s token alone shapes the read', async (role) => {
    // A hard page load fires the first dashboard reads from child effects BEFORE the provider's effect registers the bridge.
    const hits = installContractFetch();
    const token = fakeJwt(role);
    if (role === 'GURU') await listAdminPackages(token, { teacherMode: true });
    else if (role === 'PENGAWAS') await fetchProctorAssignments(token);
    else await fetchStudentDashboardBundle(token);
    expect(hits.length).toBeGreaterThanOrEqual(role === 'GURU' ? 2 : 3);
    if (role === 'GURU') {
      expect(hits.some((h) => h.name === 'exam_periods')).toBe(true);
    }
    expect(hits.some((h) => h.name === (role === 'GURU' ? 'question_packages' : role === 'PENGAWAS' ? 'proctor_session_assignments' : 'exam_results'))).toBe(true);
    expect(archivedHits(hits)).toEqual([]);
    expect(rejectedHits(hits)).toEqual([]);
  });

  it('the token claim is authoritative over a stale bridge, and ADMIN tokens keep the predicate', async () => {
    const hits = installContractFetch();
    const stale = registerAuthSessionBridge({ getSessionSnapshot: () => ({ accessToken: 'x', refreshToken: null, role: 'ADMIN' }), onRefreshed: () => undefined, onRefreshInvalidated: () => undefined });
    unregister = stale;
    await queryInsforgeRecords('questions?select=paket_id&archived_at=is.null', fakeJwt('GURU'));
    expect(hits.at(-1)).toMatchObject({ name: 'questions', status: 200 });
    expect(hits.at(-1)!.query).not.toContain('archived_at');
    await queryInsforgeRecords('questions?select=paket_id&archived_at=is.null', fakeJwt('ADMIN'));
    expect(hits.at(-1)!.query).toContain('archived_at=is.null');
    expect(hits.at(-1)).toMatchObject({ status: 200 });
  });

  it('decodeJwtAppRole reads only the server claim; placeholders, garbage and unknown roles give null', () => {
    expect(decodeJwtAppRole(fakeJwt('GURU'))).toBe('GURU');
    expect(decodeJwtAppRole(fakeJwt('ADMIN'))).toBe('ADMIN');
    expect(decodeJwtAppRole(fakeJwt('SUPERUSER'))).toBeNull();
    expect(decodeJwtAppRole('tok-GURU')).toBeNull();
    expect(decodeJwtAppRole('a.b.c')).toBeNull();
    expect(decodeJwtAppRole(null)).toBeNull();
    expect(decodeJwtAppRole(undefined)).toBeNull();
  });

  it('shaping never widens access: a non-admin asking for archived rows is still refused by the server', async () => {
    const hits = installContractFetch();
    const live = liveSessionAs('GURU');
    unregister = live.unregister;
    await expect(queryInsforgeRecords('questions?select=paket_id&archived_at=not.is.null', live.token)).rejects.toMatchObject({ status: 403 });
    expect(hits.at(-1)).toMatchObject({ name: 'questions', status: 403, code: 'FORBIDDEN_FILTER_OR_SORT_COLUMN' });
    await expect(queryInsforgeRecords('questions?select=paket_id,archived_at', live.token)).rejects.toMatchObject({ status: 403 });
  });
});

function RoleProbe() {
  const { session } = useAuth();
  return <span data-testid="probe-role">{session ? session.role : 'signed-out'}</span>;
}

describe('F45/F46 — AuthProvider publishes the ACTIVE role to the request layer (real provider, stored session)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([['GURU' as const], ['PENGAWAS' as const]])('a stored %s session makes the real request layer drop the redundant predicate', async (role) => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: `uid-${role}`,
        role,
        linkedEntityId: `UJI-${role}`,
        displayName: `Uji ${role}`,
        kelas: null,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: `tok-${role}`,
        refreshToken: null,
        accessTokenExpiresAt: Date.now() + 3_600_000,
        emailMasked: false,
        isSyntheticPreview: false,
        isTeacher: role === 'GURU',
        isProctor: role === 'PENGAWAS',
        assignedMapel: role === 'GURU' ? ['MTK'] : [],
      })
    );
    const hits = installContractFetch();
    window.history.pushState({}, '', '/x');
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/x']}>
          <RoleProbe />
        </MemoryRouter>
      </AppProviders>
    );
    await waitFor(() => expect(screen.getByTestId('probe-role')).toHaveTextContent(role));
    await queryInsforgeRecords('question_packages?select=paket_id,nama_paket&archived_at=is.null&order=paket_id.asc', `tok-${role}`);
    const hit = hits.filter((h) => h.name === 'question_packages').at(-1);
    expect(hit?.query).not.toContain('archived_at');
    expect(hit?.status).toBe(200);
  });
});
