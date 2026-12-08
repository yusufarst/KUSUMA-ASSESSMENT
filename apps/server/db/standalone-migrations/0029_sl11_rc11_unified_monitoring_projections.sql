-- SL11-RC11 Migration (Step 49, forward-only append-only)
-- Unified Monitoring Projections:
--   1. Optimized `rpc_get_proctor_room_snapshot(TEXT, TEXT)` preserving exact 2-arg signature
--      (eliminates duplicate full-session room_metrics scan, bounds hot-path violation_logs to 200
--       with explicit truncation metadata, adds snapshot_revision & last_outbox_id watermark).
--   2. Authorized ADMIN-only `rpc_get_admin_monitoring_snapshot(...)` replacing the 11-query
--      frontend waterfall with a single paginated, room-summary-capable, terminal-state-safe RPC.
--   3. Authorized paginated `rpc_get_attempt_violation_history(UUID, INT, INT)` so complete
--      incident history remains accessible without unbounded hot-path payload growth.
--   4. Lightweight `rpc_verify_monitoring_scope(TEXT, TEXT)` for pre-cache server authorization
--      checks (zero cached-data authorization bypass, instant revocation enforcement).
-- Strict ASCII & LF-only transactional migration (no top-level BEGIN/COMMIT/ROLLBACK).
-- Preserves all 48 prior migration steps byte-for-byte. Executed as mas_migrator.

