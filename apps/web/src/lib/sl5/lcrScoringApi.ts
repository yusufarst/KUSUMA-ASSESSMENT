import { AcxCancelledError } from '@/lib/acx/acxClient';
import { InsforgeApiError } from '@/lib/insforge';
import { isSl5Unavailable, sl5ErrorMessage, sl5Request } from '@/lib/sl5/sl5Http';

/**
 * SL6 typed client for the school-local LCR (Live Correction & Revision) and scoring (reassessment / bonus) endpoints.
 * Mirrors `SL5_LCR_CLIENT_CONTRACT` (apps/server/src/lcr/routes.ts) and `SL5_SCORING_CLIENT_CONTRACT`
 * (apps/server/src/scoring/routes.ts). Every mutation goes through `sl5Request` so it carries ACX headers when issued
 * inside a confirmed staff action; previews/reads never carry ACX headers and never mutate.
 *
 * The server remains authoritative for subject scope (ADMIN all subjects, GURU officially assigned subjects only),
 * stale-preview protection and published-grade restrictions. This module only validates request shapes early so a
 * malformed request is never sent.
 */

export const LCR_SCORING_PATHS = Object.freeze({
  lcrState: '/api/lcr/questions/state',
  lcrPreview: '/api/lcr/questions/preview',
  lcrRevise: '/api/lcr/questions/revise',
  lcrDelivery: (revisionId: string) => `/api/lcr/revisions/${revisionId}/delivery`,
  lcrRevisionReassessment: (revisionId: string) => `/api/lcr/revisions/${revisionId}/reassessment-preview`,
  reassessmentPreview: '/api/scoring/reassessment/preview',
  reassessmentExecute: '/api/scoring/reassessment/execute',
  reassessmentRun: (runId: string) => `/api/scoring/reassessment/runs/${runId}`,
  reassessmentResume: (runId: string) => `/api/scoring/reassessment/runs/${runId}/resume`,
  bonusPreview: '/api/scoring/bonus/preview',
  bonusCommit: '/api/scoring/bonus/commit',
  history: '/api/scoring/history',
  resultVersions: (resultId: string) => `/api/scoring/results/${resultId}/versions`,
  authorizationGaps: '/api/scoring/authorization-gaps',
});

/** Server-side conflict codes (HTTP 409) that require a fresh preview; never auto-retried. */
export const LCR_CONFLICT_CODE = 'LCR_REVISION_CONFLICT';
export const SCORING_STALE_CODE = 'REASSESSMENT_PREVIEW_STALE';
export const SCORING_MAX_BONUS_QUESTIONS = 50;
export const SCORING_REASON_MIN = 3;
export const SCORING_REASON_MAX = 500;

const SEG_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHA_RE = /^[0-9a-fA-F]{64}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export class LcrScoringInputError extends Error {
  readonly code = 'CLIENT_INPUT_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'LcrScoringInputError';
  }
}

function seg(value: unknown, label: string): string {
  const v = String(value ?? '').trim();
  if (!SEG_RE.test(v)) throw new LcrScoringInputError(`${label} tidak valid.`);
  return v;
}

function uuid(value: unknown, label: string): string {
  const v = String(value ?? '').trim();
  if (!UUID_RE.test(v)) throw new LcrScoringInputError(`${label} tidak valid.`);
  return v;
}

function sha(value: unknown, label: string): string {
  const v = String(value ?? '').trim();
  if (!SHA_RE.test(v)) throw new LcrScoringInputError(`${label} tidak valid. Jalankan pratinjau/simulasi ulang.`);
  return v.toLowerCase();
}

function reasonText(value: unknown): string {
  const v = String(value ?? '').trim();
  if (v.length < SCORING_REASON_MIN || v.length > SCORING_REASON_MAX) {
    throw new LcrScoringInputError(`Alasan wajib diisi (${SCORING_REASON_MIN}–${SCORING_REASON_MAX} karakter).`);
  }
  return v;
}

function maxItems(value: number | undefined): { max_items?: number } {
  if (value === undefined) return {};
  if (!Number.isInteger(value) || value < 1 || value > 500) {
    throw new LcrScoringInputError('Ukuran batch harus 1–500.');
  }
  return { max_items: value };
}

