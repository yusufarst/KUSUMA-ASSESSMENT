-- ============================================================================
-- SL10-RC8 Wave 5 (Migration seqNo 48 -- WP-09: Items 104-110, 115-117, 119-121, 123)
-- Additive accepted-answer transition counter, bounded post-exam human-review
-- analytics RPC (empirical denominators, offline batch distinction, small-cell
-- suppression n < 5, decomposed review priority), and role-scoped attempt
-- forensic report RPC (zero automated penalties, zero deferred classifiers).
-- Preserves all 47 prior migration steps byte-for-byte. Executed as mas_migrator.
-- Strict ASCII & LF-only transactional migration (no top-level BEGIN/COMMIT/ROLLBACK).
-- ============================================================================

-- ============================================================================
-- 1. Additive Answer Transition Counter (#108 -- retries/doubt-only untouched)
-- ============================================================================
ALTER TABLE public.exam_answers
    ADD COLUMN IF NOT EXISTS change_count INT NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.exam_answers'::regclass
          AND conname = 'chk_sl10_exam_answers_change_count_nonneg'
    ) THEN
        ALTER TABLE public.exam_answers
            ADD CONSTRAINT chk_sl10_exam_answers_change_count_nonneg
            CHECK (change_count >= 0);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public._sl10_track_answer_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    -- Increment only when an accepted higher revision actually alters the answer content
    -- (idempotent retries, stale revisions, and is_doubt-only toggles never inflate change_count).
    IF COALESCE(NEW.revision, 0) > COALESCE(OLD.revision, 0)
       AND (
           NEW.legacy_answer IS DISTINCT FROM OLD.legacy_answer
           OR NEW.answer_json IS DISTINCT FROM OLD.answer_json
       )
    THEN
        NEW.change_count := COALESCE(OLD.change_count, 0) + 1;
    ELSE
        NEW.change_count := COALESCE(OLD.change_count, NEW.change_count, 0);
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_track_answer_transition()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_exam_answers_change_count ON public.exam_answers;
CREATE TRIGGER trg_sl10_exam_answers_change_count
    BEFORE UPDATE ON public.exam_answers
    FOR EACH ROW EXECUTE FUNCTION public._sl10_track_answer_transition();

CREATE INDEX IF NOT EXISTS idx_sl10_integrity_events_attempt_dwell
    ON public.exam_integrity_events (attempt_id, created_at DESC, id DESC)
    WHERE event_category = 'NON_CHEATING_SIGNAL' AND signal_code = 'DWELL_SUMMARY_BATCH';

CREATE INDEX IF NOT EXISTS idx_sl10_help_requests_attempt_open
    ON public.exam_help_requests (attempt_id)
    WHERE status = 'OPEN';

