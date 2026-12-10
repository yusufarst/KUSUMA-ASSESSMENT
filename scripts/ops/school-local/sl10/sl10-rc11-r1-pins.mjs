// Immutable SHA-256 Pinning & Complete 10-File Closure Verifier for SL10-RC11-R1 + RC10
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../../../..');

export const SL10_RC11_R1_RUNNER_ID = 'MAS-V4-SL10-RC11-R1-1000U-7200S';
export const RC11_RELEASE_ID = 'MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH';

export const RC11_R1_PIN_META = Object.freeze({
  schemaVersion: 'sl10-rc11-r1-pins-v1',
  runnerId: SL10_RC11_R1_RUNNER_ID,
  releaseId: RC11_RELEASE_ID,
  productionBaseline: 'L42P-R2',
  runnerPinRelativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json',
  privatePinRelativePath: 'data/private/kusuma-experience-overhaul-20261205/pin-tooling-sl10-rc11-r1.json',
  clusterProbePath: '/usr/local/libexec/mas-v4-sl2e-cluster-probe',
  clusterProbeBytes: 2292,
  clusterProbeSha256: 'c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c',
  rc11ReleasePin: Object.freeze({
    releaseTarRel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz',
    releaseSha256: '520a85aff2f8f00dd4bb5f939563c9582cb0ff6357b96e7b997d77ed117d193d',
    releaseBytes: 3802832,
    manifestRel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.RELEASE-MANIFEST.json',
    manifestSha256: 'adb3604b97a33f28df1f4ca166839b43435813c0d9af40744312b72ff4316f8a',
    candidateTarRel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL2E-STAGING-SOURCE-L49P-KUSUMA-RC11-RAMP750-DB-PATH-CANDIDATE.tar.gz',
    candidateSha256: '25a7f89ee863a38d3204c6f60a67b508032b81523837f3213dedc970ae528d3b',
    candidateBytes: 1229350,
    sourceManifestSha256: '73931c0073ca34d572b33fb715dee4dae0ee790c4873f4ac7c0f2eea31f750dc',
    distTreeSha256: '6ef2f461a41142a6809fa8d96f948d2e5837fcecc2623582543652c4f8acf245',
    webTreeSha256: '88e7ef6951bc9d266e4b159e70e789c0d11d719ed1d2f6913630fb6b1b09fadb',
    entryBundle: 'index-1GX15142.js',
    swVersion: 'rc11-46cdfbed7512cff5',
    pkgJsonSha256: '4eca69c516009c4bfeade2a999448bdc51f34fe6453c5217f4fe658b7b5b4597',
    pkgLockSha256: 'a68a6124709d2b95444b8a2d157d010ad293cfcc45dbcc907cd54aef8e0709e2',
    stagingLedger49Sql: '74b8ecdba35a30903dbe542ed2ff2fb5486b3d3ac098990d7f0f403d6e796b86',
  }),
  installedRunnerSpec: Object.freeze([
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-ack-contract.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-continuity-contract.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-continuity-lib.sh', mode: '0640', lfOnly: true }),
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-safety-lib.sh', mode: '0640', lfOnly: true }),
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-adapter.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ci/sl10-rc11-r1-session-core.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-host-session.mjs', mode: '0640', lfOnly: false }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-host-driver.sh', mode: '0750', lfOnly: true }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh', mode: '0750', lfOnly: true }),
  ]),
  workstationSpec: Object.freeze([
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-common.ps1' }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-preflight.ps1' }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-provision.ps1' }),
    Object.freeze({ relativePath: 'scripts/ops/school-local/sl10/sl10-rc11-r1-run.ps1' }),
  ]),
  preservedImmutables: Object.freeze({
    l42pR2: Object.freeze({
      rel: 'data/private/sl9/release/MAS-V4-SL9-RELEASE-2026-12-04-L42P-R2.tar.gz',
      sha256: '795efa0963d92da43fedbfa3f1a85f05b20ae8dd2aebca75236acffbd517d7b7',
    }),
    rc6Manifest: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC6.RELEASE-MANIFEST.json',
      sha256: 'd5f72040a80beddb8193e9f7e5b606ac97a78bf383cc7e06e04196fc6ab019c9',
    }),
    rc7Manifest: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-06-L44P-KUSUMA-RC7.RELEASE-MANIFEST.json',
      sha256: 'dfdcf3cda7959929b8e8b562c621a25c084c989ca603f9b988e2af407a21576a',
    }),
    rc8Release: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC8.tar.gz',
      sha256: '85735bd1d44cf3ccbaf4d0405d927a053f1d103c708a247efa6f5707421c8d76',
    }),
    rc8Manifest: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC8.RELEASE-MANIFEST.json',
      sha256: '0ce470f5b8aa89b2b441998f908e8d58d9fe8fec89fdefe30c9d30812b43a2b8',
    }),
    rc7Register: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MASTER-ACCEPTANCE-REGISTER.json',
      sha256: '0f685376b8f2e847ec2687a1df53b43e1b1d397c8b445d2ea00fa4b6e32dfc40',
    }),
    rc8Register: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MASTER-ACCEPTANCE-REGISTER-RC8.json',
      sha256: '0c220350e84abf22fffee20cc04dda703a38b475e3ebc5d8194b944ab3426679',
    }),
    rc8LocalProof: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/bukti-uji-lokal-sl10-rc8-r1.json',
      sha256: '52e21713c39165fbf9495dc19cb3a5aad63fecb36786635488a25bbfdeb21acb',
    }),
    rc9Release: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC9.tar.gz',
      sha256: 'e5bd06649d3ad8fff8008bdfaccf6b4b8c3181b924652c028d3a7733fca547ca',
    }),
    rc9Manifest: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC9.RELEASE-MANIFEST.json',
      sha256: 'cef208c520380cc7b19c35bf1c6eff3b1e91f3e9e5711473b433dbe27c5f54a4',
    }),
    rc9Candidate: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL2E-STAGING-SOURCE-L48P-KUSUMA-RC9-CANDIDATE.tar.gz',
      sha256: 'e5498c6ae87d93bc9fc79622aadabb7bc795bc85fa923870c72a2e0a352d685c',
    }),
    rc9Register: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MASTER-ACCEPTANCE-REGISTER-RC9.json',
      sha256: '60c12b4cacb3f4ff55296ddb923eb8aadf853bd6e84ba2c49b7674f746a60e24',
    }),
    rc10Release: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC10.tar.gz',
      sha256: '1c7776ba9647916a38a05d274b4a8ba711e4940ca10536ba0c10ce65bcf8c6de',
    }),
    rc10Manifest: Object.freeze({
      rel: 'data/private/kusuma-experience-overhaul-20261205/MAS-V4-SL9-RELEASE-2026-12-07-L48P-KUSUMA-RC10.RELEASE-MANIFEST.json',
      sha256: 'a13738f5056358c6dbe0575657c8dbf9a25533c1454c5cdd4bad5581d73412b3',
    }),
  }),
});

