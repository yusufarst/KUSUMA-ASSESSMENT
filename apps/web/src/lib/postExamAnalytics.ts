export type ReviewSpeedIndicator = 'INSUFFICIENT_DATA' | 'VERY_FAST_REVIEW' | 'FAST_REVIEW' | 'NORMAL';
export type ArrivalContext = 'NORMAL' | 'BURST_SERVER_ARRIVAL_REVIEW' | 'OFFLINE_OR_BATCH_FLUSH_DETECTED';
export type DwellCoverage = 'OBSERVED' | 'PARTIAL' | 'UNAVAILABLE';
export type TelemetryCoverage = 'OBSERVED' | 'NO_TELEMETRY_OBSERVED_NOT_ZERO_GUARANTEE';
export type ReviewPriorityBand =
  | 'UNKNOWN_INSUFFICIENT_EVIDENCE'
  | 'LOW_PRIORITY'
  | 'MEDIUM_REVIEW'
  | 'HIGH_REVIEW';

export interface ReviewPriorityComponent {
  code: string;
  label: string;
  weight: number;
  observed_value: unknown;
  points: number;
  source: string;
  observed_at: string | null;
  coverage: string;
}

export interface PostExamParticipantReviewRow {
  attempt_id: string;
  id_siswa: string;
  nama: string;
  kelas: string;
  sesi_id: string | null;
  ruang_id: string | null;
  result_status: string;
  attempt_status: string;
  presentation_version?: number | null;
  answered_count: number;
  unanswered_count: number;
  duration_seconds: number;
  scheduled_duration_seconds: number;
  seconds_per_answered_item: number | null;
  speed_indicator: ReviewSpeedIndicator;
  arrival_context: ArrivalContext;
  max_answers_in_2s_bucket: number;
  offline_flush_answer_count: number;
  final_submit_answer_count: number;
  total_answer_changes: number;
  items_with_multiple_changes: number;
  dwell_observed_items: number | null;
  dwell_median_ms: number | null;
  dwell_min_ms: number | null;
  observed_idle_ms: number | null;
  dwell_missing_intervals: number;
  offline_gap_count: number;
  dwell_coverage: DwellCoverage;
  tab_hidden_events: number;
  focus_blur_events: number;
  released_grace_count: number;
  confirmed_incidents_count: number;
  unique_focus_interruption_episodes: number;
  reconnect_count: number;
  sas_distinct_devices: number;
  sas_fenced_sessions: number;
  supervised_transfers: number;
  open_help_requests_count: number;
  flag_reviews_count: number;
  telemetry_coverage: TelemetryCoverage;
  review_priority_score: number;
  review_priority_band: ReviewPriorityBand;
  priority_components: ReviewPriorityComponent[];
}

export interface CanonicalSimilarityPair {
  attempt_id_a: string;
  attempt_id_b: string;
  nama_a: string;
  nama_b: string;
  kelas_a: string;
  kelas_b: string;
  same_room: boolean;
  shared_answered_items: number;
  canonical_match_count: number;
  canonical_match_rate: number;
  shared_rare_wrong_count: number;
  empirical_denominator: number;
  review_note: string;
}

export interface PostExamReviewAnalyticsResponse {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  sample_size: number;
  in_progress_count: number;
  small_cell_threshold: number;
  similarity_suppressed: boolean;
  suppression_reason: string | null;
  evaluated_cohort_size: number;
  cohort_truncated: boolean;
  participants: PostExamParticipantReviewRow[];
  canonical_similarity_pairs: CanonicalSimilarityPair[];
  rare_wrong_overlap_pairs: CanonicalSimilarityPair[];
  automated_penalty_applied: boolean;
  human_review_required: boolean;
  excluded_deferred_features: string[];
  limitations: string[];
  server_now: string;
}

