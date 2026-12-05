-- Migration 4 (Phase 1B Final Hardening):
-- Supported Auth API Provisioning & Bootstrap Bridge, Server-Side Password Change Enforcement,
-- Distributed Rate Limiting, Fail-Closed Storage Registry, and Fail-Closed Realtime Outbox
-- Prepared locally for mas-mlati-staging; DO NOT apply remotely until Approval Gate 1B.

-- ============================================================================
-- 1. Safe Utility & Server-Side Auth Context Enforcement Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.safe_try_uuid(p_text TEXT)
RETURNS UUID
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p_text IS NOT NULL
         AND btrim(p_text) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        THEN btrim(p_text)::uuid
        ELSE NULL
    END;
$$;

REVOKE ALL ON FUNCTION public.safe_try_uuid(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.safe_try_uuid(TEXT) TO authenticated;

-- Exposes whether caller must complete mandatory password change before using exam/admin APIs
CREATE OR REPLACE FUNCTION public.is_password_change_required()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.user_roles ur
        WHERE ur.user_id = (SELECT auth.uid())
          AND ur.active = TRUE
          AND ur.must_change_password = TRUE
    );
$$;

REVOKE ALL ON FUNCTION public.is_password_change_required() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_password_change_required() TO authenticated;

-- Redefine Phase 1 role/actor helpers cleanly via CREATE OR REPLACE FUNCTION (preserving Phase 1 migrations untouched)
-- Any user with `must_change_password = TRUE` is blocked server-side across every RLS policy and operational RPC.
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
      AND s.credential_state <> 'LOCKED'
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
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
      AND p.credential_state <> 'LOCKED'
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
      AND ur.role = 'PENGAWAS'
    LIMIT 1;
$$;

-- Allows authenticated caller (even while must_change_password = TRUE) to inspect their own onboarding/lock state
CREATE OR REPLACE FUNCTION public.rpc_get_my_auth_context()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_ur   public.user_roles%ROWTYPE;
    v_state TEXT := 'NONE';
    v_nama  TEXT := NULL;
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
            'credential_state', 'UNLINKED'
        );
    END IF;

    IF v_ur.role = 'SISWA' THEN
        SELECT s.credential_state, s.nama INTO v_state, v_nama
        FROM public.students s
        WHERE s.auth_user_id = v_uid
        LIMIT 1;
    ELSIF v_ur.role = 'PENGAWAS' THEN
        SELECT p.credential_state, p.nama INTO v_state, v_nama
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
        'credential_state', COALESCE(v_state, 'ACTIVE')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_my_auth_context() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_my_auth_context() TO authenticated;

