import {
  CLIENT_BUILD_VERSION,
  INSFORGE_PUBLIC_CONFIG,
  InsforgeApiError,
  callInsforgeRpc,
  fetchWithSingleFlightAuthRetry,
  throwApiErrorFromResponse,
} from '@/lib/insforge';
import type {
  AttemptForensicReportResponse,
  PostExamReviewAnalyticsResponse,
} from '@/lib/postExamAnalytics';

export type UnlockReasonCode =
  | 'PROCTOR_INSPECTION_CLEARED'
  | 'NETWORK_DROP'
  | 'DEVICE_SWITCH'
  | 'BROWSER_CRASH'
  | 'ACCIDENTAL_FOCUS_LOSS'
  | 'ACCESSIBILITY_NEED'
  | 'EMERGENCY_EXCEPTION'
  | 'OTHER_VERIFIED';

export interface UnlockReasonOption {
  value: UnlockReasonCode;
  label: string;
}

export const UNLOCK_REASON_OPTIONS: ReadonlyArray<UnlockReasonOption> = Object.freeze([
  { value: 'PROCTOR_INSPECTION_CLEARED', label: 'Pemeriksaan Pengawas Ruang Selesai' },
  { value: 'NETWORK_DROP', label: 'Gangguan Jaringan / Putus Koneksi' },
  { value: 'DEVICE_SWITCH', label: 'Perpindahan Perangkat Terverifikasi' },
  { value: 'BROWSER_CRASH', label: 'Peramban Menutup / Crash Mendadak' },
  { value: 'ACCIDENTAL_FOCUS_LOSS', label: 'Kehilangan Fokus Tidak Disengaja' },
  { value: 'ACCESSIBILITY_NEED', label: 'Kebutuhan Akomodasi Aksesibilitas' },
  { value: 'EMERGENCY_EXCEPTION', label: 'Pengecualian Darurat Ruang' },
  { value: 'OTHER_VERIFIED', label: 'Alasan Terverifikasi Lainnya (Isi Keterangan)' },
]);

const VALID_UNLOCK_REASON_SET = new Set<string>(UNLOCK_REASON_OPTIONS.map((o) => o.value));

export function isValidUnlockReason(code: string, note?: string | null): boolean {
  const normCode = String(code ?? '').trim().toUpperCase();
  if (!VALID_UNLOCK_REASON_SET.has(normCode)) {
    return false;
  }
  if (normCode === 'OTHER_VERIFIED') {
    return String(note ?? '').trim().length >= 5;
  }
  return true;
}

export type FlagReviewDecisionType =
  | 'INSPECTION_NOTE'
  | 'ESCALATED_TO_ADMIN'
  | 'FLAG_CONFIRMED'
  | 'FLAG_REVERSED_FALSE_POSITIVE'
  | 'EMERGENCY_EXCEPTION'
  | 'ACADEMIC_REVIEW_CLEARED'
  | 'ACADEMIC_REVIEW_RETAINED';

export interface FlagReviewDecisionOption {
  value: FlagReviewDecisionType;
  label: string;
  requiresReauth: boolean;
}

export const FLAG_REVIEW_DECISION_OPTIONS: ReadonlyArray<FlagReviewDecisionOption> = Object.freeze([
  { value: 'INSPECTION_NOTE', label: 'Catatan Pemeriksaan Pengawas', requiresReauth: false },
  { value: 'ESCALATED_TO_ADMIN', label: 'Eskalasi ke Administrator Sekolah', requiresReauth: false },
  { value: 'FLAG_CONFIRMED', label: 'Konfirmasi Pelanggaran Terbukti', requiresReauth: false },
  { value: 'FLAG_REVERSED_FALSE_POSITIVE', label: 'Batalkan Tanda (False Positive — Perlu Kata Sandi)', requiresReauth: true },
  { value: 'EMERGENCY_EXCEPTION', label: 'Pengecualian Darurat Ujian (Perlu Kata Sandi)', requiresReauth: true },
  { value: 'ACADEMIC_REVIEW_CLEARED', label: 'Tinjauan Akademik Dinyatakan Wajar', requiresReauth: false },
  { value: 'ACADEMIC_REVIEW_RETAINED', label: 'Pertahankan Catatan Tinjauan Akademik', requiresReauth: false },
]);

