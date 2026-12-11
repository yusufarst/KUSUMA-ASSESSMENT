import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(new URL('../../apps/web/node_modules/playwright-core/index.mjs', import.meta.url));
const defaultLabApi = 'http://127.0.0.1:3111';
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const roles = {
  ADMIN: ['/admin/beranda', '/admin/ujian', '/admin/pengguna/siswa', '/admin/pengguna/guru-pengawas', '/admin/sesi',
    '/admin/paket-soal', '/admin/bank-soal', '/admin/monitoring', '/admin/hasil', '/admin/pengaturan'],
  GURU: ['/guru', '/guru/bank-soal', '/guru/paket-soal', '/guru/hasil'],
  PENGAWAS: ['/pengawas/ruang', '/pengawas/token'],
  SISWA: ['/siswa', '/siswa/persiapan'],
};
const roleLanding = {
  ADMIN: /^\/admin(?:\/|$)/, GURU: /^\/guru(?:\/|$)/,
  PENGAWAS: /^\/pengawas(?:\/|$)/, SISWA: /^\/siswa(?:\/|$)/,
};
const staticEndpoints = new Set(['/functions/auth-resolve-login', '/api/auth/public-config', '/api/auth/refresh', '/api/announcements/active', '/healthz']);
const allowedRelations = new Set(['question_packages','questions','rooms','physical_rooms','exam_sessions','exam_periods','exam_participants','proctor_session_assignments','students','proctors','user_roles','exam_results','violation_logs']);
const allowedRpc = new Set(['rpc_admin_exam_readiness','rpc_admin_exam_readiness_summary','rpc_get_my_auth_context','rpc_get_active_announcements','rpc_list_active_announcements']);

function sanitize(url) {
  const path = new URL(url).pathname;
  if (staticEndpoints.has(path)) return path;
  const base = path.split('/').at(-1);
  if (allowedRelations.has(base)) return 'records/' + base;
  if (allowedRpc.has(base)) return 'rpc/' + base;
  if (/^\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(path)) return path;
  if (Object.values(roles).flat().includes(path)) return path;
  return path.startsWith('/api/') ? 'api/lain' : path.startsWith('/functions/') ? 'fungsi/lain' : 'aset/lain';
}

async function instrument(page) {
  await page.addInitScript(() => {
    window.perfLab = { longTasks: [], shifts: [], lcp: null };
    for (const type of ['longtask','layout-shift','largest-contentful-paint']) {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
      new PerformanceObserver((observer) => {
        for (const entry of observer.getEntries()) {
          if (type === 'longtask') window.perfLab.longTasks.push({ t: entry.startTime, ms: entry.duration });
          if (type === 'layout-shift' && !entry.hadRecentInput) window.perfLab.shifts.push({ t: entry.startTime, value: entry.value });
          if (type === 'largest-contentful-paint') window.perfLab.lcp = entry.startTime;
        }
      }).observe({ type, buffered: true });
    }
  });
  const results = [];
  const pending = new Map();
  let pageScope = 'login';
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Performance.enable');
  cdp.on('Network.requestWillBeSent', ({ requestId, request, timestamp, type }) => {
    if (!request.url.startsWith('https:') && !request.url.startsWith('http:')) return;
    const path = new URL(request.url).pathname;
    const background = type === 'EventSource' || /\/(?:realtime|telemetry|performance|heartbeat|rum)(?:\/|$)/i.test(path);
    const row = { order: results.length + 1, route: sanitize(request.url), method: request.method, type, background, scope: pageScope, t: timestamp, observedMs: Math.round(performance.now()) };
    results.push(row);
    pending.set(requestId, row);
  });
  cdp.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
    const row = pending.get(requestId);
    if (!row) return;
    const t = response.timing;
    Object.assign(row, { status: response.status, protocol: response.protocol, ttfbMs: Math.round((timestamp - row.t) * 1000),
      dnsMs: t?.dnsStart >= 0 ? t.dnsEnd - t.dnsStart : null,
      tcpMs: t?.connectStart >= 0 ? (t.sslStart >= 0 ? t.sslStart : t.connectEnd) - t.connectStart : null,
      tlsMs: t?.sslStart >= 0 ? t.sslEnd - t.sslStart : null,
      reused: response.connectionReused, cached: response.fromDiskCache || response.fromServiceWorker,
    });
  });
  cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength, timestamp }) => {
    const row = pending.get(requestId);
    if (row) Object.assign(row, { wireBytes: encodedDataLength, totalMs: Math.round((timestamp - row.t) * 1000) });
    pending.delete(requestId);
  });
  cdp.on('Network.loadingFailed', ({ requestId, canceled }) => {
    const row = pending.get(requestId);
    if (row) row.failed = canceled ? 'cancelled' : true;
    pending.delete(requestId);
  });
  const relevant = (row) => /^(records|rpc|api|fungsi)\//.test(row.route) || staticEndpoints.has(row.route);
  async function quiet(scope) {
    let stableSince = performance.now();
    let length = -1;
    const deadline = stableSince + 2500;
    while (performance.now() < deadline) {
      await delay(60);
      const active = [...pending.values()].some((row) => row.scope === scope && relevant(row) && !row.background);
      const scopedCount = results.filter((row) => row.scope === scope && relevant(row) && !row.background).length;
      if (active || scopedCount !== length) stableSince = performance.now();
      else if (performance.now() - stableSince >= 350) return true;
      length = scopedCount;
    }
    return false;
  }
  async function mainThread() {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.filter(({ name }) => ['ScriptDuration','TaskDuration','LayoutDuration','RecalcStyleDuration','JSHeapUsedSize'].includes(name))
      .map(({name,value}) => [name, Math.round(name.endsWith('Duration') ? value * 1000 : value)]));
  }
  return { results, quiet, mainThread, setScope: (scope) => { pageScope = scope; } };
}