-- ============================================================================
-- 2. Post-Exam Bounded Human-Review Analytics RPC (#104-#110, #115-#117, #119-#121)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_staff_get_post_exam_review_analytics(
    p_paket_id TEXT,
    p_sesi_id TEXT DEFAULT NULL,
    p_ruang_id TEXT DEFAULT NULL,
    p_period_id TEXT DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_uid                     UUID := (SELECT auth.uid());
    v_role                    TEXT := public.current_app_role();
    v_paket                   TEXT := btrim(COALESCE(p_paket_id, ''));
    v_sesi                    TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_ruang                   TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_period                  TEXT := NULLIF(btrim(COALESCE(p_period_id, '')), '');
    v_limit                   INT := GREATEST(1, LEAST(300, COALESCE(p_limit, 200)));
    v_pkg                     public.question_packages%ROWTYPE;
    v_scope                   RECORD;
    v_now                     TIMESTAMPTZ := clock_timestamp();
    v_sample_size             INT := 0;
    v_in_progress_count       INT := 0;
    v_evaluated_cohort_size   INT := 0;
    v_cohort_truncated        BOOLEAN := FALSE;
    v_similarity_suppressed   BOOLEAN := TRUE;
    v_suppression_reason      TEXT := 'SMALL_COHORT_N_LT_5';
    v_participants            JSONB := '[]'::jsonb;
    v_canonical_pairs         JSONB := '[]'::jsonb;
    v_rare_wrong_pairs        JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya staf berwenang yang dapat melihat indikator tinjauan pasca-ujian.'
            USING ERRCODE = '42501';
    END IF;

    IF v_paket = '' THEN
        RAISE EXCEPTION 'paket_id wajib diisi untuk analitik tinjauan pasca-ujian.' USING ERRCODE = '22023';
    END IF;

    IF v_role = 'GURU' THEN
        SELECT * INTO v_scope FROM public._l41_can_view_subject_analytics(v_paket, NULL);
        IF NOT COALESCE(v_scope.allowed, FALSE) THEN
            RAISE EXCEPTION 'Akses ditolak: paket soal berada di luar cakupan mata pelajaran Anda.'
                USING ERRCODE = '42501';
        END IF;
    ELSIF v_role = 'PENGAWAS' THEN
        IF v_sesi IS NULL OR v_ruang IS NULL OR NOT public._l41_is_proctor_assigned_room_session(v_sesi, v_ruang) THEN
            RAISE EXCEPTION 'Akses ditolak: pengawas hanya dapat melihat analitik sesi dan ruang pengawasannya.'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_paket
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal % tidak ditemukan.', v_paket USING ERRCODE = 'P0002';
    END IF;

    SELECT count(*)::int INTO v_in_progress_count
    FROM public.exam_attempts ea
    WHERE ea.paket_id = v_paket
      AND ea.status = 'IN_PROGRESS'
      AND (v_period IS NULL OR v_period = 'ALL' OR ea.period_id = v_period)
      AND (v_sesi IS NULL OR v_sesi = 'ALL' OR ea.sesi_id = v_sesi)
      AND (v_ruang IS NULL OR v_ruang = 'ALL' OR public.are_rooms_in_same_physical_room(ea.ruang_id, v_ruang));

    SELECT count(*)::int INTO v_sample_size
    FROM public.exam_results er
    JOIN public.exam_attempts ea ON ea.id = er.attempt_id
    WHERE er.paket_id = v_paket
      AND er.archived_at IS NULL
      AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
      AND (v_period IS NULL OR v_period = 'ALL' OR er.period_id = v_period)
      AND (v_sesi IS NULL OR v_sesi = 'ALL' OR er.sesi_id = v_sesi)
      AND (v_ruang IS NULL OR v_ruang = 'ALL' OR public.are_rooms_in_same_physical_room(er.ruang_id, v_ruang));

    WITH base_rows AS MATERIALIZED (
        SELECT
            er.id AS result_id,
            er.attempt_id,
            er.id_siswa,
            er.nama,
            er.kelas,
            er.sesi_id,
            er.ruang_id,
            er.status AS result_status,
            ea.status AS attempt_status,
            ea.presentation_version,
            COALESCE(ea.started_at, er.waktu_mulai) AS eff_started_at,
            COALESCE(ea.submitted_at, er.waktu_selesai, ea.updated_at) AS eff_finished_at,
            GREATEST(
                0,
                COALESCE(
                    EXTRACT(EPOCH FROM (
                        COALESCE(ea.submitted_at, er.waktu_selesai, ea.updated_at)
                        - COALESCE(ea.started_at, er.waktu_mulai)
                    ))::int,
                    0
                )
            ) AS duration_seconds,
            GREATEST(60, COALESCE(es.durasi_menit, v_pkg.durasi_menit, 60) * 60)::int AS scheduled_duration_seconds,
            (COALESCE(er.jumlah_benar, 0) + COALESCE(er.jumlah_salah, 0))::int AS answered_count,
            COALESCE(er.tidak_dijawab, 0)::int AS unanswered_count,
            st.auth_user_id
        FROM public.exam_results er
        JOIN public.exam_attempts ea ON ea.id = er.attempt_id
        LEFT JOIN public.exam_sessions es ON es.sesi_id = er.sesi_id
        LEFT JOIN public.students st ON st.id_siswa = er.id_siswa
        WHERE er.paket_id = v_paket
          AND er.archived_at IS NULL
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
          AND (v_period IS NULL OR v_period = 'ALL' OR er.period_id = v_period)
          AND (v_sesi IS NULL OR v_sesi = 'ALL' OR er.sesi_id = v_sesi)
          AND (v_ruang IS NULL OR v_ruang = 'ALL' OR public.are_rooms_in_same_physical_room(er.ruang_id, v_ruang))
        ORDER BY er.kelas ASC, er.nama ASC, er.attempt_id ASC
        LIMIT v_limit
    ),
    enriched AS MATERIALIZED (
        SELECT
            br.*,
            CASE
                WHEN br.answered_count < 3 OR br.duration_seconds <= 0 THEN NULL
                ELSE round((br.duration_seconds::numeric / br.answered_count::numeric), 2)
            END AS seconds_per_answered_item,
            CASE
                WHEN br.answered_count < 3 OR br.duration_seconds <= 0 THEN 'INSUFFICIENT_DATA'
                WHEN (br.duration_seconds::numeric / br.answered_count::numeric) < 8 THEN 'VERY_FAST_REVIEW'
                WHEN (br.duration_seconds::numeric / br.answered_count::numeric) < 15 THEN 'FAST_REVIEW'
                ELSE 'NORMAL'
            END AS speed_indicator,
            COALESCE(ans_s.total_answer_changes, 0)::int AS total_answer_changes,
            COALESCE(ans_s.items_with_multiple_changes, 0)::int AS items_with_multiple_changes,
            COALESCE(ans_s.offline_flush_answer_count, 0)::int AS offline_flush_answer_count,
            COALESCE(ans_s.final_submit_answer_count, 0)::int AS final_submit_answer_count,
            COALESCE(ans_s.max_answers_in_2s_bucket, 0)::int AS max_answers_in_2s_bucket,
            dwell_s.dwell_observed_items,
            dwell_s.dwell_median_ms,
            dwell_s.dwell_min_ms,
            dwell_s.observed_idle_ms,
            dwell_s.dwell_missing_intervals,
            dwell_s.offline_gap_count,
            dwell_s.dwell_coverage,
            dwell_s.dwell_observed_at,
            COALESCE(inc_s.released_grace_count, 0)::int AS released_grace_count,
            COALESCE(inc_s.confirmed_incidents_count, 0)::int AS confirmed_incidents_count,
            COALESCE(inc_s.total_incidents_count, 0)::int AS total_incidents_count,
            inc_s.last_incident_at,
            COALESCE(ev_s.tab_hidden_events, 0)::int AS tab_hidden_events,
            COALESCE(ev_s.focus_blur_events, 0)::int AS focus_blur_events,
            COALESCE(ev_s.reconnect_count, 0)::int AS reconnect_count,
            COALESCE(ev_s.extra_focus_buckets, 0)::int AS extra_focus_buckets,
            ev_s.last_integrity_at,
            COALESCE(sas_s.sas_distinct_devices, 0)::int AS sas_distinct_devices,
            COALESCE(sas_s.sas_fenced_sessions, 0)::int AS sas_fenced_sessions,
            COALESCE(tr_s.supervised_transfers, 0)::int AS supervised_transfers,
            COALESCE(hlp_s.open_help_requests_count, 0)::int AS open_help_requests_count,
            hlp_s.last_help_at,
            COALESCE(rev_s.flag_reviews_count, 0)::int AS flag_reviews_count
        FROM base_rows br
        LEFT JOIN LATERAL (
            SELECT
                COALESCE(SUM(a.change_count), 0)::int AS total_answer_changes,
                COALESCE(COUNT(*) FILTER (WHERE a.change_count >= 2), 0)::int AS items_with_multiple_changes,
                COALESCE(COUNT(*) FILTER (WHERE a.source IN ('BEACON_FLUSH', 'VIOLATION_MERGE')), 0)::int AS offline_flush_answer_count,
                COALESCE(COUNT(*) FILTER (WHERE a.source = 'FINAL_SUBMIT'), 0)::int AS final_submit_answer_count,
                COALESCE((
                    SELECT MAX(b.cnt)::int
                    FROM (
                        SELECT count(*) AS cnt
                        FROM public.exam_answers a2
                        WHERE a2.attempt_id = br.attempt_id
                        GROUP BY floor(extract(epoch FROM a2.updated_at) / 2)::bigint
                    ) b
                ), 0)::int AS max_answers_in_2s_bucket
            FROM public.exam_answers a
            WHERE a.attempt_id = br.attempt_id
        ) ans_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT
                CASE WHEN (e.claimed_signals ->> 'observed_items') ~ '^[0-9]{1,6}$'
                     THEN (e.claimed_signals ->> 'observed_items')::int ELSE NULL END AS dwell_observed_items,
                CASE WHEN (e.claimed_signals ->> 'median_dwell_ms') ~ '^[0-9]{1,9}$'
                     THEN (e.claimed_signals ->> 'median_dwell_ms')::int ELSE NULL END AS dwell_median_ms,
                CASE WHEN (e.claimed_signals ->> 'min_dwell_ms') ~ '^[0-9]{1,9}$'
                     THEN (e.claimed_signals ->> 'min_dwell_ms')::int ELSE NULL END AS dwell_min_ms,
                CASE WHEN (e.claimed_signals ->> 'observed_idle_ms') ~ '^[0-9]{1,9}$'
                     THEN (e.claimed_signals ->> 'observed_idle_ms')::int ELSE NULL END AS observed_idle_ms,
                CASE WHEN (e.claimed_signals ->> 'missing_intervals') ~ '^[0-9]{1,6}$'
                     THEN (e.claimed_signals ->> 'missing_intervals')::int ELSE 0 END AS dwell_missing_intervals,
                CASE WHEN (e.claimed_signals ->> 'offline_gaps') ~ '^[0-9]{1,6}$'
                     THEN (e.claimed_signals ->> 'offline_gaps')::int ELSE 0 END AS offline_gap_count,
                CASE
                    WHEN COALESCE((e.claimed_signals ->> 'missing_intervals'), '0') ~ '^[1-9][0-9]*$'
                      OR COALESCE((e.claimed_signals ->> 'offline_gaps'), '0') ~ '^[1-9][0-9]*$'
                    THEN 'PARTIAL'
                    ELSE 'OBSERVED'
                END AS dwell_coverage,
                e.created_at AS dwell_observed_at
            FROM public.exam_integrity_events e
            WHERE e.attempt_id = br.attempt_id
              AND e.event_category = 'NON_CHEATING_SIGNAL'
              AND e.signal_code = 'DWELL_SUMMARY_BATCH'
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 1
        ) dwell_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT
                COUNT(*) FILTER (WHERE vi.status = 'RELEASED')::int AS released_grace_count,
                COUNT(*) FILTER (WHERE vi.status IN ('FINALIZED_LOCKED', 'FINALIZED_STOPPED'))::int AS confirmed_incidents_count,
                COUNT(*) FILTER (WHERE vi.status NOT IN ('CANCELLED_RESET', 'CANCELLED_TERMINAL'))::int AS total_incidents_count,
                MAX(vi.opened_at) AS last_incident_at
            FROM public.exam_violation_incidents vi
            WHERE vi.attempt_id = br.attempt_id
        ) inc_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT
                COUNT(*) FILTER (
                    WHERE ev.event_category IN ('VIOLATION_SIGNAL', 'NON_CHEATING_SIGNAL')
                      AND ev.signal_code IN ('TAB_SWITCH_HIDDEN', 'VISIBILITY_HIDDEN')
                )::int AS tab_hidden_events,
                COUNT(*) FILTER (
                    WHERE ev.event_category IN ('VIOLATION_SIGNAL', 'NON_CHEATING_SIGNAL')
                      AND ev.signal_code IN ('WINDOW_BLUR', 'FOCUS_LOST')
                )::int AS focus_blur_events,
                COUNT(*) FILTER (
                    WHERE ev.event_category = 'NON_CHEATING_SIGNAL'
                      AND ev.signal_code IN ('NETWORK_RECONNECT', 'NETWORK_CHANGE', 'OFFLINE_RECONNECT')
                )::int AS reconnect_count,
                (
                    SELECT COUNT(*)::int
                    FROM (
                        SELECT DISTINCT floor(extract(epoch FROM ev2.created_at) / 5)::bigint AS bkt
                        FROM public.exam_integrity_events ev2
                        WHERE ev2.attempt_id = br.attempt_id
                          AND ev2.event_category IN ('VIOLATION_SIGNAL', 'NON_CHEATING_SIGNAL')
                          AND ev2.signal_code IN ('TAB_SWITCH_HIDDEN', 'VISIBILITY_HIDDEN', 'WINDOW_BLUR', 'FOCUS_LOST')
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.exam_violation_incidents vi2
                              WHERE vi2.attempt_id = br.attempt_id
                                AND vi2.status NOT IN ('CANCELLED_RESET', 'CANCELLED_TERMINAL')
                                AND ev2.created_at BETWEEN (vi2.opened_at - interval '5 seconds')
                                    AND (COALESCE(vi2.resolved_at, vi2.nominal_expires_at, vi2.opened_at + interval '30 seconds') + interval '5 seconds')
                          )
                    ) sub_bkt
                ) AS extra_focus_buckets,
                MAX(ev.created_at) AS last_integrity_at
            FROM public.exam_integrity_events ev
            WHERE ev.attempt_id = br.attempt_id
        ) ev_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT
                COUNT(DISTINCT s.device_id)::int AS sas_distinct_devices,
                COUNT(*) FILTER (WHERE s.status = 'TRANSFERRED_FENCED')::int AS sas_fenced_sessions
            FROM auth.sessions s
            WHERE br.auth_user_id IS NOT NULL
              AND s.user_id = br.auth_user_id
              AND s.app_role = 'SISWA'
              AND s.created_at <= COALESCE(br.eff_finished_at, v_now) + interval '10 minutes'
              AND COALESCE(s.revoked_at, s.fenced_at, s.expires_at) >= COALESCE(br.eff_started_at, v_now) - interval '30 minutes'
        ) sas_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS supervised_transfers
            FROM auth.session_transfer_records tr
            WHERE tr.exam_attempt_id = br.attempt_id
        ) tr_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT
                COUNT(*) FILTER (WHERE h.status = 'OPEN')::int AS open_help_requests_count,
                MAX(h.created_at) FILTER (WHERE h.status = 'OPEN') AS last_help_at
            FROM public.exam_help_requests h
            WHERE h.attempt_id = br.attempt_id
        ) hlp_s ON TRUE
        LEFT JOIN LATERAL (
            SELECT COUNT(*)::int AS flag_reviews_count
            FROM public.exam_flag_reviews fr
            WHERE fr.attempt_id = br.attempt_id
        ) rev_s ON TRUE
    ),
    scored AS (
        SELECT
            en.*,
            COALESCE(en.dwell_coverage, 'UNAVAILABLE') AS eff_dwell_coverage,
            (en.total_incidents_count + en.extra_focus_buckets)::int AS unique_focus_interruption_episodes,
            CASE
                WHEN en.offline_flush_answer_count > 0
                  OR en.reconnect_count > 0
                  OR COALESCE(en.offline_gap_count, 0) > 0
                  OR (en.max_answers_in_2s_bucket >= 8 AND en.final_submit_answer_count >= 8)
                THEN 'OFFLINE_OR_BATCH_FLUSH_DETECTED'
                WHEN en.max_answers_in_2s_bucket >= 8 THEN 'BURST_SERVER_ARRIVAL_REVIEW'
                ELSE 'NORMAL'
            END AS arrival_context,
            CASE
                WHEN (en.tab_hidden_events + en.focus_blur_events + en.total_incidents_count + en.reconnect_count) = 0
                 AND en.dwell_coverage IS NULL
                THEN 'NO_TELEMETRY_OBSERVED_NOT_ZERO_GUARANTEE'
                ELSE 'OBSERVED'
            END AS telemetry_coverage,
            (CASE WHEN en.open_help_requests_count > 0 THEN 30 ELSE 0 END) AS pts_help,
            LEAST(35, en.confirmed_incidents_count * 12) AS pts_incidents,
            (CASE WHEN en.speed_indicator = 'VERY_FAST_REVIEW' THEN 15
                  WHEN en.speed_indicator = 'FAST_REVIEW' THEN 8 ELSE 0 END) AS pts_speed,
            LEAST(
                15,
                GREATEST(0, (en.total_incidents_count + en.extra_focus_buckets) - en.confirmed_incidents_count) * 2
                + (CASE WHEN en.items_with_multiple_changes >= 5 THEN 5 ELSE 0 END)
            ) AS pts_activity,
            (CASE WHEN GREATEST(0, en.sas_distinct_devices - 1) > 0 AND en.supervised_transfers = 0 THEN 15
                  WHEN GREATEST(0, en.sas_distinct_devices - 1) > 0 THEN 5
                  ELSE 0 END) AS pts_sas
        FROM enriched en
    ),
    final_rows AS (
        SELECT
            sc.*,
            LEAST(100, sc.pts_help + sc.pts_incidents + sc.pts_speed + sc.pts_activity + sc.pts_sas)::int AS review_priority_score,
            CASE
                WHEN sc.answered_count < 3
                 AND sc.telemetry_coverage = 'NO_TELEMETRY_OBSERVED_NOT_ZERO_GUARANTEE'
                 AND sc.confirmed_incidents_count = 0
                 AND sc.open_help_requests_count = 0
                THEN 'UNKNOWN_INSUFFICIENT_EVIDENCE'
                WHEN LEAST(100, sc.pts_help + sc.pts_incidents + sc.pts_speed + sc.pts_activity + sc.pts_sas) >= 55
                  OR sc.open_help_requests_count > 0
                THEN 'HIGH_REVIEW'
                WHEN LEAST(100, sc.pts_help + sc.pts_incidents + sc.pts_speed + sc.pts_activity + sc.pts_sas) >= 25
                THEN 'MEDIUM_REVIEW'
                ELSE 'LOW_PRIORITY'
            END AS review_priority_band
        FROM scored sc
    )
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'attempt_id', fr.attempt_id,
                'id_siswa', fr.id_siswa,
                'nama', fr.nama,
                'kelas', fr.kelas,
                'sesi_id', fr.sesi_id,
                'ruang_id', fr.ruang_id,
                'result_status', fr.result_status,
                'attempt_status', fr.attempt_status,
                'presentation_version', fr.presentation_version,
                'answered_count', fr.answered_count,
                'unanswered_count', fr.unanswered_count,
                'duration_seconds', fr.duration_seconds,
                'scheduled_duration_seconds', fr.scheduled_duration_seconds,
                'seconds_per_answered_item', fr.seconds_per_answered_item,
                'speed_indicator', fr.speed_indicator,
                'arrival_context', fr.arrival_context,
                'max_answers_in_2s_bucket', fr.max_answers_in_2s_bucket,
                'offline_flush_answer_count', fr.offline_flush_answer_count,
                'final_submit_answer_count', fr.final_submit_answer_count,
                'total_answer_changes', fr.total_answer_changes,
                'items_with_multiple_changes', fr.items_with_multiple_changes,
                'dwell_observed_items', fr.dwell_observed_items,
                'dwell_median_ms', fr.dwell_median_ms,
                'dwell_min_ms', fr.dwell_min_ms,
                'observed_idle_ms', fr.observed_idle_ms,
                'dwell_missing_intervals', COALESCE(fr.dwell_missing_intervals, 0),
                'offline_gap_count', COALESCE(fr.offline_gap_count, 0),
                'dwell_coverage', fr.eff_dwell_coverage,
                'tab_hidden_events', fr.tab_hidden_events,
                'focus_blur_events', fr.focus_blur_events,
                'released_grace_count', fr.released_grace_count,
                'confirmed_incidents_count', fr.confirmed_incidents_count,
                'unique_focus_interruption_episodes', fr.unique_focus_interruption_episodes,
                'reconnect_count', fr.reconnect_count,
                'sas_distinct_devices', fr.sas_distinct_devices,
                'sas_fenced_sessions', fr.sas_fenced_sessions,
                'supervised_transfers', fr.supervised_transfers,
                'open_help_requests_count', fr.open_help_requests_count,
                'flag_reviews_count', fr.flag_reviews_count,
                'telemetry_coverage', fr.telemetry_coverage,
                'review_priority_score', fr.review_priority_score,
                'review_priority_band', fr.review_priority_band,
                'priority_components', jsonb_build_array(
                    jsonb_build_object(
                        'code', 'OPEN_HELP_REQUEST',
                        'label', 'Permintaan bantuan peserta aktif',
                        'weight', 30,
                        'observed_value', fr.open_help_requests_count,
                        'points', fr.pts_help,
                        'source', 'exam_help_requests',
                        'observed_at', fr.last_help_at,
                        'coverage', 'SERVER_AUTHORITATIVE'
                    ),
                    jsonb_build_object(
                        'code', 'CONFIRMED_INCIDENTS',
                        'label', 'Insiden fokus melebihi masa tenggang',
                        'weight', 35,
                        'observed_value', fr.confirmed_incidents_count,
                        'points', fr.pts_incidents,
                        'source', 'exam_violation_incidents',
                        'observed_at', fr.last_incident_at,
                        'coverage', 'SERVER_AUTHORITATIVE'
                    ),
                    jsonb_build_object(
                        'code', 'FAST_PACE_CONTEXT',
                        'label', 'Konteks kecepatan pengerjaan vs durasi',
                        'weight', 15,
                        'observed_value', fr.speed_indicator,
                        'points', fr.pts_speed,
                        'source', 'exam_results+exam_attempts',
                        'observed_at', fr.eff_finished_at,
                        'coverage', CASE WHEN fr.speed_indicator = 'INSUFFICIENT_DATA' THEN 'INSUFFICIENT_SAMPLE' ELSE 'SERVER_TIMESTAMPS' END
                    ),
                    jsonb_build_object(
                        'code', 'ANSWER_REVISIONS_AND_SWITCHES',
                        'label', 'Episode jeda fokus dedup & revisi jawaban sah',
                        'weight', 15,
                        'observed_value', jsonb_build_object(
                            'episodes', fr.unique_focus_interruption_episodes,
                            'multi_change_items', fr.items_with_multiple_changes
                        ),
                        'points', fr.pts_activity,
                        'source', 'exam_integrity_events+exam_answers',
                        'observed_at', fr.last_integrity_at,
                        'coverage', fr.telemetry_coverage
                    ),
                    jsonb_build_object(
                        'code', 'SAS_DEVICE_SWITCH',
                        'label', 'Aktivitas perpindahan sesi perangkat SAS',
                        'weight', 15,
                        'observed_value', jsonb_build_object(
                            'distinct_devices', fr.sas_distinct_devices,
                            'supervised_transfers', fr.supervised_transfers
                        ),
                        'points', fr.pts_sas,
                        'source', 'auth.sessions+session_transfer_records',
                        'observed_at', fr.eff_finished_at,
                        'coverage', 'SERVER_AUTHORITATIVE'
                    )
                )
            )
            ORDER BY
                fr.open_help_requests_count DESC,
                fr.confirmed_incidents_count DESC,
                fr.review_priority_score DESC,
                fr.kelas ASC,
                fr.nama ASC,
                fr.attempt_id ASC
        ),
        '[]'::jsonb
    )
    INTO v_participants
    FROM final_rows fr;

    -- #109 & #110: Pairwise canonical answer similarity & rare-wrong distractor overlap
    -- Strictly suppressed when cohort sample_size < 5 (small-cell suppression) and bounded to 120 attempts.
    IF v_sample_size >= 5 THEN
        v_similarity_suppressed := FALSE;
        v_suppression_reason := NULL;
        v_evaluated_cohort_size := LEAST(v_sample_size, 120);
        v_cohort_truncated := (v_sample_size > 120);

        WITH sim_cohort AS MATERIALIZED (
            SELECT
                er.id AS result_id,
                er.attempt_id,
                er.id_siswa,
                er.nama,
                er.kelas,
                COALESCE(er.ruang_id, '-') AS ruang_id
            FROM public.exam_results er
            JOIN public.exam_attempts ea ON ea.id = er.attempt_id
            WHERE er.paket_id = v_paket
              AND er.archived_at IS NULL
              AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
              AND (v_period IS NULL OR v_period = 'ALL' OR er.period_id = v_period)
              AND (v_sesi IS NULL OR v_sesi = 'ALL' OR er.sesi_id = v_sesi)
              AND (v_ruang IS NULL OR v_ruang = 'ALL' OR public.are_rooms_in_same_physical_room(er.ruang_id, v_ruang))
            ORDER BY er.attempt_id ASC
            LIMIT 120
        ),
        canonical_items AS MATERIALIZED (
            SELECT
                sc.attempt_id,
                sc.nama,
                sc.kelas,
                sc.ruang_id,
                ev.id_soal,
                ev.normalized_answer,
                ev.item_status
            FROM sim_cohort sc
            JOIN public.exam_result_item_evidence ev
              ON ev.result_id = sc.result_id
            WHERE COALESCE(ev.normalized_answer, '') <> ''
            UNION ALL
            SELECT
                sc.attempt_id,
                sc.nama,
                sc.kelas,
                sc.ruang_id,
                q.id_soal,
                public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer) AS normalized_answer,
                sct.o_status AS item_status
            FROM sim_cohort sc
            JOIN public.exam_answers a ON a.attempt_id = sc.attempt_id
            JOIN public.questions q ON q.paket_id = v_paket AND q.id_soal = a.id_soal AND q.archived_at IS NULL
            CROSS JOIN LATERAL public._sl5_score_item(
                q.jenis_soal,
                q.kunci_jawaban,
                q.poin,
                public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
                FALSE
            ) AS sct
            WHERE NOT EXISTS (
                SELECT 1 FROM public.exam_result_item_evidence ev0 WHERE ev0.result_id = sc.result_id
            )
              AND public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer) <> ''
        ),
        empirical_freq AS MATERIALIZED (
            SELECT
                ci.id_soal,
                ci.normalized_answer,
                count(*)::int AS empirical_count,
                bool_or(ci.item_status = 'SALAH') AS is_wrong_distractor
            FROM canonical_items ci
            GROUP BY ci.id_soal, ci.normalized_answer
        ),
        pair_agg AS MATERIALIZED (
            SELECT
                a.attempt_id AS attempt_id_a,
                b.attempt_id AS attempt_id_b,
                MAX(a.nama) AS nama_a,
                MAX(b.nama) AS nama_b,
                MAX(a.kelas) AS kelas_a,
                MAX(b.kelas) AS kelas_b,
                BOOL_OR(a.ruang_id <> '-' AND a.ruang_id = b.ruang_id) AS same_room,
                count(*)::int AS shared_answered_items,
                count(*) FILTER (WHERE a.normalized_answer = b.normalized_answer)::int AS canonical_match_count,
                round(
                    (count(*) FILTER (WHERE a.normalized_answer = b.normalized_answer)::numeric
                    / GREATEST(1, count(*))::numeric),
                    3
                ) AS canonical_match_rate,
                count(*) FILTER (
                    WHERE a.normalized_answer = b.normalized_answer
                      AND ef.is_wrong_distractor
                      AND ef.empirical_count BETWEEN 2 AND GREATEST(2, floor(v_evaluated_cohort_size * 0.25)::int)
                )::int AS shared_rare_wrong_count
            FROM canonical_items a
            JOIN canonical_items b
              ON a.id_soal = b.id_soal
             AND a.attempt_id < b.attempt_id
            LEFT JOIN empirical_freq ef
              ON ef.id_soal = a.id_soal
             AND ef.normalized_answer = a.normalized_answer
            GROUP BY a.attempt_id, b.attempt_id
            HAVING count(*) >= 5
               AND (
                   (count(*) FILTER (WHERE a.normalized_answer = b.normalized_answer)::numeric / GREATEST(1, count(*))::numeric) >= 0.80
                   OR count(*) FILTER (
                       WHERE a.normalized_answer = b.normalized_answer
                         AND ef.is_wrong_distractor
                         AND ef.empirical_count BETWEEN 2 AND GREATEST(2, floor(v_evaluated_cohort_size * 0.25)::int)
                   ) >= 2
               )
        )
        SELECT
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'attempt_id_a', p.attempt_id_a,
                        'attempt_id_b', p.attempt_id_b,
                        'nama_a', p.nama_a,
                        'nama_b', p.nama_b,
                        'kelas_a', p.kelas_a,
                        'kelas_b', p.kelas_b,
                        'same_room', p.same_room,
                        'shared_answered_items', p.shared_answered_items,
                        'canonical_match_count', p.canonical_match_count,
                        'canonical_match_rate', p.canonical_match_rate,
                        'shared_rare_wrong_count', p.shared_rare_wrong_count,
                        'empirical_denominator', v_evaluated_cohort_size,
                        'review_note', 'Perbandingan jawaban kanonik lintas permutasi tampilan (perlu tinjauan manusia, bukan bukti kolusi).'
                    )
                    ORDER BY p.canonical_match_rate DESC, p.shared_answered_items DESC, p.attempt_id_a ASC
                )
                FROM (
                    SELECT * FROM pair_agg p0
                    WHERE p0.canonical_match_rate >= 0.80
                    ORDER BY p0.canonical_match_rate DESC, p0.shared_answered_items DESC, p0.attempt_id_a ASC
                    LIMIT 50
                ) p
            ), '[]'::jsonb),
            COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'attempt_id_a', p.attempt_id_a,
                        'attempt_id_b', p.attempt_id_b,
                        'nama_a', p.nama_a,
                        'nama_b', p.nama_b,
                        'kelas_a', p.kelas_a,
                        'kelas_b', p.kelas_b,
                        'same_room', p.same_room,
                        'shared_answered_items', p.shared_answered_items,
                        'canonical_match_count', p.canonical_match_count,
                        'canonical_match_rate', p.canonical_match_rate,
                        'shared_rare_wrong_count', p.shared_rare_wrong_count,
                        'empirical_denominator', v_evaluated_cohort_size,
                        'review_note', 'Kesamaan distraktor salah berfrekuensi rendah (<=25% kohort, minimal n=2); hanya indikator tinjauan.'
                    )
                    ORDER BY p.shared_rare_wrong_count DESC, p.canonical_match_rate DESC, p.attempt_id_a ASC
                )
                FROM (
                    SELECT * FROM pair_agg p1
                    WHERE p1.shared_rare_wrong_count >= 2
                    ORDER BY p1.shared_rare_wrong_count DESC, p1.canonical_match_rate DESC, p1.attempt_id_a ASC
                    LIMIT 50
                ) p
            ), '[]'::jsonb)
        INTO v_canonical_pairs, v_rare_wrong_pairs;
    END IF;

    RETURN jsonb_build_object(
        'paket_id', v_paket,
        'nama_paket', v_pkg.nama_paket,
        'mapel', v_pkg.mapel,
        'sample_size', v_sample_size,
        'in_progress_count', v_in_progress_count,
        'small_cell_threshold', 5,
        'similarity_suppressed', v_similarity_suppressed,
        'suppression_reason', v_suppression_reason,
        'evaluated_cohort_size', v_evaluated_cohort_size,
        'cohort_truncated', v_cohort_truncated,
        'participants', v_participants,
        'canonical_similarity_pairs', v_canonical_pairs,
        'rare_wrong_overlap_pairs', v_rare_wrong_pairs,
        'automated_penalty_applied', FALSE,
        'human_review_required', TRUE,
        'excluded_deferred_features', jsonb_build_array(
            '111_SEAT_PROXIMITY_INFERENCE',
            '112_SYNCHRONIZED_ARRIVAL_CLASSIFIER',
            '113_ESSAY_SIMILARITY',
            '114_LONGITUDINAL_DEVIATION_MODEL',
            '118_AUTOMATION_CLASSIFIER',
            '122_COLLUSION_GRAPH',
            '160_AUTO_CLICKER_CLASSIFIER'
        ),
        'limitations', jsonb_build_array(
            'Indikator pasca-ujian hanya membantu prioritas tinjauan manusia dan tidak pernah mengubah nilai atau menjatuhkan sanksi otomatis.',
            'Tidak adanya sinyal tab/fokus atau dwell tidak menjamin nol aktivitas karena keterbatasan peramban/PWA dan mode offline.',
            'Perbandingan kesamaan jawaban kanonik dan distraktor jarang disembunyikan bila ukuran kohort < 5 dan tidak mengklaim kedekatan kursi fisik.'
        ),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_get_post_exam_review_analytics(TEXT, TEXT, TEXT, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_get_post_exam_review_analytics(TEXT, TEXT, TEXT, TEXT, INT) TO authenticated;

-- ============================================================================
-- 3. Role-Scoped Attempt Forensic Report RPC (#123)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_staff_get_attempt_forensic_report(
    p_attempt_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_role        TEXT := public.current_app_role();
    v_ea          public.exam_attempts%ROWTYPE;
    v_er          public.exam_results%ROWTYPE;
    v_st          public.students%ROWTYPE;
    v_pkg         public.question_packages%ROWTYPE;
    v_scope       RECORD;
    v_ans_summary JSONB;
    v_incidents   JSONB := '[]'::jsonb;
    v_events      JSONB := '[]'::jsonb;
    v_reviews     JSONB := '[]'::jsonb;
    v_transfers   JSONB := '[]'::jsonb;
    v_accom       JSONB := '[]'::jsonb;
    v_activities  JSONB := '[]'::jsonb;
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_dur_sec     INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id LIMIT 1;
    IF NOT FOUND THEN
        IF v_role = 'ADMIN' THEN
            RAISE EXCEPTION 'Attempt % tidak ditemukan.', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: attempt di luar cakupan wewenang Anda.' USING ERRCODE = '42501';
    END IF;

    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: attempt berada di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    ELSIF v_role = 'GURU' THEN
        SELECT * INTO v_scope FROM public._l41_can_view_subject_analytics(v_ea.paket_id, NULL);
        IF NOT COALESCE(v_scope.allowed, FALSE) THEN
            RAISE EXCEPTION 'Akses ditolak: attempt berada di luar mata pelajaran Anda.' USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT * INTO v_er FROM public.exam_results WHERE attempt_id = p_attempt_id LIMIT 1;
    SELECT * INTO v_st FROM public.students WHERE id_siswa = v_ea.id_siswa LIMIT 1;
    SELECT * INTO v_pkg FROM public.question_packages WHERE paket_id = v_ea.paket_id LIMIT 1;

    v_dur_sec := GREATEST(
        0,
        COALESCE(
            EXTRACT(EPOCH FROM (
                COALESCE(v_ea.submitted_at, v_er.waktu_selesai, v_ea.updated_at)
                - COALESCE(v_ea.started_at, v_er.waktu_mulai)
            ))::int,
            0
        )
    );

    SELECT jsonb_build_object(
        'answered_items', COUNT(*)::int,
        'total_answer_changes', COALESCE(SUM(a.change_count), 0)::int,
        'items_with_multiple_changes', COALESCE(COUNT(*) FILTER (WHERE a.change_count >= 2), 0)::int,
        'offline_flush_items', COALESCE(COUNT(*) FILTER (WHERE a.source IN ('BEACON_FLUSH', 'VIOLATION_MERGE')), 0)::int,
        'doubt_marked_items', COALESCE(COUNT(*) FILTER (WHERE a.is_doubt), 0)::int
    )
    INTO v_ans_summary
    FROM public.exam_answers a
    WHERE a.attempt_id = p_attempt_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', vi.id,
        'reason', vi.reason,
        'source', vi.source,
        'status', vi.status,
        'grace_seconds', vi.grace_seconds,
        'strike_number', vi.strike_number,
        'opened_at', vi.opened_at,
        'resolved_at', vi.resolved_at
    ) ORDER BY vi.opened_at DESC, vi.id DESC), '[]'::jsonb)
    INTO v_incidents
    FROM (
        SELECT * FROM public.exam_violation_incidents vi0
        WHERE vi0.attempt_id = p_attempt_id
        ORDER BY vi0.opened_at DESC, vi0.id DESC
        LIMIT 100
    ) vi;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', ev.id,
        'event_category', ev.event_category,
        'signal_code', ev.signal_code,
        'client_type', ev.client_type,
        'server_verdict', ev.server_verdict,
        'trust_level', ev.trust_level,
        'penalty_applied', ev.penalty_applied,
        'claimed_signals', ev.claimed_signals,
        'created_at', ev.created_at
    ) ORDER BY ev.created_at DESC, ev.id DESC), '[]'::jsonb)
    INTO v_events
    FROM (
        SELECT * FROM public.exam_integrity_events ev0
        WHERE ev0.attempt_id = p_attempt_id
        ORDER BY ev0.created_at DESC, ev0.id DESC
        LIMIT 100
    ) ev;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', fr.id,
        'decision_type', fr.decision_type,
        'reason_code', fr.reason_code,
        'reason_note', fr.reason_note,
        'actor_role', fr.actor_role,
        'expires_at', fr.expires_at,
        'created_at', fr.created_at
    ) ORDER BY fr.created_at DESC, fr.id DESC), '[]'::jsonb)
    INTO v_reviews
    FROM public.exam_flag_reviews fr
    WHERE fr.attempt_id = p_attempt_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', tr.id,
        'authorized_by_role', tr.authorized_by_role,
        'reason', tr.reason,
        'status', tr.status,
        'created_at', tr.created_at,
        'completed_at', tr.completed_at
    ) ORDER BY tr.created_at DESC, tr.id DESC), '[]'::jsonb)
    INTO v_transfers
    FROM auth.session_transfer_records tr
    WHERE tr.exam_attempt_id = p_attempt_id;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', acc.id,
        'extra_grace_seconds', acc.extra_grace_seconds,
        'fullscreen_exempt', acc.fullscreen_exempt,
        'reason', acc.reason,
        'approved_role', acc.approved_role,
        'active', acc.active,
        'expires_at', acc.expires_at,
        'created_at', acc.created_at
    ) ORDER BY acc.created_at DESC, acc.id DESC), '[]'::jsonb)
    INTO v_accom
    FROM public.student_exam_accommodations acc
    WHERE acc.id_siswa = v_ea.id_siswa
      AND (acc.attempt_id IS NULL OR acc.attempt_id = p_attempt_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', al.id,
        'aktivitas', al.aktivitas,
        'keterangan', al.keterangan,
        'created_at', al.created_at
    ) ORDER BY al.created_at DESC, al.id DESC), '[]'::jsonb)
    INTO v_activities
    FROM (
        SELECT * FROM public.activity_logs al0
        WHERE al0.attempt_id = p_attempt_id
        ORDER BY al0.created_at DESC, al0.id DESC
        LIMIT 100
    ) al;

    RETURN jsonb_build_object(
        'report_version', 'SL10-RC8-FORENSIC-V1',
        'viewer_role', v_role,
        'attempt', jsonb_build_object(
            'attempt_id', v_ea.id,
            'id_siswa', v_ea.id_siswa,
            'nama', COALESCE(v_er.nama, v_st.nama, v_ea.id_siswa),
            'kelas', COALESCE(v_er.kelas, v_st.kelas, '-'),
            'mode', v_ea.mode,
            'sesi_id', v_ea.sesi_id,
            'ruang_id', COALESCE(v_er.ruang_id, v_ea.ruang_id),
            'paket_id', v_ea.paket_id,
            'mapel', COALESCE(v_er.mapel, v_pkg.mapel, '-'),
            'status', v_ea.status,
            'result_status', v_er.status,
            'started_at', COALESCE(v_ea.started_at, v_er.waktu_mulai),
            'submitted_at', COALESCE(v_ea.submitted_at, v_er.waktu_selesai),
            'duration_seconds', v_dur_sec,
            'reset_count', v_ea.reset_count,
            'presentation_version', v_ea.presentation_version,
            'participant_watermark_code', CASE WHEN v_role IN ('ADMIN', 'PENGAWAS') THEN v_ea.participant_watermark_code ELSE NULL END,
            'receipt_verification_code', v_er.receipt_verification_code
        ),
        'answer_transition_summary', COALESCE(v_ans_summary, '{}'::jsonb),
        'incidents', v_incidents,
        'integrity_events', v_events,
        'flag_reviews', v_reviews,
        'supervised_transfers', v_transfers,
        'accommodations', v_accom,
        'recent_activity_logs', v_activities,
        'uncertainty_notes', jsonb_build_array(
            'Sinyal klien (visibilitas, blur, resize, dwell) berlabel UNVERIFIED_CLIENT_CLAIM dan dapat tidak lengkap akibat tidur perangkat, mode offline, atau batas peramban/OS.',
            'Status perpindahan SAS dan insiden resmi berasal dari log sisi server, namun penafsiran dugaan kecurangan tetap memerlukan tinjauan manusia dan Berita Acara Ruang.',
            'Laporan ini tidak mengekspor kunci jawaban, hash token, question_seed, atau data pengawasan invasif.'
        ),
        'excluded_restricted_fields', jsonb_build_array(
            'kunci_jawaban',
            'active_token_hash',
            'active_qr_hash',
            'question_seed',
            'password_hash',
            'transfer_ticket_hash',
            'raw_ip_history'
        ),
        'automated_penalty_applied', FALSE,
        'human_review_required', TRUE,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_get_attempt_forensic_report(UUID)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_get_attempt_forensic_report(UUID) TO authenticated;
