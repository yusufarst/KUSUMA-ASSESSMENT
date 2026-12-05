import type { LiveExamQuestion, QuestionType, StudentAnswerValue } from '@/types/domain';

const DB_NAME = 'mas_v4_exam_db';
const DB_VERSION = 2;
const STORE_META = 'attempt_meta';
const STORE_NONCES = 'continuity_nonces';
const STORE_ANSWERS = 'answer_records';
const STORE_QUESTIONS = 'attempt_questions';
const BROADCAST_CHANNEL_NAME = 'mas_v4_exam_sync';

export type AnswerSyncState = 'LOCAL_SAVED' | 'SYNCING' | 'SERVER_CONFIRMED' | 'SYNC_DELAYED';
export type StorageHealthStatus = 'INDEXEDDB_OK' | 'MEMORY_FALLBACK_ONLY';

export interface StoredAttemptMeta {
  attemptId: string;
  idSiswa: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesiId: string | null;
  paketId: string;
  mapel: string;
  namaPaket: string;
  ruangId: string | null;
  continuityNonce: string | null;
  answerResetAt: string | null;
  resetCount: number;
  outboxCursor?: number;
  pendingFinalSubmit?: 'MANUAL' | 'TIMEOUT' | null;
  startedAt: string | null;
  deadlineAt: string | null;
  updatedAtMs: number;
}

export interface StoredContinuityNonce {
  scopeKey: string;
  attemptId: string;
  continuityNonce: string;
  updatedAtMs: number;
}

export interface LocalAnswerRecord {
  key: string;
  attemptId: string;
  idSoal: string;
  jenisSoal: QuestionType;
  answer: StudentAnswerValue;
  legacyAnswer: string;
  isDoubt: boolean;
  revision: number;
  serverConfirmedRevision: number;
  syncState: AnswerSyncState;
  updatedAtMs: number;
  answerResetAt: string | null;
  resetCount?: number;
}

export interface ServerSavedAnswerInput {
  id_soal: string;
  answer_json?: unknown;
  legacy_answer?: string | null;
  is_doubt?: boolean;
  revision?: number;
}

export interface RpcAnswerBatchItem {
  id_soal: string;
  answer_json: StudentAnswerValue;
  legacy_answer: string;
  is_doubt: boolean;
  revision: number;
  source: 'CLIENT_AUTOSAVE' | 'FINAL_SUBMIT' | 'VIOLATION_MERGE';
}

export interface ExamCrossTabMessage {
  type:
    | 'TAB_OPEN'
    | 'TAB_HEARTBEAT'
    | 'ANSWERS_UPDATED'
    | 'ATTEMPT_RESET'
    | 'ATTEMPT_FINALIZED'
    | 'TAB_CLOSED';
  attemptId: string;
  senderTabId: string;
  timestampMs: number;
}

const memoryMeta = new Map<string, StoredAttemptMeta>();
const memoryNonces = new Map<string, StoredContinuityNonce>();
const memoryAnswers = new Map<string, LocalAnswerRecord>();
const memoryQuestions = new Map<string, CachedAttemptQuestionsSnapshot>();

export interface CachedAttemptQuestionsSnapshot {
  attemptId: string;
  idSiswa?: string | null;
  userId?: string | null;
  paketId: string;
  resetCount: number;
  answerResetAt: string | null;
  questions: LiveExamQuestion[];
  startedAt: string | null;
  deadlineAt: string | null;
  cachedAtMs: number;
}
const opQueues = new Map<string, Promise<unknown>>();
let cachedDbPromise: Promise<IDBDatabase> | null = null;
let idbRuntimeFailed = false;
let sharedSenderChannel: BroadcastChannel | null = null;
const storageHealthListeners = new Set<() => void>();

function hasIndexedDbApi(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function notifyStorageListeners(): void {
  for (const listener of storageHealthListeners) {
    try {
      listener();
    } catch {
      // ignore listener error
    }
  }
}

function markStorageDegraded(): void {
  cachedDbPromise = null;
  if (!idbRuntimeFailed) {
    idbRuntimeFailed = true;
    notifyStorageListeners();
  }
}

export function getStorageHealthStatus(): StorageHealthStatus {
  if (!hasIndexedDbApi() || idbRuntimeFailed) {
    return 'MEMORY_FALLBACK_ONLY';
  }
  return 'INDEXEDDB_OK';
}

export function subscribeStorageHealth(listener: () => void): () => void {
  storageHealthListeners.add(listener);
  return () => {
    storageHealthListeners.delete(listener);
  };
}

function enqueueOp<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = opQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  opQueues.set(
    queueKey,
    next.finally(() => {
      if (opQueues.get(queueKey) === next) {
        opQueues.delete(queueKey);
      }
    })
  );
  return next;
}

