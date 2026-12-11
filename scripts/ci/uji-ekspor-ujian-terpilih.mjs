import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sheets = ['Rekap Nilai', 'Jawaban Detail', 'Matriks Jawaban', 'Analisis Butir', 'Bank Soal', 'Riwayat Pelanggaran'];

export async function verifySelectedExamWorkbooks({ root, runDir, outputDir, origin, accessToken, roomB, log }) {
  const web = path.join(root, 'apps/web');
  const requireWeb = createRequire(path.join(web, 'package.json'));
  const { createServer } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
  const { default: readWorkbook } = requireWeb('read-excel-file/node');
  const previousOrigin = process.env.VITE_INSFORGE_URL;
  const originalFetch = globalThis.fetch;
  const printFilters = new Map();
  let capturePrint = false;
  const printRelations = { students: 'id_siswa', proctors: 'id_pengawas', violation_states: 'attempt_id' };
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  process.env.VITE_INSFORGE_URL = origin;
  globalThis.fetch = (input, options) => {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.equal(target.origin, origin, 'Only the isolated native API is allowed');
    const relation = target.pathname.split('/').at(-1);
    if (capturePrint && Object.hasOwn(printRelations, relation)) {
      const filters = printFilters.get(relation) ?? [];
      filters.push(target.searchParams.get(printRelations[relation]));
      printFilters.set(relation, filters);
    }
    return originalFetch(input, options);
  };
  let vite;
  try {
    vite = await createServer({ root: web, configFile: false, envFile: false, cacheDir: path.join(runDir, 'vite-export'),
      resolve: { alias: { '@': path.join(web, 'src') } }, server: { middlewareMode: true, hmr: false, watch: null } });
    const { buildSixSheetAnalysisWorkbook } = await vite.ssrLoadModule('/src/lib/adminExcelExport.ts');
    const { fetchAdminResultsDashboardData, fetchAdminOfficialPrintBundle } = await vite.ssrLoadModule('/src/lib/adminOperationsApi.ts');
    const selected = {};
    for (const label of ['A', 'B']) {
      const periodId = 'UJI-PEMILIK-' + label;
      const context = await fetchAdminResultsDashboardData(accessToken, { periodId });
      assert.equal(context.currentPeriodId, periodId);
      for (const key of ['results', 'sessions', 'rooms', 'packages']) {
        assert.ok(context[key].length > 0, key);
        assert.ok(context[key].every((row) => row.period_id === periodId), key);
      }
      selected[label] = context;
      printFilters.clear();
      capturePrint = true;
      const print = await fetchAdminOfficialPrintBundle(accessToken, periodId).finally(() => { capturePrint = false; });
      const allowedSessions = new Set(context.sessions.map((row) => row.sesi_id));
      assert.ok(print.participants.length > 0, 'Dokumen harus memuat peserta');
      assert.ok(print.participants.every((row) => allowedSessions.has(row.sesi_id)), 'Dokumen mencampur sesi');
      assert.ok(print.rooms.every((row) => row.period_id === periodId), 'Dokumen mencampur ruang');
      if (label === 'B') {
        assert.deepEqual(print.students.map((row) => row.id_siswa), ['UJI-S2']);
        assert.deepEqual(print.proctors.map((row) => row.id_pengawas), ['UJI-PROC-B']);
        assert.deepEqual(printFilters.get('students'), ['in.("UJI-S2")']);
        assert.deepEqual(printFilters.get('proctors'), ['in.("UJI-PROC-B")']);
        assert.deepEqual(printFilters.get('violation_states'), [`in.("${print.attempts[0].id}")`]);
      }
    }
    log('PRINT_RELATION_FILTERS_A_B|PASS');
    const markers = {
      A: { session: 'UJI-HTTP-A', packageId: 'UJI-PAK-A', student: 'UJI-S1', room: 'UJI-R-A', question: 'UJI-Q-A', incident: 'BUKTI-PEL-A' },
      B: { session: 'UJI-SESI-B', packageId: 'UJI-PAK-B', student: 'UJI-S2', room: roomB, question: 'UJI-Q-B', incident: 'BUKTI-PEL-B' },
    };
    for (const label of ['A', 'B']) {
      const periodId = 'UJI-PEMILIK-' + label;
      const { results, violations } = selected[label];
      const workbook = await buildSixSheetAnalysisWorkbook({ accessToken, periodId, results, violations });
      assert.equal(workbook.excludedViolationCount, label === 'A' ? 1 : 0);
      assert.deepEqual(workbook.sheetNames, sheets);
      const bytes = Buffer.from(await workbook.blob.arrayBuffer());
      const read = await readWorkbook(bytes);
      assert.deepEqual(read.map((sheet) => sheet.sheet), sheets);
      const own = markers[label];
      const other = markers[label === 'A' ? 'B' : 'A'];
      const required = [own.session, own.question, own.student, own.question, own.question, own.incident];
      for (const [index, sheet] of read.entries()) {
        const cells = sheet.data.flat();
        assert.ok(sheet.data.length > 1, sheet.sheet + ' has no data');
        assert.ok(cells.includes(required[index]), sheet.sheet + ' missing ' + required[index]);
        for (const forbidden of [...Object.values(other), 'BUKTI-AMBIGU']) {
          assert.ok(!cells.includes(forbidden), sheet.sheet + ' contains out-of-scope data');
        }
      }
      const filename = 'KUSUMA-UJI-SINTETIS-L53-' + label + '.xlsx';
      if (outputDir) fs.writeFileSync(path.join(outputDir, filename), bytes, { flag: 'wx', mode: 0o600 });
      log('XLSX_SELECTED_' + label + '|SHEETS=6|ROW_COUNTS=' + read.map((sheet) => sheet.data.length - 1).join(',') +
        '|EXCLUDED=' + workbook.excludedViolationCount + '|SHA256=' + createHash('sha256').update(bytes).digest('hex'));
    }
    await assert.rejects(buildSixSheetAnalysisWorkbook({
      accessToken, periodId: 'UJI-PEMILIK-A', results: [...selected.A.results, ...selected.B.results], violations: [],
    }), /Cakupan hasil/);
  } finally {
    if (previousOrigin === undefined) delete process.env.VITE_INSFORGE_URL;
    else process.env.VITE_INSFORGE_URL = previousOrigin;
    globalThis.fetch = originalFetch;
    await vite?.close();
  }
}
