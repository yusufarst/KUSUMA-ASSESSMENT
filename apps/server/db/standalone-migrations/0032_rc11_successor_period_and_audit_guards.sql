CREATE FUNCTION public.guard_exam_period_publication()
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
    IF v_publish THEN
        IF NOT public.is_admin() THEN
            RAISE EXCEPTION 'EXAM_PERIOD_PUBLICATION_ADMIN_REQUIRED' USING ERRCODE = '42501';
        END IF;
        v_readiness := public.rpc_admin_exam_readiness(NEW.period_id);
        IF (v_readiness->'period'->>'period_id') IS DISTINCT FROM NEW.period_id
           OR (v_readiness->'overall'->>'is_fully_ready') IS DISTINCT FROM 'true'
           OR NOT EXISTS (
               SELECT 1 FROM public.exam_sessions s WHERE s.period_id = NEW.period_id
                   AND s.status = 'AKTIF' AND s.archived_at IS NULL
           ) THEN
            RAISE EXCEPTION 'EXAM_PERIOD_NOT_READY' USING ERRCODE = '55000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_exam_period_publication() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_exam_period_publication_guard BEFORE INSERT OR UPDATE OF is_current,status ON public.exam_periods
  FOR EACH ROW EXECUTE FUNCTION public.guard_exam_period_publication();

CREATE FUNCTION public.guard_scoped_exam_assignment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_period text;
    v_related_period text;
BEGIN
    SELECT s.period_id INTO v_period FROM public.exam_sessions s WHERE s.sesi_id = NEW.sesi_id FOR SHARE;
    IF NOT FOUND OR (NEW.period_id IS NOT NULL AND NEW.period_id IS DISTINCT FROM v_period) THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Penugasan tidak cocok dengan ujian pemilik sesi.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN NEW.period_id := v_period; END IF;

    IF TG_TABLE_NAME = 'exam_participants' THEN
        SELECT p.period_id INTO v_related_period FROM public.question_packages p WHERE p.paket_id = NEW.paket_id FOR SHARE;
        IF v_related_period IS NOT NULL AND v_related_period IS DISTINCT FROM v_period THEN
            RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Paket soal terikat ke ujian lain.' USING ERRCODE = '23514';
        END IF;
    END IF;
    SELECT r.period_id INTO v_related_period FROM public.rooms r WHERE r.ruang_id = NEW.ruang_id FOR SHARE;
    IF v_related_period IS NOT NULL AND v_related_period IS DISTINCT FROM v_period THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Kelompok ruang terikat ke ujian lain.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_scoped_exam_assignment() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER z_exam_participant_scope_guard BEFORE INSERT OR UPDATE OF period_id,sesi_id,paket_id,ruang_id ON public.exam_participants
    FOR EACH ROW EXECUTE FUNCTION public.guard_scoped_exam_assignment();
CREATE TRIGGER z_exam_proctor_scope_guard BEFORE INSERT OR UPDATE OF period_id,sesi_id,ruang_id ON public.proctor_session_assignments
    FOR EACH ROW EXECUTE FUNCTION public.guard_scoped_exam_assignment();

CREATE FUNCTION public.prevent_exam_record_period_retarget()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF OLD.period_id IS NOT NULL AND NEW.period_id IS DISTINCT FROM OLD.period_id THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Gunakan penugasan atau duplikasi untuk ujian lain.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.prevent_exam_record_period_retarget() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_exam_package_period_immutable BEFORE UPDATE OF period_id ON public.question_packages
    FOR EACH ROW EXECUTE FUNCTION public.prevent_exam_record_period_retarget();
CREATE TRIGGER trg_exam_session_period_immutable BEFORE UPDATE OF period_id ON public.exam_sessions
    FOR EACH ROW EXECUTE FUNCTION public.prevent_exam_record_period_retarget();
CREATE TRIGGER trg_exam_room_period_immutable BEFORE UPDATE OF period_id ON public.rooms
    FOR EACH ROW EXECUTE FUNCTION public.prevent_exam_record_period_retarget();

CREATE TABLE auth.audit_diagnostic_classifications (
    event_id uuid PRIMARY KEY REFERENCES auth.session_audit_logs(id) ON DELETE RESTRICT,
    recorded_by_user_id uuid NOT NULL,
    recorded_by_session_id uuid NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 500),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON auth.audit_diagnostic_classifications FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_diagnostic_classification_append_only BEFORE UPDATE OR DELETE ON auth.audit_diagnostic_classifications
    FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_mutation();