function openExamDb(): Promise<IDBDatabase> {
  if (!hasIndexedDbApi() || idbRuntimeFailed) {
    return Promise.reject(new Error('IndexedDB tidak tersedia'));
  }
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise((resolve, reject) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'attemptId' });
        }
        if (!db.objectStoreNames.contains(STORE_NONCES)) {
          db.createObjectStore(STORE_NONCES, { keyPath: 'scopeKey' });
        }
        if (!db.objectStoreNames.contains(STORE_ANSWERS)) {
          const store = db.createObjectStore(STORE_ANSWERS, { keyPath: 'key' });
          store.createIndex('by_attempt', 'attemptId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_QUESTIONS)) {
          db.createObjectStore(STORE_QUESTIONS, { keyPath: 'attemptId' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          cachedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        markStorageDegraded();
        reject(req.error ?? new Error('Gagal membuka IndexedDB'));
      };
      req.onblocked = () => {
        markStorageDegraded();
        reject(new Error('Akses IndexedDB tertahan oleh tab lain'));
      };
    } catch (err) {
      markStorageDegraded();
      reject(err);
    }
  });
  return cachedDbPromise;
}

function idbRequestPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Operasi IndexedDB gagal'));
  });
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Transaksi IndexedDB gagal'));
    tx.onabort = () => reject(tx.error ?? new Error('Transaksi IndexedDB dibatalkan'));
  });
}

export function resetInMemoryExamStorageForTest(): void {
  memoryMeta.clear();
  memoryNonces.clear();
  memoryAnswers.clear();
  memoryQuestions.clear();
  opQueues.clear();
  cachedDbPromise = null;
  idbRuntimeFailed = false;
  if (sharedSenderChannel) {
    try {
      sharedSenderChannel.close();
    } catch {
      // ignore close error
    }
    sharedSenderChannel = null;
  }
  notifyStorageListeners();
}

export function makeAnswerKey(attemptId: string, idSoal: string): string {
  return `${attemptId}:${idSoal}`;
}

export function makeContinuityScopeKey(idSiswa: string, sesiId: string, paketId: string): string {
  return `${idSiswa}:${sesiId}:${paketId}`;
}

export function createBlankAnswerValue(
  jenisSoal: QuestionType,
  statementCount = 3
): StudentAnswerValue {
  if (jenisSoal === 'PG') return { type: 'PG', value: '' };
  if (jenisSoal === 'PGK') return { type: 'PGK', values: [] };
  return {
    type: 'BS',
    values: Array.from({ length: Math.max(1, statementCount) }, () => '-' as const),
  };
}

export function formatCanonicalLegacyAnswer(ans: StudentAnswerValue): string {
  if (ans.type === 'PG') {
    return ans.value.trim().toUpperCase();
  }
  if (ans.type === 'PGK') {
    return Array.from(
      new Set(ans.values.map((v) => v.trim().toUpperCase()).filter((v) => v !== '' && v !== '-'))
    )
      .sort()
      .join(',');
  }
  return ans.values
    .map((v) => (v === 'B' || v === 'S' ? v : '-'))
    .join(',');
}

export function parseServerSavedAnswer(
  jenisSoal: QuestionType,
  answerJson: unknown,
  legacyAnswer: string | null | undefined,
  statementCount = 3
): StudentAnswerValue {
  const jsonObj =
    answerJson && typeof answerJson === 'object' && !Array.isArray(answerJson)
      ? (answerJson as Record<string, unknown>)
      : null;

  if (jenisSoal === 'PG') {
    const rawVal =
      typeof jsonObj?.value === 'string'
        ? jsonObj.value
        : typeof legacyAnswer === 'string'
          ? legacyAnswer
          : '';
    const trimmed = rawVal.trim().toUpperCase();
    return { type: 'PG', value: trimmed === '-' ? '' : trimmed };
  }

  if (jenisSoal === 'PGK') {
    let rawList: string[] = [];
    if (Array.isArray(jsonObj?.values)) {
      rawList = jsonObj.values.map((x) => String(x ?? ''));
    } else if (typeof jsonObj?.value === 'string') {
      rawList = jsonObj.value.split(',');
    } else if (typeof legacyAnswer === 'string') {
      rawList = legacyAnswer.split(',');
    }
    const clean = Array.from(
      new Set(rawList.map((v) => v.trim().toUpperCase()).filter((v) => v !== '' && v !== '-'))
    ).sort();
    return { type: 'PGK', values: clean };
  }

  // BS matrix normalization
  let rawParts: string[] = [];
  if (Array.isArray(jsonObj?.values)) {
    rawParts = jsonObj.values.map((x) => String(x ?? ''));
  } else if (typeof jsonObj?.value === 'string') {
    rawParts = jsonObj.value.split(',');
  } else if (typeof legacyAnswer === 'string' && legacyAnswer.trim() !== '') {
    rawParts = legacyAnswer.split(',');
  }

  const len = Math.max(1, statementCount, rawParts.length || 0);
  const values: Array<'B' | 'S' | '-'> = [];
  for (let i = 0; i < len; i += 1) {
    const token = (rawParts[i] ?? '-').trim().toUpperCase();
    if (token === 'B' || token === 'BENAR' || token === 'T' || token === 'TRUE') {
      values.push('B');
    } else if (token === 'S' || token === 'SALAH' || token === 'F' || token === 'FALSE') {
      values.push('S');
    } else {
      values.push('-');
    }
  }
  return { type: 'BS', values };
}

export function isStudentAnswerFilled(ans: StudentAnswerValue): boolean {
  if (ans.type === 'PG') return ans.value.trim() !== '';
  if (ans.type === 'PGK') return ans.values.length > 0;
  return ans.values.some((v) => v === 'B' || v === 'S');
}

