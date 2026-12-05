-- SL9 L40P: Comprehensive Refinement Migration (Step 40)
-- Enforces student-only SAS, concurrent multi-session staff with per-session role switching,
-- decoupled login vs admission tokenless resume guard, dynamic operational configuration,
-- configurable lead time/proctor policy, official motto seed, and 8 dynamic Admin CRUD RPCs.
-- Strict ASCII & LF-only transactional migration (no top-level transaction control statements).

-- ============================================================================
-- 1. Student-Only SAS Index + Active User Role Index
-- ============================================================================
DROP INDEX IF EXISTS auth.uq_auth_sessions_single_active_per_user;

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_sessions_single_active_student
    ON auth.sessions (user_id)
    WHERE status = 'ACTIVE' AND app_role = 'SISWA';

CREATE INDEX IF NOT EXISTS idx_auth_sessions_active_user_role
    ON auth.sessions (user_id, app_role, created_at DESC)
    WHERE status = 'ACTIVE';

-- ============================================================================
-- 2. Operational Integer Settings Helper & School Settings Seed
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_operational_setting_int(
    p_key TEXT,
    p_default INT,
    p_min INT DEFAULT 0,
    p_max INT DEFAULT 1000
)
RETURNS INT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_raw TEXT;
    v_val INT;
BEGIN
    SELECT NULLIF(btrim(ss.value), '')
    INTO v_raw
    FROM public.school_settings ss
    WHERE lower(btrim(ss.key)) = lower(btrim(COALESCE(p_key, '')))
    LIMIT 1;

    IF v_raw IS NULL OR v_raw !~ '^-?[0-9]+$' THEN
        RETURN GREATEST(p_min, LEAST(p_max, p_default));
    END IF;

    v_val := v_raw::int;
    RETURN GREATEST(p_min, LEAST(p_max, v_val));
EXCEPTION WHEN others THEN
    RETURN GREATEST(p_min, LEAST(p_max, p_default));
END;
$$;

REVOKE ALL ON FUNCTION public.get_operational_setting_int(TEXT, INT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_operational_setting_int(TEXT, INT, INT, INT) TO authenticated;

INSERT INTO public.school_settings (key, value, description)
VALUES
    ('school_motto', 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi', 'Motto resmi SMA Negeri 1 Mlati pada halaman login dan kop dokumen'),
    ('exam_checkin_lead_minutes', '15', 'Jeda menit sebelum jam mulai sesi saat ruang tunggu/token ujian resmi dibuka'),
    ('min_proctors_per_physical_room', '1', 'Jumlah minimum pengawas aktif per ruang fisik pada evaluasi kesiapan')
ON CONFLICT (key) DO NOTHING;

UPDATE public.school_settings
SET value = 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi',
    updated_at = now()
WHERE key = 'school_motto'
  AND btrim(value) = 'Menanam Akar Tradisi, Menuai Buah Prestasi';

-- ============================================================================
-- 3. Auth Internals: Login Prepare, Session Lifecycle, Refresh Rotate, Credential Verify
-- ============================================================================
CREATE OR REPLACE FUNCTION auth.rpc_internal_login_prepare(
    p_op TEXT,
    p_identifier TEXT DEFAULT NULL,
    p_role_hint TEXT DEFAULT NULL,
    p_ident_key TEXT DEFAULT NULL,
    p_ip_key TEXT DEFAULT NULL,
    p_ident_max_failures INT DEFAULT 5,
    p_ip_max_failures INT DEFAULT 200,
    p_window_seconds INT DEFAULT 60,
    p_cooldown_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_op          TEXT := upper(btrim(COALESCE(p_op, 'PREPARE')));
    v_now         TIMESTAMPTZ := now();
    v_blocked     BOOLEAN := FALSE;
    v_retry_sec   INT := 0;
    v_ident       TEXT := lower(btrim(COALESCE(p_identifier, '')));
    v_hint        TEXT := upper(btrim(COALESCE(p_role_hint, '')));
    v_key         TEXT;
    v_max_key     INT;
    v_new_count   INT;
    v_new_lock    TIMESTAMPTZ;
    v_win_sec     INT := GREATEST(10, LEAST(3600, COALESCE(p_window_seconds, 60)));
    v_cool_sec    INT := GREATEST(30, LEAST(3600, COALESCE(p_cooldown_seconds, 300)));
    v_ident_max   INT := GREATEST(1, LEAST(50, COALESCE(p_ident_max_failures, 5)));
    v_ip_max      INT := GREATEST(1, LEAST(1000, COALESCE(p_ip_max_failures, 200)));
    v_rl          RECORD;
    v_rec         RECORD;
    v_eff_role    TEXT;
    v_resolved    JSONB := jsonb_build_object('found', FALSE);
    v_target_uid  UUID;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: fungsi internal autentikasi dilarang dipanggil dari sesi klien.' USING ERRCODE = '42501';
    END IF;

    IF v_op NOT IN ('PREPARE', 'FAIL', 'RESET', 'GET_PASSWORD_HASH') THEN
        RAISE EXCEPTION 'Operasi auth.rpc_internal_login_prepare tidak valid: %', p_op USING ERRCODE = '22023';
    END IF;

    IF v_op = 'GET_PASSWORD_HASH' THEN
        BEGIN
            v_target_uid := NULLIF(btrim(COALESCE(p_identifier, '')), '')::uuid;
        EXCEPTION WHEN others THEN
            RETURN jsonb_build_object('found', FALSE);
        END;

        SELECT
            au.id,
            au.password_hash,
            au.password_algo,
            au.auth_version,
            au.account_env,
            au.disabled_at
        INTO v_rec
        FROM auth.users au
        WHERE au.id = v_target_uid
        LIMIT 1;

        IF NOT FOUND OR v_rec.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('found', FALSE);
        END IF;

        RETURN jsonb_build_object(
            'found', TRUE,
            'user_id', v_rec.id,
            'password_hash', v_rec.password_hash,
            'password_algo', v_rec.password_algo,
            'auth_version', v_rec.auth_version,
            'account_env', v_rec.account_env
        );
    END IF;

    IF v_op = 'RESET' THEN
        UPDATE public.auth_rate_limits
        SET failure_count = 0,
            locked_until = NULL,
            window_started_at = v_now,
            updated_at = v_now
        WHERE rate_key IN (
            NULLIF(btrim(COALESCE(p_ident_key, '')), ''),
            NULLIF(btrim(COALESCE(p_ip_key, '')), '')
        );
        RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0);
    END IF;

    IF v_op = 'FAIL' THEN
        FOR v_key, v_max_key IN
            SELECT k, m FROM (VALUES
                (NULLIF(btrim(COALESCE(p_ident_key, '')), ''), v_ident_max),
                (NULLIF(btrim(COALESCE(p_ip_key, '')), ''), v_ip_max)
            ) AS t(k, m)
            WHERE k IS NOT NULL
        LOOP
            INSERT INTO public.auth_rate_limits (rate_key, failure_count, window_started_at, locked_until, updated_at)
            VALUES (v_key, 0, v_now, NULL, v_now)
            ON CONFLICT (rate_key) DO NOTHING;

            SELECT * INTO v_rl
            FROM public.auth_rate_limits
            WHERE rate_key = v_key
            FOR UPDATE;

            IF v_rl.locked_until IS NOT NULL AND v_rl.locked_until > v_now THEN
                v_blocked := TRUE;
                v_retry_sec := GREATEST(v_retry_sec, CEIL(EXTRACT(EPOCH FROM (v_rl.locked_until - v_now)))::int);
            ELSE
                IF v_rl.window_started_at < v_now - make_interval(secs => v_win_sec) THEN
                    v_new_count := 1;
                    v_rl.window_started_at := v_now;
                ELSE
                    v_new_count := v_rl.failure_count + 1;
                END IF;

                IF v_new_count >= v_max_key THEN
                    v_new_lock := v_now + make_interval(secs => v_cool_sec);
                    v_blocked := TRUE;
                    v_retry_sec := GREATEST(v_retry_sec, v_cool_sec);
                ELSE
                    v_new_lock := NULL;
                END IF;

                UPDATE public.auth_rate_limits
                SET
                    failure_count     = v_new_count,
                    window_started_at = v_rl.window_started_at,
                    locked_until      = v_new_lock,
                    updated_at        = v_now
                WHERE rate_key = v_key;
            END IF;
        END LOOP;

        RETURN jsonb_build_object(
            'allowed', NOT v_blocked,
            'retry_after_seconds', CASE WHEN v_blocked THEN GREATEST(1, v_retry_sec) ELSE 0 END
        );
    END IF;

    -- v_op = 'PREPARE'
    FOR v_rl IN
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
        v_retry_sec := GREATEST(v_retry_sec, CEIL(EXTRACT(EPOCH FROM (v_rl.locked_until - v_now)))::int);
    END LOOP;

    IF v_blocked THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'retry_after_seconds', GREATEST(1, v_retry_sec),
            'resolved', v_resolved
        );
    END IF;

    IF v_ident = '' OR length(v_ident) > 120 OR v_hint NOT IN ('', 'SISWA', 'STUDENT', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'ADMIN', 'STAFF') THEN
        RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'resolved', v_resolved);
    END IF;

    IF v_hint IN ('', 'SISWA', 'STUDENT') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            au.password_hash,
            au.password_algo,
            au.auth_version,
            au.account_env,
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
          AND au.disabled_at IS NULL
          AND (
              lower(btrim(s.username)) = v_ident
              OR lower(btrim(s.id_siswa)) = v_ident
              OR (s.nis IS NOT NULL AND lower(btrim(s.nis)) = v_ident)
          )
        LIMIT 1;

        IF FOUND THEN
            v_resolved := jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'password_hash', v_rec.password_hash,
                'password_algo', v_rec.password_algo,
                'auth_version', v_rec.auth_version,
                'account_env', v_rec.account_env,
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
            RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'resolved', v_resolved);
        END IF;
    END IF;

    IF v_hint IN ('', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'STAFF') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            au.password_hash,
            au.password_algo,
            au.auth_version,
            au.account_env,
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
          AND au.disabled_at IS NULL
          AND (p.is_teacher = TRUE OR p.is_proctor = TRUE)
          AND (
              lower(btrim(p.username)) = v_ident
              OR lower(btrim(p.id_pengawas)) = v_ident
              OR (p.staff_nip IS NOT NULL AND lower(btrim(p.staff_nip)) = v_ident)
          )
        LIMIT 1;

        IF FOUND THEN
            v_eff_role := v_rec.role;
            IF v_hint IN ('GURU', 'TEACHER') AND v_rec.is_teacher THEN
                v_eff_role := 'GURU';
            ELSIF v_hint IN ('PENGAWAS', 'PROCTOR') AND v_rec.is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSIF v_eff_role = 'GURU' AND NOT v_rec.is_teacher AND v_rec.is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSIF v_eff_role = 'PENGAWAS' AND NOT v_rec.is_proctor AND v_rec.is_teacher THEN
                v_eff_role := 'GURU';
            END IF;

            v_resolved := jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'password_hash', v_rec.password_hash,
                'password_algo', v_rec.password_algo,
                'auth_version', v_rec.auth_version,
                'account_env', v_rec.account_env,
                'role', v_eff_role,
                'linked_entity_id', v_rec.linked_entity_id,
                'display_name', v_rec.display_name,
                'kelas', v_rec.kelas,
                'credential_state', v_rec.credential_state,
                'must_change_password', v_rec.must_change_password,
                'is_teacher', v_rec.is_teacher,
                'is_proctor', v_rec.is_proctor,
                'assigned_mapel', to_jsonb(COALESCE(v_rec.assigned_mapel, '{}'::text[]))
            );
            RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'resolved', v_resolved);
        END IF;
    END IF;

    IF v_hint IN ('', 'ADMIN', 'STAFF') THEN
        SELECT
            au.id AS user_id,
            au.email AS auth_email,
            au.password_hash,
            au.password_algo,
            au.auth_version,
            au.account_env,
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
          AND au.disabled_at IS NULL
          AND (
              lower(btrim(au.email)) = v_ident
              OR lower(btrim(COALESCE(ur.linked_entity_id, ''))) = v_ident
              OR lower(btrim(COALESCE(au.profile->>'username', ''))) = v_ident
          )
        LIMIT 1;

        IF FOUND THEN
            v_resolved := jsonb_build_object(
                'found', TRUE,
                'user_id', v_rec.user_id,
                'auth_email', v_rec.auth_email,
                'password_hash', v_rec.password_hash,
                'password_algo', v_rec.password_algo,
                'auth_version', v_rec.auth_version,
                'account_env', v_rec.account_env,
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
            RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'resolved', v_resolved);
        END IF;
    END IF;

    RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'resolved', v_resolved);
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT) TO mas_app_runtime;

