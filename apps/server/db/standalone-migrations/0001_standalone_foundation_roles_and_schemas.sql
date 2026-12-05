-- MAS V4 — SL2 Standalone PostgreSQL 16 Foundation: Roles, Schemas & InsForge Compatibility Layer
-- Executed cleanly on an empty PostgreSQL 16 database BEFORE replaying Migrations 01..20.
-- Does NOT contain passwords or hardcoded credentials (role passwords are set safely by migrate.ts).
-- Preserves least-privilege boundaries: mas_app_runtime is NOINHERIT, NOBYPASSRLS, non-owner, and restricted.

-- 1. Required standard PostgreSQL extension for pgcrypto helpers (e.g. gen_random_bytes / crypt in later phases)
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

-- 2. Dedicated least-privilege roles (idempotent creation)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mas_migrator') THEN
        CREATE ROLE mas_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mas_app_runtime') THEN
        CREATE ROLE mas_app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mas_maintenance') THEN
        CREATE ROLE mas_maintenance LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
    END IF;
END $$;

-- Enforce role security attributes deterministically
ALTER ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
ALTER ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
ALTER ROLE mas_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
ALTER ROLE mas_app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
ALTER ROLE mas_maintenance LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;

-- Restricted pool user may switch transaction-locally ONLY to `anon` or `authenticated`
GRANT anon TO mas_app_runtime;
GRANT authenticated TO mas_app_runtime;
REVOKE mas_migrator FROM mas_app_runtime, mas_maintenance, authenticated, anon;
REVOKE mas_maintenance FROM mas_app_runtime, mas_migrator, authenticated, anon;

-- 3. Schemas owned by `mas_migrator` (including `public`, `auth`, `storage`, `realtime`, and `mas_meta`)
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION mas_migrator;
CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION mas_migrator;
CREATE SCHEMA IF NOT EXISTS realtime AUTHORIZATION mas_migrator;
CREATE SCHEMA IF NOT EXISTS mas_meta AUTHORIZATION mas_migrator;
ALTER SCHEMA public OWNER TO mas_migrator;

REVOKE CREATE ON SCHEMA public, auth, storage, realtime, mas_meta FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;
REVOKE ALL ON SCHEMA mas_meta FROM PUBLIC, anon, authenticated, mas_app_runtime;

GRANT USAGE ON SCHEMA public, auth, storage, realtime TO anon, authenticated, mas_app_runtime, mas_maintenance;
GRANT USAGE ON SCHEMA mas_meta TO mas_migrator, mas_maintenance;

-- 4. Switch to `mas_migrator` so compatibility tables/functions are owned by `mas_migrator`, NOT superuser `postgres`
SET LOCAL ROLE mas_migrator;

