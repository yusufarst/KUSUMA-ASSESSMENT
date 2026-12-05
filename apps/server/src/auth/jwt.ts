import crypto from 'node:crypto';
import {
  ACCOUNT_ENVS,
  APPROVED_APP_ROLES,
  AuthServiceError,
  type AccountEnv,
  type ApprovedAppRole,
  type JwtAccessClaims,
} from './types.js';

const JWT_ISSUER = 'mlatigrade-auth';
const JWT_AUDIENCE = 'mlatigrade-api';
const MAX_CLOCK_SKEW_SECONDS = 5;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SignAccessTokenInput {
  userId: string;
  sessionId: string;
  sessionVersion: number;
  authVersion: number;
  appRole: ApprovedAppRole;
  accountEnv: AccountEnv;
}

export function signAccessToken(
  input: SignAccessTokenInput,
  secret: string,
  ttlSeconds: number,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!secret || secret.length < 16) {
    throw new AuthServiceError('MISCONFIGURED', 500, 'Kunci penandatanganan JWT server belum lengkap.');
  }

  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const claims: JwtAccessClaims = {
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    sub: input.userId.toLowerCase(),
    sid: input.sessionId.toLowerCase(),
    sv: input.sessionVersion,
    av: input.authVersion,
    role: 'authenticated',
    app_role: input.appRole,
    env: input.accountEnv,
    jti: crypto.randomUUID(),
    iat: nowEpochSeconds,
    exp: nowEpochSeconds + ttlSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest('base64url');
  return `${signingInput}.${sig}`;
}

export function verifyAccessToken(
  token: string,
  secret: string,
  nowEpochSeconds = Math.floor(Date.now() / 1000)
): JwtAccessClaims {
  if (!token || typeof token !== 'string' || token.length > 4096) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Token sesi tidak valid. Silakan masuk kembali.');
  }

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Format token sesi tidak valid.');
  }

  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(headerB64) || !/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Encoding token sesi tidak valid.');
  }

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { alg?: unknown; typ?: unknown };
  } catch {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Header token sesi rusak.');
  }

  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Algoritma atau tipe token sesi ditolak.');
  }

  const expectedSig = crypto.createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`, 'utf8').digest();
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Tanda tangan token sesi tidak sah.');
  }

  let claims: Record<string, unknown>;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Claims not object');
    }
    claims = parsed as Record<string, unknown>;
  } catch {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Isi klaim token sesi rusak.');
  }

  if (claims.iss !== JWT_ISSUER || claims.aud !== JWT_AUDIENCE || claims.role !== 'authenticated') {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Klaim penerbit atau audiens token tidak sesuai.');
  }

  if (typeof claims.sub !== 'string' || !UUID_REGEX.test(claims.sub)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Identitas subjek token tidak valid.');
  }
  if (typeof claims.sid !== 'string' || !UUID_REGEX.test(claims.sid)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Identitas sesi token tidak valid.');
  }
  if (typeof claims.app_role !== 'string' || !(APPROVED_APP_ROLES as readonly string[]).includes(claims.app_role)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Peran aplikasi pada token tidak valid.');
  }
  if (typeof claims.env !== 'string' || !(ACCOUNT_ENVS as readonly string[]).includes(claims.env)) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Lingkungan akun pada token tidak valid.');
  }
  if (typeof claims.sv !== 'number' || !Number.isInteger(claims.sv) || claims.sv < 1) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Versi sesi token tidak valid.');
  }
  if (typeof claims.av !== 'number' || !Number.isInteger(claims.av) || claims.av < 1) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Versi autentikasi token tidak valid.');
  }
  if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > nowEpochSeconds + MAX_CLOCK_SKEW_SECONDS) {
    throw new AuthServiceError('INVALID_ACCESS_TOKEN', 401, 'Waktu penerbitan token tidak valid.');
  }
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || nowEpochSeconds >= claims.exp) {
    throw new AuthServiceError('ACCESS_TOKEN_EXPIRED', 401, 'Sesi masuk Anda telah kedaluwarsa. Silakan perbarui atau masuk kembali.');
  }

  return claims as unknown as JwtAccessClaims;
}
