import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../apps/server/dist/app.js';
import { validateEnv } from '../../apps/server/dist/config/env.js';
import { LocalMediaStore, defaultMediaFsOps } from '../../apps/server/dist/media/localStore.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { Pool } = createRequire(path.join(repoRoot, 'apps/server/package.json'))('pg');

const init = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('CHILD_INIT_TIMEOUT')), 15_000);
  process.once('message', msg => {
    if (msg?.type === 'init') {
      clearTimeout(timer);
      resolve(msg);
    }
  });
});

const {
  workerName,
  dbHost,
  dbPort,
  dbName,
  runtimePassword,
  mediaRoot,
  jwtSecret,
  cookieSecret,
  hookMode = 'NONE',
} = init;

assert.ok(workerName && dbHost && dbPort && dbName && runtimePassword && mediaRoot && jwtSecret && cookieSecret);

// Validate via isolated SL2 port 55432, then point runtime pool at ephemeral CI cluster port (e.g. 18644) without touching env.ts.
const baseCfg = validateEnv({
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_HOST: dbHost,
  MAS_DB_PORT: '55432',
  MAS_DB_NAME: dbName,
  MAS_DB_RUNTIME_USER: 'mas_app_runtime',
  MAS_DB_RUNTIME_PASSWORD: runtimePassword,
  MAS_DB_POOL_MAX: '2',
  MAS_DB_STATEMENT_TIMEOUT_MS: '15000',
  MAS_MEDIA_ROOT: mediaRoot,
  MAS_JWT_SECRET: jwtSecret,
  MAS_COOKIE_SECRET: cookieSecret,
  MAS_REAUTH_WINDOW_SECONDS: '300',
});

const cfg = {
  ...baseCfg,
  db: { ...baseCfg.db, port: Number(dbPort), poolMax: 2 },
};

const rawPool = new Pool({
  host: cfg.db.host,
  port: cfg.db.port,
  database: cfg.db.database,
  user: cfg.db.user,
  password: cfg.db.password,
  max: 2,
  idleTimeoutMillis: 15_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 15_000,
  application_name: `kusuma-worker-${workerName}`,
});
rawPool.on('error', () => undefined);

function waitForRelease(barrierName) {
  return new Promise(resolve => {
    const handler = msg => {
      if (msg?.type === 'release' && msg.name === barrierName) {
        process.off('message', handler);
        resolve(msg);
      }
    };
    process.on('message', handler);
    process.send?.({ type: 'barrier', worker: workerName, name: barrierName });
  });
}

let currentHook = hookMode;
let renameCount = 0;

// Wrap pool.connect() ONLY when testing deterministic kill-before-commit or mid-reconcile DB loss.
const pool = {
  get totalCount() {
    return rawPool.totalCount;
  },
  get idleCount() {
    return rawPool.idleCount;
  },
  get waitingCount() {
    return rawPool.waitingCount;
  },
  async connect() {
    const client = await rawPool.connect();
    const origQuery = client.query.bind(client);
    const wrapped = {
      on: (...args) => client.on(...args),
      off: (...args) => client.off(...args),
      release: (...args) => client.release(...args),
      async query(q, values) {
        const sql = typeof q === 'string' ? q : String(q?.text ?? '');
        if (currentHook === 'KILL_BEFORE_FENCE_COMMIT' && sql.includes('rpc_begin_media_maintenance_fence')) {
          const res = await origQuery(q, values);
          await waitForRelease('before_fence_commit');
          return res;
        }
        if (currentHook === 'FAIL_LOOKUP_DB_LOSS' && sql.includes('rpc_sl5_media_reconcile_lookup')) {
          throw Object.assign(new Error('Simulated DB connection loss mid-reconciliation'), { code: '08006' });
        }
        return origQuery(q, values);
      },
    };
    return wrapped;
  },
  async end() {
    await rawPool.end();
  },
};

const fsOps = {
  ...defaultMediaFsOps,
  async rename(from, to) {
    if (currentHook === 'BARRIER_BEFORE_FIRST_RENAME' && renameCount === 0) {
      await waitForRelease('before_first_rename');
    }
    const res = await defaultMediaFsOps.rename(from, to);
    renameCount += 1;
    if (currentHook === 'BARRIER_AFTER_FIRST_RETIRE_RENAME' && renameCount === 1) {
      await waitForRelease('after_first_rename');
    }
    return res;
  },
};

const store = new LocalMediaStore({
  rootDir: fs.realpathSync.native(mediaRoot),
  reconcileGraceMs: 0,
  fsOps,
});

const app = buildApp({
  config: cfg,
  pool,
  mediaStore: store,
  logger: false,
  realtime: { notifications: false },
});

process.on('message', async msg => {
  if (msg?.type === 'setHook') {
    currentHook = msg.hookMode ?? 'NONE';
    renameCount = 0;
    process.send?.({ type: 'hookUpdated', worker: workerName, hookMode: currentHook });
  } else if (msg?.type === 'close') {
    try {
      await app.close();
      await rawPool.end();
    } finally {
      process.send?.({ type: 'closed', worker: workerName });
      process.exit(0);
    }
  }
});

const address = await app.listen({ host: '127.0.0.1', port: 0 });
process.send?.({ type: 'ready', worker: workerName, url: address, pid: process.pid });
