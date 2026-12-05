import {
  detectAndNormalizeSingleKeyPgk,
  normalizeQuestionTypeClient,
  sanitizeOptionText,
  sanitizeQuestionHtml,
  validateQuestionDraft,
} from '@/lib/questionSanitizer';
import { UNREADABLE_IMAGE_MARKER_PREFIX, UNSUPPORTED_OBJECT_MARKER_PREFIX } from '@/lib/smartImport/docxSafety';
import { htmlHasContent } from '@/lib/smartImport/schoolTemplate';
import type { SmartImportCandidateRow, SmartImportRepairField, SmartImportRepairIssue } from '@/lib/smartImport/types';
import type { QuestionType } from '@/types/domain';

/**
 * Lightweight, zero-heavy-dependency validation & quarantine recomputation
 * used both right after parsing and on every inline Admin edit in the preview dialog.
 */
export function recomputeSmartImportRows(
  rows: SmartImportCandidateRow[],
  existingQuestionIds: string[] = []
): SmartImportCandidateRow[] {
  const existingSet = new Set(existingQuestionIds.map((id) => id.trim().toUpperCase()));
  const seenCounts = new Map<string, number>();

  for (const r of rows) {
    if (!r.includeInCommit) continue;
    const key = r.id_soal.trim().toUpperCase();
    if (!key) continue;
    seenCounts.set(key, (seenCounts.get(key) ?? 0) + 1);
  }

  return rows.map((row) => {
    const stemClean = sanitizeQuestionHtml(row.pertanyaan_html, { allowPendingImportMedia: true });
    const optAClean = sanitizeOptionText(row.opsi_a, { allowPendingImportMedia: true });
    const optBClean = sanitizeOptionText(row.opsi_b, { allowPendingImportMedia: true });
    const optCClean = sanitizeOptionText(row.opsi_c, { allowPendingImportMedia: true });
    const optDClean = sanitizeOptionText(row.opsi_d, { allowPendingImportMedia: true });
    const optEClean = sanitizeOptionText(row.opsi_e, { allowPendingImportMedia: true });

    const assetIdsPresent = new Set<string>();
    const combinedHtml = [
      stemClean.html,
      optAClean.text,
      optBClean.text,
      optCClean.text,
      optDClean.text,
      optEClean.text,
    ].join('\n');
    const idRegex = /data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = idRegex.exec(combinedHtml)) !== null) {
      assetIdsPresent.add(m[1]!);
    }

    const availableAssetIds = new Set((row.mediaAssets ?? []).map((a) => a.id));
    const missingAssetRefs = Array.from(assetIdsPresent).filter((id) => !availableAssetIds.has(id));

    const combinedMedia = [
      ...row.detectedMedia.filter(
        (item) => item.sourceType === 'DOCX_DRAWING' || item.sourceType === 'DOCX_MEDIA'
      ),
      ...missingAssetRefs.map((missingId) => ({
        id: `missing-${missingId}`,
        sourceType: 'DOCX_MEDIA' as const,
        label: `Referensi media ${missingId}`,
        reason: 'Referensi gambar tidak ditemukan di arsip DOCX.',
      })),
      ...stemClean.detectedMedia,
      ...optAClean.detectedMedia,
      ...optBClean.detectedMedia,
      ...optCClean.detectedMedia,
      ...optDClean.detectedMedia,
      ...optEClean.detectedMedia,
    ];

    const rawJenis: QuestionType = normalizeQuestionTypeClient(row.jenis_soal);
    const pgkNorm = detectAndNormalizeSingleKeyPgk({
      jenis_soal: rawJenis,
      kunci_jawaban: row.kunci_jawaban,
      pertanyaan_html: stemClean.html,
    });
    const jenis: QuestionType = pgkNorm.jenis_soal;
    const normalizedKey = pgkNorm.kunci_jawaban;
    const normalizedFromSingleKeyPgk =
      pgkNorm.normalizedFromSingleKeyPgk || Boolean(row.normalizedFromSingleKeyPgk && jenis === 'PG');

    // For preview validation, treat resolved import media placeholders as valid media so valid DOCX images become READY (VALID)
    const previewStemHtml = stemClean.html.replace(
      /data-mas-import-media-id=["'][A-Za-z0-9_-]+["']/gi,
      'data-mas-media-key="packages/preview/Q00/00000000-0000-4000-8000-000000000000-preview.png"'
    );

    const issues = validateQuestionDraft({
      id_soal: row.id_soal,
      urutan: row.urutan,
      jenis_soal: jenis,
      pertanyaan_html: previewStemHtml,
      opsi_a: optAClean.text,
      opsi_b: optBClean.text,
      opsi_c: optCClean.text,
      opsi_d: optDClean.text,
      opsi_e: optEClean.text,
      kunci_jawaban: normalizedKey,
      poin: row.poin,
      status: row.status,
    }).filter((issue) => issue.field !== 'media');

    const normalizedId = row.id_soal.trim().toUpperCase();
    const isDuplicateInFile =
      row.includeInCommit && Boolean(normalizedId) && (seenCounts.get(normalizedId) ?? 0) > 1;
    const existsInTargetPackage = Boolean(normalizedId) && existingSet.has(normalizedId);

    const validationErrors = issues.map((i) => i.message);
    if (isDuplicateInFile) {
      validationErrors.push(`ID Soal "${row.id_soal.trim()}" duplikat di dalam berkas impor ini.`);
    }
    if (missingAssetRefs.length > 0) {
      validationErrors.push(
        `${missingAssetRefs.length} gambar tersemat gagal diekstrak dari dokumen. Sisipkan ulang gambar sebagai PNG/JPEG/WebP.`
      );
    }

    const validationWarnings: string[] = [];
    if (combinedMedia.length > 0) {
      validationWarnings.push(
        `${combinedMedia.length} gambar/media bermasalah atau tidak didukung (SVG/eksternal/rusak) dikarantina.`
      );
    }
    if (existsInTargetPackage) {
      validationWarnings.push(
        `ID "${row.id_soal.trim()}" sudah ada di paket tujuan (akan diperbarui jika mode Gabung/Update dipilih).`
      );
    }

    const rowStatus =
      validationErrors.length > 0
        ? 'ERROR'
        : validationWarnings.length > 0
          ? 'WARNING'
          : 'VALID';

    return {
      ...row,
      jenis_soal: jenis,
      pertanyaan_html: stemClean.html,
      opsi_a: optAClean.text,
      opsi_b: optBClean.text,
      opsi_c: optCClean.text,
      opsi_d: optDClean.text,
      opsi_e: optEClean.text,
      kunci_jawaban: normalizedKey || row.kunci_jawaban.trim().toUpperCase(),
      detectedMedia: combinedMedia,
      mathCount: (stemClean.html.match(/<math\b/gi) || []).length,
      hasRtl: stemClean.hasArabicRtl,
      hasJavanese: stemClean.hasJavanese,
      isDuplicateInFile,
      existsInTargetPackage,
      normalizedFromSingleKeyPgk,
      validationErrors,
      validationWarnings,
      rowStatus,
      ...withRepairState(
        { ...row, jenis_soal: jenis },
        rowStatus,
        [
          ['STEM', stemClean.html],
          ['OPSI_A', optAClean.text],
          ['OPSI_B', optBClean.text],
          ['OPSI_C', optCClean.text],
          ['OPSI_D', optDClean.text],
          ['OPSI_E', optEClean.text],
        ],
        availableAssetIds
      ),
    };
  });
}

