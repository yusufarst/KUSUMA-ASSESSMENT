import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export function loadLocalEnvFileIfPresent(serverRoot: string): void {
  const envLocalPath = path.join(serverRoot, '.env.local');
  if (!fs.existsSync(envLocalPath)) return;
  const content = fs.readFileSync(envLocalPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const DEFAULT_PRODUCTION_ORIGIN = 'https://assessment.example.invalid';
const FORBIDDEN_RUNTIME_USERS = new Set(['postgres', 'mas_migrator', 'mas_maintenance', 'supabase_admin', 'project_admin']);
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1']);
export const ISOLATED_SL2_DB_PORT = 55432;
/** SL9: the approved production database (docs/school-local/10 s9): cluster 16/mas_v4_prod on 127.0.0.1:5432 */
export const PRODUCTION_DB_NAME = 'mas_v4_prod';
export const PRODUCTION_DB_PORT = 5432;
export function isAllowedSl2DatabaseName(name: string): boolean {
  return name === 'mas_v4_sl2_dev' || /^mas_v4_sl2_test(?:_[a-z0-9_]+)?$/.test(name);
}

function isWeakPlaceholderPassword(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return (
    lower.includes('replace_with') ||
    lower.includes('changeme') ||
    lower === 'postgres' ||
    lower === 'password' ||
    lower.length < 16
  );
}

const HKDF_COOKIE_CONTEXT = ['mas-v4', 'cookie', 'secret', 'v1'].join('-');
const HKDF_JWT_CONTEXT = ['mas-v4', 'jwt', 'signing', 'v1'].join('-');

function deriveDevKey(seedMaterial: string, info: string): string {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(seedMaterial, 'utf8'), Buffer.from('mas-v4-sl3-dev-salt', 'utf8'), Buffer.from(info, 'utf8'), 32)
  ).toString('hex');
}

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  MAS_SERVER_HOST: z.string().trim().optional(),
  MAS_SERVER_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  MAS_PUBLIC_ORIGIN: z.string().trim().optional(),

  MAS_DB_HOST: z.string().trim().min(1, 'MAS_DB_HOST wajib diisi'),
  MAS_DB_PORT: z.coerce.number().int().min(1).max(65535),
  MAS_DB_NAME: z.string().trim().min(1, 'MAS_DB_NAME wajib diisi'),
  MAS_DB_RUNTIME_USER: z.string().trim().min(1, 'MAS_DB_RUNTIME_USER wajib diisi'),
  MAS_DB_RUNTIME_PASSWORD: z.string().min(1, 'MAS_DB_RUNTIME_PASSWORD wajib diisi'),

  MAS_DB_POOL_MAX: z.coerce.number().int().min(1).max(200).optional(),
  MAS_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).optional(),
  MAS_DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).optional(),
  MAS_DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).optional(),

  MAS_JWT_SECRET: z.string().optional(),
  MAS_COOKIE_SECRET: z.string().optional(),
  MAS_BOOTSTRAP_SECRET: z.string().optional(),
  MAS_TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),
  MAS_TRUSTED_PROXY_CIDRS: z.string().trim().optional(),
  MAS_EXAM_NETWORK_ALLOWLIST: z.string().trim().optional(),
  MAS_MIN_CLIENT_BUILD: z.string().trim().max(64).optional(),
  MAS_CLIENT_BUILD_VERSION: z.string().trim().max(64).optional(),
  MAS_API_ADMISSION_ENABLED: z.enum(['true', 'false', '1', '0']).optional(),
  MAS_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).optional(),
  MAS_REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(86_400).optional(),
  MAS_REAUTH_WINDOW_SECONDS: z.coerce.number().int().min(30).max(1_800).optional(),
  MAS_MIN_AUTH_RESPONSE_MS: z.coerce.number().int().min(0).max(2_000).optional(),
  MAS_PASSWORD_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(32).optional(),

  // SL5 private media & realtime (all optional; without MAS_MEDIA_ROOT the media guard fails closed with 503)
  MAS_MEDIA_ROOT: z.string().trim().optional(),
  MAS_MEDIA_DELIVERY: z.enum(['x-accel-redirect', 'node-stream']).optional(),
  MAS_MEDIA_XACCEL_PREFIX: z.string().trim().optional(),
  MAS_MEDIA_MIN_FREE_MB: z.coerce.number().int().min(64).max(1_048_576).optional(),
  MAS_MEDIA_MAX_CONCURRENT_UPLOADS: z.coerce.number().int().min(1).max(16).optional(),
  MAS_MEDIA_MAX_INFLIGHT_READS: z.coerce.number().int().min(1).max(512).optional(),
  MAS_MEDIA_RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(60).max(86_400).optional(),
  MAS_REALTIME_MAX_STREAMS: z.coerce.number().int().min(1).max(6_000).optional(),

  MAS_MAINTENANCE_MODE: z.enum(['true', 'false', '1', '0']).optional(),
  MAS_OPERATIONAL_AUTHORIZATION: z
    .enum(['UNVERIFIED', 'STAGING_CANDIDATE', 'OWNER_GO_RECORDED', 'MAINTENANCE_HOLD', 'NO_GO'])
    .optional(),
  MAS_HEALTH_SNAPSHOT_FILE: z.string().trim().optional(),
});

