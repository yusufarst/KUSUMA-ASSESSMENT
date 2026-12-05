import React, { useId } from 'react';
import { AlertTriangle, Info, RefreshCw, ShieldAlert } from 'lucide-react';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label, Select } from '@/components/ui/input';
import type { AcxActionMeta } from '@/lib/acx/acxClient';
import { SCORING_REASON_MAX, SCORING_REASON_MIN, type LcrScoringErrorInfo } from '@/lib/sl5/lcrScoringApi';
import { cn } from '@/lib/utils';
import { officialAssignedSubjects, type StaffScoringRole } from './lcrModel';
import type { ScopedSelection } from './useLcrScope';

export const TEXTAREA_CLASS =
  'w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-surface)] px-3 py-2 text-sm text-[var(--fg-primary)] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[var(--ring-focus)] disabled:cursor-not-allowed disabled:opacity-60';

export const ScopePicker: React.FC<{
  role: StaffScoringRole;
  assignedMapel: readonly string[];
  scope: ScopedSelection;
  disabled?: boolean;
}> = ({ role, assignedMapel, scope, disabled = false }) => {
  const subjectId = useId();
  const paketId = useId();
  const official = officialAssignedSubjects(assignedMapel);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
        <Badge variant="brand">
          {role === 'ADMIN' ? 'Cakupan: semua mata pelajaran (Admin)' : `Cakupan: mapel ditugaskan — ${official.join(', ') || 'belum ada'}`}
        </Badge>
        <Button type="button" size="xs" variant="ghost" onClick={scope.reload} disabled={scope.loading}>
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Muat ulang daftar</span>
        </Button>
      </div>

      {scope.error && (
        <p role="alert" className="text-sm text-[var(--status-danger)]">
          {scope.error}
        </p>
      )}

      {!scope.loading && !scope.error && scope.subjects.length === 0 && (
        <div className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3 text-sm text-[var(--fg-primary)]">
          {role === 'GURU'
            ? 'Belum ada paket soal pada mata pelajaran yang ditugaskan resmi kepada Anda. Koreksi soal dan penilaian ulang hanya dapat dilakukan untuk mapel yang ditugaskan; hubungi Admin bila penugasan Anda belum tercatat.'
            : 'Belum ada paket soal dengan mata pelajaran yang jelas.'}
        </div>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={subjectId}>Mata Pelajaran</Label>
          <Select
            id={subjectId}
            value={scope.subject}
            disabled={disabled || scope.loading || scope.subjects.length === 0}
            onChange={(e) => scope.setSubject(e.target.value)}
          >
            {scope.subjects.length === 0 && <option value="">{scope.loading ? 'Memuat…' : 'Tidak ada'}</option>}
            {scope.subjects.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={paketId}>Paket Soal</Label>
          <Select
            id={paketId}
            value={scope.paketId}
            disabled={disabled || scope.loading || scope.packages.length === 0}
            onChange={(e) => scope.setPaketId(e.target.value)}
          >
            <option value="">— Pilih paket —</option>
            {scope.packages.map((p) => (
              <option key={p.paket_id} value={p.paket_id}>
                {p.paket_id} — {p.nama_paket}
                {p.active_attempt_count > 0 ? ` (sedang ujian: ${p.active_attempt_count})` : ''}
              </option>
            ))}
          </Select>
        </div>
      </div>
    </div>
  );
};

export const LcrErrorNotice: React.FC<{
  error: LcrScoringErrorInfo;
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
}> = ({ error, actionLabel, onAction, actionDisabled }) => {
  const neutral = error.kind === 'UNAVAILABLE' || error.kind === 'CANCELLED';
  const warning = error.kind === 'STALE' || error.kind === 'BUSY';
  const Icon = neutral ? Info : warning ? AlertTriangle : ShieldAlert;
  return (
    <div
      role={neutral ? 'status' : 'alert'}
      data-error-kind={error.kind}
      className={cn(
        'flex items-start gap-3 rounded-lg border p-3 text-sm',
        neutral && 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]',
        warning && 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]',
        !neutral && !warning && 'border-[var(--status-danger)] bg-[var(--status-danger-bg)]'
      )}
    >
      <Icon
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          neutral ? 'text-[var(--fg-secondary)]' : warning ? 'text-[var(--status-warning)]' : 'text-[var(--status-danger)]'
        )}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-semibold text-[var(--fg-primary)]">{error.message}</p>
        <p className="text-[var(--fg-secondary)]">{error.hint}</p>
        {actionLabel && onAction && (
          <div className="pt-1">
            <Button type="button" size="sm" variant="outline" onClick={onAction} disabled={actionDisabled}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{actionLabel}</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};

export const StatTile: React.FC<{ label: string; value: React.ReactNode; tone?: 'neutral' | 'warning' | 'success' }> = ({
  label,
  value,
  tone = 'neutral',
}) => (
  <div
    className={cn(
      'rounded-lg border px-3 py-2',
      tone === 'warning'
        ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]'
        : tone === 'success'
          ? 'border-[var(--status-success-border)] bg-[var(--status-success-bg)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]'
    )}
  >
    <dt className="text-[11px] leading-tight text-[var(--fg-secondary)]">{label}</dt>
    <dd className="text-base font-semibold tabular-nums text-[var(--fg-primary)]">{value}</dd>
  </div>
);

export const ReasonField: React.FC<{
  label: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder?: string;
}> = ({ label, value, onChange, disabled, placeholder }) => {
  const id = useId();
  const hintId = useId();
  const length = value.trim().length;
  const tooShort = length > 0 && length < SCORING_REASON_MIN;
  return (
    <div className="space-y-1">
      <Label htmlFor={id} requiredMark>
        {label}
      </Label>
      <textarea
        id={id}
        rows={2}
        maxLength={SCORING_REASON_MAX}
        required
        aria-describedby={hintId}
        aria-invalid={tooShort || undefined}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className={TEXTAREA_CLASS}
      />
      <p id={hintId} className="text-[11px] text-[var(--fg-muted)]">
        Wajib, {SCORING_REASON_MIN}–{SCORING_REASON_MAX} karakter. Dicatat di log audit atas nama Anda. ({length}/{SCORING_REASON_MAX})
      </p>
    </div>
  );
};

export interface ConfirmSpec {
  title: string;
  summary: string;
  consequences: string[];
  confirmLabel: string;
  riskTone?: 'primary' | 'destructive' | 'warning';
  acxAction: AcxActionMeta;
  extraContent?: React.ReactNode;
  /** Runs inside ONE confirmed ACX scope; must return the mutation promise and handle its own errors. */
  run: () => Promise<unknown>;
}

export const ConfirmHost: React.FC<{ spec: ConfirmSpec | null; onClose: () => void }> = ({ spec, onClose }) => {
  if (!spec) return null;
  return (
    <ConsequenceConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={spec.title}
      summary={spec.summary}
      consequences={spec.consequences}
      confirmLabel={spec.confirmLabel}
      riskTone={spec.riskTone ?? 'primary'}
      acxAction={spec.acxAction}
      extraContent={spec.extraContent}
      onConfirm={() => spec.run()}
    />
  );
};
