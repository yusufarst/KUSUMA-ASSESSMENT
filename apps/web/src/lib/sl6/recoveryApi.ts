import { callInsforgeRpc } from '@/lib/insforge';
import { sl5Request } from '@/lib/sl5/sl5Http';

/**
 * SL6 F08 — Smart Exam Recovery (supervised device replacement). Reuses the accepted SL3 session-transfer contract
 * (`/api/auth/sessions/transfer`: Pengawas/Admin only, explicit confirmation, re-authentication window, idempotency,
 * fenced old session) and the SL4 continuity path (Kode Masuk Lagi). Never resets the attempt, deletes violations,
 * extends time or bypasses server authorization.
 */
export interface AttemptRecoveryContext {
  attempt_id: string;
  mode: string;
  status: string;
  id_siswa: string;
  nama: string;
  kelas: string | null;
  sesi_id: string;
  ruang_id: string;
  paket_id: string;
  started_at: string | null;
  deadline_at: string | null;
  student_user_id: string | null;
  is_blocked: boolean;
  pending_reason: string | null;
  violation_count: number;
  answers_saved_on_server: number;
  server_now: string;
}

export interface SessionTransferResult {
  transferred?: boolean;
  transferId?: string;
  transferTicket?: string;
  transferTicketExpiresAt?: string | null;
  idempotentReplay?: boolean;
  ticketNotReplayed?: boolean;
}

export const TRANSFER_QR_PREFIX = 'MGT1.';
const TICKET_RE = /^[A-Za-z0-9_-]{16,128}$/;

export async function fetchAttemptRecoveryContext(accessToken: string, attemptId: string): Promise<AttemptRecoveryContext> {
  return callInsforgeRpc<AttemptRecoveryContext>('rpc_sl6_attempt_recovery_context', accessToken, { p_attempt_id: attemptId });
}

export async function authorizeDeviceTransfer(
  accessToken: string,
  args: { studentUserId: string; attemptId: string; reason: string; reauthPassword?: string }
): Promise<SessionTransferResult> {
  return sl5Request<SessionTransferResult>({
    method: 'POST',
    path: '/api/auth/sessions/transfer',
    accessToken,
    transientRetries: 0,
    body: {
      target_user_id: args.studentUserId,
      exam_attempt_id: args.attemptId,
      reason: args.reason,
      confirm_action: true,
      ...(args.reauthPassword ? { reauth_password: args.reauthPassword } : {}),
    },
  });
}

export async function cancelDeviceTransfer(
  accessToken: string,
  args: { studentUserId: string; reason: string; reauthPassword?: string }
): Promise<Record<string, unknown>> {
  return sl5Request<Record<string, unknown>>({
    method: 'POST',
    path: '/api/auth/sessions/transfer/cancel',
    accessToken,
    transientRetries: 0,
    body: {
      target_user_id: args.studentUserId,
      reason: args.reason,
      confirm_action: true,
      ...(args.reauthPassword ? { reauth_password: args.reauthPassword } : {}),
    },
  });
}

/** Accepts either a scanned `MGT1.<ticket>` QR or a typed ticket (spaces ignored). */
export function normalizeTransferTicket(raw: string): string | null {
  let text = String(raw ?? '').replace(/\s+/g, '');
  if (text.toUpperCase().startsWith(TRANSFER_QR_PREFIX)) text = text.slice(TRANSFER_QR_PREFIX.length);
  return TICKET_RE.test(text) ? text : null;
}

/** Groups of four characters make a long ticket readable aloud and easier to type. */
export function groupTicket(ticket: string): string {
  return ticket.replace(/(.{4})(?=.)/g, '$1 ');
}