export type HelpRequestCategory = 'TEKNIS' | 'KONEKSI' | 'SOAL_TAMPILAN' | 'AKSESIBILITAS' | 'LAINNYA';

export const HELP_CATEGORY_OPTIONS: ReadonlyArray<{ value: HelpRequestCategory; label: string }> = Object.freeze([
  { value: 'TEKNIS', label: 'Kendala Teknis Perangkat' },
  { value: 'KONEKSI', label: 'Gangguan Koneksi / Jaringan' },
  { value: 'SOAL_TAMPILAN', label: 'Tampilan Soal / Gambar Bermasalah' },
  { value: 'AKSESIBILITAS', label: 'Bantuan Aksesibilitas' },
  { value: 'LAINNYA', label: 'Keperluan Lain di Ruang' },
]);

export type DirectedWarningSeverity = 'INFO' | 'PERINGATAN' | 'TEGAS';

export const WARNING_SEVERITY_OPTIONS: ReadonlyArray<{ value: DirectedWarningSeverity; label: string }> = Object.freeze([
  { value: 'INFO', label: 'Informasi Ruang' },
  { value: 'PERINGATAN', label: 'Peringatan Tertib' },
  { value: 'TEGAS', label: 'Peringatan Tegas Pengawas' },
]);

export type AuditCheckpointStream = 'activity' | 'violation' | 'session' | 'operational';

export const AUDIT_STREAM_OPTIONS: ReadonlyArray<{ value: AuditCheckpointStream; label: string }> = Object.freeze([
  { value: 'activity', label: 'Log Aktivitas Ujian (activity)' },
  { value: 'violation', label: 'Log Pelanggaran Integritas (violation)' },
  { value: 'session', label: 'Log Sesi & Autentikasi (session)' },
  { value: 'operational', label: 'Log Mutasi Operasional ACX (operational)' },
]);

export interface AttemptTimelineEvent {
  id: string;
  category: string;
  event_type: string;
  summary: string;
  actor_role?: string | null;
  actor_label?: string | null;
  created_at: string;
}

export interface AttemptTimelineResponse {
  items: AttemptTimelineEvent[];
  has_more?: boolean;
  server_now: string;
}

export interface SubmissionReceiptVerificationResponse {
  verified: boolean;
  receipt_verification_code?: string;
  id_hasil?: string | null;
  attempt_id?: string | null;
  id_siswa?: string | null;
  nama?: string | null;
  kelas?: string | null;
  mapel?: string | null;
  sesi_id?: string | null;
  ruang_id?: string | null;
  status?: string | null;
  waktu_selesai?: string | null;
  server_now: string;
}

export interface RoomBapDraftResponse {
  sesi_id: string;
  ruang_id: string;
  total_peserta?: number;
  hadir_count?: number;
  tidak_hadir_count?: number;
  submitted_count?: number;
  incident_count?: number;
  minutes_status?: string;
  finalized_at?: string | null;
  draft_summary?: string;
  server_now: string;
}

export interface FlaggedEscalationRow {
  review_id: string;
  attempt_id: string;
  sesi_id: string | null;
  ruang_id: string | null;
  id_siswa: string;
  nama: string;
  kelas: string;
  reason_code: string;
  reason_note: string;
  created_at: string;
}

export interface AuditCheckpointVerifyResponse {
  stream_name: string;
  verified: boolean;
  checked_checkpoints: number;
  broken_checkpoints?: number;
  latest_chain_hash?: string | null;
  server_now: string;
}

export interface CatalogExportIntentResponse {
  ok: boolean;
  paketId: string;
  mapel: string;
  format: 'CSV' | 'JSON' | 'XLSX' | 'PRINT' | 'PDF';
  itemCount: number;
  remainingQuota: number;
  windowSeconds: number;
  recordedAt: string;
}

export async function appendRoomMinutesAddendumRpc(
  accessToken: string,
  args: { sesiId: string; ruangId: string; addendumNote: string }
): Promise<{ ok?: boolean; id?: string; addendum_note?: string; server_now?: string }> {
  return callInsforgeRpc('rpc_append_room_minutes_addendum', accessToken, {
    p_sesi_id: args.sesiId,
    p_ruang_id: args.ruangId,
    p_addendum_note: args.addendumNote.trim(),
  });
}

