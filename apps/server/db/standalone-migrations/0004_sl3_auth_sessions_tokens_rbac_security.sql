-- MAS V4 / MlatiGrade — SL3 Standalone Authentication, Single Active Session, Refresh Rotation, Revocation & RBAC
-- Append-only standalone migration (seq_no = 24), executed STRICTLY as `mas_migrator`.
-- Preserves all historical steps 01..23 intact and satisfies all SL2 security/RLS/privilege invariants:
--   * Every SECURITY DEFINER function in schema `auth` is owned by `mas_migrator` and pins
--     `SET search_path = pg_catalog, public, pg_temp`.
--   * ZERO new functions in `public`; the 4 internal SECURITY DEFINER auth RPCs live in `auth.*`
--     and grant EXECUTE ONLY to `mas_app_runtime` (revoked from PUBLIC, anon, authenticated, mas_maintenance).
--   * All `auth.*` tables enforce RLS default-deny for `authenticated`/`anon` and revoke direct DML.
--   * Enforces global Single Active Session uniqueness invariant via partial unique index.

DO $$
DECLARE
    v_ver_num INT := current_setting('server_version_num')::int;
    v_db_name TEXT := current_database();
BEGIN
    IF v_ver_num < 160000 OR v_ver_num >= 170000 THEN
        RAISE EXCEPTION 'SL3_ISOLATION_VIOLATION: PostgreSQL 16 required, found server_version_num=%', v_ver_num;
    END IF;

    IF to_regclass('mas_meta.environment_identity') IS NULL THEN
        RAISE EXCEPTION 'SL3_BOOTSTRAP_VIOLATION: mas_meta.environment_identity missing on "%"', v_db_name;
    END IF;
END $$;