function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    hasCr: buf.includes(13),
  };
}

function measureEntry(baseDir, item) {
  const abs = path.resolve(baseDir, item.relativePath);
  if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) {
    throw new Error(`Missing or symlink file: ${item.relativePath}`);
  }
  const st = sha256File(abs);
  if (item.lfOnly && st.hasCr) {
    throw new Error(`CRLF detected in LF-only script: ${item.relativePath}`);
  }
  return {
    relativePath: item.relativePath,
    mode: item.mode || null,
    lfOnly: Boolean(item.lfOnly),
    bytes: st.bytes,
    sha256: st.sha256,
  };
}

export function buildPinPayload(baseDir = ROOT) {
  const installedRunnerFiles = RC11_R1_PIN_META.installedRunnerSpec.map((it) => measureEntry(baseDir, it));
  assert.equal(installedRunnerFiles.length, 10, 'Complete RC10-R1 runner closure must have exact 10 files');
  const workstationFiles = RC11_R1_PIN_META.workstationSpec.map((it) => measureEntry(baseDir, it));
  return {
    schemaVersion: RC11_R1_PIN_META.schemaVersion,
    runnerId: RC11_R1_PIN_META.runnerId,
    releaseId: RC11_R1_PIN_META.releaseId,
    productionBaseline: RC11_R1_PIN_META.productionBaseline,
    closureFilesCount: installedRunnerFiles.length,
    clusterProbePath: RC11_R1_PIN_META.clusterProbePath,
    clusterProbeBytes: RC11_R1_PIN_META.clusterProbeBytes,
    clusterProbeSha256: RC11_R1_PIN_META.clusterProbeSha256,
    rc11ReleasePin: RC11_R1_PIN_META.rc11ReleasePin,
    installedRunnerFiles,
    workstationFiles,
    preservedImmutables: Object.fromEntries(
      Object.entries(RC11_R1_PIN_META.preservedImmutables).map(([k, v]) => [k, `${v.rel}:${v.sha256}`])
    ),
  };
}

