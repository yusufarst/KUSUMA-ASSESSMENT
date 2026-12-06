import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runLedgerAcceptance } from './uji-ledger-pg16.mjs';
import { runMultiWorkerMediaAcceptance } from './uji-pekerja-media-pg16.mjs';
import { runLinuxCollectorAndBackupAcceptance } from './uji-kolektor-dan-backup-linux.mjs';

const execute = promisify(execFile);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(directory, '../..'));
const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.platform === 'linux';
const migration = 'apps/server/db/standalone-migrations/0023_sl9_exam_maintenance_coordination.sql';
const migration44 = 'apps/server/db/standalone-migrations/0024_sl9_media_maintenance_fence_recovery.sql';
const pgBin = process.argv[2];
const resolve = (file, exists = true) => {
  const absolute = path.resolve(root, file);
  if (!absolute.toLowerCase().startsWith(root.toLowerCase() + path.sep)) throw Error('Jalur di luar workspace.');
  let current = exists ? absolute : path.dirname(absolute);
  for (; current !== root; current = path.dirname(current)) {
    if (fs.lstatSync(current).isSymbolicLink() || fs.realpathSync.native(current).toLowerCase() !== current.toLowerCase()) {
      throw Error('Jalur reparse ditolak.');
    }
  }
  return absolute;
};
if (fs.realpathSync.native(process.cwd()).toLowerCase() !== root.toLowerCase()) throw Error('Jalankan dari workspace.');
if (!pgBin && !hosted) throw Error('Berikan direktori bin PostgreSQL 16 di workspace.');
if (hosted && fs.realpathSync.native(process.env.GITHUB_WORKSPACE) !== root) throw Error('Workspace Actions berbeda.');
const bin = hosted ? '/usr/lib/postgresql/16/bin' : resolve(pgBin);
const binary = name => {
  const absolute = path.join(bin, name + (process.platform === 'win32' ? '.exe' : ''));
  if (!hosted) return resolve(absolute);
  if (fs.realpathSync.native(absolute) !== absolute || !fs.statSync(absolute).isFile()) throw Error('Biner runner bukan berkas native yang diharapkan.');
  return absolute;
};
const initdb = binary('initdb');
const pgctl = binary('pg_ctl');
const postgres = binary('postgres');
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
const runDir = resolve(path.join(directory, '.pg16-koordinasi-' + randomUUID()), false);
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
if (hosted && process.env.GITHUB_SHA !== revision) throw Error('Commit checkout berbeda.');
const milestones = [];
let phase = 'persiapan';
let completed = false;
const password = randomBytes(24).toString('base64url');
const port = 18644;
const clients = new Set();
const cases = [];
const { Client } = createRequire(resolve('apps/server/package.json'))('pg');
const command = (file, args) => execute(file, args, { cwd: root, env, windowsHide: true, timeout: 30_000 });
const fixture = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE mas_app_runtime NOLOGIN;
  CREATE ROLE mas_maintenance NOLOGIN;
  CREATE SCHEMA auth;
  CREATE TABLE auth.sessions (
    id uuid PRIMARY KEY,
    status text NOT NULL DEFAULT 'ACTIVE',
    fenced_at timestamptz,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour'
  );
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
    'SELECT (current_setting(''request.jwt.claims'', true)::jsonb->>''sub'')::uuid';
  CREATE FUNCTION public.current_app_role() RETURNS text LANGUAGE sql AS
    'SELECT current_setting(''request.jwt.claims'', true)::jsonb->>''app_role''';
  CREATE FUNCTION public.assert_official_jwt_env() RETURNS void LANGUAGE plpgsql AS $f$
    BEGIN
      IF current_setting('request.jwt.claims', true)::jsonb->>'env' IS DISTINCT FROM 'OFFICIAL'
      THEN RAISE EXCEPTION 'Izin ditolak' USING ERRCODE = '42501'; END IF;
    END;
  $f$;
  CREATE TABLE public.school_settings (key text PRIMARY KEY, value text NOT NULL);
  CREATE FUNCTION public.get_operational_setting_int(text,int,int,int) RETURNS int LANGUAGE sql AS
    'SELECT coalesce((SELECT value::int FROM public.school_settings WHERE key=$1),$2)';
  CREATE TABLE public.exam_sessions (
    sesi_id text PRIMARY KEY, period_id text, status text, tanggal date,
    jam_mulai time, jam_selesai time, durasi_menit integer, archived_at timestamptz
  );
  CREATE TABLE public.exam_attempts (id int PRIMARY KEY, period_id text, status text, mode text, sesi_id text);
  CREATE TABLE public.violation_states (attempt_id int PRIMARY KEY, last_heartbeat_at timestamptz);
  CREATE TABLE public.exam_participants (id int PRIMARY KEY);
  CREATE TABLE public.rooms (id int PRIMARY KEY);
  CREATE TABLE public.questions (id int PRIMARY KEY);
  CREATE FUNCTION public.rpc_admin_archive_operational_exam_data(text DEFAULT 'OPERATIONAL_CLEAN_RESET')
    RETURNS jsonb LANGUAGE sql AS 'SELECT jsonb_build_object(''fixture'', $1)';
  CREATE FUNCTION public.rpc_sl5_retire_exam_media_asset(text,text DEFAULT NULL)
    RETURNS jsonb LANGUAGE sql AS 'SELECT jsonb_build_object(''fixture'', $1)';
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
`;

async function connect(database = 'postgres', user = 'postgres', credential = password) {
  const client = new Client({
    host: '127.0.0.1', port, database, user, password: credential,
    connectionTimeoutMillis: 4_000, statement_timeout: 4_000, application_name: 'kusuma-pg16-fixture-' + path.basename(runDir),
  });
  client.on('error', () => undefined);
  await client.connect();
  clients.add(client);
  return client;
}

async function disconnect(client) {
  if (!clients.has(client)) return;
  clients.delete(client);
  await client.end();
}

const claim = (role, sub = randomUUID(), sid = randomUUID()) => ({ role: 'authenticated', app_role: role, env: 'OFFICIAL', sub, sid });
async function begin(client, identity, isolation = 'READ COMMITTED') {
  await client.query('BEGIN ISOLATION LEVEL ' + isolation);
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(identity)]);
  await client.query('SET LOCAL ROLE authenticated');
}
async function row(client, sql, values) {
  return (await client.query(sql, values)).rows[0];
}
async function rejected(client, sql, values, expected = '55P03') {
  await assert.rejects(client.query(sql, values), { code: expected });
  await client.query('ROLLBACK');
}
const locks = 'SELECT public.rpc_lock_exam_maintenance() AS state';
const admission = "INSERT INTO public.exam_attempts VALUES (1, 'PERIODE-UJI-LAMA', 'IN_PROGRESS', 'PRACTICE', NULL)";
const admin = claim('ADMIN');
const otherAdmin = claim('ADMIN');
const student = claim('SISWA');

const version = await command(postgres, ['--version']);
if (!/\b16\.\d+\b/.test(version.stdout)) throw Error('Diperlukan PostgreSQL 16.');
fs.mkdirSync(runDir);
env.TEMP = runDir;
env.TMP = runDir;
const dataDir = resolve(path.join(runDir, 'cluster'), false);
const passFile = resolve(path.join(runDir, 'init-password.tmp'), false);
const startupLog = resolve(path.join(runDir, 'postgres.log'), false);
let startIssued = false;
try {
  fs.writeFileSync(passFile, password + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await command(initdb, ['-D', dataDir, '-U', 'postgres', '-A', 'scram-sha-256', '--pwfile=' + passFile, '--locale=C', '--encoding=UTF8']);
  } finally {
    fs.unlinkSync(passFile);
  }
  startIssued = true;
  await command(pgctl, ['start', '-D', dataDir, '-l', startupLog, '-w', '-t', '18', '-o',
    "-h 127.0.0.1 -p 18644 -c unix_socket_directories='' -c max_connections=10 -c shared_buffers=24MB -c max_worker_processes=0"]);
  const controller = await connect();
  const { data_directory: actualDirectory } = await row(controller, 'SHOW data_directory');
  const { server_version_num: versionNumber } = await row(controller, 'SHOW server_version_num');
  assert.equal(resolve(actualDirectory).toLowerCase(), dataDir.toLowerCase());
  assert.match(versionNumber, /^16\d{4}$/);
  phase = 'fixture';
  await controller.query(fixture);
  await controller.query('BEGIN');
  await controller.query(fs.readFileSync(resolve(migration), 'utf8'));
  await controller.query(fs.readFileSync(resolve(migration44), 'utf8'));
  await controller.query('COMMIT');
  await controller.query('INSERT INTO auth.sessions (id) VALUES ($1), ($2)', [admin.sid, otherAdmin.sid]);
  const one = await connect();
  const two = await connect();

  await begin(one, admin);
  assert.equal((await row(one, locks)).state.continuity_state, 'INACTIVE');
  await begin(two, otherAdmin);
  await rejected(two, locks);
  await begin(two, student);
  await rejected(two, admission);
  await one.query('ROLLBACK');
  cases.push('Pengunci eksklusif menolak admin kedua dan aktivasi siswa, lalu dilepas saat rollback.');

  await begin(one, student);
  await one.query(admission);
  await begin(two, admin);
  await rejected(two, locks);
  await one.query('COMMIT');
  await begin(two, admin);
  assert.equal((await row(two, locks)).state.continuity_state, 'ACTIVE');
  await rejected(two, 'DELETE FROM public.rooms');
  await begin(two, admin);
  await rejected(two, 'SELECT public.rpc_admin_archive_operational_exam_data()');
  cases.push('Aktivasi praktikum lintas periode memblokir pemeliharaan saat belum dan sudah commit.');

  await controller.query("UPDATE public.exam_attempts SET status='STOPPED' WHERE id=1");
  await begin(one, admin, 'REPEATABLE READ');
  await rejected(one, locks);
  await begin(one, admin);
  const { fence } = await row(one, 'SELECT public.rpc_begin_media_maintenance_fence() AS fence');
  await one.query('COMMIT');
  const { pid } = await row(one, 'SELECT pg_backend_pid() AS pid');
  assert.equal((await row(controller, 'SELECT pg_terminate_backend($1, 2000) AS terminated', [pid])).terminated, true);
  await begin(two, otherAdmin);
  assert.equal((await row(two, 'SELECT public.rpc_finish_media_maintenance_fence($1) AS finished', [fence])).finished, false);
  await rejected(two, locks);
  await begin(two, student);
  await rejected(two, "UPDATE public.exam_attempts SET status='IN_PROGRESS' WHERE id=1");
  await begin(two, admin);
  assert.equal((await row(two, 'SELECT public.rpc_finish_media_maintenance_fence($1) AS finished', [fence])).finished, true);
  await two.query('COMMIT');
  cases.push('Lindung persisten bertahan setelah backend terputus dan pelepasan oleh admin berbeda ditolak.');

  await controller.query("INSERT INTO public.school_settings VALUES ('exam_checkin_lead_minutes','0')");
  await controller.query(`
    INSERT INTO public.exam_sessions
    SELECT 'SESI-UJI', 'PERIODE-UJI-LAIN', 'AKTIF', begins::date, begins::time, (begins + interval '90 min')::time, 90, NULL
    FROM (SELECT (clock_timestamp() + interval '40 seconds') AT TIME ZONE 'Asia/Jakarta' AS begins) t
  `);
  await begin(two, admin);
  assert.equal((await row(two, locks)).state.continuity_state, 'ACTIVE');
  await two.query('ROLLBACK');
  cases.push('Jendela ujian periode lain dalam dua menit memblokir pemeliharaan.');

  await controller.query("UPDATE public.exam_sessions SET status='DRAFT' WHERE sesi_id='SESI-UJI'");
  await begin(two, admin);
  assert.equal((await row(two, locks)).state.continuity_state, 'INACTIVE');
  await two.query("SET LOCAL statement_timeout='20ms'");
  await rejected(two, 'SELECT pg_sleep(0.25)', [], '57014');
  await begin(two, student);
  await two.query("UPDATE public.exam_attempts SET status='IN_PROGRESS' WHERE id=1");
  await two.query('ROLLBACK');
  cases.push('Timeout transaksi pemeliharaan yang belum mendapat lindung persisten melepaskan penguncian transaksional.');

  await begin(two, student);
  await rejected(two, 'SELECT public.rpc_begin_media_maintenance_fence()', [], '42501');
  await begin(two, admin);
  await rejected(two, 'SELECT * FROM public.exam_maintenance_fence', [], '42501');
  cases.push('Siswa dilarang memperoleh lindung dan tabel internal tidak dapat dibaca oleh peran aplikasi.');
  await disconnect(one);
  await disconnect(two);

  phase = 'ledger';
  const ledgerCtx = await runLedgerAcceptance({ root, controller, connect, disconnect, milestones, setPhase: value => { phase = value; } });

  phase = 'multi_worker_media';
  await runMultiWorkerMediaAcceptance({
    root,
    port,
    dbName: ledgerCtx.upgradeDb,
    runtimePassword: ledgerCtx.runtimePassword,
    connect,
    disconnect,
    milestones,
    preservedAttemptId: ledgerCtx.preservedAttemptId,
    preservedRevision: ledgerCtx.preservedRevision,
  });

  phase = 'linux_collector_backup';
  await runLinuxCollectorAndBackupAcceptance({
    root,
    pgBinDir: bin,
    port,
    dbName: ledgerCtx.upgradeDb,
    password,
    controller,
    connect,
    disconnect,
    preservedAttemptId: ledgerCtx.preservedAttemptId,
    preservedRevision: ledgerCtx.preservedRevision,
    milestones,
  });

  completed = true;
} catch (error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'ASSERTION_OR_UNCLASSIFIED';
  const migrationStep = Number.isInteger(error?.migrationStep) ? error.migrationStep : null;
  milestones.push({ phase, error: code, message: String(error?.message ?? '').slice(0, 180), migrationStep });
  console.error(JSON.stringify({ phase, error: code, message: String(error?.message ?? '').slice(0, 180), migrationStep }));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(Array.from(clients, client => disconnect(client)));
  const pidFile = path.join(dataDir, 'postmaster.pid');
  let stopped = !startIssued;
  try {
    if (startIssued && fs.existsSync(pidFile)) {
      await command(pgctl, ['stop', '-D', resolve(dataDir), '-m', 'fast', '-w', '-t', '15']);
    }
    stopped = !fs.existsSync(pidFile);
  } finally {
    const output = { revision, version: version.stdout.trim(), node: process.version, cases, milestones, completed, stopped };
    const evidencePath = hosted ? resolve('bukti-ci-pg16.json', false) : path.join(runDir, 'hasil.json');
    fs.writeFileSync(evidencePath, JSON.stringify(output, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(output));
  }
  if (!stopped) process.exitCode = 1;
}
