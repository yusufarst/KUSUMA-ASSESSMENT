import type { ProctorParticipantStatus } from '@/types/domain';

export type MonitoringSemanticStatus =
  | 'BELUM_MULAI'
  | 'SEDANG_MENGERJAKAN'
  | 'BUTUH_BANTUAN'
  | 'PERINGATAN'
  | 'TERKUNCI'
  | 'KONEKSI_TERPUTUS'
  | 'MENGHUBUNGKAN_KEMBALI'
  | 'SUDAH_SELESAI'
  | 'DIHENTIKAN'
  | 'DATA_KEDALUWARSA';

export type MonitoringLegendCategory =
  | 'BELUM_MULAI'
  | 'MENGERJAKAN'
  | 'SELESAI'
  | 'PERINGATAN'
  | 'PERLU_TINDAKAN';

export type MonitoringTone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';

export type MonitoringIconId =
  | 'clock'
  | 'pencil'
  | 'alert-circle'
  | 'alert-triangle'
  | 'lock'
  | 'wifi-off'
  | 'refresh-cw'
  | 'check-circle'
  | 'x-circle'
  | 'help-circle';

export interface MonitoringStatusInput {
  readonly status?: ProctorParticipantStatus | string | null;
  readonly attemptStatus?: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT' | string | null;
  readonly isBlocked?: boolean | null;
  readonly isStopped?: boolean | null;
  readonly pendingReason?: string | null;
  readonly pendingGraceUntil?: string | null;
  readonly violationCount?: number | null;
  readonly lastHeartbeatAt?: string | null;
  readonly serverNowMs?: number | null;
  /** Set ONLY when server supplies an authoritative reconnect state; never invented client-side. */
  readonly authoritativeReconnecting?: boolean | null;
  /** True when the monitoring client itself has stale/unverified data (connectivity interruption). */
  readonly clientDataStale?: boolean | null;
}

export interface ResolvedMonitoringStatus {
  readonly code: MonitoringSemanticStatus;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: MonitoringTone;
  readonly icon: MonitoringIconId;
  readonly legendCategory: MonitoringLegendCategory;
  readonly listPriority: number;
  readonly needsImmediateAttention: boolean;
  readonly isTerminal: boolean;
  readonly isWorking: boolean;
  readonly dimensions: {
    readonly lifecycle: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'TIMED_OUT' | 'STOPPED';
    readonly assistance: 'NONE' | 'LOCKED' | 'NEED_REENTRY_CODE';
    readonly incidentCount: number;
    readonly graceActive: boolean;
    readonly connectivity: 'ONLINE' | 'DISCONNECTED' | 'RECONNECTING' | 'UNKNOWN';
    readonly freshness: 'FRESH' | 'STALE';
  };
  /** Semantic high-contrast (>= 4.5:1 WCAG 2.2 AA) classes following Nordic Navy — Pure White Edition. */
  readonly cardClass: string;
  readonly numberClass: string;
  readonly statusTextClass: string;
  readonly iconClass: string;
}

/** Student heartbeat staleness threshold (ms) for active IN_PROGRESS attempts. */
export const STUDENT_HEARTBEAT_DISCONNECT_MS = 90_000;

export const MONITORING_LEGEND_ITEMS: ReadonlyArray<{
  readonly category: MonitoringLegendCategory;
  readonly label: string;
  readonly dotClass: string;
}> = Object.freeze([
  { category: 'BELUM_MULAI', label: 'Belum mulai', dotClass: 'bg-[#64748B]' },
  { category: 'MENGERJAKAN', label: 'Mengerjakan', dotClass: 'bg-[#344D67]' },
  { category: 'SELESAI', label: 'Selesai', dotClass: 'bg-[#28784F]' },
  { category: 'PERINGATAN', label: 'Peringatan', dotClass: 'bg-[#986715]' },
  { category: 'PERLU_TINDAKAN', label: 'Perlu tindakan', dotClass: 'bg-[#B33D42]' },
]);

const VISUAL_SPECS: Record<
  MonitoringSemanticStatus,
  Omit<ResolvedMonitoringStatus, 'code' | 'dimensions'>
