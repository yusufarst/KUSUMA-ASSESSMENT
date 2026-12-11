import { callInsforgeRpc, InsforgeApiError } from '@/lib/insforge';
import type { AuthoritativeReadinessReport } from '@/lib/periodScope';

const inFlightAuthoritativeReadinessRequests = new Map<
  string,
  Promise<AuthoritativeReadinessReport | null>
>();

export type DashboardReadinessReport = Pick<AuthoritativeReadinessReport, 'available' | 'period' | 'methodology' | 'overall' | 'issues'> & {
  first_day: Omit<AuthoritativeReadinessReport['first_day'], 'sessions'>;
};

const inFlightDashboardReadiness = new Map<string, Promise<DashboardReadinessReport | null>>();

/** Clears all coalesced in-flight readiness RPC promises on logout or account switch. */
export function clearInFlightAdminReadinessRequests(): void {
  inFlightAuthoritativeReadinessRequests.clear();
  inFlightDashboardReadiness.clear();
}

export function callDashboardReadinessRpc(accessToken: string): Promise<DashboardReadinessReport | null> {
  const pending = inFlightDashboardReadiness.get(accessToken);
  if (pending) return pending;
  const request = callInsforgeRpc<DashboardReadinessReport>('rpc_admin_exam_readiness_summary', accessToken, {})
    .catch((error) => error instanceof InsforgeApiError && error.code === 'FORBIDDEN_RPC'
      ? callAuthoritativeReadinessRpc(accessToken) : null)
    .finally(() => {
      if (inFlightDashboardReadiness.get(accessToken) === request) inFlightDashboardReadiness.delete(accessToken);
    });
  inFlightDashboardReadiness.set(accessToken, request);
  return request;
}

/** Deduplicates concurrent rpc_admin_exam_readiness calls scoped strictly by identity + token. */
export async function callAuthoritativeReadinessRpc(
  accessToken: string,
  periodId?: string
): Promise<AuthoritativeReadinessReport | null> {
  const requestKey = JSON.stringify([getTokenSubjectKey(accessToken), accessToken, periodId]);
  const existing = inFlightAuthoritativeReadinessRequests.get(requestKey);
  if (existing) {
    return existing;
  }
  const pending = callInsforgeRpc<AuthoritativeReadinessReport>(
    'rpc_admin_exam_readiness',
    accessToken,
    periodId === undefined ? {} : { p_period_id: periodId }
  )
    .catch((error) => {
      if (periodId !== undefined) throw error;
      return null;
    })
    .finally(() => {
      if (inFlightAuthoritativeReadinessRequests.get(requestKey) === pending) {
        inFlightAuthoritativeReadinessRequests.delete(requestKey);
      }
    });
  inFlightAuthoritativeReadinessRequests.set(requestKey, pending);
  return pending;
}

/** Returns a stable identity key for effect dependencies so JWT rotation does not re-fire heavy fetches. */
export function getTokenSubjectKey(accessToken: string): string {
  if (!accessToken) return '';
  const parts = accessToken.split('.');
  if (parts.length !== 3) return accessToken;
  try {
    const base64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as {
      sub?: unknown;
      role?: unknown;
      app_role?: unknown;
      user_role?: unknown;
      linked_entity_id?: unknown;
      email?: unknown;
    };
    if (typeof payload.sub === 'string' && payload.sub.length > 0) {
      const rolePart = [payload.role, payload.app_role, payload.user_role]
        .map((v) => (typeof v === 'string' ? v : ''))
        .join(':');
      const entityPart = typeof payload.linked_entity_id === 'string' ? payload.linked_entity_id : '';
      const emailPart = typeof payload.email === 'string' ? payload.email : '';
      return `jwt:${payload.sub}:${rolePart}:${entityPart}:${emailPart}`;
    }
  } catch {
    // Non-standard token falls back to literal value
  }
  return accessToken;
}
