-- Migration SL4 Extension (step 28 / 0008, forward-only append-only)
-- Preserves all first 27 migrations (migrations/*.sql + 0001..0007) byte-for-byte.
-- Safe for PostgreSQL 16.16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS,
-- no auth.* functions created).
--
-- Implements F19 (Narrow Examination Recovery Grant Lifecycle):
--   1. `public.exam_recovery_grants`: dedicated server-owned grant table strictly bound to exact
--      `attempt_id`, `transfer_id` (where `tr.exam_attempt_id = attempt_id`), `student_user_id`,
--      authorized `old_session_id` + `new_session_id`, authoritative reset generation (`expected_reset_count`,
--      `expected_answer_reset_at`), supervisor issuer, bounded expiry, and one-time consumption state.
--   2. `public.rpc_authorize_exam_recovery_grant(...)`: explicit ADMIN / room-assigned PENGAWAS RPC that
--      rejects generic account transfers (`tr.exam_attempt_id IS NULL`), cross-attempt transfers, non-COMPLETED
--      transfers, inactive/fenced sessions, blocked/stopped attempts, and expired deadlines.
--   3. Hardened `public.rpc_reconcile_supervised_answers(..., p_recovery_grant_id UUID DEFAULT NULL)`:
--      removes ALL implicit fallback to recent `auth.session_transfer_records` rows, validates live session
--      in `auth.sessions`, rejects fenced/old/third sessions, invalidates stale grants on reset, enforces
--      bounded expiry and atomic consume-once + idempotent same-nonce replay (preventing repeated
--      unauthorized continuity_nonce rotation), and preserves deadline, block, and revision integrity.

-- ============================================================================
-- 1. Examination Recovery Grants Table (`public.exam_recovery_grants`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_recovery_grants (
    id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_id                 UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    transfer_id                UUID NOT NULL REFERENCES auth.session_transfer_records(id) ON DELETE RESTRICT,
    student_user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    old_session_id             UUID NOT NULL REFERENCES auth.sessions(id) ON DELETE RESTRICT,
    new_session_id             UUID NOT NULL REFERENCES auth.sessions(id) ON DELETE RESTRICT,
    expected_reset_count       INT NOT NULL DEFAULT 0 CHECK (expected_reset_count >= 0),
    expected_answer_reset_at   TIMESTAMPTZ,
    authorized_by_user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    authorized_by_role         TEXT NOT NULL CHECK (authorized_by_role IN ('ADMIN', 'PENGAWAS')),
    reason                     TEXT NOT NULL CHECK (btrim(reason) <> ''),
    status                     TEXT NOT NULL DEFAULT 'ISSUED'
                               CHECK (status IN ('ISSUED', 'CONSUMED', 'REVOKED', 'EXPIRED')),
    rotated_to_nonce           TEXT,
    consumed_at                TIMESTAMPTZ,
    revoked_at                 TIMESTAMPTZ,
    expires_at                 TIMESTAMPTZ NOT NULL,
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (old_session_id <> new_session_id),
    CHECK (rotated_to_nonce IS NULL OR rotated_to_nonce ~ '^[A-Za-z0-9._:-]{8,128}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sl4_exam_recovery_grants_transfer
    ON public.exam_recovery_grants (transfer_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sl4_exam_recovery_grants_active_attempt
    ON public.exam_recovery_grants (attempt_id)
    WHERE status = 'ISSUED';

CREATE INDEX IF NOT EXISTS idx_sl4_exam_recovery_grants_lookup
    ON public.exam_recovery_grants (attempt_id, new_session_id, status);

DROP TRIGGER IF EXISTS trg_exam_recovery_grants_updated_at ON public.exam_recovery_grants;
CREATE TRIGGER trg_exam_recovery_grants_updated_at
    BEFORE UPDATE ON public.exam_recovery_grants
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.exam_recovery_grants ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.exam_recovery_grants
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 2. Explicit Supervisor Authorization RPC (`public.rpc_authorize_exam_recovery_grant`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_authorize_exam_recovery_grant(
    p_attempt_id UUID,
    p_transfer_id UUID,
    p_reason TEXT,
    p_ttl_minutes INT DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role         TEXT := public.current_app_role();
    v_is_admin     BOOLEAN := (v_role = 'ADMIN');
    v_uid          UUID := (SELECT auth.uid());
    v_claims       JSONB := auth.jwt();
    v_sid_text     TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid          UUID;
    v_now          TIMESTAMPTZ := now();
    v_reason       TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
    v_ttl_mins     INT := LEAST(120, GREATEST(1, COALESCE(p_ttl_minutes, 30)));
    v_actor_sess   auth.sessions%ROWTYPE;
    v_ea           public.exam_attempts%ROWTYPE;
    v_vs           public.violation_states%ROWTYPE;
    v_stu          public.students%ROWTYPE;
    v_tr           auth.session_transfer_records%ROWTYPE;
    v_old_sess     auth.sessions%ROWTYPE;
    v_new_sess     auth.sessions%ROWTYPE;
    v_grant        public.exam_recovery_grants%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'PENGAWAS')
       OR v_uid IS NULL
       OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas aktif yang berwenang memberi hibah pemulihan ujian.'
            USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    IF p_attempt_id IS NULL OR p_transfer_id IS NULL OR v_reason IS NULL THEN
        RAISE EXCEPTION 'p_attempt_id, p_transfer_id, dan p_reason wajib diisi valid.' USING ERRCODE = '22023';
    END IF;

    -- Lock caller session first (consistent with SL3 lock ordering)
    SELECT * INTO v_actor_sess
    FROM auth.sessions s
    WHERE s.id = v_sid
      AND s.user_id = v_uid
      AND s.status = 'ACTIVE'
      AND s.fenced_at IS NULL
      AND s.expires_at > v_now
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi staf pengotorisasi tidak lagi aktif atau telah dialihkan.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % tidak ditemukan.', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: percobaan ujian di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;

    IF NOT (v_is_admin OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak ditugaskan pada ruang ujian peserta ini.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_stu
    FROM public.students s
    WHERE s.id_siswa = v_ea.id_siswa;

    IF NOT FOUND OR v_stu.auth_user_id IS NULL THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'STUDENT_ACCOUNT_NOT_LINKED',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_tr
    FROM auth.session_transfer_records tr
    WHERE tr.id = p_transfer_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'RECOVERY_TRANSFER_NOT_FOUND',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    IF v_tr.target_user_id IS DISTINCT FROM v_stu.auth_user_id THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'TRANSFER_TARGET_MISMATCH',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    -- Reject generic account transfers (exam_attempt_id IS NULL) explicitly
    IF v_tr.exam_attempt_id IS NULL THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'GENERIC_TRANSFER_FORBIDDEN',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    IF v_tr.exam_attempt_id IS DISTINCT FROM p_attempt_id THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'CROSS_ATTEMPT_GRANT_FORBIDDEN',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    IF v_tr.status <> 'COMPLETED'
       OR COALESCE(v_tr.hold_active, TRUE)
       OR v_tr.transfer_ticket_consumed_at IS NULL
       OR v_tr.new_session_id IS NULL
       OR v_tr.old_session_id = v_tr.new_session_id
    THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'TRANSFER_NOT_COMPLETED',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    -- Deterministic lock ordering: auth.sessions (ordered by UUID) -> auth.session_transfer_records -> exam_attempts -> violation_states -> exam_recovery_grants
    PERFORM 1
    FROM auth.sessions s
    WHERE s.id IN (v_tr.old_session_id, v_tr.new_session_id)
    ORDER BY s.id
    FOR SHARE;

    SELECT * INTO v_old_sess FROM auth.sessions WHERE id = v_tr.old_session_id;
    SELECT * INTO v_new_sess FROM auth.sessions WHERE id = v_tr.new_session_id;

    IF v_new_sess.id IS NULL
       OR v_new_sess.user_id IS DISTINCT FROM v_stu.auth_user_id
       OR v_new_sess.status <> 'ACTIVE'
       OR v_new_sess.fenced_at IS NOT NULL
       OR v_new_sess.expires_at <= v_now
       OR (v_old_sess.id IS NOT NULL AND v_old_sess.status = 'ACTIVE' AND v_old_sess.fenced_at IS NULL)
    THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'RECOVERY_SESSION_MISMATCH',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_tr
    FROM auth.session_transfer_records tr
    WHERE tr.id = p_transfer_id
    FOR UPDATE;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status <> 'IN_PROGRESS' OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    IF COALESCE(v_vs.is_blocked, FALSE) THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'ATTEMPT_BLOCKED',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'EXAM_DEADLINE_EXPIRED',
            'attempt_id', p_attempt_id,
            'deadline_at', v_ea.deadline_at,
            'server_now', v_now
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.exam_recovery_grants g WHERE g.transfer_id = p_transfer_id) THEN
        RETURN jsonb_build_object(
            'granted', FALSE,
            'error_code', 'RECOVERY_GRANT_ALREADY_ISSUED',
            'attempt_id', p_attempt_id,
            'server_now', v_now
        );
    END IF;

    -- Revoke any prior unconsumed grant on the same attempt when issuing a newer replacement grant
    UPDATE public.exam_recovery_grants
    SET status = 'REVOKED',
        revoked_at = v_now
    WHERE attempt_id = p_attempt_id
      AND status = 'ISSUED';

    INSERT INTO public.exam_recovery_grants (
        attempt_id,
        transfer_id,
        student_user_id,
        old_session_id,
        new_session_id,
        expected_reset_count,
        expected_answer_reset_at,
        authorized_by_user_id,
        authorized_by_role,
        reason,
        status,
        expires_at
    )
    VALUES (
        p_attempt_id,
        p_transfer_id,
        v_stu.auth_user_id,
        v_tr.old_session_id,
        v_tr.new_session_id,
        COALESCE(v_ea.reset_count, 0),
        v_ea.answer_reset_at,
        v_uid,
        v_role,
        v_reason,
        'ISSUED',
        v_now + make_interval(mins => v_ttl_mins)
    )
    RETURNING * INTO v_grant;

    INSERT INTO public.activity_logs (
        attempt_id,
        sesi_id,
        paket_id,
        id_siswa,
        nama,
        kelas,
        ruang_id,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        p_attempt_id,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_stu.nama, v_ea.id_siswa),
        COALESCE(NULLIF(btrim(v_stu.kelas), ''), '-'),
        v_ea.ruang_id,
        'EXAM_RECOVERY_GRANT_AUTHORIZED',
        format(
            'Otorisasi hibah pemulihan ujian (%s) terikat sesi baru=%s gen_reset=%s hingga %s',
            v_grant.id, v_grant.new_session_id, v_grant.expected_reset_count, v_grant.expires_at
        ),
        v_uid
    );

    RETURN jsonb_build_object(
        'granted', TRUE,
        'grant_id', v_grant.id,
        'attempt_id', v_grant.attempt_id,
        'transfer_id', v_grant.transfer_id,
        'old_session_id', v_grant.old_session_id,
        'new_session_id', v_grant.new_session_id,
        'expected_reset_count', v_grant.expected_reset_count,
        'expected_answer_reset_at', v_grant.expected_answer_reset_at,
        'status', v_grant.status,
        'expires_at', v_grant.expires_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_authorize_exam_recovery_grant(UUID, UUID, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_authorize_exam_recovery_grant(UUID, UUID, TEXT, INT)
    TO authenticated;

-- ============================================================================
-- 3. Narrowed Reconcile RPC (`public.rpc_reconcile_supervised_answers`, zero fallback)
-- ============================================================================
DROP FUNCTION IF EXISTS public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID);

CREATE OR REPLACE FUNCTION public.rpc_reconcile_supervised_answers(
    p_attempt_id UUID,
    p_answers JSONB,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_recovery_grant_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role           TEXT := public.current_app_role();
    v_uid            UUID := (SELECT auth.uid());
    v_claims         JSONB := auth.jwt();
    v_sid_text       TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid            UUID;
    v_sess           auth.sessions%ROWTYPE;
    v_old_sess       auth.sessions%ROWTYPE;
    v_ea             public.exam_attempts%ROWTYPE;
    v_vs             public.violation_states%ROWTYPE;
    v_student        public.students%ROWTYPE;
    v_grant          public.exam_recovery_grants%ROWTYPE;
    v_now            TIMESTAMPTZ := now();
    v_req_nonce      TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
    v_consume_grant  BOOLEAN := FALSE;
    v_grant_replayed BOOLEAN := FALSE;
    v_merge_res      JSONB;
    v_merged         INT := 0;
    v_replays        INT := 0;
    v_stale          INT := 0;
    v_max_rev        INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL OR v_uid IS NULL OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak untuk rekonsiliasi jawaban.' USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    IF v_role <> 'SISWA' THEN
        RAISE EXCEPTION 'Akses ditolak: staf (ADMIN/PENGAWAS) dilarang menyunting atau menyisipkan jawaban peserta.'
            USING ERRCODE = '42501';
    END IF;

    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RAISE EXCEPTION 'Payload jawaban (p_answers) wajib berupa array JSON.' USING ERRCODE = '22023';
    END IF;

    -- Verify active un-fenced caller session (and referenced grant old session if provided) BEFORE locking exam rows
    SELECT * INTO v_sess
    FROM auth.sessions s
    WHERE s.id = v_sid
      AND s.user_id = v_uid
      AND s.status = 'ACTIVE'
      AND s.fenced_at IS NULL
      AND s.expires_at > v_now
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi peserta tidak lagi aktif atau telah dialihkan.' USING ERRCODE = '42501';
    END IF;

    IF p_recovery_grant_id IS NOT NULL THEN
        SELECT g.old_session_id INTO v_grant.old_session_id
        FROM public.exam_recovery_grants g
        WHERE g.id = p_recovery_grant_id;

        IF v_grant.old_session_id IS NOT NULL THEN
            SELECT * INTO v_old_sess
            FROM auth.sessions s
            WHERE s.id = v_grant.old_session_id
            FOR SHARE;
        END IF;
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF NOT FOUND OR v_ea.id_siswa IS DISTINCT FROM public.current_student_id() THEN
        RAISE EXCEPTION 'Akses ditolak untuk rekonsiliasi jawaban.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status <> 'IN_PROGRESS' OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'reason', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    IF COALESCE(v_vs.is_blocked, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', 'ATTEMPT_BLOCKED',
            'reason', 'ATTEMPT_BLOCKED',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'is_blocked', TRUE,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL' AND v_vs.pending_grace_until IS NOT NULL THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', 'GRACE_VERIFICATION_PENDING',
            'reason', 'GRACE_VERIFICATION_PENDING',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'is_blocked', FALSE,
            'pending_grace_until', v_vs.pending_grace_until,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', 'EXAM_DEADLINE_EXPIRED',
            'reason', 'EXAM_DEADLINE_EXPIRED',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'deadline_at', v_ea.deadline_at,
            'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    IF v_ea.answer_reset_at IS NOT NULL
       AND (p_expected_answer_reset_at IS NULL OR p_expected_answer_reset_at < v_ea.answer_reset_at)
    THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', 'STALE_BEFORE_RESET',
            'reason', 'STALE_BEFORE_RESET',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    IF (COALESCE(v_ea.reset_count, 0) > 0 AND p_expected_reset_count IS DISTINCT FROM COALESCE(v_ea.reset_count, 0))
       OR (p_expected_reset_count IS NOT NULL AND p_expected_reset_count IS DISTINCT FROM COALESCE(v_ea.reset_count, 0))
    THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', 'RESET_GENERATION_MISMATCH',
            'reason', 'RESET_GENERATION_MISMATCH',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    -- F19: Strictly require EITHER exact active continuity_nonce OR an explicit verified `exam_recovery_grants` record.
    -- NEVER fall back implicitly to `auth.session_transfer_records`!
    IF p_recovery_grant_id IS NULL THEN
        IF v_req_nonce IS NULL OR v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'CONTINUITY_NONCE_MISMATCH',
                'reason', 'CONTINUITY_NONCE_MISMATCH',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;
    ELSE
        SELECT * INTO v_grant
        FROM public.exam_recovery_grants g
        WHERE g.id = p_recovery_grant_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'RECOVERY_GRANT_INVALID',
                'reason', 'RECOVERY_GRANT_INVALID',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        IF v_grant.attempt_id IS DISTINCT FROM p_attempt_id THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'CROSS_ATTEMPT_GRANT_FORBIDDEN',
                'reason', 'CROSS_ATTEMPT_GRANT_FORBIDDEN',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        IF v_grant.student_user_id IS DISTINCT FROM v_uid
           OR v_grant.new_session_id IS DISTINCT FROM v_sid
           OR v_grant.old_session_id = v_sid
        THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'RECOVERY_SESSION_MISMATCH',
                'reason', 'RECOVERY_SESSION_MISMATCH',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        -- Never permit a recovery flow while fenced old session remains ACTIVE (locked before exam rows)
        IF v_old_sess.id IS NOT NULL AND v_old_sess.status = 'ACTIVE' AND v_old_sess.fenced_at IS NULL THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'RECOVERY_SESSION_MISMATCH',
                'reason', 'RECOVERY_SESSION_MISMATCH',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        -- Bind grant to authoritative attempt reset generation
        IF v_grant.expected_reset_count IS DISTINCT FROM COALESCE(v_ea.reset_count, 0)
           OR v_grant.expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at
        THEN
            IF v_grant.status = 'ISSUED' THEN
                UPDATE public.exam_recovery_grants
                SET status = 'REVOKED',
                    revoked_at = v_now
                WHERE id = v_grant.id;
            END IF;
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'RECOVERY_GRANT_STALE_RESET',
                'reason', 'RECOVERY_GRANT_STALE_RESET',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        IF v_now > v_grant.expires_at OR v_grant.status IN ('EXPIRED', 'REVOKED') THEN
            IF v_grant.status = 'ISSUED' AND v_now > v_grant.expires_at THEN
                UPDATE public.exam_recovery_grants
                SET status = 'EXPIRED'
                WHERE id = v_grant.id;
            END IF;
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'RECOVERY_GRANT_EXPIRED',
                'reason', 'RECOVERY_GRANT_EXPIRED',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        IF v_req_nonce IS NULL OR v_req_nonce !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE,
                'error_code', 'INVALID_CONTINUITY_NONCE',
                'reason', 'INVALID_CONTINUITY_NONCE',
                'attempt_id', p_attempt_id,
                'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;

        IF v_grant.status = 'ISSUED' THEN
            v_consume_grant := TRUE;
        ELSIF v_grant.status = 'CONSUMED' THEN
            -- Replay ONLY permitted for identical bound `rotated_to_nonce`; prevent repeated nonce rotation!
            IF v_grant.rotated_to_nonce IS NOT DISTINCT FROM v_req_nonce
               AND v_ea.continuity_nonce IS NOT DISTINCT FROM v_req_nonce
            THEN
                v_grant_replayed := TRUE;
            ELSE
                RETURN jsonb_build_object(
                    'reconciled', FALSE,
                    'error_code', 'RECOVERY_GRANT_ALREADY_CONSUMED',
                    'reason', 'RECOVERY_GRANT_ALREADY_CONSUMED',
                    'attempt_id', p_attempt_id,
                    'is_blocked', FALSE,
                    'answer_reset_at', v_ea.answer_reset_at,
                    'reset_count', COALESCE(v_ea.reset_count, 0),
                    'server_now', v_now
                );
            END IF;
        END IF;
    END IF;

    v_merge_res := public._merge_answer_payload_detailed(p_attempt_id, v_ea.paket_id, p_answers, 'BEACON_FLUSH');
    v_replays := COALESCE((v_merge_res ->> 'idempotent_replays')::int, 0);
    v_stale   := COALESCE((v_merge_res ->> 'stale_rejected')::int, 0);

    IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
            'reason', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
            'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
            'attempt_id', p_attempt_id,
            'upserted_count', 0,
            'idempotent_replays', v_replays,
            'stale_rejected', v_stale,
            'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'server_now', v_now
        );
    END IF;

    v_merged := COALESCE((v_merge_res ->> 'upserted_count')::int, 0);

    IF v_consume_grant THEN
        UPDATE public.exam_attempts
        SET continuity_nonce = v_req_nonce
        WHERE id = p_attempt_id
        RETURNING * INTO v_ea;

        UPDATE public.exam_recovery_grants
        SET status           = 'CONSUMED',
            consumed_at      = v_now,
            rotated_to_nonce = v_req_nonce
        WHERE id = v_grant.id
          AND status = 'ISSUED'
        RETURNING * INTO v_grant;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Hibah pemulihan ujian gagal dikonsumsi secara atomik.' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    SELECT COALESCE(max(revision), 0) INTO v_max_rev
    FROM public.exam_answers
    WHERE attempt_id = p_attempt_id;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    INSERT INTO public.activity_logs (
        attempt_id,
        sesi_id,
        paket_id,
        id_siswa,
        nama,
        kelas,
        ruang_id,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        p_attempt_id,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa),
        COALESCE(NULLIF(btrim(v_student.kelas), ''), '-'),
        v_ea.ruang_id,
        'SUPERVISED_ANSWER_RECONCILE',
        format(
            'Rekonsiliasi jawaban terkontrol (%s diperbarui, %s replay, %s usang ditolak, grant=%s, consumed=%s, grant_replay=%s)',
            v_merged, v_replays, v_stale, COALESCE(v_grant.id::text, 'NONE'), v_consume_grant, v_grant_replayed
        ),
        v_uid
    );

    RETURN jsonb_build_object(
        'reconciled', TRUE,
        'attempt_id', p_attempt_id,
        'upserted_count', v_merged,
        'idempotent_replays', v_replays,
        'stale_rejected', v_stale,
        'highest_revision', v_max_rev,
        'is_blocked', FALSE,
        'recovery_grant_id', v_grant.id,
        'grant_consumed_now', v_consume_grant,
        'grant_replayed', v_grant_replayed,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', COALESCE(v_ea.reset_count, 0),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID)
    TO authenticated;
