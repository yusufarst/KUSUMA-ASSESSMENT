import type { DetectedUnsupportedMedia } from '@/lib/questionSanitizer';
import type { QuestionType } from '@/types/domain';

export type SmartImportFormat = 'DOCX' | 'XLSX' | 'CSV' | 'TXT';

export type SmartImportRowStatus = 'VALID' | 'WARNING' | 'ERROR';

export type SmartImportCommitMode = 'MERGE_UPSERT' | 'REPLACE_PACKAGE';

export interface SmartImportCandidateRow {
  rowKey: string;
  sourceRowNumber: number;
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  includeInCommit: boolean;
  detectedMedia: DetectedUnsupportedMedia[];
  mediaAssets: SmartImportMediaAsset[];
  mathCount: number;
  hasRtl: boolean;
  hasJavanese: boolean;
  isDuplicateInFile: boolean;
  existsInTargetPackage: boolean;
  normalizedFromSingleKeyPgk?: boolean;
  validationErrors: string[];
  validationWarnings: string[];
  rowStatus: SmartImportRowStatus;
  /** SL6: question number as written in the source document (template "No" or sequence). */
  displayNumber?: number;
  /** SL6: parse-time facts from the universal template (markers, legacy type, structure). */
  importIssues?: SmartImportRepairIssue[];
  /** SL6: number of JAWABAN/PERNYATAAN rows read for this question. */
  importOptionCount?: number;
  /** SL6: the teacher reviewed/edited the answer key (clears marker/key parse facts; validation still applies). */
  keyReviewed?: boolean;
  /** SL6: the teacher reviewed/changed the question type (clears legacy-type facts). */
  typeReviewed?: boolean;
  /** SL6: field-level repair list recomputed after every edit. */
  repairIssues?: SmartImportRepairIssue[];
  /** SL6: READY when nothing blocks saving; NEEDS_REPAIR otherwise. */
  readiness?: 'READY' | 'NEEDS_REPAIR';
  /** SL6: already saved to the bank in an earlier partial commit of this draft. */
  committed?: boolean;
}

export type SmartImportRepairField =
  | 'JENIS'
  | 'STEM'
  | 'KUNCI'
  | 'STRUKTUR'
  | 'OPSI_A'
  | 'OPSI_B'
  | 'OPSI_C'
  | 'OPSI_D'
  | 'OPSI_E';

export interface SmartImportRepairIssue {
  code: string;
  field: SmartImportRepairField;
  severity: 'BLOCKING' | 'WARNING';
  message: string;
}

export interface SmartImportProgress {
  phase: 'LOADING_PARSER' | 'EXTRACTING' | 'CONVERTING_MATH' | 'VALIDATING' | 'DONE';
  processed: number;
  total: number;
  message: string;
}

export type SmartImportMediaPlacement =
  | 'STEM'
  | 'OPSI_A'
  | 'OPSI_B'
  | 'OPSI_C'
  | 'OPSI_D'
  | 'OPSI_E'
  | 'PERNYATAAN_1'
  | 'PERNYATAAN_2'
  | 'PERNYATAAN_3'
  | 'PERNYATAAN_4'
  | 'PERNYATAAN_5';

export interface SmartImportMediaAsset {
  id: string;
  placement: SmartImportMediaPlacement;
  fileName: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: Uint8Array;
  width: number;
  height: number;
  sizeBytes: number;
  sha256Hex: string;
  altText: string;
  previewUrl?: string;
  /** SL6: justification when this image needs the exceptional 500 KiB budget (ADMIN/GURU, enforced server-side). */
  exceptionalReason?: string;
  /** SL6: true when the image was supplied in the repair workspace (replacing a failed/unsupported element). */
  suppliedByRepair?: boolean;
  /** SL6: result of the client budget pre-check (300 KiB ordinary / 500 KiB exceptional). */
  budgetCheck?: 'OK' | 'EXCEPTIONAL_NEEDED' | 'TOO_LARGE';
}

export interface SmartImportPackageMetadata {
  kode_paket?: string;
  nama_paket?: string;
  mata_pelajaran?: string;
  durasi_menit?: number;
  mode_penggunaan?: 'UJIAN_RESMI' | 'LATIHAN';
  tampilkan_skor_latihan?: boolean;
}

export interface SmartImportParseResult {
  format: SmartImportFormat;
  fileName: string;
  detectedSheetOrSection: string;
  detectedPackageMetadata?: SmartImportPackageMetadata | null;
  rows: SmartImportCandidateRow[];
  totalExtractedMediaCount: number;
  quarantinedMediaCount: number;
  quarantinedMediaItems: Array<{ rowKey: string; id_soal: string; media: DetectedUnsupportedMedia }>;
  ommlEquationsConverted: number;
  unsupportedMathWarnings: string[];
  parseNotes: string[];
}
