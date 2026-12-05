-- Migration 3: Transactional Exam RPCs, Server-Authoritative Timers, Normalization & Anti-Drift Scoring
-- Fixes CRIT-03 (violation 4th-strike answer merge + revision monotonicity),
-- CRIT-04 (ACID row locking with SELECT ... FOR UPDATE),
-- CRIT-05 (session continuity & re-entry separation without volatile cache dependency),
-- HIGH-01 (deterministic per-attempt md5 question ordering),
-- HIGH-03 (canonical PG/PGK/BS JSONB normalization),
-- HIGH-04 (BS "-,-,-" blank treated as tidak_dijawab / KOSONG, never SALAH),
-- HIGH-05 (persistent is_doubt per answer),
-- HIGH-06 (authoritative server_now / deadline_at enforcement),
-- and V3.10-V3.11 clean reset preserving violation_logs.

-- ============================================================================
-- 1. Pure Normalization & Scoring Helpers
-- ============================================================================
CREATE OR REPLACE FUNCTION public.normalize_answer_key(p_jenis TEXT, p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis TEXT := upper(btrim(COALESCE(p_jenis, '')));
    v_raw   TEXT := COALESCE(p_raw, '');
    v_res   TEXT;
BEGIN
    IF v_jenis = 'PG' THEN
        v_raw := upper(btrim(v_raw));
        IF v_raw = '-' THEN
            RETURN '';
        END IF;
        RETURN v_raw;
    ELSIF v_jenis = 'PGK' THEN
        SELECT COALESCE(string_agg(tok, ',' ORDER BY tok), '')
        INTO v_res
        FROM (
            SELECT DISTINCT upper(btrim(part)) AS tok
            FROM unnest(string_to_array(v_raw, ',')) AS part
            WHERE btrim(part) <> '' AND btrim(part) <> '-'
        ) s;
        RETURN COALESCE(v_res, '');
    ELSIF v_jenis = 'BS' THEN
        IF btrim(v_raw) = '' THEN
            RETURN '';
        END IF;
        SELECT COALESCE(string_agg(
            CASE upper(btrim(part))
                WHEN 'B' THEN 'B'
                WHEN 'BENAR' THEN 'B'
                WHEN 'T' THEN 'B'
                WHEN 'TRUE' THEN 'B'
                WHEN 'S' THEN 'S'
                WHEN 'SALAH' THEN 'S'
                WHEN 'F' THEN 'S'
                WHEN 'FALSE' THEN 'S'
                ELSE '-'
            END,
            ',' ORDER BY ord
        ), '')
        INTO v_res
        FROM unnest(string_to_array(v_raw, ',')) WITH ORDINALITY AS u(part, ord);
        RETURN COALESCE(v_res, '');
    END IF;
    RETURN upper(btrim(v_raw));
END;
$$;

CREATE OR REPLACE FUNCTION public.normalize_student_answer(
    p_jenis TEXT,
    p_answer_json JSONB,
    p_legacy TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis TEXT := upper(btrim(COALESCE(p_jenis, '')));
    v_res   TEXT;
BEGIN
    IF p_answer_json IS NOT NULL AND jsonb_typeof(p_answer_json) = 'object' THEN
        IF v_jenis = 'PG' THEN
            IF p_answer_json ? 'value' THEN
                RETURN public.normalize_answer_key('PG', p_answer_json->>'value');
            END IF;
        ELSIF v_jenis = 'PGK' THEN
            IF jsonb_typeof(p_answer_json->'values') = 'array' THEN
                SELECT COALESCE(string_agg(tok, ',' ORDER BY tok), '')
                INTO v_res
                FROM (
                    SELECT DISTINCT upper(btrim(elem)) AS tok
                    FROM jsonb_array_elements_text(p_answer_json->'values') AS elem
                    WHERE elem IS NOT NULL AND btrim(elem) <> '' AND btrim(elem) <> '-'
                ) s;
                RETURN COALESCE(v_res, '');
            ELSIF p_answer_json ? 'value' THEN
                RETURN public.normalize_answer_key('PGK', p_answer_json->>'value');
            END IF;
        ELSIF v_jenis = 'BS' THEN
            IF jsonb_typeof(p_answer_json->'values') = 'array' THEN
                SELECT COALESCE(string_agg(
                    CASE upper(btrim(COALESCE(elem, '')))
                        WHEN 'B' THEN 'B'
                        WHEN 'BENAR' THEN 'B'
                        WHEN 'T' THEN 'B'
                        WHEN 'TRUE' THEN 'B'
                        WHEN 'S' THEN 'S'
                        WHEN 'SALAH' THEN 'S'
                        WHEN 'F' THEN 'S'
                        WHEN 'FALSE' THEN 'S'
                        ELSE '-'
                    END,
                    ',' ORDER BY ord
                ), '')
                INTO v_res
                FROM jsonb_array_elements_text(p_answer_json->'values') WITH ORDINALITY AS a(elem, ord);
                RETURN COALESCE(v_res, '');
            ELSIF p_answer_json ? 'value' THEN
                RETURN public.normalize_answer_key('BS', p_answer_json->>'value');
            END IF;
        END IF;
    END IF;

    RETURN public.normalize_answer_key(v_jenis, COALESCE(p_legacy, ''));
END;
$$;

CREATE OR REPLACE FUNCTION public.is_answer_blank(p_jenis TEXT, p_normalized TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_jenis TEXT := upper(btrim(COALESCE(p_jenis, '')));
    v_val   TEXT := btrim(COALESCE(p_normalized, ''));
BEGIN
    IF v_val = '' OR v_val = '-' THEN
        RETURN TRUE;
    END IF;

    IF v_jenis = 'BS' THEN
        RETURN NOT EXISTS (
            SELECT 1
            FROM unnest(string_to_array(v_val, ',')) AS part
            WHERE btrim(part) <> '' AND btrim(part) <> '-'
        );
    END IF;

    IF v_jenis = 'PGK' THEN
        RETURN NOT EXISTS (
            SELECT 1
            FROM unnest(string_to_array(v_val, ',')) AS part
            WHERE btrim(part) <> '' AND btrim(part) <> '-'
        );
    END IF;

    RETURN FALSE;
END;
$$;

-- ============================================================================
-- 2. Private Internal Merge & Final Scoring Helper (NOT directly callable)
-- ============================================================================
CREATE OR REPLACE FUNCTION public._merge_answer_payload(
    p_attempt_id UUID,
    p_paket_id TEXT,
    p_answers JSONB,
    p_default_source TEXT DEFAULT 'CLIENT_AUTOSAVE'
)
RETURNS INT
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_item          JSONB;
    v_id_soal       TEXT;
    v_jenis         TEXT;
    v_ans_json      JSONB;
    v_legacy        TEXT;
    v_is_doubt      BOOLEAN;
    v_revision      INT;
    v_source        TEXT;
    v_row_count     INT := 0;
    v_upserted      INT := 0;
BEGIN
    IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'array' THEN
        RETURN 0;
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_answers)
    LOOP
        v_id_soal := btrim(COALESCE(v_item->>'id_soal', ''));
        IF v_id_soal = '' THEN
            CONTINUE;
        END IF;

        SELECT q.jenis_soal
        INTO v_jenis
        FROM public.questions q
        WHERE q.paket_id = p_paket_id
          AND q.id_soal = v_id_soal
          AND q.status = 'AKTIF'
        LIMIT 1;

        IF v_jenis IS NULL THEN
            CONTINUE;
        END IF;

        v_ans_json := CASE
            WHEN jsonb_typeof(v_item->'answer_json') = 'object' THEN v_item->'answer_json'
            ELSE jsonb_build_object('value', COALESCE(v_item->>'legacy_answer', ''))
        END;

        v_legacy := public.normalize_student_answer(v_jenis, v_ans_json, v_item->>'legacy_answer');
        v_is_doubt := COALESCE((v_item->>'is_doubt')::boolean, FALSE);
        v_revision := GREATEST(1, COALESCE((v_item->>'revision')::int, 1));
        v_source := COALESCE(NULLIF(btrim(v_item->>'source'), ''), p_default_source);
        IF v_source NOT IN ('CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION') THEN
            v_source := p_default_source;
        END IF;

        INSERT INTO public.exam_answers (
            attempt_id,
            id_soal,
            answer_json,
            legacy_answer,
            is_doubt,
            revision,
            source
        )
        VALUES (
            p_attempt_id,
            v_id_soal,
            v_ans_json,
            v_legacy,
            v_is_doubt,
            v_revision,
            v_source
        )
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

        GET DIAGNOSTICS v_row_count = ROW_COUNT;
        v_upserted := v_upserted + v_row_count;
    END LOOP;

    RETURN v_upserted;
END;
$$;

CREATE OR REPLACE FUNCTION public._grade_and_finalize_attempt(
    p_attempt_id UUID,
    p_result_status TEXT,
    p_attempt_status TEXT,
    p_log_activity TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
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
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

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

    -- Idempotency check: never duplicate or rescore an already finalized attempt
    IF v_existing.id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'submitted', TRUE,
            'duplicate', TRUE,
            'attempt_id', p_attempt_id,
            'id_hasil', v_existing.id_hasil,
            'status', v_existing.status,
            'jumlah_benar', v_existing.jumlah_benar,
            'jumlah_salah', v_existing.jumlah_salah,
            'tidak_dijawab', v_existing.tidak_dijawab,
            'show_score', v_show_score,
            'nilai', CASE WHEN v_show_score THEN v_existing.nilai ELSE NULL END,
            'waktu_mulai', v_existing.waktu_mulai,
            'waktu_selesai', v_existing.waktu_selesai,
            'server_now', v_now
        );
    END IF;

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
        SELECT q.id_soal, q.jenis_soal, q.kunci_jawaban, q.poin
        FROM public.questions q
        WHERE q.paket_id = v_ea.paket_id
          AND q.status = 'AKTIF'
        ORDER BY q.urutan, q.id_soal
    LOOP
        v_saved_json := NULL;
        v_saved_legacy := NULL;

        SELECT a.answer_json, a.legacy_answer
        INTO v_saved_json, v_saved_legacy
        FROM public.exam_answers a
        WHERE a.attempt_id = p_attempt_id
          AND a.id_soal = v_q.id_soal;

        v_u_norm := public.normalize_student_answer(v_q.jenis_soal, v_saved_json, v_saved_legacy);
        v_k_norm := public.normalize_answer_key(v_q.jenis_soal, v_q.kunci_jawaban);
        v_total_points := v_total_points + v_q.poin;

        IF public.is_answer_blank(v_q.jenis_soal, v_u_norm) THEN
            v_kosong := v_kosong + 1;
        ELSE
            IF v_q.jenis_soal = 'BS' THEN
                v_u_parts := string_to_array(v_u_norm, ',');
                v_k_parts := string_to_array(v_k_norm, ',');
                v_u_len := COALESCE(array_length(v_u_parts, 1), 0);
                v_k_len := COALESCE(array_length(v_k_parts, 1), 0);
                IF v_k_len > 0 AND v_u_len > v_k_len THEN
                    v_extra_blank := TRUE;
                    FOR v_idx IN (v_k_len + 1)..v_u_len LOOP
                        IF v_u_parts[v_idx] <> '-' THEN
                            v_extra_blank := FALSE;
                            EXIT;
                        END IF;
                    END LOOP;
                    IF v_extra_blank THEN
                        v_u_norm := array_to_string(v_u_parts[1:v_k_len], ',');
                    END IF;
                END IF;
            END IF;

            IF v_u_norm = v_k_norm THEN
                v_benar := v_benar + 1;
                v_earned_points := v_earned_points + v_q.poin;
            ELSE
                v_salah := v_salah + 1;
            END IF;
        END IF;
    END LOOP;

    IF v_total_points > 0 THEN
        v_nilai := round((v_earned_points / v_total_points) * 100.0, 2);
    ELSE
        v_nilai := 0.00;
    END IF;

    v_id_hasil := 'HSL-' || replace(gen_random_uuid()::text, '-', '');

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
        status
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
        p_result_status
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
        'Benar: ' || v_benar || ', Salah: ' || v_salah || ', Kosong: ' || v_kosong,
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'submitted', TRUE,
        'duplicate', FALSE,
        'attempt_id', p_attempt_id,
        'id_hasil', v_id_hasil,
        'status', p_result_status,
        'jumlah_benar', v_benar,
        'jumlah_salah', v_salah,
        'tidak_dijawab', v_kosong,
        'show_score', v_show_score,
        'nilai', CASE WHEN v_show_score THEN v_nilai ELSE NULL END,
        'waktu_mulai', COALESCE(v_ea.started_at, v_ea.created_at, v_now),
        'waktu_selesai', v_now,
        'server_now', v_now
    );
END;
$$;

-- ============================================================================
-- 3. Authoritative Time & Exam Lifecycle RPCs (SECURITY DEFINER)
-- ============================================================================

-- 3.1 rpc_get_server_time
CREATE OR REPLACE FUNCTION public.rpc_get_server_time()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF public.current_app_role() IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: peran pengguna tidak aktif' USING ERRCODE = '42501';
    END IF;

    RETURN jsonb_build_object(
        'server_now', now(),
        'epoch_ms', floor(extract(epoch FROM now()) * 1000)::bigint
    );
END;
$$;

-- 3.2 rpc_start_official_exam
CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(
    p_sesi_id TEXT,
    p_paket_id TEXT,
    p_session_token TEXT,
    p_continuity_nonce TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa         TEXT := public.current_student_id();
    v_sesi             public.exam_sessions%ROWTYPE;
    v_ep               public.exam_participants%ROWTYPE;
    v_pkg              public.question_packages%ROWTYPE;
    v_ea               public.exam_attempts%ROWTYPE;
    v_vs               public.violation_states%ROWTYPE;
    v_now              TIMESTAMPTZ := now();
    v_reentry_required BOOLEAN := FALSE;
    v_attempt_code     TEXT;
    v_inserted_id      UUID;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai ujian' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_sesi
    FROM public.exam_sessions
    WHERE sesi_id = btrim(COALESCE(p_sesi_id, ''))
      AND status = 'AKTIF'
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Sesi ujian tidak ditemukan atau belum aktif' USING ERRCODE = 'P0002';
    END IF;

    IF upper(btrim(COALESCE(p_session_token, ''))) <> upper(btrim(v_sesi.token)) THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ep
    FROM public.exam_participants
    WHERE sesi_id = v_sesi.sesi_id
      AND id_siswa = v_id_siswa
      AND paket_id = btrim(COALESCE(p_paket_id, ''))
      AND status = 'AKTIF'
      AND upper(btrim(pilihan_status)) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Peserta tidak terdaftar aktif pada sesi dan paket ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = v_ep.paket_id
      AND status = 'AKTIF';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket soal tidak tersedia atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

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
        v_now + make_interval(mins => v_sesi.durasi_menit),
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

    -- First login timestamp written once; preserved across re-entries unless cleanly reset
    IF v_ea.first_login_at IS NULL THEN
        UPDATE public.exam_attempts
        SET
            first_login_at = v_now,
            started_at     = COALESCE(started_at, v_now),
            deadline_at    = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status         = 'IN_PROGRESS',
            ruang_id       = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at  = COALESCE(started_at, v_now),
            deadline_at = COALESCE(deadline_at, v_now + make_interval(mins => v_sesi.durasi_menit)),
            status      = 'IN_PROGRESS',
            ruang_id    = v_ep.ruang_id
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
        'question_seed', v_ea.question_seed,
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

-- 3.3 rpc_start_practice_exam
CREATE OR REPLACE FUNCTION public.rpc_start_practice_exam(p_paket_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_id_siswa  TEXT := public.current_student_id();
    v_pkg       public.question_packages%ROWTYPE;
    v_ea        public.exam_attempts%ROWTYPE;
    v_now       TIMESTAMPTZ := now();
    v_code      TEXT;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: hanya siswa aktif yang dapat memulai latihan' USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.practice_package_assignments ppa
        WHERE ppa.id_siswa = v_id_siswa
          AND ppa.paket_id = btrim(COALESCE(p_paket_id, ''))
          AND ppa.status = 'AKTIF'
    ) THEN
        RAISE EXCEPTION 'Paket latihan tidak ditugaskan kepada Anda' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_pkg
    FROM public.question_packages
    WHERE paket_id = btrim(p_paket_id)
      AND status = 'AKTIF';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Paket latihan tidak ditemukan atau tidak aktif' USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'PRACTICE'
      AND id_siswa = v_id_siswa
      AND paket_id = v_pkg.paket_id
      AND status IN ('NOT_STARTED', 'IN_PROGRESS')
    FOR UPDATE;

    IF FOUND AND v_ea.deadline_at IS NOT NULL AND v_ea.deadline_at < v_now THEN
        PERFORM public._grade_and_finalize_attempt(v_ea.id, 'SELESAI', 'TIMED_OUT', 'PRACTICE_AUTO_TIMEOUT');
        v_ea.id := NULL;
    END IF;

    IF v_ea.id IS NOT NULL AND v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            first_login_at = COALESCE(first_login_at, v_now),
            started_at     = COALESCE(started_at, v_now),
            deadline_at    = COALESCE(deadline_at, v_now + make_interval(mins => v_pkg.durasi_menit)),
            status         = 'IN_PROGRESS'
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;

        INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
        VALUES (v_ea.id, v_now)
        ON CONFLICT (attempt_id) DO UPDATE
        SET last_heartbeat_at = EXCLUDED.last_heartbeat_at;
    END IF;

    IF v_ea.id IS NULL THEN
        v_code := 'LAT-' || v_id_siswa || '-' || v_pkg.paket_id || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
        INSERT INTO public.exam_attempts (
            attempt_code,
            mode,
            sesi_id,
            paket_id,
            id_siswa,
            first_login_at,
            started_at,
            deadline_at,
            status
        )
        VALUES (
            v_code,
            'PRACTICE',
            NULL,
            v_pkg.paket_id,
            v_id_siswa,
            v_now,
            v_now,
            v_now + make_interval(mins => v_pkg.durasi_menit),
            'IN_PROGRESS'
        )
        RETURNING * INTO v_ea;

        INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
        VALUES (v_ea.id, v_now)
        ON CONFLICT (attempt_id) DO NOTHING;
    END IF;

    RETURN jsonb_build_object(
        'allowed', TRUE,
        'attempt_id', v_ea.id,
        'attempt_code', v_ea.attempt_code,
        'mode', v_ea.mode,
        'paket_id', v_ea.paket_id,
        'nama_paket', v_pkg.nama_paket,
        'mapel', v_pkg.mapel,
        'durasi_menit', v_pkg.durasi_menit,
        'question_seed', v_ea.question_seed,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'server_now', v_now
    );
END;
$$;

-- 3.4 rpc_get_attempt_questions (Seeded Deterministic Ordering, Zero kunci_jawaban)
CREATE OR REPLACE FUNCTION public.rpc_get_attempt_questions(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea        public.exam_attempts%ROWTYPE;
    v_vs        public.violation_states%ROWTYPE;
    v_questions JSONB;
    v_answers   JSONB;
    v_now       TIMESTAMPTZ := now();
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT (
        public.is_admin()
        OR (public.is_student() AND v_ea.id_siswa = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    IF public.is_student() THEN
        IF v_ea.status <> 'IN_PROGRESS' THEN
            RAISE EXCEPTION 'Sesi ujian belum dimulai atau sudah berakhir (%)' , v_ea.status USING ERRCODE = '42501';
        END IF;

        SELECT * INTO v_vs
        FROM public.violation_states
        WHERE attempt_id = p_attempt_id;

        IF COALESCE(v_vs.is_blocked, FALSE) OR COALESCE(v_vs.is_stopped, FALSE) THEN
            RAISE EXCEPTION 'Akses soal ditahan sementara; masukkan token dari pengawas' USING ERRCODE = '42501';
        END IF;

        IF v_ea.mode = 'OFFICIAL'
           AND v_vs.pending_grace_until IS NOT NULL
           AND v_now > v_vs.pending_grace_until + interval '3 seconds'
        THEN
            RAISE EXCEPTION 'Masa toleransi peringatan 25 detik telah habis; selesaikan verifikasi pelanggaran'
                USING ERRCODE = '42501';
        END IF;

        IF v_ea.deadline_at IS NOT NULL AND v_now > v_ea.deadline_at + interval '15 seconds' THEN
            RAISE EXCEPTION 'Batas waktu ujian telah berakhir' USING ERRCODE = '42501';
        END IF;
    END IF;

    -- Deterministic per-attempt order using md5(question_seed || ':' || id_soal), never exposing kunci_jawaban
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', q.id,
            'id_soal', q.id_soal,
            'jenis_soal', q.jenis_soal,
            'pertanyaan_html', q.pertanyaan_html,
            'opsi_a', q.opsi_a,
            'opsi_b', q.opsi_b,
            'opsi_c', q.opsi_c,
            'opsi_d', q.opsi_d,
            'opsi_e', q.opsi_e,
            'media_keys', q.media_keys,
            'poin', q.poin,
            'updated_at', q.updated_at
        )
        ORDER BY md5(v_ea.question_seed || ':' || q.id_soal) ASC, q.id_soal ASC
    ), '[]'::jsonb)
    INTO v_questions
    FROM public.questions q
    WHERE q.paket_id = v_ea.paket_id
      AND q.status = 'AKTIF';

    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id_soal', a.id_soal,
            'answer_json', a.answer_json,
            'legacy_answer', a.legacy_answer,
            'is_doubt', a.is_doubt,
            'revision', a.revision,
            'updated_at', a.updated_at
        )
        ORDER BY a.id_soal
    ), '[]'::jsonb)
    INTO v_answers
    FROM public.exam_answers a
    WHERE a.attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'attempt_id', v_ea.id,
        'mode', v_ea.mode,
        'paket_id', v_ea.paket_id,
        'started_at', v_ea.started_at,
        'deadline_at', v_ea.deadline_at,
        'answer_reset_at', v_ea.answer_reset_at,
        'reset_count', v_ea.reset_count,
        'server_now', v_now,
        'questions', v_questions,
        'saved_answers', v_answers
    );
