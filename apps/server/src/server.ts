import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { loadLocalEnvFileIfPresent, validateEnv } from './config/env.js';

async function main(): Promise<void> {
  const __filename = fileURLToPath(import.meta.url);
  const serverRoot = path.resolve(path.dirname(__filename), '..');

  if (process.env.NODE_ENV !== 'production') {
    loadLocalEnvFileIfPresent(serverRoot);
    if (!process.env.NODE_ENV) {
      process.env.NODE_ENV = 'development';
    }
  }

  const config = validateEnv(process.env);
  const app = buildApp({ config });

  // SL9: production never serves before the database proves the FINAL production identity (MAS_V4_PRODUCTION in mas_v4_prod of
  // cluster 16/mas_v4_prod), a complete approved ledger and runtime-role safety. A transitional bootstrap state cannot be served.
  if (config.nodeEnv === 'production') {
    const readiness = await app.inject({ method: 'GET', url: '/readyz' });
    if (readiness.statusCode !== 200) {
      await app.close().catch(() => undefined);
      throw new Error('production database not ready (final production identity, complete ledger and runtime-role safety are required)');
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down MAS V4 server gracefully');
    try {
      await app.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({
    host: config.server.host,
    port: config.server.port,
  });

  app.log.info(
    {
      host: config.server.host,
      port: config.server.port,
      nodeEnv: config.nodeEnv,
      operationalAuthorization: config.ops?.operationalAuthorization ?? 'UNVERIFIED',
      maintenanceMode: Boolean(config.ops?.maintenanceMode),
    },
    'MAS V4 standalone SL2 backend listening'
  );
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : 'Fatal startup error';
  console.error(`[MAS-V4-SERVER] Startup failed (fail-closed): ${message}`);
  process.exit(1);
});

