import type { QueryConfig, QueryResult, QueryResultRow } from 'pg';

export const APPROVED_APP_ROLES = ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'] as const;
export type ApprovedAppRole = (typeof APPROVED_APP_ROLES)[number];

export const CLIENT_TYPES = [
  'WEB_BROWSER',
  'PWA',
  'ANDROID_APP',
  'IOS_APP',
  'WINDOWS_APP',
  'MACOS_APP',
  'API_CLIENT',
] as const;
export type AuthClientType = (typeof CLIENT_TYPES)[number];

export const ACCOUNT_ENVS = ['OFFICIAL', 'SIMULATION'] as const;
export type AccountEnv = (typeof ACCOUNT_ENVS)[number];

export interface JwtAccessClaims {
  iss: 'mlatigrade-auth';
  aud: 'mlatigrade-api';
  sub: string;
  sid: string;
  sv: number;
  av: number;
  role: 'authenticated';
  app_role: ApprovedAppRole;
  env: AccountEnv;
  jti: string;
  iat: number;
  exp: number;
}

export interface VerifiedAuthSession {
  userId: string;
  sessionId: string;
  role: ApprovedAppRole;
  linkedEntityId: string;
  displayName: string;
  mustChangePassword: boolean;
  credentialState: string;
  isTeacher: boolean;
  isProctor: boolean;
  assignedMapel: string[];
  accountEnv: AccountEnv;
  authVersion: number;
  sessionVersion: number;
  lastReauthAt: string | null;
  deviceId: string;
  clientType: AuthClientType;
}

export interface TransferAnswerContinuityContract {
  oldDeviceLocalIndexedDb: 'PRESERVE_DO_NOT_WIPE';
  fencedSessionCanRegainAuthority: false;
  pendingAnswerReconcileContract: 'SL4_SL6_SCOPED_SUPERVISED_RECONCILE_ONLY';
  offlineDestroyedDeviceGuarantee: 'NOT_GUARANTEED_BY_SL3_ALONE';
}

export interface AuthPoolClient {
  query<R extends QueryResultRow = QueryResultRow, I extends unknown[] = unknown[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I
  ): Promise<QueryResult<R>>;
  release(destroy?: boolean): void;
  on(event: 'error', listener: (err: Error) => void): unknown;
  off(event: 'error', listener: (err: Error) => void): unknown;
}

export interface AuthDbPool {
  connect(): Promise<AuthPoolClient>;
  readonly totalCount?: number;
  readonly idleCount?: number;
  readonly waitingCount?: number;
}

export class AuthServiceError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly extraHeaders?: Record<string, string>;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    statusCode: number,
    message: string,
    options?: {
      extraHeaders?: Record<string, string>;
      details?: Record<string, unknown>;
    }
  ) {
    super(message);
    this.name = 'AuthServiceError';
    this.code = code;
    this.statusCode = statusCode;
    if (options?.extraHeaders) {
      this.extraHeaders = options.extraHeaders;
    }
    if (options?.details) {
      this.details = options.details;
    }
  }
}
