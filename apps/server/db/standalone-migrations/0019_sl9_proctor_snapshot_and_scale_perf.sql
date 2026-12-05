-- Migration SL9 (step 39 / 0019, forward-only append-only): INDEX-ONLY PROCTOR SNAPSHOT COVERING INDEXES,
-- OR-JOIN ELIMINATION, SINGLE-ROUNDTRIP AUTH/PERIOD RESOLUTION, AND JIT DISABLE FOR HOT EXAM/PROCTOR RPCS.
-- Preserves steps 1..38 byte-for-byte in APPROVED_MIGRATION_MANIFEST and PRODUCTION_MIGRATION_MANIFEST.
-- Safe for PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE, no TRUNCATE).
-- Executed as mas_migrator. Zero official data modified or deleted. Exact RBAC and frontend contract preserved.

-- ============================================================================
-- 1. Partial Covering Indexes for Zero-Seq-Scan Snapshot & Metrics Paths
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_m39_exam_participants_sesi_ruang_active_cov
    ON public.exam_participants (sesi_id, ruang_id)
    INCLUDE (peserta_id, id_siswa, paket_id, mapel, period_id)
    WHERE status = 'AKTIF' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m39_exam_attempts_official_sesi_ruang_cov
    ON public.exam_attempts (sesi_id, ruang_id, id_siswa)
    INCLUDE (id, status, started_at, submitted_at, updated_at, reset_count, period_id)
    WHERE mode = 'OFFICIAL';

CREATE INDEX IF NOT EXISTS idx_m39_proctor_assign_pengawas_sesi_cov
    ON public.proctor_session_assignments (id_pengawas, sesi_id, ruang_id)
    INCLUDE (status)
    WHERE status = 'AKTIF' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m39_rooms_phys_period_active_cov
    ON public.rooms (physical_room_id, COALESCE(period_id, ''), ruang_id)
    WHERE archived_at IS NULL AND physical_room_id IS NOT NULL;

-- ============================================================================
-- 2. OR-Join-Free, Inline-Auth, JIT-Disabled Proctor Room Snapshot RPC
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
    v_sesi_id           TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id          TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_uid               UUID := auth.uid();
    v_is_admin          BOOLEAN := FALSE;
    v_proctor_id        TEXT := NULL;
    v_period_id         TEXT := NULL;
    v_proctor_all_rooms TEXT[];
    v_target_rooms      TEXT[];
    v_participants      JSONB := '[]'::jsonb;
    v_attempts          JSONB := '[]'::jsonb;
    v_students          JSONB := '[]'::jsonb;
    v_rooms             JSONB := '[]'::jsonb;
    v_packages          JSONB := '[]'::jsonb;
    v_violation_states  JSONB := '[]'::jsonb;
    v_violation_logs    JSONB := '[]'::jsonb;
    v_results           JSONB := '[]'::jsonb;
    v_room_metrics      JSONB := NULL;
