-- Migration 10: Non-Destructive Operational Archival & Immediate Capability Enforcement
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE).
--
-- Implements:
-- 1. Reversible operational archival columns (`archived_at`, `archived_previous_status`) and partial indexes
--    across the 8 operational configuration tables without deleting historical results, attempts, answers, or logs.
-- 2. Column-level SELECT grant preservation on public.questions for archival columns (kunci_jawaban stays blocked).
-- 3. Archival-aware security helpers, RLS SELECT policies, and exam/bank-soal RPCs so archived packages,
--    questions, rooms, sessions, and assignments are excluded from active student/proctor/teacher workflows
--    while Admin history & restore tools retain complete access.
-- 4. Immediate status and capability enforcement inside `current_app_role()` and `rpc_get_my_auth_context()`
--    so revoked teacher/proctor capabilities or deactivated accounts are rejected immediately server-side.
-- 5. Safe `rpc_admin_archive_operational_exam_data()` and `rpc_admin_restore_archived_exam_item(...)` RPCs.

-- ============================================================================
-- 1. Add Reversible Archival Columns & Partial Unarchived Indexes
-- ============================================================================
ALTER TABLE public.question_packages
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.questions
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.rooms
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.exam_sessions
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.exam_participants
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.proctor_session_assignments
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.practice_package_assignments
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

ALTER TABLE public.practice_proctor_assignments
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_previous_status TEXT;

-- Preserve Migration 2 least-privilege column grant (never expose kunci_jawaban)
GRANT SELECT (archived_at, archived_previous_status) ON public.questions TO authenticated;

