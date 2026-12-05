-- ============================================================================
-- PHASE 7 MIGRATION: EXAM MEDIA DEDUPE INDEX & 500-STUDENT RPC SCALE HARDENING
-- Target: SMA Negeri 1 Mlati MAS V4 (PostgreSQL / InsForge)
-- Safe & non-destructive: zero data mutation, zero DROP TABLE/TRUNCATE/CONCURRENTLY
-- Preserves fail-closed exam_media_storage_enabled = FALSE & all guard triggers
-- ============================================================================

-- 1. Supporting non-blocking performance indexes for SHA-256 media deduplication & max(revision) lookup
CREATE INDEX IF NOT EXISTS idx_exam_media_assets_dedupe
    ON public.exam_media_assets (paket_id, id_soal, sha256_hex);

CREATE INDEX IF NOT EXISTS idx_exam_answers_attempt_rev
    ON public.exam_answers (attempt_id, revision DESC);

-- 2. Set-based `_merge_answer_payload`: eliminates per-element PL/pgSQL loop & per-question lookup
CREATE OR REPLACE FUNCTION public._merge_answer_payload(
    p_attempt_id UUID,
    p_paket_id TEXT,
    p_answers JSONB,
    p_default_source TEXT DEFAULT 'CLIENT_AUTOSAVE'::TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_upserted INT := 0;
BEGIN
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' OR jsonb_array_length(p_answers) = 0 THEN
        RETURN 0;
    END IF;

    WITH parsed AS (
        SELECT DISTINCT ON (btrim(COALESCE(e.elem->>'id_soal', '')))
            btrim(COALESCE(e.elem->>'id_soal', '')) AS id_soal,
            q.jenis_soal,
            CASE
                WHEN jsonb_typeof(e.elem->'answer_json') = 'object' THEN e.elem->'answer_json'
                ELSE jsonb_build_object('value', COALESCE(e.elem->>'legacy_answer', ''))
            END AS ans_json,
            e.elem->>'legacy_answer' AS raw_legacy,
            COALESCE((e.elem->>'is_doubt')::boolean, FALSE) AS is_doubt,
            GREATEST(1, COALESCE((e.elem->>'revision')::int, 1)) AS revision,
            CASE
                WHEN COALESCE(NULLIF(btrim(e.elem->>'source'), ''), p_default_source)
                     IN ('CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION')
                THEN COALESCE(NULLIF(btrim(e.elem->>'source'), ''), p_default_source)
                ELSE p_default_source
            END AS source
        FROM jsonb_array_elements(p_answers) WITH ORDINALITY AS e(elem, ord)
        JOIN public.questions q
          ON q.paket_id = p_paket_id
         AND q.id_soal = btrim(COALESCE(e.elem->>'id_soal', ''))
         AND q.status = 'AKTIF'
        WHERE btrim(COALESCE(e.elem->>'id_soal', '')) <> ''
        ORDER BY
            btrim(COALESCE(e.elem->>'id_soal', '')),
            GREATEST(1, COALESCE((e.elem->>'revision')::int, 1)) DESC,
            e.ord DESC
    )
    INSERT INTO public.exam_answers (
        attempt_id,
        id_soal,
        answer_json,
        legacy_answer,
        is_doubt,
        revision,
        source
    )
    SELECT
        p_attempt_id,
        p.id_soal,
        p.ans_json,
        public.normalize_student_answer(p.jenis_soal, p.ans_json, p.raw_legacy),
        p.is_doubt,
        p.revision,
        p.source
    FROM parsed p
    ON CONFLICT (attempt_id, id_soal) DO UPDATE
    SET
        answer_json   = EXCLUDED.answer_json,
        legacy_answer = EXCLUDED.legacy_answer,
        is_doubt      = EXCLUDED.is_doubt,
        revision      = EXCLUDED.revision,
        source        = EXCLUDED.source,
        updated_at    = now()
    WHERE public.exam_answers.revision < EXCLUDED.revision
       OR (
           public.exam_answers.revision = EXCLUDED.revision
           AND (
               public.exam_answers.answer_json IS DISTINCT FROM EXCLUDED.answer_json
               OR public.exam_answers.is_doubt IS DISTINCT FROM EXCLUDED.is_doubt
           )
       );

    GET DIAGNOSTICS v_upserted = ROW_COUNT;
    RETURN v_upserted;
END;
$$;

REVOKE ALL ON FUNCTION public._merge_answer_payload(UUID, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

-- 3. Throttled heartbeat update + lockless read path in `rpc_save_answer_batch`
CREATE OR REPLACE FUNCTION public.rpc_save_answer_batch(
    p_attempt_id UUID,
    p_answers JSONB,
    p_heartbeat BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa TEXT := public.current_student_id();
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_now      TIMESTAMPTZ := now();
    v_count    INT := 0;
    v_max_rev  INT := 0;
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF v_id_siswa IS NULL OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak: Anda bukan pemilik percobaan ujian ini' USING ERRCODE = '42501';
    END IF;

    IF v_ea.status <> 'IN_PROGRESS' THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', CASE WHEN v_ea.status = 'NOT_STARTED' THEN 'NOT_STARTED' ELSE 'ALREADY_FINALIZED' END,
            'status', v_ea.status,
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id;

    IF NOT FOUND THEN
        INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
        VALUES (p_attempt_id, v_now)
        ON CONFLICT (attempt_id) DO NOTHING;

        SELECT * INTO v_vs
        FROM public.violation_states
        WHERE attempt_id = p_attempt_id;
    END IF;

    IF v_ea.mode = 'OFFICIAL' AND (v_vs.is_stopped OR v_vs.is_blocked) THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', CASE WHEN v_vs.is_stopped THEN 'STOPPED' ELSE 'BLOCKED' END,
            'is_blocked', v_vs.is_blocked,
            'is_stopped', v_vs.is_stopped,
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'OFFICIAL'
       AND v_vs.pending_grace_until IS NOT NULL
       AND v_now > v_vs.pending_grace_until + interval '3 seconds'
    THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', 'GRACE_EXPIRED_MUST_FINALIZE',
            'pending_grace_until', v_vs.pending_grace_until,
            'answer_reset_at', v_ea.answer_reset_at,
            'server_now', v_now
        );
    END IF;

    IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
        RETURN jsonb_build_object(
            'saved', FALSE,
            'reason', 'DEADLINE_EXPIRED',
            'deadline_at', v_ea.deadline_at,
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

    v_count := public._merge_answer_payload(p_attempt_id, v_ea.paket_id, p_answers, 'CLIENT_AUTOSAVE');

    SELECT COALESCE(max(revision), 0) INTO v_max_rev
    FROM public.exam_answers
    WHERE attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'saved', TRUE,
        'upserted_count', v_count,
        'highest_revision', v_max_rev,
        'answer_reset_at', v_ea.answer_reset_at,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) TO authenticated;

-- 4. Short-circuit `_dispatch_realtime_delta` before touching system catalog joins (`pg_class`/`pg_policies`)
CREATE OR REPLACE FUNCTION public._dispatch_realtime_delta(
    p_channel_name TEXT,
    p_event_name TEXT,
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
DECLARE
    v_has_enabled_channel BOOLEAN := FALSE;
    v_native_safe BOOLEAN := FALSE;
BEGIN
    INSERT INTO public.realtime_event_outbox (
        channel_name,
        event_name,
        sesi_id,
        ruang_id,
        attempt_id,
        payload
    )
    VALUES (
        p_channel_name,
        p_event_name,
        p_sesi_id,
        p_ruang_id,
        p_attempt_id,
        p_payload
    );

    IF to_regclass('realtime.channels') IS NULL OR to_regclass('realtime.messages') IS NULL THEN
        RETURN;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM realtime.channels
        WHERE enabled = TRUE
          AND (pattern = p_channel_name OR p_channel_name LIKE pattern)
    )
    INTO v_has_enabled_channel;

    IF NOT v_has_enabled_channel THEN
        RETURN;
    END IF;

    SELECT
        COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'realtime' AND c.relname = 'channels'), FALSE)
        AND COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'realtime' AND c.relname = 'messages'), FALSE)
        AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'channels')
        AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages')
    INTO v_native_safe;

    IF v_native_safe THEN
        PERFORM realtime.publish(p_channel_name, p_event_name, p_payload);
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._dispatch_realtime_delta(TEXT, TEXT, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
