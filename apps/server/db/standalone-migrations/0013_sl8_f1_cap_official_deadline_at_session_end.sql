-- Migration SL8 F1 (step 33 / 0013, forward-only append-only)
-- Steps 1..32 (including 0012, already applied on both staging databases) are never edited.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* objects).
-- Executed as mas_migrator (STANDALONE_POST_HARDENING). No data is read for change, deleted or rewritten: attempts that already
-- exist keep the deadline they were started with (no retroactive rewrite of historical attempts).
--
-- SL8-F1 (OWNER DECISION 2026-12-01, OPTION B): the official examination session end is the absolute upper limit of a student's
-- working deadline:
--     deadline_at = LEAST(started_at + authorized_duration, official_session_end)
-- Before this step the deadline was started_at + durasi_menit only, so a late entrant (allowed until the session end) received the
-- full duration and could work up to durasi_menit AFTER the official end (phase RECOVERY_ACTIVE, next session OVERLAP_BLOCKED).
--
-- Effective definition being corrected: public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) as last defined in step 21
-- (20261127010000_gate-a0-p0-optimizations.sql). No standalone step 22..32 redefines it. The body below is that definition BYTE FOR
-- BYTE except the three deadline expressions (the INSERT of a new attempt and the two COALESCE(deadline_at, ...) branches that start
-- an existing NOT_STARTED attempt); v_official_end is the same value that already gates "no new attempt after the session end".
--
-- Preserved unchanged (all inside this function or in functions that only READ deadline_at): check-in opens 15 minutes before the
-- official start (rpc_resolve_student_session_token, step 20); no question access before the official start; no new attempt at or
-- after the official end; server-authoritative time (now() on the database; no client time parameter); Asia/Jakarta scheduling;
-- the authorized duration (durasi_menit); answer persistence (rpc_save_answer_batch, +15 s grace); idempotent submission
-- (rpc_submit_exam_attempt); single-active-session and supervised device recovery (COALESCE keeps an existing deadline, so refresh,
-- reconnect, device transfer and unlock never extend it). Signature, SECURITY DEFINER, search_path, owner and grants are unchanged.
-- No arbitrary late-entry cutoff and no extra-time feature are introduced.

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

    IF upper(btrim(COALESCE(p_session_token, ''))) <> upper(btrim(v_sesi.token)) THEN
        RAISE EXCEPTION 'Token sesi ujian tidak sesuai' USING ERRCODE = '42501';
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

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE mode = 'OFFICIAL'
      AND sesi_id = v_sesi.sesi_id
      AND paket_id = v_ep.paket_id
      AND id_siswa = v_id_siswa
    FOR UPDATE;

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
            first_login_at   = v_now,
            started_at       = COALESCE(started_at, v_now),
            deadline_at      = COALESCE(deadline_at, LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)),
            continuity_nonce = v_initial_nonce,
            status           = 'IN_PROGRESS',
            ruang_id         = v_ep.ruang_id
        WHERE id = v_ea.id
        RETURNING * INTO v_ea;
    ELSIF v_ea.status = 'NOT_STARTED' THEN
        UPDATE public.exam_attempts
        SET
            started_at       = COALESCE(started_at, v_now),
            deadline_at      = COALESCE(deadline_at, LEAST(v_now + make_interval(mins => v_sesi.durasi_menit), v_official_end)),
            continuity_nonce = v_initial_nonce,
            status           = 'IN_PROGRESS',
            ruang_id         = v_ep.ruang_id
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

REVOKE ALL ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_start_official_exam(TEXT, TEXT, TEXT, TEXT) TO authenticated;
