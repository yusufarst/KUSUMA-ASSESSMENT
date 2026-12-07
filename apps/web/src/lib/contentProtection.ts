export type ContentDeterrenceSignal =
  | 'COPY_BLOCKED'
  | 'CUT_BLOCKED'
  | 'CONTEXTMENU_BLOCKED'
  | 'DRAG_BLOCKED'
  | 'SHORTCUT_PRINT_BLOCKED'
  | 'SHORTCUT_SAVE_BLOCKED'
  | 'SHORTCUT_VIEW_SOURCE_BLOCKED'
  | 'SHORTCUT_DEVTOOLS_BLOCKED'
  | 'SHORTCUT_COPY_BLOCKED'
  | 'PRINT_BEFORE';

export interface OfficialExamProtectionOptions {
  enabled: boolean;
  onDeterrenceSignal?: (signal: ContentDeterrenceSignal) => void;
  onPrintStateChange?: (printing: boolean) => void;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const ZOOM_KEYS = new Set(['=', '+', '-', '_', '0']);

function resolveEventElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null;
  if ('nodeType' in target) {
    const node = target as Node;
    if (node.nodeType === 1) return node as Element;
    if (node.nodeType === 3) return node.parentElement;
  }
  return null;
}

/**
 * Returns true if the target sits inside a form field or editable surface so
 * credential typing, password managers, paste into login inputs, and exam text fields
 * continue working seamlessly.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = resolveEventElement(target);
  if (!el) return false;
  if (typeof (el as HTMLElement).isContentEditable === 'boolean' && (el as HTMLElement).isContentEditable) {
    return true;
  }
  if (typeof el.closest === 'function') {
    return el.closest(EDITABLE_SELECTOR) !== null;
  }
  return false;
}

function isWithinProtectedRoot(rootEl: HTMLElement, target: EventTarget | null): boolean {
  const el = resolveEventElement(target);
  if (!el) return false;
  return rootEl.contains(el);
}

/**
 * Attaches layered browser content deterrence onto a scoped OFFICIAL exam surface.
 * - Preserves zoom shortcuts (`Ctrl/Cmd` + `=`/`+`/`-`/`0`), keyboard navigation, screen readers,
 *   and editable form inputs.
 * - Never executes `debugger` loops or consumes violation strikes from keyboard shortcuts.
 */
export function attachOfficialExamProtection(
  rootEl: HTMLElement,
  options: OfficialExamProtectionOptions
): () => void {
  if (!options.enabled || typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }

  const blockNonEditableEvent = (
    e: Event,
    signal?: ContentDeterrenceSignal
  ): void => {
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    if (signal) {
      options.onDeterrenceSignal?.(signal);
    }
  };

  const onCopy = (e: Event) => blockNonEditableEvent(e, 'COPY_BLOCKED');
  const onCut = (e: Event) => blockNonEditableEvent(e, 'CUT_BLOCKED');
  const onDragStart = (e: Event) => blockNonEditableEvent(e, 'DRAG_BLOCKED');
  const onContextMenu = (e: Event) => blockNonEditableEvent(e, 'CONTEXTMENU_BLOCKED');
  const onSelectStart = (e: Event) => blockNonEditableEvent(e);

  const onKeyDown = (e: KeyboardEvent) => {
    // Allow IME composition and accessibility zoom shortcuts unconditionally
    if (e.isComposing) return;
    const hasPrimaryModifier = e.ctrlKey || e.metaKey;

    if (hasPrimaryModifier && ZOOM_KEYS.has(e.key)) {
      return;
    }

    if (e.key === 'F12') {
      e.preventDefault();
      options.onDeterrenceSignal?.('SHORTCUT_DEVTOOLS_BLOCKED');
      return;
    }

    if (!hasPrimaryModifier) return;
    const lowerKey = e.key.toLowerCase();

    if (e.shiftKey && ['i', 'j', 'c', 'k'].includes(lowerKey)) {
      e.preventDefault();
      options.onDeterrenceSignal?.('SHORTCUT_DEVTOOLS_BLOCKED');
      return;
    }

    if (lowerKey === 'p') {
      e.preventDefault();
      options.onDeterrenceSignal?.('SHORTCUT_PRINT_BLOCKED');
      return;
    }

    if (lowerKey === 's') {
      e.preventDefault();
      options.onDeterrenceSignal?.('SHORTCUT_SAVE_BLOCKED');
      return;
    }

    if (lowerKey === 'u') {
      e.preventDefault();
      options.onDeterrenceSignal?.('SHORTCUT_VIEW_SOURCE_BLOCKED');
      return;
    }

    // Outside editable targets, deter copying/selecting exam items
    if (!isEditableTarget(e.target) && isWithinProtectedRoot(rootEl, e.target)) {
      if (lowerKey === 'c' || lowerKey === 'x' || lowerKey === 'a') {
        e.preventDefault();
        if (lowerKey === 'c' || lowerKey === 'x') {
          options.onDeterrenceSignal?.('SHORTCUT_COPY_BLOCKED');
        }
      }
    }
  };

  const onBeforePrint = () => {
    options.onPrintStateChange?.(true);
    options.onDeterrenceSignal?.('PRINT_BEFORE');
  };

  const onAfterPrint = () => {
    options.onPrintStateChange?.(false);
  };

  rootEl.addEventListener('copy', onCopy);
  rootEl.addEventListener('cut', onCut);
  rootEl.addEventListener('dragstart', onDragStart);
  rootEl.addEventListener('contextmenu', onContextMenu);
  rootEl.addEventListener('selectstart', onSelectStart);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('beforeprint', onBeforePrint);
  window.addEventListener('afterprint', onAfterPrint);

  return () => {
    rootEl.removeEventListener('copy', onCopy);
    rootEl.removeEventListener('cut', onCut);
    rootEl.removeEventListener('dragstart', onDragStart);
    rootEl.removeEventListener('contextmenu', onContextMenu);
    rootEl.removeEventListener('selectstart', onSelectStart);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('beforeprint', onBeforePrint);
    window.removeEventListener('afterprint', onAfterPrint);
  };
}

/**
 * Applies scoped non-input copy/select/contextmenu/drag protection on the login view (#128).
 * Strictly preserves `<input>`, `<textarea>`, `paste`, password managers, and accessibility controls.
 */
export function attachLoginNonInputProtection(rootEl: HTMLElement): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const blockNonInput = (e: Event) => {
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || isEditableTarget(e.target)) return;
    const hasPrimaryModifier = e.ctrlKey || e.metaKey;
    if (!hasPrimaryModifier) return;
    if (ZOOM_KEYS.has(e.key)) return;
    const lowerKey = e.key.toLowerCase();
    if (lowerKey === 'c' || lowerKey === 'x' || lowerKey === 'a' || lowerKey === 's') {
      e.preventDefault();
    }
  };

  rootEl.addEventListener('copy', blockNonInput);
  rootEl.addEventListener('cut', blockNonInput);
  rootEl.addEventListener('dragstart', blockNonInput);
  rootEl.addEventListener('contextmenu', blockNonInput);
  rootEl.addEventListener('selectstart', blockNonInput);
  rootEl.addEventListener('keydown', onKeyDown);

  return () => {
    rootEl.removeEventListener('copy', blockNonInput);
    rootEl.removeEventListener('cut', blockNonInput);
    rootEl.removeEventListener('dragstart', blockNonInput);
    rootEl.removeEventListener('contextmenu', blockNonInput);
    rootEl.removeEventListener('selectstart', blockNonInput);
    rootEl.removeEventListener('keydown', onKeyDown);
  };
}
