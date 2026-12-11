// MAS V4 — Edge Function: `auth-resolve-login` (Phase 1B Hardened)
// - Resolves SISWA (username / NIS / id_siswa), PENGAWAS (username / id_pengawas), and ADMIN
//   via service-only `rpc_resolve_login_identifier`.
// - Uses ONLY supported InsForge Auth REST APIs (`/api/auth/users`, `/api/auth/sessions`,
//   `/api/auth/sessions/current`) — ZERO direct SQL writes to `auth.users` and NEVER toggles public signup settings.
// - Distributed sliding-window rate limiting via `rpc_check_and_record_login_attempt` (cold-start
//   and multi-instance safe) with trusted proxy IP extraction (no leftmost XFF spoofing).
// - Constant-path timing equalization on unknown identifiers (canary auth call + floor delay).
// - Fail-closed first-admin bootstrap, admin provisioning, credential rotation, and server-side
//   mandatory password-change completion (`rpc_service_complete_password_change`).
//
// Prepared locally in Phase 1B. Do not deploy remotely until Approval Gate 1B.

export const UNIFORM_LOGIN_ERROR_MESSAGE =
  'Identitas atau kata sandi tidak sesuai. Silakan periksa kembali atau hubungi Pengawas Ruang.';

export const RATE_LIMIT_ERROR_MESSAGE =
  'Terlalu banyak percobaan masuk yang gagal. Silakan tunggu 5 menit atau hubungi Pengawas Ruang.';

const VALID_ROLE_HINTS = new Set(['', 'SISWA', 'STUDENT', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'ADMIN', 'STAFF']);
const SYNTHETIC_DOMAIN_SUFFIX = '.mas.sman1mlati.local';
const CANARY_EMAIL = '__canary_timing_probe__@invalid.mas.sman1mlati.local';

export interface AuthResolverDeps {
  baseUrl: string;
  anonKey: string;
  apiKey: string;
  bootstrapSecret: string;
  minAuthResponseMs: number;
  fetchFn: typeof fetch;
  nowFn: () => number;
  sleepFn: (ms: number) => Promise<void>;
  rateLimiter: RateLimiter;
  /** Upstream fetch budget (ms) before failing fast with 503 Retry-After instead of hitting gateway 504. Set 0 to disable. */
  requestTimeoutMs?: number;
}

export interface RateLimitEntry {
  failures: number[];
  lockedUntil: number;
}

export interface RateLimiter {
  check(key: string): { allowed: boolean; retryAfterSeconds: number };
  recordFailure(key: string): { locked: boolean; retryAfterSeconds: number };
  clear(key: string): void;
  size(): number;
}

export interface LoginResolveResult {
  found: boolean;
  user_id?: string;
  auth_email?: string;
  role?: 'SISWA' | 'GURU' | 'PENGAWAS' | 'ADMIN';
  linked_entity_id?: string;
  display_name?: string;
  kelas?: string | null;
  credential_state?: string;
  must_change_password?: boolean;
  is_teacher?: boolean;
  is_proctor?: boolean;
  assigned_mapel?: string[];
}

function getRuntimeEnv(key: string): string {
  const denoEnv = (globalThis as { Deno?: { env?: { get(name: string): string | undefined } } }).Deno?.env;
  if (denoEnv && typeof denoEnv.get === 'function') {
    return denoEnv.get(key) ?? '';
  }
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[key] ?? '';
}

export function createRateLimiter(options?: {
  maxFailures?: number;
  windowMs?: number;
  cooldownMs?: number;
  maxEntries?: number;
  nowFn?: () => number;
}): RateLimiter {
  const maxFailures = options?.maxFailures ?? 5;
  const windowMs = options?.windowMs ?? 60_000;
  const cooldownMs = options?.cooldownMs ?? 300_000;
  const maxEntries = options?.maxEntries ?? 2000;
  const nowFn = options?.nowFn ?? (() => Date.now());
  const store = new Map<string, RateLimitEntry>();

  function pruneIfNeeded(now: number): void {
    if (store.size <= maxEntries) return;
    for (const [k, entry] of store.entries()) {
      const latestFailure = entry.failures[entry.failures.length - 1] ?? 0;
      if (entry.lockedUntil <= now && now - latestFailure > windowMs) {
        store.delete(k);
      }
      if (store.size <= maxEntries) break;
    }
  }

  return {
    check(key: string) {
      const now = nowFn();
      const entry = store.get(key);
      if (!entry) return { allowed: true, retryAfterSeconds: 0 };
      if (entry.lockedUntil > now) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000)),
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
    recordFailure(key: string) {
      const now = nowFn();
      pruneIfNeeded(now);
      const current = store.get(key) ?? { failures: [], lockedUntil: 0 };
      const recent = current.failures.filter((ts) => now - ts <= windowMs);
      recent.push(now);

      let lockedUntil = current.lockedUntil > now ? current.lockedUntil : 0;
      if (recent.length >= maxFailures) {
        lockedUntil = now + cooldownMs;
      }

      store.set(key, { failures: recent, lockedUntil });
      return {
        locked: lockedUntil > now,
        retryAfterSeconds: lockedUntil > now ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0,
      };
    },
    clear(key: string) {
      store.delete(key);
    },
    size() {
      return store.size;
    },
  };
}

const defaultRateLimiter = createRateLimiter();

