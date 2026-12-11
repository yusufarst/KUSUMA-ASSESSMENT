import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPasswordArgon2id } from '../src/auth/password.js';
import type { AuthDbPool } from '../src/auth/types.js';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import { createVerifiedDisposableTestDatabase, dropVerifiedDisposableTestDatabase } from '../src/db/disposableTestDb.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { createRuntimePool } from '../src/db/pool.js';
import { LocalMediaStore } from '../src/media/localStore.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL5 native PostgreSQL 16 acceptance suite (run-scoped disposable DB, synthetic data and synthetic media ONLY).
 * F29 model: privileged fixtures via mas_migrator; restricted probes via mas_app_runtime -> SET LOCAL ROLE
 * authenticated; HTTP flows through the real app; committed fixture changes only where cross-connection visibility
 * is required. Media lives in a run-owned directory under os.tmpdir() (PrivateTmp on the host runner) — never an
 * official media path.
 */
const { Client } = pg;
const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');
loadLocalEnvFileIfPresent(serverRoot);

const dbHost = process.env.MAS_DB_HOST ?? '127.0.0.1';
const dbPort = Number(process.env.MAS_DB_PORT ?? ISOLATED_SL2_DB_PORT);
const SCENARIO_TIMEOUT_MS = 120_000;
const RUN_HEX = crypto.randomBytes(3).toString('hex').toUpperCase();
const P = `SL5-SYN-${RUN_HEX}`;
const LOWER = P.toLowerCase();
const PASS_STAFF = 'StaffSl5#2026!';
const PASS_STU = 'StuSl5#2026!';

const U = {
  ADM: crypto.randomUUID(),
  SIM: crypto.randomUUID(),
  G_MTK: crypto.randomUUID(),
  G_MULTI: crypto.randomUUID(),
  G_BIO: crypto.randomUUID(),
  G_WILD: crypto.randomUUID(),
  G_REV: crypto.randomUUID(),
  DUAL: crypto.randomUUID(),
  PROC: crypto.randomUUID(),
  STU1: crypto.randomUUID(),
  STU2: crypto.randomUUID(),
  STU3: crypto.randomUUID(),
};
const ID = (k: keyof typeof U) => `${P}-${k}`;
const PR = `${P}-PR`;
const R_A = `${P}-RA`;
const R_B = `${P}-RB`;
const SESI = `${P}-SESI`;
const SESI_TOKEN = `S5A${RUN_HEX}`;
const PK = { MTK1: `${P}-MTK1`, MTK2: `${P}-MTK2`, FIS: `${P}-FIS`, ARCH: `${P}-ARCH` };

const PNG_BASE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const png = (salt: string) => Buffer.concat([PNG_BASE, Buffer.from(salt, 'utf8')]);
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

type App = ReturnType<typeof buildApp>;
interface Claims {
  sub: string;
  role: 'authenticated';
  app_role: string;
  sid: string;
  env: 'OFFICIAL' | 'SIMULATION';
}

