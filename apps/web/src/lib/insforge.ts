import { sendWithAcx } from '@/lib/acx/acxClient';
import { getSyncCachedBrowserDeviceId } from '@/lib/deviceProfile';
import { shapeRecordsQueryForRole } from '@/lib/restRoleContract';
import { updateServerClockAnchor } from '@/lib/serverClock';
import type { AuthSession, UserRole } from '@/types/domain';

export const CLIENT_BUILD_VERSION = (import.meta.env.VITE_APP_BUILD_VERSION || '10.8.0').trim();

export function compareClientBuildVersions(actual: string, minimum: string): number {
  const parseTuple = (v: string): number[] | null => {
    const m = v.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
    if (!m) return null;
    return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  };
  const a = parseTuple(actual);
  const b = parseTuple(minimum);
  if (a && b) {
    for (let i = 0; i < 3; i += 1) {
      if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
    }
    return 0;
  }
  return actual.localeCompare(minimum);
}

const DEFAULT_STAGING_URL = 'https://fudiyc57.ap-southeast.insforge.app';

export const CANONICAL_PRODUCTION_SITE_URL = 'https://asesmen.sman1mlati.sch.id';
export const LEGACY_PRODUCTION_SITE_HOST = 'fudiyc57.insforge.site';
export const LEGACY_PRODUCTION_SITE_HOSTS = [
  'fudiyc57.insforge.site',
  'mlati-asesmen.insforge.site',
] as const;

export const INSFORGE_PUBLIC_CONFIG = {
  baseUrl: (import.meta.env.VITE_INSFORGE_URL || DEFAULT_STAGING_URL).replace(/\/$/, ''),
  anonKey: import.meta.env.VITE_INSFORGE_ANON_KEY || '',
} as const;

const inFlightReadRequests = new Map<string, Promise<unknown>>();
let cachedPublicConfig: { expiresAtMs: number; value: BackendPublicConfigStatus } | null = null;
let activeSyncCounter = 0;

export interface AuthRefreshBridge {
  // `role` is the ACTIVE application role of the live session (used only to shape REST reads to the role contract, F45/F46).
  getSessionSnapshot: () => { accessToken: string | null; refreshToken: string | null; deviceId?: string | null; role?: UserRole | null };
  /** Re-read the shared credential under the browser lock before a rotation. */
  synchronizeStoredCredential?: () => void;
  onRefreshed: (tokens: {
    accessToken: string;
    refreshToken?: string | null;
    accessTokenExpiresAt?: number | null;
  }) => void;
  onRefreshInvalidated: (reason: string) => void;
  onTransientFailure?: (reason: string) => void;
}

export type RefreshOutcome =
  | { status: 'refreshed'; accessToken: string; refreshToken: string | null; accessTokenExpiresAt: number | null }
  | { status: 'revoked'; message: string }
  | { status: 'transient'; message: string }
  | { status: 'no_refresh_token' };

export interface LoginRetryProgress {
  phase: 'REQUESTING' | 'BACKOFF_WAITING';
  attempt: number;
  maxAttempts: number;
  waitMs: number;
  message: string;
}

export type LoginOutcome =
  | { ok: true; session: AuthSession }
  | { ok: false; message: string; code: string; retryAfterSeconds?: number; transientBusy?: boolean };

const MAX_REFRESH_FOCUS_SUPPRESSION_MS = 2_500;
let authRefreshBridge: AuthRefreshBridge | null = null;
let inFlightTokenRefresh: Promise<RefreshOutcome> | null = null;
let inFlightRefreshStartedAtMs = 0;
const inFlightLogins = new Map<
  string,
  { credentialStamp: string; promise: Promise<LoginOutcome> }
>();

/** Decodes (WITHOUT verifying) the claims of a JWT. Used only for non-security decisions (expiry hints, request shaping). */
function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = `${normalized}${'='.repeat(padLen)}`;
    const nodeBuf = (
      globalThis as {
        Buffer?: { from(s: string, enc: string): { toString(enc: string): string } };
      }
    ).Buffer;
    const jsonStr =
      typeof atob === 'function'
        ? atob(padded)
        : nodeBuf
          ? nodeBuf.from(padded, 'base64').toString('utf8')
          : '';
    if (!jsonStr) return null;
    const parsed: unknown = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    // Non-JWT placeholder tokens in tests return null
    return null;
  }
}

export function decodeJwtExpMs(token: string | null | undefined): number | null {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
}

export function decodeJwtSessionId(token: string): string | null {
  const sessionId = decodeJwtPayload(token)?.sid;
  return typeof sessionId === 'string' ? sessionId : null;
}

const APP_ROLES: ReadonlySet<string> = new Set(['ADMIN', 'GURU', 'PENGAWAS', 'SISWA']);

/**
 * The application role the SERVER minted into the access token (`app_role`). Read from the very token a request carries, so it needs no
 * global state and cannot race with the provider that publishes the live-session bridge (a hard page load fires the first reads before
 * the provider's effect has run). Never used for authorization: the server re-derives the role from its own session.
 */
export function decodeJwtAppRole(token: string | null | undefined): UserRole | null {
  const role = decodeJwtPayload(token)?.app_role;
  return typeof role === 'string' && APP_ROLES.has(role) ? (role as UserRole) : null;
}

export function registerAuthSessionBridge(bridge: AuthRefreshBridge | null): () => void {
  authRefreshBridge = bridge;
  return () => {
    if (authRefreshBridge === bridge) {
      authRefreshBridge = null;
    }
  };
}

export function isAuthRefreshInFlight(): boolean {
  if (!inFlightTokenRefresh || inFlightRefreshStartedAtMs <= 0) return false;
  return Date.now() - inFlightRefreshStartedAtMs <= MAX_REFRESH_FOCUS_SUPPRESSION_MS;
}

function notifySyncActivity(delta: 1 | -1): void {
  activeSyncCounter = Math.max(0, activeSyncCounter + delta);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('mas:sync-activity', { detail: { syncing: activeSyncCounter > 0 } })
    );
  }
}

function notifyAuthExpiredIfNeeded(tr: { isAuthExpired: boolean; userMessage: string }): void {
  if (tr.isAuthExpired && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('mas:auth-expired', { detail: { message: tr.userMessage } })
    );
  }
}

function sameSessionAndRole(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = decodeJwtPayload(left);
  const b = decodeJwtPayload(right);
  return typeof a?.sid === 'string' && a.sid === b?.sid && a.sub === b.sub && a.app_role === b.app_role;
}

function resolveCurrentBearerToken(passedToken: string): string {
  const snap = authRefreshBridge?.getSessionSnapshot();
  if (!snap?.accessToken || snap.accessToken === passedToken) {
    return passedToken;
  }
  const passedExpMs = decodeJwtExpMs(passedToken);
  if (sameSessionAndRole(passedToken, snap.accessToken) && passedExpMs !== null && Date.now() >= passedExpMs - 15_000) {
    return snap.accessToken;
  }
  return passedToken || snap.accessToken;
}

