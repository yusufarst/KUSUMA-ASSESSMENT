/**
 * Self-contained QR Code Model 2 encoder (ISO/IEC 18004) — bundled with the app, no network, no third-party package.
 * Scope deliberately small: versions 1–10, byte or alphanumeric mode, error-correction levels L/M/Q/H. The SL6 unlock
 * payload `MGU1.<6 digits>.<32 uppercase hex>` (44 characters, alphanumeric mode) fits version 4 at level H.
 */
export type QrEcLevel = 'L' | 'M' | 'Q' | 'H';

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly ecLevel: QrEcLevel;
  readonly mask: number;
  /** modules[y][x] === true means a dark module. */
  readonly modules: readonly (readonly boolean[])[];
}

const MAX_VERSION = 10;
const ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

// Index 0 unused; versions 1..10 (ISO/IEC 18004 Table 9).
const ECC_CODEWORDS_PER_BLOCK: Record<QrEcLevel, readonly number[]> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const NUM_ERROR_CORRECTION_BLOCKS: Record<QrEcLevel, readonly number[]> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};
const EC_FORMAT_BITS: Record<QrEcLevel, number> = { L: 1, M: 0, Q: 3, H: 2 };

export class QrEncodeError extends Error {}

function getBit(x: number, i: number): boolean {
  return ((x >>> i) & 1) !== 0;
}

export function isAlphanumeric(text: string): boolean {
  for (const ch of text) if (!ALPHANUMERIC_CHARSET.includes(ch)) return false;
  return true;
}

/** Number of data+EC modules available (excludes function patterns and format/version info). */
export function numRawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

export function numDataCodewords(ver: number, ecl: QrEcLevel): number {
  return Math.floor(numRawDataModules(ver) / 8) - ECC_CODEWORDS_PER_BLOCK[ecl][ver]! * NUM_ERROR_CORRECTION_BLOCKS[ecl][ver]!;
}

interface Segment {
  readonly mode: 'ALPHANUMERIC' | 'BYTE';
  readonly charCount: number;
  readonly bits: readonly number[];
}

function appendBits(out: number[], value: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) out.push((value >>> i) & 1);
}

function makeSegment(text: string): Segment {
  const bits: number[] = [];
  if (isAlphanumeric(text)) {
    let i = 0;
    for (; i + 2 <= text.length; i += 2) {
      appendBits(bits, ALPHANUMERIC_CHARSET.indexOf(text[i]!) * 45 + ALPHANUMERIC_CHARSET.indexOf(text[i + 1]!), 11);
    }
    if (i < text.length) appendBits(bits, ALPHANUMERIC_CHARSET.indexOf(text[i]!), 6);
    return { mode: 'ALPHANUMERIC', charCount: text.length, bits };
  }
  const bytes = new TextEncoder().encode(text);
  for (const b of bytes) appendBits(bits, b, 8);
  return { mode: 'BYTE', charCount: bytes.length, bits };
}

function charCountBits(mode: Segment['mode'], ver: number): number {
  if (mode === 'ALPHANUMERIC') return ver <= 9 ? 9 : 11;
  return ver <= 9 ? 8 : 16;
}

// ---- Reed–Solomon over GF(2^8) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D) ----
function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

export function reedSolomonDivisor(degree: number): number[] {
  const result: number[] = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

export function reedSolomonRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result: number[] = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] = result[i]! ^ gfMultiply(coef, factor);
    });
  }
  return result;
}

/** Data codewords (after padding) for a payload at a fixed version and level — exposed for vector tests. */
export function encodeDataCodewords(text: string, ver: number, ecl: QrEcLevel): number[] {
  const seg = makeSegment(text);
  const capacityBits = numDataCodewords(ver, ecl) * 8;
  const bits: number[] = [];
  appendBits(bits, seg.mode === 'ALPHANUMERIC' ? 0x2 : 0x4, 4);
  const ccBits = charCountBits(seg.mode, ver);
  if (seg.charCount >= 1 << ccBits) throw new QrEncodeError('Data terlalu panjang untuk QR Code.');
  appendBits(bits, seg.charCount, ccBits);
  bits.push(...seg.bits);
  if (bits.length > capacityBits) throw new QrEncodeError('Data terlalu panjang untuk versi QR ini.');
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) appendBits(bits, pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j]!;
    out.push(v);
  }
  return out;
}

