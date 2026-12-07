import net from 'node:net';
import type { FastifyRequest } from 'fastify';

export const UNKNOWN_CLIENT_IP = 'UNKNOWN';
export const DEFAULT_TRUSTED_PROXY_CIDRS = Object.freeze(['127.0.0.1/32', '::1/128']);

export interface ParsedCidr {
  readonly network: bigint;
  readonly mask: bigint;
  readonly prefixLen: number;
  readonly family: 4 | 6;
}

const IP_TO_BIGINT_IPV4_MAPPED_PREFIX = 0xffffn << 32n;

/**
 * Strips any IPv6 zone identifier (`%eth0`, `%12`) and canonicalizes valid IPv4/IPv6 strings,
 * mapping IPv4-mapped IPv6 addresses (`::ffff:192.0.2.1`) to pure IPv4 form.
 * Returns null for malformed inputs.
 */
export function normalizeIpAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > 64) return null;

  // Handle bracketed IPv6 if present (never treat port suffixes arbitrarily unless valid)
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }

  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) {
    cleaned = cleaned.slice(0, zoneIdx);
  }

  const ipVer = net.isIP(cleaned);
  if (ipVer === 0) return null;

  const big = ipToBigInt128(cleaned, ipVer as 4 | 6);
  if (big === null) return null;

  // Canonicalize IPv4-mapped IPv6 (`::ffff:0:0/96`) back to dotted-quad IPv4
  if ((big >> 32n) === 0xffffn) {
    const v4 = big & 0xffffffffn;
    return [
      Number((v4 >> 24n) & 0xffn),
      Number((v4 >> 16n) & 0xffn),
      Number((v4 >> 8n) & 0xffn),
      Number(v4 & 0xffn),
    ].join('.');
  }

  if (ipVer === 4) {
    const v4 = big & 0xffffffffn;
    return [
      Number((v4 >> 24n) & 0xffn),
      Number((v4 >> 16n) & 0xffn),
      Number((v4 >> 8n) & 0xffn),
      Number(v4 & 0xffn),
    ].join('.');
  }

  return bigIntToCanonicalIpv6(big);
}

function ipToBigInt128(ip: string, familyHint?: 4 | 6): bigint | null {
  const family = familyHint ?? (net.isIP(ip) as 0 | 4 | 6);
  if (family === 4) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let v4 = 0n;
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const num = Number(part);
      if (num < 0 || num > 255) return null;
      v4 = (v4 << 8n) | BigInt(num);
    }
    return IP_TO_BIGINT_IPV4_MAPPED_PREFIX | v4;
  }

  if (family !== 6) return null;
  let working = ip.toLowerCase();

  // Expand embedded IPv4 tail in IPv6 (e.g., ::ffff:10.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const tail = working.slice(lastColon + 1);
    const v4Big = ipToBigInt128(tail, 4);
    if (v4Big === null) return null;
    const v4Low = v4Big & 0xffffffffn;
    const hi = ((v4Low >> 16n) & 0xffffn).toString(16);
    const lo = (v4Low & 0xffffn).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblIdx = working.indexOf('::');
  let groups: string[];
  if (dblIdx !== -1) {
    if (working.indexOf('::', dblIdx + 2) !== -1) return null;
    const leftRaw = working.slice(0, dblIdx);
    const rightRaw = working.slice(dblIdx + 2);
    const left = leftRaw ? leftRaw.split(':') : [];
    const right = rightRaw ? rightRaw.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  } else {
    groups = working.split(':');
  }

  if (groups.length !== 8) return null;
  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

function bigIntToCanonicalIpv6(val: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(Number((val >> BigInt(i * 16)) & 0xffffn));
  }
  // Find longest run of zeroes >= 2 for RFC 5952 compression
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) bestStart = -1;

  const parts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    if (bestStart !== -1 && i === bestStart) {
      parts.push('');
      if (i === 0) parts.push('');
      i += bestLen - 1;
      if (i === 7) parts.push('');
    } else {
      parts.push(groups[i]!.toString(16));
    }
  }
  return parts.join(':');
}

export function parseCidr(rawCidr: string): ParsedCidr | null {
  if (typeof rawCidr !== 'string') return null;
  const trimmed = rawCidr.trim();
  if (!trimmed || trimmed.length > 72) return null;

  const slashIdx = trimmed.indexOf('/');
  const ipPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx).trim();
  const norm = normalizeIpAddress(ipPart);
  if (!norm) return null;

  const family = net.isIP(norm) as 4 | 6;
  const maxPrefix = family === 4 ? 32 : 128;
  let prefixLen = maxPrefix;
  if (slashIdx !== -1) {
    const rawPrefix = trimmed.slice(slashIdx + 1).trim();
    if (!/^\d{1,3}$/.test(rawPrefix)) return null;
    prefixLen = Number(rawPrefix);
    if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > maxPrefix) return null;
  }

  const normalizedBig = ipToBigInt128(norm, family);
  if (normalizedBig === null) return null;

  // Store 128-bit masked network (with IPv4 always embedded in ::ffff:0:0/96)
  const effectiveBits = family === 4 ? 96 + prefixLen : prefixLen;
  const shift = 128 - effectiveBits;
  const mask = shift === 128 ? 0n : ((~0n) << BigInt(shift)) & ((1n << 128n) - 1n);

  return {
    network: normalizedBig & mask,
    mask,
    prefixLen,
    family,
  };
}