END;
$$;

-- 3.5 rpc_admin_list_questions (Admin-only Bank Soal view including kunci_jawaban)
CREATE OR REPLACE FUNCTION public.rpc_admin_list_questions(p_paket_id TEXT DEFAULT NULL)
RETURNS SETOF public.questions
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin yang dapat melihat kunci jawaban' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT q.*
    FROM public.questions q
    WHERE p_paket_id IS NULL OR q.paket_id = btrim(p_paket_id)
    ORDER BY q.paket_id, q.urutan, q.id_soal;
END;
$$;

-- 3.6 rpc_save_answer_batch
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

    INSERT INTO public.violation_states (attempt_id, last_heartbeat_at)
    VALUES (p_attempt_id, v_now)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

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

    IF p_heartbeat THEN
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

-- 3.7 rpc_get_attempt_state
CREATE OR REPLACE FUNCTION public.rpc_get_attempt_state(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea  public.exam_attempts%ROWTYPE;
    v_vs  public.violation_states%ROWTYPE;
    v_now TIMESTAMPTZ := now();
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT (
        public.is_admin()
        OR (public.is_student() AND v_ea.id_siswa = public.current_student_id())
        OR public.is_proctor_for_attempt(p_attempt_id)
    ) THEN
        RAISE EXCEPTION 'Akses status ujian ditolak' USING ERRCODE = '42501';
    END IF;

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

-- 3.8 rpc_report_violation_pending
CREATE OR REPLACE FUNCTION public.rpc_report_violation_pending(
    p_attempt_id UUID,
    p_reason TEXT,
    p_grace_seconds INT DEFAULT 25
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
    v_student  public.students%ROWTYPE;
    v_now      TIMESTAMPTZ := now();
    v_grace    INT := LEAST(60, GREATEST(5, COALESCE(p_grace_seconds, 25)));
    v_reason   TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'OUT_OF_FOCUS');
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF v_id_siswa IS NULL OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.violation_states (attempt_id)
    VALUES (p_attempt_id)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status = 'NOT_STARTED' THEN
        RETURN jsonb_build_object(
            'pending', FALSE,
            'not_started', TRUE,
            'status', v_ea.status,
            'server_now', v_now
        );
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'pending', FALSE,
            'already_finalized', TRUE,
            'status', v_ea.status,
            'server_now', v_now
        );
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
            id_pelanggaran,
            attempt_id,
            sesi_id,
            paket_id,
            id_siswa,
            nama,
            kelas,
            mapel,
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
            NULL,
            v_ea.paket_id,
            v_ea.id_siswa,
            COALESCE(v_student.nama, v_ea.id_siswa),
            COALESCE(v_student.kelas, '-'),
            '',
            NULL,
            v_reason,
            'PRACTICE_WARNING',
            'Peringatan fokus mode latihan mandiri',
            'PERINGATAN_SAJA',
            'SISWA',
            (SELECT auth.uid())
        );

        RETURN jsonb_build_object(
            'pending', FALSE,
            'mode', 'PRACTICE',
            'blocked', FALSE,
            'logged', TRUE,
            'server_now', v_now
        );
    END IF;

    UPDATE public.violation_states
    SET
        pending_grace_until   = COALESCE(pending_grace_until, v_now + make_interval(secs => v_grace)),
        pending_reason        = v_reason,
        last_violation_reason = v_reason,
        last_heartbeat_at     = v_now
    WHERE attempt_id = p_attempt_id
    RETURNING * INTO v_vs;

    RETURN jsonb_build_object(
        'pending', TRUE,
        'mode', 'OFFICIAL',
        'pending_grace_until', v_vs.pending_grace_until,
        'violation_count', v_vs.violation_count,
        'is_blocked', v_vs.is_blocked,
        'server_now', v_now
    );
