/**
 * F44 regression: actual Chrome login failed with "Header verifikasi CSRF diperlukan saat menggunakan transportasi cookie." and the
 * student was then locked out (ACTIVE_SESSION_EXISTS).
 *
 * OFFLINE CONTRACT TESTS (not a real backend, not a real browser): the fake server below runs the REAL server function
 * `assertCsrfIfCookieTransport` (apps/server/src/auth/middleware.ts) and models the accepted SAS lifecycle (one active session
 * per account; `/api/auth/logout` releases it). The fake browser attaches the host's cookie jar to every request exactly like a
 * browser does (cookies are scoped by host, NOT by port). The code under test (login, token verification, logout) is the real
 * production code, not mocks of it.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertCsrfIfCookieTransport } from '../../../server/src/auth/middleware';
import { AppProviders, AppRoutes } from '@/App';
import { useAuth } from '@/features/auth/AuthContext';
import { createCsrfAwareFetch, CSRF_HEADER_NAME, requestNeedsCsrfHeader } from '@/lib/csrfTransport';
import { INSFORGE_PUBLIC_CONFIG, loginViaInsforgeEdge } from '@/lib/insforge';
import { resolveStudentSessionTokenRpc } from '@/lib/examApi';

// The backend origin the app was built for; the fake page is considered served from it (same-origin deployment, like the loopback gateway).
const ORIGIN = new URL(INSFORGE_PUBLIC_CONFIG.baseUrl).origin;
const GOOD_CODE = 'INT4F2A9';

interface Hit {
  method: string;
  path: string;
  status: number;
  hadCookie: boolean;
  hadCsrf: boolean;
  authorized: boolean;
}

function makeFakeServerFetch(opts: { cookie: string | null; nodeEnv?: 'test' | 'production'; publicOrigin?: string }) {
  const hits: Hit[] = [];
  const sessions = new Map<string, { access: string; refresh: string }>(); // account -> live server session
  const config = { nodeEnv: opts.nodeEnv ?? 'test', server: { publicOrigin: opts.publicOrigin ?? ORIGIN } } as never;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, ORIGIN);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    // Browser behaviour: every cookie stored for the HOST is attached; Origin is sent on non-GET requests.
    const reqHeaders: Record<string, string> = Object.fromEntries(headers.entries());
    if (opts.cookie) reqHeaders.cookie = opts.cookie;
    if (method !== 'GET' && method !== 'HEAD') reqHeaders.origin = ORIGIN;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const record = (status: number, authorized = false) =>
      hits.push({ method, path: url.pathname, status, hadCookie: Boolean(opts.cookie), hadCsrf: headers.has(CSRF_HEADER_NAME), authorized });
    const reply = (status: number, payload: unknown, authorized = false) => {
      record(status, authorized);
      return json(status, payload);
    };
    const bearer = /^Bearer (.+)$/.exec(headers.get('authorization') ?? '')?.[1] ?? null;
    const holder = [...sessions.entries()].find(([, s]) => s.access === bearer)?.[0] ?? null;

    if (url.pathname === '/api/auth/public-config') return reply(200, { disableSignup: true, passwordMinLength: 8, requireNumber: true });
    if (url.pathname === '/functions/auth-resolve-login' && body.action === 'login') {
      const account = String(body.identifier);
      if (body.password !== 'Sandi#Uji123') return reply(401, { error: 'INVALID_CREDENTIALS', message: 'Identitas atau kata sandi tidak sesuai.' });
      if (sessions.has(account)) return reply(409, { error: 'ACTIVE_SESSION_EXISTS', message: 'Akun Anda sedang aktif masuk di perangkat atau peramban lain.' });
      const s = { access: `a.${account}.${sessions.size + 1}`, refresh: `r.${account}.${sessions.size + 1}` };
      sessions.set(account, s);
      return reply(200, {
        authenticated: true,
        accessToken: s.access,
        refreshToken: s.refresh,
        user: { id: `uid-${account}` },
        masProfile: { role: 'SISWA', linked_entity_id: account, display_name: 'Siswa Uji', kelas: 'X-UJI', credential_state: 'ACTIVE', must_change_password: false },
      });
    }
    if (url.pathname === '/api/auth/logout' && method === 'POST') {
      // No CSRF guard on this route in the server; possession is proven by a valid token of the session.
      const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : null;
      const who = holder ?? [...sessions.entries()].find(([, s]) => s.refresh === refresh)?.[0] ?? null;
      if (who) sessions.delete(who);
      return reply(200, { loggedOut: true }, Boolean(who));
    }
    if (url.pathname.startsWith('/api/database/rpc/') && method === 'POST') {
      // === authenticateGatewayCaller: the REAL guard runs first ===
      try {
        assertCsrfIfCookieTransport({ method, headers: reqHeaders } as never, config);
      } catch (e) {
        const err = e as { code: string; statusCode?: number; message: string };
        return reply(err.statusCode ?? 403, { error: err.code, message: err.message });
      }
      if (!holder) return reply(401, { error: 'UNAUTHORIZED', message: 'Sesi terautentikasi diperlukan.' });
      const rpc = url.pathname.split('/').pop();
      if (rpc === 'rpc_resolve_student_session_token') {
        if (String((body as { p_session_token?: string }).p_session_token).toUpperCase() !== GOOD_CODE) {
          return reply(400, { message: 'Token sesi ujian tidak sesuai dengan sesi aktif manapun.' }, true);
        }
        return reply(200, { sesi_id: 'S1', paket_id: 'P1', attempt_id: 'att-1', nama_paket: 'Matematika', mapel: 'MTK', ruang_id: 'R1', durasi_menit: 90, server_now: new Date().toISOString() }, true);
      }
      if (rpc === 'rpc_get_my_auth_context') return reply(200, { user_id: 'u', has_role: true, role: 'SISWA', linked_entity_id: holder, display_name: 'Siswa Uji', must_change_password: false, credential_state: 'ACTIVE' }, true);
      return reply(200, [], true);
    }
    return reply(404, { error: 'NOT_FOUND' });
  };
  return { fetchImpl, hits, sessions };
}

function installBrowserFetch(server: ReturnType<typeof makeFakeServerFetch>, withTransport: boolean): void {
  const wrapped = withTransport ? createCsrfAwareFetch(server.fetchImpl, ORIGIN) : server.fetchImpl;
  vi.stubGlobal('fetch', vi.fn(wrapped));
}

async function studentLogin(code: string) {
  return loginViaInsforgeEdge({ identifier: 'UJI-BS1', password: 'Sandi#Uji123', roleHint: 'SISWA', studentMode: 'OFFICIAL', pendingSessionToken: code });
}

describe('F44 — CSRF header on cookie-bearing browsers (real server guard, offline contract)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('REPRODUCES F44: without the CSRF header a stray host cookie rejects the first authenticated POST after a successful login, stranding the server session', async () => {
    const server = makeFakeServerFetch({ cookie: 'other_local_app=1' });
    installBrowserFetch(server, false);
    const login = await studentLogin(GOOD_CODE);
    expect(login.ok).toBe(true); // server session granted
    expect(server.sessions.size).toBe(1);
    if (!login.ok) return;
    await expect(resolveStudentSessionTokenRpc(login.session.accessToken!, GOOD_CODE)).rejects.toMatchObject({ status: 403 });
    const csrfHit = server.hits.find((h) => h.path.endsWith('rpc_resolve_student_session_token'));
    expect(csrfHit).toMatchObject({ status: 403, hadCookie: true, hadCsrf: false });
    // the browser never kept the session -> a retry is locked out
    const retry = await studentLogin(GOOD_CODE);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.code).toBe('ACTIVE_SESSION_EXISTS');
  });

  it('FIX: with the transport the same cookie-bearing browser reaches the authorized step; the header is sent on mutating same-origin backend calls', async () => {
    const server = makeFakeServerFetch({ cookie: 'other_local_app=1; parent_site=abc' });
    installBrowserFetch(server, true);
    const login = await studentLogin(GOOD_CODE);
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    const resolved = await resolveStudentSessionTokenRpc(login.session.accessToken!, GOOD_CODE);
    expect(resolved.attempt_id).toBe('att-1');
    expect(server.hits.find((h) => h.path.endsWith('rpc_resolve_student_session_token'))).toMatchObject({ status: 200, hadCookie: true, hadCsrf: true, authorized: true });
    expect(server.sessions.size).toBe(1); // exactly one competing-free session
  });

  it('works without cookies too, and an unauthenticated caller is still refused (Bearer validation is untouched)', async () => {
    const server = makeFakeServerFetch({ cookie: null });
    installBrowserFetch(server, true);
    const res = await fetch(`${ORIGIN}/api/database/rpc/rpc_resolve_student_session_token`, { method: 'POST', headers: { Authorization: 'Bearer forged' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('the server guard still rejects a cookie-bearing mutation from a foreign Origin in production, even if the custom header is present', () => {
    const cfg = { nodeEnv: 'production', server: { publicOrigin: 'https://asesmen.example.sch.id' } } as never;
    const req = (origin: string, csrf?: string) => ({ method: 'POST', headers: { cookie: 'a=b', origin, ...(csrf ? { 'x-csrf-token': csrf } : {}) } }) as never;
    expect(() => assertCsrfIfCookieTransport(req('https://evil.example', 'x'.repeat(32)), cfg)).toThrowError(/origin eksternal|CSRF/i);
    expect(() => assertCsrfIfCookieTransport(req('https://asesmen.example.sch.id'), cfg)).toThrowError(/CSRF/i);
    expect(() => assertCsrfIfCookieTransport(req('https://asesmen.example.sch.id', 'x'.repeat(32)), cfg)).not.toThrow();
  });

  it('requestNeedsCsrfHeader: only mutating same-origin /api and /functions requests; never GET, cross-origin or static files', () => {
    expect(requestNeedsCsrfHeader('POST', `${ORIGIN}/api/database/rpc/x`, ORIGIN)).toBe(true);
    expect(requestNeedsCsrfHeader('post', '/functions/auth-resolve-login', ORIGIN)).toBe(true);
    expect(requestNeedsCsrfHeader('DELETE', '/functions/exam-media-guard?key=k', ORIGIN)).toBe(true);
    expect(requestNeedsCsrfHeader('GET', '/api/auth/public-config', ORIGIN)).toBe(false);
    expect(requestNeedsCsrfHeader('POST', 'https://other.insforge.app/api/database/rpc/x', ORIGIN)).toBe(false);
    expect(requestNeedsCsrfHeader('POST', '/assets/index.js', ORIGIN)).toBe(false);
  });

  it('createCsrfAwareFetch keeps caller headers, never overrides an explicit token, supports Request inputs and does not mutate init', async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const native = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: input instanceof Request ? input.url : String(input), headers: new Headers(init?.headers) });
      return new Response('{}');
    });
    const f = createCsrfAwareFetch(native as never, ORIGIN);
    const init: RequestInit = { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' };
    await f(`${ORIGIN}/api/database/rpc/a`, init);
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer t');
    expect(seen[0]!.headers.get(CSRF_HEADER_NAME)?.length).toBeGreaterThanOrEqual(8);
    expect(new Headers(init.headers).has(CSRF_HEADER_NAME)).toBe(false);
    await f(`${ORIGIN}/api/database/rpc/b`, { method: 'POST', headers: { [CSRF_HEADER_NAME]: 'explicit-token-123' } });
    expect(seen[1]!.headers.get(CSRF_HEADER_NAME)).toBe('explicit-token-123');
    await f(new Request(`${ORIGIN}/functions/auth-resolve-login`, { method: 'POST', headers: { 'X-Test': '1' }, body: '{}' }));
    expect(seen[2]!.headers.get('x-test')).toBe('1');
    expect(seen[2]!.headers.get(CSRF_HEADER_NAME)?.length).toBeGreaterThanOrEqual(8);
    await f(`${ORIGIN}/api/auth/public-config`);
    await f('https://elsewhere.example/api/x', { method: 'POST' });
    expect(seen[3]!.headers.has(CSRF_HEADER_NAME)).toBe(false);
    expect(seen[4]!.headers.has(CSRF_HEADER_NAME)).toBe(false);
  });
});

function AuthProbe() {
  const { session, logout } = useAuth();
  return (
    <div>
      <span data-testid="probe-session">{session ? `${session.role}:${session.activeAttemptSelection?.attemptId ?? 'none'}` : 'signed-out'}</span>
      <button type="button" onClick={() => logout()}>
        probe-logout
      </button>
    </div>
  );
}

describe('F44 — login screen, no stranded session, logout releases the lease (real UI, fake server + real guard)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function signInStudentAtLogin(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText(/NIS atau Nama Pengguna Siswa/i), 'UJI-BS1');
    await user.type(screen.getByLabelText(/Kata Sandi \/ PIN/i), 'Sandi#Uji123');
    await user.click(screen.getByRole('button', { name: /^Masuk$/ }));
  }

  async function verifySessionTokenAtReadiness(user: ReturnType<typeof userEvent.setup>, code: string) {
    const tokenInput = await screen.findByLabelText(/Kode Masuk Ujian/i);
    await user.clear(tokenInput);
    await user.type(tokenInput, code);
    await user.click(screen.getByRole('button', { name: /Verifikasi Kode Sesi/i }));
  }

  it('decoupled login reaches /siswa without token, wrong token at /siswa/persiapan keeps active session cleanly without CSRF 403, valid token resolves attempt, and Keluar releases lease', async () => {
    const server = makeFakeServerFetch({ cookie: 'stray=1' });
    installBrowserFetch(server, true);
    window.history.pushState({}, '', '/login');
    const user = userEvent.setup();
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/login']}>
          <AppRoutes />
          <AuthProbe />
        </MemoryRouter>
      </AppProviders>
    );
    await screen.findByRole('heading', { name: /Masuk ke KUSUMA ASSESSMENT/i });
    expect(screen.queryByLabelText(/Kode Masuk Ujian/i)).not.toBeInTheDocument();

    await signInStudentAtLogin(user);
    await waitFor(() => expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA:none'));
    expect(server.sessions.size).toBe(1);

    await user.click(await screen.findByRole('button', { name: /Masukkan Token Ujian/i }));
    await verifySessionTokenAtReadiness(user, 'SALAH99');
    await waitFor(() => expect(screen.getByText(/Kode Masuk Ujian \(Token Sesi\) tidak cocok/i)).toBeInTheDocument());
    expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA:none');
    expect(server.sessions.size).toBe(1);
    expect(screen.queryByText(/CSRF/i)).not.toBeInTheDocument();

    await verifySessionTokenAtReadiness(user, GOOD_CODE);
    await waitFor(() => expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA:att-1'));
    expect(server.sessions.size).toBe(1);
    expect(server.hits.filter((h) => h.path.endsWith('rpc_resolve_student_session_token') && h.status === 403)).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'probe-logout' }));
    await waitFor(() => expect(server.sessions.size).toBe(0));
    expect(screen.getByTestId('probe-session')).toHaveTextContent('signed-out');
  });

  it('a legitimate second browser is still rejected while the first holds the session (SAS unchanged; no automatic takeover)', async () => {
    const server = makeFakeServerFetch({ cookie: null });
    installBrowserFetch(server, true);
    const first = await studentLogin(GOOD_CODE);
    expect(first.ok).toBe(true);
    const second = await studentLogin(GOOD_CODE);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('ACTIVE_SESSION_EXISTS');
    expect(server.sessions.size).toBe(1);
  });
});

describe('F44 — bootstrap after refresh: a temporary failure never strands the user in a misleading signed-out interface', () => {
  const seed = (extra: Record<string, unknown> = {}) =>
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-UJI-BS1',
        role: 'SISWA',
        linkedEntityId: 'UJI-BS1',
        displayName: 'Siswa Uji',
        kelas: 'X-UJI',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'a.UJI-BS1.1',
        refreshToken: null,
        accessTokenExpiresAt: Date.now() + 3_600_000,
        emailMasked: false,
        isSyntheticPreview: false,
        ...extra,
      })
    );
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mountWithAuthContextStatus(status: number) {
    seed();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/public-config')) return new Response(JSON.stringify({ disableSignup: true, passwordMinLength: 8, requireNumber: true }), { status: 200 });
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) return new Response(JSON.stringify(status === 200 ? { user_id: 'uid-UJI-BS1', has_role: true, role: 'SISWA', linked_entity_id: 'UJI-BS1', display_name: 'Siswa Uji', must_change_password: false, credential_state: 'ACTIVE' } : { error: 'X', message: 'gagal' }), { status });
        return new Response('{}', { status: 200 });
      })
    );
    window.history.pushState({}, '', '/siswa');
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa']}>
          <AuthProbe />
        </MemoryRouter>
      </AppProviders>
    );
  }

  it('a server error (503) during bootstrap keeps the stored authorized session (temporarily disconnected, not logged out)', async () => {
    await mountWithAuthContextStatus(503);
    await waitFor(() => expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA'));
    await new Promise((r) => setTimeout(r, 600));
    expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA');
    expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).not.toBeNull();
  });

  it('a successful bootstrap keeps the session across the refresh (no second login)', async () => {
    await mountWithAuthContextStatus(200);
    await waitFor(() => expect(screen.getByTestId('probe-session')).toHaveTextContent('SISWA'));
    expect((vi.mocked(fetch).mock.calls as unknown[][]).some((c) => String(c[0]).includes('auth-resolve-login'))).toBe(false);
  });

  it('an authoritative 401 (revoked or fenced session) signs the browser out and clears the stored session', async () => {
    await mountWithAuthContextStatus(401);
    await waitFor(() => expect(screen.getByTestId('probe-session')).toHaveTextContent('signed-out'));
    expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).toBeNull();
  });
});
