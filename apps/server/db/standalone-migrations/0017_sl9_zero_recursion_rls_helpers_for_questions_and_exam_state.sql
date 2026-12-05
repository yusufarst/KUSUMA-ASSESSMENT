-- Migration SL9 (step 37 / 0017, forward-only append-only): ZERO-RECURSION SECURITY-DEFINER
-- INITPLAN RLS HELPERS FOR QUESTIONS, QUESTION PACKAGES (TEACHER), EXAM ATTEMPTS, AND VIOLATION STATES.
-- Preserves steps 1..36 byte-for-byte in APPROVED_MIGRATION_MANIFEST and PRODUCTION_MIGRATION_MANIFEST.
-- Eliminates depth-6 / 163-RTE RLS subquery expansion across questions -> exam_attempts <-> violation_states
-- and questions -> question_packages -> proctors while keeping exact ADMIN/GURU/PENGAWAS/SISWA semantics.
-- Safe for PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE, no TRUNCATE).

-- ============================================================================
-- 1. Zero-Argument STABLE SECURITY DEFINER InitPlan RLS Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.current_teacher_allowed_package_ids()
RETURNS TEXT[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_teacher_id TEXT;
    v_has_all    BOOLEAN := FALSE;
    v_norm_mapel TEXT[] := '{}'::text[];
BEGIN
    IF NOT public.is_teacher() THEN
        RETURN '{}'::text[];
    END IF;

    v_teacher_id := public.current_teacher_id();
    IF v_teacher_id IS NULL THEN
        RETURN '{}'::text[];
    END IF;

    SELECT
        COALESCE('*' = ANY(p.assigned_mapel), FALSE),
        COALESCE(ARRAY(SELECT upper(btrim(m)) FROM unnest(p.assigned_mapel) AS m), '{}'::text[])
    INTO v_has_all, v_norm_mapel
    FROM public.proctors p
    WHERE p.id_pengawas = v_teacher_id;

    IF NOT FOUND THEN
        RETURN '{}'::text[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(qp.paket_id)
            FROM public.question_packages qp
            WHERE qp.archived_at IS NULL
              AND (
                  qp.owner_staff_id = v_teacher_id
                  OR v_has_all
                  OR upper(btrim(qp.mapel)) = ANY(v_norm_mapel)
              )
        ),
        '{}'::text[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_teacher_allowed_package_ids()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_teacher_allowed_package_ids() TO authenticated;

CREATE OR REPLACE FUNCTION public.current_student_active_question_package_ids()
RETURNS TEXT[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_student_id TEXT;
BEGIN
    IF NOT public.is_student() THEN
        RETURN '{}'::text[];
    END IF;

    v_student_id := public.current_student_id();
    IF v_student_id IS NULL THEN
        RETURN '{}'::text[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(DISTINCT ea.paket_id)
            FROM public.exam_attempts ea
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE ea.id_siswa = v_student_id
              AND ea.paket_id IS NOT NULL
              AND ea.status = 'IN_PROGRESS'
              AND COALESCE(vs.is_blocked, FALSE) = FALSE
              AND COALESCE(vs.is_stopped, FALSE) = FALSE
              AND (ea.deadline_at IS NULL OR now() <= ea.deadline_at + interval '15 seconds')
              AND (vs.pending_grace_until IS NULL OR now() <= vs.pending_grace_until + interval '3 seconds')
        ),
        '{}'::text[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_student_active_question_package_ids()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_student_active_question_package_ids() TO authenticated;

CREATE OR REPLACE FUNCTION public.current_proctor_official_session_room_keys()
RETURNS TEXT[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT;
BEGIN
    IF NOT public.is_proctor() THEN
        RETURN '{}'::text[];
    END IF;

    v_proctor_id := public.current_proctor_id();
    IF v_proctor_id IS NULL THEN
        RETURN '{}'::text[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(DISTINCT (length(psa.sesi_id)::text || ':' || psa.sesi_id || '|' || r_att.ruang_id))
            FROM public.proctor_session_assignments psa
            JOIN public.exam_sessions es
              ON es.sesi_id = psa.sesi_id
             AND es.archived_at IS NULL
            JOIN public.rooms r_psa
              ON r_psa.ruang_id = psa.ruang_id
             AND r_psa.archived_at IS NULL
            JOIN public.rooms r_att
              ON r_att.archived_at IS NULL
             AND (
                 r_psa.ruang_id = r_att.ruang_id
                 OR (
                     r_psa.physical_room_id IS NOT NULL
                     AND r_psa.physical_room_id = r_att.physical_room_id
                     AND COALESCE(r_psa.period_id, '') = COALESCE(r_att.period_id, '')
                 )
             )
            WHERE psa.id_pengawas = v_proctor_id
              AND psa.status = 'AKTIF'
              AND psa.archived_at IS NULL
        ),
        '{}'::text[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_proctor_official_session_room_keys()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_proctor_official_session_room_keys() TO authenticated;

CREATE OR REPLACE FUNCTION public.current_proctor_practice_attempt_ids()
RETURNS UUID[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT;
BEGIN
    IF NOT public.is_proctor() THEN
        RETURN '{}'::uuid[];
    END IF;

    v_proctor_id := public.current_proctor_id();
    IF v_proctor_id IS NULL THEN
        RETURN '{}'::uuid[];
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.practice_proctor_assignments ppa
        WHERE ppa.id_pengawas = v_proctor_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
    ) THEN
        RETURN '{}'::uuid[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(DISTINCT ea.id)
            FROM public.exam_attempts ea
            JOIN public.students s ON s.id_siswa = ea.id_siswa
            JOIN public.question_packages qp
              ON qp.paket_id = ea.paket_id
             AND qp.archived_at IS NULL
            JOIN public.practice_proctor_assignments ppa
              ON ppa.paket_id = ea.paket_id
             AND ppa.id_pengawas = v_proctor_id
             AND ppa.status = 'AKTIF'
             AND ppa.archived_at IS NULL
            WHERE ea.mode = 'PRACTICE'
              AND (
                  upper(btrim(ppa.kelas)) = 'SEMUA'
                  OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
              )
        ),
        '{}'::uuid[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_proctor_practice_attempt_ids()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_proctor_practice_attempt_ids() TO authenticated;

CREATE OR REPLACE FUNCTION public.current_student_attempt_ids()
RETURNS UUID[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_student_id TEXT;
BEGIN
    IF NOT public.is_student() THEN
        RETURN '{}'::uuid[];
    END IF;

    v_student_id := public.current_student_id();
    IF v_student_id IS NULL THEN
        RETURN '{}'::uuid[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(ea.id)
            FROM public.exam_attempts ea
            WHERE ea.id_siswa = v_student_id
        ),
        '{}'::uuid[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_student_attempt_ids()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_student_attempt_ids() TO authenticated;

CREATE OR REPLACE FUNCTION public.current_proctor_visible_attempt_ids()
RETURNS UUID[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id   TEXT;
    v_room_keys    TEXT[];
    v_practice_ids UUID[];
BEGIN
    IF NOT public.is_proctor() THEN
        RETURN '{}'::uuid[];
    END IF;

    v_proctor_id := public.current_proctor_id();
    IF v_proctor_id IS NULL THEN
        RETURN '{}'::uuid[];
    END IF;

    v_room_keys := public.current_proctor_official_session_room_keys();
    v_practice_ids := public.current_proctor_practice_attempt_ids();

    IF COALESCE(cardinality(v_room_keys), 0) = 0
       AND COALESCE(cardinality(v_practice_ids), 0) = 0 THEN
        RETURN '{}'::uuid[];
    END IF;

    RETURN COALESCE(
        (
            SELECT array_agg(DISTINCT ea.id)
            FROM public.exam_attempts ea
            WHERE (
                ea.mode = 'OFFICIAL'
                AND (length(ea.sesi_id)::text || ':' || ea.sesi_id || '|' || ea.ruang_id) = ANY(v_room_keys)
            )
            OR (
                ea.mode = 'PRACTICE'
                AND ea.id = ANY(v_practice_ids)
            )
        ),
        '{}'::uuid[]
    );
END;
$$;

REVOKE ALL ON FUNCTION public.current_proctor_visible_attempt_ids()
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.current_proctor_visible_attempt_ids() TO authenticated;

-- ============================================================================
-- 2. Flat Zero-Recursion SELECT Policies (Scalar-Array COALESCE InitPlan, Zero Nested Table References)
-- ============================================================================
DROP POLICY IF EXISTS questions_select_policy ON public.questions;
CREATE POLICY questions_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND questions.status = 'AKTIF'
            AND questions.archived_at IS NULL
            AND questions.paket_id = ANY(COALESCE((SELECT public.current_student_active_question_package_ids()), '{}'::text[]))
        )
    );

DROP POLICY IF EXISTS questions_teacher_select_policy ON public.questions;
CREATE POLICY questions_teacher_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        questions.archived_at IS NULL
        AND (SELECT public.is_teacher())
        AND questions.paket_id = ANY(COALESCE((SELECT public.current_teacher_allowed_package_ids()), '{}'::text[]))
    );

DROP POLICY IF EXISTS question_packages_teacher_select_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND (SELECT public.is_teacher())
        AND question_packages.paket_id = ANY(COALESCE((SELECT public.current_teacher_allowed_package_ids()), '{}'::text[]))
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
                    AND (length(exam_attempts.sesi_id)::text || ':' || exam_attempts.sesi_id || '|' || exam_attempts.ruang_id)
                        = ANY(COALESCE((SELECT public.current_proctor_official_session_room_keys()), '{}'::text[]))
                )
                OR (
                    exam_attempts.mode = 'PRACTICE'
                    AND exam_attempts.id = ANY(COALESCE((SELECT public.current_proctor_practice_attempt_ids()), '{}'::uuid[]))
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
            AND violation_states.attempt_id = ANY(COALESCE((SELECT public.current_student_attempt_ids()), '{}'::uuid[]))
        )
        OR (
            (SELECT public.is_proctor())
            AND violation_states.attempt_id = ANY(COALESCE((SELECT public.current_proctor_visible_attempt_ids()), '{}'::uuid[]))
        )
    );

-- ============================================================================
-- 3. Non-Blocking Planner Statistics Refresh
-- ============================================================================
ANALYZE public.question_packages;
ANALYZE public.questions;
ANALYZE public.proctors;
ANALYZE public.exam_attempts;
ANALYZE public.violation_states;
ANALYZE public.students;
ANALYZE public.exam_sessions;
ANALYZE public.exam_answers;
