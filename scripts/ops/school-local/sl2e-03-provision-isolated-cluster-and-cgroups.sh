#!/usr/bin/env bash
# ==============================================================================
# MlatiGrade / MAS V4 — SL2E Stage 03: Verified Native Cluster & Cgroups Provisioner
# Target : Physical Server cbtmlati (Ubuntu 22.04 jammy x86_64)
# Status : SL2E STAGE 03 LIFECYCLE SAFETY MICROFIX PENDING INDEPENDENT REVIEW | OPERATIONAL NO-GO
#
# Stage 03 Lifecycle Failure Safety Microfix (v2.5.1) on top of v2.5.0:
#   - F01: Ambiguous Password Transaction Outcome Safety (resume-post-bootstrap &
#     explicit reconcile --rotate-bootstrap-passwords via shared transaction engine).
#     Arms KEEP_PENDING_RECOVERY_ON_EXIT=1 BEFORE invoking psql ALTER ROLE; distinguishes
#     confirmed PRE_MUTATION_FAILED vs AMBIGUOUS_PSQL_NONZERO; NEVER deletes pending
#     recovery file solely on nonzero psql exit; preserves /run recovery material across
#     handled SIGINT/SIGTERM and persist/auth failures; wipes pending file ONLY after
#     permanent split env files match AND live TCP SCRAM auth passes; documents /run
#     tmpfs volatility explicitly without leaking plaintext secrets or SCRAM verifiers.
#   - F02: Centralized Post-Start Failure Containment & Deferred Auto-Start Acceptance.
#     Arms LIFECYCLE_CONTAINMENT_ARMED=1 BEFORE startup attempt for initial, resume-initial,
#     and resume-post-bootstrap; keeps start.conf=manual & skips systemctl enable until
#     all verification gates pass; routes all post-start failures (systemd, cgroup, identity,
#     catalog, credentials, DB creation, probe, sudoers, disk, protected services, SIGINT/SIGTERM,
#     unguarded errors) through contain_incomplete_provisioning_failure() via EXIT trap,
#     verifying stopped unit/closed port/absent pid/manual start or reporting explicit
#     [UNRESOLVED-CONTAINMENT]; preserves unrelated services & separate reconcile contract.
#
# Preserved Stage 03 Post-Bootstrap Recovery & Runtime Closure Hotfix (v2.5.0):
#   - P01: Path-specific package-managed ownership policy matching actual postgresql-common 297
#     on Ubuntu 22.04 (/var/lib/postgresql/16 accepts root:root or postgres:postgres 0755;
#     /etc/postgresql/16 remains strictly postgres:postgres 0755; conf.d accepts postgres:postgres
#     0700/0750/0755; package bootstrap log accepts postgres:adm or postgres:postgres 0640/0600;
#     /etc/postgresql/16/mas_v4_staging/log symlink target strictly verified).
#   - P02: Narrowly scoped --install-mode resume-post-bootstrap reusing verified newly-initialized
#     stopped cluster 16/mas_v4_staging (21 pre-mutation checks + post-start fresh catalog gate;
#     zero initdb/pg_createcluster/pg_dropcluster/userdel/groupdel/rm -rf).
#   - P03: Secure client-side RFC 7677 SCRAM-SHA-256 verifier generation (Node 24 PBKDF2-HMAC-SHA256)
#     piped via stdin with SET LOCAL log_statement='none' (zero plaintext password in SQL/logs/argv)
#     plus root-only /run pending-recovery file so rotated credentials are never silently lost;
#     shared by both resume-post-bootstrap and explicit reconcile --rotate-bootstrap-passwords.
#   - Lifecycle Closure: offline postgres -C effective config validation + HBA validation + pre-start
#     systemd limit validation + explicit ssl=off for loopback-only cluster + live identity/config
#     agreement + scoped_safe_stop_staging_cluster() on post-start verification failure.
#   - Diagnostic Quality: replaces bare set +e subshells with || rc=$? so expected inactive systemd
#     units no longer emit misleading [ERR-DIAG] noise under set -eEuo pipefail.
#
# Preserved v2.4.1 Fail-Closed Inspection Microfix & v2.4.0 SCRAM Bootstrap:
#   - F01: check_no_running_staging_procs() captures full process inventory (ps -e -o uid=,pid=)
#     with strict numeric UID/PID validation, distinguishing zero matches vs active matches vs
#     failed/malformed inspection (fail-closed; never treats ps errors as zero processes).
#   - F02: inspect_tcp_port_listener_state() & assert_tcp_port_not_listening()/assert_tcp_port_listening()
#     enforce explicit OCCUPIED / UNOCCUPIED / INSPECTION_FAILED semantics across ALL Stage 03
#     callers (initial, resume-initial, premature-startup, post-start); never treats ss failure
#     as an unoccupied port.
#   - F03: run_stage03_dry_run_audit() expands read-only pre-mutation coverage for required Stage 03
#     executables, PG16 initdb bootstrap options (--pwfile/--auth-local/--auth-host) with honest
#     live-handoff boundary, trusted /run parent chain/owner/mode/ACL, residual secret dirs,
#     root/postgres/syslog identities, and systemd unit state inspection distinguishing INACTIVE
#     from INSPECTION_FAILED.
#
# Preserved v2.4.0 SCRAM Bootstrap & Partial Provisioning Recovery Hotfix:
#   - Generates CSPRNG bootstrap credentials ONCE before pg_createcluster and passes
#     bootstrap superuser password to initdb via short-lived /run --pwfile (root:postgres 0440
#     under root:postgres 0750 dir, ACL-verified, zero /tmp secret, zero argv secret, wiped
#     immediately after initdb & on EXIT/INT/TERM traps; traps cannot guarantee cleanup after
#     SIGKILL or total power loss, so residual /run/mas-v4-sl2e-* dirs fail closed).
#   - Passes --start-conf=manual to pg_createcluster and verifies cluster does NOT start
#     prematurely before loopback, HBA, logging, and cgroup v2 restrictions are applied.
#   - Adds narrowly scoped --install-mode resume-initial for interrupted initial provisioning
#     before cluster creation (full pre-mutation verification of account, 7 dirs, strict
#     emptiness / allowlisted skel files, zero PG cluster/files/procs/listeners, zero deletion).
#   - Verifies live TCP SCRAM-SHA-256 auth against persisted staging-admin.env, uses non-login
#     su -s /bin/sh postgres with -w -U postgres, validates live probe JSON fields, & redacts
#     secrets in ERR-DIAG.
#   - Preserves all v2.3.0 (R01, R02, R03, R04) & v2.2.0 protections:
#   - R01: Closed-world 36-key contract invariant validation of sl2e-common-paths.env
#     (rejects missing/tampered/duplicate/unexpected/version-mismatched/untrusted
#     contracts; installs immutable 0644 root:root contract copy at
#     /etc/mas-v4-staging/sl2e-common-paths.env).
#   - R02: Relocates root-managed immutable snapshots OUT of worker-writable
#     /var/lib/mas-v4-staging into dedicated root-parented /var/lib/mas-v4-staging-snapshots
#     (root:masv4-staging 0750 under root:root 0755 /var/lib) and detects/rejects
#     obsolete /var/lib/mas-v4-staging/verified-snapshots.
#   - R04: Hardens assert_pg_daemon_log_dir() with explicit POSIX ACL inspection on
#     /var/log AND /var/log/postgresql, service-group membership checks (syslog/postgres),
#     unexpected *mas_v4_staging* log collision rejection, AND routes our staging PG16
#     cluster logs via --logfile & logging_collector to dedicated root-parented
#     /var/lib/mas-v4-staging-pglogs (postgres:postgres 0750 under root:root 0755 /var/lib),
#     eliminating cluster log writes inside group-writable /var/log without modifying /var/log.
#   - Preserves all v2.2.0 protections: 5-policy trust model, read-only python3/getfacl
#     ACL engine + ls '+' cross-check, postgres-identity PG_CONF_DIR writes, stdin-pipe
#     SCRAM password, reconcile pre-mutation validation, zero early-exit pipes, & 4-part dry-run.
# ==============================================================================

set -eEuo pipefail
export LC_ALL=C

SCRIPT_VERSION="2.5.3-sl2e-stage03-probe-finalization"
FINALIZE_INCOMPLETE=0
EXPECTED_CONTRACT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
CURRENT_STAGE="INIT"

# Canonical operational invariants (synchronized with scripts/ops/school-local/sl2e-common-paths.env)
STAGING_USER="masv4-staging"
STAGING_HOME="/var/lib/mas-v4-staging"
STAGING_RELEASES_DIR="/var/lib/mas-v4-staging/releases"
STAGING_SNAPSHOTS_DIR="/var/lib/mas-v4-staging-snapshots"
LEGACY_OBSOLETE_SNAPSHOTS_DIR="/var/lib/mas-v4-staging/verified-snapshots"
STAGING_LOG_DIR="/var/lib/mas-v4-staging-logs"
LEGACY_OBSOLETE_LOG_DIR="/var/log/mas-v4-staging"
STAGING_ENV_DIR="/etc/mas-v4-staging"
RUNTIME_ENV_FILE="/etc/mas-v4-staging/staging-runtime.env"
ADMIN_ENV_FILE="/etc/mas-v4-staging/staging-admin.env"
IDENTITY_FILE="/etc/mas-v4-staging/cluster-identity.json"
INSTALLED_CONTRACT_FILE="/etc/mas-v4-staging/sl2e-common-paths.env"
PG_VERSION="16"
PG_CLUSTER_NAME="mas_v4_staging"
PG_SERVICE_UNIT="postgresql@16-mas_v4_staging.service"
PG_BASE_ETC_DIR="/etc/postgresql"
PG_VERSION_ETC_DIR="/etc/postgresql/16"
PG_CONF_DIR="/etc/postgresql/16/mas_v4_staging"
PG_BASE_VAR_DIR="/var/lib/postgresql"
PG_VERSION_VAR_DIR="/var/lib/postgresql/16"
PG_DATA_DIR="/var/lib/postgresql/16/mas_v4_staging"
PG_LOG_DIR="/var/log/postgresql"
PG_CLUSTER_LOG_DIR="/var/lib/mas-v4-staging-pglogs"
PG_MAIN_FORBIDDEN_DIR="/etc/postgresql/16/main"
PG_COMMON_DIR="/etc/postgresql-common"
PG_DISABLE_MAIN_CONF="/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"
PG_CREATECLUSTER_CONF="/etc/postgresql-common/createcluster.conf"
PG_POSTGRES_BIN="/usr/lib/postgresql/16/bin/postgres"
PG_CONTROLDATA_BIN="/usr/lib/postgresql/16/bin/pg_controldata"
PG_CREATEDB_BIN="/usr/lib/postgresql/16/bin/createdb"
PG_INITDB_BIN="/usr/lib/postgresql/16/bin/initdb"
PSQL_BIN="/usr/lib/postgresql/16/bin/psql"
PG_PORT=55432
APP_PORT=3310
OS_ETC_DIR="/etc"
OS_VAR_DIR="/var"
OS_VAR_LIB_DIR="/var/lib"
OS_VAR_LOG_DIR="/var/log"
OS_OPT_DIR="/opt"
NODE_ROOT_DIR="/opt/mas-v4-staging"
NODE_RUNTIME_DIR="/opt/mas-v4-staging/runtime"
NODE_SYMLINK="/opt/mas-v4-staging/runtime/node"
PROBE_DIR="/usr/local/libexec"
PROBE_PATH="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
INSTALLED_RUNNER="/usr/local/libexec/mas-v4-sl2e-remote-run"
SUDOERS_DIR="/etc/sudoers.d"
SUDOERS_PATH="/etc/sudoers.d/mas-v4-staging-cluster-probe"
SYSTEMD_DIR="/etc/systemd/system"
PG_SLICE="mas-v4-staging-pg16.slice"
RUNNER_SLICE="mas-v4-staging-runner.slice"
CGROUP_ROOT="/sys/fs/cgroup"
STAGING_DISK_BUDGET_MIB=5120
ROOT_FREE_MIN_GIB=25
CGROUP_MEM_CEILING=1610612736
CGROUP_PIDS_CEILING=256
CGROUP_CPU_QUOTA_PCT=200

# Resolved validated source contract path (populated by load_sl2e_paths_contract)
LOADED_CONTRACT_FILE=""

# Optional test-only boundaries (always "/" and "/run" in standalone execution; overridable only when sourced)
SL2E_CHAIN_STOP_ROOT="/"
RUN_RUNTIME_DIR="/run"

# Ephemeral privileged runtime paths & single-source bootstrap credential state
TEMP_BOOT_DIR=""
TEMP_BOOT_PW_FILE=""
TEMP_PGPASS_DIR=""
TEMP_PGPASS_FILE=""
TEMP_RECOVER_DIR=""
TEMP_RECOVER_FILE=""
KEEP_PENDING_RECOVERY_ON_EXIT=0
PW_TX_STATE="NONE"
LIFECYCLE_CONTAINMENT_ARMED=0
LIFECYCLE_ACCEPTED=0
CONTAINMENT_EXECUTED=0
CONTAINMENT_LAST_RC=0
LIFECYCLE_ABORT_REASON=""
TEMP_SUDO_DIR=""
INITIAL_CREDS_GENERATED=0
PG_BOOT_PW=""
PG_MIG_PW=""
PG_RUN_PW=""
PG_MAINT_PW=""
APP_COOKIE_SECRET=""

fail_abort() {
  printf '[ABORT] [%s] %s\n' "${CURRENT_STAGE}" "$1" >&2
  return 1
}

redact_diag_string() {
  local raw="${1:-}"
  printf '%s' "${raw}" | sed -E \
    -e 's/SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+\/=]+\$[A-Za-z0-9+\/=]+:[A-Za-z0-9+\/=]+/<REDACTED_SCRAM>/g' \
    -e 's/[0-9a-fA-F]{32,}/<REDACTED_HEX>/g' \
    -e "s/(PASSWORD[[:space:]]*[=:]?[[:space:]]*'?)[A-Za-z0-9_@:+.:\$\/=-]+('?)/\\1<REDACTED>\\2/Ig" \
    -e 's/(PGPASSWORD=)[^[:space:]]+/\1<REDACTED>/g'
}

on_err_diag() {
  local rc="$1"
  local lineno="$2"
  local cmd_safe
  cmd_safe="$(redact_diag_string "${3:-}")"
  printf '[ERR-DIAG] stage=%s exit=%s line=%s cmd=%s\n' "${CURRENT_STAGE}" "${rc}" "${lineno}" "${cmd_safe}" >&2
}

secure_wipe_regular_file() {
  local fpath="${1:-}"
  [[ -n "${fpath}" && ! -L "${fpath}" && -f "${fpath}" ]] || return 0
  chmod 0600 "${fpath}" 2>/dev/null || true
  printf '%0128d\n' 0 > "${fpath}" 2>/dev/null || true
  rm -f -- "${fpath}" 2>/dev/null || true
}

cleanup_bootstrap_pwfile() {
  if [[ -n "${TEMP_BOOT_PW_FILE}" ]]; then
    secure_wipe_regular_file "${TEMP_BOOT_PW_FILE}"
  fi
  if [[ -n "${TEMP_BOOT_DIR}" && ! -L "${TEMP_BOOT_DIR}" && -d "${TEMP_BOOT_DIR}" ]]; then
    rmdir -- "${TEMP_BOOT_DIR}" 2>/dev/null || true
  fi
  TEMP_BOOT_PW_FILE=""
  TEMP_BOOT_DIR=""
}

cleanup_pgpass_file() {
  if [[ -n "${TEMP_PGPASS_FILE}" ]]; then
    secure_wipe_regular_file "${TEMP_PGPASS_FILE}"
  fi
  if [[ -n "${TEMP_PGPASS_DIR}" && ! -L "${TEMP_PGPASS_DIR}" && -d "${TEMP_PGPASS_DIR}" ]]; then
    rmdir -- "${TEMP_PGPASS_DIR}" 2>/dev/null || true
  fi
  TEMP_PGPASS_FILE=""
  TEMP_PGPASS_DIR=""
}

cleanup_temp_sudo_dir() {
  if [[ -n "${TEMP_SUDO_DIR}" && ! -L "${TEMP_SUDO_DIR}" && -d "${TEMP_SUDO_DIR}" ]]; then
    rm -f -- "${TEMP_SUDO_DIR}/candidate" 2>/dev/null || true
    rmdir -- "${TEMP_SUDO_DIR}" 2>/dev/null || true
  fi
  TEMP_SUDO_DIR=""
}

cleanup_pending_recovery_dir() {
  if [[ -n "${TEMP_RECOVER_FILE}" ]]; then
    secure_wipe_regular_file "${TEMP_RECOVER_FILE}"
  fi
  if [[ -n "${TEMP_RECOVER_DIR}" && ! -L "${TEMP_RECOVER_DIR}" && -d "${TEMP_RECOVER_DIR}" ]]; then
    rmdir -- "${TEMP_RECOVER_DIR}" 2>/dev/null || true
  fi
  TEMP_RECOVER_FILE=""
  TEMP_RECOVER_DIR=""
  KEEP_PENDING_RECOVERY_ON_EXIT=0
}

emit_pending_recovery_notice() {
  local tag="${1:-RECOVERY-NOTICE}"
  [[ -n "${TEMP_RECOVER_FILE}" ]] || return 0
  printf '[%s] Candidate/rotated credential preserved ONLY in root-only pending file: %s (mode 0600, tx_state=%s). WARNING: /run is volatile tmpfs and will NOT survive reboot or power loss; inspect with authorized root review before cleanup or retry.\n' \
    "${tag}" "${TEMP_RECOVER_FILE}" "${PW_TX_STATE}" >&2
}

cleanup_temp_artifacts() {
  cleanup_bootstrap_pwfile
  cleanup_pgpass_file
  if (( KEEP_PENDING_RECOVERY_ON_EXIT == 0 )); then
    cleanup_pending_recovery_dir
  elif [[ -n "${TEMP_RECOVER_FILE}" ]]; then
    emit_pending_recovery_notice "RECOVERY-NOTICE"
  fi
  cleanup_temp_sudo_dir
}

# Reject any unexpected residual ephemeral credential/sudoers directories under /run
# (Traps handle normal exit, errors, SIGINT, and SIGTERM, but cannot guarantee cleanup after SIGKILL/power loss.)
assert_no_residual_runtime_secret_dirs() {
  local run_base="${1:-${RUN_RUNTIME_DIR}}"
  local allow_active_recover="${2:-0}"
  local leftover
  shopt -s nullglob dotglob
  for leftover in \
    "${run_base}"/mas-v4-sl2e-pgboot.* \
    "${run_base}"/mas-v4-sl2e-pgpass.* \
    "${run_base}"/mas-v4-sl2e-pgrecover.* \
    "${run_base}"/mas-v4-sl2e-sudoers.*; do
    if (( allow_active_recover == 1 )) && (( KEEP_PENDING_RECOVERY_ON_EXIT == 1 )) && [[ -n "${TEMP_RECOVER_DIR}" && "${leftover}" == "${TEMP_RECOVER_DIR}" ]]; then
      continue
    fi
    shopt -u nullglob dotglob
    fail_abort "Unexpected residual runtime secret/staging artifact detected: ${leftover} (inspect & clean explicitly before retrying)"
    return 1
  done
  shopt -u nullglob dotglob
  return 0
}