/** Block structure of the codeword sequence (used by the structural decoder in tests). */
export function blockLayout(ver: number, ecl: QrEcLevel): { numBlocks: number; eccLen: number; numShortBlocks: number; shortBlockLen: number } {
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver]!;
  const rawCodewords = Math.floor(numRawDataModules(ver) / 8);
  return {
    numBlocks,
    eccLen: ECC_CODEWORDS_PER_BLOCK[ecl][ver]!,
    numShortBlocks: numBlocks - (rawCodewords % numBlocks),
    shortBlockLen: Math.floor(rawCodewords / numBlocks),
  };
}

/** Splits into blocks, appends RS error correction and interleaves (ISO/IEC 18004 §7.6). */
export function addEccAndInterleave(data: readonly number[], ver: number, ecl: QrEcLevel): number[] {
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver]!;
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK[ecl][ver]!;
  const rawCodewords = Math.floor(numRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const blocks: number[][] = [];
  const rsDiv = reedSolomonDivisor(blockEccLen);
  for (let i = 0, k = 0; i < numBlocks; i += 1) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = reedSolomonRemainder(dat, rsDiv);
    if (i < numShortBlocks) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  const result: number[] = [];
  for (let i = 0; i < blocks[0]!.length; i += 1) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i]!);
    });
  }
  return result;
}

export function alignmentPatternPositions(ver: number): number[] {
  if (ver === 1) return [];
  const size = ver * 4 + 17;
  const numAlign = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

/** 15-bit format information (EC level + mask, BCH(15,5), XOR 0x5412). */
export function formatBits(ecl: QrEcLevel, mask: number): number {
  const data = (EC_FORMAT_BITS[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-bit version information (BCH(18,6)), versions 7+. */
export function versionBits(ver: number): number {
  let rem = ver;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

class Grid {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  setFn(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }
}

function drawFinder(g: Grid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const x = cx + dx;
      const y = cy + dy;
      if (x >= 0 && x < g.size && y >= 0 && y < g.size) g.setFn(x, y, dist !== 2 && dist !== 4);
    }
  }
}

function drawFormat(g: Grid, ecl: QrEcLevel, mask: number): void {
  const bits = formatBits(ecl, mask);
  for (let i = 0; i <= 5; i += 1) g.setFn(8, i, getBit(bits, i));
  g.setFn(8, 7, getBit(bits, 6));
  g.setFn(8, 8, getBit(bits, 7));
  g.setFn(7, 8, getBit(bits, 8));
  for (let i = 9; i < 15; i += 1) g.setFn(14 - i, 8, getBit(bits, i));
  for (let i = 0; i < 8; i += 1) g.setFn(g.size - 1 - i, 8, getBit(bits, i));
  for (let i = 8; i < 15; i += 1) g.setFn(8, g.size - 15 + i, getBit(bits, i));
  g.setFn(8, g.size - 8, true); // dark module
}

/** Function patterns for a version (also used by the structural decoder in tests). */
export function buildFunctionGrid(ver: number): { modules: boolean[][]; isFunction: boolean[][] } {
  const g = new Grid(ver * 4 + 17);
  for (let i = 0; i < g.size; i += 1) {
    g.setFn(6, i, i % 2 === 0);
    g.setFn(i, 6, i % 2 === 0);
  }
  drawFinder(g, 3, 3);
  drawFinder(g, g.size - 4, 3);
  drawFinder(g, 3, g.size - 4);
  const align = alignmentPatternPositions(ver);
  const n = align.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) g.setFn(align[i]! + dx, align[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  drawFormat(g, 'L', 0); // placeholder: reserves the format areas; real bits are drawn after masking
  if (ver >= 7) {
    const bits = versionBits(ver);
    for (let i = 0; i < 18; i += 1) {
      const bit = getBit(bits, i);
      const a = g.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.setFn(a, b, bit);
      g.setFn(b, a, bit);
    }
  }
  return { modules: g.modules, isFunction: g.isFunction };
}

export function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: throw new QrEncodeError('Mask tidak valid.');
  }
}

/** Zig-zag placement order of data modules (shared with the structural decoder). */
export function dataModuleOrder(size: number, isFunction: readonly (readonly boolean[])[]): Array<[number, number]> {
  const order: Array<[number, number]> = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y]![x]) order.push([x, y]);
      }
    }
  }
  return order;
}

