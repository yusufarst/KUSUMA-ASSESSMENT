import type { Pool, PoolClient, QueryConfig, QueryResult, QueryResultRow } from 'pg';

export const ALLOWED_APP_ROLES = ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'] as const;
export type AppRole = (typeof ALLOWED_APP_ROLES)[number];

export const MIN_STATEMENT_TIMEOUT_MS = 100;
export const MAX_STATEMENT_TIMEOUT_MS = 120_000;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export type DbIdentityContext =
  | { mode: 'anon' }
  | {
    mode: 'authenticated';
    userId: string;
    appRole?: AppRole;
    sessionId?: string;
  };

/**
 * Restricted transaction-scoped query interface exposed to `withDbContext` callbacks (SL2-R08A).
 * Intentionally hides `PoolClient` lifecycle methods (`release`, `end`, `connection`, event emitters),
 * blocks post-completion queries, tracks unawaited callback queries, and rejects direct transaction
 * lifecycle or session-level state mutation SQL.
 */
export interface DbTransactionClient {
  query<R extends QueryResultRow = QueryResultRow, I extends unknown[] = unknown[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I
  ): Promise<QueryResult<R>>;
}

export interface DbContextOptions {
  statementTimeoutMs?: number;
  signal?: AbortSignal;
  /** Internal deterministic test hook executed immediately inside COMMIT phase before wire query. */
  beforeCommitQuery?: (client: PoolClient) => Promise<void>;
  /** Internal deterministic test hook executed immediately before ROLLBACK during error handling. */
  beforeRollbackQuery?: (client: PoolClient) => Promise<void>;
}

export class DbContextValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DbContextValidationError';
    this.code = code;
  }
}

export class DbTransactionRolledBackError extends Error {
  readonly code = 'TRANSACTION_ROLLED_BACK';
  readonly confirmedRollback = true;
  readonly commitOutcomeAmbiguous = false;
  readonly commandTag: string;

  constructor(commandTag: string, message?: string) {
    super(
      message ??
      `Transaksi database berakhir dengan status ${commandTag} (bukan COMMIT terkonfirmasi); perubahan tidak disimpan.`
    );
    this.name = 'DbTransactionRolledBackError';
    this.commandTag = commandTag;
  }
}

export class DbCommitAmbiguousError extends Error {
  readonly code = 'COMMIT_OUTCOME_AMBIGUOUS';
  readonly confirmedRollback = false;
  readonly commitOutcomeAmbiguous = true;
  readonly discardConnection = true;
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'DbCommitAmbiguousError';
    this.cause = cause;
  }
}

interface NormalizedDbContext {
  pgRole: 'anon' | 'authenticated';
  claimsJson: string;
  claimSub: string;
  claimRole: 'anon' | 'authenticated';
}

interface PgClientInternals {
  connection?: {
    stream?: {
      destroyed?: boolean;
      destroy: (err?: Error) => void;
    };
  };
}

function validateStatementTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new DbContextValidationError(
      'INVALID_STATEMENT_TIMEOUT',
      'statementTimeoutMs harus berupa bilangan bulat hingga (finite integer).'
    );
  }
  if (raw < MIN_STATEMENT_TIMEOUT_MS || raw > MAX_STATEMENT_TIMEOUT_MS) {
    throw new DbContextValidationError(
      'INVALID_STATEMENT_TIMEOUT',
      `statementTimeoutMs (${raw}) berada di luar rentang aman (${MIN_STATEMENT_TIMEOUT_MS}..${MAX_STATEMENT_TIMEOUT_MS} ms).`
    );
  }
  return raw;
}

