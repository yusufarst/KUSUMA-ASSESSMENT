import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { parseExamMediaKey, type ExamMediaMimeType, type ParsedExamMediaKey } from './objectKey.js';

/**
 * SL5 school-local private media store (CF-05 / CF-06).
 *
 * Layout under the private root (0750, owned by the service account, never web-served directly):
 *   objects/exam-media/<object_key>   live objects (identity mapping of the historical storage key, CF-06)
 *   staging/<intentId>.part           exclusively-created temporary uploads owned by exactly one intent
 *   journal/<intentId>.json           durable CF-05 intent journal (atomic temp+fsync+rename)
 *   quarantine/<intentId>/...         unreferenced published objects moved aside (NEVER deleted automatically)
 *   retired/exam-media/<object_key>   bytes of retired (unregistered) assets, retained for restore/audit
 *
 * Invariants:
 *   - A published object is never unlinked by the application. The only deletions ever performed are of
 *     `staging/<uuid>.part` files that belong to a verified owned intent (or are provably abandoned temp files).
 *   - A lost/ambiguous database commit never triggers removal: the journal keeps the intent until reconciliation
 *     proves the database outcome.
 */

export class MediaStoreError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'MediaStoreError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type MediaJournalKind = 'UPLOAD' | 'RETIRE';
export type MediaJournalState =
  | 'UPLOAD_PUBLISH_PENDING_COMMIT'
  | 'UPLOAD_COMMIT_AMBIGUOUS'
  | 'UPLOAD_ROLLBACK_QUARANTINE_FAILED'
  | 'RETIRE_PENDING_COMMIT'
  | 'RETIRE_COMMIT_AMBIGUOUS'
  | 'RETIRE_MOVE_FAILED';

export interface MediaJournalEntry {
  version: 1;
  intentId: string;
  kind: MediaJournalKind;
  state: MediaJournalState;
  objectKey: string;
  sha256Hex: string | null;
  sizeBytes: number | null;
  mimeType: string | null;
  actorUserId: string;
  createdAt: string;
  updatedAt: string;
  lastErrorCode: string | null;
}

export interface StagedUpload {
  intentId: string;
  tempPath: string;
  sizeBytes: number;
  sha256Hex: string;
}

