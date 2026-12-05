/**
 * SL6 F13 — automatic question-editor drafts on THIS device only (IndexedDB), bound to the signed-in account.
 * Drafts never leave the device, expire after 7 days, and are deleted after a successful save or an explicit
 * discard. Images picked but not yet uploaded are not stored (binary uploads always go through the normal save).
 */
export const QUESTION_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DB_NAME = 'mas_v4_question_drafts';
const STORE = 'drafts';

export interface QuestionDraftPayload {
  idSoal: string;
  urutan: string;
  jenisSoal: string;
  pertanyaanHtml: string;
  opsi: [string, string, string, string, string];
  kunciPg: string;
  kunciPgk: string[];
  kunciBs: string[];
  poin: string;
  status: string;
}

export interface StoredQuestionDraft {
  key: string;
  savedAt: number;
  payload: QuestionDraftPayload;
}

export function questionDraftKey(userId: string | undefined, paketId: string, mode: 'create' | 'edit', questionId: string | null | undefined): string | null {
  if (!userId) return null; // never store anonymous drafts
  return `${userId}|${paketId}|${mode === 'edit' && questionId ? questionId : 'baru'}`;
}

const PENDING_IMPORT_IMG = /<img\b[^>]*data-mas-import-media-id=["'][^"']*["'][^>]*>/gi;

export function stripUnsavedMedia(payload: QuestionDraftPayload): QuestionDraftPayload {
  const clean = (h: string) => h.replace(PENDING_IMPORT_IMG, '');
  return {
    ...payload,
    pertanyaanHtml: clean(payload.pertanyaanHtml),
    opsi: payload.opsi.map(clean) as QuestionDraftPayload['opsi'],
  };
}

export function samePayload(a: QuestionDraftPayload, b: QuestionDraftPayload): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | null): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      let value: T | null = null;
      if (req) req.onsuccess = () => (value = (req.result as T) ?? null);
      tx.oncomplete = () => {
        db.close();
        resolve(value);
      };
      tx.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function saveQuestionDraft(key: string, payload: QuestionDraftPayload, now: number = Date.now()): Promise<void> {
  const record: StoredQuestionDraft = { key, savedAt: now, payload: stripUnsavedMedia(payload) };
  await withStore('readwrite', (s) => s.put(record));
}

export async function deleteQuestionDraft(key: string): Promise<void> {
  await withStore('readwrite', (s) => s.delete(key));
}

export async function loadQuestionDraft(key: string, now: number = Date.now()): Promise<StoredQuestionDraft | null> {
  const rec = await withStore<StoredQuestionDraft>('readonly', (s) => s.get(key) as IDBRequest<StoredQuestionDraft>);
  if (!rec) return null;
  if (now - rec.savedAt > QUESTION_DRAFT_TTL_MS) {
    await deleteQuestionDraft(key);
    return null;
  }
  return rec;
}