function normalizeAndValidateContext(context: unknown): NormalizedDbContext {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new DbContextValidationError(
      'INVALID_CONTEXT',
      'Konteks identitas database harus berupa objek valid (fail-closed).'
    );
  }

  const candidate = context as Record<string, unknown>;
  const mode = candidate.mode;

  if (mode === 'anon') {
    return {
      pgRole: 'anon',
      claimsJson: JSON.stringify({ role: 'anon' }),
      claimSub: '',
      claimRole: 'anon',
    };
  }

  if (mode !== 'authenticated') {
    throw new DbContextValidationError(
      'INVALID_ROLE_MODE',
      'Mode peran database tidak diizinkan (hanya anon atau authenticated).'
    );
  }

  const rawUserId = candidate.userId;
  if (typeof rawUserId !== 'string' || !UUID_REGEX.test(rawUserId.trim())) {
    throw new DbContextValidationError(
      'INVALID_USER_ID',
      'Identitas userId UUID wajib valid untuk konteks authenticated (fail-closed).'
    );
  }
  const userId = rawUserId.trim().toLowerCase();

  let appRole: AppRole | undefined;
  if (candidate.appRole !== undefined) {
    if (
      typeof candidate.appRole !== 'string' ||
      !(ALLOWED_APP_ROLES as readonly string[]).includes(candidate.appRole)
    ) {
      throw new DbContextValidationError(
        'INVALID_APP_ROLE',
        'Atribut appRole tidak berada dalam daftar peran aplikasi resmi.'
      );
    }
    appRole = candidate.appRole as AppRole;
  }

  let sessionId: string | undefined;
  if (candidate.sessionId !== undefined) {
    if (typeof candidate.sessionId !== 'string' || !SESSION_ID_REGEX.test(candidate.sessionId)) {
      throw new DbContextValidationError('INVALID_SESSION_ID', 'Format sessionId tidak valid.');
    }
    sessionId = candidate.sessionId;
  }

  const claimsPayload: Record<string, string> = {
    sub: userId,
    role: 'authenticated',
  };
  if (appRole) claimsPayload.app_role = appRole;
  if (sessionId) claimsPayload.sid = sessionId;

  return {
    pgRole: 'authenticated',
    claimsJson: JSON.stringify(claimsPayload),
    claimSub: userId,
    claimRole: 'authenticated',
  };
}

/**
 * Strips SQL comments (`--`, nested block comments), single-quoted strings, double-quoted
 * identifiers, and dollar-quoted bodies (`$$...$$` / `$tag$...$tag$`), returning top-level
 * `;`-separated SQL statements for static control-statement screening.
 */
function splitSanitizedTopLevelSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      current += ' ';
      continue;
    }

    // Nested block comment
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      current += ' ';
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      current += ' _STR_ ';
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      current += ' _IDENT_ ';
      continue;
    }

    // Dollar-quoted string literal
    if (ch === '$') {
      const rest = sql.slice(i);
      const tagMatch = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        i = endIdx >= 0 ? endIdx + tag.length : sql.length;
        current += ' _DOLLAR_ ';
        continue;
      }
    }

    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Layer 1 guard on callback SQL inside `withDbContext` (SL2-R08A):
 * Prevents callbacks from terminating/manipulating transaction boundaries (`BEGIN`/`COMMIT`/`ROLLBACK`/`END`)
 * or issuing direct session-level configuration commands (`SET` without `LOCAL`, `RESET`, `DISCARD`,
 * `LISTEN`, `UNLISTEN`, `DEALLOCATE`, `PREPARE`, `CREATE TEMP`).
 *
 * Layer 2 (`DISCARD ALL` post-transaction hygiene) independently neutralizes any session-level GUC,
 * advisory lock, or temp-object mutations invoked indirectly via SQL functions (e.g. `set_config(..., false)`).
 */
export function assertCallbackSqlAllowed(sqlText: string): void {
  const statements = splitSanitizedTopLevelSqlStatements(sqlText);
  for (const stmt of statements) {
    const tokens = stmt
      .replace(/\s+/g, ' ')
      .trim()
      .split(/\s+/)
      .map((t) => t.toUpperCase());
    const t0 = tokens[0] ?? '';
    const t1 = tokens[1] ?? '';
    const t2 = tokens[2] ?? '';

    if (
      t0 === 'BEGIN' ||
      t0 === 'COMMIT' ||
      t0 === 'END' ||
      t0 === 'ABORT' ||
      (t0 === 'START' && t1 === 'TRANSACTION') ||
      (t0 === 'PREPARE' && t1 === 'TRANSACTION') ||
      (t0 === 'ROLLBACK' && t1 !== 'TO') ||
      (t0 === 'SET' && (t1 === 'TRANSACTION' || (t1 === 'SESSION' && t2 === 'CHARACTERISTICS')))
    ) {
      throw new DbContextValidationError(
        'TRANSACTION_LIFECYCLE_CONTROL_FORBIDDEN',
        `Perintah pengendalian siklus transaksi (${t0}${t1 ? ` ${t1}` : ''}) dilarang di dalam callback withDbContext.`
      );
    }

    if (
      t0 === 'RESET' ||
      t0 === 'DISCARD' ||
      t0 === 'LISTEN' ||
      t0 === 'UNLISTEN' ||
      t0 === 'DEALLOCATE' ||
      t0 === 'PREPARE' ||
      (t0 === 'CREATE' && (t1 === 'TEMP' || t1 === 'TEMPORARY')) ||
      (t0 === 'SET' && t1 !== 'LOCAL')
    ) {
      throw new DbContextValidationError(
        'SESSION_STATE_MUTATION_FORBIDDEN',
        `Perintah mutasi status sesi (${t0}${t1 ? ` ${t1}` : ''}) dilarang di dalam callback withDbContext.`
      );
    }
  }
}

function isConnectionCompromisedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return (
    code.startsWith('08') ||
    code.startsWith('57P') ||
    code === '57014' ||
    /connection|terminated|timeout|broken pipe|econnreset|abort/i.test(msg)
  );
}

function destroyUnderlyingClientSocket(client: PoolClient): void {
  const internal = client as unknown as PgClientInternals;
  const stream = internal.connection?.stream;
  if (stream && !stream.destroyed) {
    try {
      stream.destroy();
    } catch {
      // ignore stream destruction failure; release(true) will discard the client
    }
  }
}

async function acquireClientWithAbort(pool: Pool, signal?: AbortSignal): Promise<PoolClient> {
  if (signal?.aborted) {
    throw new DbContextValidationError('ABORTED_BEFORE_ACQUIRE', 'Operasi database dibatalkan sebelum dimulai.');
  }

  const connectPromise = pool.connect();
  if (!signal) {
    return connectPromise;
  }

  let settled = false;
  let onAbort: (() => void) | undefined;

  try {
    return await new Promise<PoolClient>((resolve, reject) => {
      onAbort = () => {
        if (settled) return;
        settled = true;
        // Ensure a late-resolving PoolClient is immediately destroyed & released so the pool never leaks.
        connectPromise.then(
          (lateClient) => {
            try {
              lateClient.release(true);
            } catch {
              // ignore if pool already ended
            }
          },
          () => undefined
        );
        reject(
          new DbContextValidationError(
            'ABORTED_WHILE_WAITING_FOR_CONNECTION',
            'Operasi database dibatalkan saat menunggu koneksi pool.'
          )
        );
      };

      signal.addEventListener('abort', onAbort, { once: true });

      connectPromise.then(
        (client) => {
          if (settled) {
            try {
              client.release(true);
            } catch {
              // ignore
            }
            return;
          }
          settled = true;
          resolve(client);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Restores clean connection session state after transaction completion via PostgreSQL `DISCARD ALL`
 * (resets all session GUCs including custom GUCs/JWT claims/roles, drops temp tables, unlocks session
 * advisory locks, deallocates prepared statements, and preserves connection-startup pool defaults).
 * Returns `false` if session hygiene fails so the caller permanently discards the connection.
 */
async function sanitizeSessionStateBeforePoolReuse(client: PoolClient): Promise<boolean> {
  try {
    await client.query('DISCARD ALL');
    return true;
  } catch {
    return false;
  }
}

/**
 * Executes `fn(tx)` inside an explicit PostgreSQL transaction bound strictly to
 * transaction-local (`SET LOCAL`) least-privilege role and validated claims.
 *
 * Security, hygiene & transaction guarantees (SL2-R08 & SL2-R08A):
 * - Exposes a frozen, scoped `DbTransactionClient` (`query()` only — no raw `PoolClient`, no `release`).
 * - Blocks post-completion queries (`TRANSACTION_CONTEXT_CLOSED`), unawaited callback queries
 *   (`UNAWAITED_TRANSACTION_QUERIES`), transaction lifecycle hijacking (`TRANSACTION_LIFECYCLE_CONTROL_FORBIDDEN`),
 *   and direct session-level mutations (`SESSION_STATE_MUTATION_FORBIDDEN`).
 * - Validates `COMMIT` command tag strictly: returns callback result ONLY when PostgreSQL returns
 *   `command === 'COMMIT'`. If PostgreSQL returns `command === 'ROLLBACK'` (e.g. caught query error
 *   inside callback left tx aborted), throws `DbTransactionRolledBackError` (`confirmedRollback=true`,
 *   `commitOutcomeAmbiguous=false`) instead of returning false success.
 * - On wire/abort failures during `COMMIT`, throws `DbCommitAmbiguousError` (`commitOutcomeAmbiguous=true`,
/**
 * @deprecated FD-PERF-04: Production routes MUST use `withVerifiedSessionDbContext` (SAS-bound) instead of `withDbContext`.
 * Retained solely for existing legacy PostgreSQL cancellation/context regression tests in `apps/server/test/`.
 */
export async function withDbContext<T>(
  pool: Pool,
  context: DbIdentityContext,
  fn: (tx: DbTransactionClient) => Promise<T>,
  options?: DbContextOptions
): Promise<T> {
  const normalized = normalizeAndValidateContext(context);
  const validatedTimeoutMs = validateStatementTimeoutMs(options?.statementTimeoutMs);

  const client = await acquireClientWithAbort(pool, options?.signal);

  let discardConnection = false;
  let released = false;
  let txStarted = false;
  let txCallbackActive = false;
  let commitInFlight = false;
  let aborted = false;
  let inFlightCallbackQueries = 0;

  const clientErrorGuard = () => {
    discardConnection = true;
  };
  client.on('error', clientErrorGuard);

  let rejectAbortRace: ((err: Error) => void) | undefined;
  const abortRacePromise = new Promise<never>((_resolve, reject) => {
    rejectAbortRace = reject;
  });
  abortRacePromise.catch(() => undefined);

  const abortListener = () => {
    aborted = true;
    txCallbackActive = false;
    discardConnection = true;
    if (commitInFlight) {
      rejectAbortRace?.(
        new DbCommitAmbiguousError(
          'Operasi COMMIT dibatalkan saat berlangsung; status akhir transaksi di server ambigu dan tidak dapat dijamin telah di-rollback.'
        )
      );
      destroyUnderlyingClientSocket(client);
      return;
    }
    rejectAbortRace?.(
      new DbContextValidationError(
        'ABORTED_IN_TRANSACTION',
        'Operasi database dibatalkan saat transaksi berlangsung; koneksi dibuang untuk memicu rollback server.'
      )
    );
    destroyUnderlyingClientSocket(client);
  };

  if (options?.signal?.aborted) {
    abortListener();
  } else {
    options?.signal?.addEventListener('abort', abortListener, { once: true });
  }

  const releaseOnce = (destroy: boolean) => {
    if (released) return;
    released = true;
    try {
      client.release(destroy);
    } catch {
      // ignore if pool already closed
    }
  };

  const scopedClient: DbTransactionClient = Object.freeze({
    query<R extends QueryResultRow = QueryResultRow, I extends unknown[] = unknown[]>(
      queryTextOrConfig: string | QueryConfig<I>,
      values?: I
    ): Promise<QueryResult<R>> {
      if (!txCallbackActive || aborted || released) {
        return Promise.reject(
          new DbContextValidationError(
            'TRANSACTION_CONTEXT_CLOSED',
            'Koneksi transaksi sudah ditutup atau dibatalkan dan tidak dapat dipakai ulang oleh callback.'
          )
        );
      }

      const sqlText = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig?.text;
      if (typeof sqlText !== 'string' || !sqlText.trim()) {
        return Promise.reject(
          new DbContextValidationError('INVALID_SQL_QUERY', 'Query SQL tidak boleh kosong.')
        );
      }

      try {
        assertCallbackSqlAllowed(sqlText);
      } catch (guardErr) {
        return Promise.reject(guardErr);
      }

      inFlightCallbackQueries += 1;
      const qPromise =
        typeof queryTextOrConfig === 'string'
          ? values !== undefined
            ? client.query<R>(queryTextOrConfig, values)
            : client.query<R>(queryTextOrConfig)
          : client.query<R>(queryTextOrConfig);

      return qPromise.finally(() => {
        inFlightCallbackQueries = Math.max(0, inFlightCallbackQueries - 1);
      });
    },
  });

  try {
    if (aborted) {
      throw new DbContextValidationError('ABORTED_IN_TRANSACTION', 'Operasi database dibatalkan sebelum BEGIN.');
    }

    await client.query('BEGIN');
    txStarted = true;

    if (validatedTimeoutMs !== undefined) {
      await client.query(`SET LOCAL statement_timeout = ${validatedTimeoutMs}`);
    }

    // Clear all prior JWT claims before applying validated transaction-scoped context
    await client.query(
      `SELECT
        set_config('request.jwt.claims', '', true),
        set_config('request.jwt.claim.sub', '', true),
        set_config('request.jwt.claim.role', '', true);`
    );

    if (normalized.pgRole === 'anon') {
      await client.query('SET LOCAL ROLE anon');
    } else {
      await client.query('SET LOCAL ROLE authenticated');
    }

    await client.query(
      `SELECT
        set_config('request.jwt.claims', $1, true),
        set_config('request.jwt.claim.sub', $2, true),
        set_config('request.jwt.claim.role', $3, true);`,
      [normalized.claimsJson, normalized.claimSub, normalized.claimRole]
    );

    if (aborted) {
      throw new DbContextValidationError('ABORTED_IN_TRANSACTION', 'Operasi database dibatalkan sebelum eksekusi.');
    }

    txCallbackActive = true;
    let result: T;
    try {
      result = options?.signal
        ? await Promise.race([fn(scopedClient), abortRacePromise])
        : await fn(scopedClient);
    } finally {
      // Immediately lock out callback handle once callback resolves, rejects, or aborts
      txCallbackActive = false;
    }

    // SL2-R08A: Reject unawaited / still-queued callback queries fail-closed without committing
    if (inFlightCallbackQueries > 0) {
      discardConnection = true;
      destroyUnderlyingClientSocket(client);
      throw new DbContextValidationError(
        'UNAWAITED_TRANSACTION_QUERIES',
        `Callback selesai saat masih terdapat ${inFlightCallbackQueries} query yang belum di-await; transaksi dibatalkan dan koneksi dibuang.`
      );
    }

    if (aborted || options?.signal?.aborted) {
      throw new DbContextValidationError('ABORTED_BEFORE_COMMIT', 'Operasi database dibatalkan sebelum COMMIT.');
    }

    commitInFlight = true;
    txStarted = false;

    let commitResult: QueryResult;
    try {
      if (options?.beforeCommitQuery) {
        await options.beforeCommitQuery(client);
      }
      if (aborted || options?.signal?.aborted) {
        throw new Error('Abort signaled immediately prior to COMMIT dispatch');
      }
      commitResult = await (options?.signal
        ? Promise.race([client.query('COMMIT'), abortRacePromise])
        : client.query('COMMIT'));
    } catch (commitErr) {
      discardConnection = true;
      if (commitErr instanceof DbCommitAmbiguousError) {
        throw commitErr;
      }
      throw new DbCommitAmbiguousError(
        `Status COMMIT transaksi tidak dapat dipastikan (outcome ambigu; ROLLBACK tidak diklaim): ${commitErr instanceof Error ? commitErr.message : String(commitErr)
        }`,
        commitErr
      );
    } finally {
      commitInFlight = false;
    }

    // SL2-R08A Part B: Strictly validate PostgreSQL COMMIT command tag
    if (commitResult.command === 'ROLLBACK') {
      // Confirmed rollback by PostgreSQL (e.g., an error caught inside callback left tx in 25P02 aborted state)
      if (!discardConnection) {
        const clean = await sanitizeSessionStateBeforePoolReuse(client);
        if (!clean) discardConnection = true;
      }
      throw new DbTransactionRolledBackError(
        'ROLLBACK',
        'Transaksi database telah di-ROLLBACK oleh PostgreSQL saat COMMIT (kemungkinan terjadi error SQL yang tertangkap di dalam callback); perubahan tidak disimpan.'
      );
    }

    if (commitResult.command !== 'COMMIT') {
      discardConnection = true;
      throw new DbCommitAmbiguousError(
        `Perintah COMMIT mengembalikan tag tidak terduga ("${String(commitResult.command)}"); status akhir transaksi tidak dapat dipastikan.`
      );
    }

    // SL2-R08A Part A: Scrub any session-level state (custom GUCs, roles, temp tables, advisory locks) before pool reuse
    if (!discardConnection) {
      const clean = await sanitizeSessionStateBeforePoolReuse(client);
      if (!clean) {
        discardConnection = true;
      }
    }

    return result;
  } catch (err) {
    txCallbackActive = false;
    if (inFlightCallbackQueries > 0) {
      discardConnection = true;
      destroyUnderlyingClientSocket(client);
    }
    if (isConnectionCompromisedError(err) || err instanceof DbCommitAmbiguousError) {
      discardConnection = true;
    }
    if (
      txStarted &&
      !commitInFlight &&
      !(err instanceof DbCommitAmbiguousError) &&
      !(err instanceof DbTransactionRolledBackError)
    ) {
      if (aborted || discardConnection) {
        discardConnection = true;
      } else {
        try {
          if (options?.beforeRollbackQuery) {
            await options.beforeRollbackQuery(client);
          }
          await client.query('ROLLBACK');
          const clean = await sanitizeSessionStateBeforePoolReuse(client);
          if (!clean) {
            discardConnection = true;
          }
        } catch {
          // ROLLBACK or session hygiene failed — connection state is uncertain, discard permanently from pool
          discardConnection = true;
        }
      }
    }
    if (
      aborted &&
      !commitInFlight &&
      !(err instanceof DbContextValidationError) &&
      !(err instanceof DbCommitAmbiguousError) &&
      !(err instanceof DbTransactionRolledBackError)
    ) {
      throw new DbContextValidationError(
        'ABORTED_IN_TRANSACTION',
        'Operasi database dibatalkan saat transaksi berlangsung; koneksi dibuang untuk memicu rollback server.'
      );
    }
    throw err;
  } finally {
    txCallbackActive = false;
    options?.signal?.removeEventListener('abort', abortListener);
    client.off('error', clientErrorGuard);
    releaseOnce(discardConnection);
  }
}
