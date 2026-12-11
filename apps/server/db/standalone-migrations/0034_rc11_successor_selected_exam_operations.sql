-- Keep legacy RPC signatures and use the same SQL projection for selected examinations.
CREATE FUNCTION public.require_selected_exam_period(p_period_id text)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.exam_periods ep WHERE ep.period_id = p_period_id) THEN
        RAISE EXCEPTION 'Ujian yang dipilih tidak ditemukan.' USING ERRCODE = '22023';
    END IF;
    RETURN p_period_id;
END;
$$;
REVOKE ALL ON FUNCTION public.require_selected_exam_period(text) FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

CREATE OR REPLACE FUNCTION public.rpc_get_admin_monitoring_snapshot(
    p_sesi_id TEXT,
    p_physical_room_id TEXT,
    p_ruang_id TEXT,
    p_status_filter TEXT,
    p_search TEXT,
    p_limit INT,
    p_offset INT,
    p_period_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
DECLARE
    v_app_role          TEXT := NULL;
    v_period_id         TEXT := NULL;
    v_sesi_filter       TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_phys_filter       TEXT := NULLIF(btrim(COALESCE(p_physical_room_id, '')), '');
    v_ruang_filter      TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_status_filter     TEXT := upper(COALESCE(NULLIF(btrim(COALESCE(p_status_filter, '')), ''), 'ALL'));
    v_search            TEXT := lower(NULLIF(btrim(COALESCE(p_search, '')), ''));
    v_limit             INT := LEAST(250, GREATEST(1, COALESCE(p_limit, 100)));
    v_offset            INT := GREATEST(0, COALESCE(p_offset, 0));
    v_sessions          JSONB := '[]'::jsonb;
    v_rooms             JSONB := '[]'::jsonb;
    v_room_summaries    JSONB := '[]'::jsonb;
    v_summary           JSONB := '{}'::jsonb;
    v_participants      JSONB := '[]'::jsonb;
    v_total_matching    INT := 0;
    v_last_outbox_id    BIGINT := 0;
    v_snapshot_revision TEXT := '';
BEGIN
    PERFORM public.assert_official_jwt_env();

    v_app_role := public.current_app_role();
    IF v_app_role IS DISTINCT FROM 'ADMIN' THEN
        RAISE EXCEPTION 'Akses ditolak: Pemantauan terpusat lintas ruang hanya untuk Admin.'
            USING ERRCODE = '42501';
    END IF;

    IF v_sesi_filter IS NOT NULL AND upper(v_sesi_filter) = 'ALL' THEN
        v_sesi_filter := NULL;
    END IF;
    IF v_phys_filter IS NOT NULL AND upper(v_phys_filter) = 'ALL' THEN
        v_phys_filter := NULL;
    END IF;
    IF v_ruang_filter IS NOT NULL AND upper(v_ruang_filter) = 'ALL' THEN
        v_ruang_filter := NULL;
    END IF;

    IF p_period_id IS NULL THEN
        SELECT ep.period_id
          INTO v_period_id
        FROM public.exam_periods ep
        WHERE ep.is_current = TRUE
          AND ep.status = 'AKTIF'
        ORDER BY ep.updated_at DESC
        LIMIT 1;
    ELSE
        v_period_id := public.require_selected_exam_period(p_period_id);
    END IF;

    SELECT COALESCE(MAX(e.id), 0)
      INTO v_last_outbox_id
    FROM public.realtime_event_outbox e
    WHERE (v_sesi_filter IS NULL OR e.sesi_id = v_sesi_filter)
      AND (p_period_id IS NULL OR EXISTS (
        SELECT 1 FROM public.exam_sessions es WHERE es.sesi_id = e.sesi_id AND es.period_id = v_period_id
      ));

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'sesi_id', es.sesi_id,
        'nama_sesi', es.nama_sesi,
        'tanggal', es.tanggal,
        'jam_mulai', to_char(es.jam_mulai, 'HH24:MI:SS'),
        'jam_selesai', to_char(es.jam_selesai, 'HH24:MI:SS'),
        'durasi_menit', es.durasi_menit,
        'status', es.status,
        'period_id', es.period_id
    ) ORDER BY es.tanggal ASC, es.jam_mulai ASC, es.sesi_id ASC), '[]'::jsonb)
      INTO v_sessions
    FROM public.exam_sessions es
    WHERE es.archived_at IS NULL
      AND (es.period_id = v_period_id OR (p_period_id IS NULL AND (v_period_id IS NULL OR es.period_id IS NULL)));

    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'ruang_id', r.ruang_id,
        'nama_ruang', r.nama_ruang,
        'kapasitas', r.kapasitas,
        'status', r.status,
        'physical_room_id', r.physical_room_id,
        'nama_ruang_fisik', r.nama_ruang_fisik,
        'group_slot', r.group_slot,
        'period_id', r.period_id
    ) ORDER BY r.ruang_id ASC), '[]'::jsonb)
      INTO v_rooms
    FROM public.rooms r
    WHERE r.archived_at IS NULL
      AND (r.period_id = v_period_id OR (p_period_id IS NULL AND (v_period_id IS NULL OR r.period_id IS NULL)));

    WITH base_rows AS MATERIALIZED (
        SELECT
            ep.peserta_id,
            ep.sesi_id,
            COALESCE(es.nama_sesi, ep.sesi_id) AS nama_sesi,
            ep.ruang_id,
            COALESCE(rm.nama_ruang, ep.ruang_id) AS nama_ruang,
            rm.physical_room_id,
            rm.nama_ruang_fisik,
            rm.group_slot,
            ep.id_siswa,
            COALESCE(st.nis, '-') AS nis,
            COALESCE(st.nama, ep.id_siswa) AS nama,
            COALESCE(st.kelas, '-') AS kelas,
            ep.paket_id,
            COALESCE(qp.nama_paket, ep.paket_id) AS nama_paket,
            ep.mapel,
            ea.id AS attempt_id,
            ea.status AS attempt_status,
            ea.started_at,
            ea.submitted_at,
            ea.updated_at AS attempt_updated_at,
            COALESCE(vs.violation_count, 0) AS violation_count,
            COALESCE(vs.violation_tokens_used, 0) AS violation_tokens_used,
            COALESCE(vs.reentry_tokens_used, 0) AS reentry_tokens_used,
            vs.pending_reason,
            vs.pending_grace_until,
            COALESCE(vs.is_blocked, FALSE) AS is_blocked,
            COALESCE(vs.is_stopped, FALSE) AS is_stopped,
            vs.last_heartbeat_at,
            er.jumlah_benar,
            er.jumlah_salah,
            er.tidak_dijawab,
            er.nilai,
            -- Authoritative terminal-state-safe derived status
            CASE
                WHEN ea.status IN ('SUBMITTED', 'TIMED_OUT') THEN 'SUBMITTED'
                WHEN ea.status = 'STOPPED' OR COALESCE(vs.is_stopped, FALSE) THEN 'STOPPED'
                WHEN ea.id IS NULL OR ea.status = 'NOT_STARTED' THEN 'NOT_STARTED'
                WHEN COALESCE(vs.is_blocked, FALSE) THEN 'BLOCKED_VIOLATION'
                WHEN vs.pending_reason = 'NEED_REENTRY_CODE' THEN 'NEED_REENTRY_CODE'
                WHEN vs.pending_grace_until IS NOT NULL THEN 'GRACE_25S'
                ELSE 'IN_PROGRESS'
            END AS derived_status
        FROM public.exam_participants ep
        LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        LEFT JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        LEFT JOIN public.students st ON st.id_siswa = ep.id_siswa
        LEFT JOIN public.question_packages qp ON qp.paket_id = ep.paket_id
        LEFT JOIN public.exam_attempts ea
          ON ea.mode = 'OFFICIAL'
         AND ea.sesi_id = ep.sesi_id
         AND ea.ruang_id = ep.ruang_id
         AND ea.id_siswa = ep.id_siswa
         AND (p_period_id IS NULL OR ea.paket_id = ep.paket_id)
         AND (ea.period_id = v_period_id OR (p_period_id IS NULL AND (v_period_id IS NULL OR ea.period_id IS NULL)))
        LEFT JOIN public.violation_states vs ON vs.attempt_id = ea.id
        LEFT JOIN public.exam_results er
          ON er.attempt_id = ea.id
         AND er.mode = 'OFFICIAL'
         AND er.archived_at IS NULL
         AND (p_period_id IS NULL OR er.period_id = v_period_id)
        WHERE ep.status = 'AKTIF'
          AND ep.archived_at IS NULL
          AND (ep.period_id = v_period_id OR (p_period_id IS NULL AND (v_period_id IS NULL OR ep.period_id IS NULL)))
          AND (p_period_id IS NULL OR (
                es.period_id = v_period_id AND es.archived_at IS NULL
                AND rm.period_id = v_period_id AND rm.archived_at IS NULL
                AND qp.paket_id IS NOT NULL AND (qp.period_id IS NULL OR qp.period_id = v_period_id)
              ))
          AND (v_sesi_filter IS NULL OR ep.sesi_id = v_sesi_filter)
          AND (v_ruang_filter IS NULL OR ep.ruang_id = v_ruang_filter)
          AND (v_phys_filter IS NULL OR rm.physical_room_id = v_phys_filter)
    ),
    filtered_rows AS MATERIALIZED (
        SELECT br.*
        FROM base_rows br
        WHERE (
            v_status_filter = 'ALL'
            OR (v_status_filter = 'HELP' AND br.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))
            OR (v_status_filter = 'DONE' AND br.derived_status IN ('SUBMITTED', 'STOPPED'))
            OR (v_status_filter = 'LOCKED' AND br.derived_status = 'BLOCKED_VIOLATION')
            OR (v_status_filter = 'WARNING' AND br.derived_status = 'GRACE_25S')
            OR (v_status_filter = br.derived_status)
        )
          AND (
            v_search IS NULL
            OR lower(br.nama) LIKE '%' || v_search || '%'
            OR lower(br.nis) LIKE '%' || v_search || '%'
            OR lower(br.kelas) LIKE '%' || v_search || '%'
            OR lower(br.mapel) LIKE '%' || v_search || '%'
            OR lower(br.ruang_id) LIKE '%' || v_search || '%'
            OR lower(br.nama_ruang) LIKE '%' || v_search || '%'
            OR lower(COALESCE(br.nama_ruang_fisik, '')) LIKE '%' || v_search || '%'
        )
    ),
    paged_rows AS MATERIALIZED (
        SELECT
            fr.*,
            CASE fr.derived_status
                WHEN 'BLOCKED_VIOLATION' THEN 0
                WHEN 'NEED_REENTRY_CODE' THEN 1
                WHEN 'GRACE_25S' THEN 2
                WHEN 'IN_PROGRESS' THEN 3
                WHEN 'NOT_STARTED' THEN 4
                WHEN 'SUBMITTED' THEN 5
                WHEN 'STOPPED' THEN 6
                ELSE 7
            END AS sort_prio
        FROM filtered_rows fr
        ORDER BY sort_prio ASC, fr.ruang_id ASC, fr.kelas ASC, fr.nama ASC, fr.nis ASC, fr.peserta_id ASC
        LIMIT v_limit
        OFFSET v_offset
    )
    SELECT
        jsonb_build_object(
            'total', count(*)::int,
            'notStarted', count(*) FILTER (WHERE br.derived_status = 'NOT_STARTED')::int,
            'inProgress', count(*) FILTER (WHERE br.derived_status = 'IN_PROGRESS')::int,
            'needHelp', count(*) FILTER (WHERE br.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))::int,
            'completed', count(*) FILTER (WHERE br.derived_status = 'SUBMITTED')::int,
            'stopped', count(*) FILTER (WHERE br.derived_status = 'STOPPED')::int,
            'totalViolations', COALESCE(SUM(br.violation_count), 0)::int
        ),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'ruang_id', rs.ruang_id,
                'physical_room_id', rs.physical_room_id,
                'nama_ruang', rs.nama_ruang,
                'nama_ruang_fisik', rs.nama_ruang_fisik,
                'total', rs.total,
                'not_started', rs.not_started,
                'in_progress', rs.in_progress,
                'help', rs.help,
                'done', rs.done,
                'stopped', rs.stopped
            ) ORDER BY rs.ruang_id ASC)
            FROM (
                SELECT
                    br2.ruang_id,
                    MIN(br2.physical_room_id) AS physical_room_id,
                    MIN(br2.nama_ruang) AS nama_ruang,
                    MIN(br2.nama_ruang_fisik) AS nama_ruang_fisik,
                    count(*)::int AS total,
                    count(*) FILTER (WHERE br2.derived_status = 'NOT_STARTED')::int AS not_started,
                    count(*) FILTER (WHERE br2.derived_status = 'IN_PROGRESS')::int AS in_progress,
                    count(*) FILTER (WHERE br2.derived_status IN ('BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'))::int AS help,
                    count(*) FILTER (WHERE br2.derived_status = 'SUBMITTED')::int AS done,
                    count(*) FILTER (WHERE br2.derived_status = 'STOPPED')::int AS stopped
                FROM base_rows br2
                GROUP BY br2.ruang_id
            ) rs
        ), '[]'::jsonb),
        (SELECT count(*)::int FROM filtered_rows),
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'rowKey', pr.sesi_id || '::' || pr.id_siswa || '::' || pr.paket_id,
                'peserta_id', pr.peserta_id,
                'sesi_id', pr.sesi_id,
                'nama_sesi', pr.nama_sesi,
                'ruang_id', pr.ruang_id,
                'nama_ruang', pr.nama_ruang,
                'physical_room_id', pr.physical_room_id,
                'nama_ruang_fisik', pr.nama_ruang_fisik,
                'group_slot', pr.group_slot,
                'id_siswa', pr.id_siswa,
                'nis', pr.nis,
                'nama', pr.nama,
                'kelas', pr.kelas,
                'paket_id', pr.paket_id,
                'nama_paket', pr.nama_paket,
                'mapel', pr.mapel,
                'attempt_id', pr.attempt_id,
                'status', pr.derived_status,
                'attempt_status', pr.attempt_status,
                'started_at', pr.started_at,
                'submitted_at', pr.submitted_at,
                'last_heartbeat_at', pr.last_heartbeat_at,
                'violation_count', pr.violation_count,
                'violation_tokens_used', pr.violation_tokens_used,
                'reentry_tokens_used', pr.reentry_tokens_used,
                'pending_reason', pr.pending_reason,
                'pending_grace_until', pr.pending_grace_until,
                'is_blocked', pr.is_blocked,
                'is_stopped', pr.is_stopped,
                'jumlah_benar', pr.jumlah_benar,
                'jumlah_salah', pr.jumlah_salah,
                'tidak_dijawab', pr.tidak_dijawab,
                'nilai', pr.nilai,
                'latest_violation_summary', CASE
                    WHEN lv.id_pelanggaran IS NOT NULL THEN
                        lv.jenis || ' (' || lv.tingkat || ')' || COALESCE(' - ' || NULLIF(lv.keterangan, ''), '')
                    ELSE NULL
                END,
                'latest_violation_at', lv.created_at
            ) ORDER BY pr.sort_prio ASC, pr.ruang_id ASC, pr.kelas ASC, pr.nama ASC, pr.nis ASC, pr.peserta_id ASC)
            FROM paged_rows pr
            LEFT JOIN LATERAL (
                SELECT vl.id_pelanggaran, vl.jenis, vl.tingkat, vl.keterangan, vl.created_at
                FROM public.violation_logs vl
                WHERE pr.attempt_id IS NOT NULL
                  AND vl.attempt_id = pr.attempt_id
                  AND (p_period_id IS NULL OR vl.period_id = v_period_id)
                ORDER BY vl.created_at DESC
                LIMIT 1
            ) lv ON TRUE
        ), '[]'::jsonb),
        substr(
            encode(
                pg_catalog.sha256(
                    convert_to(
                        COALESCE(v_period_id, 'ALL') || '|' || COALESCE(v_sesi_filter, 'ALL') || '|' || COALESCE(v_phys_filter, 'ALL') || '|'
                        || COALESCE(v_ruang_filter, 'ALL') || '|' || v_status_filter || '|'
                        || COALESCE(v_search, '') || '|' || v_limit::text || '|' || v_offset::text || '|'
                        || v_last_outbox_id::text || '|'
                        || COALESCE(MAX(br.attempt_updated_at)::text, '') || '|'
                        || COALESCE(MAX(br.last_heartbeat_at)::text, '') || '|'
                        || count(*)::text,
                        'UTF8'
                    )
                ),
                'hex'
            ),
            1,
            24
        )
      INTO
        v_summary,
        v_room_summaries,
        v_total_matching,
        v_participants,
        v_snapshot_revision
    FROM base_rows br;

    RETURN jsonb_build_object(
        'period_id', v_period_id,
        'server_now', now(),
        'snapshot_revision', v_snapshot_revision,
        'last_outbox_id', v_last_outbox_id,
        'effective_sesi_id', COALESCE(v_sesi_filter, 'ALL'),
        'sessions', v_sessions,
        'rooms', v_rooms,
        'room_summaries', v_room_summaries,
        'summary', v_summary,
        'total_matching', v_total_matching,
        'limit', v_limit,
        'offset', v_offset,
        'participants', v_participants
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_get_admin_monitoring_snapshot(
    p_sesi_id TEXT DEFAULT NULL,
    p_physical_room_id TEXT DEFAULT NULL,
    p_ruang_id TEXT DEFAULT NULL,
    p_status_filter TEXT DEFAULT 'ALL',
    p_search TEXT DEFAULT NULL,
    p_limit INT DEFAULT 100,
    p_offset INT DEFAULT 0
)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.rpc_get_admin_monitoring_snapshot($1,$2,$3,$4,$5,$6,$7,NULL::text)
$$;

REVOKE ALL ON FUNCTION public.rpc_get_admin_monitoring_snapshot(text,text,text,text,text,int,int,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_get_admin_monitoring_snapshot(text,text,text,text,text,int,int,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_list_participants(
    p_sesi_id TEXT,
    p_physical_room_id TEXT,
    p_ruang_id TEXT,
    p_kelas TEXT,
    p_search TEXT,
    p_page INTEGER,
    p_page_size INTEGER,
    p_period_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id  TEXT;
    v_page       INT := GREATEST(1, COALESCE(p_page, 1));
    v_page_size  INT := LEAST(50, GREATEST(5, COALESCE(p_page_size, 20)));
    v_offset     INT := (v_page - 1) * v_page_size;
    v_sesi       TEXT := NULLIF(btrim(COALESCE(p_sesi_id, '')), '');
    v_phys       TEXT := NULLIF(btrim(COALESCE(p_physical_room_id, '')), '');
    v_ruang      TEXT := NULLIF(btrim(COALESCE(p_ruang_id, '')), '');
    v_kelas      TEXT := NULLIF(btrim(COALESCE(p_kelas, '')), '');
    v_search     TEXT := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
    v_total      INT := 0;
    v_rows       JSONB := '[]'::jsonb;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat melihat daftar peserta.'
            USING ERRCODE = '42501';
    END IF;

    v_period_id := CASE WHEN p_period_id IS NULL THEN public.current_exam_period_id()
                        ELSE public.require_selected_exam_period(p_period_id) END;
    IF v_sesi = 'ALL' THEN v_sesi := NULL; END IF;
    IF v_phys = 'ALL' THEN v_phys := NULL; END IF;
    IF v_ruang = 'ALL' THEN v_ruang := NULL; END IF;
    IF v_kelas = 'ALL' THEN v_kelas := NULL; END IF;

    WITH filtered AS (
        SELECT
            ep.id,
            ep.peserta_id,
            ep.sesi_id,
            ep.id_siswa,
            ep.paket_id,
            ep.mapel,
            ep.ruang_id,
            ep.status,
            ep.pilihan_status,
            ep.period_id,
            ep.updated_at,
            COALESCE(st.nama, ep.id_siswa) AS student_nama,
            st.nis AS student_nis,
            COALESCE(st.kelas, '-') AS student_kelas,
            COALESCE(rm.nama_ruang, ep.ruang_id) AS room_nama,
            rm.physical_room_id,
            COALESCE(pr.nama_ruang_fisik, rm.nama_ruang_fisik) AS room_fisik_nama,
            COALESCE(pr.room_number, 9999) AS room_number,
            COALESCE(rm.group_slot, 'Z') AS group_slot,
            es.tanggal AS session_tanggal,
            to_char(es.jam_mulai, 'HH24:MI') AS session_jam_mulai,
            to_char(es.jam_selesai, 'HH24:MI') AS session_jam_selesai,
            COALESCE(es.kode_sesi, ep.sesi_id) AS session_kode,
            COALESCE(es.nama_sesi, ep.sesi_id) AS session_nama,
            (
                SELECT ea.status
                FROM public.exam_attempts ea
                WHERE ea.mode = 'OFFICIAL'
                  AND ea.sesi_id = ep.sesi_id
                  AND ea.id_siswa = ep.id_siswa
                ORDER BY ea.created_at DESC
                LIMIT 1
            ) AS attempt_status,
            EXISTS (
                SELECT 1
                FROM public.exam_attempts ea
                WHERE ea.mode = 'OFFICIAL'
                  AND ea.sesi_id = ep.sesi_id
                  AND ea.id_siswa = ep.id_siswa
            ) OR EXISTS (
                SELECT 1
                FROM public.exam_results er
                WHERE er.mode = 'OFFICIAL'
                  AND er.sesi_id = ep.sesi_id
                  AND er.id_siswa = ep.id_siswa
            ) AS has_historical_attempt
        FROM public.exam_participants ep
        LEFT JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id
        LEFT JOIN public.students st ON st.id_siswa = ep.id_siswa
        LEFT JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id
        LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = rm.physical_room_id
        WHERE ep.archived_at IS NULL
          AND (v_period_id IS NULL OR ep.period_id = v_period_id)
          AND (p_period_id IS NULL OR (
            es.period_id = v_period_id AND es.archived_at IS NULL
            AND rm.period_id = v_period_id AND rm.archived_at IS NULL
            AND EXISTS (SELECT 1 FROM public.question_packages qp WHERE qp.paket_id=ep.paket_id
                        AND (qp.period_id IS NULL OR qp.period_id=v_period_id))
          ))
          AND (v_sesi IS NULL OR ep.sesi_id = v_sesi)
          AND (v_ruang IS NULL OR ep.ruang_id = v_ruang)
          AND (v_phys IS NULL OR rm.physical_room_id = v_phys)
          AND (v_kelas IS NULL OR st.kelas = v_kelas)
          AND (
              v_search IS NULL
              OR lower(ep.peserta_id) LIKE '%' || v_search || '%'
              OR lower(ep.id_siswa) LIKE '%' || v_search || '%'
              OR lower(ep.paket_id) LIKE '%' || v_search || '%'
              OR lower(ep.mapel) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.nama, '')) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.nis, '')) LIKE '%' || v_search || '%'
              OR lower(COALESCE(st.kelas, '')) LIKE '%' || v_search || '%'
          )
    ),
    counted AS (
        SELECT count(*)::int AS total_cnt FROM filtered
    ),
    paged AS (
        SELECT f.*
        FROM filtered f
        ORDER BY
            f.session_tanggal ASC NULLS LAST,
            f.session_jam_mulai ASC NULLS LAST,
            COALESCE(NULLIF(regexp_replace(f.session_kode, '[^0-9]', '', 'g'), ''), '999999')::int ASC,
            f.sesi_id ASC,
            f.room_number ASC,
            f.group_slot ASC,
            COALESCE(NULLIF(regexp_replace(f.ruang_id, '[^0-9]', '', 'g'), ''), '999999')::int ASC,
            CASE split_part(f.student_kelas, '/', 1)
                WHEN 'X' THEN 1
                WHEN 'XI' THEN 2
                WHEN 'XII' THEN 3
                ELSE 9
            END ASC,
            f.student_kelas ASC,
            lower(f.student_nama) ASC,
            COALESCE(f.student_nis, '') ASC,
            f.peserta_id ASC
        LIMIT v_page_size
        OFFSET v_offset
    )
    SELECT
        COALESCE((SELECT total_cnt FROM counted), 0),
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', p.id,
                        'peserta_id', p.peserta_id,
                        'sesi_id', p.sesi_id,
                        'id_siswa', p.id_siswa,
                        'paket_id', p.paket_id,
                        'mapel', p.mapel,
                        'ruang_id', p.ruang_id,
                        'status', p.status,
                        'pilihan_status', p.pilihan_status,
                        'period_id', p.period_id,
                        'updated_at', p.updated_at,
                        'student_nama', p.student_nama,
                        'student_nis', p.student_nis,
                        'student_kelas', p.student_kelas,
                        'room_nama', p.room_nama,
                        'physical_room_id', p.physical_room_id,
                        'room_fisik_nama', p.room_fisik_nama,
                        'session_tanggal', p.session_tanggal,
                        'session_jam_mulai', p.session_jam_mulai,
                        'session_jam_selesai', p.session_jam_selesai,
                        'session_kode', p.session_kode,
                        'session_nama', p.session_nama,
                        'has_historical_attempt', p.has_historical_attempt,
                        'attempt_status', p.attempt_status
                    )
                )
                FROM paged p
            ),
            '[]'::jsonb
        )
    INTO v_total, v_rows;

    RETURN jsonb_build_object(
        'rows', v_rows,
        'total_count', v_total,
        'page', v_page,
        'page_size', v_page_size,
        'total_pages', GREATEST(1, ceil(v_total::numeric / v_page_size::numeric)::int)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_admin_list_participants(
    p_sesi_id TEXT DEFAULT 'ALL',
    p_physical_room_id TEXT DEFAULT 'ALL',
    p_ruang_id TEXT DEFAULT 'ALL',
    p_kelas TEXT DEFAULT 'ALL',
    p_search TEXT DEFAULT '',
    p_page INTEGER DEFAULT 1,
    p_page_size INTEGER DEFAULT 20
)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.rpc_admin_list_participants($1,$2,$3,$4,$5,$6,$7,NULL::text)
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_list_participants(text,text,text,text,text,int,int,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_list_participants(text,text,text,text,text,int,int,text) TO authenticated;

-- Enforce the same session and room ownership on both allocation entry points.
CREATE FUNCTION public.guard_room_allocation_exam_scope()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.exam_sessions s CROSS JOIN public.rooms r
        LEFT JOIN public.physical_rooms pr ON pr.physical_room_id = r.physical_room_id
        WHERE s.sesi_id = NEW.sesi_id AND r.ruang_id = NEW.ruang_id
          AND ((s.period_id IS NOT NULL AND s.period_id IS DISTINCT FROM NEW.period_id)
            OR (r.period_id IS NOT NULL AND r.period_id IS DISTINCT FROM NEW.period_id)
            OR (pr.period_id IS NOT NULL AND pr.period_id IS DISTINCT FROM NEW.period_id)
            OR (NEW.physical_room_id IS NOT NULL AND NEW.physical_room_id IS DISTINCT FROM r.physical_room_id))
    ) THEN
        RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Sesi dan ruang alokasi harus berasal dari ujian yang sama.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_room_allocation_exam_scope() FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
CREATE TRIGGER trg_room_allocation_exam_scope BEFORE INSERT OR UPDATE ON public.room_session_allocations
FOR EACH ROW EXECUTE FUNCTION public.guard_room_allocation_exam_scope();

CREATE FUNCTION public.rpc_admin_set_room_session_allocation(
    p_sesi_id text, p_ruang_id text, p_allocated_seats int, p_mode text, p_notes text, p_period_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Alokasi ujian hanya untuk Admin.' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM public.exam_periods p
    JOIN public.exam_sessions s ON s.period_id=p.period_id
    JOIN public.rooms r ON r.period_id=p.period_id
    WHERE p.period_id=p_period_id AND p.status<>'ARSIP' AND s.sesi_id=p_sesi_id AND s.archived_at IS NULL
      AND r.ruang_id=p_ruang_id AND r.archived_at IS NULL FOR SHARE OF p,s,r;
    IF NOT FOUND THEN RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Sesi atau kelompok di luar ujian yang dipilih.' USING ERRCODE = '23514'; END IF;
    RETURN public.rpc_admin_set_room_session_allocation(p_sesi_id,p_ruang_id,p_allocated_seats,p_mode,p_notes);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_set_room_session_allocation(text,text,int,text,text,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_room_session_allocation(text,text,int,text,text,text) TO authenticated;

CREATE FUNCTION public.rpc_admin_set_physical_room_session_allocation(
    p_sesi_id text, p_physical_room_id text, p_allocated_seats int, p_mode text, p_notes text, p_period_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN RAISE EXCEPTION 'Alokasi ujian hanya untuk Admin.' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM public.exam_periods p
    JOIN public.exam_sessions s ON s.period_id=p.period_id
    JOIN public.physical_rooms r ON r.period_id=p.period_id
    WHERE p.period_id=p_period_id AND p.status<>'ARSIP' AND s.sesi_id=p_sesi_id AND s.archived_at IS NULL
      AND r.physical_room_id=p_physical_room_id AND r.archived_at IS NULL FOR SHARE OF p,s,r;
    IF NOT FOUND THEN RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Sesi atau ruang fisik di luar ujian yang dipilih.' USING ERRCODE = '23514'; END IF;
    RETURN public.rpc_admin_set_physical_room_session_allocation(p_sesi_id,p_physical_room_id,p_allocated_seats,p_mode,p_notes);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_admin_set_physical_room_session_allocation(text,text,int,text,text,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_set_physical_room_session_allocation(text,text,int,text,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_admin_move_student_stable_placement(
    p_student_ids TEXT[],
    p_target_ruang_id TEXT,
    p_only_future_sessions BOOLEAN,
    p_allow_overcapacity BOOLEAN,
    p_period_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_period_id               TEXT;
    v_target_room             public.rooms%ROWTYPE;
    v_target_phys             public.physical_rooms%ROWTYPE;
    v_has_phys                BOOLEAN := FALSE;
    v_in_progress_count       INTEGER := 0;
    v_moved_students          INTEGER := 0;
    v_updated_placements      INTEGER := 0;
    v_skipped_protected       INTEGER := 0;
    v_overcapacity_sessions   JSONB := '[]'::jsonb;
    v_affected_rooms          TEXT[];
    v_cur_now_wib             TIMESTAMP := (now() AT TIME ZONE 'Asia/Jakarta');
    v_rec                     RECORD;
BEGIN
    PERFORM public.assert_official_jwt_env();
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Akses ditolak: hanya Administrator aktif yang dapat memindahkan penempatan stabil siswa.'
            USING ERRCODE = '42501';
    END IF;

    v_period_id := CASE WHEN p_period_id IS NULL THEN public.current_exam_period_id()
                        ELSE public.require_selected_exam_period(p_period_id) END;
    IF p_period_id IS NOT NULL THEN
        PERFORM 1 FROM public.exam_periods p WHERE p.period_id=p_period_id AND p.status<>'ARSIP' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'EXAM_CONTEXT_MISMATCH: Ujian sudah diarsipkan.' USING ERRCODE='23514'; END IF;
    END IF;
    IF p_student_ids IS NULL OR COALESCE(array_length(p_student_ids, 1), 0) = 0 THEN
        RAISE EXCEPTION 'Daftar siswa yang akan dipindahkan tidak boleh kosong.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_target_room
    FROM public.rooms rm
    WHERE rm.ruang_id = p_target_ruang_id
      AND rm.archived_at IS NULL
      AND rm.status = 'AKTIF'
      AND (p_period_id IS NULL OR rm.period_id = v_period_id)
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Kelompok penempatan tujuan % tidak ditemukan atau tidak aktif.', p_target_ruang_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_target_room.physical_room_id IS NOT NULL THEN
        SELECT * INTO v_target_phys
        FROM public.physical_rooms pr
        WHERE pr.physical_room_id = v_target_room.physical_room_id
          AND pr.archived_at IS NULL
        LIMIT 1;
        v_has_phys := FOUND;
    END IF;

    SELECT count(*)::int INTO v_in_progress_count
    FROM public.exam_attempts ea
    WHERE ea.id_siswa = ANY(p_student_ids)
      AND ea.status = 'IN_PROGRESS';
    IF v_in_progress_count > 0 THEN
        RAISE EXCEPTION 'Pemindahan dibatalkan: terdapat % peserta yang sedang mengerjakan ujian aktif (IN_PROGRESS).', v_in_progress_count
            USING ERRCODE = '42501';
    END IF;

    SELECT array_agg(DISTINCT ep.ruang_id)
    INTO v_affected_rooms
    FROM public.exam_participants ep
    WHERE ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL;

    v_affected_rooms := array_append(COALESCE(v_affected_rooms, '{}'::text[]), p_target_ruang_id);

    SELECT count(*)::int INTO v_skipped_protected
    FROM public.exam_participants ep
    JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
    WHERE ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND (
          EXISTS (
              SELECT 1
              FROM public.exam_attempts ea
              WHERE ea.id_siswa = ep.id_siswa
                AND ea.sesi_id = ep.sesi_id
                AND ea.mode = 'OFFICIAL'
                AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT', 'IN_PROGRESS')
          )
          OR (
              p_only_future_sessions
              AND (es.tanggal + COALESCE(es.jam_selesai, '23:59:59'::time)) < v_cur_now_wib
          )
      );

    WITH moved AS (
    UPDATE public.exam_participants ep
    SET
        ruang_id = p_target_ruang_id,
        updated_at = now()
    FROM public.exam_sessions es
    WHERE ep.sesi_id = es.sesi_id
      AND es.archived_at IS NULL
      AND (p_period_id IS NULL OR es.period_id=v_period_id)
      AND ep.id_siswa = ANY(p_student_ids)
      AND ep.period_id = v_period_id
      AND ep.archived_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.exam_attempts ea
          WHERE ea.id_siswa = ep.id_siswa
            AND ea.sesi_id = ep.sesi_id
            AND ea.mode = 'OFFICIAL'
            AND ea.status IN ('SUBMITTED', 'STOPPED', 'TIMED_OUT', 'IN_PROGRESS')
      )
      AND (
          NOT p_only_future_sessions
          OR (es.tanggal + COALESCE(es.jam_selesai, '23:59:59'::time)) >= v_cur_now_wib
      )
    RETURNING ep.id_siswa
    )
    SELECT count(*)::int, count(DISTINCT id_siswa)::int INTO v_updated_placements, v_moved_students FROM moved;

    -- The school-wide default remains editable only from the legacy unscoped path.
    IF p_period_id IS NULL THEN
    UPDATE public.students st
    SET
        stable_ruang_id = p_target_ruang_id,
        stable_physical_room_id = CASE WHEN v_has_phys THEN v_target_phys.physical_room_id ELSE NULL END,
        updated_at = now()
    WHERE st.id_siswa = ANY(p_student_ids)
      AND st.status = 'AKTIF';
    GET DIAGNOSTICS v_moved_students = ROW_COUNT;
    END IF;

    -- Refresh AUTO operational allocations on affected slots
    UPDATE public.room_session_allocations rsa
    SET
        allocated_seats = (
            SELECT count(DISTINCT ep.id_siswa)::int
            FROM public.exam_participants ep
            JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
            WHERE ep.sesi_id = rsa.sesi_id
              AND ep.ruang_id = rsa.ruang_id
              AND ep.archived_at IS NULL
              AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
        ),
        updated_at = now()
    WHERE rsa.period_id = v_period_id
      AND rsa.archived_at IS NULL
      AND rsa.allocation_mode = 'AUTO'
      AND rsa.ruang_id = ANY(v_affected_rooms);

    IF v_has_phys THEN
        FOR v_rec IN
            SELECT
                es.sesi_id,
                es.nama_sesi,
                count(DISTINCT ep.id_siswa)::int AS phys_occupancy
            FROM public.exam_participants ep
            JOIN public.exam_sessions es ON es.sesi_id = ep.sesi_id AND es.archived_at IS NULL
            JOIN public.rooms rm ON rm.ruang_id = ep.ruang_id AND rm.archived_at IS NULL
            JOIN public.students st ON st.id_siswa = ep.id_siswa AND st.status = 'AKTIF'
            WHERE es.period_id = v_period_id
              AND rm.physical_room_id = v_target_phys.physical_room_id
              AND ep.archived_at IS NULL
              AND ep.status = 'AKTIF'
              AND upper(btrim(COALESCE(ep.pilihan_status, 'AKTIF'))) NOT IN ('NONAKTIF', 'TIDAK', 'FALSE', '0')
            GROUP BY es.sesi_id, es.nama_sesi
            HAVING count(DISTINCT ep.id_siswa) > v_target_phys.kapasitas_fisik
            ORDER BY es.sesi_id
        LOOP
            IF NOT p_allow_overcapacity THEN
                RAISE EXCEPTION 'Pemindahan membuat kapasitas fisik % (% kursi) terlampaui pada % (% peserta).',
                    v_target_phys.nama_ruang_fisik, v_target_phys.kapasitas_fisik, v_rec.nama_sesi, v_rec.phys_occupancy
                    USING ERRCODE = 'P0001';
            END IF;
            v_overcapacity_sessions := v_overcapacity_sessions || jsonb_build_array(
                jsonb_build_object(
                    'sesi_id', v_rec.sesi_id,
                    'nama_sesi', v_rec.nama_sesi,
                    'occupancy', v_rec.phys_occupancy,
                    'physical_capacity', v_target_phys.kapasitas_fisik
                )
            );
        END LOOP;
    END IF;

    INSERT INTO public.activity_logs (
        nama,
        ruang_id,
        aktivitas,
        keterangan,
        actor_user_id
    )
    VALUES (
        'ADMIN_PLACEMENT_CORRECTION',
        p_target_ruang_id,
        'ADMIN_MOVE_STABLE_PLACEMENT',
        format(
            'Pemindahan penempatan stabil %s siswa ke kelompok %s (%s penempatan sesi diperbarui, %s dilewati).',
            v_moved_students, p_target_ruang_id, v_updated_placements, v_skipped_protected
        ),
        (SELECT auth.uid())
    );

    RETURN jsonb_build_object(
        'moved_students', v_moved_students,
        'updated_placements', v_updated_placements,
        'skipped_protected_placements', v_skipped_protected,
        'target_ruang_id', p_target_ruang_id,
        'target_physical_room_id', CASE WHEN v_has_phys THEN v_target_phys.physical_room_id ELSE NULL END,
        'target_physical_room_name', CASE WHEN v_has_phys THEN v_target_phys.nama_ruang_fisik ELSE v_target_room.nama_ruang END,
        'overcapacity_sessions', v_overcapacity_sessions
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_admin_move_student_stable_placement(
    p_student_ids TEXT[],
    p_target_ruang_id TEXT,
    p_only_future_sessions BOOLEAN DEFAULT TRUE,
    p_allow_overcapacity BOOLEAN DEFAULT FALSE
)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.rpc_admin_move_student_stable_placement($1,$2,$3,$4,NULL::text)
$$;

REVOKE ALL ON FUNCTION public.rpc_admin_move_student_stable_placement(text[],text,boolean,boolean,text) FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION public.rpc_admin_move_student_stable_placement(text[],text,boolean,boolean,text) TO authenticated;
