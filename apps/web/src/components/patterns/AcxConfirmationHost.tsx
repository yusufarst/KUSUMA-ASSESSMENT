import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import {
  registerAcxConfirmer,
  type AcxConfirmationRequest,
  type AcxConfirmationResult,
} from '@/lib/acx/acxClient';

interface PendingConfirmation {
  request: AcxConfirmationRequest;
  resolve: (result: AcxConfirmationResult) => void;
}

/**
 * SL6A ACX host: answers a server `428` confirmation / reauthentication challenge for a staff mutation that was not
 * already issued inside an explicit confirmation dialog. Shows the action, the affected object and the
 * consequences, focuses Cancel first, and never stores the password (it lives only in this component's state until
 * the dialog closes). Requests are queued so concurrent challenges are answered one at a time.
 */
export const AcxConfirmationHost: React.FC = () => {
  const queueRef = React.useRef<PendingConfirmation[]>([]);
  const [current, setCurrent] = React.useState<PendingConfirmation | null>(null);
  const [password, setPassword] = React.useState('');
  const passwordId = React.useId();

  const showNext = React.useCallback(() => {
    setPassword('');
    setCurrent(queueRef.current.shift() ?? null);
  }, []);

  React.useEffect(
    () =>
      registerAcxConfirmer(
        (request) =>
          new Promise<AcxConfirmationResult>((resolve) => {
            queueRef.current.push({ request, resolve });
            setCurrent((existing) => existing ?? queueRef.current.shift() ?? null);
          })
      ),
    []
  );

  const finish = (result: AcxConfirmationResult) => {
    current?.resolve(result);
    showNext();
  };

  if (!current) return null;
  const { request } = current;
  const needsPassword = request.requiresReauth;

  return (
    <NativeDialog
      open
      onOpenChange={(next) => {
        if (!next) finish({ confirmed: false });
      }}
      title={request.title}
      description={request.summary}
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (needsPassword && password.length === 0) return;
          finish({ confirmed: true, ...(needsPassword ? { reauthPassword: password } : {}) });
        }}
      >
        <ul className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-sm text-[var(--fg-primary)]">
          {request.consequences.map((item) => (
            <li key={item} className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-primary)]" aria-hidden="true" />
              <span>{item}</span>
            </li>
          ))}
        </ul>
        {request.previousError && (
          <p role="alert" className="text-sm text-[var(--status-danger)]">
            {request.previousError}
          </p>
        )}
        {needsPassword && (
          <div className="space-y-1">
            <Label htmlFor={passwordId} requiredMark>
              Kata sandi Anda
            </Label>
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        )}
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" autoFocus data-autofocus onClick={() => finish({ confirmed: false })}>
            Batal
          </Button>
          <Button type="submit" variant={request.tone ?? 'primary'} disabled={needsPassword && password.length === 0}>
            {request.confirmLabel ?? 'Ya, lanjutkan'}
          </Button>
        </div>
      </form>
    </NativeDialog>
  );
};