export function parseCidrList(cidrs: readonly string[] | undefined | null): ParsedCidr[] {
  if (!cidrs || cidrs.length === 0) return [];
  const out: ParsedCidr[] = [];
  for (const item of cidrs) {
    const parsed = parseCidr(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function isIpInCidrs(ip: string, cidrs: readonly ParsedCidr[]): boolean {
  if (!ip || ip === UNKNOWN_CLIENT_IP || cidrs.length === 0) return false;
  const norm = normalizeIpAddress(ip);
  if (!norm) return false;
  const family = net.isIP(norm) as 4 | 6;
  const big = ipToBigInt128(norm, family);
  if (big === null) return false;

  for (const c of cidrs) {
    if ((big & c.mask) === c.network) return true;
  }
  return false;
}

/**
 * Extracts and canonicalizes client IP semantically (F23):
 * - Direct socket IP missing or malformed -> returns `'UNKNOWN'` (never `'127.0.0.1'`).
 * - Forwarded headers (`x-forwarded-for`, `x-real-ip`) are honored ONLY when `trustProxyHops > 0`
 *   AND the immediate TCP peer (`socketIp`) belongs to `trustedProxyCidrs` (default: loopback).
 * - Never clamps `hops.length - trustProxyHops` to `0`; if XFF chain has fewer hops than expected,
 *   tries `x-real-ip` if valid, otherwise returns `'UNKNOWN'`.
 */
export function extractTrustedClientIp(
  request: Pick<FastifyRequest, 'ip' | 'headers'> & { raw?: { socket?: { remoteAddress?: string | undefined } } },
  trustProxyHops: number,
  trustedProxyCidrs: readonly string[] = DEFAULT_TRUSTED_PROXY_CIDRS
): string {
  const peerRaw = request.raw?.socket?.remoteAddress ?? request.ip;
  const socketIp = normalizeIpAddress(peerRaw);
  if (!socketIp) {
    return UNKNOWN_CLIENT_IP;
  }

  if (trustProxyHops <= 0) {
    return socketIp;
  }

  const parsedProxies = parseCidrList(trustedProxyCidrs);
  if (parsedProxies.length === 0 || !isIpInCidrs(socketIp, parsedProxies)) {
    return socketIp;
  }

  const rawXff = request.headers['x-forwarded-for'];
  const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : typeof rawXff === 'string' ? rawXff : '';
  if (xffStr.trim().length > 0) {
    const rawHops = xffStr.split(',').map((s) => s.trim()).filter(Boolean);
    const targetIdx = rawHops.length - trustProxyHops;
    if (targetIdx >= 0) {
      const candidate = normalizeIpAddress(rawHops[targetIdx]);
      if (candidate) {
        return candidate;
      }
    }
  }

  const realIpHeader = request.headers['x-real-ip'];
  const realIpRaw = Array.isArray(realIpHeader) ? realIpHeader[0] : realIpHeader;
  if (typeof realIpRaw === 'string' && realIpRaw.trim().length > 0) {
    return normalizeIpAddress(realIpRaw) ?? UNKNOWN_CLIENT_IP;
  }

  return UNKNOWN_CLIENT_IP;
}

export interface NetworkAllowlistEvaluation {
  readonly enforced: boolean;
  readonly allowed: boolean;
  readonly clientIp: string;
  readonly reason: 'ALLOWLIST_DISABLED' | 'MATCHED_CIDR' | 'UNKNOWN_CLIENT_IP' | 'IP_OUTSIDE_ALLOWLIST';
}

export function evaluateNetworkAllowlist(
  clientIp: string,
  allowlistCidrs: readonly string[] | undefined | null
): NetworkAllowlistEvaluation {
  if (!allowlistCidrs || allowlistCidrs.length === 0) {
    return {
      enforced: false,
      allowed: true,
      clientIp,
      reason: 'ALLOWLIST_DISABLED',
    };
  }

  const parsed = parseCidrList(allowlistCidrs);
  if (parsed.length === 0 || clientIp === UNKNOWN_CLIENT_IP || !normalizeIpAddress(clientIp)) {
    return {
      enforced: true,
      allowed: false,
      clientIp,
      reason: 'UNKNOWN_CLIENT_IP',
    };
  }

  if (isIpInCidrs(clientIp, parsed)) {
    return {
      enforced: true,
      allowed: true,
      clientIp,
      reason: 'MATCHED_CIDR',
    };
  }

  return {
    enforced: true,
    allowed: false,
    clientIp,
    reason: 'IP_OUTSIDE_ALLOWLIST',
  };
}