CREATE INDEX IF NOT EXISTS idx_question_packages_unarchived
    ON public.question_packages (paket_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_questions_unarchived
    ON public.questions (paket_id, urutan, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_rooms_unarchived
    ON public.rooms (ruang_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_exam_sessions_unarchived
    ON public.exam_sessions (sesi_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_exam_participants_unarchived
    ON public.exam_participants (sesi_id, ruang_id, id_siswa, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_proctor_session_assignments_unarchived
    ON public.proctor_session_assignments (id_pengawas, sesi_id, ruang_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_practice_package_assignments_unarchived
    ON public.practice_package_assignments (id_siswa, paket_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_practice_proctor_assignments_unarchived
    ON public.practice_proctor_assignments (id_pengawas, paket_id, status)
    WHERE archived_at IS NULL;

-- ============================================================================
-- 2. Immediate Status & Capability Enforcement in Core Role Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT ur.role
    FROM public.user_roles ur
    WHERE ur.user_id = (SELECT auth.uid())
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND (
          ur.role = 'ADMIN'
          OR (
              ur.role = 'SISWA'
              AND EXISTS (
                  SELECT 1
                  FROM public.students s
                  WHERE s.auth_user_id = ur.user_id
                    AND s.status = 'AKTIF'
                    AND s.credential_state <> 'LOCKED'
              )
          )
          OR (
              ur.role = 'GURU'
              AND EXISTS (
                  SELECT 1
                  FROM public.proctors p
                  WHERE p.auth_user_id = ur.user_id
                    AND p.status = 'AKTIF'
                    AND p.credential_state <> 'LOCKED'
                    AND p.is_teacher = TRUE
              )
          )
          OR (
              ur.role = 'PENGAWAS'
              AND EXISTS (
                  SELECT 1
                  FROM public.proctors p
                  WHERE p.auth_user_id = ur.user_id
                    AND p.status = 'AKTIF'
                    AND p.credential_state <> 'LOCKED'
                    AND p.is_proctor = TRUE
              )
          )
      )
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_my_auth_context()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid            UUID := (SELECT auth.uid());
    v_ur             public.user_roles%ROWTYPE;
    v_student_status TEXT;
    v_proctor_status TEXT;
    v_state          TEXT := 'UNLINKED';
    v_nama           TEXT := NULL;
    v_is_teacher     BOOLEAN := FALSE;
    v_is_proctor     BOOLEAN := FALSE;
    v_mapel          TEXT[] := '{}'::text[];
    v_effective_role TEXT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Autentikasi diperlukan' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ur
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'user_id', v_uid,
            'has_role', FALSE,
            'role', NULL,
            'must_change_password', FALSE,
            'credential_state', 'UNLINKED',
            'is_teacher', FALSE,
            'is_proctor', FALSE,
            'assigned_mapel', '[]'::jsonb,
            'account_status', 'NONAKTIF'
        );
    END IF;

    IF v_ur.role = 'SISWA' THEN
        SELECT s.credential_state, s.nama, s.status
        INTO v_state, v_nama, v_student_status
        FROM public.students s
        WHERE s.auth_user_id = v_uid
        LIMIT 1;

        IF NOT FOUND OR COALESCE(v_student_status, 'NONAKTIF') <> 'AKTIF' OR COALESCE(v_state, 'LOCKED') = 'LOCKED' THEN
            RETURN jsonb_build_object(
                'user_id', v_uid,
                'has_role', FALSE,
                'role', NULL,
                'linked_entity_id', v_ur.linked_entity_id,
                'display_name', v_nama,
                'must_change_password', FALSE,
                'credential_state', COALESCE(v_state, 'LOCKED'),
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb,
                'account_status', COALESCE(v_student_status, 'NONAKTIF')
            );
        END IF;

        RETURN jsonb_build_object(
            'user_id', v_uid,
            'has_role', TRUE,
            'role', 'SISWA',
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_nama,
            'must_change_password', v_ur.must_change_password,
            'credential_state', COALESCE(v_state, 'ACTIVE'),
            'is_teacher', FALSE,
            'is_proctor', FALSE,
            'assigned_mapel', '[]'::jsonb,
            'account_status', v_student_status
        );
    ELSIF v_ur.role IN ('PENGAWAS', 'GURU') THEN
        SELECT p.credential_state, p.nama, p.status, p.is_teacher, p.is_proctor, COALESCE(p.assigned_mapel, '{}'::text[])
        INTO v_state, v_nama, v_proctor_status, v_is_teacher, v_is_proctor, v_mapel
        FROM public.proctors p
        WHERE p.auth_user_id = v_uid
        LIMIT 1;

        IF NOT FOUND
           OR COALESCE(v_proctor_status, 'NONAKTIF') <> 'AKTIF'
           OR COALESCE(v_state, 'LOCKED') = 'LOCKED'
           OR (NOT COALESCE(v_is_teacher, FALSE) AND NOT COALESCE(v_is_proctor, FALSE))
        THEN
            RETURN jsonb_build_object(
                'user_id', v_uid,
                'has_role', FALSE,
                'role', NULL,
                'linked_entity_id', v_ur.linked_entity_id,
                'display_name', v_nama,
                'must_change_password', FALSE,
                'credential_state', COALESCE(v_state, 'LOCKED'),
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb,
                'account_status', COALESCE(v_proctor_status, 'NONAKTIF')
            );
        END IF;

        v_effective_role := v_ur.role;
        IF v_effective_role = 'GURU' AND NOT COALESCE(v_is_teacher, FALSE) AND COALESCE(v_is_proctor, FALSE) THEN
            v_effective_role := 'PENGAWAS';
        ELSIF v_effective_role = 'PENGAWAS' AND NOT COALESCE(v_is_proctor, FALSE) AND COALESCE(v_is_teacher, FALSE) THEN
            v_effective_role := 'GURU';
        END IF;

        RETURN jsonb_build_object(
            'user_id', v_uid,
            'has_role', TRUE,
            'role', v_effective_role,
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_nama,
            'must_change_password', v_ur.must_change_password,
            'credential_state', COALESCE(v_state, 'ACTIVE'),
            'is_teacher', COALESCE(v_is_teacher, FALSE),
            'is_proctor', COALESCE(v_is_proctor, FALSE),
            'assigned_mapel', to_jsonb(COALESCE(v_mapel, '{}'::text[])),
            'account_status', v_proctor_status
        );
    END IF;

    RETURN jsonb_build_object(
        'user_id', v_uid,
        'has_role', TRUE,
        'role', v_ur.role,
        'linked_entity_id', v_ur.linked_entity_id,
        'display_name', v_nama,
        'must_change_password', v_ur.must_change_password,
        'credential_state', 'ACTIVE',
        'is_teacher', FALSE,
        'is_proctor', FALSE,
        'assigned_mapel', '[]'::jsonb,
        'account_status', 'AKTIF'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_my_auth_context() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_my_auth_context() TO authenticated;

-- ============================================================================
-- 3. Archival-Aware Authorization Helpers & Operational RLS Policies
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_teacher_for_package(p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_teacher()
       AND EXISTS (
           SELECT 1
           FROM public.question_packages qp
           JOIN public.proctors p ON p.id_pengawas = public.current_teacher_id()
           WHERE qp.paket_id = btrim(COALESCE(p_paket_id, ''))
             AND qp.archived_at IS NULL
             AND (
                 qp.owner_staff_id = p.id_pengawas
                 OR '*' = ANY(p.assigned_mapel)
                 OR EXISTS (
                     SELECT 1
                     FROM unnest(p.assigned_mapel) AS m
                     WHERE upper(btrim(m)) = upper(btrim(qp.mapel))
                 )
             )
       );
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_room(p_sesi_id TEXT, p_ruang_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_proctor()
       AND EXISTS (
           SELECT 1
           FROM public.proctor_session_assignments psa
           JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
           JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
           WHERE psa.id_pengawas = public.current_proctor_id()
             AND psa.sesi_id = p_sesi_id
             AND psa.ruang_id = p_ruang_id
             AND psa.status = 'AKTIF'
             AND psa.archived_at IS NULL
             AND es.archived_at IS NULL
             AND rm.archived_at IS NULL
       );
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_practice(p_kelas TEXT, p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_proctor()
       AND EXISTS (
           SELECT 1
           FROM public.practice_proctor_assignments ppa
           JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
           WHERE ppa.id_pengawas = public.current_proctor_id()
             AND ppa.paket_id = p_paket_id
             AND ppa.status = 'AKTIF'
             AND ppa.archived_at IS NULL
             AND qp.archived_at IS NULL
             AND (
                 upper(btrim(ppa.kelas)) = 'SEMUA'
                 OR btrim(ppa.kelas) = btrim(COALESCE(p_kelas, ''))
             )
       );
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_student(p_id_siswa TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_proctor()
       AND (
           EXISTS (
               SELECT 1
               FROM public.exam_participants ep
               JOIN public.proctor_session_assignments psa
                 ON psa.sesi_id = ep.sesi_id
                AND psa.ruang_id = ep.ruang_id
               JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
               JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
               WHERE ep.id_siswa = p_id_siswa
                 AND ep.status = 'AKTIF'
                 AND ep.archived_at IS NULL
                 AND psa.id_pengawas = public.current_proctor_id()
                 AND psa.status = 'AKTIF'
                 AND psa.archived_at IS NULL
                 AND es.archived_at IS NULL
                 AND rm.archived_at IS NULL
           )
           OR EXISTS (
               SELECT 1
               FROM public.practice_package_assignments pkg
               JOIN public.students s ON s.id_siswa = pkg.id_siswa
               JOIN public.practice_proctor_assignments ppa ON ppa.paket_id = pkg.paket_id
               JOIN public.question_packages qp ON qp.paket_id = pkg.paket_id
               WHERE pkg.id_siswa = p_id_siswa
                 AND pkg.status = 'AKTIF'
                 AND pkg.archived_at IS NULL
                 AND ppa.id_pengawas = public.current_proctor_id()
                 AND ppa.status = 'AKTIF'
                 AND ppa.archived_at IS NULL
                 AND qp.archived_at IS NULL
                 AND (
                     upper(btrim(ppa.kelas)) = 'SEMUA'
                     OR btrim(ppa.kelas) = btrim(s.kelas)
                 )
           )
       );
$$;

CREATE OR REPLACE FUNCTION public.student_can_access_package(p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_student()
       AND EXISTS (
           SELECT 1
           FROM public.question_packages qp
           WHERE qp.paket_id = p_paket_id
             AND qp.archived_at IS NULL
       )
       AND (
           EXISTS (
               SELECT 1
               FROM public.exam_participants ep
               JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
               JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
               WHERE ep.id_siswa = public.current_student_id()
                 AND ep.paket_id = p_paket_id
                 AND ep.status = 'AKTIF'
                 AND ep.archived_at IS NULL
                 AND es.status = 'AKTIF'
                 AND es.archived_at IS NULL
                 AND rm.archived_at IS NULL
           )
           OR EXISTS (
               SELECT 1
               FROM public.practice_package_assignments ppa
               WHERE ppa.id_siswa = public.current_student_id()
                 AND ppa.paket_id = p_paket_id
                 AND ppa.status = 'AKTIF'
                 AND ppa.archived_at IS NULL
           )
       );
$$;

REVOKE ALL ON FUNCTION public.is_teacher_for_package(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_student(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_can_access_package(TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_teacher_for_package(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_student(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_can_access_package(TEXT) TO authenticated;

-- Hide archived operational rows from non-Admin queries while preserving Admin inspection/restore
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
                        WHERE ep.ruang_id = rooms.ruang_id
                          AND ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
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
                (
                    (SELECT public.is_student())
                    AND public.student_can_access_package(question_packages.paket_id)
                )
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
                            JOIN public.proctor_session_assignments psa
                              ON psa.sesi_id = ep.sesi_id
                             AND psa.ruang_id = ep.ruang_id
                            WHERE ep.paket_id = question_packages.paket_id
                              AND ep.archived_at IS NULL
                              AND psa.id_pengawas = (SELECT public.current_proctor_id())
                              AND psa.status = 'AKTIF'
                              AND psa.archived_at IS NULL
                        )
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS questions_select_policy ON public.questions;
CREATE POLICY questions_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND questions.status = 'AKTIF'
            AND questions.archived_at IS NULL
            AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
                WHERE ea.id_siswa = (SELECT public.current_student_id())
                  AND ea.paket_id = questions.paket_id
                  AND ea.status = 'IN_PROGRESS'
                  AND COALESCE(vs.is_blocked, FALSE) = FALSE
                  AND COALESCE(vs.is_stopped, FALSE) = FALSE
                  AND (ea.deadline_at IS NULL OR now() <= ea.deadline_at + interval '15 seconds')
                  AND (vs.pending_grace_until IS NULL OR now() <= vs.pending_grace_until + interval '3 seconds')
            )
        )
    );

DROP POLICY IF EXISTS questions_teacher_select_policy ON public.questions;
CREATE POLICY questions_teacher_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        questions.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(questions.paket_id))
    );

DROP POLICY IF EXISTS questions_teacher_write_policy ON public.questions;
CREATE POLICY questions_teacher_write_policy ON public.questions
    FOR ALL TO authenticated
    USING (
        questions.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(questions.paket_id))
    )
    WITH CHECK (
        questions.archived_at IS NULL
        AND (SELECT public.is_teacher_for_package(questions.paket_id))
    );

DROP POLICY IF EXISTS exam_sessions_select_policy ON public.exam_sessions;
CREATE POLICY exam_sessions_select_policy ON public.exam_sessions
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (SELECT public.is_proctor())
            AND EXISTS (
                SELECT 1
                FROM public.proctor_session_assignments psa
                WHERE psa.id_pengawas = (SELECT public.current_proctor_id())
                  AND psa.sesi_id = exam_sessions.sesi_id
                  AND psa.status = 'AKTIF'
                  AND psa.archived_at IS NULL
            )
        )
    );

DROP POLICY IF EXISTS exam_participants_select_policy ON public.exam_participants;
CREATE POLICY exam_participants_select_policy ON public.exam_participants
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (
                    (SELECT public.is_student())
                    AND id_siswa = (SELECT public.current_student_id())
                )
                OR (
                    (SELECT public.is_proctor())
                    AND public.is_proctor_for_room(exam_participants.sesi_id, exam_participants.ruang_id)
                )
            )
        )
    );

DROP POLICY IF EXISTS proctor_session_assignments_select_policy ON public.proctor_session_assignments;
CREATE POLICY proctor_session_assignments_select_policy ON public.proctor_session_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (SELECT public.is_proctor())
            AND id_pengawas = (SELECT public.current_proctor_id())
        )
    );

DROP POLICY IF EXISTS practice_package_assignments_select_policy ON public.practice_package_assignments;
CREATE POLICY practice_package_assignments_select_policy ON public.practice_package_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (
                    (SELECT public.is_student())
                    AND id_siswa = (SELECT public.current_student_id())
                )
                OR (
                    (SELECT public.is_proctor())
                    AND public.is_proctor_for_practice_student(
                        practice_package_assignments.id_siswa,
                        practice_package_assignments.paket_id
                    )
                )
            )
        )
    );