async function performSingleRefreshRequest(refreshToken: string, deviceId?: string | null): Promise<RefreshOutcome> {
  const requestId = deviceId && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : null;
  const timeout = () => AbortSignal.timeout(requestId ? 6_000 : 12_000);
  const refreshPayload = { refresh_token: refreshToken, ...(requestId ? { device_id: deviceId, refresh_request_id: requestId } : {}) };
  const tryDirectEndpoint = async (): Promise<Response | null> => {
    return fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/refresh?client_type=mobile`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(INSFORGE_PUBLIC_CONFIG.anonKey
          ? { Authorization: `Bearer ${INSFORGE_PUBLIC_CONFIG.anonKey}` }
          : {}),
      },
      signal: timeout(),
      body: JSON.stringify(refreshPayload),
    });
  };

  const tryEdgeFallback = async (): Promise<Response | null> => {
    return fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/auth-resolve-login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(INSFORGE_PUBLIC_CONFIG.anonKey
          ? { Authorization: `Bearer ${INSFORGE_PUBLIC_CONFIG.anonKey}` }
          : {}),
      },
      signal: timeout(),
      body: JSON.stringify({
        action: 'refresh_session',
        ...refreshPayload,
      }),
    });
  };

  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = await tryDirectEndpoint();
      if (res && (res.status === 404 || res.status === 405 || res.status === 501)) {
        res = await tryEdgeFallback();
      }
    } catch {
      res = null;
    }

    if (attempt === 0 && requestId && (!res || res.status === 502 || res.status === 504)) {
      // The school-local server can recover once for this same device and request ID.
      continue;
    }
    break;
  }

  if (!res || res.status === 429 || res.status >= 500) {
    return {
      status: 'transient',
      message: 'Koneksi pembaruan sesi terganggu sementara. Sesi lokal tetap dipertahankan.',
    };
  }

  const body = (await res.json().catch(() => ({}))) as {
    accessToken?: string;
    refreshToken?: string;
    refresh_token?: string;
    message?: string;
    error?: string;
    code?: string;
  };

  if (res.ok && typeof body.accessToken === 'string' && body.accessToken.trim()) {
    const accessToken = body.accessToken.trim();
    const nextRefresh =
      typeof body.refreshToken === 'string' && body.refreshToken.trim()
        ? body.refreshToken.trim()
        : typeof body.refresh_token === 'string' && body.refresh_token.trim()
          ? body.refresh_token.trim()
          : refreshToken;
    return {
      status: 'refreshed',
      accessToken,
      refreshToken: nextRefresh,
      accessTokenExpiresAt: decodeJwtExpMs(accessToken),
    };
  }

  if (res.status === 401 && ['INVALID_REFRESH_TOKEN', 'REFRESH_TOKEN_EXPIRED', 'REFRESH_TOKEN_REPLAY_DETECTED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'SESSION_FENCED_OR_REVOKED', 'ACCOUNT_DISABLED_OR_LOCKED', 'USER_DISABLED', 'ACCOUNT_LOCKED'].includes(String(body.error || body.code || ''))) {
    return {
      status: 'revoked',
      message:
        'Sesi masuk Anda telah berakhir. Masuk kembali untuk melanjutkan.',
    };
  }

  return {
    status: 'transient',
    message: body.message || 'Server pembaruan sesi belum merespons.',
  };
}

async function refreshSessionDetailed(): Promise<RefreshOutcome> {
  if (inFlightTokenRefresh) {
    return inFlightTokenRefresh;
  }

  const snap = authRefreshBridge?.getSessionSnapshot();
  const refreshToken = snap?.refreshToken?.trim() || '';
  if (!refreshToken) {
    return { status: 'no_refresh_token' };
  }

  inFlightRefreshStartedAtMs = Date.now();
  const bridge = authRefreshBridge;
  const changed: RefreshOutcome = { status: 'transient', message: 'Sesi berubah. Buka kembali halaman dari akun yang aktif.' };
  const rotate = async (): Promise<RefreshOutcome> => {
    bridge?.synchronizeStoredCredential?.();
    const latest = bridge?.getSessionSnapshot();
    if (bridge !== authRefreshBridge || !sameSessionAndRole(snap?.accessToken, latest?.accessToken)) return changed;
    if (latest?.refreshToken !== refreshToken && latest?.accessToken) {
      return { status: 'refreshed', accessToken: latest.accessToken, refreshToken: latest.refreshToken, accessTokenExpiresAt: decodeJwtExpMs(latest.accessToken) };
    }
    const outcome = await performSingleRefreshRequest(refreshToken, latest?.deviceId);
    if (bridge !== authRefreshBridge || bridge?.getSessionSnapshot().refreshToken !== refreshToken) return changed;
    if (outcome.status === 'refreshed') {
      authRefreshBridge?.onRefreshed({
        accessToken: outcome.accessToken,
        refreshToken: outcome.refreshToken,
        accessTokenExpiresAt: outcome.accessTokenExpiresAt,
      });
    } else if (outcome.status === 'revoked') {
      if (authRefreshBridge) {
        authRefreshBridge.onRefreshInvalidated(outcome.message);
      } else {
        notifyAuthExpiredIfNeeded({ isAuthExpired: true, userMessage: outcome.message });
      }
    } else if (outcome.status === 'transient') {
      authRefreshBridge?.onTransientFailure?.(outcome.message);
    }
    return outcome;
  };
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const pending = Promise.resolve(locks ? locks.request('mas-v4-session-refresh', rotate) : rotate()).finally(() => {
    if (inFlightTokenRefresh === pending) {
      inFlightTokenRefresh = null;
      inFlightRefreshStartedAtMs = 0;
    }
  });

  inFlightTokenRefresh = pending;
  return pending;
}

export async function refreshAccessTokenSingleFlight(): Promise<string | null> {
  const outcome = await refreshSessionDetailed();
  return outcome.status === 'refreshed' ? outcome.accessToken : null;
}

export async function fetchWithSingleFlightAuthRetry(
  passedToken: string,
  performFetch: (bearerToken: string) => Promise<Response>,
  options?: { transientRetries?: number }
): Promise<{ res: Response; refreshOutcome: RefreshOutcome | null }> {
  const tokenUsed = resolveCurrentBearerToken(passedToken);
  const maxAttempts = Math.max(1, options?.transientRetries ?? 1);

  const runAttempt = async (bearer: string): Promise<Response> => {
    let lastRes: Response | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        lastRes = await performFetch(bearer);
      } catch (err) {
        const tr = translateInsforgeError(
          0,
          err instanceof Error ? err.message : 'Network error',
          'NETWORK_ERROR'
        );
        throw new InsforgeApiError({ status: 0, code: 'NETWORK_ERROR', ...tr });
      }
      if (
        (lastRes.status === 429 ||
          lastRes.status === 502 ||
          lastRes.status === 503 ||
          lastRes.status === 504) &&
        attempt + 1 < maxAttempts
      ) {
        await new Promise((r) => setTimeout(r, computeTransientRetryDelayMs(attempt, lastRes)));
        continue;
      }
      break;
    }
    if (!lastRes) {
      const tr = translateInsforgeError(0, 'Network error', 'NETWORK_ERROR');
      throw new InsforgeApiError({ status: 0, code: 'NETWORK_ERROR', ...tr });
    }
    return lastRes;
  };

  let res = await runAttempt(tokenUsed);
  if (res.status !== 401) {
    return { res, refreshOutcome: null };
  }

  const latestSnap = authRefreshBridge?.getSessionSnapshot();
  if (latestSnap?.accessToken && !sameSessionAndRole(tokenUsed, latestSnap.accessToken)) {
    return { res, refreshOutcome: { status: 'transient', message: 'Akun aktif berubah. Buka kembali halaman.' } };
  }
  if (latestSnap?.accessToken && latestSnap.accessToken !== tokenUsed) {
    res = await runAttempt(latestSnap.accessToken);
    return { res, refreshOutcome: null };
  }

  const refreshOutcome = await refreshSessionDetailed();
  if (refreshOutcome.status === 'refreshed') {
    res = await runAttempt(refreshOutcome.accessToken);
    return { res, refreshOutcome };
  }

  return { res, refreshOutcome };
}

function coalesceRead<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const existing = inFlightReadRequests.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const pending = fetcher().finally(() => {
    if (inFlightReadRequests.get(key) === pending) {
      inFlightReadRequests.delete(key);
    }
  });
  inFlightReadRequests.set(key, pending);
  return pending;
}

/** Clears all coalesced in-flight read promises on logout or account switch. */
export function clearInFlightReadRequests(): void {
  inFlightReadRequests.clear();
}

function parseRetryAfterMs(res: Response, body?: Record<string, unknown> | null): number | null {
  const bodyRetrySec =
    body && typeof body.retry_after_seconds === 'number' && Number.isFinite(body.retry_after_seconds)
      ? body.retry_after_seconds
      : null;
  if (bodyRetrySec !== null && bodyRetrySec > 0) {
    return Math.min(600_000, Math.round(bodyRetrySec * 1000));
  }
  const raw = res.headers?.get?.('retry-after')?.trim();
  if (!raw) return null;
  const sec = Number.parseFloat(raw);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(600_000, Math.round(sec * 1000));
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(600_000, delta);
  }
  return null;
}

function computeTransientRetryDelayMs(
  attemptIdx: number,
  res: Response | null,
  options?: { body?: Record<string, unknown> | null; windows?: Array<[number, number]>; maxCapMs?: number }
): number {
  const retryAfter = res ? parseRetryAfterMs(res, options?.body ?? null) : null;
  const windows: Array<[number, number]> = options?.windows ?? [
    [250, 600],
    [600, 1300],
    [1300, 2500],
  ];
  const [minMs, maxMs] = windows[Math.min(attemptIdx, windows.length - 1)]!;
  const jitter = minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
  const cap = options?.maxCapMs ?? 4000;
  return retryAfter ? Math.min(cap, Math.max(jitter, retryAfter)) : jitter;
}

export interface BackendPublicConfigStatus {
  reachable: boolean;
  disableSignup: boolean | null;
  passwordMinLength: number | null;
  requireNumber: boolean | null;
  minClientBuild?: string | null;
  serverBuildVersion?: string | null;
  capabilities?: Record<string, boolean>;
  checkedAtIso: string;
  errorMessage?: string;
}

export class InsforgeApiError extends Error {
  status: number;
  code: string;
  userMessage: string;
  recoveryHint: string;
  isAuthExpired: boolean;

  constructor(args: {
    status: number;
    code: string;
    userMessage: string;
    recoveryHint: string;
    isAuthExpired: boolean;
    raw?: string;
  }) {
    super(args.raw || args.userMessage);
    this.status = args.status;
    this.code = args.code;
    this.userMessage = args.userMessage;
    this.recoveryHint = args.recoveryHint;
    this.isAuthExpired = args.isAuthExpired;
  }
}

export function translateInsforgeError(status: number, rawMessage: string, code = ''): {
  userMessage: string;
  recoveryHint: string;
  isAuthExpired: boolean;
} {
  const lower = rawMessage.toLowerCase();
  if (status === 426 || code === 'CLIENT_BUILD_OUTDATED') {
    return {
      userMessage:
        rawMessage && rawMessage !== 'HTTP 426'
          ? rawMessage
          : 'Versi aplikasi peramban Anda sudah usang untuk memulai ujian.',
      recoveryHint:
        'Muat ulang halaman (Refresh) untuk memperbarui aplikasi sebelum memulai ujian resmi.',
      isAuthExpired: false,
    };
  }
  if (code === 'NETWORK_NOT_ALLOWED') {
    return {
      userMessage:
        rawMessage && rawMessage !== 'HTTP 403'
          ? rawMessage
          : 'Akses ujian hanya diizinkan dari jaringan resmi sekolah.',
      recoveryHint:
        'Hubungkan perangkat ke jaringan lokal atau Wi-Fi resmi ruang ujian sekolah lalu muat ulang halaman.',
      isAuthExpired: false,
    };
  }
  if (status === 403 && (lower.includes('csrf') || code.startsWith('CSRF_'))) {
    return {
      userMessage: 'Permintaan ditolak oleh pemeriksaan keamanan peramban.',
      recoveryHint:
        'Muat ulang halaman (Ctrl+F5) lalu coba lagi. Jika masih berulang, hubungi Pengawas atau Administrator sekolah.',
      isAuthExpired: false,
    };
  }
  if (status === 403) {
    return {
      userMessage:
        rawMessage && rawMessage !== 'HTTP 403'
          ? rawMessage
          : 'Akses ditolak karena di luar penugasan atau kewenangan akun Anda.',
      recoveryHint:
        'Akun Anda tetap masuk. Pastikan Anda hanya membuka data atau fitur sesuai peran aktif Anda.',
      isAuthExpired: false,
    };
  }
  if (
    status === 401 ||
    lower.includes('jwt expired') ||
    lower.includes('token expired') ||
    lower.includes('invalid jwt') ||
    lower.includes('unauthorized')
  ) {
    return {
      userMessage: 'Sesi masuk Anda telah habis atau tidak berlaku lagi.',
      recoveryHint: 'Silakan masuk ulang menggunakan identitas dan kata sandi Anda (jawaban tersimpan di perangkat tetap aman).',
      isAuthExpired: true,
    };
  }
  if (lower.includes('token sesi ujian tidak sesuai')) {
    return {
      userMessage: 'Kode Masuk Ujian (Token Sesi) tidak cocok dengan sesi aktif.',
      recoveryHint: 'Periksa kembali huruf/angka Kode Masuk Ujian yang dituliskan Pengawas Ruang di papan tulis.',
      isAuthExpired: false,
    };
  }
  if (code === 'CONCURRENCY_CONFLICT' || lower.includes('concurrency_conflict') || lower.includes('telah diubah oleh pengguna atau sesi lain')) {
    return {
      userMessage: 'Data baru saja diperbarui oleh pengguna atau sesi lain.',
      recoveryHint: 'Muat ulang data terbaru sebelum menyimpan perubahan Anda agar tidak menimpa pembaruan lain.',
      isAuthExpired: false,
    };
  }
  if (code === 'ENTRY_TOKEN_RATE_LIMITED' || (status === 429 && lower.includes('token sesi'))) {
    return {
      userMessage: rawMessage || 'Terlalu banyak percobaan Kode Masuk Ujian yang salah.',
      recoveryHint: 'Tunggu sebentar sesuai petunjuk layar, lalu periksa kembali Kode Masuk Ujian yang dibacakan Pengawas Ruang.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('bersifat ambigu') || lower.includes('penempatan peserta ganda/ambigu')) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Hubungi Pengawas Ruang atau Administrator sekolah untuk memeriksa konfigurasi sesi Anda.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('persiapan (check-in) dibuka mulai pukul') || lower.includes('ujian resmi belum dibuka')) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Tunggu hingga jadwal resmi tiba sesuai jam server sekolah (WIB), lalu tekan tombol muat ulang atau coba kembali.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('waktu jadwal sesi ujian ini telah berakhir')) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Percobaan baru tidak dapat dimulai setelah jam akhir sesi resmi. Hubungi Pengawas atau Panitia Ujian untuk arahan lebih lanjut.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('masih memiliki ujian resmi lain')) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Selesaikan atau kumpulkan ujian resmi yang masih berlangsung terlebih dahulu sebelum memulai sesi berikutnya.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('baru saja diubah oleh administrator lain')) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Tutup dialog, tekan Muat Ulang untuk melihat data terbaru, lalu ulangi perubahan bila masih diperlukan.',
      isAuthExpired: false,
    };
  }
  if (
    lower.includes('tidak dijadwalkan mengikuti sesi') ||
    lower.includes('tidak sesuai jadwal resmi kelas') ||
    lower.includes('bukan paket sah untuk kelas') ||
    lower.includes('bentrok jam pelaksanaan') ||
    lower.includes('belum memiliki pengawas aktif') ||
    lower.includes('sudah memiliki riwayat percobaan atau hasil ujian') ||
    lower.includes('alasan perubahan penempatan wajib diisi')
  ) {
    return {
      userMessage: rawMessage,
      recoveryHint: 'Periksa kembali kesesuaian jadwal resmi kelas, kapasitas ruang, dan kelengkapan data sebelum menyimpan.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('token tidak cocok') || lower.includes('kedaluwarsa')) {
    return {
      userMessage: 'Kode 6 angka tidak cocok atau masa berlakunya sudah habis.',
      recoveryHint: 'Minta Pengawas Ruang untuk membacakan kode 6 angka yang baru.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('sesi ujian tidak ditemukan') || lower.includes('belum aktif')) {
    return {
      userMessage: 'Sesi ujian belum dibuka atau tidak ditemukan.',
      recoveryHint: 'Tunggu Pengawas mengaktifkan sesi di ruang Anda lalu tekan tombol muat ulang.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('tidak terdaftar aktif')) {
    return {
      userMessage: 'Akun Anda belum terdaftar aktif pada sesi atau paket ujian ini.',
      recoveryHint: 'Lapor ke Pengawas Ruang agar memeriksa daftar peserta dan paket soal Anda.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('jatah 3 token pelanggaran')) {
    return {
      userMessage: 'Batas maksimal 3 kali Kode Buka Blokir telah terpakai.',
      recoveryHint: 'Hubungi Pengawas Ruang atau Administrator sekolah untuk bantuan lebih lanjut.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('sudah berstatus selesai')) {
    return {
      userMessage: 'Peserta sudah menyelesaikan ujian (status SELESAI).',
      recoveryHint: 'Pengawas tidak dapat mereset hasil yang sudah selesai; hanya Administrator sekolah yang memiliki kewenangan tersebut.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('tidak sedang diblokir')) {
    return {
      userMessage: 'Peserta saat ini tidak sedang dalam status terblokir.',
      recoveryHint: 'Muat ulang daftar peserta untuk melihat status terbaru dari server.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('gunakan token pelanggaran') || lower.includes('gunakan tujuan reentry')) {
    return {
      userMessage: 'Jenis kode pengawas tidak sesuai dengan kondisi kunci peserta saat ini.',
      recoveryHint: 'Muat ulang status peserta lalu gunakan tombol kode yang disarankan sistem.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('akses ditolak')) {
    return {
      userMessage: 'Akses ditolak karena di luar penugasan atau kewenangan akun Anda.',
      recoveryHint: 'Pastikan Anda hanya membuka ruang, sesi, atau peserta yang ditugaskan kepada Anda.',
      isAuthExpired: false,
    };
  }
  if (lower.includes('akses soal ditahan') || lower.includes('melewati masa toleransi')) {
    return {
      userMessage: 'Layar ujian sedang dikunci sementara menunggu verifikasi Pengawas Ruang.',
      recoveryHint: 'Masukkan kode 6 angka dari Pengawas Ruang di kolom pembuka kunci.',
      isAuthExpired: false,
    };
  }
  if (code === '23505' || lower.includes('duplicate key') || lower.includes('unique constraint')) {
    return {
      userMessage: 'Kode identitas, NIS, username, atau pasangan data tersebut sudah terdaftar.',
      recoveryHint: 'Periksa kembali agar ID, NIS, username, atau penugasan tidak duplikat dengan data yang sudah ada.',
      isAuthExpired: false,
    };
  }
  if (code === '23503' || lower.includes('foreign key constraint')) {
    return {
      userMessage: 'Data masih terhubung dengan jadwal sesi, peserta, atau catatan riwayat ujian lain.',
      recoveryHint: 'Gunakan status NONAKTIF atau lepaskan keterkaitan yang aktif terlebih dahulu alih-alih menghapus data.',
      isAuthExpired: false,
    };
  }
  if (code === '23514' || lower.includes('check constraint')) {
    return {
      userMessage: 'Isian data melampaui rentang atau format yang diizinkan aturan sekolah.',
      recoveryHint: 'Pastikan kapasitas >= 0, durasi 1–600 menit, jam selesai >= jam mulai, dan kolom wajib terisi.',
      isAuthExpired: false,
    };
  }
  if (status === 0 || lower.includes('failed to fetch') || lower.includes('network')) {
    return {
      userMessage: 'Koneksi ke server sekolah sedang terputus sementara.',
      recoveryHint: 'Jangan panik, jawaban Anda tetap tersimpan di perangkat dan akan dikirim ulang saat internet kembali.',
      isAuthExpired: false,
    };
  }
  return {
    userMessage: rawMessage || `Permintaan server gagal (${code || status}).`,
    recoveryHint: 'Tunggu beberapa detik lalu coba ulangi kembali atau lapor ke Pengawas Ruang.',
    isAuthExpired: false,
  };
}

function extractErrorFromBody(body: unknown, status: number): { rawMsg: string; code: string } {
  const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const rawMsg =
    (obj && typeof obj.message === 'string' && obj.message) ||
    (obj && typeof obj.error === 'string' && obj.error) ||
    `HTTP ${status}`;
  const code =
    (obj && typeof obj.code === 'string' && obj.code) ||
    (obj && typeof obj.error === 'string' && obj.error) ||
    `HTTP_${status}`;
  return { rawMsg, code };
}

export function throwApiErrorFromResponse(
  res: Response,
  body: unknown,
  refreshOutcome: RefreshOutcome | null
): never {
  if (refreshOutcome?.status === 'transient') {
    throw new InsforgeApiError({
      status: 503,
      code: 'AUTH_REFRESH_TRANSIENT',
      userMessage: refreshOutcome.message,
      recoveryHint: 'Koneksi ke server sekolah terganggu sementara. Anda tetap berada di sesi aktif.',
      isAuthExpired: false,
      raw: refreshOutcome.message,
    });
  }

  const { rawMsg, code } = extractErrorFromBody(body, res.status);
  const tr = translateInsforgeError(res.status, rawMsg, code);
  if (tr.isAuthExpired) {
    if (refreshOutcome?.status === 'no_refresh_token' || !authRefreshBridge) {
      if (authRefreshBridge && res.status === 401) {
        authRefreshBridge.onRefreshInvalidated(tr.userMessage);
      } else {
        notifyAuthExpiredIfNeeded(tr);
      }
    }
  }
  throw new InsforgeApiError({ status: res.status, code, ...tr, raw: rawMsg });
}

export async function callInsforgeRpc<T>(
  rpcName: string,
  accessToken: string,
  payload: Record<string, unknown> = {},
  options?: { keepalive?: boolean }
): Promise<T> {
  const serializedBody = JSON.stringify(payload);
  const canKeepalive = Boolean(options?.keepalive && serializedBody.length < 60_000);
  const maxAttempts = canKeepalive
    ? 1
    : rpcName === 'rpc_fetch_realtime_events'
      ? 1
      : rpcName === 'rpc_save_answer_batch' || rpcName === 'rpc_submit_exam_attempt'
        ? 4
        : 3;
  const trackSync = rpcName !== 'rpc_fetch_realtime_events';
  if (trackSync) notifySyncActivity(1);
  try {
    // SL6A ACX: confirmed staff scopes add X-Action-Confirmed + a deterministic Idempotency-Key; a server 428
    // challenge outside a scope is answered through the confirmation host (Cancel => no request is re-sent).
    const { res, refreshOutcome, body: rawBody } = await sendWithAcx(
      { kind: 'RPC', method: 'POST', target: rpcName },
      serializedBody,
      async (acxHeaders) => {
        const out = await fetchWithSingleFlightAuthRetry(
          accessToken,
          (bearer) =>
            fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/database/rpc/${rpcName}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${bearer}`,
                'X-Client-Build': CLIENT_BUILD_VERSION,
                ...acxHeaders,
              },
              signal: AbortSignal.timeout(20_000),
              body: serializedBody,
              ...(canKeepalive ? { keepalive: true } : {}),
            }),
          { transientRetries: maxAttempts }
        );
        const parsed = (await out.res.json().catch(() => null)) as Record<string, unknown> | null;
        return { ...out, status: out.res.status, body: parsed, readBody: async () => parsed };
      }
    );

    const body = rawBody;
    if (body && typeof body.server_now === 'string') {
      updateServerClockAnchor(body.server_now);
    }

    if (!res.ok) {
      throwApiErrorFromResponse(res, body, refreshOutcome);
    }

    return body as T;
  } finally {
    if (trackSync) notifySyncActivity(-1);
  }
}

