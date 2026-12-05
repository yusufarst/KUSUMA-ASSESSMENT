import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ISOLATED_SL2_DB_PORT } from '../src/config/env.js';
import {
  DbIsolationError,
  EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
  EXPECTED_SL2E_NATIVE_DATA_DIR,
  EXPECTED_SL2E_NATIVE_PG_BINARY,
  EXPECTED_SL2E_NATIVE_SERVICE_UNIT,
  EXPECTED_SL2E_NATIVE_STAGING_OWNER,
  inspectVerifiedNativePg16Cluster,
  resolveConfiguredClusterProvider,
  verifyConnectionBoundToNativeCluster,
  verifyIsolatedPostgres16Target,
  type NativeClusterCommandRunner,
  type QueryableClient,
  type VerifiedNativePg16ClusterIdentity,
} from '../src/db/isolationGuard.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { runStandaloneMigrations, type MigrationSqlClient } from '../src/scripts/migrate.js';

function makeFakeNativeProbeRunner(
  overrides?: Partial<VerifiedNativePg16ClusterIdentity>
): NativeClusterCommandRunner {
  const payload: VerifiedNativePg16ClusterIdentity = {
    provider: 'NATIVE_PG16_STAGING',
    hostname: 'cbtmlati',
    osId: 'ubuntu',
    osVersionId: '22.04',
    arch: 'x86_64',
    pgBinaryPath: EXPECTED_SL2E_NATIVE_PG_BINARY,
    pgBinaryVersion: '16.6 (Ubuntu 16.6-1.pgdg22.04+1)',
    clusterName: EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
    serviceUnit: EXPECTED_SL2E_NATIVE_SERVICE_UNIT,
    serviceActive: true,
    serviceUser: 'postgres',
    serviceUid: 118,
    canonicalDataDir: EXPECTED_SL2E_NATIVE_DATA_DIR,
    dataDirOwner: 'postgres:postgres',
    dataDirMode: '0700',
    postmasterPid: 4210,
    postmasterCmdline: `${EXPECTED_SL2E_NATIVE_PG_BINARY} -D ${EXPECTED_SL2E_NATIVE_DATA_DIR} -c config_file=/etc/postgresql/16/mas_v4_staging/postgresql.conf`,
    liveListenAddresses: '127.0.0.1',
    livePort: ISOLATED_SL2_DB_PORT,
    liveDataDirectory: EXPECTED_SL2E_NATIVE_DATA_DIR,
    probeViaUnixSocket: true,
    probeInetServerPort: null,
    actualListeners: [
      { localAddress: '127.0.0.1', port: ISOLATED_SL2_DB_PORT, pid: 4210, process: 'postgres' },
    ],
    listenHost: '127.0.0.1',
    listenPort: ISOLATED_SL2_DB_PORT,
    stagingOwner: EXPECTED_SL2E_NATIVE_STAGING_OWNER,
    clusterSystemIdentifier: '7712872515133909999',
    rootIdentityFile: '/etc/mas-v4-staging/cluster-identity.json',
    rootIdentityOwner: 'root:root',
    rootIdentityMode: '0644',
    rootIdentityClusterSysId: '7712872515133909999',
    forbidOfficialSchoolData: true,
    ...overrides,
  };
  return (args: readonly string[]): string => {
    if (args.length > 0) {
      throw new Error(`Unexpected arguments passed to fixed-input native probe: ${args.join(' ')}`);
    }
    return JSON.stringify(payload);
  };
}