-- 1. Extend `auth.users` with standalone credential & revocation metadata (ZERO plaintext secrets)
ALTER TABLE auth.users
    ADD COLUMN IF NOT EXISTS password_hash TEXT,
    ADD COLUMN IF NOT EXISTS password_algo TEXT NOT NULL DEFAULT 'argon2id',
    ADD COLUMN IF NOT EXISTS password_updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auth_version BIGINT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS account_env TEXT NOT NULL DEFAULT 'OFFICIAL',
    ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'auth.users'::regclass
          AND conname = 'auth_users_password_algo_check'
    ) THEN
        ALTER TABLE auth.users
            ADD CONSTRAINT auth_users_password_algo_check
            CHECK (password_algo IN ('argon2id', 'scrypt', 'pending_reset'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'auth.users'::regclass
          AND conname = 'auth_users_auth_version_check'
    ) THEN
        ALTER TABLE auth.users
            ADD CONSTRAINT auth_users_auth_version_check
            CHECK (auth_version >= 1);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'auth.users'::regclass
          AND conname = 'auth_users_account_env_check'
    ) THEN
        ALTER TABLE auth.users
            ADD CONSTRAINT auth_users_account_env_check
            CHECK (account_env IN ('OFFICIAL', 'SIMULATION'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_auth_users_lower_email
    ON auth.users (lower(btrim(email)))
    WHERE email IS NOT NULL;

-- Protect `auth.users.password_hash` even against `mas_maintenance` table reads
REVOKE ALL ON TABLE auth.users FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT (
    id, email, email_verified, profile,
    password_algo, password_updated_at, auth_version, account_env, disabled_at,
    created_at, updated_at
) ON TABLE auth.users TO mas_maintenance;

-- 2. Global Single Active Session table (`auth.sessions`)
CREATE TABLE IF NOT EXISTS auth.sessions (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    session_family_id      UUID NOT NULL DEFAULT gen_random_uuid(),
    session_version        INT NOT NULL DEFAULT 1 CHECK (session_version >= 1),
    account_env            TEXT NOT NULL DEFAULT 'OFFICIAL' CHECK (account_env IN ('OFFICIAL', 'SIMULATION')),
    app_role               TEXT NOT NULL CHECK (app_role IN ('ADMIN', 'GURU', 'PENGAWAS', 'SISWA')),
    client_type            TEXT NOT NULL CHECK (
        client_type IN ('WEB_BROWSER', 'PWA', 'ANDROID_APP', 'IOS_APP', 'WINDOWS_APP', 'MACOS_APP', 'API_CLIENT')
    ),
    device_id              TEXT NOT NULL CHECK (btrim(device_id) <> '' AND length(device_id) <= 128),
    device_label           TEXT,
    ip_address             TEXT,
    status                 TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
        status IN ('ACTIVE', 'LOGGED_OUT', 'REVOKED', 'EXPIRED', 'TRANSFERRED_FENCED', 'REPLAY_REVOKED')
    ),
    fenced_at              TIMESTAMPTZ,
    replaced_by_session_id UUID REFERENCES auth.sessions(id) ON DELETE SET NULL,
    transfer_reason        TEXT,
    transfer_actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    last_reauth_at         TIMESTAMPTZ,
    last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at             TIMESTAMPTZ NOT NULL,
    revoked_at             TIMESTAMPTZ,
    revoked_reason         TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- DB-backed invariant: at most ONE active session globally per account across ALL client categories
CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_sessions_single_active_per_user
    ON auth.sessions (user_id)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_status
    ON auth.sessions (user_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_family
    ON auth.sessions (session_family_id);

-- 3. Deterministic SHA-256 refresh tokens (`auth.refresh_tokens`)
CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id              UUID NOT NULL REFERENCES auth.sessions(id) ON DELETE CASCADE,
    session_family_id       UUID NOT NULL,
    user_id                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    token_hash              TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    generation              INT NOT NULL CHECK (generation >= 1),
    parent_token_id         UUID REFERENCES auth.refresh_tokens(id) ON DELETE SET NULL,
    replaced_by_token_id    UUID REFERENCES auth.refresh_tokens(id) ON DELETE SET NULL,
    status                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
        status IN ('ACTIVE', 'ROTATED', 'REVOKED', 'REPLAY_REVOKED', 'EXPIRED')
    ),
    rotation_request_id_hash TEXT CHECK (rotation_request_id_hash IS NULL OR rotation_request_id_hash ~ '^[0-9a-f]{64}$'),
    rotated_at              TIMESTAMPTZ,
    recovery_used_at        TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ NOT NULL,
    revoked_at              TIMESTAMPTZ,
    revoked_reason          TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_refresh_tokens_active_per_session
    ON auth.refresh_tokens (session_id)
    WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_family
    ON auth.refresh_tokens (session_family_id, status);

-- 4. Append-only session lifecycle audit trail (`auth.session_audit_logs`)
CREATE TABLE IF NOT EXISTS auth.session_audit_logs (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type        TEXT NOT NULL CHECK (btrim(event_type) <> ''),
    user_id           UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    session_id        UUID REFERENCES auth.sessions(id) ON DELETE SET NULL,
    session_family_id UUID,
    device_id         TEXT,
    client_type       TEXT,
    ip_address        TEXT,
    actor_user_id     UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    reason            TEXT NOT NULL DEFAULT '',
    metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_session_audit_user_created
    ON auth.session_audit_logs (user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_auth_session_audit_logs_append_only ON auth.session_audit_logs;
CREATE TRIGGER trg_auth_session_audit_logs_append_only
    BEFORE UPDATE OR DELETE ON auth.session_audit_logs
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- 5. Supervised session transfer & local answer continuity records (`auth.session_transfer_records`)
CREATE TABLE IF NOT EXISTS auth.session_transfer_records (
    id                                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_user_id                       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    old_session_id                       UUID NOT NULL REFERENCES auth.sessions(id) ON DELETE RESTRICT,
    new_session_id                       UUID REFERENCES auth.sessions(id) ON DELETE SET NULL,
    authorized_by_user_id                UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    authorized_by_role                   TEXT NOT NULL CHECK (authorized_by_role IN ('ADMIN', 'PENGAWAS')),
    reason                               TEXT NOT NULL CHECK (btrim(reason) <> ''),
    exam_attempt_id                      UUID REFERENCES public.exam_attempts(id) ON DELETE SET NULL,
    old_device_id                        TEXT NOT NULL,
    new_device_id                        TEXT,
    old_device_unsynced_answer_policy    TEXT NOT NULL DEFAULT 'PRESERVE_LOCAL_FOR_SUPERVISED_RECONCILE',
    transfer_ticket_hash                 TEXT UNIQUE CHECK (transfer_ticket_hash IS NULL OR transfer_ticket_hash ~ '^[0-9a-f]{64}$'),
    transfer_ticket_expires_at           TIMESTAMPTZ,
    transfer_ticket_consumed_at          TIMESTAMPTZ,
    hold_active                          BOOLEAN NOT NULL DEFAULT TRUE,
    cancelled_by_user_id                 UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    cancelled_at                         TIMESTAMPTZ,
    cancel_reason                        TEXT,
    status                               TEXT NOT NULL DEFAULT 'FENCED_AWAITING_NEW_LOGIN' CHECK (
        status IN ('FENCED_AWAITING_NEW_LOGIN', 'COMPLETED', 'EXPIRED', 'CANCELLED')
    ),
    created_at                           TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at                         TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_transfer_hold_per_user
    ON auth.session_transfer_records (target_user_id)
    WHERE hold_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_auth_transfer_target_status
    ON auth.session_transfer_records (target_user_id, status, created_at DESC);

-- 6. Server-side idempotency ledger (`auth.action_idempotency_keys`) with request fingerprint & zero secret persistence
CREATE TABLE IF NOT EXISTS auth.action_idempotency_keys (
    idempotency_key_hash     TEXT PRIMARY KEY CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
    actor_user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    actor_session_id         UUID REFERENCES auth.sessions(id) ON DELETE SET NULL,
    action_name              TEXT NOT NULL CHECK (btrim(action_name) <> ''),
    request_fingerprint_hash TEXT NOT NULL CHECK (request_fingerprint_hash ~ '^[0-9a-f]{64}$'),
    status                   TEXT NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'COMPLETED')),
    response_status          INT NOT NULL DEFAULT 200,
    response_body            JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (
        NOT (response_body ?| ARRAY[
            'transferTicket', 'transfer_ticket', 'transfer_ticket_hash',
            'password', 'password_hash', 'initial_password', 'current_password',
            'new_password', 'reauth_password', 'accessToken', 'access_token',
            'refreshToken', 'refresh_token', 'secret'
        ])
    ),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at             TIMESTAMPTZ,
    expires_at               TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_action_idempotency_expires
    ON auth.action_idempotency_keys (expires_at);

-- 7. Recovery Console revocation synchronization feed (`auth.recovery_revocation_events`, append-only)
CREATE TABLE IF NOT EXISTS auth.recovery_revocation_events (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    target_role    TEXT NOT NULL CHECK (target_role IN ('ADMIN', 'GURU', 'PENGAWAS', 'SISWA')),
    event_type     TEXT NOT NULL CHECK (
        event_type IN ('ADMIN_PROVISIONED', 'ADMIN_DEACTIVATED', 'ADMIN_CREDENTIAL_RESET', 'ADMIN_SESSION_REVOKED')
    ),
    auth_version   BIGINT NOT NULL,
    actor_user_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_recovery_revocation_created
    ON auth.recovery_revocation_events (created_at DESC);

DROP TRIGGER IF EXISTS trg_auth_recovery_revocation_append_only ON auth.recovery_revocation_events;
CREATE TRIGGER trg_auth_recovery_revocation_append_only
    BEFORE UPDATE OR DELETE ON auth.recovery_revocation_events
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- 8. Default-deny RLS & tight privilege lock across all `auth.*` tables
ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.session_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.session_transfer_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.action_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.recovery_revocation_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_sessions_deny ON auth.sessions;
CREATE POLICY auth_sessions_deny ON auth.sessions FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS auth_refresh_tokens_deny ON auth.refresh_tokens;
CREATE POLICY auth_refresh_tokens_deny ON auth.refresh_tokens FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS auth_session_audit_logs_deny ON auth.session_audit_logs;
CREATE POLICY auth_session_audit_logs_deny ON auth.session_audit_logs FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS auth_session_transfer_records_deny ON auth.session_transfer_records;
CREATE POLICY auth_session_transfer_records_deny ON auth.session_transfer_records FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS auth_action_idempotency_keys_deny ON auth.action_idempotency_keys;
CREATE POLICY auth_action_idempotency_keys_deny ON auth.action_idempotency_keys FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

DROP POLICY IF EXISTS auth_recovery_revocation_events_deny ON auth.recovery_revocation_events;
CREATE POLICY auth_recovery_revocation_events_deny ON auth.recovery_revocation_events FOR ALL TO authenticated, anon USING (FALSE) WITH CHECK (FALSE);

REVOKE ALL ON TABLE
    auth.sessions,
    auth.refresh_tokens,
    auth.session_audit_logs,
    auth.session_transfer_records,
    auth.action_idempotency_keys,
    auth.recovery_revocation_events
FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

GRANT SELECT ON TABLE
    auth.session_audit_logs,
    auth.session_transfer_records,
    auth.recovery_revocation_events
TO mas_maintenance;

-- ============================================================================
-- 9. Internal SECURITY DEFINER RPC #1: `auth.rpc_internal_login_prepare`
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
        DELETE FROM public.auth_rate_limits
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
            IF v_eff_role = 'GURU' AND NOT v_rec.is_teacher AND v_rec.is_proctor THEN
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

-- Private transactional idempotency claim/abort/complete helpers (mas_migrator internal only; ZERO direct caller grants)
CREATE OR REPLACE FUNCTION auth.internal_claim_idempotency(
    p_actor_user_id UUID,
    p_actor_session_id UUID,
    p_action_name TEXT,
    p_key_hash TEXT,
    p_fingerprint_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now      TIMESTAMPTZ := now();
    v_row      auth.action_idempotency_keys%ROWTYPE;
    v_act_norm TEXT := upper(btrim(COALESCE(p_action_name, '')));
    v_attempt  INT;
BEGIN
    IF p_key_hash IS NULL OR btrim(p_key_hash) = '' THEN
        RETURN jsonb_build_object('claimed', FALSE, 'replay', FALSE);
    END IF;

    IF p_key_hash !~ '^[0-9a-f]{64}$'
       OR p_fingerprint_hash IS NULL
       OR p_fingerprint_hash !~ '^[0-9a-f]{64}$'
       OR p_actor_user_id IS NULL
       OR p_actor_session_id IS NULL
       OR v_act_norm = '' THEN
        RETURN jsonb_build_object('claimed', FALSE, 'conflict', TRUE, 'code', 'INPUT_INVALID');
    END IF;

    DELETE FROM auth.action_idempotency_keys
    WHERE idempotency_key_hash = p_key_hash
      AND expires_at <= v_now;

    FOR v_attempt IN 1..5 LOOP
        INSERT INTO auth.action_idempotency_keys (
            idempotency_key_hash, actor_user_id, actor_session_id, action_name,
            request_fingerprint_hash, status, response_status, response_body, expires_at
        ) VALUES (
            p_key_hash, p_actor_user_id, p_actor_session_id, v_act_norm,
            p_fingerprint_hash, 'RESERVED', 200, '{}'::jsonb, v_now + interval '24 hours'
        )
        ON CONFLICT (idempotency_key_hash) DO NOTHING
        RETURNING * INTO v_row;

        IF FOUND THEN
            RETURN jsonb_build_object('claimed', TRUE, 'replay', FALSE);
        END IF;

        SELECT * INTO v_row
        FROM auth.action_idempotency_keys
        WHERE idempotency_key_hash = p_key_hash
        FOR UPDATE;

        IF NOT FOUND THEN
            CONTINUE;
        END IF;

        IF v_row.expires_at <= v_now THEN
            DELETE FROM auth.action_idempotency_keys
            WHERE idempotency_key_hash = v_row.idempotency_key_hash;
            CONTINUE;
        END IF;

        -- Validate actor, session, action, and request fingerprint for EVERY existing row (RESERVED & COMPLETED)
        IF v_row.actor_user_id IS DISTINCT FROM p_actor_user_id
           OR v_row.actor_session_id IS DISTINCT FROM p_actor_session_id
           OR v_row.action_name IS DISTINCT FROM v_act_norm
           OR v_row.request_fingerprint_hash IS DISTINCT FROM p_fingerprint_hash THEN
            RETURN jsonb_build_object('claimed', FALSE, 'conflict', TRUE, 'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT');
        END IF;

        IF v_row.status = 'COMPLETED' THEN
            RETURN jsonb_build_object(
                'claimed', FALSE,
                'replay', TRUE,
                'response_status', v_row.response_status,
                'response_body', v_row.response_body
            );
        END IF;

        -- Existing RESERVED record with matching parameters must NOT be blindly reclaimed or replayed
        RETURN jsonb_build_object('claimed', FALSE, 'conflict', TRUE, 'code', 'IDEMPOTENCY_RESERVATION_IN_PROGRESS');
    END LOOP;

    RETURN jsonb_build_object('claimed', FALSE, 'conflict', TRUE, 'code', 'IDEMPOTENCY_RESERVATION_IN_PROGRESS');
END;
$$;

CREATE OR REPLACE FUNCTION auth.internal_abort_idempotency(
    p_actor_user_id UUID,
    p_actor_session_id UUID,
    p_action_name TEXT,
    p_key_hash TEXT,
    p_fingerprint_hash TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF p_key_hash IS NULL OR btrim(p_key_hash) = '' THEN
        RETURN;
    END IF;

    DELETE FROM auth.action_idempotency_keys
    WHERE idempotency_key_hash = p_key_hash
      AND actor_user_id = p_actor_user_id
      AND actor_session_id IS NOT DISTINCT FROM p_actor_session_id
      AND action_name = upper(btrim(COALESCE(p_action_name, '')))
      AND request_fingerprint_hash = p_fingerprint_hash
      AND status = 'RESERVED';
END;
$$;

CREATE OR REPLACE FUNCTION auth.internal_complete_idempotency(
    p_actor_user_id UUID,
    p_actor_session_id UUID,
    p_action_name TEXT,
    p_key_hash TEXT,
    p_fingerprint_hash TEXT,
    p_status INT,
    p_body JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_sanitized JSONB;
BEGIN
    IF p_key_hash IS NULL OR btrim(p_key_hash) = '' THEN
        RETURN;
    END IF;

    v_sanitized := COALESCE(p_body, '{}'::jsonb) - ARRAY[
        'transferTicket', 'transfer_ticket', 'transfer_ticket_hash',
        'password', 'password_hash', 'initial_password', 'current_password',
        'new_password', 'reauth_password', 'accessToken', 'access_token',
        'refreshToken', 'refresh_token', 'secret', 'ok'
    ];

    UPDATE auth.action_idempotency_keys
    SET
        status = 'COMPLETED',
        response_status = COALESCE(p_status, 200),
        response_body = v_sanitized,
        completed_at = now()
    WHERE idempotency_key_hash = p_key_hash
      AND actor_user_id = p_actor_user_id
      AND actor_session_id IS NOT DISTINCT FROM p_actor_session_id
      AND action_name = upper(btrim(COALESCE(p_action_name, '')))
      AND request_fingerprint_hash = p_fingerprint_hash
      AND status = 'RESERVED';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Reservasi idempotency tidak cocok, belum diklaim, atau telah selesai' USING ERRCODE = 'P0001';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION auth.internal_claim_idempotency(UUID, UUID, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION auth.internal_abort_idempotency(UUID, UUID, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION auth.internal_complete_idempotency(UUID, UUID, TEXT, TEXT, TEXT, INT, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 10. Internal SECURITY DEFINER RPC #2: `auth.rpc_internal_session_lifecycle`
-- ============================================================================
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
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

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

        IF v_caller_ur.role = 'ADMIN' THEN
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
            WHERE s.status = 'ACTIVE' AND s.expires_at > v_now;
        ELSIF v_caller_ur.role = 'PENGAWAS' THEN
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
                            AND (ep.ruang_id = psa.ruang_id OR public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id))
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

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_user_id::text));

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

        -- Cleanly expire any timed-out ACTIVE session row before enforcing uniqueness
        UPDATE auth.sessions
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED', updated_at = v_now
        WHERE user_id = v_user_id AND status = 'ACTIVE' AND expires_at <= v_now;

        UPDATE auth.refresh_tokens rt
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED'
        WHERE rt.user_id = v_user_id AND rt.status = 'ACTIVE' AND (rt.expires_at <= v_now OR EXISTS (
            SELECT 1 FROM auth.sessions s WHERE s.id = rt.session_id AND s.status <> 'ACTIVE'
        ));

        -- Check existing unexpired ACTIVE session (Reject independent 2nd login by default!)
        SELECT * INTO v_active_sess
        FROM auth.sessions s
        WHERE s.user_id = v_user_id AND s.status = 'ACTIVE' AND s.expires_at > v_now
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

        -- F06: Pending supervised transfer strictly reserves replacement login!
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
            -- Un-ticketed ordinary login blocked whenever supervised transfer hold_active=TRUE (pending or expired)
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

        v_session_id := gen_random_uuid();
        v_family_id  := gen_random_uuid();

        INSERT INTO auth.sessions (
            id, user_id, session_family_id, session_version, account_env, app_role,
            client_type, device_id, device_label, ip_address, status,
            last_reauth_at, last_seen_at, expires_at
        ) VALUES (
            v_session_id, v_user_id, v_family_id, 1, v_user_row.account_env, v_app_role,
            v_client_type, v_device_id, v_device_label, v_ip_address, 'ACTIVE',
            v_now, v_now, v_now + make_interval(secs => v_ttl_sec)
        );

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

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_user_id::text));

        SELECT * INTO v_active_sess FROM auth.sessions WHERE id = v_session_id FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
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
        WHERE session_family_id = v_active_sess.session_family_id
          AND status IN ('ACTIVE', 'ROTATED');

        UPDATE auth.users
        SET auth_version = auth_version + 1, updated_at = v_now
        WHERE id = v_active_sess.user_id;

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

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_caller_user_id::text));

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

        IF v_caller_ur.role = 'SISWA' THEN
            PERFORM 1 FROM public.students s WHERE s.auth_user_id = v_caller_user_id AND s.status = 'AKTIF' AND s.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
        ELSIF v_caller_ur.role IN ('GURU', 'PENGAWAS') THEN
            SELECT * INTO v_proc_check FROM public.proctors p WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND
               OR (v_caller_ur.role = 'GURU' AND NOT v_proc_check.is_teacher)
               OR (v_caller_ur.role = 'PENGAWAS' AND NOT v_proc_check.is_proctor) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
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
        FOR UPDATE;

        IF NOT FOUND OR v_caller_ur.must_change_password = TRUE OR v_caller_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
        END IF;

        SELECT * INTO v_proc_row
        FROM public.proctors p
        WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED'
        FOR UPDATE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF (v_target_role = 'GURU' AND NOT v_proc_row.is_teacher)
           OR (v_target_role = 'PENGAWAS' AND NOT v_proc_row.is_proctor) THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'STAFF_CAPABILITY_DENIED');
        END IF;

        UPDATE public.user_roles
        SET role = v_target_role, updated_at = v_now
        WHERE user_id = v_caller_user_id;

        UPDATE auth.sessions
        SET app_role = v_target_role, session_version = session_version + 1, updated_at = v_now
        WHERE id = v_caller_sess.id
        RETURNING * INTO v_caller_sess;

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id;

        INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
        VALUES (v_proc_row.nama, 'STAFF_ROLE_SWITCH', 'Staf ' || v_proc_row.id_pengawas || ' beralih mode peran pada sesi aktif yang sama: ' || v_caller_ur.role || ' -> ' || v_target_role, v_caller_user_id);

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
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reason            := btrim(COALESCE(p_payload->>'reason', 'ADMIN_REVOKED_SESSION'));
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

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
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN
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

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));

            SELECT * INTO v_active_sess
            FROM auth.sessions s
            WHERE s.user_id = v_target_user_id AND s.status = 'ACTIVE'
            FOR UPDATE;

            UPDATE auth.sessions
            SET
                status = 'REVOKED',
                fenced_at = v_now,
                revoked_at = v_now,
                revoked_reason = v_reason,
                updated_at = v_now
            WHERE user_id = v_target_user_id AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED', revoked_at = v_now, revoked_reason = v_reason
            WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

            UPDATE auth.users
            SET auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id LIMIT 1;
            IF v_target_ur.role = 'ADMIN' THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_target_user_id, 'ADMIN', 'ADMIN_SESSION_REVOKED', v_auth_ver, v_caller_user_id);
            END IF;

            INSERT INTO auth.session_audit_logs (
                event_type, user_id, session_id, session_family_id, actor_user_id, reason
            ) VALUES (
                'ADMIN_REVOKE_SESSION', v_target_user_id, v_active_sess.id, v_active_sess.session_family_id, v_caller_user_id, v_reason
            );

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text), 'ADMIN_REVOKE_SESSION', v_reason, v_caller_user_id);

            v_safe_out := jsonb_build_object(
                'revoked', TRUE,
                'revokedSessionId', v_active_sess.id,
                'authVersion', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash, 200, v_safe_out);

            RETURN jsonb_build_object('ok', TRUE, 'revoked_session_id', v_active_sess.id, 'auth_version', v_auth_ver);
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
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS') THEN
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

            IF v_caller_ur.role = 'PENGAWAS' THEN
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
                     AND (psa.ruang_id = ep.ruang_id OR public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id))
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
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS') THEN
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

            IF v_caller_ur.role = 'PENGAWAS' THEN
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
                     AND (psa.ruang_id = ep.ruang_id OR public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id))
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

