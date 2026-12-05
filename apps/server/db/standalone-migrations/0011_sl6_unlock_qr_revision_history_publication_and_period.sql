-- Migration SL6 final enhancement (step 31 / 0011, forward-only append-only)
-- Preserves all 30 earlier steps byte-for-byte (0001..0010 are never edited). Superseded behaviour is introduced only via
-- new objects, ALTER ... ADD COLUMN IF NOT EXISTS, function RENAME + wrapper, and CREATE OR REPLACE of NEW functions.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* objects).
-- Executed as mas_migrator (STANDALONE_POST_HARDENING). No row of official/historical data is deleted or rewritten.
--
-- Scope (owner-approved SL6 final enhancement, technically required server support only):
--   F01  ONE single-use unlock authorization shared by the existing 6-digit manual token and a new high-entropy QR
--        credential (extends the accepted SL4 violation_states token contract). Binding: attempt (student, session,
--        room), lock incident (pending_reason + violation_count), issuer identity + issuer authority re-checked at
--        redemption, expiry, unused state. Atomic consumption under the existing row lock; replacement and
--        cancellation invalidate both credentials. The active account session is enforced by SAS at redemption
--        (verified, single active session); the auth schema stays isolated from public functions by design.
--   F08  Recovery context for supervised device replacement (SL3 session transfer + SL4 continuity), staff-scoped.
--   F09  Server-authoritative package publication gate (status -> AKTIF) + on-demand publication check.
--   F17  Safe exam-period duplication: new DRAFT period + DRAFT sessions with fresh entrance tokens; preview (dry run)
--        by default; never copies participants, assignments, attempts, answers, results or incidents.
--   F19  Persistent LCR revision history list (bounded keyset pagination, subject / room scoped, no keys or reasons).