-- Minimal standalone `auth.users` derived strictly from FK/join references in Migrations 01..20
CREATE TABLE IF NOT EXISTS auth.users (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email          TEXT UNIQUE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    profile        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE auth.users FROM PUBLIC, anon, authenticated, mas_app_runtime;
GRANT SELECT ON TABLE auth.users TO mas_maintenance;

-- Standalone fail-closed `auth.jwt()`, `auth.role()`, and `auth.uid()` helpers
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
    v_raw        TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_claims     JSONB;
    v_claim_role TEXT := NULLIF(lower(btrim(COALESCE(current_setting('request.jwt.claim.role', true), ''))), '');
    v_json_role  TEXT;
    v_eff_role   TEXT;
BEGIN
    IF v_raw IS NOT NULL THEN
        v_claims := auth.jwt();
        IF v_claims IS NULL THEN
            RETURN NULL;
        END IF;
        IF v_claims ? 'role' THEN
            IF jsonb_typeof(v_claims -> 'role') <> 'string' THEN
                RETURN NULL;
            END IF;
            v_json_role := NULLIF(lower(btrim(v_claims ->> 'role')), '');
        END IF;
    END IF;

    IF v_claim_role IS NOT NULL AND v_json_role IS NOT NULL AND v_claim_role <> v_json_role THEN
        RETURN NULL;
    END IF;

    v_eff_role := COALESCE(v_json_role, v_claim_role);
    IF v_eff_role IS NULL OR v_eff_role NOT IN ('authenticated', 'anon') THEN
        RETURN NULL;
    END IF;

    IF current_user IN ('authenticated', 'anon') AND v_eff_role <> current_user THEN
        RETURN NULL;
    END IF;

    RETURN v_eff_role;
END;
$$;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_raw        TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claims', true), '')), '');
    v_claims     JSONB;
    v_claim_role TEXT := NULLIF(lower(btrim(COALESCE(current_setting('request.jwt.claim.role', true), ''))), '');
    v_json_role  TEXT;
    v_sub_json   TEXT;
    v_sub_guc    TEXT := NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.sub', true), '')), '');
    v_eff_sub    TEXT;
BEGIN
    IF current_user = 'anon' THEN
        RETURN NULL;
    END IF;

    IF v_claim_role IS NOT NULL AND v_claim_role <> 'authenticated' THEN
        RETURN NULL;
    END IF;

    IF v_raw IS NOT NULL THEN
        v_claims := auth.jwt();
        IF v_claims IS NULL THEN
            RETURN NULL;
        END IF;
        IF v_claims ? 'role' THEN
            IF jsonb_typeof(v_claims -> 'role') <> 'string' THEN
                RETURN NULL;
            END IF;
            v_json_role := NULLIF(lower(btrim(v_claims ->> 'role')), '');
            IF v_json_role <> 'authenticated' THEN
                RETURN NULL;
            END IF;
        END IF;
        IF v_claims ? 'sub' THEN
            IF jsonb_typeof(v_claims -> 'sub') <> 'string' THEN
                RETURN NULL;
            END IF;
            v_sub_json := NULLIF(btrim(v_claims ->> 'sub'), '');
        END IF;
    END IF;

    IF v_sub_json IS NOT NULL AND v_sub_guc IS NOT NULL AND lower(v_sub_json) <> lower(v_sub_guc) THEN
        RETURN NULL;
    END IF;

    v_eff_sub := COALESCE(v_sub_json, v_sub_guc);
    IF v_eff_sub IS NULL OR v_eff_sub !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN NULL;
    END IF;

    RETURN v_eff_sub::uuid;
END;
$$;

REVOKE ALL ON FUNCTION auth.jwt() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.role() FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.uid() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.jwt() TO authenticated, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.role() TO authenticated, anon, mas_app_runtime, mas_maintenance;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, mas_app_runtime, mas_maintenance;

-- Standalone `storage.foldername(name TEXT)` compatibility helper required by Migrations 04 & 08
CREATE OR REPLACE FUNCTION storage.foldername(name TEXT)
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, storage, pg_temp
AS $$
    SELECT CASE
        WHEN name IS NULL OR btrim(name, '/') = '' OR position('/' in btrim(name, '/')) = 0 THEN ARRAY[]::TEXT[]
        ELSE (string_to_array(btrim(name, '/'), '/'))[1 : array_length(string_to_array(btrim(name, '/'), '/'), 1) - 1]
    END;
$$;

REVOKE ALL ON FUNCTION storage.foldername(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION storage.foldername(TEXT) TO authenticated, mas_maintenance;

-- Standalone fail-closed `realtime` compatibility structures required by Migrations 04, 07, 18
CREATE TABLE IF NOT EXISTS realtime.channels (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pattern     TEXT NOT NULL UNIQUE,
    description TEXT,
    enabled     BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS realtime.messages (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    channel_name TEXT NOT NULL,
    event_name   TEXT NOT NULL,
    payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE realtime.channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE realtime.channels, realtime.messages FROM PUBLIC, anon, authenticated, mas_app_runtime;
GRANT SELECT ON TABLE realtime.channels, realtime.messages TO mas_maintenance;

CREATE OR REPLACE FUNCTION realtime.publish(
    p_channel_name TEXT,
    p_event_name TEXT,
    p_payload JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, realtime, pg_temp
AS $$
BEGIN
    -- Fail-closed no-op in standalone PostgreSQL: all realtime events deliver via RLS-enforced public.realtime_event_outbox
    RETURN;
END;
$$;

REVOKE ALL ON FUNCTION realtime.publish(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, mas_app_runtime;

-- Standalone migration audit ledger (`mas_meta.schema_migrations`)
CREATE TABLE IF NOT EXISTS mas_meta.schema_migrations (
    seq_no          INT PRIMARY KEY,
    migration_name  TEXT NOT NULL UNIQUE,
    source_category TEXT NOT NULL CHECK (source_category IN ('STANDALONE_FOUNDATION', 'HISTORICAL_APPROVED', 'STANDALONE_POST_HARDENING')),
    sha256_hex      TEXT NOT NULL,
    byte_size       INT NOT NULL,
    applied_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    applied_by      TEXT NOT NULL DEFAULT current_user
);

REVOKE ALL ON TABLE mas_meta.schema_migrations FROM PUBLIC, anon, authenticated, mas_app_runtime;
GRANT SELECT ON TABLE mas_meta.schema_migrations TO authenticated, mas_maintenance;