> = {
  BELUM_MULAI: {
    label: 'Belum Mulai',
    shortLabel: 'Belum Mulai',
    tone: 'neutral',
    icon: 'clock',
    legendCategory: 'BELUM_MULAI',
    listPriority: 5,
    needsImmediateAttention: false,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#CBD5E1] bg-[#FFFFFF]',
    numberClass: 'text-[#556275]',
    statusTextClass: 'text-[#556275]',
    iconClass: 'text-[#556275]',
  },
  SEDANG_MENGERJAKAN: {
    label: 'Sedang Mengerjakan',
    shortLabel: 'Mengerjakan',
    tone: 'brand',
    icon: 'pencil',
    legendCategory: 'MENGERJAKAN',
    listPriority: 4,
    needsImmediateAttention: false,
    isTerminal: false,
    isWorking: true,
    cardClass: 'border-[#344D67]/45 bg-[#DFE8F1]',
    numberClass: 'text-[#344D67]',
    statusTextClass: 'text-[#344D67]',
    iconClass: 'text-[#344D67]',
  },
  BUTUH_BANTUAN: {
    label: 'Butuh Bantuan',
    shortLabel: 'Butuh Bantuan',
    tone: 'danger',
    icon: 'alert-circle',
    legendCategory: 'PERLU_TINDAKAN',
    listPriority: 1,
    needsImmediateAttention: true,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#B33D42] bg-[#FBEBEC]',
    numberClass: 'text-[#991B1B]',
    statusTextClass: 'text-[#991B1B]',
    iconClass: 'text-[#B33D42]',
  },
  TERKUNCI: {
    label: 'Terkunci (Butuh Buka Blokir)',
    shortLabel: 'Terkunci',
    tone: 'danger',
    icon: 'lock',
    legendCategory: 'PERLU_TINDAKAN',
    listPriority: 0,
    needsImmediateAttention: true,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#B33D42] bg-[#FBEBEC]',
    numberClass: 'text-[#991B1B]',
    statusTextClass: 'text-[#991B1B]',
    iconClass: 'text-[#B33D42]',
  },
  PERINGATAN: {
    label: 'Peringatan (Tenggang 25 Detik)',
    shortLabel: 'Peringatan',
    tone: 'warning',
    icon: 'alert-triangle',
    legendCategory: 'PERINGATAN',
    listPriority: 2,
    needsImmediateAttention: true,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#986715]/75 bg-[#FFF5E3]',
    numberClass: 'text-[#7C4F0B]',
    statusTextClass: 'text-[#7C4F0B]',
    iconClass: 'text-[#986715]',
  },
  KONEKSI_TERPUTUS: {
    label: 'Koneksi Terputus',
    shortLabel: 'Koneksi Terputus',
    tone: 'warning',
    icon: 'wifi-off',
    legendCategory: 'PERINGATAN',
    listPriority: 3,
    needsImmediateAttention: false,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#986715]/75 border-dashed bg-[#FFF5E3]',
    numberClass: 'text-[#7C4F0B]',
    statusTextClass: 'text-[#7C4F0B]',
    iconClass: 'text-[#986715]',
  },
  MENGHUBUNGKAN_KEMBALI: {
    label: 'Menghubungkan Kembali',
    shortLabel: 'Menyambung...',
    tone: 'info',
    icon: 'refresh-cw',
    legendCategory: 'MENGERJAKAN',
    listPriority: 3,
    needsImmediateAttention: false,
    isTerminal: false,
    isWorking: true,
    cardClass: 'border-[#344D67]/50 bg-[#DFE8F1]',
    numberClass: 'text-[#344D67]',
    statusTextClass: 'text-[#344D67]',
    iconClass: 'text-[#344D67]',
  },
  SUDAH_SELESAI: {
    label: 'Sudah Selesai',
    shortLabel: 'Sudah Selesai',
    tone: 'success',
    icon: 'check-circle',
    legendCategory: 'SELESAI',
    listPriority: 6,
    needsImmediateAttention: false,
    isTerminal: true,
    isWorking: false,
    cardClass: 'border-[#28784F]/60 bg-[#EAF5EE]',
    numberClass: 'text-[#1E603E]',
    statusTextClass: 'text-[#1E603E]',
    iconClass: 'text-[#28784F]',
  },
  DIHENTIKAN: {
    label: 'Dihentikan',
    shortLabel: 'Dihentikan',
    tone: 'danger',
    icon: 'x-circle',
    legendCategory: 'PERLU_TINDAKAN',
    listPriority: 7,
    needsImmediateAttention: false,
    isTerminal: true,
    isWorking: false,
    cardClass: 'border-[#B33D42] border-l-[3px] bg-[#FBEBEC]',
    numberClass: 'text-[#881337]',
    statusTextClass: 'text-[#881337]',
    iconClass: 'text-[#9F1239]',
  },
  DATA_KEDALUWARSA: {
    label: 'Belum Terverifikasi / Data Kedaluwarsa',
    shortLabel: 'Data Kedaluwarsa',
    tone: 'neutral',
    icon: 'help-circle',
    legendCategory: 'BELUM_MULAI',
    listPriority: 5,
    needsImmediateAttention: false,
    isTerminal: false,
    isWorking: false,
    cardClass: 'border-[#7A8A9C] border-dashed bg-[#F1F3F5]',
    numberClass: 'text-[#556275]',
    statusTextClass: 'text-[#556275]',
    iconClass: 'text-[#556275]',
  },
};

