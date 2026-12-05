-- MAS V4 — SL2 Standalone Post-Baseline Hardening (Migration 21 Security Intent + Privilege Lock)
-- Executed as `mas_migrator` immediately AFTER historical Migrations 01..20.
-- Preserves historical `migrations/20261127060000_gate-a6-storage-rls-and-rooms-recursion-fix.sql` untouched on disk:
--   - Applies Part 1 (public.rooms RLS recursion fix using `are_rooms_in_same_physical_room`).
--   - Omits Part 2 (`storage.objects`) because standalone MAS V4 has ZERO InsForge native storage endpoints.
--   - Enforces fail-closed default-deny policies on standalone `realtime.*` compatibility tables.
--   - Sweeps and locks EXECUTE & DML privileges across `public`, `auth`, `storage`, `realtime`, and `mas_meta`.

-- 1. Standalone Migration 21 Part 1: Eliminate self-referencing `public.rooms` RLS recursion (42P17)
DROP POLICY IF EXISTS rooms_select_policy ON public.rooms;
CREATE POLICY rooms_select_policy ON public.rooms
    FOR SELECT TO authenticated
    USING (
        (SELECT public.is_admin())
        OR (
            archived_at IS NULL
            AND (
                (SELECT public.is_proctor())
                OR (
                    (SELECT public.is_student())
                    AND EXISTS (
                        SELECT 1
                        FROM public.exam_participants ep
                        WHERE ep.id_siswa = (SELECT public.current_student_id())
                          AND ep.status = 'AKTIF'
                          AND ep.archived_at IS NULL
                          AND (
                              ep.ruang_id = rooms.ruang_id
                              OR public.are_rooms_in_same_physical_room(ep.ruang_id, rooms.ruang_id)
                          )
                    )
                )
            )
        )
    );

-- 2. Explicit deny-all RLS policies on standalone `realtime.channels` and `realtime.messages`
DROP POLICY IF EXISTS standalone_realtime_channels_deny ON realtime.channels;
CREATE POLICY standalone_realtime_channels_deny ON realtime.channels
    FOR ALL TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

DROP POLICY IF EXISTS standalone_realtime_messages_deny ON realtime.messages;
CREATE POLICY standalone_realtime_messages_deny ON realtime.messages
    FOR ALL TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

-- 3. Lock direct DML on all tables for `mas_app_runtime` and `PUBLIC` (must always use SET LOCAL ROLE authenticated|anon)
DO $$
DECLARE
    v_tbl RECORD;
    v_fn  RECORD;
BEGIN
    FOR v_tbl IN
        SELECT schemaname, tablename
        FROM pg_tables
        WHERE schemaname IN ('public', 'auth', 'storage', 'realtime', 'mas_meta')
    LOOP
        EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC, mas_app_runtime;', v_tbl.schemaname, v_tbl.tablename);
    END LOOP;

    -- Re-grant read-only inspection to `mas_maintenance` (non-runtime operational backup/health role)
    FOR v_tbl IN
        SELECT schemaname, tablename
        FROM pg_tables
        WHERE schemaname IN ('public', 'auth', 'realtime', 'mas_meta')
    LOOP
        EXECUTE format('GRANT SELECT ON TABLE %I.%I TO mas_maintenance;', v_tbl.schemaname, v_tbl.tablename);
    END LOOP;

    -- Keep minimal read on `mas_meta.schema_migrations` strictly for `mas_app_runtime` (/readyz) and `mas_maintenance` (never `anon`/`authenticated`)
    GRANT USAGE ON SCHEMA mas_meta TO mas_app_runtime, mas_maintenance;
    GRANT SELECT ON TABLE mas_meta.schema_migrations TO mas_app_runtime, mas_maintenance;

    -- Lock EXECUTE privileges: revoke PUBLIC and anon on ALL non-extension functions in protected schemas
    FOR v_fn IN
        SELECT
            n.nspname AS schema_name,
            p.proname AS fn_name,
            pg_get_function_identity_arguments(p.oid) AS identity_args
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'auth', 'storage', 'realtime')
          AND p.prokind = 'f'
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.objid = p.oid
                AND d.deptype = 'e'
          )
    LOOP
        IF NOT (
            v_fn.schema_name = 'auth' AND v_fn.fn_name IN ('uid', 'role', 'jwt')
        ) THEN
            EXECUTE format(
                'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC, anon;',
                v_fn.schema_name, v_fn.fn_name, v_fn.identity_args
            );
        END IF;

        -- Prevent raw `mas_app_runtime` connection without SET LOCAL ROLE from executing app RPCs directly
        IF v_fn.schema_name = 'public' THEN
            EXECUTE format(
                'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM mas_app_runtime;',
                v_fn.schema_name, v_fn.fn_name, v_fn.identity_args
            );
        END IF;
    END LOOP;
END $$;

-- Re-verify default privileges for any future objects created by `mas_migrator`
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, mas_app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, mas_app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, mas_app_runtime;
