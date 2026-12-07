-- SL10-RC8 Migration (Step 45, forward-only append-only)
-- WP-01 & Critical WP-03 Foundation + F01-F05/F09/F10/F22/034/047/048/052/064/089/100/126/134/137/162
-- Strict ASCII & LF-only transactional migration (no top-level BEGIN/COMMIT/ROLLBACK).
-- Preserves all 44 prior migration steps byte-for-byte. Executed as mas_migrator.

-- ============================================================================
-- 1. Schema Extensions: Writer Lease, Watermark Code, Incident Binding, Tables
-- ============================================================================
ALTER TABLE public.exam_attempts
    ADD COLUMN IF NOT EXISTS active_writer_lease_epoch BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS active_writer_session_id UUID,
    ADD COLUMN IF NOT EXISTS active_writer_tab_id TEXT,
    ADD COLUMN IF NOT EXISTS writer_lease_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS bound_device_id TEXT,
    ADD COLUMN IF NOT EXISTS participant_watermark_code TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.exam_attempts'::regclass
          AND conname = 'chk_exam_attempts_writer_lease_nonneg'
    ) THEN
        ALTER TABLE public.exam_attempts
            ADD CONSTRAINT chk_exam_attempts_writer_lease_nonneg
            CHECK (active_writer_lease_epoch >= 0);
    END IF;
END $$;

ALTER TABLE public.violation_states
    ADD COLUMN IF NOT EXISTS active_incident_id UUID,
    ADD COLUMN IF NOT EXISTS active_incident_reset_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS active_incident_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS active_incident_release_margin_until TIMESTAMPTZ;

REVOKE SELECT (active_token_hash, active_qr_hash) ON TABLE public.violation_states
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT (
    active_incident_id,
    active_incident_reset_count,
    active_incident_expires_at,
    active_incident_release_margin_until
) ON TABLE public.violation_states TO authenticated;

CREATE TABLE IF NOT EXISTS public.exam_answer_operations (
    attempt_id     UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    op_id          UUID NOT NULL,
    reset_count    INT NOT NULL,
    payload_sha256 TEXT NOT NULL CHECK (btrim(payload_sha256) <> ''),
    response_json  JSONB NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (attempt_id, op_id)
);

CREATE INDEX IF NOT EXISTS idx_sl10_exam_answer_operations_lookup
    ON public.exam_answer_operations (attempt_id, reset_count, created_at DESC);

ALTER TABLE public.exam_answer_operations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_answer_operations FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.exam_violation_incidents (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_id           UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    reset_count          INT NOT NULL,
    event_uuid           UUID,
    reason               TEXT NOT NULL CHECK (btrim(reason) <> ''),
    source               TEXT NOT NULL DEFAULT 'CLIENT_FOCUS',
    status               TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'RELEASED', 'FINALIZED_LOCKED', 'FINALIZED_STOPPED', 'CANCELLED_RESET', 'CANCELLED_TERMINAL')
    ),
    grace_seconds        INT NOT NULL CHECK (grace_seconds BETWEEN 5 AND 120),
    opened_at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    nominal_expires_at   TIMESTAMPTZ NOT NULL,
    release_margin_until TIMESTAMPTZ NOT NULL,
    resolved_at          TIMESTAMPTZ,
    strike_number        INT,
    metadata             JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_violation_incidents_one_pending
    ON public.exam_violation_incidents (attempt_id)
    WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_sl10_exam_violation_incidents_timeline
    ON public.exam_violation_incidents (attempt_id, opened_at DESC);

CREATE INDEX IF NOT EXISTS idx_sl10_exam_violation_incidents_event_uuid
    ON public.exam_violation_incidents (attempt_id, event_uuid)
    WHERE event_uuid IS NOT NULL;

