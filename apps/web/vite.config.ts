import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const LOOPBACK_PROXY_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{2,5})?$/i;

function collectFilesSorted(rootDir: string, currentDir = rootDir): string[] {
  if (!fs.existsSync(currentDir)) return [];
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesSorted(rootDir, full));
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      results.push(rel);
    }
  }
  return results.sort();
}

function stampServiceWorkerVersionPlugin(): Plugin {
  return {
    name: 'mlatigrade-stamp-sw-version',
    apply: 'build',
    writeBundle(options) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, 'dist');
      const swPath = path.join(outDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;
      const swTemplate = fs.readFileSync(swPath, 'utf8');
      const relFiles = collectFilesSorted(outDir);
      const hash = crypto.createHash('sha256').update('mlatigrade-rc11:');
      for (const rel of relFiles) {
        if (rel === 'sw.js') {
          const tplSha = crypto.createHash('sha256').update(swTemplate, 'utf8').digest('hex');
          hash.update(`|sw.js:${tplSha}`);
          continue;
        }
        const fileSha = crypto
          .createHash('sha256')
          .update(fs.readFileSync(path.join(outDir, rel)))
          .digest('hex');
        hash.update(`|${rel}:${fileSha}`);
      }
      const versionHash = hash.digest('hex').slice(0, 16);
      const stamped = swTemplate.replace(/__MLATIGRADE_SW_VERSION__/g, `rc11-${versionHash}`);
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