export function sanitizeUserSessionPayload(
  authBody: Record<string, unknown>,
  resolved: LoginResolveResult
): Record<string, unknown> {
  const rawUser =
    authBody.user && typeof authBody.user === 'object'
      ? ({ ...(authBody.user as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const rawEmail = typeof rawUser.email === 'string' ? rawUser.email : resolved.auth_email ?? '';
  const isSyntheticInternal = rawEmail.toLowerCase().endsWith(SYNTHETIC_DOMAIN_SUFFIX);

  delete rawUser.password;
  if (isSyntheticInternal) {
    rawUser.email = null;
  }

  const nextRefreshToken =
    typeof authBody.refreshToken === 'string' && authBody.refreshToken.trim()
      ? authBody.refreshToken.trim()
      : typeof authBody.refresh_token === 'string' && authBody.refresh_token.trim()
        ? authBody.refresh_token.trim()
        : null;

  return {
    authenticated: true,
    accessToken: authBody.accessToken ?? null,
    refreshToken: nextRefreshToken,
    user: {
      id: rawUser.id ?? resolved.user_id ?? null,
      email: isSyntheticInternal ? null : (rawUser.email ?? null),
      email_masked: isSyntheticInternal,
      profile: rawUser.profile ?? null,
    },
    masProfile: {
      role: resolved.role ?? null,
      linked_entity_id: resolved.linked_entity_id ?? null,
      display_name: resolved.display_name ?? null,
      kelas: resolved.kelas ?? null,
      credential_state: resolved.credential_state ?? 'ACTIVE',
      must_change_password: Boolean(resolved.must_change_password),
      is_teacher: Boolean(resolved.is_teacher),
      is_proctor: Boolean(resolved.is_proctor),
      assigned_mapel: Array.isArray(resolved.assigned_mapel) ? resolved.assigned_mapel : [],
    },
  };
}

function buildCorsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Bootstrap-Secret',
    'Access-Control-Expose-Headers': 'Retry-After',
    'Cache-Control': 'no-store',
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...buildCorsHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      ...(extraHeaders ?? {}),
    },
  });
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length, 1);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    const x = i < aBytes.length ? aBytes[i] : 0;
    const y = i < bBytes.length ? bBytes[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0 && aBytes.length > 0;
}

// Trusted edge IP extraction:
// 1. Prefer single-value edge/CDN headers set directly by platform gateway (`cf-connecting-ip`, `fly-client-ip`, `true-client-ip`).
// 2. When falling back to `x-forwarded-for`, read the RIGHTMOST entry appended by the gateway, NEVER the spoofable leftmost hop.
export function extractClientIp(req: Request): string {
  for (const headerName of ['cf-connecting-ip', 'fly-client-ip', 'true-client-ip']) {
    const val = req.headers.get(headerName)?.trim();
    if (val && /^[0-9a-fA-F.:]+$/.test(val)) {
      return val;
    }
  }

  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const parts = xff
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && /^[0-9a-fA-F.:]+$/.test(s));
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }

  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp && /^[0-9a-fA-F.:]+$/.test(realIp)) {
    return realIp;
  }

  return 'unknown';
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('Authorization') ?? '';
  if (!header.toLowerCase().startsWith('bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

function validatePasswordStrength(password: string): boolean {
  return password.length >= 8 && password.length <= 128 && /[0-9]/.test(password);
}

function buildSyntheticEmail(role: string, entityId: string, uniqueRotation = false): string {
  const slug = entityId.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-') || 'akun';
  const suffix = uniqueRotation ? `.r${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}` : '';
  if (role === 'SISWA') return `${slug}${suffix}@siswa.mas.sman1mlati.local`;
  if (role === 'GURU') return `${slug}${suffix}@guru.mas.sman1mlati.local`;
  if (role === 'PENGAWAS') return `${slug}${suffix}@pengawas.mas.sman1mlati.local`;
  return `${slug}${suffix}@admin.mas.sman1mlati.local`;
}

async function performDummyTimingEqualization(identifier: string): Promise<void> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return;
  try {
    const encoder = new TextEncoder();
    const keyMaterial = await subtle.importKey(
      'raw',
      encoder.encode(`mas-dummy-timing:${identifier}`),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    await subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: encoder.encode('mas-mlati-v4-dummy-salt'),
        iterations: 5000,
        hash: 'SHA-256',
      },
      keyMaterial,
      128
    );
  } catch {
    // Ignore WebCrypto fallback errors on restricted runtimes
  }
}

async function waitForConstantFloor(
  startMs: number,
  deps: AuthResolverDeps
): Promise<void> {
  const elapsed = deps.nowFn() - startMs;
  const remaining = deps.minAuthResponseMs - elapsed;
  if (remaining > 0) {
    await deps.sleepFn(remaining);
  }
}

function resolveDeps(customDeps?: Partial<AuthResolverDeps>): AuthResolverDeps {
  const nowFn = customDeps?.nowFn ?? (() => Date.now());
  return {
    baseUrl: (customDeps?.baseUrl ?? getRuntimeEnv('INSFORGE_BASE_URL')).replace(/\/$/, ''),
    anonKey: customDeps?.anonKey ?? getRuntimeEnv('ANON_KEY'),
    apiKey: customDeps?.apiKey ?? getRuntimeEnv('API_KEY'),
    bootstrapSecret: customDeps?.bootstrapSecret ?? getRuntimeEnv('MAS_BOOTSTRAP_SECRET'),
    minAuthResponseMs: customDeps?.minAuthResponseMs ?? 180,
    fetchFn: customDeps?.fetchFn ?? globalThis.fetch,
    nowFn,
    sleepFn: customDeps?.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
    rateLimiter: customDeps?.rateLimiter ?? defaultRateLimiter,
    requestTimeoutMs:
      customDeps?.requestTimeoutMs !== undefined
        ? customDeps.requestTimeoutMs
        : customDeps?.fetchFn
          ? 0
          : 7_500,
  };
}

