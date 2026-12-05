-- Migration 2: Row Level Security (RLS), Column Privileges & Immutability Guards
-- Fixes CRIT-01 (no credential/token leakage), prevents cross-student/cross-room reads,
-- isolates questions.kunci_jawaban and exam_sessions.token from students,
-- and enforces append-only audit trails on violation_logs and activity_logs.

-- ============================================================================
-- 1. Enable RLS on All 18 Public Tables
-- ============================================================================
ALTER TABLE public.school_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctor_session_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_package_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.practice_proctor_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.violation_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exam_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.violation_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- 2. SECURITY DEFINER Authorization Helpers (Non-Recursive, Pinned search_path)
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
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_student_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT s.id_siswa
    FROM public.students s
    JOIN public.user_roles ur ON ur.user_id = s.auth_user_id
    WHERE s.auth_user_id = (SELECT auth.uid())
      AND s.status = 'AKTIF'
      AND ur.active = TRUE
      AND ur.role = 'SISWA'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_proctor_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT p.id_pengawas
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
    WHERE p.auth_user_id = (SELECT auth.uid())
      AND p.status = 'AKTIF'
      AND ur.active = TRUE
      AND ur.role = 'PENGAWAS'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(public.current_app_role() = 'ADMIN', FALSE);
$$;

CREATE OR REPLACE FUNCTION public.is_proctor()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(public.current_app_role() = 'PENGAWAS', FALSE)
       AND public.current_proctor_id() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.is_student()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(public.current_app_role() = 'SISWA', FALSE)
       AND public.current_student_id() IS NOT NULL;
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
           WHERE psa.id_pengawas = public.current_proctor_id()
             AND psa.sesi_id = p_sesi_id
             AND psa.ruang_id = p_ruang_id
             AND psa.status = 'AKTIF'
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
           WHERE ppa.id_pengawas = public.current_proctor_id()
             AND ppa.paket_id = p_paket_id
             AND ppa.status = 'AKTIF'
             AND (
                 upper(btrim(ppa.kelas)) = 'SEMUA'
                 OR btrim(ppa.kelas) = btrim(COALESCE(p_kelas, ''))
             )
       );
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_practice_student(p_id_siswa TEXT, p_paket_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_proctor()
       AND EXISTS (
           SELECT 1
           FROM public.students s
           WHERE s.id_siswa = p_id_siswa
             AND public.is_proctor_for_practice(s.kelas, p_paket_id)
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
               WHERE ep.id_siswa = p_id_siswa
                 AND ep.status = 'AKTIF'
                 AND psa.id_pengawas = public.current_proctor_id()
                 AND psa.status = 'AKTIF'
           )
           OR EXISTS (
               SELECT 1
               FROM public.practice_package_assignments pkg
               JOIN public.students s
                 ON s.id_siswa = pkg.id_siswa
               JOIN public.practice_proctor_assignments ppa
                 ON ppa.paket_id = pkg.paket_id
               WHERE pkg.id_siswa = p_id_siswa
                 AND pkg.status = 'AKTIF'
                 AND ppa.id_pengawas = public.current_proctor_id()
                 AND ppa.status = 'AKTIF'
                 AND (
                     upper(btrim(ppa.kelas)) = 'SEMUA'
                     OR btrim(ppa.kelas) = btrim(s.kelas)
                 )
           )
       );
$$;

