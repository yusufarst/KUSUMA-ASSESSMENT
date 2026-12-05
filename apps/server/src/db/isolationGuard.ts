import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Client, Pool, PoolClient } from 'pg';

export type QueryableClient = Pick<Client | Pool | PoolClient, 'query'>;

export type ClusterIsolationProvider = 'DOCKER_SL2' | 'NATIVE_PG16_STAGING' | 'NATIVE_PG16_PRODUCTION';

export const EXPECTED_SL2_DOCKER_COMPOSE_PROJECT = 'mas-v4-sl2-pg16';
export const EXPECTED_SL2_DOCKER_COMPOSE_SERVICE = 'mas-v4-sl2-postgres16';
export const EXPECTED_SL2_DOCKER_CONTAINER_NAME = 'mas-v4-sl2-postgres16';
export const EXPECTED_SL2_DOCKER_IMAGE_DIGEST =
  'sha256:ca0bd484cb98bf4b24eb1010e73fb3fcbd6714d240fbc1a10eea5b7dbecb641d';
export const EXPECTED_SL2_DOCKER_VOLUME_NAME = 'mas_v4_sl2_pg16_data';
export const EXPECTED_SL2_DOCKER_VOLUME_DEST = '/var/lib/postgresql/data';
export const EXPECTED_SL2_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
export const EXPECTED_SL2_ISOLATED_PORT = 55432;

export const EXPECTED_SL2E_NATIVE_CLUSTER_NAME = '16/mas_v4_staging';
export const EXPECTED_SL2E_NATIVE_SERVICE_UNIT = 'postgresql@16-mas_v4_staging.service';
export const EXPECTED_SL2E_NATIVE_DATA_DIR = '/var/lib/postgresql/16/mas_v4_staging';
export const EXPECTED_SL2E_NATIVE_STAGING_OWNER = 'masv4-staging';
export const EXPECTED_SL2E_NATIVE_PROBE_PATH = '/usr/local/libexec/mas-v4-sl2e-cluster-probe';
export const EXPECTED_SL2E_NATIVE_PG_BINARY = '/usr/lib/postgresql/16/bin/postgres';

// SL9 (ledger 35): the APPROVED production cluster (docs/school-local/10 s9) - separate cluster, port, OS owner, probe and root identity record.
export const EXPECTED_PROD_NATIVE_CLUSTER_NAME = '16/mas_v4_prod';
export const EXPECTED_PROD_NATIVE_SERVICE_UNIT = 'postgresql@16-mas_v4_prod.service';
export const EXPECTED_PROD_NATIVE_DATA_DIR = '/var/lib/postgresql/16/mas_v4_prod';
export const EXPECTED_PROD_SERVICE_OWNER = 'masv4';
export const EXPECTED_PROD_NATIVE_PROBE_PATH = '/usr/local/libexec/mas-v4-prod-cluster-probe';
export const EXPECTED_PROD_ROOT_IDENTITY_FILE = '/etc/mas-v4/prod-cluster-identity.json';
export const EXPECTED_PROD_PORT = 5432;
export const EXPECTED_PROD_DATABASE = 'mas_v4_prod';
export const EXPECTED_PROD_ENVIRONMENT_CLASS = 'MAS_V4_PRODUCTION';
export const EXPECTED_PROD_IDENTITY_PROJECT_LABEL = 'mas-v4-prod-native';
export const EXPECTED_PROD_IDENTITY_CLUSTER_LABEL = '16/mas_v4_prod';
/** SL9-F1: labels of the TRANSITIONAL row written by the production bootstrap variant 0003p (never staging labels in mas_v4_prod) */
export const EXPECTED_PROD_BOOTSTRAP_PROJECT_LABEL = 'mas-v4-prod-bootstrap';
export const EXPECTED_PROD_BOOTSTRAP_CLUSTER_LABEL = '16/mas_v4_prod';
/** first ledger step that establishes the database-enforced production identity (0015) */
export const PRODUCTION_IDENTITY_LEDGER_STEP = 35;

export interface NativeClusterProfile {
  readonly provider: 'NATIVE_PG16_STAGING' | 'NATIVE_PG16_PRODUCTION';
  readonly clusterName: string;
  readonly serviceUnit: string;
  readonly dataDir: string;
  readonly owner: string;
  readonly probePath: string;
  readonly port: number;
  readonly rootIdentityFile: string;
}
export const NATIVE_STAGING_PROFILE: NativeClusterProfile = Object.freeze({
  provider: 'NATIVE_PG16_STAGING',
  clusterName: EXPECTED_SL2E_NATIVE_CLUSTER_NAME,
  serviceUnit: EXPECTED_SL2E_NATIVE_SERVICE_UNIT,
  dataDir: EXPECTED_SL2E_NATIVE_DATA_DIR,
  owner: EXPECTED_SL2E_NATIVE_STAGING_OWNER,
  probePath: EXPECTED_SL2E_NATIVE_PROBE_PATH,
  port: EXPECTED_SL2_ISOLATED_PORT,
  rootIdentityFile: '/etc/mas-v4-staging/cluster-identity.json',
});
export const NATIVE_PRODUCTION_PROFILE: NativeClusterProfile = Object.freeze({
  provider: 'NATIVE_PG16_PRODUCTION',
  clusterName: EXPECTED_PROD_NATIVE_CLUSTER_NAME,
  serviceUnit: EXPECTED_PROD_NATIVE_SERVICE_UNIT,
  dataDir: EXPECTED_PROD_NATIVE_DATA_DIR,
  owner: EXPECTED_PROD_SERVICE_OWNER,
  probePath: EXPECTED_PROD_NATIVE_PROBE_PATH,
  port: EXPECTED_PROD_PORT,
  rootIdentityFile: EXPECTED_PROD_ROOT_IDENTITY_FILE,
});
export function nativeProfileFor(provider: ClusterIsolationProvider): NativeClusterProfile {
  if (provider === 'NATIVE_PG16_PRODUCTION') return NATIVE_PRODUCTION_PROFILE;
  if (provider === 'NATIVE_PG16_STAGING') return NATIVE_STAGING_PROFILE;
  throw new DbIsolationError('NOT_A_NATIVE_PROVIDER', `Provider ${provider} bukan provider cluster native.`);
}

export type DockerCommandRunner = (args: readonly string[]) => string;
export type NativeClusterCommandRunner = (args: readonly string[]) => string;
export type NativeProcessParentVerifier = (args: {
  backendPid: number;
  expectedPostmasterPid: number;
  probeChildProcesses?: readonly NativeProbeChildProcess[];
}) => boolean;
export type NativeActivityVerifier = (args: {
  backendPid: number;
  databaseName: string;
  challengeNonce: string;
}) => Promise<number> | number;

export interface VerifiedDockerClusterIdentity {
  containerId: string;
  containerName: string;
  composeProject: string;
  composeService: string;
  imageDigest: string;
  volumeName: string;
  hostIp: string;
  hostPort: number;
  clusterSystemIdentifier: string;
}

export interface NativeProbeActiveSession {
  pid: number;
  datname: string;
  applicationName: string;
}

export interface NativeProbeChildProcess {
  pid: number;
  ppid: number;
  uid: number;
}

export interface NativeNetworkListenerEntry {
  localAddress: string;
  port: number;
  pid: number | null;
  process?: string;
}

export interface VerifiedNativePg16ClusterIdentity {
  provider: 'NATIVE_PG16_STAGING' | 'NATIVE_PG16_PRODUCTION';
  hostname: string;
  osId: string;
  osVersionId: string;
  arch: string;
  pgBinaryPath: string;
  pgBinaryVersion: string;
  clusterName: string;
  serviceUnit: string;
  serviceActive: boolean;
  serviceUser: string;
  serviceUid?: number;
  canonicalDataDir: string;
  dataDirOwner: string;
  dataDirMode: string;
  postmasterPid: number;
  postmasterCmdline: string;
  liveListenAddresses: string;
  livePort: number;
  liveDataDirectory: string;
  probeViaUnixSocket?: boolean;
  probeInetServerPort?: number | null;
  actualListeners: NativeNetworkListenerEntry[];
  listenHost: string;
  listenPort: number;
  stagingOwner: string;
  clusterSystemIdentifier: string;
  rootIdentityFile?: string;
  rootIdentityOwner?: string;
  rootIdentityMode?: string;
  rootIdentityClusterSysId: string;
  forbidOfficialSchoolData: boolean;
  /** production profile only: the dedicated service account and the explicit official-data target marker reported by the production probe */
  productionOwner?: string;
  officialDataTarget?: boolean;
  activeSessions?: NativeProbeActiveSession[];
  childProcesses?: NativeProbeChildProcess[];
}

export type IsolationBootstrapMode =
  | 'EXISTING_DATABASE'
  | 'VERIFIED_FRESH_BOOTSTRAP'
  | 'VERIFIED_BOOTSTRAP_CONTINUATION';

export interface IsolatedTargetInfo {
  serverVersionNum: number;
  databaseName: string;
  serverPort: number | null;
  environmentClass: 'MAS_V4_SL2_ISOLATED_DEV' | 'MAS_V4_SL2_DISPOSABLE_TEST' | 'MAS_V4_PRODUCTION' | null;
  allowSyntheticFixtures: boolean;
  bootstrapMode: IsolationBootstrapMode;
  /** true ONLY for the step-3 row of a production bootstrap before step 35 (accepted solely by the production migration runner) */
  productionBootstrapTransitional?: boolean;
  dockerCluster?: VerifiedDockerClusterIdentity;
  nativeCluster?: VerifiedNativePg16ClusterIdentity;
  backendPid?: number;
}

