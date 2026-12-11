-- Ordinary student sessions authenticate independently of exam execution.
-- An attempt in flight cannot be assigned from a legacy continuity nonce or device label.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.exam_attempts WHERE status = 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_UPGRADE_REQUIRES_IDLE' USING ERRCODE = '55006';
    END IF;
    IF EXISTS (SELECT 1 FROM auth.session_transfer_records WHERE hold_active) THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_UPGRADE_REQUIRES_NO_LEGACY_HOLDS' USING ERRCODE = '55006';
    END IF;
END;
$$;

DROP INDEX auth.uq_auth_sessions_single_active_student;

CREATE TABLE auth.exam_execution_owners (
    attempt_id uuid PRIMARY KEY REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    student_id text NOT NULL,
    session_id uuid REFERENCES auth.sessions(id) ON DELETE SET NULL,
    generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
    assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    released_at timestamptz
);
CREATE UNIQUE INDEX uq_exam_execution_live_student ON auth.exam_execution_owners(student_id) WHERE released_at IS NULL;
CREATE TABLE auth.exam_execution_session_history (
    attempt_id uuid NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    PRIMARY KEY (attempt_id, session_id),
    UNIQUE (attempt_id, generation)
);
REVOKE ALL ON TABLE auth.exam_execution_owners, auth.exam_execution_session_history
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION auth.internal_acquire_student_session(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_user_id uuid := (p_payload->>'user_id')::uuid;
    v_user auth.users%ROWTYPE;
    v_session_id uuid := gen_random_uuid();
    v_family_id uuid := gen_random_uuid();
    v_now timestamptz := clock_timestamp();
    v_expires timestamptz := v_now + make_interval(secs => GREATEST(300, LEAST(86400, COALESCE((p_payload->>'session_ttl_seconds')::int, 43200))));
    v_client_type text := upper(btrim(COALESCE(p_payload->>'client_type', 'WEB_BROWSER')));
    v_device_id text := btrim(p_payload->>'device_id');
    v_device_label text := NULLIF(btrim(p_payload->>'device_label'), '');
    v_ip text := NULLIF(btrim(p_payload->>'ip_address'), '');
BEGIN
    IF NULLIF(btrim(p_payload->>'transfer_ticket_hash'), '') IS NOT NULL THEN
        RETURN jsonb_build_object('acquired', FALSE, 'code', 'LEGACY_TRANSFER_DISABLED');
    END IF;

    SELECT * INTO v_user FROM auth.users WHERE id = v_user_id AND disabled_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
    END IF;
    IF v_user.auth_version IS DISTINCT FROM (p_payload->>'expected_auth_version')::bigint THEN
        RETURN jsonb_build_object('acquired', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
    END IF;
    PERFORM 1 FROM public.user_roles ur JOIN public.students st
      ON st.auth_user_id = ur.user_id AND st.id_siswa = ur.linked_entity_id
      WHERE ur.user_id = v_user_id AND ur.active AND ur.role = 'SISWA'
        AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED'
      FOR SHARE OF ur, st;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
    END IF;

    INSERT INTO auth.sessions (id,user_id,session_family_id,account_env,app_role,client_type,device_id,device_label,
                              ip_address,status,last_reauth_at,last_seen_at,expires_at)
    VALUES (v_session_id,v_user_id,v_family_id,v_user.account_env,'SISWA',v_client_type,v_device_id,v_device_label,
            v_ip,'ACTIVE',v_now,v_now,v_expires);
    INSERT INTO auth.refresh_tokens (session_id,session_family_id,user_id,token_hash,generation,status,expires_at)
    VALUES (v_session_id,v_family_id,v_user_id,p_payload->>'refresh_token_hash',1,'ACTIVE',v_expires);
    INSERT INTO auth.session_audit_logs (event_type,user_id,session_id,session_family_id,device_id,client_type,ip_address,actor_user_id,reason)
    VALUES ('LOGIN_SUCCESS',v_user_id,v_session_id,v_family_id,v_device_id,v_client_type,v_ip,v_user_id,'PRIMARY_LOGIN');

    RETURN jsonb_build_object('acquired', TRUE, 'session_id', v_session_id, 'session_family_id', v_family_id,
                              'session_version', 1, 'auth_version', v_user.auth_version,
                              'account_env', v_user.account_env, 'expires_at', v_expires);
END;
$$;
REVOKE ALL ON FUNCTION auth.internal_acquire_student_session(jsonb)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

ALTER FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb) RENAME TO rpc_internal_session_lifecycle_l50;
REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle_l50(text,jsonb)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION auth.rpc_internal_session_lifecycle(p_action text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_action text := upper(btrim(p_action));
    v_sid uuid;
    v_user_id uuid;
    v_session auth.sessions%ROWTYPE;
    v_now timestamptz;
BEGIN
    IF v_action = 'ACQUIRE' AND upper(btrim(p_payload->>'app_role')) = 'SISWA' THEN
        RETURN auth.internal_acquire_student_session(p_payload);
    END IF;
    IF v_action IN ('AUTHORIZE_TRANSFER', 'CANCEL_TRANSFER') THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'LEGACY_TRANSFER_DISABLED');
    END IF;
    IF v_action = 'TRANSFER_EXAM_EXECUTION' THEN
        RETURN auth.internal_transfer_exam_execution(p_payload);
    END IF;
    IF v_action = 'LOGOUT' THEN
        v_sid := NULLIF(btrim(p_payload->>'session_id'), '')::uuid;
        IF v_sid IS NULL THEN
            SELECT rt.session_id INTO v_sid FROM auth.refresh_tokens rt
              WHERE rt.token_hash = NULLIF(btrim(p_payload->>'refresh_token_hash'), '');
        END IF;
        SELECT user_id INTO v_user_id FROM auth.sessions WHERE id = v_sid AND app_role = 'SISWA';
        IF v_user_id IS NOT NULL THEN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_user_id::text));
        END IF;
        SELECT * INTO v_session FROM auth.sessions WHERE id = v_sid AND app_role = 'SISWA' FOR UPDATE;
        IF FOUND THEN
            IF NULLIF(btrim(p_payload->>'user_id'), '')::uuid IS NOT NULL
               AND v_session.user_id IS DISTINCT FROM (p_payload->>'user_id')::uuid THEN
                RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
            END IF;
            IF v_session.status <> 'ACTIVE' THEN
                RETURN jsonb_build_object('logged_out', TRUE, 'already_inactive', TRUE);
            END IF;
            v_now := clock_timestamp();
            UPDATE auth.sessions SET status = 'LOGGED_OUT', fenced_at = v_now, revoked_at = v_now,
              revoked_reason = 'USER_LOGOUT', updated_at = v_now WHERE id = v_sid;
            UPDATE auth.refresh_tokens SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'USER_LOGOUT'
              WHERE session_id = v_sid AND status IN ('ACTIVE', 'ROTATED');
            INSERT INTO auth.session_audit_logs (event_type,user_id,session_id,session_family_id,device_id,client_type,actor_user_id,reason)
            VALUES ('LOGOUT',v_session.user_id,v_sid,v_session.session_family_id,v_session.device_id,v_session.client_type,v_session.user_id,'EXPLICIT_LOGOUT');
            RETURN jsonb_build_object('logged_out', TRUE, 'session_id', v_sid);
        END IF;
    END IF;
    RETURN auth.rpc_internal_session_lifecycle_l50(p_action, p_payload);