export async function saveContinuityNonce(
  idSiswa: string,
  sesiId: string,
  paketId: string,
  continuityNonce: string,
  attemptId = ''
): Promise<void> {
  const scopeKey = makeContinuityScopeKey(idSiswa, sesiId, paketId);
  const rec: StoredContinuityNonce = {
    scopeKey,
    attemptId,
    continuityNonce,
    updatedAtMs: Date.now(),
  };
  return enqueueOp(`nonce:${scopeKey}`, async () => {
    memoryNonces.set(scopeKey, rec);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      const db = await openExamDb();
      const tx = db.transaction(STORE_NONCES, 'readwrite');
      tx.objectStore(STORE_NONCES).put(rec);
      await idbTxDone(tx);
    } catch {
      markStorageDegraded();
    }
  });
}

export async function getContinuityNonce(
  idSiswa: string,
  sesiId: string,
  paketId: string
): Promise<string | null> {
  const scopeKey = makeContinuityScopeKey(idSiswa, sesiId, paketId);
  return enqueueOp(`nonce:${scopeKey}`, async () => {
    if (!hasIndexedDbApi() || idbRuntimeFailed) {
      return memoryNonces.get(scopeKey)?.continuityNonce ?? null;
    }
    try {
      const db = await openExamDb();
      const tx = db.transaction(STORE_NONCES, 'readonly');
      const found = await idbRequestPromise(
        tx.objectStore(STORE_NONCES).get(scopeKey) as IDBRequest<StoredContinuityNonce | undefined>
      );
      await idbTxDone(tx);
      return found?.continuityNonce ?? memoryNonces.get(scopeKey)?.continuityNonce ?? null;
    } catch {
      markStorageDegraded();
      return memoryNonces.get(scopeKey)?.continuityNonce ?? null;
    }
  });
}

const memoryPendingHandshakes = new Map<string, string>();
const PENDING_HANDSHAKE_PREFIX = 'mas-v4-pending-handshake:';

function generateStrongHandshakeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `hs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`.padEnd(36, '0');
}

/**
 * Per-tab isolated CSPRNG handshake secret (`window.sessionStorage`) used solely before
 * initial `rpc_start_official_exam` confirmation lands in IndexedDB. Prevents competing tabs
 * or second devices from forging a lost-response retry while allowing this exact tab to recover.
 */
export function getOrCreatePendingHandshakeNonce(
  idSiswa: string,
  sesiId: string,
  paketId: string
): string {
  const scopeKey = makeContinuityScopeKey(idSiswa, sesiId, paketId);
  const storageKey = `${PENDING_HANDSHAKE_PREFIX}${scopeKey}`;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const existing = window.sessionStorage.getItem(storageKey)?.trim() ?? '';
      if (/^[A-Za-z0-9_-]{32,128}$/.test(existing)) {
        return existing;
      }
      const created = generateStrongHandshakeNonce();
      window.sessionStorage.setItem(storageKey, created);
      return created;
    }
  } catch {
    // Fall back to in-memory per-tab map
  }
  const existingMem = memoryPendingHandshakes.get(scopeKey);
  if (existingMem) return existingMem;
  const createdMem = generateStrongHandshakeNonce();
  memoryPendingHandshakes.set(scopeKey, createdMem);
  return createdMem;
}

export function clearPendingHandshakeNonce(
  idSiswa: string,
  sesiId: string,
  paketId: string
): void {
  const scopeKey = makeContinuityScopeKey(idSiswa, sesiId, paketId);
  memoryPendingHandshakes.delete(scopeKey);
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(`${PENDING_HANDSHAKE_PREFIX}${scopeKey}`);
    }
  } catch {
    // ignore storage errors
  }
}

export async function clearContinuityNonce(
  idSiswa: string,
  sesiId: string,
  paketId: string
): Promise<void> {
  const scopeKey = makeContinuityScopeKey(idSiswa, sesiId, paketId);
  return enqueueOp(`nonce:${scopeKey}`, async () => {
    memoryNonces.delete(scopeKey);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      const db = await openExamDb();
      const tx = db.transaction(STORE_NONCES, 'readwrite');
      tx.objectStore(STORE_NONCES).delete(scopeKey);
      await idbTxDone(tx);
    } catch {
      markStorageDegraded();
    }
  });
}

async function runIdbWriteWithMediaQuotaEviction(writeFn: () => Promise<void>): Promise<void> {
  try {
    await writeFn();
  } catch (err) {
    const isQuota =
      typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' || err.code === 22);
    if (isQuota) {
      try {
        const mediaMod = await import('./examMedia');
        await mediaMod.evictExamMediaCacheForQuota();
        await writeFn();
        return;
      } catch {
        // If write still fails after evicting media cache, fall through to degraded mode
      }
    }
    throw err;
  }
}

export async function saveAttemptMeta(meta: StoredAttemptMeta): Promise<void> {
  return enqueueOp(meta.attemptId, async () => {
    memoryMeta.set(meta.attemptId, meta);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      await runIdbWriteWithMediaQuotaEviction(async () => {
        const db = await openExamDb();
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).put(meta);
        await idbTxDone(tx);
      });
    } catch {
      markStorageDegraded();
    }
  });
}