export interface SyntheticContaminationViolation {
  table: string;
  count: number;
  detail: string;
}

export interface SyntheticContaminationReport {
  clean: boolean;
  databaseName: string;
  violations: SyntheticContaminationViolation[];
}

export class DbIsolationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DbIsolationError';
    this.code = code;
  }
}

export const SYNTHETIC_ADMIN_ANCHOR_UID = '00000000-0000-4000-8000-000000000001';

export function isDisposableSl2TestDbName(dbName: string): boolean {
  return /^mas_v4_sl2_test(?:_[a-z0-9_]+)?$/.test(dbName);
}

export function isRunScopedDisposableTestDbName(dbName: string): boolean {
  return /^mas_v4_sl2_test_run_[0-9a-f]{8,16}$/.test(dbName);
}

function defaultDockerCommandRunner(args: readonly string[]): string {
  try {
    return execFileSync('docker', [...args], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DbIsolationError(
      'DOCKER_INSPECTION_FAILED',
      `Gagal memverifikasi runtime Docker terisolasi (${args.slice(0, 2).join(' ')}): ${detail}`
    );
  }
}

interface DockerInspectContainer {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: {
    Image?: string;
    Labels?: Record<string, string>;
  };
  State?: {
    Status?: string;
    Running?: boolean;
    Health?: {
      Status?: string;
    };
  };
  Mounts?: Array<{
    Type?: string;
    Name?: string;
    Destination?: string;
  }>;
  NetworkSettings?: {
    Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
  };
}

interface DockerInspectImage {
  RepoDigests?: string[];
}

/**
 * SL2-R04A: Independently inspects the actual Docker Compose container, pinned image digest,
 * health/running state, dedicated volume mount, loopback-only port mapping, and PostgreSQL
 * `pg_controldata` 64-bit cluster system identifier.
 */
export function inspectVerifiedSl2DockerCluster(options?: {
  containerName?: string;
  expectedComposeProject?: string;
  expectedComposeService?: string;
  expectedImageDigest?: string;
  expectedVolumeName?: string;
  expectedHostPort?: number;
  dockerRunner?: DockerCommandRunner;
}): VerifiedDockerClusterIdentity {
  const containerName = options?.containerName ?? EXPECTED_SL2_DOCKER_CONTAINER_NAME;
  const expectedProject = options?.expectedComposeProject ?? EXPECTED_SL2_DOCKER_COMPOSE_PROJECT;
  const expectedService = options?.expectedComposeService ?? EXPECTED_SL2_DOCKER_COMPOSE_SERVICE;
  const expectedDigest = options?.expectedImageDigest ?? EXPECTED_SL2_DOCKER_IMAGE_DIGEST;
  const expectedVolume = options?.expectedVolumeName ?? EXPECTED_SL2_DOCKER_VOLUME_NAME;
  const expectedPort = options?.expectedHostPort ?? EXPECTED_SL2_ISOLATED_PORT;
  const runDocker = options?.dockerRunner ?? defaultDockerCommandRunner;

  if (!/^[a-zA-Z0-9_.-]+$/.test(containerName)) {
    throw new DbIsolationError('DOCKER_INVALID_CONTAINER_NAME', `Nama container Docker tidak valid: ${containerName}`);
  }

  let containers: DockerInspectContainer[];
  try {
    containers = JSON.parse(runDocker(['inspect', containerName])) as DockerInspectContainer[];
  } catch (err) {
    if (err instanceof DbIsolationError) throw err;
    throw new DbIsolationError('DOCKER_INSPECT_PARSE_FAILED', 'Output JSON docker inspect tidak valid.');
  }

  if (!Array.isArray(containers) || containers.length !== 1 || !containers[0]) {
    throw new DbIsolationError(
      'DOCKER_CONTAINER_NOT_FOUND',
      `Container terisolasi "${containerName}" tidak ditemukan secara unik di Docker.`
    );
  }

  const c = containers[0];
  const containerId = (c.Id ?? '').trim();
  if (!/^[0-9a-f]{12,64}$/i.test(containerId)) {
    throw new DbIsolationError('DOCKER_CONTAINER_ID_INVALID', `ID container Docker tidak valid: ${containerId}`);
  }

  const normalizedName = (c.Name ?? '').replace(/^\//, '');
  if (normalizedName !== containerName) {
    throw new DbIsolationError(
      'DOCKER_CONTAINER_NAME_MISMATCH',
      `Nama container tidak cocok: expected=${containerName}, actual=${normalizedName}`
    );
  }

  if (c.State?.Running !== true || c.State?.Status !== 'running') {
    throw new DbIsolationError(
      'DOCKER_CONTAINER_NOT_RUNNING',
      `Container "${containerName}" tidak dalam status running (actual=${String(c.State?.Status)}).`
    );
  }
  if (c.State?.Health?.Status !== 'healthy') {
    throw new DbIsolationError(
      'DOCKER_CONTAINER_UNHEALTHY',
      `Container "${containerName}" tidak healthy (actual=${String(c.State?.Health?.Status)}).`
    );
  }

  const labels = c.Config?.Labels ?? {};
  if (
    labels['com.docker.compose.project'] !== expectedProject ||
    labels['com.docker.compose.service'] !== expectedService ||
    labels['mas.v4.stage'] !== 'SL2' ||
    labels['mas.v4.isolation.class'] !== 'MAS_V4_SL2_ISOLATED_PG16'
  ) {
    throw new DbIsolationError(
      'DOCKER_COMPOSE_IDENTITY_MISMATCH',
      `Label Compose/SL2 container "${containerName}" tidak cocok (project=${String(labels['com.docker.compose.project'])}, service=${String(labels['com.docker.compose.service'])}, class=${String(labels['mas.v4.isolation.class'])}).`
    );
  }

  const mounts = c.Mounts ?? [];
  const hasDedicatedVolume = mounts.some(
    (m) =>
      m.Type === 'volume' &&
      m.Name === expectedVolume &&
      m.Destination === EXPECTED_SL2_DOCKER_VOLUME_DEST
  );
  if (!hasDedicatedVolume) {
    throw new DbIsolationError(
      'DOCKER_VOLUME_MISMATCH',
      `Container "${containerName}" tidak memasang volume khusus "${expectedVolume}" pada ${EXPECTED_SL2_DOCKER_VOLUME_DEST}.`
    );
  }

  const portBindings = c.NetworkSettings?.Ports?.['5432/tcp'] ?? [];
  if (!Array.isArray(portBindings) || portBindings.length === 0) {
    throw new DbIsolationError(
      'DOCKER_PORT_MAPPING_MISSING',
      `Container "${containerName}" tidak memiliki pemetaan port 5432/tcp.`
    );
  }
  const hasInvalidBinding = portBindings.some(
    (b) => !EXPECTED_SL2_LOOPBACK_HOSTS.has((b.HostIp ?? '').trim()) || Number(b.HostPort) !== expectedPort
  );
  if (hasInvalidBinding) {
    throw new DbIsolationError(
      'DOCKER_PORT_BINDING_UNSAFE',
      `Pemetaan port container "${containerName}" wajib loopback eksklusif ke port ${expectedPort}; ditemukan ${JSON.stringify(portBindings)}.`
    );
  }
  const hostIp = (portBindings[0]?.HostIp ?? '').trim();

  const imageId = (c.Image ?? '').trim();
  if (!imageId) {
    throw new DbIsolationError('DOCKER_IMAGE_ID_MISSING', `Image ID container "${containerName}" kosong.`);
  }
  let images: DockerInspectImage[];
  try {
    images = JSON.parse(runDocker(['image', 'inspect', imageId])) as DockerInspectImage[];
  } catch (err) {
    if (err instanceof DbIsolationError) throw err;
    throw new DbIsolationError('DOCKER_IMAGE_INSPECT_PARSE_FAILED', 'Output JSON docker image inspect tidak valid.');
  }
  const repoDigests = images[0]?.RepoDigests ?? [];
  const digestMatched = repoDigests.some((rd) => rd.endsWith(`@${expectedDigest}`));
  const configImageMatches = (c.Config?.Image ?? '').includes(`@${expectedDigest}`);
  if (!digestMatched || !configImageMatches) {
    throw new DbIsolationError(
      'DOCKER_IMAGE_DIGEST_MISMATCH',
      `Digest image container "${containerName}" tidak sesuai pin resmi (${expectedDigest}); Config.Image=${String(c.Config?.Image)}, RepoDigests=${JSON.stringify(repoDigests)}.`
    );
  }

  const controlOutput = runDocker(['exec', containerId, 'pg_controldata', EXPECTED_SL2_DOCKER_VOLUME_DEST]);
  const sysIdMatch = controlOutput.match(/Database system identifier:\s+(\d+)/);
  const clusterSystemIdentifier = sysIdMatch?.[1];
  if (!clusterSystemIdentifier) {
    throw new DbIsolationError(
      'DOCKER_PG_CONTROLDATA_FAILED',
      `Gagal membaca Database system identifier dari pg_controldata di container "${containerName}".`
    );
  }

  return {
    containerId,
    containerName,
    composeProject: expectedProject,
    composeService: expectedService,
    imageDigest: expectedDigest,
    volumeName: expectedVolume,
    hostIp,
    hostPort: expectedPort,
    clusterSystemIdentifier,
  };
}

/**
 * SL2-R04A: Cryptographically/independently binds an active TCP `pg` client connection to
 * the inspected Docker container via:
 *   1. Host/port endpoint verification (loopback + isolated port 55432),
 *   2. PostgreSQL major version 16 verification,
 *   3. Exact 64-bit `pg_control_system().system_identifier` match against container `pg_controldata`, AND
 *   4. Live CSPRNG `application_name` + `pg_backend_pid()` presence check executed inside the verified
 *      Docker container's `pg_stat_activity` via `docker exec <containerId>`.
 */
function isPgControlSystemPrivilegeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return code === '42501' && /pg_control_system/i.test(msg);
}

export async function verifyConnectionBoundToDockerCluster(
  client: QueryableClient,
  options: {
    host: string;
    port: number;
    expectedDatabase: string;
    dockerCluster?: VerifiedDockerClusterIdentity;
    dockerRunner?: DockerCommandRunner;
  }
): Promise<{
  dockerCluster: VerifiedDockerClusterIdentity;
  serverVersionNum: number;
  databaseName: string;
  backendPid: number;
  clusterSystemIdentifier: string;
}> {
  if (!EXPECTED_SL2_LOOPBACK_HOSTS.has(options.host.trim())) {
    throw new DbIsolationError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `Koneksi SL2 menolak host non-loopback: ${options.host}`
    );
  }
  if (options.port !== EXPECTED_SL2_ISOLATED_PORT) {
    throw new DbIsolationError(
      'UNAPPROVED_DB_PORT',
      `Koneksi SL2 wajib port terisolasi ${EXPECTED_SL2_ISOLATED_PORT}, ditolak: ${options.port}`
    );
  }

  const runDocker = options.dockerRunner ?? defaultDockerCommandRunner;
  const dockerCluster =
    options.dockerCluster ??
    inspectVerifiedSl2DockerCluster({
      expectedHostPort: options.port,
      dockerRunner: runDocker,
    });

  if (dockerCluster.hostPort !== options.port) {
    throw new DbIsolationError(
      'DOCKER_PORT_MISMATCH',
      `Port target (${options.port}) tidak cocok dengan port container Docker terverifikasi (${dockerCluster.hostPort}).`
    );
  }

  const challengeNonce = `mas-sl2-bind-${crypto.randomBytes(12).toString('hex')}`;
  const prevAppRes = await client.query<{ prev_app: string }>(`SELECT current_setting('application_name', true) AS prev_app;`);
  const prevAppName = prevAppRes.rows[0]?.prev_app ?? '';

  try {
    await client.query(`SELECT set_config('application_name', $1, false);`, [challengeNonce]);

    const probeRes = await client.query<{
      ver_num: number;
      db_name: string;
      backend_pid: number;
      pg_sysid: string;
    }>(`
      SELECT
        current_setting('server_version_num')::int AS ver_num,
        current_database() AS db_name,
        pg_backend_pid() AS backend_pid,
        (SELECT system_identifier::text FROM pg_control_system()) AS pg_sysid;
    `);

    const probe = probeRes.rows[0];
    if (!probe) {
      throw new DbIsolationError('TARGET_METADATA_UNAVAILABLE', 'Gagal membaca metadata versi/PID/system_identifier PG.');
    }

    if (probe.ver_num < 160000 || probe.ver_num >= 170000) {
      throw new DbIsolationError(
        'WRONG_POSTGRES_MAJOR_VERSION',
        `Target database wajib PostgreSQL 16 (160000..169999), ditemukan server_version_num=${probe.ver_num}.`
      );
    }

    if (probe.db_name !== options.expectedDatabase) {
      throw new DbIsolationError(
        'TARGET_DATABASE_MISMATCH',
        `Database aktual "${probe.db_name}" tidak cocok dengan target yang diminta "${options.expectedDatabase}".`
      );
    }

    if (probe.pg_sysid !== dockerCluster.clusterSystemIdentifier) {
      throw new DbIsolationError(
        'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH',
        `PostgreSQL system_identifier (${probe.pg_sysid}) tidak cocok dengan container Docker ${dockerCluster.containerName} (${dockerCluster.clusterSystemIdentifier}).`
      );
    }

    if (!Number.isInteger(probe.backend_pid) || probe.backend_pid <= 0) {
      throw new DbIsolationError('INVALID_BACKEND_PID', `Backend PID tidak valid: ${String(probe.backend_pid)}`);
    }
    if (!/^[a-z_][a-z0-9_]*$/.test(probe.db_name)) {
      throw new DbIsolationError('UNAPPROVED_ISOLATED_DATABASE', `Nama database tidak valid: ${probe.db_name}`);
    }

    const activitySql =
      `SELECT count(*)::int FROM pg_stat_activity ` +
      `WHERE pid = ${probe.backend_pid} ` +
      `AND datname = '${probe.db_name}' ` +
      `AND application_name = '${challengeNonce}';`;

    const containerCountRaw = runDocker([
      'exec',
      dockerCluster.containerId,
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-tAqc',
      activitySql,
    ]).trim();

    if (containerCountRaw !== '1') {
      throw new DbIsolationError(
        'CLUSTER_CONNECTION_BINDING_FAILED',
        `Sesi koneksi TCP (pid=${probe.backend_pid}, db=${probe.db_name}) TIDAK ditemukan pada pg_stat_activity container Docker "${dockerCluster.containerName}" (count=${containerCountRaw}). Kemungkinan mengarah ke instance PostgreSQL lain!`
      );
    }

    return {
      dockerCluster,
      serverVersionNum: probe.ver_num,
      databaseName: probe.db_name,
      backendPid: probe.backend_pid,
      clusterSystemIdentifier: probe.pg_sysid,
    };
  } finally {
    await client.query(`SELECT set_config('application_name', $1, false);`, [prevAppName]).catch(() => undefined);
  }
}

