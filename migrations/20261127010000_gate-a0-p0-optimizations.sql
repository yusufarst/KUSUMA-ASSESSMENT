-- MAS V4 — Migration 20: Gate A0 P0 Production Recovery Optimizations
-- Fixes P0-1, P0-2, P0-3, P0-4 root causes:
-- 1. Covering & functional indexes eliminating high seq_scan on rooms, proctors, students, and participants
-- 2. Set-based RLS policies eliminating per-row PL/pgSQL helper calls on students, rooms, packages, attempts, violation_states
-- 3. P0-1: `rpc_prepare_login_attempt` combining distributed rate-limit CHECK + identifier lookup in 1 DB hop (service-only)
-- 4. P0-2: `rpc_get_proctor_room_snapshot` replacing 9 parallel proctor queries with 1 room-scoped RPC
-- 5. P0-3: `rpc_authorize_exam_media_read` + optimized `can_read_exam_media_object` distinguishing disabled vs denied cleanly
-- 6. P0-4: Safe idempotent initial-handshake retry inside `rpc_start_official_exam` (<= 120s, 0 answers, 0 violations)

-- ============================================================================
-- 1. Targeted Indexes for Auth Lookup, Physical-Room Joins & Proctor Snapshot
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_m20_rooms_phys_period_active
    ON public.rooms (physical_room_id, period_id, ruang_id)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m20_exam_participants_sesi_ruang_active
    ON public.exam_participants (sesi_id, ruang_id, id_siswa, paket_id)
    WHERE status = 'AKTIF' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m20_exam_attempts_mode_sesi_ruang
    ON public.exam_attempts (mode, sesi_id, ruang_id, id_siswa);

CREATE INDEX IF NOT EXISTS idx_m20_proctor_assign_pengawas_sesi_active
    ON public.proctor_session_assignments (id_pengawas, sesi_id, ruang_id)
    WHERE status = 'AKTIF' AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m20_students_lower_username
    ON public.students (lower(btrim(username)));

CREATE INDEX IF NOT EXISTS idx_m20_students_lower_id_siswa
    ON public.students (lower(btrim(id_siswa)));

CREATE INDEX IF NOT EXISTS idx_m20_students_lower_nis
    ON public.students (lower(btrim(nis)))
    WHERE nis IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_m20_proctors_lower_username
    ON public.proctors (lower(btrim(username)));

CREATE INDEX IF NOT EXISTS idx_m20_proctors_lower_nip
    ON public.proctors (lower(btrim(staff_nip)))
    WHERE staff_nip IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_m20_proctors_auth_user_active
    ON public.proctors (auth_user_id)
    WHERE status = 'AKTIF' AND auth_user_id IS NOT NULL;