async function runWithAttemptTimeout(
  makeReq: () => Promise<Response>,
  deps: AuthResolverDeps
): Promise<Response> {
  const timeoutMs = deps.requestTimeoutMs ?? 0;
  if (!timeoutMs || timeoutMs <= 0) {
    return await makeReq();
  }
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      makeReq(),
      new Promise<Response>((_, reject) => {
        timerId = setTimeout(() => reject(new Error('UPSTREAM_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

async function distributedRateLimitOp(
  op: 'CHECK' | 'FAIL' | 'RESET',
  identKey: string,
  ipKey: string,
  deps: AuthResolverDeps
): Promise<{ allowed: boolean; retryAfterSeconds: number; dbAvailable: boolean }> {
  try {
    const res = await runWithAttemptTimeout(
      () =>
        deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_check_and_record_login_attempt`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${deps.apiKey}`,
          },
          body: JSON.stringify({
            p_ident_key: identKey,
            p_ip_key: ipKey,
            p_op: op,
            p_ident_max_failures: 5,
            p_ip_max_failures: 200,
            p_window_seconds: 60,
            p_cooldown_seconds: 300,
          }),
        }),
      deps
    );
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as {
        allowed?: boolean;
        retry_after_seconds?: number;
      } | null;
      if (data && typeof data.allowed === 'boolean') {
        return {
          allowed: data.allowed,
          retryAfterSeconds: Number(data.retry_after_seconds ?? 0),
          dbAvailable: true,
        };
      }
    }
  } catch {
    // Fallback to L1 rateLimiter below
  }

  if (op === 'CHECK') {
    const c1 = identKey ? deps.rateLimiter.check(identKey) : { allowed: true, retryAfterSeconds: 0 };
    return { allowed: c1.allowed, retryAfterSeconds: c1.retryAfterSeconds, dbAvailable: false };
  }
  if (op === 'FAIL') {
    const f1 = identKey ? deps.rateLimiter.recordFailure(identKey) : { locked: false, retryAfterSeconds: 0 };
    return { allowed: !f1.locked, retryAfterSeconds: f1.retryAfterSeconds, dbAvailable: false };
  }
  if (identKey) deps.rateLimiter.clear(identKey);
  return { allowed: true, retryAfterSeconds: 0, dbAvailable: false };
}

// Creates user exclusively via privileged official InsForge Auth API (`POST /api/auth/users?client_type=server`).
// Never toggles global public signup settings; fails closed if backend rejects privileged provisioning.
async function createAuthUserViaOfficialApi(
  args: { email: string; password: string; name: string },
  deps: AuthResolverDeps
): Promise<{ ok: boolean; userId?: string; status: number; errorCode?: string; message?: string }> {
  const res = await deps.fetchFn(`${deps.baseUrl}/api/auth/users?client_type=server`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deps.apiKey}`,
      'X-API-Key': deps.apiKey,
    },
    body: JSON.stringify({
      email: args.email,
      password: args.password,
      name: args.name,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const userObj = (body.user && typeof body.user === 'object' ? body.user : body) as Record<string, unknown>;
  const userId = typeof userObj.id === 'string' ? userObj.id : undefined;

  if (!res.ok || !userId) {
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        errorCode: 'ADMIN_PROVISIONING_BLOCKED_BY_SIGNUP_LOCK',
        message:
          'Pembuatan akun oleh Admin ditolak oleh backend saat pendaftaran publik ditutup. Sistem menolak membuka pendaftaran publik secara otomatis demi keamanan.',
      };
    }
    return {
      ok: false,
      status: res.status,
      errorCode: typeof body.error === 'string' ? body.error : 'AUTH_PROVISION_FAILED',
      message: 'Gagal mendaftarkan kredensial pengguna melalui Auth API.',
    };
  }

  return { ok: true, userId, status: res.status };
}

async function deleteAuthUsersViaOfficialApi(userIds: string[], deps: AuthResolverDeps): Promise<void> {
  const cleanIds = userIds.filter((id) => typeof id === 'string' && id.trim().length > 0);
  if (cleanIds.length === 0) return;
  await deps.fetchFn(`${deps.baseUrl}/api/auth/users`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deps.apiKey}`,
    },
    body: JSON.stringify({ userIds: cleanIds }),
  }).catch(() => undefined);
}

