-- Migration 18: Phase 6B.1B InsForge Backend Advisor Security Audit Hardening
-- Safe for InsForge transactional migration runner (no explicit transaction statements, no CONCURRENTLY, no DROP TABLE).
--
-- Rollback guide (if ever needed, run inside project_admin SQL migration):
-- -- Re-apply previous definitions from Migrations 3, 4, 5, 7, 10, 11, 17 for:
-- -- is_client_jwt_caller(), are_rooms_in_same_physical_room(TEXT, TEXT),
-- -- can_read_exam_media_object(TEXT, TEXT), rpc_verify_realtime_rls_status(),
-- -- rpc_admin_archive_operational_exam_data(TEXT), rpc_admin_restore_archived_exam_item(TEXT, TEXT),
-- -- _merge_answer_payload(UUID, TEXT, JSONB, TEXT), _grade_and_finalize_attempt(UUID, TEXT, TEXT, TEXT),
-- -- rpc_get_attempt_questions(UUID), rpc_get_attempt_state(UUID), rpc_save_answer_batch(UUID, JSONB, BOOLEAN),
-- -- rpc_report_violation_pending(UUID, TEXT, INT), rpc_release_violation_grace(UUID),
-- -- rpc_finalize_violation_grace(UUID, TEXT, JSONB), rpc_redeem_proctor_token(UUID, TEXT, TEXT),
-- -- rpc_submit_exam_attempt(UUID, JSONB, TEXT).
--
-- Remediates concrete security findings discovered during forensic audit of all 57 Advisor security items:
-- 1. public.is_client_jwt_caller(): check current_user, current_setting('role', true), and request.jwt.claim.role
--    in addition to auth.uid() and request.jwt.claims JSON.
-- 2. public.are_rooms_in_same_physical_room(TEXT, TEXT): fail closed (FALSE) when current_app_role() IS NULL
--    and require self-match to reference an existing unarchived row in public.rooms.
-- 3. public.can_read_exam_media_object(TEXT, TEXT): require AKTIF participant status, active pilihan_status,
--    and AKTIF unarchived exam_sessions + rooms in PENGAWAS official-exam branch.
-- 4. public.rpc_verify_realtime_rls_status(): restrict catalog security metadata inspection to ADMIN/GURU/PENGAWAS.
-- 5. public.rpc_admin_archive_operational_exam_data(TEXT) & public.rpc_admin_restore_archived_exam_item(TEXT, TEXT):
--    enforce fail-closed ADMIN / verified service-context check and block client-JWT archival when
--    production_cutover_locked = 'true'.
-- 6. All 8 attempt RPCs (rpc_get_attempt_questions, rpc_get_attempt_state, rpc_save_answer_batch,
--    rpc_report_violation_pending, rpc_release_violation_grace, rpc_finalize_violation_grace,
--    rpc_redeem_proctor_token, rpc_submit_exam_attempt): verify caller role + ownership/authorization BEFORE
--    acquiring FOR UPDATE locks and emit uniform 42501 for non-admin unauthorized or non-existent UUID probes.
-- 7. public._merge_answer_payload & public._grade_and_finalize_attempt: filter archived questions (q.archived_at IS NULL).

-- ============================================================================
-- 1. Hardened Client-JWT Caller Detection
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_client_jwt_caller()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_claims_raw TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_claim_role TEXT := lower(btrim(COALESCE(current_setting('request.jwt.claim.role', true), '')));
    v_pg_role    TEXT := lower(btrim(COALESCE(current_setting('role', true), '')));
    v_role       TEXT := '';
BEGIN
    IF (SELECT auth.uid()) IS NOT NULL THEN
        RETURN TRUE;
    END IF;

    IF current_user IN ('authenticated', 'anon') OR v_pg_role IN ('authenticated', 'anon') THEN
        RETURN TRUE;
    END IF;

    IF v_claim_role IN ('authenticated', 'anon') THEN
        RETURN TRUE;
    END IF;

    IF v_claims_raw IS NOT NULL AND left(v_claims_raw, 1) = '{' THEN
        BEGIN
            v_role := lower(btrim(COALESCE((v_claims_raw::jsonb ->> 'role'), '')));
        EXCEPTION WHEN others THEN
            RETURN TRUE;
        END;

        IF v_role IN ('authenticated', 'anon') THEN
            RETURN TRUE;
        END IF;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_client_jwt_caller() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_client_jwt_caller() TO authenticated;

