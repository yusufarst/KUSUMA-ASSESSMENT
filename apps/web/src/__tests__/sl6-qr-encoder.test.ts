import { describe, expect, it } from 'vitest';
import {
  QR_CREST_EDGE_RATIO,
  alignmentPatternPositions,
  blockLayout,
  buildFunctionGrid,
  chooseVersion,
  dataModuleOrder,
  encodeDataCodewords,
  encodeQr,
  formatBits,
  maskApplies,
  numRawDataModules,
  qrSvgPath,
  reedSolomonDivisor,
  reedSolomonRemainder,
  versionBits,
  type QrEcLevel,
  type QrMatrix,
} from '../lib/qr/qrEncoder';

/**
 * SL6 F01 — bundled QR encoder. Independent evidence: published reference vectors (ISO/IEC 18004 format/version BCH
 * tables, alignment positions, the well-known "HELLO WORLD" 1-Q codewords) plus a structural decoder written here
 * from the specification that reads the rendered matrix back, verifies every Reed–Solomon block has zero syndromes and
 * parses the segment. Physical camera scanning is NOT claimed by these tests (operator checklist item).
 */

// Independent GF(256) arithmetic (log/antilog tables) for syndrome checks — not shared with the encoder.
const EXP = new Array<number>(512);
const LOG = new Array<number>(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]!;
}
const gmul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const LEVEL_BY_BITS: Record<number, QrEcLevel> = { 1: 'L', 0: 'M', 3: 'Q', 2: 'H' };

function readBits(bytes: number[]) {
  let pos = 0;
  return (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i += 1, pos += 1) v = (v << 1) | ((bytes[pos >>> 3]! >>> (7 - (pos & 7))) & 1);
    return v;
  };
}

/** Spec-level structural decoder for an unobstructed module matrix. */
function decodeMatrix(qr: QrMatrix): { text: string; level: QrEcLevel; mask: number } {
  const m = qr.modules;
  const size = m.length;
  const ver = (size - 17) / 4;
  expect(Number.isInteger(ver)).toBe(true);
  const get = (x: number, y: number) => m[y]![x]!;
  const copy1: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  const copy2: Array<[number, number]> = [
    ...Array.from({ length: 8 }, (_, i) => [size - 1 - i, 8] as [number, number]),
    ...Array.from({ length: 7 }, (_, i) => [8, size - 7 + i] as [number, number]),
  ];
  const fmt = (coords: Array<[number, number]>) => coords.reduce((acc, [x, y], i) => acc | ((get(x, y) ? 1 : 0) << i), 0);
  const f1 = fmt(copy1);
  expect(fmt(copy2), 'both format copies agree').toBe(f1);
  expect(get(8, size - 8), 'dark module').toBe(true);
  const data5 = (f1 ^ 0x5412) >>> 10;
  const level = LEVEL_BY_BITS[data5 >>> 3]!;
  const mask = data5 & 7;
  expect(formatBits(level, mask)).toBe(f1);

  const { isFunction } = buildFunctionGrid(ver);
  const total = Math.floor(numRawDataModules(ver) / 8);
  const codewords = new Array<number>(total).fill(0);
  dataModuleOrder(size, isFunction)
    .slice(0, total * 8)
    .forEach(([x, y], i) => {
      if (get(x, y) !== maskApplies(mask, x, y)) codewords[i >>> 3] = codewords[i >>> 3]! | (1 << (7 - (i & 7)));
    });

  const { numBlocks, eccLen, numShortBlocks, shortBlockLen } = blockLayout(ver, level);
  const blocks: number[][] = Array.from({ length: numBlocks }, () => []);
  let k = 0;
  for (let i = 0; i <= shortBlockLen; i += 1) {
    for (let j = 0; j < numBlocks; j += 1) {
      // Short blocks have no codeword at the position where long blocks carry their extra data codeword.
      if (i === shortBlockLen - eccLen && j < numShortBlocks) continue;
      blocks[j]!.push(codewords[k++]!);
    }
  }
  expect(k).toBe(total);
  const data: number[] = [];
  for (const block of blocks) {
    // Every codeword polynomial must vanish at alpha^0 .. alpha^(ecc-1).
    for (let s = 0; s < eccLen; s += 1) {
      let acc = 0;
      for (const c of block) acc = gmul(acc, EXP[s]!) ^ c;
      expect(acc, `syndrome ${s}`).toBe(0);
    }
    data.push(...block.slice(0, block.length - eccLen));
  }
  const read = readBits(data);
  const mode = read(4);
  let text = '';
  if (mode === 0x2) {
    let n = read(ver <= 9 ? 9 : 11);
    for (; n >= 2; n -= 2) {
      const v = read(11);
      text += ALNUM[Math.floor(v / 45)]! + ALNUM[v % 45]!;
    }
    if (n === 1) text += ALNUM[read(6)]!;
  } else if (mode === 0x4) {
    const n = read(ver <= 9 ? 8 : 16);
    text = new TextDecoder().decode(Uint8Array.from({ length: n }, () => read(8)));
  } else {
    throw new Error(`unexpected mode ${mode}`);
  }
  return { text, level, mask };
}

const unlockPayload = (seed: number) => {
  const hex = Array.from({ length: 32 }, (_, i) => '0123456789ABCDEF'[(seed * 7 + i * 13) % 16]).join('');
  return `MGU1.${String(100000 + ((seed * 7919) % 900000))}.${hex}`;
};