END;
$$;

-- 3.9 rpc_release_violation_grace
CREATE OR REPLACE FUNCTION public.rpc_release_violation_grace(p_attempt_id UUID)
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
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF v_id_siswa IS NULL OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('released', TRUE, 'violation_count', 0, 'server_now', v_now);
    END IF;

    IF v_vs.is_blocked OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'released', FALSE,
            'is_blocked', v_vs.is_blocked,
            'is_stopped', v_vs.is_stopped,
            'violation_count', v_vs.violation_count,
            'server_now', v_now
        );
    END IF;

    IF v_vs.pending_grace_until IS NOT NULL AND v_now > v_vs.pending_grace_until + interval '3 seconds' THEN
        RETURN jsonb_build_object(
            'released', FALSE,
            'expired', TRUE,
            'pending_grace_until', v_vs.pending_grace_until,
            'violation_count', v_vs.violation_count,
            'server_now', v_now
        );
    END IF;

    UPDATE public.violation_states
    SET
        pending_grace_until = NULL,
        pending_reason      = NULL,
        last_heartbeat_at   = v_now
    WHERE attempt_id = p_attempt_id;

    RETURN jsonb_build_object(
        'released', TRUE,
        'expired', FALSE,
        'violation_count', v_vs.violation_count,
        'server_now', v_now
    );