CREATE OR REPLACE FUNCTION public.is_proctor_for_attempt(p_attempt_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_proctor()
       AND EXISTS (
           SELECT 1
           FROM public.exam_attempts ea
           WHERE ea.id = p_attempt_id
             AND (
                 (ea.mode = 'OFFICIAL' AND public.is_proctor_for_room(ea.sesi_id, ea.ruang_id))
                 OR (ea.mode = 'PRACTICE' AND public.is_proctor_for_practice_student(ea.id_siswa, ea.paket_id))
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
       AND (
           EXISTS (
               SELECT 1
               FROM public.exam_participants ep
               JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
               WHERE ep.id_siswa = public.current_student_id()
                 AND ep.paket_id = p_paket_id
                 AND ep.status = 'AKTIF'
                 AND es.status = 'AKTIF'
           )
           OR EXISTS (
               SELECT 1
               FROM public.practice_package_assignments ppa
               WHERE ppa.id_siswa = public.current_student_id()
                 AND ppa.paket_id = p_paket_id
                 AND ppa.status = 'AKTIF'
           )
       );
$$;

-- Restrict helper execution strictly to authenticated users
REVOKE ALL ON FUNCTION public.touch_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_question_package_id() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_student_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_proctor_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_student() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_practice_student(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_student(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_proctor_for_attempt(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.student_can_access_package(TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_student_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_proctor_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_student() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_room(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_practice(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_practice_student(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_student(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_proctor_for_attempt(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.student_can_access_package(TEXT) TO authenticated;

-- ============================================================================
-- 3. Explicit REVOKE & Least-Privilege Column / Table GRANTs
-- ============================================================================
REVOKE ALL ON
    public.school_settings,
    public.rooms,
    public.user_roles,
    public.students,
    public.proctors,
    public.question_packages,
    public.questions,
    public.exam_sessions,
    public.exam_participants,
    public.proctor_session_assignments,
    public.practice_package_assignments,
    public.practice_proctor_assignments,
    public.exam_attempts,
    public.exam_answers,
    public.violation_states,
    public.exam_results,
    public.violation_logs,
    public.activity_logs
FROM PUBLIC, anon, authenticated;

-- Admin-editable master & configuration tables (enforced by RLS below)
GRANT SELECT, INSERT, UPDATE, DELETE ON
    public.school_settings,
    public.rooms,
    public.students,
    public.proctors,
    public.question_packages,
    public.exam_sessions,
    public.exam_participants,
    public.proctor_session_assignments,
    public.practice_package_assignments,
    public.practice_proctor_assignments
TO authenticated;

-- RBAC registry: client read-only (only service/admin migrations mutate roles)
GRANT SELECT ON public.user_roles TO authenticated;

-- Questions: NEVER grant direct SELECT on kunci_jawaban to anon or authenticated!
GRANT SELECT (
    id,
    package_id,
    paket_id,
    id_soal,
    urutan,
    jenis_soal,
    pertanyaan_html,
    opsi_a,
    opsi_b,
    opsi_c,
    opsi_d,
    opsi_e,
    media_keys,
    poin,
    status,
    created_at,
    updated_at
) ON public.questions TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.questions TO authenticated;

-- Exam runtime & audit tables: direct DML revoked; mutated strictly via SECURITY DEFINER RPCs
GRANT SELECT ON
    public.exam_attempts,
    public.exam_answers,
    public.exam_results,
    public.violation_logs,
    public.activity_logs
TO authenticated;

-- Violation states: omit active_token_hash from direct SELECT
GRANT SELECT (
    attempt_id,
    violation_count,
    violation_tokens_used,
    reentry_tokens_used,
    token_purpose,
    token_expires_at,
    pending_grace_until,
    pending_reason,
    is_blocked,
    is_stopped,
    last_heartbeat_at,
    last_violation_reason,
    updated_at
) ON public.violation_states TO authenticated;

-- Harden future schema objects against PostgreSQL default PUBLIC/anon grants
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon;

-- ============================================================================
-- 4. Append-Only Audit Immutability Trigger (violation_logs & activity_logs)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Audit log %.% is append-only; % is prohibited for role %',
            TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, current_user
            USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_audit_log_mutation() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_violation_logs_append_only
    BEFORE UPDATE OR DELETE ON public.violation_logs
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

CREATE TRIGGER trg_activity_logs_append_only
    BEFORE UPDATE OR DELETE ON public.activity_logs
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- ============================================================================
-- 5. Row Level Security Policies per Table
-- ============================================================================

-- 5.1 school_settings
CREATE POLICY school_settings_select_policy ON public.school_settings
    FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) IS NOT NULL);

CREATE POLICY school_settings_admin_write_policy ON public.school_settings
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.2 rooms
CREATE POLICY rooms_select_policy ON public.rooms
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (SELECT public.is_proctor())
        OR (
            (SELECT public.is_student())
            AND EXISTS (
                SELECT 1
                FROM public.exam_participants ep
                WHERE ep.ruang_id = rooms.ruang_id
                  AND ep.id_siswa = (SELECT public.current_student_id())
                  AND ep.status = 'AKTIF'
            )
        )
    );

CREATE POLICY rooms_admin_write_policy ON public.rooms
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.3 user_roles
CREATE POLICY user_roles_select_policy ON public.user_roles
    FOR SELECT TO authenticated
    USING (
        user_id = (SELECT auth.uid())
        OR (SELECT public.is_admin())
    );

-- 5.4 students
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
            AND public.is_proctor_for_student(students.id_siswa)
        )
    );

CREATE POLICY students_admin_write_policy ON public.students
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.5 proctors
CREATE POLICY proctors_select_policy ON public.proctors
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND auth_user_id = (SELECT auth.uid())
        )
    );

CREATE POLICY proctors_admin_write_policy ON public.proctors
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.6 question_packages
CREATE POLICY question_packages_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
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
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.exam_participants ep
                    JOIN public.proctor_session_assignments psa
                      ON psa.sesi_id = ep.sesi_id
                     AND psa.ruang_id = ep.ruang_id
                    WHERE ep.paket_id = question_packages.paket_id
                      AND psa.id_pengawas = (SELECT public.current_proctor_id())
                      AND psa.status = 'AKTIF'
                )
            )
        )
    );

CREATE POLICY question_packages_admin_write_policy ON public.question_packages
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.7 questions (kunci_jawaban still blocked via column GRANT; active attempt only for SISWA)
CREATE POLICY questions_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND questions.status = 'AKTIF'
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

CREATE POLICY questions_admin_write_policy ON public.questions
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.8 exam_sessions (hidden from SISWA direct table reads so session token cannot be queried)
CREATE POLICY exam_sessions_select_policy ON public.exam_sessions
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND EXISTS (
                SELECT 1
                FROM public.proctor_session_assignments psa
                WHERE psa.id_pengawas = (SELECT public.current_proctor_id())
                  AND psa.sesi_id = exam_sessions.sesi_id
                  AND psa.status = 'AKTIF'
            )
        )
    );