export interface AttemptForensicReportResponse {
  report_version: string;
  viewer_role: string;
  attempt: {
    attempt_id: string;
    id_siswa: string;
    nama: string;
    kelas: string;
    mode: string;
    sesi_id: string | null;
    ruang_id: string | null;
    paket_id: string;
    mapel: string;
    status: string;
    result_status?: string | null;
    started_at: string | null;
    submitted_at: string | null;
    duration_seconds: number;
    reset_count: number;
    presentation_version?: number | null;
    participant_watermark_code?: string | null;
    receipt_verification_code?: string | null;
  };
  answer_transition_summary: {
    answered_items?: number;
    total_answer_changes?: number;
    items_with_multiple_changes?: number;
    offline_flush_items?: number;
    doubt_marked_items?: number;
  };
  incidents: Array<{
    id: string;
    reason: string;
    source: string;
    status: string;
    grace_seconds: number;
    strike_number?: number | null;
    opened_at: string;
    resolved_at?: string | null;
  }>;
  integrity_events: Array<{
    id: number;
    event_category: string;
    signal_code: string;
    client_type: string;
    server_verdict: string;
    trust_level: string;
    penalty_applied: boolean;
    claimed_signals: Record<string, unknown>;
    created_at: string;
  }>;
  flag_reviews: Array<{
    id: string;
    decision_type: string;
    reason_code: string;
    reason_note: string;
    actor_role: string;
    expires_at?: string | null;
    created_at: string;
  }>;
  supervised_transfers: Array<{
    id: string;
    authorized_by_role: string;
    reason: string;
    status: string;
    created_at: string;
    completed_at?: string | null;
  }>;
  accommodations: Array<{
    id: string;
    extra_grace_seconds: number;
    fullscreen_exempt: boolean;
    reason: string;
    approved_role: string;
    active: boolean;
    expires_at?: string | null;
    created_at: string;
  }>;
  recent_activity_logs: Array<{
    id: string;
    aktivitas: string;
    keterangan: string;
    created_at: string;
  }>;
  uncertainty_notes: string[];
  excluded_restricted_fields: string[];
  automated_penalty_applied: boolean;
  human_review_required: boolean;
  server_now: string;
}

/**
 * Scope control registry (WP-09 #111, #112, #113, #114, #118, #122, #160):
 * intentionally excluded to prevent speculative classifiers or false cheating accusations.
 */
export const EXCLUDED_WP09_SCOPE_ITEMS = Object.freeze([
  '111_SEAT_PROXIMITY_INFERENCE',
  '112_SYNCHRONIZED_ARRIVAL_CLASSIFIER',
  '113_ESSAY_SIMILARITY',
  '114_LONGITUDINAL_DEVIATION_MODEL',
  '118_AUTOMATION_CLASSIFIER',
  '122_COLLUSION_GRAPH',
  '160_AUTO_CLICKER_CLASSIFIER',
] as const);

const RESTRICTED_EXPORT_KEYS = new Set([
  'kunci_jawaban',
  'active_token_hash',
  'active_qr_hash',
  'question_seed',
  'password_hash',
  'transfer_ticket_hash',
  'pembahasan',
]);

export function rankReviewQueueDeterministically(
  rows: readonly PostExamParticipantReviewRow[]
): PostExamParticipantReviewRow[] {
  return [...rows].sort(
    (a, b) =>
      b.open_help_requests_count - a.open_help_requests_count ||
      b.confirmed_incidents_count - a.confirmed_incidents_count ||
      b.review_priority_score - a.review_priority_score ||
      a.kelas.localeCompare(b.kelas, 'id') ||
      a.nama.localeCompare(b.nama, 'id') ||
      a.attempt_id.localeCompare(b.attempt_id)
  );
}

export function formatReviewPriorityBand(band: ReviewPriorityBand): {
  label: string;
  variant: 'neutral' | 'warning' | 'danger' | 'brand';
} {
  switch (band) {
    case 'HIGH_REVIEW':
      return { label: 'Prioritas Tinjauan Tinggi', variant: 'danger' };
    case 'MEDIUM_REVIEW':
      return { label: 'Prioritas Tinjauan Sedang', variant: 'warning' };
    case 'UNKNOWN_INSUFFICIENT_EVIDENCE':
      return { label: 'Bukti Belum Cukup (Unknown)', variant: 'neutral' };
    default:
      return { label: 'Prioritas Rendah', variant: 'brand' };
  }
}

export function formatSpeedIndicator(ind: ReviewSpeedIndicator): string {
  switch (ind) {
    case 'INSUFFICIENT_DATA':
      return 'Data belum cukup (minimal 3 soal terjawab)';
    case 'VERY_FAST_REVIEW':
      return 'Tempo sangat cepat (< 8 dtk/soal -- tinjau konteks)';
    case 'FAST_REVIEW':
      return 'Tempo relatif cepat (< 15 dtk/soal -- tinjau konteks)';
    default:
      return 'Tempo wajar';
  }
}