export function resolveConfiguredClusterProvider(
  rawEnv: Record<string, string | undefined> = process.env
): ClusterIsolationProvider {
  const raw = (rawEnv.MAS_CLUSTER_ISOLATION_PROVIDER ?? '').trim();
  if (!raw || raw === 'DOCKER_SL2') {
    return 'DOCKER_SL2';
  }
  if (raw === 'NATIVE_PG16_STAGING') {
    return 'NATIVE_PG16_STAGING';
  }
  if (raw === 'NATIVE_PG16_PRODUCTION') {
    return 'NATIVE_PG16_PRODUCTION';
  }
  throw new DbIsolationError(
    'UNSUPPORTED_CLUSTER_PROVIDER',
    `MAS_CLUSTER_ISOLATION_PROVIDER tidak dikenal: "${raw}". Gunakan 'DOCKER_SL2' atau 'NATIVE_PG16_STAGING'.`
  );
}

function makeDefaultNativeProbeRunner(probePath: string): NativeClusterCommandRunner {
  return (args: readonly string[]): string => runFixedNativeProbe(probePath, args);
}

function defaultNativeProbeRunner(args: readonly string[]): string {
  return runFixedNativeProbe(EXPECTED_SL2E_NATIVE_PROBE_PATH, args);
}

function runFixedNativeProbe(probePath: string, args: readonly string[]): string {
  if (args.length > 0) {
    throw new DbIsolationError(
      'NATIVE_PROBE_ARGS_FORBIDDEN',
      'Probe cluster PostgreSQL 16 native menolak argumen dinamis (fixed-input only).'
    );
  }
  try {
    return execFileSync('sudo', ['-n', probePath], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DbIsolationError(
      'NATIVE_PROBE_EXECUTION_FAILED',
      `Gagal menjalankan probe cluster native ${probePath}: ${detail}`
    );
  }
}

function readLinuxProcStatusIds(pid: number): { ppid: number; uid: number } | null {
  try {
    const content = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const ppidMatch = content.match(/^PPid:\s+(\d+)/m);
    const uidMatch = content.match(/^Uid:\s+(\d+)/m);
    if (!ppidMatch?.[1] || !uidMatch?.[1]) return null;
    return {
      ppid: Number.parseInt(ppidMatch[1], 10),
      uid: Number.parseInt(uidMatch[1], 10),
    };
  } catch {
    return null;
  }
}

function defaultNativeProcessParentVerifier(args: {
  backendPid: number;
  expectedPostmasterPid: number;
  probeChildProcesses?: readonly NativeProbeChildProcess[];
}): boolean {
  if (process.platform === 'linux') {
    const backendIds = readLinuxProcStatusIds(args.backendPid);
    const postmasterIds = readLinuxProcStatusIds(args.expectedPostmasterPid);
    if (backendIds && postmasterIds) {
      return backendIds.ppid === args.expectedPostmasterPid && backendIds.uid === postmasterIds.uid;
    }
  }
  if (args.probeChildProcesses && args.probeChildProcesses.length > 0) {
    return args.probeChildProcesses.some(
      (c) => c.pid === args.backendPid && c.ppid === args.expectedPostmasterPid
    );
  }
  return false;
}

function normalizeSocketAddress(raw: string): string {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  const zoneIdx = trimmed.indexOf('%');
  return zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;
}

function areAllAddressesLoopback(rawList: string): string[] {
  const parts = rawList
    .split(',')
    .map((p) => normalizeSocketAddress(p))
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new DbIsolationError(
      'NATIVE_LISTEN_ADDRESSES_EMPTY',
      'PostgreSQL live listen_addresses kosong atau tidak terlaporkan.'
    );
  }
  for (const addr of parts) {
    if (!EXPECTED_SL2_LOOPBACK_HOSTS.has(addr)) {
      throw new DbIsolationError(
        'NATIVE_NON_LOOPBACK_CONFIG',
        `Konfigurasi live PostgreSQL listen_addresses mengandung alamat non-loopback terlarang: "${addr}" (lengkap="${rawList}").`
      );
    }
  }
  return parts;
}