const KEY_FACT_CODES = new Set(['MARKER_MISSING', 'MARKER_INVALID', 'KEY_MISSING', 'PG_MULTIPLE_KEYS']);
const TYPE_FACT_CODES = new Set(['TYPE_INFERRED_FROM_LEGACY', 'PGK_SINGLE_KEY_TO_PG', 'ROW_KIND_MISMATCH', 'BS_USES_JAWABAN_ROWS', 'PG_MULTIPLE_KEYS']);
/** Re-derived from the CURRENT content on every recompute (never trusted from parse time). */
const CONTENT_FACT_CODES = new Set(['STEM_EMPTY', 'OPTION_EMPTY', 'OPTIONS_INCOMPLETE']);
const OPTION_FIELDS: SmartImportRepairField[] = ['OPSI_A', 'OPSI_B', 'OPSI_C', 'OPSI_D', 'OPSI_E'];

function fieldLabel(field: SmartImportRepairField, jenis: QuestionType): string {
  if (field === 'STEM') return 'soal';
  const idx = OPTION_FIELDS.indexOf(field);
  if (idx >= 0) return jenis === 'BS' ? `pernyataan ${idx + 1}` : `opsi ${'ABCDE'[idx]}`;
  return field.toLowerCase();
}

/**
 * SL6 field-level repair list. Content facts (unreadable images, unsupported Word objects, missing media, empty
 * stem/options) are recomputed from the current text, so a repair clears them immediately; key/type parse facts are
 * cleared only by an explicit teacher review (`keyReviewed` / `typeReviewed`) and validation still applies.
 */