/**
 * Role used to shape a REST read (F45/F46): the `app_role` claim of the token the request carries; the live-session bridge is only the
 * fallback for tokens that are not JWTs (isolated unit tests, synthetic previews). null = unknown = request left unchanged.
 */
function roleForRequest(accessToken: string): UserRole | null {
  return decodeJwtAppRole(accessToken) ?? authRefreshBridge?.getSessionSnapshot().role ?? null;
}

export async function queryInsforgeRecords<T>(
  rawTableAndQuery: string,
  accessToken: string
): Promise<T[]> {
  const tableAndQuery = shapeRecordsQueryForRole(rawTableAndQuery, roleForRequest(accessToken));
  return coalesceRead(`GET:records:${tableAndQuery}:${accessToken}`, async () => {
    notifySyncActivity(1);
    try {
      const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(
        accessToken,
        (bearer) =>
          fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/database/records/${tableAndQuery}`, {
            method: 'GET',
            signal: AbortSignal.timeout(15_000),
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${bearer}`,
            },
          })
      );

      const body = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        throwApiErrorFromResponse(res, body, refreshOutcome);
      }

      return Array.isArray(body) ? (body as T[]) : [];
    } finally {
      notifySyncActivity(-1);
    }
  });
}

function parseExactContentRangeTotal(headerValue: string | null, fallbackLen: number): number {
  if (!headerValue) return fallbackLen;
  const slashIdx = headerValue.lastIndexOf('/');
  if (slashIdx < 0) return fallbackLen;
  const rawTotal = headerValue.slice(slashIdx + 1).trim();
  if (!rawTotal || rawTotal === '*') return fallbackLen;
  const parsed = Number.parseInt(rawTotal, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackLen;
}

export async function queryInsforgeRecordsWithCount<T>(
  rawTableAndQuery: string,
  accessToken: string
): Promise<{ rows: T[]; totalCount: number }> {
  const tableAndQuery = shapeRecordsQueryForRole(rawTableAndQuery, roleForRequest(accessToken));
  return coalesceRead(`GET:records-count:${tableAndQuery}:${accessToken}`, async () => {
    notifySyncActivity(1);
    try {
      const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(
        accessToken,
        (bearer) =>
          fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/database/records/${tableAndQuery}`, {
            method: 'GET',
            signal: AbortSignal.timeout(15_000),
            headers: {
              Accept: 'application/json',
              Prefer: 'count=exact',
              Authorization: `Bearer ${bearer}`,
            },
          })
      );

      const body = (await res.json().catch(() => null)) as unknown;
      if (!res.ok) {
        throwApiErrorFromResponse(res, body, refreshOutcome);
      }

      const rows = Array.isArray(body) ? (body as T[]) : [];
      const totalCount = parseExactContentRangeTotal(res.headers.get('content-range'), rows.length);
      return { rows, totalCount };
    } finally {
      notifySyncActivity(-1);
    }
  });
}

/**
 * Fetches all matching records across PostgREST pages (`limit=500`) so large cohorts (150–2,000+ rows)
 * never hit server max-rows caps. Strip `limit`/`offset` from `tableAndQuery` before passing.
 */
export async function fetchAllInsforgeRecords<T>(
  tableAndQuery: string,
  accessToken: string,
  pageSize = 500
): Promise<T[]> {
  const all: T[] = [];
  const sep = tableAndQuery.includes('?') ? '&' : '?';
  let offset = 0;

  while (true) {
    const pageRows = await queryInsforgeRecords<T>(
      `${tableAndQuery}${sep}limit=${pageSize}&offset=${offset}`,
      accessToken
    );
    all.push(...pageRows);
    if (pageRows.length < pageSize) break;
    offset += pageSize;
  }

  return all;
}

export async function mutateInsforgeRecords<T>(
  pathAndQuery: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  accessToken: string,
  payload?: unknown,
  options?: { prefer?: string; expectedUpdatedAt?: string | null }
): Promise<T[]> {
  const serializedPayload = payload !== undefined ? JSON.stringify(payload) : '';
  const tableName = pathAndQuery.split('?')[0] ?? pathAndQuery;
  const { res, refreshOutcome, body } = await sendWithAcx(
    {
      kind: 'REST',
      method,
      target: tableName,
      ...(Array.isArray(payload) ? { rowCount: payload.length } : {}),
    },
    `${pathAndQuery}\n${serializedPayload}`,
    async (acxHeaders) => {
      const out = await fetchWithSingleFlightAuthRetry(
        accessToken,
        (bearer) =>
          fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/database/records/${pathAndQuery}`, {
            method,
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              Prefer: options?.prefer ?? 'return=representation',
              Authorization: `Bearer ${bearer}`,
              ...(method === 'PATCH' && options?.expectedUpdatedAt
                ? { 'X-Expected-Updated-At': options.expectedUpdatedAt }
                : {}),
              ...acxHeaders,
            },
            ...(payload !== undefined ? { body: serializedPayload } : {}),
          })
      );
      const text = await out.res.text().catch(() => '');
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      return { ...out, status: out.res.status, body: parsed, readBody: async () => parsed };
    }
  );

  if (!res.ok) {
    throwApiErrorFromResponse(res, body, refreshOutcome);
  }

  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === 'object') return [body as T];
  return [];
}