-- ============================================================================
-- 2. Set-Based RLS Policies (Eliminate Row-by-Row Helper Scans on Load)
-- ============================================================================
DROP POLICY IF EXISTS rooms_select_policy ON public.rooms;
CREATE POLICY rooms_select_policy ON public.rooms
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (SELECT public.is_proctor())
                OR (
                    (SELECT public.is_student())
                    AND EXISTS (
                        SELECT 1
                        FROM public.exam_participants ep
                        JOIN public.rooms r_ep
                          ON r_ep.ruang_id = ep.ruang_id
                         AND r_ep.archived_at IS NULL
                        WHERE ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
                          AND (
                              r_ep.ruang_id = rooms.ruang_id
                              OR (
                                  r_ep.physical_room_id IS NOT NULL
                                  AND r_ep.physical_room_id = rooms.physical_room_id
                                  AND COALESCE(r_ep.period_id, '') = COALESCE(rooms.period_id, '')
                              )
                          )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS question_packages_select_policy ON public.question_packages;
CREATE POLICY question_packages_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                ((SELECT public.is_student()) AND public.student_can_access_package(paket_id))
                OR (
                    (SELECT public.is_proctor())
                    AND (
                        EXISTS (
                            SELECT 1
                            FROM public.practice_proctor_assignments ppa
                            WHERE ppa.id_pengawas = (SELECT public.current_proctor_id())
                              AND ppa.paket_id = question_packages.paket_id
                              AND ppa.status = 'AKTIF'
                              AND ppa.archived_at IS NULL
                        )
                        OR EXISTS (
                            SELECT 1
                            FROM public.exam_participants ep
                            JOIN public.rooms r_ep
                              ON r_ep.ruang_id = ep.ruang_id
                             AND r_ep.archived_at IS NULL
                            JOIN public.proctor_session_assignments psa
                              ON psa.sesi_id = ep.sesi_id
                             AND psa.id_pengawas = (SELECT public.current_proctor_id())
                             AND psa.status = 'AKTIF'
                             AND psa.archived_at IS NULL
                            JOIN public.rooms r_psa
                              ON r_psa.ruang_id = psa.ruang_id
                             AND r_psa.archived_at IS NULL
                            WHERE ep.paket_id = question_packages.paket_id
                              AND ep.archived_at IS NULL
                              AND (
                                  r_psa.ruang_id = r_ep.ruang_id
                                  OR (
                                      r_psa.physical_room_id IS NOT NULL
                                      AND r_psa.physical_room_id = r_ep.physical_room_id
                                      AND COALESCE(r_psa.period_id, '') = COALESCE(r_ep.period_id, '')
                                  )
                              )
                        )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS students_select_policy ON public.students;
CREATE POLICY students_select_policy ON public.students
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND auth_user_id = (SELECT auth.uid())
        )
        OR (
            (SELECT public.is_proctor())
            AND (
                EXISTS (
                    SELECT 1
                    FROM public.exam_participants ep
                    JOIN public.exam_sessions es
                      ON es.sesi_id = ep.sesi_id
                     AND es.archived_at IS NULL
                    JOIN public.rooms r_ep
                      ON r_ep.ruang_id = ep.ruang_id
                     AND r_ep.archived_at IS NULL
                    JOIN public.proctor_session_assignments psa
                      ON psa.sesi_id = ep.sesi_id
                     AND psa.id_pengawas = (SELECT public.current_proctor_id())
                     AND psa.status = 'AKTIF'
                     AND psa.archived_at IS NULL
                    JOIN public.rooms r_psa
                      ON r_psa.ruang_id = psa.ruang_id
                     AND r_psa.archived_at IS NULL
                    WHERE ep.id_siswa = students.id_siswa
                      AND ep.status = 'AKTIF'
                      AND ep.archived_at IS NULL
                      AND (
                          r_psa.ruang_id = r_ep.ruang_id
                          OR (
                              r_psa.physical_room_id IS NOT NULL
                              AND r_psa.physical_room_id = r_ep.physical_room_id
                              AND COALESCE(r_psa.period_id, '') = COALESCE(r_ep.period_id, '')
                          )
                      )
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.practice_package_assignments pkg
                    JOIN public.question_packages qp
                      ON qp.paket_id = pkg.paket_id
                     AND qp.archived_at IS NULL
                    JOIN public.practice_proctor_assignments ppa
                      ON ppa.paket_id = pkg.paket_id
                     AND ppa.id_pengawas = (SELECT public.current_proctor_id())
                     AND ppa.status = 'AKTIF'
                     AND ppa.archived_at IS NULL
                    WHERE pkg.id_siswa = students.id_siswa
                      AND pkg.status = 'AKTIF'
                      AND pkg.archived_at IS NULL
                      AND (
                          upper(btrim(ppa.kelas)) = 'SEMUA'
                          OR btrim(ppa.kelas) = btrim(COALESCE(students.kelas, ''))
                      )
                )
            )
        )
    );

DROP POLICY IF EXISTS exam_attempts_select_policy ON public.exam_attempts;
CREATE POLICY exam_attempts_select_policy ON public.exam_attempts
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
        )
        OR (
            (SELECT public.is_proctor())
            AND (
                (
                    exam_attempts.mode = 'OFFICIAL'
                    AND EXISTS (
                        SELECT 1
                        FROM public.proctor_session_assignments psa
                        JOIN public.exam_sessions es
                          ON es.sesi_id = psa.sesi_id
                         AND es.archived_at IS NULL
                        JOIN public.rooms r_psa
                          ON r_psa.ruang_id = psa.ruang_id
                         AND r_psa.archived_at IS NULL
                        JOIN public.rooms r_att
                          ON r_att.ruang_id = exam_attempts.ruang_id
                         AND r_att.archived_at IS NULL
                        WHERE psa.id_pengawas = (SELECT public.current_proctor_id())
                          AND psa.sesi_id = exam_attempts.sesi_id
                          AND psa.status = 'AKTIF'
                          AND psa.archived_at IS NULL
                          AND (
                              r_psa.ruang_id = r_att.ruang_id
                              OR (
                                  r_psa.physical_room_id IS NOT NULL
                                  AND r_psa.physical_room_id = r_att.physical_room_id
                                  AND COALESCE(r_psa.period_id, '') = COALESCE(r_att.period_id, '')
                              )
                          )
                    )
                )
                OR (
                    exam_attempts.mode = 'PRACTICE'
                    AND EXISTS (
                        SELECT 1
                        FROM public.students s
                        JOIN public.question_packages qp
                          ON qp.paket_id = exam_attempts.paket_id
                         AND qp.archived_at IS NULL
                        JOIN public.practice_proctor_assignments ppa
                          ON ppa.paket_id = exam_attempts.paket_id
                         AND ppa.id_pengawas = (SELECT public.current_proctor_id())
                         AND ppa.status = 'AKTIF'
                         AND ppa.archived_at IS NULL
                        WHERE s.id_siswa = exam_attempts.id_siswa
                          AND (
                              upper(btrim(ppa.kelas)) = 'SEMUA'
                              OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
                          )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS violation_states_select_policy ON public.violation_states;
CREATE POLICY violation_states_select_policy ON public.violation_states
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.id = violation_states.attempt_id
                  AND ea.id_siswa = (SELECT public.current_student_id())
            )
        )
        OR (
            (SELECT public.is_proctor())
            AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.id = violation_states.attempt_id
                  AND (
                      (
                          ea.mode = 'OFFICIAL'
                          AND EXISTS (
                              SELECT 1
                              FROM public.proctor_session_assignments psa
                              JOIN public.exam_sessions es
                                ON es.sesi_id = psa.sesi_id
                               AND es.archived_at IS NULL
                              JOIN public.rooms r_psa
                                ON r_psa.ruang_id = psa.ruang_id
                               AND r_psa.archived_at IS NULL
                              JOIN public.rooms r_att
                                ON r_att.ruang_id = ea.ruang_id
                               AND r_att.archived_at IS NULL
                              WHERE psa.id_pengawas = (SELECT public.current_proctor_id())
                                AND psa.sesi_id = ea.sesi_id
                                AND psa.status = 'AKTIF'
                                AND psa.archived_at IS NULL
                                AND (
                                    r_psa.ruang_id = r_att.ruang_id
                                    OR (
                                        r_psa.physical_room_id IS NOT NULL
                                        AND r_psa.physical_room_id = r_att.physical_room_id
                                        AND COALESCE(r_psa.period_id, '') = COALESCE(r_att.period_id, '')
                                    )
                                )
                          )
                      )
                      OR (
                          ea.mode = 'PRACTICE'
                          AND EXISTS (
                              SELECT 1
                              FROM public.students s
                              JOIN public.question_packages qp
                                ON qp.paket_id = ea.paket_id
                               AND qp.archived_at IS NULL
                              JOIN public.practice_proctor_assignments ppa
                                ON ppa.paket_id = ea.paket_id
                               AND ppa.id_pengawas = (SELECT public.current_proctor_id())
                               AND ppa.status = 'AKTIF'
                               AND ppa.archived_at IS NULL
                              WHERE s.id_siswa = ea.id_siswa
                                AND (
                                    upper(btrim(ppa.kelas)) = 'SEMUA'
                                    OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
                                )
                          )
                      )
                  )
            )
        )
    );

-- ============================================================================
-- 3. P0-1: Single-Hop Service-Only Login Prepare RPC (Rate-Limit CHECK + Lookup)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_prepare_login_attempt(
    p_identifier TEXT,
    p_role_hint TEXT DEFAULT NULL,
    p_ident_key TEXT DEFAULT NULL,
    p_ip_key TEXT DEFAULT NULL,
    p_ident_max_failures INT DEFAULT 5,
    p_ip_max_failures INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now         TIMESTAMPTZ := now();
    v_blocked     BOOLEAN := FALSE;
    v_retry_sec   INT := 0;
    v_rec         RECORD;
    v_resolved    JSONB;
BEGIN
    IF public.is_client_jwt_caller() THEN
        RAISE EXCEPTION 'Akses ditolak: persiapan login hanya dapat dijalankan oleh Edge Function service.'
            USING ERRCODE = '42501';
    END IF;

    FOR v_rec IN
        SELECT rl.locked_until
        FROM public.auth_rate_limits rl
        WHERE rl.rate_key IN (
            NULLIF(btrim(COALESCE(p_ident_key, '')), ''),
            NULLIF(btrim(COALESCE(p_ip_key, '')), '')
        )
          AND rl.locked_until IS NOT NULL
          AND rl.locked_until > v_now
    LOOP
        v_blocked := TRUE;
        v_retry_sec := GREATEST(v_retry_sec, CEIL(EXTRACT(EPOCH FROM (v_rec.locked_until - v_now)))::int);
    END LOOP;

    IF v_blocked THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'retry_after_seconds', GREATEST(1, v_retry_sec),
            'resolved', jsonb_build_object('found', FALSE)
        );
    END IF;

    v_resolved := public.rpc_resolve_login_identifier(p_identifier, p_role_hint);

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'retry_after_seconds', 0,
        'resolved', COALESCE(v_resolved, jsonb_build_object('found', FALSE))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_prepare_login_attempt(TEXT, TEXT, TEXT, TEXT, INT, INT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 4. P0-2: Single-RPC Room-Scoped Live Proctor Snapshot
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
AS $$
DECLARE
    v_sesi_id         TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id        TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_is_admin        BOOLEAN := public.is_admin();
    v_proctor_id      TEXT := public.current_proctor_id();
    v_period_id       TEXT := public.current_exam_period_id();
    v_target_rooms    TEXT[];
    v_participants    JSONB := '[]'::jsonb;
    v_attempts        JSONB := '[]'::jsonb;
    v_students        JSONB := '[]'::jsonb;
    v_rooms           JSONB := '[]'::jsonb;
    v_packages        JSONB := '[]'::jsonb;
    v_violation_states JSONB := '[]'::jsonb;
    v_violation_logs  JSONB := '[]'::jsonb;
    v_results         JSONB := '[]'::jsonb;
    v_room_metrics    JSONB := '[]'::jsonb;
BEGIN
    IF NOT (
        v_is_admin
        OR (public.is_proctor() AND public.is_proctor_for_room(v_sesi_id, v_ruang_id))
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan sebagai pengawas untuk sesi dan ruang ini.'
            USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(array_agg(DISTINCT r2.ruang_id), ARRAY[v_ruang_id]::text[])
      INTO v_target_rooms
    FROM public.rooms r1
    JOIN public.rooms r2
      ON r2.archived_at IS NULL
     AND (
         r2.ruang_id = r1.ruang_id
         OR (
             r1.physical_room_id IS NOT NULL
             AND r2.physical_room_id = r1.physical_room_id
             AND COALESCE(r2.period_id, '') = COALESCE(r1.period_id, '')
         )
     )
    WHERE r1.ruang_id = v_ruang_id
      AND r1.archived_at IS NULL;

    IF v_target_rooms IS NULL OR array_length(v_target_rooms, 1) IS NULL THEN
        v_target_rooms := ARRAY[v_ruang_id]::text[];
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'peserta_id', ep.peserta_id,
        'sesi_id', ep.sesi_id,
        'id_siswa', ep.id_siswa,
        'paket_id', ep.paket_id,
        'mapel', ep.mapel,
        'ruang_id', ep.ruang_id,
        'status', ep.status,
        'pilihan_status', ep.pilihan_status,
        'period_id', ep.period_id
    )), '[]'::jsonb)
      INTO v_participants
    FROM public.exam_participants ep
    WHERE ep.sesi_id = v_sesi_id
      AND ep.ruang_id = ANY(v_target_rooms)
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', ea.id,
        'attempt_code', ea.attempt_code,
        'mode', ea.mode,
        'sesi_id', ea.sesi_id,
        'paket_id', ea.paket_id,
        'id_siswa', ea.id_siswa,
        'ruang_id', ea.ruang_id,
        'status', ea.status,
        'first_login_at', ea.first_login_at,
        'started_at', ea.started_at,
        'deadline_at', ea.deadline_at,
        'submitted_at', ea.submitted_at,
        'reset_count', ea.reset_count,
        'answer_reset_at', ea.answer_reset_at,
        'updated_at', ea.updated_at,
        'period_id', ea.period_id
    )), '[]'::jsonb)
      INTO v_attempts
    FROM public.exam_attempts ea
    WHERE ea.mode = 'OFFICIAL'
      AND ea.sesi_id = v_sesi_id
      AND ea.ruang_id = ANY(v_target_rooms)
      AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id_siswa', st.id_siswa,
        'nis', st.nis,
        'nama', st.nama,
        'kelas', st.kelas,
        'status', st.status
    )), '[]'::jsonb)
      INTO v_students
    FROM public.students st
    WHERE st.id_siswa IN (
        SELECT DISTINCT ep.id_siswa
        FROM public.exam_participants ep
        WHERE ep.sesi_id = v_sesi_id
          AND ep.ruang_id = ANY(v_target_rooms)
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
    );

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'ruang_id', rm.ruang_id,
        'nama_ruang', rm.nama_ruang,
        'kapasitas', rm.kapasitas,
        'status', rm.status,
        'physical_room_id', rm.physical_room_id,
        'nama_ruang_fisik', rm.nama_ruang_fisik,
        'group_slot', rm.group_slot
    )), '[]'::jsonb)
      INTO v_rooms
    FROM public.rooms rm
    WHERE rm.ruang_id = ANY(v_target_rooms)
      AND rm.archived_at IS NULL;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'paket_id', qp.paket_id,
        'nama_paket', qp.nama_paket,
        'mapel', qp.mapel,
        'durasi_menit', qp.durasi_menit,
        'status', qp.status,
        'period_id', qp.period_id
    )), '[]'::jsonb)
      INTO v_packages
    FROM public.question_packages qp
    WHERE qp.archived_at IS NULL
      AND (v_period_id IS NULL OR qp.period_id IS NULL OR qp.period_id = v_period_id)
      AND qp.paket_id IN (
          SELECT DISTINCT ep.paket_id
          FROM public.exam_participants ep
          WHERE ep.sesi_id = v_sesi_id
            AND ep.ruang_id = ANY(v_target_rooms)
            AND ep.status = 'AKTIF'
            AND ep.archived_at IS NULL
      );

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'attempt_id', vs.attempt_id,
        'violation_count', vs.violation_count,
        'violation_tokens_used', vs.violation_tokens_used,
        'reentry_tokens_used', vs.reentry_tokens_used,
        'token_purpose', vs.token_purpose,
        'token_expires_at', vs.token_expires_at,
        'pending_grace_until', vs.pending_grace_until,
        'pending_reason', vs.pending_reason,
        'is_blocked', vs.is_blocked,
        'is_stopped', vs.is_stopped,
        'last_heartbeat_at', vs.last_heartbeat_at,
        'last_violation_reason', vs.last_violation_reason,
        'updated_at', vs.updated_at
    )), '[]'::jsonb)
      INTO v_violation_states
    FROM public.violation_states vs
    WHERE vs.attempt_id IN (
        SELECT ea.id
        FROM public.exam_attempts ea
        WHERE ea.mode = 'OFFICIAL'
          AND ea.sesi_id = v_sesi_id
          AND ea.ruang_id = ANY(v_target_rooms)
          AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id)
    );

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id_pelanggaran', vl.id_pelanggaran,
        'attempt_id', vl.attempt_id,
        'sesi_id', vl.sesi_id,
        'paket_id', vl.paket_id,
        'id_siswa', vl.id_siswa,
        'jenis', vl.jenis,
        'tingkat', vl.tingkat,
        'keterangan', vl.keterangan,
        'tindakan', vl.tindakan,
        'actor_role', vl.actor_role,
        'created_at', vl.created_at,
        'period_id', vl.period_id
    ) ORDER BY vl.created_at DESC), '[]'::jsonb)
      INTO v_violation_logs
    FROM public.violation_logs vl
    WHERE vl.sesi_id = v_sesi_id
      AND vl.ruang_id = ANY(v_target_rooms)
      AND (v_period_id IS NULL OR vl.period_id IS NULL OR vl.period_id = v_period_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id_hasil', er.id_hasil,
        'attempt_id', er.attempt_id,
        'mode', er.mode,
        'sesi_id', er.sesi_id,
        'paket_id', er.paket_id,
        'id_siswa', er.id_siswa,
        'waktu_mulai', er.waktu_mulai,
        'waktu_selesai', er.waktu_selesai,
        'jumlah_benar', er.jumlah_benar,
        'jumlah_salah', er.jumlah_salah,
        'tidak_dijawab', er.tidak_dijawab,
        'nilai', er.nilai,
        'status', er.status,
        'period_id', er.period_id
    )), '[]'::jsonb)
      INTO v_results
    FROM public.exam_results er
    WHERE er.mode = 'OFFICIAL'
      AND er.sesi_id = v_sesi_id
      AND er.ruang_id = ANY(v_target_rooms)
      AND er.archived_at IS NULL
      AND (v_period_id IS NULL OR er.period_id IS NULL OR er.period_id = v_period_id);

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
          AND (
              v_is_admin
              OR ep.ruang_id IN (
                  SELECT DISTINCT r2.ruang_id
                  FROM public.proctor_session_assignments psa
                  JOIN public.rooms r1
                    ON r1.ruang_id = psa.ruang_id
                   AND r1.archived_at IS NULL
                  JOIN public.rooms r2
                    ON r2.archived_at IS NULL
                   AND (
                       r2.ruang_id = r1.ruang_id
                       OR (
                           r1.physical_room_id IS NOT NULL
                           AND r2.physical_room_id = r1.physical_room_id
                           AND COALESCE(r2.period_id, '') = COALESCE(r1.period_id, '')
                       )
                   )
                  WHERE psa.id_pengawas = v_proctor_id
                    AND psa.sesi_id = v_sesi_id
                    AND psa.status = 'AKTIF'
                    AND psa.archived_at IS NULL
              )
          )
        GROUP BY ep.ruang_id
    ) m;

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
-- 5. P0-3: Single-RPC Unambiguous Exam Media Read Authorization
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_authorize_exam_media_read(
    p_bucket TEXT,
    p_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT;
    v_paket_id TEXT;
    v_enabled  BOOLEAN := FALSE;
    v_allowed  BOOLEAN := FALSE;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM public.school_settings ss
        WHERE ss.key = 'exam_media_storage_enabled'
          AND lower(btrim(ss.value)) = 'true'
    ) INTO v_enabled;

    IF NOT v_enabled THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'STORAGE_DISABLED');
    END IF;

    IF p_bucket <> 'exam-media' OR p_key IS NULL OR v_uid IS NULL THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    IF pg_catalog.split_part(p_key, '/', 1) <> 'packages' THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    v_paket_id := btrim(pg_catalog.split_part(p_key, '/', 2));
    IF v_paket_id = '' OR pg_catalog.split_part(p_key, '/', 3) = '' OR pg_catalog.split_part(p_key, '/', 4) = '' THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    SELECT ur.role
      INTO v_role
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
    LIMIT 1;

    IF v_role IS NULL THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN jsonb_build_object('allowed', TRUE, 'reason', 'OK');
    END IF;

    IF v_role = 'GURU' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_teacher = TRUE
              AND qp.archived_at IS NULL
              AND (
                  qp.owner_staff_id = pr.id_pengawas
                  OR '*' = ANY(pr.assigned_mapel)
                  OR EXISTS (
                      SELECT 1
                      FROM unnest(pr.assigned_mapel) AS m
                      WHERE upper(btrim(m)) = upper(btrim(qp.mapel))
                  )
              )
        ) INTO v_allowed;
        RETURN jsonb_build_object('allowed', v_allowed, 'reason', CASE WHEN v_allowed THEN 'OK' ELSE 'FORBIDDEN' END);
    END IF;

    IF v_role = 'PENGAWAS' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_proctor = TRUE
              AND qp.archived_at IS NULL
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.practice_proctor_assignments ppa
                      WHERE ppa.id_pengawas = pr.id_pengawas
                        AND ppa.paket_id = v_paket_id
                        AND ppa.status = 'AKTIF'
                        AND ppa.archived_at IS NULL
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.exam_participants ep
                      JOIN public.rooms r_ep
                        ON r_ep.ruang_id = ep.ruang_id
                       AND r_ep.status = 'AKTIF'
                       AND r_ep.archived_at IS NULL
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND psa.id_pengawas = pr.id_pengawas
                       AND psa.status = 'AKTIF'
                       AND psa.archived_at IS NULL
                      JOIN public.rooms r_psa
                        ON r_psa.ruang_id = psa.ruang_id
                       AND r_psa.archived_at IS NULL
                      JOIN public.exam_sessions es
                        ON es.sesi_id = psa.sesi_id
                       AND es.status = 'AKTIF'
                       AND es.archived_at IS NULL
                      WHERE ep.paket_id = v_paket_id
                        AND ep.status = 'AKTIF'
                        AND ep.archived_at IS NULL
                        AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        AND (
                            r_psa.ruang_id = r_ep.ruang_id
                            OR (
                                r_psa.physical_room_id IS NOT NULL
                                AND r_psa.physical_room_id = r_ep.physical_room_id
                                AND COALESCE(r_psa.period_id, '') = COALESCE(r_ep.period_id, '')
                            )
                        )
                  )
              )
        ) INTO v_allowed;
        RETURN jsonb_build_object('allowed', v_allowed, 'reason', CASE WHEN v_allowed THEN 'OK' ELSE 'FORBIDDEN' END);
    END IF;

    IF v_role = 'SISWA' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea ON ea.id_siswa = st.id_siswa
            LEFT JOIN public.exam_sessions es ON es.sesi_id = ea.sesi_id
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE st.auth_user_id = v_uid
              AND st.status = 'AKTIF'
              AND st.credential_state <> 'LOCKED'
              AND ea.paket_id = v_paket_id
              AND ea.status = 'IN_PROGRESS'
              AND COALESCE(vs.is_blocked, FALSE) = FALSE
              AND COALESCE(vs.is_stopped, FALSE) = FALSE
              AND (ea.deadline_at IS NULL OR now() <= ea.deadline_at + interval '15 seconds')
              AND (vs.pending_grace_until IS NULL OR now() <= vs.pending_grace_until + interval '3 seconds')
              AND (
                  ea.mode <> 'OFFICIAL'
                  OR (
                      es.sesi_id IS NOT NULL
                      AND es.archived_at IS NULL
                      AND es.status = 'AKTIF'
                      AND now() >= ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta')
                  )
              )
        ) INTO v_allowed;
        RETURN jsonb_build_object('allowed', v_allowed, 'reason', CASE WHEN v_allowed THEN 'OK' ELSE 'FORBIDDEN' END);
    END IF;

    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN');
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_authorize_exam_media_read(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_authorize_exam_media_read(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_read_exam_media_object(
    p_bucket TEXT,
    p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE((public.rpc_authorize_exam_media_read(p_bucket, p_key)->>'allowed')::boolean, FALSE);
$$;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 6. P0-4: Cryptographic Client-Staged Handshake Nonce inside `rpc_start_official_exam`
--    (eliminates false REENTRY_REQUIRED on lost initial HTTP response WITHOUT opening any second-device/tab takeover window)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_session_token TEXT,
    p_continuity_nonce TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa          TEXT := public.current_student_id();
    v_period_id         TEXT := public.current_exam_period_id();
    v_sesi              public.exam_sessions%ROWTYPE;
    v_ep_count          INT := 0;
    v_ep                public.exam_participants%ROWTYPE;
    v_pkg               public.question_packages%ROWTYPE;
    v_ea                public.exam_attempts%ROWTYPE;
    v_vs                public.violation_states%ROWTYPE;
    v_now               TIMESTAMPTZ := now();
    v_official_start    TIMESTAMPTZ;
    v_official_end      TIMESTAMPTZ;
    v_overlap_sesi      TEXT;
    v_reentry_required  BOOLEAN := FALSE;
    v_attempt_code      TEXT;
    v_inserted_id       UUID;
    v_initial_nonce     TEXT := CASE
        WHEN COALESCE(btrim(p_continuity_nonce), '') ~ '^[A-Za-z0-9_-]{32,128}$'
            THEN btrim(p_continuity_nonce)
        ELSE gen_random_uuid()::text
    END;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai ujian' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND status = 'AKTIF'
      AND archived_at IS NULL
      AND (v_period_id IS NULL OR period_id = v_period_id)
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = 'P0002';
    END IF;

    IF upper(btrim(COALESCE(p_session_token, ''))) <> upper(btrim(v_sesi.token)) THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int INTO v_ep_count
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_ep_count = 0 THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    IF v_ep_count > 1 THEN
        RAISE EXCEPTION 'Penempatan peserta ganda/ambigu terdeteksi pada sesi ini. Hubungi Pengawas atau Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.paket_id = btrim(COALESCE(p_paket_id, ''))
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ep.paket_id
      AND status = 'AKTIF'
      AND archived_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => COALESCE(v_sesi.durasi_menit, 90));
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'OFFICIAL'
      AND sesi_id = v_sesi.sesi_id
      AND paket_id = v_ep.paket_id
      AND id_siswa = v_id_siswa
    FOR UPDATE;

    IF NOT FOUND OR v_ea.status = 'NOT_STARTED' THEN
        IF v_now < v_official_start THEN
            RAISE EXCEPTION 'Ujian resmi belum dibuka. Soal hanya dapat dimulai mulai pukul % WIB (%) sesuai jadwal resmi.',
                to_char(v_official_start AT TIME ZONE 'Asia/Jakarta', 'HH24:MI'),
                to_char(v_sesi.tanggal, 'YYYY-MM-DD')
                USING ERRCODE = '42501';
        END IF;

        IF v_now >= v_official_end THEN
            RAISE EXCEPTION 'Waktu jadwal sesi ujian ini telah berakhir (% WIB) sehingga percobaan baru tidak dapat dimulai.',
                to_char(v_official_end AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;

        SELECT ea2.sesi_id INTO v_overlap_sesi
        FROM public.exam_attempts ea2
        WHERE ea2.mode = 'OFFICIAL'
          AND ea2.id_siswa = v_id_siswa
          AND ea2.sesi_id <> v_sesi.sesi_id
          AND ea2.status = 'IN_PROGRESS'
          AND (ea2.deadline_at IS NULL OR ea2.deadline_at > v_now)
        LIMIT 1;

        IF v_overlap_sesi IS NOT NULL THEN
            RAISE EXCEPTION 'Anda masih memiliki ujian resmi lain (%) yang sedang berlangsung. Selesaikan sesi tersebut terlebih dahulu.',
                v_overlap_sesi
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF v_ea.id IS NULL THEN
        v_attempt_code := v_sesi.sesi_id || ':' || v_ep.paket_id || ':' || v_id_siswa;

        INSERT INTO public.exam_attempts (
            attempt_code,
            mode,
            sesi_id,
            paket_id,
            id_siswa,
            ruang_id,
            first_login_at,
            started_at,
            deadline_at,
            continuity_nonce,
            status
        )
        VALUES (
            v_attempt_code,
            'OFFICIAL',
            v_sesi.sesi_id,
            v_ep.paket_id,
            v_id_siswa,
            v_ep.ruang_id,
            v_now,
            v_now,
            v_now + make_interval(mins => v_sesi.durasi_menit),
            v_initial_nonce,
            'IN_PROGRESS'
        )
        ON CONFLICT (sesi_id, paket_id, id_siswa) WHERE mode = 'OFFICIAL'
        DO NOTHING
        RETURNING id INTO v_inserted_id;

        SELECT * INTO v_ea
        FROM public.exam_attempts
        WHERE mode = 'OFFICIAL'
          AND sesi_id = v_sesi.sesi_id
          AND paket_id = v_ep.paket_id
          AND id_siswa = v_id_siswa
        FOR UPDATE;
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (v_ea.id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = v_ea.id
    FOR UPDATE;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reason', 'ATTEMPT_ALREADY_FINALIZED',
            'attempt_id', v_ea.id,
            'status', v_ea.status,
            'is_stopped', v_vs.is_stopped,
            'server_now', v_now
        );
    END IF;

    IF v_ea.first_login_at IS NULL THEN
        UPDATE public.exam_attempts
        SET
            first_login_at   = v_now,
            started_at       = COALESCE(started_at, v_now),
            deadline_at      = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            continuity_nonce = v_initial_nonce,
            status           = 'IN_PROGRESS',
            ruang_id         = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at       = COALESCE(started_at, v_now),
            deadline_at      = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            continuity_nonce = v_initial_nonce,
            status           = 'IN_PROGRESS',
            ruang_id         = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_inserted_id IS NULL AND COALESCE(btrim(p_continuity_nonce), '') <> v_ea.continuity_nonce THEN
        UPDATE public.violation_states
        SET
            is_blocked        = TRUE,
            pending_reason    = CASE
                WHEN pending_reason = 'VIOLATION_TOKEN_REQUIRED' THEN 'VIOLATION_TOKEN_REQUIRED'
                ELSE 'REENTRY_REQUIRED'
            END,
            last_heartbeat_at = v_now
        WHERE attempt_id = v_ea.id
        RETURNING * INTO v_vs;
    END IF;

    v_reentry_required := (v_vs.is_blocked AND COALESCE(v_vs.pending_reason, '') = 'REENTRY_REQUIRED');

    RETURN jsonb_build_object(
        'allowed', NOT (v_vs.is_blocked OR v_vs.is_stopped),
        'reentry_required', v_reentry_required,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'sesi_id', v_ea.sesi_id,
        'nama_sesi', v_sesi.nama_sesi,
        'paket_id', v_ea.paket_id,
        'mapel', v_ep.mapel,
        'ruang_id', v_ea.ruang_id,
        'durasi_menit', v_sesi.durasi_menit,
        'question_seed', v_ea.question_seed,
        'continuity_nonce', CASE WHEN v_vs.is_blocked THEN NULL ELSE v_ea.continuity_nonce END,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'is_blocked', v_vs.is_blocked,
        'pending_reason', v_vs.pending_reason,
        'violation_count', v_vs.violation_count,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) TO authenticated;