END;
$$;

-- 3.10 rpc_finalize_violation_grace (CRIT-03 Safe Merge Before 4th Violation Auto-Submit)
CREATE OR REPLACE FUNCTION public.rpc_finalize_violation_grace(
    p_attempt_id UUID,
    p_reason TEXT DEFAULT NULL,
    p_final_answers JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea         public.exam_attempts%ROWTYPE;
    v_vs         public.violation_states%ROWTYPE;
    v_student    public.students%ROWTYPE;
    v_now        TIMESTAMPTZ := now();
    v_next_count INT;
    v_reason     TEXT;
    v_merged     INT := 0;
    v_submit_res JSONB;
    v_actor_role TEXT;
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT (
        public.is_admin()
        OR public.is_proctor_for_attempt(p_attempt_id)
        OR (public.is_student() AND v_ea.id_siswa = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses ditolak untuk finalisasi pelanggaran' USING ERRCODE = '42501';
    END IF;

    v_actor_role := COALESCE(public.current_app_role(), 'SYSTEM');

    INSERT INTO public.violation_states (attempt_id)
    VALUES (p_attempt_id)
    ON CONFLICT (attempt_id) DO NOTHING;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status = 'NOT_STARTED' THEN
        RETURN jsonb_build_object(
            'action', 'NOT_STARTED',
            'status', v_ea.status,
            'server_now', v_now
        );
    END IF;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR v_vs.is_stopped THEN
        RETURN jsonb_build_object(
            'action', 'ALREADY_FINALIZED',
            'status', v_ea.status,
            'violation_count', v_vs.violation_count,
            'is_blocked', v_vs.is_blocked,
            'is_stopped', v_vs.is_stopped,
            'server_now', v_now
        );
    END IF;

    -- CRIT-03 Fix: Always merge higher-revision client answers BEFORE locking/scoring
    IF public.is_student()
       AND v_ea.id_siswa = public.current_student_id()
       AND p_final_answers IS NOT NULL
       AND jsonb_typeof(p_final_answers) = 'array'
    THEN
        v_merged := public._merge_answer_payload(p_attempt_id, v_ea.paket_id, p_final_answers, 'VIOLATION_MERGE');
    END IF;

    IF v_vs.is_blocked THEN
        RETURN jsonb_build_object(
            'action', 'BLOCKED_NEED_TOKEN',
            'duplicate_while_blocked', TRUE,
            'merged_answers', v_merged,
            'violation_count', v_vs.violation_count,
            'violation_tokens_used', v_vs.violation_tokens_used,
            'max_violation_tokens', 3,
            'is_blocked', TRUE,
            'is_stopped', FALSE,
            'pending_reason', v_vs.pending_reason,
            'server_now', v_now
        );
    END IF;

    IF v_ea.mode = 'PRACTICE' THEN
        RETURN jsonb_build_object(
            'action', 'PRACTICE_NO_BLOCK',
            'merged_answers', v_merged,
            'server_now', v_now
        );
    END IF;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;
    v_next_count := LEAST(4, v_vs.violation_count + 1);
    v_reason := COALESCE(NULLIF(btrim(p_reason), ''), v_vs.pending_reason, v_vs.last_violation_reason, 'FOCUS_VIOLATION');

    IF v_next_count < 4 THEN
        UPDATE public.violation_states
        SET
            violation_count       = v_next_count,
            pending_grace_until   = NULL,
            pending_reason        = 'VIOLATION_TOKEN_REQUIRED',
            is_blocked            = TRUE,
            last_violation_reason = v_reason
        WHERE attempt_id = p_attempt_id
        RETURNING * INTO v_vs;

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
            COALESCE(v_student.kelas, '-'),
            v_ea.ruang_id,
            v_reason,
            'PELANGGARAN_' || v_next_count,
            'Melebihi masa toleransi 25 detik (pelanggaran ke-' || v_next_count || ')',
            'BLOKIR_BUTUH_TOKEN',
            v_actor_role,
            (SELECT auth.uid())
        );

        RETURN jsonb_build_object(
            'action', 'BLOCKED_NEED_TOKEN',
            'merged_answers', v_merged,
            'violation_count', v_next_count,
            'violation_tokens_used', v_vs.violation_tokens_used,
            'max_violation_tokens', 3,
            'is_blocked', TRUE,
            'is_stopped', FALSE,
            'pending_reason', v_vs.pending_reason,
            'server_now', v_now
        );
    END IF;

    -- 4th Violation: stop exam & auto-submit preserving merged latest answers
    UPDATE public.violation_states
    SET
        violation_count       = 4,
        pending_grace_until   = NULL,
        pending_reason        = NULL,
        is_blocked            = TRUE,
        is_stopped            = TRUE,
        active_token_hash     = NULL,
        token_purpose         = NULL,
        token_expires_at      = NULL,
        last_violation_reason = v_reason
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
        COALESCE(v_student.kelas, '-'),
        v_ea.ruang_id,
        v_reason,
        'PELANGGARAN_4_AUTO_STOP',
        'Pelanggaran ke-4; ujian dihentikan otomatis setelah sinkronisasi draf akhir',
        'AUTO_SUBMIT_DIBERHENTIKAN',
        v_actor_role,
        (SELECT auth.uid())
    );

    v_submit_res := public._grade_and_finalize_attempt(
        p_attempt_id,
        'DIBERHENTIKAN',
        'STOPPED',
        'AUTO_SUBMIT_VIOLATION_4'
    );

    RETURN jsonb_build_object(
        'action', 'AUTO_SUBMITTED_STOPPED',
        'merged_answers', v_merged,
        'violation_count', 4,
        'is_blocked', TRUE,
        'is_stopped', TRUE,
        'result', v_submit_res,
        'server_now', v_now
    );
END;
$$;

-- 3.11 rpc_issue_proctor_token (SHA-256 stored; returns plaintext token once to issuer)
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
    IF NOT (public.is_admin() OR public.is_proctor_for_attempt(p_attempt_id)) THEN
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
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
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
        active_token_hash = v_hash,
        token_purpose     = v_purpose,
        token_expires_at  = v_expires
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
        'Token ' || v_purpose || ' diterbitkan (berlaku ' || v_ttl || ' menit)',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'attempt_id', p_attempt_id,
        'purpose', v_purpose,
        'token_code', v_code,
        'expires_at', v_expires,
        'violation_tokens_used', v_vs.violation_tokens_used,
        'reentry_tokens_used', v_vs.reentry_tokens_used,
        'server_now', v_now
    );