function resolveLifecycle(input: MonitoringStatusInput): ResolvedMonitoringStatus['dimensions']['lifecycle'] {
  const att = String(input.attemptStatus ?? '').toUpperCase();
  const st = String(input.status ?? '').toUpperCase();
  if (att === 'TIMED_OUT') return 'TIMED_OUT';
  if (att === 'SUBMITTED' || st === 'SUBMITTED') return 'SUBMITTED';
  if (att === 'STOPPED' || st === 'STOPPED' || input.isStopped === true) return 'STOPPED';
  if (
    att === 'IN_PROGRESS' ||
    st === 'IN_PROGRESS' ||
    st === 'BLOCKED_VIOLATION' ||
    st === 'NEED_REENTRY_CODE' ||
    st === 'GRACE_25S'
  ) {
    return 'IN_PROGRESS';
  }
  return 'NOT_STARTED';
}

/**
 * Authoritative multi-dimensional status resolver shared by BOTH Pengawas and Admin.
 * Invariants:
 * 1. Authoritative terminal states (SUBMITTED, TIMED_OUT, STOPPED) are NEVER overridden by
 *    obsolete lock, grace, assistance, or connectivity flags.
 * 2. Student connectivity disconnection is only derived for active IN_PROGRESS attempts with
 *    a stale heartbeat (> 90s behind serverNowMs) and NEVER claims cheating.
 * 3. Monitoring client staleness (clientDataStale) is tracked separately in `dimensions.freshness`
 *    and only produces DATA_KEDALUWARSA when no authoritative status exists.
 * 4. MENGHUBUNGKAN_KEMBALI is emitted ONLY when `authoritativeReconnecting === true`.
 */
export function resolveMonitoringVisualStatus(input: MonitoringStatusInput): ResolvedMonitoringStatus {
  const lifecycle = resolveLifecycle(input);
  const incidentCount = Math.max(0, Number(input.violationCount ?? 0) || 0);
  const nowMs = typeof input.serverNowMs === 'number' && Number.isFinite(input.serverNowMs) ? input.serverNowMs : Date.now();
  const graceMs = input.pendingGraceUntil ? Date.parse(input.pendingGraceUntil) : Number.NaN;
  const graceActive =
    (String(input.status ?? '').toUpperCase() === 'GRACE_25S' ||
      (Number.isFinite(graceMs) && graceMs > nowMs - 5_000)) &&
    lifecycle === 'IN_PROGRESS';
  const isLocked =
    lifecycle === 'IN_PROGRESS' &&
    (input.isBlocked === true || String(input.status ?? '').toUpperCase() === 'BLOCKED_VIOLATION');
  const needsReentry =
    lifecycle === 'IN_PROGRESS' &&
    (input.pendingReason === 'NEED_REENTRY_CODE' || String(input.status ?? '').toUpperCase() === 'NEED_REENTRY_CODE');

  const assistance: ResolvedMonitoringStatus['dimensions']['assistance'] = isLocked
    ? 'LOCKED'
    : needsReentry
      ? 'NEED_REENTRY_CODE'
      : 'NONE';

  let connectivity: ResolvedMonitoringStatus['dimensions']['connectivity'] = 'UNKNOWN';
  if (lifecycle === 'IN_PROGRESS') {
    if (input.authoritativeReconnecting === true) {
      connectivity = 'RECONNECTING';
    } else if (input.lastHeartbeatAt) {
      const hbMs = Date.parse(input.lastHeartbeatAt);
      if (Number.isFinite(hbMs)) {
        connectivity = nowMs - hbMs > STUDENT_HEARTBEAT_DISCONNECT_MS ? 'DISCONNECTED' : 'ONLINE';
      }
    }
  }

  const freshness: ResolvedMonitoringStatus['dimensions']['freshness'] =
    input.clientDataStale === true ? 'STALE' : 'FRESH';

  let code: MonitoringSemanticStatus;
  // Terminal states ALWAYS take strict precedence over obsolete flags
  if (lifecycle === 'SUBMITTED' || lifecycle === 'TIMED_OUT') {
    code = 'SUDAH_SELESAI';
  } else if (lifecycle === 'STOPPED') {
    code = 'DIHENTIKAN';
  } else if (
    !input.status &&
    !input.attemptStatus &&
    input.clientDataStale === true
  ) {
    code = 'DATA_KEDALUWARSA';
  } else if (lifecycle === 'NOT_STARTED') {
    code = 'BELUM_MULAI';
  } else if (isLocked) {
    code = 'TERKUNCI';
  } else if (needsReentry) {
    code = 'BUTUH_BANTUAN';
  } else if (graceActive) {
    code = 'PERINGATAN';
  } else if (connectivity === 'RECONNECTING') {
    code = 'MENGHUBUNGKAN_KEMBALI';
  } else if (connectivity === 'DISCONNECTED') {
    code = 'KONEKSI_TERPUTUS';
  } else {
    code = 'SEDANG_MENGERJAKAN';
  }

  const spec = VISUAL_SPECS[code];
  return {
    code,
    ...spec,
    dimensions: {
      lifecycle,
      assistance,
      incidentCount,
      graceActive,
      connectivity,
      freshness,
    },
  };
}
