import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg, { type Client as PgClient, type Pool as PgPool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPasswordArgon2id } from '../src/auth/password.js';
import { ISOLATED_SL2_DB_PORT, loadLocalEnvFileIfPresent, validateEnv } from '../src/config/env.js';
import { createVerifiedDisposableTestDatabase, dropVerifiedDisposableTestDatabase } from '../src/db/disposableTestDb.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { createRuntimePool } from '../src/db/pool.js';
import { runStandaloneMigrations } from '../src/scripts/migrate.js';

/**
 * SL6 final enhancement — native PostgreSQL 16 acceptance suite for migration step 31 (run-scoped disposable DB,
 * SYNTHETIC fixtures only; never official students, questions, answer keys or media).
 * F29 model: privileged fixture preparation via mas_migrator (committed only where cross-connection visibility is
 * required), every untrusted action through the real HTTP app -> mas_app_runtime -> SET LOCAL ROLE authenticated.
 * Raw unlock secrets (6-digit code, QR secret) are held in memory only and never printed in diagnostics.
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
const P = `SL6-SYN-${RUN_HEX}`;
const LOWER = P.toLowerCase();
const PASS_STAFF = 'StaffSl6#2026!';
const PASS_STU = 'StuSl6#2026!';
const QR_RE = /^MGU1\.(\d{6})\.([0-9A-F]{32})$/;

const U = {
  ADM: crypto.randomUUID(),
  PROC: crypto.randomUUID(),
  PROC2: crypto.randomUUID(),
  G_MTK: crypto.randomUUID(),
  G_BIO: crypto.randomUUID(),
  STU1: crypto.randomUUID(),
  STU2: crypto.randomUUID(),
  STU3: crypto.randomUUID(),
};
type Key = keyof typeof U;
const ID = (k: Key) => `${P}-${k}`;
const PR = `${P}-PR`;
const PR2 = `${P}-PR2`;
const R_A = `${P}-RA`;
const R_B = `${P}-RB`;
const R_C = `${P}-RC`;
const SESI = `${P}-SESI`;
const SESI_TOKEN = `S6A${RUN_HEX}`;
const PK = { MTK: `${P}-MTK`, DRAFT: `${P}-DRAFT`, BIO: `${P}-BIO` };

type App = ReturnType<typeof buildApp>;
interface Res {
  statusCode: number;
  body: string;
  json: () => Record<string, unknown>;
}

// Safe diagnostics: status + machine code + bounded message; never tokens, QR payloads, passwords or answer keys.
function diag(label: string, res: Res): string {
  let code = 'NONE';
  let msg: string;
  try {
    const j = JSON.parse(res.body) as Record<string, unknown>;
    code = String(j.code ?? j.error_code ?? j.error ?? 'NONE');
    msg = typeof j.message === 'string' && !/MGU1|\b\d{6}\b/.test(j.message) ? j.message.slice(0, 160) : '';
  } catch {
    msg = 'NON_JSON';
  }
  return `[${label}] HTTP ${res.statusCode} code=${code} ${msg}`;
}
function expectHttp(label: string, res: Res, status: number, code?: string): Record<string, unknown> {
  expect(res.statusCode, diag(label, res)).toBe(status);
  const j = res.json();
  if (code !== undefined) expect(String(j.code ?? j.error_code ?? j.error), diag(label, res)).toBe(code);
  return j;
}
const acx = (token: string, idem: string) => ({ authorization: `Bearer ${token}`, 'x-action-confirmed': 'true', 'idempotency-key': idem });

describe('SL6 PostgreSQL 16 native suite — unlock QR/token, recovery context, publication gate, period duplication, revision history', () => {
  let createdDb: Awaited<ReturnType<typeof createVerifiedDisposableTestDatabase>> | undefined;
  let migrator: PgClient | undefined;
  let pool: PgPool | undefined;
  let env: ReturnType<typeof validateEnv> | undefined;
  let periodId = '';
  const attempts: Partial<Record<'STU1' | 'STU2' | 'STU3', string>> = {};

  const appFor = (): App => buildApp({ config: env!, pool: pool!, logger: false, mediaStore: null, realtime: { notifications: false } });

  // Single Active Session: every synthetic account logs in exactly once per run; the session is reused.
  const ROLE_HINT: Record<Key, string> = {
    ADM: 'ADMIN',
    PROC: 'PENGAWAS',
    PROC2: 'PENGAWAS',
    G_MTK: 'GURU',
    G_BIO: 'GURU',
    STU1: 'SISWA',
    STU2: 'SISWA',
    STU3: 'SISWA',
  };
  const tokens = new Map<Key, string>();
  async function tok(key: Key): Promise<string> {
    const cached = tokens.get(key);
    if (cached) return cached;
    const app = appFor();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: ID(key), password: key.startsWith('STU') ? PASS_STU : PASS_STAFF, role_hint: ROLE_HINT[key], device_id: `sl6-${key.toLowerCase()}-${RUN_HEX.toLowerCase()}` },
      });
      expect(res.statusCode, `login ${key}`).toBe(200);
      const t = res.json().accessToken as string;
      tokens.set(key, t);
      return t;
    } finally {
      await app.close();
    }
  }
  const nonce = (k: string) => `nonce-sl6-${k}-fixture-${RUN_HEX.toLowerCase()}-0123456789abcdef`;

  /** Committed privileged fixture step (needed so the separate runtime connection sees it). */
  async function fixture(label: string, sql: string, values: unknown[]): Promise<number> {
    await migrator!.query('BEGIN');
    try {
      await migrator!.query(`SELECT set_config('lock_timeout', '5000ms', true), set_config('statement_timeout', '20000ms', true);`);
      const r = await migrator!.query(sql, values);
      await migrator!.query('COMMIT');
      return r.rowCount ?? 0;
    } catch (err) {
      await migrator!.query('ROLLBACK').catch(() => undefined);
      throw new Error(`fixture ${label} failed: ${(err as Error).message.slice(0, 200)}`, { cause: err });
    }
  }
  const vs = async (att: string) =>
    (
      await migrator!.query<{
        is_blocked: boolean;
        active_token_hash: string | null;
        active_qr_hash: string | null;
        failed_token_attempts: number;
        unlock_last_state: string | null;
        unlock_issuer_role: string | null;
        pending_reason: string | null;
        violation_count: number;
      }>(
        `SELECT is_blocked, active_token_hash, active_qr_hash, failed_token_attempts, unlock_last_state, unlock_issuer_role, pending_reason, violation_count
           FROM public.violation_states WHERE attempt_id = $1::uuid;`,
        [att]
      )
    ).rows[0]!;
  /** Synthetic re-entry lock (REENTRY has no quota), committed so the app connection sees it. */
  const reblock = (att: string) =>
    fixture('reblock', `UPDATE public.violation_states SET is_blocked = TRUE, pending_reason = 'REENTRY_REQUIRED' WHERE attempt_id = $1::uuid;`, [att]);

  async function issue(app: App, who: Key, att: string, idem: string, purpose = 'REENTRY', ttl?: number) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_sl6_issue_exam_unlock',
      headers: acx(await tok(who), `${P}-${idem}`),
      payload: { p_attempt_id: att, p_purpose: purpose, p_reason_code: 'PROCTOR_INSPECTION_CLEARED', ...(ttl ? { p_ttl_seconds: ttl } : {}) },
    });
    return res as unknown as Res;
  }
  async function redeemQr(app: App, who: Key, att: string, payload: string) {
    return (await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_sl6_redeem_exam_unlock_qr',
      headers: { authorization: `Bearer ${await tok(who)}` },
      payload: { p_attempt_id: att, p_qr_payload: payload, p_new_continuity_nonce: nonce(`${who}-qr-${crypto.randomBytes(3).toString('hex')}`) },
    })) as unknown as Res;
  }
  async function redeemCode(app: App, who: Key, att: string, code: string) {
    return (await app.inject({
      method: 'POST',
      url: '/api/exam/proctor-token/redeem',
      headers: { authorization: `Bearer ${await tok(who)}` },
      payload: { attempt_id: att, token_code: code, new_continuity_nonce: nonce(`${who}-code-${crypto.randomBytes(3).toString('hex')}`) },
    })) as unknown as Res;
  }
  async function asRestricted<T>(who: Key, appRole: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    await tok(who);
    const sess = await migrator!.query<{ id: string }>(
      `SELECT s.id::text AS id FROM auth.sessions s
        WHERE s.user_id = $1::uuid AND s.status = 'ACTIVE' AND s.fenced_at IS NULL AND s.expires_at > now();`,
      [U[who]]
    );
    expect(sess.rows, `active session for ${who}`).toHaveLength(1);
    const claims = { sub: U[who], role: 'authenticated', app_role: appRole, sid: sess.rows[0]!.id, env: 'OFFICIAL' };
    const client = await pool!.connect();
    let out: T | undefined;
    let failure: unknown;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('lock_timeout', '5000ms', true), set_config('statement_timeout', '20000ms', true);`);
      const who0 = await client.query<{ c: string }>(`SELECT current_user::text AS c;`);
      expect(who0.rows[0]!.c).toBe('mas_app_runtime');
      await client.query('SET LOCAL ROLE authenticated;');
      await client.query(
        `SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), set_config('request.jwt.claim.role', 'authenticated', true);`,
        [JSON.stringify(claims), claims.sub]
      );
      out = await fn(client);
    } catch (err) {
      failure = err;
    }
    await client.query('ROLLBACK').catch(() => undefined);
    await client.query('DISCARD ALL').catch(() => undefined);
    client.release();
    if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
    return out as T;
  }
  /** Expects SQLSTATE 42501 from the call inside a savepoint (the surrounding rolled-back tx stays usable). */
  async function expectDenied(c: PoolClient, sp: string, sql: string, values: unknown[]): Promise<void> {
    await c.query(`SAVEPOINT ${sp};`);
    let err: unknown;
    try {
      await c.query(sql, values);
    } catch (e) {
      err = e;
    }
    await c.query(`ROLLBACK TO SAVEPOINT ${sp};`);
    expect((err as { code?: string } | undefined)?.code, sp).toBe('42501');
  }

  const rpc = async (app: App, who: Key, name: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    (await app.inject({
      method: 'POST',
      url: `/api/database/rpc/${name}`,
      headers: { authorization: `Bearer ${await tok(who)}`, ...headers },
      payload,
    })) as unknown as Res;

  beforeAll(async () => {
    const bootstrapPassword = process.env.MAS_PG_BOOTSTRAP_PASSWORD;
    const migratorPassword = process.env.MAS_PG_MIGRATOR_PASSWORD;
    const runtimePassword = process.env.MAS_PG_RUNTIME_PASSWORD;
    const maintenancePassword = process.env.MAS_PG_MAINTENANCE_PASSWORD;
    expect(bootstrapPassword && migratorPassword && runtimePassword && maintenancePassword).toBeTruthy();

    createdDb = await createVerifiedDisposableTestDatabase({ host: dbHost, port: dbPort, bootstrapPassword: bootstrapPassword! });
    const migRun = await runStandaloneMigrations({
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
    expect(migRun.totalSteps).toBe(APPROVED_MIGRATION_MANIFEST.length);

    env = validateEnv({
      ...process.env,
      NODE_ENV: 'test',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: '3106',
      MAS_DB_HOST: dbHost,
      MAS_DB_PORT: String(dbPort),
      MAS_DB_NAME: createdDb.databaseName,
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: runtimePassword!,
      MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
      MAS_BOOTSTRAP_SECRET: 'DISABLED',
    });
    pool = createRuntimePool(env.db);
    migrator = new Client({ host: dbHost, port: dbPort, database: createdDb.databaseName, user: 'mas_migrator', password: migratorPassword! });
    await migrator.connect();
    const who = await migrator.query<{ c: string; s: string }>(`SELECT current_user::text AS c, session_user::text AS s;`);
    expect(who.rows[0]).toEqual({ c: 'mas_migrator', s: 'mas_migrator' });
    // Step 31 is recorded in the ledger after the 30 host-accepted steps.
    const ledger = await migrator.query<{ n: number; last: string }>(
      `SELECT count(*)::int AS n, max(migration_name) FILTER (WHERE seq_no = 31) AS last FROM mas_meta.schema_migrations;`
    );
    expect(ledger.rows[0]!.n).toBe(APPROVED_MIGRATION_MANIFEST.length);
    expect(ledger.rows[0]!.last).toBe('0011_sl6_unlock_qr_revision_history_publication_and_period.sql');

    const staffHash = await hashPasswordArgon2id(PASS_STAFF);
    const stuHash = await hashPasswordArgon2id(PASS_STU);
    await migrator.query('BEGIN');
    try {
      const pRes = await migrator.query<{ period_id: string }>(
        `SELECT period_id FROM public.exam_periods WHERE is_current = TRUE AND status = 'AKTIF' ORDER BY updated_at DESC LIMIT 1;`
      );
      periodId = pRes.rows[0]!.period_id;
      const roles: Record<Key, string> = { ADM: 'ADMIN', PROC: 'PENGAWAS', PROC2: 'PENGAWAS', G_MTK: 'GURU', G_BIO: 'GURU', STU1: 'SISWA', STU2: 'SISWA', STU3: 'SISWA' };
      for (const k of Object.keys(U) as Key[]) {
        await migrator.query(
          `INSERT INTO auth.users (id, email, email_verified, profile, password_hash, password_algo, auth_version, account_env)
           VALUES ($1, $2, TRUE, jsonb_build_object('name', $3::text, 'username', $4::text), $5, 'argon2id', 1, 'OFFICIAL');`,
          [U[k], `sl6.${k.toLowerCase()}.${RUN_HEX.toLowerCase()}@mas.synthetic.local`, `Sintetis ${k}`, `${LOWER}_${k.toLowerCase()}`, roles[k] === 'SISWA' ? stuHash : staffHash]
        );
        await migrator.query(
          `INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, $2, $3, TRUE, FALSE);`,
          [U[k], roles[k], ID(k)]
        );
      }
      const roomNo = 400000 + (Number.parseInt(RUN_HEX, 16) % 500000);
      await migrator.query(
        `INSERT INTO public.physical_rooms (physical_room_id, period_id, room_number, kode_ruang_fisik, nama_ruang_fisik, kapasitas_fisik, kapasitas_status, status)
         VALUES ($1, $3, $4, $1, 'Ruang Fisik SL6', 36, 'ADMIN_VERIFIED', 'AKTIF'), ($2, $3, $5, $2, 'Ruang Fisik SL6 Lain', 36, 'ADMIN_VERIFIED', 'AKTIF');`,
        [PR, PR2, periodId, roomNo, roomNo + 1]
      );
      await migrator.query(
        `INSERT INTO public.rooms (ruang_id, kode_ruang, nama_ruang, kapasitas, physical_room_id, period_id, group_slot, status)
         VALUES ($1, $1, 'Ruang SL6-A', 18, $4, $6, 'A', 'AKTIF'), ($2, $2, 'Ruang SL6-B', 18, $4, $6, 'B', 'AKTIF'),
                ($3, $3, 'Ruang SL6-C', 18, $5, $6, 'A', 'AKTIF');`,
        [R_A, R_B, R_C, PR, PR2, periodId]
      );
      await migrator.query(`UPDATE public.physical_rooms SET group_a_ruang_id = $1, group_b_ruang_id = $2 WHERE physical_room_id = $3;`, [R_A, R_B, PR]);
      await migrator.query(`UPDATE public.physical_rooms SET group_a_ruang_id = $1 WHERE physical_room_id = $2;`, [R_C, PR2]);
      const staff: Array<[Key, boolean, boolean, string[]]> = [
        ['PROC', false, true, []],
        ['PROC2', false, true, []],
        ['G_MTK', true, false, ['MTK']],
        ['G_BIO', true, false, ['BIO']],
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
           VALUES ($1, $2, $3, $4, 'X-SL6', $5, 'AKTIF', 'ACTIVE', $6, $7);`,
          [U[k], ID(k), `${P}-NIS-${k}`, `Siswa ${k}`, `${LOWER}_${k.toLowerCase()}`, R_A, PR]
        );
      }
      await migrator.query(
        `INSERT INTO public.exam_sessions (sesi_id, kode_sesi, nama_sesi, tanggal, jam_mulai, jam_selesai, durasi_menit, token, show_score_after_submit, status, period_id)
         VALUES ($1, $1, 'Sesi SL6',
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::date,
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          ((now() - interval '10 minutes') AT TIME ZONE 'Asia/Jakarta')::time(0),
          120, $2, FALSE, 'AKTIF', $3);`,
        [SESI, SESI_TOKEN, periodId]
      );
      await migrator.query(
        `INSERT INTO public.question_packages (paket_id, nama_paket, mapel, deskripsi, durasi_menit, mode_default, show_score_after_submit, status, owner_staff_id, period_id, grade)
         VALUES ($1, 'MTK SL6', 'MTK', 'SL6', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $4, 'X'),
                ($2, 'MTK Draft SL6', 'MTK', 'SL6', 60, 'OFFICIAL', FALSE, 'DRAFT', NULL, $4, 'X'),
                ($3, 'BIO SL6', 'BIO', 'SL6', 60, 'OFFICIAL', FALSE, 'AKTIF', NULL, $4, 'X');`,
        [PK.MTK, PK.DRAFT, PK.BIO, periodId]
      );
      const pk = await migrator.query<{ id: string; paket_id: string }>(`SELECT id, paket_id FROM public.question_packages WHERE paket_id = ANY($1::text[]);`, [Object.values(PK)]);
      const pkId = new Map(pk.rows.map((r) => [r.paket_id, r.id]));
      await migrator.query(
        `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) VALUES
         ($1, $2, 'SOAL-1', 1, 'PG', '<p>2 + 2 = ?</p>', '3', '4', '5', '6', 'B', 10, 'AKTIF'),
         ($1, $2, 'SOAL-2', 2, 'PGK', '<p>Bilangan genap?</p>', '2', '3', '4', '5', 'A,C', 10, 'AKTIF'),
         ($1, $2, 'SOAL-3', 3, 'BS', '<p>Nilai kebenaran</p>', '1 lebih dari 0', '2 kurang dari 1', '', '', 'BENAR,SALAH', 10, 'AKTIF'),
         ($3, $4, 'SOAL-1', 1, 'PG', '<p>&nbsp;</p>', '1', '2', '', '', 'A', 10, 'AKTIF'),
         ($3, $4, 'SOAL-3', 3, 'PG', '<p>Lengkap</p>', '1', '2', '', '', 'A', 10, 'AKTIF');`,
        [pkId.get(PK.MTK), PK.MTK, pkId.get(PK.DRAFT), PK.DRAFT]
      );
      // A legacy row that predates the write-time key guard (simulated in this disposable DB only): its key points to an
      // empty option. The guard is re-enabled inside the same transaction.
      await migrator.query(`ALTER TABLE public.questions DISABLE TRIGGER trg_guard_questions;`);
      await migrator.query(
        `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status)
         VALUES ($1, $2, 'SOAL-2', 2, 'PG', '<p>Kunci menunjuk opsi kosong</p>', '1', '2', '', '', 'D', 10, 'AKTIF');`,
        [pkId.get(PK.DRAFT), PK.DRAFT]
      );
      await migrator.query(`ALTER TABLE public.questions ENABLE TRIGGER trg_guard_questions;`);
      await migrator.query(
        `INSERT INTO public.exam_participants (peserta_id, sesi_id, id_siswa, paket_id, mapel, ruang_id, status, pilihan_status, period_id) VALUES
         ($1, $4, $5, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10), ($2, $4, $6, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10), ($3, $4, $7, $8, 'MTK', $9, 'AKTIF', 'AKTIF', $10);`,
        [`${P}-PST1`, `${P}-PST2`, `${P}-PST3`, SESI, ID('STU1'), ID('STU2'), ID('STU3'), PK.MTK, R_A, periodId]
      );
      // PROC supervises the physical room of R_A/R_B; PROC2 supervises a different physical room in the same session.
      await migrator.query(
        `INSERT INTO public.proctor_session_assignments (id_penugasan, sesi_id, id_pengawas, ruang_id, status, period_id)
         VALUES ($1, $3, $4, $6, 'AKTIF', $7), ($2, $3, $5, $8, 'AKTIF', $7);`,
        [`${P}-ASG1`, `${P}-ASG2`, SESI, ID('PROC'), ID('PROC2'), R_A, periodId, R_C]
      );
      await migrator.query('COMMIT');
    } catch (err) {
      await migrator.query('ROLLBACK').catch(() => undefined);
      throw err;
    }

    // Start three synthetic official attempts through the real exam engine.
    const app = appFor();
    try {
      for (const k of ['STU1', 'STU2', 'STU3'] as const) {
        const s = (await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_start_official_exam',
          headers: { authorization: `Bearer ${await tok(k)}` },
          payload: { p_sesi_id: SESI, p_paket_id: PK.MTK, p_session_token: SESI_TOKEN, p_continuity_nonce: nonce(k) },
        })) as unknown as Res;
        const j = expectHttp(`start ${k}`, s, 200);
        attempts[k] = String((j.attempt as { id?: string } | undefined)?.id ?? j.attempt_id);
        expect(attempts[k]).toMatch(/^[0-9a-f-]{36}$/);
      }
    } finally {
      await app.close();
    }
  }, 120_000);

  afterAll(async () => {
    const failures: string[] = [];
    if (pool && env) {
      const app = appFor();
      for (const [key, t] of tokens) {
        try {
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
    if (failures.length > 0) throw new Error(`SL6 PG suite cleanup failed: ${failures.join(' | ')}`);
  }, 60_000);

  it('SL6-PG-01: one single-use authorization shared by manual token and QR — hashed at rest, never audited, owner-bound, consumed once', async () => {
    const app = appFor();
    try {
      const att = attempts.STU1!;
      const stu = await tok('STU1');
      // Real violation lock through the accepted SL4 engine.
      const sig = (await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: `Bearer ${stu}` },
        payload: { attempt_id: att, expected_reset_count: 0, event_uuid: crypto.randomUUID(), event_category: 'VIOLATION_SIGNAL', signal_code: 'TAB_SWITCH_DETECTED', client_type: 'WEB_BROWSER', signals: { visibility_hidden_ms: 4200 } },
      })) as unknown as Res;
      expect(expectHttp('violation signal', sig, 200).server_verdict).toBe('GRACE_PENDING');
      const incident = (await migrator!.query<{ id: string; wait_ms: number }>(
        "SELECT id, GREATEST(0, ceil(EXTRACT(EPOCH FROM (release_margin_until-clock_timestamp()))*1000))::int AS wait_ms FROM public.exam_violation_incidents WHERE attempt_id=$1 AND status='PENDING'",
        [att],
      )).rows[0];
      expect(incident).toBeDefined();
      expect(incident!.wait_ms).toBeLessThan(40_000);
      await new Promise((resolve) => setTimeout(resolve, incident!.wait_ms + 40));
      const finalized = expectHttp('finalize grace', await rpc(app, 'STU1', 'rpc_finalize_violation_grace', { p_attempt_id: att, p_reason: 'TAB_SWITCH_DETECTED', p_final_answers: [], p_expected_reset_count: 0, p_continuity_nonce: nonce('STU1'), p_incident_id: incident!.id }), 200);
      expect(finalized.is_blocked).toBe(true);
      expect((await vs(att)).is_blocked).toBe(true);

      // Staff issuance requires explicit ACX confirmation + idempotency key; a student can never issue.
      const noConfirm = (await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_sl6_issue_exam_unlock', headers: { authorization: `Bearer ${await tok('PROC')}` }, payload: { p_attempt_id: att, p_purpose: 'VIOLATION' } })) as unknown as Res;
      expectHttp('issue without confirmation', noConfirm, 428, 'CONFIRMATION_REQUIRED');
      expect((await rpc(app, 'STU1', 'rpc_sl6_issue_exam_unlock', { p_attempt_id: att, p_purpose: 'VIOLATION' })).statusCode).toBe(403);

      const issued = expectHttp('issue #1', await issue(app, 'PROC', att, 'pg01-issue', 'VIOLATION'), 200);
      expect(issued.credential).toBe('TOKEN_AND_QR_SINGLE_USE');
      expect(issued.ttl_seconds).toBe(90);
      const qr = String(issued.qr_payload);
      const m = QR_RE.exec(qr);
      expect(m, 'QR payload format').not.toBeNull();
      const code = String(issued.token_code);
      expect(m![1]).toBe(code);
      const secret = m![2]!;
      expect(qr).not.toContain(ID('STU1'));
      expect(qr).not.toContain('Siswa');

      // At rest: only hashes. Audit, idempotency and activity rows never contain the code or the QR secret.
      const row = await vs(att);
      expect(row.active_qr_hash).toBe(crypto.createHash('sha256').update(secret).digest('hex'));
      expect(row.active_token_hash).toBe(crypto.createHash('sha256').update(code).digest('hex'));
      expect(row.unlock_issuer_role).toBe('PENGAWAS');
      const leaks = await migrator!.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM public.operational_action_audit a WHERE a::text LIKE '%' || $1 || '%' OR a::text LIKE '%' || $2 || '%')
              + (SELECT count(*) FROM public.operational_action_idempotency i WHERE i::text LIKE '%' || $1 || '%' OR i::text LIKE '%' || $2 || '%')
              + (SELECT count(*) FROM public.activity_logs l WHERE l.attempt_id = $3::uuid AND (l.keterangan LIKE '%' || $1 || '%' OR l.keterangan LIKE '%' || $2 || '%')) AS n;`,
        [secret, qr, att]
      );
      expect(Number(leaks.rows[0]!.n)).toBe(0);
      const issueLog = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.activity_logs WHERE attempt_id = $1::uuid AND aktivitas = 'PROCTOR_ISSUE_UNLOCK_VIOLATION';`, [att]);
      expect(issueLog.rows[0]!.n).toBe(1);

      // Status view for staff: no hashes or secrets.
      const status = expectHttp('status', await rpc(app, 'PROC', 'rpc_sl6_exam_unlock_status', { p_attempt_id: att }), 200);
      expect(status).toMatchObject({ state: 'ACTIVE', has_qr: true, purpose: 'VIOLATION', is_blocked: true });
      expect(JSON.stringify(status)).not.toMatch(new RegExp(`${secret}|${code}|active_qr_hash|active_token_hash`));
      expect((await rpc(app, 'PROC2', 'rpc_sl6_exam_unlock_status', { p_attempt_id: att })).statusCode, 'other-room proctor').toBe(403);
      expect((await rpc(app, 'STU1', 'rpc_sl6_exam_unlock_status', { p_attempt_id: att })).statusCode, 'student').toBe(403);

      // Another student cannot use the QR (ownership) and the attempt budget is untouched.
      expectHttp('foreign student, QR path', await redeemQr(app, 'STU2', att, qr), 409, 'EXAM_EXECUTION_OWNED_ELSEWHERE');
      // Malformed payload: rejected without consuming an attempt.
      expectHttp('format invalid', await redeemQr(app, 'STU1', att, 'https://contoh.invalid/qr'), 403, 'QR_FORMAT_INVALID');
      expect((await vs(att)).failed_token_attempts).toBe(0);
      // Right code, wrong secret (e.g. QR of another incident): counted against the shared 5-attempt budget.
      const wrongSecret = secret.startsWith('0') ? `1${secret.slice(1)}` : `0${secret.slice(1)}`;
      const bad = expectHttp('wrong QR secret', await redeemQr(app, 'STU1', att, `MGU1.${code}.${wrongSecret}`), 403, 'QR_INVALID');
      expect(bad.attempts_used).toBe(1);
      expect(bad.credential).toBe('QR');

      // Consumption by QR, then the same authorization is dead for BOTH credentials (cross-consumption + replay).
      const ok = expectHttp('QR redeem', await redeemQr(app, 'STU1', att, qr), 200);
      expect(ok).toMatchObject({ redeemed: true, purpose: 'VIOLATION', credential: 'QR' });
      expect(typeof ok.continuity_nonce).toBe('string');
      const after = await vs(att);
      expect(after).toMatchObject({ is_blocked: false, active_token_hash: null, active_qr_hash: null, unlock_last_state: 'CONSUMED_QR', failed_token_attempts: 0 });
      expectHttp('manual code after QR consumption', await redeemCode(app, 'STU1', att, code), 403, 'NO_ACTIVE_TOKEN');
      expectHttp('QR replay', await redeemQr(app, 'STU1', att, qr), 403, 'NO_ACTIVE_TOKEN');

      // The opposite direction: manual token consumption also kills the QR.
      await reblock(att);
      const iss2 = expectHttp('issue #2', await issue(app, 'ADM', att, 'pg01-issue2'), 200);
      expect(iss2.replaced_previous).toBe(false);
      expectHttp('manual redeem', await redeemCode(app, 'STU1', att, String(iss2.token_code)), 200);
      expect((await vs(att)).unlock_last_state).toBe('CONSUMED_TOKEN');
      expectHttp('QR after manual consumption', await redeemQr(app, 'STU1', att, String(iss2.qr_payload)), 403, 'NO_ACTIVE_TOKEN');
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL6-PG-02: replacement, cancellation, expiry, incident change, issuer revocation, unauthorized proctor, legacy token, rate limit and concurrent consumption', async () => {
    const app = appFor();
    try {
      const att = attempts.STU2!;
      await fixture('seed violation_states', `INSERT INTO public.violation_states (attempt_id) VALUES ($1::uuid) ON CONFLICT (attempt_id) DO NOTHING;`, [att]);
      await reblock(att);

      // A proctor of a different physical room is refused (and no credential is created).
      expect((await issue(app, 'PROC2', att, 'pg02-foreign')).statusCode).toBe(403);
      expect((await vs(att)).active_token_hash).toBeNull();
      expect((await issue(app, 'PROC', att, 'pg02-ttl', 'REENTRY', 301)).statusCode, 'TTL above 300 s').toBe(400);

      // F39: the legacy issuance wrapper now guards itself before delegating or writing.
      const ISSUE_SQL = `SELECT public.rpc_issue_proctor_token($1::uuid, 'REENTRY', 5, 'PROCTOR_INSPECTION_CLEARED', NULL) AS r;`;
      const beforeLegacy = await vs(att);
      const wrongRoom = (await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_issue_proctor_token', headers: acx(await tok('PROC2'), `${P}-pg02-legacy-foreign`), payload: { p_attempt_id: att, p_purpose: 'REENTRY', p_ttl_minutes: 5 } })) as unknown as Res;
      expect(wrongRoom.statusCode, diag('wrong-room proctor legacy issue', wrongRoom)).toBe(403);
      for (const [who, role] of [['STU2', 'SISWA'], ['G_MTK', 'GURU'], ['PROC2', 'PENGAWAS']] as const) {
        await asRestricted(who, role, (c) => expectDenied(c, `sp_issue_${who.toLowerCase()}`, ISSUE_SQL, [att]));
      }
      expect(await vs(att), 'rejected calls leave no side effect').toEqual(beforeLegacy);
      for (const [who, role] of [['ADM', 'ADMIN'], ['PROC', 'PENGAWAS']] as const) {
        const r = await asRestricted(who, role, (c) => c.query<{ r: Record<string, unknown> }>(ISSUE_SQL, [att]));
        expect(String(r.rows[0]!.r.token_code), `${who} may issue`).toMatch(/^\d{6}$/);
      }
      expect(await vs(att), 'authorized direct calls were rolled back').toEqual(beforeLegacy);

      // Replacement: the earlier QR and code stop working immediately.
      const a = expectHttp('issue A', await issue(app, 'PROC', att, 'pg02-a'), 200);
      const b = expectHttp('issue B', await issue(app, 'PROC', att, 'pg02-b'), 200);
      expect(b.replaced_previous).toBe(true);
      expectHttp('old QR after replacement', await redeemQr(app, 'STU2', att, String(a.qr_payload)), 403, 'QR_INVALID');
      if (String(a.token_code) !== String(b.token_code)) {
        expectHttp('old code after replacement', await redeemCode(app, 'STU2', att, String(a.token_code)), 403, 'TOKEN_INVALID');
      }
      // Cancellation invalidates both credentials.
      const cancelNoConfirm = await rpc(app, 'PROC', 'rpc_sl6_cancel_exam_unlock', { p_attempt_id: att });
      expectHttp('cancel without confirmation', cancelNoConfirm, 428, 'CONFIRMATION_REQUIRED');
      const cancelled = expectHttp('cancel', await rpc(app, 'PROC', 'rpc_sl6_cancel_exam_unlock', { p_attempt_id: att }, acx(await tok('PROC'), `${P}-pg02-cancel`)), 200);
      expect(cancelled).toMatchObject({ cancelled: true, state: 'CANCELLED' });
      expectHttp('QR after cancel', await redeemQr(app, 'STU2', att, String(b.qr_payload)), 403, 'NO_ACTIVE_TOKEN');
      expectHttp('code after cancel', await redeemCode(app, 'STU2', att, String(b.token_code)), 403, 'NO_ACTIVE_TOKEN');
      expect((await vs(att)).is_blocked, 'still locked: cancel never unlocks').toBe(true);

      // Expiry.
      const c = expectHttp('issue C', await issue(app, 'PROC', att, 'pg02-c', 'REENTRY', 30), 200);
      await fixture('expire', `UPDATE public.violation_states SET token_expires_at = now() - interval '1 second' WHERE attempt_id = $1::uuid;`, [att]);
      expectHttp('QR after expiry', await redeemQr(app, 'STU2', att, String(c.qr_payload)), 403, 'TOKEN_EXPIRED');
      expect((await vs(att)).active_qr_hash, 'QR cleared with the expired token').toBeNull();
      expect((await vs(att)).unlock_last_state, 'expired authorization is not reported as ISSUED').toBe('INVALIDATED');

      // Incident binding: a new lock incident after issuance invalidates the authorization.
      const d = expectHttp('issue D', await issue(app, 'PROC', att, 'pg02-d'), 200);
      const before = (await vs(att)).violation_count;
      await fixture('new incident', `UPDATE public.violation_states SET violation_count = violation_count + 1 WHERE attempt_id = $1::uuid;`, [att]);
      expectHttp('foreign student, manual path', await redeemCode(app, 'STU3', att, String(d.token_code)), 409, 'EXAM_EXECUTION_OWNED_ELSEWHERE');
      expectHttp('foreign student, QR path', await redeemQr(app, 'STU3', att, String(d.qr_payload)), 409, 'EXAM_EXECUTION_OWNED_ELSEWHERE');
      expect((await vs(att)).active_token_hash, 'a foreign call must not invalidate the authorization').not.toBeNull();
      expectHttp('code after incident change', await redeemCode(app, 'STU2', att, String(d.token_code)), 403, 'UNLOCK_INCIDENT_CHANGED');
      expect((await vs(att))).toMatchObject({ active_token_hash: null, active_qr_hash: null, unlock_last_state: 'INVALIDATED' });
      await fixture('restore incident', `UPDATE public.violation_states SET violation_count = $2 WHERE attempt_id = $1::uuid;`, [att, before]);

      // Issuer authority is re-checked at redemption: a deactivated assignment makes the QR useless.
      const e = expectHttp('issue E', await issue(app, 'PROC', att, 'pg02-e'), 200);
      await fixture('revoke issuer', `UPDATE public.proctor_session_assignments SET status = 'NONAKTIF' WHERE id_penugasan = $1;`, [`${P}-ASG1`]);
      try {
        expectHttp('QR after issuer revocation', await redeemQr(app, 'STU2', att, String(e.qr_payload)), 403, 'UNLOCK_ISSUER_NOT_AUTHORIZED');
      } finally {
        await fixture('restore issuer', `UPDATE public.proctor_session_assignments SET status = 'AKTIF' WHERE id_penugasan = $1;`, [`${P}-ASG1`]);
      }

      // Legacy manual-only issuance (accepted SL4 RPC): a QR scan explains instead of burning an attempt.
      const legacy = (await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_issue_proctor_token',
        headers: acx(await tok('PROC'), `${P}-pg02-legacy`),
        payload: { p_attempt_id: att, p_purpose: 'REENTRY', p_ttl_minutes: 5, p_reason_code: 'PROCTOR_INSPECTION_CLEARED' },
      })) as unknown as Res;
      const leg = expectHttp('legacy issue', legacy, 200);
      expect(leg.qr_payload).toBeUndefined();
      expectHttp('QR on legacy token', await redeemQr(app, 'STU2', att, `MGU1.${String(leg.token_code)}.${'A'.repeat(32)}`), 403, 'QR_NOT_ISSUED');
      expect((await vs(att)).failed_token_attempts).toBe(0);

      // Rate limit: five wrong QR attempts exhaust and invalidate; the correct QR is then refused as well.
      const f = expectHttp('issue F', await issue(app, 'PROC', att, 'pg02-f'), 200);
      const fm = QR_RE.exec(String(f.qr_payload))!;
      const fWrong = `MGU1.${fm[1]}.${fm[2]!.startsWith('F') ? 'E' : 'F'}${fm[2]!.slice(1)}`;
      for (let i = 1; i <= 4; i += 1) expectHttp(`wrong QR #${i}`, await redeemQr(app, 'STU2', att, fWrong), 403, 'QR_INVALID');
      expectHttp('wrong QR #5', await redeemQr(app, 'STU2', att, fWrong), 429, 'TOKEN_ATTEMPTS_EXHAUSTED');
      expectHttp('correct QR after exhaustion', await redeemQr(app, 'STU2', att, String(f.qr_payload)), 429, 'TOKEN_ATTEMPTS_EXHAUSTED');

      // Concurrent consumption: QR and manual code race for one authorization — exactly one wins.
      const g = expectHttp('issue G', await issue(app, 'PROC', att, 'pg02-g'), 200);
      const [r1, r2] = await Promise.all([redeemQr(app, 'STU2', att, String(g.qr_payload)), redeemCode(app, 'STU2', att, String(g.token_code))]);
      const wins = [r1, r2].filter((r) => r.statusCode === 200 && r.json().redeemed === true);
      expect(wins, `${diag('race-1', r1)} | ${diag('race-2', r2)}`).toHaveLength(1);
      const loser = [r1, r2].find((r) => r !== wins[0])!;
      expect(loser.statusCode).toBe(403);
      expect(String(loser.json().code ?? loser.json().error_code)).toBe('NO_ACTIVE_TOKEN');
      expect(await vs(att)).toMatchObject({ is_blocked: false, active_token_hash: null, active_qr_hash: null });
      const redemptions = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.violation_logs WHERE attempt_id = $1::uuid AND jenis = 'REDEEM_TOKEN_REENTRY';`, [att]);
      expect(redemptions.rows[0]!.n, 'exactly one recorded unlock for the race').toBe(1);
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL6-PG-03: recovery context, server publication gate and safe exam-period duplication', async () => {
    const app = appFor();
    try {
      // Recovery context: staff-scoped, no secrets, counts server-saved answers.
      const att = attempts.STU3!;
      const ctx = expectHttp('recovery context (proctor)', await rpc(app, 'PROC', 'rpc_sl6_attempt_recovery_context', { p_attempt_id: att }), 200);
      expect(ctx).toMatchObject({ attempt_id: att, id_siswa: ID('STU3'), student_user_id: U.STU3, status: 'IN_PROGRESS', is_blocked: false });
      expect(typeof ctx.answers_saved_on_server).toBe('number');
      expect(JSON.stringify(ctx)).not.toMatch(/hash|token_code|password/i);
      expect((await rpc(app, 'PROC2', 'rpc_sl6_attempt_recovery_context', { p_attempt_id: att })).statusCode).toBe(403);
      expect((await rpc(app, 'G_MTK', 'rpc_sl6_attempt_recovery_context', { p_attempt_id: att })).statusCode).toBe(403);
      expect((await rpc(app, 'STU3', 'rpc_sl6_attempt_recovery_context', { p_attempt_id: att })).statusCode).toBe(403);

      // Publication check: subject-scoped, deterministic issue codes.
      const good = expectHttp('check MTK', await rpc(app, 'G_MTK', 'rpc_sl6_package_publication_check', { p_paket_id: PK.MTK }), 200);
      expect(good).toMatchObject({ publishable: true, issue_count: 0, active_questions: 3 });
      const draft = expectHttp('check DRAFT', await rpc(app, 'ADM', 'rpc_sl6_package_publication_check', { p_paket_id: PK.DRAFT }), 200);
      expect(draft.publishable).toBe(false);
      expect(draft.issues).toEqual([
        { id_soal: 'SOAL-1', code: 'STEM_EMPTY' },
        { id_soal: 'SOAL-2', code: 'KEY_OPTION_EMPTY' },
      ]);
      const empty = expectHttp('check BIO', await rpc(app, 'G_BIO', 'rpc_sl6_package_publication_check', { p_paket_id: PK.BIO }), 200);
      expect(empty.issues).toEqual([{ id_soal: null, code: 'NO_ACTIVE_QUESTIONS' }]);
      expect((await rpc(app, 'G_BIO', 'rpc_sl6_package_publication_check', { p_paket_id: PK.MTK })).statusCode, 'other subject').toBe(403);
      expect((await rpc(app, 'PROC', 'rpc_sl6_package_publication_check', { p_paket_id: PK.MTK })).statusCode, 'proctor').toBe(403);

      // Server gate: publishing the incomplete package is refused through the real REST path (no row change).
      const publish = (await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${PK.DRAFT}`,
        headers: acx(await tok('ADM'), `${P}-pg03-publish`),
        payload: { status: 'AKTIF' },
      })) as unknown as Res;
      expectHttp('publish incomplete package', publish, 400, '23514');
      const st = await migrator!.query<{ status: string }>(`SELECT status FROM public.question_packages WHERE paket_id = $1;`, [PK.DRAFT]);
      expect(st.rows[0]!.status).toBe('DRAFT');
      // Already-published packages stay editable (gate fires only on the transition to AKTIF). The existing package
      // guard (phase 5B2A) requires >= 1 active question for an AKTIF package, so BIO gets one valid question first.
      await fixture(
        'bio question',
        `INSERT INTO public.questions (package_id, paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, kunci_jawaban, poin, status)
         SELECT id, paket_id, 'SOAL-1', 1, 'PG', '<p>Sel hewan</p>', 'Ya', 'Tidak', 'A', 10, 'AKTIF' FROM public.question_packages WHERE paket_id = $1;`,
        [PK.BIO]
      );
      const edit = (await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${PK.BIO}`,
        headers: acx(await tok('ADM'), `${P}-pg03-edit`),
        payload: { status: 'AKTIF', nama_paket: 'BIO SL6 (ubah)' },
      })) as unknown as Res;
      expect(edit.statusCode, diag('edit published package', edit)).toBeLessThan(300);
      // After fixing the incomplete questions the package can be published.
      await fixture('fix stem', `UPDATE public.questions SET pertanyaan_html = '<p>Teks soal</p>' WHERE paket_id = $1 AND id_soal = 'SOAL-1';`, [PK.DRAFT]);
      await fixture('fix key', `UPDATE public.questions SET kunci_jawaban = 'B' WHERE paket_id = $1 AND id_soal = 'SOAL-2';`, [PK.DRAFT]);
      const publish2 = (await app.inject({
        method: 'PATCH',
        url: `/api/database/records/question_packages?paket_id=eq.${PK.DRAFT}`,
        headers: acx(await tok('ADM'), `${P}-pg03-publish2`),
        payload: { status: 'AKTIF' },
      })) as unknown as Res;
      expect(publish2.statusCode, diag('publish fixed package', publish2)).toBeLessThan(300);

      // Period duplication: preview (default) changes nothing; only Admin; confirmed run creates DRAFT only.
      const NEW = `${P}-DUP`.slice(0, 40);
      const base = { p_source_period_id: periodId, p_new_period_id: NEW, p_nama_periode: 'Periode Salinan SL6', p_academic_year: '2027/2028', p_semester: 'GANJIL', p_exam_type: 'ASAS', p_day_offset: 7 };
      const periodsBefore = await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_periods;`);
      const preview = expectHttp('duplicate preview', await rpc(app, 'ADM', 'rpc_sl6_admin_preview_exam_period_duplicate', base), 200);
      // The mutation entry point keeps the full staff ACX contract even for a dry run.
      expectHttp('mutation entry point without idempotency key', await rpc(app, 'ADM', 'rpc_sl6_admin_duplicate_exam_period', base), 428, 'IDEMPOTENCY_KEY_REQUIRED');
      expect(preview).toMatchObject({ dry_run: true, new_status: 'DRAFT', activated: false });
      expect(Number((preview.will_copy as Record<string, unknown>).sessions)).toBeGreaterThanOrEqual(1);
      expect(Number((preview.not_copied as Record<string, unknown>).participants)).toBeGreaterThanOrEqual(3);
      expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_periods;`)).rows[0]!.n).toBe(periodsBefore.rows[0]!.n);
      expect((await rpc(app, 'G_MTK', 'rpc_sl6_admin_preview_exam_period_duplicate', base)).statusCode, 'guru').toBe(403);
      expect((await rpc(app, 'PROC', 'rpc_sl6_admin_preview_exam_period_duplicate', base)).statusCode, 'pengawas').toBe(403);
      // F39: the preview wrapper itself rejects non-Admin callers before delegating (not only the gateway).
      const PREVIEW_SQL = `SELECT public.rpc_sl6_admin_preview_exam_period_duplicate($1, $2, 'n', '2027/2028', 'GANJIL', 'ASAS') AS r;`;
      for (const [who, role] of [['G_MTK', 'GURU'], ['PROC', 'PENGAWAS'], ['STU3', 'SISWA']] as const) {
        await asRestricted(who, role, (c) => expectDenied(c, `sp_preview_${who.toLowerCase()}`, PREVIEW_SQL, [periodId, `${P}-F39`.slice(0, 40)]));
      }
      const direct = await asRestricted('ADM', 'ADMIN', async (c) => {
        const r = await c.query<{ r: Record<string, unknown> }>(PREVIEW_SQL, [periodId, `${P}-F39`.slice(0, 40)]);
        const n = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_periods WHERE period_id = $1;`, [`${P}-F39`.slice(0, 40)]);
        return { r: r.rows[0]!.r, created: n.rows[0]!.n };
      });
      expect(direct.r).toMatchObject({ dry_run: true, activated: false });
      expect(direct.created, 'preview never creates a period').toBe(0);
      expect((await migrator!.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.exam_periods;`)).rows[0]!.n).toBe(periodsBefore.rows[0]!.n);
      expect((await rpc(app, 'G_MTK', 'rpc_sl6_admin_duplicate_exam_period', { ...base, p_dry_run: false }, acx(await tok('G_MTK'), `${P}-pg03-guru-dup`))).statusCode, 'guru real run').toBe(403);
      expectHttp('real run needs confirmation', await rpc(app, 'ADM', 'rpc_sl6_admin_duplicate_exam_period', { ...base, p_dry_run: false }), 428, 'CONFIRMATION_REQUIRED');
      const done = expectHttp(
        'duplicate confirmed',
        await rpc(app, 'ADM', 'rpc_sl6_admin_duplicate_exam_period', { ...base, p_dry_run: false }, acx(await tok('ADM'), `${P}-pg03-dup`)),
        200
      );
      expect(done.activated).toBe(false);
      const np = await migrator!.query<{ status: string; is_current: boolean; src: string }>(`SELECT status, is_current, metadata ->> 'duplicated_from' AS src FROM public.exam_periods WHERE period_id = $1;`, [NEW]);
      expect(np.rows[0]).toEqual({ status: 'DRAFT', is_current: false, src: periodId });
      const cur = await migrator!.query<{ period_id: string }>(`SELECT period_id FROM public.exam_periods WHERE is_current = TRUE;`);
      expect(cur.rows.map((r) => r.period_id)).toEqual([periodId]);
      const copied = await migrator!.query<{ sesi_id: string; status: string; token: string; tanggal: string }>(
        `SELECT sesi_id, status, token, tanggal::text AS tanggal FROM public.exam_sessions WHERE period_id = $1;`,
        [NEW]
      );
      expect(copied.rows.length).toBe(Number((preview.will_copy as Record<string, unknown>).sessions));
      const mine = copied.rows.find((r) => r.sesi_id.startsWith(SESI))!;
      expect(mine.status).toBe('DRAFT');
      expect(mine.token).not.toBe(SESI_TOKEN);
      const srcDate = await migrator!.query<{ d: string }>(`SELECT (tanggal + 7)::text AS d FROM public.exam_sessions WHERE sesi_id = $1;`, [SESI]);
      expect(mine.tanggal).toBe(srcDate.rows[0]!.d);
      const nothingElse = await migrator!.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM public.exam_participants WHERE period_id = $1)
              + (SELECT count(*) FROM public.proctor_session_assignments WHERE period_id = $1)
              + (SELECT count(*) FROM public.exam_attempts WHERE period_id = $1)
              + (SELECT count(*) FROM public.question_packages WHERE period_id = $1) AS n;`,
        [NEW]
      );
      expect(Number(nothingElse.rows[0]!.n)).toBe(0);
      expectHttp(
        'duplicate id reuse',
        await rpc(app, 'ADM', 'rpc_sl6_admin_duplicate_exam_period', { ...base, p_dry_run: false }, acx(await tok('ADM'), `${P}-pg03-dup2`)),
        409,
        '23505'
      );
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL6-PG-04: Smart Exam Recovery — supervised device transfer with ACX header re-auth; attempt, answers and deadline untouched', async () => {
    const app = appFor();
    try {
      const att = attempts.STU1!;
      const before = await migrator!.query<{ status: string; deadline: string; answers: number }>(
        `SELECT ea.status, ea.deadline_at::text AS deadline, (SELECT count(*)::int FROM public.exam_answers a WHERE a.attempt_id = ea.id) AS answers
           FROM public.exam_attempts ea WHERE ea.id = $1::uuid;`,
        [att]
      );
      const oldToken = await tok('STU1');
      const login = expectHttp('ordinary login on a second device', (await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: ID('STU1'), password: PASS_STU, role_hint: 'SISWA', device_id: 'sl6-stu1-second-device' },
      })) as unknown as Res, 200);
      const device = expectHttp('admin exam-device context', await rpc(app, 'ADM', 'rpc_admin_exam_device_context', { p_target_user_id: U.STU1 }), 200);
      const owner = device.attempt as { owner_session_id: string; generation: number };
      const target = login.session as { sessionId: string };
      const newToken = String(login.accessToken);
      const body = { attempt_id: att, target_session_id: target.sessionId, expected_owner_session_id: owner.owner_session_id,
        expected_generation: owner.generation, reason: 'Perangkat rusak pada uji sintetis', confirm_action: true };
      const transfer = async (who: Key, payload = body) => (await app.inject({
        method: 'POST', url: '/api/auth/sessions/exam-transfer',
        headers: acx(await tok(who), P + '-pg04-exam-transfer'), payload,
      })) as unknown as Res;
      expect((await transfer('PROC')).statusCode).toBe(403);
      expect((await rpc(app, 'G_MTK', 'rpc_sl6_attempt_recovery_context', { p_attempt_id: att })).statusCode).toBe(403);
      const transferred = expectHttp('admin transfers examination ownership', await transfer('ADM'), 200);
      expect(transferred.owner_session_id).toBe(target.sessionId);
      expect(expectHttp('idempotent replay', await transfer('ADM'), 200).generation).toBe(transferred.generation);
      expect((await transfer('ADM', { ...body, reason: 'Uji benturan kunci idempotensi' })).statusCode).toBe(409);
      expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: 'Bearer ' + oldToken } })).statusCode).toBe(200);
      const stale = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_get_attempt_questions',
        headers: { authorization: 'Bearer ' + oldToken }, payload: { p_attempt_id: att } });
      expect(stale.statusCode).toBe(409);
      tokens.set('STU1', newToken);

      const after = await migrator!.query<{ status: string; deadline: string; answers: number }>(
        `SELECT ea.status, ea.deadline_at::text AS deadline, (SELECT count(*)::int FROM public.exam_answers a WHERE a.attempt_id = ea.id) AS answers
           FROM public.exam_attempts ea WHERE ea.id = $1::uuid;`,
        [att]
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);

  it('SL6-PG-05: persistent revision history — subject/room scoped, bounded keyset pagination, never keys, snapshots or reasons', async () => {
    const app = appFor();
    try {
      const q = await migrator!.query<{ id: string }>(`SELECT id FROM public.questions WHERE paket_id = $1 AND id_soal = 'SOAL-1';`, [PK.MTK]);
      const qid = q.rows[0]!.id;
      const h = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
      await migrator!.query('BEGIN');
      try {
        for (let i = 1; i <= 3; i += 1) {
          const rev = await migrator!.query<{ id: string }>(
            `INSERT INTO public.question_revisions (question_id, paket_id, id_soal, subject_mapel, revision_no, previous_content_sha256, new_content_sha256, change_kind,
                 visible_parts_changed, answer_key_changed, previous_snapshot, new_snapshot, reason, actor_user_id, actor_role, exam_active_at_commit,
                 affected_in_progress_attempts, affected_finalized_attempts, reassessment_status, created_at)
             VALUES ($1, $2, 'SOAL-1', 'MTK', $3, $4, $5, 'VISIBLE_CONTENT', ARRAY['STEM'], FALSE, '{"kunci_jawaban":"B"}'::jsonb, '{"kunci_jawaban":"B"}'::jsonb,
                     'alasan rahasia sintetis', $6, 'GURU', TRUE, 3, 0, 'NOT_REQUIRED', now() - make_interval(mins => 10 - $3))
             RETURNING id;`,
            [qid, PK.MTK, i, h(`p${i}`), h(`n${i}`), U.G_MTK]
          );
          if (i === 3) {
            await migrator!.query(
              `INSERT INTO public.question_revision_notices (revision_id, attempt_id, id_soal, display_number, changed_parts) VALUES ($1, $2::uuid, 'SOAL-1', 1, ARRAY['STEM']);`,
              [rev.rows[0]!.id, attempts.STU3]
            );
          }
        }
        await migrator!.query('COMMIT');
      } catch (err) {
        await migrator!.query('ROLLBACK').catch(() => undefined);
        throw err;
      }

      const page1 = expectHttp('list page 1', await rpc(app, 'G_MTK', 'rpc_sl6_lcr_list_revisions', { p_paket_id: PK.MTK, p_limit: 2 }), 200);
      const items1 = page1.items as Array<Record<string, unknown>>;
      expect(items1.map((r) => r.revision_no)).toEqual([3, 2]);
      expect(page1.has_more).toBe(true);
      expect(items1[0]).toMatchObject({ scope: 'SUBJECT_OR_ADMIN', change_kind: 'VISIBLE_CONTENT' });
      const page2 = expectHttp('list page 2', await rpc(app, 'G_MTK', 'rpc_sl6_lcr_list_revisions', { p_paket_id: PK.MTK, p_limit: 2, p_before: page1.next_before, p_before_id: page1.next_before_id }), 200);
      expect((page2.items as Array<Record<string, unknown>>).map((r) => r.revision_no)).toEqual([1]);
      expect(page2.has_more).toBe(false);
      const all = JSON.stringify([page1, page2]);
      expect(all).not.toMatch(/kunci|alasan rahasia|snapshot|reason/i);

      // Other-subject teacher sees nothing; the room proctor sees only revisions with notices in supervised rooms.
      const bio = expectHttp('list other subject', await rpc(app, 'G_BIO', 'rpc_sl6_lcr_list_revisions', { p_paket_id: PK.MTK }), 200);
      expect(bio.items).toEqual([]);
      const proc = expectHttp('list proctor', await rpc(app, 'PROC', 'rpc_sl6_lcr_list_revisions', {}), 200);
      const pItems = proc.items as Array<Record<string, unknown>>;
      expect(pItems.map((r) => r.revision_no)).toEqual([3]);
      expect(pItems[0]!.scope).toBe('PROCTOR_ASSIGNED_ROOMS');
      expect(pItems[0]!.change_kind).toBeUndefined();
      const proc2 = expectHttp('list foreign proctor', await rpc(app, 'PROC2', 'rpc_sl6_lcr_list_revisions', {}), 200);
      expect(proc2.items).toEqual([]);
      expect((await rpc(app, 'STU3', 'rpc_sl6_lcr_list_revisions', {})).statusCode).toBe(403);
      expect((await rpc(app, 'ADM', 'rpc_sl6_lcr_list_revisions', { p_limit: 51 })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  }, SCENARIO_TIMEOUT_MS);
});