interface MockPg16Overrides {
  verNum?: number;
  dbName?: string;
  srvAddr?: string | null;
  srvPort?: number | null;
  backendPid?: number;
  sysId?: string;
  idTbl?: string | null;
  migTbl?: string | null;
  publicTableCount?: number;
  pgControlSystem42501?: boolean;
  pgControlSystemError?: Error;
  seqCount?: number;
  minSeq?: number;
  maxSeq?: number;
  unexpectedSchemas?: number;
  ownedSchemaCnt?: number;
  validRoleCnt?: number;
  missingObjKey?:
    | 'auth_users_tbl'
    | 'rt_channels_tbl'
    | 'rt_messages_tbl'
    | 'fn_auth_jwt'
    | 'fn_auth_role'
    | 'fn_auth_uid'
    | 'fn_storage_foldername'
    | 'fn_rt_publish';
  observedSql?: string[];
}

function makeMockPg16Client(overrides?: MockPg16Overrides): QueryableClient {
  return {
    query: (async (sql: string) => {
      overrides?.observedSql?.push(sql);
      if (/\b(?:data_directory|listen_addresses)\b/i.test(sql)) {
        const err = new Error('permission denied to examine "data_directory"') as Error & { code: string };
        err.code = '42501';
        throw err;
      }
      if (sql.includes("current_setting('application_name'")) {
        return { rows: [{ prev_app: 'vitest-mock' }] };
      }
      if (sql.includes('pg_control_system')) {
        if (overrides?.pgControlSystemError) {
          throw overrides.pgControlSystemError;
        }
        if (overrides?.pgControlSystem42501) {
          const err = new Error('permission denied for function pg_control_system') as Error & { code: string };
          err.code = '42501';
          throw err;
        }
        return {
          rows: [
            {
              ver_num: overrides?.verNum ?? 160006,
              db_name: overrides?.dbName ?? 'mas_v4_sl2_dev',
              srv_addr: overrides && 'srvAddr' in overrides ? overrides.srvAddr : '127.0.0.1',
              srv_port: overrides && 'srvPort' in overrides ? overrides.srvPort : ISOLATED_SL2_DB_PORT,
              backend_pid: overrides?.backendPid ?? 4288,
              pg_sysid: overrides?.sysId ?? '7712872515133909999',
            },
          ],
        };
      }
      if (sql.includes('host(inet_server_addr())')) {
        return {
          rows: [
            {
              ver_num: overrides?.verNum ?? 160006,
              db_name: overrides?.dbName ?? 'mas_v4_sl2_dev',
              srv_addr: overrides && 'srvAddr' in overrides ? overrides.srvAddr : '127.0.0.1',
              srv_port: overrides && 'srvPort' in overrides ? overrides.srvPort : ISOLATED_SL2_DB_PORT,
              backend_pid: overrides?.backendPid ?? 4288,
            },
          ],
        };
      }
      if (sql.includes("to_regclass('mas_meta.environment_identity')")) {
        return {
          rows: [
            {
              ver_num: overrides?.verNum ?? 160006,
              db_name: overrides?.dbName ?? 'mas_v4_sl2_dev',
              srv_port: overrides && 'srvPort' in overrides ? overrides.srvPort : ISOLATED_SL2_DB_PORT,
              id_tbl: overrides && 'idTbl' in overrides ? overrides.idTbl : null,
              mig_tbl: overrides && 'migTbl' in overrides ? overrides.migTbl : null,
              public_table_count: overrides?.publicTableCount ?? 0,
            },
          ],
        };
      }
      if (sql.includes('FROM mas_meta.schema_migrations') && sql.includes('min(seq_no)')) {
        return {
          rows: [
            {
              cnt: overrides?.seqCount ?? 1,
              min_seq: overrides?.minSeq ?? 1,
              max_seq: overrides?.maxSeq ?? 1,
            },
          ],
        };
      }
      if (sql.includes('to_regprocedure') && sql.includes('unexpected_schemas')) {
        const state: Record<string, unknown> = {
          unexpected_schemas: overrides?.unexpectedSchemas ?? 0,
          owned_schema_cnt: overrides?.ownedSchemaCnt ?? 5,
          auth_users_tbl: 'auth.users',
          rt_channels_tbl: 'realtime.channels',
          rt_messages_tbl: 'realtime.messages',
          fn_auth_jwt: 'auth.jwt()',
          fn_auth_role: 'auth.role()',
          fn_auth_uid: 'auth.uid()',
          fn_storage_foldername: 'storage.foldername(text)',
          fn_rt_publish: 'realtime.publish(text,text,jsonb)',
          valid_role_cnt: overrides?.validRoleCnt ?? 5,
        };
        if (overrides?.missingObjKey) {
          state[overrides.missingObjKey] = null;
        }
        return { rows: [state] };
      }
      return { rows: [] };
    }) as unknown as QueryableClient['query'],
  };
}

