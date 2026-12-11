#!/usr/bin/env bash
# ==============================================================================
# MlatiGrade / MAS V4 — SL2E Stage 01: Read-Only Live Preflight Verification (cbtmlati)
# Target : Physical Linux Server owned by SMA Negeri 1 Mlati (cbtmlati)
# Mode   : STRICTLY READ-ONLY, ZERO PACKAGE INSTALL, ZERO CONFIG MUTATION
# Status : SL2E STAGE 03 CORRECTIVE DELTA PENDING INDEPENDENT REVIEW | OPERATIONAL NO-GO
#
# Enforces SL2E-F04 / SL2E-F07 / Stage 03 R01-R04 preflight guards:
#   - Closed-world validation of sl2e-common-paths.env (rejects missing/tampered/duplicate/unknown keys)
#   - OS identity (Ubuntu 22.04 jammy x86_64) & systemd health
#   - Actual cgroup v2 mount AND active memory/cpu/pids controller verification
#   - Memory headroom (>= 6144 MiB), root disk headroom (>= 25 GiB), staging budget
#   - Protected school services (apache2, mariadb, ssh, ufw) baseline snapshot
#   - Forbidden 16/main & :5432 check, exclusive :55432/:3310/:443 availability
#   - Collision checks covering canonical AND obsolete paths (logs, snapshots, PG cluster logs)
#   - Complete CLI prerequisites + read-only POSIX ACL inspection tool check
# ==============================================================================

set -euo pipefail
export LC_ALL=C

SCRIPT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
EXPECTED_CONTRACT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
CHECK_NETWORK=0
ALLOW_EXISTING_STAGING=0
FAIL_COUNT=0
WARN_COUNT=0

# Canonical staging path invariants (strictly enforced against sl2e-common-paths.env)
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
PG_CONF_DIR="/etc/postgresql/16/mas_v4_staging"
PG_DATA_DIR="/var/lib/postgresql/16/mas_v4_staging"
PG_LOG_DIR="/var/log/postgresql"
PG_CLUSTER_LOG_DIR="/var/lib/mas-v4-staging-pglogs"
PG_PORT=55432
APP_PORT=3310
PROBE_DIR="/usr/local/libexec"
PROBE_PATH="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
INSTALLED_RUNNER="/usr/local/libexec/mas-v4-sl2e-remote-run"
SUDOERS_PATH="/etc/sudoers.d/mas-v4-staging-cluster-probe"
NODE_ROOT_DIR="/opt/mas-v4-staging"
NODE_RUNTIME_DIR="/opt/mas-v4-staging/runtime"
NODE_SYMLINK="/opt/mas-v4-staging/runtime/node"
PG_SLICE="mas-v4-staging-pg16.slice"
RUNNER_SLICE="mas-v4-staging-runner.slice"
STAGING_DISK_BUDGET_MIB=5120
ROOT_FREE_MIN_GIB=25
CGROUP_MEM_CEILING=1610612736
CGROUP_PIDS_CEILING=256
CGROUP_CPU_QUOTA_PCT=200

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