END;
$$;

-- 3.12 rpc_redeem_proctor_token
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
    v_id_siswa TEXT := public.current_student_id();
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_student  public.students%ROWTYPE;
    v_hash     TEXT;
    v_purpose  TEXT;
    v_nonce    TEXT;
    v_now      TIMESTAMPTZ := now();
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF v_id_siswa IS NULL OR v_ea.id_siswa <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND OR v_vs.is_stopped OR v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') THEN
        RAISE EXCEPTION 'Sesi ujian sudah dihentikan atau selesai' USING ERRCODE = '42501';
    END IF;

    v_hash := encode(pg_catalog.sha256(convert_to(btrim(COALESCE(p_token_code, '')), 'UTF8')), 'hex');

    IF v_vs.active_token_hash IS NULL
       OR v_vs.active_token_hash <> v_hash
       OR v_vs.token_expires_at IS NULL
       OR v_vs.token_expires_at < v_now
    THEN
        RAISE EXCEPTION 'Token tidak cocok atau sudah kedaluwarsa' USING ERRCODE = '42501';
    END IF;

    v_purpose := COALESCE(v_vs.token_purpose, 'REENTRY');
    IF v_purpose = 'VIOLATION' AND v_vs.violation_tokens_used >= 3 THEN
        RAISE EXCEPTION 'Jatah 3 Token Pelanggaran telah habis' USING ERRCODE = '42501';
    END IF;
    v_nonce := COALESCE(NULLIF(btrim(p_new_continuity_nonce), ''), gen_random_uuid()::text);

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
        active_token_hash   = NULL,
        token_purpose       = NULL,
        token_expires_at    = NULL,
        pending_grace_until = NULL,
        pending_reason      = NULL,
        is_blocked          = FALSE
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
        COALESCE(v_student.kelas, '-'),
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
        'server_now', v_now
    );
