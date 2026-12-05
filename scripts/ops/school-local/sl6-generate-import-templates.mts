// SL6 — writes the deterministic Smart Import templates into apps/web/public/templates/.
// Run from the repository root (Windows PowerShell):
//   apps\server\node_modules\.bin\tsx.cmd scripts/ops/school-local/sl6-generate-import-templates.mts [--check]
// --check: exits 1 when a shipped file differs from the generator (no write).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAllSchoolTemplates } from '../../../apps/web/src/lib/smartImport/schoolTemplateFiles.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../../apps/web/public/templates');
const repoRoot = path.resolve(here, '../../..');
if (!outDir.startsWith(repoRoot + path.sep)) throw new Error('Output directory escapes the repository.');
const check = process.argv.includes('--check');
const files = await generateAllSchoolTemplates();
let drift = 0;
for (const [name, bytes] of Object.entries(files)) {
  const target = path.join(outDir, name);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (check) {
    const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const same = current !== null && Buffer.compare(current, Buffer.from(bytes)) === 0;
    if (!same) drift += 1;
    console.log(`${same ? 'MATCH' : 'DRIFT'} ${name} ${bytes.byteLength} ${sha}`);
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(target, bytes);
    console.log(`WROTE ${name} ${bytes.byteLength} ${sha}`);
  }
}
process.exitCode = drift === 0 ? 0 : 1;
