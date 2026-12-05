import '@testing-library/jest-dom';
import { beforeAll, beforeEach, afterEach } from 'vitest';
import { __setDefaultRealtimeOpenerForTests } from '@/lib/sl5/useRevisionNotices';
import { cleanup, configure } from '@testing-library/react';

// Staff pages are React.lazy route chunks: the first render after a cold transform can exceed the 1 s default wait.
// A longer ceiling only affects waits that would otherwise fail; it does not relax any assertion.
configure({ asyncUtilTimeout: 6000 });

beforeAll(() => {
  // JSDOM does not fully implement HTMLDialogElement.showModal/close natively
  if (typeof HTMLDialogElement !== 'undefined') {
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close(returnValue?: string) {
        if (returnValue !== undefined) {
          this.returnValue = returnValue;
        }
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
      };
    }
  }

  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }
});

// SL6: the network realtime (SSE) transport is opt-in per test; the default test transport is polling-only so
// call-count assertions stay deterministic. Tests that exercise realtime pass an explicit opener.
beforeEach(() => {
  __setDefaultRealtimeOpenerForTests(null);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});
