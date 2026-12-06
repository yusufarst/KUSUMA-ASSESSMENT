-- Authorized operator inspection and recovery for an interrupted media maintenance fence.
-- Preserves all 43 prior migration steps unchanged and maintains ACTIVE/UNKNOWN fail-closed invariants.

CREATE FUNCTION public.rpc_get_media_maintenance_fence_status()
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid        UUID := (SELECT auth.uid());
    v_sid_text   TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true)::jsonb->>'sid', '')), '');
    v_caller_sid UUID;
    v_row        public.exam_maintenance_fence%ROWTYPE;
    v_owner_live BOOLEAN := FALSE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF public.current_app_role() IS DISTINCT FROM 'ADMIN' OR v_uid IS NULL THEN
        RAISE EXCEPTION 'Akses status penanda pemeliharaan ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_sid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_caller_sid := v_sid_text::uuid;
    END IF;

    SELECT * INTO v_row FROM public.exam_maintenance_fence WHERE singleton = TRUE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'active', FALSE,
            'fence_id', NULL,
            'server_now', clock_timestamp()
        );
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM auth.sessions s
        WHERE s.id = v_row.actor_session_id
          AND s.status = 'ACTIVE'
          AND s.fenced_at IS NULL
          AND s.expires_at > clock_timestamp()
    ) INTO v_owner_live;

    RETURN jsonb_build_object(
        'active', TRUE,
        'fence_id', v_row.fence_id,
        'actor_user_id', v_row.actor_user_id,
        'actor_session_id', v_row.actor_session_id,
        'started_at', v_row.started_at,
        'actor_session_active', v_owner_live,
        'owned_by_caller_session', (v_row.actor_user_id = v_uid AND v_caller_sid IS NOT NULL AND v_row.actor_session_id = v_caller_sid),
        'owned_by_caller_user', (v_row.actor_user_id = v_uid),
        'server_now', clock_timestamp()
    );
END;
$$;

CREATE FUNCTION public.rpc_recover_media_maintenance_fence(
    p_expected_fence UUID,
    p_reason TEXT,
    p_allow_takeover BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid          UUID := (SELECT auth.uid());
    v_sid_text     TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true)::jsonb->>'sid', '')), '');
    v_caller_sid   UUID;
    v_reason       TEXT := btrim(COALESCE(p_reason, ''));
    v_row          public.exam_maintenance_fence%ROWTYPE;
    v_activity     JSONB;
    v_same_session BOOLEAN := FALSE;
    v_owner_live   BOOLEAN := FALSE;
    v_new_fence    UUID;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF public.current_app_role() IS DISTINCT FROM 'ADMIN'
       OR v_uid IS NULL
       OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses pemulihan penanda pemeliharaan ditolak.' USING ERRCODE = '42501';
    END IF;
    v_caller_sid := v_sid_text::uuid;

    IF p_expected_fence IS NULL OR length(v_reason) < 10 OR length(v_reason) > 300 THEN
        RAISE EXCEPTION 'ID penanda yang diharapkan dan alasan pemulihan (10-300 karakter) wajib diisi.' USING ERRCODE = '22023';
    END IF;

    PERFORM public.exam_maintenance_advisory_lock(TRUE);

    SELECT * INTO v_row
    FROM public.exam_maintenance_fence
    WHERE singleton = TRUE
    FOR UPDATE;

    IF NOT FOUND THEN
        v_activity := public.exam_maintenance_read_activity(NULL, interval '2 minutes');
        IF v_activity->>'continuity_state' IS DISTINCT FROM 'INACTIVE' THEN
            RAISE EXCEPTION 'Ujian aktif atau segera dibuka.' USING ERRCODE = '55P03';
        END IF;
        RETURN jsonb_build_object(
            'recovered', FALSE,
            'already_clear', TRUE,
            'expected_fence_id', p_expected_fence,
            'server_now', clock_timestamp()
        );
    END IF;

    IF v_row.fence_id IS DISTINCT FROM p_expected_fence THEN
        RAISE EXCEPTION 'ID penanda pemeliharaan tidak cocok.' USING ERRCODE = '55P03';
    END IF;

    v_activity := public.exam_maintenance_read_activity(NULL, interval '2 minutes');
    IF v_activity->>'continuity_state' IS DISTINCT FROM 'INACTIVE' THEN
        RAISE EXCEPTION 'Ujian aktif atau segera dibuka.' USING ERRCODE = '55P03';
    END IF;

    v_same_session := (v_row.actor_user_id = v_uid AND v_row.actor_session_id = v_caller_sid);

    SELECT EXISTS (
        SELECT 1
        FROM auth.sessions s
        WHERE s.id = v_row.actor_session_id
          AND s.status = 'ACTIVE'
          AND s.fenced_at IS NULL
          AND s.expires_at > clock_timestamp()
    ) INTO v_owner_live;

    IF NOT v_same_session THEN
        IF v_owner_live THEN
            RAISE EXCEPTION 'Sesi pemilik penanda masih aktif; cabut sesi pemilik sebelum pemulihan.' USING ERRCODE = '42501';
        END IF;
        IF p_allow_takeover IS NOT TRUE THEN
            RAISE EXCEPTION 'Pengambilalihan penanda memerlukan konfirmasi eksplisit.' USING ERRCODE = '42501';
        END IF;
    END IF;

    v_new_fence := gen_random_uuid();
    UPDATE public.exam_maintenance_fence
    SET fence_id = v_new_fence,
        actor_user_id = v_uid,
        actor_session_id = v_caller_sid,
        started_at = clock_timestamp()
    WHERE singleton = TRUE
      AND fence_id = p_expected_fence;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Penanda pemeliharaan berubah saat dipulihkan.' USING ERRCODE = '55P03';
    END IF;

    RETURN jsonb_build_object(
        'recovered', TRUE,
        'already_clear', FALSE,
        'mode', CASE WHEN v_same_session THEN 'SAME_SESSION_RESUME' ELSE 'REVOKED_SESSION_TAKEOVER' END,
        'previous_fence_id', p_expected_fence,
        'active_fence_id', v_new_fence,
        'previous_actor_user_id', v_row.actor_user_id,
        'previous_actor_session_id', v_row.actor_session_id,
        'reason_length', length(v_reason),
        'server_now', clock_timestamp()
    );
END;
$$;

REVOKE ALL ON FUNCTION
    public.rpc_get_media_maintenance_fence_status(),
    public.rpc_recover_media_maintenance_fence(UUID, TEXT, BOOLEAN)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION
    public.rpc_get_media_maintenance_fence_status(),
    public.rpc_recover_media_maintenance_fence(UUID, TEXT, BOOLEAN)
    TO authenticated;
