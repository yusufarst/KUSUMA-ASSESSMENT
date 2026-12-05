import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthServiceError } from '../src/auth/types.js';
import { EnvValidationError, validateEnv } from '../src/config/env.js';
import { DbTransactionRolledBackError } from '../src/db/context.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL4_BASELINE_COUNT,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertSl4BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { LocalMediaStore, MediaStoreError, type MediaFsOps } from '../src/media/localStore.js';
import {
  buildExamMediaKey,
  decodeStrictBase64,
  parseExamMediaKey,
  validateExamMediaContent,
} from '../src/media/objectKey.js';
import { reconcileMediaJournal, type MediaRegistryFact } from '../src/media/reconcile.js';
import { MEDIA_GUARD_PATH, MEDIA_UPLOAD_BODY_LIMIT_BYTES, SL5_MEDIA_CLIENT_CONTRACT, resolveFailedUpload } from '../src/media/routes.js';
import { LCR_PREVIEW_BODY_SCHEMA, LCR_REVISE_BODY_SCHEMA, SL5_LCR_CLIENT_CONTRACT } from '../src/lcr/routes.js';
import { RealtimeHub, compareCursors, type RealtimeFetchResult, type SseSink } from '../src/realtime/hub.js';
import { REALTIME_STREAM_PATH } from '../src/realtime/routes.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const repoRoot = path.resolve(serverRoot, '../..');

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const KEY = 'packages/PKG-A/SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-gambar.png';
const KEY2 = 'packages/PKG-A/SOAL-1/7c9e6679-7425-40de-944b-e07fc1f90ae7-gambar.png';