DROP POLICY IF EXISTS practice_proctor_assignments_select_policy ON public.practice_proctor_assignments;
CREATE POLICY practice_proctor_assignments_select_policy ON public.practice_proctor_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (SELECT public.is_proctor())
            AND id_pengawas = (SELECT public.current_proctor_id())
        )
    );

CREATE OR REPLACE FUNCTION public.can_read_exam_media_object(
    p_bucket TEXT,
    p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT;
    v_paket_id TEXT;
BEGIN
    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN FALSE;
    END IF;

    IF p_bucket <> 'exam-media' OR p_key IS NULL OR v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    IF pg_catalog.split_part(p_key, '/', 1) <> 'packages' THEN
        RETURN FALSE;
    END IF;

    v_paket_id := btrim(pg_catalog.split_part(p_key, '/', 2));
    IF v_paket_id = '' OR pg_catalog.split_part(p_key, '/', 3) = '' OR pg_catalog.split_part(p_key, '/', 4) = '' THEN
        RETURN FALSE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN FALSE;
    END IF;

    SELECT ur.role
      INTO v_role
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
    LIMIT 1;

    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN TRUE;
    END IF;

    IF v_role = 'GURU' THEN
        RETURN EXISTS (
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
        );
    END IF;

    IF v_role = 'PENGAWAS' THEN
        RETURN EXISTS (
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
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND psa.ruang_id = ep.ruang_id
                      WHERE ep.paket_id = v_paket_id
                        AND ep.archived_at IS NULL
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea ON ea.id_siswa = st.id_siswa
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
        );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 4. Exclude Archived Rows in Operational Exam & Question RPCs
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
    v_id_siswa         TEXT := public.current_student_id();
    v_sesi             public.exam_sessions%ROWTYPE;
    v_ep               public.exam_participants%ROWTYPE;
    v_pkg              public.question_packages%ROWTYPE;
    v_ea               public.exam_attempts%ROWTYPE;
    v_vs               public.violation_states%ROWTYPE;
    v_now              TIMESTAMPTZ := now();
    v_reentry_required BOOLEAN := FALSE;
    v_attempt_code     TEXT;
    v_inserted_id      UUID;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai ujian' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND status = 'AKTIF'
      AND archived_at IS NULL
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = 'P0002';
    END IF;

    IF upper(btrim(COALESCE(p_session_token, ''))) <> upper(btrim(v_sesi.token)) THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.paket_id = btrim(COALESCE(p_paket_id, ''))
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(ep.pilihan_status)) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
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
            first_login_at = v_now,
            started_at     = COALESCE(started_at, v_now),
            deadline_at    = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status         = 'IN_PROGRESS',
            ruang_id       = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at  = COALESCE(started_at, v_now),
            deadline_at = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status      = 'IN_PROGRESS',
            ruang_id    = v_ep.ruang_id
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