/**
 * SL2E-R03 & SL2E-F04: Fail-closed verification of isolated native Ubuntu 22.04 PostgreSQL 16 staging cluster
 * (`16/mas_v4_staging`) via fixed-input root-owned probe, binary/datadir/permission/root-identity/sysid checks,
 * live PG configuration, live postmaster cmdline, and exhaustive OS socket listener inspection proving
 * exclusive loopback binding (zero public or dual listeners).
 */
export function inspectVerifiedNativePg16Cluster(options?: {
  expectedHostPort?: number;
  expectedClusterName?: string;
  expectedServiceUnit?: string;
  expectedDataDir?: string;
  expectedStagingOwner?: string;
  nativeRunner?: NativeClusterCommandRunner;
  /** SL9: STAGING (default, unchanged) or PRODUCTION expectations */
  profile?: NativeClusterProfile;
}): VerifiedNativePg16ClusterIdentity {
  const profile = options?.profile ?? NATIVE_STAGING_PROFILE;
  const isProductionProfile = profile.provider === 'NATIVE_PG16_PRODUCTION';
  const expectedPort = options?.expectedHostPort ?? profile.port;
  const expectedClusterName = options?.expectedClusterName ?? profile.clusterName;
  const expectedServiceUnit = options?.expectedServiceUnit ?? profile.serviceUnit;
  const expectedDataDir = options?.expectedDataDir ?? profile.dataDir;
  const expectedStagingOwner = options?.expectedStagingOwner ?? EXPECTED_SL2E_NATIVE_STAGING_OWNER;
  const runNative =
    options?.nativeRunner ?? (isProductionProfile ? makeDefaultNativeProbeRunner(profile.probePath) : defaultNativeProbeRunner);

  let rawOutput: string;
  try {
    rawOutput = runNative([]);
  } catch (err) {
    if (err instanceof DbIsolationError) throw err;
    throw new DbIsolationError(
      'NATIVE_PROBE_EXECUTION_FAILED',
      `Gagal memanggil native cluster probe: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: Partial<VerifiedNativePg16ClusterIdentity> & { liveSystemIdentifier?: string };
  try {
    parsed = JSON.parse(rawOutput) as Partial<VerifiedNativePg16ClusterIdentity> & {
      liveSystemIdentifier?: string;
    };
  } catch {
    throw new DbIsolationError(
      'NATIVE_PROBE_PARSE_FAILED',
      'Output JSON probe cluster native tidak valid.'
    );
  }

  if (parsed.osId !== 'ubuntu' || parsed.osVersionId !== '22.04' || parsed.arch !== 'x86_64') {
    throw new DbIsolationError(
      'NATIVE_OS_ENVIRONMENT_MISMATCH',
      `Lingkungan OS staging native wajib Ubuntu 22.04 x86_64; ditemukan os=${String(parsed.osId)}:${String(parsed.osVersionId)} (${String(parsed.arch)}).`
    );
  }

  if (
    parsed.pgBinaryPath !== EXPECTED_SL2E_NATIVE_PG_BINARY ||
    typeof parsed.pgBinaryVersion !== 'string' ||
    !/^16\.\d+/.test(parsed.pgBinaryVersion.trim())
  ) {
    throw new DbIsolationError(
      'NATIVE_PG_EXECUTABLE_MISMATCH',
      `Executable PostgreSQL native wajib ${EXPECTED_SL2E_NATIVE_PG_BINARY} versi 16.x; ditemukan ${String(parsed.pgBinaryPath)} (${String(parsed.pgBinaryVersion)}).`
    );
  }

  // staging: dedicated staging owner + official school data FORBIDDEN; production: dedicated service account + explicit official-data target
  const ownerAndDataPolicyOk = isProductionProfile
    ? parsed.productionOwner === profile.owner && parsed.officialDataTarget === true && parsed.forbidOfficialSchoolData === false
    : parsed.stagingOwner === expectedStagingOwner && parsed.forbidOfficialSchoolData === true;
  if (
    parsed.provider !== profile.provider ||
    parsed.clusterName !== expectedClusterName ||
    parsed.serviceUnit !== expectedServiceUnit ||
    !ownerAndDataPolicyOk
  ) {
    throw new DbIsolationError(
      'NATIVE_CLUSTER_IDENTITY_MISMATCH',
      `Identitas cluster staging native tidak cocok (provider=${String(parsed.provider)}, cluster=${String(parsed.clusterName)}, unit=${String(parsed.serviceUnit)}, owner=${String(parsed.stagingOwner)}, forbidOfficial=${String(parsed.forbidOfficialSchoolData)}).`
    );
  }

  if (
    parsed.serviceActive !== true ||
    parsed.serviceUser !== 'postgres' ||
    typeof parsed.postmasterPid !== 'number' ||
    !Number.isInteger(parsed.postmasterPid) ||
    parsed.postmasterPid <= 0
  ) {
    throw new DbIsolationError(
      'NATIVE_SERVICE_NOT_ACTIVE',
      `Unit layanan PostgreSQL 16 staging tidak aktif atau bukan milik postgres (active=${String(parsed.serviceActive)}, user=${String(parsed.serviceUser)}, pid=${String(parsed.postmasterPid)}).`
    );
  }

  const cmdline = typeof parsed.postmasterCmdline === 'string' ? parsed.postmasterCmdline.trim() : '';
  if (!cmdline.includes(EXPECTED_SL2E_NATIVE_PG_BINARY) || !cmdline.includes(expectedDataDir)) {
    throw new DbIsolationError(
      'NATIVE_POSTMASTER_CMDLINE_MISMATCH',
      `Command-line proses postmaster (pid=${parsed.postmasterPid}) tidak terbukti menunjuk ke ${EXPECTED_SL2E_NATIVE_PG_BINARY} -D ${expectedDataDir}: "${cmdline}".`
    );
  }

  if (parsed.canonicalDataDir !== expectedDataDir || parsed.liveDataDirectory !== expectedDataDir) {
    throw new DbIsolationError(
      'NATIVE_DATADIR_PATH_MISMATCH',
      `Direktori data PostgreSQL 16 native (disk="${String(parsed.canonicalDataDir)}", live="${String(parsed.liveDataDirectory)}") wajib kanonik "${expectedDataDir}".`
    );
  }

  if (parsed.dataDirOwner !== 'postgres:postgres' || parsed.dataDirMode !== '0700') {
    throw new DbIsolationError(
      'NATIVE_DATADIR_PERMISSION_UNSAFE',
      `Izin direktori data PostgreSQL wajib postgres:postgres mode 0700 (non-world-readable); ditemukan ${String(parsed.dataDirOwner)} (${String(parsed.dataDirMode)}).`
    );
  }

  if (typeof parsed.liveListenAddresses !== 'string' || parsed.livePort !== expectedPort) {
    throw new DbIsolationError(
      'NATIVE_ENDPOINT_BINDING_UNSAFE',
      `Konfigurasi live PostgreSQL wajib loopback pada port ${expectedPort}; ditemukan liveListenAddresses=${String(parsed.liveListenAddresses)}, livePort=${String(parsed.livePort)}.`
    );
  }
  if (parsed.probeViaUnixSocket === true && parsed.probeInetServerPort !== null && parsed.probeInetServerPort !== undefined) {
    throw new DbIsolationError(
      'NATIVE_ENDPOINT_BINDING_UNSAFE',
      `Probe Unix-socket wajib melaporkan probeInetServerPort=null; ditemukan ${String(parsed.probeInetServerPort)}.`
    );
  }
  const configuredLoopbackHosts = areAllAddressesLoopback(parsed.liveListenAddresses);

  if (!Array.isArray(parsed.actualListeners) || parsed.actualListeners.length === 0) {
    throw new DbIsolationError(
      'NATIVE_LISTENER_VERIFICATION_FAILED',
      `Probe tidak mengembalikan bukti pendengar jaringan aktual (actualListeners kosong) pada port ${expectedPort}.`
    );
  }

  const normalizedListenerHosts: string[] = [];
  for (const listener of parsed.actualListeners) {
    if (!listener || typeof listener.localAddress !== 'string' || listener.port !== expectedPort) {
      throw new DbIsolationError(
        'NATIVE_LISTENER_VERIFICATION_FAILED',
        `Entri pendengar jaringan aktual tidak valid pada port ${expectedPort}: ${JSON.stringify(listener)}.`
      );
    }
    const cleanAddr = normalizeSocketAddress(listener.localAddress);
    if (!EXPECTED_SL2_LOOPBACK_HOSTS.has(cleanAddr)) {
      throw new DbIsolationError(
        'NATIVE_PUBLIC_LISTENER_DETECTED',
        `Pendengar jaringan non-loopback/publik terdeteksi pada port ${expectedPort}: "${listener.localAddress}" (daftar penuh=${JSON.stringify(parsed.actualListeners)}).`
      );
    }
    if (listener.pid !== parsed.postmasterPid) {
      throw new DbIsolationError(
        'NATIVE_LISTENER_PID_MISMATCH',
        `Pendengar pada ${cleanAddr}:${expectedPort} dimiliki PID asing (${String(listener.pid)}), bukan postmaster terverifikasi (${parsed.postmasterPid}).`
      );
    }
    normalizedListenerHosts.push(cleanAddr);
  }

  const sysId = typeof parsed.clusterSystemIdentifier === 'string' ? parsed.clusterSystemIdentifier.trim() : '';
  if (!/^\d{10,25}$/.test(sysId)) {
    throw new DbIsolationError(
      'NATIVE_CONTROLDATA_SYSID_INVALID',
      `Database system identifier pg_controldata tidak valid: "${sysId}".`
    );
  }

  if (parsed.liveSystemIdentifier && parsed.liveSystemIdentifier.trim() !== sysId) {
    throw new DbIsolationError(
      'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH',
      `Ketidakcocokan pg_control_system() (${parsed.liveSystemIdentifier}) vs pg_controldata (${sysId}).`
    );
  }

  const rootSysId = typeof parsed.rootIdentityClusterSysId === 'string' ? parsed.rootIdentityClusterSysId.trim() : '';
  if (
    parsed.rootIdentityOwner !== 'root:root' ||
    parsed.rootIdentityMode !== '0644' ||
    rootSysId !== sysId
  ) {
    throw new DbIsolationError(
      'NATIVE_ROOT_IDENTITY_MISMATCH',
      `Catatan identitas root-owned cluster staging (${profile.rootIdentityFile}) tidak cocok atau tidak tepercaya (owner=${String(parsed.rootIdentityOwner)}, mode=${String(parsed.rootIdentityMode)}, sysId=${rootSysId}, expected=${sysId}).`
    );
  }

  const resolvedListenHost = normalizedListenerHosts[0] ?? configuredLoopbackHosts[0]!;

  return {
    provider: profile.provider,
    hostname: typeof parsed.hostname === 'string' ? parsed.hostname : 'unknown',
    osId: parsed.osId,
    osVersionId: parsed.osVersionId,
    arch: parsed.arch,
    pgBinaryPath: parsed.pgBinaryPath,
    pgBinaryVersion: parsed.pgBinaryVersion.trim(),
    clusterName: parsed.clusterName,
    serviceUnit: parsed.serviceUnit,
    serviceActive: parsed.serviceActive,
    serviceUser: parsed.serviceUser,
    ...(typeof parsed.serviceUid === 'number' ? { serviceUid: parsed.serviceUid } : {}),
    canonicalDataDir: parsed.canonicalDataDir,
    dataDirOwner: parsed.dataDirOwner,
    dataDirMode: parsed.dataDirMode,
    postmasterPid: parsed.postmasterPid,
    postmasterCmdline: cmdline,
    liveListenAddresses: parsed.liveListenAddresses,
    livePort: parsed.livePort,
    liveDataDirectory: parsed.liveDataDirectory,
    actualListeners: parsed.actualListeners,
    ...(typeof parsed.probeViaUnixSocket === 'boolean' ? { probeViaUnixSocket: parsed.probeViaUnixSocket } : {}),
    ...(parsed.probeInetServerPort === null || typeof parsed.probeInetServerPort === 'number'
      ? { probeInetServerPort: parsed.probeInetServerPort }
      : {}),
    listenHost: resolvedListenHost,
    listenPort: expectedPort,
    stagingOwner: isProductionProfile ? '' : (parsed.stagingOwner ?? ''),
    clusterSystemIdentifier: sysId,
    ...(typeof parsed.rootIdentityFile === 'string' ? { rootIdentityFile: parsed.rootIdentityFile } : {}),
    rootIdentityOwner: parsed.rootIdentityOwner,
    rootIdentityMode: parsed.rootIdentityMode,
    rootIdentityClusterSysId: rootSysId,
    forbidOfficialSchoolData: !isProductionProfile,
    ...(isProductionProfile ? { productionOwner: profile.owner, officialDataTarget: true } : {}),
    ...(Array.isArray(parsed.activeSessions) ? { activeSessions: parsed.activeSessions } : {}),
    ...(Array.isArray(parsed.childProcesses) ? { childProcesses: parsed.childProcesses } : {}),
  };
}

/**
 * SL2E-R03: Binds a live TCP `pg` connection strictly to the verified native PostgreSQL 16
 * staging cluster via endpoint check, PG 16 version, `system_identifier` parity, `/proc` PPid lineage,
 * and independent out-of-band `pg_stat_activity` session challenge verification.
 */
export async function verifyConnectionBoundToNativeCluster(
  client: QueryableClient,
  options: {
    host: string;
    port: number;
    expectedDatabase: string;
    nativeCluster?: VerifiedNativePg16ClusterIdentity;
    nativeRunner?: NativeClusterCommandRunner;
    verifyBackendProcessParent?: NativeProcessParentVerifier;
    activityVerifier?: NativeActivityVerifier;
    profile?: NativeClusterProfile;
  }
): Promise<{
  nativeCluster: VerifiedNativePg16ClusterIdentity;
  serverVersionNum: number;
  databaseName: string;
  backendPid: number;
  clusterSystemIdentifier: string;
}> {
  if (!EXPECTED_SL2_LOOPBACK_HOSTS.has(options.host.trim())) {
    throw new DbIsolationError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `Koneksi SL2E menolak host non-loopback: ${options.host}`
    );
  }
  const profile =
    options.profile ?? (options.nativeCluster?.provider === 'NATIVE_PG16_PRODUCTION' ? NATIVE_PRODUCTION_PROFILE : NATIVE_STAGING_PROFILE);
  if (options.port !== profile.port) {
    throw new DbIsolationError(
      'UNAPPROVED_DB_PORT',
      `Koneksi SL2E wajib port terisolasi ${profile.port}, ditolak: ${options.port}`
    );
  }

  const runNative =
    options.nativeRunner ??
    (profile.provider === 'NATIVE_PG16_PRODUCTION' ? makeDefaultNativeProbeRunner(profile.probePath) : defaultNativeProbeRunner);
  const nativeCluster =
    options.nativeCluster ??
    inspectVerifiedNativePg16Cluster({
      expectedHostPort: options.port,
      nativeRunner: runNative,
      profile,
    });
  if (nativeCluster.provider !== profile.provider) {
    throw new DbIsolationError(
      'NATIVE_PROVIDER_PROFILE_MISMATCH',
      `Identitas cluster terverifikasi (${nativeCluster.provider}) tidak cocok dengan profil yang diminta (${profile.provider}).`
    );
  }

  if (nativeCluster.listenPort !== options.port) {
    throw new DbIsolationError(
      'NATIVE_PORT_MISMATCH',
      `Port target (${options.port}) tidak cocok dengan port cluster native terverifikasi (${nativeCluster.listenPort}).`
    );
  }

  const challengeNonce = `mas-sl2e-native-bind-${crypto.randomBytes(12).toString('hex')}`;
  const prevAppRes = await client.query<{ prev_app: string }>(
    `SELECT current_setting('application_name', true) AS prev_app;`
  );
  const prevAppName = prevAppRes.rows[0]?.prev_app ?? '';

  try {
    await client.query(`SELECT set_config('application_name', $1, false);`, [challengeNonce]);

    // Restricted roles (NOSUPERUSER: mas_migrator, mas_app_runtime, mas_maintenance) cannot examine
    // superuser-only GUCs like data_directory; root-owned native probe already verifies data_directory & listeners.
    let probe:
      | {
          ver_num: number;
          db_name: string;
          srv_addr: string | null;
          srv_port: number | null;
          backend_pid: number;
          pg_sysid: string | null;
        }
      | undefined;

    try {
      const probeRes = await client.query<{
        ver_num: number;
        db_name: string;
        srv_addr: string | null;
        srv_port: number | null;
        backend_pid: number;
        pg_sysid: string;
      }>(`
        SELECT
          current_setting('server_version_num')::int AS ver_num,
          current_database() AS db_name,
          host(inet_server_addr()) AS srv_addr,
          inet_server_port()::int AS srv_port,
          pg_backend_pid() AS backend_pid,
          (SELECT system_identifier::text FROM pg_control_system()) AS pg_sysid;
      `);
      probe = probeRes.rows[0];
    } catch (err) {
      if (!isPgControlSystemPrivilegeError(err)) {
        throw err;
      }
      const fallbackRes = await client.query<{
        ver_num: number;
        db_name: string;
        srv_addr: string | null;
        srv_port: number | null;
        backend_pid: number;
      }>(`
        SELECT
          current_setting('server_version_num')::int AS ver_num,
          current_database() AS db_name,
          host(inet_server_addr()) AS srv_addr,
          inet_server_port()::int AS srv_port,
          pg_backend_pid() AS backend_pid;
      `);
      const fb = fallbackRes.rows[0];
      probe = fb ? { ...fb, pg_sysid: null } : undefined;
    }

    if (!probe) {
      throw new DbIsolationError('TARGET_METADATA_UNAVAILABLE', 'Gagal membaca metadata versi/PID/system_identifier PG.');
    }

    if (probe.ver_num < 160000 || probe.ver_num >= 170000) {
      throw new DbIsolationError(
        'WRONG_POSTGRES_MAJOR_VERSION',
        `Target database wajib PostgreSQL 16 (160000..169999), ditemukan server_version_num=${probe.ver_num}.`
      );
    }

    if (probe.db_name !== options.expectedDatabase) {
      throw new DbIsolationError(
        'TARGET_DATABASE_MISMATCH',
        `Database aktual "${probe.db_name}" tidak cocok dengan target yang diminta "${options.expectedDatabase}".`
      );
    }

    const cleanSrvAddr = (probe.srv_addr ?? '').trim();
    if (
      cleanSrvAddr === '' ||
      !EXPECTED_SL2_LOOPBACK_HOSTS.has(cleanSrvAddr) ||
      probe.srv_port !== options.port
    ) {
      throw new DbIsolationError(
        'NATIVE_SERVER_ENDPOINT_MISMATCH',
        `Endpoint server aktual PG (${cleanSrvAddr}:${String(probe.srv_port)}) tidak cocok dengan 127.0.0.1:${options.port}.`
      );
    }

    if (probe.pg_sysid !== null && probe.pg_sysid !== nativeCluster.clusterSystemIdentifier) {
      throw new DbIsolationError(
        'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH',
        `PostgreSQL system_identifier (${probe.pg_sysid}) tidak cocok dengan cluster native ${nativeCluster.clusterName} (${nativeCluster.clusterSystemIdentifier}).`
      );
    }

    if (!Number.isInteger(probe.backend_pid) || probe.backend_pid <= 0) {
      throw new DbIsolationError('INVALID_BACKEND_PID', `Backend PID tidak valid: ${String(probe.backend_pid)}`);
    }
    if (!/^[a-z_][a-z0-9_]*$/.test(probe.db_name)) {
      throw new DbIsolationError('UNAPPROVED_ISOLATED_DATABASE', `Nama database tidak valid: ${probe.db_name}`);
    }

    let freshProbe: VerifiedNativePg16ClusterIdentity | undefined;
    if (probe.pg_sysid === null || !options.activityVerifier || !options.verifyBackendProcessParent) {
      freshProbe = inspectVerifiedNativePg16Cluster({
        expectedHostPort: options.port,
        nativeRunner: runNative,
        profile,
      });
      if (freshProbe.clusterSystemIdentifier !== nativeCluster.clusterSystemIdentifier) {
        throw new DbIsolationError(
          'CLUSTER_SYSTEM_IDENTIFIER_MISMATCH',
          'System identifier berubah di tengah sesi verifikasi cluster native.'
        );
      }
    }

    const parentVerifier = options.verifyBackendProcessParent ?? defaultNativeProcessParentVerifier;
    const parentMatched = parentVerifier({
      backendPid: probe.backend_pid,
      expectedPostmasterPid: nativeCluster.postmasterPid,
      ...(freshProbe?.childProcesses
        ? { probeChildProcesses: freshProbe.childProcesses }
        : nativeCluster.childProcesses
          ? { probeChildProcesses: nativeCluster.childProcesses }
          : {}),
    });
    if (!parentMatched) {
      throw new DbIsolationError(
        'NATIVE_BACKEND_PPID_MISMATCH',
        `Proses backend PG (pid=${probe.backend_pid}) tidak terbukti anak dari postmaster terverifikasi (ppid=${nativeCluster.postmasterPid}).`
      );
    }

    let matchCount: number;
    if (options.activityVerifier) {
      matchCount = Number(
        await options.activityVerifier({
          backendPid: probe.backend_pid,
          databaseName: probe.db_name,
          challengeNonce,
        })
      );
    } else {
      const sessions = freshProbe?.activeSessions ?? [];
      matchCount = sessions.filter(
        (s) => s.pid === probe.backend_pid && s.datname === probe.db_name && s.applicationName === challengeNonce
      ).length;
    }

    if (matchCount !== 1) {
      throw new DbIsolationError(
        'CLUSTER_CONNECTION_BINDING_FAILED',
        `Sesi koneksi TCP (pid=${probe.backend_pid}, db=${probe.db_name}) TIDAK ditemukan pada pg_stat_activity cluster native "${nativeCluster.clusterName}" (count=${String(matchCount)}).`
      );
    }

    return {
      nativeCluster,
      serverVersionNum: probe.ver_num,
      databaseName: probe.db_name,
      backendPid: probe.backend_pid,
      clusterSystemIdentifier: probe.pg_sysid ?? freshProbe!.clusterSystemIdentifier,
    };
  } finally {
    await client.query(`SELECT set_config('application_name', $1, false);`, [prevAppName]).catch(() => undefined);
  }
}

export async function verifyIsolatedPostgres16Target(
  client: QueryableClient,
  options?: {
    requireDisposableTestDb?: boolean;
    requireIdentityMarker?: boolean;
    bootstrapMode?: IsolationBootstrapMode;
    dockerClusterBinding?: {
      host: string;
      port: number;
      expectedDatabase: string;
      dockerCluster?: VerifiedDockerClusterIdentity;
      dockerRunner?: DockerCommandRunner;
    };
    nativeClusterBinding?: {
      host: string;
      port: number;
      expectedDatabase: string;
      nativeCluster?: VerifiedNativePg16ClusterIdentity;
      nativeRunner?: NativeClusterCommandRunner;
      verifyBackendProcessParent?: NativeProcessParentVerifier;
      activityVerifier?: NativeActivityVerifier;
      profile?: NativeClusterProfile;
    };
    allowMaintenanceDbForClusterAdmin?: boolean;
    /** SL9: the runtime environment of the caller (readiness). PRODUCTION accepts ONLY mas_v4_prod with the final production identity. */
    expectedEnvironment?: 'PRODUCTION' | 'NON_PRODUCTION';
    /** SL9: ONLY the production migration runner may continue a production bootstrap whose step-3 row is still transitional (before step 35). */
    allowProductionBootstrapTransitional?: boolean;
  }
): Promise<IsolatedTargetInfo> {
  const bootstrapMode: IsolationBootstrapMode =
    options?.bootstrapMode ??
    (options?.requireIdentityMarker === false ? 'VERIFIED_FRESH_BOOTSTRAP' : 'EXISTING_DATABASE');

  if (options?.dockerClusterBinding && options?.nativeClusterBinding) {
    throw new DbIsolationError(
      'AMBIGUOUS_CLUSTER_BINDING',
      'Konfigurasi tidak valid: dockerClusterBinding dan nativeClusterBinding tidak boleh diberikan bersamaan.'
    );
  }

  let verifiedDocker: VerifiedDockerClusterIdentity | undefined;
  let verifiedNative: VerifiedNativePg16ClusterIdentity | undefined;
  let verifiedBackendPid: number | undefined;

  if (options?.dockerClusterBinding) {
    const bound = await verifyConnectionBoundToDockerCluster(client, options.dockerClusterBinding);
    verifiedDocker = bound.dockerCluster;
    verifiedBackendPid = bound.backendPid;
  } else if (options?.nativeClusterBinding) {
    const bound = await verifyConnectionBoundToNativeCluster(client, options.nativeClusterBinding);
    verifiedNative = bound.nativeCluster;
    verifiedBackendPid = bound.backendPid;
  } else if (bootstrapMode !== 'EXISTING_DATABASE') {
    throw new DbIsolationError(
      'BOOTSTRAP_REQUIRES_VERIFIED_DOCKER_CLUSTER',
      `Mode ${bootstrapMode} hanya diizinkan setelah verifikasi penuh identitas cluster (Docker SL2 atau Native PG16 Staging).`
    );
  }

  const metaRes = await client.query<{
    ver_num: number;
    db_name: string;
    srv_port: number | null;
    id_tbl: string | null;
    mig_tbl: string | null;
    public_table_count: number;
  }>(`
    SELECT
      current_setting('server_version_num')::int AS ver_num,
      current_database() AS db_name,
      inet_server_port() AS srv_port,
      to_regclass('mas_meta.environment_identity')::text AS id_tbl,
      to_regclass('mas_meta.schema_migrations')::text AS mig_tbl,
      (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS public_table_count;
  `);

  const meta = metaRes.rows[0];
  if (!meta) {
    throw new DbIsolationError('TARGET_METADATA_UNAVAILABLE', 'Gagal membaca metadata versi/identitas target database.');
  }

  if (meta.ver_num < 160000 || meta.ver_num >= 170000) {
    throw new DbIsolationError(
      'WRONG_POSTGRES_MAJOR_VERSION',
      `Target database wajib PostgreSQL 16 (160000..169999), ditemukan server_version_num=${meta.ver_num}.`
    );
  }

  // Maintenance DB ('postgres') is permitted ONLY for verified cluster-bound admin ops (CREATE/DROP disposable test DB)
  if (options?.allowMaintenanceDbForClusterAdmin && meta.db_name === 'postgres') {
    if (!verifiedDocker && !verifiedNative) {
      throw new DbIsolationError(
        'MAINTENANCE_DB_REQUIRES_DOCKER_BINDING',
        'Akses database pemeliharaan "postgres" untuk operasi admin wajib terverifikasi ke cluster SL2/SL2E terisolasi.'
      );
    }
    return {
      serverVersionNum: meta.ver_num,
      databaseName: meta.db_name,
      serverPort: meta.srv_port,
      environmentClass: null,
      allowSyntheticFixtures: false,
      bootstrapMode: 'EXISTING_DATABASE',
      ...(verifiedDocker ? { dockerCluster: verifiedDocker } : {}),
      ...(verifiedNative ? { nativeCluster: verifiedNative } : {}),
      ...(verifiedBackendPid !== undefined ? { backendPid: verifiedBackendPid } : {}),
    };
  }

  const isDevDb = meta.db_name === 'mas_v4_sl2_dev';
  const isDisposableTestDb = isDisposableSl2TestDbName(meta.db_name);
  const isProductionDb = meta.db_name === EXPECTED_PROD_DATABASE;
  const productionBound = verifiedNative?.provider === 'NATIVE_PG16_PRODUCTION';

  if (isProductionDb) {
    // SL9: the production database is reachable ONLY through the verified production cluster provider (migration runner) or by the
    // production runtime's readiness check; never by a staging/Docker binding, never by a non-production runtime, never for fixtures
    const productionRuntime =
      !verifiedDocker && !verifiedNative && options?.expectedEnvironment === 'PRODUCTION' && bootstrapMode === 'EXISTING_DATABASE';
    if (!productionBound && !productionRuntime) {
      throw new DbIsolationError(
        'PRODUCTION_TARGET_UNVERIFIED',
        `Database produksi "${meta.db_name}" hanya boleh diakses melalui provider NATIVE_PG16_PRODUCTION terverifikasi atau runtime produksi.`
      );
    }
    if (options?.requireDisposableTestDb) {
      throw new DbIsolationError(
        'DISPOSABLE_TEST_DB_REQUIRED',
        `Fixture/rehearsal sintetis tidak pernah diizinkan pada database produksi "${meta.db_name}".`
      );
    }
    const cnRes = await client.query<{ cluster_name: string | null }>(`SELECT current_setting('cluster_name', true) AS cluster_name;`);
    const liveClusterName = cnRes.rows[0]?.cluster_name ?? '';
    if (liveClusterName !== EXPECTED_PROD_NATIVE_CLUSTER_NAME) {
      throw new DbIsolationError(
        'PRODUCTION_CLUSTER_MISMATCH',
        `Database produksi wajib berada di cluster ${EXPECTED_PROD_NATIVE_CLUSTER_NAME}; ditemukan cluster_name="${liveClusterName}".`
      );
    }
  } else {
    if (productionBound) {
      throw new DbIsolationError(
        'PRODUCTION_PROVIDER_TARGET_MISMATCH',
        `Provider produksi hanya mengizinkan database ${EXPECTED_PROD_DATABASE}; ditolak "${meta.db_name}".`
      );
    }
    if (options?.expectedEnvironment === 'PRODUCTION') {
      throw new DbIsolationError(
        'PRODUCTION_RUNTIME_TARGET_MISMATCH',
        `Runtime produksi menolak database non-produksi "${meta.db_name}".`
      );
    }
    if (!isDevDb && !isDisposableTestDb) {
      throw new DbIsolationError(
        'UNAPPROVED_ISOLATED_DATABASE',
        `Operasi SL2/SL2E ditolak pada database non-terisolasi "${meta.db_name}".`
      );
    }
  }

  if (options?.requireDisposableTestDb && !isDisposableTestDb) {
    throw new DbIsolationError(
      'DISPOSABLE_TEST_DB_REQUIRED',
      `Fixture/rehearsal sintetis wajib berjalan di database sekali pakai "mas_v4_sl2_test*", ditolak pada "${meta.db_name}".`
    );
  }

  if (!meta.id_tbl) {
    if (bootstrapMode === 'EXISTING_DATABASE') {
      throw new DbIsolationError(
        'IDENTITY_MARKER_MISSING',
        `Database eksisting "${meta.db_name}" tidak memiliki mas_meta.environment_identity; ditolak di luar jalur bootstrap baru terverifikasi.`
      );
    }

    if (bootstrapMode === 'VERIFIED_FRESH_BOOTSTRAP') {
      if (meta.mig_tbl !== null || meta.public_table_count > 0) {
        throw new DbIsolationError(
          'EXISTING_DATABASE_MISSING_IDENTITY_MARKER',
          `Database "${meta.db_name}" bukan database kosong baru (public_tables=${meta.public_table_count}, ledger=${String(meta.mig_tbl)}), namun kehilangan mas_meta.environment_identity; bootstrap baru ditolak fail-closed.`
        );
      }
    } else if (bootstrapMode === 'VERIFIED_BOOTSTRAP_CONTINUATION') {
      if (!meta.mig_tbl) {
        throw new DbIsolationError(
          'BOOTSTRAP_CONTINUATION_LEDGER_MISSING',
          'Kelanjutan bootstrap mengharapkan mas_meta.schema_migrations dari langkah 0001.'
        );
      }
      const seqCheck = await client.query<{ cnt: number; min_seq: number; max_seq: number }>(
        `SELECT count(*)::int AS cnt, COALESCE(min(seq_no), 0)::int AS min_seq, COALESCE(max(seq_no), 0)::int AS max_seq FROM mas_meta.schema_migrations;`
      );
      const seqRow = seqCheck.rows[0];
      if (!seqRow || seqRow.cnt < 1 || seqRow.min_seq !== 1 || seqRow.max_seq !== seqRow.cnt) {
        throw new DbIsolationError(
          'BOOTSTRAP_CONTINUATION_INVALID_STATE',
          `Kelanjutan bootstrap mengharapkan prefiks ledger kontigu 1..N (ditemukan cnt=${String(seqRow?.cnt)}, min_seq=${String(seqRow?.min_seq)}, max_seq=${String(seqRow?.max_seq)}).`
        );
      }

      const contStateRes = await client.query<{
        unexpected_schemas: number;
        owned_schema_cnt: number;
        auth_users_tbl: string | null;
        rt_channels_tbl: string | null;
        rt_messages_tbl: string | null;
        fn_auth_jwt: string | null;
        fn_auth_role: string | null;
        fn_auth_uid: string | null;
        fn_storage_foldername: string | null;
        fn_rt_publish: string | null;
        valid_role_cnt: number;
      }>(`
        SELECT
          (SELECT count(*)::int FROM pg_namespace WHERE nspname NOT IN ('public', 'auth', 'storage', 'realtime', 'mas_meta', 'information_schema') AND nspname NOT LIKE 'pg!_%' ESCAPE '!') AS unexpected_schemas,
          (SELECT count(*)::int FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname IN ('public', 'auth', 'storage', 'realtime', 'mas_meta') AND r.rolname = 'mas_migrator') AS owned_schema_cnt,
          to_regclass('auth.users')::text AS auth_users_tbl,
          to_regclass('realtime.channels')::text AS rt_channels_tbl,
          to_regclass('realtime.messages')::text AS rt_messages_tbl,
          to_regprocedure('auth.jwt()')::text AS fn_auth_jwt,
          to_regprocedure('auth.role()')::text AS fn_auth_role,
          to_regprocedure('auth.uid()')::text AS fn_auth_uid,
          to_regprocedure('storage.foldername(text)')::text AS fn_storage_foldername,
          to_regprocedure('realtime.publish(text,text,jsonb)')::text AS fn_rt_publish,
          (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'mas_migrator', 'mas_app_runtime', 'mas_maintenance') AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication) AS valid_role_cnt;
      `);
      const cs = contStateRes.rows[0];
      if (
        !cs ||
        cs.unexpected_schemas !== 0 ||
        cs.owned_schema_cnt !== 5 ||
        !cs.auth_users_tbl ||
        !cs.rt_channels_tbl ||
        !cs.rt_messages_tbl ||
        !cs.fn_auth_jwt ||
        !cs.fn_auth_role ||
        !cs.fn_auth_uid ||
        !cs.fn_storage_foldername ||
        !cs.fn_rt_publish ||
        cs.valid_role_cnt !== 5 ||
        (seqRow.cnt === 1 && meta.public_table_count !== 0)
      ) {
        throw new DbIsolationError(
          'BOOTSTRAP_CONTINUATION_INVALID_STATE',
          `Keadaan skema/objek fondasi 0001 untuk kelanjutan bootstrap tidak valid atau tidak konsisten pada "${meta.db_name}": ${JSON.stringify({ ...cs, publicTables: meta.public_table_count, seqCnt: seqRow.cnt })}.`
        );
      }
    }

    return {
      serverVersionNum: meta.ver_num,
      databaseName: meta.db_name,
      serverPort: meta.srv_port,
      environmentClass: null,
      allowSyntheticFixtures: false,
      bootstrapMode,
      ...(verifiedDocker ? { dockerCluster: verifiedDocker } : {}),
      ...(verifiedNative ? { nativeCluster: verifiedNative } : {}),
      ...(verifiedBackendPid !== undefined ? { backendPid: verifiedBackendPid } : {}),
    };
  }

  if (bootstrapMode === 'VERIFIED_BOOTSTRAP_CONTINUATION') {
    throw new DbIsolationError(
      'BOOTSTRAP_CONTINUATION_ALREADY_COMPLETE',
      `Database "${meta.db_name}" sudah memiliki mas_meta.environment_identity; gunakan mode normal EXISTING_DATABASE tanpa --continue-interrupted-bootstrap.`
    );
  }

  // Marker table exists: even in bootstrap mode, validate EVERY field strictly for consistency
  const idRes = await client.query<{
    singleton_id: number;
    environment_class: string;
    compose_project: string;
    container_name: string;
    pg_major_version: number;
    database_name: string;
    allow_synthetic_fixtures: boolean;
  }>(`
    SELECT
      singleton_id,
      environment_class,
      compose_project,
      container_name,
      pg_major_version,
      database_name,
      allow_synthetic_fixtures
    FROM mas_meta.environment_identity
    ORDER BY singleton_id ASC;
  `);

  if (idRes.rows.length !== 1 || idRes.rows[0]?.singleton_id !== 1) {
    throw new DbIsolationError(
      'IDENTITY_MARKER_EMPTY',
      `Tabel mas_meta.environment_identity harus memiliki tepat 1 baris (singleton_id=1), ditemukan ${idRes.rows.length}.`
    );
  }

  const idRow = idRes.rows[0]!;
  const productionFinal = isProductionDb && idRow.environment_class === EXPECTED_PROD_ENVIRONMENT_CLASS;
  const expectedProjectLabel = productionFinal
    ? EXPECTED_PROD_IDENTITY_PROJECT_LABEL
    : isProductionDb ? EXPECTED_PROD_BOOTSTRAP_PROJECT_LABEL : EXPECTED_SL2_DOCKER_COMPOSE_PROJECT;
  const expectedContainerLabel = productionFinal
    ? EXPECTED_PROD_IDENTITY_CLUSTER_LABEL
    : isProductionDb ? EXPECTED_PROD_BOOTSTRAP_CLUSTER_LABEL : EXPECTED_SL2_DOCKER_CONTAINER_NAME;
  if (
    idRow.pg_major_version !== 16 ||
    idRow.database_name !== meta.db_name ||
    idRow.compose_project !== expectedProjectLabel ||
    idRow.container_name !== expectedContainerLabel
  ) {
    throw new DbIsolationError(
      'IDENTITY_MARKER_MISMATCH',
      `Ketidaksesuaian penanda isolasi DB (${JSON.stringify(idRow)}) terhadap "${meta.db_name}".`
    );
  }

  if (isProductionDb) {
    if (productionFinal) {
      if (idRow.allow_synthetic_fixtures !== false) {
        throw new DbIsolationError(
          'IDENTITY_MARKER_INCONSISTENT',
          `Identitas produksi pada "${meta.db_name}" tidak boleh mengizinkan fixture sintetis.`
        );
      }
      return {
        serverVersionNum: meta.ver_num,
        databaseName: meta.db_name,
        serverPort: meta.srv_port,
        environmentClass: 'MAS_V4_PRODUCTION',
        allowSyntheticFixtures: false,
        bootstrapMode,
        ...(verifiedNative ? { nativeCluster: verifiedNative } : {}),
        ...(verifiedBackendPid !== undefined ? { backendPid: verifiedBackendPid } : {}),
      };
    }
    // the step-3 row of a production bootstrap (before step 35) never authorizes runtime access, fixtures or official data import
    const s35 = await client.query<{ applied: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM mas_meta.schema_migrations WHERE seq_no >= ${PRODUCTION_IDENTITY_LEDGER_STEP}) AS applied;`
    );
    const transitionalOk =
      options?.allowProductionBootstrapTransitional === true &&
      productionBound &&
      idRow.environment_class === 'MAS_V4_SL2_ISOLATED_DEV' &&
      idRow.allow_synthetic_fixtures === false &&
      s35.rows[0]?.applied === false;
    if (!transitionalOk) {
      throw new DbIsolationError(
        'PRODUCTION_IDENTITY_NOT_ESTABLISHED',
        `Database produksi "${meta.db_name}" belum memiliki identitas akhir ${EXPECTED_PROD_ENVIRONMENT_CLASS} (kelas=${idRow.environment_class}); hanya runner migrasi produksi yang boleh melanjutkan bootstrap sebelum langkah ${PRODUCTION_IDENTITY_LEDGER_STEP}.`
      );
    }
    return {
      serverVersionNum: meta.ver_num,
      databaseName: meta.db_name,
      serverPort: meta.srv_port,
      environmentClass: 'MAS_V4_SL2_ISOLATED_DEV',
      allowSyntheticFixtures: false,
      bootstrapMode,
      productionBootstrapTransitional: true,
      ...(verifiedNative ? { nativeCluster: verifiedNative } : {}),
      ...(verifiedBackendPid !== undefined ? { backendPid: verifiedBackendPid } : {}),
    };
  }

  // Reject unexpected or inconsistent environment_class / allow_synthetic_fixtures relative to DB identity
  const expectedEnvClass = isDisposableTestDb ? 'MAS_V4_SL2_DISPOSABLE_TEST' : 'MAS_V4_SL2_ISOLATED_DEV';
  const expectedAllowSyn = isDisposableTestDb;

  if (idRow.environment_class !== expectedEnvClass || idRow.allow_synthetic_fixtures !== expectedAllowSyn) {
    throw new DbIsolationError(
      'IDENTITY_MARKER_INCONSISTENT',
      `Klasifikasi lingkungan tidak konsisten pada "${meta.db_name}": expected (${expectedEnvClass}, allow_synthetic_fixtures=${String(expectedAllowSyn)}), actual (${idRow.environment_class}, allow_synthetic_fixtures=${String(idRow.allow_synthetic_fixtures)}).`
    );
  }

  if (options?.requireDisposableTestDb && (!isDisposableTestDb || !idRow.allow_synthetic_fixtures)) {
    throw new DbIsolationError(
      'SYNTHETIC_FIXTURES_DISABLED',
      `Database "${meta.db_name}" melarang fixture sintetis (allow_synthetic_fixtures=${String(idRow.allow_synthetic_fixtures)}).`
    );
  }

  return {
    serverVersionNum: meta.ver_num,
    databaseName: meta.db_name,
    serverPort: meta.srv_port,
    environmentClass: expectedEnvClass,
    allowSyntheticFixtures: idRow.allow_synthetic_fixtures,
    bootstrapMode,
    ...(verifiedDocker ? { dockerCluster: verifiedDocker } : {}),
    ...(verifiedNative ? { nativeCluster: verifiedNative } : {}),
    ...(verifiedBackendPid !== undefined ? { backendPid: verifiedBackendPid } : {}),
  };
}

