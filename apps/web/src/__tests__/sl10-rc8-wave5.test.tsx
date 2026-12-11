import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminPostExamReviewPanel } from '@/components/admin/AdminPostExamReviewPanel';
import { SeatingLayoutGrid } from '@/components/proctor/SeatingLayoutGrid';
import { DeviceReadinessPanel } from '@/components/student/DeviceReadinessPanel';
import { createExamDwellTracker } from '@/lib/examDwellTracker';
import { BROWSER_UNVERIFIABLE_BOUNDARIES } from '@/lib/platform/clientPlatform';
import {
  buildSanitizedForensicReportText,
  EXCLUDED_WP09_SCOPE_ITEMS,
  formatArrivalContext,
  formatReviewPriorityBand,
  rankReviewQueueDeterministically,
  type AttemptForensicReportResponse,
  type PostExamParticipantReviewRow,
  type PostExamReviewAnalyticsResponse,
} from '@/lib/postExamAnalytics';
import { evaluateDeviceReadiness, type ReadinessEnv } from '@/lib/sl6/deviceReadiness';

function makeParticipantRow(overrides: Partial<PostExamParticipantReviewRow>): PostExamParticipantReviewRow {
  return {
    attempt_id: 'att-1',
    id_siswa: 'S-1',
    nama: 'Peserta Satu',
    kelas: 'X-1',
    sesi_id: 'SES-1',
    ruang_id: 'R-1',
    result_status: 'SELESAI',
    attempt_status: 'SUBMITTED',
    answered_count: 10,
    unanswered_count: 0,
    duration_seconds: 600,
    scheduled_duration_seconds: 3600,
    seconds_per_answered_item: 60,
    speed_indicator: 'NORMAL',
    arrival_context: 'NORMAL',
    max_answers_in_2s_bucket: 1,
    offline_flush_answer_count: 0,
    final_submit_answer_count: 1,
    total_answer_changes: 2,
    items_with_multiple_changes: 0,
    dwell_observed_items: 10,
    dwell_median_ms: 45_000,
    dwell_min_ms: 15_000,
    observed_idle_ms: 0,
    dwell_missing_intervals: 0,
    offline_gap_count: 0,
    dwell_coverage: 'OBSERVED',
    tab_hidden_events: 0,
    focus_blur_events: 0,
    released_grace_count: 0,
    confirmed_incidents_count: 0,
    unique_focus_interruption_episodes: 0,
    reconnect_count: 0,
    sas_distinct_devices: 1,
    sas_fenced_sessions: 0,
    supervised_transfers: 0,
    open_help_requests_count: 0,
    flag_reviews_count: 0,
    telemetry_coverage: 'OBSERVED',
    review_priority_score: 0,
    review_priority_band: 'LOW_PRIORITY',
    priority_components: [],
    ...overrides,
  };
}