-- ============================================================================
-- 11. Internal SECURITY DEFINER RPC #3: `auth.rpc_internal_refresh_rotate`
--     Deterministic SHA-256 single-use rotation + replay detection + bounded recovery
-- ============================================================================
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
        v_eff_role     := v_ur.role;
        IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
            v_eff_role := 'PENGAWAS';
        ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
            v_eff_role := 'GURU';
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

    -- Case A: Happy path — token is ACTIVE
    IF v_tok.status = 'ACTIVE' THEN
        IF v_tok.expires_at <= v_now THEN
            UPDATE auth.refresh_tokens SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'REFRESH_TTL_EXPIRED' WHERE id = v_tok.id;
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
        END IF;

        IF v_req_device IS NOT NULL AND v_req_device <> v_sess.device_id THEN
            UPDATE auth.refresh_tokens SET status = 'REPLAY_REVOKED', revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY' WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            UPDATE auth.sessions SET status = 'REPLAY_REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY', updated_at = v_now WHERE id = v_sess.id;
            UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
            INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, ip_address, reason)
            VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, p_ip_address, 'DEVICE_MISMATCH');
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
        END IF;

        INSERT INTO auth.refresh_tokens (
            session_id, session_family_id, user_id, token_hash, generation, parent_token_id, status, expires_at
        ) VALUES (
            v_sess.id, v_sess.session_family_id, v_user.id, p_next_token_hash, v_tok.generation + 1, v_tok.id,
            'ACTIVE', LEAST(v_sess.expires_at, v_now + make_interval(secs => v_ttl_sec))
        )
        RETURNING id INTO v_next_id;

        UPDATE auth.refresh_tokens
        SET
            status = 'ROTATED',
            rotated_at = v_now,
            replaced_by_token_id = v_next_id,
            rotation_request_id_hash = v_req_id_hash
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

        UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;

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

        UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;

        INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, ip_address, reason)
        VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, p_ip_address, 'REVOKED_TOKEN_REPLAY');

        RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
