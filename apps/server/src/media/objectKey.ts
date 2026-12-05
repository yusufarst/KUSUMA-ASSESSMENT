import crypto from 'node:crypto';

/**
 * SL5 — Exam media object-key & content contract (byte-compatible with the historical
 * `functions/exam-media-guard` + `public.exam_media_assets.object_key` CHECK constraint).
 *
 * Object keys are the preservation identity for CF-06: the 927 historical objects keep EXACTLY the same key, and the
 * school-local store maps a key 1:1 onto `<root>/objects/exam-media/<key>` (no renaming, no re-encoding).
 */
export const EXAM_MEDIA_BUCKET = 'exam-media';
/**
 * Storage/registry ceiling (DB CHECK `size_bytes BETWEEN 1 AND 2097152`, migration 0009). It protects the 927
 * historical objects (CF-06), which keep their exact bytes. It is NOT the limit for new uploads (see SL6 budget).
 */
export const MAX_EXAM_MEDIA_BYTES = 2 * 1024 * 1024;

/**
 * SL6 owner-approved media performance budget for NEW uploads (binary units: 1 KiB = 1,024 bytes; measured on the
 * decoded binary object, not on the base64/JSON envelope). Enforced server-side; client compression is advisory.
 */
export const EXAM_MEDIA_STANDARD_MAX_BYTES = 300 * 1024; // 307,200 bytes — ordinary maximum
export const EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES = 500 * 1024; // 512,000 bytes — absolute maximum (exceptional, justified)
export const EXAM_MEDIA_TYPICAL_TARGET_BYTES = Object.freeze({ min: 50 * 1024, max: 150 * 1024 });
export const EXAM_MEDIA_EXCEPTIONAL_REASON_MIN_CHARS = 10;
export const EXAM_MEDIA_EXCEPTIONAL_REASON_MAX_CHARS = 300;
/** Roles allowed to request the exceptional budget (still subject-scoped by `rpc_sl5_media_upload_preflight`). */
export const EXAM_MEDIA_EXCEPTIONAL_ROLES = Object.freeze(['ADMIN', 'GURU'] as const);
export type ExamMediaBudget = 'STANDARD' | 'EXCEPTIONAL';

export type ExamMediaBudgetDecision =
  | { ok: true; budget: ExamMediaBudget; limitBytes: number; exceptionalReason: string | null }
  | { ok: false; status: 400 | 403 | 413; code: string; message: string; details: Record<string, unknown> };