describe('SL10 RC8 Wave 5 — WP-09 Post-Exam Analytics, Dwell Tracker & WP-10 Capability Readiness (Web)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ranks review queue deterministically by help urgency, incidents, score, and student canonical order without punitive verdict labels', () => {
    const rLow = makeParticipantRow({ attempt_id: 'att-a', nama: 'Zaki', review_priority_score: 10 });
    const rMed = makeParticipantRow({ attempt_id: 'att-b', nama: 'Budi', review_priority_score: 40, confirmed_incidents_count: 1 });
    const rHelp = makeParticipantRow({ attempt_id: 'att-c', nama: 'Cici', review_priority_score: 30, open_help_requests_count: 1 });

    const ranked = rankReviewQueueDeterministically([rLow, rMed, rHelp]);
    expect(ranked.map((r) => r.attempt_id)).toEqual(['att-c', 'att-b', 'att-a']);

    expect(formatReviewPriorityBand('HIGH_REVIEW').label).not.toMatch(/curang|vonis|nol/i);
    expect(formatReviewPriorityBand('UNKNOWN_INSUFFICIENT_EVIDENCE').label).toContain('Unknown');
    expect(formatArrivalContext('OFFLINE_OR_BATCH_FLUSH_DETECTED')).toContain('pasca-offline');
    expect(EXCLUDED_WP09_SCOPE_ITEMS).toContain('111_SEAT_PROXIMITY_INFERENCE');
    expect(EXCLUDED_WP09_SCOPE_ITEMS).toContain('122_COLLUSION_GRAPH');
  });

  it('builds sanitized forensic TXT output preserving uncertainty notes and excluding restricted fields', () => {
    const report: AttemptForensicReportResponse & { attempt: Record<string, unknown> } = {
      report_version: 'SL10-RC8-FORENSIC-V1',
      viewer_role: 'ADMIN',
      attempt: {
        attempt_id: 'att-f-1',
        id_siswa: 'S-101',
        nama: 'Bima',
        kelas: 'XI-2',
        mode: 'OFFICIAL',
        sesi_id: 'SES-1',
        ruang_id: 'R-2',
        paket_id: 'PKT-1',
        mapel: 'Fisika',
        status: 'SUBMITTED',
        started_at: '2026-12-07T01:00:00Z',
        submitted_at: '2026-12-07T01:45:00Z',
        duration_seconds: 2700,
        reset_count: 0,
        receipt_verification_code: 'RCP-1111-2222-3333',
        kunci_jawaban: 'SECRET_SHOULD_NOT_APPEAR',
        question_seed: 'SECRET_SEED_XYZ',
      },
      answer_transition_summary: {
        answered_items: 40,
        total_answer_changes: 6,
        items_with_multiple_changes: 1,
        offline_flush_items: 2,
      },
      incidents: [],
      integrity_events: [],
      flag_reviews: [],
      supervised_transfers: [],
      accommodations: [],
      recent_activity_logs: [],
      uncertainty_notes: ['Sinyal klien bersifat UNVERIFIED_CLIENT_CLAIM.'],
      excluded_restricted_fields: ['kunci_jawaban', 'active_token_hash', 'question_seed'],
      automated_penalty_applied: false,
      human_review_required: true,
      server_now: '2026-12-07T02:00:00Z',
    };

    const txt = buildSanitizedForensicReportText(report as AttemptForensicReportResponse);
    expect(txt).toContain('RCP-1111-2222-3333');
    expect(txt).toContain('UNVERIFIED_CLIENT_CLAIM');
    expect(txt).toContain('Sanksi Otomatis Diterapkan : TIDAK');
    expect(txt).not.toContain('SECRET_SHOULD_NOT_APPEAR');
    expect(txt).not.toContain('SECRET_SEED_XYZ');
  });

  it('tracks dwell and idle separately from offline/hidden missing intervals without making network requests', () => {
    const tracker = createExamDwellTracker({ idleThresholdMs: 20_000 });
    tracker.enterQuestion('SOAL-1', 1_000);
    tracker.enterQuestion('SOAL-2', 31_000); // 30s on SOAL-1 (10s past 20s idle threshold)
    tracker.markHiddenOrOffline('OFFLINE', 36_000); // 5s active + offline gap recorded
    tracker.markVisibleAndOnline(46_000);
    tracker.enterQuestion('SOAL-2', 56_000);
    const summary = tracker.buildBoundedSummary(66_000);

    expect(summary.observed_items).toBe(2);
    expect(summary.offline_gaps).toBe(1);
    expect(summary.missing_intervals).toBe(1);
    expect(summary.coverage).toBe('PARTIAL');
    expect(summary.observed_idle_ms).toBe(10_000);
    expect(tracker.hasPendingDelta()).toBe(true);
    tracker.markFlushed();
    expect(tracker.hasPendingDelta()).toBe(false);
  });

  it('renders capability-based OS readiness and recovery hints without UA blacklisting', async () => {
    const base: ReadinessEnv = {
      hasIndexedDb: true,
      hasCryptoSubtle: true,
      hasFetch: true,
      online: true,
      viewportWidth: 390,
      fullscreenSupported: true,
      standalone: false,
      visibilityApiSupported: false,
      broadcastChannelOrStorageSupported: true,
      storageProbe: async () => ({ writable: false, quotaBytes: null, usageBytes: null }),
      battery: async () => null,
    };

    const checks = await evaluateDeviceReadiness(base);
    expect(checks.find((c) => c.id === 'OS_COMPATIBILITY')?.level).toBe('WARN');
    expect(checks.find((c) => c.id === 'OS_COMPATIBILITY')?.recoveryHint).toContain('peramban');
    expect(checks.find((c) => c.id === 'PLATFORM_LIMITATIONS')?.level).toBe('UNVERIFIABLE');
    expect(BROWSER_UNVERIFIABLE_BOUNDARIES.length).toBeGreaterThanOrEqual(4);

    render(<DeviceReadinessPanel env={{ ...base, hasCryptoSubtle: false }} />);
    expect(await screen.findByText('Perangkat belum siap.')).toBeInTheDocument();
    expect(screen.getByText('Perbarui peramban dan gunakan satu tab ujian.')).toBeInTheDocument();
    expect(screen.getByText(/Gunakan jendela peramban biasa/i)).toBeInTheDocument();
  });

  it('loads AdminPostExamReviewPanel strictly on demand, honors small-cell suppression, and opens forensic dialog', async () => {
    const analyticsPayload: PostExamReviewAnalyticsResponse = {
      paket_id: 'PKT-W5',
      nama_paket: 'Matematika W5',
      mapel: 'Matematika',
      sample_size: 3,
      in_progress_count: 0,
      small_cell_threshold: 5,
      similarity_suppressed: true,
      suppression_reason: 'SMALL_COHORT_N_LT_5',
      evaluated_cohort_size: 0,
      cohort_truncated: false,
      participants: [
        makeParticipantRow({
          attempt_id: 'att-w5-1',
          nama: 'Sinta Dewi',
          review_priority_score: 65,
          review_priority_band: 'HIGH_REVIEW',
        }),
      ],
      canonical_similarity_pairs: [],
      rare_wrong_overlap_pairs: [],
      automated_penalty_applied: false,
      human_review_required: true,
      excluded_deferred_features: ['111_SEAT_PROXIMITY_INFERENCE'],
      limitations: ['Tinjauan manusia wajib.'],
      server_now: '2026-12-07T02:00:00Z',
    };

    const forensicPayload: AttemptForensicReportResponse = {
      report_version: 'SL10-RC8-FORENSIC-V1',
      viewer_role: 'ADMIN',
      attempt: {
        attempt_id: 'att-w5-1',
        id_siswa: 'S-W5-1',
        nama: 'Sinta Dewi',
        kelas: 'XII-A',
        mode: 'OFFICIAL',
        sesi_id: 'SES-1',
        ruang_id: 'R-1',
        paket_id: 'PKT-W5',
        mapel: 'Matematika',
        status: 'SUBMITTED',
        started_at: '2026-12-07T01:00:00Z',
        submitted_at: '2026-12-07T01:30:00Z',
        duration_seconds: 1800,
        reset_count: 0,
        receipt_verification_code: 'RCP-W5-001',
      },
      answer_transition_summary: { total_answer_changes: 4 },
      incidents: [],
      integrity_events: [],
      flag_reviews: [],
      supervised_transfers: [],
      accommodations: [],
      recent_activity_logs: [],
      uncertainty_notes: ['Bukan bukti otomatis kecurangan.'],
      excluded_restricted_fields: ['kunci_jawaban'],
      automated_penalty_applied: false,
      human_review_required: true,
      server_now: '2026-12-07T02:00:00Z',
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('rpc_staff_get_post_exam_review_analytics')) {
        return new Response(JSON.stringify(analyticsPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('rpc_staff_get_attempt_forensic_report')) {
        return new Response(JSON.stringify(forensicPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    render(
      <AdminPostExamReviewPanel
        accessToken="jwt-adm-w5"
        packages={[{ paket_id: 'PKT-W5', nama_paket: 'Matematika W5', mapel: 'Matematika' }]}
      />
    );

    // Strictly on-demand: zero network fetch on mount
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Muat Indikator Tinjauan/i }));

    expect(await screen.findByText(/Sinta Dewi/)).toBeInTheDocument();
    expect(screen.getByText(/kohort < 5/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Laporan/i }));
    await waitFor(() => {
      expect(screen.getByText(/RCP-W5-001/)).toBeInTheDocument();
    });
  });

  it('SeatingLayoutGrid renders non-physical-coordinate disclaimer and priority legend', () => {
    render(
      <SeatingLayoutGrid
        seats={[
          { key: 's1', nama: 'Ani', kelas: 'X-1', groupLabel: 'R1', statusLabel: 'Sedang Mengerjakan', tone: 'info' },
        ]}
      />
    );
    expect(screen.getByText(/bukan koordinat kursi fisik terverifikasi/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Legenda prioritas tinjauan pengawas/i)).toBeInTheDocument();
  });
});
