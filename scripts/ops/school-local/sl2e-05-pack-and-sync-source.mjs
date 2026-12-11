#!/usr/bin/env node
/**
 * MAS V4 — SL2E Stage 05: Complete-Closure Source Allowlist Packer & Streaming Bounded USTAR Verifier
 *
 * Runtime Closure Hardening:
 *   - Enforces canonical realpath repository root & rejects all symlinks/reparse points.
 *   - Includes FULL dependency closure required by `tests/validate-migrations-static.mjs`
 *     and all `apps/server/test/*.ts` suites.
 *   - Bounded streaming gunzip (`zlib.createGunzip` + hard byte ceilings BEFORE excessive
 *     allocation: MAX_COMPRESSED_BYTES = 25 MiB, MAX_EXTRACTED_BYTES = 50 MiB).
 *   - Scans content for secrets, JWTs, private keys, or PII; rejects silent overwrite.
 *   - Validates USTAR headers, octal sizes, checksums, exact allowlist paths, no duplicate/
 *     symlink/hardlink/traversal entries, truncation, and `SL2E-SOURCE-MANIFEST-SHA256.txt`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const MAX_COMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;

export const REQUIRED_STATIC_FILES = [
  'apps/server/package.json',
  'apps/server/package-lock.json',
  'apps/server/tsconfig.json',
  'apps/server/eslint.config.mjs',
  'apps/server/vitest.config.ts',
  'apps/server/.env.example',
  'apps/server/test/sql/sl2-standalone-security-and-integrity-rehearsal.sql',
  'tests/validate-migrations-static.mjs',
  'tests/phase1-security-and-integrity-rehearsal.sql',
  'insforge.toml',
  'functions/auth-resolve-login/index.ts',
  'functions/exam-media-guard/core.mjs',
  'functions/exam-media-guard/index.ts',
  'functions/realtime-reconcile/core.mjs',
  'scripts/ops/school-local/sl2e-common-paths.env',
  'scripts/ops/school-local/sl2e-01-preflight-verify.sh',
  'scripts/ops/school-local/sl2e-02-install-pg16-and-node24.sh',
  'scripts/ops/school-local/sl2e-03-provision-isolated-cluster-and-cgroups.sh',
  'scripts/ops/school-local/sl2e-04-postinstall-verify-and-rollback.sh',
  'scripts/ops/school-local/sl2e-05-pack-and-sync-source.mjs',
  'scripts/ops/school-local/sl2e-06-remote-staging-run.sh',
  'scripts/ops/school-local/verify-sl2e-lightweight.mjs',
  // SL5 F34: reference-only Nginx artifact read by the F33 configuration-contract unit test. Packed as source so the
  // host test reads the exact repository bytes; Stage 06 never installs, links or activates it.
  'apps/server/deploy/nginx/mas-v4-sl5-media-and-realtime.conf.example',
];

const FORBIDDEN_PATH_PATTERNS = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/i,
  /^data\//i,
  /^backups\//i,
  /^legacy\//i,
  /\.zip$/i,
  /\.tar\.gz$/i,
  /\.pem$|\.key$|\.p12$|\.pfx$/i,
];

function assertSafeRealPathWithinRepo(repoRealRoot, absTarget, relLabel) {
  const st = fs.lstatSync(absTarget);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink or reparse point: ${relLabel}`);
  }
  const realTarget = fs.realpathSync(absTarget);
  const relBack = path.relative(repoRealRoot, realTarget);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw new Error(`Canonical path escapes repository root: ${relLabel} -> ${realTarget}`);
  }
}

function collectFilesRecursive(repoRealRoot, relDir, predicate) {
  const absDir = path.join(repoRealRoot, relDir);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Required directory missing: ${relDir}`);
  }
  assertSafeRealPathWithinRepo(repoRealRoot, absDir, relDir);
  const results = [];
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${ent.name}`;
    const absChild = path.join(absDir, ent.name);
    if (ent.isSymbolicLink()) {
      throw new Error(`Refusing symlink in allowlist tree: ${rel}`);
    }
    assertSafeRealPathWithinRepo(repoRealRoot, absChild, rel);
    if (ent.isDirectory()) {
      results.push(...collectFilesRecursive(repoRealRoot, rel, predicate));
    } else if (predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
}

export const REQUIRED_SHARED_PATHS_CONTRACT = Object.freeze({
  SL2E_PATHS_CONTRACT_VERSION: '2.3.0-sl2e-stage03-corrective-delta',
  SL2E_STAGING_USER: 'masv4-staging',
  SL2E_STAGING_HOME: '/var/lib/mas-v4-staging',
  SL2E_STAGING_RELEASES_DIR: '/var/lib/mas-v4-staging/releases',
  SL2E_STAGING_SNAPSHOTS_DIR: '/var/lib/mas-v4-staging-snapshots',
  SL2E_LEGACY_OBSOLETE_SNAPSHOTS_DIR: '/var/lib/mas-v4-staging/verified-snapshots',
  SL2E_STAGING_LOG_DIR: '/var/lib/mas-v4-staging-logs',
  SL2E_LEGACY_OBSOLETE_LOG_DIR: '/var/log/mas-v4-staging',
  SL2E_STAGING_ENV_DIR: '/etc/mas-v4-staging',
  SL2E_RUNTIME_ENV_FILE: '/etc/mas-v4-staging/staging-runtime.env',
  SL2E_ADMIN_ENV_FILE: '/etc/mas-v4-staging/staging-admin.env',
  SL2E_IDENTITY_FILE: '/etc/mas-v4-staging/cluster-identity.json',
  SL2E_INSTALLED_CONTRACT_FILE: '/etc/mas-v4-staging/sl2e-common-paths.env',
  SL2E_PG_VERSION: '16',
  SL2E_PG_CLUSTER_NAME: 'mas_v4_staging',
  SL2E_PG_SERVICE_UNIT: 'postgresql@16-mas_v4_staging.service',
  SL2E_PG_DATA_DIR: '/var/lib/postgresql/16/mas_v4_staging',
  SL2E_PG_CONF_DIR: '/etc/postgresql/16/mas_v4_staging',
  SL2E_PG_LOG_DIR: '/var/log/postgresql',
  SL2E_PG_CLUSTER_LOG_DIR: '/var/lib/mas-v4-staging-pglogs',
  SL2E_PG_PORT: '55432',
  SL2E_APP_PORT: '3310',
  SL2E_PROBE_DIR: '/usr/local/libexec',
  SL2E_PROBE_PATH: '/usr/local/libexec/mas-v4-sl2e-cluster-probe',
  SL2E_INSTALLED_RUNNER: '/usr/local/libexec/mas-v4-sl2e-remote-run',
  SL2E_SUDOERS_PATH: '/etc/sudoers.d/mas-v4-staging-cluster-probe',
  SL2E_NODE_ROOT_DIR: '/opt/mas-v4-staging',
  SL2E_NODE_RUNTIME_DIR: '/opt/mas-v4-staging/runtime',
  SL2E_NODE_SYMLINK: '/opt/mas-v4-staging/runtime/node',
  SL2E_PG_SLICE: 'mas-v4-staging-pg16.slice',
  SL2E_RUNNER_SLICE: 'mas-v4-staging-runner.slice',
  SL2E_STAGING_DISK_BUDGET_MIB: '5120',
  SL2E_ROOT_FREE_MIN_GIB: '25',
  SL2E_CGROUP_MEM_CEILING: '1610612736',
  SL2E_CGROUP_PIDS_CEILING: '256',
  SL2E_CGROUP_CPU_QUOTA_PCT: '200',
});

export function validateSharedPathsContractBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error('UTF-8 BOM forbidden in sl2e-common-paths.env');
  }
  if (buf.includes(0x0d)) {
    throw new Error('CRLF detected in sl2e-common-paths.env (must be LF)');
  }
  const text = buf.toString('utf8');
  const seen = new Map();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Z0-9_]+)=([A-Za-z0-9_./:@-]+)$/);
    if (!m) {
      throw new Error(`Malformed line in sl2e-common-paths.env: ${line}`);
    }
    const [, key, val] = m;
    if (!Object.prototype.hasOwnProperty.call(REQUIRED_SHARED_PATHS_CONTRACT, key)) {
      throw new Error(`Unexpected key in sl2e-common-paths.env: ${key}`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate key in sl2e-common-paths.env: ${key}`);
    }
    if (REQUIRED_SHARED_PATHS_CONTRACT[key] !== val) {
      throw new Error(
        `Invariant violation in sl2e-common-paths.env for ${key}: expected='${REQUIRED_SHARED_PATHS_CONTRACT[key]}', actual='${val}'`
      );
    }
    seen.set(key, val);
  }
  for (const reqKey of Object.keys(REQUIRED_SHARED_PATHS_CONTRACT)) {
    if (!seen.has(reqKey)) {
      throw new Error(`Missing required key in sl2e-common-paths.env: ${reqKey}`);
    }
  }
  return seen.size;
}

export function scanBufferForSecretsAndPii(relPath, buf) {
  const text = buf.toString('utf8');
  const checks = [
    { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, reason: 'PRIVATE_KEY_BLOCK' },
    { re: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b/, reason: 'JWT_TOKEN_LITERAL' },
    { re: /\b(?:uak_|AIzaSy)[A-Za-z0-9_-]{16,}/, reason: 'API_KEY_LITERAL' },
    { re: /\b(?:mlatij4y4|BELAJARID_2025)\b/i, reason: 'LEGACY_CREDENTIAL_LITERAL' },
    { re: /(?:MAS_PG_|MAS_DB_|INSFORGE_API_KEY|SERVICE_ROLE_KEY)[A-Z_]*=[0-9a-f]{24,}/i, reason: 'HEX_SECRET_ASSIGNMENT' },
  ];
  const isValidatorPatternFile =
    relPath === 'tests/validate-migrations-static.mjs' ||
    relPath === 'scripts/ops/school-local/sl2e-05-pack-and-sync-source.mjs' ||
    relPath === 'scripts/ops/school-local/verify-sl2e-lightweight.mjs';

  for (const c of checks) {
    if (
      isValidatorPatternFile &&
      (c.reason === 'API_KEY_LITERAL' || c.reason === 'LEGACY_CREDENTIAL_LITERAL' || c.reason === 'HEX_SECRET_ASSIGNMENT')
    ) {
      continue;
    }
    if (c.re.test(text)) {
      throw new Error(`Sensitive data pattern (${c.reason}) detected in ${relPath}`);
    }
  }

  if (relPath.endsWith('.sh') || relPath === 'scripts/ops/school-local/sl2e-common-paths.env') {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      throw new Error(`UTF-8 BOM forbidden in shell/contract file: ${relPath}`);
    }
    if (buf.includes(0x0d)) {
      throw new Error(`CRLF detected in shell/contract file (must be LF): ${relPath}`);
    }
  }

  if (relPath === 'scripts/ops/school-local/sl2e-common-paths.env') {
    validateSharedPathsContractBuffer(buf);
  }
}

export function collectAllowlistedFiles(repoRootInput) {
  const repoRealRoot = fs.realpathSync(repoRootInput);
  const set = new Set();

  for (const f of REQUIRED_STATIC_FILES) {
    const abs = path.join(repoRealRoot, f);
    if (!fs.existsSync(abs)) {
      throw new Error(`Required dependency file missing: ${f}`);
    }
    assertSafeRealPathWithinRepo(repoRealRoot, abs, f);
    set.add(f);
  }

  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/src', (p) => p.endsWith('.ts'))) set.add(rel);
  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/test', (p) => p.endsWith('.ts') || p.endsWith('.sql'))) set.add(rel);
  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/db', (p) => p.endsWith('.sql'))) set.add(rel);
  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/contracts', (p) => p.endsWith('.json'))) set.add(rel);
  for (const rel of collectFilesRecursive(repoRealRoot, 'migrations', (p) => p.endsWith('.sql'))) set.add(rel);

  const sorted = [...set].sort();
  for (const rel of sorted) {
    for (const pat of FORBIDDEN_PATH_PATTERNS) {
      if (pat.test(rel)) {
        throw new Error(`Forbidden path caught in allowlist: ${rel}`);
      }
    }
  }
  return sorted;
}

/**
 * SL5 F34 — test-dependency closure of the staged archive.
 *
 * Statically extracts every repository-relative path that the packed Vitest suites read — literal
 * `path.join|resolve(serverRoot|repoRoot|testDir, '<literal>', ...)` references (all consecutive literal segments) and
 * relative module imports in `apps/server/test/**`, plus every contract-declared `*referenceArtifact` in
 * `apps/server/contracts/**` — and requires each one to be inside the payload
 * allowlist (files exactly; directories by at least one packed file beneath them). A workstation-only file can
 * therefore never silently satisfy a host test: the packer fails closed before an archive is written.
 * Manifest-driven migration paths are covered separately by the SL5 F34 unit test against APPROVED_MIGRATION_MANIFEST.
 */