export async function callAuthResolveEdge<T>(
  accessToken: string,
  payload: Record<string, unknown>
): Promise<T> {
  notifySyncActivity(1);
  try {
    const serialized = JSON.stringify(payload);
    const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(
      accessToken,
      (bearer) =>
        fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/auth-resolve-login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: serialized,
        })
    );

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throwApiErrorFromResponse(res, data, refreshOutcome);
    }
    return data as T;
  } finally {
    notifySyncActivity(-1);
  }
}

export interface MyAuthContextResponse {
  user_id: string;
  has_role: boolean;
  role: 'SISWA' | 'GURU' | 'PENGAWAS' | 'ADMIN' | null;
  linked_entity_id?: string | null;
  display_name?: string | null;
  must_change_password: boolean;
  credential_state: string;
  is_teacher?: boolean;
  is_proctor?: boolean;
  assigned_mapel?: string[];
}

export async function fetchMyAuthContext(accessToken: string): Promise<MyAuthContextResponse> {
  return coalesceRead(`RPC:auth-context:${accessToken}`, () =>
    callInsforgeRpc<MyAuthContextResponse>('rpc_get_my_auth_context', accessToken, {})
  );
}

export interface SwitchStaffRoleResponse {
  switched: boolean;
  user_id?: string;
  userId?: string;
  role: 'GURU' | 'PENGAWAS';
  linked_entity_id?: string;
  linkedEntityId?: string;
  is_teacher?: boolean;
  isTeacher?: boolean;
  is_proctor?: boolean;
  isProctor?: boolean;
  assigned_mapel?: string[];
  assignedMapel?: string[];
  accessToken?: string;
  sessionId?: string;
  sessionVersion?: number;
  authVersion?: number;
}