END;
$$;
REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb) FROM PUBLIC, anon, authenticated, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb) TO mas_app_runtime;

CREATE FUNCTION auth.internal_student_execution_session()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT s.id FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
      JOIN public.user_roles ur ON ur.user_id = s.user_id
      JOIN public.students st ON st.auth_user_id = s.user_id AND st.id_siswa = ur.linked_entity_id
    WHERE s.id = NULLIF(auth.jwt()->>'sid','')::uuid AND s.user_id = auth.uid()
      AND s.app_role = 'SISWA' AND ur.role = 'SISWA' AND ur.active
      AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED'
      AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > statement_timestamp()
      AND u.disabled_at IS NULL AND s.account_env = 'OFFICIAL' AND u.account_env = 'OFFICIAL'
      AND auth.jwt()->>'env' = s.account_env
$$;
REVOKE ALL ON FUNCTION auth.internal_student_execution_session()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION auth.internal_bind_exam_execution()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_sid uuid;
    v_existing auth.exam_execution_owners%ROWTYPE;
BEGIN
    IF NEW.status <> 'IN_PROGRESS' THEN
        IF TG_OP = 'UPDATE' AND OLD.status = 'IN_PROGRESS' THEN
            UPDATE auth.exam_execution_owners SET released_at = clock_timestamp()
              WHERE attempt_id = NEW.id AND released_at IS NULL;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'IN_PROGRESS' THEN RETURN NEW; END IF;
        SELECT * INTO v_existing FROM auth.exam_execution_owners WHERE attempt_id = NEW.id;
        IF FOUND THEN
            BEGIN
                UPDATE auth.exam_execution_owners SET released_at = NULL WHERE attempt_id = NEW.id;
            EXCEPTION WHEN unique_violation THEN
                RAISE EXCEPTION 'EXAM_EXECUTION_ALREADY_ACTIVE' USING ERRCODE = '55000';
            END;
        END IF;
        -- Unmapped historical attempts stay closed to students until an Admin verifies and assigns a new owner.
        RETURN NEW;
    END IF;

    IF public.current_app_role() IS DISTINCT FROM 'SISWA' THEN RETURN NEW; END IF;
    v_sid := auth.internal_student_execution_session();
    IF v_sid IS NULL OR NEW.id_siswa IS DISTINCT FROM public.current_student_id() THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_SESSION_REQUIRED' USING ERRCODE = '42501';
    END IF;
    BEGIN
        INSERT INTO auth.exam_execution_owners(attempt_id, student_id, session_id) VALUES (NEW.id, NEW.id_siswa, v_sid);
        INSERT INTO auth.exam_execution_session_history(attempt_id, session_id, generation) VALUES (NEW.id, v_sid, 1);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_ALREADY_ACTIVE' USING ERRCODE = '55000';
    END;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION auth.internal_bind_exam_execution()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_exam_execution_bind AFTER INSERT OR UPDATE OF status ON public.exam_attempts
    FOR EACH ROW EXECUTE FUNCTION auth.internal_bind_exam_execution();

