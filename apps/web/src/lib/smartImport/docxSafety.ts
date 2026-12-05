/**
 * SL6 Smart Import — DOCX/XLSX resource & content safety (pure, dependency-free).
 *
 * 1. `assertSafeOfficeArchive` reads the ZIP central directory WITHOUT inflating anything and rejects archives that
 *    are too large, have too many entries, expand too much (zip bomb), use ZIP64/encryption, or contain unsafe entry
 *    names (absolute paths, `..`, backslashes, NUL). It runs before JSZip/mammoth/read-excel-file touch the bytes.
 * 2. `markUnsupportedWordObjects` replaces Word constructs that the converter would silently drop (embedded OLE
 *    objects such as legacy Equation Editor/MathType, charts, SmartArt, shapes/text boxes, VML without an image)
 *    with a visible, translatable repair marker kept at the exact position, so the importer can report the question
 *    and field and the teacher can repair it. Nothing is fetched: external relationships are only counted.
 */

export const OFFICE_IMPORT_LIMITS = Object.freeze({
  maxFileBytes: 25 * 1024 * 1024,
  maxEntries: 1_000,
  maxTotalUncompressedBytes: 96 * 1024 * 1024,
  maxEntryUncompressedBytes: 48 * 1024 * 1024,
  /** Per-entry expansion ratio considered a bomb when the entry is also larger than 1 MiB. */
  maxCompressionRatio: 200,
});

export class OfficeArchiveRejectedError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OfficeArchiveRejectedError';
    this.code = code;
  }
}

export interface OfficeArchiveSummary {
  entries: number;
  totalUncompressedBytes: number;
  names: string[];
}

const SIG_EOCD = 0x06054b50;
const SIG_CDH = 0x02014b50;

function u16(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24)) >>> 0;
}

export function assertSafeOfficeArchive(bytes: Uint8Array, limits = OFFICE_IMPORT_LIMITS): OfficeArchiveSummary {
  const reject = (code: string, message: string): never => {
    throw new OfficeArchiveRejectedError(code, message);
  };
  if (bytes.byteLength === 0) reject('ARCHIVE_EMPTY', 'Berkas kosong.');
  if (bytes.byteLength > limits.maxFileBytes) {
    reject('ARCHIVE_TOO_LARGE', `Berkas ${(bytes.byteLength / 1048576).toFixed(1)} MiB melebihi batas ${limits.maxFileBytes / 1048576} MiB. Pecah dokumen atau kompres gambarnya.`);
  }
  if (u32(bytes, 0) !== 0x04034b50) reject('ARCHIVE_NOT_ZIP', 'Berkas bukan dokumen Office (.docx/.xlsx) yang valid atau rusak.');
  // End of central directory: last 22..(22+65535) bytes.
  let eocd = -1;
  const minPos = Math.max(0, bytes.byteLength - 22 - 65535);
  for (let i = bytes.byteLength - 22; i >= minPos; i -= 1) {
    if (u32(bytes, i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) reject('ARCHIVE_CORRUPT', 'Struktur dokumen rusak (direktori ZIP tidak ditemukan).');
  const entries = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    reject('ARCHIVE_ZIP64_UNSUPPORTED', 'Dokumen berformat ZIP64 tidak didukung untuk impor soal.');
  }
  if (entries > limits.maxEntries) reject('ARCHIVE_TOO_MANY_ENTRIES', `Dokumen berisi ${entries} bagian (maks. ${limits.maxEntries}).`);
  if (cdOffset + cdSize > eocd) reject('ARCHIVE_CORRUPT', 'Struktur dokumen rusak (direktori ZIP tidak konsisten).');

  let p = cdOffset;
  let total = 0;
  const names: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (let n = 0; n < entries; n += 1) {
    if (p + 46 > bytes.byteLength || u32(bytes, p) !== SIG_CDH) reject('ARCHIVE_CORRUPT', 'Struktur dokumen rusak (entri ZIP tidak valid).');
    const flags = u16(bytes, p + 8);
    const compressed = u32(bytes, p + 20);
    const uncompressed = u32(bytes, p + 24);
    const nameLen = u16(bytes, p + 28);
    const extraLen = u16(bytes, p + 30);
    const commentLen = u16(bytes, p + 32);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (flags & 0x1) reject('ARCHIVE_ENCRYPTED', 'Dokumen terenkripsi/berkata sandi tidak dapat diimpor. Simpan ulang tanpa kata sandi.');
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) reject('ARCHIVE_ZIP64_UNSUPPORTED', 'Dokumen berformat ZIP64 tidak didukung.');
    if (!name || name.includes('\u0000') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').some((seg) => seg === '..')) {
      reject('ARCHIVE_UNSAFE_PATH', 'Dokumen berisi nama bagian yang tidak aman dan ditolak.');
    }
    if (uncompressed > limits.maxEntryUncompressedBytes) {
      reject('ARCHIVE_ENTRY_TOO_LARGE', `Bagian dokumen "${name.slice(0, 60)}" terlalu besar setelah dibuka.`);
    }
    if (uncompressed > 1024 * 1024 && compressed > 0 && uncompressed / compressed > limits.maxCompressionRatio) {
      reject('ARCHIVE_EXPANSION_SUSPICIOUS', 'Dokumen memiliki rasio kompresi tidak wajar (indikasi zip bomb) dan ditolak.');
    }
    total += uncompressed;
    if (total > limits.maxTotalUncompressedBytes) {
      reject('ARCHIVE_EXPANDS_TOO_MUCH', `Isi dokumen setelah dibuka melebihi ${limits.maxTotalUncompressedBytes / 1048576} MiB.`);
    }
    names.push(name);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, totalUncompressedBytes: total, names };
}

