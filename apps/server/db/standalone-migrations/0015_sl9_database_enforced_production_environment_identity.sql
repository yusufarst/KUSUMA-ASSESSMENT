-- Migration SL9 (step 35 / 0015, forward-only append-only): DATABASE-ENFORCED PRODUCTION ENVIRONMENT IDENTITY.
-- Steps 1..34 (ledger 34, accepted on the actual host: SL8 run 20261202T084702Z-eaaf7a, candidate 44840dee...) are never edited.
-- Safe for the PostgreSQL 16 transactional runner (no BEGIN/COMMIT/ROLLBACK, no forced table RLS, no auth.* objects, no data rows).
-- Executed as mas_migrator (owner of mas_meta.environment_identity since step 3). Reads and writes ONLY the singleton identity row.
--
-- WHY: step 3 (0003) limits environment_class to MAS_V4_SL2_ISOLATED_DEV / MAS_V4_SL2_DISPOSABLE_TEST, so the approved production
-- database (16/mas_v4_prod, database mas_v4_prod, 127.0.0.1:5432 - docs/school-local/10 s9) could only ever label itself as a
-- development database. This step adds the third class MAS_V4_PRODUCTION and enforces it IN THE DATABASE:
--   * PRODUCTION is reachable ONLY in database mas_v4_prod of the cluster whose cluster_name is '16/mas_v4_prod' (written by
--     pg_createcluster; readable by every role); any other database or cluster can never hold it (CHECK + trigger);
--   * PRODUCTION never allows synthetic fixtures and carries production labels (CHECK);
--   * once established, the PRODUCTION identity is immutable: no update, no delete, no truncate (trigger).
-- STAGING SEMANTICS ARE UNCHANGED: ISOLATED_DEV / DISPOSABLE_TEST rows keep their values; their consistency remains enforced by the
-- accepted TypeScript isolation guard exactly as before (this step adds no restriction to non-production identities).
-- A database named mas_v4_prod OUTSIDE cluster 16/mas_v4_prod is refused (the step fails, nothing is committed).
-- During a fresh production bootstrap, steps 3..34 run with the step-3 transitional row (ISOLATED_DEV, allow_synthetic_fixtures=FALSE);
-- the TypeScript runner, the runtime readiness/startup gate and the official-data restore guard accept ONLY the final PRODUCTION identity.

DO $$
DECLARE
  v_cnt int;
BEGIN
  IF to_regclass('mas_meta.environment_identity') IS NULL THEN
    RAISE EXCEPTION 'SL9_STEP35_PRECONDITION: mas_meta.environment_identity is missing';
  END IF;
  SELECT count(*) INTO v_cnt FROM mas_meta.environment_identity;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'SL9_STEP35_PRECONDITION: exactly one identity row expected, found %', v_cnt;
  END IF;
  SELECT count(*) INTO v_cnt
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'mas_meta.environment_identity'::regclass
     AND c.contype = 'c'
     AND c.conname = 'environment_identity_environment_class_check';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'SL9_STEP35_PRECONDITION: the step-3 environment_class check was found % time(s), expected exactly 1', v_cnt;
  END IF;
  IF current_database() = 'mas_v4_prod' AND COALESCE(current_setting('cluster_name', true), '') <> '16/mas_v4_prod' THEN
    RAISE EXCEPTION 'SL9_PRODUCTION_DATABASE_OUTSIDE_PRODUCTION_CLUSTER: database mas_v4_prod is only valid in cluster 16/mas_v4_prod (found "%")',
      COALESCE(current_setting('cluster_name', true), '');
  END IF;
END $$;

-- 1. three classes (replaces the step-3 column check by name; the two staging values are unchanged)
ALTER TABLE mas_meta.environment_identity DROP CONSTRAINT environment_identity_environment_class_check;
ALTER TABLE mas_meta.environment_identity ADD CONSTRAINT environment_identity_environment_class_check_v35
  CHECK (environment_class IN ('MAS_V4_SL2_ISOLATED_DEV', 'MAS_V4_SL2_DISPOSABLE_TEST', 'MAS_V4_PRODUCTION'));

