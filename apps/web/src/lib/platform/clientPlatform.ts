/**
 * SL6A shared client protocol — platform identity and HONEST device-integrity signals.
 *
 * Native MlatiGrade shells (Android WebView, Windows WebView2, iOS/iPadOS/macOS WKWebView — SL6B–SL6E) inject
 * `window.MlatiGradeNative` before the page loads. A plain browser or PWA can NOT prove device integrity (root,
 * debugger, screen capture, kiosk/lock state), so those signals are reported as `UNVERIFIABLE_IN_BROWSER` — never as
 * "pass". Only bounded, non-invasive booleans/enums are ever collected (no camera, microphone, screenshots,
 * keystrokes, app inventories, location or personal files); the server rejects invasive keys as well
 * (`assertNoInvasiveSurveillancePayload`).
 */
export type ClientPlatformType = 'WEB_BROWSER' | 'PWA' | 'ANDROID_APP' | 'IOS_APP' | 'WINDOWS_APP' | 'MACOS_APP';
export type IntegrityLevel = 'NATIVE_ATTESTED' | 'NATIVE_UNATTESTED' | 'BROWSER_UNVERIFIABLE';
export type IntegritySignalValue = boolean | 'UNVERIFIABLE_IN_BROWSER' | 'UNAVAILABLE_ON_PLATFORM';

/** Allow-listed signal names (anything else from a native shell is dropped). */
export const INTEGRITY_SIGNAL_KEYS = [
  'rooted_or_jailbroken',
  'debugger_attached',
  'developer_options_enabled',
  'usb_debugging_enabled',
  'emulator_detected',
  'screen_capture_blocked',
  'lock_task_active',
  'assessment_mode_active',
  'secure_tls_only',
] as const;
export type IntegritySignalKey = (typeof INTEGRITY_SIGNAL_KEYS)[number];

export interface MlatiGradeNativeBridge {
  platform: Exclude<ClientPlatformType, 'WEB_BROWSER' | 'PWA'>;
  appVersion: string;
  /** True only when the OS/vendor attestation (e.g. Play Integrity, App Attest) verified this install. */
  attested?: boolean;
  getIntegritySignals?: () => Promise<Partial<Record<string, unknown>>> | Partial<Record<string, unknown>>;
}

export interface ClientIntegrityReport {
  clientType: ClientPlatformType;
  level: IntegrityLevel;
  appVersion: string | null;
  signals: Record<IntegritySignalKey, IntegritySignalValue>;
}

const NATIVE_PLATFORMS: ReadonlySet<string> = new Set(['ANDROID_APP', 'IOS_APP', 'WINDOWS_APP', 'MACOS_APP']);

function readBridge(win: Window & typeof globalThis): MlatiGradeNativeBridge | null {
  const b = (win as unknown as { MlatiGradeNative?: unknown }).MlatiGradeNative;
  if (!b || typeof b !== 'object') return null;
  const bridge = b as Partial<MlatiGradeNativeBridge>;
  if (typeof bridge.platform !== 'string' || !NATIVE_PLATFORMS.has(bridge.platform)) return null;
  return {
    platform: bridge.platform,
    appVersion: typeof bridge.appVersion === 'string' ? bridge.appVersion.slice(0, 32) : 'unknown',
    attested: bridge.attested === true,
    ...(typeof bridge.getIntegritySignals === 'function' ? { getIntegritySignals: bridge.getIntegritySignals.bind(bridge) } : {}),
  };
}

export function detectClientPlatform(win: Window & typeof globalThis = window): ClientPlatformType {
  const bridge = readBridge(win);
  if (bridge) return bridge.platform;
  try {
    if (win.matchMedia?.('(display-mode: standalone)').matches) return 'PWA';
  } catch {
    // ignore
  }
  return 'WEB_BROWSER';
}

export async function collectClientIntegrity(win: Window & typeof globalThis = window): Promise<ClientIntegrityReport> {
  const bridge = readBridge(win);
  const signals = Object.fromEntries(INTEGRITY_SIGNAL_KEYS.map((k) => [k, 'UNVERIFIABLE_IN_BROWSER'])) as Record<IntegritySignalKey, IntegritySignalValue>;
  if (!bridge) {
    return { clientType: detectClientPlatform(win), level: 'BROWSER_UNVERIFIABLE', appVersion: null, signals };
  }
  let raw: Partial<Record<string, unknown>> = {};
  try {
    raw = (await bridge.getIntegritySignals?.()) ?? {};
  } catch {
    raw = {};
  }
  for (const key of INTEGRITY_SIGNAL_KEYS) {
    const v = raw[key];
    signals[key] = typeof v === 'boolean' ? v : 'UNAVAILABLE_ON_PLATFORM';
  }
  return { clientType: bridge.platform, level: bridge.attested ? 'NATIVE_ATTESTED' : 'NATIVE_UNATTESTED', appVersion: bridge.appVersion, signals };
}

/** Human-readable Indonesian summary for proctors (never claims more than the platform can prove). */
export function describeIntegrity(report: ClientIntegrityReport): string {
  if (report.level === 'BROWSER_UNVERIFIABLE') {
    return 'Peramban web/PWA: integritas perangkat tidak dapat diverifikasi; gunakan pengawasan langsung sesuai prosedur.';
  }
  return report.level === 'NATIVE_ATTESTED'
    ? 'Aplikasi KUSUMA ASSESSMENT terverifikasi oleh sistem operasi.'
    : 'Aplikasi KUSUMA ASSESSMENT belum terverifikasi oleh sistem operasi; sinyal perangkat bersifat informatif.';
}

/**
 * WP-10 (#140, #150-#153, #157, #163, #165): Explicit browser/PWA boundary statements.
 * Missing attestation or unverifiable OS states NEVER trigger automatic penalties or violations.
 */
export const BROWSER_UNVERIFIABLE_BOUNDARIES: readonly string[] = Object.freeze([
  'Status root/jailbreak, USB debugging (ADB), atau emulator tidak dapat diverifikasi oleh peramban web standar.',
  'Layar terbelah (split screen), jendela mengambang (floating window), dan Picture-in-Picture dari aplikasi lain tidak dapat dideteksi secara pasti dari dalam peramban.',
  'Panggilan telepon, notifikasi sistem operasi, penggunaan VPN/proxy, maupun akses data seluler pribadi berada di luar kendali peramban.',
  'Status UNKNOWN atau UNAVAILABLE selalu dicatat secara netral dan tidak pernah dijadikan pelanggaran ujian.',
]);
