import { sendWithAcx } from './acx/acxClient';
import { INSFORGE_PUBLIC_CONFIG } from './insforge';

export type ExamMediaVariant = 'thumb' | 'mobile' | 'full';
export type ExamMediaMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type ExamMediaFetchPriority = 'HIGH' | 'LOW';

export const MAX_EXAM_MEDIA_BYTES = 2 * 1024 * 1024; // historical stored-object ceiling (delivery/cache of legacy media)
/** SL6 owner-approved upload budget (binary units; enforced again server-side). */
export const MEDIA_STANDARD_MAX_BYTES = 300 * 1024; // 307,200 bytes
export const MEDIA_EXCEPTIONAL_MAX_BYTES = 500 * 1024; // 512,000 bytes (absolute; justified ADMIN/GURU only)
export const MEDIA_TYPICAL_TARGET_BYTES = { min: 50 * 1024, max: 150 * 1024 } as const;
/** Bounds for ORIGINAL images picked/pasted/extracted before client compression (memory & decompression-bomb guard). */
export const MAX_SOURCE_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_SOURCE_IMAGE_DIMENSION_PX = 12_000;
export const MAX_SOURCE_IMAGE_PIXELS = 40_000_000;
/** Minimum longest side kept when shrinking to fit the budget (educational readability floor). */
export const MEDIA_MIN_READABLE_LONGEST_PX: Record<'thumb' | 'mobile' | 'full', number> = { thumb: 160, mobile: 640, full: 1024 };
export type MediaUploadBudget = 'STANDARD' | 'EXCEPTIONAL';
export const MAX_CONCURRENT_IMAGE_DOWNLOADS = 3;
export const MAX_MEDIA_CACHE_ENTRIES = 40;
export const MAX_MEDIA_CACHE_BYTES = 15 * 1024 * 1024; // 15 MB bounded offline cache
export const MAX_MEMORY_OBJECT_URLS = 24;

export const EXAM_MEDIA_VARIANT_MAX_WIDTH: Record<ExamMediaVariant, number> = {
  thumb: 240,
  mobile: 800,
  full: 1600,
};

export const EXAM_MEDIA_KEY_REGEX =
  /^packages\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/;

export interface ExamMediaVariantDescriptor {
  primaryKey: string;
  thumbKey: string;
  mobileKey: string;
  fullKey: string;
  mimeType: ExamMediaMimeType;
  width: number;
  height: number;
  sizeBytes: number;
  sha256Hex: string;
  allKeys: string[];
}

export interface ParsedExamMediaImgDescriptor {
  primaryKey: string;
  thumbKey: string;
  mobileKey: string;
  fullKey: string;
  alt: string;
  width?: number;
  height?: number;
  role?: string;
}

export interface BinaryImageValidationResult {
  valid: boolean;
  mimeType: ExamMediaMimeType | null;
  width: number;
  height: number;
  sizeBytes: number;
  reason?: string;
}

export interface GeneratedMediaVariantPayload {
  variant: ExamMediaVariant;
  bytes: Uint8Array;
  mimeType: ExamMediaMimeType;
  width: number;
  height: number;
  sha256Hex: string;
}

export interface MediaScopeContext {
  userId: string;
  attemptId?: string | null;
}

export class ExamMediaError extends Error {
  readonly code:
    | 'INVALID_IMAGE'
    | 'SVG_FORBIDDEN'
    | 'TOO_LARGE'
    | 'MEDIA_STORAGE_DISABLED'
    | 'UNAUTHORIZED'
    | 'NETWORK_ERROR'
    | 'UPLOAD_FAILED'
    | 'EXCEPTIONAL_REASON_REQUIRED'
    | 'MEDIA_TOO_LARGE_FOR_BUDGET';
  readonly status: number;

  constructor(
    message: string,
    code: ExamMediaError['code'],
    status = 400
  ) {
    super(message);
    this.name = 'ExamMediaError';
    this.code = code;
    this.status = status;
  }
}

export function sanitizeMediaSegment(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : fallback;
}

export function mimeTypeToExtension(mimeType: ExamMediaMimeType): 'png' | 'jpg' | 'webp' {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  return 'jpg';
}

export function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function buildImmutableMediaKey(params: {
  paketId: string;
  idSoal: string;
  slug?: string;
  variant: ExamMediaVariant;
  mimeType: ExamMediaMimeType;
}): string {
  const safePaket = sanitizeMediaSegment(params.paketId, 'paket');
  const safeSoal = sanitizeMediaSegment(params.idSoal, 'soal');
  const safeSlug = sanitizeMediaSegment(params.slug || 'media', 'media').slice(0, 24);
  const ext = mimeTypeToExtension(params.mimeType);
  const uuid = generateUuidV4();
  const key = `packages/${safePaket}/${safeSoal}/${uuid}-${safeSlug}-${params.variant}.${ext}`;
  if (!EXAM_MEDIA_KEY_REGEX.test(key)) {
    throw new ExamMediaError('Key media tidak memenuhi standar keamanan.', 'INVALID_IMAGE', 400);
  }
  return key;
}

function looksLikeSvgOrXml(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, 256);
  let text = '';
  for (let i = 0; i < sampleLen; i += 1) {
    text += String.fromCharCode(bytes[i]);
  }
  const trimmed = text.trimStart().toLowerCase();
  return (
    trimmed.startsWith('<svg') ||
    trimmed.startsWith('<?xml') ||
    trimmed.includes('<svg') ||
    trimmed.startsWith('<!doctype svg')
  );
}

export function detectImageMimeFromMagicBytes(bytes: Uint8Array): ExamMediaMimeType | null {
  if (!bytes || bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return bytes.length >= 24 ? 'image/png' : null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function writeUint32LE(bytes: Uint8Array, offset: number, val: number): void {
  bytes[offset] = val & 0xff;
  bytes[offset + 1] = (val >>> 8) & 0xff;
  bytes[offset + 2] = (val >>> 16) & 0xff;
  bytes[offset + 3] = (val >>> 24) & 0xff;
}

export function extractImageDimensionsFromBytes(
  bytes: Uint8Array,
  mimeType: ExamMediaMimeType
): { width: number; height: number } {
  if (mimeType === 'image/png' && bytes.length >= 24) {
    // IHDR must be at bytes 12..15 ('IHDR')
    if (
      bytes[12] === 0x49 &&
      bytes[13] === 0x48 &&
      bytes[14] === 0x44 &&
      bytes[15] === 0x52
    ) {
      const width = readUint32BE(bytes, 16);
      const height = readUint32BE(bytes, 20);
      if (width > 0 && height > 0) return { width, height };
    }
  }

  if (mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) break;
      const marker = bytes[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 1 >= bytes.length) break;
      const segLen = readUint16BE(bytes, offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = readUint16BE(bytes, offset + 3);
        const width = readUint16BE(bytes, offset + 5);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += segLen;
    }
  }

  if (mimeType === 'image/webp' && bytes.length >= 30) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width, height };
    }
    if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
    if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
  }

  return { width: 0, height: 0 };
}

