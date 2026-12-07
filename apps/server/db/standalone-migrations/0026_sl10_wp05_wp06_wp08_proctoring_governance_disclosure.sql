-- SL10-RC8 Migration (Step 46, forward-only append-only)
-- WP-05, WP-06, WP-08 + F11/F12/F14 + #013/#016/#017/#018/#038-#040/#055/#057/#058/#062/#071/#072/#075-#077/#079/#081-#086/#097/#099/#100/#103
-- Strict ASCII & LF-only transactional migration (no top-level BEGIN/COMMIT/ROLLBACK).
-- Preserves all 45 prior migration steps byte-for-byte. Executed as mas_migrator.

-- ============================================================================
-- 1. Schema Extensions: Optional Token TTL/Attendance (#013/#017), Identity (#016),
--    Inspection Hold (#077), Issued vs Redeemed Counters (F14), Receipt Code (#062)
-- ============================================================================
ALTER TABLE public.exam_sessions
    ADD COLUMN IF NOT EXISTS token_ttl_seconds INT,
    ADD COLUMN IF NOT EXISTS token_rotated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS previous_token TEXT,
    ADD COLUMN IF NOT EXISTS previous_token_valid_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS require_attendance_for_admission BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.exam_attempts
    ADD COLUMN IF NOT EXISTS start_identity_confirmed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS submit_identity_confirmed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS inspection_hold_active BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS inspection_hold_reason TEXT,
    ADD COLUMN IF NOT EXISTS inspection_hold_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS inspection_hold_at TIMESTAMPTZ;

ALTER TABLE public.violation_states
    ADD COLUMN IF NOT EXISTS violation_tokens_issued INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reentry_tokens_issued INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS unlock_reason_code TEXT,
    ADD COLUMN IF NOT EXISTS unlock_reason_note TEXT;

REVOKE SELECT (active_token_hash, active_qr_hash) ON TABLE public.violation_states
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT (
    violation_tokens_issued,
    reentry_tokens_issued,
    unlock_reason_code
) ON TABLE public.violation_states TO authenticated;

ALTER TABLE public.exam_results
    ADD COLUMN IF NOT EXISTS receipt_verification_code TEXT;

UPDATE public.exam_results er
SET receipt_verification_code = 'RCP-' || upper(
    substr(encode(pg_catalog.sha256(convert_to(er.attempt_id::text || ':' || er.id_hasil, 'UTF8')), 'hex'), 1, 4)
    || '-' ||
    substr(encode(pg_catalog.sha256(convert_to(er.attempt_id::text || ':' || er.id_hasil, 'UTF8')), 'hex'), 5, 4)
    || '-' ||
    substr(encode(pg_catalog.sha256(convert_to(er.attempt_id::text || ':' || er.id_hasil, 'UTF8')), 'hex'), 9, 4)
)
WHERE er.receipt_verification_code IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sl10_exam_results_receipt_code
    ON public.exam_results (receipt_verification_code)
    WHERE receipt_verification_code IS NOT NULL;

-- ============================================================================
-- 2. Strict Append-Only Guard (#057) & Governance/Telemetry Tables
-- ============================================================================
CREATE OR REPLACE FUNCTION public._sl10_block_append_only_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'APPEND_ONLY_EVIDENCE_PROTECTED: Catatan bukti dan audit %.% bersifat kekal (%).',
        TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
        USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_block_append_only_mutation()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.violation_logs
    FROM PUBLIC, anon, authenticated, mas_app_runtime;

DROP TRIGGER IF EXISTS trg_violation_logs_truncate_block ON public.violation_logs;
CREATE TRIGGER trg_violation_logs_truncate_block
    BEFORE TRUNCATE ON public.violation_logs
    FOR EACH STATEMENT EXECUTE FUNCTION public._sl10_block_append_only_mutation();

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF current_user IN ('anon', 'authenticated', 'mas_app_runtime') THEN
        RAISE EXCEPTION 'APPEND_ONLY_EVIDENCE_PROTECTED: Audit log %.% is append-only; % is prohibited for role %',
            TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, current_user
            USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_audit_log_mutation()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.exam_directed_warnings (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id                 TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id                TEXT NOT NULL REFERENCES public.rooms(ruang_id) ON UPDATE CASCADE ON DELETE CASCADE,
    target_attempt_id       UUID REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    audience_snapshot_count INT NOT NULL DEFAULT 1 CHECK (audience_snapshot_count >= 0),
    severity                TEXT NOT NULL DEFAULT 'PERINGATAN' CHECK (severity IN ('INFO', 'PERINGATAN', 'TEGAS')),
    message_text            TEXT NOT NULL CHECK (btrim(message_text) <> '' AND length(message_text) <= 500),
    issuer_user_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    issuer_role             TEXT NOT NULL CHECK (issuer_role IN ('ADMIN', 'PENGAWAS')),
    acknowledged_at         TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_directed_warnings_room
    ON public.exam_directed_warnings (sesi_id, ruang_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sl10_directed_warnings_attempt
    ON public.exam_directed_warnings (target_attempt_id, created_at DESC)
    WHERE target_attempt_id IS NOT NULL;

ALTER TABLE public.exam_directed_warnings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_directed_warnings FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.exam_help_requests (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_id              UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    sesi_id                 TEXT NOT NULL,
    ruang_id                TEXT NOT NULL,
    id_siswa                TEXT NOT NULL,
    category                TEXT NOT NULL DEFAULT 'TEKNIS' CHECK (category IN ('TEKNIS', 'KONEKSI', 'SOAL_TAMPILAN', 'AKSESIBILITAS', 'LAINNYA')),
    message_text            TEXT NOT NULL DEFAULT '' CHECK (length(message_text) <= 500),
    status                  TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
    acknowledged_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    acknowledged_at         TIMESTAMPTZ,
    resolved_at             TIMESTAMPTZ,
    resolution_note         TEXT NOT NULL DEFAULT '' CHECK (length(resolution_note) <= 500),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_help_requests_room_status
    ON public.exam_help_requests (sesi_id, ruang_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sl10_help_requests_attempt
    ON public.exam_help_requests (attempt_id, created_at DESC);

ALTER TABLE public.exam_help_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_help_requests FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.exam_flag_reviews (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_id       UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    sesi_id          TEXT,
    ruang_id         TEXT,
    id_siswa         TEXT NOT NULL,
    violation_log_id UUID REFERENCES public.violation_logs(id) ON DELETE RESTRICT,
    incident_id      UUID REFERENCES public.exam_violation_incidents(id) ON DELETE RESTRICT,
    decision_type    TEXT NOT NULL CHECK (
        decision_type IN (
            'INSPECTION_NOTE',
            'ESCALATED_TO_ADMIN',
            'FLAG_CONFIRMED',
            'FLAG_REVERSED_FALSE_POSITIVE',
            'EMERGENCY_EXCEPTION',
            'ACADEMIC_REVIEW_CLEARED',
            'ACADEMIC_REVIEW_RETAINED'
        )
    ),
    reason_code      TEXT NOT NULL CHECK (btrim(reason_code) <> '' AND length(reason_code) <= 64),
    reason_note      TEXT NOT NULL CHECK (btrim(reason_note) <> '' AND length(reason_note) <= 1000),
    expires_at       TIMESTAMPTZ,
    actor_user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role       TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'PENGAWAS')),
    actor_session_id UUID,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_flag_reviews_attempt
    ON public.exam_flag_reviews (attempt_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sl10_flag_reviews_decision
    ON public.exam_flag_reviews (decision_type, created_at DESC);

ALTER TABLE public.exam_flag_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_flag_reviews FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_exam_flag_reviews_append_only ON public.exam_flag_reviews;
CREATE TRIGGER trg_sl10_exam_flag_reviews_append_only
    BEFORE UPDATE OR DELETE ON public.exam_flag_reviews
    FOR EACH ROW EXECUTE FUNCTION public._sl10_block_append_only_mutation();

DROP TRIGGER IF EXISTS trg_sl10_exam_flag_reviews_truncate_block ON public.exam_flag_reviews;
CREATE TRIGGER trg_sl10_exam_flag_reviews_truncate_block
    BEFORE TRUNCATE ON public.exam_flag_reviews
    FOR EACH STATEMENT EXECUTE FUNCTION public._sl10_block_append_only_mutation();

CREATE TABLE IF NOT EXISTS public.exam_room_minutes_addenda (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    minutes_id      UUID NOT NULL REFERENCES public.exam_room_minutes(id) ON DELETE RESTRICT,
    sesi_id         TEXT NOT NULL,
    room_scope_key  TEXT NOT NULL,
    addendum_note   TEXT NOT NULL CHECK (btrim(addendum_note) <> '' AND length(addendum_note) <= 2000),
    actor_user_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role      TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'PENGAWAS')),
    actor_name      TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_room_minutes_addenda_lookup
    ON public.exam_room_minutes_addenda (sesi_id, room_scope_key, created_at ASC);

ALTER TABLE public.exam_room_minutes_addenda ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_room_minutes_addenda FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_room_minutes_addenda_append_only ON public.exam_room_minutes_addenda;
CREATE TRIGGER trg_sl10_room_minutes_addenda_append_only
    BEFORE UPDATE OR DELETE ON public.exam_room_minutes_addenda
    FOR EACH ROW EXECUTE FUNCTION public._sl10_block_append_only_mutation();

CREATE TABLE IF NOT EXISTS public.audit_hash_checkpoints (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stream_name             TEXT NOT NULL CHECK (stream_name IN ('activity', 'violation', 'session', 'operational')),
    seq_no                  BIGINT NOT NULL CHECK (seq_no >= 1),
    window_from             TIMESTAMPTZ NOT NULL,
    window_to               TIMESTAMPTZ NOT NULL,
    row_count               INT NOT NULL CHECK (row_count >= 0),
    first_row_id            UUID,
    last_row_id             UUID,
    prev_checkpoint_sha256  TEXT NOT NULL,
    batch_sha256            TEXT NOT NULL CHECK (batch_sha256 ~ '^[0-9a-f]{64}$'),
    chain_sha256            TEXT NOT NULL CHECK (chain_sha256 ~ '^[0-9a-f]{64}$'),
    created_by_user_id      UUID REFERENCES auth.users(id) ON DELETE RESTRICT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (stream_name, seq_no)
);

ALTER TABLE public.audit_hash_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_hash_checkpoints FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_audit_hash_checkpoints_append_only ON public.audit_hash_checkpoints;
CREATE TRIGGER trg_sl10_audit_hash_checkpoints_append_only
    BEFORE UPDATE OR DELETE ON public.audit_hash_checkpoints
    FOR EACH ROW EXECUTE FUNCTION public._sl10_block_append_only_mutation();

DROP TRIGGER IF EXISTS trg_sl10_audit_hash_checkpoints_truncate_block ON public.audit_hash_checkpoints;
CREATE TRIGGER trg_sl10_audit_hash_checkpoints_truncate_block
    BEFORE TRUNCATE ON public.audit_hash_checkpoints
    FOR EACH STATEMENT EXECUTE FUNCTION public._sl10_block_append_only_mutation();

CREATE TABLE IF NOT EXISTS public.question_bank_access_audit (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actor_role    TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'GURU')),
    paket_id      TEXT NOT NULL CHECK (btrim(paket_id) <> ''),
    mapel         TEXT,
    action_type   TEXT NOT NULL CHECK (action_type IN ('SENSITIVE_READ', 'BULK_EXPORT', 'KEY_REVISION')),
    item_count    INT NOT NULL DEFAULT 0 CHECK (item_count >= 0),
    dedup_bucket  TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sl10_qbank_audit_dedup_read
    ON public.question_bank_access_audit (actor_user_id, paket_id, action_type, dedup_bucket)
    WHERE action_type = 'SENSITIVE_READ';
CREATE INDEX IF NOT EXISTS idx_sl10_qbank_audit_recent
    ON public.question_bank_access_audit (created_at DESC, actor_user_id);

ALTER TABLE public.question_bank_access_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_bank_access_audit FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_qbank_access_audit_append_only ON public.question_bank_access_audit;
CREATE TRIGGER trg_sl10_qbank_access_audit_append_only
    BEFORE UPDATE OR DELETE ON public.question_bank_access_audit
    FOR EACH ROW EXECUTE FUNCTION public._sl10_block_append_only_mutation();

CREATE TABLE IF NOT EXISTS public.question_key_revision_audit (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    question_id    UUID NOT NULL,
    paket_id       TEXT NOT NULL,
    id_soal        TEXT NOT NULL,
    old_key_sha256 TEXT NOT NULL,
    new_key_sha256 TEXT NOT NULL,
    actor_user_id  UUID,
    actor_role     TEXT NOT NULL DEFAULT 'SISTEM',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_key_rev_audit_paket
    ON public.question_key_revision_audit (paket_id, created_at DESC);

ALTER TABLE public.question_key_revision_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.question_key_revision_audit FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_key_rev_audit_append_only ON public.question_key_revision_audit;
CREATE TRIGGER trg_sl10_key_rev_audit_append_only
    BEFORE UPDATE OR DELETE ON public.question_key_revision_audit
    FOR EACH ROW EXECUTE FUNCTION public._sl10_block_append_only_mutation();

-- #055: Hash-only key revision trigger on public.questions (never stores raw kunci_jawaban)
CREATE OR REPLACE FUNCTION public._sl10_trg_audit_question_key_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_old_sha TEXT;
    v_new_sha TEXT;
    v_uid     UUID;
    v_role    TEXT;
BEGIN
    IF OLD.kunci_jawaban IS NOT DISTINCT FROM NEW.kunci_jawaban THEN
        RETURN NEW;
    END IF;
    v_old_sha := encode(pg_catalog.sha256(convert_to(COALESCE(OLD.kunci_jawaban::text, ''), 'UTF8')), 'hex');
    v_new_sha := encode(pg_catalog.sha256(convert_to(COALESCE(NEW.kunci_jawaban::text, ''), 'UTF8')), 'hex');
    v_uid := (SELECT auth.uid());
    v_role := COALESCE(public.current_app_role(), 'SISTEM');

    INSERT INTO public.question_key_revision_audit (
        question_id, paket_id, id_soal, old_key_sha256, new_key_sha256, actor_user_id, actor_role
    )
    VALUES (
        NEW.id, NEW.paket_id, NEW.id_soal, v_old_sha, v_new_sha, v_uid, v_role
    );
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_trg_audit_question_key_change()
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP TRIGGER IF EXISTS trg_sl10_audit_question_key_change ON public.questions;
CREATE TRIGGER trg_sl10_audit_question_key_change
    AFTER UPDATE OF kunci_jawaban ON public.questions
    FOR EACH ROW EXECUTE FUNCTION public._sl10_trg_audit_question_key_change();

CREATE TABLE IF NOT EXISTS public.participant_attendance_qr_tokens (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sesi_id             TEXT NOT NULL REFERENCES public.exam_sessions(sesi_id) ON UPDATE CASCADE ON DELETE CASCADE,
    peserta_id          TEXT NOT NULL REFERENCES public.exam_participants(peserta_id) ON UPDATE CASCADE ON DELETE CASCADE,
    ruang_id            TEXT NOT NULL,
    id_siswa            TEXT NOT NULL,
    qr_secret_hash      TEXT NOT NULL CHECK (qr_secret_hash ~ '^[0-9a-f]{64}$'),
    issued_by_user_id   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    expires_at          TIMESTAMPTZ NOT NULL,
    verified_at         TIMESTAMPTZ,
    verified_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (sesi_id, peserta_id)
);

ALTER TABLE public.participant_attendance_qr_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.participant_attendance_qr_tokens FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 3. F12 Disclosure Redaction, #013/#016/#017 Start Admission & #062 Receipt
-- ============================================================================
CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(
    p_attempt_id UUID,
    p_result_status TEXT,
    p_attempt_status TEXT,
    p_log_activity TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea              public.exam_attempts%ROWTYPE;
    v_existing        public.exam_results%ROWTYPE;
    v_student         public.students%ROWTYPE;
    v_pkg             public.question_packages%ROWTYPE;
    v_sesi            public.exam_sessions%ROWTYPE;
    v_mapel           TEXT;
    v_q               RECORD;
    v_saved_json      JSONB;
    v_saved_legacy    TEXT;
    v_u_norm          TEXT;
    v_k_norm          TEXT;
    v_benar           INT := 0;
    v_salah           INT := 0;
    v_kosong          INT := 0;
    v_earned_points   NUMERIC(12, 4) := 0;
    v_total_points    NUMERIC(12, 4) := 0;
    v_nilai           NUMERIC(6, 2) := 0;
    v_now             TIMESTAMPTZ := now();
    v_id_hasil        TEXT;
    v_show_score      BOOLEAN := FALSE;
    v_u_parts         TEXT[];
    v_k_parts         TEXT[];
    v_u_len           INT;
    v_k_len           INT;
    v_idx             INT;
    v_extra_blank     BOOLEAN;
    v_item_status     TEXT;
    v_item_earned     NUMERIC;
    v_item_k_norm     TEXT;
    v_bonus           BOOLEAN;
    v_answer_revision INT;
    v_result_id       UUID;
    v_rcp_code        TEXT;
    v_items           JSONB := '[]'::jsonb;
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;
    v_now := clock_timestamp();

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_existing
    FROM public.exam_results
    WHERE attempt_id = p_attempt_id
      AND archived_at IS NULL
    LIMIT 1;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ea.paket_id;

    IF v_ea.sesi_id IS NOT NULL THEN
        SELECT * INTO v_sesi
        FROM public.exam_sessions
        WHERE sesi_id = v_ea.sesi_id;
    END IF;

    v_show_score := public.is_admin()
        OR public.is_proctor()
        OR v_ea.mode = 'PRACTICE'
        OR COALESCE(v_sesi.show_score_after_submit, FALSE)
        OR COALESCE(v_pkg.show_score_after_submit, FALSE);

    IF v_existing.id IS NOT NULL THEN
        v_rcp_code := COALESCE(
            NULLIF(v_existing.receipt_verification_code, ''),
            'RCP-' || upper(
                substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_existing.id_hasil, 'UTF8')), 'hex'), 1, 4)
                || '-' ||
                substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_existing.id_hasil, 'UTF8')), 'hex'), 5, 4)
                || '-' ||
                substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_existing.id_hasil, 'UTF8')), 'hex'), 9, 4)
            )
        );
        RETURN jsonb_build_object(
            'submitted', TRUE,
            'duplicate', TRUE,
            'attempt_id', p_attempt_id,
            'id_hasil', v_existing.id_hasil,
            'receipt_verification_code', v_rcp_code,
            'status', v_existing.status,
            'answered_count', COALESCE(v_existing.jumlah_benar, 0) + COALESCE(v_existing.jumlah_salah, 0),
            'jumlah_benar', CASE WHEN v_show_score THEN v_existing.jumlah_benar ELSE NULL END,
            'jumlah_salah', CASE WHEN v_show_score THEN v_existing.jumlah_salah ELSE NULL END,
            'tidak_dijawab', CASE WHEN v_show_score THEN v_existing.tidak_dijawab ELSE NULL END,
            'show_score', v_show_score,
            'nilai', CASE WHEN v_show_score THEN v_existing.nilai ELSE NULL END,
            'waktu_mulai', v_existing.waktu_mulai,
            'waktu_selesai', v_existing.waktu_selesai,
            'server_now', v_now
        );
    END IF;

    -- SL5 F31: shared scoring lock -- a concurrent bonus/reassessment commit of this package either completes first
    -- (and its bonus state is applied below) or waits until this finalization is committed.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('mas_scoring:' || v_ea.paket_id, 0));

    SELECT * INTO v_student
    FROM public.students
    WHERE id_siswa = v_ea.id_siswa;

    SELECT COALESCE(
        (
            SELECT ep.mapel
            FROM public.exam_participants ep
            WHERE ep.sesi_id = v_ea.sesi_id
              AND ep.id_siswa = v_ea.id_siswa
              AND ep.paket_id = v_ea.paket_id
            LIMIT 1
        ),
        v_pkg.mapel
    ) INTO v_mapel;

    FOR v_q IN
        SELECT q.id AS question_id, q.id_soal, q.jenis_soal, q.kunci_jawaban, q.poin
        FROM public.questions q
        WHERE q.paket_id = v_ea.paket_id
          AND q.status = 'AKTIF'
          AND q.archived_at IS NULL
        ORDER BY q.urutan, q.id_soal
    LOOP
        v_saved_json := NULL;
        v_saved_legacy := NULL;
        v_answer_revision := NULL;

        SELECT a.answer_json, a.legacy_answer, a.revision
        INTO v_saved_json, v_saved_legacy, v_answer_revision
        FROM public.exam_answers a
        WHERE a.attempt_id = p_attempt_id
          AND a.id_soal = v_q.id_soal;

        v_u_norm := public.normalize_student_answer(v_q.jenis_soal, v_saved_json, v_saved_legacy);
        v_total_points := v_total_points + v_q.poin;
        v_bonus := public._sl5_question_bonus_active(v_q.question_id);

        -- Single authoritative item scorer (identical semantics to the historical inline loop).
        SELECT s.o_status, s.o_earned, s.o_k_norm
        INTO v_item_status, v_item_earned, v_item_k_norm
        FROM public._sl5_score_item(v_q.jenis_soal, v_q.kunci_jawaban, v_q.poin, v_u_norm, v_bonus) AS s;

        IF v_item_status = 'KOSONG' THEN
            v_kosong := v_kosong + 1;
        ELSIF v_item_status = 'BENAR' THEN
            v_benar := v_benar + 1;
        ELSE
            v_salah := v_salah + 1;
        END IF;
        v_earned_points := v_earned_points + v_item_earned;

        v_items := v_items || jsonb_build_array(jsonb_build_object(
            'question_id', v_q.question_id,
            'id_soal', v_q.id_soal,
            'jenis_soal', v_q.jenis_soal,
            'poin', v_q.poin,
            'u_norm', v_u_norm,
            'k_norm', v_item_k_norm,
            'answer_revision', v_answer_revision,
            'status', v_item_status,
            'earned', v_item_earned,
            'bonus', v_bonus
        ));
    END LOOP;

    IF v_total_points > 0 THEN
        v_nilai := round((v_earned_points / v_total_points) * 100.0, 2);
    ELSE
        v_nilai := 0.00;
    END IF;

    v_id_hasil := 'HSL-' || replace(gen_random_uuid()::text, '-', '');
    v_rcp_code := 'RCP-' || upper(
        substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_id_hasil, 'UTF8')), 'hex'), 1, 4)
        || '-' ||
        substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_id_hasil, 'UTF8')), 'hex'), 5, 4)
        || '-' ||
        substr(encode(pg_catalog.sha256(convert_to(p_attempt_id::text || ':' || v_id_hasil, 'UTF8')), 'hex'), 9, 4)
    );

    UPDATE public.exam_attempts
    SET
        status       = p_attempt_status,
        submitted_at = COALESCE(submitted_at, v_now)
    WHERE id = p_attempt_id;

    INSERT INTO public.exam_results (
        id_hasil,
        attempt_id,
        mode,
        sesi_id,
        paket_id,
        id_siswa,
        nis,
        nama,
        kelas,
        mapel,
        ruang_id,
        waktu_mulai,
        waktu_selesai,
        jumlah_benar,
        jumlah_salah,
        tidak_dijawab,
        nilai,
        status,
        receipt_verification_code
    )
    VALUES (
        v_id_hasil,
        p_attempt_id,
        v_ea.mode,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_student.nis, ''),
        COALESCE(v_student.nama, v_ea.id_siswa),
        COALESCE(v_student.kelas, '-'),
        COALESCE(v_mapel, v_ea.paket_id),
        v_ea.ruang_id,
        COALESCE(v_ea.started_at, v_ea.created_at, v_now),
        v_now,
        v_benar,
        v_salah,
        v_kosong,
        v_nilai,
        p_result_status,
        v_rcp_code
    )
    RETURNING id INTO v_result_id;

    -- SL5 F31: immutable per-item grading evidence (assigned items, weights, normalized answer/key, outcome) and
    -- score version 1, written atomically with the result.
    INSERT INTO public.exam_result_item_evidence (
        result_id, attempt_id, question_id, paket_id, id_soal, jenis_soal, poin, normalized_answer, normalized_key,
        answer_revision, item_status, earned_points, bonus_applied
    )
    SELECT v_result_id,
           p_attempt_id,
           (e.v ->> 'question_id')::uuid,
           v_ea.paket_id,
           e.v ->> 'id_soal',
           e.v ->> 'jenis_soal',
           (e.v ->> 'poin')::numeric,
           COALESCE(e.v ->> 'u_norm', ''),
           COALESCE(e.v ->> 'k_norm', ''),
           (e.v ->> 'answer_revision')::int,
           e.v ->> 'status',
           (e.v ->> 'earned')::numeric,
           COALESCE((e.v ->> 'bonus')::boolean, FALSE)
    FROM jsonb_array_elements(v_items) AS e(v);

    INSERT INTO public.exam_result_score_versions (
        result_id, attempt_id, paket_id, version_no, source, jumlah_benar, jumlah_salah, tidak_dijawab, nilai,
        earned_points, total_points, bonus_question_ids, actor_user_id, actor_role, reason
    )
    VALUES (
        v_result_id, p_attempt_id, v_ea.paket_id, 1, 'ORIGINAL_GRADING', v_benar, v_salah, v_kosong, v_nilai,
        v_earned_points, v_total_points,
        ARRAY(SELECT (e.v ->> 'question_id')::uuid FROM jsonb_array_elements(v_items) AS e(v)
              WHERE COALESCE((e.v ->> 'bonus')::boolean, FALSE)),
        (SELECT auth.uid()), 'GRADING_ENGINE', NULL
    );

    INSERT INTO public.activity_logs (
        attempt_id,
        sesi_id,
        paket_id,
        id_siswa,
        nama,
        kelas,
        mapel,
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
        COALESCE(v_student.kelas, '-'),
        COALESCE(v_mapel, v_ea.paket_id),
        v_ea.ruang_id,
        p_log_activity,
        CASE
            WHEN v_show_score THEN 'Benar: ' || v_benar || ', Salah: ' || v_salah || ', Kosong: ' || v_kosong || ' (' || v_rcp_code || ')'
            ELSE 'Pengumpulan tercatat (terjawab: ' || (v_benar + v_salah) || ', verifikasi: ' || v_rcp_code || ')'
        END,
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'submitted', TRUE,
        'duplicate', FALSE,
        'attempt_id', p_attempt_id,
        'id_hasil', v_id_hasil,
        'receipt_verification_code', v_rcp_code,
        'status', p_result_status,
        'answered_count', v_benar + v_salah,
        'jumlah_benar', CASE WHEN v_show_score THEN v_benar ELSE NULL END,
        'jumlah_salah', CASE WHEN v_show_score THEN v_salah ELSE NULL END,
        'tidak_dijawab', CASE WHEN v_show_score THEN v_kosong ELSE NULL END,
        'show_score', v_show_score,
        'nilai', CASE WHEN v_show_score THEN v_nilai ELSE NULL END,
        'waktu_mulai', COALESCE(v_ea.started_at, v_ea.created_at, v_now),
        'waktu_selesai', v_now,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public._grade_and_finalize_attempt(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_session_token TEXT,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_identity_confirmed BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa          TEXT := public.current_student_id();
    v_period_id         TEXT := public.current_exam_period_id();
    v_sesi              public.exam_sessions%ROWTYPE;
    v_ep_count          INT := 0;
    v_ep                public.exam_participants%ROWTYPE;
    v_pkg               public.question_packages%ROWTYPE;
    v_ea                public.exam_attempts%ROWTYPE;
    v_vs                public.violation_states%ROWTYPE;
    v_now               TIMESTAMPTZ := now();
    v_official_start    TIMESTAMPTZ;
    v_official_end      TIMESTAMPTZ;
    v_overlap_sesi      TEXT;
    v_reentry_required  BOOLEAN := FALSE;
    v_attempt_code      TEXT;
    v_inserted_id       UUID;
    v_tok_in            TEXT;
    v_tok_curr          BOOLEAN;
    v_tok_prev          BOOLEAN;
    v_initial_nonce     TEXT := CASE
        WHEN COALESCE(btrim(p_continuity_nonce), '') ~ '^[A-Za-z0-9_-]{32,128}$'
            THEN btrim(p_continuity_nonce)
        ELSE gen_random_uuid()::text
    END;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai ujian' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND status = 'AKTIF'
      AND archived_at IS NULL
      AND (v_period_id IS NULL OR period_id = v_period_id)
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = 'P0002';
    END IF;

    v_now := clock_timestamp();
    v_tok_in := upper(btrim(COALESCE(p_session_token, '')));
    v_tok_curr := (v_tok_in = upper(btrim(v_sesi.token)));
    v_tok_prev := (
        v_sesi.previous_token IS NOT NULL
        AND v_sesi.previous_token_valid_until IS NOT NULL
        AND v_now <= v_sesi.previous_token_valid_until
        AND v_tok_in = upper(btrim(v_sesi.previous_token))
    );
    IF NOT v_tok_curr AND NOT v_tok_prev THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
    END IF;
    IF v_tok_curr
       AND v_sesi.token_ttl_seconds IS NOT NULL
       AND v_sesi.token_rotated_at IS NOT NULL
       AND v_now > v_sesi.token_rotated_at + make_interval(secs => v_sesi.token_ttl_seconds)
    THEN
        RAISE EXCEPTION 'SESSION_TOKEN_EXPIRED: Masa berlaku Kode Masuk Ujian telah habis. Minta Pengawas memperbarui kode sesi.'
            USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int INTO v_ep_count
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0');

    IF v_ep_count = 0 THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    IF v_ep_count > 1 THEN
        RAISE EXCEPTION 'Penempatan peserta ganda/ambigu terdeteksi pada sesi ini. Hubungi Pengawas atau Administrator.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ep.* INTO v_ep
    FROM public.exam_participants ep
    JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
    WHERE ep.sesi_id = v_sesi.sesi_id
      AND ep.id_siswa = v_id_siswa
      AND ep.paket_id = btrim(COALESCE(p_paket_id, ''))
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
      AND (v_period_id IS NULL OR ep.period_id = v_period_id)
      AND rm.status = 'AKTIF'
      AND rm.archived_at IS NULL
      AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ep.paket_id
      AND status = 'AKTIF'
      AND archived_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

    v_official_start := (v_sesi.tanggal + v_sesi.jam_mulai) AT TIME ZONE 'Asia/Jakarta';
    IF v_sesi.jam_selesai IS NOT NULL AND v_sesi.jam_selesai > v_sesi.jam_mulai THEN
        v_official_end := (v_sesi.tanggal + v_sesi.jam_selesai) AT TIME ZONE 'Asia/Jakarta';
    ELSE
        v_official_end := v_official_start + make_interval(mins => COALESCE(v_sesi.durasi_menit, 90));
    END IF;

    IF COALESCE(v_sesi.require_attendance_for_admission, FALSE) THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.exam_room_attendance era
            WHERE era.sesi_id = v_sesi.sesi_id
              AND era.peserta_id = v_ep.peserta_id
              AND era.manual_status IN ('HADIR', 'TERLAMBAT')
        ) THEN
            RAISE EXCEPTION 'ATTENDANCE_REQUIRED_FOR_ADMISSION: Kehadiran Anda belum diverifikasi oleh Pengawas Ruang.'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'OFFICIAL'
      AND sesi_id = v_sesi.sesi_id
      AND paket_id = v_ep.paket_id
      AND id_siswa = v_id_siswa
    FOR UPDATE;
    v_now := clock_timestamp();

    IF NOT FOUND OR v_ea.status = 'NOT_STARTED' THEN
        IF v_now < v_official_start THEN
            RAISE EXCEPTION 'Ujian resmi belum dibuka. Soal hanya dapat dimulai mulai pukul % WIB (%) sesuai jadwal resmi.',
                to_char(v_official_start AT TIME ZONE 'Asia/Jakarta', 'HH24:MI'),
                to_char(v_sesi.tanggal, 'YYYY-MM-DD')
                USING ERRCODE = '42501';
        END IF;

        IF v_now >= v_official_end THEN
            RAISE EXCEPTION 'Waktu jadwal sesi ujian ini telah berakhir (% WIB) sehingga percobaan baru tidak dapat dimulai.',
                to_char(v_official_end AT TIME ZONE 'Asia/Jakarta', 'HH24:MI')
                USING ERRCODE = '42501';
        END IF;

        SELECT ea2.sesi_id INTO v_overlap_sesi
        FROM public.exam_attempts ea2
        WHERE ea2.mode = 'OFFICIAL'
          AND ea2.id_siswa = v_id_siswa
          AND ea2.sesi_id <> v_sesi.sesi_id
          AND ea2.status = 'IN_PROGRESS'
          AND (ea2.deadline_at IS NULL OR ea2.deadline_at > v_now)
        LIMIT 1;

        IF v_overlap_sesi IS NOT NULL THEN
            RAISE EXCEPTION 'Anda masih memiliki ujian resmi lain (%) yang sedang berlangsung. Selesaikan sesi tersebut terlebih dahulu.',
                v_overlap_sesi
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF v_ea.id IS NULL THEN
        v_attempt_code := v_sesi.sesi_id || ':' || v_ep.paket_id || ':' || v_id_siswa;

        INSERT INTO public.exam_attempts (
            attempt_code,
            mode,
            sesi_id,
            paket_id,
            id_siswa,
            ruang_id,
            first_login_at,
            started_at,
            deadline_at,
            continuity_nonce,
            start_identity_confirmed_at,
            participant_watermark_code,
            status
        )
        VALUES (
            v_attempt_code,
            'OFFICIAL',
            v_sesi.sesi_id,
            v_ep.paket_id,
            v_id_siswa,
            v_ep.ruang_id,
            v_now,
            v_now,
            LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end),
            v_initial_nonce,
            CASE WHEN COALESCE(p_identity_confirmed, FALSE) THEN v_now ELSE NULL END,
            'MK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
            'IN_PROGRESS'
        )
        ON CONFLICT (sesi_id, paket_id, id_siswa) WHERE mode = 'OFFICIAL'
        DO NOTHING
        RETURNING id INTO v_inserted_id;

        SELECT * INTO v_ea
        FROM public.exam_attempts
        WHERE mode = 'OFFICIAL'
          AND sesi_id = v_sesi.sesi_id
          AND paket_id = v_ep.paket_id
          AND id_siswa = v_id_siswa
        FOR UPDATE;
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (v_ea.id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = v_ea.id
    FOR UPDATE;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'allowed', FALSE,
            'reason', 'ATTEMPT_ALREADY_FINALIZED',
            'attempt_id', v_ea.id,
            'status', v_ea.status,
            'is_stopped', v_vs.is_stopped,
            'server_now', v_now
        );
    END IF;

    IF v_ea.first_login_at IS NULL THEN
        UPDATE public.exam_attempts
        SET
            first_login_at              = v_now,
            started_at                  = COALESCE(started_at, v_now),
            deadline_at                 = COALESCE(deadline_at, LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)),
            continuity_nonce            = v_initial_nonce,
            start_identity_confirmed_at = CASE WHEN COALESCE(p_identity_confirmed, FALSE) THEN COALESCE(start_identity_confirmed_at, v_now) ELSE start_identity_confirmed_at END,
            participant_watermark_code  = COALESCE(participant_watermark_code, 'MK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))),
            status                      = 'IN_PROGRESS',
            ruang_id                    = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at                  = COALESCE(started_at, v_now),
            deadline_at                 = COALESCE(deadline_at, LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)),
            continuity_nonce            = v_initial_nonce,
            start_identity_confirmed_at = CASE WHEN COALESCE(p_identity_confirmed, FALSE) THEN COALESCE(start_identity_confirmed_at, v_now) ELSE start_identity_confirmed_at END,
            participant_watermark_code  = COALESCE(participant_watermark_code, 'MK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))),
            status                      = 'IN_PROGRESS',
            ruang_id                    = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_inserted_id IS NULL AND COALESCE(btrim(p_continuity_nonce), '') <> v_ea.continuity_nonce THEN
        UPDATE public.violation_states
        SET
            is_blocked        = TRUE,
            pending_reason    = CASE
                WHEN pending_reason = 'VIOLATION_TOKEN_REQUIRED' THEN 'VIOLATION_TOKEN_REQUIRED'
                ELSE 'REENTRY_REQUIRED'
            END,
            last_heartbeat_at = v_now
        WHERE attempt_id = v_ea.id
        RETURNING * INTO v_vs;
    END IF;

    v_reentry_required := (v_vs.is_blocked AND COALESCE(v_vs.pending_reason, '') = 'REENTRY_REQUIRED');

    RETURN jsonb_build_object(
        'allowed', NOT (v_vs.is_blocked OR v_vs.is_stopped),
        'reentry_required', v_reentry_required,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'sesi_id', v_ea.sesi_id,
        'nama_sesi', v_sesi.nama_sesi,
        'paket_id', v_ea.paket_id,
        'mapel', v_ep.mapel,
        'ruang_id', v_ea.ruang_id,
        'durasi_menit', v_sesi.durasi_menit,
        'participant_watermark_code', v_ea.participant_watermark_code,
        'continuity_nonce', CASE WHEN v_vs.is_blocked THEN NULL ELSE v_ea.continuity_nonce END,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'is_blocked', v_vs.is_blocked,
        'pending_reason', v_vs.pending_reason,
        'violation_count', v_vs.violation_count,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_student_practice_review(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_id_siswa       TEXT;
    v_ea             public.exam_attempts%ROWTYPE;
    v_pkg            public.question_packages%ROWTYPE;
    v_res            public.exam_results%ROWTYPE;
    v_pkg_in_official BOOLEAN := FALSE;
    v_has_redacted   BOOLEAN := FALSE;
    v_items          JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_id_siswa := public.current_student_id();
    IF v_id_siswa IS NULL OR public.current_app_role() <> 'SISWA' THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat melihat ulasan latihan.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id
      AND ea.id_siswa = v_id_siswa
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Percobaan tidak ditemukan atau bukan milik akun Anda.' USING ERRCODE = 'P0002';
    END IF;

    IF v_ea.mode <> 'PRACTICE' THEN
        RAISE EXCEPTION 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN: Pembahasan dilarang untuk ujian resmi (OFFICIAL).'
            USING ERRCODE = '42501';
    END IF;
    IF v_ea.status <> 'SUBMITTED' THEN
        RAISE EXCEPTION 'Ulasan hanya tersedia setelah latihan dikumpulkan (SUBMITTED).' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages qp
    WHERE qp.paket_id = v_ea.paket_id
      AND qp.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND OR v_pkg.allow_practice_review IS NOT TRUE THEN
        RAISE EXCEPTION 'PRACTICE_REVIEW_DISABLED: Guru/Admin belum mengaktifkan ulasan pembahasan pada paket latihan ini.'
            USING ERRCODE = '42501';
    END IF;

    -- Guard 1: Package itself is scheduled or linked to any non-archived DRAFT/AKTIF official exam session
    SELECT EXISTS (
        SELECT 1
        FROM public.exam_participants ep
        JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        WHERE ep.paket_id = v_ea.paket_id
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND es.archived_at IS NULL
          AND es.status IN ('DRAFT', 'AKTIF')
    ) INTO v_pkg_in_official;

    IF v_pkg_in_official THEN
        RAISE EXCEPTION 'OFFICIAL_EXAM_REUSE_BLOCKED: Paket ini terhubung ke jadwal ujian resmi aktif/mendatang sehingga ulasan dikunci demi kerahasiaan.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_res
    FROM public.exam_results er
    WHERE er.attempt_id = v_ea.id
      AND er.archived_at IS NULL
    LIMIT 1;

    WITH official_item_hashes AS (
        SELECT DISTINCT md5(regexp_replace(lower(btrim(oq.pertanyaan_html)), '\s+', ' ', 'g')) AS stem_md5
        FROM public.questions oq
        JOIN public.question_packages oqp ON oqp.paket_id = oq.paket_id
        WHERE oq.archived_at IS NULL
          AND oq.status = 'AKTIF'
          AND oqp.archived_at IS NULL
          AND oqp.status = 'AKTIF'
          AND oq.paket_id <> v_ea.paket_id
          AND (
              oqp.mode_default = 'OFFICIAL'
              OR EXISTS (
                  SELECT 1
                  FROM public.exam_participants ep
                  JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
                  WHERE ep.paket_id = oq.paket_id
                    AND ep.archived_at IS NULL
                    AND es.archived_at IS NULL
                    AND es.status IN ('DRAFT', 'AKTIF')
              )
          )
    )
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id_soal', q.id_soal,
                'urutan', q.urutan,
                'jenis_soal', q.jenis_soal,
                'pertanyaan_html', q.pertanyaan_html,
                'opsi_a', q.opsi_a,
                'opsi_b', q.opsi_b,
                'opsi_c', q.opsi_c,
                'opsi_d', q.opsi_d,
                'opsi_e', q.opsi_e,
                'media_keys', q.media_keys,
                'poin', q.poin,
                'student_answer', CASE WHEN reused.is_reused THEN NULL ELSE public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer) END,
                'item_status', CASE WHEN reused.is_reused THEN NULL ELSE sc.o_status END,
                'earned_points', CASE WHEN reused.is_reused THEN NULL ELSE sc.o_earned END,
                'is_redacted', reused.is_reused,
                'kunci_jawaban', CASE WHEN reused.is_reused THEN NULL ELSE public.normalize_answer_key(q.jenis_soal, q.kunci_jawaban) END,
                'pembahasan', CASE WHEN reused.is_reused THEN NULL ELSE NULLIF(btrim(q.pembahasan), '') END,
                'redacted_reason', CASE WHEN reused.is_reused THEN 'FEEDBACK_WITHHELD_POLICY' ELSE NULL END
            )
            ORDER BY q.urutan, q.id_soal
        ),
        '[]'::jsonb
    ),
    COALESCE(bool_or(reused.is_reused), FALSE)
    INTO v_items, v_has_redacted
    FROM public.questions q
    LEFT JOIN public.exam_answers a
      ON a.attempt_id = v_ea.id
     AND a.id_soal = q.id_soal
    CROSS JOIN LATERAL public._sl5_score_item(
        q.jenis_soal,
        q.kunci_jawaban,
        q.poin,
        public.normalize_student_answer(q.jenis_soal, a.answer_json, a.legacy_answer),
        public._sl5_question_bonus_active(q.id)
    ) AS sc
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM official_item_hashes oh
            WHERE oh.stem_md5 = md5(regexp_replace(lower(btrim(q.pertanyaan_html)), '\s+', ' ', 'g'))
        ) AS is_reused
    ) AS reused
    WHERE q.paket_id = v_ea.paket_id
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'paket_id', v_pkg.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', v_pkg.mapel,
        'summary_withheld', v_has_redacted,
        'nilai', CASE WHEN v_has_redacted THEN NULL ELSE v_res.nilai END,
        'jumlah_benar', CASE WHEN v_has_redacted THEN NULL ELSE v_res.jumlah_benar END,
        'jumlah_salah', CASE WHEN v_has_redacted THEN NULL ELSE v_res.jumlah_salah END,
        'tidak_dijawab', CASE WHEN v_has_redacted THEN NULL ELSE v_res.tidak_dijawab END,
        'submitted_at', v_ea.submitted_at,
        'items', v_items,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_student_practice_review(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_student_practice_review(UUID) TO authenticated;

-- ============================================================================
-- 4. F14 Unlock Governance: Tightened Issuer Check, Issued Counter, Mandatory Reason (#097)
-- ============================================================================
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
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
    SELECT CASE
        WHEN p_issuer_role = 'ADMIN' THEN EXISTS (
            SELECT 1
            FROM public.user_roles ur
            JOIN auth.users au ON au.id = ur.user_id
            WHERE ur.user_id = p_issuer_user_id
              AND ur.role = 'ADMIN'
              AND ur.active = TRUE
              AND au.disabled_at IS NULL
        )
        WHEN p_issuer_role = 'PENGAWAS' THEN p_issuer_proctor_id IS NOT NULL AND EXISTS (
            SELECT 1
            FROM public.exam_attempts ea
            JOIN public.proctor_session_assignments psa ON psa.sesi_id = ea.sesi_id
            JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
            JOIN public.rooms rm ON rm.ruang_id = psa.ruang_id
            JOIN public.proctors pr ON pr.id_pengawas = psa.id_pengawas
            JOIN public.user_roles ur ON ur.user_id = pr.auth_user_id
            JOIN auth.users au ON au.id = pr.auth_user_id
            WHERE ea.id = p_attempt_id
              AND ea.mode = 'OFFICIAL'
              AND psa.id_pengawas = p_issuer_proctor_id
              AND pr.auth_user_id = p_issuer_user_id
              AND public.are_rooms_in_same_physical_room(psa.ruang_id, ea.ruang_id)
              AND psa.status = 'AKTIF'
              AND psa.archived_at IS NULL
              AND es.archived_at IS NULL
              AND rm.archived_at IS NULL
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND COALESCE(pr.is_proctor, FALSE) = TRUE
              AND ur.role IN ('PENGAWAS', 'GURU')
              AND ur.active = TRUE
              AND au.disabled_at IS NULL
        )
        ELSE FALSE
    END;
$$;

REVOKE ALL ON FUNCTION public._sl6_unlock_issuer_authorized(UUID, TEXT, UUID, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_validate_unlock_reason(
    p_reason_code TEXT,
    p_reason_note TEXT
)
RETURNS TABLE(reason_code TEXT, reason_note TEXT)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_code TEXT := upper(btrim(COALESCE(p_reason_code, '')));
    v_note TEXT := left(btrim(COALESCE(p_reason_note, '')), 500);
BEGIN
    IF v_code NOT IN (
        'DEVICE_SWITCH',
        'NETWORK_DROP',
        'BROWSER_CRASH',
        'ACCIDENTAL_FOCUS_LOSS',
        'PROCTOR_INSPECTION_CLEARED',
        'ACCESSIBILITY_NEED',
        'EMERGENCY_EXCEPTION',
        'OTHER_VERIFIED'
    ) THEN
        RAISE EXCEPTION 'UNLOCK_REASON_REQUIRED: Alasan terstruktur pembukaan kunci wajib dipilih sebelum menerbitkan kode.'
            USING ERRCODE = '22023';
    END IF;
    IF v_code = 'OTHER_VERIFIED' AND length(v_note) < 5 THEN
        RAISE EXCEPTION 'UNLOCK_REASON_REQUIRED: Alasan khusus (OTHER_VERIFIED) wajib disertai keterangan minimal 5 karakter.'
            USING ERRCODE = '22023';
    END IF;
    reason_code := v_code;
    reason_note := v_note;
    RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_validate_unlock_reason(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

DROP FUNCTION IF EXISTS public.rpc_issue_proctor_token(UUID, TEXT, INT);

CREATE OR REPLACE FUNCTION public.rpc_issue_proctor_token(
    p_attempt_id UUID,
    p_purpose TEXT,
    p_ttl_minutes INT DEFAULT 10,
    p_reason_code TEXT DEFAULT NULL,
    p_reason_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_role        TEXT := public.current_app_role();
    v_purpose     TEXT := upper(btrim(COALESCE(p_purpose, '')));
    v_reason_code TEXT;
    v_reason_note TEXT;
    v_res         JSONB;
    v_vs          public.violation_states%ROWTYPE;
    v_now         TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL OR NOT (v_role = 'ADMIN' OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;

    SELECT r.reason_code, r.reason_note
    INTO v_reason_code, v_reason_note
    FROM public._sl10_validate_unlock_reason(p_reason_code, p_reason_note) AS r;

    v_res := public._sl4_issue_proctor_token_core(p_attempt_id, p_purpose, p_ttl_minutes);

    UPDATE public.violation_states
    SET active_qr_hash           = NULL,
        unlock_issuer_user_id    = NULL,
        unlock_issuer_role       = NULL,
        unlock_issuer_proctor_id = NULL,
        unlock_incident_key      = NULL,
        unlock_last_state        = 'ISSUED',
        unlock_last_state_at     = v_now,
        unlock_reason_code       = v_reason_code,
        unlock_reason_note       = v_reason_note,
        violation_tokens_issued  = CASE WHEN v_purpose = 'VIOLATION' THEN violation_tokens_issued + 1 ELSE violation_tokens_issued END,
        reentry_tokens_issued    = CASE WHEN v_purpose = 'REENTRY' THEN reentry_tokens_issued + 1 ELSE reentry_tokens_issued END
    WHERE attempt_id = p_attempt_id
    RETURNING * INTO v_vs;

    RETURN v_res || jsonb_build_object(
        'reason_code', v_reason_code,
        'violation_tokens_issued', v_vs.violation_tokens_issued,
        'reentry_tokens_issued', v_vs.reentry_tokens_issued
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT, TEXT, TEXT) TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT);

CREATE OR REPLACE FUNCTION public.rpc_sl6_issue_exam_unlock(
    p_attempt_id UUID,
    p_purpose TEXT,
    p_ttl_seconds INT DEFAULT 90,
    p_reason_code TEXT DEFAULT NULL,
    p_reason_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_role        TEXT := public.current_app_role();
    v_ttl         INT := LEAST(300, GREATEST(30, COALESCE(p_ttl_seconds, 90)));
    v_purpose     TEXT := upper(btrim(COALESCE(p_purpose, '')));
    v_reason_code TEXT;
    v_reason_note TEXT;
    v_prev        public.violation_states%ROWTYPE;
    v_had_prev    BOOLEAN := FALSE;
    v_core        JSONB;
    v_secret      TEXT;
    v_expires     TIMESTAMPTZ;
    v_now         TIMESTAMPTZ;
    v_vs          public.violation_states%ROWTYPE;
    v_ea          public.exam_attempts%ROWTYPE;
    v_student     public.students%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat membuka kunci ujian'
            USING ERRCODE = '42501';
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;

    SELECT r.reason_code, r.reason_note
    INTO v_reason_code, v_reason_note
    FROM public._sl10_validate_unlock_reason(p_reason_code, p_reason_note) AS r;

    PERFORM 1 FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();
    SELECT * INTO v_prev FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    IF FOUND AND v_prev.active_token_hash IS NOT NULL AND v_prev.token_expires_at >= v_now THEN
        v_had_prev := TRUE;
    END IF;

    v_core := public._sl4_issue_proctor_token_core(p_attempt_id, p_purpose, 1);

    v_secret := upper(replace(gen_random_uuid()::text, '-', ''));
    v_expires := v_now + make_interval(secs => v_ttl);

    UPDATE public.violation_states
    SET active_qr_hash           = encode(pg_catalog.sha256(convert_to(v_secret, 'UTF8')), 'hex'),
        token_expires_at         = v_expires,
        unlock_issuer_user_id    = v_uid,
        unlock_issuer_role       = v_role,
        unlock_issuer_proctor_id = CASE WHEN v_role = 'PENGAWAS' THEN public.current_proctor_id() ELSE NULL END,
        unlock_incident_key      = public._sl6_unlock_incident_key(pending_reason, violation_count),
        unlock_last_state        = 'ISSUED',
        unlock_last_state_at     = v_now,
        unlock_reason_code       = v_reason_code,
        unlock_reason_note       = v_reason_note,
        violation_tokens_issued  = CASE WHEN v_purpose = 'VIOLATION' THEN violation_tokens_issued + 1 ELSE violation_tokens_issued END,
        reentry_tokens_issued    = CASE WHEN v_purpose = 'REENTRY' THEN reentry_tokens_issued + 1 ELSE reentry_tokens_issued END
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
        format('Buka kunci (%s) alasan %s%s; berlaku %s detik%s',
               v_role, v_reason_code,
               CASE WHEN v_reason_note <> '' THEN ' - ' || v_reason_note ELSE '' END,
               v_ttl,
               CASE WHEN v_had_prev THEN '; otorisasi sebelumnya diganti' ELSE '' END),
        v_uid
    );

    RETURN (v_core - 'expires_at') || jsonb_build_object(
        'expires_at', v_expires,
        'ttl_seconds', v_ttl,
        'qr_payload', 'MGU1.' || (v_core ->> 'token_code') || '.' || v_secret,
        'replaced_previous', v_had_prev,
        'reason_code', v_reason_code,
        'violation_tokens_issued', v_vs.violation_tokens_issued,
        'reentry_tokens_issued', v_vs.reentry_tokens_issued,
        'incident', jsonb_build_object('pending_reason', v_vs.pending_reason, 'violation_count', v_vs.violation_count),
        'credential', 'TOKEN_AND_QR_SINGLE_USE'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_sl6_issue_exam_unlock(UUID, TEXT, INT, TEXT, TEXT) TO authenticated;

-- Lock finalized room minutes + append-only addendum (F14)
CREATE OR REPLACE FUNCTION public.rpc_upsert_room_minutes(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_room_condition TEXT DEFAULT 'TERTIB',
    p_general_notes TEXT DEFAULT '',
    p_proctor_names_override TEXT DEFAULT '',
    p_finalize BOOLEAN DEFAULT FALSE,
    p_expected_version INT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid        UUID := auth.uid();
    v_role       TEXT := public.current_app_role();
    v_sid_raw    TEXT := NULLIF(btrim(COALESCE(auth.jwt() ->> 'sid', '')), '');
    v_sid        UUID := CASE WHEN v_sid_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_sid_raw::uuid ELSE NULL END;
    v_sesi_id    TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id   TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_scope_key  TEXT;
    v_phys_id    TEXT;
    v_cond       TEXT := upper(btrim(COALESCE(p_room_condition, 'TERTIB')));
    v_notes      TEXT := left(btrim(COALESCE(p_general_notes, '')), 4000);
    v_proc_names TEXT := left(btrim(COALESCE(p_proctor_names_override, '')), 500);
    v_actor_name TEXT := 'Administrator';
    v_existing   public.exam_room_minutes%ROWTYPE;
    v_saved      public.exam_room_minutes%ROWTYPE;
    v_now        TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_cond NOT IN ('TERTIB', 'TERTIB_DENGAN_CATATAN', 'GANGGUAN_TEKNIS', 'DARURAT') THEN
        RAISE EXCEPTION 'Kondisi ruang tidak valid.' USING ERRCODE = '22023';
    END IF;

    v_scope_key := public.resolve_room_scope_key(v_ruang_id);
    IF v_scope_key IS NULL THEN
        RAISE EXCEPTION 'Ruang ujian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    SELECT NULLIF(btrim(r.physical_room_id), '') INTO v_phys_id FROM public.rooms r WHERE r.ruang_id = v_ruang_id LIMIT 1;

    IF v_role = 'PENGAWAS' THEN
        SELECT COALESCE(p.nama, p.id_pengawas) INTO v_actor_name FROM public.proctors p WHERE p.auth_user_id = v_uid LIMIT 1;
    END IF;

    SELECT * INTO v_existing
    FROM public.exam_room_minutes m
    WHERE m.sesi_id = v_sesi_id
      AND m.room_scope_key = v_scope_key
    FOR UPDATE;
    v_now := clock_timestamp();

    IF NOT FOUND THEN
        IF p_expected_version IS NOT NULL AND p_expected_version > 0 THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Berita acara belum ada pada versi tersebut.' USING ERRCODE = '40001';
        END IF;
        INSERT INTO public.exam_room_minutes (
            sesi_id, room_scope_key, physical_room_id, room_condition, general_notes, proctor_names_override,
            finalized_at, version, updated_by_user_id, updated_by_session_id, updated_by_role, updated_by_name
        )
        VALUES (
            v_sesi_id, v_scope_key, v_phys_id, v_cond, v_notes, v_proc_names,
            CASE WHEN COALESCE(p_finalize, FALSE) THEN v_now ELSE NULL END,
            1, v_uid, v_sid, v_role, COALESCE(v_actor_name, v_role)
        )
        RETURNING * INTO v_saved;
    ELSE
        IF v_existing.finalized_at IS NOT NULL THEN
            RAISE EXCEPTION 'MINUTES_FINALIZED_LOCKED: Berita acara ruang sudah difinalisasi dan terkunci. Tambahkan catatan adendum bila diperlukan.'
                USING ERRCODE = '42501';
        END IF;
        IF p_expected_version IS NOT NULL AND v_existing.version <> p_expected_version THEN
            RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Berita acara telah diperbarui oleh operator lain (versi server %, versi Anda %). Muat ulang dahulu.',
                v_existing.version, p_expected_version USING ERRCODE = '40001';
        END IF;
        UPDATE public.exam_room_minutes
        SET room_condition = v_cond,
            general_notes = v_notes,
            proctor_names_override = v_proc_names,
            finalized_at = CASE WHEN COALESCE(p_finalize, FALSE) THEN COALESCE(finalized_at, v_now) ELSE finalized_at END,
            version = version + 1,
            updated_by_user_id = v_uid,
            updated_by_session_id = v_sid,
            updated_by_role = v_role,
            updated_by_name = COALESCE(v_actor_name, v_role)
        WHERE id = v_existing.id
        RETURNING * INTO v_saved;
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'minutes', jsonb_build_object(
            'id', v_saved.id,
            'sesi_id', v_saved.sesi_id,
            'room_scope_key', v_saved.room_scope_key,
            'room_condition', v_saved.room_condition,
            'general_notes', v_saved.general_notes,
            'proctor_names_override', v_saved.proctor_names_override,
            'finalized_at', v_saved.finalized_at,
            'version', v_saved.version,
            'updated_by_role', v_saved.updated_by_role,
            'updated_by_name', v_saved.updated_by_name,
            'updated_at', v_saved.updated_at
        ),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_upsert_room_minutes(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_upsert_room_minutes(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_append_room_minutes_addendum(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_addendum_note TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid        UUID := auth.uid();
    v_role       TEXT := public.current_app_role();
    v_sesi_id    TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id   TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_note       TEXT := left(btrim(COALESCE(p_addendum_note, '')), 2000);
    v_scope_key  TEXT;
    v_min        public.exam_room_minutes%ROWTYPE;
    v_actor_name TEXT := 'Administrator';
    v_add        public.exam_room_minutes_addenda%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF length(v_note) < 3 THEN
        RAISE EXCEPTION 'Catatan adendum minimal 3 karakter.' USING ERRCODE = '22023';
    END IF;
    v_scope_key := public.resolve_room_scope_key(v_ruang_id);
    SELECT * INTO v_min FROM public.exam_room_minutes WHERE sesi_id = v_sesi_id AND room_scope_key = v_scope_key;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Berita acara ruang belum dibuat.' USING ERRCODE = 'P0002';
    END IF;
    IF v_role = 'PENGAWAS' THEN
        SELECT COALESCE(p.nama, p.id_pengawas) INTO v_actor_name FROM public.proctors p WHERE p.auth_user_id = v_uid LIMIT 1;
    END IF;
    INSERT INTO public.exam_room_minutes_addenda (
        minutes_id, sesi_id, room_scope_key, addendum_note, actor_user_id, actor_role, actor_name
    )
    VALUES (v_min.id, v_sesi_id, v_scope_key, v_note, v_uid, v_role, COALESCE(v_actor_name, v_role))
    RETURNING * INTO v_add;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'id', v_add.id,
        'minutes_id', v_add.minutes_id,
        'addendum_note', v_add.addendum_note,
        'actor_role', v_add.actor_role,
        'actor_name', v_add.actor_name,
        'created_at', v_add.created_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_append_room_minutes_addendum(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_append_room_minutes_addendum(TEXT, TEXT, TEXT) TO authenticated;

-- F14: Keyset cursor & filter pushdown inside UNION ALL + accurate actor attribution
CREATE OR REPLACE FUNCTION public.rpc_admin_list_audit_logs(
    p_category TEXT DEFAULT 'all',
    p_from TIMESTAMPTZ DEFAULT NULL,
    p_to TIMESTAMPTZ DEFAULT NULL,
    p_role TEXT DEFAULT NULL,
    p_action TEXT DEFAULT NULL,
    p_actor TEXT DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_cursor_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_limit INT DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
SET jit = off
AS $$
DECLARE
    v_cat    TEXT := lower(btrim(COALESCE(p_category, 'all')));
    v_role   TEXT := NULLIF(upper(btrim(COALESCE(p_role, ''))), '');
    v_action TEXT := lower(btrim(COALESCE(p_action, '')));
    v_actor  TEXT := lower(btrim(COALESCE(p_actor, '')));
    v_search TEXT := lower(btrim(COALESCE(p_search, '')));
    v_limit  INT := GREATEST(1, LEAST(200, COALESCE(p_limit, 100)));
    v_items  JSONB := '[]'::jsonb;
    v_more   BOOLEAN := FALSE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: eksplorasi log audit lengkap hanya untuk Administrator aktif.'
            USING ERRCODE = '42501';
    END IF;

    IF v_cat NOT IN ('all', 'activity', 'violation', 'session', 'operational') THEN
        v_cat := 'all';
    END IF;

    WITH combined AS (
        (
            SELECT
                al.id,
                'activity'::text AS category,
                al.created_at,
                al.aktivitas AS action_name,
                COALESCE(ur.role, 'SISTEM') AS actor_role,
                CASE
                    WHEN ur.role = 'ADMIN' THEN COALESCE(ur.linked_entity_id, 'Administrator')
                    WHEN ur.role IN ('PENGAWAS', 'GURU') THEN COALESCE(pr.nama, ur.linked_entity_id, ur.role)
                    WHEN ur.role = 'SISWA' THEN COALESCE(st_act.nama, NULLIF(al.nama, ''), NULLIF(al.id_siswa, ''), al.actor_user_id::text)
                    ELSE COALESCE(al.actor_user_id::text, 'SISTEM')
                END AS actor_label,
                COALESCE(NULLIF(al.nama, ''), NULLIF(al.id_siswa, ''), '') AS target_label,
                al.actor_user_id,
                NULL::uuid AS actor_session_id,
                al.sesi_id,
                al.paket_id,
                al.id_siswa,
                al.kelas,
                al.mapel,
                al.ruang_id,
                al.keterangan AS summary,
                COALESCE(al.ip, '') AS ip_address,
                (COALESCE(ur.role, '') = 'ADMIN') AS shared_admin_notice
            FROM public.activity_logs al
            LEFT JOIN public.user_roles ur ON ur.user_id = al.actor_user_id
            LEFT JOIN public.proctors pr ON pr.auth_user_id = al.actor_user_id
            LEFT JOIN public.students st_act ON st_act.auth_user_id = al.actor_user_id
            WHERE v_cat IN ('all', 'activity')
              AND (p_from IS NULL OR al.created_at >= p_from)
              AND (p_to IS NULL OR al.created_at <= p_to)
              AND (p_cursor_at IS NULL OR al.created_at < p_cursor_at OR (al.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND al.id < p_cursor_id))
              AND (v_role IS NULL OR v_role = 'ALL' OR COALESCE(ur.role, 'SISTEM') = v_role)
              AND (v_action = '' OR position(v_action IN lower(al.aktivitas)) > 0)
              AND (v_actor = '' OR position(v_actor IN lower(COALESCE(pr.nama, st_act.nama, ur.linked_entity_id, al.actor_user_id::text, 'SISTEM'))) > 0)
              AND (v_search = '' OR position(v_search IN lower(al.aktivitas || ' ' || COALESCE(al.keterangan, '') || ' ' || COALESCE(al.nama, '') || ' ' || COALESCE(al.id_siswa, ''))) > 0)
            ORDER BY al.created_at DESC, al.id DESC
            LIMIT v_limit + 1
        )

        UNION ALL

        (
            SELECT
                vl.id,
                'violation'::text AS category,
                vl.created_at,
                vl.jenis || ' (' || vl.tingkat || ')' AS action_name,
                vl.actor_role,
                CASE
                    WHEN vl.actor_role = 'ADMIN' THEN COALESCE(ur.linked_entity_id, 'Administrator')
                    WHEN vl.actor_role IN ('PENGAWAS', 'GURU') THEN COALESCE(pr.nama, ur.linked_entity_id, vl.actor_role)
                    ELSE COALESCE(NULLIF(vl.nama, ''), NULLIF(vl.id_siswa, ''), 'SISTEM')
                END AS actor_label,
                COALESCE(NULLIF(vl.nama, ''), NULLIF(vl.id_siswa, ''), '') AS target_label,
                vl.actor_user_id,
                NULL::uuid AS actor_session_id,
                vl.sesi_id,
                vl.paket_id,
                vl.id_siswa,
                vl.kelas,
                vl.mapel,
                vl.ruang_id,
                btrim(vl.keterangan || CASE WHEN vl.tindakan <> '' THEN ' | Tindakan: ' || vl.tindakan ELSE '' END) AS summary,
                ''::text AS ip_address,
                (vl.actor_role = 'ADMIN') AS shared_admin_notice
            FROM public.violation_logs vl
            LEFT JOIN public.user_roles ur ON ur.user_id = vl.actor_user_id
            LEFT JOIN public.proctors pr ON pr.auth_user_id = vl.actor_user_id
            WHERE v_cat IN ('all', 'violation')
              AND (p_from IS NULL OR vl.created_at >= p_from)
              AND (p_to IS NULL OR vl.created_at <= p_to)
              AND (p_cursor_at IS NULL OR vl.created_at < p_cursor_at OR (vl.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND vl.id < p_cursor_id))
              AND (v_role IS NULL OR v_role = 'ALL' OR vl.actor_role = v_role)
              AND (v_action = '' OR position(v_action IN lower(vl.jenis || ' (' || vl.tingkat || ')')) > 0)
              AND (v_actor = '' OR position(v_actor IN lower(COALESCE(pr.nama, vl.nama, ur.linked_entity_id, vl.actor_user_id::text, ''))) > 0)
              AND (v_search = '' OR position(v_search IN lower(vl.jenis || ' ' || vl.keterangan || ' ' || COALESCE(vl.nama, '') || ' ' || COALESCE(vl.id_siswa, ''))) > 0)
            ORDER BY vl.created_at DESC, vl.id DESC
            LIMIT v_limit + 1
        )

        UNION ALL

        (
            SELECT
                sa.id,
                'session'::text AS category,
                sa.created_at,
                sa.event_type AS action_name,
                COALESCE(ur.role, 'AUTH') AS actor_role,
                COALESCE(pr.nama, st_act.nama, ur.linked_entity_id, sa.actor_user_id::text, sa.user_id::text, 'AUTH') AS actor_label,
                ''::text AS target_label,
                COALESCE(sa.actor_user_id, sa.user_id) AS actor_user_id,
                sa.session_id AS actor_session_id,
                NULL::text AS sesi_id,
                NULL::text AS paket_id,
                NULL::text AS id_siswa,
                NULL::text AS kelas,
                NULL::text AS mapel,
                NULL::text AS ruang_id,
                btrim(COALESCE(sa.client_type, '') || CASE WHEN sa.reason <> '' THEN ' | ' || sa.reason ELSE '' END) AS summary,
                COALESCE(sa.ip_address, '') AS ip_address,
                (COALESCE(ur.role, '') = 'ADMIN') AS shared_admin_notice
            FROM auth.session_audit_logs sa
            LEFT JOIN public.user_roles ur ON ur.user_id = COALESCE(sa.actor_user_id, sa.user_id)
            LEFT JOIN public.proctors pr ON pr.auth_user_id = COALESCE(sa.actor_user_id, sa.user_id)
            LEFT JOIN public.students st_act ON st_act.auth_user_id = COALESCE(sa.actor_user_id, sa.user_id)
            WHERE v_cat IN ('all', 'session')
              AND (p_from IS NULL OR sa.created_at >= p_from)
              AND (p_to IS NULL OR sa.created_at <= p_to)
              AND (p_cursor_at IS NULL OR sa.created_at < p_cursor_at OR (sa.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND sa.id < p_cursor_id))
              AND (v_role IS NULL OR v_role = 'ALL' OR COALESCE(ur.role, 'AUTH') = v_role)
              AND (v_action = '' OR position(v_action IN lower(sa.event_type)) > 0)
              AND (v_actor = '' OR position(v_actor IN lower(COALESCE(pr.nama, st_act.nama, ur.linked_entity_id, sa.user_id::text, ''))) > 0)
              AND (v_search = '' OR position(v_search IN lower(sa.event_type || ' ' || COALESCE(sa.reason, '') || ' ' || COALESCE(ur.linked_entity_id, ''))) > 0)
            ORDER BY sa.created_at DESC, sa.id DESC
            LIMIT v_limit + 1
        )

        UNION ALL

        (
            SELECT
                oa.id,
                'operational'::text AS category,
                oa.created_at,
                oa.action_name || ' [' || oa.verification_status || ']' AS action_name,
                oa.actor_role,
                COALESCE(pr.nama, oa.actor_entity_id, oa.actor_user_id::text) AS actor_label,
                ''::text AS target_label,
                oa.actor_user_id,
                oa.actor_session_id,
                NULL::text AS sesi_id,
                NULL::text AS paket_id,
                NULL::text AS id_siswa,
                NULL::text AS kelas,
                NULL::text AS mapel,
                NULL::text AS ruang_id,
                oa.target_resource || COALESCE(' (' || oa.target_id || ')', '') AS summary,
                ''::text AS ip_address,
                (oa.actor_role = 'ADMIN') AS shared_admin_notice
            FROM public.operational_action_audit oa
            LEFT JOIN public.proctors pr ON pr.auth_user_id = oa.actor_user_id
            WHERE v_cat IN ('all', 'operational')
              AND (p_from IS NULL OR oa.created_at >= p_from)
              AND (p_to IS NULL OR oa.created_at <= p_to)
              AND (p_cursor_at IS NULL OR oa.created_at < p_cursor_at OR (oa.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND oa.id < p_cursor_id))
              AND (v_role IS NULL OR v_role = 'ALL' OR oa.actor_role = v_role)
              AND (v_action = '' OR position(v_action IN lower(oa.action_name)) > 0)
              AND (v_actor = '' OR position(v_actor IN lower(COALESCE(pr.nama, oa.actor_entity_id, oa.actor_user_id::text))) > 0)
              AND (v_search = '' OR position(v_search IN lower(oa.action_name || ' ' || oa.target_resource || ' ' || COALESCE(oa.target_id, ''))) > 0)
            ORDER BY oa.created_at DESC, oa.id DESC
            LIMIT v_limit + 1
        )
    ),
    paged_probe AS (
        SELECT c.*
        FROM combined c
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT v_limit + 1
    ),
    paged AS (
        SELECT * FROM paged_probe ORDER BY created_at DESC, id DESC LIMIT v_limit
    )
    SELECT
        ((SELECT count(*) FROM paged_probe) > v_limit),
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', p.id,
                        'category', p.category,
                        'created_at', p.created_at,
                        'action_name', p.action_name,
                        'actor_role', p.actor_role,
                        'actor_label', p.actor_label,
                        'target_label', NULLIF(p.target_label, ''),
                        'actor_user_id', p.actor_user_id,
                        'actor_session_id', p.actor_session_id,
                        'sesi_id', p.sesi_id,
                        'paket_id', p.paket_id,
                        'id_siswa', p.id_siswa,
                        'kelas', p.kelas,
                        'mapel', p.mapel,
                        'ruang_id', p.ruang_id,
                        'summary', p.summary,
                        'ip_address', NULLIF(p.ip_address, ''),
                        'shared_admin_notice', p.shared_admin_notice
                    )
                    ORDER BY p.created_at DESC, p.id DESC
                )
                FROM paged p
            ),
            '[]'::jsonb
        )
      INTO v_more, v_items;

    RETURN jsonb_build_object(
        'items', v_items,
        'has_more', COALESCE(v_more, FALSE),
        'next_cursor_at', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'created_at') ELSE NULL END,
        'next_cursor_id', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'id') ELSE NULL END,
        'limit', v_limit,
        'shared_admin_attribution_policy', 'SHARED_ADMIN_ACCOUNT_RECORDS_ACCOUNT_AND_SESSION_ONLY',
        'server_now', clock_timestamp()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_audit_logs(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_audit_logs(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT) TO authenticated;

-- ============================================================================
-- 5. New Scoped WP-05/06/08 Governance, Warning, Help, Hold & Audit Checkpoints
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_send_directed_warning(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_message_text TEXT,
    p_severity TEXT DEFAULT 'PERINGATAN',
    p_target_attempt_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_role      TEXT := public.current_app_role();
    v_sesi_id   TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id  TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_sev       TEXT := upper(btrim(COALESCE(p_severity, 'PERINGATAN')));
    v_msg       TEXT := left(btrim(COALESCE(p_message_text, '')), 500);
    v_ea        public.exam_attempts%ROWTYPE;
    v_aud_cnt   INT := 1;
    v_row       public.exam_directed_warnings%ROWTYPE;
    v_now       TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Pengawas ruang atau Admin yang dapat mengirim peringatan.' USING ERRCODE = '42501';
    END IF;
    IF length(v_msg) < 2 THEN
        RAISE EXCEPTION 'Pesan peringatan wajib diisi.' USING ERRCODE = '22023';
    END IF;
    IF v_sev NOT IN ('INFO', 'PERINGATAN', 'TEGAS') THEN
        RAISE EXCEPTION 'Tingkat peringatan tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: sesi/ruang bukan penugasan aktif Anda.' USING ERRCODE = '42501';
    END IF;

    IF p_target_attempt_id IS NOT NULL THEN
        SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_target_attempt_id;
        IF NOT FOUND OR v_ea.sesi_id <> v_sesi_id OR NOT public.are_rooms_in_same_physical_room(v_ea.ruang_id, v_ruang_id) THEN
            RAISE EXCEPTION 'Akses ditolak: peserta target berada di luar sesi atau ruang pengawasan Anda.' USING ERRCODE = '42501';
        END IF;
        v_aud_cnt := 1;
        v_ruang_id := v_ea.ruang_id;
    ELSE
        SELECT count(*)::int INTO v_aud_cnt
        FROM public.exam_participants ep
        WHERE ep.sesi_id = v_sesi_id
          AND public.are_rooms_in_same_physical_room(ep.ruang_id, v_ruang_id)
          AND ep.status = 'AKTIF'
          AND ep.archived_at IS NULL;
    END IF;

    INSERT INTO public.exam_directed_warnings (
        sesi_id, ruang_id, target_attempt_id, audience_snapshot_count, severity, message_text, issuer_user_id, issuer_role
    )
    VALUES (v_sesi_id, v_ruang_id, p_target_attempt_id, v_aud_cnt, v_sev, v_msg, v_uid, v_role)
    RETURNING * INTO v_row;

    IF p_target_attempt_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'attempt_control:' || p_target_attempt_id::text,
            'DIRECTED_WARNING',
            v_sesi_id,
            v_ruang_id,
            p_target_attempt_id,
            jsonb_build_object('warning_id', v_row.id, 'severity', v_sev, 'message', v_msg, 'scope', 'INDIVIDUAL', 'created_at', v_now)
        );
    ELSE
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_sesi_id || ':' || v_ruang_id,
            'DIRECTED_GROUP_WARNING',
            v_sesi_id,
            v_ruang_id,
            NULL,
            jsonb_build_object('warning_id', v_row.id, 'severity', v_sev, 'message', v_msg, 'scope', 'ROOM_GROUP', 'audience_count', v_aud_cnt, 'created_at', v_now)
        );
    END IF;

    INSERT INTO public.activity_logs (
        attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id, aktivitas, keterangan, actor_user_id
    )
    VALUES (
        p_target_attempt_id, v_sesi_id, v_ea.paket_id, COALESCE(v_ea.id_siswa, '-'), '-', '-', v_ruang_id,
        CASE WHEN p_target_attempt_id IS NULL THEN 'GROUP_WARNING_SENT' ELSE 'DIRECTED_WARNING_SENT' END,
        v_sev || ': ' || left(v_msg, 120), v_uid
    );

    RETURN jsonb_build_object(
        'sent', TRUE,
        'warning_id', v_row.id,
        'scope', CASE WHEN p_target_attempt_id IS NULL THEN 'ROOM_GROUP' ELSE 'INDIVIDUAL' END,
        'audience_snapshot_count', v_aud_cnt,
        'created_at', v_row.created_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_send_directed_warning(TEXT, TEXT, TEXT, TEXT, UUID)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_send_directed_warning(TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_student_request_help(
    p_attempt_id UUID,
    p_category TEXT DEFAULT 'TEKNIS',
    p_message_text TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa TEXT := public.current_student_id();
    v_cat      TEXT := upper(btrim(COALESCE(p_category, 'TEKNIS')));
    v_msg      TEXT := left(btrim(COALESCE(p_message_text, '')), 500);
    v_ea       public.exam_attempts%ROWTYPE;
    v_recent   public.exam_help_requests%ROWTYPE;
    v_row      public.exam_help_requests%ROWTYPE;
    v_now      TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_id_siswa IS NULL OR public.current_app_role() <> 'SISWA' THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_cat NOT IN ('TEKNIS', 'KONEKSI', 'SOAL_TAMPILAN', 'AKSESIBILITAS', 'LAINNYA') THEN
        v_cat := 'LAINNYA';
    END IF;
    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();
    IF NOT FOUND OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak: percobaan bukan milik akun Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_ea.mode <> 'OFFICIAL' OR v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') THEN
        RAISE EXCEPTION 'Permintaan bantuan hanya aktif selama ujian resmi berlangsung.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_recent
    FROM public.exam_help_requests h
    WHERE h.attempt_id = p_attempt_id
      AND h.created_at > v_now - interval '60 seconds'
    ORDER BY h.created_at DESC
    LIMIT 1;
    IF FOUND THEN
        RETURN jsonb_build_object(
            'requested', FALSE,
            'coalesced', TRUE,
            'help_id', v_recent.id,
            'status', v_recent.status,
            'cooldown_seconds', GREATEST(1, ceil(extract(epoch FROM (v_recent.created_at + interval '60 seconds' - v_now)))::int),
            'server_now', v_now
        );
    END IF;

    INSERT INTO public.exam_help_requests (
        attempt_id, sesi_id, ruang_id, id_siswa, category, message_text, status
    )
    VALUES (
        p_attempt_id, COALESCE(v_ea.sesi_id, ''), COALESCE(v_ea.ruang_id, ''), v_id_siswa, v_cat, v_msg, 'OPEN'
    )
    RETURNING * INTO v_row;

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'STUDENT_HELP_REQUEST',
            v_ea.sesi_id,
            v_ea.ruang_id,
            p_attempt_id,
            jsonb_build_object('help_id', v_row.id, 'id_siswa', v_id_siswa, 'category', v_cat, 'message', v_msg, 'created_at', v_now)
        );
    END IF;

    RETURN jsonb_build_object(
        'requested', TRUE,
        'coalesced', FALSE,
        'help_id', v_row.id,
        'status', v_row.status,
        'created_at', v_row.created_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_student_request_help(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_student_request_help(UUID, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_acknowledge_help_request(
    p_help_id UUID,
    p_status TEXT DEFAULT 'ACKNOWLEDGED',
    p_resolution_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_st     TEXT := upper(btrim(COALESCE(p_status, 'ACKNOWLEDGED')));
    v_note   TEXT := left(btrim(COALESCE(p_resolution_note, '')), 500);
    v_row    public.exam_help_requests%ROWTYPE;
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_st NOT IN ('ACKNOWLEDGED', 'RESOLVED') THEN
        RAISE EXCEPTION 'Status penanganan bantuan tidak valid.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_row FROM public.exam_help_requests WHERE id = p_help_id FOR UPDATE;
    v_now := clock_timestamp();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Permintaan bantuan tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(v_row.attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: peserta berada di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;

    UPDATE public.exam_help_requests
    SET status                  = v_st,
        acknowledged_by_user_id = COALESCE(acknowledged_by_user_id, v_uid),
        acknowledged_at         = COALESCE(acknowledged_at, v_now),
        resolved_at             = CASE WHEN v_st = 'RESOLVED' THEN v_now ELSE resolved_at END,
        resolution_note         = CASE WHEN v_note <> '' THEN v_note ELSE resolution_note END
    WHERE id = p_help_id
    RETURNING * INTO v_row;

    PERFORM public._sl10_emit_realtime_delta(
        'attempt_control:' || v_row.attempt_id::text,
        'HELP_REQUEST_UPDATED',
        v_row.sesi_id,
        v_row.ruang_id,
        v_row.attempt_id,
        jsonb_build_object('help_id', v_row.id, 'status', v_row.status, 'note', v_row.resolution_note, 'updated_at', v_now)
    );

    RETURN jsonb_build_object(
        'ok', TRUE,
        'help_id', v_row.id,
        'status', v_row.status,
        'acknowledged_at', v_row.acknowledged_at,
        'resolved_at', v_row.resolved_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_acknowledge_help_request(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_acknowledge_help_request(UUID, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_set_inspection_hold(
    p_attempt_id UUID,
    p_hold_active BOOLEAN,
    p_reason TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_reason TEXT := left(btrim(COALESCE(p_reason, '')), 500);
    v_ea     public.exam_attempts%ROWTYPE;
    v_vs     public.violation_states%ROWTYPE;
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF COALESCE(p_hold_active, FALSE) AND length(v_reason) < 3 THEN
        RAISE EXCEPTION 'Alasan penahanan pemeriksaan sementara wajib diisi (minimal 3 karakter).' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();
    IF NOT FOUND OR v_ea.mode <> 'OFFICIAL' THEN
        RAISE EXCEPTION 'Attempt ujian resmi tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') THEN
        RAISE EXCEPTION 'Sesi peserta sudah berakhir.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;

    -- #077: Inspection hold NEVER modifies violation_count, violation_tokens_used, or pre-existing violation hold
    UPDATE public.exam_attempts
    SET inspection_hold_active     = COALESCE(p_hold_active, FALSE),
        inspection_hold_reason     = CASE WHEN COALESCE(p_hold_active, FALSE) THEN v_reason ELSE NULL END,
        inspection_hold_by_user_id = CASE WHEN COALESCE(p_hold_active, FALSE) THEN v_uid ELSE NULL END,
        inspection_hold_at         = CASE WHEN COALESCE(p_hold_active, FALSE) THEN v_now ELSE NULL END
    WHERE id = p_attempt_id
    RETURNING * INTO v_ea;

    INSERT INTO public.exam_flag_reviews (
        attempt_id, sesi_id, ruang_id, id_siswa, decision_type, reason_code, reason_note, actor_user_id, actor_role
    )
    VALUES (
        p_attempt_id, v_ea.sesi_id, v_ea.ruang_id, v_ea.id_siswa,
        'INSPECTION_NOTE',
        CASE WHEN v_ea.inspection_hold_active THEN 'INSPECTION_HOLD_ON' ELSE 'INSPECTION_HOLD_OFF' END,
        CASE WHEN v_reason <> '' THEN v_reason ELSE 'Pemeriksaan selesai dilepas' END,
        v_uid, v_role
    );

    PERFORM public._sl10_emit_realtime_delta(
        'attempt_control:' || p_attempt_id::text,
        CASE WHEN v_ea.inspection_hold_active THEN 'INSPECTION_HOLD_APPLIED' ELSE 'INSPECTION_HOLD_RELEASED' END,
        v_ea.sesi_id,
        v_ea.ruang_id,
        p_attempt_id,
        jsonb_build_object('inspection_hold_active', v_ea.inspection_hold_active, 'reason', v_ea.inspection_hold_reason, 'server_now', v_now)
    );

    RETURN jsonb_build_object(
        'ok', TRUE,
        'attempt_id', p_attempt_id,
        'inspection_hold_active', v_ea.inspection_hold_active,
        'inspection_hold_reason', v_ea.inspection_hold_reason,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'violation_blocked', COALESCE(v_vs.is_blocked, FALSE),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_set_inspection_hold(UUID, BOOLEAN, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_set_inspection_hold(UUID, BOOLEAN, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_record_flag_review(
    p_attempt_id UUID,
    p_decision_type TEXT,
    p_reason_code TEXT,
    p_reason_note TEXT,
    p_violation_log_id UUID DEFAULT NULL,
    p_incident_id UUID DEFAULT NULL,
    p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid  UUID := (SELECT auth.uid());
    v_role TEXT := public.current_app_role();
    v_sid_raw TEXT := NULLIF(btrim(COALESCE(auth.jwt() ->> 'sid', '')), '');
    v_sid  UUID := CASE WHEN v_sid_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_sid_raw::uuid ELSE NULL END;
    v_dec  TEXT := upper(btrim(COALESCE(p_decision_type, '')));
    v_code TEXT := upper(btrim(COALESCE(p_reason_code, '')));
    v_note TEXT := left(btrim(COALESCE(p_reason_note, '')), 1000);
    v_ea   public.exam_attempts%ROWTYPE;
    v_rev  public.exam_flag_reviews%ROWTYPE;
    v_now  TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_dec NOT IN (
        'INSPECTION_NOTE', 'ESCALATED_TO_ADMIN', 'FLAG_CONFIRMED',
        'FLAG_REVERSED_FALSE_POSITIVE', 'EMERGENCY_EXCEPTION',
        'ACADEMIC_REVIEW_CLEARED', 'ACADEMIC_REVIEW_RETAINED'
    ) THEN
        RAISE EXCEPTION 'Jenis keputusan tinjauan tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF length(v_code) < 2 OR length(v_note) < 3 THEN
        RAISE EXCEPTION 'Kode alasan dan catatan tinjauan wajib diisi.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;

    -- Append-only review: NEVER deletes violation_logs, NEVER alters answers/results/grades
    INSERT INTO public.exam_flag_reviews (
        attempt_id, sesi_id, ruang_id, id_siswa, violation_log_id, incident_id,
        decision_type, reason_code, reason_note, expires_at, actor_user_id, actor_role, actor_session_id
    )
    VALUES (
        p_attempt_id, v_ea.sesi_id, v_ea.ruang_id, v_ea.id_siswa, p_violation_log_id, p_incident_id,
        v_dec, v_code, v_note, p_expires_at, v_uid, v_role, v_sid
    )
    RETURNING * INTO v_rev;

    IF v_dec = 'ESCALATED_TO_ADMIN' AND v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'PROCTOR_ESCALATION',
            v_ea.sesi_id,
            v_ea.ruang_id,
            p_attempt_id,
            jsonb_build_object('review_id', v_rev.id, 'id_siswa', v_ea.id_siswa, 'reason_code', v_code, 'created_at', v_now)
        );
    END IF;

    RETURN jsonb_build_object(
        'recorded', TRUE,
        'review_id', v_rev.id,
        'attempt_id', p_attempt_id,
        'decision_type', v_rev.decision_type,
        'reason_code', v_rev.reason_code,
        'created_at', v_rev.created_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_record_flag_review(UUID, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_record_flag_review(UUID, TEXT, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_manage_accommodation(
    p_id_siswa TEXT,
    p_attempt_id UUID DEFAULT NULL,
    p_extra_grace_seconds INT DEFAULT 0,
    p_fullscreen_exempt BOOLEAN DEFAULT FALSE,
    p_reason TEXT DEFAULT '',
    p_active BOOLEAN DEFAULT TRUE,
    p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_sis    TEXT := btrim(COALESCE(p_id_siswa, ''));
    v_extra  INT := GREATEST(0, LEAST(95, COALESCE(p_extra_grace_seconds, 0)));
    v_reason TEXT := left(btrim(COALESCE(p_reason, '')), 500);
    v_row    public.student_exam_accommodations%ROWTYPE;
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF p_attempt_id IS NOT NULL AND v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'PENGAWAS' AND p_attempt_id IS NULL THEN
        RAISE EXCEPTION 'Pengawas wajib menautkan akomodasi ke attempt ruang tugasnya.' USING ERRCODE = '42501';
    END IF;
    IF length(v_reason) < 3 THEN
        RAISE EXCEPTION 'Alasan akomodasi aksesibilitas wajib diisi.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.student_exam_accommodations
    SET active = FALSE, updated_at = v_now
    WHERE id_siswa = v_sis
      AND COALESCE(attempt_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE(p_attempt_id, '00000000-0000-0000-0000-000000000000'::uuid)
      AND active = TRUE;

    INSERT INTO public.student_exam_accommodations (
        id_siswa, attempt_id, extra_grace_seconds, allow_screen_reader, fullscreen_exempt, reason, approved_by, approved_role, active, expires_at
    )
    VALUES (
        v_sis, p_attempt_id, v_extra, TRUE, COALESCE(p_fullscreen_exempt, FALSE), v_reason, v_uid, v_role, COALESCE(p_active, TRUE), p_expires_at
    )
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'accommodation_id', v_row.id,
        'id_siswa', v_row.id_siswa,
        'extra_grace_seconds', v_row.extra_grace_seconds,
        'fullscreen_exempt', v_row.fullscreen_exempt,
        'active', v_row.active
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_manage_accommodation(TEXT, UUID, INT, BOOLEAN, TEXT, BOOLEAN, TIMESTAMPTZ)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_manage_accommodation(TEXT, UUID, INT, BOOLEAN, TEXT, BOOLEAN, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_verify_submission_receipt(p_verification_code TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid   UUID := (SELECT auth.uid());
    v_role  TEXT := public.current_app_role();
    v_code  TEXT := upper(btrim(COALESCE(p_verification_code, '')));
    v_res   public.exam_results%ROWTYPE;
    v_scope RECORD;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS', 'GURU') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya staf berwenang yang dapat memverifikasi kode tanda terima.' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_res
    FROM public.exam_results er
    WHERE er.receipt_verification_code = v_code
      AND er.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('valid', FALSE, 'code', 'RECEIPT_NOT_FOUND');
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public._l41_is_proctor_assigned_room_session(COALESCE(v_res.sesi_id, ''), COALESCE(v_res.ruang_id, '')) THEN
        RAISE EXCEPTION 'Akses ditolak: tanda terima berada di luar ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'GURU' THEN
        SELECT * INTO v_scope FROM public._l41_can_view_subject_analytics(v_res.paket_id, v_res.mapel);
        IF NOT COALESCE(v_scope.allowed, FALSE) THEN
            RAISE EXCEPTION 'Akses ditolak: mapel di luar cakupan pengajaran Anda.' USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'valid', TRUE,
        'receipt_verification_code', v_res.receipt_verification_code,
        'id_hasil', v_res.id_hasil,
        'attempt_id', v_res.attempt_id,
        'id_siswa', v_res.id_siswa,
        'nama', v_res.nama,
        'kelas', v_res.kelas,
        'mapel', v_res.mapel,
        'sesi_id', v_res.sesi_id,
        'ruang_id', v_res.ruang_id,
        'status', v_res.status,
        'waktu_selesai', v_res.waktu_selesai
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_verify_submission_receipt(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_verify_submission_receipt(TEXT) TO authenticated;

-- #058: Audit checkpoint hash chain creation and verification
CREATE OR REPLACE FUNCTION public.rpc_admin_create_audit_checkpoint(
    p_stream_name TEXT,
    p_window_from TIMESTAMPTZ DEFAULT NULL,
    p_window_to TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_uid         UUID := (SELECT auth.uid());
    v_stream      TEXT := lower(btrim(COALESCE(p_stream_name, '')));
    v_prev        public.audit_hash_checkpoints%ROWTYPE;
    v_from        TIMESTAMPTZ;
    v_to          TIMESTAMPTZ;
    v_cnt         INT := 0;
    v_first_id    UUID;
    v_last_id     UUID;
    v_batch_sha   TEXT;
    v_prev_sha    TEXT := repeat('0', 64);
    v_chain_sha   TEXT;
    v_seq         BIGINT := 1;
    v_saved       public.audit_hash_checkpoints%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin.' USING ERRCODE = '42501';
    END IF;
    IF v_stream NOT IN ('activity', 'violation', 'session', 'operational') THEN
        RAISE EXCEPTION 'Stream audit tidak valid.' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('mas_audit_ckpt:' || v_stream));
    SELECT * INTO v_prev
    FROM public.audit_hash_checkpoints
    WHERE stream_name = v_stream
    ORDER BY seq_no DESC
    LIMIT 1;
    IF FOUND THEN
        v_seq := v_prev.seq_no + 1;
        v_prev_sha := v_prev.chain_sha256;
        v_from := COALESCE(p_window_from, v_prev.window_to);
    ELSE
        v_from := COALESCE(p_window_from, '1970-01-01T00:00:00Z'::timestamptz);
    END IF;
    v_to := COALESCE(p_window_to, clock_timestamp());

    IF v_stream = 'activity' THEN
        WITH rows_w AS (
            SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || aktivitas || ':' || COALESCE(id_siswa, ''), 'UTF8')), 'hex') AS d
            FROM public.activity_logs
            WHERE created_at >= v_from AND created_at < v_to
            ORDER BY created_at ASC, id ASC
            LIMIT 50000
        )
        SELECT count(*)::int, (array_agg(id ORDER BY created_at ASC, id ASC))[1], (array_agg(id ORDER BY created_at DESC, id DESC))[1],
               encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
        INTO v_cnt, v_first_id, v_last_id, v_batch_sha
        FROM rows_w;
    ELSIF v_stream = 'violation' THEN
        WITH rows_w AS (
            SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || jenis || ':' || COALESCE(id_siswa, ''), 'UTF8')), 'hex') AS d
            FROM public.violation_logs
            WHERE created_at >= v_from AND created_at < v_to
            ORDER BY created_at ASC, id ASC
            LIMIT 50000
        )
        SELECT count(*)::int, (array_agg(id ORDER BY created_at ASC, id ASC))[1], (array_agg(id ORDER BY created_at DESC, id DESC))[1],
               encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
        INTO v_cnt, v_first_id, v_last_id, v_batch_sha
        FROM rows_w;
    ELSIF v_stream = 'session' THEN
        WITH rows_w AS (
            SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || event_type || ':' || COALESCE(user_id::text, ''), 'UTF8')), 'hex') AS d
            FROM auth.session_audit_logs
            WHERE created_at >= v_from AND created_at < v_to
            ORDER BY created_at ASC, id ASC
            LIMIT 50000
        )
        SELECT count(*)::int, (array_agg(id ORDER BY created_at ASC, id ASC))[1], (array_agg(id ORDER BY created_at DESC, id DESC))[1],
               encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
        INTO v_cnt, v_first_id, v_last_id, v_batch_sha
        FROM rows_w;
    ELSE
        WITH rows_w AS (
            SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || action_name || ':' || COALESCE(target_id, ''), 'UTF8')), 'hex') AS d
            FROM public.operational_action_audit
            WHERE created_at >= v_from AND created_at < v_to
            ORDER BY created_at ASC, id ASC
            LIMIT 50000
        )
        SELECT count(*)::int, (array_agg(id ORDER BY created_at ASC, id ASC))[1], (array_agg(id ORDER BY created_at DESC, id DESC))[1],
               encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
        INTO v_cnt, v_first_id, v_last_id, v_batch_sha
        FROM rows_w;
    END IF;

    v_chain_sha := encode(pg_catalog.sha256(convert_to(v_prev_sha || ':' || v_cnt::text || ':' || v_batch_sha, 'UTF8')), 'hex');

    INSERT INTO public.audit_hash_checkpoints (
        stream_name, seq_no, window_from, window_to, row_count, first_row_id, last_row_id,
        prev_checkpoint_sha256, batch_sha256, chain_sha256, created_by_user_id
    )
    VALUES (
        v_stream, v_seq, v_from, v_to, v_cnt, v_first_id, v_last_id,
        v_prev_sha, v_batch_sha, v_chain_sha, v_uid
    )
    RETURNING * INTO v_saved;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'checkpoint_id', v_saved.id,
        'stream_name', v_saved.stream_name,
        'seq_no', v_saved.seq_no,
        'row_count', v_saved.row_count,
        'chain_sha256', v_saved.chain_sha256
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_create_audit_checkpoint(TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_create_audit_checkpoint(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_verify_audit_checkpoints(p_stream_name TEXT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_stream      TEXT := lower(btrim(COALESCE(p_stream_name, '')));
    v_ckpt        public.audit_hash_checkpoints%ROWTYPE;
    v_total       INT := 0;
    v_verified    INT := 0;
    v_expected_prev TEXT := repeat('0', 64);
    v_mismatches  JSONB := '[]'::jsonb;
    v_cnt         INT;
    v_batch_sha   TEXT;
    v_chain_sha   TEXT;
    v_last_to     TIMESTAMPTZ := NULL;
    v_uncovered   INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF v_stream NOT IN ('activity', 'violation', 'session', 'operational') THEN
        RAISE EXCEPTION 'Stream audit tidak valid.' USING ERRCODE = '22023';
    END IF;

    FOR v_ckpt IN
        SELECT * FROM public.audit_hash_checkpoints
        WHERE stream_name = v_stream
        ORDER BY seq_no ASC
    LOOP
        v_total := v_total + 1;
        v_last_to := v_ckpt.window_to;

        IF v_stream = 'activity' THEN
            WITH rows_w AS (
                SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || aktivitas || ':' || COALESCE(id_siswa, ''), 'UTF8')), 'hex') AS d
                FROM public.activity_logs
                WHERE created_at >= v_ckpt.window_from AND created_at < v_ckpt.window_to
                ORDER BY created_at ASC, id ASC LIMIT 50000
            )
            SELECT count(*)::int, encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
            INTO v_cnt, v_batch_sha FROM rows_w;
        ELSIF v_stream = 'violation' THEN
            WITH rows_w AS (
                SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || jenis || ':' || COALESCE(id_siswa, ''), 'UTF8')), 'hex') AS d
                FROM public.violation_logs
                WHERE created_at >= v_ckpt.window_from AND created_at < v_ckpt.window_to
                ORDER BY created_at ASC, id ASC LIMIT 50000
            )
            SELECT count(*)::int, encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
            INTO v_cnt, v_batch_sha FROM rows_w;
        ELSIF v_stream = 'session' THEN
            WITH rows_w AS (
                SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || event_type || ':' || COALESCE(user_id::text, ''), 'UTF8')), 'hex') AS d
                FROM auth.session_audit_logs
                WHERE created_at >= v_ckpt.window_from AND created_at < v_ckpt.window_to
                ORDER BY created_at ASC, id ASC LIMIT 50000
            )
            SELECT count(*)::int, encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
            INTO v_cnt, v_batch_sha FROM rows_w;
        ELSE
            WITH rows_w AS (
                SELECT id, created_at, encode(pg_catalog.sha256(convert_to(id::text || ':' || created_at::text || ':' || action_name || ':' || COALESCE(target_id, ''), 'UTF8')), 'hex') AS d
                FROM public.operational_action_audit
                WHERE created_at >= v_ckpt.window_from AND created_at < v_ckpt.window_to
                ORDER BY created_at ASC, id ASC LIMIT 50000
            )
            SELECT count(*)::int, encode(pg_catalog.sha256(convert_to(COALESCE(string_agg(d, '|' ORDER BY created_at ASC, id ASC), 'EMPTY'), 'UTF8')), 'hex')
            INTO v_cnt, v_batch_sha FROM rows_w;
        END IF;

        v_chain_sha := encode(pg_catalog.sha256(convert_to(v_expected_prev || ':' || v_cnt::text || ':' || v_batch_sha, 'UTF8')), 'hex');

        IF v_ckpt.prev_checkpoint_sha256 <> v_expected_prev
           OR v_cnt <> v_ckpt.row_count
           OR v_batch_sha <> v_ckpt.batch_sha256
           OR v_chain_sha <> v_ckpt.chain_sha256 THEN
            v_mismatches := v_mismatches || jsonb_build_array(jsonb_build_object(
                'seq_no', v_ckpt.seq_no,
                'expected_count', v_ckpt.row_count,
                'actual_count', v_cnt,
                'chain_match', (v_chain_sha = v_ckpt.chain_sha256)
            ));
        ELSE
            v_verified := v_verified + 1;
        END IF;
        v_expected_prev := v_ckpt.chain_sha256;
    END LOOP;

    IF v_stream = 'activity' THEN
        SELECT count(*)::int INTO v_uncovered FROM public.activity_logs WHERE v_last_to IS NULL OR created_at >= v_last_to;
    ELSIF v_stream = 'violation' THEN
        SELECT count(*)::int INTO v_uncovered FROM public.violation_logs WHERE v_last_to IS NULL OR created_at >= v_last_to;
    ELSIF v_stream = 'session' THEN
        SELECT count(*)::int INTO v_uncovered FROM auth.session_audit_logs WHERE v_last_to IS NULL OR created_at >= v_last_to;
    ELSE
        SELECT count(*)::int INTO v_uncovered FROM public.operational_action_audit WHERE v_last_to IS NULL OR created_at >= v_last_to;
    END IF;

    RETURN jsonb_build_object(
        'ok', (jsonb_array_length(v_mismatches) = 0),
        'stream_name', v_stream,
        'total_checkpoints', v_total,
        'verified_checkpoints', v_verified,
        'mismatch_count', jsonb_array_length(v_mismatches),
        'mismatches', v_mismatches,
        'uncheckpointed_rows_after_last', v_uncovered,
        'coverage_complete', (v_total > 0 AND jsonb_array_length(v_mismatches) = 0 AND v_uncovered = 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_verify_audit_checkpoints(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_verify_audit_checkpoints(TEXT) TO authenticated;

-- #018: Participant Attendance QR issuance & verification + #013 token TTL rotation v2
CREATE OR REPLACE FUNCTION public.rpc_staff_issue_attendance_qr(
    p_sesi_id TEXT,
    p_peserta_id TEXT,
    p_ttl_minutes INT DEFAULT 120
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_role      TEXT := public.current_app_role();
    v_sesi_id   TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_peserta   TEXT := btrim(COALESCE(p_peserta_id, ''));
    v_ttl_min   INT := GREATEST(10, LEAST(720, COALESCE(p_ttl_minutes, 120)));
    v_ep        public.exam_participants%ROWTYPE;
    v_secret    TEXT;
    v_exp       TIMESTAMPTZ := clock_timestamp() + make_interval(mins => v_ttl_min);
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_ep
    FROM public.exam_participants ep
    WHERE ep.sesi_id = v_sesi_id
      AND ep.peserta_id = v_peserta
      AND ep.status = 'AKTIF'
      AND ep.archived_at IS NULL
    LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta sesi tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ep.ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;

    v_secret := upper(replace(gen_random_uuid()::text, '-', ''));
    INSERT INTO public.participant_attendance_qr_tokens (
        sesi_id, peserta_id, ruang_id, id_siswa, qr_secret_hash, issued_by_user_id, expires_at
    )
    VALUES (
        v_sesi_id, v_peserta, v_ep.ruang_id, v_ep.id_siswa,
        encode(pg_catalog.sha256(convert_to(v_secret, 'UTF8')), 'hex'),
        v_uid, v_exp
    )
    ON CONFLICT (sesi_id, peserta_id) DO UPDATE
    SET qr_secret_hash    = EXCLUDED.qr_secret_hash,
        issued_by_user_id = EXCLUDED.issued_by_user_id,
        expires_at        = EXCLUDED.expires_at,
        verified_at       = NULL,
        verified_by_user_id = NULL;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'peserta_id', v_peserta,
        'qr_payload', 'MGATT1.' || v_peserta || '.' || v_secret,
        'expires_at', v_exp
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_issue_attendance_qr(TEXT, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_issue_attendance_qr(TEXT, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_verify_attendance_qr(
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_qr_payload TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT := public.current_app_role();
    v_sesi_id  TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_raw      TEXT := btrim(COALESCE(p_qr_payload, ''));
    v_parts    TEXT[];
    v_peserta  TEXT;
    v_secret   TEXT;
    v_tok      public.participant_attendance_qr_tokens%ROWTYPE;
    v_now      TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    IF v_raw !~ '^MGATT1\.[^.]{1,128}\.[0-9A-F]{32}$' THEN
        RAISE EXCEPTION 'Format QR kehadiran peserta tidak valid.' USING ERRCODE = '22023';
    END IF;
    v_parts := string_to_array(v_raw, '.');
    v_peserta := v_parts[2];
    v_secret := v_parts[3];

    SELECT * INTO v_tok
    FROM public.participant_attendance_qr_tokens t
    WHERE t.sesi_id = v_sesi_id
      AND t.peserta_id = v_peserta
    FOR UPDATE;
    v_now := clock_timestamp();

    IF NOT FOUND OR NOT public.are_rooms_in_same_physical_room(v_tok.ruang_id, v_ruang_id) THEN
        RAISE EXCEPTION 'QR peserta bukan untuk sesi atau ruang pengawasan ini.' USING ERRCODE = '42501';
    END IF;
    IF v_tok.expires_at <= v_now THEN
        RAISE EXCEPTION 'QR kehadiran peserta sudah kedaluwarsa.' USING ERRCODE = '42501';
    END IF;
    IF v_tok.qr_secret_hash <> encode(pg_catalog.sha256(convert_to(v_secret, 'UTF8')), 'hex') THEN
        RAISE EXCEPTION 'Kode rahasia QR kehadiran tidak cocok.' USING ERRCODE = '42501';
    END IF;

    UPDATE public.participant_attendance_qr_tokens
    SET verified_at = v_now,
        verified_by_user_id = v_uid
    WHERE id = v_tok.id;

    RETURN public.rpc_upsert_room_attendance(v_sesi_id, v_peserta, 'HADIR', 'Verifikasi QR Kartu Peserta')
        || jsonb_build_object('verified_via_qr', TRUE, 'id_siswa', v_tok.id_siswa);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_verify_attendance_qr(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_verify_attendance_qr(TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_rotate_session_token_v2(
    p_sesi_id TEXT,
    p_new_token TEXT,
    p_ttl_seconds INT DEFAULT NULL,
    p_overlap_seconds INT DEFAULT 120,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_sesi   public.exam_sessions%ROWTYPE;
    v_tok    TEXT := upper(btrim(COALESCE(p_new_token, '')));
    v_ttl    INT := CASE WHEN p_ttl_seconds IS NULL THEN NULL ELSE LEAST(86400, GREATEST(60, p_ttl_seconds)) END;
    v_ovl    INT := LEAST(1800, GREATEST(0, COALESCE(p_overlap_seconds, 120)));
    v_now    TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin.' USING ERRCODE = '42501';
    END IF;
    IF v_tok !~ '^[A-Z0-9_-]{4,32}$' THEN
        RAISE EXCEPTION 'Format Kode Masuk Ujian baru tidak valid (4-32 karakter).' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND archived_at IS NULL
    FOR UPDATE;
    v_now := clock_timestamp();
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_updated_at IS NOT NULL AND v_sesi.updated_at <> p_expected_updated_at THEN
        RAISE EXCEPTION 'CONCURRENT_MODIFICATION: Sesi baru saja diubah oleh administrator lain.' USING ERRCODE = '40001';
    END IF;

    UPDATE public.exam_sessions
    SET previous_token             = CASE WHEN v_ovl > 0 AND token <> v_tok THEN token ELSE NULL END,
        previous_token_valid_until = CASE WHEN v_ovl > 0 AND token <> v_tok THEN v_now + make_interval(secs => v_ovl) ELSE NULL END,
        token                      = v_tok,
        token_ttl_seconds          = v_ttl,
        token_rotated_at           = v_now,
        updated_at                 = v_now
    WHERE id = v_sesi.id
    RETURNING * INTO v_sesi;

    INSERT INTO public.activity_logs (
        sesi_id, id_siswa, nama, kelas, aktivitas, keterangan, actor_user_id
    )
    VALUES (
        v_sesi.sesi_id, '-', '-', '-', 'ADMIN_ROTATE_SESSION_TOKEN_V2',
        'Rotasi Kode Masuk Ujian (ttl=' || COALESCE(v_ttl::text, 'OFF') || ', overlap=' || v_ovl || 's)',
        v_uid
    );

    RETURN jsonb_build_object(
        'ok', TRUE,
        'sesi_id', v_sesi.sesi_id,
        'token_ttl_seconds', v_sesi.token_ttl_seconds,
        'previous_token_valid_until', v_sesi.previous_token_valid_until,
        'updated_at', v_sesi.updated_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_rotate_session_token_v2(TEXT, TEXT, INT, INT, TIMESTAMPTZ)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_rotate_session_token_v2(TEXT, TEXT, INT, INT, TIMESTAMPTZ) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_staff_list_attempt_timeline(
    p_attempt_id UUID,
    p_cursor_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_limit INT DEFAULT 50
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
    v_limit INT := GREATEST(1, LEAST(100, COALESCE(p_limit, 50)));
    v_ea    public.exam_attempts%ROWTYPE;
    v_items JSONB := '[]'::jsonb;
    v_more  BOOLEAN := FALSE;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt tidak ditemukan.' USING ERRCODE = 'P0002';
    END IF;
    IF v_role = 'PENGAWAS' AND NOT public.is_proctor_for_attempt(p_attempt_id) THEN
        RAISE EXCEPTION 'Akses ditolak: attempt bukan di ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;

    WITH raw_ev AS (
        (
            SELECT
                al.id,
                'ACTIVITY'::text AS source_type,
                al.aktivitas AS event_code,
                al.keterangan AS summary,
                al.created_at
            FROM public.activity_logs al
            WHERE al.attempt_id = p_attempt_id
              AND (p_cursor_at IS NULL OR al.created_at < p_cursor_at OR (al.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND al.id < p_cursor_id))
            ORDER BY al.created_at DESC, al.id DESC
            LIMIT v_limit + 1
        )
        UNION ALL
        (
            SELECT
                vi.id,
                'INCIDENT'::text AS source_type,
                vi.reason || ' [' || vi.status || ']' AS event_code,
                'Sumber: ' || vi.source || COALESCE(', strike #' || vi.strike_number::text, ''),
                vi.opened_at AS created_at
            FROM public.exam_violation_incidents vi
            WHERE vi.attempt_id = p_attempt_id
              AND (p_cursor_at IS NULL OR vi.opened_at < p_cursor_at OR (vi.opened_at = p_cursor_at AND p_cursor_id IS NOT NULL AND vi.id < p_cursor_id))
            ORDER BY vi.opened_at DESC, vi.id DESC
            LIMIT v_limit + 1
        )
        UNION ALL
        (
            SELECT
                fr.id,
                'REVIEW'::text AS source_type,
                fr.decision_type || ' (' || fr.reason_code || ')' AS event_code,
                fr.reason_note AS summary,
                fr.created_at
            FROM public.exam_flag_reviews fr
            WHERE fr.attempt_id = p_attempt_id
              AND (p_cursor_at IS NULL OR fr.created_at < p_cursor_at OR (fr.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND fr.id < p_cursor_id))
            ORDER BY fr.created_at DESC, fr.id DESC
            LIMIT v_limit + 1
        )
    ),
    probe AS (
        SELECT * FROM raw_ev ORDER BY created_at DESC, id DESC LIMIT v_limit + 1
    ),
    paged AS (
        SELECT * FROM probe ORDER BY created_at DESC, id DESC LIMIT v_limit
    )
    SELECT
        ((SELECT count(*) FROM probe) > v_limit),
        COALESCE(jsonb_agg(jsonb_build_object(
            'id', p.id,
            'source_type', p.source_type,
            'event_code', p.event_code,
            'summary', p.summary,
            'created_at', p.created_at
        ) ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb)
    INTO v_more, v_items
    FROM paged p;

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'id_siswa', v_ea.id_siswa,
        'sesi_id', v_ea.sesi_id,
        'ruang_id', v_ea.ruang_id,
        'items', v_items,
        'has_more', COALESCE(v_more, FALSE),
        'next_cursor_at', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'created_at') ELSE NULL END,
        'next_cursor_id', CASE WHEN COALESCE(v_more, FALSE) AND jsonb_array_length(v_items) > 0 THEN (v_items -> (jsonb_array_length(v_items) - 1) ->> 'id') ELSE NULL END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_staff_list_attempt_timeline(UUID, TIMESTAMPTZ, UUID, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_staff_list_attempt_timeline(UUID, TIMESTAMPTZ, UUID, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_room_bap_draft(
    p_sesi_id TEXT,
    p_ruang_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid       UUID := (SELECT auth.uid());
    v_role      TEXT := public.current_app_role();
    v_sesi_id   TEXT := btrim(COALESCE(p_sesi_id, ''));
    v_ruang_id  TEXT := btrim(COALESCE(p_ruang_id, ''));
    v_scope_key TEXT;
    v_min       public.exam_room_minutes%ROWTYPE;
    v_addenda   JSONB := '[]'::jsonb;
    v_reviews   JSONB := '[]'::jsonb;
    v_violations JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak.' USING ERRCODE = '42501';
    END IF;
    IF NOT public._l41_is_proctor_assigned_room_session(v_sesi_id, v_ruang_id) THEN
        RAISE EXCEPTION 'Akses ditolak: bukan ruang pengawasan Anda.' USING ERRCODE = '42501';
    END IF;
    v_scope_key := public.resolve_room_scope_key(v_ruang_id);

    SELECT * INTO v_min FROM public.exam_room_minutes WHERE sesi_id = v_sesi_id AND room_scope_key = v_scope_key LIMIT 1;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', a.id, 'note', a.addendum_note, 'actor_role', a.actor_role, 'actor_name', a.actor_name, 'created_at', a.created_at
    ) ORDER BY a.created_at ASC), '[]'::jsonb)
    INTO v_addenda
    FROM public.exam_room_minutes_addenda a
    WHERE a.sesi_id = v_sesi_id AND a.room_scope_key = v_scope_key;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', fr.id, 'id_siswa', fr.id_siswa, 'decision_type', fr.decision_type, 'reason_code', fr.reason_code,
        'reason_note', fr.reason_note, 'actor_role', fr.actor_role, 'created_at', fr.created_at
    ) ORDER BY fr.created_at ASC), '[]'::jsonb)
    INTO v_reviews
    FROM public.exam_flag_reviews fr
    WHERE fr.sesi_id = v_sesi_id
      AND public.are_rooms_in_same_physical_room(fr.ruang_id, v_ruang_id);

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', vl.id, 'id_siswa', vl.id_siswa, 'nama', vl.nama, 'jenis', vl.jenis, 'tingkat', vl.tingkat,
        'tindakan', vl.tindakan, 'created_at', vl.created_at
    ) ORDER BY vl.created_at ASC), '[]'::jsonb)
    INTO v_violations
    FROM public.violation_logs vl
    WHERE vl.sesi_id = v_sesi_id
      AND public.are_rooms_in_same_physical_room(vl.ruang_id, v_ruang_id);

    RETURN jsonb_build_object(
        'sesi_id', v_sesi_id,
        'room_scope_key', v_scope_key,
        'draft_status', CASE WHEN v_min.finalized_at IS NOT NULL THEN 'FINALIZED_LOCKED' ELSE 'DRAFT_REVIEW_REQUIRED' END,
        'minutes', CASE WHEN v_min.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', v_min.id, 'room_condition', v_min.room_condition, 'general_notes', v_min.general_notes,
            'finalized_at', v_min.finalized_at, 'version', v_min.version
        ) END,
        'addenda', v_addenda,
        'committed_reviews', v_reviews,
        'recorded_violations', v_violations,
        'server_now', clock_timestamp()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_room_bap_draft(TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_room_bap_draft(TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_get_flagged_escalations(
    p_sesi_id TEXT DEFAULT NULL,
    p_limit INT DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_lim INT := GREATEST(1, LEAST(100, COALESCE(p_limit, 50)));
    v_items JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin.' USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'review_id', fr.id,
        'attempt_id', fr.attempt_id,
        'sesi_id', fr.sesi_id,
        'ruang_id', fr.ruang_id,
        'id_siswa', fr.id_siswa,
        'nama', COALESCE(st.nama, fr.id_siswa),
        'kelas', COALESCE(st.kelas, '-'),
        'reason_code', fr.reason_code,
        'reason_note', fr.reason_note,
        'created_at', fr.created_at
    ) ORDER BY fr.created_at DESC), '[]'::jsonb)
    INTO v_items
    FROM (
        SELECT *
        FROM public.exam_flag_reviews fr0
        WHERE fr0.decision_type = 'ESCALATED_TO_ADMIN'
          AND (p_sesi_id IS NULL OR btrim(p_sesi_id) = '' OR fr0.sesi_id = btrim(p_sesi_id))
        ORDER BY fr0.created_at DESC
        LIMIT v_lim
    ) fr
    LEFT JOIN public.students st ON st.id_siswa = fr.id_siswa;

    RETURN jsonb_build_object('items', v_items, 'server_now', clock_timestamp());
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_get_flagged_escalations(TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_get_flagged_escalations(TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public._sl10_record_qbank_access_audit(
    p_paket_id TEXT,
    p_mapel TEXT DEFAULT NULL,
    p_action_type TEXT DEFAULT 'SENSITIVE_READ',
    p_item_count INT DEFAULT 0,
    p_summary TEXT DEFAULT ''
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid    UUID := (SELECT auth.uid());
    v_role   TEXT := public.current_app_role();
    v_paket  TEXT := btrim(COALESCE(p_paket_id, ''));
    v_act    TEXT := upper(btrim(COALESCE(p_action_type, 'SENSITIVE_READ')));
    v_mapel  TEXT;
    v_now    TIMESTAMPTZ := clock_timestamp();
    v_bucket TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_uid IS NULL OR v_role NOT IN ('ADMIN', 'GURU') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Guru yang dapat mencatat akses bank soal.' USING ERRCODE = '42501';
    END IF;
    IF v_paket = '' OR v_act NOT IN ('SENSITIVE_READ', 'BULK_EXPORT') THEN
        RAISE EXCEPTION 'Parameter audit akses bank soal tidak valid.' USING ERRCODE = '22023';
    END IF;

    SELECT qp.mapel INTO v_mapel
    FROM public.question_packages qp
    WHERE qp.paket_id = v_paket
    LIMIT 1;
    v_mapel := COALESCE(NULLIF(btrim(COALESCE(v_mapel, '')), ''), NULLIF(btrim(COALESCE(p_mapel, '')), ''));

    IF v_role = 'GURU' THEN
        IF v_mapel IS NULL OR NOT public.sl5_is_assigned_teacher_subject(v_mapel) THEN
            RAISE EXCEPTION 'Akses ditolak: mapel di luar cakupan penugasan Anda.' USING ERRCODE = '42501';
        END IF;
    END IF;

    v_bucket := CASE
        WHEN v_act = 'SENSITIVE_READ' THEN floor(extract(epoch FROM v_now) / 300)::bigint::text
        ELSE ''
    END;

    INSERT INTO public.question_bank_access_audit (
        actor_user_id, actor_role, paket_id, mapel, action_type,
        item_count, dedup_bucket, summary, created_at
    )
    VALUES (
        v_uid,
        v_role,
        v_paket,
        v_mapel,
        v_act,
        GREATEST(0, COALESCE(p_item_count, 0)),
        v_bucket,
        left(btrim(COALESCE(p_summary, '')), 500),
        v_now
    )
    ON CONFLICT (actor_user_id, paket_id, action_type, dedup_bucket)
        WHERE action_type = 'SENSITIVE_READ'
    DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_record_qbank_access_audit(TEXT, TEXT, TEXT, INT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public._sl10_record_qbank_access_audit(TEXT, TEXT, TEXT, INT, TEXT) TO authenticated;
