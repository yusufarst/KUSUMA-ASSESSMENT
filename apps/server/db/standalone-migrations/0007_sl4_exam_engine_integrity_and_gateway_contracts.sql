-- MAS V4 / MlatiGrade — SL4 Forward-Only Migration (Step 27)
-- Executed as `mas_migrator` ONLY AFTER Steps 1..26 (`0001..0006` + 20 historical SQL migrations).
-- Preserves all historical steps `1..26` bit-for-bit without modifying `migrations/*.sql` or `0001..0006`.
--
-- Implements DB-level SL4 invariants:
--   1. `public.assert_official_jwt_env()` rejecting `SIMULATION` claims fail-closed (`42501`).
--   2. `violation_states` 5-attempt proctor unlock token cap columns (`failed_token_attempts`,
--      `active_token_issued_at`, `token_locked_until`), strict explicit safe column GRANTs
--      (preserving REVOKE on `active_token_hash`), updated `rpc_issue_proctor_token`,
--      `rpc_redeem_proctor_token`, and `rpc_get_attempt_state`.
--   3. Batch cap (`<= 250`) and monotonic revision guard inside `public._merge_answer_payload`.
--   4. Append-only `public.exam_integrity_events` + `public.rpc_record_exam_integrity_event`:
--      server-authoritative `DI` & `AC` signal evaluation, `event_uuid` idempotency,
--      `AC-03`/`DI-02` invasive surveillance rejection, `AC-04` 0-penalty separation,
--      and fail-safe lock preserving 100% of answers.
--   5. `public.rpc_reconcile_supervised_answers`: atomic supervised draft reconcile with
--      `answer_reset_at` fence, monotonic revision merge, and zero auto-unblock bypass.
--   6. `public.rpc_get_exam_continuity_status`: deterministic `ACTIVE`/`INACTIVE` check
--      using indexed official attempts/sessions (Fastify treats any error/timeout as `UNKNOWN`).
--   7. Append-only `public.operational_action_audit` + ACX idempotency/audit RPCs for all
--      three staff roles (`ADMIN`, `GURU`, `PENGAWAS`) without touching `auth` schema.
--   8. Targeted SL4 partial/covering indexes (`idx_sl4_*`).

-- ============================================================================
-- 0. Defense-in-Depth Simulation Environment Isolation Guard
-- ============================================================================
CREATE OR REPLACE FUNCTION public.assert_official_jwt_env()
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_raw    TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_claims JSONB;
    v_env    TEXT;
BEGIN
    IF v_raw IS NULL OR left(v_raw, 1) <> '{' THEN
        RETURN;
    END IF;

    BEGIN
        v_claims := v_raw::jsonb;
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'Klaim sesi JWT tidak valid.' USING ERRCODE = '42501';
    END;

    v_env := upper(btrim(COALESCE(v_claims ->> 'env', 'OFFICIAL')));
    IF v_env <> 'OFFICIAL' THEN
        RAISE EXCEPTION 'Sesi simulasi dilarang mengakses atau memutasi data ujian resmi.'
            USING ERRCODE = '42501';
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_official_jwt_env() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.assert_official_jwt_env() TO authenticated;

-- ============================================================================
-- 1. Violation States: 5-Attempt Proctor Token Limit (Never Expose Hash)
-- ============================================================================
ALTER TABLE public.violation_states
    ADD COLUMN IF NOT EXISTS failed_token_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS active_token_issued_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS token_locked_until TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.violation_states'::regclass
          AND conname = 'chk_violation_states_failed_token_attempts_nonneg'
    ) THEN
        ALTER TABLE public.violation_states
            ADD CONSTRAINT chk_violation_states_failed_token_attempts_nonneg
            CHECK (failed_token_attempts >= 0);
    END IF;
END $$;

REVOKE SELECT (active_token_hash) ON TABLE public.violation_states
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT (failed_token_attempts, active_token_issued_at, token_locked_until)
    ON TABLE public.violation_states TO authenticated;

-- ============================================================================
-- 2. Merge Answer Payload Hardening (Batch Cap <= 250 + Monotonic Revision)
-- ============================================================================
CREATE OR REPLACE FUNCTION public._merge_answer_payload(
    p_attempt_id UUID,
    p_paket_id TEXT,
    p_answers JSONB,
    p_default_source TEXT DEFAULT 'CLIENT_AUTOSAVE'
)
RETURNS INT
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

    IF jsonb_array_length(p_answers) > 250 THEN
        RAISE EXCEPTION 'Jumlah item jawaban dalam satu batch (%) melebihi batas maksimal 250 butir.',
            jsonb_array_length(p_answers)
            USING ERRCODE = '22023';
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
         AND q.archived_at IS NULL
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
    WHERE public.exam_answers.revision < EXCLUDED.revision;

    GET DIAGNOSTICS v_upserted = ROW_COUNT;
    RETURN v_upserted;
END;
$$;