async function handleLogin(
  req: Request,
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const startMs = deps.nowFn();
  const rawIdentifier = typeof payload.identifier === 'string' ? payload.identifier.trim() : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  const rawHint = typeof payload.role_hint === 'string' ? payload.role_hint.trim().toUpperCase() : '';

  if (
    rawIdentifier.length === 0 ||
    rawIdentifier.length > 120 ||
    password.length === 0 ||
    password.length > 128 ||
    !VALID_ROLE_HINTS.has(rawHint)
  ) {
    return jsonResponse(
      { error: 'INPUT_INVALID', message: 'Identitas dan kata sandi wajib diisi dengan format yang valid.' },
      400
    );
  }

  const normalizedIdent = rawIdentifier.toLowerCase();
  const ipKey = `ip:${extractClientIp(req)}`;
  const identKey = `ident:${rawHint || 'ANY'}:${normalizedIdent}`;

  const retryWindowsMs: Array<[number, number]> = [[150, 400]];

  const parseUpstreamRetryAfter = (resp: Response | null): number => {
    const hdr = resp?.headers?.get?.('retry-after')?.trim();
    if (hdr) {
      const parsed = Number.parseInt(hdr, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(12, Math.max(2, parsed));
      }
    }
    return 2 + Math.floor(Math.random() * 4);
  };

  const invokeWithTransientRetry = async (
    makeReq: () => Promise<Response>
  ): Promise<Response | null> => {
    for (let attempt = 0; attempt <= retryWindowsMs.length; attempt += 1) {
      try {
        const resp = await runWithAttemptTimeout(makeReq, deps);
        if (resp.status !== 429 && resp.status < 500) {
          return resp;
        }
        const win = retryWindowsMs[attempt];
        if (win) {
          const jitterMs = win[0] + Math.floor(Math.random() * (win[1] - win[0] + 1));
          await deps.sleepFn(jitterMs);
          continue;
        }
        return resp;
      } catch {
        const win = retryWindowsMs[attempt];
        if (win) {
          const jitterMs = win[0] + Math.floor(Math.random() * (win[1] - win[0] + 1));
          await deps.sleepFn(jitterMs);
          continue;
        }
        return null;
      }
    }
    return null;
  };

  let resolved: LoginResolveResult | null = null;
  let usedPreparedRpc = false;

  const prepRes = await invokeWithTransientRetry(() =>
    deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_prepare_login_attempt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deps.apiKey}`,
      },
      body: JSON.stringify({
        p_identifier: rawIdentifier,
        p_role_hint: rawHint || null,
        p_ident_key: identKey,
        p_ip_key: ipKey,
        p_ident_max_failures: 5,
        p_ip_max_failures: 200,
      }),
    })
  );

  if (prepRes && prepRes.ok) {
    const prepBody = (await prepRes.json().catch(() => null)) as {
      allowed?: boolean;
      retry_after_seconds?: number;
      resolved?: LoginResolveResult;
    } | null;
    if (prepBody && typeof prepBody.allowed === 'boolean') {
      usedPreparedRpc = true;
      if (!prepBody.allowed) {
        const retryAfter = Math.max(Number(prepBody.retry_after_seconds ?? 1), 1);
        return jsonResponse(
          {
            error: 'RATE_LIMITED',
            message: RATE_LIMIT_ERROR_MESSAGE,
            retry_after_seconds: retryAfter,
          },
          429,
          { 'Retry-After': String(retryAfter) }
        );
      }
      resolved = prepBody.resolved ?? { found: false };
    }
  } else if (prepRes && prepRes.status !== 404) {
    let isMissingRpc = false;
    const errClone = (await prepRes.clone().json().catch(() => null)) as { code?: string } | null;
    if (errClone?.code === 'PGRST202') {
      isMissingRpc = true;
    }
    if (!isMissingRpc) {
      const busyRetryAfter = parseUpstreamRetryAfter(prepRes);
      console.error('AUTH_PREPARE_RPC_UNAVAILABLE', JSON.stringify({ status: prepRes.status }));
      return jsonResponse(
        {
          error: 'SERVICE_UNAVAILABLE',
          message: 'Layanan autentikasi sedang sibuk. Silakan coba sesaat lagi.',
          retry_after_seconds: busyRetryAfter,
        },
        503,
        { 'Retry-After': String(busyRetryAfter) }
      );
    }
  } else if (!prepRes) {
    const busyRetryAfter = parseUpstreamRetryAfter(null);
    console.error('AUTH_PREPARE_RPC_TIMEOUT');
    return jsonResponse(
      {
        error: 'SERVICE_UNAVAILABLE',
        message: 'Layanan autentikasi sedang sibuk. Silakan coba sesaat lagi.',
        retry_after_seconds: busyRetryAfter,
      },
      503,
      { 'Retry-After': String(busyRetryAfter) }
    );
  }

  if (!usedPreparedRpc) {
    const distCheck = await distributedRateLimitOp('CHECK', identKey, ipKey, deps);
    if (!distCheck.allowed) {
      const retryAfter = Math.max(distCheck.retryAfterSeconds, 1);
      return jsonResponse(
        {
          error: 'RATE_LIMITED',
          message: RATE_LIMIT_ERROR_MESSAGE,
          retry_after_seconds: retryAfter,
        },
        429,
        { 'Retry-After': String(retryAfter) }
      );
    }

    const rpcRes = await invokeWithTransientRetry(() =>
      deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_resolve_login_identifier`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${deps.apiKey}`,
        },
        body: JSON.stringify({
          p_identifier: rawIdentifier,
          p_role_hint: rawHint || null,
        }),
      })
    );

    if (!rpcRes || !rpcRes.ok) {
      const busyRetryAfter = parseUpstreamRetryAfter(rpcRes);
      console.error('AUTH_RESOLVE_RPC_UNAVAILABLE', JSON.stringify({ status: rpcRes?.status ?? 0 }));
      return jsonResponse(
        {
          error: 'SERVICE_UNAVAILABLE',
          message: 'Layanan autentikasi sedang sibuk. Silakan coba sesaat lagi.',
          retry_after_seconds: busyRetryAfter,
        },
        503,
        { 'Retry-After': String(busyRetryAfter) }
      );
    }

    resolved = (await rpcRes.json().catch(() => ({ found: false }))) as LoginResolveResult;
  }

  if (!resolved?.found || !resolved.auth_email) {
    // Constant-path defense: run identical auth session check & compute work before returning uniform 401
    await Promise.all([
      runWithAttemptTimeout(
        () =>
          deps.fetchFn(`${deps.baseUrl}/api/auth/sessions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(deps.anonKey ? { Authorization: `Bearer ${deps.anonKey}` } : {}),
            },
            body: JSON.stringify({ email: CANARY_EMAIL, password }),
          }),
        deps
      ).catch(() => undefined),
      performDummyTimingEqualization(normalizedIdent),
    ]);
    await distributedRateLimitOp('FAIL', identKey, ipKey, deps);
    await waitForConstantFloor(startMs, deps);
    return jsonResponse(
      { error: 'INVALID_CREDENTIALS', message: UNIFORM_LOGIN_ERROR_MESSAGE },
      401
    );
  }

  const sessionRes = await invokeWithTransientRetry(() =>
    deps.fetchFn(`${deps.baseUrl}/api/auth/sessions?client_type=mobile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(deps.anonKey ? { Authorization: `Bearer ${deps.anonKey}` } : {}),
      },
      body: JSON.stringify({
        email: resolved.auth_email,
        password,
      }),
    })
  );

  if (!sessionRes || sessionRes.status === 429 || sessionRes.status >= 500) {
    const busyRetryAfter = parseUpstreamRetryAfter(sessionRes);
    console.error('AUTH_SESSION_UNAVAILABLE', JSON.stringify({ status: sessionRes?.status ?? 0 }));
    return jsonResponse(
      {
        error: 'AUTH_SERVICE_BUSY',
        message: 'Server masuk sedang melayani banyak peserta. Silakan tekan Masuk kembali dalam beberapa detik.',
        retry_after_seconds: busyRetryAfter,
      },
      503,
      { 'Retry-After': String(busyRetryAfter) }
    );
  }

  const sessionBody = (await sessionRes.json().catch(() => ({}))) as Record<string, unknown>;

  if (!sessionRes.ok || !sessionBody.accessToken) {
    await distributedRateLimitOp('FAIL', identKey, ipKey, deps);
    await waitForConstantFloor(startMs, deps);
    return jsonResponse(
      { error: 'INVALID_CREDENTIALS', message: UNIFORM_LOGIN_ERROR_MESSAGE },
      401
    );
  }

  // Clear only the per-account failure bucket on login success so concurrent school/CGNAT peers are undisturbed
  await distributedRateLimitOp('RESET', identKey, '', deps);
  deps.rateLimiter.clear(identKey);
  return jsonResponse(sanitizeUserSessionPayload(sessionBody, resolved), 200);
}

async function handleBootstrapFirstAdmin(
  req: Request,
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const configuredSecret = deps.bootstrapSecret.trim();
  if (
    !configuredSecret ||
    configuredSecret.toUpperCase() === 'DISABLED' ||
    configuredSecret.length < 16
  ) {
    return jsonResponse(
      {
        error: 'BOOTSTRAP_DISABLED',
        message: 'Bootstrap administrator awal telah dinonaktifkan atau belum dikonfigurasi.',
      },
      403
    );
  }

  const providedSecret = req.headers.get('X-Bootstrap-Secret') ?? '';
  if (!timingSafeEqualStrings(providedSecret, configuredSecret)) {
    return jsonResponse(
      { error: 'BOOTSTRAP_FORBIDDEN', message: 'Token bootstrap administrator awal tidak valid.' },
      403
    );
  }

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const password = typeof payload.password === 'string' ? payload.password : '';
  const entityId = typeof payload.entity_id === 'string' ? payload.entity_id.trim() : 'ADM-01';
  const nama = typeof payload.nama === 'string' ? payload.nama.trim() : '';
  const username = typeof payload.username === 'string' ? payload.username.trim() : email;

  if (!email.includes('@') || !nama || !validatePasswordStrength(password)) {
    return jsonResponse(
      {
        error: 'INPUT_INVALID',
        message: 'Email admin valid, nama, dan kata sandi (minimal 8 karakter & angka) wajib diisi.',
      },
      400
    );
  }

  const created = await createAuthUserViaOfficialApi({ email, password, name: nama }, deps);
  if (!created.ok || !created.userId) {
    return jsonResponse(
      {
        error: created.errorCode ?? 'AUTH_USER_CREATE_FAILED',
        message: created.message ?? 'Gagal membuat akun administrator pada layanan InsForge Auth.',
      },
      created.status >= 400 ? created.status : 400
    );
  }

  const linkRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_service_bootstrap_first_admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deps.apiKey}`,
    },
    body: JSON.stringify({
      p_auth_user_id: created.userId,
      p_entity_id: entityId,
      p_nama: nama,
      p_username: username,
    }),
  });

  const linkBody = (await linkRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!linkRes.ok) {
    // Compensate immediately via official Auth DELETE API so no orphaned auth user remains
    await deleteAuthUsersViaOfficialApi([created.userId], deps);
    return jsonResponse(
      {
        error: linkBody.code ?? 'BOOTSTRAP_REJECTED',
        message:
          typeof linkBody.message === 'string'
            ? linkBody.message
            : 'Bootstrap administrator awal ditolak.',
      },
      linkRes.status === 403 || linkBody.code === '42501' ? 403 : 400
    );
  }

  return jsonResponse({ ...linkBody, email }, 200);
}