export function writeAllPins(baseDir = ROOT) {
  const payload = buildPinPayload(baseDir);
  const jsonText = JSON.stringify(payload, null, 2) + '\n';
  const runnerPinPath = path.resolve(baseDir, RC11_R1_PIN_META.runnerPinRelativePath);
  const privatePinPath = path.resolve(baseDir, RC11_R1_PIN_META.privatePinRelativePath);
  fs.mkdirSync(path.dirname(runnerPinPath), { recursive: true });
  fs.mkdirSync(path.dirname(privatePinPath), { recursive: true });
  fs.writeFileSync(runnerPinPath, jsonText, 'utf8');
  fs.writeFileSync(privatePinPath, jsonText, 'utf8');
  return {
    runnerPinRelativePath: RC11_R1_PIN_META.runnerPinRelativePath,
    privatePinRelativePath: RC11_R1_PIN_META.privatePinRelativePath,
    closureFilesCount: payload.closureFilesCount,
    pinSha256: crypto.createHash('sha256').update(jsonText, 'utf8').digest('hex'),
  };
}

export async function verifyInstalledRunnerClosure(runnerDir, options = {}) {
  const checkPosixModes = options.checkPosixModes !== false;
  const absRunner = path.resolve(runnerDir);
  const pinAbs = path.join(absRunner, RC11_R1_PIN_META.runnerPinRelativePath);
  const errors = [];
  if (!fs.existsSync(pinAbs) || fs.lstatSync(pinAbs).isSymbolicLink()) {
    return { valid: false, runnerDir: absRunner, checkedFiles: 0, runtimeImportOk: false, errors: ['PIN_MANIFEST_MISSING'] };
  }
  let pin;
  try {
    pin = JSON.parse(fs.readFileSync(pinAbs, 'utf8'));
  } catch (err) {
    return { valid: false, runnerDir: absRunner, checkedFiles: 0, runtimeImportOk: false, errors: [`PIN_JSON_INVALID:${err?.message || err}`] };
  }
  if (pin?.runnerId !== RC11_R1_PIN_META.runnerId || pin?.releaseId !== RC11_R1_PIN_META.releaseId) {
    errors.push('PIN_IDENTITY_MISMATCH');
  }
  const files = Array.isArray(pin?.installedRunnerFiles) ? pin.installedRunnerFiles : [];
  if (files.length !== 10) {
    errors.push(`EXPECTED_10_CLOSURE_FILES_GOT_${files.length}`);
  }
  const expectedSet = new Set(RC11_R1_PIN_META.installedRunnerSpec.map((x) => x.relativePath));
  let checkedFiles = 0;
  for (const spec of RC11_R1_PIN_META.installedRunnerSpec) {
    const entry = files.find((f) => f?.relativePath === spec.relativePath);
    if (!entry) {
      errors.push(`MISSING_PIN_ENTRY:${spec.relativePath}`);
      continue;
    }
    const target = path.join(absRunner, spec.relativePath);
    if (!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink()) {
      errors.push(`MISSING_OR_SYMLINK:${spec.relativePath}`);
      continue;
    }
    const st = sha256File(target);
    if (st.sha256 !== entry.sha256 || st.bytes !== entry.bytes) {
      errors.push(`HASH_OR_SIZE_MISMATCH:${spec.relativePath}`);
    }
    if (spec.lfOnly && st.hasCr) {
      errors.push(`CRLF_FOUND:${spec.relativePath}`);
    }
    if (checkPosixModes && process.platform !== 'win32') {
      const actualMode = '0' + (fs.statSync(target).mode & 0o777).toString(8);
      if (actualMode !== spec.mode) {
        errors.push(`MODE_MISMATCH:${spec.relativePath}:${actualMode}!=${spec.mode}`);
      }
    }
    checkedFiles += 1;
    expectedSet.delete(spec.relativePath);
  }
  if (expectedSet.size > 0) errors.push(`UNCHECKED:${Array.from(expectedSet).join(',')}`);

  let runtimeImportOk = false;
  if (errors.length === 0) {
    try {
      const ack = await import(pathToFileURL(path.join(absRunner, 'scripts/ci/sl10-rc11-r1-ack-contract.mjs')).href);
      const cont = await import(pathToFileURL(path.join(absRunner, 'scripts/ci/sl10-rc11-r1-continuity-contract.mjs')).href);
      const sess = await import(pathToFileURL(path.join(absRunner, 'scripts/ci/sl10-rc11-r1-session-core.mjs')).href);
      if (
        typeof ack.validateSaveAnswerBatchEnvelope === 'function' &&
        typeof cont.evaluateTypedPreflightReadiness === 'function' &&
        typeof sess.runSl10Rc10R1SessionCore === 'function' &&
        typeof sess.assertRc10R1SessionConstraints === 'function'
      ) {
        runtimeImportOk = true;
      } else {
        errors.push('RUNTIME_EXPORT_MISSING');
      }
    } catch (err) {
      errors.push(`RUNTIME_IMPORT_FAILED:${err?.message || err}`);
    }
  }
  return {
    valid: errors.length === 0 && runtimeImportOk,
    runnerDir: absRunner,
    checkedFiles,
    runtimeImportOk,
    errors,
  };
}

