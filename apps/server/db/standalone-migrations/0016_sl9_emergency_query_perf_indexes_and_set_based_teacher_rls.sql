-- Migration SL9 (step 36 / 0016, forward-only append-only): QUERY PERFORMANCE INDEXES,
-- SET-BASED TEACHER RLS, AND SINGLE-PASS PACKAGE QUESTION COUNT RPC.
-- Steps 1..35 are preserved byte-for-byte in APPROVED_MIGRATION_MANIFEST and PRODUCTION_MIGRATION_MANIFEST.
-- Safe for PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE, no TRUNCATE).
-- Executed as mas_migrator. Zero official data modified or deleted. Authorization semantics preserved identically.

-- ============================================================================
-- 1. Targeted Indexes for Teacher Catalog, Bank Soal, and Active Attempt Checks
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_m36_exam_attempts_paket_status
    ON public.exam_attempts (paket_id, status);

CREATE INDEX IF NOT EXISTS idx_m36_questions_paket_status_active
    ON public.questions (paket_id, status)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m36_questions_paket_urutan_active
    ON public.questions (paket_id, urutan, id_soal, id)
    WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_m36_question_packages_mapel_upper_active
    ON public.question_packages (upper(btrim(mapel)), paket_id)
    WHERE archived_at IS NULL;

-- ============================================================================
-- 2. Set-Based Teacher SELECT RLS (Eliminates Per-Row PL/pgSQL RLS Evaluation)
--    Strictly identical scope to is_teacher_for_package():
--      - archived_at IS NULL
--      - active verified teacher (current_teacher_id())
--      - owner_staff_id match OR '*' wildcard OR subject mapel match
-- ============================================================================
DROP POLICY IF EXISTS question_packages_teacher_select_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        question_packages.archived_at IS NULL
        AND EXISTS (
            SELECT 1
            FROM public.proctors p
            WHERE p.id_pengawas = (SELECT public.current_teacher_id())
              AND (
                  question_packages.owner_staff_id = p.id_pengawas
                  OR '*' = ANY(p.assigned_mapel)
                  OR upper(btrim(question_packages.mapel)) = ANY(
                      ARRAY(
                          SELECT upper(btrim(m))
                          FROM unnest(p.assigned_mapel) AS m
                      )
                  )
              )
        )
    );

DROP POLICY IF EXISTS questions_teacher_select_policy ON public.questions;
CREATE POLICY questions_teacher_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        questions.archived_at IS NULL
        AND EXISTS (
            SELECT 1
            FROM public.question_packages qp
            JOIN public.proctors p
              ON p.id_pengawas = (SELECT public.current_teacher_id())
            WHERE qp.paket_id = questions.paket_id
              AND qp.archived_at IS NULL
              AND (
                  qp.owner_staff_id = p.id_pengawas
                  OR '*' = ANY(p.assigned_mapel)
                  OR upper(btrim(qp.mapel)) = ANY(
                      ARRAY(
                          SELECT upper(btrim(m))
                          FROM unnest(p.assigned_mapel) AS m
                      )
                  )
              )
        )
    );

-- ============================================================================
-- 3. Single-Pass Bank Soal & Package Attempt Summary RPCs (Zero Per-Row Auth)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_list_questions(p_paket_id TEXT DEFAULT NULL)
RETURNS SETOF public.questions
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_clean_paket TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
    v_teacher_id  TEXT;
    v_has_all     BOOLEAN := FALSE;
    v_norm_mapel  TEXT[] := '{}'::text[];
