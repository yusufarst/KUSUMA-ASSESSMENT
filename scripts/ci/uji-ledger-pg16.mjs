import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  APPROVED_MIGRATION_MANIFEST, verifyDatabaseLedgerAgainstManifest,
} from '../../apps/server/src/db/migrationManifest.ts';

const sha = data => createHash('sha256').update(data).digest('hex');
const prefix42 = 'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795';
const freshDb = 'mas_v4_sl2_test_ci_fresh';
const upgradeDb = 'mas_v4_sl2_test_ci_upgrade';
const roles = ['mas_migrator', 'mas_app_runtime'];
const lock = 'SELECT public.rpc_lock_exam_maintenance() AS state';
const attemptId = randomUUID();

function verifiedEntries(root) {
  const manifest = APPROVED_MIGRATION_MANIFEST;
  assert.equal(manifest.length, 43);
  const prefix = manifest.slice(0, 42).map(item => [
    item.seqNo, item.migrationName, item.sourceCategory, item.sha256, item.byteSize,
  ].join('|')).join('\n') + '\n';
  assert.equal(sha(prefix), prefix42);
  return manifest.map((entry, index) => {
    assert.equal(entry.seqNo, index + 1);
    assert.equal(entry.executionRole, index ? 'mas_migrator' : 'postgres');
    const file = path.join(root, entry.relativePath);
    assert.equal(fs.realpathSync.native(file).toLowerCase(), file.toLowerCase());
    assert.ok(file.toLowerCase().startsWith(root.toLowerCase() + path.sep));
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.length, entry.byteSize);
    assert.equal(sha(bytes), entry.sha256);
    return { entry, sql: bytes.toString('utf8') };
  });
}