REVOKE ALL ON FUNCTION public._merge_answer_payload(UUID, TEXT, JSONB, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public._merge_answer_payload_detailed(
    p_attempt_id UUID,
    p_paket_id TEXT,
    p_answers JSONB,
    p_default_source TEXT DEFAULT 'CLIENT_AUTOSAVE'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_upserted    INT := 0;
    v_idempotent  INT := 0;
    v_stale       INT := 0;
    v_conflicts   JSONB := '[]'::jsonb;
BEGIN
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' OR jsonb_array_length(p_answers) = 0 THEN
        RETURN jsonb_build_object(
            'ok', TRUE,
            'upserted_count', 0,
            'idempotent_replays', 0,
            'stale_rejected', 0,
            'conflicting_question_ids', '[]'::jsonb
        );
    END IF;

    IF jsonb_array_length(p_answers) > 250 THEN
        RAISE EXCEPTION 'Jumlah item jawaban dalam satu batch (%) melebihi batas maksimal 250 butir.',
            jsonb_array_length(p_answers)
            USING ERRCODE = '22023';
    END IF;

    WITH raw_items AS (
        SELECT
            btrim(COALESCE(e.elem->>'id_soal', '')) AS id_soal,
            CASE
                WHEN jsonb_typeof(e.elem->'answer_json') = 'object' THEN e.elem->'answer_json'
                ELSE jsonb_build_object('value', COALESCE(e.elem->>'legacy_answer', ''))
            END AS ans_json,
            public.normalize_student_answer(
                q.jenis_soal,
                CASE
                    WHEN jsonb_typeof(e.elem->'answer_json') = 'object' THEN e.elem->'answer_json'
                    ELSE jsonb_build_object('value', COALESCE(e.elem->>'legacy_answer', ''))
                END,
                e.elem->>'legacy_answer'
            ) AS norm_legacy,
            COALESCE((e.elem->>'is_doubt')::boolean, FALSE) AS is_doubt,
            GREATEST(1, COALESCE((e.elem->>'revision')::int, 1)) AS revision,
            CASE
                WHEN COALESCE(NULLIF(btrim(e.elem->>'source'), ''), p_default_source)
                     IN ('CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION')
                THEN COALESCE(NULLIF(btrim(e.elem->>'source'), ''), p_default_source)
                ELSE p_default_source
            END AS source,
            e.ord
        FROM jsonb_array_elements(p_answers) WITH ORDINALITY AS e(elem, ord)
        JOIN public.questions q
          ON q.paket_id = p_paket_id
         AND q.id_soal = btrim(COALESCE(e.elem->>'id_soal', ''))
         AND q.status = 'AKTIF'
         AND q.archived_at IS NULL
        WHERE btrim(COALESCE(e.elem->>'id_soal', '')) <> ''
    ),
    parsed AS (
        SELECT DISTINCT ON (id_soal)
            id_soal, ans_json, norm_legacy, is_doubt, revision, source
        FROM raw_items
        ORDER BY id_soal, revision DESC, ord DESC
    ),
    intra_conflicts AS (
        SELECT DISTINCT r.id_soal
        FROM raw_items r
        JOIN parsed p
          ON p.id_soal = r.id_soal
         AND p.revision = r.revision
        WHERE r.norm_legacy IS DISTINCT FROM p.norm_legacy
           OR r.is_doubt IS DISTINCT FROM p.is_doubt
           OR r.ans_json IS DISTINCT FROM p.ans_json
    ),
    db_eval AS (
        SELECT
            p.id_soal,
            (
                ea.id_soal IS NOT NULL
                AND p.revision = ea.revision
                AND (
                    ea.legacy_answer IS DISTINCT FROM p.norm_legacy
                    OR ea.is_doubt IS DISTINCT FROM p.is_doubt
                    OR ea.answer_json IS DISTINCT FROM p.ans_json
                )
            ) AS is_db_conflict,
            (
                ea.id_soal IS NOT NULL
                AND p.revision = ea.revision
                AND ea.legacy_answer IS NOT DISTINCT FROM p.norm_legacy
                AND ea.is_doubt IS NOT DISTINCT FROM p.is_doubt
                AND ea.answer_json IS NOT DISTINCT FROM p.ans_json
            ) AS is_replay,
            (ea.id_soal IS NOT NULL AND p.revision < ea.revision) AS is_stale
        FROM parsed p
        LEFT JOIN public.exam_answers ea
          ON ea.attempt_id = p_attempt_id
         AND ea.id_soal = p.id_soal
    ),
    all_conflicts AS (
        SELECT id_soal FROM intra_conflicts
        UNION
        SELECT id_soal FROM db_eval WHERE is_db_conflict
    )
    SELECT
        COALESCE((SELECT jsonb_agg(c.id_soal ORDER BY c.id_soal) FROM all_conflicts c), '[]'::jsonb),
        COALESCE((SELECT count(*)::int FROM db_eval WHERE is_replay), 0),
        COALESCE((SELECT count(*)::int FROM db_eval WHERE is_stale), 0)
    INTO v_conflicts, v_idempotent, v_stale;

    IF jsonb_array_length(v_conflicts) > 0 THEN
        RETURN jsonb_build_object(
            'ok', FALSE,
            'error_code', 'EQUAL_REVISION_CONFLICT',
            'conflicting_question_ids', v_conflicts,
            'upserted_count', 0,
            'idempotent_replays', v_idempotent,
            'stale_rejected', v_stale
        );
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
         AND q.archived_at IS NULL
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
    WHERE public.exam_answers.revision < EXCLUDED.revision;

    GET DIAGNOSTICS v_upserted = ROW_COUNT;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'upserted_count', v_upserted,
        'idempotent_replays', v_idempotent,
        'stale_rejected', v_stale,
        'conflicting_question_ids', '[]'::jsonb
    );
END;
$$;

REVOKE ALL ON FUNCTION public._merge_answer_payload_detailed(UUID, TEXT, JSONB, TEXT)
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- ============================================================================
-- 3. Proctor Unlock Token Lifecycle (Issue + 5-Attempt Bounded Redeem + State)
-- ============================================================================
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
    v_role      TEXT := public.current_app_role();
    v_is_admin  BOOLEAN := (v_role = 'ADMIN');
    v_ea        public.exam_attempts%ROWTYPE;
    v_vs        public.violation_states%ROWTYPE;
    v_purpose   TEXT := upper(btrim(COALESCE(p_purpose, '')));
    v_ttl       INT := LEAST(60, GREATEST(1, COALESCE(p_ttl_minutes, 10)));
    v_now       TIMESTAMPTZ := now();
    v_expires   TIMESTAMPTZ;
    v_raw_int   BIGINT;
    v_code      TEXT;
    v_hash      TEXT;
    v_student   public.students%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL OR NOT (v_is_admin OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;

    IF v_purpose NOT IN ('VIOLATION', 'REENTRY') THEN
        RAISE EXCEPTION 'Tujuan token tidak valid (%). Gunakan VIOLATION atau REENTRY', p_purpose
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: hanya Admin atau Pengawas ruang terkait yang dapat menerbitkan token'
            USING ERRCODE = '42501';
    END IF;

    IF v_ea.mode <> 'OFFICIAL' THEN
        RAISE EXCEPTION 'Token pengawas hanya berlaku untuk Ujian Resmi' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.violation_states (attempt_id)
    VALUES (p_attempt_id)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RAISE EXCEPTION 'Peserta sudah selesai atau diberhentikan; lakukan Reset Peserta terlebih dahulu bila perlu'
            USING ERRCODE = '42501';
    END IF;

    IF NOT v_vs.is_blocked THEN
        RAISE EXCEPTION 'Peserta tidak sedang diblokir; token tidak perlu diterbitkan'
            USING ERRCODE = '42501';
    END IF;

    IF v_purpose = 'REENTRY' AND v_vs.pending_reason = 'VIOLATION_TOKEN_REQUIRED' THEN
        RAISE EXCEPTION 'Peserta terkunci karena pelanggaran; wajib gunakan Token Pelanggaran, bukan Token Re-entry'
            USING ERRCODE = '42501';
    END IF;

    IF v_purpose = 'VIOLATION' AND v_vs.pending_reason = 'REENTRY_REQUIRED' THEN
        RAISE EXCEPTION 'Peserta hanya membutuhkan Token Re-entry; gunakan tujuan REENTRY agar kuota pelanggaran tidak terpotong'
            USING ERRCODE = '42501';
    END IF;

    IF v_purpose = 'VIOLATION' AND v_vs.violation_tokens_used >= 3 THEN
        RAISE EXCEPTION 'Jatah 3 Token Pelanggaran telah habis' USING ERRCODE = '42501';
    END IF;

    v_raw_int := (('x' || substr(md5(gen_random_uuid()::text || clock_timestamp()::text), 1, 8))::bit(32)::bigint & 2147483647);
    v_code := lpad(((v_raw_int % 900000) + 100000)::text, 6, '0');
    v_hash := encode(pg_catalog.sha256(convert_to(v_code, 'UTF8')), 'hex');
    v_expires := v_now + make_interval(mins => v_ttl);

    UPDATE public.violation_states
    SET
        active_token_hash      = v_hash,
        token_purpose          = v_purpose,
        token_expires_at       = v_expires,
        failed_token_attempts  = 0,
        active_token_issued_at = v_now,
        token_locked_until     = NULL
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
        COALESCE(v_student.kelas, '-'),
        v_ea.ruang_id,
        'PROCTOR_ISSUE_TOKEN_' || v_purpose,
        'Token ' || v_purpose || ' diterbitkan (berlaku ' || v_ttl || ' menit, maks 5 percobaan)',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'purpose', v_purpose,
        'token_code', v_code,
        'expires_at', v_expires,
        'max_token_attempts', 5,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT) TO authenticated;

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
    v_id_siswa    TEXT := public.current_student_id();
    v_owner_id    TEXT;
    v_ea          public.exam_attempts%ROWTYPE;
    v_vs          public.violation_states%ROWTYPE;
    v_student     public.students%ROWTYPE;
    v_hash        TEXT;
    v_purpose     TEXT;
    v_nonce       TEXT;
    v_next_failed INT;
    v_now         TIMESTAMPTZ := now();
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND OR v_owner_id <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND OR v_vs.is_stopped OR v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') THEN
        RAISE EXCEPTION 'Sesi ujian sudah dihentikan atau selesai' USING ERRCODE = '42501';
    END IF;

    IF v_vs.active_token_hash IS NULL THEN
        RETURN jsonb_build_object(
            'redeemed', FALSE,
            'error_code', CASE
                WHEN v_vs.failed_token_attempts >= 5 THEN 'TOKEN_ATTEMPTS_EXHAUSTED'
                ELSE 'NO_ACTIVE_TOKEN'
            END,
            'attempts_used', v_vs.failed_token_attempts,
            'max_attempts', 5,
            'invalidated', (v_vs.failed_token_attempts >= 5),
            'message', CASE
                WHEN v_vs.failed_token_attempts >= 5
                THEN 'Batas 5 kali percobaan kode pembuka kunci tercapai; minta Pengawas Ruang menerbitkan kode 6 angka baru.'
                ELSE 'Belum ada kode pembuka kunci aktif; minta Pengawas Ruang menerbitkan kode 6 angka terlebih dahulu.'
            END,
            'server_now', v_now
        );
    END IF;

    IF v_vs.token_expires_at IS NULL OR v_vs.token_expires_at < v_now THEN
        UPDATE public.violation_states
        SET
            active_token_hash = NULL,
            token_purpose     = NULL,
            token_expires_at  = NULL
        WHERE attempt_id = p_attempt_id;

        RETURN jsonb_build_object(
            'redeemed', FALSE,
            'error_code', 'TOKEN_EXPIRED',
            'attempts_used', v_vs.failed_token_attempts,
            'max_attempts', 5,
            'invalidated', TRUE,
            'message', 'Kode pembuka kunci telah kedaluwarsa; minta Pengawas Ruang menerbitkan kode baru.',
            'server_now', v_now
        );
    END IF;

    v_hash := encode(pg_catalog.sha256(convert_to(btrim(COALESCE(p_token_code, '')), 'UTF8')), 'hex');

    IF v_vs.active_token_hash <> v_hash THEN
        v_next_failed := LEAST(100, COALESCE(v_vs.failed_token_attempts, 0) + 1);
        SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;

        IF v_next_failed >= 5 THEN
            UPDATE public.violation_states
            SET
                failed_token_attempts = v_next_failed,
                active_token_hash     = NULL,
                token_purpose         = NULL,
                token_expires_at      = NULL,
                token_locked_until    = v_now + interval '30 seconds'
            WHERE attempt_id = p_attempt_id;

            INSERT INTO public.violation_logs (
                id_pelanggaran,
                attempt_id,
                sesi_id,
                paket_id,
                id_siswa,
                nama,
                kelas,
                ruang_id,
                jenis,
                tingkat,
                keterangan,
                tindakan,
                actor_role,
                actor_user_id
            )
            VALUES (
                'PLG-' || replace(gen_random_uuid()::text, '-', ''),
                p_attempt_id,
                v_ea.sesi_id,
                v_ea.paket_id,
                v_ea.id_siswa,
                COALESCE(v_student.nama, v_ea.id_siswa),
                COALESCE(NULLIF(btrim(v_student.kelas), ''), '-'),
                v_ea.ruang_id,
                'PROCTOR_TOKEN_ATTEMPTS_EXHAUSTED',
                'TOKEN_INVALIDATED',
                'Kode 6 angka salah sebanyak 5 kali; token aktif dibatalkan otomatis demi keamanan',
                'TOKEN_DINONAKTIFKAN',
                'SISWA',
                (SELECT auth.uid())
            );

            RETURN jsonb_build_object(
                'redeemed', FALSE,
                'error_code', 'TOKEN_ATTEMPTS_EXHAUSTED',
                'attempts_used', v_next_failed,
                'max_attempts', 5,
                'invalidated', TRUE,
                'message', 'Batas 5 kali percobaan kode pembuka kunci tercapai; minta Pengawas Ruang menerbitkan kode 6 angka baru.',
                'server_now', v_now
            );
        END IF;

        UPDATE public.violation_states
        SET failed_token_attempts = v_next_failed
        WHERE attempt_id = p_attempt_id;

        RETURN jsonb_build_object(
            'redeemed', FALSE,
            'error_code', 'TOKEN_INVALID',
            'attempts_used', v_next_failed,
            'max_attempts', 5,
            'invalidated', FALSE,
            'message', format('Token tidak cocok atau sudah kedaluwarsa (percobaan gagal %s dari 5).', v_next_failed),
            'server_now', v_now
        );
    END IF;

    v_purpose := COALESCE(v_vs.token_purpose, 'REENTRY');
    IF v_purpose = 'VIOLATION' AND v_vs.violation_tokens_used >= 3 THEN
        RAISE EXCEPTION 'Jatah 3 Token Pelanggaran telah habis' USING ERRCODE = '42501';
    END IF;
    v_nonce := COALESCE(
        CASE WHEN COALESCE(btrim(p_new_continuity_nonce), '') ~ '^[A-Za-z0-9._:-]{16,128}$'
             THEN btrim(p_new_continuity_nonce) ELSE NULL END,
        gen_random_uuid()::text
    );

    UPDATE public.violation_states
    SET
        violation_tokens_used = CASE
            WHEN v_purpose = 'VIOLATION' THEN LEAST(3, violation_tokens_used + 1)
            ELSE violation_tokens_used
        END,
        reentry_tokens_used = CASE
            WHEN v_purpose = 'REENTRY' THEN reentry_tokens_used + 1
            ELSE reentry_tokens_used
        END,
        active_token_hash      = NULL,
        token_purpose          = NULL,
        token_expires_at       = NULL,
        active_token_issued_at = NULL,
        failed_token_attempts  = 0,
        token_locked_until     = NULL,
        pending_grace_until    = NULL,
        pending_reason         = NULL,
        is_blocked             = FALSE
    WHERE attempt_id = p_attempt_id
    RETURNING * INTO v_vs;

    UPDATE public.exam_attempts
    SET continuity_nonce = v_nonce
    WHERE id = p_attempt_id;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;

    INSERT INTO public.violation_logs (
        id_pelanggaran,
        attempt_id,
        sesi_id,
        paket_id,
        id_siswa,
        nama,
        kelas,
        ruang_id,
        jenis,
        tingkat,
        keterangan,
        tindakan,
        actor_role,
        actor_user_id
    )
    VALUES (
        'PLG-' || replace(gen_random_uuid()::text, '-', ''),
        p_attempt_id,
        v_ea.sesi_id,
        v_ea.paket_id,
        v_ea.id_siswa,
        COALESCE(v_student.nama, v_ea.id_siswa),
        COALESCE(NULLIF(btrim(v_student.kelas), ''), '-'),
        v_ea.ruang_id,
        'REDEEM_TOKEN_' || v_purpose,
        CASE WHEN v_purpose = 'VIOLATION' THEN 'PEMULIHAN_PELANGGARAN' ELSE 'PEMULIHAN_REENTRY' END,
        'Siswa berhasil membuka kunci dengan token ' || v_purpose,
        'DIBUKA_PENGAWAS',
        'SISWA',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'redeemed', TRUE,
        'purpose', v_purpose,
        'attempt_id', p_attempt_id,
        'continuity_nonce', v_nonce,
        'violation_count', v_vs.violation_count,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'failed_token_attempts', 0,
        'max_token_attempts', 5,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) TO authenticated;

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
    v_now      TIMESTAMPTZ := now();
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

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id;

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

-- ============================================================================
-- 4. Append-Only Integrity Events Table (`AC-01..04`, `DI-01..05`) & RPC
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.exam_integrity_events (
    id                    BIGSERIAL PRIMARY KEY,
    event_uuid            UUID NOT NULL UNIQUE,
    attempt_id            UUID NOT NULL REFERENCES public.exam_attempts(id) ON DELETE CASCADE,
    session_id            UUID,
    id_siswa              TEXT NOT NULL CHECK (btrim(id_siswa) <> ''),
    event_category        TEXT NOT NULL CHECK (
        event_category IN ('NON_CHEATING_SIGNAL', 'DEVICE_INTEGRITY', 'VIOLATION_SIGNAL', 'SUPERVISED_RECOVERY')
    ),
    signal_code           TEXT NOT NULL CHECK (btrim(signal_code) <> ''),
    client_type           TEXT NOT NULL DEFAULT 'WEB_BROWSER' CHECK (
        client_type IN ('WEB_BROWSER', 'ANDROID_APP', 'IOS_APP', 'WINDOWS_APP', 'MACOS_APP', 'ADMIN_STAFF')
    ),
    device_id             TEXT,
    claimed_signals       JSONB NOT NULL DEFAULT '{}'::jsonb,
    server_verdict        TEXT NOT NULL CHECK (
        server_verdict IN ('ACCEPTED_NO_PENALTY', 'GRACE_PENDING', 'BLOCKED_VERIFICATION_REQUIRED', 'ALREADY_BLOCKED', 'ALREADY_FINALIZED', 'REJECTED')
    ),
    trust_level           TEXT NOT NULL CHECK (
        trust_level IN ('SERVER_VERIFIED', 'UNVERIFIED_CLIENT_CLAIM', 'UNKNOWN', 'UNAVAILABLE')
    ),
    penalty_applied       BOOLEAN NOT NULL DEFAULT FALSE,
    violation_count_after INT NOT NULL DEFAULT 0 CHECK (violation_count_after >= 0),
    metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
    actor_user_id         UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sl4_integrity_events_attempt_created
    ON public.exam_integrity_events (attempt_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sl4_integrity_events_siswa_created
    ON public.exam_integrity_events (id_siswa, created_at DESC);

DROP TRIGGER IF EXISTS trg_exam_integrity_events_append_only ON public.exam_integrity_events;
CREATE TRIGGER trg_exam_integrity_events_append_only
    BEFORE UPDATE OR DELETE ON public.exam_integrity_events
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.exam_integrity_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.exam_integrity_events
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON SEQUENCE public.exam_integrity_events_id_seq
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT ON TABLE public.exam_integrity_events TO authenticated;

DROP POLICY IF EXISTS exam_integrity_events_select_policy ON public.exam_integrity_events;
CREATE POLICY exam_integrity_events_select_policy ON public.exam_integrity_events
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            (SELECT public.is_student())
            AND id_siswa = (SELECT public.current_student_id())
        )
        OR (
            (SELECT public.is_proctor())
            AND public.is_proctor_for_attempt(attempt_id)
        )
    );

CREATE OR REPLACE FUNCTION public.rpc_record_exam_integrity_event(
    p_attempt_id UUID,
    p_event_uuid UUID,
    p_event_category TEXT,
    p_signal_code TEXT,
    p_client_type TEXT DEFAULT 'WEB_BROWSER',
    p_device_id TEXT DEFAULT NULL,
    p_signals JSONB DEFAULT '{}'::jsonb,
    p_grace_seconds INT DEFAULT 25,
    p_final_answers JSONB DEFAULT '[]'::jsonb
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
    v_category     TEXT := upper(btrim(COALESCE(p_event_category, '')));
    v_signal       TEXT := upper(btrim(COALESCE(p_signal_code, '')));
    v_client_type  TEXT := upper(btrim(COALESCE(NULLIF(p_client_type, ''), 'WEB_BROWSER')));
    v_device_id    TEXT := NULLIF(left(btrim(COALESCE(p_device_id, '')), 128), '');
    v_signals      JSONB := CASE WHEN jsonb_typeof(p_signals) = 'object' THEN p_signals ELSE '{}'::jsonb END;
    v_ea           public.exam_attempts%ROWTYPE;
    v_vs           public.violation_states%ROWTYPE;
    v_existing_ev  public.exam_integrity_events%ROWTYPE;
    v_student      public.students%ROWTYPE;
    v_now          TIMESTAMPTZ := now();
    v_grace        INT := LEAST(60, GREATEST(5, COALESCE(p_grace_seconds, 25)));
    v_verdict      TEXT;
    v_trust        TEXT;
    v_penalty      BOOLEAN := FALSE;
    v_merged       INT := 0;
    v_di_compromised BOOLEAN := FALSE;
    v_attest_state TEXT := upper(btrim(COALESCE(v_signals ->> 'attestation_state', 'UNAVAILABLE')));
    v_actor_role   TEXT;
    v_session_uuid UUID;
    v_claims       JSONB;
    v_sid_text     TEXT;
    v_merge_res    JSONB;
    v_sig_reset_at_txt TEXT;
    v_sig_reset_at TIMESTAMPTZ;
    v_sig_reset_cnt_txt TEXT;
    v_sig_reset_cnt INT;
    v_sig_nonce    TEXT;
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

    -- AC-03 / DI-02: Strictly reject any invasive surveillance payload keys server-side!
    IF v_signals ?| ARRAY[
        'camera', 'camera_frame', 'camera_stream', 'getUserMedia_video',
        'microphone', 'audio_stream', 'getUserMedia_audio',
        'biometric', 'face_recognition', 'facial_embedding',
        'screen_recording', 'continuous_screen_capture',
        'personal_files', 'file_scan', 'mdm_device_owner'
    ] THEN
        RAISE EXCEPTION 'Sinyal pengawasan invasif (kamera/mikrofon/biometrik/berkas pribadi/rekaman layar kontinu) dilarang mutlak oleh kebijakan AC-03/DI-02.'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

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

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    -- Check event_uuid idempotency AFTER attempt ownership authorization & lock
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
            'answers_preserved', TRUE,
            'merged_answers', 0,
            'server_now', v_now
        );
    END IF;

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    v_claims := auth.jwt();
    v_sid_text := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    IF v_sid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_session_uuid := v_sid_text::uuid;
    END IF;

    v_actor_role := CASE
        WHEN v_role IN ('SISWA', 'PENGAWAS', 'ADMIN') THEN v_role
        ELSE 'SYSTEM'
    END;

    -- Determine server-authoritative trust classification (NEVER promote UNKNOWN/UNAVAILABLE to verified!)
    IF v_is_admin OR v_role = 'PENGAWAS' THEN
        v_trust := 'SERVER_VERIFIED';
    ELSIF v_attest_state IN ('UNAVAILABLE', 'NOT_SUPPORTED', '') AND v_client_type = 'WEB_BROWSER' THEN
        v_trust := 'UNAVAILABLE';
    ELSIF v_attest_state = 'UNKNOWN' THEN
        v_trust := 'UNKNOWN';
    ELSE
        v_trust := 'UNVERIFIED_CLIENT_CLAIM';
    END IF;

    -- Preserve any unsaved answers first whenever student still IN_PROGRESS AND guards pass (DI-04 + F15)
    IF p_final_answers IS NOT NULL
       AND jsonb_typeof(p_final_answers) = 'array'
       AND jsonb_array_length(p_final_answers) > 0
    THEN
        IF v_role <> 'SISWA' THEN
            RAISE EXCEPTION 'Akses ditolak: hanya peserta ujian aktif yang dapat mengirim draf jawaban.'
                USING ERRCODE = '42501';
        END IF;

        IF v_ea.status <> 'IN_PROGRESS' OR COALESCE(v_vs.is_stopped, FALSE) THEN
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

        v_sig_reset_at_txt := NULLIF(btrim(COALESCE(v_signals ->> 'expected_answer_reset_at', '')), '');
        IF v_sig_reset_at_txt IS NOT NULL THEN
            BEGIN
                v_sig_reset_at := v_sig_reset_at_txt::timestamptz;
            EXCEPTION WHEN OTHERS THEN
                RAISE EXCEPTION 'Format expected_answer_reset_at pada sinyal tidak valid.' USING ERRCODE = '22023';
            END;
        END IF;

        IF v_ea.answer_reset_at IS NOT NULL
           AND (v_sig_reset_at IS NULL OR v_sig_reset_at < v_ea.answer_reset_at)
        THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'STALE_BEFORE_RESET',
                'attempt_id', p_attempt_id,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        v_sig_reset_cnt_txt := NULLIF(btrim(COALESCE(v_signals ->> 'expected_reset_count', '')), '');
        IF v_sig_reset_cnt_txt IS NOT NULL THEN
            IF v_sig_reset_cnt_txt !~ '^\d{1,6}$' THEN
                RAISE EXCEPTION 'Format expected_reset_count pada sinyal tidak valid.' USING ERRCODE = '22023';
            END IF;
            v_sig_reset_cnt := v_sig_reset_cnt_txt::int;
        END IF;

        IF (COALESCE(v_ea.reset_count, 0) > 0 AND v_sig_reset_cnt IS DISTINCT FROM COALESCE(v_ea.reset_count, 0))
           OR (v_sig_reset_cnt IS NOT NULL AND v_sig_reset_cnt IS DISTINCT FROM COALESCE(v_ea.reset_count, 0))
        THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'RESET_GENERATION_MISMATCH',
                'attempt_id', p_attempt_id,
                'answer_reset_at', v_ea.answer_reset_at,
                'reset_count', COALESCE(v_ea.reset_count, 0),
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        v_sig_nonce := NULLIF(btrim(COALESCE(v_signals ->> 'continuity_nonce', '')), '');
        IF v_sig_nonce IS NOT NULL
           AND v_ea.continuity_nonce IS NOT NULL
           AND v_sig_nonce <> v_ea.continuity_nonce
        THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', 'CONTINUITY_NONCE_MISMATCH',
                'attempt_id', p_attempt_id,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;

        v_merge_res := public._merge_answer_payload_detailed(p_attempt_id, v_ea.paket_id, p_final_answers, 'VIOLATION_MERGE');
        IF NOT COALESCE((v_merge_res ->> 'ok')::boolean, FALSE) THEN
            RETURN jsonb_build_object(
                'recorded', FALSE,
                'error_code', COALESCE(v_merge_res ->> 'error_code', 'EQUAL_REVISION_CONFLICT'),
                'conflicting_question_ids', COALESCE(v_merge_res -> 'conflicting_question_ids', '[]'::jsonb),
                'attempt_id', p_attempt_id,
                'answers_preserved', TRUE,
                'merged_answers', 0,
                'server_now', v_now
            );
        END IF;
        v_merged := COALESCE((v_merge_res ->> 'upserted_count')::int, 0);
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        v_verdict := 'ALREADY_FINALIZED';
        v_penalty := FALSE;
    ELSIF v_category = 'NON_CHEATING_SIGNAL'
       OR v_signal IN (
           'NETWORK_OFFLINE', 'NETWORK_RECONNECT', 'NETWORK_SWITCH', 'WIFI_CELLULAR_SWITCH',
           'SCREEN_ROTATION', 'ORIENTATION_CHANGE', 'VIRTUAL_KEYBOARD', 'VISUAL_VIEWPORT_RESIZE',
           'ADDRESS_BAR_RESIZE', 'ACCESSIBILITY_TOOL', 'FONT_SCALE_CHANGE', 'IOS_NO_FULLSCREEN'
       )
    THEN
        -- AC-04: Explicit 0-penalty, 0-block, 0-answer-loss separation for non-cheating environment changes
        v_verdict := 'ACCEPTED_NO_PENALTY';
        v_penalty := FALSE;
        UPDATE public.violation_states
        SET last_heartbeat_at = v_now
        WHERE attempt_id = p_attempt_id;
    ELSIF v_category = 'DEVICE_INTEGRITY' THEN
        v_di_compromised :=
            COALESCE((v_signals ->> 'root_detected')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'jailbreak_detected')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'developer_mode')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'usb_debugging')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'wireless_debugging')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'emulator_detected')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'hooking_framework')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'bootloader_unlocked')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'binary_tampered')::boolean, FALSE)
            OR COALESCE((v_signals ->> 'tls_pin_failed')::boolean, FALSE)
            OR v_signal IN (
                'ROOT_DETECTED', 'JAILBREAK_DETECTED', 'USB_DEBUGGING_ACTIVE',
                'WIRELESS_DEBUGGING_ACTIVE', 'DEVELOPER_MODE_ACTIVE', 'EMULATOR_DETECTED',
                'HOOKING_FRAMEWORK_DETECTED', 'BOOTLOADER_UNLOCKED', 'BINARY_TAMPERED', 'TLS_PIN_FAILED'
            );

        IF v_ea.mode = 'OFFICIAL' AND v_ea.status = 'IN_PROGRESS' AND v_di_compromised THEN
            IF v_vs.is_blocked THEN
                v_verdict := 'ALREADY_BLOCKED';
                v_penalty := FALSE;
            ELSE
                UPDATE public.violation_states
                SET
                    is_blocked            = TRUE,
                    pending_grace_until   = NULL,
                    pending_reason        = 'VIOLATION_TOKEN_REQUIRED',
                    last_violation_reason = 'DI:' || v_signal,
                    last_heartbeat_at     = v_now
                WHERE attempt_id = p_attempt_id
                RETURNING * INTO v_vs;

                SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
                INSERT INTO public.violation_logs (
                    id_pelanggaran,
                    attempt_id,
                    sesi_id,
                    paket_id,
                    id_siswa,
                    nama,
                    kelas,
                    ruang_id,
                    jenis,
                    tingkat,
                    keterangan,
                    tindakan,
                    actor_role,
                    actor_user_id
                )
                VALUES (
                    'PLG-' || replace(gen_random_uuid()::text, '-', ''),
                    p_attempt_id,
                    v_ea.sesi_id,
                    v_ea.paket_id,
                    v_ea.id_siswa,
                    COALESCE(v_student.nama, v_ea.id_siswa),
                    COALESCE(NULLIF(btrim(v_student.kelas), ''), '-'),
                    v_ea.ruang_id,
                    'DI_' || v_signal,
                    'INTEGRITAS_PERANGKAT',
                    'Deteksi integritas perangkat (' || v_signal || '); jawaban siswa tersimpan aman',
                    'BLOKIR_BUTUH_TOKEN',
                    v_actor_role,
                    v_uid
                );

                v_verdict := 'BLOCKED_VERIFICATION_REQUIRED';
                v_penalty := TRUE;
            END IF;
        ELSE
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        END IF;
    ELSIF v_category = 'SUPERVISED_RECOVERY' THEN
        v_verdict := 'ACCEPTED_NO_PENALTY';
        v_penalty := FALSE;
    ELSE
        -- VIOLATION_SIGNAL
        IF v_ea.mode = 'PRACTICE' THEN
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        ELSIF v_vs.is_blocked THEN
            v_verdict := 'ALREADY_BLOCKED';
            v_penalty := FALSE;
        ELSIF v_ea.status = 'IN_PROGRESS' THEN
            UPDATE public.violation_states
            SET
                pending_grace_until   = COALESCE(pending_grace_until, v_now + make_interval(secs => v_grace)),
                pending_reason        = v_signal,
                last_violation_reason = v_signal,
                last_heartbeat_at     = v_now
            WHERE attempt_id = p_attempt_id
            RETURNING * INTO v_vs;

            v_verdict := 'GRACE_PENDING';
            v_penalty := FALSE;
        ELSE
            v_verdict := 'ACCEPTED_NO_PENALTY';
            v_penalty := FALSE;
        END IF;
    END IF;

    INSERT INTO public.exam_integrity_events (
        event_uuid,
        attempt_id,
        session_id,
        id_siswa,
        event_category,
        signal_code,
        client_type,
        device_id,
        claimed_signals,
        server_verdict,
        trust_level,
        penalty_applied,
        violation_count_after,
        metadata,
        actor_user_id
    )
    VALUES (
        p_event_uuid,
        p_attempt_id,
        v_session_uuid,
        v_ea.id_siswa,
        v_category,
        v_signal,
        v_client_type,
        v_device_id,
        v_signals,
        v_verdict,
        v_trust,
        v_penalty,
        COALESCE(v_vs.violation_count, 0),
        jsonb_build_object(
            'merged_answers', v_merged,
            'mode', v_ea.mode,
            'grace_until', v_vs.pending_grace_until
        ),
        v_uid
    );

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
        'pending_grace_until', v_vs.pending_grace_until,
        'answers_preserved', TRUE,
        'merged_answers', v_merged,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB)
    TO authenticated;

