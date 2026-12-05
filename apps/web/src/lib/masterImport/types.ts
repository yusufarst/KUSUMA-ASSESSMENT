export type MasterEntityKind =
  | 'RUANG'
  | 'SESI_UJIAN'
  | 'PENGAWAS'
  | 'SISWA'
  | 'PENUGASAN_PENGAWAS'
  | 'PESERTA_UJIAN';

export type MasterImportCommitStrategy = 'INSERT_ONLY' | 'UPSERT_SAFE';

export type MasterRowDisposition =
  | 'NEW'
  | 'UPDATE'
  | 'SKIP_EXISTING'
  | 'WARNING'
  | 'ERROR';

export interface MasterImportProgress {
  phase: 'PARSING' | 'VALIDATING' | 'COMMITTING' | 'DONE';
  entityLabel: string;
  processed: number;
  total: number;
  message: string;
}

export interface StagedMasterRowBase {
  rowKey: string;
  entityKind: MasterEntityKind;
  sheetName: string;
  sourceRowNumber: number;
  logicalKey: string;
  summaryTitle: string;
  summaryDetail: string;
  disposition: MasterRowDisposition;
  issues: string[];
  warnings: string[];
  existingAction: 'NONE' | 'EXISTS_IN_DB';
  includeInCommit: boolean;
}

export interface StagedRoomRow extends StagedMasterRowBase {
  entityKind: 'RUANG';
  payload: {
    ruang_id: string;
    nama_ruang: string;
    kapasitas: number;
    status: 'AKTIF' | 'NONAKTIF';
  };
}

export interface StagedSessionRow extends StagedMasterRowBase {
  entityKind: 'SESI_UJIAN';
  payload: {
    sesi_id: string;
    nama_sesi: string;
    tanggal: string;
    jam_mulai: string;
    jam_selesai: string;
    durasi_menit: number;
    token: string;
    show_score_after_submit: boolean;
    status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
  };
}

export interface StagedProctorRow extends StagedMasterRowBase {
  entityKind: 'PENGAWAS';
  payload: {
    id_pengawas: string;
    nama: string;
    username: string;
    initial_password: string;
    status: 'AKTIF' | 'NONAKTIF';
  };
}

export interface StagedStudentRow extends StagedMasterRowBase {
  entityKind: 'SISWA';
  payload: {
    id_siswa: string;
    nis: string;
    nama: string;
    kelas: string;
    username: string;
    initial_password: string;
    status: 'AKTIF' | 'NONAKTIF';
  };
}

export interface StagedProctorAssignmentRow extends StagedMasterRowBase {
  entityKind: 'PENUGASAN_PENGAWAS';
  payload: {
    id_penugasan: string;
    sesi_id: string;
    id_pengawas: string;
    ruang_id: string;
    status: 'AKTIF' | 'NONAKTIF';
  };
}

export interface StagedParticipantRow extends StagedMasterRowBase {
  entityKind: 'PESERTA_UJIAN';
  payload: {
    peserta_id: string;
    sesi_id: string;
    id_siswa: string;
    student_ref_input: string;
    paket_id: string;
    mapel: string;
    ruang_id: string;
    status: 'AKTIF' | 'NONAKTIF';
    pilihan_status: string;
  };
}

export type StagedMasterRow =
  | StagedRoomRow
  | StagedSessionRow
  | StagedProctorRow
  | StagedStudentRow
  | StagedProctorAssignmentRow
  | StagedParticipantRow;

export interface MasterImportSheetSummary {
  entityKind: MasterEntityKind;
  sheetName: string;
  totalRows: number;
  newCount: number;
  updateCount: number;
  skipCount: number;
  warningCount: number;
  errorCount: number;
}

export interface MasterImportParsePlan {
  fileName: string;
  strategy: MasterImportCommitStrategy;
  detectedSheets: string[];
  ignoredSheets: string[];
  rows: StagedMasterRow[];
  sheetSummaries: MasterImportSheetSummary[];
  ambiguousPackageNotes: string[];
}

export interface EphemeralProvisionReceipt {
  role: 'SISWA' | 'PENGAWAS';
  entityId: string;
  nama: string;
  kelas: string;
  username: string;
  tempPin: string;
}

export interface MasterImportCommitResult {
  insertedCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  batchCount: number;
  errors: Array<{ rowKey: string; entityKind: MasterEntityKind; sourceRowNumber: number; message: string }>;
  provisionReceipts: EphemeralProvisionReceipt[];
}