CREATE FUNCTION public.rpc_admin_preview_audit_diagnostic(p_event_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_preview jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Akses klasifikasi audit memerlukan Admin.' USING ERRCODE = '42501'; END IF;
    SELECT jsonb_build_object('event_id',e.id,'event_type',e.event_type,'created_at',e.created_at,
      'classified',c.event_id IS NOT NULL,'eligible',COALESCE(s.account_env = 'SIMULATION',FALSE)
        AND e.event_type IN ('LOGIN_SUCCESS','LOGOUT','CONCURRENT_LOGIN_REJECTED'))
      INTO v_preview FROM auth.session_audit_logs e
      LEFT JOIN auth.sessions s ON s.id = e.session_id AND s.user_id = e.user_id
      LEFT JOIN auth.audit_diagnostic_classifications c ON c.event_id = e.id WHERE e.id = p_event_id;
    RETURN COALESCE(v_preview, jsonb_build_object('event_id',p_event_id,'eligible',FALSE,'classified',FALSE));
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_preview_audit_diagnostic(uuid) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_preview_audit_diagnostic(uuid) TO authenticated;

CREATE FUNCTION public.rpc_admin_classify_audit_diagnostic(p_event_id uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_preview jsonb := public.rpc_admin_preview_audit_diagnostic(p_event_id);
    v_sid uuid := NULLIF(auth.jwt()->>'sid','')::uuid;
    v_changed int;
BEGIN
    IF (v_preview->>'eligible') IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'AUDIT_DIAGNOSTIC_NOT_VERIFIED: Bukti sesi simulasi untuk peristiwa ini belum tersedia.' USING ERRCODE = '42501';
    END IF;
    IF v_sid IS NULL OR COALESCE(length(btrim(p_reason)),0) NOT BETWEEN 8 AND 500 THEN
        RAISE EXCEPTION 'Alasan klasifikasi wajib berisi 8 sampai 500 karakter.' USING ERRCODE = '22023';
    END IF;
    INSERT INTO auth.audit_diagnostic_classifications(event_id,recorded_by_user_id,recorded_by_session_id,reason)
    VALUES (p_event_id,auth.uid(),v_sid,btrim(p_reason)) ON CONFLICT (event_id) DO NOTHING;
    GET DIAGNOSTICS v_changed = ROW_COUNT;
    RETURN jsonb_build_object('event_id',p_event_id,'classified',TRUE,'affected_records',v_changed);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_classify_audit_diagnostic(uuid,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_classify_audit_diagnostic(uuid,text) TO authenticated;

CREATE FUNCTION public.rpc_teacher_exam_workspace(p_period_id text DEFAULT NULL, p_offset int DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    v_offset int := GREATEST(0, COALESCE(p_offset, 0));
    v_limit CONSTANT int := 20;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF public.current_app_role() IS DISTINCT FROM 'GURU' THEN
        RAISE EXCEPTION 'Hanya Guru dapat membaca daftar paket yang ditugaskan pada mata pelajarannya.' USING ERRCODE = '42501';
    END IF;

    IF p_period_id IS NULL THEN
        RETURN (
            WITH selected AS (
                SELECT ep.period_id,ep.nama_periode,ep.start_date,ep.academic_year,ep.semester,ep.status,ep.is_current,count(*)::int AS package_count
                FROM public.exam_periods ep JOIN public.question_packages p USING (period_id)
                WHERE p.archived_at IS NULL AND public.can_manage_exam_content_for_package(p.paket_id)
                GROUP BY ep.period_id,ep.nama_periode,ep.start_date,ep.academic_year,ep.semester,ep.status,ep.is_current
                ORDER BY ep.is_current DESC,ep.start_date DESC NULLS LAST,ep.period_id
                LIMIT v_limit+1 OFFSET v_offset
            ), numbered AS (SELECT *,row_number() OVER (ORDER BY is_current DESC,start_date DESC NULLS LAST,period_id) AS seq FROM selected)
            SELECT jsonb_build_object('rows',COALESCE(jsonb_agg(to_jsonb(numbered)-'seq' ORDER BY seq)
                  FILTER (WHERE seq <= v_limit),'[]'::jsonb),'has_more',count(*) > v_limit) FROM numbered
        );
    END IF;
    RETURN (
        WITH selected AS MATERIALIZED (
            SELECT p.paket_id,p.nama_paket,p.mapel,p.grade,p.status,p.period_id
            FROM public.question_packages p WHERE p.period_id = p_period_id AND p.archived_at IS NULL
              AND public.can_manage_exam_content_for_package(p.paket_id)
            ORDER BY p.mapel,p.paket_id LIMIT v_limit+1 OFFSET v_offset
        ), numbered AS (
            SELECT s.*,row_number() OVER (ORDER BY s.mapel,s.paket_id) AS seq,
                (SELECT count(*)::int FROM public.questions q WHERE q.paket_id = s.paket_id AND q.status = 'AKTIF'
                    AND q.archived_at IS NULL) AS active_questions FROM selected s
        )
        SELECT jsonb_build_object('rows',COALESCE(jsonb_agg(to_jsonb(numbered)-'seq' ORDER BY seq)
              FILTER (WHERE seq <= v_limit),'[]'::jsonb),'has_more',count(*) > v_limit) FROM numbered
    );
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_teacher_exam_workspace(text,int) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_teacher_exam_workspace(text,int) TO authenticated;

-- Keep the cursor predicates and limits per audit stream. Exclude classified rows before pagination.
CREATE OR REPLACE FUNCTION public.rpc_admin_list_audit_logs_by_view(
    p_category TEXT DEFAULT 'all',
    p_from TIMESTAMPTZ DEFAULT NULL,
    p_to TIMESTAMPTZ DEFAULT NULL,
    p_role TEXT DEFAULT NULL,
    p_action TEXT DEFAULT NULL,
    p_actor TEXT DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_cursor_at TIMESTAMPTZ DEFAULT NULL,
    p_cursor_id UUID DEFAULT NULL,
    p_limit INT DEFAULT 100,
    p_audit_view TEXT DEFAULT 'operational'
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
    v_view TEXT := lower(btrim(COALESCE(p_audit_view, 'operational')));
BEGIN
    PERFORM public.assert_official_jwt_env();

    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: eksplorasi log audit lengkap hanya untuk Administrator aktif.'
            USING ERRCODE = '42501';
    END IF;

    IF v_cat NOT IN ('all', 'activity', 'violation', 'session', 'operational') THEN
        v_cat := 'all';
    END IF;

    IF v_view NOT IN ('operational', 'diagnostic', 'all') THEN
        RAISE EXCEPTION 'Pilihan tampilan audit tidak valid.' USING ERRCODE = '22023';
    END IF;
    IF v_view = 'diagnostic' THEN v_cat := 'session'; END IF;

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
              AND (v_action IS NULL OR position(v_action IN lower(al.aktivitas)) > 0)
              AND (v_actor IS NULL OR position(v_actor IN lower(COALESCE(pr.nama, st_act.nama, ur.linked_entity_id, al.actor_user_id::text, 'SISTEM'))) > 0)
              AND (v_search IS NULL OR position(v_search IN lower(al.aktivitas || ' ' || COALESCE(al.keterangan, '') || ' ' || COALESCE(al.nama, '') || ' ' || COALESCE(al.id_siswa, ''))) > 0)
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
              AND (v_action IS NULL OR position(v_action IN lower(vl.jenis || ' (' || vl.tingkat || ')')) > 0)
              AND (v_actor IS NULL OR position(v_actor IN lower(COALESCE(pr.nama, vl.nama, ur.linked_entity_id, vl.actor_user_id::text, ''))) > 0)
              AND (v_search IS NULL OR position(v_search IN lower(vl.jenis || ' ' || vl.keterangan || ' ' || COALESCE(vl.nama, '') || ' ' || COALESCE(vl.id_siswa, ''))) > 0)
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
            LEFT JOIN auth.audit_diagnostic_classifications dc ON dc.event_id = sa.id
            LEFT JOIN public.user_roles ur ON ur.user_id = COALESCE(sa.actor_user_id, sa.user_id)
            LEFT JOIN public.proctors pr ON pr.auth_user_id = COALESCE(sa.actor_user_id, sa.user_id)
            LEFT JOIN public.students st_act ON st_act.auth_user_id = COALESCE(sa.actor_user_id, sa.user_id)
            WHERE v_cat IN ('all', 'session')
              AND (v_view = 'all' OR (v_view = 'diagnostic' AND dc.event_id IS NOT NULL)
                  OR (v_view = 'operational' AND dc.event_id IS NULL))
              AND (p_from IS NULL OR sa.created_at >= p_from)
              AND (p_to IS NULL OR sa.created_at <= p_to)
              AND (p_cursor_at IS NULL OR sa.created_at < p_cursor_at OR (sa.created_at = p_cursor_at AND p_cursor_id IS NOT NULL AND sa.id < p_cursor_id))
              AND (v_role IS NULL OR v_role = 'ALL' OR COALESCE(ur.role, 'AUTH') = v_role)
              AND (v_action IS NULL OR position(v_action IN lower(sa.event_type)) > 0)
              AND (v_actor IS NULL OR position(v_actor IN lower(COALESCE(pr.nama, st_act.nama, ur.linked_entity_id, sa.user_id::text, ''))) > 0)
              AND (v_search IS NULL OR position(v_search IN lower(sa.event_type || ' ' || COALESCE(sa.reason, '') || ' ' || COALESCE(ur.linked_entity_id, ''))) > 0)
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
              AND (v_action IS NULL OR position(v_action IN lower(oa.action_name)) > 0)
              AND (v_actor IS NULL OR position(v_actor IN lower(COALESCE(pr.nama, oa.actor_entity_id, oa.actor_user_id::text))) > 0)
              AND (v_search IS NULL OR position(v_search IN lower(oa.action_name || ' ' || oa.target_resource || ' ' || COALESCE(oa.target_id, ''))) > 0)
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

REVOKE ALL ON FUNCTION public.rpc_admin_list_audit_logs_by_view(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT, TEXT)
    FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_audit_logs_by_view(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, UUID, INT, TEXT) TO authenticated;