export async function sendDirectedWarningRpc(
  accessToken: string,
  args: {
    sesiId: string;
    ruangId: string;
    messageText: string;
    severity?: DirectedWarningSeverity;
    targetAttemptId?: string | null;
  }
): Promise<{ sent?: boolean; warning_id?: string; severity?: string; server_now?: string }> {
  return callInsforgeRpc('rpc_send_directed_warning', accessToken, {
    p_sesi_id: args.sesiId,
    p_ruang_id: args.ruangId,
    p_message_text: args.messageText.trim(),
    p_severity: args.severity ?? 'PERINGATAN',
    p_target_attempt_id: args.targetAttemptId ?? null,
  });
}

export async function studentRequestHelpRpc(
  accessToken: string,
  args: { attemptId: string; category?: HelpRequestCategory; messageText?: string }
): Promise<{
  requested: boolean;
  coalesced?: boolean;
  help_id?: string;
  status?: string;
  cooldown_seconds?: number;
  server_now: string;
}> {
  return callInsforgeRpc('rpc_student_request_help', accessToken, {
    p_attempt_id: args.attemptId,
    p_category: args.category ?? 'TEKNIS',
    p_message_text: args.messageText?.trim() ?? '',
  });
}

export async function staffAcknowledgeHelpRequestRpc(
  accessToken: string,
  args: { helpId: string; status?: 'ACKNOWLEDGED' | 'RESOLVED'; resolutionNote?: string }
): Promise<{ updated?: boolean; help_id?: string; status?: string; server_now?: string }> {
  return callInsforgeRpc('rpc_staff_acknowledge_help_request', accessToken, {
    p_help_id: args.helpId,
    p_status: args.status ?? 'ACKNOWLEDGED',
    p_resolution_note: args.resolutionNote?.trim() ?? '',
  });
}

export async function staffSetInspectionHoldRpc(
  accessToken: string,
  args: { attemptId: string; holdActive: boolean; reason?: string }
): Promise<{ updated?: boolean; attempt_id?: string; hold_active?: boolean; server_now?: string }> {
  return callInsforgeRpc('rpc_staff_set_inspection_hold', accessToken, {
    p_attempt_id: args.attemptId,
    p_hold_active: args.holdActive,
    p_reason: args.reason?.trim() ?? '',
  });
}

export async function staffRecordFlagReviewRpc(
  accessToken: string,
  args: {
    attemptId: string;
    decisionType: FlagReviewDecisionType;
    reasonCode: string;
    reasonNote: string;
    violationLogId?: string | null;
    incidentId?: string | null;
    expiresAt?: string | null;
  }
): Promise<{
  recorded: boolean;
  review_id: string;
  attempt_id: string;
  decision_type: string;
  reason_code: string;
  created_at: string;
}> {
  return callInsforgeRpc('rpc_staff_record_flag_review', accessToken, {
    p_attempt_id: args.attemptId,
    p_decision_type: args.decisionType,
    p_reason_code: args.reasonCode.trim(),
    p_reason_note: args.reasonNote.trim(),
    p_violation_log_id: args.violationLogId ?? null,
    p_incident_id: args.incidentId ?? null,
    p_expires_at: args.expiresAt ?? null,
  });
}

export async function staffManageAccommodationRpc(
  accessToken: string,
  args: {
    idSiswa: string;
    attemptId?: string | null;
    extraGraceSeconds?: number;
    fullscreenExempt?: boolean;
    reason?: string;
    active?: boolean;
    expiresAt?: string | null;
  }
): Promise<{
  ok?: boolean;
  accommodation_id?: string;
  extra_grace_seconds?: number;
  fullscreen_exempt?: boolean;
  active?: boolean;
  server_now?: string;
}> {
  return callInsforgeRpc('rpc_staff_manage_accommodation', accessToken, {
    p_id_siswa: args.idSiswa,
    p_attempt_id: args.attemptId ?? null,
    p_extra_grace_seconds: Math.max(0, Math.min(95, Math.round(args.extraGraceSeconds ?? 0))),
    p_fullscreen_exempt: Boolean(args.fullscreenExempt),
    p_reason: args.reason?.trim() ?? '',
    p_active: args.active ?? true,
    p_expires_at: args.expiresAt ?? null,
  });
}

