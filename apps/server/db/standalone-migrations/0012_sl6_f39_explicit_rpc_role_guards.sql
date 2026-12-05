-- Migration SL6 F39 (step 32 / 0012, forward-only append-only)
-- Steps 1..31 (including 0011, already applied on both staging databases) are never edited.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* objects).
-- Executed as mas_migrator (STANDALONE_POST_HARDENING). No data is read for change, deleted or rewritten.
--
-- F39: the SL2-R05 security audit found two SECURITY DEFINER wrappers added in step 31 that delegated authorization
-- entirely to their callee and therefore carried no explicit role guard of their own:
--   public.rpc_issue_proctor_token(UUID, TEXT, INT)
--   public.rpc_sl6_admin_preview_exam_period_duplicate(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN)
-- Both now fail closed BEFORE delegation or any write. The delegated checks remain as defense in depth.
-- Signatures, defaults, return contracts, SECURITY DEFINER, owner, search_path and grants are unchanged.

-- A. Legacy manual-token issuance wrapper. Guard mirrors the accepted SL4 core contract exactly
--    (0007 rpc_issue_proctor_token): official JWT environment, a valid current role, and either school-wide Admin
--    authority or proctor authority for this exact attempt (dual-role staff only through a valid supervisory
--    assignment, as decided by public.is_proctor_for_attempt). Everything after the guard is the step-31 body.
CREATE OR REPLACE FUNCTION public.rpc_issue_proctor_token(
    p_attempt_id UUID,
    p_purpose TEXT,
    p_ttl_minutes INT DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
    v_res  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL
       OR v_role IS NULL
       OR NOT (v_role = 'ADMIN' OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;

    v_res := public._sl4_issue_proctor_token_core(p_attempt_id, p_purpose, p_ttl_minutes);
    UPDATE public.violation_states
    SET active_qr_hash           = NULL,
        unlock_issuer_user_id    = NULL,
        unlock_issuer_role       = NULL,
        unlock_issuer_proctor_id = NULL,
        unlock_incident_key      = NULL,
        unlock_last_state        = 'ISSUED',
        unlock_last_state_at     = now()
    WHERE attempt_id = p_attempt_id;
    RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT) TO authenticated;

-- B. Read-only period-duplication preview. Explicit Admin guard before delegating to the (also guarded) duplication
--    function with p_dry_run forced to TRUE, so no period, session or other row is ever created from here.
CREATE OR REPLACE FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(
    p_source_period_id TEXT,
    p_new_period_id TEXT,
    p_nama_periode TEXT,
    p_academic_year TEXT,
    p_semester TEXT,
    p_exam_type TEXT,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_day_offset INT DEFAULT 0,
    p_copy_sessions BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS DISTINCT FROM 'ADMIN' THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin yang dapat melihat pratinjau duplikasi periode ujian'
            USING ERRCODE = '42501';
    END IF;
    RETURN public.rpc_sl6_admin_duplicate_exam_period(
        p_source_period_id, p_new_period_id, p_nama_periode, p_academic_year, p_semester, p_exam_type,
        p_start_date, p_end_date, p_day_offset, p_copy_sessions, TRUE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN)
    TO authenticated;