END;
$$;

-- 3.13 rpc_reset_participant_attempt (Clean Reset V3.11 preserving violation_logs)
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
    v_now        TIMESTAMPTZ := now();
    v_actor_role TEXT;
    v_reason     TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'Reset bersih peserta');
    v_del_count  INT := 0;
BEGIN
    IF NOT (public.is_admin() OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak untuk mereset peserta ini' USING ERRCODE = '42501';
    END IF;

    v_actor_role := COALESCE(public.current_app_role(), 'SYSTEM');

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_res
    FROM public.exam_results
    WHERE attempt_id = p_attempt_id
      AND archived_at IS NULL
    FOR UPDATE;

    IF FOUND AND v_res.status = 'SELESAI' THEN
        IF NOT (public.is_admin() AND COALESCE(p_allow_reset_completed, FALSE)) THEN
            RAISE EXCEPTION 'Peserta sudah berstatus SELESAI; hanya Admin dengan konfirmasi reset eksplisit yang dapat mereset hasil selesai'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT * INTO v_student FROM public.students WHERE id_siswa = v_ea.id_siswa;

    -- Preserve forensic note before clearing stopped/authorized exam_results & stale drafts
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
        COALESCE(v_student.kelas, '-'),
        v_ea.ruang_id,
        CASE WHEN v_actor_role = 'ADMIN' THEN 'RESET_ADMIN' ELSE 'RESET_PENGAWAS' END,
        'RESET',
        v_reason || COALESCE(' (sebelumnya ' || v_res.status || ', nilai=' || v_res.nilai || ')', ''),
        'RESET_BERSIH_PRESERVE_LOG',
        v_actor_role,
        (SELECT auth.uid())
    );

    DELETE FROM public.exam_results WHERE attempt_id = p_attempt_id;
    DELETE FROM public.exam_answers WHERE attempt_id = p_attempt_id;
    GET DIAGNOSTICS v_del_count = ROW_COUNT;

    INSERT INTO public.violation_states (attempt_id)
    VALUES (p_attempt_id)
    ON CONFLICT (attempt_id) DO NOTHING;

    UPDATE public.violation_states
    SET
        violation_count       = 0,
        violation_tokens_used = 0,
        reentry_tokens_used   = 0,
        active_token_hash     = NULL,
        token_purpose         = NULL,
        token_expires_at      = NULL,
        pending_grace_until   = NULL,
        pending_reason        = NULL,
        is_blocked            = FALSE,
        is_stopped            = FALSE,
        last_violation_reason = NULL
    WHERE attempt_id = p_attempt_id;

    UPDATE public.exam_attempts
    SET
        status           = 'NOT_STARTED',
        first_login_at   = NULL,
        started_at       = NULL,
        deadline_at      = NULL,
        submitted_at     = NULL,
        reset_count      = reset_count + 1,
        answer_reset_at  = v_now,
        continuity_nonce = gen_random_uuid()::text,
        question_seed    = gen_random_uuid()::text
    WHERE id = p_attempt_id
    RETURNING * INTO v_ea;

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
        'RESET_BERSIH',
        v_reason || ' (reset_count=' || v_ea.reset_count || ', answers_cleared=' || v_del_count || ')',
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