export async function staffVerifySubmissionReceiptRpc(
  accessToken: string,
  verificationCode: string
): Promise<SubmissionReceiptVerificationResponse> {
  return callInsforgeRpc('rpc_staff_verify_submission_receipt', accessToken, {
    p_verification_code: verificationCode.trim().toUpperCase(),
  });
}

export async function adminCreateAuditCheckpointRpc(
  accessToken: string,
  args: { streamName: AuditCheckpointStream; windowFrom?: string | null; windowTo?: string | null }
): Promise<{
  created?: boolean;
  checkpoint_id?: string;
  stream_name?: string;
  record_count?: number;
  chain_hash?: string;
  server_now?: string;
}> {
  return callInsforgeRpc('rpc_admin_create_audit_checkpoint', accessToken, {
    p_stream_name: args.streamName,
    p_window_from: args.windowFrom ?? null,
    p_window_to: args.windowTo ?? null,
  });
}

export async function adminVerifyAuditCheckpointsRpc(
  accessToken: string,
  streamName: AuditCheckpointStream
): Promise<AuditCheckpointVerifyResponse> {
  return callInsforgeRpc('rpc_admin_verify_audit_checkpoints', accessToken, {
    p_stream_name: streamName,
  });
}

export async function staffIssueAttendanceQrRpc(
  accessToken: string,
  args: { sesiId: string; pesertaId: string; ttlMinutes?: number }
): Promise<{
  issued?: boolean;
  sesi_id: string;
  peserta_id: string;
  qr_payload: string;
  expires_at: string;
  server_now: string;
}> {
  return callInsforgeRpc('rpc_staff_issue_attendance_qr', accessToken, {
    p_sesi_id: args.sesiId,
    p_peserta_id: args.pesertaId,
    p_ttl_minutes: Math.max(10, Math.min(720, Math.round(args.ttlMinutes ?? 120))),
  });
}

export async function staffVerifyAttendanceQrRpc(
  accessToken: string,
  args: { sesiId: string; ruangId: string; qrPayload: string }
): Promise<{
  verified?: boolean;
  ok?: boolean;
  sesi_id?: string;
  ruang_id?: string;
  peserta_id?: string;
  id_siswa?: string;
  nama?: string;
  manual_status?: string;
  server_now?: string;
}> {
  return callInsforgeRpc('rpc_staff_verify_attendance_qr', accessToken, {
    p_sesi_id: args.sesiId,
    p_ruang_id: args.ruangId,
    p_qr_payload: args.qrPayload.trim(),
  });
}

export async function adminRotateSessionTokenV2Rpc(
  accessToken: string,
  args: {
    sesiId: string;
    newToken: string;
    ttlSeconds?: number | null;
    overlapSeconds?: number;
    expectedUpdatedAt?: string | null;
  }
): Promise<{
  ok: boolean;
  sesi_id: string;
  token_ttl_seconds: number | null;
  previous_token_valid_until: string | null;
  updated_at: string;
  server_now: string;
}> {
  return callInsforgeRpc('rpc_admin_rotate_session_token_v2', accessToken, {
    p_sesi_id: args.sesiId,
    p_new_token: args.newToken.trim().toUpperCase(),
    p_ttl_seconds: args.ttlSeconds ?? null,
    p_overlap_seconds: Math.max(0, Math.min(1800, Math.round(args.overlapSeconds ?? 120))),
    p_expected_updated_at: args.expectedUpdatedAt ?? null,
  });
}

export async function staffListAttemptTimelineRpc(
  accessToken: string,
  args: { attemptId: string; cursorAt?: string | null; cursorId?: string | null; limit?: number }
): Promise<AttemptTimelineResponse> {
  return callInsforgeRpc('rpc_staff_list_attempt_timeline', accessToken, {
    p_attempt_id: args.attemptId,
    p_cursor_at: args.cursorAt ?? null,
    p_cursor_id: args.cursorId ?? null,
    p_limit: Math.max(1, Math.min(200, Math.round(args.limit ?? 50))),
  });
}

export async function getRoomBapDraftRpc(
  accessToken: string,
  args: { sesiId: string; ruangId: string }
): Promise<RoomBapDraftResponse> {
  return callInsforgeRpc('rpc_get_room_bap_draft', accessToken, {
    p_sesi_id: args.sesiId,
    p_ruang_id: args.ruangId,
  });
}