export const TEST_DEPENDENCY_BASES = Object.freeze({
  serverRoot: 'apps/server',
  repoRoot: '',
  testDir: 'apps/server/test',
});

function normalizeRepoRelative(rel, label) {
  const joined = path.posix.normalize(rel.replace(/\\/g, '/')).replace(/\/+$/, '');
  // The repository root itself (e.g. `repoRoot = path.resolve(serverRoot, '../..')`) is a base, not a dependency.
  if (joined === '' || joined === '.') return null;
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) {
    throw new Error(`Test dependency escapes or is not a repository-relative path: ${rel} (${label})`);
  }
  return joined;
}

export function collectTestDependencyReferences(repoRootInput) {
  const repoRealRoot = fs.realpathSync(repoRootInput);
  const refs = new Map();
  const add = (rel, source) => {
    if (rel === null) return;
    if (!refs.has(rel)) refs.set(rel, new Set());
    refs.get(rel).add(source);
  };

  // Every consecutive string-literal argument after the base is joined (multi-segment joins are resolved as far as
  // they are literal); single- and double-quoted literals are both recognised.
  const literalRef = /path\.(?:join|resolve)\(\s*(serverRoot|repoRoot|testDir)\s*((?:,\s*(?:'[^'`$\n\\]*'|"[^"`$\n\\]*"))+)/g;
  const literalArg = /'([^'`$\n\\]*)'|"([^"`$\n\\]*)"/g;
  // Relative module specifiers (static `import … from`, side-effect `import '…'`, dynamic `import('…')`).
  const relImport = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+)\1/g;
  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/test', (p) => p.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(repoRealRoot, rel), 'utf8');
    for (const m of text.matchAll(literalRef)) {
      const base = TEST_DEPENDENCY_BASES[m[1]];
      const segments = [...m[2].matchAll(literalArg)].map((a) => a[1] ?? a[2]).filter((s) => s !== '');
      if (segments.length === 0) continue;
      add(normalizeRepoRelative([base, ...segments].filter(Boolean).join('/'), rel), rel);
    }
    for (const m of text.matchAll(relImport)) {
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2]));
      // TypeScript NodeNext sources import compiled `.js` specifiers that resolve to the `.ts` file on disk.
      if (target.endsWith('.js') && !fs.existsSync(path.join(repoRealRoot, ...target.split('/'))) && fs.existsSync(path.join(repoRealRoot, ...target.replace(/\.js$/, '.ts').split('/')))) {
        target = target.replace(/\.js$/, '.ts');
      }
      add(normalizeRepoRelative(target, rel), rel);
    }
  }

  const walk = (node, source) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, source);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (/referenceartifact$/i.test(key) && typeof value === 'string') {
        add(normalizeRepoRelative(value, source), source);
      } else {
        walk(value, source);
      }
    }
  };
  for (const rel of collectFilesRecursive(repoRealRoot, 'apps/server/contracts', (p) => p.endsWith('.json'))) {
    walk(JSON.parse(fs.readFileSync(path.join(repoRealRoot, rel), 'utf8')), rel);
  }

  return [...refs.entries()]
    .map(([rel, sources]) => ({ rel, sources: [...sources].sort() }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export function assertTestDependencyClosure(repoRootInput, allowlistFiles, refsInput) {
  const repoRealRoot = fs.realpathSync(repoRootInput);
  const refs = refsInput ?? collectTestDependencyReferences(repoRealRoot);
  const packed = new Set(allowlistFiles);
  const violations = [];
  for (const { rel, sources } of refs) {
    const abs = path.join(repoRealRoot, ...rel.split('/'));
    if (!fs.existsSync(abs)) {
      violations.push(`${rel} (missing on disk; read by ${sources.join(', ')})`);
      continue;
    }
    assertSafeRealPathWithinRepo(repoRealRoot, abs, rel);
    if (fs.statSync(abs).isDirectory()) {
      const prefix = `${rel}/`;
      if (![...packed].some((f) => f.startsWith(prefix))) {
        violations.push(`${rel}/ (directory not covered by the payload allowlist; read by ${sources.join(', ')})`);
      }
    } else if (!packed.has(rel)) {
      violations.push(`${rel} (excluded from the staged archive; read by ${sources.join(', ')})`);
    }
  }
  if (violations.length > 0) {
    throw new Error(`F34 test-dependency closure violation: ${violations.join('; ')}`);
  }
  return refs;
}

function writeOctalField(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0') + '\0';
  buf.write(str, offset, length, 'ascii');
}

export function createUstarHeader(entryPath, size, mode, typeflag = '0') {
  const header = Buffer.alloc(512, 0);
  let namePart = entryPath;
  let prefixPart = '';
  if (Buffer.byteLength(entryPath, 'utf8') > 100) {
    let splitOk = false;
    for (let idx = entryPath.indexOf('/'); idx > 0; idx = entryPath.indexOf('/', idx + 1)) {
      const candPrefix = entryPath.slice(0, idx);
      const candName = entryPath.slice(idx + 1);
      if (Buffer.byteLength(candPrefix, 'utf8') <= 155 && Buffer.byteLength(candName, 'utf8') <= 100) {
        prefixPart = candPrefix;
        namePart = candName;
        splitOk = true;
      }
    }
    if (!splitOk) {
      throw new Error(`Path exceeds POSIX USTAR split limits: ${entryPath}`);
    }
  }
  header.write(namePart, 0, 100, 'utf8');
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 1732700000);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefixPart) header.write(prefixPart, 345, 155, 'utf8');

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  writeOctalField(header, 148, 7, sum);
  header[155] = 0x20;
  return header;
}

