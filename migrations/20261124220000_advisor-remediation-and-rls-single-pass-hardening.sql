-- Migration 12: InsForge Backend Advisor Remediation, Redundant Index Pruning & Single-Pass RLS Hardening
-- Safe for InsForge transactional migration runner (no explicit transaction statements, no CONCURRENTLY, no DROP TABLE).
--
-- Scope:
-- 1. Add genuine missing foreign-key & RLS filter indexes flagged by InsForge Backend Advisor:
--    - public.staff_identity_reconciliation_queue (matched_proctor_id)
--    - public.staff_identity_reconciliation_queue (resolved_by)
--    - public.question_packages (mapel)
-- 2. Drop duplicate B-tree index public.idx_exam_answers_attempt_revision (exact duplicate of
--    public.idx_exam_answers_attempt_rev on (attempt_id, revision DESC)) to reduce write amplification
--    during 500-student concurrent answer autosave batches.
-- 3. Convert 7 pure composition wrapper helpers that hold zero direct privileged table queries from
--    SECURITY DEFINER -> SECURITY INVOKER while pinning search_path = pg_catalog, public, pg_temp:
--    - is_admin(), is_student(), is_teacher(), is_proctor()
--    - can_write_exam_media_object(TEXT, TEXT, TEXT, INT)
--    - rpc_get_server_time(), rpc_verify_admin_caller()
-- 4. Convert 8 RLS helper predicates into single-pass PL/pgSQL functions resolving current_*_id()
--    once per evaluation instead of redundant nested role+ID lookups:
--    - is_teacher_for_mapel, is_teacher_for_package, is_proctor_for_room, is_proctor_for_practice,
--      is_proctor_for_practice_student, is_proctor_for_student, is_proctor_for_attempt,
--      student_can_access_package
-- 5. Harden public.can_subscribe_realtime_channel(TEXT) with capability + archival checks.
--
-- Deliberately preserved security boundaries (NOT weakened):
-- - public.auth_rate_limits retains RLS enabled with zero direct client policies (service-RPC only).
-- - Select-only audit/exam tables remain write-protected behind transactional SECURITY DEFINER RPCs.

-- ============================================================================
-- 1. Missing FK / RLS Indexes & Redundant Answer Index Pruning
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_staff_reconciliation_matched_proctor_id
    ON public.staff_identity_reconciliation_queue (matched_proctor_id);

CREATE INDEX IF NOT EXISTS idx_staff_reconciliation_resolved_by
    ON public.staff_identity_reconciliation_queue (resolved_by);

CREATE INDEX IF NOT EXISTS idx_question_packages_mapel
    ON public.question_packages (mapel);

-- Exact duplicate of idx_exam_answers_attempt_rev (attempt_id, revision DESC) created in Migration 7
DROP INDEX IF EXISTS public.idx_exam_answers_attempt_revision;