const tempRoots: string[] = [];
function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-sl5-unit-'));
  fs.chmodSync(dir, 0o750);
  tempRoots.push(dir);
  return dir;
}
afterEach(() => {
  while (tempRoots.length > 0) {
    const d = tempRoots.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function readyStore(overrides: Partial<ConstructorParameters<typeof LocalMediaStore>[0]> = {}) {
  const root = makeRoot();
  const store = new LocalMediaStore({ rootDir: root, minFreeBytes: 0, reconcileGraceMs: 0, ...overrides });
  await store.init();
  return { root, store };
}

function makeJunctionOrSymlinkDir(target: string, linkPath: string): void {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

describe('SL5 media object keys & content validation (historical contract compatible)', () => {
  it('accepts canonical keys and rejects traversal, absolute, backslash, NUL, dot segments and wrong extensions', () => {
    expect(parseExamMediaKey(KEY)?.paketId).toBe('PKG-A');
    for (const bad of [
      '/packages/PKG-A/SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-a.png',
      'packages/../SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-a.png',
      'packages/PKG-A/..\\x/0f8fad5b-d9cb-469f-a165-70867728950e-a.png',
      'packages/PKG-A/SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-a.svg',
      'packages/PKG-A/SOAL-1/../0f8fad5b-d9cb-469f-a165-70867728950e-a.png',
      `packages/PKG-A/SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-a.png\0`,
      ` ${KEY}`,
      'packages/PKG-A/SOAL-1/not-a-uuid-a.png',
      `packages/${'A'.repeat(600)}/S/0f8fad5b-d9cb-469f-a165-70867728950e-a.png`,
    ]) {
      expect(parseExamMediaKey(bad), bad).toBeNull();
    }
    const built = buildExamMediaKey({ paketId: 'PKG-A', idSoal: 'SOAL-1', fileName: '../../etc/passwd.PNG', mimeType: 'image/png' });
    expect(parseExamMediaKey(built)).not.toBeNull();
    expect(() => buildExamMediaKey({ paketId: 'PKG/../A', idSoal: 'S', fileName: 'x', mimeType: 'image/png' })).toThrow();
  });

  it('validates magic bytes, rejects markup/SVG payloads, MIME mismatch, empty and oversized files; strict base64', () => {
    expect(validateExamMediaContent({ bytes: PNG_BYTES, declaredMime: 'image/png' })).toMatchObject({ ok: true, mimeType: 'image/png', sha256Hex: sha(PNG_BYTES) });
    expect(validateExamMediaContent({ bytes: Buffer.from('<svg onload=alert(1)></svg>'), declaredMime: 'image/png' })).toMatchObject({ ok: false, code: 'DANGEROUS_PAYLOAD' });
    expect(validateExamMediaContent({ bytes: PNG_BYTES, declaredMime: 'image/jpeg' })).toMatchObject({ ok: false, code: 'UNSUPPORTED_OR_MISMATCHED_IMAGE' });
    expect(validateExamMediaContent({ bytes: new Uint8Array(0) })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
    expect(validateExamMediaContent({ bytes: new Uint8Array(2 * 1024 * 1024 + 1) })).toMatchObject({ ok: false, code: 'INVALID_SIZE' });
    expect(validateExamMediaContent({ bytes: PNG_BYTES, fileName: 'x.html' })).toMatchObject({ ok: false, code: 'DANGEROUS_PAYLOAD' });
    const b64 = Buffer.from(PNG_BYTES).toString('base64');
    expect(decodeStrictBase64(b64)).toEqual(new Uint8Array(PNG_BYTES));
    expect(decodeStrictBase64(`${b64}!`)).toBeNull();
    expect(decodeStrictBase64(b64.slice(0, -1))).toBeNull();
    expect(decodeStrictBase64('')).toBeNull();
  });
});

describe('SL5 LocalMediaStore — containment, atomic no-clobber publication, CF-05 primitives', () => {
  it('rejects a symlinked/junctioned media root and creates the private layout', async () => {
    const outside = makeRoot();
    const parent = makeRoot();
    const link = path.join(parent, 'linked-root');
    makeJunctionOrSymlinkDir(outside, link);
    await expect(new LocalMediaStore({ rootDir: link }).init()).rejects.toMatchObject({ code: 'MEDIA_ROOT_UNSAFE' });
    const { root } = await readyStore();
    for (const sub of ['objects/exam-media', 'staging', 'journal', 'quarantine', 'retired/exam-media']) {
      expect(fs.statSync(path.join(root, ...sub.split('/'))).isDirectory()).toBe(true);
    }
    expect(() => new LocalMediaStore({ rootDir: 'relative/path' })).toThrow(MediaStoreError);
  });

  it('stages exclusively, publishes atomically without clobbering, streams exact bytes and verifies size', async () => {
    const { root, store } = await readyStore();
    const s1 = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await store.publishStaged(s1, KEY);
    expect(fs.existsSync(s1.tempPath)).toBe(false);
    const live = store.livePath(KEY);
    expect(live.startsWith(path.join(fs.realpathSync.native(root), 'objects', 'exam-media'))).toBe(true);
    expect(fs.readFileSync(live)).toEqual(Buffer.from(PNG_BYTES));

    const other = new Uint8Array([...PNG_BYTES, 0x00]);
    const s2 = await store.stageBytes(store.newIntentId(), other, sha(other));
    await expect(store.publishStaged(s2, KEY)).rejects.toMatchObject({ code: 'MEDIA_OBJECT_KEY_COLLISION' });
    expect(fs.readFileSync(live)).toEqual(Buffer.from(PNG_BYTES));
    expect(await store.discardStaged(s2)).toBeNull();

    const { stream, size } = await store.openLiveObjectStream(KEY, PNG_BYTES.length);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    expect(size).toBe(PNG_BYTES.length);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(PNG_BYTES));
    await expect(store.verifyLiveObject(KEY, PNG_BYTES.length + 1)).rejects.toMatchObject({ code: 'MEDIA_OBJECT_INTEGRITY_MISMATCH' });
    await expect(store.verifyLiveObject(KEY2, 10)).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    expect(() => store.livePath('packages/../../etc/passwd')).toThrow(MediaStoreError);
    expect(store.xAccelUri(KEY, '/_mas_internal_media/exam-media/')).toBe(`/_mas_internal_media/exam-media/${KEY}`);
  });

  it('blocks symlink/junction escapes inside the object tree for both publication and delivery', async () => {
    const { root, store } = await readyStore();
    const outside = makeRoot();
    fs.mkdirSync(path.join(outside, 'SOAL-1'), { recursive: true });
    const packagesDir = path.join(fs.realpathSync.native(root), 'objects', 'exam-media', 'packages');
    fs.mkdirSync(packagesDir, { recursive: true });
    makeJunctionOrSymlinkDir(outside, path.join(packagesDir, 'PKG-A'));
    const staged = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await expect(store.publishStaged(staged, KEY)).rejects.toMatchObject({ code: 'MEDIA_PATH_ESCAPE' });
    fs.writeFileSync(path.join(outside, 'SOAL-1', path.basename(KEY)), Buffer.from(PNG_BYTES));
    await expect(store.verifyLiveObject(KEY, PNG_BYTES.length)).rejects.toMatchObject({ code: 'MEDIA_PATH_ESCAPE' });
  });

  it('enforces storage-exhaustion guard, ENOSPC-safe staging cleanup and bounded upload concurrency', async () => {
    const full = await readyStore({ minFreeBytes: 1024, fsOps: { statfsFreeBytes: async () => 512 } });
    await expect(full.store.stageBytes(full.store.newIntentId(), PNG_BYTES, sha(PNG_BYTES))).rejects.toMatchObject({ code: 'MEDIA_STORAGE_FULL', statusCode: 507 });
    expect(fs.readdirSync(path.join(fs.realpathSync.native(full.root), 'staging'))).toEqual([]);

    const enospc: Partial<MediaFsOps> = {
      writeFileExclusiveDurable: async (p) => {
        fs.writeFileSync(p, Buffer.from([1, 2, 3]));
        const e = new Error('no space') as Error & { code: string };
        e.code = 'ENOSPC';
        throw e;
      },
    };
    const nospace = await readyStore({ fsOps: enospc });
    await expect(nospace.store.stageBytes(nospace.store.newIntentId(), PNG_BYTES, sha(PNG_BYTES))).rejects.toMatchObject({ code: 'MEDIA_STORAGE_FULL' });
    expect(fs.readdirSync(path.join(fs.realpathSync.native(nospace.root), 'staging'))).toEqual([]);

    const { store } = await readyStore({ maxConcurrentUploads: 1 });
    const release = store.acquireUploadSlot();
    expect(() => store.acquireUploadSlot()).toThrow(expect.objectContaining({ code: 'MEDIA_UPLOAD_BUSY', statusCode: 503 }));
    release();
    store.acquireUploadSlot()();
  });

  it('quarantines and retires by moving bytes (never deleting) and refuses to overwrite retained copies', async () => {
    const { root, store } = await readyStore();
    const real = fs.realpathSync.native(root);
    const s = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await store.publishStaged(s, KEY);
    const intent = store.newIntentId();
    expect(await store.quarantineLiveObject(KEY, intent, 'TEST')).toBe('QUARANTINED');
    expect(fs.existsSync(store.livePath(KEY))).toBe(false);
    expect(fs.readFileSync(path.join(real, 'quarantine', intent, path.basename(KEY)))).toEqual(Buffer.from(PNG_BYTES));
    expect(await store.quarantineLiveObject(KEY, intent, 'TEST')).toBe('ALREADY_ABSENT');

    const s2 = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await store.publishStaged(s2, KEY2);
    expect(await store.moveLiveToRetired(KEY2)).toBe('MOVED');
    expect(fs.readFileSync(store.retiredPath(KEY2))).toEqual(Buffer.from(PNG_BYTES));
    expect(await store.moveLiveToRetired(KEY2)).toBe('ALREADY_RETIRED');
    const s3 = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await store.publishStaged(s3, KEY2);
    await expect(store.moveLiveToRetired(KEY2)).rejects.toMatchObject({ code: 'MEDIA_RETIRE_COLLISION' });
    expect(fs.existsSync(store.livePath(KEY2))).toBe(true);
  });

  it('writes the journal atomically, lists it, and reports (never deletes) corrupt entries', async () => {
    const { root, store } = await readyStore();
    const e = store.newJournalEntry({ intentId: store.newIntentId(), kind: 'UPLOAD', state: 'UPLOAD_PUBLISH_PENDING_COMMIT', objectKey: KEY, actorUserId: crypto.randomUUID() });
    await store.writeJournal(e);
    const corruptName = `${crypto.randomUUID()}.json`;
    fs.writeFileSync(path.join(fs.realpathSync.native(root), 'journal', corruptName), '{not json');
    const listed = await store.listJournal();
    expect(listed.entries.map((x) => x.intentId)).toEqual([e.intentId]);
    expect(listed.corrupt).toEqual([corruptName]);
    expect(fs.existsSync(path.join(fs.realpathSync.native(root), 'journal', corruptName))).toBe(true);

    const failing = await readyStore({
      fsOps: {
        rename: async () => {
          const err = new Error('io') as Error & { code: string };
          err.code = 'EIO';
          throw err;
        },
      },
    });
    const e2 = failing.store.newJournalEntry({ intentId: failing.store.newIntentId(), kind: 'RETIRE', state: 'RETIRE_PENDING_COMMIT', objectKey: KEY, actorUserId: crypto.randomUUID() });
    await expect(failing.store.writeJournal(e2)).rejects.toMatchObject({ code: 'MEDIA_JOURNAL_WRITE_FAILED' });
    expect(fs.readdirSync(path.join(fs.realpathSync.native(failing.root), 'journal'))).toEqual([]);
  });
});

describe('SL5 CF-05 failure classification & conservative reconciliation (failure injection)', () => {
  async function publishedUpload(store: LocalMediaStore, key = KEY) {
    const intentId = store.newIntentId();
    const staged = await store.stageBytes(intentId, PNG_BYTES, sha(PNG_BYTES));
    const journal = store.newJournalEntry({ intentId, kind: 'UPLOAD', state: 'UPLOAD_PUBLISH_PENDING_COMMIT', objectKey: key, sha256Hex: sha(PNG_BYTES), sizeBytes: PNG_BYTES.length, actorUserId: crypto.randomUUID() });
    await store.writeJournal(journal);
    await store.publishStaged(staged, key);
    return { intentId, staged, journal };
  }

  it('never deletes a published object when the commit response is lost (ambiguous) and journals it', async () => {
    const { store } = await readyStore();
    const { intentId, staged, journal } = await publishedUpload(store);
    const lost = Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
    const out = await resolveFailedUpload({ store, err: lost, intentId, staged, journal, published: true, mutationCompleted: true, objectKey: KEY });
    expect(out).toEqual({ ambiguous: true, cleanupErrorCode: null });
    expect(fs.readFileSync(store.livePath(KEY))).toEqual(Buffer.from(PNG_BYTES));
    expect((await store.listJournal()).entries[0]?.state).toBe('UPLOAD_COMMIT_AMBIGUOUS');
  });

  it('quarantines (moves aside) only on DEFINITIVE non-commit, and surfaces quarantine failures', async () => {
    const a = await readyStore();
    const p1 = await publishedUpload(a.store);
    expect(
      await resolveFailedUpload({ store: a.store, err: new Error('register rejected'), intentId: p1.intentId, staged: p1.staged, journal: p1.journal, published: true, mutationCompleted: false, objectKey: KEY })
    ).toEqual({ ambiguous: false, cleanupErrorCode: null });
    expect(fs.existsSync(a.store.livePath(KEY))).toBe(false);
    expect(fs.readFileSync(path.join(fs.realpathSync.native(a.root), 'quarantine', p1.intentId, path.basename(KEY)))).toEqual(Buffer.from(PNG_BYTES));
    expect((await a.store.listJournal()).entries).toEqual([]);

    const b = await readyStore();
    const p2 = await publishedUpload(b.store);
    const rb = new DbTransactionRolledBackError('ROLLBACK');
    expect((await resolveFailedUpload({ store: b.store, err: rb, intentId: p2.intentId, staged: p2.staged, journal: p2.journal, published: true, mutationCompleted: true, objectKey: KEY })).ambiguous).toBe(false);
    expect(fs.existsSync(b.store.livePath(KEY))).toBe(false);

    const c = await readyStore();
    const p3 = await publishedUpload(c.store);
    const brokenRename = new LocalMediaStore({
      rootDir: c.root,
      minFreeBytes: 0,
      fsOps: {
        rename: async (from, to) => {
          if (to.includes(`${path.sep}quarantine${path.sep}`)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          fs.renameSync(from, to);
        },
      },
    });
    await brokenRename.init();
    const out = await resolveFailedUpload({ store: brokenRename, err: new Error('x'), intentId: p3.intentId, staged: p3.staged, journal: p3.journal, published: true, mutationCompleted: false, objectKey: KEY });
    expect(out.ambiguous).toBe(false);
    expect(out.cleanupErrorCode).toBe('QUARANTINE_EACCES');
    expect(fs.existsSync(brokenRename.livePath(KEY))).toBe(true);
    expect((await brokenRename.listJournal()).entries[0]?.state).toBe('UPLOAD_ROLLBACK_QUARANTINE_FAILED');
  });

  it('reconciles committed / not-committed / retired outcomes conservatively and defers in-flight or fresh intents', async () => {
    const { root, store } = await readyStore();
    const committed = await publishedUpload(store, KEY);
    const notCommitted = await publishedUpload(store, KEY2);
    const KEY3 = 'packages/PKG-A/SOAL-2/9b2d4c3e-1f2a-4b5c-8d9e-0a1b2c3d4e5f-g.png';
    const mismatch = await publishedUpload(store, KEY3);
    const KEY4 = 'packages/PKG-A/SOAL-3/1b2d4c3e-1f2a-4b5c-8d9e-0a1b2c3d4e5f-g.png';
    const s4 = await store.stageBytes(store.newIntentId(), PNG_BYTES, sha(PNG_BYTES));
    await store.publishStaged(s4, KEY4);
    const retire = store.newJournalEntry({ intentId: store.newIntentId(), kind: 'RETIRE', state: 'RETIRE_COMMIT_AMBIGUOUS', objectKey: KEY4, actorUserId: crypto.randomUUID() });
    await store.writeJournal(retire);
    const inflight = await publishedUpload(store, 'packages/PKG-A/SOAL-4/2b2d4c3e-1f2a-4b5c-8d9e-0a1b2c3d4e5f-g.png');
    store.markIntentActive(inflight.intentId);
    const staleTempId = crypto.randomUUID();
    fs.writeFileSync(path.join(fs.realpathSync.native(root), 'staging', `${staleTempId}.part`), Buffer.from([1]));
    fs.writeFileSync(path.join(fs.realpathSync.native(root), 'staging', 'unrelated.bin'), Buffer.from([1]));

    const facts: Record<string, MediaRegistryFact> = {
      [KEY]: { object_key: KEY, asset_present: true, asset_sha256_hex: sha(PNG_BYTES), asset_size_bytes: PNG_BYTES.length, retired_present: false },
      [KEY2]: { object_key: KEY2, asset_present: false, asset_sha256_hex: null, asset_size_bytes: null, retired_present: false },
      [KEY3]: { object_key: KEY3, asset_present: true, asset_sha256_hex: 'f'.repeat(64), asset_size_bytes: 1, retired_present: false },
      [KEY4]: { object_key: KEY4, asset_present: false, asset_sha256_hex: null, asset_size_bytes: null, retired_present: true },
    };
    const report = await reconcileMediaJournal(store, async (keys) => keys.filter((k) => facts[k]).map((k) => facts[k]!));
    expect(report).toMatchObject({
      resolvedCommitted: 1,
      resolvedNotCommittedQuarantined: 1,
      resolvedRetirementCompleted: 1,
      deferredInFlight: 1,
      staleStagingRemoved: 1,
    });
    expect(report.failures).toEqual([{ intentId: mismatch.intentId, code: 'REGISTRY_DIGEST_MISMATCH' }]);
    expect(fs.existsSync(store.livePath(KEY))).toBe(true);
    expect(fs.existsSync(store.livePath(KEY2))).toBe(false);
    expect(fs.readFileSync(path.join(fs.realpathSync.native(root), 'quarantine', notCommitted.intentId, path.basename(KEY2)))).toEqual(Buffer.from(PNG_BYTES));
    expect(fs.existsSync(store.livePath(KEY3))).toBe(true);
    expect(fs.readFileSync(store.retiredPath(KEY4))).toEqual(Buffer.from(PNG_BYTES));
    expect(fs.existsSync(path.join(fs.realpathSync.native(root), 'staging', 'unrelated.bin'))).toBe(true);
    const remaining = (await store.listJournal()).entries.map((e) => e.intentId).sort();
    expect(remaining).toEqual([mismatch.intentId, inflight.intentId].sort());
    expect(committed.intentId).not.toBe(notCommitted.intentId);

    const graced = await readyStore({ reconcileGraceMs: 3_600_000 });
    await publishedUpload(graced.store, KEY);
    let lookups = 0;
    const deferred = await reconcileMediaJournal(graced.store, async () => {
      lookups += 1;
      return [];
    });
    expect(deferred.deferredWithinGrace).toBe(1);
    expect(lookups).toBe(0);
  });
});

describe('SL5 realtime hub — ordering, dedupe, bounded batches, backpressure, SAS revocation', () => {
  function fakeSink() {
    const chunks: string[] = [];
    let closed = false;
    let writable = true;
    let drain: (() => void) | null = null;
    const sink: SseSink = {
      write: (c) => {
        chunks.push(c);
        return writable;
      },
      end: () => {
        closed = true;
      },
      isClosed: () => closed,
      onDrain: (cb) => {
        drain = cb;
      },
    };
    return {
      sink,
      chunks,
      setWritable: (w: boolean) => {
        writable = w;
      },
      drain: () => drain?.(),
      isClosed: () => closed,
    };
  }
  const authCtx = (sid: string, role = 'SISWA') =>
    ({ session: { sessionId: sid, role, userId: crypto.randomUUID() }, claimContext: {} }) as never;
  const ev = (xid: number, id: number) => ({ id, cursor: `${xid}:${id}`, channel_name: 'c', event_name: 'question_revised', payload: { n: id }, created_at: '2026-11-30T00:00:00Z' });
  const flush = () => new Promise((r) => setTimeout(r, 20));

  it('delivers in cursor order with SSE ids, suppresses duplicates, bounds batches and honours backpressure', async () => {
    const pages: RealtimeFetchResult[] = [
      { events: [ev(10, 5), ev(10, 6)], nextCursor: '10:6', hasMore: true, resyncRequired: false },
      { events: [ev(10, 6), ev(11, 2)], nextCursor: '11:2', hasMore: false, resyncRequired: true },
    ];
    const seen: string[] = [];
    const hub = new RealtimeHub({
      fetcher: async ({ cursor }) => {
        seen.push(cursor);
        return pages.shift() ?? { events: [], nextCursor: cursor, hasMore: false, resyncRequired: false };
      },
      maxBatchesPerWake: 5,
      staffRevalidateMs: 60_000,
      studentRevalidateMs: 60_000,
    });
    const s = fakeSink();
    hub.attach({ authCtx: authCtx('S1'), channel: 'attempt_control:x', cursor: '0:0', sink: s.sink });
    hub.notifyChannel('attempt_control:x');
    await flush();
    const ids = s.chunks.filter((c) => c.startsWith('id: ')).map((c) => c.split('\n')[0]);
    expect(ids).toEqual(['id: 10:5', 'id: 10:6', 'id: 11:2']);
    expect(s.chunks.some((c) => c.startsWith('event: resync'))).toBe(true);
    expect(seen).toEqual(['0:0', '10:6']);
    expect(hub.stats().totalDuplicatesSuppressed).toBe(1);

    s.setWritable(false);
    pages.push({ events: [ev(12, 1), ev(12, 2)], nextCursor: '12:2', hasMore: false, resyncRequired: false });
    hub.notifyChannel('attempt_control:x');
    await flush();
    expect(s.chunks.filter((c) => c.startsWith('id: 12:')).length).toBe(1);
    s.setWritable(true);
    pages.push({ events: [ev(12, 2)], nextCursor: '12:2', hasMore: false, resyncRequired: false });
    s.drain();
    await flush();
    expect(s.chunks.filter((c) => c.startsWith('id: 12:')).length).toBe(2);
    hub.close();
  });

  it('re-polls shortly (bounded) while committed events are held behind an older in-flight transaction', async () => {
    let calls = 0;
    const hub = new RealtimeHub({
      fetcher: async ({ cursor }) => {
        calls += 1;
        if (calls < 3) return { events: [], nextCursor: cursor, hasMore: false, resyncRequired: false, pendingBehindHorizon: true };
        if (calls === 3) return { events: [ev(20, 1)], nextCursor: '20:1', hasMore: false, resyncRequired: false, pendingBehindHorizon: false };
        return { events: [], nextCursor: cursor, hasMore: false, resyncRequired: false, pendingBehindHorizon: false };
      },
      staffRevalidateMs: 60_000,
      studentRevalidateMs: 60_000,
    });
    const s = fakeSink();
    hub.attach({ authCtx: authCtx('S9'), channel: 'attempt_control:y', cursor: '0:0', sink: s.sink });
    hub.notifyChannel('attempt_control:y');
    // 1st fetch held -> retry after 100 ms -> 2nd held -> retry after 200 ms -> 3rd delivers; no NOTIFY needed.
    await new Promise((r) => setTimeout(r, 450));
    expect(s.chunks.filter((c) => c.startsWith('id: 20:1')).length).toBe(1);
    expect(calls).toBe(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(3);
    hub.close();
  });

  it('adopts the server cursor and emits resync when a cursor was not issued by this cluster history', async () => {
    const seen: string[] = [];
    const hub = new RealtimeHub({
      fetcher: async ({ cursor }) => {
        seen.push(cursor);
        if (cursor === '999999:1') return { events: [], nextCursor: '5:5', hasMore: false, resyncRequired: true, cursorReset: true };
        return { events: [ev(6, 1)], nextCursor: '6:1', hasMore: false, resyncRequired: false };
      },
      staffRevalidateMs: 60_000,
      studentRevalidateMs: 60_000,
    });
    const s = fakeSink();
    hub.attach({ authCtx: authCtx('S8'), channel: 'attempt_control:z', cursor: '999999:1', sink: s.sink });
    hub.notifyChannel('attempt_control:z');
    await flush();
    hub.notifyChannel('attempt_control:z');
    await flush();
    expect(seen.slice(0, 2)).toEqual(['999999:1', '5:5']);
    expect(s.chunks.some((c) => c.startsWith('event: resync') && c.includes('CURSOR_NOT_ISSUED_BY_THIS_SERVER'))).toBe(true);
    expect(s.chunks.filter((c) => c.startsWith('id: 6:1')).length).toBe(1);
    hub.close();
  });

  it('closes the stream on session revocation / channel denial and enforces stream capacity limits', async () => {
    let mode: 'revoked' | 'forbidden' = 'revoked';
    const hub = new RealtimeHub({
      fetcher: async () => {
        if (mode === 'revoked') throw new AuthServiceError('SESSION_FENCED_OR_REVOKED', 401, 'x');
        throw Object.assign(new Error('denied'), { code: '42501' });
      },
      maxStreams: 2,
      maxStreamsPerSession: 1,
      staffRevalidateMs: 60_000,
      studentRevalidateMs: 60_000,
    });
    const a = fakeSink();
    hub.attach({ authCtx: authCtx('S1'), channel: 'ch1', cursor: '0:0', sink: a.sink });
    expect(() => hub.assertCapacity('S1')).toThrow(expect.objectContaining({ code: 'REALTIME_SESSION_STREAM_LIMIT', statusCode: 429 }));
    const b = fakeSink();
    hub.attach({ authCtx: authCtx('S2', 'PENGAWAS'), channel: 'ch2', cursor: '0:0', sink: b.sink });
    expect(() => hub.assertCapacity('S3')).toThrow(expect.objectContaining({ code: 'REALTIME_CAPACITY_REACHED', statusCode: 503 }));
    hub.notifyChannel('ch1');
    await flush();
    expect(a.chunks.some((c) => c.startsWith('event: session_revoked'))).toBe(true);
    expect(a.isClosed()).toBe(true);
    mode = 'forbidden';
    hub.notifyChannel('ch2');
    await flush();
    expect(b.chunks.some((c) => c.startsWith('event: forbidden'))).toBe(true);
    expect(hub.stats().streams).toBe(0);
    expect(compareCursors('9:9', '10:1')).toBe(-1);
    expect(compareCursors('18446744073709551:2', '18446744073709551:10')).toBe(-1);
    hub.close();
  });
});

describe('SL5 migration step 29, immutable 28-step SL4 prefix & gateway denial of SL5 RPCs', () => {
  it('pins the accepted 28-step prefix with both digest conventions and verifies step 29 on disk', () => {
    expect(HISTORICAL_SL4_BASELINE_COUNT).toBe(28);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'SQL_STRING_AGG')).toBe(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL);
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 28, 'PSQL_TERMINAL_NEWLINE')).toBe(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL);
    expect(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL).toBe('5633b9b715a2636563a71cf680cc68a49654cf568b1025246c99dfffa4d61771');
    expect(SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL).toBe('c05a8e148c760c5efd22319506960cdf43e9b9f6bc973ea154bfd9de0e3c5346');
    assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === 0 ? { ...m, sha256: '0'.repeat(64) } : m));
    expect(() => assertSl4BaselinePinned(tampered)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    // Superseded exact-length pin (SL5 F30–F33 appends step 30); step 29 itself stays byte-pinned below.
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(29);
    const step29 = APPROVED_MIGRATION_MANIFEST[28]!;
    expect(step29.sha256).toBe('31b0d261a271a896ce5ca00fee28d99ad76018a82574d9b0b30872fc44dfa571');
    expect(step29.byteSize).toBe(87495);
    expect(step29).toMatchObject({ seqNo: 29, sourceCategory: 'STANDALONE_POST_HARDENING', executionRole: 'mas_migrator' });
    const buf = fs.readFileSync(path.join(repoRoot, step29.relativePath));
    expect(buf.length).toBe(step29.byteSize);
    expect(sha(buf)).toBe(step29.sha256);
  });

  it('0009 is append-only safe and every SL5 RPC is executable only by `authenticated`, never via the generic gateway', () => {
    const sql = fs.readFileSync(path.join(repoRoot, APPROVED_MIGRATION_MANIFEST[28]!.relativePath), 'utf8');
    expect(sql.includes('\r')).toBe(false);
    expect(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql)).toBe(false);
    expect(/FORCE ROW LEVEL SECURITY/i.test(sql)).toBe(false);
    expect(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+auth\./i.test(sql)).toBe(false);
    expect((sql.match(/\$\$/g) ?? []).length % 2).toBe(0);
    const rpcs = [...sql.matchAll(/CREATE OR REPLACE FUNCTION public\.(rpc_sl5_[a-z0-9_]+)\(/g)].map((m) => m[1]!);
    expect(rpcs.length).toBeGreaterThanOrEqual(13);
    for (const name of new Set(rpcs)) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;`));
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\) TO authenticated;`));
      expect(DENIED_RPCS[name], name).toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(RPC_REGISTRY, name)).toBe(false);
    }
    for (const internal of [...sql.matchAll(/CREATE OR REPLACE FUNCTION public\.((?:_sl5|trg_fn_sl5)[a-z0-9_]*)\(/g)].map((m) => m[1]!)) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${internal}\\([^)]*\\)\\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;`));
    }
    for (const tbl of ['exam_media_asset_retirements', 'question_revisions', 'question_revision_notices', 'question_revision_answer_reviews']) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${tbl}\\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;`));
    }
    expect(sql).toContain("btrim(COALESCE(m.mapel, '')) NOT IN ('', '*')");
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS tx_xid8 xid8 NOT NULL DEFAULT pg_current_xact_id()');
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.sl5_lcr_write_grants\s+FROM PUBLIC, anon, authenticated, mas_app_runtime, mas_maintenance;/);
    expect(sql).not.toContain('ML409');
    expect(sql).toContain("'cursor_reset', TRUE");
    expect(sql).toContain('FOR KEY SHARE');
    expect(sql).toContain('CREATE TRIGGER trg_sl5_lcr_preserve_key_only_updated_at');
    expect('trg_questions_updated_at' < 'trg_sl5_lcr_preserve_key_only_updated_at').toBe(true);
  });

  it('re-states the historical active-exam Bank Soal lock byte-faithfully, adding ONLY the transaction-scoped LCR capability', () => {
    const sql = fs.readFileSync(path.join(repoRoot, APPROVED_MIGRATION_MANIFEST[28]!.relativePath), 'utf8');
    const hist = fs.readFileSync(path.join(repoRoot, 'migrations/20261121220000_phase5b2a-admin-security-hardening.sql'), 'utf8');
    const grab = (src: string) => {
      const start = src.indexOf('CREATE OR REPLACE FUNCTION public.trg_fn_guard_questions()');
      const end = src.indexOf('$$;', src.indexOf('AS $$', start) + 5);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return src.slice(start, end + 3);
    };
    const restated = grab(sql);
    const lcrBlock = /\n {11}-- SL5 LCR:[\s\S]*?\n {11}\)\n(?= {8}THEN\n)/;
    expect(lcrBlock.test(restated)).toBe(true);
    const normalized = restated
      .replace(lcrBlock, '\n')
      .replace("        IF ((TG_OP IN ('UPDATE', 'DELETE') AND EXISTS (", "        IF (TG_OP IN ('UPDATE', 'DELETE') AND EXISTS (")
      .replace(/ {12}\)\)\)\n {8}THEN/, '            ))\n        THEN');
    expect(normalized).toBe(grab(hist));
    expect(restated).toContain('WHERE g.tx_xid8 = pg_current_xact_id_if_assigned()');
    // The capability is granted only around the single in-place LCR content UPDATE and removed right after it.
    const commit = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.rpc_sl5_lcr_commit_question_revision('));
    const iGrant = commit.indexOf('INSERT INTO public.sl5_lcr_write_grants');
    const iUpdate = commit.indexOf('UPDATE public.questions');
    const iRevoke = commit.indexOf('DELETE FROM public.sl5_lcr_write_grants');
    expect(iGrant).toBeGreaterThan(0);
    expect(iUpdate).toBeGreaterThan(iGrant);
    expect(iRevoke).toBeGreaterThan(iUpdate);
    expect((sql.match(/INSERT INTO public\.sl5_lcr_write_grants/g) ?? []).length).toBe(1);
  });
});

