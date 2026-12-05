-- MAS V4 SL9 - PRODUCTION BOOTSTRAP VARIANT of ledger step 23 (0003p). Used ONLY by PRODUCTION_MIGRATION_MANIFEST (provider NATIVE_PG16_PRODUCTION,
-- fresh database mas_v4_prod in cluster 16/mas_v4_prod). It is NOT byte-identical to 0003_standalone_default_privileges_and_isolation_marker.sql
-- (sha256 a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37), which stays the staging step 23 unchanged. Exactly these differences
-- (SL9-F1, D-SL9-10 local preparation 2026-12-02); every other byte equals the original:
--   (1) this header;
--   (2) the database guard accepts ONLY database mas_v4_prod in cluster 16/mas_v4_prod and refuses every staging database;
--   (3) the transitional identity row carries production-bootstrap labels ('mas-v4-prod-bootstrap', '16/mas_v4_prod') instead of staging labels.
--       Its class stays MAS_V4_SL2_ISOLATED_DEV (the only non-test class this step's CHECK allows) with allow_synthetic_fixtures = FALSE; it
--       authorizes nothing (runtime readiness, restore and fixtures refuse it; only the production migration runner continues before step 35)
--       and step 35 (0015) replaces it with the final database-enforced MAS_V4_PRODUCTION identity.
-- MAS V4 — SL2 Forward-Only Hardening: Global Default Privileges, Fail-Closed Auth Claims & DB Isolation Marker
-- Executed as `mas_migrator` AFTER `0002_standalone_rooms_rls_and_privilege_hardening.sql`.
-- Addresses independent review findings SL2-R04, SL2-R05, and SL2-R08 without modifying historical migrations `01..20`,
-- `0001_standalone_foundation_roles_and_schemas.sql`, or `0002_standalone_rooms_rls_and_privilege_hardening.sql`.

-- 1. Enforce strict PostgreSQL 16 + isolated SL2 target database identity BEFORE mutating state
DO $$
DECLARE
    v_ver_num INT := current_setting('server_version_num')::int;
    v_db_name TEXT := current_database();
BEGIN
    IF v_ver_num < 160000 OR v_ver_num >= 170000 THEN
        RAISE EXCEPTION 'SL2_ISOLATION_VIOLATION: PostgreSQL major version 16 required, found server_version_num=%', v_ver_num;
    END IF;

    IF v_db_name <> 'mas_v4_prod' OR COALESCE(current_setting('cluster_name', true), '') <> '16/mas_v4_prod' THEN
        RAISE EXCEPTION 'SL9_PRODUCTION_BOOTSTRAP_VIOLATION: 0003p production bootstrap variant refuses database "%" (only mas_v4_prod in cluster 16/mas_v4_prod)', v_db_name;
    END IF;
END $$;

-- 2. Establish `mas_meta.environment_identity` isolation marker table
CREATE TABLE IF NOT EXISTS mas_meta.environment_identity (
    singleton_id             INT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
    environment_class        TEXT NOT NULL CHECK (
        environment_class IN ('MAS_V4_SL2_ISOLATED_DEV', 'MAS_V4_SL2_DISPOSABLE_TEST')
    ),
    compose_project          TEXT NOT NULL,
    container_name           TEXT NOT NULL,
    pg_major_version         INT NOT NULL CHECK (pg_major_version = 16),
    database_name            TEXT NOT NULL,
    allow_synthetic_fixtures BOOLEAN NOT NULL DEFAULT FALSE,
    initialized_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO mas_meta.environment_identity (
    singleton_id,
    environment_class,
    compose_project,
    container_name,
    pg_major_version,
    database_name,
    allow_synthetic_fixtures
)
VALUES (
    1,
    CASE
        WHEN current_database() LIKE 'mas\_v4\_sl2\_test%' ESCAPE '\' THEN 'MAS_V4_SL2_DISPOSABLE_TEST'
        ELSE 'MAS_V4_SL2_ISOLATED_DEV'
    END,
    'mas-v4-prod-bootstrap',
    '16/mas_v4_prod',
    16,
    current_database(),
    CASE
        WHEN current_database() LIKE 'mas\_v4\_sl2\_test%' ESCAPE '\' THEN TRUE
        ELSE FALSE
    END
)
ON CONFLICT (singleton_id) DO UPDATE
SET environment_class        = EXCLUDED.environment_class,
    compose_project          = EXCLUDED.compose_project,
    container_name           = EXCLUDED.container_name,
    pg_major_version         = EXCLUDED.pg_major_version,
    database_name            = EXCLUDED.database_name,
    allow_synthetic_fixtures = EXCLUDED.allow_synthetic_fixtures;

REVOKE ALL ON TABLE mas_meta.environment_identity FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT USAGE ON SCHEMA mas_meta TO mas_app_runtime, mas_maintenance, authenticated;
GRANT SELECT ON TABLE mas_meta.environment_identity TO mas_app_runtime, mas_maintenance, authenticated;
GRANT SELECT ON TABLE mas_meta.schema_migrations TO mas_app_runtime, mas_maintenance;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE mas_meta.schema_migrations FROM mas_app_runtime, mas_maintenance, authenticated, anon, PUBLIC;

-- 3. SL2-R05: Global default privileges (defaclnamespace = 0) + schema default privileges for `mas_migrator`
-- Without global default revocations, PostgreSQL's built-in `PUBLIC` EXECUTE grant on new functions
-- can still apply unless global defaults are explicitly stripped.
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator
    REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator
    REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator
    REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
ALTER DEFAULT PRIVILEGES FOR ROLE mas_migrator IN SCHEMA public, auth, storage, realtime, mas_meta
    REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;

-- Sweep all existing non-extension functions across protected schemas
DO $$
DECLARE
    v_fn RECORD;
BEGIN
    FOR v_fn IN
        SELECT
            n.nspname AS schema_name,
            p.proname AS fn_name,
            pg_get_function_identity_arguments(p.oid) AS identity_args
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'auth', 'storage', 'realtime', 'mas_meta')
          AND p.prokind = 'f'
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.objid = p.oid
                AND d.deptype = 'e'
          )
    LOOP
        IF NOT (v_fn.schema_name = 'auth' AND v_fn.fn_name IN ('uid', 'role', 'jwt')) THEN
            EXECUTE format(
                'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC, anon;',
                v_fn.schema_name, v_fn.fn_name, v_fn.identity_args
            );
        END IF;

        IF v_fn.schema_name IN ('public', 'storage', 'realtime', 'mas_meta') THEN
            EXECUTE format(
                'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM mas_app_runtime;',
                v_fn.schema_name, v_fn.fn_name, v_fn.identity_args
            );
        END IF;
    END LOOP;