-- 2. production invariants (synthetic fixtures never allowed; exact production database name and labels)
ALTER TABLE mas_meta.environment_identity ADD CONSTRAINT environment_identity_production_invariants_v35
  CHECK (
    environment_class <> 'MAS_V4_PRODUCTION'
    OR (
      database_name = 'mas_v4_prod'
      AND allow_synthetic_fixtures = FALSE
      AND compose_project = 'mas-v4-prod-native'
      AND container_name = '16/mas_v4_prod'
      AND pg_major_version = 16
    )
  );

-- 3. binding to the actual database and cluster + immutability once established
CREATE OR REPLACE FUNCTION mas_meta.enforce_production_environment_identity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_production_target boolean :=
    current_database() = 'mas_v4_prod' AND COALESCE(current_setting('cluster_name', true), '') = '16/mas_v4_prod';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.environment_class = 'MAS_V4_PRODUCTION' THEN
      RAISE EXCEPTION 'SL9_PRODUCTION_IDENTITY_IMMUTABLE: the production identity cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.environment_class = 'MAS_V4_PRODUCTION' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'SL9_PRODUCTION_IDENTITY_IMMUTABLE: the production identity cannot be changed';
  END IF;
  IF NEW.environment_class = 'MAS_V4_PRODUCTION'
     AND NOT (v_production_target AND NEW.database_name = current_database()) THEN
    RAISE EXCEPTION 'SL9_PRODUCTION_IDENTITY_FORBIDDEN: only database mas_v4_prod in cluster 16/mas_v4_prod can hold the production identity';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION mas_meta.forbid_production_identity_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM mas_meta.environment_identity WHERE environment_class = 'MAS_V4_PRODUCTION') THEN
    RAISE EXCEPTION 'SL9_PRODUCTION_IDENTITY_IMMUTABLE: the production identity cannot be truncated';
  END IF;
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION mas_meta.enforce_production_environment_identity() FROM PUBLIC;
REVOKE ALL ON FUNCTION mas_meta.forbid_production_identity_truncate() FROM PUBLIC;

CREATE TRIGGER trg_sl9_production_environment_identity
  BEFORE INSERT OR UPDATE OR DELETE ON mas_meta.environment_identity
  FOR EACH ROW EXECUTE FUNCTION mas_meta.enforce_production_environment_identity();

CREATE TRIGGER trg_sl9_production_environment_identity_truncate
  BEFORE TRUNCATE ON mas_meta.environment_identity
  FOR EACH STATEMENT EXECUTE FUNCTION mas_meta.forbid_production_identity_truncate();

-- 4. establish the final production identity (ONLY in mas_v4_prod of cluster 16/mas_v4_prod; staging rows are not touched)
UPDATE mas_meta.environment_identity
   SET environment_class = 'MAS_V4_PRODUCTION',
       allow_synthetic_fixtures = FALSE,
       compose_project = 'mas-v4-prod-native',
       container_name = '16/mas_v4_prod'
 WHERE singleton_id = 1
   AND database_name = 'mas_v4_prod'
   AND current_database() = 'mas_v4_prod'
   AND COALESCE(current_setting('cluster_name', true), '') = '16/mas_v4_prod';

-- 5. self-check before the runner commits this step
DO $$
DECLARE
  r record;
BEGIN
  SELECT environment_class, allow_synthetic_fixtures, database_name INTO r FROM mas_meta.environment_identity WHERE singleton_id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SL9_STEP35_SELFCHECK: identity row missing';
  END IF;
  IF r.database_name <> current_database() THEN
    RAISE EXCEPTION 'SL9_STEP35_SELFCHECK: identity row names another database';
  END IF;
  IF current_database() = 'mas_v4_prod' THEN
    IF r.environment_class <> 'MAS_V4_PRODUCTION' OR r.allow_synthetic_fixtures THEN
      RAISE EXCEPTION 'SL9_STEP35_SELFCHECK: the production database did not reach the final production identity';
    END IF;
  ELSIF r.environment_class = 'MAS_V4_PRODUCTION' THEN
    RAISE EXCEPTION 'SL9_STEP35_SELFCHECK: a non-production database holds the production identity';
  END IF;
END $$;