CREATE FUNCTION auth.internal_assert_exam_execution(p_attempt_id uuid, p_write boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_sid uuid;
    v_student text;
    v_attempt uuid;
BEGIN
    IF auth.jwt()->>'app_role' IS DISTINCT FROM 'SISWA' AND public.current_app_role() IS DISTINCT FROM 'SISWA' THEN RETURN; END IF;
    v_sid := auth.internal_student_execution_session();
    v_student := public.current_student_id();
    IF v_sid IS NULL OR v_student IS NULL THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_SESSION_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- A fresh snapshot of the owner follows the attempt lock. Transfer and submit use the same lock.
    IF p_write THEN
        SELECT a.id INTO v_attempt FROM public.exam_attempts a WHERE a.id = p_attempt_id AND a.id_siswa = v_student FOR UPDATE;
    ELSE
        SELECT a.id INTO v_attempt FROM public.exam_attempts a WHERE a.id = p_attempt_id AND a.id_siswa = v_student FOR SHARE;
    END IF;
    IF v_attempt IS NULL OR NOT EXISTS (
        SELECT 1 FROM auth.exam_execution_owners o WHERE o.attempt_id = v_attempt AND o.student_id = v_student AND o.session_id = v_sid
    ) THEN
        RAISE EXCEPTION 'EXAM_EXECUTION_OWNED_ELSEWHERE' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION auth.internal_assert_exam_execution(uuid,boolean)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Preserve the existing RPC signatures and result contracts used by web and native channels.
-- An error rolls back any write from a legacy admission RPC before a result can reach the caller.
DO $$
DECLARE
    spec record;
    old_function regprocedure;
    original_name text;
    alias_name text;
    parameters text;
    arguments text;
    body text;
BEGIN
    FOR spec IN SELECT * FROM (VALUES
        ('rpc_start_official_exam(text,text,text,text,boolean)', 'admission'),
        ('rpc_resume_official_exam(text,text,text)', 'admission'),
        ('rpc_start_practice_exam(text)', 'admission'),
        ('rpc_get_attempt_questions(uuid)', 'read'),
        ('rpc_get_attempt_state(uuid)', 'read'),
        ('rpc_save_answer_batch(uuid,jsonb,boolean,int,timestamptz,text,uuid,bigint)', 'write'),
        ('rpc_claim_exam_writer_lease(uuid,text,text,int,timestamptz,boolean,text)', 'write'),
        ('rpc_report_violation_pending(uuid,text,int,uuid,int,timestamptz,text,bigint)', 'write'),
        ('rpc_release_violation_grace(uuid,uuid,int,timestamptz,text,bigint)', 'write'),
        ('rpc_finalize_violation_grace(uuid,text,jsonb,uuid,int,timestamptz,text,bigint)', 'write'),
        ('rpc_redeem_proctor_token(uuid,text,text)', 'write'),
        ('rpc_sl6_redeem_exam_unlock_qr(uuid,text,text)', 'write'),
        ('rpc_submit_exam_attempt(uuid,jsonb,text,int,timestamptz,text,uuid,bigint)', 'write'),
        ('rpc_record_exam_integrity_event(uuid,uuid,text,text,text,text,jsonb,int,jsonb,int,timestamptz,text,uuid,bigint)', 'write'),
        ('rpc_reconcile_supervised_answers(uuid,jsonb,text,timestamptz,int,uuid,uuid)', 'write'),
        ('rpc_student_request_help(uuid,text,text)', 'write'),
        ('rpc_sl5_lcr_my_revision_notices(uuid)', 'read')
    ) AS supported(signature, access_kind)
    LOOP
        old_function := ('public.' || spec.signature)::regprocedure;
        SELECT p.proname, pg_get_function_arguments(p.oid),
               (SELECT string_agg('$' || n::text, ',' ORDER BY n) FROM generate_series(1, p.pronargs::int) n)
          INTO STRICT original_name, parameters, arguments FROM pg_proc p
          WHERE p.oid = old_function AND p.prorettype = 'jsonb'::regtype AND NOT p.proretset;
        alias_name := original_name || '_before_session_ownership';
        EXECUTE format('ALTER FUNCTION %s RENAME TO %I', old_function, alias_name);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance', old_function);
        IF original_name = 'rpc_resume_official_exam' THEN
            body := format($wrapper$
                DECLARE response jsonb; handoff_nonce text;
                BEGIN
                    IF auth.internal_student_execution_session() IS NULL THEN
                        RAISE EXCEPTION 'EXAM_EXECUTION_SESSION_REQUIRED' USING ERRCODE = '42501';
                    END IF;
                    PERFORM pg_advisory_xact_lock(hashtextextended('mas_exam_execution:' || public.current_student_id(), 0));
                    SELECT a.continuity_nonce INTO handoff_nonce
                    FROM auth.exam_execution_owners o JOIN public.exam_attempts a ON a.id = o.attempt_id
                    WHERE o.student_id = public.current_student_id() AND o.session_id = auth.internal_student_execution_session()
                      AND o.generation > 1 AND o.released_at IS NULL AND a.status = 'IN_PROGRESS'
                      AND a.sesi_id = $1 AND a.paket_id = $2 FOR UPDATE OF a;
                    response := public.%I($1, $2, COALESCE(handoff_nonce, $3));
                    IF response->>'attempt_id' IS NOT NULL THEN
                        PERFORM auth.internal_assert_exam_execution((response->>'attempt_id')::uuid, TRUE);
                    END IF;
                    RETURN response;
                END;
            $wrapper$, alias_name);
        ELSIF spec.access_kind = 'admission' THEN
            body := format($wrapper$
                DECLARE response jsonb;
                BEGIN
                    IF auth.internal_student_execution_session() IS NULL THEN
                        RAISE EXCEPTION 'EXAM_EXECUTION_SESSION_REQUIRED' USING ERRCODE = '42501';
                    END IF;
                    PERFORM pg_advisory_xact_lock(hashtextextended('mas_exam_execution:' || public.current_student_id(), 0));
                    response := public.%I(%s);
                    IF response->>'attempt_id' IS NOT NULL THEN
                        PERFORM auth.internal_assert_exam_execution((response->>'attempt_id')::uuid, TRUE);
                    END IF;
                    RETURN response;
                END;
            $wrapper$, alias_name, arguments);
        ELSE
            body := format($wrapper$
                BEGIN
                    PERFORM auth.internal_assert_exam_execution($1, %L::boolean);
                    RETURN public.%I(%s);
                END;
            $wrapper$, spec.access_kind = 'write', alias_name, arguments);
        END IF;
        EXECUTE format('CREATE FUNCTION public.%I(%s) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS %L',
                       original_name, parameters, body);
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, mas_app_runtime, mas_maintenance', spec.signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', spec.signature);
    END LOOP;