export async function updateAttemptPendingSubmit(
  attemptId: string,
  pendingFinalSubmit: 'MANUAL' | 'TIMEOUT' | null
): Promise<void> {
  return enqueueOp(attemptId, async () => {
    let current: StoredAttemptMeta | undefined = memoryMeta.get(attemptId);
    if (!current && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const txRead = db.transaction(STORE_META, 'readonly');
        current = await idbRequestPromise(
          txRead.objectStore(STORE_META).get(attemptId) as IDBRequest<StoredAttemptMeta | undefined>
        );
        await idbTxDone(txRead);
      } catch {
        markStorageDegraded();
      }
    }
    if (!current) return;
    const nextMeta: StoredAttemptMeta = {
      ...current,
      pendingFinalSubmit,
      updatedAtMs: Date.now(),
    };
    memoryMeta.set(attemptId, nextMeta);
    if (hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        await runIdbWriteWithMediaQuotaEviction(async () => {
          const db = await openExamDb();
          const tx = db.transaction(STORE_META, 'readwrite');
          tx.objectStore(STORE_META).put(nextMeta);
          await idbTxDone(tx);
        });
      } catch {
        markStorageDegraded();
      }
    }
  });
}

export async function updateAttemptOutboxCursor(
  attemptId: string,
  outboxCursor: number
): Promise<void> {
  return enqueueOp(attemptId, async () => {
    let current: StoredAttemptMeta | undefined = memoryMeta.get(attemptId);
    if (!current && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const txRead = db.transaction(STORE_META, 'readonly');
        current = await idbRequestPromise(
          txRead.objectStore(STORE_META).get(attemptId) as IDBRequest<StoredAttemptMeta | undefined>
        );
        await idbTxDone(txRead);
      } catch {
        markStorageDegraded();
      }
    }
    if (!current) return;
    const nextCursor = Math.max(current.outboxCursor ?? 0, outboxCursor);
    if (nextCursor === (current.outboxCursor ?? 0)) return;
    const nextMeta: StoredAttemptMeta = {
      ...current,
      outboxCursor: nextCursor,
      updatedAtMs: Date.now(),
    };
    memoryMeta.set(attemptId, nextMeta);
    if (hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_META, 'readwrite');
        tx.objectStore(STORE_META).put(nextMeta);
        await idbTxDone(tx);
      } catch {
        markStorageDegraded();
      }
    }
  });
}

export async function getAttemptMeta(attemptId: string): Promise<StoredAttemptMeta | null> {
  return enqueueOp(attemptId, async () => {
    if (!hasIndexedDbApi() || idbRuntimeFailed) {
      return memoryMeta.get(attemptId) ?? null;
    }
    try {
      const db = await openExamDb();
      const tx = db.transaction(STORE_META, 'readonly');
      const res = await idbRequestPromise(
        tx.objectStore(STORE_META).get(attemptId) as IDBRequest<StoredAttemptMeta | undefined>
      );
      await idbTxDone(tx);
      return res ?? memoryMeta.get(attemptId) ?? null;
    } catch {
      markStorageDegraded();
      return memoryMeta.get(attemptId) ?? null;
    }
  });
}

async function readAttemptAnswersRaw(attemptId: string): Promise<LocalAnswerRecord[]> {
  if (!hasIndexedDbApi() || idbRuntimeFailed) {
    return Array.from(memoryAnswers.values()).filter((r) => r.attemptId === attemptId);
  }
  try {
    const db = await openExamDb();
    const tx = db.transaction(STORE_ANSWERS, 'readonly');
    const idx = tx.objectStore(STORE_ANSWERS).index('by_attempt');
    const res = await idbRequestPromise(idx.getAll(attemptId) as IDBRequest<LocalAnswerRecord[]>);
    await idbTxDone(tx);
    return res ?? [];
  } catch {
    markStorageDegraded();
    return Array.from(memoryAnswers.values()).filter((r) => r.attemptId === attemptId);
  }
}

async function clearAttemptAnswersRaw(attemptId: string): Promise<void> {
  for (const [k, v] of memoryAnswers.entries()) {
    if (v.attemptId === attemptId) memoryAnswers.delete(k);
  }
  if (!hasIndexedDbApi() || idbRuntimeFailed) return;
  try {
    const db = await openExamDb();
    const tx = db.transaction(STORE_ANSWERS, 'readwrite');
    const store = tx.objectStore(STORE_ANSWERS);
    const idx = store.index('by_attempt');
    const keys = await idbRequestPromise(idx.getAllKeys(attemptId));
    for (const key of keys) {
      store.delete(key);
    }
    await idbTxDone(tx);
  } catch {
    markStorageDegraded();
  }
}

export async function clearAttemptData(attemptId: string): Promise<void> {
  return enqueueOp(attemptId, async () => {
    memoryMeta.delete(attemptId);
    memoryQuestions.delete(attemptId);
    await clearAttemptAnswersRaw(attemptId);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      const db = await openExamDb();
      const tx = db.transaction([STORE_META, STORE_QUESTIONS], 'readwrite');
      tx.objectStore(STORE_META).delete(attemptId);
      tx.objectStore(STORE_QUESTIONS).delete(attemptId);
      await idbTxDone(tx);
    } catch {
      markStorageDegraded();
    }
  });
}