BEGIN
    PERFORM public.assert_official_jwt_env();

    SELECT
        EXISTS (
            SELECT 1
            FROM public.user_roles ur
            WHERE ur.user_id = v_uid
              AND ur.active = TRUE
              AND ur.must_change_password = FALSE
              AND ur.role = 'ADMIN'
        ),
        (
            SELECT p.id_pengawas
            FROM public.proctors p
            JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
            WHERE p.auth_user_id = v_uid
              AND p.status = 'AKTIF'
              AND p.credential_state <> 'LOCKED'
              AND p.is_proctor = TRUE
              AND ur.active = TRUE
              AND ur.must_change_password = FALSE
              AND ur.role = 'PENGAWAS'
            LIMIT 1
        ),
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
            FROM public.violation_logs vl
            WHERE vl.sesi_id = v_sesi_id
              AND vl.ruang_id = ANY(v_target_rooms)
              AND (v_period_id IS NULL OR vl.period_id IS NULL OR vl.period_id = v_period_id)
        ), '[]'::jsonb),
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
        CASE
            WHEN NOT v_is_admin
                 AND v_proctor_all_rooms <@ v_target_rooms
                 AND v_target_rooms <@ v_proctor_all_rooms THEN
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
                                  AND (COALESCE(vs.is_blocked, FALSE) OR vs.pending_grace_until IS NOT NULL)
                                  AND NOT COALESCE(vs.is_stopped, FALSE)
                            )::int AS help,
                            count(*) FILTER (
                                WHERE ea.status = 'IN_PROGRESS'
                                  AND NOT COALESCE(vs.is_blocked, FALSE)
                                  AND vs.pending_grace_until IS NULL
                                  AND NOT COALESCE(vs.is_stopped, FALSE)
                            )::int AS in_progress,
                            count(*) FILTER (
                                WHERE ea.status IN ('SUBMITTED', 'TIMED_OUT')
                            )::int AS done,
                            count(*) FILTER (
                                WHERE ea.status = 'STOPPED' OR COALESCE(vs.is_stopped, FALSE)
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
                ), '[]'::jsonb)
            ELSE NULL
        END
      INTO
        v_participants,
        v_attempts,
        v_students,
        v_rooms,
        v_packages,
        v_violation_states,
        v_violation_logs,
        v_results,
        v_room_metrics;

    IF v_room_metrics IS NULL THEN
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'ruang_id', m.ruang_id,
            'total', m.total,
            'help', m.help,
            'in_progress', m.in_progress,
            'done', m.done,
            'not_started', m.not_started,
            'stopped', m.stopped
        )), '[]'::jsonb)
          INTO v_room_metrics
        FROM (
            SELECT
                ep.ruang_id,
                count(*)::int AS total,
                count(*) FILTER (
                    WHERE ea.status = 'IN_PROGRESS'
                      AND (COALESCE(vs.is_blocked, FALSE) OR vs.pending_grace_until IS NOT NULL)
                      AND NOT COALESCE(vs.is_stopped, FALSE)
                )::int AS help,
                count(*) FILTER (
                    WHERE ea.status = 'IN_PROGRESS'
                      AND NOT COALESCE(vs.is_blocked, FALSE)
                      AND vs.pending_grace_until IS NULL
                      AND NOT COALESCE(vs.is_stopped, FALSE)
                )::int AS in_progress,
                count(*) FILTER (
                    WHERE ea.status IN ('SUBMITTED', 'TIMED_OUT')
                )::int AS done,
                count(*) FILTER (
                    WHERE ea.status = 'STOPPED' OR COALESCE(vs.is_stopped, FALSE)
                )::int AS stopped,
                count(*) FILTER (
                    WHERE ea.id IS NULL OR ea.status = 'NOT_STARTED'
                )::int AS not_started
            FROM public.exam_participants ep
            LEFT JOIN public.exam_attempts ea
              ON ea.mode = 'OFFICIAL'
             AND ea.sesi_id = ep.sesi_id
             AND ea.ruang_id = ep.ruang_id
             AND ea.id_siswa = ep.id_siswa
             AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id)
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE ep.sesi_id = v_sesi_id
              AND ep.status = 'AKTIF'
              AND ep.archived_at IS NULL
              AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
              AND (v_is_admin OR ep.ruang_id = ANY(v_proctor_all_rooms))
            GROUP BY ep.ruang_id
        ) m;
    END IF;

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'target_room_ids', to_jsonb(v_target_rooms),
        'participants', v_participants,
        'attempts', v_attempts,
        'students', v_students,
        'rooms', v_rooms,
        'packages', v_packages,
        'violation_states', v_violation_states,
        'violation_logs', v_violation_logs,
        'results', v_results,
        'room_metrics', v_room_metrics
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 3. Disable JIT Compilation on Hot Student Autosave RPC
-- ============================================================================
ALTER FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) SET jit = off;