load_sl2e_paths_contract() {
  local script_dir contract_file require_root_owner
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  contract_file="${1:-${script_dir}/sl2e-common-paths.env}"
  require_root_owner="${2:-0}"

  [[ -f "${contract_file}" && ! -L "${contract_file}" ]] || {
    printf '[FAIL] Missing or symlinked shared contract file: %s\n' "${contract_file}" >&2
    return 1
  }
  case "${contract_file}" in
    /var/lib/mas-v4-staging|/var/lib/mas-v4-staging/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*)
      printf '[FAIL] Refusing untrusted or worker-writable contract location: %s\n' "${contract_file}" >&2
      return 1
      ;;
  esac
  local c_owner c_mode g_d o_d
  c_owner="$(stat -c '%U:%G' "${contract_file}" 2>/dev/null || printf 'unknown:unknown')"
  c_mode="$(normalize_octal_mode "$(stat -c '%a' "${contract_file}" 2>/dev/null || printf '')")"
  if [[ "${c_owner}" == "masv4-staging:"* || "${c_owner}" == *":masv4-staging" ]]; then
    printf '[FAIL] Refusing worker-owned shared contract: %s (%s)\n' "${contract_file}" "${c_owner}" >&2
    return 1
  fi
  if (( require_root_owner == 1 )) && [[ "${c_owner}" != "root:root" ]]; then
    printf '[FAIL] Shared contract must be root:root on %s, actual=%s\n' "${contract_file}" "${c_owner}" >&2
    return 1
  fi
  [[ "${c_mode}" =~ ^[0-7]{4}$ ]] || { printf '[FAIL] Invalid contract mode: %s\n' "${c_mode}" >&2; return 1; }
  g_d="${c_mode:2:1}"; o_d="${c_mode:3:1}"
  if (( (g_d & 2) != 0 || (o_d & 2) != 0 )); then
    printf '[FAIL] Refusing group/world-writable shared contract: %s (mode=%s)\n' "${contract_file}" "${c_mode}" >&2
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
  local line key val
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line//$'\r'/}"
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    [[ "${line}" =~ ^(SL2E_[A-Z0-9_]+)=([A-Za-z0-9_./@:-]+)$ ]] || {
      printf '[FAIL] Malformed line in sl2e-common-paths.env: %s\n' "${line}" >&2
      return 1
    }
    key="${BASH_REMATCH[1]}"
    val="${BASH_REMATCH[2]}"
    if [[ -n "${seen_kv[${key}]+x}" ]]; then
      printf '[FAIL] Duplicate key in sl2e-common-paths.env: %s\n' "${key}" >&2
      return 1
    fi
    if [[ -z "${expected_kv[${key}]+x}" ]]; then
      printf '[FAIL] Unexpected key in sl2e-common-paths.env: %s\n' "${key}" >&2
      return 1
    fi
    if [[ "${val}" != "${expected_kv[${key}]}" ]]; then
      printf '[FAIL] Contract invariant violation for %s: expected=%s, actual=%s\n' "${key}" "${expected_kv[${key}]}" "${val}" >&2
      return 1
    fi
    seen_kv["${key}"]=1
  done < "${contract_file}"

  for key in "${!expected_kv[@]}"; do
    if [[ -z "${seen_kv[${key}]+x}" ]]; then
      printf '[FAIL] Missing required key in sl2e-common-paths.env: %s\n' "${key}" >&2
      return 1
    fi
  done
  return 0
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${SL2E_ALLOW_SOURCE:-0}" == "1" ]]; then
  return 0
fi

load_sl2e_paths_contract || exit 1

usage() {
  cat <<'EOF'
Usage: sl2e-01-preflight-verify.sh [options]
  --check-network           Perform read-only HTTPS HEAD checks to PGDG, nodejs.org, & nodejs/release-keys
  --allow-existing-staging  Allow already-provisioned MAS staging identity during post-install checks
  -h, --help                Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-network) CHECK_NETWORK=1 ;;
    --allow-existing-staging) ALLOW_EXISTING_STAGING=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '[ERROR] Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

pass() { printf '[PASS] %s\n' "$1"; }
warn() { printf '[WARN] %s\n' "$1"; WARN_COUNT=$((WARN_COUNT + 1)); }
fail() { printf '[FAIL] %s\n' "$1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }

printf '=== MLATIGRADE / MAS V4 SL2E STAGE 01: READ-ONLY SERVER PREFLIGHT (%s) ===\n' "${SCRIPT_VERSION}"
printf 'Timestamp (UTC): %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
printf 'Hostname       : %s\n' "$(hostname -s 2>/dev/null || uname -n)"
printf 'Current User   : %s (uid=%s)\n\n' "$(id -un)" "$(id -u)"

# 1. OS, Arch, systemd
OS_ID="unknown"
OS_VERSION_ID="unknown"
OS_CODENAME="unknown"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_VERSION_ID="${VERSION_ID:-unknown}"
  OS_CODENAME="${VERSION_CODENAME:-unknown}"
fi
ARCH="$(uname -m 2>/dev/null || printf 'unknown')"

if [[ "${OS_ID}" == "ubuntu" && "${OS_VERSION_ID}" == "22.04" && "${OS_CODENAME}" == "jammy" && "${ARCH}" == "x86_64" ]]; then
  pass "OS=${OS_ID} ${OS_VERSION_ID} (${OS_CODENAME}) arch=${ARCH}"
else
  fail "Unsupported OS/arch: OS=${OS_ID} ${OS_VERSION_ID} (${OS_CODENAME}) arch=${ARCH}; expected Ubuntu 22.04 jammy x86_64"
fi

SYSTEMD_STATE="$(systemctl is-system-running 2>/dev/null || true)"
if [[ "${SYSTEMD_STATE}" == "running" || "${SYSTEMD_STATE}" == "degraded" ]]; then
  pass "systemd init active (state=${SYSTEMD_STATE})"
else
  fail "systemd init state unhealthy: ${SYSTEMD_STATE}"
fi

# 2. Actual cgroup v2 mount AND controller verification (SL2E-F07)
CGROUP_FSTYPE="$(stat -fc %T /sys/fs/cgroup 2>/dev/null || printf 'unknown')"
if [[ "${CGROUP_FSTYPE}" == "cgroup2fs" ]]; then
  pass "Kernel cgroup v2 active (/sys/fs/cgroup=${CGROUP_FSTYPE})"
else
  fail "Kernel cgroup v2 required, detected: ${CGROUP_FSTYPE}"
fi

if [[ -r /sys/fs/cgroup/cgroup.controllers ]]; then
  CTRLS="$(cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null || printf '')"
  for req_ctrl in memory cpu pids; do
    if [[ " ${CTRLS} " == *" ${req_ctrl} "* ]]; then
      pass "cgroup v2 root controller present: ${req_ctrl}"
    else
      fail "Required cgroup v2 controller missing in /sys/fs/cgroup/cgroup.controllers: ${req_ctrl}"
    fi
  done
  if [[ -r /sys/fs/cgroup/cgroup.subtree_control ]]; then
    SUBCTRLS="$(cat /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || printf '')"
    printf '[INFO] Root cgroup.subtree_control: %s\n' "${SUBCTRLS:-<empty>}"
  fi
else
  fail '/sys/fs/cgroup/cgroup.controllers unreadable or missing'
fi

# 3. Resource Headroom & Disk Budget (SL2E-F07)
MEM_TOTAL_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || printf '0')"
MEM_AVAIL_KB="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo 2>/dev/null || printf '0')"
MEM_TOTAL_MIB=$((MEM_TOTAL_KB / 1024))
MEM_AVAIL_MIB=$((MEM_AVAIL_KB / 1024))
LOAD_AVG="$(awk '{print $1" "$2" "$3}' /proc/loadavg 2>/dev/null || printf 'unknown')"
printf '[INFO] Memory: total=%d MiB, available=%d MiB | LoadAvg: %s\n' "${MEM_TOTAL_MIB}" "${MEM_AVAIL_MIB}" "${LOAD_AVG}"

