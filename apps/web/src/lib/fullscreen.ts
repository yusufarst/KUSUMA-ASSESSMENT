// Production-safe fullscreen and standalone PWA display helpers.

interface WebkitDocument extends Document {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
}

interface WebkitHTMLElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface StandaloneNavigator extends Navigator {
  standalone?: boolean;
}

let lastFullscreenTransitionMs = 0;

function markFullscreenTransition(): void {
  lastFullscreenTransitionMs = Date.now();
}

export function getLastFullscreenTransitionMs(): number {
  return lastFullscreenTransitionMs;
}

export function recordFullscreenTransitionEvent(): void {
  markFullscreenTransition();
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const standaloneMq = window.matchMedia?.('(display-mode: standalone)').matches ?? false;
    const fullscreenMq = window.matchMedia?.('(display-mode: fullscreen)').matches ?? false;
    const iosStandalone = Boolean((window.navigator as StandaloneNavigator).standalone);
    return standaloneMq || fullscreenMq || iosStandalone;
  } catch {
    return false;
  }
}

export function isFullscreenSupported(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as WebkitDocument;
  const el = document.documentElement as WebkitHTMLElement | null;
  if (!el) return false;
  return Boolean(
    (doc.fullscreenEnabled || doc.webkitFullscreenEnabled) &&
      (typeof el.requestFullscreen === 'function' || typeof el.webkitRequestFullscreen === 'function')
  );
}

export function isCurrentlyFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as WebkitDocument;
  return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
}

/**
 * Requests browser fullscreen synchronously inside an explicit user gesture.
 * Gracefully resolves to `false` on unsupported browsers (e.g., iOS Safari) without blocking exams.
 */
export async function requestExamFullscreen(): Promise<boolean> {
  if (isCurrentlyFullscreen() || isStandaloneDisplayMode()) {
    return true;
  }
  if (!isFullscreenSupported()) {
    return false;
  }

  const el = document.documentElement as WebkitHTMLElement;
  markFullscreenTransition();

  try {
    if (typeof el.requestFullscreen === 'function') {
      try {
        await el.requestFullscreen({ navigationUI: 'hide' });
      } catch {
        await el.requestFullscreen();
      }
      markFullscreenTransition();
      return isCurrentlyFullscreen();
    }
    if (typeof el.webkitRequestFullscreen === 'function') {
      await Promise.resolve(el.webkitRequestFullscreen());
      markFullscreenTransition();
      return isCurrentlyFullscreen();
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Safely exits fullscreen when leaving/submitting an exam without throwing on unsupported browsers.
 */
export async function exitExamFullscreen(): Promise<void> {
  if (typeof document === 'undefined' || !isCurrentlyFullscreen()) return;
  const doc = document as WebkitDocument & {
    exitFullscreen?: () => Promise<void> | void;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  markFullscreenTransition();
  try {
    if (typeof doc.exitFullscreen === 'function') {
      await Promise.resolve(doc.exitFullscreen());
    } else if (typeof doc.webkitExitFullscreen === 'function') {
      await Promise.resolve(doc.webkitExitFullscreen());
    }
  } catch {
    // Ignore browser fullscreen exit errors
  } finally {
    markFullscreenTransition();
  }
}