export async function switchMyStaffRoleViaInsforge(
  accessToken: string,
  targetRole: 'GURU' | 'PENGAWAS'
): Promise<SwitchStaffRoleResponse> {
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/staff/switch-role`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ target_role: targetRole }),
    })
  );

  if (res.status === 404 || res.status === 405 || res.status === 501) {
    return callInsforgeRpc<SwitchStaffRoleResponse>('rpc_switch_my_staff_role', accessToken, {
      p_target_role: targetRole,
    });
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (
    res.ok &&
    typeof data.accessToken !== 'string' &&
    data.switched !== true &&
    typeof data.role !== 'string'
  ) {
    return callInsforgeRpc<SwitchStaffRoleResponse>('rpc_switch_my_staff_role', accessToken, {
      p_target_role: targetRole,
    });
  }
  if (!res.ok) {
    throwApiErrorFromResponse(res, data, refreshOutcome);
  }
  return {
    switched: true,
    user_id: typeof data.userId === 'string' ? data.userId : (data.user_id as string | undefined),
    userId: typeof data.userId === 'string' ? data.userId : undefined,
    role: ((data.role as 'GURU' | 'PENGAWAS') ?? targetRole),
    linked_entity_id:
      typeof data.linkedEntityId === 'string'
        ? data.linkedEntityId
        : (data.linked_entity_id as string | undefined),
    is_teacher: typeof data.isTeacher === 'boolean' ? data.isTeacher : (data.is_teacher as boolean | undefined),
    is_proctor: typeof data.isProctor === 'boolean' ? data.isProctor : (data.is_proctor as boolean | undefined),
    assigned_mapel: Array.isArray(data.assignedMapel)
      ? (data.assignedMapel as string[])
      : (data.assigned_mapel as string[] | undefined),
    accessToken: typeof data.accessToken === 'string' ? data.accessToken : undefined,
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : undefined,
    sessionVersion: typeof data.sessionVersion === 'number' ? data.sessionVersion : undefined,
    authVersion: typeof data.authVersion === 'number' ? data.authVersion : undefined,
  };
}

export async function probeInsforgePublicConfig(): Promise<BackendPublicConfigStatus> {
  if (cachedPublicConfig && cachedPublicConfig.expiresAtMs > Date.now() && cachedPublicConfig.value.reachable) {
    return cachedPublicConfig.value;
  }
  return coalesceRead('GET:auth-public-config', async () => {
    try {
      const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/public-config`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return {
          reachable: false,
          disableSignup: null,
          passwordMinLength: null,
          requireNumber: null,
          checkedAtIso: new Date().toISOString(),
          errorMessage: `Server merespons status HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as {
        disableSignup?: boolean;
        passwordMinLength?: number;
        requireNumber?: boolean;
        minClientBuild?: string | null;
        serverBuildVersion?: string | null;
        capabilities?: Record<string, boolean>;
      };
      const value: BackendPublicConfigStatus = {
        reachable: true,
        disableSignup: Boolean(data.disableSignup),
        passwordMinLength: typeof data.passwordMinLength === 'number' ? data.passwordMinLength : null,
        requireNumber: typeof data.requireNumber === 'boolean' ? data.requireNumber : null,
        minClientBuild: typeof data.minClientBuild === 'string' && data.minClientBuild.trim() ? data.minClientBuild.trim() : null,
        serverBuildVersion: typeof data.serverBuildVersion === 'string' && data.serverBuildVersion.trim() ? data.serverBuildVersion.trim() : null,
        capabilities: data.capabilities && typeof data.capabilities === 'object' ? data.capabilities : undefined,
        checkedAtIso: new Date().toISOString(),
      };
      cachedPublicConfig = { expiresAtMs: Date.now() + 15_000, value };
      return value;
    } catch {
      return {
        reachable: false,
        disableSignup: null,
        passwordMinLength: null,
        requireNumber: null,
        checkedAtIso: new Date().toISOString(),
        errorMessage:
          'Tidak dapat menghubungi server ujian sekolah dari browser saat ini. Periksa koneksi internet Anda lalu muat ulang halaman.',
      };
    }
  });
}

export interface LiveLoginParams {
  identifier: string;
  password: string;
  roleHint: 'SISWA' | 'STUDENT' | 'GURU' | 'TEACHER' | 'PENGAWAS' | 'ADMIN' | 'STAFF';
  studentMode?: 'OFFICIAL' | 'PRACTICE';
  pendingSessionToken?: string | null;
  /** SL6 F08: one-time supervised device-transfer ticket issued by the Pengawas Ruang / Admin. */
  transferTicket?: string | null;
  onProgress?: (progress: LoginRetryProgress) => void;
}

function buildCredentialStamp(password: string): string {
  let acc = 2166136261;
  for (let i = 0; i < password.length; i += 1) {
    acc ^= password.charCodeAt(i);
    acc = Math.imul(acc, 16777619);
  }
  return `${password.length}:${acc >>> 0}`;
}

export async function loginViaInsforgeEdge(
  params: LiveLoginParams
): Promise<LoginOutcome> {
  const cleanIdent = params.identifier.trim();
  const dedupKey = `LOGIN:${params.roleHint}:${cleanIdent.toLowerCase()}`;
  const credentialStamp = buildCredentialStamp(params.password);
  const existingEntry = inFlightLogins.get(dedupKey);
  if (existingEntry) {
    if (existingEntry.credentialStamp === credentialStamp) {
      return existingEntry.promise;
    }
    return {
      ok: false,
      code: 'LOGIN_IN_PROGRESS',
      transientBusy: true,
      retryAfterSeconds: 2,
      message: 'Permintaan masuk untuk akun ini sedang berlangsung. Tunggu beberapa detik sebelum mencoba lagi.',
    };
  }

  const runLogin = async (): Promise<LoginOutcome> => {
    try {
      let res: Response | null = null;
      const maxAttempts = 5;
      const loginBackoffWindows: Array<[number, number]> = [
        [300, 850],
        [900, 1900],
        [1800, 3600],
        [3200, 5800],
      ];

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        params.onProgress?.({
          phase: 'REQUESTING',
          attempt: attempt + 1,
          maxAttempts,
          waitMs: 0,
          message: attempt === 0 ? 'Menghubungkan ke server autentikasi...' : `Mencoba masuk ulang (${attempt + 1}/${maxAttempts})...`,
        });
        try {
          const timeoutController =
            typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timeoutId = timeoutController
            ? window.setTimeout(() => timeoutController.abort(), 15_000)
            : null;
          try {
            res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/auth-resolve-login`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Client-Build': CLIENT_BUILD_VERSION,
                ...(INSFORGE_PUBLIC_CONFIG.anonKey
                  ? { Authorization: `Bearer ${INSFORGE_PUBLIC_CONFIG.anonKey}` }
                  : {}),
              },
              body: JSON.stringify({
                action: 'login',
                identifier: cleanIdent,
                password: params.password,
                role_hint: params.roleHint,
                device_id: getSyncCachedBrowserDeviceId(),
                ...(params.transferTicket ? { transfer_ticket: params.transferTicket } : {}),
              }),
              ...(timeoutController ? { signal: timeoutController.signal } : {}),
            });
          } finally {
            if (timeoutId !== null) window.clearTimeout(timeoutId);
          }
        } catch {
          if (attempt + 1 < maxAttempts) {
            const waitMs = computeTransientRetryDelayMs(attempt, null, {
              windows: loginBackoffWindows,
              maxCapMs: 12_000,
            });
            params.onProgress?.({
              phase: 'BACKOFF_WAITING',
              attempt: attempt + 1,
              maxAttempts,
              waitMs,
              message: `Koneksi antrean padat. Mencoba masuk otomatis (${attempt + 2}/${maxAttempts})...`,
            });
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          throw new Error('Network error');
        }

        if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
          const parsedBody = (await res
            .clone()
            .json()
            .catch(() => ({}))) as Record<string, unknown>;
          const retryAfterMs = parseRetryAfterMs(res, parsedBody);
          const errorCode = typeof parsedBody.error === 'string' ? parsedBody.error : '';
          const isExplicitCooldownLockout =
            res.status === 429 &&
            (errorCode === 'RATE_LIMITED' || (retryAfterMs !== null && retryAfterMs > 15_000));

          if (!isExplicitCooldownLockout && attempt + 1 < maxAttempts) {
            const waitMs = computeTransientRetryDelayMs(attempt, res, {
              body: parsedBody,
              windows: loginBackoffWindows,
              maxCapMs: 12_000,
            });
            params.onProgress?.({
              phase: 'BACKOFF_WAITING',
              attempt: attempt + 1,
              maxAttempts,
              waitMs,
              message: `Server autentikasi sedang padat melayani peserta lain. Mencoba masuk otomatis (${attempt + 2}/${maxAttempts})...`,
            });
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
        }
        break;
      }

      if (!res) {
        throw new Error('Empty login response');
      }

      const data = (await res.json().catch(() => ({}))) as {
        authenticated?: boolean;
        accessToken?: string;
        refreshToken?: string | null;
        retry_after_seconds?: number;
        session?: { deviceId?: string | null };
        user?: { id?: string; email_masked?: boolean };
        masProfile?: {
          role?: 'SISWA' | 'GURU' | 'PENGAWAS' | 'ADMIN';
          linked_entity_id?: string;
          display_name?: string;
          kelas?: string | null;
          credential_state?: string;
          must_change_password?: boolean;
          is_teacher?: boolean;
          is_proctor?: boolean;
          assigned_mapel?: string[];
        };
        error?: string;
        message?: string;
      };

      const retryAfterMsFinal = parseRetryAfterMs(res, data as Record<string, unknown>);
      const retryAfterSeconds =
        retryAfterMsFinal !== null ? Math.max(1, Math.ceil(retryAfterMsFinal / 1000)) : undefined;

      if (!res.ok || !data.authenticated || !data.masProfile?.role) {
        const transientBusy =
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          (res.status === 429 && data.error !== 'RATE_LIMITED' && (retryAfterMsFinal ?? 0) <= 15_000);
        return {
          ok: false,
          code: data.error || `HTTP_${res.status}`,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          transientBusy,
          message:
            data.message ||
            (transientBusy
              ? 'Server masuk sedang melayani banyak peserta secara bersamaan. Tunggu beberapa detik lalu tekan Masuk kembali.'
              : 'Identitas atau kata sandi tidak sesuai. Pastikan Anda mengetik sesuai kartu atau hubungi Pengawas.'),
        };
      }

      const resolvedRole: UserRole =
        data.masProfile.role === 'SISWA' && params.studentMode === 'PRACTICE'
          ? 'STUDENT_PORTAL'
          : data.masProfile.role;

      const accessToken = data.accessToken ?? null;

      return {
        ok: true,
        session: {
          mode: 'INSFORGE_LIVE',
          userId: data.user?.id || 'live-user',
          role: resolvedRole,
          linkedEntityId: data.masProfile.linked_entity_id || params.identifier,
          displayName: data.masProfile.display_name || params.identifier,
          kelas: data.masProfile.kelas ?? null,
          mustChangePassword: Boolean(data.masProfile.must_change_password),
          credentialState: data.masProfile.credential_state || 'ACTIVE',
          accessToken,
          refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : null,
          refreshDeviceId: data.session?.deviceId ?? null,
          accessTokenExpiresAt: decodeJwtExpMs(accessToken),
          emailMasked: Boolean(data.user?.email_masked),
          isSyntheticPreview: false,
          pendingSessionToken: params.pendingSessionToken ?? null,
          activeAttemptSelection: null,
          isTeacher: Boolean(data.masProfile.is_teacher),
          isProctor: Boolean(data.masProfile.is_proctor),
          assignedMapel: Array.isArray(data.masProfile.assigned_mapel) ? data.masProfile.assigned_mapel : [],
        },
      };
    } catch {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        transientBusy: true,
        retryAfterSeconds: 3,
        message:
          'Gagal terhubung ke server masuk sekolah. Periksa jaringan internet Anda lalu tekan tombol Masuk kembali.',
      };
    }
  };

  const pendingPromise = runLogin().finally(() => {
    const active = inFlightLogins.get(dedupKey);
    if (active && active.promise === pendingPromise) {
      inFlightLogins.delete(dedupKey);
    }
  });
  inFlightLogins.set(dedupKey, { credentialStamp, promise: pendingPromise });
  return pendingPromise;
}

