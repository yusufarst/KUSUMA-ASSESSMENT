/**
 * SL6 F03 — student device readiness (advisory, on-device only, nothing is uploaded).
 * Browser integrity is NOT equivalent to native device integrity: root/jailbreak/emulator state cannot be verified in
 * a browser and is always reported as "tidak dapat diperiksa di browser".
 */
export type ReadinessLevel = 'OK' | 'WARN' | 'FAIL' | 'UNVERIFIABLE';

export type ReadinessClassification = 'OBJECTIVE_CAPABILITY' | 'UNKNOWN_UNVERIFIABLE';

export interface ReadinessCheck {
  id:
    | 'BROWSER'
    | 'STORAGE'
    | 'NETWORK'
    | 'SCREEN'
    | 'FULLSCREEN'
    | 'BATTERY'
    | 'OS_COMPATIBILITY'
    | 'DEVICE_INTEGRITY'
    | 'PLATFORM_LIMITATIONS';
  label: string;
  level: ReadinessLevel;
  detail: string;
  recoveryHint?: string;
  classification?: ReadinessClassification;
}

export interface ReadinessEnv {
  hasIndexedDb: boolean;
  hasCryptoSubtle: boolean;
  hasFetch: boolean;
  online: boolean;
  viewportWidth: number;
  fullscreenSupported: boolean;
  standalone: boolean;
  visibilityApiSupported?: boolean;
  broadcastChannelOrStorageSupported?: boolean;
  ownPagePipControlSupported?: boolean;
  visualViewportSupported?: boolean;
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
    detail: modern
      ? 'Browser mendukung penyimpanan jawaban dan koneksi aman.'
      : 'Browser terlalu lama atau fitur penyimpanan/kripto tidak tersedia.',
    classification: 'OBJECTIVE_CAPABILITY',
    ...(modern
      ? {}
      : {
          recoveryHint:
            'Buka ulang halaman menggunakan Chrome, Edge, Firefox, atau Safari versi terbaru (nonaktifkan mode blokir skrip/penyimpanan total).',
        }),
  });

  let storage: Awaited<ReturnType<ReadinessEnv['storageProbe']>>;
  try {
    storage = await env.storageProbe();
  } catch {
    storage = { writable: false, quotaBytes: null, usageBytes: null };
  }
  const free =
    storage.quotaBytes !== null && storage.usageBytes !== null
      ? storage.quotaBytes - storage.usageBytes
      : null;
  const storageLevel: ReadinessLevel = !storage.writable
    ? 'WARN'
    : free !== null && free < 50 * MIB
      ? 'WARN'
      : 'OK';
  checks.push({
    id: 'STORAGE',
    label: 'Penyimpanan jawaban',
    level: storageLevel,
    detail: !storage.writable
      ? 'Penyimpanan browser tidak dapat ditulis (kemungkinan mode penyamaran).'
      : free !== null && free < 50 * MIB
        ? `Ruang penyimpanan tersisa sekitar ${Math.max(0, Math.round(free / MIB))} MB.`
        : 'Jawaban dapat disimpan sementara di perangkat ini.',
    classification: 'OBJECTIVE_CAPABILITY',
    ...(!storage.writable
      ? {
          recoveryHint:
            'Gunakan jendela peramban reguler (bukan Incognito/Private) agar draf lokal aman saat koneksi terputus.',
        }
      : free !== null && free < 50 * MIB
        ? {
            recoveryHint:
              'Kosongkan sebagian ruang penyimpanan perangkat agar sinkronisasi gambar soal berjalan lancar.',
          }
        : {}),
  });

  checks.push({
    id: 'NETWORK',
    label: 'Jaringan',
    level: env.online ? 'OK' : 'WARN',
    detail: env.online
      ? 'Perangkat terhubung ke jaringan.'
      : 'Perangkat sedang offline sebelum sesi dimulai.',
    classification: 'OBJECTIVE_CAPABILITY',
    ...(env.online
      ? {}
      : {
          recoveryHint: 'Sambungkan perangkat ke Wi-Fi ujian sekolah lalu tekan Periksa Ulang.',
        }),
  });

  checks.push({
    id: 'SCREEN',
    label: 'Ukuran layar',
    level: env.viewportWidth >= 320 ? 'OK' : 'WARN',
    detail:
      env.viewportWidth >= 320
        ? 'Layar cukup untuk menampilkan soal.'
        : 'Lebar viewport sangat sempit (< 320 px).',
    classification: 'OBJECTIVE_CAPABILITY',
    ...(env.viewportWidth >= 320
      ? {}
      : {
          recoveryHint:
            'Putar layar ke posisi lebih nyaman atau tutup tampilan multi-jendela sebelum menekan Mulai.',
        }),
  });

  checks.push({
    id: 'FULLSCREEN',
    label: 'Layar penuh',
    level: env.fullscreenSupported || env.standalone ? 'OK' : 'WARN',
    detail:
      env.fullscreenSupported || env.standalone
        ? 'Mode layar penuh tersedia.'
        : 'Browser ini tidak mendukung layar penuh standar (umum di iPhone/Safari).',
    classification: 'OBJECTIVE_CAPABILITY',
    ...(env.fullscreenSupported || env.standalone
      ? {}
      : {
          recoveryHint:
            'Ujian tetap dapat berjalan penuh pada area layar aman atau melalui ikon Tambahkan ke Layar Utama.',
        }),
  });

  let battery: Awaited<ReturnType<ReadinessEnv['battery']>> = null;
  try {
    battery = await env.battery();
  } catch {
    battery = null;
  }
  checks.push(
    battery === null
      ? {
          id: 'BATTERY',
          label: 'Baterai',
          level: 'UNVERIFIABLE',
          classification: 'UNKNOWN_UNVERIFIABLE',
          detail:
            'Browser ini tidak memberi informasi baterai. Pastikan baterai cukup atau perangkat diisi daya.',
        }
      : {
          id: 'BATTERY',
          label: 'Baterai',
          level: battery.charging || battery.level >= 0.3 ? 'OK' : battery.level >= 0.15 ? 'WARN' : 'FAIL',
          classification: 'OBJECTIVE_CAPABILITY',
          detail: battery.charging
            ? `Sedang diisi daya (${Math.round(battery.level * 100)}%).`
            : `Baterai ${Math.round(battery.level * 100)}%${battery.level < 0.3 ? ' — sambungkan pengisi daya sebelum mulai.' : '.'}`,
          ...(battery.charging || battery.level >= 0.3
            ? {}
            : {
                recoveryHint: 'Hubungkan pengisi daya atau powerbank agar perangkat tidak mati saat ujian.',
              }),
        }
  );

  // WP-10 #161: Capability-based OS & browser feature check (NEVER blacklists by User-Agent string).
  const hasVisibility = env.visibilityApiSupported ?? true;
  const hasTabCoord = env.broadcastChannelOrStorageSupported ?? true;
  const osCapOk = hasVisibility && hasTabCoord;
  checks.push({
    id: 'OS_COMPATIBILITY',
    label: 'Kompatibilitas fitur OS/peramban',
    level: osCapOk ? 'OK' : 'WARN',
    classification: 'OBJECTIVE_CAPABILITY',
    detail: osCapOk
      ? 'Fitur fokus halaman, penyimpanan sinkronisasi, dan kontrol tata letak responsif tersedia tanpa bergantung jenis OS.'
      : 'Sebagian API koordinator tab/visibilitas terbatas pada peramban ini; sistem otomatis memakai fallback aman.',
    ...(osCapOk
      ? {}
      : {
          recoveryHint:
            'Gunakan satu tab aktif saja selama ujian atau perbarui aplikasi peramban bawaan perangkat.',
        }),
  });

  checks.push({
    id: 'DEVICE_INTEGRITY',
    label: 'Keamanan perangkat',
    level: 'UNVERIFIABLE',
    classification: 'UNKNOWN_UNVERIFIABLE',
    detail:
      'Root/jailbreak, USB debugging, dan keutuhan OS tidak dapat diverifikasi di peramban (status UNKNOWN). Hal ini tidak pernah dianggap pelanggaran.',
  });

  checks.push({
    id: 'PLATFORM_LIMITATIONS',
    label: 'Batas pengamatan sistem',
    level: 'UNVERIFIABLE',
    classification: 'UNKNOWN_UNVERIFIABLE',
    detail:
      'Split-screen, floating window, Picture-in-Picture aplikasi lain, notifikasi/telepon, dan VPN/jaringan seluler berada di luar batas peramban dan diawasi langsung oleh Pengawas Ruang.',
  });
  return checks;
}

