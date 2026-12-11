-- MAS V4 — SL2 Standalone Security, Privilege, Constraint & SQL Data-Integrity Rollback Rehearsal
-- Preserves `tests/phase1-security-and-integrity-rehearsal.sql` 100% unchanged.
-- Addresses SL2-R06:
--   - Restores 100% of Sections 1–5 coverage against standalone PostgreSQL 16 (`mas_v4_sl2_test*`).
--   - Separates composite FK negative test (`23503`, valid 2-option PG with mismatched `package_id`/`paket_id`)
--     from the `trg_guard_questions` `< 2` options guard negative test (`22023`).
--   - Asserts exact SQLSTATE codes for every negative check (never generic catch-all).
--   - Ends deterministically by raising `REHEARSAL_PASSED_AND_ROLLED_BACK:` to roll back all writes atomically.

DO $$
DECLARE
    v_admin_uid        UUID := gen_random_uuid();
    v_pgw1_uid         UUID := gen_random_uuid();
    v_pgw2_uid         UUID := gen_random_uuid();
    v_stu1_uid         UUID := gen_random_uuid();
    v_stu2_uid         UUID := gen_random_uuid();
    v_pkg_uuid         UUID;
    v_pkg_bs_uuid      UUID;
    v_attempt1         UUID;
    v_sqlstate         TEXT;
    v_tbl              TEXT;
    v_expected_tables  TEXT[] := ARRAY[
        'school_settings', 'rooms', 'user_roles', 'students', 'proctors',
        'question_packages', 'questions', 'exam_sessions', 'exam_participants',
        'proctor_session_assignments', 'practice_package_assignments', 'practice_proctor_assignments',
        'exam_attempts', 'exam_answers', 'violation_states', 'exam_results',
        'violation_logs', 'activity_logs',
        'auth_rate_limits', 'exam_media_assets', 'realtime_event_outbox',
        'staff_identity_reconciliation_queue', 'exam_periods',
        'expected_exam_requirements', 'expected_package_requirements',
        'room_session_allocations', 'physical_rooms'
    ];
    v_upserted_1       INT;
    v_upserted_2       INT;
    v_saved_ans        TEXT;
    v_saved_rev        INT;
    v_saved_doubt      BOOLEAN;
    v_grade_res        JSONB;
    v_dup_res          JSONB;
