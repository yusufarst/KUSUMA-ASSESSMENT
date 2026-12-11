export type UserRole = 'SISWA' | 'STUDENT_PORTAL' | 'GURU' | 'PENGAWAS' | 'ADMIN';

export type QuestionType = 'PG' | 'PGK' | 'BS';

export type ExamScript =
  | 'latin'
  | 'jawa-noto'
  | 'jawa-text'
  | 'jawa-ngayogyan'
  | 'arab';

export type ExamFontSize = 'standard' | 'medium' | 'large';

export type ThemePreference = 'light' | 'dark' | 'system';

export type LocaleCode = 'id' | 'en';

export interface ActiveAttemptSelection {
  mode: 'OFFICIAL' | 'PRACTICE';
  sesiId?: string | null;
  paketId: string;
  attemptId?: string | null;
  namaPaket?: string;
  mapel?: string;
  ruangId?: string | null;
  durasiMenit?: number;
}

export type AuthLifecycleState =
  | 'AUTHENTICATED'
  | 'REFRESHING'
  | 'TEMPORARILY_DISCONNECTED'
  | 'REAUTH_REQUIRED'
  | 'SIGNED_OUT';

export interface AuthSession {
  mode: 'INSFORGE_LIVE' | 'SYNTHETIC_PREVIEW';
  userId: string;
  role: UserRole;
  linkedEntityId: string;
  displayName: string;
  studentNis?: string | null;
  kelas: string | null;
  mustChangePassword: boolean;
  credentialState: string;
  accessToken: string | null;
  refreshToken?: string | null;
  refreshDeviceId?: string | null;
  accessTokenExpiresAt?: number | null;
  emailMasked: boolean;
  isSyntheticPreview: boolean;
  pendingSessionToken?: string | null;
  activeAttemptSelection?: ActiveAttemptSelection | null;
  isTeacher?: boolean;
  isProctor?: boolean;
  assignedMapel?: string[];
}

export type AsyncResourceState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: T }
  | { status: 'error'; error: string };

export interface ExamQuestionFixture {
  id: string;
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  mapel: string;
  lang: 'id' | 'en' | 'ar' | 'jv';
  hasRtlSegment?: boolean;
  requiresJavaneseFontHint?: boolean;
  containsMath?: boolean;
  hasDiagramMedia?: boolean;
  mediaStorageStatus?: 'STORAGE_DISABLED_503' | 'INLINE_SVG_PREVIEW';
  diagramCaption?: string;
  media_keys?: string[];
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  poin: number;
  isSyntheticFixture: boolean;
}

export interface LiveExamQuestion {
  id: string;
  id_soal: string;
  urutan?: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  media_keys?: string[];
  poin: number;
  updated_at?: string;
  mapel?: string;
  lang?: 'id' | 'en' | 'ar' | 'jv';
  hasRtlSegment?: boolean;
  requiresJavaneseFontHint?: boolean;
  containsMath?: boolean;
  hasDiagramMedia?: boolean;
  mediaStorageStatus?: 'STORAGE_DISABLED_503' | 'INLINE_SVG_PREVIEW';
  diagramCaption?: string;
  option_order?: string[] | null;
  option_shuffle_applied?: boolean;
  option_shuffle_mode?: 'AUTO' | 'SHUFFLE' | 'FIXED';
  stimulus_group_id?: string | null;
  stimulus_order?: number;
  isSyntheticFixture?: boolean;
}

export type RenderableQuestion = ExamQuestionFixture | LiveExamQuestion;

export type StudentAnswerValue =
  | { type: 'PG'; value: string }
  | { type: 'PGK'; values: string[] }
  | { type: 'BS'; values: Array<'B' | 'S' | '-'> };

export interface QuestionAnswerState {
  answer: StudentAnswerValue;
  isDoubt: boolean;
}

export type OverallSaveStatus =
  | 'IDLE'
  | 'LOCAL_SAVED'
  | 'SYNCING'
  | 'SERVER_CONFIRMED'
  | 'PARTIAL_CONFIRMED'
  | 'SYNC_DELAYED'
  | 'CONFLICT_RECONCILE';