END $$;

-- 4. SL2-R08: Fail-closed `auth.jwt()`, `auth.role()`, and `auth.uid()`
-- Requires complete, syntactically valid JSON claims object (`request.jwt.claims`) and strict
-- consistency between JSON claims, scalar GUCs (`request.jwt.claim.sub` / `.role`), and `current_user`.
-- Partial claims (e.g. `request.jwt.claim.sub` set without valid `request.jwt.claims`) fail closed to NULL.
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_raw    TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_claims JSONB;
BEGIN
    IF v_raw IS NULL OR left(v_raw, 1) <> '{' THEN
        RETURN NULL;
    END IF;

    BEGIN
        v_claims := v_raw::jsonb;
    EXCEPTION WHEN others THEN
        RETURN NULL;
    END;

    IF v_claims IS NULL OR jsonb_typeof(v_claims) <> 'object' THEN
        RETURN NULL;
    END IF;

    RETURN v_claims;
END;
$$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_claims     JSONB := auth.jwt();
    v_claim_role TEXT := NULLIF(lower(btrim(COALESCE(current_setting('request.jwt.claim.role', true), ''))), '');
    v_json_role  TEXT;
BEGIN
    IF v_claims IS NULL THEN
        RETURN NULL;
    END IF;

    IF NOT (v_claims ? 'role') OR jsonb_typeof(v_claims -> 'role') <> 'string' THEN
        RETURN NULL;
    END IF;

    v_json_role := NULLIF(lower(btrim(v_claims ->> 'role')), '');
    IF v_json_role IS NULL OR v_json_role NOT IN ('authenticated', 'anon') THEN
        RETURN NULL;
    END IF;

    IF v_claim_role IS NOT NULL AND v_claim_role <> v_json_role THEN
        RETURN NULL;
    END IF;

    IF current_user IN ('authenticated', 'anon') AND v_json_role <> current_user THEN
        RETURN NULL;
    END IF;

    RETURN v_json_role;
END;
$$;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_claims     JSONB := auth.jwt();
    v_eff_role   TEXT;
    v_sub_json   TEXT;
    v_sub_guc    TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.sub', true), '')), '');
BEGIN
    IF current_user = 'anon' THEN
        RETURN NULL;
    END IF;

    IF v_claims IS NULL THEN
        RETURN NULL;
    END IF;

    v_eff_role := auth.role();
    IF v_eff_role IS DISTINCT FROM 'authenticated' THEN
        RETURN NULL;
    END IF;

    IF NOT (v_claims ? 'sub') OR jsonb_typeof(v_claims -> 'sub') <> 'string' THEN
        RETURN NULL;
    END IF;

    v_sub_json := NULLIF(btrim(v_claims ->> 'sub'), '');
    IF v_sub_json IS NULL OR v_sub_json !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN NULL;
    END IF;

    IF v_sub_guc IS NOT NULL AND lower(v_sub_json) <> lower(v_sub_guc) THEN
        RETURN NULL;
    END IF;

    RETURN lower(v_sub_json)::uuid;
END;
$$;

REVOKE ALL ON FUNCTION auth.jwt() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.role() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.uid() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.jwt() TO authenticated, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.role() TO authenticated, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, mas_app_runtime, mas_maintenance;