export function formatArrivalContext(ctx: ArrivalContext): string {
  switch (ctx) {
    case 'OFFLINE_OR_BATCH_FLUSH_DETECTED':
      return 'Pengiriman batch / sinkronisasi ulang pasca-offline (bukan bukti pengisian serentak)';
    case 'BURST_SERVER_ARRIVAL_REVIEW':
      return 'Gelombang kiriman server cepat (perlu konteks konektivitas)';
    default:
      return 'Alur kiriman bertahap normal';
  }
}

function scrubRestrictedKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (RESTRICTED_EXPORT_KEYS.has(k.trim().toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

export function buildSanitizedForensicReportText(report: AttemptForensicReportResponse): string {
  const a = scrubRestrictedKeys(report.attempt as unknown as Record<string, unknown>);
  const lines: string[] = [
    '========================================================================',
    'KUSUMA ASSESSMENT -- LAPORAN FORENSIK TINJAUAN MANUSIA (TERBATAS)',
    `Versi Laporan     : ${report.report_version}`,
    `Peran Peninjau    : ${report.viewer_role}`,
    `Waktu Server (UTC): ${report.server_now}`,
    '========================================================================',
    '',
    '1. IDENTITAS PERCOBAAN',
    `   Attempt ID     : ${String(a.attempt_id ?? '-')}`,
    `   Peserta        : ${String(a.nama ?? '-')} (${String(a.id_siswa ?? '-')}) / Kelas ${String(a.kelas ?? '-')}`,
    `   Sesi / Ruang   : ${String(a.sesi_id ?? '-')} / ${String(a.ruang_id ?? '-')}`,
    `   Paket / Mapel  : ${String(a.paket_id ?? '-')} / ${String(a.mapel ?? '-')}`,
    `   Status         : ${String(a.status ?? '-')} (Hasil: ${String(a.result_status ?? '-')})`,
    `   Durasi (detik) : ${String(a.duration_seconds ?? 0)}`,
    `   Kode Tanda Terima : ${String(a.receipt_verification_code ?? '-')}`,
    ...(a.participant_watermark_code
      ? [`   Kode Watermark : ${String(a.participant_watermark_code)}`]
      : ['   Kode Watermark : [Disembunyikan untuk peran ini]']),
    '',
    '2. RINGKASAN TRANSISI JAWABAN (TANPA KUNCI JAWABAN)',
    `   Butir terjawab          : ${report.answer_transition_summary.answered_items ?? 0}`,
    `   Transisi perubahan sah  : ${report.answer_transition_summary.total_answer_changes ?? 0}`,
    `   Butir ubah >= 2 kali    : ${report.answer_transition_summary.items_with_multiple_changes ?? 0}`,
    `   Item flush offline/beacon: ${report.answer_transition_summary.offline_flush_items ?? 0}`,
    '',
    `3. INSIDEN RESMI (${report.incidents.length})`,
    ...report.incidents.map(
      (i) => `   - [${i.opened_at}] ${i.reason} | Status=${i.status} | Sumber=${i.source} | Strike=${i.strike_number ?? '-'}`
    ),
    '',
    `4. TINJAUAN PENGAWAS / ADMIN (${report.flag_reviews.length})`,
    ...report.flag_reviews.map(
      (r) => `   - [${r.created_at}] ${r.actor_role}: ${r.decision_type} (${r.reason_code}) -- ${r.reason_note}`
    ),
    '',
    `5. PERPINDAHAN PERANGKAT TERAWASI (${report.supervised_transfers.length})`,
    ...report.supervised_transfers.map(
      (t) => `   - [${t.created_at}] Otorisator=${t.authorized_by_role} | Status=${t.status} | Alasan=${t.reason}`
    ),
    '',
    `6. EVENT INTEGRITAS & TELEMETRI KLIEN (${report.integrity_events.length})`,
    ...report.integrity_events.map(
      (e) =>
        `   - [${e.created_at}] ${e.event_category}/${e.signal_code} | Trust=${e.trust_level} | Verdict=${e.server_verdict} | Penalty=${e.penalty_applied ? 'YA' : 'TIDAK'}`
    ),
    '',
    '7. CATATAN KETIDAKPASTIAN & BATASAN BUKTI',
    ...report.uncertainty_notes.map((n) => `   * ${n}`),
    '',
    `Sanksi Otomatis Diterapkan : ${report.automated_penalty_applied ? 'YA' : 'TIDAK'}`,
    `Wajib Tinjauan Manusia     : ${report.human_review_required ? 'YA' : 'TIDAK'}`,
    `Kolom Terlarang Dikecualikan: ${report.excluded_restricted_fields.join(', ')}`,
  ];

  return lines.join('\n');
}
