import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Info,
  KeyRound,
  RefreshCw,
  X,
} from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { CredentialState } from '@/lib/adminApi';
import { cn } from '@/lib/utils';

export const TableActionGroup: React.FC<{
  children: React.ReactNode;
  className?: string;
}> = ({ children, className }) => (
  <div
    className={cn(
      'inline-flex flex-nowrap items-center justify-end gap-1 whitespace-nowrap',
      className
    )}
  >
    {children}
  </div>
);

export const DismissibleNotice: React.FC<{
  noticeId: string;
  userId?: string | null;
  periodId?: string | null;
  revisionKey?: string;
  title?: string;
  variant?: 'info' | 'success' | 'warning';
  children: React.ReactNode;
  className?: string;
}> = ({
  noticeId,
  userId,
  periodId,
  revisionKey = 'v1',
  title,
  variant = 'info',
  children,
  className,
}) => {
  const storageKey = `mas_v4_dismissed_notice:${userId || 'anon'}:${periodId || 'global'}:${noticeId}:${revisionKey}`;
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage?.getItem(storageKey) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      setDismissed(window.localStorage?.getItem(storageKey) === '1');
    } catch {
      setDismissed(false);
    }
  }, [storageKey]);

  if (dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage?.setItem(storageKey, '1');
      } catch {
        // Ignore storage quota errors
      }
    }
  };

  const VariantIcon =
    variant === 'success' ? CheckCircle2 : variant === 'warning' ? AlertTriangle : Info;
  const variantToneClass =
    variant === 'success'
      ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)]/80 text-[var(--status-success)]'
      : variant === 'warning'
        ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]'
        : 'border-[var(--status-info-border)] bg-[var(--status-info-bg)]/80 text-[var(--status-info)]';

  return (
    <div
      role="status"
      className={cn(
        'flex items-start justify-between gap-2.5 rounded-lg border px-3 py-2 text-xs',
        variantToneClass,
        className
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <VariantIcon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-0.5">
          {title && <p className="font-semibold text-[var(--fg-primary)]">{title}</p>}
          <div className="text-[var(--fg-secondary)]">{children}</div>
        </div>
      </div>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label={title ? `Tutup pemberitahuan ${title}` : 'Tutup pemberitahuan'}
        title="Tutup pemberitahuan"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--fg-secondary)] transition-colors hover:bg-[var(--bg-surface)]/80 hover:text-[var(--fg-primary)]"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
};

export const AdminFeedbackBanner: React.FC<{
  successMessage: string | null;
  errorInfo: { title: string; hint: string } | null;
  onDismiss?: () => void;
}> = ({ successMessage, errorInfo, onDismiss }) => {
  if (!successMessage && !errorInfo) return null;
  return (
    <div className="space-y-2">
      {successMessage && (
        <Alert variant="success" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{successMessage}</span>
            {onDismiss && (
              <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
                Tutup
              </Button>
            )}
          </div>
        </Alert>
      )}
      {errorInfo && (
        <Alert variant="danger" role="alert" title={errorInfo.title}>
          <p className="text-xs text-[var(--fg-secondary)]">{errorInfo.hint}</p>
        </Alert>
      )}
    </div>
  );
};

export const CredentialStateBadge: React.FC<{
  state: CredentialState;
  hasLinkedAuth: boolean;
  accountStatus?: 'AKTIF' | 'NONAKTIF';
}> = ({ state, hasLinkedAuth, accountStatus }) => {
  if (accountStatus === 'NONAKTIF') {
    return (
      <Badge variant="neutral">
        Akses Nonaktif
      </Badge>
    );
  }
  if (!hasLinkedAuth || state === 'PENDING_MIGRATION') {
    return (
      <Badge variant="warning" dot>
        Belum Diprov.
      </Badge>
    );
  }
  if (state === 'LOCKED') {
    return (
      <Badge variant="danger" dot>
        Terkunci
      </Badge>
    );
  }
  if (state === 'PIN_PRINTED' || state === 'PROVISIONED') {
    return (
      <Badge variant="info" dot>
        {state === 'PIN_PRINTED' ? 'PIN Siap (Ubah Awal)' : 'Siap (Ubah Awal)'}
      </Badge>
    );
  }
  return (
    <Badge variant="success" dot>
      Akun Aktif
    </Badge>
  );
};

