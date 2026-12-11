-- Candidate Ledger 50. All applied Ledger 49 files remain byte-for-byte sealed.
-- Keep the old execution ownership model until all exam channels support a replacement.
CREATE FUNCTION auth.internal_student_revoke_block(p_user_id uuid, p_student_id text, p_session_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.exam_attempts a WHERE a.id_siswa = p_student_id AND a.status = 'IN_PROGRESS')
        OR EXISTS (SELECT 1 FROM auth.session_transfer_records st WHERE st.target_user_id = p_user_id AND st.hold_active)
$$;
REVOKE ALL ON FUNCTION auth.internal_student_revoke_block(uuid,text,uuid)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

ALTER FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb)
    RENAME TO rpc_internal_session_lifecycle_l49;
REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle_l49(text,jsonb)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION auth.rpc_internal_session_lifecycle(p_action text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action text := upper(btrim(p_action));
    v_target uuid;
    v_target_session uuid;
    v_caller uuid;
    v_caller_session uuid;
    v_student text;
    v_admin_session auth.sessions%ROWTYPE;
    v_session auth.sessions%ROWTYPE;
    v_target_auth_version bigint;
    v_now timestamptz;
    v_reason text;
    v_key text;
    v_fingerprint text;
    v_claim jsonb;
    v_result jsonb;
    v_revoked int;
BEGIN
    IF v_action IN ('AUTHORIZE_TRANSFER', 'CANCEL_TRANSFER', 'REVOKE_SESSION') THEN
        v_caller := (p_payload->>'caller_user_id')::uuid;
        v_caller_session := (p_payload->>'caller_session_id')::uuid;
        IF NOT EXISTS (
            SELECT 1
            FROM auth.sessions s
            JOIN public.user_roles ur ON ur.user_id = s.user_id
            WHERE s.id = v_caller_session AND s.user_id = v_caller
              AND s.app_role = 'ADMIN' AND s.status = 'ACTIVE'
              AND s.fenced_at IS NULL AND s.expires_at > clock_timestamp()
              AND ur.active AND ur.role = 'ADMIN'
        ) THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
        END IF;
    END IF;

    IF v_action = 'ACQUIRE' AND NULLIF(btrim(p_payload->>'transfer_ticket_hash'), '') IS NOT NULL
       AND EXISTS (
           SELECT 1 FROM auth.session_transfer_records
           WHERE transfer_ticket_hash = p_payload->>'transfer_ticket_hash' AND authorized_by_role <> 'ADMIN'
       ) THEN
        RETURN jsonb_build_object('acquired', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
    END IF;

    IF v_action = 'REVOKE_SESSION' THEN
        v_target := (p_payload->>'target_user_id')::uuid;
        IF EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = v_target AND role = 'SISWA')
           OR EXISTS (SELECT 1 FROM public.students WHERE auth_user_id = v_target)
           OR EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = v_target AND app_role = 'SISWA') THEN
            v_target_session := NULLIF(btrim(p_payload->>'target_session_id'), '')::uuid;
            IF v_target_session IS NULL OR COALESCE((p_payload->>'revoke_all')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STUDENT_EXACT_SESSION_REQUIRED');
            END IF;

            SELECT * INTO v_admin_session FROM auth.sessions s
              WHERE s.id = v_caller_session AND s.user_id = v_caller AND s.app_role = 'ADMIN'
                AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > clock_timestamp()
              FOR SHARE;
            IF NOT FOUND THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
            END IF;
            PERFORM 1 FROM auth.users u WHERE u.id = v_caller AND u.disabled_at IS NULL
              AND u.auth_version = (p_payload->>'expected_auth_version')::bigint FOR SHARE;
            IF NOT FOUND THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
            PERFORM 1 FROM public.user_roles ur WHERE ur.user_id = v_caller AND ur.active AND ur.role = 'ADMIN' FOR SHARE;
            IF NOT FOUND OR v_caller = v_target THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
            END IF;
            IF NOT COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE)
               AND (v_admin_session.last_reauth_at IS NULL OR clock_timestamp() - v_admin_session.last_reauth_at >
                    make_interval(secs => GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300))))) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_key := NULLIF(btrim(p_payload->>'idempotency_key_hash'), '');
            v_fingerprint := NULLIF(btrim(p_payload->>'request_fingerprint_hash'), '');
            v_claim := auth.internal_claim_idempotency(v_caller, v_caller_session, 'REVOKE_SESSION', v_key, v_fingerprint);
            IF COALESCE((v_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', v_claim->'response_body');
            END IF;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target::text));
            -- Serialize with mutations and transfer validation for this exact session.
            SELECT * INTO v_session FROM auth.sessions s WHERE s.id = v_target_session
              AND s.user_id = v_target AND s.app_role = 'SISWA' FOR UPDATE;
            IF NOT FOUND THEN
                PERFORM auth.internal_abort_idempotency(v_caller, v_caller_session, 'REVOKE_SESSION', v_key, v_fingerprint);
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_SESSION_NOT_FOUND');
            END IF;
            SELECT st.id_siswa INTO v_student FROM public.students st
              JOIN public.user_roles ur ON ur.user_id = st.auth_user_id AND ur.role = 'SISWA'
              WHERE st.auth_user_id = v_target AND ur.linked_entity_id = st.id_siswa
              FOR SHARE OF st, ur;
            IF v_student IS NULL THEN
                PERFORM auth.internal_abort_idempotency(v_caller, v_caller_session, 'REVOKE_SESSION', v_key, v_fingerprint);
                RETURN jsonb_build_object('ok', FALSE, 'code', 'EXAM_STATE_UNVERIFIED');
            END IF;
            IF auth.internal_student_revoke_block(v_target, v_student, v_target_session) THEN
                PERFORM auth.internal_abort_idempotency(v_caller, v_caller_session, 'REVOKE_SESSION', v_key, v_fingerprint);
                RETURN jsonb_build_object('ok', FALSE, 'code', 'EXAM_EXECUTION_OR_TRANSFER_ACTIVE');
            END IF;

            v_now := clock_timestamp();
            v_reason := btrim(COALESCE(p_payload->>'reason', 'ADMIN_REVOKED_SESSION'));
            UPDATE auth.sessions s
            SET status = 'REVOKED', fenced_at = COALESCE(s.fenced_at, v_now), revoked_at = COALESCE(s.revoked_at, v_now),
                revoked_reason = COALESCE(s.revoked_reason, v_reason), updated_at = v_now
            WHERE s.id = v_session.id AND s.status = 'ACTIVE';
            GET DIAGNOSTICS v_revoked = ROW_COUNT;
            UPDATE auth.refresh_tokens rt
            SET status = 'REVOKED', revoked_at = COALESCE(rt.revoked_at, v_now), revoked_reason = COALESCE(rt.revoked_reason, v_reason)
            WHERE rt.session_id = v_session.id AND rt.status IN ('ACTIVE', 'ROTATED');
            SELECT auth_version INTO v_target_auth_version FROM auth.users WHERE id = v_target;

            INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, actor_user_id, reason, metadata)
            VALUES ('ADMIN_REVOKE_SESSION', v_target, v_session.id, v_session.session_family_id, v_caller, v_reason,
                    jsonb_build_object('target_session_id', v_session.id, 'revoke_all', FALSE, 'revoked_count', v_revoked));
            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (v_student, 'ADMIN_REVOKE_SESSION', v_reason, v_caller);

            v_result := jsonb_build_object('revoked', TRUE, 'revokedSessionId', v_session.id,
                                           'revokedCount', v_revoked, 'authVersion', v_target_auth_version);
            IF COALESCE((v_claim->>'claimed')::boolean, FALSE) THEN
                PERFORM auth.internal_complete_idempotency(v_caller, v_caller_session, 'REVOKE_SESSION', v_key, v_fingerprint, 200, v_result);
            END IF;
            RETURN jsonb_build_object('ok', TRUE, 'revoked_session_id', v_session.id,
                                      'revoked_count', v_revoked, 'auth_version', v_target_auth_version);
        END IF;
    END IF;

    RETURN auth.rpc_internal_session_lifecycle_l49(p_action, p_payload);
