-- SL9 L41P: Owner-Approved Feature Implementation, Security & Performance Hardening (Step 41)
-- Forward-only transactional migration (strict ASCII, LF-only, no top-level transaction controls).
-- Preserves steps 1..40 byte-for-byte.
-- Covers:
--   FD-SEC-02 : missing assert_official_jwt_env() on rpc_get_student_official_schedule & rpc_admin_update_physical_room
--   FD-PERF-03: single-evaluation current_app_role() inside rpc_get_proctor_room_snapshot
--   FD-PERF-02: batched realtime session validation auth.rpc_internal_batch_validate_sessions
--   FD-ADM-05 : filtered & paginated active session explorer auth.rpc_internal_list_active_sessions_filtered
--   FD-ADM-06 / FD-SIS-04: school_announcements table, RLS & RPCs
--   FD-GRU-02 / FD-GRU-03 / FD-GRU-04: school settings seeds & strict subject-scoped rpc_teacher_package_results / rpc_package_item_analysis
--   FD-GRU-07 : role-safe rpc_sl6_lcr_get_revision_detail (strips kunci_jawaban for PENGAWAS)
--   FD-PGW-02 / FD-PGW-03: physical-room exam_room_attendance, attendance_history, exam_room_minutes & exam_room_incidents (OCC)
--   FD-SIS-05 : practice-only allow_practice_review & pembahasan column + strict official-reuse-protected rpc_get_student_practice_review
--   FD-ADM-04 : bounded audit indexes & keyset-paginated rpc_admin_list_audit_logs

-- ============================================================================
-- 1. FD-SEC-02: Official JWT Environment Isolation Guards on 0020 RPCs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_student_official_schedule()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_id_siswa  TEXT;
    v_period_id TEXT;
    v_items     JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_id_siswa := public.current_student_id();
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat membaca jadwal ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    v_period_id := public.current_exam_period_id();

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'peserta_id', ep.peserta_id,
                'sesi_id', ep.sesi_id,
                'kode_sesi', COALESCE(NULLIF(btrim(es.kode_sesi), ''), ep.sesi_id),
                'nama_sesi', COALESCE(NULLIF(btrim(es.nama_sesi), ''), ep.sesi_id),
                'tanggal', es.tanggal,
                'jam_mulai', to_char(es.jam_mulai, 'HH24:MI'),
                'jam_selesai', to_char(es.jam_selesai, 'HH24:MI'),
                'durasi_menit', COALESCE(es.durasi_menit, qp.durasi_menit, 90),
                'session_status', es.status,
                'show_score_after_submit', COALESCE(es.show_score_after_submit, qp.show_score_after_submit, FALSE),
                'checkin_opens_at', ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - make_interval(mins => public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240)),
                'official_start_at', (es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta',
                'official_end_at', CASE
                    WHEN es.jam_selesai IS NOT NULL AND es.jam_selesai > es.jam_mulai
                    THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta'
                    ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 90))
                END,
                'paket_id', ep.paket_id,
                'nama_paket', COALESCE(qp.nama_paket, ep.paket_id),
                'mapel', COALESCE(NULLIF(btrim(ep.mapel), ''), qp.mapel, '-'),
                'ruang_id', ep.ruang_id,
                'ruang_nama', COALESCE(rm.nama_ruang, ep.ruang_id),
                'physical_room_id', rm.physical_room_id,
                'ruang_fisik_nama', COALESCE(pr.nama_ruang_fisik, rm.nama_ruang_fisik, rm.nama_ruang, ep.ruang_id)
            )
            ORDER BY
                es.tanggal ASC,
                es.jam_mulai ASC,
                COALESCE(NULLIF(regexp_replace(COALESCE(es.kode_sesi, ep.sesi_id), '[^0-9]', '', 'g'), ''), '999999')::int ASC,
                ep.sesi_id ASC,
                ep.peserta_id ASC
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM public.exam_participants ep
    JOIN public.exam_sessions es
      ON es.sesi_id = ep.sesi_id
     AND es.archived_at IS NULL
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    LEFT JOIN public.physical_rooms pr
      ON pr.physical_room_id = rm.physical_room_id
     AND pr.archived_at IS NULL
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND (v_period_id IS NULL OR es.period_id = v_period_id);

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'assignments', v_items
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_student_official_schedule() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_student_official_schedule() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_update_physical_room(
    p_physical_room_id TEXT,
    p_nama_ruang_fisik TEXT DEFAULT NULL,
    p_kapasitas_fisik INTEGER DEFAULT NULL,
    p_kapasitas_status TEXT DEFAULT 'ADMIN_VERIFIED',
    p_status TEXT DEFAULT 'AKTIF',
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_phys        public.physical_rooms%ROWTYPE;
    v_next_name   TEXT;
    v_next_cap    INTEGER;
    v_next_cap_st TEXT;
    v_next_status TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat memperbarui ruang fisik.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = p_physical_room_id
      AND pr.archived_at IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik % tidak ditemukan atau telah diarsipkan.', p_physical_room_id
            USING ERRCODE = 'P0002';
    END IF;

    v_next_name := COALESCE(NULLIF(btrim(COALESCE(p_nama_ruang_fisik, '')), ''), v_phys.nama_ruang_fisik);
    v_next_cap := COALESCE(p_kapasitas_fisik, v_phys.kapasitas_fisik);
    IF v_next_cap < 0 THEN
        RAISE EXCEPTION 'Kapasitas fisik ruang tidak boleh negatif.' USING ERRCODE = '22023';
    END IF;

    v_next_cap_st := upper(btrim(COALESCE(p_kapasitas_status, v_phys.kapasitas_status)));
    IF v_next_cap_st NOT IN ('PROVISIONAL_FROM_GROUPS', 'ADMIN_VERIFIED') THEN
        RAISE EXCEPTION 'Status verifikasi kapasitas fisik tidak valid.' USING ERRCODE = '22023';
    END IF;

    v_next_status := upper(btrim(COALESCE(p_status, v_phys.status)));
    IF v_next_status NOT IN ('AKTIF', 'NONAKTIF') THEN
        RAISE EXCEPTION 'Status ruang fisik harus AKTIF atau NONAKTIF.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.physical_rooms
    SET
        nama_ruang_fisik = v_next_name,
        kapasitas_fisik = v_next_cap,
        kapasitas_status = v_next_cap_st,
        status = v_next_status,
        notes = CASE WHEN p_notes IS NOT NULL THEN NULLIF(btrim(p_notes), '') ELSE notes END,
        updated_at = now()
    WHERE physical_room_id = p_physical_room_id
    RETURNING * INTO v_phys;

    UPDATE public.rooms
    SET
        nama_ruang_fisik = v_next_name,
        status = v_next_status,
        updated_at = now()
    WHERE physical_room_id = p_physical_room_id
      AND archived_at IS NULL;

    RETURN jsonb_build_object(
        'physical_room_id', v_phys.physical_room_id,
        'kode_ruang_fisik', v_phys.kode_ruang_fisik,
        'nama_ruang_fisik', v_phys.nama_ruang_fisik,
        'kapasitas_fisik', v_phys.kapasitas_fisik,
        'kapasitas_status', v_phys.kapasitas_status,
        'status', v_phys.status,
        'notes', v_phys.notes
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_update_physical_room(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_update_physical_room(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 2. FD-PERF-03: Single-Evaluation current_app_role() in Proctor Room Snapshot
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
    v_app_role          TEXT := NULL;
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

REVOKE ALL ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 3. FD-PERF-02: Batched Session Validation for Realtime SSE Streams
-- ============================================================================
CREATE OR REPLACE FUNCTION auth.rpc_internal_batch_validate_sessions(p_sessions JSONB)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET jit = off
AS $$
DECLARE
    v_now      TIMESTAMPTZ := now();
    v_invalid  UUID[] := '{}'::uuid[];
    v_checked  INT := 0;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: validasi batch sesi hanya untuk backend internal.'
            USING ERRCODE = '42501';
    END IF;

    IF p_sessions IS NULL OR jsonb_typeof(p_sessions) <> 'array' THEN
        RETURN jsonb_build_object('ok', TRUE, 'checked', 0, 'invalid_session_ids', '[]'::jsonb);
    END IF;

    WITH raw_items AS (
        SELECT
            NULLIF(btrim(elem ->> 'session_id'), '') AS sid_txt,
            (elem ->> 'session_version')::int AS exp_sv,
            (elem ->> 'auth_version')::bigint AS exp_av
        FROM jsonb_array_elements(p_sessions) WITH ORDINALITY AS t(elem, ord)
        WHERE t.ord <= 6500
          AND jsonb_typeof(t.elem) = 'object'
    ),
    typed_items AS (
        SELECT DISTINCT
            sid_txt::uuid AS session_id,
            exp_sv,
            exp_av
        FROM raw_items
        WHERE sid_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
    evaluated AS (
        SELECT
            ti.session_id,
            (
                s.id IS NOT NULL
                AND s.status = 'ACTIVE'
                AND s.fenced_at IS NULL
                AND s.expires_at > v_now
                AND (ti.exp_sv IS NULL OR s.session_version = ti.exp_sv)
                AND u.id IS NOT NULL
                AND u.disabled_at IS NULL
                AND (ti.exp_av IS NULL OR u.auth_version = ti.exp_av)
                AND ur.user_id IS NOT NULL
                AND ur.active = TRUE
                AND (
                    (ur.role = 'ADMIN' AND s.app_role = 'ADMIN')
                    OR (
                        ur.role = 'SISWA'
                        AND s.app_role = 'SISWA'
                        AND EXISTS (
                            SELECT 1 FROM public.students st
                            WHERE st.auth_user_id = u.id
                              AND st.status = 'AKTIF'
                              AND st.credential_state <> 'LOCKED'
                        )
                    )
                    OR (
                        ur.role IN ('GURU', 'PENGAWAS')
                        AND s.app_role IN ('GURU', 'PENGAWAS')
                        AND EXISTS (
                            SELECT 1 FROM public.proctors pr
                            WHERE pr.auth_user_id = u.id
                              AND pr.status = 'AKTIF'
                              AND pr.credential_state <> 'LOCKED'
                              AND (
                                  (s.app_role = 'GURU' AND (pr.is_teacher = TRUE OR ur.role = 'GURU'))
                                  OR (s.app_role = 'PENGAWAS' AND (pr.is_proctor = TRUE OR ur.role = 'PENGAWAS'))
                              )
                        )
                    )
                )
            ) AS is_valid
        FROM typed_items ti
        LEFT JOIN auth.sessions s ON s.id = ti.session_id
        LEFT JOIN auth.users u ON u.id = s.user_id
        LEFT JOIN public.user_roles ur ON ur.user_id = u.id
    )
    SELECT
        count(*)::int,
        COALESCE(array_agg(e.session_id) FILTER (WHERE NOT e.is_valid), '{}'::uuid[])
      INTO v_checked, v_invalid
    FROM evaluated e;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'checked', COALESCE(v_checked, 0),
        'invalid_session_ids', to_jsonb(COALESCE(v_invalid, '{}'::uuid[]))
    );
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_batch_validate_sessions(JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_batch_validate_sessions(JSONB) TO mas_app_runtime;

-- ============================================================================
-- 4. FD-ADM-05: Unified Filtered & Keyset-Paginated Active Sessions Query
-- ============================================================================
CREATE OR REPLACE FUNCTION auth.rpc_internal_list_active_sessions_filtered(p_payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET jit = off
AS $$
DECLARE
    v_now               TIMESTAMPTZ := now();
    v_caller_user_id    UUID;
    v_caller_session_id UUID;
    v_caller_sess       auth.sessions%ROWTYPE;
    v_caller_ur         public.user_roles%ROWTYPE;
    v_proc_row          public.proctors%ROWTYPE;
    v_role_filter       TEXT := upper(btrim(COALESCE(p_payload ->> 'role', 'ALL')));
    v_search            TEXT := lower(btrim(COALESCE(p_payload ->> 'search', '')));
    v_limit             INT := GREATEST(1, LEAST(200, COALESCE((p_payload ->> 'limit')::int, 50)));
    v_cursor_at_raw     TEXT := NULLIF(btrim(COALESCE(p_payload ->> 'cursor_at', '')), '');
    v_cursor_id_raw     TEXT := NULLIF(btrim(COALESCE(p_payload ->> 'cursor_id', '')), '');
    v_cursor_at         TIMESTAMPTZ := NULL;
    v_cursor_id         UUID := NULL;
    v_rows              JSONB := '[]'::jsonb;
    v_has_more          BOOLEAN := FALSE;
    v_total_matching    INT := 0;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: fungsi sesi aktif hanya untuk backend internal.'
            USING ERRCODE = '42501';
    END IF;

    v_caller_user_id := (p_payload ->> 'caller_user_id')::uuid;
    v_caller_session_id := (p_payload ->> 'caller_session_id')::uuid;

    IF v_role_filter NOT IN ('ALL', 'ADMIN', 'GURU', 'PENGAWAS', 'SISWA') THEN
        v_role_filter := 'ALL';
    END IF;

    IF v_cursor_at_raw IS NOT NULL THEN
        v_cursor_at := v_cursor_at_raw::timestamptz;
    END IF;
    IF v_cursor_id_raw IS NOT NULL AND v_cursor_id_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_cursor_id := v_cursor_id_raw::uuid;
    END IF;

    SELECT * INTO v_caller_sess
    FROM auth.sessions s
    WHERE s.id = v_caller_session_id
      AND s.user_id = v_caller_user_id
      AND s.status = 'ACTIVE'
      AND s.fenced_at IS NULL
      AND s.expires_at > v_now
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
    END IF;

    SELECT * INTO v_caller_ur
    FROM public.user_roles ur
    WHERE ur.user_id = v_caller_user_id AND ur.active = TRUE
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
    END IF;

    IF v_caller_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'PENGAWAS' THEN
        SELECT * INTO v_proc_row
        FROM public.proctors p
        WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.is_proctor = TRUE
        LIMIT 1;
    END IF;

    WITH visible_base AS (
        SELECT
            s.id AS session_id,
            s.user_id,
            s.app_role,
            s.client_type,
            s.device_id,
            s.device_label,
            CASE WHEN v_caller_ur.role = 'ADMIN' AND v_caller_sess.app_role = 'ADMIN' THEN s.ip_address ELSE NULL END AS ip_address,
            s.status,
            s.created_at,
            s.last_seen_at,
            s.expires_at,
            s.account_env,
            COALESCE(st.nama, pr.nama, NULLIF(btrim(au.profile ->> 'name'), ''), ur.linked_entity_id, 'Pengguna') AS display_name,
            COALESCE(st.id_siswa, pr.id_pengawas, ur.linked_entity_id, '') AS linked_entity_id,
            COALESCE(st.kelas, '') AS kelas,
            CASE WHEN s.app_role = 'SISWA' THEN 'SINGLE_ACTIVE_SESSION' ELSE 'MULTI_SESSION_STAFF' END AS policy_label
        FROM auth.sessions s
        JOIN auth.users au ON au.id = s.user_id
        LEFT JOIN public.user_roles ur ON ur.user_id = s.user_id
        LEFT JOIN public.students st ON st.auth_user_id = s.user_id
        LEFT JOIN public.proctors pr ON pr.auth_user_id = s.user_id
        WHERE s.status = 'ACTIVE'
          AND s.fenced_at IS NULL
          AND s.expires_at > v_now
          AND (
              (v_caller_ur.role = 'ADMIN' AND v_caller_sess.app_role = 'ADMIN')
              OR (
                  v_caller_ur.role IN ('GURU', 'PENGAWAS')
                  AND v_caller_sess.app_role = 'PENGAWAS'
                  AND (
                      s.user_id = v_caller_user_id
                      OR (
                          v_proc_row.id IS NOT NULL
                          AND s.app_role = 'SISWA'
                          AND EXISTS (
                              SELECT 1
                              FROM public.exam_participants ep
                              JOIN public.proctor_session_assignments psa
                                ON psa.sesi_id = ep.sesi_id
                               AND psa.status = 'AKTIF'
                               AND psa.archived_at IS NULL
                              WHERE ep.id_siswa = st.id_siswa
                                AND ep.status = 'AKTIF'
                                AND ep.archived_at IS NULL
                                AND psa.id_pengawas = v_proc_row.id_pengawas
                                AND auth.internal_supervised_rooms_match(psa.ruang_id, ep.ruang_id)
                          )
                      )
                  )
              )
              OR s.user_id = v_caller_user_id
          )
    ),
    filtered AS (
        SELECT vb.*
        FROM visible_base vb
        WHERE (v_role_filter = 'ALL' OR vb.app_role = v_role_filter)
          AND (
              v_search = ''
              OR position(v_search IN lower(vb.display_name)) > 0
              OR position(v_search IN lower(vb.linked_entity_id)) > 0
              OR position(v_search IN lower(vb.kelas)) > 0
              OR position(v_search IN lower(COALESCE(vb.device_label, ''))) > 0
              OR position(v_search IN lower(COALESCE(vb.device_id, ''))) > 0
              OR position(v_search IN lower(vb.session_id::text)) > 0
              OR position(v_search IN lower(COALESCE(vb.ip_address, ''))) > 0
          )
    ),
    paged_probe AS (
        SELECT f.*
        FROM filtered f
        WHERE (
            v_cursor_at IS NULL
            OR f.created_at < v_cursor_at
            OR (f.created_at = v_cursor_at AND v_cursor_id IS NOT NULL AND f.session_id < v_cursor_id)
        )
        ORDER BY f.created_at DESC, f.session_id DESC
        LIMIT v_limit + 1
    ),
    paged AS (
        SELECT * FROM paged_probe ORDER BY created_at DESC, session_id DESC LIMIT v_limit
    )
    SELECT
        (SELECT count(*)::int FROM filtered),
        ((SELECT count(*) FROM paged_probe) > v_limit),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'session_id', p.session_id,
                'user_id', p.user_id,
                'app_role', p.app_role,
                'client_type', p.client_type,
                'device_id', p.device_id,
                'device_label', p.device_label,
                'ip_address', p.ip_address,
                'status', p.status,
                'created_at', p.created_at,
                'last_seen_at', p.last_seen_at,
                'expires_at', p.expires_at,
                'account_env', p.account_env,
                'display_name', p.display_name,
                'linked_entity_id', NULLIF(p.linked_entity_id, ''),
                'kelas', NULLIF(p.kelas, ''),
                'policy_label', p.policy_label
            ) ORDER BY p.created_at DESC, p.session_id DESC)
            FROM paged p
        ), '[]'::jsonb)
      INTO v_total_matching, v_has_more, v_rows;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'sessions', v_rows,
        'total_matching', COALESCE(v_total_matching, 0),
        'has_more', COALESCE(v_has_more, FALSE),
        'next_cursor_at', CASE WHEN COALESCE(v_has_more, FALSE) AND jsonb_array_length(v_rows) > 0 THEN (v_rows -> (jsonb_array_length(v_rows) - 1) ->> 'created_at') ELSE NULL END,
        'next_cursor_id', CASE WHEN COALESCE(v_has_more, FALSE) AND jsonb_array_length(v_rows) > 0 THEN (v_rows -> (jsonb_array_length(v_rows) - 1) ->> 'session_id') ELSE NULL END,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_list_active_sessions_filtered(JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_list_active_sessions_filtered(JSONB) TO mas_app_runtime;

-- ============================================================================
-- 5. FD-ADM-06 & FD-SIS-04: School Announcements Module
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.school_announcements (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title        TEXT NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 160),
    body_text    TEXT NOT NULL CHECK (btrim(body_text) <> '' AND length(body_text) <= 2000),
    severity     TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'IMPORTANT', 'URGENT')),
    target_roles TEXT[] NOT NULL DEFAULT ARRAY['ADMIN','GURU','PENGAWAS','SISWA']::text[]
                 CHECK (cardinality(target_roles) >= 1 AND target_roles <@ ARRAY['ADMIN','GURU','PENGAWAS','SISWA']::text[]),
    period_id    TEXT REFERENCES public.exam_periods(period_id) ON UPDATE CASCADE ON DELETE SET NULL,
    status       TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'INACTIVE', 'ARCHIVED')),
    starts_at    TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    created_by   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    updated_by   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (starts_at IS NULL OR expires_at IS NULL OR expires_at >= starts_at)
);

