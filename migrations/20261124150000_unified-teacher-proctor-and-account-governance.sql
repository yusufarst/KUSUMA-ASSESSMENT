-- Migration 9: Unified Teacher (GURU) & Proctor (PENGAWAS) Identity,
-- Multi-Capability Authorization, Staff Reconciliation Queue, and Last-Admin Guard.
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK, no CONCURRENTLY, no DROP TABLE).

-- ============================================================================
-- 1. Extend user_roles, proctors, and question_packages for Unified Staff Identity
-- ============================================================================
ALTER TABLE public.user_roles
    DROP CONSTRAINT IF EXISTS user_roles_role_check;

DO $$
DECLARE
    v_con_name TEXT;
BEGIN
    FOR v_con_name IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.user_roles'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* '\yrole\y'
    LOOP
        EXECUTE format('ALTER TABLE public.user_roles DROP CONSTRAINT %I', v_con_name);
    END LOOP;
END $$;

ALTER TABLE public.user_roles
    ADD CONSTRAINT user_roles_role_check
    CHECK (role IN ('ADMIN', 'GURU', 'PENGAWAS', 'SISWA'));

ALTER TABLE public.proctors
    ADD COLUMN IF NOT EXISTS is_teacher BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_proctor BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS assigned_mapel TEXT[] NOT NULL DEFAULT '{}'::text[],
    ADD COLUMN IF NOT EXISTS staff_nip TEXT,
    ADD COLUMN IF NOT EXISTS identity_status TEXT NOT NULL DEFAULT 'VERIFIED';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.proctors'::regclass
          AND conname = 'proctors_identity_status_check'
    ) THEN
        ALTER TABLE public.proctors
            ADD CONSTRAINT proctors_identity_status_check
            CHECK (identity_status IN ('VERIFIED', 'NEEDS_REVIEW'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_proctors_staff_nip_ci
    ON public.proctors (lower(btrim(staff_nip)))
    WHERE staff_nip IS NOT NULL AND btrim(staff_nip) <> '';

ALTER TABLE public.question_packages
    ADD COLUMN IF NOT EXISTS owner_staff_id TEXT
    REFERENCES public.proctors(id_pengawas) ON UPDATE CASCADE ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_question_packages_owner_staff
    ON public.question_packages (owner_staff_id)
    WHERE owner_staff_id IS NOT NULL;

-- ============================================================================
-- 2. Staff Identity Reconciliation Queue (Admin-Only, Zero Auto-Relink)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.staff_identity_reconciliation_queue (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_batch       TEXT NOT NULL CHECK (btrim(source_batch) <> ''),
    source_id_pengawas TEXT NOT NULL CHECK (btrim(source_id_pengawas) <> ''),
    source_nama        TEXT NOT NULL CHECK (btrim(source_nama) <> ''),
    source_username    TEXT NOT NULL CHECK (btrim(source_username) <> ''),
    matched_proctor_id TEXT REFERENCES public.proctors(id_pengawas) ON UPDATE CASCADE ON DELETE SET NULL,
    conflict_reason    TEXT NOT NULL CHECK (btrim(conflict_reason) <> ''),
    status             TEXT NOT NULL DEFAULT 'PENDING'
                       CHECK (status IN ('PENDING', 'RESOLVED_LINKED', 'RESOLVED_NEW', 'IGNORED')),
    notes              TEXT NOT NULL DEFAULT '',
    resolved_by        UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    resolved_at        TIMESTAMPTZ,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_staff_reconciliation_status
    ON public.staff_identity_reconciliation_queue (status, created_at DESC);

DROP TRIGGER IF EXISTS trg_staff_reconciliation_updated_at ON public.staff_identity_reconciliation_queue;
CREATE TRIGGER trg_staff_reconciliation_updated_at
    BEFORE UPDATE ON public.staff_identity_reconciliation_queue
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.staff_identity_reconciliation_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.staff_identity_reconciliation_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.staff_identity_reconciliation_queue TO authenticated;

DROP POLICY IF EXISTS staff_reconciliation_admin_policy ON public.staff_identity_reconciliation_queue;
CREATE POLICY staff_reconciliation_admin_policy ON public.staff_identity_reconciliation_queue
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

-- ============================================================================
-- 3. Capability-Aware Authorization Helpers (Least-Privilege & Single-Pass)
-- ============================================================================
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
      AND p.credential_state <> 'LOCKED'
      AND p.is_proctor = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND ur.role = 'PENGAWAS'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.current_teacher_id()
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
      AND p.credential_state <> 'LOCKED'
      AND p.is_teacher = TRUE
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND ur.role = 'GURU'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_teacher()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(public.current_app_role() = 'GURU', FALSE)
       AND public.current_teacher_id() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.is_teacher_for_mapel(p_mapel TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_teacher()
       AND EXISTS (
           SELECT 1
           FROM public.proctors p
           WHERE p.id_pengawas = public.current_teacher_id()
             AND (
                 '*' = ANY(p.assigned_mapel)
                 OR EXISTS (
                     SELECT 1
                     FROM unnest(p.assigned_mapel) AS m
                     WHERE upper(btrim(m)) = upper(btrim(COALESCE(p_mapel, '')))
                 )
             )
       );
$$;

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

REVOKE ALL ON FUNCTION public.current_teacher_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher_for_mapel(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_teacher_for_package(TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.current_teacher_id() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher_for_mapel(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_teacher_for_package(TEXT) TO authenticated;

-- ============================================================================
-- 4. RLS Policies & RPCs for Unified Teacher Workspace (Zero Admin Escalation)
-- ============================================================================
DROP POLICY IF EXISTS proctors_select_policy ON public.proctors;
CREATE POLICY proctors_select_policy ON public.proctors
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.current_app_role()) IN ('PENGAWAS', 'GURU')
            AND auth_user_id = (SELECT auth.uid())
        )
    );

CREATE OR REPLACE FUNCTION public.trg_fn_question_packages_default_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF public.is_teacher() AND NEW.owner_staff_id IS NULL THEN
        NEW.owner_staff_id := public.current_teacher_id();
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_question_packages_default_owner() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_question_packages_default_owner ON public.question_packages;
CREATE TRIGGER trg_question_packages_default_owner
    BEFORE INSERT ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_question_packages_default_owner();

DROP POLICY IF EXISTS question_packages_teacher_select_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_select_policy ON public.question_packages
    FOR SELECT TO authenticated
    USING ((SELECT public.is_teacher_for_package(question_packages.paket_id)));

DROP POLICY IF EXISTS question_packages_teacher_insert_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_insert_policy ON public.question_packages
    FOR INSERT TO authenticated
    WITH CHECK (
        (SELECT public.is_teacher())
        AND (owner_staff_id IS NULL OR owner_staff_id = (SELECT public.current_teacher_id()))
        AND (SELECT public.is_teacher_for_mapel(mapel))
    );

DROP POLICY IF EXISTS question_packages_teacher_update_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_update_policy ON public.question_packages
    FOR UPDATE TO authenticated
    USING ((SELECT public.is_teacher_for_package(question_packages.paket_id)))
    WITH CHECK ((SELECT public.is_teacher_for_mapel(mapel)));

DROP POLICY IF EXISTS question_packages_teacher_delete_policy ON public.question_packages;
CREATE POLICY question_packages_teacher_delete_policy ON public.question_packages
    FOR DELETE TO authenticated
    USING ((SELECT public.is_teacher_for_package(question_packages.paket_id)));

DROP POLICY IF EXISTS questions_teacher_select_policy ON public.questions;
CREATE POLICY questions_teacher_select_policy ON public.questions
    FOR SELECT TO authenticated
    USING ((SELECT public.is_teacher_for_package(questions.paket_id)));

DROP POLICY IF EXISTS questions_teacher_write_policy ON public.questions;
CREATE POLICY questions_teacher_write_policy ON public.questions
    FOR ALL TO authenticated
    USING ((SELECT public.is_teacher_for_package(questions.paket_id)))
    WITH CHECK ((SELECT public.is_teacher_for_package(questions.paket_id)));

DROP POLICY IF EXISTS exam_media_assets_teacher_write_policy ON public.exam_media_assets;
CREATE POLICY exam_media_assets_teacher_write_policy ON public.exam_media_assets
    FOR ALL TO authenticated
    USING ((SELECT public.is_teacher_for_package(exam_media_assets.paket_id)))
    WITH CHECK ((SELECT public.is_teacher_for_package(exam_media_assets.paket_id)));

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
        WHERE v_clean_paket IS NULL OR q.paket_id = v_clean_paket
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
    WHERE (p_paket_ids IS NULL OR ea.paket_id = ANY(p_paket_ids))
      AND (public.is_admin() OR public.is_teacher_for_package(ea.paket_id))
    GROUP BY ea.paket_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_package_attempt_summary(TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_package_attempt_summary(TEXT[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_write_exam_media_object(
    p_bucket TEXT,
    p_key TEXT,
    p_mime_type TEXT,
    p_size INT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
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

REVOKE ALL ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) TO authenticated;

-- Preserves Migration 8 single-pass performance for SISWA & PENGAWAS while adding GURU branch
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
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_proctor = TRUE
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.practice_proctor_assignments ppa
                      WHERE ppa.id_pengawas = pr.id_pengawas
                        AND ppa.paket_id = v_paket_id
                        AND ppa.status = 'AKTIF'
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.exam_participants ep
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND psa.ruang_id = ep.ruang_id
                      WHERE ep.paket_id = v_paket_id
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea
              ON ea.id_siswa = st.id_siswa
            LEFT JOIN public.violation_states vs
              ON vs.attempt_id = ea.id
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
-- 5. Last-Admin Guard Trigger & Admin Status RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_guard_last_active_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_other_admins INT := 0;
BEGIN
    IF OLD.role = 'ADMIN' AND OLD.active = TRUE THEN
        IF TG_OP = 'DELETE' OR NEW.active = FALSE OR NEW.role <> 'ADMIN' THEN
            SELECT count(*)::int INTO v_other_admins
            FROM public.user_roles ur
            WHERE ur.role = 'ADMIN'
              AND ur.active = TRUE
              AND ur.user_id <> OLD.user_id;

            IF v_other_admins < 1 THEN
                RAISE EXCEPTION 'Akses dilindungi: akun Administrator aktif terakhir tidak boleh dinonaktifkan atau dihapus.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_guard_last_active_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_last_active_admin ON public.user_roles;
CREATE TRIGGER trg_guard_last_active_admin
    BEFORE UPDATE OR DELETE ON public.user_roles
    FOR EACH ROW EXECUTE FUNCTION public.trg_fn_guard_last_active_admin();

CREATE OR REPLACE FUNCTION public.rpc_admin_set_admin_account_status(
    p_target_user_id UUID,
    p_active BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_caller UUID := (SELECT auth.uid());
    v_ur     public.user_roles%ROWTYPE;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat mengubah status akun Administrator.' USING ERRCODE = '42501';
    END IF;

    IF p_target_user_id IS NULL THEN
        RAISE EXCEPTION 'Target user_id wajib diisi.' USING ERRCODE = '22023';
    END IF;

    IF p_target_user_id = v_caller AND COALESCE(p_active, FALSE) = FALSE THEN
        RAISE EXCEPTION 'Untuk mencegah penguncian sistem, Anda tidak dapat menonaktifkan akun Administrator sendiri.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ur
    FROM public.user_roles ur
    WHERE ur.user_id = p_target_user_id
      AND ur.role = 'ADMIN'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Akun Administrator target tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.user_roles
    SET active = COALESCE(p_active, TRUE),
        updated_at = now()
    WHERE user_id = p_target_user_id;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        COALESCE(v_ur.linked_entity_id, p_target_user_id::text),
        'ADMIN_TOGGLE_ADMIN_STATUS',
        'Status akun Administrator ' || COALESCE(v_ur.linked_entity_id, p_target_user_id::text) || ' diubah menjadi ' || CASE WHEN COALESCE(p_active, TRUE) THEN 'AKTIF' ELSE 'NONAKTIF' END,
        v_caller
    );

    RETURN jsonb_build_object(
        'updated', TRUE,
        'user_id', p_target_user_id,
        'linked_entity_id', v_ur.linked_entity_id,
        'active', COALESCE(p_active, TRUE)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_admin_account_status(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_admin_account_status(UUID, BOOLEAN) TO authenticated;

-- ============================================================================
-- 6. Unified Login, Context, Password Change, Provisioning & Role-Switching RPCs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_resolve_login_identifier(
    p_identifier TEXT,
    p_role_hint TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ident          TEXT := lower(btrim(COALESCE(p_identifier, '')));
    v_hint           TEXT := upper(btrim(COALESCE(p_role_hint, '')));
    v_rec            RECORD;
    v_effective_role TEXT;
BEGIN
    IF v_ident = '' OR length(v_ident) > 120 THEN
        RETURN jsonb_build_object('found', FALSE);
    END IF;

    IF v_hint NOT IN ('', 'SISWA', 'STUDENT', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'ADMIN', 'STAFF') THEN
        RETURN jsonb_build_object('found', FALSE);
    END IF;

    IF v_hint IN ('', 'SISWA', 'STUDENT') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            ur.role,
            s.id_siswa AS linked_entity_id,
            s.nama AS display_name,
            s.kelas,
            s.credential_state,
            ur.must_change_password
        INTO v_rec
        FROM public.students s
        JOIN public.user_roles ur ON ur.user_id = s.auth_user_id
        JOIN auth.users au ON au.id = s.auth_user_id
        WHERE s.status = 'AKTIF'
          AND s.credential_state <> 'LOCKED'
          AND ur.role = 'SISWA'
          AND ur.active = TRUE
          AND (
              lower(btrim(s.username)) = v_ident
              OR lower(btrim(s.id_siswa)) = v_ident
              OR (s.nis IS NOT NULL AND lower(btrim(s.nis)) = v_ident)
          )
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'role', v_rec.role,
                'linked_entity_id', v_rec.linked_entity_id,
                'display_name', v_rec.display_name,
                'kelas', v_rec.kelas,
                'credential_state', v_rec.credential_state,
                'must_change_password', v_rec.must_change_password,
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb
            );
        END IF;
    END IF;

    IF v_hint IN ('', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'STAFF') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            ur.role,
            p.id_pengawas AS linked_entity_id,
            p.nama AS display_name,
            NULL::text AS kelas,
            p.credential_state,
            ur.must_change_password,
            p.is_teacher,
            p.is_proctor,
            p.assigned_mapel
        INTO v_rec
        FROM public.proctors p
        JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
        JOIN auth.users au ON au.id = p.auth_user_id
        WHERE p.status = 'AKTIF'
          AND p.credential_state <> 'LOCKED'
          AND ur.role IN ('GURU', 'PENGAWAS')
          AND ur.active = TRUE
          AND (p.is_teacher = TRUE OR p.is_proctor = TRUE)
          AND (
              lower(btrim(p.username)) = v_ident
              OR lower(btrim(p.id_pengawas)) = v_ident
              OR (p.staff_nip IS NOT NULL AND lower(btrim(p.staff_nip)) = v_ident)
          )
        LIMIT 1;

        IF FOUND THEN
            v_effective_role := v_rec.role;
            IF v_effective_role = 'GURU' AND NOT v_rec.is_teacher AND v_rec.is_proctor THEN
                v_effective_role := 'PENGAWAS';
            ELSIF v_effective_role = 'PENGAWAS' AND NOT v_rec.is_proctor AND v_rec.is_teacher THEN
                v_effective_role := 'GURU';
            END IF;

            RETURN jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'role', v_effective_role,
                'linked_entity_id', v_rec.linked_entity_id,
                'display_name', v_rec.display_name,
                'kelas', v_rec.kelas,
                'credential_state', v_rec.credential_state,
                'must_change_password', v_rec.must_change_password,
                'is_teacher', v_rec.is_teacher,
                'is_proctor', v_rec.is_proctor,
                'assigned_mapel', to_jsonb(COALESCE(v_rec.assigned_mapel, '{}'::text[]))
            );
        END IF;
    END IF;

    IF v_hint IN ('', 'ADMIN', 'STAFF') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            ur.role,
            COALESCE(ur.linked_entity_id, au.id::text) AS linked_entity_id,
            COALESCE(NULLIF(btrim(au.profile->>'name'), ''), 'Administrator') AS display_name,
            NULL::text AS kelas,
            'ACTIVE'::text AS credential_state,
            ur.must_change_password
        INTO v_rec
        FROM public.user_roles ur
        JOIN auth.users au ON au.id = ur.user_id
        WHERE ur.role = 'ADMIN'
          AND ur.active = TRUE
          AND (
              lower(btrim(au.email)) = v_ident
              OR lower(btrim(COALESCE(ur.linked_entity_id, ''))) = v_ident
              OR lower(btrim(COALESCE(au.profile->>'username', ''))) = v_ident
          )
        LIMIT 1;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'role', v_rec.role,
                'linked_entity_id', v_rec.linked_entity_id,
                'display_name', v_rec.display_name,
                'kelas', v_rec.kelas,
                'credential_state', v_rec.credential_state,
                'must_change_password', v_rec.must_change_password,
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb
            );
        END IF;
    END IF;

    RETURN jsonb_build_object('found', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_login_identifier(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_my_auth_context()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_ur         public.user_roles%ROWTYPE;
    v_state      TEXT := 'NONE';
    v_nama       TEXT := NULL;
    v_is_teacher BOOLEAN := FALSE;
    v_is_proctor BOOLEAN := FALSE;
    v_mapel      TEXT[] := '{}'::text[];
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
            'assigned_mapel', '[]'::jsonb
        );
    END IF;

    IF v_ur.role = 'SISWA' THEN
        SELECT s.credential_state, s.nama INTO v_state, v_nama
        FROM public.students s
        WHERE s.auth_user_id = v_uid
        LIMIT 1;
    ELSIF v_ur.role IN ('PENGAWAS', 'GURU') THEN
        SELECT p.credential_state, p.nama, p.is_teacher, p.is_proctor, COALESCE(p.assigned_mapel, '{}'::text[])
        INTO v_state, v_nama, v_is_teacher, v_is_proctor, v_mapel
        FROM public.proctors p
        WHERE p.auth_user_id = v_uid
        LIMIT 1;
    ELSE
        v_state := 'ACTIVE';
    END IF;

    RETURN jsonb_build_object(
        'user_id', v_uid,
        'has_role', TRUE,
        'role', v_ur.role,
        'linked_entity_id', v_ur.linked_entity_id,
        'display_name', v_nama,
        'must_change_password', v_ur.must_change_password,
        'credential_state', COALESCE(v_state, 'ACTIVE'),
        'is_teacher', COALESCE(v_is_teacher, FALSE),
        'is_proctor', COALESCE(v_is_proctor, FALSE),
        'assigned_mapel', to_jsonb(COALESCE(v_mapel, '{}'::text[]))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_my_auth_context() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_my_auth_context() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_service_complete_password_change(
    p_old_auth_user_id UUID,
    p_new_auth_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_old_ur     public.user_roles%ROWTYPE;
    v_nama       TEXT := '';
    v_kelas      TEXT := '';
    v_is_teacher BOOLEAN := FALSE;
    v_is_proctor BOOLEAN := FALSE;
    v_mapel      TEXT[] := '{}'::text[];
BEGIN
    IF p_old_auth_user_id IS NULL OR p_new_auth_user_id IS NULL OR p_old_auth_user_id = p_new_auth_user_id THEN
        RAISE EXCEPTION 'ID akun rotasi sandi tidak valid' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_old_ur
    FROM public.user_roles ur
    WHERE ur.user_id = p_old_auth_user_id
      AND ur.active = TRUE
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peran pengguna awal tidak aktif atau tidak ditemukan' USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_new_auth_user_id) THEN
        RAISE EXCEPTION 'Kredensial baru belum tersedia di auth.users' USING ERRCODE = 'P0002';
    END IF;

    -- Insert replacement user_roles row BEFORE deleting old row so trg_guard_last_active_admin stays satisfied
    INSERT INTO public.user_roles (
        user_id,
        role,
        linked_entity_id,
        active,
        must_change_password
    )
    VALUES (
        p_new_auth_user_id,
        v_old_ur.role,
        v_old_ur.linked_entity_id,
        TRUE,
        FALSE
    );

    DELETE FROM public.user_roles WHERE user_id = p_old_auth_user_id;

    IF v_old_ur.role = 'SISWA' THEN
        UPDATE public.students
        SET
            auth_user_id     = p_new_auth_user_id,
            credential_state = 'ACTIVE',
            updated_at       = now()
        WHERE auth_user_id = p_old_auth_user_id
        RETURNING nama, kelas INTO v_nama, v_kelas;
    ELSIF v_old_ur.role IN ('PENGAWAS', 'GURU') THEN
        UPDATE public.proctors
        SET
            auth_user_id     = p_new_auth_user_id,
            credential_state = 'ACTIVE',
            updated_at       = now()
        WHERE auth_user_id = p_old_auth_user_id
        RETURNING nama, is_teacher, is_proctor, COALESCE(assigned_mapel, '{}'::text[])
        INTO v_nama, v_is_teacher, v_is_proctor, v_mapel;
    ELSE
        SELECT COALESCE(profile->>'name', 'Administrator') INTO v_nama
        FROM auth.users WHERE id = p_new_auth_user_id;
    END IF;

    INSERT INTO public.activity_logs (
        id_siswa,
        nama,
        kelas,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        CASE WHEN v_old_ur.role = 'SISWA' THEN v_old_ur.linked_entity_id ELSE NULL END,
        COALESCE(v_nama, COALESCE(v_old_ur.linked_entity_id, '')),
        COALESCE(v_kelas, ''),
        'USER_COMPLETE_PASSWORD_CHANGE',
        'Pengguna menyelesaikan pembaruan kata sandi wajib; status akun aktif',
        p_new_auth_user_id
    );

    RETURN jsonb_build_object(
        'password_changed', TRUE,
        'user_id', p_new_auth_user_id,
        'role', v_old_ur.role,
        'linked_entity_id', v_old_ur.linked_entity_id,
        'must_change_password', FALSE,
        'credential_state', 'ACTIVE',
        'is_teacher', COALESCE(v_is_teacher, FALSE),
        'is_proctor', COALESCE(v_is_proctor, FALSE),
        'assigned_mapel', to_jsonb(COALESCE(v_mapel, '{}'::text[]))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_service_complete_password_change(UUID, UUID) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.rpc_admin_link_provisioned_account(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN);

CREATE OR REPLACE FUNCTION public.rpc_admin_link_provisioned_account(
    p_auth_user_id UUID,
    p_role TEXT,
    p_entity_id TEXT,
    p_nama TEXT,
    p_username TEXT,
    p_kelas TEXT DEFAULT NULL,
    p_nis TEXT DEFAULT NULL,
    p_must_change_password BOOLEAN DEFAULT TRUE,
    p_mark_pin_printed BOOLEAN DEFAULT FALSE,
    p_is_teacher BOOLEAN DEFAULT NULL,
    p_is_proctor BOOLEAN DEFAULT NULL,
    p_assigned_mapel TEXT[] DEFAULT NULL,
    p_staff_nip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role       TEXT := upper(btrim(COALESCE(p_role, '')));
    v_entity_id  TEXT := btrim(COALESCE(p_entity_id, ''));
    v_nama       TEXT := btrim(COALESCE(p_nama, ''));
    v_username   TEXT := btrim(COALESCE(p_username, ''));
    v_kelas      TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_nis        TEXT := NULLIF(btrim(COALESCE(p_nis, '')), '');
    v_staff_nip  TEXT := NULLIF(btrim(COALESCE(p_staff_nip, '')), '');
    v_is_teacher BOOLEAN := COALESCE(p_is_teacher, v_role = 'GURU');
    v_is_proctor BOOLEAN := COALESCE(p_is_proctor, v_role = 'PENGAWAS');
    v_mapel      TEXT[] := COALESCE(p_assigned_mapel, '{}'::text[]);
    v_state      TEXT := CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
    v_prev_uid   UUID;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat menautkan akun' USING ERRCODE = '42501';
    END IF;

    IF p_auth_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_auth_user_id) THEN
        RAISE EXCEPTION 'ID pengguna auth.users tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    IF v_role NOT IN ('SISWA', 'GURU', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' OR v_nama = '' OR v_username = '' THEN
        RAISE EXCEPTION 'Parameter akun tidak lengkap atau peran tidak valid' USING ERRCODE = '22023';
    END IF;

    IF v_role = 'SISWA' AND v_kelas IS NULL THEN
        RAISE EXCEPTION 'Kelas wajib diisi untuk akun SISWA' USING ERRCODE = '22023';
    END IF;

    IF v_role IN ('GURU', 'PENGAWAS') AND NOT v_is_teacher AND NOT v_is_proctor THEN
        RAISE EXCEPTION 'Staf wajib memiliki minimal satu kemampuan: Guru atau Pengawas.' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = p_auth_user_id
          AND (
              (ur.role <> v_role AND NOT (ur.role IN ('GURU', 'PENGAWAS') AND v_role IN ('GURU', 'PENGAWAS')))
              OR lower(btrim(COALESCE(ur.linked_entity_id, ''))) <> lower(v_entity_id)
          )
    )
    OR EXISTS (
        SELECT 1
        FROM public.students s
        WHERE s.auth_user_id = p_auth_user_id
          AND NOT (v_role = 'SISWA' AND lower(btrim(s.id_siswa)) = lower(v_entity_id))
    )
    OR EXISTS (
        SELECT 1
        FROM public.proctors p
        WHERE p.auth_user_id = p_auth_user_id
          AND NOT (v_role IN ('GURU', 'PENGAWAS') AND lower(btrim(p.id_pengawas)) = lower(v_entity_id))
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: auth_user_id sudah tertaut ke entitas lain (%)', v_entity_id
            USING ERRCODE = '42501';
    END IF;

    IF v_role = 'SISWA' THEN
        SELECT s.auth_user_id INTO v_prev_uid
        FROM public.students s
        WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id)
        LIMIT 1;
    ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
        SELECT p.auth_user_id INTO v_prev_uid
        FROM public.proctors p
        WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id)
        LIMIT 1;
    ELSE
        SELECT ur.user_id INTO v_prev_uid
        FROM public.user_roles ur
        WHERE ur.role = 'ADMIN'
          AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id)
        LIMIT 1;
    END IF;

    INSERT INTO public.user_roles (
        user_id,
        role,
        linked_entity_id,
        active,
        must_change_password
    )
    VALUES (
        p_auth_user_id,
        v_role,
        v_entity_id,
        TRUE,
        CASE WHEN v_role = 'ADMIN' THEN COALESCE(p_must_change_password, FALSE) ELSE COALESCE(p_must_change_password, TRUE) END
    )
    ON CONFLICT (user_id) DO UPDATE
    SET
        role                 = EXCLUDED.role,
        linked_entity_id     = EXCLUDED.linked_entity_id,
        active               = TRUE,
        must_change_password = EXCLUDED.must_change_password,
        updated_at           = now();

    IF v_prev_uid IS NOT NULL AND v_prev_uid <> p_auth_user_id THEN
        DELETE FROM public.user_roles WHERE user_id = v_prev_uid;
    ELSE
        v_prev_uid := NULL;
    END IF;

    IF v_role = 'SISWA' THEN
        INSERT INTO public.students (
            auth_user_id,
            id_siswa,
            nis,
            nama,
            kelas,
            username,
            status,
            credential_state,
            initial_pin_printed_at
        )
        VALUES (
            p_auth_user_id,
            v_entity_id,
            v_nis,
            v_nama,
            v_kelas,
            v_username,
            'AKTIF',
            v_state,
            CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE NULL END
        )
        ON CONFLICT (id_siswa) DO UPDATE
        SET
            auth_user_id           = EXCLUDED.auth_user_id,
            nis                    = COALESCE(EXCLUDED.nis, public.students.nis),
            nama                   = EXCLUDED.nama,
            kelas                  = EXCLUDED.kelas,
            username               = EXCLUDED.username,
            status                 = 'AKTIF',
            credential_state       = v_state,
            initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.students.initial_pin_printed_at),
            updated_at             = now();
    ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
        INSERT INTO public.proctors (
            auth_user_id,
            id_pengawas,
            nama,
            username,
            status,
            credential_state,
            initial_pin_printed_at,
            is_teacher,
            is_proctor,
            assigned_mapel,
            staff_nip,
            identity_status
        )
        VALUES (
            p_auth_user_id,
            v_entity_id,
            v_nama,
            v_username,
            'AKTIF',
            v_state,
            CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE NULL END,
            v_is_teacher,
            v_is_proctor,
            v_mapel,
            v_staff_nip,
            'VERIFIED'
        )
        ON CONFLICT (id_pengawas) DO UPDATE
        SET
            auth_user_id           = EXCLUDED.auth_user_id,
            nama                   = EXCLUDED.nama,
            username               = EXCLUDED.username,
            status                 = 'AKTIF',
            credential_state       = v_state,
            initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.proctors.initial_pin_printed_at),
            is_teacher             = EXCLUDED.is_teacher,
            is_proctor             = EXCLUDED.is_proctor,
            assigned_mapel         = EXCLUDED.assigned_mapel,
            staff_nip              = COALESCE(EXCLUDED.staff_nip, public.proctors.staff_nip),
            identity_status        = 'VERIFIED',
            updated_at             = now();
    END IF;

    INSERT INTO public.activity_logs (
        id_siswa,
        nama,
        kelas,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
        v_nama,
        COALESCE(v_kelas, ''),
        'ADMIN_PROVISION_ACCOUNT',
        'Akun ' || v_role || ' (' || v_entity_id || ') diprovisikan melalui Auth API resmi',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'provisioned', TRUE,
        'user_id', p_auth_user_id,
        'previous_auth_user_id', v_prev_uid,
        'role', v_role,
        'linked_entity_id', v_entity_id,
        'username', v_username,
        'credential_state', CASE WHEN v_role = 'ADMIN' THEN 'ACTIVE' ELSE v_state END,
        'must_change_password', CASE WHEN v_role = 'ADMIN' THEN COALESCE(p_must_change_password, FALSE) ELSE COALESCE(p_must_change_password, TRUE) END,
        'is_teacher', v_is_teacher,
        'is_proctor', v_is_proctor,
        'assigned_mapel', to_jsonb(v_mapel)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_link_provisioned_account(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, TEXT[], TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_link_provisioned_account(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, TEXT[], TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_record_credential_reset(
    p_target_role TEXT,
    p_entity_id TEXT,
    p_new_auth_user_id UUID,
    p_mark_pin_printed BOOLEAN DEFAULT FALSE,
    p_unlock BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT := upper(btrim(COALESCE(p_target_role, '')));
    v_entity_id TEXT := btrim(COALESCE(p_entity_id, ''));
    v_prev_uid  UUID;
    v_nama      TEXT := '';
    v_kelas     TEXT := '';
    v_new_state TEXT := CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat mereset kredensial' USING ERRCODE = '42501';
    END IF;

    IF v_role NOT IN ('SISWA', 'GURU', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' THEN
        RAISE EXCEPTION 'Peran atau ID entitas tidak valid' USING ERRCODE = '22023';
    END IF;

    IF p_new_auth_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_new_auth_user_id) THEN
        RAISE EXCEPTION 'Akun auth.users pengganti tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = p_new_auth_user_id
          AND (
              (ur.role <> v_role AND NOT (ur.role IN ('GURU', 'PENGAWAS') AND v_role IN ('GURU', 'PENGAWAS')))
              OR lower(btrim(COALESCE(ur.linked_entity_id, ''))) <> lower(v_entity_id)
          )
    )
    OR EXISTS (
        SELECT 1
        FROM public.students s
        WHERE s.auth_user_id = p_new_auth_user_id
          AND NOT (v_role = 'SISWA' AND lower(btrim(s.id_siswa)) = lower(v_entity_id))
    )
    OR EXISTS (
        SELECT 1
        FROM public.proctors p
        WHERE p.auth_user_id = p_new_auth_user_id
          AND NOT (v_role IN ('GURU', 'PENGAWAS') AND lower(btrim(p.id_pengawas)) = lower(v_entity_id))
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: auth_user_id pengganti sudah tertaut ke entitas lain (%)' , v_entity_id
            USING ERRCODE = '42501';
    END IF;

    IF v_role = 'SISWA' THEN
        SELECT s.auth_user_id, s.nama, s.kelas
        INTO v_prev_uid, v_nama, v_kelas
        FROM public.students s
        WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id)
        FOR UPDATE;
    ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
        SELECT p.auth_user_id, p.nama, ''::text
        INTO v_prev_uid, v_nama, v_kelas
        FROM public.proctors p
        WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id)
        FOR UPDATE;
    ELSE
        SELECT ur.user_id, COALESCE(au.profile->>'name', 'Administrator'), ''::text
        INTO v_prev_uid, v_nama, v_kelas
        FROM public.user_roles ur
        JOIN auth.users au ON au.id = ur.user_id
        WHERE ur.role = 'ADMIN'
          AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id)
        FOR UPDATE;
    END IF;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Entitas % (%) tidak ditemukan', v_role, v_entity_id USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.user_roles (
        user_id,
        role,
        linked_entity_id,
        active,
        must_change_password
    )
    VALUES (
        p_new_auth_user_id,
        v_role,
        v_entity_id,
        COALESCE(p_unlock, TRUE),
        TRUE
    )
    ON CONFLICT (user_id) DO UPDATE
    SET
        role                 = EXCLUDED.role,
        linked_entity_id     = EXCLUDED.linked_entity_id,
        active               = EXCLUDED.active,
        must_change_password = TRUE,
        updated_at           = now();

    IF v_prev_uid IS NOT NULL AND v_prev_uid <> p_new_auth_user_id THEN
        DELETE FROM public.user_roles WHERE user_id = v_prev_uid;
    END IF;

    IF v_role = 'SISWA' THEN
        UPDATE public.students
        SET
            auth_user_id           = p_new_auth_user_id,
            credential_state       = v_new_state,
            initial_pin_printed_at = CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE initial_pin_printed_at END,
            updated_at             = now()
        WHERE lower(btrim(id_siswa)) = lower(v_entity_id);
    ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
        UPDATE public.proctors
        SET
            auth_user_id           = p_new_auth_user_id,
            credential_state       = v_new_state,
            initial_pin_printed_at = CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE initial_pin_printed_at END,
            updated_at             = now()
        WHERE lower(btrim(id_pengawas)) = lower(v_entity_id);
    END IF;

    INSERT INTO public.activity_logs (
        id_siswa,
        nama,
        kelas,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
        v_nama,
        COALESCE(v_kelas, ''),
        'ADMIN_RESET_CREDENTIAL',
        'Rotasi kredensial ' || v_role || ' (' || v_entity_id || ', state=' || v_new_state || ')',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'reset', TRUE,
        'user_id', p_new_auth_user_id,
        'previous_auth_user_id', CASE WHEN v_prev_uid <> p_new_auth_user_id THEN v_prev_uid ELSE NULL END,
        'role', v_role,
        'linked_entity_id', v_entity_id,
        'credential_state', v_new_state,
        'must_change_password', TRUE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_record_credential_reset(TEXT, TEXT, UUID, BOOLEAN, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_record_credential_reset(TEXT, TEXT, UUID, BOOLEAN, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_set_staff_capabilities(
    p_id_pengawas TEXT,
    p_is_teacher BOOLEAN,
    p_is_proctor BOOLEAN,
    p_assigned_mapel TEXT[] DEFAULT NULL,
    p_staff_nip TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id      TEXT := btrim(COALESCE(p_id_pengawas, ''));
    v_proc    public.proctors%ROWTYPE;
    v_role    TEXT;
    v_mapel   TEXT[] := COALESCE(p_assigned_mapel, '{}'::text[]);
    v_nip     TEXT := NULLIF(btrim(COALESCE(p_staff_nip, '')), '');
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat mengatur peran Guru & Pengawas.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_proc
    FROM public.proctors p
    WHERE lower(btrim(p.id_pengawas)) = lower(v_id)
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Staf (%) tidak ditemukan.', v_id USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.proctors
    SET
        is_teacher     = COALESCE(p_is_teacher, FALSE),
        is_proctor     = COALESCE(p_is_proctor, FALSE),
        assigned_mapel = CASE WHEN p_assigned_mapel IS NULL THEN assigned_mapel ELSE v_mapel END,
        staff_nip      = CASE WHEN p_staff_nip IS NULL THEN staff_nip ELSE v_nip END,
        status         = CASE WHEN NOT COALESCE(p_is_teacher, FALSE) AND NOT COALESCE(p_is_proctor, FALSE) THEN 'NONAKTIF' ELSE 'AKTIF' END,
        updated_at     = now()
    WHERE id = v_proc.id
    RETURNING * INTO v_proc;

    IF v_proc.auth_user_id IS NOT NULL THEN
        SELECT ur.role INTO v_role
        FROM public.user_roles ur
        WHERE ur.user_id = v_proc.auth_user_id;

        IF NOT v_proc.is_teacher AND NOT v_proc.is_proctor THEN
            UPDATE public.user_roles
            SET active = FALSE, updated_at = now()
            WHERE user_id = v_proc.auth_user_id;
        ELSE
            IF v_role = 'GURU' AND NOT v_proc.is_teacher AND v_proc.is_proctor THEN
                v_role := 'PENGAWAS';
            ELSIF v_role = 'PENGAWAS' AND NOT v_proc.is_proctor AND v_proc.is_teacher THEN
                v_role := 'GURU';
            ELSIF v_role IS NULL OR v_role NOT IN ('GURU', 'PENGAWAS') THEN
                v_role := CASE WHEN v_proc.is_teacher THEN 'GURU' ELSE 'PENGAWAS' END;
            END IF;

            UPDATE public.user_roles
            SET role = v_role, active = TRUE, updated_at = now()
            WHERE user_id = v_proc.auth_user_id;
        END IF;
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        v_proc.nama,
        'ADMIN_UPDATE_STAFF_CAPABILITIES',
        'Kemampuan staf ' || v_proc.id_pengawas || ': GURU=' || v_proc.is_teacher::text || ', PENGAWAS=' || v_proc.is_proctor::text,
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'updated', TRUE,
        'id_pengawas', v_proc.id_pengawas,
        'auth_user_id', v_proc.auth_user_id,
        'is_teacher', v_proc.is_teacher,
        'is_proctor', v_proc.is_proctor,
        'assigned_mapel', to_jsonb(COALESCE(v_proc.assigned_mapel, '{}'::text[])),
        'active_role', v_role
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_staff_capabilities(TEXT, BOOLEAN, BOOLEAN, TEXT[], TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_staff_capabilities(TEXT, BOOLEAN, BOOLEAN, TEXT[], TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_switch_my_staff_role(p_target_role TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_target TEXT := upper(btrim(COALESCE(p_target_role, '')));
    v_ur     public.user_roles%ROWTYPE;
    v_proc   public.proctors%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Autentikasi diperlukan.' USING ERRCODE = '42501';
    END IF;

    IF v_target NOT IN ('GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Target peran staf tidak valid (%).', p_target_role USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ur
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
    FOR UPDATE;

    IF NOT FOUND OR v_ur.must_change_password = TRUE OR v_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Perpindahan peran hanya tersedia untuk akun Guru/Pengawas aktif.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_proc
    FROM public.proctors p
    WHERE p.auth_user_id = v_uid
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Profil staf aktif tidak ditemukan.' USING ERRCODE = '42501';
    END IF;

    IF v_target = 'GURU' AND NOT v_proc.is_teacher THEN
        RAISE EXCEPTION 'Akses ditolak: akun Anda belum memiliki hak akses Guru.' USING ERRCODE = '42501';
    END IF;

    IF v_target = 'PENGAWAS' AND NOT v_proc.is_proctor THEN
        RAISE EXCEPTION 'Akses ditolak: akun Anda belum ditugaskan sebagai Pengawas Ruang.' USING ERRCODE = '42501';
    END IF;

    UPDATE public.user_roles
    SET role = v_target, updated_at = now()
    WHERE user_id = v_uid;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        v_proc.nama,
        'STAFF_ROLE_SWITCH',
        'Staf ' || v_proc.id_pengawas || ' beralih mode peran aktif: ' || v_ur.role || ' -> ' || v_target,
        v_uid
    );

    RETURN jsonb_build_object(
        'switched', TRUE,
        'user_id', v_uid,
        'role', v_target,
        'linked_entity_id', v_proc.id_pengawas,
        'is_teacher', v_proc.is_teacher,
        'is_proctor', v_proc.is_proctor,
        'assigned_mapel', to_jsonb(COALESCE(v_proc.assigned_mapel, '{}'::text[]))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_switch_my_staff_role(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_switch_my_staff_role(TEXT) TO authenticated;