if (( MEM_AVAIL_MIB >= 6144 )); then
  pass "Memory headroom sufficient: available=${MEM_AVAIL_MIB} MiB (>= 6144 MiB)"
else
  fail "Insufficient available memory: ${MEM_AVAIL_MIB} MiB (< 6144 MiB)"
fi

ROOT_FREE_KB="$(df -Pk / | awk 'NR==2 {print $4}')"
ROOT_FREE_GIB=$((ROOT_FREE_KB / 1024 / 1024))
ROOT_PCT_USED="$(df -Pk / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')"
if (( ROOT_FREE_GIB >= ROOT_FREE_MIN_GIB && ROOT_PCT_USED < 85 )); then
  pass "Root disk headroom sufficient: ${ROOT_FREE_GIB} GiB free (${ROOT_PCT_USED}% used; staging budget <= 5 GiB)"
else
  fail "Root disk headroom insufficient: ${ROOT_FREE_GIB} GiB free (${ROOT_PCT_USED}% used; require >= ${ROOT_FREE_MIN_GIB} GiB free & < 85%)"
fi

# 4. Protected Pre-Existing School Services Baseline
for svc in apache2 mariadb ssh ufw; do
  UNIT_OUT="$(systemctl list-unit-files "${svc}.service" --no-legend 2>/dev/null || printf '')"
  if awk -v u="${svc}.service" '$1 == u {found=1} END {exit(found ? 0 : 1)}' <<< "${UNIT_OUT}"; then
    STATE="$(systemctl is-active "${svc}.service" 2>/dev/null || true)"
    MAINPID="$(systemctl show -p MainPID --value "${svc}.service" 2>/dev/null || printf '0')"
    if [[ "${STATE}" == "active" ]]; then
      pass "Protected school service active: ${svc}.service (${STATE}, MainPID=${MAINPID})"
    else
      warn "Protected service unit ${svc}.service exists with state=${STATE}"
    fi
  else
    warn "Protected service unit ${svc}.service not found under exact name (verify manually)"
  fi
done

# 5. Port & Existing Resource Collision Verification
LISTEN_SOCKETS="$(ss -H -ltn 2>/dev/null || true)"
check_port_free() {
  local port="$1"
  local label="$2"
  local allow_busy="$3"
  local matching
  matching="$(awk -v p=":${port}" '$4 ~ p"$" {print $4}' <<< "${LISTEN_SOCKETS}")"
  if [[ -n "${matching}" ]]; then
    if [[ "${allow_busy}" -eq 1 ]]; then
      if awk '!/^(127\.0\.0\.1|\[::1\]):/ {bad=1} END {exit(bad ? 0 : 1)}' <<< "${matching}"; then
        fail "Port ${port} (${label}) has NON-LOOPBACK listener: ${matching}"
      else
        warn "Port ${port} (${label}) has loopback listener (allowed by --allow-existing-staging): ${matching}"
      fi
    else
      fail "Port ${port} (${label}) MUST be free before install/provisioning, found: ${matching}"
    fi
  else
    pass "Port ${port} (${label}) is currently unbound"
  fi
}