describe('SL2E-R03 Unit Verification: NATIVE_PG16_STAGING Isolation Provider (Fail-Closed)', () => {
  it('resolves cluster provider safely and rejects unknown values fail-closed', () => {
    expect(resolveConfiguredClusterProvider({})).toBe('DOCKER_SL2');
    expect(resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'DOCKER_SL2' })).toBe('DOCKER_SL2');
    expect(resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'NATIVE_PG16_STAGING' })).toBe(
      'NATIVE_PG16_STAGING'
    );
    expect(() =>
      resolveConfiguredClusterProvider({ MAS_CLUSTER_ISOLATION_PROVIDER: 'UNAPPROVED_PROVIDER' })
    ).toThrowError(DbIsolationError);
  });

  it('validates canonical Ubuntu 22.04 PG 16 native cluster identity and rejects weakened permissions, wrong OS, wrong PG version, and wrong endpoint', () => {
    const valid = inspectVerifiedNativePg16Cluster({
      nativeRunner: makeFakeNativeProbeRunner(),
    });
    expect(valid.provider).toBe('NATIVE_PG16_STAGING');
    expect(valid.clusterName).toBe(EXPECTED_SL2E_NATIVE_CLUSTER_NAME);

    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ dataDirMode: '0755' }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ pgBinaryVersion: '15.10' }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ osVersionId: '24.04' }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ serviceActive: false }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ liveListenAddresses: '*' }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ livePort: 5432 }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ livePort: 0, probeViaUnixSocket: true, probeInetServerPort: null }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ rootIdentityClusterSysId: '1111111111111111111' }),
      })
    ).toThrowError(DbIsolationError);
    expect(() =>
      inspectVerifiedNativePg16Cluster({
        nativeRunner: makeFakeNativeProbeRunner({ liveDataDirectory: '/var/lib/postgresql/16/main' }),
      })
    ).toThrowError(DbIsolationError);
  });
  it('binds TCP session to native cluster via sysid + PPid + pg_stat_activity and rejects spoofed or mismatched sessions', async () => {
    const validCluster = inspectVerifiedNativePg16Cluster({
      nativeRunner: makeFakeNativeProbeRunner(),
    });
    const client = makeMockPg16Client();

    const bound = await verifyConnectionBoundToNativeCluster(client, {
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: validCluster,
      verifyBackendProcessParent: ({ backendPid, expectedPostmasterPid }) =>
        backendPid === 4288 && expectedPostmasterPid === 4210,
      activityVerifier: () => 1,
    });
    expect(bound.backendPid).toBe(4288);
    expect(bound.nativeCluster.clusterSystemIdentifier).toBe('7712872515133909999');

    // Reject spoofed PG 18 response even if probe reported PG 16
    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client({ verNum: 180001 }), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'WRONG_POSTGRES_MAJOR_VERSION' });

    // Reject mismatched system_identifier
    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client({ sysId: '1111111111111111111' }), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH' });

    // Reject wrong backend PPid lineage
    await expect(
      verifyConnectionBoundToNativeCluster(client, {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        verifyBackendProcessParent: () => false,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'NATIVE_BACKEND_PPID_MISMATCH' });

    // Reject missing live pg_stat_activity session
    await expect(
      verifyConnectionBoundToNativeCluster(client, {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 0,
      })
    ).rejects.toMatchObject({ code: 'CLUSTER_CONNECTION_BINDING_FAILED' });

    // Reject Unix-socket app session (inet_server_port()=NULL) even if port env claimed 55432
    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client({ srvAddr: null, srvPort: null }), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'NATIVE_SERVER_ENDPOINT_MISMATCH' });

    // Reject passing unverified PG host or production DB name
    await expect(
      verifyIsolatedPostgres16Target(makeMockPg16Client({ dbName: 'zyacbt_prod' }), {
        nativeClusterBinding: {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'zyacbt_prod',
          nativeCluster: validCluster,
          verifyBackendProcessParent: () => true,
          activityVerifier: () => 1,
        },
      })
    ).rejects.toMatchObject({ code: 'UNAPPROVED_ISOLATED_DATABASE' });
  });

  it('enforces Stage 06 unprivileged GUC compatibility, pg_control_system 42501 fallback, and probe drift rejection', async () => {
    const validCluster = inspectVerifiedNativePg16Cluster({
      nativeRunner: makeFakeNativeProbeRunner(),
    });
    const observedSql: string[] = [];
    const client = makeMockPg16Client({ observedSql });

    await verifyConnectionBoundToNativeCluster(client, {
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: validCluster,
      verifyBackendProcessParent: () => true,
      activityVerifier: () => 1,
    });
    expect(observedSql.some((s) => /\b(?:data_directory|listen_addresses)\b/i.test(s))).toBe(false);

    // 42501 on pg_control_system() forces fresh root probe execution and succeeds when sysid matches
    let probeCalls = 0;
    const baseProbe = makeFakeNativeProbeRunner();
    const boundViaFallback = await verifyConnectionBoundToNativeCluster(
      makeMockPg16Client({ pgControlSystem42501: true }),
      {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        nativeRunner: (args) => {
          probeCalls += 1;
          return baseProbe(args);
        },
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      }
    );
    expect(probeCalls).toBe(1);
    expect(boundViaFallback.clusterSystemIdentifier).toBe('7712872515133909999');

    // 42501 fallback rejects if fresh root probe detects sysid drift
    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client({ pgControlSystem42501: true }), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeCluster: validCluster,
        nativeRunner: makeFakeNativeProbeRunner({
          clusterSystemIdentifier: '9999999999999999999',
          rootIdentityClusterSysId: '9999999999999999999',
        }),
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH' });

    // Non-42501 SQL error on pg_control_system() MUST NOT silently trigger fallback
    const unexpectedErr = Object.assign(new Error('terminating connection due to admin command'), {
      code: '57P01',
    });
    await expect(
      verifyConnectionBoundToNativeCluster(
        makeMockPg16Client({ pgControlSystemError: unexpectedErr }),
        {
          host: '127.0.0.1',
          port: ISOLATED_SL2_DB_PORT,
          expectedDatabase: 'mas_v4_sl2_dev',
          nativeCluster: validCluster,
          verifyBackendProcessParent: () => true,
          activityVerifier: () => 1,
        }
      )
    ).rejects.toThrow('terminating connection due to admin command');

    // Authoritative native probe continues rejecting non-loopback listen & wrong data_directory
    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client(), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeRunner: makeFakeNativeProbeRunner({ liveListenAddresses: '0.0.0.0' }),
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'NATIVE_NON_LOOPBACK_CONFIG' });

    await expect(
      verifyConnectionBoundToNativeCluster(makeMockPg16Client(), {
        host: '127.0.0.1',
        port: ISOLATED_SL2_DB_PORT,
        expectedDatabase: 'mas_v4_sl2_dev',
        nativeRunner: makeFakeNativeProbeRunner({ liveDataDirectory: '/var/lib/postgresql/16/main' }),
        verifyBackendProcessParent: () => true,
        activityVerifier: () => 1,
      })
    ).rejects.toMatchObject({ code: 'NATIVE_DATADIR_PATH_MISMATCH' });
  });

  it('validates VERIFIED_BOOTSTRAP_CONTINUATION state strictly and rejects tampered or complete DBs', async () => {
    const validCluster = inspectVerifiedNativePg16Cluster({
      nativeRunner: makeFakeNativeProbeRunner(),
    });
    const baseBinding = {
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      expectedDatabase: 'mas_v4_sl2_dev',
      nativeCluster: validCluster,
      verifyBackendProcessParent: () => true,
      activityVerifier: () => 1,
    };

    const okTarget = await verifyIsolatedPostgres16Target(
      makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, publicTableCount: 0 }),
      {
        bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
        nativeClusterBinding: baseBinding,
      }
    );
    expect(okTarget.bootstrapMode).toBe('VERIFIED_BOOTSTRAP_CONTINUATION');
    expect(okTarget.environmentClass).toBeNull();

    await expect(
      verifyIsolatedPostgres16Target(makeMockPg16Client({ migTbl: null, idTbl: null }), {
        bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
        nativeClusterBinding: baseBinding,
      })
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_LEDGER_MISSING' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, seqCount: 1, minSeq: 2, maxSeq: 2 }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, unexpectedSchemas: 1 }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, publicTableCount: 1 }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, missingObjKey: 'fn_auth_uid' }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: null, validRoleCnt: 4 }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_INVALID_STATE' });

    await expect(
      verifyIsolatedPostgres16Target(
        makeMockPg16Client({ migTbl: 'mas_meta.schema_migrations', idTbl: 'mas_meta.environment_identity' }),
        {
          bootstrapMode: 'VERIFIED_BOOTSTRAP_CONTINUATION',
          nativeClusterBinding: baseBinding,
        }
      )
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_ALREADY_COMPLETE' });
  });

  it('continues interrupted 0001 bootstrap in runStandaloneMigrations without password rotation and rejects invalid states', async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const migrationsDir = path.resolve(testDir, '../../../migrations');
    const standaloneMigrationsDir = path.resolve(testDir, '../db/standalone-migrations');
    const validCluster = inspectVerifiedNativePg16Cluster({
      nativeRunner: makeFakeNativeProbeRunner(),
    });

    interface SimState {
      ledgerRows: Array<{
        seq_no: number;
        migration_name: string;
        source_category: string;
        sha256_hex: string;
        byte_size: number;
      }>;
      hasIdentityTable: boolean;
      publicTableCount: number;
      roleHasPwd: Record<string, boolean>;
      alterRoleSql: string[];
      observedSql: string[];
    }

    const createStatefulClientFactory = (state: SimState) => {
      return (cfg: { user?: string }): MigrationSqlClient => {
        const user = cfg.user ?? 'postgres';
        const isSuperuser = user === 'postgres';
        return {
          escapeLiteral: (v: string) => `'${v.replace(/'/g, "''")}'`,
          connect: async () => undefined,
          end: async () => undefined,
          query: (async (sql: string, params?: unknown[]) => {
            state.observedSql.push(`${user}:${sql.slice(0, 120)}`);
            if (!isSuperuser && /\b(?:data_directory|listen_addresses)\b/i.test(sql)) {
              const err = new Error('permission denied to examine "data_directory"') as Error & { code: string };
              err.code = '42501';
              throw err;
            }
            if (!isSuperuser && sql.includes('pg_control_system')) {
              const err = new Error('permission denied for function pg_control_system') as Error & { code: string };
              err.code = '42501';
              throw err;
            }
            if (sql.trim() === 'SELECT version();') {
              return { rows: [{ version: 'PostgreSQL 16.16 (Ubuntu 16.16-1.pgdg22.04+1)' }] };
            }
            if (sql.includes("current_setting('application_name'")) {
              return { rows: [{ prev_app: 'vitest' }] };
            }
            if (sql.includes('pg_control_system') || sql.includes('host(inet_server_addr())')) {
              return {
                rows: [
                  {
                    ver_num: 160016,
                    db_name: 'mas_v4_sl2_dev',
                    srv_addr: '127.0.0.1',
                    srv_port: ISOLATED_SL2_DB_PORT,
                    backend_pid: 4288,
                    ...(sql.includes('pg_control_system') ? { pg_sysid: '7712872515133909999' } : {}),
                  },
                ],
              };
            }
            if (sql.includes("to_regclass('mas_meta.environment_identity')")) {
              return {
                rows: [
                  {
                    ver_num: 160016,
                    db_name: 'mas_v4_sl2_dev',
                    srv_port: ISOLATED_SL2_DB_PORT,
                    id_tbl: state.hasIdentityTable ? 'mas_meta.environment_identity' : null,
                    mig_tbl: state.ledgerRows.length > 0 ? 'mas_meta.schema_migrations' : null,
                    public_table_count: state.publicTableCount,
                  },
                ],
              };
            }
            if (sql.includes('FROM mas_meta.schema_migrations') && sql.includes('min(seq_no)')) {
              const seqs = state.ledgerRows.map((r) => r.seq_no);
              return {
                rows: [
                  {
                    cnt: state.ledgerRows.length,
                    min_seq: seqs.length ? Math.min(...seqs) : 0,
                    max_seq: seqs.length ? Math.max(...seqs) : 0,
                  },
                ],
              };
            }
            if (sql.includes('to_regprocedure') && sql.includes('unexpected_schemas')) {
              return {
                rows: [
                  {
                    unexpected_schemas: 0,
                    owned_schema_cnt: 5,
                    auth_users_tbl: 'auth.users',
                    rt_channels_tbl: 'realtime.channels',
                    rt_messages_tbl: 'realtime.messages',
                    fn_auth_jwt: 'auth.jwt()',
                    fn_auth_role: 'auth.role()',
                    fn_auth_uid: 'auth.uid()',
                    fn_storage_foldername: 'storage.foldername(text)',
                    fn_rt_publish: 'realtime.publish(text,text,jsonb)',
                    valid_role_cnt: 5,
                  },
                ],
              };
            }
            if (sql.includes('FROM mas_meta.environment_identity')) {
              return {
                rows: [
                  {
                    singleton_id: 1,
                    environment_class: 'MAS_V4_SL2_ISOLATED_DEV',
                    compose_project: 'mas-v4-sl2-pg16',
                    container_name: 'mas-v4-sl2-postgres16',
                    pg_major_version: 16,
                    database_name: 'mas_v4_sl2_dev',
                    allow_synthetic_fixtures: false,
                  },
                ],
              };
            }
            if (sql.includes('pg_try_advisory_lock')) {
              return { rows: [{ acquired: true }] };
            }
            if (sql.includes('FROM pg_authid')) {
              return {
                rows: ['mas_migrator', 'mas_app_runtime', 'mas_maintenance'].map((rolname) => ({
                  rolname,
                  has_pwd: Boolean(state.roleHasPwd[rolname]),
                })),
              };
            }
            if (
              sql.includes('SELECT to_regclass($1)::text AS tbl') ||
              sql.includes("to_regclass('mas_meta.schema_migrations')::text AS tbl")
            ) {
              return {
                rows: [{ tbl: state.ledgerRows.length > 0 ? 'mas_meta.schema_migrations' : null }],
              };
            }
            if (sql.includes('FROM mas_meta.schema_migrations') && sql.includes('ORDER BY seq_no ASC')) {
              return { rows: [...state.ledgerRows].sort((a, b) => a.seq_no - b.seq_no) };
            }
            if (sql.includes('FROM mas_meta.schema_migrations WHERE seq_no = 1')) {
              const row1 = state.ledgerRows.find((r) => r.seq_no === 1);
              return { rows: row1 ? [row1] : [] };
            }
            if (sql.includes('WHERE seq_no = $1 OR migration_name = $2')) {
              const seq = Number(params?.[0]);
              const name = String(params?.[1] ?? '');
              return { rows: state.ledgerRows.filter((r) => r.seq_no === seq || r.migration_name === name) };
            }
            if (sql.startsWith('ALTER ROLE')) {
              state.alterRoleSql.push(sql);
              const match = /^ALTER ROLE\s+(\S+)/.exec(sql);
              if (match?.[1]) state.roleHasPwd[match[1]] = true;
              return { rows: [], command: 'ALTER ROLE' };
            }
            if (sql.includes('INSERT INTO mas_meta.schema_migrations')) {
              const [seqNo, migrationName, sourceCategory, sha256Hex, byteSize] = (params ?? []) as [
                number,
                string,
                string,
                string,
                number,
              ];
              state.ledgerRows.push({
                seq_no: seqNo,
                migration_name: migrationName,
                source_category: sourceCategory,
                sha256_hex: sha256Hex,
                byte_size: byteSize,
              });
              return { rows: [], command: 'INSERT' };
            }
            if (sql.includes('CREATE TABLE public.')) {
              state.publicTableCount += 1;
            }
            if (sql.includes('INSERT INTO mas_meta.environment_identity') || (sql.includes('mas_meta.environment_identity') && sql.includes('CREATE TABLE'))) {
              state.hasIdentityTable = true;
            }
            if (sql.trim() === 'COMMIT') {
              return { rows: [], command: 'COMMIT' };
            }
            return { rows: [], command: 'OK' };
          }) as unknown as MigrationSqlClient['query'],
        };
      };
    };

    const m0001 = APPROVED_MIGRATION_MANIFEST[0]!;
    const commonOpts = {
      host: '127.0.0.1',
      port: ISOLATED_SL2_DB_PORT,
      database: 'mas_v4_sl2_dev',
      bootstrapPassword: 'boot-secret',
      migratorPassword: 'migrator-secret',
      runtimePassword: 'runtime-secret',
      maintenancePassword: 'maint-secret',
      migrationsDir,
      standaloneMigrationsDir,
      clusterProvider: 'NATIVE_PG16_STAGING' as const,
      nativeCluster: validCluster,
      nativeRunner: makeFakeNativeProbeRunner(),
      nativeProcessParentVerifier: () => true,
      nativeActivityVerifier: () => 1,
      log: () => undefined,
    };

    // 1. Mutually exclusive / unsafe mode combinations reject immediately before DB connect
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInitialBootstrap: true,
        allowInterruptedBootstrapContinuation: true,
      })
    ).rejects.toMatchObject({ code: 'INVALID_MIGRATION_MODE' });

    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInterruptedBootstrapContinuation: true,
        rotatePasswords: true,
      })
    ).rejects.toMatchObject({ code: 'CONTINUATION_ROTATION_FORBIDDEN' });

    // 2. Reject missing role password during continuation
    const missingPwdState: SimState = {
      ledgerRows: [
        {
          seq_no: m0001.seqNo,
          migration_name: m0001.migrationName,
          source_category: m0001.sourceCategory,
          sha256_hex: m0001.sha256,
          byte_size: m0001.byteSize,
        },
      ],
      hasIdentityTable: false,
      publicTableCount: 0,
      roleHasPwd: { mas_migrator: true, mas_app_runtime: true, mas_maintenance: false },
      alterRoleSql: [],
      observedSql: [],
    };
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInterruptedBootstrapContinuation: true,
        clientFactory: createStatefulClientFactory(missingPwdState),
      })
    ).rejects.toMatchObject({ code: 'CONTINUATION_ROLE_PASSWORD_MISSING' });

    // 3. Reject tampered step-1 ledger checksum
    const tamperedState: SimState = {
      ...missingPwdState,
      ledgerRows: [
        {
          seq_no: 1,
          migration_name: m0001.migrationName,
          source_category: m0001.sourceCategory,
          sha256_hex: '0'.repeat(64),
          byte_size: m0001.byteSize,
        },
      ],
      roleHasPwd: { mas_migrator: true, mas_app_runtime: true, mas_maintenance: true },
      alterRoleSql: [],
      observedSql: [],
    };
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInterruptedBootstrapContinuation: true,
        clientFactory: createStatefulClientFactory(tamperedState),
      })
    ).rejects.toMatchObject({ code: 'LEDGER_CHECKSUM_MISMATCH' });

    // 4. Reject empty DB (appliedCount=0) under continuation mode
    const emptyState: SimState = {
      ledgerRows: [],
      hasIdentityTable: false,
      publicTableCount: 0,
      roleHasPwd: { mas_migrator: true, mas_app_runtime: true, mas_maintenance: true },
      alterRoleSql: [],
      observedSql: [],
    };
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInterruptedBootstrapContinuation: true,
        clientFactory: createStatefulClientFactory(emptyState),
      })
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_LEDGER_MISSING' });

    // 5. Succeed on valid interrupted 0001 state WITHOUT rotating/altering any role password
    const interruptedState: SimState = {
      ledgerRows: [
        {
          seq_no: m0001.seqNo,
          migration_name: m0001.migrationName,
          source_category: m0001.sourceCategory,
          sha256_hex: m0001.sha256,
          byte_size: m0001.byteSize,
        },
      ],
      hasIdentityTable: false,
      publicTableCount: 0,
      roleHasPwd: { mas_migrator: true, mas_app_runtime: true, mas_maintenance: true },
      alterRoleSql: [],
      observedSql: [],
    };
    const contRes = await runStandaloneMigrations({
      ...commonOpts,
      allowInterruptedBootstrapContinuation: true,
      clientFactory: createStatefulClientFactory(interruptedState),
    });
    expect(contRes.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(contRes.skippedCount).toBe(1);
    expect(contRes.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length - 1);
    expect(contRes.passwordsRotatedOrInitialized).toEqual([]);
    expect(interruptedState.alterRoleSql).toEqual([]);
    expect(interruptedState.hasIdentityTable).toBe(true);
    expect(interruptedState.observedSql.some((q) => q.startsWith('mas_migrator:') && /data_directory/i.test(q))).toBe(
      false
    );

    // 6. Replay after completion rejects continuation mode cleanly, and succeeds in normal EXISTING_DATABASE mode
    await expect(
      runStandaloneMigrations({
        ...commonOpts,
        allowInterruptedBootstrapContinuation: true,
        clientFactory: createStatefulClientFactory(interruptedState),
      })
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CONTINUATION_ALREADY_COMPLETE' });

    const replayRes = await runStandaloneMigrations({
      ...commonOpts,
      allowInitialBootstrap: false,
      clientFactory: createStatefulClientFactory(interruptedState),
    });
    expect(replayRes.appliedCount).toBe(0);
    expect(replayRes.skippedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(replayRes.passwordsRotatedOrInitialized).toEqual([]);
    expect(interruptedState.alterRoleSql).toEqual([]);

    // 7. Fresh initial bootstrap creates all steps and initializes the 3 split role passwords
    const freshState: SimState = {
      ledgerRows: [],
      hasIdentityTable: false,
      publicTableCount: 0,
      roleHasPwd: {},
      alterRoleSql: [],
      observedSql: [],
    };
    const freshRes = await runStandaloneMigrations({
      ...commonOpts,
      allowInitialBootstrap: true,
      clientFactory: createStatefulClientFactory(freshState),
    });
    expect(freshRes.appliedCount).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(freshRes.skippedCount).toBe(0);
    expect(freshRes.passwordsRotatedOrInitialized).toEqual([
      'mas_migrator',
      'mas_app_runtime',
      'mas_maintenance',
    ]);
    expect(freshState.alterRoleSql.length).toBe(3);
  });
});