export type OperationalAuthorizationState =
  | 'UNVERIFIED'
  | 'STAGING_CANDIDATE'
  | 'OWNER_GO_RECORDED'
  | 'MAINTENANCE_HOLD'
  | 'NO_GO';

export interface OpsRuntimeConfig {
  maintenanceMode: boolean;
  operationalAuthorization: OperationalAuthorizationState;
  healthSnapshotFile?: string;
}

export interface MediaRuntimeConfig {
  rootDir: string;
  delivery: 'x-accel-redirect' | 'node-stream';
  xAccelPrefix: string;
  minFreeBytes: number;
  maxConcurrentUploads: number;
  maxInflightReads: number;
  reconcileGraceMs: number;
}

export interface RealtimeRuntimeConfig {
  maxStreams: number;
}

const XACCEL_PREFIX_REGEX = /^\/_[A-Za-z0-9_-]{1,64}\/(?:[A-Za-z0-9_-]{1,64}\/)*$/;

function resolveMediaConfig(data: z.infer<typeof rawEnvSchema>): MediaRuntimeConfig | undefined {
  const root = data.MAS_MEDIA_ROOT?.trim();
  if (!root) return undefined;
  if (!path.isAbsolute(root) || root.split(/[\\/]+/).includes('..')) {
    throw new EnvValidationError('MAS_MEDIA_ROOT wajib path absolut tanpa segmen "..".');
  }
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) {
    throw new EnvValidationError('MAS_MEDIA_ROOT tidak boleh root filesystem.');
  }
  const delivery = data.MAS_MEDIA_DELIVERY ?? (data.NODE_ENV === 'production' ? 'x-accel-redirect' : 'node-stream');
  if (data.NODE_ENV === 'production' && delivery !== 'x-accel-redirect') {
    throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_MEDIA_DELIVERY=x-accel-redirect (tanpa salin biner lewat Node.js).');
  }
  const xAccelPrefix = data.MAS_MEDIA_XACCEL_PREFIX ?? '/_mas_internal_media/exam-media/';
  if (!XACCEL_PREFIX_REGEX.test(xAccelPrefix)) {
    throw new EnvValidationError('MAS_MEDIA_XACCEL_PREFIX wajib berbentuk lokasi internal "/_<nama>/.../" (diakhiri garis miring).');
  }
  return {
    rootDir: resolved,
    delivery,
    xAccelPrefix,
    minFreeBytes: (data.MAS_MEDIA_MIN_FREE_MB ?? 512) * 1024 * 1024,
    maxConcurrentUploads: data.MAS_MEDIA_MAX_CONCURRENT_UPLOADS ?? 2,
    maxInflightReads: data.MAS_MEDIA_MAX_INFLIGHT_READS ?? 48,
    reconcileGraceMs: (data.MAS_MEDIA_RECONCILE_GRACE_SECONDS ?? 600) * 1000,
  };
}

export interface ServerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  server: {
    host: string;
    port: number;
    publicOrigin: string;
    trustProxyHops: number;
    trustedProxyCidrs?: readonly string[];
    examNetworkAllowlistCidrs?: readonly string[];
    minClientBuild?: string;
    clientBuildVersion?: string;
    apiAdmissionEnabled?: boolean;
  };
  db: {
    host: string;
    port: number;
    database: string;
    user: 'mas_app_runtime';
    password: string;
    poolMax: number;
    statementTimeoutMs: number;
    idleTimeoutMs: number;
    connectTimeoutMs: number;
  };
  auth: {
    jwtSecret: string;
    cookieSecret: string;
    bootstrapSecret: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
    reauthWindowSeconds: number;
    minAuthResponseMs: number;
    passwordMaxConcurrency: number;
  };
  /** SL5 private media store; absent => media guard fails closed (503 MEDIA_STORAGE_DISABLED_FAIL_CLOSED). */
  media?: MediaRuntimeConfig;
  realtime?: RealtimeRuntimeConfig;
  ops?: OpsRuntimeConfig;
}

export class EnvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvValidationError';
  }
}