CREATE OR REPLACE FUNCTION public.rpc_start_practice_exam(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa  TEXT := public.current_student_id();
    v_pkg       public.question_packages%ROWTYPE;
    v_ea        public.exam_attempts%ROWTYPE;
    v_now       TIMESTAMPTZ := now();
    v_code      TEXT;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai latihan' USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.practice_package_assignments ppa
        WHERE ppa.id_siswa = v_id_siswa
          AND ppa.paket_id = btrim(COALESCE(p_paket_id, ''))
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Paket latihan tidak ditugaskan kepada Anda' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = btrim(p_paket_id)
      AND status = 'AKTIF'
      AND archived_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket latihan tidak ditemukan atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'PRACTICE'
      AND id_siswa = v_id_siswa
      AND paket_id = v_pkg.paket_id
      AND status IN ('NOT_STARTED', 'IN_PROGRESS')
    FOR UPDATE;

    IF FOUND AND v_ea.deadline_at IS NOT NULL AND v_ea.deadline_at < v_now THEN
        PERFORM public._grade_and_finalize_attempt(v_ea.id, 'SELESAI', 'TIMED_OUT', 'PRACTICE_AUTO_TIMEOUT');
        v_ea.id := NULL;
    END IF;

    IF v_ea.id IS NOT NULL AND v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            first_login_at = COALESCE(first_login_at, v_now),
            started_at     = COALESCE(started_at, v_now),
            deadline_at    = COALESCE(deadline_at, v_now + make_interval(mins => v_pkg.durasi_menit)),
            status         = 'IN_PROGRESS'
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;

        INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
        VALUES (v_ea.id, v_now)
        ON CONFLICT (attempt_id) DO UPDATE
        SET last_heartbeat_at = EXCLUDED.last_heartbeat_at;
    END IF;

    IF v_ea.id IS NULL THEN
        v_code := 'LAT-' || v_id_siswa || '-' || v_pkg.paket_id || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
        INSERT INTO public.exam_attempts (
            attempt_code,
            mode,
            sesi_id,
            paket_id,
            id_siswa,
            first_login_at,
            started_at,
            deadline_at,
            status
        )
        VALUES (
            v_code,
            'PRACTICE',
            NULL,
            v_pkg.paket_id,
            v_id_siswa,
            v_now,
            v_now,
            v_now + make_interval(mins => v_pkg.durasi_menit),
            'IN_PROGRESS'
        )
        RETURNING * INTO v_ea;

        INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
        VALUES (v_ea.id, v_now)
        ON CONFLICT (attempt_id) DO NOTHING;
    END IF;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'paket_id', v_ea.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', v_pkg.mapel,
        'durasi_menit', v_pkg.durasi_menit,
        'question_seed', v_ea.question_seed,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_start_practice_exam(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_start_practice_exam(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_attempt_questions(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea        public.exam_attempts%ROWTYPE;
    v_vs        public.violation_states%ROWTYPE;
    v_questions JSONB;
    v_answers   JSONB;
    v_now       TIMESTAMPTZ := now();
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT (
        public.is_admin()
        OR (public.is_student() AND v_ea.id_siswa = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    IF public.is_student() THEN
        IF v_ea.status <> 'IN_PROGRESS' THEN
            RAISE EXCEPTION 'Sesi ujian belum dimulai atau sudah berakhir (%)', v_ea.status USING ERRCODE = '42501';
        END IF;

        SELECT * INTO v_vs
        FROM public.violation_states
        WHERE attempt_id = p_attempt_id;

        IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
            RAISE EXCEPTION 'Akses soal ditahan sementara; masukkan token dari pengawas' USING ERRCODE = '42501';
        END IF;

        IF v_ea.mode = 'OFFICIAL'
           AND v_vs.pending_grace_until IS NOT NULL
           AND v_now > v_vs.pending_grace_until + interval '3 seconds'
        THEN
            RAISE EXCEPTION 'Masa toleransi peringatan 25 detik telah habis; selesaikan verifikasi pelanggaran'
                USING ERRCODE = '42501';
        END IF;

        IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
            RAISE EXCEPTION 'Batas waktu ujian telah berakhir' USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', q.id,
            'id_soal', q.id_soal,
            'jenis_soal', q.jenis_soal,
            'pertanyaan_html', q.pertanyaan_html,
            'opsi_a', q.opsi_a,
            'opsi_b', q.opsi_b,
            'opsi_c', q.opsi_c,
            'opsi_d', q.opsi_d,
            'opsi_e', q.opsi_e,
            'media_keys', q.media_keys,
            'poin', q.poin,
            'updated_at', q.updated_at
        )
        ORDER BY md5(v_ea.question_seed || ':' || q.id_soal) ASC, q.id_soal ASC
    ), '[]'::jsonb)
    INTO v_questions
    FROM public.questions q
    WHERE q.paket_id = v_ea.paket_id
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id_soal', a.id_soal,
            'answer_json', a.answer_json,
            'legacy_answer', a.legacy_answer,
            'is_doubt', a.is_doubt,
            'revision', a.revision,
            'updated_at', a.updated_at
        )
        ORDER BY a.id_soal
    ), '[]'::jsonb)
    INTO v_answers
    FROM public.exam_answers a
    WHERE a.attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'paket_id', v_ea.paket_id,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'server_now', v_now,
        'questions', v_questions,
        'saved_answers', v_answers
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_attempt_questions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_list_questions(p_paket_id TEXT DEFAULT NULL)
RETURNS SETOF public.questions
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_clean_paket TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
BEGIN
    IF public.is_admin() THEN
        RETURN QUERY
        SELECT q.*
        FROM public.questions q
        JOIN public.question_packages qp ON qp.paket_id = q.paket_id
        WHERE (v_clean_paket IS NULL OR q.paket_id = v_clean_paket)
          AND q.archived_at IS NULL
          AND qp.archived_at IS NULL
        ORDER BY q.paket_id, q.urutan, q.id_soal;
        RETURN;
    END IF;

    IF public.is_teacher() THEN
        IF v_clean_paket IS NOT NULL AND NOT public.is_teacher_for_package(v_clean_paket) THEN
            RAISE EXCEPTION 'Akses ditolak: paket soal "%" tidak termasuk penugasan mata pelajaran Anda.', v_clean_paket
                USING ERRCODE = '42501';
        END IF;

        RETURN QUERY
        SELECT q.*
        FROM public.questions q
        WHERE (v_clean_paket IS NULL OR q.paket_id = v_clean_paket)
          AND q.archived_at IS NULL
          AND public.is_teacher_for_package(q.paket_id)
        ORDER BY q.paket_id, q.urutan, q.id_soal;
        RETURN;
    END IF;

    RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Guru pengampu paket yang dapat melihat kunci jawaban'
        USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_questions(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_questions(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_package_attempt_summary(p_paket_ids TEXT[] DEFAULT NULL)
RETURNS TABLE (
    paket_id TEXT,
    active_attempt_count INT,
    total_attempt_count INT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NOT (public.is_admin() OR public.is_teacher()) THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        ea.paket_id,
        count(*) FILTER (WHERE ea.status = 'IN_PROGRESS')::int AS active_attempt_count,
        count(*)::int AS total_attempt_count
    FROM public.exam_attempts ea
    JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
    WHERE qp.archived_at IS NULL
      AND (p_paket_ids IS NULL OR ea.paket_id = ANY(p_paket_ids))
      AND (public.is_admin() OR public.is_teacher_for_package(ea.paket_id))
    GROUP BY ea.paket_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_package_attempt_summary(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_package_attempt_summary(TEXT[]) TO authenticated;

-- ============================================================================
-- 5. Safe Non-Destructive Operational Archival & Restore RPCs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_archive_operational_exam_data(
    p_reason TEXT DEFAULT 'OPERATIONAL_CLEAN_RESET'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now            TIMESTAMPTZ := now();
    v_reason         TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'OPERATIONAL_CLEAN_RESET');
    v_in_progress    INT := 0;
    v_ppa            INT := 0;
    v_ppa_stu        INT := 0;
    v_psa            INT := 0;
    v_ep             INT := 0;
    v_qp             INT := 0;
    v_q              INT := 0;
    v_es             INT := 0;
    v_rm             INT := 0;
    v_hist_attempts  INT := 0;
    v_hist_results   INT := 0;
    v_hist_answers   INT := 0;
    v_hist_vlogs     INT := 0;
    v_hist_alogs     INT := 0;
BEGIN
    IF public.is_client_jwt_caller() AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat mengarsipkan konfigurasi ujian.'
            USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int INTO v_in_progress
    FROM public.exam_attempts ea
    WHERE ea.status = 'IN_PROGRESS';

    IF v_in_progress > 0 THEN
        RAISE EXCEPTION 'Pengarsipan dibatalkan: terdapat % peserta ujian berstatus IN_PROGRESS.', v_in_progress
            USING ERRCODE = '42501';
    END IF;

    UPDATE public.practice_proctor_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ppa = ROW_COUNT;

    UPDATE public.practice_package_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ppa_stu = ROW_COUNT;

    UPDATE public.proctor_session_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_psa = ROW_COUNT;

    UPDATE public.exam_participants
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ep = ROW_COUNT;

    -- Deactivate question_packages BEFORE questions so trg_fn_guard_questions permits AKTIF -> NONAKTIF cleanly
    UPDATE public.question_packages
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_qp = ROW_COUNT;

    UPDATE public.questions
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_q = ROW_COUNT;

    -- Preserve finalized SELESAI status lock enforced by trg_fn_guard_exam_sessions
    UPDATE public.exam_sessions
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = CASE WHEN status = 'SELESAI' THEN 'SELESAI' ELSE 'NONAKTIF' END,
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_es = ROW_COUNT;

    UPDATE public.rooms
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_rm = ROW_COUNT;

    SELECT count(*)::int INTO v_hist_attempts FROM public.exam_attempts;
    SELECT count(*)::int INTO v_hist_results FROM public.exam_results;
    SELECT count(*)::int INTO v_hist_answers FROM public.exam_answers;
    SELECT count(*)::int INTO v_hist_vlogs FROM public.violation_logs;
    SELECT count(*)::int INTO v_hist_alogs FROM public.activity_logs;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'SYSTEM_OPERATIONS',
        'ADMIN_ARCHIVE_OPERATIONAL_RESET',
        format(
            'Arsip non-destruktif [%s]: paket=%s, soal=%s, ruang=%s, sesi=%s, peserta=%s, pengawas_ruang=%s, latihan_paket=%s, latihan_pengawas=%s. Riwayat (attempts=%s, results=%s, answers=%s) dipertahankan.',
            v_reason, v_qp, v_q, v_rm, v_es, v_ep, v_psa, v_ppa_stu, v_ppa, v_hist_attempts, v_hist_results, v_hist_answers
        ),
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'archived', TRUE,
        'reason', v_reason,
        'archived_at', v_now,
        'archived_counts', jsonb_build_object(
            'question_packages', v_qp,
            'questions', v_q,
            'rooms', v_rm,
            'exam_sessions', v_es,
            'exam_participants', v_ep,
            'proctor_session_assignments', v_psa,
            'practice_package_assignments', v_ppa_stu,
            'practice_proctor_assignments', v_ppa
        ),
        'preserved_historical_counts', jsonb_build_object(
            'exam_attempts', v_hist_attempts,
            'exam_results', v_hist_results,
            'exam_answers', v_hist_answers,
            'violation_logs', v_hist_vlogs,
            'activity_logs', v_hist_alogs + 1
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_archive_operational_exam_data(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_archive_operational_exam_data(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_restore_archived_exam_item(
    p_entity TEXT,
    p_entity_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_entity    TEXT := lower(btrim(COALESCE(p_entity, '')));
    v_id        TEXT := btrim(COALESCE(p_entity_id, ''));
    v_now       TIMESTAMPTZ := now();
    v_restored  INT := 0;
    v_q_rest    INT := 0;
BEGIN
    IF public.is_client_jwt_caller() AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat memulihkan arsip.'
            USING ERRCODE = '42501';
    END IF;

    IF v_id = '' THEN
        RAISE EXCEPTION 'ID entitas pemulihan wajib diisi.' USING ERRCODE = '22023';
    END IF;

    IF v_entity = 'package' THEN
        UPDATE public.questions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_q_rest = ROW_COUNT;

        UPDATE public.question_packages
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'room' THEN
        UPDATE public.rooms
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE ruang_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'session' THEN
        UPDATE public.exam_sessions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE sesi_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'participant' THEN
        UPDATE public.exam_participants
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE peserta_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'proctor_session_assignment' THEN
        UPDATE public.proctor_session_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_package_assignment' THEN
        UPDATE public.practice_package_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_proctor_assignment' THEN
        UPDATE public.practice_proctor_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSE
        RAISE EXCEPTION 'Jenis entitas arsip tidak dikenal: %', p_entity USING ERRCODE = '22023';
    END IF;

    IF v_restored = 0 THEN
        RAISE EXCEPTION 'Item arsip (%: %) tidak ditemukan atau belum diarsipkan.', v_entity, v_id
            USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'SYSTEM_OPERATIONS',
        'ADMIN_RESTORE_ARCHIVED_ITEM',
        'Memulihkan arsip ' || v_entity || ' (' || v_id || ', soal ikut pulih=' || v_q_rest || ')',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'restored', TRUE,
        'entity', v_entity,
        'entity_id', v_id,
        'restored_count', v_restored,
        'restored_questions', v_q_rest
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) TO authenticated;