export function validateBinaryImage(
  bytes: Uint8Array,
  declaredMime?: string | null
): BinaryImageValidationResult {
  if (!bytes || bytes.byteLength === 0) {
    return { valid: false, mimeType: null, width: 0, height: 0, sizeBytes: 0, reason: 'File gambar kosong.' };
  }
  if (declaredMime?.toLowerCase().includes('svg') || looksLikeSvgOrXml(bytes)) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: 'Format SVG/XML tidak diizinkan demi keamanan ujian. Gunakan PNG, JPEG, atau WebP.',
    };
  }
  if (bytes.byteLength > MAX_EXAM_MEDIA_BYTES) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: `Ukuran gambar ${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB melebihi batas 2 MB.`,
    };
  }

  const mimeType = detectImageMimeFromMagicBytes(bytes);
  if (!mimeType) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: 'Signature file bukan PNG/JPEG/WebP yang valid atau file terpotong.',
    };
  }

  const dims = extractImageDimensionsFromBytes(bytes, mimeType);
  if (dims.width <= 0 || dims.height <= 0 || dims.width > 12000 || dims.height > 12000) {
    return {
      valid: false,
      mimeType,
      width: dims.width,
      height: dims.height,
      sizeBytes: bytes.byteLength,
      reason: 'Dimensi gambar tidak valid atau header rusak.',
    };
  }

  return {
    valid: true,
    mimeType,
    width: dims.width,
    height: dims.height,
    sizeBytes: bytes.byteLength,
  };
}

/**
 * Strips EXIF, XMP, ICC, comments, and arbitrary text chunks cleanly in-memory
 * without requiring browser canvas decoding.
 */