export const UNSUPPORTED_OBJECT_MARKER_PREFIX = '[OBJEK WORD BELUM DIDUKUNG:';
export const UNREADABLE_IMAGE_MARKER_PREFIX = '[GAMBAR TIDAK TERBACA';

export type UnsupportedWordObjectKind = 'OLE' | 'CHART' | 'SMARTART' | 'SHAPE' | 'VML';

const KIND_LABEL: Record<UnsupportedWordObjectKind, string> = {
  OLE: 'objek tersemat/persamaan lama',
  CHART: 'grafik Word',
  SMARTART: 'SmartArt',
  SHAPE: 'bentuk atau kotak teks',
  VML: 'gambar format lama',
};

export function unsupportedObjectMarker(kind: UnsupportedWordObjectKind): string {
  return `${UNSUPPORTED_OBJECT_MARKER_PREFIX} ${KIND_LABEL[kind]}]`;
}

function markerRun(kind: UnsupportedWordObjectKind): string {
  return `<w:t xml:space="preserve"> ${unsupportedObjectMarker(kind)} </w:t>`;
}

function classifyDrawingLike(xml: string): UnsupportedWordObjectKind | null {
  if (/<c:chart\b|drawingml\/2006\/chart/.test(xml)) return 'CHART';
  if (/<dgm:relIds\b|drawingml\/2006\/diagram/.test(xml)) return 'SMARTART';
  if (/<wps:wsp\b|<wpg:wgp\b/.test(xml) && !/<pic:pic\b/.test(xml)) return 'SHAPE';
  return null;
}

export interface UnsupportedWordObjectScan {
  xml: string;
  counts: Record<UnsupportedWordObjectKind, number>;
  floatingImages: number;
}

/** Replaces silently-dropped Word constructs with visible repair markers (document.xml text in, text out). */
export function markUnsupportedWordObjects(documentXml: string): UnsupportedWordObjectScan {
  const counts: Record<UnsupportedWordObjectKind, number> = { OLE: 0, CHART: 0, SMARTART: 0, SHAPE: 0, VML: 0 };
  let xml = documentXml;
  // Markup Compatibility blocks first (charts/SmartArt/shapes usually live here with a VML fallback).
  xml = xml.replace(/<mc:AlternateContent\b[\s\S]*?<\/mc:AlternateContent>/g, (block) => {
    const kind = classifyDrawingLike(block);
    if (!kind) return block;
    counts[kind] += 1;
    return markerRun(kind);
  });
  xml = xml.replace(/<w:drawing\b[\s\S]*?<\/w:drawing>/g, (block) => {
    const kind = classifyDrawingLike(block);
    if (!kind) return block;
    counts[kind] += 1;
    return markerRun(kind);
  });
  xml = xml.replace(/<w:object\b[\s\S]*?<\/w:object>/g, () => {
    counts.OLE += 1;
    return markerRun('OLE');
  });
  xml = xml.replace(/<w:pict\b[\s\S]*?<\/w:pict>/g, (block) => {
    if (/<v:imagedata\b/.test(block) && !/<v:textbox\b/.test(block)) return block;
    counts.VML += 1;
    return markerRun(/<v:textbox\b/.test(block) ? 'SHAPE' : 'VML');
  });
  const floatingImages = (xml.match(/<wp:anchor\b/g) ?? []).length;
  return { xml, counts, floatingImages };
}

/** Counts external (linked) targets in a relationships part; they are NEVER fetched. */
export function countExternalRelationships(relsXml: string): { total: number; images: number } {
  const rels = relsXml.match(/<Relationship\b[^>]*>/g) ?? [];
  let total = 0;
  let images = 0;
  for (const r of rels) {
    if (!/TargetMode="External"/i.test(r)) continue;
    total += 1;
    if (/relationships\/image"/i.test(r)) images += 1;
  }
  return { total, images };
}

/** Rejects malformed XML parts before conversion (returns a readable message or null). */
export function describeMalformedXml(xml: string): string | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const err = doc.getElementsByTagName('parsererror')[0];
  return err ? 'Isi dokumen Word rusak (XML tidak valid). Buka lalu simpan ulang dokumen di Word, kemudian unggah kembali.' : null;
}
