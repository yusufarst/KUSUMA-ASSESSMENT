import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { compileFunction } from 'node:vm';
import {
  computeSyntheticExamSessionWindow,
  resolveProfileStageCounts,
  resolveSyntheticRoomTopology,
} from './sl10-rc11-r1-session-core.mjs';

export const loopbackHost = '127.0.0.1';

export function applicationTestEnv({ port, password, mediaRoot }) {
  return {
    NODE_ENV: 'test',
    MAS_SERVER_HOST: loopbackHost,
    MAS_SERVER_PORT: '3111',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3111',
    MAS_DB_HOST: loopbackHost,
    MAS_DB_PORT: String(port),
    MAS_DB_NAME: 'mas_v4_sl2_test_rc11_main',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: password,
    MAS_DB_POOL_MAX: '8',
    MAS_TRUST_PROXY_HOPS: '1',
    MAS_MEDIA_ROOT: mediaRoot,
    MAS_MEDIA_DELIVERY: 'node-stream',
  };
}

export function safeEnvDiagnostic(message, env) {
  // Return field names and a fixed reason. Validator text can contain raw values.
  const fields = Object.keys(env).filter((field) => new RegExp(`\\b${field}\\b`).test(message));
  if (message.includes('port PostgreSQL 16 terisolasi') && !fields.includes('MAS_DB_PORT')) {
    fields.push('MAS_DB_PORT');
  }
  if (message.includes('hanya mengizinkan database terisolasi') && !fields.includes('MAS_DB_NAME')) {
    fields.push('MAS_DB_NAME');
  }
  return { reason: 'test-environment-rejected', fields };
}

export async function assertLoopbackPortAvailable(port) {
  // Probe with a real bind, without connecting to or identifying the occupant.
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen({ host: loopbackHost, port, exclusive: true }, () => {
      socket.close((err) => err ? reject(err) : resolve());
    });
  });
}

// Approved workload and room matrix. Keep these expectations independent of the runner.
export const profileCases = [
  // profile, students, teachers, proctors, admins, total, rooms, capacity, workload seconds
  ['Ramp100',          96,  2,  1, 1,  100,  3, 40, 180],
  ['Ramp250',         240,  5,  3, 2,  250,  6, 44, 240],
  ['Operational12Room', 427, 6, 12, 5, 450, 12, 40, 300],
  ['Ramp427',         410,  8,  6, 3,  427, 12, 40, 300],
  ['Ramp500',         480, 10,  7, 3,  500, 12, 44, 300],
  ['Ramp750',         720, 15, 11, 4,  750, 12, 64, 360],
  ['Ramp850',         816, 17, 13, 4,  850, 13, 67, 420],
  ['Ramp1000',        960, 20, 15, 5, 1000, 15, 68, 600],
  ['Mixed1000',       960, 20, 15, 5, 1000, 15, 68, 600],
  ['StudentOnly1000', 1000, 0,  0, 0, 1000, 12, 88, 600],
  ['Endurance7200s',  960, 20, 15, 5, 1000, 15, 68, 7200],
].map(([profile, students, teachers, proctors, admins, total, roomCount, capacityPerRoom, workloadSec]) => ({
  profile, counts: { students, teachers, proctors, admins, total }, roomCount, capacityPerRoom, workloadSec,
}));

export const crashTime = Date.parse('2026-12-08T16:32:35Z');
export const midnight = Date.parse('2026-12-08T17:00:00Z');
const jakartaWindows = [
  ['2026-12-08T13:55:00Z', '2026-12-08', '20:53:00', '23:53:00', false],
  ['2026-12-08T16:32:35Z', '2026-12-08', '23:30:35', '23:30:35', true],
  ['2026-12-08T16:55:00Z', '2026-12-08', '23:53:00', '23:53:00', true],
  ['2026-12-08T16:59:59Z', '2026-12-08', '23:57:59', '23:57:59', true],
  ['2026-12-08T17:00:00Z', '2026-12-08', '23:58:00', '23:58:00', true],
  ['2026-12-08T17:01:30Z', '2026-12-08', '23:59:30', '23:59:30', true],
  ['2026-12-09T00:30:00Z', '2026-12-09', '07:28:00', '10:28:00', false],
];