function penaltyScore(m: readonly (readonly boolean[])[]): number {
  const size = m.length;
  let score = 0;
  const lineScore = (get: (i: number, j: number) => boolean) => {
    for (let i = 0; i < size; i += 1) {
      let run = 1;
      for (let j = 1; j < size; j += 1) {
        if (get(i, j) === get(i, j - 1)) {
          run += 1;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
      // Finder-like 1:1:3:1:1 pattern with 4 light modules on either side.
      for (let j = 0; j + 11 <= size; j += 1) {
        const s = Array.from({ length: 11 }, (_, k) => get(i, j + k));
        const core = s[4] && !s[5] && s[6] && s[7] && s[8] && !s[9] && s[10];
        const coreRev = s[0] && !s[1] && s[2] && s[3] && s[4] && !s[5] && s[6];
        if (core && !s[0] && !s[1] && !s[2] && !s[3]) score += 40;
        if (coreRev && !s[7] && !s[8] && !s[9] && !s[10]) score += 40;
      }
    }
  };
  lineScore((i, j) => m[i]![j]!);
  lineScore((i, j) => m[j]![i]!);
  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (m[y]![x]) dark += 1;
      if (x + 1 < size && y + 1 < size) {
        const c = m[y]![x];
        if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
      }
    }
  }
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

/** Smallest version (1..10) that fits the text at the requested level. */
export function chooseVersion(text: string, ecl: QrEcLevel): number {
  const seg = makeSegment(text);
  for (let ver = 1; ver <= MAX_VERSION; ver += 1) {
    const needed = 4 + charCountBits(seg.mode, ver) + seg.bits.length;
    if (seg.charCount < 1 << charCountBits(seg.mode, ver) && needed <= numDataCodewords(ver, ecl) * 8) return ver;
  }
  throw new QrEncodeError('Data terlalu panjang untuk QR Code (maksimal versi 10).');
}

export function encodeQr(text: string, ecl: QrEcLevel = 'H', forcedMask?: number): QrMatrix {
  if (!text) throw new QrEncodeError('Data QR kosong.');
  const ver = chooseVersion(text, ecl);
  const codewords = addEccAndInterleave(encodeDataCodewords(text, ver, ecl), ver, ecl);
  const base = buildFunctionGrid(ver);
  const size = base.modules.length;
  const order = dataModuleOrder(size, base.isFunction);
  const placed = base.modules.map((row) => row.slice());
  order.forEach(([x, y], i) => {
    placed[y]![x] = i < codewords.length * 8 ? getBit(codewords[i >>> 3]!, 7 - (i & 7)) : false;
  });

  const build = (mask: number): boolean[][] => {
    const g = new Grid(size);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        g.modules[y]![x] = base.isFunction[y]![x] ? base.modules[y]![x]! : placed[y]![x]! !== maskApplies(mask, x, y);
        g.isFunction[y]![x] = base.isFunction[y]![x]!;
      }
    }
    drawFormat(g, ecl, mask);
    return g.modules;
  };

  let bestMask = forcedMask ?? 0;
  let best = build(bestMask);
  if (forcedMask === undefined) {
    let bestScore = penaltyScore(best);
    for (let mask = 1; mask < 8; mask += 1) {
      const candidate = build(mask);
      const score = penaltyScore(candidate);
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
        bestMask = mask;
      }
    }
  }
  return { version: ver, size, ecLevel: ecl, mask: bestMask, modules: best };
}

/**
 * Centre crest tile edge as a fraction of the symbol edge (level H only). Verified by test to consume at most half of
 * the per-block error-correction capacity, leaving the rest for glare, blur and screen moiré.
 */
export const QR_CREST_EDGE_RATIO = 0.18;

/** Compact SVG path ("M x y h1 v1 h-1 z" per dark module run) for rendering without canvas. */
export function qrSvgPath(qr: QrMatrix, quietZone = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < qr.size; y += 1) {
    let x = 0;
    while (x < qr.size) {
      if (!qr.modules[y]![x]) {
        x += 1;
        continue;
      }
      let run = 1;
      while (x + run < qr.size && qr.modules[y]![x + run]) run += 1;
      parts.push(`M${x + quietZone} ${y + quietZone}h${run}v1h-${run}z`);
      x += run;
    }
  }
  return parts.join('');
}