-- ============================================================================
-- 1. Unlock authorization (F01): columns on the existing per-attempt token row
-- ============================================================================
ALTER TABLE public.violation_states
    ADD COLUMN IF NOT EXISTS active_qr_hash           TEXT,
    ADD COLUMN IF NOT EXISTS unlock_issuer_user_id    UUID,
    ADD COLUMN IF NOT EXISTS unlock_issuer_role       TEXT,
    ADD COLUMN IF NOT EXISTS unlock_issuer_proctor_id TEXT,
    ADD COLUMN IF NOT EXISTS unlock_incident_key      TEXT,
    ADD COLUMN IF NOT EXISTS unlock_last_state        TEXT,
    ADD COLUMN IF NOT EXISTS unlock_last_state_at     TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'violation_states_sl6_unlock_state_check'
          AND conrelid = 'public.violation_states'::regclass
    ) THEN
        ALTER TABLE public.violation_states
            ADD CONSTRAINT violation_states_sl6_unlock_state_check CHECK (
                unlock_last_state IS NULL OR unlock_last_state IN (
                    'ISSUED', 'CONSUMED_TOKEN', 'CONSUMED_QR', 'CANCELLED', 'REPLACED', 'INVALIDATED'
                )
            );
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'violation_states_sl6_unlock_issuer_role_check'
          AND conrelid = 'public.violation_states'::regclass
    ) THEN
        ALTER TABLE public.violation_states
            ADD CONSTRAINT violation_states_sl6_unlock_issuer_role_check CHECK (
                unlock_issuer_role IS NULL OR unlock_issuer_role IN ('ADMIN', 'PENGAWAS')
            );
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public._sl6_unlock_incident_key(p_pending_reason TEXT, p_violation_count INT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT COALESCE(NULLIF(btrim(COALESCE(p_pending_reason, '')), ''), '-') || ':' || COALESCE(p_violation_count, 0)::text;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_incident_key(TEXT, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Issuer authority is re-evaluated from durable records at redemption time (not from the issuer's JWT).
CREATE OR REPLACE FUNCTION public._sl6_unlock_issuer_authorized(
    p_attempt_id UUID,
    p_issuer_role TEXT,
    p_issuer_user_id UUID,
    p_issuer_proctor_id TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN p_issuer_role = 'ADMIN' THEN EXISTS (
            SELECT 1 FROM public.user_roles ur
            WHERE ur.user_id = p_issuer_user_id AND ur.role = 'ADMIN' AND ur.active = TRUE
        )
        WHEN p_issuer_role = 'PENGAWAS' THEN p_issuer_proctor_id IS NOT NULL AND EXISTS (
            SELECT 1
            FROM public.exam_attempts ea
            JOIN public.proctor_session_assignments psa ON psa.sesi_id = ea.sesi_id
            JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
            JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
            JOIN public.proctors pr ON pr.id_pengawas = psa.id_pengawas
            WHERE ea.id = p_attempt_id
              AND ea.mode = 'OFFICIAL'
              AND psa.id_pengawas = p_issuer_proctor_id
              AND public.are_rooms_in_same_physical_room(psa.ruang_id, ea.ruang_id)
              AND psa.status = 'AKTIF'
              AND psa.archived_at IS NULL
              AND es.archived_at IS NULL
              AND rm.archived_at IS NULL
              AND pr.status = 'AKTIF'
              AND COALESCE(pr.is_proctor, FALSE) = TRUE
        )
        ELSE FALSE
    END;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_issuer_authorized(UUID, TEXT, UUID, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- The accepted SL4 issue/redeem bodies are kept verbatim as internal cores (renamed, never edited); the public names
-- become thin wrappers so every redemption path enforces the SL6 binding and clears BOTH credentials.
DO $$
BEGIN
    IF to_regprocedure('public._sl4_issue_proctor_token_core(uuid, text, integer)') IS NULL THEN
        ALTER FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT) RENAME TO _sl4_issue_proctor_token_core;
    END IF;
    IF to_regprocedure('public._sl4_redeem_proctor_token_core(uuid, text, text)') IS NULL THEN
        ALTER FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) RENAME TO _sl4_redeem_proctor_token_core;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._sl4_issue_proctor_token_core(UUID, TEXT, INT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON FUNCTION public._sl4_redeem_proctor_token_core(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Legacy issuance (manual token only): unchanged result contract; any outstanding QR credential is invalidated.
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
    v_res JSONB;
BEGIN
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

-- Clears both credentials of the current authorization and records why (used by every invalidation path).
CREATE OR REPLACE FUNCTION public._sl6_unlock_invalidate(p_attempt_id UUID, p_state TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    UPDATE public.violation_states
    SET active_token_hash      = NULL,
        token_purpose          = NULL,
        token_expires_at       = NULL,
        active_token_issued_at = NULL,
        active_qr_hash         = NULL,
        unlock_last_state      = p_state,
        unlock_last_state_at   = now()
    WHERE attempt_id = p_attempt_id;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_invalidate(UUID, TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- After a failed redemption: once the core has cleared the token (expired / exhausted), drop the QR credential too and
-- record that the issued authorization is no longer usable (the status view never reports a dead "ISSUED").
CREATE OR REPLACE FUNCTION public._sl6_unlock_settle_cleared(p_attempt_id UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    UPDATE public.violation_states
    SET active_qr_hash       = NULL,
        unlock_last_state    = CASE WHEN unlock_last_state = 'ISSUED' THEN 'INVALIDATED' ELSE unlock_last_state END,
        unlock_last_state_at = CASE WHEN unlock_last_state = 'ISSUED' THEN now() ELSE unlock_last_state_at END
    WHERE attempt_id = p_attempt_id AND active_token_hash IS NULL;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_settle_cleared(UUID) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Binding check shared by the manual and QR redemption paths (row must already be locked by the caller).
CREATE OR REPLACE FUNCTION public._sl6_unlock_binding_violation(p_attempt_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_vs public.violation_states%ROWTYPE;
BEGIN
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id;
    IF NOT FOUND OR v_vs.unlock_issuer_role IS NULL THEN
        RETURN NULL; -- legacy manual token (accepted SL4 contract): no SL6 binding recorded
    END IF;
    IF v_vs.unlock_incident_key IS DISTINCT FROM public._sl6_unlock_incident_key(v_vs.pending_reason, v_vs.violation_count) THEN
        RETURN 'UNLOCK_INCIDENT_CHANGED';
    END IF;
    IF NOT public._sl6_unlock_issuer_authorized(
        p_attempt_id, v_vs.unlock_issuer_role, v_vs.unlock_issuer_user_id, v_vs.unlock_issuer_proctor_id
    ) THEN
        RETURN 'UNLOCK_ISSUER_NOT_AUTHORIZED';
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_binding_violation(UUID) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Manual 6-digit redemption (same signature and result contract as SL4) with the SL6 binding enforced.
CREATE OR REPLACE FUNCTION public.rpc_redeem_proctor_token(
    p_attempt_id UUID,
    p_token_code TEXT,
    p_new_continuity_nonce TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_violation TEXT;
    v_res       JSONB;
    v_vs        public.violation_states%ROWTYPE;
BEGIN
    -- Environment + ownership BEFORE any lock or write: a student can never touch another student's authorization.
    PERFORM public.assert_official_jwt_env();
    IF NOT EXISTS (
        SELECT 1 FROM public.exam_attempts ea WHERE ea.id = p_attempt_id AND ea.id_siswa = public.current_student_id()
    ) THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;
    -- Same lock order as the accepted core (exam_attempts, then violation_states) to rule out lock-order deadlocks.
    PERFORM 1 FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    IF FOUND AND v_vs.active_token_hash IS NOT NULL AND v_vs.token_expires_at >= now() THEN
        v_violation := public._sl6_unlock_binding_violation(p_attempt_id);
        IF v_violation IS NOT NULL THEN
            PERFORM public._sl6_unlock_invalidate(p_attempt_id, 'INVALIDATED');
            RETURN jsonb_build_object(
                'redeemed', FALSE,
                'error_code', v_violation,
                'message', 'Otorisasi buka kunci ini tidak berlaku lagi. Minta Pengawas Ruang menerbitkan kode baru.',
                'invalidated', TRUE,
                'server_now', now()
            );
        END IF;
    END IF;

    v_res := public._sl4_redeem_proctor_token_core(p_attempt_id, p_token_code, p_new_continuity_nonce);

    IF COALESCE((v_res ->> 'redeemed')::boolean, FALSE) THEN
        UPDATE public.violation_states
        SET active_qr_hash       = NULL,
            unlock_last_state    = 'CONSUMED_TOKEN',
            unlock_last_state_at = now()
        WHERE attempt_id = p_attempt_id;
    ELSE
        -- Expired / exhausted manual tokens are cleared by the core; never leave a dangling QR credential behind.
        PERFORM public._sl6_unlock_settle_cleared(p_attempt_id);
    END IF;
    RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) TO authenticated;

-- Staff issuance of ONE authorization usable once, either by the manual token or by the QR credential.
-- QR payload format: MGU1.<6-digit token>.<32 uppercase hex secret> (QR alphanumeric mode, no PII). Only the SHA-256 of
-- the secret is stored; the raw secret and token are returned once to the issuing staff member and never logged.
CREATE OR REPLACE FUNCTION public.rpc_sl6_issue_exam_unlock(
    p_attempt_id UUID,
    p_purpose TEXT,
    p_ttl_seconds INT DEFAULT 90
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT := public.current_app_role();
    v_ttl      INT := LEAST(300, GREATEST(30, COALESCE(p_ttl_seconds, 90)));
    v_prev     public.violation_states%ROWTYPE;
    v_had_prev BOOLEAN := FALSE;
    v_core     JSONB;
    v_secret   TEXT;
    v_expires  TIMESTAMPTZ;
    v_vs       public.violation_states%ROWTYPE;
    v_ea       public.exam_attempts%ROWTYPE;
    v_student  public.students%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat membuka kunci ujian'
            USING ERRCODE = '42501';
    END IF;

    -- Authority before any lock (the accepted core re-checks it with its own semantics).
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_prev FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    IF FOUND AND v_prev.active_token_hash IS NOT NULL AND v_prev.token_expires_at >= now() THEN
        v_had_prev := TRUE;
    END IF;

    -- Accepted SL4 core: authority (Admin / Pengawas of this room), official mode, lock state, purpose, quota,
    -- 6-digit token generation + hashing, audit row. Its minute TTL is replaced below by the shorter SL6 expiry.
    v_core := public._sl4_issue_proctor_token_core(p_attempt_id, p_purpose, 1);

    v_secret := upper(replace(gen_random_uuid()::text, '-', ''));
    v_expires := now() + make_interval(secs => v_ttl);

    UPDATE public.violation_states
    SET active_qr_hash           = encode(pg_catalog.sha256(convert_to(v_secret, 'UTF8')), 'hex'),
        token_expires_at         = v_expires,
        unlock_issuer_user_id    = v_uid,
        unlock_issuer_role       = v_role,
        unlock_issuer_proctor_id = CASE WHEN v_role = 'PENGAWAS' THEN public.current_proctor_id() ELSE NULL END,
        unlock_incident_key      = public._sl6_unlock_incident_key(pending_reason, violation_count),
        unlock_last_state        = 'ISSUED',
        unlock_last_state_at     = now()
    WHERE attempt_id = p_attempt_id
    RETURNING * INTO v_vs;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    INSERT INTO public.activity_logs (
        attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id, aktivitas, keterangan, actor_user_id
    )
    VALUES (
        p_attempt_id, v_ea.sesi_id, v_ea.paket_id, v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
        'PROCTOR_ISSUE_UNLOCK_' || COALESCE(v_core ->> 'purpose', 'REENTRY'),
        format('Otorisasi buka kunci (kode + QR) diterbitkan oleh %s, berlaku %s detik, sekali pakai%s',
               v_role, v_ttl, CASE WHEN v_had_prev THEN '; otorisasi sebelumnya diganti' ELSE '' END),
        v_uid
    );

    RETURN (v_core - 'expires_at') || jsonb_build_object(
        'expires_at', v_expires,
        'ttl_seconds', v_ttl,
        'qr_payload', 'MGU1.' || (v_core ->> 'token_code') || '.' || v_secret,
        'replaced_previous', v_had_prev,
        'incident', jsonb_build_object('pending_reason', v_vs.pending_reason, 'violation_count', v_vs.violation_count),
        'credential', 'TOKEN_AND_QR_SINGLE_USE'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_sl6_cancel_exam_unlock(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid     UUID := (SELECT auth.uid());
    v_role    TEXT := public.current_app_role();
    v_vs      public.violation_states%ROWTYPE;
    v_active  BOOLEAN;
    v_ea      public.exam_attempts%ROWTYPE;
    v_student public.students%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR NOT (v_role = 'ADMIN' OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('cancelled', FALSE, 'state', 'NONE', 'server_now', now());
    END IF;
    v_active := v_vs.active_token_hash IS NOT NULL OR v_vs.active_qr_hash IS NOT NULL;
    IF v_active THEN
        PERFORM public._sl6_unlock_invalidate(p_attempt_id, 'CANCELLED');
        SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
        SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
        INSERT INTO public.activity_logs (
            attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id, aktivitas, keterangan, actor_user_id
        )
        VALUES (
            p_attempt_id, v_ea.sesi_id, v_ea.paket_id, v_ea.id_siswa,
            COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
            'PROCTOR_CANCEL_UNLOCK', format('Otorisasi buka kunci dibatalkan oleh %s', v_role), v_uid
        );
    END IF;
    RETURN jsonb_build_object('cancelled', v_active, 'state', CASE WHEN v_active THEN 'CANCELLED' ELSE 'NONE' END, 'server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_cancel_exam_unlock(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_cancel_exam_unlock(UUID) TO authenticated;

-- Staff status view: never returns hashes, tokens or secrets.
CREATE OR REPLACE FUNCTION public.rpc_sl6_exam_unlock_status(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
    v_vs   public.violation_states%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR NOT (v_role = 'ADMIN' OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('attempt_id', p_attempt_id, 'state', 'NONE', 'is_blocked', FALSE, 'server_now', now());
    END IF;
    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'state', CASE
            WHEN v_vs.active_token_hash IS NULL THEN COALESCE(v_vs.unlock_last_state, 'NONE')
            WHEN v_vs.token_expires_at < now() THEN 'EXPIRED'
            ELSE 'ACTIVE'
        END,
        'has_qr', v_vs.active_qr_hash IS NOT NULL AND v_vs.active_token_hash IS NOT NULL,
        'purpose', v_vs.token_purpose,
        'expires_at', v_vs.token_expires_at,
        'last_state', v_vs.unlock_last_state,
        'last_state_at', v_vs.unlock_last_state_at,
        'is_blocked', v_vs.is_blocked,
        'pending_reason', v_vs.pending_reason,
        'violation_count', v_vs.violation_count,
        'failed_attempts', v_vs.failed_token_attempts,
        'locked_until', v_vs.token_locked_until,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_exam_unlock_status(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_exam_unlock_status(UUID) TO authenticated;

-- Student QR redemption: the QR secret is verified first (constant-format, hash compare under the row lock), then the
-- same accepted core consumes the shared authorization. Failed QR attempts share the bounded 5-attempt budget.
CREATE OR REPLACE FUNCTION public.rpc_sl6_redeem_exam_unlock_qr(
    p_attempt_id UUID,
    p_qr_payload TEXT,
    p_new_continuity_nonce TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_payload   TEXT := upper(btrim(COALESCE(p_qr_payload, '')));
    v_parts     TEXT[];
    v_code      TEXT;
    v_secret    TEXT;
    v_vs        public.violation_states%ROWTYPE;
    v_violation TEXT;
    v_res       JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT EXISTS (
        SELECT 1 FROM public.exam_attempts ea WHERE ea.id = p_attempt_id AND ea.id_siswa = public.current_student_id()
    ) THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    v_parts := regexp_match(v_payload, '^MGU1\.([0-9]{6})\.([0-9A-F]{32})$');
    IF v_parts IS NULL THEN
        RETURN jsonb_build_object('redeemed', FALSE, 'error_code', 'QR_FORMAT_INVALID',
            'message', 'QR Code ini bukan QR buka kunci MlatiGrade. Gunakan kode 6 angka dari Pengawas.', 'server_now', now());
    END IF;
    v_code := v_parts[1];
    v_secret := v_parts[2];

    PERFORM 1 FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    IF NOT FOUND OR v_vs.active_token_hash IS NULL THEN
        -- No active authorization: the core gives its authoritative "no active token / exhausted" answer (and
        -- performs the ownership check) without consuming an attempt (its hash-null branch returns early).
        RETURN public._sl4_redeem_proctor_token_core(p_attempt_id, '', p_new_continuity_nonce)
               || jsonb_build_object('credential', 'QR');
    END IF;

    IF v_vs.active_qr_hash IS NULL THEN
        -- A manual-only token is active (legacy issuance): never burn an attempt for a QR scan; explain instead.
        RETURN jsonb_build_object('redeemed', FALSE, 'error_code', 'QR_NOT_ISSUED', 'credential', 'QR',
            'message', 'Kode dari Pengawas diterbitkan tanpa QR. Ketik kode 6 angka yang ditunjukkan Pengawas.',
            'server_now', now());
    END IF;

    IF v_vs.active_qr_hash <> encode(pg_catalog.sha256(convert_to(v_secret, 'UTF8')), 'hex') THEN
        -- Wrong/old QR for this attempt (e.g. photographed from another student): counts as a failed attempt.
        -- The core performs the ownership check, expiry, the 5-attempt bound and invalidation with its accepted
        -- semantics; only its plain "token invalid" answer is relabelled so the student is told it was the QR.
        v_res := public._sl4_redeem_proctor_token_core(p_attempt_id, 'QR-MISMATCH', p_new_continuity_nonce);
        PERFORM public._sl6_unlock_settle_cleared(p_attempt_id);
        RETURN v_res || jsonb_build_object('credential', 'QR')
               || CASE WHEN v_res ->> 'error_code' = 'TOKEN_INVALID'
                       THEN jsonb_build_object('error_code', 'QR_INVALID',
                            'message', format('QR Code tidak cocok untuk ujian ini (percobaan gagal %s dari 5).', v_res ->> 'attempts_used'))
                       ELSE '{}'::jsonb END;
    END IF;

    v_violation := CASE WHEN v_vs.token_expires_at >= now()
                        THEN public._sl6_unlock_binding_violation(p_attempt_id) ELSE NULL END;
    IF v_violation IS NOT NULL THEN
        PERFORM public._sl6_unlock_invalidate(p_attempt_id, 'INVALIDATED');
        RETURN jsonb_build_object('redeemed', FALSE, 'error_code', v_violation, 'invalidated', TRUE, 'credential', 'QR',
            'message', 'Otorisasi buka kunci ini tidak berlaku lagi. Minta Pengawas Ruang menerbitkan kode baru.',
            'server_now', now());
    END IF;

    v_res := public._sl4_redeem_proctor_token_core(p_attempt_id, v_code, p_new_continuity_nonce);
    IF COALESCE((v_res ->> 'redeemed')::boolean, FALSE) THEN
        UPDATE public.violation_states
        SET active_qr_hash = NULL, unlock_last_state = 'CONSUMED_QR', unlock_last_state_at = now()
        WHERE attempt_id = p_attempt_id;
    ELSE
        PERFORM public._sl6_unlock_settle_cleared(p_attempt_id);
    END IF;
    RETURN v_res || jsonb_build_object('credential', 'QR');
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_redeem_exam_unlock_qr(UUID, TEXT, TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_redeem_exam_unlock_qr(UUID, TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 2. Supervised recovery context (F08): what staff need to authorize a device replacement (no secrets)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl6_attempt_recovery_context(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid     UUID := (SELECT auth.uid());
    v_role    TEXT := public.current_app_role();
    v_ea      public.exam_attempts%ROWTYPE;
    v_student public.students%ROWTYPE;
    v_vs      public.violation_states%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR NOT (v_role = 'ADMIN' OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id;
    RETURN jsonb_build_object(
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'status', v_ea.status,
        'id_siswa', v_ea.id_siswa,
        'nama', COALESCE(v_student.nama, v_ea.id_siswa),
        'kelas', v_student.kelas,
        'sesi_id', v_ea.sesi_id,
        'ruang_id', v_ea.ruang_id,
        'paket_id', v_ea.paket_id,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'student_user_id', v_student.auth_user_id,
        'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
        'pending_reason', v_vs.pending_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'answers_saved_on_server', (
            SELECT count(*) FROM public.exam_answers a WHERE a.attempt_id = v_ea.id
        ),
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_attempt_recovery_context(UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_attempt_recovery_context(UUID) TO authenticated;

-- ============================================================================
-- 3. Package publication gate (F09): server-authoritative structural completeness
-- ============================================================================
CREATE OR REPLACE FUNCTION public._sl6_package_publication_issues(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_active INT;
    v_issues JSONB;
    v_count  INT;
BEGIN
    SELECT count(*) INTO v_active
    FROM public.questions q
    WHERE q.paket_id = p_paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL;

    WITH qs AS (
        SELECT q.id_soal,
               upper(btrim(COALESCE(q.jenis_soal, ''))) AS jenis,
               -- Same normalizer the accepted scoring engine uses, so the gate never rejects a key that scores correctly.
               upper(regexp_replace(COALESCE(public.normalize_answer_key(q.jenis_soal, q.kunci_jawaban), ''), '\s+', '', 'g')) AS kunci,
               COALESCE(q.poin, 0) AS poin,
               (btrim(regexp_replace(COALESCE(q.pertanyaan_html, ''), '<[^>]*>|&nbsp;', '', 'g')) <> ''
                    OR COALESCE(q.pertanyaan_html, '') ~* '<img\s') AS has_stem,
               ARRAY[
                   btrim(COALESCE(q.opsi_a, '')) <> '', btrim(COALESCE(q.opsi_b, '')) <> '',
                   btrim(COALESCE(q.opsi_c, '')) <> '', btrim(COALESCE(q.opsi_d, '')) <> '',
                   btrim(COALESCE(q.opsi_e, '')) <> ''
               ] AS filled
        FROM public.questions q
        WHERE q.paket_id = p_paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL
        ORDER BY q.urutan, q.id_soal
        LIMIT 1000
    ),
    checked AS (
        SELECT id_soal,
               CASE
                   WHEN NOT has_stem THEN 'STEM_EMPTY'
                   WHEN jenis NOT IN ('PG', 'PGK', 'BS') THEN 'TYPE_INVALID'
                   WHEN poin <= 0 THEN 'POINTS_INVALID'
                   WHEN jenis IN ('PG', 'PGK') AND (SELECT count(*) FROM unnest(filled) f WHERE f) < 2 THEN 'OPTIONS_INCOMPLETE'
                   WHEN jenis = 'PG' AND kunci !~ '^[A-E]$' THEN 'KEY_INVALID'
                   WHEN jenis = 'PGK' AND kunci !~ '^[A-E](,[A-E])*$' THEN 'KEY_INVALID'
                   WHEN jenis IN ('PG', 'PGK') AND EXISTS (
                        SELECT 1 FROM unnest(string_to_array(kunci, ',')) k
                        WHERE NOT filled[ascii(k) - 64]
                   ) THEN 'KEY_OPTION_EMPTY'
                   WHEN jenis = 'BS' AND kunci !~ '^[BS](,[BS])*$' THEN 'KEY_INVALID'
                   WHEN jenis = 'BS' AND array_length(string_to_array(kunci, ','), 1)
                        <> (SELECT count(*) FROM unnest(filled) f WHERE f) THEN 'STATEMENT_KEY_MISMATCH'
                   ELSE NULL
               END AS issue
        FROM qs
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id_soal', id_soal, 'code', issue) ORDER BY id_soal), '[]'::jsonb),
           count(*)
      INTO v_issues, v_count
    FROM (SELECT * FROM checked WHERE issue IS NOT NULL LIMIT 100) x;

    IF v_active = 0 THEN
        v_issues := jsonb_build_array(jsonb_build_object('id_soal', NULL, 'code', 'NO_ACTIVE_QUESTIONS')) || v_issues;
        v_count := v_count + 1;
    END IF;

    RETURN jsonb_build_object(
        'paket_id', p_paket_id,
        'publishable', v_count = 0,
        'active_questions', v_active,
        'issue_count', v_count,
        'issues', v_issues
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl6_package_publication_issues(TEXT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_sl6_package_publication_check(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'GURU') OR NOT public.can_manage_exam_content_for_package(p_paket_id) THEN
        RAISE EXCEPTION 'Akses ditolak: paket ini di luar mata pelajaran yang Anda kelola' USING ERRCODE = '42501';
    END IF;
    RETURN public._sl6_package_publication_issues(btrim(COALESCE(p_paket_id, ''))) || jsonb_build_object('server_now', now());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_package_publication_check(TEXT) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_package_publication_check(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public._sl6_trg_package_publication_gate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_check JSONB;
BEGIN
    IF NEW.status = 'AKTIF' AND OLD.status IS DISTINCT FROM 'AKTIF' THEN
        v_check := public._sl6_package_publication_issues(NEW.paket_id);
        IF NOT COALESCE((v_check ->> 'publishable')::boolean, FALSE) THEN
            RAISE EXCEPTION 'Paket % belum dapat dipublikasikan: % masalah wajib diperbaiki (%).',
                NEW.paket_id, v_check ->> 'issue_count', left((v_check -> 'issues')::text, 400)
                USING ERRCODE = '23514', HINT = 'Periksa kelengkapan paket di Bank Soal lalu coba lagi.';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._sl6_trg_package_publication_gate() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl6_package_publication_gate ON public.question_packages;
CREATE TRIGGER trg_sl6_package_publication_gate
    BEFORE UPDATE OF status ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public._sl6_trg_package_publication_gate();

-- ============================================================================
-- 4. Exam-period duplication (F17): DRAFT only, preview first, fresh tokens, nothing historical or active
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_sl6_admin_duplicate_exam_period(
    p_source_period_id TEXT,
    p_new_period_id TEXT,
    p_nama_periode TEXT,
    p_academic_year TEXT,
    p_semester TEXT,
    p_exam_type TEXT,
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_day_offset INT DEFAULT 0,
    p_copy_sessions BOOLEAN DEFAULT TRUE,
    p_dry_run BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT := public.current_app_role();
    v_src      public.exam_periods%ROWTYPE;
    v_new_id   TEXT := btrim(COALESCE(p_new_period_id, ''));
    v_suffix   TEXT;
    v_offset   INT := LEAST(730, GREATEST(-730, COALESCE(p_day_offset, 0)));
    v_sessions INT;
    v_conflict INT;
    v_created  JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS DISTINCT FROM 'ADMIN' THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin yang dapat menduplikasi periode ujian' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_src FROM public.exam_periods WHERE period_id = btrim(COALESCE(p_source_period_id, ''));
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Periode sumber % tidak ditemukan', p_source_period_id USING ERRCODE = 'P0002';
    END IF;
    IF v_new_id !~ '^[A-Za-z0-9_-]{3,40}$' THEN
        RAISE EXCEPTION 'ID periode baru harus 3-40 karakter huruf, angka, garis bawah atau tanda hubung' USING ERRCODE = '22023';
    END IF;
    IF btrim(COALESCE(p_nama_periode, '')) = '' OR btrim(COALESCE(p_academic_year, '')) = ''
       OR btrim(COALESCE(p_exam_type, '')) = '' OR COALESCE(p_semester, '') NOT IN ('GANJIL', 'GENAP', 'LAINNYA') THEN
        RAISE EXCEPTION 'Nama, tahun ajaran, semester dan jenis ujian periode baru wajib diisi dengan benar' USING ERRCODE = '22023';
    END IF;
    IF p_start_date IS NOT NULL AND p_end_date IS NOT NULL AND p_end_date < p_start_date THEN
        RAISE EXCEPTION 'Tanggal selesai periode tidak boleh sebelum tanggal mulai' USING ERRCODE = '22023';
    END IF;

    -- Readable prefix + short digest of the full new ID, so similar IDs (…-XI / …-XII) never share a suffix.
    v_suffix := left(upper(regexp_replace(v_new_id, '[^A-Za-z0-9]', '', 'g')), 12) || upper(substr(md5(v_new_id), 1, 4));

    SELECT count(*) INTO v_sessions
    FROM public.exam_sessions s
    WHERE s.period_id = v_src.period_id AND s.archived_at IS NULL;

    SELECT count(*) INTO v_conflict
    FROM public.exam_sessions s
    WHERE s.period_id = v_src.period_id AND s.archived_at IS NULL
      AND EXISTS (SELECT 1 FROM public.exam_sessions t WHERE t.sesi_id = left(s.sesi_id, 60) || '-' || v_suffix);

    IF NOT p_dry_run THEN
        IF EXISTS (SELECT 1 FROM public.exam_periods WHERE period_id = v_new_id) THEN
            RAISE EXCEPTION 'ID periode % sudah dipakai', v_new_id USING ERRCODE = '23505';
        END IF;
        IF p_copy_sessions AND v_conflict > 0 THEN
            RAISE EXCEPTION 'Sebagian ID sesi hasil salinan sudah dipakai (% sesi); gunakan ID periode lain', v_conflict
                USING ERRCODE = '23505';
        END IF;

        INSERT INTO public.exam_periods (
            period_id, nama_periode, academic_year, semester, exam_type, start_date, end_date, is_current, status, metadata
        )
        VALUES (
            v_new_id, btrim(p_nama_periode), btrim(p_academic_year), p_semester, btrim(p_exam_type),
            p_start_date, p_end_date, FALSE, 'DRAFT',
            jsonb_build_object('duplicated_from', v_src.period_id, 'duplicated_at', now(), 'duplicated_by', v_uid)
        );

        IF p_copy_sessions THEN
            WITH ins AS (
                INSERT INTO public.exam_sessions (
                    sesi_id, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token,
                    show_score_after_submit, status, period_id, kode_sesi
                )
                SELECT left(s.sesi_id, 60) || '-' || v_suffix,
                       s.nama_sesi,
                       s.tanggal + v_offset,
                       s.jam_mulai,
                       s.jam_selesai,
                       s.durasi_menit,
                       upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)),
                       s.show_score_after_submit,
                       'DRAFT',
                       v_new_id,
                       s.kode_sesi
                FROM public.exam_sessions s
                WHERE s.period_id = v_src.period_id AND s.archived_at IS NULL
                ORDER BY s.tanggal, s.jam_mulai, s.sesi_id
                RETURNING sesi_id, tanggal, jam_mulai
            )
            SELECT COALESCE(jsonb_agg(jsonb_build_object('sesi_id', sesi_id, 'tanggal', tanggal, 'jam_mulai', jam_mulai)
                                      ORDER BY tanggal, jam_mulai, sesi_id), '[]'::jsonb)
              INTO v_created
            FROM ins;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'dry_run', p_dry_run,
        'source_period_id', v_src.period_id,
        'new_period_id', v_new_id,
        'new_status', 'DRAFT',
        'will_copy', jsonb_build_object(
            'period_configuration', 1,
            'sessions', CASE WHEN p_copy_sessions THEN v_sessions ELSE 0 END,
            'session_day_offset', v_offset,
            'fresh_entrance_tokens', p_copy_sessions
        ),
        'not_copied', jsonb_build_object(
            'participants', (SELECT count(*) FROM public.exam_participants p WHERE p.period_id = v_src.period_id),
            'proctor_assignments', (SELECT count(*) FROM public.proctor_session_assignments a WHERE a.period_id = v_src.period_id),
            'attempts', (SELECT count(*) FROM public.exam_attempts a WHERE a.period_id = v_src.period_id),
            'results', (SELECT count(*) FROM public.exam_results r WHERE r.period_id = v_src.period_id),
            'question_packages', (SELECT count(*) FROM public.question_packages q WHERE q.period_id = v_src.period_id),
            'incidents', (SELECT count(*) FROM public.violation_logs v WHERE v.period_id = v_src.period_id)
        ),
        'session_id_conflicts', v_conflict,
        'created_sessions', v_created,
        'activated', FALSE,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_admin_duplicate_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN, BOOLEAN)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_admin_duplicate_exam_period(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN, BOOLEAN)
    TO authenticated;

-- Read-only preview for the web (the generic mutation entry point above requires ACX idempotency even for a dry run).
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
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.rpc_sl6_admin_duplicate_exam_period(
        p_source_period_id, p_new_period_id, p_nama_periode, p_academic_year, p_semester, p_exam_type,
        p_start_date, p_end_date, p_day_offset, p_copy_sessions, TRUE
    );
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_admin_preview_exam_period_duplicate(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, DATE, INT, BOOLEAN)
    TO authenticated;

-- ============================================================================
-- 5. Persistent LCR revision history (F19): bounded keyset list, scoped like the accepted delivery status
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_sl6_question_revisions_created
    ON public.question_revisions (created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_sl6_revision_notices_revision
    ON public.question_revision_notices (revision_id);

CREATE OR REPLACE FUNCTION public.rpc_sl6_lcr_list_revisions(
    p_paket_id TEXT DEFAULT NULL,
    p_limit INT DEFAULT 20,
    p_before TIMESTAMPTZ DEFAULT NULL,
    p_before_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid   UUID := (SELECT auth.uid());
    v_role  TEXT := public.current_app_role();
    v_limit INT := LEAST(50, GREATEST(1, COALESCE(p_limit, 20)));
    v_paket TEXT := NULLIF(btrim(COALESCE(p_paket_id, '')), '');
    v_items JSONB;
    v_more  BOOLEAN;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    WITH candidates AS (
        SELECT qr.id, qr.paket_id, qr.id_soal, qr.revision_no, qr.created_at, qr.change_kind,
               public.can_manage_exam_content_for_package(qr.paket_id) AS full_scope
        FROM public.question_revisions qr
        WHERE (v_paket IS NULL OR qr.paket_id = v_paket)
          AND (p_before IS NULL OR qr.created_at < p_before
               OR (qr.created_at = p_before AND p_before_id IS NOT NULL AND qr.id < p_before_id))
          AND (
              (v_role IN ('ADMIN', 'GURU') AND public.can_manage_exam_content_for_package(qr.paket_id))
              OR (v_role = 'PENGAWAS' AND EXISTS (
                  SELECT 1 FROM public.question_revision_notices n
                  WHERE n.revision_id = qr.id AND public.is_proctor_for_attempt(n.attempt_id)
              ))
          )
        ORDER BY qr.created_at DESC, qr.id DESC
        LIMIT v_limit + 1
    ),
    page AS (
        SELECT * FROM candidates ORDER BY created_at DESC, id DESC LIMIT v_limit
    )
    SELECT COALESCE(jsonb_agg(
               jsonb_build_object(
                   'revision_id', p.id,
                   'paket_id', p.paket_id,
                   'id_soal', p.id_soal,
                   'revision_no', p.revision_no,
                   'created_at', p.created_at,
                   'scope', CASE WHEN p.full_scope AND v_role <> 'PENGAWAS' THEN 'SUBJECT_OR_ADMIN' ELSE 'PROCTOR_ASSIGNED_ROOMS' END
               ) || CASE WHEN p.full_scope AND v_role <> 'PENGAWAS' THEN jsonb_build_object('change_kind', p.change_kind) ELSE '{}'::jsonb END
               ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb),
           (SELECT count(*) FROM candidates) > v_limit
      INTO v_items, v_more
    FROM page p;

    RETURN jsonb_build_object(
        'items', v_items,
        'has_more', COALESCE(v_more, FALSE),
        'next_before', CASE WHEN COALESCE(v_more, FALSE) THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'created_at') ELSE NULL END,
        'next_before_id', CASE WHEN COALESCE(v_more, FALSE) THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'revision_id') ELSE NULL END,
        'limit', v_limit,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_lcr_list_revisions(TEXT, INT, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_lcr_list_revisions(TEXT, INT, TIMESTAMPTZ, UUID) TO authenticated;