async function staticServer(root) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    try {
      if (!/^\/[A-Za-z0-9_./-]*$/.test(pathname) || pathname.includes('..')) throw new Error();
      const file = extname(pathname) ? pathname : '/index.html';
      const bytes = await readFile(resolve(root, '.' + file));
      const gzip = /\.(html|js|css)$/.test(file) && /gzip/.test(req.headers['accept-encoding'] ?? '');
      const body = gzip ? gzipSync(bytes, { level: 1 }) : bytes;
      res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream',
        'Content-Length': body.length, 'Cache-Control': file.startsWith('/assets/') ? 'public,max-age=31536000,immutable' : 'no-store',
        ...(gzip && { 'Content-Encoding': 'gzip' }) }).end(body);
    } catch { res.writeHead(404).end(); }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

async function nav(page, path) {
  return page.evaluate((to) => {
    const link = Array.from(document.querySelectorAll('a[href]')).find((a) => a.getAttribute('href') === to);
    if (link) { link.click(); return 'link'; }
    const state = { ...(history.state || {}), idx: (history.state?.idx ?? 0) + 1, key: 'perf-nav' };
    history.pushState(state, '', to);
    window.dispatchEvent(new PopStateEvent('popstate', { state }));
    return 'spa';
  }, path);
}

async function waitHeading(page) {
  await page.locator('#main-content h1').first().waitFor({ timeout: 14000 });
}

function primaryMarker(page, pathname) {
  switch (pathname) {
    case '/admin/beranda':
      return page.getByRole('link', { name: /daftar ujian|kelola ujian/i }).first();
    case '/admin/ujian':
      return page.getByRole('textbox', { name: 'Cari kode ujian' });
    case '/admin/monitoring':
      return page.getByPlaceholder('Ketik NIS, nama peserta, atau kelas...');
    case '/admin/ujian/UJI-PEMILIK-B':
      return page.getByRole('link', { name: 'Monitoring ujian ini' });
    case '/admin/hasil':
      return page.getByPlaceholder('Nama siswa, NIS, atau kode paket...');
    case '/guru':
    case '/guru/beranda':
      return page.getByRole('link', { name: 'Buka Paket Soal' }).first();
    case '/guru/ujian':
      return page.getByText('Ujian Sintetis A', { exact: true }).first();
    case '/guru/paket-soal':
      return page.getByText('Paket Browser Guru', { exact: true }).first();
    case '/guru/bank-soal':
      return page.getByRole('button', { name: /^Ubah soal UJI-Q-EDIT(?:-MOBIL)?$/ }).first();
    case '/guru/hasil':
      return page.getByRole('tab', { name: 'Hasil Siswa', exact: true });
    case '/pengawas':
    case '/pengawas/ruang':
      return page.getByText('Siswa Uji Satu', { exact: true }).first();
    case '/pengawas/token':
      return page.getByRole('button', { name: 'Muat Ulang', exact: true }).first();
    case '/siswa':
      return page.getByRole('button', { name: /Riwayat|Buka Halaman Persiapan/i }).first();
    default:
      return null;
  }
}

