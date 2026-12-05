import { computeSha256Hex, prepareExamMediaVariants, stripImageBinaryMetadata, ExamMediaError } from '@/lib/examMedia';
import type { SmartImportCandidateRow, SmartImportMediaAsset, SmartImportMediaPlacement, SmartImportRepairField } from './types';

/**
 * SL6 pure repair operations for the Smart Import draft workspace. Each operation returns a NEW row; the caller
 * recomputes diagnostics afterwards. Successfully imported content is never discarded: replacing an image only
 * swaps the repair marker (or the previous image of that same field) and keeps everything else.
 */
export type RepairTextField = 'pertanyaan_html' | 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e';

export const FIELD_TO_COLUMN: Record<Exclude<SmartImportRepairField, 'JENIS' | 'KUNCI' | 'STRUKTUR'>, RepairTextField> = {
  STEM: 'pertanyaan_html',
  OPSI_A: 'opsi_a',
  OPSI_B: 'opsi_b',
  OPSI_C: 'opsi_c',
  OPSI_D: 'opsi_d',
  OPSI_E: 'opsi_e',
};

export type ImageField = keyof typeof FIELD_TO_COLUMN;

const REPAIR_MARKER_RE = /\s*\[(?:GAMBAR TIDAK TERBACA|OBJEK WORD BELUM DIDUKUNG):[^\]]{0,80}\]\s*/;
const IMPORT_IMG_RE = /<img\b[^>]*data-mas-import-media-id=["']([A-Za-z0-9_-]+)["'][^>]*>/i;

export function placementFor(field: ImageField, jenis: SmartImportCandidateRow['jenis_soal']): SmartImportMediaPlacement {
  if (field === 'STEM') return 'STEM';
  const idx = ['OPSI_A', 'OPSI_B', 'OPSI_C', 'OPSI_D', 'OPSI_E'].indexOf(field);
  return jenis === 'BS' ? (`PERNYATAAN_${idx + 1}` as SmartImportMediaPlacement) : field;
}

function escAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function importImgTag(asset: Pick<SmartImportMediaAsset, 'id' | 'width' | 'height' | 'altText'>): string {
  return `<img data-mas-import-media-id="${asset.id}" data-mas-media-w="${asset.width}" data-mas-media-h="${asset.height}" alt="${escAttr(asset.altText)}" />`;
}

function referencedIds(row: SmartImportCandidateRow): Set<string> {
  const all = [row.pertanyaan_html, row.opsi_a, row.opsi_b, row.opsi_c, row.opsi_d, row.opsi_e].join('\n');
  return new Set(Array.from(all.matchAll(/data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi), (m) => m[1]!));
}

function pruneAssets(row: SmartImportCandidateRow): SmartImportCandidateRow {
  const refs = referencedIds(row);
  return { ...row, mediaAssets: row.mediaAssets.filter((a) => refs.has(a.id)) };
}

/** Puts `asset` into `field`: replaces the first repair marker, else the field's existing import image, else appends. */
export function attachImageToField(row: SmartImportCandidateRow, field: ImageField, asset: SmartImportMediaAsset): SmartImportCandidateRow {
  const column = FIELD_TO_COLUMN[field];
  const tag = importImgTag(asset);
  const html = row[column] ?? '';
  let next: string;
  if (REPAIR_MARKER_RE.test(html)) next = html.replace(REPAIR_MARKER_RE, ` ${tag} `).trim();
  else if (IMPORT_IMG_RE.test(html)) next = html.replace(IMPORT_IMG_RE, tag);
  else next = field === 'STEM' ? `${html}${html ? '\n' : ''}<p>${tag}</p>` : `${html}${html ? ' ' : ''}${tag}`;
  const placed: SmartImportMediaAsset = { ...asset, placement: placementFor(field, row.jenis_soal) };
  return pruneAssets({ ...row, [column]: next, mediaAssets: [...row.mediaAssets.filter((a) => a.id !== asset.id), placed] });
}

export function removeImageFromField(row: SmartImportCandidateRow, field: ImageField, assetId: string): SmartImportCandidateRow {
  const column = FIELD_TO_COLUMN[field];
  const re = new RegExp(`<img\\b[^>]*data-mas-import-media-id=["']${assetId.replace(/[^A-Za-z0-9_-]/g, '')}["'][^>]*>`, 'gi');
  return pruneAssets({ ...row, [column]: (row[column] ?? '').replace(re, '').replace(/<p>\s*<\/p>/g, '').trim() });
}

export function assetsInField(row: SmartImportCandidateRow, field: ImageField): SmartImportMediaAsset[] {
  const html = row[FIELD_TO_COLUMN[field]] ?? '';
  const ids = new Set(Array.from(html.matchAll(/data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi), (m) => m[1]!));
  return row.mediaAssets.filter((a) => ids.has(a.id));
}

/** Builds a metadata-free staged asset and pre-checks it against the 300/500 KiB budget (no upload yet). */
export async function stageRepairAsset(params: {
  rowKey: string;
  field: ImageField;
  bytes: Uint8Array;
  mimeType: SmartImportMediaAsset['mimeType'];
  width: number;
  height: number;
  altText: string;
  now?: number;
}): Promise<SmartImportMediaAsset> {
  const clean = stripImageBinaryMetadata(params.bytes, params.mimeType);
  const sha = await computeSha256Hex(clean);
  let budgetCheck: SmartImportMediaAsset['budgetCheck'] = 'OK';
  try {
    const prepared = await prepareExamMediaVariants(clean, params.mimeType);
    budgetCheck = prepared.budget === 'EXCEPTIONAL' ? 'EXCEPTIONAL_NEEDED' : 'OK';
  } catch (err) {
    if (err instanceof ExamMediaError && err.code === 'MEDIA_TOO_LARGE_FOR_BUDGET') budgetCheck = 'TOO_LARGE';
    else throw err;
  }
  const id = `repair_${params.rowKey}_${params.field}_${(params.now ?? Date.now()).toString(36)}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
  return {
    id,
    placement: params.field === 'STEM' ? 'STEM' : (params.field as SmartImportMediaPlacement),
    fileName: `perbaikan-${params.field.toLowerCase()}.${params.mimeType === 'image/jpeg' ? 'jpg' : params.mimeType.split('/')[1]}`,
    mimeType: params.mimeType,
    bytes: clean,
    width: params.width,
    height: params.height,
    sizeBytes: clean.byteLength,
    sha256Hex: sha,
    altText: params.altText,
    suppliedByRepair: true,
    budgetCheck,
  };
}

/** Pre-checks extracted assets that exceed the ordinary budget (cheap filter first; heavy work only when needed). */
export async function precheckRowBudgets(rows: SmartImportCandidateRow[], standardMaxBytes: number): Promise<SmartImportCandidateRow[]> {
  const out: SmartImportCandidateRow[] = [];
  for (const row of rows) {
    const assets: SmartImportMediaAsset[] = [];
    for (const a of row.mediaAssets) {
      if (a.budgetCheck || a.sizeBytes <= standardMaxBytes) {
        assets.push(a.budgetCheck ? a : { ...a, budgetCheck: 'OK' });
        continue;
      }
      try {
        const prepared = await prepareExamMediaVariants(a.bytes, a.mimeType);
        assets.push({ ...a, budgetCheck: prepared.budget === 'EXCEPTIONAL' ? 'EXCEPTIONAL_NEEDED' : 'OK' });
      } catch (err) {
        assets.push({ ...a, budgetCheck: err instanceof ExamMediaError && err.code === 'MEDIA_TOO_LARGE_FOR_BUDGET' ? 'TOO_LARGE' : 'TOO_LARGE' });
      }
    }
    out.push({ ...row, mediaAssets: assets });
  }
  return out;
}