export function buildUstarGzFromEntries(entries) {
  const chunks = [];
  for (const item of entries) {
    const mode = item.relPath.endsWith('.sh') || item.relPath.endsWith('.mjs') ? 0o755 : 0o644;
    chunks.push(createUstarHeader(item.relPath, item.buf.length, mode, '0'));
    chunks.push(item.buf);
    const pad = (512 - (item.buf.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

/**
 * Incrementally decompresses & audits USTAR stream from disk/buffer with strict
 * BEFORE-allocation streaming limits (prevents gzip bombs from exhausting RAM).
 */
export async function streamVerifySourceTarGz(inputStream, expectedPayloadMap, opts = {}) {
  const maxUncompressed = opts.maxExtractedBytes ?? MAX_EXTRACTED_BYTES;
  const maxCompressed = opts.maxCompressedBytes ?? MAX_COMPRESSED_BYTES;
  const extractDir = opts.extractDir ?? null;

  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let totalPayloadBytes = 0;
  const archiveShaHash = crypto.createHash('sha256');

  const compressedMeter = new Transform({
    transform(chunk, _enc, cb) {
      compressedBytes += chunk.length;
      if (compressedBytes > maxCompressed) {
        cb(new Error(`Compressed archive exceeds limit (> ${maxCompressed} bytes)`));
        return;
      }
      archiveShaHash.update(chunk);
      cb(null, chunk);
    },
  });

  // Account for USTAR header blocks overhead cleanly while still hard-capping raw stream bytes
  const rawStreamLimit = maxUncompressed + 1024 * 1024;
  const gunzip = zlib.createGunzip({ chunkSize: 32 * 1024, maxOutputLength: rawStreamLimit });

  // Streaming USTAR parser state machine
  let tail = Buffer.alloc(0);
  let state = 'HEADER';
  let curFile = null;
  let curRemaining = 0;
  let curPad = 0;
  let sawEofBlock = false;
  const seenNames = new Set();
  const memberShaMap = new Map();
  let manifestBufChunks = [];
  let manifestTotalBytes = 0;
  let curFd = null;

  const parseHeaderBlock = (hdr) => {
    if (hdr.every((b) => b === 0)) {
      sawEofBlock = true;
      state = 'EOF';
      return;
    }
    const recordedSumStr = hdr.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim();
    const recordedSum = Number.parseInt(recordedSumStr, 8);
    let calcSum = 0;
    for (let i = 0; i < 512; i += 1) {
      calcSum += i >= 148 && i < 156 ? 0x20 : hdr[i];
    }
    if (!Number.isFinite(recordedSum) || recordedSum !== calcSum) {
      throw new Error(`Invalid USTAR checksum at uncompressed offset`);
    }

    const typeflag = hdr.subarray(156, 157).toString('ascii');
    if (typeflag !== '0' && typeflag !== '\0') {
      throw new Error(`Forbidden tar member typeflag '${typeflag}' (only regular files '0' allowed)`);
    }

    const namePart = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefixPart = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart;

    if (!fullName || fullName.startsWith('/') || fullName.includes('\\') || fullName.split('/').includes('..')) {
      throw new Error(`Unsafe tar member path rejected: "${fullName}"`);
    }
    if (fullName !== 'SL2E-SOURCE-MANIFEST-SHA256.txt') {
      for (const pat of FORBIDDEN_PATH_PATTERNS) {
        if (pat.test(fullName)) {
          throw new Error(`Forbidden path pattern in tar member: ${fullName}`);
        }
      }
    }
    if (seenNames.has(fullName)) {
      throw new Error(`Duplicate tar member detected: ${fullName}`);
    }
    seenNames.add(fullName);

    const sizeStr = hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    if (!/^[0-7]+$/.test(sizeStr)) {
      throw new Error(`Invalid octal tar file size for ${fullName}: "${sizeStr}"`);
    }
    const fileSize = Number.parseInt(sizeStr, 8);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
      throw new Error(`Invalid tar file size for ${fullName}`);
    }
    totalPayloadBytes += fileSize;
    if (totalPayloadBytes > maxUncompressed) {
      throw new Error(`Bounded extracted size exceeded (> ${maxUncompressed} bytes)`);
    }

    curRemaining = fileSize;
    curPad = (512 - (fileSize % 512)) % 512;
    curFile = {
      name: fullName,
      size: fileSize,
      shaHash: crypto.createHash('sha256'),
    };

    if (extractDir && fullName !== 'SL2E-SOURCE-MANIFEST-SHA256.txt') {
      const destPath = path.join(extractDir, fullName);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const mode = fullName.endsWith('.sh') || fullName.endsWith('.mjs') ? 0o755 : 0o644;
      const oNofollow = fs.constants.O_NOFOLLOW ?? 0;
      curFd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNofollow, mode);
    }

    if (fileSize === 0) {
      finishCurrentFile();
    } else {
      state = 'DATA';
    }
  };

  const finishCurrentFile = () => {
    if (curFd !== null) {
      fs.closeSync(curFd);
      curFd = null;
    }
    const hex = curFile.shaHash.digest('hex');
    memberShaMap.set(curFile.name, { sha: hex, bytes: curFile.size });
    curFile = null;
    state = curPad > 0 ? 'PAD' : 'HEADER';
  };

  const processStreamChunk = (chunk) => {
    uncompressedBytes += chunk.length;
    if (uncompressedBytes > rawStreamLimit) {
      throw new Error(`Bounded decompression stream cap exceeded (> ${maxUncompressed} bytes)`);
    }
    tail = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;

    while (tail.length > 0) {
      if (state === 'EOF') {
        // Consumes zero-padding trailer cleanly
        if (tail.length >= 512) {
          const blk = tail.subarray(0, 512);
          if (!blk.every((b) => b === 0)) {
            throw new Error('Unexpected non-zero tar block after EOF marker');
          }
          tail = tail.subarray(512);
          continue;
        }
        break;
      }
      if (state === 'HEADER') {
        if (tail.length < 512) break;
        const hdr = tail.subarray(0, 512);
        tail = tail.subarray(512);
        parseHeaderBlock(hdr);
        continue;
      }
      if (state === 'DATA') {
        const take = Math.min(curRemaining, tail.length);
        const slice = tail.subarray(0, take);
        curFile.shaHash.update(slice);
        if (curFile.name === 'SL2E-SOURCE-MANIFEST-SHA256.txt') {
          manifestTotalBytes += slice.length;
          if (manifestTotalBytes > 1024 * 1024) {
            throw new Error('SL2E-SOURCE-MANIFEST-SHA256.txt exceeds 1 MiB ceiling');
          }
          manifestBufChunks.push(Buffer.from(slice));
        }
        if (curFd !== null) {
          fs.writeSync(curFd, slice);
        }
        curRemaining -= take;
        tail = tail.subarray(take);
        if (curRemaining === 0) {
          finishCurrentFile();
        }
        continue;
      }
      if (state === 'PAD') {
        const skip = Math.min(curPad, tail.length);
        curPad -= skip;
        tail = tail.subarray(skip);
        if (curPad === 0) {
          state = 'HEADER';
        }
      }
    }
  };

  const parserSink = new Transform({
    transform(chunk, _enc, cb) {
      try {
        processStreamChunk(chunk);
        cb();
      } catch (err) {
        if (curFd !== null) {
          try {
            fs.closeSync(curFd);
          } catch {
            // ignore close cleanup errors
          }
          curFd = null;
        }
        cb(err);
      }
    },
  });

  try {
    await pipeline(inputStream, compressedMeter, gunzip, parserSink);
  } finally {
    if (curFd !== null) {
      try {
        fs.closeSync(curFd);
      } catch {
        // ignore
      }
      curFd = null;
    }
  }

  if (state !== 'EOF' || !sawEofBlock || curRemaining > 0 || curPad > 0 || (tail.length > 0 && !tail.every((b) => b === 0))) {
    throw new Error('Truncated tar stream (incomplete member or missing zero EOF block)');
  }

  const archiveSha256 = archiveShaHash.digest('hex');
  if (opts.expectedArchiveSha256 && archiveSha256 !== opts.expectedArchiveSha256) {
    throw new Error(`Archive SHA-256 mismatch: expected=${opts.expectedArchiveSha256}, actual=${archiveSha256}`);
  }

  if (!memberShaMap.has('SL2E-SOURCE-MANIFEST-SHA256.txt')) {
    throw new Error('Archive missing SL2E-SOURCE-MANIFEST-SHA256.txt');
  }
  const manifestText = Buffer.concat(manifestBufChunks).toString('utf8').trim();
  const manifestLines = manifestText ? manifestText.split('\n') : [];
  const manifestLookup = new Map();
  for (const line of manifestLines) {
    const m = line.match(/^([0-9a-f]{64})  ([^ ]+)  \((\d+) bytes\)$/);
    if (!m) throw new Error(`Invalid manifest line format: ${line}`);
    manifestLookup.set(m[2], { sha: m[1], bytes: Number.parseInt(m[3], 10) });
  }

  if (extractDir) {
    fs.writeFileSync(path.join(extractDir, 'SL2E-SOURCE-MANIFEST-SHA256.txt'), Buffer.concat(manifestBufChunks), { mode: 0o644 });
  }

  // Verify ALL archive members match manifest 1:1 (prevents extra undocumented files!)
  if (memberShaMap.size !== manifestLookup.size + 1) {
    throw new Error(`Archive vs manifest member count mismatch: archive=${memberShaMap.size}, expected=${manifestLookup.size + 1}`);
  }
  for (const [rel, mInfo] of manifestLookup.entries()) {
    const parsed = memberShaMap.get(rel);
    if (!parsed || parsed.sha !== mInfo.sha || parsed.bytes !== mInfo.bytes) {
      throw new Error(`Manifest mismatch inside archive for ${rel}`);
    }
  }

  if (expectedPayloadMap) {
    if (memberShaMap.size !== expectedPayloadMap.size + 1 || manifestLines.length !== expectedPayloadMap.size) {
      throw new Error(`Member count mismatch: expected=${expectedPayloadMap.size + 1}, actual=${memberShaMap.size}`);
    }
    for (const [rel, diskInfo] of expectedPayloadMap.entries()) {
      const parsed = memberShaMap.get(rel);
      if (!parsed || parsed.bytes !== diskInfo.bytes || parsed.sha !== diskInfo.sha) {
        throw new Error(`Reopened archive content mismatch vs disk for ${rel}`);
      }
    }
  }

  return {
    archiveSha256,
    compressedBytes,
    totalMembers: memberShaMap.size,
    payloadCount: memberShaMap.size - 1,
    totalUncompressedBytes: totalPayloadBytes,
  };
}

export async function verifySourceTarGzBuffer(gzBuf, expectedPayloadMap, opts = {}) {
  const { Readable } = await import('node:stream');
  return streamVerifySourceTarGz(Readable.from([gzBuf]), expectedPayloadMap, opts);
}

export async function verifySourceTarGzFileBounded(tarPath, expectedPayloadMap, opts = {}) {
  const oNofollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(tarPath, fs.constants.O_RDONLY | oNofollow);
  const st = fs.fstatSync(fd);
  if (!st.isFile()) {
    fs.closeSync(fd);
    throw new Error(`Refusing non-regular archive file: ${tarPath}`);
  }
  const stream = fs.createReadStream(null, { fd, autoClose: true, start: 0 });
  return streamVerifySourceTarGz(stream, expectedPayloadMap, opts);
}

export async function runSourcePacker({ repoRoot, packMode = false, forceRepack = false, outTarPath }) {
  const repoRealRoot = fs.realpathSync(repoRoot);
  const files = collectAllowlistedFiles(repoRealRoot);
  // SL5 F34: fail closed BEFORE any archive is written when a test reads a file the payload does not carry.
  assertTestDependencyClosure(repoRealRoot, files);
  const manifestLines = [];
  const tarEntries = [];
  const expectedMap = new Map();

  for (const rel of files) {
    const buf = fs.readFileSync(path.join(repoRealRoot, rel));
    scanBufferForSecretsAndPii(rel, buf);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    manifestLines.push(`${sha}  ${rel}  (${buf.length} bytes)`);
    tarEntries.push({ relPath: rel, buf });
    expectedMap.set(rel, { sha, bytes: buf.length });
  }

  const manifestBuf = Buffer.from(`${manifestLines.join('\n')}\n`, 'utf8');
  const manifestSha = crypto.createHash('sha256').update(manifestBuf).digest('hex');

  if (!packMode) {
    return {
      mode: 'VERIFY-ONLY',
      payloadCount: tarEntries.length,
      manifestSha,
      files,
    };
  }

  if (fs.existsSync(outTarPath) && !forceRepack) {
    throw new Error(`Archive ${outTarPath} already exists; refusing silent overwrite (pass --force-repack to replace explicitly)`);
  }

  fs.mkdirSync(path.dirname(outTarPath), { recursive: true });
  const gz = buildUstarGzFromEntries([
    ...tarEntries,
    { relPath: 'SL2E-SOURCE-MANIFEST-SHA256.txt', buf: manifestBuf },
  ]);
  fs.writeFileSync(outTarPath, gz);

  // Independently reopen written archive via bounded streaming fd & verify 100% of USTAR members
  const verified = await verifySourceTarGzFileBounded(outTarPath, expectedMap);
  fs.writeFileSync(`${outTarPath}.sha256`, `${verified.archiveSha256}  ${path.basename(outTarPath)}\n`, 'utf8');

  return {
    mode: 'PACK',
    outTarPath,
    tarBytes: verified.compressedBytes,
    tarSha: verified.archiveSha256,
    manifestSha,
    totalMembers: verified.totalMembers,
    payloadCount: verified.payloadCount,
    totalUncompressedBytes: verified.totalUncompressedBytes,
  };
}

const isDirectEntry = (() => {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
})();

if (isDirectEntry) {
  const __filename = fileURLToPath(import.meta.url);
  const REPO_ROOT = path.resolve(path.dirname(__filename), '../../..');
  const packMode = process.argv.includes('--pack');
  const forceRepack = process.argv.includes('--force-repack');
  const defaultOutTar = path.join(REPO_ROOT, 'data/private/school-local-reference/MAS-V4-SL2E-STAGING-SOURCE.tar.gz');

  const res = await runSourcePacker({
    repoRoot: REPO_ROOT,
    packMode,
    forceRepack,
    outTarPath: defaultOutTar,
  });
  console.log(`[SL2E-PACK] Mode=${res.mode}`);
  console.log(`[SL2E-PACK] Allowlisted payload files: ${res.payloadCount}`);
  console.log(`[SL2E-PACK] Manifest SHA-256: ${res.manifestSha}`);
  if (packMode) {
    console.log(
      `[SL2E-PACK] Wrote & Stream-Reopen-Verified: ${res.outTarPath} (${res.tarBytes} bytes, sha256=${res.tarSha}, members=${res.totalMembers}, uncompressed=${res.totalUncompressedBytes} B)`
    );
    console.log(`[SL2E-PACK] Wrote Checksum File: ${res.outTarPath}.sha256`);
  }
}