CREATE INDEX IF NOT EXISTS idx_school_announcements_active_window
    ON public.school_announcements (status, starts_at, expires_at, updated_at DESC);

DROP TRIGGER IF EXISTS trg_school_announcements_updated_at ON public.school_announcements;
CREATE TRIGGER trg_school_announcements_updated_at
    BEFORE UPDATE ON public.school_announcements
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.school_announcements ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.school_announcements
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT ON TABLE public.school_announcements TO authenticated;

DROP POLICY IF EXISTS school_announcements_select_policy ON public.school_announcements;
CREATE POLICY school_announcements_select_policy ON public.school_announcements
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            status = 'PUBLISHED'
            AND (SELECT public.current_app_role()) = ANY(target_roles)
            AND (starts_at IS NULL OR starts_at <= now())
            AND (expires_at IS NULL OR expires_at >= now())
            AND (period_id IS NULL OR period_id = (SELECT public.current_exam_period_id()))
        )
    );

CREATE OR REPLACE FUNCTION public.rpc_list_active_announcements()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT;
    v_period_id TEXT;
    v_enabled   BOOLEAN := TRUE;
    v_items     JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_role := public.current_app_role();
    IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'GURU', 'PENGAWAS', 'SISWA') THEN
        RAISE EXCEPTION 'Autentikasi diperlukan untuk membaca pengumuman sekolah.'
            USING ERRCODE = '42501';
    END IF;

    SELECT NOT EXISTS (
        SELECT 1 FROM public.school_settings ss
        WHERE ss.key = 'school_announcements_enabled'
          AND lower(btrim(ss.value)) IN ('false', '0', 'nonaktif')
    ) INTO v_enabled;

    IF NOT v_enabled THEN
        RETURN jsonb_build_object('enabled', FALSE, 'items', '[]'::jsonb, 'server_now', now());
    END IF;

    v_period_id := public.current_exam_period_id();

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', a.id,
                'title', a.title,
                'body_text', a.body_text,
                'severity', a.severity,
                'target_roles', to_jsonb(a.target_roles),
                'period_id', a.period_id,
                'starts_at', a.starts_at,
                'expires_at', a.expires_at,
                'updated_at', a.updated_at
            )
            ORDER BY
                CASE a.severity WHEN 'URGENT' THEN 1 WHEN 'IMPORTANT' THEN 2 ELSE 3 END ASC,
                a.updated_at DESC
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM (
        SELECT sa.*
        FROM public.school_announcements sa
        WHERE sa.status = 'PUBLISHED'
          AND v_role = ANY(sa.target_roles)
          AND (sa.starts_at IS NULL OR sa.starts_at <= now())
          AND (sa.expires_at IS NULL OR sa.expires_at >= now())
          AND (sa.period_id IS NULL OR v_period_id IS NULL OR sa.period_id = v_period_id)
        ORDER BY
            CASE sa.severity WHEN 'URGENT' THEN 1 WHEN 'IMPORTANT' THEN 2 ELSE 3 END ASC,
            sa.updated_at DESC
        LIMIT 10
    ) a;

    RETURN jsonb_build_object(
        'enabled', TRUE,
        'period_id', v_period_id,
        'items', v_items,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_list_active_announcements() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_list_active_announcements() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_list_announcements(
    p_status TEXT DEFAULT NULL,
    p_period_id TEXT DEFAULT NULL,
    p_limit INT DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_status TEXT := NULLIF(upper(btrim(COALESCE(p_status, ''))), '');
    v_period TEXT := NULLIF(btrim(COALESCE(p_period_id, '')), '');
    v_limit  INT := GREATEST(1, LEAST(200, COALESCE(p_limit, 100)));
    v_items  JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat mengelola pengumuman.'
            USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', sa.id,
                'title', sa.title,
                'body_text', sa.body_text,
                'severity', sa.severity,
                'target_roles', to_jsonb(sa.target_roles),
                'period_id', sa.period_id,
                'status', sa.status,
                'starts_at', sa.starts_at,
                'expires_at', sa.expires_at,
                'created_by', sa.created_by,
                'updated_by', sa.updated_by,
                'created_at', sa.created_at,
                'updated_at', sa.updated_at
            )
            ORDER BY sa.updated_at DESC
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM (
        SELECT *
        FROM public.school_announcements a
        WHERE (v_status IS NULL OR v_status = 'ALL' OR a.status = v_status)
          AND (v_period IS NULL OR v_period = 'ALL' OR a.period_id = v_period)
        ORDER BY a.updated_at DESC
        LIMIT v_limit
    ) sa;

    RETURN jsonb_build_object('items', v_items, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_announcements(TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_announcements(TEXT, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_upsert_announcement(
    p_id UUID DEFAULT NULL,
    p_title TEXT DEFAULT '',
    p_body_text TEXT DEFAULT '',
    p_severity TEXT DEFAULT 'INFO',
    p_target_roles TEXT[] DEFAULT ARRAY['SISWA']::text[],
    p_period_id TEXT DEFAULT NULL,
    p_status TEXT DEFAULT 'DRAFT',
    p_starts_at TIMESTAMPTZ DEFAULT NULL,
    p_expires_at TIMESTAMPTZ DEFAULT NULL,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := auth.uid();
    v_title     TEXT := btrim(regexp_replace(COALESCE(p_title, ''), E'[\\x00-\\x1F\\x7F]', ' ', 'g'));
    v_body      TEXT := btrim(regexp_replace(COALESCE(p_body_text, ''), E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g'));
    v_severity  TEXT := upper(btrim(COALESCE(p_severity, 'INFO')));
    v_status    TEXT := upper(btrim(COALESCE(p_status, 'DRAFT')));
    v_period    TEXT := NULLIF(btrim(COALESCE(p_period_id, '')), '');
    v_roles     TEXT[] := '{}'::text[];
    v_existing  public.school_announcements%ROWTYPE;
    v_saved     public.school_announcements%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat menyimpan pengumuman.'
            USING ERRCODE = '42501';
    END IF;

    IF v_title = '' OR length(v_title) > 160 THEN
        RAISE EXCEPTION 'Judul pengumuman wajib 1-160 karakter.' USING ERRCODE = '22023';
    END IF;
    IF v_body = '' OR length(v_body) > 2000 THEN
        RAISE EXCEPTION 'Isi pengumuman wajib 1-2000 karakter.' USING ERRCODE = '22023';
    END IF;
    IF public._sl5_content_safety_violation(v_title) IS NOT NULL OR public._sl5_content_safety_violation(v_body) IS NOT NULL THEN
        RAISE EXCEPTION 'Konten pengumuman mengandung tag atau atribut aktif yang ditolak demi keamanan.' USING ERRCODE = '22023';
    END IF;
    IF v_severity NOT IN ('INFO', 'IMPORTANT', 'URGENT') THEN
        RAISE EXCEPTION 'Tingkat prioritas pengumuman tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF v_status NOT IN ('DRAFT', 'PUBLISHED', 'INACTIVE', 'ARCHIVED') THEN
        RAISE EXCEPTION 'Status pengumuman tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF p_starts_at IS NOT NULL AND p_expires_at IS NOT NULL AND p_expires_at < p_starts_at THEN
        RAISE EXCEPTION 'Waktu berakhir tidak boleh lebih awal dari waktu mulai tayang.' USING ERRCODE = '22023';
    END IF;

    SELECT COALESCE(array_agg(DISTINCT r_clean ORDER BY r_clean), '{}'::text[])
      INTO v_roles
    FROM (
        SELECT upper(btrim(r_raw)) AS r_clean
        FROM unnest(COALESCE(p_target_roles, '{}'::text[])) AS r_raw
    ) t
    WHERE r_clean IN ('ADMIN', 'GURU', 'PENGAWAS', 'SISWA');

    IF cardinality(v_roles) = 0 THEN
        RAISE EXCEPTION 'Pilih minimal satu peran sasaran (ADMIN, GURU, PENGAWAS, SISWA).' USING ERRCODE = '22023';
    END IF;

    IF p_id IS NOT NULL THEN
        SELECT * INTO v_existing
        FROM public.school_announcements sa
        WHERE sa.id = p_id
        FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Pengumuman tidak ditemukan.' USING ERRCODE = 'P0002';
        END IF;
        IF p_expected_updated_at IS NOT NULL AND v_existing.updated_at IS DISTINCT FROM p_expected_updated_at THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Pengumuman telah diubah oleh sesi Admin lain. Muat ulang sebelum menyimpan.'
                USING ERRCODE = '40001';
        END IF;

        UPDATE public.school_announcements
        SET
            title = v_title,
            body_text = v_body,
            severity = v_severity,
            target_roles = v_roles,
            period_id = v_period,
            status = v_status,
            starts_at = p_starts_at,
            expires_at = p_expires_at,
            updated_by = v_uid
        WHERE id = p_id
        RETURNING * INTO v_saved;
    ELSE
        INSERT INTO public.school_announcements (
            title, body_text, severity, target_roles, period_id, status, starts_at, expires_at, created_by, updated_by
        )
        VALUES (
            v_title, v_body, v_severity, v_roles, v_period, v_status, p_starts_at, p_expires_at, v_uid, v_uid
        )
        RETURNING * INTO v_saved;
    END IF;

    RETURN jsonb_build_object(
        'announcement', jsonb_build_object(
            'id', v_saved.id,
            'title', v_saved.title,
            'body_text', v_saved.body_text,
            'severity', v_saved.severity,
            'target_roles', to_jsonb(v_saved.target_roles),
            'period_id', v_saved.period_id,
            'status', v_saved.status,
            'starts_at', v_saved.starts_at,
            'expires_at', v_saved.expires_at,
            'updated_at', v_saved.updated_at
        ),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_upsert_announcement(UUID, TEXT, TEXT, TEXT, TEXT[], TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_upsert_announcement(UUID, TEXT, TEXT, TEXT, TEXT[], TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_set_announcement_status(
    p_id UUID,
    p_status TEXT,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := auth.uid();
    v_status   TEXT := upper(btrim(COALESCE(p_status, '')));
    v_existing public.school_announcements%ROWTYPE;
    v_saved    public.school_announcements%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat mengubah status pengumuman.'
            USING ERRCODE = '42501';
    END IF;

    IF v_status NOT IN ('DRAFT', 'PUBLISHED', 'INACTIVE', 'ARCHIVED') THEN
        RAISE EXCEPTION 'Status pengumuman tidak valid: %', p_status USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing
    FROM public.school_announcements sa
    WHERE sa.id = p_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Pengumuman tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_updated_at IS NOT NULL AND v_existing.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Status pengumuman telah diubah sesi lain.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.school_announcements
    SET status = v_status,
        updated_by = v_uid
    WHERE id = p_id
    RETURNING * INTO v_saved;

    RETURN jsonb_build_object(
        'id', v_saved.id,
        'status', v_saved.status,
        'updated_at', v_saved.updated_at,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_announcement_status(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_announcement_status(UUID, TEXT, TIMESTAMPTZ) TO authenticated;

-- ============================================================================
-- 6. FD-GRU-02 / FD-GRU-03 / FD-GRU-04: Settings & Scoped Teacher Results / Item Analysis
-- ============================================================================
INSERT INTO public.school_settings (key, value, description)
VALUES
    ('allow_teacher_results_during_active_period', 'true', 'Izinkan Guru melihat rekap nilai mapel ampuannya saat periode ujian sedang berjalan'),
    ('allow_student_self_print_exam_card', 'true', 'Izinkan Siswa melihat dan mencetak Kartu Ujian mandiri dari halaman Beranda'),
    ('school_announcements_enabled', 'true', 'Aktifkan penayangan pengumuman resmi sekolah pada dasbor non-ujian'),
    ('default_kkm_threshold', '75', 'Batas default ketuntasan belajar (KKM/KKTP) untuk filter kandidat remedial Guru & Admin')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public._l41_can_view_subject_analytics(p_paket_id TEXT DEFAULT NULL, p_mapel TEXT DEFAULT NULL)
RETURNS TABLE (
    allowed BOOLEAN,
    caller_role TEXT,
    teacher_id TEXT,
    allowed_mapels TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_role        TEXT := public.current_app_role();
    v_teacher_id  TEXT := NULL;
    v_mapels      TEXT[] := '{}'::text[];
    v_paket       TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
    v_mapel       TEXT := NULLIF(upper(btrim(COALESCE(p_mapel, ''))), '');
    v_pkg         public.question_packages%ROWTYPE;
BEGIN
    IF v_uid IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'GURU') THEN
        RETURN QUERY SELECT FALSE, COALESCE(v_role, ''), NULL::text, '{}'::text[];
        RETURN;
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN QUERY SELECT TRUE, 'ADMIN'::text, NULL::text, ARRAY['*']::text[];
        RETURN;
    END IF;

    SELECT p.id_pengawas,
           COALESCE(ARRAY(
               SELECT upper(btrim(m))
               FROM unnest(COALESCE(p.assigned_mapel, '{}'::text[])) AS m
               WHERE btrim(COALESCE(m, '')) NOT IN ('', '*')
           ), '{}'::text[])
      INTO v_teacher_id, v_mapels
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
    WHERE p.auth_user_id = v_uid
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
      AND p.is_teacher = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND ur.role IN ('GURU', 'PENGAWAS')
    LIMIT 1;

    IF v_teacher_id IS NULL THEN
        RETURN QUERY SELECT FALSE, v_role, NULL::text, '{}'::text[];
        RETURN;
    END IF;

    IF v_paket IS NOT NULL THEN
        SELECT * INTO v_pkg
        FROM public.question_packages qp
        WHERE qp.paket_id = v_paket
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN QUERY SELECT FALSE, v_role, v_teacher_id, v_mapels;
            RETURN;
        END IF;
        IF NOT (
            v_pkg.owner_staff_id = v_teacher_id
            OR (btrim(COALESCE(v_pkg.mapel, '')) NOT IN ('', '*') AND upper(btrim(v_pkg.mapel)) = ANY(v_mapels))
        ) THEN
            RETURN QUERY SELECT FALSE, v_role, v_teacher_id, v_mapels;
            RETURN;
        END IF;
    END IF;

    IF v_mapel IS NOT NULL AND v_mapel <> 'ALL' AND NOT (v_mapel = ANY(v_mapels)) THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.question_packages qp
            WHERE qp.owner_staff_id = v_teacher_id
              AND upper(btrim(qp.mapel)) = v_mapel
        ) THEN
            RETURN QUERY SELECT FALSE, v_role, v_teacher_id, v_mapels;
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT TRUE, v_role, v_teacher_id, v_mapels;
END;
$$;

REVOKE ALL ON FUNCTION public._l41_can_view_subject_analytics(TEXT, TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_teacher_package_results(
    p_period_id TEXT DEFAULT NULL,
    p_mapel TEXT DEFAULT NULL,
    p_paket_id TEXT DEFAULT NULL,
    p_kelas TEXT DEFAULT NULL,
    p_mode TEXT DEFAULT 'ALL',
    p_limit INT DEFAULT 250,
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
    v_scope            RECORD;
    v_period           TEXT := NULLIF(btrim(COALESCE(p_period_id, '')), '');
    v_mapel            TEXT := NULLIF(btrim(COALESCE(p_mapel, '')), '');
    v_paket            TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
    v_kelas            TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_mode             TEXT := upper(btrim(COALESCE(p_mode, 'ALL')));
    v_limit            INT := GREATEST(1, LEAST(500, COALESCE(p_limit, 250)));
    v_offset           INT := GREATEST(0, COALESCE(p_offset, 0));
    v_allow_active     BOOLEAN := TRUE;
    v_active_exam_now  BOOLEAN := FALSE;
    v_kkm              INT := public.get_operational_setting_int('default_kkm_threshold', 75, 0, 100);
    v_rows             JSONB := '[]'::jsonb;
    v_packages         JSONB := '[]'::jsonb;
    v_summary          JSONB := '{}'::jsonb;
    v_total_rows       INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    SELECT * INTO v_scope FROM public._l41_can_view_subject_analytics(v_paket, v_mapel);
    IF NOT COALESCE(v_scope.allowed, FALSE) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda hanya dapat melihat hasil pada mata pelajaran atau paket yang ditugaskan.'
            USING ERRCODE = '42501';
    END IF;

    IF v_mode NOT IN ('ALL', 'OFFICIAL', 'PRACTICE') THEN
        v_mode := 'ALL';
    END IF;

    SELECT NOT EXISTS (
        SELECT 1 FROM public.school_settings ss
        WHERE ss.key = 'allow_teacher_results_during_active_period'
          AND lower(btrim(ss.value)) IN ('false', '0', 'nonaktif')
    ) INTO v_allow_active;

    IF v_scope.caller_role = 'GURU' AND NOT v_allow_active THEN
        SELECT EXISTS (
            SELECT 1 FROM public.exam_attempts ea
            WHERE ea.mode = 'OFFICIAL' AND ea.status = 'IN_PROGRESS'
        ) INTO v_active_exam_now;
        IF v_active_exam_now THEN
            RETURN jsonb_build_object(
                'restricted_by_policy', TRUE,
                'policy_message', 'Kebijakan sekolah menunda tayangan hasil Guru selama sesi ujian resmi aktif berlangsung.',
                'kkm_threshold', v_kkm,
                'packages', '[]'::jsonb,
                'rows', '[]'::jsonb,
                'summary', jsonb_build_object('total', 0, 'avg_nilai', NULL, 'min_nilai', NULL, 'max_nilai', NULL, 'passed_kkm', 0, 'below_kkm', 0),
                'total_rows', 0,
                'server_now', now()
            );
        END IF;
    END IF;

    WITH allowed_pkgs AS (
        SELECT qp.paket_id, qp.nama_paket, qp.mapel, qp.period_id, qp.grade, qp.mode_default, qp.show_score_after_submit, qp.status
        FROM public.question_packages qp
        WHERE qp.archived_at IS NULL
          AND (
              v_scope.caller_role = 'ADMIN'
              OR qp.owner_staff_id = v_scope.teacher_id
              OR (btrim(COALESCE(qp.mapel, '')) NOT IN ('', '*') AND upper(btrim(qp.mapel)) = ANY(v_scope.allowed_mapels))
          )
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'paket_id', ap.paket_id,
            'nama_paket', ap.nama_paket,
            'mapel', ap.mapel,
            'period_id', ap.period_id,
            'grade', ap.grade,
            'mode_default', ap.mode_default,
            'show_score_after_submit', ap.show_score_after_submit,
            'status', ap.status
        ) ORDER BY ap.mapel, ap.nama_paket, ap.paket_id
    ), '[]'::jsonb)
    INTO v_packages
    FROM allowed_pkgs ap
    WHERE (v_period IS NULL OR v_period = 'ALL' OR ap.period_id = v_period);

    WITH scoped_results AS (
        SELECT
            er.id AS result_id,
            er.id_hasil,
            er.attempt_id,
            er.mode,
            er.period_id,
            er.sesi_id,
            es.kode_sesi,
            es.nama_sesi,
            er.paket_id,
            qp.nama_paket,
            er.id_siswa,
            er.nis,
            er.nama,
            er.kelas,
            er.mapel,
            er.ruang_id,
            er.waktu_mulai,
            er.waktu_selesai,
            er.jumlah_benar,
            er.jumlah_salah,
            er.tidak_dijawab,
            er.nilai,
            er.status,
            COALESCE(es.show_score_after_submit, qp.show_score_after_submit, FALSE) AS published_to_student,
            COALESCE((
                SELECT v.version_no
                FROM public.exam_result_score_versions v
                WHERE v.result_id = er.id
                ORDER BY v.version_no DESC
                LIMIT 1
            ), 1) AS score_version_no,
            COALESCE((
                SELECT v.source
                FROM public.exam_result_score_versions v
                WHERE v.result_id = er.id
                ORDER BY v.version_no DESC
                LIMIT 1
            ), 'ORIGINAL_GRADING') AS score_version_source
        FROM public.exam_results er
        JOIN public.question_packages qp ON qp.paket_id = er.paket_id
        LEFT JOIN public.exam_sessions es ON es.sesi_id = er.sesi_id
        WHERE er.archived_at IS NULL
          AND (
              v_scope.caller_role = 'ADMIN'
              OR qp.owner_staff_id = v_scope.teacher_id
              OR (btrim(COALESCE(qp.mapel, '')) NOT IN ('', '*') AND upper(btrim(qp.mapel)) = ANY(v_scope.allowed_mapels))
          )
          AND (v_period IS NULL OR v_period = 'ALL' OR er.period_id = v_period OR qp.period_id = v_period)
          AND (v_mapel IS NULL OR v_mapel = 'ALL' OR upper(btrim(er.mapel)) = upper(v_mapel) OR upper(btrim(qp.mapel)) = upper(v_mapel))
          AND (v_paket IS NULL OR v_paket = 'ALL' OR er.paket_id = v_paket)
          AND (v_kelas IS NULL OR v_kelas = 'ALL' OR upper(btrim(er.kelas)) = upper(v_kelas))
          AND (v_mode = 'ALL' OR er.mode = v_mode)
    ),
    paged AS (
        SELECT *
        FROM scoped_results
        ORDER BY waktu_selesai DESC, kelas ASC, nama ASC
        LIMIT v_limit OFFSET v_offset
    )
    SELECT
        (SELECT count(*)::int FROM scoped_results),
        jsonb_build_object(
            'total', (SELECT count(*)::int FROM scoped_results),
            'avg_nilai', (SELECT round(avg(nilai), 2) FROM scoped_results),
            'median_nilai', (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY nilai)::numeric, 2) FROM scoped_results),
            'min_nilai', (SELECT min(nilai) FROM scoped_results),
            'max_nilai', (SELECT max(nilai) FROM scoped_results),
            'passed_kkm', (SELECT count(*) FILTER (WHERE nilai >= v_kkm)::int FROM scoped_results),
            'below_kkm', (SELECT count(*) FILTER (WHERE nilai < v_kkm)::int FROM scoped_results)
        ),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'result_id', p.result_id,
                'id_hasil', p.id_hasil,
                'attempt_id', p.attempt_id,
                'mode', p.mode,
                'period_id', p.period_id,
                'sesi_id', p.sesi_id,
                'kode_sesi', p.kode_sesi,
                'nama_sesi', p.nama_sesi,
                'paket_id', p.paket_id,
                'nama_paket', p.nama_paket,
                'id_siswa', p.id_siswa,
                'nis', p.nis,
                'nama', p.nama,
                'kelas', p.kelas,
                'mapel', p.mapel,
                'ruang_id', p.ruang_id,
                'waktu_mulai', p.waktu_mulai,
                'waktu_selesai', p.waktu_selesai,
                'jumlah_benar', p.jumlah_benar,
                'jumlah_salah', p.jumlah_salah,
                'tidak_dijawab', p.tidak_dijawab,
                'nilai', p.nilai,
                'status', p.status,
                'published_to_student', p.published_to_student,
                'score_version_no', p.score_version_no,
                'score_version_source', p.score_version_source
            ) ORDER BY p.waktu_selesai DESC, p.kelas ASC, p.nama ASC)
            FROM paged p
        ), '[]'::jsonb)
      INTO v_total_rows, v_summary, v_rows;

    RETURN jsonb_build_object(
        'restricted_by_policy', FALSE,
        'kkm_threshold', v_kkm,
        'allowed_mapels', to_jsonb(v_scope.allowed_mapels),
        'packages', v_packages,
        'rows', v_rows,
        'summary', COALESCE(v_summary, '{}'::jsonb),
        'total_rows', COALESCE(v_total_rows, 0),
        'limit', v_limit,
        'offset', v_offset,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_teacher_package_results(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_teacher_package_results(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_package_item_analysis(
    p_paket_id TEXT,
    p_period_id TEXT DEFAULT NULL,
    p_sesi_id TEXT DEFAULT NULL,
    p_kelas TEXT DEFAULT NULL,
    p_mode TEXT DEFAULT 'OFFICIAL'
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_paket        TEXT := btrim(COALESCE(p_paket_id, ''));
    v_period       TEXT := NULLIF(btrim(COALESCE(p_period_id, '')), '');
    v_sesi         TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_kelas        TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_mode         TEXT := upper(btrim(COALESCE(p_mode, 'OFFICIAL')));
    v_scope        RECORD;
    v_pkg          public.question_packages%ROWTYPE;
    v_in_progress  INT := 0;
    v_questions    JSONB := '[]'::jsonb;
    v_participants JSONB := '[]'::jsonb;
    v_total        INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_paket = '' THEN
        RAISE EXCEPTION 'paket_id wajib diisi untuk analisis butir soal.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_scope FROM public._l41_can_view_subject_analytics(v_paket, NULL);
    IF NOT COALESCE(v_scope.allowed, FALSE) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berwenang menganalisis butir soal paket ini.'
            USING ERRCODE = '42501';
    END IF;

    IF v_mode NOT IN ('OFFICIAL', 'PRACTICE', 'ALL') THEN
        v_mode := 'OFFICIAL';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_paket
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket % tidak ditemukan.', v_paket USING ERRCODE = 'P0002';
    END IF;

    SELECT count(*)::int INTO v_in_progress
    FROM public.exam_attempts ea
    WHERE ea.paket_id = v_paket
      AND ea.status = 'IN_PROGRESS'
      AND (v_mode = 'ALL' OR ea.mode = v_mode)
      AND (v_period IS NULL OR v_period = 'ALL' OR ea.period_id = v_period)
      AND (v_sesi IS NULL OR v_sesi = 'ALL' OR ea.sesi_id = v_sesi);

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'question_id', q.id,
                'id_soal', q.id_soal,
                'urutan', q.urutan,
                'jenis_soal', q.jenis_soal,
                'poin', q.poin,
                'status', q.status,
                'kunci_jawaban', public.normalize_answer_key(q.jenis_soal, q.kunci_jawaban),
                'bonus_active', public._sl5_question_bonus_active(q.id),
                'revision_count', COALESCE((SELECT count(*)::int FROM public.question_revisions qr WHERE qr.question_id = q.id), 0)
            )
            ORDER BY q.urutan, q.id_soal
        ),
        '[]'::jsonb
    )
    INTO v_questions
    FROM public.questions q
    WHERE q.paket_id = v_paket
      AND q.archived_at IS NULL;

    WITH finalized AS (
        SELECT
            er.id AS result_id,
            er.attempt_id,
            er.id_siswa,
            er.kelas,
            er.nilai,
            er.status AS result_status,
            COALESCE((
                SELECT v.version_no
                FROM public.exam_result_score_versions v
                WHERE v.result_id = er.id
                ORDER BY v.version_no DESC
                LIMIT 1
            ), 1) AS score_version_no
        FROM public.exam_results er
        JOIN public.exam_attempts ea ON ea.id = er.attempt_id
        WHERE er.paket_id = v_paket
          AND er.archived_at IS NULL
          AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT')
          AND (v_mode = 'ALL' OR er.mode = v_mode)
          AND (v_period IS NULL OR v_period = 'ALL' OR er.period_id = v_period)
          AND (v_sesi IS NULL OR v_sesi = 'ALL' OR er.sesi_id = v_sesi)
          AND (v_kelas IS NULL OR v_kelas = 'ALL' OR upper(btrim(er.kelas)) = upper(v_kelas))
        ORDER BY er.attempt_id
        LIMIT 2000
    )
    SELECT
        count(*)::int,
        COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'attempt_id', f.attempt_id,
                    'kelas', f.kelas,
                    'nilai', f.nilai,
                    'score_version_no', f.score_version_no,
                    'items', COALESCE((
                        SELECT jsonb_object_agg(
                            ev.id_soal,
                            jsonb_build_object(
                                'ans', ev.normalized_answer,
                                'st', ev.item_status,
                                'ep', ev.earned_points,
                                'mp', ev.poin,
                                'bon', ev.bonus_applied
                            )
                        )
                        FROM public.exam_result_item_evidence ev
                        WHERE ev.result_id = f.result_id
                    ), (
                        SELECT jsonb_object_agg(
                            q.id_soal,
                            jsonb_build_object(
                                'ans', public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
                                'st', sc.o_status,
                                'ep', sc.o_earned,
                                'mp', q.poin,
                                'bon', public._sl5_question_bonus_active(q.id)
                            )
                        )
                        FROM public.questions q
                        LEFT JOIN public.exam_answers a ON a.attempt_id = f.attempt_id AND a.id_soal = q.id_soal
                        CROSS JOIN LATERAL public._sl5_score_item(
                            q.jenis_soal,
                            q.kunci_jawaban,
                            q.poin,
                            public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
                            public._sl5_question_bonus_active(q.id)
                        ) AS sc
                        WHERE q.paket_id = v_paket AND q.archived_at IS NULL
                    ), '{}'::jsonb)
                )
            ),
            '[]'::jsonb
        )
      INTO v_total, v_participants
    FROM finalized f;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'package', jsonb_build_object(
            'paket_id', v_pkg.paket_id,
            'nama_paket', v_pkg.nama_paket,
            'mapel', v_pkg.mapel,
            'period_id', v_pkg.period_id,
            'grade', v_pkg.grade
        ),
        'in_progress_count', COALESCE(v_in_progress, 0),
        'total_finalized', COALESCE(v_total, 0),
        'questions', v_questions,
        'participants', v_participants,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_package_item_analysis(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_package_item_analysis(TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 7. FD-GRU-07: Role-Safe LCR Revision Before/After Detail RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl6_lcr_get_revision_detail(p_revision_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := auth.uid();
    v_role       TEXT := public.current_app_role();
    v_rev        public.question_revisions%ROWTYPE;
    v_full_scope BOOLEAN := FALSE;
    v_proc_scope BOOLEAN := FALSE;
    v_prev_snap  JSONB;
    v_new_snap   JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_rev
    FROM public.question_revisions qr
    WHERE qr.id = p_revision_id
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Revisi LCR tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    IF v_role IN ('ADMIN', 'GURU') THEN
        v_full_scope := public.can_manage_exam_content_for_package(v_rev.paket_id);
        IF NOT v_full_scope THEN
            RAISE EXCEPTION 'Akses ditolak untuk revisi paket di luar mapel Anda.' USING ERRCODE = '42501';
        END IF;
        v_prev_snap := v_rev.previous_snapshot;
        v_new_snap := v_rev.new_snapshot;
    ELSE
        SELECT EXISTS (
            SELECT 1 FROM public.question_revision_notices n
            WHERE n.revision_id = v_rev.id
              AND public.is_proctor_for_attempt(n.attempt_id)
        ) INTO v_proc_scope;
        IF NOT v_proc_scope THEN
            RAISE EXCEPTION 'Akses ditolak untuk revisi LCR di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
        END IF;
        v_prev_snap := v_rev.previous_snapshot - 'kunci_jawaban';
        v_new_snap := v_rev.new_snapshot - 'kunci_jawaban';
    END IF;

    RETURN jsonb_build_object(
        'revision_id', v_rev.id,
        'paket_id', v_rev.paket_id,
        'id_soal', v_rev.id_soal,
        'subject_mapel', v_rev.subject_mapel,
        'revision_no', v_rev.revision_no,
        'change_kind', CASE WHEN v_full_scope THEN v_rev.change_kind ELSE 'REDACTED_PROCTOR_SCOPE' END,
        'visible_parts_changed', to_jsonb(v_rev.visible_parts_changed),
        'option_changes', CASE WHEN v_full_scope THEN v_rev.option_changes ELSE '{}'::jsonb END,
        'answer_key_changed', CASE WHEN v_full_scope THEN to_jsonb(v_rev.answer_key_changed) ELSE NULL END,
        'kunci_redacted', NOT v_full_scope,
        'reason', CASE WHEN v_full_scope THEN v_rev.reason ELSE 'Catatan detail revisi terbatas pada peran Pengawas' END,
        'actor_role', v_rev.actor_role,
        'actor_user_id', CASE WHEN v_full_scope THEN v_rev.actor_user_id ELSE NULL END,
        'exam_active_at_commit', v_rev.exam_active_at_commit,
        'reassessment_status', v_rev.reassessment_status,
        'previous_snapshot', v_prev_snap,
        'new_snapshot', v_new_snap,
        'created_at', v_rev.created_at,
        'history_scope_note', 'LCR_SNAPSHOT_ONLY',
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_lcr_get_revision_detail(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_lcr_get_revision_detail(UUID) TO authenticated;

-- ============================================================================
-- 8. FD-PGW-02 & FD-PGW-03: Persistent Digital Attendance, Incidents & Exam Minutes
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_room_scope_key(p_ruang_id TEXT)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_clean TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_phys  TEXT;
BEGIN
    IF v_clean = '' THEN
        RETURN NULL;
    END IF;
    SELECT NULLIF(btrim(r.physical_room_id), '')
      INTO v_phys
    FROM public.rooms r
    WHERE r.ruang_id = v_clean
      AND r.archived_at IS NULL
    LIMIT 1;
    IF v_phys IS NOT NULL THEN
        RETURN 'PHYS:' || v_phys;
    END IF;
    RETURN 'ROOM:' || v_clean;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_room_scope_key(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_room_scope_key(TEXT) TO authenticated;

CREATE TABLE IF NOT EXISTS public.exam_room_attendance (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id               TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    peserta_id            TEXT NOT NULL REFERENCES public.exam_participants(peserta_id) ON UPDATE CASCADE ON DELETE CASCADE,
    id_siswa              TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id              TEXT NOT NULL REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    room_scope_key        TEXT NOT NULL CHECK (btrim(room_scope_key) <> ''),
    manual_status         TEXT NOT NULL DEFAULT 'BELUM_DIKONFIRMASI'
                          CHECK (manual_status IN ('BELUM_DIKONFIRMASI', 'HADIR', 'TERLAMBAT', 'IZIN', 'SAKIT', 'ALPA')),
    note                  TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
    correction_count      INT NOT NULL DEFAULT 0 CHECK (correction_count >= 0),
    updated_by_user_id    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    updated_by_session_id UUID,
    updated_by_role       TEXT NOT NULL DEFAULT 'PENGAWAS' CHECK (updated_by_role IN ('ADMIN', 'PENGAWAS')),
    updated_by_name       TEXT NOT NULL DEFAULT '',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (sesi_id, peserta_id)
);

CREATE INDEX IF NOT EXISTS idx_exam_room_attendance_scope
    ON public.exam_room_attendance (sesi_id, room_scope_key, updated_at DESC);

DROP TRIGGER IF EXISTS trg_exam_room_attendance_updated_at ON public.exam_room_attendance;
CREATE TRIGGER trg_exam_room_attendance_updated_at
    BEFORE UPDATE ON public.exam_room_attendance
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

CREATE TABLE IF NOT EXISTS public.exam_room_attendance_history (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attendance_id       UUID NOT NULL REFERENCES public.exam_room_attendance(id) ON DELETE RESTRICT,
    sesi_id             TEXT NOT NULL,
    peserta_id          TEXT NOT NULL,
    previous_status     TEXT NOT NULL,
    new_status          TEXT NOT NULL,
    note                TEXT NOT NULL DEFAULT '',
    actor_user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_session_id    UUID,
    actor_role          TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'PENGAWAS')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_exam_room_attendance_history_att
    ON public.exam_room_attendance_history (attendance_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_exam_room_attendance_history_append_only ON public.exam_room_attendance_history;
CREATE TRIGGER trg_exam_room_attendance_history_append_only
    BEFORE UPDATE OR DELETE ON public.exam_room_attendance_history
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

CREATE TABLE IF NOT EXISTS public.exam_room_minutes (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id               TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    room_scope_key        TEXT NOT NULL CHECK (btrim(room_scope_key) <> ''),
    physical_room_id      TEXT REFERENCES public.physical_rooms(physical_room_id) ON UPDATE CASCADE ON DELETE SET NULL,
    room_condition        TEXT NOT NULL DEFAULT 'TERTIB'
                          CHECK (room_condition IN ('TERTIB', 'TERTIB_DENGAN_CATATAN', 'GANGGUAN_TEKNIS', 'DARURAT')),
    general_notes         TEXT NOT NULL DEFAULT '' CHECK (length(general_notes) <= 4000),
    proctor_names_override TEXT NOT NULL DEFAULT '' CHECK (length(proctor_names_override) <= 500),
    finalized_at          TIMESTAMPTZ,
    version               INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_by_user_id    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    updated_by_session_id UUID,
    updated_by_role       TEXT NOT NULL DEFAULT 'PENGAWAS' CHECK (updated_by_role IN ('ADMIN', 'PENGAWAS')),
    updated_by_name       TEXT NOT NULL DEFAULT '',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (sesi_id, room_scope_key)
);

DROP TRIGGER IF EXISTS trg_exam_room_minutes_updated_at ON public.exam_room_minutes;
CREATE TRIGGER trg_exam_room_minutes_updated_at
    BEFORE UPDATE ON public.exam_room_minutes
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

CREATE TABLE IF NOT EXISTS public.exam_room_incidents (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id               TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    room_scope_key        TEXT NOT NULL CHECK (btrim(room_scope_key) <> ''),
    ruang_id              TEXT REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE SET NULL,
    category              TEXT NOT NULL CHECK (category IN ('TEKNIS_PERANGKAT', 'JARINGAN', 'PESERTA_TERLAMBAT', 'KETERTIBAN', 'KOREKSI_SOAL', 'LAINNYA')),
    severity              TEXT NOT NULL DEFAULT 'RINGAN' CHECK (severity IN ('INFO', 'RINGAN', 'SEDANG', 'BERAT')),
    occurred_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    affected_id_siswa     TEXT,
    description           TEXT NOT NULL CHECK (btrim(description) <> '' AND length(description) <= 2000),
    resolution            TEXT NOT NULL DEFAULT '' CHECK (length(resolution) <= 1000),
    version               INT NOT NULL DEFAULT 1 CHECK (version >= 1),
    archived_at           TIMESTAMPTZ,
    created_by_user_id    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_by_session_id UUID,
    created_by_role       TEXT NOT NULL DEFAULT 'PENGAWAS' CHECK (created_by_role IN ('ADMIN', 'PENGAWAS')),
    updated_by_user_id    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    updated_by_session_id UUID,
    updated_by_role       TEXT NOT NULL DEFAULT 'PENGAWAS' CHECK (updated_by_role IN ('ADMIN', 'PENGAWAS')),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_exam_room_incidents_scope
    ON public.exam_room_incidents (sesi_id, room_scope_key, occurred_at DESC)
    WHERE archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_exam_room_incidents_updated_at ON public.exam_room_incidents;
CREATE TRIGGER trg_exam_room_incidents_updated_at
    BEFORE UPDATE ON public.exam_room_incidents
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.exam_room_attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_room_attendance_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_room_minutes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_room_incidents ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON
    public.exam_room_attendance,
    public.exam_room_attendance_history,
    public.exam_room_minutes,
    public.exam_room_incidents
FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

GRANT SELECT ON
    public.exam_room_attendance,
    public.exam_room_minutes,
    public.exam_room_incidents
TO authenticated;

CREATE OR REPLACE FUNCTION public._l41_is_proctor_assigned_room_session(
    p_sesi_id TEXT,
    p_ruang_id TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_role       TEXT := public.current_app_role();
    v_proctor_id TEXT;
BEGIN
    IF v_role = 'ADMIN' THEN
        RETURN TRUE;
    END IF;
    IF v_role <> 'PENGAWAS' THEN
        RETURN FALSE;
    END IF;

    v_proctor_id := public.current_proctor_id();
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.proctor_session_assignments psa
        WHERE psa.id_pengawas = v_proctor_id
          AND psa.sesi_id = p_sesi_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
          AND public.are_rooms_in_same_physical_room(psa.ruang_id, p_ruang_id)
    );
END;
$$;

REVOKE ALL ON FUNCTION public._l41_is_proctor_assigned_room_session(TEXT, TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP POLICY IF EXISTS exam_room_attendance_select_policy ON public.exam_room_attendance;
CREATE POLICY exam_room_attendance_select_policy ON public.exam_room_attendance
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (SELECT public._l41_is_proctor_assigned_room_session(sesi_id, ruang_id))
    );

DROP POLICY IF EXISTS exam_room_minutes_select_policy ON public.exam_room_minutes;
CREATE POLICY exam_room_minutes_select_policy ON public.exam_room_minutes
    FOR SELECT TO authenticated
    USING ((SELECT public.is_admin()));

DROP POLICY IF EXISTS exam_room_incidents_select_policy ON public.exam_room_incidents;
CREATE POLICY exam_room_incidents_select_policy ON public.exam_room_incidents
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND ruang_id IS NOT NULL
            AND (SELECT public._l41_is_proctor_assigned_room_session(sesi_id, ruang_id))
        )
    );

CREATE OR REPLACE FUNCTION public.rpc_get_room_admin_bundle(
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
    v_sesi_id    TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id   TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_scope_key  TEXT;
    v_phys_id    TEXT;
    v_rooms      TEXT[];
    v_attendance JSONB := '[]'::jsonb;
    v_minutes    JSONB := NULL;
    v_incidents  JSONB := '[]'::jsonb;
    v_history    JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan untuk sesi dan ruang ini.' USING ERRCODE = '42501';
    END IF;

    v_scope_key := public.resolve_room_scope_key(v_ruang_id);
    IF v_scope_key IS NULL THEN
        RAISE EXCEPTION 'Ruang ujian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    SELECT NULLIF(btrim(r.physical_room_id), '')
      INTO v_phys_id
    FROM public.rooms r
    WHERE r.ruang_id = v_ruang_id
      AND r.archived_at IS NULL
    LIMIT 1;

    SELECT COALESCE(array_agg(r2.ruang_id ORDER BY r2.ruang_id), ARRAY[v_ruang_id]::text[])
      INTO v_rooms
    FROM public.rooms r2
    WHERE r2.archived_at IS NULL
      AND (
          r2.ruang_id = v_ruang_id
          OR (v_phys_id IS NOT NULL AND r2.physical_room_id = v_phys_id)
      );

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'peserta_id', ep.peserta_id,
                'id_siswa', ep.id_siswa,
                'nis', COALESCE(st.nis, ''),
                'nama', COALESCE(st.nama, ep.id_siswa),
                'kelas', COALESCE(st.kelas, '-'),
                'mapel', ep.mapel,
                'ruang_id', ep.ruang_id,
                'observed_exam_status', COALESCE(ea.status, 'NOT_STARTED'),
                'manual_status', COALESCE(era.manual_status, 'BELUM_DIKONFIRMASI'),
                'note', COALESCE(era.note, ''),
                'correction_count', COALESCE(era.correction_count, 0),
                'updated_at', era.updated_at,
                'updated_by_name', era.updated_by_name,
                'updated_by_role', era.updated_by_role,
                'reconciliation_conflict', (
                    COALESCE(era.manual_status, 'BELUM_DIKONFIRMASI') IN ('ALPA', 'SAKIT', 'IZIN')
                    AND COALESCE(ea.status, 'NOT_STARTED') IN ('IN_PROGRESS', 'SUBMITTED', 'TIMED_OUT', 'STOPPED')
                )
            )
            ORDER BY COALESCE(st.kelas, ''), COALESCE(st.nama, ''), ep.id_siswa
        ),
        '[]'::jsonb
    )
    INTO v_attendance
    FROM public.exam_participants ep
    LEFT JOIN public.students st ON st.id_siswa = ep.id_siswa
    LEFT JOIN public.exam_attempts ea
      ON ea.mode = 'OFFICIAL'
     AND ea.sesi_id = ep.sesi_id
     AND ea.id_siswa = ep.id_siswa
     AND ea.ruang_id = ep.ruang_id
    LEFT JOIN public.exam_room_attendance era
      ON era.sesi_id = ep.sesi_id
     AND era.peserta_id = ep.peserta_id
    WHERE ep.sesi_id = v_sesi_id
      AND ep.ruang_id = ANY(v_rooms)
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL;

    SELECT jsonb_build_object(
        'id', m.id,
        'sesi_id', m.sesi_id,
        'room_scope_key', m.room_scope_key,
        'physical_room_id', m.physical_room_id,
        'room_condition', m.room_condition,
        'general_notes', m.general_notes,
        'proctor_names_override', m.proctor_names_override,
        'finalized_at', m.finalized_at,
        'version', m.version,
        'updated_by_role', m.updated_by_role,
        'updated_by_name', m.updated_by_name,
        'updated_at', m.updated_at
    )
    INTO v_minutes
    FROM public.exam_room_minutes m
    WHERE m.sesi_id = v_sesi_id
      AND m.room_scope_key = v_scope_key
    LIMIT 1;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', i.id,
                'sesi_id', i.sesi_id,
                'room_scope_key', i.room_scope_key,
                'ruang_id', i.ruang_id,
                'category', i.category,
                'severity', i.severity,
                'occurred_at', i.occurred_at,
                'affected_id_siswa', i.affected_id_siswa,
                'description', i.description,
                'resolution', i.resolution,
                'version', i.version,
                'created_by_role', i.created_by_role,
                'updated_by_role', i.updated_by_role,
                'updated_at', i.updated_at
            )
            ORDER BY i.occurred_at DESC, i.created_at DESC
        ),
        '[]'::jsonb
    )
    INTO v_incidents
    FROM public.exam_room_incidents i
    WHERE i.sesi_id = v_sesi_id
      AND i.room_scope_key = v_scope_key
      AND i.archived_at IS NULL;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', h.id,
                'peserta_id', h.peserta_id,
                'previous_status', h.previous_status,
                'new_status', h.new_status,
                'note', h.note,
                'actor_role', h.actor_role,
                'created_at', h.created_at
            )
            ORDER BY h.created_at DESC
        ),
        '[]'::jsonb
    )
    INTO v_history
    FROM (
        SELECT ah.*
        FROM public.exam_room_attendance_history ah
        JOIN public.exam_room_attendance ea ON ea.id = ah.attendance_id
        WHERE ea.sesi_id = v_sesi_id
          AND ea.room_scope_key = v_scope_key
        ORDER BY ah.created_at DESC
        LIMIT 50
    ) h;

    RETURN jsonb_build_object(
        'sesi_id', v_sesi_id,
        'ruang_id', v_ruang_id,
        'room_scope_key', v_scope_key,
        'physical_room_id', v_phys_id,
        'target_room_ids', to_jsonb(v_rooms),
        'attendance', v_attendance,
        'minutes', v_minutes,
        'incidents', v_incidents,
        'attendance_history', v_history,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_room_admin_bundle(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_room_admin_bundle(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_upsert_room_attendance(
    p_sesi_id TEXT,
    p_peserta_id TEXT,
    p_manual_status TEXT,
    p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid        UUID := auth.uid();
    v_role       TEXT := public.current_app_role();
    v_sid_raw    TEXT := NULLIF(btrim(COALESCE(auth.jwt() ->> 'sid', '')), '');
    v_sid        UUID := CASE WHEN v_sid_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_sid_raw::uuid ELSE NULL END;
    v_sesi_id    TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_peserta_id TEXT := btrim(COALESCE(p_peserta_id, ''));
    v_status     TEXT := upper(btrim(COALESCE(p_manual_status, '')));
    v_note       TEXT := left(btrim(COALESCE(p_note, '')), 500);
    v_ep         public.exam_participants%ROWTYPE;
    v_scope_key  TEXT;
    v_actor_name TEXT := 'Administrator';
    v_prev       public.exam_room_attendance%ROWTYPE;
    v_saved      public.exam_room_attendance%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Pengawas ruang atau Admin yang dapat mencatat kehadiran.' USING ERRCODE = '42501';
    END IF;
    IF v_status NOT IN ('BELUM_DIKONFIRMASI', 'HADIR', 'TERLAMBAT', 'IZIN', 'SAKIT', 'ALPA') THEN
        RAISE EXCEPTION 'Status kehadiran tidak valid.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ep
    FROM public.exam_participants ep
    WHERE ep.peserta_id = v_peserta_id
      AND ep.sesi_id = v_sesi_id
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta sesi tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ep.ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: peserta berada di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;

    v_scope_key := public.resolve_room_scope_key(v_ep.ruang_id);

    IF v_role = 'PENGAWAS' THEN
        SELECT COALESCE(p.nama, p.id_pengawas) INTO v_actor_name
        FROM public.proctors p WHERE p.auth_user_id = v_uid LIMIT 1;
    END IF;

    SELECT * INTO v_prev
    FROM public.exam_room_attendance era
    WHERE era.sesi_id = v_sesi_id
      AND era.peserta_id = v_peserta_id
    FOR UPDATE;

    IF NOT FOUND THEN
        INSERT INTO public.exam_room_attendance (
            sesi_id, peserta_id, id_siswa, ruang_id, room_scope_key,
            manual_status, note, correction_count,
            updated_by_user_id, updated_by_session_id, updated_by_role, updated_by_name
        )
        VALUES (
            v_sesi_id, v_ep.peserta_id, v_ep.id_siswa, v_ep.ruang_id, v_scope_key,
            v_status, v_note, 0,
            v_uid, v_sid, v_role, COALESCE(v_actor_name, v_role)
        )
        RETURNING * INTO v_saved;

        INSERT INTO public.exam_room_attendance_history (
            attendance_id, sesi_id, peserta_id, previous_status, new_status, note, actor_user_id, actor_session_id, actor_role
        )
        VALUES (
            v_saved.id, v_sesi_id, v_ep.peserta_id, 'BELUM_DIKONFIRMASI', v_status, v_note, v_uid, v_sid, v_role
        );
    ELSE
        UPDATE public.exam_room_attendance
        SET manual_status = v_status,
            note = v_note,
            correction_count = CASE WHEN manual_status IS DISTINCT FROM v_status THEN correction_count + 1 ELSE correction_count END,
            updated_by_user_id = v_uid,
            updated_by_session_id = v_sid,
            updated_by_role = v_role,
            updated_by_name = COALESCE(v_actor_name, v_role)
        WHERE id = v_prev.id
        RETURNING * INTO v_saved;

        IF v_prev.manual_status IS DISTINCT FROM v_status OR v_prev.note IS DISTINCT FROM v_note THEN
            INSERT INTO public.exam_room_attendance_history (
                attendance_id, sesi_id, peserta_id, previous_status, new_status, note, actor_user_id, actor_session_id, actor_role
            )
            VALUES (
                v_saved.id, v_sesi_id, v_ep.peserta_id, v_prev.manual_status, v_status, v_note, v_uid, v_sid, v_role
            );
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'peserta_id', v_saved.peserta_id,
        'manual_status', v_saved.manual_status,
        'note', v_saved.note,
        'correction_count', v_saved.correction_count,
        'updated_at', v_saved.updated_at,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_upsert_room_attendance(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_upsert_room_attendance(TEXT, TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_upsert_room_minutes(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_room_condition TEXT DEFAULT 'TERTIB',
    p_general_notes TEXT DEFAULT '',
    p_proctor_names_override TEXT DEFAULT '',
    p_finalize BOOLEAN DEFAULT FALSE,
    p_expected_version INT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid        UUID := auth.uid();
    v_role       TEXT := public.current_app_role();
    v_sid_raw    TEXT := NULLIF(btrim(COALESCE(auth.jwt() ->> 'sid', '')), '');
    v_sid        UUID := CASE WHEN v_sid_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_sid_raw::uuid ELSE NULL END;
    v_sesi_id    TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id   TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_scope_key  TEXT;
    v_phys_id    TEXT;
    v_cond       TEXT := upper(btrim(COALESCE(p_room_condition, 'TERTIB')));
    v_notes      TEXT := left(btrim(COALESCE(p_general_notes, '')), 4000);
    v_proc_names TEXT := left(btrim(COALESCE(p_proctor_names_override, '')), 500);
    v_actor_name TEXT := 'Administrator';
    v_existing   public.exam_room_minutes%ROWTYPE;
    v_saved      public.exam_room_minutes%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_cond NOT IN ('TERTIB', 'TERTIB_DENGAN_CATATAN', 'GANGGUAN_TEKNIS', 'DARURAT') THEN
        RAISE EXCEPTION 'Kondisi ruang tidak valid.' USING ERRCODE = '22023';
    END IF;

    v_scope_key := public.resolve_room_scope_key(v_ruang_id);
    IF v_scope_key IS NULL THEN
        RAISE EXCEPTION 'Ruang ujian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    SELECT NULLIF(btrim(r.physical_room_id), '') INTO v_phys_id FROM public.rooms r WHERE r.ruang_id = v_ruang_id LIMIT 1;

    IF v_role = 'PENGAWAS' THEN
        SELECT COALESCE(p.nama, p.id_pengawas) INTO v_actor_name FROM public.proctors p WHERE p.auth_user_id = v_uid LIMIT 1;
    END IF;

    SELECT * INTO v_existing
    FROM public.exam_room_minutes m
    WHERE m.sesi_id = v_sesi_id
      AND m.room_scope_key = v_scope_key
    FOR UPDATE;

    IF NOT FOUND THEN
        IF p_expected_version IS NOT NULL AND p_expected_version > 0 THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Berita acara belum ada pada versi tersebut.' USING ERRCODE = '40001';
        END IF;
        INSERT INTO public.exam_room_minutes (
            sesi_id, room_scope_key, physical_room_id, room_condition, general_notes, proctor_names_override,
            finalized_at, version, updated_by_user_id, updated_by_session_id, updated_by_role, updated_by_name
        )
        VALUES (
            v_sesi_id, v_scope_key, v_phys_id, v_cond, v_notes, v_proc_names,
            CASE WHEN COALESCE(p_finalize, FALSE) THEN now() ELSE NULL END,
            1, v_uid, v_sid, v_role, COALESCE(v_actor_name, v_role)
        )
        RETURNING * INTO v_saved;
    ELSE
        IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Berita acara telah diperbarui oleh operator lain (versi server %, versi Anda %). Muat ulang dahulu.',
                v_existing.version, p_expected_version USING ERRCODE = '40001';
        END IF;
        UPDATE public.exam_room_minutes
        SET room_condition = v_cond,
            general_notes = v_notes,
            proctor_names_override = v_proc_names,
            finalized_at = CASE WHEN COALESCE(p_finalize, FALSE) THEN COALESCE(finalized_at, now()) ELSE finalized_at END,
            version = version + 1,
            updated_by_user_id = v_uid,
            updated_by_session_id = v_sid,
            updated_by_role = v_role,
            updated_by_name = COALESCE(v_actor_name, v_role)
        WHERE id = v_existing.id
        RETURNING * INTO v_saved;
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'minutes', jsonb_build_object(
            'id', v_saved.id,
            'sesi_id', v_saved.sesi_id,
            'room_scope_key', v_saved.room_scope_key,
            'room_condition', v_saved.room_condition,
            'general_notes', v_saved.general_notes,
            'proctor_names_override', v_saved.proctor_names_override,
            'finalized_at', v_saved.finalized_at,
            'version', v_saved.version,
            'updated_by_role', v_saved.updated_by_role,
            'updated_by_name', v_saved.updated_by_name,
            'updated_at', v_saved.updated_at
        ),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_upsert_room_minutes(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_upsert_room_minutes(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_upsert_room_incident(
    p_id UUID DEFAULT NULL,
    p_sesi_id TEXT DEFAULT '',
    p_ruang_id TEXT DEFAULT '',
    p_category TEXT DEFAULT 'LAINNYA',
    p_severity TEXT DEFAULT 'RINGAN',
    p_affected_id_siswa TEXT DEFAULT NULL,
    p_description TEXT DEFAULT '',
    p_resolution TEXT DEFAULT '',
    p_expected_version INT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid       UUID := auth.uid();
    v_role      TEXT := public.current_app_role();
    v_sid_raw   TEXT := NULLIF(btrim(COALESCE(auth.jwt() ->> 'sid', '')), '');
    v_sid       UUID := CASE WHEN v_sid_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_sid_raw::uuid ELSE NULL END;
    v_sesi_id   TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id  TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_scope_key TEXT;
    v_cat       TEXT := upper(btrim(COALESCE(p_category, 'LAINNYA')));
    v_sev       TEXT := upper(btrim(COALESCE(p_severity, 'RINGAN')));
    v_desc      TEXT := left(btrim(COALESCE(p_description, '')), 2000);
    v_res       TEXT := left(btrim(COALESCE(p_resolution, '')), 1000);
    v_stu       TEXT := NULLIF(btrim(COALESCE(p_affected_id_siswa, '')), '');
    v_existing  public.exam_room_incidents%ROWTYPE;
    v_saved     public.exam_room_incidents%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_desc = '' THEN
        RAISE EXCEPTION 'Deskripsi kejadian wajib diisi.' USING ERRCODE = '22023';
    END IF;
    IF v_cat NOT IN ('TEKNIS_PERANGKAT', 'JARINGAN', 'PESERTA_TERLAMBAT', 'KETERTIBAN', 'KOREKSI_SOAL', 'LAINNYA') THEN
        RAISE EXCEPTION 'Kategori kejadian tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF v_sev NOT IN ('INFO', 'RINGAN', 'SEDANG', 'BERAT') THEN
        RAISE EXCEPTION 'Tingkat kejadian tidak valid.' USING ERRCODE = '22023';
    END IF;

    v_scope_key := public.resolve_room_scope_key(v_ruang_id);
    IF v_scope_key IS NULL THEN
        RAISE EXCEPTION 'Ruang ujian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    IF p_id IS NOT NULL THEN
        SELECT * INTO v_existing FROM public.exam_room_incidents i WHERE i.id = p_id AND i.archived_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Catatan kejadian tidak ditemukan.' USING ERRCODE = 'P0002';
        END IF;
        IF v_existing.sesi_id <> v_sesi_id OR v_existing.room_scope_key <> v_scope_key THEN
            RAISE EXCEPTION 'Kejadian tidak sesuai dengan ruang/sesi target.' USING ERRCODE = '42501';
        END IF;
        IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Catatan kejadian telah diperbarui operator lain.' USING ERRCODE = '40001';
        END IF;
        UPDATE public.exam_room_incidents
        SET category = v_cat,
            severity = v_sev,
            affected_id_siswa = v_stu,
            description = v_desc,
            resolution = v_res,
            version = version + 1,
            updated_by_user_id = v_uid,
            updated_by_session_id = v_sid,
            updated_by_role = v_role
        WHERE id = p_id
        RETURNING * INTO v_saved;
    ELSE
        INSERT INTO public.exam_room_incidents (
            sesi_id, room_scope_key, ruang_id, category, severity, affected_id_siswa, description, resolution,
            version, created_by_user_id, created_by_session_id, created_by_role, updated_by_user_id, updated_by_session_id, updated_by_role
        )
        VALUES (
            v_sesi_id, v_scope_key, v_ruang_id, v_cat, v_sev, v_stu, v_desc, v_res,
            1, v_uid, v_sid, v_role, v_uid, v_sid, v_role
        )
        RETURNING * INTO v_saved;
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'incident', jsonb_build_object(
            'id', v_saved.id,
            'sesi_id', v_saved.sesi_id,
            'room_scope_key', v_saved.room_scope_key,
            'ruang_id', v_saved.ruang_id,
            'category', v_saved.category,
            'severity', v_saved.severity,
            'occurred_at', v_saved.occurred_at,
            'affected_id_siswa', v_saved.affected_id_siswa,
            'description', v_saved.description,
            'resolution', v_saved.resolution,
            'version', v_saved.version,
            'updated_at', v_saved.updated_at
        ),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_upsert_room_incident(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_upsert_room_incident(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_archive_room_incident(
    p_id UUID,
    p_expected_version INT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid      UUID := auth.uid();
    v_role     TEXT := public.current_app_role();
    v_existing public.exam_room_incidents%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_existing FROM public.exam_room_incidents i WHERE i.id = p_id AND i.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Catatan kejadian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_existing.sesi_id, COALESCE(v_existing.ruang_id, '')) THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
        RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Catatan kejadian telah diubah sesi lain.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.exam_room_incidents
    SET archived_at = now(),
        version = version + 1,
        updated_by_user_id = v_uid,
        updated_by_role = v_role
    WHERE id = p_id;

    RETURN jsonb_build_object('ok', TRUE, 'id', p_id, 'archived', TRUE, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_archive_room_incident(UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_archive_room_incident(UUID, INT) TO authenticated;

-- ============================================================================
-- 9. FD-SIS-05: Strict Practice-Only Post-Submission Review
-- ============================================================================
ALTER TABLE public.question_packages
    ADD COLUMN IF NOT EXISTS allow_practice_review BOOLEAN NOT NULL DEFAULT FALSE;

-- Never GRANT direct SELECT on questions.pembahasan to authenticated/anon; expose only to staff via
-- rpc_admin_list_questions and to eligible students strictly via rpc_get_student_practice_review.
ALTER TABLE public.questions
    ADD COLUMN IF NOT EXISTS pembahasan TEXT NOT NULL DEFAULT '';

CREATE OR REPLACE FUNCTION public.rpc_get_student_practice_review(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_id_siswa       TEXT;
    v_ea             public.exam_attempts%ROWTYPE;
    v_pkg            public.question_packages%ROWTYPE;
    v_res            public.exam_results%ROWTYPE;
    v_pkg_in_official BOOLEAN := FALSE;
    v_items          JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_id_siswa := public.current_student_id();
    IF v_id_siswa IS NULL OR public.current_app_role() <> 'SISWA' THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat melihat ulasan latihan.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id
      AND ea.id_siswa = v_id_siswa
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Percobaan tidak ditemukan atau bukan milik akun Anda.' USING ERRCODE = 'P0002';
    END IF;

    IF v_ea.mode <> 'PRACTICE' THEN
        RAISE EXCEPTION 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN: Pembahasan dilarang untuk ujian resmi (OFFICIAL).'
            USING ERRCODE = '42501';
    END IF;
    IF v_ea.status <> 'SUBMITTED' THEN
        RAISE EXCEPTION 'Ulasan hanya tersedia setelah latihan dikumpulkan (SUBMITTED).' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_ea.paket_id
      AND qp.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND OR v_pkg.allow_practice_review IS NOT TRUE THEN
        RAISE EXCEPTION 'PRACTICE_REVIEW_DISABLED: Guru/Admin belum mengaktifkan ulasan pembahasan pada paket latihan ini.'
            USING ERRCODE = '42501';
    END IF;

    -- Guard 1: Package itself is scheduled or linked to any non-archived DRAFT/AKTIF official exam session
    SELECT EXISTS (
        SELECT 1
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        WHERE ep.paket_id = v_ea.paket_id
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND es.archived_at IS NULL
          AND es.status IN ('DRAFT', 'AKTIF')
    ) INTO v_pkg_in_official;

    IF v_pkg_in_official THEN
        RAISE EXCEPTION 'OFFICIAL_EXAM_REUSE_BLOCKED: Paket ini terhubung ke jadwal ujian resmi aktif/mendatang sehingga ulasan dikunci demi kerahasiaan.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_res
    FROM public.exam_results er
    WHERE er.attempt_id = v_ea.id
      AND er.archived_at IS NULL
    LIMIT 1;

    WITH official_item_hashes AS (
        SELECT DISTINCT md5(regexp_replace(lower(btrim(oq.pertanyaan_html)), '\s+', ' ', 'g')) AS stem_md5
        FROM public.questions oq
        JOIN public.question_packages oqp ON oqp.paket_id = oq.paket_id
        WHERE oq.archived_at IS NULL
          AND oq.status = 'AKTIF'
          AND oqp.archived_at IS NULL
          AND oqp.status = 'AKTIF'
          AND oq.paket_id <> v_ea.paket_id
          AND (
              oqp.mode_default = 'OFFICIAL'
              OR EXISTS (
                  SELECT 1
                  FROM public.exam_participants ep
                  JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
                  WHERE ep.paket_id = oq.paket_id
                    AND ep.archived_at IS NULL
                    AND es.archived_at IS NULL
                    AND es.status IN ('DRAFT', 'AKTIF')
              )
          )
    )
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id_soal', q.id_soal,
                'urutan', q.urutan,
                'jenis_soal', q.jenis_soal,
                'pertanyaan_html', q.pertanyaan_html,
                'opsi_a', q.opsi_a,
                'opsi_b', q.opsi_b,
                'opsi_c', q.opsi_c,
                'opsi_d', q.opsi_d,
                'opsi_e', q.opsi_e,
                'media_keys', q.media_keys,
                'poin', q.poin,
                'student_answer', public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
                'item_status', sc.o_status,
                'earned_points', sc.o_earned,
                'reused_in_official_exam', reused.is_reused,
                'kunci_jawaban', CASE WHEN reused.is_reused THEN NULL ELSE public.normalize_answer_key(q.jenis_soal, q.kunci_jawaban) END,
                'pembahasan', CASE WHEN reused.is_reused THEN NULL ELSE NULLIF(btrim(q.pembahasan), '') END,
                'redacted_reason', CASE WHEN reused.is_reused THEN 'SHARED_WITH_OFFICIAL_EXAM' ELSE NULL END
            )
            ORDER BY q.urutan, q.id_soal
        ),
        '[]'::jsonb
    )
    INTO v_items
    FROM public.questions q
    LEFT JOIN public.exam_answers a
      ON a.attempt_id = v_ea.id
     AND a.id_soal = q.id_soal
    CROSS JOIN LATERAL public._sl5_score_item(
        q.jenis_soal,
        q.kunci_jawaban,
        q.poin,
        public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
        public._sl5_question_bonus_active(q.id)
    ) AS sc
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM official_item_hashes oh
            WHERE oh.stem_md5 = md5(regexp_replace(lower(btrim(q.pertanyaan_html)), '\s+', ' ', 'g'))
        ) AS is_reused
    ) AS reused
    WHERE q.paket_id = v_ea.paket_id
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'paket_id', v_pkg.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', v_pkg.mapel,
        'nilai', v_res.nilai,
        'jumlah_benar', v_res.jumlah_benar,
        'jumlah_salah', v_res.jumlah_salah,
        'tidak_dijawab', v_res.tidak_dijawab,
        'submitted_at', v_ea.submitted_at,
        'items', v_items,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_student_practice_review(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_student_practice_review(UUID) TO authenticated;

-- ============================================================================
-- 10. FD-ADM-04: Bounded Audit Indexes & Keyset-Paginated Unified Audit Explorer
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_activity_logs_created_id_desc
    ON public.activity_logs (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_violation_logs_created_id_desc
    ON public.violation_logs (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_auth_session_audit_logs_created_id_desc
    ON auth.session_audit_logs (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_operational_action_audit_created_id_desc
    ON public.operational_action_audit (created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION public.rpc_admin_list_audit_logs(
    p_category TEXT DEFAULT 'all',
    p_from TIMESTAMPTZ DEFAULT NULL,
    p_to TIMESTAMPTZ DEFAULT NULL,
    p_role TEXT DEFAULT NULL,
    p_action TEXT DEFAULT NULL,
    p_actor TEXT DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_cursor_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_limit INT DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET jit = off
AS $$
DECLARE
    v_cat    TEXT := lower(btrim(COALESCE(p_category, 'all')));
    v_role   TEXT := NULLIF(upper(btrim(COALESCE(p_role, ''))), '');
    v_action TEXT := lower(btrim(COALESCE(p_action, '')));
    v_actor  TEXT := lower(btrim(COALESCE(p_actor, '')));
    v_search TEXT := lower(btrim(COALESCE(p_search, '')));
    v_limit  INT := GREATEST(1, LEAST(200, COALESCE(p_limit, 100)));
    v_items  JSONB := '[]'::jsonb;
    v_more   BOOLEAN := FALSE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: eksplorasi log audit lengkap hanya untuk Administrator aktif.'
            USING ERRCODE = '42501';
    END IF;

    IF v_cat NOT IN ('all', 'activity', 'violation', 'session', 'operational') THEN
        v_cat := 'all';
    END IF;

    WITH combined AS (
        SELECT
            al.id,
            'activity'::text AS category,
            al.created_at,
            al.aktivitas AS action_name,
            COALESCE(ur.role, 'SISTEM') AS actor_role,
            COALESCE(NULLIF(al.nama, ''), NULLIF(al.id_siswa, ''), COALESCE(al.actor_user_id::text, 'SISTEM')) AS actor_label,
            al.actor_user_id,
            NULL::uuid AS actor_session_id,
            al.sesi_id,
            al.paket_id,
            al.id_siswa,
            al.kelas,
            al.mapel,
            al.ruang_id,
            al.keterangan AS summary,
            COALESCE(al.ip, '') AS ip_address,
            (COALESCE(ur.role, '') = 'ADMIN') AS shared_admin_notice
        FROM public.activity_logs al
        LEFT JOIN public.user_roles ur ON ur.user_id = al.actor_user_id
        WHERE v_cat IN ('all', 'activity')
          AND (p_from IS NULL OR al.created_at >= p_from)
          AND (p_to IS NULL OR al.created_at <= p_to)

        UNION ALL

        SELECT
            vl.id,
            'violation'::text AS category,
            vl.created_at,
            vl.jenis || ' (' || vl.tingkat || ')' AS action_name,
            vl.actor_role,
            vl.nama AS actor_label,
            vl.actor_user_id,
            NULL::uuid AS actor_session_id,
            vl.sesi_id,
            vl.paket_id,
            vl.id_siswa,
            vl.kelas,
            vl.mapel,
            vl.ruang_id,
            btrim(vl.keterangan || CASE WHEN vl.tindakan <> '' THEN ' | Tindakan: ' || vl.tindakan ELSE '' END) AS summary,
            ''::text AS ip_address,
            (vl.actor_role = 'ADMIN') AS shared_admin_notice
        FROM public.violation_logs vl
        WHERE v_cat IN ('all', 'violation')
          AND (p_from IS NULL OR vl.created_at >= p_from)
          AND (p_to IS NULL OR vl.created_at <= p_to)

        UNION ALL

        SELECT
            sa.id,
            'session'::text AS category,
            sa.created_at,
            sa.event_type AS action_name,
            COALESCE(ur.role, 'AUTH') AS actor_role,
            COALESCE(ur.linked_entity_id, sa.user_id::text, sa.actor_user_id::text, 'AUTH') AS actor_label,
            COALESCE(sa.actor_user_id, sa.user_id) AS actor_user_id,
            sa.session_id AS actor_session_id,
            NULL::text AS sesi_id,
            NULL::text AS paket_id,
            NULL::text AS id_siswa,
            NULL::text AS kelas,
            NULL::text AS mapel,
            NULL::text AS ruang_id,
            btrim(COALESCE(sa.client_type, '') || CASE WHEN sa.reason <> '' THEN ' | ' || sa.reason ELSE '' END) AS summary,
            COALESCE(sa.ip_address, '') AS ip_address,
            (COALESCE(ur.role, '') = 'ADMIN') AS shared_admin_notice
        FROM auth.session_audit_logs sa
        LEFT JOIN public.user_roles ur ON ur.user_id = COALESCE(sa.actor_user_id, sa.user_id)
        WHERE v_cat IN ('all', 'session')
          AND (p_from IS NULL OR sa.created_at >= p_from)
          AND (p_to IS NULL OR sa.created_at <= p_to)

        UNION ALL

        SELECT
            oa.id,
            'operational'::text AS category,
            oa.created_at,
            oa.action_name || ' [' || oa.verification_status || ']' AS action_name,
            oa.actor_role,
            COALESCE(oa.actor_entity_id, oa.actor_user_id::text) AS actor_label,
            oa.actor_user_id,
            oa.actor_session_id,
            NULL::text AS sesi_id,
            NULL::text AS paket_id,
            NULL::text AS id_siswa,
            NULL::text AS kelas,
            NULL::text AS mapel,
            NULL::text AS ruang_id,
            oa.target_resource || COALESCE(' (' || oa.target_id || ')', '') AS summary,
            ''::text AS ip_address,
            (oa.actor_role = 'ADMIN') AS shared_admin_notice
        FROM public.operational_action_audit oa
        WHERE v_cat IN ('all', 'operational')
          AND (p_from IS NULL OR oa.created_at >= p_from)
          AND (p_to IS NULL OR oa.created_at <= p_to)
    ),
    filtered AS (
        SELECT c.*
        FROM combined c
        WHERE (v_role IS NULL OR v_role = 'ALL' OR c.actor_role = v_role)
          AND (v_action = '' OR position(v_action IN lower(c.action_name)) > 0)
          AND (
              v_actor = ''
              OR position(v_actor IN lower(c.actor_label)) > 0
              OR position(v_actor IN lower(COALESCE(c.actor_user_id::text, ''))) > 0
              OR position(v_actor IN lower(COALESCE(c.actor_session_id::text, ''))) > 0
          )
          AND (
              v_search = ''
              OR position(v_search IN lower(c.action_name)) > 0
              OR position(v_search IN lower(c.actor_label)) > 0
              OR position(v_search IN lower(COALESCE(c.summary, ''))) > 0
              OR position(v_search IN lower(COALESCE(c.sesi_id, ''))) > 0
              OR position(v_search IN lower(COALESCE(c.paket_id, ''))) > 0
              OR position(v_search IN lower(COALESCE(c.id_siswa, ''))) > 0
          )
    ),
    paged_probe AS (
        SELECT f.*
        FROM filtered f
        WHERE (
            p_cursor_at IS NULL
            OR f.created_at < p_cursor_at
            OR (f.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND f.id < p_cursor_id)
        )
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT v_limit + 1
    ),
    paged AS (
        SELECT * FROM paged_probe ORDER BY created_at DESC, id DESC LIMIT v_limit
    )
    SELECT
        ((SELECT count(*) FROM paged_probe) > v_limit),
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', p.id,
                        'category', p.category,
                        'created_at', p.created_at,
                        'action_name', p.action_name,
                        'actor_role', p.actor_role,
                        'actor_label', p.actor_label,
                        'actor_user_id', p.actor_user_id,
                        'actor_session_id', p.actor_session_id,
                        'sesi_id', p.sesi_id,
                        'paket_id', p.paket_id,
                        'id_siswa', p.id_siswa,
                        'kelas', p.kelas,
                        'mapel', p.mapel,
                        'ruang_id', p.ruang_id,
                        'summary', p.summary,
                        'ip_address', NULLIF(p.ip_address, ''),
                        'shared_admin_notice', p.shared_admin_notice
                    )
                    ORDER BY p.created_at DESC, p.id DESC
                )
                FROM paged p
            ),
            '[]'::jsonb
        )
      INTO v_more, v_items;

    RETURN jsonb_build_object(
        'items', v_items,
        'has_more', COALESCE(v_more, FALSE),
        'next_cursor_at', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'created_at') ELSE NULL END,
        'next_cursor_id', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'id') ELSE NULL END,
        'limit', v_limit,
        'shared_admin_attribution_policy', 'SHARED_ADMIN_ACCOUNT_RECORDS_ACCOUNT_AND_SESSION_ONLY',
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_audit_logs(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_audit_logs(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT) TO authenticated;