export function verifyProfileWindows(test) {
  const { profile, counts, roomCount, capacityPerRoom, workloadSec } = test;
  const actual = resolveProfileStageCounts(profile);
  assert.deepEqual(actual, counts, `${profile}: actor counts`);
  assert.deepEqual(
    resolveSyntheticRoomTopology(actual), { roomCount, capacityPerRoom }, `${profile}: room topology`,
  );
  for (const [iso, tanggal, jamMulai, jamSelesai, crossesMidnight] of jakartaWindows) {
    assert.deepEqual(
      computeSyntheticExamSessionWindow({ nowMs: Date.parse(iso), workloadSec }),
      { tanggal, jamMulai, jamSelesai, durasiMenit: 180, crossesMidnight, timezone: 'Asia/Jakarta' },
      `${profile}: Jakarta window at ${iso}`,
    );
  }
  return { profile, ...actual, roomCount, capacityPerRoom, windowCases: jakartaWindows.length };
}

export function loadRunnerSeeder() {
  // The pinned runner embeds this block in its staging orchestration. Compile the
  // exact statements in a separate function so CI never runs that orchestration.
  const require = createRequire(new URL('../../apps/server/package.json', import.meta.url));
  const ts = require('typescript');
  const filename = 'sl10-rc11-r1-session-core.mjs';
  const source = ts.createSourceFile(
    filename, fs.readFileSync(new URL(filename, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.JS,
  );
  const runner = source.statements.find((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'runSl10Rc10R1SessionCore');
  assert.ok(runner?.body, 'RC11 runner entry point missing');
  const seedBlocks = [];
  function visit(node) {
    if (ts.isBlock(node)) {
      const start = node.statements.findIndex((stmt) =>
        stmt.getText(source) === 'const stageCounts = opts.stageCounts ?? checked.stageCounts;');
      const end = node.statements.findIndex((stmt) =>
        stmt.getText(source) === 'bootstrapSteps.fixturesSeeded = true;');
      if (start >= 0 && end > start && ts.isTryStatement(node.statements[end - 1])) {
        seedBlocks.push(source.text.slice(node.statements[start].getStart(source), node.statements[end].getStart(source)));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(runner.body);
  assert.equal(seedBlocks.length, 1, 'RC11 runner seeder block must be unique');
  return compileFunction(
    `return (async () => {
${seedBlocks[0]}
return { SESI, TOK, PKG_MAIN, PKG_FORBID, runPassword, tag };
})();`,
    ['migratorDb', 'checked', 'opts', 'crypto', 'pwMod', 'resolveSyntheticRoomTopology',
      'computeSyntheticExamSessionWindow', 'Date'],
    { filename },
  );
}

export async function seedVerifiedProfile({ db, authDb, databaseName, port, test, nowMs, hashPasswordArgon2id, seed }) {
  const { profile, counts, roomCount, capacityPerRoom, workloadSec } = test;
  assert.match(databaseName, /^mas_v4_sl2_test_rc11_(?:main|seed_\d+)$/);
  const identity = (await db.query(`
    SELECT current_database() AS database_name, current_user AS database_role,
           host(inet_server_addr()) AS address, inet_server_port() AS port,
           current_setting('server_version_num')::int / 10000 AS major,
           environment_class, allow_synthetic_fixtures
    FROM mas_meta.environment_identity WHERE singleton_id = 1
  `)).rows[0];
  assert.deepEqual(identity, {
    database_name: databaseName, database_role: 'mas_migrator', address: loopbackHost,
    port, major: 16, environment_class: 'MAS_V4_SL2_DISPOSABLE_TEST', allow_synthetic_fixtures: true,
  }, 'RC11 seeder target must be the isolated CI cluster');

  const baselineActors = (await db.query('SELECT count(*)::int AS count FROM auth.users')).rows[0].count;
  const details = await seed(
    db, {
      dbName: databaseName, stageCounts: resolveProfileStageCounts(profile), enduranceSec: workloadSec,
      syntheticEmailSuffix: '.synthetic.local',
    }, {}, crypto, { hashPasswordArgon2id }, resolveSyntheticRoomTopology,
    computeSyntheticExamSessionWindow, { now: () => nowMs },
  );
  const { SESI, PKG_MAIN, PKG_FORBID, tag } = details;
  const totalActors = (await db.query('SELECT count(*)::int AS count FROM auth.users')).rows[0].count;
  assert.equal(totalActors - baselineActors, counts.total, `${profile}: exact account delta`);
  const { rows: roles } = await db.query(`
    SELECT u.id, u.email, ur.role, ur.linked_entity_id, ur.active, ur.must_change_password
    FROM auth.users u LEFT JOIN public.user_roles ur ON ur.user_id = u.id
    WHERE u.email LIKE $1
  `, [tag.toLowerCase() + '-%']);
  assert.equal(roles.length, counts.total, `${profile}: role rows`);
  for (const field of ['id', 'email', 'linked_entity_id']) {
    assert.equal(new Set(roles.map((actor) => actor[field])).size, counts.total, `${profile}: unique ${field}`);
  }
  assert.ok(roles.every((actor) => actor.linked_entity_id?.startsWith(tag) && actor.active &&
    !actor.must_change_password && actor.email.endsWith('.synthetic.local')), `${profile}: active synthetic roles`);
  for (const [role, n] of Object.entries({ SISWA: counts.students, GURU: counts.teachers,
    PENGAWAS: counts.proctors, ADMIN: counts.admins })) {
    assert.equal(roles.filter((actor) => actor.role === role).length, n, `${profile}: persisted ${role}`);
  }

  const session = (await db.query(`
    SELECT s.tanggal::text, s.jam_mulai::text, s.jam_selesai::text, s.durasi_menit, s.period_id
    FROM public.exam_sessions s
    JOIN public.exam_periods e ON e.period_id = s.period_id AND e.is_current AND e.status = 'AKTIF'
    WHERE s.sesi_id = $1 AND s.status = 'AKTIF'
  `, [SESI])).rows[0];
  assert.ok(session, `${profile}: active session linked to current period`);
  const recordedWindow = jakartaWindows.find(([iso]) => Date.parse(iso) === nowMs);
  if (recordedWindow) {
    const [, tanggal, jam_mulai, jam_selesai] = recordedWindow;
    assert.deepEqual(
      [session.tanggal, session.jam_mulai, session.jam_selesai, session.durasi_menit],
      [tanggal, jam_mulai, jam_selesai, 180], `${profile}: persisted window`,
    );
  }
  const { rows: rooms } = await db.query(`
    SELECT r.ruang_id, r.physical_room_id, r.kapasitas, p.kapasitas_fisik,
           count(ep.peserta_id)::int AS seats,
           count(s.id_siswa)::int AS valid_seats
    FROM public.rooms r
    JOIN public.physical_rooms p ON p.physical_room_id = r.physical_room_id
      AND p.group_a_ruang_id = r.ruang_id AND p.period_id = r.period_id AND p.status = 'AKTIF'
    LEFT JOIN public.exam_participants ep ON ep.ruang_id = r.ruang_id
      AND ep.sesi_id = $2 AND ep.paket_id = $3 AND ep.period_id = r.period_id
      AND ep.status = 'AKTIF' AND ep.pilihan_status = 'AKTIF'
    LEFT JOIN public.students s ON s.id_siswa = ep.id_siswa AND s.stable_ruang_id = r.ruang_id
      AND s.stable_physical_room_id = p.physical_room_id AND s.status = 'AKTIF'
      AND s.credential_state = 'ACTIVE'
    LEFT JOIN public.user_roles ur ON ur.user_id = s.auth_user_id AND ur.role = 'SISWA' AND ur.active
    WHERE r.ruang_id LIKE $1 AND r.period_id = $4 AND r.group_slot = 'A' AND r.status = 'AKTIF'
      AND (s.id_siswa IS NULL OR ur.linked_entity_id = s.id_siswa)
    GROUP BY r.ruang_id, r.physical_room_id, r.kapasitas, p.kapasitas_fisik
  `, [tag + '-%', SESI, PKG_MAIN, session.period_id]);
  assert.equal(rooms.length, roomCount, `${profile}: active room groups`);
  assert.equal(new Set(rooms.map((r) => r.physical_room_id)).size, roomCount, `${profile}: physical rooms`);
  const minSeats = Math.floor(counts.students / roomCount);
  const maxSeats = Math.ceil(counts.students / roomCount);
  for (const r of rooms) {
    assert.equal(r.kapasitas, capacityPerRoom, `${profile}: group capacity`);
    assert.equal(r.kapasitas_fisik, capacityPerRoom, `${profile}: physical capacity`);
    assert.ok(r.seats >= minSeats && r.seats <= maxSeats && r.seats <= r.kapasitas, `${profile}: balanced seats`);
    assert.equal(r.seats, r.valid_seats, `${profile}: placement must match the student and group`);
  }
  const placement = (await db.query(`
    SELECT count(*)::int AS placements, count(DISTINCT id_siswa)::int AS students
    FROM public.exam_participants WHERE sesi_id = $1
  `, [SESI])).rows[0];
  assert.deepEqual(placement, { placements: counts.students, students: counts.students }, `${profile}: unique placements`);
  assert.equal(rooms.reduce((n, r) => n + r.valid_seats, 0), counts.students, `${profile}: no unlinked placements`);

  const { rows: staff } = await db.query(`
    SELECT p.auth_user_id, p.is_teacher, p.is_proctor, pa.ruang_id
    FROM public.proctors p
    JOIN public.user_roles ur ON ur.user_id = p.auth_user_id AND ur.active
      AND ur.linked_entity_id = p.id_pengawas
      AND ur.role = CASE WHEN p.is_proctor THEN 'PENGAWAS' ELSE 'GURU' END
    LEFT JOIN public.proctor_session_assignments pa ON pa.id_pengawas = p.id_pengawas
      AND pa.sesi_id = $2 AND pa.period_id = $3 AND pa.status = 'AKTIF'
    WHERE p.id_pengawas LIKE $1 AND p.status = 'AKTIF' AND p.credential_state = 'ACTIVE'
      AND p.assigned_mapel = ARRAY['MTK-SYN']::text[]
  `, [tag + '-%', SESI, session.period_id]);
  const assigned = staff.filter((actor) => actor.is_proctor && !actor.is_teacher);
  assert.equal(staff.length, counts.teachers + counts.proctors, `${profile}: active staff roster`);
  assert.equal(staff.filter((actor) => actor.is_teacher && !actor.is_proctor && !actor.ruang_id).length,
    counts.teachers, `${profile}: active subject teachers`);
  assert.equal(assigned.length, counts.proctors, `${profile}: active proctors`);
  assert.equal(new Set(assigned.map((actor) => actor.auth_user_id)).size, counts.proctors,
    `${profile}: unique assigned proctors`);
  assert.equal(new Set(assigned.map((actor) => actor.ruang_id)).size, counts.proctors,
    `${profile}: covered groups`);

  const roomIds = new Set(rooms.map((room) => room.ruang_id));
  await authDb.query('BEGIN');
  try {
    await authDb.query('SET LOCAL ROLE authenticated');
    for (const actor of assigned) {
      assert.ok(roomIds.has(actor.ruang_id), `${profile}: valid assigned room`);
      await authDb.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ role: 'authenticated', app_role: 'PENGAWAS', env: 'OFFICIAL', sub: actor.auth_user_id }),
      ]);
      const scope = (await authDb.query('SELECT public.rpc_verify_monitoring_scope($1, $2) AS scope',
        [SESI, actor.ruang_id])).rows[0].scope;
      assert.equal(scope.authorized, true, `${profile}: assigned proctor access`);
      assert.deepEqual(scope.target_room_ids, [actor.ruang_id], `${profile}: assigned proctor scope`);
    }
  } finally {
    await authDb.query('ROLLBACK');
  }

  const packages = (await db.query(`
    SELECT count(*)::int AS count FROM public.question_packages
    WHERE paket_id IN ($1, $2) AND period_id = $3 AND status = 'AKTIF' AND mode_default = 'OFFICIAL'
  `, [PKG_MAIN, PKG_FORBID, session.period_id])).rows[0];
  assert.equal(packages.count, 2, `${profile}: active packages`);
  const { rows: questions } = await db.query(`
    SELECT id_soal FROM public.questions WHERE paket_id = $1 AND status = 'AKTIF' ORDER BY urutan
  `, [PKG_MAIN]);
  assert.deepEqual(questions.map((q) => q.id_soal), ['Q1', 'Q2', 'Q3'], `${profile}: persisted questions`);
  const attempts = (await db.query('SELECT count(*)::int AS count FROM public.exam_attempts WHERE sesi_id = $1',
    [SESI])).rows[0];
  assert.equal(attempts.count, 0, `${profile}: attempts must be created by student admission`);
  return { ...details, assigned, rooms, seedWindowUtc: new Date(nowMs).toISOString() };
}

export async function verifyCacheRace(MonitoringProjectionCache) {
  const cache = new MonitoringProjectionCache({ ttlMs: 3000 });
  const key = 'race-test';
  const tags = ['session:race-test'];
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  let computations = 0;
  const load = () => cache.getOrCompute({ key, tags, compute: async () => {
    computations++;
    await slow;
    return { value: 'stale' };
  } });
  const first = load();
  const joined = load();
  cache.invalidateTags(tags);
  releaseSlow();
  const [miss, coalesced] = await Promise.all([first, joined]);
  assert.equal(computations, 1, 'Only one in-flight cache computation');
  assert.equal(miss.outcome, 'MISS', 'First cache computation misses');
  assert.equal(coalesced.outcome, 'COALESCED', 'Concurrent subscriber coalesces');
  assert.equal(miss.staleInFlightDiscarded, true, 'Invalidation discards stale in-flight result');
  const fresh = await cache.getOrCompute({ key, tags, compute: async () => ({ value: 'fresh' }) });
  assert.equal(fresh.outcome, 'MISS', 'Stale result did not repopulate cache');
  assert.deepEqual(fresh.value, { value: 'fresh' }, 'Fresh cache content');
  return true;
}
