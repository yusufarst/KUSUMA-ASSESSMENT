-- Migration 6 (Phase 6 — Production Backend Advisor Security & Performance Hardening):
-- Derived from manual audit of all 66/67 InsForge Backend Advisor findings on mas-mlati-staging.
-- Safe for InsForge transactional migration runner (no explicit BEGIN/COMMIT/ROLLBACK or CONCURRENTLY).
--
-- Scope (Verified Low-Risk, Non-Destructive Hardening Only):
-- 1. Create all 7 missing foreign-key covering indexes (`missing-fk-index`).
-- 2. Create all 5 missing RLS policy filter column indexes (`missing-rls-index`).
-- 3. Tighten `public.is_exam_media_storage_enabled()` so unprovisioned / inactive /
--    must_change_password=TRUE sessions always evaluate fail-closed (FALSE).
-- 4. Tighten `public.rpc_admin_link_provisioned_account(...)` and
--    `public.rpc_admin_record_credential_reset(...)` with explicit cross-entity / cross-role
--    `auth_user_id` collision guards BEFORE mutating `public.user_roles`.
--
-- Intentionally Preserved (Not Blindly Modified):
-- - All intentional `SECURITY DEFINER` exam/proctor/admin/RLS helper functions and their
--   `authenticated` EXECUTE grants (all pin `SET search_path = pg_catalog, public, pg_temp` and
--   revoke `PUBLIC`/`anon`).
-- - `public.auth_rate_limits` RLS enabled with 0 client policies (`REVOKE ALL` from client roles).
-- - Intentional read-only `SELECT`-only RLS policies on runtime/audit/RBAC tables.
-- - Pre-provisioned exam-day indexes currently at 0 scans (`unused-index`, 208 kB total).

-- ============================================================================
-- 1. Missing Foreign-Key Covering Indexes (7 findings)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_exam_attempts_paket_id
    ON public.exam_attempts (paket_id);

CREATE INDEX IF NOT EXISTS idx_exam_attempts_ruang_id
    ON public.exam_attempts (ruang_id);

CREATE INDEX IF NOT EXISTS idx_exam_participants_ruang_id
    ON public.exam_participants (ruang_id);

CREATE INDEX IF NOT EXISTS idx_proctor_session_assignments_ruang_id
    ON public.proctor_session_assignments (ruang_id);

CREATE INDEX IF NOT EXISTS idx_activity_logs_actor_user_id
    ON public.activity_logs (actor_user_id);

CREATE INDEX IF NOT EXISTS idx_violation_logs_actor_user_id
    ON public.violation_logs (actor_user_id);

CREATE INDEX IF NOT EXISTS idx_exam_media_assets_uploaded_by
    ON public.exam_media_assets (uploaded_by);

-- ============================================================================
-- 2. Missing RLS Policy Filter Column Indexes (5 findings)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_activity_logs_paket_id
    ON public.activity_logs (paket_id);

CREATE INDEX IF NOT EXISTS idx_violation_logs_paket_id
    ON public.violation_logs (paket_id);

CREATE INDEX IF NOT EXISTS idx_exam_results_kelas
    ON public.exam_results (kelas);

CREATE INDEX IF NOT EXISTS idx_exam_results_archived_at
    ON public.exam_results (archived_at);

CREATE INDEX IF NOT EXISTS idx_exam_media_assets_bucket
    ON public.exam_media_assets (bucket);

-- ============================================================================
-- 3. Defense-in-Depth Hardening of SECURITY DEFINER Helpers & Admin RPCs
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_exam_media_storage_enabled()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.current_app_role() IS NOT NULL
       AND EXISTS (
        SELECT 1
        FROM public.school_settings ss
        WHERE ss.key = 'exam_media_storage_enabled'
          AND lower(btrim(ss.value)) = 'true'
    );
$$;