/**
 * Releases the server-side single-active-session (SAS) lease held by THIS browser. Only a holder of the session's own
 * access token (verified signature) or refresh token can do this (`POST /api/auth/logout`), so it can never end somebody
 * else's session and is NOT a recovery bypass: a browser that cannot prove possession still needs the supervised transfer.
 * Used (1) by Keluar and (2) when a login succeeded on the server but the browser then fails before it could keep the
 * session (otherwise the student is locked out with ACTIVE_SESSION_EXISTS by their own half-finished login).
 * Never throws; resolves false when the release could not be confirmed.
 */
export async function releaseServerSession(
  session: { accessToken?: string | null; refreshToken?: string | null },
  timeoutMs = 4_000
): Promise<boolean> {
  const access = session.accessToken ?? null;
  const refresh = session.refreshToken ?? null;
  if (!access && !refresh) return true;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(access ? { Authorization: `Bearer ${access}` } : {}),
      },
      body: JSON.stringify(refresh ? { refresh_token: refresh } : {}),
      keepalive: true,
      ...(controller ? { signal: controller.signal } : {}),
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

export async function changeOwnPasswordViaInsforge(args: {
  accessToken: string;
  currentPassword: string;
  newPassword: string;
}): Promise<
  | {
      ok: true;
      accessToken: string;
      refreshToken: string | null;
      userId: string | null;
      mustChangePassword: false;
    }
  | { ok: false; code?: string; message: string }