-- 3.14 rpc_stop_participant_attempt (Proctor / Admin Manual Force Stop)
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
    v_student    public.students%ROWTYPE;
    v_actor_role TEXT;
    v_reason     TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'Dihentikan oleh pengawas/admin');
BEGIN
    IF NOT (public.is_admin() OR public.is_proctor_for_attempt(p_attempt_id)) THEN
        RAISE EXCEPTION 'Akses ditolak untuk menghentikan peserta ini' USING ERRCODE = '42501';
    END IF;

    v_actor_role := COALESCE(public.current_app_role(), 'SYSTEM');

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.violation_states (attempt_id)
    VALUES (p_attempt_id)
    ON CONFLICT (attempt_id) DO NOTHING;

    UPDATE public.violation_states
    SET
        pending_grace_until   = NULL,
        pending_reason        = NULL,
        active_token_hash     = NULL,
        token_purpose         = NULL,
        token_expires_at      = NULL,
        is_blocked            = TRUE,
        is_stopped            = TRUE,
        last_violation_reason = v_reason
    WHERE attempt_id = p_attempt_id;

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
        COALESCE(v_student.kelas, '-'),
        v_ea.ruang_id,
        CASE WHEN v_actor_role = 'ADMIN' THEN 'STOP_ADMIN' ELSE 'STOP_PENGAWAS' END,
        'DIHENTIKAN',
        v_reason,
        'DIHENTIKAN_MANUAL',
        v_actor_role,
        (SELECT auth.uid())
    );

    RETURN public._grade_and_finalize_attempt(
        p_attempt_id,
        'DIBERHENTIKAN',
        'STOPPED',
        'MANUAL_STOP_' || v_actor_role
    );