export async function verifyRepoAll(baseDir = ROOT) {
  const details = [];
  let allMatched = true;
  const checkHash = (label, rel, expectedSha, expectedBytes = null) => {
    const abs = path.resolve(baseDir, rel);
    if (!fs.existsSync(abs)) {
      allMatched = false;
      details.push({ label, rel, matched: false, reason: 'MISSING' });
      return;
    }
    const st = sha256File(abs);
    const ok = st.sha256 === expectedSha && (expectedBytes === null || st.bytes === expectedBytes);
    if (!ok) allMatched = false;
    details.push({ label, rel, matched: ok, bytes: st.bytes, sha256: st.sha256, expectedSha });
  };

  // 1. Verify RC10 release artifacts
  const rPin = RC11_R1_PIN_META.rc11ReleasePin;
  checkHash('rc10ReleaseTar', rPin.releaseTarRel, rPin.releaseSha256, rPin.releaseBytes);
  checkHash('rc10Manifest', rPin.manifestRel, rPin.manifestSha256);
  checkHash('rc10CandidateTar', rPin.candidateTarRel, rPin.candidateSha256, rPin.candidateBytes);

  // 2. Verify SL10-RC11-R1 runner & private pins + installed repo closure
  const rPinAbs = path.resolve(baseDir, RC11_R1_PIN_META.runnerPinRelativePath);
  const pPinAbs = path.resolve(baseDir, RC11_R1_PIN_META.privatePinRelativePath);
  if (!fs.existsSync(rPinAbs) || !fs.existsSync(pPinAbs)) {
    allMatched = false;
    details.push({ label: 'rc10R1PinsFiles', matched: false, reason: 'MISSING_PIN_JSON' });
  } else {
    const rTxt = fs.readFileSync(rPinAbs, 'utf8');
    const pTxt = fs.readFileSync(pPinAbs, 'utf8');
    if (rTxt !== pTxt) {
      allMatched = false;
      details.push({ label: 'rc10R1PinsMirror', matched: false, reason: 'RUNNER_PRIVATE_PIN_DIVERGED' });
    }
    const parsedPin = JSON.parse(rTxt);
    for (const ent of [...(parsedPin.installedRunnerFiles || []), ...(parsedPin.workstationFiles || [])]) {
      checkHash(`rc10R1:${ent.relativePath}`, ent.relativePath, ent.sha256, ent.bytes);
    }
  }
  const repoClosure = await verifyInstalledRunnerClosure(baseDir, { checkPosixModes: false });
  if (!repoClosure.valid || repoClosure.checkedFiles !== 10) {
    allMatched = false;
    details.push({ label: 'rc10R1Closure', matched: false, errors: repoClosure.errors });
  }

  // 3. Verify preserved historical archives, RC7/RC8 registers, and RC8 local proof
  for (const [k, item] of Object.entries(RC11_R1_PIN_META.preservedImmutables)) {
    checkHash(`preserved:${k}`, item.rel, item.sha256);
  }

  // 4. Verify SL10-RC8-R1 and SL10-RC9-R1 historical pins remain untouched & matched
  for (const prevPinsRel of [
    'scripts/ops/school-local/sl10/sl10-rc8-r1-pins.mjs',
    'scripts/ops/school-local/sl10/sl10-rc9-r1-pins.mjs',
  ]) {
    const prevPins = path.resolve(baseDir, prevPinsRel);
    const label = path.basename(prevPinsRel, '.mjs');
    try {
      const out = execFileSync(process.execPath, [prevPins, '--verify-repo-all'], { cwd: baseDir, encoding: 'utf8' });
      const parsed = JSON.parse(out);
      if (!parsed.allMatched) {
        allMatched = false;
        details.push({ label, matched: false, parsed });
      } else {
        details.push({ label, matched: true });
      }
    } catch (err) {
      allMatched = false;
      details.push({ label, matched: false, error: err?.message || String(err) });
    }
  }

  return {
    allMatched,
    runnerId: RC11_R1_PIN_META.runnerId,
    releaseId: RC11_R1_PIN_META.releaseId,
    closureFilesCount: repoClosure.checkedFiles,
    checkedEntriesCount: details.length,
    mismatches: details.filter((d) => !d.matched),
  };
}