export function summarizeReadiness(checks: readonly ReadinessCheck[]): 'READY' | 'READY_WITH_NOTES' | 'NOT_READY' {
  if (checks.some((c) => c.level === 'FAIL')) return 'NOT_READY';
  if (checks.some((c) => c.level === 'WARN' || c.level === 'UNVERIFIABLE')) return 'READY_WITH_NOTES';
  return 'READY';
}

/** Real browser environment (feature-detection only; ZERO User-Agent blacklisting and ZERO network calls). */
export function browserReadinessEnv(): ReadinessEnv {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const doc = typeof document !== 'undefined' ? document : undefined;
  const win = typeof window !== 'undefined' ? window : undefined;
  return {
    hasIndexedDb: typeof indexedDB !== 'undefined',
    hasCryptoSubtle: typeof crypto !== 'undefined' && Boolean(crypto.subtle),
    hasFetch: typeof fetch === 'function',
    online: nav ? nav.onLine !== false : true,
    viewportWidth: win ? win.innerWidth : 1024,
    fullscreenSupported: Boolean(doc?.documentElement && 'requestFullscreen' in doc.documentElement),
    standalone: Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches),
    visibilityApiSupported: Boolean(doc && 'visibilityState' in doc),
    broadcastChannelOrStorageSupported:
      typeof BroadcastChannel === 'function' || Boolean(win && 'localStorage' in win),
    ownPagePipControlSupported: Boolean(doc && 'exitPictureInPicture' in doc),
    visualViewportSupported: Boolean(win && 'visualViewport' in win),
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