/** Normalizes an exceptional-media justification: no control characters, no markup brackets, collapsed spaces. */
export function normalizeExceptionalReason(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (const ch of raw.slice(0, 2_000)) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 || ch === '<' || ch === '>' ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Pure budget decision for one new upload. Order: unknown budget -> absolute ceiling -> ordinary budget ->
 * exceptional role -> exceptional justification. Never trusts the client's own size claims (size is decoded bytes).
 */
export function resolveExamMediaBudget(args: {
  requestedBudget: unknown;
  exceptionalReason: unknown;
  sizeBytes: number;
  role: string;
}): ExamMediaBudgetDecision {
  const raw = args.requestedBudget;
  const budget: ExamMediaBudget | null =
    raw === undefined || raw === null || raw === '' ? 'STANDARD' : raw === 'STANDARD' || raw === 'EXCEPTIONAL' ? raw : null;
  if (!budget) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MEDIA_BUDGET',
      message: 'Jenis anggaran media tidak dikenal (gunakan STANDARD atau EXCEPTIONAL).',
      details: { allowed: ['STANDARD', 'EXCEPTIONAL'] },
    };
  }
  const size = args.sizeBytes;
  if (!Number.isSafeInteger(size) || size < 1) {
    return { ok: false, status: 400, code: 'INVALID_SIZE', message: 'Berkas gambar kosong.', details: {} };
  }
  if (size > EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'MEDIA_ABSOLUTE_LIMIT_EXCEEDED',
      message: `Gambar ${size} byte melebihi batas mutlak 500 KiB (${EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES} byte). Perkecil atau potong gambar, atau gunakan teks/tabel/rumus.`,
      details: { sizeBytes: size, limitBytes: EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES, budget },
    };
  }
  if (budget === 'STANDARD') {
    if (size > EXAM_MEDIA_STANDARD_MAX_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'MEDIA_BUDGET_EXCEEDED',
        message: `Gambar ${size} byte melebihi batas biasa 300 KiB (${EXAM_MEDIA_STANDARD_MAX_BYTES} byte). Kompres ulang, atau ajukan sebagai media pengecualian beralasan (maks. 500 KiB).`,
        details: { sizeBytes: size, limitBytes: EXAM_MEDIA_STANDARD_MAX_BYTES, exceptionalAvailable: true, budget },
      };
    }
    return { ok: true, budget, limitBytes: EXAM_MEDIA_STANDARD_MAX_BYTES, exceptionalReason: null };
  }
  if (!(EXAM_MEDIA_EXCEPTIONAL_ROLES as readonly string[]).includes(args.role)) {
    return {
      ok: false,
      status: 403,
      code: 'EXCEPTIONAL_MEDIA_ROLE_FORBIDDEN',
      message: 'Media pengecualian hanya dapat diajukan oleh Admin atau Guru mata pelajaran.',
      details: { budget },
    };
  }
  const reason = normalizeExceptionalReason(args.exceptionalReason);
  if (reason.length < EXAM_MEDIA_EXCEPTIONAL_REASON_MIN_CHARS || reason.length > EXAM_MEDIA_EXCEPTIONAL_REASON_MAX_CHARS) {
    return {
      ok: false,
      status: 400,
      code: 'EXCEPTIONAL_MEDIA_REASON_REQUIRED',
      message: `Media pengecualian wajib disertai alasan ${EXAM_MEDIA_EXCEPTIONAL_REASON_MIN_CHARS}–${EXAM_MEDIA_EXCEPTIONAL_REASON_MAX_CHARS} karakter (mis. "peta detail harus terbaca").`,
      details: { budget, minChars: EXAM_MEDIA_EXCEPTIONAL_REASON_MIN_CHARS, maxChars: EXAM_MEDIA_EXCEPTIONAL_REASON_MAX_CHARS },
    };
  }
  return { ok: true, budget, limitBytes: EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES, exceptionalReason: reason };
}
export const MAX_OBJECT_KEY_LENGTH = 512;
/** SL5 F33 decoded-resource bounds (decompression-bomb guard; readable diagrams/tables/formulas stay well within). */
export const MAX_EXAM_MEDIA_DIMENSION_PX = 8192;
export const MAX_EXAM_MEDIA_PIXELS = 16_777_216;

export type ExamMediaMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export const ALLOWED_EXAM_MEDIA_MIME_TYPES: readonly ExamMediaMimeType[] = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const EXT_BY_MIME: Readonly<Record<ExamMediaMimeType, string>> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
});

const MIME_BY_EXT: Readonly<Record<string, ExamMediaMimeType>> = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
});

/** Identical to the historical edge function and the `exam_media_assets.object_key` CHECK constraint. */
export const EXAM_MEDIA_KEY_REGEX =
  /^packages\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/;

/** Strict identifier segment accepted from clients (never silently rewritten). */
export const MEDIA_ID_SEGMENT_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

export interface ParsedExamMediaKey {
  readonly key: string;
  readonly paketId: string;
  readonly idSoal: string;
  readonly fileName: string;
  readonly extension: string;
  readonly impliedMime: ExamMediaMimeType;
  readonly segments: readonly [string, string, string, string];
}

/**
 * Parses and validates an object key. Returns null for anything that is not a canonical key, including traversal
 * (`..`), absolute paths, backslashes, NUL bytes, empty segments, over-long keys and unsupported extensions.
 */
export function parseExamMediaKey(raw: unknown): ParsedExamMediaKey | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_OBJECT_KEY_LENGTH) return null;
  if (raw !== raw.trim()) return null;
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) return null;
  const match = EXAM_MEDIA_KEY_REGEX.exec(raw);
  if (!match) return null;
  const parts = raw.split('/');
  if (parts.length !== 4) return null;
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') return null;
  }
  const extension = (match[3] ?? '').toLowerCase();
  const impliedMime = MIME_BY_EXT[extension];
  if (!impliedMime) return null;
  return {
    key: raw,
    paketId: match[1]!,
    idSoal: match[2]!,
    fileName: parts[3]!,
    extension,
    impliedMime,
    segments: [parts[0]!, parts[1]!, parts[2]!, parts[3]!],
  };
}

export function isAllowedMediaMime(value: unknown): value is ExamMediaMimeType {
  return typeof value === 'string' && (ALLOWED_EXAM_MEDIA_MIME_TYPES as readonly string[]).includes(value);
}

