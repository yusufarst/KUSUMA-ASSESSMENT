/**
 * WP-09 #106 & #107: Zero-per-click local dwell, idle, and missing-observation accumulator.
 * Never makes network requests on its own; caller piggybacks a bounded cumulative summary
 * onto existing periodic telemetry sync and before final submission.
 */
export interface DwellBatchSummaryPayload {
  observed_items: number;
  total_dwell_ms: number;
  median_dwell_ms: number;
  min_dwell_ms: number;
  observed_idle_ms: number;
  missing_intervals: number;
  offline_gaps: number;
  coverage: 'OBSERVED' | 'PARTIAL';
}

export interface ExamDwellTracker {
  enterQuestion: (idSoal: string, nowMs?: number) => void;
  recordInteraction: (nowMs?: number) => void;
  markHiddenOrOffline: (reason: 'HIDDEN' | 'OFFLINE', nowMs?: number) => void;
  markVisibleAndOnline: (nowMs?: number) => void;
  hasPendingDelta: () => boolean;
  buildBoundedSummary: (nowMs?: number) => DwellBatchSummaryPayload;
  markFlushed: (nowMs?: number) => void;
  reset: () => void;
}

export function createExamDwellTracker(options?: {
  maxItems?: number;
  idleThresholdMs?: number;
}): ExamDwellTracker {
  const maxItems = Math.max(20, Math.min(500, options?.maxItems ?? 250));
  const idleThresholdMs = Math.max(10_000, Math.min(300_000, options?.idleThresholdMs ?? 45_000));

  const dwellByItem = new Map<string, number>();
  let currentQuestionId: string | null = null;
  let lastTickMs: number | null = null;
  let lastInteractionMs: number | null = null;
  let observedIdleMs = 0;
  let missingIntervals = 0;
  let offlineGapCount = 0;
  let pausedByHidden = false;
  let pausedByOffline = false;
  let dirtyDelta = false;

  const flushActiveSlice = (nowMs: number) => {
    if (!currentQuestionId || lastTickMs === null) {
      lastTickMs = nowMs;
      return;
    }
    if (pausedByHidden || pausedByOffline) {
      lastTickMs = nowMs;
      return;
    }
    const rawDelta = Math.max(0, nowMs - lastTickMs);
    lastTickMs = nowMs;
    if (rawDelta === 0) return;

    // Very large jump (> 15 min without visibility/offline hook) indicates sleep/suspended timer -> count as missing interval
    if (rawDelta > 900_000) {
      missingIntervals += 1;
      dirtyDelta = true;
      return;
    }

    if (dwellByItem.has(currentQuestionId) || dwellByItem.size < maxItems) {
      dwellByItem.set(currentQuestionId, (dwellByItem.get(currentQuestionId) ?? 0) + rawDelta);
      dirtyDelta = true;
    }

    if (lastInteractionMs !== null) {
      const idleElapsed = nowMs - lastInteractionMs;
      if (idleElapsed > idleThresholdMs) {
        const idleSlice = Math.min(rawDelta, idleElapsed - idleThresholdMs);
        if (idleSlice > 0) {
          observedIdleMs += idleSlice;
          dirtyDelta = true;
        }
      }
    }
  };

  return {
    enterQuestion(idSoal, nowMs = Date.now()) {
      const cleanId = idSoal.trim();
      if (!cleanId) return;
      flushActiveSlice(nowMs);
      if (currentQuestionId !== cleanId) {
        currentQuestionId = cleanId;
        if (!dwellByItem.has(cleanId) && dwellByItem.size < maxItems) {
          dwellByItem.set(cleanId, 0);
        }
        lastTickMs = nowMs;
        lastInteractionMs = nowMs;
        dirtyDelta = true;
      }
    },

    recordInteraction(nowMs = Date.now()) {
      flushActiveSlice(nowMs);
      lastInteractionMs = nowMs;
      dirtyDelta = true;
    },

    markHiddenOrOffline(reason, nowMs = Date.now()) {
      flushActiveSlice(nowMs);
      if (reason === 'HIDDEN' && !pausedByHidden) {
        pausedByHidden = true;
        missingIntervals += 1;
        dirtyDelta = true;
      } else if (reason === 'OFFLINE' && !pausedByOffline) {
        pausedByOffline = true;
        offlineGapCount += 1;
        missingIntervals += 1;
        dirtyDelta = true;
      }
      lastTickMs = nowMs;
    },

    markVisibleAndOnline(nowMs = Date.now()) {
      pausedByHidden = false;
      pausedByOffline = typeof navigator !== 'undefined' ? navigator.onLine === false : false;
      lastTickMs = nowMs;
      lastInteractionMs = nowMs;
    },

    hasPendingDelta() {
      return dirtyDelta;
    },

    buildBoundedSummary(nowMs = Date.now()): DwellBatchSummaryPayload {
      flushActiveSlice(nowMs);
      const values = Array.from(dwellByItem.values())
        .map((v) => Math.max(0, Math.round(v)))
        .filter((v) => v > 0)
        .sort((a, b) => a - b);

      const count = values.length;
      const total = values.reduce((acc, v) => acc + v, 0);
      const median =
        count === 0
          ? 0
          : count % 2 === 1
            ? values[(count - 1) / 2]!
            : Math.round((values[count / 2 - 1]! + values[count / 2]!) / 2);
      const min = count > 0 ? values[0]! : 0;

      return {
        observed_items: count,
        total_dwell_ms: total,
        median_dwell_ms: median,
        min_dwell_ms: min,
        observed_idle_ms: Math.max(0, Math.round(observedIdleMs)),
        missing_intervals: missingIntervals,
        offline_gaps: offlineGapCount,
        coverage: missingIntervals > 0 || offlineGapCount > 0 ? 'PARTIAL' : 'OBSERVED',
      };
    },

    markFlushed() {
      dirtyDelta = false;
    },

    reset() {
      dwellByItem.clear();
      currentQuestionId = null;
      lastTickMs = null;
      lastInteractionMs = null;
      observedIdleMs = 0;
      missingIntervals = 0;
      offlineGapCount = 0;
      pausedByHidden = false;
      pausedByOffline = false;
      dirtyDelta = false;
    },
  };
}