REVOKE ALL ON FUNCTION public.is_exam_media_storage_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_exam_media_storage_enabled() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_link_provisioned_account(
    p_auth_user_id UUID,
    p_role TEXT,
    p_entity_id TEXT,
    p_nama TEXT,
    p_username TEXT,
    p_kelas TEXT DEFAULT NULL,
    p_nis TEXT DEFAULT NULL,
    p_must_change_password BOOLEAN DEFAULT TRUE,
    p_mark_pin_printed BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT := upper(btrim(COALESCE(p_role, '')));
    v_entity_id TEXT := btrim(COALESCE(p_entity_id, ''));
    v_nama      TEXT := btrim(COALESCE(p_nama, ''));
    v_username  TEXT := btrim(COALESCE(p_username, ''));
    v_kelas     TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_nis       TEXT := NULLIF(btrim(COALESCE(p_nis, '')), '');
    v_state     TEXT := CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
    v_prev_uid  UUID;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat menautkan akun' USING ERRCODE = '42501';
    END IF;

    IF p_auth_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_auth_user_id) THEN
        RAISE EXCEPTION 'ID pengguna auth.users tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    IF v_role NOT IN ('SISWA', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' OR v_nama = '' OR v_username = '' THEN
        RAISE EXCEPTION 'Parameter akun tidak lengkap atau peran tidak valid' USING ERRCODE = '22023';
    END IF;

    IF v_role = 'SISWA' AND v_kelas IS NULL THEN
        RAISE EXCEPTION 'Kelas wajib diisi untuk akun SISWA' USING ERRCODE = '22023';
    END IF;

    -- Prevent rebinding an auth_user_id already linked to a different role or entity
    IF EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = p_auth_user_id
          AND (
              ur.role <> v_role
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
          AND NOT (v_role = 'PENGAWAS' AND lower(btrim(p.id_pengawas)) = lower(v_entity_id))
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: auth_user_id sudah tertaut ke entitas lain (%)' , v_entity_id
            USING ERRCODE = '42501';
    END IF;

    IF v_role = 'SISWA' THEN
        SELECT s.auth_user_id INTO v_prev_uid
        FROM public.students s
        WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id)
        LIMIT 1;
    ELSIF v_role = 'PENGAWAS' THEN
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

    IF v_prev_uid IS NOT NULL AND v_prev_uid <> p_auth_user_id THEN
        DELETE FROM public.user_roles WHERE user_id = v_prev_uid;
    ELSE
        v_prev_uid := NULL;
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
    ELSIF v_role = 'PENGAWAS' THEN
        INSERT INTO public.proctors (
            auth_user_id,
            id_pengawas,
            nama,
            username,
            status,
            credential_state,
            initial_pin_printed_at
        )
        VALUES (
            p_auth_user_id,
            v_entity_id,
            v_nama,
            v_username,
            'AKTIF',
            v_state,
            CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE NULL END
        )
        ON CONFLICT (id_pengawas) DO UPDATE
        SET
            auth_user_id           = EXCLUDED.auth_user_id,
            nama                   = EXCLUDED.nama,
            username               = EXCLUDED.username,
            status                 = 'AKTIF',
            credential_state       = v_state,
            initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.proctors.initial_pin_printed_at),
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
        'must_change_password', CASE WHEN v_role = 'ADMIN' THEN COALESCE(p_must_change_password, FALSE) ELSE COALESCE(p_must_change_password, TRUE) END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_link_provisioned_account(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_link_provisioned_account(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN) TO authenticated;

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

    IF v_role NOT IN ('SISWA', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' THEN
        RAISE EXCEPTION 'Peran atau ID entitas tidak valid' USING ERRCODE = '22023';
    END IF;

    IF p_new_auth_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_new_auth_user_id) THEN
        RAISE EXCEPTION 'Akun auth.users pengganti tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    -- Prevent rebinding an auth_user_id already linked to a different role or entity
    IF EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = p_new_auth_user_id
          AND (
              ur.role <> v_role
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
          AND NOT (v_role = 'PENGAWAS' AND lower(btrim(p.id_pengawas)) = lower(v_entity_id))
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
    ELSIF v_role = 'PENGAWAS' THEN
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

    IF v_prev_uid IS NOT NULL AND v_prev_uid <> p_new_auth_user_id THEN
        DELETE FROM public.user_roles WHERE user_id = v_prev_uid;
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

    IF v_role = 'SISWA' THEN
        UPDATE public.students
        SET
            auth_user_id           = p_new_auth_user_id,
            credential_state       = v_new_state,
            initial_pin_printed_at = CASE WHEN COALESCE(p_mark_pin_printed, FALSE) THEN now() ELSE initial_pin_printed_at END,
            updated_at             = now()
        WHERE lower(btrim(id_siswa)) = lower(v_entity_id);
    ELSIF v_role = 'PENGAWAS' THEN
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

-- ============================================================================
-- 4. Rollback Instructions (Non-Destructive Manual Recovery)
-- ============================================================================
-- To revert Migration 6 safely without touching table data:
--   DROP INDEX IF EXISTS public.idx_exam_attempts_paket_id;
--   DROP INDEX IF EXISTS public.idx_exam_attempts_ruang_id;
--   DROP INDEX IF EXISTS public.idx_exam_participants_ruang_id;
--   DROP INDEX IF EXISTS public.idx_proctor_session_assignments_ruang_id;
--   DROP INDEX IF EXISTS public.idx_activity_logs_actor_user_id;
--   DROP INDEX IF EXISTS public.idx_violation_logs_actor_user_id;
--   DROP INDEX IF EXISTS public.idx_exam_media_assets_uploaded_by;
--   DROP INDEX IF EXISTS public.idx_activity_logs_paket_id;
--   DROP INDEX IF EXISTS public.idx_violation_logs_paket_id;
--   DROP INDEX IF EXISTS public.idx_exam_results_kelas;
--   DROP INDEX IF EXISTS public.idx_exam_results_archived_at;
--   DROP INDEX IF EXISTS public.idx_exam_media_assets_bucket;
-- And restore the prior function definitions of `is_exam_media_storage_enabled`,
-- `rpc_admin_link_provisioned_account`, and `rpc_admin_record_credential_reset`
-- from `migrations/20261119130500_phase1b-auth-storage-realtime.sql`.
