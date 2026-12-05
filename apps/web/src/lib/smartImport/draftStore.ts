import type { SmartImportCandidateRow, SmartImportParseResult } from './types';

/**
 * SL6 Smart Import draft persistence (IndexedDB, this device only).
 *
 * Drafts let a teacher stop and continue repairing without re-uploading the Word document. Because drafts contain
 * question content and answer keys, they are: bound to the signed-in account (`ownerId` from the access token),
 * limited to one draft per package, expired after 14 days, size-bounded, and removable with "Buang draf".
 * Nothing is sent to the server until the teacher confirms "Simpan ke Bank Soal".
 */
export const SMART_IMPORT_DRAFT_DB = 'mas_v4_smart_import_drafts';
export const SMART_IMPORT_DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const SMART_IMPORT_DRAFT_MAX_BYTES = 64 * 1024 * 1024;
const STORE = 'drafts';

export interface SmartImportDraft {
  key: string;
  ownerId: string;
  paketId: string;
  fileName: string;
  fileSha256: string;
  savedAt: number;
  parseResult: Omit<SmartImportParseResult, 'rows'>;
  rows: SmartImportCandidateRow[];
}

/** Reads the `sub` claim of a JWT without verifying it (local scoping only; the server always re-authorizes). */
export function ownerIdFromAccessToken(token: string): string {
  try {
    const part = token.split('.')[1] ?? '';
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')));
    return typeof json.sub === 'string' && json.sub ? json.sub : 'anonim';
  } catch {
    return 'anonim';
  }
}

export function draftKey(ownerId: string, paketId: string): string {
  return `${ownerId}::${paketId}`;
}

export function estimateDraftBytes(rows: SmartImportCandidateRow[]): number {
  let total = 0;
  for (const r of rows) {
    total += (r.pertanyaan_html.length + r.opsi_a.length + r.opsi_b.length + r.opsi_c.length + r.opsi_d.length + r.opsi_e.length) * 2;
    for (const a of r.mediaAssets) total += a.bytes.byteLength;
  }
  return total;
}

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(SMART_IMPORT_DRAFT_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | null): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const t = db.transaction(STORE, mode);
          const req = run(t.objectStore(STORE));
          t.oncomplete = () => {
            resolve(req ? (req.result as T) : null);
            db.close();
          };
          t.onerror = () => {
            resolve(null);
            db.close();
          };
        } catch {
          resolve(null);
          db.close();
        }
      })
  );
}

export type DraftSaveOutcome = 'SAVED' | 'TOO_LARGE' | 'UNAVAILABLE';

export async function saveSmartImportDraft(draft: SmartImportDraft): Promise<DraftSaveOutcome> {
  if (estimateDraftBytes(draft.rows) > SMART_IMPORT_DRAFT_MAX_BYTES) return 'TOO_LARGE';
  const res = await tx('readwrite', (s) => s.put(draft));
  return res === null ? 'UNAVAILABLE' : 'SAVED';
}

export async function loadSmartImportDraft(ownerId: string, paketId: string, now = Date.now()): Promise<SmartImportDraft | null> {
  const key = draftKey(ownerId, paketId);
  const draft = await tx<SmartImportDraft | undefined>('readonly', (s) => s.get(key));
  if (!draft) return null;
  if (draft.ownerId !== ownerId || now - draft.savedAt > SMART_IMPORT_DRAFT_TTL_MS) {
    await deleteSmartImportDraft(ownerId, paketId);
    return null;
  }
  return draft;
}

export async function deleteSmartImportDraft(ownerId: string, paketId: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(draftKey(ownerId, paketId)));
}

/** Duplicate-import memory (fingerprints only: package, file SHA-256, time, count — no content). */
const HISTORY_KEY = 'mas_v4_smart_import_history';
export interface SmartImportHistoryEntry {
  paketId: string;
  fileSha256: string;
  committedAt: number;
  committedCount: number;
}

export function readImportHistory(): SmartImportHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as SmartImportHistoryEntry[]) : [];
    return Array.isArray(parsed) ? parsed.slice(-200) : [];
  } catch {
    return [];
  }
}

export function findPreviousImport(paketId: string, fileSha256: string): SmartImportHistoryEntry | null {
  return readImportHistory().filter((h) => h.paketId === paketId && h.fileSha256 === fileSha256).at(-1) ?? null;
}

export function recordImportCommit(entry: SmartImportHistoryEntry): void {
  try {
    const next = [...readImportHistory(), entry].slice(-200);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the server-side upsert by question ID still prevents duplicates.
  }
}