export function stripImageBinaryMetadata(
  bytes: Uint8Array,
  mimeType: ExamMediaMimeType
): Uint8Array {
  if (mimeType === 'image/png') {
    const KEEP_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'pHYs', 'IDAT', 'IEND']);
    const out: Uint8Array[] = [bytes.slice(0, 8)];
    let offset = 8;
    let sawIhdr = false;
    let sawIend = false;
    while (offset + 12 <= bytes.length) {
      const length = readUint32BE(bytes, offset);
      const totalChunkLen = 12 + length;
      if (offset + totalChunkLen > bytes.length) {
        return bytes;
      }
      const chunkType = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7]
      );
      if (chunkType === 'IHDR') sawIhdr = true;
      if (chunkType === 'IEND') sawIend = true;
      if (KEEP_CHUNKS.has(chunkType)) {
        out.push(bytes.slice(offset, offset + totalChunkLen));
      }
      offset += totalChunkLen;
      if (chunkType === 'IEND') break;
    }
    if (!sawIhdr || !sawIend) return bytes;
    const total = out.reduce((acc, part) => acc + part.length, 0);
    const merged = new Uint8Array(total);
    let cursor = 0;
    for (const part of out) {
      merged.set(part, cursor);
      cursor += part.length;
    }
    return merged;
  }

  if (mimeType === 'image/jpeg') {
    const out: Uint8Array[] = [bytes.slice(0, 2)]; // SOI
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        // Entropy-coded scan data until EOI or next marker
        out.push(bytes.slice(offset));
        break;
      }
      if (offset + 1 >= bytes.length) {
        out.push(bytes.slice(offset));
        break;
      }
      const marker = bytes[offset + 1];
      if (marker === 0x00 || marker === 0xff) {
        out.push(bytes.slice(offset, offset + 2));
        offset += 2;
        continue;
      }
      if (marker === 0xd9) {
        out.push(bytes.slice(offset, offset + 2));
        offset += 2;
        break;
      }
      if (marker === 0xda) {
        // Start of Scan: keep SOS and remaining entropy data untouched
        out.push(bytes.slice(offset));
        break;
      }
      if (offset + 4 > bytes.length) {
        out.push(bytes.slice(offset));
        break;
      }
      const segLen = readUint16BE(bytes, offset + 2);
      if (segLen < 2 || offset + 2 + segLen > bytes.length) {
        return bytes;
      }
      // Strip APP1..APP15 (EXIF/XMP/Adobe/ICC) & COM (0xFE), keep APP0 (JFIF) + quantization/huffman/SOF
      const shouldStrip = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
      if (!shouldStrip) {
        out.push(bytes.slice(offset, offset + 2 + segLen));
      }
      offset += 2 + segLen;
    }
    const total = out.reduce((acc, part) => acc + part.length, 0);
    const merged = new Uint8Array(total);
    let cursor = 0;
    for (const part of out) {
      merged.set(part, cursor);
      cursor += part.length;
    }
    return merged;
  }

  if (mimeType === 'image/webp' && bytes.length >= 16) {
    const STRIP_CHUNKS = new Set(['EXIF', 'XMP ', 'ICCP']);
    const chunks: Uint8Array[] = [];
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const fourCc = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
      );
      const payloadSize = readUint32LE(bytes, offset + 4);
      const paddedPayload = payloadSize + (payloadSize % 2);
      const totalChunk = 8 + paddedPayload;
      if (offset + totalChunk > bytes.length) {
        return bytes;
      }
      if (!STRIP_CHUNKS.has(fourCc)) {
        const copy = bytes.slice(offset, offset + totalChunk);
        if (fourCc === 'VP8X' && copy.length >= 12) {
          // Clear EXIF (bit 3), XMP (bit 2), ICCP (bit 5) flags in VP8X feature byte
          copy[8] = copy[8] & ~0b00101100;
        }
        chunks.push(copy);
      }
      offset += totalChunk;
    }
    const totalBody = 4 + chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Uint8Array(8 + totalBody);
    merged.set(bytes.slice(0, 4), 0); // RIFF
    writeUint32LE(merged, 4, totalBody);
    merged.set(bytes.slice(8, 12), 8); // WEBP
    let cursor = 12;
    for (const c of chunks) {
      merged.set(c, cursor);
      cursor += c.length;
    }
    return merged;
  }

  return bytes;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bufferCopy = new Uint8Array(bytes.byteLength);
    bufferCopy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', bufferCopy.buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Deterministic non-cryptographic fallback only when WebCrypto is unavailable in constrained test runtimes
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[bytes.length - 1 - i];
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`.padEnd(64, '0');
}

export async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error || new Error('Gagal membaca data biner berkas.'));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Uint8Array(await new Response(blob).arrayBuffer());
}

/**
 * SL6 source-image guard for picked / pasted / dropped / DOCX-extracted ORIGINALS (before compression).
 * Bounds bytes, declared dimensions and decoded pixel count so a decompression bomb never reaches the canvas.
 */
export function validateSourceImage(bytes: Uint8Array, declaredMime?: string | null): BinaryImageValidationResult {
  if (!bytes || bytes.byteLength === 0) {
    return { valid: false, mimeType: null, width: 0, height: 0, sizeBytes: 0, reason: 'File gambar kosong.' };
  }
  if (declaredMime?.toLowerCase().includes('svg') || looksLikeSvgOrXml(bytes)) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: 'Format SVG/XML tidak diizinkan demi keamanan ujian. Gunakan PNG, JPEG, atau WebP.',
    };
  }
  if (bytes.byteLength > MAX_SOURCE_IMAGE_BYTES) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: `Berkas asli ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MiB terlalu besar (maks. ${MAX_SOURCE_IMAGE_BYTES / (1024 * 1024)} MiB sebelum dikompres).`,
    };
  }
  const mimeType = detectImageMimeFromMagicBytes(bytes);
  if (!mimeType) {
    return {
      valid: false,
      mimeType: null,
      width: 0,
      height: 0,
      sizeBytes: bytes.byteLength,
      reason: 'Berkas bukan PNG/JPEG/WebP yang valid atau terpotong.',
    };
  }
  const dims = extractImageDimensionsFromBytes(bytes, mimeType);
  if (
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width > MAX_SOURCE_IMAGE_DIMENSION_PX ||
    dims.height > MAX_SOURCE_IMAGE_DIMENSION_PX ||
    dims.width * dims.height > MAX_SOURCE_IMAGE_PIXELS
  ) {
    return {
      valid: false,
      mimeType,
      width: dims.width,
      height: dims.height,
      sizeBytes: bytes.byteLength,
      reason: 'Ukuran piksel gambar tidak valid atau terlalu besar untuk diproses dengan aman.',
    };
  }
  return { valid: true, mimeType, width: dims.width, height: dims.height, sizeBytes: bytes.byteLength };
}

export interface MediaEncodeAttempt {
  bytes: Uint8Array;
  mimeType: ExamMediaMimeType;
  width: number;
  height: number;
}

/** Encoder abstraction (canvas in browsers; injectable in tests). Returns null when an encoding is unavailable. */
export type MediaCanvasEncoder = (args: {
  width: number;
  height: number;
  mime: ExamMediaMimeType;
  quality: number;
}) => Promise<MediaEncodeAttempt | null>;

export interface BudgetEncodeResult {
  /** First attempt (highest quality, largest size) that fits `budgetBytes`, or null. */
  withinBudget: MediaEncodeAttempt | null;
  /** Smallest attempt produced (diagnostics / exceptional fallback). */
  smallest: MediaEncodeAttempt | null;
  attempts: number;
}

/**
 * Pure SL6 budget ladder: keeps readability first (largest size + highest quality that fits), then lowers quality,
 * then shrinks in bounded steps, never below the readability floor. Lossless PNG is tried first for flat diagrams,
 * formulas and transparent images; JPEG only for opaque photos. At most 4 scales x 6 encodings.
 */
export async function encodeWithinBudget(params: {
  encoder: MediaCanvasEncoder;
  srcWidth: number;
  srcHeight: number;
  targetLongestPx: number;
  minLongestPx: number;
  budgetBytes: number;
  flatOrTransparent: boolean;
  hasTransparency: boolean;
}): Promise<BudgetEncodeResult> {
  const srcLongest = Math.max(params.srcWidth, params.srcHeight);
  const startLongest = Math.min(srcLongest, params.targetLongestPx);
  const floor = Math.min(srcLongest, params.minLongestPx);
  const scales = [1, 0.85, 0.72, 0.6];
  const candidates: Array<{ mime: ExamMediaMimeType; quality: number }> = params.flatOrTransparent
    ? [
        { mime: 'image/png', quality: 1 },
        { mime: 'image/webp', quality: 0.92 },
        { mime: 'image/webp', quality: 0.84 },
        { mime: 'image/webp', quality: 0.76 },
      ]
    : [
        { mime: 'image/webp', quality: 0.86 },
        { mime: 'image/webp', quality: 0.78 },
        { mime: 'image/webp', quality: 0.7 },
        { mime: 'image/webp', quality: 0.62 },
        ...(params.hasTransparency ? [] : [{ mime: 'image/jpeg' as const, quality: 0.8 }, { mime: 'image/jpeg' as const, quality: 0.7 }]),
      ];
  let smallest: MediaEncodeAttempt | null = null;
  let attempts = 0;
  const seenLongest = new Set<number>();
  for (const s of scales) {
    const longest = Math.max(floor, Math.round(startLongest * s));
    if (seenLongest.has(longest)) continue;
    seenLongest.add(longest);
    const ratio = longest / srcLongest;
    const width = Math.max(1, Math.round(params.srcWidth * ratio));
    const height = Math.max(1, Math.round(params.srcHeight * ratio));
    for (const c of candidates) {
      attempts += 1;
      const out = await params.encoder({ width, height, mime: c.mime, quality: c.quality });
      if (!out) continue;
      if (!smallest || out.bytes.byteLength < smallest.bytes.byteLength) smallest = out;
      if (out.bytes.byteLength <= params.budgetBytes) {
        return { withinBudget: out, smallest, attempts };
      }
    }
    if (longest <= floor) break;
  }
  return { withinBudget: null, smallest, attempts };
}

async function analyzeFlatness(bitmap: ImageBitmap): Promise<{ flat: boolean; transparent: boolean }> {
  try {
    const sampleW = Math.min(bitmap.width, 128);
    const sampleH = Math.min(bitmap.height, 128);
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = sampleW;
    sampleCanvas.height = sampleH;
    const sctx = sampleCanvas.getContext('2d');
    if (!sctx) return { flat: false, transparent: false };
    sctx.drawImage(bitmap, 0, 0, sampleW, sampleH);
    const data = sctx.getImageData(0, 0, sampleW, sampleH).data;
    const distinctColors = new Set<number>();
    let transparent = false;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 255) < 250) transparent = true;
      if (distinctColors.size <= 96) {
        distinctColors.add((((data[i] ?? 0) >> 4) << 8) | (((data[i + 1] ?? 0) >> 4) << 4) | ((data[i + 2] ?? 0) >> 4));
      }
    }
    return { flat: distinctColors.size <= 48, transparent };
  } catch {
    return { flat: false, transparent: false };
  }
}

async function tryRenderCanvasVariant(
  sourceBytes: Uint8Array,
  sourceMime: ExamMediaMimeType,
  srcWidth: number,
  srcHeight: number,
  targetMaxWidth: number,
  targetVariant: ExamMediaVariant,
  budgetBytes: number
): Promise<BudgetEncodeResult | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return null;
  }
  let bitmap: ImageBitmap | null = null;
  try {
    const safeBuf = new Uint8Array(sourceBytes.byteLength);
    safeBuf.set(sourceBytes);
    bitmap = await createImageBitmap(new Blob([safeBuf], { type: sourceMime }));
    const { flat, transparent } = await analyzeFlatness(bitmap);
    const source = bitmap;
    const encoder: MediaCanvasEncoder = async ({ width, height, mime, quality }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(source, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), mime, quality));
      if (!blob) return null;
      const bytes = await blobToUint8Array(blob);
      const validated = validateBinaryImage(bytes, blob.type);
      if (!validated.valid || !validated.mimeType) return null;
      return { bytes, mimeType: validated.mimeType, width, height };
    };
    return await encodeWithinBudget({
      encoder,
      srcWidth,
      srcHeight,
      targetLongestPx: targetMaxWidth,
      minLongestPx: MEDIA_MIN_READABLE_LONGEST_PX[targetVariant],
      budgetBytes,
      flatOrTransparent: flat || transparent || sourceMime === 'image/png',
      hasTransparency: transparent,
    });
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

export interface PreparedExamMediaVariants {
  originalWidth: number;
  originalHeight: number;
  originalSha256Hex: string;
  variants: Record<ExamMediaVariant, GeneratedMediaVariantPayload>;
  /** STANDARD when every variant is <= 300 KiB; EXCEPTIONAL when the full variant needs the justified 500 KiB budget. */
  budget: MediaUploadBudget;
}

/**
 * Generates clean metadata-stripped variants (thumb <=240px, mobile <=800px, full <=1600px) within the SL6 budget.
 * Throws `MEDIA_TOO_LARGE_FOR_BUDGET` when readability cannot be preserved even at 500 KiB (request a replacement
 * or a lighter representation such as text, a table or a formula).
 */
export async function prepareExamMediaVariants(
  rawBytes: Uint8Array,
  declaredMime?: string | null
): Promise<PreparedExamMediaVariants> {
  const initialCheck = validateSourceImage(rawBytes, declaredMime);
  if (!initialCheck.valid || !initialCheck.mimeType) {
    if (initialCheck.reason?.includes('SVG')) {
      throw new ExamMediaError(initialCheck.reason, 'SVG_FORBIDDEN', 400);
    }
    if (initialCheck.sizeBytes > MAX_SOURCE_IMAGE_BYTES) {
      throw new ExamMediaError(initialCheck.reason || 'Gambar asli terlalu besar.', 'TOO_LARGE', 413);
    }
    throw new ExamMediaError(initialCheck.reason || 'Format gambar tidak valid.', 'INVALID_IMAGE', 400);
  }

  const strippedOriginal = stripImageBinaryMetadata(rawBytes, initialCheck.mimeType);
  const originalSha256Hex = await computeSha256Hex(strippedOriginal);
  const { width, height, mimeType } = initialCheck;

  const variantEntries: ExamMediaVariant[] = ['thumb', 'mobile', 'full'];
  const variants = {} as Record<ExamMediaVariant, GeneratedMediaVariantPayload>;
  let budget: MediaUploadBudget = 'STANDARD';

  for (const variant of variantEntries) {
    const longestTarget = EXAM_MEDIA_VARIANT_MAX_WIDTH[variant];
    const needsShrink = Math.max(width, height) > longestTarget;
    let chosen: MediaEncodeAttempt = { bytes: strippedOriginal, mimeType, width, height };
    if (needsShrink || strippedOriginal.byteLength > MEDIA_STANDARD_MAX_BYTES || strippedOriginal.byteLength > MEDIA_TYPICAL_TARGET_BYTES.max) {
      const rendered = await tryRenderCanvasVariant(strippedOriginal, mimeType, width, height, longestTarget, variant, MEDIA_STANDARD_MAX_BYTES);
      if (rendered?.withinBudget) {
        // Keep the original when re-encoding brings no gain and no resize was needed.
        if (needsShrink || rendered.withinBudget.bytes.byteLength < strippedOriginal.byteLength) chosen = rendered.withinBudget;
      } else if (rendered?.smallest && rendered.smallest.bytes.byteLength < chosen.bytes.byteLength) {
        chosen = rendered.smallest;
      }
    }
    if (chosen.bytes.byteLength > MEDIA_STANDARD_MAX_BYTES) {
      if (chosen.bytes.byteLength > MEDIA_EXCEPTIONAL_MAX_BYTES) {
        throw new ExamMediaError(
          `Gambar tidak dapat dibuat ringan tanpa mengorbankan keterbacaan (${Math.ceil(chosen.bytes.byteLength / 1024)} KiB > 500 KiB). Ganti dengan gambar yang lebih sederhana/terpotong, atau gunakan teks, tabel, atau rumus.`,
          'MEDIA_TOO_LARGE_FOR_BUDGET',
          413
        );
      }
      budget = 'EXCEPTIONAL';
    }
    const sha256Hex = chosen.bytes === strippedOriginal ? originalSha256Hex : await computeSha256Hex(chosen.bytes);
    variants[variant] = {
      variant,
      bytes: chosen.bytes,
      mimeType: chosen.mimeType,
      width: chosen.width,
      height: chosen.height,
      sha256Hex,
    };
  }

  return {
    originalWidth: width,
    originalHeight: height,
    originalSha256Hex,
    variants,
    budget,
  };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const end = Math.min(i + chunkSize, bytes.byteLength);
    let chunk = '';
    for (let j = i; j < end; j += 1) {
      chunk += String.fromCharCode(bytes[j]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

export async function uploadSingleMediaVariant(params: {
  accessToken: string;
  paketId: string;
  idSoal: string;
  fileName: string;
  bytes: Uint8Array;
  mimeType: ExamMediaMimeType;
  sha256Hex?: string;
  mediaBudget?: MediaUploadBudget;
  exceptionalReason?: string;
}): Promise<{ key: string; mimeType: ExamMediaMimeType; sizeBytes: number; sha256Hex: string }> {
  const limit = params.mediaBudget === 'EXCEPTIONAL' ? MEDIA_EXCEPTIONAL_MAX_BYTES : MEDIA_STANDARD_MAX_BYTES;
  if (params.bytes.byteLength > limit) {
    throw new ExamMediaError(
      params.mediaBudget === 'EXCEPTIONAL'
        ? 'Gambar melebihi batas mutlak 500 KiB.'
        : 'Gambar melebihi batas biasa 300 KiB; ajukan sebagai media pengecualian beralasan atau kompres ulang.',
      params.mediaBudget === 'EXCEPTIONAL' ? 'MEDIA_TOO_LARGE_FOR_BUDGET' : 'EXCEPTIONAL_REASON_REQUIRED',
      413
    );
  }
  const endpoint = `${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/exam-media-guard`;
  const body = JSON.stringify({
    paket_id: sanitizeMediaSegment(params.paketId, 'paket'),
    id_soal: sanitizeMediaSegment(params.idSoal, 'soal'),
    file_name: params.fileName,
    mime_type: params.mimeType,
    base64: uint8ArrayToBase64(params.bytes),
    ...(params.mediaBudget === 'EXCEPTIONAL'
      ? { media_budget: 'EXCEPTIONAL', exceptional_reason: String(params.exceptionalReason ?? '').slice(0, 300) }
      : {}),
  });
  // SL6A ACX: X-Action-Confirmed + deterministic Idempotency-Key inside a confirmed scope (or via the host on 428).
  const result = await sendWithAcx(
    { kind: 'MEDIA', method: 'POST', target: '/functions/exam-media-guard' },
    `${params.paketId}/${params.idSoal}/${params.sha256Hex ?? ''}/${params.bytes.byteLength}/${params.mediaBudget ?? 'STANDARD'}`,
    async (acxHeaders) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
          ...acxHeaders,
        },
        body,
      });
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { res, status: res.status, payload, readBody: async () => payload };
    }
  );
  const { res, payload } = result;
  if (!res.ok) {
    const errCode = String(payload?.code || payload?.error || '');
    const msg = String(payload?.message || `Gagal mengunggah gambar (${res.status}).`);
    if (errCode === 'MEDIA_COMMIT_OUTCOME_UNKNOWN') {
      // Ambiguous commit: the server kept the bytes; a retry inside the same confirmed action reuses the same key.
      throw new ExamMediaError(msg, 'UPLOAD_FAILED', res.status);
    }
    if (res.status === 503 || errCode.includes('MEDIA_STORAGE_DISABLED')) {
      throw new ExamMediaError(
        'Penyimpanan gambar privat ujian (exam-media) belum diaktifkan pada server produksi.',
        'MEDIA_STORAGE_DISABLED',
        503
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new ExamMediaError(msg, 'UNAUTHORIZED', res.status);
    }
    if (errCode === 'MEDIA_BUDGET_EXCEEDED') {
      throw new ExamMediaError(msg, 'EXCEPTIONAL_REASON_REQUIRED', 413);
    }
    if (errCode === 'MEDIA_ABSOLUTE_LIMIT_EXCEEDED') {
      throw new ExamMediaError(msg, 'MEDIA_TOO_LARGE_FOR_BUDGET', 413);
    }
    throw new ExamMediaError(msg, 'UPLOAD_FAILED', res.status);
  }

  const key = String(payload?.key || '');
  if (!key || !EXAM_MEDIA_KEY_REGEX.test(key)) {
    throw new ExamMediaError('Respons server tidak mengembalikan object key media yang valid.', 'UPLOAD_FAILED', 500);
  }
  return {
    key,
    mimeType: (payload?.mime_type as ExamMediaMimeType) || params.mimeType,
    sizeBytes: Number(payload?.size_bytes || params.bytes.byteLength),
    sha256Hex: String(payload?.sha256_hex || params.sha256Hex || ''),
  };
}

/**
 * Uploads deduplicated image variants for a question media asset.
 * Reuses existing uploaded descriptor when the same SHA-256 appears within the batch.
 * When the full variant needs the exceptional budget, `exceptionalReason` (10–300 chars) is required; otherwise an
 * `EXCEPTIONAL_REASON_REQUIRED` error is thrown BEFORE any upload so the user can decide.
 */
export async function uploadQuestionMediaVariants(params: {
  accessToken: string;
  paketId: string;
  idSoal: string;
  slug?: string;
  rawBytes: Uint8Array;
  declaredMime?: string | null;
  batchDedupeCache?: Map<string, ExamMediaVariantDescriptor>;
  exceptionalReason?: string;
  /** Variants already produced by a pre-flight prepareExamMediaVariants call (avoids encoding twice). */
  prepared?: PreparedExamMediaVariants;
}): Promise<ExamMediaVariantDescriptor> {
  const prepared = params.prepared ?? (await prepareExamMediaVariants(params.rawBytes, params.declaredMime));
  const cacheKey = `${sanitizeMediaSegment(params.paketId)}:${sanitizeMediaSegment(params.idSoal)}:${prepared.originalSha256Hex}`;
  const cached = params.batchDedupeCache?.get(cacheKey);
  if (cached) {
    return cached;
  }
  const reason = String(params.exceptionalReason ?? '').trim();
  if (prepared.budget === 'EXCEPTIONAL' && reason.length < 10) {
    throw new ExamMediaError(
      `Gambar memerlukan ${Math.ceil(prepared.variants.full.bytes.byteLength / 1024)} KiB agar tetap terbaca (batas biasa 300 KiB). Isi alasan media pengecualian (min. 10 karakter) atau ganti gambar.`,
      'EXCEPTIONAL_REASON_REQUIRED',
      413
    );
  }
  const budgetFor = (bytes: Uint8Array): { mediaBudget: MediaUploadBudget; exceptionalReason?: string } =>
    bytes.byteLength > MEDIA_STANDARD_MAX_BYTES ? { mediaBudget: 'EXCEPTIONAL', exceptionalReason: reason } : { mediaBudget: 'STANDARD' };

  const slug = sanitizeMediaSegment(params.slug || 'media', 'media').slice(0, 24);
  const fullExt = mimeTypeToExtension(prepared.variants.full.mimeType);
  const fullRes = await uploadSingleMediaVariant({
    accessToken: params.accessToken,
    paketId: params.paketId,
    idSoal: params.idSoal,
    fileName: `${slug}-full.${fullExt}`,
    bytes: prepared.variants.full.bytes,
    mimeType: prepared.variants.full.mimeType,
    sha256Hex: prepared.variants.full.sha256Hex,
    ...budgetFor(prepared.variants.full.bytes),
  });

  // Upload distinct smaller variants only if their SHA-256 differs materially from full variant
  let mobileKey = fullRes.key;
  if (prepared.variants.mobile.sha256Hex !== prepared.variants.full.sha256Hex) {
    const mobileExt = mimeTypeToExtension(prepared.variants.mobile.mimeType);
    const mobileRes = await uploadSingleMediaVariant({
      accessToken: params.accessToken,
      paketId: params.paketId,
      idSoal: params.idSoal,
      fileName: `${slug}-mobile.${mobileExt}`,
      bytes: prepared.variants.mobile.bytes,
      mimeType: prepared.variants.mobile.mimeType,
      sha256Hex: prepared.variants.mobile.sha256Hex,
      ...budgetFor(prepared.variants.mobile.bytes),
    });
    mobileKey = mobileRes.key;
  }

  let thumbKey = mobileKey;
  if (
    prepared.variants.thumb.sha256Hex !== prepared.variants.mobile.sha256Hex &&
    prepared.variants.thumb.sha256Hex !== prepared.variants.full.sha256Hex
  ) {
    const thumbExt = mimeTypeToExtension(prepared.variants.thumb.mimeType);
    const thumbRes = await uploadSingleMediaVariant({
      accessToken: params.accessToken,
      paketId: params.paketId,
      idSoal: params.idSoal,
      fileName: `${slug}-thumb.${thumbExt}`,
      bytes: prepared.variants.thumb.bytes,
      mimeType: prepared.variants.thumb.mimeType,
      sha256Hex: prepared.variants.thumb.sha256Hex,
      ...budgetFor(prepared.variants.thumb.bytes),
    });
    thumbKey = thumbRes.key;
  }

  const uniqueKeys = Array.from(new Set([mobileKey, thumbKey, fullRes.key]));
  const descriptor: ExamMediaVariantDescriptor = {
    primaryKey: mobileKey,
    thumbKey,
    mobileKey,
    fullKey: fullRes.key,
    mimeType: prepared.variants.mobile.mimeType,
    width: prepared.originalWidth,
    height: prepared.originalHeight,
    sizeBytes: prepared.variants.mobile.bytes.byteLength,
    sha256Hex: prepared.originalSha256Hex,
    allKeys: uniqueKeys,
  };
  params.batchDedupeCache?.set(cacheKey, descriptor);
  return descriptor;
}

export async function deleteProtectedMediaKey(accessToken: string, key: string): Promise<void> {
  if (!EXAM_MEDIA_KEY_REGEX.test(key)) return;
  const endpoint = `${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/exam-media-guard?key=${encodeURIComponent(key)}`;
  // SL6A ACX: retirement needs confirmation, an idempotency key and (server-side) reauthentication.
  const { res } = await sendWithAcx(
    { kind: 'MEDIA', method: 'DELETE', target: '/functions/exam-media-guard' },
    key,
    async (acxHeaders) => {
      const r = await fetch(endpoint, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...acxHeaders,
        },
      });
      const payload = (await r.clone().json().catch(() => ({}))) as Record<string, unknown>;
      return { res: r, status: r.status, readBody: async () => payload };
    }
  );
  if (!res.ok && res.status !== 404) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new ExamMediaError(body.message || `Gagal menghapus media (${res.status}).`, 'UPLOAD_FAILED', res.status);
  }
}

/** Select preferred storage key for a requested exam media variant with safe fallback. */
export function chooseMediaVariantKey(
  desc: Pick<ParsedExamMediaImgDescriptor, 'primaryKey' | 'thumbKey' | 'mobileKey' | 'fullKey'>,
  variant: ExamMediaVariant
): string {
  if (variant === 'thumb') return desc.thumbKey || desc.mobileKey || desc.primaryKey;
  if (variant === 'full') return desc.fullKey || desc.mobileKey || desc.primaryKey;
  return desc.mobileKey || desc.primaryKey || desc.fullKey;
}

export function extractMediaKeysFromHtmlString(html: string): string[] {
  if (!html) return [];
  const found = new Set<string>();
  const attrRegex =
    /data-mas-media-(?:key|thumb|mobile|full)=["'](packages\/[^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(html)) !== null) {
    const candidate = match[1].trim();
    if (EXAM_MEDIA_KEY_REGEX.test(candidate)) {
      found.add(candidate);
    }
  }
  return Array.from(found);
}

// ============================================================================
// Account-Isolated Bounded Offline Cache + Bounded Concurrency Downloader
// ============================================================================

const MEDIA_CACHE_DB_NAME = 'mas_v4_media_cache_db';
const MEDIA_CACHE_DB_VERSION = 1;
const MEDIA_CACHE_STORE = 'media_blobs';

interface CachedMediaRecord {
  cacheId: string;
  userId: string;
  attemptId: string;
  objectKey: string;
  mimeType: string;
  bytes: Uint8Array;
  sizeBytes: number;
  lastAccessedAt: number;
  expiresAt: number;
}

const memoryFallbackCache = new Map<string, CachedMediaRecord>();
const memoryObjectUrlCache = new Map<string, string>();
const inFlightDownloads = new Map<string, Promise<Blob>>();
let backgroundPrefetchPaused = false;
let activeDownloads = 0;
let mediaPurgeEpoch = 0;
let mediaCacheHits = 0;
let mediaCacheMisses = 0;
let mediaNetworkFetches = 0;
let mediaRetryAttempts = 0;

interface QueueTask {
  priority: ExamMediaFetchPriority;
  cacheKey: string;
  run: () => void;
}
const downloadQueue: QueueTask[] = [];

export function setExamMediaBackgroundPaused(paused: boolean): void {
  backgroundPrefetchPaused = paused;
  if (!paused) {
    pumpDownloadQueue();
  }
}

export function isExamMediaBackgroundPaused(): boolean {
  return backgroundPrefetchPaused;
}

function makeScopedCacheId(userId: string, attemptId: string | null | undefined, objectKey: string): string {
  return `${userId || 'anon'}::${attemptId || 'preview'}::${objectKey}`;
}

function openMediaCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(MEDIA_CACHE_DB_NAME, MEDIA_CACHE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(MEDIA_CACHE_STORE)) {
          const store = db.createObjectStore(MEDIA_CACHE_STORE, { keyPath: 'cacheId' });
          store.createIndex('userId', 'userId', { unique: false });
          store.createIndex('attemptId', 'attemptId', { unique: false });
          store.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readAllCacheRecords(): Promise<CachedMediaRecord[]> {
  const db = await openMediaCacheDb();
  if (!db) {
    return Array.from(memoryFallbackCache.values());
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(MEDIA_CACHE_STORE, 'readonly');
      const req = tx.objectStore(MEDIA_CACHE_STORE).getAll();
      req.onsuccess = () => {
        db.close();
        resolve((req.result as CachedMediaRecord[]) || []);
      };
      req.onerror = () => {
        db.close();
        resolve(Array.from(memoryFallbackCache.values()));
      };
    } catch {
      db.close();
      resolve(Array.from(memoryFallbackCache.values()));
    }
  });
}

async function writeCacheRecord(
  rec: CachedMediaRecord,
  expectedPurgeEpoch = mediaPurgeEpoch
): Promise<void> {
  if (expectedPurgeEpoch !== mediaPurgeEpoch) return;
  memoryFallbackCache.set(rec.cacheId, rec);
  const db = await openMediaCacheDb();
  if (!db) return;
  if (expectedPurgeEpoch !== mediaPurgeEpoch) {
    db.close();
    return;
  }
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
      tx.objectStore(MEDIA_CACHE_STORE).put(rec);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function deleteCacheRecordsById(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  for (const id of ids) {
    memoryFallbackCache.delete(id);
    const objUrl = memoryObjectUrlCache.get(id);
    if (objUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objUrl);
    }
    memoryObjectUrlCache.delete(id);
  }
  const db = await openMediaCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(MEDIA_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(MEDIA_CACHE_STORE);
      for (const id of ids) {
        store.delete(id);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function enforceCacheLimits(extraBytesIncoming = 0): Promise<void> {
  const all = await readAllCacheRecords();
  const now = Date.now();
  const expiredIds: string[] = [];
  const valid: CachedMediaRecord[] = [];

  for (const rec of all) {
    if (rec.expiresAt <= now) {
      expiredIds.push(rec.cacheId);
    } else {
      valid.push(rec);
    }
  }
  if (expiredIds.length > 0) {
    await deleteCacheRecordsById(expiredIds);
  }

  valid.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt); // oldest first
  let totalBytes = valid.reduce((sum, r) => sum + r.sizeBytes, 0) + extraBytesIncoming;
  let count = valid.length + (extraBytesIncoming > 0 ? 1 : 0);
  const toDelete: string[] = [];

  for (const rec of valid) {
    if (count <= MAX_MEDIA_CACHE_ENTRIES && totalBytes <= MAX_MEDIA_CACHE_BYTES) {
      break;
    }
    toDelete.push(rec.cacheId);
    totalBytes -= rec.sizeBytes;
    count -= 1;
  }

  if (toDelete.length > 0) {
    await deleteCacheRecordsById(toDelete);
  }
}

export async function readCachedMediaBlob(
  scope: MediaScopeContext,
  objectKey: string
): Promise<Blob | null> {
  const cacheId = makeScopedCacheId(scope.userId, scope.attemptId, objectKey);
  const now = Date.now();

  let record = memoryFallbackCache.get(cacheId) || null;
  const fromMemory = Boolean(record);
  if (!record) {
    const db = await openMediaCacheDb();
    if (db) {
      record = await new Promise<CachedMediaRecord | null>((resolve) => {
        try {
          const tx = db.transaction(MEDIA_CACHE_STORE, 'readonly');
          const req = tx.objectStore(MEDIA_CACHE_STORE).get(cacheId);
          req.onsuccess = () => {
            db.close();
            resolve((req.result as CachedMediaRecord) || null);
          };
          req.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      });
    }
  }

  if (!record) return null;
  if (record.userId !== scope.userId || record.expiresAt <= now) {
    await deleteCacheRecordsById([cacheId]);
    return null;
  }

  const prevAccessedAt = record.lastAccessedAt || 0;
  const readEpoch = mediaPurgeEpoch;
  record.lastAccessedAt = now;
  // Promote in L1 memory immediately and persist L2 IDB timestamp only on L2 hit or >=60s interval.
  memoryFallbackCache.set(cacheId, record);
  if (!fromMemory || now - prevAccessedAt >= 60_000) {
    void writeCacheRecord(record, readEpoch);
  }
  const copy = new Uint8Array(record.bytes.byteLength);
  copy.set(record.bytes);
  return new Blob([copy], { type: record.mimeType || 'image/png' });
}

export async function storeCachedMediaBlob(
  scope: MediaScopeContext,
  objectKey: string,
  blob: Blob,
  ttlMs = 12 * 60 * 60 * 1000,
  expectedPurgeEpoch = mediaPurgeEpoch
): Promise<void> {
  if (!scope.userId) return;
  const bytes = await blobToUint8Array(blob);
  if (expectedPurgeEpoch !== mediaPurgeEpoch) return;
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_EXAM_MEDIA_BYTES) return;
  await enforceCacheLimits(bytes.byteLength);
  if (expectedPurgeEpoch !== mediaPurgeEpoch) return;
  const now = Date.now();
  await writeCacheRecord(
    {
      cacheId: makeScopedCacheId(scope.userId, scope.attemptId, objectKey),
      userId: scope.userId,
      attemptId: scope.attemptId || 'preview',
      objectKey,
      mimeType: blob.type || 'image/png',
      bytes,
      sizeBytes: bytes.byteLength,
      lastAccessedAt: now,
      expiresAt: now + ttlMs,
    },
    expectedPurgeEpoch
  );
}

export async function getExamMediaCacheStats(): Promise<{
  entryCount: number;
  totalBytes: number;
  cacheHits: number;
  cacheMisses: number;
  networkFetches: number;
  retryAttempts: number;
}> {
  const all = await readAllCacheRecords();
  return {
    entryCount: all.length,
    totalBytes: all.reduce((sum, r) => sum + r.sizeBytes, 0),
    cacheHits: mediaCacheHits,
    cacheMisses: mediaCacheMisses,
    networkFetches: mediaNetworkFetches,
    retryAttempts: mediaRetryAttempts,
  };
}

/**
 * Purges cached media blobs that do not match the current active user or allowed attempts.
 * Called on login, account switch, attempt completion, or logout.
 * When activeAttemptId is null, evicts all non-preview blobs even for activeUserId (F07),
 * and also purges L1 memoryFallbackCache, memoryObjectUrlCache, and in-flight downloads.
 */
export async function purgeUnauthorizedMediaCache(options?: {
  activeUserId?: string | null;
  activeAttemptId?: string | null;
}): Promise<number> {
  mediaPurgeEpoch += 1;
  const allIdb = await readAllCacheRecords();
  const activeUserId = options?.activeUserId || null;
  const activeAttemptId = options?.activeAttemptId || null;
  const toDeleteSet = new Set<string>();

  const shouldDelete = (userId: string, attemptId: string): boolean => {
    if (!activeUserId) return true;
    if (userId !== activeUserId) return true;
    if (attemptId === 'preview') return false;
    if (!activeAttemptId) return true;
    return attemptId !== activeAttemptId;
  };

  for (const rec of allIdb) {
    if (shouldDelete(rec.userId, rec.attemptId)) {
      toDeleteSet.add(rec.cacheId);
    }
  }
  for (const rec of memoryFallbackCache.values()) {
    if (shouldDelete(rec.userId, rec.attemptId)) {
      toDeleteSet.add(rec.cacheId);
    }
  }
  for (const cacheId of Array.from(memoryObjectUrlCache.keys())) {
    const parts = cacheId.split('::');
    const uid = parts[0] || '';
    const attId = parts[1] || '';
    if (shouldDelete(uid, attId)) {
      toDeleteSet.add(cacheId);
    }
  }
  for (const inflightKey of Array.from(inFlightDownloads.keys())) {
    const parts = inflightKey.split('::');
    const uid = parts[0] || '';
    const attId = parts[1] || '';
    if (shouldDelete(uid, attId)) {
      inFlightDownloads.delete(inflightKey);
    }
  }

  const toDelete = Array.from(toDeleteSet);
  await deleteCacheRecordsById(toDelete);
  return toDelete.length;
}

export async function clearAllMediaCache(): Promise<void> {
  mediaPurgeEpoch += 1;
  const all = await readAllCacheRecords();
  await deleteCacheRecordsById(all.map((r) => r.cacheId));
  memoryFallbackCache.clear();
  for (const [, objUrl] of memoryObjectUrlCache.entries()) {
    if (objUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objUrl);
    }
  }
  memoryObjectUrlCache.clear();
  inFlightDownloads.clear();
  downloadQueue.length = 0;
  mediaCacheHits = 0;
  mediaCacheMisses = 0;
  mediaNetworkFetches = 0;
  mediaRetryAttempts = 0;
}

/**
 * Called automatically when answer storage hits QuotaExceededError so non-critical
 * image cache frees browser quota without touching unsynced exam answers.
 */
export async function evictExamMediaCacheForQuota(): Promise<number> {
  mediaPurgeEpoch += 1;
  const all = await readAllCacheRecords();
  const ids = all.map((r) => r.cacheId);
  await deleteCacheRecordsById(ids);
  return ids.length;
}

function pumpDownloadQueue(): void {
  while (activeDownloads < MAX_CONCURRENT_IMAGE_DOWNLOADS && downloadQueue.length > 0) {
    let idx = downloadQueue.findIndex((t) => t.priority === 'HIGH');
    if (idx === -1) {
      if (backgroundPrefetchPaused || activeDownloads >= Math.max(1, MAX_CONCURRENT_IMAGE_DOWNLOADS - 1)) {
        return;
      }
      idx = 0;
    }
    const [task] = downloadQueue.splice(idx, 1);
    activeDownloads += 1;
    task.run();
  }
}

function enqueueBoundedDownload<T>(
  priority: ExamMediaFetchPriority,
  cacheKey: string,
  fn: () => Promise<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    downloadQueue.push({
      priority,
      cacheKey,
      run: () => {
        fn()
          .then(resolve, reject)
          .finally(() => {
            activeDownloads = Math.max(0, activeDownloads - 1);
            pumpDownloadQueue();
          });
      },
    });
    pumpDownloadQueue();
  });
}

function computeJitterRetryDelayMs(attempt: number): number {
  const base = Math.min(2400, 350 * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

export async function fetchAuthorizedExamMediaBlob(params: {
  objectKey: string;
  accessToken: string;
  scope: MediaScopeContext;
  priority?: ExamMediaFetchPriority;
  signal?: AbortSignal;
}): Promise<Blob> {
  const key = params.objectKey.trim();
  if (!EXAM_MEDIA_KEY_REGEX.test(key)) {
    throw new ExamMediaError('Key media soal tidak valid.', 'INVALID_IMAGE', 400);
  }
  const priority = params.priority || 'HIGH';

  const cached = await readCachedMediaBlob(params.scope, key);
  if (cached) {
    mediaCacheHits += 1;
    return cached;
  }

  const inflightKey = makeScopedCacheId(params.scope.userId, params.scope.attemptId, key);
  const existingPromise = inFlightDownloads.get(inflightKey);
  if (existingPromise) {
    mediaCacheHits += 1;
    return existingPromise;
  }
  mediaCacheMisses += 1;

  const downloadPromise = enqueueBoundedDownload(priority, inflightKey, async () => {
    const startEpoch = mediaPurgeEpoch;
    const endpoint = `${INSFORGE_PUBLIC_CONFIG.baseUrl}/functions/exam-media-guard?key=${encodeURIComponent(key)}`;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (params.signal?.aborted) {
        throw new ExamMediaError('Pengunduhan gambar dibatalkan.', 'NETWORK_ERROR', 499);
      }
      mediaNetworkFetches += 1;
      const attemptController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const onParentAbort = () => attemptController?.abort();
      if (params.signal && attemptController) {
        params.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const timeoutId = attemptController
        ? globalThis.setTimeout(() => attemptController.abort(), 10_000)
        : null;
      try {
        const res = await fetch(endpoint, {
          method: 'GET',
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
          },
          signal: attemptController ? attemptController.signal : params.signal,
        });
        if (res.status === 401 || res.status === 403) {
          throw new ExamMediaError('Akses gambar tidak diizinkan untuk sesi ini.', 'UNAUTHORIZED', res.status);
        }
        if (res.status === 503) {
          const errPayload = (await (
            typeof res.clone === 'function' ? res.clone().json() : res.json?.()
          )?.catch(() => null)) as { error?: string } | null;
          if (errPayload?.error === 'MEDIA_STORAGE_DISABLED_FAIL_CLOSED') {
            throw new ExamMediaError('Penyimpanan gambar belum diaktifkan.', 'MEDIA_STORAGE_DISABLED', 503);
          }
          throw new ExamMediaError('Server gambar sedang sibuk (503). Mencoba ulang...', 'NETWORK_ERROR', 503);
        }
        if (res.status === 429 || res.status === 408 || res.status >= 500) {
          throw new ExamMediaError(`Server sibuk (${res.status}).`, 'NETWORK_ERROR', res.status);
        }
        if (!res.ok) {
          throw new ExamMediaError(`Gagal memuat gambar (${res.status}).`, 'INVALID_IMAGE', res.status);
        }
        let blob: Blob;
        if (typeof res.arrayBuffer === 'function') {
          const buf = new Uint8Array(await res.arrayBuffer());
          const contentType = res.headers?.get('content-type') || 'image/png';
          blob = new Blob([buf], { type: contentType });
        } else {
          blob = await res.blob();
        }
        if (!blob || blob.size === 0) {
          throw new ExamMediaError('Respons gambar kosong.', 'INVALID_IMAGE', 502);
        }
        await storeCachedMediaBlob(params.scope, key, blob, undefined, startEpoch);
        return blob;
      } catch (err) {
        if (
          err instanceof ExamMediaError &&
          (err.code === 'UNAUTHORIZED' ||
            err.code === 'MEDIA_STORAGE_DISABLED' ||
            err.code === 'INVALID_IMAGE')
        ) {
          throw err;
        }
        if (params.signal?.aborted) {
          throw err instanceof Error ? err : new Error('Aborted');
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < 2) {
          mediaRetryAttempts += 1;
          await new Promise((r) => setTimeout(r, computeJitterRetryDelayMs(attempt)));
        }
      } finally {
        if (timeoutId !== null) globalThis.clearTimeout(timeoutId);
        if (params.signal && attemptController) {
          params.signal.removeEventListener('abort', onParentAbort);
        }
      }
    }
    throw lastError || new ExamMediaError('Gagal memuat gambar setelah beberapa percobaan.', 'NETWORK_ERROR', 503);
  }).finally(() => {
    inFlightDownloads.delete(inflightKey);
  });

  inFlightDownloads.set(inflightKey, downloadPromise);
  return downloadPromise;
}

export function rememberMediaObjectUrl(cacheId: string, blob: Blob): string {
  const existing = memoryObjectUrlCache.get(cacheId);
  if (existing) {
    memoryObjectUrlCache.delete(cacheId);
    memoryObjectUrlCache.set(cacheId, existing);
    return existing;
  }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return '';
  }
  const url = URL.createObjectURL(blob);
  memoryObjectUrlCache.set(cacheId, url);
  while (memoryObjectUrlCache.size > MAX_MEMORY_OBJECT_URLS) {
    const oldestKey = memoryObjectUrlCache.keys().next().value;
    if (!oldestKey) break;
    const oldestUrl = memoryObjectUrlCache.get(oldestKey);
    memoryObjectUrlCache.delete(oldestKey);
    if (oldestUrl && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(oldestUrl);
    }
  }
  return url;
}

/**
 * Prefetches mobile-sized images strictly for the next 1-2 questions (`LOW` priority),
 * yielding cleanly when autosave or final submit is running.
 */
export async function prefetchExamQuestionImages(params: {
  htmlSnippets: string[];
  accessToken: string;
  scope: MediaScopeContext;
}): Promise<void> {
  if (!params.accessToken || !params.scope.userId || backgroundPrefetchPaused) return;
  const keysToFetch = new Set<string>();
  for (const snippet of params.htmlSnippets) {
    for (const key of extractMediaKeysFromHtmlString(snippet)) {
      if (key.includes('-mobile.') || (!key.includes('-full.') && !key.includes('-thumb.'))) {
        keysToFetch.add(key);
      }
    }
  }
  const list = Array.from(keysToFetch).slice(0, 6);
  await Promise.allSettled(
    list.map((objectKey) =>
      fetchAuthorizedExamMediaBlob({
        objectKey,
        accessToken: params.accessToken,
        scope: params.scope,
        priority: 'LOW',
      })
    )
  );
}
