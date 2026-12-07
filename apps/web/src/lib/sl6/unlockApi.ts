import { callInsforgeRpc } from '@/lib/insforge';
import type { RedeemProctorTokenRpcResponse } from '@/lib/examApi';

/**
 * SL6 F01 — one single-use unlock authorization with two credentials (6-digit code + high-entropy QR), migration
 * step 31. The raw code and QR payload exist only in memory for the issuing staff member's screen; they are never
 * logged, persisted, put in URLs or sent anywhere except the authenticated redemption request.
 */
export type UnlockPurpose = 'REENTRY' | 'VIOLATION';

export const UNLOCK_TTL_DEFAULT_SECONDS = 90;
export const UNLOCK_TTL_MIN_SECONDS = 30;
export const UNLOCK_TTL_MAX_SECONDS = 300;

const QR_PAYLOAD_RE = /^MGU1\.(\d{6})\.([0-9A-F]{32})$/;

export interface ExamUnlockIssueResponse {
  attempt_id: string;
  purpose: UnlockPurpose;
  token_code: string;
  qr_payload: string;
  expires_at: string;
  ttl_seconds: number;
  replaced_previous: boolean;
  credential: 'TOKEN_AND_QR_SINGLE_USE';
  violation_tokens_used: number;
  reentry_tokens_used: number;
  reason_code?: string | null;
  reason_note?: string | null;
  server_now: string;
}

export interface ExamUnlockStatus {
  attempt_id: string;
  state: 'NONE' | 'ACTIVE' | 'EXPIRED' | 'ISSUED' | 'CONSUMED_TOKEN' | 'CONSUMED_QR' | 'CANCELLED' | 'REPLACED' | 'INVALIDATED';
  has_qr?: boolean;
  purpose?: UnlockPurpose | null;
  expires_at?: string | null;
  is_blocked: boolean;
  failed_attempts?: number;
  server_now: string;
}

export async function issueExamUnlockRpc(
  accessToken: string,
  args: { attemptId: string; purpose: UnlockPurpose; ttlSeconds?: number; reasonCode?: string | null; reasonNote?: string | null }
): Promise<ExamUnlockIssueResponse> {
  const ttl = Math.min(UNLOCK_TTL_MAX_SECONDS, Math.max(UNLOCK_TTL_MIN_SECONDS, Math.round(args.ttlSeconds ?? UNLOCK_TTL_DEFAULT_SECONDS)));
  const cleanCode = args.reasonCode?.trim();
  const cleanNote = args.reasonNote?.trim();
  const res = await callInsforgeRpc<ExamUnlockIssueResponse>('rpc_sl6_issue_exam_unlock', accessToken, {
    p_attempt_id: args.attemptId,
    p_purpose: args.purpose,
    p_ttl_seconds: ttl,
    ...(cleanCode ? { p_reason_code: cleanCode } : {}),
    ...(cleanNote ? { p_reason_note: cleanNote } : {}),
  });
  if (!res || !/^\d{6}$/.test(String(res.token_code)) || !QR_PAYLOAD_RE.test(String(res.qr_payload))) {
    throw new Error('Respons server untuk otorisasi buka kunci tidak lengkap.');
  }
  return res;
}

export async function cancelExamUnlockRpc(accessToken: string, attemptId: string): Promise<{ cancelled: boolean; state: string }> {
  return callInsforgeRpc<{ cancelled: boolean; state: string }>('rpc_sl6_cancel_exam_unlock', accessToken, { p_attempt_id: attemptId });
}

export async function fetchExamUnlockStatus(accessToken: string, attemptId: string): Promise<ExamUnlockStatus> {
  return callInsforgeRpc<ExamUnlockStatus>('rpc_sl6_exam_unlock_status', accessToken, { p_attempt_id: attemptId });
}

/** Strict client-side pre-check; the server re-validates everything. Returns null for anything else. */
export function normalizeUnlockQrPayload(raw: string): string | null {
  const text = String(raw ?? '').trim().toUpperCase();
  return QR_PAYLOAD_RE.test(text) ? text : null;
}

export async function redeemExamUnlockQrRpc(
  accessToken: string,
  args: { attemptId: string; qrPayload: string; newContinuityNonce?: string | null }
): Promise<RedeemProctorTokenRpcResponse> {
  return callInsforgeRpc<RedeemProctorTokenRpcResponse>('rpc_sl6_redeem_exam_unlock_qr', accessToken, {
    p_attempt_id: args.attemptId,
    p_qr_payload: args.qrPayload,
    p_new_continuity_nonce: args.newContinuityNonce ?? null,
  });
}

/** Seconds left on the server clock, corrected by the issuance-time server/client offset. */
export function unlockSecondsLeft(expiresAtIso: string, serverNowIso: string, issuedClientMs: number, nowMs: number = Date.now()): number {
  const expires = Date.parse(expiresAtIso);
  const serverNow = Date.parse(serverNowIso);
  if (!Number.isFinite(expires) || !Number.isFinite(serverNow)) return 0;
  const serverNowEstimate = serverNow + (nowMs - issuedClientMs);
  return Math.max(0, Math.floor((expires - serverNowEstimate) / 1000));
}
