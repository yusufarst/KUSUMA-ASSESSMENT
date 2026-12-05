import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  INACTIVE_NOTICE_SNAPSHOT,
  RevisionNoticeController,
  isUuid,
  subscribeRevisionNoticeHints,
  type NoticeControllerSnapshot,
  type RevisionNoticeControllerOptions,
} from '@/lib/sl5/studentNotices';
import { openRealtimeStream, type RealtimeStreamHandle, type RealtimeStreamOptions } from '@/lib/sl5/realtimeStream';

let defaultRealtimeOpener: ((opts: RealtimeStreamOptions) => RealtimeStreamHandle) | null = openRealtimeStream;

/** Test seam: sets the transport used when a caller passes no `realtimeOpener` (the shared test setup disables the network stream). */
export function __setDefaultRealtimeOpenerForTests(opener: ((opts: RealtimeStreamOptions) => RealtimeStreamHandle) | null): void {
  defaultRealtimeOpener = opener;
}

export interface UseRevisionNoticesArgs {
  attemptId: string | null | undefined;
  accessToken: string | null | undefined;
  enabled?: boolean;
  /** Test seam: extra controller options (request, clock, random, online/hidden probes, storage). */
  controllerOptions?: Partial<Omit<RevisionNoticeControllerOptions, 'attemptId' | 'getAccessToken'>>;
  /**
   * Realtime transport for the primary delivery path (default: the real fetch-based SSE client). Pass `null` to disable the
   * stream (polling only) or a fake in tests.
   */
  realtimeOpener?: ((opts: RealtimeStreamOptions) => RealtimeStreamHandle) | null;
}

export interface UseRevisionNoticesResult extends NoticeControllerSnapshot {
  acknowledge: (noticeId: string) => void;
  dismiss: (noticeId: string) => void;
}

const noopSubscribe = () => () => undefined;
const getInactiveSnapshot = () => INACTIVE_NOTICE_SNAPSHOT;

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * Student revision notices for one live attempt: fetch on mount, on `online`, on `visibilitychange` to visible, on
 * realtime hints (`question_revised` seen by the page's outbox poll) and on a bounded 45–90 s fallback poll that is
 * paused while offline. Renders nothing (status UNAVAILABLE) when the backend lacks the endpoint.
 */
export function useRevisionNotices({
  attemptId,
  accessToken,
  enabled = true,
  controllerOptions,
  realtimeOpener,
}: UseRevisionNoticesArgs): UseRevisionNoticesResult {
  const tokenRef = useRef<string | null | undefined>(accessToken);
  tokenRef.current = accessToken;
  const realtime = realtimeOpener === undefined ? defaultRealtimeOpener : realtimeOpener;
  const realtimeRef = useRef(realtime);
  realtimeRef.current = realtime;
  const optionsRef = useRef(controllerOptions);
  optionsRef.current = controllerOptions;

  const normalizedAttemptId = attemptId && isUuid(attemptId) ? attemptId.trim().toLowerCase() : null;
  const hasToken = Boolean(accessToken);
  const active = Boolean(enabled && normalizedAttemptId && hasToken);

  const controller = useMemo(() => {
    if (!active || !normalizedAttemptId) return null;
    return new RevisionNoticeController({
      storage: safeSessionStorage(),
      isHidden: () => typeof document !== 'undefined' && document.hidden === true,
      ...optionsRef.current,
      attemptId: normalizedAttemptId,
      getAccessToken: () => tokenRef.current ?? null,
    });
  }, [active, normalizedAttemptId]);

  useEffect(() => {
    if (!controller || !normalizedAttemptId) return;
    controller.start();
    const onOnline = () => {
      controller.onOnline();
      stream?.nudge();
    };
    const onOffline = () => controller.onOffline();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) controller.onVisible();
    };
    // Primary delivery: the server's SSE stream for this attempt (hints only; the authoritative list is always fetched).
    let stream: RealtimeStreamHandle | null = null;
    const openStream = realtimeRef.current;
    if (openStream) {
      stream = openStream({
        channel: `attempt_control:${normalizedAttemptId}`,
        getAccessToken: () => tokenRef.current ?? null,
        onEvent: () => controller.onHint(),
        onStatus: (st) => {
          controller.setRealtimeHealthy(st === 'OPEN');
          if (st === 'OPEN') controller.onHint(); // catch up on anything missed while disconnected
        },
      });
    }
    const unsubscribeHints = subscribeRevisionNoticeHints((id) => {
      if (id.trim().toLowerCase() === normalizedAttemptId) controller.onHint();
    });
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stream?.close();
      controller.stop();
      unsubscribeHints();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [controller, normalizedAttemptId]);

  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : noopSubscribe,
    controller ? controller.getSnapshot : getInactiveSnapshot,
    controller ? controller.getSnapshot : getInactiveSnapshot
  );

  const acknowledge = useCallback((noticeId: string) => controller?.resolve(noticeId, 'ACKNOWLEDGED'), [controller]);
  const dismiss = useCallback((noticeId: string) => controller?.resolve(noticeId, 'DISMISSED'), [controller]);

  return { ...snapshot, acknowledge, dismiss };
}