-- ============================================================================
-- 2. Convert Safe Wrapper Helpers to SECURITY INVOKER + Single-Call Semantics
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(public.current_app_role() = 'ADMIN', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.is_student()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.current_student_id() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.is_teacher()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.current_teacher_id() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.current_proctor_id() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.can_write_exam_media_object(
    p_bucket TEXT,
    p_key TEXT,
    p_mime_type TEXT,
    p_size INT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_exam_media_storage_enabled()
       AND p_bucket = 'exam-media'
       AND (
           public.is_admin()
           OR public.is_teacher_for_package(pg_catalog.split_part(COALESCE(p_key, ''), '/', 2))
       )
       AND p_mime_type IN ('image/png', 'image/jpeg', 'image/webp')
       AND COALESCE(p_size, 0) BETWEEN 1 AND 2097152
       AND COALESCE(p_key, '') ~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$';
$$;

CREATE OR REPLACE FUNCTION public.rpc_get_server_time()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF public.current_app_role() IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: peran pengguna tidak aktif' USING ERRCODE = '42501';
    END IF;

    RETURN jsonb_build_object(
        'server_now', now(),
        'epoch_ms', floor(extract(epoch FROM now()) * 1000)::bigint
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_verify_admin_caller()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: sesi Admin aktif diperlukan' USING ERRCODE = '42501';
    END IF;

    RETURN jsonb_build_object(
        'is_admin', TRUE,
        'admin_user_id', (SELECT auth.uid())
    );
END;
$$;

-- ============================================================================
-- 3. Single-Pass RLS Predicate Helpers (Resolve Caller Entity ID Once)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_teacher_for_mapel(p_mapel TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_teacher_id TEXT := public.current_teacher_id();
BEGIN
    IF v_teacher_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.proctors p
        WHERE p.id_pengawas = v_teacher_id
          AND (
              '*' = ANY(p.assigned_mapel)
              OR EXISTS (
                  SELECT 1
                  FROM unnest(p.assigned_mapel) AS m
                  WHERE upper(btrim(m)) = upper(btrim(COALESCE(p_mapel, '')))
              )
          )
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_teacher_for_package(p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_teacher_id TEXT := public.current_teacher_id();
BEGIN
    IF v_teacher_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.question_packages qp
        JOIN public.proctors p ON p.id_pengawas = v_teacher_id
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
END;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_room(p_sesi_id TEXT, p_ruang_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.proctor_session_assignments psa
        JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
        JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
        WHERE psa.id_pengawas = v_proctor_id
          AND psa.sesi_id = p_sesi_id
          AND psa.ruang_id = p_ruang_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
          AND es.archived_at IS NULL
          AND rm.archived_at IS NULL
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_practice(p_kelas TEXT, p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.practice_proctor_assignments ppa
        JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
        WHERE ppa.id_pengawas = v_proctor_id
          AND ppa.paket_id = p_paket_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
          AND qp.archived_at IS NULL
          AND (
              upper(btrim(ppa.kelas)) = 'SEMUA'
              OR btrim(ppa.kelas) = btrim(COALESCE(p_kelas, ''))
          )
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_practice_student(p_id_siswa TEXT, p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.students s
        JOIN public.practice_proctor_assignments ppa ON ppa.paket_id = p_paket_id
        JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
        WHERE s.id_siswa = p_id_siswa
          AND ppa.id_pengawas = v_proctor_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
          AND qp.archived_at IS NULL
          AND (
              upper(btrim(ppa.kelas)) = 'SEMUA'
              OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
          )
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_student(p_id_siswa TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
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
          AND psa.id_pengawas = v_proctor_id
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
          AND ppa.id_pengawas = v_proctor_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
          AND qp.archived_at IS NULL
          AND (
              upper(btrim(ppa.kelas)) = 'SEMUA'
              OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
          )
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_attempt(p_attempt_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_proctor_id TEXT := public.current_proctor_id();
BEGIN
    IF v_proctor_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.exam_attempts ea
        WHERE ea.id = p_attempt_id
          AND (
              (
                  ea.mode = 'OFFICIAL'
                  AND EXISTS (
                      SELECT 1
                      FROM public.proctor_session_assignments psa
                      JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                      JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                      WHERE psa.id_pengawas = v_proctor_id
                        AND psa.sesi_id = ea.sesi_id
                        AND psa.ruang_id = ea.ruang_id
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                        AND es.archived_at IS NULL
                        AND rm.archived_at IS NULL
                  )
              )
              OR (
                  ea.mode = 'PRACTICE'
                  AND EXISTS (
                      SELECT 1
                      FROM public.students s
                      JOIN public.practice_proctor_assignments ppa ON ppa.paket_id = ea.paket_id
                      JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                      WHERE s.id_siswa = ea.id_siswa
                        AND ppa.id_pengawas = v_proctor_id
                        AND ppa.status = 'AKTIF'
                        AND ppa.archived_at IS NULL
                        AND qp.archived_at IS NULL
                        AND (
                            upper(btrim(ppa.kelas)) = 'SEMUA'
                            OR btrim(ppa.kelas) = btrim(COALESCE(s.kelas, ''))
                        )
                  )
              )
          )
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.student_can_access_package(p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_student_id TEXT := public.current_student_id();
BEGIN
    IF v_student_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.question_packages qp
        WHERE qp.paket_id = p_paket_id
          AND qp.archived_at IS NULL
    ) THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        WHERE ep.id_siswa = v_student_id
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
        WHERE ppa.id_siswa = v_student_id
          AND ppa.paket_id = p_paket_id
          AND ppa.status = 'AKTIF'
          AND ppa.archived_at IS NULL
    );
END;
$$;

-- ============================================================================
-- 4. Hardened Single-Pass Realtime Channel Authorization
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_subscribe_realtime_channel(p_channel_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_role       TEXT;
    v_prefix     TEXT;
    v_sesi_id    TEXT;
    v_ruang_id   TEXT;
    v_attempt_id UUID;
BEGIN
    IF v_uid IS NULL OR p_channel_name IS NULL OR btrim(p_channel_name) = '' THEN
        RETURN FALSE;
    END IF;

    v_prefix := split_part(p_channel_name, ':', 1);
    v_role := public.current_app_role();
    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_prefix = 'exam_session' THEN
        v_sesi_id := NULLIF(btrim(split_part(p_channel_name, ':', 2)), '');
        v_ruang_id := NULLIF(btrim(split_part(p_channel_name, ':', 3)), '');
        IF v_sesi_id IS NULL OR v_ruang_id IS NULL OR split_part(p_channel_name, ':', 4) <> '' THEN
            RETURN FALSE;
        END IF;

        IF v_role = 'ADMIN' THEN
            RETURN TRUE;
        END IF;

        IF v_role = 'PENGAWAS' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.proctors pr
                JOIN public.proctor_session_assignments psa
                  ON psa.id_pengawas = pr.id_pengawas
                JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                WHERE pr.auth_user_id = v_uid
                  AND pr.status = 'AKTIF'
                  AND pr.credential_state <> 'LOCKED'
                  AND pr.is_proctor = TRUE
                  AND psa.sesi_id = v_sesi_id
                  AND psa.ruang_id = v_ruang_id
                  AND psa.status = 'AKTIF'
                  AND psa.archived_at IS NULL
                  AND es.archived_at IS NULL
                  AND rm.archived_at IS NULL
            );
        END IF;

        RETURN FALSE;
    END IF;

    IF v_prefix = 'attempt_control' THEN
        IF split_part(p_channel_name, ':', 3) <> '' THEN
            RETURN FALSE;
        END IF;

        v_attempt_id := public.safe_try_uuid(split_part(p_channel_name, ':', 2));
        IF v_attempt_id IS NULL THEN
            RETURN FALSE;
        END IF;

        IF v_role = 'ADMIN' THEN
            RETURN TRUE;
        END IF;

        IF v_role = 'SISWA' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                JOIN public.students st ON st.id_siswa = ea.id_siswa
                JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                WHERE ea.id = v_attempt_id
                  AND st.auth_user_id = v_uid
                  AND st.status = 'AKTIF'
                  AND st.credential_state <> 'LOCKED'
                  AND qp.archived_at IS NULL
            );
        END IF;

        IF v_role = 'PENGAWAS' THEN
            RETURN EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                JOIN public.proctors pr ON pr.auth_user_id = v_uid
                WHERE ea.id = v_attempt_id
                  AND pr.status = 'AKTIF'
                  AND pr.credential_state <> 'LOCKED'
                  AND pr.is_proctor = TRUE
                  AND (
                      (
                          ea.mode = 'OFFICIAL'
                          AND EXISTS (
                              SELECT 1
                              FROM public.proctor_session_assignments psa
                              JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                              JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
                              WHERE psa.id_pengawas = pr.id_pengawas
                                AND psa.sesi_id = ea.sesi_id
                                AND psa.ruang_id = ea.ruang_id
                                AND psa.status = 'AKTIF'
                                AND psa.archived_at IS NULL
                                AND es.archived_at IS NULL
                                AND rm.archived_at IS NULL
                          )
                      )
                      OR (
                          ea.mode = 'PRACTICE'
                          AND EXISTS (
                              SELECT 1
                              FROM public.students st
                              JOIN public.practice_package_assignments pkg
                                ON pkg.id_siswa = st.id_siswa
                               AND pkg.paket_id = ea.paket_id
                              JOIN public.practice_proctor_assignments ppa
                                ON ppa.paket_id = ea.paket_id
                              JOIN public.question_packages qp ON qp.paket_id = ea.paket_id
                              WHERE st.id_siswa = ea.id_siswa
                                AND pkg.status = 'AKTIF'
                                AND pkg.archived_at IS NULL
                                AND qp.archived_at IS NULL
                                AND ppa.id_pengawas = pr.id_pengawas
                                AND ppa.status = 'AKTIF'
                                AND ppa.archived_at IS NULL
                                AND (
                                    upper(btrim(ppa.kelas)) = 'SEMUA'
                                    OR btrim(ppa.kelas) = btrim(COALESCE(st.kelas, ''))
                                )
                          )
                      )
                  )
            );
        END IF;

        RETURN FALSE;
    END IF;

    RETURN FALSE;
END;
$$;

-- ============================================================================
-- 5. Preserve Strict Least-Privilege Execution Grants
-- ============================================================================
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_student() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_get_server_time() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_verify_admin_caller() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher_for_mapel(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher_for_package(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_practice_student(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_student(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_attempt(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_can_access_package(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel(TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_student() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor() TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_server_time() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_verify_admin_caller() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher_for_mapel(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher_for_package(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_practice_student(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_student(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_attempt(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_can_access_package(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_subscribe_realtime_channel(TEXT) TO authenticated;