describe('SL5 configuration & fail-closed HTTP surface (no database required)', () => {
  const baseEnv = {
    NODE_ENV: 'test',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'Unit-Test-Runtime-Password-9f3a',
  };
  const poisonPool = {
    connect: async () => {
      throw new Error('DATABASE_MUST_NOT_BE_TOUCHED');
    },
  };

  it('keeps the packed SL5 delivery contract (media/realtime/LCR) identical to the implemented constants', () => {
    const c = JSON.parse(fs.readFileSync(path.join(serverRoot, 'contracts/sl5-media-and-realtime-delivery-contract.json'), 'utf8'));
    expect(c.nginxInstalledInSl5).toBe(false);
    expect(c.media.guardPath).toBe(MEDIA_GUARD_PATH);
    expect(c.media.uploadBodyLimitBytes).toBe(MEDIA_UPLOAD_BODY_LIMIT_BYTES);
    expect(c.media.maxImageBytes).toBe(SL5_MEDIA_CLIENT_CONTRACT.maxImageBytes);
    expect(c.media.acx.upload).toEqual(SL5_MEDIA_CLIENT_CONTRACT.uploadRequires);
    expect(c.media.acx.retire).toEqual(SL5_MEDIA_CLIENT_CONTRACT.retireRequires);
    expect(c.media.cf05.ambiguousCommitErrorCode).toBe(SL5_MEDIA_CLIENT_CONTRACT.ambiguousCommitErrorCode);
    expect(c.media.positiveAuthorizationCacheSeconds).toBe(0);
    expect(c.realtime.ssePath).toBe(REALTIME_STREAM_PATH);
    expect(c.lcr.revisePath).toBe(SL5_LCR_CLIENT_CONTRACT.revisePath);
    expect(c.lcr.reviseRequires).toEqual(SL5_LCR_CLIENT_CONTRACT.reviseRequires);
    expect(c.lcr.studentEvent).toBe(SL5_LCR_CLIENT_CONTRACT.studentEvent);
    expect(c.lcr.staffEvent).toBe(SL5_LCR_CLIENT_CONTRACT.staffEvent);
    const cfg = validateEnv({ ...baseEnv, MAS_MEDIA_ROOT: path.resolve(os.tmpdir(), 'mas-media-contract') });
    expect(cfg.media?.xAccelPrefix).toBe(c.media.xAccelInternalPrefixDefault);
    expect(cfg.realtime?.maxStreams).toBe(c.realtime.maxStreams);
    const hub = new RealtimeHub({ fetcher: async () => ({ events: [], nextCursor: '0:0', hasMore: false, resyncRequired: false }) });
    expect(hub.maxStreams).toBe(c.realtime.maxStreams);
    expect(hub.maxStreamsPerSession).toBe(c.realtime.maxStreamsPerSession);
    hub.close();
  });

  it('accepts per-option LCR semantics declarations (zod v4 partial record) and rejects unknown letters/values/fields', () => {
    const base = { paket_id: 'PKG-A', id_soal: 'SOAL-1', expected_content_sha256: 'a'.repeat(64), changes: { opsi_b: 'x' } };
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse({ ...base, option_semantics: { B: 'MEANING_CHANGED' } }).success).toBe(true);
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse({ ...base, option_semantics: {} }).success).toBe(true);
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse(base).success).toBe(true);
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse({ ...base, option_semantics: { F: 'MEANING_CHANGED' } }).success).toBe(false);
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse({ ...base, option_semantics: { B: 'REMAPPED' } }).success).toBe(false);
    expect(LCR_PREVIEW_BODY_SCHEMA.safeParse({ ...base, changes: { jenis_soal: 'PG' } }).success).toBe(false);
    const revise = { ...base, option_semantics: { B: 'TEXT_CORRECTED_SAME_MEANING', D: 'MEANING_CHANGED' }, reason: 'Salah ketik opsi' };
    expect(LCR_REVISE_BODY_SCHEMA.safeParse(revise).success).toBe(true);
    expect(LCR_REVISE_BODY_SCHEMA.safeParse({ ...revise, reason: 'x' }).success).toBe(false);
    expect(LCR_REVISE_BODY_SCHEMA.safeParse({ ...revise, poin: 5 }).success).toBe(false);
    const appTxt = fs.readFileSync(path.join(serverRoot, 'src/app.ts'), 'utf8');
    expect(appTxt).toMatch(/addHook\('preClose', async \(\) => \{\n\s+realtimeHub\.close\(\);/);
  });

  it('validates media configuration fail-closed (absolute root, internal X-Accel prefix, production delivery)', () => {
    expect(validateEnv(baseEnv).media).toBeUndefined();
    expect(() => validateEnv({ ...baseEnv, MAS_MEDIA_ROOT: 'relative/media' })).toThrow(EnvValidationError);
    expect(() => validateEnv({ ...baseEnv, MAS_MEDIA_ROOT: path.resolve(os.tmpdir(), 'x'), MAS_MEDIA_XACCEL_PREFIX: '/public/' })).toThrow(EnvValidationError);
    const cfg = validateEnv({ ...baseEnv, MAS_MEDIA_ROOT: path.resolve(os.tmpdir(), 'mas-media') });
    expect(cfg.media).toMatchObject({ delivery: 'node-stream', xAccelPrefix: '/_mas_internal_media/exam-media/', maxConcurrentUploads: 2 });
  });

  it('rejects invalid keys (403), fails closed without storage (503) and requires Bearer auth for every SL5 route', async () => {
    const app = buildApp({ config: validateEnv(baseEnv), pool: poisonPool as never, logger: false, realtime: { notifications: false } });
    try {
      const bad = await app.inject({ method: 'GET', url: '/functions/exam-media-guard?key=packages/../x.png' });
      expect(bad.statusCode).toBe(403);
      const disabled = await app.inject({ method: 'GET', url: `/functions/exam-media-guard?key=${encodeURIComponent(KEY)}` });
      expect(disabled.statusCode).toBe(503);
      expect(disabled.json().error).toBe('MEDIA_STORAGE_DISABLED_FAIL_CLOSED');
      for (const [method, url] of [
        ['POST', '/functions/exam-media-guard'],
        ['DELETE', `/functions/exam-media-guard?key=${encodeURIComponent(KEY)}`],
        ['GET', '/api/realtime/stream?channel=attempt_control:0f8fad5b-d9cb-469f-a165-70867728950e'],
        ['GET', '/api/lcr/questions/state?paket_id=P&id_soal=S'],
        ['POST', '/api/lcr/questions/revise'],
        ['POST', '/api/media/reconcile'],
      ] as const) {
        const res = await app.inject(method === 'GET' || method === 'DELETE' ? { method, url } : { method, url, payload: {} });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
      }
      const rpc = await app.inject({ method: 'POST', url: '/api/database/rpc/rpc_sl5_lcr_commit_question_revision', payload: {} });
      expect([401, 403, 404]).toContain(rpc.statusCode);
    } finally {
      await app.close();
    }
  });
});
