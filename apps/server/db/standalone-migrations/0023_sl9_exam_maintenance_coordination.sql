-- One database-wide handshake for examination admission and disruptive maintenance.
-- A committed media fence has no expiry. A disconnected worker may still be moving bytes.
CREATE TABLE public.exam_maintenance_fence (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    fence_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    actor_user_id UUID NOT NULL,
    actor_session_id UUID NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON public.exam_maintenance_fence
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE FUNCTION public.exam_maintenance_advisory_lock(p_disruptive BOOLEAN)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- A snapshot taken before acquiring the lock is unsafe under stronger isolation.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Koordinasi ujian memerlukan transaksi READ COMMITTED.' USING ERRCODE = '55P03';
    END IF;
    IF p_disruptive THEN
        IF NOT pg_try_advisory_xact_lock(1296126798, 43) THEN
            RAISE EXCEPTION 'Ujian atau pemeliharaan sedang diproses.' USING ERRCODE = '55P03';
        END IF;
    ELSIF NOT pg_try_advisory_xact_lock_shared(1296126798, 43) THEN
        RAISE EXCEPTION 'Pemeliharaan sedang diproses. Coba kembali.' USING ERRCODE = '55P03';
    END IF;
END;
$$;

CREATE FUNCTION public.exam_maintenance_read_activity(p_period_id TEXT, p_lookahead INTERVAL)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog, public, pg_temp
AS $$
    WITH reference AS MATERIALIZED (
        SELECT clock_timestamp() AS seen_at,
               public.get_operational_setting_int('exam_checkin_lead_minutes', 15, 0, 240) AS lead
    ), attempts AS (
        SELECT count(*) AS in_progress,
               count(*) FILTER (WHERE vs.last_heartbeat_at >= reference.seen_at - interval '5 minutes') AS heartbeats
        FROM public.exam_attempts ea
        CROSS JOIN reference
        LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
        WHERE ea.status = 'IN_PROGRESS'
          AND (p_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = p_period_id)
    ), sessions AS (
        SELECT count(*) AS open_sessions
        FROM public.exam_sessions es
        CROSS JOIN reference
        WHERE es.status = 'AKTIF' AND es.archived_at IS NULL
          AND (p_period_id IS NULL OR es.period_id IS NULL OR es.period_id = p_period_id)
          AND reference.seen_at + p_lookahead >=
              ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - make_interval(mins => reference.lead)
          AND reference.seen_at <=
              (CASE
                 WHEN es.jam_selesai > es.jam_mulai THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta'
                 ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => es.durasi_menit)
               END) + interval '15 minutes'
    )
    SELECT jsonb_build_object(
        'continuity_state', CASE WHEN in_progress + open_sessions > 0 THEN 'ACTIVE' ELSE 'INACTIVE' END,
        'disruptive_ops_blocked', in_progress + open_sessions > 0,
        'active_in_progress_attempts', in_progress, 'open_official_sessions', open_sessions,
        'recent_active_heartbeats', heartbeats, 'period_id', p_period_id, 'server_now', seen_at
    )
    FROM reference, attempts, sessions;
$$;

