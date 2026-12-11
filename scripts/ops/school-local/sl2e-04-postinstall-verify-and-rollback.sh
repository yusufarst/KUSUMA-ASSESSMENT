#!/usr/bin/env bash
# ==============================================================================
# MlatiGrade / MAS V4 — SL2E Stage 04: Post-Install Verification & Non-Destructive Rollback
# Target : Physical Server cbtmlati (Ubuntu 22.04 jammy x86_64)
# Status : SL2E STAGE 03 CORRECTIVE DELTA PENDING INDEPENDENT REVIEW | OPERATIONAL NO-GO
#
# SL2E-F03 / SL2E-F07 / Stage 03 R01-R04 Compliance:
#   - ZERO destructive removal paths (NO pg_dropcluster, NO rm -rf of data/dirs,
#     NO apt-get purge, NO apt-get autoremove, NO APT config deletion).
#   - R01: Closed-world 36-key contract validation + verifies immutable installed
#     contract /etc/mas-v4-staging/sl2e-common-paths.env (root:root 0644 + ACL clean).
#   - R02: Verifies root-parented immutable snapshots dir /var/lib/mas-v4-staging-snapshots
#     (root:masv4-staging 0750 under root:root 0755 /var/lib) & flags obsolete
#     /var/lib/mas-v4-staging/verified-snapshots.
#   - R04: Verifies isolated PG16 cluster log dir /var/lib/mas-v4-staging-pglogs
#     (postgres:postgres 0750 under root:root 0755 /var/lib) + zero cluster logs under /var/log/postgresql.
#   - Two authorized modes ONLY: --verify and non-destructive --rollback-stop-only.
# ==============================================================================

set -euo pipefail
export LC_ALL=C

SCRIPT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
EXPECTED_CONTRACT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
MODE="verify"
FAIL_COUNT=0

STAGING_USER="masv4-staging"
PG_CLUSTER_NAME="mas_v4_staging"
PG_SERVICE_UNIT="postgresql@16-mas_v4_staging.service"
PG_DATA_DIR="/var/lib/postgresql/16/mas_v4_staging"
STAGING_LOG_DIR="/var/lib/mas-v4-staging-logs"
LEGACY_OBSOLETE_LOG_DIR="/var/log/mas-v4-staging"
STAGING_SNAPSHOTS_DIR="/var/lib/mas-v4-staging-snapshots"
LEGACY_OBSOLETE_SNAPSHOTS_DIR="/var/lib/mas-v4-staging/verified-snapshots"
PG_LOG_DIR="/var/log/postgresql"
PG_CLUSTER_LOG_DIR="/var/lib/mas-v4-staging-pglogs"
IDENTITY_FILE="/etc/mas-v4-staging/cluster-identity.json"
INSTALLED_CONTRACT_FILE="/etc/mas-v4-staging/sl2e-common-paths.env"
RUNTIME_ENV_FILE="/etc/mas-v4-staging/staging-runtime.env"
ADMIN_ENV_FILE="/etc/mas-v4-staging/staging-admin.env"
PG_PORT=55432
PROBE_DIR="/usr/local/libexec"
PROBE_PATH="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
SUDOERS_PATH="/etc/sudoers.d/mas-v4-staging-cluster-probe"
NODE_SYMLINK="/opt/mas-v4-staging/runtime/node"
CGROUP_MEM_CEILING=1610612736
CGROUP_PIDS_CEILING=256

pass() { printf '[PASS] %s\n' "$1"; }
fail() { printf '[FAIL] %s\n' "$1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }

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
  [[ -f "${contract_file}" && ! -L "${contract_file}" ]] || return 1
  case "${contract_file}" in
    /var/lib/mas-v4-staging|/var/lib/mas-v4-staging/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*) return 1 ;;
  esac
  local c_owner c_mode g_d o_d
  c_owner="$(stat -c '%U:%G' "${contract_file}" 2>/dev/null || printf 'unknown:unknown')"
  c_mode="$(normalize_octal_mode "$(stat -c '%a' "${contract_file}" 2>/dev/null || printf '')")"
  [[ "${c_owner}" != "masv4-staging:"* && "${c_owner}" != *":masv4-staging" ]] || return 1
  if (( require_root_owner == 1 )) && [[ "${c_owner}" != "root:root" ]]; then
    return 1
  fi
  [[ "${c_mode}" =~ ^[0-7]{4}$ ]] || return 1
  g_d="${c_mode:2:1}"; o_d="${c_mode:3:1}"
  (( (g_d & 2) == 0 && (o_d & 2) == 0 )) || return 1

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
    [[ "${line}" =~ ^(SL2E_[A-Z0-9_]+)=([A-Za-z0-9_./@:-]+)$ ]] || return 1
    key="${BASH_REMATCH[1]}"
    val="${BASH_REMATCH[2]}"
    [[ -z "${seen_kv[${key}]+x}" ]] || return 1
    [[ -n "${expected_kv[${key}]+x}" ]] || return 1
    [[ "${val}" == "${expected_kv[${key}]}" ]] || return 1
    seen_kv["${key}"]=1
  done < "${contract_file}"
  for key in "${!expected_kv[@]}"; do
    [[ -n "${seen_kv[${key}]+x}" ]] || return 1
  done
  return 0
}