export async function getAttemptAnswers(attemptId: string): Promise<Record<string, LocalAnswerRecord>> {
  return enqueueOp(attemptId, async () => {
    const list = await readAttemptAnswersRaw(attemptId);
    const out: Record<string, LocalAnswerRecord> = {};
    for (const r of list) {
      out[r.idSoal] = r;
    }
    return out;
  });
}

export async function putLocalAnswerEdit(args: {
  attemptId: string;
  idSoal: string;
  jenisSoal: QuestionType;
  answer: StudentAnswerValue;
  isDoubt: boolean;
  answerResetAt: string | null;
  resetCount?: number;
}): Promise<LocalAnswerRecord> {
  const key = makeAnswerKey(args.attemptId, args.idSoal);
  return enqueueOp(args.attemptId, async () => {
    let existing: LocalAnswerRecord | undefined = memoryAnswers.get(key);
    if (hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const txRead = db.transaction(STORE_ANSWERS, 'readonly');
        const idbExisting = await idbRequestPromise(
          txRead.objectStore(STORE_ANSWERS).get(key) as IDBRequest<LocalAnswerRecord | undefined>
        );
        await idbTxDone(txRead);
        if (idbExisting) existing = idbExisting;
      } catch {
        markStorageDegraded();
      }
    }

    const baseRev =
      existing && existing.answerResetAt === args.answerResetAt
        ? Math.max(existing.revision ?? 0, existing.serverConfirmedRevision ?? 0)
        : 0;
    const confirmedRev =
      existing && existing.answerResetAt === args.answerResetAt
        ? (existing.serverConfirmedRevision ?? 0)
        : 0;

    const nextRecord: LocalAnswerRecord = {
      key,
      attemptId: args.attemptId,
      idSoal: args.idSoal,
      jenisSoal: args.jenisSoal,
      answer: args.answer,
      legacyAnswer: formatCanonicalLegacyAnswer(args.answer),
      isDoubt: args.isDoubt,
      revision: baseRev + 1,
      serverConfirmedRevision: confirmedRev,
      syncState: 'LOCAL_SAVED',
      updatedAtMs: Date.now(),
      answerResetAt: args.answerResetAt,
      resetCount: args.resetCount,
    };

    memoryAnswers.set(key, nextRecord);
    if (hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        await runIdbWriteWithMediaQuotaEviction(async () => {
          const db = await openExamDb();
          const txWrite = db.transaction(STORE_ANSWERS, 'readwrite');
          txWrite.objectStore(STORE_ANSWERS).put(nextRecord);
          await idbTxDone(txWrite);
        });
      } catch {
        markStorageDegraded();
      }
    }
    return nextRecord;
  });
}

export async function markBatchSyncing(
  attemptId: string,
  items: Array<{ idSoal: string; sentRevision: number }>
): Promise<Record<string, LocalAnswerRecord>> {
  return enqueueOp(attemptId, async () => {
    const existingList = await readAttemptAnswersRaw(attemptId);
    const bySoal = new Map(existingList.map((r) => [r.idSoal, r]));
    const updated: LocalAnswerRecord[] = [];

    for (const item of items) {
      const rec = bySoal.get(item.idSoal);
      if (!rec || rec.revision !== item.sentRevision) continue;
      if (rec.serverConfirmedRevision >= rec.revision) continue;
      const nextRec: LocalAnswerRecord = { ...rec, syncState: 'SYNCING' };
      bySoal.set(item.idSoal, nextRec);
      memoryAnswers.set(nextRec.key, nextRec);
      updated.push(nextRec);
    }

    if (updated.length > 0 && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_ANSWERS, 'readwrite');
        const store = tx.objectStore(STORE_ANSWERS);
        for (const rec of updated) store.put(rec);
        await idbTxDone(tx);
      } catch {
        markStorageDegraded();
      }
    }

    return Object.fromEntries(bySoal.entries());
  });
}

export async function acknowledgeBatchSaved(
  attemptId: string,
  items: Array<{ idSoal: string; sentRevision: number }>,
  options?: { expectedAnswerResetAt?: string | null; serverAnswerResetAt?: string | null }
): Promise<Record<string, LocalAnswerRecord>> {
  return enqueueOp(attemptId, async () => {
    // Reject late ACKs from before a supervisor reset so reset-invalidated answers never confirm
    if (
      options &&
      'serverAnswerResetAt' in options &&
      (options.serverAnswerResetAt ?? null) !== (options.expectedAnswerResetAt ?? null)
    ) {
      return Object.fromEntries((await readAttemptAnswersRaw(attemptId)).map((r) => [r.idSoal, r]));
    }

    const existingList = await readAttemptAnswersRaw(attemptId);
    const bySoal = new Map(existingList.map((r) => [r.idSoal, r]));
    const updated: LocalAnswerRecord[] = [];

    for (const item of items) {
      const rec = bySoal.get(item.idSoal);
      if (!rec) continue;
      if (
        options &&
        'expectedAnswerResetAt' in options &&
        (rec.answerResetAt ?? null) !== (options.expectedAnswerResetAt ?? null)
      ) {
        continue;
      }
      const nextConfirmed = Math.max(rec.serverConfirmedRevision, item.sentRevision);
      // Only confirm as SERVER_CONFIRMED if no newer local revision was edited while in-flight
      const nextSyncState: AnswerSyncState =
        rec.revision <= nextConfirmed ? 'SERVER_CONFIRMED' : 'LOCAL_SAVED';
      const nextRec: LocalAnswerRecord = {
        ...rec,
        serverConfirmedRevision: nextConfirmed,
        syncState: nextSyncState,
      };
      bySoal.set(item.idSoal, nextRec);
      memoryAnswers.set(nextRec.key, nextRec);
      updated.push(nextRec);
    }

    if (updated.length > 0 && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_ANSWERS, 'readwrite');
        const store = tx.objectStore(STORE_ANSWERS);
        for (const rec of updated) store.put(rec);
        await idbTxDone(tx);
      } catch {
        markStorageDegraded();
      }
    }

    return Object.fromEntries(bySoal.entries());
  });
}