check_port_free 5432 "PG default 16/main forbidden" 0
check_port_free "${PG_PORT}" "MAS V4 isolated staging PG16" "${ALLOW_EXISTING_STAGING}"
check_port_free "${APP_PORT}" "MAS V4 Fastify staging HTTP" "${ALLOW_EXISTING_STAGING}"
check_port_free 443 "Production HTTPS reserved" 0

[[ ! -e /etc/postgresql/16/main && ! -L /etc/postgresql/16/main ]] && pass "Forbidden /etc/postgresql/16/main does not exist" || fail "Forbidden /etc/postgresql/16/main already exists (SL2E-R01)"

if [[ "${ALLOW_EXISTING_STAGING}" -eq 0 ]]; then
  for check_path in \
    "${STAGING_ENV_DIR}" \
    "${STAGING_HOME}" \
    "${STAGING_SNAPSHOTS_DIR}" \
    "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" \
    "${STAGING_LOG_DIR}" \
    "${LEGACY_OBSOLETE_LOG_DIR}" \
    "${PG_CLUSTER_LOG_DIR}" \
    "${NODE_ROOT_DIR}" \
    "${PG_CONF_DIR}" \
    "${PG_DATA_DIR}" \
    "${PROBE_PATH}" \
    "${INSTALLED_RUNNER}" \
    "${SUDOERS_PATH}"; do
    if [[ -e "${check_path}" || -L "${check_path}" ]]; then
      fail "Unidentified existing path blocks clean initial staging install: ${check_path}"
    fi
  done
  if id "${STAGING_USER}" >/dev/null 2>&1; then
    fail "OS user ${STAGING_USER} already exists before initial provisioning (refuse blind adoption)"
  else
    pass "OS user ${STAGING_USER} does not pre-exist"
  fi
  if [[ -e /etc/apt/sources.list.d/pgdg.list || -e /etc/apt/sources.list.d/pgdg.sources || -e /etc/apt/keyrings/apt.postgresql.org.asc ]]; then
    fail "Existing PGDG APT configuration detected before initial SL2E install — inspect manually first"
  else
    pass "No conflicting PGDG APT repository pre-configured"
  fi
fi

if [[ -e /etc/apt/sources.list.d/nodesource.list || -e /etc/apt/sources.list.d/nodesource.sources ]]; then
  fail "NodeSource APT repository detected — incompatible with official tarball provenance policy"
else
  pass "No NodeSource APT source present"
fi

# 6. Tool Prerequisites (including read-only POSIX ACL inspection capability)
for cmd in flock timeout curl gpg gpgv tar xz sha256sum awk sed grep systemctl ss stat readlink sudo visudo openssl perl; do
  if command -v "${cmd}" >/dev/null 2>&1; then
    pass "Required tool present: ${cmd}"
  else
    fail "Missing required tool: ${cmd}"
  fi
done
if command -v python3 >/dev/null 2>&1 && [[ "$(python3 -c 'import os; print("OK" if hasattr(os, "getxattr") else "NO")' 2>/dev/null || printf 'NO')" == "OK" ]]; then
  pass "Read-only POSIX ACL inspection available via python3 (os.getxattr)"
elif command -v getfacl >/dev/null 2>&1; then
  pass "Read-only POSIX ACL inspection available via getfacl"
else
  fail "No read-only POSIX ACL inspection tool available (need python3 with os.getxattr OR getfacl)"
fi

# 7. Optional Read-Only Upstream Reachability Check
if [[ "${CHECK_NETWORK}" -eq 1 ]]; then
  for url in \
    "https://www.postgresql.org/media/keys/ACCC4CF8.asc" \
    "https://apt.postgresql.org/pub/repos/apt/dists/jammy-pgdg/InRelease" \
    "https://nodejs.org/dist/v24.18.0/SHASUMS256.txt.asc" \
    "https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx"; do
    if curl -fsSIL --max-time 12 "${url}" >/dev/null 2>&1; then
      pass "HTTPS upstream reachable: ${url}"
    else
      fail "HTTPS upstream unreachable: ${url}"
    fi
  done
else
  printf '[INFO] Network check skipped (read-only offline mode; pass --check-network before Stage 02).\n'
fi

printf '\n--- PREFLIGHT SUMMARY ---\n'
printf 'Warnings: %d | Blocking Failures: %d\n' "${WARN_COUNT}" "${FAIL_COUNT}"
printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'

if (( FAIL_COUNT > 0 )); then
  printf 'SL2E_PREFLIGHT_RESULT=BLOCKED\n'
  exit 1
fi

printf 'SL2E_PREFLIGHT_RESULT=GO_INSTALL_ELIGIBLE\n'
exit 0