export interface LiveOfficialAssignment {
  pesertaId: string;
  sesiId: string;
  kodeSesi?: string;
  namaSesi?: string;
  tanggal?: string | null;
  jamMulai?: string | null;
  jamSelesai?: string | null;
  checkinOpensAt?: string | null;
  officialStartAt?: string | null;
  officialEndAt?: string | null;
  paketId: string;
  namaPaket: string;
  mapel: string;
  ruangId: string;
  ruangNama: string;
  physicalRoomId?: string | null;
  ruangFisikNama?: string | null;
  durasiMenit: number;
  showScoreAfterSubmit: boolean;
  attemptId: string | null;
  attemptStatus: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
  startedAt: string | null;
  deadlineAt: string | null;
  isBlocked: boolean;
  isStopped: boolean;
  pendingReason: string | null;
  violationCount: number;
  violationTokensUsed: number;
  reentryTokensUsed: number;
}

export interface LivePracticePackage {
  paketId: string;
  namaPaket: string;
  mapel: string;
  deskripsi: string;
  durasiMenit: number;
  showScoreAfterSubmit: boolean;
  activeAttemptId: string | null;
  activeAttemptStatus: string | null;
}

export interface LiveExamResultItem {
  idHasil: string;
  attemptId: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesiId: string | null;
  paketId: string;
  namaPaket: string;
  mapel: string;
  waktuMulai: string;
  waktuSelesai: string;
  jumlahBenar: number;
  jumlahSalah: number;
  tidakDijawab: number;
  nilai: number;
  status: 'SELESAI' | 'DIBERHENTIKAN';
}

export interface LiveExamSubmissionResult {
  submitted: boolean;
  duplicate?: boolean;
  attempt_id: string;
  id_hasil?: string;
  receipt_verification_code?: string | null;
  status: string;
  answered_count?: number | null;
  jumlah_benar: number | null;
  jumlah_salah: number | null;
  tidak_dijawab: number | null;
  show_score: boolean;
  nilai: number | null;
  waktu_mulai?: string;
  waktu_selesai?: string;
  server_now?: string;
}

export interface PracticePackageFixture {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  deskripsi: string;
  jumlah_soal: number;
  durasi_menit: number;
  status: 'AKTIF' | 'DRAFT';
  isSyntheticFixture: true;
}

export interface PracticeHistoryFixture {
  attempt_code: string;
  nama_paket: string;
  mapel: string;
  waktu_selesai: string;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  nilai: number;
  isSyntheticFixture: true;
}

export type ProctorParticipantStatus =
  | 'NEED_REENTRY_CODE'
  | 'BLOCKED_VIOLATION'
  | 'GRACE_25S'
  | 'IN_PROGRESS'
  | 'NOT_STARTED'
  | 'SUBMITTED'
  | 'STOPPED';

export interface ProctorParticipantFixture {
  attempt_id: string;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  mapel: string;
  sesi_id: string;
  ruang_id: string;
  status: ProctorParticipantStatus;
  connectionState: 'ONLINE' | 'OFFLINE';
  violation_count: number;
  violation_tokens_used: number;
  started_at_wib: string | null;
  violationHistory: Array<{
    waktuWib: string;
    jenisLabel: string;
    tindakanLabel: string;
  }>;
  isSyntheticFixture: true;
}

export interface AdminRoomFixture {
  ruang_id: string;
  nama_ruang: string;
  kapasitas: number;
  terisi: number;
  status: 'AKTIF' | 'NONAKTIF';
  isSyntheticFixture: true;
}

export interface AdminSessionFixture {
  sesi_id: string;
  nama_sesi: string;
  tanggalWib: string;
  jamWib: string;
  durasiMenit: number;
  token: string;
  status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
  pesertaCount: number;
  isSyntheticFixture: true;
}

export interface AdminPackageFixture {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  jumlahSoal: number;
  durasiMenit: number;
  modeDefault: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
  status: 'AKTIF' | 'DRAFT';
  catatanKurikulum?: string;
  isSyntheticFixture: true;
}