BEGIN
    PERFORM public.assert_official_jwt_env();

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

    v_teacher_id := public.current_teacher_id();
    IF v_teacher_id IS NOT NULL THEN
        SELECT
            ('*' = ANY(p.assigned_mapel)),
            COALESCE(ARRAY(SELECT upper(btrim(m)) FROM unnest(p.assigned_mapel) AS m), '{}'::text[])
        INTO v_has_all, v_norm_mapel
        FROM public.proctors p
        WHERE p.id_pengawas = v_teacher_id;

        IF v_clean_paket IS NOT NULL THEN
            IF NOT EXISTS (
                SELECT 1
                FROM public.question_packages qp
                WHERE qp.paket_id = v_clean_paket
                  AND qp.archived_at IS NULL
                  AND (
                      qp.owner_staff_id = v_teacher_id
                      OR v_has_all
                      OR upper(btrim(qp.mapel)) = ANY(v_norm_mapel)
                  )
            ) THEN
                RAISE EXCEPTION 'Akses ditolak: paket soal "%" tidak termasuk penugasan mata pelajaran Anda.', v_clean_paket
                    USING ERRCODE = '42501';
            END IF;

            RETURN QUERY
            SELECT q.*
            FROM public.questions q
            WHERE q.paket_id = v_clean_paket
              AND q.archived_at IS NULL
            ORDER BY q.paket_id, q.urutan, q.id_soal;
            RETURN;
        END IF;

        RETURN QUERY
        SELECT q.*
        FROM public.questions q
        JOIN public.question_packages qp ON qp.paket_id = q.paket_id
        WHERE q.archived_at IS NULL
          AND qp.archived_at IS NULL
          AND (
              qp.owner_staff_id = v_teacher_id
              OR v_has_all
              OR upper(btrim(qp.mapel)) = ANY(v_norm_mapel)
          )
        ORDER BY q.paket_id, q.urutan, q.id_soal;
        RETURN;
    END IF;

    RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Guru pengampu paket yang dapat melihat kunci jawaban'
        USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_questions(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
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
DECLARE
    v_is_admin   BOOLEAN := public.is_admin();
    v_teacher_id TEXT;
    v_has_all    BOOLEAN := FALSE;
    v_norm_mapel TEXT[] := '{}'::text[];
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT v_is_admin THEN
        v_teacher_id := public.current_teacher_id();
        IF v_teacher_id IS NULL THEN
            RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
        END IF;

        SELECT
            ('*' = ANY(p.assigned_mapel)),
            COALESCE(ARRAY(SELECT upper(btrim(m)) FROM unnest(p.assigned_mapel) AS m), '{}'::text[])
        INTO v_has_all, v_norm_mapel
        FROM public.proctors p
        WHERE p.id_pengawas = v_teacher_id;
    END IF;

    IF p_paket_ids IS NOT NULL AND COALESCE(cardinality(p_paket_ids), 0) = 0 THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH authorized_packages AS (
        SELECT qp.paket_id
        FROM public.question_packages qp
        WHERE qp.archived_at IS NULL
          AND (p_paket_ids IS NULL OR qp.paket_id = ANY(p_paket_ids))
          AND (
              v_is_admin
              OR qp.owner_staff_id = v_teacher_id
              OR v_has_all
              OR upper(btrim(qp.mapel)) = ANY(v_norm_mapel)
          )
    )
    SELECT
        ea.paket_id,
        count(*) FILTER (WHERE ea.status = 'IN_PROGRESS')::int AS active_attempt_count,
        count(*)::int AS total_attempt_count
    FROM public.exam_attempts ea
    JOIN authorized_packages ap ON ap.paket_id = ea.paket_id
    GROUP BY ea.paket_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_package_attempt_summary(TEXT[])
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_package_attempt_summary(TEXT[]) TO authenticated;

-- ============================================================================
-- 4. New Single-Pass Package Question Count RPC (Replaces Unbounded REST Scan)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_list_package_question_counts(p_paket_ids TEXT[] DEFAULT NULL)
RETURNS TABLE (
    paket_id TEXT,
    active_question_count INT,
    total_question_count INT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_is_admin   BOOLEAN := public.is_admin();
    v_teacher_id TEXT;
    v_has_all    BOOLEAN := FALSE;
    v_norm_mapel TEXT[] := '{}'::text[];
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT v_is_admin THEN
        v_teacher_id := public.current_teacher_id();
        IF v_teacher_id IS NULL THEN
            RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Guru pengampu yang dapat melihat ringkasan jumlah soal'
                USING ERRCODE = '42501';
        END IF;

        SELECT
            ('*' = ANY(p.assigned_mapel)),
            COALESCE(ARRAY(SELECT upper(btrim(m)) FROM unnest(p.assigned_mapel) AS m), '{}'::text[])
        INTO v_has_all, v_norm_mapel
        FROM public.proctors p
        WHERE p.id_pengawas = v_teacher_id;
    END IF;

    IF p_paket_ids IS NOT NULL AND COALESCE(cardinality(p_paket_ids), 0) = 0 THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH authorized_packages AS (
        SELECT qp.paket_id
        FROM public.question_packages qp
        WHERE qp.archived_at IS NULL
          AND (p_paket_ids IS NULL OR qp.paket_id = ANY(p_paket_ids))
          AND (
              v_is_admin
              OR qp.owner_staff_id = v_teacher_id
              OR v_has_all
              OR upper(btrim(qp.mapel)) = ANY(v_norm_mapel)
          )
    )
    SELECT
        q.paket_id,
        count(*) FILTER (WHERE q.status = 'AKTIF')::int AS active_question_count,
        count(*)::int AS total_question_count
    FROM public.questions q
    JOIN authorized_packages ap ON ap.paket_id = q.paket_id
    WHERE q.archived_at IS NULL
    GROUP BY q.paket_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_list_package_question_counts(TEXT[])
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_list_package_question_counts(TEXT[]) TO authenticated;

-- ============================================================================
-- 5. Refresh Planner Statistics (Ensures Accurate Plans Immediately After Restore/Upgrade)
-- ============================================================================
ANALYZE public.question_packages;
ANALYZE public.questions;
ANALYZE public.proctors;
ANALYZE public.user_roles;
ANALYZE public.exam_sessions;
ANALYZE public.exam_participants;
ANALYZE public.exam_attempts;
ANALYZE public.exam_answers;
ANALYZE public.violation_states;
ANALYZE public.students;