export function validateEnv(rawEnv: Record<string, string | undefined>): ServerConfig {
  const parsed = rawEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new EnvValidationError(`Konfigurasi environment tidak valid: ${issueSummary}`);
  }

  const data = parsed.data;
  const runtimeUserLower = data.MAS_DB_RUNTIME_USER.toLowerCase();
  if (FORBIDDEN_RUNTIME_USERS.has(runtimeUserLower) || runtimeUserLower !== 'mas_app_runtime') {
    throw new EnvValidationError(
      'MAS_DB_RUNTIME_USER harus bernilai eksak "mas_app_runtime" (akun berprivilese tinggi ditolak fail-closed).'
    );
  }

  if (isWeakPlaceholderPassword(data.MAS_DB_RUNTIME_PASSWORD)) {
    throw new EnvValidationError(
      'MAS_DB_RUNTIME_PASSWORD harus diisi dengan kata sandi acak minimal 16 karakter (bukan nilai placeholder/lemah).'
    );
  }

  if (data.NODE_ENV === 'production') {
    if (!data.MAS_SERVER_HOST) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_SERVER_HOST eksplisit (tanpa fallback development).');
    }
    if (!LOOPBACK_IPS.has(data.MAS_SERVER_HOST.toLowerCase())) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_SERVER_HOST berbind loopback IP eksplisit (127.0.0.1 atau ::1).');
    }
    if (!data.MAS_SERVER_PORT) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_SERVER_PORT eksplisit (tanpa fallback development).');
    }
    if (!data.MAS_PUBLIC_ORIGIN || data.MAS_PUBLIC_ORIGIN.replace(/\/$/, '') !== DEFAULT_PRODUCTION_ORIGIN) {
      throw new EnvValidationError(`NODE_ENV=production mewajibkan MAS_PUBLIC_ORIGIN=${DEFAULT_PRODUCTION_ORIGIN}.`);
    }
    if (!LOOPBACK_IPS.has(data.MAS_DB_HOST.toLowerCase())) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_DB_HOST terikat lokal ke 127.0.0.1 atau ::1.');
    }
    if (data.MAS_DB_NAME !== PRODUCTION_DB_NAME || data.MAS_DB_PORT !== PRODUCTION_DB_PORT) {
      throw new EnvValidationError(
        `NODE_ENV=production mewajibkan MAS_DB_NAME=${PRODUCTION_DB_NAME} dan MAS_DB_PORT=${PRODUCTION_DB_PORT} (cluster produksi 16/mas_v4_prod); database staging tidak pernah dipakai produksi.`
      );
    }
    if (!data.MAS_JWT_SECRET || data.MAS_JWT_SECRET.trim().length < 32 || isWeakPlaceholderPassword(data.MAS_JWT_SECRET)) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_JWT_SECRET acak minimal 32 karakter.');
    }
    if (!data.MAS_COOKIE_SECRET || data.MAS_COOKIE_SECRET.trim().length < 32 || isWeakPlaceholderPassword(data.MAS_COOKIE_SECRET)) {
      throw new EnvValidationError('NODE_ENV=production mewajibkan MAS_COOKIE_SECRET acak minimal 32 karakter.');
    }
    if (data.MAS_JWT_SECRET.trim() === data.MAS_COOKIE_SECRET.trim()) {
      throw new EnvValidationError('MAS_JWT_SECRET dan MAS_COOKIE_SECRET di produksi tidak boleh identik.');
    }
  } else {
    // SL2-R04: Enforce strict local-only isolation in development & test (reject remote/cloud/Windows PG18 port 5432)
    if (!LOOPBACK_IPS.has(data.MAS_DB_HOST.toLowerCase())) {
      throw new EnvValidationError(
        `SL2 development/test mewajibkan MAS_DB_HOST loopback IP (127.0.0.1 atau ::1), ditolak: ${data.MAS_DB_HOST}`
      );
    }
    if (data.MAS_DB_PORT !== ISOLATED_SL2_DB_PORT) {
      throw new EnvValidationError(
        `SL2 development/test mewajibkan port PostgreSQL 16 terisolasi (${ISOLATED_SL2_DB_PORT}); port ${data.MAS_DB_PORT} ditolak untuk mencegah koneksi ke instance host.`
      );
    }
    if (!isAllowedSl2DatabaseName(data.MAS_DB_NAME)) {
      throw new EnvValidationError(
        `SL2 development/test hanya mengizinkan database terisolasi (mas_v4_sl2_dev atau mas_v4_sl2_test*), ditolak: ${data.MAS_DB_NAME}`
      );
    }
  }

  const host = data.MAS_SERVER_HOST ?? '127.0.0.1';
  if (!LOOPBACK_IPS.has(host.toLowerCase())) {
    throw new EnvValidationError('MAS_SERVER_HOST harus alamat loopback eksplisit (127.0.0.1 / ::1).');
  }

  const port = data.MAS_SERVER_PORT ?? 3100;
  const publicOrigin = (data.MAS_PUBLIC_ORIGIN ?? 'http://127.0.0.1:4173').replace(/\/$/, '');

  const rawCookie = data.MAS_COOKIE_SECRET?.trim();
  const cookieSecret =
    rawCookie && rawCookie.length >= 16 && !isWeakPlaceholderPassword(rawCookie)
      ? rawCookie
      : deriveDevKey(data.MAS_DB_RUNTIME_PASSWORD, HKDF_COOKIE_CONTEXT);

  const rawJwt = data.MAS_JWT_SECRET?.trim();
  const jwtSecret =
    rawJwt && rawJwt.length >= 16 && !isWeakPlaceholderPassword(rawJwt)
      ? rawJwt
      : deriveDevKey(cookieSecret, HKDF_JWT_CONTEXT);

  const media = resolveMediaConfig(data);
  const maintenanceMode = data.MAS_MAINTENANCE_MODE === 'true' || data.MAS_MAINTENANCE_MODE === '1';
  const operationalAuthorization: OperationalAuthorizationState = maintenanceMode
    ? 'MAINTENANCE_HOLD'
    : (data.MAS_OPERATIONAL_AUTHORIZATION ?? 'UNVERIFIED');
  const snapshotFile = data.MAS_HEALTH_SNAPSHOT_FILE?.trim();
  if (snapshotFile && (!path.isAbsolute(snapshotFile) || snapshotFile.split(/[\\/]+/).includes('..'))) {
    throw new EnvValidationError('MAS_HEALTH_SNAPSHOT_FILE wajib path absolut tanpa segmen "..".');
  }

  const parseCsvCidrs = (raw: string | undefined): string[] =>
    typeof raw === 'string' && raw.trim().length > 0
      ? raw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const trustedProxyCidrs = parseCsvCidrs(data.MAS_TRUSTED_PROXY_CIDRS);
  const examNetworkAllowlistCidrs = parseCsvCidrs(data.MAS_EXAM_NETWORK_ALLOWLIST);
  const minClientBuild = data.MAS_MIN_CLIENT_BUILD?.trim() || undefined;
  const clientBuildVersion = data.MAS_CLIENT_BUILD_VERSION?.trim() || undefined;
  const apiAdmissionEnabled =
    data.MAS_API_ADMISSION_ENABLED === undefined
      ? true
      : data.MAS_API_ADMISSION_ENABLED === 'true' || data.MAS_API_ADMISSION_ENABLED === '1';

  return {
    ...(media ? { media } : {}),
    realtime: { maxStreams: data.MAS_REALTIME_MAX_STREAMS ?? 700 },
    ops: {
      maintenanceMode,
      operationalAuthorization,
      ...(snapshotFile ? { healthSnapshotFile: path.resolve(snapshotFile) } : {}),
    },
    nodeEnv: data.NODE_ENV,
    server: {
      host,
      port,
      publicOrigin,
      trustProxyHops: data.MAS_TRUST_PROXY_HOPS ?? 0,
      ...(trustedProxyCidrs.length > 0 ? { trustedProxyCidrs } : {}),
      ...(examNetworkAllowlistCidrs.length > 0 ? { examNetworkAllowlistCidrs } : {}),
      ...(minClientBuild ? { minClientBuild } : {}),
      ...(clientBuildVersion ? { clientBuildVersion } : {}),
      apiAdmissionEnabled,
    },
    db: {
      host: data.MAS_DB_HOST,
      port: data.MAS_DB_PORT,
      database: data.MAS_DB_NAME,
      user: 'mas_app_runtime',
      password: data.MAS_DB_RUNTIME_PASSWORD,
      poolMax: data.MAS_DB_POOL_MAX ?? 24,
      statementTimeoutMs: data.MAS_DB_STATEMENT_TIMEOUT_MS ?? 15_000,
      idleTimeoutMs: data.MAS_DB_IDLE_TIMEOUT_MS ?? 30_000,
      connectTimeoutMs: data.MAS_DB_CONNECT_TIMEOUT_MS ?? 5_000,
    },
    auth: {
      jwtSecret,
      cookieSecret,
      bootstrapSecret: (data.MAS_BOOTSTRAP_SECRET ?? '').trim(),
      accessTokenTtlSeconds: data.MAS_ACCESS_TOKEN_TTL_SECONDS ?? 900,
      refreshTokenTtlSeconds: data.MAS_REFRESH_TOKEN_TTL_SECONDS ?? 43_200,
      reauthWindowSeconds: data.MAS_REAUTH_WINDOW_SECONDS ?? 300,
      minAuthResponseMs: data.MAS_MIN_AUTH_RESPONSE_MS ?? (data.NODE_ENV === 'test' ? 0 : 180),
      passwordMaxConcurrency: data.MAS_PASSWORD_MAX_CONCURRENCY ?? 8,
    },
  };
}