END;
$$;

-- ============================================================================
-- 12. Internal SECURITY DEFINER RPC #4: `auth.rpc_internal_verify_session_and_credentials`
--     Validates active session + auth_version (CF-03 + anti-TOCTOU) & manages credentials/account state
-- ============================================================================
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
            v_eff_role     := v_ur.role;
            IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
                v_eff_role := 'GURU';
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

            INSERT INTO auth.sessions (
                id, user_id, session_family_id, session_version, account_env, app_role,
                client_type, device_id, device_label, ip_address, status,
                last_reauth_at, last_seen_at, expires_at
            ) VALUES (
                v_new_sid, v_caller_user_id, v_new_fam, 1, v_user.account_env, v_ur.role,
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
                'role', v_ur.role,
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

-- ============================================================================
-- 13. Strict privilege confinement on the 4 internal `auth.*` SECURITY DEFINER RPCs:
--     Owner MUST be `mas_migrator`, EXECUTE ONLY for `mas_app_runtime`!
-- ============================================================================
REVOKE ALL ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

GRANT EXECUTE ON FUNCTION auth.rpc_internal_login_prepare(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT, INT, INT)
    TO mas_app_runtime;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB)
    TO mas_app_runtime;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    TO mas_app_runtime;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB)
    TO mas_app_runtime;