> {
  notifySyncActivity(1);
  try {
    const sendRequest = async (bearer: string) =>
      fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/auth-resolve-login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({
          action: 'change_own_password',
          current_password: args.currentPassword,
          new_password: args.newPassword,
        }),
      });

    const initialBearer = resolveCurrentBearerToken(args.accessToken);
    let res = await sendRequest(initialBearer);
    let data = (await res.json().catch(() => ({}))) as {
      password_changed?: boolean;
      accessToken?: string;
      refreshToken?: string | null;
      user?: { id?: string | null };
      error?: string;
      message?: string;
    };

    // Wrong current password returns 401 INVALID_CURRENT_PASSWORD — NEVER treat as expired session or log user out!
    if (res.status === 401 && data.error === 'INVALID_CURRENT_PASSWORD') {
      return {
        ok: false,
        code: 'INVALID_CURRENT_PASSWORD',
        message: data.message || 'Kata sandi saat ini tidak sesuai.',
      };
    }

    // Only attempt single-flight session refresh when bearer token itself expired
    if (res.status === 401) {
      const refreshOutcome = await refreshSessionDetailed();
      if (refreshOutcome.status === 'refreshed') {
        res = await sendRequest(refreshOutcome.accessToken);
        data = (await res.json().catch(() => ({}))) as typeof data;
        if (res.status === 401 && data.error === 'INVALID_CURRENT_PASSWORD') {
          return {
            ok: false,
            code: 'INVALID_CURRENT_PASSWORD',
            message: data.message || 'Kata sandi saat ini tidak sesuai.',
          };
        }
      } else if (refreshOutcome.status === 'transient') {
        return {
          ok: false,
          code: 'AUTH_REFRESH_TRANSIENT',
          message: refreshOutcome.message,
        };
      }
    }

    if (!res.ok || !data.password_changed) {
      return {
        ok: false,
        code: data.error || `HTTP_${res.status}`,
        message:
          data.message ||
          'Pembaruan kata sandi gagal. Pastikan kata sandi saat ini benar dan sandi baru minimal 8 karakter disertai angka.',
      };
    }

    return {
      ok: true,
      accessToken: data.accessToken || initialBearer,
      refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : null,
      userId: typeof data.user?.id === 'string' && data.user.id.trim() ? data.user.id.trim() : null,
      mustChangePassword: false,
    };
  } catch (err) {
    if (err instanceof InsforgeApiError) {
      return { ok: false, code: err.code, message: err.userMessage };
    }
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: 'Koneksi ke server autentikasi terputus saat memperbarui kata sandi.',
    };
  } finally {
    notifySyncActivity(-1);
  }
}