export const OneTimeCredentialReceipt: React.FC<{
  entityLabel: string;
  username: string;
  tempPassword: string;
  onClose: () => void;
}> = ({ entityLabel, username, tempPassword, onClose }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(tempPassword);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Alert variant="info" role="status" title={`Kredensial Sementara — ${entityLabel}`}>
      <div className="mt-1 space-y-2 text-xs">
        <p className="text-[var(--fg-secondary)]">
          Salin sekarang sebelum menutup jendela. Demi keamanan, kata sandi tidak pernah disimpan dalam bentuk
          teks biasa di tabel dan pengguna wajib menggantinya saat pertama kali masuk.
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex items-center gap-2 font-mono text-xs text-[var(--fg-primary)]">
            <KeyRound className="h-3.5 w-3.5 text-[var(--brand-primary)]" aria-hidden="true" />
            <span>Username: <strong>{username}</strong></span>
            <span>·</span>
            <span>PIN: <strong>{tempPassword}</strong></span>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={handleCopy}>
              {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{copied ? 'Tersalin' : 'Salin PIN'}</span>
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={onClose}>
              Saya Sudah Mencatat
            </Button>
          </div>
        </div>
      </div>
    </Alert>
  );
};

export const AdminPaginationBar: React.FC<{
  page: number;
  totalPages: number;
  totalCount: number;
  itemLabel: string;
  loading?: boolean;
  onPageChange: (nextPage: number) => void;
}> = ({ page, totalPages, totalCount, itemLabel, loading = false, onPageChange }) => {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--fg-secondary)] sm:px-5">
      <p className="tabular-nums">
        Halaman <strong className="text-[var(--fg-primary)]">{page}</strong> dari{' '}
        <strong className="text-[var(--fg-primary)]">{totalPages}</strong> ({totalCount} {itemLabel})
      </p>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loading || page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Sebelumnya</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loading || page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          <span>Berikutnya</span>
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
};

export const LiveRefreshButton: React.FC<{
  loading: boolean;
  onClick: () => void;
  label?: string;
}> = ({ loading, onClick, label = 'Muat Ulang Data' }) => (
  <Button type="button" variant="outline" size="sm" disabled={loading} aria-busy={loading} onClick={onClick}>
    <RefreshCw className={cn('h-3.5 w-3.5 shrink-0', loading && 'animate-spin')} aria-hidden="true" />
    <span>{label}</span>
  </Button>
);

export const AdminBulkActionBar: React.FC<{
  selectedCount: number;
  pageSelectedCount: number;
  pageTotalCount: number;
  totalFilteredCount: number;
  allFilteredMode: boolean;
  onSelectAllFiltered?: () => void;
  selectingAllFiltered?: boolean;
  onClearSelection: () => void;
  itemLabel: string;
  children: React.ReactNode;
}> = ({
  selectedCount,
  pageSelectedCount,
  pageTotalCount,
  totalFilteredCount,
  allFilteredMode,
  onSelectAllFiltered,
  selectingAllFiltered = false,
  onClearSelection,
  itemLabel,
  children,
}) => {
  if (selectedCount === 0) return null;
  const canOfferAllFiltered =
    Boolean(onSelectAllFiltered) &&
    !allFilteredMode &&
    pageTotalCount > 0 &&
    pageSelectedCount >= pageTotalCount &&
    totalFilteredCount > pageTotalCount;

  return (
    <div
      role="region"
      aria-label="Aksi massal data terpilih"
      className="flex flex-col gap-2 border-b border-[var(--brand-tint-border)] bg-[var(--brand-tint)]/55 px-4 py-2.5 sm:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-primary)]">
          <Badge variant="brand">
            {selectedCount} {itemLabel} terpilih
          </Badge>
          {allFilteredMode && (
            <span className="text-[11px] font-medium text-[var(--brand-primary)]">
              Cakupan: seluruh hasil filter ({totalFilteredCount})
            </span>
          )}
          {canOfferAllFiltered && (
            <button
              type="button"
              disabled={selectingAllFiltered}
              onClick={onSelectAllFiltered}
              className="text-[11px] font-semibold text-[var(--brand-primary)] underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
            >
              {selectingAllFiltered
                ? 'Mengambil seluruh data filter...'
                : `Pilih semua ${totalFilteredCount} ${itemLabel} hasil filter`}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {children}
          <Button type="button" size="sm" variant="ghost" onClick={onClearSelection}>
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Bersihkan Pilihan</span>
          </Button>
        </div>
      </div>
    </div>
  );
};
