import { getBrowserProfileValue, putBrowserProfileValue } from './examStorage';

const PROFILE_KEY = 'device_profile_id';
const KEYPAIR_KEY = 'ecdsa_p256_keypair';
const LOCAL_STORAGE_PROFILE_KEY = 'kusuma_browser_profile_id_v1';

interface StoredProfileRecord {
  key: typeof PROFILE_KEY;
  deviceId: string;
  createdAtMs: number;
}

interface StoredKeypairRecord {
  key: typeof KEYPAIR_KEY;
  privateKey: CryptoKey;
  publicKeySpkiB64: string;
  keyFingerprint: string;
  createdAtMs: number;
}

export type DeviceBindingPurpose = 'LOGIN' | 'DEVICE_POP' | 'EXAM_BINDING';

export interface DeviceBindingIdentity {
  supported: boolean;
  deviceId: string;
  publicKeySpkiB64: string | null;
  keyFingerprint: string | null;
}

export interface SignedDeviceBindingProof {
  deviceId: string;
  keyFingerprint: string;
  signatureB64: string;
}

let inMemoryFallbackDeviceId: string | null = null;
let cachedIdentityPromise: Promise<DeviceBindingIdentity> | null = null;

function generateRandomHex(byteLen = 16): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(byteLen);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const ts = Date.now().toString(16);
  const rnd = Math.floor(Math.random() * 1e12).toString(16);
  return `${ts}${rnd}`.padEnd(byteLen * 2, '0').slice(0, byteLen * 2);
}

function generatePrivacySafeDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `bp-${crypto.randomUUID()}`;
  }
  return `bp-${generateRandomHex(16)}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  // Node / Vitest fallback
  return Buffer.from(bytes).toString('base64');
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hasWebCryptoP256(): boolean {
  return (
    typeof crypto !== 'undefined' &&
    Boolean(crypto.subtle) &&
    typeof crypto.subtle.generateKey === 'function' &&
    typeof crypto.subtle.exportKey === 'function' &&
    typeof crypto.subtle.sign === 'function' &&
    typeof crypto.subtle.digest === 'function'
  );
}

/**
 * Resolves a persistent random browser-profile ID (#003, #007) without collecting
 * hardware serials, MAC addresses, canvas/audio/font hashes, or OS fingerprints.
 */
export async function getOrCreateBrowserDeviceId(): Promise<string> {
  const fromIdb = await getBrowserProfileValue<StoredProfileRecord>(PROFILE_KEY);
  if (fromIdb?.deviceId && fromIdb.deviceId.trim().length >= 8) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(LOCAL_STORAGE_PROFILE_KEY, fromIdb.deviceId);
      }
    } catch {
      // ignore localStorage failure
    }
    inMemoryFallbackDeviceId = fromIdb.deviceId;
    return fromIdb.deviceId;
  }

  let candidate: string | null = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(LOCAL_STORAGE_PROFILE_KEY)?.trim() ?? '';
      if (stored.length >= 8) candidate = stored;
    }
  } catch {
    // ignore localStorage failure
  }

  if (!candidate) {
    candidate = inMemoryFallbackDeviceId || generatePrivacySafeDeviceId();
  }

  inMemoryFallbackDeviceId = candidate;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LOCAL_STORAGE_PROFILE_KEY, candidate);
    }
  } catch {
    // ignore
  }

  await putBrowserProfileValue<StoredProfileRecord>({
    key: PROFILE_KEY,
    deviceId: candidate,
    createdAtMs: Date.now(),
  });

  return candidate;
}

async function loadOrCreateKeypair(): Promise<StoredKeypairRecord | null> {
  if (!hasWebCryptoP256()) return null;

  const existing = await getBrowserProfileValue<StoredKeypairRecord>(KEYPAIR_KEY);
  if (
    existing &&
    existing.privateKey &&
    typeof existing.publicKeySpkiB64 === 'string' &&
    existing.publicKeySpkiB64.length > 0 &&
    typeof existing.keyFingerprint === 'string' &&
    existing.keyFingerprint.length === 64
  ) {
    return existing;
  }

  try {
    const pair = (await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify']
    )) as CryptoKeyPair;

    const spkiBuf = await crypto.subtle.exportKey('spki', pair.publicKey);
    const spkiBytes = new Uint8Array(spkiBuf);
    const digestBuf = await crypto.subtle.digest('SHA-256', spkiBuf);
    const rec: StoredKeypairRecord = {
      key: KEYPAIR_KEY,
      privateKey: pair.privateKey,
      publicKeySpkiB64: bytesToBase64(spkiBytes),
      keyFingerprint: bytesToHex(new Uint8Array(digestBuf)),
      createdAtMs: Date.now(),
    };

    await putBrowserProfileValue(rec);
    return rec;
  } catch {
    return null;
  }
}

/**
 * Returns the local browser-profile identity and optional WebCrypto P-256 PoP key (#162).
 * Falls back gracefully (`supported: false`) when WebCrypto is restricted.
 */
export async function getOrCreateDeviceBindingIdentity(): Promise<DeviceBindingIdentity> {
  if (cachedIdentityPromise) return cachedIdentityPromise;

  cachedIdentityPromise = (async () => {
    const deviceId = await getOrCreateBrowserDeviceId();
    const pair = await loadOrCreateKeypair();
    if (!pair) {
      return {
        supported: false,
        deviceId,
        publicKeySpkiB64: null,
        keyFingerprint: null,
      };
    }
    return {
      supported: true,
      deviceId,
      publicKeySpkiB64: pair.publicKeySpkiB64,
      keyFingerprint: pair.keyFingerprint,
    };
  })().catch(async () => {
    const deviceId = await getOrCreateBrowserDeviceId();
    return {
      supported: false,
      deviceId,
      publicKeySpkiB64: null,
      keyFingerprint: null,
    };
  });

  return cachedIdentityPromise;
}

/**
 * Signs a server challenge (`${challengeB64}:${purpose}:${deviceId}`) using non-extractable
 * ECDSA P-256 SHA-256 key material stored in IndexedDB.
 */
export async function signDeviceBindingChallenge(
  challengeB64: string,
  purpose: DeviceBindingPurpose,
  explicitDeviceId?: string
): Promise<SignedDeviceBindingProof | null> {
  if (!hasWebCryptoP256() || !challengeB64.trim()) return null;

  const deviceId = explicitDeviceId?.trim() || (await getOrCreateBrowserDeviceId());
  const pair = await loadOrCreateKeypair();
  if (!pair) return null;

  try {
    const message = `${challengeB64.trim()}:${purpose}:${deviceId}`;
    const data = new TextEncoder().encode(message);
    const sigBuf = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.privateKey,
      data
    );
    return {
      deviceId,
      keyFingerprint: pair.keyFingerprint,
      signatureB64: bytesToBase64Url(new Uint8Array(sigBuf)),
    };
  } catch {
    return null;
  }
}

export function resetDeviceProfileCacheForTest(): void {
  inMemoryFallbackDeviceId = null;
  cachedIdentityPromise = null;
}

/**
 * Fast synchronous browser-profile lookup for request payloads (such as login)
 * that cannot block on async IndexedDB opens without perturbing deduplication or timers.
 */
export function getSyncCachedBrowserDeviceId(): string {
  if (inMemoryFallbackDeviceId) return inMemoryFallbackDeviceId;
  let candidate: string | null = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(LOCAL_STORAGE_PROFILE_KEY)?.trim() ?? '';
      if (stored.length >= 8) candidate = stored;
    }
  } catch {
    // ignore storage access errors
  }
  if (!candidate) {
    candidate = generatePrivacySafeDeviceId();
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(LOCAL_STORAGE_PROFILE_KEY, candidate);
      }
    } catch {
      // ignore storage quota errors
    }
  }
  inMemoryFallbackDeviceId = candidate;
  return candidate;
}
