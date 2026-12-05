import { describe, expect, it } from 'vitest';
import { INTEGRITY_SIGNAL_KEYS, collectClientIntegrity, describeIntegrity, detectClientPlatform } from '@/lib/platform/clientPlatform';

type Win = Window & typeof globalThis;
const fakeWindow = (extra: Record<string, unknown>, standalone = false): Win =>
  ({
    matchMedia: (q: string) => ({ matches: standalone && q.includes('standalone') }),
    ...extra,
  }) as unknown as Win;

describe('SL6A client platform & honest integrity signals', () => {
  it('a plain browser never reports device integrity as passed', async () => {
    const report = await collectClientIntegrity(fakeWindow({}));
    expect(report.clientType).toBe('WEB_BROWSER');
    expect(report.level).toBe('BROWSER_UNVERIFIABLE');
    expect(Object.values(report.signals).every((v) => v === 'UNVERIFIABLE_IN_BROWSER')).toBe(true);
    expect(describeIntegrity(report)).toContain('tidak dapat diverifikasi');
  });

  it('detects an installed PWA but still treats integrity as unverifiable', async () => {
    expect(detectClientPlatform(fakeWindow({}, true))).toBe('PWA');
    expect((await collectClientIntegrity(fakeWindow({}, true))).level).toBe('BROWSER_UNVERIFIABLE');
  });

  it('accepts only allow-listed boolean signals from a native shell and drops invasive or unknown data', async () => {
    const report = await collectClientIntegrity(
      fakeWindow({
        MlatiGradeNative: {
          platform: 'ANDROID_APP',
          appVersion: '1.0.0',
          attested: false,
          getIntegritySignals: () => ({ rooted_or_jailbroken: false, lock_task_active: true, camera_snapshot: 'xxx', gps_coordinates: [1, 2], debugger_attached: 'maybe' }),
        },
      })
    );
    expect(report).toMatchObject({ clientType: 'ANDROID_APP', level: 'NATIVE_UNATTESTED', appVersion: '1.0.0' });
    expect(Object.keys(report.signals).sort()).toEqual([...INTEGRITY_SIGNAL_KEYS].sort());
    expect(report.signals.rooted_or_jailbroken).toBe(false);
    expect(report.signals.lock_task_active).toBe(true);
    expect(report.signals.debugger_attached).toBe('UNAVAILABLE_ON_PLATFORM');
    expect(JSON.stringify(report)).not.toMatch(/camera|gps/);
  });

  it('ignores a forged bridge with an unknown platform', () => {
    expect(detectClientPlatform(fakeWindow({ MlatiGradeNative: { platform: 'HACKED', appVersion: '9' } }))).toBe('WEB_BROWSER');
  });
});