END;
$$;
REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb)
    FROM PUBLIC, anon, authenticated, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(text,jsonb) TO mas_app_runtime;

CREATE FUNCTION public.rpc_admin_exam_readiness_summary(p_period_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    report jsonb;
BEGIN
    -- Reuse the existing role check and readiness calculation. Project before returning data to Node.
    report := public.rpc_admin_exam_readiness(p_period_id);
    RETURN jsonb_build_object(
        'available', report->'available',
        'period', report->'period',
        'methodology', report->'methodology',
        'overall', report->'overall',
        'first_day', COALESCE(report->'first_day', '{}'::jsonb) - 'sessions',
        'issues', COALESCE((
          SELECT jsonb_agg(item ORDER BY position)
          FROM jsonb_array_elements(COALESCE(report->'issues', '[]'::jsonb)) WITH ORDINALITY AS issues(item,position)
          WHERE position <= 8
        ), '[]'::jsonb)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_exam_readiness_summary(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_readiness_summary(text) TO authenticated;

CREATE FUNCTION public.rpc_admin_list_exam_session_summaries(
    p_period_id text DEFAULT NULL, p_search text DEFAULT NULL, p_status text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period text := COALESCE(NULLIF(btrim(p_period_id), ''), public.current_exam_period_id());
    v_search text := NULLIF(btrim(p_search), '');
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Ringkasan sesi hanya untuk Administrator.' USING ERRCODE = '42501';
    END IF;
    IF v_period IS NULL THEN
        RAISE EXCEPTION 'Periode ujian berjalan belum tersedia.' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.exam_periods WHERE period_id = v_period) THEN
        RAISE EXCEPTION 'Periode ujian tidak ditemukan.' USING ERRCODE = '22023';
    END IF;

    RETURN (
        WITH selected AS MATERIALIZED (
            SELECT s.id, s.sesi_id, s.kode_sesi, s.nama_sesi, s.tanggal, s.jam_mulai, s.jam_selesai,
                   s.durasi_menit, s.token, s.show_score_after_submit, s.status, s.period_id
            FROM public.exam_sessions s
            WHERE s.period_id = v_period AND s.archived_at IS NULL
              AND (p_status IS NULL OR s.status = p_status)
              AND (v_search IS NULL OR strpos(lower(concat_ws(' ',s.sesi_id,s.kode_sesi,s.nama_sesi,s.token)),lower(v_search)) > 0)
        ), participants AS (
            SELECT ep.sesi_id, count(*)::int AS participant_count, count(DISTINCT ep.ruang_id)::int AS room_count
            FROM public.exam_participants ep JOIN selected s ON s.sesi_id = ep.sesi_id
            WHERE ep.status = 'AKTIF' AND ep.archived_at IS NULL AND (ep.period_id = v_period OR ep.period_id IS NULL)
            GROUP BY ep.sesi_id
        ), proctors AS (
            SELECT psa.sesi_id, count(*)::int AS proctor_count
            FROM public.proctor_session_assignments psa JOIN selected s ON s.sesi_id = psa.sesi_id
            WHERE psa.status = 'AKTIF' AND psa.archived_at IS NULL AND (psa.period_id = v_period OR psa.period_id IS NULL)
            GROUP BY psa.sesi_id
        ), attempts AS (
            SELECT ea.sesi_id, count(*)::int AS total_attempt_count,
                   (count(*) FILTER (WHERE ea.status = 'IN_PROGRESS'))::int AS active_attempt_count
            FROM public.exam_attempts ea JOIN selected s ON s.sesi_id = ea.sesi_id
            WHERE ea.mode = 'OFFICIAL' AND (ea.period_id = v_period OR ea.period_id IS NULL)
            GROUP BY ea.sesi_id
        )
        SELECT COALESCE(jsonb_agg(
            to_jsonb(s) || jsonb_build_object(
                'participant_count', COALESCE(ep.participant_count,0), 'room_count', COALESCE(ep.room_count,0),
                'proctor_count', COALESCE(psa.proctor_count,0), 'total_attempt_count', COALESCE(ea.total_attempt_count,0),
                'active_attempt_count', COALESCE(ea.active_attempt_count,0)
            ) ORDER BY s.tanggal, s.jam_mulai, s.sesi_id
        ), '[]'::jsonb)
        FROM selected s LEFT JOIN participants ep USING (sesi_id)
                        LEFT JOIN proctors psa USING (sesi_id)
                        LEFT JOIN attempts ea USING (sesi_id)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_list_exam_session_summaries(text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_exam_session_summaries(text,text,text) TO authenticated;