export async function markBatchSyncDelayed(
  attemptId: string,
  idSoals: string[]
): Promise<Record<string, LocalAnswerRecord>> {
  return enqueueOp(attemptId, async () => {
    const existingList = await readAttemptAnswersRaw(attemptId);
    const bySoal = new Map(existingList.map((r) => [r.idSoal, r]));
    const updated: LocalAnswerRecord[] = [];

    for (const idSoal of idSoals) {
      const rec = bySoal.get(idSoal);
      if (!rec || rec.serverConfirmedRevision >= rec.revision) continue;
      const nextRec: LocalAnswerRecord = { ...rec, syncState: 'SYNC_DELAYED' };
      bySoal.set(idSoal, nextRec);
      memoryAnswers.set(nextRec.key, nextRec);
      updated.push(nextRec);
    }

    if (updated.length > 0 && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_ANSWERS, 'readwrite');
        const store = tx.objectStore(STORE_ANSWERS);
        for (const rec of updated) store.put(rec);
        await idbTxDone(tx);
      } catch {
        markStorageDegraded();
      }
    }

    return Object.fromEntries(bySoal.entries());
  });
}

export async function reconcileServerAndLocalAnswers(args: {
  attemptId: string;
  questions: Array<{ id_soal: string; jenis_soal: QuestionType; statementCount?: number }>;
  serverSavedAnswers: ServerSavedAnswerInput[];
  serverAnswerResetAt: string | null;
  serverResetCount: number;
}): Promise<{
  recordsBySoal: Record<string, LocalAnswerRecord>;
  pendingFlushCount: number;
  resetDetected: boolean;
}> {
  return enqueueOp(args.attemptId, async () => {
    let prevMeta: StoredAttemptMeta | null = memoryMeta.get(args.attemptId) ?? null;
    if (hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_META, 'readonly');
        const res = await idbRequestPromise(
          tx.objectStore(STORE_META).get(args.attemptId) as IDBRequest<StoredAttemptMeta | undefined>
        );
        await idbTxDone(tx);
        if (res) prevMeta = res;
      } catch {
        markStorageDegraded();
      }
    }

    const existingBeforeReset = await readAttemptAnswersRaw(args.attemptId);
    const metaResetDetected = Boolean(
      prevMeta &&
        (prevMeta.resetCount < args.serverResetCount ||
          (args.serverAnswerResetAt && prevMeta.answerResetAt !== args.serverAnswerResetAt))
    );
    const recordResetDetected = existingBeforeReset.some(
      (rec) =>
        (Boolean(args.serverAnswerResetAt) &&
          (rec.answerResetAt ?? null) !== args.serverAnswerResetAt) ||
        (typeof rec.resetCount === 'number' && rec.resetCount < args.serverResetCount) ||
        (args.serverResetCount > 0 &&
          rec.resetCount === undefined &&
          (rec.answerResetAt ?? null) !== args.serverAnswerResetAt)
    );
    const resetDetected = metaResetDetected || recordResetDetected;

    if (resetDetected) {
      await clearAttemptAnswersRaw(args.attemptId);
    }

    const existingList = resetDetected ? [] : existingBeforeReset;
    const localMap = new Map(existingList.map((r) => [r.idSoal, r]));
    const serverMap = new Map(args.serverSavedAnswers.map((s) => [s.id_soal, s]));

    const result: Record<string, LocalAnswerRecord> = {};
    const toPersist: LocalAnswerRecord[] = [];
    let pendingFlushCount = 0;

    for (const q of args.questions) {
      const local = localMap.get(q.id_soal);
      const srv = serverMap.get(q.id_soal);
      const srvRev = Math.max(0, Number(srv?.revision ?? 0));

      if (local && local.revision > srvRev) {
        const dirtyRec: LocalAnswerRecord = {
          ...local,
          serverConfirmedRevision: Math.max(local.serverConfirmedRevision, srvRev),
          syncState: 'LOCAL_SAVED',
          answerResetAt: args.serverAnswerResetAt,
          resetCount: args.serverResetCount,
        };
        result[q.id_soal] = dirtyRec;
        toPersist.push(dirtyRec);
        pendingFlushCount += 1;
        continue;
      }

      if (srv && srvRev > 0) {
        const parsedAns = parseServerSavedAnswer(
          q.jenis_soal,
          srv.answer_json,
          srv.legacy_answer,
          q.statementCount ?? 3
        );
        const adopted: LocalAnswerRecord = {
          key: makeAnswerKey(args.attemptId, q.id_soal),
          attemptId: args.attemptId,
          idSoal: q.id_soal,
          jenisSoal: q.jenis_soal,
          answer: parsedAns,
          legacyAnswer: formatCanonicalLegacyAnswer(parsedAns),
          isDoubt: Boolean(srv.is_doubt),
          revision: srvRev,
          serverConfirmedRevision: srvRev,
          syncState: 'SERVER_CONFIRMED',
          updatedAtMs: Date.now(),
          answerResetAt: args.serverAnswerResetAt,
          resetCount: args.serverResetCount,
        };
        result[q.id_soal] = adopted;
        toPersist.push(adopted);
        continue;
      }

      if (local && local.revision === 0 && !srv) {
        result[q.id_soal] = local;
        continue;
      }

      const blank = createBlankAnswerValue(q.jenis_soal, q.statementCount ?? 3);
      result[q.id_soal] = {
        key: makeAnswerKey(args.attemptId, q.id_soal),
        attemptId: args.attemptId,
        idSoal: q.id_soal,
        jenisSoal: q.jenis_soal,
        answer: blank,
        legacyAnswer: formatCanonicalLegacyAnswer(blank),
        isDoubt: false,
        revision: 0,
        serverConfirmedRevision: 0,
        syncState: 'SERVER_CONFIRMED',
        updatedAtMs: Date.now(),
        answerResetAt: args.serverAnswerResetAt,
        resetCount: args.serverResetCount,
      };
    }

    if (toPersist.length > 0) {
      for (const rec of toPersist) memoryAnswers.set(rec.key, rec);
      if (hasIndexedDbApi() && !idbRuntimeFailed) {
        try {
          const db = await openExamDb();
          const tx = db.transaction(STORE_ANSWERS, 'readwrite');
          const store = tx.objectStore(STORE_ANSWERS);
          for (const rec of toPersist) store.put(rec);
          await idbTxDone(tx);
        } catch {
          markStorageDegraded();
        }
      }
    }

    return { recordsBySoal: result, pendingFlushCount, resetDetected };
  });
}