// ---------------------------------------------------------------------------------------------------------------
// LCR types
// ---------------------------------------------------------------------------------------------------------------
export type LcrOptionLetter = 'A' | 'B' | 'C' | 'D' | 'E';
export const LCR_OPTION_LETTERS: readonly LcrOptionLetter[] = Object.freeze(['A', 'B', 'C', 'D', 'E']);
export type LcrOptionField = 'opsi_a' | 'opsi_b' | 'opsi_c' | 'opsi_d' | 'opsi_e';
export const LCR_OPTION_FIELD: Readonly<Record<LcrOptionLetter, LcrOptionField>> = Object.freeze({
  A: 'opsi_a',
  B: 'opsi_b',
  C: 'opsi_c',
  D: 'opsi_d',
  E: 'opsi_e',
});
export type LcrOptionSemantic = 'TEXT_CORRECTED_SAME_MEANING' | 'MEANING_CHANGED';
export type LcrOptionChange = 'UNCHANGED' | 'ADDED' | 'REMOVED' | LcrOptionSemantic;
export type LcrChangeKind = 'VISIBLE_AND_ANSWER_KEY' | 'VISIBLE_CONTENT' | 'ANSWER_KEY_ONLY' | 'NO_CHANGE';
export type LcrReassessmentStatus = 'NOT_REQUIRED' | 'OWNER_POLICY_DECISION_REQUIRED' | 'REVIEWED_REASSESSMENT_AVAILABLE';

export interface LcrQuestionContent {
  jenis_soal: string;
  pertanyaan_html: string;
  opsi_a: string | null;
  opsi_b: string | null;
  opsi_c: string | null;
  opsi_d: string | null;
  opsi_e: string | null;
  kunci_jawaban: string;
  media_keys: string[] | null;
  poin: number;
  status: string;
}

export interface LcrQuestionState {
  ok: true;
  paket_id: string;
  id_soal: string;
  subject_mapel: string | null;
  jenis_soal: string;
  content: LcrQuestionContent;
  content_sha256: string;
  revision_no: number;
  exam_active: boolean;
  in_progress_attempts: number;
  finalized_attempts: number;
  server_now?: string;
}

export interface LcrChanges {
  pertanyaan_html?: string;
  opsi_a?: string;
  opsi_b?: string;
  opsi_c?: string;
  opsi_d?: string;
  opsi_e?: string;
  kunci_jawaban?: string;
  media_keys?: string[];
}

export type LcrOptionSemantics = Partial<Record<LcrOptionLetter, LcrOptionSemantic>>;

export interface LcrPreviewRequest {
  paket_id: string;
  id_soal: string;
  expected_content_sha256: string;
  changes: LcrChanges;
  option_semantics?: LcrOptionSemantics;
}

export interface LcrReviseRequest extends LcrPreviewRequest {
  reason: string;
}

export interface LcrPreview {
  ok: true;
  estimate?: boolean;
  paket_id: string;
  id_soal: string;
  subject_mapel: string | null;
  change_kind: LcrChangeKind;
  visible_parts_changed: string[];
  option_changes: Partial<Record<LcrOptionLetter, LcrOptionChange>>;
  answer_key_changed: boolean;
  exam_active: boolean;
  estimated_in_progress_attempts: number;
  estimated_finalized_attempts: number;
  estimated_rooms: number;
  estimated_student_notices: number;
  student_notice_title?: string;
  student_notice_template?: string;
  estimated_in_progress_answers_to_review: number;
  estimated_finalized_answers_to_review: number;
  estimated_finalized_answers_affected_by_key_change: number;
  answers_preserved?: boolean;
  results_modified?: boolean;
  server_now?: string;
}

export interface LcrRevisionResult {
  ok?: boolean;
  no_change?: boolean;
  revision_id?: string | null;
  revision_no?: number | null;
  paket_id?: string;
  id_soal?: string;
  subject_mapel?: string | null;
  change_kind?: LcrChangeKind | null;
  visible_parts_changed?: string[];
  option_changes?: Partial<Record<LcrOptionLetter, LcrOptionChange>>;
  answer_key_changed?: boolean;
  previous_content_sha256?: string;
  content_sha256?: string | null;
  exam_active?: boolean | null;
  verified_in_progress_attempts?: number | null;
  verified_finalized_attempts?: number | null;
  student_notices_created?: number;
  staff_events_created?: number;
  answers_flagged_for_review?: number;
  reassessment_status?: LcrReassessmentStatus | null;
  answers_preserved?: boolean;
  results_modified?: boolean;
  timers_modified?: boolean;
  /** Present when the server replayed an earlier identical confirmed request (same Idempotency-Key). */
  idempotentReplay?: boolean;
}

export type LcrNoticeState = 'CREATED' | 'RETRIEVED' | 'ACKNOWLEDGED' | 'DISMISSED';

export interface LcrDeliveryTotals {
  notices: number;
  retrieved_by_client: number;
  acknowledged_by_student: number;
  dismissed_by_student: number;
  unresolved: number;
  pending_acknowledgement?: number;
}

export interface LcrDeliveryRow {
  attempt_id: string;
  id_siswa: string | null;
  ruang_id: string | null;
  display_number: number | null;
  created_at: string | null;
  first_retrieved_at: string | null;
  acknowledged_at: string | null;
  dismissed_at: string | null;
  state: LcrNoticeState;
}