async function applyStep(client, item, simulateFailure = false) {
  const { entry, sql } = item;
  await client.query('BEGIN');
  try {
    await client.query(sql);
    if (simulateFailure) await client.query('SELECT 1 / 0');
    await client.query(
      `INSERT INTO mas_meta.schema_migrations (seq_no, migration_name, source_category, sha256_hex, byte_size)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.seqNo, entry.migrationName, entry.sourceCategory, entry.sha256, entry.byteSize]
    );
    assert.equal((await client.query('COMMIT')).command, 'COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    error.migrationStep = entry.seqNo;
    throw error;
  }
}

async function seedUser(client, appRole, identity = null) {
  const sub = randomUUID();
  const sid = randomUUID();
  await client.query('INSERT INTO auth.users(id, email) VALUES ($1, $2)', [sub, sub + '@example.invalid']);
  await client.query(
    'INSERT INTO public.user_roles (user_id, role, linked_entity_id, active) VALUES ($1, $2, $3, TRUE)',
    [sub, appRole, identity]
  );
  await client.query(
    `INSERT INTO auth.sessions (id, user_id, app_role, client_type, device_id, expires_at)
     VALUES ($1, $2, $3, 'WEB_BROWSER', 'perangkat-sintetis', now() + interval '1 hour')`, [sid, sub, appRole]
  );
  return { sub, sid, role: 'authenticated', app_role: appRole, env: 'OFFICIAL' };
}

async function startClaims(client, claims) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
  await client.query('SET LOCAL ROLE authenticated');
}

const record = async (client, query, params) => (await client.query(query, params)).rows[0];
const state = async client => (await record(client, lock)).state.continuity_state;
const verifyLedger = async (client, expected, manifest) => {
  const result = await verifyDatabaseLedgerAgainstManifest(client, { requireComplete: true, manifest });
  assert.equal(result.appliedCount, expected);
};

export async function runLedgerAcceptance({ root, controller, connect, milestones }) {
  const migrations = verifiedEntries(root);
  const manifest = migrations.map(({ entry }) => entry);
  milestones.push({ test: 'hash input dan ledger historis', count: 43, prefix42, migration43: manifest.at(-1).sha256 });
  const credentials = Object.fromEntries(roles.map(role => [role, randomBytes(24).toString('base64url')]));

  async function database(name, limit) {
    assert.ok([freshDb, upgradeDb].includes(name));
    await controller.query('CREATE DATABASE ' + name);
    const bootstrap = await connect(name);
    await applyStep(bootstrap, migrations[0]);
    for (const role of roles) {
      await bootstrap.query('ALTER ROLE ' + role + ' PASSWORD ' + bootstrap.escapeLiteral(credentials[role]));
    }
    const migrator = await connect(name, 'mas_migrator', credentials.mas_migrator);
    for (const migration of migrations.slice(1, limit)) await applyStep(migrator, migration);
    await verifyLedger(bootstrap, limit, manifest.slice(0, limit));
    return { bootstrap, migrator };
  }

  const fresh = await database(freshDb, 43);
  assert.equal((await record(fresh.bootstrap, "SELECT to_regclass('public.exam_maintenance_fence') IS NOT NULL AS available")).available, true);
  milestones.push({ test: 'bootstrap database sintetis kosong', applied: 43 });

  const { bootstrap, migrator } = await database(upgradeDb, 42);
  const admin = await seedUser(bootstrap, 'ADMIN');
  const student = await seedUser(bootstrap, 'SISWA', 'PESERTA-SINTETIS');
  await bootstrap.query(
    `INSERT INTO public.students (auth_user_id,id_siswa,nama,kelas,username,credential_state)
     VALUES ($1,'PESERTA-SINTETIS','Peserta Sintetis','X/A','peserta-sintetis','ACTIVE')`, [student.sub]
  );
  await bootstrap.query(
    `INSERT INTO public.question_packages (paket_id,nama_paket,mapel,mode_default)
     VALUES ('PAKET-SINTETIS','Paket Sintetis','MTK','PRACTICE')`
  );
  await bootstrap.query(
    `INSERT INTO public.exam_attempts (id, attempt_code, mode, paket_id, id_siswa, status)
     VALUES ($1,'PERCOBAAN-SINTETIS','PRACTICE','PAKET-SINTETIS','PESERTA-SINTETIS','IN_PROGRESS')`, [attemptId]
  );
  await bootstrap.query(
    `INSERT INTO public.exam_answers (attempt_id, id_soal, answer_json, legacy_answer, revision)
     VALUES ($1,'SOAL-SINTETIS','{"selected":"A"}','A',7)`, [attemptId]
  );
  const fixtureRows = async () => ({
    attempt: await record(bootstrap, 'SELECT * FROM public.exam_attempts WHERE id=$1', [attemptId]),
    answer: await record(bootstrap, 'SELECT * FROM public.exam_answers WHERE attempt_id=$1', [attemptId]),
  });
  const before = await fixtureRows();
  assert.equal(before.answer.revision, 7);
  await assert.rejects(applyStep(migrator, migrations[42], true), { code: '22012' });
  await verifyLedger(bootstrap, 42, manifest.slice(0, 42));
  assert.equal((await record(bootstrap, "SELECT to_regclass('public.exam_maintenance_fence') IS NULL AS absent")).absent, true);
  assert.deepEqual(await fixtureRows(), before);
  await applyStep(migrator, migrations[42]);
  await verifyLedger(bootstrap, 43, manifest);
  assert.deepEqual(await fixtureRows(), before);
  milestones.push({ test: 'upgrade 42→43 dengan rollback dan preservasi record sintetis', reapplied: 1, historical: 42 });

  const runtime = await connect(upgradeDb, 'mas_app_runtime', credentials.mas_app_runtime);
  await assert.rejects(runtime.query('SELECT id FROM auth.users'), { code: '42501' });
  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'ACTIVE');
  await assert.rejects(runtime.query('SELECT public.rpc_admin_archive_operational_exam_data()'), { code: '55P03' });
  await runtime.query('ROLLBACK');
  assert.deepEqual(await fixtureRows(), before);
  await bootstrap.query("UPDATE public.exam_attempts SET status='STOPPED' WHERE id=$1", [attemptId]);

  await startClaims(runtime, admin);
  assert.equal(await state(runtime), 'INACTIVE');
  const { fence } = await record(runtime, 'SELECT public.rpc_begin_media_maintenance_fence() AS fence');
  await runtime.query('COMMIT');
  await assert.rejects(bootstrap.query("UPDATE public.exam_attempts SET status='IN_PROGRESS' WHERE id=$1", [attemptId]), { code: '55P03' });
  await startClaims(runtime, student);
  await assert.rejects(runtime.query('SELECT public.rpc_finish_media_maintenance_fence($1)', [fence]), { code: '42501' });
  await runtime.query('ROLLBACK');
  await bootstrap.query("UPDATE auth.sessions SET status='REVOKED' WHERE id=$1", [admin.sid]);
  await startClaims(runtime, admin);
  await assert.rejects(runtime.query('SELECT public.rpc_finish_media_maintenance_fence($1)', [fence]), { code: '42501' });
  await runtime.query('ROLLBACK');
  const pending = await record(bootstrap, 'SELECT count(*)::int AS count FROM public.exam_maintenance_fence WHERE fence_id=$1', [fence]);
  assert.equal(pending.count, 1);
  assert.deepEqual((await fixtureRows()).answer, before.answer);
  milestones.push({ test: 'peran runtime, aktivitas ujian, penanda, dan pencabutan otorisasi pada skema nyata', protected: true });
}