-- ============================================================================
-- 5. Supervised Answer Reconcile RPC (Device Transfer / Offline Drain Safe)
-- ============================================================================
DROP FUNCTION IF EXISTS public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION public.rpc_reconcile_supervised_answers(
    p_attempt_id UUID,
    p_answers JSONB,
    p_continuity_nonce TEXT DEFAULT NULL,
    p_expected_answer_reset_at TIMESTAMPTZ DEFAULT NULL,
    p_expected_reset_count INT DEFAULT NULL,
    p_recovery_transfer_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role         TEXT := public.current_app_role();
    v_uid          UUID := (SELECT auth.uid());
    v_claims       JSONB := auth.jwt();
    v_sid_text     TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid          UUID;
    v_ea           public.exam_attempts%ROWTYPE;
    v_vs           public.violation_states%ROWTYPE;
    v_student      public.students%ROWTYPE;
    v_transfer     auth.session_transfer_records%ROWTYPE;
    v_now          TIMESTAMPTZ := now();
    v_req_nonce    TEXT := NULLIF(btrim(COALESCE(p_continuity_nonce, '')), '');
    v_rotate_nonce BOOLEAN := FALSE;
    v_merge_res    JSONB;
    v_merged       INT := 0;
    v_replays      INT := 0;
    v_stale        INT := 0;
    v_max_rev      INT := 0;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF v_role IS NULL OR v_uid IS NULL OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak untuk rekonsiliasi jawaban.' USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    -- F15: Remove unrestricted staff editing; ONLY authenticated student owner may reconcile answers
    IF v_role <> 'SISWA' THEN
        RAISE EXCEPTION 'Akses ditolak: staf (ADMIN/PENGAWAS) dilarang menyunting atau menyisipkan jawaban peserta.'
            USING ERRCODE = '42501';
    END IF;

    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RAISE EXCEPTION 'Payload jawaban (p_answers) wajib berupa array JSON.' USING ERRCODE = '22023';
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

    -- F15: NEVER merge answers while attempt is blocked or holding unresolved violation grace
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

    -- F15: Authoritative server deadline fence (+15s standard flush grace, matching rpc_save_answer_batch)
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

    -- F15: Dual reset fence (answer_reset_at timestamp AND reset_count generation)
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

    -- F15: Enforce continuity_nonce or verified recovery grant in auth.session_transfer_records
    IF p_recovery_transfer_id IS NOT NULL THEN
        SELECT * INTO v_transfer
        FROM auth.session_transfer_records tr
        WHERE tr.id = p_recovery_transfer_id
          AND tr.target_user_id = v_uid
          AND tr.new_session_id = v_sid
          AND tr.status = 'COMPLETED'
          AND tr.hold_active = FALSE
          AND tr.transfer_ticket_consumed_at IS NOT NULL
          AND tr.completed_at IS NOT NULL
          AND tr.completed_at >= (v_now - interval '24 hours')
          AND (tr.exam_attempt_id IS NULL OR tr.exam_attempt_id = p_attempt_id);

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
        v_rotate_nonce := (v_req_nonce IS NOT NULL AND v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce);
    ELSIF v_req_nonce IS NULL OR v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce THEN
        SELECT * INTO v_transfer
        FROM auth.session_transfer_records tr
        WHERE tr.target_user_id = v_uid
          AND tr.new_session_id = v_sid
          AND tr.status = 'COMPLETED'
          AND tr.hold_active = FALSE
          AND tr.transfer_ticket_consumed_at IS NOT NULL
          AND tr.completed_at IS NOT NULL
          AND tr.completed_at >= (v_now - interval '24 hours')
          AND (tr.exam_attempt_id IS NULL OR tr.exam_attempt_id = p_attempt_id)
        ORDER BY tr.completed_at DESC
        LIMIT 1;

        IF NOT FOUND THEN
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
        v_rotate_nonce := (v_req_nonce IS NOT NULL AND v_req_nonce IS DISTINCT FROM v_ea.continuity_nonce);
    END IF;

    IF v_rotate_nonce AND (v_req_nonce IS NULL OR v_req_nonce !~ '^[A-Za-z0-9._:-]{8,128}$') THEN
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

    IF v_rotate_nonce THEN
        UPDATE public.exam_attempts
        SET continuity_nonce = v_req_nonce
        WHERE id = p_attempt_id
        RETURNING * INTO v_ea;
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
        format('Rekonsiliasi jawaban terkontrol (%s diperbarui, %s replay, %s usang ditolak, rev maks=%s)', v_merged, v_replays, v_stale, v_max_rev),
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

-- ============================================================================
-- 6. Exam Continuity State RPC (EC-01..04: ACTIVE vs INACTIVE; UNKNOWN in API)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_exam_continuity_status(
    p_period_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role            TEXT := public.current_app_role();
    v_period_id       TEXT := COALESCE(NULLIF(btrim(COALESCE(p_period_id, '')), ''), public.current_exam_period_id());
    v_now             TIMESTAMPTZ := now();
    v_active_attempts INT := 0;
    v_open_sessions   INT := 0;
    v_recent_hb       INT := 0;
    v_state           TEXT;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'PENGAWAS', 'GURU') THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin, Pengawas, atau Guru aktif yang dapat memeriksa status kontinuitas ujian.'
            USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int INTO v_active_attempts
    FROM public.exam_attempts ea
    WHERE ea.mode = 'OFFICIAL'
      AND ea.status = 'IN_PROGRESS'
      AND (v_period_id IS NULL OR ea.period_id IS NULL OR ea.period_id = v_period_id);

    SELECT count(*)::int INTO v_open_sessions
    FROM public.exam_sessions es
    WHERE es.status = 'AKTIF'
      AND es.archived_at IS NULL
      AND (v_period_id IS NULL OR es.period_id IS NULL OR es.period_id = v_period_id)
      AND v_now >= (((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') - interval '15 minutes')
      AND v_now <= (
          CASE
              WHEN es.jam_selesai IS NOT NULL AND es.jam_selesai > es.jam_mulai
                  THEN (es.tanggal + es.jam_selesai) AT TIME ZONE 'Asia/Jakarta'
              ELSE ((es.tanggal + es.jam_mulai) AT TIME ZONE 'Asia/Jakarta') + make_interval(mins => COALESCE(es.durasi_menit, 90))
          END
          + interval '15 minutes'
      );

    SELECT count(*)::int INTO v_recent_hb
    FROM public.exam_attempts ea
    JOIN public.violation_states vs ON vs.attempt_id = ea.id
    WHERE ea.mode = 'OFFICIAL'
      AND ea.status = 'IN_PROGRESS'
      AND vs.last_heartbeat_at IS NOT NULL
      AND vs.last_heartbeat_at >= (v_now - interval '5 minutes');

    v_state := CASE
        WHEN v_active_attempts > 0 OR v_open_sessions > 0 THEN 'ACTIVE'
        ELSE 'INACTIVE'
    END;

    RETURN jsonb_build_object(
        'continuity_state', v_state,
        'disruptive_ops_blocked', (v_state <> 'INACTIVE'),
        'active_in_progress_attempts', v_active_attempts,
        'open_official_sessions', v_open_sessions,
        'recent_active_heartbeats', v_recent_hb,
        'period_id', v_period_id,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_get_exam_continuity_status(TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_exam_continuity_status(TEXT) TO authenticated;

-- ============================================================================
-- 7. Append-Only Operational Action Audit (`ACX` + `UAR-CTL`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.operational_action_audit (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    actor_session_id         UUID REFERENCES auth.sessions(id) ON DELETE SET NULL,
    actor_role               TEXT NOT NULL CHECK (actor_role IN ('ADMIN', 'GURU', 'PENGAWAS')),
    actor_entity_id          TEXT,
    action_name              TEXT NOT NULL CHECK (btrim(action_name) <> ''),
    target_resource          TEXT NOT NULL CHECK (btrim(target_resource) <> ''),
    target_id                TEXT,
    affected_count           INT NOT NULL DEFAULT 1 CHECK (affected_count >= 0),
    confirmed_explicitly     BOOLEAN NOT NULL DEFAULT FALSE,
    reauth_verified          BOOLEAN NOT NULL DEFAULT FALSE,
    continuity_state_at_exec TEXT NOT NULL CHECK (continuity_state_at_exec IN ('ACTIVE', 'INACTIVE', 'UNKNOWN')),
    idempotency_key_hash     TEXT,
    request_fingerprint_hash TEXT,
    verification_status      TEXT NOT NULL CHECK (verification_status IN ('VERIFIED_COMMITTED', 'BLOCKED', 'FAILED')),
    response_summary         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (
        response_summary::text !~* '"(password|password_hash|initial_password|current_password|new_password|reauth_password|accessToken|refreshToken|refresh_token|transferTicket|transfer_ticket|kunci_jawaban|active_token_hash|token_code|secret)"\s*:'
    ),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.operational_action_audit
    ADD COLUMN IF NOT EXISTS actor_session_id UUID REFERENCES auth.sessions(id) ON DELETE SET NULL;
ALTER TABLE public.operational_action_audit
    ALTER COLUMN confirmed_explicitly SET DEFAULT FALSE;

DROP INDEX IF EXISTS public.uq_sl4_operational_action_idempotency;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sl4_operational_action_idempotency
    ON public.operational_action_audit (actor_user_id, actor_session_id, action_name, idempotency_key_hash)
    WHERE idempotency_key_hash IS NOT NULL AND verification_status = 'VERIFIED_COMMITTED';

CREATE INDEX IF NOT EXISTS idx_sl4_operational_action_actor_created
    ON public.operational_action_audit (actor_user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_operational_action_audit_append_only ON public.operational_action_audit;
CREATE TRIGGER trg_operational_action_audit_append_only
    BEFORE UPDATE OR DELETE ON public.operational_action_audit
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

ALTER TABLE public.operational_action_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.operational_action_audit
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT SELECT ON TABLE public.operational_action_audit TO authenticated;

DROP POLICY IF EXISTS operational_action_audit_select_policy ON public.operational_action_audit;
CREATE POLICY operational_action_audit_select_policy ON public.operational_action_audit
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR actor_user_id = (SELECT auth.uid())
    );

-- Atomic single-transaction idempotency reservation table (keeps operational_action_audit 100% immutable append-only)
CREATE TABLE IF NOT EXISTS public.operational_action_idempotency (
    actor_user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    actor_session_id         UUID NOT NULL REFERENCES auth.sessions(id) ON DELETE CASCADE,
    action_name              TEXT NOT NULL CHECK (btrim(action_name) <> ''),
    idempotency_key_hash     TEXT NOT NULL CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
    request_fingerprint_hash TEXT NOT NULL CHECK (request_fingerprint_hash ~ '^[0-9a-f]{64}$'),
    status                   TEXT NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'COMPLETED')),
    response_status          INT NOT NULL DEFAULT 200,
    response_summary         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (
        response_summary::text !~* '"(password|password_hash|initial_password|current_password|new_password|reauth_password|accessToken|refreshToken|refresh_token|transferTicket|transfer_ticket|kunci_jawaban|active_token_hash|token_code|secret)"\s*:'
    ),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at             TIMESTAMPTZ,
    expires_at               TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
    PRIMARY KEY (actor_user_id, actor_session_id, action_name, idempotency_key_hash)
);

CREATE INDEX IF NOT EXISTS idx_sl4_op_action_idempotency_expires
    ON public.operational_action_idempotency (expires_at);

ALTER TABLE public.operational_action_idempotency ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.operational_action_idempotency
    FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_claim_operational_action_idempotency(
    p_action_name TEXT,
    p_idempotency_key_hash TEXT,
    p_request_fingerprint_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role     TEXT := public.current_app_role();
    v_uid      UUID := (SELECT auth.uid());
    v_claims   JSONB := auth.jwt();
    v_sid_text TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid      UUID;
    v_action   TEXT := upper(btrim(COALESCE(p_action_name, '')));
    v_key_hash TEXT := lower(NULLIF(btrim(COALESCE(p_idempotency_key_hash, '')), ''));
    v_fp_hash  TEXT := lower(NULLIF(btrim(COALESCE(p_request_fingerprint_hash, '')), ''));
    v_now      TIMESTAMPTZ := now();
    v_row      public.operational_action_idempotency%ROWTYPE;
    v_attempt  INT;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS')
       OR v_uid IS NULL
       OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak: sesi staf aktif diperlukan.' USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    IF v_key_hash IS NULL THEN
        RETURN jsonb_build_object('claimed', FALSE, 'replay', FALSE, 'conflict', FALSE);
    END IF;

    IF v_key_hash !~ '^[0-9a-f]{64}$'
       OR v_fp_hash IS NULL
       OR v_fp_hash !~ '^[0-9a-f]{64}$'
       OR v_action = ''
    THEN
        RETURN jsonb_build_object('claimed', FALSE, 'replay', FALSE, 'conflict', TRUE, 'code', 'INPUT_INVALID');
    END IF;

    DELETE FROM public.operational_action_idempotency
    WHERE actor_user_id = v_uid
      AND actor_session_id = v_sid
      AND action_name = v_action
      AND idempotency_key_hash = v_key_hash
      AND expires_at <= v_now;

    FOR v_attempt IN 1..5 LOOP
        INSERT INTO public.operational_action_idempotency (
            actor_user_id,
            actor_session_id,
            action_name,
            idempotency_key_hash,
            request_fingerprint_hash,
            status,
            response_status,
            response_summary,
            expires_at
        ) VALUES (
            v_uid,
            v_sid,
            v_action,
            v_key_hash,
            v_fp_hash,
            'RESERVED',
            200,
            '{}'::jsonb,
            v_now + interval '24 hours'
        )
        ON CONFLICT (actor_user_id, actor_session_id, action_name, idempotency_key_hash) DO NOTHING
        RETURNING * INTO v_row;

        IF FOUND THEN
            RETURN jsonb_build_object('claimed', TRUE, 'replay', FALSE, 'conflict', FALSE);
        END IF;

        SELECT * INTO v_row
        FROM public.operational_action_idempotency o
        WHERE o.actor_user_id = v_uid
          AND o.actor_session_id = v_sid
          AND o.action_name = v_action
          AND o.idempotency_key_hash = v_key_hash
        FOR UPDATE;

        IF NOT FOUND THEN
            CONTINUE;
        END IF;

        IF v_row.expires_at <= v_now THEN
            DELETE FROM public.operational_action_idempotency
            WHERE actor_user_id = v_uid
              AND actor_session_id = v_sid
              AND action_name = v_action
              AND idempotency_key_hash = v_key_hash;
            CONTINUE;
        END IF;

        IF v_row.request_fingerprint_hash IS DISTINCT FROM v_fp_hash THEN
            RETURN jsonb_build_object(
                'claimed', FALSE,
                'replay', FALSE,
                'conflict', TRUE,
                'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'
            );
        END IF;

        IF v_row.status = 'COMPLETED' THEN
            RETURN jsonb_build_object(
                'claimed', FALSE,
                'replay', TRUE,
                'conflict', FALSE,
                'response_status', v_row.response_status,
                'response_summary', v_row.response_summary,
                'completed_at', v_row.completed_at
            );
        END IF;

        RETURN jsonb_build_object(
            'claimed', FALSE,
            'replay', FALSE,
            'conflict', TRUE,
            'code', 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
        );
    END LOOP;

    RETURN jsonb_build_object(
        'claimed', FALSE,
        'replay', FALSE,
        'conflict', TRUE,
        'code', 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_claim_operational_action_idempotency(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_claim_operational_action_idempotency(TEXT, TEXT, TEXT)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_finalize_operational_action_idempotency(
    p_action_name TEXT,
    p_idempotency_key_hash TEXT,
    p_request_fingerprint_hash TEXT,
    p_response_status INT DEFAULT 200,
    p_response_summary JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role     TEXT := public.current_app_role();
    v_uid      UUID := (SELECT auth.uid());
    v_claims   JSONB := auth.jwt();
    v_sid_text TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid      UUID;
    v_action   TEXT := upper(btrim(COALESCE(p_action_name, '')));
    v_key_hash TEXT := lower(NULLIF(btrim(COALESCE(p_idempotency_key_hash, '')), ''));
    v_fp_hash  TEXT := lower(NULLIF(btrim(COALESCE(p_request_fingerprint_hash, '')), ''));
    v_now      TIMESTAMPTZ := now();
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS')
       OR v_uid IS NULL
       OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak: sesi staf aktif diperlukan.' USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    IF v_key_hash IS NULL THEN
        RETURN jsonb_build_object('finalized', FALSE);
    END IF;

    UPDATE public.operational_action_idempotency
    SET
        status           = 'COMPLETED',
        response_status  = COALESCE(p_response_status, 200),
        response_summary = CASE WHEN jsonb_typeof(p_response_summary) = 'object' THEN p_response_summary ELSE '{}'::jsonb END,
        completed_at     = v_now
    WHERE actor_user_id = v_uid
      AND actor_session_id = v_sid
      AND action_name = v_action
      AND idempotency_key_hash = v_key_hash
      AND request_fingerprint_hash = v_fp_hash
      AND status = 'RESERVED';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Reservasi idempotensi ACX tidak cocok atau belum diklaim dalam transaksi ini.'
            USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object('finalized', TRUE, 'completed_at', v_now);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_finalize_operational_action_idempotency(TEXT, TEXT, TEXT, INT, JSONB)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_operational_action_idempotency(TEXT, TEXT, TEXT, INT, JSONB)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_check_operational_action_idempotency(
    p_action_name TEXT,
    p_idempotency_key_hash TEXT,
    p_request_fingerprint_hash TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role     TEXT := public.current_app_role();
    v_uid      UUID := (SELECT auth.uid());
    v_claims   JSONB := auth.jwt();
    v_sid_text TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid      UUID;
    v_action   TEXT := upper(btrim(COALESCE(p_action_name, '')));
    v_key_hash TEXT := lower(NULLIF(btrim(COALESCE(p_idempotency_key_hash, '')), ''));
    v_fp_hash  TEXT := lower(NULLIF(btrim(COALESCE(p_request_fingerprint_hash, '')), ''));
    v_row      public.operational_action_idempotency%ROWTYPE;
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS')
       OR v_uid IS NULL
       OR v_sid_text IS NULL
       OR v_sid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN
        RAISE EXCEPTION 'Akses ditolak: peran staf aktif diperlukan.' USING ERRCODE = '42501';
    END IF;
    v_sid := v_sid_text::uuid;

    IF v_key_hash IS NULL THEN
        RETURN jsonb_build_object('replay', FALSE, 'conflict', FALSE);
    END IF;

    SELECT * INTO v_row
    FROM public.operational_action_idempotency o
    WHERE o.actor_user_id = v_uid
      AND o.actor_session_id = v_sid
      AND o.action_name = v_action
      AND o.idempotency_key_hash = v_key_hash
      AND o.expires_at > now()
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('replay', FALSE, 'conflict', FALSE);
    END IF;

    IF v_fp_hash IS NOT NULL AND v_row.request_fingerprint_hash IS DISTINCT FROM v_fp_hash THEN
        RETURN jsonb_build_object(
            'replay', FALSE,
            'conflict', TRUE,
            'code', 'IDEMPOTENCY_KEY_REUSE_CONFLICT'
        );
    END IF;

    IF v_row.status <> 'COMPLETED' THEN
        RETURN jsonb_build_object('replay', FALSE, 'conflict', FALSE);
    END IF;

    RETURN jsonb_build_object(
        'replay', TRUE,
        'conflict', FALSE,
        'response_status', v_row.response_status,
        'response_summary', v_row.response_summary,
        'created_at', v_row.created_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_check_operational_action_idempotency(TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_check_operational_action_idempotency(TEXT, TEXT, TEXT)
    TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_record_operational_action_audit(
    p_action_name TEXT,
    p_target_resource TEXT,
    p_target_id TEXT DEFAULT NULL,
    p_affected_count INT DEFAULT 1,
    p_confirmed_explicitly BOOLEAN DEFAULT FALSE,
    p_reauth_verified BOOLEAN DEFAULT FALSE,
    p_continuity_state TEXT DEFAULT 'INACTIVE',
    p_idempotency_key_hash TEXT DEFAULT NULL,
    p_request_fingerprint_hash TEXT DEFAULT NULL,
    p_verification_status TEXT DEFAULT 'VERIFIED_COMMITTED',
    p_response_summary JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT := public.current_app_role();
    v_uid       UUID := (SELECT auth.uid());
    v_claims    JSONB := auth.jwt();
    v_sid_text  TEXT := NULLIF(btrim(COALESCE(v_claims ->> 'sid', '')), '');
    v_sid       UUID;
    v_entity_id TEXT;
    v_action    TEXT := upper(btrim(COALESCE(p_action_name, '')));
    v_resource  TEXT := btrim(COALESCE(p_target_resource, ''));
    v_cont      TEXT := upper(btrim(COALESCE(p_continuity_state, 'INACTIVE')));
    v_vstatus   TEXT := upper(btrim(COALESCE(p_verification_status, 'VERIFIED_COMMITTED')));
    v_audit_id  UUID;
    v_now       TIMESTAMPTZ := now();
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS') OR v_uid IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin, Guru, atau Pengawas aktif yang dapat mencatat audit tindakan.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_sid := v_sid_text::uuid;
    END IF;

    IF v_action = '' OR v_resource = '' THEN
        RAISE EXCEPTION 'action_name dan target_resource wajib diisi.' USING ERRCODE = '22023';
    END IF;

    IF v_cont NOT IN ('ACTIVE', 'INACTIVE', 'UNKNOWN') THEN
        v_cont := 'UNKNOWN';
    END IF;
    IF v_vstatus NOT IN ('VERIFIED_COMMITTED', 'BLOCKED', 'FAILED') THEN
        v_vstatus := 'FAILED';
    END IF;

    SELECT ur.linked_entity_id INTO v_entity_id
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid AND ur.active = TRUE
    LIMIT 1;

    INSERT INTO public.operational_action_audit (
        actor_user_id,
        actor_session_id,
        actor_role,
        actor_entity_id,
        action_name,
        target_resource,
        target_id,
        affected_count,
        confirmed_explicitly,
        reauth_verified,
        continuity_state_at_exec,
        idempotency_key_hash,
        request_fingerprint_hash,
        verification_status,
        response_summary
    )
    VALUES (
        v_uid,
        v_sid,
        v_role,
        v_entity_id,
        v_action,
        v_resource,
        NULLIF(btrim(COALESCE(p_target_id, '')), ''),
        GREATEST(0, COALESCE(p_affected_count, 1)),
        COALESCE(p_confirmed_explicitly, FALSE),
        COALESCE(p_reauth_verified, FALSE),
        v_cont,
        NULLIF(btrim(COALESCE(p_idempotency_key_hash, '')), ''),
        NULLIF(btrim(COALESCE(p_request_fingerprint_hash, '')), ''),
        v_vstatus,
        CASE WHEN jsonb_typeof(p_response_summary) = 'object' THEN p_response_summary ELSE '{}'::jsonb END
    )
    RETURNING id INTO v_audit_id;

    RETURN jsonb_build_object(
        'recorded', TRUE,
        'audit_id', v_audit_id,
        'actor_role', v_role,
        'verification_status', v_vstatus,
        'server_now', v_now
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_record_operational_action_audit(TEXT, TEXT, TEXT, INT, BOOLEAN, BOOLEAN, TEXT, TEXT, TEXT, TEXT, JSONB)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_record_operational_action_audit(TEXT, TEXT, TEXT, INT, BOOLEAN, BOOLEAN, TEXT, TEXT, TEXT, TEXT, JSONB)
    TO authenticated;

-- ============================================================================
-- 8. Targeted SL4 Performance & Continuity Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_sl4_exam_attempts_official_in_progress
    ON public.exam_attempts (period_id, sesi_id, id_siswa)
    WHERE mode = 'OFFICIAL' AND status = 'IN_PROGRESS';