CREATE OR REPLACE FUNCTION public.rpc_get_exam_continuity_status(p_period_id TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_status JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF COALESCE(public.current_app_role(), '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses status kontinuitas ditolak.' USING ERRCODE = '42501';
    END IF;
    v_status := public.exam_maintenance_read_activity(NULLIF(btrim(p_period_id), ''), interval '0');
    IF v_status->>'continuity_state' = 'INACTIVE'
       AND EXISTS (SELECT 1 FROM public.exam_maintenance_fence) THEN
        RETURN v_status || '{"continuity_state":"UNKNOWN","disruptive_ops_blocked":true}'::jsonb;
    END IF;
    RETURN v_status;
END;
$$;

CREATE FUNCTION public.exam_maintenance_require_quiet(
    p_fence UUID DEFAULT NULL, p_require_inactive BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_status JSONB;
BEGIN
    PERFORM public.exam_maintenance_advisory_lock(TRUE);
    IF EXISTS (
        SELECT 1 FROM public.exam_maintenance_fence
        WHERE fence_id IS DISTINCT FROM p_fence OR actor_user_id IS DISTINCT FROM auth.uid()
           OR actor_session_id IS DISTINCT FROM (current_setting('request.jwt.claims', true)::jsonb->>'sid')::uuid
    ) OR (p_fence IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.exam_maintenance_fence WHERE fence_id = p_fence
    )) THEN
        RAISE EXCEPTION 'Pemeliharaan yang belum dikonfirmasi memblokir operasi.' USING ERRCODE = '55P03';
    END IF;
    v_status := public.exam_maintenance_read_activity(NULL, interval '2 minutes');
    IF p_require_inactive AND v_status->>'continuity_state' IS DISTINCT FROM 'INACTIVE' THEN
        RAISE EXCEPTION 'Ujian aktif atau segera dibuka.' USING ERRCODE = '55P03';
    END IF;
    RETURN v_status;
END;
$$;

CREATE FUNCTION public.rpc_lock_exam_maintenance(p_fence UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF COALESCE(public.current_app_role(), '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses pemeliharaan ditolak.' USING ERRCODE = '42501';
    END IF;
    RETURN public.exam_maintenance_require_quiet(p_fence, FALSE);
END;
$$;

CREATE FUNCTION public.rpc_begin_media_maintenance_fence()
RETURNS UUID
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_fence UUID;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF public.current_app_role() IS DISTINCT FROM 'ADMIN' OR auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Akses rekonsiliasi media ditolak.' USING ERRCODE = '42501';
    END IF;
    PERFORM public.exam_maintenance_require_quiet();
    INSERT INTO public.exam_maintenance_fence (actor_user_id, actor_session_id)
    VALUES (auth.uid(), (current_setting('request.jwt.claims', true)::jsonb->>'sid')::uuid)
    RETURNING fence_id INTO v_fence;
    RETURN v_fence;
END;
$$;

CREATE FUNCTION public.rpc_finish_media_maintenance_fence(p_fence UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF public.current_app_role() IS DISTINCT FROM 'ADMIN' OR auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Akses rekonsiliasi media ditolak.' USING ERRCODE = '42501';
    END IF;
    PERFORM public.exam_maintenance_advisory_lock(TRUE);
    DELETE FROM public.exam_maintenance_fence
    WHERE fence_id = p_fence AND actor_user_id = auth.uid()
      AND actor_session_id = (current_setting('request.jwt.claims', true)::jsonb->>'sid')::uuid;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION public.exam_maintenance_protect_admission()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF TG_TABLE_NAME = 'exam_attempts' THEN
        IF NEW.status <> 'IN_PROGRESS' THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' THEN
            IF ROW(OLD.status, OLD.mode, OLD.sesi_id, OLD.period_id)
                IS NOT DISTINCT FROM ROW(NEW.status, NEW.mode, NEW.sesi_id, NEW.period_id) THEN RETURN NEW; END IF;
        END IF;
    ELSIF TG_TABLE_NAME = 'exam_sessions' THEN
        IF NEW.status <> 'AKTIF' OR NEW.archived_at IS NOT NULL THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME = 'school_settings' THEN
        IF TG_OP = 'DELETE' THEN
            IF lower(btrim(OLD.key)) <> 'exam_checkin_lead_minutes' THEN RETURN OLD; END IF;
        ELSIF lower(btrim(NEW.key)) <> 'exam_checkin_lead_minutes' THEN
            IF TG_OP <> 'UPDATE' THEN RETURN NEW; END IF;
            IF lower(btrim(OLD.key)) <> 'exam_checkin_lead_minutes' THEN RETURN NEW; END IF;
        END IF;
    ELSE
        RAISE EXCEPTION 'Tabel koordinasi tidak terdaftar.' USING ERRCODE = '42501';
    END IF;
    PERFORM public.exam_maintenance_advisory_lock(FALSE);
    IF EXISTS (SELECT 1 FROM public.exam_maintenance_fence) THEN
        RAISE EXCEPTION 'Pemeliharaan belum selesai. Coba kembali setelah panitia mengonfirmasi.' USING ERRCODE = '55P03';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_exam_attempt_maintenance_admission
    BEFORE INSERT OR UPDATE OF status, mode, sesi_id, period_id ON public.exam_attempts
    FOR EACH ROW EXECUTE FUNCTION public.exam_maintenance_protect_admission();
CREATE TRIGGER trg_exam_session_maintenance_admission
    BEFORE INSERT OR UPDATE OF status, archived_at, tanggal, jam_mulai, jam_selesai, durasi_menit ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.exam_maintenance_protect_admission();
CREATE TRIGGER trg_exam_checkin_setting_maintenance
    BEFORE INSERT OR UPDATE OF key, value OR DELETE ON public.school_settings
    FOR EACH ROW EXECUTE FUNCTION public.exam_maintenance_protect_admission();

CREATE FUNCTION public.exam_maintenance_protect_disruptive_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public.exam_maintenance_require_quiet();
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_exam_session_maintenance_delete BEFORE DELETE ON public.exam_sessions
    FOR EACH STATEMENT EXECUTE FUNCTION public.exam_maintenance_protect_disruptive_delete();
CREATE TRIGGER trg_exam_participant_maintenance_delete BEFORE DELETE ON public.exam_participants
    FOR EACH STATEMENT EXECUTE FUNCTION public.exam_maintenance_protect_disruptive_delete();
CREATE TRIGGER trg_exam_room_maintenance_delete BEFORE DELETE ON public.rooms
    FOR EACH STATEMENT EXECUTE FUNCTION public.exam_maintenance_protect_disruptive_delete();
CREATE TRIGGER trg_question_maintenance_delete BEFORE DELETE ON public.questions
    FOR EACH STATEMENT EXECUTE FUNCTION public.exam_maintenance_protect_disruptive_delete();

ALTER FUNCTION public.rpc_admin_archive_operational_exam_data(TEXT)
    RENAME TO exam_maintenance_archive_impl;
CREATE FUNCTION public.rpc_admin_archive_operational_exam_data(p_reason TEXT DEFAULT 'OPERATIONAL_CLEAN_RESET')
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF (public.rpc_lock_exam_maintenance()->>'continuity_state') IS DISTINCT FROM 'INACTIVE' THEN
        RAISE EXCEPTION 'Ujian aktif atau segera dibuka.' USING ERRCODE = '55P03';
    END IF;
    RETURN public.exam_maintenance_archive_impl(p_reason);
END;
$$;

ALTER FUNCTION public.rpc_sl5_retire_exam_media_asset(TEXT, TEXT)
    RENAME TO exam_maintenance_retire_media_impl;
CREATE FUNCTION public.rpc_sl5_retire_exam_media_asset(p_object_key TEXT, p_reason TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF (public.rpc_lock_exam_maintenance()->>'continuity_state') IS DISTINCT FROM 'INACTIVE' THEN
        RAISE EXCEPTION 'Ujian aktif atau segera dibuka.' USING ERRCODE = '55P03';
    END IF;
    RETURN public.exam_maintenance_retire_media_impl(p_object_key, p_reason);
END;
$$;

REVOKE ALL ON FUNCTION
    public.exam_maintenance_advisory_lock(BOOLEAN), public.exam_maintenance_read_activity(TEXT, INTERVAL),
    public.exam_maintenance_require_quiet(UUID, BOOLEAN), public.exam_maintenance_protect_admission(),
    public.exam_maintenance_protect_disruptive_delete(), public.exam_maintenance_archive_impl(TEXT),
    public.exam_maintenance_retire_media_impl(TEXT, TEXT), public.rpc_lock_exam_maintenance(UUID),
    public.rpc_begin_media_maintenance_fence(), public.rpc_finish_media_maintenance_fence(UUID),
    public.rpc_admin_archive_operational_exam_data(TEXT), public.rpc_sl5_retire_exam_media_asset(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION
    public.rpc_lock_exam_maintenance(UUID), public.rpc_begin_media_maintenance_fence(),
    public.rpc_finish_media_maintenance_fence(UUID), public.rpc_admin_archive_operational_exam_data(TEXT),
    public.rpc_sl5_retire_exam_media_asset(TEXT, TEXT)
    TO authenticated;
