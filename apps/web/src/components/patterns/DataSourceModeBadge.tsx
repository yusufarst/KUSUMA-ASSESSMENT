import React, { useEffect, useState } from 'react';
import { RefreshCw, WifiOff, AlertTriangle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';

export type SyncHealthState = 'live' | 'syncing' | 'offline' | 'expired';

export interface DataSourceModeBadgeProps {
  source?: 'INSFORGE_LIVE';
  label: string;
  state?: SyncHealthState;
  isSyncing?: boolean;
  isExpired?: boolean;
  authState?: 'AUTHENTICATED' | 'REFRESHING' | 'TEMPORARILY_DISCONNECTED' | 'REAUTH_REQUIRED' | 'SIGNED_OUT';
}

export const DataSourceModeBadge: React.FC<DataSourceModeBadgeProps> = ({
  label,
  state,
  isSyncing = false,
  isExpired = false,
  authState,
}) => {
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const derivedState: SyncHealthState =
    state ??
    (isExpired || authState === 'REAUTH_REQUIRED'
      ? 'expired'
      : !online || authState === 'TEMPORARILY_DISCONNECTED'
        ? 'offline'
        : isSyncing || authState === 'REFRESHING'
          ? 'syncing'
          : 'live');

  if (derivedState === 'expired') {
    return (
      <Badge variant="danger" dot title="Sesi login berakhir; silakan masuk ulang" className="min-w-[144px] justify-center whitespace-nowrap">
        <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>Sesi Berakhir</span>
      </Badge>
    );
  }

  if (derivedState === 'offline') {
    return (
      <Badge variant="warning" dot title="Koneksi internet sedang terputus" className="min-w-[144px] justify-center whitespace-nowrap">
        <WifiOff className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>Terputus</span>
      </Badge>
    );
  }

  if (derivedState === 'syncing') {
    return (
      <Badge variant="info" title="Menyinkronkan data dengan server" className="min-w-[144px] justify-center whitespace-nowrap">
        <RefreshCw className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
        <span>Menyinkronkan...</span>
      </Badge>
    );
  }

  return (
    <Badge variant="success" dot title={label} className="min-w-[144px] justify-center whitespace-nowrap">
      <span>{label}</span>
    </Badge>
  );
};
