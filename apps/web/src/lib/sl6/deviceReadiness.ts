/**
 * SL6 F03 — student device readiness (advisory, on-device only, nothing is uploaded).
 * Browser integrity is NOT equivalent to native device integrity: root/jailbreak/emulator state cannot be verified in
 * a browser and is always reported as "tidak dapat diperiksa di browser".
 */
export type ReadinessLevel = 'OK' | 'WARN' | 'FAIL' | 'UNVERIFIABLE';

export interface ReadinessCheck {
  id: 'BROWSER' | 'STORAGE' | 'NETWORK' | 'SCREEN' | 'FULLSCREEN' | 'BATTERY' | 'DEVICE_INTEGRITY';
  label: string;
  level: ReadinessLevel;
  detail: string;
}

export interface ReadinessEnv {
  hasIndexedDb: boolean;
  hasCryptoSubtle: boolean;
  hasFetch: boolean;
  online: boolean;
  viewportWidth: number;
  fullscreenSupported: boolean;
  standalone: boolean;
  storageProbe: () => Promise<{ writable: boolean; quotaBytes: number | null; usageBytes: number | null }>;
  battery: () => Promise<{ level: number; charging: boolean } | null>;
}

const MIB = 1024 * 1024;

export async function evaluateDeviceReadiness(env: ReadinessEnv): Promise<ReadinessCheck[]> {
  const checks: ReadinessCheck[] = [];
  const modern = env.hasIndexedDb && env.hasCryptoSubtle && env.hasFetch;
  checks.push({
    id: 'BROWSER',
    label: 'Browser',
    level: modern ? 'OK' : 'FAIL',
    detail: modern ? 'Browser mendukung penyimpanan jawaban dan koneksi aman.' : 'Browser terlalu lama. Gunakan Chrome, Edge, Firefox, atau Safari versi terbaru.',
  });

  let storage: Awaited<ReturnType<ReadinessEnv['storageProbe']>>;
  try {
    storage = await env.storageProbe();
  } catch {
    storage = { writable: false, quotaBytes: null, usageBytes: null };
  }
  const free = storage.quotaBytes !== null && storage.usageBytes !== null ? storage.quotaBytes - storage.usageBytes : null;
  checks.push({
    id: 'STORAGE',
    label: 'Penyimpanan jawaban',
    level: !storage.writable ? 'WARN' : free !== null && free < 50 * MIB ? 'WARN' : 'OK',
    detail: !storage.writable
      ? 'Penyimpanan browser tidak dapat ditulis (mode penyamaran?). Jawaban tetap dikirim ke server, tetapi cadangan lokal tidak tersedia.'
      : free !== null && free < 50 * MIB
        ? `Ruang penyimpanan tersisa sekitar ${Math.max(0, Math.round(free / MIB))} MB. Kosongkan sebagian ruang bila memungkinkan.`
        : 'Jawaban dapat disimpan sementara di perangkat ini.',
  });

  checks.push({
    id: 'NETWORK',
    label: 'Jaringan',
    level: env.online ? 'OK' : 'WARN',
    detail: env.online ? 'Perangkat terhubung ke jaringan.' : 'Perangkat sedang offline. Sambungkan ke Wi-Fi sekolah sebelum mulai.',
  });

  checks.push({
    id: 'SCREEN',
    label: 'Ukuran layar',
    level: env.viewportWidth >= 320 ? 'OK' : 'WARN',
    detail: env.viewportWidth >= 320 ? 'Layar cukup untuk menampilkan soal.' : 'Layar sangat sempit; putar perangkat atau gunakan perangkat lain.',
  });

  checks.push({
    id: 'FULLSCREEN',
    label: 'Layar penuh',
    level: env.fullscreenSupported || env.standalone ? 'OK' : 'WARN',
    detail:
      env.fullscreenSupported || env.standalone
        ? 'Mode layar penuh tersedia.'
        : 'Browser ini tidak mendukung layar penuh (umum di iPhone). Ujian tetap berjalan; jangan berpindah aplikasi.',
  });

  let battery: Awaited<ReturnType<ReadinessEnv['battery']>> = null;
  try {
    battery = await env.battery();
  } catch {
    battery = null;
  }
  checks.push(
    battery === null
      ? { id: 'BATTERY', label: 'Baterai', level: 'UNVERIFIABLE', detail: 'Browser ini tidak memberi informasi baterai. Pastikan baterai cukup atau perangkat diisi daya.' }
      : {
          id: 'BATTERY',
          label: 'Baterai',
          level: battery.charging || battery.level >= 0.3 ? 'OK' : battery.level >= 0.15 ? 'WARN' : 'FAIL',
          detail: battery.charging
            ? `Sedang diisi daya (${Math.round(battery.level * 100)}%).`
            : `Baterai ${Math.round(battery.level * 100)}%${battery.level < 0.3 ? ' — sambungkan pengisi daya sebelum mulai.' : '.'}`,
        }
  );

  checks.push({
    id: 'DEVICE_INTEGRITY',
    label: 'Keamanan perangkat',
    level: 'UNVERIFIABLE',
    detail: 'Pemeriksaan keamanan dilakukan sesuai ketentuan pelaksanaan asesmen.',
  });
  return checks;
}