normalize_octal_mode() {
  local raw="${1:-}"
  raw="${raw//[[:space:]]/}"
  if [[ ! "${raw}" =~ ^[0-7]{3,4}$ ]]; then
    printf 'invalid'
    return 0
  fi
  if (( ${#raw} == 3 )); then
    printf '0%s' "${raw}"
  else
    printf '%s' "${raw}"
  fi
}

mode_in_csv() {
  local needle="$1"
  local csv="$2"
  local item norm
  local IFS=','
  for item in ${csv}; do
    norm="$(normalize_octal_mode "${item}")"
    [[ "${needle}" == "${norm}" ]] && return 0
  done
  return 1
}

is_mode_group_writable() {
  local norm
  norm="$(normalize_octal_mode "${1:-}")"
  [[ "${norm}" =~ ^[0-7]{4}$ ]] || return 0
  local g_digit="${norm:2:1}"
  (( (g_digit & 2) != 0 ))
}

is_mode_world_writable() {
  local norm
  norm="$(normalize_octal_mode "${1:-}")"
  [[ "${norm}" =~ ^[0-7]{4}$ ]] || return 0
  local o_digit="${norm:3:1}"
  (( (o_digit & 2) != 0 ))
}

# ==============================================================================
# R01 — CLOSED-WORLD SHARED PATH & OPERATIONAL INVARIANT CONTRACT VALIDATOR
#   - Rejects missing, symlinked, worker-owned, or group/world-writable contracts
#   - Rejects duplicate keys, unknown keys, missing keys, wrong contract version,
#     or ANY attempt to override approved ports, ceilings, paths, or identities
#   - Never silently falls back to defaults on malformed/untrusted contract
# ==============================================================================
load_sl2e_paths_contract() {
  local script_dir contract_file require_root_owner
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  contract_file="${1:-${script_dir}/sl2e-common-paths.env}"
  require_root_owner="${2:-0}"

  if [[ -L "${contract_file}" ]]; then
    fail_abort "Symlink forbidden for shared contract file: ${contract_file}"
    return 1
  fi
  if [[ ! -f "${contract_file}" ]]; then
    fail_abort "Missing required shared contract file: ${contract_file} (silent fallback to defaults is forbidden)"
    return 1
  fi
  case "${contract_file}" in
    /var/lib/mas-v4-staging|/var/lib/mas-v4-staging/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*)
      fail_abort "Refusing untrusted or worker-writable shared contract path: ${contract_file}"
      return 1
      ;;
  esac

  local c_owner c_mode
  c_owner="$(stat -c '%U:%G' "${contract_file}" 2>/dev/null || printf 'unknown:unknown')"
  c_mode="$(normalize_octal_mode "$(stat -c '%a' "${contract_file}" 2>/dev/null || printf '')")"
  if [[ "${c_owner}" == "masv4-staging:"* || "${c_owner}" == *":masv4-staging" ]]; then
    fail_abort "Refusing worker-owned shared contract: ${contract_file} (${c_owner})"
    return 1
  fi
  if (( require_root_owner == 1 )) && [[ "${c_owner}" != "root:root" ]]; then
    fail_abort "Installed shared contract must be root:root on ${contract_file}, actual=${c_owner}"
    return 1
  fi
  if [[ ! "${c_mode}" =~ ^[0-7]{4}$ ]] || is_mode_group_writable "${c_mode}" || is_mode_world_writable "${c_mode}"; then
    fail_abort "Unsafe writable mode on shared contract ${contract_file}: ${c_mode}"
    return 1
  fi

  local -A expected_kv=(
    [SL2E_PATHS_CONTRACT_VERSION]="${EXPECTED_CONTRACT_VERSION}"
    [SL2E_STAGING_USER]="masv4-staging"
    [SL2E_STAGING_HOME]="/var/lib/mas-v4-staging"
    [SL2E_STAGING_RELEASES_DIR]="/var/lib/mas-v4-staging/releases"
    [SL2E_STAGING_SNAPSHOTS_DIR]="/var/lib/mas-v4-staging-snapshots"
    [SL2E_LEGACY_OBSOLETE_SNAPSHOTS_DIR]="/var/lib/mas-v4-staging/verified-snapshots"
    [SL2E_STAGING_LOG_DIR]="/var/lib/mas-v4-staging-logs"
    [SL2E_LEGACY_OBSOLETE_LOG_DIR]="/var/log/mas-v4-staging"
    [SL2E_STAGING_ENV_DIR]="/etc/mas-v4-staging"
    [SL2E_RUNTIME_ENV_FILE]="/etc/mas-v4-staging/staging-runtime.env"
    [SL2E_ADMIN_ENV_FILE]="/etc/mas-v4-staging/staging-admin.env"
    [SL2E_IDENTITY_FILE]="/etc/mas-v4-staging/cluster-identity.json"
    [SL2E_INSTALLED_CONTRACT_FILE]="/etc/mas-v4-staging/sl2e-common-paths.env"
    [SL2E_PG_VERSION]="16"
    [SL2E_PG_CLUSTER_NAME]="mas_v4_staging"
    [SL2E_PG_SERVICE_UNIT]="postgresql@16-mas_v4_staging.service"
    [SL2E_PG_DATA_DIR]="/var/lib/postgresql/16/mas_v4_staging"
    [SL2E_PG_CONF_DIR]="/etc/postgresql/16/mas_v4_staging"
    [SL2E_PG_LOG_DIR]="/var/log/postgresql"
    [SL2E_PG_CLUSTER_LOG_DIR]="/var/lib/mas-v4-staging-pglogs"
    [SL2E_PG_PORT]="55432"
    [SL2E_APP_PORT]="3310"
    [SL2E_PROBE_DIR]="/usr/local/libexec"
    [SL2E_PROBE_PATH]="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
    [SL2E_INSTALLED_RUNNER]="/usr/local/libexec/mas-v4-sl2e-remote-run"
    [SL2E_SUDOERS_PATH]="/etc/sudoers.d/mas-v4-staging-cluster-probe"
    [SL2E_NODE_ROOT_DIR]="/opt/mas-v4-staging"
    [SL2E_NODE_RUNTIME_DIR]="/opt/mas-v4-staging/runtime"
    [SL2E_NODE_SYMLINK]="/opt/mas-v4-staging/runtime/node"
    [SL2E_PG_SLICE]="mas-v4-staging-pg16.slice"
    [SL2E_RUNNER_SLICE]="mas-v4-staging-runner.slice"
    [SL2E_STAGING_DISK_BUDGET_MIB]="5120"
    [SL2E_ROOT_FREE_MIN_GIB]="25"
    [SL2E_CGROUP_MEM_CEILING]="1610612736"
    [SL2E_CGROUP_PIDS_CEILING]="256"
    [SL2E_CGROUP_CPU_QUOTA_PCT]="200"
  )
  local -A seen_kv=()
  local -A parsed_kv=()
  local line key val

  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line//$'\r'/}"
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    [[ "${line}" =~ ^(SL2E_[A-Z0-9_]+)=([A-Za-z0-9_./@:-]+)$ ]] || {
      fail_abort "Malformed line in shared contract ${contract_file}: ${line}"
      return 1
    }
    key="${BASH_REMATCH[1]}"
    val="${BASH_REMATCH[2]}"
    if [[ -n "${seen_kv[${key}]+x}" ]]; then
      fail_abort "Duplicate key rejected in shared contract ${contract_file}: ${key}"
      return 1
    fi
    if [[ -z "${expected_kv[${key}]+x}" ]]; then
      fail_abort "Unexpected/unapproved key rejected in shared contract ${contract_file}: ${key}"
      return 1
    fi
    if [[ "${val}" != "${expected_kv[${key}]}" ]]; then
      fail_abort "Contract invariant violation on ${key} in ${contract_file}: expected=${expected_kv[${key}]}, actual=${val}"
      return 1
    fi
    seen_kv["${key}"]=1
    parsed_kv["${key}"]="${val}"
  done < "${contract_file}"

  for key in "${!expected_kv[@]}"; do
    if [[ -z "${seen_kv[${key}]+x}" ]]; then
      fail_abort "Missing required key in shared contract ${contract_file}: ${key}"
      return 1
    fi
  done

  # Cross-invariant checks (defense-in-depth)
  [[ "${parsed_kv[SL2E_PG_PORT]}" != "5432" && "${parsed_kv[SL2E_PG_PORT]}" != "${parsed_kv[SL2E_APP_PORT]}" ]] || {
    fail_abort "Contradictory port configuration in ${contract_file}"
    return 1
  }
  [[ "${parsed_kv[SL2E_PG_SERVICE_UNIT]}" == "postgresql@${parsed_kv[SL2E_PG_VERSION]}-${parsed_kv[SL2E_PG_CLUSTER_NAME]}.service" ]] || {
    fail_abort "Contradictory PG service unit vs version/cluster in ${contract_file}"
    return 1
  }
  local pcheck
  for pcheck in "${parsed_kv[SL2E_STAGING_LOG_DIR]}" "${parsed_kv[SL2E_STAGING_SNAPSHOTS_DIR]}" "${parsed_kv[SL2E_PG_CLUSTER_LOG_DIR]}"; do
    case "${pcheck}" in
      /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*|"${parsed_kv[SL2E_STAGING_HOME]}"|"${parsed_kv[SL2E_STAGING_HOME]}"/*)
        fail_abort "Unsafe root-managed path in ${contract_file}: ${pcheck}"
        return 1
        ;;
    esac
  done

  # Assign validated values atomically only after 100% of contract checks succeed
  STAGING_USER="${parsed_kv[SL2E_STAGING_USER]}"
  STAGING_HOME="${parsed_kv[SL2E_STAGING_HOME]}"
  STAGING_RELEASES_DIR="${parsed_kv[SL2E_STAGING_RELEASES_DIR]}"
  STAGING_SNAPSHOTS_DIR="${parsed_kv[SL2E_STAGING_SNAPSHOTS_DIR]}"
  LEGACY_OBSOLETE_SNAPSHOTS_DIR="${parsed_kv[SL2E_LEGACY_OBSOLETE_SNAPSHOTS_DIR]}"
  STAGING_LOG_DIR="${parsed_kv[SL2E_STAGING_LOG_DIR]}"
  LEGACY_OBSOLETE_LOG_DIR="${parsed_kv[SL2E_LEGACY_OBSOLETE_LOG_DIR]}"
  STAGING_ENV_DIR="${parsed_kv[SL2E_STAGING_ENV_DIR]}"
  RUNTIME_ENV_FILE="${parsed_kv[SL2E_RUNTIME_ENV_FILE]}"
  ADMIN_ENV_FILE="${parsed_kv[SL2E_ADMIN_ENV_FILE]}"
  IDENTITY_FILE="${parsed_kv[SL2E_IDENTITY_FILE]}"
  INSTALLED_CONTRACT_FILE="${parsed_kv[SL2E_INSTALLED_CONTRACT_FILE]}"
  PG_VERSION="${parsed_kv[SL2E_PG_VERSION]}"
  PG_CLUSTER_NAME="${parsed_kv[SL2E_PG_CLUSTER_NAME]}"
  PG_SERVICE_UNIT="${parsed_kv[SL2E_PG_SERVICE_UNIT]}"
  PG_DATA_DIR="${parsed_kv[SL2E_PG_DATA_DIR]}"
  PG_CONF_DIR="${parsed_kv[SL2E_PG_CONF_DIR]}"
  PG_LOG_DIR="${parsed_kv[SL2E_PG_LOG_DIR]}"
  PG_CLUSTER_LOG_DIR="${parsed_kv[SL2E_PG_CLUSTER_LOG_DIR]}"
  PG_PORT="${parsed_kv[SL2E_PG_PORT]}"
  APP_PORT="${parsed_kv[SL2E_APP_PORT]}"
  PROBE_DIR="${parsed_kv[SL2E_PROBE_DIR]}"
  PROBE_PATH="${parsed_kv[SL2E_PROBE_PATH]}"
  INSTALLED_RUNNER="${parsed_kv[SL2E_INSTALLED_RUNNER]}"
  SUDOERS_PATH="${parsed_kv[SL2E_SUDOERS_PATH]}"
  NODE_ROOT_DIR="${parsed_kv[SL2E_NODE_ROOT_DIR]}"
  NODE_RUNTIME_DIR="${parsed_kv[SL2E_NODE_RUNTIME_DIR]}"
  NODE_SYMLINK="${parsed_kv[SL2E_NODE_SYMLINK]}"
  PG_SLICE="${parsed_kv[SL2E_PG_SLICE]}"
  RUNNER_SLICE="${parsed_kv[SL2E_RUNNER_SLICE]}"
  STAGING_DISK_BUDGET_MIB="${parsed_kv[SL2E_STAGING_DISK_BUDGET_MIB]}"
  ROOT_FREE_MIN_GIB="${parsed_kv[SL2E_ROOT_FREE_MIN_GIB]}"
  CGROUP_MEM_CEILING="${parsed_kv[SL2E_CGROUP_MEM_CEILING]}"
  CGROUP_PIDS_CEILING="${parsed_kv[SL2E_CGROUP_PIDS_CEILING]}"
  CGROUP_CPU_QUOTA_PCT="${parsed_kv[SL2E_CGROUP_CPU_QUOTA_PCT]}"
  LOADED_CONTRACT_FILE="${contract_file}"
  return 0
}

assert_no_symlink_chain() {
  local target="$1"
  local stop_root="${2:-${SL2E_CHAIN_STOP_ROOT}}"
  local cur="${target}"
  [[ "${target}" == /* ]] || { fail_abort "Path must be absolute: ${target}"; return 1; }
  while [[ "${cur}" != "/" && -n "${cur}" ]]; do
    if [[ -L "${cur}" ]]; then
      fail_abort "Symlink forbidden in path chain: ${cur} (target=${target})"
      return 1
    fi
    [[ "${cur}" == "${stop_root}" ]] && break
    cur="$(dirname "${cur}")"
  done
  if [[ "${stop_root}" == "/" && -L "/" ]]; then
    fail_abort "Root symlink forbidden"
    return 1
  fi
  return 0
}

# Preserved helper signature for backwards compatibility & unit checks (Check 12)
assert_path_owner_mode() {
  local target="$1"
  local expected_type="$2"
  local expected_owner="$3"
  local expected_mode
  expected_mode="$(normalize_octal_mode "$4")"
  assert_no_symlink_chain "${target}" || return 1
  if [[ "${expected_type}" == "d" ]]; then
    [[ -d "${target}" ]] || { fail_abort "Required directory missing: ${target}"; return 1; }
  else
    [[ -f "${target}" ]] || { fail_abort "Required regular file missing: ${target}"; return 1; }
  fi
  local actual_owner actual_mode_raw actual_mode
  actual_owner="$(stat -c '%U:%G' "${target}" 2>/dev/null || printf 'unknown:unknown')"
  actual_mode_raw="$(stat -c '%a' "${target}" 2>/dev/null || printf '')"
  actual_mode="$(normalize_octal_mode "${actual_mode_raw}")"
  [[ "${actual_owner}" == "${expected_owner}" ]] || {
    fail_abort "Ownership mismatch on ${target}: expected=${expected_owner}, actual=${actual_owner}"
    return 1
  }
  [[ "${actual_mode}" == "${expected_mode}" ]] || {
    fail_abort "Mode mismatch on ${target}: expected=${expected_mode}, actual=${actual_mode} (raw=${actual_mode_raw})"
    return 1
  }
  return 0
}

assert_dir_owner_mode() {
  assert_path_owner_mode "$1" d "$2" "$3"
}

assert_file_owner_mode() {
  assert_path_owner_mode "$1" f "$2" "$3"
}

# ==============================================================================
# READ-ONLY POSIX ACL VERIFICATION ENGINE (WITHOUT REQUIRING getfacl)
# ==============================================================================
inspect_path_acl() {
  local target="$1"
  [[ "${target}" == /* ]] || {
    printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=none|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=non_absolute_path\n'
    return 1
  }
  if [[ -L "${target}" ]]; then
    printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=none|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=symlink_target\n'
    return 1
  fi
  if [[ ! -e "${target}" ]]; then
    printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=none|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=path_missing\n'
    return 1
  fi

  local acl_result=""
  local py_usable=0

  if command -v python3 >/dev/null 2>&1; then
    local py_probe=""
    py_probe="$(python3 -c 'print("SL2E_PY3_READY")' 2>/dev/null || printf '')"
    py_probe="${py_probe//$'\r'/}"
    if [[ "${py_probe}" == "SL2E_PY3_READY" ]]; then
      py_usable=1
    fi
  fi

  if (( py_usable == 1 )); then
    local py_out="" py_rc=0
    py_out="$(python3 - "${target}" 2>&1 <<'PY_ACL_EOF'
import errno, os, stat, struct, sys

if not hasattr(os, "getxattr"):
    print("ACL_STATUS=PY_NO_GETXATTR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=os.getxattr_unavailable")
    sys.exit(0)

path = sys.argv[1]
try:
    st = os.lstat(path)
except PermissionError as e:
    print(f"ACL_STATUS=PERMISSION_DENIED|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=lstat:{e.errno}")
    sys.exit(0)
except OSError as e:
    print(f"ACL_STATUS=UNEXPECTED_ERROR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=lstat:{e.errno}")
    sys.exit(0)

if stat.S_ISLNK(st.st_mode):
    print("ACL_STATUS=UNEXPECTED_ERROR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=symlink_target")
    sys.exit(0)

TAG_NAMES = {0x01: "user_obj", 0x02: "user", 0x04: "group_obj", 0x08: "group", 0x10: "mask", 0x20: "other"}

def fmt_perm(p):
    return ("r" if (p & 4) else "-") + ("w" if (p & 2) else "-") + ("x" if (p & 1) else "-")

def read_acl(attr):
    try:
        raw = os.getxattr(path, attr, follow_symlinks=False)
    except OSError as e:
        if e.errno in (getattr(errno, "ENODATA", 61), getattr(errno, "ENOATTR", 93)):
            return ("NONE", None, "")
        if e.errno in (getattr(errno, "EOPNOTSUPP", 95), getattr(errno, "ENOTSUP", 95), getattr(errno, "ENOSYS", 38)):
            return ("UNSUPPORTED", None, f"{attr}:errno={e.errno}")
        if e.errno in (errno.EACCES, errno.EPERM):
            return ("PERMISSION_DENIED", None, f"{attr}:errno={e.errno}")
        return ("UNEXPECTED_ERROR", None, f"{attr}:errno={e.errno}")
    if len(raw) < 4 or ((len(raw) - 4) % 8) != 0:
        return ("UNEXPECTED_ERROR", None, f"{attr}:malformed_len={len(raw)}")
    ver = struct.unpack("<I", raw[:4])[0]
    if ver != 2:
        return ("UNEXPECTED_ERROR", None, f"{attr}:unsupported_ver={ver}")
    entries = []
    for off in range(4, len(raw), 8):
        tag, perm, eid = struct.unpack("<HHI", raw[off:off+8])
        if tag not in TAG_NAMES or perm > 7:
            return ("UNEXPECTED_ERROR", None, f"{attr}:bad_entry={tag}:{perm}")
        entries.append((tag, perm, eid))
    return ("OK", entries, "")

acc_state, acc_entries, acc_err = read_acl("system.posix_acl_access")
if acc_state not in ("NONE", "OK"):
    print(f"ACL_STATUS={acc_state}|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL={acc_err}")
    sys.exit(0)

def_state, def_entries, def_err = ("NONE", None, "")
if stat.S_ISDIR(st.st_mode):
    def_state, def_entries, def_err = read_acl("system.posix_acl_default")
    if def_state not in ("NONE", "OK"):
        print(f"ACL_STATUS={def_state}|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL={def_err}")
        sys.exit(0)

def summarize(entries):
    mask_perm = None
    for tag, perm, _ in entries:
        if tag == 0x10:
            mask_perm = perm
    parts = []
    extended = False
    for tag, perm, eid in entries:
        tname = TAG_NAMES[tag]
        if tag in (0x02, 0x08, 0x10):
            extended = True
        eff = (perm & mask_perm) if (mask_perm is not None and tag in (0x02, 0x04, 0x08)) else perm
        if tag in (0x02, 0x08):
            parts.append(f"{tname}:{eid}:{fmt_perm(perm)}(eff={fmt_perm(eff)})")
        elif tag == 0x10:
            parts.append(f"mask::{fmt_perm(perm)}")
        elif tag == 0x04 and mask_perm is not None:
            parts.append(f"group_obj::{fmt_perm(perm)}(eff={fmt_perm(eff)})")
    return extended, ",".join(parts)

acc_kind = "NONE"
acc_detail = ""
if acc_state == "OK":
    acc_ext, acc_detail = summarize(acc_entries)
    base_tags = sorted(t for t, _, _ in acc_entries)
    if acc_ext:
        acc_kind = "EXTENDED"
    elif base_tags == [0x01, 0x04, 0x20]:
        acc_kind = "BASE_ONLY"
    else:
        print(f"ACL_STATUS=UNEXPECTED_ERROR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=unexpected_base_tags:{base_tags}")
        sys.exit(0)

def_kind = "NONE"
def_detail = ""
if def_state == "OK" and def_entries:
    _, def_detail = summarize(def_entries)
    if not def_detail:
        def_detail = f"default_entries={len(def_entries)}"
    def_kind = "PRESENT"

if acc_kind == "EXTENDED":
    detail = f"access=[{acc_detail}]" + (f";default=[{def_detail}]" if def_kind == "PRESENT" else "")
    print(f"ACL_STATUS=EXTENDED_ACL|BACKEND=python3|ACCESS={acc_kind}|DEFAULT={def_kind}|DETAIL={detail}")
elif def_kind == "PRESENT":
    print(f"ACL_STATUS=DEFAULT_ACL|BACKEND=python3|ACCESS={acc_kind}|DEFAULT={def_kind}|DETAIL=default=[{def_detail}]")
else:
    print(f"ACL_STATUS=NO_EXTENDED_ACL|BACKEND=python3|ACCESS={acc_kind}|DEFAULT=NONE|DETAIL=clean")
PY_ACL_EOF
    )" || py_rc=$?
    py_out="${py_out//$'\r'/}"
    if (( py_rc == 0 )) && [[ "${py_out}" == ACL_STATUS=* ]]; then
      if [[ "${py_out}" != ACL_STATUS=PY_NO_GETXATTR\|* ]]; then
        acl_result="${py_out}"
      fi
    else
      printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=python3|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=python3_runtime_error\n'
      return 1
    fi
  fi

  if [[ -z "${acl_result}" ]]; then
    if command -v getfacl >/dev/null 2>&1; then
      local gf_out="" gf_rc=0
      gf_out="$(getfacl --numeric --absolute-names --physical -- "${target}" 2>&1)" || gf_rc=$?
      gf_out="${gf_out//$'\r'/}"
      if (( gf_rc != 0 )); then
        if [[ "${gf_out}" == *"Operation not supported"* || "${gf_out}" == *"Not supported"* ]]; then
          acl_result="ACL_STATUS=UNSUPPORTED|BACKEND=getfacl|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=getfacl_eopnotsupp"
        elif [[ "${gf_out}" == *"Permission denied"* ]]; then
          acl_result="ACL_STATUS=PERMISSION_DENIED|BACKEND=getfacl|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=getfacl_eacces"
        else
          acl_result="ACL_STATUS=UNEXPECTED_ERROR|BACKEND=getfacl|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=getfacl_exit_${gf_rc}"
        fi
      else
        local gline base_u=0 base_g=0 base_o=0 has_ext=0 has_def=0 bad_line=0
        local ext_list="" def_list=""
        while IFS= read -r gline || [[ -n "${gline}" ]]; do
          [[ -z "${gline}" || "${gline}" == \#* ]] && continue
          if [[ "${gline}" == default:* ]]; then
            has_def=1
            def_list="${def_list:+${def_list},}${gline}"
          elif [[ "${gline}" =~ ^user::[rwx-]{3}([[:space:]]|$) ]]; then
            base_u=1
          elif [[ "${gline}" =~ ^group::[rwx-]{3}([[:space:]]|$) ]]; then
            base_g=1
            if [[ "${gline}" == *"#effective:"* ]]; then
              ext_list="${ext_list:+${ext_list},}${gline}"
            fi
          elif [[ "${gline}" =~ ^other::[rwx-]{3}([[:space:]]|$) ]]; then
            base_o=1
          elif [[ "${gline}" =~ ^(user:[0-9]+|group:[0-9]+|mask:):[rwx-]{3} ]]; then
            has_ext=1
            ext_list="${ext_list:+${ext_list},}${gline}"
          else
            bad_line=1
            break
          fi
        done <<< "${gf_out}"

        if (( bad_line == 1 || base_u == 0 || base_g == 0 || base_o == 0 )); then
          acl_result="ACL_STATUS=UNEXPECTED_ERROR|BACKEND=getfacl|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=malformed_getfacl_output"
        elif (( has_ext == 1 )); then
          local dkind="NONE"
          (( has_def == 1 )) && dkind="PRESENT"
          acl_result="ACL_STATUS=EXTENDED_ACL|BACKEND=getfacl|ACCESS=EXTENDED|DEFAULT=${dkind}|DETAIL=access=[${ext_list}]"
        elif (( has_def == 1 )); then
          acl_result="ACL_STATUS=DEFAULT_ACL|BACKEND=getfacl|ACCESS=BASE_ONLY|DEFAULT=PRESENT|DETAIL=default=[${def_list}]"
        else
          acl_result="ACL_STATUS=NO_EXTENDED_ACL|BACKEND=getfacl|ACCESS=BASE_ONLY|DEFAULT=NONE|DETAIL=clean"
        fi
      fi
    else
      printf 'ACL_STATUS=TOOL_UNAVAILABLE|BACKEND=none|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=neither_python3_xattr_nor_getfacl_available\n'
      return 1
    fi
  fi

  if [[ "${acl_result}" == ACL_STATUS=NO_EXTENDED_ACL\|* ]]; then
    local ls_line="" ls_mode=""
    if ! ls_line="$(ls -ld -- "${target}" 2>/dev/null)"; then
      printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=ls_crosscheck|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=ls_ld_failed\n'
      return 1
    fi
    ls_mode="${ls_line%%[[:space:]]*}"
    if [[ "${ls_mode}" == *+ ]]; then
      printf 'ACL_STATUS=UNEXPECTED_ERROR|BACKEND=ls_crosscheck|ACCESS=UNKNOWN|DEFAULT=UNKNOWN|DETAIL=ls_plus_indicator_mismatch\n'
      return 1
    fi
    printf '%s\n' "${acl_result}"
    return 0
  fi

  printf '%s\n' "${acl_result}"
  return 1
}

assert_path_acl_clean() {
  local target="$1"
  local label="${2:-${target}}"
  local acl_out="" acl_rc=0
  acl_out="$(inspect_path_acl "${target}")" || acl_rc=$?
  if (( acl_rc == 0 )) && [[ "${acl_out}" == ACL_STATUS=NO_EXTENDED_ACL\|* && "${acl_out}" == *"|DEFAULT=NONE|"* ]]; then
    return 0
  fi
  fail_abort "POSIX ACL verification failed on ${label} (${target}): ${acl_out:-empty_result}"
  return 1
}

# ==============================================================================
# 5-CATEGORY FILESYSTEM TRUST MODEL
# ==============================================================================
assert_os_root_parent_dir() {
  local target="$1"
  local allowed_modes="${2:-0755}"
  local stop_root="${3:-${SL2E_CHAIN_STOP_ROOT}}"

  assert_no_symlink_chain "${target}" "${stop_root}" || return 1
  [[ -d "${target}" ]] || { fail_abort "Required OS root parent directory missing: ${target}"; return 1; }

  local -a chain=()
  local cur="${target}"
  while true; do
    chain+=("${cur}")
    [[ "${cur}" == "${stop_root}" || "${cur}" == "/" ]] && break
    cur="$(dirname "${cur}")"
  done

  local idx seg owner mode_raw mode
  for (( idx=${#chain[@]}-1; idx>=0; idx-- )); do
    seg="${chain[${idx}]}"
    [[ ! -L "${seg}" ]] || { fail_abort "Symlink forbidden in OS root chain: ${seg}"; return 1; }
    [[ -d "${seg}" ]] || { fail_abort "Non-directory in OS root chain: ${seg}"; return 1; }
    owner="$(stat -c '%U:%G' "${seg}" 2>/dev/null || printf 'unknown:unknown')"
    mode_raw="$(stat -c '%a' "${seg}" 2>/dev/null || printf '')"
    mode="$(normalize_octal_mode "${mode_raw}")"

    [[ "${owner}" == "root:root" ]] || {
      fail_abort "Untrusted owner in OS root parent chain on ${seg} (target=${target}): expected=root:root, actual=${owner}"
      return 1
    }
    if is_mode_group_writable "${mode}" || is_mode_world_writable "${mode}"; then
      fail_abort "Unsafe writable mode in OS root parent chain on ${seg} (target=${target}): actual=${mode} (group/world write forbidden)"
      return 1
    fi
    if [[ "${seg}" == "${target}" ]]; then
      mode_in_csv "${mode}" "${allowed_modes}" || {
        fail_abort "Disallowed mode on OS root parent ${seg}: allowed=${allowed_modes}, actual=${mode}"
        return 1
      }
    else
      mode_in_csv "${mode}" "0755,0750,0700,0555" || {
        fail_abort "Disallowed ancestor mode on ${seg} (target=${target}): actual=${mode}"
        return 1
      }
    fi
    assert_path_acl_clean "${seg}" "OS root parent ${seg}" || return 1
  done
  return 0
}

assert_root_dir_existing_or_creatable() {
  local target="$1"
  local expected_mode="${2:-0755}"
  local create_now="${3:-0}"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  assert_os_root_parent_dir "${parent_dir}" "0755" || return 1
  if [[ -L "${target}" ]]; then
    fail_abort "Symlink or dangling symlink forbidden at ${target}"
    return 1
  fi
  if [[ -e "${target}" ]]; then
    [[ -d "${target}" ]] || { fail_abort "Foreign non-directory exists at ${target}"; return 1; }
    assert_os_root_parent_dir "${target}" "${expected_mode}" || return 1
    printf 'EXISTS_VERIFIED'
    return 0
  fi
  if (( create_now == 1 )); then
    install -d -m "${expected_mode}" -o root -g root "${target}"
    assert_os_root_parent_dir "${target}" "${expected_mode}" || return 1
    printf 'CREATED_AND_VERIFIED'
    return 0
  fi
  printf 'MISSING_SAFE_TO_CREATE'
  return 0
}

assert_pg_pkg_dir() {
  local target="$1"
  local allowed_modes="${2:-0755}"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  assert_os_root_parent_dir "${parent_dir}" "0755" || return 1
  [[ ! -L "${target}" ]] || { fail_abort "Symlink forbidden on PostgreSQL dir: ${target}"; return 1; }
  [[ -d "${target}" ]] || { fail_abort "Required PostgreSQL package directory missing: ${target}"; return 1; }

  local owner mode_raw mode
  owner="$(stat -c '%U:%G' "${target}" 2>/dev/null || printf 'unknown:unknown')"
  mode_raw="$(stat -c '%a' "${target}" 2>/dev/null || printf '')"
  mode="$(normalize_octal_mode "${mode_raw}")"

  [[ "${owner}" == "postgres:postgres" ]] || {
    fail_abort "PostgreSQL dir ownership mismatch on ${target}: expected=postgres:postgres, actual=${owner}"
    return 1
  }
  if is_mode_world_writable "${mode}"; then
    fail_abort "PostgreSQL dir is world-writable on ${target}: mode=${mode}"
    return 1
  fi
  mode_in_csv "${mode}" "${allowed_modes}" || {
    fail_abort "PostgreSQL dir mode mismatch on ${target}: allowed=${allowed_modes}, actual=${mode}"
    return 1
  }
  assert_path_acl_clean "${target}" "PG package dir ${target}" || return 1
  return 0
}

# P01 — Path-specific PostgreSQL package-managed version directory validators:
#   - /var/lib/postgresql/16 (PG_VERSION_VAR_DIR): postgresql-common 297 creates root:root 0755;
#     accepts ONLY root:root or postgres:postgres with strict mode 0755, no symlink, clean ACL.
#   - /etc/postgresql/16 (PG_VERSION_ETC_DIR): strictly postgres:postgres 0755, no symlink, clean ACL.
#   - Never relaxes ownership globally; never chown/chmod package-managed directories.
assert_pg_version_var_dir() {
  local version_dir="${1:-${PG_VERSION_VAR_DIR}}"
  local base_dir
  base_dir="$(dirname "${version_dir}")"
  assert_pg_pkg_dir "${base_dir}" "0755" || return 1
  [[ ! -L "${version_dir}" ]] || { fail_abort "Symlink forbidden on PG version data parent: ${version_dir}"; return 1; }
  [[ -d "${version_dir}" ]] || { fail_abort "Missing PG version data parent: ${version_dir}"; return 1; }
  local owner mode
  owner="$(stat -c '%U:%G' "${version_dir}" 2>/dev/null || printf 'unknown:unknown')"
  mode="$(normalize_octal_mode "$(stat -c '%a' "${version_dir}" 2>/dev/null || printf '')")"
  if [[ "${owner}" != "root:root" && "${owner}" != "postgres:postgres" ]]; then
    fail_abort "PG version data parent ownership unsafe on ${version_dir}: allowed=root:root|postgres:postgres, actual=${owner}"
    return 1
  fi
  if [[ "${mode}" != "0755" ]]; then
    fail_abort "PG version data parent mode unsafe on ${version_dir}: expected=0755, actual=${mode}"
    return 1
  fi
  assert_path_acl_clean "${version_dir}" "PG version data parent ${version_dir}" || return 1
  return 0
}

assert_pg_version_etc_dir() {
  local version_dir="${1:-${PG_VERSION_ETC_DIR}}"
  local base_dir
  base_dir="$(dirname "${version_dir}")"
  assert_pg_pkg_dir "${base_dir}" "0755" || return 1
  [[ ! -L "${version_dir}" ]] || { fail_abort "Symlink forbidden on PG version config parent: ${version_dir}"; return 1; }
  [[ -d "${version_dir}" ]] || { fail_abort "Missing PG version config parent: ${version_dir}"; return 1; }
  assert_dir_owner_mode "${version_dir}" "postgres:postgres" "0755" || return 1
  assert_path_acl_clean "${version_dir}" "PG version config parent ${version_dir}" || return 1
  return 0
}

assert_pg_pkg_version_dir_or_missing() {
  local base_dir="$1"
  local version_dir="$2"
  local policy_kind="${3:-auto}"

  if [[ "${policy_kind}" == "auto" ]]; then
    if [[ "${base_dir}" == "${PG_BASE_VAR_DIR}" || "${base_dir}" == */var/lib/postgresql ]]; then
      policy_kind="var"
    else
      policy_kind="etc"
    fi
  fi

  assert_pg_pkg_dir "${base_dir}" "0755" || return 1
  if [[ -L "${version_dir}" ]]; then
    fail_abort "Symlink or dangling symlink forbidden on PG version dir: ${version_dir}"
    return 1
  fi
  if [[ -e "${version_dir}" ]]; then
    [[ -d "${version_dir}" ]] || { fail_abort "Foreign non-directory exists at PG version dir: ${version_dir}"; return 1; }
    if [[ "${policy_kind}" == "var" ]]; then
      assert_pg_version_var_dir "${version_dir}" || return 1
    elif [[ "${policy_kind}" == "etc" ]]; then
      assert_pg_version_etc_dir "${version_dir}" || return 1
    else
      fail_abort "Unknown PG version dir policy: ${policy_kind}"
      return 1
    fi
    printf 'EXISTS_VERIFIED'
    return 0
  fi
  printf 'MISSING_CREATED_BY_PG_CREATECLUSTER'
  return 0
}

# ==============================================================================
# R04 — HARDENED POSTGRESQL PACKAGE LOGGING BOUNDARY AUDIT & ISOLATED CLUSTER LOGS
#   1. Audits /var/log (including explicit access/default ACL check & group trust)
#      and /var/log/postgresql (owner/mode/ACL + rejects unexpected *mas_v4_staging*
#      log files or symlinks) WITHOUT globally altering /var/log.
#   2. Isolates our staging PG16 cluster logs to dedicated root-parented
#      /var/lib/mas-v4-staging-pglogs (postgres:postgres 0750 under root:root 0755 /var/lib)
#      passed via pg_createcluster --logfile & logging_collector so our cluster NEVER
#      depends on group-writable /var/log (root:syslog 0775).
# ==============================================================================
check_group_excludes_staging_user() {
  local grp_name="$1"
  local grp_entry grp_members member
  grp_entry="$(getent group "${grp_name}" 2>/dev/null || printf '')"
  [[ -n "${grp_entry}" ]] || return 0
  grp_members="${grp_entry##*:}"
  local IFS=','
  for member in ${grp_members}; do
    if [[ "${member}" == "${STAGING_USER}" ]]; then
      fail_abort "Staging user ${STAGING_USER} must NOT be a member of service group '${grp_name}'!"
      return 1
    fi
  done
  return 0
}