/** Builds a fresh immutable key; identifiers must already be strictly valid (no rewriting of client input). */
export function buildExamMediaKey(args: {
  paketId: string;
  idSoal: string;
  fileName: string;
  mimeType: ExamMediaMimeType;
  uuid?: string;
}): string {
  if (!MEDIA_ID_SEGMENT_REGEX.test(args.paketId) || !MEDIA_ID_SEGMENT_REGEX.test(args.idSoal)) {
    throw new Error('MEDIA_KEY_INVALID_SEGMENT');
  }
  const ext = EXT_BY_MIME[args.mimeType];
  const stem =
    String(args.fileName ?? '')
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 48) || 'gambar-soal';
  const uuid = args.uuid ?? crypto.randomUUID();
  const key = `packages/${args.paketId}/${args.idSoal}/${uuid}-${stem}.${ext}`;
  const parsed = parseExamMediaKey(key);
  if (!parsed || parsed.impliedMime !== args.mimeType) {
    throw new Error('MEDIA_KEY_GENERATION_FAILED');
  }
  return key;
}

export function detectImageMime(bytes: Uint8Array): ExamMediaMimeType | null {
  if (bytes.length < 12) return null;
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
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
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

export function hasDangerousMarkup(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 256)).toString('utf8').trim().toLowerCase();
  return head.includes('<svg') || head.includes('<script') || head.includes('<!doctype') || head.includes('<html');
}

export function sha256HexOf(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export interface ImageMetadataDetection {
  /** EXIF block present (may carry GPS/device data). Bytes are never rewritten server-side (orientation safety). */
  readonly exif: boolean;
  readonly xmp: boolean;
  readonly textChunks: boolean;
}

export interface ImageHeaderInspection {
  readonly width: number;
  readonly height: number;
  readonly metadata: ImageMetadataDetection;
}

function u16be(b: Uint8Array, i: number): number {
  return ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
}
function u32be(b: Uint8Array, i: number): number {
  return ((b[i] ?? 0) * 0x1000000) + (((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0));
}
function u16le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
}
function u24le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16);
}
function ascii(b: Uint8Array, i: number, n: number): string {
  return Buffer.from(b.subarray(i, i + n)).toString('latin1');
}

/**
 * Bounded header-only inspection (no pixel decoding, no transcoding): reads the declared dimensions and detects
 * privacy-relevant metadata. Returns null when the container header cannot be read safely.
 */
export function inspectImageHeader(bytes: Uint8Array, mime: ExamMediaMimeType): ImageHeaderInspection | null {
  if (mime === 'image/png') {
    if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') return null;
    let text = false;
    let exif = false;
    let xmp = false;
    // Walk chunks while they are well-formed (bounded); a malformed tail simply ends the metadata scan.
    let i = 8;
    for (let n = 0; n < 4096 && i + 8 <= bytes.length; n += 1) {
      const len = u32be(bytes, i);
      const type = ascii(bytes, i + 4, 4);
      if (!/^[A-Za-z]{4}$/.test(type) || len > bytes.length) break;
      if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
        text = true;
        if (type === 'iTXt' && ascii(bytes, i + 8, Math.min(len, 32)).startsWith('XML:com.adobe.xmp')) xmp = true;
      }
      if (type === 'eXIf') exif = true;
      if (type === 'IEND') break;
      i += 12 + len;
    }
    return { width: u32be(bytes, 16), height: u32be(bytes, 20), metadata: { exif, xmp, textChunks: text } };
  }
  if (mime === 'image/jpeg') {
    let exif = false;
    let xmp = false;
    let text = false;
    let i = 2;
    for (let n = 0; n < 4096 && i + 4 <= bytes.length; n += 1) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1] ?? 0;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const segLen = u16be(bytes, i + 2);
      if (segLen < 2 || i + 2 + segLen > bytes.length) return null;
      if (marker === 0xe1) {
        const head = ascii(bytes, i + 4, Math.min(segLen - 2, 29));
        if (head.startsWith('Exif')) exif = true;
        if (head.startsWith('http://ns.adobe.com/xap/1.0/')) xmp = true;
      }
      if (marker === 0xfe || marker === 0xed) text = true;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 7) return null;
        return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7), metadata: { exif, xmp, textChunks: text } };
      }
      i += 2 + segLen;
    }
    return null;
  }
  // WebP (RIFF): VP8 / VP8L / VP8X first chunk; EXIF / XMP chunks detected by name (bounded scan).
  if (bytes.length < 30) return null;
  const first = ascii(bytes, 12, 4);
  let width: number;
  let height: number;
  if (first === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    width = u16le(bytes, 26) & 0x3fff;
    height = u16le(bytes, 28) & 0x3fff;
  } else if (first === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    width = 1 + (((b1 & 0x3f) << 8) | b0);
    height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
  } else if (first === 'VP8X') {
    width = 1 + u24le(bytes, 24);
    height = 1 + u24le(bytes, 27);
  } else {
    return null;
  }
  let exif = false;
  let xmp = false;
  let i = 12;
  for (let n = 0; n < 4096 && i + 8 <= bytes.length; n += 1) {
    const type = ascii(bytes, i, 4);
    const len = u16le(bytes, i + 4) + (u16le(bytes, i + 6) * 0x10000);
    if (type === 'EXIF') exif = true;
    if (type === 'XMP ') xmp = true;
    if (len > bytes.length) break;
    i += 8 + len + (len % 2);
  }
  return { width, height, metadata: { exif, xmp, textChunks: false } };
}