CREATE OR REPLACE FUNCTION auth.rpc_internal_session_lifecycle(
    p_action TEXT,
    p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action              TEXT := upper(btrim(COALESCE(p_action, '')));
    v_now                 TIMESTAMPTZ := now();
    v_user_id             UUID;
    v_target_user_id      UUID;
    v_caller_user_id      UUID;
    v_caller_session_id   UUID;
    v_session_id          UUID;
    v_family_id           UUID;
    v_new_token_id        UUID;
    v_transfer_id         UUID;
    v_active_sess         auth.sessions%ROWTYPE;
    v_caller_sess         auth.sessions%ROWTYPE;
    v_caller_ur           public.user_roles%ROWTYPE;
    v_target_ur           public.user_roles%ROWTYPE;
    v_user_row            auth.users%ROWTYPE;
    v_proc_row            public.proctors%ROWTYPE;
    v_stu_row             public.students%ROWTYPE;
    v_transfer_row        auth.session_transfer_records%ROWTYPE;
    v_idem_row            auth.action_idempotency_keys%ROWTYPE;
    v_app_role            TEXT;
    v_client_type         TEXT;
    v_device_id           TEXT;
    v_device_label        TEXT;
    v_ip_address          TEXT;
    v_token_hash          TEXT;
    v_ticket_hash         TEXT;
    v_reason              TEXT;
    v_target_role         TEXT;
    v_ttl_sec             INT;
    v_ticket_ttl_sec      INT;
    v_reauth_win_sec      INT;
    v_attempt_id          UUID;
    v_supervised          BOOLEAN := FALSE;
    v_reauth_server_ok    BOOLEAN := FALSE;
    v_idem_claimed        BOOLEAN := FALSE;
    v_proc_check          public.proctors%ROWTYPE;
    v_expected_auth_ver   BIGINT;
    v_auth_ver            BIGINT;
    v_sessions_json       JSONB;
    v_target_session_id   UUID;
    v_revoke_all          BOOLEAN := FALSE;
    v_revoked_count       INT := 0;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: fungsi siklus hidup sesi internal hanya untuk backend.' USING ERRCODE = '42501';
    END IF;

    IF v_action = 'BEGIN_IDEMPOTENT_TX' THEN
        DECLARE
            v_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_fp_hash  TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_act_name TEXT := upper(btrim(COALESCE(p_payload->>'action_name', '')));
            v_claim    JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id
              AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' OR v_caller_sess.app_role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            IF v_key_hash IS NULL THEN
                RETURN jsonb_build_object('ok', TRUE, 'replay', FALSE);
            END IF;

            v_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, v_act_name, v_key_hash, v_fp_hash);
            IF COALESCE((v_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object(
                    'ok', TRUE,
                    'replay', TRUE,
                    'response_status', COALESCE((v_claim->>'response_status')::int, 200),
                    'response_body', COALESCE(v_claim->'response_body', '{}'::jsonb)
                );
            END IF;
            RETURN jsonb_build_object('ok', TRUE, 'replay', FALSE, 'claimed', TRUE);
        END;
    END IF;

    IF v_action = 'FINALIZE_IDEMPOTENCY' THEN
        DECLARE
            v_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_fp_hash  TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_act_name TEXT := upper(btrim(COALESCE(p_payload->>'action_name', '')));
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            PERFORM auth.internal_complete_idempotency(
                v_caller_user_id,
                v_caller_session_id,
                v_act_name,
                v_key_hash,
                v_fp_hash,
                COALESCE((p_payload->>'response_status')::int, 200),
                COALESCE(p_payload->'response_body', '{}'::jsonb)
            );
            RETURN jsonb_build_object('ok', TRUE);
        END;
    END IF;

    IF v_action = 'LIST_ACTIVE_SESSIONS' THEN
        v_caller_user_id := (p_payload->>'caller_user_id')::uuid;
        v_caller_session_id := (p_payload->>'caller_session_id')::uuid;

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

        IF v_caller_ur.role = 'ADMIN' AND v_caller_sess.app_role = 'ADMIN' THEN
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'session_id', s.id,
                'user_id', s.user_id,
                'app_role', s.app_role,
                'client_type', s.client_type,
                'device_id', s.device_id,
                'device_label', s.device_label,
                'ip_address', s.ip_address,
                'status', s.status,
                'created_at', s.created_at,
                'last_seen_at', s.last_seen_at,
                'expires_at', s.expires_at,
                'account_env', s.account_env
            ) ORDER BY s.created_at DESC), '[]'::jsonb)
            INTO v_sessions_json
            FROM auth.sessions s
            WHERE s.status = 'ACTIVE' AND s.expires_at > v_now;
        ELSIF v_caller_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'PENGAWAS' THEN
            SELECT * INTO v_proc_row
            FROM public.proctors p
            WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.is_proctor = TRUE
            LIMIT 1;

            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'session_id', s.id,
                'user_id', s.user_id,
                'app_role', s.app_role,
                'client_type', s.client_type,
                'device_id', s.device_id,
                'device_label', s.device_label,
                'status', s.status,
                'created_at', s.created_at,
                'last_seen_at', s.last_seen_at,
                'expires_at', s.expires_at,
                'account_env', s.account_env
            ) ORDER BY s.created_at DESC), '[]'::jsonb)
            INTO v_sessions_json
            FROM auth.sessions s
            WHERE s.status = 'ACTIVE'
              AND s.expires_at > v_now
              AND (
                  s.user_id = v_caller_user_id
                  OR (
                      v_proc_row.id IS NOT NULL
                      AND s.app_role = 'SISWA'
                      AND EXISTS (
                          SELECT 1
                          FROM public.students st
                          JOIN public.exam_participants ep ON ep.id_siswa = st.id_siswa AND ep.status = 'AKTIF' AND ep.archived_at IS NULL
                          JOIN public.proctor_session_assignments psa ON psa.sesi_id = ep.sesi_id AND psa.status = 'AKTIF' AND psa.archived_at IS NULL
                          WHERE st.auth_user_id = s.user_id
                            AND psa.id_pengawas = v_proc_row.id_pengawas
                            AND auth.internal_supervised_rooms_match(psa.ruang_id, ep.ruang_id)
                      )
                  )
              );
        ELSE
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'session_id', s.id,
                'user_id', s.user_id,
                'app_role', s.app_role,
                'client_type', s.client_type,
                'device_id', s.device_id,
                'device_label', s.device_label,
                'status', s.status,
                'created_at', s.created_at,
                'last_seen_at', s.last_seen_at,
                'expires_at', s.expires_at,
                'account_env', s.account_env
            ) ORDER BY s.created_at DESC), '[]'::jsonb)
            INTO v_sessions_json
            FROM auth.sessions s
            WHERE s.status = 'ACTIVE' AND s.expires_at > v_now AND s.user_id = v_caller_user_id;
        END IF;

        RETURN jsonb_build_object('ok', TRUE, 'sessions', v_sessions_json);
    END IF;

    IF v_action = 'ACQUIRE' THEN
        v_user_id     := (p_payload->>'user_id')::uuid;
        v_app_role    := upper(btrim(COALESCE(p_payload->>'app_role', '')));
        v_client_type := upper(btrim(COALESCE(p_payload->>'client_type', 'WEB_BROWSER')));
        v_device_id   := btrim(COALESCE(p_payload->>'device_id', ''));
        v_device_label := NULLIF(btrim(COALESCE(p_payload->>'device_label', '')), '');
        v_ip_address  := NULLIF(btrim(COALESCE(p_payload->>'ip_address', '')), '');
        v_token_hash  := btrim(COALESCE(p_payload->>'refresh_token_hash', ''));
        v_ticket_hash       := NULLIF(btrim(COALESCE(p_payload->>'transfer_ticket_hash', '')), '');
        v_ttl_sec           := GREATEST(300, LEAST(86400, COALESCE((p_payload->>'session_ttl_seconds')::int, 43200)));
        v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;

        v_transfer_row := NULL;
        IF v_app_role = 'SISWA' THEN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_user_id::text));
        END IF;

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_user_id FOR SHARE;
        IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
            INSERT INTO auth.session_audit_logs (
                event_type, user_id, device_id, client_type, ip_address, reason, metadata
            ) VALUES (
                'LOGIN_TOCTOU_REJECTED',
                v_user_id,
                v_device_id,
                v_client_type,
                v_ip_address,
                'STALE_AUTH_VERSION',
                jsonb_build_object('expected_auth_version', v_expected_auth_ver, 'actual_auth_version', v_user_row.auth_version)
            );
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
        END IF;

        SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_user_id AND active = TRUE FOR SHARE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF v_app_role = 'SISWA' THEN
            IF v_caller_ur.role <> 'SISWA' THEN
                RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
            PERFORM 1 FROM public.students s
            WHERE s.auth_user_id = v_user_id AND s.status = 'AKTIF' AND s.credential_state <> 'LOCKED'
            FOR SHARE;
            IF NOT FOUND THEN
                RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
        ELSIF v_app_role IN ('GURU', 'PENGAWAS') THEN
            IF v_caller_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
                RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
            SELECT * INTO v_proc_check
            FROM public.proctors p
            WHERE p.auth_user_id = v_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED'
            FOR SHARE;
            IF NOT FOUND
               OR (v_app_role = 'GURU' AND NOT v_proc_check.is_teacher)
               OR (v_app_role = 'PENGAWAS' AND NOT v_proc_check.is_proctor) THEN
                INSERT INTO auth.session_audit_logs (
                    event_type, user_id, device_id, client_type, ip_address, reason, metadata
                ) VALUES (
                    'LOGIN_TOCTOU_REJECTED', v_user_id, v_device_id, v_client_type, v_ip_address, 'STALE_AUTHORIZATION',
                    jsonb_build_object('app_role', v_app_role)
                );
                RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
        ELSIF v_app_role = 'ADMIN' THEN
            IF v_caller_ur.role <> 'ADMIN' THEN
                RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
        ELSE
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'INPUT_INVALID');
        END IF;

        -- Cleanly expire timed-out ACTIVE rows before checking student uniqueness
        UPDATE auth.sessions
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED', updated_at = v_now
        WHERE user_id = v_user_id AND status = 'ACTIVE' AND expires_at <= v_now;

        UPDATE auth.refresh_tokens rt
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED'
        WHERE rt.user_id = v_user_id AND rt.status = 'ACTIVE' AND (rt.expires_at <= v_now OR EXISTS (
            SELECT 1 FROM auth.sessions s WHERE s.id = rt.session_id AND s.status <> 'ACTIVE'
        ));

        -- SAS is enforced strictly for SISWA only; ADMIN/GURU/PENGAWAS permit concurrent independent sessions
        IF v_app_role = 'SISWA' THEN
            SELECT * INTO v_active_sess
            FROM auth.sessions s
            WHERE s.user_id = v_user_id AND s.app_role = 'SISWA' AND s.status = 'ACTIVE' AND s.expires_at > v_now
            FOR UPDATE;

            IF FOUND THEN
                INSERT INTO auth.session_audit_logs (
                    event_type, user_id, session_id, session_family_id, device_id, client_type, ip_address, reason, metadata
                ) VALUES (
                    'CONCURRENT_LOGIN_REJECTED',
                    v_user_id,
                    v_active_sess.id,
                    v_active_sess.session_family_id,
                    v_device_id,
                    v_client_type,
                    v_ip_address,
                    'ACTIVE_SESSION_EXISTS',
                    jsonb_build_object('active_client_type', v_active_sess.client_type)
                );
                RETURN jsonb_build_object(
                    'acquired', FALSE,
                    'code', 'ACTIVE_SESSION_EXISTS',
                    'active_session_summary', jsonb_build_object(
                        'client_type', v_active_sess.client_type,
                        'started_at', v_active_sess.created_at,
                        'expires_at', v_active_sess.expires_at
                    )
                );
            END IF;

            IF v_ticket_hash IS NOT NULL THEN
                SELECT * INTO v_transfer_row
                FROM auth.session_transfer_records tr
                WHERE tr.target_user_id = v_user_id
                  AND tr.transfer_ticket_hash = v_ticket_hash
                  AND tr.hold_active = TRUE
                  AND tr.status = 'FENCED_AWAITING_NEW_LOGIN'
                  AND tr.transfer_ticket_consumed_at IS NULL
                FOR UPDATE;

                IF NOT FOUND THEN
                    INSERT INTO auth.session_audit_logs (
                        event_type, user_id, device_id, client_type, ip_address, reason
                    ) VALUES (
                        'INVALID_TRANSFER_TICKET_ATTEMPT', v_user_id, v_device_id, v_client_type, v_ip_address, 'TICKET_NOT_FOUND_OR_CONSUMED'
                    );
                    RETURN jsonb_build_object('acquired', FALSE, 'code', 'INVALID_OR_EXPIRED_TRANSFER_TICKET');
                END IF;

                IF v_transfer_row.transfer_ticket_expires_at <= v_now THEN
                    UPDATE auth.session_transfer_records
                    SET status = 'EXPIRED'
                    WHERE id = v_transfer_row.id;

                    INSERT INTO auth.session_audit_logs (
                        event_type, user_id, device_id, client_type, ip_address, reason, metadata
                    ) VALUES (
                        'SUPERVISED_TRANSFER_EXPIRED_LOCKED', v_user_id, v_device_id, v_client_type, v_ip_address, 'TICKET_EXPIRED',
                        jsonb_build_object('transfer_id', v_transfer_row.id)
                    );
                    RETURN jsonb_build_object('acquired', FALSE, 'code', 'SUPERVISED_TRANSFER_TICKET_EXPIRED', 'requires_supervised_transfer', TRUE);
                END IF;
            ELSE
                SELECT * INTO v_transfer_row
                FROM auth.session_transfer_records tr
                WHERE tr.target_user_id = v_user_id
                  AND tr.hold_active = TRUE
                FOR UPDATE;

                IF FOUND THEN
                    IF v_transfer_row.status = 'FENCED_AWAITING_NEW_LOGIN'
                       AND v_transfer_row.transfer_ticket_expires_at <= v_now THEN
                        UPDATE auth.session_transfer_records
                        SET status = 'EXPIRED'
                        WHERE id = v_transfer_row.id;

                        INSERT INTO auth.session_audit_logs (
                            event_type, user_id, device_id, client_type, ip_address, reason, metadata
                        ) VALUES (
                            'SUPERVISED_TRANSFER_EXPIRED_LOCKED', v_user_id, v_device_id, v_client_type, v_ip_address, 'UN_TICKETED_LOGIN_EXPIRED_HOLD',
                            jsonb_build_object('transfer_id', v_transfer_row.id)
                        );
                        RETURN jsonb_build_object('acquired', FALSE, 'code', 'SUPERVISED_TRANSFER_TICKET_EXPIRED', 'requires_supervised_transfer', TRUE);
                    END IF;

                    INSERT INTO auth.session_audit_logs (
                        event_type, user_id, device_id, client_type, ip_address, reason, metadata
                    ) VALUES (
                        'LOGIN_BLOCKED_PENDING_TRANSFER', v_user_id, v_device_id, v_client_type, v_ip_address, 'SUPERVISED_TRANSFER_REQUIRED',
                        jsonb_build_object('transfer_id', v_transfer_row.id, 'hold_status', v_transfer_row.status)
                    );
                    RETURN jsonb_build_object(
                        'acquired', FALSE,
                        'code', CASE WHEN v_transfer_row.status = 'EXPIRED' THEN 'SUPERVISED_TRANSFER_TICKET_EXPIRED' ELSE 'SUPERVISED_TRANSFER_REQUIRED' END,
                        'requires_supervised_transfer', TRUE
                    );
                END IF;
            END IF;
        ELSIF v_ticket_hash IS NOT NULL THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
        END IF;

        v_session_id := gen_random_uuid();
        v_family_id  := gen_random_uuid();

        BEGIN
            INSERT INTO auth.sessions (
                id, user_id, session_family_id, session_version, account_env, app_role,
                client_type, device_id, device_label, ip_address, status,
                last_reauth_at, last_seen_at, expires_at
            ) VALUES (
                v_session_id, v_user_id, v_family_id, 1, v_user_row.account_env, v_app_role,
                v_client_type, v_device_id, v_device_label, v_ip_address, 'ACTIVE',
                v_now, v_now, v_now + make_interval(secs => v_ttl_sec)
            );
        EXCEPTION WHEN unique_violation THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACTIVE_SESSION_EXISTS');
        END;

        INSERT INTO auth.refresh_tokens (
            session_id, session_family_id, user_id, token_hash, generation, status, expires_at
        ) VALUES (
            v_session_id, v_family_id, v_user_id, v_token_hash, 1, 'ACTIVE', v_now + make_interval(secs => v_ttl_sec)
        )
        RETURNING id INTO v_new_token_id;

        IF v_transfer_row.id IS NOT NULL THEN
            UPDATE auth.session_transfer_records
            SET
                new_session_id = v_session_id,
                new_device_id = v_device_id,
                transfer_ticket_consumed_at = v_now,
                hold_active = FALSE,
                status = 'COMPLETED',
                completed_at = v_now
            WHERE id = v_transfer_row.id;

            UPDATE auth.sessions
            SET replaced_by_session_id = v_session_id, updated_at = v_now
            WHERE id = v_transfer_row.old_session_id;
        END IF;

        INSERT INTO auth.session_audit_logs (
            event_type, user_id, session_id, session_family_id, device_id, client_type, ip_address, actor_user_id, reason, metadata
        ) VALUES (
            CASE WHEN v_transfer_row.id IS NOT NULL THEN 'LOGIN_SUCCESS_AFTER_TRANSFER' ELSE 'LOGIN_SUCCESS' END,
            v_user_id, v_session_id, v_family_id, v_device_id, v_client_type, v_ip_address, v_user_id,
            COALESCE(NULLIF(v_transfer_row.reason, ''), 'PRIMARY_LOGIN'),
            jsonb_build_object('transfer_id', v_transfer_row.id)
        );

        RETURN jsonb_build_object(
            'acquired', TRUE,
            'session_id', v_session_id,
            'session_family_id', v_family_id,
            'session_version', 1,
            'auth_version', v_user_row.auth_version,
            'account_env', v_user_row.account_env,
            'expires_at', v_now + make_interval(secs => v_ttl_sec)
        );
    END IF;

    IF v_action = 'LOGOUT' THEN
        v_session_id := NULLIF(btrim(COALESCE(p_payload->>'session_id', '')), '')::uuid;
        v_token_hash := NULLIF(btrim(COALESCE(p_payload->>'refresh_token_hash', '')), '');
        v_user_id    := NULLIF(btrim(COALESCE(p_payload->>'user_id', '')), '')::uuid;

        IF v_session_id IS NULL AND v_token_hash IS NOT NULL THEN
            SELECT rt.session_id, rt.user_id INTO v_session_id, v_user_id
            FROM auth.refresh_tokens rt WHERE rt.token_hash = v_token_hash LIMIT 1;
        END IF;

        IF v_session_id IS NULL THEN
            RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
        END IF;

        SELECT s.user_id INTO v_user_id FROM auth.sessions s WHERE s.id = v_session_id LIMIT 1;
        IF v_user_id IS NULL THEN
            RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
        END IF;

        SELECT * INTO v_active_sess FROM auth.sessions WHERE id = v_session_id FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
        END IF;

        IF v_active_sess.app_role = 'SISWA' THEN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_active_sess.user_id::text));
        END IF;

        UPDATE auth.sessions
        SET
            status = CASE WHEN status = 'ACTIVE' THEN 'LOGGED_OUT' ELSE status END,
            fenced_at = COALESCE(fenced_at, v_now),
            revoked_at = COALESCE(revoked_at, v_now),
            revoked_reason = COALESCE(revoked_reason, 'USER_LOGOUT'),
            updated_at = v_now
        WHERE id = v_active_sess.id;

        UPDATE auth.refresh_tokens
        SET
            status = CASE WHEN status = 'ACTIVE' THEN 'REVOKED' ELSE status END,
            revoked_at = COALESCE(revoked_at, v_now),
            revoked_reason = COALESCE(revoked_reason, 'USER_LOGOUT')
        WHERE session_id = v_active_sess.id
          AND status IN ('ACTIVE', 'ROTATED');

        IF v_active_sess.app_role = 'SISWA' THEN
            UPDATE auth.users
            SET auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_active_sess.user_id;
        END IF;

        INSERT INTO auth.session_audit_logs (
            event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason
        ) VALUES (
            'LOGOUT', v_active_sess.user_id, v_active_sess.id, v_active_sess.session_family_id,
            v_active_sess.device_id, v_active_sess.client_type, v_active_sess.user_id, 'EXPLICIT_LOGOUT'
        );

        RETURN jsonb_build_object('logged_out', TRUE, 'session_id', v_active_sess.id);
    END IF;

    IF v_action = 'RECORD_REAUTH' THEN
        v_caller_user_id    := (p_payload->>'user_id')::uuid;
        v_caller_session_id := (p_payload->>'session_id')::uuid;
        v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
        IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;
        IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
        END IF;

        SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        UPDATE auth.sessions
        SET last_reauth_at = v_now, updated_at = v_now
        WHERE id = v_caller_session_id
          AND user_id = v_caller_user_id
          AND status = 'ACTIVE'
          AND fenced_at IS NULL
          AND expires_at > v_now
        RETURNING * INTO v_caller_sess;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;

        IF v_caller_ur.role = 'SISWA' THEN
            PERFORM 1 FROM public.students s WHERE s.auth_user_id = v_caller_user_id AND s.status = 'AKTIF' AND s.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
        ELSIF v_caller_ur.role IN ('GURU', 'PENGAWAS') THEN
            SELECT * INTO v_proc_check FROM public.proctors p WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND
               OR (v_caller_sess.app_role = 'GURU' AND NOT v_proc_check.is_teacher)
               OR (v_caller_sess.app_role = 'PENGAWAS' AND NOT v_proc_check.is_proctor) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
        END IF;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;

        INSERT INTO auth.session_audit_logs (
            event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason
        ) VALUES (
            'REAUTH_VERIFIED', v_caller_user_id, v_caller_sess.id, v_caller_sess.session_family_id,
            v_caller_sess.device_id, v_caller_sess.client_type, v_caller_user_id, 'PASSWORD_REAUTH'
        );

        RETURN jsonb_build_object('ok', TRUE, 'last_reauth_at', v_now);
    END IF;

    IF v_action = 'SYNC_STAFF_ROLE' THEN
        v_caller_user_id := (p_payload->>'user_id')::uuid;
        v_caller_session_id := (p_payload->>'session_id')::uuid;
        v_target_role := upper(btrim(COALESCE(p_payload->>'target_role', '')));

        IF v_target_role NOT IN ('GURU', 'PENGAWAS') THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'INVALID_TARGET_ROLE');
        END IF;

        SELECT * INTO v_caller_sess
        FROM auth.sessions
        WHERE id = v_caller_session_id
          AND user_id = v_caller_user_id
          AND status = 'ACTIVE'
          AND fenced_at IS NULL
          AND expires_at > v_now
        FOR UPDATE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;

        SELECT * INTO v_caller_ur
        FROM public.user_roles ur
        WHERE ur.user_id = v_caller_user_id AND ur.active = TRUE
        FOR SHARE;

        IF NOT FOUND OR v_caller_ur.must_change_password = TRUE OR v_caller_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
        END IF;

        SELECT * INTO v_proc_row
        FROM public.proctors p
        WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED'
        FOR SHARE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF (v_target_role = 'GURU' AND NOT v_proc_row.is_teacher)
           OR (v_target_role = 'PENGAWAS' AND NOT v_proc_row.is_proctor) THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'STAFF_CAPABILITY_DENIED');
        END IF;

        UPDATE auth.sessions
        SET app_role = v_target_role, session_version = session_version + 1, updated_at = v_now
        WHERE id = v_caller_sess.id
        RETURNING * INTO v_caller_sess;

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id;

        INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
        VALUES (v_proc_row.nama, 'STAFF_ROLE_SWITCH', 'Staf ' || v_proc_row.id_pengawas || ' beralih mode peran pada sesi ' || v_caller_sess.id::text || ': ' || v_target_role, v_caller_user_id);

        INSERT INTO auth.session_audit_logs (
            event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason
        ) VALUES (
            'STAFF_ROLE_SWITCHED', v_caller_user_id, v_caller_sess.id, v_caller_sess.session_family_id,
            v_caller_sess.device_id, v_caller_sess.client_type, v_caller_user_id, v_target_role
        );

        RETURN jsonb_build_object(
            'ok', TRUE,
            'switched', TRUE,
            'user_id', v_caller_user_id,
            'session_id', v_caller_sess.id,
            'session_version', v_caller_sess.session_version,
            'auth_version', v_user_row.auth_version,
            'account_env', v_user_row.account_env,
            'role', v_target_role,
            'linked_entity_id', v_proc_row.id_pengawas,
            'is_teacher', v_proc_row.is_teacher,
            'is_proctor', v_proc_row.is_proctor,
            'assigned_mapel', to_jsonb(COALESCE(v_proc_row.assigned_mapel, '{}'::text[]))
        );
    END IF;

    IF v_action = 'REVOKE_SESSION' THEN
        DECLARE
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_safe_out      JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_target_user_id    := (p_payload->>'target_user_id')::uuid;
            v_target_session_id := NULLIF(btrim(COALESCE(p_payload->>'target_session_id', '')), '')::uuid;
            v_revoke_all        := COALESCE((p_payload->>'revoke_all')::boolean, FALSE);
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reason            := btrim(COALESCE(p_payload->>'reason', 'ADMIN_REVOKED_SESSION'));
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;
            v_active_sess       := NULL;
            v_revoked_count     := 0;

            SELECT * INTO v_caller_sess
            FROM auth.sessions s
            WHERE s.id = v_caller_session_id
              AND s.user_id = v_caller_user_id
              AND s.status = 'ACTIVE'
              AND s.fenced_at IS NULL
              AND s.expires_at > v_now
            FOR SHARE;

            IF NOT FOUND THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
            END IF;

            SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' OR v_caller_sess.app_role <> 'ADMIN' THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
            END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id LIMIT 1;
            IF v_target_ur.role = 'SISWA' OR v_revoke_all OR v_target_session_id IS NULL THEN
                PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));
            END IF;

            IF v_target_session_id IS NOT NULL AND NOT v_revoke_all THEN
                SELECT * INTO v_active_sess
                FROM auth.sessions s
                WHERE s.id = v_target_session_id AND s.user_id = v_target_user_id
                FOR UPDATE;

                IF NOT FOUND THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_SESSION_NOT_FOUND');
                END IF;

                UPDATE auth.sessions
                SET
                    status = CASE WHEN status = 'ACTIVE' THEN 'REVOKED' ELSE status END,
                    fenced_at = COALESCE(fenced_at, v_now),
                    revoked_at = COALESCE(revoked_at, v_now),
                    revoked_reason = COALESCE(revoked_reason, v_reason),
                    updated_at = v_now
                WHERE id = v_active_sess.id AND status = 'ACTIVE';
                GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = COALESCE(revoked_reason, v_reason)
                WHERE session_id = v_active_sess.id AND status IN ('ACTIVE', 'ROTATED');

                IF v_active_sess.app_role = 'SISWA' THEN
                    UPDATE auth.users
                    SET auth_version = auth_version + 1, updated_at = v_now
                    WHERE id = v_target_user_id
                    RETURNING auth_version INTO v_auth_ver;
                ELSE
                    SELECT au.auth_version INTO v_auth_ver FROM auth.users au WHERE au.id = v_target_user_id;
                END IF;
            ELSE
                SELECT * INTO v_active_sess
                FROM auth.sessions s
                WHERE s.user_id = v_target_user_id AND s.status = 'ACTIVE'
                ORDER BY s.created_at DESC
                LIMIT 1
                FOR UPDATE;

                UPDATE auth.sessions
                SET
                    status = 'REVOKED',
                    fenced_at = v_now,
                    revoked_at = v_now,
                    revoked_reason = v_reason,
                    updated_at = v_now
                WHERE user_id = v_target_user_id AND status = 'ACTIVE';
                GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = v_now, revoked_reason = v_reason
                WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

                UPDATE auth.users
                SET auth_version = auth_version + 1, updated_at = v_now
                WHERE id = v_target_user_id
                RETURNING auth_version INTO v_auth_ver;

                IF v_target_ur.role = 'ADMIN' THEN
                    INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                    VALUES (v_target_user_id, 'ADMIN', 'ADMIN_SESSION_REVOKED', v_auth_ver, v_caller_user_id);
                END IF;
            END IF;

            INSERT INTO auth.session_audit_logs (
                event_type, user_id, session_id, session_family_id, actor_user_id, reason, metadata
            ) VALUES (
                'ADMIN_REVOKE_SESSION', v_target_user_id, v_active_sess.id, v_active_sess.session_family_id, v_caller_user_id, v_reason,
                jsonb_build_object('target_session_id', v_target_session_id, 'revoke_all', v_revoke_all, 'revoked_count', v_revoked_count)
            );

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text), 'ADMIN_REVOKE_SESSION', v_reason, v_caller_user_id);

            v_safe_out := jsonb_build_object(
                'revoked', TRUE,
                'revokedSessionId', v_active_sess.id,
                'revokedCount', v_revoked_count,
                'authVersion', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash, 200, v_safe_out);

            RETURN jsonb_build_object('ok', TRUE, 'revoked_session_id', v_active_sess.id, 'revoked_count', v_revoked_count, 'auth_version', v_auth_ver);
        END;
    END IF;

    IF v_action = 'AUTHORIZE_TRANSFER' THEN
        DECLARE
            v_idem_key_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash     TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim      JSONB;
            v_prior_hold      auth.session_transfer_records%ROWTYPE;
            v_fenced_sid      UUID;
            v_fenced_fam_id   UUID;
            v_old_device_id   TEXT;
            v_old_client_type TEXT;
            v_expires_at      TIMESTAMPTZ;
            v_safe_meta       JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_target_user_id    := (p_payload->>'target_user_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_ticket_hash       := btrim(COALESCE(p_payload->>'transfer_ticket_hash', ''));
            v_reason            := btrim(COALESCE(p_payload->>'reason', ''));
            v_attempt_id        := NULLIF(btrim(COALESCE(p_payload->>'exam_attempt_id', '')), '')::uuid;
            v_ticket_ttl_sec    := GREATEST(60, LEAST(900, COALESCE((p_payload->>'transfer_ticket_ttl_seconds')::int, 300)));
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            IF v_reason = '' OR v_ticket_hash !~ '^[0-9a-f]{64}$' THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            SELECT * INTO v_caller_sess
            FROM auth.sessions s
            WHERE s.id = v_caller_session_id
              AND s.user_id = v_caller_user_id
              AND s.status = 'ACTIVE'
              AND s.fenced_at IS NULL
              AND s.expires_at > v_now
            FOR SHARE;

            IF NOT FOUND THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
            END IF;

            SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS', 'GURU') OR v_caller_sess.app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;
            IF v_caller_sess.app_role = 'ADMIN' AND v_caller_ur.role <> 'ADMIN' THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            IF v_target_ur.role <> 'SISWA' THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
            END IF;

            IF v_caller_sess.app_role = 'PENGAWAS' THEN
                IF v_target_ur.role <> 'SISWA' THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_ONLY_TRANSFERS_STUDENTS');
                END IF;

                SELECT * INTO v_proc_row FROM public.proctors p WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.is_proctor = TRUE LIMIT 1;
                SELECT * INTO v_stu_row FROM public.students st WHERE st.auth_user_id = v_target_user_id AND st.status = 'AKTIF' LIMIT 1;
                IF v_proc_row.id IS NULL OR v_stu_row.id IS NULL THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_OUT_OF_SCOPE');
                END IF;

                SELECT EXISTS (
                    SELECT 1
                    FROM public.exam_participants ep
                    JOIN public.proctor_session_assignments psa
                      ON psa.sesi_id = ep.sesi_id
                     AND auth.internal_supervised_rooms_match(psa.ruang_id, ep.ruang_id)
                    WHERE ep.id_siswa = v_stu_row.id_siswa
                      AND ep.status = 'AKTIF'
                      AND ep.archived_at IS NULL
                      AND psa.id_pengawas = v_proc_row.id_pengawas
                      AND psa.status = 'AKTIF'
                      AND psa.archived_at IS NULL
                ) INTO v_supervised;

                IF NOT v_supervised THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_OUT_OF_SCOPE');
                END IF;
            END IF;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));

            SELECT * INTO v_active_sess
            FROM auth.sessions s
            WHERE s.user_id = v_target_user_id AND s.status = 'ACTIVE'
            FOR UPDATE;

            SELECT * INTO v_prior_hold
            FROM auth.session_transfer_records tr
            WHERE tr.target_user_id = v_target_user_id AND tr.hold_active = TRUE
            FOR UPDATE;

            IF v_active_sess.id IS NULL AND v_prior_hold.id IS NULL THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_ACTIVE_SESSION_TO_TRANSFER');
            END IF;

            IF v_prior_hold.id IS NOT NULL THEN
                UPDATE auth.session_transfer_records
                SET
                    hold_active = FALSE,
                    status = CASE WHEN status = 'FENCED_AWAITING_NEW_LOGIN' THEN 'CANCELLED' ELSE status END,
                    cancelled_by_user_id = v_caller_user_id,
                    cancelled_at = v_now,
                    cancel_reason = 'SUPERSEDED_BY_NEW_TRANSFER_AUTHORIZATION'
                WHERE id = v_prior_hold.id;
            END IF;

            IF v_active_sess.id IS NOT NULL THEN
                v_fenced_sid := v_active_sess.id;
                v_fenced_fam_id := v_active_sess.session_family_id;
                v_old_device_id := v_active_sess.device_id;
                v_old_client_type := v_active_sess.client_type;

                UPDATE auth.sessions
                SET
                    status = 'TRANSFERRED_FENCED',
                    fenced_at = v_now,
                    revoked_at = v_now,
                    revoked_reason = 'AUTHORIZED_DEVICE_TRANSFER',
                    transfer_reason = v_reason,
                    transfer_actor_user_id = v_caller_user_id,
                    updated_at = v_now
                WHERE id = v_active_sess.id;

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'AUTHORIZED_DEVICE_TRANSFER'
                WHERE session_family_id = v_active_sess.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            ELSE
                SELECT * INTO v_active_sess FROM auth.sessions WHERE id = v_prior_hold.old_session_id LIMIT 1;
                v_fenced_sid := v_prior_hold.old_session_id;
                v_fenced_fam_id := v_active_sess.session_family_id;
                v_old_device_id := v_prior_hold.old_device_id;
                v_old_client_type := COALESCE(v_active_sess.client_type, 'WEB_BROWSER');
            END IF;

            UPDATE auth.users
            SET auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            v_expires_at := v_now + make_interval(secs => v_ticket_ttl_sec);

            INSERT INTO auth.session_transfer_records (
                target_user_id, old_session_id, authorized_by_user_id, authorized_by_role,
                reason, exam_attempt_id, old_device_id, transfer_ticket_hash, transfer_ticket_expires_at,
                hold_active, status
            ) VALUES (
                v_target_user_id, v_fenced_sid, v_caller_user_id, v_caller_ur.role,
                v_reason, COALESCE(v_attempt_id, v_prior_hold.exam_attempt_id), v_old_device_id, v_ticket_hash,
                v_expires_at, TRUE, 'FENCED_AWAITING_NEW_LOGIN'
            )
            RETURNING id INTO v_transfer_id;

            INSERT INTO auth.session_audit_logs (
                event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason, metadata
            ) VALUES (
                'SUPERVISED_SESSION_TRANSFER_FENCED', v_target_user_id, v_fenced_sid, v_fenced_fam_id,
                v_old_device_id, v_old_client_type, v_caller_user_id, v_reason,
                jsonb_build_object('transfer_id', v_transfer_id, 'authorized_by_role', v_caller_ur.role, 'exam_attempt_id', v_attempt_id, 'superseded_transfer_id', v_prior_hold.id)
            );

            INSERT INTO public.activity_logs (id_siswa, nama, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_target_ur.role = 'SISWA' THEN v_target_ur.linked_entity_id ELSE NULL END,
                COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text),
                'SUPERVISED_SESSION_TRANSFER',
                'Pelepasan sesi perangkat diawasi (' || v_caller_ur.role || '): ' || v_reason,
                v_caller_user_id
            );

            v_safe_meta := jsonb_build_object(
                'transferred', TRUE,
                'transferId', v_transfer_id,
                'fencedSessionId', v_fenced_sid,
                'targetUserId', v_target_user_id,
                'transferTicketExpiresAt', v_expires_at,
                'answerContinuityContract', jsonb_build_object(
                    'oldDeviceLocalIndexedDb', 'PRESERVE_DO_NOT_WIPE',
                    'fencedSessionCanRegainAuthority', FALSE,
                    'pendingAnswerReconcileContract', 'SL4_SL6_SCOPED_SUPERVISED_RECONCILE_ONLY',
                    'offlineDestroyedDeviceGuarantee', 'NOT_GUARANTEED_BY_SL3_ALONE'
                )
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash, 200, v_safe_meta);

            RETURN jsonb_build_object(
                'ok', TRUE,
                'transfer_id', v_transfer_id,
                'fenced_session_id', v_fenced_sid,
                'target_user_id', v_target_user_id,
                'auth_version', v_auth_ver,
                'transfer_ticket_expires_at', v_expires_at
            );
        END;
    END IF;

    IF v_action = 'CANCEL_TRANSFER' THEN
        DECLARE
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_safe_out      JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_target_user_id    := (p_payload->>'target_user_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reason            := btrim(COALESCE(p_payload->>'reason', ''));
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            IF v_reason = '' THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            SELECT * INTO v_caller_sess
            FROM auth.sessions s
            WHERE s.id = v_caller_session_id
              AND s.user_id = v_caller_user_id
              AND s.status = 'ACTIVE'
              AND s.fenced_at IS NULL
              AND s.expires_at > v_now
            FOR SHARE;

            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user_row.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS', 'GURU') OR v_caller_sess.app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;
            IF v_caller_sess.app_role = 'ADMIN' AND v_caller_ur.role <> 'ADMIN' THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            IF v_target_ur.role <> 'SISWA' THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
            END IF;

            IF v_caller_sess.app_role = 'PENGAWAS' THEN
                IF v_target_ur.role <> 'SISWA' THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_ONLY_TRANSFERS_STUDENTS');
                END IF;

                SELECT * INTO v_proc_row FROM public.proctors p WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.is_proctor = TRUE LIMIT 1;
                SELECT * INTO v_stu_row FROM public.students st WHERE st.auth_user_id = v_target_user_id AND st.status = 'AKTIF' LIMIT 1;
                IF v_proc_row.id IS NULL OR v_stu_row.id IS NULL THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_OUT_OF_SCOPE');
                END IF;

                SELECT EXISTS (
                    SELECT 1
                    FROM public.exam_participants ep
                    JOIN public.proctor_session_assignments psa
                      ON psa.sesi_id = ep.sesi_id
                     AND auth.internal_supervised_rooms_match(psa.ruang_id, ep.ruang_id)
                    WHERE ep.id_siswa = v_stu_row.id_siswa
                      AND ep.status = 'AKTIF'
                      AND ep.archived_at IS NULL
                      AND psa.id_pengawas = v_proc_row.id_pengawas
                      AND psa.status = 'AKTIF'
                      AND psa.archived_at IS NULL
                ) INTO v_supervised;

                IF NOT v_supervised THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'PROCTOR_OUT_OF_SCOPE');
                END IF;
            END IF;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));

            SELECT * INTO v_transfer_row
            FROM auth.session_transfer_records tr
            WHERE tr.target_user_id = v_target_user_id AND tr.hold_active = TRUE
            FOR UPDATE;

            IF NOT FOUND THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_PENDING_TRANSFER_FOUND');
            END IF;

            UPDATE auth.session_transfer_records
            SET
                hold_active = FALSE,
                status = 'CANCELLED',
                cancelled_by_user_id = v_caller_user_id,
                cancelled_at = v_now,
                cancel_reason = v_reason
            WHERE id = v_transfer_row.id;

            INSERT INTO auth.session_audit_logs (
                event_type, user_id, session_id, actor_user_id, reason, metadata
            ) VALUES (
                'SUPERVISED_SESSION_TRANSFER_CANCELLED', v_target_user_id, v_transfer_row.old_session_id,
                v_caller_user_id, v_reason, jsonb_build_object('transfer_id', v_transfer_row.id, 'cancelled_by_role', v_caller_ur.role)
            );

            INSERT INTO public.activity_logs (id_siswa, nama, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_target_ur.role = 'SISWA' THEN v_target_ur.linked_entity_id ELSE NULL END,
                COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text),
                'SUPERVISED_SESSION_TRANSFER_CANCELLED',
                'Pembatalan reservasi transfer (' || v_caller_ur.role || '): ' || v_reason,
                v_caller_user_id
            );

            v_safe_out := jsonb_build_object(
                'cancelled', TRUE,
                'transferId', v_transfer_row.id,
                'targetUserId', v_target_user_id,
                'status', 'CANCELLED'
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash, 200, v_safe_out);

            RETURN jsonb_build_object('ok', TRUE, 'cancelled', TRUE, 'transfer_id', v_transfer_row.id, 'target_user_id', v_target_user_id, 'status', 'CANCELLED');
        END;
    END IF;

    RAISE EXCEPTION 'Aksi auth.rpc_internal_session_lifecycle tidak dikenal: %', p_action USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB) TO mas_app_runtime;