-- ============================================================================
-- 2. Physical-Room Equivalence Guard (Fail Closed on Inactive/Locked/Unlinked)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.are_rooms_in_same_physical_room(
    p_ruang_1 TEXT,
    p_ruang_2 TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT CASE
        WHEN public.current_app_role() IS NULL
          OR NULLIF(btrim(COALESCE(p_ruang_1, '')), '') IS NULL
          OR NULLIF(btrim(COALESCE(p_ruang_2, '')), '') IS NULL THEN FALSE
        WHEN p_ruang_1 = p_ruang_2 THEN EXISTS (
            SELECT 1
            FROM public.rooms r1
            WHERE r1.ruang_id = p_ruang_1
              AND r1.archived_at IS NULL
        )
        ELSE EXISTS (
            SELECT 1
            FROM public.rooms r1
            JOIN public.rooms r2 ON r2.ruang_id = p_ruang_2
            WHERE r1.ruang_id = p_ruang_1
              AND r1.archived_at IS NULL
              AND r2.archived_at IS NULL
              AND r1.physical_room_id IS NOT NULL
              AND r1.physical_room_id = r2.physical_room_id
              AND COALESCE(r1.period_id, '') = COALESCE(r2.period_id, '')
        )
    END;
$$;

REVOKE ALL ON FUNCTION public.are_rooms_in_same_physical_room(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.are_rooms_in_same_physical_room(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 3. Strict Proctor Active Session/Room/Participant Media Authorization
-- ============================================================================
CREATE OR REPLACE FUNCTION public.can_read_exam_media_object(
    p_bucket TEXT,
    p_key TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_uid      UUID := (SELECT auth.uid());
    v_role     TEXT;
    v_paket_id TEXT;
BEGIN
    IF NOT public.is_exam_media_storage_enabled() THEN
        RETURN FALSE;
    END IF;

    IF p_bucket <> 'exam-media' OR p_key IS NULL OR v_uid IS NULL THEN
        RETURN FALSE;
    END IF;

    IF pg_catalog.split_part(p_key, '/', 1) <> 'packages' THEN
        RETURN FALSE;
    END IF;

    v_paket_id := btrim(pg_catalog.split_part(p_key, '/', 2));
    IF v_paket_id = '' OR pg_catalog.split_part(p_key, '/', 3) = '' OR pg_catalog.split_part(p_key, '/', 4) = '' THEN
        RETURN FALSE;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.exam_media_assets ema
        WHERE ema.bucket = p_bucket
          AND ema.object_key = p_key
    ) THEN
        RETURN FALSE;
    END IF;

    SELECT ur.role
      INTO v_role
    FROM public.user_roles ur
    WHERE ur.user_id = v_uid
      AND ur.active = TRUE
      AND ur.must_change_password = FALSE
    LIMIT 1;

    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_role = 'ADMIN' THEN
        RETURN TRUE;
    END IF;

    IF v_role = 'GURU' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_teacher = TRUE
              AND qp.archived_at IS NULL
              AND (
                  qp.owner_staff_id = pr.id_pengawas
                  OR '*' = ANY(pr.assigned_mapel)
                  OR EXISTS (
                      SELECT 1
                      FROM unnest(pr.assigned_mapel) AS m
                      WHERE upper(btrim(m)) = upper(btrim(qp.mapel))
                  )
              )
        );
    END IF;

    IF v_role = 'PENGAWAS' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.proctors pr
            JOIN public.question_packages qp ON qp.paket_id = v_paket_id
            WHERE pr.auth_user_id = v_uid
              AND pr.status = 'AKTIF'
              AND pr.credential_state <> 'LOCKED'
              AND pr.is_proctor = TRUE
              AND qp.archived_at IS NULL
              AND (
                  EXISTS (
                      SELECT 1
                      FROM public.practice_proctor_assignments ppa
                      WHERE ppa.id_pengawas = pr.id_pengawas
                        AND ppa.paket_id = v_paket_id
                        AND ppa.status = 'AKTIF'
                        AND ppa.archived_at IS NULL
                  )
                  OR EXISTS (
                      SELECT 1
                      FROM public.exam_participants ep
                      JOIN public.proctor_session_assignments psa
                        ON psa.sesi_id = ep.sesi_id
                       AND public.are_rooms_in_same_physical_room(psa.ruang_id, ep.ruang_id)
                      JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
                      JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
                      WHERE ep.paket_id = v_paket_id
                        AND ep.status = 'AKTIF'
                        AND ep.archived_at IS NULL
                        AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
                        AND psa.id_pengawas = pr.id_pengawas
                        AND psa.status = 'AKTIF'
                        AND psa.archived_at IS NULL
                        AND es.status = 'AKTIF'
                        AND es.archived_at IS NULL
                        AND rm.status = 'AKTIF'
                        AND rm.archived_at IS NULL
                  )
              )
        );
    END IF;

    IF v_role = 'SISWA' THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.students st
            JOIN public.exam_attempts ea ON ea.id_siswa = st.id_siswa
            LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
            WHERE st.auth_user_id = v_uid
              AND st.status = 'AKTIF'
              AND st.credential_state <> 'LOCKED'
              AND ea.paket_id = v_paket_id
              AND ea.status = 'IN_PROGRESS'
              AND COALESCE(vs.is_blocked, FALSE) = FALSE
              AND COALESCE(vs.is_stopped, FALSE) = FALSE
              AND (ea.deadline_at IS NULL OR now() <= ea.deadline_at + interval '15 seconds')
              AND (vs.pending_grace_until IS NULL OR now() <= vs.pending_grace_until + interval '3 seconds')
        );
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_read_exam_media_object(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 4. Restrict Realtime Catalog Status Inspection to Staff/Admin Roles
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_verify_realtime_rls_status()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role         TEXT := public.current_app_role();
    v_channels_rls BOOLEAN := FALSE;
    v_messages_rls BOOLEAN := FALSE;
    v_sub_policies INT := 0;
    v_pub_policies INT := 0;
    v_enabled_cnt  INT := 0;
BEGIN
    IF COALESCE(v_role, '') NOT IN ('ADMIN', 'GURU', 'PENGAWAS') THEN
        RAISE EXCEPTION 'Akses ditolak: status keamanan realtime hanya tersedia untuk Admin atau Staf aktif.'
            USING ERRCODE = '42501';
    END IF;

    SELECT COALESCE(c.relrowsecurity, FALSE) INTO v_channels_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'realtime' AND c.relname = 'channels';

    SELECT COALESCE(c.relrowsecurity, FALSE) INTO v_messages_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'realtime' AND c.relname = 'messages';

    SELECT count(*)::int INTO v_sub_policies
    FROM pg_policies
    WHERE schemaname = 'realtime' AND tablename = 'channels';

    SELECT count(*)::int INTO v_pub_policies
    FROM pg_policies
    WHERE schemaname = 'realtime' AND tablename = 'messages';

    SELECT count(*)::int INTO v_enabled_cnt
    FROM realtime.channels
    WHERE pattern IN ('exam_session:%', 'attempt_control:%') AND enabled = TRUE;

    RETURN jsonb_build_object(
        'native_channels_rls', v_channels_rls,
        'native_messages_rls', v_messages_rls,
        'native_subscribe_policies', v_sub_policies,
        'native_publish_policies', v_pub_policies,
        'native_channels_enabled', v_enabled_cnt,
        'native_realtime_safe', (v_channels_rls AND v_messages_rls AND v_sub_policies > 0 AND v_pub_policies > 0 AND v_enabled_cnt > 0),
        'active_mode', CASE
            WHEN v_channels_rls AND v_messages_rls AND v_sub_policies > 0 AND v_pub_policies > 0 AND v_enabled_cnt > 0
            THEN 'NATIVE_REALTIME_RLS'
            ELSE 'FAIL_CLOSED_OUTBOX_RLS'
        END
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_verify_realtime_rls_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_verify_realtime_rls_status() TO authenticated;

-- ============================================================================
-- 5. Fail-Closed Archive & Restore Administrative RPC Guards
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_admin_archive_operational_exam_data(
    p_reason TEXT DEFAULT 'OPERATIONAL_CLEAN_RESET'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_now            TIMESTAMPTZ := now();
    v_reason         TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'OPERATIONAL_CLEAN_RESET');
    v_in_progress    INT := 0;
    v_ppa            INT := 0;
    v_ppa_stu        INT := 0;
    v_psa            INT := 0;
    v_ep             INT := 0;
    v_qp             INT := 0;
    v_q              INT := 0;
    v_es             INT := 0;
    v_rm             INT := 0;
    v_hist_attempts  INT := 0;
    v_hist_results   INT := 0;
    v_hist_answers   INT := 0;
    v_hist_vlogs     INT := 0;
    v_hist_alogs     INT := 0;
BEGIN
    IF NOT (
        public.is_admin()
        OR (
            NOT public.is_client_jwt_caller()
            AND COALESCE(NULLIF(btrim(current_setting('role', true)), ''), 'none') NOT IN ('authenticated', 'anon')
            AND session_user IN ('postgres', 'project_admin')
        )
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat mengarsipkan konfigurasi ujian.'
            USING ERRCODE = '42501';
    END IF;

    IF public.is_client_jwt_caller() AND EXISTS (
        SELECT 1
        FROM public.school_settings ss
        WHERE ss.key = 'production_cutover_locked'
          AND lower(btrim(ss.value)) = 'true'
    ) THEN
        RAISE EXCEPTION 'Pengarsipan massal melalui sesi klien diblokir karena kunci production_cutover_locked aktif.'
            USING ERRCODE = '42501';
    END IF;

    SELECT count(*)::int INTO v_in_progress
    FROM public.exam_attempts ea
    WHERE ea.status = 'IN_PROGRESS';

    IF v_in_progress > 0 THEN
        RAISE EXCEPTION 'Pengarsipan dibatalkan: terdapat % peserta ujian berstatus IN_PROGRESS.', v_in_progress
            USING ERRCODE = '42501';
    END IF;

    UPDATE public.practice_proctor_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ppa = ROW_COUNT;

    UPDATE public.practice_package_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ppa_stu = ROW_COUNT;

    UPDATE public.proctor_session_assignments
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_psa = ROW_COUNT;

    UPDATE public.exam_participants
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_ep = ROW_COUNT;

    UPDATE public.question_packages
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_qp = ROW_COUNT;

    UPDATE public.questions
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_q = ROW_COUNT;

    UPDATE public.exam_sessions
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = CASE WHEN status = 'SELESAI' THEN 'SELESAI' ELSE 'NONAKTIF' END,
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_es = ROW_COUNT;

    UPDATE public.rooms
    SET
        archived_previous_status = COALESCE(archived_previous_status, status),
        archived_at              = v_now,
        status                   = 'NONAKTIF',
        updated_at               = v_now
    WHERE archived_at IS NULL;
    GET DIAGNOSTICS v_rm = ROW_COUNT;

    SELECT count(*)::int INTO v_hist_attempts FROM public.exam_attempts;
    SELECT count(*)::int INTO v_hist_results FROM public.exam_results;
    SELECT count(*)::int INTO v_hist_answers FROM public.exam_answers;
    SELECT count(*)::int INTO v_hist_vlogs FROM public.violation_logs;
    SELECT count(*)::int INTO v_hist_alogs FROM public.activity_logs;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'SYSTEM_OPERATIONS',
        'ADMIN_ARCHIVE_OPERATIONAL_RESET',
        format(
            'Arsip non-destruktif [%s]: paket=%s, soal=%s, ruang=%s, sesi=%s, peserta=%s, pengawas_ruang=%s, latihan_paket=%s, latihan_pengawas=%s. Riwayat (attempts=%s, results=%s, answers=%s) dipertahankan.',
            v_reason, v_qp, v_q, v_rm, v_es, v_ep, v_psa, v_ppa_stu, v_ppa, v_hist_attempts, v_hist_results, v_hist_answers
        ),
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'archived', TRUE,
        'reason', v_reason,
        'archived_at', v_now,
        'archived_counts', jsonb_build_object(
            'question_packages', v_qp,
            'questions', v_q,
            'rooms', v_rm,
            'exam_sessions', v_es,
            'exam_participants', v_ep,
            'proctor_session_assignments', v_psa,
            'practice_package_assignments', v_ppa_stu,
            'practice_proctor_assignments', v_ppa
        ),
        'preserved_historical_counts', jsonb_build_object(
            'exam_attempts', v_hist_attempts,
            'exam_results', v_hist_results,
            'exam_answers', v_hist_answers,
            'violation_logs', v_hist_vlogs,
            'activity_logs', v_hist_alogs + 1
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_archive_operational_exam_data(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_archive_operational_exam_data(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_restore_archived_exam_item(
    p_entity TEXT,
    p_entity_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_entity    TEXT := lower(btrim(COALESCE(p_entity, '')));
    v_id        TEXT := btrim(COALESCE(p_entity_id, ''));
    v_now       TIMESTAMPTZ := now();
    v_restored  INT := 0;
    v_q_rest    INT := 0;
BEGIN
    IF NOT (
        public.is_admin()
        OR (
            NOT public.is_client_jwt_caller()
            AND COALESCE(NULLIF(btrim(current_setting('role', true)), ''), 'none') NOT IN ('authenticated', 'anon')
            AND session_user IN ('postgres', 'project_admin')
        )
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Admin aktif yang dapat memulihkan arsip.'
            USING ERRCODE = '42501';
    END IF;

    IF v_id = '' THEN
        RAISE EXCEPTION 'ID entitas pemulihan wajib diisi.' USING ERRCODE = '22023';
    END IF;

    IF v_entity = 'package' THEN
        UPDATE public.questions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_q_rest = ROW_COUNT;

        UPDATE public.question_packages
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE paket_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'room' THEN
        UPDATE public.rooms
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE ruang_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'session' THEN
        UPDATE public.exam_sessions
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'DRAFT'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE sesi_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'participant' THEN
        IF EXISTS (
            SELECT 1
            FROM public.exam_participants ep
            LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
            LEFT JOIN public.rooms r ON r.ruang_id = ep.ruang_id
            LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
            WHERE ep.peserta_id = v_id
              AND ep.archived_at IS NOT NULL
              AND (es.archived_at IS NOT NULL OR r.archived_at IS NOT NULL OR qp.archived_at IS NOT NULL)
        ) THEN
            RAISE EXCEPTION 'Pulihkan sesi, ruang, dan paket soal induk terlebih dahulu sebelum memulihkan peserta "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.exam_participants
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE peserta_id = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'proctor_session_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.proctor_session_assignments psa
            LEFT JOIN public.exam_sessions es ON es.sesi_id = psa.sesi_id
            LEFT JOIN public.rooms r ON r.ruang_id = psa.ruang_id
            WHERE psa.id_penugasan = v_id
              AND psa.archived_at IS NOT NULL
              AND (es.archived_at IS NOT NULL OR r.archived_at IS NOT NULL)
        ) THEN
            RAISE EXCEPTION 'Pulihkan sesi dan ruang ujian induk terlebih dahulu sebelum memulihkan penugasan pengawas "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.proctor_session_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_package_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.practice_package_assignments ppa
            JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
            WHERE ppa.id_penugasan = v_id
              AND ppa.archived_at IS NOT NULL
              AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Pulihkan paket soal induk terlebih dahulu sebelum memulihkan latihan "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.practice_package_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSIF v_entity = 'practice_proctor_assignment' THEN
        IF EXISTS (
            SELECT 1
            FROM public.practice_proctor_assignments ppa
            JOIN public.question_packages qp ON qp.paket_id = ppa.paket_id
            WHERE ppa.id_penugasan = v_id
              AND ppa.archived_at IS NOT NULL
              AND qp.archived_at IS NOT NULL
        ) THEN
            RAISE EXCEPTION 'Pulihkan paket soal induk terlebih dahulu sebelum memulihkan tugas latihan pengawas "%".', v_id
                USING ERRCODE = '42501';
        END IF;

        UPDATE public.practice_proctor_assignments
        SET
            status                   = COALESCE(NULLIF(archived_previous_status, ''), 'AKTIF'),
            archived_at              = NULL,
            archived_previous_status = NULL,
            updated_at               = v_now
        WHERE id_penugasan = v_id
          AND archived_at IS NOT NULL;
        GET DIAGNOSTICS v_restored = ROW_COUNT;
    ELSE
        RAISE EXCEPTION 'Jenis entitas arsip tidak dikenal: %', p_entity USING ERRCODE = '22023';
    END IF;

    IF v_restored = 0 THEN
        RAISE EXCEPTION 'Item arsip (%: %) tidak ditemukan atau belum diarsipkan.', v_entity, v_id
            USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'SYSTEM_OPERATIONS',
        'ADMIN_RESTORE_ARCHIVED_ITEM',
        'Memulihkan arsip ' || v_entity || ' (' || v_id || ', soal ikut pulih=' || v_q_rest || ')',
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'restored', TRUE,
        'entity', v_entity,
        'entity_id', v_id,
        'restored_count', v_restored,
        'restored_questions', v_q_rest
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_admin_restore_archived_exam_item(TEXT, TEXT) TO authenticated;

-- ============================================================================
-- 6. Filter Archived Questions Inside Merge & Grading Helpers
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
          AND q.archived_at IS NULL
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

REVOKE ALL ON FUNCTION public._grade_and_finalize_attempt(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 7. Attempt RPCs: Auth-Before-Lock & Uniform 42501 Anti-Enumeration
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_get_attempt_questions(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_role      TEXT := public.current_app_role();
    v_is_admin  BOOLEAN := (v_role = 'ADMIN');
    v_owner_id  TEXT;
    v_ea        public.exam_attempts%ROWTYPE;
    v_vs        public.violation_states%ROWTYPE;
    v_questions JSONB;
    v_answers   JSONB;
    v_now       TIMESTAMPTZ := now();
BEGIN
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses soal ditolak untuk pengguna ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id;

    IF v_role = 'SISWA' THEN
        IF v_ea.status <> 'IN_PROGRESS' THEN
            RAISE EXCEPTION 'Sesi ujian belum dimulai atau sudah berakhir (%)', v_ea.status USING ERRCODE = '42501';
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
      AND q.status = 'AKTIF'
      AND q.archived_at IS NULL;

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

REVOKE ALL ON FUNCTION public.rpc_get_attempt_questions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_questions(UUID) TO authenticated;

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

REVOKE ALL ON FUNCTION public.rpc_get_attempt_state(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_get_attempt_state(UUID) TO authenticated;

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
    v_owner_id TEXT;
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_now      TIMESTAMPTZ := now();
    v_count    INT := 0;
    v_max_rev  INT := 0;
BEGIN
    IF v_id_siswa IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: sesi siswa aktif diperlukan' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND OR v_owner_id <> v_id_siswa THEN
        RAISE EXCEPTION 'Akses ditolak: Anda bukan pemilik percobaan ujian ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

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
    v_owner_id TEXT;
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_student  public.students%ROWTYPE;
    v_now      TIMESTAMPTZ := now();
    v_grace    INT := LEAST(60, GREATEST(5, COALESCE(p_grace_seconds, 25)));
    v_reason   TEXT := COALESCE(NULLIF(btrim(p_reason), ''), 'OUT_OF_FOCUS');
BEGIN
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

REVOKE ALL ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_report_violation_pending(UUID, TEXT, INT) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_release_violation_grace(p_attempt_id UUID)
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
    v_now      TIMESTAMPTZ := now();
BEGIN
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

REVOKE ALL ON FUNCTION public.rpc_release_violation_grace(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_release_violation_grace(UUID) TO authenticated;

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
    v_role       TEXT := public.current_app_role();
    v_is_admin   BOOLEAN := (v_role = 'ADMIN');
    v_owner_id   TEXT;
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
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak untuk finalisasi pelanggaran' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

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

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    v_actor_role := COALESCE(v_role, 'SYSTEM');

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

    IF v_role = 'SISWA'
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

REVOKE ALL ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_finalize_violation_grace(UUID, TEXT, JSONB) TO authenticated;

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
    v_owner_id TEXT;
    v_ea       public.exam_attempts%ROWTYPE;
    v_vs       public.violation_states%ROWTYPE;
    v_student  public.students%ROWTYPE;
    v_hash     TEXT;
    v_purpose  TEXT;
    v_nonce    TEXT;
    v_now      TIMESTAMPTZ := now();
BEGIN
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

REVOKE ALL ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_redeem_proctor_token(UUID, TEXT, TEXT) TO authenticated;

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
    v_role           TEXT := public.current_app_role();
    v_is_admin       BOOLEAN := (v_role = 'ADMIN');
    v_owner_id       TEXT;
    v_ea             public.exam_attempts%ROWTYPE;
    v_vs             public.violation_states%ROWTYPE;
    v_req_status     TEXT := upper(btrim(COALESCE(p_status, 'SELESAI')));
    v_result_status  TEXT := 'SELESAI';
    v_attempt_status TEXT := 'SUBMITTED';
BEGIN
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    SELECT ea.id_siswa INTO v_owner_id
    FROM public.exam_attempts ea
    WHERE ea.id = p_attempt_id;

    IF NOT FOUND THEN
        IF v_is_admin THEN
            RAISE EXCEPTION 'Attempt % not found', p_attempt_id USING ERRCODE = 'P0002';
        END IF;
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    IF NOT (
        v_is_admin
        OR (v_role = 'SISWA' AND v_owner_id = public.current_student_id())
    ) THEN
        RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengumpulkan ujian ini' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_ea
    FROM public.exam_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

    SELECT * INTO v_vs
    FROM public.violation_states
    WHERE attempt_id = p_attempt_id
    FOR UPDATE;

    IF v_ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT') OR COALESCE(v_vs.is_stopped, FALSE) THEN
        RETURN public._grade_and_finalize_attempt(
            p_attempt_id,
            CASE WHEN v_ea.status = 'STOPPED' OR COALESCE(v_vs.is_stopped, FALSE) THEN 'DIBERHENTIKAN' ELSE 'SELESAI' END,
            v_ea.status,
            'IDEMPOTENT_RESUBMIT'
        );
    END IF;

    IF v_ea.status = 'NOT_STARTED' AND NOT v_is_admin THEN
        RAISE EXCEPTION 'Sesi ujian belum dimulai; tidak dapat mengumpulkan ujian'
            USING ERRCODE = '42501';
    END IF;

    IF (
        COALESCE(v_vs.is_blocked, FALSE)
        OR (v_ea.mode = 'OFFICIAL' AND v_vs.pending_grace_until IS NOT NULL AND now() > v_vs.pending_grace_until + interval '3 seconds')
    )
       AND NOT v_is_admin
       AND (v_ea.deadline_at IS NULL OR now() < v_ea.deadline_at)
    THEN
        RAISE EXCEPTION 'Sesi ujian sedang terkunci atau melewati masa toleransi; selesaikan verifikasi pelanggaran terlebih dahulu'
            USING ERRCODE = '42501';
    END IF;

    IF p_final_answers IS NOT NULL AND jsonb_typeof(p_final_answers) = 'array' THEN
        PERFORM public._merge_answer_payload(p_attempt_id, v_ea.paket_id, p_final_answers, 'FINAL_SUBMIT');
    END IF;

    IF v_req_status = 'DIBERHENTIKAN' AND v_is_admin THEN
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

REVOKE ALL ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_submit_exam_attempt(UUID, JSONB, TEXT) TO authenticated;