export type MediaContentValidation =
  | {
      ok: true;
      mimeType: ExamMediaMimeType;
      sizeBytes: number;
      sha256Hex: string;
      width: number;
      height: number;
      metadataDetected: ImageMetadataDetection;
    }
  | { ok: false; code: string; message: string };

/** Same rejection codes as the historical edge function (client-compatible). */
export function validateExamMediaContent(args: {
  bytes: Uint8Array;
  declaredMime?: string | null;
  fileName?: string | null;
  /** New uploads: the SL6 absolute budget (default). */
  maxBytes?: number;
}): MediaContentValidation {
  const { bytes } = args;
  const maxBytes = Math.min(args.maxBytes ?? EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES, MAX_EXAM_MEDIA_BYTES);
  if (bytes.length === 0 || bytes.length > maxBytes) {
    return { ok: false, code: 'INVALID_SIZE', message: `Ukuran berkas harus antara 1 byte hingga ${maxBytes} byte.` };
  }
  const fileName = String(args.fileName ?? '');
  if (/\.(svg|html?|xhtml|js|mjs|php)$/i.test(fileName) || hasDangerousMarkup(bytes)) {
    return { ok: false, code: 'DANGEROUS_PAYLOAD', message: 'Konten SVG/HTML/skrip berbahaya ditolak.' };
  }
  const detected = detectImageMime(bytes);
  const declared = String(args.declaredMime ?? '').trim().toLowerCase();
  if (!detected || (declared !== '' && declared !== detected)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_OR_MISMATCHED_IMAGE',
      message: 'Hanya PNG, JPEG, atau WebP valid (lolos magic-byte) yang diizinkan.',
    };
  }
  const header = inspectImageHeader(bytes, detected);
  if (!header || !Number.isSafeInteger(header.width) || !Number.isSafeInteger(header.height) || header.width < 1 || header.height < 1) {
    return {
      ok: false,
      code: 'IMAGE_DIMENSIONS_UNREADABLE',
      message: 'Ukuran (lebar/tinggi) gambar tidak dapat dibaca dengan aman; simpan ulang gambar sebagai PNG, JPEG, atau WebP.',
    };
  }
  if (
    header.width > MAX_EXAM_MEDIA_DIMENSION_PX ||
    header.height > MAX_EXAM_MEDIA_DIMENSION_PX ||
    header.width * header.height > MAX_EXAM_MEDIA_PIXELS
  ) {
    return {
      ok: false,
      code: 'IMAGE_DIMENSIONS_EXCEEDED',
      message: `Resolusi gambar terlalu besar (maksimal ${MAX_EXAM_MEDIA_DIMENSION_PX} piksel per sisi dan ${MAX_EXAM_MEDIA_PIXELS} piksel total); perkecil gambar lalu unggah ulang.`,
    };
  }
  return {
    ok: true,
    mimeType: detected,
    sizeBytes: bytes.length,
    sha256Hex: sha256HexOf(bytes),
    width: header.width,
    height: header.height,
    metadataDetected: header.metadata,
  };
}

/** Strict base64 decoding (rejects silently-truncated or non-canonical payloads). */
export function decodeStrictBase64(raw: unknown, maxDecodedBytes = MAX_EXAM_MEDIA_BYTES): Uint8Array | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.replace(/\s+/g, '');
  if (compact.length === 0 || compact.length > Math.ceil((maxDecodedBytes * 4) / 3) + 8) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) return null;
  const buf = Buffer.from(compact, 'base64');
  if (buf.toString('base64') !== compact) return null;
  if (buf.length === 0 || buf.length > maxDecodedBytes) return null;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
