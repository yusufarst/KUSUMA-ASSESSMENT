import { safeErrorCode, type LocalMediaStore, type MediaJournalEntry } from './localStore.js';

/** Database facts for one object key, read under an authorized (Admin) verified session. */
export interface MediaRegistryFact {
  object_key: string;
  asset_present: boolean;
  asset_sha256_hex: string | null;
  asset_size_bytes: number | null;
  retired_present: boolean;
}

export type MediaRegistryLookup = (objectKeys: string[]) => Promise<MediaRegistryFact[]>;

export interface MediaReconcileReport {
  examined: number;
  resolvedCommitted: number;
  resolvedNotCommittedQuarantined: number;
  resolvedRetirementCompleted: number;
  resolvedRetirementNotCommitted: number;
  deferredInFlight: number;
  deferredWithinGrace: number;
  staleStagingRemoved: number;
  corruptJournalEntries: number;
  failures: Array<{ intentId: string; code: string }>;
}

/**
 * Conservative CF-05 reconciliation.
 *   - Acts only on intents older than the grace window and not active in this process.
 *   - UPLOAD intents: registry row present with the same digest => committed (journal closed, bytes untouched);
 *     registry row absent and no retirement => definitively not committed => the unreferenced object is QUARANTINED
 *     (moved aside, never deleted). Digest mismatch => surfaced, no action.
 *   - RETIRE intents: registry row present => retirement did not commit (no action); absent + retirement record =>
 *     committed => bytes moved to the retained `retired/` area; absent without retirement record => surfaced, no action.
 *   - Only verified owned `staging/<uuid>.part` leftovers older than the grace window are removed.
 * Every failure is reported (never swallowed) and the corresponding journal entry is kept for a later run.
 */
export async function reconcileMediaJournal(
  store: LocalMediaStore,
  lookup: MediaRegistryLookup,
  options?: { maxEntries?: number; sweepStaging?: boolean; beforeIntentMutation?: () => void }
): Promise<MediaReconcileReport> {
  const report: MediaReconcileReport = {
    examined: 0,
    resolvedCommitted: 0,
    resolvedNotCommittedQuarantined: 0,
    resolvedRetirementCompleted: 0,
    resolvedRetirementNotCommitted: 0,
    deferredInFlight: 0,
    deferredWithinGrace: 0,
    staleStagingRemoved: 0,
    corruptJournalEntries: 0,
    failures: [],
  };

  const { entries, corrupt } = await store.listJournal(options?.maxEntries ?? 200);
  report.corruptJournalEntries = corrupt.length;
  const nowMs = store.nowMs();

  const eligible: MediaJournalEntry[] = [];
  for (const entry of entries) {
    report.examined += 1;
    if (store.isIntentActive(entry.intentId)) {
      report.deferredInFlight += 1;
      continue;
    }
    const updatedMs = Date.parse(entry.updatedAt);
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs < store.reconcileGraceMs) {
      report.deferredWithinGrace += 1;
      continue;
    }
    eligible.push(entry);
  }

  const facts = new Map<string, MediaRegistryFact>();
  for (let i = 0; i < eligible.length; i += 200) {
    const batch = eligible.slice(i, i + 200).map((e) => e.objectKey);
    for (const fact of await lookup(batch)) {
      facts.set(fact.object_key, fact);
    }
  }

  for (const entry of eligible) {
    const fact = facts.get(entry.objectKey);
    if (!fact) {
      report.failures.push({ intentId: entry.intentId, code: 'REGISTRY_FACT_MISSING' });
      continue;
    }
    options?.beforeIntentMutation?.();
    try {
      if (entry.kind === 'UPLOAD') {
        if (fact.asset_present) {
          if (entry.sha256Hex && fact.asset_sha256_hex && entry.sha256Hex !== fact.asset_sha256_hex) {
            report.failures.push({ intentId: entry.intentId, code: 'REGISTRY_DIGEST_MISMATCH' });
            continue;
          }
          const tempCleanup = await store.removeStaleStagingFile(entry.intentId);
          if (tempCleanup) {
            report.failures.push({ intentId: entry.intentId, code: `STAGING_CLEANUP_${tempCleanup}` });
            continue;
          }
          await store.removeJournal(entry.intentId);
          report.resolvedCommitted += 1;
        } else if (fact.retired_present) {
          // Committed and later retired: the retirement intent owns the bytes' relocation.
          const tempCleanup = await store.removeStaleStagingFile(entry.intentId);
          if (tempCleanup) {
            report.failures.push({ intentId: entry.intentId, code: `STAGING_CLEANUP_${tempCleanup}` });
            continue;
          }
          await store.removeJournal(entry.intentId);
          report.resolvedCommitted += 1;
        } else {
          await store.quarantineLiveObject(entry.objectKey, entry.intentId, `RECONCILE_${entry.state}`);
          const tempCleanup = await store.removeStaleStagingFile(entry.intentId);
          if (tempCleanup) {
            report.failures.push({ intentId: entry.intentId, code: `STAGING_CLEANUP_${tempCleanup}` });
            continue;
          }
          await store.removeJournal(entry.intentId);
          report.resolvedNotCommittedQuarantined += 1;
        }
      } else if (fact.asset_present) {
        await store.removeJournal(entry.intentId);
        report.resolvedRetirementNotCommitted += 1;
      } else if (fact.retired_present) {
        await store.moveLiveToRetired(entry.objectKey);
        await store.removeJournal(entry.intentId);
        report.resolvedRetirementCompleted += 1;
      } else {
        report.failures.push({ intentId: entry.intentId, code: 'RETIRE_STATE_UNRESOLVED' });
      }
    } catch (err) {
      report.failures.push({ intentId: entry.intentId, code: safeErrorCode(err) });
    }
  }

  if (options?.sweepStaging === false || corrupt.length > 0 || entries.length >= (options?.maxEntries ?? 200)) return report;

  const referenced = new Set(entries.map((e) => e.intentId));
  for (const intentId of await store.listStaleStagingFiles(referenced)) {
    const code = await store.removeStaleStagingFile(intentId);
    if (code) {
      report.failures.push({ intentId, code: `STAGING_CLEANUP_${code}` });
    } else {
      report.staleStagingRemoved += 1;
    }
  }

  return report;
}

export async function summarizeMediaJournal(
  store: LocalMediaStore
): Promise<{ pending: Record<string, number>; corrupt: number }> {
  const { entries, corrupt } = await store.listJournal(10_000);
  const pending: Record<string, number> = {};
  for (const e of entries) {
    pending[e.state] = (pending[e.state] ?? 0) + 1;
  }
  return { pending, corrupt: corrupt.length };
}