export async function adminGetFlaggedEscalationsRpc(
  accessToken: string,
  args?: { sesiId?: string | null; limit?: number }
): Promise<{ items: FlaggedEscalationRow[]; server_now: string }> {
  return callInsforgeRpc('rpc_admin_get_flagged_escalations', accessToken, {
    p_sesi_id: args?.sesiId ?? null,
    p_limit: Math.max(1, Math.min(200, Math.round(args?.limit ?? 50))),
  });
}

export async function recordCatalogExportIntentApi(
  accessToken: string,
  args: {
    paketId: string;
    format?: 'CSV' | 'JSON' | 'XLSX' | 'PRINT' | 'PDF';
    itemCount?: number;
    reason?: string;
  }
): Promise<CatalogExportIntentResponse> {
  const url = `${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/admin/catalog/packages/${encodeURIComponent(args.paketId.trim())}/export-intent`;
  const bodyPayload = JSON.stringify({
    format: args.format ?? 'CSV',
    itemCount: Math.max(0, Math.round(args.itemCount ?? 0)),
    reason: args.reason?.trim() ?? '',
  });
  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(
    accessToken,
    (bearer) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${bearer}`,
          'X-Client-Build': CLIENT_BUILD_VERSION,
        },
        body: bodyPayload,
      }),
    { transientRetries: 1 }
  );
  let parsedBody: unknown = null;
  try {
    parsedBody = await res.json();
  } catch {
    parsedBody = null;
  }
  if (!res.ok) {
    if (res.status === 429) {
      const retryAfter = res.headers?.get?.('retry-after');
      const retryHint = retryAfter && /^\d+$/.test(retryAfter.trim())
        ? `Coba lagi dalam ${retryAfter.trim()} detik.`
        : 'Tunggu beberapa menit sebelum mengekspor bank soal kembali.';
      throw new InsforgeApiError({
        status: 429,
        code: 'EXPORT_QUOTA_EXCEEDED',
        userMessage: 'Batas kuota ekspor bank soal sementara terlampaui.',
        recoveryHint: retryHint,
        isAuthExpired: false,
        raw: JSON.stringify(parsedBody ?? ''),
      });
    }
    throwApiErrorFromResponse(res, parsedBody, refreshOutcome);
  }
  return parsedBody as CatalogExportIntentResponse;
}

export type OptionShuffleMode = 'AUTO' | 'SHUFFLE' | 'FIXED';

export async function staffSetQuestionPresentationRpc(
  accessToken: string,
  args: {
    questionId: string;
    optionShuffleMode?: OptionShuffleMode;
    stimulusGroupId?: string | null;
    stimulusOrder?: number;
  }
): Promise<{
  updated: boolean;
  question_id: string;
  paket_id: string;
  id_soal: string;
  option_shuffle_mode: OptionShuffleMode;
  stimulus_group_id: string | null;
  stimulus_order: number;
  server_now: string;
}> {
  return callInsforgeRpc('rpc_staff_set_question_presentation', accessToken, {
    p_question_id: args.questionId,
    p_option_shuffle_mode: args.optionShuffleMode ?? 'AUTO',
    p_stimulus_group_id: args.stimulusGroupId?.trim() || null,
    p_stimulus_order: Math.max(0, Math.min(10_000, Math.round(args.stimulusOrder ?? 0))),
  });
}

export async function staffGetPostExamReviewAnalyticsRpc(
  accessToken: string,
  args: {
    paketId: string;
    sesiId?: string | null;
    ruangId?: string | null;
    periodId?: string | null;
    limit?: number;
  }
): Promise<PostExamReviewAnalyticsResponse> {
  return callInsforgeRpc('rpc_staff_get_post_exam_review_analytics', accessToken, {
    p_paket_id: args.paketId.trim(),
    p_sesi_id: args.sesiId?.trim() || null,
    p_ruang_id: args.ruangId?.trim() || null,
    p_period_id: args.periodId?.trim() || null,
    p_limit: Math.max(1, Math.min(300, Math.round(args.limit ?? 200))),
  });
}

export async function staffGetAttemptForensicReportRpc(
  accessToken: string,
  attemptId: string
): Promise<AttemptForensicReportResponse> {
  return callInsforgeRpc('rpc_staff_get_attempt_forensic_report', accessToken, {
    p_attempt_id: attemptId.trim(),
  });
}