async function withRestrictedRollbackTx<T>(pool: PgPool, claims: Claims, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let failed = false;
  let failure: unknown;
  let value: T | undefined;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('lock_timeout', '5000ms', true), set_config('statement_timeout', '20000ms', true);`);
    const who = await client.query<{ c: string; s: string }>(`SELECT current_user::text AS c, session_user::text AS s;`);
    expect(who.rows[0]).toEqual({ c: 'mas_app_runtime', s: 'mas_app_runtime' });
    await client.query(`SET LOCAL ROLE authenticated;`);
    await client.query(
      `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), set_config('request.jwt.claim.role', 'authenticated', true);`,
      [JSON.stringify(claims), claims.sub]
    );
    const eff = await client.query<{ c: string; uid: string | null }>(`SELECT current_user::text AS c, auth.uid()::text AS uid;`);
    expect(eff.rows[0]).toEqual({ c: 'authenticated', uid: claims.sub });
    value = await fn(client);
  } catch (err) {
    failed = true;
    failure = err;
  }
  let cleanupError: unknown;
  try {
    await client.query('ROLLBACK');
    await client.query('DISCARD ALL');
  } catch (err) {
    cleanupError = err;
  }
  client.release(cleanupError !== undefined);
  if (failed) throw failure instanceof Error ? failure : new Error(String(failure));
  if (cleanupError !== undefined) throw new Error('restricted tx cleanup failed');
  return value as T;
}

async function expectSqlStateInSavepoint(c: PoolClient, sp: string, sql: string, values: unknown[], state: string, msg?: string) {
  await c.query(`SAVEPOINT ${sp};`);
  let assertionError: unknown;
  try {
    await expect(c.query(sql, values)).rejects.toMatchObject(msg ? { code: state, message: expect.stringContaining(msg) } : { code: state });
  } catch (err) {
    assertionError = err;
  }
  await c.query(`ROLLBACK TO SAVEPOINT ${sp};`);
  await c.query(`RELEASE SAVEPOINT ${sp};`);
  if (assertionError) throw assertionError instanceof Error ? assertionError : new Error(String(assertionError));
}

// F35: safe HTTP assertion diagnostics — scenario + assertion identity, HTTP status, machine-readable error code (the
// gateway reports the PostgreSQL SQLSTATE as `code` for mapped database errors) and an allowlisted subset of details.
// Never tokens, passwords, session secrets, answer keys or exam content.
const DIAG_KEYS = new Set(['error', 'code', 'field', 'continuityState', 'disruptiveOpsBlocked', 'requiredCapability', 'confirmedRollback', 'commitOutcomeAmbiguous', 'requestId']);
function httpDiag(scenario: string, assertion: string, res: { statusCode: number; body: string }): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    parsed = undefined;
  }
  const safe: Record<string, unknown> = {};
  if (Array.isArray(parsed)) {
    safe.arrayLength = parsed.length;
  } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (DIAG_KEYS.has(k)) safe[k] = v;
      else if (k === 'message' && typeof v === 'string' && !/kunci|jawaban|password|token/i.test(v)) safe.message = v.slice(0, 160);
    }
  }
  return `[${scenario}] ${assertion}: HTTP ${res.statusCode} ${JSON.stringify(safe)}`;
}
function expectHttp(scenario: string, assertion: string, res: { statusCode: number; body: string }, status: number, code?: string): void {
  const diag = httpDiag(scenario, assertion, res);
  expect(res.statusCode, diag).toBe(status);
  if (code !== undefined) expect((JSON.parse(res.body) as { code?: unknown }).code, diag).toBe(code);
}

async function activeClaims(migrator: PgClient, userId: string, appRole: string, env: 'OFFICIAL' | 'SIMULATION'): Promise<Claims> {
  const r = await migrator.query<{ id: string; app_role: string; account_env: string }>(
    `SELECT s.id::text AS id, s.app_role, s.account_env
       FROM auth.sessions s
      WHERE s.user_id = $1::uuid AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > now();`,
    [userId]
  );
  expect(r.rows).toHaveLength(1);
  expect(r.rows[0]!.app_role).toBe(appRole);
  expect(r.rows[0]!.account_env).toBe(env);
  return { sub: userId, role: 'authenticated', app_role: appRole, sid: r.rows[0]!.id, env };
}

function acxHeaders(token: string, idem: string, reauth?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'x-action-confirmed': 'true',
    'idempotency-key': idem,
    ...(reauth ? { 'x-reauth-password': reauth } : {}),
  };
}

function uploadPayload(paket: string, soal: string, bytes: Buffer, name = 'gambar.png') {
  return { paket_id: paket, id_soal: soal, file_name: name, mime_type: 'image/png', base64: bytes.toString('base64') };
}

describe('SL5 PostgreSQL 16 native suite — private media, CF-05, realtime & LCR (run-scoped disposable DB)', () => {
  let createdDb: Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>> | undefined;
  let migrator: PgClient | undefined;
  let pool: PgPool | undefined;
  let mediaRoot = '';
  let store: LocalMediaStore | undefined;
  let streamEnv: ReturnType<typeof validateEnv> | undefined;
  let xaccelEnv: ReturnType<typeof validateEnv> | undefined;
  let periodId = '';
  const shared: Record<string, string> = {};
  let verifyReconciled: ((app: App, adminToken: string) => Promise<void>) | undefined;

  const appFor = (variant: 'stream' | 'xaccel' = 'stream', extra: Partial<Parameters<typeof buildApp>[0]> = {}): App =>
    buildApp({
      config: variant === 'stream' ? streamEnv! : xaccelEnv!,
      pool: pool!,
      logger: false,
      mediaStore: store!,
      realtime: { notifications: false },
      ...extra,
    });

  // Single Active Session (SAS): a second independent login of the same account is rejected (ACTIVE_SESSION_EXISTS),
  // so every synthetic account logs in exactly ONCE per run and its live session is reused across scenarios.
  const ROLE_HINT: Record<keyof typeof U, string> = {
    ADM: 'ADMIN',
    SIM: '',
    G_MTK: 'GURU',
    G_MULTI: 'GURU',
    G_BIO: 'GURU',
    G_WILD: 'GURU',
    G_REV: 'GURU',
    DUAL: 'GURU',
    PROC: 'PENGAWAS',
    STU1: 'SISWA',
    STU2: 'SISWA',
    STU3: 'SISWA',
  };
  const tokens = new Map<keyof typeof U, string>();
  async function tok(key: keyof typeof U): Promise<string> {
    const cached = tokens.get(key);
    if (cached) return cached;
    const app = appFor();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          identifier: key === 'SIM' ? `sl5.sim.${RUN_HEX.toLowerCase()}@mas.synthetic.local` : ID(key),
          password: key.startsWith('STU') ? PASS_STU : PASS_STAFF,
          ...(ROLE_HINT[key] ? { role_hint: ROLE_HINT[key] } : {}),
          device_id: `sl5-${key.toLowerCase()}-${RUN_HEX.toLowerCase()}`,
        },
      });
      expect(res.statusCode, `login ${key}`).toBe(200);
      const t = res.json().accessToken as string;
      tokens.set(key, t);
      return t;
    } finally {
      await app.close();
    }
  }
  const nonce = (k: string) => `nonce-sl5-${k}-fixture-${RUN_HEX.toLowerCase()}-0123456789abcdef`;

  async function writer(app: App, key: 'STU2' | 'STU3', bearer: string, attempt: string) {
    const device = ['sl5', key.toLowerCase(), RUN_HEX.toLowerCase()].join('-');
    const continuity = nonce(key.toLowerCase());
    const claimed = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_claim_exam_writer_lease',
      headers: { authorization: 'Bearer ' + bearer }, payload: { p_attempt_id: attempt, p_tab_id: 'sl5-test',
        p_device_id: device, p_continuity_nonce: continuity, p_expected_reset_count: 0 } });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().claimed).toBe(true);
    return { p_expected_reset_count: 0, p_continuity_nonce: continuity, p_writer_lease_epoch: claimed.json().writer_lease_epoch };
  }

  beforeAll(async () => {
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD;
    const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;
    expect(bootstrapPassword && migratorPassword && runtimePassword && maintenancePassword).toBeTruthy();

    createdDb = await createVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: bootstrapPassword! });
    await runStandaloneMigrations({
      host: dbHost,
      port: dbPort,
      database: createdDb.databaseName,
      bootstrapPassword: bootstrapPassword!,
      migratorPassword: migratorPassword!,
      runtimePassword: runtimePassword!,
      maintenancePassword: maintenancePassword!,
      migrationsDir: path.join(repoRoot, 'migrations'),
      standaloneMigrationsDir: path.join(serverRoot, 'db/standalone-migrations'),
      manifest: APPROVED_MIGRATION_MANIFEST,
      allowInitialBootstrap: true,
      clusterProvider: createdDb.clusterProvider,
      ...(createdDb.dockerCluster ? { dockerCluster: createdDb.dockerCluster } : {}),
      ...(createdDb.nativeCluster ? { nativeCluster: createdDb.nativeCluster } : {}),
      log: () => undefined,
    });

    mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mas-sl5-media-${RUN_HEX.toLowerCase()}-`));
    fs.chmodSync(mediaRoot, 0o750);
    const baseEnv = {
      ...process.env,
      NODE_ENV: 'test',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: '3102',
      MAS_DB_HOST: dbHost,
      MAS_DB_PORT: String(dbPort),
      MAS_DB_NAME: createdDb.databaseName,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: runtimePassword!,
      MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_BOOTSTRAP_SECRET: 'DISABLED',
      MAS_MEDIA_ROOT: mediaRoot,
    };
    streamEnv = validateEnv({ ...baseEnv, MAS_MEDIA_DELIVERY: 'node-stream' });
    xaccelEnv = validateEnv({ ...baseEnv, MAS_MEDIA_DELIVERY: 'x-accel-redirect' });
    store = new LocalMediaStore({ rootDir: mediaRoot, minFreeBytes: 0, maxConcurrentUploads: 4, reconcileGraceMs: 0 });
    await store.init();
    pool = createRuntimePool(streamEnv.db);
    migrator = new Client({ host: dbHost, port: dbPort, database: createdDb.databaseName, user: 'mas_migrator', password: migratorPassword! });
    await migrator.connect();
    const who = await migrator.query<{ c: string; s: string }>(`SELECT current_user::text AS c, session_user::text AS s;`);
    expect(who.rows[0]).toEqual({ c: 'mas_migrator', s: 'mas_migrator' });

    const staffHash = await hashPasswordArgon2id(PASS_STAFF);
    const stuHash = await hashPasswordArgon2id(PASS_STU);
    await migrator.query('BEGIN');
    try {
      const pRes = await migrator.query<{ period_id: string }>(
        `SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`
      );
      periodId = pRes.rows[0]!.period_id;
      const users: Array<[keyof typeof U, string, string]> = [
        ['ADM', 'ADMIN', 'OFFICIAL'],
        ['SIM', 'ADMIN', 'SIMULATION'],
        ['G_MTK', 'GURU', 'OFFICIAL'],
        ['G_MULTI', 'GURU', 'OFFICIAL'],
        ['G_BIO', 'GURU', 'OFFICIAL'],
        ['G_WILD', 'GURU', 'OFFICIAL'],
        ['G_REV', 'GURU', 'OFFICIAL'],
        ['DUAL', 'GURU', 'OFFICIAL'],
        ['PROC', 'PENGAWAS', 'OFFICIAL'],
        ['STU1', 'SISWA', 'OFFICIAL'],
        ['STU2', 'SISWA', 'OFFICIAL'],
        ['STU3', 'SISWA', 'OFFICIAL'],
      ];
      for (const [k, role, env] of users) {
        await migrator.query(
          `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env)
           VALUES ($1, $2, TRUE, jsonb_build_object('name', $3::text, 'username', $4::text), $5, 'argon2id', 1, $6);`,
          [U[k], `sl5.${k.toLowerCase()}.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `Sintetis ${k}`, `${LOWER}_${k.toLowerCase()}`, role === 'SISWA' ? stuHash : staffHash, env]
        );
        await migrator.query(
          `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, $2, $3, TRUE, FALSE);`,
          [U[k], role, ID(k)]
        );
      }
      await migrator.query(
        `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, kapasitas_status, status)
         VALUES ($1, $2, $3, $1, 'Ruang Fisik SL5', 36, 'ADMIN_VERIFIED', 'AKTIF');`,
        [PR, periodId, 300000 + (Number.parseInt(RUN_HEX, 16) % 600000)]
      );
      await migrator.query(
        `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
         VALUES ($1, $1, 'Ruang SL5-A', 18, $3, $4, 'A', 'AKTIF'), ($2, $2, 'Ruang SL5-B', 18, $3, $4, 'B', 'AKTIF');`,
        [R_A, R_B, PR, periodId]
      );
      await migrator.query(`UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;`, [R_A, R_B, PR]);
      const staff: Array<[keyof typeof U, boolean, boolean, string[]]> = [
        ['G_MTK', true, false, ['MTK']],
        ['G_MULTI', true, false, ['MTK', 'FIS']],
        ['G_BIO', true, false, ['BIO']],
        ['G_WILD', true, false, ['*']],
        ['G_REV', true, false, ['MTK']],
        ['DUAL', true, true, ['FIS']],
        ['PROC', false, true, []],
      ];
      for (const [k, teacher, proctor, mapel] of staff) {
        await migrator.query(
          `INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel)
           VALUES ($1, $2, $3, $4, 'AKTIF', 'ACTIVE', $5, $6, $7::text[]);`,
          [U[k], ID(k), `Staf ${k}`, `${LOWER}_${k.toLowerCase()}`, teacher, proctor, mapel]
        );
      }
      for (const k of ['STU1', 'STU2', 'STU3'] as const) {
        await migrator.query(
          `INSERT INTO public.students (auth_user_id, id_siswa, nis, nama, kelas, username, status, credential_state, stable_ruang_id, stable_physical_room_id)
           VALUES ($1, $2, $3, $4, 'X-SL5', $5, 'AKTIF', 'ACTIVE', $6, $7);`,
          [U[k], ID(k), `${P}-NIS-${k}`, `Siswa ${k}`, `${LOWER}_${k.toLowerCase()}`, R_A, PR]
        );
      }
      await migrator.query(
        `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
         VALUES ($1, $1, 'Sesi SL5',
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          120, $2, FALSE, 'AKTIF', $3);`,
        [SESI, SESI_TOKEN, periodId]
      );
      await migrator.query(
        `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade)
         VALUES ($1, 'MTK 1', 'MTK', 'SL5', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $5, 'X'),
                ($2, 'MTK 2', 'MTK', 'SL5', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $5, 'X'),
                ($3, 'FIS', 'FIS', 'SL5', 60, 'OFFICIAL', FALSE, 'AKTIF', $6, $5, 'X'),
                ($4, 'ARSIP', 'MTK', 'SL5', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $5, 'X');`,
        [PK.MTK1, PK.MTK2, PK.FIS, PK.ARCH, periodId, ID('G_MTK')]
      );
      await migrator.query(
        `UPDATE public.question_packages SET archived_previous_status = status, archived_at = now() WHERE paket_id = $1;`,
        [PK.ARCH]
      );
      const pk = await migrator.query<{ id: string; paket_id: string }>(`SELECT id, paket_id FROM public.question_packages WHERE paket_id = ANY($1::text[]);`, [Object.values(PK)]);
      const pkId = new Map(pk.rows.map((r) => [r.paket_id, r.id]));
      await migrator.query(
        `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
         ($1, $2, 'SOAL-1', 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF'),
         ($1, $2, 'SOAL-2', 2, 'PG', '<p>3 + 3 = ?</p>', '6', '7', '8', '9', 'A', 10, 'AKTIF'),
         ($1, $2, 'SOAL-3', 3, 'PGK', '<p>Bilangan genap?</p>', '2', '3', '4', '5', 'A,C', 10, 'AKTIF'),
         ($3, $4, 'SOAL-1', 1, 'PG', '<p>g = ?</p>', '9.8', '10', '11', '12', 'A', 10, 'AKTIF');`,
        [pkId.get(PK.MTK1), PK.MTK1, pkId.get(PK.FIS), PK.FIS]
      );
      await migrator.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES
         ($1, $4, $5, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10), ($2, $4, $6, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10), ($3, $4, $7, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10);`,
        [`${P}-PST1`, `${P}-PST2`, `${P}-PST3`, SESI, ID('STU1'), ID('STU2'), ID('STU3'), PK.MTK1, R_A, periodId]
      );
      await migrator.query(
        `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id)
         VALUES ($1, $2, $3, $4, 'AKTIF', $5);`,
        [`${P}-ASG`, SESI, ID('PROC'), R_A, periodId]
      );
      await migrator.query(
        `INSERT INTO public.school_settings (key, value, description) VALUES ('exam_media_storage_enabled', 'true', 'SL5 synthetic test')
         ON CONFLICT (key) DO UPDATE SET value = 'true';`
      );
      await migrator.query('COMMIT');
    } catch (err) {
      try {
        await migrator.query('ROLLBACK');
      } catch (rbErr) {
        console.warn(`SL5 fixture ROLLBACK failed after primary error: ${(rbErr as Error).message}`);
      }
      throw err;
    }
  }, 90_000);

  afterAll(async () => {
    const failures: string[] = [];
    if (pool && streamEnv && store) {
      const app = appFor();
      for (const [key, t] of tokens) {
        try {
          // Logout is idempotent (200); 401 only means the session already ended (revoked in-scenario / expired).
          const r = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${t}` } });
          if (r.statusCode !== 200 && r.statusCode !== 401) failures.push(`logout ${key} ${r.statusCode}`);
        } catch (err) {
          failures.push(`logout ${key} ${(err as Error).message}`);
        }
      }
      await app.close();
    }
    for (const [label, fn] of [
      ['migrator end', async () => migrator?.end()],
      ['pool end', async () => pool?.end()],
    ] as const) {
      try {
        await fn();
      } catch (err) {
        failures.push(`${label}: ${(err as Error).message}`);
      }
    }
    if (createdDb) {
      try {
        await dropVerifiedDisposableTestDatabase({
          host: dbHost,
          port: dbPort,
          bootstrapPassword: process.env.MAS_PG_BOOTSTRAP_PASSWORD ?? '',
          databaseName: createdDb.databaseName,
          clusterProvider: createdDb.clusterProvider,
          ...(createdDb.dockerCluster ? { dockerCluster: createdDb.dockerCluster } : {}),
          ...(createdDb.nativeCluster ? { nativeCluster: createdDb.nativeCluster } : {}),
        });
      } catch (err) {
        failures.push(`drop disposable DB: ${(err as Error).message}`);
      }
    }
    if (mediaRoot && mediaRoot.startsWith(os.tmpdir()) && path.basename(mediaRoot).startsWith('mas-sl5-media-')) {
      try {
        fs.rmSync(mediaRoot, { recursive: true, force: true });
      } catch (err) {
        failures.push(`synthetic media root cleanup: ${(err as Error).message}`);
      }
    }
    if (failures.length > 0) throw new Error(`SL5 PG suite cleanup failed: ${failures.join(' | ')}`);
  }, 60_000);

  it('SL5-PG-01: subject-scoped media management (Admin all subjects, Guru assigned subjects only), ACX, idempotency, dedupe, concurrency, revocation and env isolation', async () => {
    const app = appFor();
    try {
      const adm = await tok('ADM');
      const gMtk = await tok('G_MTK');
      const gMulti = await tok('G_MULTI');
      const gBio = await tok('G_BIO');
      const gWild = await tok('G_WILD');
      const gRev = await tok('G_REV');
      const dual = await tok('DUAL');
      const proc = await tok('PROC');
      const up = (tok: string, idem: string, paket: string, soal: string, bytes: Buffer, headers?: Record<string, string>) =>
        app.inject({ method: 'POST', url: '/functions/exam-media-guard', headers: headers ?? acxHeaders(tok, `${P}-${idem}`), payload: uploadPayload(paket, soal, bytes) });

      // ACX: confirmation and idempotency key are mandatory (428) — no mutation side effects
      const noConfirm = await up(gMtk, 'x', PK.MTK1, 'SOAL-1', png('nc'), { authorization: `Bearer ${gMtk}`, 'idempotency-key': `${P}-nc` });
      expect(noConfirm.statusCode).toBe(428);
      expect(noConfirm.json().code).toBe('CONFIRMATION_REQUIRED');
      const noIdem = await up(gMtk, 'x', PK.MTK1, 'SOAL-1', png('ni'), { authorization: `Bearer ${gMtk}`, 'x-action-confirmed': 'true' });
      expect(noIdem.statusCode).toBe(428);
      expect(noIdem.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const admFis = await up(adm, 'adm-fis', PK.FIS, 'SOAL-1', png('adm-fis'));
      expect(admFis.statusCode).toBe(201);
      const mtk1 = await up(gMtk, 'mtk1', PK.MTK1, 'SOAL-1', png('mtk1'));
      expect(mtk1.statusCode).toBe(201);
      const mtk2 = await up(gMtk, 'mtk2', PK.MTK2, 'SOAL-1', png('mtk2'));
      expect(mtk2.statusCode, 'cross-package within assigned subject').toBe(201);
      expect((await up(gMtk, 'mtk-fis', PK.FIS, 'SOAL-1', png('mtk-fis'))).json().code).toBe('MEDIA_SUBJECT_FORBIDDEN');
      expect((await up(gMulti, 'multi-fis', PK.FIS, 'SOAL-1', png('multi-fis'))).statusCode).toBe(201);
      expect((await up(gMulti, 'multi-mtk', PK.MTK1, 'SOAL-2', png('multi-mtk'))).statusCode).toBe(201);
      expect((await up(gBio, 'bio-mtk', PK.MTK1, 'SOAL-1', png('bio'))).statusCode).toBe(403);
      expect((await up(gWild, 'wild', PK.MTK1, 'SOAL-1', png('wild'))).json().code).toBe('MEDIA_SUBJECT_FORBIDDEN');
      expect((await up(proc, 'proc', PK.MTK1, 'SOAL-1', png('proc'))).json().code).toBe('MEDIA_SUBJECT_FORBIDDEN');
      expect((await up(dual, 'dual-fis', PK.FIS, 'SOAL-1', png('dual-fis'))).statusCode, 'dual GURU/PENGAWAS keeps subject rights').toBe(201);
      expect((await up(dual, 'dual-mtk', PK.MTK1, 'SOAL-1', png('dual-mtk'))).statusCode).toBe(403);
      expect((await up(gMtk, 'arch', PK.ARCH, 'SOAL-1', png('arch'))).json().code).toBe('MEDIA_SUBJECT_UNRESOLVED');
      expect((await up(gMtk, 'forged', `${P}-NOPE`, 'SOAL-1', png('forged'))).json().code).toBe('MEDIA_SUBJECT_UNRESOLVED');
      expect((await up(gMtk, 'badseg', '../etc', 'SOAL-1', png('badseg'))).statusCode).toBe(400);

      // Idempotent retry (same key) replays; new key with identical bytes deduplicates to the same object
      const replay = await up(gMtk, 'mtk1', PK.MTK1, 'SOAL-1', png('mtk1'));
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ idempotentReplay: true, key: mtk1.json().key });
      const dedupe = await up(gMtk, 'mtk1-again', PK.MTK1, 'SOAL-1', png('mtk1'));
      expect(dedupe.json()).toMatchObject({ deduplicated: true, key: mtk1.json().key });

      // Concurrent identical uploads with different idempotency keys: exactly one object + one registry row
      const conc = png('concurrent');
      const [c1, c2] = await Promise.all([up(gMtk, 'conc-a', PK.MTK1, 'SOAL-3', conc), up(gMtk, 'conc-b', PK.MTK1, 'SOAL-3', conc)]);
      expect([c1.statusCode, c2.statusCode].sort()).toEqual([200, 201]);
      expect(c1.json().key).toBe(c2.json().key);
      const concRows = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_media_assets WHERE paket_id = $1 AND id_soal = 'SOAL-3' AND sha256_hex = $2;`, [PK.MTK1, sha(conc)]);
      expect(concRows.rows[0]!.n).toBe(1);
      expect(fs.readFileSync(store!.livePath(String(c1.json().key)))).toEqual(conc);

      // Revoked teaching assignment takes effect immediately (committed privileged fixture change)
      expect((await up(gRev, 'rev-before', PK.MTK1, 'SOAL-1', png('rev-before'))).statusCode).toBe(201);
      await migrator!.query(`UPDATE public.proctors SET assigned_mapel = '{}'::text[] WHERE id_pengawas = $1;`, [ID('G_REV')]);
      expect((await up(gRev, 'rev-after', PK.MTK1, 'SOAL-1', png('rev-after'))).json().code).toBe('MEDIA_SUBJECT_FORBIDDEN');

      // Restricted DB probes (F29 model): the SAME subject capability is enforced by SQL/RLS, not only by the route
      const capSql = `SELECT public.can_manage_exam_content_for_package($1) AS a, public.can_manage_exam_content_for_package($2) AS b,
                             public.can_manage_exam_content_for_package($3) AS c;`;
      const capCases: Array<[keyof typeof U, string, { a: boolean; b: boolean; c: boolean }]> = [
        ['ADM', 'ADMIN', { a: true, b: true, c: false }],
        ['G_MTK', 'GURU', { a: true, b: false, c: false }],
        ['G_MULTI', 'GURU', { a: true, b: true, c: false }],
        ['G_WILD', 'GURU', { a: false, b: false, c: false }],
        ['G_REV', 'GURU', { a: false, b: false, c: false }],
        ['DUAL', 'GURU', { a: false, b: true, c: false }],
        ['PROC', 'PENGAWAS', { a: false, b: false, c: false }],
      ];
      for (const [k, role, expected] of capCases) {
        await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U[k], role, 'OFFICIAL'), async (c) => {
          const r = await c.query<{ a: boolean; b: boolean; c: boolean }>(capSql, [PK.MTK2, PK.FIS, PK.ARCH]);
          expect(r.rows[0], `capability ${k}`).toEqual(expected);
        });
      }
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.G_MTK, 'GURU', 'OFFICIAL'), async (c) => {
        await expectSqlStateInSavepoint(
          c,
          'sp_rls_cross_subject',
          `INSERT INTO public.exam_media_assets (bucket, object_key, paket_id, id_soal, mime_type, size_bytes, sha256_hex)
           VALUES ('exam-media', $1, $2, 'SOAL-1', 'image/png', 10, $3);`,
          [`packages/${PK.FIS}/SOAL-1/${crypto.randomUUID()}-rls.png`, PK.FIS, 'b'.repeat(64)],
          '42501'
        );
      });

      // Students have no media-management privileges; simulation sessions are isolated from official media
      const stu1 = await tok('STU1');
      expect((await up(stu1, 'stu', PK.MTK1, 'SOAL-1', png('stu'))).json().code).toBe('FORBIDDEN_ROLE');
      const sim = await tok('SIM');
      const simUp = await up(sim, 'sim', PK.MTK1, 'SOAL-1', png('sim'));
      expect(simUp.statusCode).toBe(403);
      expect(simUp.json().code).toBe('ENV_SCOPE_MISMATCH');
      const simGet = await app.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(String(mtk1.json().key))}`, headers: { authorization: `Bearer ${sim}` } });
      expect(simGet.statusCode).toBe(403);

      // Truthful per-individual ACX audit (subject recorded, confirmed explicitly)
      const audit = await migrator!.query<{ actor_role: string; confirmed_explicitly: boolean; subj: string | null; ec: string }>(
        `SELECT actor_role, confirmed_explicitly, response_summary->>'subject_mapel' AS subj, continuity_state_at_exec AS ec
           FROM public.operational_action_audit WHERE actor_user_id = $1::uuid AND action_name = 'MEDIA_UPLOAD' ORDER BY created_at;`,
        [U.G_MTK]
      );
      expect(audit.rows.length).toBeGreaterThanOrEqual(3);
      expect(audit.rows.every((r) => r.actor_role === 'GURU' && r.confirmed_explicitly === true)).toBe(true);
      // The synthetic session is open (inside its window): the real continuity state is recorded, never a default.
      expect(audit.rows.every((r) => r.ec === 'ACTIVE')).toBe(true);
      expect(audit.rows.some((r) => r.subj === 'MTK')).toBe(true);

      shared.KEY_MTK1 = String(mtk1.json().key);
      shared.KEY_MTK2 = String(mtk2.json().key);
      shared.KEY_FIS = String(admFis.json().key);
      shared.SHA_MTK1 = sha(png('mtk1'));
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-02: per-request media authorization (zero positive cache), X-Accel-Redirect delivery and immediate denial after block, termination and logout', async () => {
    const app = appFor('stream');
    const xapp = appFor('xaccel');
    try {
      const keyMtk = shared.KEY_MTK1!;
      const stu1 = await tok('STU1');
      const stu2 = await tok('STU2');
      const proc = await tok('PROC');
      const get = (a: App, tok: string, key: string) =>
        a.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(key)}`, headers: { authorization: `Bearer ${tok}` } });

      expect((await get(app, stu1, keyMtk)).statusCode, 'no active attempt yet').toBe(403);
      const start = (tok: string, nonce: string) =>
        app.inject({ method: 'POST', url: '/api/database/rpc/rpc_start_official_exam', headers: { authorization: `Bearer ${tok}` }, payload: { p_sesi_id: SESI, p_paket_id: PK.MTK1, p_session_token: SESI_TOKEN, p_continuity_nonce: nonce } });
      const s1 = await start(stu1, nonce('stu1'));
      expect(s1.statusCode).toBe(200);
      const att1 = String((s1.json().attempt as { id?: string } | undefined)?.id ?? s1.json().attempt_id);

      const ok = await get(app, stu1, keyMtk);
      expect(ok.statusCode).toBe(200);
      expect(ok.headers['content-type']).toContain('image/png');
      expect(ok.headers['x-mas-media-auth']).toBe('PER-REQUEST');
      expect(Buffer.from(ok.rawPayload)).toEqual(png('mtk1'));
      expect((await get(app, stu1, shared.KEY_FIS!)).statusCode, 'other package').toBe(403);
      expect((await get(app, proc, keyMtk)).statusCode, 'assigned room proctor').toBe(200);

      const xa = await get(xapp, stu1, keyMtk);
      expect(xa.statusCode).toBe(200);
      expect(xa.headers['x-accel-redirect']).toBe(`/_mas_internal_media/exam-media/${keyMtk}`);
      expect(xa.rawPayload.length).toBe(0);

      // Registry row without bytes -> 404 (never 403/500); unregistered key -> 403
      const orphanKey = `packages/${PK.MTK1}/SOAL-2/${crypto.randomUUID()}-hilang.png`;
      await migrator!.query(
        `INSERT INTO public.exam_media_assets (bucket, object_key, paket_id, id_soal, mime_type, size_bytes, sha256_hex) VALUES ('exam-media', $1, $2, 'SOAL-2', 'image/png', 10, $3);`,
        [orphanKey, PK.MTK1, 'a'.repeat(64)]
      );
      expect((await get(app, stu1, orphanKey)).statusCode).toBe(404);

      // Restricted DB probes: a real SIMULATION session is rejected by the env guard (not by a missing grant)
      const simClaims = await activeClaims(migrator!, U.SIM, 'ADMIN', 'SIMULATION');
      await withRestrictedRollbackTx(pool!, simClaims, async (c) => {
        await expectSqlStateInSavepoint(c, 'sp_sim', `SELECT public.rpc_sl5_authorize_exam_media_object($1);`, [keyMtk], '42501', 'Sesi simulasi dilarang');
      });
      const stuClaims = await activeClaims(migrator!, U.STU1, 'SISWA', 'OFFICIAL');
      await withRestrictedRollbackTx(pool!, stuClaims, async (c) => {
        const r = await c.query<{ res: Record<string, unknown> }>(`SELECT public.rpc_sl5_authorize_exam_media_object($1) AS res;`, [keyMtk]);
        expect(r.rows[0]!.res).toMatchObject({ allowed: true, sha256_hex: shared.SHA_MTK1 });
        expect(Object.keys(r.rows[0]!.res)).not.toContain('kunci_jawaban');
      });

      // Attempt blocked -> denied on the very next request
      expect((await app.inject({ method: 'POST', url: '/api/exam/integrity/events', headers: { authorization: `Bearer ${stu1}` }, payload: { attempt_id: att1, expected_reset_count: 0, event_uuid: crypto.randomUUID(), event_category: 'VIOLATION_SIGNAL', signal_code: 'TAB_SWITCH_DETECTED', client_type: 'WEB_BROWSER', signals: { visibility_hidden_ms: 4200 } } })).statusCode).toBe(200);
      const incident = (await migrator!.query<{ id: string; wait_ms: number }>(
        "SELECT id, GREATEST(0, ceil(EXTRACT(EPOCH FROM (release_margin_until-clock_timestamp()))*1000))::int AS wait_ms FROM public.exam_violation_incidents WHERE attempt_id=$1 AND status='PENDING'",
        [att1],
      )).rows[0];
      expect(incident).toBeDefined();
      expect(incident!.wait_ms).toBeLessThan(40_000);
      await new Promise((resolve) => setTimeout(resolve, incident!.wait_ms + 40));
      expect((await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_finalize_violation_grace', headers: { authorization: `Bearer ${stu1}` }, payload: { p_attempt_id: att1, p_reason: 'TAB_SWITCH_DETECTED', p_final_answers: [], p_expected_reset_count: 0, p_continuity_nonce: nonce('stu1'), p_incident_id: incident!.id } })).statusCode).toBe(200);
      expect((await get(app, stu1, keyMtk)).statusCode).toBe(403);
      // Session revoked (logout) -> 401 on the next request
      expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${stu1}` } })).statusCode).toBe(200);
      expect((await get(app, stu1, keyMtk)).statusCode).toBe(401);

      // Attempt terminated (submitted) -> denied; STU2 keeps a saved answer 'B' on SOAL-1 for LCR review checks
      const s2 = await start(stu2, nonce('stu2'));
      expect(s2.statusCode).toBe(200);
      const att2 = String((s2.json().attempt as { id?: string } | undefined)?.id ?? s2.json().attempt_id);
      expect((await get(app, stu2, keyMtk)).statusCode).toBe(200);
      const owner2 = await writer(app, 'STU2', stu2, att2);
      const save = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_save_answer_batch', headers: { authorization: 'Bearer ' + stu2 }, payload: { p_attempt_id: att2, ...owner2, p_operation_id: crypto.randomUUID(), p_answers: [{ id_soal: 'SOAL-1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 1, source: 'CLIENT_AUTOSAVE' }] } });
      expect(save.statusCode).toBe(200);
      expect(save.json().saved).toBe(true);
      const submitted = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_submit_exam_attempt',
        headers: { authorization: 'Bearer ' + stu2 }, payload: { p_attempt_id: att2, p_final_answers: [], p_status: 'SELESAI',
          ...owner2, p_operation_id: crypto.randomUUID() } });
      expect(submitted.statusCode).toBe(200);
      expect(submitted.json().submitted).toBe(true);
      expect((await get(app, stu2, keyMtk)).statusCode).toBe(403);
      shared.ATT2 = att2;
    } finally {
      await app.close();
      await xapp.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-03: CF-05 — lost COMMIT response and connection loss before COMMIT are never deleted and reconcile conservatively', async () => {
    const fault: { mode: 'LOST_AFTER_COMMIT' | 'LOST_BEFORE_COMMIT' | null } = { mode: null };
    const basePool = pool!;
    const faultPool: AuthDbPool = {
      connect: async () => {
        const real = await basePool.connect();
        let sawRegister = false;
        return new Proxy(real, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return async (q: unknown, v?: unknown[]) => {
                const text = typeof q === 'string' ? q : (q as { text?: string } | null)?.text;
                if (typeof text === 'string' && text.includes('rpc_sl5_register_exam_media_asset')) sawRegister = true;
                if (text === 'COMMIT' && sawRegister && fault.mode) {
                  const mode = fault.mode;
                  fault.mode = null;
                  if (mode === 'LOST_AFTER_COMMIT') {
                    await target.query('COMMIT');
                  } else {
                    (target as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
                  }
                  throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
                }
                return target.query(q as string, v);
              };
            }
            const val = Reflect.get(target, prop, receiver) as unknown;
            return typeof val === 'function' ? (val as (...a: unknown[]) => unknown).bind(target) : val;
          },
        }) as unknown as Awaited<ReturnType<AuthDbPool['connect']>>;
      },
    };
    const app = appFor('stream');
    const fapp = buildApp({ config: streamEnv!, pool: faultPool as never, logger: false, mediaStore: store!, realtime: { notifications: false } });
    try {
      const adm = await tok('ADM');
      const upload = (a: App, idem: string, bytes: Buffer) =>
        a.inject({ method: 'POST', url: '/functions/exam-media-guard', headers: acxHeaders(adm, idem), payload: uploadPayload(PK.MTK2, 'SOAL-9', bytes) });

      // (a) COMMIT executed by PostgreSQL but the response is lost -> 503 ambiguous, object kept, journal recorded
      fault.mode = 'LOST_AFTER_COMMIT';
      const bytesA = png('lost-after');
      const a1 = await upload(fapp, `${P}-cf05-a`, bytesA);
      expect(a1.statusCode).toBe(503);
      expect(a1.json().code).toBe('MEDIA_COMMIT_OUTCOME_UNKNOWN');
      const rowA = await migrator!.query<{ object_key: string }>(`SELECT object_key FROM public.exam_media_assets WHERE sha256_hex = $1;`, [sha(bytesA)]);
      expect(rowA.rows).toHaveLength(1);
      expect(fs.readFileSync(store!.livePath(rowA.rows[0]!.object_key))).toEqual(bytesA);
      expect((await store!.listJournal()).entries.some((e) => e.state === 'UPLOAD_COMMIT_AMBIGUOUS' && e.objectKey === rowA.rows[0]!.object_key)).toBe(true);
      // Same Idempotency-Key retry is answered from the committed idempotency record (no duplicate object)
      const a2 = await upload(app, `${P}-cf05-a`, bytesA);
      expect(a2.json()).toMatchObject({ idempotentReplay: true, key: rowA.rows[0]!.object_key });

      // (b) Connection lost BEFORE COMMIT reached the server -> server rolled back; object kept until reconciliation
      fault.mode = 'LOST_BEFORE_COMMIT';
      const bytesB = png('lost-before');
      const b1 = await upload(fapp, `${P}-cf05-b`, bytesB);
      expect(b1.statusCode).toBe(503);
      expect(b1.json().code).toBe('MEDIA_COMMIT_OUTCOME_UNKNOWN');
      const rowB = await migrator!.query(`SELECT 1 FROM public.exam_media_assets WHERE sha256_hex = $1;`, [sha(bytesB)]);
      expect(rowB.rows).toHaveLength(0);
      const ambB = (await store!.listJournal()).entries.find((e) => e.sha256Hex === sha(bytesB));
      expect(ambB?.state).toBe('UPLOAD_COMMIT_AMBIGUOUS');
      expect(fs.readFileSync(store!.livePath(ambB!.objectKey))).toEqual(bytesB);

      const held = await app.inject({ method: 'POST', url: '/api/media/reconcile',
        headers: acxHeaders(adm, P + '-reconcile-active'), payload: {} });
      expect(held.statusCode).toBe(409);
      expect(fs.readFileSync(store!.livePath(rowA.rows[0]!.object_key))).toEqual(bytesA);
      expect(fs.readFileSync(store!.livePath(ambB!.objectKey))).toEqual(bytesB);
      verifyReconciled = async (postExamApp, adminToken) => {
        // Admin reconciliation (ACX): committed one resolved in place, uncommitted one QUARANTINED (bytes preserved)
        const rec = await postExamApp.inject({ method: 'POST', url: '/api/media/reconcile', headers: acxHeaders(adminToken, P + '-reconcile-idle'), payload: {} });
        expect(rec.statusCode).toBe(200);
        expect(rec.json()).toMatchObject({ resolvedCommitted: 1, resolvedNotCommittedQuarantined: 1 });
        expect(fs.readFileSync(store!.livePath(rowA.rows[0]!.object_key))).toEqual(bytesA);
        expect(fs.existsSync(store!.livePath(ambB!.objectKey))).toBe(false);
        expect(fs.readFileSync(path.join(fs.realpathSync.native(mediaRoot), 'quarantine', ambB!.intentId, path.basename(ambB!.objectKey)))).toEqual(bytesB);
        expect((await store!.listJournal()).entries).toEqual([]);
        const getA = await postExamApp.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(rowA.rows[0]!.object_key)}`, headers: { authorization: 'Bearer ' + adminToken } });
        expect(getA.statusCode).toBe(200);
      };
    } finally {
      await app.close();
      await fapp.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-04: LCR during an active exam — read-only preview, ACX+reauth, optimistic concurrency, preserved answers, neutral targeted notices for every material revision and acknowledgement', async () => {
    const app = appFor('stream');
    try {
      const gMtk = await tok('G_MTK');
      const adm = await tok('ADM');
      const gBio = await tok('G_BIO');
      const proc = await tok('PROC');
      const stu3 = await tok('STU3');
      const s3 = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_start_official_exam', headers: { authorization: `Bearer ${stu3}` }, payload: { p_sesi_id: SESI, p_paket_id: PK.MTK1, p_session_token: SESI_TOKEN, p_continuity_nonce: nonce('stu3') } });
      expect(s3.statusCode).toBe(200);
      const att3 = String((s3.json().attempt as { id?: string } | undefined)?.id ?? s3.json().attempt_id);
      shared.ATT3 = att3;
      const owner3 = await writer(app, 'STU3', stu3, att3);
      const saved3 = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_save_answer_batch', headers: { authorization: 'Bearer ' + stu3 },
        payload: { p_attempt_id: att3, ...owner3, p_operation_id: crypto.randomUUID(), p_answers: [{ id_soal: 'SOAL-1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: 3, source: 'CLIENT_AUTOSAVE' }] } });
      expect(saved3.statusCode).toBe(200);
      expect(saved3.json().saved).toBe(true);
      const before = await migrator!.query<{ deadline: string; status: string }>(`SELECT deadline_at::text AS deadline, status FROM public.exam_attempts WHERE id = $1::uuid;`, [att3]);
      // Every IN_PROGRESS attempt of the package (incl. the violation-blocked STU1 attempt) is a notice target.
      const inProg = (
        await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_attempts WHERE paket_id = $1 AND status = 'IN_PROGRESS';`, [PK.MTK1])
      ).rows[0]!.n;
      expect(inProg).toBeGreaterThanOrEqual(1);

      const state = await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${gMtk}` } });
      expect(state.statusCode).toBe(200);
      expect(state.json()).toMatchObject({ exam_active: true, revision_no: 0 });
      const sha0 = String(state.json().content_sha256);
      expect((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${gBio}` } })).json().code).toBe('LCR_SUBJECT_FORBIDDEN');
      expect((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${proc}` } })).json().code).toBe('LCR_SUBJECT_FORBIDDEN');
      expect((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${stu3}` } })).json().code).toBe('FORBIDDEN_ROLE');

      // Option text change without declared semantics is rejected; preview is read-only (no side effects)
      const changes = { opsi_b: '4 (empat)' };
      expect((await app.inject({ method: 'POST', url: '/api/lcr/questions/preview', headers: { authorization: `Bearer ${gMtk}` }, payload: { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: sha0, changes } })).json().code).toBe('LCR_OPTION_SEMANTICS_REQUIRED');
      const preview = await app.inject({ method: 'POST', url: '/api/lcr/questions/preview', headers: { authorization: `Bearer ${gMtk}` }, payload: { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: sha0, changes, option_semantics: { B: 'MEANING_CHANGED' } } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ estimate: true, exam_active: true, change_kind: 'VISIBLE_CONTENT', estimated_in_progress_answers_to_review: 1, estimated_finalized_answers_to_review: 1, results_modified: false });
      const revCount = async () => (await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.question_revisions WHERE paket_id = $1;`, [PK.MTK1])).rows[0]!.n;
      expect(await revCount()).toBe(0);

      // Commit requires confirmation + idempotency + reauth; cancelled/unconfirmed attempts never mutate
      const reviseBody = { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: sha0, changes, option_semantics: { B: 'MEANING_CHANGED' }, reason: 'Opsi B salah ketik saat ujian berjalan' };
      expect((await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: { authorization: `Bearer ${gMtk}`, 'idempotency-key': `${P}-lcr-0` }, payload: reviseBody })).json().code).toBe('CONFIRMATION_REQUIRED');
      expect(await revCount()).toBe(0);
      const rev1 = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-1`, PASS_STAFF), payload: reviseBody });
      expect(rev1.statusCode).toBe(200);
      expect(rev1.json()).toMatchObject({ ok: true, revision_no: 1, change_kind: 'VISIBLE_CONTENT', student_notices_created: inProg, answers_flagged_for_review: 2, reassessment_status: 'OWNER_POLICY_DECISION_REQUIRED', answers_preserved: true, results_modified: false, timers_modified: false });
      const revisionId = String(rev1.json().revision_id);
      const replay = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-1`, PASS_STAFF), payload: reviseBody });
      expect(replay.json()).toMatchObject({ idempotentReplay: true, revision_id: revisionId });
      expect(await revCount()).toBe(1);
      const stale = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-stale`, PASS_STAFF), payload: { ...reviseBody, changes: { opsi_b: 'empat' } } });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('LCR_REVISION_CONFLICT');

      // Answers, timers, attempt status and SAS are untouched
      const ans = await migrator!.query<{ a: string; r: number }>(`SELECT legacy_answer AS a, revision AS r FROM public.exam_answers WHERE attempt_id = $1::uuid AND id_soal = 'SOAL-1';`, [att3]);
      expect(ans.rows[0]).toEqual({ a: 'B', r: 3 });
      const after = await migrator!.query<{ deadline: string; status: string }>(`SELECT deadline_at::text AS deadline, status FROM public.exam_attempts WHERE id = $1::uuid;`, [att3]);
      expect(after.rows[0]).toEqual(before.rows[0]);
      await activeClaims(migrator!, U.STU3, 'SISWA', 'OFFICIAL');
      const reviews = await migrator!.query<{ reason: string; preserved: string }>(`SELECT review_reason AS reason, preserved_legacy_answer AS preserved FROM public.question_revision_answer_reviews WHERE revision_id = $1::uuid ORDER BY attempt_status_at_commit;`, [revisionId]);
      expect(reviews.rows.map((r) => r.preserved)).toEqual(['B', 'B']);

      // Concurrent revisions with the same expected token: exactly one wins
      const sha1 = String((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${adm}` } })).json().content_sha256);
      const concBody = (txt: string) => ({ paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: sha1, changes: { pertanyaan_html: txt }, reason: 'Perbaikan redaksi' });
      const [k1, k2] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(adm, `${P}-lcr-c1`, PASS_STAFF), payload: concBody('<p>2 + 2 sama dengan?</p>') }),
        app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-c2`, PASS_STAFF), payload: concBody('<p>Hasil 2 + 2?</p>') }),
      ]);
      expect([k1.statusCode, k2.statusCode].sort()).toEqual([200, 409]);

      // F30 (supersedes the SL5 key-only isolation assertion): an answer-key-only correction ALSO creates exactly one
      // NEUTRAL notice per affected IN_PROGRESS attempt; the kind of change is never disclosed to students.
      const shaQ2 = String((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-2`, headers: { authorization: `Bearer ${gMtk}` } })).json().content_sha256);
      const q2Before = await migrator!.query<{ ts: string }>(`SELECT updated_at::text AS ts FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-2';`, [PK.MTK1]);
      const keyOnly = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-key`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-2', expected_content_sha256: shaQ2, changes: { kunci_jawaban: 'C' }, reason: 'Kunci salah' } });
      expect(keyOnly.json()).toMatchObject({ change_kind: 'ANSWER_KEY_ONLY', student_notices_created: inProg });
      // Student-visible metadata carries no kind-specific signal: updated_at is preserved for every LCR revision kind.
      const q2After = await migrator!.query<{ ts: string; kunci: string }>(`SELECT updated_at::text AS ts, kunci_jawaban AS kunci FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-2';`, [PK.MTK1]);
      expect(q2After.rows[0]).toEqual({ ts: q2Before.rows[0]!.ts, kunci: 'C' });
      const keyOnlyRevisionId = String(keyOnly.json().revision_id);
      shared.KEY_ONLY_REVISION = keyOnlyRevisionId;
      expect(Number(keyOnly.json().staff_events_created)).toBeGreaterThanOrEqual(1);
      const keyEvents = await migrator!.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM public.realtime_event_outbox WHERE event_name = 'question_revised' AND payload->>'id_soal' = 'SOAL-2';`
      );
      expect(keyEvents.rows).toHaveLength(inProg);
      for (const ev of keyEvents.rows) {
        expect(Object.keys(ev.payload).sort()).toEqual(['answers_preserved', 'body', 'display_number', 'id_soal', 'notice_id', 'title']);
        expect(ev.payload.title).toBe('Pembaruan soal');
        expect(ev.payload.body).toBe(`Terdapat pembaruan pada soal nomor ${String(ev.payload.display_number)}. Jawaban Anda tetap tersimpan.`);
      }
      const staffEv = await migrator!.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM public.realtime_event_outbox WHERE event_name = 'question_revised_staff' AND payload->>'revision_id' = $1;`,
        [keyOnlyRevisionId]
      );
      expect(staffEv.rows.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(staffEv.rows)).not.toMatch(/change_kind|ANSWER_KEY_ONLY|kunci/);
      const stuQ = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_get_attempt_questions', headers: { authorization: `Bearer ${stu3}` }, payload: { p_attempt_id: att3 } });
      expect(stuQ.statusCode).toBe(200);
      expect(JSON.stringify(stuQ.json())).not.toContain('kunci_jawaban');

      // Invalid revision (bad key / cross-package media) rolls back completely -> no revision, no broadcast
      const outboxBefore = (await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.realtime_event_outbox;`)).rows[0]!.n;
      const shaQ1 = String((await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-1`, headers: { authorization: `Bearer ${gMtk}` } })).json().content_sha256);
      expect((await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-bad`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: shaQ1, changes: { kunci_jawaban: 'Z' }, reason: 'x x x' } })).json().code).toBe('LCR_ANSWER_KEY_INVALID');
      expect((await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-media-x`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: shaQ1, changes: { media_keys: [shared.KEY_FIS!] }, reason: 'gambar' } })).json().code).toBe('LCR_MEDIA_REFERENCE_INVALID');
      expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.realtime_event_outbox;`)).rows[0]!.n).toBe(outboxBefore);

      // Live image replacement: the previous image stays registered and protected by revision history
      const replace = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-img`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-1', expected_content_sha256: shaQ1, changes: { media_keys: [shared.KEY_MTK1!], pertanyaan_html: `<p>2 + 2 = ?</p><img data-media-key="${shared.KEY_MTK1!}">` }, reason: 'Gambar soal tertukar' } });
      expect(replace.json()).toMatchObject({ change_kind: 'VISIBLE_CONTENT', student_notices_created: inProg });
      const stored = await migrator!.query<{ media_keys: string[]; kunci: string }>(`SELECT media_keys, kunci_jawaban AS kunci FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-1';`, [PK.MTK1]);
      expect(stored.rows[0]).toEqual({ media_keys: [shared.KEY_MTK1!], kunci: 'B' });

      // Direct (untracked) REST edits of a package under examination stay blocked by the historical Bank Soal lock
      // (unchanged 403/42501 contract); LCR is the only correction path while attempts are IN_PROGRESS.
      const restPatch = await app.inject({ method: 'PATCH', url: `/api/database/records/questions?paket_id=eq.${PK.MTK1}&id_soal=eq.SOAL-3`, headers: acxHeaders(adm, `${P}-rest-patch`), payload: { pertanyaan_html: '<p>edit</p>' } });
      expect(restPatch.statusCode).toBe(403);
      expect(restPatch.json().code).toBe('42501');
      const soal3 = await migrator!.query<{ html: string }>(`SELECT pertanyaan_html AS html FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-3';`, [PK.MTK1]);
      expect(soal3.rows[0]!.html).toBe('<p>Bilangan genap?</p>');

      // Student notices use each student's displayed number; retrieval and acknowledgement are tracked separately
      const qs = (stuQ.json().questions as Array<{ id_soal: string }>).map((q) => q.id_soal);
      const notices = await app.inject({ method: 'GET', url: `/api/lcr/attempts/${att3}/notices`, headers: { authorization: `Bearer ${stu3}` } });
      expect(notices.statusCode).toBe(200);
      const list = notices.json().notices as Array<{ notice_id: string; id_soal: string; display_number: number; acknowledged: boolean }>;
      expect(list.length).toBeGreaterThanOrEqual(2);
      for (const n of list) expect(n.display_number).toBe(qs.indexOf(n.id_soal) + 1);
      expect(JSON.stringify(notices.json())).not.toMatch(/kunci|answer_key|change_kind|changed_parts|visible_parts|revision_no|content_sha/i);
      for (const n of list) expect((n as unknown as { title: string }).title).toBe('Pembaruan soal');
      const ack = await app.inject({ method: 'POST', url: `/api/lcr/notices/${list[0]!.notice_id}/acknowledge`, headers: { authorization: `Bearer ${stu3}` } });
      expect(ack.json()).toMatchObject({ acknowledged: true, idempotent_replay: false });
      expect((await app.inject({ method: 'POST', url: `/api/lcr/notices/${list[0]!.notice_id}/acknowledge`, headers: { authorization: `Bearer ${stu3}` } })).json()).toMatchObject({ idempotent_replay: true });
      const delivery = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${revisionId}/delivery`, headers: { authorization: `Bearer ${gMtk}` } });
      expect(delivery.json().totals).toMatchObject({ notices: inProg, retrieved_by_client: 1, acknowledged_by_student: 1 });
      const procDelivery = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${revisionId}/delivery`, headers: { authorization: `Bearer ${proc}` } });
      expect(procDelivery.json()).toMatchObject({ scope: 'PROCTOR_ASSIGNED_ROOMS' });
      expect((procDelivery.json().rows as unknown[]).length).toBe(inProg);
      // F30: proctors monitor delivery of EVERY revision in their rooms, but only neutrally (no revision kind);
      // subject staff and Admin keep the staff-only detail.
      const procKeyOnly = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${keyOnlyRevisionId}/delivery`, headers: { authorization: `Bearer ${proc}` } });
      expect(procKeyOnly.statusCode).toBe(200);
      expect(procKeyOnly.json()).toMatchObject({ scope: 'PROCTOR_ASSIGNED_ROOMS' });
      expect(procKeyOnly.json()).not.toHaveProperty('change_kind');
      expect((procKeyOnly.json().rows as unknown[]).length).toBe(inProg);
      const subjKeyOnly = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${keyOnlyRevisionId}/delivery`, headers: { authorization: `Bearer ${gMtk}` } });
      expect(subjKeyOnly.json()).toMatchObject({ scope: 'SUBJECT_OR_ADMIN', change_kind: 'ANSWER_KEY_ONLY' });
      expect(subjKeyOnly.json().totals).toMatchObject({ notices: inProg });
      // Truthful ACX audit of the live revision (continuity ACTIVE, reauth verified, explicit confirmation)
      const lcrAudit = await migrator!.query<{ ec: string; reauth: boolean; confirmed: boolean }>(
        `SELECT continuity_state_at_exec AS ec, reauth_verified AS reauth, confirmed_explicitly AS confirmed
           FROM public.operational_action_audit WHERE action_name = 'LCR_QUESTION_REVISION' AND response_summary->>'revision_id' = $1;`,
        [revisionId]
      );
      expect(lcrAudit.rows).toEqual([{ ec: 'ACTIVE', reauth: true, confirmed: true }]);
      const reassess = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${revisionId}/reassessment-preview`, headers: { authorization: `Bearer ${gMtk}` } });
      expect(reassess.json()).toMatchObject({ results_modified: false, reassessment_status: 'OWNER_POLICY_DECISION_REQUIRED' });

      // Restricted DB probes: another student cannot read STU3's notices / channel; simulation claims are rejected
      const stu3Claims = await activeClaims(migrator!, U.STU3, 'SISWA', 'OFFICIAL');
      await withRestrictedRollbackTx(pool!, stu3Claims, async (c) => {
        const ev = await c.query<{ res: { events: Array<{ event_name: string; payload: Record<string, unknown> }> } }>(`SELECT public.rpc_sl5_fetch_realtime_events($1, '0', 0, 200) AS res;`, [`attempt_control:${att3}`]);
        const revised = ev.rows[0]!.res.events.filter((e) => e.event_name === 'question_revised');
        expect(revised.length).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(revised)).not.toMatch(/kunci/i);
      });
      const stu2Claims = await activeClaims(migrator!, U.STU2, 'SISWA', 'OFFICIAL');
      await withRestrictedRollbackTx(pool!, stu2Claims, async (c) => {
        await expectSqlStateInSavepoint(c, 'sp_other_notices', `SELECT public.rpc_sl5_lcr_my_revision_notices($1::uuid);`, [att3], '42501');
        await expectSqlStateInSavepoint(c, 'sp_other_channel', `SELECT public.rpc_sl5_fetch_realtime_events($1, '0', 0, 10);`, [`attempt_control:${att3}`], '42501');
        const stuCommit = await c.query<{ res: Record<string, unknown> }>(
          `SELECT public.rpc_sl5_lcr_commit_question_revision($1, 'SOAL-1', $2, '{"pertanyaan_html":"<p>x</p>"}'::jsonb, '{}'::jsonb, 'percobaan siswa') AS res;`,
          [PK.MTK1, 'a'.repeat(64)]
        );
        expect(stuCommit.rows[0]!.res).toMatchObject({ ok: false, error_code: 'LCR_SUBJECT_FORBIDDEN' });
      });
      const simClaims = await activeClaims(migrator!, U.SIM, 'ADMIN', 'SIMULATION');
      await withRestrictedRollbackTx(pool!, simClaims, async (c) => {
        await expectSqlStateInSavepoint(c, 'sp_sim_rt', `SELECT public.rpc_sl5_fetch_realtime_events($1, '0', 0, 10);`, [`attempt_control:${att3}`], '42501', 'Sesi simulasi dilarang');
        await expectSqlStateInSavepoint(c, 'sp_sim_lcr', `SELECT public.rpc_sl5_lcr_get_question_state($1, 'SOAL-1');`, [PK.MTK1], '42501', 'Sesi simulasi dilarang');
      });
      shared.LCR_REVISION = revisionId;
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-06: F30 durable neutral notices (acknowledge vs dismiss, offline replay, no reappearance, staff/proctor scope), no-op/unsafe revisions and F32 subject-scoped Bank Soal REST mutations', async () => {
    const app = appFor('stream');
    const S6 = 'SL5-PG-06';
    try {
      const stu3 = await tok('STU3');
      const stu2 = await tok('STU2');
      const gMtk = await tok('G_MTK');
      const gMulti = await tok('G_MULTI');
      const gWild = await tok('G_WILD');
      const gRev = await tok('G_REV');
      const gBio = await tok('G_BIO');
      const dual = await tok('DUAL');
      const proc = await tok('PROC');
      const att3 = shared.ATT3!;
      const keyOnlyRev = shared.KEY_ONLY_REVISION!;
      const inProg = (
        await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_attempts WHERE paket_id = $1 AND status = 'IN_PROGRESS';`, [PK.MTK1])
      ).rows[0]!.n;
      type Notice = { notice_id: string; id_soal: string; display_number: number; title: string; body: string; state: string };
      const listNotices = async () => {
        const r = await app.inject({ method: 'GET', url: `/api/lcr/attempts/${att3}/notices`, headers: { authorization: `Bearer ${stu3}` } });
        expectHttp(S6, 'list own notices', r, 200);
        return r.json() as { notices: Notice[]; total: number; unresolved_count: number; truncated: boolean };
      };
      const resolve = (token: string, attemptId: string, items: unknown[]) =>
        app.inject({ method: 'POST', url: `/api/lcr/attempts/${attemptId}/notices/resolve`, headers: { authorization: `Bearer ${token}` }, payload: { items } });

      // Every notice has the identical neutral shape and text (no kind, key, reason or hash), whatever the revision kind.
      const before = await listNotices();
      expect(before.truncated).toBe(false);
      expect(before.total).toBe(before.notices.length);
      expect(before.total).toBeGreaterThanOrEqual(3);
      for (const n of before.notices) {
        expect(Object.keys(n).sort()).toEqual([
          'acknowledged', 'acknowledged_at', 'answers_preserved', 'body', 'created_at', 'dismissed_at', 'display_number', 'id_soal', 'notice_id', 'resolved', 'state', 'title',
        ]);
        expect(n.title).toBe('Pembaruan soal');
        expect(n.body).toBe(`Terdapat pembaruan pada soal nomor ${n.display_number}. Jawaban Anda tetap tersimpan.`);
      }
      expect(before.notices.filter((n) => n.state === 'ACKNOWLEDGED')).toHaveLength(1);
      expect(before.unresolved_count).toBe(before.total - 1);

      // X = DISMISSED (not proof of understanding) vs "Baik, saya mengerti" = ACKNOWLEDGED; offline-queued replay
      const keyNotice = (
        await migrator!.query<{ id: string }>(
          `SELECT id::text AS id FROM public.question_revision_notices WHERE revision_id = $1::uuid AND attempt_id = $2::uuid;`,
          [keyOnlyRev, att3]
        )
      ).rows[0]!.id;
      const other = before.notices.find((n) => n.state === 'UNRESOLVED' && n.notice_id !== keyNotice)!;
      expect(other).toBeDefined();
      const batch = [
        { notice_id: keyNotice, resolution: 'DISMISSED' },
        { notice_id: other.notice_id, resolution: 'ACKNOWLEDGED', channel: 'OFFLINE_QUEUE', client_resolved_at: new Date().toISOString() },
      ];
      const r1 = await resolve(stu3, att3, batch);
      expectHttp(S6, 'resolve batch (dismiss + offline acknowledge)', r1, 200);
      expect(r1.json()).toMatchObject({ applied: 2, unresolved_count: before.total - 3 });
      expect((r1.json().results as Notice[]).map((x) => x.state)).toEqual(['DISMISSED', 'ACKNOWLEDGED']);
      const r2 = await resolve(stu3, att3, batch);
      expect(r2.json()).toMatchObject({ applied: 0 });
      expect((r2.json().results as Array<{ idempotent_replay: boolean }>).every((x) => x.idempotent_replay)).toBe(true);
      const r3 = await resolve(stu3, att3, [{ notice_id: keyNotice, resolution: 'ACKNOWLEDGED' }]);
      expect((r3.json().results as Array<Record<string, unknown>>)[0]).toMatchObject({ state: 'DISMISSED', conflicting_request_ignored: true, idempotent_replay: true });
      const ackAfterDismiss = await app.inject({ method: 'POST', url: `/api/lcr/notices/${keyNotice}/acknowledge`, headers: { authorization: `Bearer ${stu3}` } });
      expect(ackAfterDismiss.json()).toMatchObject({ acknowledged: false, state: 'DISMISSED', idempotent_replay: true });
      // Persistent across refresh / reconnect: resolved notices never reappear as unresolved
      const after = await listNotices();
      expect(after.total).toBe(before.total);
      expect(after.unresolved_count).toBe(before.total - 3);
      expect(after.notices.find((n) => n.notice_id === keyNotice)!.state).toBe('DISMISSED');
      expect(after.notices.find((n) => n.notice_id === other.notice_id)!.state).toBe('ACKNOWLEDGED');
      const stored = await migrator!.query<{ ch: string | null; client: boolean }>(
        `SELECT resolution_channel AS ch, client_resolved_at IS NOT NULL AS client FROM public.question_revision_notices WHERE id = $1::uuid;`,
        [other.notice_id]
      );
      expect(stored.rows[0]).toEqual({ ch: 'OFFLINE_QUEUE', client: true });

      // Isolation: other student, other attempt's notice and malformed payloads are rejected without side effects
      expectHttp(S6, 'other student cannot resolve', await resolve(stu2, att3, [{ notice_id: other.notice_id, resolution: 'DISMISSED' }]), 403);
      const foreignNotice = (
        await migrator!.query<{ id: string }>(
          `SELECT n.id::text AS id FROM public.question_revision_notices n JOIN public.exam_attempts ea ON ea.id = n.attempt_id
            WHERE ea.paket_id = $1 AND n.attempt_id <> $2::uuid ORDER BY n.created_at LIMIT 1;`,
          [PK.MTK1, att3]
        )
      ).rows[0]!.id;
      expectHttp(S6, "another attempt's notice", await resolve(stu3, att3, [{ notice_id: foreignNotice, resolution: 'DISMISSED' }]), 403);
      expectHttp(S6, 'unknown resolution', await resolve(stu3, att3, [{ notice_id: other.notice_id, resolution: 'MAYBE' }]), 400);
      expectHttp(S6, 'empty batch', await resolve(stu3, att3, []), 400);
      const foreignState = await migrator!.query<{ a: boolean; d: boolean }>(
        `SELECT acknowledged_at IS NOT NULL AS a, dismissed_at IS NOT NULL AS d FROM public.question_revision_notices WHERE id = $1::uuid;`,
        [foreignNotice]
      );
      expect(foreignState.rows[0]).toEqual({ a: false, d: false });

      // Staff monitoring: created / acknowledged / dismissed / unresolved are distinct facts; proctors stay neutral
      const subj = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${keyOnlyRev}/delivery`, headers: { authorization: `Bearer ${gMtk}` } });
      expect(subj.json().totals).toMatchObject({ notices: inProg, dismissed_by_student: 1, acknowledged_by_student: 0, unresolved: inProg - 1 });
      const procView = await app.inject({ method: 'GET', url: `/api/lcr/revisions/${keyOnlyRev}/delivery`, headers: { authorization: `Bearer ${proc}` } });
      expect(procView.json()).not.toHaveProperty('change_kind');
      expect((procView.json().rows as Array<{ attempt_id: string; state: string }>).find((r) => r.attempt_id === att3)!.state).toBe('DISMISSED');
      expect((await app.inject({ method: 'GET', url: `/api/lcr/revisions/${keyOnlyRev}/delivery`, headers: { authorization: `Bearer ${gBio}` } })).json().code).toBe('LCR_SUBJECT_FORBIDDEN');

      // No-op and unsafe revisions: no revision row, no notice, no event
      const counts = async () =>
        (
          await migrator!.query<{ r: number; n: number; o: number }>(
            `SELECT (SELECT count(*)::int FROM public.question_revisions WHERE paket_id = $1) AS r,
                    (SELECT count(*)::int FROM public.question_revision_notices n JOIN public.question_revisions q ON q.id = n.revision_id WHERE q.paket_id = $1) AS n,
                    (SELECT count(*)::int FROM public.realtime_event_outbox WHERE event_name IN ('question_revised', 'question_revised_staff')) AS o;`,
            [PK.MTK1]
          )
        ).rows[0]!;
      const c0 = await counts();
      const st3 = await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-3`, headers: { authorization: `Bearer ${gMtk}` } });
      const sha3 = String(st3.json().content_sha256);
      const html3 = String((st3.json().content as { pertanyaan_html: string }).pertanyaan_html);
      const revise3 = (idem: string, html: string) =>
        app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-${idem}`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-3', expected_content_sha256: sha3, changes: { pertanyaan_html: html }, reason: 'Uji tanpa perubahan / konten' } });
      expect((await revise3('lcr-noop', html3)).json()).toMatchObject({ ok: true, no_change: true });
      for (const [idem, html] of [
        ['lcr-unsafe-1', '<p onclick="alert(1)">Bilangan genap?</p>'],
        ['lcr-unsafe-2', '<p><a href="javascript:alert(1)">Bilangan genap?</a></p>'],
        ['lcr-unsafe-3', '<p>Bilangan genap?</p><script>alert(1)</script>'],
      ] as const) {
        const u = await revise3(idem, html);
        expectHttp(S6, `unsafe LCR revision ${idem}`, u, 400);
        expect(u.json()).toMatchObject({ code: 'LCR_CONTENT_UNSAFE', field: 'pertanyaan_html' });
      }
      expect(await counts()).toEqual(c0);

      // F32 / F35: subject-scoped Bank Soal REST mutations (packages without active attempts; real RLS branches). Every
      // fixture row is valid and non-conflicting (distinct id_soal and urutan), so a denial can only be authorization.
      const DENY = 'BANK_SOAL_SUBJECT_FORBIDDEN';
      const pkRows = await migrator!.query<{ id: string; paket_id: string }>(`SELECT id::text AS id, paket_id FROM public.question_packages WHERE paket_id = ANY($1::text[]);`, [[PK.MTK2, PK.FIS]]);
      const pkId = new Map(pkRows.rows.map((r) => [r.paket_id, r.id]));
      let nextUrutan = 20;
      const newQ = (paket: string, soal: string, html = '<p>Soal REST SL5</p>') => [
        { package_id: pkId.get(paket), paket_id: paket, id_soal: soal, urutan: nextUrutan++, jenis_soal: 'PG', pertanyaan_html: html, opsi_a: '1', opsi_b: '2', kunci_jawaban: 'A', poin: 1, status: 'AKTIF' },
      ];
      const post = (token: string, idem: string, body: object) =>
        app.inject({ method: 'POST', url: '/api/database/records/questions', headers: acxHeaders(token, `${P}-${idem}`), payload: body });
      const patch = (token: string, idem: string, paket: string, soal: string, body: object) =>
        app.inject({ method: 'PATCH', url: `/api/database/records/questions?paket_id=eq.${paket}&id_soal=eq.${soal}`, headers: acxHeaders(token, `${P}-${idem}`), payload: body });
      const htmlOf = async (paket: string, soal: string) =>
        (await migrator!.query<{ h: string }>(`SELECT pertanyaan_html AS h FROM public.questions WHERE paket_id = $1 AND id_soal = $2;`, [paket, soal])).rows[0]?.h;
      const exists = async (paket: string, soal: string) => (await htmlOf(paket, soal)) !== undefined;
      const writeTrail = async (k: keyof typeof U) =>
        (
          await migrator!.query<{ a: number; i: number }>(
            `SELECT (SELECT count(*)::int FROM public.operational_action_audit WHERE actor_user_id = $1::uuid AND action_name = 'REST_POST_QUESTIONS') AS a,
                    (SELECT count(*)::int FROM public.operational_action_idempotency WHERE actor_user_id = $1::uuid AND action_name = 'REST_POST_QUESTIONS') AS i;`,
            [U[k]]
          )
        ).rows[0]!;
      const revState = async () =>
        (
          await migrator!.query<{ mapel: string[]; teacher: boolean; status: string; cred: string; role: string; active: boolean }>(
            `SELECT pr.assigned_mapel AS mapel, pr.is_teacher AS teacher, pr.status, pr.credential_state AS cred, ur.role, ur.active
               FROM public.proctors pr JOIN public.user_roles ur ON ur.user_id = pr.auth_user_id WHERE pr.id_pengawas = $1;`,
            [ID('G_REV')]
          )
        ).rows;
      const REVOKED = [{ mapel: [], teacher: true, status: 'AKTIF', cred: 'ACTIVE', role: 'GURU', active: true }];

      // Authoritative state of the revoked teacher immediately before the negative probes (committed in SL5-PG-01): an
      // active, unfenced GURU with a valid SAS session and NO assigned subject — so the probe reaches the subject boundary.
      expect(await revState()).toEqual(REVOKED);
      const revClaims = await activeClaims(migrator!, U.G_REV, 'GURU', 'OFFICIAL');
      await withRestrictedRollbackTx(pool!, revClaims, async (c) => {
        const r = await c.query<{ m: boolean; s: boolean; v: boolean }>(
          `SELECT public.can_manage_exam_content_for_package($1) AS m, public.sl5_is_assigned_teacher_subject('MTK') AS s, public.is_teacher_for_package($1) AS v;`,
          [PK.MTK2]
        );
        expect(r.rows[0], 'revoked teacher: no capability and no (legacy read) package visibility').toEqual({ m: false, s: false, v: false });
      });

      expectHttp(S6, 'assigned subject, other package, no ownership needed', await post(gMtk, 'rest-mtk2', newQ(PK.MTK2, 'SOAL-R1')), 201);
      expectHttp(S6, "'*' never grants mutation", await post(gWild, 'rest-wild', newQ(PK.MTK2, 'SOAL-R2')), 403, DENY);
      expectHttp(S6, 'revoked assignment', await post(gRev, 'rest-rev', newQ(PK.MTK2, 'SOAL-R3')), 403, DENY);
      expectHttp(S6, 'package owner without the subject', await post(gMtk, 'rest-fis', newQ(PK.FIS, 'SOAL-R4')), 403, DENY);
      expectHttp(S6, 'second assigned subject', await post(gMulti, 'rest-multi-fis', newQ(PK.FIS, 'SOAL-R5')), 201);
      expectHttp(S6, 'first assigned subject of the same multi-subject teacher', await post(gMulti, 'rest-multi-mtk2', newQ(PK.MTK2, 'SOAL-R5M')), 201);
      expectHttp(S6, 'dual GURU/PENGAWAS keeps subject rights', await post(dual, 'rest-dual', newQ(PK.FIS, 'SOAL-R6')), 201);
      expectHttp(S6, 'dual GURU/PENGAWAS gains nothing outside its subject', await post(dual, 'rest-dual-mtk2', newQ(PK.MTK2, 'SOAL-R6M')), 403, DENY);
      expectHttp(S6, 'proctor-only account', await post(proc, 'rest-proc', newQ(PK.MTK2, 'SOAL-R7')), 403, 'FORBIDDEN_TABLE');
      expectHttp(S6, 'student account', await post(stu3, 'rest-stu', newQ(PK.MTK2, 'SOAL-R7S')), 403, 'FORBIDDEN_TABLE');
      expectHttp(S6, 'stored XSS rejected', await post(gMtk, 'rest-xss', newQ(PK.MTK2, 'SOAL-R8', '<img src="x" onerror="alert(1)">')), 400, '22023');
      // Unauthorized writes have no database side effects (no row, no audit entry, no idempotency reservation)
      for (const soal of ['SOAL-R2', 'SOAL-R3', 'SOAL-R6M', 'SOAL-R7', 'SOAL-R7S', 'SOAL-R8']) expect(await exists(PK.MTK2, soal), `no row ${soal}`).toBe(false);
      expect(await exists(PK.FIS, 'SOAL-R4')).toBe(false);
      for (const soal of ['SOAL-R1', 'SOAL-R5M']) expect(await exists(PK.MTK2, soal), `row ${soal}`).toBe(true);
      for (const soal of ['SOAL-R5', 'SOAL-R6']) expect(await exists(PK.FIS, soal), `row ${soal}`).toBe(true);
      expect(await writeTrail('G_WILD'), 'denied writes leave no audit or idempotency trace').toEqual({ a: 0, i: 0 });
      expect(await writeTrail('G_REV')).toEqual({ a: 0, i: 0 });
      expect(await writeTrail('G_MTK'), 'only the authorized SOAL-R1 creation').toEqual({ a: 1, i: 1 });
      expect(await writeTrail('DUAL')).toEqual({ a: 1, i: 1 });

      // The SAME teacher: assigned (committed) -> creates; revoked again (committed) -> loses create, update and move,
      // while its SAS session stays valid (the denial is the subject boundary, not a fenced/revoked session).
      await migrator!.query(`UPDATE public.proctors SET assigned_mapel = ARRAY['MTK']::text[] WHERE id_pengawas = $1;`, [ID('G_REV')]);
      expect((await revState())[0]!.mapel).toEqual(['MTK']);
      expectHttp(S6, 'same teacher while assigned', await post(gRev, 'rest-rev-granted', newQ(PK.MTK2, 'SOAL-R3A')), 201);
      await migrator!.query(`UPDATE public.proctors SET assigned_mapel = '{}'::text[] WHERE id_pengawas = $1;`, [ID('G_REV')]);
      expect(await revState()).toEqual(REVOKED);
      expect((await activeClaims(migrator!, U.G_REV, 'GURU', 'OFFICIAL')).sid, 'revocation does not fence the SAS session').toBe(revClaims.sid);
      const r3a = await htmlOf(PK.MTK2, 'SOAL-R3A');
      expect(r3a).toBe('<p>Soal REST SL5</p>');
      expectHttp(S6, 'same teacher after revocation: create', await post(gRev, 'rest-rev-again', newQ(PK.MTK2, 'SOAL-R3B')), 403, DENY);
      const revPatch = await patch(gRev, 'rest-rev-patch', PK.MTK2, 'SOAL-R3A', { pertanyaan_html: '<p>dicabut</p>' });
      expectHttp(S6, 'same teacher after revocation: update (documented RLS row invisibility)', revPatch, 200);
      expect(revPatch.json()).toEqual([]);
      expectHttp(S6, 'same teacher after revocation: package move', await patch(gRev, 'rest-rev-move', PK.MTK2, 'SOAL-R3A', { paket_id: PK.MTK2 }), 403, DENY);
      // REST DELETE is high risk: the separate continuity contract blocks it for EVERY caller while an official exam is
      // ACTIVE, before any row access. The post-exam scenario checks the subject restriction after this guard clears.
      const revDel = await app.inject({
        method: 'DELETE',
        url: `/api/database/records/questions?paket_id=eq.${PK.MTK2}&id_soal=eq.SOAL-R3A`,
        headers: acxHeaders(gRev, `${P}-rest-rev-del`, PASS_STAFF),
      });
      expectHttp(S6, 'REST DELETE during an ACTIVE exam (continuity contract, not subject authorization)', revDel, 409, 'EXAM_CONTINUITY_BLOCKED');
      expect(revDel.json().continuityState).toBe('ACTIVE');
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.G_REV, 'GURU', 'OFFICIAL'), async (c) => {
        const u = await c.query(`UPDATE public.questions SET pertanyaan_html = '<p>x</p>' WHERE paket_id = $1 AND id_soal = 'SOAL-R3A';`, [PK.MTK2]);
        expect(u.rowCount, 'restricted UPDATE by the revoked teacher').toBe(0);
        await expectSqlStateInSavepoint(c, 'sp_rev_delete_active',
          `DELETE FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-R3A';`,
          [PK.MTK2], '55P03', 'Ujian aktif atau segera dibuka.');
        // DB-layer precedence behind the former HTTP 409: the invoker-rights trigger sync_question_package_id runs before
        // RLS WITH CHECK and reports a package the caller cannot see as SQLSTATE 23503. The gateway pre-check (same
        // predicate as the RLS policy) now answers 403 BANK_SOAL_SUBJECT_FORBIDDEN before this point is reached.
        await expectSqlStateInSavepoint(
          c,
          'sp_rev_insert',
          `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, kunci_jawaban, poin, status)
           VALUES ($1::uuid, $2, 'SOAL-RV1', 40, 'PG', '<p>x</p>', '1', '2', 'A', 1, 'AKTIF');`,
          [pkId.get(PK.MTK2), PK.MTK2],
          '23503',
          'Question package mismatch or missing'
        );
      });
      expect(await htmlOf(PK.MTK2, 'SOAL-R3A')).toBe(r3a);
      expect(await exists(PK.MTK2, 'SOAL-R3B')).toBe(false);
      expect(await exists(PK.MTK2, 'SOAL-RV1')).toBe(false);
      expect(await writeTrail('G_REV'), 'only the authorized SOAL-R3A creation').toEqual({ a: 1, i: 1 });
      // Moving a question out of the assigned subject is denied before the UPDATE (row stays where it was)
      expectHttp(S6, 'move a question out of the assigned subject', await patch(gMtk, 'rest-move-out', PK.MTK2, 'SOAL-R1', { paket_id: PK.FIS, package_id: pkId.get(PK.FIS) }), 403, DENY);
      expect(await exists(PK.MTK2, 'SOAL-R1')).toBe(true);
      expect(await exists(PK.FIS, 'SOAL-R1')).toBe(false);

      // UPDATE keeps the documented RLS row-invisibility contract (zero rows, no mutation) for non-subject callers
      const fisBefore = await htmlOf(PK.FIS, 'SOAL-1');
      const ownerPatch = await patch(gMtk, 'rest-owner-patch', PK.FIS, 'SOAL-1', { pertanyaan_html: '<p>pemilik</p>' });
      expectHttp(S6, 'package owner without the subject: update', ownerPatch, 200);
      expect(ownerPatch.json()).toEqual([]);
      const wildPatch = await patch(gWild, 'rest-wild-patch', PK.FIS, 'SOAL-1', { pertanyaan_html: '<p>wild</p>' });
      expectHttp(S6, "'*' update", wildPatch, 200);
      expect(wildPatch.json()).toEqual([]);
      expect(await htmlOf(PK.FIS, 'SOAL-1')).toBe(fisBefore);
      expectHttp(S6, 'assigned subject update', await patch(gMulti, 'rest-multi-patch', PK.FIS, 'SOAL-1', { pertanyaan_html: '<p>g = ? (m/s²)</p>' }), 200);
      expect(await htmlOf(PK.FIS, 'SOAL-1')).toBe('<p>g = ? (m/s²)</p>');
      // Package management: create only in an assigned subject; never move a package to an unassigned subject
      const pkgPost = (token: string, idem: string, id: string, mapel: string) =>
        app.inject({
          method: 'POST',
          url: '/api/database/records/question_packages',
          headers: { ...acxHeaders(token, `${P}-${idem}`), prefer: 'return=minimal' },
          payload: [{ paket_id: id, nama_paket: 'Paket REST SL5', mapel, deskripsi: 'SL5', durasi_menit: 60, mode_default: 'OFFICIAL', show_score_after_submit: false, status: 'DRAFT', period_id: periodId, grade: 'X' }],
        });
      const pkgExists = async (id: string) => (await migrator!.query(`SELECT 1 FROM public.question_packages WHERE paket_id = $1;`, [id])).rowCount === 1;
      expectHttp(S6, 'package create in the assigned subject', await pkgPost(gMtk, 'pkg-mtk', `${P}-RESTMTK`, 'MTK'), 201);
      expectHttp(S6, 'package create in an unassigned subject (RLS)', await pkgPost(gMtk, 'pkg-bio', `${P}-RESTBIO`, 'BIO'), 403, '42501');
      expectHttp(S6, "package create with '*' only (RLS)", await pkgPost(gWild, 'pkg-wild', `${P}-RESTWILD`, 'MTK'), 403, '42501');
      expectHttp(S6, 'package create by the revoked teacher (RLS)', await pkgPost(gRev, 'pkg-rev', `${P}-RESTREV`, 'MTK'), 403, '42501');
      for (const id of ['RESTBIO', 'RESTWILD', 'RESTREV']) expect(await pkgExists(`${P}-${id}`), `no package ${id}`).toBe(false);
      const move = await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${P}-RESTMTK`,
        headers: { ...acxHeaders(gMtk, `${P}-pkg-move`), prefer: 'return=minimal' },
        payload: { mapel: 'BIO' },
      });
      expectHttp(S6, 'package moved to an unassigned subject (RLS)', move, 403, '42501');
      expect((await migrator!.query<{ m: string }>(`SELECT mapel AS m FROM public.question_packages WHERE paket_id = $1;`, [`${P}-RESTMTK`])).rows[0]!.m).toBe('MTK');

      // Restricted DB probes (F29): the same subject predicate and RLS decide, not the route
      const subjectCases: Array<[keyof typeof U, string, boolean]> = [
        ['G_MTK', 'GURU', true],
        ['G_WILD', 'GURU', false],
        ['G_REV', 'GURU', false],
        ['DUAL', 'GURU', false],
        ['PROC', 'PENGAWAS', false],
      ];
      for (const [k, role, expected] of subjectCases) {
        await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U[k], role, 'OFFICIAL'), async (c) => {
          const r = await c.query<{ a: boolean }>(`SELECT public.sl5_is_assigned_teacher_subject('MTK') AS a;`);
          expect(r.rows[0]!.a, `assigned MTK ${k}`).toBe(expected);
        });
      }
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.G_WILD, 'GURU', 'OFFICIAL'), async (c) => {
        await expectSqlStateInSavepoint(
          c,
          'sp_wild_insert',
          `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, kunci_jawaban, poin, status)
           VALUES ($1::uuid, $2, 'SOAL-W1', 1, 'PG', '<p>x</p>', '1', '2', 'A', 1, 'AKTIF');`,
          [pkId.get(PK.MTK2), PK.MTK2],
          '42501'
        );
      });
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-05: realtime gap-free commit-horizon ordering, SSE delivery/reconnect/revocation, and post-exam non-destructive media retirement', async () => {
    const app = appFor('stream', { realtime: { notifications: true, studentRevalidateMs: 600, staffRevalidateMs: 600, keepaliveMs: 1_000 } });
    const migrator2 = new Client({ host: dbHost, port: dbPort, database: createdDb!.databaseName, user: 'mas_migrator', password: process.env.MAS_PG_MIGRATOR_PASSWORD! });
    await migrator2.connect();
    let txOpen = false;
    try {
      const adm = await tok('ADM');
      const gMtk = await tok('G_MTK');
      const admClaims = await activeClaims(migrator!, U.ADM, 'ADMIN', 'OFFICIAL');
      const ch = `exam_session:${P}-HZ:${P}-HZR`;

      // Gap-free horizon: a later-committed row from an OLDER transaction is never skipped by a cursor
      await migrator2.query('BEGIN');
      txOpen = true;
      await migrator2.query(`INSERT INTO public.realtime_event_outbox (channel_name, event_name, payload) VALUES ($1, 'hz', '{"n":"A"}');`, [ch]);
      await migrator!.query(`INSERT INTO public.realtime_event_outbox (channel_name, event_name, payload) VALUES ($1, 'hz', '{"n":"B"}');`, [ch]);
      type HzRes = { events: Array<{ payload: { n: string } }>; pending_behind_horizon: boolean; next_cursor: string };
      const fetchHz = () =>
        withRestrictedRollbackTx(pool!, admClaims, async (c) =>
          (await c.query<{ res: HzRes }>(`SELECT public.rpc_sl5_fetch_realtime_events($1, '0', 0, 100) AS res;`, [ch])).rows[0]!.res
        );
      const held = await fetchHz();
      // B is committed but its transaction is younger than A's still-open transaction: held back, flagged as pending.
      expect(held.events.map((e) => e.payload.n)).toEqual([]);
      expect(held.pending_behind_horizon).toBe(true);
      expect(held.next_cursor).toBe('0:0');
      await migrator2.query('COMMIT');
      txOpen = false;
      // Unrelated cluster transactions can only delay (never reorder/skip) delivery: poll briefly.
      let released = await fetchHz();
      for (let i = 0; i < 50 && released.events.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        released = await fetchHz();
      }
      expect(released.events.map((e) => e.payload.n)).toEqual(['A', 'B']);
      expect(released.pending_behind_horizon).toBe(false);
      // A cursor that this cluster history never issued (e.g. after a logical restore) is reset, never trusted.
      const foreign = await withRestrictedRollbackTx(pool!, admClaims, async (c) =>
        (await c.query<{ res: HzRes & { resync_required: boolean; cursor_reset: boolean } }>(
          `SELECT public.rpc_sl5_fetch_realtime_events($1, '999999999999999999', 1, 100) AS res;`,
          [ch]
        )).rows[0]!.res
      );
      expect(foreign).toMatchObject({ resync_required: true, cursor_reset: true, next_cursor: released.next_cursor, events: [] });

      // SSE end-to-end over loopback: authorized stream receives the post-commit revision event; resume is duplicate-safe
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const stu3 = await tok('STU3');
      const att3 = shared.ATT3!;
      const openStream = (lastEventId?: string) => {
        const chunks: string[] = [];
        let ended = false;
        const req = http.request({ host: '127.0.0.1', port, path: `/api/realtime/stream?channel=${encodeURIComponent(`attempt_control:${att3}`)}`, headers: { authorization: `Bearer ${stu3}`, ...(lastEventId ? { 'last-event-id': lastEventId } : {}) } });
        const status = new Promise<number>((resolve, reject) => {
          req.on('response', (res) => {
            res.setEncoding('utf8');
            res.on('data', (d: string) => chunks.push(d));
            res.on('end', () => {
              ended = true;
            });
            resolve(res.statusCode ?? 0);
          });
          req.on('error', reject);
        });
        req.end();
        const waitFor = async (pred: (all: string) => boolean, ms: number) => {
          const t0 = Date.now();
          while (Date.now() - t0 < ms) {
            if (pred(chunks.join(''))) return true;
            await new Promise((r) => setTimeout(r, 50));
          }
          return pred(chunks.join(''));
        };
        return { req, status, chunks, waitFor, isEnded: () => ended };
      };
      const s1 = openStream();
      expect(await s1.status).toBe(200);
      expect(await s1.waitFor((a) => a.includes('event: ready'), 5_000)).toBe(true);
      const st = await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${PK.MTK1}&id_soal=SOAL-3`, headers: { authorization: `Bearer ${gMtk}` } });
      const rev = await app.inject({ method: 'POST', url: '/api/lcr/questions/revise', headers: acxHeaders(gMtk, `${P}-lcr-sse`, PASS_STAFF), payload: { paket_id: PK.MTK1, id_soal: 'SOAL-3', expected_content_sha256: String(st.json().content_sha256), changes: { pertanyaan_html: '<p>Manakah bilangan genap?</p>' }, reason: 'Redaksi soal diperjelas' } });
      expect(rev.statusCode).toBe(200);
      expect(await s1.waitFor((a) => /event: question_revised[\s\S]*SOAL-3/.test(a), 10_000)).toBe(true);
      const all1 = s1.chunks.join('');
      const idLine = /id: (\d+:\d+)\nevent: question_revised\ndata: ([^\n]*SOAL-3[^\n]*)/.exec(all1);
      expect(idLine).not.toBeNull();
      expect(idLine![2]).not.toMatch(/kunci/i);
      s1.req.destroy();
      const s2 = openStream(idLine![1]);
      expect(await s2.status).toBe(200);
      await s2.waitFor((a) => a.includes('event: ready'), 5_000);
      await new Promise((r) => setTimeout(r, 1_500));
      expect(s2.chunks.join('')).not.toContain(`id: ${idLine![1]}\n`);
      // Session revocation closes the stream on the next SAS-bound fetch
      expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${stu3}` } })).statusCode).toBe(200);
      expect(await s2.waitFor((a) => a.includes('event: session_revoked'), 8_000)).toBe(true);
      s2.req.destroy();
      // Cross-student channel subscription is denied with a real HTTP status
      const stu2 = await tok('STU2');
      const denied = await app.inject({ method: 'GET', url: `/api/realtime/stream?channel=${encodeURIComponent(`attempt_control:${att3}`)}`, headers: { authorization: `Bearer ${stu2}` } });
      expect(denied.statusCode).toBe(403);

      const del = (t: string, key: string, idem: string) =>
        app.inject({ method: 'DELETE', url: `/functions/exam-media-guard?key=${encodeURIComponent(key)}`, headers: acxHeaders(t, `${P}-${idem}`, PASS_STAFF) });
      // Exam Continuity ACTIVE: retirement is a disruptive operation and is blocked (bytes and registry untouched)
      const ecBlocked = await del(gMtk, shared.KEY_MTK2!, 'del-mtk2-ec');
      expect(ecBlocked.statusCode).toBe(409);
      expect(ecBlocked.json().code).toBe('EXAM_CONTINUITY_BLOCKED');
      expect(fs.readFileSync(store!.livePath(shared.KEY_MTK2!))).toEqual(png('mtk2'));
      expect((await store!.listJournal()).entries).toHaveLength(2);

      // Post-exam: close the synthetic sessions/attempts (committed privileged fixture end state, as in SL4-PG-03)
      await migrator!.query(
        `UPDATE public.exam_attempts SET status = 'STOPPED', submitted_at = now() WHERE status = 'IN_PROGRESS' AND sesi_id = $1 AND id_siswa = ANY($2::text[]);`,
        [SESI, [ID('STU1'), ID('STU2'), ID('STU3')]]
      );
      const closed = await migrator!.query(`UPDATE public.exam_sessions SET status = 'SELESAI' WHERE sesi_id = $1;`, [SESI]);
      expect(closed.rowCount).toBe(1);
      const ec = await app.inject({ method: 'GET', url: '/api/exam/continuity/status', headers: { authorization: `Bearer ${adm}` } });
      expect(ec.statusCode).toBe(200);
      expect(ec.json().continuityState).toBe('INACTIVE');
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.G_REV, 'GURU', 'OFFICIAL'), async (c) => {
        const denied = await c.query(`DELETE FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-R3A';`, [PK.MTK2]);
        expect(denied.rowCount, 'restricted DELETE by the revoked teacher after the exam').toBe(0);
      });
      const retainedQuestion = await migrator!.query(`SELECT 1 FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-R3A';`, [PK.MTK2]);
      expect(retainedQuestion.rowCount).toBe(1);
      expect(verifyReconciled).toBeDefined();
      await verifyReconciled!(app, adm);
      expect((await del(gMtk, shared.KEY_FIS!, 'del-fis')).json().code).toBe('MEDIA_SUBJECT_FORBIDDEN');
      expect((await del(gMtk, shared.KEY_MTK1!, 'del-mtk1')).json().code).toMatch(/^MEDIA_REFERENCED_BY_(QUESTION|REVISION_HISTORY)$/);
      const okDel = await del(gMtk, shared.KEY_MTK2!, 'del-mtk2');
      expect(okDel.statusCode).toBe(200);
      expect(okDel.json()).toMatchObject({ retired: true, bytes_disposition: 'RETAINED_ON_DISK', bytes_relocation: 'PENDING_RECONCILE' });
      expect(fs.readFileSync(store!.livePath(shared.KEY_MTK2!))).toEqual(png('mtk2'));
      expect((await store!.listJournal()).entries).toEqual([
        expect.objectContaining({ kind: 'RETIRE', state: 'RETIRE_PENDING_COMMIT', objectKey: shared.KEY_MTK2 }),
      ]);
      expect((await app.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(shared.KEY_MTK2!)}`, headers: { authorization: `Bearer ${adm}` } })).statusCode).toBe(403);
      const reconciled = await app.inject({ method: 'POST', url: '/api/media/reconcile', headers: acxHeaders(adm, `${P}-reconcile-retired`), payload: {} });
      expect(reconciled.statusCode).toBe(200);
      expect(reconciled.json()).toMatchObject({ resolvedRetirementCompleted: 1, failures: [] });
      expect((await store!.listJournal()).entries).toEqual([]);
      expect(fs.readFileSync(store!.retiredPath(shared.KEY_MTK2!))).toEqual(png('mtk2'));
      expect(fs.existsSync(store!.livePath(shared.KEY_MTK2!))).toBe(false);
      const retired = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_media_asset_retirements WHERE object_key = $1 AND bytes_disposition = 'RETAINED_ON_DISK';`, [shared.KEY_MTK2!]);
      expect(retired.rows[0]!.n).toBe(1);
      expect((await app.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(shared.KEY_MTK2!)}`, headers: { authorization: `Bearer ${adm}` } })).statusCode).toBe(403);
    } finally {
      if (txOpen) {
        try {
          await migrator2.query('ROLLBACK');
        } catch (err) {
          console.warn(`SL5 horizon tx rollback failed: ${(err as Error).message}`);
        }
      }
      await migrator2.end();
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL5-PG-07: F31 reviewed reassessment and versioned bonus — authoritative grading evidence, preview-bound ACX execution, stale/duplicate protection, bounded resumable batches, ambiguity and published-score fail-closed, history and deletion guard', async () => {
    const app = appFor('stream');
    try {
      const adm = await tok('ADM');
      const gMtk = await tok('G_MTK');
      const gMulti = await tok('G_MULTI');
      const gBio = await tok('G_BIO');
      const gWild = await tok('G_WILD');
      const dual = await tok('DUAL');
      const proc = await tok('PROC');
      const stu2 = await tok('STU2');
      const sim = await tok('SIM');
      const RS = `${P}-RS`;
      const RSPUB = `${P}-RSPUB`;
      const SESIR = `${P}-SESIR`;
      const SESIR2 = `${P}-SESIR2`;
      const att: Record<string, string> = {};

      const fixtureTx = async (label: string, fn: () => Promise<void>) => {
        await migrator!.query('BEGIN');
        try {
          await fn();
          await migrator!.query('COMMIT');
        } catch (err) {
          try {
            await migrator!.query('ROLLBACK');
          } catch (rbErr) {
            console.warn(`${label} ROLLBACK failed: ${(rbErr as Error).message}`);
          }
          throw err;
        }
      };
      const mkAttempt = async (sesi: string, paket: string, sid: string, status: string) =>
        (
          await migrator!.query<{ id: string }>(
            `INSERT INTO public.exam_attempts (attempt_code, mode, sesi_id, paket_id, id_siswa, ruang_id, started_at, deadline_at, status)
             VALUES ($1, 'OFFICIAL', $2, $3, $4, $5, now() - interval '50 minutes', now() - interval '5 minutes', $6) RETURNING id::text AS id;`,
            [`${P}-AT-${crypto.randomUUID()}`, sesi, paket, sid, R_A, status]
          )
        ).rows[0]!.id;
      const ans = (attemptId: string, idSoal: string, answerJson: unknown, legacy: string) =>
        migrator!.query(
          `INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, is_doubt, revision, source) VALUES ($1::uuid, $2, $3::jsonb, $4, FALSE, 1, 'CLIENT_AUTOSAVE');`,
          [attemptId, idSoal, JSON.stringify(answerJson), legacy]
        );
      const grade = (attemptId: string) =>
        migrator!.query(`SELECT public._grade_and_finalize_attempt($1::uuid, 'SELESAI', 'SUBMITTED', 'SUBMIT_SELESAI');`, [attemptId]);

      // Committed synthetic fixture (mas_migrator): finalized attempts graded by the REAL authoritative engine.
      // RS: Q1 PG key A (2 pts), Q2 PGK key A,C (3), Q3 BS key B,S (4), Q4 PG key B (1) => denominator 10.
      await fixtureTx('SL5-PG-07 fixture', async () => {
        await migrator!.query(
          `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
           VALUES ($1, $1, 'Sesi SL5 R', ((now() - interval '1 day') AT TIME ZONE 'Asia/Jakarta')::date, '07:00', '08:00', 60, $3, FALSE, 'SELESAI', $5),
                  ($2, $2, 'Sesi SL5 R2', ((now() - interval '1 day') AT TIME ZONE 'Asia/Jakarta')::date, '09:00', '10:00', 60, $4, FALSE, 'SELESAI', $5);`,
          [SESIR, SESIR2, `S5R${RUN_HEX}`, `S5Q${RUN_HEX}`, periodId]
        );
        await migrator!.query(
          `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade)
           VALUES ($1, 'Penilaian Ulang', 'MTK', 'SL5', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $3, 'X'),
                  ($2, 'Nilai Terbit', 'MTK', 'SL5', 60, 'OFFICIAL', TRUE, 'AKTIF', NULL, $3, 'X');`,
          [RS, RSPUB, periodId]
        );
        const pk = await migrator!.query<{ id: string; paket_id: string }>(`SELECT id::text AS id, paket_id FROM public.question_packages WHERE paket_id = ANY($1::text[]);`, [[RS, RSPUB]]);
        const pkId = new Map(pk.rows.map((r) => [r.paket_id, r.id]));
        await migrator!.query(
          `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
           ($1::uuid, $2, 'Q1', 1, 'PG', '<p>Q1</p>', 'a', 'b', 'c', 'd', 'A', 2, 'AKTIF'),
           ($1::uuid, $2, 'Q2', 2, 'PGK', '<p>Q2</p>', 'a', 'b', 'c', 'd', 'A,C', 3, 'AKTIF'),
           ($1::uuid, $2, 'Q3', 3, 'BS', '<p>Q3</p>', 'pernyataan 1', 'pernyataan 2', '', '', 'B,S', 4, 'AKTIF'),
           ($1::uuid, $2, 'Q4', 4, 'PG', '<p>Q4</p>', 'a', 'b', 'c', 'd', 'B', 1, 'AKTIF'),
           ($3::uuid, $4, 'P1', 1, 'PG', '<p>P1</p>', 'a', 'b', 'c', 'd', 'A', 1, 'AKTIF');`,
          [pkId.get(RS), RS, pkId.get(RSPUB), RSPUB]
        );
        const s1 = await mkAttempt(SESIR, RS, ID('STU1'), 'IN_PROGRESS');
        await ans(s1, 'Q1', { value: 'A' }, 'A');
        await ans(s1, 'Q2', { values: ['A'] }, 'A');
        await ans(s1, 'Q3', { values: ['B', 'B'] }, 'B,B');
        const s2 = await mkAttempt(SESIR, RS, ID('STU2'), 'IN_PROGRESS');
        await ans(s2, 'Q1', { value: 'B' }, 'B');
        await ans(s2, 'Q2', { values: ['A', 'C'] }, 'A,C');
        await ans(s2, 'Q3', { values: ['B', 'S'] }, 'B,S');
        await ans(s2, 'Q4', { value: 'B' }, 'B');
        const s3 = await mkAttempt(SESIR, RS, ID('STU3'), 'IN_PROGRESS');
        const pub = await mkAttempt(SESIR, RSPUB, ID('STU1'), 'IN_PROGRESS');
        await ans(pub, 'P1', { value: 'A' }, 'A');
        for (const id of [s1, s2, s3, pub]) await grade(id);
        Object.assign(att, { S1: s1, S2: s2, S3: s3, PUB: pub });
        // Imported/legacy-style result without per-item evidence (must never be reassessed until SL7 reconstruction)
        const leg = await mkAttempt(SESIR2, RS, ID('STU1'), 'SUBMITTED');
        att.LEG = leg;
        await migrator!.query(
          `INSERT INTO public.exam_results (id_hasil, attempt_id, mode, sesi_id, paket_id, id_siswa, nis, nama, kelas, mapel, ruang_id, waktu_mulai, waktu_selesai, jumlah_benar, jumlah_salah, tidak_dijawab, nilai, status)
           VALUES ($1, $2::uuid, 'OFFICIAL', $3, $4, $5, '', 'Siswa STU1', 'X-SL5', 'MTK', $6, now() - interval '2 hours', now() - interval '1 hour', 1, 0, 3, 20.00, 'SELESAI');`,
          [`HSL-${RUN_HEX}-LEG`, leg, SESIR2, RS, ID('STU1'), R_A]
        );
      });

      type Score = { nilai: string; b: number; s: number; k: number };
      const res = async (attemptId: string): Promise<Score | undefined> =>
        (
          await migrator!.query<Score>(
            `SELECT nilai::text AS nilai, jumlah_benar AS b, jumlah_salah AS s, tidak_dijawab AS k FROM public.exam_results WHERE attempt_id = $1::uuid;`,
            [attemptId]
          )
        ).rows[0];
      const vers = async (attemptId: string) =>
        (
          await migrator!.query<{ v: number; src: string; nilai: string }>(
            `SELECT version_no AS v, source AS src, nilai::text AS nilai FROM public.exam_result_score_versions WHERE attempt_id = $1::uuid ORDER BY version_no;`,
            [attemptId]
          )
        ).rows;
      const resultsHash = async () =>
        (
          await migrator!.query<{ h: string }>(
            `SELECT md5(string_agg(attempt_id::text || ':' || nilai::text || ':' || jumlah_benar || ':' || jumlah_salah || ':' || tidak_dijawab, ',' ORDER BY attempt_id)) AS h
               FROM public.exam_results WHERE paket_id = ANY($1::text[]);`,
            [[RS, RSPUB]]
          )
        ).rows[0]!.h;
      const originals = [att.S1!, att.S2!, att.S3!];
      const evidenceSnapshot = async () =>
        (
          await migrator!.query<{ a: string; e: string }>(
            `SELECT (SELECT string_agg(a.attempt_id::text || a.id_soal || a.legacy_answer || a.revision::text, ',' ORDER BY a.attempt_id, a.id_soal)
                       FROM public.exam_answers a WHERE a.attempt_id = ANY($1::uuid[])) AS a,
                    (SELECT string_agg(e.attempt_id::text || e.id_soal || e.item_status || e.earned_points::text || e.normalized_answer, ',' ORDER BY e.attempt_id, e.id_soal)
                       FROM public.exam_result_item_evidence e WHERE e.attempt_id = ANY($1::uuid[])) AS e;`,
            [originals]
          )
        ).rows[0]!;

      // The re-stated authoritative engine produced the exact historical scores plus evidence and version 1
      expect(await res(att.S1!)).toEqual({ nilai: '20.00', b: 1, s: 2, k: 1 });
      expect(await res(att.S2!)).toEqual({ nilai: '80.00', b: 3, s: 1, k: 0 });
      expect(await res(att.S3!)).toEqual({ nilai: '0.00', b: 0, s: 0, k: 4 });
      expect(await res(att.PUB!)).toEqual({ nilai: '100.00', b: 1, s: 0, k: 0 });
      const evS1 = await migrator!.query<{ id_soal: string; st: string; e: string }>(
        `SELECT id_soal, item_status AS st, earned_points::text AS e FROM public.exam_result_item_evidence WHERE attempt_id = $1::uuid ORDER BY id_soal;`,
        [att.S1]
      );
      expect(evS1.rows).toEqual([
        { id_soal: 'Q1', st: 'BENAR', e: '2.0000' },
        { id_soal: 'Q2', st: 'SALAH', e: '0.0000' },
        { id_soal: 'Q3', st: 'SALAH', e: '0.0000' },
        { id_soal: 'Q4', st: 'KOSONG', e: '0.0000' },
      ]);
      expect(await vers(att.S1!)).toEqual([{ v: 1, src: 'ORIGINAL_GRADING', nilai: '20.00' }]);
      const snap0 = await evidenceSnapshot();
      const h0 = await resultsHash();

      type Row = { attempt_id: string; classification: string; direction: string | null; proposed: Record<string, number> | null };
      const rowOf = (body: { rows: Row[] }, attemptId: string) => body.rows.find((r) => r.attempt_id === attemptId)!;
      const getPreview = (t: string, paket = RS) =>
        app.inject({ method: 'GET', url: `/api/scoring/reassessment/preview?paket_id=${paket}`, headers: { authorization: `Bearer ${t}` } });
      const bonusPreview = (t: string, ids: string[], action: 'GRANT' | 'REVOKE', paket = RS) =>
        app.inject({ method: 'POST', url: '/api/scoring/bonus/preview', headers: { authorization: `Bearer ${t}` }, payload: { paket_id: paket, id_soal: ids, action } });
      const commitBonus = (t: string, idem: string, ids: string[], action: 'GRANT' | 'REVOKE', sha: string, extra: Record<string, unknown> = {}, headers?: Record<string, string>) =>
        app.inject({
          method: 'POST',
          url: '/api/scoring/bonus/commit',
          headers: headers ?? acxHeaders(t, `${P}-${idem}`, PASS_STAFF),
          payload: { paket_id: RS, id_soal: ids, action, expected_preview_sha256: sha, reason: 'Soal cacat dan tidak sempat dikoreksi saat ujian', ...extra },
        });
      const execute = (t: string, idem: string, sha: string, maxItems?: number) =>
        app.inject({
          method: 'POST',
          url: '/api/scoring/reassessment/execute',
          headers: acxHeaders(t, `${P}-${idem}`, PASS_STAFF),
          payload: { paket_id: RS, expected_preview_sha256: sha, reason: 'Koreksi kunci setelah ujian', ...(maxItems ? { max_items: maxItems } : {}) },
        });
      const resume = (t: string, idem: string, id: string) =>
        app.inject({ method: 'POST', url: `/api/scoring/reassessment/runs/${id}/resume`, headers: acxHeaders(t, `${P}-${idem}`, PASS_STAFF), payload: {} });
      const lcr = async (soal: string, changes: Record<string, unknown>, idem: string, semantics?: Record<string, string>) => {
        const st = await app.inject({ method: 'GET', url: `/api/lcr/questions/state?paket_id=${RS}&id_soal=${soal}`, headers: { authorization: `Bearer ${gMtk}` } });
        expect(st.statusCode).toBe(200);
        const r = await app.inject({
          method: 'POST',
          url: '/api/lcr/questions/revise',
          headers: acxHeaders(gMtk, `${P}-${idem}`, PASS_STAFF),
          payload: { paket_id: RS, id_soal: soal, expected_content_sha256: String(st.json().content_sha256), changes, ...(semantics ? { option_semantics: semantics } : {}), reason: 'Koreksi pasca-ujian' },
        });
        expect(r.statusCode, `LCR ${idem}`).toBe(200);
        return r.json() as Record<string, unknown>;
      };

      // Authorization: Admin all subjects, Guru assigned subjects only; Pengawas/Siswa/'*'/other subject/simulation denied
      const denied: Array<[string, string]> = [
        [gBio, 'SCORING_SUBJECT_FORBIDDEN'],
        [gWild, 'SCORING_SUBJECT_FORBIDDEN'],
        [dual, 'SCORING_SUBJECT_FORBIDDEN'],
        [proc, 'SCORING_SUBJECT_FORBIDDEN'],
        [stu2, 'FORBIDDEN_ROLE'],
        [sim, 'ENV_SCOPE_MISMATCH'],
      ];
      for (const [t, code] of denied) {
        const r = await getPreview(t);
        expect(r.statusCode, code).toBe(403);
        expect(r.json().code).toBe(code);
      }
      expect((await getPreview(gMulti)).statusCode).toBe(200);
      expect((await getPreview(adm)).statusCode).toBe(200);
      // Read-only preview of the current state (no change to apply yet); never discloses keys or normalized answers
      const p0 = await getPreview(gMtk);
      expect(p0.statusCode).toBe(200);
      expect(p0.json()).toMatchObject({
        ok: true,
        read_only: true,
        results_modified: false,
        summary: { finalized_results: 4, executable_changes: 0, unchanged: 3, excluded_no_item_evidence: 1, ambiguous: 0 },
      });
      expect(rowOf(p0.json(), att.LEG!)).toMatchObject({ classification: 'EXCLUDED_NO_ITEM_EVIDENCE', proposed: null });
      expect(JSON.stringify(p0.json())).not.toMatch(/kunci|normalized_key|normalized_answer|k_norm|u_norm/);

      // Bonus simulation ("Simulasi Nilai"): wrong/blank -> full item credit, already-correct unchanged, never negative
      const bp1 = await bonusPreview(gMtk, ['Q2'], 'GRANT');
      expect(bp1.statusCode).toBe(200);
      expect(bp1.json().summary).toMatchObject({ increased: 2, decreased: 0, unchanged: 1, executable_changes: 2, excluded_no_item_evidence: 1 });
      expect(rowOf(bp1.json(), att.S1!)).toMatchObject({ classification: 'CHANGED', direction: 'INCREASED', proposed: { nilai: 50, jumlah_benar: 1, jumlah_salah: 2, tidak_dijawab: 1, total_points: 10 } });
      expect(rowOf(bp1.json(), att.S2!)).toMatchObject({ classification: 'UNCHANGED', proposed: { nilai: 80 } });
      expect(rowOf(bp1.json(), att.S3!)).toMatchObject({ direction: 'INCREASED', proposed: { nilai: 30, tidak_dijawab: 4 } });
      expect(await resultsHash()).toBe(h0);
      const sha1 = String(bp1.json().preview_sha256);

      // ACX: explicit confirmation required; other subjects / proctors denied by SQL, nothing written
      expect(
        (await commitBonus(gMtk, 'b-nc', ['Q2'], 'GRANT', sha1, {}, { authorization: `Bearer ${gMtk}`, 'idempotency-key': `${P}-b-nc` })).json().code
      ).toBe('CONFIRMATION_REQUIRED');
      expect((await commitBonus(gBio, 'b-bio', ['Q2'], 'GRANT', sha1)).json().code).toBe('SCORING_SUBJECT_FORBIDDEN');
      expect((await commitBonus(proc, 'b-proc', ['Q2'], 'GRANT', sha1)).json().code).toBe('SCORING_SUBJECT_FORBIDDEN');
      expect(await resultsHash()).toBe(h0);
      const c1 = await commitBonus(gMtk, 'b-1', ['Q2'], 'GRANT', sha1);
      expect(c1.statusCode).toBe(200);
      expect(c1.json()).toMatchObject({
        ok: true,
        run_kind: 'BONUS_GRANT',
        status: 'COMPLETED',
        total_items: 2,
        applied_items: 2,
        increased: 2,
        decreased: 0,
        idempotent_replay: false,
        student_notices_created: 0,
        bonus_policy: 'FULL_ITEM_CREDIT_ALL_ASSIGNED',
      });
      expect(await res(att.S1!)).toEqual({ nilai: '50.00', b: 1, s: 2, k: 1 });
      expect(await res(att.S2!)).toEqual({ nilai: '80.00', b: 3, s: 1, k: 0 });
      expect(await res(att.S3!)).toEqual({ nilai: '30.00', b: 0, s: 0, k: 4 });
      expect(await vers(att.S1!)).toEqual([
        { v: 1, src: 'ORIGINAL_GRADING', nilai: '20.00' },
        { v: 2, src: 'REASSESSMENT', nilai: '50.00' },
      ]);
      expect(await vers(att.S2!)).toEqual([{ v: 1, src: 'ORIGINAL_GRADING', nilai: '80.00' }]);
      // No double application: same Idempotency-Key replays; a new key with the same preview is a DB-level replay
      expect((await commitBonus(gMtk, 'b-1', ['Q2'], 'GRANT', sha1)).json()).toMatchObject({ idempotentReplay: true });
      expect((await commitBonus(gMtk, 'b-1-again', ['Q2'], 'GRANT', sha1)).json()).toMatchObject({ idempotent_replay: true, run_id: c1.json().run_id });
      expect(await vers(att.S1!)).toHaveLength(2);
      expect((await bonusPreview(gMtk, ['Q2'], 'GRANT')).json().code).toBe('BONUS_ALREADY_GRANTED');
      const dec1 = await migrator!.query<{ n: number; linked: boolean }>(
        `SELECT count(*)::int AS n, bool_and(run_id IS NOT NULL) AS linked FROM public.question_bonus_decisions WHERE paket_id = $1;`,
        [RS]
      );
      expect(dec1.rows[0]).toEqual({ n: 1, linked: true });
      const bonusAudit = await migrator!.query<{ ec: string; reauth: boolean; confirmed: boolean; role: string }>(
        `SELECT continuity_state_at_exec AS ec, reauth_verified AS reauth, confirmed_explicitly AS confirmed, actor_role AS role
           FROM public.operational_action_audit WHERE action_name = 'SCORING_BONUS_GRANT' AND actor_user_id = $1::uuid;`,
        [U.G_MTK]
      );
      expect(bonusAudit.rows.length).toBe(2);
      expect(bonusAudit.rows.every((r) => r.ec === 'INACTIVE' && r.reauth && r.confirmed && r.role === 'GURU')).toBe(true);

      // A finalization after the bonus decision applies it consistently (no forced submit / reopen)
      await fixtureTx('SL5-PG-07 late finalization', async () => {
        const late = await mkAttempt(SESIR2, RS, ID('STU2'), 'IN_PROGRESS');
        await ans(late, 'Q2', { values: ['A'] }, 'A');
        await grade(late);
        att.LATE = late;
      });
      expect(await res(att.LATE!)).toEqual({ nilai: '30.00', b: 0, s: 1, k: 3 });
      const lateEv = await migrator!.query<{ bonus: boolean; st: string; e: string }>(
        `SELECT bonus_applied AS bonus, item_status AS st, earned_points::text AS e FROM public.exam_result_item_evidence WHERE attempt_id = $1::uuid AND id_soal = 'Q2';`,
        [att.LATE]
      );
      expect(lateEv.rows[0]).toEqual({ bonus: true, st: 'SALAH', e: '3.0000' });

      // Stale preview rejection: an answer-key correction after the preview invalidates it
      const sha4 = String((await bonusPreview(gMtk, ['Q4'], 'GRANT')).json().preview_sha256);
      const hBeforeKey = await resultsHash();
      const k1 = await lcr('Q1', { kunci_jawaban: 'B' }, 'rs-key-q1');
      expect(k1).toMatchObject({ change_kind: 'ANSWER_KEY_ONLY', reassessment_status: 'REVIEWED_REASSESSMENT_AVAILABLE', student_notices_created: 0, results_modified: false });
      expect(await resultsHash()).toBe(hBeforeKey);
      const stale = await commitBonus(gMtk, 'b-stale', ['Q4'], 'GRANT', sha4);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('REASSESSMENT_PREVIEW_STALE');

      // Corrected-key reassessment of already finalized attempts: scores move both ways, only after review
      const p1 = await getPreview(gMtk);
      expect(p1.json().summary).toMatchObject({ executable_changes: 2, increased: 1, decreased: 1, unchanged: 2, excluded_no_item_evidence: 1, ambiguous: 0 });
      expect(rowOf(p1.json(), att.S1!)).toMatchObject({ direction: 'DECREASED', proposed: { nilai: 30, jumlah_benar: 0, jumlah_salah: 3, tidak_dijawab: 1 } });
      expect(rowOf(p1.json(), att.S2!)).toMatchObject({ direction: 'INCREASED', proposed: { nilai: 100, jumlah_benar: 4, jumlah_salah: 0, tidak_dijawab: 0 } });
      // Bounded batch (1 item) -> truthful PARTIAL; a scoring-state change before resuming aborts the rest safely
      const e1 = await execute(gMtk, 'rs-exec-1', String(p1.json().preview_sha256), 1);
      expect(e1.json()).toMatchObject({ ok: true, run_kind: 'RESCORE_CURRENT_STATE', status: 'PARTIAL', total_items: 2, applied_items: 1, pending_items: 1 });
      const runId = String(e1.json().run_id);
      const k4 = await lcr('Q4', { kunci_jawaban: 'A' }, 'rs-key-q4');
      expect(k4).toMatchObject({ reassessment_status: 'REVIEWED_REASSESSMENT_AVAILABLE' });
      const r1 = await resume(gMtk, 'rs-resume-1', runId);
      expect(r1.json()).toMatchObject({ status: 'STALE_ABORTED', applied_items: 1, stale_items: 1, pending_items: 0, stale_reason: 'SCORING_STATE_CHANGED' });
      expect((await resume(gMtk, 'rs-resume-2', runId)).json()).toMatchObject({ status: 'STALE_ABORTED', idempotent_replay: true });
      const runView = await app.inject({ method: 'GET', url: `/api/scoring/reassessment/runs/${runId}`, headers: { authorization: `Bearer ${gMtk}` } });
      expect((runView.json().items as Array<{ status: string }>).map((i) => i.status).sort()).toEqual(['APPLIED', 'STALE_SKIPPED']);
      const p2 = await getPreview(gMtk);
      const e2 = await execute(gMtk, 'rs-exec-2', String(p2.json().preview_sha256));
      expect(e2.json()).toMatchObject({ status: 'COMPLETED', pending_items: 0, stale_items: 0 });
      expect(e2.json().applied_items).toBe(p2.json().summary.executable_changes);
      expect(await res(att.S1!)).toEqual({ nilai: '30.00', b: 0, s: 3, k: 1 });
      expect(await res(att.S2!)).toEqual({ nilai: '90.00', b: 3, s: 1, k: 0 });
      expect(await res(att.S3!)).toEqual({ nilai: '30.00', b: 0, s: 0, k: 4 });
      expect(await res(att.LATE!)).toEqual({ nilai: '30.00', b: 0, s: 1, k: 3 });
      expect(await res(att.LEG!)).toEqual({ nilai: '20.00', b: 1, s: 0, k: 3 });

      // Option meaning change affecting finalized answers is ambiguous: flagged, never reinterpreted or executed
      const m3 = await lcr('Q3', { opsi_a: 'pernyataan 1 (diperbaiki)' }, 'rs-mean-q3', { A: 'MEANING_CHANGED' });
      expect(m3).toMatchObject({ change_kind: 'VISIBLE_CONTENT', reassessment_status: 'OWNER_POLICY_DECISION_REQUIRED' });
      const p3 = await getPreview(gMtk);
      expect(rowOf(p3.json(), att.S1!)).toMatchObject({ classification: 'AMBIGUOUS_OPTION_SEMANTICS_CHANGED', proposed: null });
      expect(rowOf(p3.json(), att.S2!).classification).toBe('AMBIGUOUS_OPTION_SEMANTICS_CHANGED');
      expect(p3.json().summary).toMatchObject({ ambiguous: 2, executable_changes: 0 });
      const hAmb = await resultsHash();
      const e3 = await execute(gMtk, 'rs-exec-amb', String(p3.json().preview_sha256));
      expect(e3.json()).toMatchObject({ status: 'COMPLETED', total_items: 0, applied_items: 0, ambiguous: 2 });
      expect(await resultsHash()).toBe(hAmb);
      // Bonus is the approved treatment of a defective item: it resolves the ambiguity (full credit for every assignee)
      const bp3 = await bonusPreview(gMtk, ['Q3'], 'GRANT');
      expect(bp3.json().summary).toMatchObject({ ambiguous: 0, increased: 3, decreased: 0, unchanged: 1, excluded_no_item_evidence: 1 });
      const c3 = await commitBonus(gMtk, 'b-3', ['Q3'], 'GRANT', String(bp3.json().preview_sha256));
      expect(c3.json()).toMatchObject({ status: 'COMPLETED', applied_items: 3, increased: 3 });
      expect(await res(att.S1!)).toEqual({ nilai: '70.00', b: 0, s: 3, k: 1 });
      expect(await res(att.S2!)).toEqual({ nilai: '90.00', b: 3, s: 1, k: 0 });
      expect(await res(att.S3!)).toEqual({ nilai: '70.00', b: 0, s: 0, k: 4 });
      expect(await res(att.LATE!)).toEqual({ nilai: '70.00', b: 0, s: 1, k: 3 });

      // An erroneous bonus is corrected only through the same confirmed, audited workflow (versioned, never silent)
      const bpr = await bonusPreview(gMtk, ['Q2'], 'REVOKE');
      expect(bpr.json().summary).toMatchObject({ decreased: 3, increased: 0, unchanged: 1 });
      const cr = await commitBonus(gMtk, 'b-rev', ['Q2'], 'REVOKE', String(bpr.json().preview_sha256), { reason: 'Bonus Q2 keliru; dikoreksi lewat alur yang sama' });
      expect(cr.json()).toMatchObject({ run_kind: 'BONUS_REVOKE', status: 'COMPLETED', applied_items: 3, decreased: 3 });
      expect(await res(att.S1!)).toEqual({ nilai: '40.00', b: 0, s: 3, k: 1 });
      expect(await res(att.S2!)).toEqual({ nilai: '90.00', b: 3, s: 1, k: 0 });
      const q2dec = await migrator!.query<{ v: number; a: string }>(
        `SELECT version_no AS v, action AS a FROM public.question_bonus_decisions WHERE paket_id = $1 AND id_soal = 'Q2' ORDER BY version_no;`,
        [RS]
      );
      expect(q2dec.rows).toEqual([
        { v: 1, a: 'GRANT' },
        { v: 2, a: 'REVOKE' },
      ]);
      expect((await bonusPreview(gMtk, ['Q2'], 'REVOKE')).json().code).toBe('BONUS_NOT_ACTIVE');

      // Published scores (show_score_after_submit) are an explicit owner policy: excluded, fail closed
      const pp = await getPreview(gMtk, RSPUB);
      expect(pp.json().summary).toMatchObject({ finalized_results: 1, excluded_published_score_policy_required: 1, executable_changes: 0 });
      expect(rowOf((await bonusPreview(gMtk, ['P1'], 'GRANT', RSPUB)).json(), att.PUB!).classification).toBe('EXCLUDED_PUBLISHED_SCORE_POLICY_REQUIRED');
      expect(await res(att.PUB!)).toEqual({ nilai: '100.00', b: 1, s: 0, k: 0 });

      // "Riwayat Penilaian": every decision and run is versioned and attributable; previous scores preserved
      const hist = await app.inject({ method: 'GET', url: `/api/scoring/history?paket_id=${RS}`, headers: { authorization: `Bearer ${gMtk}` } });
      expect((hist.json().bonus_decisions as unknown[]).length).toBe(3);
      expect((hist.json().runs as unknown[]).length).toBeGreaterThanOrEqual(6);
      const s1ResultId = (await migrator!.query<{ id: string }>(`SELECT id::text AS id FROM public.exam_results WHERE attempt_id = $1::uuid;`, [att.S1])).rows[0]!.id;
      const sv = await app.inject({ method: 'GET', url: `/api/scoring/results/${s1ResultId}/versions`, headers: { authorization: `Bearer ${gMtk}` } });
      const svList = sv.json().versions as Array<{ version_no: number; source: string; nilai: number }>;
      expect(svList[0]).toMatchObject({ version_no: 1, source: 'ORIGINAL_GRADING', nilai: 20 });
      expect(svList.at(-1)).toMatchObject({ source: 'REASSESSMENT', nilai: 40 });
      expect(svList.map((v) => v.version_no)).toEqual(svList.map((_, i) => i + 1));
      expect((await app.inject({ method: 'GET', url: `/api/scoring/results/${s1ResultId}/versions`, headers: { authorization: `Bearer ${gBio}` } })).json().code).toBe('SCORING_SUBJECT_FORBIDDEN');
      // Original answers and grading evidence are untouched by every reassessment and bonus decision
      expect(await evidenceSnapshot()).toEqual(snap0);

      // Reference-aware deletion guard: graded/revised/bonus questions cannot be deleted (archive instead)
      const del = await app.inject({ method: 'DELETE', url: `/api/database/records/questions?paket_id=eq.${RS}&id_soal=eq.Q1`, headers: acxHeaders(adm, `${P}-rs-del-q1`, PASS_STAFF) });
      expect(del.statusCode).toBe(409);
      expect(del.json().code).toBe('23503');
      await expect(migrator!.query(`DELETE FROM public.questions WHERE paket_id = $1 AND id_soal = 'Q2';`, [RS])).rejects.toMatchObject({ code: '23503' });
      expect((await migrator!.query(`SELECT id_soal FROM public.questions WHERE paket_id = $1 ORDER BY id_soal;`, [RS])).rows).toHaveLength(4);

      // Restricted DB probes (F29): the same SQL capability denies other subjects, students and simulation sessions
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.G_BIO, 'GURU', 'OFFICIAL'), async (c) => {
        const r = await c.query<{ res: Record<string, unknown> }>(
          `SELECT public.rpc_sl5_bonus_commit($1, ARRAY['Q4'], 'GRANT', $2, 'percobaan lintas mapel', NULL) AS res;`,
          [RS, 'a'.repeat(64)]
        );
        expect(r.rows[0]!.res).toMatchObject({ ok: false, error_code: 'SCORING_SUBJECT_FORBIDDEN' });
      });
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.STU2, 'SISWA', 'OFFICIAL'), async (c) => {
        await expectSqlStateInSavepoint(c, 'sp_score_versions', `SELECT * FROM public.exam_result_score_versions LIMIT 1;`, [], '42501');
        await expectSqlStateInSavepoint(c, 'sp_item_evidence', `SELECT * FROM public.exam_result_item_evidence LIMIT 1;`, [], '42501');
        const r = await c.query<{ res: Record<string, unknown> }>(`SELECT public.rpc_sl5_reassessment_preview($1) AS res;`, [RS]);
        expect(r.rows[0]!.res).toMatchObject({ ok: false, error_code: 'SCORING_SUBJECT_FORBIDDEN' });
      });
      await withRestrictedRollbackTx(pool!, await activeClaims(migrator!, U.SIM, 'ADMIN', 'SIMULATION'), async (c) => {
        await expectSqlStateInSavepoint(c, 'sp_sim_scoring', `SELECT public.rpc_sl5_reassessment_preview($1);`, [RS], '42501', 'Sesi simulasi dilarang');
      });
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);
});