async function measureRoutes(page, recorder, paths) {
  const runs = [];
  for (const cache of ['pertama', 'ulang']) {
    for (const path of paths) {
      const destination = new URL(path, page.url());
      if (page.url() === destination.href) continue;
      const index = recorder.results.length;
      const metricsBefore = await recorder.mainThread();
      const priorHeading = await page.evaluate(() => document.querySelector('#main-content h1')?.textContent ?? null);
      const start = performance.now();
      const scope = cache + ':' + path + ':' + index;
      recorder.setScope(scope);
      const kind = await nav(page, path);
      try {
        await page.waitForURL((url) => url.pathname === destination.pathname && url.search === destination.search, { timeout: 5000 });
        const marker = primaryMarker(page, destination.pathname);
        if (marker) {
          await marker.waitFor({ timeout: 5000 }).catch(() => {});
        } else if (priorHeading) await page.waitForFunction((prior) => {
          const next = document.querySelector('#main-content h1')?.textContent;
          return Boolean(next && next !== prior);
        }, priorHeading, { timeout: 5000 });
        const headingMs = Math.round(performance.now() - start);
        let primaryMs = null;
        let primaryState = 'marker_unavailable';
        if (marker) {
          if (await marker.isVisible() && await marker.isEnabled()) primaryMs = Math.round(performance.now() - start);
          primaryState = primaryMs === null ? 'primary_timeout' : 'visible';
        }
        const quiet = await recorder.quiet(scope);
        const settledMs = quiet ? Math.round(performance.now() - start) : null;
        const metrics = await recorder.mainThread();
        runs.push({ path, cache, kind, headingMs, primaryMs, primaryState, settledMs, quiet, jsMs: metrics.ScriptDuration - metricsBefore.ScriptDuration,
          requests: recorder.results.filter((row) => row.scope === scope) });
      } catch {
        runs.push({ path, cache, kind, status: new URL(page.url()).pathname === destination.pathname ? 'heading_unverified' : 'route_mismatch',
          requests: recorder.results.filter((row) => row.scope === scope) });
      }
    }
  }
  return runs;
}