END;
$$;

CREATE FUNCTION public.student_owns_exam_content(p_attempt_id uuid, p_package_id text DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM auth.exam_execution_owners o JOIN public.exam_attempts a ON a.id = o.attempt_id
        WHERE o.session_id = auth.internal_student_execution_session() AND o.student_id = public.current_student_id()
          AND a.id_siswa = o.student_id AND (p_attempt_id IS NULL OR a.id = p_attempt_id)
          AND (p_package_id IS NULL OR (a.paket_id = p_package_id AND a.status = 'IN_PROGRESS' AND o.released_at IS NULL))
    )
$$;
REVOKE ALL ON FUNCTION public.student_owns_exam_content(uuid,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.student_owns_exam_content(uuid,text) TO authenticated;

CREATE POLICY exam_owned_attempt_read ON public.exam_attempts AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR status <> 'IN_PROGRESS' OR public.student_owns_exam_content(id));
CREATE POLICY exam_owned_answers_read ON public.exam_answers AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR public.student_owns_exam_content(attempt_id));
CREATE POLICY exam_owned_violations_read ON public.violation_states AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR public.student_owns_exam_content(attempt_id));
CREATE POLICY exam_owned_integrity_events_read ON public.exam_integrity_events AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR public.student_owns_exam_content(attempt_id));
CREATE POLICY exam_owned_questions_read ON public.questions AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR public.student_owns_exam_content(NULL, paket_id));
CREATE POLICY exam_owned_media_read ON public.exam_media_assets AS RESTRICTIVE FOR SELECT TO authenticated
    USING ((SELECT public.current_app_role()) <> 'SISWA' OR public.student_owns_exam_content(NULL, paket_id));

