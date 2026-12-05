// Authoritative monotonic clock anchored to server_now RPC timestamps + performance.now().
// Immune to local OS clock manipulation (Date.now() drift/rollback cannot extend an exam).

let anchorServerEpochMs: number | null = null;
let anchorPerfNowMs = 0;

function nowMonotonicMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function updateServerClockAnchor(serverNowIso: string | undefined | null): void {
  if (!serverNowIso) return;
  const parsed = Date.parse(serverNowIso);
  if (Number.isNaN(parsed)) return;

  // Reject stale out-of-order server timestamps that would roll authoritative clock backward > 1s
  if (anchorServerEpochMs !== null) {
    const currentEstimatedNow = getAuthoritativeServerNowMs();
    if (parsed < currentEstimatedNow - 1000) {
      return;
    }
  }

  anchorServerEpochMs = parsed;
  anchorPerfNowMs = nowMonotonicMs();
}

export function isServerClockAnchored(): boolean {
  return anchorServerEpochMs !== null;
}

export function resetServerClockForTest(): void {
  anchorServerEpochMs = null;
  anchorPerfNowMs = 0;
}

export function getAuthoritativeServerNowMs(): number {
  if (anchorServerEpochMs === null) {
    return Date.now();
  }
  const elapsed = Math.max(0, nowMonotonicMs() - anchorPerfNowMs);
  return Math.round(anchorServerEpochMs + elapsed);
}

export function computeRemainingSeconds(deadlineAtIso: string | null | undefined): number {
  if (!deadlineAtIso) return 0;
  const deadlineMs = Date.parse(deadlineAtIso);
  if (Number.isNaN(deadlineMs)) return 0;
  const diffMs = deadlineMs - getAuthoritativeServerNowMs();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / 1000);
}

export function computeGraceRemainingSeconds(graceUntilIso: string | null | undefined): number {
  if (!graceUntilIso) return 25;
  const graceMs = Date.parse(graceUntilIso);
  if (Number.isNaN(graceMs)) return 25;
  const diffMs = graceMs - getAuthoritativeServerNowMs();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / 1000);
}