export function buildRpcAnswerPayload(
  records: Record<string, LocalAnswerRecord>,
  source: 'CLIENT_AUTOSAVE' | 'FINAL_SUBMIT' | 'VIOLATION_MERGE',
  onlyDirty = false
): RpcAnswerBatchItem[] {
  const out: RpcAnswerBatchItem[] = [];
  for (const rec of Object.values(records)) {
    if (rec.revision <= 0) continue;
    if (onlyDirty && rec.revision <= rec.serverConfirmedRevision) continue;
    out.push({
      id_soal: rec.idSoal,
      answer_json: rec.answer,
      legacy_answer: rec.legacyAnswer,
      is_doubt: rec.isDoubt,
      revision: rec.revision,
      source,
    });
  }
  return out;
}

export interface LocalOriginPendingState {
  hasPendingUnsyncedAnswers: boolean;
  unsyncedAnswerCount: number;
  hasActiveAttemptMeta: boolean;
}

/**
 * Checks whether the current browser origin holds unsynchronized local answers
 * or active attempt metadata in IndexedDB before switching domains.
 */
export async function checkLocalPendingOriginState(): Promise<LocalOriginPendingState> {
  let unsyncedAnswerCount = 0;
  let hasActiveAttemptMeta = memoryMeta.size > 0;

  for (const rec of memoryAnswers.values()) {
    if (rec.revision > rec.serverConfirmedRevision) {
      unsyncedAnswerCount += 1;
    }
  }

  if (hasIndexedDbApi() && !idbRuntimeFailed) {
    try {
      const db = await openExamDb();
      const tx = db.transaction([STORE_ANSWERS, STORE_META], 'readonly');
      const [allAnswers, allMetas] = await Promise.all([
        idbRequestPromise(tx.objectStore(STORE_ANSWERS).getAll() as IDBRequest<LocalAnswerRecord[]>),
        idbRequestPromise(tx.objectStore(STORE_META).getAll() as IDBRequest<StoredAttemptMeta[]>),
      ]);
      await idbTxDone(tx);

      const seenKeys = new Set<string>();
      unsyncedAnswerCount = 0;
      for (const rec of allAnswers ?? []) {
        seenKeys.add(rec.key);
        if (rec.revision > rec.serverConfirmedRevision) {
          unsyncedAnswerCount += 1;
        }
      }
      for (const rec of memoryAnswers.values()) {
        if (!seenKeys.has(rec.key) && rec.revision > rec.serverConfirmedRevision) {
          unsyncedAnswerCount += 1;
        }
      }
      hasActiveAttemptMeta = hasActiveAttemptMeta || (allMetas ?? []).length > 0;
    } catch {
      markStorageDegraded();
    }
  }

  return {
    hasPendingUnsyncedAnswers: unsyncedAnswerCount > 0,
    unsyncedAnswerCount,
    hasActiveAttemptMeta,
  };
}

