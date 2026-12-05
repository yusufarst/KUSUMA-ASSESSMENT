import crypto from 'node:crypto';
import { AuthServiceError } from './types.js';

const ARGON2_MEMORY_KIB = 19_456;
const ARGON2_PASSES = 2;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LENGTH = 32;

const SCRYPT_MAX_MEM = 32 * 1024 * 1024;

export interface PasswordConcurrencyLimiter {
  run<T>(task: () => Promise<T>): Promise<T>;
  activeCount(): number;
  queuedCount(): number;
}

export function createPasswordConcurrencyLimiter(
  maxConcurrent = 8,
  maxQueue = 64,
  queueTimeoutMs = 5_000
): PasswordConcurrencyLimiter {
  const safeMax = Math.max(1, Math.min(32, Math.trunc(maxConcurrent)));
  const safeQueueCap = Math.max(1, Math.min(256, Math.trunc(maxQueue)));
  let active = 0;
  const waiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  const acquire = async (): Promise<void> => {
    if (active < safeMax) {
      active += 1;
      return;
    }
    if (waiters.length >= safeQueueCap) {
      throw new AuthServiceError(
        'AUTH_SERVICE_BUSY',
        503,
        'Server autentikasi sedang melayani banyak permintaan. Silakan coba sesaat lagi.',
        { extraHeaders: { 'Retry-After': '3' } }
      );
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          clearTimeout(entry.timer);
          active += 1;
          resolve();
        },
        reject: (err: Error) => {
          clearTimeout(entry.timer);
          reject(err);
        },
        timer: setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(
            new AuthServiceError(
              'AUTH_SERVICE_BUSY',
              503,
              'Antrean verifikasi kata sandi padat. Silakan coba sesaat lagi.',
              { extraHeaders: { 'Retry-After': '3' } }
            )
          );
        }, queueTimeoutMs),
      };
      waiters.push(entry);
    });
  };

  const release = (): void => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) {
      next.resolve();
    }
  };

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
    activeCount: () => active,
    queuedCount: () => waiters.length,
  };
}

function argon2Async(password: string, nonce: Buffer, memory: number, passes: number, parallelism: number, tagLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.argon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce,
        parallelism,
        tagLength,
        memory,
        passes,
      },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

function scryptAsync(password: string, salt: Buffer, keyLen: number, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLen, { N, r, p, maxmem: SCRYPT_MAX_MEM }, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function encodeB64NoPad(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

function decodeB64Strict(str: string): Buffer | null {
  if (!/^[A-Za-z0-9+/=_-]+$/.test(str)) return null;
  const norm = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm.length % 4 === 0 ? norm : `${norm}${'='.repeat(4 - (norm.length % 4))}`;
  try {
    return Buffer.from(padded, 'base64');
  } catch {
    return null;
  }
}

export async function hashPasswordArgon2id(
  password: string,
  limiter?: PasswordConcurrencyLimiter
): Promise<string> {
  const execHash = async () => {
    const salt = crypto.randomBytes(16);
    const derived = await argon2Async(
      password,
      salt,
      ARGON2_MEMORY_KIB,
      ARGON2_PASSES,
      ARGON2_PARALLELISM,
      ARGON2_TAG_LENGTH
    );
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${encodeB64NoPad(salt)}$${encodeB64NoPad(derived)}`;
  };
  return limiter ? limiter.run(execHash) : execHash();
}

export async function verifyPasswordHash(
  password: string,
  storedHash: string | null | undefined,
  limiter?: PasswordConcurrencyLimiter
): Promise<boolean> {
  if (!storedHash || typeof storedHash !== 'string' || !password) {
    return false;
  }

  const execVerify = async (): Promise<boolean> => {
    const parts = storedHash.split('$');
    if (parts[1] === 'argon2id' && parts.length === 6) {
      const paramStr = parts[3] ?? '';
      const saltB64 = parts[4] ?? '';
      const digestB64 = parts[5] ?? '';
      const mMatch = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(paramStr);
      if (!mMatch) return false;
      const memory = Number.parseInt(mMatch[1]!, 10);
      const passes = Number.parseInt(mMatch[2]!, 10);
      const parallelism = Number.parseInt(mMatch[3]!, 10);
      if (memory < 4096 || memory > 131_072 || passes < 1 || passes > 16 || parallelism < 1 || parallelism > 8) {
        return false;
      }
      const salt = decodeB64Strict(saltB64);
      const expected = decodeB64Strict(digestB64);
      if (!salt || !expected || expected.length < 16 || expected.length > 64) return false;
      const actual = await argon2Async(password, salt, memory, passes, parallelism, expected.length);
      return crypto.timingSafeEqual(actual, expected);
    }

    if (parts[1] === 'scrypt' && parts.length === 6) {
      const paramStr = parts[3] ?? '';
      const saltB64 = parts[4] ?? '';
      const digestB64 = parts[5] ?? '';
      const sMatch = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(paramStr);
      if (!sMatch) return false;
      const N = Number.parseInt(sMatch[1]!, 10);
      const r = Number.parseInt(sMatch[2]!, 10);
      const p = Number.parseInt(sMatch[3]!, 10);
      if (N < 1024 || N > 65536 || r < 1 || r > 16 || p < 1 || p > 8) return false;
      const salt = decodeB64Strict(saltB64);
      const expected = decodeB64Strict(digestB64);
      if (!salt || !expected || expected.length < 16 || expected.length > 64) return false;
      const actual = await scryptAsync(password, salt, expected.length, N, r, p);
      return crypto.timingSafeEqual(actual, expected);
    }

    return false;
  };

  return limiter ? limiter.run(execVerify) : execVerify();
}

const DUMMY_NONCE = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');

export async function verifyDummyPasswordTiming(
  password: string,
  limiter?: PasswordConcurrencyLimiter
): Promise<void> {
  const work = async (): Promise<void> => {
    await argon2Async(
      password || 'dummy_constant_timing_probe_1',
      DUMMY_NONCE,
      ARGON2_MEMORY_KIB,
      ARGON2_PASSES,
      ARGON2_PARALLELISM,
      ARGON2_TAG_LENGTH
    ).catch(() => undefined);
  };
  if (limiter) {
    await limiter.run(work).catch(() => undefined);
  } else {
    await work();
  }
}

export function validatePasswordStrength(password: string): boolean {
  return (
    typeof password === 'string' &&
    password.length >= 8 &&
    password.length <= 128 &&
    /[0-9]/.test(password)
  );
}

export function generateOpaqueToken(byteLen = 32): string {
  return crypto.randomBytes(byteLen).toString('base64url');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length === 0 || aBuf.length !== bBuf.length) {
    const maxBuf = Buffer.alloc(Math.max(aBuf.length, bBuf.length, 1));
    aBuf.copy(maxBuf, 0);
    const other = Buffer.alloc(maxBuf.length);
    bBuf.copy(other, 0);
    crypto.timingSafeEqual(maxBuf, other);
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}