-- ============================================================================
-- 2. Distributed Sliding-Window Rate Limiting (Edge Cold-Start Safe)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.auth_rate_limits (
    rate_key          TEXT PRIMARY KEY CHECK (btrim(rate_key) <> ''),
    failure_count     INT NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
    window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until      TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.auth_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.auth_rate_limits FROM PUBLIC, anon, authenticated;

-- Service-only rate-limit evaluator (revoked from PUBLIC, anon, authenticated)
CREATE OR REPLACE FUNCTION public.rpc_check_and_record_login_attempt(
    p_ident_key TEXT,
    p_ip_key TEXT,
    p_op TEXT,
    p_ident_max_failures INT DEFAULT 5,
    p_ip_max_failures INT DEFAULT 15,
    p_window_seconds INT DEFAULT 60,
    p_cooldown_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now          TIMESTAMPTZ := now();
    v_op           TEXT := upper(btrim(COALESCE(p_op, 'CHECK')));
    v_win_sec      INT := GREATEST(10, LEAST(3600, COALESCE(p_window_seconds, 60)));
    v_cool_sec     INT := GREATEST(30, LEAST(3600, COALESCE(p_cooldown_seconds, 300)));
    v_ident_max    INT := GREATEST(1, LEAST(50, COALESCE(p_ident_max_failures, 5)));
    v_ip_max       INT := GREATEST(1, LEAST(200, COALESCE(p_ip_max_failures, 15)));
    v_rec          RECORD;
    v_key          TEXT;
    v_max_for_key  INT;
    v_retry_sec    INT := 0;
    v_blocked      BOOLEAN := FALSE;
    v_new_count    INT;
    v_new_lock     TIMESTAMPTZ;
BEGIN
    IF v_op NOT IN ('CHECK', 'FAIL', 'RESET') THEN
        RAISE EXCEPTION 'Operasi rate-limit tidak valid: %', p_op USING ERRCODE = '22023';
    END IF;

    IF v_op = 'RESET' THEN
        DELETE FROM public.auth_rate_limits
        WHERE rate_key IN (p_ident_key, p_ip_key);
        RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0);
    END IF;

    FOR v_key, v_max_for_key IN
        SELECT k, m FROM (VALUES
            (NULLIF(btrim(COALESCE(p_ident_key, '')), ''), v_ident_max),
            (NULLIF(btrim(COALESCE(p_ip_key, '')), ''), v_ip_max)
        ) AS t(k, m)
        WHERE k IS NOT NULL
    LOOP
        IF v_op = 'CHECK' THEN
            SELECT * INTO v_rec
            FROM public.auth_rate_limits
            WHERE rate_key = v_key;

            IF FOUND AND v_rec.locked_until IS NOT NULL AND v_rec.locked_until > v_now THEN
                v_blocked := TRUE;
                v_retry_sec := GREATEST(v_retry_sec, CEIL(EXTRACT(EPOCH FROM (v_rec.locked_until - v_now)))::int);
            END IF;
        ELSE
            INSERT INTO public.auth_rate_limits (rate_key, failure_count, window_started_at, locked_until, updated_at)
            VALUES (v_key, 0, v_now, NULL, v_now)
            ON CONFLICT (rate_key) DO NOTHING;

            SELECT * INTO v_rec
            FROM public.auth_rate_limits
            WHERE rate_key = v_key
            FOR UPDATE;

            IF v_rec.locked_until IS NOT NULL AND v_rec.locked_until > v_now THEN
                v_blocked := TRUE;
                v_retry_sec := GREATEST(v_retry_sec, CEIL(EXTRACT(EPOCH FROM (v_rec.locked_until - v_now)))::int);
            ELSE
                IF v_rec.window_started_at < v_now - make_interval(secs => v_win_sec) THEN
                    v_new_count := 1;
                    v_rec.window_started_at := v_now;
                ELSE
                    v_new_count := v_rec.failure_count + 1;
                END IF;

                IF v_new_count >= v_max_for_key THEN
                    v_new_lock := v_now + make_interval(secs => v_cool_sec);
                    v_blocked := TRUE;
                    v_retry_sec := GREATEST(v_retry_sec, v_cool_sec);
                ELSE
                    v_new_lock := NULL;
                END IF;

                UPDATE public.auth_rate_limits
                SET
                    failure_count     = v_new_count,
                    window_started_at = v_rec.window_started_at,
                    locked_until      = v_new_lock,
                    updated_at        = v_now
                WHERE rate_key = v_key;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'allowed', NOT v_blocked,
        'retry_after_seconds', CASE WHEN v_blocked THEN GREATEST(1, v_retry_sec) ELSE 0 END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_check_and_record_login_attempt(TEXT, TEXT, TEXT, INT, INT, INT, INT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 3. Supported Auth Bridge RPCs (Read-Only auth.users; Zero Direct SQL Writes)
-- ============================================================================

-- 3.1 Service-only resolver used by Edge Function `auth-resolve-login`.
-- Revoked from PUBLIC, anon, authenticated so internal `.mas.sman1mlati.local` mappings cannot be queried directly.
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
    v_ident TEXT := lower(btrim(COALESCE(p_identifier, '')));
    v_hint  TEXT := upper(btrim(COALESCE(p_role_hint, '')));
    v_rec   RECORD;
BEGIN
    IF v_ident = '' OR length(v_ident) > 120 THEN
        RETURN jsonb_build_object('found', FALSE);
    END IF;

    IF v_hint NOT IN ('', 'SISWA', 'STUDENT', 'PENGAWAS', 'PROCTOR', 'ADMIN', 'STAFF') THEN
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
                'must_change_password', v_rec.must_change_password
            );
        END IF;
    END IF;

    IF v_hint IN ('', 'PENGAWAS', 'PROCTOR', 'STAFF') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            ur.role,
            p.id_pengawas AS linked_entity_id,
            p.nama AS display_name,
            NULL::text AS kelas,
            p.credential_state,
            ur.must_change_password
        INTO v_rec
        FROM public.proctors p
        JOIN public.user_roles ur ON ur.user_id = p.auth_user_id
        JOIN auth.users au ON au.id = p.auth_user_id
        WHERE p.status = 'AKTIF'
          AND p.credential_state <> 'LOCKED'
          AND ur.role = 'PENGAWAS'
          AND ur.active = TRUE
          AND (
              lower(btrim(p.username)) = v_ident
              OR lower(btrim(p.id_pengawas)) = v_ident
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
                'must_change_password', v_rec.must_change_password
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
                'must_change_password', v_rec.must_change_password
            );
        END IF;
    END IF;

    RETURN jsonb_build_object('found', FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_login_identifier(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- 3.2 Verifies caller's JWT is an active Admin (with must_change_password = FALSE)
CREATE OR REPLACE FUNCTION public.rpc_verify_admin_caller()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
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

REVOKE ALL ON FUNCTION public.rpc_verify_admin_caller() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_verify_admin_caller() TO authenticated;

-- 3.3 First-admin bootstrap RPC (service-only, advisory locked, fails closed once 1 active Admin exists)
CREATE OR REPLACE FUNCTION public.rpc_service_bootstrap_first_admin(
    p_auth_user_id UUID,
    p_entity_id TEXT,
    p_nama TEXT,
    p_username TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_entity_id TEXT := btrim(COALESCE(p_entity_id, ''));
    v_nama      TEXT := btrim(COALESCE(p_nama, ''));
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('mas_v4_bootstrap_first_admin'));

    IF EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'ADMIN' AND active = TRUE)
       OR EXISTS (
           SELECT 1 FROM public.school_settings ss
           WHERE ss.key = 'auth_first_admin_bootstrapped'
             AND lower(btrim(ss.value)) = 'true'
       )
    THEN
        RAISE EXCEPTION 'Bootstrap ditolak: administrator sekolah sudah terdaftar' USING ERRCODE = '42501';
    END IF;

    IF p_auth_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_auth_user_id) THEN
        RAISE EXCEPTION 'Akun auth.users untuk bootstrap admin tidak ditemukan' USING ERRCODE = 'P0002';
    END IF;

    IF v_entity_id = '' OR v_nama = '' THEN
        RAISE EXCEPTION 'ID admin dan nama wajib diisi' USING ERRCODE = '22023';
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
        'ADMIN',
        v_entity_id,
        TRUE,
        FALSE
    );

    INSERT INTO public.school_settings (key, value, description)
    VALUES (
        'auth_first_admin_bootstrapped',
        'true',
        'Kunci permanen satu-kali setelah admin pertama berhasil dibuat'
    )
    ON CONFLICT (key) DO UPDATE
    SET
        value      = 'true',
        updated_at = now();

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        v_nama,
        'BOOTSTRAP_FIRST_ADMIN',
        'Admin pertama (' || v_entity_id || ', username=' || btrim(COALESCE(p_username, '')) || ') didaftarkan melalui bootstrap terautentikasi',
        p_auth_user_id
    );

    RETURN jsonb_build_object(
        'bootstrapped', TRUE,
        'user_id', p_auth_user_id,
        'role', 'ADMIN',
        'linked_entity_id', v_entity_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_service_bootstrap_first_admin(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- 3.4 Links an Auth user created via official InsForge Auth REST API to public RBAC/entity tables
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

-- 3.5 Relinks target entity to rotated auth_user_id after Admin credential reset via Auth REST API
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

-- 3.6 Service-only transition clearing must_change_password = FALSE after verified Auth API password rotation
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
    v_old_ur public.user_roles%ROWTYPE;
    v_nama   TEXT := '';
    v_kelas  TEXT := '';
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

    DELETE FROM public.user_roles WHERE user_id = p_old_auth_user_id;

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

    IF v_old_ur.role = 'SISWA' THEN
        UPDATE public.students
        SET
            auth_user_id     = p_new_auth_user_id,
            credential_state = 'ACTIVE',
            updated_at       = now()
        WHERE auth_user_id = p_old_auth_user_id
        RETURNING nama, kelas INTO v_nama, v_kelas;
    ELSIF v_old_ur.role = 'PENGAWAS' THEN
        UPDATE public.proctors
        SET
            auth_user_id     = p_new_auth_user_id,
            credential_state = 'ACTIVE',
            updated_at       = now()
        WHERE auth_user_id = p_old_auth_user_id
        RETURNING nama INTO v_nama;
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
        'credential_state', 'ACTIVE'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_service_complete_password_change(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 4. Fail-Closed Storage Asset Registry (`public.exam_media_assets`) & Guards
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_media_assets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket      TEXT NOT NULL DEFAULT 'exam-media' CHECK (bucket = 'exam-media'),
    object_key  TEXT UNIQUE NOT NULL
                CHECK (object_key ~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$'),
    paket_id    TEXT NOT NULL REFERENCES public.question_packages(paket_id) ON UPDATE CASCADE ON DELETE CASCADE,
    id_soal     TEXT NOT NULL CHECK (btrim(id_soal) <> ''),
    mime_type   TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
    size_bytes  INT NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
    sha256_hex  TEXT NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
    uploaded_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_exam_media_assets_paket_soal
    ON public.exam_media_assets (paket_id, id_soal);

ALTER TABLE public.exam_media_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_media_assets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.exam_media_assets TO authenticated;

-- Fail-closed feature gate: remains FALSE unless school_settings explicitly activates verified Storage isolation
CREATE OR REPLACE FUNCTION public.is_exam_media_storage_enabled()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.school_settings ss
        WHERE ss.key = 'exam_media_storage_enabled'
          AND lower(btrim(ss.value)) = 'true'
    );
$$;

REVOKE ALL ON FUNCTION public.is_exam_media_storage_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_exam_media_storage_enabled() TO authenticated;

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
       AND public.is_admin()
       AND p_mime_type IN ('image/png', 'image/jpeg', 'image/webp')
       AND COALESCE(p_size, 0) BETWEEN 1 AND 2097152
       AND COALESCE(p_key, '') ~ '^packages/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$';
$$;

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
    v_parts    TEXT[];
    v_paket_id TEXT;
BEGIN
    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN FALSE;
    END IF;

    IF p_bucket <> 'exam-media' OR p_key IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Fail closed: reject unregistered objects even if present directly in bucket storage
    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN FALSE;
    END IF;

    v_parts := storage.foldername(p_key);
    IF array_length(v_parts, 1) < 2 OR v_parts[1] <> 'packages' THEN
        RETURN FALSE;
    END IF;

    v_paket_id := btrim(v_parts[2]);
    IF v_paket_id = '' THEN
        RETURN FALSE;
    END IF;

    IF public.is_admin() THEN
        RETURN TRUE;
    END IF;

    IF public.is_proctor() THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.practice_proctor_assignments ppa
            WHERE ppa.id_pengawas = public.current_proctor_id()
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
              AND psa.id_pengawas = public.current_proctor_id()
              AND psa.status = 'AKTIF'
        );
    END IF;

    IF public.is_student() THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.exam_attempts ea
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE ea.id_siswa = public.current_student_id()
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

REVOKE ALL ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_write_exam_media_object(TEXT, TEXT, TEXT, INT) TO authenticated;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

CREATE POLICY exam_media_assets_admin_write_policy ON public.exam_media_assets
    FOR ALL TO authenticated
    USING ((SELECT public.is_admin()))
    WITH CHECK ((SELECT public.is_admin()));

CREATE POLICY exam_media_assets_authorized_read_policy ON public.exam_media_assets
    FOR SELECT TO authenticated
    USING ((SELECT public.can_read_exam_media_object(bucket, object_key)));

-- ============================================================================
-- 5. Fail-Closed Realtime Outbox (`public.realtime_event_outbox`) & Channels
-- ============================================================================

CREATE OR REPLACE FUNCTION public.can_subscribe_realtime_channel(p_channel_name TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_prefix     TEXT;
    v_sesi_id    TEXT;
    v_ruang_id   TEXT;
    v_attempt_id UUID;
BEGIN
    IF p_channel_name IS NULL OR btrim(p_channel_name) = '' THEN
        RETURN FALSE;
    END IF;

    v_prefix := split_part(p_channel_name, ':', 1);

    IF v_prefix = 'exam_session' THEN
        v_sesi_id := NULLIF(btrim(split_part(p_channel_name, ':', 2)), '');
        v_ruang_id := NULLIF(btrim(split_part(p_channel_name, ':', 3)), '');
        IF v_sesi_id IS NULL OR v_ruang_id IS NULL OR split_part(p_channel_name, ':', 4) <> '' THEN
            RETURN FALSE;
        END IF;

        RETURN public.is_admin() OR public.is_proctor_for_room(v_sesi_id, v_ruang_id);
    END IF;

    IF v_prefix = 'attempt_control' THEN
        IF split_part(p_channel_name, ':', 3) <> '' THEN
            RETURN FALSE;
        END IF;

        v_attempt_id := public.safe_try_uuid(split_part(p_channel_name, ':', 2));
        IF v_attempt_id IS NULL THEN
            RETURN FALSE;
        END IF;

        RETURN public.is_admin()
            OR public.is_proctor_for_attempt(v_attempt_id)
            OR (
                public.is_student()
                AND EXISTS (
                    SELECT 1
                    FROM public.exam_attempts ea
                    WHERE ea.id = v_attempt_id
                      AND ea.id_siswa = public.current_student_id()
                )
            );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_subscribe_realtime_channel(TEXT) TO authenticated;

-- Fail-closed native channel definitions (`enabled = FALSE` until platform RLS on realtime.channels/messages is confirmed)
INSERT INTO realtime.channels (pattern, description, enabled)
VALUES
    ('exam_session:%', 'Kanal monitoring pengawas & admin (nonaktif hingga RLS realtime aktif)', FALSE),
    ('attempt_control:%', 'Kanal kontrol peserta (nonaktif hingga RLS realtime aktif)', FALSE)
ON CONFLICT (pattern) DO UPDATE
SET
    description = EXCLUDED.description,
    enabled     = FALSE;

-- Authoritative PostgreSQL-enforced delta outbox (protected by RLS on `public.realtime_event_outbox`)
CREATE TABLE IF NOT EXISTS public.realtime_event_outbox (
    id           BIGSERIAL PRIMARY KEY,
    channel_name TEXT NOT NULL CHECK (btrim(channel_name) <> ''),
    event_name   TEXT NOT NULL CHECK (btrim(event_name) <> ''),
    sesi_id      TEXT,
    ruang_id     TEXT,
    attempt_id   UUID,
    payload      JSONB NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_realtime_event_outbox_channel_id
    ON public.realtime_event_outbox (channel_name, id ASC);

CREATE INDEX IF NOT EXISTS idx_realtime_event_outbox_created_at
    ON public.realtime_event_outbox (created_at DESC);

ALTER TABLE public.realtime_event_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.realtime_event_outbox FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.realtime_event_outbox TO authenticated;

CREATE POLICY realtime_event_outbox_select_policy ON public.realtime_event_outbox
    FOR SELECT TO authenticated
    USING ((SELECT public.can_subscribe_realtime_channel(channel_name)));

CREATE OR REPLACE FUNCTION public.rpc_fetch_realtime_events(
    p_channel_name TEXT,
    p_after_id BIGINT DEFAULT 0,
    p_limit INT DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_lim    INT := LEAST(100, GREATEST(1, COALESCE(p_limit, 50)));
    v_after  BIGINT := GREATEST(0, COALESCE(p_after_id, 0));
    v_events JSONB;
BEGIN
    IF NOT public.can_subscribe_realtime_channel(p_channel_name) THEN
        RAISE EXCEPTION 'Akses langganan kanal realtime ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', e.id,
            'channel_name', e.channel_name,
            'event_name', e.event_name,
            'payload', e.payload,
            'created_at', e.created_at
        )
        ORDER BY e.id ASC
    ), '[]'::jsonb)
    INTO v_events
    FROM (
        SELECT id, channel_name, event_name, payload, created_at
        FROM public.realtime_event_outbox
        WHERE channel_name = p_channel_name
          AND id > v_after
        ORDER BY id ASC
        LIMIT v_lim
    ) e;

    RETURN jsonb_build_object(
        'channel', p_channel_name,
        'after_id', v_after,
        'events', v_events,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_fetch_realtime_events(TEXT, BIGINT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_fetch_realtime_events(TEXT, BIGINT, INT) TO authenticated;

-- Admin cleanup RPC keeping `realtime_event_outbox` compact on InsForge Free Tier
CREATE OR REPLACE FUNCTION public.rpc_admin_prune_realtime_outbox(p_retention_hours INT DEFAULT 24)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_hours   INT := LEAST(168, GREATEST(1, COALESCE(p_retention_hours, 24)));
    v_deleted INT := 0;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat memangkas outbox realtime' USING ERRCODE = '42501';
    END IF;

    DELETE FROM public.realtime_event_outbox
    WHERE created_at < now() - make_interval(hours => v_hours);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    RETURN jsonb_build_object(
        'pruned', TRUE,
        'retention_hours', v_hours,
        'deleted_count', v_deleted,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_prune_realtime_outbox(INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_prune_realtime_outbox(INT) TO authenticated;

-- Exposes live native Realtime RLS verification status (never fakes success)
CREATE OR REPLACE FUNCTION public.rpc_verify_realtime_rls_status()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_channels_rls BOOLEAN := FALSE;
    v_messages_rls BOOLEAN := FALSE;
    v_sub_policies INT := 0;
    v_pub_policies INT := 0;
    v_enabled_cnt  INT := 0;
BEGIN
    IF public.current_app_role() IS NULL THEN
        RAISE EXCEPTION 'Autentikasi aktif diperlukan' USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(c.relrowsecurity, FALSE) INTO v_channels_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'realtime' AND c.relname = 'channels';

    SELECT COALESCE(c.relrowsecurity, FALSE) INTO v_messages_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'realtime' AND c.relname = 'messages';

    SELECT count(*)::int INTO v_sub_policies
    FROM pg_policies
    WHERE schemaname = 'realtime' AND tablename = 'channels';

    SELECT count(*)::int INTO v_pub_policies
    FROM pg_policies
    WHERE schemaname = 'realtime' AND tablename = 'messages';

    SELECT count(*)::int INTO v_enabled_cnt
    FROM realtime.channels
    WHERE pattern IN ('exam_session:%', 'attempt_control:%') AND enabled = TRUE;

    RETURN jsonb_build_object(
        'native_channels_rls', v_channels_rls,
        'native_messages_rls', v_messages_rls,
        'native_subscribe_policies', v_sub_policies,
        'native_publish_policies', v_pub_policies,
        'native_channels_enabled', v_enabled_cnt,
        'native_realtime_safe', (v_channels_rls AND v_messages_rls AND v_sub_policies > 0 AND v_pub_policies > 0 AND v_enabled_cnt > 0),
        'active_mode', CASE
            WHEN v_channels_rls AND v_messages_rls AND v_sub_policies > 0 AND v_pub_policies > 0 AND v_enabled_cnt > 0
            THEN 'NATIVE_REALTIME_RLS'
            ELSE 'FAIL_CLOSED_OUTBOX_RLS'
        END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_verify_realtime_rls_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_verify_realtime_rls_status() TO authenticated;

-- Private helper to publish to native Realtime ONLY when both RLS and explicit channel activation are verified
CREATE OR REPLACE FUNCTION public._dispatch_realtime_delta(
    p_channel_name TEXT,
    p_event_name TEXT,
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_attempt_id UUID,
    p_payload JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_native_safe BOOLEAN := FALSE;
BEGIN
    INSERT INTO public.realtime_event_outbox (
        channel_name,
        event_name,
        sesi_id,
        ruang_id,
        attempt_id,
        payload
    )
    VALUES (
        p_channel_name,
        p_event_name,
        p_sesi_id,
        p_ruang_id,
        p_attempt_id,
        p_payload
    );

    SELECT
        COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'realtime' AND c.relname = 'channels'), FALSE)
        AND COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'realtime' AND c.relname = 'messages'), FALSE)
        AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'channels')
        AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages')
        AND EXISTS (
            SELECT 1 FROM realtime.channels
            WHERE enabled = TRUE AND (pattern = p_channel_name OR p_channel_name LIKE pattern)
        )
    INTO v_native_safe;

    IF v_native_safe THEN
        PERFORM realtime.publish(p_channel_name, p_event_name, p_payload);
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._dispatch_realtime_delta(TEXT, TEXT, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_fn_publish_attempt_realtime()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_payload JSONB;
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.status IS NOT DISTINCT FROM NEW.status
       AND OLD.deadline_at IS NOT DISTINCT FROM NEW.deadline_at
       AND OLD.submitted_at IS NOT DISTINCT FROM NEW.submitted_at
       AND OLD.reset_count IS NOT DISTINCT FROM NEW.reset_count
       AND OLD.answer_reset_at IS NOT DISTINCT FROM NEW.answer_reset_at
    THEN
        RETURN NEW;
    END IF;

    v_payload := jsonb_build_object(
        'event_type', 'ATTEMPT_UPDATED',
        'attempt_id', NEW.id,
        'id_siswa', NEW.id_siswa,
        'paket_id', NEW.paket_id,
        'sesi_id', NEW.sesi_id,
        'ruang_id', NEW.ruang_id,
        'mode', NEW.mode,
        'status', NEW.status,
        'deadline_at', NEW.deadline_at,
        'submitted_at', NEW.submitted_at,
        'reset_count', NEW.reset_count,
        'answer_reset_at', NEW.answer_reset_at,
        'updated_at', NEW.updated_at
    );

    PERFORM public._dispatch_realtime_delta(
        'attempt_control:' || NEW.id::text,
        'attempt_state_changed',
        NEW.sesi_id,
        NEW.ruang_id,
        NEW.id,
        v_payload
    );

    IF NEW.mode = 'OFFICIAL' AND NEW.sesi_id IS NOT NULL AND NEW.ruang_id IS NOT NULL THEN
        PERFORM public._dispatch_realtime_delta(
            'exam_session:' || NEW.sesi_id || ':' || NEW.ruang_id,
            'participant_attempt_changed',
            NEW.sesi_id,
            NEW.ruang_id,
            NEW.id,
            v_payload
        );
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fn_publish_violation_realtime()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea      public.exam_attempts%ROWTYPE;
    v_payload JSONB;
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.violation_count IS NOT DISTINCT FROM NEW.violation_count
       AND OLD.violation_tokens_used IS NOT DISTINCT FROM NEW.violation_tokens_used
       AND OLD.reentry_tokens_used IS NOT DISTINCT FROM NEW.reentry_tokens_used
       AND OLD.pending_grace_until IS NOT DISTINCT FROM NEW.pending_grace_until
       AND OLD.pending_reason IS NOT DISTINCT FROM NEW.pending_reason
       AND OLD.is_blocked IS NOT DISTINCT FROM NEW.is_blocked
       AND OLD.is_stopped IS NOT DISTINCT FROM NEW.is_stopped
    THEN
        RETURN NEW;
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = NEW.attempt_id;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;

    v_payload := jsonb_build_object(
        'event_type', 'VIOLATION_UPDATED',
        'attempt_id', NEW.attempt_id,
        'id_siswa', v_ea.id_siswa,
        'paket_id', v_ea.paket_id,
        'sesi_id', v_ea.sesi_id,
        'ruang_id', v_ea.ruang_id,
        'violation_count', NEW.violation_count,
        'violation_tokens_used', NEW.violation_tokens_used,
        'reentry_tokens_used', NEW.reentry_tokens_used,
        'pending_grace_until', NEW.pending_grace_until,
        'pending_reason', NEW.pending_reason,
        'is_blocked', NEW.is_blocked,
        'is_stopped', NEW.is_stopped,
        'updated_at', NEW.updated_at
    );

    PERFORM public._dispatch_realtime_delta(
        'attempt_control:' || NEW.attempt_id::text,
        'violation_state_changed',
        v_ea.sesi_id,
        v_ea.ruang_id,
        NEW.attempt_id,
        v_payload
    );

    IF v_ea.mode = 'OFFICIAL' AND v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._dispatch_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'participant_violation_changed',
            v_ea.sesi_id,
            v_ea.ruang_id,
            NEW.attempt_id,
            v_payload
        );
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fn_publish_result_realtime()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_payload JSONB;
BEGIN
    IF TG_OP = 'UPDATE'
       AND OLD.status IS NOT DISTINCT FROM NEW.status
       AND OLD.archived_at IS NOT DISTINCT FROM NEW.archived_at
    THEN
        RETURN NEW;
    END IF;

    IF NEW.mode = 'OFFICIAL' AND NEW.sesi_id IS NOT NULL AND NEW.ruang_id IS NOT NULL THEN
        v_payload := jsonb_build_object(
            'event_type', 'RESULT_RECORDED',
            'attempt_id', NEW.attempt_id,
            'id_hasil', NEW.id_hasil,
            'id_siswa', NEW.id_siswa,
            'paket_id', NEW.paket_id,
            'sesi_id', NEW.sesi_id,
            'ruang_id', NEW.ruang_id,
            'status', NEW.status,
            'waktu_selesai', NEW.waktu_selesai,
            'archived_at', NEW.archived_at,
            'updated_at', NEW.updated_at
        );

        PERFORM public._dispatch_realtime_delta(
            'exam_session:' || NEW.sesi_id || ':' || NEW.ruang_id,
            'participant_result_recorded',
            NEW.sesi_id,
            NEW.ruang_id,
            NEW.attempt_id,
            v_payload
        );
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_fn_publish_attempt_realtime() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_fn_publish_violation_realtime() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_fn_publish_result_realtime() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_exam_attempts_publish_realtime ON public.exam_attempts;
CREATE TRIGGER trg_exam_attempts_publish_realtime
    AFTER INSERT OR UPDATE OF status, deadline_at, submitted_at, reset_count, answer_reset_at
    ON public.exam_attempts
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_fn_publish_attempt_realtime();

DROP TRIGGER IF EXISTS trg_violation_states_publish_realtime ON public.violation_states;
CREATE TRIGGER trg_violation_states_publish_realtime
    AFTER INSERT OR UPDATE OF violation_count, violation_tokens_used, reentry_tokens_used, pending_grace_until, pending_reason, is_blocked, is_stopped
    ON public.violation_states
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_fn_publish_violation_realtime();

DROP TRIGGER IF EXISTS trg_exam_results_publish_realtime ON public.exam_results;
CREATE TRIGGER trg_exam_results_publish_realtime
    AFTER INSERT OR UPDATE OF status, archived_at
    ON public.exam_results
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_fn_publish_result_realtime();
