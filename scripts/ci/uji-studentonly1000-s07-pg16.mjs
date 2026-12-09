import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto, { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { syntheticPngBytes, runRealAppScenarioSuite, runRc10AdapterSelfTest } from './sl10-rc11-r1-adapter.mjs';
import { computeSyntheticExamSessionWindow, resolveSyntheticRoomTopology } from './sl10-rc11-r1-session-core.mjs';
import { loadRunnerSeeder, profileCases, verifyProfileWindows } from './uji-sl11-rc11-fixtures.mjs';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const reviewedHelperSha = '74763f3efa72daa2ba85d56a8d1bb41cde8de489381dc0def49ee7e9961afdae';
const appRevision = 'af2db0906b693016905fe5f6c98c989bdb3ac60f';
const ledgerSha = '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86';
const sealedDistSha = '6ef2f461a41142a6809fa8d96f948d2e5837fcecc2623582543652c4f8acf245';
const internalAuthDbSha256 = '08aedb64961676d3001b4d8949c8971637fdd6f2e5a70fb1d1c8370823fb05f8';
const sealedModules = {
  'app.js': '8474476c72f4894e488eb083a2a8a04973a75900639a4e91fd1518796284be31',
  'auth/internalAuthDb.js': internalAuthDbSha256,
  'auth/routes.js': '0478be8992bd4af2962c5b37f0ad009fe1477e48041bccd0672f261de44f8f5b',
  'auth/service.js': '1c3c0de039e58bc3ef695df8dc277720240de36acfddc3fe18c8fad7f22e6776',
  'db/migrationManifest.js': '2d133c73db3967db5cb523fd5d4b198abdaddadd6692c5d78d7c2364688a46bf',
  'gateway/routes.js': 'd01db89eb5429b492c56096892eadf8249d9d3171661c01c277356d4fd58ce7e',
  'media/localStore.js': 'df2c302bbd0a9e605bb29c67c47f7fa99fcd2d0f33aaf6fc7c1b957d870854c4',
  'media/routes.js': 'b45d18d9ee1d6486e3f7292411d086f37151dc17ea58d8905225764527b18732',
  'server.js': '3e7ccbe6be5e5639fa177a0a755cb7879956372085a5915732f55772094e9c55',
};

// Called after database ownership and ledger verification, before the workload sees any actors.
export async function prepareStudentOnlyMediaFixture({
  migratorDb, origin, tag, dbHex, emailSuffix, packageId, hashPassword, http = fetch,
}) {
  const uid = crypto.randomUUID();
  const id = `${tag}-GUR-MEDIA-SEED`;
  const email = `${id.toLowerCase()}@staff${emailSuffix}`;
  const password = 'SynRc11Media-' + crypto.randomBytes(24).toString('base64url');
  const png = syntheticPngBytes('HOST_RC10');
  try {
    const passwordHash = await hashPassword(password);
    await migratorDb.query('BEGIN');
    await migratorDb.query(
      "INSERT INTO auth.users (id, email, email_verified, password_hash, password_algo, account_env) VALUES ($1, $2, TRUE, $3, 'argon2id', 'OFFICIAL');",
      [uid, email, passwordHash],
    );
    await migratorDb.query(
      "INSERT INTO public.user_roles (user_id, role, linked_entity_id, active, must_change_password) VALUES ($1, 'GURU', $2, TRUE, FALSE);",
      [uid, id],
    );
    await migratorDb.query(
      "INSERT INTO public.proctors (auth_user_id, id_pengawas, nama, username, status, credential_state, is_teacher, is_proctor, assigned_mapel) VALUES ($1, $2, $2, $3, 'AKTIF', 'ACTIVE', TRUE, FALSE, ARRAY['MTK-SYN']::text[]);",
      [uid, id, id.toLowerCase()],
    );
    await migratorDb.query('COMMIT');
  } catch {
    await migratorDb.query('ROLLBACK').catch(() => undefined);
    throw new Error('S07_SETUP_ACCOUNT_SEED_FAILED');
  }

  const headers = { 'content-type': 'application/json', connection: 'close' };
  let accessToken;
  let refreshToken;
  let sessionId;
  let mediaKey;
  let stage = 'LOGIN';
  let failure;
  let logoutVerified = false;
  try {
    const login = await http(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: { ...headers, 'x-forwarded-for': '10.2.99.5' },
      body: JSON.stringify({
        identifier: id, password, role_hint: 'GURU', client_type: 'WEB_BROWSER',
        device_id: `host-media-seed-rc10-${dbHex}`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const auth = await login.json();
    accessToken = auth?.accessToken;
    refreshToken = auth?.refreshToken;
    sessionId = auth?.session?.sessionId;
    if (login.status !== 200 || auth?.authenticated !== true || auth.user?.id !== uid ||
        auth.masProfile?.role !== 'GURU' || !Array.isArray(auth.masProfile.assigned_mapel) ||
        !auth.masProfile.assigned_mapel.includes('MTK-SYN') ||
        typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken ||
        typeof sessionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) {
      throw new Error('MEDIA_SEED_LOGIN_INVALID');
    }

    stage = 'UPLOAD';
    const upload = await http(`${origin}/functions/exam-media-guard`, {
      method: 'POST',
      headers: {
        ...headers, authorization: `Bearer ${accessToken}`,
        'x-action-confirmed': 'true', 'idempotency-key': `host-img-rc10-${dbHex}`,
      },
      body: JSON.stringify({
        paket_id: packageId, id_soal: 'Q1', file_name: 'q1.png', mime_type: 'image/png',
        base64: png.toString('base64'),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const asset = await upload.json();
    if (upload.status !== 201 || asset?.ok !== true || typeof asset.key !== 'string' ||
        !asset.key.startsWith(`packages/${packageId}/Q1/`) || asset.mime_type !== 'image/png' ||
        asset.size_bytes !== png.length || asset.sha256_hex !== sha256(png)) {
      throw new Error('MEDIA_SEED_UPLOAD_INVALID');
    }

    stage = 'REGISTRATION';
    const attached = await migratorDb.query(
      `UPDATE public.questions AS q SET media_keys = jsonb_build_array($1::text)
       WHERE q.paket_id = $2 AND q.id_soal = 'Q1'
         AND EXISTS (SELECT 1 FROM public.exam_media_assets
                     WHERE bucket = 'exam-media' AND object_key = $1 AND paket_id = $2 AND id_soal = 'Q1'
                       AND uploaded_by = $3 AND mime_type = 'image/png' AND sha256_hex = $4 AND size_bytes = $5);`,
      [asset.key, packageId, uid, sha256(png), png.length],
    );
    if (attached.rowCount !== 1) throw new Error('MEDIA_SEED_REGISTRATION_INVALID');
    mediaKey = asset.key;
  } catch {
    failure = `S07_SETUP_${stage}_FAILED`;
  }

  if (typeof accessToken === 'string' && accessToken) {
    try {
      const logout = await http(`${origin}/api/auth/logout`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(10000),
      });
      logoutVerified = logout.status === 200 && (await logout.json())?.loggedOut === true;
    } catch { /* The database isolation check still runs. */ }
  }

  // Keep the account and its references, but disable every login path for the new fixture.
  try {
    await migratorDb.query('BEGIN');
    const disabled = await migratorDb.query(
      `UPDATE auth.users SET disabled_at = now(), auth_version = auth_version + 1, updated_at = now()
       WHERE id = $1 AND email = $2;`, [uid, email],
    );
    const role = await migratorDb.query(
      "UPDATE public.user_roles SET active = FALSE, updated_at = now() WHERE user_id = $1 AND role = 'GURU';", [uid],
    );
    const staff = await migratorDb.query(
      "UPDATE public.proctors SET status = 'NONAKTIF', credential_state = 'LOCKED', updated_at = now() WHERE auth_user_id = $1;", [uid],
    );
    const { rows: [proof] } = await migratorDb.query(
      `SELECT (SELECT count(*)::int FROM auth.sessions WHERE user_id = $1 AND status = 'ACTIVE') AS active_sessions,
         (SELECT count(*)::int FROM auth.refresh_tokens
          WHERE user_id = $1 AND (status = 'ACTIVE' OR (status = 'ROTATED' AND revoked_at IS NULL))) AS usable_refresh_tokens,
         EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = $1 AND id::text = $2
                 AND status = 'LOGGED_OUT' AND revoked_at IS NOT NULL) AS seed_session_closed,
         EXISTS (SELECT 1 FROM auth.refresh_tokens WHERE user_id = $1 AND session_id::text = $2
                 AND status = 'REVOKED' AND revoked_at IS NOT NULL) AS seed_refresh_revoked;`,
      [uid, typeof sessionId === 'string' ? sessionId : null],
    );
    if ([disabled, role, staff].some(({ rowCount }) => rowCount !== 1) ||
        proof?.active_sessions !== 0 || proof.usable_refresh_tokens !== 0) {
      throw new Error('MEDIA_SEED_ISOLATION_INVALID');
    }
    await migratorDb.query('COMMIT');
    if (!failure && (!logoutVerified || proof.seed_session_closed !== true || proof.seed_refresh_revoked !== true)) {
      failure = 'S07_SETUP_LOGOUT_FAILED';
    }
  } catch {
    await migratorDb.query('ROLLBACK').catch(() => undefined);
    throw new Error('S07_SETUP_ACCOUNT_ISOLATION_FAILED');
  }
  if (failure) throw new Error(failure);
  return {
    mediaKey,
    evidence: {
      actor: 'GURU_MEDIA_SEED_SETUP_ONLY', subject: 'MTK-SYN', mediaRegistered: true,
      accountDisabled: true, seedSessionClosed: true, seedRefreshRevoked: true,
      activeSessions: 0, usableRefreshTokens: 0, workloadActorsAdded: 0,
    },
  };
}
// End verbatim reviewed helper.

function evidenceChecksum() {
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
  const start = source.indexOf('// Called after database ownership');
  const end = source.indexOf('// End verbatim reviewed helper.');
  assert.ok(start > 0 && end > start);
  assert.equal(sha256(source.slice(start, end)), reviewedHelperSha, 'Reviewed S07 helper digest');
  return reviewedHelperSha;
}

function verifyRuntime(root) {
  const dist = path.join(root, 'apps/server/dist');
  const files = fs.readdirSync(dist, { recursive: true }).filter((rel) => rel.endsWith('.js')).sort();
  const hashes = Object.fromEntries(files.map((rel) => [rel, sha256(fs.readFileSync(path.join(dist, rel)))]));
  const treeSha = sha256(files.map((rel) => rel + ':' + hashes[rel] + '\n').join(''));
  return {
    revision: appRevision, origin: 'GITHUB_SOURCE_BUILD', sealedArchiveExecuted: false,
    node: process.version, files: files.length, distTreeSha256: treeSha, sealedDistSha256: sealedDistSha,
    exactDistTreeMatch: treeSha === sealedDistSha,
    modules: Object.fromEntries(Object.entries(sealedModules).map(([name, expected]) => [
      name, { sha256: hashes[name], matchesSeal: hashes[name] === expected },
    ])),
  };
}

function clearEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|LANG|LC_ALL|HOME|TMP|TEMP|TMPDIR)$/i.test(key)));
}

async function startWorker(root, appEnv, runDir, handle) {
  const server = createServer();
  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [path.join(root, 'apps/server/dist/server.js')], {
    cwd: runDir,
    env: {
      ...clearEnvironment(), ...appEnv, MAS_SERVER_PORT: String(port), MAS_PUBLIC_ORIGIN: origin,
      MAS_JWT_SECRET: randomBytes(32).toString('base64url'),
      MAS_COOKIE_SECRET: randomBytes(32).toString('base64url'),
    },
    stdio: 'ignore',
  });
  handle.child = child;
  handle.closed = new Promise((resolve) => {
    child.once('error', () => resolve({ code: null, signal: null, spawnFailed: true }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
    try {
      const ready = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(500) });
      if (ready.status === 200 && (await ready.json()).database === 'ok') return origin;
    } catch { /* Retry within the startup budget. */ }
    await delay(200);
  }
  throw new Error('S07_WORKER_NOT_READY');
}

async function stopWorker(handle) {
  if (!handle.child) return false;
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill('SIGTERM');
  const settled = await Promise.race([handle.closed, delay(5000, null, { ref: false })]);
  if (settled) return settled.code === 0;
  handle.child.kill('SIGKILL');
  await Promise.race([handle.closed, delay(3000, null, { ref: false })]);
  return false;
}

async function caseResult(cases, id, fn) {
  try {
    const details = await fn();
    cases[id] = { result: 'PASS', ...details };
  } catch (error) {
    const safeCode = /^S07_SETUP_[A-Z_]+_FAILED$/.test(error?.message) ? error.message
      : /^[A-Z0-9_]{1,40}$/.test(error?.code ?? '') ? error.code : null;
    const location = /uji-studentonly1000-s07-pg16\.mjs:(\d+:\d+)/.exec(error?.stack ?? '')?.[1] ?? null;
    cases[id] = { result: 'FAIL', code: safeCode, location };
    throw new Error('S07_CASE_' + id);
  }
}

export async function runFocusedS07({ root, runDir, appEnv, db, hashPassword, evidence }) {
  const cases = evidence.cases = {};
  const handle = {};
  const png = syntheticPngBytes('HOST_RC10');
  const pngSha = sha256(png);
  const cohort = { students: 2, teachers: 0, proctors: 0, admins: 0, total: 2 };
  const students = [];
  const admins = [];
  const teachers = [];
  const proctors = [];
  const seedIdentities = [];
  const seed = loadRunnerSeeder();
  const dbName = appEnv.MAS_DB_NAME;
  let fixtures;
  let origin;
  let good;
  let forbiddenKey;
  let failureUploadStatus;

  evidence.reviewedHelperSha256 = evidenceChecksum();
  evidence.proposalSessionCoreSha256 = '60898b7fc0bce1c1dbb5777ba42ee8ffadd43511aca2908896546156e0d81347';
  evidence.proposalTestSha256 = '9fca089bef6a136a19bb2eaa67d1e84c849be1210f19752bd561be2e981a1a2b';
  evidence.provenance = verifyRuntime(root);
  evidence.regressions = {
    profileWindows: profileCases.map(verifyProfileWindows).reduce((n, row) => n + row.windowCases, 0),
    adapter: runRc10AdapterSelfTest().selfTest,
    continuity: 'WORKSTATION_ONLY_PRIVATE_BASH_PARITY',
  };
  assert.equal(evidence.regressions.profileWindows, 77);
  assert.equal(evidence.regressions.adapter, 'PASS');

  const post = (endpoint, body, headers = {}) => fetch(origin + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });

  try {
    await caseResult(cases, '01_STUDENT_ONLY_SEED', async () => {
      const { rows: [identity] } = await db.query(
        "SELECT current_database() AS db, current_user AS db_role, environment_class, allow_synthetic_fixtures FROM mas_meta.environment_identity WHERE singleton_id = 1;",
      );
      assert.deepEqual(identity, {
        db: dbName, db_role: 'mas_migrator',
        environment_class: 'MAS_V4_SL2_DISPOSABLE_TEST', allow_synthetic_fixtures: true,
      });
      const { rows: [ledger] } = await db.query(
        'SELECT count(*)::int AS steps, encode(pg_catalog.sha256(convert_to(string_agg(seq_no::text || \'|\' || migration_name || \'|\' || source_category || \'|\' || sha256_hex || \'|\' || byte_size::text, chr(10) ORDER BY seq_no), \'UTF8\')), \'hex\') AS digest FROM mas_meta.schema_migrations;',
      );
      assert.deepEqual(ledger, { steps: 49, digest: ledgerSha });
      evidence.ledger = ledger;
      fixtures = await seed(db, { dbName, stageCounts: cohort, enduranceSec: 600, syntheticEmailSuffix: '.synthetic.local' },
        {}, crypto, { hashPasswordArgon2id: hashPassword }, resolveSyntheticRoomTopology, computeSyntheticExamSessionWindow, Date);
      const { rows: actors } = await db.query(
        'SELECT role, linked_entity_id AS id FROM public.user_roles WHERE active AND linked_entity_id LIKE $1 ORDER BY linked_entity_id;',
        [fixtures.tag + '-%'],
      );
      assert.equal(actors.length, 2);
      for (const actor of actors) {
        assert.equal(actor.role, 'SISWA');
        students.push({ id: actor.id, password: fixtures.runPassword });
      }
      return { students: students.length, teachers: 0, admins: 0, proctors: 0 };
    });

    const extraPackage = fixtures.PKG_MAIN + '-OTHER';
    await db.query(
      "INSERT INTO public.question_packages (paket_id, nama_paket, mapel, durasi_menit, mode_default, status, period_id) SELECT $1, 'Other synthetic package', mapel, durasi_menit, mode_default, status, period_id FROM public.question_packages WHERE paket_id = $2;",
      [extraPackage, fixtures.PKG_MAIN],
    );
    await db.query(
      "INSERT INTO public.questions (paket_id, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status) SELECT target.pkg, id_soal, urutan, jenis_soal, pertanyaan_html, opsi_a, opsi_b, opsi_c, opsi_d, kunci_jawaban, poin, status FROM public.questions CROSS JOIN (VALUES ($2::text), ($3::text)) AS target(pkg) WHERE paket_id = $1 AND id_soal = 'Q1';",
      [fixtures.PKG_MAIN, extraPackage, fixtures.PKG_FORBID],
    );
    origin = await startWorker(root, appEnv, runDir, handle);
    evidence.worker = { entry: 'apps/server/dist/server.js', loopbackReady: true, separateProcess: true };

    const attempt = async (tag, packageId, dbHex, addForbidden) => {
      const trace = {};
      const statusEvidence = {};
      evidence[addForbidden ? 'positiveSetupHttp' : 'negativeSetupHttp'] = statusEvidence;
      const labels = {
        '/api/auth/login': 'login', '/functions/exam-media-guard': 'upload', '/api/auth/logout': 'logout',
      };
      const http = async (url, opts) => {
        assert.equal(new URL(url).origin, origin);
        const name = labels[new URL(url).pathname];
        assert.ok(name);
        const response = await fetch(url, opts);
        trace[name] = { status: response.status };
        statusEvidence[name] = response.status;
        if (name === 'upload' && !addForbidden) failureUploadStatus = response.status;
        if (name === 'login' && response.status === 200) {
          trace.login.body = JSON.parse(opts.body);
          trace.login.auth = await response.clone().json();
          seedIdentities.push(trace.login.auth.masProfile.linked_entity_id);
          const { rows: [actor] } = await db.query(
            'SELECT u.auth_version, r.role, p.assigned_mapel, p.is_teacher, p.is_proctor FROM auth.users u JOIN public.user_roles r ON r.user_id = u.id JOIN public.proctors p ON p.auth_user_id = u.id WHERE u.id = $1;',
            [trace.login.auth.user.id],
          );
          trace.initialActor = actor;
        }
        if (name === 'upload' && response.status === 201) {
          trace.upload.asset = await response.clone().json();
          if (addForbidden) {
            const secondary = await post('/functions/exam-media-guard', {
              ...JSON.parse(opts.body), paket_id: extraPackage,
            }, { ...opts.headers, 'idempotency-key': 's07-ci-secondary-asset' });
            assert.equal(secondary.status, 201);
            forbiddenKey = (await secondary.json()).key;
          }
        }
        return response;
      };
      const fixture = await prepareStudentOnlyMediaFixture({
        migratorDb: db, origin, tag, dbHex, emailSuffix: '.synthetic.local', packageId, hashPassword, http,
      });
      return { fixture, trace };
    };

    await caseResult(cases, '02_SETUP_TEACHER', async () => {
      good = await attempt(fixtures.tag, fixtures.PKG_MAIN, 's07main', true);
      const actor = good.trace.initialActor;
      assert.equal(actor.role, 'GURU');
      assert.deepEqual(actor.assigned_mapel, ['MTK-SYN']);
      assert.equal(actor.is_teacher, true);
      assert.equal(actor.is_proctor, false);
      return { role: actor.role, assignedSubject: 'MTK-SYN' };
    });
    const { fixture, trace } = good;
    const auth = trace.login.auth;
    await caseResult(cases, '03_REAL_LOGIN', async () => {
      assert.equal(trace.login.status, 200);
      assert.equal(auth.authenticated, true);
      return { http: 200 };
    });
    await caseResult(cases, '04_REAL_UPLOAD', async () => {
      assert.equal(trace.upload.status, 201);
      return { http: 201 };
    });
    await caseResult(cases, '05_UPLOAD_METADATA', async () => {
      const asset = trace.upload.asset;
      assert.equal(asset.key, fixture.mediaKey);
      assert.equal(asset.mime_type, 'image/png');
      assert.equal(asset.size_bytes, png.length);
      assert.equal(asset.sha256_hex, pngSha);
      return { mime: asset.mime_type, bytes: asset.size_bytes, sha256: pngSha, keyMatches: true };
    });
    await caseResult(cases, '06_REGISTERED_AND_ATTACHED', async () => {
      const { rows: [registered] } = await db.query(
        "SELECT q.media_keys = jsonb_build_array(a.object_key) AS attached, a.uploaded_by = $2 AS owner_matches FROM public.exam_media_assets a JOIN public.questions q ON q.paket_id = a.paket_id AND q.id_soal = a.id_soal WHERE a.bucket = 'exam-media' AND a.object_key = $1 AND a.paket_id = $3 AND a.id_soal = 'Q1';",
        [fixture.mediaKey, auth.user.id, fixtures.PKG_MAIN],
      );
      assert.deepEqual(registered, { attached: true, owner_matches: true });
      return registered;
    });
    await caseResult(cases, '07_REAL_LOGOUT', async () => {
      assert.equal(trace.logout.status, 200);
      assert.equal(fixture.evidence.seedSessionClosed, true);
      return { http: 200 };
    });
    const { rows: [lifecycle] } = await db.query(
      "SELECT u.disabled_at IS NOT NULL AS disabled, u.auth_version, r.active, p.status AS staff_status, p.credential_state, s.status AS session_status, rt.status AS refresh_status, (SELECT count(*)::int FROM auth.sessions WHERE user_id = u.id AND status = 'ACTIVE') AS active_sessions, (SELECT count(*)::int FROM auth.refresh_tokens WHERE user_id = u.id AND (status = 'ACTIVE' OR (status = 'ROTATED' AND revoked_at IS NULL))) AS usable_refresh FROM auth.users u JOIN public.user_roles r ON r.user_id = u.id JOIN public.proctors p ON p.auth_user_id = u.id JOIN auth.sessions s ON s.user_id = u.id AND s.id = $2 JOIN auth.refresh_tokens rt ON rt.session_id = s.id WHERE u.id = $1;",
      [auth.user.id, auth.session.sessionId],
    );
    await caseResult(cases, '08_SESSION_AND_REFRESH_REVOKED', async () => {
      assert.equal(lifecycle.session_status, 'LOGGED_OUT');
      assert.equal(lifecycle.refresh_status, 'REVOKED');
      return { session: lifecycle.session_status, refresh: lifecycle.refresh_status };
    });
    await caseResult(cases, '09_ACCOUNT_DEACTIVATION', async () => {
      assert.equal(lifecycle.disabled, true);
      assert.ok(BigInt(lifecycle.auth_version) > BigInt(trace.initialActor.auth_version));
      assert.equal(lifecycle.active, false);
      assert.equal(lifecycle.staff_status, 'NONAKTIF');
      assert.equal(lifecycle.credential_state, 'LOCKED');
      return { disabled: true, authVersionAdvanced: true, roleActive: false, staffLocked: true };
    });
    await caseResult(cases, '10_ZERO_ACTIVE_SESSIONS', async () => {
      assert.equal(lifecycle.active_sessions, 0);
      assert.equal(lifecycle.usable_refresh, 0);
      return { sessions: 0, refresh: 0 };
    });
    const denied = async (response) => {
      assert.ok([401, 403].includes(response.status));
      await response.arrayBuffer();
      return { http: response.status };
    };
    const sameIp = { 'x-forwarded-for': '10.2.99.5' };
    await caseResult(cases, '11_RELOGIN_DENIED', async () => denied(await post('/api/auth/login', trace.login.body, sameIp)));
    await caseResult(cases, '12_REFRESH_DENIED', async () => denied(await post('/api/auth/refresh', {
      refresh_token: auth.refreshToken, device_id: trace.login.body.device_id, refresh_request_id: randomUUID(),
    }, sameIp)));
    await caseResult(cases, '13_BEARER_DENIED', async () => denied(await fetch(origin + '/api/auth/me', {
      headers: { authorization: 'Bearer ' + auth.accessToken }, signal: AbortSignal.timeout(10000),
    })));

    let reads = 0;
    let exactPng = true;
    let studentBearer;
    const realFetch = globalThis.fetch;
    let suite;
    try {
      globalThis.fetch = async (url, request) => {
        const res = await realFetch(url, request);
        const parsed = new URL(url);
        if (parsed.origin === origin && parsed.pathname === '/functions/exam-media-guard' &&
            parsed.searchParams.get('key') === fixture.mediaKey && res.status === 200) {
          exactPng &&= Buffer.from(await res.clone().arrayBuffer()).equals(png);
          studentBearer = request.headers.authorization;
          reads++;
        }
        return res;
      };
      suite = await runRealAppScenarioSuite({
        origin, pgClient: db, students, teachers, admins, proctors, offeredUsers: cohort.total,
        profile: 'StudentOnly1000', smokeOnly: true, sesiId: fixtures.SESI, paketId: fixtures.PKG_MAIN,
        forbiddenPaketId: fixtures.PKG_FORBID, sessionToken: fixtures.TOK, mediaKey: fixture.mediaKey,
        scenariosSubset: ['S01_SYNC_LOGIN_1000', 'S02_SYNC_ADMISSION', 'S07_MEDIA_DELIVERY'],
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    const s07 = suite.scenarios.find(({ id }) => id === 'S07_MEDIA_DELIVERY');
    await caseResult(cases, '14_STUDENT_ACTIVE_ATTEMPT_READ', async () => {
      assert.equal(suite.scenarios.length, 3);
      assert.ok(suite.scenarios.every(({ status }) => status === 'PASS_CI_SMOKE'));
      assert.equal(reads, cohort.students);
      assert.equal(s07.totalOperations, cohort.students + 1);
      assert.equal(s07.successfulOperations, cohort.students);
      assert.equal(suite.hostExecutionOccurred, false);
      return { studentReads: reads, executedScenarios: 3, s07Operations: s07.totalOperations };
    });
    await caseResult(cases, '15_ACTUAL_PNG_BYTES', async () => {
      assert.equal(exactPng, true);
      assert.equal(reads, cohort.students);
      return { byteIdentical: true, sha256: pngSha };
    });
    await caseResult(cases, '16_CROSS_PACKAGE_DENIED', async () => {
      assert.equal(s07.details.forgedMediaStatus, 403);
      assert.equal(s07.expectedRejections, 1);
      assert.ok(forbiddenKey);
      const { rows: [asset] } = await db.query(
        "SELECT paket_id = $2 AS in_other_package FROM public.exam_media_assets WHERE bucket = 'exam-media' AND object_key = $1;",
        [forbiddenKey, extraPackage],
      );
      assert.equal(asset.in_other_package, true);
      const negative = await fetch(origin + '/functions/exam-media-guard?key=' + encodeURIComponent(forbiddenKey), {
        headers: { authorization: studentBearer }, signal: AbortSignal.timeout(10000),
      });
      assert.equal(negative.status, 403);
      await negative.arrayBuffer();
      return { forgedKeyHttp: 403, registeredOtherPackageHttp: 403 };
    });
    await caseResult(cases, '17_REAL_FAILURE_STOPS_BEFORE_WORKLOAD', async () => {
      let workloadStarted = false;
      await assert.rejects(async () => {
        await attempt(fixtures.tag + '-FAIL', fixtures.PKG_FORBID, 's07fail', false);
        workloadStarted = true;
      }, { message: 'S07_SETUP_UPLOAD_FAILED' });
      assert.equal(workloadStarted, false);
      assert.equal(failureUploadStatus, 403);
      const { rows: [failed] } = await db.query(
        "SELECT u.disabled_at IS NOT NULL AS disabled, (SELECT count(*)::int FROM auth.sessions WHERE user_id = u.id AND status = 'ACTIVE') AS active_sessions FROM auth.users u JOIN public.user_roles r ON r.user_id = u.id WHERE r.linked_entity_id = $1;",
        [fixtures.tag + '-FAIL-GUR-MEDIA-SEED'],
      );
      assert.deepEqual(failed, { disabled: true, active_sessions: 0 });
      return { uploadHttp: failureUploadStatus, workloadInvocations: 0, setupAccountDisabled: true };
    });
    await caseResult(cases, '19_SETUP_EXCLUDED_FROM_ARRAYS_AND_COVERAGE', async () => {
      assert.equal(seedIdentities.length, 2);
      assert.equal(teachers.length + proctors.length + admins.length, 0);
      assert.ok(students.every((student) => !seedIdentities.includes(student.id)));
      assert.deepEqual(suite.actorCoverage.distinctActiveByRole, { SISWA: cohort.students });
      return { configuredStaff: 0, activeWorkloadStudents: cohort.students, activeWorkloadStaff: 0 };
    });
  } finally {
    evidence.workerStopped = await stopWorker(handle);
  }
  assert.equal(evidence.workerStopped, true, 'Worker must stop before database cleanup');
}