CREATE OR REPLACE FUNCTION auth.rpc_internal_refresh_rotate(
    p_token_hash TEXT,
    p_next_token_hash TEXT,
    p_device_id TEXT DEFAULT NULL,
    p_request_id_hash TEXT DEFAULT NULL,
    p_ip_address TEXT DEFAULT NULL,
    p_refresh_ttl_seconds INT DEFAULT 43200,
    p_recovery_window_seconds INT DEFAULT 15
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now            TIMESTAMPTZ := now();
    v_tok            auth.refresh_tokens%ROWTYPE;
    v_child_tok      auth.refresh_tokens%ROWTYPE;
    v_sess           auth.sessions%ROWTYPE;
    v_user           auth.users%ROWTYPE;
    v_ur             public.user_roles%ROWTYPE;
    v_stu            public.students%ROWTYPE;
    v_proc           public.proctors%ROWTYPE;
    v_next_id        UUID;
    v_ttl_sec        INT := GREATEST(300, LEAST(86400, COALESCE(p_refresh_ttl_seconds, 43200)));
    v_rec_win_sec    INT := GREATEST(1, LEAST(30, COALESCE(p_recovery_window_seconds, 15)));
    v_req_device     TEXT := NULLIF(btrim(COALESCE(p_device_id, '')), '');
    v_req_id_hash    TEXT := NULLIF(btrim(COALESCE(p_request_id_hash, '')), '');
    v_display_name   TEXT := NULL;
    v_cred_state     TEXT := 'ACTIVE';
    v_is_teacher     BOOLEAN := FALSE;
    v_is_proctor     BOOLEAN := FALSE;
    v_mapel          TEXT[] := '{}'::text[];
    v_eff_role       TEXT;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: fungsi rotasi refresh token internal hanya untuk backend.' USING ERRCODE = '42501';
    END IF;

    IF p_token_hash !~ '^[0-9a-f]{64}$' OR p_next_token_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'INVALID_REFRESH_TOKEN');
    END IF;

    SELECT * INTO v_tok FROM auth.refresh_tokens WHERE token_hash = p_token_hash LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'INVALID_REFRESH_TOKEN');
    END IF;

    -- Lock session FIRST then token row to guarantee deadlock-free concurrency serialization
    SELECT * INTO v_sess FROM auth.sessions WHERE id = v_tok.session_id FOR UPDATE;
    SELECT * INTO v_tok FROM auth.refresh_tokens WHERE id = v_tok.id FOR UPDATE;

    SELECT * INTO v_user FROM auth.users WHERE id = v_tok.user_id FOR SHARE;
    SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_tok.user_id AND active = TRUE FOR SHARE;

    IF v_user.id IS NULL OR v_user.disabled_at IS NOT NULL OR v_ur.user_id IS NULL THEN
        UPDATE auth.sessions
        SET status = CASE WHEN status = 'ACTIVE' THEN 'REVOKED' ELSE status END,
            fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
            revoked_reason = COALESCE(revoked_reason, 'ACCOUNT_DISABLED_OR_LOCKED'), updated_at = v_now
        WHERE id = v_sess.id;
        UPDATE auth.refresh_tokens
        SET status = CASE WHEN status IN ('ACTIVE', 'ROTATED') THEN 'REVOKED' ELSE status END,
            revoked_at = COALESCE(revoked_at, v_now), revoked_reason = COALESCE(revoked_reason, 'ACCOUNT_DISABLED_OR_LOCKED')
        WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
        RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
    END IF;

    IF v_ur.role = 'SISWA' THEN
        SELECT * INTO v_stu FROM public.students WHERE auth_user_id = v_user.id LIMIT 1;
        IF NOT FOUND OR v_stu.status <> 'AKTIF' OR v_stu.credential_state = 'LOCKED' THEN
            UPDATE auth.sessions SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'ACCOUNT_DISABLED_OR_LOCKED', updated_at = v_now WHERE id = v_sess.id;
            UPDATE auth.refresh_tokens SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'ACCOUNT_DISABLED_OR_LOCKED' WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;
        v_display_name := v_stu.nama;
        v_cred_state   := v_stu.credential_state;
        v_eff_role     := 'SISWA';
    ELSIF v_ur.role IN ('GURU', 'PENGAWAS') THEN
        SELECT * INTO v_proc FROM public.proctors WHERE auth_user_id = v_user.id LIMIT 1;
        IF NOT FOUND OR v_proc.status <> 'AKTIF' OR v_proc.credential_state = 'LOCKED' OR (NOT v_proc.is_teacher AND NOT v_proc.is_proctor) THEN
            UPDATE auth.sessions SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'ACCOUNT_DISABLED_OR_LOCKED', updated_at = v_now WHERE id = v_sess.id;
            UPDATE auth.refresh_tokens SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'ACCOUNT_DISABLED_OR_LOCKED' WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;
        v_display_name := v_proc.nama;
        v_cred_state   := v_proc.credential_state;
        v_is_teacher   := v_proc.is_teacher;
        v_is_proctor   := v_proc.is_proctor;
        v_mapel        := COALESCE(v_proc.assigned_mapel, '{}'::text[]);
        IF v_sess.app_role = 'GURU' AND v_is_teacher THEN
            v_eff_role := 'GURU';
        ELSIF v_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
            v_eff_role := 'PENGAWAS';
        ELSE
            v_eff_role := v_ur.role;
            IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
                v_eff_role := 'GURU';
            END IF;
        END IF;
    ELSE
        v_display_name := COALESCE(NULLIF(btrim(v_user.profile->>'name'), ''), 'Administrator');
        v_eff_role     := v_ur.role;
    END IF;

    IF v_sess.status = 'TRANSFERRED_FENCED' OR v_sess.fenced_at IS NOT NULL THEN
        IF v_sess.status = 'REPLAY_REVOKED' THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
        END IF;
        RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
    END IF;

    IF v_sess.status = 'REPLAY_REVOKED' THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
    END IF;

    IF v_sess.status IN ('LOGGED_OUT', 'REVOKED') THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_REVOKED');
    END IF;

    IF v_sess.status = 'EXPIRED' OR v_sess.expires_at <= v_now THEN
        UPDATE auth.sessions SET status = 'EXPIRED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = COALESCE(revoked_reason, 'SESSION_TTL_EXPIRED'), updated_at = v_now WHERE id = v_sess.id;
        UPDATE auth.refresh_tokens SET status = 'EXPIRED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = COALESCE(revoked_reason, 'SESSION_TTL_EXPIRED') WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
        RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_EXPIRED');
    END IF;

    -- Case A: Happy path - token is ACTIVE
    IF v_tok.status = 'ACTIVE' THEN
        IF v_tok.expires_at <= v_now THEN
            UPDATE auth.refresh_tokens SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'REFRESH_TTL_EXPIRED' WHERE id = v_tok.id;
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
        END IF;

        IF v_req_device IS NOT NULL AND v_req_device <> v_sess.device_id THEN
            UPDATE auth.refresh_tokens SET status = 'REPLAY_REVOKED', revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY' WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            UPDATE auth.sessions SET status = 'REPLAY_REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY', updated_at = v_now WHERE id = v_sess.id;
            IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
                UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
            END IF;
            INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, ip_address, reason)
            VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, p_ip_address, 'DEVICE_MISMATCH');
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
        END IF;

        -- F12: retire the old ACTIVE row before inserting its replacement.
        -- The session/token locks and enclosing transaction make this atomic.
        -- A failed INSERT rolls back retirement; the unique index stays enforced.
        UPDATE auth.refresh_tokens
        SET status = 'ROTATED',
            rotated_at = v_now,
            rotation_request_id_hash = v_req_id_hash
        WHERE id = v_tok.id;

        INSERT INTO auth.refresh_tokens (
            session_id, session_family_id, user_id, token_hash, generation, parent_token_id, status, expires_at
        ) VALUES (
            v_sess.id, v_sess.session_family_id, v_user.id, p_next_token_hash, v_tok.generation + 1, v_tok.id,
            'ACTIVE', LEAST(v_sess.expires_at, v_now + make_interval(secs => v_ttl_sec))
        )
        RETURNING id INTO v_next_id;

        UPDATE auth.refresh_tokens
        SET replaced_by_token_id = v_next_id
        WHERE id = v_tok.id;

        UPDATE auth.sessions SET last_seen_at = v_now, updated_at = v_now WHERE id = v_sess.id;

        INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, client_type, ip_address, reason, metadata)
        VALUES ('REFRESH_ROTATED', v_user.id, v_sess.id, v_sess.session_family_id, v_sess.device_id, v_sess.client_type, p_ip_address, 'NORMAL_ROTATION', jsonb_build_object('generation', v_tok.generation + 1));

        RETURN jsonb_build_object(
            'ok', TRUE,
            'recovered', FALSE,
            'user_id', v_user.id,
            'session_id', v_sess.id,
            'session_version', v_sess.session_version,
            'auth_version', v_user.auth_version,
            'account_env', v_user.account_env,
            'role', v_eff_role,
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_display_name,
            'credential_state', v_cred_state,
            'must_change_password', v_ur.must_change_password,
            'is_teacher', v_is_teacher,
            'is_proctor', v_is_proctor,
            'assigned_mapel', to_jsonb(v_mapel),
            'generation', v_tok.generation + 1
        );
    END IF;

    -- Case B: Already ROTATED token presented again -> allow ONLY strictly bounded lost-response recovery; else REPLAY!
    IF v_tok.status = 'ROTATED' THEN
        IF v_req_id_hash IS NOT NULL
           AND v_tok.rotation_request_id_hash IS NOT NULL
           AND v_tok.rotation_request_id_hash = v_req_id_hash
           AND v_req_device IS NOT NULL
           AND v_req_device = v_sess.device_id
           AND v_tok.recovery_used_at IS NULL
           AND v_tok.rotated_at IS NOT NULL
           AND (v_now - v_tok.rotated_at) <= make_interval(secs => v_rec_win_sec)
           AND v_tok.replaced_by_token_id IS NOT NULL THEN

            SELECT * INTO v_child_tok
            FROM auth.refresh_tokens
            WHERE id = v_tok.replaced_by_token_id
            FOR UPDATE;

            IF FOUND AND v_child_tok.status = 'ACTIVE' THEN
                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'LOST_RESPONSE_SUPERSEDED'
                WHERE id = v_child_tok.id;

                UPDATE auth.refresh_tokens
                SET recovery_used_at = v_now
                WHERE id = v_tok.id;

                INSERT INTO auth.refresh_tokens (
                    session_id, session_family_id, user_id, token_hash, generation, parent_token_id, status, expires_at
                ) VALUES (
                    v_sess.id, v_sess.session_family_id, v_user.id, p_next_token_hash, v_child_tok.generation + 1, v_child_tok.id,
                    'ACTIVE', LEAST(v_sess.expires_at, v_now + make_interval(secs => v_ttl_sec))
                )
                RETURNING id INTO v_next_id;

                UPDATE auth.refresh_tokens
                SET replaced_by_token_id = v_next_id
                WHERE id = v_tok.id;

                UPDATE auth.sessions SET last_seen_at = v_now, updated_at = v_now WHERE id = v_sess.id;

                INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, client_type, ip_address, reason, metadata)
                VALUES ('REFRESH_LOST_RESPONSE_RECOVERED', v_user.id, v_sess.id, v_sess.session_family_id, v_sess.device_id, v_sess.client_type, p_ip_address, 'BOUNDED_IDEMPOTENT_RECOVERY', jsonb_build_object('superseded_token_id', v_child_tok.id, 'generation', v_child_tok.generation + 1));

                RETURN jsonb_build_object(
                    'ok', TRUE,
                    'recovered', TRUE,
                    'user_id', v_user.id,
                    'session_id', v_sess.id,
                    'session_version', v_sess.session_version,
                    'auth_version', v_user.auth_version,
                    'account_env', v_user.account_env,
                    'role', v_eff_role,
                    'linked_entity_id', v_ur.linked_entity_id,
                    'display_name', v_display_name,
                    'credential_state', v_cred_state,
                    'must_change_password', v_ur.must_change_password,
                    'is_teacher', v_is_teacher,
                    'is_proctor', v_is_proctor,
                    'assigned_mapel', to_jsonb(v_mapel),
                    'generation', v_child_tok.generation + 1
                );
            END IF;
        END IF;

        -- Any non-recoverable reuse of rotated token = REPLAY ATTACK -> revoke entire token family & fence session!
        UPDATE auth.refresh_tokens
        SET status = 'REPLAY_REVOKED', revoked_at = v_now, revoked_reason = 'REFRESH_TOKEN_REPLAY_DETECTED'
        WHERE session_family_id = v_tok.session_family_id
          AND status IN ('ACTIVE', 'ROTATED', 'REVOKED');

        UPDATE auth.sessions
        SET status = 'REPLAY_REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
            revoked_reason = 'REFRESH_TOKEN_REPLAY_DETECTED', updated_at = v_now
        WHERE session_family_id = v_tok.session_family_id;

        IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
            UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
        END IF;

        INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, client_type, ip_address, reason)
        VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, v_sess.client_type, p_ip_address, 'ROTATED_TOKEN_REPLAY');

        INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
        VALUES (COALESCE(v_display_name, v_user.id::text), 'REFRESH_TOKEN_REPLAY_DETECTED', 'Keluarga token dicabut karena penggunaan ulang refresh token.', v_user.id);

        RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
    END IF;

    -- Case C: Revoked token reuse triggers replay family lock
    IF v_tok.status IN ('REVOKED', 'REPLAY_REVOKED') THEN
        UPDATE auth.refresh_tokens
        SET status = 'REPLAY_REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'REFRESH_TOKEN_REPLAY_DETECTED'
        WHERE session_family_id = v_tok.session_family_id;

        UPDATE auth.sessions
        SET status = 'REPLAY_REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
            revoked_reason = 'REFRESH_TOKEN_REPLAY_DETECTED', updated_at = v_now
        WHERE session_family_id = v_tok.session_family_id;

        IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
            UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
        END IF;

        INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, ip_address, reason)
        VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, p_ip_address, 'REVOKED_TOKEN_REPLAY');

        RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) TO mas_app_runtime;

CREATE OR REPLACE FUNCTION auth.rpc_internal_verify_session_and_credentials(
    p_action TEXT,
    p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action             TEXT := upper(btrim(COALESCE(p_action, 'VALIDATE_SESSION')));
    v_now                TIMESTAMPTZ := now();
    v_user_id            UUID;
    v_session_id         UUID;
    v_caller_user_id     UUID;
    v_caller_session_id  UUID;
    v_target_user_id     UUID;
    v_auth_ver           BIGINT;
    v_sess_ver           INT;
    v_expected_env       TEXT;
    v_lock_mutation      BOOLEAN;
    v_sess               auth.sessions%ROWTYPE;
    v_caller_sess        auth.sessions%ROWTYPE;
    v_user               auth.users%ROWTYPE;
    v_ur                 public.user_roles%ROWTYPE;
    v_caller_ur          public.user_roles%ROWTYPE;
    v_target_ur          public.user_roles%ROWTYPE;
    v_stu                public.students%ROWTYPE;
    v_proc               public.proctors%ROWTYPE;
    v_display_name       TEXT := NULL;
    v_cred_state         TEXT := 'ACTIVE';
    v_is_teacher         BOOLEAN := FALSE;
    v_is_proctor         BOOLEAN := FALSE;
    v_mapel              TEXT[] := '{}'::text[];
    v_eff_role           TEXT;
    v_reauth_win_sec     INT;
    v_reauth_server_ok   BOOLEAN;
    v_expected_auth_ver  BIGINT;
    v_idem_claimed       BOOLEAN := FALSE;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: verifikasi sesi/kredensial internal hanya untuk backend.' USING ERRCODE = '42501';
    END IF;

    IF v_action = 'VALIDATE_SESSION' THEN
        v_user_id       := (p_payload->>'user_id')::uuid;
        v_session_id    := (p_payload->>'session_id')::uuid;
        v_auth_ver      := (p_payload->>'auth_version')::bigint;
        v_sess_ver      := (p_payload->>'session_version')::int;
        v_expected_env  := NULLIF(upper(btrim(COALESCE(p_payload->>'account_env', ''))), '');
        v_lock_mutation := COALESCE((p_payload->>'lock_for_mutation')::boolean, FALSE);

        IF v_lock_mutation THEN
            SELECT * INTO v_sess FROM auth.sessions WHERE id = v_session_id AND user_id = v_user_id FOR SHARE;
            SELECT * INTO v_user FROM auth.users WHERE id = v_user_id FOR SHARE;
        ELSE
            SELECT * INTO v_sess FROM auth.sessions WHERE id = v_session_id AND user_id = v_user_id;
            SELECT * INTO v_user FROM auth.users WHERE id = v_user_id;
        END IF;

        IF v_sess.id IS NULL THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;
        IF v_sess.fenced_at IS NOT NULL OR v_sess.status IN ('REVOKED', 'LOGGED_OUT', 'TRANSFERRED_FENCED', 'REPLAY_REVOKED') THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;
        IF v_sess.status = 'EXPIRED' OR v_sess.expires_at <= v_now THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_EXPIRED');
        END IF;
        IF v_sess.session_version <> v_sess_ver THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_VERSION_STALE');
        END IF;
        IF v_user.id IS NULL OR v_user.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;
        IF v_user.auth_version <> v_auth_ver THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'AUTH_VERSION_STALE');
        END IF;
        IF v_expected_env IS NOT NULL AND (v_user.account_env <> v_expected_env OR v_sess.account_env <> v_expected_env) THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ENV_SCOPE_MISMATCH');
        END IF;

        SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_user_id AND active = TRUE LIMIT 1;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF v_ur.role = 'SISWA' THEN
            SELECT * INTO v_stu FROM public.students WHERE auth_user_id = v_user_id LIMIT 1;
            IF NOT FOUND OR v_stu.status <> 'AKTIF' OR v_stu.credential_state = 'LOCKED' THEN
                RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            v_display_name := v_stu.nama;
            v_cred_state   := v_stu.credential_state;
            v_eff_role     := 'SISWA';
        ELSIF v_ur.role IN ('GURU', 'PENGAWAS') THEN
            SELECT * INTO v_proc FROM public.proctors WHERE auth_user_id = v_user_id LIMIT 1;
            IF NOT FOUND OR v_proc.status <> 'AKTIF' OR v_proc.credential_state = 'LOCKED' OR (NOT v_proc.is_teacher AND NOT v_proc.is_proctor) THEN
                RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            v_display_name := v_proc.nama;
            v_cred_state   := v_proc.credential_state;
            v_is_teacher   := v_proc.is_teacher;
            v_is_proctor   := v_proc.is_proctor;
            v_mapel        := COALESCE(v_proc.assigned_mapel, '{}'::text[]);
            IF v_sess.app_role = 'GURU' AND v_is_teacher THEN
                v_eff_role := 'GURU';
            ELSIF v_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSE
                v_eff_role := v_ur.role;
                IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
                    v_eff_role := 'PENGAWAS';
                ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
                    v_eff_role := 'GURU';
                END IF;
            END IF;
        ELSE
            v_display_name := COALESCE(NULLIF(btrim(v_user.profile->>'name'), ''), 'Administrator');
            v_eff_role     := v_ur.role;
        END IF;

        -- Throttled heartbeat update (skip under FOR SHARE mutation check or within 60s to avoid write amplification)
        IF NOT v_lock_mutation AND (v_now - v_sess.last_seen_at) > interval '60 seconds' THEN
            UPDATE auth.sessions SET last_seen_at = v_now WHERE id = v_sess.id AND status = 'ACTIVE';
        END IF;

        RETURN jsonb_build_object(
            'valid', TRUE,
            'user_id', v_user.id,
            'session_id', v_sess.id,
            'role', v_eff_role,
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_display_name,
            'must_change_password', v_ur.must_change_password,
            'credential_state', v_cred_state,
            'is_teacher', v_is_teacher,
            'is_proctor', v_is_proctor,
            'assigned_mapel', to_jsonb(v_mapel),
            'account_env', v_user.account_env,
            'auth_version', v_user.auth_version,
            'session_version', v_sess.session_version,
            'last_reauth_at', v_sess.last_reauth_at,
            'device_id', v_sess.device_id,
            'client_type', v_sess.client_type
        );
    END IF;

    IF v_action = 'BOOTSTRAP_FIRST_ADMIN' THEN
        DECLARE
            v_email     TEXT := lower(btrim(COALESCE(p_payload->>'email', '')));
            v_entity_id TEXT := btrim(COALESCE(p_payload->>'entity_id', 'ADM-01'));
            v_nama      TEXT := btrim(COALESCE(p_payload->>'nama', ''));
            v_username  TEXT := btrim(COALESCE(p_payload->>'username', ''));
            v_pwd_hash  TEXT := p_payload->>'password_hash';
            v_pwd_algo  TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_new_uid   UUID := COALESCE(NULLIF(p_payload->>'user_id', '')::uuid, gen_random_uuid());
        BEGIN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_bootstrap_first_admin'));

            IF EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'ADMIN' AND active = TRUE)
               OR EXISTS (
                   SELECT 1 FROM public.school_settings ss
                   WHERE ss.key = 'auth_first_admin_bootstrapped' AND lower(btrim(ss.value)) = 'true'
               ) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'BOOTSTRAP_REJECTED');
            END IF;

            IF v_email = '' OR v_nama = '' OR v_entity_id = '' OR v_pwd_hash IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            INSERT INTO auth.users (
                id, email, email_verified, profile, password_hash, password_algo, password_updated_at, auth_version, account_env
            ) VALUES (
                v_new_uid,
                v_email,
                TRUE,
                jsonb_build_object('name', v_nama, 'username', COALESCE(NULLIF(v_username, ''), v_email)),
                v_pwd_hash,
                v_pwd_algo,
                v_now,
                1,
                'OFFICIAL'
            );

            INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
            VALUES (v_new_uid, 'ADMIN', v_entity_id, TRUE, FALSE);

            INSERT INTO public.school_settings (key, value, description)
            VALUES ('auth_first_admin_bootstrapped', 'true', 'Kunci permanen satu-kali setelah admin pertama dibuat')
            ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = v_now;

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (v_nama, 'BOOTSTRAP_FIRST_ADMIN', 'Admin pertama (' || v_entity_id || ') didaftarkan secara mandiri', v_new_uid);

            INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
            VALUES (v_new_uid, 'ADMIN', 'ADMIN_PROVISIONED', 1, v_new_uid);

            RETURN jsonb_build_object(
                'ok', TRUE,
                'bootstrapped', TRUE,
                'user_id', v_new_uid,
                'role', 'ADMIN',
                'linked_entity_id', v_entity_id
            );
        END;
    END IF;

    IF v_action = 'ADMIN_PROVISION' THEN
        DECLARE
            v_role        TEXT := upper(btrim(COALESCE(p_payload->>'role', '')));
            v_entity_id   TEXT := btrim(COALESCE(p_payload->>'entity_id', ''));
            v_nama        TEXT := btrim(COALESCE(p_payload->>'nama', ''));
            v_username    TEXT := btrim(COALESCE(p_payload->>'username', ''));
            v_email       TEXT := lower(btrim(COALESCE(p_payload->>'email', '')));
            v_kelas       TEXT := NULLIF(btrim(COALESCE(p_payload->>'kelas', '')), '');
            v_nis         TEXT := NULLIF(btrim(COALESCE(p_payload->>'nis', '')), '');
            v_staff_nip   TEXT := NULLIF(btrim(COALESCE(p_payload->>'staff_nip', '')), '');
            v_pwd_hash    TEXT := p_payload->>'password_hash';
            v_pwd_algo    TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_is_t        BOOLEAN := COALESCE((p_payload->>'is_teacher')::boolean, v_role = 'GURU');
            v_is_p        BOOLEAN := COALESCE((p_payload->>'is_proctor')::boolean, v_role = 'PENGAWAS');
            v_must_chg    BOOLEAN := COALESCE((p_payload->>'must_change_password')::boolean, v_role <> 'ADMIN');
            v_pin_prt     BOOLEAN := COALESCE((p_payload->>'mark_pin_printed')::boolean, FALSE);
            v_state       TEXT := CASE WHEN v_pin_prt THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
            v_existing_uid UUID;
            v_new_uid      UUID;
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_prov_out      JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            IF v_role NOT IN ('SISWA', 'GURU', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' OR v_nama = '' OR v_username = '' OR v_email = '' OR v_pwd_hash IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;
            IF v_role = 'SISWA' AND v_kelas IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;
            IF v_role IN ('GURU', 'PENGAWAS') AND NOT v_is_t AND NOT v_is_p THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_PROVISION', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            IF v_role = 'SISWA' THEN
                SELECT s.auth_user_id INTO v_existing_uid FROM public.students s WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id) LIMIT 1;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                SELECT p.auth_user_id INTO v_existing_uid FROM public.proctors p WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id) LIMIT 1;
            ELSE
                SELECT ur.user_id INTO v_existing_uid FROM public.user_roles ur WHERE ur.role = 'ADMIN' AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id) LIMIT 1;
            END IF;

            IF v_existing_uid IS NOT NULL THEN
                v_new_uid := v_existing_uid;
                PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_new_uid::text));
                UPDATE auth.users
                SET
                    email = v_email,
                    profile = jsonb_build_object('name', v_nama, 'username', v_username),
                    password_hash = v_pwd_hash,
                    password_algo = v_pwd_algo,
                    password_updated_at = v_now,
                    auth_version = auth_version + 1,
                    disabled_at = NULL,
                    updated_at = v_now
                WHERE id = v_new_uid
                RETURNING auth_version INTO v_auth_ver;

                UPDATE auth.sessions SET status = 'REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'ADMIN_REPROVISION', updated_at = v_now
                WHERE user_id = v_new_uid AND status = 'ACTIVE';
                UPDATE auth.refresh_tokens SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'ADMIN_REPROVISION'
                WHERE user_id = v_new_uid AND status IN ('ACTIVE', 'ROTATED');
            ELSE
                v_new_uid := gen_random_uuid();
                v_auth_ver := 1;
                INSERT INTO auth.users (
                    id, email, email_verified, profile, password_hash, password_algo, password_updated_at, auth_version, account_env
                ) VALUES (
                    v_new_uid, v_email, TRUE, jsonb_build_object('name', v_nama, 'username', v_username), v_pwd_hash, v_pwd_algo, v_now, 1, 'OFFICIAL'
                );
            END IF;

            INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
            VALUES (v_new_uid, v_role, v_entity_id, TRUE, v_must_chg)
            ON CONFLICT (user_id) DO UPDATE
            SET role = EXCLUDED.role, linked_entity_id = EXCLUDED.linked_entity_id, active = TRUE,
                must_change_password = EXCLUDED.must_change_password, updated_at = v_now;

            IF jsonb_typeof(p_payload->'assigned_mapel') = 'array' THEN
                SELECT COALESCE(array_agg(btrim(val)), '{}'::text[]) INTO v_mapel
                FROM jsonb_array_elements_text(p_payload->'assigned_mapel') AS val
                WHERE btrim(val) <> '';
            END IF;

            IF v_role = 'SISWA' THEN
                INSERT INTO public.students (
                    auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, initial_pin_printed_at
                ) VALUES (
                    v_new_uid, v_entity_id, v_nis, v_nama, v_kelas, v_username, 'AKTIF', v_state, CASE WHEN v_pin_prt THEN v_now ELSE NULL END
                )
                ON CONFLICT (id_siswa) DO UPDATE SET
                    auth_user_id = EXCLUDED.auth_user_id, nis = COALESCE(EXCLUDED.nis, public.students.nis),
                    nama = EXCLUDED.nama, kelas = EXCLUDED.kelas, username = EXCLUDED.username,
                    status = 'AKTIF', credential_state = v_state,
                    initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.students.initial_pin_printed_at),
                    updated_at = v_now;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                INSERT INTO public.proctors (
                    auth_user_id, id_pengawas, nama, username, status, credential_state, initial_pin_printed_at,
                    is_teacher, is_proctor, assigned_mapel, staff_nip, identity_status
                ) VALUES (
                    v_new_uid, v_entity_id, v_nama, v_username, 'AKTIF', v_state, CASE WHEN v_pin_prt THEN v_now ELSE NULL END,
                    v_is_t, v_is_p, v_mapel, v_staff_nip, 'VERIFIED'
                )
                ON CONFLICT (id_pengawas) DO UPDATE SET
                    auth_user_id = EXCLUDED.auth_user_id, nama = EXCLUDED.nama, username = EXCLUDED.username,
                    status = 'AKTIF', credential_state = v_state,
                    initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.proctors.initial_pin_printed_at),
                    is_teacher = EXCLUDED.is_teacher, is_proctor = EXCLUDED.is_proctor, assigned_mapel = EXCLUDED.assigned_mapel,
                    staff_nip = COALESCE(EXCLUDED.staff_nip, public.proctors.staff_nip), identity_status = 'VERIFIED', updated_at = v_now;
            END IF;

            IF v_role = 'ADMIN' THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_new_uid, 'ADMIN', 'ADMIN_PROVISIONED', v_auth_ver, v_caller_user_id);
            END IF;

            INSERT INTO public.activity_logs (id_siswa, nama, kelas, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
                v_nama, COALESCE(v_kelas, ''), 'ADMIN_PROVISION_ACCOUNT',
                'Akun ' || v_role || ' (' || v_entity_id || ') diprovisikan', v_caller_user_id
            );

            v_prov_out := jsonb_build_object(
                'provisioned', TRUE,
                'user_id', v_new_uid,
                'role', v_role,
                'linked_entity_id', v_entity_id,
                'username', v_username,
                'credential_state', CASE WHEN v_role = 'ADMIN' THEN 'ACTIVE' ELSE v_state END,
                'must_change_password', v_must_chg,
                'is_teacher', v_is_t,
                'is_proctor', v_is_p,
                'assigned_mapel', to_jsonb(v_mapel)
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_PROVISION', v_idem_key_hash, v_req_fp_hash, 200, v_prov_out);

            RETURN jsonb_build_object('ok', TRUE) || v_prov_out;
        END;
    END IF;

    IF v_action = 'ADMIN_RESET_CREDENTIAL' THEN
        DECLARE
            v_role       TEXT := upper(btrim(COALESCE(p_payload->>'target_role', '')));
            v_entity_id  TEXT := btrim(COALESCE(p_payload->>'entity_id', ''));
            v_pwd_hash   TEXT := p_payload->>'password_hash';
            v_pwd_algo   TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_pin_prt    BOOLEAN := COALESCE((p_payload->>'mark_pin_printed')::boolean, FALSE);
            v_unlock     BOOLEAN := COALESCE((p_payload->>'unlock')::boolean, TRUE);
            v_new_state  TEXT := CASE WHEN v_pin_prt THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
            v_nama          TEXT := '';
            v_kelas         TEXT := '';
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_reset_out     JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            IF v_role = 'SISWA' THEN
                SELECT s.auth_user_id, s.nama, s.kelas INTO v_target_user_id, v_nama, v_kelas
                FROM public.students s WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id) FOR UPDATE;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                SELECT p.auth_user_id, p.nama, ''::text INTO v_target_user_id, v_nama, v_kelas
                FROM public.proctors p WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id) FOR UPDATE;
            ELSE
                SELECT ur.user_id, COALESCE(au.profile->>'name', 'Administrator'), ''::text
                INTO v_target_user_id, v_nama, v_kelas
                FROM public.user_roles ur JOIN auth.users au ON au.id = ur.user_id
                WHERE ur.role = 'ADMIN' AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id) FOR UPDATE;
            END IF;

            IF v_target_user_id IS NULL THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));

            UPDATE auth.users
            SET
                password_hash = v_pwd_hash,
                password_algo = v_pwd_algo,
                password_updated_at = v_now,
                auth_version = auth_version + 1,
                disabled_at = CASE WHEN v_unlock THEN NULL ELSE disabled_at END,
                updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            UPDATE public.user_roles
            SET active = v_unlock, must_change_password = TRUE, updated_at = v_now
            WHERE user_id = v_target_user_id;

            IF v_role = 'SISWA' THEN
                UPDATE public.students
                SET credential_state = v_new_state,
                    status = CASE WHEN v_unlock THEN 'AKTIF' ELSE status END,
                    initial_pin_printed_at = CASE WHEN v_pin_prt THEN v_now ELSE initial_pin_printed_at END,
                    updated_at = v_now
                WHERE lower(btrim(id_siswa)) = lower(v_entity_id);
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors
                SET credential_state = v_new_state,
                    status = CASE WHEN v_unlock THEN 'AKTIF' ELSE status END,
                    initial_pin_printed_at = CASE WHEN v_pin_prt THEN v_now ELSE initial_pin_printed_at END,
                    updated_at = v_now
                WHERE lower(btrim(id_pengawas)) = lower(v_entity_id);
            END IF;

            -- CF-03: Immediately revoke all active sessions & refresh tokens of reset account
            UPDATE auth.sessions
            SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
                revoked_reason = 'CREDENTIAL_RESET_BY_ADMIN', updated_at = v_now
            WHERE user_id = v_target_user_id AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'CREDENTIAL_RESET_BY_ADMIN'
            WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

            IF v_unlock THEN
                UPDATE auth.session_transfer_records
                SET
                    hold_active = FALSE,
                    status = 'CANCELLED',
                    cancelled_by_user_id = v_caller_user_id,
                    cancelled_at = v_now,
                    cancel_reason = 'CREDENTIAL_RESET_BY_ADMIN'
                WHERE target_user_id = v_target_user_id AND hold_active = TRUE;
            END IF;

            IF v_role = 'ADMIN' THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_target_user_id, 'ADMIN', 'ADMIN_CREDENTIAL_RESET', v_auth_ver, v_caller_user_id);
            END IF;

            INSERT INTO auth.session_audit_logs (event_type, user_id, actor_user_id, reason)
            VALUES ('ADMIN_CREDENTIAL_RESET_REVOKED', v_target_user_id, v_caller_user_id, 'CREDENTIAL_RESET');

            INSERT INTO public.activity_logs (id_siswa, nama, kelas, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
                v_nama, COALESCE(v_kelas, ''), 'ADMIN_RESET_CREDENTIAL',
                'Rotasi kredensial ' || v_role || ' (' || v_entity_id || ', state=' || v_new_state || ')', v_caller_user_id
            );

            v_reset_out := jsonb_build_object(
                'reset', TRUE,
                'user_id', v_target_user_id,
                'role', v_role,
                'linked_entity_id', v_entity_id,
                'credential_state', CASE WHEN v_role = 'ADMIN' THEN 'ACTIVE' ELSE v_new_state END,
                'must_change_password', TRUE,
                'auth_version', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash, 200, v_reset_out);

            RETURN jsonb_build_object('ok', TRUE) || v_reset_out;
        END;
    END IF;

    IF v_action = 'CHANGE_OWN_PASSWORD' THEN
        DECLARE
            v_pwd_hash   TEXT := p_payload->>'password_hash';
            v_pwd_algo   TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_next_rt    TEXT := btrim(COALESCE(p_payload->>'next_refresh_token_hash', ''));
            v_ttl_sec    INT := GREATEST(300, LEAST(86400, COALESCE((p_payload->>'session_ttl_seconds')::int, 43200)));
            v_new_sid    UUID;
            v_new_fam    UUID;
        BEGIN
            v_caller_user_id    := (p_payload->>'user_id')::uuid;
            v_caller_session_id := (p_payload->>'session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_caller_user_id::text));

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR UPDATE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR UPDATE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR UPDATE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            UPDATE auth.users
            SET password_hash = v_pwd_hash, password_algo = v_pwd_algo, password_updated_at = v_now,
                auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_caller_user_id AND disabled_at IS NULL
            RETURNING * INTO v_user;

            UPDATE public.user_roles
            SET must_change_password = FALSE, updated_at = v_now
            WHERE user_id = v_caller_user_id;

            IF v_ur.role = 'SISWA' THEN
                UPDATE public.students SET credential_state = 'ACTIVE', updated_at = v_now
                WHERE auth_user_id = v_caller_user_id
                RETURNING nama INTO v_display_name;
            ELSIF v_ur.role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors SET credential_state = 'ACTIVE', updated_at = v_now
                WHERE auth_user_id = v_caller_user_id
                RETURNING nama, is_teacher, is_proctor, COALESCE(assigned_mapel, '{}'::text[])
                INTO v_display_name, v_is_teacher, v_is_proctor, v_mapel;
            ELSE
                v_display_name := COALESCE(NULLIF(btrim(v_user.profile->>'name'), ''), 'Administrator');
            END IF;

            -- CF-03: Revoke ALL previous active sessions & tokens BEFORE issuing the clean post-rotation session
            UPDATE auth.sessions
            SET status = 'REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'PASSWORD_CHANGED', updated_at = v_now
            WHERE user_id = v_caller_user_id AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'PASSWORD_CHANGED'
            WHERE user_id = v_caller_user_id AND status IN ('ACTIVE', 'ROTATED');

            v_new_sid := gen_random_uuid();
            v_new_fam := gen_random_uuid();

            IF v_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'GURU' AND v_is_teacher THEN
                v_eff_role := 'GURU';
            ELSIF v_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSE
                v_eff_role := v_ur.role;
            END IF;

            INSERT INTO auth.sessions (
                id, user_id, session_family_id, session_version, account_env, app_role,
                client_type, device_id, device_label, ip_address, status,
                last_reauth_at, last_seen_at, expires_at
            ) VALUES (
                v_new_sid, v_caller_user_id, v_new_fam, 1, v_user.account_env, v_eff_role,
                v_caller_sess.client_type, v_caller_sess.device_id, v_caller_sess.device_label, v_caller_sess.ip_address, 'ACTIVE',
                v_now, v_now, v_now + make_interval(secs => v_ttl_sec)
            );

            INSERT INTO auth.refresh_tokens (
                session_id, session_family_id, user_id, token_hash, generation, status, expires_at
            ) VALUES (
                v_new_sid, v_new_fam, v_caller_user_id, v_next_rt, 1, 'ACTIVE', v_now + make_interval(secs => v_ttl_sec)
            );

            INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason)
            VALUES ('PASSWORD_CHANGED_SESSION_ROTATED', v_caller_user_id, v_new_sid, v_new_fam, v_caller_sess.device_id, v_caller_sess.client_type, v_caller_user_id, 'OWN_PASSWORD_CHANGE');

            INSERT INTO public.activity_logs (id_siswa, nama, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_ur.role = 'SISWA' THEN v_ur.linked_entity_id ELSE NULL END,
                COALESCE(v_display_name, v_ur.linked_entity_id), 'USER_COMPLETE_PASSWORD_CHANGE',
                'Pengguna menyelesaikan pembaruan kata sandi; seluruh token lama dicabut efektif', v_caller_user_id
            );

            RETURN jsonb_build_object(
                'ok', TRUE,
                'password_changed', TRUE,
                'user_id', v_caller_user_id,
                'session_id', v_new_sid,
                'session_version', 1,
                'auth_version', v_user.auth_version,
                'account_env', v_user.account_env,
                'role', v_eff_role,
                'linked_entity_id', v_ur.linked_entity_id,
                'display_name', v_display_name,
                'must_change_password', FALSE,
                'credential_state', 'ACTIVE',
                'is_teacher', v_is_teacher,
                'is_proctor', v_is_proctor,
                'assigned_mapel', to_jsonb(v_mapel)
            );
        END;
    END IF;

    IF v_action = 'SET_ACCOUNT_STATUS' THEN
        DECLARE
            v_active        BOOLEAN := COALESCE((p_payload->>'active')::boolean, FALSE);
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_status_out    JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_target_user_id    := (p_payload->>'target_user_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            IF v_target_user_id = v_caller_user_id AND NOT v_active THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'SELF_DEACTIVATION_FORBIDDEN');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));

            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id FOR UPDATE;
            IF NOT FOUND THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            UPDATE public.user_roles SET active = v_active, updated_at = v_now WHERE user_id = v_target_user_id;

            UPDATE auth.users
            SET
                disabled_at = CASE WHEN v_active THEN NULL ELSE v_now END,
                auth_version = CASE WHEN v_active THEN auth_version ELSE auth_version + 1 END,
                updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            IF v_target_ur.role = 'SISWA' THEN
                UPDATE public.students SET status = CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, updated_at = v_now WHERE auth_user_id = v_target_user_id;
            ELSIF v_target_ur.role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors SET status = CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, updated_at = v_now WHERE auth_user_id = v_target_user_id;
            END IF;

            IF NOT v_active THEN
                UPDATE auth.sessions
                SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
                    revoked_reason = 'ACCOUNT_DEACTIVATED', updated_at = v_now
                WHERE user_id = v_target_user_id AND status = 'ACTIVE';

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'ACCOUNT_DEACTIVATED'
                WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

                IF v_target_ur.role = 'ADMIN' THEN
                    INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                    VALUES (v_target_user_id, 'ADMIN', 'ADMIN_DEACTIVATED', v_auth_ver, v_caller_user_id);
                END IF;

                INSERT INTO auth.session_audit_logs (event_type, user_id, actor_user_id, reason)
                VALUES ('ACCOUNT_DEACTIVATED_REVOKED', v_target_user_id, v_caller_user_id, 'ADMIN_DEACTIVATED_ACCOUNT');
            END IF;

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text), 'ADMIN_SET_ACCOUNT_STATUS',
                'Status akun ' || v_target_ur.role || ' diubah menjadi ' || CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, v_caller_user_id);

            v_status_out := jsonb_build_object(
                'updated', TRUE,
                'user_id', v_target_user_id,
                'role', v_target_ur.role,
                'linked_entity_id', v_target_ur.linked_entity_id,
                'active', v_active,
                'auth_version', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash, 200, v_status_out);

            RETURN jsonb_build_object('ok', TRUE) || v_status_out;
        END;
    END IF;

    RAISE EXCEPTION 'Aksi auth.rpc_internal_verify_session_and_credentials tidak dikenal: %', p_action USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB) TO mas_app_runtime;