CREATE POLICY exam_sessions_admin_write_policy ON public.exam_sessions
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.9 exam_participants
CREATE POLICY exam_participants_select_policy ON public.exam_participants
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
        )
        OR (
            (SELECT public.is_proctor())
            AND public.is_proctor_for_room(exam_participants.sesi_id, exam_participants.ruang_id)
        )
    );

CREATE POLICY exam_participants_admin_write_policy ON public.exam_participants
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.10 proctor_session_assignments
CREATE POLICY proctor_session_assignments_select_policy ON public.proctor_session_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND id_pengawas = (SELECT public.current_proctor_id())
        )
    );

CREATE POLICY proctor_session_assignments_admin_write_policy ON public.proctor_session_assignments
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.11 practice_package_assignments
CREATE POLICY practice_package_assignments_select_policy ON public.practice_package_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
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
    );

CREATE POLICY practice_package_assignments_admin_write_policy ON public.practice_package_assignments
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.12 practice_proctor_assignments
CREATE POLICY practice_proctor_assignments_select_policy ON public.practice_proctor_assignments
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND id_pengawas = (SELECT public.current_proctor_id())
        )
    );

CREATE POLICY practice_proctor_assignments_admin_write_policy ON public.practice_proctor_assignments
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- 5.13 exam_attempts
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
            AND public.is_proctor_for_attempt(exam_attempts.id)
        )
    );

-- 5.14 exam_answers (students can view only their own draft/saved answers; admins can export)
CREATE POLICY exam_answers_select_policy ON public.exam_answers
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.id = exam_answers.attempt_id
                  AND ea.id_siswa = (SELECT public.current_student_id())
            )
        )
    );

-- 5.15 violation_states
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
            AND public.is_proctor_for_attempt(violation_states.attempt_id)
        )
    );

-- 5.16 exam_results (hides OFFICIAL scores from students when show_score_after_submit = FALSE)
CREATE POLICY exam_results_select_policy ON public.exam_results
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND (
                (mode = 'OFFICIAL' AND public.is_proctor_for_room(exam_results.sesi_id, exam_results.ruang_id))
                OR (mode = 'PRACTICE' AND public.is_proctor_for_practice(exam_results.kelas, exam_results.paket_id))
            )
        )
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
            AND archived_at IS NULL
            AND (
                mode = 'PRACTICE'
                OR EXISTS (
                    SELECT 1
                    FROM public.exam_sessions es
                    WHERE es.sesi_id = exam_results.sesi_id
                      AND es.show_score_after_submit = TRUE
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.question_packages qp
                    WHERE qp.paket_id = exam_results.paket_id
                      AND qp.show_score_after_submit = TRUE
                )
            )
        )
    );

-- 5.17 violation_logs
CREATE POLICY violation_logs_select_policy ON public.violation_logs
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND (
                (sesi_id IS NOT NULL AND public.is_proctor_for_room(violation_logs.sesi_id, violation_logs.ruang_id))
                OR (sesi_id IS NULL AND public.is_proctor_for_practice_student(violation_logs.id_siswa, violation_logs.paket_id))
            )
        )
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
        )
    );

-- 5.18 activity_logs
CREATE POLICY activity_logs_select_policy ON public.activity_logs
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_proctor())
            AND (
                (sesi_id IS NOT NULL AND public.is_proctor_for_room(activity_logs.sesi_id, activity_logs.ruang_id))
                OR (
                    sesi_id IS NULL
                    AND activity_logs.paket_id IS NOT NULL
                    AND activity_logs.id_siswa IS NOT NULL
                    AND public.is_proctor_for_practice_student(activity_logs.id_siswa, activity_logs.paket_id)
                )
            )
        )
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
        )
    );