assert_pg_daemon_log_dir() {
  local pg_log_dir="$1"
  local var_log_parent var_parent
  var_log_parent="$(dirname "${pg_log_dir}")"
  var_parent="$(dirname "${var_log_parent}")"

  # 1. Verify root ancestors above /var/log (/ -> /var) with full ACL inspection
  assert_os_root_parent_dir "${var_parent}" "0755" || return 1

  # 2. Explicitly inspect /var/log ownership, mode, symlink absence, AND access+default ACLs!
  [[ ! -L "${var_log_parent}" && -d "${var_log_parent}" ]] || {
    fail_abort "Invalid OS log parent for PG package dir: ${var_log_parent}"
    return 1
  }
  local vl_owner vl_mode vl_group
  vl_owner="$(stat -c '%U:%G' "${var_log_parent}" 2>/dev/null || printf 'unknown:unknown')"
  vl_mode="$(normalize_octal_mode "$(stat -c '%a' "${var_log_parent}" 2>/dev/null || printf '')")"
  if is_mode_world_writable "${vl_mode}"; then
    fail_abort "OS log parent ${var_log_parent} is world-writable (${vl_mode})"
    return 1
  fi
  if [[ "${vl_owner}" != "root:syslog" && "${vl_owner}" != "root:root" ]]; then
    fail_abort "Unexpected owner on OS log parent ${var_log_parent}: ${vl_owner}"
    return 1
  fi
  mode_in_csv "${vl_mode}" "0755,0775,1775,0750" || {
    fail_abort "Disallowed mode on OS log parent ${var_log_parent}: ${vl_mode}"
    return 1
  }
  # R04 CRITICAL: Explicitly verify access AND default ACLs on /var/log (fail closed!)
  assert_path_acl_clean "${var_log_parent}" "OS log parent ${var_log_parent}" || return 1

  vl_group="${vl_owner#*:}"
  local parent_trust_note="ROOT_ONLY_PARENT"
  if is_mode_group_writable "${vl_mode}"; then
    check_group_excludes_staging_user "${vl_group}" || return 1
    parent_trust_note="GROUP_WRITABLE_PARENT(${vl_owner}_${vl_mode};isolated_cluster_logs_diverted_to_${PG_CLUSTER_LOG_DIR})"
  fi

  # 3. Inspect /var/log/postgresql package directory itself
  if [[ -L "${pg_log_dir}" ]]; then
    fail_abort "Symlink forbidden on PostgreSQL package log dir: ${pg_log_dir}"
    return 1
  fi
  if [[ ! -e "${pg_log_dir}" ]]; then
    printf 'MISSING_PG_PKG_LOG_DIR|PARENT=%s' "${parent_trust_note}"
    return 0
  fi
  [[ -d "${pg_log_dir}" ]] || { fail_abort "Non-directory at PostgreSQL package log dir: ${pg_log_dir}"; return 1; }
  local owner mode
  owner="$(stat -c '%U:%G' "${pg_log_dir}" 2>/dev/null || printf 'unknown:unknown')"
  mode="$(normalize_octal_mode "$(stat -c '%a' "${pg_log_dir}" 2>/dev/null || printf '')")"
  [[ "${owner}" == "postgres:postgres" ]] || {
    fail_abort "PostgreSQL package log dir owner mismatch on ${pg_log_dir}: expected=postgres:postgres, actual=${owner}"
    return 1
  }
  if is_mode_world_writable "${mode}"; then
    fail_abort "PostgreSQL package log dir is world-writable on ${pg_log_dir}: ${mode}"
    return 1
  fi
  mode_in_csv "${mode}" "2775,2755,0775,0755,0750,0700" || {
    fail_abort "PostgreSQL package log dir mode disallowed on ${pg_log_dir}: actual=${mode}"
    return 1
  }
  check_group_excludes_staging_user "postgres" || return 1
  assert_path_acl_clean "${pg_log_dir}" "PG package log dir ${pg_log_dir}" || return 1

  # 4. Reject unexpected cluster-specific log files or symlinks under /var/log/postgresql
  local match_entry
  shopt -s nullglob dotglob
  for match_entry in "${pg_log_dir}"/*"${PG_CLUSTER_NAME}"*; do
    shopt -u nullglob dotglob
    fail_abort "Unexpected cluster-specific log target or symlink under package dir ${pg_log_dir}: ${match_entry} (staging cluster logs must live in ${PG_CLUSTER_LOG_DIR})"
    return 1
  done
  shopt -u nullglob dotglob

  printf 'VERIFIED_PG_PKG_BOUNDARY(%s %s)|PARENT=%s' "${owner}" "${mode}" "${parent_trust_note}"
  return 0
}

# Dedicated root-parented isolated cluster log directory (/var/lib/mas-v4-staging-pglogs)
assert_isolated_pg_cluster_log_dir() {
  local target="$1"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  case "${target}" in
    /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*|"${STAGING_HOME}"|"${STAGING_HOME}"/*)
      fail_abort "Forbidden unsafe ancestor for isolated PG cluster log dir: ${target}"
      return 1
      ;;
  esac
  assert_os_root_parent_dir "${parent_dir}" "0755" || return 1
  assert_dir_owner_mode "${target}" "postgres:postgres" "0750" || return 1
  assert_path_acl_clean "${target}" "isolated PG cluster log dir ${target}" || return 1

  # Reject any symlink planted inside isolated cluster log dir
  local entry
  shopt -s nullglob dotglob
  for entry in "${target}"/*; do
    if [[ -L "${entry}" ]]; then
      shopt -u nullglob dotglob
      fail_abort "Symlink forbidden inside isolated PG cluster log dir: ${entry}"
      return 1
    fi
  done
  shopt -u nullglob dotglob
  return 0
}

assert_strict_app_dir() {
  local target="$1"
  local expected_owner="$2"
  local expected_mode="$3"
  local parent_policy="${4:-root_parent}"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  case "${target}" in
    /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*)
      fail_abort "Forbidden unsafe ancestor for strict MAS V4 app directory: ${target}"
      return 1
      ;;
  esac

  if [[ "${parent_policy}" == "root_parent" ]]; then
    # Root-managed directories MUST NEVER live beneath worker-writable STAGING_HOME
    case "${target}" in
      "${STAGING_HOME}/"*)
        fail_abort "Root-managed directory MUST NOT reside under worker-writable staging home: ${target}"
        return 1
        ;;
    esac
    assert_os_root_parent_dir "${parent_dir}" "0755" || return 1
  elif [[ "${parent_policy}" == "staging_home_child" ]]; then
    assert_os_root_parent_dir "$(dirname "${parent_dir}")" "0755" || return 1
    assert_dir_owner_mode "${parent_dir}" "${STAGING_USER}:${STAGING_USER}" "0750" || return 1
    assert_path_acl_clean "${parent_dir}" "staging home ${parent_dir}" || return 1
  else
    fail_abort "Unknown parent policy: ${parent_policy}"
    return 1
  fi

  assert_dir_owner_mode "${target}" "${expected_owner}" "${expected_mode}" || return 1
  assert_path_acl_clean "${target}" "MAS V4 app dir ${target}" || return 1
  return 0
}

assert_strict_priv_file() {
  local target="$1"
  local expected_owner="$2"
  local expected_mode="$3"
  local parent_allowed_modes="${4:-0755}"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  if [[ "${parent_dir}" == "${STAGING_ENV_DIR}" ]]; then
    assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  else
    assert_os_root_parent_dir "${parent_dir}" "${parent_allowed_modes}" || return 1
  fi
  assert_file_owner_mode "${target}" "${expected_owner}" "${expected_mode}" || return 1
  assert_path_acl_clean "${target}" "privileged file ${target}" || return 1
  return 0
}

verify_approved_node_runtime() {
  local opt_dir="${1:-${OS_OPT_DIR}}"
  local node_root="${2:-${NODE_ROOT_DIR}}"
  local runtime_dir="${3:-${NODE_RUNTIME_DIR}}"
  local node_symlink="${4:-${NODE_SYMLINK}}"

  assert_os_root_parent_dir "${opt_dir}" "0755" || return 1
  assert_os_root_parent_dir "${node_root}" "0755" || return 1
  assert_os_root_parent_dir "${runtime_dir}" "0755" || return 1

  [[ -L "${node_symlink}" ]] || { fail_abort "Missing approved Node.js runtime symlink: ${node_symlink}"; return 1; }
  local sym_owner
  sym_owner="$(stat -c '%U:%G' "${node_symlink}" 2>/dev/null || printf 'unknown:unknown')"
  [[ "${sym_owner}" == "root:root" ]] || {
    fail_abort "Node.js runtime symlink owner must be root:root on ${node_symlink}, actual=${sym_owner}"
    return 1
  }

  local runtime_canon node_real_dir
  runtime_canon="$(readlink -f "${runtime_dir}" 2>/dev/null || printf '')"
  node_real_dir="$(readlink -f "${node_symlink}" 2>/dev/null || printf '')"
  [[ -n "${runtime_canon}" && -n "${node_real_dir}" ]] || {
    fail_abort "Failed resolving canonical Node.js runtime target from ${node_symlink}"
    return 1
  }

  local expected_prefix="${runtime_canon}/"
  if [[ "${node_real_dir}" != "${expected_prefix}"* ]]; then
    fail_abort "Node.js symlink escapes runtime directory: ${node_real_dir} (expected under ${runtime_canon})"
    return 1
  fi
  local leaf="${node_real_dir#"${expected_prefix}"}"
  if [[ ! "${leaf}" =~ ^node-v24\.[0-9]+\.[0-9]+-linux-x64$ ]]; then
    fail_abort "Unexpected Node.js runtime target directory name: ${node_real_dir}"
    return 1
  fi

  assert_os_root_parent_dir "${node_real_dir}" "0755" || return 1
  assert_os_root_parent_dir "${node_real_dir}/bin" "0755" || return 1
  assert_file_owner_mode "${node_real_dir}/bin/node" "root:root" "0755" || return 1
  [[ -x "${node_real_dir}/bin/node" ]] || { fail_abort "Node.js binary not executable: ${node_real_dir}/bin/node"; return 1; }
  assert_path_acl_clean "${node_real_dir}/bin/node" "Node.js binary" || return 1

  local node_ver
  node_ver="$("${node_real_dir}/bin/node" -v 2>/dev/null || printf '')"
  node_ver="${node_ver//$'\r'/}"
  [[ "${node_ver}" =~ ^v24\.[0-9]+\.[0-9]+$ ]] || {
    fail_abort "Node.js binary returned unexpected version: '${node_ver}' (expected v24.x.y)"
    return 1
  }
  printf '%s|%s' "${node_real_dir}" "${node_ver}"
  return 0
}

verify_pg_common_disable_main_guard() {
  assert_os_root_parent_dir "${PG_COMMON_DIR}" "0755" || return 1
  assert_os_root_parent_dir "${PG_COMMON_DIR}/createcluster.d" "0755" || return 1
  assert_file_owner_mode "${PG_DISABLE_MAIN_CONF}" "root:root" "0644" || return 1
  assert_path_acl_clean "${PG_DISABLE_MAIN_CONF}" "zz-mas-v4-disable-main.conf" || return 1

  if command -v pg_conftool >/dev/null 2>&1 && [[ -r "${PG_CREATECLUSTER_CONF}" ]]; then
    local eff_val
    eff_val="$(pg_conftool "${PG_CREATECLUSTER_CONF}" show -bs create_main_cluster 2>/dev/null || printf '')"
    eff_val="${eff_val//$'\r'/}"
    eff_val="${eff_val//[[:space:]]/}"
    eff_val="$(printf '%s' "${eff_val}" | tr '[:upper:]' '[:lower:]')"
    case "${eff_val}" in
      false|off|0|no) ;;
      *)
        fail_abort "Effective pg_conftool create_main_cluster is NOT disabled: '${eff_val:-empty}'"
        return 1
        ;;
    esac
  fi
  return 0
}

assert_managed_file_before_update() {
  local file="$1"
  local expected_owner="$2"
  local expected_mode="$3"
  local marker="$4"
  if [[ -L "${file}" ]]; then
    fail_abort "Symlink forbidden on managed path: ${file}"
    return 1
  fi
  if [[ -e "${file}" ]]; then
    assert_file_owner_mode "${file}" "${expected_owner}" "${expected_mode}" || return 1
    assert_path_acl_clean "${file}" "managed file ${file}" || return 1
    if ! grep -Fq "${marker}" "${file}" 2>/dev/null; then
      fail_abort "Unidentified pre-existing file at ${file} missing MAS V4 marker ('${marker}'); refusing blind overwrite!"
      return 1
    fi
  fi
  return 0
}

safe_write_root_file() {
  local target="$1"
  local owner="$2"
  local mode="$3"
  local parent_allowed_modes="${4:-0755}"
  local parent_dir
  parent_dir="$(dirname "${target}")"

  if [[ "${parent_dir}" == "${STAGING_ENV_DIR}" ]]; then
    assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  else
    assert_os_root_parent_dir "${parent_dir}" "${parent_allowed_modes}" || return 1
  fi
  [[ ! -L "${target}" ]] || { fail_abort "Refusing write over symlink: ${target}"; return 1; }

  local old_umask tmp_file=""
  old_umask="$(umask)" || { fail_abort "Failed reading umask before writing ${target}"; return 1; }
  umask 0177 || { fail_abort "Failed setting umask 0177 before writing ${target}"; return 1; }
  tmp_file="$(mktemp "${parent_dir}/.mas-v4-tmp.XXXXXX")" || {
    umask "${old_umask}" || true
    fail_abort "mktemp failed for ${target}"
    return 1
  }
  if ! cat > "${tmp_file}"; then
    rm -f "${tmp_file}" 2>/dev/null || true
    umask "${old_umask}" || true
    fail_abort "Failed writing staged content for ${target}"
    return 1
  fi
  if ! chown "${owner}" "${tmp_file}"; then
    rm -f "${tmp_file}" 2>/dev/null || true
    umask "${old_umask}" || true
    fail_abort "Failed chown ${owner} on staged file for ${target}"
    return 1
  fi
  if ! chmod "${mode}" "${tmp_file}"; then
    rm -f "${tmp_file}" 2>/dev/null || true
    umask "${old_umask}" || true
    fail_abort "Failed chmod ${mode} on staged file for ${target}"
    return 1
  fi
  if ! mv -fT "${tmp_file}" "${target}"; then
    rm -f "${tmp_file}" 2>/dev/null || true
    umask "${old_umask}" || true
    fail_abort "Failed atomic replace mv -fT for ${target}"
    return 1
  fi
  umask "${old_umask}" || true

  assert_file_owner_mode "${target}" "${owner}" "${mode}" || return 1
  assert_path_acl_clean "${target}" "written file ${target}" || return 1
  return 0
}

# Writes config files inside postgres-owned PG_CONF_DIR strictly under postgres identity (ZERO root writes!)
safe_write_postgres_conf_file() {
  local conf_dir="$1"
  local rel_subpath="$2"
  local mode="$3"

  [[ "${rel_subpath}" != /* && "${rel_subpath}" != *".."* ]] || {
    fail_abort "Unsafe relative PG config path: ${rel_subpath}"
    return 1
  }
  assert_no_symlink_chain "${conf_dir}" || return 1
  assert_dir_owner_mode "${conf_dir}" "postgres:postgres" "0755" || return 1
  assert_path_acl_clean "${conf_dir}" "PG_CONF_DIR" || return 1

  local full_target="${conf_dir}/${rel_subpath}"
  local target_dir
  target_dir="$(dirname "${full_target}")"
  local norm_mode
  norm_mode="$(normalize_octal_mode "${mode}")"

  [[ "${conf_dir}" =~ ^/[A-Za-z0-9_./-]+$ ]] || { fail_abort "Unsafe characters in PG conf_dir: ${conf_dir}"; return 1; }
  [[ "${target_dir}" =~ ^/[A-Za-z0-9_./-]+$ ]] || { fail_abort "Unsafe characters in PG target_dir: ${target_dir}"; return 1; }
  [[ "${full_target}" =~ ^/[A-Za-z0-9_./-]+$ ]] || { fail_abort "Unsafe characters in PG full_target: ${full_target}"; return 1; }
  [[ "${norm_mode}" =~ ^[0-7]{4}$ ]] || { fail_abort "Invalid octal mode for PG config: ${mode}"; return 1; }

  local pg_cmd
  pg_cmd="set -eu
conf_dir='${conf_dir}'
target_dir='${target_dir}'
full_target='${full_target}'
mode='${norm_mode}'
umask 0027
[ ! -L \"\${conf_dir}\" ] && [ -d \"\${conf_dir}\" ]
if [ \"\${target_dir}\" != \"\${conf_dir}\" ]; then
  if [ -L \"\${target_dir}\" ]; then exit 21; fi
  if [ ! -e \"\${target_dir}\" ]; then
    mkdir \"\${target_dir}\"
    chmod 0755 \"\${target_dir}\"
  fi
  [ -d \"\${target_dir}\" ]
fi
if [ -L \"\${full_target}\" ]; then exit 22; fi
tmp=\"\$(mktemp \"\${target_dir}/.mas-v4-pgtmp.XXXXXX\")\"
trap 'rm -f \"\${tmp}\"' EXIT
cat > \"\${tmp}\"
chmod \"\${mode}\" \"\${tmp}\"
mv -f \"\${tmp}\" \"\${full_target}\"
trap - EXIT"

  su -s /bin/sh postgres -c "${pg_cmd}" || {
    fail_abort "Failed writing ${full_target} under postgres identity"
    return 1
  }

  assert_file_owner_mode "${full_target}" "postgres:postgres" "${norm_mode}" || return 1
  assert_path_acl_clean "${full_target}" "PG config ${full_target}" || return 1
  return 0
}

ensure_postgres_include_conf_d() {
  local conf_dir="$1"
  local pg_conf="${conf_dir}/postgresql.conf"

  assert_no_symlink_chain "${pg_conf}" || return 1
  [[ -f "${pg_conf}" ]] || { fail_abort "Missing ${pg_conf}"; return 1; }
  assert_path_acl_clean "${pg_conf}" "postgresql.conf" || return 1
  [[ "${conf_dir}" =~ ^/[A-Za-z0-9_./-]+$ ]] || { fail_abort "Unsafe characters in PG conf_dir: ${conf_dir}"; return 1; }

  local pg_inc_cmd
  pg_inc_cmd="set -eu
conf_dir='${conf_dir}'
pg_conf='${pg_conf}'
[ ! -L \"\${conf_dir}\" ] && [ -d \"\${conf_dir}\" ]
[ ! -L \"\${pg_conf}\" ] && [ -f \"\${pg_conf}\" ]
if [ -L \"\${conf_dir}/conf.d\" ]; then exit 21; fi
if [ ! -e \"\${conf_dir}/conf.d\" ]; then
  mkdir \"\${conf_dir}/conf.d\"
  chmod 0755 \"\${conf_dir}/conf.d\"
fi
if ! grep -qE \"^[[:space:]]*include_dir[[:space:]]*=[[:space:]]*'conf\\.d'\" \"\${pg_conf}\"; then
  printf \"\\ninclude_dir = 'conf.d'\\n\" >> \"\${pg_conf}\"
fi"

  su -s /bin/sh postgres -c "${pg_inc_cmd}" || {
    fail_abort "Failed ensuring conf.d include in ${pg_conf} under postgres identity"
    return 1
  }
  [[ ! -L "${conf_dir}/conf.d" && -d "${conf_dir}/conf.d" ]] || { fail_abort "Missing or symlinked PG conf.d: ${conf_dir}/conf.d"; return 1; }
  local cd_owner cd_mode
  cd_owner="$(stat -c '%U:%G' "${conf_dir}/conf.d" 2>/dev/null || printf 'unknown:unknown')"
  cd_mode="$(normalize_octal_mode "$(stat -c '%a' "${conf_dir}/conf.d" 2>/dev/null || printf '')")"
  [[ "${cd_owner}" == "postgres:postgres" ]] || { fail_abort "PG conf.d owner mismatch on ${conf_dir}/conf.d: expected=postgres:postgres, actual=${cd_owner}"; return 1; }
  mode_in_csv "${cd_mode}" "0700,0750,0755" || { fail_abort "PG conf.d mode disallowed on ${conf_dir}/conf.d: allowed=0700,0750,0755, actual=${cd_mode}"; return 1; }
  assert_path_acl_clean "${conf_dir}/conf.d" "PG conf.d" || return 1
  return 0
}

extract_json_string_field() {
  local json_file="$1"
  local field_name="$2"
  [[ -f "${json_file}" && ! -L "${json_file}" ]] || return 1
  awk -v key="\"${field_name}\"" '
    index($0, key) > 0 {
      line = $0
      sub(/^.*:[[:space:]]*"/, "", line)
      sub(/".*$/, "", line)
      if (val == "") val = line
    }
    END { print val }
  ' "${json_file}"
}

extract_pg_controldata_sysid() {
  local data_dir="$1"
  local raw
  raw="$("${PG_CONTROLDATA_BIN}" -D "${data_dir}" 2>/dev/null || printf '')"
  awk -F: '
    /Database system identifier:/ {
      gsub(/[[:space:]]+/, "", $2)
      if (val == "") val = $2
    }
    END { print val }
  ' <<< "${raw}"
}

# F02 — Fail-closed 3-state TCP listener inspection:
#   stdout: OCCUPIED (rc=0) | UNOCCUPIED (rc=1) | INSPECTION_FAILED:<reason> (rc=2)
#   NEVER treats a failed/missing/malformed ss invocation as an unoccupied port.
inspect_tcp_port_listener_state() {
  local port="${1:-}"
  if [[ ! "${port}" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
    printf 'INSPECTION_FAILED:invalid_port=%s\n' "${port}"
    return 2
  fi
  if ! command -v ss >/dev/null 2>&1; then
    printf 'INSPECTION_FAILED:ss_command_missing\n'
    return 2
  fi

  local ss_out="" ss_rc=0
  ss_out="$(ss -H -ltn 2>&1)" || ss_rc=$?

  if (( ss_rc != 0 )); then
    local err_brief="${ss_out//$'\r'/}"
    err_brief="${err_brief//$'\n'/ }"
    printf 'INSPECTION_FAILED:ss_exit=%d:%s\n' "${ss_rc}" "${err_brief:0:120}"
    return 2
  fi

  local awk_rc=0
  awk -v p=":${port}" '
    /^[[:space:]]*$/ { next }
    {
      gsub(/\r$/, "", $0)
      if (NF < 5 || $1 != "LISTEN" || $2 !~ /^[0-9]+$/ || $3 !~ /^[0-9]+$/ || $4 !~ /:[0-9]+$/) {
        malformed = 1
        exit 2
      }
      if ($4 ~ p"$") {
        found = 1
      }
    }
    END {
      if (malformed) exit 2
      exit(found ? 0 : 1)
    }
  ' <<< "${ss_out}" || awk_rc=$?

  if (( awk_rc == 0 )); then
    printf 'OCCUPIED\n'
    return 0
  elif (( awk_rc == 1 )); then
    printf 'UNOCCUPIED\n'
    return 1
  else
    printf 'INSPECTION_FAILED:malformed_ss_output\n'
    return 2
  fi
}

# Explicit 3-way return code wrapper (0=OCCUPIED, 1=UNOCCUPIED, 2=INSPECTION_FAILED).
# Callers MUST NOT assume nonzero means unoccupied; prefer assert_tcp_port_not_listening / assert_tcp_port_listening.
is_tcp_port_listening() {
  local port="${1:-}"
  local rc=0
  inspect_tcp_port_listener_state "${port}" >/dev/null || rc=$?
  return "${rc}"
}

assert_tcp_port_not_listening() {
  local port="$1"
  local context="${2:-TCP listener check}"
  local st="" rc=0
  st="$(inspect_tcp_port_listener_state "${port}")" || rc=$?

  if (( rc == 1 )) && [[ "${st}" == "UNOCCUPIED" ]]; then
    return 0
  elif (( rc == 0 )) && [[ "${st}" == "OCCUPIED" ]]; then
    fail_abort "${context}: TCP port ${port} is already listening!" || true
    return 1
  else
    fail_abort "${context}: TCP listener inspection FAILED for port ${port} (${st:-rc=${rc}}); refusing to assume port is unoccupied!" || true
    return 2
  fi
}

assert_tcp_port_listening() {
  local port="$1"
  local context="${2:-Post-start TCP listener check}"
  local st="" rc=0
  st="$(inspect_tcp_port_listener_state "${port}")" || rc=$?

  if (( rc == 0 )) && [[ "${st}" == "OCCUPIED" ]]; then
    return 0
  elif (( rc == 1 )) && [[ "${st}" == "UNOCCUPIED" ]]; then
    fail_abort "${context}: TCP port ${port} is NOT listening!" || true
    return 1
  else
    fail_abort "${context}: TCP listener inspection FAILED for port ${port} (${st:-rc=${rc}})!" || true
    return 2
  fi
}

# F03 — Fail-closed systemd unit state inspection:
#   stdout: ACTIVE (rc=0) | INACTIVE (rc=1) | STATE:<other> (rc=3) | INSPECTION_FAILED:<reason> (rc=2)
#   Distinguishes an actually inactive unit (exit 3 + stdout 'inactive') from failed systemd/D-Bus inspection.
inspect_systemd_unit_state() {
  local unit="${1:-}"
  if [[ -z "${unit}" ]]; then
    printf 'INSPECTION_FAILED:empty_unit_name\n'
    return 2
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    printf 'INSPECTION_FAILED:systemctl_command_missing\n'
    return 2
  fi

  local raw="" rc=0
  raw="$(systemctl is-active "${unit}" 2>&1)" || rc=$?

  raw="${raw//$'\r'/}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"

  if (( rc == 0 )) && [[ "${raw}" == "active" ]]; then
    printf 'ACTIVE\n'
    return 0
  fi
  if (( rc == 3 || rc == 4 )) && [[ "${raw}" == "inactive" ]]; then
    printf 'INACTIVE\n'
    return 1
  fi
  if (( rc == 3 || rc == 4 )) && [[ "${raw}" =~ ^(failed|activating|deactivating|reloading|maintenance)$ ]]; then
    printf 'STATE:%s\n' "${raw}"
    return 3
  fi
  local brief="${raw//$'\n'/ }"
  printf 'INSPECTION_FAILED:systemctl_exit=%d:%s\n' "${rc}" "${brief:0:120}"
  return 2
}

assert_systemd_unit_inactive() {
  local unit="$1"
  local context="${2:-Systemd unit check}"
  local st="" rc=0
  st="$(inspect_systemd_unit_state "${unit}")" || rc=$?

  if (( rc == 1 )) && [[ "${st}" == "INACTIVE" ]]; then
    return 0
  elif (( rc == 0 )) && [[ "${st}" == "ACTIVE" ]]; then
    fail_abort "${context}: systemd unit ${unit} is unexpectedly ACTIVE!" || true
    return 1
  elif (( rc == 3 )) && [[ "${st}" == STATE:* ]]; then
    fail_abort "${context}: systemd unit ${unit} is in unexpected non-inactive state (${st})!" || true
    return 1
  else
    fail_abort "${context}: systemd inspection FAILED for ${unit} (${st:-rc=${rc}}); refusing to assume unit is inactive!" || true
    return 2
  fi
}

assert_systemd_unit_active() {
  local unit="$1"
  local context="${2:-Systemd service check}"
  local st="" rc=0
  st="$(inspect_systemd_unit_state "${unit}")" || rc=$?

  if (( rc == 0 )) && [[ "${st}" == "ACTIVE" ]]; then
    return 0
  elif (( rc == 1 )) && [[ "${st}" == "INACTIVE" ]]; then
    fail_abort "${context}: required systemd unit ${unit} is INACTIVE!" || true
    return 1
  elif (( rc == 3 )) && [[ "${st}" == STATE:* ]]; then
    fail_abort "${context}: required systemd unit ${unit} is not active (${st})!" || true
    return 1
  else
    fail_abort "${context}: systemd inspection FAILED for ${unit} (${st:-rc=${rc}})!" || true
    return 2
  fi
}

capture_service_state_fail_closed() {
  local unit="$1"
  local st="" rc=0
  st="$(inspect_systemd_unit_state "${unit}")" || rc=$?

  if (( rc == 2 )) || [[ "${st}" == INSPECTION_FAILED:* ]]; then
    fail_abort "systemd inspection FAILED for ${unit}: ${st:-rc=${rc}}" || true
    return 2
  fi
  printf '%s' "${st}"
  return 0
}

check_staging_user_forbidden_groups() {
  local user="$1"
  local groups_out grp
  groups_out="$(id -nG "${user}" 2>/dev/null || printf '')"
  for grp in ${groups_out}; do
    case "${grp}" in
      sudo|adm|root|postgres|syslog|www-data|mysql)
        fail_abort "User ${user} has forbidden supplementary group membership: ${grp}"
        return 1
        ;;
    esac
  done
  return 0
}

verify_initial_install_no_collisions() {
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1
  if id "${STAGING_USER}" >/dev/null 2>&1; then
    fail_abort "Initial install refused: OS user ${STAGING_USER} already exists!"
    return 1
  fi
  if getent group "${STAGING_USER}" >/dev/null 2>&1; then
    fail_abort "Initial install refused: OS group ${STAGING_USER} already exists!"
    return 1
  fi

  local chk
  for chk in \
    "${STAGING_HOME}" \
    "${STAGING_RELEASES_DIR}" \
    "${STAGING_SNAPSHOTS_DIR}" \
    "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" \
    "${STAGING_LOG_DIR}" \
    "${LEGACY_OBSOLETE_LOG_DIR}" \
    "${PG_CLUSTER_LOG_DIR}" \
    "${STAGING_ENV_DIR}" \
    "${RUNTIME_ENV_FILE}" \
    "${ADMIN_ENV_FILE}" \
    "${IDENTITY_FILE}" \
    "${INSTALLED_CONTRACT_FILE}" \
    "${PG_CONF_DIR}" \
    "${PG_DATA_DIR}" \
    "${PROBE_PATH}" \
    "${INSTALLED_RUNNER}" \
    "${SUDOERS_PATH}" \
    "${SYSTEMD_DIR}/${PG_SLICE}" \
    "${SYSTEMD_DIR}/${RUNNER_SLICE}" \
    "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d"; do
    if [[ -e "${chk}" || -L "${chk}" ]]; then
      fail_abort "Initial install refused: pre-existing path or symlink detected at ${chk}!"
      return 1
    fi
  done

  assert_tcp_port_not_listening "5432" "Initial install refused (forbidden default PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${PG_PORT}" "Initial install refused (staging PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${APP_PORT}" "Initial install refused (staging HTTP port)" || return $?
  return 0
}

# Reconcile pre-mutation verification: validates EVERYTHING before touching disk!
RECONCILE_CREATE_SNAPSHOTS_DIR=0
RECONCILE_CREATE_PG_CLUSTER_LOG_DIR=0
verify_reconcile_prerequisites_before_mutation() {
  local rotate_passwords="${1:-0}"
  RECONCILE_CREATE_SNAPSHOTS_DIR=0
  RECONCILE_CREATE_PG_CLUSTER_LOG_DIR=0
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1

  id "${STAGING_USER}" >/dev/null 2>&1 || { fail_abort "Reconcile refused: OS user ${STAGING_USER} missing"; return 1; }
  local user_shell
  user_shell="$(getent passwd "${STAGING_USER}" 2>/dev/null | cut -d: -f7 || printf '')"
  [[ "${user_shell}" == "/usr/sbin/nologin" ]] || {
    fail_abort "Reconcile refused: ${STAGING_USER} shell is '${user_shell:-empty}', expected /usr/sbin/nologin"
    return 1
  }
  check_staging_user_forbidden_groups "${STAGING_USER}" || return 1

  if [[ -e "${LEGACY_OBSOLETE_LOG_DIR}" || -L "${LEGACY_OBSOLETE_LOG_DIR}" ]]; then
    fail_abort "Reconcile refused: obsolete log path ${LEGACY_OBSOLETE_LOG_DIR} still exists; migrate/inspect before reconcile!"
    return 1
  fi
  if [[ -e "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" || -L "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" ]]; then
    fail_abort "Reconcile refused: obsolete worker-parented snapshot path ${LEGACY_OBSOLETE_SNAPSHOTS_DIR} exists; relocate/remove before reconcile!"
    return 1
  fi

  assert_strict_app_dir "${STAGING_HOME}" "${STAGING_USER}:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_RELEASES_DIR}" "${STAGING_USER}:${STAGING_USER}" "0750" "staging_home_child" || return 1
  assert_strict_app_dir "${STAGING_LOG_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1

  if [[ -L "${STAGING_SNAPSHOTS_DIR}" ]]; then
    fail_abort "Reconcile refused: symlink forbidden at ${STAGING_SNAPSHOTS_DIR}"
    return 1
  elif [[ -e "${STAGING_SNAPSHOTS_DIR}" ]]; then
    assert_strict_app_dir "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  else
    RECONCILE_CREATE_SNAPSHOTS_DIR=1
  fi

  if [[ -L "${PG_CLUSTER_LOG_DIR}" ]]; then
    fail_abort "Reconcile refused: symlink forbidden at ${PG_CLUSTER_LOG_DIR}"
    return 1
  elif [[ -e "${PG_CLUSTER_LOG_DIR}" ]]; then
    assert_isolated_pg_cluster_log_dir "${PG_CLUSTER_LOG_DIR}" || return 1
  else
    RECONCILE_CREATE_PG_CLUSTER_LOG_DIR=1
  fi

  assert_pg_version_var_dir "${PG_VERSION_VAR_DIR}" || return 1
  assert_pg_version_etc_dir "${PG_VERSION_ETC_DIR}" || return 1
  assert_dir_owner_mode "${PG_DATA_DIR}" "postgres:postgres" "0700" || return 1
  assert_path_acl_clean "${PG_DATA_DIR}" "PG_DATA_DIR" || return 1
  assert_dir_owner_mode "${PG_CONF_DIR}" "postgres:postgres" "0755" || return 1
  assert_path_acl_clean "${PG_CONF_DIR}" "PG_CONF_DIR" || return 1

  assert_strict_priv_file "${IDENTITY_FILE}" "root:root" "0644" || return 1
  assert_managed_file_before_update "${PG_CONF_DIR}/conf.d/10-mas-v4-staging.conf" "postgres:postgres" "0640" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${PG_CONF_DIR}/pg_hba.conf" "postgres:postgres" "0640" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${SYSTEMD_DIR}/${PG_SLICE}" "root:root" "0644" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${SYSTEMD_DIR}/${RUNNER_SLICE}" "root:root" "0644" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf" "root:root" "0644" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${PROBE_PATH}" "root:root" "0755" "MAS V4 SL2E" || return 1
  assert_managed_file_before_update "${SUDOERS_PATH}" "root:root" "0440" "${PROBE_PATH}" || return 1
  if [[ -e "${INSTALLED_CONTRACT_FILE}" || -L "${INSTALLED_CONTRACT_FILE}" ]]; then
    assert_strict_priv_file "${INSTALLED_CONTRACT_FILE}" "root:root" "0644" || return 1
  fi

  if (( rotate_passwords == 0 )); then
    assert_strict_priv_file "${RUNTIME_ENV_FILE}" "root:${STAGING_USER}" "0640" || return 1
    if grep -qE '^(MAS_PG_BOOTSTRAP_PASSWORD|MAS_PG_MIGRATOR_PASSWORD|MAS_PG_MAINTENANCE_PASSWORD)=' "${RUNTIME_ENV_FILE}" 2>/dev/null; then
      fail_abort "Reconcile refused: privileged password key leaked inside ${RUNTIME_ENV_FILE}!"
      return 1
    fi
    assert_strict_priv_file "${ADMIN_ENV_FILE}" "root:root" "0600" || return 1
  else
    [[ ! -L "${RUNTIME_ENV_FILE}" ]] || { fail_abort "Symlink forbidden at ${RUNTIME_ENV_FILE}"; return 1; }
    [[ ! -L "${ADMIN_ENV_FILE}" ]] || { fail_abort "Symlink forbidden at ${ADMIN_ENV_FILE}"; return 1; }
    if [[ -e "${RUNTIME_ENV_FILE}" ]]; then
      assert_strict_priv_file "${RUNTIME_ENV_FILE}" "root:${STAGING_USER}" "0640" || return 1
    fi
    if [[ -e "${ADMIN_ENV_FILE}" ]]; then
      assert_strict_priv_file "${ADMIN_ENV_FILE}" "root:root" "0600" || return 1
    fi
  fi

  local recorded_sysid actual_pg_sysid
  recorded_sysid="$(extract_json_string_field "${IDENTITY_FILE}" "clusterSystemIdentifier")"
  actual_pg_sysid="$(extract_pg_controldata_sysid "${PG_DATA_DIR}")"
  if [[ -z "${recorded_sysid}" || "${recorded_sysid}" != "${actual_pg_sysid}" ]]; then
    fail_abort "Reconcile refused: clusterSystemIdentifier mismatch (${recorded_sysid:-none} != ${actual_pg_sysid:-none})!"
    return 1
  fi
  return 0
}

# ==============================================================================
# v2.4.0 — REQUIRED COMMANDS, SCRAM BOOTSTRAP LIFECYCLE, & RESUME-INITIAL AUDIT
# ==============================================================================
# v2.5.2 E02 — Validates canonical PostgreSQL 16 psql client (/usr/lib/postgresql/16/bin/psql)
# Never relaxes symlink security; avoids Debian/Ubuntu /usr/bin/psql -> pg_wrapper symlink trap.
verify_canonical_pg16_psql_client() {
  local psql_bin="${1:-${PSQL_BIN}}"
  local check_pg_user="${2:-1}"

  if [[ -z "${psql_bin}" || "${psql_bin}" != /* ]]; then
    fail_abort "Canonical PostgreSQL 16 psql path must be absolute: '${psql_bin}'"
    return 1
  fi
  if [[ -L "${psql_bin}" ]]; then
    fail_abort "Refusing symbolic-link psql executable (expected canonical PostgreSQL 16 client, not wrapper symlink): ${psql_bin}"
    return 1
  fi
  if [[ ! -f "${psql_bin}" || ! -x "${psql_bin}" ]]; then
    fail_abort "Missing or non-executable canonical PostgreSQL 16 psql client: ${psql_bin}"
    return 1
  fi

  local psql_dir=""
  psql_dir="$(dirname "${psql_bin}")"
  assert_os_root_parent_dir "${psql_dir}" "0755" || {
    fail_abort "Untrusted parent chain for canonical PostgreSQL 16 psql client: ${psql_dir}"
    return 1
  }
  assert_file_owner_mode "${psql_bin}" "root:root" "0755" || {
    fail_abort "Unsafe owner or permissions on canonical PostgreSQL 16 psql client (expected root:root 0755): ${psql_bin}"
    return 1
  }
  assert_path_acl_clean "${psql_bin}" "canonical PG16 psql client ${psql_bin}" || return 1

  local ver_out="" ver_rc=0
  ver_out="$("${psql_bin}" --version 2>&1)" || ver_rc=$?
  ver_out="${ver_out//$'\r'/}"
  if (( ver_rc != 0 )) || [[ ! "${ver_out}" =~ ^psql\ \(PostgreSQL\)\ 16(\.|$|[[:space:]]) ]]; then
    fail_abort "Canonical psql client failed PostgreSQL major version 16 verification (${psql_bin}, rc=${ver_rc}, out='${ver_out}')"
    return 1
  fi

  if (( check_pg_user == 1 )); then
    local caller_uid=""
    caller_uid="$(id -u 2>/dev/null || printf '')"
    if [[ "${caller_uid}" == "0" ]]; then
      local pg_ver_out="" pg_ver_rc=0
      pg_ver_out="$(su -s /bin/sh postgres -c "'${psql_bin}' --version" 2>&1)" || pg_ver_rc=$?
      pg_ver_out="${pg_ver_out//$'\r'/}"
      if (( pg_ver_rc != 0 )) || [[ ! "${pg_ver_out}" =~ ^psql\ \(PostgreSQL\)\ 16(\.|$|[[:space:]]) ]]; then
        fail_abort "Canonical PostgreSQL 16 psql client failed execution check under postgres OS account (${psql_bin}, rc=${pg_ver_rc}, out='${pg_ver_out}')"
        return 1
      fi
    fi
  fi

  printf '%s (%s)' "${psql_bin}" "${ver_out}"
  return 0
}

# v2.5.2 E01 — Fail-closed staging disk usage measurement (never masks du failure behind awk sum+0)
measure_staging_disk_usage_mib() {
  local dir du_out="" du_rc=0 mib_val="" total=0
  if (( $# == 0 )); then
    fail_abort "Disk usage inspection failed: no staging directories provided"
    return 1
  fi
  for dir in "$@"; do
    if [[ ! -d "${dir}" || -L "${dir}" ]]; then
      fail_abort "Disk usage inspection failed: missing or symlinked directory '${dir}'"
      return 1
    fi
    du_rc=0
    du_out="$(du -sm "${dir}" 2>&1)" || du_rc=$?
    if (( du_rc != 0 )); then
      fail_abort "Disk usage inspection failed: du -sm exited ${du_rc} for '${dir}'"
      return 1
    fi
    du_out="${du_out//$'\r'/}"
    mib_val="$(awk 'NF>=1 { c++; v=$1 } END { if (c == 1) print v; else print "INVALID:" c }' <<< "${du_out}")" || {
      fail_abort "Disk usage inspection failed: parser error on '${dir}'"
      return 1
    }
    if [[ ! "${mib_val}" =~ ^[0-9]+$ ]]; then
      fail_abort "Disk usage inspection failed: malformed du -sm output for '${dir}': '${du_out}'"
      return 1
    fi
    total=$(( total + 10#${mib_val} ))
  done
  printf '%d' "${total}"
  return 0
}

verify_required_stage03_commands() {
  local require_sbin_in_path="${1:-1}"
  local req_cmd
  for req_cmd in openssl pg_createcluster pg_lsclusters createdb systemctl ss df du su sudo id getent install mktemp stat readlink awk ps env sed rmdir; do
    if ! command -v "${req_cmd}" >/dev/null 2>&1; then
      fail_abort "Required Stage 03 system command missing from PATH: ${req_cmd}"
      return 1
    fi
  done
  for req_cmd in visudo useradd; do
    if command -v "${req_cmd}" >/dev/null 2>&1; then
      continue
    fi
    if (( require_sbin_in_path == 0 )) && [[ -x "/usr/sbin/${req_cmd}" || -x "/sbin/${req_cmd}" ]]; then
      continue
    fi
    fail_abort "Required Stage 03 administrative command unavailable: ${req_cmd}"
    return 1
  done
  if [[ ! -x "${PG_POSTGRES_BIN}" || -L "${PG_POSTGRES_BIN}" ]]; then
    fail_abort "Missing or symlinked postgres binary: ${PG_POSTGRES_BIN}"
    return 1
  fi
  if [[ ! -x "${PG_CONTROLDATA_BIN}" || -L "${PG_CONTROLDATA_BIN}" ]]; then
    fail_abort "Missing or symlinked pg_controldata binary: ${PG_CONTROLDATA_BIN}"
    return 1
  fi
  if [[ ! -x "${PG_CREATEDB_BIN}" || -L "${PG_CREATEDB_BIN}" ]]; then
    fail_abort "Missing or symlinked createdb binary: ${PG_CREATEDB_BIN}"
    return 1
  fi
  if [[ ! -x "${PG_INITDB_BIN}" || -L "${PG_INITDB_BIN}" ]]; then
    fail_abort "Missing or symlinked initdb binary: ${PG_INITDB_BIN}"
    return 1
  fi
  verify_canonical_pg16_psql_client "${PSQL_BIN}" 1 >/dev/null || return 1
  return 0
}

# F03 — Read-only verification of PG16 initdb binary & supported bootstrap options.
# Honestly notes that actual pg_createcluster -> initdb package handoff cannot be proven without live --execute.
verify_pg_bootstrap_capabilities() {
  if [[ ! -x "${PG_INITDB_BIN}" || -L "${PG_INITDB_BIN}" ]]; then
    fail_abort "Missing or symlinked PostgreSQL 16 initdb binary: ${PG_INITDB_BIN}"
    return 1
  fi
  if ! command -v pg_createcluster >/dev/null 2>&1; then
    fail_abort "Missing pg_createcluster wrapper in PATH"
    return 1
  fi
  local help_out="" help_rc=0
  help_out="$("${PG_INITDB_BIN}" --help 2>&1)" || help_rc=$?
  if (( help_rc != 0 )); then
    fail_abort "PostgreSQL 16 initdb --help failed (exit=${help_rc})"
    return 1
  fi
  local opt
  for opt in --pwfile --auth-local --auth-host; do
    if [[ "${help_out}" != *"${opt}"* ]]; then
      fail_abort "PostgreSQL 16 initdb --help missing required SCRAM bootstrap option: ${opt}"
      return 1
    fi
  done
  printf 'initdb=%s (--pwfile,--auth-local,--auth-host verified); pg_createcluster=present (live package handoff unverified until --execute)' "${PG_INITDB_BIN}"
  return 0
}

# F03 — Read-only verification of required administrative & service identities (root, postgres, syslog)
verify_required_admin_and_service_identities() {
  local root_pw root_grp pg_pw pg_grp sys_grp
  root_pw="$(getent passwd root 2>/dev/null || printf '')"
  root_grp="$(getent group root 2>/dev/null || printf '')"
  [[ -n "${root_pw}" && "$(cut -d: -f3 <<< "${root_pw}")" == "0" ]] || {
    fail_abort "Required administrative identity 'root' (uid=0) unavailable via getent passwd"
    return 1
  }
  [[ -n "${root_grp}" && "$(cut -d: -f3 <<< "${root_grp}")" == "0" ]] || {
    fail_abort "Required administrative group 'root' (gid=0) unavailable via getent group"
    return 1
  }
  pg_pw="$(getent passwd postgres 2>/dev/null || printf '')"
  pg_grp="$(getent group postgres 2>/dev/null || printf '')"
  [[ -n "${pg_pw}" && "$(cut -d: -f3 <<< "${pg_pw}")" =~ ^[0-9]+$ ]] || {
    fail_abort "Required PostgreSQL service user 'postgres' unavailable via getent passwd"
    return 1
  }
  [[ -n "${pg_grp}" && "$(cut -d: -f3 <<< "${pg_grp}")" =~ ^[0-9]+$ ]] || {
    fail_abort "Required PostgreSQL service group 'postgres' unavailable via getent group"
    return 1
  }
  sys_grp="$(getent group syslog 2>/dev/null || printf '')"
  [[ -n "${sys_grp}" && "$(cut -d: -f3 <<< "${sys_grp}")" =~ ^[0-9]+$ ]] || {
    fail_abort "Required system log group 'syslog' unavailable via getent group"
    return 1
  }
  check_group_excludes_staging_user "postgres" || return 1
  check_group_excludes_staging_user "syslog" || return 1
  return 0
}

generate_initial_staging_credentials() {
  if (( INITIAL_CREDS_GENERATED == 1 )); then
    fail_abort "Refusing duplicate initial credential generation (prevents initialized vs persisted password drift)"
    return 1
  fi
  PG_BOOT_PW="$(openssl rand -hex 24)"
  PG_MIG_PW="$(openssl rand -hex 24)"
  PG_RUN_PW="$(openssl rand -hex 24)"
  PG_MAINT_PW="$(openssl rand -hex 24)"
  APP_COOKIE_SECRET="$(openssl rand -hex 32)"
  [[ "${PG_BOOT_PW}" =~ ^[0-9a-f]{48}$ ]] || { fail_abort "Generated PG_BOOT_PW failed 48-hex validation"; return 1; }
  [[ "${PG_MIG_PW}" =~ ^[0-9a-f]{48}$ ]] || { fail_abort "Generated PG_MIG_PW failed 48-hex validation"; return 1; }
  [[ "${PG_RUN_PW}" =~ ^[0-9a-f]{48}$ ]] || { fail_abort "Generated PG_RUN_PW failed 48-hex validation"; return 1; }
  [[ "${PG_MAINT_PW}" =~ ^[0-9a-f]{48}$ ]] || { fail_abort "Generated PG_MAINT_PW failed 48-hex validation"; return 1; }
  [[ "${APP_COOKIE_SECRET}" =~ ^[0-9a-f]{64}$ ]] || { fail_abort "Generated APP_COOKIE_SECRET failed 64-hex validation"; return 1; }
  INITIAL_CREDS_GENERATED=1
  return 0
}

# Prepares a short-lived bootstrap --pwfile under root-controlled /run (NEVER /tmp or worker paths!)
# Owned root:postgres (dir 0750, file 0440): readable ONLY by root and postgres (initdb user).
prepare_bootstrap_pwfile() {
  local secret_pw="${1:-}"
  [[ "${secret_pw}" =~ ^[0-9a-f]{48}$ ]] || { fail_abort "Refusing prepare_bootstrap_pwfile with invalid/empty secret"; return 1; }
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1
  assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || return 1
  check_group_excludes_staging_user "postgres" || return 1

  local old_umask
  old_umask="$(umask)"
  umask 0177
  TEMP_BOOT_DIR="$(mktemp -d "${RUN_RUNTIME_DIR}/mas-v4-sl2e-pgboot.XXXXXX")" || { umask "${old_umask}"; fail_abort "mktemp failed under ${RUN_RUNTIME_DIR}"; return 1; }
  chown root:postgres "${TEMP_BOOT_DIR}"
  chmod 0750 "${TEMP_BOOT_DIR}"

  TEMP_BOOT_PW_FILE="${TEMP_BOOT_DIR}/bootstrap.pw"
  [[ ! -e "${TEMP_BOOT_PW_FILE}" && ! -L "${TEMP_BOOT_PW_FILE}" ]] || { umask "${old_umask}"; cleanup_bootstrap_pwfile; fail_abort "Unexpected pre-existing bootstrap pwfile"; return 1; }
  # Use Bash builtin printf (NOT external /bin/echo) so plaintext secret NEVER appears in process argv
  printf '%s\n' "${secret_pw}" > "${TEMP_BOOT_PW_FILE}"
  chown root:postgres "${TEMP_BOOT_PW_FILE}"
  chmod 0440 "${TEMP_BOOT_PW_FILE}"
  umask "${old_umask}"

  assert_dir_owner_mode "${TEMP_BOOT_DIR}" "root:postgres" "0750" || { cleanup_bootstrap_pwfile; return 1; }
  assert_path_acl_clean "${TEMP_BOOT_DIR}" "bootstrap pwfile dir" || { cleanup_bootstrap_pwfile; return 1; }
  assert_file_owner_mode "${TEMP_BOOT_PW_FILE}" "root:postgres" "0440" || { cleanup_bootstrap_pwfile; return 1; }
  assert_path_acl_clean "${TEMP_BOOT_PW_FILE}" "bootstrap pwfile" || { cleanup_bootstrap_pwfile; return 1; }
  [[ -s "${TEMP_BOOT_PW_FILE}" ]] || { cleanup_bootstrap_pwfile; fail_abort "Bootstrap pwfile unexpectedly empty"; return 1; }
  return 0
}

assert_cluster_not_prematurely_started() {
  assert_systemd_unit_inactive "${PG_SERVICE_UNIT}" "Premature startup check (before HBA/loopback/cgroup configuration)" || return $?
  assert_tcp_port_not_listening "${PG_PORT}" "Premature startup check (before HBA/loopback/cgroup configuration)" || return $?
  return 0
}

bootstrap_isolated_pg16_cluster() {
  (( INITIAL_CREDS_GENERATED == 1 )) && [[ "${PG_BOOT_PW}" =~ ^[0-9a-f]{48}$ ]] || {
    fail_abort "Bootstrap credentials MUST be generated before pg_createcluster"
    return 1
  }
  prepare_bootstrap_pwfile "${PG_BOOT_PW}" || return 1

  local pg_rc=0
  pg_createcluster "${PG_VERSION}" "${PG_CLUSTER_NAME}" \
    --datadir="${PG_DATA_DIR}" \
    --port="${PG_PORT}" \
    --logfile="${PG_CLUSTER_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" \
    --start-conf=manual \
    --locale=C.UTF-8 \
    --encoding=UTF8 \
    -- --auth-local=scram-sha-256 --auth-host=scram-sha-256 --pwfile="${TEMP_BOOT_PW_FILE}" || pg_rc=$?

  # Clean up short-lived bootstrap password transport IMMEDIATELY on both success and failure
  cleanup_bootstrap_pwfile

  if (( pg_rc != 0 )); then
    fail_abort "pg_createcluster / initdb SCRAM bootstrap failed with exit=${pg_rc} (ephemeral pwfile cleaned)" || true
    return "${pg_rc}"
  fi

  assert_cluster_not_prematurely_started || return 1
  assert_pg_version_var_dir "${PG_VERSION_VAR_DIR}" || return 1
  assert_pg_version_etc_dir "${PG_VERSION_ETC_DIR}" || return 1
  assert_dir_owner_mode "${PG_DATA_DIR}" "postgres:postgres" "0700" || return 1
  assert_path_acl_clean "${PG_DATA_DIR}" "PG_DATA_DIR" || return 1
  assert_dir_owner_mode "${PG_CONF_DIR}" "postgres:postgres" "0755" || return 1
  assert_path_acl_clean "${PG_CONF_DIR}" "PG_CONF_DIR" || return 1
  assert_isolated_pg_cluster_log_dir "${PG_CLUSTER_LOG_DIR}" || return 1
  return 0
}

# Verifies live TCP 127.0.0.1:55432 SCRAM-SHA-256 authentication directly against the persisted
# root-only admin env file using a short-lived root:root 0600 PGPASSFILE under /run (zero argv/env secret).
verify_live_scram_tcp_auth() {
  local admin_env="${1:-${ADMIN_ENV_FILE}}"
  local psql_cmd="${2:-${PSQL_BIN}}"
  verify_canonical_pg16_psql_client "${psql_cmd}" 0 >/dev/null || return 1
  assert_strict_priv_file "${admin_env}" "root:root" "0600" || return 1
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" "${KEEP_PENDING_RECOVERY_ON_EXIT}" || return 1
  assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || return 1

  local stored_pw=""
  stored_pw="$(awk -F= '/^MAS_PG_BOOTSTRAP_PASSWORD=/{if(v=="") v=$2} END{print v}' "${admin_env}")" || {
    fail_abort "Failed reading MAS_PG_BOOTSTRAP_PASSWORD from ${admin_env}"
    return 1
  }
  stored_pw="${stored_pw//$'\r'/}"
  [[ "${stored_pw}" =~ ^[0-9a-f]{48}$ ]] || {
    fail_abort "Persisted MAS_PG_BOOTSTRAP_PASSWORD missing or invalid in ${admin_env}"
    return 1
  }

  local old_umask
  old_umask="$(umask)" || { fail_abort "Failed reading umask for pgpass verification"; return 1; }
  umask 0177 || { fail_abort "Failed setting umask 0177 for pgpass verification"; return 1; }
  TEMP_PGPASS_DIR="$(mktemp -d "${RUN_RUNTIME_DIR}/mas-v4-sl2e-pgpass.XXXXXX")" || { umask "${old_umask}" || true; fail_abort "mktemp failed for pgpass verification"; return 1; }
  chown root:root "${TEMP_PGPASS_DIR}" || { cleanup_pgpass_file; umask "${old_umask}" || true; fail_abort "chown failed on pgpass dir"; return 1; }
  chmod 0700 "${TEMP_PGPASS_DIR}" || { cleanup_pgpass_file; umask "${old_umask}" || true; fail_abort "chmod 0700 failed on pgpass dir"; return 1; }
  TEMP_PGPASS_FILE="${TEMP_PGPASS_DIR}/pgpass"
  printf '127.0.0.1:%s:postgres:postgres:%s\n' "${PG_PORT}" "${stored_pw}" > "${TEMP_PGPASS_FILE}" || { cleanup_pgpass_file; umask "${old_umask}" || true; fail_abort "Failed writing pgpass file"; return 1; }
  chown root:root "${TEMP_PGPASS_FILE}" || { cleanup_pgpass_file; umask "${old_umask}" || true; fail_abort "chown failed on pgpass file"; return 1; }
  chmod 0600 "${TEMP_PGPASS_FILE}" || { cleanup_pgpass_file; umask "${old_umask}" || true; fail_abort "chmod 0600 failed on pgpass file"; return 1; }
  umask "${old_umask}" || true

  assert_dir_owner_mode "${TEMP_PGPASS_DIR}" "root:root" "0700" || { cleanup_pgpass_file; return 1; }
  assert_file_owner_mode "${TEMP_PGPASS_FILE}" "root:root" "0600" || { cleanup_pgpass_file; return 1; }

  local auth_out="" auth_rc=0
  auth_out="$(env -u PGPASSWORD PGPASSFILE="${TEMP_PGPASS_FILE}" "${psql_cmd}" -X -w -t -A -h 127.0.0.1 -p "${PG_PORT}" -U postgres -d postgres -c "SELECT current_user || '|' || current_setting('password_encryption');" 2>/dev/null)" || auth_rc=$?
  cleanup_pgpass_file

  auth_out="${auth_out//$'\r'/}"
  if (( auth_rc != 0 )) || [[ "${auth_out}" != "postgres|scram-sha-256" ]]; then
    fail_abort "Live TCP SCRAM-SHA-256 auth verification failed against persisted ${admin_env} (rc=${auth_rc}, out='${auth_out}')"
    return 1
  fi
  return 0
}

validate_live_probe_json() {
  local probe_json="$1"
  local expected_sysid="$2"
  local node_bin="${3:-${NODE_SYMLINK}/bin/node}"
  [[ -n "${probe_json}" ]] || { fail_abort "Empty JSON output from live cluster probe"; return 1; }
  "${node_bin}" -e '
const [raw, expSysId, expPortStr, expCluster] = process.argv.slice(1);
const expPort = Number.parseInt(expPortStr, 10);
const d = JSON.parse(raw);
if (d.provider !== "NATIVE_PG16_STAGING") throw new Error("Bad provider: " + d.provider);
if (d.clusterName !== expCluster) throw new Error("Bad clusterName: " + d.clusterName);
if (d.serviceActive !== true) throw new Error("Probe reports serviceActive=" + d.serviceActive);
if (d.serviceUser !== "postgres") throw new Error("Bad serviceUser: " + d.serviceUser);
if (d.liveListenAddresses !== "127.0.0.1") throw new Error("Bad liveListenAddresses: " + d.liveListenAddresses);
if (d.livePort !== expPort) throw new Error("Bad livePort: " + d.livePort);
if (d.probeInetServerPort !== null) throw new Error("Expected Unix socket probeInetServerPort=null, got: " + d.probeInetServerPort);
if (d.liveSystemIdentifier !== expSysId) throw new Error("liveSystemIdentifier mismatch");
if (d.rootIdentityClusterSysId !== expSysId) throw new Error("rootIdentityClusterSysId mismatch");
if (!Array.isArray(d.actualListeners) || d.actualListeners.length === 0) throw new Error("Missing actualListeners");
for (const l of d.actualListeners) {
  if (l.localAddress !== "127.0.0.1" && l.localAddress !== "::1") {
    throw new Error("Forbidden non-loopback listener detected: " + l.localAddress);
  }
}
if (!d.actualListeners.some((l) => l.localAddress === "127.0.0.1" && l.port === expPort)) {
  throw new Error("Expected 127.0.0.1:" + expPort + " listener missing");
}
' "${probe_json}" "${expected_sysid}" "${PG_PORT}" "${PG_VERSION}/${PG_CLUSTER_NAME}" || {
    fail_abort "Live cluster probe JSON contract validation failed"
    return 1
  }
  return 0
}

assert_dir_strictly_empty() {
  local dir_path="$1"
  local label="${2:-${dir_path}}"
  [[ ! -L "${dir_path}" && -d "${dir_path}" ]] || { fail_abort "Missing or invalid directory for emptiness check: ${label} (${dir_path})"; return 1; }
  local entry
  shopt -s nullglob dotglob
  for entry in "${dir_path}"/*; do
    shopt -u nullglob dotglob
    fail_abort "Unexpected pre-existing entry inside ${label} (${dir_path}): ${entry}"
    return 1
  done
  shopt -u nullglob dotglob
  return 0
}

# Explicitly validates contents of STAGING_HOME during resume-initial:
# Permits ONLY the verified 'releases' dir plus optional Ubuntu /etc/skel regular files
# (.bashrc, .profile, .bash_logout) owned by masv4-staging:masv4-staging, non-group/world-writable, ACL-clean.
assert_staging_home_resume_contents() {
  local home_dir="${1:-${STAGING_HOME}}"
  [[ ! -L "${home_dir}" && -d "${home_dir}" ]] || { fail_abort "Invalid staging home for resume-initial content check: ${home_dir}"; return 1; }
  local entry base owner mode sz
  shopt -s nullglob dotglob
  for entry in "${home_dir}"/*; do
    base="$(basename "${entry}")"
    if [[ -L "${entry}" ]]; then
      shopt -u nullglob dotglob
      fail_abort "Symlink forbidden inside staging home during resume-initial: ${entry}"
      return 1
    fi
    if [[ "${base}" == "releases" ]]; then
      [[ -d "${entry}" ]] || { shopt -u nullglob dotglob; fail_abort "Non-directory 'releases' inside ${home_dir}"; return 1; }
      continue
    fi
    case "${base}" in
      .bashrc|.profile|.bash_logout)
        if [[ ! -f "${entry}" ]]; then
          shopt -u nullglob dotglob
          fail_abort "Expected regular skel file at ${entry}, found non-file"
          return 1
        fi
        owner="$(stat -c '%U:%G' "${entry}" 2>/dev/null || printf 'unknown:unknown')"
        mode="$(normalize_octal_mode "$(stat -c '%a' "${entry}" 2>/dev/null || printf '')")"
        sz="$(stat -c '%s' "${entry}" 2>/dev/null || printf '999999')"
        if [[ "${owner}" != "${STAGING_USER}:${STAGING_USER}" ]]; then
          shopt -u nullglob dotglob
          fail_abort "Unexpected owner on skel file ${entry}: actual=${owner}"
          return 1
        fi
        if ! mode_in_csv "${mode}" "0644,0640,0600"; then
          shopt -u nullglob dotglob
          fail_abort "Unsafe mode on skel file ${entry}: actual=${mode}"
          return 1
        fi
        if [[ ! "${sz}" =~ ^[0-9]+$ ]] || (( sz > 16384 )); then
          shopt -u nullglob dotglob
          fail_abort "Oversized or invalid skel file ${entry}: ${sz} B"
          return 1
        fi
        assert_path_acl_clean "${entry}" "home skel file ${entry}" || { shopt -u nullglob dotglob; return 1; }
        ;;
      *)
        shopt -u nullglob dotglob
        fail_abort "Unexpected foreign file/directory inside ${home_dir} during resume-initial: ${entry}"
        return 1
        ;;
    esac
  done
  shopt -u nullglob dotglob
  return 0
}

check_no_registered_staging_cluster() {
  command -v pg_lsclusters >/dev/null 2>&1 || { fail_abort "Resume-initial refused: required command pg_lsclusters missing from PATH"; return 1; }
  local ls_out=""
  if ! ls_out="$(pg_lsclusters -h 2>&1)"; then
    fail_abort "Resume-initial refused: pg_lsclusters -h failed (${ls_out})"
    return 1
  fi
  local ver cname cport rest
  while read -r ver cname cport rest; do
    [[ -n "${ver}" ]] || continue
    if [[ "${ver}" == "${PG_VERSION}" && "${cname}" == "${PG_CLUSTER_NAME}" ]]; then
      fail_abort "Resume-initial refused: PostgreSQL cluster ${ver}/${cname} is ALREADY registered in pg_lsclusters (requires separately reviewed recovery)!"
      return 1
    fi
    if [[ "${cport}" == "${PG_PORT}" ]]; then
      fail_abort "Resume-initial refused: another PostgreSQL cluster (${ver}/${cname}) is registered on port ${PG_PORT}!"
      return 1
    fi
    if [[ "${ver}" == "${PG_VERSION}" && "${cname}" == "main" ]]; then
      fail_abort "SL2E-R01 violation: forbidden default cluster ${ver}/main is registered!"
      return 1
    fi
  done <<< "${ls_out}"
  return 0
}

# F01 — Fail-closed process inspection via full process inventory (ps -e -o uid=,pid=):
#   Distinguishes:
#     rc=0 : Successful inspection with >= 1 valid process row and ZERO matching staging UID processes
#     rc=1 : Successful inspection WITH matching staging UID processes (blocks provisioning)
#     rc=2 : Failed or malformed process inspection (missing ps, nonzero exit, empty/malformed output -> blocks provisioning)
check_no_running_staging_procs() {
  local target_uid="${1:-}"
  if [[ -z "${target_uid}" ]]; then
    local pwd_line=""
    pwd_line="$(getent passwd "${STAGING_USER}" 2>/dev/null || printf '')"
    target_uid="$(cut -d: -f3 <<< "${pwd_line}")"
  fi
  if [[ ! "${target_uid}" =~ ^[0-9]+$ ]]; then
    fail_abort "Process inspection failed: unable to resolve numeric UID for ${STAGING_USER} (got '${target_uid}')" || true
    return 2
  fi
  if ! command -v ps >/dev/null 2>&1; then
    fail_abort "Process inspection failed: required command 'ps' missing from PATH" || true
    return 2
  fi

  local ps_out="" ps_rc=0
  ps_out="$(ps -e -o uid=,pid= 2>&1)" || ps_rc=$?

  if (( ps_rc != 0 )); then
    local brief="${ps_out//$'\r'/}"
    brief="${brief//$'\n'/ }"
    fail_abort "Process inspection failed (ps -e -o uid=,pid= exit=${ps_rc}): ${brief:0:160}" || true
    return 2
  fi

  local line trimmed row_uid row_pid valid_rows=0 matched_pids=""
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line//$'\r'/}"
    trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -z "${trimmed}" ]] && continue
    if [[ ! "${trimmed}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
      fail_abort "Process inspection failed: malformed ps -e -o uid=,pid= line: '${trimmed}'" || true
      return 2
    fi
    row_uid="${BASH_REMATCH[1]}"
    row_pid="${BASH_REMATCH[2]}"
    valid_rows=$(( valid_rows + 1 ))
    if [[ "${row_uid}" == "${target_uid}" ]]; then
      matched_pids="${matched_pids:+${matched_pids},}${row_pid}"
    fi
  done <<< "${ps_out}"

  if (( valid_rows == 0 )); then
    fail_abort "Process inspection failed: ps -e -o uid=,pid= returned empty process inventory" || true
    return 2
  fi
  if [[ -n "${matched_pids}" ]]; then
    fail_abort "Resume-initial refused: running processes detected under ${STAGING_USER} (uid=${target_uid}, pids=${matched_pids})" || true
    return 1
  fi
  return 0
}

# Narrowly scoped pre-mutation validator for --install-mode resume-initial:
# Accepts ONLY the verified partial state left after Stage 03 account + dir creation
# BEFORE PostgreSQL cluster initialization. Rejects ANY unexpected state before mutation.
verify_resume_initial_prerequisites() {
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1

  # 1. Exact staging user & group identity (non-login shell, exact home, primary-group-only, 0 running procs)
  id "${STAGING_USER}" >/dev/null 2>&1 || { fail_abort "Resume-initial refused: expected OS user ${STAGING_USER} does not exist (use --install-mode initial)"; return 1; }
  local grp_entry pwd_entry user_uid user_gid user_home user_shell grp_gid user_groups
  grp_entry="$(getent group "${STAGING_USER}" 2>/dev/null || printf '')"
  [[ -n "${grp_entry}" ]] || { fail_abort "Resume-initial refused: OS group ${STAGING_USER} missing"; return 1; }
  pwd_entry="$(getent passwd "${STAGING_USER}" 2>/dev/null || printf '')"
  [[ -n "${pwd_entry}" ]] || { fail_abort "Resume-initial refused: passwd entry for ${STAGING_USER} missing"; return 1; }

  grp_gid="$(cut -d: -f3 <<< "${grp_entry}")"
  user_uid="$(cut -d: -f3 <<< "${pwd_entry}")"
  user_gid="$(cut -d: -f4 <<< "${pwd_entry}")"
  user_home="$(cut -d: -f6 <<< "${pwd_entry}")"
  user_shell="$(cut -d: -f7 <<< "${pwd_entry}")"

  [[ "${user_uid}" =~ ^[0-9]+$ && "${user_gid}" =~ ^[0-9]+$ && "${user_gid}" == "${grp_gid}" ]] || {
    fail_abort "Resume-initial refused: UID/GID mismatch for ${STAGING_USER} (uid=${user_uid}, gid=${user_gid}, grp_gid=${grp_gid})"
    return 1
  }
  [[ "${user_home}" == "${STAGING_HOME}" ]] || {
    fail_abort "Resume-initial refused: ${STAGING_USER} home is '${user_home}', expected '${STAGING_HOME}'"
    return 1
  }
  [[ "${user_shell}" == "/usr/sbin/nologin" ]] || {
    fail_abort "Resume-initial refused: ${STAGING_USER} shell is '${user_shell}', expected '/usr/sbin/nologin'"
    return 1
  }
  check_staging_user_forbidden_groups "${STAGING_USER}" || return 1
  user_groups="$(id -nG "${STAGING_USER}" 2>/dev/null || printf '')"
  if [[ "${user_groups}" != "${STAGING_USER}" ]]; then
    fail_abort "Resume-initial refused: ${STAGING_USER} has unexpected supplementary groups: '${user_groups}' (expected strictly '${STAGING_USER}')"
    return 1
  fi
  check_group_excludes_staging_user "postgres" || return 1
  check_group_excludes_staging_user "syslog" || return 1
  check_no_running_staging_procs "${user_uid}" || return $?

  # 2. No unexpected staging service or slice activity (distinguishes INACTIVE from failed systemd inspection)
  local svc_chk
  for svc_chk in "${PG_SERVICE_UNIT}" "${PG_SLICE}" "${RUNNER_SLICE}"; do
    assert_systemd_unit_inactive "${svc_chk}" "Resume-initial staging unit check" || return $?
  done

  # 3. Exact verification of all 7 pre-created directories (owners, modes, ACLs, parent chains, no symlinks)
  local pdir_st=""
  pdir_st="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 0)" || return 1
  [[ "${pdir_st}" == "EXISTS_VERIFIED" ]] || {
    fail_abort "Resume-initial refused: expected pre-existing verified ${PROBE_DIR}, got ${pdir_st}"
    return 1
  }
  assert_strict_app_dir "${STAGING_HOME}" "${STAGING_USER}:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_RELEASES_DIR}" "${STAGING_USER}:${STAGING_USER}" "0750" "staging_home_child" || return 1
  assert_strict_app_dir "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_LOG_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_isolated_pg_cluster_log_dir "${PG_CLUSTER_LOG_DIR}" || return 1
  assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1

  # 4. Strict directory content audit (zero foreign files; only allowlisted skel files in STAGING_HOME)
  assert_staging_home_resume_contents "${STAGING_HOME}" || return 1
  assert_dir_strictly_empty "${STAGING_RELEASES_DIR}" "STAGING_RELEASES_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_SNAPSHOTS_DIR}" "STAGING_SNAPSHOTS_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_LOG_DIR}" "STAGING_LOG_DIR" || return 1
  assert_dir_strictly_empty "${PG_CLUSTER_LOG_DIR}" "PG_CLUSTER_LOG_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_ENV_DIR}" "STAGING_ENV_DIR" || return 1

  # 5. Zero registered PostgreSQL cluster & zero partial PG/systemd/credential/probe/obsolete artifacts
  check_no_registered_staging_cluster || return 1
  local absent_chk
  for absent_chk in \
    "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" \
    "${LEGACY_OBSOLETE_LOG_DIR}" \
    "${INSTALLED_CONTRACT_FILE}" \
    "${RUNTIME_ENV_FILE}" \
    "${ADMIN_ENV_FILE}" \
    "${IDENTITY_FILE}" \
    "${PG_MAIN_FORBIDDEN_DIR}" \
    "${PG_CONF_DIR}" \
    "${PG_CONF_DIR}/postgresql.conf" \
    "${PG_CONF_DIR}/pg_hba.conf" \
    "${PG_DATA_DIR}" \
    "${PG_DATA_DIR}/PG_VERSION" \
    "${PG_DATA_DIR}/global/pg_control" \
    "${PG_CLUSTER_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" \
    "${PG_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" \
    "${SYSTEMD_DIR}/${PG_SLICE}" \
    "${SYSTEMD_DIR}/${RUNNER_SLICE}" \
    "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d" \
    "${PROBE_PATH}" \
    "${INSTALLED_RUNNER}" \
    "${SUDOERS_PATH}"; do
    if [[ -e "${absent_chk}" || -L "${absent_chk}" ]]; then
      fail_abort "Resume-initial refused: unexpected pre-existing artifact or partial DB state at ${absent_chk} (requires separate review)!"
      return 1
    fi
  done

  # 6. Zero conflicting listeners on ports 5432, 55432, or 3310 (fail-closed on ss inspection failure)
  assert_tcp_port_not_listening "5432" "Resume-initial refused (forbidden default PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${PG_PORT}" "Resume-initial refused (staging PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${APP_PORT}" "Resume-initial refused (staging HTTP port)" || return $?

  # 7. Adequate root disk headroom & essential school services check (distinguishes INACTIVE from failed systemd inspection)
  local free_gib
  free_gib=$(( $(df -Pk / | awk 'NR==2 {print $4}') / 1024 / 1024 ))
  (( free_gib >= ROOT_FREE_MIN_GIB )) || {
    fail_abort "Resume-initial refused: insufficient root disk headroom (${free_gib} GiB < ${ROOT_FREE_MIN_GIB} GiB)"
    return 1
  }
  local crit_svc
  for crit_svc in apache2.service mariadb.service ssh.service; do
    assert_systemd_unit_active "${crit_svc}" "Resume-initial essential host service check" || return $?
  done
  return 0
}


# ==============================================================================
# v2.5.0 — P02 POST-BOOTSTRAP RECOVERY, P03 CLIENT-SIDE SCRAM VERIFIER, &
#          REMAINING EXECUTION LIFECYCLE CLOSURE HELPERS
# ==============================================================================
check_no_running_uid_procs() {
  local target_uid="$1"
  local label="${2:-uid=${target_uid}}"
  if [[ ! "${target_uid}" =~ ^[0-9]+$ ]]; then
    fail_abort "Process inspection failed: non-numeric UID for ${label} ('${target_uid}')" || true
    return 2
  fi
  if ! command -v ps >/dev/null 2>&1; then
    fail_abort "Process inspection failed: required command 'ps' missing from PATH" || true
    return 2
  fi
  local ps_out="" ps_rc=0
  ps_out="$(ps -e -o uid=,pid= 2>&1)" || ps_rc=$?
  if (( ps_rc != 0 )); then
    local brief="${ps_out//$'\r'/}"
    brief="${brief//$'\n'/ }"
    fail_abort "Process inspection failed (ps -e -o uid=,pid= exit=${ps_rc}): ${brief:0:160}" || true
    return 2
  fi
  local line trimmed row_uid row_pid valid_rows=0 matched_pids=""
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line//$'\r'/}"
    trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -z "${trimmed}" ]] && continue
    if [[ ! "${trimmed}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
      fail_abort "Process inspection failed: malformed ps -e -o uid=,pid= line: '${trimmed}'" || true
      return 2
    fi
    row_uid="${BASH_REMATCH[1]}"
    row_pid="${BASH_REMATCH[2]}"
    valid_rows=$(( valid_rows + 1 ))
    if [[ "${row_uid}" == "${target_uid}" ]]; then
      matched_pids="${matched_pids:+${matched_pids},}${row_pid}"
    fi
  done <<< "${ps_out}"
  if (( valid_rows == 0 )); then
    fail_abort "Process inspection failed: ps -e -o uid=,pid= returned empty process inventory" || true
    return 2
  fi
  if [[ -n "${matched_pids}" ]]; then
    fail_abort "Post-bootstrap recovery refused: running processes detected under ${label} (uid=${target_uid}, pids=${matched_pids})" || true
    return 1
  fi
  return 0
}

# Scoped safe shutdown helper: stops ONLY the verified staging PG16 unit (NEVER unrelated services or clusters!)
scoped_safe_stop_staging_cluster() {
  local reason="${1:-post-start verification failed}"
  if [[ "${PG_SERVICE_UNIT}" != "postgresql@16-mas_v4_staging.service" ]]; then
    printf '[ABORT] Refusing scoped stop on unexpected unit name: %s\n' "${PG_SERVICE_UNIT}" >&2
    return 1
  fi
  printf '[SCOPED-SHUTDOWN] Stopping ONLY %s due to: %s\n' "${PG_SERVICE_UNIT}" "${reason}" >&2
  local stop_rc=0
  systemctl stop "${PG_SERVICE_UNIT}" 2>/dev/null || stop_rc=$?
  return "${stop_rc}"
}

# Validates the package-generated /etc/postgresql/16/mas_v4_staging/log symlink target strictly
verify_pg_package_log_symlink() {
  local conf_dir="${1:-${PG_CONF_DIR}}"
  local expected_log="${2:-${PG_CLUSTER_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log}"
  local log_link="${conf_dir}/log"

  [[ -L "${log_link}" ]] || { fail_abort "Expected package-managed log symlink missing at ${log_link}"; return 1; }
  local link_owner raw_target canon_target expected_canon
  link_owner="$(stat -c '%U:%G' "${log_link}" 2>/dev/null || printf 'unknown:unknown')"
  if [[ "${link_owner}" != "postgres:postgres" && "${link_owner}" != "root:root" ]]; then
    fail_abort "Unexpected owner on package log symlink ${log_link}: ${link_owner}"
    return 1
  fi
  raw_target="$(readlink "${log_link}" 2>/dev/null || printf '')"
  canon_target="$(readlink -f "${log_link}" 2>/dev/null || printf '')"
  expected_canon="$(readlink -f "${expected_log}" 2>/dev/null || printf '')"
  if [[ "${raw_target}" != "${expected_log}" || -z "${canon_target}" || "${canon_target}" != "${expected_canon}" ]]; then
    fail_abort "Package log symlink ${log_link} target mismatch: raw='${raw_target}', canon='${canon_target}', expected='${expected_log}'"
    return 1
  fi
  return 0
}

# Validates package-generated log file inside isolated /var/lib/mas-v4-staging-pglogs
# Accepts exact postgresql-common 297 output: postgres:adm or postgres:postgres, mode 0640 or 0600, 0 bytes
verify_post_bootstrap_pg_log_inventory() {
  local log_dir="${1:-${PG_CLUSTER_LOG_DIR}}"
  local expected_name="postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log"
  assert_isolated_pg_cluster_log_dir "${log_dir}" || return 1
  check_group_excludes_staging_user "adm" || return 1

  local entry base found_expected=0
  shopt -s nullglob dotglob
  for entry in "${log_dir}"/*; do
    base="$(basename "${entry}")"
    if [[ -L "${entry}" ]]; then
      shopt -u nullglob dotglob
      fail_abort "Symlink forbidden inside isolated PG log dir ${log_dir}: ${entry}"
      return 1
    fi
    if [[ "${base}" != "${expected_name}" ]]; then
      shopt -u nullglob dotglob
      fail_abort "Unexpected foreign file inside ${log_dir} during post-bootstrap recovery: ${entry}"
      return 1
    fi
    [[ -f "${entry}" ]] || { shopt -u nullglob dotglob; fail_abort "Expected regular log file at ${entry}"; return 1; }
    local f_own f_mod f_sz
    f_own="$(stat -c '%U:%G' "${entry}" 2>/dev/null || printf 'unknown:unknown')"
    f_mod="$(normalize_octal_mode "$(stat -c '%a' "${entry}" 2>/dev/null || printf '')")"
    f_sz="$(stat -c '%s' "${entry}" 2>/dev/null || printf '999999')"
    if [[ "${f_own}" != "postgres:adm" && "${f_own}" != "postgres:postgres" ]]; then
      shopt -u nullglob dotglob
      fail_abort "Unexpected owner on package bootstrap log ${entry}: allowed=postgres:adm|postgres:postgres, actual=${f_own}"
      return 1
    fi
    if ! mode_in_csv "${f_mod}" "0640,0600"; then
      shopt -u nullglob dotglob
      fail_abort "Unsafe mode on package bootstrap log ${entry}: allowed=0640,0600, actual=${f_mod}"
      return 1
    fi
    if [[ ! "${f_sz}" =~ ^[0-9]+$ ]] || (( f_sz != 0 )); then
      shopt -u nullglob dotglob
      fail_abort "Post-bootstrap recovery expects empty (0-byte) bootstrap log at ${entry}, actual=${f_sz} B (inspect log before recovery)"
      return 1
    fi
    assert_path_acl_clean "${entry}" "bootstrap PG log ${entry}" || { shopt -u nullglob dotglob; return 1; }
    found_expected=1
  done
  shopt -u nullglob dotglob
  (( found_expected == 1 )) || { fail_abort "Expected package-created bootstrap log ${log_dir}/${expected_name} missing"; return 1; }
  return 0
}

# Validates exact package-generated configuration inventory in /etc/postgresql/16/mas_v4_staging
verify_post_bootstrap_pg_conf_inventory() {
  local conf_dir="${1:-${PG_CONF_DIR}}"
  local data_dir="${2:-${PG_DATA_DIR}}"
  local log_dir="${3:-${PG_CLUSTER_LOG_DIR}}"

  assert_dir_owner_mode "${conf_dir}" "postgres:postgres" "0755" || return 1
  assert_path_acl_clean "${conf_dir}" "PG_CONF_DIR" || return 1

  local entry base seen_pgconf=0 seen_hba=0 seen_start=0 seen_confd=0 seen_log=0 seen_env=0 seen_pgctl=0
  shopt -s nullglob dotglob
  for entry in "${conf_dir}"/*; do
    base="$(basename "${entry}")"
    case "${base}" in
      log)
        verify_pg_package_log_symlink "${conf_dir}" "${log_dir}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" || { shopt -u nullglob dotglob; return 1; }
        seen_log=1
        ;;
      conf.d)
        if [[ -L "${entry}" || ! -d "${entry}" ]]; then
          shopt -u nullglob dotglob
          fail_abort "Invalid conf.d in ${conf_dir}: ${entry}"
          return 1
        fi
        local cd_own cd_mod
        cd_own="$(stat -c '%U:%G' "${entry}" 2>/dev/null || printf 'unknown:unknown')"
        cd_mod="$(normalize_octal_mode "$(stat -c '%a' "${entry}" 2>/dev/null || printf '')")"
        [[ "${cd_own}" == "postgres:postgres" ]] || { shopt -u nullglob dotglob; fail_abort "PG conf.d owner mismatch: ${cd_own}"; return 1; }
        mode_in_csv "${cd_mod}" "0700,0750,0755" || { shopt -u nullglob dotglob; fail_abort "PG conf.d mode unsafe: ${cd_mod}"; return 1; }
        assert_path_acl_clean "${entry}" "PG conf.d" || { shopt -u nullglob dotglob; return 1; }
        assert_dir_strictly_empty "${entry}" "PG conf.d (pre-config)" || { shopt -u nullglob dotglob; return 1; }
        seen_confd=1
        ;;
      postgresql.conf|pg_hba.conf|pg_ident.conf|pg_ctl.conf|start.conf|environment)
        if [[ -L "${entry}" || ! -f "${entry}" ]]; then
          shopt -u nullglob dotglob
          fail_abort "Expected regular package config file at ${entry}"
          return 1
        fi
        local cf_own cf_mod
        cf_own="$(stat -c '%U:%G' "${entry}" 2>/dev/null || printf 'unknown:unknown')"
        cf_mod="$(normalize_octal_mode "$(stat -c '%a' "${entry}" 2>/dev/null || printf '')")"
        [[ "${cf_own}" == "postgres:postgres" ]] || { shopt -u nullglob dotglob; fail_abort "PG config file owner mismatch on ${entry}: ${cf_own}"; return 1; }
        mode_in_csv "${cf_mod}" "0644,0640,0600" || { shopt -u nullglob dotglob; fail_abort "PG config file mode unsafe on ${entry}: ${cf_mod}"; return 1; }
        assert_path_acl_clean "${entry}" "PG config ${entry}" || { shopt -u nullglob dotglob; return 1; }
        case "${base}" in
          postgresql.conf) seen_pgconf=1 ;;
          pg_hba.conf) seen_hba=1 ;;
          start.conf) seen_start=1 ;;
          environment) seen_env=1 ;;
          pg_ctl.conf) seen_pgctl=1 ;;
        esac
        ;;
      *)
        shopt -u nullglob dotglob
        fail_abort "Post-bootstrap recovery refused: unexpected foreign file/hook in ${conf_dir}: ${entry}"
        return 1
        ;;
    esac
  done
  shopt -u nullglob dotglob

  (( seen_pgconf == 1 && seen_hba == 1 && seen_start == 1 && seen_confd == 1 && seen_log == 1 && seen_env == 1 && seen_pgctl == 1 )) || {
    fail_abort "Incomplete package-generated configuration inventory in ${conf_dir}"
    return 1
  }

  # 1. Validate start.conf is strictly 'manual' (no auto-start!)
  local start_effective=""
  start_effective="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "") { c++; v=$0 } } END { if (c == 1) print v; else print "INVALID:" c }' "${conf_dir}/start.conf")"
  [[ "${start_effective}" == "manual" ]] || {
    fail_abort "Post-bootstrap recovery refused: ${conf_dir}/start.conf must be strictly 'manual', got '${start_effective}'"
    return 1
  }

  # 2. Validate environment file has zero active custom env overrides
  if grep -qE '^[[:space:]]*[^#[:space:]]' "${conf_dir}/environment" 2>/dev/null; then
    fail_abort "Post-bootstrap recovery refused: unexpected active directive in ${conf_dir}/environment"
    return 1
  fi

  # 3. Validate pg_ctl.conf has zero unexpected hooks (only comments/blank/default pg_ctl_options = '' or "")
  local pgctl_bad=""
  pgctl_bad="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "" && $0 !~ /^pg_ctl_options[[:space:]]*=[[:space:]]*(\047\047|"")$/) print $0 }' "${conf_dir}/pg_ctl.conf")"
  if [[ -n "${pgctl_bad}" ]]; then
    fail_abort "Post-bootstrap recovery refused: unexpected directive in ${conf_dir}/pg_ctl.conf: ${pgctl_bad}"
    return 1
  fi

  # 4. Validate postgresql.conf has zero unexpected include/preload/archive/restore hooks
  local pgconf_bad=""
  pgconf_bad="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 == "") next; if ($0 ~ /^(include|include_if_exists|shared_preload_libraries|session_preload_libraries|local_preload_libraries|archive_command|restore_command)[[:space:]]*=/) print $0; if ($0 ~ /^include_dir[[:space:]]*=/ && $0 !~ /^include_dir[[:space:]]*=[[:space:]]*\047conf\.d\047$/) print $0 }' "${conf_dir}/postgresql.conf")"
  if [[ -n "${pgconf_bad}" ]]; then
    fail_abort "Post-bootstrap recovery refused: unexpected external include/hook in ${conf_dir}/postgresql.conf: ${pgconf_bad}"
    return 1
  fi

  # 5. Validate postgresql.auto.conf (if present) has zero active ALTER SYSTEM overrides
  if [[ -L "${data_dir}/postgresql.auto.conf" ]]; then
    fail_abort "Symlink forbidden at ${data_dir}/postgresql.auto.conf"
    return 1
  fi
  if [[ -f "${data_dir}/postgresql.auto.conf" ]]; then
    if grep -qE '^[[:space:]]*[^#[:space:]]' "${data_dir}/postgresql.auto.conf" 2>/dev/null; then
      fail_abort "Post-bootstrap recovery refused: unexpected active ALTER SYSTEM override in ${data_dir}/postgresql.auto.conf"
      return 1
    fi
  fi
  return 0
}

# Checks pg_lsclusters -h contains EXACTLY our intended stopped 16/mas_v4_staging cluster (zero foreign/16/main clusters)
check_exact_post_bootstrap_cluster_registry() {
  command -v pg_lsclusters >/dev/null 2>&1 || { fail_abort "Post-bootstrap recovery refused: pg_lsclusters missing from PATH"; return 1; }
  local ls_out="" ls_rc=0
  ls_out="$(pg_lsclusters -h 2>&1)" || ls_rc=$?
  if (( ls_rc != 0 )); then
    fail_abort "Post-bootstrap recovery refused: pg_lsclusters -h failed (exit=${ls_rc}): ${ls_out}"
    return 1
  fi

  local ver cname cport cstat cown cdata clog matched=0
  while read -r ver cname cport cstat cown cdata clog; do
    [[ -n "${ver}" ]] || continue
    if [[ "${ver}" == "${PG_VERSION}" && "${cname}" == "main" ]]; then
      fail_abort "SL2E-R01 violation: forbidden default cluster ${ver}/main is registered!"
      return 1
    fi
    if [[ "${ver}" == "${PG_VERSION}" && "${cname}" == "${PG_CLUSTER_NAME}" ]]; then
      if [[ "${cport}" != "${PG_PORT}" || "${cstat}" != "down" || "${cown}" != "postgres" || "${cdata}" != "${PG_DATA_DIR}" || "${clog}" != "${PG_CLUSTER_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" ]]; then
        fail_abort "Registered cluster ${ver}/${cname} metadata mismatch: port=${cport} status=${cstat} owner=${cown} datadir=${cdata} log=${clog}"
        return 1
      fi
      matched=$(( matched + 1 ))
    else
      if [[ "${cport}" == "${PG_PORT}" ]]; then
        fail_abort "Post-bootstrap recovery refused: foreign cluster ${ver}/${cname} occupies port ${PG_PORT}!"
        return 1
      fi
      fail_abort "Post-bootstrap recovery refused: unexpected non-staging cluster registered in pg_lsclusters (${ver}/${cname})"
      return 1
    fi
  done <<< "${ls_out}"

  if (( matched != 1 )); then
    fail_abort "Post-bootstrap recovery refused: expected exactly 1 registered stopped ${PG_VERSION}/${PG_CLUSTER_NAME} cluster, found ${matched}"
    return 1
  fi
  return 0
}

# Validates PG_VERSION, pg_control, absence of postmaster.pid, and offline pg_controldata state (shut down, PG16)
verify_post_bootstrap_pg_control_metadata() {
  local data_dir="${1:-${PG_DATA_DIR}}"
  assert_dir_owner_mode "${data_dir}" "postgres:postgres" "0700" || return 1
  assert_path_acl_clean "${data_dir}" "PG_DATA_DIR" || return 1

  if [[ -e "${data_dir}/postmaster.pid" || -L "${data_dir}/postmaster.pid" ]]; then
    fail_abort "Post-bootstrap recovery refused: ${data_dir}/postmaster.pid exists (cluster may be active or crashed)!"
    return 1
  fi
  assert_file_owner_mode "${data_dir}/PG_VERSION" "postgres:postgres" "0600" || return 1
  local pg_ver_val=""
  pg_ver_val="$(tr -d '[:space:]' < "${data_dir}/PG_VERSION" 2>/dev/null || printf '')"
  [[ "${pg_ver_val}" == "${PG_VERSION}" ]] || {
    fail_abort "Unexpected PG_VERSION in ${data_dir}/PG_VERSION: expected=${PG_VERSION}, actual='${pg_ver_val}'"
    return 1
  }
  assert_file_owner_mode "${data_dir}/global/pg_control" "postgres:postgres" "0600" || return 1
  [[ -s "${data_dir}/global/pg_control" ]] || { fail_abort "Empty pg_control file at ${data_dir}/global/pg_control"; return 1; }

  local ctl_out="" ctl_rc=0
  ctl_out="$("${PG_CONTROLDATA_BIN}" -D "${data_dir}" 2>&1)" || ctl_rc=$?
  if (( ctl_rc != 0 )); then
    fail_abort "pg_controldata failed on ${data_dir} (exit=${ctl_rc})"
    return 1
  fi
  local ctl_ver cat_ver sysid cl_state
  ctl_ver="$(awk -F: '/pg_control version number:/ {gsub(/[[:space:]]+/,"",$2); if (v=="") v=$2} END {print v}' <<< "${ctl_out}")"
  cat_ver="$(awk -F: '/Catalog version number:/ {gsub(/[[:space:]]+/,"",$2); if (v=="") v=$2} END {print v}' <<< "${ctl_out}")"
  sysid="$(awk -F: '/Database system identifier:/ {gsub(/[[:space:]]+/,"",$2); if (v=="") v=$2} END {print v}' <<< "${ctl_out}")"
  cl_state="$(awk -F: '/Database cluster state:/ {sub(/^[[:space:]]+/,"",$2); sub(/[[:space:]]+$/,"",$2); if (v=="") v=$2} END {print v}' <<< "${ctl_out}")"

  [[ "${ctl_ver}" == "1300" ]] || { fail_abort "Unexpected pg_control version: expected=1300 (PG16), actual='${ctl_ver}'"; return 1; }
  [[ "${cat_ver}" == "202307071" ]] || { fail_abort "Unexpected PG16 catalog version: expected=202307071, actual='${cat_ver}'"; return 1; }
  [[ "${sysid}" =~ ^[0-9]{10,25}$ ]] || { fail_abort "Invalid cluster system identifier in pg_controldata: '${sysid}'"; return 1; }
  [[ "${cl_state}" == "shut down" ]] || { fail_abort "Post-bootstrap recovery refused: cluster state is '${cl_state}', expected 'shut down'"; return 1; }
  return 0
}

# P02 — Complete pre-mutation validator for --install-mode resume-post-bootstrap (21 mandatory conditions)
verify_resume_post_bootstrap_prerequisites() {
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1
  assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || return 1

  # 1. Staging user/group identity + zero worker/postgres running processes
  id "${STAGING_USER}" >/dev/null 2>&1 || { fail_abort "Post-bootstrap recovery refused: OS user ${STAGING_USER} missing"; return 1; }
  local grp_entry pwd_entry user_uid user_gid user_home user_shell grp_gid user_groups pg_uid
  grp_entry="$(getent group "${STAGING_USER}" 2>/dev/null || printf '')"
  pwd_entry="$(getent passwd "${STAGING_USER}" 2>/dev/null || printf '')"
  [[ -n "${grp_entry}" && -n "${pwd_entry}" ]] || { fail_abort "Post-bootstrap recovery refused: user/group entry missing for ${STAGING_USER}"; return 1; }
  grp_gid="$(cut -d: -f3 <<< "${grp_entry}")"
  user_uid="$(cut -d: -f3 <<< "${pwd_entry}")"
  user_gid="$(cut -d: -f4 <<< "${pwd_entry}")"
  user_home="$(cut -d: -f6 <<< "${pwd_entry}")"
  user_shell="$(cut -d: -f7 <<< "${pwd_entry}")"
  [[ "${user_uid}" =~ ^[0-9]+$ && "${user_gid}" == "${grp_gid}" ]] || { fail_abort "UID/GID mismatch for ${STAGING_USER}"; return 1; }
  [[ "${user_home}" == "${STAGING_HOME}" ]] || { fail_abort "Home mismatch for ${STAGING_USER}: ${user_home}"; return 1; }
  [[ "${user_shell}" == "/usr/sbin/nologin" ]] || { fail_abort "Shell mismatch for ${STAGING_USER}: ${user_shell}"; return 1; }
  check_staging_user_forbidden_groups "${STAGING_USER}" || return 1
  user_groups="$(id -nG "${STAGING_USER}" 2>/dev/null || printf '')"
  [[ "${user_groups}" == "${STAGING_USER}" ]] || { fail_abort "Unexpected groups on ${STAGING_USER}: ${user_groups}"; return 1; }
  check_group_excludes_staging_user "postgres" || return 1
  check_group_excludes_staging_user "syslog" || return 1
  check_group_excludes_staging_user "adm" || return 1

  check_no_running_uid_procs "${user_uid}" "${STAGING_USER}" || return $?
  pg_uid="$(getent passwd postgres 2>/dev/null | cut -d: -f3 || printf '')"
  check_no_running_uid_procs "${pg_uid}" "postgres" || return $?

  # 2. All staging systemd units confirmed INACTIVE + zero auto-start enablement symlink
  local svc_chk
  for svc_chk in "${PG_SERVICE_UNIT}" "${PG_SLICE}" "${RUNNER_SLICE}"; do
    assert_systemd_unit_inactive "${svc_chk}" "Post-bootstrap recovery unit check" || return $?
  done
  if [[ -e "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" || -L "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" ]]; then
    fail_abort "Post-bootstrap recovery refused: unexpected systemd enablement link exists at ${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}"
    return 1
  fi

  # 3. Verified 7 staging directories + strict emptiness of non-PG staging dirs
  local pdir_st=""
  pdir_st="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 0)" || return 1
  [[ "${pdir_st}" == "EXISTS_VERIFIED" ]] || { fail_abort "Expected pre-existing ${PROBE_DIR}, got ${pdir_st}"; return 1; }
  assert_strict_app_dir "${STAGING_HOME}" "${STAGING_USER}:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_RELEASES_DIR}" "${STAGING_USER}:${STAGING_USER}" "0750" "staging_home_child" || return 1
  assert_strict_app_dir "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_LOG_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || return 1
  assert_staging_home_resume_contents "${STAGING_HOME}" || return 1
  assert_dir_strictly_empty "${STAGING_RELEASES_DIR}" "STAGING_RELEASES_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_SNAPSHOTS_DIR}" "STAGING_SNAPSHOTS_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_LOG_DIR}" "STAGING_LOG_DIR" || return 1
  assert_dir_strictly_empty "${STAGING_ENV_DIR}" "STAGING_ENV_DIR" || return 1

  # 4. Exact stopped registered PG16 cluster, package version parents (P01), pg_control, conf & log inventory
  check_exact_post_bootstrap_cluster_registry || return 1
  assert_pg_version_var_dir "${PG_VERSION_VAR_DIR}" || return 1
  assert_pg_version_etc_dir "${PG_VERSION_ETC_DIR}" || return 1
  verify_post_bootstrap_pg_control_metadata "${PG_DATA_DIR}" || return 1
  verify_post_bootstrap_pg_conf_inventory "${PG_CONF_DIR}" "${PG_DATA_DIR}" "${PG_CLUSTER_LOG_DIR}" || return 1
  verify_post_bootstrap_pg_log_inventory "${PG_CLUSTER_LOG_DIR}" || return 1

  # 5. Strict absence of all downstream managed / legacy artifacts
  local absent_chk
  for absent_chk in \
    "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" \
    "${LEGACY_OBSOLETE_LOG_DIR}" \
    "${INSTALLED_CONTRACT_FILE}" \
    "${RUNTIME_ENV_FILE}" \
    "${ADMIN_ENV_FILE}" \
    "${IDENTITY_FILE}" \
    "${PG_MAIN_FORBIDDEN_DIR}" \
    "${PG_CONF_DIR}/conf.d/10-mas-v4-staging.conf" \
    "${PG_LOG_DIR}/postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}.log" \
    "${SYSTEMD_DIR}/${PG_SLICE}" \
    "${SYSTEMD_DIR}/${RUNNER_SLICE}" \
    "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d" \
    "${PROBE_PATH}" \
    "${INSTALLED_RUNNER}" \
    "${SUDOERS_PATH}"; do
    if [[ -e "${absent_chk}" || -L "${absent_chk}" ]]; then
      fail_abort "Post-bootstrap recovery refused: unexpected downstream or legacy artifact at ${absent_chk}!"
      return 1
    fi
  done

  # 6. Zero conflicting listeners
  assert_tcp_port_not_listening "5432" "Post-bootstrap recovery refused (forbidden default PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${PG_PORT}" "Post-bootstrap recovery refused (staging PostgreSQL port)" || return $?
  assert_tcp_port_not_listening "${APP_PORT}" "Post-bootstrap recovery refused (staging HTTP port)" || return $?

  # 7. Root free headroom, staging disk budget, & active essential school services
  local free_gib used_mib
  free_gib=$(( $(df -Pk / | awk 'NR==2 {print $4}') / 1024 / 1024 ))
  (( free_gib >= ROOT_FREE_MIN_GIB )) || { fail_abort "Insufficient root disk headroom: ${free_gib} GiB (< ${ROOT_FREE_MIN_GIB} GiB)"; return 1; }
  used_mib="$(du -sm "${STAGING_HOME}" "${STAGING_LOG_DIR}" "${STAGING_SNAPSHOTS_DIR}" "${PG_CLUSTER_LOG_DIR}" "${PG_DATA_DIR}" 2>/dev/null | awk '{sum+=$1} END{print sum+0}')"
  (( used_mib <= STAGING_DISK_BUDGET_MIB )) || { fail_abort "Staging disk budget exceeded: ${used_mib} MiB (> ${STAGING_DISK_BUDGET_MIB} MiB)"; return 1; }
  local crit_svc
  for crit_svc in apache2.service mariadb.service ssh.service; do
    assert_systemd_unit_active "${crit_svc}" "Post-bootstrap recovery essential host service check" || return $?
  done
  return 0
}

# P03 — Client-side RFC 7677 / PostgreSQL 16 SCRAM-SHA-256 verifier builder via verified Node 24 binary
# Reads plaintext secret strictly from STDIN (zero argv, zero env, zero /tmp); outputs ONLY SCRAM-SHA-256$4096:...
build_scram_sha256_verifier_from_stdin() {
  local node_bin="${1:-${NODE_SYMLINK}/bin/node}"
  [[ -x "${node_bin}" ]] || { fail_abort "Missing executable Node 24 binary for SCRAM verifier: ${node_bin}"; return 1; }
  local verifier="" rc=0
  verifier="$("${node_bin}" -e '
const fs = require("fs");
const crypto = require("crypto");
const pw = fs.readFileSync(0, "utf8").replace(/[\r\n]+$/, "");
if (!/^[0-9a-f]{48}$/.test(pw)) {
  process.stderr.write("Invalid password format for SCRAM verifier\n");
  process.exit(2);
}
const iterations = 4096;
const salt = crypto.randomBytes(16);
const saltedPassword = crypto.pbkdf2Sync(Buffer.from(pw, "utf8"), salt, iterations, 32, "sha256");
const clientKey = crypto.createHmac("sha256", saltedPassword).update("Client Key").digest();
const storedKey = crypto.createHash("sha256").update(clientKey).digest();
const serverKey = crypto.createHmac("sha256", saltedPassword).update("Server Key").digest();
process.stdout.write("SCRAM-SHA-256$" + iterations + ":" + salt.toString("base64") + "$" + storedKey.toString("base64") + ":" + serverKey.toString("base64"));
')" || rc=$?
  if (( rc != 0 )) || [[ ! "${verifier}" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]]; then
    fail_abort "Client-side SCRAM-SHA-256 verifier generation failed (rc=${rc})"
    return 1
  fi
  printf '%s' "${verifier}"
  return 0
}

# P03 — Prepares root-only 0600 pending recovery credential file on /run BEFORE changing PostgreSQL password
prepare_pending_recovery_credentials_file() {
  (( INITIAL_CREDS_GENERATED == 1 )) && [[ "${PG_BOOT_PW}" =~ ^[0-9a-f]{48}$ ]] || {
    fail_abort "Refusing pending recovery file without generated single-source credentials"
    return 1
  }
  assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1
  assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || return 1
  local old_umask
  old_umask="$(umask)" || { fail_abort "Failed reading umask for pending recovery dir"; return 1; }
  umask 0177 || { fail_abort "Failed setting umask 0177 for pending recovery dir"; return 1; }
  TEMP_RECOVER_DIR="$(mktemp -d "${RUN_RUNTIME_DIR}/mas-v4-sl2e-pgrecover.XXXXXX")" || { umask "${old_umask}" || true; fail_abort "mktemp failed for pending recovery dir"; return 1; }
  chown root:root "${TEMP_RECOVER_DIR}" || { cleanup_pending_recovery_dir; umask "${old_umask}" || true; fail_abort "chown failed for pending recovery dir"; return 1; }
  chmod 0700 "${TEMP_RECOVER_DIR}" || { cleanup_pending_recovery_dir; umask "${old_umask}" || true; fail_abort "chmod 0700 failed for pending recovery dir"; return 1; }
  TEMP_RECOVER_FILE="${TEMP_RECOVER_DIR}/pending-admin.env"
  printf '# MAS V4 SL2E Pending Credential Recovery (root:root 0600, wiped immediately upon staging-admin.env persistence)\nMAS_PG_BOOTSTRAP_PASSWORD=%s\nMAS_PG_MIGRATOR_PASSWORD=%s\nMAS_PG_MAINTENANCE_PASSWORD=%s\n' \
    "${PG_BOOT_PW}" "${PG_MIG_PW}" "${PG_MAINT_PW}" > "${TEMP_RECOVER_FILE}" || { cleanup_pending_recovery_dir; umask "${old_umask}" || true; fail_abort "Failed writing pending recovery file"; return 1; }
  chown root:root "${TEMP_RECOVER_FILE}" || { cleanup_pending_recovery_dir; umask "${old_umask}" || true; fail_abort "chown failed for pending recovery file"; return 1; }
  chmod 0600 "${TEMP_RECOVER_FILE}" || { cleanup_pending_recovery_dir; umask "${old_umask}" || true; fail_abort "chmod 0600 failed for pending recovery file"; return 1; }
  umask "${old_umask}" || true

  assert_dir_owner_mode "${TEMP_RECOVER_DIR}" "root:root" "0700" || { cleanup_pending_recovery_dir; return 1; }
  assert_path_acl_clean "${TEMP_RECOVER_DIR}" "pending recovery dir" || { cleanup_pending_recovery_dir; return 1; }
  assert_file_owner_mode "${TEMP_RECOVER_FILE}" "root:root" "0600" || { cleanup_pending_recovery_dir; return 1; }
  assert_path_acl_clean "${TEMP_RECOVER_FILE}" "pending recovery file" || { cleanup_pending_recovery_dir; return 1; }

  local rb_boot rb_mig rb_maint
  rb_boot="$(awk -F= '/^MAS_PG_BOOTSTRAP_PASSWORD=/{if(v=="") v=$2} END{print v}' "${TEMP_RECOVER_FILE}")" || { cleanup_pending_recovery_dir; fail_abort "Failed reading pending bootstrap password"; return 1; }
  rb_mig="$(awk -F= '/^MAS_PG_MIGRATOR_PASSWORD=/{if(v=="") v=$2} END{print v}' "${TEMP_RECOVER_FILE}")" || { cleanup_pending_recovery_dir; fail_abort "Failed reading pending migrator password"; return 1; }
  rb_maint="$(awk -F= '/^MAS_PG_MAINTENANCE_PASSWORD=/{if(v=="") v=$2} END{print v}' "${TEMP_RECOVER_FILE}")" || { cleanup_pending_recovery_dir; fail_abort "Failed reading pending maintenance password"; return 1; }
  if [[ "${rb_boot//$'\r'/}" != "${PG_BOOT_PW}" || "${rb_mig//$'\r'/}" != "${PG_MIG_PW}" || "${rb_maint//$'\r'/}" != "${PG_MAINT_PW}" ]]; then
    cleanup_pending_recovery_dir
    fail_abort "Pending recovery file content verification mismatch"
    return 1
  fi
  PW_TX_STATE="PENDING_PREPARED"
  return 0
}

# P03 + v2.5.1 F01 — Secure shared password-rotation helper (NO plaintext password in SQL, logs, argv, or env!)
#   - Phase A (Confirmed Pre-Mutation): validates secret format & builds client-side RFC 7677 SCRAM verifier BEFORE calling psql.
#     Failure here sets PW_TX_STATE="PRE_MUTATION_FAILED" (zero DB mutation possible).
#   - Phase B (Transaction Window): arms PW_TX_STATE="AMBIGUOUS_COMMIT_POSSIBLE" & KEEP_PENDING_RECOVERY_ON_EXIT=1
#     IMMEDIATELY BEFORE invoking psql! If interrupted or psql exits nonzero after COMMIT, pending file is PRESERVED.
rotate_postgres_role_scram_password() {
  local new_pw="${1:-}"
  local node_bin="${2:-${NODE_SYMLINK}/bin/node}"
  local psql_cmd="${3:-${PSQL_BIN}}"

  if [[ ! "${new_pw}" =~ ^[0-9a-f]{48}$ ]]; then
    PW_TX_STATE="PRE_MUTATION_FAILED"
    fail_abort "Refusing SCRAM password rotation with invalid secret format (confirmed pre-mutation failure)"
    return 1
  fi
  if ! verify_canonical_pg16_psql_client "${psql_cmd}" 1 >/dev/null; then
    PW_TX_STATE="PRE_MUTATION_FAILED"
    return 1
  fi

  local scram_verifier=""
  if ! scram_verifier="$(printf '%s\n' "${new_pw}" | build_scram_sha256_verifier_from_stdin "${node_bin}")"; then
    PW_TX_STATE="PRE_MUTATION_FAILED"
    return 1
  fi

  # Arm pending preservation BEFORE invoking any operation that could commit a new DB password
  PW_TX_STATE="AMBIGUOUS_COMMIT_POSSIBLE"
  if [[ -n "${TEMP_RECOVER_FILE}" ]]; then
    KEEP_PENDING_RECOVERY_ON_EXIT=1
  fi

  local rot_rc=0
  printf "BEGIN;\nSET LOCAL log_statement = 'none';\nSET LOCAL log_min_duration_statement = -1;\nALTER ROLE postgres WITH LOGIN PASSWORD '%s';\nCOMMIT;\n" "${scram_verifier}" | \
    su -s /bin/sh postgres -c "'${psql_cmd}' -X -w -v ON_ERROR_STOP=1 -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres -f -" >/dev/null || rot_rc=$?
  scram_verifier=""

  if (( rot_rc != 0 )); then
    PW_TX_STATE="AMBIGUOUS_PSQL_NONZERO"
    if [[ -n "${TEMP_RECOVER_FILE}" ]]; then
      KEEP_PENDING_RECOVERY_ON_EXIT=1
    fi
    fail_abort "Password transaction outcome uncertain: psql exited ${rot_rc} (server-side COMMIT may or may not have succeeded)"
    return 1
  fi

  PW_TX_STATE="ROTATED_PENDING_PERSIST"
  return 0
}

verify_persisted_env_credentials_match() {
  assert_strict_priv_file "${RUNTIME_ENV_FILE}" "root:${STAGING_USER}" "0640" || return 1
  if grep -qE '^(MAS_PG_BOOTSTRAP_PASSWORD|MAS_PG_MIGRATOR_PASSWORD|MAS_PG_MAINTENANCE_PASSWORD)=' "${RUNTIME_ENV_FILE}" 2>/dev/null; then
    fail_abort "Security invariant violated: privileged password key leaked into ${RUNTIME_ENV_FILE}"
    return 1
  fi
  local rt_pw ck_sec
  rt_pw="$(awk -F= '/^MAS_DB_RUNTIME_PASSWORD=/{if(v=="") v=$2} END{print v}' "${RUNTIME_ENV_FILE}")" || { fail_abort "Failed reading MAS_DB_RUNTIME_PASSWORD from ${RUNTIME_ENV_FILE}"; return 1; }
  ck_sec="$(awk -F= '/^MAS_COOKIE_SECRET=/{if(v=="") v=$2} END{print v}' "${RUNTIME_ENV_FILE}")" || { fail_abort "Failed reading MAS_COOKIE_SECRET from ${RUNTIME_ENV_FILE}"; return 1; }
  if [[ "${rt_pw//$'\r'/}" != "${PG_RUN_PW}" || "${ck_sec//$'\r'/}" != "${APP_COOKIE_SECRET}" ]]; then
    fail_abort "Persisted ${RUNTIME_ENV_FILE} content does not match expected runtime credentials"
    return 1
  fi

  assert_strict_priv_file "${ADMIN_ENV_FILE}" "root:root" "0600" || return 1
  local ad_boot ad_mig ad_maint
  ad_boot="$(awk -F= '/^MAS_PG_BOOTSTRAP_PASSWORD=/{if(v=="") v=$2} END{print v}' "${ADMIN_ENV_FILE}")" || { fail_abort "Failed reading MAS_PG_BOOTSTRAP_PASSWORD from ${ADMIN_ENV_FILE}"; return 1; }
  ad_mig="$(awk -F= '/^MAS_PG_MIGRATOR_PASSWORD=/{if(v=="") v=$2} END{print v}' "${ADMIN_ENV_FILE}")" || { fail_abort "Failed reading MAS_PG_MIGRATOR_PASSWORD from ${ADMIN_ENV_FILE}"; return 1; }
  ad_maint="$(awk -F= '/^MAS_PG_MAINTENANCE_PASSWORD=/{if(v=="") v=$2} END{print v}' "${ADMIN_ENV_FILE}")" || { fail_abort "Failed reading MAS_PG_MAINTENANCE_PASSWORD from ${ADMIN_ENV_FILE}"; return 1; }
  if [[ "${ad_boot//$'\r'/}" != "${PG_BOOT_PW}" || "${ad_mig//$'\r'/}" != "${PG_MIG_PW}" || "${ad_maint//$'\r'/}" != "${PG_MAINT_PW}" ]]; then
    fail_abort "Persisted ${ADMIN_ENV_FILE} credentials do not match expected rotated credentials"
    return 1
  fi
  return 0
}

write_persisted_split_env_files() {
  safe_write_root_file "${RUNTIME_ENV_FILE}" "root:${STAGING_USER}" "0640" <<EOF || return 1
# MAS V4 SL2E Runtime Environment — NO privileged bootstrap/migrator credentials!
NODE_ENV=development
MAS_CLUSTER_ISOLATION_PROVIDER=NATIVE_PG16_STAGING
MAS_DB_HOST=127.0.0.1
MAS_DB_PORT=${PG_PORT}
MAS_DB_NAME=mas_v4_sl2_dev
MAS_DB_RUNTIME_USER=mas_app_runtime
MAS_DB_RUNTIME_PASSWORD=${PG_RUN_PW}
MAS_PG_RUNTIME_PASSWORD=${PG_RUN_PW}
MAS_SERVER_HOST=127.0.0.1
MAS_SERVER_PORT=${APP_PORT}
MAS_COOKIE_SECRET=${APP_COOKIE_SECRET}
EOF

  safe_write_root_file "${ADMIN_ENV_FILE}" "root:root" "0600" <<EOF || return 1
# MAS V4 SL2E Privileged Admin/Bootstrap Credentials — STRICTLY root:root 0600!
MAS_PG_BOOTSTRAP_PASSWORD=${PG_BOOT_PW}
MAS_PG_MIGRATOR_PASSWORD=${PG_MIG_PW}
MAS_PG_MAINTENANCE_PASSWORD=${PG_MAINT_PW}
EOF
  return 0
}

# P03 + v2.5.1 F01 — Shared two-phase credential rotation & permanent persistence contract
# Used identically by BOTH --install-mode resume-post-bootstrap AND --install-mode reconcile --rotate-bootstrap-passwords
execute_scram_credential_rotation_and_persist() {
  local node_bin="${1:-${NODE_SYMLINK}/bin/node}"
  local psql_cmd="${2:-${PSQL_BIN}}"

  if (( INITIAL_CREDS_GENERATED == 0 )); then
    generate_initial_staging_credentials || return 1
  fi
  if (( INITIAL_CREDS_GENERATED != 1 )) || [[ ! "${PG_BOOT_PW}" =~ ^[0-9a-f]{48}$ ]]; then
    fail_abort "Missing or invalid single-source recovery credentials"
    return 1
  fi

  PW_TX_STATE="NONE"
  KEEP_PENDING_RECOVERY_ON_EXIT=0
  prepare_pending_recovery_credentials_file || return 1

  if ! rotate_postgres_role_scram_password "${PG_BOOT_PW}" "${node_bin}" "${psql_cmd}"; then
    if [[ "${PW_TX_STATE}" == "PRE_MUTATION_FAILED" ]]; then
      KEEP_PENDING_RECOVERY_ON_EXIT=0
      cleanup_pending_recovery_dir
      fail_abort "SCRAM credential rotation failed strictly BEFORE database invocation; unused pending recovery file cleaned"
      return 1
    fi
    KEEP_PENDING_RECOVERY_ON_EXIT=1
    emit_pending_recovery_notice "RECOVERY-UNCERTAIN"
    fail_abort "Stopping WITHOUT deleting pending recovery file; authorized operator inspection required before retry"
    return 1
  fi

  KEEP_PENDING_RECOVERY_ON_EXIT=1
  if ! write_persisted_split_env_files || ! verify_persisted_env_credentials_match; then
    PW_TX_STATE="PERSIST_FAILED"
    KEEP_PENDING_RECOVERY_ON_EXIT=1
    emit_pending_recovery_notice "RECOVERY-NOTICE"
    fail_abort "Permanent credential persistence/match verification failed after PostgreSQL rotation"
    return 1
  fi

  PW_TX_STATE="PERSISTED_PENDING_AUTH"
  if ! verify_live_scram_tcp_auth "${ADMIN_ENV_FILE}" "${psql_cmd}"; then
    PW_TX_STATE="AUTH_VERIFY_FAILED"
    KEEP_PENDING_RECOVERY_ON_EXIT=1
    emit_pending_recovery_notice "RECOVERY-NOTICE"
    fail_abort "Live 127.0.0.1:${PG_PORT} SCRAM-SHA-256 authentication verification failed against persisted env; pending recovery file preserved"
    return 1
  fi

  # Remove pending recovery ONLY AFTER matching permanent credentials are persisted AND live SCRAM auth is verified
  PW_TX_STATE="COMMITTED_VERIFIED_PERSISTED"
  cleanup_pending_recovery_dir
  return 0
}

# ==============================================================================
# v2.5.1 F02 — CENTRALIZED LIFECYCLE FAILURE CONTAINMENT & DEBIAN/UBUNTU
#              SERVICE ENABLEMENT AT COMPLETION BOUNDARY
# ==============================================================================
ensure_staging_manual_start_disabled() {
  local unresolved=0
  local wants_link="${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}"

  if [[ -L "${wants_link}" || -e "${wants_link}" ]]; then
    systemctl disable "${PG_SERVICE_UNIT}" >/dev/null 2>&1 || unresolved=1
    if [[ -L "${wants_link}" || -e "${wants_link}" ]]; then
      unresolved=1
    fi
  fi

  if [[ -f "${PG_CONF_DIR}/start.conf" && ! -L "${PG_CONF_DIR}/start.conf" ]]; then
    local start_eff=""
    start_eff="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "") { c++; v=$0 } } END { if (c == 1) print v; else print "INVALID:" c }' "${PG_CONF_DIR}/start.conf" 2>/dev/null || printf 'UNREADABLE')"
    if [[ "${start_eff}" != "manual" ]]; then
      safe_write_postgres_conf_file "${PG_CONF_DIR}" "start.conf" "0644" <<'EOF' || unresolved=1
# MAS V4 SL2E Managed Cluster Start Policy (Restored manual on incomplete provisioning containment)
manual
EOF
    fi
  else
    unresolved=1
  fi

  systemctl daemon-reload >/dev/null 2>&1 || unresolved=1
  return "${unresolved}"
}

contain_incomplete_provisioning_failure() {
  local reason="${1:-incomplete Stage 03 provisioning failure}"
  if (( CONTAINMENT_EXECUTED == 1 )); then
    return "${CONTAINMENT_LAST_RC}"
  fi
  if (( LIFECYCLE_CONTAINMENT_ARMED == 0 || LIFECYCLE_ACCEPTED == 1 )); then
    return 0
  fi
  case "${INSTALL_MODE}" in
    initial|resume-initial|resume-post-bootstrap) ;;
    reconcile) (( FINALIZE_INCOMPLETE == 1 )) || return 0 ;;
    *) return 0 ;;
  esac

  CONTAINMENT_EXECUTED=1
  if [[ "${PG_SERVICE_UNIT}" != "postgresql@16-mas_v4_staging.service" ]]; then
    printf '[UNRESOLVED-CONTAINMENT] Refusing containment stop on unexpected unit name: %s (reason: %s)\n' "${PG_SERVICE_UNIT}" "${reason}" >&2
    CONTAINMENT_LAST_RC=1
    return 1
  fi

  local pre_svc_st="" pre_svc_rc=0 pre_port_st="" pre_port_rc=0
  pre_svc_st="$(inspect_systemd_unit_state "${PG_SERVICE_UNIT}")" || pre_svc_rc=$?
  pre_port_st="$(inspect_tcp_port_listener_state "${PG_PORT}")" || pre_port_rc=$?

  printf '[CONTAINMENT] Incomplete provisioning failure in mode=%s stage=%s (%s); stopping ONLY %s (pre_svc=%s, pre_port=%s)\n' \
    "${INSTALL_MODE}" "${CURRENT_STAGE}" "${reason}" "${PG_SERVICE_UNIT}" "${pre_svc_st:-rc=${pre_svc_rc}}" "${pre_port_st:-rc=${pre_port_rc}}" >&2

  local stop_rc=0 autostart_rc=0
  scoped_safe_stop_staging_cluster "${reason}" || stop_rc=$?
  ensure_staging_manual_start_disabled || autostart_rc=$?

  local post_svc_st="" post_svc_rc=0 post_port_st="" post_port_rc=0 pid_present=0 start_eff="MISSING" wants_present=0
  post_svc_st="$(inspect_systemd_unit_state "${PG_SERVICE_UNIT}")" || post_svc_rc=$?
  post_port_st="$(inspect_tcp_port_listener_state "${PG_PORT}")" || post_port_rc=$?
  if [[ -e "${PG_DATA_DIR}/postmaster.pid" || -L "${PG_DATA_DIR}/postmaster.pid" ]]; then
    pid_present=1
  fi
  if [[ -f "${PG_CONF_DIR}/start.conf" && ! -L "${PG_CONF_DIR}/start.conf" ]]; then
    start_eff="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "") { c++; v=$0 } } END { if (c == 1) print v; else print "INVALID:" c }' "${PG_CONF_DIR}/start.conf" 2>/dev/null || printf 'UNREADABLE')"
  fi
  if [[ -e "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" || -L "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" ]]; then
    wants_present=1
  fi

  if (( stop_rc == 0 )) && (( autostart_rc == 0 )) && (( post_svc_rc == 1 )) && [[ "${post_svc_st}" == "INACTIVE" ]] && \
     (( post_port_rc == 1 )) && [[ "${post_port_st}" == "UNOCCUPIED" ]] && (( pid_present == 0 )) && \
     [[ "${start_eff}" == "manual" ]] && (( wants_present == 0 )); then
    CONTAINMENT_LAST_RC=0
    printf '[CONTAINMENT-VERIFIED] Scoped shutdown confirmed: %s=INACTIVE, port %s=UNOCCUPIED, postmaster.pid=absent, start.conf=manual, auto-enable=absent, unrelated services untouched.\n' \
      "${PG_SERVICE_UNIT}" "${PG_PORT}" >&2
    return 0
  fi

  CONTAINMENT_LAST_RC=1
  printf '[UNRESOLVED-CONTAINMENT] Scoped containment could NOT verify safe stopped state! stop_rc=%d autostart_rc=%d unit_state=%s(rc=%d) port_%s=%s(rc=%d) pid_present=%d start_conf=%s wants_present=%d. Manual authorized inspection of %s required before retry.\n' \
    "${stop_rc}" "${autostart_rc}" "${post_svc_st:-unknown}" "${post_svc_rc}" "${PG_PORT}" "${post_port_st:-unknown}" "${post_port_rc}" "${pid_present}" "${start_eff}" "${wants_present}" "${PG_SERVICE_UNIT}" >&2
  return 1
}

on_signal_abort() {
  local sig_rc="${1:-143}"
  local sig_name="${2:-TERM}"
  LIFECYCLE_ABORT_REASON="received SIG${sig_name} during stage ${CURRENT_STAGE}"
  printf '[SIGNAL-ABORT] [%s] Caught SIG%s (exit=%s); invoking failure-safety & containment handlers.\n' \
    "${CURRENT_STAGE}" "${sig_name}" "${sig_rc}" >&2
  exit "${sig_rc}"
}

on_script_exit() {
  local orig_rc=$?
  trap - ERR
  local contain_rc=0
  if (( LIFECYCLE_CONTAINMENT_ARMED == 1 && LIFECYCLE_ACCEPTED == 0 )); then
    contain_incomplete_provisioning_failure "${LIFECYCLE_ABORT_REASON:-unsuccessful provisioning exit=${orig_rc}}" || contain_rc=$?
  fi
  cleanup_temp_artifacts
  if (( orig_rc == 0 && contain_rc != 0 )); then
    exit 1
  fi
  exit "${orig_rc}"
}

enable_staging_autostart_on_acceptance() {
  local ctx="${INSTALL_MODE}"
  safe_write_postgres_conf_file "${PG_CONF_DIR}" "start.conf" "0644" <<'EOF' || return 1
# MAS V4 SL2E Managed Cluster Start Policy
auto
EOF

  systemctl daemon-reload || {
    fail_abort "systemctl daemon-reload failed when applying auto start policy (${ctx})"
    return 1
  }

  local enable_out="" enable_rc=0
  enable_out="$(systemctl enable "${PG_SERVICE_UNIT}" 2>&1)" || enable_rc=$?
  if (( enable_rc != 0 )); then
    if [[ "${enable_out}" == *"have no installation config"* ]]; then
      local gen_state="" gen_rc=0
      gen_state="$(systemctl is-enabled "${PG_SERVICE_UNIT}" 2>&1)" || gen_rc=$?
      gen_state="${gen_state//$'\r'/}"
      gen_state="${gen_state#"${gen_state%%[![:space:]]*}"}"
      gen_state="${gen_state%"${gen_state##*[![:space:]]}"}"
      if [[ "${gen_state}" != "enabled" && "${gen_state}" != "enabled-runtime" && "${gen_state}" != "indirect" && "${gen_state}" != "generated" ]]; then
        fail_abort "PostgreSQL unit ${PG_SERVICE_UNIT} not enabled under postgresql-generator after start.conf=auto (is-enabled='${gen_state}', rc=${gen_rc})"
        return 1
      fi
    else
      fail_abort "systemctl enable ${PG_SERVICE_UNIT} failed (rc=${enable_rc}): ${enable_out}"
      return 1
    fi
  fi

  assert_systemd_unit_active "${PG_SERVICE_UNIT}" "Post-acceptance enablement check" || return 1
  assert_tcp_port_listening "${PG_PORT}" "${PG_SERVICE_UNIT} post-acceptance listener check" || return 1
  return 0
}

install_stage03_probe_and_sudoers() {
safe_write_root_file "${PROBE_PATH}" "root:root" "0755" "0755" <<'PROBE_EOF' || return 1
#!/usr/bin/env bash
# MAS V4 SL2E Managed Read-Only Cluster Probe
set -euo pipefail
export LC_ALL=C
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

if [[ $# -ne 0 ]]; then
  printf '{"error":"NATIVE_PROBE_ARGS_FORBIDDEN"}\n' >&2
  exit 64
fi
exec </dev/null

normalize_octal_mode() {
  local raw="${1:-}"
  raw="${raw//[[:space:]]/}"
  if [[ ! "${raw}" =~ ^[0-7]{3,4}$ ]]; then
    printf 'invalid'
    return 0
  fi
  if (( ${#raw} == 3 )); then
    printf '0%s' "${raw}"
  else
    printf '%s' "${raw}"
  fi
}

SERVICE_UNIT="postgresql@16-mas_v4_staging.service"
DATA_DIR_RAW="/var/lib/postgresql/16/mas_v4_staging"
IDENTITY_FILE="/etc/mas-v4-staging/cluster-identity.json"
PG_BIN="/usr/lib/postgresql/16/bin/postgres"
PG_CTL="/usr/lib/postgresql/16/bin/pg_controldata"
PSQL_BIN="/usr/lib/postgresql/16/bin/psql"
PG_PORT=55432

OS_ID=""
OS_VERSION_ID=""
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  OS_ID="${ID:-}"
  OS_VERSION_ID="${VERSION_ID:-}"
fi
HOSTNAME_VAL="$(hostname -s 2>/dev/null || uname -n)"
ARCH_VAL="$(uname -m)"

POSTMASTER_PID="$(systemctl show -p MainPID --value "${SERVICE_UNIT}" 2>/dev/null || printf '0')"
[[ "${POSTMASTER_PID}" =~ ^[0-9]+$ ]] || POSTMASTER_PID=0

SERVICE_ACTIVE="false"
systemctl is-active --quiet "${SERVICE_UNIT}" && SERVICE_ACTIVE="true"

PG_BIN_CANON="unknown"
PG_VER_NUM="unknown"
CMDLINE_VAL=""
SERVICE_USER="unknown"
SERVICE_UID=-1
if (( POSTMASTER_PID > 0 )) && [[ -d "/proc/${POSTMASTER_PID}" ]]; then
  PG_BIN_CANON="$(readlink -f "/proc/${POSTMASTER_PID}/exe" 2>/dev/null || readlink -f "${PG_BIN}")"
  PG_VER_RAW="$("${PG_BIN_CANON}" --version 2>/dev/null || printf '')"
  if [[ "${PG_VER_RAW}" =~ PostgreSQL\)\ ([0-9]+\.[0-9]+) ]]; then
    PG_VER_NUM="${BASH_REMATCH[1]}"
  fi
  CMDLINE_VAL="$(tr '\0' ' ' < "/proc/${POSTMASTER_PID}/cmdline" 2>/dev/null | sed 's/[[:space:]]*$//' || printf '')"
  PS_USER_RAW="$(ps -o user= -p "${POSTMASTER_PID}" 2>/dev/null || printf '')"
  PS_USER_RAW="${PS_USER_RAW//[[:space:]]/}"
  [[ -n "${PS_USER_RAW}" ]] && SERVICE_USER="${PS_USER_RAW}"
  SERVICE_UID="$(awk '/^Uid:/ {if (v=="") v=$2} END {print (v=="" ? "-1" : v)}' "/proc/${POSTMASTER_PID}/status" 2>/dev/null || printf '-1')"
fi

DATA_DIR_CANON="$(readlink -f "${DATA_DIR_RAW}" 2>/dev/null || printf '')"
DATA_DIR_OWNER="$(stat -c '%U:%G' "${DATA_DIR_CANON}" 2>/dev/null || printf 'unknown:unknown')"
DATA_DIR_MODE="$(normalize_octal_mode "$(stat -c '%a' "${DATA_DIR_CANON}" 2>/dev/null || printf '')")"

PG_CTL_OUT="$("${PG_CTL}" -D "${DATA_DIR_CANON}" 2>/dev/null || printf '')"
SYS_ID_DISK="$(awk -F: '/Database system identifier:/ {gsub(/[[:space:]]+/,"",$2); if (v=="") v=$2} END {print v}' <<< "${PG_CTL_OUT}")"

LIVE_LISTEN=""
LIVE_PORT=0
UNIX_INET_PORT_RAW=""
UNIX_INET_PORT_JSON="null"
LIVE_DATADIR=""
LIVE_SYSID=""
ACTIVE_SESSIONS_JSON="[]"
if (( POSTMASTER_PID > 0 )); then
  LIVE_ROW="$(su -s /bin/sh postgres -c "${PSQL_BIN} -X -w -t -A -F '|' -U postgres -h /var/run/postgresql -p ${PG_PORT} -d postgres -c \"SELECT current_setting('listen_addresses'), current_setting('port')::int, COALESCE(inet_server_port()::text, ''), current_setting('data_directory'), (SELECT system_identifier::text FROM pg_control_system());\"" 2>/dev/null || printf '||||')"
  IFS='|' read -r LIVE_LISTEN LIVE_PORT_STR UNIX_INET_PORT_RAW LIVE_DATADIR LIVE_SYSID <<< "${LIVE_ROW}"
  [[ "${LIVE_PORT_STR}" =~ ^[0-9]+$ ]] && LIVE_PORT="${LIVE_PORT_STR}"
  [[ "${UNIX_INET_PORT_RAW}" =~ ^[0-9]+$ ]] && UNIX_INET_PORT_JSON="${UNIX_INET_PORT_RAW}"
  SESS_QUERY="SELECT COALESCE(json_agg(json_build_object('pid', pid, 'datname', COALESCE(datname, ''), 'applicationName', COALESCE(application_name, ''))), '[]'::json)::text FROM pg_stat_activity;"
  ACTIVE_SESS_OUT="$(su -s /bin/sh postgres -c "${PSQL_BIN} -X -w -t -A -U postgres -h /var/run/postgresql -p ${PG_PORT} -d postgres -c \"${SESS_QUERY}\"" 2>/dev/null || printf '[]')"
  [[ -n "${ACTIVE_SESS_OUT}" ]] && ACTIVE_SESSIONS_JSON="${ACTIVE_SESS_OUT}"
fi

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  local i c hex escaped
  for ((i=1; i<32; i++)); do
    printf -v hex '%02x' "$i"
    printf -v c '%b' "\\x${hex}"
    printf -v escaped '\\u00%s' "$hex"
    s="${s//"$c"/"$escaped"}"
  done
  printf '"%s"' "${s}"
}

SS_RAW="$(ss -H -ltnp 2>/dev/null || printf '')"
LISTENERS_JSON="["
FIRST_L=1
while read -r laddr lport lpid lproc; do
  [[ -n "${laddr}" && "${lport}" == "${PG_PORT}" ]] || continue
  [[ "${FIRST_L}" -eq 0 ]] && LISTENERS_JSON+=","
  FIRST_L=0
  LISTENERS_JSON+="{\"localAddress\":$(json_escape "${laddr}"),\"port\":${lport},\"pid\":${lpid:-null},\"process\":$(json_escape "${lproc}")}"
done < <(
  awk -v target_p=":${PG_PORT}" '
    $4 ~ target_p"$" {
      local_ep = $4
      sub(/:[^:]+$/, "", local_ep)
      pid = "null"
      proc = "unknown"
      if (match($0, /pid=[0-9]+/)) {
        pid = substr($0, RSTART+4, RLENGTH-4)
      }
      if (match($0, /\("[^"]+"/)) {
        proc = substr($0, RSTART+2, RLENGTH-3)
      }
      print local_ep, "'"${PG_PORT}"'", pid, proc
    }' <<< "${SS_RAW}"
)
LISTENERS_JSON+="]"

PS_RAW="$(ps -eo pid=,ppid=,uid= 2>/dev/null || printf '')"
CHILD_JSON="["
FIRST_CHILD=1
if (( POSTMASTER_PID > 0 )); then
  while read -r cpid cppid cuid; do
    [[ -n "${cpid}" && "${cppid}" == "${POSTMASTER_PID}" ]] || continue
    [[ "${FIRST_CHILD}" -eq 0 ]] && CHILD_JSON+=","
    FIRST_CHILD=0
    CHILD_JSON+="{\"pid\":${cpid},\"ppid\":${cppid},\"uid\":${cuid}}"
  done <<< "${PS_RAW}"
fi
CHILD_JSON+="]"

ROOT_ID_OWNER="missing"
ROOT_ID_MODE="invalid"
ROOT_ID_SYSID=""
if [[ -f "${IDENTITY_FILE}" && ! -L "${IDENTITY_FILE}" ]]; then
  ROOT_ID_OWNER="$(stat -c '%U:%G' "${IDENTITY_FILE}" 2>/dev/null || printf 'unknown:unknown')"
  ROOT_ID_MODE="$(normalize_octal_mode "$(stat -c '%a' "${IDENTITY_FILE}" 2>/dev/null || printf '')")"
  ROOT_ID_SYSID="$(awk '/"clusterSystemIdentifier"/ { s=$0; sub(/^.*:[[:space:]]*"/,"",s); sub(/".*$/,"",s); if (v=="") v=s } END { print v }' "${IDENTITY_FILE}")"
fi


printf '{"provider":"NATIVE_PG16_STAGING","hostname":%s,"osId":%s,"osVersionId":%s,"arch":%s,"pgBinaryPath":%s,"pgBinaryVersion":%s,"clusterName":"16/mas_v4_staging","serviceUnit":"postgresql@16-mas_v4_staging.service","serviceActive":%s,"serviceUser":%s,"serviceUid":%s,"canonicalDataDir":%s,"dataDirOwner":%s,"dataDirMode":%s,"postmasterPid":%s,"postmasterCmdline":%s,"liveListenAddresses":%s,"livePort":%s,"probeViaUnixSocket":true,"probeInetServerPort":%s,"liveDataDirectory":%s,"liveSystemIdentifier":%s,"actualListeners":%s,"stagingOwner":"masv4-staging","clusterSystemIdentifier":%s,"rootIdentityFile":%s,"rootIdentityOwner":%s,"rootIdentityMode":%s,"rootIdentityClusterSysId":%s,"forbidOfficialSchoolData":true,"activeSessions":%s,"childProcesses":%s}\n' \
  "$(json_escape "${HOSTNAME_VAL}")" \
  "$(json_escape "${OS_ID}")" \
  "$(json_escape "${OS_VERSION_ID}")" \
  "$(json_escape "${ARCH_VAL}")" \
  "$(json_escape "${PG_BIN_CANON}")" \
  "$(json_escape "${PG_VER_NUM}")" \
  "${SERVICE_ACTIVE}" \
  "$(json_escape "${SERVICE_USER}")" \
  "${SERVICE_UID}" \
  "$(json_escape "${DATA_DIR_CANON}")" \
  "$(json_escape "${DATA_DIR_OWNER}")" \
  "$(json_escape "${DATA_DIR_MODE}")" \
  "${POSTMASTER_PID}" \
  "$(json_escape "${CMDLINE_VAL}")" \
  "$(json_escape "${LIVE_LISTEN}")" \
  "${LIVE_PORT}" \
  "${UNIX_INET_PORT_JSON}" \
  "$(json_escape "${LIVE_DATADIR}")" \
  "$(json_escape "${LIVE_SYSID}")" \
  "${LISTENERS_JSON}" \
  "$(json_escape "${SYS_ID_DISK}")" \
  "$(json_escape "${IDENTITY_FILE}")" \
  "$(json_escape "${ROOT_ID_OWNER}")" \
  "$(json_escape "${ROOT_ID_MODE}")" \
  "$(json_escape "${ROOT_ID_SYSID}")" \
  "${ACTIVE_SESSIONS_JSON}" \
  "${CHILD_JSON}"
PROBE_EOF

assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || return 1
TEMP_SUDO_DIR="$(mktemp -d "${RUN_RUNTIME_DIR}/mas-v4-sl2e-sudoers.XXXXXX")" || { fail_abort 'mktemp failed for sudoers staging dir'; return 1; }
chmod 0700 "${TEMP_SUDO_DIR}" || { cleanup_temp_sudo_dir; fail_abort 'chmod 0700 failed on sudoers staging dir'; return 1; }
SUDOERS_CAND="${TEMP_SUDO_DIR}/candidate"
cat <<EOF > "${SUDOERS_CAND}" || { cleanup_temp_sudo_dir; fail_abort 'Failed writing candidate sudoers file'; return 1; }
Defaults!${PROBE_PATH} env_reset, !setenv, secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
${STAGING_USER} ALL=(root) NOPASSWD: ${PROBE_PATH} ""
EOF
chown root:root "${SUDOERS_CAND}" || { cleanup_temp_sudo_dir; fail_abort 'chown failed on candidate sudoers file'; return 1; }
chmod 0440 "${SUDOERS_CAND}" || { cleanup_temp_sudo_dir; fail_abort 'chmod 0440 failed on candidate sudoers file'; return 1; }
visudo -cf "${SUDOERS_CAND}" >/dev/null 2>&1 || { cleanup_temp_sudo_dir; fail_abort 'visudo -cf rejected candidate sudoers'; return 1; }
safe_write_root_file "${SUDOERS_PATH}" "root:root" "0440" "0750,0755" < "${SUDOERS_CAND}" || { cleanup_temp_sudo_dir; return 1; }
visudo -cf "${SUDOERS_PATH}" >/dev/null || { cleanup_temp_sudo_dir; fail_abort 'visudo post-install check failed'; return 1; }

cleanup_temp_sudo_dir
assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || return 1
  return 0
}

run_stage03_startup_to_acceptance_lifecycle() {
  CURRENT_STAGE="START_AND_VERIFY_SERVICE"
  if [[ "${INSTALL_MODE}" == "initial" || "${INSTALL_MODE}" == "resume-initial" || "${INSTALL_MODE}" == "resume-post-bootstrap" ]] || (( FINALIZE_INCOMPLETE == 1 )); then
    assert_cluster_not_prematurely_started || return 1
    local pre_start_eff=""
    [[ -f "${PG_CONF_DIR}/start.conf" && ! -L "${PG_CONF_DIR}/start.conf" ]] || { fail_abort "Missing ${PG_CONF_DIR}/start.conf before startup"; return 1; }
    pre_start_eff="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "") { c++; v=$0 } } END { if (c == 1) print v; else print "INVALID:" c }' "${PG_CONF_DIR}/start.conf")" || { fail_abort "Failed reading ${PG_CONF_DIR}/start.conf"; return 1; }
    [[ "${pre_start_eff}" == "manual" ]] || {
      fail_abort "Expected ${PG_CONF_DIR}/start.conf=manual prior to startup verification, got '${pre_start_eff}'"
      return 1
    }
    if [[ -e "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" || -L "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" ]]; then
      fail_abort "Pre-existing auto-start enablement symlink forbidden prior to acceptance: ${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}"
      return 1
    fi

    # Arm centralized lifecycle containment BEFORE startup attempt (start.conf stays manual until final acceptance!)
    LIFECYCLE_CONTAINMENT_ARMED=1
    LIFECYCLE_ACCEPTED=0
    CONTAINMENT_EXECUTED=0
    CONTAINMENT_LAST_RC=0
    LIFECYCLE_ABORT_REASON=""
  else
    # Reconcile preserves its separate operational deployment safety contract (no new-install containment teardown)
    LIFECYCLE_CONTAINMENT_ARMED=0
    safe_write_postgres_conf_file "${PG_CONF_DIR}" "start.conf" "0644" <<'EOF' || return 1
# MAS V4 SL2E Managed Cluster Start Policy
auto
EOF
  fi

  systemctl daemon-reload || {
    LIFECYCLE_ABORT_REASON="systemctl daemon-reload failed before cluster start"
    return 1
  }
  if [[ "${INSTALL_MODE}" == "reconcile" ]] && (( FINALIZE_INCOMPLETE == 0 )); then
    systemctl enable "${PG_SERVICE_UNIT}" >/dev/null || true
  fi
  systemctl restart "${PG_SERVICE_UNIT}" || {
    LIFECYCLE_ABORT_REASON="systemctl restart ${PG_SERVICE_UNIT} failed or ended ambiguously"
    return 1
  }
  assert_systemd_unit_active "${PG_SERVICE_UNIT}" "Post-restart cluster check" || {
    LIFECYCLE_ABORT_REASON="post-start systemd unit inspection failed"
    return 1
  }
  assert_tcp_port_listening "${PG_PORT}" "${PG_SERVICE_UNIT} active post-start listener check" || {
    LIFECYCLE_ABORT_REASON="post-start TCP listener check failed on port ${PG_PORT}"
    return 1
  }

  PG_MAINPID="$(systemctl show -p MainPID --value "${PG_SERVICE_UNIT}" 2>/dev/null || printf '0')"
  if [[ ! "${PG_MAINPID}" =~ ^[0-9]+$ ]] || (( PG_MAINPID <= 0 )); then
    LIFECYCLE_ABORT_REASON="invalid postmaster MainPID"
    fail_abort "Invalid postmaster MainPID: ${PG_MAINPID}"
    return 1
  fi
  PG_RESOLVED_CGROUP_DIR="$(resolve_systemd_cgroup_dir "${CGROUP_ROOT}" "${PG_SERVICE_UNIT}")" || {
    LIFECYCLE_ABORT_REASON="unresolved cgroup directory"
    return 1
  }
  PG_CGROUP_SUMMARY="$(verify_cgroup_limits_in_hierarchy "${CGROUP_ROOT}" "${PG_RESOLVED_CGROUP_DIR}" "${PG_SLICE}" "${PG_MAINPID}")" || {
    LIFECYCLE_ABORT_REASON="cgroup v2 limit verification failed"
    return 1
  }
  printf '[PASS] Verified nested PG16 cgroup v2 hierarchy & PID %s membership: %s\n' "${PG_MAINPID}" "${PG_CGROUP_SUMMARY}"

  CURRENT_STAGE="IDENTITY_AND_CREDENTIALS"
  SYSID_DISK="$(extract_pg_controldata_sysid "${PG_DATA_DIR}")" || { LIFECYCLE_ABORT_REASON="pg_controldata sysid extraction failed"; fail_abort "Failed extracting disk PG system_identifier"; return 1; }
  if [[ ! "${SYSID_DISK}" =~ ^[0-9]{10,25}$ ]]; then
    LIFECYCLE_ABORT_REASON="invalid disk system identifier"
    fail_abort "Invalid disk PG system_identifier: ${SYSID_DISK}"
    return 1
  fi
  verify_live_pg_identity_and_config "${SYSID_DISK}" "${PSQL_BIN}" || {
    LIFECYCLE_ABORT_REASON="live identity or config mismatch"
    return 1
  }
  printf '[PASS] Verified live PG16 identity, loopback config, scram-sha-256 policy, & sysid=%s match disk.\n' "${SYSID_DISK}"

  if [[ "${INSTALL_MODE}" == "resume-post-bootstrap" ]]; then
    CURRENT_STAGE="POST_BOOTSTRAP_CATALOG_VERIFY"
    verify_fresh_initialized_catalog_inventory "${PSQL_BIN}" || {
      LIFECYCLE_ABORT_REASON="unexpected existing databases/roles/objects in catalog"
      return 1
    }
    printf '[PASS] Verified fresh initialized catalog inventory (only postgres/template0/template1 DBs, postgres-only role, 0 user objects) BEFORE credential recovery.\n'
  fi

  if [[ "${INSTALL_MODE}" == "initial" || "${INSTALL_MODE}" == "resume-initial" || "${INSTALL_MODE}" == "resume-post-bootstrap" ]]; then
    safe_write_root_file "${IDENTITY_FILE}" "root:root" "0644" <<EOF || { LIFECYCLE_ABORT_REASON="failed persisting identity record"; return 1; }
{
  "provider": "NATIVE_PG16_STAGING",
  "clusterName": "16/${PG_CLUSTER_NAME}",
  "serviceUnit": "${PG_SERVICE_UNIT}",
  "canonicalDataDir": "${PG_DATA_DIR}",
  "stagingOwner": "${STAGING_USER}",
  "clusterSystemIdentifier": "${SYSID_DISK}",
  "forbidOfficialSchoolData": true,
  "createdAtUtc": "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
}
EOF
  fi

  if [[ "${INSTALL_MODE}" == "initial" || "${INSTALL_MODE}" == "resume-initial" ]]; then
    if (( INITIAL_CREDS_GENERATED != 1 )) || [[ ! "${PG_BOOT_PW}" =~ ^[0-9a-f]{48}$ ]]; then
      LIFECYCLE_ABORT_REASON="missing single-source credentials"
      fail_abort "Missing pre-generated single-source bootstrap credentials"
      return 1
    fi
    write_persisted_split_env_files && verify_persisted_env_credentials_match || {
      LIFECYCLE_ABORT_REASON="failed persisting initial split env credentials"
      return 1
    }
    verify_live_scram_tcp_auth "${ADMIN_ENV_FILE}" "${PSQL_BIN}" || {
      LIFECYCLE_ABORT_REASON="live TCP SCRAM auth failed after initial install"
      return 1
    }
    printf '[PASS] Persisted split env files (0640 runtime + 0600 root admin) consistent with initdb SCRAM bootstrap & verified live 127.0.0.1:%s SCRAM-SHA-256 auth.\n' "${PG_PORT}"
  elif [[ "${INSTALL_MODE}" == "resume-post-bootstrap" || "${ROTATE_BOOTSTRAP_PASSWORDS}" -eq 1 ]]; then
    execute_scram_credential_rotation_and_persist "${NODE_SYMLINK}/bin/node" "${PSQL_BIN}" || {
      LIFECYCLE_ABORT_REASON="SCRAM credential recovery/rotation or persistence failed (${PW_TX_STATE})"
      return 1
    }
    printf '[PASS] Applied client-side SCRAM-SHA-256 verifier via peer auth (zero plaintext SQL), persisted & verified split 0640/0600 env files, verified live 127.0.0.1:%s SCRAM-SHA-256 auth, & wiped pending recovery file.\n' "${PG_PORT}"
  else
    assert_strict_priv_file "${RUNTIME_ENV_FILE}" "root:${STAGING_USER}" "0640" || return 1
    assert_strict_priv_file "${ADMIN_ENV_FILE}" "root:root" "0600" || return 1
    verify_live_scram_tcp_auth "${ADMIN_ENV_FILE}" "${PSQL_BIN}" || return 1
    printf '[PASS] Preserved existing split runtime/admin credentials without rotation & verified live TCP SCRAM-SHA-256 auth.\n'
  fi

  CURRENT_STAGE="SYNTHETIC_DATABASES"
  local db_target DB_EXISTS="" db_q_rc=0 db_create_rc=0 db_verify="" db_v_rc=0
  for db_target in mas_v4_sl2_dev mas_v4_sl2_test; do
    db_q_rc=0
    DB_EXISTS="$(su -s /bin/sh postgres -c "'${PSQL_BIN}' -X -w -tAc \"SELECT count(*) FROM pg_database WHERE datname='${db_target}';\" -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres")" || db_q_rc=$?
    if (( db_q_rc != 0 )); then
      LIFECYCLE_ABORT_REASON="synthetic database existence query failed for ${db_target} (rc=${db_q_rc})"
      fail_abort "Synthetic database existence query failed for '${db_target}' (exit=${db_q_rc}); refusing to interpret query failure as absence"
      return 1
    fi
    DB_EXISTS="${DB_EXISTS//$'\r'/}"
    DB_EXISTS="${DB_EXISTS#"${DB_EXISTS%%[![:space:]]*}"}"
    DB_EXISTS="${DB_EXISTS%"${DB_EXISTS##*[![:space:]]}"}"
    if [[ "${DB_EXISTS}" != "0" && "${DB_EXISTS}" != "1" ]]; then
      LIFECYCLE_ABORT_REASON="malformed synthetic database query output for ${db_target}"
      fail_abort "Malformed synthetic database existence query result for '${db_target}': '${DB_EXISTS}' (expected '0' or '1')"
      return 1
    fi
    if [[ "${DB_EXISTS}" == "0" ]]; then
      db_create_rc=0
      su -s /bin/sh postgres -c "'${PG_CREATEDB_BIN}' -w -U postgres -h /var/run/postgresql -p '${PG_PORT}' -E UTF8 -T template0 -l C.UTF-8 '${db_target}'" || db_create_rc=$?
      if (( db_create_rc != 0 )); then
        LIFECYCLE_ABORT_REASON="createdb failed for ${db_target} (rc=${db_create_rc})"
        fail_abort "Synthetic database creation failed for '${db_target}' (exit=${db_create_rc})"
        return 1
      fi
    fi
  done
  for db_target in mas_v4_sl2_dev mas_v4_sl2_test; do
    db_v_rc=0
    db_verify="$(su -s /bin/sh postgres -c "'${PSQL_BIN}' -X -w -tAc \"SELECT count(*) FROM pg_database WHERE datname='${db_target}';\" -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres")" || db_v_rc=$?
    db_verify="${db_verify//$'\r'/}"
    db_verify="${db_verify#"${db_verify%%[![:space:]]*}"}"
    db_verify="${db_verify%"${db_verify##*[![:space:]]}"}"
    if (( db_v_rc != 0 )) || [[ "${db_verify}" != "1" ]]; then
      LIFECYCLE_ABORT_REASON="expected synthetic database ${db_target} missing after setup"
      fail_abort "Post-creation verification failed for synthetic database '${db_target}' (rc=${db_v_rc}, count='${db_verify}')"
      return 1
    fi
  done

  CURRENT_STAGE="INSTALL_PROBE_AND_SUDOERS"
  install_stage03_probe_and_sudoers || {
    LIFECYCLE_ABORT_REASON="probe or sudoers installation failed"
    return 1
  }

  CURRENT_STAGE="POST_PROVISION_VERIFY"
  local PROBE_JSON="" FINAL_USED_MIB=0 APACHE_AFTER MARIADB_AFTER SSH_AFTER
  PROBE_JSON="$(su -s /bin/sh "${STAGING_USER}" -c "sudo -n ${PROBE_PATH}")" || {
    LIFECYCLE_ABORT_REASON="live probe execution failed"
    return 1
  }
  validate_live_probe_json "${PROBE_JSON}" "${SYSID_DISK}" "${NODE_SYMLINK}/bin/node" || {
    LIFECYCLE_ABORT_REASON="live probe JSON contract failed"
    return 1
  }
  FINAL_USED_MIB="$(measure_staging_disk_usage_mib "${STAGING_HOME}" "${STAGING_LOG_DIR}" "${STAGING_SNAPSHOTS_DIR}" "${PG_CLUSTER_LOG_DIR}" "${PG_DATA_DIR}")" || {
    LIFECYCLE_ABORT_REASON="final staging disk usage inspection failed"
    return 1
  }
  if (( FINAL_USED_MIB > STAGING_DISK_BUDGET_MIB )); then
    LIFECYCLE_ABORT_REASON="final staging disk budget exceeded"
    fail_abort "Final staging disk budget exceeded: ${FINAL_USED_MIB} MiB (> ${STAGING_DISK_BUDGET_MIB} MiB)"
    return 1
  fi
  printf '[PASS] Final staging disk usage verified within budget: %d MiB / %d MiB\n' "${FINAL_USED_MIB}" "${STAGING_DISK_BUDGET_MIB}"
  printf '[PASS] Live probe output verified as %s (contract & loopback assertions passed):\n%s\n' "${STAGING_USER}" "${PROBE_JSON}"

  APACHE_AFTER="$(capture_service_state_fail_closed apache2.service)" || { LIFECYCLE_ABORT_REASON="apache2 post-check failed"; return 1; }
  MARIADB_AFTER="$(capture_service_state_fail_closed mariadb.service)" || { LIFECYCLE_ABORT_REASON="mariadb post-check failed"; return 1; }
  SSH_AFTER="$(capture_service_state_fail_closed ssh.service)" || { LIFECYCLE_ABORT_REASON="ssh post-check failed"; return 1; }
  if [[ "${APACHE_BEFORE}" == "ACTIVE" && "${APACHE_AFTER}" != "ACTIVE" ]] || \
     [[ "${MARIADB_BEFORE}" == "ACTIVE" && "${MARIADB_AFTER}" != "ACTIVE" ]] || \
     [[ "${SSH_BEFORE}" == "ACTIVE" && "${SSH_AFTER}" != "ACTIVE" ]]; then
    LIFECYCLE_ABORT_REASON="protected school service degraded"
    fail_abort "Protected school service degraded after provisioning! apache2=${APACHE_AFTER} mariadb=${MARIADB_AFTER} ssh=${SSH_AFTER}"
    return 1
  fi

  if [[ "${INSTALL_MODE}" == "initial" || "${INSTALL_MODE}" == "resume-initial" || "${INSTALL_MODE}" == "resume-post-bootstrap" ]] || (( FINALIZE_INCOMPLETE == 1 )); then
    CURRENT_STAGE="ENABLE_AUTO_START_UPON_ACCEPTANCE"
    enable_staging_autostart_on_acceptance || {
      LIFECYCLE_ABORT_REASON="post-acceptance auto-start enablement failed"
      return 1
    }
    printf '[PASS] Enabled auto-start (start.conf=auto + systemd verified) ONLY AFTER complete Stage 03 acceptance.\n'
  fi

  LIFECYCLE_ACCEPTED=1
  LIFECYCLE_CONTAINMENT_ARMED=0
  LIFECYCLE_ABORT_REASON=""
  return 0
}

# Validates effective offline PG16 config using postgres -C BEFORE first startup
verify_offline_postgres_effective_config() {
  local pg_bin="${1:-${PG_POSTGRES_BIN}}"
  local data_dir="${2:-${PG_DATA_DIR}}"
  local conf_dir="${3:-${PG_CONF_DIR}}"
  local hba_file="${conf_dir}/pg_hba.conf"

  # 1. Strict HBA rule verification (zero trust/md5/password/public bindings)
  [[ -f "${hba_file}" && ! -L "${hba_file}" ]] || { fail_abort "Missing pg_hba.conf: ${hba_file}"; return 1; }
  local bad_hba=""
  bad_hba="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 == "") next; if ($0 ~ /(^|[[:space:]])(trust|md5|password)([[:space:]]|$)/ || $0 ~ /0\.0\.0\.0|::\/0/) print $0 }' "${hba_file}")"
  if [[ -n "${bad_hba}" ]]; then
    fail_abort "Unsafe authentication or non-loopback rule in ${hba_file}: ${bad_hba}"
    return 1
  fi
  grep -qE '^local[[:space:]]+all[[:space:]]+postgres[[:space:]]+peer([[:space:]]|$)' "${hba_file}" || { fail_abort "Missing required local peer rule for postgres in ${hba_file}"; return 1; }
  grep -qE '^host[[:space:]]+all[[:space:]]+all[[:space:]]+127\.0\.0\.1/32[[:space:]]+scram-sha-256([[:space:]]|$)' "${hba_file}" || { fail_abort "Missing required 127.0.0.1/32 scram-sha-256 rule in ${hba_file}"; return 1; }

  # 2. Offline effective parameter inspection via postgres -C under postgres identity
  local pair pname pexp pgot prc
  for pair in \
    "listen_addresses=127.0.0.1" \
    "port=${PG_PORT}" \
    "password_encryption=scram-sha-256" \
    "unix_socket_directories=/var/run/postgresql" \
    "data_directory=${data_dir}" \
    "hba_file=${hba_file}" \
    "logging_collector=on" \
    "log_directory=${PG_CLUSTER_LOG_DIR}" \
    "ssl=off"; do
    pname="${pair%%=*}"
    pexp="${pair#*=}"
    prc=0
    pgot="$(su -s /bin/sh postgres -c "'${pg_bin}' -D '${data_dir}' -c config_file='${conf_dir}/postgresql.conf' -C '${pname}'" 2>&1)" || prc=$?
    pgot="${pgot//$'\r'/}"
    pgot="${pgot#"${pgot%%[![:space:]]*}"}"
    pgot="${pgot%"${pgot##*[![:space:]]}"}"
    if (( prc != 0 )) || [[ "${pgot}" != "${pexp}" ]]; then
      fail_abort "Offline postgres -C ${pname} verification failed: expected='${pexp}', actual='${pgot}' (rc=${prc})"
      return 1
    fi
  done
  return 0
}

# Validates staged systemd slice & drop-in limit files BEFORE daemon-reload/start
verify_staged_systemd_limits_config() {
  local sys_dir="${1:-${SYSTEMD_DIR}}"
  local pg_slice_f="${sys_dir}/${PG_SLICE}"
  local run_slice_f="${sys_dir}/${RUNNER_SLICE}"
  local dropin_f="${sys_dir}/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf"

  local f
  for f in "${pg_slice_f}" "${run_slice_f}" "${dropin_f}"; do
    assert_strict_priv_file "${f}" "root:root" "0644" "0755" || return 1
    local req
    for req in "MemoryAccounting=true" "CPUAccounting=true" "TasksAccounting=true" "MemoryHigh=1280M" "MemoryMax=1536M" "CPUQuota=200%" "TasksMax=256"; do
      grep -Fxq "${req}" "${f}" || { fail_abort "Missing required cgroup limit '${req}' in ${f}"; return 1; }
    done
  done
  grep -Fxq "Slice=${PG_SLICE}" "${dropin_f}" || { fail_abort "Missing Slice=${PG_SLICE} in ${dropin_f}"; return 1; }
  grep -Fxq "OOMPolicy=kill" "${dropin_f}" || { fail_abort "Missing OOMPolicy=kill in ${dropin_f}"; return 1; }
  return 0
}

# Verifies live PG identity & runtime settings via local peer socket BEFORE any SQL mutations
verify_live_pg_identity_and_config() {
  local expected_sysid="$1"
  local psql_cmd="${2:-${PSQL_BIN}}"
  local live_row="" rc=0
  live_row="$(su -s /bin/sh postgres -c "'${psql_cmd}' -X -w -t -A -F '|' -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres -c \"SELECT current_setting('listen_addresses'), current_setting('port'), current_setting('data_directory'), current_setting('password_encryption'), (SELECT system_identifier::text FROM pg_control_system());\"" 2>&1)" || rc=$?
  live_row="${live_row//$'\r'/}"
  if (( rc != 0 )); then
    fail_abort "Live local peer inspection query failed (rc=${rc})"
    return 1
  fi
  local l_addr l_port l_dir l_enc l_sysid
  IFS='|' read -r l_addr l_port l_dir l_enc l_sysid <<< "${live_row}"
  if [[ "${l_addr}" != "127.0.0.1" || "${l_port}" != "${PG_PORT}" || "${l_dir}" != "${PG_DATA_DIR}" || "${l_enc}" != "scram-sha-256" || "${l_sysid}" != "${expected_sysid}" ]]; then
    fail_abort "Live PG config/identity mismatch: listen=${l_addr} port=${l_port} datadir=${l_dir} enc=${l_enc} sysid=${l_sysid} (expected_sysid=${expected_sysid})"
    return 1
  fi
  return 0
}

# P02/P03 — Post-start catalog gate for resume-post-bootstrap BEFORE any credential change:
# Confirms strictly fresh initialized cluster (only postgres/template0/template1 DBs, only postgres non-system role, 0 user objects)
verify_fresh_initialized_catalog_inventory() {
  local psql_cmd="${1:-${PSQL_BIN}}"
  local dbs="" roles="" obj_cnt="" rc=0
  dbs="$(su -s /bin/sh postgres -c "'${psql_cmd}' -X -w -t -A -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres -c \"SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database;\"" 2>&1)" || rc=$?
  dbs="${dbs//$'\r'/}"
  if (( rc != 0 )) || [[ "${dbs}" != "postgres,template0,template1" ]]; then
    fail_abort "Post-bootstrap catalog check failed: unexpected database list '${dbs}' (expected 'postgres,template0,template1', rc=${rc})"
    return 1
  fi
  roles="$(su -s /bin/sh postgres -c "'${psql_cmd}' -X -w -t -A -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres -c \"SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'pg_%';\"" 2>&1)" || rc=$?
  roles="${roles//$'\r'/}"
  if (( rc != 0 )) || [[ "${roles}" != "postgres" ]]; then
    fail_abort "Post-bootstrap catalog check failed: unexpected non-system roles '${roles}' (expected 'postgres', rc=${rc})"
    return 1
  fi
  obj_cnt="$(su -s /bin/sh postgres -c "'${psql_cmd}' -X -w -t -A -U postgres -h /var/run/postgresql -p '${PG_PORT}' -d postgres -c \"SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND c.relkind IN ('r','p','v','m','S');\"" 2>&1)" || rc=$?
  obj_cnt="${obj_cnt//$'\r'/}"
  if (( rc != 0 )) || [[ "${obj_cnt}" != "0" ]]; then
    fail_abort "Post-bootstrap catalog check failed: unexpected user objects count='${obj_cnt}' in postgres DB (expected '0', rc=${rc})"
    return 1
  fi
  return 0
}

resolve_systemd_cgroup_dir() {
  local cgroup_root="$1"
  local unit_name="$2"
  assert_no_symlink_chain "${cgroup_root}" || return 1
  [[ -d "${cgroup_root}" ]] || { fail_abort "Missing cgroup root: ${cgroup_root}"; return 1; }

  local cg_rel
  cg_rel="$(systemctl show -p ControlGroup --value "${unit_name}" 2>/dev/null || printf '')"
  cg_rel="${cg_rel//$'\r'/}"
  cg_rel="${cg_rel%$'\n'}"
  if [[ -z "${cg_rel}" || "${cg_rel}" != /* ]]; then
    fail_abort "systemd returned empty or non-absolute ControlGroup for ${unit_name}: '${cg_rel}'"
    return 1
  fi
  case "${cg_rel}/" in
    *"/../"*|*"/./"*|*"//"*)
      fail_abort "Unsafe ControlGroup path for ${unit_name}: '${cg_rel}'"
      return 1
      ;;
  esac
  local full_dir="${cgroup_root}${cg_rel}"
  assert_no_symlink_chain "${full_dir}" || return 1
  [[ -d "${full_dir}" ]] || { fail_abort "Resolved cgroup directory missing: ${full_dir}"; return 1; }
  printf '%s' "${full_dir}"
}

parse_cpu_max_ok() {
  local raw="${1:-}"
  raw="${raw//$'\r'/}"
  if [[ "${raw}" =~ ^max[[:space:]]+[0-9]+$ ]]; then
    return 2
  fi
  if [[ "${raw}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
    local quota="${BASH_REMATCH[1]}"
    local period="${BASH_REMATCH[2]}"
    if (( period <= 0 || quota <= 0 )); then
      return 1
    fi
    if (( quota > 2 * period )); then
      return 1
    fi
    return 0
  fi
  return 1
}

verify_cgroup_limits_in_hierarchy() {
  local cgroup_root="$1"
  local target_dir="$2"
  local expected_slice_segment="$3"
  local proc_pid="${4:-0}"

  assert_no_symlink_chain "${cgroup_root}" || return 1
  assert_no_symlink_chain "${target_dir}" || return 1
  [[ -d "${target_dir}" ]] || { fail_abort "Target cgroup dir missing: ${target_dir}"; return 1; }

  local root_canon target_canon
  root_canon="$(readlink -f "${cgroup_root}")"
  target_canon="$(readlink -f "${target_dir}")"
  if [[ "${target_canon}" != "${root_canon}/"* ]]; then
    fail_abort "Resolved cgroup '${target_canon}' is outside cgroup root '${root_canon}'"
    return 1
  fi
  local rel_under_root="${target_canon#"${root_canon}"}"
  case "/${rel_under_root}/" in
    *"/${expected_slice_segment}/"*) ;;
    *)
      fail_abort "Cgroup path '${rel_under_root}' does NOT reside under slice '${expected_slice_segment}'"
      return 1
      ;;
  esac

  if [[ "${proc_pid}" =~ ^[0-9]+$ ]] && (( proc_pid > 0 )); then
    local proc_cg_file="/proc/${proc_pid}/cgroup"
    [[ -r "${proc_cg_file}" ]] || { fail_abort "Unreadable ${proc_cg_file}"; return 1; }
    local proc_cg_rel
    proc_cg_rel="$(awk -F: '$1=="0" {if (v=="") v=$3} END {print v}' "${proc_cg_file}")"
    if [[ -z "${proc_cg_rel}" || "${proc_cg_rel}" != "${rel_under_root}" ]]; then
      case "/${proc_cg_rel}/" in
        *"/${expected_slice_segment}/"*) ;;
        *)
          fail_abort "Process PID ${proc_pid} cgroup '${proc_cg_rel}' does NOT match slice '${expected_slice_segment}'"
          return 1
          ;;
      esac
    fi
  fi

  local eff_mem=""
  local eff_pids=""
  local eff_cpu=""
  local eff_cpu_num=""
  local eff_cpu_den=""

  local cur="${target_canon}"
  while [[ "${cur}" != "${root_canon}" && "${cur}" == "${root_canon}/"* ]]; do
    if [[ -r "${cur}/memory.max" ]]; then
      local mraw
      mraw="$(tr -d '[:space:]' < "${cur}/memory.max" 2>/dev/null || printf '')"
      if [[ "${mraw}" == "max" ]]; then
        :
      elif [[ "${mraw}" =~ ^[0-9]+$ ]] && (( mraw > 0 )); then
        if [[ -z "${eff_mem}" ]] || (( mraw < eff_mem )); then
          eff_mem="${mraw}"
        fi
      else
        fail_abort "Malformed or zero memory.max at ${cur}: '${mraw}'"
        return 1
      fi
    fi

    if [[ -r "${cur}/pids.max" ]]; then
      local praw
      praw="$(tr -d '[:space:]' < "${cur}/pids.max" 2>/dev/null || printf '')"
      if [[ "${praw}" == "max" ]]; then
        :
      elif [[ "${praw}" =~ ^[0-9]+$ ]] && (( praw > 0 )); then
        if [[ -z "${eff_pids}" ]] || (( praw < eff_pids )); then
          eff_pids="${praw}"
        fi
      else
        fail_abort "Malformed or zero pids.max at ${cur}: '${praw}'"
        return 1
      fi
    fi

    if [[ -r "${cur}/cpu.max" ]]; then
      local craw="" c_rc=0
      IFS= read -r craw < "${cur}/cpu.max" || true
      parse_cpu_max_ok "${craw}" || c_rc=$?
      if (( c_rc == 1 )); then
        fail_abort "Malformed or excessive cpu.max (> 2 CPU) at ${cur}: '${craw}'"
        return 1
      elif (( c_rc == 0 )) && [[ "${craw}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
        local cnum="${BASH_REMATCH[1]}"
        local cden="${BASH_REMATCH[2]}"
        if [[ -z "${eff_cpu}" ]] || (( cnum * eff_cpu_den < eff_cpu_num * cden )); then
          eff_cpu="${craw}"
          eff_cpu_num="${cnum}"
          eff_cpu_den="${cden}"
        fi
      fi
    fi

    cur="$(dirname "${cur}")"
  done

  if [[ -z "${eff_mem}" ]] || (( eff_mem <= 0 || eff_mem > CGROUP_MEM_CEILING )); then
    fail_abort "Effective memory.max missing, unlimited, or exceeds ${CGROUP_MEM_CEILING} B under ${rel_under_root} (got: '${eff_mem:-none}')"
    return 1
  fi
  if [[ -z "${eff_cpu}" ]] || (( eff_cpu_num <= 0 || eff_cpu_den <= 0 || eff_cpu_num > 2 * eff_cpu_den )); then
    fail_abort "Effective cpu.max missing, unlimited, or exceeds 2 CPUs under ${rel_under_root} (got: '${eff_cpu:-none}')"
    return 1
  fi
  if [[ -z "${eff_pids}" ]] || (( eff_pids <= 0 || eff_pids > CGROUP_PIDS_CEILING )); then
    fail_abort "Effective pids.max missing, unlimited, or exceeds ${CGROUP_PIDS_CEILING} under ${rel_under_root} (got: '${eff_pids:-none}')"
    return 1
  fi

  printf 'memory.max=%s|cpu.max=%s|pids.max=%s|cgroup=%s' "${eff_mem}" "${eff_cpu}" "${eff_pids}" "${rel_under_root}"
  return 0
}

# ==============================================================================
# STRUCTURED 4-SECTION READ-ONLY DRY-RUN AUDIT (ZERO MUTATIONS)
# ==============================================================================
run_stage03_dry_run_audit() {
  local requested_mode="${1:-}"
  local rotate_pw="${2:-0}"
  local uid_now
  uid_now="$(id -u)"

  local -a verified=()
  local -a deferred=()
  local -a blockers=()
  local -a not_exec=()

  CURRENT_STAGE="DRY_RUN_AUDIT"

  # 1. PG 16 binary & SL2E-R01 16/main guard
  if [[ -x "${PG_POSTGRES_BIN}" && ! -L "${PG_POSTGRES_BIN}" ]]; then
    verified+=("PostgreSQL 16 binary executable: ${PG_POSTGRES_BIN}")
  else
    blockers+=("Missing or invalid PostgreSQL 16 binary: ${PG_POSTGRES_BIN}")
  fi

  if [[ ! -e "${PG_MAIN_FORBIDDEN_DIR}" && ! -L "${PG_MAIN_FORBIDDEN_DIR}" ]]; then
    verified+=("SL2E-R01 guard: forbidden ${PG_MAIN_FORBIDDEN_DIR} is absent")
  else
    blockers+=("SL2E-R01 VIOLATION: ${PG_MAIN_FORBIDDEN_DIR} exists!")
  fi

  local guard_err=""
  if guard_err="$(verify_pg_common_disable_main_guard 2>&1)"; then
    verified+=("postgresql-common guard verified (${PG_DISABLE_MAIN_CONF} + create_main_cluster disabled + ACL clean)")
  else
    blockers+=("${guard_err}")
  fi

  # 2. Approved Node.js runtime symlink chain
  local node_info=""
  if node_info="$(verify_approved_node_runtime "${OS_OPT_DIR}" "${NODE_ROOT_DIR}" "${NODE_RUNTIME_DIR}" "${NODE_SYMLINK}" 2>&1)"; then
    verified+=("Approved Node.js 24 LTS runtime chain & ACL verified: ${node_info}")
  else
    blockers+=("${node_info}")
  fi

  # 3. Kernel cgroup v2 & controllers
  local cg_fstype
  cg_fstype="$(stat -fc %T "${CGROUP_ROOT}" 2>/dev/null || printf 'unknown')"
  if [[ "${cg_fstype}" == "cgroup2fs" ]]; then
    verified+=("cgroup v2 filesystem active: ${CGROUP_ROOT} (${cg_fstype})")
  else
    blockers+=("cgroup2fs required at ${CGROUP_ROOT}, detected: ${cg_fstype}")
  fi
  if [[ -r "${CGROUP_ROOT}/cgroup.controllers" ]]; then
    local req_ctrl ctrl_content
    ctrl_content="$(cat "${CGROUP_ROOT}/cgroup.controllers" 2>/dev/null || printf '')"
    for req_ctrl in memory cpu pids; do
      if [[ " ${ctrl_content} " == *" ${req_ctrl} "* ]]; then
        verified+=("cgroup v2 controller present: ${req_ctrl}")
      else
        blockers+=("Missing cgroup v2 controller: ${req_ctrl}")
      fi
    done
  else
    blockers+=("Unreadable cgroup controllers file: ${CGROUP_ROOT}/cgroup.controllers")
  fi

  # 4. OS Root Parent Directories (Policy 1) & Root-Anchored Targets (logs, snapshots, PG cluster logs)
  local parent_check parent_err=""
  for parent_check in "${OS_ETC_DIR}:0755" "${OS_VAR_LIB_DIR}:0755" "${SUDOERS_DIR}:0750,0755" "${SYSTEMD_DIR}:0755"; do
    local p_path="${parent_check%%:*}"
    local p_modes="${parent_check##*:}"
    if parent_err="$(assert_os_root_parent_dir "${p_path}" "${p_modes}" 2>&1)"; then
      verified+=("OS root parent verified (root:root, allowed=${p_modes}, no-symlink, ACL clean): ${p_path}")
    else
      blockers+=("${parent_err}")
    fi
  done

  local anchored_pair a_label a_path a_parent
  for anchored_pair in \
    "Staging app logs:${STAGING_LOG_DIR}" \
    "Immutable snapshots (R02):${STAGING_SNAPSHOTS_DIR}" \
    "Isolated PG16 cluster logs (R04):${PG_CLUSTER_LOG_DIR}"; do
    a_label="${anchored_pair%%:*}"
    a_path="${anchored_pair#*:}"
    case "${a_path}" in
      /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*|"${STAGING_HOME}"|"${STAGING_HOME}"/*)
        blockers+=("Unsafe ancestor for ${a_label}: ${a_path} (must live directly under root:root 0755 /var/lib, outside /var/log and ${STAGING_HOME})")
        ;;
      *)
        a_parent="$(dirname "${a_path}")"
        if parent_err="$(assert_os_root_parent_dir "${a_parent}" "0755" 2>&1)"; then
          verified+=("${a_label} target ${a_path} anchored under verified root:root 0755 parent ${a_parent}")
        else
          blockers+=("${a_label} parent check failed for ${a_path}: ${parent_err}")
        fi
        ;;
    esac
  done

  # 5. Policy 2: /usr/local/libexec (safe missing in dry-run, NEVER created in dry-run)
  local probe_dir_state=""
  if probe_dir_state="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 0 2>&1)"; then
    verified+=("Privileged executable parent ${PROBE_DIR} status: ${probe_dir_state} (read-only; not mutated in dry-run)")
  else
    blockers+=("${probe_dir_state}")
  fi

  # 6. Policy 3 + R04: PostgreSQL package-managed directories & hardened package log boundary audit
  local pg_etc_state="" pg_var_state="" pg_log_state=""
  if pg_etc_state="$(assert_pg_pkg_version_dir_or_missing "${PG_BASE_ETC_DIR}" "${PG_VERSION_ETC_DIR}" "etc" 2>&1)"; then
    verified+=("PG package config boundary verified (${PG_BASE_ETC_DIR} -> ${PG_VERSION_ETC_DIR}=${pg_etc_state}, policy=postgres:postgres 0755)")
  else
    blockers+=("${pg_etc_state}")
  fi
  if pg_var_state="$(assert_pg_pkg_version_dir_or_missing "${PG_BASE_VAR_DIR}" "${PG_VERSION_VAR_DIR}" "var" 2>&1)"; then
    verified+=("PG package data boundary verified (${PG_BASE_VAR_DIR} -> ${PG_VERSION_VAR_DIR}=${pg_var_state}, policy=root:root|postgres:postgres 0755)")
  else
    blockers+=("${pg_var_state}")
  fi
  if pg_log_state="$(assert_pg_daemon_log_dir "${PG_LOG_DIR}" 2>&1)"; then
    verified+=("PG package log boundary audited with parent ACL + group trust (${PG_LOG_DIR}=${pg_log_state})")
  else
    blockers+=("${pg_log_state}")
  fi

  # 6b. F03: Required Stage 03 executables, PG16 initdb bootstrap options, /run trust chain, residual dirs, identities, & systemd state
  local cmd_err="" req_sbin=0
  (( uid_now == 0 )) && req_sbin=1
  if cmd_err="$(verify_required_stage03_commands "${req_sbin}" 2>&1)"; then
    verified+=("Required Stage 03 executables present (openssl, pg_createcluster, pg_lsclusters, canonical PG16 psql, createdb, initdb, pg_controldata, systemctl, visudo, ss, ps, useradd, etc.)")
  else
    blockers+=("${cmd_err}")
  fi

  local psql_cap=""
  if psql_cap="$(verify_canonical_pg16_psql_client "${PSQL_BIN}" 1 2>&1)"; then
    verified+=("Canonical PostgreSQL 16 psql client verified (read-only): ${psql_cap}")
  else
    blockers+=("${psql_cap}")
  fi

  local boot_cap=""
  if boot_cap="$(verify_pg_bootstrap_capabilities 2>&1)"; then
    verified+=("PostgreSQL 16 bootstrap capabilities verified (read-only): ${boot_cap}")
  else
    blockers+=("${boot_cap}")
  fi

  local run_err=""
  if run_err="$(assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" 2>&1)"; then
    verified+=("Trusted runtime parent ${RUN_RUNTIME_DIR} verified (root:root, 0755, no-symlink chain, ACL clean)")
  else
    blockers+=("Trusted runtime parent check failed for ${RUN_RUNTIME_DIR}: ${run_err}")
  fi

  local res_err=""
  if res_err="$(assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" 2>&1)"; then
    verified+=("Zero residual ${RUN_RUNTIME_DIR}/mas-v4-sl2e-* bootstrap/pgpass/sudoers artifacts")
  else
    blockers+=("${res_err}")
  fi

  local id_err=""
  if id_err="$(verify_required_admin_and_service_identities 2>&1)"; then
    verified+=("Required administrative & service identities verified (root uid/gid=0, postgres user/group, syslog group; worker excluded)")
  else
    blockers+=("${id_err}")
  fi

  local crit_svc crit_st="" crit_rc=0
  for crit_svc in apache2.service mariadb.service ssh.service; do
    crit_rc=0
    crit_st="$(inspect_systemd_unit_state "${crit_svc}")" || crit_rc=$?
    if (( crit_rc == 0 )) && [[ "${crit_st}" == "ACTIVE" ]]; then
      verified+=("Essential host service active (systemd verified): ${crit_svc}")
    elif (( crit_rc == 2 )) || [[ "${crit_st}" == INSPECTION_FAILED:* ]]; then
      blockers+=("systemd inspection FAILED for essential service ${crit_svc}: ${crit_st:-rc=${crit_rc}}")
    else
      blockers+=("Essential host service ${crit_svc} is not active (state=${crit_st:-rc=${crit_rc}})")
    fi
  done

  # 7. Mode-specific read-only readiness audit
  local effective_mode="${requested_mode}"
  if [[ -z "${effective_mode}" ]]; then
    if [[ -e "${IDENTITY_FILE}" ]]; then
      effective_mode="reconcile"
    elif [[ -d "${PG_DATA_DIR}" || -d "${PG_CONF_DIR}" ]]; then
      effective_mode="resume-post-bootstrap"
    elif id "${STAGING_USER}" >/dev/null 2>&1; then
      effective_mode="resume-initial"
    else
      effective_mode="initial"
    fi
  fi

  if [[ "${effective_mode}" == "initial" || "${effective_mode}" == "resume-initial" || "${effective_mode}" == "resume-post-bootstrap" ]]; then
    local stg_svc stg_st="" stg_rc=0
    for stg_svc in "${PG_SERVICE_UNIT}" "${PG_SLICE}" "${RUNNER_SLICE}"; do
      stg_rc=0
      stg_st="$(inspect_systemd_unit_state "${stg_svc}")" || stg_rc=$?
      if (( stg_rc == 1 )) && [[ "${stg_st}" == "INACTIVE" ]]; then
        verified+=("Staging unit verified INACTIVE (systemd inspected): ${stg_svc}")
      elif (( stg_rc == 2 )) || [[ "${stg_st}" == INSPECTION_FAILED:* ]]; then
        blockers+=("systemd inspection FAILED for staging unit ${stg_svc}: ${stg_st:-rc=${stg_rc}} (refusing to assume inactive)")
      else
        blockers+=("Staging unit ${stg_svc} is unexpectedly not inactive (state=${stg_st:-rc=${stg_rc}})")
      fi
    done
  else
    local rec_pg_st="" rec_pg_rc=0
    rec_pg_st="$(inspect_systemd_unit_state "${PG_SERVICE_UNIT}")" || rec_pg_rc=$?
    if (( rec_pg_rc == 2 )) || [[ "${rec_pg_st}" == INSPECTION_FAILED:* ]]; then
      blockers+=("systemd inspection FAILED for ${PG_SERVICE_UNIT}: ${rec_pg_st:-rc=${rec_pg_rc}}")
    else
      verified+=("Reconcile target unit systemd state inspected: ${PG_SERVICE_UNIT}=${rec_pg_st}")
    fi
  fi

  if [[ "${effective_mode}" == "initial" ]]; then
    local coll_err=""
    if coll_err="$(verify_initial_install_no_collisions 2>&1)"; then
      verified+=("Initial-install collision & port check clean (user/group/paths/obsolete log & snapshot dirs/ports 5432,${PG_PORT},${APP_PORT})")
    else
      blockers+=("${coll_err}")
    fi
  elif [[ "${effective_mode}" == "resume-initial" ]]; then
    if (( rotate_pw == 1 )); then
      blockers+=("--rotate-bootstrap-passwords is not valid with --install-mode resume-initial")
    elif (( uid_now == 0 )); then
      local ri_err=""
      if ri_err="$(verify_resume_initial_prerequisites 2>&1)"; then
        verified+=("Full root resume-initial pre-mutation audit passed (verified existing account & 7 dirs, zero foreign/PG artifacts, zero procs/listeners, school services active)")
      else
        blockers+=("${ri_err}")
      fi
    else
      deferred+=("Resume-initial privileged audit (0750 directory contents, ACLs on staging home/pglogs, process check, pg_lsclusters, & root contract check) requires root (current uid=${uid_now})")
    fi
  elif [[ "${effective_mode}" == "resume-post-bootstrap" ]]; then
    if (( rotate_pw == 1 )); then
      blockers+=("--rotate-bootstrap-passwords is not valid with --install-mode resume-post-bootstrap")
    elif (( uid_now == 0 )); then
      local rpb_err=""
      if rpb_err="$(verify_resume_post_bootstrap_prerequisites 2>&1)"; then
        verified+=("Full root resume-post-bootstrap pre-mutation audit passed (verified stopped 16/mas_v4_staging cluster, pg_control shut down, conf/log symlink inventory, zero downstream artifacts, zero procs/listeners)")
      else
        blockers+=("${rpb_err}")
      fi
    else
      deferred+=("Resume-post-bootstrap privileged audit (0700 PG_DATA_DIR, pg_controldata, 0700 conf.d, 0750 dir contents, package log symlink, process check) requires root (current uid=${uid_now})")
    fi
  else
    if (( uid_now == 0 )); then
      local rec_err=""
      if rec_err="$(verify_reconcile_prerequisites_before_mutation "${rotate_pw}" 2>&1)"; then
        verified+=("Full root reconcile pre-mutation audit passed (user, dirs, ACLs, managed markers, credentials, sysid)")
      else
        blockers+=("${rec_err}")
      fi
    else
      deferred+=("Reconcile privileged audit (0600 ${ADMIN_ENV_FILE}, 0700 ${PG_DATA_DIR}, pg_controldata sysid, managed PG configs) requires root (current uid=${uid_now})")
    fi
  fi

  if (( uid_now != 0 )); then
    deferred+=("Root privilege check (uid=0) required for --execute (current uid=${uid_now})")
    deferred+=("Full listener PID ownership audit via 'ss -H -ltnp' requires root")
    deferred+=("Privileged 'visudo -cf' validation and /etc/sudoers.d write require root")
    deferred+=("Live PostgreSQL cluster creation/start, systemd daemon-reload, and cgroup enforcement require root")
  fi

  if [[ "${effective_mode}" == "resume-post-bootstrap" ]]; then
    not_exec+=("Reuse verified stopped cluster ${PG_VERSION}/${PG_CLUSTER_NAME} & existing account/dirs (ZERO initdb, pg_createcluster, deletion, or broad chown/chmod)")
    not_exec+=("Offline metadata cannot prove empty user tables; live initial catalog verification (postgres/template0/template1 DBs, postgres-only non-system role, 0 user objects) deferred to restricted loopback+peer startup BEFORE credential recovery")
    not_exec+=("Recover lost bootstrap password via local peer auth using client-side RFC 7677 SCRAM-SHA-256 verifier (zero plaintext SQL log; pending root-only /run recovery file wiped upon admin env persistence)")
  elif [[ "${effective_mode}" == "resume-initial" ]]; then
    not_exec+=("Reuse verified account ${STAGING_USER} & 7 pre-created directories (non-destructive; no account deletion, cluster drop, or recursive removal)")
    not_exec+=("Generate single-source CSPRNG credentials & run pg_createcluster --start-conf=manual with short-lived /run --pwfile (actual pg_createcluster->initdb package handoff cannot be proven without live --execute)")
  else
    not_exec+=("Create ${PROBE_DIR} if missing (deferred to --execute)")
    not_exec+=("Create OS user/group ${STAGING_USER} (/usr/sbin/nologin) and directories (${STAGING_HOME}, ${STAGING_RELEASES_DIR}, ${STAGING_SNAPSHOTS_DIR}, ${STAGING_LOG_DIR}, ${PG_CLUSTER_LOG_DIR}, ${STAGING_ENV_DIR})")
    not_exec+=("Generate single-source CSPRNG credentials & run pg_createcluster --start-conf=manual with short-lived /run --pwfile (actual pg_createcluster->initdb package handoff cannot be proven without live --execute)")
  fi
  not_exec+=("Install immutable root-owned contract copy (${INSTALLED_CONTRACT_FILE} 0644 root:root)")
  not_exec+=("Write postgres-owned 10-mas-v4-staging.conf & pg_hba.conf + offline postgres -C validation BEFORE first start, keep start.conf=manual during verification, start ${PG_SERVICE_UNIT}, & set start.conf=auto + enable ONLY after full acceptance")
  not_exec+=("Persist split credentials (${RUNTIME_ENV_FILE} 0640, ${ADMIN_ENV_FILE} 0600), verify live TCP SCRAM-SHA-256 auth, & create synthetic DBs")
  not_exec+=("Install fixed-input probe (${PROBE_PATH}) and sudoers rule (${SUDOERS_PATH}), & validate live probe JSON")

  printf '\n=== [VERIFIED_PREREQUISITES] (%d) ===\n' "${#verified[@]}"
  local item
  for item in "${verified[@]}"; do
    printf '  [PASS] %s\n' "${item}"
  done

  printf '\n=== [DEFERRED_PRIVILEGED_CHECKS] (%d) ===\n' "${#deferred[@]}"
  if (( ${#deferred[@]} == 0 )); then
    printf '  (none — dry-run executed with root privileges)\n'
  else
    for item in "${deferred[@]}"; do
      printf '  [DEFERRED] %s\n' "${item}"
    done
  fi

  printf '\n=== [BLOCKING_CONDITIONS] (%d) ===\n' "${#blockers[@]}"
  if (( ${#blockers[@]} == 0 )); then
    printf '  (none)\n'
  else
    for item in "${blockers[@]}"; do
      printf '  [BLOCKER] %s\n' "${item}"
    done
  fi

  printf '\n=== [NOT_EXECUTED_OPERATIONS] (%d) ===\n' "${#not_exec[@]}"
  for item in "${not_exec[@]}"; do
    printf '  [SKIPPED-DRY-RUN] %s\n' "${item}"
  done

  printf '\nDRY_RUN_EFFECTIVE_MODE=%s\n' "${effective_mode}"
  printf 'DRY_RUN_VERIFIED_COUNT=%d\n' "${#verified[@]}"
  printf 'DRY_RUN_DEFERRED_COUNT=%d\n' "${#deferred[@]}"
  printf 'DRY_RUN_BLOCKER_COUNT=%d\n' "${#blockers[@]}"
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'

  if (( ${#blockers[@]} > 0 )); then
    printf 'SL2E_STAGE3_DRY_RUN_RESULT=BLOCKED\n'
    return 1
  fi
  printf 'SL2E_STAGE3_DRY_RUN_RESULT=PASS_DRY_RUN_ONLY\n'
  return 0
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${SL2E_ALLOW_SOURCE:-0}" == "1" ]]; then
  return 0
fi

trap 'on_err_diag $? $LINENO "$BASH_COMMAND"' ERR

_cli_fail_abort() {
  fail_abort "$1" || true
  exit 1
}

load_sl2e_paths_contract || exit 1

EXECUTE_PROVISION=0
INSTALL_MODE=""
CONFIRM_MAINT_WINDOW=0
ROTATE_BOOTSTRAP_PASSWORDS=0

trap on_script_exit EXIT
trap 'on_signal_abort 130 INT' INT
trap 'on_signal_abort 143 TERM' TERM

usage() {
  cat <<'EOF'
Usage: sl2e-03-provision-isolated-cluster-and-cgroups.sh [options]
  --dry-run                                        Read-only 4-section prerequisite & readiness audit without mutating system (default)
  --execute                                        Perform provisioning or verified recovery/reconcile (requires root + --confirm-maintenance-window + --install-mode)
  --install-mode <initial|resume-initial|resume-post-bootstrap|reconcile> Select clean install, pre-cluster resume, verified post-bootstrap cluster recovery, or verified reconcile
  --confirm-maintenance-window                     Mandatory attestation of exam-free maintenance window
  --finalize-incomplete                            Reconcile only a verified stopped manual-start staging cluster; preserve credentials, defer autostart
  --rotate-bootstrap-passwords                     Rotate CSPRNG passwords cleanly when reconciling (ONLY valid with reconcile; NEVER rotated silently)
  -h, --help                                       Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) EXECUTE_PROVISION=0 ;;
    --execute) EXECUTE_PROVISION=1 ;;
    --install-mode)
      [[ $# -ge 2 ]] || { printf '[ERROR] --install-mode requires initial|resume-initial|resume-post-bootstrap|reconcile\n' >&2; exit 2; }
      [[ "$2" == "initial" || "$2" == "resume-initial" || "$2" == "resume-post-bootstrap" || "$2" == "reconcile" ]] || {
        printf '[ERROR] Invalid --install-mode: %s (expected initial, resume-initial, resume-post-bootstrap, or reconcile)\n' "$2" >&2
        exit 2
      }
      INSTALL_MODE="$2"
      shift
      ;;
    --confirm-maintenance-window) CONFIRM_MAINT_WINDOW=1 ;;
    --rotate-bootstrap-passwords) ROTATE_BOOTSTRAP_PASSWORDS=1 ;;
    --finalize-incomplete) FINALIZE_INCOMPLETE=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '[ERROR] Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

printf '=== MLATIGRADE / MAS V4 SL2E STAGE 03: ISOLATED CLUSTER & CGROUPS (%s) ===\n' "${SCRIPT_VERSION}"
printf 'Mode: %s | InstallMode: %s | LogDir: %s | SnapshotsDir: %s | PgLogDir: %s | UTC: %s\n' \
  "$([[ "${EXECUTE_PROVISION}" -eq 1 ]] && printf 'EXECUTE' || printf 'DRY-RUN')" \
  "${INSTALL_MODE:-auto-detect-dry-run}" \
  "${STAGING_LOG_DIR}" \
  "${STAGING_SNAPSHOTS_DIR}" \
  "${PG_CLUSTER_LOG_DIR}" \
  "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

if (( FINALIZE_INCOMPLETE == 1 )); then
  [[ "${INSTALL_MODE}" == "reconcile" && "${ROTATE_BOOTSTRAP_PASSWORDS}" -eq 0 ]] || _cli_fail_abort '--finalize-incomplete requires reconcile without credential rotation'
  [[ "$(id -u)" -eq 0 ]] || _cli_fail_abort '--finalize-incomplete requires root'
  assert_cluster_not_prematurely_started || exit 1
  [[ -f "${PG_CONF_DIR}/start.conf" && ! -L "${PG_CONF_DIR}/start.conf" ]] || _cli_fail_abort 'Missing manual startup policy'
  finalization_start_eff="$(awk '{ sub(/#.*$/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); if ($0 != "") { c++; v=$0 } } END { if (c == 1) print v; else print "INVALID:" c }' "${PG_CONF_DIR}/start.conf")" || exit 1
  [[ "${finalization_start_eff}" == "manual" ]] || _cli_fail_abort 'Finalization requires start.conf=manual'
  [[ ! -e "${PG_DATA_DIR}/postmaster.pid" && ! -L "${PG_DATA_DIR}/postmaster.pid" ]] || _cli_fail_abort 'Finalization requires absent postmaster.pid'
  [[ ! -e "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" && ! -L "${SYSTEMD_DIR}/multi-user.target.wants/${PG_SERVICE_UNIT}" ]] || _cli_fail_abort 'Finalization requires absent auto-enable link'
  printf '[PASS] Explicit incomplete finalization guard: stopped manual-start cluster, no credential rotation.\n'
fi

if [[ "${EXECUTE_PROVISION}" -eq 0 ]]; then
  run_stage03_dry_run_audit "${INSTALL_MODE}" "${ROTATE_BOOTSTRAP_PASSWORDS}"
  exit $?
fi

# ==============================================================================
# EXECUTE MODE — PRE-MUTATION VALIDATION (ZERO MUTATIONS UNTIL ALL PASS)
# ==============================================================================
CURRENT_STAGE="EXECUTE_PRECHECKS"
[[ "$(id -u)" -eq 0 ]] || _cli_fail_abort '--execute requires root'
[[ "${CONFIRM_MAINT_WINDOW}" -eq 1 ]] || _cli_fail_abort '--execute requires --confirm-maintenance-window'
[[ "${INSTALL_MODE}" == "initial" || "${INSTALL_MODE}" == "resume-initial" || "${INSTALL_MODE}" == "resume-post-bootstrap" || "${INSTALL_MODE}" == "reconcile" ]] || _cli_fail_abort 'Must specify --install-mode initial, resume-initial, resume-post-bootstrap, OR reconcile'
if [[ "${INSTALL_MODE}" != "reconcile" && "${ROTATE_BOOTSTRAP_PASSWORDS}" -eq 1 ]]; then
  _cli_fail_abort '--rotate-bootstrap-passwords is ONLY permitted with --install-mode reconcile'
fi
load_sl2e_paths_contract "${LOADED_CONTRACT_FILE}" 1 || exit 1
verify_required_stage03_commands 1 || exit 1
verify_pg_bootstrap_capabilities >/dev/null || exit 1
verify_required_admin_and_service_identities || exit 1
assert_os_root_parent_dir "${RUN_RUNTIME_DIR}" "0755" || exit 1
assert_no_residual_runtime_secret_dirs "${RUN_RUNTIME_DIR}" || exit 1

[[ -x "${PG_POSTGRES_BIN}" && ! -L "${PG_POSTGRES_BIN}" ]] || _cli_fail_abort "Missing ${PG_POSTGRES_BIN}"
[[ ! -e "${PG_MAIN_FORBIDDEN_DIR}" && ! -L "${PG_MAIN_FORBIDDEN_DIR}" ]] || _cli_fail_abort "SL2E-R01 VIOLATION: ${PG_MAIN_FORBIDDEN_DIR} exists!"
verify_pg_common_disable_main_guard || exit 1
NODE_VERIFIED_INFO="$(verify_approved_node_runtime "${OS_OPT_DIR}" "${NODE_ROOT_DIR}" "${NODE_RUNTIME_DIR}" "${NODE_SYMLINK}")" || exit 1
printf '[PASS] Verified Node.js 24 LTS runtime: %s\n' "${NODE_VERIFIED_INFO}"

[[ "$(stat -fc %T "${CGROUP_ROOT}")" == "cgroup2fs" ]] || _cli_fail_abort 'cgroup2fs required'
CGROUP_CTRLS="$(cat "${CGROUP_ROOT}/cgroup.controllers" 2>/dev/null || printf '')"
for req_ctrl in memory cpu pids; do
  [[ " ${CGROUP_CTRLS} " == *" ${req_ctrl} "* ]] || _cli_fail_abort "Missing cgroup v2 controller: ${req_ctrl}"
done

assert_os_root_parent_dir "${OS_ETC_DIR}" "0755" || exit 1
assert_os_root_parent_dir "${OS_VAR_LIB_DIR}" "0755" || exit 1
assert_os_root_parent_dir "${SUDOERS_DIR}" "0750,0755" || exit 1
assert_os_root_parent_dir "${SYSTEMD_DIR}" "0755" || exit 1
PROBE_DIR_PRE_STATE="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 0)" || exit 1
PG_ETC_PRE_STATE="$(assert_pg_pkg_version_dir_or_missing "${PG_BASE_ETC_DIR}" "${PG_VERSION_ETC_DIR}" "etc")" || exit 1
PG_VAR_PRE_STATE="$(assert_pg_pkg_version_dir_or_missing "${PG_BASE_VAR_DIR}" "${PG_VERSION_VAR_DIR}" "var")" || exit 1
PG_LOG_PRE_STATE="$(assert_pg_daemon_log_dir "${PG_LOG_DIR}")" || exit 1
printf '[PASS] Filesystem boundaries verified (libexec=%s, pg_etc=%s, pg_var=%s, pg_pkg_log=%s)\n' \
  "${PROBE_DIR_PRE_STATE}" "${PG_ETC_PRE_STATE}" "${PG_VAR_PRE_STATE}" "${PG_LOG_PRE_STATE}"

ROOT_FREE_GIB=$(( $(df -Pk / | awk 'NR==2 {print $4}') / 1024 / 1024 ))
(( ROOT_FREE_GIB >= ROOT_FREE_MIN_GIB )) || _cli_fail_abort "Insufficient root disk headroom: ${ROOT_FREE_GIB} GiB (< ${ROOT_FREE_MIN_GIB} GiB)"

APACHE_BEFORE="$(capture_service_state_fail_closed apache2.service)" || exit 1
MARIADB_BEFORE="$(capture_service_state_fail_closed mariadb.service)" || exit 1
SSH_BEFORE="$(capture_service_state_fail_closed ssh.service)" || exit 1

if [[ "${INSTALL_MODE}" == "initial" ]]; then
  CURRENT_STAGE="INITIAL_PRE_MUTATION"
  verify_initial_install_no_collisions || exit 1

  CURRENT_STAGE="INITIAL_PROVISION"
  PROBE_DIR_STATE="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 1)" || exit 1
  printf '[PASS] Privileged executable dir ready: %s (%s)\n' "${PROBE_DIR}" "${PROBE_DIR_STATE}"

  useradd --system --create-home --home-dir "${STAGING_HOME}" --shell /usr/sbin/nologin "${STAGING_USER}"
  chmod 0750 "${STAGING_HOME}"
  install -d -m 0750 -o "${STAGING_USER}" -g "${STAGING_USER}" "${STAGING_RELEASES_DIR}"
  # Root-anchored directories under verified root:root 0755 /var/lib & /etc (ZERO worker-writable ancestors!)
  install -d -m 0750 -o root -g "${STAGING_USER}" "${STAGING_SNAPSHOTS_DIR}" "${STAGING_LOG_DIR}" "${STAGING_ENV_DIR}"
  install -d -m 0750 -o postgres -g postgres "${PG_CLUSTER_LOG_DIR}"

  assert_strict_app_dir "${STAGING_HOME}" "${STAGING_USER}:${STAGING_USER}" "0750" "root_parent" || exit 1
  assert_strict_app_dir "${STAGING_RELEASES_DIR}" "${STAGING_USER}:${STAGING_USER}" "0750" "staging_home_child" || exit 1
  assert_strict_app_dir "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || exit 1
  assert_strict_app_dir "${STAGING_LOG_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || exit 1
  assert_strict_app_dir "${STAGING_ENV_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || exit 1
  assert_isolated_pg_cluster_log_dir "${PG_CLUSTER_LOG_DIR}" || exit 1

  CURRENT_STAGE="INITIAL_SCRAM_BOOTSTRAP"
  generate_initial_staging_credentials || exit 1
  bootstrap_isolated_pg16_cluster || exit 1
  printf '[PASS] Initialized isolated PostgreSQL %s/%s cluster with SCRAM-SHA-256 (--start-conf=manual, ephemeral /run pwfile wiped).\n' "${PG_VERSION}" "${PG_CLUSTER_NAME}"
elif [[ "${INSTALL_MODE}" == "resume-initial" ]]; then
  CURRENT_STAGE="RESUME_INITIAL_PRE_MUTATION"
  verify_resume_initial_prerequisites || exit 1
  printf '[PASS] Verified interrupted pre-cluster state (account %s + 7 dirs clean, zero PG/foreign artifacts); resuming without deletion.\n' "${STAGING_USER}"

  CURRENT_STAGE="RESUME_INITIAL_SCRAM_BOOTSTRAP"
  generate_initial_staging_credentials || exit 1
  bootstrap_isolated_pg16_cluster || exit 1
  printf '[PASS] Resumed and initialized isolated PostgreSQL %s/%s cluster with SCRAM-SHA-256 (--start-conf=manual, ephemeral /run pwfile wiped).\n' "${PG_VERSION}" "${PG_CLUSTER_NAME}"
elif [[ "${INSTALL_MODE}" == "resume-post-bootstrap" ]]; then
  CURRENT_STAGE="RESUME_POST_BOOTSTRAP_PRE_MUTATION"
  verify_resume_post_bootstrap_prerequisites || exit 1
  generate_initial_staging_credentials || exit 1
  printf '[PASS] Verified stopped newly-initialized cluster %s/%s (zero initdb/pg_createcluster/deletion); prepared fresh single-source recovery credentials.\n' "${PG_VERSION}" "${PG_CLUSTER_NAME}"
else
  CURRENT_STAGE="RECONCILE_PRE_MUTATION"
  verify_reconcile_prerequisites_before_mutation "${ROTATE_BOOTSTRAP_PASSWORDS}" || exit 1
  STAGING_USED_MIB="$(measure_staging_disk_usage_mib "${STAGING_HOME}" "${STAGING_LOG_DIR}" "${STAGING_SNAPSHOTS_DIR}" "${PG_CLUSTER_LOG_DIR}" "${PG_DATA_DIR}")" || exit 1
  (( STAGING_USED_MIB <= STAGING_DISK_BUDGET_MIB )) || _cli_fail_abort "Staging disk budget exceeded: ${STAGING_USED_MIB} MiB (> ${STAGING_DISK_BUDGET_MIB} MiB)"

  printf '[PASS] Verified ALL existing MAS V4 paths, ACLs, managed markers, credentials, & sysid BEFORE mutation.\n'

  CURRENT_STAGE="RECONCILE_APPLY_DIRS"
  if (( RECONCILE_CREATE_SNAPSHOTS_DIR == 1 )); then
    install -d -m 0750 -o root -g "${STAGING_USER}" "${STAGING_SNAPSHOTS_DIR}"
    assert_strict_app_dir "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750" "root_parent" || exit 1
  fi
  if (( RECONCILE_CREATE_PG_CLUSTER_LOG_DIR == 1 )); then
    install -d -m 0750 -o postgres -g postgres "${PG_CLUSTER_LOG_DIR}"
    assert_isolated_pg_cluster_log_dir "${PG_CLUSTER_LOG_DIR}" || exit 1
  fi
  PROBE_DIR_STATE="$(assert_root_dir_existing_or_creatable "${PROBE_DIR}" "0755" 1)" || exit 1
fi

# Install immutable root-owned contract copy into /etc/mas-v4-staging/sl2e-common-paths.env (R01)
CURRENT_STAGE="INSTALL_IMMUTABLE_CONTRACT"
safe_write_root_file "${INSTALLED_CONTRACT_FILE}" "root:root" "0644" < "${LOADED_CONTRACT_FILE}"
load_sl2e_paths_contract "${INSTALLED_CONTRACT_FILE}" 1 || exit 1

# ==============================================================================
# POSTGRESQL CONFIGURATION (EXECUTED STRICTLY UNDER postgres IDENTITY)
# ==============================================================================
CURRENT_STAGE="CONFIGURE_POSTGRES"
ensure_postgres_include_conf_d "${PG_CONF_DIR}" || exit 1

safe_write_postgres_conf_file "${PG_CONF_DIR}" "conf.d/10-mas-v4-staging.conf" "0640" <<EOF
# MAS V4 SL2E Isolated Staging PostgreSQL 16 Configuration
listen_addresses = '127.0.0.1'
unix_socket_directories = '/var/run/postgresql'
port = ${PG_PORT}
ssl = off
password_encryption = 'scram-sha-256'
max_connections = 40
shared_buffers = 256MB
effective_cache_size = 768MB
work_mem = 4MB
maintenance_work_mem = 64MB
wal_buffers = 8MB
max_wal_size = 1GB
logging_collector = on
log_directory = '${PG_CLUSTER_LOG_DIR}'
log_filename = 'postgresql-${PG_VERSION}-${PG_CLUSTER_NAME}-%Y-%m-%d.log'
log_file_mode = 0640
log_rotation_age = 1d
log_rotation_size = 20MB
log_truncate_on_rotation = off
log_timezone = 'Asia/Jakarta'
timezone = 'Asia/Jakarta'
EOF

safe_write_postgres_conf_file "${PG_CONF_DIR}" "pg_hba.conf" "0640" <<'EOF'
# MAS V4 SL2E Isolated Staging — LOOPBACK + SCRAM-SHA-256 ONLY
local   all             postgres                                peer
local   all             all                                     scram-sha-256
host    all             all             127.0.0.1/32            scram-sha-256
host    all             all             ::1/128                 scram-sha-256
EOF

CURRENT_STAGE="VERIFY_OFFLINE_POSTGRES_CONFIG"
verify_offline_postgres_effective_config "${PG_POSTGRES_BIN}" "${PG_DATA_DIR}" "${PG_CONF_DIR}" || exit 1
printf '[PASS] Verified offline effective PostgreSQL 16 config via postgres -C & strict loopback/SCRAM pg_hba.conf BEFORE first start.\n'

# ==============================================================================
# SYSTEMD CGROUP V2 SLICES & SERVICE LIMITS
# ==============================================================================
CURRENT_STAGE="CONFIGURE_SYSTEMD_CGROUPS"
safe_write_root_file "${SYSTEMD_DIR}/${PG_SLICE}" "root:root" "0644" "0755" <<'EOF'
# MAS V4 SL2E Managed PG16 Slice
[Unit]
Description=MAS V4 SL2E Isolated PostgreSQL 16 Staging Slice
Before=slices.target

[Slice]
MemoryAccounting=true
CPUAccounting=true
TasksAccounting=true
MemoryHigh=1280M
MemoryMax=1536M
CPUQuota=200%
TasksMax=256
EOF

PG_DROPIN_STATE="$(assert_root_dir_existing_or_creatable "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d" "0755" 1)" || exit 1
safe_write_root_file "${SYSTEMD_DIR}/${PG_SERVICE_UNIT}.d/mas-v4-limits.conf" "root:root" "0644" "0755" <<'EOF'
# MAS V4 SL2E Managed Service Limits Drop-In
[Service]
Slice=mas-v4-staging-pg16.slice
MemoryAccounting=true
CPUAccounting=true
TasksAccounting=true
MemoryHigh=1280M
MemoryMax=1536M
CPUQuota=200%
TasksMax=256
OOMPolicy=kill
EOF

safe_write_root_file "${SYSTEMD_DIR}/${RUNNER_SLICE}" "root:root" "0644" "0755" <<'EOF'
# MAS V4 SL2E Managed Runner Slice
[Unit]
Description=MAS V4 SL2E Test & Staging Runner Slice
Before=slices.target

[Slice]
MemoryAccounting=true
CPUAccounting=true
TasksAccounting=true
MemoryHigh=1280M
MemoryMax=1536M
CPUQuota=200%
TasksMax=256
EOF

verify_staged_systemd_limits_config "${SYSTEMD_DIR}" || exit 1
printf '[PASS] Verified staged systemd slice & service resource limits BEFORE startup.\n'

CURRENT_STAGE="POST_CONFIG_LIFECYCLE"
# v2.5.2 E01: Invoke directly (never inside an OR list that suppresses errexit in Bash)
run_stage03_startup_to_acceptance_lifecycle

printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
printf 'SL2E_PROVISION_STAGE3_COMPLETE\n'
exit 0