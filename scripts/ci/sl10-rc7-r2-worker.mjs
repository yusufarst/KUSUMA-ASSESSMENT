// Sanitized SL10-RC7-R2 Isolated Real Application HTTP Worker (Fastify + Native PG16 + LocalMediaStore)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(path.resolve(process.env.SL10_WORKSPACE || path.resolve(__dir, '../..')));

const distUrl = (rel) => pathToFileURL(path.join(root, 'apps/server/dist', rel)).href;

const { validateEnv } = await import(distUrl('config/env.js'));
const { createRuntimePool } = await import(distUrl('db/pool.js'));
const { LocalMediaStore } = await import(distUrl('media/localStore.js'));
const { buildApp } = await import(distUrl('app.js'));

const config = validateEnv({
  ...process.env,
  NODE_ENV: process.env.NODE_ENV || 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_TRUST_PROXY_HOPS: process.env.MAS_TRUST_PROXY_HOPS || '1',
});

const mediaStore = config.media
  ? new LocalMediaStore({
      rootDir: config.media.rootDir,
      minFreeBytes: config.media.minFreeBytes,
      maxConcurrentUploads: config.media.maxConcurrentUploads,
      reconcileGraceMs: config.media.reconcileGraceMs,
    })
  : null;
if (mediaStore) {
  await mediaStore.init();
}

const pool = createRuntimePool(config.db);
const app = buildApp({
  config,
  pool,
  mediaStore,
  logger: false,
});

const listenPort = Number(process.env.MAS_SERVER_PORT ?? 0);
const address = await app.listen({ host: '127.0.0.1', port: listenPort });
const parsed = new URL(address);
const actualPort = Number(parsed.port);

console.log(
  'SL10_RC7_R2_WORKER_READY|' +
    JSON.stringify({
      host: '127.0.0.1',
      port: actualPort,
      pid: process.pid,
      origin: `http://127.0.0.1:${actualPort}`,
    })
);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await app.close();
  } catch {
    // ignore close error on shutdown
  }
  try {
    await pool.end();
  } catch {
    // ignore pool end error on shutdown
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