ALTER FUNCTION public.rpc_authorize_exam_media_read(text,text) RENAME TO rpc_authorize_exam_media_read_before_ownership;
REVOKE ALL ON FUNCTION public.rpc_authorize_exam_media_read_before_ownership(text,text)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE FUNCTION public.rpc_authorize_exam_media_read(p_bucket text, p_key text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT CASE WHEN auth.jwt()->>'app_role' = 'SISWA' AND
      NOT public.student_owns_exam_content(NULL, split_part(p_key, '/', 2))
      THEN jsonb_build_object('allowed', FALSE, 'reason', 'FORBIDDEN')
      ELSE public.rpc_authorize_exam_media_read_before_ownership(p_bucket, p_key) END
$$;
REVOKE ALL ON FUNCTION public.rpc_authorize_exam_media_read(text,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_authorize_exam_media_read(text,text) TO authenticated;

ALTER FUNCTION public.can_subscribe_realtime_channel(text) RENAME TO can_subscribe_realtime_channel_before_ownership;
REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel_before_ownership(text)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE FUNCTION public.can_subscribe_realtime_channel(p_channel_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT public.can_subscribe_realtime_channel_before_ownership(p_channel_name) AND CASE
        WHEN auth.jwt()->>'app_role' = 'SISWA' AND p_channel_name ~ '^attempt_control:[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
            THEN public.student_owns_exam_content(split_part(p_channel_name, ':', 2)::uuid)
        ELSE TRUE END
$$;
REVOKE ALL ON FUNCTION public.can_subscribe_realtime_channel(text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.can_subscribe_realtime_channel(text) TO authenticated;
ALTER POLICY realtime_event_outbox_select_policy ON public.realtime_event_outbox
    USING ((SELECT public.can_subscribe_realtime_channel(channel_name)));

ALTER FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(uuid) RENAME TO rpc_sl5_lcr_acknowledge_revision_notice_before_ownership;
REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice_before_ownership(uuid)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(p_notice_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM auth.internal_assert_exam_execution((SELECT n.attempt_id FROM public.question_revision_notices n WHERE n.id = p_notice_id), TRUE);
    RETURN public.rpc_sl5_lcr_acknowledge_revision_notice_before_ownership(p_notice_id);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(uuid) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl5_lcr_acknowledge_revision_notice(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION auth.internal_student_revoke_block(p_user_id uuid, p_student_id text, p_session_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.exam_attempts a LEFT JOIN auth.exam_execution_owners o ON o.attempt_id = a.id
        WHERE a.id_siswa = p_student_id AND a.status = 'IN_PROGRESS'
          AND (o.session_id IS NULL OR o.released_at IS NOT NULL OR o.session_id = p_session_id)
    ) OR EXISTS (SELECT 1 FROM auth.session_transfer_records st WHERE st.target_user_id = p_user_id AND st.hold_active)
$$;

CREATE FUNCTION auth.internal_transfer_exam_execution(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_admin auth.sessions%ROWTYPE;
    v_target auth.sessions%ROWTYPE;
    v_attempt public.exam_attempts%ROWTYPE;
    v_owner auth.exam_execution_owners%ROWTYPE;
    v_attempt_id uuid := (p_payload->>'attempt_id')::uuid;
    v_target_id uuid := (p_payload->>'target_session_id')::uuid;
    v_previous_id uuid := (p_payload->>'expected_owner_session_id')::uuid;
    v_expected_generation bigint := (p_payload->>'expected_generation')::bigint;
    v_reason text := btrim(p_payload->>'reason');
    v_key text := NULLIF(btrim(p_payload->>'idempotency_key_hash'), '');
    v_fingerprint text := NULLIF(btrim(p_payload->>'request_fingerprint_hash'), '');
    v_claim jsonb;
    v_result jsonb;
    v_rejection text;
    v_now timestamptz;
BEGIN
    IF v_attempt_id IS NULL OR v_target_id IS NULL OR v_expected_generation IS NULL
       OR v_expected_generation < 0 OR COALESCE(length(v_reason), 0) NOT BETWEEN 8 AND 500
       OR COALESCE((p_payload->>'confirm_action')::boolean, FALSE) IS NOT TRUE
       OR v_key IS NULL OR v_fingerprint IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
    END IF;
    SELECT s.* INTO v_admin FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
      JOIN public.user_roles ur ON ur.user_id = s.user_id
      WHERE s.id = (p_payload->>'caller_session_id')::uuid AND s.user_id = (p_payload->>'caller_user_id')::uuid
        AND s.app_role = 'ADMIN' AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > clock_timestamp()
        AND s.account_env = 'OFFICIAL' AND ur.active AND ur.role = 'ADMIN' AND u.account_env = 'OFFICIAL'
        AND u.disabled_at IS NULL AND u.auth_version = (p_payload->>'expected_auth_version')::bigint
      FOR SHARE OF s, u, ur;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;
    IF NOT COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE)
       AND (v_admin.last_reauth_at IS NULL OR clock_timestamp() - v_admin.last_reauth_at > interval '5 minutes') THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
    END IF;

    v_claim := auth.internal_claim_idempotency(v_admin.user_id,v_admin.id,'TRANSFER_EXAM_EXECUTION',v_key,v_fingerprint);
    IF COALESCE((v_claim->>'conflict')::boolean,FALSE) THEN
        RETURN jsonb_build_object('ok',FALSE,'code',COALESCE(v_claim->>'code','IDEMPOTENCY_KEY_REUSE_CONFLICT'));
    END IF;
    IF COALESCE((v_claim->>'replay')::boolean,FALSE) THEN
        RETURN jsonb_build_object('ok',TRUE,'idempotent_replay',TRUE,'response_body',v_claim->'response_body');
    END IF;

    SELECT s.* INTO v_target FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
      JOIN public.students st ON st.auth_user_id = s.user_id AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED'
      JOIN public.user_roles ur ON ur.user_id = st.auth_user_id AND ur.linked_entity_id = st.id_siswa AND ur.active AND ur.role = 'SISWA'
      JOIN public.exam_attempts a ON a.id_siswa = st.id_siswa AND a.id = v_attempt_id
      WHERE s.id = v_target_id AND s.app_role = 'SISWA' AND s.status = 'ACTIVE' AND s.fenced_at IS NULL
        AND u.disabled_at IS NULL AND s.account_env = 'OFFICIAL' AND u.account_env = 'OFFICIAL'
        AND s.expires_at > clock_timestamp() AND s.created_at > clock_timestamp() - interval '10 minutes'
      FOR SHARE OF s,u,st,ur;
    IF v_target.id IS NULL THEN
        v_rejection := 'EXAM_TRANSFER_TARGET_UNAVAILABLE';
    ELSE
        SELECT * INTO v_attempt FROM public.exam_attempts WHERE id = v_attempt_id FOR UPDATE;
        SELECT * INTO v_owner FROM auth.exam_execution_owners WHERE attempt_id = v_attempt_id;
        IF v_target.expires_at <= clock_timestamp() OR v_target.created_at <= clock_timestamp() - interval '10 minutes' THEN
            v_rejection := 'EXAM_TRANSFER_TARGET_UNAVAILABLE';
        ELSIF v_attempt.id IS NULL OR v_attempt.status <> 'IN_PROGRESS' THEN
            v_rejection := 'EXAM_TRANSFER_ATTEMPT_INACTIVE';
        ELSIF v_previous_id IS DISTINCT FROM v_owner.session_id OR v_expected_generation <> COALESCE(v_owner.generation, 0)
              OR v_owner.released_at IS NOT NULL
              OR EXISTS (SELECT 1 FROM auth.exam_execution_owners x WHERE x.student_id = v_attempt.id_siswa
                         AND x.released_at IS NULL AND x.attempt_id <> v_attempt.id) THEN
            v_rejection := 'EXAM_TRANSFER_OWNER_CHANGED';
        ELSIF EXISTS (SELECT 1 FROM auth.exam_execution_session_history WHERE attempt_id = v_attempt_id AND session_id = v_target_id) THEN
            v_rejection := 'EXAM_TRANSFER_TARGET_ALREADY_USED';
        END IF;
    END IF;
    IF v_rejection IS NOT NULL THEN
        PERFORM auth.internal_abort_idempotency(v_admin.user_id,v_admin.id,'TRANSFER_EXAM_EXECUTION',v_key,v_fingerprint);
        RETURN jsonb_build_object('ok', FALSE, 'code', v_rejection);
    END IF;

    v_now := clock_timestamp();
    INSERT INTO auth.exam_execution_owners (attempt_id,student_id,session_id,generation,assigned_at)
    VALUES (v_attempt_id,v_attempt.id_siswa,v_target_id,v_expected_generation + 1,v_now)
    ON CONFLICT (attempt_id) DO UPDATE SET session_id = EXCLUDED.session_id, generation = EXCLUDED.generation,
      assigned_at = EXCLUDED.assigned_at;
    INSERT INTO auth.exam_execution_session_history(attempt_id,session_id,generation)
    VALUES (v_attempt_id,v_target_id,v_expected_generation + 1);
    UPDATE public.exam_attempts SET continuity_nonce = gen_random_uuid()::text, bound_device_id = v_target.device_id,
      active_writer_lease_epoch = active_writer_lease_epoch + 1, writer_lease_expires_at = NULL,
      active_writer_session_id = NULL, active_writer_tab_id = NULL
      WHERE id = v_attempt_id;
    INSERT INTO auth.session_audit_logs(event_type,user_id,session_id,session_family_id,actor_user_id,reason,metadata)
    VALUES ('ADMIN_EXAM_EXECUTION_TRANSFER',v_target.user_id,v_target.id,v_target.session_family_id,v_admin.user_id,v_reason,
      jsonb_build_object('attempt_id',v_attempt_id,'previous_session_id',v_previous_id,'generation',v_expected_generation + 1));
    v_result := jsonb_build_object('attempt_id',v_attempt_id,'owner_session_id',v_target_id,'generation',v_expected_generation + 1);
    PERFORM auth.internal_complete_idempotency(v_admin.user_id,v_admin.id,'TRANSFER_EXAM_EXECUTION',v_key,v_fingerprint,200,v_result);
    RETURN jsonb_build_object('ok',TRUE,'response_body',v_result);
END;
$$;
REVOKE ALL ON FUNCTION auth.internal_transfer_exam_execution(jsonb) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION public.rpc_admin_exam_device_context(p_target_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_student text;
    v_attempt jsonb;
    v_count int;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Akses sesi perangkat memerlukan Admin.' USING ERRCODE = '42501'; END IF;
    SELECT st.id_siswa INTO v_student FROM public.students st JOIN public.user_roles ur
      ON ur.user_id = st.auth_user_id AND ur.linked_entity_id = st.id_siswa AND ur.role = 'SISWA' AND ur.active
      WHERE st.auth_user_id = p_target_user_id AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED';
    IF v_student IS NULL THEN RETURN jsonb_build_object('state','STUDENT_UNAVAILABLE','sessions','[]'::jsonb); END IF;
    SELECT count(*) INTO v_count FROM public.exam_attempts a WHERE a.id_siswa = v_student AND a.status = 'IN_PROGRESS';
    IF v_count = 1 THEN
        SELECT jsonb_build_object('attempt_id',a.id,'sesi_id',a.sesi_id,'paket_id',a.paket_id,'deadline_at',a.deadline_at,
          'owner_session_id',o.session_id,'generation',COALESCE(o.generation, 0))
          INTO v_attempt FROM public.exam_attempts a LEFT JOIN auth.exam_execution_owners o ON o.attempt_id = a.id
          WHERE a.id_siswa = v_student AND a.status = 'IN_PROGRESS';
    END IF;
    RETURN jsonb_build_object('state',CASE v_count WHEN 0 THEN 'NO_ACTIVE_EXAM' WHEN 1 THEN 'ACTIVE_EXAM' ELSE 'EXAM_STATE_UNVERIFIED' END,
      'attempt',v_attempt,'sessions',COALESCE((
          SELECT jsonb_agg(to_jsonb(sessions) ORDER BY sessions.last_seen_at DESC)
          FROM (SELECT s.id AS session_id,s.client_type,s.created_at,s.last_seen_at,
            s.created_at > statement_timestamp() - interval '10 minutes' AND NOT EXISTS (
              SELECT 1 FROM auth.exam_execution_session_history h WHERE h.attempt_id = (v_attempt->>'attempt_id')::uuid AND h.session_id = s.id
            ) AS eligible_target
            FROM auth.sessions s WHERE s.user_id = p_target_user_id AND s.app_role = 'SISWA' AND s.account_env = 'OFFICIAL'
              AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > statement_timestamp()
            ORDER BY s.last_seen_at DESC LIMIT 25) sessions
      ),'[]'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_exam_device_context(uuid) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_device_context(uuid) TO authenticated;
