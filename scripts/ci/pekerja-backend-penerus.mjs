import assert from 'node:assert/strict';
import { buildApp } from '../../apps/server/dist/app.js';
import { validateEnv } from '../../apps/server/dist/config/env.js';

assert.ok(process.send, 'Jalankan melalui runner sintetis.');
let app;
process.once('disconnect', () => process.exit(1));
process.on('message', async ({ environment, close, simulatedRegression }) => {
  try {
    if (close) {
      await app.close();
      process.exit(0);
    }
    assert.equal(app, undefined);
    assert.equal(environment.MAS_DB_HOST, '127.0.0.1');
    assert.equal(environment.MAS_DB_NAME, 'mas_v4_sl2_test_ci_execution');
    app = buildApp({ config: validateEnv(environment), logger: false, mediaStore: null, realtime: { notifications: false } });
    if (simulatedRegression) {
      app.addHook('onRequest', async (request, reply) => {
        if (request.method === 'POST' && request.url === '/api/database/rpc/rpc_get_attempt_questions') {
          await reply.code(503).send({ error: 'SYNTHETIC_QUESTION_DELIVERY_REGRESSION' });
        }
      });
    }
    process.send({ origin: await app.listen({ host: '127.0.0.1', port: 0 }) });
  } catch (error) {
    process.send({ error: error.code ?? error.name }, () => process.exit(1));
  }
});
process.send({ waiting: true });