export function broadcastExamTabMessage(msg: ExamCrossTabMessage): void {
  if (typeof window === 'undefined') return;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      if (!sharedSenderChannel) {
        sharedSenderChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      }
      sharedSenderChannel.postMessage(msg);
    }
  } catch {
    sharedSenderChannel = null;
  }
}

export function subscribeExamTabMessages(
  attemptId: string,
  selfTabId: string,
  onMessage: (msg: ExamCrossTabMessage) => void
): () => void {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return () => undefined;
  }
  try {
    const ch = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
    const handler = (event: MessageEvent<ExamCrossTabMessage>) => {
      const data = event.data;
      if (!data || data.attemptId !== attemptId || data.senderTabId === selfTabId) return;
      onMessage(data);
    };
    ch.addEventListener('message', handler);
    return () => {
      ch.removeEventListener('message', handler);
      ch.close();
    };
  } catch {
    return () => undefined;
  }
}

export async function saveCachedAttemptQuestions(
  snapshot: CachedAttemptQuestionsSnapshot
): Promise<void> {
  return enqueueOp(snapshot.attemptId, async () => {
    const normalized: CachedAttemptQuestionsSnapshot = {
      ...snapshot,
      answerResetAt: snapshot.answerResetAt ?? null,
      cachedAtMs: snapshot.cachedAtMs || Date.now(),
    };
    memoryQuestions.set(snapshot.attemptId, normalized);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      await runIdbWriteWithMediaQuotaEviction(async () => {
        const db = await openExamDb();
        const tx = db.transaction(STORE_QUESTIONS, 'readwrite');
        tx.objectStore(STORE_QUESTIONS).put(normalized);
        await idbTxDone(tx);
      });
    } catch {
      markStorageDegraded();
    }
  });
}

export async function getCachedAttemptQuestions(args: {
  attemptId: string;
  idSiswa?: string | null;
  userId?: string | null;
  paketId?: string;
  resetCount?: number;
  answerResetAt?: string | null;
}): Promise<CachedAttemptQuestionsSnapshot | null> {
  return enqueueOp(args.attemptId, async () => {
    let snap: CachedAttemptQuestionsSnapshot | undefined = memoryQuestions.get(args.attemptId);
    if (!snap && hasIndexedDbApi() && !idbRuntimeFailed) {
      try {
        const db = await openExamDb();
        const tx = db.transaction(STORE_QUESTIONS, 'readonly');
        snap = await idbRequestPromise(
          tx.objectStore(STORE_QUESTIONS).get(args.attemptId) as IDBRequest<
            CachedAttemptQuestionsSnapshot | undefined
          >
        );
        await idbTxDone(tx);
      } catch {
        markStorageDegraded();
      }
    }
    if (!snap || !Array.isArray(snap.questions) || snap.questions.length === 0) {
      return null;
    }
    if (snap.attemptId !== args.attemptId) {
      return null;
    }
    const studentIdentityMismatch = Boolean(
      (args.idSiswa && snap.idSiswa && snap.idSiswa !== args.idSiswa) ||
        (args.userId && snap.userId && snap.userId !== args.userId)
    );
    const paketMismatch = Boolean(args.paketId && snap.paketId !== args.paketId);
    const resetCountMismatch =
      args.resetCount !== undefined && snap.resetCount !== args.resetCount;
    const answerResetMismatch =
      args.answerResetAt !== undefined &&
      (snap.answerResetAt ?? null) !== (args.answerResetAt ?? null);

    if (studentIdentityMismatch || paketMismatch || resetCountMismatch || answerResetMismatch) {
      memoryQuestions.delete(args.attemptId);
      if (hasIndexedDbApi() && !idbRuntimeFailed) {
        try {
          const db = await openExamDb();
          const txDel = db.transaction(STORE_QUESTIONS, 'readwrite');
          txDel.objectStore(STORE_QUESTIONS).delete(args.attemptId);
          await idbTxDone(txDel);
        } catch {
          markStorageDegraded();
        }
      }
      return null;
    }

    memoryQuestions.set(args.attemptId, snap);
    return snap;
  });
}

export async function clearCachedAttemptQuestions(attemptId: string): Promise<void> {
  return enqueueOp(attemptId, async () => {
    memoryQuestions.delete(attemptId);
    if (!hasIndexedDbApi() || idbRuntimeFailed) return;
    try {
      const db = await openExamDb();
      const tx = db.transaction(STORE_QUESTIONS, 'readwrite');
      tx.objectStore(STORE_QUESTIONS).delete(attemptId);
      await idbTxDone(tx);
    } catch {
      markStorageDegraded();
    }
  });
}

export async function clearAllCachedQuestionSnapshots(): Promise<void> {
  memoryQuestions.clear();
  if (!hasIndexedDbApi() || idbRuntimeFailed) return;
  try {
    const db = await openExamDb();
    const tx = db.transaction(STORE_QUESTIONS, 'readwrite');
    tx.objectStore(STORE_QUESTIONS).clear();
    await idbTxDone(tx);
  } catch {
    markStorageDegraded();
  }
}
