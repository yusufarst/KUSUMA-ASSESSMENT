-- SL3 F12: atomic refresh rotation ordering under the existing one-ACTIVE-token index.
-- Preserve historical migrations, function signature, recovery and revocation policy.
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

REVOKE ALL ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT)
    TO mas_app_runtime;