ALTER TABLE public.exam_violation_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.exam_violation_incidents FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS public.student_exam_accommodations (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    id_siswa             TEXT NOT NULL REFERENCES public.students(id_siswa) ON UPDATE CASCADE ON DELETE CASCADE,
    attempt_id           UUID REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    extra_grace_seconds  INT NOT NULL DEFAULT 0 CHECK (extra_grace_seconds BETWEEN 0 AND 95),
    allow_screen_reader  BOOLEAN NOT NULL DEFAULT TRUE,
    fullscreen_exempt    BOOLEAN NOT NULL DEFAULT FALSE,
    reason               TEXT NOT NULL CHECK (btrim(reason) <> ''),
    approved_by          UUID NOT NULL,
    approved_role        TEXT NOT NULL CHECK (approved_role IN ('ADMIN', 'PENGAWAS')),
    active               BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at           TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_student_accommodations_active
    ON public.student_exam_accommodations (id_siswa, active)
    WHERE active = TRUE;

ALTER TABLE public.student_exam_accommodations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.student_exam_accommodations FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS auth.device_binding_keys (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    device_id          TEXT NOT NULL CHECK (btrim(device_id) <> '' AND length(device_id) <= 128),
    public_key_spki_b64 TEXT NOT NULL CHECK (btrim(public_key_spki_b64) <> '' AND length(public_key_spki_b64) <= 1024),
    key_fingerprint    TEXT NOT NULL CHECK (key_fingerprint ~ '^[0-9a-f]{64}$'),
    algorithm          TEXT NOT NULL DEFAULT 'ECDSA_P256_SHA256' CHECK (algorithm = 'ECDSA_P256_SHA256'),
    status             TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_verified_at   TIMESTAMPTZ,
    revoked_at         TIMESTAMPTZ,
    revoked_reason     TEXT,
    UNIQUE (user_id, device_id, key_fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_sl10_device_binding_keys_active
    ON auth.device_binding_keys (user_id, device_id)
    WHERE status = 'ACTIVE';

REVOKE ALL ON TABLE auth.device_binding_keys FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE TABLE IF NOT EXISTS auth.device_binding_challenges (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    session_id    UUID,
    device_id     TEXT NOT NULL CHECK (btrim(device_id) <> '' AND length(device_id) <= 128),
    purpose       TEXT NOT NULL CHECK (btrim(purpose) <> '' AND length(purpose) <= 64),
    challenge_b64 TEXT NOT NULL CHECK (btrim(challenge_b64) <> ''),
    expires_at    TIMESTAMPTZ NOT NULL,
    consumed_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sl10_device_binding_challenges_lookup
    ON auth.device_binding_challenges (user_id, device_id, expires_at DESC)
    WHERE consumed_at IS NULL;

REVOKE ALL ON TABLE auth.device_binding_challenges FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 2. Internal Validation, Grace, Outbox & Atomic Answer Merge Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION public._sl10_jsonb_contains_invasive_key(
    p_val JSONB,
    p_depth INT DEFAULT 0
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_rec     RECORD;
    v_elem    JSONB;
    v_norm    TEXT;
    v_nested  TEXT;
    v_keys    CONSTANT TEXT[] := ARRAY[
        'camera', 'camera_frame', 'camera_snapshot', 'camera_stream', 'webcam_stream', 'getusermedia_video',
        'microphone', 'microphone_audio', 'audio_stream', 'getusermedia_audio',
        'screenshot_data', 'screen_capture', 'screen_recording', 'continuous_screen_capture',
        'installed_apps_list', 'keystrokes_raw',
        'biometric', 'biometric_template', 'face_recognition', 'facial_embedding',
        'gps_coordinates', 'contacts_list', 'sms_messages', 'call_logs',
        'private_files', 'personal_files', 'file_scan', 'mdm_device_owner'
    ];
BEGIN
    IF p_val IS NULL OR p_depth > 6 THEN
        RETURN NULL;
    END IF;

    IF jsonb_typeof(p_val) = 'object' THEN
        FOR v_rec IN SELECT key, value FROM jsonb_each(p_val)
        LOOP
            v_norm := lower(btrim(v_rec.key));
            IF v_norm = ANY(v_keys)
               AND v_rec.value IS NOT NULL
               AND jsonb_typeof(v_rec.value) <> 'null'
               AND v_rec.value IS DISTINCT FROM 'false'::jsonb
            THEN
                RETURN v_rec.key;
            END IF;
            v_nested := public._sl10_jsonb_contains_invasive_key(v_rec.value, p_depth + 1);
            IF v_nested IS NOT NULL THEN
                RETURN v_nested;
            END IF;
        END LOOP;
    ELSIF jsonb_typeof(p_val) = 'array' THEN
        FOR v_elem IN SELECT value FROM jsonb_array_elements(p_val)
        LOOP
            v_nested := public._sl10_jsonb_contains_invasive_key(v_elem, p_depth + 1);
            IF v_nested IS NOT NULL THEN
                RETURN v_nested;
            END IF;
        END LOOP;
    END IF;

    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_jsonb_contains_invasive_key(JSONB, INT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_jsonb_safe_bool(
    p_obj JSONB,
    p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_val JSONB;
    v_txt TEXT;
BEGIN
    IF p_obj IS NULL OR jsonb_typeof(p_obj) <> 'object' THEN
        RETURN FALSE;
    END IF;
    v_val := p_obj -> p_key;
    IF v_val IS NULL OR jsonb_typeof(v_val) = 'null' THEN
        RETURN FALSE;
    END IF;
    IF jsonb_typeof(v_val) = 'boolean' THEN
        RETURN v_val = 'true'::jsonb;
    END IF;
    IF jsonb_typeof(v_val) = 'string' THEN
        v_txt := lower(btrim(v_val #>> '{}'));
        RETURN v_txt IN ('true', 't', '1', 'yes');
    END IF;
    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_jsonb_safe_bool(JSONB, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_emit_realtime_delta(
    p_channel TEXT,
    p_event TEXT,
    p_sesi_id TEXT,
    p_ruang_id TEXT,
    p_attempt_id UUID,
    p_payload JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NULLIF(btrim(COALESCE(p_channel, '')), '') IS NULL
       OR NULLIF(btrim(COALESCE(p_event, '')), '') IS NULL
    THEN
        RETURN;
    END IF;

    INSERT INTO public.realtime_event_outbox (
        channel_name, event_name, sesi_id, ruang_id, attempt_id, payload
    ) VALUES (
        p_channel, p_event, p_sesi_id, p_ruang_id, p_attempt_id, COALESCE(p_payload, '{}'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_emit_realtime_delta(TEXT, TEXT, TEXT, TEXT, UUID, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_effective_grace_seconds(
    p_id_siswa TEXT,
    p_attempt_id UUID,
    p_now TIMESTAMPTZ
)
RETURNS INT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT LEAST(120, GREATEST(25, 25 + COALESCE(MAX(a.extra_grace_seconds), 0)))::int
    FROM public.student_exam_accommodations a
    WHERE a.id_siswa = p_id_siswa
      AND a.active = TRUE
      AND (a.attempt_id IS NULL OR a.attempt_id = p_attempt_id)
      AND (a.expires_at IS NULL OR a.expires_at > p_now);
$$;

REVOKE ALL ON FUNCTION public._sl10_effective_grace_seconds(TEXT, UUID, TIMESTAMPTZ)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_clear_all_unlock_credentials(
    p_attempt_id UUID,
    p_state TEXT,
    p_now TIMESTAMPTZ
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    PERFORM public._sl6_unlock_invalidate(p_attempt_id, p_state);
    UPDATE public.violation_states
    SET
        failed_token_attempts    = 0,
        token_locked_until       = NULL,
        unlock_issuer_user_id    = NULL,
        unlock_issuer_role       = NULL,
        unlock_issuer_proctor_id = NULL,
        unlock_incident_key      = NULL,
        unlock_last_state_at     = p_now
    WHERE attempt_id = p_attempt_id;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_clear_all_unlock_credentials(UUID, TEXT, TIMESTAMPTZ)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._sl10_merge_answer_payload_v2(
    p_attempt_id UUID,
    p_paket_id TEXT,
    p_reset_count INT,
    p_answers JSONB,
    p_default_source TEXT DEFAULT 'CLIENT_AUTOSAVE',
    p_op_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_payload_sha   TEXT;
    v_existing_op   public.exam_answer_operations%ROWTYPE;
    v_invalid_ids   JSONB := '[]'::jsonb;
    v_conflict_ids  JSONB := '[]'::jsonb;
    v_leap_ids      JSONB := '[]'::jsonb;
    v_item_acks     JSONB := '[]'::jsonb;
    v_accepted_arr  JSONB := '[]'::jsonb;
    v_replayed_arr  JSONB := '[]'::jsonb;
    v_stale_arr     JSONB := '[]'::jsonb;
    v_upserted      INT := 0;
    v_replays       INT := 0;
    v_stale         INT := 0;
    v_out           JSONB;
    v_len           INT;
BEGIN
    v_payload_sha := encode(pg_catalog.sha256(convert_to(COALESCE(p_answers::text, '[]'), 'UTF8')), 'hex');

    IF p_op_id IS NOT NULL THEN
        SELECT * INTO v_existing_op
        FROM public.exam_answer_operations op
        WHERE op.attempt_id = p_attempt_id
          AND op.op_id = p_op_id;

        IF FOUND THEN
            IF v_existing_op.reset_count = COALESCE(p_reset_count, 0)
               AND v_existing_op.payload_sha256 = v_payload_sha
            THEN
                RETURN v_existing_op.response_json || jsonb_build_object('replayed_op', TRUE, 'op_id', p_op_id);
            END IF;
            RETURN jsonb_build_object(
                'ok', FALSE,
                'error_code', 'OPERATION_ID_CONFLICT',
                'op_id', p_op_id,
                'upserted_count', 0,
                'idempotent_replays', 0,
                'stale_rejected', 0,
                'conflicting_question_ids', '[]'::jsonb,
                'invalid_question_ids', '[]'::jsonb,
                'item_acks', '[]'::jsonb
            );
        END IF;
    END IF;

    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RETURN jsonb_build_object(
            'ok', FALSE,
            'error_code', 'INPUT_INVALID',
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'conflicting_question_ids', '[]'::jsonb,
            'invalid_question_ids', '[]'::jsonb,
            'item_acks', '[]'::jsonb
        );
    END IF;

    v_len := jsonb_array_length(p_answers);
    IF v_len > 250 THEN
        RAISE EXCEPTION 'Jumlah item jawaban dalam satu batch (%) melebihi batas maksimal 250 butir.',
            v_len
            USING ERRCODE = '22023';
    END IF;

    IF v_len = 0 THEN
        v_out := jsonb_build_object(
            'ok', TRUE,
            'replayed_op', FALSE,
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'conflicting_question_ids', '[]'::jsonb,
            'invalid_question_ids', '[]'::jsonb,
            'item_acks', '[]'::jsonb,
            'accepted_items', '[]'::jsonb,
            'replayed_items', '[]'::jsonb,
            'stale_items', '[]'::jsonb
        );
        IF p_op_id IS NOT NULL THEN
            INSERT INTO public.exam_answer_operations (attempt_id, op_id, reset_count, payload_sha256, response_json)
            VALUES (p_attempt_id, p_op_id, COALESCE(p_reset_count, 0), v_payload_sha, v_out);
        END IF;
        RETURN v_out;
    END IF;

    WITH raw_items AS MATERIALIZED (
        SELECT
            e.ord,
            (jsonb_typeof(e.elem) = 'object') AS is_obj,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object' THEN btrim(COALESCE(e.elem ->> 'id_soal', ''))
                ELSE ''
            END AS id_soal,
            q.id_soal AS found_soal,
            q.jenis_soal,
            (q.id_soal IS NOT NULL AND q.status = 'AKTIF' AND q.archived_at IS NULL) AS question_valid,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object' AND jsonb_typeof(e.elem -> 'answer_json') = 'object'
                    THEN e.elem -> 'answer_json'
                WHEN jsonb_typeof(e.elem) = 'object'
                    THEN jsonb_build_object('value', COALESCE(e.elem ->> 'legacy_answer', ''))
                ELSE '{}'::jsonb
            END AS ans_json,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object' AND q.id_soal IS NOT NULL THEN public.normalize_student_answer(
                    q.jenis_soal,
                    CASE
                        WHEN jsonb_typeof(e.elem -> 'answer_json') = 'object' THEN e.elem -> 'answer_json'
                        ELSE jsonb_build_object('value', COALESCE(e.elem ->> 'legacy_answer', ''))
                    END,
                    e.elem ->> 'legacy_answer'
                )
                ELSE ''
            END AS norm_legacy,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object' THEN public._sl10_jsonb_safe_bool(e.elem, 'is_doubt')
                ELSE FALSE
            END AS is_doubt,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object'
                     AND COALESCE(e.elem ->> 'revision', '') ~ '^[0-9]{1,7}$'
                    THEN GREATEST(1, (e.elem ->> 'revision')::int)
                ELSE 1
            END AS revision,
            CASE
                WHEN jsonb_typeof(e.elem) = 'object'
                     AND COALESCE(NULLIF(btrim(e.elem ->> 'source'), ''), p_default_source)
                         IN ('CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION')
                    THEN COALESCE(NULLIF(btrim(e.elem ->> 'source'), ''), p_default_source)
                ELSE p_default_source
            END AS source
        FROM jsonb_array_elements(p_answers) WITH ORDINALITY AS e(elem, ord)
        LEFT JOIN public.questions q
          ON q.paket_id = p_paket_id
         AND jsonb_typeof(e.elem) = 'object'
         AND q.id_soal = btrim(COALESCE(e.elem ->> 'id_soal', ''))
    ),
    winners AS (
        SELECT DISTINCT ON (r.id_soal)
            r.*
        FROM raw_items r
        ORDER BY r.id_soal, r.is_obj ASC, r.revision DESC, r.ord DESC
    ),
    eval AS MATERIALIZED (
        SELECT
            w.id_soal,
            w.is_obj,
            w.question_valid,
            w.jenis_soal,
            w.ans_json,
            w.norm_legacy,
            w.is_doubt,
            w.revision,
            w.source,
            cur.revision AS db_revision,
            EXISTS (
                SELECT 1
                FROM raw_items r2
                WHERE r2.id_soal = w.id_soal
                  AND (
                      r2.is_obj IS DISTINCT FROM w.is_obj
                      OR r2.revision > w.revision
                      OR (
                          r2.revision = w.revision
                          AND (
                              r2.norm_legacy IS DISTINCT FROM w.norm_legacy
                              OR r2.is_doubt IS DISTINCT FROM w.is_doubt
                              OR r2.ans_json IS DISTINCT FROM w.ans_json
                          )
                      )
                  )
            ) AS has_intra_conflict,
            (w.revision - COALESCE(cur.revision, 0) > 100000) AS has_revision_leap,
            (
                cur.id_soal IS NOT NULL
                AND w.revision = cur.revision
                AND (
                    cur.legacy_answer IS DISTINCT FROM w.norm_legacy
                    OR cur.is_doubt IS DISTINCT FROM w.is_doubt
                    OR cur.answer_json IS DISTINCT FROM w.ans_json
                )
            ) AS has_db_conflict,
            (
                cur.id_soal IS NOT NULL
                AND w.revision = cur.revision
                AND cur.legacy_answer IS NOT DISTINCT FROM w.norm_legacy
                AND cur.is_doubt IS NOT DISTINCT FROM w.is_doubt
                AND cur.answer_json IS NOT DISTINCT FROM w.ans_json
            ) AS is_replay,
            (cur.id_soal IS NOT NULL AND w.revision < cur.revision) AS is_stale,
            (cur.id_soal IS NULL OR w.revision > cur.revision) AS is_new_write
        FROM winners w
        LEFT JOIN public.exam_answers cur
          ON cur.attempt_id = p_attempt_id
         AND cur.id_soal = w.id_soal
    ),
    bad_summary AS (
        SELECT
            COALESCE(jsonb_agg(e.id_soal ORDER BY e.id_soal) FILTER (WHERE NOT e.is_obj OR e.id_soal = '' OR NOT e.question_valid), '[]'::jsonb) AS invalid_ids,
            COALESCE(jsonb_agg(e.id_soal ORDER BY e.id_soal) FILTER (WHERE e.has_intra_conflict OR e.has_db_conflict), '[]'::jsonb) AS conflict_ids,
            COALESCE(jsonb_agg(e.id_soal ORDER BY e.id_soal) FILTER (WHERE e.has_revision_leap), '[]'::jsonb) AS leap_ids
        FROM eval e
    ),
    upserted AS (
        INSERT INTO public.exam_answers (
            attempt_id, id_soal, answer_json, legacy_answer, is_doubt, revision, source
        )
        SELECT
            p_attempt_id,
            e.id_soal,
            e.ans_json,
            e.norm_legacy,
            e.is_doubt,
            e.revision,
            e.source
        FROM eval e
        CROSS JOIN bad_summary bs
        WHERE e.is_new_write
          AND jsonb_array_length(bs.invalid_ids) = 0
          AND jsonb_array_length(bs.conflict_ids) = 0
          AND jsonb_array_length(bs.leap_ids) = 0
        ORDER BY e.id_soal
        ON CONFLICT (attempt_id, id_soal) DO UPDATE
        SET
            answer_json   = EXCLUDED.answer_json,
            legacy_answer = EXCLUDED.legacy_answer,
            is_doubt      = EXCLUDED.is_doubt,
            revision      = EXCLUDED.revision,
            source        = EXCLUDED.source,
            updated_at    = clock_timestamp()
        WHERE public.exam_answers.revision < EXCLUDED.revision
        RETURNING id_soal, revision
    )
    SELECT
        bs.invalid_ids,
        bs.conflict_ids,
        bs.leap_ids,
        COALESCE(count(u.id_soal), 0)::int,
        COALESCE(count(*) FILTER (WHERE e.id_soal IS NOT NULL AND e.is_replay), 0)::int,
        COALESCE(count(*) FILTER (WHERE e.id_soal IS NOT NULL AND e.is_stale), 0)::int,
        COALESCE(jsonb_agg(jsonb_build_object(
            'id_soal', e.id_soal,
            'revision', e.revision,
            'status', CASE WHEN e.is_new_write THEN 'ACCEPTED' WHEN e.is_replay THEN 'REPLAYED' ELSE 'STALE' END,
            'server_revision', CASE WHEN e.is_new_write THEN COALESCE(u.revision, e.revision) ELSE COALESCE(e.db_revision, e.revision) END
        ) ORDER BY e.id_soal) FILTER (WHERE e.id_soal IS NOT NULL), '[]'::jsonb),
        COALESCE(jsonb_agg(jsonb_build_object('id_soal', e.id_soal, 'revision', e.revision) ORDER BY e.id_soal) FILTER (WHERE e.id_soal IS NOT NULL AND e.is_new_write), '[]'::jsonb),
        COALESCE(jsonb_agg(jsonb_build_object('id_soal', e.id_soal, 'revision', e.revision) ORDER BY e.id_soal) FILTER (WHERE e.id_soal IS NOT NULL AND e.is_replay), '[]'::jsonb),
        COALESCE(jsonb_agg(jsonb_build_object('id_soal', e.id_soal, 'revision', e.revision, 'server_revision', e.db_revision) ORDER BY e.id_soal) FILTER (WHERE e.id_soal IS NOT NULL AND e.is_stale), '[]'::jsonb)
    INTO v_invalid_ids, v_conflict_ids, v_leap_ids, v_upserted, v_replays, v_stale, v_item_acks, v_accepted_arr, v_replayed_arr, v_stale_arr
    FROM bad_summary bs
    LEFT JOIN eval e ON TRUE
    LEFT JOIN upserted u ON u.id_soal = e.id_soal
    GROUP BY bs.invalid_ids, bs.conflict_ids, bs.leap_ids;

    IF jsonb_array_length(v_invalid_ids) > 0 THEN
        RETURN jsonb_build_object(
            'ok', FALSE,
            'error_code', 'INVALID_QUESTION_IN_BATCH',
            'invalid_question_ids', v_invalid_ids,
            'conflicting_question_ids', v_conflict_ids,
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'item_acks', '[]'::jsonb
        );
    END IF;

    IF jsonb_array_length(v_conflict_ids) > 0 THEN
        RETURN jsonb_build_object(
            'ok', FALSE,
            'error_code', 'EQUAL_REVISION_CONFLICT',
            'conflicting_question_ids', v_conflict_ids,
            'invalid_question_ids', '[]'::jsonb,
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'item_acks', '[]'::jsonb
        );
    END IF;

    IF jsonb_array_length(v_leap_ids) > 0 THEN
        RETURN jsonb_build_object(
            'ok', FALSE,
            'error_code', 'REVISION_LEAP_REJECTED',
            'conflicting_question_ids', v_leap_ids,
            'invalid_question_ids', '[]'::jsonb,
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'item_acks', '[]'::jsonb
        );
    END IF;

    v_out := jsonb_build_object(
        'ok', TRUE,
        'replayed_op', FALSE,
        'upserted_count', v_upserted,
        'idempotent_replays', v_replays,
        'stale_rejected', v_stale,
        'conflicting_question_ids', '[]'::jsonb,
        'invalid_question_ids', '[]'::jsonb,
        'item_acks', v_item_acks,
        'accepted_items', v_accepted_arr,
        'replayed_items', v_replayed_arr,
        'stale_items', v_stale_arr
    );

    IF p_op_id IS NOT NULL THEN
        INSERT INTO public.exam_answer_operations (attempt_id, op_id, reset_count, payload_sha256, response_json)
        VALUES (p_attempt_id, p_op_id, COALESCE(p_reset_count, 0), v_payload_sha, v_out);
    END IF;

    RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public._sl10_merge_answer_payload_v2(UUID, TEXT, INT, JSONB, TEXT, UUID)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 3. Drop Old Overloads & Install Authoritative WP-01/WP-03 Exam RPCs
-- ============================================================================
DROP FUNCTION IF EXISTS public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN);

CREATE OR REPLACE FUNCTION public.rpc_save_answer_batch(
    p_attempt_id UUID,
    p_answers JSONB,
    p_heartbeat BOOLEAN DEFAULT TRUE,
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_operation_id UUID DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_id_siswa    TEXT := public.current_student_id();
    v_ea          public.exam_attempts%ROWTYPE;
    v_vs          public.violation_states%ROWTYPE;
    v_now         TIMESTAMPTZ;
    v_req_nonce   TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
    v_merge_res   JSONB;
    v_max_rev     INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: sesi siswa aktif diperlukan' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak: Anda bukan pemilik percobaan ujian ini' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, clock_timestamp())
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    v_now := clock_timestamp();

    IF v_ea.status <> 'IN_PROGRESS' THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'error_code', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'status', v_ea.status,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL' THEN
        IF p_expected_reset_count IS NULL THEN
            RETURN jsonb_build_object(
                'saved', FALSE,
                'reason', 'RESET_GENERATION_REQUIRED',
                'error_code', 'RESET_GENERATION_REQUIRED',
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'server_now', v_now
            );
        END IF;

        IF p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object(
                'saved', FALSE,
                'reason', 'RESET_GENERATION_MISMATCH',
                'error_code', 'RESET_GENERATION_MISMATCH',
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'server_now', v_now
            );
        END IF;

        IF v_ea.answer_reset_at IS NOT NULL
           AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at
        THEN
            RETURN jsonb_build_object(
                'saved', FALSE,
                'reason', 'STALE_BEFORE_RESET',
                'error_code', 'STALE_BEFORE_RESET',
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'server_now', v_now
            );
        END IF;

        IF v_req_nonce IS NULL OR v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object(
                'saved', FALSE,
                'reason', 'CONTINUITY_NONCE_MISMATCH',
                'error_code', 'CONTINUITY_NONCE_MISMATCH',
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'server_now', v_now
            );
        END IF;

        IF v_ea.active_writer_lease_epoch > 0
           AND p_writer_lease_epoch IS DISTINCT FROM v_ea.active_writer_lease_epoch
        THEN
            RETURN jsonb_build_object(
                'saved', FALSE,
                'reason', 'WRITER_LEASE_MISMATCH',
                'error_code', 'WRITER_LEASE_MISMATCH',
                'active_writer_lease_epoch', v_ea.active_writer_lease_epoch,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;
    ELSIF p_expected_reset_count IS NOT NULL AND p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', 'RESET_GENERATION_MISMATCH',
            'error_code', 'RESET_GENERATION_MISMATCH',
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL' AND (v_vs.is_stopped OR v_vs.is_blocked) THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', CASE WHEN v_vs.is_stopped THEN 'STOPPED' ELSE 'BLOCKED' END,
            'error_code', CASE WHEN v_vs.is_stopped THEN 'STOPPED' ELSE 'ATTEMPT_BLOCKED' END,
            'is_blocked', v_vs.is_blocked,
            'is_stopped', v_vs.is_stopped,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL'
       AND COALESCE(v_vs.active_incident_release_margin_until, v_vs.pending_grace_until + interval '3 seconds') IS NOT NULL
       AND v_now > COALESCE(v_vs.active_incident_release_margin_until, v_vs.pending_grace_until + interval '3 seconds')
    THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', 'GRACE_EXPIRED_MUST_FINALIZE',
            'error_code', 'GRACE_EXPIRED_MUST_FINALIZE',
            'pending_grace_until', v_vs.pending_grace_until,
            'active_incident_id', v_vs.active_incident_id,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', 'DEADLINE_EXPIRED',
            'error_code', 'DEADLINE_EXPIRED',
            'deadline_at', v_ea.deadline_at,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF p_heartbeat
       AND (v_vs.last_heartbeat_at IS NULL OR v_vs.last_heartbeat_at < (v_now - interval '15 seconds'))
    THEN
        UPDATE public.violation_states
        SET last_heartbeat_at = v_now
        WHERE attempt_id = p_attempt_id;
    END IF;

    IF v_ea.active_writer_lease_epoch > 0
       AND p_writer_lease_epoch = v_ea.active_writer_lease_epoch
       AND (v_ea.writer_lease_expires_at IS NULL OR v_ea.writer_lease_expires_at < (v_now + interval '45 seconds'))
    THEN
        UPDATE public.exam_attempts
        SET writer_lease_expires_at = v_now + interval '90 seconds'
        WHERE id = p_attempt_id;
    END IF;

    v_merge_res := public._sl10_merge_answer_payload_v2(
        p_attempt_id,
        v_ea.paket_id,
        COALESCE(v_ea.reset_count, 0),
        p_answers,
        'CLIENT_AUTOSAVE',
        p_operation_id
    );

    IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', COALESCE(v_merge_res ->> 'error_code', 'MERGE_REJECTED'),
            'error_code', COALESCE(v_merge_res ->> 'error_code', 'MERGE_REJECTED'),
            'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
            'invalid_question_ids', COALESCE(v_merge_res -> 'invalid_question_ids', '[]'::jsonb),
            'item_acks', COALESCE(v_merge_res -> 'item_acks', '[]'::jsonb),
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    SELECT COALESCE(max(revision), 0) INTO v_max_rev
    FROM public.exam_answers
    WHERE attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'saved', TRUE,
        'upserted_count', COALESCE((v_merge_res ->> 'upserted_count')::int, 0),
        'idempotent_replays', COALESCE((v_merge_res ->> 'idempotent_replays')::int, 0),
        'stale_rejected', COALESCE((v_merge_res ->> 'stale_rejected')::int, 0),
        'highest_revision', v_max_rev,
        'item_acks', COALESCE(v_merge_res -> 'item_acks', '[]'::jsonb),
        'accepted_items', COALESCE(v_merge_res -> 'accepted_items', '[]'::jsonb),
        'replayed_items', COALESCE(v_merge_res -> 'replayed_items', '[]'::jsonb),
        'stale_items', COALESCE(v_merge_res -> 'stale_items', '[]'::jsonb),
        'op_id', p_operation_id,
        'replayed_op', COALESCE((v_merge_res ->> 'replayed_op')::boolean, FALSE),
        'writer_lease_epoch', v_ea.active_writer_lease_epoch,
        'reset_count', COALESCE(v_ea.reset_count, 0),
        'answer_reset_at', v_ea.answer_reset_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_claim_exam_writer_lease(
    p_attempt_id UUID,
    p_tab_id TEXT,
    p_continuity_nonce TEXT,
    p_expected_reset_count INT,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_force_takeover BOOLEAN DEFAULT FALSE,
    p_device_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa TEXT := public.current_student_id();
    v_claims   JSONB := auth.jwt();
    v_sid_txt  TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid      UUID;
    v_ea       public.exam_attempts%ROWTYPE;
    v_now      TIMESTAMPTZ;
    v_tab_id   TEXT := NULLIF(left(btrim(COALESCE(p_tab_id, '')), 128), '');
    v_nonce    TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
    v_dev      TEXT := NULLIF(left(btrim(COALESCE(p_device_id, '')), 128), '');
    v_next_ep  BIGINT;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_id_siswa IS NULL OR v_tab_id IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak atau tab_id tidak valid' USING ERRCODE = '42501';
    END IF;
    IF v_sid_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_sid := v_sid_txt::uuid;
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak: Anda bukan pemilik percobaan ujian ini' USING ERRCODE = '42501';
    END IF;

    v_now := clock_timestamp();
    IF v_ea.status <> 'IN_PROGRESS' THEN
        RETURN jsonb_build_object('claimed', FALSE, 'reason', 'NOT_IN_PROGRESS', 'status', v_ea.status, 'server_now', v_now);
    END IF;

    IF p_expected_reset_count IS NULL OR p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object('claimed', FALSE, 'reason', 'RESET_GENERATION_MISMATCH', 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
    END IF;
    IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
        RETURN jsonb_build_object('claimed', FALSE, 'reason', 'STALE_BEFORE_RESET', 'answer_reset_at', v_ea.answer_reset_at, 'server_now', v_now);
    END IF;
    IF v_ea.mode = 'OFFICIAL' AND (v_nonce IS NULL OR v_nonce IS DISTINCT FROM v_ea.continuity_nonce) THEN
        RETURN jsonb_build_object('claimed', FALSE, 'reason', 'CONTINUITY_NONCE_MISMATCH', 'server_now', v_now);
    END IF;

    IF v_ea.active_writer_lease_epoch > 0
       AND v_ea.writer_lease_expires_at IS NOT NULL
       AND v_ea.writer_lease_expires_at > v_now
       AND NOT COALESCE(p_force_takeover, FALSE)
       AND (v_ea.active_writer_tab_id IS DISTINCT FROM v_tab_id OR v_ea.active_writer_session_id IS DISTINCT FROM v_sid)
    THEN
        RETURN jsonb_build_object(
            'claimed', FALSE,
            'reason', 'ACTIVE_LEASE_HELD',
            'active_writer_lease_epoch', v_ea.active_writer_lease_epoch,
            'writer_lease_expires_at', v_ea.writer_lease_expires_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.active_writer_lease_epoch > 0
       AND v_ea.active_writer_tab_id = v_tab_id
       AND v_ea.active_writer_session_id IS NOT DISTINCT FROM v_sid
       AND v_ea.writer_lease_expires_at IS NOT NULL
       AND v_ea.writer_lease_expires_at > v_now
    THEN
        v_next_ep := v_ea.active_writer_lease_epoch;
    ELSE
        v_next_ep := v_ea.active_writer_lease_epoch + 1;
    END IF;

    UPDATE public.exam_attempts
    SET
        active_writer_lease_epoch = v_next_ep,
        active_writer_session_id  = v_sid,
        active_writer_tab_id      = v_tab_id,
        writer_lease_expires_at   = v_now + interval '90 seconds',
        bound_device_id           = COALESCE(bound_device_id, v_dev),
        participant_watermark_code = COALESCE(participant_watermark_code, 'MK-' || upper(substr(replace(v_ea.id::text, '-', ''), 1, 8)))
    WHERE id = p_attempt_id
    RETURNING * INTO v_ea;

    RETURN jsonb_build_object(
        'claimed', TRUE,
        'writer_lease_epoch', v_ea.active_writer_lease_epoch,
        'writer_lease_expires_at', v_ea.writer_lease_expires_at,
        'participant_watermark_code', v_ea.participant_watermark_code,
        'reset_count', v_ea.reset_count,
        'answer_reset_at', v_ea.answer_reset_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_claim_exam_writer_lease(UUID, TEXT, TEXT, INT, TIMESTAMPTZ, BOOLEAN, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_claim_exam_writer_lease(UUID, TEXT, TEXT, INT, TIMESTAMPTZ, BOOLEAN, TEXT)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_get_attempt_state(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role     TEXT := public.current_app_role();
    v_is_admin BOOLEAN := (v_role = 'ADMIN');
    v_owner_id TEXT;
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_acc_ext  INT := 0;
    v_acc_sr   BOOLEAN := TRUE;
    v_acc_fs   BOOLEAN := FALSE;
    v_now      TIMESTAMPTZ := clock_timestamp();
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses status ujian ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses status ujian ditolak' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())
        OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))
    ) THEN
        RAISE EXCEPTION 'Akses status ujian ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id;

    SELECT
        COALESCE(MAX(a.extra_grace_seconds), 0)::int,
        COALESCE(bool_or(a.allow_screen_reader), TRUE),
        COALESCE(bool_or(a.fullscreen_exempt), FALSE)
    INTO v_acc_ext, v_acc_sr, v_acc_fs
    FROM public.student_exam_accommodations a
    WHERE a.id_siswa = v_ea.id_siswa
      AND a.active = TRUE
      AND (a.attempt_id IS NULL OR a.attempt_id = p_attempt_id)
      AND (a.expires_at IS NULL OR a.expires_at > v_now);

    RETURN jsonb_build_object(
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'sesi_id', v_ea.sesi_id,
        'paket_id', v_ea.paket_id,
        'id_siswa', v_ea.id_siswa,
        'ruang_id', v_ea.ruang_id,
        'status', v_ea.status,
        'first_login_at', v_ea.first_login_at,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'submitted_at', v_ea.submitted_at,
        'reset_count', v_ea.reset_count,
        'answer_reset_at', v_ea.answer_reset_at,
        'active_writer_lease_epoch', v_ea.active_writer_lease_epoch,
        'active_writer_session_id', v_ea.active_writer_session_id,
        'writer_lease_expires_at', v_ea.writer_lease_expires_at,
        'bound_device_id', v_ea.bound_device_id,
        'participant_watermark_code', COALESCE(v_ea.participant_watermark_code, 'MK-' || upper(substr(replace(v_ea.id::text, '-', ''), 1, 8))),
        'accommodation', jsonb_build_object(
            'extra_grace_seconds', v_acc_ext,
            'allow_screen_reader', v_acc_sr,
            'fullscreen_exempt', v_acc_fs
        ),
        'server_now', v_now,
        'violation_state', jsonb_build_object(
            'violation_count', COALESCE(v_vs.violation_count, 0),
            'violation_tokens_used', COALESCE(v_vs.violation_tokens_used, 0),
            'reentry_tokens_used', COALESCE(v_vs.reentry_tokens_used, 0),
            'has_active_token', (v_vs.active_token_hash IS NOT NULL AND v_vs.token_expires_at > v_now),
            'token_purpose', v_vs.token_purpose,
            'token_expires_at', v_vs.token_expires_at,
            'failed_token_attempts', COALESCE(v_vs.failed_token_attempts, 0),
            'max_token_attempts', 5,
            'token_locked_until', v_vs.token_locked_until,
            'pending_grace_until', v_vs.pending_grace_until,
            'pending_reason', v_vs.pending_reason,
            'active_incident_id', v_vs.active_incident_id,
            'active_incident_reset_count', COALESCE(v_vs.active_incident_reset_count, 0),
            'active_incident_expires_at', v_vs.active_incident_expires_at,
            'active_incident_release_margin_until', v_vs.active_incident_release_margin_until,
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
            'last_heartbeat_at', v_vs.last_heartbeat_at,
            'last_violation_reason', v_vs.last_violation_reason
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_attempt_state(UUID)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_state(UUID) TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_report_violation_pending(UUID, TEXT, INT);

CREATE OR REPLACE FUNCTION public.rpc_report_violation_pending(
    p_attempt_id UUID,
    p_reason TEXT,
    p_grace_seconds INT DEFAULT 25,
    p_event_uuid UUID DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa    TEXT := public.current_student_id();
    v_owner_id    TEXT;
    v_ea          public.exam_attempts%ROWTYPE;
    v_vs          public.violation_states%ROWTYPE;
    v_inc         public.exam_violation_incidents%ROWTYPE;
    v_student     public.students%ROWTYPE;
    v_now         TIMESTAMPTZ;
    v_grace       INT;
    v_reason      TEXT := COALESCE(NULLIF(left(btrim(p_reason), 256), ''), 'OUT_OF_FOCUS');
    v_req_nonce   TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND OR v_owner_id <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    INSERT INTO public.violation_states (attempt_id) VALUES (p_attempt_id) ON CONFLICT (attempt_id) DO NOTHING;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    IF v_ea.status = 'NOT_STARTED' THEN
        RETURN jsonb_build_object('pending', FALSE, 'not_started', TRUE, 'status', v_ea.status, 'server_now', v_now);
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object('pending', FALSE, 'already_finalized', TRUE, 'status', v_ea.status, 'server_now', v_now);
    END IF;

    IF v_ea.mode = 'OFFICIAL' THEN
        IF p_expected_reset_count IS NULL OR p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object('pending', FALSE, 'error_code', CASE WHEN p_expected_reset_count IS NULL THEN 'RESET_GENERATION_REQUIRED' ELSE 'RESET_GENERATION_MISMATCH' END, 'reset_count', v_ea.reset_count, 'server_now', v_now);
        END IF;
        IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            RETURN jsonb_build_object('pending', FALSE, 'error_code', 'STALE_BEFORE_RESET', 'answer_reset_at', v_ea.answer_reset_at, 'server_now', v_now);
        END IF;
        IF v_req_nonce IS NULL OR v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object('pending', FALSE, 'error_code', 'CONTINUITY_NONCE_MISMATCH', 'server_now', v_now);
        END IF;
        IF v_ea.active_writer_lease_epoch > 0 AND p_writer_lease_epoch IS DISTINCT FROM v_ea.active_writer_lease_epoch THEN
            RETURN jsonb_build_object('pending', FALSE, 'error_code', 'WRITER_LEASE_MISMATCH', 'server_now', v_now);
        END IF;
    END IF;

    IF v_ea.mode = 'OFFICIAL' AND v_vs.is_blocked THEN
        RETURN jsonb_build_object(
            'pending', FALSE,
            'already_blocked', TRUE,
            'is_blocked', TRUE,
            'pending_reason', v_vs.pending_reason,
            'violation_count', v_vs.violation_count,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'PRACTICE' THEN
        SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
        INSERT INTO public.violation_logs (
            id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, mapel, ruang_id,
            jenis, tingkat, keterangan, tindakan, actor_role, actor_user_id
        ) VALUES (
            'PLG-' || replace(gen_random_uuid()::text, '-', ''), p_attempt_id, NULL, v_ea.paket_id, v_ea.id_siswa,
            COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), '', NULL,
            v_reason, 'PRACTICE_WARNING', 'Peringatan fokus mode latihan mandiri', 'PERINGATAN_SAJA', 'SISWA', (SELECT auth.uid())
        );
        RETURN jsonb_build_object('pending', FALSE, 'mode', 'PRACTICE', 'blocked', FALSE, 'logged', TRUE, 'server_now', v_now);
    END IF;

    SELECT * INTO v_inc
    FROM public.exam_violation_incidents i
    WHERE i.attempt_id = p_attempt_id
      AND i.status = 'PENDING'
    FOR UPDATE;

    IF FOUND THEN
        UPDATE public.violation_states SET last_heartbeat_at = v_now WHERE attempt_id = p_attempt_id;
        RETURN jsonb_build_object(
            'pending', TRUE,
            'deduplicated', TRUE,
            'mode', 'OFFICIAL',
            'incident_id', v_inc.id,
            'reset_count', v_inc.reset_count,
            'pending_reason', v_inc.reason,
            'pending_grace_until', v_inc.nominal_expires_at,
            'release_margin_until', v_inc.release_margin_until,
            'violation_count', v_vs.violation_count,
            'is_blocked', v_vs.is_blocked,
            'server_now', v_now
        );
    END IF;

    v_grace := public._sl10_effective_grace_seconds(v_ea.id_siswa, p_attempt_id, v_now);

    INSERT INTO public.exam_violation_incidents (
        attempt_id, reset_count, event_uuid, reason, source, status,
        grace_seconds, opened_at, nominal_expires_at, release_margin_until
    ) VALUES (
        p_attempt_id, COALESCE(v_ea.reset_count, 0), p_event_uuid, v_reason, 'CLIENT_FOCUS', 'PENDING',
        v_grace, v_now, v_now + make_interval(secs => v_grace), v_now + make_interval(secs => v_grace + 3)
    )
    RETURNING * INTO v_inc;

    UPDATE public.violation_states
    SET
        active_incident_id                   = v_inc.id,
        active_incident_reset_count          = v_inc.reset_count,
        active_incident_expires_at           = v_inc.nominal_expires_at,
        active_incident_release_margin_until = v_inc.release_margin_until,
        pending_grace_until                  = v_inc.nominal_expires_at,
        pending_reason                       = v_inc.reason,
        last_violation_reason                = v_inc.reason,
        last_heartbeat_at                    = v_now
    WHERE attempt_id = p_attempt_id
    RETURNING * INTO v_vs;

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'VIOLATION_STATUS_CHANGED',
            v_ea.sesi_id,
            v_ea.ruang_id,
            p_attempt_id,
            jsonb_build_object(
                'attempt_id', p_attempt_id,
                'id_siswa', v_ea.id_siswa,
                'incident_id', v_inc.id,
                'state', 'PENDING',
                'reason', v_inc.reason,
                'pending_grace_until', v_inc.nominal_expires_at,
                'violation_count', v_vs.violation_count
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'pending', TRUE,
        'deduplicated', FALSE,
        'mode', 'OFFICIAL',
        'incident_id', v_inc.id,
        'reset_count', v_inc.reset_count,
        'pending_reason', v_inc.reason,
        'pending_grace_until', v_inc.nominal_expires_at,
        'release_margin_until', v_inc.release_margin_until,
        'violation_count', v_vs.violation_count,
        'is_blocked', v_vs.is_blocked,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_release_violation_grace(UUID);

CREATE OR REPLACE FUNCTION public.rpc_release_violation_grace(
    p_attempt_id UUID,
    p_incident_id UUID DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa TEXT := public.current_student_id();
    v_owner_id TEXT;
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_inc      public.exam_violation_incidents%ROWTYPE;
    v_now      TIMESTAMPTZ;
    v_nonce    TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND OR v_owner_id <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object('released', FALSE, 'reason', 'ALREADY_FINALIZED', 'status', v_ea.status, 'violation_count', COALESCE(v_vs.violation_count, 0), 'server_now', v_now);
    END IF;

    IF v_ea.mode = 'OFFICIAL' THEN
        IF p_expected_reset_count IS NULL OR p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object('released', FALSE, 'reason', CASE WHEN p_expected_reset_count IS NULL THEN 'RESET_GENERATION_REQUIRED' ELSE 'RESET_GENERATION_MISMATCH' END, 'reset_count', v_ea.reset_count, 'server_now', v_now);
        END IF;
        IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            RETURN jsonb_build_object('released', FALSE, 'reason', 'STALE_BEFORE_RESET', 'server_now', v_now);
        END IF;
        IF v_nonce IS NULL OR v_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object('released', FALSE, 'reason', 'CONTINUITY_NONCE_MISMATCH', 'server_now', v_now);
        END IF;
        IF v_ea.active_writer_lease_epoch > 0 AND p_writer_lease_epoch IS DISTINCT FROM v_ea.active_writer_lease_epoch THEN
            RETURN jsonb_build_object('released', FALSE, 'reason', 'WRITER_LEASE_MISMATCH', 'server_now', v_now);
        END IF;
    END IF;

    IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object('released', FALSE, 'reason', 'ATTEMPT_BLOCKED', 'is_blocked', v_vs.is_blocked, 'is_stopped', v_vs.is_stopped, 'violation_count', v_vs.violation_count, 'server_now', v_now);
    END IF;

    SELECT * INTO v_inc
    FROM public.exam_violation_incidents i
    WHERE i.attempt_id = p_attempt_id
      AND i.status = 'PENDING'
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('released', FALSE, 'reason', 'NO_ACTIVE_INCIDENT', 'violation_count', COALESCE(v_vs.violation_count, 0), 'server_now', v_now);
    END IF;

    IF p_incident_id IS NOT NULL AND v_inc.id IS DISTINCT FROM p_incident_id THEN
        RETURN jsonb_build_object('released', FALSE, 'reason', 'INCIDENT_MISMATCH', 'active_incident_id', v_inc.id, 'violation_count', COALESCE(v_vs.violation_count, 0), 'server_now', v_now);
    END IF;

    IF v_inc.reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        UPDATE public.exam_violation_incidents SET status = 'CANCELLED_RESET', resolved_at = v_now WHERE id = v_inc.id;
        RETURN jsonb_build_object('released', FALSE, 'reason', 'RESET_GENERATION_MISMATCH', 'violation_count', COALESCE(v_vs.violation_count, 0), 'server_now', v_now);
    END IF;

    -- Tie rule: allow matching release strictly through nominal + 3s margin inclusive (v_now <= release_margin_until)
    IF v_now > v_inc.release_margin_until THEN
        RETURN jsonb_build_object(
            'released', FALSE,
            'expired', TRUE,
            'reason', 'GRACE_EXPIRED',
            'incident_id', v_inc.id,
            'pending_grace_until', v_inc.nominal_expires_at,
            'release_margin_until', v_inc.release_margin_until,
            'violation_count', COALESCE(v_vs.violation_count, 0),
            'server_now', v_now
        );
    END IF;

    UPDATE public.exam_violation_incidents
    SET status = 'RELEASED', resolved_at = v_now
    WHERE id = v_inc.id;

    UPDATE public.violation_states
    SET
        pending_grace_until                  = NULL,
        pending_reason                       = NULL,
        active_incident_id                   = NULL,
        active_incident_expires_at           = NULL,
        active_incident_release_margin_until = NULL,
        last_heartbeat_at                    = v_now
    WHERE attempt_id = p_attempt_id;

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'VIOLATION_STATUS_CHANGED',
            v_ea.sesi_id,
            v_ea.ruang_id,
            p_attempt_id,
            jsonb_build_object(
                'attempt_id', p_attempt_id,
                'id_siswa', v_ea.id_siswa,
                'incident_id', v_inc.id,
                'state', 'RELEASED',
                'violation_count', COALESCE(v_vs.violation_count, 0)
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'released', TRUE,
        'expired', FALSE,
        'incident_id', v_inc.id,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_release_violation_grace(UUID, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_release_violation_grace(UUID, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_finalize_violation_grace(UUID, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_finalize_violation_grace(
    p_attempt_id UUID,
    p_reason TEXT DEFAULT NULL,
    p_final_answers JSONB DEFAULT '[]'::jsonb,
    p_incident_id UUID DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role       TEXT := public.current_app_role();
    v_is_admin   BOOLEAN := (v_role = 'ADMIN');
    v_owner_id   TEXT;
    v_ea         public.exam_attempts%ROWTYPE;
    v_vs         public.violation_states%ROWTYPE;
    v_inc        public.exam_violation_incidents%ROWTYPE;
    v_student    public.students%ROWTYPE;
    v_now        TIMESTAMPTZ;
    v_next_count INT;
    v_reason     TEXT;
    v_submit_res JSONB;
    v_actor_role TEXT;
    v_has_delta  BOOLEAN := (p_final_answers IS NOT NULL AND jsonb_typeof(p_final_answers) = 'array' AND jsonb_array_length(p_final_answers) > 0);
    v_nonce      TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak untuk finalisasi pelanggaran' USING ERRCODE = '42501';
    END IF;

    IF v_role <> 'SISWA' AND v_has_delta THEN
        RAISE EXCEPTION 'Akses ditolak: staf (ADMIN/PENGAWAS) dilarang menyisipkan atau mengubah draf jawaban peserta.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak untuk finalisasi pelanggaran' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))
        OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses ditolak untuk finalisasi pelanggaran' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_actor_role := COALESCE(v_role, 'SYSTEM');

    INSERT INTO public.violation_states (attempt_id) VALUES (p_attempt_id) ON CONFLICT (attempt_id) DO NOTHING;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    IF v_ea.status = 'NOT_STARTED' THEN
        RETURN jsonb_build_object('action', 'NOT_STARTED', 'status', v_ea.status, 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'action', 'ALREADY_FINALIZED',
            'status', v_ea.status,
            'violation_count', v_vs.violation_count,
            'is_blocked', v_vs.is_blocked,
            'is_stopped', v_vs.is_stopped,
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'delta_rejected_reason', CASE WHEN v_has_delta THEN 'ALREADY_FINALIZED' ELSE NULL END,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'PRACTICE' THEN
        RETURN jsonb_build_object('action', 'PRACTICE_NO_BLOCK', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
    END IF;

    IF v_role = 'SISWA' THEN
        IF p_expected_reset_count IS NULL OR p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object(
                'action', 'REJECTED',
                'error_code', CASE WHEN p_expected_reset_count IS NULL THEN 'RESET_GENERATION_REQUIRED' ELSE 'RESET_GENERATION_MISMATCH' END,
                'merged_answers', 0,
                'delta_rejected', v_has_delta,
                'reset_count', v_ea.reset_count,
                'server_now', v_now
            );
        END IF;
        IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            RETURN jsonb_build_object('action', 'REJECTED', 'error_code', 'STALE_BEFORE_RESET', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
        END IF;
        IF v_nonce IS NULL OR v_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object('action', 'REJECTED', 'error_code', 'CONTINUITY_NONCE_MISMATCH', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
        END IF;
        IF v_ea.active_writer_lease_epoch > 0 AND p_writer_lease_epoch IS DISTINCT FROM v_ea.active_writer_lease_epoch THEN
            RETURN jsonb_build_object('action', 'REJECTED', 'error_code', 'WRITER_LEASE_MISMATCH', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
        END IF;
    ELSIF p_expected_reset_count IS NOT NULL AND p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object('action', 'REJECTED', 'error_code', 'RESET_GENERATION_MISMATCH', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'reset_count', v_ea.reset_count, 'server_now', v_now);
    END IF;

    IF v_vs.is_blocked THEN
        RETURN jsonb_build_object(
            'action', 'BLOCKED_NEED_TOKEN',
            'duplicate_while_blocked', TRUE,
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'delta_rejected_reason', CASE WHEN v_has_delta THEN 'ATTEMPT_BLOCKED' ELSE NULL END,
            'violation_count', v_vs.violation_count,
            'violation_tokens_used', v_vs.violation_tokens_used,
            'max_violation_tokens', 3,
            'is_blocked', TRUE,
            'is_stopped', FALSE,
            'pending_reason', v_vs.pending_reason,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_inc
    FROM public.exam_violation_incidents i
    WHERE i.attempt_id = p_attempt_id
      AND i.status = 'PENDING'
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'action', 'NO_ACTIVE_INCIDENT',
            'error_code', 'NO_ACTIVE_INCIDENT',
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'violation_count', v_vs.violation_count,
            'is_blocked', FALSE,
            'is_stopped', FALSE,
            'server_now', v_now
        );
    END IF;

    IF p_incident_id IS NOT NULL AND v_inc.id IS DISTINCT FROM p_incident_id THEN
        RETURN jsonb_build_object(
            'action', 'INCIDENT_MISMATCH',
            'error_code', 'INCIDENT_MISMATCH',
            'active_incident_id', v_inc.id,
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'server_now', v_now
        );
    END IF;

    IF v_inc.reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        UPDATE public.exam_violation_incidents SET status = 'CANCELLED_RESET', resolved_at = v_now WHERE id = v_inc.id;
        RETURN jsonb_build_object('action', 'REJECTED', 'error_code', 'RESET_GENERATION_MISMATCH', 'merged_answers', 0, 'delta_rejected', v_has_delta, 'server_now', v_now);
    END IF;

    -- Tie rule: finalize CANNOT consume a strike until strictly AFTER release_margin_until
    IF v_now <= v_inc.release_margin_until THEN
        RETURN jsonb_build_object(
            'action', 'GRACE_STILL_ACTIVE',
            'error_code', 'GRACE_STILL_ACTIVE',
            'incident_id', v_inc.id,
            'pending_grace_until', v_inc.nominal_expires_at,
            'release_margin_until', v_inc.release_margin_until,
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    v_next_count := LEAST(4, v_vs.violation_count + 1);
    v_reason := v_inc.reason;

    IF v_next_count < 4 THEN
        UPDATE public.exam_violation_incidents
        SET status = 'FINALIZED_LOCKED', resolved_at = v_now, strike_number = v_next_count
        WHERE id = v_inc.id;

        UPDATE public.violation_states
        SET
            violation_count                      = v_next_count,
            pending_grace_until                  = NULL,
            pending_reason                       = 'VIOLATION_TOKEN_REQUIRED',
            active_incident_id                   = NULL,
            active_incident_expires_at           = NULL,
            active_incident_release_margin_until = NULL,
            is_blocked                           = TRUE,
            last_violation_reason                = v_reason
        WHERE attempt_id = p_attempt_id
        RETURNING * INTO v_vs;

        INSERT INTO public.violation_logs (
            id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id,
            jenis, tingkat, keterangan, tindakan, actor_role, actor_user_id
        ) VALUES (
            'PLG-' || replace(gen_random_uuid()::text, '-', ''), p_attempt_id, v_ea.sesi_id, v_ea.paket_id,
            v_ea.id_siswa, COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
            v_reason, 'PELANGGARAN_' || v_next_count,
            'Melebihi masa toleransi ' || v_inc.grace_seconds || ' detik (pelanggaran ke-' || v_next_count || ')',
            'BLOKIR_BUTUH_TOKEN', v_actor_role, (SELECT auth.uid())
        );

        IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
            PERFORM public._sl10_emit_realtime_delta(
                'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
                'VIOLATION_STATUS_CHANGED', v_ea.sesi_id, v_ea.ruang_id, p_attempt_id,
                jsonb_build_object('attempt_id', p_attempt_id, 'id_siswa', v_ea.id_siswa, 'incident_id', v_inc.id, 'state', 'BLOCKED_NEED_TOKEN', 'violation_count', v_next_count)
            );
        END IF;

        RETURN jsonb_build_object(
            'action', 'BLOCKED_NEED_TOKEN',
            'incident_id', v_inc.id,
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'delta_rejected_reason', CASE WHEN v_has_delta THEN 'GRACE_EXPIRED_NO_MERGE' ELSE NULL END,
            'violation_count', v_next_count,
            'violation_tokens_used', v_vs.violation_tokens_used,
            'max_violation_tokens', 3,
            'is_blocked', TRUE,
            'is_stopped', FALSE,
            'pending_reason', v_vs.pending_reason,
            'server_now', v_now
        );
    END IF;

    UPDATE public.exam_violation_incidents
    SET status = 'FINALIZED_STOPPED', resolved_at = v_now, strike_number = 4
    WHERE id = v_inc.id;

    PERFORM public._sl10_clear_all_unlock_credentials(p_attempt_id, 'INVALIDATED', v_now);

    UPDATE public.violation_states
    SET
        violation_count                      = 4,
        pending_grace_until                  = NULL,
        pending_reason                       = NULL,
        active_incident_id                   = NULL,
        active_incident_expires_at           = NULL,
        active_incident_release_margin_until = NULL,
        is_blocked                           = TRUE,
        is_stopped                           = TRUE,
        last_violation_reason                = v_reason
    WHERE attempt_id = p_attempt_id;

    INSERT INTO public.violation_logs (
        id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id,
        jenis, tingkat, keterangan, tindakan, actor_role, actor_user_id
    ) VALUES (
        'PLG-' || replace(gen_random_uuid()::text, '-', ''), p_attempt_id, v_ea.sesi_id, v_ea.paket_id,
        v_ea.id_siswa, COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
        v_reason, 'PELANGGARAN_4_AUTO_STOP',
        'Pelanggaran ke-4; ujian dihentikan otomatis menggunakan jawaban tersimpan yang sah',
        'AUTO_SUBMIT_DIBERHENTIKAN', v_actor_role, (SELECT auth.uid())
    );

    v_submit_res := public._grade_and_finalize_attempt(p_attempt_id, 'DIBERHENTIKAN', 'STOPPED', 'AUTO_SUBMIT_VIOLATION_4');

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'VIOLATION_STATUS_CHANGED', v_ea.sesi_id, v_ea.ruang_id, p_attempt_id,
            jsonb_build_object('attempt_id', p_attempt_id, 'id_siswa', v_ea.id_siswa, 'incident_id', v_inc.id, 'state', 'AUTO_SUBMITTED_STOPPED', 'violation_count', 4)
        );
    END IF;

    RETURN jsonb_build_object(
        'action', 'AUTO_SUBMITTED_STOPPED',
        'incident_id', v_inc.id,
        'merged_answers', 0,
        'delta_rejected', v_has_delta,
        'delta_rejected_reason', CASE WHEN v_has_delta THEN 'GRACE_EXPIRED_NO_MERGE' ELSE NULL END,
        'violation_count', 4,
        'is_blocked', TRUE,
        'is_stopped', TRUE,
        'result', v_submit_res,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB, UUID, INT, TIMESTAMPTZ, TEXT, BIGINT)
    TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_submit_exam_attempt(UUID, JSONB, TEXT);

CREATE OR REPLACE FUNCTION public.rpc_submit_exam_attempt(
    p_attempt_id UUID,
    p_final_answers JSONB DEFAULT '[]'::jsonb,
    p_status TEXT DEFAULT 'SELESAI',
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_operation_id UUID DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role               TEXT := public.current_app_role();
    v_is_admin           BOOLEAN := (v_role = 'ADMIN');
    v_owner_id           TEXT;
    v_ea                 public.exam_attempts%ROWTYPE;
    v_vs                 public.violation_states%ROWTYPE;
    v_req_status         TEXT := upper(btrim(COALESCE(p_status, 'SELESAI')));
    v_result_status      TEXT := 'SELESAI';
    v_attempt_status     TEXT := 'SUBMITTED';
    v_now                TIMESTAMPTZ;
    v_has_delta          BOOLEAN := (p_final_answers IS NOT NULL AND jsonb_typeof(p_final_answers) = 'array' AND jsonb_array_length(p_final_answers) > 0);
    v_nonce              TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
    v_is_blocked         BOOLEAN := FALSE;
    v_is_grace_expired   BOOLEAN := FALSE;
    v_is_past_nominal    BOOLEAN := FALSE;
    v_is_past_tolerance  BOOLEAN := FALSE;
    v_merge_res          JSONB;
    v_merged             INT := 0;
    v_grade_res          JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    IF v_role <> 'SISWA' AND v_has_delta THEN
        RAISE EXCEPTION 'Akses ditolak: staf (ADMIN) hanya dapat menutup sesi tanpa menyisipkan atau mengubah draf jawaban siswa.'
            USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id FROM public.exam_attempts ea WHERE ea.id = p_attempt_id;
    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    IF NOT (v_is_admin OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) THEN
        v_grade_res := public._grade_and_finalize_attempt(
            p_attempt_id,
            CASE WHEN v_ea.status = 'STOPPED' OR COALESCE(v_vs.is_stopped, FALSE) THEN 'DIBERHENTIKAN' ELSE 'SELESAI' END,
            v_ea.status,
            'IDEMPOTENT_RESUBMIT'
        );
        RETURN v_grade_res || jsonb_build_object(
            'delta_rejected', v_has_delta,
            'delta_rejected_reason', CASE WHEN v_has_delta THEN 'ALREADY_FINALIZED' ELSE NULL END,
            'merged_answers', 0,
            'reset_count', COALESCE(v_ea.reset_count, 0)
        );
    END IF;

    IF v_ea.status = 'NOT_STARTED' THEN
        IF NOT v_is_admin THEN
            RAISE EXCEPTION 'Sesi ujian belum dimulai; tidak dapat mengumpulkan ujian' USING ERRCODE = '42501';
        END IF;
        RETURN jsonb_build_object(
            'submitted', FALSE,
            'error_code', 'NOT_STARTED',
            'attempt_id', p_attempt_id,
            'delta_rejected', v_has_delta,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    IF v_role = 'SISWA' AND v_ea.mode = 'OFFICIAL' THEN
        IF p_expected_reset_count IS NULL OR p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object(
                'submitted', FALSE,
                'error_code', CASE WHEN p_expected_reset_count IS NULL THEN 'RESET_GENERATION_REQUIRED' ELSE 'RESET_GENERATION_MISMATCH' END,
                'attempt_id', p_attempt_id,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'delta_rejected', v_has_delta,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
        IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            RETURN jsonb_build_object(
                'submitted', FALSE,
                'error_code', 'STALE_BEFORE_RESET',
                'attempt_id', p_attempt_id,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'delta_rejected', v_has_delta,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
        IF v_nonce IS NULL OR v_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object(
                'submitted', FALSE,
                'error_code', 'CONTINUITY_NONCE_MISMATCH',
                'attempt_id', p_attempt_id,
                'delta_rejected', v_has_delta,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
        IF v_ea.active_writer_lease_epoch > 0 AND p_writer_lease_epoch IS DISTINCT FROM v_ea.active_writer_lease_epoch THEN
            RETURN jsonb_build_object(
                'submitted', FALSE,
                'error_code', 'WRITER_LEASE_MISMATCH',
                'attempt_id', p_attempt_id,
                'active_writer_lease_epoch', v_ea.active_writer_lease_epoch,
                'delta_rejected', v_has_delta,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
    ELSIF p_expected_reset_count IS NOT NULL AND p_expected_reset_count <> COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object(
            'submitted', FALSE,
            'error_code', 'RESET_GENERATION_MISMATCH',
            'attempt_id', p_attempt_id,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'delta_rejected', v_has_delta,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    v_is_blocked := (v_ea.mode = 'OFFICIAL' AND COALESCE(v_vs.is_blocked, FALSE));
    v_is_grace_expired := (
        v_ea.mode = 'OFFICIAL'
        AND COALESCE(v_vs.active_incident_release_margin_until, v_vs.pending_grace_until + interval '3 seconds') IS NOT NULL
        AND v_now > COALESCE(v_vs.active_incident_release_margin_until, v_vs.pending_grace_until + interval '3 seconds')
    );
    v_is_past_nominal := (v_ea.deadline_at IS NOT NULL AND v_now >= v_ea.deadline_at);
    v_is_past_tolerance := (v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds');

    IF (v_is_blocked OR v_is_grace_expired) AND NOT v_is_admin AND NOT v_is_past_nominal THEN
        RAISE EXCEPTION 'Sesi ujian sedang terkunci atau melewati masa toleransi; selesaikan verifikasi pelanggaran terlebih dahulu'
            USING ERRCODE = '42501';
    END IF;

    -- Blocked/grace-expired AT/AFTER nominal deadline, or ANY submission PAST +15s tolerance -> close from committed answers ONLY (NO merge)
    IF v_is_past_tolerance OR ((v_is_blocked OR v_is_grace_expired) AND v_is_past_nominal) THEN
        IF v_req_status = 'DIBERHENTIKAN' AND v_is_admin THEN
            v_result_status := 'DIBERHENTIKAN';
            v_attempt_status := 'STOPPED';
        ELSE
            v_result_status := 'SELESAI';
            v_attempt_status := 'TIMED_OUT';
        END IF;

        UPDATE public.exam_violation_incidents
        SET status = 'CANCELLED_TERMINAL', resolved_at = v_now
        WHERE attempt_id = p_attempt_id AND status = 'PENDING';

        PERFORM public._sl10_clear_all_unlock_credentials(p_attempt_id, 'INVALIDATED', v_now);

        v_grade_res := public._grade_and_finalize_attempt(
            p_attempt_id,
            v_result_status,
            v_attempt_status,
            CASE WHEN v_attempt_status = 'STOPPED' THEN 'MANUAL_STOP_ADMIN' ELSE 'SUBMIT_TIMEOUT' END
        );

        RETURN v_grade_res || jsonb_build_object(
            'merged_answers', 0,
            'delta_rejected', v_has_delta,
            'delta_rejected_reason', CASE
                WHEN NOT v_has_delta THEN NULL
                WHEN v_is_blocked THEN 'ATTEMPT_BLOCKED_CLOSED_COMMITTED_ONLY'
                WHEN v_is_grace_expired THEN 'GRACE_EXPIRED_CLOSED_COMMITTED_ONLY'
                ELSE 'DEADLINE_TOLERANCE_EXCEEDED_CLOSED_COMMITTED_ONLY'
            END,
            'reset_count', COALESCE(v_ea.reset_count, 0)
        );
    END IF;

    -- Admissible pre-tolerance flush (unblocked, not grace-expired)
    IF v_has_delta THEN
        v_merge_res := public._sl10_merge_answer_payload_v2(
            p_attempt_id,
            v_ea.paket_id,
            COALESCE(v_ea.reset_count, 0),
            p_final_answers,
            'FINAL_SUBMIT',
            p_operation_id
        );
        IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
            RETURN jsonb_build_object(
                'submitted', FALSE,
                'error_code', COALESCE(v_merge_res ->> 'error_code', 'FINAL_MERGE_REJECTED'),
                'attempt_id', p_attempt_id,
                'delta_rejected', TRUE,
                'delta_rejected_reason', COALESCE(v_merge_res ->> 'error_code', 'FINAL_MERGE_REJECTED'),
                'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
                'invalid_question_ids', COALESCE(v_merge_res -> 'invalid_question_ids', '[]'::jsonb),
                'merged_answers', 0,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'server_now', v_now
            );
        END IF;
        v_merged := COALESCE((v_merge_res ->> 'upserted_count')::int, 0);
    END IF;

    IF v_req_status = 'DIBERHENTIKAN' AND v_is_admin THEN
        v_result_status := 'DIBERHENTIKAN';
        v_attempt_status := 'STOPPED';
    ELSIF v_is_past_tolerance THEN
        v_result_status := 'SELESAI';
        v_attempt_status := 'TIMED_OUT';
    END IF;

    UPDATE public.exam_violation_incidents
    SET status = 'CANCELLED_TERMINAL', resolved_at = v_now
    WHERE attempt_id = p_attempt_id AND status = 'PENDING';

    PERFORM public._sl10_clear_all_unlock_credentials(p_attempt_id, 'INVALIDATED', v_now);

    v_grade_res := public._grade_and_finalize_attempt(
        p_attempt_id,
        v_result_status,
        v_attempt_status,
        CASE
            WHEN v_attempt_status = 'STOPPED' THEN 'MANUAL_STOP_ADMIN'
            WHEN v_attempt_status = 'TIMED_OUT' THEN 'SUBMIT_TIMEOUT'
            ELSE 'SUBMIT_SELESAI'
        END
    );

    RETURN v_grade_res || jsonb_build_object(
        'merged_answers', v_merged,
        'delta_rejected', FALSE,
        'delta_rejected_reason', NULL,
        'item_acks', COALESCE(v_merge_res -> 'item_acks', '[]'::jsonb),
        'op_id', p_operation_id,
        'reset_count', COALESCE(v_ea.reset_count, 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_record_exam_integrity_event(
    p_attempt_id UUID,
    p_event_uuid UUID,
    p_event_category TEXT,
    p_signal_code TEXT,
    p_client_type TEXT DEFAULT 'WEB_BROWSER',
    p_device_id TEXT DEFAULT NULL,
    p_signals JSONB DEFAULT '{}'::jsonb,
    p_grace_seconds INT DEFAULT 25,
    p_final_answers JSONB DEFAULT '[]'::jsonb,
    p_expected_reset_count INT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_operation_id UUID DEFAULT NULL,
    p_writer_lease_epoch BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role              TEXT := public.current_app_role();
    v_is_admin          BOOLEAN := (v_role = 'ADMIN');
    v_uid               UUID := (SELECT auth.uid());
    v_category          TEXT := upper(btrim(COALESCE(p_event_category, '')));
    v_signal            TEXT := upper(btrim(COALESCE(p_signal_code, '')));
    v_client_type       TEXT := upper(btrim(COALESCE(NULLIF(p_client_type, ''), 'WEB_BROWSER')));
    v_device_id         TEXT := NULLIF(left(btrim(COALESCE(p_device_id, '')), 128), '');
    v_signals           JSONB := CASE WHEN jsonb_typeof(p_signals) = 'object' THEN p_signals ELSE '{}'::jsonb END;
    v_ea                public.exam_attempts%ROWTYPE;
    v_vs                public.violation_states%ROWTYPE;
    v_inc               public.exam_violation_incidents%ROWTYPE;
    v_existing_ev       public.exam_integrity_events%ROWTYPE;
    v_now               TIMESTAMPTZ;
    v_grace             INT;
    v_verdict           TEXT;
    v_trust             TEXT;
    v_penalty           BOOLEAN := FALSE;
    v_merged            INT := 0;
    v_di_compromised    BOOLEAN := FALSE;
    v_attest_state      TEXT := upper(btrim(COALESCE(v_signals ->> 'attestation_state', 'UNAVAILABLE')));
    v_session_uuid      UUID;
    v_claims            JSONB;
    v_sid_text          TEXT;
    v_merge_res         JSONB;
    v_has_delta         BOOLEAN := (p_final_answers IS NOT NULL AND jsonb_typeof(p_final_answers) = 'array' AND jsonb_array_length(p_final_answers) > 0);
    v_invasive_key      TEXT;
    v_sig_reset_at_txt  TEXT;
    v_eff_reset_at      TIMESTAMPTZ;
    v_sig_reset_cnt_txt TEXT;
    v_eff_reset_cnt     INT;
    v_eff_nonce         TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL OR v_uid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak untuk mencatat kejadian integritas ujian.' USING ERRCODE = '42501';
    END IF;
    IF p_event_uuid IS NULL THEN
        RAISE EXCEPTION 'event_uuid idempoten wajib diisi.' USING ERRCODE = '22023';
    END IF;
    IF v_category NOT IN ('NON_CHEATING_SIGNAL', 'DEVICE_INTEGRITY', 'VIOLATION_SIGNAL', 'SUPERVISED_RECOVERY') THEN
        RAISE EXCEPTION 'Kategori kejadian integritas tidak dikenal (%).', v_category USING ERRCODE = '22023';
    END IF;
    IF v_signal = '' OR length(v_signal) > 80 THEN
        RAISE EXCEPTION 'Kode sinyal integritas wajib valid (1..80 karakter).' USING ERRCODE = '22023';
    END IF;
    IF v_client_type = 'MOBILE' THEN
        v_client_type := 'ANDROID_APP';
    END IF;
    IF v_client_type NOT IN ('WEB_BROWSER', 'ANDROID_APP', 'IOS_APP', 'WINDOWS_APP', 'MACOS_APP', 'ADMIN_STAFF') THEN
        RAISE EXCEPTION 'Tipe klien tidak valid (%).', v_client_type USING ERRCODE = '22023';
    END IF;

    v_invasive_key := public._sl10_jsonb_contains_invasive_key(v_signals, 0);
    IF v_invasive_key IS NOT NULL THEN
        RAISE EXCEPTION 'Sinyal pengawasan invasif (%) dilarang mutlak oleh kebijakan AC-03/DI-02.', v_invasive_key
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak untuk percobaan ujian ini.' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'SISWA' AND v_ea.id_siswa = public.current_student_id())
        OR (v_role = 'PENGAWAS' AND public.is_proctor_for_attempt(p_attempt_id))
    ) THEN
        RAISE EXCEPTION 'Akses ditolak untuk percobaan ujian ini.' USING ERRCODE = '42501';
    END IF;

    IF v_role <> 'SISWA' AND v_has_delta THEN
        RAISE EXCEPTION 'Akses ditolak: staf dilarang mengirim draf jawaban peserta.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    SELECT * INTO v_existing_ev
    FROM public.exam_integrity_events
    WHERE event_uuid = p_event_uuid
    LIMIT 1;

    IF FOUND THEN
        IF v_existing_ev.attempt_id <> p_attempt_id THEN
            RAISE EXCEPTION 'Konflik event_uuid: kejadian sudah terdaftar untuk attempt lain.' USING ERRCODE = '42501';
        END IF;
        SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id;
        RETURN jsonb_build_object(
            'recorded', TRUE,
            'idempotent_replay', TRUE,
            'event_uuid', v_existing_ev.event_uuid,
            'attempt_id', p_attempt_id,
            'event_category', v_existing_ev.event_category,
            'signal_code', v_existing_ev.signal_code,
            'server_verdict', v_existing_ev.server_verdict,
            'trust_level', v_existing_ev.trust_level,
            'penalty_applied', v_existing_ev.penalty_applied,
            'violation_count', COALESCE(v_vs.violation_count, v_existing_ev.violation_count_after),
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
            'incident_id', v_vs.active_incident_id,
            'answers_preserved', TRUE,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    v_claims := auth.jwt();
    v_sid_text := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    IF v_sid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_session_uuid := v_sid_text::uuid;
    END IF;

    IF v_is_admin OR v_role = 'PENGAWAS' THEN
        v_trust := 'SERVER_VERIFIED';
    ELSIF v_attest_state IN ('UNAVAILABLE', 'NOT_SUPPORTED', '') AND v_client_type = 'WEB_BROWSER' THEN
        v_trust := 'UNAVAILABLE';
    ELSIF v_attest_state = 'UNKNOWN' THEN
        v_trust := 'UNKNOWN';
    ELSE
        v_trust := 'UNVERIFIED_CLIENT_CLAIM';
    END IF;

    -- Resolve explicit or legacy-signal epoch params unconditionally BEFORE any write/state change
    v_sig_reset_cnt_txt := NULLIF(btrim(COALESCE(v_signals ->> 'expected_reset_count', '')), '');
    IF p_expected_reset_count IS NOT NULL THEN
        v_eff_reset_cnt := p_expected_reset_count;
    ELSIF v_sig_reset_cnt_txt IS NOT NULL THEN
        IF v_sig_reset_cnt_txt !~ '^\d{1,6}$' THEN
            RAISE EXCEPTION 'Format expected_reset_count pada sinyal tidak valid.' USING ERRCODE = '22023';
        END IF;
        v_eff_reset_cnt := v_sig_reset_cnt_txt::int;
    END IF;

    IF p_expected_answer_reset_at IS NOT NULL THEN
        v_eff_reset_at := p_expected_answer_reset_at;
    ELSE
        v_sig_reset_at_txt := NULLIF(btrim(COALESCE(v_signals ->> 'expected_answer_reset_at', '')), '');
        IF v_sig_reset_at_txt IS NOT NULL THEN
            BEGIN
                v_eff_reset_at := v_sig_reset_at_txt::timestamptz;
            EXCEPTION WHEN OTHERS THEN
                RAISE EXCEPTION 'Format expected_answer_reset_at pada sinyal tidak valid.' USING ERRCODE = '22023';
            END;
        END IF;
    END IF;

    v_eff_nonce := COALESCE(
        NULLIF(btrim(COALESCE(p_continuity_nonce, '')), ''),
        NULLIF(btrim(COALESCE(v_signals ->> 'continuity_nonce', '')), '')
    );

    -- Unconditional terminal check when answer delta present
    IF v_has_delta AND (v_ea.status <> 'IN_PROGRESS' OR COALESCE(v_vs.is_stopped, FALSE)) THEN
        RETURN jsonb_build_object(
            'recorded', FALSE,
            'error_code', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'attempt_id', p_attempt_id,
            'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
            'answers_preserved', TRUE,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    -- Unconditional OFFICIAL reset_count / answer_reset_at / nonce / lease guards for active SISWA writes & event mutations
    IF v_role = 'SISWA' AND v_ea.mode = 'OFFICIAL' AND v_ea.status = 'IN_PROGRESS' AND NOT COALESCE(v_vs.is_stopped, FALSE) THEN
        IF v_eff_reset_cnt IS NULL OR v_eff_reset_cnt <> COALESCE(v_ea.reset_count, 0) THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', CASE WHEN v_eff_reset_cnt IS NULL THEN 'RESET_GENERATION_REQUIRED' ELSE 'RESET_GENERATION_MISMATCH' END,
                'attempt_id', p_attempt_id,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        IF v_ea.answer_reset_at IS NOT NULL AND v_eff_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'STALE_BEFORE_RESET',
                'attempt_id', p_attempt_id,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answer_reset_at', v_ea.answer_reset_at,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        IF v_eff_nonce IS NOT NULL AND v_ea.continuity_nonce IS NOT NULL AND v_eff_nonce <> v_ea.continuity_nonce THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'CONTINUITY_NONCE_MISMATCH',
                'attempt_id', p_attempt_id,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        IF v_ea.active_writer_lease_epoch > 0 AND p_writer_lease_epoch IS NOT NULL AND p_writer_lease_epoch <> v_ea.active_writer_lease_epoch THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'WRITER_LEASE_MISMATCH',
                'attempt_id', p_attempt_id,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
    ELSIF v_eff_reset_cnt IS NOT NULL AND v_eff_reset_cnt <> COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object(
            'recorded', FALSE,
            'error_code', 'RESET_GENERATION_MISMATCH',
            'attempt_id', p_attempt_id,
            'reset_count', COALESCE(v_ea.reset_count, 0),
            'answers_preserved', TRUE,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    IF v_has_delta THEN
        IF COALESCE(v_vs.is_blocked, FALSE) THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'ATTEMPT_BLOCKED',
                'attempt_id', p_attempt_id,
                'is_blocked', TRUE,
                'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'EXAM_DEADLINE_EXPIRED',
                'attempt_id', p_attempt_id,
                'deadline_at', v_ea.deadline_at,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        v_merge_res := public._sl10_merge_answer_payload_v2(
            p_attempt_id,
            v_ea.paket_id,
            COALESCE(v_ea.reset_count, 0),
            p_final_answers,
            'VIOLATION_MERGE',
            p_operation_id
        );
        IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
                'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
                'invalid_question_ids', COALESCE(v_merge_res -> 'invalid_question_ids', '[]'::jsonb),
                'attempt_id', p_attempt_id,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
        v_merged := COALESCE((v_merge_res ->> 'upserted_count')::int, 0);
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) THEN
        v_verdict := 'ALREADY_FINALIZED';
        v_penalty := FALSE;
    ELSIF v_category = 'NON_CHEATING_SIGNAL'
       OR v_signal IN (
           'NETWORK_OFFLINE', 'NETWORK_RECONNECT', 'NETWORK_RECONNECT_BURST', 'NETWORK_SWITCH', 'WIFI_CELLULAR_SWITCH',
           'SCREEN_ROTATION', 'ORIENTATION_CHANGE', 'VIRTUAL_KEYBOARD', 'VISUAL_VIEWPORT_RESIZE',
           'ADDRESS_BAR_RESIZE', 'ACCESSIBILITY_TOOL', 'FONT_SCALE_CHANGE', 'IOS_NO_FULLSCREEN', 'PWA_STANDALONE_MODE'
       )
    THEN
        v_verdict := 'ACCEPTED_NO_PENALTY';
        v_penalty := FALSE;
        UPDATE public.violation_states SET last_heartbeat_at = v_now WHERE attempt_id = p_attempt_id;
    ELSIF v_category = 'DEVICE_INTEGRITY' THEN
        v_di_compromised :=
            public._sl10_jsonb_safe_bool(v_signals, 'root_detected')
            OR public._sl10_jsonb_safe_bool(v_signals, 'jailbreak_detected')
            OR public._sl10_jsonb_safe_bool(v_signals, 'developer_mode')
            OR public._sl10_jsonb_safe_bool(v_signals, 'usb_debugging')
            OR public._sl10_jsonb_safe_bool(v_signals, 'wireless_debugging')
            OR public._sl10_jsonb_safe_bool(v_signals, 'emulator_detected')
            OR public._sl10_jsonb_safe_bool(v_signals, 'hooking_framework')
            OR public._sl10_jsonb_safe_bool(v_signals, 'bootloader_unlocked')
            OR public._sl10_jsonb_safe_bool(v_signals, 'binary_tampered')
            OR public._sl10_jsonb_safe_bool(v_signals, 'tls_pin_failed')
            OR v_signal IN (
                'ROOT_DETECTED', 'JAILBREAK_DETECTED', 'USB_DEBUGGING_ACTIVE',
                'WIRELESS_DEBUGGING_ACTIVE', 'DEVELOPER_MODE_ACTIVE', 'EMULATOR_DETECTED',
                'HOOKING_FRAMEWORK_DETECTED', 'BOOTLOADER_UNLOCKED', 'BINARY_TAMPERED', 'TLS_PIN_FAILED'
            );

        -- F10: Unverified client hints NEVER auto-block OFFICIAL active attempts or fabricate strikes
        IF v_di_compromised AND v_trust <> 'SERVER_VERIFIED' THEN
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        ELSE
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        END IF;
    ELSIF v_category = 'SUPERVISED_RECOVERY' THEN
        v_verdict := 'ACCEPTED_NO_PENALTY';
        v_penalty := FALSE;
    ELSIF v_signal IN ('OFFLINE_AMBIGUOUS_FOCUS', 'VIEWPORT_RESIZE_AMBIGUOUS', 'SHORTCUT_DETERRENCE_TRIGGERED') THEN
        v_verdict := CASE WHEN v_signal = 'OFFLINE_AMBIGUOUS_FOCUS' THEN 'REVIEW_HOLD_RECOMMENDED' ELSE 'ACCEPTED_NO_PENALTY' END;
        v_penalty := FALSE;
    ELSE
        -- VIOLATION_SIGNAL
        IF v_ea.mode = 'PRACTICE' THEN
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        ELSIF COALESCE(v_vs.is_blocked, FALSE) THEN
            v_verdict := 'ALREADY_BLOCKED';
            v_penalty := FALSE;
        ELSIF v_ea.status = 'IN_PROGRESS' THEN
            SELECT * INTO v_inc
            FROM public.exam_violation_incidents i
            WHERE i.attempt_id = p_attempt_id AND i.status = 'PENDING'
            FOR UPDATE;

            IF NOT FOUND THEN
                v_grace := public._sl10_effective_grace_seconds(v_ea.id_siswa, p_attempt_id, v_now);
                INSERT INTO public.exam_violation_incidents (
                    attempt_id, reset_count, event_uuid, reason, source, status,
                    grace_seconds, opened_at, nominal_expires_at, release_margin_until
                ) VALUES (
                    p_attempt_id, COALESCE(v_ea.reset_count, 0), p_event_uuid, v_signal, 'INTEGRITY_EVENT', 'PENDING',
                    v_grace, v_now, v_now + make_interval(secs => v_grace), v_now + make_interval(secs => v_grace + 3)
                )
                RETURNING * INTO v_inc;

                UPDATE public.violation_states
                SET
                    active_incident_id                   = v_inc.id,
                    active_incident_reset_count          = v_inc.reset_count,
                    active_incident_expires_at           = v_inc.nominal_expires_at,
                    active_incident_release_margin_until = v_inc.release_margin_until,
                    pending_grace_until                  = v_inc.nominal_expires_at,
                    pending_reason                       = v_inc.reason,
                    last_violation_reason                = v_inc.reason,
                    last_heartbeat_at                    = v_now
                WHERE attempt_id = p_attempt_id
                RETURNING * INTO v_vs;
            END IF;

            v_verdict := 'GRACE_PENDING';
            v_penalty := FALSE;
        ELSE
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        END IF;
    END IF;

    INSERT INTO public.exam_integrity_events (
        event_uuid, attempt_id, session_id, id_siswa, event_category, signal_code,
        client_type, device_id, claimed_signals, server_verdict, trust_level,
        penalty_applied, violation_count_after, metadata, actor_user_id
    ) VALUES (
        p_event_uuid, p_attempt_id, v_session_uuid, v_ea.id_siswa, v_category, v_signal,
        v_client_type, v_device_id, v_signals, v_verdict, v_trust,
        v_penalty, COALESCE(v_vs.violation_count, 0),
        jsonb_build_object(
            'merged_answers', v_merged,
            'mode', v_ea.mode,
            'grace_until', v_vs.pending_grace_until,
            'incident_id', v_vs.active_incident_id,
            'unverified_client_hint', (v_di_compromised AND v_trust <> 'SERVER_VERIFIED')
        ),
        v_uid
    );

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL AND v_category IN ('VIOLATION_SIGNAL', 'SUPERVISED_RECOVERY') THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'INTEGRITY_EVENT_RECORDED', v_ea.sesi_id, v_ea.ruang_id, p_attempt_id,
            jsonb_build_object(
                'attempt_id', p_attempt_id,
                'id_siswa', v_ea.id_siswa,
                'event_uuid', p_event_uuid,
                'signal_code', v_signal,
                'server_verdict', v_verdict,
                'incident_id', v_vs.active_incident_id,
                'violation_count', COALESCE(v_vs.violation_count, 0)
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'recorded', TRUE,
        'idempotent_replay', FALSE,
        'event_uuid', p_event_uuid,
        'attempt_id', p_attempt_id,
        'event_category', v_category,
        'signal_code', v_signal,
        'server_verdict', v_verdict,
        'trust_level', v_trust,
        'penalty_applied', v_penalty,
        'violation_count', COALESCE(v_vs.violation_count, 0),
        'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
        'is_stopped', COALESCE(v_vs.is_stopped, FALSE),
        'incident_id', v_vs.active_incident_id,
        'pending_grace_until', v_vs.pending_grace_until,
        'answers_preserved', TRUE,
        'merged_answers', v_merged,
        'item_acks', COALESCE(v_merge_res -> 'item_acks', '[]'::jsonb),
        'reset_count', COALESCE(v_ea.reset_count, 0),
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB, INT, TIMESTAMPTZ, TEXT, UUID, BIGINT)
    TO authenticated;

DROP FUNCTION IF EXISTS public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID);

CREATE OR REPLACE FUNCTION public.rpc_reconcile_supervised_answers(
    p_attempt_id UUID,
    p_answers JSONB,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_recovery_grant_id UUID DEFAULT NULL,
    p_operation_id UUID DEFAULT NULL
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
    v_now            TIMESTAMPTZ := clock_timestamp();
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
        RAISE EXCEPTION 'Akses ditolak: staf (ADMIN/PENGAWAS) dilarang menyunting atau menyisipkan jawaban peserta.' USING ERRCODE = '42501';
    END IF;
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RAISE EXCEPTION 'Payload jawaban (p_answers) wajib berupa array JSON.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_sess
    FROM auth.sessions s
    WHERE s.id = v_sid AND s.user_id = v_uid AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > v_now
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi peserta tidak lagi aktif atau telah dialihkan.' USING ERRCODE = '42501';
    END IF;

    IF p_recovery_grant_id IS NOT NULL THEN
        SELECT g.old_session_id INTO v_grant.old_session_id FROM public.exam_recovery_grants g WHERE g.id = p_recovery_grant_id;
        IF v_grant.old_session_id IS NOT NULL THEN
            SELECT * INTO v_old_sess FROM auth.sessions s WHERE s.id = v_grant.old_session_id FOR SHARE;
        END IF;
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id;
    IF NOT FOUND OR v_ea.id_siswa IS DISTINCT FROM public.current_student_id() THEN
        RAISE EXCEPTION 'Akses ditolak untuk rekonsiliasi jawaban.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at) VALUES (p_attempt_id, clock_timestamp()) ON CONFLICT (attempt_id) DO NOTHING;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    IF v_ea.status <> 'IN_PROGRESS' OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'reason', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', COALESCE(v_vs.is_blocked, FALSE),
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF COALESCE(v_vs.is_blocked, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'ATTEMPT_BLOCKED', 'reason', 'ATTEMPT_BLOCKED',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', TRUE,
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL' AND v_vs.pending_grace_until IS NOT NULL THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'GRACE_VERIFICATION_PENDING', 'reason', 'GRACE_VERIFICATION_PENDING',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', FALSE,
            'pending_grace_until', v_vs.pending_grace_until, 'answer_reset_at', v_ea.answer_reset_at,
            'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'EXAM_DEADLINE_EXPIRED', 'reason', 'EXAM_DEADLINE_EXPIRED',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'deadline_at', v_ea.deadline_at, 'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    -- F03: Exact generation match required on OFFICIAL (zero included), exact answer_reset_at
    IF v_ea.mode = 'OFFICIAL' AND p_expected_reset_count IS NULL THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'RESET_GENERATION_REQUIRED', 'reason', 'RESET_GENERATION_REQUIRED',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF p_expected_reset_count IS NOT NULL AND p_expected_reset_count IS DISTINCT FROM COALESCE(v_ea.reset_count, 0) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'RESET_GENERATION_MISMATCH', 'reason', 'RESET_GENERATION_MISMATCH',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF v_ea.answer_reset_at IS NOT NULL AND p_expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE, 'error_code', 'STALE_BEFORE_RESET', 'reason', 'STALE_BEFORE_RESET',
            'attempt_id', p_attempt_id, 'status', v_ea.status, 'is_blocked', FALSE,
            'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    IF p_recovery_grant_id IS NULL THEN
        IF v_req_nonce IS NULL OR v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
            RETURN jsonb_build_object(
                'reconciled', FALSE, 'error_code', 'CONTINUITY_NONCE_MISMATCH', 'reason', 'CONTINUITY_NONCE_MISMATCH',
                'attempt_id', p_attempt_id, 'is_blocked', FALSE,
                'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
            );
        END IF;
    ELSE
        SELECT * INTO v_grant FROM public.exam_recovery_grants g WHERE g.id = p_recovery_grant_id FOR UPDATE;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_GRANT_INVALID', 'reason', 'RECOVERY_GRANT_INVALID', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_grant.attempt_id IS DISTINCT FROM p_attempt_id THEN
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'CROSS_ATTEMPT_GRANT_FORBIDDEN', 'reason', 'CROSS_ATTEMPT_GRANT_FORBIDDEN', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_grant.student_user_id IS DISTINCT FROM v_uid OR v_grant.new_session_id IS DISTINCT FROM v_sid OR v_grant.old_session_id = v_sid THEN
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_SESSION_MISMATCH', 'reason', 'RECOVERY_SESSION_MISMATCH', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_old_sess.id IS NOT NULL AND v_old_sess.status = 'ACTIVE' AND v_old_sess.fenced_at IS NULL THEN
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_SESSION_MISMATCH', 'reason', 'RECOVERY_SESSION_MISMATCH', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_grant.expected_reset_count IS DISTINCT FROM COALESCE(v_ea.reset_count, 0) OR v_grant.expected_answer_reset_at IS DISTINCT FROM v_ea.answer_reset_at THEN
            IF v_grant.status = 'ISSUED' THEN
                UPDATE public.exam_recovery_grants SET status = 'REVOKED', revoked_at = v_now WHERE id = v_grant.id;
            END IF;
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_GRANT_STALE_RESET', 'reason', 'RECOVERY_GRANT_STALE_RESET', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_now > v_grant.expires_at OR v_grant.status IN ('EXPIRED', 'REVOKED') THEN
            IF v_grant.status = 'ISSUED' AND v_now > v_grant.expires_at THEN
                UPDATE public.exam_recovery_grants SET status = 'EXPIRED' WHERE id = v_grant.id;
            END IF;
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_GRANT_EXPIRED', 'reason', 'RECOVERY_GRANT_EXPIRED', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_req_nonce IS NULL OR v_req_nonce !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
            RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'INVALID_CONTINUITY_NONCE', 'reason', 'INVALID_CONTINUITY_NONCE', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
        END IF;
        IF v_grant.status = 'ISSUED' THEN
            v_consume_grant := TRUE;
        ELSIF v_grant.status = 'CONSUMED' THEN
            IF v_grant.rotated_to_nonce IS NOT DISTINCT FROM v_req_nonce AND v_ea.continuity_nonce IS NOT DISTINCT FROM v_req_nonce THEN
                v_grant_replayed := TRUE;
            ELSE
                RETURN jsonb_build_object('reconciled', FALSE, 'error_code', 'RECOVERY_GRANT_ALREADY_CONSUMED', 'reason', 'RECOVERY_GRANT_ALREADY_CONSUMED', 'attempt_id', p_attempt_id, 'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now);
            END IF;
        END IF;
    END IF;

    v_merge_res := public._sl10_merge_answer_payload_v2(
        p_attempt_id, v_ea.paket_id, COALESCE(v_ea.reset_count, 0), p_answers, 'BEACON_FLUSH', p_operation_id
    );
    v_replays := COALESCE((v_merge_res ->> 'idempotent_replays')::int, 0);
    v_stale := COALESCE((v_merge_res ->> 'stale_rejected')::int, 0);

    IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
        RETURN jsonb_build_object(
            'reconciled', FALSE,
            'error_code', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
            'reason', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
            'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
            'invalid_question_ids', COALESCE(v_merge_res -> 'invalid_question_ids', '[]'::jsonb),
            'attempt_id', p_attempt_id,
            'upserted_count', 0, 'idempotent_replays', v_replays, 'stale_rejected', v_stale,
            'is_blocked', FALSE, 'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
        );
    END IF;

    v_merged := COALESCE((v_merge_res ->> 'upserted_count')::int, 0);

    IF v_consume_grant THEN
        UPDATE public.exam_attempts SET continuity_nonce = v_req_nonce WHERE id = p_attempt_id RETURNING * INTO v_ea;
        UPDATE public.exam_recovery_grants SET status = 'CONSUMED', consumed_at = v_now, rotated_to_nonce = v_req_nonce
        WHERE id = v_grant.id AND status = 'ISSUED' RETURNING * INTO v_grant;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Hibah pemulihan ujian gagal dikonsumsi secara atomik.' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    SELECT COALESCE(max(revision), 0) INTO v_max_rev FROM public.exam_answers WHERE attempt_id = p_attempt_id;
    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    INSERT INTO public.activity_logs (
        attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id, aktivitas, keterangan, actor_user_id
    ) VALUES (
        p_attempt_id, v_ea.sesi_id, v_ea.paket_id, v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(NULLIF(btrim(v_student.kelas), ''), '-'),
        v_ea.ruang_id, 'SUPERVISED_ANSWER_RECONCILE',
        format('Rekonsiliasi jawaban terkontrol (%s diperbarui, %s replay, %s usang ditolak, grant=%s, consumed=%s, grant_replay=%s)',
            v_merged, v_replays, v_stale, COALESCE(p_recovery_grant_id::text, '-'), v_consume_grant, v_grant_replayed),
        v_uid
    );

    RETURN jsonb_build_object(
        'reconciled', TRUE, 'attempt_id', p_attempt_id,
        'upserted_count', v_merged, 'idempotent_replays', v_replays, 'stale_rejected', v_stale,
        'highest_revision', v_max_rev,
        'item_acks', COALESCE(v_merge_res -> 'item_acks', '[]'::jsonb),
        'accepted_items', COALESCE(v_merge_res -> 'accepted_items', '[]'::jsonb),
        'replayed_items', COALESCE(v_merge_res -> 'replayed_items', '[]'::jsonb),
        'stale_items', COALESCE(v_merge_res -> 'stale_items', '[]'::jsonb),
        'grant_consumed', v_consume_grant, 'grant_replayed', v_grant_replayed,
        'continuity_nonce', v_ea.continuity_nonce,
        'answer_reset_at', v_ea.answer_reset_at, 'reset_count', COALESCE(v_ea.reset_count, 0), 'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID, UUID)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID, UUID)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_stop_participant_attempt(
    p_attempt_id UUID,
    p_reason TEXT DEFAULT 'DIHENTIKAN_PENGAWAS'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea         public.exam_attempts%ROWTYPE;
    v_vs         public.violation_states%ROWTYPE;
    v_res        public.exam_results%ROWTYPE;
    v_student    public.students%ROWTYPE;
    v_actor_role TEXT;
    v_now        TIMESTAMPTZ;
    v_reason     TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'Dihentikan oleh pengawas/admin');
    v_grade_out  JSONB;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT (public.is_admin() OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak untuk menghentikan peserta ini' USING ERRCODE = '42501';
    END IF;

    v_actor_role := COALESCE(public.current_app_role(), 'SYSTEM');

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.violation_states (attempt_id) VALUES (p_attempt_id) ON CONFLICT (attempt_id) DO NOTHING;
    SELECT * INTO v_vs FROM public.violation_states WHERE attempt_id = p_attempt_id FOR UPDATE;
    v_now := clock_timestamp();

    SELECT * INTO v_res FROM public.exam_results WHERE attempt_id = p_attempt_id AND archived_at IS NULL LIMIT 1;

    -- F22: Handle terminal or NOT_STARTED BEFORE mutating violation_states or violation_logs
    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) OR v_res.id IS NOT NULL THEN
        v_grade_out := public._grade_and_finalize_attempt(
            p_attempt_id,
            CASE WHEN v_ea.status = 'STOPPED' OR COALESCE(v_vs.is_stopped, FALSE) THEN 'DIBERHENTIKAN' ELSE 'SELESAI' END,
            v_ea.status,
            'IDEMPOTENT_STOP_ALREADY_FINALIZED'
        );
        RETURN v_grade_out || jsonb_build_object(
            'already_finalized', TRUE,
            'stopped', (v_ea.status = 'STOPPED' OR COALESCE(v_vs.is_stopped, FALSE)),
            'attempt_status', v_ea.status,
            'server_now', v_now
        );
    END IF;

    IF v_ea.status = 'NOT_STARTED' THEN
        RETURN jsonb_build_object(
            'stopped', FALSE,
            'error_code', 'NOT_STARTED',
            'attempt_id', p_attempt_id,
            'status', v_ea.status,
            'server_now', v_now
        );
    END IF;

    UPDATE public.exam_violation_incidents
    SET status = 'CANCELLED_TERMINAL', resolved_at = v_now
    WHERE attempt_id = p_attempt_id AND status = 'PENDING';

    PERFORM public._sl10_clear_all_unlock_credentials(p_attempt_id, 'INVALIDATED', v_now);

    UPDATE public.violation_states
    SET
        pending_grace_until                  = NULL,
        pending_reason                       = NULL,
        active_incident_id                   = NULL,
        active_incident_expires_at           = NULL,
        active_incident_release_margin_until = NULL,
        is_blocked                           = TRUE,
        is_stopped                           = TRUE,
        last_violation_reason                = v_reason
    WHERE attempt_id = p_attempt_id;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;

    INSERT INTO public.violation_logs (
        id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id,
        jenis, tingkat, keterangan, tindakan, actor_role, actor_user_id
    ) VALUES (
        'PLG-' || replace(gen_random_uuid()::text, '-', ''), p_attempt_id, v_ea.sesi_id, v_ea.paket_id,
        v_ea.id_siswa, COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
        CASE WHEN v_actor_role = 'ADMIN' THEN 'STOP_ADMIN' ELSE 'STOP_PENGAWAS' END,
        'DIHENTIKAN', v_reason, 'DIHENTIKAN_MANUAL', v_actor_role, (SELECT auth.uid())
    );

    v_grade_out := public._grade_and_finalize_attempt(p_attempt_id, 'DIBERHENTIKAN', 'STOPPED', 'MANUAL_STOP_' || v_actor_role);

    IF v_ea.sesi_id IS NOT NULL AND v_ea.ruang_id IS NOT NULL THEN
        PERFORM public._sl10_emit_realtime_delta(
            'exam_session:' || v_ea.sesi_id || ':' || v_ea.ruang_id,
            'ATTEMPT_STOPPED', v_ea.sesi_id, v_ea.ruang_id, p_attempt_id,
            jsonb_build_object('attempt_id', p_attempt_id, 'id_siswa', v_ea.id_siswa, 'status', 'STOPPED')
        );
    END IF;

    RETURN v_grade_out || jsonb_build_object('already_finalized', FALSE, 'stopped', TRUE);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_stop_participant_attempt(UUID, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_stop_participant_attempt(UUID, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_reset_participant_attempt(
    p_attempt_id UUID,
    p_reason TEXT DEFAULT 'RESET_PENGAWAS',
    p_allow_reset_completed BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea         public.exam_attempts%ROWTYPE;
    v_res        public.exam_results%ROWTYPE;
    v_student    public.students%ROWTYPE;
    v_now        TIMESTAMPTZ;
    v_actor_role TEXT;
    v_reason     TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'Reset bersih peserta');
    v_del_count  INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT (public.is_admin() OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak untuk mereset peserta ini' USING ERRCODE = '42501';
    END IF;

    v_actor_role := COALESCE(public.current_app_role(), 'SYSTEM');

    SELECT * INTO v_ea FROM public.exam_attempts WHERE id = p_attempt_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_res FROM public.exam_results WHERE attempt_id = p_attempt_id AND archived_at IS NULL FOR UPDATE;
    v_now := clock_timestamp();

    IF FOUND AND v_res.status = 'SELESAI' THEN
        IF NOT (public.is_admin() AND COALESCE(p_allow_reset_completed, FALSE)) THEN
            RAISE EXCEPTION 'Peserta sudah berstatus SELESAI; hanya Admin dengan konfirmasi reset eksplisit yang dapat mereset hasil selesai'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;

    INSERT INTO public.violation_logs (
        id_pelanggaran, attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id,
        jenis, tingkat, keterangan, tindakan, actor_role, actor_user_id
    ) VALUES (
        'PLG-' || replace(gen_random_uuid()::text, '-', ''), p_attempt_id, v_ea.sesi_id, v_ea.paket_id,
        v_ea.id_siswa, COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
        CASE WHEN v_actor_role = 'ADMIN' THEN 'RESET_ADMIN' ELSE 'RESET_PENGAWAS' END,
        'RESET',
        v_reason || COALESCE(' (sebelumnya ' || v_res.status || ', nilai=' || v_res.nilai || ')', ''),
        'RESET_BERSIH_PRESERVE_LOG', v_actor_role, (SELECT auth.uid())
    );

    UPDATE public.exam_violation_incidents
    SET status = 'CANCELLED_RESET', resolved_at = v_now
    WHERE attempt_id = p_attempt_id AND status = 'PENDING';

    DELETE FROM public.exam_results WHERE attempt_id = p_attempt_id;
    DELETE FROM public.exam_answer_operations WHERE attempt_id = p_attempt_id;
    DELETE FROM public.exam_answers WHERE attempt_id = p_attempt_id;
    GET DIAGNOSTICS v_del_count = ROW_COUNT;

    INSERT INTO public.violation_states (attempt_id) VALUES (p_attempt_id) ON CONFLICT (attempt_id) DO NOTHING;
    PERFORM public._sl10_clear_all_unlock_credentials(p_attempt_id, 'CANCELLED', v_now);

    UPDATE public.violation_states
    SET
        violation_count                      = 0,
        violation_tokens_used                = 0,
        reentry_tokens_used                  = 0,
        pending_grace_until                  = NULL,
        pending_reason                       = NULL,
        active_incident_id                   = NULL,
        active_incident_reset_count          = 0,
        active_incident_expires_at           = NULL,
        active_incident_release_margin_until = NULL,
        is_blocked                           = FALSE,
        is_stopped                           = FALSE,
        last_violation_reason                = NULL
    WHERE attempt_id = p_attempt_id;

    UPDATE public.exam_attempts
    SET
        status                     = 'NOT_STARTED',
        first_login_at             = NULL,
        started_at                 = NULL,
        deadline_at                = NULL,
        submitted_at               = NULL,
        reset_count                = reset_count + 1,
        answer_reset_at            = v_now,
        continuity_nonce           = gen_random_uuid()::text,
        question_seed              = gen_random_uuid()::text,
        active_writer_lease_epoch  = 0,
        active_writer_session_id   = NULL,
        active_writer_tab_id       = NULL,
        writer_lease_expires_at    = NULL,
        bound_device_id            = NULL,
        participant_watermark_code = 'MK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))
    WHERE id = p_attempt_id
    RETURNING * INTO v_ea;

    INSERT INTO public.activity_logs (
        attempt_id, sesi_id, paket_id, id_siswa, nama, kelas, ruang_id, aktivitas, keterangan, actor_user_id
    ) VALUES (
        p_attempt_id, v_ea.sesi_id, v_ea.paket_id, v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa), COALESCE(v_student.kelas, '-'), v_ea.ruang_id,
        'RESET_BERSIH', v_reason || ' (reset_count=' || v_ea.reset_count || ', answers_cleared=' || v_del_count || ')',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'reset', TRUE,
        'attempt_id', p_attempt_id,
        'reset_count', v_ea.reset_count,
        'answer_reset_at', v_ea.answer_reset_at,
        'answers_cleared', v_del_count,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_reset_participant_attempt(UUID, TEXT, BOOLEAN)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_reset_participant_attempt(UUID, TEXT, BOOLEAN) TO authenticated;

-- ============================================================================
-- 4. Canonical Lock Ordering (F09) & Concurrent Login Realtime (#004)
-- ============================================================================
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
    v_target_session_id   UUID;
    v_revoke_all          BOOLEAN := FALSE;
    v_revoked_count       INT := 0;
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
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' OR v_caller_sess.app_role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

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

        IF v_caller_ur.role = 'ADMIN' AND v_caller_sess.app_role = 'ADMIN' THEN
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'session_id', s.id,
                'user_id', s.user_id,
                'app_role', s.app_role,
                'client_type', s.client_type,
                'device_id', s.device_id,
                'device_label', s.device_label,
                'ip_address', s.ip_address,
                'status', s.status,
                'created_at', s.created_at,
                'last_seen_at', s.last_seen_at,
                'expires_at', s.expires_at,
                'account_env', s.account_env
            ) ORDER BY s.created_at DESC), '[]'::jsonb)
            INTO v_sessions_json
            FROM auth.sessions s
            WHERE s.status = 'ACTIVE' AND s.expires_at > v_now;
        ELSIF v_caller_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'PENGAWAS' THEN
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

        v_transfer_row := NULL;
        IF v_app_role = 'SISWA' THEN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_user_id::text));
        END IF;
        v_now := clock_timestamp();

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

        -- Cleanly expire timed-out ACTIVE rows before checking student uniqueness
        UPDATE auth.sessions
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED', updated_at = v_now
        WHERE user_id = v_user_id AND status = 'ACTIVE' AND expires_at <= v_now;

        UPDATE auth.refresh_tokens rt
        SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'SESSION_TTL_EXPIRED'
        WHERE rt.user_id = v_user_id AND rt.status = 'ACTIVE' AND (rt.expires_at <= v_now OR EXISTS (
            SELECT 1 FROM auth.sessions s WHERE s.id = rt.session_id AND s.status <> 'ACTIVE'
        ));

        -- SAS is enforced strictly for SISWA only; ADMIN/GURU/PENGAWAS permit concurrent independent sessions
        IF v_app_role = 'SISWA' THEN
            SELECT * INTO v_active_sess
            FROM auth.sessions s
            WHERE s.user_id = v_user_id AND s.app_role = 'SISWA' AND s.status = 'ACTIVE' AND s.expires_at > v_now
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
                SELECT * INTO v_stu_row FROM public.students st WHERE st.auth_user_id = v_user_id AND st.status = 'AKTIF' LIMIT 1;
                IF v_stu_row.id IS NOT NULL THEN
                    INSERT INTO public.realtime_event_outbox (
                        channel_name, event_name, sesi_id, ruang_id, attempt_id, payload
                    )
                    SELECT
                        'exam_session:' || ep.sesi_id || ':' || ep.ruang_id,
                        'CONCURRENT_LOGIN_REJECTED',
                        ep.sesi_id,
                        ep.ruang_id,
                        (
                            SELECT ea.id
                            FROM public.exam_attempts ea
                            WHERE ea.sesi_id = ep.sesi_id
                              AND ea.id_siswa = v_stu_row.id_siswa
                              AND ea.mode = 'OFFICIAL'
                            ORDER BY ea.created_at DESC
                            LIMIT 1
                        ),
                        jsonb_build_object(
                            'event_type', 'CONCURRENT_LOGIN_REJECTED',
                            'id_siswa', v_stu_row.id_siswa,
                            'sesi_id', ep.sesi_id,
                            'ruang_id', ep.ruang_id,
                            'client_type', v_client_type,
                            'active_client_type', v_active_sess.client_type,
                            'detected_at', v_now
                        )
                    FROM public.exam_participants ep
                    WHERE ep.id_siswa = v_stu_row.id_siswa
                      AND ep.status = 'AKTIF'
                      AND ep.archived_at IS NULL
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.realtime_event_outbox ro
                          WHERE ro.channel_name = 'exam_session:' || ep.sesi_id || ':' || ep.ruang_id
                            AND ro.event_name = 'CONCURRENT_LOGIN_REJECTED'
                            AND (ro.payload ->> 'id_siswa') = v_stu_row.id_siswa
                            AND ro.created_at > v_now - interval '15 seconds'
                      );
                END IF;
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
        ELSIF v_ticket_hash IS NOT NULL THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
        END IF;

        v_session_id := gen_random_uuid();
        v_family_id  := gen_random_uuid();

        BEGIN
            INSERT INTO auth.sessions (
                id, user_id, session_family_id, session_version, account_env, app_role,
                client_type, device_id, device_label, ip_address, status,
                last_reauth_at, last_seen_at, expires_at
            ) VALUES (
                v_session_id, v_user_id, v_family_id, 1, v_user_row.account_env, v_app_role,
                v_client_type, v_device_id, v_device_label, v_ip_address, 'ACTIVE',
                v_now, v_now, v_now + make_interval(secs => v_ttl_sec)
            );
        EXCEPTION WHEN unique_violation THEN
            RETURN jsonb_build_object('acquired', FALSE, 'code', 'ACTIVE_SESSION_EXISTS');
        END;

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
        v_now := clock_timestamp();
        SELECT * INTO v_user_row FROM auth.users WHERE id = v_user_id FOR UPDATE;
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
        WHERE session_id = v_active_sess.id
          AND status IN ('ACTIVE', 'ROTATED');

        IF v_active_sess.app_role = 'SISWA' THEN
            UPDATE auth.users
            SET auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_active_sess.user_id;
        END IF;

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

        IF v_caller_ur.role = 'SISWA' THEN
            PERFORM 1 FROM public.students s WHERE s.auth_user_id = v_caller_user_id AND s.status = 'AKTIF' AND s.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
        ELSIF v_caller_ur.role IN ('GURU', 'PENGAWAS') THEN
            SELECT * INTO v_proc_check FROM public.proctors p WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED' FOR SHARE;
            IF NOT FOUND
               OR (v_caller_sess.app_role = 'GURU' AND NOT v_proc_check.is_teacher)
               OR (v_caller_sess.app_role = 'PENGAWAS' AND NOT v_proc_check.is_proctor) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;
        END IF;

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

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_caller_user_id::text));
        v_now := clock_timestamp();

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
        IF NOT FOUND OR v_user_row.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        SELECT * INTO v_caller_ur
        FROM public.user_roles ur
        WHERE ur.user_id = v_caller_user_id AND ur.active = TRUE
        FOR SHARE;

        IF NOT FOUND OR v_caller_ur.must_change_password = TRUE OR v_caller_ur.role NOT IN ('GURU', 'PENGAWAS') THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN');
        END IF;

        SELECT * INTO v_proc_row
        FROM public.proctors p
        WHERE p.auth_user_id = v_caller_user_id AND p.status = 'AKTIF' AND p.credential_state <> 'LOCKED'
        FOR SHARE;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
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

        IF (v_target_role = 'GURU' AND NOT v_proc_row.is_teacher)
           OR (v_target_role = 'PENGAWAS' AND NOT v_proc_row.is_proctor) THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'STAFF_CAPABILITY_DENIED');
        END IF;

        UPDATE auth.sessions
        SET app_role = v_target_role, session_version = session_version + 1, updated_at = v_now
        WHERE id = v_caller_sess.id
        RETURNING * INTO v_caller_sess;

        SELECT * INTO v_user_row FROM auth.users WHERE id = v_caller_user_id;

        INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
        VALUES (v_proc_row.nama, 'STAFF_ROLE_SWITCH', 'Staf ' || v_proc_row.id_pengawas || ' beralih mode peran pada sesi ' || v_caller_sess.id::text || ': ' || v_target_role, v_caller_user_id);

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
            v_target_session_id := NULLIF(btrim(COALESCE(p_payload->>'target_session_id', '')), '')::uuid;
            v_revoke_all        := COALESCE((p_payload->>'revoke_all')::boolean, FALSE);
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reason            := btrim(COALESCE(p_payload->>'reason', 'ADMIN_REVOKED_SESSION'));
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;
            v_active_sess       := NULL;
            v_revoked_count     := 0;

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
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' OR v_caller_sess.app_role <> 'ADMIN' THEN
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
            v_now := clock_timestamp();
            PERFORM 1 FROM auth.users WHERE id = v_target_user_id FOR UPDATE;
            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id LIMIT 1;

            IF v_target_session_id IS NOT NULL AND NOT v_revoke_all THEN
                SELECT * INTO v_active_sess
                FROM auth.sessions s
                WHERE s.id = v_target_session_id AND s.user_id = v_target_user_id
                FOR UPDATE;

                IF NOT FOUND THEN
                    IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash); END IF;
                    RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_SESSION_NOT_FOUND');
                END IF;

                UPDATE auth.sessions
                SET
                    status = CASE WHEN status = 'ACTIVE' THEN 'REVOKED' ELSE status END,
                    fenced_at = COALESCE(fenced_at, v_now),
                    revoked_at = COALESCE(revoked_at, v_now),
                    revoked_reason = COALESCE(revoked_reason, v_reason),
                    updated_at = v_now
                WHERE id = v_active_sess.id AND status = 'ACTIVE';
                GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = COALESCE(revoked_reason, v_reason)
                WHERE session_id = v_active_sess.id AND status IN ('ACTIVE', 'ROTATED');

                IF v_active_sess.app_role = 'SISWA' THEN
                    UPDATE auth.users
                    SET auth_version = auth_version + 1, updated_at = v_now
                    WHERE id = v_target_user_id
                    RETURNING auth_version INTO v_auth_ver;
                ELSE
                    SELECT au.auth_version INTO v_auth_ver FROM auth.users au WHERE au.id = v_target_user_id;
                END IF;
            ELSE
                SELECT * INTO v_active_sess
                FROM auth.sessions s
                WHERE s.user_id = v_target_user_id AND s.status = 'ACTIVE'
                ORDER BY s.created_at DESC
                LIMIT 1
                FOR UPDATE;

                UPDATE auth.sessions
                SET
                    status = 'REVOKED',
                    fenced_at = v_now,
                    revoked_at = v_now,
                    revoked_reason = v_reason,
                    updated_at = v_now
                WHERE user_id = v_target_user_id AND status = 'ACTIVE';
                GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = v_now, revoked_reason = v_reason
                WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

                UPDATE auth.users
                SET auth_version = auth_version + 1, updated_at = v_now
                WHERE id = v_target_user_id
                RETURNING auth_version INTO v_auth_ver;

                IF v_target_ur.role = 'ADMIN' THEN
                    INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                    VALUES (v_target_user_id, 'ADMIN', 'ADMIN_SESSION_REVOKED', v_auth_ver, v_caller_user_id);
                END IF;
            END IF;

            INSERT INTO auth.session_audit_logs (
                event_type, user_id, session_id, session_family_id, actor_user_id, reason, metadata
            ) VALUES (
                'ADMIN_REVOKE_SESSION', v_target_user_id, v_active_sess.id, v_active_sess.session_family_id, v_caller_user_id, v_reason,
                jsonb_build_object('target_session_id', v_target_session_id, 'revoke_all', v_revoke_all, 'revoked_count', v_revoked_count)
            );

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text), 'ADMIN_REVOKE_SESSION', v_reason, v_caller_user_id);

            v_safe_out := jsonb_build_object(
                'revoked', TRUE,
                'revokedSessionId', v_active_sess.id,
                'revokedCount', v_revoked_count,
                'authVersion', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'REVOKE_SESSION', v_idem_key_hash, v_req_fp_hash, 200, v_safe_out);

            RETURN jsonb_build_object('ok', TRUE, 'revoked_session_id', v_active_sess.id, 'revoked_count', v_revoked_count, 'auth_version', v_auth_ver);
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
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS', 'GURU') OR v_caller_sess.app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;
            IF v_caller_sess.app_role = 'ADMIN' AND v_caller_ur.role <> 'ADMIN' THEN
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

            IF v_target_ur.role <> 'SISWA' THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'AUTHORIZE_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
            END IF;

            IF v_caller_sess.app_role = 'PENGAWAS' THEN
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
            v_now := clock_timestamp();
            PERFORM 1 FROM auth.users WHERE id = v_target_user_id FOR UPDATE;

            SELECT * INTO v_active_sess
            FROM auth.sessions s
            WHERE s.user_id = v_target_user_id AND s.status = 'ACTIVE'
            ORDER BY s.id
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
            IF NOT FOUND OR v_caller_ur.role NOT IN ('ADMIN', 'PENGAWAS', 'GURU') OR v_caller_sess.app_role NOT IN ('ADMIN', 'PENGAWAS') THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_FORBIDDEN_ROLE');
            END IF;
            IF v_caller_sess.app_role = 'ADMIN' AND v_caller_ur.role <> 'ADMIN' THEN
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

            IF v_target_ur.role <> 'SISWA' THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'CANCEL_TRANSFER', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TRANSFER_ONLY_FOR_STUDENT');
            END IF;

            IF v_caller_sess.app_role = 'PENGAWAS' THEN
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

REVOKE ALL ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_session_lifecycle(TEXT, JSONB) TO mas_app_runtime;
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

    -- Canonical F09 lock hierarchy: advisory(uid) -> auth.users FOR UPDATE -> user_roles -> sessions -> refresh_tokens
    PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_tok.user_id::text));
    v_now := clock_timestamp();

    SELECT * INTO v_user FROM auth.users WHERE id = v_tok.user_id FOR UPDATE;
    SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_tok.user_id AND active = TRUE FOR SHARE;
    SELECT * INTO v_sess FROM auth.sessions WHERE id = v_tok.session_id FOR UPDATE;
    SELECT * INTO v_tok FROM auth.refresh_tokens WHERE id = v_tok.id FOR UPDATE;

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
        IF v_sess.app_role = 'GURU' AND v_is_teacher THEN
            v_eff_role := 'GURU';
        ELSIF v_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
            v_eff_role := 'PENGAWAS';
        ELSE
            v_eff_role := v_ur.role;
            IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
                v_eff_role := 'GURU';
            END IF;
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

    -- Case A: Happy path - token is ACTIVE
    IF v_tok.status = 'ACTIVE' THEN
        IF v_tok.expires_at <= v_now THEN
            UPDATE auth.refresh_tokens SET status = 'EXPIRED', revoked_at = v_now, revoked_reason = 'REFRESH_TTL_EXPIRED' WHERE id = v_tok.id;
            RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
        END IF;

        IF v_req_device IS NOT NULL AND v_req_device <> v_sess.device_id THEN
            UPDATE auth.refresh_tokens SET status = 'REPLAY_REVOKED', revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY' WHERE session_family_id = v_tok.session_family_id AND status IN ('ACTIVE', 'ROTATED');
            UPDATE auth.sessions SET status = 'REPLAY_REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'REFRESH_DEVICE_MISMATCH_REPLAY', updated_at = v_now WHERE id = v_sess.id;
            IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
                UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
            END IF;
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

        IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
            UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
        END IF;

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

        IF v_sess.app_role = 'SISWA' OR v_ur.role = 'SISWA' THEN
            UPDATE auth.users SET auth_version = auth_version + 1, updated_at = v_now WHERE id = v_user.id;
        END IF;

        INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, ip_address, reason)
        VALUES ('REFRESH_REPLAY_FAMILY_REVOKED', v_user.id, v_sess.id, v_sess.session_family_id, v_req_device, p_ip_address, 'REVOKED_TOKEN_REPLAY');

        RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_REPLAY_DETECTED', 'family_revoked', TRUE);
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'code', 'REFRESH_TOKEN_EXPIRED');
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_refresh_rotate(TEXT, TEXT, TEXT, TEXT, TEXT, INT, INT) TO mas_app_runtime;
CREATE OR REPLACE FUNCTION auth.rpc_internal_verify_session_and_credentials(
    p_action TEXT,
    p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action             TEXT := upper(btrim(COALESCE(p_action, 'VALIDATE_SESSION')));
    v_now                TIMESTAMPTZ := now();
    v_user_id            UUID;
    v_session_id         UUID;
    v_caller_user_id     UUID;
    v_caller_session_id  UUID;
    v_target_user_id     UUID;
    v_auth_ver           BIGINT;
    v_sess_ver           INT;
    v_expected_env       TEXT;
    v_lock_mutation      BOOLEAN;
    v_sess               auth.sessions%ROWTYPE;
    v_caller_sess        auth.sessions%ROWTYPE;
    v_user               auth.users%ROWTYPE;
    v_ur                 public.user_roles%ROWTYPE;
    v_caller_ur          public.user_roles%ROWTYPE;
    v_target_ur          public.user_roles%ROWTYPE;
    v_stu                public.students%ROWTYPE;
    v_proc               public.proctors%ROWTYPE;
    v_display_name       TEXT := NULL;
    v_cred_state         TEXT := 'ACTIVE';
    v_is_teacher         BOOLEAN := FALSE;
    v_is_proctor         BOOLEAN := FALSE;
    v_mapel              TEXT[] := '{}'::text[];
    v_eff_role           TEXT;
    v_reauth_win_sec     INT;
    v_reauth_server_ok   BOOLEAN;
    v_expected_auth_ver  BIGINT;
    v_idem_claimed       BOOLEAN := FALSE;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: verifikasi sesi/kredensial internal hanya untuk backend.' USING ERRCODE = '42501';
    END IF;

    IF v_action = 'VALIDATE_SESSION' THEN
        v_user_id       := (p_payload->>'user_id')::uuid;
        v_session_id    := (p_payload->>'session_id')::uuid;
        v_auth_ver      := (p_payload->>'auth_version')::bigint;
        v_sess_ver      := (p_payload->>'session_version')::int;
        v_expected_env  := NULLIF(upper(btrim(COALESCE(p_payload->>'account_env', ''))), '');
        v_lock_mutation := COALESCE((p_payload->>'lock_for_mutation')::boolean, FALSE);

        IF v_lock_mutation THEN
            SELECT * INTO v_sess FROM auth.sessions WHERE id = v_session_id AND user_id = v_user_id FOR SHARE;
            SELECT * INTO v_user FROM auth.users WHERE id = v_user_id FOR SHARE;
        ELSE
            SELECT * INTO v_sess FROM auth.sessions WHERE id = v_session_id AND user_id = v_user_id;
            SELECT * INTO v_user FROM auth.users WHERE id = v_user_id;
        END IF;

        IF v_sess.id IS NULL THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;
        IF v_sess.fenced_at IS NOT NULL OR v_sess.status IN ('REVOKED', 'LOGGED_OUT', 'TRANSFERRED_FENCED', 'REPLAY_REVOKED') THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED');
        END IF;
        IF v_sess.status = 'EXPIRED' OR v_sess.expires_at <= v_now THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_EXPIRED');
        END IF;
        IF v_sess.session_version <> v_sess_ver THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'SESSION_VERSION_STALE');
        END IF;
        IF v_user.id IS NULL OR v_user.disabled_at IS NOT NULL THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;
        IF v_user.auth_version <> v_auth_ver THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'AUTH_VERSION_STALE');
        END IF;
        IF v_expected_env IS NOT NULL AND (v_user.account_env <> v_expected_env OR v_sess.account_env <> v_expected_env) THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ENV_SCOPE_MISMATCH');
        END IF;

        SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_user_id AND active = TRUE LIMIT 1;
        IF NOT FOUND THEN
            RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
        END IF;

        IF v_ur.role = 'SISWA' THEN
            SELECT * INTO v_stu FROM public.students WHERE auth_user_id = v_user_id LIMIT 1;
            IF NOT FOUND OR v_stu.status <> 'AKTIF' OR v_stu.credential_state = 'LOCKED' THEN
                RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            v_display_name := v_stu.nama;
            v_cred_state   := v_stu.credential_state;
            v_eff_role     := 'SISWA';
        ELSIF v_ur.role IN ('GURU', 'PENGAWAS') THEN
            SELECT * INTO v_proc FROM public.proctors WHERE auth_user_id = v_user_id LIMIT 1;
            IF NOT FOUND OR v_proc.status <> 'AKTIF' OR v_proc.credential_state = 'LOCKED' OR (NOT v_proc.is_teacher AND NOT v_proc.is_proctor) THEN
                RETURN jsonb_build_object('valid', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            v_display_name := v_proc.nama;
            v_cred_state   := v_proc.credential_state;
            v_is_teacher   := v_proc.is_teacher;
            v_is_proctor   := v_proc.is_proctor;
            v_mapel        := COALESCE(v_proc.assigned_mapel, '{}'::text[]);
            IF v_sess.app_role = 'GURU' AND v_is_teacher THEN
                v_eff_role := 'GURU';
            ELSIF v_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSE
                v_eff_role := v_ur.role;
                IF v_eff_role = 'GURU' AND NOT v_is_teacher AND v_is_proctor THEN
                    v_eff_role := 'PENGAWAS';
                ELSIF v_eff_role = 'PENGAWAS' AND NOT v_is_proctor AND v_is_teacher THEN
                    v_eff_role := 'GURU';
                END IF;
            END IF;
        ELSE
            v_display_name := COALESCE(NULLIF(btrim(v_user.profile->>'name'), ''), 'Administrator');
            v_eff_role     := v_ur.role;
        END IF;

        -- Throttled heartbeat update (skip under FOR SHARE mutation check or within 60s to avoid write amplification)
        IF NOT v_lock_mutation AND (v_now - v_sess.last_seen_at) > interval '60 seconds' THEN
            UPDATE auth.sessions SET last_seen_at = v_now WHERE id = v_sess.id AND status = 'ACTIVE';
        END IF;

        RETURN jsonb_build_object(
            'valid', TRUE,
            'user_id', v_user.id,
            'session_id', v_sess.id,
            'role', v_eff_role,
            'linked_entity_id', v_ur.linked_entity_id,
            'display_name', v_display_name,
            'must_change_password', v_ur.must_change_password,
            'credential_state', v_cred_state,
            'is_teacher', v_is_teacher,
            'is_proctor', v_is_proctor,
            'assigned_mapel', to_jsonb(v_mapel),
            'account_env', v_user.account_env,
            'auth_version', v_user.auth_version,
            'session_version', v_sess.session_version,
            'last_reauth_at', v_sess.last_reauth_at,
            'device_id', v_sess.device_id,
            'client_type', v_sess.client_type
        );
    END IF;

    IF v_action = 'BOOTSTRAP_FIRST_ADMIN' THEN
        DECLARE
            v_email     TEXT := lower(btrim(COALESCE(p_payload->>'email', '')));
            v_entity_id TEXT := btrim(COALESCE(p_payload->>'entity_id', 'ADM-01'));
            v_nama      TEXT := btrim(COALESCE(p_payload->>'nama', ''));
            v_username  TEXT := btrim(COALESCE(p_payload->>'username', ''));
            v_pwd_hash  TEXT := p_payload->>'password_hash';
            v_pwd_algo  TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_new_uid   UUID := COALESCE(NULLIF(p_payload->>'user_id', '')::uuid, gen_random_uuid());
        BEGIN
            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_bootstrap_first_admin'));

            IF EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'ADMIN' AND active = TRUE)
               OR EXISTS (
                   SELECT 1 FROM public.school_settings ss
                   WHERE ss.key = 'auth_first_admin_bootstrapped' AND lower(btrim(ss.value)) = 'true'
               ) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'BOOTSTRAP_REJECTED');
            END IF;

            IF v_email = '' OR v_nama = '' OR v_entity_id = '' OR v_pwd_hash IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            INSERT INTO auth.users (
                id, email, email_verified, profile, password_hash, password_algo, password_updated_at, auth_version, account_env
            ) VALUES (
                v_new_uid,
                v_email,
                TRUE,
                jsonb_build_object('name', v_nama, 'username', COALESCE(NULLIF(v_username, ''), v_email)),
                v_pwd_hash,
                v_pwd_algo,
                v_now,
                1,
                'OFFICIAL'
            );

            INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
            VALUES (v_new_uid, 'ADMIN', v_entity_id, TRUE, FALSE);

            INSERT INTO public.school_settings (key, value, description)
            VALUES ('auth_first_admin_bootstrapped', 'true', 'Kunci permanen satu-kali setelah admin pertama dibuat')
            ON CONFLICT (key) DO UPDATE SET value = 'true', updated_at = v_now;

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (v_nama, 'BOOTSTRAP_FIRST_ADMIN', 'Admin pertama (' || v_entity_id || ') didaftarkan secara mandiri', v_new_uid);

            INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
            VALUES (v_new_uid, 'ADMIN', 'ADMIN_PROVISIONED', 1, v_new_uid);

            RETURN jsonb_build_object(
                'ok', TRUE,
                'bootstrapped', TRUE,
                'user_id', v_new_uid,
                'role', 'ADMIN',
                'linked_entity_id', v_entity_id
            );
        END;
    END IF;

    IF v_action = 'ADMIN_PROVISION' THEN
        DECLARE
            v_role        TEXT := upper(btrim(COALESCE(p_payload->>'role', '')));
            v_entity_id   TEXT := btrim(COALESCE(p_payload->>'entity_id', ''));
            v_nama        TEXT := btrim(COALESCE(p_payload->>'nama', ''));
            v_username    TEXT := btrim(COALESCE(p_payload->>'username', ''));
            v_email       TEXT := lower(btrim(COALESCE(p_payload->>'email', '')));
            v_kelas       TEXT := NULLIF(btrim(COALESCE(p_payload->>'kelas', '')), '');
            v_nis         TEXT := NULLIF(btrim(COALESCE(p_payload->>'nis', '')), '');
            v_staff_nip   TEXT := NULLIF(btrim(COALESCE(p_payload->>'staff_nip', '')), '');
            v_pwd_hash    TEXT := p_payload->>'password_hash';
            v_pwd_algo    TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_is_t        BOOLEAN := COALESCE((p_payload->>'is_teacher')::boolean, v_role = 'GURU');
            v_is_p        BOOLEAN := COALESCE((p_payload->>'is_proctor')::boolean, v_role = 'PENGAWAS');
            v_must_chg    BOOLEAN := COALESCE((p_payload->>'must_change_password')::boolean, v_role <> 'ADMIN');
            v_pin_prt     BOOLEAN := COALESCE((p_payload->>'mark_pin_printed')::boolean, FALSE);
            v_state       TEXT := CASE WHEN v_pin_prt THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
            v_existing_uid UUID;
            v_new_uid      UUID;
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_prov_out      JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            IF v_role NOT IN ('SISWA', 'GURU', 'PENGAWAS', 'ADMIN') OR v_entity_id = '' OR v_nama = '' OR v_username = '' OR v_email = '' OR v_pwd_hash IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;
            IF v_role = 'SISWA' AND v_kelas IS NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;
            IF v_role IN ('GURU', 'PENGAWAS') AND NOT v_is_t AND NOT v_is_p THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_PROVISION', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            IF v_role = 'SISWA' THEN
                SELECT s.auth_user_id INTO v_existing_uid FROM public.students s WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id) LIMIT 1;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                SELECT p.auth_user_id INTO v_existing_uid FROM public.proctors p WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id) LIMIT 1;
            ELSE
                SELECT ur.user_id INTO v_existing_uid FROM public.user_roles ur WHERE ur.role = 'ADMIN' AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id) LIMIT 1;
            END IF;

            IF v_existing_uid IS NOT NULL THEN
                v_new_uid := v_existing_uid;
                PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_new_uid::text));
                UPDATE auth.users
                SET
                    email = v_email,
                    profile = jsonb_build_object('name', v_nama, 'username', v_username),
                    password_hash = v_pwd_hash,
                    password_algo = v_pwd_algo,
                    password_updated_at = v_now,
                    auth_version = auth_version + 1,
                    disabled_at = NULL,
                    updated_at = v_now
                WHERE id = v_new_uid
                RETURNING auth_version INTO v_auth_ver;

                UPDATE auth.sessions SET status = 'REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'ADMIN_REPROVISION', updated_at = v_now
                WHERE user_id = v_new_uid AND status = 'ACTIVE';
                UPDATE auth.refresh_tokens SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'ADMIN_REPROVISION'
                WHERE user_id = v_new_uid AND status IN ('ACTIVE', 'ROTATED');
            ELSE
                v_new_uid := gen_random_uuid();
                v_auth_ver := 1;
                INSERT INTO auth.users (
                    id, email, email_verified, profile, password_hash, password_algo, password_updated_at, auth_version, account_env
                ) VALUES (
                    v_new_uid, v_email, TRUE, jsonb_build_object('name', v_nama, 'username', v_username), v_pwd_hash, v_pwd_algo, v_now, 1, 'OFFICIAL'
                );
            END IF;

            INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password)
            VALUES (v_new_uid, v_role, v_entity_id, TRUE, v_must_chg)
            ON CONFLICT (user_id) DO UPDATE
            SET role = EXCLUDED.role, linked_entity_id = EXCLUDED.linked_entity_id, active = TRUE,
                must_change_password = EXCLUDED.must_change_password, updated_at = v_now;

            IF jsonb_typeof(p_payload->'assigned_mapel') = 'array' THEN
                SELECT COALESCE(array_agg(btrim(val)), '{}'::text[]) INTO v_mapel
                FROM jsonb_array_elements_text(p_payload->'assigned_mapel') AS val
                WHERE btrim(val) <> '';
            END IF;

            IF v_role = 'SISWA' THEN
                INSERT INTO public.students (
                    auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, initial_pin_printed_at
                ) VALUES (
                    v_new_uid, v_entity_id, v_nis, v_nama, v_kelas, v_username, 'AKTIF', v_state, CASE WHEN v_pin_prt THEN v_now ELSE NULL END
                )
                ON CONFLICT (id_siswa) DO UPDATE SET
                    auth_user_id = EXCLUDED.auth_user_id, nis = COALESCE(EXCLUDED.nis, public.students.nis),
                    nama = EXCLUDED.nama, kelas = EXCLUDED.kelas, username = EXCLUDED.username,
                    status = 'AKTIF', credential_state = v_state,
                    initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.students.initial_pin_printed_at),
                    updated_at = v_now;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                INSERT INTO public.proctors (
                    auth_user_id, id_pengawas, nama, username, status, credential_state, initial_pin_printed_at,
                    is_teacher, is_proctor, assigned_mapel, staff_nip, identity_status
                ) VALUES (
                    v_new_uid, v_entity_id, v_nama, v_username, 'AKTIF', v_state, CASE WHEN v_pin_prt THEN v_now ELSE NULL END,
                    v_is_t, v_is_p, v_mapel, v_staff_nip, 'VERIFIED'
                )
                ON CONFLICT (id_pengawas) DO UPDATE SET
                    auth_user_id = EXCLUDED.auth_user_id, nama = EXCLUDED.nama, username = EXCLUDED.username,
                    status = 'AKTIF', credential_state = v_state,
                    initial_pin_printed_at = COALESCE(EXCLUDED.initial_pin_printed_at, public.proctors.initial_pin_printed_at),
                    is_teacher = EXCLUDED.is_teacher, is_proctor = EXCLUDED.is_proctor, assigned_mapel = EXCLUDED.assigned_mapel,
                    staff_nip = COALESCE(EXCLUDED.staff_nip, public.proctors.staff_nip), identity_status = 'VERIFIED', updated_at = v_now;
            END IF;

            IF v_role = 'ADMIN' THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_new_uid, 'ADMIN', 'ADMIN_PROVISIONED', v_auth_ver, v_caller_user_id);
            END IF;

            INSERT INTO public.activity_logs (id_siswa, nama, kelas, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
                v_nama, COALESCE(v_kelas, ''), 'ADMIN_PROVISION_ACCOUNT',
                'Akun ' || v_role || ' (' || v_entity_id || ') diprovisikan', v_caller_user_id
            );

            v_prov_out := jsonb_build_object(
                'provisioned', TRUE,
                'user_id', v_new_uid,
                'role', v_role,
                'linked_entity_id', v_entity_id,
                'username', v_username,
                'credential_state', CASE WHEN v_role = 'ADMIN' THEN 'ACTIVE' ELSE v_state END,
                'must_change_password', v_must_chg,
                'is_teacher', v_is_t,
                'is_proctor', v_is_p,
                'assigned_mapel', to_jsonb(v_mapel)
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_PROVISION', v_idem_key_hash, v_req_fp_hash, 200, v_prov_out);

            RETURN jsonb_build_object('ok', TRUE) || v_prov_out;
        END;
    END IF;

    IF v_action = 'ADMIN_RESET_CREDENTIAL' THEN
        DECLARE
            v_role       TEXT := upper(btrim(COALESCE(p_payload->>'target_role', '')));
            v_entity_id  TEXT := btrim(COALESCE(p_payload->>'entity_id', ''));
            v_pwd_hash   TEXT := p_payload->>'password_hash';
            v_pwd_algo   TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_pin_prt    BOOLEAN := COALESCE((p_payload->>'mark_pin_printed')::boolean, FALSE);
            v_unlock     BOOLEAN := COALESCE((p_payload->>'unlock')::boolean, TRUE);
            v_new_state  TEXT := CASE WHEN v_pin_prt THEN 'PIN_PRINTED' ELSE 'PROVISIONED' END;
            v_nama          TEXT := '';
            v_kelas         TEXT := '';
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_reset_out     JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            IF v_role = 'SISWA' THEN
                SELECT s.auth_user_id, s.nama, s.kelas INTO v_target_user_id, v_nama, v_kelas
                FROM public.students s WHERE lower(btrim(s.id_siswa)) = lower(v_entity_id);
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                SELECT p.auth_user_id, p.nama, ''::text INTO v_target_user_id, v_nama, v_kelas
                FROM public.proctors p WHERE lower(btrim(p.id_pengawas)) = lower(v_entity_id);
            ELSE
                SELECT ur.user_id, COALESCE(au.profile->>'name', 'Administrator'), ''::text
                INTO v_target_user_id, v_nama, v_kelas
                FROM public.user_roles ur JOIN auth.users au ON au.id = ur.user_id
                WHERE ur.role = 'ADMIN' AND lower(btrim(COALESCE(ur.linked_entity_id, ''))) = lower(v_entity_id);
            END IF;

            IF v_target_user_id IS NULL THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));
            v_now := clock_timestamp();
            PERFORM 1 FROM auth.users WHERE id = v_target_user_id FOR UPDATE;
            PERFORM 1 FROM public.user_roles WHERE user_id = v_target_user_id ORDER BY user_id FOR UPDATE;
            IF v_role = 'SISWA' THEN
                PERFORM 1 FROM public.students WHERE auth_user_id = v_target_user_id FOR UPDATE;
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                PERFORM 1 FROM public.proctors WHERE auth_user_id = v_target_user_id FOR UPDATE;
            END IF;
            PERFORM 1 FROM auth.sessions WHERE user_id = v_target_user_id AND status = 'ACTIVE' ORDER BY id FOR UPDATE;

            UPDATE auth.users
            SET
                password_hash = v_pwd_hash,
                password_algo = v_pwd_algo,
                password_updated_at = v_now,
                auth_version = auth_version + 1,
                disabled_at = CASE WHEN v_unlock THEN NULL ELSE disabled_at END,
                updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            UPDATE public.user_roles
            SET active = v_unlock, must_change_password = TRUE, updated_at = v_now
            WHERE user_id = v_target_user_id;

            IF v_role = 'SISWA' THEN
                UPDATE public.students
                SET credential_state = v_new_state,
                    status = CASE WHEN v_unlock THEN 'AKTIF' ELSE status END,
                    initial_pin_printed_at = CASE WHEN v_pin_prt THEN v_now ELSE initial_pin_printed_at END,
                    updated_at = v_now
                WHERE lower(btrim(id_siswa)) = lower(v_entity_id);
            ELSIF v_role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors
                SET credential_state = v_new_state,
                    status = CASE WHEN v_unlock THEN 'AKTIF' ELSE status END,
                    initial_pin_printed_at = CASE WHEN v_pin_prt THEN v_now ELSE initial_pin_printed_at END,
                    updated_at = v_now
                WHERE lower(btrim(id_pengawas)) = lower(v_entity_id);
            END IF;

            -- CF-03: Immediately revoke all active sessions & refresh tokens of reset account
            UPDATE auth.sessions
            SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
                revoked_reason = 'CREDENTIAL_RESET_BY_ADMIN', updated_at = v_now
            WHERE user_id = v_target_user_id AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'CREDENTIAL_RESET_BY_ADMIN'
            WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

            IF v_unlock THEN
                UPDATE auth.session_transfer_records
                SET
                    hold_active = FALSE,
                    status = 'CANCELLED',
                    cancelled_by_user_id = v_caller_user_id,
                    cancelled_at = v_now,
                    cancel_reason = 'CREDENTIAL_RESET_BY_ADMIN'
                WHERE target_user_id = v_target_user_id AND hold_active = TRUE;
            END IF;

            IF v_role = 'ADMIN' THEN
                INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                VALUES (v_target_user_id, 'ADMIN', 'ADMIN_CREDENTIAL_RESET', v_auth_ver, v_caller_user_id);
            END IF;

            INSERT INTO auth.session_audit_logs (event_type, user_id, actor_user_id, reason)
            VALUES ('ADMIN_CREDENTIAL_RESET_REVOKED', v_target_user_id, v_caller_user_id, 'CREDENTIAL_RESET');

            INSERT INTO public.activity_logs (id_siswa, nama, kelas, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_role = 'SISWA' THEN v_entity_id ELSE NULL END,
                v_nama, COALESCE(v_kelas, ''), 'ADMIN_RESET_CREDENTIAL',
                'Rotasi kredensial ' || v_role || ' (' || v_entity_id || ', state=' || v_new_state || ')', v_caller_user_id
            );

            v_reset_out := jsonb_build_object(
                'reset', TRUE,
                'user_id', v_target_user_id,
                'role', v_role,
                'linked_entity_id', v_entity_id,
                'credential_state', CASE WHEN v_role = 'ADMIN' THEN 'ACTIVE' ELSE v_new_state END,
                'must_change_password', TRUE,
                'auth_version', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'ADMIN_RESET_CREDENTIAL', v_idem_key_hash, v_req_fp_hash, 200, v_reset_out);

            RETURN jsonb_build_object('ok', TRUE) || v_reset_out;
        END;
    END IF;

    IF v_action = 'CHANGE_OWN_PASSWORD' THEN
        DECLARE
            v_pwd_hash   TEXT := p_payload->>'password_hash';
            v_pwd_algo   TEXT := COALESCE(NULLIF(p_payload->>'password_algo', ''), 'argon2id');
            v_next_rt    TEXT := btrim(COALESCE(p_payload->>'next_refresh_token_hash', ''));
            v_ttl_sec    INT := GREATEST(300, LEAST(86400, COALESCE((p_payload->>'session_ttl_seconds')::int, 43200)));
            v_new_sid    UUID;
            v_new_fam    UUID;
        BEGIN
            v_caller_user_id    := (p_payload->>'user_id')::uuid;
            v_caller_session_id := (p_payload->>'session_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_caller_user_id::text));
            v_now := clock_timestamp();

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR UPDATE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;

            SELECT * INTO v_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR UPDATE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR UPDATE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED');
            END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            UPDATE auth.users
            SET password_hash = v_pwd_hash, password_algo = v_pwd_algo, password_updated_at = v_now,
                auth_version = auth_version + 1, updated_at = v_now
            WHERE id = v_caller_user_id AND disabled_at IS NULL
            RETURNING * INTO v_user;

            UPDATE public.user_roles
            SET must_change_password = FALSE, updated_at = v_now
            WHERE user_id = v_caller_user_id;

            IF v_ur.role = 'SISWA' THEN
                UPDATE public.students SET credential_state = 'ACTIVE', updated_at = v_now
                WHERE auth_user_id = v_caller_user_id
                RETURNING nama INTO v_display_name;
            ELSIF v_ur.role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors SET credential_state = 'ACTIVE', updated_at = v_now
                WHERE auth_user_id = v_caller_user_id
                RETURNING nama, is_teacher, is_proctor, COALESCE(assigned_mapel, '{}'::text[])
                INTO v_display_name, v_is_teacher, v_is_proctor, v_mapel;
            ELSE
                v_display_name := COALESCE(NULLIF(btrim(v_user.profile->>'name'), ''), 'Administrator');
            END IF;

            -- CF-03: Revoke ALL previous active sessions & tokens BEFORE issuing the clean post-rotation session
            UPDATE auth.sessions
            SET status = 'REVOKED', fenced_at = v_now, revoked_at = v_now, revoked_reason = 'PASSWORD_CHANGED', updated_at = v_now
            WHERE user_id = v_caller_user_id AND status = 'ACTIVE';

            UPDATE auth.refresh_tokens
            SET status = 'REVOKED', revoked_at = v_now, revoked_reason = 'PASSWORD_CHANGED'
            WHERE user_id = v_caller_user_id AND status IN ('ACTIVE', 'ROTATED');

            v_new_sid := gen_random_uuid();
            v_new_fam := gen_random_uuid();

            IF v_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'GURU' AND v_is_teacher THEN
                v_eff_role := 'GURU';
            ELSIF v_ur.role IN ('GURU', 'PENGAWAS') AND v_caller_sess.app_role = 'PENGAWAS' AND v_is_proctor THEN
                v_eff_role := 'PENGAWAS';
            ELSE
                v_eff_role := v_ur.role;
            END IF;

            INSERT INTO auth.sessions (
                id, user_id, session_family_id, session_version, account_env, app_role,
                client_type, device_id, device_label, ip_address, status,
                last_reauth_at, last_seen_at, expires_at
            ) VALUES (
                v_new_sid, v_caller_user_id, v_new_fam, 1, v_user.account_env, v_eff_role,
                v_caller_sess.client_type, v_caller_sess.device_id, v_caller_sess.device_label, v_caller_sess.ip_address, 'ACTIVE',
                v_now, v_now, v_now + make_interval(secs => v_ttl_sec)
            );

            INSERT INTO auth.refresh_tokens (
                session_id, session_family_id, user_id, token_hash, generation, status, expires_at
            ) VALUES (
                v_new_sid, v_new_fam, v_caller_user_id, v_next_rt, 1, 'ACTIVE', v_now + make_interval(secs => v_ttl_sec)
            );

            INSERT INTO auth.session_audit_logs (event_type, user_id, session_id, session_family_id, device_id, client_type, actor_user_id, reason)
            VALUES ('PASSWORD_CHANGED_SESSION_ROTATED', v_caller_user_id, v_new_sid, v_new_fam, v_caller_sess.device_id, v_caller_sess.client_type, v_caller_user_id, 'OWN_PASSWORD_CHANGE');

            INSERT INTO public.activity_logs (id_siswa, nama, aktivitas, keterangan, actor_user_id)
            VALUES (
                CASE WHEN v_ur.role = 'SISWA' THEN v_ur.linked_entity_id ELSE NULL END,
                COALESCE(v_display_name, v_ur.linked_entity_id), 'USER_COMPLETE_PASSWORD_CHANGE',
                'Pengguna menyelesaikan pembaruan kata sandi; seluruh token lama dicabut efektif', v_caller_user_id
            );

            RETURN jsonb_build_object(
                'ok', TRUE,
                'password_changed', TRUE,
                'user_id', v_caller_user_id,
                'session_id', v_new_sid,
                'session_version', 1,
                'auth_version', v_user.auth_version,
                'account_env', v_user.account_env,
                'role', v_eff_role,
                'linked_entity_id', v_ur.linked_entity_id,
                'display_name', v_display_name,
                'must_change_password', FALSE,
                'credential_state', 'ACTIVE',
                'is_teacher', v_is_teacher,
                'is_proctor', v_is_proctor,
                'assigned_mapel', to_jsonb(v_mapel)
            );
        END;
    END IF;

    IF v_action = 'SET_ACCOUNT_STATUS' THEN
        DECLARE
            v_active        BOOLEAN := COALESCE((p_payload->>'active')::boolean, FALSE);
            v_idem_key_hash TEXT := NULLIF(btrim(COALESCE(p_payload->>'idempotency_key_hash', '')), '');
            v_req_fp_hash   TEXT := NULLIF(btrim(COALESCE(p_payload->>'request_fingerprint_hash', '')), '');
            v_idem_claim    JSONB;
            v_status_out    JSONB;
        BEGIN
            v_caller_user_id    := (p_payload->>'caller_user_id')::uuid;
            v_caller_session_id := (p_payload->>'caller_session_id')::uuid;
            v_target_user_id    := (p_payload->>'target_user_id')::uuid;
            v_expected_auth_ver := (p_payload->>'expected_auth_version')::bigint;
            v_reauth_win_sec    := GREATEST(30, LEAST(1800, COALESCE((p_payload->>'reauth_window_seconds')::int, 300)));
            v_reauth_server_ok  := COALESCE((p_payload->>'reauth_verified_by_server')::boolean, FALSE);
            v_idem_claimed      := FALSE;

            SELECT * INTO v_caller_sess FROM auth.sessions
            WHERE id = v_caller_session_id AND user_id = v_caller_user_id AND status = 'ACTIVE' AND fenced_at IS NULL AND expires_at > v_now
            FOR SHARE;
            IF NOT FOUND THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'SESSION_FENCED_OR_REVOKED'); END IF;

            SELECT * INTO v_user FROM auth.users WHERE id = v_caller_user_id FOR SHARE;
            IF NOT FOUND OR v_user.disabled_at IS NOT NULL THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'ACCOUNT_DISABLED_OR_LOCKED'); END IF;
            IF v_expected_auth_ver IS NULL OR v_user.auth_version IS DISTINCT FROM v_expected_auth_ver THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'STALE_CREDENTIAL_VERIFICATION');
            END IF;

            SELECT * INTO v_caller_ur FROM public.user_roles WHERE user_id = v_caller_user_id AND active = TRUE FOR SHARE;
            IF NOT FOUND OR v_caller_ur.role <> 'ADMIN' THEN RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN'); END IF;

            IF NOT v_reauth_server_ok AND (v_caller_sess.last_reauth_at IS NULL OR (v_now - v_caller_sess.last_reauth_at) > make_interval(secs => v_reauth_win_sec)) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'REAUTH_REQUIRED');
            END IF;

            IF v_target_user_id = v_caller_user_id AND NOT v_active THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', 'SELF_DEACTIVATION_FORBIDDEN');
            END IF;

            v_idem_claim := auth.internal_claim_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash);
            IF COALESCE((v_idem_claim->>'conflict')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', FALSE, 'code', COALESCE(v_idem_claim->>'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'));
            END IF;
            IF COALESCE((v_idem_claim->>'replay')::boolean, FALSE) THEN
                RETURN jsonb_build_object('ok', TRUE, 'idempotent_replay', TRUE, 'response_body', COALESCE(v_idem_claim->'response_body', '{}'::jsonb));
            END IF;
            v_idem_claimed := COALESCE((v_idem_claim->>'claimed')::boolean, FALSE);

            PERFORM pg_advisory_xact_lock(hashtext('mas_v4_sas:' || v_target_user_id::text));
            v_now := clock_timestamp();
            PERFORM 1 FROM auth.users WHERE id = v_target_user_id FOR UPDATE;
            SELECT * INTO v_target_ur FROM public.user_roles WHERE user_id = v_target_user_id FOR UPDATE;
            IF NOT FOUND THEN
                IF v_idem_claimed THEN PERFORM auth.internal_abort_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash); END IF;
                RETURN jsonb_build_object('ok', FALSE, 'code', 'TARGET_ACCOUNT_NOT_FOUND');
            END IF;

            UPDATE public.user_roles SET active = v_active, updated_at = v_now WHERE user_id = v_target_user_id;

            UPDATE auth.users
            SET
                disabled_at = CASE WHEN v_active THEN NULL ELSE v_now END,
                auth_version = CASE WHEN v_active THEN auth_version ELSE auth_version + 1 END,
                updated_at = v_now
            WHERE id = v_target_user_id
            RETURNING auth_version INTO v_auth_ver;

            IF v_target_ur.role = 'SISWA' THEN
                UPDATE public.students SET status = CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, updated_at = v_now WHERE auth_user_id = v_target_user_id;
            ELSIF v_target_ur.role IN ('GURU', 'PENGAWAS') THEN
                UPDATE public.proctors SET status = CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, updated_at = v_now WHERE auth_user_id = v_target_user_id;
            END IF;

            IF NOT v_active THEN
                UPDATE auth.sessions
                SET status = 'REVOKED', fenced_at = COALESCE(fenced_at, v_now), revoked_at = COALESCE(revoked_at, v_now),
                    revoked_reason = 'ACCOUNT_DEACTIVATED', updated_at = v_now
                WHERE user_id = v_target_user_id AND status = 'ACTIVE';

                UPDATE auth.refresh_tokens
                SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, v_now), revoked_reason = 'ACCOUNT_DEACTIVATED'
                WHERE user_id = v_target_user_id AND status IN ('ACTIVE', 'ROTATED');

                IF v_target_ur.role = 'ADMIN' THEN
                    INSERT INTO auth.recovery_revocation_events (target_user_id, target_role, event_type, auth_version, actor_user_id)
                    VALUES (v_target_user_id, 'ADMIN', 'ADMIN_DEACTIVATED', v_auth_ver, v_caller_user_id);
                END IF;

                INSERT INTO auth.session_audit_logs (event_type, user_id, actor_user_id, reason)
                VALUES ('ACCOUNT_DEACTIVATED_REVOKED', v_target_user_id, v_caller_user_id, 'ADMIN_DEACTIVATED_ACCOUNT');
            END IF;

            INSERT INTO public.activity_logs (nama, aktivitas, keterangan, actor_user_id)
            VALUES (COALESCE(v_target_ur.linked_entity_id, v_target_user_id::text), 'ADMIN_SET_ACCOUNT_STATUS',
                'Status akun ' || v_target_ur.role || ' diubah menjadi ' || CASE WHEN v_active THEN 'AKTIF' ELSE 'NONAKTIF' END, v_caller_user_id);

            v_status_out := jsonb_build_object(
                'updated', TRUE,
                'user_id', v_target_user_id,
                'role', v_target_ur.role,
                'linked_entity_id', v_target_ur.linked_entity_id,
                'active', v_active,
                'auth_version', v_auth_ver
            );
            PERFORM auth.internal_complete_idempotency(v_caller_user_id, v_caller_session_id, 'SET_ACCOUNT_STATUS', v_idem_key_hash, v_req_fp_hash, 200, v_status_out);

            RETURN jsonb_build_object('ok', TRUE) || v_status_out;
        END;
    END IF;

    RAISE EXCEPTION 'Aksi auth.rpc_internal_verify_session_and_credentials tidak dikenal: %', p_action USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_verify_session_and_credentials(TEXT, JSONB) TO mas_app_runtime;

-- ============================================================================
-- 5. WebCrypto Device Binding Keys & Challenges Internal RPC (#162)
-- ============================================================================
CREATE OR REPLACE FUNCTION auth.rpc_internal_device_binding(
    p_action TEXT,
    p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_action      TEXT := upper(btrim(COALESCE(p_action, '')));
    v_now         TIMESTAMPTZ := clock_timestamp();
    v_uid         UUID := NULLIF(btrim(COALESCE(p_payload ->> 'user_id', '')), '')::uuid;
    v_sid         UUID := NULLIF(btrim(COALESCE(p_payload ->> 'session_id', '')), '')::uuid;
    v_device_id   TEXT := NULLIF(left(btrim(COALESCE(p_payload ->> 'device_id', '')), 128), '');
    v_spki_b64    TEXT := NULLIF(btrim(COALESCE(p_payload ->> 'public_key_spki_b64', '')), '');
    v_fp          TEXT := NULLIF(lower(btrim(COALESCE(p_payload ->> 'key_fingerprint', ''))), '');
    v_purpose     TEXT := COALESCE(NULLIF(btrim(COALESCE(p_payload ->> 'purpose', '')), ''), 'DEVICE_POP');
    v_chal_b64    TEXT := NULLIF(btrim(COALESCE(p_payload ->> 'challenge_b64', '')), '');
    v_chal_id     UUID := NULLIF(btrim(COALESCE(p_payload ->> 'challenge_id', '')), '')::uuid;
    v_key_row     auth.device_binding_keys%ROWTYPE;
    v_chal_row    auth.device_binding_challenges%ROWTYPE;
    v_exp         TIMESTAMPTZ;
BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Akses ditolak: fungsi pengikatan kunci perangkat hanya untuk backend.' USING ERRCODE = '42501';
    END IF;

    IF v_uid IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
    END IF;

    IF v_action = 'REGISTER_KEY' THEN
        IF v_device_id IS NULL OR v_spki_b64 IS NULL OR v_fp IS NULL OR v_fp !~ '^[0-9a-f]{64}$' THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
        END IF;

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_devbind:' || v_uid::text));
        v_now := clock_timestamp();

        INSERT INTO auth.device_binding_keys (
            user_id, device_id, public_key_spki_b64, key_fingerprint, algorithm, status, created_at
        ) VALUES (
            v_uid, v_device_id, v_spki_b64, v_fp, 'ECDSA_P256_SHA256', 'ACTIVE', v_now
        )
        ON CONFLICT (user_id, device_id, key_fingerprint) DO UPDATE
        SET status = 'ACTIVE',
            public_key_spki_b64 = EXCLUDED.public_key_spki_b64,
            revoked_at = NULL,
            revoked_reason = NULL
        RETURNING * INTO v_key_row;

        RETURN jsonb_build_object(
            'ok', TRUE,
            'key_id', v_key_row.id,
            'key_fingerprint', v_key_row.key_fingerprint,
            'device_id', v_key_row.device_id,
            'algorithm', v_key_row.algorithm
        );
    END IF;

    IF v_action = 'ISSUE_CHALLENGE' THEN
        IF v_device_id IS NULL OR v_chal_b64 IS NULL THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
        END IF;
        v_exp := v_now + interval '60 seconds';
        INSERT INTO auth.device_binding_challenges (
            user_id, session_id, device_id, purpose, challenge_b64, expires_at, created_at
        ) VALUES (
            v_uid, v_sid, v_device_id, v_purpose, v_chal_b64, v_exp, v_now
        )
        RETURNING * INTO v_chal_row;

        RETURN jsonb_build_object(
            'ok', TRUE,
            'challenge_id', v_chal_row.id,
            'challenge_b64', v_chal_row.challenge_b64,
            'expires_at', v_chal_row.expires_at
        );
    END IF;

    IF v_action = 'CONSUME_CHALLENGE' THEN
        IF v_chal_id IS NULL OR v_device_id IS NULL OR v_fp IS NULL THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'INPUT_INVALID');
        END IF;

        PERFORM pg_advisory_xact_lock(hashtext('mas_v4_devbind:' || v_uid::text));
        v_now := clock_timestamp();

        SELECT * INTO v_chal_row
        FROM auth.device_binding_challenges c
        WHERE c.id = v_chal_id
          AND c.user_id = v_uid
          AND c.device_id = v_device_id
        FOR UPDATE;

        IF NOT FOUND OR v_chal_row.consumed_at IS NOT NULL THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'CHALLENGE_ALREADY_USED_OR_MISSING');
        END IF;
        IF v_chal_row.expires_at <= v_now THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'CHALLENGE_EXPIRED');
        END IF;

        SELECT * INTO v_key_row
        FROM auth.device_binding_keys k
        WHERE k.user_id = v_uid
          AND k.device_id = v_device_id
          AND k.key_fingerprint = v_fp
          AND k.status = 'ACTIVE'
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN jsonb_build_object('ok', FALSE, 'code', 'DEVICE_KEY_NOT_REGISTERED');
        END IF;

        UPDATE auth.device_binding_challenges
        SET consumed_at = v_now
        WHERE id = v_chal_row.id;

        UPDATE auth.device_binding_keys
        SET last_verified_at = v_now
        WHERE id = v_key_row.id;

        RETURN jsonb_build_object(
            'ok', TRUE,
            'challenge_b64', v_chal_row.challenge_b64,
            'purpose', v_chal_row.purpose,
            'public_key_spki_b64', v_key_row.public_key_spki_b64,
            'key_fingerprint', v_key_row.key_fingerprint
        );
    END IF;

    IF v_action = 'REVOKE_DEVICE_KEYS' THEN
        UPDATE auth.device_binding_keys
        SET status = 'REVOKED', revoked_at = v_now, revoked_reason = COALESCE(NULLIF(btrim(p_payload ->> 'reason'), ''), 'REVOKED')
        WHERE user_id = v_uid
          AND status = 'ACTIVE'
          AND (v_device_id IS NULL OR device_id = v_device_id);
        RETURN jsonb_build_object('ok', TRUE);
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'code', 'UNKNOWN_ACTION');
END;
$$;

REVOKE ALL ON FUNCTION auth.rpc_internal_device_binding(TEXT, JSONB)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.rpc_internal_device_binding(TEXT, JSONB) TO mas_app_runtime;
