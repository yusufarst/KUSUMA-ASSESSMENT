import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const LOOPBACK_PROXY_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{2,5})?$/i;

function stampServiceWorkerVersionPlugin(): Plugin {
  return {
    name: 'mlatigrade-stamp-sw-version',
    apply: 'build',
    writeBundle(options) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, 'dist');
      const swPath = path.join(outDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;
      const assetsDir = path.join(outDir, 'assets');
      const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).sort() : [];
      const versionHash = crypto
        .createHash('sha256')
        .update(`mlatigrade-l41p-r2:${files.join('|')}`)
        .digest('hex')
        .slice(0, 16);
      const swSource = fs.readFileSync(swPath, 'utf8');
      const stamped = swSource.replace(/__MLATIGRADE_SW_VERSION__/g, `l41p-r2-${versionHash}`);
      fs.writeFileSync(swPath, stamped, 'utf8');
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, __dirname, 'VITE_');
  const rawProxyTarget = (env.VITE_DEV_API_PROXY_TARGET || '').trim().replace(/\/$/, '');
  const useLoopbackDevProxy = command === 'serve' && LOOPBACK_PROXY_RE.test(rawProxyTarget);

  return {
    plugins: [react(), stampServiceWorkerVersionPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    ...(useLoopbackDevProxy
      ? {
          server: {
            host: '127.0.0.1',
            port: 5173,
            strictPort: false,
            proxy: {
              '/api': {
                target: rawProxyTarget,
                changeOrigin: true,
                secure: false,
              },
              '/functions': {
                target: rawProxyTarget,
                changeOrigin: true,
                secure: false,
              },
            },
          },
        }
      : {}),
    build: {
      target: 'es2022',
      sourcemap: false,
    },
  };
});