export async function measureRealLocalRoles({ backendOrigin, buildDir, outputFile, appRoutesFile, users, credentials, studentExamCode, staffScenarios }) {
  if (new URL(backendOrigin).hostname !== '127.0.0.1') throw new Error('Backend uji wajib berada di loopback.');
  const source = await readFile(appRoutesFile, 'utf8');
  const allRoutes = [...new Set([...source.matchAll(/\bpath="(\/(admin|guru|pengawas|siswa)\b[^"]*)"/g)].map((m) => m[1]))];
  const { server, origin } = await staticServer(buildDir);
  const browser = await chromium.launch({ executablePath: process.env.MAS_CHROME_EXECUTABLE || undefined, headless: true, args: [
    '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  const results = [];
  try {
    for (const [device, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
      for (const role of Object.keys(users)) {
        const context = await browser.newContext({ serviceWorkers: 'block', viewport, isMobile: device === 'mobile', hasTouch: device === 'mobile' });
        try {
          await context.route('**/*', async (route) => {
            const req = route.request();
            const target = new URL(req.url());
            if (target.origin === origin) return route.continue();
            if (target.origin !== defaultLabApi) return route.abort();
            if (!/^\/(api|functions)(\/|$)/.test(target.pathname)) return route.abort();
            const cors = { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
              'access-control-allow-headers': req.headers()['access-control-request-headers'] ?? 'authorization, content-type',
              'access-control-expose-headers': 'content-range, retry-after, x-request-id', 'access-control-allow-credentials': 'true' };
            if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
            try {
              const response = await route.fetch({ url: backendOrigin + target.pathname + target.search,
                headers: { ...req.headers(), origin: 'http://127.0.0.1:3111' }, maxRedirects: 0, timeout: 5_000 });
              await route.fulfill({ response, headers: { ...response.headers(), ...cors } });
            } catch { await route.abort(); }
          });
          const page = await context.newPage();
          const recorder = await instrument(page);
          await page.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
          if (role !== 'SISWA') await page.getByRole('tab').last().click();
          await page.locator('form input').first().fill(typeof users[role] === 'string' ? users[role] : users[role][device]);
          await page.locator('form input[type=password]').fill(credentials);
          const start = performance.now();
          const loginSubmit = recorder.results.length;
          await page.locator('form button[type=submit]').click();
          await page.waitForURL((url) => roleLanding[role].test(url.pathname), { timeout: 10_000 });
          await waitHeading(page);
          const visibleMs = Math.round(performance.now() - start);
          const login = { visibleMs, entry: new URL(page.url()).pathname, requests: recorder.results.slice(loginSubmit) };
          const interactions = {};
          if (staffScenarios) {
            let phase = '';
            try {
              if (role === 'ADMIN') {
                phase = 'persiapan-terpilih';
                await nav(page, '/admin/ujian/UJI-PEMILIK-B');
                const button = page.getByRole('button', { name: 'Lanjutkan Draf' });
                const before = performance.now();
                await button.click({ timeout: 5000 });
                await page.getByRole('button', { name: 'Simpan Draf' }).waitFor({ timeout: 4000 });
                interactions.selectedPreparationMs = Math.round(performance.now() - before);
                phase = 'monitoring-terpilih';
                const monitoring = page.waitForResponse((response) =>
                  response.url().endsWith('/rpc_get_admin_monitoring_snapshot') &&
                  response.request().postDataJSON()?.p_period_id === 'UJI-PEMILIK-B', { timeout: 8000 });
                monitoring.catch(() => {});
                const monitorStart = performance.now();
                await page.getByRole('link', { name: 'Monitoring ujian ini' }).click();
                const verified = await monitoring;
                const projected = await verified.json();
                interactions.monitorProbe = { status: verified.status(), total: projected.total_matching ?? null,
                  selectedPeriod: projected.period_id === 'UJI-PEMILIK-B',
                  included: projected.participants?.some((row) => row.id_siswa === 'UJI-S2') ?? false,
                  excluded: !projected.participants?.some((row) => row.id_siswa === 'UJI-S1') };
                if (!verified.ok() || !interactions.monitorProbe.selectedPeriod) throw new Error('Cakupan monitoring berbeda');
                if (!interactions.monitorProbe.included || !interactions.monitorProbe.excluded) throw new Error('Isi monitoring berbeda');
                await page.getByText('Siswa Uji Dua', { exact: true }).first().waitFor({ timeout: 5000 });
                if (await page.getByText('Siswa Uji Satu', { exact: true }).first().isVisible()) throw new Error('Peserta lintas ujian tampil');
                interactions.selectedMonitoringMs = Math.round(performance.now() - monitorStart);
              }
              if (role === 'GURU') {
                phase = 'sunting-soal';
                await nav(page, '/guru/bank-soal?paket=UJI-PAK-EDIT');
                const edit = page.getByRole('button', { name: device === 'mobile' ? 'Ubah soal UJI-Q-EDIT-MOBIL' : 'Ubah soal UJI-Q-EDIT', exact: true });
                await edit.waitFor({ timeout: 6000 });
                const before = performance.now();
                await edit.click();
                const editor = page.getByRole('textbox', { name: 'Isi Pertanyaan Visual' });
                await editor.fill('Butir diperbarui pada browser ' + device, { timeout: 5000 });
                const dialog = page.getByRole('dialog').last();
                await dialog.getByRole('button', { name: 'Simpan Perubahan' }).click({ timeout: 5000 });
                const confirmation = page.getByRole('button', { name: /^(ya, )?(simpan perubahan|konfirmasi|lanjutkan)$/i }).last();
                if (await confirmation.isVisible().catch(() => false)) await confirmation.click();
                await page.getByText('Butir diperbarui pada browser ' + device, { exact: true }).first().waitFor({ timeout: 5000 });
                interactions.teacherEditMs = Math.round(performance.now() - before);
                phase = 'pratinjau-media-guru';
                await edit.click({ timeout: 4500 });
                const input = dialog.locator('input[type=file]').first();
                await input.setInputFiles({ name: 'media-sintetis.png', mimeType: 'image/png',
                  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=', 'base64') });
                await dialog.getByText('1 Gambar Siap Unggah', { exact: true }).waitFor({ timeout: 6000 });
                assert.equal(await dialog.locator('[contenteditable] img[data-mas-import-media-id]').count(), 1);
                interactions.mediaStaged = true;
                phase = 'unggah-media-guru';
                const uploaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/functions/exam-media-guard' &&
                  response.request().method() === 'POST', { timeout: 9000 });
                uploaded.catch(() => {});
                await dialog.getByRole('button', { name: 'Simpan Perubahan' }).click({ timeout: 4500 });
                if (await confirmation.isVisible().catch(() => false)) await confirmation.click();
                await dialog.waitFor({ state: 'hidden', timeout: 8000 });
                const uploadResponse = await uploaded;
                if (!uploadResponse.ok()) throw new Error('Unggah media ditolak dengan HTTP ' + uploadResponse.status());
                interactions.teacherMediaSaved = true;
                phase = 'hasil-guru';
                const returned = page.waitForResponse((response) => response.url().endsWith('/rpc_teacher_package_results') &&
                  response.request().method() === 'POST', { timeout: 6000 });
                returned.catch(() => {});
                await nav(page, '/guru/hasil');
                const result = await returned;
                if (!result.ok()) throw new Error('Hasil Guru ditolak');
                await page.getByRole('tab', { name: 'Hasil Siswa', exact: true }).waitFor({ timeout: 6000 });
                interactions.teacherResultsControl = true;
              }
              if (role === 'PENGAWAS') {
                phase = 'pengawasan-ruang';
                await nav(page, '/pengawas/ruang');
                await page.getByText('Siswa Uji Satu', { exact: true }).first().waitFor({ timeout: 6000 });
                const before = performance.now();
                await page.getByRole('button', { name: 'Progres Ruang' }).click({ timeout: 5000 });
                const progress = page.getByRole('dialog', { name: 'Progres Pengawasan per Ruang' });
                await progress.getByText('Ruang A', { exact: true }).first().waitFor({ timeout: 5000 });
                interactions.proctorProgressMs = Math.round(performance.now() - before);
                await progress.getByRole('button', { name: 'Tutup', exact: true }).last().click();
                phase = 'proyeksi-kode-sesi';
                await page.getByRole('button', { name: 'Proyeksikan Token' }).click({ timeout: 4500 });
                await page.getByText(studentExamCode, { exact: true }).first().waitFor({ timeout: 4500 });
                interactions.proctorAuthorizedProjection = true;
                await page.keyboard.press('Escape');
              }
            } catch (error) {
              interactions.incomplete = phase + ' · ' + error.name;
            }
          }
          if (role === 'SISWA' && studentExamCode) {
            let phase = 'persiapan';
            try {
              const prepStart = performance.now();
              await page.getByRole('button', { name: 'Buka Halaman Persiapan' }).first().click({ timeout: 7000 });
              await page.getByLabel(/Kode Masuk Ujian \(Token Sesi dari Pengawas\)/).waitFor({ timeout: 5000 });
              interactions.preparationMs = Math.round(performance.now() - prepStart);
              await page.getByLabel(/Kode Masuk Ujian \(Token Sesi dari Pengawas\)/).fill(studentExamCode);
              await page.getByRole('button', { name: 'Verifikasi Kode Sesi' }).click({ timeout: 3000 });
              await page.getByRole('checkbox', { name: /nama, nis, kelas/i }).check({ timeout: 4000 });
              phase = 'mulai';
              const examStart = performance.now();
              await page.getByRole('button', { name: 'Mulai / Lanjutkan Ujian Resmi' }).click({ timeout: 6000 });
              const firstAnswer = page.getByText('Soal sintetis', { exact: true }).first();
              const navigationQuestion = page.getByText('Butir navigasi sintetis', { exact: true }).first();
              const next = page.getByRole('button', { name: /^(?:Lanjut — )?Berikutnya$/ }).first();
              const previous = page.getByRole('button', { name: 'Sebelumnya', exact: true }).first();
              const atQuestion = staffScenarios ? firstAnswer.or(navigationQuestion).first() : firstAnswer;
              await atQuestion.waitFor({ timeout: 8000 });
              interactions.startMs = Math.round(performance.now() - examStart);
              if (staffScenarios) {
                phase = 'navigasi-soal';
                const navigated = performance.now();
                if (await navigationQuestion.isVisible()) {
                  await next.click({ timeout: 4500 });
                  await firstAnswer.waitFor({ timeout: 4500 });
                } else {
                  await next.click({ timeout: 4500 });
                  await navigationQuestion.waitFor({ timeout: 4500 });
                  await previous.click({ timeout: 4500 });
                  await firstAnswer.waitFor({ timeout: 4500 });
                }
                interactions.questionNavigationMs = Math.round(performance.now() - navigated);
                phase = 'media-soal';
                const mediaStarted = performance.now();
                const media = page.getByRole('img', { name: 'Media soal sintetis' }).first();
                try {
                  await media.waitFor({ timeout: 7000 });
                  const loaded = await media.evaluate((image) => image.complete && image.naturalWidth > 0);
                  if (!loaded) throw new Error('Media belum dapat digunakan');
                  interactions.questionMediaMs = Math.round(performance.now() - mediaStarted);
                } catch (error) { interactions.mediaIncomplete = error.name; }
              }
              phase = 'jawaban';
              const answerStart = performance.now();
              const save = page.waitForResponse((response) => {
                if (!response.url().endsWith('/rpc_save_answer_batch')) return false;
                const body = response.request().postDataJSON();
                return Array.isArray(body?.p_answers) && body.p_answers.length > 0;
              }, { timeout: 8000 });
              save.catch(() => {});
              await page.getByText('Opsi A', { exact: true }).first().click({ timeout: 4000 });
              const localAnswer = page.getByText(/Pilihan Anda: A/).first();
              if (await localAnswer.isVisible().catch(() => false)) interactions.localSelectionMs = Math.round(performance.now() - answerStart);
              const response = await save;
              const receipt = await response.json();
              interactions.answerStatus = response.status();
              if (!receipt.saved) {
                interactions.answerCode = receipt.code ?? receipt.reason ?? 'ACK_NOT_SAVED';
                throw new Error('ACK jawaban belum diterima');
              }
              interactions.answerAckMs = Math.round(performance.now() - answerStart);
              if (staffScenarios) {
                phase = 'sambung-kembali';
                const before = performance.now();
                await page.reload();
                await atQuestion.waitFor({ timeout: 7000 });
                interactions.examRestoredMs = Math.round(performance.now() - before);
                phase = 'soal-terakhir';
                if (await next.isVisible()) await next.click({ timeout: 4500 });
              }
              phase = 'kumpulkan';
              await page.getByRole('button', { name: /Tinjau & Kumpulkan/ }).first().click({ timeout: 4000 });
              await page.getByRole('checkbox', { name: /Identitas saya benar dan saya siap mengumpulkan/i }).check({ timeout: 4000 });
              const submitStart = performance.now();
              await page.getByRole('button', { name: 'Ya, Kumpulkan Sekarang' }).click({ timeout: 5000 });
              await page.getByTestId('server-receipt').waitFor({ timeout: 7000 });
              interactions.submittedMs = Math.round(performance.now() - submitStart);
            } catch (error) { interactions.incomplete = phase + ' · ' + error.name; }
          }
          const scoped = (staffScenarios ? {
            ADMIN: ['/admin/ujian', '/admin/ujian/UJI-PEMILIK-B', '/admin/monitoring?ujian=UJI-PEMILIK-B', '/admin/hasil'],
            GURU: ['/guru/beranda', '/guru/ujian', '/guru/paket-soal', '/guru/bank-soal?paket=UJI-PAK-EDIT', '/guru/hasil'],
            PENGAWAS: ['/pengawas/ruang', '/pengawas/token'],
            SISWA: ['/siswa'],
          }[role] : allRoutes.filter((path) => path.startsWith('/' + role.toLowerCase())).map((route) =>
            route.replace(':periodId', 'UJI-PEMILIK-A')));
          const set = [...new Set(scoped)];
          const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
          const menus = await measureRoutes(page, recorder, set);
          results.push({ device, role, login, mobileOverflow, interactions, menus });
          console.log(JSON.stringify({ device, role, visibleMs, measuredRoutes: menus.length,
            usableMarkers: menus.filter((item) => item.primaryState === 'visible').length }));
        } catch (error) {
          results.push({ device, role, status: 'incomplete', error: error.name });
          console.log(JSON.stringify({ device, role, status: 'incomplete', error: error.name }));
        } finally { await context.close(); }
      }
    }
    await writeFile(outputFile, JSON.stringify(results, null, 2) + '\n', { flag: 'wx' });
    for (const { device, role, interactions: evidence, menus } of results) {
      console.log(JSON.stringify({ device, role, evidence, missing: menus?.filter((entry) => entry.primaryState !== 'visible').map(({ path, cache }) => ({ path, cache })) }));
    }
    assert.equal(results.length, 8);
    for (const { role, interactions: evidence, menus } of results) {
      assert.ok(evidence, role);
      assert.equal(evidence.incomplete, undefined, role);
      assert.ok(menus.length > 0, role);
      for (const item of menus) assert.equal(item.primaryState, 'visible', role + ' ' + item.path);
      if (role === 'SISWA') assert.ok(evidence.questionMediaMs !== undefined && evidence.submittedMs !== undefined);
      if (role === 'GURU') assert.ok(evidence.teacherMediaSaved && evidence.teacherResultsControl);
      if (role === 'PENGAWAS') assert.ok(evidence.proctorAuthorizedProjection);
    }
  } finally {
    await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}