-- ============================================================================
-- 1. Optimized Room-Scoped Proctor Snapshot (Exact 2-Arg Signature Preserved)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_proctor_room_snapshot(
    p_sesi_id TEXT,
    p_ruang_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_sesi_id                TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id               TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_uid                    UUID := auth.uid();
    v_app_role               TEXT := NULL;
    v_is_admin               BOOLEAN := FALSE;
    v_proctor_id             TEXT := NULL;
    v_period_id              TEXT := NULL;
    v_proctor_all_rooms      TEXT[];
    v_target_rooms           TEXT[];
    v_participants           JSONB := '[]'::jsonb;
    v_attempts               JSONB := '[]'::jsonb;
    v_students               JSONB := '[]'::jsonb;
    v_rooms                  JSONB := '[]'::jsonb;
    v_packages               JSONB := '[]'::jsonb;
    v_violation_states       JSONB := '[]'::jsonb;
    v_violation_logs         JSONB := '[]'::jsonb;
    v_violation_logs_total   INT := 0;
    v_results                JSONB := '[]'::jsonb;
    v_room_metrics           JSONB := '[]'::jsonb;
    v_last_outbox_id         BIGINT := 0;
    v_snapshot_revision      TEXT := '';
    v_logs_limit             CONSTANT INT := 200;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_app_role := public.current_app_role();

    SELECT
        (v_app_role = 'ADMIN'),
        CASE
            WHEN v_app_role = 'PENGAWAS' THEN (
                SELECT p.id_pengawas
                FROM public.proctors p
                JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
                WHERE p.auth_user_id = v_uid
                  AND p.status = 'AKTIF'
                  AND p.credential_state <> 'LOCKED'
                  AND p.is_proctor = TRUE
                  AND ur.active = TRUE
                  AND ur.must_change_password = FALSE
                  AND ur.role IN ('PENGAWAS', 'GURU')
                LIMIT 1
            )
            ELSE NULL
        END,
        (
            SELECT ep.period_id
            FROM public.exam_periods ep
            WHERE ep.is_current = TRUE
              AND ep.status = 'AKTIF'
            ORDER BY ep.updated_at DESC
            LIMIT 1
        )
      INTO v_is_admin, v_proctor_id, v_period_id;

    IF NOT v_is_admin THEN
        IF v_proctor_id IS NULL THEN
            RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk sesi dan ruang ini.'
                USING ERRCODE = '42501';
        END IF;

        WITH assigned_rooms AS MATERIALIZED (
            SELECT
                r1.ruang_id,
                r1.physical_room_id,
                r1.period_id
            FROM public.proctor_session_assignments psa
            JOIN public.exam_sessions es
              ON es.sesi_id = psa.sesi_id
             AND es.archived_at IS NULL
            JOIN public.rooms r1
              ON r1.ruang_id = psa.ruang_id
             AND r1.archived_at IS NULL
            WHERE psa.id_pengawas = v_proctor_id
              AND psa.sesi_id = v_sesi_id
              AND psa.status = 'AKTIF'
              AND psa.archived_at IS NULL
        ),
        expanded_proctor_rooms AS (
            SELECT ar.ruang_id
            FROM assigned_rooms ar
            UNION
            SELECT r2.ruang_id
            FROM assigned_rooms ar
            JOIN public.rooms r2
              ON r2.physical_room_id = ar.physical_room_id
             AND COALESCE(r2.period_id, '') = COALESCE(ar.period_id, '')
             AND r2.archived_at IS NULL
             AND r2.physical_room_id IS NOT NULL
            WHERE ar.physical_room_id IS NOT NULL
        )
        SELECT COALESCE(array_agg(epr.ruang_id), '{}'::text[])
          INTO v_proctor_all_rooms
        FROM expanded_proctor_rooms epr;

        IF v_proctor_all_rooms IS NULL OR NOT (v_ruang_id = ANY(v_proctor_all_rooms)) THEN
            RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk sesi dan ruang ini.'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    WITH selected_room AS MATERIALIZED (
        SELECT r1.ruang_id, r1.physical_room_id, r1.period_id
        FROM public.rooms r1
        WHERE r1.ruang_id = v_ruang_id
          AND r1.archived_at IS NULL
    ),
    target_room_union AS (
        SELECT sr.ruang_id
        FROM selected_room sr
        UNION
        SELECT r2.ruang_id
        FROM selected_room sr
        JOIN public.rooms r2
          ON r2.physical_room_id = sr.physical_room_id
         AND COALESCE(r2.period_id, '') = COALESCE(sr.period_id, '')
         AND r2.archived_at IS NULL
         AND r2.physical_room_id IS NOT NULL
        WHERE sr.physical_room_id IS NOT NULL
    )
    SELECT COALESCE(array_agg(tru.ruang_id ORDER BY tru.ruang_id), ARRAY[v_ruang_id]::text[])
      INTO v_target_rooms
    FROM target_room_union tru;

    IF v_target_rooms IS NULL OR array_length(v_target_rooms, 1) IS NULL THEN
        v_target_rooms := ARRAY[v_ruang_id]::text[];
    END IF;

    -- Fetch latest outbox watermark for target room channels (fast indexed scan)
    SELECT COALESCE(MAX(e.id), 0)
      INTO v_last_outbox_id
    FROM public.realtime_event_outbox e
    WHERE e.sesi_id = v_sesi_id
      AND (e.ruang_id IS NULL OR e.ruang_id = ANY(v_target_rooms));

    -- Single-pass room-scoped aggregation (never scans unrelated session rooms)
    WITH ep_room AS MATERIALIZED (
        SELECT
            ep.peserta_id,
            ep.sesi_id,
            ep.id_siswa,
            ep.paket_id,
            ep.mapel,
            ep.ruang_id
        FROM public.exam_participants ep
        WHERE ep.sesi_id = v_sesi_id
          AND ep.ruang_id = ANY(v_target_rooms)
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
    ),
    att_room AS MATERIALIZED (
        SELECT
            ea.id,
            ea.sesi_id,
            ea.id_siswa,
            ea.ruang_id,
            ea.status,
            ea.started_at,
            ea.submitted_at,
            ea.updated_at,
            ea.reset_count
        FROM public.exam_attempts ea
        WHERE ea.mode = 'OFFICIAL'
          AND ea.sesi_id = v_sesi_id
          AND ea.ruang_id = ANY(v_target_rooms)
          AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id)
    ),
    vs_room AS MATERIALIZED (
        SELECT
            vs.attempt_id,
            vs.last_heartbeat_at,
            vs.violation_count,
            vs.violation_tokens_used,
            vs.reentry_tokens_used,
            vs.pending_grace_until,
            vs.pending_reason,
            vs.is_blocked,
            vs.is_stopped
        FROM public.violation_states vs
        WHERE vs.attempt_id IN (SELECT id FROM att_room)
    ),
    vl_recent AS MATERIALIZED (
        SELECT
            vl.id_pelanggaran,
            vl.attempt_id,
            vl.id_siswa,
            vl.jenis,
            vl.tingkat,
            vl.keterangan,
            vl.tindakan,
            vl.created_at
        FROM public.violation_logs vl
        WHERE vl.sesi_id = v_sesi_id
          AND vl.ruang_id = ANY(v_target_rooms)
          AND (v_period_id IS NULL OR vl.period_id IS NULL OR vl.period_id = v_period_id)
        ORDER BY vl.created_at DESC
        LIMIT v_logs_limit
    )
    SELECT
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'peserta_id', ep.peserta_id,
                'sesi_id', ep.sesi_id,
                'id_siswa', ep.id_siswa,
                'paket_id', ep.paket_id,
                'mapel', ep.mapel,
                'ruang_id', ep.ruang_id
            ))
            FROM ep_room ep
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                'id', ea.id,
                'sesi_id', ea.sesi_id,
                'id_siswa', ea.id_siswa,
                'ruang_id', ea.ruang_id,
                'status', ea.status,
                'started_at', ea.started_at,
                'submitted_at', ea.submitted_at,
                'updated_at', ea.updated_at,
                'reset_count', NULLIF(ea.reset_count, 0)
            )))
            FROM att_room ea
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'id_siswa', st.id_siswa,
                'nis', st.nis,
                'nama', st.nama,
                'kelas', st.kelas
            ))
            FROM public.students st
            JOIN (SELECT DISTINCT id_siswa FROM ep_room) ids ON ids.id_siswa = st.id_siswa
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'ruang_id', rm.ruang_id,
                'nama_ruang', rm.nama_ruang,
                'kapasitas', rm.kapasitas,
                'status', rm.status,
                'physical_room_id', rm.physical_room_id,
                'nama_ruang_fisik', rm.nama_ruang_fisik,
                'group_slot', rm.group_slot
            ))
            FROM public.rooms rm
            WHERE rm.ruang_id = ANY(v_target_rooms)
              AND rm.archived_at IS NULL
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'paket_id', qp.paket_id,
                'nama_paket', qp.nama_paket,
                'mapel', qp.mapel,
                'durasi_menit', qp.durasi_menit,
                'status', qp.status
            ))
            FROM public.question_packages qp
            JOIN (SELECT DISTINCT paket_id FROM ep_room) pkgs ON pkgs.paket_id = qp.paket_id
            WHERE qp.archived_at IS NULL
              AND (v_period_id IS NULL OR qp.period_id IS NULL OR qp.period_id = v_period_id)
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                'attempt_id', vs.attempt_id,
                'last_heartbeat_at', vs.last_heartbeat_at,
                'violation_count', NULLIF(vs.violation_count, 0),
                'violation_tokens_used', NULLIF(vs.violation_tokens_used, 0),
                'reentry_tokens_used', NULLIF(vs.reentry_tokens_used, 0),
                'pending_grace_until', vs.pending_grace_until,
                'pending_reason', vs.pending_reason,
                'is_blocked', CASE WHEN vs.is_blocked THEN TRUE ELSE NULL END,
                'is_stopped', CASE WHEN vs.is_stopped THEN TRUE ELSE NULL END
            )))
            FROM vs_room vs
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                'id_pelanggaran', vl.id_pelanggaran,
                'attempt_id', vl.attempt_id,
                'id_siswa', vl.id_siswa,
                'jenis', vl.jenis,
                'tingkat', vl.tingkat,
                'keterangan', NULLIF(vl.keterangan, ''),
                'tindakan', NULLIF(vl.tindakan, ''),
                'created_at', vl.created_at
            )) ORDER BY vl.created_at DESC)
            FROM vl_recent vl
        ), '[]'::jsonb),
        COALESCE((
            SELECT count(*)::int
            FROM public.violation_logs vl
            WHERE vl.sesi_id = v_sesi_id
              AND vl.ruang_id = ANY(v_target_rooms)
              AND (v_period_id IS NULL OR vl.period_id IS NULL OR vl.period_id = v_period_id)
        ), 0),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'attempt_id', er.attempt_id,
                'jumlah_benar', er.jumlah_benar,
                'jumlah_salah', er.jumlah_salah,
                'tidak_dijawab', er.tidak_dijawab,
                'status', er.status
            ))
            FROM public.exam_results er
            WHERE er.mode = 'OFFICIAL'
              AND er.sesi_id = v_sesi_id
              AND er.ruang_id = ANY(v_target_rooms)
              AND er.archived_at IS NULL
              AND (v_period_id IS NULL OR er.period_id IS NULL OR er.period_id = v_period_id)
        ), '[]'::jsonb),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'ruang_id', m.ruang_id,
                'total', m.total,
                'help', m.help,
                'in_progress', m.in_progress,
                'done', m.done,
                'not_started', m.not_started,
                'stopped', m.stopped
            ))
            FROM (
                SELECT
                    ep.ruang_id,
                    count(*)::int AS total,
                    count(*) FILTER (
                        WHERE ea.status = 'IN_PROGRESS'
                          AND NOT COALESCE(vs.is_stopped, FALSE)
                          AND (
                              COALESCE(vs.is_blocked, FALSE)
                              OR vs.pending_grace_until IS NOT NULL
                              OR vs.pending_reason = 'NEED_REENTRY_CODE'
                          )
                    )::int AS help,
                    count(*) FILTER (
                        WHERE ea.status = 'IN_PROGRESS'
                          AND NOT COALESCE(vs.is_stopped, FALSE)
                          AND NOT COALESCE(vs.is_blocked, FALSE)
                          AND vs.pending_grace_until IS NULL
                          AND COALESCE(vs.pending_reason, '') <> 'NEED_REENTRY_CODE'
                    )::int AS in_progress,
                    count(*) FILTER (
                        WHERE ea.status IN ('SUBMITTED', 'TIMED_OUT')
                    )::int AS done,
                    count(*) FILTER (
                        WHERE ea.status = 'STOPPED'
                           OR (ea.status NOT IN ('SUBMITTED', 'TIMED_OUT') AND COALESCE(vs.is_stopped, FALSE))
                    )::int AS stopped,
                    count(*) FILTER (
                        WHERE ea.id IS NULL OR ea.status = 'NOT_STARTED'
                    )::int AS not_started
                FROM ep_room ep
                LEFT JOIN att_room ea
                  ON ea.ruang_id = ep.ruang_id
                 AND ea.id_siswa = ep.id_siswa
                LEFT JOIN vs_room vs ON vs.attempt_id = ea.id
                GROUP BY ep.ruang_id
            ) m
        ), '[]'::jsonb),
        substr(
            encode(
                pg_catalog.sha256(
                    convert_to(
                        v_sesi_id || '|' || array_to_string(v_target_rooms, ',') || '|'
                        || v_last_outbox_id::text || '|'
                        || COALESCE((SELECT MAX(updated_at)::text FROM att_room), '') || '|'
                        || COALESCE((SELECT MAX(last_heartbeat_at)::text FROM vs_room), '') || '|'
                        || COALESCE((SELECT count(*)::text FROM ep_room), '0'),
                        'UTF8'
                    )
                ),
                'hex'
            ),
            1,
            24
        )
      INTO
        v_participants,
        v_attempts,
        v_students,
        v_rooms,
        v_packages,
        v_violation_states,
        v_violation_logs,
        v_violation_logs_total,
        v_results,
        v_room_metrics,
        v_snapshot_revision;

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'snapshot_revision', v_snapshot_revision,
        'last_outbox_id', v_last_outbox_id,
        'target_room_ids', to_jsonb(v_target_rooms),
        'participants', v_participants,
        'attempts', v_attempts,
        'students', v_students,
        'rooms', v_rooms,
        'packages', v_packages,
        'violation_states', v_violation_states,
        'violation_logs', v_violation_logs,
        'violation_logs_total', v_violation_logs_total,
        'violation_logs_limit', v_logs_limit,
        'violation_logs_truncated', (v_violation_logs_total > v_logs_limit),
        'results', v_results,
        'room_metrics', v_room_metrics
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 2. Authorized ADMIN Centralized Monitoring Snapshot (Replaces 11-Query Fan-Out)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_admin_monitoring_snapshot(
    p_sesi_id TEXT DEFAULT NULL,
    p_physical_room_id TEXT DEFAULT NULL,
    p_ruang_id TEXT DEFAULT NULL,
    p_status_filter TEXT DEFAULT 'ALL',
    p_search TEXT DEFAULT NULL,
    p_limit INT DEFAULT 100,
    p_offset INT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_app_role          TEXT := NULL;
    v_period_id         TEXT := NULL;
    v_sesi_filter       TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_phys_filter       TEXT := NULLIF(btrim(COALESCE(p_physical_room_id, '')), '');
    v_ruang_filter      TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_status_filter     TEXT := upper(COALESCE(NULLIF(btrim(COALESCE(p_status_filter, '')), ''), 'ALL'));
    v_search            TEXT := lower(NULLIF(btrim(COALESCE(p_search, '')), ''));
    v_limit             INT := LEAST(250, GREATEST(1, COALESCE(p_limit, 100)));
    v_offset            INT := GREATEST(0, COALESCE(p_offset, 0));
    v_sessions          JSONB := '[]'::jsonb;
    v_rooms             JSONB := '[]'::jsonb;
    v_room_summaries    JSONB := '[]'::jsonb;
    v_summary           JSONB := '{}'::jsonb;
    v_participants      JSONB := '[]'::jsonb;
    v_total_matching    INT := 0;
    v_last_outbox_id    BIGINT := 0;
    v_snapshot_revision TEXT := '';
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_app_role := public.current_app_role();
    IF v_app_role IS DISTINCT FROM 'ADMIN' THEN
        RAISE EXCEPTION 'Akses ditolak: Pemantauan terpusat lintas ruang hanya untuk Admin.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sesi_filter IS NOT NULL AND upper(v_sesi_filter) = 'ALL' THEN
        v_sesi_filter := NULL;
    END IF;
    IF v_phys_filter IS NOT NULL AND upper(v_phys_filter) = 'ALL' THEN
        v_phys_filter := NULL;
    END IF;
    IF v_ruang_filter IS NOT NULL AND upper(v_ruang_filter) = 'ALL' THEN
        v_ruang_filter := NULL;
    END IF;

    SELECT ep.period_id
      INTO v_period_id
    FROM public.exam_periods ep
    WHERE ep.is_current = TRUE
      AND ep.status = 'AKTIF'
    ORDER BY ep.updated_at DESC
    LIMIT 1;

    SELECT COALESCE(MAX(e.id), 0)
      INTO v_last_outbox_id
    FROM public.realtime_event_outbox e
    WHERE v_sesi_filter IS NULL OR e.sesi_id = v_sesi_filter;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'sesi_id', es.sesi_id,
        'nama_sesi', es.nama_sesi,
        'tanggal', es.tanggal,
        'jam_mulai', to_char(es.jam_mulai, 'HH24:MI:SS'),
        'jam_selesai', to_char(es.jam_selesai, 'HH24:MI:SS'),
        'durasi_menit', es.durasi_menit,
        'status', es.status,
        'period_id', es.period_id
    ) ORDER BY es.tanggal ASC, es.jam_mulai ASC, es.sesi_id ASC), '[]'::jsonb)
      INTO v_sessions
    FROM public.exam_sessions es
    WHERE es.archived_at IS NULL
      AND (v_period_id IS NULL OR es.period_id IS NULL OR es.period_id = v_period_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'ruang_id', r.ruang_id,
        'nama_ruang', r.nama_ruang,
        'kapasitas', r.kapasitas,
        'status', r.status,
        'physical_room_id', r.physical_room_id,
        'nama_ruang_fisik', r.nama_ruang_fisik,
        'group_slot', r.group_slot,
        'period_id', r.period_id
    ) ORDER BY r.ruang_id ASC), '[]'::jsonb)
      INTO v_rooms
    FROM public.rooms r
    WHERE r.archived_at IS NULL
      AND (v_period_id IS NULL OR r.period_id IS NULL OR r.period_id = v_period_id);

    WITH base_rows AS MATERIALIZED (
        SELECT
            ep.peserta_id,
            ep.sesi_id,
            COALESCE(es.nama_sesi, ep.sesi_id) AS nama_sesi,
            ep.ruang_id,
            COALESCE(rm.nama_ruang, ep.ruang_id) AS nama_ruang,
            rm.physical_room_id,
            rm.nama_ruang_fisik,
            rm.group_slot,
            ep.id_siswa,
            COALESCE(st.nis, '-') AS nis,
            COALESCE(st.nama, ep.id_siswa) AS nama,
            COALESCE(st.kelas, '-') AS kelas,
            ep.paket_id,
            COALESCE(qp.nama_paket, ep.paket_id) AS nama_paket,
            ep.mapel,
            ea.id AS attempt_id,
            ea.status AS attempt_status,
            ea.started_at,
            ea.submitted_at,
            ea.updated_at AS attempt_updated_at,
            COALESCE(vs.violation_count, 0) AS violation_count,
            COALESCE(vs.violation_tokens_used, 0) AS violation_tokens_used,
            COALESCE(vs.reentry_tokens_used, 0) AS reentry_tokens_used,
            vs.pending_reason,
            vs.pending_grace_until,
            COALESCE(vs.is_blocked, FALSE) AS is_blocked,
            COALESCE(vs.is_stopped, FALSE) AS is_stopped,
            vs.last_heartbeat_at,
            er.jumlah_benar,
            er.jumlah_salah,
            er.tidak_dijawab,
            er.nilai,
            -- Authoritative terminal-state-safe derived status
            CASE
                WHEN ea.status IN ('SUBMITTED', 'TIMED_OUT') THEN 'SUBMITTED'
                WHEN ea.status = 'STOPPED' OR COALESCE(vs.is_stopped, FALSE) THEN 'STOPPED'
                WHEN ea.id IS NULL OR ea.status = 'NOT_STARTED' THEN 'NOT_STARTED'
                WHEN COALESCE(vs.is_blocked, FALSE) THEN 'BLOCKED_VIOLATION'
                WHEN vs.pending_reason = 'NEED_REENTRY_CODE' THEN 'NEED_REENTRY_CODE'
                WHEN vs.pending_grace_until IS NOT NULL THEN 'GRACE_25S'
                ELSE 'IN_PROGRESS'
            END AS derived_status
        FROM public.exam_participants ep
        LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        LEFT JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        LEFT JOIN public.students st ON st.id_siswa = ep.id_siswa
        LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
        LEFT JOIN public.exam_attempts ea
          ON ea.mode = 'OFFICIAL'
         AND ea.sesi_id = ep.sesi_id
         AND ea.ruang_id = ep.ruang_id
         AND ea.id_siswa = ep.id_siswa
         AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id)
        LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
        LEFT JOIN public.exam_results er
          ON er.attempt_id = ea.id
         AND er.mode = 'OFFICIAL'
         AND er.archived_at IS NULL
        WHERE ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
          AND (v_sesi_filter IS NULL OR ep.sesi_id = v_sesi_filter)
          AND (v_ruang_filter IS NULL OR ep.ruang_id = v_ruang_filter)
          AND (v_phys_filter IS NULL OR rm.physical_room_id = v_phys_filter)
    ),
    filtered_rows AS MATERIALIZED (
        SELECT br.*
        FROM base_rows br
        WHERE (
            v_status_filter = 'ALL'
            OR (v_status_filter = 'HELP' AND br.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))
            OR (v_status_filter = 'DONE' AND br.derived_status IN ('SUBMITTED', 'STOPPED'))
            OR (v_status_filter = 'LOCKED' AND br.derived_status = 'BLOCKED_VIOLATION')
            OR (v_status_filter = 'WARNING' AND br.derived_status = 'GRACE_25S')
            OR (v_status_filter = br.derived_status)
        )
          AND (
            v_search IS NULL
            OR lower(br.nama) LIKE '%' || v_search || '%'
            OR lower(br.nis) LIKE '%' || v_search || '%'
            OR lower(br.kelas) LIKE '%' || v_search || '%'
            OR lower(br.mapel) LIKE '%' || v_search || '%'
            OR lower(br.ruang_id) LIKE '%' || v_search || '%'
            OR lower(br.nama_ruang) LIKE '%' || v_search || '%'
            OR lower(COALESCE(br.nama_ruang_fisik, '')) LIKE '%' || v_search || '%'
        )
    ),
    paged_rows AS MATERIALIZED (
        SELECT
            fr.*,
            CASE fr.derived_status
                WHEN 'BLOCKED_VIOLATION' THEN 0
                WHEN 'NEED_REENTRY_CODE' THEN 1
                WHEN 'GRACE_25S' THEN 2
                WHEN 'IN_PROGRESS' THEN 3
                WHEN 'NOT_STARTED' THEN 4
                WHEN 'SUBMITTED' THEN 5
                WHEN 'STOPPED' THEN 6
                ELSE 7
            END AS sort_prio
        FROM filtered_rows fr
        ORDER BY sort_prio ASC, fr.ruang_id ASC, fr.kelas ASC, fr.nama ASC, fr.nis ASC, fr.peserta_id ASC
        LIMIT v_limit
        OFFSET v_offset
    )
    SELECT
        jsonb_build_object(
            'total', count(*)::int,
            'notStarted', count(*) FILTER (WHERE br.derived_status = 'NOT_STARTED')::int,
            'inProgress', count(*) FILTER (WHERE br.derived_status = 'IN_PROGRESS')::int,
            'needHelp', count(*) FILTER (WHERE br.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))::int,
            'completed', count(*) FILTER (WHERE br.derived_status = 'SUBMITTED')::int,
            'stopped', count(*) FILTER (WHERE br.derived_status = 'STOPPED')::int,
            'totalViolations', COALESCE(SUM(br.violation_count), 0)::int
        ),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'ruang_id', rs.ruang_id,
                'physical_room_id', rs.physical_room_id,
                'nama_ruang', rs.nama_ruang,
                'nama_ruang_fisik', rs.nama_ruang_fisik,
                'total', rs.total,
                'not_started', rs.not_started,
                'in_progress', rs.in_progress,
                'help', rs.help,
                'done', rs.done,
                'stopped', rs.stopped
            ) ORDER BY rs.ruang_id ASC)
            FROM (
                SELECT
                    br2.ruang_id,
                    MIN(br2.physical_room_id) AS physical_room_id,
                    MIN(br2.nama_ruang) AS nama_ruang,
                    MIN(br2.nama_ruang_fisik) AS nama_ruang_fisik,
                    count(*)::int AS total,
                    count(*) FILTER (WHERE br2.derived_status = 'NOT_STARTED')::int AS not_started,
                    count(*) FILTER (WHERE br2.derived_status = 'IN_PROGRESS')::int AS in_progress,
                    count(*) FILTER (WHERE br2.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))::int AS help,
                    count(*) FILTER (WHERE br2.derived_status = 'SUBMITTED')::int AS done,
                    count(*) FILTER (WHERE br2.derived_status = 'STOPPED')::int AS stopped
                FROM base_rows br2
                GROUP BY br2.ruang_id
            ) rs
        ), '[]'::jsonb),
        (SELECT count(*)::int FROM filtered_rows),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'rowKey', pr.sesi_id || '::' || pr.id_siswa || '::' || pr.paket_id,
                'peserta_id', pr.peserta_id,
                'sesi_id', pr.sesi_id,
                'nama_sesi', pr.nama_sesi,
                'ruang_id', pr.ruang_id,
                'nama_ruang', pr.nama_ruang,
                'physical_room_id', pr.physical_room_id,
                'nama_ruang_fisik', pr.nama_ruang_fisik,
                'group_slot', pr.group_slot,
                'id_siswa', pr.id_siswa,
                'nis', pr.nis,
                'nama', pr.nama,
                'kelas', pr.kelas,
                'paket_id', pr.paket_id,
                'nama_paket', pr.nama_paket,
                'mapel', pr.mapel,
                'attempt_id', pr.attempt_id,
                'status', pr.derived_status,
                'attempt_status', pr.attempt_status,
                'started_at', pr.started_at,
                'submitted_at', pr.submitted_at,
                'last_heartbeat_at', pr.last_heartbeat_at,
                'violation_count', pr.violation_count,
                'violation_tokens_used', pr.violation_tokens_used,
                'reentry_tokens_used', pr.reentry_tokens_used,
                'pending_reason', pr.pending_reason,
                'pending_grace_until', pr.pending_grace_until,
                'is_blocked', pr.is_blocked,
                'is_stopped', pr.is_stopped,
                'jumlah_benar', pr.jumlah_benar,
                'jumlah_salah', pr.jumlah_salah,
                'tidak_dijawab', pr.tidak_dijawab,
                'nilai', pr.nilai,
                'latest_violation_summary', CASE
                    WHEN lv.id_pelanggaran IS NOT NULL THEN
                        lv.jenis || ' (' || lv.tingkat || ')' || COALESCE(' - ' || NULLIF(lv.keterangan, ''), '')
                    ELSE NULL
                END,
                'latest_violation_at', lv.created_at
            ) ORDER BY pr.sort_prio ASC, pr.ruang_id ASC, pr.kelas ASC, pr.nama ASC, pr.nis ASC, pr.peserta_id ASC)
            FROM paged_rows pr
            LEFT JOIN LATERAL (
                SELECT vl.id_pelanggaran, vl.jenis, vl.tingkat, vl.keterangan, vl.created_at
                FROM public.violation_logs vl
                WHERE pr.attempt_id IS NOT NULL
                  AND vl.attempt_id = pr.attempt_id
                ORDER BY vl.created_at DESC
                LIMIT 1
            ) lv ON TRUE
        ), '[]'::jsonb),
        substr(
            encode(
                pg_catalog.sha256(
                    convert_to(
                        COALESCE(v_sesi_filter, 'ALL') || '|' || COALESCE(v_phys_filter, 'ALL') || '|'
                        || COALESCE(v_ruang_filter, 'ALL') || '|' || v_status_filter || '|'
                        || COALESCE(v_search, '') || '|' || v_limit::text || '|' || v_offset::text || '|'
                        || v_last_outbox_id::text || '|'
                        || COALESCE(MAX(br.attempt_updated_at)::text, '') || '|'
                        || COALESCE(MAX(br.last_heartbeat_at)::text, '') || '|'
                        || count(*)::text,
                        'UTF8'
                    )
                ),
                'hex'
            ),
            1,
            24
        )
      INTO
        v_summary,
        v_room_summaries,
        v_total_matching,
        v_participants,
        v_snapshot_revision
    FROM base_rows br;

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'snapshot_revision', v_snapshot_revision,
        'last_outbox_id', v_last_outbox_id,
        'effective_sesi_id', COALESCE(v_sesi_filter, 'ALL'),
        'sessions', v_sessions,
        'rooms', v_rooms,
        'room_summaries', v_room_summaries,
        'summary', v_summary,
        'total_matching', v_total_matching,
        'limit', v_limit,
        'offset', v_offset,
        'participants', v_participants
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_admin_monitoring_snapshot(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_admin_monitoring_snapshot(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    TO authenticated;

-- ============================================================================
-- 3. Authorized Paginated Attempt Violation History (Preserves Complete History)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_attempt_violation_history(
    p_attempt_id UUID,
    p_limit INT DEFAULT 50,
    p_offset INT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_app_role          TEXT := NULL;
    v_proctor_id        TEXT := NULL;
    v_sesi_id           TEXT := NULL;
    v_ruang_id          TEXT := NULL;
    v_allowed           BOOLEAN := FALSE;
    v_limit             INT := LEAST(200, GREATEST(1, COALESCE(p_limit, 50)));
    v_offset            INT := GREATEST(0, COALESCE(p_offset, 0));
    v_total             INT := 0;
    v_logs              JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_app_role := public.current_app_role();
    IF v_app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: Riwayat pelanggaran hanya untuk Admin atau Pengawas berwenang.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ea.sesi_id, ea.ruang_id
      INTO v_sesi_id, v_ruang_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF v_sesi_id IS NULL THEN
        RETURN jsonb_build_object(
            'attempt_id', p_attempt_id,
            'total', 0,
            'limit', v_limit,
            'offset', v_offset,
            'has_more', FALSE,
            'logs', '[]'::jsonb
        );
    END IF;

    IF v_app_role = 'ADMIN' THEN
        v_allowed := TRUE;
    ELSE
        SELECT p.id_pengawas
          INTO v_proctor_id
        FROM public.proctors p
        JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
        WHERE p.auth_user_id = v_uid
          AND p.status = 'AKTIF'
          AND p.credential_state <> 'LOCKED'
          AND p.is_proctor = TRUE
          AND ur.active = TRUE
          AND ur.must_change_password = FALSE
          AND ur.role IN ('PENGAWAS', 'GURU')
        LIMIT 1;

        IF v_proctor_id IS NOT NULL THEN
            WITH assigned AS (
                SELECT r1.ruang_id, r1.physical_room_id, r1.period_id
                FROM public.proctor_session_assignments psa
                JOIN public.rooms r1 ON r1.ruang_id = psa.ruang_id AND r1.archived_at IS NULL
                WHERE psa.id_pengawas = v_proctor_id
                  AND psa.sesi_id = v_sesi_id
                  AND psa.status = 'AKTIF'
                  AND psa.archived_at IS NULL
            ),
            expanded AS (
                SELECT a.ruang_id FROM assigned a
                UNION
                SELECT r2.ruang_id
                FROM assigned a
                JOIN public.rooms r2
                  ON r2.physical_room_id = a.physical_room_id
                 AND COALESCE(r2.period_id, '') = COALESCE(a.period_id, '')
                 AND r2.archived_at IS NULL
                 AND r2.physical_room_id IS NOT NULL
                WHERE a.physical_room_id IS NOT NULL
            )
            SELECT EXISTS (SELECT 1 FROM expanded e WHERE e.ruang_id = v_ruang_id)
              INTO v_allowed;
        END IF;
    END IF;

    IF NOT v_allowed THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk ruang peserta ini.'
            USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int
      INTO v_total
    FROM public.violation_logs vl
    WHERE vl.attempt_id = p_attempt_id;

    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id_pelanggaran', sub.id_pelanggaran,
        'attempt_id', sub.attempt_id,
        'id_siswa', sub.id_siswa,
        'jenis', sub.jenis,
        'tingkat', sub.tingkat,
        'keterangan', NULLIF(sub.keterangan, ''),
        'tindakan', NULLIF(sub.tindakan, ''),
        'created_at', sub.created_at
    )) ORDER BY sub.created_at DESC), '[]'::jsonb)
      INTO v_logs
    FROM (
        SELECT
            vl.id_pelanggaran,
            vl.attempt_id,
            vl.id_siswa,
            vl.jenis,
            vl.tingkat,
            vl.keterangan,
            vl.tindakan,
            vl.created_at
        FROM public.violation_logs vl
        WHERE vl.attempt_id = p_attempt_id
        ORDER BY vl.created_at DESC
        LIMIT v_limit
        OFFSET v_offset
    ) sub;

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'total', v_total,
        'limit', v_limit,
        'offset', v_offset,
        'has_more', (v_offset + v_limit < v_total),
        'logs', v_logs
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_attempt_violation_history(UUID, INT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_violation_history(UUID, INT, INT)
    TO authenticated;

-- ============================================================================
-- 4. Lightweight Pre-Cache Monitoring Authorization Verifier
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_verify_monitoring_scope(
    p_sesi_id TEXT DEFAULT NULL,
    p_ruang_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_app_role          TEXT := NULL;
    v_period_id         TEXT := NULL;
    v_proctor_id        TEXT := NULL;
    v_sesi_id           TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_ruang_id          TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_target_rooms      TEXT[] := '{}'::text[];
    v_proctor_all_rooms TEXT[] := '{}'::text[];
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_app_role := public.current_app_role();
    IF v_app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: Peran tidak memiliki izin pemantauan.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.period_id
      INTO v_period_id
    FROM public.exam_periods ep
    WHERE ep.is_current = TRUE
      AND ep.status = 'AKTIF'
    ORDER BY ep.updated_at DESC
    LIMIT 1;

    IF v_app_role = 'ADMIN' THEN
        IF v_ruang_id IS NOT NULL THEN
            WITH selected_room AS MATERIALIZED (
                SELECT r1.ruang_id, r1.physical_room_id, r1.period_id
                FROM public.rooms r1
                WHERE r1.ruang_id = v_ruang_id AND r1.archived_at IS NULL
            ),
            target_union AS (
                SELECT sr.ruang_id FROM selected_room sr
                UNION
                SELECT r2.ruang_id
                FROM selected_room sr
                JOIN public.rooms r2
                  ON r2.physical_room_id = sr.physical_room_id
                 AND COALESCE(r2.period_id, '') = COALESCE(sr.period_id, '')
                 AND r2.archived_at IS NULL
                 AND r2.physical_room_id IS NOT NULL
                WHERE sr.physical_room_id IS NOT NULL
            )
            SELECT COALESCE(array_agg(tu.ruang_id ORDER BY tu.ruang_id), ARRAY[v_ruang_id]::text[])
              INTO v_target_rooms
            FROM target_union tu;
        END IF;

        RETURN jsonb_build_object(
            'authorized', TRUE,
            'role', 'ADMIN',
            'period_id', COALESCE(v_period_id, 'ALL'),
            'scope_key', 'ADMIN:' || COALESCE(v_period_id, 'ALL') || ':' || COALESCE(v_sesi_id, 'ALL') || ':' || COALESCE(array_to_string(v_target_rooms, ','), 'ALL'),
            'target_room_ids', to_jsonb(v_target_rooms)
        );
    END IF;

    -- PENGAWAS path: require valid sesi_id + ruang_id inside active assignment / physical room
    IF v_sesi_id IS NULL OR v_ruang_id IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: Pengawas wajib menyertakan sesi dan ruang penugasan.'
            USING ERRCODE = '42501';
    END IF;

    SELECT p.id_pengawas
      INTO v_proctor_id
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
    WHERE p.auth_user_id = v_uid
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
      AND p.is_proctor = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND ur.role IN ('PENGAWAS', 'GURU')
    LIMIT 1;

    IF v_proctor_id IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk sesi dan ruang ini.'
            USING ERRCODE = '42501';
    END IF;

    WITH assigned_rooms AS MATERIALIZED (
        SELECT r1.ruang_id, r1.physical_room_id, r1.period_id
        FROM public.proctor_session_assignments psa
        JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
        JOIN public.rooms r1 ON r1.ruang_id = psa.ruang_id AND r1.archived_at IS NULL
        WHERE psa.id_pengawas = v_proctor_id
          AND psa.sesi_id = v_sesi_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
    ),
    expanded AS (
        SELECT ar.ruang_id FROM assigned_rooms ar
        UNION
        SELECT r2.ruang_id
        FROM assigned_rooms ar
        JOIN public.rooms r2
          ON r2.physical_room_id = ar.physical_room_id
         AND COALESCE(r2.period_id, '') = COALESCE(ar.period_id, '')
         AND r2.archived_at IS NULL
         AND r2.physical_room_id IS NOT NULL
        WHERE ar.physical_room_id IS NOT NULL
    )
    SELECT COALESCE(array_agg(e.ruang_id ORDER BY e.ruang_id), '{}'::text[])
      INTO v_proctor_all_rooms
    FROM expanded e;

    IF v_proctor_all_rooms IS NULL OR NOT (v_ruang_id = ANY(v_proctor_all_rooms)) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk sesi dan ruang ini.'
            USING ERRCODE = '42501';
    END IF;

    WITH selected_room AS MATERIALIZED (
        SELECT r1.ruang_id, r1.physical_room_id, r1.period_id
        FROM public.rooms r1
        WHERE r1.ruang_id = v_ruang_id AND r1.archived_at IS NULL
    ),
    target_union AS (
        SELECT sr.ruang_id FROM selected_room sr
        UNION
        SELECT r2.ruang_id
        FROM selected_room sr
        JOIN public.rooms r2
          ON r2.physical_room_id = sr.physical_room_id
         AND COALESCE(r2.period_id, '') = COALESCE(sr.period_id, '')
         AND r2.archived_at IS NULL
         AND r2.physical_room_id IS NOT NULL
        WHERE sr.physical_room_id IS NOT NULL
    )
    SELECT COALESCE(array_agg(tu.ruang_id ORDER BY tu.ruang_id), ARRAY[v_ruang_id]::text[])
      INTO v_target_rooms
    FROM target_union tu;

    RETURN jsonb_build_object(
        'authorized', TRUE,
        'role', 'PENGAWAS',
        'period_id', COALESCE(v_period_id, 'ALL'),
        'scope_key', 'PENGAWAS:' || COALESCE(v_period_id, 'ALL') || ':' || v_sesi_id || ':' || array_to_string(v_target_rooms, ','),
        'target_room_ids', to_jsonb(v_target_rooms)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_verify_monitoring_scope(TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_verify_monitoring_scope(TEXT, TEXT)
    TO authenticated;