/** Narrow, injectable filesystem surface (used for deterministic failure injection in tests). */
export interface MediaFsOps {
  mkdir: (p: string, opts: { recursive: true; mode: number }) => Promise<unknown>;
  lstat: (p: string) => Promise<fs.Stats>;
  realpath: (p: string) => Promise<string>;
  readdir: (p: string) => Promise<string[]>;
  readFile: (p: string) => Promise<Buffer>;
  writeFileExclusiveDurable: (p: string, data: Uint8Array, mode: number) => Promise<void>;
  link: (existing: string, target: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  unlink: (p: string) => Promise<void>;
  fsyncDir: (p: string) => Promise<void>;
  statfsFreeBytes: (p: string) => Promise<number>;
  openReadNoFollow: (p: string) => Promise<fsp.FileHandle>;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const IS_POSIX = process.platform !== 'win32';
const INTENT_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const defaultMediaFsOps: MediaFsOps = {
  mkdir: (p, opts) => fsp.mkdir(p, opts),
  lstat: (p) => fsp.lstat(p),
  realpath: (p) => fsp.realpath(p),
  readdir: (p) => fsp.readdir(p),
  readFile: (p) => fsp.readFile(p),
  writeFileExclusiveDurable: async (p, data, mode) => {
    const fh = await fsp.open(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
    let primary: unknown;
    try {
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await fh.write(data, offset, data.length - offset);
        if (bytesWritten <= 0) throw new Error('SHORT_WRITE');
        offset += bytesWritten;
      }
      await fh.sync();
    } catch (err) {
      primary = err;
    }
    try {
      await fh.close();
    } catch (closeErr) {
      if (primary === undefined) primary = closeErr;
    }
    if (primary !== undefined) throw primary;
  },
  link: (a, b) => fsp.link(a, b),
  rename: (a, b) => fsp.rename(a, b),
  unlink: (p) => fsp.unlink(p),
  fsyncDir: async (p) => {
    if (!IS_POSIX) return;
    const fh = await fsp.open(p, fs.constants.O_RDONLY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
  statfsFreeBytes: async (p) => {
    const st = await fsp.statfs(p);
    return Number(st.bavail) * Number(st.bsize);
  },
  openReadNoFollow: (p) => fsp.open(p, fs.constants.O_RDONLY | O_NOFOLLOW),
};

export interface LocalMediaStoreOptions {
  rootDir: string;
  /** Minimum free bytes that must remain after an upload (storage-exhaustion guard). */
  minFreeBytes?: number;
  /** Bounded upload concurrency (backpressure). */
  maxConcurrentUploads?: number;
  /** Reconciliation never touches intents younger than this (in-flight protection). */
  reconcileGraceMs?: number;
  fsOps?: Partial<MediaFsOps>;
  nowFn?: () => number;
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT');
}

function isEexist(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'EEXIST');
}

export function safeErrorCode(err: unknown): string {
  if (err instanceof MediaStoreError) return err.code;
  if (err && typeof err === 'object') {
    const c = (err as { code?: unknown }).code;
    if (typeof c === 'string' && /^[A-Z0-9_]{2,64}$/.test(c)) return c;
  }
  return 'UNEXPECTED_ERROR';
}

export class LocalMediaStore {
  readonly rootDir: string;
  readonly minFreeBytes: number;
  readonly maxConcurrentUploads: number;
  readonly reconcileGraceMs: number;
  private readonly ops: MediaFsOps;
  private readonly nowFn: () => number;
  private realRoot: string | null = null;
  private initPromise: Promise<void> | null = null;
  private activeUploads = 0;
  private readonly activeIntents = new Set<string>();

  constructor(options: LocalMediaStoreOptions) {
    if (!path.isAbsolute(options.rootDir)) {
      throw new MediaStoreError('MEDIA_ROOT_INVALID', 500, 'MAS_MEDIA_ROOT wajib berupa path absolut.');
    }
    const normalized = path.resolve(options.rootDir);
    if (normalized === path.parse(normalized).root) {
      throw new MediaStoreError('MEDIA_ROOT_INVALID', 500, 'MAS_MEDIA_ROOT tidak boleh root filesystem.');
    }
    this.rootDir = normalized;
    this.minFreeBytes = Math.max(0, Math.floor(options.minFreeBytes ?? 512 * 1024 * 1024));
    this.maxConcurrentUploads = Math.max(1, Math.min(16, Math.floor(options.maxConcurrentUploads ?? 2)));
    this.reconcileGraceMs = Math.max(0, Math.floor(options.reconcileGraceMs ?? 10 * 60 * 1000));
    this.ops = { ...defaultMediaFsOps, ...(options.fsOps ?? {}) };
    this.nowFn = options.nowFn ?? Date.now;
  }

  // ------------------------------------------------------------------ layout & containment

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initOnce().catch((err: unknown) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  private async initOnce(): Promise<void> {
    let st: fs.Stats;
    try {
      st = await this.ops.lstat(this.rootDir);
    } catch (err) {
      throw new MediaStoreError(
        'MEDIA_ROOT_UNAVAILABLE',
        503,
        `Direktori media privat tidak tersedia (${safeErrorCode(err)}).`
      );
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new MediaStoreError('MEDIA_ROOT_UNSAFE', 503, 'Direktori media privat harus direktori nyata (bukan symlink).');
    }
    if (IS_POSIX) {
      if ((st.mode & 0o002) !== 0) {
        throw new MediaStoreError('MEDIA_ROOT_UNSAFE', 503, 'Direktori media privat tidak boleh world-writable.');
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new MediaStoreError('MEDIA_ROOT_UNSAFE', 503, 'Direktori media privat harus dimiliki akun layanan MAS V4.');
      }
    }
    const realRoot = await this.ops.realpath(this.rootDir);
    for (const sub of ['objects/exam-media', 'staging', 'journal', 'quarantine', 'retired/exam-media']) {
      const abs = path.join(realRoot, ...sub.split('/'));
      await this.ops.mkdir(abs, { recursive: true, mode: 0o750 });
      const subSt = await this.ops.lstat(abs);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) {
        throw new MediaStoreError('MEDIA_ROOT_UNSAFE', 503, `Subdirektori media ${sub} tidak aman.`);
      }
      const subReal = await this.ops.realpath(abs);
      this.assertInside(realRoot, subReal);
    }
    this.realRoot = realRoot;
  }

  private root(): string {
    if (!this.realRoot) {
      throw new MediaStoreError('MEDIA_STORE_NOT_READY', 503, 'Penyimpanan media belum siap.');
    }
    return this.realRoot;
  }

  private assertInside(parent: string, child: string): void {
    const rel = path.relative(parent, child);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).includes('..')) {
      throw new MediaStoreError('MEDIA_PATH_ESCAPE', 403, 'Path media berada di luar akar penyimpanan privat.');
    }
  }

  private parseKeyOrThrow(objectKey: string): ParsedExamMediaKey {
    const parsed = parseExamMediaKey(objectKey);
    if (!parsed) {
      throw new MediaStoreError('INVALID_KEY', 400, 'Key objek media tidak valid.');
    }
    return parsed;
  }

  livePath(objectKey: string): string {
    const parsed = this.parseKeyOrThrow(objectKey);
    const base = path.join(this.root(), 'objects', 'exam-media');
    const abs = path.join(base, ...parsed.segments);
    this.assertInside(base, abs);
    return abs;
  }

  retiredPath(objectKey: string): string {
    const parsed = this.parseKeyOrThrow(objectKey);
    const base = path.join(this.root(), 'retired', 'exam-media');
    const abs = path.join(base, ...parsed.segments);
    this.assertInside(base, abs);
    return abs;
  }

  private stagingPath(intentId: string): string {
    if (!INTENT_ID_REGEX.test(intentId)) {
      throw new MediaStoreError('INVALID_INTENT', 500, 'ID intent media tidak valid.');
    }
    return path.join(this.root(), 'staging', `${intentId}.part`);
  }

  private journalPath(intentId: string): string {
    if (!INTENT_ID_REGEX.test(intentId)) {
      throw new MediaStoreError('INVALID_INTENT', 500, 'ID intent media tidak valid.');
    }
    return path.join(this.root(), 'journal', `${intentId}.json`);
  }

  /** Nginx internal URI for X-Accel-Redirect (internal-only location, safe 1:1 key mapping). */
  xAccelUri(objectKey: string, prefix: string): string {
    const parsed = this.parseKeyOrThrow(objectKey);
    return `${prefix}${parsed.segments.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  /**
   * Verifies the live object before serving: regular file, not a symlink, canonical path inside the live root, and
   * exact registered size. Returns the verified size.
   */
  async verifyLiveObject(objectKey: string, expectedSize: number): Promise<number> {
    const abs = this.livePath(objectKey);
    let st: fs.Stats;
    try {
      st = await this.ops.lstat(abs);
    } catch (err) {
      if (isEnoent(err)) throw new MediaStoreError('NOT_FOUND', 404, 'Media soal tidak ditemukan.');
      throw new MediaStoreError('MEDIA_UPSTREAM_BUSY', 503, 'Penyimpanan media sementara tidak dapat dibaca.');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new MediaStoreError('MEDIA_OBJECT_UNSAFE', 404, 'Media soal tidak ditemukan.');
    }
    const real = await this.ops.realpath(abs);
    this.assertInside(path.join(this.root(), 'objects', 'exam-media'), real);
    if (st.size !== expectedSize) {
      throw new MediaStoreError('MEDIA_OBJECT_INTEGRITY_MISMATCH', 404, 'Media soal tidak ditemukan.');
    }
    return st.size;
  }

  /** Streams a verified live object without buffering it in application memory. */
  async openLiveObjectStream(objectKey: string, expectedSize: number): Promise<{ stream: Readable; size: number }> {
    const size = await this.verifyLiveObject(objectKey, expectedSize);
    const fh = await this.ops.openReadNoFollow(this.livePath(objectKey));
    const st = await fh.stat();
    if (!st.isFile() || st.size !== size) {
      await fh.close();
      throw new MediaStoreError('MEDIA_OBJECT_INTEGRITY_MISMATCH', 404, 'Media soal tidak ditemukan.');
    }
    const stream = fh.createReadStream({ start: 0, end: Math.max(0, size - 1), autoClose: true });
    return { stream, size };
  }

  async liveObjectExists(objectKey: string): Promise<boolean> {
    try {
      const st = await this.ops.lstat(this.livePath(objectKey));
      return st.isFile() && !st.isSymbolicLink();
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  // ------------------------------------------------------------------ upload lifecycle

  /** Bounded upload concurrency (backpressure, 503 Retry-After instead of unbounded queuing). */
  acquireUploadSlot(): () => void {
    if (this.activeUploads >= this.maxConcurrentUploads) {
      throw new MediaStoreError('MEDIA_UPLOAD_BUSY', 503, 'Server media sedang memproses unggahan lain. Coba lagi sebentar.');
    }
    this.activeUploads += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.activeUploads = Math.max(0, this.activeUploads - 1);
      }
    };
  }

  newIntentId(): string {
    return crypto.randomUUID();
  }

  markIntentActive(intentId: string): void {
    this.activeIntents.add(intentId);
  }

  markIntentInactive(intentId: string): void {
    this.activeIntents.delete(intentId);
  }

  isIntentActive(intentId: string): boolean {
    return this.activeIntents.has(intentId);
  }

  async assertCapacity(incomingBytes: number): Promise<void> {
    let free: number;
    try {
      free = await this.ops.statfsFreeBytes(this.root());
    } catch {
      throw new MediaStoreError('MEDIA_UPSTREAM_BUSY', 503, 'Kapasitas penyimpanan media tidak dapat diverifikasi.');
    }
    if (!Number.isFinite(free) || free - incomingBytes < this.minFreeBytes) {
      throw new MediaStoreError('MEDIA_STORAGE_FULL', 507, 'Ruang penyimpanan media server tidak mencukupi.');
    }
  }

  /** Writes the bytes to an exclusively created, fsync'ed staging file owned by `intentId`. */
  async stageBytes(intentId: string, bytes: Uint8Array, sha256Hex: string): Promise<StagedUpload> {
    await this.assertCapacity(bytes.length);
    const tempPath = this.stagingPath(intentId);
    try {
      await this.ops.writeFileExclusiveDurable(tempPath, bytes, 0o640);
    } catch (err) {
      // Precisely scoped cleanup of the partially written file that THIS intent created exclusively.
      const cleanupErr = await this.unlinkOwnedTemp(tempPath);
      const code = safeErrorCode(err);
      const full = code === 'ENOSPC' || code === 'EDQUOT';
      throw new MediaStoreError(
        full ? 'MEDIA_STORAGE_FULL' : 'MEDIA_STAGING_FAILED',
        full ? 507 : 503,
        `${full ? 'Ruang penyimpanan media server tidak mencukupi.' : 'Gagal menulis berkas sementara media.'}${
          cleanupErr ? ` (pembersihan berkas sementara gagal: ${cleanupErr})` : ''
        }`
      );
    }
    return { intentId, tempPath, sizeBytes: bytes.length, sha256Hex };
  }

  /** Removes the owned staging file; returns a sanitized error code when cleanup itself failed (never thrown). */
  async discardStaged(staged: StagedUpload): Promise<string | null> {
    return this.unlinkOwnedTemp(this.stagingPath(staged.intentId));
  }

  private async unlinkOwnedTemp(tempPath: string): Promise<string | null> {
    const base = path.join(this.root(), 'staging');
    this.assertInside(base, tempPath);
    if (!/^[0-9a-f-]{36}\.part$/.test(path.basename(tempPath))) {
      return 'TEMP_NAME_REJECTED';
    }
    try {
      await this.ops.unlink(tempPath);
      return null;
    } catch (err) {
      if (isEnoent(err)) return null;
      return safeErrorCode(err);
    }
  }

  /**
   * Atomically publishes the staged file at its final key path with no-clobber semantics (`link` fails with EEXIST),
   * fsyncs the parent directory, then removes the owned staging name. Returns a cleanup warning code if the staging
   * name could not be removed (the reconciler later removes such verified owned leftovers).
   */
  async publishStaged(staged: StagedUpload, objectKey: string): Promise<{ stagingCleanupErrorCode: string | null }> {
    const finalPath = this.livePath(objectKey);
    const parent = path.dirname(finalPath);
    await this.ops.mkdir(parent, { recursive: true, mode: 0o750 });
    const parentReal = await this.ops.realpath(parent);
    this.assertInside(path.join(this.root(), 'objects', 'exam-media'), path.join(parentReal, 'x'));
    try {
      await this.ops.link(staged.tempPath, finalPath);
    } catch (err) {
      if (isEexist(err)) {
        throw new MediaStoreError('MEDIA_OBJECT_KEY_COLLISION', 409, 'Key objek media sudah ada; unggahan ditolak tanpa menimpa.');
      }
      throw new MediaStoreError('MEDIA_PUBLISH_FAILED', 503, `Gagal mempublikasikan media (${safeErrorCode(err)}).`);
    }
    await this.ops.fsyncDir(parent);
    const cleanup = await this.unlinkOwnedTemp(staged.tempPath);
    return { stagingCleanupErrorCode: cleanup };
  }

  /**
   * Moves an unreferenced published object aside (never deletes it). Used only when the database outcome is
   * definitively "not committed" (or proven absent by reconciliation).
   */
  async quarantineLiveObject(objectKey: string, intentId: string, reason: string): Promise<'QUARANTINED' | 'ALREADY_ABSENT'> {
    const live = this.livePath(objectKey);
    const qDir = path.join(this.root(), 'quarantine', intentId);
    this.assertInside(path.join(this.root(), 'quarantine'), qDir);
    const parsed = this.parseKeyOrThrow(objectKey);
    const target = path.join(qDir, parsed.fileName);
    try {
      await this.ops.lstat(live);
    } catch (err) {
      if (isEnoent(err)) return 'ALREADY_ABSENT';
      throw err;
    }
    await this.ops.mkdir(qDir, { recursive: true, mode: 0o750 });
    const record = Buffer.from(
      `${JSON.stringify({ objectKey, intentId, reason, quarantinedAt: new Date(this.nowFn()).toISOString() }, null, 2)}\n`,
      'utf8'
    );
    const recordPath = path.join(qDir, 'record.json');
    try {
      await this.ops.writeFileExclusiveDurable(recordPath, record, 0o640);
    } catch (err) {
      if (!isEexist(err)) throw err;
    }
    await this.ops.rename(live, target);
    await this.ops.fsyncDir(path.dirname(live));
    await this.ops.fsyncDir(qDir);
    return 'QUARANTINED';
  }

  /** Relocates a retired object's bytes to the retained area (no overwrite, no deletion). */
  async moveLiveToRetired(objectKey: string): Promise<'MOVED' | 'ALREADY_RETIRED' | 'ABSENT'> {
    const live = this.livePath(objectKey);
    const retired = this.retiredPath(objectKey);
    let liveExists = true;
    try {
      await this.ops.lstat(live);
    } catch (err) {
      if (!isEnoent(err)) throw err;
      liveExists = false;
    }
    let retiredExists = true;
    try {
      await this.ops.lstat(retired);
    } catch (err) {
      if (!isEnoent(err)) throw err;
      retiredExists = false;
    }
    if (!liveExists) return retiredExists ? 'ALREADY_RETIRED' : 'ABSENT';
    if (retiredExists) {
      throw new MediaStoreError('MEDIA_RETIRE_COLLISION', 409, 'Salinan media pensiun sudah ada; pemindahan ditolak tanpa menimpa.');
    }
    await this.ops.mkdir(path.dirname(retired), { recursive: true, mode: 0o750 });
    // Same filesystem: rename is atomic (no window where the bytes exist nowhere or twice).
    await this.ops.rename(live, retired);
    await this.ops.fsyncDir(path.dirname(retired));
    await this.ops.fsyncDir(path.dirname(live));
    return 'MOVED';
  }

  // ------------------------------------------------------------------ durable journal

  async writeJournal(entry: MediaJournalEntry): Promise<void> {
    const finalPath = this.journalPath(entry.intentId);
    const tmpPath = `${finalPath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    const data = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
    await this.ops.writeFileExclusiveDurable(tmpPath, data, 0o640);
    try {
      await this.ops.rename(tmpPath, finalPath);
    } catch (err) {
      // The temp journal name is owned by this call; a failed cleanup is surfaced on the rethrown primary error.
      let cleanupCode: string | null = null;
      try {
        await this.ops.unlink(tmpPath);
      } catch (cleanupErr) {
        cleanupCode = isEnoent(cleanupErr) ? null : safeErrorCode(cleanupErr);
      }
      throw new MediaStoreError(
        'MEDIA_JOURNAL_WRITE_FAILED',
        503,
        `Jurnal media gagal ditulis (${safeErrorCode(err)})${cleanupCode ? `; pembersihan sementara gagal (${cleanupCode})` : ''}.`
      );
    }
    await this.ops.fsyncDir(path.dirname(finalPath));
  }

  async updateJournalState(entry: MediaJournalEntry, state: MediaJournalState, lastErrorCode: string | null): Promise<MediaJournalEntry> {
    const next: MediaJournalEntry = {
      ...entry,
      state,
      lastErrorCode,
      updatedAt: new Date(this.nowFn()).toISOString(),
    };
    await this.writeJournal(next);
    return next;
  }

  async removeJournal(intentId: string): Promise<void> {
    try {
      await this.ops.unlink(this.journalPath(intentId));
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    await this.ops.fsyncDir(path.join(this.root(), 'journal'));
  }

  newJournalEntry(args: {
    intentId: string;
    kind: MediaJournalKind;
    state: MediaJournalState;
    objectKey: string;
    sha256Hex?: string | null;
    sizeBytes?: number | null;
    mimeType?: ExamMediaMimeType | string | null;
    actorUserId: string;
  }): MediaJournalEntry {
    const now = new Date(this.nowFn()).toISOString();
    return {
      version: 1,
      intentId: args.intentId,
      kind: args.kind,
      state: args.state,
      objectKey: args.objectKey,
      sha256Hex: args.sha256Hex ?? null,
      sizeBytes: args.sizeBytes ?? null,
      mimeType: args.mimeType ?? null,
      actorUserId: args.actorUserId,
      createdAt: now,
      updatedAt: now,
      lastErrorCode: null,
    };
  }

  /** Reads journal entries (bounded). Corrupt entries are reported, never deleted. */
  async listJournal(maxEntries = 1000): Promise<{ entries: MediaJournalEntry[]; corrupt: string[] }> {
    const dir = path.join(this.root(), 'journal');
    const names = (await this.ops.readdir(dir)).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n)).sort();
    const entries: MediaJournalEntry[] = [];
    const corrupt: string[] = [];
    for (const name of names.slice(0, Math.max(1, maxEntries))) {
      try {
        const parsed = JSON.parse((await this.ops.readFile(path.join(dir, name))).toString('utf8')) as MediaJournalEntry;
        if (
          parsed &&
          parsed.version === 1 &&
          INTENT_ID_REGEX.test(parsed.intentId) &&
          `${parsed.intentId}.json` === name &&
          (parsed.kind === 'UPLOAD' || parsed.kind === 'RETIRE') &&
          parseExamMediaKey(parsed.objectKey)
        ) {
          entries.push(parsed);
        } else {
          corrupt.push(name);
        }
      } catch {
        corrupt.push(name);
      }
    }
    return { entries, corrupt };
  }

  /** Abandoned staging files (owned temp artifacts) older than the grace window and not referenced by any intent. */
  async listStaleStagingFiles(referencedIntentIds: ReadonlySet<string>): Promise<string[]> {
    const dir = path.join(this.root(), 'staging');
    const out: string[] = [];
    for (const name of await this.ops.readdir(dir)) {
      const m = /^([0-9a-f-]{36})\.part$/.exec(name);
      if (!m) continue;
      const intentId = m[1]!;
      if (referencedIntentIds.has(intentId) || this.activeIntents.has(intentId)) continue;
      try {
        const st = await this.ops.lstat(path.join(dir, name));
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (this.nowFn() - st.mtimeMs >= this.reconcileGraceMs) out.push(intentId);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    }
    return out;
  }

  async removeStaleStagingFile(intentId: string): Promise<string | null> {
    return this.unlinkOwnedTemp(this.stagingPath(intentId));
  }

  async freeBytes(): Promise<number | null> {
    try {
      return await this.ops.statfsFreeBytes(this.root());
    } catch {
      return null;
    }
  }

  stats(): { activeUploads: number; maxConcurrentUploads: number; activeIntents: number; ready: boolean } {
    return {
      activeUploads: this.activeUploads,
      maxConcurrentUploads: this.maxConcurrentUploads,
      activeIntents: this.activeIntents.size,
      ready: this.realRoot !== null,
    };
  }

  nowMs(): number {
    return this.nowFn();
  }
}