describe('SL6 bundled QR encoder — reference vectors (ISO/IEC 18004)', () => {
  it('reproduces the published "HELLO WORLD" version 1-Q data and error-correction codewords', () => {
    const data = encodeDataCodewords('HELLO WORLD', 1, 'Q');
    expect(data).toEqual([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236]);
    expect(reedSolomonRemainder(data, reedSolomonDivisor(13))).toEqual([168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
  });

  it('matches the format-information and version-information BCH tables', () => {
    expect(formatBits('L', 0)).toBe(0b111011111000100);
    expect(formatBits('L', 4)).toBe(0b110011000101111);
    expect(formatBits('M', 0)).toBe(0b101010000010010);
    expect(formatBits('Q', 0)).toBe(0b011010101011111);
    expect(formatBits('H', 0)).toBe(0b001011010001001);
    expect(formatBits('H', 7)).toBe(0b000100000111011);
    expect([7, 8, 9, 10].map(versionBits)).toEqual([0x07c94, 0x085bc, 0x09a99, 0x0a4d3]);
  });

  it('places alignment patterns at the specified centres', () => {
    expect(alignmentPatternPositions(1)).toEqual([]);
    expect(alignmentPatternPositions(2)).toEqual([6, 18]);
    expect(alignmentPatternPositions(4)).toEqual([6, 26]);
    expect(alignmentPatternPositions(7)).toEqual([6, 22, 38]);
    expect(alignmentPatternPositions(10)).toEqual([6, 28, 50]);
  });

  it('chooses the smallest version for the alphanumeric capacity at level H', () => {
    expect(unlockPayload(1)).toMatch(/^MGU1\.\d{6}\.[0-9A-F]{32}$/);
    expect(unlockPayload(1)).toHaveLength(44);
    expect(chooseVersion(unlockPayload(1), 'H')).toBe(4);
    expect(chooseVersion('A'.repeat(50), 'H')).toBe(4);
    expect(chooseVersion('A'.repeat(51), 'H')).toBe(5);
    expect(chooseVersion('A'.repeat(10), 'H')).toBe(1);
    expect(chooseVersion('A'.repeat(11), 'H')).toBe(2);
  });
});

describe('SL6 bundled QR encoder — structural round trip', () => {
  it('every mask of the 44-character unlock payload decodes back exactly with zero RS syndromes', () => {
    const payload = unlockPayload(3);
    for (let mask = 0; mask < 8; mask += 1) {
      const qr = encodeQr(payload, 'H', mask);
      expect(qr.version).toBe(4);
      expect(qr.size).toBe(33);
      expect(decodeMatrix(qr)).toEqual({ text: payload, level: 'H', mask });
    }
  });

  it('automatic mask selection, other levels, byte mode and versions up to 10 all round-trip', () => {
    for (let seed = 0; seed < 12; seed += 1) {
      const p = unlockPayload(seed);
      expect(decodeMatrix(encodeQr(p)).text).toBe(p);
    }
    for (const level of ['L', 'M', 'Q', 'H'] as const) {
      expect(decodeMatrix(encodeQr('MLATIGRADE SL6 / 2026', level)).text).toBe('MLATIGRADE SL6 / 2026');
    }
    const lower = 'mlatigrade: kode buka kunci';
    expect(decodeMatrix(encodeQr(lower, 'M')).text).toBe(lower);
    const long = 'A1'.repeat(60);
    const big = encodeQr(long, 'H');
    expect(big.version).toBeGreaterThanOrEqual(7); // exercises version information blocks
    expect(decodeMatrix(big).text).toBe(long);
  });

  it.each([0, 4, 9, 17])('the optional centre crest tile damages at most half of what level H can correct per block (seed %i)', (seed) => {
    const qr = encodeQr(unlockPayload(seed), 'H');
    const { isFunction } = buildFunctionGrid(qr.version);
    const order = dataModuleOrder(qr.size, isFunction);
    const { numBlocks, eccLen, numShortBlocks, shortBlockLen } = blockLayout(qr.version, 'H');
    // Interleaved codeword index -> block number (same walk as the decoder).
    const blockOf: number[] = [];
    for (let i = 0; i <= shortBlockLen; i += 1) {
      for (let j = 0; j < numBlocks; j += 1) {
        if (i === shortBlockLen - eccLen && j < numShortBlocks) continue;
        blockOf.push(j);
      }
    }
    const tile = Math.round(qr.size * QR_CREST_EDGE_RATIO);
    const lo = (qr.size - tile) / 2 - 0.5;
    const hi = lo + tile + 1;
    const touched = new Map<number, Set<number>>();
    order.forEach(([x, y], bit) => {
      if (x + 1 > lo && x < hi && y + 1 > lo && y < hi) {
        const cw = bit >>> 3;
        if (cw >= blockOf.length) return;
        const b = blockOf[cw]!;
        if (!touched.has(b)) touched.set(b, new Set());
        touched.get(b)!.add(cw);
      }
    });
    const worst = Math.max(...[...touched.values()].map((s) => s.size));
    // RS corrects floor(ecc/2) unknown errors per block; the crest may use at most half of that.
    expect(worst).toBeLessThanOrEqual(Math.floor(eccLen / 2 / 2));
  });

  it('draws finder, timing and separator patterns and refuses payloads that do not fit', () => {
    const qr = encodeQr(unlockPayload(5));
    const m = qr.modules;
    for (const [cx, cy] of [[3, 3], [qr.size - 4, 3], [3, qr.size - 4]] as const) {
      expect(m[cy]![cx]).toBe(true);
      expect(m[cy - 2]![cx]).toBe(false);
      expect(m[cy - 3]![cx - 3]).toBe(true);
    }
    for (let i = 8; i < qr.size - 8; i += 1) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    expect(() => encodeQr('A'.repeat(500), 'H')).toThrow();
    expect(qrSvgPath(qr)).toMatch(/^M\d+ \d+h\d+v1h-\d+z/);
  });
});