BEGIN
    IF current_database() NOT LIKE 'mas\_v4\_sl2\_test%' ESCAPE '\' THEN
        RAISE EXCEPTION 'SL2_REHEARSAL_ISOLATION_VIOLATION: Rehearsal must run on disposable test database, got "%"', current_database();
    END IF;

    -- ========================================================================
    -- 1. Privilege, Column-Security, Default Privileges & RLS Catalog Verification
    -- ========================================================================
    FOREACH v_tbl IN ARRAY v_expected_tables
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_tables
            WHERE schemaname = 'public'
              AND tablename = v_tbl
              AND rowsecurity = TRUE
        ) THEN
            RAISE EXCEPTION 'FAIL: RLS not enabled on public.%', v_tbl;
        END IF;

        IF has_table_privilege('anon', 'public.' || v_tbl, 'SELECT')
           OR has_table_privilege('anon', 'public.' || v_tbl, 'INSERT')
           OR has_table_privilege('anon', 'public.' || v_tbl, 'UPDATE')
           OR has_table_privilege('anon', 'public.' || v_tbl, 'DELETE') THEN
            RAISE EXCEPTION 'FAIL: anon role must have ZERO DML privileges on public.%', v_tbl;
        END IF;
    END LOOP;

    -- Verify column-level isolation of questions.kunci_jawaban and violation_states.active_token_hash
    IF has_column_privilege('authenticated', 'public.questions', 'kunci_jawaban', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL: authenticated MUST NOT have SELECT on public.questions.kunci_jawaban';
    END IF;
    IF NOT has_column_privilege('authenticated', 'public.questions', 'pertanyaan_html', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL: authenticated must have SELECT on non-key public.questions columns';
    END IF;
    IF has_column_privilege('authenticated', 'public.violation_states', 'active_token_hash', 'SELECT') THEN
        RAISE EXCEPTION 'FAIL: authenticated MUST NOT have SELECT on public.violation_states.active_token_hash';
    END IF;

    -- Verify direct DML lock on runtime & audit tables for authenticated
    FOREACH v_tbl IN ARRAY ARRAY['user_roles', 'exam_attempts', 'exam_answers', 'violation_states', 'exam_results', 'violation_logs', 'activity_logs']
    LOOP
        IF has_table_privilege('authenticated', 'public.' || v_tbl, 'INSERT')
           OR has_table_privilege('authenticated', 'public.' || v_tbl, 'UPDATE')
           OR has_table_privilege('authenticated', 'public.' || v_tbl, 'DELETE') THEN
            RAISE EXCEPTION 'FAIL: direct client INSERT/UPDATE/DELETE must be revoked on public.%', v_tbl;
        END IF;
    END LOOP;

    -- Verify anon and PUBLIC cannot execute ANY non-extension application function across protected schemas
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'storage', 'realtime', 'mas_meta')
          AND p.prokind = 'f'
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.objid = p.oid
                AND d.deptype = 'e'
          )
          AND (
              has_function_privilege('public', p.oid, 'EXECUTE')
              OR has_function_privilege('anon', p.oid, 'EXECUTE')
              OR (n.nspname = 'public' AND has_function_privilege('mas_app_runtime', p.oid, 'EXECUTE'))
          )
    ) THEN
        RAISE EXCEPTION 'FAIL: PUBLIC, anon, or raw mas_app_runtime holds unauthorized EXECUTE on application function';
    END IF;

    -- Verify every SECURITY DEFINER app function pins search_path and is owned by mas_migrator
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'auth', 'storage', 'realtime')
          AND p.prosecdef = TRUE
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
          AND (
              pg_get_userbyid(p.proowner) <> 'mas_migrator'
              OR NOT (COALESCE(p.proconfig, ARRAY[]::text[]) && ARRAY['search_path=pg_catalog, public, pg_temp','search_path=pg_catalog, public, auth, pg_temp'])
          )
    ) THEN
        RAISE EXCEPTION 'FAIL: SECURITY DEFINER function missing mas_migrator owner or pinned search_path';
    END IF;

    -- Verify private internal & trigger functions cannot be invoked directly by authenticated
    IF has_function_privilege('authenticated', 'public._merge_answer_payload(uuid, text, jsonb, text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public._grade_and_finalize_attempt(uuid, text, text, text)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.touch_updated_at()', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.sync_question_package_id()', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.prevent_audit_log_mutation()', 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL: internal/trigger functions must not be executable by authenticated';
    END IF;

    -- ========================================================================
    -- 2. Seed Synthetic Fixtures & Test Composite FK + Validation Guards
    -- ========================================================================
    INSERT INTO auth.users (id, email, email_verified) VALUES
        (v_admin_uid, 'syn-sl2-rehearsal-admin@mas.sman1mlati.local', TRUE),
        (v_pgw1_uid,  'syn-sl2-rehearsal-pgw1@mas.sman1mlati.local',  TRUE),
        (v_pgw2_uid,  'syn-sl2-rehearsal-pgw2@mas.sman1mlati.local',  TRUE),
        (v_stu1_uid,  'syn-sl2-rehearsal-stu1@mas.sman1mlati.local',  TRUE),
        (v_stu2_uid,  'syn-sl2-rehearsal-stu2@mas.sman1mlati.local',  TRUE);

    INSERT INTO public.user_roles (user_id, role, linked_entity_id, active) VALUES
        (v_admin_uid, 'ADMIN',    'ADM-SYN-R06', TRUE),
        (v_pgw1_uid,  'PENGAWAS', 'PGW-SYN-R01', TRUE),
        (v_pgw2_uid,  'PENGAWAS', 'PGW-SYN-R02', TRUE),
        (v_stu1_uid,  'SISWA',    'SIS-SYN-R01', TRUE),
        (v_stu2_uid,  'SISWA',    'SIS-SYN-R02', TRUE);

    INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas, status) VALUES
        ('RNG-SYN-R01', 'Ruang Rehearsal 1', 36, 'AKTIF'),
        ('RNG-SYN-R02', 'Ruang Rehearsal 2', 36, 'AKTIF');

    INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state) VALUES
        (v_stu1_uid, 'SIS-SYN-R01', 'SYNR001', 'Peserta Rehearsal Satu', 'XII/SYN-A', 'syn_r06_siswa_1', 'AKTIF', 'ACTIVE'),
        (v_stu2_uid, 'SIS-SYN-R02', 'SYNR002', 'Peserta Rehearsal Dua',  'XII/SYN-B', 'syn_r06_siswa_2', 'AKTIF', 'ACTIVE');

    INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state) VALUES
        (v_pgw1_uid, 'PGW-SYN-R01', 'Pengawas Rehearsal Satu', 'syn_r06_pgw_1', 'AKTIF', 'ACTIVE'),
        (v_pgw2_uid, 'PGW-SYN-R02', 'Pengawas Rehearsal Dua',  'syn_r06_pgw_2', 'AKTIF', 'ACTIVE');

    INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, show_score_after_submit, status) VALUES
        ('PKT-SYN-R01', 'Paket Rehearsal Utama', 'Informatika Uji', 60, 'BOTH', FALSE, 'AKTIF')
    RETURNING id INTO v_pkg_uuid;

    INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, show_score_after_submit, status) VALUES
        ('PKT-SYN-R02', 'Paket Rehearsal BS 100', 'Matematika Uji', 60, 'BOTH', TRUE, 'AKTIF')
    RETURNING id INTO v_pkg_bs_uuid;

    -- Verify sync_question_package_id auto-fills package_id from paket_id
    INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
        ('PKT-SYN-R01', 'SOAL-SYN-PG',  1, 'PG',  '<p>Pilih B</p>', 'Alpha', 'Beta', 'Gamma', 'Delta', 'B', 1, 'AKTIF'),
        ('PKT-SYN-R01', 'SOAL-SYN-PGK', 2, 'PGK', '<p>Pilih A dan C</p>', 'Satu', 'Dua', 'Tiga', 'Empat', 'A, C', 1, 'AKTIF'),
        ('PKT-SYN-R01', 'SOAL-SYN-BS',  3, 'BS',  '<p>Pernyataan Benar/Salah</p>', 'Pernyataan 1', 'Pernyataan 2', 'Pernyataan 3', '', 'B,S,B', 1, 'AKTIF');

    INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, kunci_jawaban, poin, status) VALUES
        ('PKT-SYN-R02', 'SOAL-SYN-BS-ONLY', 1, 'BS', '<p>3 Pernyataan</p>', 'P1', 'P2', 'P3', 'B,S,B', 1, 'AKTIF');

    IF (SELECT count(*) FROM public.questions WHERE paket_id = 'PKT-SYN-R01' AND package_id = v_pkg_uuid) <> 3 THEN
        RAISE EXCEPTION 'FAIL REV-MED-01: sync_question_package_id did not auto-populate package_id';
    END IF;

    -- 2A (SL2-R06): Mismatched (package_id, paket_id) WITH valid 2 PG options MUST fail exact SQLSTATE 23503 (foreign_key_violation)
    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.questions (package_id, paket_id, id_soal, jenis_soal, pertanyaan_html, opsi_a, opsi_b, kunci_jawaban)
        VALUES (gen_random_uuid(), 'PKT-SYN-R01', 'SOAL-SYN-BAD-FK', 'PG', '<p>Valid options, wrong composite FK</p>', 'Alpha', 'Beta', 'A');
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '23503' THEN
        RAISE EXCEPTION 'FAIL SL2-R06 (2A): Expected SQLSTATE 23503 for mismatched (package_id, paket_id), got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    -- 2B (SL2-R06): PG question with < 2 populated options MUST fail exact SQLSTATE 22023 via trg_guard_questions
    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.questions (paket_id, id_soal, jenis_soal, pertanyaan_html, kunci_jawaban)
        VALUES ('PKT-SYN-R01', 'SOAL-SYN-BAD-OPTS', 'PG', '<p>Missing options</p>', 'A');
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '22023' THEN
        RAISE EXCEPTION 'FAIL SL2-R06 (2B): Expected SQLSTATE 22023 for PG < 2 options, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    INSERT INTO public.exam_sessions (sesi_id, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status) VALUES
        ('SES-SYN-R01', 'Sesi Rehearsal 1', CURRENT_DATE, TIME '07:00', TIME '17:00', 60, 'SYNTKN', FALSE, 'AKTIF'),
        ('SES-SYN-R02', 'Sesi Rehearsal 2', CURRENT_DATE, TIME '07:00', TIME '17:00', 60, 'SYNTK2', TRUE, 'AKTIF');

    INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status) VALUES
        ('PST-SYN-R01', 'SES-SYN-R01', 'SIS-SYN-R01', 'PKT-SYN-R01', 'Informatika Uji', 'RNG-SYN-R01', 'AKTIF', 'AKTIF'),
        ('PST-SYN-R02', 'SES-SYN-R02', 'SIS-SYN-R02', 'PKT-SYN-R02', 'Matematika Uji', 'RNG-SYN-R02', 'AKTIF', 'AKTIF');

    INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status) VALUES
        ('PGS-SYN-R01', 'SES-SYN-R01', 'PGW-SYN-R01', 'RNG-SYN-R01', 'AKTIF'),
        ('PGS-SYN-R02', 'SES-SYN-R02', 'PGW-SYN-R02', 'RNG-SYN-R02', 'AKTIF');

    -- ========================================================================
    -- 3. Constraint, Exact SQLSTATE Negative & Settings Upsert Tests
    -- ========================================================================
    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.students (id_siswa, nama, kelas, username)
        VALUES ('   ', 'Kosong', 'XII/SYN-A', 'blank_test_r06');
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '23514' THEN
        RAISE EXCEPTION 'FAIL CRIT-02: Expected SQLSTATE 23514 for blank id_siswa, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.rooms (ruang_id, nama_ruang, kapasitas)
        VALUES ('RNG-NEG', 'Negatif', -5);
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '23514' THEN
        RAISE EXCEPTION 'FAIL CRIT-02: Expected SQLSTATE 23514 for negative room capacity, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status)
        VALUES ('PST-SYN-DUP', 'SES-SYN-R01', 'SIS-SYN-R01', 'PKT-SYN-R01', 'Informatika Uji', 'RNG-SYN-R01', 'AKTIF', 'AKTIF');
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '23505' THEN
        RAISE EXCEPTION 'FAIL SL2-R06: Expected SQLSTATE 23505 for duplicate placement, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    INSERT INTO public.school_settings (key, value) VALUES ('nip_waka', 'SYN-1')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    INSERT INTO public.school_settings (key, value) VALUES ('nip_waka', 'SYN-2')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    IF (SELECT count(*) FROM public.school_settings WHERE key = 'nip_waka' AND value = 'SYN-2') <> 1 THEN
        RAISE EXCEPTION 'FAIL LOW-02: school_settings upsert failed';
    END IF;

    -- ========================================================================
    -- 4. Pure Answer Normalization & Blank BS Tests
    -- ========================================================================
    IF public.normalize_answer_key('PGK', ' c , A , a ') <> 'A,C' THEN
        RAISE EXCEPTION 'FAIL HIGH-03: PGK normalization mismatch';
    END IF;
    IF public.normalize_answer_key('BS', 'Benar, salah, -') <> 'B,S,-' THEN
        RAISE EXCEPTION 'FAIL HIGH-03: BS normalization mismatch';
    END IF;
    IF NOT public.is_answer_blank('BS', '-,-,-') THEN
        RAISE EXCEPTION 'FAIL HIGH-04: BS "-,-,-" MUST be classified as BLANK/KOSONG';
    END IF;
    IF public.is_answer_blank('BS', 'B,-,-') THEN
        RAISE EXCEPTION 'FAIL HIGH-04: partially answered BS must NOT be blank';
    END IF;

    -- ========================================================================
    -- 5. Partial Unique Indexes, Monotonic Revision Merge & Scoring Tests
    -- ========================================================================
    INSERT INTO public.exam_attempts (attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, first_login_at, started_at, deadline_at, status)
    VALUES ('SES-SYN-R01:PKT-SYN-R01:SIS-SYN-R01', 'OFFICIAL', 'SES-SYN-R01', 'PKT-SYN-R01', 'SIS-SYN-R01', 'RNG-SYN-R01', now(), now(), now() + interval '60 minutes', 'IN_PROGRESS')
    RETURNING id INTO v_attempt1;

    -- Duplicate official attempt must raise exact SQLSTATE 23505 (unique_violation)
    v_sqlstate := NULL;
    BEGIN
        INSERT INTO public.exam_attempts (attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, status)
        VALUES ('DUP-OFFICIAL', 'OFFICIAL', 'SES-SYN-R01', 'PKT-SYN-R01', 'SIS-SYN-R01', 'RNG-SYN-R01', 'IN_PROGRESS');
    EXCEPTION WHEN OTHERS THEN
        v_sqlstate := SQLSTATE;
    END;
    IF v_sqlstate IS DISTINCT FROM '23505' THEN
        RAISE EXCEPTION 'FAIL: Expected SQLSTATE 23505 for duplicate OFFICIAL attempt, got %', COALESCE(v_sqlstate, 'NONE');
    END IF;

    -- Save revision=2 (is_doubt=TRUE + BS "-,-,-"), verify stale revision=1 yields ROW_COUNT=0 and preserves B
    v_upserted_1 := public._merge_answer_payload(
        v_attempt1,
        'PKT-SYN-R01',
        jsonb_build_array(
            jsonb_build_object('id_soal', 'SOAL-SYN-PG',  'answer_json', '{"type":"PG","value":"B"}'::jsonb, 'is_doubt', FALSE, 'revision', 2),
            jsonb_build_object('id_soal', 'SOAL-SYN-PGK', 'answer_json', '{"type":"PGK","values":["A"]}'::jsonb, 'is_doubt', TRUE, 'revision', 2),
            jsonb_build_object('id_soal', 'SOAL-SYN-BS',  'answer_json', '{"type":"BS","values":[null,null,null]}'::jsonb, 'legacy_answer', '-,-,-', 'is_doubt', FALSE, 'revision', 2)
        ),
        'CLIENT_AUTOSAVE'
    );
    v_upserted_2 := public._merge_answer_payload(
        v_attempt1,
        'PKT-SYN-R01',
        jsonb_build_array(
            jsonb_build_object('id_soal', 'SOAL-SYN-PG', 'answer_json', '{"type":"PG","value":"D"}'::jsonb, 'is_doubt', TRUE, 'revision', 1)
        ),
        'CLIENT_AUTOSAVE'
    );

    SELECT legacy_answer, is_doubt, revision
    INTO v_saved_ans, v_saved_doubt, v_saved_rev
    FROM public.exam_answers
    WHERE attempt_id = v_attempt1 AND id_soal = 'SOAL-SYN-PG';
    IF v_upserted_1 <> 3 OR v_upserted_2 <> 0 OR v_saved_ans <> 'B' OR v_saved_rev <> 2 THEN
        RAISE EXCEPTION 'FAIL REV-MED-01: Monotonic revision guard failed (u1=%, u2=%, ans=%, rev=%)',
            v_upserted_1, v_upserted_2, v_saved_ans, v_saved_rev;
    END IF;

    SELECT is_doubt INTO v_saved_doubt
    FROM public.exam_answers
    WHERE attempt_id = v_attempt1 AND id_soal = 'SOAL-SYN-PGK';
    IF v_saved_doubt IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'FAIL HIGH-05: is_doubt failed to persist';
    END IF;

    -- Merge strike-4 PGK update
    PERFORM public._merge_answer_payload(
        v_attempt1,
        'PKT-SYN-R01',
        jsonb_build_array(
            jsonb_build_object('id_soal', 'SOAL-SYN-PGK', 'answer_json', '{"type":"PGK","values":["C","A"]}'::jsonb, 'is_doubt', FALSE, 'revision', 5)
        ),
        'VIOLATION_MERGE'
    );

    v_grade_res := public._grade_and_finalize_attempt(v_attempt1, 'DIBERHENTIKAN', 'STOPPED', 'AUTO_SUBMIT_VIOLATION_4');
    IF COALESCE((v_grade_res->>'duplicate')::boolean, TRUE)
       OR (v_grade_res->>'status') <> 'DIBERHENTIKAN'
       OR (v_grade_res->>'jumlah_benar')::int <> 2
       OR (v_grade_res->>'jumlah_salah')::int <> 0
       OR (v_grade_res->>'tidak_dijawab')::int <> 1 THEN
        RAISE EXCEPTION 'FAIL CRIT-03/HIGH-04: Grading mismatch: %', v_grade_res;
    END IF;

    -- Idempotent duplicate finalization
    v_dup_res := public._grade_and_finalize_attempt(v_attempt1, 'SELESAI', 'SUBMITTED', 'IDEMPOTENT_RESUBMIT');
    IF NOT COALESCE((v_dup_res->>'duplicate')::boolean, FALSE)
       OR (v_dup_res->>'id_hasil') <> (v_grade_res->>'id_hasil') THEN
        RAISE EXCEPTION 'FAIL: Idempotent finalize failed: %', v_dup_res;
    END IF;

    -- Test BS 5-element padded array ['B','S','B',null,null] scoring 100.00 against 3-statement key
    INSERT INTO public.exam_attempts (attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, first_login_at, started_at, deadline_at, status)
    VALUES ('SES-SYN-R02:PKT-SYN-R02:SIS-SYN-R02', 'OFFICIAL', 'SES-SYN-R02', 'PKT-SYN-R02', 'SIS-SYN-R02', 'RNG-SYN-R02', now(), now(), now() + interval '60 minutes', 'IN_PROGRESS')
    RETURNING id INTO v_attempt1;

    PERFORM public._merge_answer_payload(
        v_attempt1,
        'PKT-SYN-R02',
        jsonb_build_array(
            jsonb_build_object('id_soal', 'SOAL-SYN-BS-ONLY', 'answer_json', '{"type":"BS","values":["B","S","B",null,null]}'::jsonb, 'revision', 1)
        ),
        'FINAL_SUBMIT'
    );
    v_grade_res := public._grade_and_finalize_attempt(v_attempt1, 'SELESAI', 'SUBMITTED', 'SUBMIT_SELESAI');
    IF (v_grade_res->>'jumlah_benar')::int <> 1
       OR (v_grade_res->>'tidak_dijawab')::int <> 0
       OR (v_grade_res->>'skor')::numeric <> 100 THEN
        RAISE EXCEPTION 'FAIL REV-MED-01: 5-element BS trailing null padding failed to score 100: %', v_grade_res;
    END IF;

    -- Trigger atomic rollback leaving ZERO rehearsal records
    RAISE EXCEPTION 'REHEARSAL_PASSED_AND_ROLLED_BACK: SL2 standalone privileges, constraints, exact SQLSTATE checks (23503/22023/23514/23505), monotonic revision merge, BS padding & idempotent finalize succeeded';
END;
$$;