export interface LcrDeliveryStatus {
  ok: true;
  revision_id: string;
  paket_id: string;
  id_soal: string;
  revision_no: number;
  created_at?: string;
  scope: 'SUBJECT_OR_ADMIN' | 'PROCTOR_ASSIGNED_ROOMS';
  totals: LcrDeliveryTotals;
  rows: LcrDeliveryRow[];
  change_kind?: LcrChangeKind;
  server_now?: string;
}

export interface LcrRevisionReassessmentSummary {
  ok: true;
  revision_id: string;
  answer_key_changed: boolean;
  reassessment_status: LcrReassessmentStatus;
  exact_match_summary: {
    finalized_answers: number;
    exact_match_previous_key: number;
    exact_match_new_key: number;
    exact_match_changed: number;
  } | null;
  policy_note?: string;
  results_modified?: boolean;
  server_now?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring types
// ---------------------------------------------------------------------------------------------------------------
export type ScoringClassification =
  | 'CHANGED'
  | 'UNCHANGED'
  | 'EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED'
  | 'EXCLUDED_NO_ITEM_EVIDENCE'
  | 'EXCLUDED_BASELINE_MISMATCH'
  | 'AMBIGUOUS_OPTION_SEMANTICS_CHANGED'
  | 'AMBIGUOUS_QUESTION_TYPE_CHANGED'
  | 'AMBIGUOUS_QUESTION_MISSING';

export type ScoringDirection = 'INCREASED' | 'DECREASED' | 'UNCHANGED' | 'COUNTS_ONLY';

export interface ScoreCounts {
  nilai: number | string | null;
  jumlah_benar: number | null;
  jumlah_salah: number | null;
  tidak_dijawab: number | null;
}

export interface ScoringItemChange {
  id_soal: string;
  original_status: string | null;
  proposed_status: string | null;
  original_points: number | string | null;
  proposed_points: number | string | null;
  bonus: boolean;
}

export interface ScoringPreviewRow {
  result_id: string;
  attempt_id: string;
  id_siswa: string | null;
  nama: string | null;
  kelas: string | null;
  sesi_id: string | null;
  ruang_id: string | null;
  result_status: string | null;
  classification: ScoringClassification;
  direction: ScoringDirection | null;
  executable: boolean;
  score_version: number | null;
  previous: ScoreCounts;
  proposed: (ScoreCounts & { earned_points?: number | string; total_points?: number | string }) | null;
  nilai_delta: number | string | null;
  bonus_question_ids: string[];
  items_changed_vs_original: ScoringItemChange[];
}

export interface ScoringPreviewSummary {
  finalized_results: number;
  executable_changes: number;
  increased: number;
  decreased: number;
  unchanged: number;
  changed_counts_only: number;
  ambiguous: number;
  excluded_published_score_policy_required: number;
  excluded_no_item_evidence: number;
  excluded_baseline_mismatch: number;
}

export interface ScoringLatestRevision {
  revision_id: string;
  id_soal: string;
  revision_no: number;
  change_kind: LcrChangeKind;
  reassessment_status: LcrReassessmentStatus;
  created_at: string;
}

export interface ScoringContext {
  package: { paket_id: string; nama_paket: string | null; mapel: string | null; show_score_after_submit: boolean | null } | null;
  sessions: string[];
  latest_revisions: ScoringLatestRevision[];
  active_bonus: Array<{ question_id: string; id_soal: string }>;
  in_progress_attempts: number;
  grading_note?: string;
}

export interface ScoringPreviewBase extends ScoringContext {
  ok: true;
  paket_id: string;
  state_sha256: string;
  fingerprint_sha256: string;
  rows: ScoringPreviewRow[];
  summary: ScoringPreviewSummary;
  scope: string;
  /** Binding token: execution/commit must send exactly this value as `expected_preview_sha256`. */
  preview_sha256: string;
  read_only?: boolean;
  results_modified?: boolean;
  server_now?: string;
}

export interface ReassessmentPreview extends ScoringPreviewBase {
  policy?: string;
}

export type BonusAction = 'GRANT' | 'REVOKE';

export interface BonusPreview extends ScoringPreviewBase {
  action: BonusAction;
  id_soal: string[];
  question_ids: string[];
  bonus_policy: string;
  bonus_policy_note?: string;
}

export type ScoringRunStatusCode = 'PARTIAL' | 'COMPLETED' | 'STALE_ABORTED';
export type ScoringRunKind = 'RESCORE_CURRENT_STATE' | 'BONUS_GRANT' | 'BONUS_REVOKE';

export interface ScoringRunSummary {
  ok?: boolean;
  run_id: string;
  paket_id: string;
  subject_mapel?: string | null;
  run_kind: ScoringRunKind;
  status: ScoringRunStatusCode;
  preview_sha256?: string;
  total_items: number;
  applied_items: number;
  stale_items: number;
  pending_items: number;
  increased?: number;
  decreased?: number;
  unchanged?: number;
  changed_counts_only?: number;
  ambiguous?: number;
  excluded?: number;
  bonus_question_ids?: string[];
  actor_role?: string | null;
  reason?: string | null;
  created_at?: string;
  updated_at?: string;
  answers_preserved?: boolean;
  previous_scores_preserved?: boolean;
  idempotent_replay?: boolean;
  idempotentReplay?: boolean;
  stale_reason?: string;
  bonus_action?: BonusAction;
  id_soal?: string[];
  bonus_policy?: string;
  student_notices_created?: number;
}

export interface ScoringRunItem {
  item_seq: number;
  result_id: string;
  attempt_id: string;
  status: 'PENDING' | 'APPLIED' | 'STALE_SKIPPED';
  previous_nilai: number | string | null;
  new_nilai: number | string | null;
  previous: Omit<ScoreCounts, 'nilai'>;
  new: Omit<ScoreCounts, 'nilai'>;
  changed_items: ScoringItemChange[];
  applied_at: string | null;
}

export interface ScoringRunDetail extends ScoringRunSummary {
  items: ScoringRunItem[];
  server_now?: string;
}

export interface ScoringBonusDecision {
  decision_id: string;
  id_soal: string;
  version_no: number;
  action: BonusAction;
  policy: string;
  reason: string | null;
  actor_role: string | null;
  created_at: string;
}

export interface ScoringHistory {
  ok: true;
  paket_id: string;
  bonus_decisions: ScoringBonusDecision[];
  runs: ScoringRunSummary[];
  server_now?: string;
}

export interface ResultScoreVersion {
  version_no: number;
  source: string;
  nilai: number | string | null;
  jumlah_benar: number | null;
  jumlah_salah: number | null;
  tidak_dijawab: number | null;
  earned_points: number | string | null;
  total_points: number | string | null;
  bonus_question_ids: string[] | null;
  run_id: string | null;
  actor_role: string | null;
  reason: string | null;
  created_at: string;
}

export interface ResultScoreVersions {
  ok: true;
  result_id: string;
  versions: ResultScoreVersion[];
  server_now?: string;
}

export interface ScoringAuthorizationGaps {
  ok: true;
  packages_without_resolvable_subject: Array<{ paket_id: string; mapel: string | null }>;
  packages_without_assigned_teacher: Array<{ paket_id: string; mapel: string | null }>;
  teachers_with_wildcard_assignment: Array<{ id_pengawas: string; nama: string | null }>;
  teachers_without_exact_subject: Array<{ id_pengawas: string; nama: string | null }>;
  owned_packages_outside_owner_subject: Array<{ paket_id: string; mapel: string | null; owner_staff_id: string | null }>;
  results_without_item_evidence: number;
  note?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Request builders (exported for tests) — exact body fields accepted by the strict server schemas
// ---------------------------------------------------------------------------------------------------------------
function cleanChanges(changes: LcrChanges): LcrChanges {
  const out: LcrChanges = {};
  if (typeof changes.pertanyaan_html === 'string') out.pertanyaan_html = changes.pertanyaan_html;
  for (const letter of LCR_OPTION_LETTERS) {
    const field = LCR_OPTION_FIELD[letter];
    const value = changes[field];
    if (typeof value === 'string') out[field] = value;
  }
  if (typeof changes.kunci_jawaban === 'string') out.kunci_jawaban = changes.kunci_jawaban;
  if (Array.isArray(changes.media_keys)) out.media_keys = [...changes.media_keys];
  return out;
}

function cleanSemantics(semantics: LcrOptionSemantics | undefined): LcrOptionSemantics | undefined {
  if (!semantics) return undefined;
  const out: LcrOptionSemantics = {};
  for (const letter of LCR_OPTION_LETTERS) {
    const v = semantics[letter];
    if (v === 'TEXT_CORRECTED_SAME_MEANING' || v === 'MEANING_CHANGED') out[letter] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildLcrPreviewBody(req: LcrPreviewRequest): LcrPreviewRequest {
  const semantics = cleanSemantics(req.option_semantics);
  return {
    paket_id: seg(req.paket_id, 'Paket'),
    id_soal: seg(req.id_soal, 'Soal'),
    expected_content_sha256: sha(req.expected_content_sha256, 'Penanda versi soal'),
    changes: cleanChanges(req.changes),
    ...(semantics ? { option_semantics: semantics } : {}),
  };
}

export function buildLcrReviseBody(req: LcrReviseRequest): LcrReviseRequest {
  return { ...buildLcrPreviewBody(req), reason: reasonText(req.reason) };
}

// ---------------------------------------------------------------------------------------------------------------
// LCR endpoints
// ---------------------------------------------------------------------------------------------------------------
export function fetchLcrQuestionState(accessToken: string, paketId: string, idSoal: string): Promise<LcrQuestionState> {
  const q = `paket_id=${encodeURIComponent(seg(paketId, 'Paket'))}&id_soal=${encodeURIComponent(seg(idSoal, 'Soal'))}`;
  return sl5Request<LcrQuestionState>({ method: 'GET', path: `${LCR_SCORING_PATHS.lcrState}?${q}`, accessToken });
}

/** Read-only impact preview (cancelling has no side effects). */
export function previewLcrRevision(accessToken: string, req: LcrPreviewRequest): Promise<LcrPreview> {
  return sl5Request<LcrPreview>({
    method: 'POST',
    path: LCR_SCORING_PATHS.lcrPreview,
    accessToken,
    body: buildLcrPreviewBody(req),
    // A read-only preview is never retried with a different body; one transport retry is safe.
    transientRetries: 2,
  });
}

/** Commit: must be issued inside a confirmed ACX scope (ConsequenceConfirmDialog). */
export function commitLcrRevision(accessToken: string, req: LcrReviseRequest): Promise<LcrRevisionResult> {
  return sl5Request<LcrRevisionResult>({
    method: 'POST',
    path: LCR_SCORING_PATHS.lcrRevise,
    accessToken,
    body: buildLcrReviseBody(req),
    rowCount: 1,
  });
}

export async function fetchLcrRevisionDelivery(accessToken: string, revisionId: string): Promise<LcrDeliveryStatus> {
  const body = await sl5Request<LcrDeliveryStatus>({
    method: 'GET',
    path: LCR_SCORING_PATHS.lcrDelivery(uuid(revisionId, 'Revisi')),
    accessToken,
  });
  // Defensive: an unexpected body (legacy/proxy) must produce a clear error, never a crash in the monitor.
  const shaped = body as Partial<LcrDeliveryStatus> | null;
  if (!shaped || typeof shaped !== 'object' || shaped.ok !== true || !shaped.totals || typeof shaped.totals !== 'object') {
    throw new Error('Respons status pengiriman revisi tidak dikenali. Muat ulang halaman atau hubungi Admin.');
  }
  return { ...(shaped as LcrDeliveryStatus), rows: Array.isArray(shaped.rows) ? shaped.rows : [] };
}

export function fetchLcrRevisionReassessmentSummary(
  accessToken: string,
  revisionId: string
): Promise<LcrRevisionReassessmentSummary> {
  return sl5Request<LcrRevisionReassessmentSummary>({
    method: 'GET',
    path: LCR_SCORING_PATHS.lcrRevisionReassessment(uuid(revisionId, 'Revisi')),
    accessToken,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring endpoints
// ---------------------------------------------------------------------------------------------------------------
export function fetchReassessmentPreview(accessToken: string, paketId: string): Promise<ReassessmentPreview> {
  return sl5Request<ReassessmentPreview>({
    method: 'GET',
    path: `${LCR_SCORING_PATHS.reassessmentPreview}?paket_id=${encodeURIComponent(seg(paketId, 'Paket'))}`,
    accessToken,
  });
}

export interface ReassessmentExecuteRequest {
  paket_id: string;
  expected_preview_sha256: string;
  reason: string;
  max_items?: number;
}

export function buildReassessmentExecuteBody(req: ReassessmentExecuteRequest): ReassessmentExecuteRequest {
  return {
    paket_id: seg(req.paket_id, 'Paket'),
    expected_preview_sha256: sha(req.expected_preview_sha256, 'Penanda simulasi'),
    reason: reasonText(req.reason),
    ...maxItems(req.max_items),
  };
}

export function executeReassessment(accessToken: string, req: ReassessmentExecuteRequest): Promise<ScoringRunSummary> {
  return sl5Request<ScoringRunSummary>({
    method: 'POST',
    path: LCR_SCORING_PATHS.reassessmentExecute,
    accessToken,
    body: buildReassessmentExecuteBody(req),
  });
}

export function fetchReassessmentRun(accessToken: string, runId: string): Promise<ScoringRunDetail> {
  return sl5Request<ScoringRunDetail>({
    method: 'GET',
    path: LCR_SCORING_PATHS.reassessmentRun(uuid(runId, 'Proses')),
    accessToken,
  });
}

export function resumeReassessmentRun(
  accessToken: string,
  runId: string,
  req: { max_items?: number } = {}
): Promise<ScoringRunSummary> {
  return sl5Request<ScoringRunSummary>({
    method: 'POST',
    path: LCR_SCORING_PATHS.reassessmentResume(uuid(runId, 'Proses')),
    accessToken,
    body: { ...maxItems(req.max_items) },
  });
}

export interface BonusPreviewRequest {
  paket_id: string;
  id_soal: string[];
  action: BonusAction;
}

export interface BonusCommitRequest extends BonusPreviewRequest {
  expected_preview_sha256: string;
  reason: string;
  max_items?: number;
}

function bonusIds(ids: string[]): string[] {
  const unique = Array.from(new Set(ids.map((id) => seg(id, 'Soal')))).sort();
  if (unique.length < 1 || unique.length > SCORING_MAX_BONUS_QUESTIONS) {
    throw new LcrScoringInputError(`Pilih 1–${SCORING_MAX_BONUS_QUESTIONS} soal.`);
  }
  return unique;
}

function bonusAction(action: string): BonusAction {
  if (action !== 'GRANT' && action !== 'REVOKE') throw new LcrScoringInputError('Jenis keputusan bonus tidak valid.');
  return action;
}

export function buildBonusPreviewBody(req: BonusPreviewRequest): BonusPreviewRequest {
  return { paket_id: seg(req.paket_id, 'Paket'), id_soal: bonusIds(req.id_soal), action: bonusAction(req.action) };
}

export function buildBonusCommitBody(req: BonusCommitRequest): BonusCommitRequest {
  return {
    ...buildBonusPreviewBody(req),
    expected_preview_sha256: sha(req.expected_preview_sha256, 'Penanda simulasi'),
    reason: reasonText(req.reason),
    ...maxItems(req.max_items),
  };
}

export function previewBonus(accessToken: string, req: BonusPreviewRequest): Promise<BonusPreview> {
  return sl5Request<BonusPreview>({
    method: 'POST',
    path: LCR_SCORING_PATHS.bonusPreview,
    accessToken,
    body: buildBonusPreviewBody(req),
    transientRetries: 2,
  });
}

export function commitBonus(accessToken: string, req: BonusCommitRequest): Promise<ScoringRunSummary> {
  return sl5Request<ScoringRunSummary>({
    method: 'POST',
    path: LCR_SCORING_PATHS.bonusCommit,
    accessToken,
    body: buildBonusCommitBody(req),
  });
}

export function fetchScoringHistory(accessToken: string, paketId: string): Promise<ScoringHistory> {
  return sl5Request<ScoringHistory>({
    method: 'GET',
    path: `${LCR_SCORING_PATHS.history}?paket_id=${encodeURIComponent(seg(paketId, 'Paket'))}`,
    accessToken,
  });
}

export function fetchResultScoreVersions(accessToken: string, resultId: string): Promise<ResultScoreVersions> {
  return sl5Request<ResultScoreVersions>({
    method: 'GET',
    path: LCR_SCORING_PATHS.resultVersions(uuid(resultId, 'Hasil')),
    accessToken,
  });
}

/** ADMIN only (GURU receives 403). */
export function fetchScoringAuthorizationGaps(accessToken: string): Promise<ScoringAuthorizationGaps> {
  return sl5Request<ScoringAuthorizationGaps>({ method: 'GET', path: LCR_SCORING_PATHS.authorizationGaps, accessToken });
}

// ---------------------------------------------------------------------------------------------------------------
// Plain-Indonesian error interpretation (server messages are generic fallbacks; codes are authoritative)
// ---------------------------------------------------------------------------------------------------------------
export type LcrScoringErrorKind =
  | 'UNAVAILABLE'
  | 'STALE'
  | 'CANCELLED'
  | 'FORBIDDEN'
  | 'INVALID'
  | 'NOT_FOUND'
  | 'BUSY'
  | 'OTHER';

export interface LcrScoringErrorInfo {
  kind: LcrScoringErrorKind;
  code: string;
  message: string;
  hint: string;
}

const CODE_MESSAGES: Readonly<Record<string, { kind: LcrScoringErrorKind; message: string; hint: string }>> = Object.freeze({
  LCR_REVISION_CONFLICT: {
    kind: 'STALE',
    message: 'Soal ini sudah berubah sejak Anda membuka atau membuat pratinjau (misalnya dikoreksi staf lain).',
    hint: 'Muat ulang soal terbaru, periksa kembali perubahan Anda, lalu buat pratinjau baru. Koreksi Anda belum diterapkan.',
  },
  REASSESSMENT_PREVIEW_STALE: {
    kind: 'STALE',
    message: 'Data nilai berubah sejak simulasi dibuat, sehingga simulasi tersebut tidak berlaku lagi.',
    hint: 'Jalankan Simulasi Nilai ulang, periksa hasilnya, lalu konfirmasi kembali. Belum ada nilai yang diubah.',
  },
  CONCURRENCY_CONFLICT: {
    kind: 'STALE',
    message: 'Data sedang diproses bersamaan oleh permintaan lain.',
    hint: 'Muat ulang data terbaru lalu ulangi bila masih diperlukan.',
  },
  LCR_SUBJECT_FORBIDDEN: {
    kind: 'FORBIDDEN',
    message: 'Anda tidak berwenang mengoreksi soal pada mata pelajaran paket ini.',
    hint: 'Guru hanya dapat mengoreksi mata pelajaran yang ditugaskan resmi kepadanya. Hubungi Admin bila penugasan Anda belum tercatat.',
  },
  SCORING_SUBJECT_FORBIDDEN: {
    kind: 'FORBIDDEN',
    message: 'Anda tidak berwenang mengelola penilaian pada mata pelajaran paket ini.',
    hint: 'Guru hanya dapat menilai ulang mata pelajaran yang ditugaskan resmi kepadanya. Hubungi Admin bila penugasan Anda belum tercatat.',
  },
  FORBIDDEN_ROLE: {
    kind: 'FORBIDDEN',
    message: 'Peran akun ini tidak berhak menjalankan tindakan tersebut.',
    hint: 'Gunakan akun Admin atau Guru mata pelajaran yang ditugaskan.',
  },
  FORBIDDEN: {
    kind: 'FORBIDDEN',
    message: 'Akses ditolak oleh kebijakan keamanan server.',
    hint: 'Pastikan Anda memakai peran yang tepat untuk mata pelajaran ini.',
  },
  LCR_QUESTION_NOT_FOUND: {
    kind: 'NOT_FOUND',
    message: 'Soal tidak ditemukan atau sudah diarsipkan.',
    hint: 'Muat ulang daftar soal lalu pilih soal yang masih aktif.',
  },
  LCR_REVISION_NOT_FOUND: {
    kind: 'NOT_FOUND',
    message: 'Data revisi soal tidak ditemukan.',
    hint: 'Muat ulang halaman lalu pilih revisi lain.',
  },
  REASSESSMENT_RUN_NOT_FOUND: {
    kind: 'NOT_FOUND',
    message: 'Proses penilaian ulang tidak ditemukan.',
    hint: 'Buka Riwayat Penilaian untuk melihat proses yang tersimpan.',
  },
  BONUS_QUESTION_NOT_FOUND: {
    kind: 'NOT_FOUND',
    message: 'Salah satu soal terpilih tidak ditemukan atau sudah diarsipkan.',
    hint: 'Muat ulang daftar soal lalu pilih ulang.',
  },
  BONUS_ALREADY_GRANTED: {
    kind: 'INVALID',
    message: 'Salah satu soal terpilih sudah berstatus soal bonus.',
    hint: 'Hapus soal tersebut dari pilihan, atau pilih "Batalkan Soal Bonus" bila memang ingin mencabutnya.',
  },
  BONUS_NOT_ACTIVE: {
    kind: 'INVALID',
    message: 'Salah satu soal terpilih belum berstatus soal bonus, sehingga tidak dapat dibatalkan.',
    hint: 'Pilih hanya soal yang saat ini berstatus bonus.',
  },
  REASSESSMENT_SCOPE_TOO_LARGE: {
    kind: 'INVALID',
    message: 'Jumlah hasil ujian pada paket ini melebihi batas yang dapat disimulasikan sekaligus (2.000).',
    hint: 'Hubungi Admin sekolah untuk penanganan khusus.',
  },
  LCR_OPTION_SEMANTICS_REQUIRED: {
    kind: 'INVALID',
    message: 'Ada opsi yang teksnya diubah tanpa keterangan apakah maknanya tetap atau berubah.',
    hint: 'Pilih "Hanya perbaikan penulisan" atau "Makna berubah" untuk setiap opsi yang diubah.',
  },
  LCR_ANSWER_KEY_INVALID: {
    kind: 'INVALID',
    message: 'Kunci jawaban tidak sesuai jenis soal atau menunjuk opsi yang kosong.',
    hint: 'PG: tepat satu opsi. PGK: satu atau lebih opsi terisi. Benar/Salah: B atau S untuk tiap pernyataan.',
  },
  LCR_MEDIA_REFERENCE_INVALID: {
    kind: 'INVALID',
    message: 'Rujukan gambar tidak valid. Gambar harus sudah terunggah untuk paket ini.',
    hint: 'Lepas gambar yang bermasalah lalu tambahkan ulang dari tombol Tambah Gambar.',
  },
  LCR_CONTENT_UNSAFE: {
    kind: 'INVALID',
    message: 'Konten soal mengandung unsur yang tidak diizinkan (misalnya skrip, iframe, atau gaya berbahaya).',
    hint: 'Hapus unsur tersebut. Tabel, rumus (MathML/TeX), dan teks biasa tetap diperbolehkan.',
  },
  LCR_FIELD_NOT_REVISABLE: {
    kind: 'INVALID',
    message: 'Bagian soal tersebut tidak dapat dikoreksi lewat Koreksi Langsung.',
    hint: 'Hanya teks soal, opsi, kunci jawaban, dan gambar yang dapat dikoreksi.',
  },
  LCR_REASON_REQUIRED: {
    kind: 'INVALID',
    message: 'Alasan koreksi wajib diisi (minimal 3 karakter).',
    hint: 'Tuliskan alasan singkat yang jelas, misalnya "Salah ketik pada opsi B".',
  },
  SCORING_REASON_REQUIRED: {
    kind: 'INVALID',
    message: 'Alasan wajib diisi (minimal 3 karakter).',
    hint: 'Tuliskan alasan singkat yang jelas untuk catatan audit.',
  },
  INPUT_INVALID: {
    kind: 'INVALID',
    message: 'Data yang dikirim tidak valid menurut server.',
    hint: 'Periksa kembali isian Anda lalu buat pratinjau/simulasi ulang.',
  },
  REAUTH_REQUIRED: {
    kind: 'OTHER',
    message: 'Server meminta konfirmasi ulang kata sandi; tindakan belum dijalankan.',
    hint: 'Ulangi tindakan dan isi kata sandi Anda saat diminta.',
  },
  CONFIRMATION_REQUIRED: {
    kind: 'OTHER',
    message: 'Server meminta konfirmasi eksplisit; tindakan belum dijalankan.',
    hint: 'Ulangi tindakan melalui tombol konfirmasi.',
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    kind: 'OTHER',
    message: 'Permintaan belum dilengkapi penanda konfirmasi; tindakan belum dijalankan.',
    hint: 'Ulangi tindakan melalui tombol konfirmasi.',
  },
});

export function describeLcrScoringError(err: unknown, fallback: string): LcrScoringErrorInfo {
  if (isSl5Unavailable(err)) {
    return {
      kind: 'UNAVAILABLE',
      code: 'SL5_ENDPOINT_UNAVAILABLE',
      message: 'Fitur ini belum tersedia pada server yang sedang dipakai.',
      hint: 'Fitur Koreksi Langsung dan Penilaian Ulang aktif setelah server sekolah (lokal) dipakai. Tidak ada data yang diubah.',
    };
  }
  if (err instanceof AcxCancelledError) {
    return {
      kind: 'CANCELLED',
      code: err.code,
      message: 'Tindakan dibatalkan. Tidak ada perubahan yang dikirim ke server.',
      hint: 'Anda dapat mengulanginya kapan saja.',
    };
  }
  if (err instanceof LcrScoringInputError) {
    return { kind: 'INVALID', code: err.code, message: err.message, hint: 'Lengkapi isian lalu coba lagi.' };
  }
  if (err instanceof InsforgeApiError) {
    const mapped = CODE_MESSAGES[err.code];
    if (mapped) return { ...mapped, code: err.code };
    if (err.status === 409) {
      return {
        kind: 'STALE',
        code: err.code || 'HTTP_409',
        message: 'Data berubah atau sedang diproses bersamaan sehingga permintaan ditolak.',
        hint: 'Muat ulang data terbaru lalu buat pratinjau/simulasi baru.',
      };
    }
    if (err.status === 403) {
      return {
        kind: 'FORBIDDEN',
        code: err.code || 'HTTP_403',
        message: err.userMessage || 'Akses ditolak.',
        hint: 'Pastikan mata pelajaran ini ditugaskan resmi kepada Anda.',
      };
    }
    if (err.status === 503 || err.status === 0 || err.status === 429) {
      return {
        kind: 'BUSY',
        code: err.code || `HTTP_${err.status}`,
        message: err.userMessage || 'Server sedang sibuk atau koneksi terganggu.',
        hint: 'Tunggu sebentar lalu coba lagi. Tidak ada perubahan ganda karena setiap tindakan memakai kunci idempotensi.',
      };
    }
    return {
      kind: 'OTHER',
      code: err.code || `HTTP_${err.status}`,
      message: err.userMessage || fallback,
      hint: err.recoveryHint || 'Coba lagi beberapa saat lagi.',
    };
  }
  return { kind: 'OTHER', code: 'UNKNOWN', message: sl5ErrorMessage(err, fallback), hint: 'Coba lagi beberapa saat lagi.' };
}