assert_no_symlink_chain() {
  local target="$1"
  local cur="${target}"
  [[ "${target}" == /* ]] || return 1
  while [[ "${cur}" != "/" && -n "${cur}" ]]; do
    [[ ! -L "${cur}" ]] || return 1
    cur="$(dirname "${cur}")"
  done
  return 0
}

check_owner_and_mode() {
  local target="$1"
  local kind="$2"
  local expected_owner="$3"
  local expected_mode
  expected_mode="$(normalize_octal_mode "$4")"
  assert_no_symlink_chain "${target}" || return 1
  if [[ "${kind}" == "d" ]]; then
    [[ -d "${target}" ]] || return 1
  else
    [[ -f "${target}" ]] || return 1
  fi
  local owner mode
  owner="$(stat -c '%U:%G' "${target}" 2>/dev/null || printf 'unknown:unknown')"
  mode="$(normalize_octal_mode "$(stat -c '%a' "${target}" 2>/dev/null || printf '')")"
  [[ "${owner}" == "${expected_owner}" && "${mode}" == "${expected_mode}" ]]
}

check_path_acl_clean() {
  local target="$1"
  [[ "${target}" == /* && ! -L "${target}" && -e "${target}" ]] || return 1
  local acl_result="" py_usable=0
  if command -v python3 >/dev/null 2>&1; then
    local py_probe=""
    py_probe="$(python3 -c 'print("SL2E_PY3_READY")' 2>/dev/null || printf '')"
    [[ "${py_probe//$'\r'/}" == "SL2E_PY3_READY" ]] && py_usable=1
  fi
  if (( py_usable == 1 )); then
    local py_out="" py_rc=0
    set +e
    py_out="$(python3 - "${target}" 2>&1 <<'PY_ACL_EOF'
import errno, os, stat, struct, sys
if not hasattr(os, "getxattr"):
    print("ACL_STATUS=PY_NO_GETXATTR")
    sys.exit(0)
p = sys.argv[1]
st = os.lstat(p)
if stat.S_ISLNK(st.st_mode):
    sys.exit(2)
def check(attr):
    try:
        raw = os.getxattr(p, attr, follow_symlinks=False)
    except OSError as e:
        if e.errno in (getattr(errno, "ENODATA", 61), getattr(errno, "ENOATTR", 93)):
            return "NONE"
        return "ERR"
    if len(raw) < 4 or ((len(raw) - 4) % 8) != 0:
        return "ERR"
    if struct.unpack("<I", raw[:4])[0] != 2:
        return "ERR"
    tags = [struct.unpack("<HHI", raw[i:i+8])[0] for i in range(4, len(raw), 8)]
    if attr == "system.posix_acl_default" and tags:
        return "DEFAULT"
    if any(t in (0x02, 0x08, 0x10) for t in tags):
        return "EXTENDED"
    return "BASE" if sorted(tags) == [0x01, 0x04, 0x20] else "ERR"
a = check("system.posix_acl_access")
d = check("system.posix_acl_default") if stat.S_ISDIR(st.st_mode) else "NONE"
if a in ("NONE", "BASE") and d == "NONE":
    print("ACL_STATUS=NO_EXTENDED_ACL")
else:
    print(f"ACL_STATUS=FAIL:{a}:{d}")
PY_ACL_EOF
    )"
    py_rc=$?
    set -e
    py_out="${py_out//$'\r'/}"
    if (( py_rc == 0 )) && [[ "${py_out}" != "ACL_STATUS=PY_NO_GETXATTR" ]]; then
      acl_result="${py_out}"
    elif (( py_rc != 0 )); then
      return 1
    fi
  fi
  if [[ -z "${acl_result}" ]]; then
    command -v getfacl >/dev/null 2>&1 || return 1
    local gf_out="" gf_rc=0
    set +e
    gf_out="$(getfacl --numeric --absolute-names --physical -- "${target}" 2>&1)"
    gf_rc=$?
    set -e
    (( gf_rc == 0 )) || return 1
    local gline bu=0 bg=0 bo=0
    while IFS= read -r gline || [[ -n "${gline}" ]]; do
      [[ -z "${gline}" || "${gline}" == \#* ]] && continue
      if [[ "${gline}" =~ ^user::[rwx-]{3}([[:space:]]|$) ]]; then bu=1
      elif [[ "${gline}" =~ ^group::[rwx-]{3}([[:space:]]|$) ]]; then bg=1
      elif [[ "${gline}" =~ ^other::[rwx-]{3}([[:space:]]|$) ]]; then bo=1
      else return 1
      fi
    done <<< "${gf_out}"
    (( bu == 1 && bg == 1 && bo == 1 )) || return 1
    acl_result="ACL_STATUS=NO_EXTENDED_ACL"
  fi
  [[ "${acl_result}" == "ACL_STATUS=NO_EXTENDED_ACL" ]] || return 1
  local ls_line ls_mode
  ls_line="$(ls -ld -- "${target}" 2>/dev/null)" || return 1
  ls_mode="${ls_line%%[[:space:]]*}"
  [[ "${ls_mode}" != *+ ]]
}

verify_root_parented_dir_chain() {
  local target_dir="$1"
  local expected_owner="$2"
  local expected_mode="$3"
  local stop_root="${4:-/}"
  case "${target_dir}" in
    /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*|/var/lib/mas-v4-staging|/var/lib/mas-v4-staging/*)
      return 1
      ;;
  esac
  local cur
  cur="$(dirname "${target_dir}")"
  while true; do
    check_owner_and_mode "${cur}" d "root:root" "0755" || return 1
    check_path_acl_clean "${cur}" || return 1
    [[ "${cur}" == "${stop_root}" || "${cur}" == "/" ]] && break
    cur="$(dirname "${cur}")"
  done
  check_owner_and_mode "${target_dir}" d "${expected_owner}" "${expected_mode}" || return 1
  check_path_acl_clean "${target_dir}" || return 1
  return 0
}

verify_log_dir_trust_chain() {
  verify_root_parented_dir_chain "$1" "root:$2" "0750" "${3:-/}"
}

resolve_systemd_cgroup_dir() {
  local cgroup_root="$1"
  local unit_name="$2"
  assert_no_symlink_chain "${cgroup_root}" || return 1
  [[ -d "${cgroup_root}" ]] || return 1
  local cg_rel
  cg_rel="$(systemctl show -p ControlGroup --value "${unit_name}" 2>/dev/null || printf '')"
  cg_rel="${cg_rel//$'\r'/}"
  cg_rel="${cg_rel%$'\n'}"
  [[ -n "${cg_rel}" && "${cg_rel}" == /* ]] || return 1
  case "${cg_rel}/" in
    *"/../"*|*"/./"*|*"//"*) return 1 ;;
  esac
  local full_dir="${cgroup_root}${cg_rel}"
  assert_no_symlink_chain "${full_dir}" && [[ -d "${full_dir}" ]] || return 1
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
    (( period > 0 && quota > 0 && quota <= 2 * period )) && return 0
    return 1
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
  [[ -d "${target_dir}" ]] || return 1
  local root_canon target_canon
  root_canon="$(readlink -f "${cgroup_root}")"
  target_canon="$(readlink -f "${target_dir}")"
  [[ "${target_canon}" == "${root_canon}/"* ]] || return 1
  local rel_under_root="${target_canon#"${root_canon}"}"
  case "/${rel_under_root}/" in
    *"/${expected_slice_segment}/"*) ;;
    *) return 1 ;;
  esac

  if [[ "${proc_pid}" =~ ^[0-9]+$ ]] && (( proc_pid > 0 )); then
    local proc_cg_file="/proc/${proc_pid}/cgroup"
    [[ -r "${proc_cg_file}" ]] || return 1
    local proc_cg_rel
    proc_cg_rel="$(awk -F: '$1=="0" {if (v=="") v=$3} END {print v}' "${proc_cg_file}")"
    case "/${proc_cg_rel}/" in
      *"/${expected_slice_segment}/"*) ;;
      *) return 1 ;;
    esac
  fi

  local eff_mem="" eff_pids="" eff_cpu="" eff_cpu_num="" eff_cpu_den=""
  local cur="${target_canon}"
  while [[ "${cur}" != "${root_canon}" && "${cur}" == "${root_canon}/"* ]]; do
    if [[ -r "${cur}/memory.max" ]]; then
      local mraw
      mraw="$(tr -d '[:space:]' < "${cur}/memory.max" 2>/dev/null || printf '')"
      if [[ "${mraw}" != "max" ]]; then
        [[ "${mraw}" =~ ^[0-9]+$ ]] && (( mraw > 0 )) || return 1
        [[ -z "${eff_mem}" ]] || (( mraw < eff_mem )) && eff_mem="${mraw}"
      fi
    fi
    if [[ -r "${cur}/pids.max" ]]; then
      local praw
      praw="$(tr -d '[:space:]' < "${cur}/pids.max" 2>/dev/null || printf '')"
      if [[ "${praw}" != "max" ]]; then
        [[ "${praw}" =~ ^[0-9]+$ ]] && (( praw > 0 )) || return 1
        [[ -z "${eff_pids}" ]] || (( praw < eff_pids )) && eff_pids="${praw}"
      fi
    fi
    if [[ -r "${cur}/cpu.max" ]]; then
      local craw="" c_rc=0
      IFS= read -r craw < "${cur}/cpu.max" || true
      parse_cpu_max_ok "${craw}" || c_rc=$?
      (( c_rc == 1 )) && return 1
      if (( c_rc == 0 )) && [[ "${craw}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
        local cnum="${BASH_REMATCH[1]}" cden="${BASH_REMATCH[2]}"
        if [[ -z "${eff_cpu}" ]] || (( cnum * eff_cpu_den < eff_cpu_num * cden )); then
          eff_cpu="${craw}"; eff_cpu_num="${cnum}"; eff_cpu_den="${cden}"
        fi
      fi
    fi
    cur="$(dirname "${cur}")"
  done

  [[ -n "${eff_mem}" ]] && (( eff_mem > 0 && eff_mem <= CGROUP_MEM_CEILING )) || return 1
  [[ -n "${eff_cpu}" ]] && (( eff_cpu_num > 0 && eff_cpu_den > 0 && eff_cpu_num <= 2 * eff_cpu_den )) || return 1
  [[ -n "${eff_pids}" ]] && (( eff_pids > 0 && eff_pids <= CGROUP_PIDS_CEILING )) || return 1
  printf 'memory.max=%s|cpu.max=%s|pids.max=%s|cgroup=%s' "${eff_mem}" "${eff_cpu}" "${eff_pids}" "${rel_under_root}"
  return 0
}

parse_systemd_cpu_quota_ms() {
  local raw="${1:-}"
  raw="${raw//[[:space:]]/}"
  if [[ "${raw}" == "infinity" || -z "${raw}" ]]; then
    printf '0'
    return 1
  fi
  if [[ "${raw}" =~ ^([0-9]+)(\.([0-9]+))?s$ ]]; then
    local whole="${BASH_REMATCH[1]}"
    local frac="${BASH_REMATCH[3]:-}"
    frac="${frac}000"
    frac="${frac:0:3}"
    printf '%d' $(( 10#${whole} * 1000 + 10#${frac} ))
    return 0
  elif [[ "${raw}" =~ ^([0-9]+)ms$ ]]; then
    printf '%d' $(( 10#${BASH_REMATCH[1]} ))
    return 0
  fi
  printf '0'
  return 1
}

verify_runner_slice_state_honestly() {
  local cgroup_root="$1"
  local unit_file="$2"
  local slice_name="mas-v4-staging-runner.slice"
  local active_state cg_rel

  active_state="$(systemctl show -p ActiveState --value "${slice_name}" 2>/dev/null || printf 'unknown')"
  cg_rel="$(systemctl show -p ControlGroup --value "${slice_name}" 2>/dev/null || printf '')"
  if [[ "${active_state}" == "active" && -n "${cg_rel}" && -d "${cgroup_root}${cg_rel}" ]]; then
    local cg_dir summary
    if cg_dir="$(resolve_systemd_cgroup_dir "${cgroup_root}" "${slice_name}")" && \
       summary="$(verify_cgroup_limits_in_hierarchy "${cgroup_root}" "${cg_dir}" "${slice_name}")"; then
      printf 'ACTIVE_VERIFIED|%s' "${summary}"
      return 0
    fi
    return 1
  fi

  check_owner_and_mode "${unit_file}" f "root:root" "0644" || return 1
  local mem_max cpu_raw tasks_max mem_acc cpu_acc tasks_acc
  mem_max="$(systemctl show -p MemoryMax --value "${slice_name}" 2>/dev/null || printf '')"
  cpu_raw="$(systemctl show -p CPUQuotaPerSecUSec --value "${slice_name}" 2>/dev/null || printf '')"
  tasks_max="$(systemctl show -p TasksMax --value "${slice_name}" 2>/dev/null || printf '')"
  mem_acc="$(systemctl show -p MemoryAccounting --value "${slice_name}" 2>/dev/null || printf '')"
  cpu_acc="$(systemctl show -p CPUAccounting --value "${slice_name}" 2>/dev/null || printf '')"
  tasks_acc="$(systemctl show -p TasksAccounting --value "${slice_name}" 2>/dev/null || printf '')"

  [[ "${mem_acc}" == "yes" && "${cpu_acc}" == "yes" && "${tasks_acc}" == "yes" ]] || return 1
  [[ "${mem_max}" =~ ^[0-9]+$ ]] && (( mem_max > 0 && mem_max <= CGROUP_MEM_CEILING )) || return 1
  [[ "${tasks_max}" =~ ^[0-9]+$ ]] && (( tasks_max > 0 && tasks_max <= CGROUP_PIDS_CEILING )) || return 1
  local cpu_ms
  cpu_ms="$(parse_systemd_cpu_quota_ms "${cpu_raw}")" || return 1
  (( cpu_ms > 0 && cpu_ms <= 2000 )) || return 1
  printf 'INACTIVE_CONFIGURED|ActiveState=%s|MemoryMax=%s|CPUQuota=%s|TasksMax=%s' \
    "${active_state}" "${mem_max}" "${cpu_raw}" "${tasks_max}"
  return 0
}

is_tcp_port_listening() {
  local port="$1"
  local ss_out
  ss_out="$(ss -H -ltn 2>/dev/null || printf '')"
  awk -v p=":${port}" '$4 ~ p"$" { found=1 } END { exit(found ? 0 : 1) }' <<< "${ss_out}"
}

extract_json_field() {
  local file="$1"
  local key="$2"
  awk -v k="\"${key}\"" '
    index($0, k) > 0 {
      s = $0
      sub(/^.*:[[:space:]]*"/, "", s)
      sub(/".*$/, "", s)
      if (v == "") v = s
    }
    END { print v }
  ' "${file}"
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${SL2E_ALLOW_SOURCE:-0}" == "1" ]]; then
  return 0
fi

load_sl2e_paths_contract || { printf '[ABORT] Missing, malformed, or untrusted sl2e-common-paths.env contract\n' >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sl2e-04-postinstall-verify-and-rollback.sh [mode]
  --verify              Verify SL2E staging isolation, nested cgroups, root-anchored logs/snapshots/pglogs, ACLs, listeners & probe (default)
  --rollback-stop-only  Non-destructively stop & disable ONLY postgresql@16-mas_v4_staging.service
                        after independently proving cluster identity & sysid (preserves ALL data & packages)
  -h, --help            Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify) MODE="verify" ;;
    --rollback-stop-only) MODE="stop-only" ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '[ERROR] Unknown or forbidden option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

verify_protected_services() {
  local svc units_out state
  for svc in apache2 mariadb ssh ufw; do
    units_out="$(systemctl list-unit-files "${svc}.service" --no-legend 2>/dev/null || printf '')"
    if awk -v u="${svc}.service" '$1 == u {found=1} END {exit(found ? 0 : 1)}' <<< "${units_out}"; then
      state="$(systemctl is-active "${svc}.service" 2>/dev/null || printf 'inactive')"
      if [[ "${state}" == "active" ]]; then
        pass "Protected legacy/system service undisturbed: ${svc}.service (${state})"
      else
        fail "Protected service ${svc}.service degraded (state=${state})!"
      fi
    fi
  done
}

verify_staging_identity_strict() {
  check_owner_and_mode "${IDENTITY_FILE}" f "root:root" "0644" || {
    fail "Missing, symlinked, or untrusted ownership/mode on ${IDENTITY_FILE}"
    return 1
  }
  check_owner_and_mode "${PG_DATA_DIR}" d "postgres:postgres" "0700" || {
    fail "Missing, symlinked, or unsafe perms on ${PG_DATA_DIR}"
    return 1
  }

  local rec_sysid rec_cluster rec_unit pg_ctl_out disk_sysid
  rec_sysid="$(extract_json_field "${IDENTITY_FILE}" "clusterSystemIdentifier")"
  rec_cluster="$(extract_json_field "${IDENTITY_FILE}" "clusterName")"
  rec_unit="$(extract_json_field "${IDENTITY_FILE}" "serviceUnit")"
  pg_ctl_out="$(/usr/lib/postgresql/16/bin/pg_controldata -D "${PG_DATA_DIR}" 2>/dev/null || printf '')"
  disk_sysid="$(awk -F: '/Database system identifier:/ {gsub(/[[:space:]]+/,"",$2); if (v=="") v=$2} END {print v}' <<< "${pg_ctl_out}")"

  [[ "${rec_cluster}" == "16/${PG_CLUSTER_NAME}" ]] || { fail "Cluster name mismatch in identity record: ${rec_cluster}"; return 1; }
  [[ "${rec_unit}" == "${PG_SERVICE_UNIT}" ]] || { fail "Service unit mismatch in identity record: ${rec_unit}"; return 1; }
  [[ -n "${rec_sysid}" && "${rec_sysid}" == "${disk_sysid}" ]] || { fail "Cluster system identifier mismatch (recorded=${rec_sysid:-?}, disk=${disk_sysid:-?})"; return 1; }
  pass "Verified MAS V4 staging cluster identity (cluster=${rec_cluster}, sysid=${disk_sysid})"
  return 0
}

if [[ "${MODE}" == "verify" ]]; then
  printf '=== MLATIGRADE / MAS V4 SL2E STAGE 04: POST-INSTALL VERIFICATION (%s) ===\n' "${SCRIPT_VERSION}"
  [[ "$(id -u)" -eq 0 ]] || { printf '[ABORT] --verify requires root to inspect full listener PIDs and root-owned env modes\n' >&2; exit 1; }

  [[ ! -e /etc/postgresql/16/main && ! -L /etc/postgresql/16/main ]] && pass 'SL2E-R01: /etc/postgresql/16/main absent' || fail 'SL2E-R01 breach: 16/main exists'
  if is_tcp_port_listening 5432; then
    fail 'Port 5432 unexpectedly bound!'
  else
    pass 'Port 5432 remains unbound'
  fi

  if ! verify_staging_identity_strict; then
    true
  fi

  if check_owner_and_mode "${INSTALLED_CONTRACT_FILE}" f "root:root" "0644" && check_path_acl_clean "${INSTALLED_CONTRACT_FILE}" && load_sl2e_paths_contract "${INSTALLED_CONTRACT_FILE}"; then
    pass "Immutable installed contract (${INSTALLED_CONTRACT_FILE}) root:root 0644, ACL clean, & all 36 invariants verified"
  else
    fail "Immutable installed contract missing, unsafe, or invalid (${INSTALLED_CONTRACT_FILE})"
  fi

  if [[ "$(getent passwd "${STAGING_USER}" | cut -d: -f7)" == "/usr/sbin/nologin" ]]; then
    pass "${STAGING_USER} shell is strictly non-interactive (/usr/sbin/nologin)"
  else
    fail "${STAGING_USER} does not use /usr/sbin/nologin"
  fi
  if verify_log_dir_trust_chain "${STAGING_LOG_DIR}" "${STAGING_USER}"; then
    pass "Log directory (${STAGING_LOG_DIR}) & root:root 0755 ancestor chain + ACLs verified (0750 root:${STAGING_USER})"
  else
    fail "Unsafe trust chain, ACL, or ownership/mode on log directory (${STAGING_LOG_DIR})"
  fi
  if verify_root_parented_dir_chain "${STAGING_SNAPSHOTS_DIR}" "root:${STAGING_USER}" "0750"; then
    pass "Immutable snapshots directory (${STAGING_SNAPSHOTS_DIR}) & root:root 0755 ancestor chain + ACLs verified (0750 root:${STAGING_USER})"
  else
    fail "Unsafe trust chain, ACL, or ownership/mode on immutable snapshots directory (${STAGING_SNAPSHOTS_DIR})"
  fi
  if verify_root_parented_dir_chain "${PG_CLUSTER_LOG_DIR}" "postgres:postgres" "0750"; then
    pass "Isolated PG16 cluster log directory (${PG_CLUSTER_LOG_DIR}) & root:root 0755 ancestor chain + ACLs verified (0750 postgres:postgres)"
  else
    fail "Unsafe trust chain, ACL, or ownership/mode on isolated PG16 cluster log directory (${PG_CLUSTER_LOG_DIR})"
  fi

  if [[ -e "${LEGACY_OBSOLETE_LOG_DIR}" || -L "${LEGACY_OBSOLETE_LOG_DIR}" ]]; then
    fail "Residual obsolete log path detected: ${LEGACY_OBSOLETE_LOG_DIR}"
  else
    pass "Obsolete log path ${LEGACY_OBSOLETE_LOG_DIR} absent"
  fi
  if [[ -e "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" || -L "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" ]]; then
    fail "Residual obsolete worker-parented snapshot path detected: ${LEGACY_OBSOLETE_SNAPSHOTS_DIR}"
  else
    pass "Obsolete worker-parented snapshot path ${LEGACY_OBSOLETE_SNAPSHOTS_DIR} absent"
  fi

  shopt -s nullglob dotglob
  PG_STRAY_LOGS=("${PG_LOG_DIR}"/*"${PG_CLUSTER_NAME}"*)
  shopt -u nullglob dotglob
  if (( ${#PG_STRAY_LOGS[@]} > 0 )); then
    fail "Unexpected cluster log target found in ${PG_LOG_DIR}: ${PG_STRAY_LOGS[*]}"
  else
    pass "No stray ${PG_CLUSTER_NAME} log files under package dir ${PG_LOG_DIR}"
  fi

  if check_owner_and_mode "${RUNTIME_ENV_FILE}" f "root:${STAGING_USER}" "0640" && check_path_acl_clean "${RUNTIME_ENV_FILE}" && \
     ! grep -qE '^(MAS_PG_BOOTSTRAP_PASSWORD|MAS_PG_MIGRATOR_PASSWORD|MAS_PG_MAINTENANCE_PASSWORD)=' "${RUNTIME_ENV_FILE}"; then
    pass "Runtime env (${RUNTIME_ENV_FILE}) 0640 root:${STAGING_USER}, ACL clean, with zero privileged passwords"
  else
    fail "Runtime env permissions, ACL, or credential isolation unsafe (${RUNTIME_ENV_FILE})"
  fi
  if check_owner_and_mode "${ADMIN_ENV_FILE}" f "root:root" "0600" && check_path_acl_clean "${ADMIN_ENV_FILE}"; then
    pass "Admin credential env (${ADMIN_ENV_FILE}) strictly 0600 root:root & ACL clean"
  else
    fail "Admin credential env missing, ACL-polluted, or unsafe mode (${ADMIN_ENV_FILE})"
  fi

  MAINPID="$(systemctl show -p MainPID --value "${PG_SERVICE_UNIT}" 2>/dev/null || printf '0')"
  SOCK_RAW="$(ss -H -ltnp 2>/dev/null || printf '')"
  SOCK_LINES="$(awk -v p=":${PG_PORT}" '$4 ~ p"$" {print}' <<< "${SOCK_RAW}")"
  if [[ -z "${SOCK_LINES}" ]]; then
    fail "No active listener found on port ${PG_PORT}"
  else
    BAD_SOCK=0
    while IFS= read -r sline; do
      EP="$(awk '{print $4}' <<< "${sline}")"
      if [[ "${EP}" != "127.0.0.1:${PG_PORT}" && "${EP}" != "[::1]:${PG_PORT}" ]]; then
        fail "Public/non-loopback listener detected on staging port: ${sline}"
        BAD_SOCK=1
      fi
      if [[ "${sline}" != *"pid=${MAINPID}"* ]]; then
        fail "Listener PID mismatch on ${EP}: expected pid=${MAINPID}, got: ${sline}"
        BAD_SOCK=1
      fi
    done <<< "${SOCK_LINES}"
    (( BAD_SOCK == 0 )) && pass "Exhaustive socket verification: port ${PG_PORT} bound strictly to loopback by PID ${MAINPID}"
  fi

  if PG_CG_DIR="$(resolve_systemd_cgroup_dir "/sys/fs/cgroup" "${PG_SERVICE_UNIT}")" && \
     PG_CG_OK="$(verify_cgroup_limits_in_hierarchy "/sys/fs/cgroup" "${PG_CG_DIR}" "mas-v4-staging-pg16.slice" "${MAINPID}")"; then
    pass "Actual nested cgroup v2 limits & PID ${MAINPID} membership enforced on ${PG_SERVICE_UNIT} (${PG_CG_OK})"
  else
    fail "Nested cgroup v2 path, PID membership, or effective limits failed on ${PG_SERVICE_UNIT}"
  fi

  if RUN_SLICE_INFO="$(verify_runner_slice_state_honestly "/sys/fs/cgroup" "/etc/systemd/system/mas-v4-staging-runner.slice")"; then
    pass "Runner slice state verified honestly: ${RUN_SLICE_INFO}"
  else
    fail "Runner slice mas-v4-staging-runner.slice unit or cgroup configuration invalid"
  fi

  if assert_no_symlink_chain "/opt/mas-v4-staging/runtime" && [[ -L "${NODE_SYMLINK}" ]]; then
    NODE_TARGET="$(readlink -f "${NODE_SYMLINK}")"
    if check_owner_and_mode "${NODE_TARGET}" d "root:root" "0755" && check_owner_and_mode "${NODE_TARGET}/bin/node" f "root:root" "0755" && check_path_acl_clean "${NODE_TARGET}/bin/node"; then
      NV="$("${NODE_TARGET}/bin/node" -v)"
      [[ "${NV}" =~ ^v24\. ]] && pass "Isolated Node.js 24 LTS verified (owner+mode+ACL+binary): ${NODE_TARGET}/bin/node (${NV})" || fail "Unexpected Node version: ${NV}"
    else
      fail "Node.js target path ownership/mode/ACL unsafe: ${NODE_TARGET}"
    fi
  else
    fail "Missing or unsafe isolated Node.js runtime symlink: ${NODE_SYMLINK}"
  fi

  check_owner_and_mode "${PROBE_DIR}" d "root:root" "0755" && check_path_acl_clean "${PROBE_DIR}" && pass "Probe parent dir ok (${PROBE_DIR} root:root 0755 + ACL clean)" || fail "Unsafe probe parent dir (${PROBE_DIR})"
  check_owner_and_mode "${PROBE_PATH}" f "root:root" "0755" && check_path_acl_clean "${PROBE_PATH}" && pass "Probe perms ok (root:root 0755 + ACL clean)" || fail "Unsafe probe perms or ACL"
  check_owner_and_mode "${SUDOERS_PATH}" f "root:root" "0440" && check_path_acl_clean "${SUDOERS_PATH}" && visudo -cf "${SUDOERS_PATH}" >/dev/null 2>&1 && pass "Sudoers perms, ACL & visudo -cf passed for ${SUDOERS_PATH}" || fail "Sudoers perms, ACL, or visudo -cf failed"

  if PROBE_JSON="$(su -s /bin/sh "${STAGING_USER}" -c "sudo -n ${PROBE_PATH}" 2>/dev/null)"; then
    if [[ "${PROBE_JSON}" == *'"provider":"NATIVE_PG16_STAGING"'* ]] && \
       [[ "${PROBE_JSON}" == *'"probeViaUnixSocket":true'* ]] && \
       [[ "${PROBE_JSON}" == *'"probeInetServerPort":null'* ]] && \
       [[ "${PROBE_JSON}" == *"\"livePort\":${PG_PORT}"* ]] && \
       [[ "${PROBE_JSON}" == *'"actualListeners":[{"localAddress":"127.0.0.1"'* ]] && \
       [[ "${PROBE_JSON}" == *'"dataDirMode":"0700"'* ]]; then
      pass "Live probe JSON verified via sudo -n as ${STAGING_USER} (Unix-socket livePort=${PG_PORT}, inet_server_port=null, loopback listeners verified)"
    else
      fail "Probe JSON missing required live evidence keys: ${PROBE_JSON}"
    fi
  else
    fail "sudo -n ${PROBE_PATH} failed as ${STAGING_USER}"
  fi

  if su -s /bin/sh "${STAGING_USER}" -c "sudo -n ${PROBE_PATH} --unexpected-arg" >/dev/null 2>&1; then
    fail 'SECURITY BREACH: sudoers accepted extra arg!'
  else
    pass 'Negative check passed: arbitrary CLI argument to probe rejected by sudoers'
  fi

  verify_protected_services
  printf '\nBlocking Failures: %d\n' "${FAIL_COUNT}"
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
  (( FAIL_COUNT == 0 )) && printf 'SL2E_VERIFY_STAGE4_PASSED\n' && exit 0
  printf 'SL2E_VERIFY_STAGE4_FAILED\n'
  exit 1
fi

if [[ "${MODE}" == "stop-only" ]]; then
  [[ "$(id -u)" -eq 0 ]] || { printf '[ABORT] --rollback-stop-only requires root\n' >&2; exit 1; }
  printf '=== MLATIGRADE / MAS V4 SL2E NON-DESTRUCTIVE ROLLBACK: SCOPED SERVICE STOP ONLY ===\n'

  if ! verify_staging_identity_strict; then
    printf '[ABORT] Refusing to stop service: staging cluster identity could not be independently verified!\n' >&2
    exit 1
  fi

  systemctl stop "${PG_SERVICE_UNIT}"
  systemctl disable "${PG_SERVICE_UNIT}" >/dev/null 2>&1 || fail "Failed to disable ${PG_SERVICE_UNIT}"

  if systemctl is-active --quiet "${PG_SERVICE_UNIT}"; then
    fail "${PG_SERVICE_UNIT} is STILL active after stop attempt!"
  else
    pass "Stopped ${PG_SERVICE_UNIT} cleanly (all data, packages, logs, & evidence preserved)"
  fi

  if is_tcp_port_listening "${PG_PORT}"; then
    fail "Port ${PG_PORT} still listening after stopping ${PG_SERVICE_UNIT}!"
  else
    pass "Port ${PG_PORT} confirmed closed"
  fi

  verify_protected_services
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
  if (( FAIL_COUNT > 0 )); then
    printf 'SL2E_ROLLBACK_STOP_ONLY_FAILED\n'
    exit 1
  fi
  printf 'SL2E_ROLLBACK_STOP_ONLY_COMPLETE\n'
  exit 0
fi