-- ============================================================================
-- 14. Defense-in-depth CF-03 Trigger on account disable / lock / deactivation
--     Automatically fences active sessions & increments auth_version even when
--     public.* RPCs mutate user_roles / students / proctors under authenticated role.
-- ============================================================================
CREATE OR REPLACE FUNCTION auth.trg_fn_sync_account_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now          TIMESTAMPTZ := now();
    v_target_uid   UUID;
    v_reason       TEXT := 'ACCOUNT_DEACTIVATED_OR_LOCKED';
    v_target_role  TEXT;
    v_auth_ver     BIGINT;
    v_should_fence BOOLEAN := FALSE;
BEGIN
    IF TG_TABLE_NAME = 'user_roles' THEN
        IF TG_OP = 'UPDATE' AND OLD.active = TRUE AND NEW.active = FALSE THEN
            v_target_uid := NEW.user_id;
            v_target_role := NEW.role;
            v_reason := 'USER_ROLE_DEACTIVATED';
            v_should_fence := TRUE;
        ELSIF TG_OP = 'UPDATE' AND OLD.must_change_password = FALSE AND NEW.must_change_password = TRUE THEN
            v_target_uid := NEW.user_id;
            v_target_role := NEW.role;
            v_reason := 'PASSWORD_CHANGE_REQUIRED';
            v_should_fence := TRUE;
        END IF;
    ELSIF TG_TABLE_NAME = 'students' THEN
        IF TG_OP = 'UPDATE' AND NEW.auth_user_id IS NOT NULL AND (
            (OLD.status = 'AKTIF' AND NEW.status <> 'AKTIF') OR
            (OLD.credential_state <> 'LOCKED' AND NEW.credential_state = 'LOCKED')
        ) THEN
            v_target_uid := NEW.auth_user_id;
            v_target_role := 'SISWA';
            v_reason := CASE WHEN NEW.credential_state = 'LOCKED' THEN 'STUDENT_LOCKED' ELSE 'STUDENT_DEACTIVATED' END;
            v_should_fence := TRUE;
        END IF;
    ELSIF TG_TABLE_NAME = 'proctors' THEN
        IF TG_OP = 'UPDATE' AND NEW.auth_user_id IS NOT NULL AND (
            (OLD.status = 'AKTIF' AND NEW.status <> 'AKTIF') OR
            (OLD.credential_state <> 'LOCKED' AND NEW.credential_state = 'LOCKED')
        ) THEN
            v_target_uid := NEW.auth_user_id;
            v_target_role := CASE WHEN NEW.is_teacher THEN 'GURU' ELSE 'PENGAWAS' END;
            v_reason := CASE WHEN NEW.credential_state = 'LOCKED' THEN 'STAFF_LOCKED' ELSE 'STAFF_DEACTIVATED' END;
            v_should_fence := TRUE;
        END IF;
    END IF;

    IF v_should_fence AND v_target_uid IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = v_target_uid AND status = 'ACTIVE') THEN
            UPDATE auth.sessions
            SET status = 'REVOKED',
                fenced_at = COALESCE(fenced_at, v_now),
                revoked_at = COALESCE(revoked_at, v_now),
                revoked_reason = COALESCE(revoked_reason, v_reason),
                updated_at = v_now
            WHERE user_id = v_target_uid AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED',
                revoked_at = COALESCE(revoked_at, v_now),
                revoked_reason = COALESCE(revoked_reason, v_reason)
            WHERE user_id = v_target_uid AND status IN ('ACTIVE', 'ROTATED');

            UPDATE auth.users
            SET auth_version = auth_version + 1,
                updated_at = v_now
            WHERE id = v_target_uid
            RETURNING auth_version INTO v_auth_ver;

            IF v_target_role = 'ADMIN' AND v_auth_ver IS NOT NULL THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_target_uid, 'ADMIN', 'ADMIN_DEACTIVATED', v_auth_ver, (SELECT auth.uid()));
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION auth.trg_fn_sync_account_revocation() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl3_user_roles_revocation_sync ON public.user_roles;
CREATE TRIGGER trg_sl3_user_roles_revocation_sync
    AFTER UPDATE OF active, must_change_password ON public.user_roles
    FOR EACH ROW EXECUTE FUNCTION auth.trg_fn_sync_account_revocation();

DROP TRIGGER IF EXISTS trg_sl3_students_revocation_sync ON public.students;
CREATE TRIGGER trg_sl3_students_revocation_sync
    AFTER UPDATE OF status, credential_state ON public.students
    FOR EACH ROW EXECUTE FUNCTION auth.trg_fn_sync_account_revocation();

DROP TRIGGER IF EXISTS trg_sl3_proctors_revocation_sync ON public.proctors;
CREATE TRIGGER trg_sl3_proctors_revocation_sync
    AFTER UPDATE OF status, credential_state ON public.proctors
    FOR EACH ROW EXECUTE FUNCTION auth.trg_fn_sync_account_revocation();