export function computeRepairIssues(
  row: SmartImportCandidateRow,
  fields: ReadonlyArray<readonly [SmartImportRepairField, string]>,
  availableAssetIds: ReadonlySet<string>
): SmartImportRepairIssue[] {
  const jenis = row.jenis_soal;
  const issues: SmartImportRepairIssue[] = [];
  for (const fact of row.importIssues ?? []) {
    if (CONTENT_FACT_CODES.has(fact.code)) continue;
    if (KEY_FACT_CODES.has(fact.code) && row.keyReviewed) continue;
    if (TYPE_FACT_CODES.has(fact.code) && row.typeReviewed) continue;
    issues.push(fact);
  }
  for (const [field, html] of fields) {
    const label = fieldLabel(field, jenis);
    const unreadable = html.split(UNREADABLE_IMAGE_MARKER_PREFIX).length - 1;
    if (unreadable > 0) {
      issues.push({
        code: 'IMAGE_UNREADABLE',
        field,
        severity: 'BLOCKING',
        message: `Gambar ${label} tidak terbaca${unreadable > 1 ? ` (${unreadable} gambar)` : ''}. Unggah gambar pengganti.`,
      });
    }
    const objectMatches = html.match(/\[OBJEK WORD BELUM DIDUKUNG:\s*([^\]]{1,60})\]/g) ?? [];
    for (const m of objectMatches) {
      const kind = m.replace(UNSUPPORTED_OBJECT_MARKER_PREFIX, '').replace(/\]$/, '').trim();
      issues.push({
        code: /persamaan/i.test(kind) ? 'FORMULA_UNSUPPORTED' : /grafik|SmartArt|bentuk/i.test(kind) ? 'OBJECT_UNSUPPORTED' : 'OBJECT_UNSUPPORTED',
        field,
        severity: 'BLOCKING',
        message: /persamaan/i.test(kind)
          ? `Rumus/objek lama pada ${label} belum dapat ditampilkan. Ketik ulang rumus (mis. x² atau H₂O) atau unggah gambar rumus.`
          : `Objek Word (${kind}) pada ${label} belum dapat dikonversi. Unggah gambar pengganti atau ketik ulang isinya.`,
      });
    }
    const importIds = Array.from(html.matchAll(/data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi), (mm) => mm[1]!);
    if (importIds.some((id) => !availableAssetIds.has(id))) {
      issues.push({ code: 'MEDIA_MISSING', field, severity: 'BLOCKING', message: `Gambar ${label} belum tersedia. Unggah gambar pengganti.` });
    }
    if (/<table\b/i.test(html) && /<table\b[^>]*>\s*<\/table>|<tr\b[^>]*>\s*<\/tr>/i.test(html)) {
      issues.push({ code: 'TABLE_NEEDS_REPAIR', field, severity: 'WARNING', message: `Tabel pada ${label} perlu diperbaiki (ada baris/tabel kosong).` });
    }
  }
  const placementField = (placement: string): SmartImportRepairField => {
    if (placement === 'STEM') return 'STEM';
    const m = /^(?:OPSI_([A-E])|PERNYATAAN_([1-5]))$/.exec(placement);
    if (!m) return 'STEM';
    const idx = m[1] ? 'ABCDE'.indexOf(m[1]) : Number(m[2]) - 1;
    return OPTION_FIELDS[Math.max(0, Math.min(4, idx))]!;
  };
  for (const asset of row.mediaAssets ?? []) {
    const field = placementField(asset.placement);
    const label = fieldLabel(field, jenis);
    if (asset.budgetCheck === 'TOO_LARGE') {
      issues.push({ code: 'MEDIA_TOO_LARGE', field, severity: 'BLOCKING', message: `Gambar ${label} tidak dapat dibuat ringan tanpa kehilangan keterbacaan (> 500 KiB). Ganti gambar atau gunakan teks/tabel/rumus.` });
    } else if (asset.budgetCheck === 'EXCEPTIONAL_NEEDED' && String(asset.exceptionalReason ?? '').trim().length < 10) {
      issues.push({ code: 'MEDIA_NEEDS_EXCEPTIONAL_REASON', field, severity: 'BLOCKING', message: `Gambar ${label} memerlukan lebih dari 300 KiB agar terbaca. Isi alasan media pengecualian (maks. 500 KiB) atau ganti gambar.` });
    }
  }
  if (row.importIssues) {
    const stem = fields.find(([f]) => f === 'STEM')?.[1] ?? '';
    if (!htmlHasContent(stem)) {
      issues.push({ code: 'STEM_EMPTY', field: 'STEM', severity: 'BLOCKING', message: 'Isi soal kosong.' });
    }
    const optionCount = Math.min(5, Math.max(row.importOptionCount ?? 0, 0));
    let filled = 0;
    for (let i = 0; i < 5; i += 1) {
      const html = fields.find(([f]) => f === OPTION_FIELDS[i])?.[1] ?? '';
      if (htmlHasContent(html)) filled += 1;
      else if (i < optionCount) {
        issues.push({ code: 'OPTION_EMPTY', field: OPTION_FIELDS[i]!, severity: 'BLOCKING', message: `Isi ${fieldLabel(OPTION_FIELDS[i]!, jenis)} kosong.` });
      }
    }
    const min = jenis === 'BS' ? 1 : 2;
    if (filled < min) {
      issues.push({
        code: 'OPTIONS_INCOMPLETE',
        field: 'STRUKTUR',
        severity: 'BLOCKING',
        message: jenis === 'BS' ? 'Pernyataan Benar/Salah belum ada.' : 'Pilihan jawaban belum lengkap (minimal 2).',
      });
    }
  }
  return issues;
}

function withRepairState(
  row: SmartImportCandidateRow,
  rowStatus: SmartImportCandidateRow['rowStatus'],
  fields: ReadonlyArray<readonly [SmartImportRepairField, string]>,
  availableAssetIds: ReadonlySet<string>
): Pick<SmartImportCandidateRow, 'repairIssues' | 'readiness'> {
  const repairIssues = computeRepairIssues(row, fields, availableAssetIds);
  const blocked = rowStatus === 'ERROR' || repairIssues.some((i) => i.severity === 'BLOCKING');
  return { repairIssues, readiness: blocked ? 'NEEDS_REPAIR' : 'READY' };
}