-- ============================================================================
-- 4. Session-Scoped Public Role, Auth Context, Staff Role Switch & Proctor Snapshot
-- ============================================================================
CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_claims    JSONB := auth.jwt();
    v_sid_raw   TEXT := NULLIF(btrim(COALESCE(v_claims->>'sid', '')), '');
    v_sid       UUID;
    v_ur        public.user_roles%ROWTYPE;
    v_sess      auth.sessions%ROWTYPE;
    v_proc      public.proctors%ROWTYPE;
    v_eff_role  TEXT;
BEGIN
    IF v_uid IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT * INTO v_ur
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_sid_raw IS NOT NULL THEN
        IF v_sid_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN NULL;
        END IF;
        v_sid := v_sid_raw::uuid;
        SELECT * INTO v_sess
        FROM auth.sessions s
        WHERE s.id = v_sid
          AND s.user_id = v_uid
          AND s.status = 'ACTIVE'
          AND s.fenced_at IS NULL
          AND s.expires_at > now()
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        v_eff_role := v_sess.app_role;
    ELSE
        v_eff_role := v_ur.role;
    END IF;

    IF v_eff_role = 'ADMIN' THEN
        IF v_ur.role <> 'ADMIN' THEN
            RETURN NULL;
        END IF;
        RETURN 'ADMIN';
    ELSIF v_eff_role = 'SISWA' THEN
        IF v_ur.role <> 'SISWA' THEN
            RETURN NULL;
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.students st
            WHERE st.auth_user_id = v_uid
              AND st.status = 'AKTIF'
        ) THEN
            RETURN 'SISWA';
        END IF;
        RETURN NULL;
    ELSIF v_eff_role IN ('GURU', 'PENGAWAS') THEN
        IF v_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
            RETURN NULL;
        END IF;
        SELECT * INTO v_proc
        FROM public.proctors p
        WHERE p.auth_user_id = v_uid
          AND p.status = 'AKTIF'
          AND p.credential_state <> 'LOCKED'
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN NULL;
        END IF;
        IF v_eff_role = 'GURU' AND (v_proc.is_teacher = TRUE OR v_ur.role = 'GURU') THEN
            RETURN 'GURU';
        END IF;
        IF v_eff_role = 'PENGAWAS' AND (v_proc.is_proctor = TRUE OR v_ur.role = 'PENGAWAS') THEN
            RETURN 'PENGAWAS';
        END IF;
        RETURN NULL;
    END IF;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_my_auth_context()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid            UUID := (SELECT auth.uid());
    v_claims         JSONB := auth.jwt();
    v_sid_raw        TEXT := NULLIF(btrim(COALESCE(v_claims->>'sid', '')), '');
    v_sid            UUID;
    v_ur             public.user_roles%ROWTYPE;
    v_sess           auth.sessions%ROWTYPE;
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

    IF v_sid_raw IS NOT NULL THEN
        IF v_sid_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN jsonb_build_object(
                'user_id', v_uid,
                'has_role', FALSE,
                'role', NULL,
                'must_change_password', v_ur.must_change_password,
                'credential_state', 'LOCKED',
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb,
                'account_status', 'NONAKTIF'
            );
        END IF;
        v_sid := v_sid_raw::uuid;
        SELECT * INTO v_sess
        FROM auth.sessions s
        WHERE s.id = v_sid
          AND s.user_id = v_uid
          AND s.status = 'ACTIVE'
          AND s.fenced_at IS NULL
          AND s.expires_at > now()
        LIMIT 1;
        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'user_id', v_uid,
                'has_role', FALSE,
                'role', NULL,
                'must_change_password', v_ur.must_change_password,
                'credential_state', 'LOCKED',
                'is_teacher', FALSE,
                'is_proctor', FALSE,
                'assigned_mapel', '[]'::jsonb,
                'account_status', 'NONAKTIF'
            );
        END IF;
    END IF;

    IF v_ur.role = 'SISWA' THEN
        SELECT s.credential_state, s.nama, s.status
          INTO v_state, v_nama, v_student_status
        FROM public.students s
        WHERE s.auth_user_id = v_uid
        LIMIT 1;

        IF NOT FOUND OR v_student_status <> 'AKTIF' THEN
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

        IF NOT FOUND OR v_proctor_status <> 'AKTIF' OR (NOT v_is_teacher AND NOT v_is_proctor) THEN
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

        v_effective_role := COALESCE(NULLIF(v_sess.app_role, ''), v_ur.role);
        IF v_effective_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
            v_effective_role := 'PENGAWAS';
        ELSIF v_effective_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
            v_effective_role := 'GURU';
        ELSIF v_effective_role NOT IN ('GURU', 'PENGAWAS') THEN
            v_effective_role := v_ur.role;
        END IF;

        RETURN jsonb_build_object(
            'user_id', v_uid,
            'has_role', TRUE,
            'role', v_effective_role,
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_nama,
            'must_change_password', v_ur.must_change_password,
            'credential_state', COALESCE(v_state, 'ACTIVE'),
            'is_teacher', v_is_teacher,
            'is_proctor', v_is_proctor,
            'assigned_mapel', to_jsonb(COALESCE(v_mapel, '{}'::text[])),
            'account_status', v_proctor_status
        );
    END IF;

    RETURN jsonb_build_object(
        'user_id', v_uid,
        'has_role', TRUE,
        'role', v_ur.role,
        'linked_entity_id', v_ur.linked_entity_id,
        'display_name', 'Administrator',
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

CREATE OR REPLACE FUNCTION public.rpc_switch_my_staff_role(p_target_role TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_claims   JSONB := auth.jwt();
    v_sid_raw  TEXT := NULLIF(btrim(COALESCE(v_claims->>'sid', '')), '');
    v_sid      UUID;
    v_target   TEXT := upper(btrim(COALESCE(p_target_role, '')));
    v_ur       public.user_roles%ROWTYPE;
    v_proc     public.proctors%ROWTYPE;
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
    FOR SHARE;

    IF NOT FOUND OR v_ur.must_change_password = TRUE OR v_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akun ini tidak memiliki hak berpindah mode staf.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_proc
    FROM public.proctors p
    WHERE p.auth_user_id = v_uid
      AND p.status = 'AKTIF'
      AND p.credential_state <> 'LOCKED'
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Profil staf tidak aktif.' USING ERRCODE = '42501';
    END IF;

    IF (v_target = 'GURU' AND NOT v_proc.is_teacher)
       OR (v_target = 'PENGAWAS' AND NOT v_proc.is_proctor) THEN
        RAISE EXCEPTION 'Akun Anda tidak diotorisasi untuk mode %.', v_target USING ERRCODE = '42501';
    END IF;

    IF v_sid_raw IS NOT NULL THEN
        IF v_sid_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'Sesi tidak valid untuk perpindahan peran.' USING ERRCODE = '42501';
        END IF;
        v_sid := v_sid_raw::uuid;
        UPDATE auth.sessions
        SET app_role = v_target,
            updated_at = now()
        WHERE id = v_sid
          AND user_id = v_uid
          AND status = 'ACTIVE'
          AND fenced_at IS NULL
          AND expires_at > now();
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Sesi aktif tidak ditemukan.' USING ERRCODE = '42501';
        END IF;
    ELSE
        UPDATE public.user_roles
        SET role = v_target, updated_at = now()
        WHERE user_id = v_uid;
    END IF;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (
        v_proc.nama,
        'STAFF_ROLE_SWITCH',
        'Staf ' || v_proc.id_pengawas || ' beralih mode peran sesi aktif -> ' || v_target,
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

    SELECT
        (public.current_app_role() = 'ADMIN'),
        (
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
              AND public.current_app_role() = 'PENGAWAS'
            LIMIT 1
        ),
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

    v_role := public.current_app_role();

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

-- ============================================================================
-- 5. Schema Flexibility, Active Token Uniqueness & Decoupled Exam Entry
-- ============================================================================
ALTER TABLE public.rooms DROP CONSTRAINT IF EXISTS chk_rooms_group_slot;
ALTER TABLE public.rooms
    ADD CONSTRAINT chk_rooms_group_slot CHECK (group_slot IS NULL OR group_slot ~ '^[A-Z0-9]{1,8}$');

DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.question_packages'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* 'grade'
    LOOP
        EXECUTE format('ALTER TABLE public.question_packages DROP CONSTRAINT IF EXISTS %I', v_rec.conname);
    END LOOP;

    FOR v_rec IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.expected_exam_requirements'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* 'grade'
    LOOP
        EXECUTE format('ALTER TABLE public.expected_exam_requirements DROP CONSTRAINT IF EXISTS %I', v_rec.conname);
    END LOOP;

    FOR v_rec IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'public.expected_package_requirements'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* 'grade'
    LOOP
        EXECUTE format('ALTER TABLE public.expected_package_requirements DROP CONSTRAINT IF EXISTS %I', v_rec.conname);
    END LOOP;
END;
$$;

ALTER TABLE public.question_packages
    ADD CONSTRAINT chk_question_packages_grade_flexible
    CHECK (grade IS NULL OR (btrim(grade) <> '' AND length(grade) <= 24));

ALTER TABLE public.expected_exam_requirements
    ADD CONSTRAINT chk_expected_exam_req_grade_flexible
    CHECK (btrim(grade) <> '' AND length(grade) <= 24);

ALTER TABLE public.expected_package_requirements
    ADD CONSTRAINT chk_expected_pkg_req_grade_flexible
    CHECK (btrim(grade) <> '' AND length(grade) <= 24);

DO $$
DECLARE
    v_has_dup BOOLEAN := FALSE;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM public.exam_sessions es
        WHERE es.archived_at IS NULL
          AND es.status IN ('DRAFT', 'AKTIF')
          AND NULLIF(btrim(es.token), '') IS NOT NULL
        GROUP BY COALESCE(es.period_id, ''), upper(btrim(es.token))
        HAVING COUNT(*) > 1
    ) INTO v_has_dup;

    IF NOT v_has_dup THEN
        CREATE UNIQUE INDEX IF NOT EXISTS uq_exam_sessions_active_token_per_period
            ON public.exam_sessions (COALESCE(period_id, ''), upper(btrim(token)))
            WHERE archived_at IS NULL
              AND status IN ('DRAFT', 'AKTIF')
              AND NULLIF(btrim(token), '') IS NOT NULL;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_get_student_official_schedule()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa  TEXT := public.current_student_id();
    v_period_id TEXT := public.current_exam_period_id();
    v_items     JSONB := '[]'::jsonb;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat membaca jadwal ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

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

CREATE OR REPLACE FUNCTION public.rpc_resolve_student_session_token(
    p_session_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa       TEXT := public.current_student_id();
    v_period_id      TEXT := public.current_exam_period_id();
    v_token          TEXT := upper(btrim(COALESCE(p_session_token, '')));
    v_now            TIMESTAMPTZ := now();
    v_sesi_count     INT := 0;
    v_sesi           public.exam_sessions%ROWTYPE;
    v_ep_count       INT := 0;
    v_ep             public.exam_participants%ROWTYPE;
    v_room           public.rooms%ROWTYPE;
    v_phys           public.physical_rooms%ROWTYPE;
    v_pkg            public.question_packages%ROWTYPE;
    v_ea             public.exam_attempts%ROWTYPE;
    v_vs             public.violation_states%ROWTYPE;
    v_official_start TIMESTAMPTZ;
    v_checkin_opens  TIMESTAMPTZ;
    v_official_end   TIMESTAMPTZ;
    v_overlap_sesi   TEXT;
    v_can_start_now  BOOLEAN := FALSE;
    v_timing_phase   TEXT := 'CHECKIN_WAIT';
    v_sec_to_start   INT := 0;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memverifikasi kode masuk ujian.'
            USING ERRCODE = '42501';
    END IF;

    IF v_token = '' THEN
        RAISE EXCEPTION 'Kode Masuk Ujian (Token Sesi) wajib diisi.'
            USING ERRCODE = '22023';
    END IF;

    IF v_period_id IS NULL THEN
        RAISE EXCEPTION 'Periode ujian resmi aktif belum tersedia.'
            USING ERRCODE = 'P0002';
    END IF;

    SELECT count(*)::int INTO v_sesi_count
    FROM public.exam_sessions es
    WHERE es.period_id = v_period_id
      AND es.archived_at IS NULL
      AND es.status = 'AKTIF'
      AND upper(btrim(es.token)) = v_token;

    IF v_sesi_count = 0 THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai atau sesi belum diaktifkan.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sesi_count > 1 THEN
        RAISE EXCEPTION 'Kode Masuk Ujian bersifat ambigu pada lebih dari satu sesi aktif. Hubungi Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.period_id = v_period_id
      AND es.archived_at IS NULL
      AND es.status = 'AKTIF'
      AND upper(btrim(es.token)) = v_token
    LIMIT 1;

    SELECT count(*)::int INTO v_ep_count
    FROM public.exam_participants ep
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.period_id = v_period_id
      AND ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_ep_count = 0 THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi ujian untuk kode masuk tersebut.'
            USING ERRCODE = '42501';
    END IF;

    IF v_ep_count > 1 THEN
        RAISE EXCEPTION 'Penempatan peserta ganda/ambigu terdeteksi pada sesi ini. Hubungi Pengawas atau Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm
      ON rm.ruang_id = ep.ruang_id
     AND rm.archived_at IS NULL
     AND rm.status = 'AKTIF'
    JOIN public.question_packages qp
      ON qp.paket_id = ep.paket_id
     AND qp.archived_at IS NULL
     AND qp.status = 'AKTIF'
    WHERE ep.period_id = v_period_id
      AND ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    SELECT * INTO v_room FROM public.rooms WHERE ruang_id = v_ep.ruang_id;
    IF v_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_phys
        FROM public.physical_rooms
        WHERE physical_room_id = v_room.physical_room_id
          AND archived_at IS NULL;
    END IF;
    SELECT * INTO v_pkg FROM public.question_packages WHERE paket_id = v_ep.paket_id;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.mode = 'OFFICIAL'
      AND ea.sesi_id = v_sesi.sesi_id
      AND ea.paket_id = v_ep.paket_id
      AND ea.id_siswa = v_id_siswa
    LIMIT 1;

    IF v_ea.id IS NOT NULL THEN
        SELECT * INTO v_vs
        FROM public.violation_states vs
        WHERE vs.attempt_id = v_ea.id;
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    v_checkin_opens  := v_official_start - make_interval(mins => public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240));
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => COALESCE(v_sesi.durasi_menit, 90));
    END IF;

    -- Check C1 / C2 timing window boundaries when no existing attempt is active/finalized
    IF v_ea.id IS NULL OR v_ea.status = 'NOT_STARTED' THEN
        IF v_now < v_checkin_opens THEN
            RAISE EXCEPTION 'Sesi ujian belum dibuka. Persiapan (check-in) dibuka mulai pukul % WIB (%) dan soal dibuka pukul % WIB.',
                to_char(v_checkin_opens AT TIME ZONE 'Asia/Jakarta', 'HH24:MI'),
                to_char(v_sesi.tanggal, 'YYYY-MM-DD'),
                to_char(v_official_start AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;

        IF v_now >= v_official_end THEN
            RAISE EXCEPTION 'Waktu jadwal sesi ujian ini telah berakhir (% WIB) sehingga percobaan baru tidak dapat dimulai.',
                to_char(v_official_end AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;
    END IF;

    -- Detect overlapping active official exam on another session
    SELECT ea2.sesi_id INTO v_overlap_sesi
    FROM public.exam_attempts ea2
    WHERE ea2.mode = 'OFFICIAL'
      AND ea2.id_siswa = v_id_siswa
      AND ea2.sesi_id <> v_sesi.sesi_id
      AND ea2.status = 'IN_PROGRESS'
      AND (ea2.deadline_at IS NULL OR ea2.deadline_at > v_now)
    LIMIT 1;

    IF v_ea.id IS NOT NULL AND (v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE)) THEN
        v_timing_phase := 'FINALIZED';
        v_can_start_now := FALSE;
    ELSIF v_ea.id IS NOT NULL AND v_ea.status = 'IN_PROGRESS' THEN
        v_timing_phase := CASE WHEN v_now >= v_official_end THEN 'RECOVERY_ACTIVE' ELSE 'OPEN' END;
        v_can_start_now := TRUE;
    ELSIF v_overlap_sesi IS NOT NULL THEN
        v_timing_phase := 'OVERLAP_BLOCKED';
        v_can_start_now := FALSE;
    ELSIF v_now < v_official_start THEN
        v_timing_phase := 'CHECKIN_WAIT';
        v_can_start_now := FALSE;
        v_sec_to_start := GREATEST(0, ceil(extract(epoch FROM (v_official_start - v_now)))::int);
    ELSE
        v_timing_phase := 'OPEN';
        v_can_start_now := TRUE;
    END IF;

    RETURN jsonb_build_object(
        'authorized', TRUE,
        'period_id', v_period_id,
        'peserta_id', v_ep.peserta_id,
        'sesi_id', v_sesi.sesi_id,
        'kode_sesi', COALESCE(NULLIF(btrim(v_sesi.kode_sesi), ''), v_sesi.sesi_id),
        'nama_sesi', v_sesi.nama_sesi,
        'tanggal', v_sesi.tanggal,
        'jam_mulai', to_char(v_sesi.jam_mulai, 'HH24:MI'),
        'jam_selesai', to_char(v_sesi.jam_selesai, 'HH24:MI'),
        'durasi_menit', COALESCE(v_sesi.durasi_menit, v_pkg.durasi_menit, 90),
        'show_score_after_submit', COALESCE(v_sesi.show_score_after_submit, v_pkg.show_score_after_submit, FALSE),
        'paket_id', v_ep.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', COALESCE(NULLIF(btrim(v_ep.mapel), ''), v_pkg.mapel),
        'ruang_id', v_ep.ruang_id,
        'ruang_nama', v_room.nama_ruang,
        'physical_room_id', v_room.physical_room_id,
        'ruang_fisik_nama', COALESCE(v_phys.nama_ruang_fisik, v_room.nama_ruang_fisik, v_room.nama_ruang),
        'attempt_id', v_ea.id,
        'attempt_status', COALESCE(v_ea.status, 'NOT_STARTED'),
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
        'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
        'pending_reason', v_vs.pending_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
        'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
        'can_start_now', v_can_start_now,
        'timing_phase', v_timing_phase,
        'seconds_until_start', v_sec_to_start,
        'has_overlapping_active_attempt', (v_overlap_sesi IS NOT NULL),
        'overlapping_sesi_id', v_overlap_sesi,
        'checkin_opens_at', v_checkin_opens,
        'official_start_at', v_official_start,
        'official_end_at', v_official_end,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resolve_student_session_token(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resolve_student_session_token(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_resume_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_continuity_nonce TEXT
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
    v_ep                public.exam_participants%ROWTYPE;
    v_pkg               public.question_packages%ROWTYPE;
    v_ea                public.exam_attempts%ROWTYPE;
    v_vs                public.violation_states%ROWTYPE;
    v_now               TIMESTAMPTZ := now();
    v_official_start    TIMESTAMPTZ;
    v_official_end      TIMESTAMPTZ;
    v_nonce_in          TEXT := btrim(COALESCE(p_continuity_nonce, ''));
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat melanjutkan ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_nonce_in = '' THEN
        RAISE EXCEPTION 'Token sesi ujian wajib diisi untuk memulai atau masuk kembali ke ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = p_sesi_id
      AND es.archived_at IS NULL
      AND (v_period_id IS NULL OR es.period_id IS NULL OR es.period_id = v_period_id)
    FOR SHARE;

    IF NOT FOUND OR v_sesi.status <> 'AKTIF' THEN
        RAISE EXCEPTION 'Sesi ujian belum atau tidak aktif.' USING ERRCODE = '42501';
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => v_sesi.durasi_menit);
    END IF;

    IF v_now < v_official_start THEN
        RAISE EXCEPTION 'Sesi ujian belum dimulai.' USING ERRCODE = '42501';
    END IF;
    IF v_now > v_official_end + interval '15 seconds' THEN
        RAISE EXCEPTION 'Waktu sesi ujian resmi telah berakhir.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ep
    FROM public.exam_participants ep
    WHERE ep.id_siswa = v_id_siswa
      AND ep.sesi_id = p_sesi_id
      AND ep.paket_id = p_paket_id
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id IS NULL OR ep.period_id = v_period_id)
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ujian ini.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = p_paket_id
      AND qp.status = 'AKTIF'
      AND qp.archived_at IS NULL
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.id_siswa = v_id_siswa
      AND ea.sesi_id = p_sesi_id
      AND ea.paket_id = p_paket_id
      AND ea.mode = 'OFFICIAL'
    FOR UPDATE;

    IF NOT FOUND OR v_ea.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'Belum ada sesi ujian aktif untuk dilanjutkan; masukkan token sesi resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RAISE EXCEPTION 'Batas waktu ujian telah berakhir.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states vs
    WHERE vs.attempt_id = v_ea.id
    FOR UPDATE;

    IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reentry_required', (COALESCE(v_vs.is_blocked, FALSE) AND COALESCE(v_vs.pending_reason, '') = 'REENTRY_REQUIRED'),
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
            'continuity_nonce', NULL,
            'first_login_at', v_ea.first_login_at,
            'started_at', v_ea.started_at,
            'deadline_at', v_ea.deadline_at,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', v_ea.reset_count,
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'pending_reason', v_vs.pending_reason,
            'violation_count', COALESCE(v_vs.violation_count, 0),
            'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
            'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
            'server_now', v_now
        );
    END IF;

    IF NULLIF(btrim(COALESCE(v_ea.continuity_nonce, '')), '') IS NULL
       OR btrim(v_ea.continuity_nonce) <> v_nonce_in THEN
        RAISE EXCEPTION 'Kode kontinuitas perangkat tidak cocok; masukkan token sesi resmi atau minta kode buka kunci pengawas.'
            USING ERRCODE = '42501';
    END IF;

    UPDATE public.violation_states
    SET last_heartbeat_at = v_now
    WHERE attempt_id = v_ea.id;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'reentry_required', FALSE,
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
        'continuity_nonce', v_ea.continuity_nonce,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'is_blocked', FALSE,
        'pending_reason', v_vs.pending_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
        'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_resume_official_exam(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_resume_official_exam(TEXT, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 6. Dynamic Operational Config Admin CRUD RPCs & Enhanced Readiness
-- ============================================================================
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

CREATE OR REPLACE FUNCTION public.rpc_admin_create_exam_period(
    p_period_id TEXT,
    p_nama_periode TEXT,
    p_academic_year TEXT,
    p_semester TEXT,
    p_exam_type TEXT,
    p_start_date DATE,
    p_end_date DATE,
    p_notes TEXT DEFAULT NULL,
    p_set_current BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_pid         TEXT := upper(btrim(COALESCE(p_period_id, '')));
    v_nama        TEXT := btrim(COALESCE(p_nama_periode, ''));
    v_ay          TEXT := btrim(COALESCE(p_academic_year, ''));
    v_sem         TEXT := upper(btrim(COALESCE(p_semester, 'GANJIL')));
    v_type        TEXT := btrim(COALESCE(p_exam_type, 'ASAS'));
    v_notes       TEXT := NULLIF(btrim(COALESCE(p_notes, '')), '');
    v_set_curr    BOOLEAN := COALESCE(p_set_current, FALSE);
    v_row         public.exam_periods%ROWTYPE;
    v_meta        JSONB := '{}'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat membuat periode ujian.' USING ERRCODE = '42501';
    END IF;

    IF v_pid = '' OR v_pid !~ '^[A-Z0-9._-]{3,64}$' THEN
        RAISE EXCEPTION 'Kode periode tidak valid (%). Gunakan 3-64 karakter huruf kapital, angka, titik, strip, atau garis bawah.', p_period_id USING ERRCODE = '22023';
    END IF;
    IF v_nama = '' OR v_ay = '' OR v_type = '' THEN
        RAISE EXCEPTION 'Nama periode, tahun ajaran, dan jenis asesmen wajib diisi.' USING ERRCODE = '22023';
    END IF;
    IF v_sem NOT IN ('GANJIL', 'GENAP', 'LAINNYA') THEN
        RAISE EXCEPTION 'Semester tidak valid (%).', p_semester USING ERRCODE = '22023';
    END IF;
    IF p_start_date IS NOT NULL AND p_end_date IS NOT NULL AND p_end_date < p_start_date THEN
        RAISE EXCEPTION 'Tanggal selesai tidak boleh mendahului tanggal mulai.' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (SELECT 1 FROM public.exam_periods ep WHERE ep.period_id = v_pid) THEN
        RAISE EXCEPTION 'Periode "%" sudah terdaftar.', v_pid USING ERRCODE = '23505';
    END IF;

    IF v_set_curr THEN
        UPDATE public.exam_periods
        SET is_current = FALSE, updated_at = now()
        WHERE is_current = TRUE;
    END IF;

    IF v_notes IS NOT NULL THEN
        v_meta := jsonb_build_object('notes', v_notes);
    END IF;

    INSERT INTO public.exam_periods (
        period_id, nama_periode, academic_year, semester, exam_type,
        start_date, end_date, is_current, status, metadata
    ) VALUES (
        v_pid, v_nama, v_ay, v_sem, v_type,
        p_start_date, p_end_date, v_set_curr, CASE WHEN v_set_curr THEN 'AKTIF' ELSE 'DRAFT' END, v_meta
    )
    RETURNING * INTO v_row;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_row.nama_periode, 'ADMIN_CREATE_PERIOD', format('Admin membuat periode ujian %s (current=%s)', v_row.period_id, v_set_curr), v_uid);

    RETURN jsonb_build_object(
        'created', TRUE,
        'period_id', v_row.period_id,
        'nama_periode', v_row.nama_periode,
        'academic_year', v_row.academic_year,
        'semester', v_row.semester,
        'exam_type', v_row.exam_type,
        'start_date', v_row.start_date,
        'end_date', v_row.end_date,
        'is_current', v_row.is_current,
        'status', v_row.status,
        'updated_at', v_row.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_create_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_create_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, TEXT, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_update_exam_period(
    p_period_id TEXT,
    p_nama_periode TEXT,
    p_academic_year TEXT,
    p_semester TEXT,
    p_exam_type TEXT,
    p_start_date DATE,
    p_end_date DATE,
    p_status TEXT,
    p_notes TEXT DEFAULT NULL,
    p_set_current BOOLEAN DEFAULT FALSE,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_pid         TEXT := upper(btrim(COALESCE(p_period_id, '')));
    v_nama        TEXT := btrim(COALESCE(p_nama_periode, ''));
    v_ay          TEXT := btrim(COALESCE(p_academic_year, ''));
    v_sem         TEXT := upper(btrim(COALESCE(p_semester, '')));
    v_type        TEXT := btrim(COALESCE(p_exam_type, ''));
    v_status      TEXT := upper(btrim(COALESCE(p_status, '')));
    v_notes       TEXT := NULLIF(btrim(COALESCE(p_notes, '')), '');
    v_set_curr    BOOLEAN := COALESCE(p_set_current, FALSE);
    v_cur         public.exam_periods%ROWTYPE;
    v_next_curr   BOOLEAN;
    v_meta        JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat memperbarui periode ujian.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_cur
    FROM public.exam_periods ep
    WHERE ep.period_id = v_pid
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Periode ujian "%" tidak ditemukan.', v_pid USING ERRCODE = '22023';
    END IF;

    IF p_expected_updated_at IS NOT NULL AND v_cur.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'Data periode "%" telah diubah oleh admin/sesi lain. Muat ulang terlebih dahulu.', v_pid USING ERRCODE = '40001';
    END IF;

    IF v_sem NOT IN ('GANJIL', 'GENAP', 'LAINNYA') THEN
        RAISE EXCEPTION 'Semester tidak valid (%).', p_semester USING ERRCODE = '22023';
    END IF;
    IF v_status NOT IN ('DRAFT', 'AKTIF', 'ARSIP') THEN
        RAISE EXCEPTION 'Status periode tidak valid (%).', p_status USING ERRCODE = '22023';
    END IF;
    IF p_start_date IS NOT NULL AND p_end_date IS NOT NULL AND p_end_date < p_start_date THEN
        RAISE EXCEPTION 'Tanggal selesai tidak boleh mendahului tanggal mulai.' USING ERRCODE = '22023';
    END IF;

    IF v_set_curr AND v_status = 'ARSIP' THEN
        RAISE EXCEPTION 'Periode aktif berjalan tidak dapat diarsipkan secara bersamaan.' USING ERRCODE = '22023';
    END IF;

    IF v_status = 'ARSIP' AND v_cur.is_current AND NOT v_set_curr THEN
        IF EXISTS (
            SELECT 1 FROM public.exam_attempts ea
            WHERE ea.period_id = v_pid AND ea.status = 'IN_PROGRESS'
        ) THEN
            RAISE EXCEPTION 'Periode "%" masih memiliki ujian berlangsung (IN_PROGRESS) sehingga belum bisa diarsipkan.', v_pid USING ERRCODE = '42501';
        END IF;
        v_next_curr := FALSE;
    ELSE
        v_next_curr := v_set_curr OR v_cur.is_current;
    END IF;

    IF v_status = 'ARSIP' AND v_next_curr THEN
        RAISE EXCEPTION 'Aktifkan periode lain sebagai periode berjalan sebelum mengarsipkan "%".', v_pid USING ERRCODE = '22023';
    END IF;

    IF v_set_curr AND NOT v_cur.is_current THEN
        UPDATE public.exam_periods
        SET is_current = FALSE, updated_at = now()
        WHERE is_current = TRUE AND period_id <> v_pid;
    END IF;

    v_meta := COALESCE(v_cur.metadata, '{}'::jsonb);
    IF v_notes IS NOT NULL THEN
        v_meta := v_meta || jsonb_build_object('notes', v_notes);
    ELSE
        v_meta := v_meta - 'notes';
    END IF;

    UPDATE public.exam_periods
    SET
        nama_periode  = COALESCE(NULLIF(v_nama, ''), v_cur.nama_periode),
        academic_year = COALESCE(NULLIF(v_ay, ''), v_cur.academic_year),
        semester      = v_sem,
        exam_type     = COALESCE(NULLIF(v_type, ''), v_cur.exam_type),
        start_date    = p_start_date,
        end_date      = p_end_date,
        status        = v_status,
        is_current    = v_next_curr,
        metadata      = v_meta,
        updated_at    = now()
    WHERE period_id = v_pid
    RETURNING * INTO v_cur;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_cur.nama_periode, 'ADMIN_UPDATE_PERIOD', format('Admin memperbarui periode %s (status=%s, current=%s)', v_cur.period_id, v_cur.status, v_cur.is_current), v_uid);

    RETURN jsonb_build_object(
        'updated', TRUE,
        'period_id', v_cur.period_id,
        'nama_periode', v_cur.nama_periode,
        'academic_year', v_cur.academic_year,
        'semester', v_cur.semester,
        'exam_type', v_cur.exam_type,
        'start_date', v_cur.start_date,
        'end_date', v_cur.end_date,
        'is_current', v_cur.is_current,
        'status', v_cur.status,
        'updated_at', v_cur.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_update_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_update_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, TEXT, TEXT, BOOLEAN, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_create_physical_room(
    p_physical_room_id TEXT,
    p_kode_ruang_fisik TEXT,
    p_nama_ruang_fisik TEXT,
    p_room_number INT,
    p_kapasitas_fisik INT,
    p_group_count INT DEFAULT 2,
    p_notes TEXT DEFAULT NULL,
    p_period_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_period_id   TEXT := COALESCE(NULLIF(upper(btrim(p_period_id)), ''), public.current_exam_period_id());
    v_phys_id     TEXT := upper(btrim(COALESCE(p_physical_room_id, '')));
    v_kode        TEXT := upper(btrim(COALESCE(p_kode_ruang_fisik, '')));
    v_nama        TEXT := btrim(COALESCE(p_nama_ruang_fisik, ''));
    v_grp_cnt     INT := COALESCE(p_group_count, 2);
    v_cap         INT := GREATEST(1, LEAST(500, COALESCE(p_kapasitas_fisik, 36)));
    v_slots       TEXT[] := ARRAY['A', 'B', 'C', 'D', 'E', 'F'];
    v_i           INT;
    v_slot        TEXT;
    v_gid         TEXT;
    v_group_a_id  TEXT := NULL;
    v_group_b_id  TEXT := NULL;
    v_created_grps JSONB := '[]'::jsonb;
    v_phys        public.physical_rooms%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat menambah ruang fisik.' USING ERRCODE = '42501';
    END IF;

    IF v_period_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.exam_periods ep WHERE ep.period_id = v_period_id) THEN
        RAISE EXCEPTION 'Periode ujian target tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF v_phys_id = '' OR v_kode = '' OR v_nama = '' THEN
        RAISE EXCEPTION 'ID, kode, dan nama ruang fisik wajib diisi.' USING ERRCODE = '22023';
    END IF;
    IF p_room_number IS NULL OR p_room_number < 1 THEN
        RAISE EXCEPTION 'Nomor ruang fisik minimal 1.' USING ERRCODE = '22023';
    END IF;
    IF v_grp_cnt < 1 OR v_grp_cnt > 6 THEN
        RAISE EXCEPTION 'Jumlah kelompok penempatan per ruang fisik harus 1..6.' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.physical_rooms pr WHERE pr.physical_room_id = v_phys_id) THEN
        RAISE EXCEPTION 'Ruang fisik "%" sudah ada.', v_phys_id USING ERRCODE = '23505';
    END IF;

    INSERT INTO public.physical_rooms (
        physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik,
        kapasitas_fisik, kapasitas_status, status, notes
    ) VALUES (
        v_phys_id, v_period_id, p_room_number, v_kode, v_nama,
        v_cap, 'ADMIN_VERIFIED', 'AKTIF', NULLIF(btrim(COALESCE(p_notes, '')), '')
    )
    RETURNING * INTO v_phys;

    FOR v_i IN 1..v_grp_cnt LOOP
        v_slot := v_slots[v_i];
        v_gid := v_kode || '-' || v_slot;
        WHILE EXISTS (SELECT 1 FROM public.rooms r WHERE r.ruang_id = v_gid) LOOP
            v_gid := v_phys_id || '-' || v_slot;
            EXIT;
        END LOOP;

        INSERT INTO public.rooms (
            ruang_id, kode_ruang, nama_ruang, kapasitas, status,
            period_id, physical_room_id, nama_ruang_fisik, group_slot, kode_kelompok, nama_kelompok
        ) VALUES (
            v_gid, v_gid, format('%s - Kelompok %s', v_nama, v_slot),
            GREATEST(1, ceil(v_cap::numeric / v_grp_cnt::numeric)::int), 'AKTIF',
            v_period_id, v_phys_id, v_nama, v_slot, v_gid, 'Kelompok ' || v_slot
        );

        IF v_slot = 'A' THEN v_group_a_id := v_gid; END IF;
        IF v_slot = 'B' THEN v_group_b_id := v_gid; END IF;
        v_created_grps := v_created_grps || jsonb_build_array(jsonb_build_object('ruang_id', v_gid, 'group_slot', v_slot));
    END LOOP;

    UPDATE public.physical_rooms
    SET group_a_ruang_id = v_group_a_id,
        group_b_ruang_id = v_group_b_id,
        updated_at = now()
    WHERE physical_room_id = v_phys_id
    RETURNING * INTO v_phys;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_phys.nama_ruang_fisik, 'ADMIN_CREATE_PHYSICAL_ROOM', format('Ruang fisik %s (%s kursi, %s kelompok) dibuat pada periode %s', v_phys.physical_room_id, v_phys.kapasitas_fisik, v_grp_cnt, v_period_id), v_uid);

    RETURN jsonb_build_object(
        'created', TRUE,
        'physical_room_id', v_phys.physical_room_id,
        'period_id', v_phys.period_id,
        'kode_ruang_fisik', v_phys.kode_ruang_fisik,
        'nama_ruang_fisik', v_phys.nama_ruang_fisik,
        'kapasitas_fisik', v_phys.kapasitas_fisik,
        'group_count', v_grp_cnt,
        'groups', v_created_grps,
        'updated_at', v_phys.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_create_physical_room(TEXT, TEXT, TEXT, INT, INT, INT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_create_physical_room(TEXT, TEXT, TEXT, INT, INT, INT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_set_physical_room_status(
    p_physical_room_id TEXT,
    p_status TEXT,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_phys_id   TEXT := btrim(COALESCE(p_physical_room_id, ''));
    v_status    TEXT := upper(btrim(COALESCE(p_status, '')));
    v_phys      public.physical_rooms%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat mengubah status ruang fisik.' USING ERRCODE = '42501';
    END IF;

    IF v_status NOT IN ('AKTIF', 'NONAKTIF') THEN
        RAISE EXCEPTION 'Status ruang fisik hanya AKTIF atau NONAKTIF.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = v_phys_id
      AND pr.archived_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik "%" tidak ditemukan.', p_physical_room_id USING ERRCODE = '22023';
    END IF;

    IF p_expected_updated_at IS NOT NULL AND v_phys.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'Status ruang fisik "%" telah diubah oleh sesi lain. Muat ulang terlebih dahulu.', v_phys_id USING ERRCODE = '40001';
    END IF;

    IF v_status = 'NONAKTIF' AND EXISTS (
        SELECT 1
        FROM public.exam_attempts ea
        JOIN public.rooms rm ON rm.ruang_id = ea.ruang_id
        WHERE rm.physical_room_id = v_phys_id
          AND ea.status = 'IN_PROGRESS'
    ) THEN
        RAISE EXCEPTION 'Ruang fisik "%" sedang digunakan oleh ujian yang berlangsung (IN_PROGRESS).', v_phys.nama_ruang_fisik USING ERRCODE = '42501';
    END IF;

    UPDATE public.physical_rooms
    SET status = v_status, updated_at = now()
    WHERE physical_room_id = v_phys_id
    RETURNING * INTO v_phys;

    UPDATE public.rooms
    SET status = v_status, updated_at = now()
    WHERE physical_room_id = v_phys_id
      AND archived_at IS NULL;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_phys.nama_ruang_fisik, 'ADMIN_SET_PHYSICAL_ROOM_STATUS', format('Status ruang fisik %s diubah -> %s', v_phys_id, v_status), v_uid);

    RETURN jsonb_build_object(
        'updated', TRUE,
        'physical_room_id', v_phys.physical_room_id,
        'status', v_phys.status,
        'updated_at', v_phys.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_physical_room_status(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_physical_room_status(TEXT, TEXT, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_create_placement_group(
    p_physical_room_id TEXT,
    p_ruang_id TEXT,
    p_nama_ruang TEXT,
    p_group_slot TEXT,
    p_kapasitas INT,
    p_period_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_phys_id   TEXT := btrim(COALESCE(p_physical_room_id, ''));
    v_ruang_id  TEXT := upper(btrim(COALESCE(p_ruang_id, '')));
    v_nama      TEXT := btrim(COALESCE(p_nama_ruang, ''));
    v_slot      TEXT := upper(btrim(COALESCE(p_group_slot, '')));
    v_cap       INT := GREATEST(1, LEAST(500, COALESCE(p_kapasitas, 18)));
    v_phys      public.physical_rooms%ROWTYPE;
    v_period    TEXT;
    v_room      public.rooms%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat menambah kelompok penempatan.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = v_phys_id
      AND pr.archived_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik induk "%" tidak ditemukan.', p_physical_room_id USING ERRCODE = '22023';
    END IF;

    v_period := COALESCE(NULLIF(upper(btrim(p_period_id)), ''), v_phys.period_id);
    IF v_ruang_id = '' OR v_nama = '' OR v_slot = '' OR v_slot !~ '^[A-Z0-9]{1,8}$' THEN
        RAISE EXCEPTION 'Kode kelompok, nama, dan slot (1-8 huruf/angka) wajib valid.' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.rooms rm WHERE rm.ruang_id = v_ruang_id) THEN
        RAISE EXCEPTION 'Kelompok penempatan "%" sudah terdaftar.', v_ruang_id USING ERRCODE = '23505';
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.rooms rm
        WHERE rm.physical_room_id = v_phys_id
          AND rm.group_slot = v_slot
          AND rm.archived_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Slot kelompok "%" sudah digunakan pada ruang fisik %.', v_slot, v_phys.nama_ruang_fisik USING ERRCODE = '23505';
    END IF;

    INSERT INTO public.rooms (
        ruang_id, kode_ruang, nama_ruang, kapasitas, status,
        period_id, physical_room_id, nama_ruang_fisik, group_slot, kode_kelompok, nama_kelompok
    ) VALUES (
        v_ruang_id, v_ruang_id, v_nama, v_cap, v_phys.status,
        v_period, v_phys.physical_room_id, v_phys.nama_ruang_fisik, v_slot, v_ruang_id, 'Kelompok ' || v_slot
    )
    RETURNING * INTO v_room;

    IF v_slot = 'A' AND v_phys.group_a_ruang_id IS NULL THEN
        UPDATE public.physical_rooms SET group_a_ruang_id = v_room.ruang_id, updated_at = now() WHERE physical_room_id = v_phys_id;
    ELSIF v_slot = 'B' AND v_phys.group_b_ruang_id IS NULL THEN
        UPDATE public.physical_rooms SET group_b_ruang_id = v_room.ruang_id, updated_at = now() WHERE physical_room_id = v_phys_id;
    END IF;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_room.nama_ruang, 'ADMIN_CREATE_PLACEMENT_GROUP', format('Kelompok %s (slot %s) ditambahkan ke %s', v_room.ruang_id, v_slot, v_phys.nama_ruang_fisik), v_uid);

    RETURN jsonb_build_object(
        'created', TRUE,
        'ruang_id', v_room.ruang_id,
        'physical_room_id', v_room.physical_room_id,
        'group_slot', v_room.group_slot,
        'nama_ruang', v_room.nama_ruang,
        'kapasitas', v_room.kapasitas,
        'period_id', v_room.period_id
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_create_placement_group(TEXT, TEXT, TEXT, TEXT, INT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_create_placement_group(TEXT, TEXT, TEXT, TEXT, INT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_rotate_session_token(
    p_sesi_id TEXT,
    p_new_token TEXT,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_sesi_id  TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_token    TEXT := upper(btrim(COALESCE(p_new_token, '')));
    v_sesi     public.exam_sessions%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat memutar token sesi.' USING ERRCODE = '42501';
    END IF;

    IF v_token = '' OR length(v_token) < 4 OR length(v_token) > 32 OR v_token !~ '^[A-Z0-9_-]+$' THEN
        RAISE EXCEPTION 'Token sesi baru wajib 4-32 karakter huruf kapital, angka, strip, atau garis bawah.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = v_sesi_id
      AND es.archived_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian "%" tidak ditemukan.', p_sesi_id USING ERRCODE = '22023';
    END IF;

    IF p_expected_updated_at IS NOT NULL AND v_sesi.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'Data sesi "%" telah diubah oleh sesi lain. Muat ulang terlebih dahulu.', v_sesi_id USING ERRCODE = '40001';
    END IF;

    IF v_sesi.status = 'SELESAI' THEN
        RAISE EXCEPTION 'Token sesi yang sudah SELESAI tidak boleh diubah.' USING ERRCODE = '42501';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.exam_sessions other_es
        WHERE other_es.sesi_id <> v_sesi.sesi_id
          AND other_es.archived_at IS NULL
          AND other_es.status IN ('DRAFT', 'AKTIF')
          AND COALESCE(other_es.period_id, '') = COALESCE(v_sesi.period_id, '')
          AND upper(btrim(other_es.token)) = v_token
    ) THEN
        RAISE EXCEPTION 'Token "%" sudah digunakan oleh sesi lain pada periode yang sama.', v_token USING ERRCODE = '23505';
    END IF;

    UPDATE public.exam_sessions
    SET token = v_token, updated_at = now()
    WHERE sesi_id = v_sesi_id
    RETURNING * INTO v_sesi;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_sesi.nama_sesi, 'ADMIN_ROTATE_SESSION_TOKEN', format('Token sesi %s diputar oleh Administrator.', v_sesi.sesi_id), v_uid);

    RETURN jsonb_build_object(
        'rotated', TRUE,
        'sesi_id', v_sesi.sesi_id,
        'token', v_sesi.token,
        'status', v_sesi.status,
        'updated_at', v_sesi.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_rotate_session_token(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_rotate_session_token(TEXT, TEXT, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_set_session_status(
    p_sesi_id TEXT,
    p_status TEXT,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_sesi_id  TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_status   TEXT := upper(btrim(COALESCE(p_status, '')));
    v_sesi     public.exam_sessions%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat mengubah status sesi.' USING ERRCODE = '42501';
    END IF;

    IF v_status NOT IN ('DRAFT', 'AKTIF', 'NONAKTIF', 'SELESAI') THEN
        RAISE EXCEPTION 'Status sesi tidak valid (%).', p_status USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = v_sesi_id
      AND es.archived_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian "%" tidak ditemukan.', p_sesi_id USING ERRCODE = '22023';
    END IF;

    IF p_expected_updated_at IS NOT NULL AND v_sesi.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'Data sesi "%" telah diubah oleh sesi lain. Muat ulang terlebih dahulu.', v_sesi_id USING ERRCODE = '40001';
    END IF;

    UPDATE public.exam_sessions
    SET status = v_status, updated_at = now()
    WHERE sesi_id = v_sesi_id
    RETURNING * INTO v_sesi;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (v_sesi.nama_sesi, 'ADMIN_SET_SESSION_STATUS', format('Status sesi %s diubah -> %s', v_sesi.sesi_id, v_status), v_uid);

    RETURN jsonb_build_object(
        'updated', TRUE,
        'sesi_id', v_sesi.sesi_id,
        'status', v_sesi.status,
        'updated_at', v_sesi.updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_set_session_status(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_session_status(TEXT, TEXT, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_assign_physical_room_proctor(
    p_sesi_id TEXT,
    p_physical_room_id TEXT,
    p_id_pengawas TEXT,
    p_action TEXT DEFAULT 'ASSIGN',
    p_ruang_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid          UUID := (SELECT auth.uid());
    v_sesi_id      TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_phys_id      TEXT := btrim(COALESCE(p_physical_room_id, ''));
    v_proc_id      TEXT := btrim(COALESCE(p_id_pengawas, ''));
    v_action       TEXT := upper(btrim(COALESCE(p_action, 'ASSIGN')));
    v_req_ruang    TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_sesi         public.exam_sessions%ROWTYPE;
    v_phys         public.physical_rooms%ROWTYPE;
    v_proc         public.proctors%ROWTYPE;
    v_target_ruang TEXT;
    v_period_id    TEXT;
    v_active_after INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator yang dapat mengatur penugasan pengawas ruang fisik.' USING ERRCODE = '42501';
    END IF;

    IF v_action NOT IN ('ASSIGN', 'UNASSIGN', 'NONAKTIF') THEN
        RAISE EXCEPTION 'Aksi penugasan tidak valid (%).', p_action USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions es
    WHERE es.sesi_id = v_sesi_id AND es.archived_at IS NULL
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi "%" tidak ditemukan.', p_sesi_id USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_phys
    FROM public.physical_rooms pr
    WHERE pr.physical_room_id = v_phys_id AND pr.archived_at IS NULL
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Ruang fisik "%" tidak ditemukan.', p_physical_room_id USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_proc
    FROM public.proctors p
    WHERE p.id_pengawas = v_proc_id
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Akun pengawas "%" tidak ditemukan.', p_id_pengawas USING ERRCODE = '22023';
    END IF;

    v_period_id := COALESCE(v_sesi.period_id, v_phys.period_id);

    IF v_action = 'ASSIGN' THEN
        IF v_proc.status <> 'AKTIF' OR v_proc.is_proctor <> TRUE THEN
            RAISE EXCEPTION 'Staf "%" tidak aktif sebagai Pengawas.', v_proc.nama USING ERRCODE = '42501';
        END IF;

        IF v_req_ruang IS NOT NULL THEN
            SELECT rm.ruang_id INTO v_target_ruang
            FROM public.rooms rm
            WHERE rm.ruang_id = v_req_ruang
              AND rm.physical_room_id = v_phys_id
              AND rm.archived_at IS NULL
            LIMIT 1;
            IF v_target_ruang IS NULL THEN
                RAISE EXCEPTION 'Kelompok "%" bukan bagian dari ruang fisik "%".', v_req_ruang, v_phys.nama_ruang_fisik USING ERRCODE = '22023';
            END IF;
        ELSE
            SELECT COALESCE(
                NULLIF(v_phys.group_a_ruang_id, ''),
                (SELECT rm.ruang_id FROM public.rooms rm WHERE rm.physical_room_id = v_phys_id AND rm.archived_at IS NULL ORDER BY rm.group_slot ASC NULLS LAST, rm.ruang_id ASC LIMIT 1)
            ) INTO v_target_ruang;
        END IF;

        IF v_target_ruang IS NULL THEN
            RAISE EXCEPTION 'Ruang fisik "%" belum memiliki kelompok penempatan aktif.', v_phys.nama_ruang_fisik USING ERRCODE = '22023';
        END IF;

        -- Activate or insert idempotently without removing sibling historical rows
        UPDATE public.proctor_session_assignments psa
        SET status = 'AKTIF',
            period_id = COALESCE(psa.period_id, v_period_id),
            archived_at = NULL,
            archived_previous_status = NULL,
            updated_at = now()
        WHERE psa.sesi_id = v_sesi_id
          AND psa.id_pengawas = v_proc_id
          AND psa.ruang_id IN (SELECT rm.ruang_id FROM public.rooms rm WHERE rm.physical_room_id = v_phys_id AND rm.archived_at IS NULL);

        IF NOT FOUND THEN
            INSERT INTO public.proctor_session_assignments (
                id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id
            ) VALUES (
                'PRG-' || v_sesi_id || '-' || v_phys_id || '-' || v_proc_id,
                v_sesi_id,
                v_proc_id,
                v_target_ruang,
                'AKTIF',
                v_period_id
            )
            ON CONFLICT (id_penugasan) DO UPDATE
            SET status = 'AKTIF',
                ruang_id = EXCLUDED.ruang_id,
                period_id = EXCLUDED.period_id,
                archived_at = NULL,
                archived_previous_status = NULL,
                updated_at = now();
        END IF;
    ELSE
        -- Non-destructive status deactivation
        UPDATE public.proctor_session_assignments psa
        SET status = 'NONAKTIF', updated_at = now()
        WHERE psa.sesi_id = v_sesi_id
          AND psa.id_pengawas = v_proc_id
          AND psa.status = 'AKTIF'
          AND psa.archived_at IS NULL
          AND psa.ruang_id IN (
              SELECT rm.ruang_id FROM public.rooms rm
              WHERE rm.physical_room_id = v_phys_id AND rm.archived_at IS NULL
          );

        IF EXISTS (
            SELECT 1
            FROM public.exam_attempts ea
            JOIN public.rooms rm ON rm.ruang_id = ea.ruang_id
            WHERE ea.sesi_id = v_sesi_id
              AND rm.physical_room_id = v_phys_id
              AND ea.status = 'IN_PROGRESS'
        ) AND NOT EXISTS (
            SELECT 1
            FROM public.proctor_session_assignments psa2
            JOIN public.rooms rm2 ON rm2.ruang_id = psa2.ruang_id
            WHERE psa2.sesi_id = v_sesi_id
              AND rm2.physical_room_id = v_phys_id
              AND psa2.status = 'AKTIF'
              AND psa2.archived_at IS NULL
        ) THEN
            RAISE EXCEPTION 'Minimal 1 pengawas aktif harus tetap bertugas di % saat ujian berlangsung.', v_phys.nama_ruang_fisik USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT COUNT(DISTINCT psa.id_pengawas)::int
    INTO v_active_after
    FROM public.proctor_session_assignments psa
    JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
    WHERE psa.sesi_id = v_sesi_id
      AND rm.physical_room_id = v_phys_id
      AND psa.status = 'AKTIF'
      AND psa.archived_at IS NULL;

    INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
    VALUES (
        v_proc.nama,
        'ADMIN_ASSIGN_PHYSICAL_PROCTOR',
        format('%s pengawas %s pada %s sesi %s (pengawas aktif ruang=%s)', v_action, v_proc_id, v_phys.nama_ruang_fisik, v_sesi.sesi_id, v_active_after),
        v_uid
    );

    RETURN jsonb_build_object(
        'ok', TRUE,
        'action', v_action,
        'sesi_id', v_sesi_id,
        'physical_room_id', v_phys_id,
        'id_pengawas', v_proc_id,
        'effective_proctor_count', v_active_after
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_assign_physical_room_proctor(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_assign_physical_room_proctor(TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public._rpc_admin_dynamic_live_readiness(
    p_period_id TEXT,
    p_period_row public.exam_periods,
    p_min_proctors INT,
    p_total_students_active INT,
    p_ready_students_auth INT,
    p_req_proctors_count INT,
    p_ready_proctors_count INT,
    p_physical_rooms_count INT,
    p_placement_groups_count INT,
    p_rombel_count INT,
    p_total_physical_cap INT,
    p_total_cum_placements INT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_issues             JSONB := '[]'::jsonb;
    v_by_session         JSONB := '[]'::jsonb;
    v_by_date            JSONB := '[]'::jsonb;
    v_by_grade           JSONB := '[]'::jsonb;
    v_by_physical_room   JSONB := '[]'::jsonb;
    v_by_placement_group JSONB := '[]'::jsonb;
    v_by_room            JSONB := '[]'::jsonb;
    v_phys_slots         JSONB := '[]'::jsonb;
    v_first_day_date     DATE;
    v_actual_sessions    INT := 0;
    v_actual_packages    INT := 0;
    v_actual_parts       INT := 0;
    v_exp_slots          INT := 0;
    v_act_slots          INT := 0;
    v_cap_viol           INT := 0;
    v_blocker_cnt        INT := 0;
    v_peak_concurrent    INT := 0;
    v_status             TEXT := 'INCOMPLETE';
    v_pct                INT := 0;
BEGIN
    SELECT MIN(es.tanggal)
    INTO v_first_day_date
    FROM public.exam_sessions es
    WHERE es.period_id = p_period_id
      AND es.archived_at IS NULL
      AND es.status <> 'NONAKTIF';

    SELECT COUNT(*)::int INTO v_actual_sessions
    FROM public.exam_sessions es
    WHERE es.period_id = p_period_id AND es.archived_at IS NULL AND es.status <> 'NONAKTIF';

    SELECT COUNT(*)::int INTO v_actual_packages
    FROM public.question_packages qp
    WHERE qp.period_id = p_period_id AND qp.archived_at IS NULL AND qp.status = 'AKTIF';

    SELECT COUNT(*)::int INTO v_actual_parts
    FROM public.exam_participants ep
    WHERE ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF';

    v_issues := v_issues || jsonb_build_array(
        jsonb_build_object(
            'issue_id', 'NO-EXPECTED-REQUIREMENTS',
            'issue_type', 'UNKNOWN_REQUIREMENTS',
            'severity', 'WARNING',
            'scope', 'PERIOD',
            'exam_date', COALESCE(v_first_day_date::text, p_period_row.start_date::text),
            'is_first_day', FALSE,
            'expected_count', 0,
            'actual_count', v_actual_parts,
            'missing_count', 0,
            'message_id', format('Periode %s menggunakan evaluasi dinamis langsung dari sesi/ruang/peserta aktif karena matriks target statis belum diimpor.', p_period_id),
            'route', '/admin/persiapan',
            'filters', '{}'::jsonb
        )
    );

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'sesi_id', es.sesi_id,
        'kode_sesi', COALESCE(NULLIF(btrim(es.kode_sesi), ''), es.sesi_id),
        'nama_sesi', es.nama_sesi,
        'exam_date', es.tanggal::text,
        'is_first_day', (v_first_day_date IS NOT NULL AND es.tanggal = v_first_day_date),
        'jam_mulai', to_char(es.jam_mulai, 'HH24:MI'),
        'jam_selesai', to_char(es.jam_selesai, 'HH24:MI'),
        'status', es.status,
        'has_valid_token', (NULLIF(btrim(COALESCE(es.token, '')), '') IS NOT NULL),
        'expected_participants', COALESCE(pc.cnt, 0),
        'actual_participants', COALESCE(pc.cnt, 0),
        'blocker_count', CASE WHEN NULLIF(btrim(COALESCE(es.token, '')), '') IS NULL THEN 1 ELSE 0 END,
        'is_fully_ready', (es.status = 'AKTIF' AND NULLIF(btrim(COALESCE(es.token, '')), '') IS NOT NULL)
    ) ORDER BY es.tanggal, es.jam_mulai, es.sesi_id), '[]'::jsonb)
    INTO v_by_session
    FROM public.exam_sessions es
    LEFT JOIN (
        SELECT ep.sesi_id, COUNT(*)::int AS cnt
        FROM public.exam_participants ep
        WHERE ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
        GROUP BY ep.sesi_id
    ) pc ON pc.sesi_id = es.sesi_id
    WHERE es.period_id = p_period_id AND es.archived_at IS NULL AND es.status <> 'NONAKTIF';

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'exam_date', sub.exam_date::text,
        'is_first_day', (v_first_day_date IS NOT NULL AND sub.exam_date = v_first_day_date),
        'sessions_count', sub.sessions_count,
        'expected_participants', sub.part_cnt,
        'actual_participants', sub.part_cnt,
        'blocker_count', 0,
        'is_fully_ready', TRUE
    ) ORDER BY sub.exam_date), '[]'::jsonb)
    INTO v_by_date
    FROM (
        SELECT
            es.tanggal AS exam_date,
            COUNT(DISTINCT es.sesi_id)::int AS sessions_count,
            COUNT(ep.id)::int AS part_cnt
        FROM public.exam_sessions es
        LEFT JOIN public.exam_participants ep
          ON ep.sesi_id = es.sesi_id AND ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
        WHERE es.period_id = p_period_id AND es.archived_at IS NULL AND es.status <> 'NONAKTIF'
        GROUP BY es.tanggal
    ) sub;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'physical_room_id', pr.physical_room_id,
        'room_number', pr.room_number,
        'kode_ruang_fisik', pr.kode_ruang_fisik,
        'nama_ruang_fisik', pr.nama_ruang_fisik,
        'kapasitas_fisik', pr.kapasitas_fisik,
        'kapasitas_status', pr.kapasitas_status,
        'status', pr.status,
        'group_a_ruang_id', pr.group_a_ruang_id,
        'group_a_kode', ra.kode_ruang,
        'group_a_nama', ra.nama_ruang,
        'group_a_students', 0,
        'group_a_rombels', '[]'::jsonb,
        'group_b_ruang_id', pr.group_b_ruang_id,
        'group_b_kode', rb.kode_ruang,
        'group_b_nama', rb.nama_ruang,
        'group_b_students', 0,
        'group_b_rombels', '[]'::jsonb,
        'grades', '[]'::jsonb,
        'unique_students', COALESCE(st_cnt.unique_students, 0),
        'peak_concurrent_seats', COALESCE(peak_sub.peak_seats, 0),
        'peak_allocated_seats', COALESCE(peak_sub.peak_seats, 0),
        'min_remaining_physical_seats', GREATEST(0, pr.kapasitas_fisik - COALESCE(peak_sub.peak_seats, 0)),
        'cumulative_placements', COALESCE(st_cnt.cum_cnt, 0),
        'active_sessions_used', COALESCE(peak_sub.sess_used, 0),
        'unused_sessions_count', GREATEST(0, v_actual_sessions - COALESCE(peak_sub.sess_used, 0)),
        'has_manual_allocation', FALSE,
        'overcapacity_slots', COALESCE(peak_sub.overcap_cnt, 0),
        'blocker_count', COALESCE(peak_sub.overcap_cnt, 0)
    ) ORDER BY pr.room_number, pr.kode_ruang_fisik), '[]'::jsonb)
    INTO v_by_physical_room
    FROM public.physical_rooms pr
    LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
    LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
    LEFT JOIN (
        SELECT rm.physical_room_id, COUNT(DISTINCT ep.id_siswa)::int AS unique_students, COUNT(ep.id)::int AS cum_cnt
        FROM public.exam_participants ep
        JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        WHERE ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
        GROUP BY rm.physical_room_id
    ) st_cnt ON st_cnt.physical_room_id = pr.physical_room_id
    LEFT JOIN (
        SELECT
            sub.physical_room_id,
            COALESCE(MAX(sub.seats), 0)::int AS peak_seats,
            COUNT(*) FILTER (WHERE sub.seats > 0)::int AS sess_used,
            COUNT(*) FILTER (WHERE sub.seats > sub.kapasitas_fisik)::int AS overcap_cnt
        FROM (
            SELECT rm.physical_room_id, pr2.kapasitas_fisik, ep.sesi_id, COUNT(DISTINCT ep.id_siswa)::int AS seats
            FROM public.exam_participants ep
            JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
            JOIN public.physical_rooms pr2 ON pr2.physical_room_id = rm.physical_room_id
            WHERE ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
            GROUP BY rm.physical_room_id, pr2.kapasitas_fisik, ep.sesi_id
        ) sub
        GROUP BY sub.physical_room_id
    ) peak_sub ON peak_sub.physical_room_id = pr.physical_room_id
    WHERE pr.period_id = p_period_id AND pr.archived_at IS NULL;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'ruang_id', rm.ruang_id,
        'kode_ruang', COALESCE(rm.kode_ruang, rm.ruang_id),
        'nama_ruang', rm.nama_ruang,
        'group_slot', rm.group_slot,
        'physical_room_id', rm.physical_room_id,
        'nama_ruang_fisik', pr.nama_ruang_fisik,
        'physical_capacity', COALESCE(pr.kapasitas_fisik, rm.kapasitas),
        'kapasitas', rm.kapasitas,
        'primary_rombel', NULL,
        'primary_grade', NULL,
        'unique_students', 0,
        'peak_required_seats', 0,
        'peak_allocated_seats', 0,
        'peak_concurrent_seats', 0,
        'min_remaining_physical_seats', COALESCE(pr.kapasitas_fisik, rm.kapasitas),
        'cumulative_placements', 0,
        'active_sessions_used', 0,
        'has_manual_allocation', FALSE,
        'overcapacity_slots', 0,
        'blocker_count', 0,
        'status', rm.status
    ) ORDER BY pr.room_number NULLS LAST, rm.group_slot NULLS LAST, rm.ruang_id), '[]'::jsonb)
    INTO v_by_placement_group
    FROM public.rooms rm
    LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id
    WHERE rm.period_id = p_period_id AND rm.archived_at IS NULL;

    v_by_room := v_by_placement_group;

    WITH slot_base AS (
        SELECT
            es.sesi_id,
            COALESCE(NULLIF(btrim(es.kode_sesi), ''), es.sesi_id) AS kode_sesi,
            es.nama_sesi,
            es.tanggal AS exam_date,
            to_char(es.jam_mulai, 'HH24:MI') AS jam_mulai,
            to_char(es.jam_selesai, 'HH24:MI') AS jam_selesai,
            pr.physical_room_id,
            pr.kode_ruang_fisik,
            pr.nama_ruang_fisik,
            pr.kapasitas_status,
            pr.kapasitas_fisik,
            pr.group_a_ruang_id,
            ra.nama_ruang AS group_a_nama,
            pr.group_b_ruang_id,
            rb.nama_ruang AS group_b_nama,
            COALESCE(COUNT(DISTINCT ep.id_siswa), 0)::int AS required_seats,
            COALESCE(COUNT(DISTINCT ep.id_siswa) FILTER (WHERE ep.ruang_id = pr.group_a_ruang_id), 0)::int AS group_a_required,
            COALESCE(COUNT(DISTINCT ep.id_siswa) FILTER (WHERE ep.ruang_id = pr.group_b_ruang_id), 0)::int AS group_b_required,
            COALESCE(COUNT(DISTINCT psa.id_pengawas), 0)::int AS eff_proc_count,
            COALESCE(jsonb_agg(DISTINCT jsonb_build_object(
                'id_pengawas', psa.id_pengawas,
                'nama', COALESCE(proc.nama, psa.id_pengawas),
                'ruang_id', psa.ruang_id,
                'nama_kelompok', COALESCE(rm_p.nama_kelompok, rm_p.nama_ruang, psa.ruang_id)
            )) FILTER (WHERE psa.id_pengawas IS NOT NULL), '[]'::jsonb) AS assigned_proctors
        FROM public.exam_sessions es
        CROSS JOIN public.physical_rooms pr
        LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
        LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
        LEFT JOIN public.rooms rm_all ON rm_all.physical_room_id = pr.physical_room_id AND rm_all.archived_at IS NULL
        LEFT JOIN public.exam_participants ep
          ON ep.sesi_id = es.sesi_id AND ep.ruang_id = rm_all.ruang_id AND ep.period_id = p_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
        LEFT JOIN public.proctor_session_assignments psa
          ON psa.sesi_id = es.sesi_id AND psa.ruang_id = rm_all.ruang_id AND psa.period_id = p_period_id AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
        LEFT JOIN public.proctors proc ON proc.id_pengawas = psa.id_pengawas
        LEFT JOIN public.rooms rm_p ON rm_p.ruang_id = psa.ruang_id
        WHERE es.period_id = p_period_id AND es.archived_at IS NULL AND es.status <> 'NONAKTIF'
          AND pr.period_id = p_period_id AND pr.archived_at IS NULL AND pr.status = 'AKTIF'
        GROUP BY es.sesi_id, es.kode_sesi, es.nama_sesi, es.tanggal, es.jam_mulai, es.jam_selesai,
                 pr.physical_room_id, pr.room_number, pr.kode_ruang_fisik, pr.nama_ruang_fisik,
                 pr.kapasitas_status, pr.kapasitas_fisik, pr.group_a_ruang_id, ra.nama_ruang,
                 pr.group_b_ruang_id, rb.nama_ruang
        ORDER BY es.tanggal, es.jam_mulai, pr.room_number
    )
    SELECT
        COALESCE(jsonb_agg(jsonb_build_object(
            'sesi_id', sb.sesi_id,
            'kode_sesi', sb.kode_sesi,
            'nama_sesi', sb.nama_sesi,
            'exam_date', sb.exam_date::text,
            'jam_mulai', sb.jam_mulai,
            'jam_selesai', sb.jam_selesai,
            'physical_room_id', sb.physical_room_id,
            'kode_ruang_fisik', sb.kode_ruang_fisik,
            'nama_ruang_fisik', sb.nama_ruang_fisik,
            'kapasitas_status', sb.kapasitas_status,
            'physical_capacity', sb.kapasitas_fisik,
            'group_a_ruang_id', sb.group_a_ruang_id,
            'group_a_nama', sb.group_a_nama,
            'group_a_required', sb.group_a_required,
            'group_b_ruang_id', sb.group_b_ruang_id,
            'group_b_nama', sb.group_b_nama,
            'group_b_required', sb.group_b_required,
            'required_seats', sb.required_seats,
            'allocated_seats', sb.required_seats,
            'allocation_mode', 'AUTO',
            'remaining_physical_seats', GREATEST(0, sb.kapasitas_fisik - sb.required_seats),
            'over_physical_seats', GREATEST(0, sb.required_seats - sb.kapasitas_fisik),
            'allocation_deficit_seats', 0,
            'concurrent_window_seats', sb.required_seats,
            'is_overcapacity', (sb.required_seats > sb.kapasitas_fisik),
            'is_intentionally_unused', (sb.required_seats = 0),
            'effective_proctor_count', sb.eff_proc_count,
            'assigned_proctors', sb.assigned_proctors
        )), '[]'::jsonb),
        COALESCE(COUNT(*) FILTER (WHERE sb.required_seats > 0), 0)::int,
        COALESCE(COUNT(*) FILTER (WHERE sb.required_seats > 0 AND sb.eff_proc_count >= p_min_proctors), 0)::int,
        COALESCE(COUNT(*) FILTER (WHERE sb.required_seats > sb.kapasitas_fisik), 0)::int,
        COALESCE(MAX(sb.required_seats), 0)::int
    INTO v_phys_slots, v_exp_slots, v_act_slots, v_cap_viol, v_peak_concurrent
    FROM slot_base sb;

    v_blocker_cnt := v_cap_viol + CASE WHEN v_actual_sessions = 0 OR p_physical_rooms_count = 0 THEN 1 ELSE 0 END;
    IF v_exp_slots > v_act_slots THEN
        v_blocker_cnt := v_blocker_cnt + (v_exp_slots - v_act_slots);
    END IF;

    IF v_blocker_cnt = 0 AND v_actual_sessions > 0 AND p_physical_rooms_count > 0 AND v_actual_parts > 0 THEN
        v_status := 'READY';
        v_pct := 100;
    ELSIF v_actual_sessions > 0 OR p_physical_rooms_count > 0 THEN
        v_status := 'INCOMPLETE';
        v_pct := GREATEST(10, LEAST(99, ROUND(
            ((CASE WHEN v_actual_sessions > 0 THEN 25 ELSE 0 END)
             + (CASE WHEN p_physical_rooms_count > 0 THEN 25 ELSE 0 END)
             + (CASE WHEN v_actual_parts > 0 THEN 25 ELSE 0 END)
             + (CASE WHEN v_exp_slots > 0 THEN ROUND(25.0 * v_act_slots / v_exp_slots) ELSE 0 END))
        )::int));
    ELSE
        v_status := 'NOT_VERIFIED';
        v_pct := 0;
    END IF;

    RETURN jsonb_build_object(
        'available', TRUE,
        'period', jsonb_build_object(
            'period_id', p_period_id,
            'nama_periode', COALESCE(p_period_row.nama_periode, p_period_id),
            'academic_year', COALESCE(p_period_row.academic_year, ''),
            'semester', COALESCE(p_period_row.semester, 'GANJIL'),
            'exam_type', COALESCE(p_period_row.exam_type, 'ASAS')
        ),
        'methodology', format('Evaluasi dinamis memisahkan %s ruang fisik, %s kelompok penempatan, %s rombel, penugasan pengawas ruang fisik (min %s/ruang), dan okupansi langsung per sesi.', p_physical_rooms_count, p_placement_groups_count, p_rombel_count, p_min_proctors),
        'overall', jsonb_build_object(
            'status', v_status,
            'completion_pct', v_pct,
            'is_fully_ready', (v_status = 'READY'),
            'blocker_count', v_blocker_cnt,
            'expected_participants', v_actual_parts,
            'actual_participants', v_actual_parts,
            'expected_packages', v_actual_packages,
            'actual_packages', v_actual_packages,
            'expected_sessions', v_actual_sessions,
            'actual_sessions', v_actual_sessions,
            'expected_proctor_slots', v_exp_slots,
            'actual_proctor_slots', v_act_slots,
            'expected_physical_room_slots', v_exp_slots,
            'actual_physical_room_slots', v_act_slots,
            'unused_physical_room_slots', GREATEST(0, jsonb_array_length(v_phys_slots) - v_exp_slots),
            'total_proctor_assignment_records', v_act_slots,
            'expected_accounts', p_total_students_active,
            'actual_accounts', p_ready_students_auth,
            'expected_proctors', p_req_proctors_count,
            'ready_proctors', p_ready_proctors_count,
            'physical_rooms_count', p_physical_rooms_count,
            'placement_groups_count', p_placement_groups_count,
            'rombel_count', p_rombel_count,
            'unique_students_placed', v_actual_parts,
            'capacity_violations', v_cap_viol,
            'schedule_conflicts', 0,
            'pending_activation_accounts', GREATEST(0, p_total_students_active - p_ready_students_auth),
            'total_physical_capacity', p_total_physical_cap,
            'total_cumulative_placements', p_total_cum_placements,
            'peak_concurrent_required_seats', v_peak_concurrent
        ),
        'first_day', jsonb_build_object(
            'exam_date', v_first_day_date::text,
            'status', v_status,
            'completion_pct', v_pct,
            'is_fully_ready', (v_status = 'READY'),
            'blocker_count', v_blocker_cnt,
            'expected_participants', v_actual_parts,
            'actual_participants', v_actual_parts,
            'expected_sessions', v_actual_sessions,
            'actual_sessions', v_actual_sessions,
            'expected_packages', v_actual_packages,
            'actual_packages', v_actual_packages,
            'expected_proctor_slots', v_exp_slots,
            'actual_proctor_slots', v_act_slots,
            'sessions', v_by_session
        ),
        'by_grade', v_by_grade,
        'by_rombel', '[]'::jsonb,
        'by_date', v_by_date,
        'by_session', v_by_session,
        'by_subject', '[]'::jsonb,
        'by_room', v_by_room,
        'by_physical_room', v_by_physical_room,
        'by_placement_group', v_by_placement_group,
        'room_session_slots', '[]'::jsonb,
        'physical_room_session_slots', v_phys_slots,
        'issues', v_issues
    );
END;
$$;

REVOKE ALL ON FUNCTION public._rpc_admin_dynamic_live_readiness(TEXT, public.exam_periods, INT, INT, INT, INT, INT, INT, INT, INT, INT, INT) FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION public.rpc_admin_exam_readiness(
    p_period_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id              TEXT := COALESCE(NULLIF(btrim(p_period_id), ''), public.current_exam_period_id());
    v_period_row             public.exam_periods%ROWTYPE;
    v_has_req                BOOLEAN := FALSE;
    v_use_physical_rooms     BOOLEAN := FALSE;
    v_total_students_active  INT := 0;
    v_ready_students_auth    INT := 0;
    v_pending_students_auth  INT := 0;
    v_locked_students_auth   INT := 0;
    v_unlinked_students      INT := 0;
    v_req_proctors_count     INT := 0;
    v_ready_proctors_count   INT := 0;
    v_issues                 JSONB := '[]'::jsonb;
    v_first_day_date         DATE;
    v_expected_participants  INT := 0;
    v_actual_participants    INT := 0;
    v_expected_packages      INT := 0;
    v_actual_packages        INT := 0;
    v_expected_sessions      INT := 0;
    v_actual_sessions        INT := 0;
    v_expected_proctor_slots INT := 0;
    v_actual_proctor_slots   INT := 0;
    v_unused_phys_slots      INT := 0;
    v_total_proctor_records  INT := 0;
    v_day1_exp_parts         INT := 0;
    v_day1_act_parts         INT := 0;
    v_day1_exp_sessions      INT := 0;
    v_day1_act_sessions      INT := 0;
    v_day1_exp_pkgs          INT := 0;
    v_day1_act_pkgs          INT := 0;
    v_day1_exp_proctors      INT := 0;
    v_day1_act_proctors      INT := 0;
    v_day1_blockers          INT := 0;
    v_capacity_violations    INT := 0;
    v_schedule_conflicts     INT := 0;
    v_blocker_count          INT := 0;
    v_overall_pct            INT := 0;
    v_day1_pct               INT := 0;
    v_overall_status         TEXT := 'NOT_VERIFIED';
    v_day1_status            TEXT := 'NOT_VERIFIED';
    v_min_proctors           INT := public.get_operational_setting_int('min_proctors_per_physical_room', 1, 1, 5);
    v_has_live_setup         BOOLEAN := FALSE;
    v_physical_rooms_count   INT := 0;
    v_placement_groups_count INT := 0;
    v_rombel_count           INT := 0;
    v_unique_placed_students INT := 0;
    v_total_physical_cap     INT := 0;
    v_total_cum_placements   INT := 0;
    v_peak_concurrent_req    INT := 0;
    v_by_grade               JSONB := '[]'::jsonb;
    v_by_rombel              JSONB := '[]'::jsonb;
    v_by_date                JSONB := '[]'::jsonb;
    v_by_session             JSONB := '[]'::jsonb;
    v_by_subject             JSONB := '[]'::jsonb;
    v_by_room                JSONB := '[]'::jsonb;
    v_by_physical_room       JSONB := '[]'::jsonb;
    v_by_placement_group     JSONB := '[]'::jsonb;
    v_room_session_slots     JSONB := '[]'::jsonb;
    v_phys_session_slots     JSONB := '[]'::jsonb;
    v_tmp_rec                RECORD;
    v_grade_val              TEXT;
    v_grade_json             JSONB;
    v_first_day_sesi_ids     TEXT[] := '{}'::text[];
    v_expected_num           BIGINT;
    v_actual_num             BIGINT;
    v_raw_pct                INT;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat membaca kesiapan ujian resmi.'
            USING ERRCODE = '42501';
    END IF;

    IF v_period_id IS NULL THEN
        RETURN jsonb_build_object(
            'available', TRUE,
            'period', NULL,
            'overall', jsonb_build_object(
                'status', 'NOT_VERIFIED',
                'completion_pct', 0,
                'is_fully_ready', FALSE,
                'blocker_count', 1
            ),
            'issues', jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'NO-ACTIVE-PERIOD',
                    'issue_type', 'UNKNOWN_REQUIREMENTS',
                    'severity', 'BLOCKER',
                    'scope', 'PERIOD',
                    'message_id', 'Belum ada periode ujian aktif yang ditetapkan di sistem.',
                    'route', '/admin/pengaturan',
                    'filters', '{}'::jsonb
                )
            )
        );
    END IF;

    SELECT * INTO v_period_row
    FROM public.exam_periods ep
    WHERE ep.period_id = v_period_id
    LIMIT 1;

    SELECT EXISTS (
        SELECT 1
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF'
    ) INTO v_has_req;

    SELECT EXISTS (
        SELECT 1
        FROM public.physical_rooms pr
        WHERE pr.period_id = v_period_id
          AND pr.archived_at IS NULL
          AND pr.status = 'AKTIF'
    ) INTO v_use_physical_rooms;

    SELECT count(DISTINCT rm.ruang_id)::int
    INTO v_placement_groups_count
    FROM public.rooms rm
    WHERE rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
      AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    IF v_use_physical_rooms THEN
        SELECT count(*)::int, COALESCE(sum(pr.kapasitas_fisik), 0)::int
        INTO v_physical_rooms_count, v_total_physical_cap
        FROM public.physical_rooms pr
        WHERE pr.period_id = v_period_id
          AND pr.archived_at IS NULL
          AND pr.status = 'AKTIF';
    ELSE
        v_physical_rooms_count := v_placement_groups_count;
        SELECT COALESCE(sum(rm.kapasitas), 0)::int
        INTO v_total_physical_cap
        FROM public.rooms rm
        WHERE rm.archived_at IS NULL
          AND rm.status = 'AKTIF'
          AND COALESCE(rm.period_id, v_period_id) = v_period_id;
    END IF;

    SELECT count(*)::int, count(DISTINCT ep.id_siswa)::int
    INTO v_total_cum_placements, v_unique_placed_students
    FROM public.exam_participants ep
    JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
    WHERE es.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND ep.status = 'AKTIF'
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    SELECT count(DISTINCT st.kelas)::int
    INTO v_rombel_count
    FROM public.students st
    WHERE st.status = 'AKTIF';

    SELECT count(*)::int
    INTO v_total_proctor_records
    FROM public.proctor_session_assignments psa
    JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
    WHERE es.period_id = v_period_id
      AND psa.archived_at IS NULL
      AND psa.status = 'AKTIF';

    -- Account health checks
    SELECT
        count(*)::int,
        count(*) FILTER (
            WHERE st.auth_user_id IS NOT NULL
              AND st.credential_state <> 'LOCKED'
              AND ur.active = TRUE
              AND ur.must_change_password = FALSE
        )::int,
        count(*) FILTER (
            WHERE st.auth_user_id IS NOT NULL
              AND st.credential_state <> 'LOCKED'
              AND ur.active = TRUE
              AND ur.must_change_password = TRUE
        )::int,
        count(*) FILTER (
            WHERE st.credential_state = 'LOCKED' OR ur.active = FALSE
        )::int,
        count(*) FILTER (WHERE st.auth_user_id IS NULL OR ur.user_id IS NULL)::int
    INTO
        v_total_students_active,
        v_ready_students_auth,
        v_pending_students_auth,
        v_locked_students_auth,
        v_unlinked_students
    FROM public.students st
    LEFT JOIN public.user_roles ur ON ur.user_id = st.auth_user_id
    WHERE st.status = 'AKTIF';

    IF v_unlinked_students > 0 OR v_locked_students_auth > 0 OR v_pending_students_auth > 0 THEN
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'ACC-STUDENTS-AUTH',
                'issue_type', 'ACCOUNT_NOT_READY',
                'severity', CASE WHEN (v_unlinked_students + v_locked_students_auth) > 0 THEN 'BLOCKER' ELSE 'WARNING' END,
                'scope', 'PERIOD',
                'exam_date', NULL,
                'is_first_day', FALSE,
                'sesi_id', NULL,
                'kode_sesi', NULL,
                'nama_sesi', NULL,
                'grade', NULL,
                'rombel', NULL,
                'subject', NULL,
                'paket_id', NULL,
                'ruang_id', NULL,
                'physical_room_id', NULL,
                'kode_ruang', NULL,
                'nama_ruang', NULL,
                'expected_count', v_total_students_active,
                'actual_count', v_ready_students_auth,
                'missing_count', GREATEST(0, v_total_students_active - v_ready_students_auth),
                'message_id', format(
                    '%s dari %s akun siswa aktif belum siap login langsung (%s belum tertaut, %s terkunci, %s wajib ubah sandi).',
                    GREATEST(0, v_total_students_active - v_ready_students_auth),
                    v_total_students_active,
                    v_unlinked_students,
                    v_locked_students_auth,
                    v_pending_students_auth
                ),
                'route', '/admin/pengguna/siswa',
                'filters', jsonb_build_object('status', 'AKTIF')
            )
        );
    END IF;

    IF NOT v_has_req THEN
        SELECT (
            EXISTS (SELECT 1 FROM public.exam_sessions es WHERE es.period_id = v_period_id AND es.archived_at IS NULL AND es.status <> 'NONAKTIF')
            OR EXISTS (SELECT 1 FROM public.exam_participants ep WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF')
            OR v_physical_rooms_count > 0
        ) INTO v_has_live_setup;

        IF NOT v_has_live_setup THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'NO-EXPECTED-REQUIREMENTS',
                    'issue_type', 'UNKNOWN_REQUIREMENTS',
                    'severity', 'BLOCKER',
                    'scope', 'PERIOD',
                    'exam_date', COALESCE(v_period_row.start_date::text, NULL),
                    'is_first_day', FALSE,
                    'message_id', format('Matriks kebutuhan resmi dan jadwal periode %s belum dimuat. Kesiapan menunggu sesi/peserta dikonfigurasi.', v_period_id),
                    'route', '/admin/persiapan',
                    'filters', '{}'::jsonb
                )
            );
            RETURN jsonb_build_object(
                'available', TRUE,
                'period', jsonb_build_object(
                    'period_id', v_period_id,
                    'nama_periode', COALESCE(v_period_row.nama_periode, v_period_id),
                    'academic_year', COALESCE(v_period_row.academic_year, ''),
                    'semester', COALESCE(v_period_row.semester, 'GANJIL'),
                    'exam_type', COALESCE(v_period_row.exam_type, 'ASAS')
                ),
                'methodology', format('Evaluasi kesiapan memisahkan %s ruang fisik, %s kelompok penempatan, %s rombel, penugasan pengawas ruang fisik, dan kapasitas operasional per sesi.', v_physical_rooms_count, v_placement_groups_count, v_rombel_count),
                'overall', jsonb_build_object(
                    'status', 'NOT_VERIFIED',
                    'completion_pct', 0,
                    'is_fully_ready', FALSE,
                    'blocker_count', jsonb_array_length(v_issues),
                    'expected_participants', 0,
                    'actual_participants', 0,
                    'expected_packages', 0,
                    'actual_packages', 0,
                    'expected_sessions', 0,
                    'actual_sessions', 0,
                    'expected_proctor_slots', 0,
                    'actual_proctor_slots', 0,
                    'expected_accounts', v_total_students_active,
                    'actual_accounts', v_ready_students_auth,
                    'physical_rooms_count', v_physical_rooms_count,
                    'placement_groups_count', v_placement_groups_count,
                    'rombel_count', v_rombel_count,
                    'total_physical_capacity', v_total_physical_cap,
                    'total_cumulative_placements', v_total_cum_placements,
                    'peak_concurrent_required_seats', 0
                ),
                'issues', v_issues
            );
        END IF;

        -- Dynamic live-data evaluation when a custom/new period has live setup without expected_exam_requirements rows
        RETURN public._rpc_admin_dynamic_live_readiness(
            v_period_id,
            v_period_row,
            v_min_proctors,
            v_total_students_active,
            v_ready_students_auth,
            v_req_proctors_count,
            v_ready_proctors_count,
            v_physical_rooms_count,
            v_placement_groups_count,
            v_rombel_count,
            v_total_physical_cap,
            v_total_cum_placements
        );
    END IF;

    SELECT MIN(eer.exam_date) INTO v_first_day_date
    FROM public.expected_exam_requirements eer
    WHERE eer.period_id = v_period_id
      AND eer.status = 'AKTIF'
      AND eer.is_first_day = TRUE;

    IF v_first_day_date IS NULL THEN
        SELECT MIN(eer.exam_date) INTO v_first_day_date
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id
          AND eer.status = 'AKTIF';
    END IF;

    SELECT COALESCE(array_agg(DISTINCT eer.sesi_id), '{}'::text[])
    INTO v_first_day_sesi_ids
    FROM public.expected_exam_requirements eer
    WHERE eer.period_id = v_period_id
      AND eer.status = 'AKTIF'
      AND (eer.is_first_day = TRUE OR eer.exam_date = v_first_day_date);

    -- Package readiness
    FOR v_tmp_rec IN
        SELECT
            epr.paket_id,
            epr.grade,
            epr.mapel,
            epr.min_question_count,
            epr.expected_sessions,
            qp.paket_id AS live_paket_id,
            qp.status AS live_status,
            qp.archived_at AS live_archived_at,
            qp.period_id AS live_period_id,
            qp.grade AS live_grade,
            qp.mapel AS live_mapel,
            (
                SELECT count(*)::int FROM public.questions q
                WHERE q.paket_id = epr.paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL
            ) AS active_q_count,
            (
                SELECT count(*)::int
                FROM public.questions q
                WHERE q.paket_id = epr.paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL
                  AND jsonb_typeof(q.media_keys) = 'array' AND jsonb_array_length(q.media_keys) > 0
                  AND EXISTS (
                      SELECT 1 FROM jsonb_array_elements_text(q.media_keys) AS mk
                      WHERE NOT EXISTS (
                          SELECT 1 FROM public.exam_media_assets ema
                          WHERE ema.paket_id = q.paket_id AND ema.object_key = mk
                      )
                  )
            ) AS broken_media_q_count
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF'
        ORDER BY epr.grade, epr.mapel, epr.paket_id
    LOOP
        v_expected_packages := v_expected_packages + 1;
        IF v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN
            v_day1_exp_pkgs := v_day1_exp_pkgs + 1;
        END IF;

        IF v_tmp_rec.live_paket_id IS NULL
           OR v_tmp_rec.live_archived_at IS NOT NULL
           OR COALESCE(v_tmp_rec.live_period_id, v_period_id) <> v_period_id
           OR v_tmp_rec.live_status <> 'AKTIF'
           OR v_tmp_rec.active_q_count < v_tmp_rec.min_question_count
           OR COALESCE(v_tmp_rec.live_grade, v_tmp_rec.grade) <> v_tmp_rec.grade
           OR upper(btrim(COALESCE(v_tmp_rec.live_mapel, ''))) <> upper(btrim(v_tmp_rec.mapel))
           OR v_tmp_rec.broken_media_q_count > 0
        THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'PKG-' || v_tmp_rec.paket_id,
                    'issue_type', CASE
                        WHEN v_tmp_rec.live_paket_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL THEN 'MISSING_PACKAGE'
                        WHEN v_tmp_rec.live_status <> 'AKTIF' THEN 'INACTIVE_PACKAGE'
                        WHEN v_tmp_rec.broken_media_q_count > 0 THEN 'MISSING_MEDIA'
                        WHEN COALESCE(v_tmp_rec.live_grade, '') <> v_tmp_rec.grade OR upper(btrim(COALESCE(v_tmp_rec.live_mapel, ''))) <> upper(btrim(v_tmp_rec.mapel)) THEN 'PACKAGE_METADATA_MISMATCH'
                        ELSE 'INCOMPLETE_QUESTIONS'
                    END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', NULL,
                    'is_first_day', (v_tmp_rec.expected_sessions && v_first_day_sesi_ids),
                    'sesi_id', COALESCE(v_tmp_rec.expected_sessions[1], NULL),
                    'grade', v_tmp_rec.grade,
                    'subject', v_tmp_rec.mapel,
                    'paket_id', v_tmp_rec.paket_id,
                    'expected_count', v_tmp_rec.min_question_count,
                    'actual_count', LEAST(v_tmp_rec.active_q_count, v_tmp_rec.min_question_count),
                    'missing_count', GREATEST(0, v_tmp_rec.min_question_count - v_tmp_rec.active_q_count),
                    'message_id', format('Paket soal "%s" (%s | Kelas %s) perlu dilengkapi (%s/%s soal aktif).', v_tmp_rec.paket_id, v_tmp_rec.mapel, v_tmp_rec.grade, v_tmp_rec.active_q_count, v_tmp_rec.min_question_count),
                    'route', '/admin/bank-soal',
                    'filters', jsonb_build_object('paket', v_tmp_rec.paket_id, 'grade', v_tmp_rec.grade, 'mapel', v_tmp_rec.mapel)
                )
            );
        ELSE
            v_actual_packages := v_actual_packages + 1;
            IF v_tmp_rec.expected_sessions && v_first_day_sesi_ids THEN
                v_day1_act_pkgs := v_day1_act_pkgs + 1;
            END IF;
        END IF;
    END LOOP;

    -- Session & token checks
    FOR v_tmp_rec IN
        WITH expected_sess AS (
            SELECT
                eer.sesi_id,
                min(eer.kode_sesi) AS kode_sesi,
                min(eer.exam_date) AS exam_date,
                bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id
        )
        SELECT
            xs.*,
            es.sesi_id AS live_sesi_id,
            es.nama_sesi,
            es.tanggal AS live_tanggal,
            es.jam_mulai,
            es.jam_selesai,
            es.durasi_menit,
            es.status AS live_status,
            es.archived_at AS live_archived_at,
            es.period_id AS live_period_id,
            (btrim(COALESCE(es.token, '')) <> '') AS has_valid_token
        FROM expected_sess xs
        LEFT JOIN public.exam_sessions es ON es.sesi_id = xs.sesi_id
        ORDER BY xs.exam_date, xs.sesi_id
    LOOP
        v_expected_sessions := v_expected_sessions + 1;
        IF v_tmp_rec.is_first_day THEN
            v_day1_exp_sessions := v_day1_exp_sessions + 1;
        END IF;

        IF v_tmp_rec.live_sesi_id IS NULL
           OR v_tmp_rec.live_archived_at IS NOT NULL
           OR COALESCE(v_tmp_rec.live_period_id, v_period_id) <> v_period_id
           OR v_tmp_rec.live_status = 'NONAKTIF'
           OR v_tmp_rec.live_tanggal IS DISTINCT FROM v_tmp_rec.exam_date
           OR v_tmp_rec.jam_mulai IS NULL
           OR v_tmp_rec.jam_selesai IS NULL
           OR v_tmp_rec.jam_selesai <= v_tmp_rec.jam_mulai
           OR COALESCE(v_tmp_rec.durasi_menit, 0) <= 0
           OR NOT v_tmp_rec.has_valid_token
        THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'SES-' || v_tmp_rec.sesi_id,
                    'issue_type', CASE
                        WHEN v_tmp_rec.live_sesi_id IS NULL OR v_tmp_rec.live_archived_at IS NOT NULL THEN 'MISSING_SESSION'
                        WHEN NOT v_tmp_rec.has_valid_token THEN 'MISSING_TOKEN'
                        WHEN v_tmp_rec.live_status = 'NONAKTIF' THEN 'INACTIVE_SESSION'
                        ELSE 'INVALID_SESSION_SCHEDULE'
                    END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'expected_count', 1,
                    'actual_count', 0,
                    'missing_count', 1,
                    'message_id', format('Jadwal atau token sesi %s (%s) perlu dilengkapi.', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                    'route', '/admin/sesi',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id)
                )
            );
        ELSE
            v_actual_sessions := v_actual_sessions + 1;
            IF v_tmp_rec.is_first_day THEN
                v_day1_act_sessions := v_day1_act_sessions + 1;
            END IF;
        END IF;
    END LOOP;

    -- Participant completeness per expected requirement (rombel x session)
    FOR v_tmp_rec IN
        WITH slot_eval AS (
            SELECT
                eer.sesi_id,
                eer.kode_sesi,
                eer.exam_date,
                (eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
                eer.grade,
                eer.rombel,
                eer.subject_label,
                eer.expected_paket_ids,
                eer.expected_student_count,
                eer.expected_room_ids,
                (
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    JOIN public.students st ON st.id_siswa = ep.id_siswa
                    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                    WHERE ep.sesi_id = eer.sesi_id
                      AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                      AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                      AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                      AND ep.paket_id = ANY(eer.expected_paket_ids)
                ) AS actual_valid_count
            FROM public.expected_exam_requirements eer
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
        )
        SELECT se.*, es.nama_sesi
        FROM slot_eval se
        LEFT JOIN public.exam_sessions es ON es.sesi_id = se.sesi_id AND es.archived_at IS NULL
        ORDER BY se.exam_date, se.sesi_id, se.grade, se.rombel
    LOOP
        v_expected_participants := v_expected_participants + v_tmp_rec.expected_student_count;
        v_actual_participants := v_actual_participants + LEAST(v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count);

        IF v_tmp_rec.is_first_day THEN
            v_day1_exp_parts := v_day1_exp_parts + v_tmp_rec.expected_student_count;
            v_day1_act_parts := v_day1_act_parts + LEAST(v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count);
        END IF;

        IF v_tmp_rec.actual_valid_count < v_tmp_rec.expected_student_count THEN
            v_issues := v_issues || jsonb_build_array(
                jsonb_build_object(
                    'issue_id', 'PART-' || v_tmp_rec.sesi_id || '-' || replace(v_tmp_rec.rombel, '/', ''),
                    'issue_type', CASE WHEN v_tmp_rec.actual_valid_count = 0 THEN 'MISSING_ROMBEL_ASSIGNMENT' ELSE 'MISSING_PARTICIPANT_ASSIGNMENT' END,
                    'severity', 'BLOCKER',
                    'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                    'exam_date', v_tmp_rec.exam_date::text,
                    'is_first_day', v_tmp_rec.is_first_day,
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'grade', v_tmp_rec.grade,
                    'rombel', v_tmp_rec.rombel,
                    'subject', v_tmp_rec.subject_label,
                    'paket_id', v_tmp_rec.expected_paket_ids[1],
                    'ruang_id', COALESCE(v_tmp_rec.expected_room_ids[cardinality(v_tmp_rec.expected_room_ids)], NULL),
                    'expected_count', v_tmp_rec.expected_student_count,
                    'actual_count', v_tmp_rec.actual_valid_count,
                    'missing_count', (v_tmp_rec.expected_student_count - v_tmp_rec.actual_valid_count),
                    'message_id', format('Rombel %s belum lengkap pada %s (%s): %s/%s peserta ditempatkan.', v_tmp_rec.rombel, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.subject_label, v_tmp_rec.actual_valid_count, v_tmp_rec.expected_student_count),
                    'route', '/admin/peserta',
                    'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'kelas', v_tmp_rec.rombel, 'paket', v_tmp_rec.expected_paket_ids[1])
                )
            );
        END IF;
    END LOOP;

    -- Duplicate student-session check
    FOR v_tmp_rec IN
        SELECT ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date, es.nama_sesi, count(*)::int AS dup_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        GROUP BY ep.sesi_id, es.kode_sesi, es.tanggal, es.nama_sesi, ep.id_siswa
        HAVING count(*) > 1
    LOOP
        v_schedule_conflicts := v_schedule_conflicts + 1;
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'DUP-PART-' || v_tmp_rec.sesi_id,
                'issue_type', 'DUPLICATE_PARTICIPANT_CONFLICT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'expected_count', 1,
                'actual_count', v_tmp_rec.dup_rows,
                'missing_count', 0,
                'message_id', format('Terdapat penempatan ganda untuk siswa yang sama pada sesi %s.', v_tmp_rec.nama_sesi),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Invalid package check
    FOR v_tmp_rec IN
        SELECT ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date, es.nama_sesi, ep.paket_id, count(*)::int AS bad_rows
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
        LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
        WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
          AND (
              qp.paket_id IS NULL OR qp.archived_at IS NOT NULL OR qp.status <> 'AKTIF'
              OR NOT EXISTS (
                  SELECT 1 FROM public.expected_exam_requirements eer
                  WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF' AND eer.sesi_id = ep.sesi_id
                    AND ep.paket_id = ANY(eer.expected_paket_ids)
              )
          )
        GROUP BY ep.sesi_id, es.kode_sesi, es.tanggal, es.nama_sesi, ep.paket_id
    LOOP
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'BAD-PKG-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.paket_id,
                'issue_type', 'INVALID_PACKAGE_ASSIGNMENT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'paket_id', v_tmp_rec.paket_id,
                'expected_count', 0,
                'actual_count', v_tmp_rec.bad_rows,
                'missing_count', v_tmp_rec.bad_rows,
                'message_id', format('Terdapat %s peserta pada sesi %s memakai paket tidak valid (%s).', v_tmp_rec.bad_rows, v_tmp_rec.nama_sesi, v_tmp_rec.paket_id),
                'route', '/admin/peserta',
                'filters', jsonb_build_object('sesi', v_tmp_rec.sesi_id, 'paket', v_tmp_rec.paket_id)
            )
        );
    END LOOP;

    -- Build placement-group-level room_session_slots (backward compatibility)
    FOR v_tmp_rec IN
        WITH req_groups AS (
            SELECT DISTINCT
                eer.sesi_id,
                eer.kode_sesi,
                eer.exam_date,
                (eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
                rm_id AS ruang_id,
                string_agg(DISTINCT eer.grade, ',' ORDER BY eer.grade) AS grades_csv,
                string_agg(DISTINCT eer.rombel, ',' ORDER BY eer.rombel) AS rombels_csv
            FROM public.expected_exam_requirements eer
            CROSS JOIN LATERAL unnest(eer.expected_room_ids) AS rm_id
            WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
            GROUP BY eer.sesi_id, eer.kode_sesi, eer.exam_date, (eer.is_first_day OR eer.exam_date = v_first_day_date), rm_id
            UNION
            SELECT DISTINCT
                ep.sesi_id, es.kode_sesi, es.tanggal AS exam_date,
                (es.tanggal = v_first_day_date) AS is_first_day,
                ep.ruang_id, NULL::text, NULL::text
            FROM public.exam_participants ep
            JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
            WHERE es.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        ),
        dedup_groups AS (
            SELECT sesi_id, min(kode_sesi) AS kode_sesi, min(exam_date) AS exam_date, bool_or(is_first_day) AS is_first_day, ruang_id
            FROM req_groups GROUP BY sesi_id, ruang_id
        ),
        group_eval AS (
            SELECT
                dg.*,
                es.nama_sesi,
                es.jam_mulai,
                es.jam_selesai,
                rm.ruang_id AS live_ruang_id,
                rm.kode_ruang,
                rm.nama_ruang,
                rm.kapasitas AS group_cap,
                rm.physical_room_id,
                pr.nama_ruang_fisik,
                pr.kapasitas_fisik,
                (
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                    WHERE ep.sesi_id = dg.sesi_id AND ep.ruang_id = dg.ruang_id
                      AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                ) AS required_seats,
                COALESCE(rsa.allocation_mode, 'AUTO') AS allocation_mode,
                rsa.allocated_seats AS manual_allocated_seats,
                rsa.notes AS alloc_notes,
                (
                    SELECT count(*)::int
                    FROM public.proctor_session_assignments psa
                    JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                    LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                    WHERE psa.sesi_id = dg.sesi_id
                      AND public.are_rooms_in_same_physical_room(psa.ruang_id, dg.ruang_id)
                      AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                      AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                      AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                ) AS active_proctor_count
            FROM dedup_groups dg
            LEFT JOIN public.exam_sessions es ON es.sesi_id = dg.sesi_id AND es.archived_at IS NULL
            LEFT JOIN public.rooms rm ON rm.ruang_id = dg.ruang_id
            LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id AND pr.archived_at IS NULL
            LEFT JOIN public.room_session_allocations rsa ON rsa.sesi_id = dg.sesi_id AND rsa.ruang_id = dg.ruang_id AND rsa.archived_at IS NULL
        )
        SELECT
            ge.*,
            COALESCE(ge.kapasitas_fisik, ge.group_cap, 0) AS eff_physical_cap,
            CASE WHEN ge.allocation_mode = 'MANUAL' AND ge.manual_allocated_seats IS NOT NULL THEN ge.manual_allocated_seats ELSE ge.required_seats END AS allocated_seats
        FROM group_eval ge
        ORDER BY ge.exam_date, ge.jam_mulai, ge.sesi_id, ge.ruang_id
    LOOP
        v_room_session_slots := v_room_session_slots || jsonb_build_array(
            jsonb_build_object(
                'sesi_id', v_tmp_rec.sesi_id,
                'kode_sesi', v_tmp_rec.kode_sesi,
                'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                'exam_date', v_tmp_rec.exam_date::text,
                'jam_mulai', substring(COALESCE(v_tmp_rec.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
                'jam_selesai', substring(COALESCE(v_tmp_rec.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
                'ruang_id', v_tmp_rec.ruang_id,
                'physical_room_id', v_tmp_rec.physical_room_id,
                'nama_ruang_fisik', v_tmp_rec.nama_ruang_fisik,
                'kode_ruang', COALESCE(v_tmp_rec.kode_ruang, v_tmp_rec.ruang_id),
                'nama_ruang', COALESCE(v_tmp_rec.nama_ruang, v_tmp_rec.ruang_id),
                'physical_capacity', v_tmp_rec.eff_physical_cap,
                'required_seats', v_tmp_rec.required_seats,
                'allocated_seats', v_tmp_rec.allocated_seats,
                'allocation_mode', v_tmp_rec.allocation_mode,
                'remaining_physical_seats', GREATEST(0, v_tmp_rec.eff_physical_cap - GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)),
                'over_physical_seats', GREATEST(0, GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.eff_physical_cap),
                'allocation_deficit_seats', CASE WHEN v_tmp_rec.allocation_mode = 'MANUAL' THEN GREATEST(0, v_tmp_rec.required_seats - v_tmp_rec.allocated_seats) ELSE 0 END,
                'concurrent_window_seats', v_tmp_rec.required_seats,
                'is_overcapacity', (
                    v_tmp_rec.required_seats > v_tmp_rec.eff_physical_cap
                    OR v_tmp_rec.allocated_seats > v_tmp_rec.eff_physical_cap
                    OR (v_tmp_rec.allocation_mode = 'MANUAL' AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats)
                ),
                'active_proctor_count', v_tmp_rec.active_proctor_count,
                'notes', v_tmp_rec.alloc_notes
            )
        );
    END LOOP;

    -- Physical-Room x Session evaluation (12 physical rooms x 16 sessions when physical_rooms exist)
    IF v_use_physical_rooms THEN
        FOR v_tmp_rec IN
            WITH active_sess AS (
                SELECT DISTINCT
                    eer.sesi_id,
                    min(eer.kode_sesi) AS kode_sesi,
                    min(eer.exam_date) AS exam_date,
                    bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day
                FROM public.expected_exam_requirements eer
                WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
                GROUP BY eer.sesi_id
            ),
            phys_sess AS (
                SELECT
                    ac.sesi_id,
                    ac.kode_sesi,
                    es.nama_sesi,
                    ac.exam_date,
                    ac.is_first_day,
                    es.jam_mulai,
                    es.jam_selesai,
                    pr.physical_room_id,
                    pr.room_number,
                    pr.kode_ruang_fisik,
                    pr.nama_ruang_fisik,
                    pr.kapasitas_fisik,
                    pr.kapasitas_status,
                    pr.group_a_ruang_id,
                    pr.group_b_ruang_id,
                    ra.nama_ruang AS group_a_nama,
                    rb.nama_ruang AS group_b_nama,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_a_ruang_id
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS group_a_required,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_b_ruang_id
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS group_b_required,
                    COALESCE((
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                    ), 0) AS required_seats,
                    (
                        SELECT string_agg(DISTINCT split_part(st.kelas, '/', 1), ',' ORDER BY split_part(st.kelas, '/', 1))
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                    ) AS grades_csv,
                    (
                        SELECT string_agg(DISTINCT st.kelas, ',' ORDER BY st.kelas)
                        FROM public.exam_participants ep
                        JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                        WHERE ep.sesi_id = ac.sesi_id
                          AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                    ) AS rombels_csv,
                    (
                        SELECT count(DISTINCT ep.id_siswa)::int
                        FROM public.exam_participants ep
                        JOIN public.exam_sessions es2 ON es2.sesi_id = ep.sesi_id AND es2.archived_at IS NULL
                        JOIN public.students st2 ON st2.id_siswa = ep.id_siswa AND st2.status = 'AKTIF'
                        JOIN public.rooms rm2 ON rm2.ruang_id = ep.ruang_id AND rm2.archived_at IS NULL
                        WHERE es2.period_id = v_period_id
                          AND (rm2.physical_room_id = pr.physical_room_id OR ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id))
                          AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                          AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                          AND es2.tanggal = es.tanggal
                          AND (es2.sesi_id = es.sesi_id OR (es.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es.jam_selesai))
                    ) AS concurrent_window_seats,
                    (
                        CASE WHEN pr.group_a_ruang_id IS NOT NULL THEN COALESCE((
                            SELECT CASE WHEN rsa.allocation_mode = 'MANUAL' THEN rsa.allocated_seats ELSE NULL END
                            FROM public.room_session_allocations rsa
                            WHERE rsa.sesi_id = ac.sesi_id AND rsa.ruang_id = pr.group_a_ruang_id AND rsa.archived_at IS NULL
                            LIMIT 1
                        ), (
                            SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                            WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_a_ruang_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        )) ELSE 0 END
                        +
                        CASE WHEN pr.group_b_ruang_id IS NOT NULL THEN COALESCE((
                            SELECT CASE WHEN rsa.allocation_mode = 'MANUAL' THEN rsa.allocated_seats ELSE NULL END
                            FROM public.room_session_allocations rsa
                            WHERE rsa.sesi_id = ac.sesi_id AND rsa.ruang_id = pr.group_b_ruang_id AND rsa.archived_at IS NULL
                            LIMIT 1
                        ), (
                            SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
                            WHERE ep.sesi_id = ac.sesi_id AND ep.ruang_id = pr.group_b_ruang_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        )) ELSE 0 END
                    ) AS allocated_seats,
                    EXISTS (
                        SELECT 1 FROM public.room_session_allocations rsa
                        WHERE rsa.sesi_id = ac.sesi_id
                          AND rsa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND rsa.archived_at IS NULL
                          AND rsa.allocation_mode = 'MANUAL'
                    ) AS has_manual_allocation,
                    COALESCE((
                        SELECT count(DISTINCT psa.id_pengawas)::int
                        FROM public.proctor_session_assignments psa
                        JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                        LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                        WHERE psa.sesi_id = ac.sesi_id
                          AND psa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                          AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                          AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                    ), 0) AS effective_proctor_count,
                    COALESCE((
                        SELECT jsonb_agg(
                            jsonb_build_object(
                                'id_pengawas', psa.id_pengawas,
                                'nama', pc.nama,
                                'ruang_id', psa.ruang_id,
                                'nama_kelompok', COALESCE(rmp.nama_ruang, psa.ruang_id)
                            )
                            ORDER BY psa.ruang_id, pc.nama
                        )
                        FROM public.proctor_session_assignments psa
                        JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
                        LEFT JOIN public.rooms rmp ON rmp.ruang_id = psa.ruang_id
                        LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
                        WHERE psa.sesi_id = ac.sesi_id
                          AND psa.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                          AND psa.archived_at IS NULL AND psa.status = 'AKTIF'
                          AND pc.status = 'AKTIF' AND pc.is_proctor = TRUE
                          AND pc.credential_state <> 'LOCKED' AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
                    ), '[]'::jsonb) AS assigned_proctors
                FROM active_sess ac
                CROSS JOIN public.physical_rooms pr
                LEFT JOIN public.exam_sessions es ON es.sesi_id = ac.sesi_id AND es.archived_at IS NULL
                LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
                LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
                WHERE pr.period_id = v_period_id AND pr.archived_at IS NULL AND pr.status = 'AKTIF'
            )
            SELECT * FROM phys_sess
            ORDER BY exam_date, jam_mulai, sesi_id, room_number
        LOOP
            IF v_tmp_rec.required_seats = 0 THEN
                v_unused_phys_slots := v_unused_phys_slots + 1;
            ELSE
                v_expected_proctor_slots := v_expected_proctor_slots + 1;
                IF v_tmp_rec.is_first_day THEN
                    v_day1_exp_proctors := v_day1_exp_proctors + 1;
                END IF;
            END IF;

            v_phys_session_slots := v_phys_session_slots || jsonb_build_array(
                jsonb_build_object(
                    'sesi_id', v_tmp_rec.sesi_id,
                    'kode_sesi', v_tmp_rec.kode_sesi,
                    'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                    'exam_date', v_tmp_rec.exam_date::text,
                    'jam_mulai', substring(COALESCE(v_tmp_rec.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
                    'jam_selesai', substring(COALESCE(v_tmp_rec.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
                    'physical_room_id', v_tmp_rec.physical_room_id,
                    'kode_ruang_fisik', v_tmp_rec.kode_ruang_fisik,
                    'nama_ruang_fisik', v_tmp_rec.nama_ruang_fisik,
                    'physical_capacity', v_tmp_rec.kapasitas_fisik,
                    'kapasitas_status', v_tmp_rec.kapasitas_status,
                    'group_a_ruang_id', v_tmp_rec.group_a_ruang_id,
                    'group_a_nama', COALESCE(v_tmp_rec.group_a_nama, v_tmp_rec.group_a_ruang_id),
                    'group_a_required', v_tmp_rec.group_a_required,
                    'group_b_ruang_id', v_tmp_rec.group_b_ruang_id,
                    'group_b_nama', COALESCE(v_tmp_rec.group_b_nama, v_tmp_rec.group_b_ruang_id),
                    'group_b_required', v_tmp_rec.group_b_required,
                    'required_seats', v_tmp_rec.required_seats,
                    'allocated_seats', v_tmp_rec.allocated_seats,
                    'allocation_mode', CASE WHEN v_tmp_rec.has_manual_allocation THEN 'MANUAL' ELSE 'AUTO' END,
                    'remaining_physical_seats', GREATEST(0, v_tmp_rec.kapasitas_fisik - GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)),
                    'over_physical_seats', GREATEST(0, GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.kapasitas_fisik),
                    'allocation_deficit_seats', CASE WHEN v_tmp_rec.has_manual_allocation THEN GREATEST(0, v_tmp_rec.required_seats - v_tmp_rec.allocated_seats) ELSE 0 END,
                    'concurrent_window_seats', v_tmp_rec.concurrent_window_seats,
                    'is_intentionally_unused', (v_tmp_rec.required_seats = 0),
                    'is_overcapacity', (
                        v_tmp_rec.required_seats > v_tmp_rec.kapasitas_fisik
                        OR v_tmp_rec.allocated_seats > v_tmp_rec.kapasitas_fisik
                        OR v_tmp_rec.concurrent_window_seats > v_tmp_rec.kapasitas_fisik
                        OR (v_tmp_rec.has_manual_allocation AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats)
                    ),
                    'effective_proctor_count', v_tmp_rec.effective_proctor_count,
                    'assigned_proctors', v_tmp_rec.assigned_proctors
                )
            );

            IF v_tmp_rec.required_seats > 0 THEN
                IF GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) > v_tmp_rec.kapasitas_fisik THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'CAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
                            'issue_type', 'ROOM_OVERCAPACITY',
                            'severity', 'BLOCKER',
                            'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                            'exam_date', v_tmp_rec.exam_date::text,
                            'is_first_day', v_tmp_rec.is_first_day,
                            'sesi_id', v_tmp_rec.sesi_id,
                            'kode_sesi', v_tmp_rec.kode_sesi,
                            'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                            'grade', v_tmp_rec.grades_csv,
                            'rombel', v_tmp_rec.rombels_csv,
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.kapasitas_fisik,
                            'actual_count', GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats),
                            'missing_count', (GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats) - v_tmp_rec.kapasitas_fisik),
                            'message_id', format('%s melebihi kapasitas fisik pada %s: %s kursi untuk %s kursi fisik.', v_tmp_rec.nama_ruang_fisik, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats), v_tmp_rec.kapasitas_fisik),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                ELSIF v_tmp_rec.has_manual_allocation AND v_tmp_rec.allocated_seats < v_tmp_rec.required_seats THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'ALLOC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
                            'issue_type', 'ALLOCATION_SHORTFALL',
                            'severity', 'BLOCKER',
                            'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                            'exam_date', v_tmp_rec.exam_date::text,
                            'is_first_day', v_tmp_rec.is_first_day,
                            'sesi_id', v_tmp_rec.sesi_id,
                            'kode_sesi', v_tmp_rec.kode_sesi,
                            'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                            'grade', v_tmp_rec.grades_csv,
                            'rombel', v_tmp_rec.rombels_csv,
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.required_seats,
                            'actual_count', v_tmp_rec.allocated_seats,
                            'missing_count', (v_tmp_rec.required_seats - v_tmp_rec.allocated_seats),
                            'message_id', format('Alokasi kursi manual %s pada %s kurang (%s/%s kursi dibutuhkan).', v_tmp_rec.nama_ruang_fisik, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), v_tmp_rec.allocated_seats, v_tmp_rec.required_seats),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                END IF;

                IF v_tmp_rec.concurrent_window_seats > v_tmp_rec.kapasitas_fisik
                   AND v_tmp_rec.concurrent_window_seats > GREATEST(v_tmp_rec.required_seats, v_tmp_rec.allocated_seats)
                THEN
                    v_capacity_violations := v_capacity_violations + 1;
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'CONCAP-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
                            'issue_type', 'CONCURRENT_ROOM_OVERCAPACITY',
                            'severity', 'BLOCKER',
                            'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                            'exam_date', v_tmp_rec.exam_date::text,
                            'is_first_day', v_tmp_rec.is_first_day,
                            'sesi_id', v_tmp_rec.sesi_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_tmp_rec.kapasitas_fisik,
                            'actual_count', v_tmp_rec.concurrent_window_seats,
                            'missing_count', (v_tmp_rec.concurrent_window_seats - v_tmp_rec.kapasitas_fisik),
                            'message_id', format('Okupansi serentak %s mencapai %s peserta (kapasitas fisik %s).', v_tmp_rec.nama_ruang_fisik, v_tmp_rec.concurrent_window_seats, v_tmp_rec.kapasitas_fisik),
                            'route', '/admin/ruang',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                END IF;

                IF v_tmp_rec.effective_proctor_count < v_min_proctors THEN
                    v_issues := v_issues || jsonb_build_array(
                        jsonb_build_object(
                            'issue_id', 'PROC-' || v_tmp_rec.sesi_id || '-' || v_tmp_rec.physical_room_id,
                            'issue_type', 'MISSING_PROCTOR',
                            'severity', 'BLOCKER',
                            'scope', CASE WHEN v_tmp_rec.is_first_day THEN 'DAY_1' ELSE 'PERIOD' END,
                            'exam_date', v_tmp_rec.exam_date::text,
                            'is_first_day', v_tmp_rec.is_first_day,
                            'sesi_id', v_tmp_rec.sesi_id,
                            'kode_sesi', v_tmp_rec.kode_sesi,
                            'nama_sesi', COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi),
                            'grade', v_tmp_rec.grades_csv,
                            'rombel', v_tmp_rec.rombels_csv,
                            'ruang_id', v_tmp_rec.group_a_ruang_id,
                            'physical_room_id', v_tmp_rec.physical_room_id,
                            'kode_ruang', v_tmp_rec.kode_ruang_fisik,
                            'nama_ruang', v_tmp_rec.nama_ruang_fisik,
                            'expected_count', v_min_proctors,
                            'actual_count', v_tmp_rec.effective_proctor_count,
                            'missing_count', GREATEST(1, v_min_proctors - v_tmp_rec.effective_proctor_count),
                            'message_id', format('%s kekurangan pengawas (%s/%s pengawas) pada %s, %s.', v_tmp_rec.nama_ruang_fisik, v_tmp_rec.effective_proctor_count, v_min_proctors, COALESCE(v_tmp_rec.nama_sesi, v_tmp_rec.kode_sesi), to_char(v_tmp_rec.exam_date, 'DD Mon YYYY')),
                            'route', '/admin/penugasan-pengawas',
                            'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id, 'ruangFisik', v_tmp_rec.physical_room_id)
                        )
                    );
                ELSE
                    v_actual_proctor_slots := v_actual_proctor_slots + 1;
                    IF v_tmp_rec.is_first_day THEN
                        v_day1_act_proctors := v_day1_act_proctors + 1;
                    END IF;
                END IF;
            END IF;
        END LOOP;
    ELSE
        -- Fallback when no physical_rooms configured (synthetic or legacy periods)
        FOR v_tmp_rec IN
            SELECT
                (rs->>'sesi_id') AS sesi_id,
                (rs->>'exam_date')::date AS exam_date,
                COALESCE((rs->>'is_first_day')::boolean, FALSE) AS is_first_day,
                (rs->>'ruang_id') AS ruang_id,
                (rs->>'nama_ruang') AS nama_ruang,
                (rs->>'physical_capacity')::int AS cap,
                (rs->>'required_seats')::int AS req,
                (rs->>'allocated_seats')::int AS alloc,
                (rs->>'allocation_mode') AS mode,
                (rs->>'active_proctor_count')::int AS proc_cnt
            FROM jsonb_array_elements(v_room_session_slots) AS rs
        LOOP
            v_expected_proctor_slots := v_expected_proctor_slots + 1;
            IF v_tmp_rec.exam_date = v_first_day_date THEN v_day1_exp_proctors := v_day1_exp_proctors + 1; END IF;
            IF v_tmp_rec.req > v_tmp_rec.cap OR v_tmp_rec.alloc > v_tmp_rec.cap OR (v_tmp_rec.mode = 'MANUAL' AND v_tmp_rec.alloc < v_tmp_rec.req) THEN
                v_capacity_violations := v_capacity_violations + 1;
            END IF;
            IF v_tmp_rec.proc_cnt >= 1 THEN
                v_actual_proctor_slots := v_actual_proctor_slots + 1;
                IF v_tmp_rec.exam_date = v_first_day_date THEN v_day1_act_proctors := v_day1_act_proctors + 1; END IF;
            END IF;
        END LOOP;
    END IF;

    -- Peak concurrent distinct students across overlapping sessions on same day
    SELECT COALESCE(max(win_sum), 0)::int
    INTO v_peak_concurrent_req
    FROM (
        SELECT es1.sesi_id, count(DISTINCT ep2.id_siswa)::int AS win_sum
        FROM public.exam_sessions es1
        JOIN public.exam_sessions es2 ON es2.tanggal = es1.tanggal
          AND es2.archived_at IS NULL AND es2.period_id = v_period_id AND es2.status <> 'NONAKTIF'
          AND (es2.sesi_id = es1.sesi_id OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai))
        JOIN public.exam_participants ep2 ON ep2.sesi_id = es2.sesi_id
          AND ep2.archived_at IS NULL AND ep2.status = 'AKTIF'
          AND upper(btrim(COALESCE(ep2.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        WHERE es1.archived_at IS NULL AND es1.period_id = v_period_id AND es1.status <> 'NONAKTIF'
        GROUP BY es1.sesi_id
    ) w;

    -- Genuine Proctor Overlapping Conflicts Across DIFFERENT Physical Rooms
    FOR v_tmp_rec IN
        SELECT
            psa1.id_pengawas,
            pc.nama AS proctor_name,
            es1.sesi_id,
            es1.kode_sesi,
            es1.nama_sesi,
            es1.tanggal AS exam_date,
            psa1.ruang_id AS ruang_1,
            psa2.ruang_id AS ruang_2
        FROM public.proctor_session_assignments psa1
        JOIN public.exam_sessions es1 ON es1.sesi_id = psa1.sesi_id AND es1.archived_at IS NULL
        JOIN public.proctor_session_assignments psa2 ON psa2.id_pengawas = psa1.id_pengawas
          AND psa2.archived_at IS NULL AND psa2.status = 'AKTIF' AND psa1.id < psa2.id
        JOIN public.exam_sessions es2 ON es2.sesi_id = psa2.sesi_id AND es2.archived_at IS NULL
        LEFT JOIN public.proctors pc ON pc.id_pengawas = psa1.id_pengawas
        WHERE es1.period_id = v_period_id AND es2.period_id = v_period_id
          AND psa1.archived_at IS NULL AND psa1.status = 'AKTIF'
          AND es1.tanggal = es2.tanggal
          AND (es1.sesi_id = es2.sesi_id OR (es1.jam_mulai < es2.jam_selesai AND es2.jam_mulai < es1.jam_selesai))
          AND NOT public.are_rooms_in_same_physical_room(psa1.ruang_id, psa2.ruang_id)
    LOOP
        v_schedule_conflicts := v_schedule_conflicts + 1;
        v_issues := v_issues || jsonb_build_array(
            jsonb_build_object(
                'issue_id', 'CONFLICT-PROC-' || v_tmp_rec.id_pengawas || '-' || v_tmp_rec.sesi_id,
                'issue_type', 'PROCTOR_SCHEDULE_CONFLICT',
                'severity', 'BLOCKER',
                'scope', CASE WHEN v_tmp_rec.exam_date = v_first_day_date THEN 'DAY_1' ELSE 'PERIOD' END,
                'exam_date', v_tmp_rec.exam_date::text,
                'is_first_day', (v_tmp_rec.exam_date = v_first_day_date),
                'sesi_id', v_tmp_rec.sesi_id,
                'nama_sesi', v_tmp_rec.nama_sesi,
                'ruang_id', v_tmp_rec.ruang_1,
                'expected_count', 1,
                'actual_count', 2,
                'missing_count', 0,
                'message_id', format('Konflik jadwal pengawas %s pada %s di dua ruang fisik berbeda (%s & %s).', COALESCE(v_tmp_rec.proctor_name, v_tmp_rec.id_pengawas), v_tmp_rec.nama_sesi, v_tmp_rec.ruang_1, v_tmp_rec.ruang_2),
                'route', '/admin/penugasan-pengawas',
                'filters', jsonb_build_object('tanggal', v_tmp_rec.exam_date::text, 'sesi', v_tmp_rec.sesi_id)
            )
        );
    END LOOP;

    -- Proctor readiness summary
    SELECT
        count(DISTINCT psa.id_pengawas)::int,
        count(DISTINCT psa.id_pengawas) FILTER (
            WHERE pc.status = 'AKTIF' AND pc.is_proctor = TRUE AND pc.credential_state <> 'LOCKED'
              AND pc.auth_user_id IS NOT NULL AND ur.active = TRUE
        )::int
    INTO v_req_proctors_count, v_ready_proctors_count
    FROM public.proctor_session_assignments psa
    JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id AND es.archived_at IS NULL
    LEFT JOIN public.proctors pc ON pc.id_pengawas = psa.id_pengawas
    LEFT JOIN public.user_roles ur ON ur.user_id = pc.auth_user_id
    WHERE es.period_id = v_period_id AND psa.archived_at IS NULL AND psa.status = 'AKTIF';

    -- Rombel Breakdown (with placement group & physical room metadata)
    WITH rombel_base AS (
        SELECT
            eer.grade,
            eer.rombel,
            sum(eer.expected_student_count)::int AS expected_participants,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count))::int AS actual_participants,
            sum(eer.expected_student_count) FILTER (WHERE eer.is_first_day OR eer.exam_date = v_first_day_date)::int AS day1_expected,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel
                  AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count)) FILTER (WHERE eer.is_first_day OR eer.exam_date = v_first_day_date)::int AS day1_actual
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
        GROUP BY eer.grade, eer.rombel
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'grade', rb.grade,
            'rombel', rb.rombel,
            'expected_students', COALESCE((SELECT count(*)::int FROM public.students st WHERE st.kelas = rb.rombel AND st.status = 'AKTIF'), 0),
            'active_accounts', COALESCE((SELECT count(*)::int FROM public.students st JOIN public.user_roles ur ON ur.user_id = st.auth_user_id WHERE st.kelas = rb.rombel AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED' AND ur.active = TRUE AND ur.must_change_password = FALSE), 0),
            'placement_groups', COALESCE((
                SELECT jsonb_agg(DISTINCT ep.ruang_id ORDER BY ep.ruang_id)
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND st.kelas = rb.rombel
            ), '[]'::jsonb),
            'physical_rooms', COALESCE((
                SELECT jsonb_agg(DISTINCT pr.nama_ruang_fisik ORDER BY pr.nama_ruang_fisik)
                FROM public.exam_participants ep
                JOIN public.students st ON st.id_siswa = ep.id_siswa
                JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND st.kelas = rb.rombel
            ), '[]'::jsonb),
            'expected_participants', rb.expected_participants,
            'actual_participants', rb.actual_participants,
            'missing_participants', GREATEST(0, rb.expected_participants - rb.actual_participants),
            'first_day_expected', COALESCE(rb.day1_expected, 0),
            'first_day_actual', COALESCE(rb.day1_actual, 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
            ),
            'completion_pct', CASE
                WHEN rb.expected_participants <= 0 THEN 0
                WHEN rb.actual_participants < rb.expected_participants THEN LEAST(99, floor((rb.actual_participants::numeric / rb.expected_participants::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 99
                ELSE 100
            END,
            'status', CASE
                WHEN rb.expected_participants <= 0 THEN 'NOT_VERIFIED'
                WHEN rb.actual_participants >= rb.expected_participants AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'rombel' = rb.rombel OR COALESCE(iss->>'rombel', '') LIKE '%' || rb.rombel || '%')
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END
        )
        ORDER BY CASE rb.grade WHEN 'X' THEN 1 WHEN 'XI' THEN 2 WHEN 'XII' THEN 3 ELSE 4 END, rb.rombel
    ), '[]'::jsonb)
    INTO v_by_rombel
    FROM rombel_base rb;

    -- Grade Breakdown
    FOR v_grade_val IN
        SELECT g
        FROM (
            SELECT DISTINCT (r->>'grade') AS g FROM jsonb_array_elements(v_by_rombel) AS r
            UNION
            SELECT DISTINCT epk.grade AS g FROM public.expected_package_requirements epk WHERE epk.period_id = v_period_id AND epk.status = 'AKTIF'
            UNION
            SELECT DISTINCT qp.grade AS g FROM public.question_packages qp WHERE qp.period_id = v_period_id AND qp.archived_at IS NULL AND NULLIF(btrim(COALESCE(qp.grade, '')), '') IS NOT NULL
        ) all_grades
        WHERE NULLIF(btrim(COALESCE(g, '')), '') IS NOT NULL
        ORDER BY CASE g WHEN 'X' THEN 1 WHEN 'XI' THEN 2 WHEN 'XII' THEN 3 ELSE 4 END, g
    LOOP
        SELECT COALESCE(sum((r->>'expected_participants')::int), 0), COALESCE(sum((r->>'actual_participants')::int), 0)
        INTO v_expected_num, v_actual_num
        FROM jsonb_array_elements(v_by_rombel) AS r
        WHERE r->>'grade' = v_grade_val;

        SELECT jsonb_build_object(
            'grade', v_grade_val,
            'expected_students', COALESCE((SELECT count(*)::int FROM public.students st WHERE split_part(st.kelas, '/', 1) = v_grade_val AND st.status = 'AKTIF'), 0),
            'expected_participants', v_expected_num,
            'actual_participants', v_actual_num,
            'missing_participants', GREATEST(0, v_expected_num - v_actual_num),
            'expected_packages', (SELECT count(*)::int FROM public.expected_package_requirements epr WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val),
            'actual_packages', (
                SELECT count(*)::int FROM public.expected_package_requirements epr JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
                WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF' AND epr.grade = v_grade_val AND qp.archived_at IS NULL AND qp.status = 'AKTIF'
            ),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
            ),
            'completion_pct', CASE
                WHEN v_expected_num <= 0 THEN 0
                WHEN v_actual_num < v_expected_num THEN LEAST(99, floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int)
                WHEN EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 99
                ELSE 100
            END,
            'is_fully_ready', (
                v_expected_num > 0 AND v_actual_num >= v_expected_num AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                )
            ),
            'status', CASE
                WHEN v_expected_num <= 0 THEN 'NOT_VERIFIED'
                WHEN v_actual_num >= v_expected_num AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND (iss->>'grade' = v_grade_val OR COALESCE(iss->>'grade', '') ~ ('(^|,)' || v_grade_val || '(,|$)'))
                ) THEN 'READY'
                ELSE 'INCOMPLETE'
            END,
            'rombels', (SELECT COALESCE(jsonb_agg(r), '[]'::jsonb) FROM jsonb_array_elements(v_by_rombel) AS r WHERE r->>'grade' = v_grade_val)
        )
        INTO v_grade_json;

        v_by_grade := v_by_grade || jsonb_build_array(v_grade_json);
    END LOOP;

    -- Session & Date Breakdowns
    WITH sess_agg AS (
        SELECT
            eer.sesi_id,
            min(eer.kode_sesi) AS kode_sesi,
            min(eer.exam_date) AS exam_date,
            bool_or(eer.is_first_day OR eer.exam_date = v_first_day_date) AS is_first_day,
            sum(eer.expected_student_count)::int AS expected_participants,
            sum(LEAST((
                SELECT count(DISTINCT ep.id_siswa)::int
                FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                WHERE ep.sesi_id = eer.sesi_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                  AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                  AND st.status = 'AKTIF' AND st.kelas = eer.rombel AND rm.archived_at IS NULL AND rm.status = 'AKTIF'
                  AND ep.paket_id = ANY(eer.expected_paket_ids)
            ), eer.expected_student_count))::int AS actual_participants
        FROM public.expected_exam_requirements eer
        WHERE eer.period_id = v_period_id AND eer.status = 'AKTIF'
        GROUP BY eer.sesi_id
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'sesi_id', sa.sesi_id,
            'kode_sesi', sa.kode_sesi,
            'nama_sesi', COALESCE(es.nama_sesi, sa.kode_sesi),
            'exam_date', sa.exam_date::text,
            'is_first_day', sa.is_first_day,
            'jam_mulai', substring(COALESCE(es.jam_mulai::text, '00:00:00') FROM 1 FOR 5),
            'jam_selesai', substring(COALESCE(es.jam_selesai::text, '00:00:00') FROM 1 FOR 5),
            'status', COALESCE(es.status, 'MISSING'),
            'has_valid_token', (btrim(COALESCE(es.token, '')) <> ''),
            'expected_participants', sa.expected_participants,
            'actual_participants', sa.actual_participants,
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id),
            'is_fully_ready', (
                sa.expected_participants > 0 AND sa.actual_participants >= sa.expected_participants
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'sesi_id' = sa.sesi_id)
            )
        )
        ORDER BY sa.exam_date, substring(COALESCE(es.jam_mulai::text, '00:00:00') FROM 1 FOR 5), sa.sesi_id
    ), '[]'::jsonb)
    INTO v_by_session
    FROM sess_agg sa
    LEFT JOIN public.exam_sessions es ON es.sesi_id = sa.sesi_id AND es.archived_at IS NULL;

    WITH date_agg AS (
        SELECT (s->>'exam_date')::date AS exam_date, count(*)::int AS sessions_count,
               sum((s->>'expected_participants')::int)::int AS expected_participants,
               sum((s->>'actual_participants')::int)::int AS actual_participants
        FROM jsonb_array_elements(v_by_session) AS s
        GROUP BY (s->>'exam_date')::date
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'exam_date', da.exam_date::text,
            'is_first_day', (da.exam_date = v_first_day_date),
            'sessions_count', da.sessions_count,
            'expected_participants', da.expected_participants,
            'actual_participants', da.actual_participants,
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text),
            'is_fully_ready', (
                da.expected_participants > 0 AND da.actual_participants >= da.expected_participants
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND iss->>'exam_date' = da.exam_date::text)
            )
        )
        ORDER BY da.exam_date
    ), '[]'::jsonb)
    INTO v_by_date
    FROM date_agg da;

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'subject', sub.mapel,
            'grades', sub.grades,
            'expected_packages', sub.expected_packages,
            'actual_packages', sub.actual_packages,
            'blocker_count', (SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND upper(COALESCE(iss->>'subject', '')) = upper(sub.mapel)),
            'status', CASE WHEN sub.actual_packages >= sub.expected_packages THEN 'READY' ELSE 'INCOMPLETE' END
        )
        ORDER BY sub.mapel
    ), '[]'::jsonb)
    INTO v_by_subject
    FROM (
        SELECT upper(btrim(epr.mapel)) AS mapel, array_agg(DISTINCT epr.grade ORDER BY epr.grade) AS grades,
               count(*)::int AS expected_packages,
               count(*) FILTER (WHERE qp.paket_id IS NOT NULL AND qp.archived_at IS NULL AND qp.status = 'AKTIF')::int AS actual_packages
        FROM public.expected_package_requirements epr
        LEFT JOIN public.question_packages qp ON qp.paket_id = epr.paket_id
        WHERE epr.period_id = v_period_id AND epr.status = 'AKTIF'
        GROUP BY upper(btrim(epr.mapel))
    ) sub;

    -- Physical Room Summary (12 physical rooms)
    IF v_use_physical_rooms THEN
        WITH phys_stats AS (
            SELECT
                ps->>'physical_room_id' AS physical_room_id,
                max((ps->>'required_seats')::int)::int AS peak_concurrent_seats,
                max((ps->>'allocated_seats')::int)::int AS peak_allocated_seats,
                sum((ps->>'required_seats')::int)::int AS cumulative_placements,
                count(*) FILTER (WHERE (ps->>'required_seats')::int > 0)::int AS active_sessions_used,
                count(*) FILTER (WHERE (ps->>'required_seats')::int = 0)::int AS unused_sessions_count,
                bool_or((ps->>'allocation_mode') = 'MANUAL') AS has_manual_allocation,
                count(*) FILTER (WHERE COALESCE((ps->>'is_overcapacity')::boolean, FALSE))::int AS overcapacity_slots
            FROM jsonb_array_elements(v_phys_session_slots) AS ps
            GROUP BY ps->>'physical_room_id'
        )
        SELECT COALESCE(jsonb_agg(
            jsonb_build_object(
                'physical_room_id', pr.physical_room_id,
                'room_number', pr.room_number,
                'kode_ruang_fisik', pr.kode_ruang_fisik,
                'nama_ruang_fisik', pr.nama_ruang_fisik,
                'kapasitas_fisik', pr.kapasitas_fisik,
                'kapasitas_status', pr.kapasitas_status,
                'status', pr.status,
                'group_a_ruang_id', pr.group_a_ruang_id,
                'group_a_kode', COALESCE(ra.kode_ruang, pr.group_a_ruang_id),
                'group_a_nama', COALESCE(ra.nama_ruang, pr.group_a_ruang_id),
                'group_a_rombels', COALESCE((
                    SELECT jsonb_agg(DISTINCT st.kelas ORDER BY st.kelas)
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_a_ruang_id
                ), '[]'::jsonb),
                'group_a_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_a_ruang_id
                ), 0),
                'group_b_ruang_id', pr.group_b_ruang_id,
                'group_b_kode', COALESCE(rb.kode_ruang, pr.group_b_ruang_id),
                'group_b_nama', COALESCE(rb.nama_ruang, pr.group_b_ruang_id),
                'group_b_rombels', COALESCE((
                    SELECT jsonb_agg(DISTINCT st.kelas ORDER BY st.kelas)
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_b_ruang_id
                ), '[]'::jsonb),
                'group_b_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = pr.group_b_ruang_id
                ), 0),
                'unique_students', COALESCE((
                    SELECT count(DISTINCT ep.id_siswa)::int
                    FROM public.exam_participants ep
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                ), 0),
                'grades', COALESCE((
                    SELECT jsonb_agg(DISTINCT split_part(st.kelas, '/', 1) ORDER BY split_part(st.kelas, '/', 1))
                    FROM public.exam_participants ep JOIN public.students st ON st.id_siswa = ep.id_siswa
                    WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF'
                      AND ep.ruang_id IN (pr.group_a_ruang_id, pr.group_b_ruang_id)
                ), '[]'::jsonb),
                'peak_concurrent_seats', COALESCE(pst.peak_concurrent_seats, 0),
                'peak_allocated_seats', COALESCE(pst.peak_allocated_seats, 0),
                'min_remaining_physical_seats', GREATEST(0, pr.kapasitas_fisik - COALESCE(pst.peak_concurrent_seats, 0)),
                'cumulative_placements', COALESCE(pst.cumulative_placements, 0),
                'active_sessions_used', COALESCE(pst.active_sessions_used, 0),
                'unused_sessions_count', COALESCE(pst.unused_sessions_count, 0),
                'has_manual_allocation', COALESCE(pst.has_manual_allocation, FALSE),
                'overcapacity_slots', COALESCE(pst.overcapacity_slots, 0),
                'blocker_count', (
                    SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                    WHERE iss->>'severity' = 'BLOCKER' AND iss->>'physical_room_id' = pr.physical_room_id
                )
            )
            ORDER BY pr.room_number, pr.physical_room_id
        ), '[]'::jsonb)
        INTO v_by_physical_room
        FROM public.physical_rooms pr
        LEFT JOIN public.rooms ra ON ra.ruang_id = pr.group_a_ruang_id
        LEFT JOIN public.rooms rb ON rb.ruang_id = pr.group_b_ruang_id
        LEFT JOIN phys_stats pst ON pst.physical_room_id = pr.physical_room_id
        WHERE pr.period_id = v_period_id AND pr.archived_at IS NULL;
    END IF;

    -- Placement group summary (24 groups, kept compatible with by_room)
    WITH room_stats AS (
        SELECT
            rs->>'ruang_id' AS ruang_id,
            max((rs->>'required_seats')::int)::int AS peak_required_seats,
            max((rs->>'allocated_seats')::int)::int AS peak_allocated_seats,
            max((rs->>'concurrent_window_seats')::int)::int AS peak_concurrent_seats,
            sum((rs->>'required_seats')::int)::int AS cumulative_placements,
            count(*) FILTER (WHERE (rs->>'required_seats')::int > 0)::int AS active_sessions_used,
            bool_or((rs->>'allocation_mode') = 'MANUAL') AS has_manual_allocation,
            count(*) FILTER (WHERE COALESCE((rs->>'is_overcapacity')::boolean, FALSE))::int AS overcapacity_slots
        FROM jsonb_array_elements(v_room_session_slots) AS rs
        GROUP BY rs->>'ruang_id'
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'ruang_id', rm.ruang_id,
            'kode_ruang', COALESCE(rm.kode_ruang, rm.ruang_id),
            'nama_ruang', rm.nama_ruang,
            'physical_room_id', rm.physical_room_id,
            'nama_ruang_fisik', pr.nama_ruang_fisik,
            'group_slot', rm.group_slot,
            'primary_rombel', rm.primary_rombel,
            'primary_grade', rm.primary_grade,
            'kapasitas', rm.kapasitas,
            'physical_capacity', COALESCE(pr.kapasitas_fisik, rm.kapasitas),
            'status', CASE WHEN COALESCE(rst.active_sessions_used, 0) = 0 AND rm.status = 'AKTIF' THEN 'NOT_APPLICABLE' ELSE rm.status END,
            'unique_students', COALESCE((
                SELECT count(DISTINCT ep.id_siswa)::int FROM public.exam_participants ep
                WHERE ep.period_id = v_period_id AND ep.archived_at IS NULL AND ep.status = 'AKTIF' AND ep.ruang_id = rm.ruang_id
            ), 0),
            'peak_required_seats', COALESCE(rst.peak_required_seats, 0),
            'peak_allocated_seats', COALESCE(rst.peak_allocated_seats, 0),
            'peak_concurrent_seats', COALESCE(rst.peak_concurrent_seats, 0),
            'min_remaining_physical_seats', GREATEST(0, COALESCE(pr.kapasitas_fisik, rm.kapasitas) - COALESCE(rst.peak_concurrent_seats, 0)),
            'cumulative_placements', COALESCE(rst.cumulative_placements, 0),
            'active_sessions_used', COALESCE(rst.active_sessions_used, 0),
            'has_manual_allocation', COALESCE(rst.has_manual_allocation, FALSE),
            'overcapacity_slots', COALESCE(rst.overcapacity_slots, 0),
            'blocker_count', (
                SELECT count(*)::int FROM jsonb_array_elements(v_issues) AS iss
                WHERE iss->>'severity' = 'BLOCKER'
                  AND (iss->>'ruang_id' = rm.ruang_id OR (rm.physical_room_id IS NOT NULL AND iss->>'physical_room_id' = rm.physical_room_id))
            )
        )
        ORDER BY substring(COALESCE(rm.kode_ruang, rm.ruang_id) from '[0-9]+')::int NULLS LAST, rm.ruang_id
    ), '[]'::jsonb)
    INTO v_by_room
    FROM public.rooms rm
    LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id AND pr.archived_at IS NULL
    LEFT JOIN room_stats rst ON rst.ruang_id = rm.ruang_id
    WHERE rm.archived_at IS NULL AND COALESCE(rm.period_id, v_period_id) = v_period_id;

    v_by_placement_group := v_by_room;

    -- Overall & First-Day Percentages
    SELECT count(*)::int INTO v_blocker_count
    FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER';

    SELECT count(*)::int INTO v_day1_blockers
    FROM jsonb_array_elements(v_issues) AS iss WHERE iss->>'severity' = 'BLOCKER' AND COALESCE((iss->>'is_first_day')::boolean, FALSE) = TRUE;

    v_expected_num := v_expected_participants + v_expected_packages + v_expected_sessions + v_expected_proctor_slots + v_total_students_active;
    v_actual_num := v_actual_participants + v_actual_packages + v_actual_sessions + v_actual_proctor_slots + v_ready_students_auth;

    IF v_expected_num <= 0 THEN
        v_overall_pct := 0;
        v_overall_status := 'NOT_VERIFIED';
    ELSE
        v_raw_pct := floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int;
        IF v_blocker_count > 0 OR v_actual_num < v_expected_num THEN
            v_overall_pct := LEAST(99, GREATEST(0, v_raw_pct));
            v_overall_status := CASE WHEN v_capacity_violations > 0 OR v_schedule_conflicts > 0 THEN 'BLOCKED' ELSE 'INCOMPLETE' END;
        ELSE
            v_overall_pct := 100;
            v_overall_status := 'READY';
        END IF;
    END IF;

    v_expected_num := v_day1_exp_parts + v_day1_exp_pkgs + v_day1_exp_sessions + v_day1_exp_proctors;
    v_actual_num := v_day1_act_parts + v_day1_act_pkgs + v_day1_act_sessions + v_day1_act_proctors;

    IF v_expected_num <= 0 THEN
        v_day1_pct := 0;
        v_day1_status := 'NOT_VERIFIED';
    ELSE
        v_raw_pct := floor((v_actual_num::numeric / v_expected_num::numeric) * 100)::int;
        IF v_day1_blockers > 0 OR v_actual_num < v_expected_num THEN
            v_day1_pct := LEAST(99, GREATEST(0, v_raw_pct));
            v_day1_status := 'INCOMPLETE';
        ELSE
            v_day1_pct := 100;
            v_day1_status := 'READY';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'available', TRUE,
        'period', jsonb_build_object(
            'period_id', v_period_id,
            'nama_periode', COALESCE(v_period_row.nama_periode, v_period_id),
            'academic_year', COALESCE(v_period_row.academic_year, ''),
            'semester', COALESCE(v_period_row.semester, 'GANJIL'),
            'exam_type', COALESCE(v_period_row.exam_type, 'ASAS')
        ),
        'methodology', format('Evaluasi kesiapan memisahkan %s ruang fisik, %s kelompok penempatan, %s rombel, penugasan pengawas ruang fisik, dan kapasitas operasional per sesi.', v_physical_rooms_count, v_placement_groups_count, v_rombel_count),
        'overall', jsonb_build_object(
            'status', v_overall_status,
            'completion_pct', v_overall_pct,
            'is_fully_ready', (v_blocker_count = 0 AND v_expected_participants > 0 AND v_actual_participants >= v_expected_participants),
            'blocker_count', v_blocker_count,
            'expected_participants', v_expected_participants,
            'actual_participants', v_actual_participants,
            'expected_packages', v_expected_packages,
            'actual_packages', v_actual_packages,
            'expected_sessions', v_expected_sessions,
            'actual_sessions', v_actual_sessions,
            'expected_proctor_slots', v_expected_proctor_slots,
            'actual_proctor_slots', v_actual_proctor_slots,
            'expected_physical_room_slots', v_expected_proctor_slots,
            'actual_physical_room_slots', v_actual_proctor_slots,
            'unused_physical_room_slots', v_unused_phys_slots,
            'total_proctor_assignment_records', v_total_proctor_records,
            'expected_accounts', v_total_students_active,
            'actual_accounts', v_ready_students_auth,
            'expected_proctors', v_req_proctors_count,
            'ready_proctors', v_ready_proctors_count,
            'physical_rooms_count', v_physical_rooms_count,
            'placement_groups_count', v_placement_groups_count,
            'rombel_count', v_rombel_count,
            'unique_students_placed', v_unique_placed_students,
            'capacity_violations', v_capacity_violations,
            'schedule_conflicts', v_schedule_conflicts,
            'pending_activation_accounts', v_pending_students_auth,
            'total_physical_capacity', v_total_physical_cap,
            'total_cumulative_placements', v_total_cum_placements,
            'peak_concurrent_required_seats', v_peak_concurrent_req
        ),
        'first_day', jsonb_build_object(
            'exam_date', v_first_day_date::text,
            'status', v_day1_status,
            'completion_pct', v_day1_pct,
            'is_fully_ready', (v_day1_blockers = 0 AND v_day1_exp_parts > 0 AND v_day1_act_parts >= v_day1_exp_parts),
            'blocker_count', v_day1_blockers,
            'expected_participants', v_day1_exp_parts,
            'actual_participants', v_day1_act_parts,
            'expected_sessions', v_day1_exp_sessions,
            'actual_sessions', v_day1_act_sessions,
            'expected_packages', v_day1_exp_pkgs,
            'actual_packages', v_day1_act_pkgs,
            'expected_proctor_slots', v_day1_exp_proctors,
            'actual_proctor_slots', v_day1_act_proctors,
            'sessions', (
                SELECT COALESCE(jsonb_agg(s), '[]'::jsonb)
                FROM jsonb_array_elements(v_by_session) AS s
                WHERE COALESCE((s->>'is_first_day')::boolean, FALSE) = TRUE
            )
        ),
        'by_grade', v_by_grade,
        'by_rombel', v_by_rombel,
        'by_date', v_by_date,
        'by_session', v_by_session,
        'by_subject', v_by_subject,
        'by_physical_room', v_by_physical_room,
        'by_placement_group', v_by_placement_group,
        'by_room', v_by_room,
        'room_session_slots', v_room_session_slots,
        'physical_room_session_slots', v_phys_session_slots,
        'issues', v_issues
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_exam_readiness(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_readiness(TEXT) TO authenticated;