export async function verifyNoSyntheticContamination(
  client: QueryableClient
): Promise<SyntheticContaminationReport> {
  const dbRes = await client.query<{ db_name: string; has_id: string | null }>(
    `SELECT current_database() AS db_name, to_regclass('mas_meta.environment_identity')::text AS has_id;`
  );
  const dbName = dbRes.rows[0]?.db_name ?? 'unknown';
  const violations: SyntheticContaminationViolation[] = [];

  if (dbRes.rows[0]?.has_id) {
    const idCheck = await client.query<{ allow_synthetic_fixtures: boolean; environment_class: string }>(
      `SELECT allow_synthetic_fixtures, environment_class FROM mas_meta.environment_identity WHERE singleton_id = 1 LIMIT 1;`
    );
    const idRow = idCheck.rows[0];
    if (!isDisposableSl2TestDbName(dbName) && idRow?.allow_synthetic_fixtures) {
      violations.push({
        table: 'mas_meta.environment_identity',
        count: 1,
        detail: `allow_synthetic_fixtures=TRUE unexpectedly set on non-disposable DB ${dbName}`,
      });
    }
  }

  const checks: Array<{ table: string; sql: string; params?: unknown[]; detail: string }> = [
    {
      table: 'auth.users',
      sql: `SELECT count(*)::int AS cnt FROM auth.users WHERE id = $1::uuid OR lower(COALESCE(email, '')) LIKE '%@mas.sman1mlati.local' OR email LIKE 'sl2-syn-%';`,
      params: [SYNTHETIC_ADMIN_ANCHOR_UID],
      detail: 'Synthetic anchor UUID or @mas.sman1mlati.local synthetic email',
    },
    {
      table: 'public.user_roles',
      sql: `SELECT count(*)::int AS cnt FROM public.user_roles WHERE user_id = $1::uuid OR linked_entity_id LIKE 'SL2-SYN-%' OR linked_entity_id LIKE 'SL2SYN-%' OR linked_entity_id LIKE '%-SYN-%';`,
      params: [SYNTHETIC_ADMIN_ANCHOR_UID],
      detail: 'Synthetic role anchor SL2-SYN-* / SL2SYN-* / *-SYN-*',
    },
    {
      table: 'public.students',
      sql: `SELECT count(*)::int AS cnt FROM public.students WHERE id_siswa LIKE 'SL2SYN-%' OR id_siswa LIKE 'SIS-SYN-%' OR username LIKE 'sl2syn%' OR username LIKE 'syn_sql_%';`,
      detail: 'Synthetic student record',
    },
    {
      table: 'public.proctors',
      sql: `SELECT count(*)::int AS cnt FROM public.proctors WHERE id_pengawas LIKE 'SL2SYN-%' OR id_pengawas LIKE 'PGW-SYN-%' OR username LIKE 'sl2syn%' OR username LIKE 'syn_sql_%';`,
      detail: 'Synthetic proctor record',
    },
    {
      table: 'public.rooms',
      sql: `SELECT count(*)::int AS cnt FROM public.rooms WHERE ruang_id LIKE 'SL2SYN-%' OR ruang_id LIKE 'RNG-SYN-%';`,
      detail: 'Synthetic room record',
    },
    {
      table: 'public.question_packages',
      sql: `SELECT count(*)::int AS cnt FROM public.question_packages WHERE paket_id LIKE 'SL2SYN-%' OR paket_id LIKE 'PKT-SYN-%';`,
      detail: 'Synthetic package record',
    },
    {
      table: 'public.exam_sessions',
      sql: `SELECT count(*)::int AS cnt FROM public.exam_sessions WHERE sesi_id LIKE 'SL2SYN-%' OR sesi_id LIKE 'SES-SYN-%';`,
      detail: 'Synthetic session record',
    },
  ];

  for (const chk of checks) {
    const res = await client.query<{ cnt: number }>(chk.sql, chk.params);
    const cnt = res.rows[0]?.cnt ?? 0;
    if (cnt > 0) {
      violations.push({ table: chk.table, count: cnt, detail: chk.detail });
    }
  }

  return {
    clean: violations.length === 0,
    databaseName: dbName,
    violations,
  };
}

export async function assertNoSyntheticContamination(client: QueryableClient): Promise<void> {
  const report = await verifyNoSyntheticContamination(client);
  if (!report.clean) {
    throw new DbIsolationError(
      'SYNTHETIC_CONTAMINATION_DETECTED',
      `Kontaminasi data sintetis terdeteksi pada "${report.databaseName}": ${JSON.stringify(report.violations)}`
    );
  }
}