async function verifyAdminBearer(
  bearer: string,
  deps: AuthResolverDeps
): Promise<{ ok: boolean; status: number; message?: string }> {
  const verifyRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_verify_admin_caller`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body: '{}',
  });
  if (!verifyRes.ok) {
    return {
      ok: false,
      status: verifyRes.status === 401 ? 401 : 403,
      message: 'Akses ditolak: hanya Admin aktif yang dapat mengelola akun.',
    };
  }
  return { ok: true, status: 200 };
}

async function handleAdminProvision(
  req: Request,
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const bearer = extractBearerToken(req);
  if (!bearer) {
    return jsonResponse({ error: 'UNAUTHORIZED', message: 'Sesi Administrator diperlukan.' }, 401);
  }

  const callerCheck = await verifyAdminBearer(bearer, deps);
  if (!callerCheck.ok) {
    return jsonResponse({ error: 'FORBIDDEN', message: callerCheck.message }, callerCheck.status);
  }

  const role = typeof payload.role === 'string' ? payload.role.trim().toUpperCase() : '';
  const entityId = typeof payload.entity_id === 'string' ? payload.entity_id.trim() : '';
  const nama = typeof payload.nama === 'string' ? payload.nama.trim() : '';
  const username = typeof payload.username === 'string' ? payload.username.trim() : '';
  const initialPassword = typeof payload.initial_password === 'string' ? payload.initial_password : '';

  if (!['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'].includes(role) || !entityId || !nama || !username || !validatePasswordStrength(initialPassword)) {
    return jsonResponse(
      {
        error: 'INPUT_INVALID',
        message: 'Data akun tidak valid. Kata sandi minimal 8 karakter dan mengandung minimal 1 angka.',
      },
      400
    );
  }

  const authEmail =
    role === 'ADMIN' && typeof payload.email === 'string' && payload.email.includes('@')
      ? payload.email.trim().toLowerCase()
      : buildSyntheticEmail(role, entityId, true);

  const created = await createAuthUserViaOfficialApi(
    { email: authEmail, password: initialPassword, name: nama },
    deps
  );
  if (!created.ok || !created.userId) {
    return jsonResponse(
      {
        error: created.errorCode ?? 'AUTH_PROVISION_FAILED',
        message: created.message ?? 'Gagal mendaftarkan kredensial pengguna melalui Auth API.',
      },
      created.status >= 400 ? created.status : 400
    );
  }

  const linkRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_admin_link_provisioned_account`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      p_auth_user_id: created.userId,
      p_role: role,
      p_entity_id: entityId,
      p_nama: nama,
      p_username: username,
      p_kelas: payload.kelas ?? null,
      p_nis: payload.nis ?? null,
      p_must_change_password:
        payload.must_change_password === undefined ? role !== 'ADMIN' : Boolean(payload.must_change_password),
      p_mark_pin_printed: Boolean(payload.mark_pin_printed),
      p_is_teacher: payload.is_teacher === undefined ? null : Boolean(payload.is_teacher),
      p_is_proctor: payload.is_proctor === undefined ? null : Boolean(payload.is_proctor),
      p_assigned_mapel: Array.isArray(payload.assigned_mapel)
        ? payload.assigned_mapel.map((m) => String(m ?? '').trim()).filter(Boolean)
        : null,
      p_staff_nip: typeof payload.staff_nip === 'string' ? payload.staff_nip.trim() || null : null,
    }),
  });

  const linkBody = (await linkRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!linkRes.ok) {
    await deleteAuthUsersViaOfficialApi([created.userId], deps);
    return jsonResponse(
      {
        error: linkBody.code ?? 'ADMIN_LINK_FAILED',
        message: typeof linkBody.message === 'string' ? linkBody.message : 'Gagal menautkan akun ke database.',
      },
      linkRes.status === 403 ? 403 : 400
    );
  }

  if (typeof linkBody.previous_auth_user_id === 'string') {
    await deleteAuthUsersViaOfficialApi([linkBody.previous_auth_user_id], deps);
  }

  return jsonResponse({ ...linkBody, previous_auth_user_id: undefined }, 200);
}

