/**
 * Shared spreadsheet security, memory/JSDOM blob safety, and INP main-thread yielding helpers.
 */

const FORMULA_INJECTION_RE = /^\s*[=+\-@\t\r]/;

export function isFormulaInjectionHazard(raw: string): boolean {
  return FORMULA_INJECTION_RE.test(raw);
}

/**
 * Neutralizes CSV / Excel formula injection (DDE / CWE-1236) while preserving non-empty text
 * and leading zeros (NIS, session/room/package IDs) when written with String cell typing.
 */
export function sanitizeSpreadsheetTextCell(value: unknown): string {
  const str = String(value ?? '');
  if (!str) return '';
  if (FORMULA_INJECTION_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Yields back to the browser event loop using `scheduler.yield()` when available,
 * falling back to `setTimeout(0)` so bulk import/export stays responsive (INP <= 200ms).
 */
export async function yieldToMainThread(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('Proses dibatalkan oleh pengguna.', 'AbortError');
  }
  const nav = globalThis as unknown as {
    scheduler?: { yield?: () => Promise<void> };
  };
  if (typeof nav.scheduler?.yield === 'function') {
    await nav.scheduler.yield();
  } else {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  if (signal?.aborted) {
    throw new DOMException('Proses dibatalkan oleh pengguna.', 'AbortError');
  }
}

export async function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('Gagal membaca isi berkas biner.'));
      reader.readAsArrayBuffer(blob);
    });
  }
  return new Response(blob).arrayBuffer();
}

export async function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') {
    return blob.text();
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('Gagal membaca isi berkas teks.'));
      reader.readAsText(blob);
    });
  }
  return new Response(blob).text();
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
