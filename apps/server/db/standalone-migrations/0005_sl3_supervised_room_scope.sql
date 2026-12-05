-- SL3 F11: owner-only room predicate for internal authentication RPCs.
-- Historical public helper requires auth.uid()/current_app_role() and is unchanged.
-- The internal caller RPC already validates account, session and proctor assignment.
CREATE FUNCTION auth.internal_supervised_rooms_match(p_ruang_1 TEXT, p_ruang_2 TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.rooms r1
        JOIN public.rooms r2 ON r2.ruang_id = p_ruang_2
        WHERE r1.ruang_id = p_ruang_1
          AND NULLIF(btrim(p_ruang_1), '') IS NOT NULL
          AND NULLIF(btrim(p_ruang_2), '') IS NOT NULL
          AND r1.archived_at IS NULL AND r2.archived_at IS NULL
          AND COALESCE(r1.period_id, '') = COALESCE(r2.period_id, '')
          AND (r1.ruang_id = r2.ruang_id OR (
              r1.physical_room_id IS NOT NULL
              AND r1.physical_room_id = r2.physical_room_id
          ))
    );
$$;
REVOKE ALL ON FUNCTION auth.internal_supervised_rooms_match(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Exact step-24 lifecycle implementation, except the three room-scope call sites.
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

REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB) TO mas_app_runtime;
