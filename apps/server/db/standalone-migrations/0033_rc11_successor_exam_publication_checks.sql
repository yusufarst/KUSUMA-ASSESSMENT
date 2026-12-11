-- Evaluate the selected examination. The legacy dynamic readiness report counts placements
-- and room capacity but does not establish that each placement has a usable package and proctor.
CREATE FUNCTION public.rpc_admin_exam_publication_issues(p_period_id text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_issues jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Pemeriksaan publikasi memerlukan Admin.' USING ERRCODE = '42501'; END IF;
    IF p_period_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.exam_periods p WHERE p.period_id = p_period_id) THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_REQUIRED' USING ERRCODE = '22023';
    END IF;
    WITH sessions AS MATERIALIZED (
        SELECT s.sesi_id,s.token,s.tanggal,s.jam_mulai,s.jam_selesai
        FROM public.exam_sessions s WHERE s.period_id = p_period_id AND s.status = 'AKTIF' AND s.archived_at IS NULL
    ), placements AS MATERIALIZED (
        SELECT ep.sesi_id,ep.paket_id,ep.id_siswa,ep.ruang_id,ep.period_id
        FROM public.exam_participants ep JOIN sessions s USING (sesi_id)
        WHERE ep.status = 'AKTIF' AND ep.archived_at IS NULL
          AND upper(btrim(COALESCE(ep.pilihan_status,'AKTIF'))) NOT IN ('NONAKTIF','TIDAK','FALSE','0')
    ), required_packages AS MATERIALIZED (
        SELECT DISTINCT ep.paket_id FROM placements ep
    ), issues AS (
        SELECT 'SCHEDULE' AS section, 'NO_PUBLISHED_SESSION' AS code, NULL::text AS target WHERE NOT EXISTS (SELECT 1 FROM sessions)
        UNION ALL
        SELECT 'SCHEDULE','SESSION_CODE_MISSING',s.sesi_id FROM sessions s WHERE NULLIF(btrim(s.token),'') IS NULL
        UNION ALL
        SELECT 'PARTICIPANTS','SESSION_WITHOUT_PLACEMENTS',s.sesi_id FROM sessions s
        WHERE NOT EXISTS (SELECT 1 FROM placements ep WHERE ep.sesi_id = s.sesi_id AND ep.period_id = p_period_id)
        UNION ALL
        SELECT 'PARTICIPANTS','PLACEMENT_PERIOD_UNVERIFIED',ep.sesi_id FROM placements ep WHERE ep.period_id IS DISTINCT FROM p_period_id
        UNION ALL
        SELECT 'PARTICIPANTS','ACCOUNT_UNAVAILABLE',ep.sesi_id FROM placements ep
        WHERE NOT EXISTS (
            SELECT 1 FROM public.students st JOIN auth.users u ON u.id = st.auth_user_id
            JOIN public.user_roles ur ON ur.user_id = u.id AND ur.linked_entity_id = st.id_siswa
            WHERE st.id_siswa = ep.id_siswa AND st.status = 'AKTIF' AND st.credential_state <> 'LOCKED'
              AND ur.role = 'SISWA' AND ur.active AND u.disabled_at IS NULL AND u.account_env = 'OFFICIAL'
        )
        UNION ALL
        SELECT 'PACKAGES','PACKAGE_NOT_READY',req.paket_id FROM required_packages req
        WHERE NOT EXISTS (
            SELECT 1 FROM public.question_packages p WHERE p.paket_id = req.paket_id AND (p.period_id IS NULL OR p.period_id = p_period_id)
              AND p.status = 'AKTIF' AND p.archived_at IS NULL AND p.mode_default IN ('OFFICIAL','BOTH')
              AND EXISTS (SELECT 1 FROM public.questions q WHERE q.paket_id = p.paket_id AND q.status = 'AKTIF' AND q.archived_at IS NULL)
        )
        UNION ALL
        SELECT 'ACADEMIC','TEACHER_SUBJECT_UNCOVERED',req.paket_id FROM required_packages req JOIN public.question_packages p USING (paket_id)
        WHERE NOT EXISTS (
            SELECT 1 FROM public.proctors t JOIN auth.users u ON u.id = t.auth_user_id
            JOIN public.user_roles ur ON ur.user_id = u.id AND ur.linked_entity_id = t.id_pengawas
            WHERE t.status = 'AKTIF' AND t.is_teacher AND t.credential_state <> 'LOCKED' AND u.disabled_at IS NULL
              AND ur.active AND ur.role IN ('GURU','PENGAWAS')
              AND u.account_env = 'OFFICIAL' AND EXISTS (SELECT 1 FROM unnest(t.assigned_mapel) subject
                  WHERE upper(btrim(subject)) IN ('*',upper(btrim(p.mapel))))
        )
        UNION ALL
        SELECT 'ROOMS','ROOM_OUTSIDE_EXAM',ep.sesi_id FROM placements ep WHERE NOT EXISTS (
            SELECT 1 FROM public.rooms r WHERE r.ruang_id = ep.ruang_id AND r.archived_at IS NULL AND r.status = 'AKTIF'
              AND (r.period_id IS NULL OR r.period_id = p_period_id)
        )
        UNION ALL
        SELECT 'PROCTORS','OCCUPIED_ROOM_WITHOUT_PROCTOR',ep.sesi_id || ' / ' || COALESCE(ep.ruang_id,'')
        FROM placements ep LEFT JOIN public.rooms regular ON regular.ruang_id = ep.ruang_id
        WHERE NOT EXISTS (
            SELECT 1 FROM public.proctor_session_assignments psa JOIN public.proctors pr ON pr.id_pengawas = psa.id_pengawas
            JOIN auth.users u ON u.id = pr.auth_user_id
            JOIN public.user_roles ur ON ur.user_id = u.id AND ur.linked_entity_id = pr.id_pengawas
            JOIN public.rooms assigned ON assigned.ruang_id = psa.ruang_id
            WHERE psa.sesi_id = ep.sesi_id AND psa.period_id = p_period_id AND psa.status = 'AKTIF' AND psa.archived_at IS NULL
              AND pr.is_proctor AND pr.status = 'AKTIF' AND pr.credential_state <> 'LOCKED' AND u.disabled_at IS NULL AND u.account_env = 'OFFICIAL'
              AND ur.active AND ur.role IN ('GURU','PENGAWAS')
              AND assigned.status = 'AKTIF' AND assigned.archived_at IS NULL AND (assigned.period_id IS NULL OR assigned.period_id = p_period_id)
              AND (assigned.ruang_id = ep.ruang_id OR (regular.physical_room_id IS NOT NULL AND regular.physical_room_id = assigned.physical_room_id))
        )
    ), grouped AS (
        SELECT section,code,count(*)::int AS affected,min(target) AS example FROM issues GROUP BY section,code
    )
    SELECT COALESCE(jsonb_agg(to_jsonb(grouped) ORDER BY section,code),'[]'::jsonb) INTO v_issues FROM grouped;

    RETURN jsonb_build_object('period_id',p_period_id,'issues',v_issues,'valid',jsonb_array_length(v_issues) = 0);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_exam_publication_issues(text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_exam_publication_issues(text) TO authenticated;

CREATE FUNCTION public.rpc_admin_add_exam_requirement(p_period_id text,p_sesi_id text,p_paket_id text,p_grade text,p_rombel text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_session public.exam_sessions%ROWTYPE;
    v_package public.question_packages%ROWTYPE;
    v_count int;
    v_key text;
    v_inserted int;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Persyaratan ujian memerlukan Admin.' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM public.exam_periods p WHERE p.period_id = p_period_id AND p.status <> 'ARSIP' FOR SHARE;
    IF NOT FOUND OR p_grade IS NULL OR p_grade NOT IN ('X','XI','XII') THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_REQUIRED' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_session FROM public.exam_sessions s WHERE s.sesi_id = p_sesi_id AND s.period_id = p_period_id AND s.archived_at IS NULL FOR SHARE;
    SELECT * INTO v_package FROM public.question_packages p WHERE p.paket_id = p_paket_id AND p.period_id = p_period_id AND p.archived_at IS NULL FOR SHARE;
    IF v_session.sesi_id IS NULL OR v_package.paket_id IS NULL THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Sesi dan paket harus berasal dari ujian yang dipilih.' USING ERRCODE = '23514';
    END IF;
    IF v_session.status IN ('NONAKTIF','SELESAI') OR EXISTS (
        SELECT 1 FROM public.exam_attempts a WHERE a.sesi_id = v_session.sesi_id AND a.status = 'IN_PROGRESS'
    ) THEN
        RAISE EXCEPTION 'EXAM_REQUIREMENT_SESSION_CLOSED' USING ERRCODE = '55000';
    END IF;
    SELECT count(*)::int INTO v_count FROM public.students s WHERE s.kelas = p_rombel AND s.status = 'AKTIF';
    IF v_count = 0 THEN RAISE EXCEPTION 'Rombel yang dipilih tidak memiliki siswa aktif.' USING ERRCODE = '22023'; END IF;
    v_key := 'PERSIAPAN-' || md5(jsonb_build_array(p_period_id,p_sesi_id,p_paket_id,p_grade,p_rombel)::text);
    INSERT INTO public.expected_exam_requirements(requirement_key,period_id,sesi_id,kode_sesi,exam_date,grade,rombel,subject_label,expected_paket_ids,expected_student_count,updated_by)
    VALUES (v_key,p_period_id,p_sesi_id,COALESCE(NULLIF(v_session.kode_sesi,''),v_session.sesi_id),v_session.tanggal,p_grade,p_rombel,
            v_package.mapel,ARRAY[p_paket_id],v_count,auth.uid())
    ON CONFLICT (requirement_key) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    RETURN jsonb_build_object('period_id',p_period_id,'requirement_key',v_key,'expected_student_count',v_count,'inserted',v_inserted = 1);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_add_exam_requirement(text,text,text,text,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_add_exam_requirement(text,text,text,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.guard_exam_period_publication()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_publish boolean;
    v_update boolean;
    v_readiness jsonb;
BEGIN
    v_update := TG_OP = 'UPDATE';
    v_publish := (NEW.is_current AND (NOT v_update OR NOT OLD.is_current))
              OR (NEW.status = 'AKTIF' AND (NOT v_update OR OLD.status <> 'AKTIF'));
    IF v_publish OR (v_update AND (OLD.is_current IS DISTINCT FROM NEW.is_current OR (OLD.status <> 'ARSIP' AND NEW.status = 'ARSIP'))) THEN
        PERFORM public.exam_maintenance_require_quiet();
    END IF;
    IF v_update AND OLD.status = 'AKTIF' AND NEW.status = 'ARSIP' AND EXISTS (
        SELECT 1 FROM public.exam_sessions s WHERE s.period_id = OLD.period_id AND s.archived_at IS NULL AND s.status IN ('DRAFT','AKTIF')
    ) THEN
        RAISE EXCEPTION 'EXAM_PERIOD_SESSIONS_UNFINISHED' USING ERRCODE = '55000';
    END IF;
    IF v_publish THEN
        IF NOT public.is_admin() THEN RAISE EXCEPTION 'EXAM_PERIOD_PUBLICATION_ADMIN_REQUIRED' USING ERRCODE = '42501'; END IF;
        IF NOT v_update THEN RAISE EXCEPTION 'EXAM_PERIOD_NOT_READY' USING ERRCODE = '55000'; END IF;
        v_readiness := public.rpc_admin_exam_readiness(NEW.period_id);
        IF (v_readiness->'period'->>'period_id') IS DISTINCT FROM NEW.period_id
           OR (v_readiness->'overall'->>'is_fully_ready') IS DISTINCT FROM 'true'
           OR (public.rpc_admin_exam_publication_issues(NEW.period_id)->>'valid') IS DISTINCT FROM 'true' THEN
            RAISE EXCEPTION 'EXAM_PERIOD_NOT_READY' USING ERRCODE = '55000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.guard_active_exam_session_completion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.exam_attempts a WHERE a.sesi_id = OLD.sesi_id AND a.status = 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'EXAM_SESSION_STILL_IN_PROGRESS: Selesaikan pengerjaan peserta sebelum menutup sesi atau mengubah jam selesai.'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_active_exam_session_completion() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_guard_active_exam_session_completion BEFORE UPDATE OF status,jam_selesai ON public.exam_sessions
    FOR EACH ROW
    WHEN ((NEW.status = 'SELESAI' AND NEW.status IS DISTINCT FROM OLD.status) OR NEW.jam_selesai IS DISTINCT FROM OLD.jam_selesai)
    EXECUTE FUNCTION public.guard_active_exam_session_completion();