END;
$$;

-- 3.15 rpc_submit_exam_attempt (Idempotent Submit + Duplicate Guard + CRIT-03 Final Answer Merge)
CREATE OR REPLACE FUNCTION public.rpc_submit_exam_attempt(
    p_attempt_id UUID,
    p_final_answers JSONB DEFAULT '[]'::jsonb,
    p_status TEXT DEFAULT 'SELESAI'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_ea             public.exam_attempts%ROWTYPE;
    v_vs             public.violation_states%ROWTYPE;
    v_req_status     TEXT := upper(btrim(COALESCE(p_status, 'SELESAI')));
    v_result_status  TEXT := 'SELESAI';
    v_attempt_status TEXT := 'SUBMITTED';
BEGIN
    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT (
        public.is_admin()
        OR (public.is_student() AND v_ea.id_siswa = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    -- If already finalized, idempotent return (never mutate DIBERHENTIKAN back to SELESAI)
    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN public._grade_and_finalize_attempt(
            p_attempt_id,
            CASE WHEN v_ea.status = 'STOPPED' OR COALESCE(v_vs.is_stopped, FALSE) THEN 'DIBERHENTIKAN' ELSE 'SELESAI' END,
            v_ea.status,
            'IDEMPOTENT_RESUBMIT'
        );
    END IF;

    IF v_ea.status = 'NOT_STARTED' AND NOT public.is_admin() THEN
        RAISE EXCEPTION 'Sesi ujian belum dimulai; tidak dapat mengumpulkan ujian'
            USING ERRCODE = '42501';
    END IF;

    -- Prevent blocked or grace-expired student from bypassing proctor unlock token before timer expires
    IF (
        COALESCE(v_vs.is_blocked, FALSE)
        OR (v_ea.mode = 'OFFICIAL' AND v_vs.pending_grace_until IS NOT NULL AND now() > v_vs.pending_grace_until + interval '3 seconds')
    )
       AND NOT public.is_admin()
       AND (v_ea.deadline_at IS NULL OR now() < v_ea.deadline_at)
    THEN
        RAISE EXCEPTION 'Sesi ujian sedang terkunci atau melewati masa toleransi; selesaikan verifikasi pelanggaran terlebih dahulu'
            USING ERRCODE = '42501';
    END IF;

    -- Merge final client payload while attempt is still open
    IF p_final_answers IS NOT NULL AND jsonb_typeof(p_final_answers) = 'array' THEN
        PERFORM public._merge_answer_payload(p_attempt_id, v_ea.paket_id, p_final_answers, 'FINAL_SUBMIT');
    END IF;

    IF v_req_status = 'DIBERHENTIKAN' AND public.is_admin() THEN
        v_result_status := 'DIBERHENTIKAN';
        v_attempt_status := 'STOPPED';
    ELSIF v_ea.deadline_at IS NOT NULL AND now() > v_ea.deadline_at + interval '15 seconds' THEN
        v_result_status := 'SELESAI';
        v_attempt_status := 'TIMED_OUT';
    END IF;

    RETURN public._grade_and_finalize_attempt(
        p_attempt_id,
        v_result_status,
        v_attempt_status,
        CASE WHEN v_attempt_status = 'TIMED_OUT' THEN 'SUBMIT_TIMEOUT' ELSE 'SUBMIT_SELESAI' END
    );
END;
$$;

-- ============================================================================
-- 4. Narrow Function EXECUTE Privileges
-- ============================================================================
REVOKE ALL ON FUNCTION public.normalize_answer_key(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.normalize_student_answer(TEXT, JSONB, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_answer_blank(TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public._merge_answer_payload(UUID, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._grade_and_finalize_attempt(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rpc_get_server_time() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_start_practice_exam(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_get_attempt_questions(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_admin_list_questions(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_get_attempt_state(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_release_violation_grace(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_reset_participant_attempt(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_stop_participant_attempt(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.normalize_answer_key(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_student_answer(TEXT, JSONB, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_answer_blank(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_server_time() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_start_practice_exam(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_questions(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_state(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_release_violation_grace(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_issue_proctor_token(UUID, TEXT, INT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_reset_participant_attempt(UUID, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_stop_participant_attempt(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT) TO authenticated;