function encodeUstarEntry(relName, data, modeNum) {
  const hdr = Buffer.alloc(512, 0);
  let name = relName;
  let prefix = '';
  if (Buffer.byteLength(relName) > 100) {
    const idx = relName.lastIndexOf('/');
    prefix = idx > 0 ? relName.slice(0, idx) : '';
    name = idx > 0 ? relName.slice(idx + 1) : relName;
  }
  hdr.write(name, 0, 100, 'utf8');
  hdr.write(modeNum.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  hdr.write(Math.floor(1796600000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write('0', 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  hdr.write('root', 265, 32, 'utf8');
  hdr.write('root', 297, 32, 'utf8');
  if (prefix) hdr.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const rem = data.length % 512;
  const pad = rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
  return Buffer.concat([hdr, data, pad]);
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertRegularNonSymlink(filePath, label) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Unsafe symlink or non-file ${label}: ${filePath}`);
  }
}

export function buildProvisionBundleBuffer(windowAuthorityPath, releaseTarPath, baseDir = ROOT) {
  assertRegularNonSymlink(windowAuthorityPath, 'windowAuthorityPath');
  assertRegularNonSymlink(releaseTarPath, 'releaseTarPath');
  const relBytes = fs.readFileSync(releaseTarPath);
  const actualRelSha = sha256Buf(relBytes);
  if (actualRelSha !== RC11_R1_PIN_META.rc11ReleasePin.releaseSha256) {
    throw new Error(`Release tarball SHA-256 mismatch during pack: ${actualRelSha}`);
  }
  const winBytes = fs.readFileSync(windowAuthorityPath);
  const winSha256 = sha256Buf(winBytes);
  const chunks = [];
  for (const spec of RC11_R1_PIN_META.installedRunnerSpec) {
    const abs = path.resolve(baseDir, spec.relativePath);
    assertRegularNonSymlink(abs, spec.relativePath);
    const data = fs.readFileSync(abs);
    if (spec.lfOnly && data.includes(13)) throw new Error(`CRLF found in ${spec.relativePath}`);
    chunks.push(encodeUstarEntry(spec.relativePath, data, Number.parseInt(spec.mode || '0640', 8)));
  }
  const pinsAbs = path.resolve(baseDir, RC11_R1_PIN_META.runnerPinRelativePath);
  assertRegularNonSymlink(pinsAbs, RC11_R1_PIN_META.runnerPinRelativePath);
  const pinsBytes = fs.readFileSync(pinsAbs);
  const pinsSha256 = sha256Buf(pinsBytes);
  chunks.push(encodeUstarEntry(RC11_R1_PIN_META.runnerPinRelativePath, pinsBytes, 0o640));
  chunks.push(encodeUstarEntry('window-authority.json', winBytes, 0o600));
  chunks.push(encodeUstarEntry('MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz', relBytes, 0o640));
  chunks.push(Buffer.alloc(1024, 0));
  const gzBuffer = zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
  return {
    gzBuffer,
    winBytes,
    bundleBytes: gzBuffer.length,
    bundleSha256: sha256Buf(gzBuffer),
    releaseSha256: actualRelSha,
    releaseManifestSha256: RC11_R1_PIN_META.rc11ReleasePin.manifestSha256,
    pinsSha256,
    windowAuthoritySha256: winSha256,
    closureFilesCount: RC11_R1_PIN_META.installedRunnerSpec.length,
  };
}

export function buildRunnerOnlyBundleBuffer(windowAuthorityPath, baseDir = ROOT) {
  assertRegularNonSymlink(windowAuthorityPath, 'windowAuthorityPath');
  const winBytes = fs.readFileSync(windowAuthorityPath);
  const winSha256 = sha256Buf(winBytes);
  const chunks = [];
  for (const spec of RC11_R1_PIN_META.installedRunnerSpec) {
    const abs = path.resolve(baseDir, spec.relativePath);
    assertRegularNonSymlink(abs, spec.relativePath);
    const data = fs.readFileSync(abs);
    if (spec.lfOnly && data.includes(13)) throw new Error(`CRLF found in ${spec.relativePath}`);
    chunks.push(encodeUstarEntry(spec.relativePath, data, Number.parseInt(spec.mode || '0640', 8)));
  }
  const pinsAbs = path.resolve(baseDir, RC11_R1_PIN_META.runnerPinRelativePath);
  assertRegularNonSymlink(pinsAbs, RC11_R1_PIN_META.runnerPinRelativePath);
  const pinsBytes = fs.readFileSync(pinsAbs);
  const pinsSha256 = sha256Buf(pinsBytes);
  chunks.push(encodeUstarEntry(RC11_R1_PIN_META.runnerPinRelativePath, pinsBytes, 0o640));
  chunks.push(encodeUstarEntry('window-authority.json', winBytes, 0o600));
  chunks.push(Buffer.alloc(1024, 0));
  const gzBuffer = zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
  return {
    gzBuffer,
    winBytes,
    bundleBytes: gzBuffer.length,
    bundleSha256: sha256Buf(gzBuffer),
    pinsSha256,
    windowAuthoritySha256: winSha256,
    closureFilesCount: RC11_R1_PIN_META.installedRunnerSpec.length,
  };
}

export function packRunnerOnlyBundle(outDir, windowAuthorityPath, opts = {}) {
  const built = buildRunnerOnlyBundleBuffer(windowAuthorityPath, opts.baseDir ?? ROOT);
  let parsedRunId = '';
  try {
    parsedRunId = String(JSON.parse(built.winBytes.toString('utf8'))?.runId ?? '');
  } catch {
    parsedRunId = '';
  }
  const runId = String(opts.runId || parsedRunId || '');
  if (!runId) {
    throw new Error('Missing runId for runner-only update bundle manifest.');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const absOut = path.resolve(outDir);
  const archiveName = 'runner-update-bundle.tar.gz';
  const archivePath = path.join(absOut, archiveName);
  fs.writeFileSync(archivePath, built.gzBuffer, { mode: 0o600 });

  const manifestObj = {
    schemaVersion: 'sl10-rc11-r1-runner-update-manifest-v1',
    bundleKind: 'RUNNER_ONLY_UPDATE',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_ID,
    runId,
    archiveName,
    includesReleaseTar: false,
    pinsSha256: built.pinsSha256,
    closureFilesCount: built.closureFilesCount,
    windowAuthoritySha256: built.windowAuthoritySha256,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
  };
  const manBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  const manifestPath = path.join(absOut, 'bundle-manifest.json');
  fs.writeFileSync(manifestPath, manBuf, { mode: 0o600 });
  const manifestSha256 = sha256Buf(manBuf);

  return {
    outDir: absOut,
    runId,
    bundleKind: 'RUNNER_ONLY_UPDATE',
    includesReleaseTar: false,
    archiveName,
    archivePath,
    manifestPath,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
    manifestBytes: manBuf.length,
    manifestSha256,
    pinsSha256: built.pinsSha256,
    windowAuthoritySha256: built.windowAuthoritySha256,
    closureFilesCount: built.closureFilesCount,
  };
}

export function packProvisionBundleBase64(windowAuthorityPath, releaseTarPath, baseDir = ROOT) {
  return buildProvisionBundleBuffer(windowAuthorityPath, releaseTarPath, baseDir).gzBuffer.toString('base64');
}

export function packSingleArchiveProvisionBundle(outDir, windowAuthorityPath, releaseTarPath, opts = {}) {
  const built = buildProvisionBundleBuffer(windowAuthorityPath, releaseTarPath, opts.baseDir ?? ROOT);
  let parsedRunId = '';
  try {
    parsedRunId = String(JSON.parse(built.winBytes.toString('utf8'))?.runId ?? '');
  } catch {
    parsedRunId = '';
  }
  const runId = String(opts.runId || parsedRunId || '');
  if (!runId) {
    throw new Error('Missing runId for single-archive provision bundle manifest.');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const absOut = path.resolve(outDir);
  const archiveName = 'provision-bundle.tar.gz';
  const archivePath = path.join(absOut, archiveName);
  fs.writeFileSync(archivePath, built.gzBuffer, { mode: 0o600 });

  const manifestObj = {
    schemaVersion: 'sl10-rc11-r1-single-archive-manifest-v1',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_ID,
    runId,
    archiveName,
    releaseSha256: built.releaseSha256,
    releaseManifestSha256: built.releaseManifestSha256,
    pinsSha256: built.pinsSha256,
    closureFilesCount: built.closureFilesCount,
    windowAuthoritySha256: built.windowAuthoritySha256,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
  };
  const manBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  const manifestPath = path.join(absOut, 'bundle-manifest.json');
  fs.writeFileSync(manifestPath, manBuf, { mode: 0o600 });
  const manifestSha256 = sha256Buf(manBuf);

  return {
    outDir: absOut,
    runId,
    archiveName,
    archivePath,
    manifestPath,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
    manifestBytes: manBuf.length,
    manifestSha256,
    releaseSha256: built.releaseSha256,
    releaseManifestSha256: built.releaseManifestSha256,
    pinsSha256: built.pinsSha256,
    windowAuthoritySha256: built.windowAuthoritySha256,
    closureFilesCount: built.closureFilesCount,
  };
}

export function packResilientProvisionBundle(outDir, windowAuthorityPath, releaseTarPath, opts = {}) {
  const chunkBytes = Number(opts.chunkBytes ?? 262144);
  if (!Number.isInteger(chunkBytes) || chunkBytes < 65536 || chunkBytes > 1048576) {
    throw new Error(`Invalid chunkBytes (expected 65536..1048576): ${chunkBytes}`);
  }
  const built = buildProvisionBundleBuffer(windowAuthorityPath, releaseTarPath, opts.baseDir ?? ROOT);
  let parsedRunId = '';
  try {
    parsedRunId = String(JSON.parse(built.winBytes.toString('utf8'))?.runId ?? '');
  } catch {
    parsedRunId = '';
  }
  const runId = String(opts.runId || parsedRunId || '');
  if (!runId) {
    throw new Error('Missing runId for resilient provision bundle manifest.');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const absOut = path.resolve(outDir);
  const chunks = [];
  let offset = 0;
  let idx = 0;
  while (offset < built.bundleBytes) {
    const end = Math.min(offset + chunkBytes, built.bundleBytes);
    const slice = built.gzBuffer.subarray(offset, end);
    const name = `chunk-${String(idx).padStart(3, '0')}.bin`;
    fs.writeFileSync(path.join(absOut, name), slice, { mode: 0o600 });
    chunks.push({
      index: idx,
      name,
      bytes: slice.length,
      sha256: sha256Buf(slice),
    });
    offset = end;
    idx += 1;
  }

  const tsvText = chunks.map((c) => `${c.name}|${c.bytes}|${c.sha256}`).join('\n') + '\n';
  const tsvBuf = Buffer.from(tsvText, 'utf8');
  fs.writeFileSync(path.join(absOut, 'bundle-chunks.tsv'), tsvBuf, { mode: 0o600 });
  const tsvSha256 = sha256Buf(tsvBuf);

  const manifestObj = {
    schemaVersion: 'sl10-rc11-r1-upload-manifest-v1',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    releaseId: RC11_RELEASE_ID,
    runId,
    releaseSha256: built.releaseSha256,
    releaseManifestSha256: built.releaseManifestSha256,
    pinsSha256: built.pinsSha256,
    closureFilesCount: built.closureFilesCount,
    windowAuthoritySha256: built.windowAuthoritySha256,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
    chunkSizeBytes: chunkBytes,
    chunkCount: chunks.length,
    tsvBytes: tsvBuf.length,
    tsvSha256,
    chunks,
  };
  const manBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(absOut, 'bundle-manifest.json'), manBuf, { mode: 0o600 });
  const manifestSha256 = sha256Buf(manBuf);

  return {
    outDir: absOut,
    runId,
    bundleBytes: built.bundleBytes,
    bundleSha256: built.bundleSha256,
    chunkSizeBytes: chunkBytes,
    chunkCount: chunks.length,
    tsvBytes: tsvBuf.length,
    tsvSha256,
    manifestBytes: manBuf.length,
    manifestSha256,
    releaseSha256: built.releaseSha256,
    releaseManifestSha256: built.releaseManifestSha256,
    pinsSha256: built.pinsSha256,
    windowAuthoritySha256: built.windowAuthoritySha256,
    chunks,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--write-pin')) {
    console.log(JSON.stringify(writeAllPins(), null, 2));
  } else if (args[0] === '--pack-bundle-b64') {
    process.stdout.write(packProvisionBundleBase64(args[1], args[2]) + '\n');
  } else if (args[0] === '--pack-runner-only') {
    const [, outDir, winPath, ...rest] = args;
    let runId = '';
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--run-id' && rest[i + 1]) {
        runId = rest[i + 1];
        i += 1;
      }
    }
    console.log(JSON.stringify(packRunnerOnlyBundle(outDir, winPath, { runId }), null, 2));
  } else if (args[0] === '--pack-single-archive') {
    const [, outDir, winPath, tarPath, ...rest] = args;
    let runId = '';
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--run-id' && rest[i + 1]) {
        runId = rest[i + 1];
        i += 1;
      }
    }
    console.log(JSON.stringify(packSingleArchiveProvisionBundle(outDir, winPath, tarPath, { runId }), null, 2));
  } else if (args[0] === '--pack-bundle-dir') {
    const [, outDir, winPath, tarPath, ...rest] = args;
    let chunkBytes = 262144;
    let runId = '';
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--chunk-bytes' && rest[i + 1]) {
        chunkBytes = Number(rest[i + 1]);
        i += 1;
      } else if (rest[i] === '--run-id' && rest[i + 1]) {
        runId = rest[i + 1];
        i += 1;
      }
    }
    console.log(JSON.stringify(packResilientProvisionBundle(outDir, winPath, tarPath, { chunkBytes, runId }), null, 2));
  } else if (args[0] === '--verify-installed-runner') {
    const dir = args[1];
    if (!dir) {
      console.error('Missing runner dir');
      process.exit(2);
    }
    const res = await verifyInstalledRunnerClosure(dir, { checkPosixModes: !args.includes('--skip-mode-check') });
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exit(19);
  } else if (args.includes('--verify-repo-all')) {
    const res = await verifyRepoAll();
    console.log(JSON.stringify(res, null, 2));
    if (!res.allMatched) process.exit(19);
  } else if (args.includes('--self-test')) {
    const res = await verifyInstalledRunnerClosure(ROOT, { checkPosixModes: false });
    assert.equal(RC11_R1_PIN_META.installedRunnerSpec.length, 10);
    console.log(JSON.stringify({ selfTest: 'PASS', runnerId: SL10_RC11_R1_RUNNER_ID, closureFiles: res.checkedFiles, pinValid: res.valid }, null, 2));
    if (!res.valid) process.exit(19);
  } else {
    console.error('Usage: node sl10-rc11-r1-pins.mjs <--write-pin|--verify-installed-runner <dir>|--verify-repo-all|--self-test>');
    process.exit(2);
  }
}