export function summarizeReadiness(checks: readonly ReadinessCheck[]): 'READY' | 'READY_WITH_NOTES' | 'NOT_READY' {
  if (checks.some((c) => c.level === 'FAIL')) return 'NOT_READY';
  if (checks.some((c) => c.level === 'WARN' || c.level === 'UNVERIFIABLE')) return 'READY_WITH_NOTES';
  return 'READY';
}

/** Real browser environment (no network calls; the storage probe writes and deletes one tiny IndexedDB record). */
export function browserReadinessEnv(): ReadinessEnv {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const doc = typeof document !== 'undefined' ? document : undefined;
  return {
    hasIndexedDb: typeof indexedDB !== 'undefined',
    hasCryptoSubtle: typeof crypto !== 'undefined' && Boolean(crypto.subtle),
    hasFetch: typeof fetch === 'function',
    online: nav ? nav.onLine !== false : true,
    viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1024,
    fullscreenSupported: Boolean(doc?.documentElement && 'requestFullscreen' in doc.documentElement),
    standalone: typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches,
    storageProbe: async () => {
      let quotaBytes: number | null = null;
      let usageBytes: number | null = null;
      try {
        const est = await nav?.storage?.estimate?.();
        quotaBytes = typeof est?.quota === 'number' ? est.quota : null;
        usageBytes = typeof est?.usage === 'number' ? est.usage : null;
      } catch {
        /* estimate unavailable */
      }
      const writable = await new Promise<boolean>((resolve) => {
        if (typeof indexedDB === 'undefined') return resolve(false);
        try {
          const req = indexedDB.open('mas_v4_readiness_probe', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('p');
          req.onerror = () => resolve(false);
          req.onsuccess = () => {
            const db = req.result;
            try {
              const tx = db.transaction('p', 'readwrite');
              tx.objectStore('p').put(Date.now(), 'probe');
              tx.oncomplete = () => {
                db.close();
                indexedDB.deleteDatabase('mas_v4_readiness_probe');
                resolve(true);
              };
              tx.onerror = () => {
                db.close();
                resolve(false);
              };
            } catch {
              db.close();
              resolve(false);
            }
          };
        } catch {
          resolve(false);
        }
      });
      return { writable, quotaBytes, usageBytes };
    },
    battery: async () => {
      const getBattery = (nav as unknown as { getBattery?: () => Promise<{ level: number; charging: boolean }> })?.getBattery;
      if (typeof getBattery !== 'function') return null;
      const b = await getBattery.call(nav);
      return { level: b.level, charging: b.charging };
    },
  };
}