async function handleAdminResetCredential(
  req: Request,
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const bearer = extractBearerToken(req);
  if (!bearer) {
    return jsonResponse({ error: 'UNAUTHORIZED', message: 'Sesi Administrator diperlukan.' }, 401);
  }

  const callerCheck = await verifyAdminBearer(bearer, deps);
  if (!callerCheck.ok) {
    return jsonResponse({ error: 'FORBIDDEN', message: callerCheck.message }, callerCheck.status);
  }

  const role = typeof payload.role === 'string' ? payload.role.trim().toUpperCase() : '';
  const entityId = typeof payload.entity_id === 'string' ? payload.entity_id.trim() : '';
  const newPassword = typeof payload.new_password === 'string' ? payload.new_password : '';

  if (!['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'].includes(role) || !entityId || !validatePasswordStrength(newPassword)) {
    return jsonResponse(
      {
        error: 'INPUT_INVALID',
        message: 'Target akun dan kata sandi baru (minimal 8 karakter + angka) wajib valid.',
      },
      400
    );
  }

  const rotatedEmail = buildSyntheticEmail(role, entityId, true);
  const created = await createAuthUserViaOfficialApi(
    { email: rotatedEmail, password: newPassword, name: `${role} ${entityId}` },
    deps
  );
  if (!created.ok || !created.userId) {
    return jsonResponse(
      {
        error: created.errorCode ?? 'AUTH_ROTATION_FAILED',
        message: created.message ?? 'Gagal membuat kredensial baru saat reset akun.',
      },
      created.status >= 400 ? created.status : 400
    );
  }

  const resetRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_admin_record_credential_reset`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      p_target_role: role,
      p_entity_id: entityId,
      p_new_auth_user_id: created.userId,
      p_mark_pin_printed: Boolean(payload.mark_pin_printed),
      p_unlock: payload.unlock === undefined ? true : Boolean(payload.unlock),
    }),
  });

  const resetBody = (await resetRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resetRes.ok) {
    await deleteAuthUsersViaOfficialApi([created.userId], deps);
    return jsonResponse(
      {
        error: resetBody.code ?? 'ADMIN_RESET_FAILED',
        message: typeof resetBody.message === 'string' ? resetBody.message : 'Gagal mencatat reset akun.',
      },
      resetRes.status === 403 ? 403 : 400
    );
  }

  if (typeof resetBody.previous_auth_user_id === 'string') {
    await deleteAuthUsersViaOfficialApi([resetBody.previous_auth_user_id], deps);
  }

  return jsonResponse({ ...resetBody, previous_auth_user_id: undefined }, 200);
}

async function handleChangeOwnPassword(
  req: Request,
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const bearer = extractBearerToken(req);
  if (!bearer) {
    return jsonResponse({ error: 'UNAUTHORIZED', message: 'Sesi pengguna diperlukan.' }, 401);
  }

  const currentPassword = typeof payload.current_password === 'string' ? payload.current_password : '';
  const newPassword = typeof payload.new_password === 'string' ? payload.new_password : '';
  if (!currentPassword || !validatePasswordStrength(newPassword) || newPassword === currentPassword) {
    return jsonResponse(
      {
        error: 'INPUT_INVALID',
        message: 'Kata sandi baru minimal 8 karakter, mengandung angka, dan harus berbeda dari sandi lama.',
      },
      400
    );
  }

  // 1. Identify signed-in user directly from InsForge Auth session endpoint
  const meRes = await deps.fetchFn(`${deps.baseUrl}/api/auth/sessions/current`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${bearer}` },
  });
  const meBody = (await meRes.json().catch(() => ({}))) as { user?: { id?: string; email?: string } };
  const currentUserId = meBody.user?.id;
  const currentEmail = meBody.user?.email;
  if (!meRes.ok || !currentUserId || !currentEmail) {
    return jsonResponse({ error: 'UNAUTHORIZED', message: 'Sesi tidak valid atau kedaluwarsa.' }, 401);
  }

  // 2. Re-authenticate current password via Auth sessions API
  const verifyPwRes = await deps.fetchFn(`${deps.baseUrl}/api/auth/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(deps.anonKey ? { Authorization: `Bearer ${deps.anonKey}` } : {}),
    },
    body: JSON.stringify({ email: currentEmail, password: currentPassword }),
  });
  if (!verifyPwRes.ok) {
    return jsonResponse(
      { error: 'INVALID_CURRENT_PASSWORD', message: 'Kata sandi saat ini tidak sesuai.' },
      401
    );
  }

  // 3. Read existing onboarding context to build safe rotated internal email
  const ctxRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_get_my_auth_context`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body: '{}',
  });
  const ctxBody = (await ctxRes.json().catch(() => ({}))) as Record<string, unknown>;
  const role = typeof ctxBody.role === 'string' ? ctxBody.role : 'SISWA';
  const entityId = typeof ctxBody.linked_entity_id === 'string' ? ctxBody.linked_entity_id : currentUserId;
  const displayName = typeof ctxBody.display_name === 'string' ? ctxBody.display_name : entityId;

  if (!currentEmail.toLowerCase().endsWith(SYNTHETIC_DOMAIN_SUFFIX)) {
    return jsonResponse(
      {
        error: 'USE_EMAIL_PASSWORD_RESET',
        message: 'Akun ber-email resmi mengganti sandi melalui alur verifikasi kode email (/api/auth/email/send-reset-password).',
      },
      400
    );
  }

  const rotatedEmail = buildSyntheticEmail(role, entityId, true);
  const created = await createAuthUserViaOfficialApi(
    { email: rotatedEmail, password: newPassword, name: displayName },
    deps
  );
  if (!created.ok || !created.userId) {
    return jsonResponse(
      {
        error: created.errorCode ?? 'ROTATION_FAILED',
        message: created.message ?? 'Gagal memperbarui kata sandi pada Auth API.',
      },
      created.status >= 400 ? created.status : 400
    );
  }

  const completeRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_service_complete_password_change`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${deps.apiKey}`,
    },
    body: JSON.stringify({
      p_old_auth_user_id: currentUserId,
      p_new_auth_user_id: created.userId,
    }),
  });
  const completeBody = (await completeRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!completeRes.ok) {
    await deleteAuthUsersViaOfficialApi([created.userId], deps);
    return jsonResponse(
      { error: 'PASSWORD_CHANGE_FAILED', message: 'Gagal mengaktifkan kredensial baru.' },
      400
    );
  }

  // Delete superseded auth.users record cleanly and sign user into fresh session
  await deleteAuthUsersViaOfficialApi([currentUserId], deps);
  const freshSessionRes = await deps.fetchFn(`${deps.baseUrl}/api/auth/sessions?client_type=mobile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(deps.anonKey ? { Authorization: `Bearer ${deps.anonKey}` } : {}),
    },
    body: JSON.stringify({ email: rotatedEmail, password: newPassword }),
  });
  const freshSessionBody = (await freshSessionRes.json().catch(() => ({}))) as Record<string, unknown>;

  return jsonResponse(
    {
      ...sanitizeUserSessionPayload(freshSessionBody, {
        found: true,
        user_id: created.userId,
        auth_email: rotatedEmail,
        role: role as 'SISWA' | 'GURU' | 'PENGAWAS' | 'ADMIN',
        linked_entity_id: entityId,
        display_name: displayName,
        credential_state: 'ACTIVE',
        must_change_password: false,
        is_teacher: Boolean(ctxBody.is_teacher),
        is_proctor: Boolean(ctxBody.is_proctor),
        assigned_mapel: Array.isArray(ctxBody.assigned_mapel)
          ? ctxBody.assigned_mapel.map((m) => String(m ?? ''))
          : [],
      }),
      password_changed: true,
      context: completeBody,
    },
    200
  );
}

async function handleRefreshSession(
  payload: Record<string, unknown>,
  deps: AuthResolverDeps
): Promise<Response> {
  const refreshToken =
    typeof payload.refresh_token === 'string'
      ? payload.refresh_token.trim()
      : typeof payload.refreshToken === 'string'
        ? payload.refreshToken.trim()
        : '';

  if (!refreshToken) {
    return jsonResponse(
      { error: 'MISSING_REFRESH_TOKEN', message: 'Token pembaruan sesi tidak tersedia.' },
      400
    );
  }

  const retryDelaysMs: Array<[number, number]> = [[150, 350]];
  const timeoutMs = deps.requestTimeoutMs ?? 0;

  let refreshRes: Response | null = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      const fetchPromise = deps.fetchFn(`${deps.baseUrl}/api/auth/refresh?client_type=mobile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(deps.anonKey ? { Authorization: `Bearer ${deps.anonKey}` } : {}),
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      const resp =
        timeoutMs > 0
          ? await Promise.race([
              fetchPromise,
              new Promise<Response>((_, reject) => {
                timerId = setTimeout(() => reject(new Error('UPSTREAM_REFRESH_TIMEOUT')), timeoutMs);
              }),
            ])
          : await fetchPromise;
      refreshRes = resp;
      if (resp.status !== 429 && resp.status < 500) {
        break;
      }
      const win = retryDelaysMs[attempt];
      if (win) {
        const delayMs = win[0] + Math.floor(Math.random() * (win[1] - win[0] + 1));
        await deps.sleepFn(delayMs);
        continue;
      }
      break;
    } catch {
      const win = retryDelaysMs[attempt];
      if (win) {
        const delayMs = win[0] + Math.floor(Math.random() * (win[1] - win[0] + 1));
        await deps.sleepFn(delayMs);
        continue;
      }
      refreshRes = null;
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
  }

  if (!refreshRes || refreshRes.status === 429 || refreshRes.status >= 500) {
    const busyRetrySec = 2 + Math.floor(Math.random() * 4);
    return jsonResponse(
      {
        error: 'AUTH_SERVICE_BUSY',
        message: 'Server pembaruan sesi sedang sibuk atau jaringan terputus sementara.',
        retry_after_seconds: busyRetrySec,
      },
      503,
      { 'Retry-After': String(busyRetrySec) }
    );
  }

  const refreshBody = (await refreshRes.json().catch(() => ({}))) as Record<string, unknown>;
  const nextAccessToken =
    typeof refreshBody.accessToken === 'string' && refreshBody.accessToken.trim()
      ? refreshBody.accessToken.trim()
      : null;

  if (!refreshRes.ok || !nextAccessToken) {
    return jsonResponse(
      {
        error: 'INVALID_REFRESH_TOKEN',
        message: 'Sesi masuk Anda telah kedaluwarsa atau dicabut. Silakan masuk kembali.',
      },
      401
    );
  }

  const nextRefreshToken =
    typeof refreshBody.refreshToken === 'string' && refreshBody.refreshToken.trim()
      ? refreshBody.refreshToken.trim()
      : typeof refreshBody.refresh_token === 'string' && refreshBody.refresh_token.trim()
        ? refreshBody.refresh_token.trim()
        : refreshToken;

  const rawUser =
    refreshBody.user && typeof refreshBody.user === 'object'
      ? ({ ...(refreshBody.user as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const rawEmail = typeof rawUser.email === 'string' ? rawUser.email : '';
  const isSyntheticInternal = rawEmail.toLowerCase().endsWith(SYNTHETIC_DOMAIN_SUFFIX);

  let masProfile: Record<string, unknown> | null = null;
  try {
    const ctxRes = await deps.fetchFn(`${deps.baseUrl}/api/database/rpc/rpc_get_my_auth_context`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${nextAccessToken}`,
      },
      body: '{}',
    });
    if (ctxRes.ok) {
      const ctx = (await ctxRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (ctx && typeof ctx === 'object' && ctx.has_role === true) {
        masProfile = {
          role: ctx.role ?? null,
          linked_entity_id: ctx.linked_entity_id ?? null,
          display_name: ctx.display_name ?? null,
          credential_state: ctx.credential_state ?? 'ACTIVE',
          must_change_password: Boolean(ctx.must_change_password),
          is_teacher: Boolean(ctx.is_teacher),
          is_proctor: Boolean(ctx.is_proctor),
          assigned_mapel: Array.isArray(ctx.assigned_mapel) ? ctx.assigned_mapel : [],
        };
      }
    }
  } catch {
    // Non-fatal: access token refresh succeeded even if profile enrichment hit transient network issue
  }

  return jsonResponse(
    {
      authenticated: true,
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      user: {
        id: rawUser.id ?? null,
        email: isSyntheticInternal ? null : (rawUser.email ?? null),
        email_masked: isSyntheticInternal,
        profile: rawUser.profile ?? null,
      },
      ...(masProfile ? { masProfile } : {}),
    },
    200
  );
}

export default async function handler(
  req: Request,
  customDeps?: Partial<AuthResolverDeps>
): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildCorsHeaders() });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED', message: 'Metode tidak diizinkan.' }, 405);
  }

  const deps = resolveDeps(customDeps);
  if (!deps.baseUrl || !deps.apiKey) {
    return jsonResponse(
      { error: 'MISCONFIGURED', message: 'Konfigurasi layanan autentikasi belum lengkap.' },
      500
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Payload must be object');
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'INVALID_JSON', message: 'Format permintaan tidak valid.' }, 400);
  }

  const action = typeof payload.action === 'string' ? payload.action : 'login';

  if (action === 'login') return await handleLogin(req, payload, deps);
  if (action === 'refresh_session') return await handleRefreshSession(payload, deps);
  if (action === 'bootstrap_first_admin') return await handleBootstrapFirstAdmin(req, payload, deps);
  if (action === 'admin_provision') return await handleAdminProvision(req, payload, deps);
  if (action === 'admin_reset_credential') return await handleAdminResetCredential(req, payload, deps);
  if (action === 'change_own_password') return await handleChangeOwnPassword(req, payload, deps);

  return jsonResponse({ error: 'UNSUPPORTED_ACTION', message: 'Aksi autentikasi tidak dikenal.' }, 400);
}
