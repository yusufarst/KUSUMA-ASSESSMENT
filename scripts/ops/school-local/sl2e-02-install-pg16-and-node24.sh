#!/usr/bin/env bash
# ==============================================================================
# MAS V4 — SL2E Stage 02: Provenance-Verified PG 16 + Node 24 LTS Installer
# Target : Physical Server cbtmlati (Ubuntu 22.04 jammy x86_64)
# Status : SL2E UNDER REMEDIATION | OPERATIONAL NO-GO
#
# Stage 02 Complete APT Transaction Compatibility Hotfix (v2.3.0):
#   - Unified strict APT transaction parser (parse_apt_inst_line +
#     parse_and_classify_origin_list) shared by BOTH validate_apt_plan() and
#     extract_canonical_apt_actions(): supports NEW/UPGRADE, epochs/tildes,
#     exact arch, optional benign trailing `[]` (fail-closed on any non-empty
#     broken annotation), and multi-origin official Ubuntu updates+security.
#   - Explicitly reviewed, version- & provenance-pinned upgrade policy
#     (is_approved_apt_upgrade): allows PostgreSQL/libpq PGDG stack plus exact
#     required Breaks-triggered PGDG compatibility upgrades for dbconfig-common
#     and dbconfig-mysql (2.0.21 -> 2.0.24~pgdg22.04+1), rejecting all other
#     unrelated system upgrades fail-closed.
#   - Scoped PGDG APT preferences (write_pgdg_pin_file -> 99-mas-v4-pgdg-pin)
#     applied identically in isolated Stage 3 simulation and live Stage 5a
#     (Pin-Priority 100 for PGDG *, 500 only for the 7 reviewed packages).
#   - Preserves full unprivileged APT isolation, SIGPIPE/141 elimination,
#     multi-source candidate policy audit, signed-repo enforcement, Step 2
#     canonical action-set parity, and isolated temporary GNUPGHOME.
# ==============================================================================

set -eEuo pipefail
export LC_ALL=C
export COLUMNS=120

SCRIPT_VERSION="2.3.0-sl2e-stage02-transaction-hotfix"
CGROUP_MEM_CEILING=1610612736

PGDG_EXPECTED_FPR="B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8"
PGDG_KEY_URL="https://www.postgresql.org/media/keys/ACCC4CF8.asc"
PGDG_KEYRING_PATH="/etc/apt/keyrings/apt.postgresql.org.asc"
PGDG_LIST_PATH="/etc/apt/sources.list.d/pgdg.list"
PGDG_PIN_PATH="/etc/apt/preferences.d/99-mas-v4-pgdg-pin"
CREATECLUSTER_CONF_DIR="/etc/postgresql-common/createcluster.d"
CREATECLUSTER_SNIPPET="/etc/postgresql-common/createcluster.d/zz-mas-v4-disable-main.conf"

NODE_KEYRING_URL="https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx"
NODE_RUNTIME_BASE="/opt/mas-v4-staging/runtime"

declare -a AUTHORIZED_NODE_PRIMARY_FPRS=(
  "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356"
  "DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7"
  "CC68F5A3106FF448322E48ED27F5E38D5B0A215F"
  "890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4"
  "C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C"
  "108F52B48DB57BB0CC439B2997B01419BD92F80A"
  "655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD"
  "8FCCA13FEF1D0C2E91008E09770F7A9A5AE15600"
)

CURRENT_STAGE="INIT"
CURRENT_STEP="startup"
APT_SIM_CONFIG_FILE=""
declare -a APT_SIM_OPTS=()

fail_abort() {
  printf '[ABORT] [%s/%s] %s\n' "${CURRENT_STAGE}" "${CURRENT_STEP}" "$1" >&2
  return 1
}

sha256_file() {
  local target="$1"
  local sum_line
  sum_line="$(sha256sum "${target}")"
  printf '%s' "${sum_line%% *}"
}

read_plan_kv() {
  local plan_file="$1"
  local key="$2"
  local found=0
  local value=""
  local line
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    case "${line}" in
      "${key}="*)
        found=$((found + 1))
        value="${line#"${key}="}"
        ;;
    esac
  done < "${plan_file}"
  if (( found != 1 )) || [[ -z "${value}" ]]; then
    fail_abort "Plan file ${plan_file} missing or ambiguous key '${key}' (count=${found})"
    return 1
  fi
  printf '%s' "${value}"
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

assert_no_symlink_chain() {
  local target="$1"
  local cur="${target}"
  [[ "${target}" == /* ]] || { fail_abort "Path must be absolute: ${target}"; return 1; }
  while [[ "${cur}" != "/" && -n "${cur}" ]]; do
    if [[ -L "${cur}" ]]; then
      fail_abort "Symlink forbidden in path chain: ${cur} (target=${target})"
      return 1
    fi
    cur="$(dirname "${cur}")"
  done
  return 0
}

assert_safe_dir_non_world_writable() {
  local dir="$1"
  local expected_owner="$2"
  assert_no_symlink_chain "${dir}" || return 1
  [[ -d "${dir}" ]] || { fail_abort "Required directory missing: ${dir}"; return 1; }
  local owner mode_raw mode_str
  owner="$(stat -c '%U:%G' "${dir}" 2>/dev/null || printf 'unknown:unknown')"
  mode_raw="$(stat -c '%a' "${dir}" 2>/dev/null || printf '')"
  mode_str="$(normalize_octal_mode "${mode_raw}")"
  [[ "${mode_str}" != "invalid" ]] || { fail_abort "Invalid mode on ${dir}: ${mode_raw}"; return 1; }
  [[ "${owner}" == "${expected_owner}" ]] || { fail_abort "Unexpected owner on ${dir}: expected=${expected_owner}, actual=${owner}"; return 1; }
  local g_digit="${mode_str:2:1}"
  local o_digit="${mode_str:3:1}"
  if (( (8#${g_digit} & 2) != 0 || (8#${o_digit} & 2) != 0 )); then
    fail_abort "Group/world-writable directory forbidden: ${dir} (mode=${mode_str})"
    return 1
  fi
  return 0
}

assert_safe_plan_path() {
  local plan_path="$1"
  local require_existing="${2:-0}"
  [[ -n "${plan_path}" && "${plan_path}" == /* ]] || { fail_abort "Plan file must be absolute: ${plan_path}"; return 1; }
  case "${plan_path}" in
    /tmp/*|/var/tmp/*|/dev/shm/*)
      fail_abort "Unsafe shared temp directory forbidden for reviewed plan file: ${plan_path}"
      return 1
      ;;
  esac
  local parent
  parent="$(dirname "${plan_path}")"
  assert_no_symlink_chain "${plan_path}" || return 1
  [[ -d "${parent}" ]] || { fail_abort "Plan parent directory missing: ${parent}"; return 1; }
  local pmode
  pmode="$(normalize_octal_mode "$(stat -c '%a' "${parent}" 2>/dev/null || printf '')")"
  [[ "${pmode}" == "0700" ]] || { fail_abort "Plan parent directory ${parent} MUST be private mode 0700 (got: ${pmode})"; return 1; }
  if [[ "${require_existing}" -eq 1 ]]; then
    [[ -f "${plan_path}" && ! -L "${plan_path}" ]] || { fail_abort "Missing or symlinked plan file: ${plan_path}"; return 1; }
    local fmode
    fmode="$(normalize_octal_mode "$(stat -c '%a' "${plan_path}" 2>/dev/null || printf '')")"
    [[ "${fmode}" == "0600" ]] || { fail_abort "Reviewed plan file ${plan_path} MUST be mode 0600 (got: ${fmode})"; return 1; }
  fi
  return 0
}

extract_single_apt_candidate_version() {
  local policy_file="$1"
  local expected_pkg="$2"
  [[ -r "${policy_file}" ]] || { fail_abort "Unreadable APT policy file: ${policy_file}"; return 1; }
  local parsed
  parsed="$(awk -v target="${expected_pkg}" '
    BEGIN { stanza_count = 0; cand_count = 0; in_target = 0; cand_val = "" }
    { sub(/\r$/, "", $0) }
    /^[^[:space:]][^:]+:[[:space:]]*$/ {
      pkg = $0
      sub(/:[[:space:]]*$/, "", pkg)
      in_target = (pkg == target)
      if (in_target) { stanza_count++ }
      next
    }
    in_target && /^[[:space:]]+Candidate:[[:space:]]*/ {
      cand_count++
      val = $0
      sub(/^[[:space:]]+Candidate:[[:space:]]*/, "", val)
      sub(/[[:space:]]+$/, "", val)
      cand_val = val
    }
    END {
      printf "%d|%d|%s\n", stanza_count, cand_count, cand_val
    }
  ' "${policy_file}")"

  local stanza_cnt cand_cnt cand_ver
  IFS='|' read -r stanza_cnt cand_cnt cand_ver <<< "${parsed}"
  if (( stanza_cnt != 1 )); then
    fail_abort "Expected exactly 1 apt-cache policy stanza for '${expected_pkg}', found ${stanza_cnt} in ${policy_file}"
    return 1
  fi
  if (( cand_cnt != 1 )); then
    fail_abort "Expected exactly 1 Candidate line for '${expected_pkg}', found ${cand_cnt} in ${policy_file}"
    return 1
  fi
  if [[ -z "${cand_ver}" || "${cand_ver}" == "(none)" || ! "${cand_ver}" =~ ^[0-9][0-9A-Za-z.+:~-]*$ ]]; then
    fail_abort "Missing, empty, or invalid Candidate version for '${expected_pkg}': '${cand_ver}'"
    return 1
  fi
  printf '%s' "${cand_ver}"
  return 0
}

write_pgdg_pin_file() {
  local dest_path="$1"
  local codename="$2"
  cat <<EOF > "${dest_path}"
# MAS V4 SL2E PGDG Pin: Prevent PGDG from replacing unrelated Ubuntu packages by default
Package: *
Pin: release o=apt.postgresql.org, a=${codename}-pgdg
Pin-Priority: 100

# Allow official PGDG PostgreSQL 16 core stack and explicitly reviewed dbconfig compatibility upgrades
Package: postgresql-16 postgresql-client-16 postgresql-common postgresql-client-common libpq5 dbconfig-common dbconfig-mysql
Pin: release o=apt.postgresql.org, a=${codename}-pgdg
Pin-Priority: 500
EOF
}

build_isolated_apt_opts() {
  local sim_root="$1"
  local pgdg_key_src="$2"
  local codename="$3"
  local host_etc_apt="${4:-/etc/apt}"
  local host_var_lib_apt="${5:-/var/lib/apt}"

  rm -rf "${sim_root}"
  mkdir -p "${sim_root}/etc/apt/sources.list.d" \
           "${sim_root}/etc/apt/apt.conf.d" \
           "${sim_root}/etc/apt/preferences.d" \
           "${sim_root}/var/lib/apt/lists/partial" \
           "${sim_root}/var/cache/apt/archives/partial" \
           "${sim_root}/var/log/apt"
  chmod 0700 "${sim_root}"

  if [[ -f "${host_etc_apt}/sources.list" && -r "${host_etc_apt}/sources.list" ]]; then
    cp "${host_etc_apt}/sources.list" "${sim_root}/etc/apt/sources.list"
  else
    : > "${sim_root}/etc/apt/sources.list"
  fi
  if [[ -d "${host_etc_apt}/sources.list.d" ]]; then
    local sf
    for sf in "${host_etc_apt}/sources.list.d/"*; do
      [[ -f "${sf}" && ! -L "${sf}" && -r "${sf}" ]] || continue
      case "$(basename "${sf}")" in
        pgdg.*) continue ;;
      esac
      cp "${sf}" "${sim_root}/etc/apt/sources.list.d/"
    done
  fi

  if [[ -f "${host_etc_apt}/apt.conf" && -r "${host_etc_apt}/apt.conf" ]]; then
    cp "${host_etc_apt}/apt.conf" "${sim_root}/etc/apt/apt.conf"
  else
    : > "${sim_root}/etc/apt/apt.conf"
  fi
  if [[ -d "${host_etc_apt}/apt.conf.d" ]]; then
    local cf base_cf
    for cf in "${host_etc_apt}/apt.conf.d/"*; do
      [[ -f "${cf}" && ! -L "${cf}" && -r "${cf}" ]] || continue
      base_cf="$(basename "${cf}")"
      case "${base_cf}" in
        zz-99-mas-v4-*|*.dpkg-*|*.ucf-*) continue ;;
      esac
      cp "${cf}" "${sim_root}/etc/apt/apt.conf.d/${base_cf}"
    done
  fi

  if [[ -f "${host_etc_apt}/preferences" && -r "${host_etc_apt}/preferences" ]]; then
    cp "${host_etc_apt}/preferences" "${sim_root}/etc/apt/preferences"
  else
    : > "${sim_root}/etc/apt/preferences"
  fi
  if [[ -d "${host_etc_apt}/preferences.d" ]]; then
    local pf base_pf
    for pf in "${host_etc_apt}/preferences.d/"*; do
      [[ -f "${pf}" && ! -L "${pf}" && -r "${pf}" ]] || continue
      base_pf="$(basename "${pf}")"
      case "${base_pf}" in
        99-mas-v4-pgdg-pin|*.dpkg-*|*.ucf-*) continue ;;
      esac
      cp "${pf}" "${sim_root}/etc/apt/preferences.d/${base_pf}"
    done
  fi
  write_pgdg_pin_file "${sim_root}/etc/apt/preferences.d/99-mas-v4-pgdg-pin" "${codename}"
  chmod 0644 "${sim_root}/etc/apt/preferences.d/99-mas-v4-pgdg-pin"

  if [[ -f "${host_var_lib_apt}/extended_states" && -r "${host_var_lib_apt}/extended_states" ]]; then
    cp "${host_var_lib_apt}/extended_states" "${sim_root}/var/lib/apt/extended_states"
  else
    : > "${sim_root}/var/lib/apt/extended_states"
  fi

  cp "${pgdg_key_src}" "${sim_root}/apt.postgresql.org.asc"
  chmod 0644 "${sim_root}/apt.postgresql.org.asc"
  printf 'deb [arch=amd64 signed-by=%s] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' \
    "${sim_root}/apt.postgresql.org.asc" "${codename}" > "${sim_root}/etc/apt/sources.list.d/pgdg.list"

  # Bootstrap config loaded FIRST via APT_CONFIG so system /etc/apt/apt.conf.d is NEVER read directly
  APT_SIM_CONFIG_FILE="${sim_root}/apt-sim-bootstrap.conf"
  cat <<EOF > "${APT_SIM_CONFIG_FILE}"
Dir::Etc "${sim_root}/etc/apt";
Dir::Etc::main "${sim_root}/etc/apt/apt.conf";
Dir::Etc::parts "${sim_root}/etc/apt/apt.conf.d";
Dir::Etc::sourcelist "${sim_root}/etc/apt/sources.list";
Dir::Etc::sourceparts "${sim_root}/etc/apt/sources.list.d";
Dir::Etc::preferences "${sim_root}/etc/apt/preferences";
Dir::Etc::preferencesparts "${sim_root}/etc/apt/preferences.d";
Dir::Etc::trusted "/etc/apt/trusted.gpg";
Dir::Etc::trustedparts "/etc/apt/trusted.gpg.d";
Dir::State "${sim_root}/var/lib/apt";
Dir::State::lists "${sim_root}/var/lib/apt/lists";
Dir::State::extended_states "${sim_root}/var/lib/apt/extended_states";
Dir::State::status "/var/lib/dpkg/status";
Dir::Cache "${sim_root}/var/cache/apt";
Dir::Cache::pkgcache "${sim_root}/var/cache/apt/pkgcache.bin";
Dir::Cache::srcpkgcache "${sim_root}/var/cache/apt/srcpkgcache.bin";
Dir::Cache::archives "${sim_root}/var/cache/apt/archives";
Dir::Log "${sim_root}/var/log/apt";
Dir::Log::Terminal "term.log";
Dir::Log::History "history.log";
EOF

  # Clear ALL update/dpkg/esm invoke hooks, enforce signed repos & re-pin isolated dirs at BOTH end of apt.conf.d and end of apt.conf
  local hook_clear_block
  hook_clear_block="$(cat <<EOF
// MAS V4 SL2E Simulation Isolation Override — clears inherited side-effect hooks & enforces signed repos
#clear APT::Update::Pre-Invoke;
#clear APT::Update::Post-Invoke;
#clear APT::Update::Post-Invoke-Success;
#clear APT::Update::Post-Invoke-Stats;
#clear DPkg::Pre-Invoke;
#clear DPkg::Post-Invoke;
#clear DPkg::Pre-Install-Pkgs;
#clear Scripts::Init;
#clear binary::apt::AptCli::Hooks;
Acquire::AllowInsecureRepositories "false";
Acquire::AllowDowngradeToInsecureRepositories "false";
APT::Get::AllowUnauthenticated "false";
Dir::Etc "${sim_root}/etc/apt";
Dir::State "${sim_root}/var/lib/apt";
Dir::State::lists "${sim_root}/var/lib/apt/lists";
Dir::State::extended_states "${sim_root}/var/lib/apt/extended_states";
Dir::State::status "/var/lib/dpkg/status";
Dir::Cache "${sim_root}/var/cache/apt";
Dir::Cache::pkgcache "${sim_root}/var/cache/apt/pkgcache.bin";
Dir::Cache::srcpkgcache "${sim_root}/var/cache/apt/srcpkgcache.bin";
Dir::Cache::archives "${sim_root}/var/cache/apt/archives";
Dir::Log "${sim_root}/var/log/apt";
EOF
)"
  printf '%s\n' "${hook_clear_block}" > "${sim_root}/etc/apt/apt.conf.d/zz-99-mas-v4-sim-isolation.conf"
  printf '\n%s\n' "${hook_clear_block}" >> "${sim_root}/etc/apt/apt.conf"

  # When running Stage 3 as root (e.g. during --execute parity check), allow APT's _apt sandbox user
  # traverse-only access into sim_root + ownership of partial dirs without exposing WORKDIR listing or gnupg.
  if [[ "$(id -u)" -eq 0 ]] && id -u _apt >/dev/null 2>&1; then
    local sim_parent
    sim_parent="$(dirname "${sim_root}")"
    chmod 0711 "${sim_parent}"
    chmod 0755 "${sim_root}" \
               "${sim_root}/etc" \
               "${sim_root}/etc/apt" \
               "${sim_root}/etc/apt/sources.list.d" \
               "${sim_root}/etc/apt/apt.conf.d" \
               "${sim_root}/etc/apt/preferences.d" \
               "${sim_root}/var" \
               "${sim_root}/var/lib" \
               "${sim_root}/var/lib/apt" \
               "${sim_root}/var/lib/apt/lists" \
               "${sim_root}/var/cache" \
               "${sim_root}/var/cache/apt" \
               "${sim_root}/var/cache/apt/archives" \
               "${sim_root}/var/log" \
               "${sim_root}/var/log/apt"
    chown _apt:root "${sim_root}/var/lib/apt/lists/partial" "${sim_root}/var/cache/apt/archives/partial"
    chmod 0700 "${sim_root}/var/lib/apt/lists/partial" "${sim_root}/var/cache/apt/archives/partial"
  fi

  APT_SIM_OPTS=(
    "-o" "Acquire::AllowInsecureRepositories=false"
    "-o" "Acquire::AllowDowngradeToInsecureRepositories=false"
    "-o" "APT::Get::AllowUnauthenticated=false"
    "-o" "Dir::Etc=${sim_root}/etc/apt"
    "-o" "Dir::Etc::main=apt.conf"
    "-o" "Dir::Etc::parts=apt.conf.d"
    "-o" "Dir::Etc::sourcelist=sources.list"
    "-o" "Dir::Etc::sourceparts=sources.list.d"
    "-o" "Dir::Etc::preferences=preferences"
    "-o" "Dir::Etc::preferencesparts=preferences.d"
    "-o" "Dir::Etc::trusted=/etc/apt/trusted.gpg"
    "-o" "Dir::Etc::trustedparts=/etc/apt/trusted.gpg.d"
    "-o" "Dir::State=${sim_root}/var/lib/apt"
    "-o" "Dir::State::lists=${sim_root}/var/lib/apt/lists"
    "-o" "Dir::State::extended_states=${sim_root}/var/lib/apt/extended_states"
    "-o" "Dir::State::status=/var/lib/dpkg/status"
    "-o" "Dir::Cache=${sim_root}/var/cache/apt"
    "-o" "Dir::Cache::pkgcache=${sim_root}/var/cache/apt/pkgcache.bin"
    "-o" "Dir::Cache::srcpkgcache=${sim_root}/var/cache/apt/srcpkgcache.bin"
    "-o" "Dir::Cache::archives=${sim_root}/var/cache/apt/archives"
    "-o" "Dir::Log=${sim_root}/var/log/apt"
  )
}

verify_isolated_apt_config() {
  local sim_root="$1"
  local dump_file="$2"
  [[ -r "${dump_file}" ]] || { fail_abort "Missing effective apt-config dump: ${dump_file}"; return 1; }

  local -A cfg_vals=()
  local line key key_lc val val_lc
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    if [[ "${line}" =~ ^([^[:space:]]+)[[:space:]]+\"(.*)\"\;$ ]]; then
      key="${BASH_REMATCH[1]}"
      key_lc="${key,,}"
      val="${BASH_REMATCH[2]}"
      val_lc="${val,,}"
      # Reject ANY remaining non-empty update/dpkg/esm invoke hook or insecure repository bypass
      case "${key_lc}" in
        apt::update::pre-invoke|apt::update::pre-invoke::*|\
        apt::update::post-invoke|apt::update::post-invoke::*|\
        apt::update::post-invoke-success|apt::update::post-invoke-success::*|\
        apt::update::post-invoke-stats|apt::update::post-invoke-stats::*|\
        dpkg::pre-invoke|dpkg::pre-invoke::*|\
        dpkg::post-invoke|dpkg::post-invoke::*|\
        dpkg::pre-install-pkgs|dpkg::pre-install-pkgs::*|\
        scripts::init|scripts::init::*|\
        binary::apt::aptcli::hooks|binary::apt::aptcli::hooks::*)
          if [[ -n "${val}" ]]; then
            fail_abort "Inherited APT hook NOT cleared in isolated config: ${key} = \"${val}\""
            return 1
          fi
          ;;
        acquire::allowinsecurerepositories|\
        acquire::allowdowngradetoinsecurerepositories|\
        apt::get::allowunauthenticated)
          if [[ "${val_lc}" == "true" || "${val_lc}" == "1" || "${val_lc}" == "yes" ]]; then
            fail_abort "Insecure APT repository setting forbidden: ${key} = \"${val}\""
            return 1
          fi
          ;;
      esac
      cfg_vals["${key_lc}"]="${val}"
    fi
  done < "${dump_file}"

  local req_key eff_val eff_val_clean clean_sim="${sim_root%/}"
  local cache_base="${cfg_vals[dir::cache]:-}"
  local state_base="${cfg_vals[dir::state]:-}"
  cache_base="${cache_base%/}"
  state_base="${state_base%/}"

  for req_key in \
    "dir::cache" \
    "dir::cache::pkgcache" \
    "dir::cache::srcpkgcache" \
    "dir::cache::archives" \
    "dir::state" \
    "dir::state::lists" \
    "dir::state::extended_states" \
    "dir::log" \
    "dir::etc"; do
    eff_val="${cfg_vals[${req_key}]:-}"
    if [[ -z "${eff_val}" ]]; then
      fail_abort "Missing effective isolated APT setting: ${req_key}"
      return 1
    fi
    eff_val_clean="${eff_val%/}"
    # Resolve relative sub-keys (e.g. pkgcache.bin under isolated Dir::Cache) or require full sim_root prefix
    if [[ "${eff_val_clean}" == /* ]]; then
      if [[ "${eff_val_clean}" != "${clean_sim}" && "${eff_val_clean}" != "${clean_sim}/"* ]]; then
        fail_abort "APT setting ${req_key} escapes isolated sim_root (${clean_sim}): '${eff_val}'"
        return 1
      fi
    else
      case "${req_key}" in
        dir::cache::pkgcache|dir::cache::srcpkgcache|dir::cache::archives)
          if [[ "${cache_base}" != "${clean_sim}" && "${cache_base}" != "${clean_sim}/"* ]]; then
            fail_abort "Relative ${req_key}='${eff_val}' lacks isolated Dir::Cache under ${clean_sim}"
            return 1
          fi
          ;;
        dir::state::lists|dir::state::extended_states)
          if [[ "${state_base}" != "${clean_sim}" && "${state_base}" != "${clean_sim}/"* ]]; then
            fail_abort "Relative ${req_key}='${eff_val}' lacks isolated Dir::State under ${clean_sim}"
            return 1
          fi
          ;;
        *)
          fail_abort "Unexpected relative path for ${req_key}: '${eff_val}'"
          return 1
          ;;
      esac
    fi
  done
  return 0
}

check_isolated_apt_update_log() {
  local sim_root="$1"
  local log_file="$2"
  [[ -r "${log_file}" ]] || { fail_abort "Missing isolated APT update log: ${log_file}"; return 1; }
  local clean_sim="${sim_root%/}"
  local line scrubbed
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    scrubbed="${line//"${clean_sim}"/SIMROOT_ISOLATED}"
    if [[ "${scrubbed}" =~ [Pp]ermission[[:space:]]+denied ]] || \
       [[ "${scrubbed}" =~ RemoveCaches ]] || \
       [[ "${scrubbed}" =~ (NO_PUBKEY|EXPKEYSIG|KEYEXPIRED|REVKEYSIG|BADSIG|not[[:space:]]+signed|allow-insecure-repositories|insecurely) ]] || \
       [[ "${scrubbed}" =~ (^|[^[:alnum:]_./-])/var/(cache|lib|log)/apt(/|$|[[:space:]]|[^[:alnum:]_./-]) ]]; then
      fail_abort "Isolated apt-get update reported cache/state leak, permission warning, or unsigned metadata: ${line}"
      return 1
    fi
  done < "${log_file}"
  return 0
}

PARSED_INST_PKG=""
PARSED_INST_MODE=""
PARSED_INST_OLD_VER=""
PARSED_INST_NEW_VER=""
PARSED_INST_ORIGIN_RAW=""
PARSED_INST_ARCH=""
PARSED_INST_TRAIL=""
PARSED_ORIGIN_CLASSES=""

assert_no_apt_tx_errors() {
  local line="$1"
  if [[ "${line}" =~ ^Remv[[:space:]]+ ]]; then
    fail_abort "APT proposes forbidden package removal (ZERO removals allowed): ${line}"
    return 1
  fi
  if [[ "${line}" =~ ^(E:|The[[:space:]]+following[[:space:]]+packages[[:space:]]+have[[:space:]]+unmet[[:space:]]+dependencies|Broken[[:space:]]+|Unable[[:space:]]+to[[:space:]]+correct[[:space:]]+problems|You[[:space:]]+have[[:space:]]+held[[:space:]]+broken[[:space:]]+packages) ]]; then
    fail_abort "APT transaction reports unresolved dependency or broken package error: ${line}"
    return 1
  fi
  return 0
}

parse_and_classify_origin_list() {
  local origin_raw="$1"
  PARSED_ORIGIN_CLASSES=""
  origin_raw="${origin_raw#"${origin_raw%%[![:space:]]*}"}"
  origin_raw="${origin_raw%"${origin_raw##*[![:space:]]}"}"
  if [[ -z "${origin_raw}" || "${origin_raw}" == ,* || "${origin_raw}" == *, || "${origin_raw}" == *,,* ]]; then
    fail_abort "Malformed or empty APT origin list: '${origin_raw}'"
    return 1
  fi

  local -a raw_items=()
  IFS=',' read -r -a raw_items <<< "${origin_raw}"
  if (( ${#raw_items[@]} == 0 || ${#raw_items[@]} > 2 )); then
    fail_abort "Unsupported APT origin label count (${#raw_items[@]}): '${origin_raw}'"
    return 1
  fi

  local -A seen_cls=()
  local -a classes=()
  local item cls
  for item in "${raw_items[@]}"; do
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    cls=""
    case "${item}" in
      "PostgreSQL for Debian/Ubuntu repository:jammy-pgdg"|\
      "apt.postgresql.org:jammy-pgdg"|\
      "apt.postgresql.org:22.04/jammy-pgdg")
        cls="PGDG"
        ;;
      "Ubuntu:22.04/jammy")
        cls="UBUNTU:jammy"
        ;;
      "Ubuntu:22.04/jammy-updates")
        cls="UBUNTU:jammy-updates"
        ;;
      "Ubuntu:22.04/jammy-security")
        cls="UBUNTU:jammy-security"
        ;;
      "Ubuntu:22.04/jammy-backports")
        cls="UBUNTU:jammy-backports"
        ;;
    esac
    if [[ -z "${cls}" ]]; then
      fail_abort "Unapproved APT origin label '${item}' in '${origin_raw}'"
      return 1
    fi
    if [[ -n "${seen_cls[${cls}]:-}" ]]; then
      fail_abort "Duplicate APT origin class '${cls}' in '${origin_raw}'"
      return 1
    fi
    seen_cls["${cls}"]=1
    classes+=("${cls}")
  done

  if (( ${#classes[@]} == 1 )); then
    PARSED_ORIGIN_CLASSES="${classes[0]}"
    return 0
  fi

  local c0="${classes[0]}" c1="${classes[1]}" sorted_pair
  if [[ "${c0}" < "${c1}" ]]; then
    sorted_pair="${c0},${c1}"
  else
    sorted_pair="${c1},${c0}"
  fi
  if [[ "${sorted_pair}" != "UBUNTU:jammy-security,UBUNTU:jammy-updates" ]]; then
    fail_abort "Unapproved multi-origin combination '${sorted_pair}' in '${origin_raw}'"
    return 1
  fi
  PARSED_ORIGIN_CLASSES="${sorted_pair}"
  return 0
}

parse_apt_inst_line() {
  local line="$1"
  PARSED_INST_PKG=""
  PARSED_INST_MODE=""
  PARSED_INST_OLD_VER=""
  PARSED_INST_NEW_VER=""
  PARSED_INST_ORIGIN_RAW=""
  PARSED_INST_ARCH=""
  PARSED_INST_TRAIL=""
  PARSED_ORIGIN_CLASSES=""

  local trail_raw=""
  if [[ "${line}" =~ ^Inst[[:space:]]+([^[:space:]]+)[[:space:]]+\[([^]]+)\][[:space:]]+\(([^[:space:]]+)[[:space:]]+([^][()]+)[[:space:]]+\[([^]]+)\]\)(.*)$ ]]; then
    PARSED_INST_MODE="UPGRADE"
    PARSED_INST_PKG="${BASH_REMATCH[1]}"
    PARSED_INST_OLD_VER="${BASH_REMATCH[2]}"
    PARSED_INST_NEW_VER="${BASH_REMATCH[3]}"
    PARSED_INST_ORIGIN_RAW="${BASH_REMATCH[4]}"
    PARSED_INST_ARCH="${BASH_REMATCH[5]}"
    trail_raw="${BASH_REMATCH[6]}"
  elif [[ "${line}" =~ ^Inst[[:space:]]+([^[:space:]]+)[[:space:]]+\(([^[:space:]]+)[[:space:]]+([^][()]+)[[:space:]]+\[([^]]+)\]\)(.*)$ ]]; then
    PARSED_INST_MODE="NEW"
    PARSED_INST_PKG="${BASH_REMATCH[1]}"
    PARSED_INST_NEW_VER="${BASH_REMATCH[2]}"
    PARSED_INST_ORIGIN_RAW="${BASH_REMATCH[3]}"
    PARSED_INST_ARCH="${BASH_REMATCH[4]}"
    trail_raw="${BASH_REMATCH[5]}"
  else
    fail_abort "Unparseable APT Inst line (missing verifiable origin/arch metadata): ${line}"
    return 1
  fi

  trail_raw="${trail_raw#"${trail_raw%%[![:space:]]*}"}"
  trail_raw="${trail_raw%"${trail_raw##*[![:space:]]}"}"
  if [[ -n "${trail_raw}" && "${trail_raw}" != "[]" ]]; then
    fail_abort "APT Inst line carries non-empty unresolved/broken dependency annotation '${trail_raw}': ${line}"
    return 1
  fi
  PARSED_INST_TRAIL="${trail_raw}"

  if [[ ! "${PARSED_INST_PKG}" =~ ^[a-z0-9][a-z0-9+.-]+(:[a-z0-9-]+)?$ ]]; then
    fail_abort "Invalid Debian package name '${PARSED_INST_PKG}' in APT Inst line: ${line}"
    return 1
  fi
  if [[ ! "${PARSED_INST_NEW_VER}" =~ ^([0-9]+:)?[0-9][0-9A-Za-z.+:~-]*$ ]]; then
    fail_abort "Invalid Debian candidate version '${PARSED_INST_NEW_VER}' in APT Inst line: ${line}"
    return 1
  fi
  if [[ "${PARSED_INST_MODE}" == "UPGRADE" ]] && [[ ! "${PARSED_INST_OLD_VER}" =~ ^([0-9]+:)?[0-9][0-9A-Za-z.+:~-]*$ ]]; then
    fail_abort "Invalid Debian installed version '${PARSED_INST_OLD_VER}' in APT Inst line: ${line}"
    return 1
  fi
  if [[ ! "${PARSED_INST_ARCH}" =~ ^(all|amd64|i386)$ ]]; then
    fail_abort "Unexpected package architecture '${PARSED_INST_ARCH}' in APT Inst line: ${line}"
    return 1
  fi

  parse_and_classify_origin_list "${PARSED_INST_ORIGIN_RAW}" || return 1
  return 0
}

is_approved_apt_upgrade() {
  local pkg="$1"
  local old_ver="$2"
  local new_ver="$3"
  local origin_classes="$4"

  # 1. Official PGDG PostgreSQL/libpq stack upgrades
  if [[ "${pkg}" =~ ^(postgresql|libpq) && "${origin_classes}" == "PGDG" ]]; then
    return 0
  fi

  # 2. Explicitly reviewed Breaks-triggered compatibility upgrades required by postgresql-16
  #    (postgresql-16 declares Breaks: dbconfig-common (<< 2.0.22~); dbconfig-mysql depends
  #    on dbconfig-common (= ${binary:Version}) in lockstep).
  if [[ ( "${pkg}" == "dbconfig-common" || "${pkg}" == "dbconfig-mysql" ) && \
        "${old_ver}" == "2.0.21" && \
        "${new_ver}" == "2.0.24~pgdg22.04+1" && \
        "${origin_classes}" == "PGDG" ]]; then
    return 0
  fi

  return 1
}

extract_canonical_apt_actions() {
  local sim_out="$1"
  local actions_out="$2"
  [[ -r "${sim_out}" ]] || { fail_abort "Missing APT transaction file: ${sim_out}"; return 1; }

  local tmp_raw="${actions_out}.raw"
  : > "${tmp_raw}"
  local -A seen_pkgs=()
  local inst_count=0
  local line action_tag

  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    assert_no_apt_tx_errors "${line}" || { rm -f "${tmp_raw}"; return 1; }
    [[ "${line}" =~ ^Inst[[:space:]]+ ]] || continue
    inst_count=$((inst_count + 1))

    parse_apt_inst_line "${line}" || { rm -f "${tmp_raw}"; return 1; }

    if [[ -n "${seen_pkgs[${PARSED_INST_PKG}]:-}" ]]; then
      rm -f "${tmp_raw}"
      fail_abort "Duplicate APT Inst action detected for package '${PARSED_INST_PKG}'"
      return 1
    fi
    seen_pkgs["${PARSED_INST_PKG}"]="${PARSED_INST_NEW_VER}"

    if [[ "${PARSED_INST_MODE}" == "UPGRADE" ]]; then
      action_tag="UPGRADE:${PARSED_INST_OLD_VER}"
    else
      action_tag="NEW"
    fi
    printf 'INST|%s|%s|%s|%s|%s\n' \
      "${PARSED_INST_PKG}" "${action_tag}" "${PARSED_INST_NEW_VER}" "${PARSED_INST_ARCH}" "${PARSED_ORIGIN_CLASSES}" >> "${tmp_raw}"
  done < "${sim_out}"

  if (( inst_count == 0 )); then
    rm -f "${tmp_raw}"
    fail_abort "No Inst entries found in APT transaction file: ${sim_out}"
    return 1
  fi
  LC_ALL=C sort "${tmp_raw}" > "${actions_out}"
  rm -f "${tmp_raw}"
  return 0
}

compute_expected_step2_actions() {
  local step1_actions="$1"
  local full_actions="$2"
  local out_step2_actions="$3"

  local -A step1_set=()
  local -A full_set=()
  local line

  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ -n "${line}" ]] && step1_set["${line}"]=1
  done < "${step1_actions}"
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ -n "${line}" ]] && full_set["${line}"]=1
  done < "${full_actions}"

  for line in "${!step1_set[@]}"; do
    if [[ -z "${full_set[${line}]:-}" ]]; then
      fail_abort "Step 1 action missing from approved full transaction: ${line}"
      return 1
    fi
  done

  local tmp_s2="${out_step2_actions}.raw"
  : > "${tmp_s2}"
  local found_pg16=0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ -n "${line}" ]] || continue
    if [[ -z "${step1_set[${line}]:-}" ]]; then
      printf '%s\n' "${line}" >> "${tmp_s2}"
      case "${line}" in
        INST\|postgresql-16\|*) found_pg16=1 ;;
      esac
    fi
  done < "${full_actions}"

  if (( found_pg16 != 1 )); then
    fail_abort "Expected Step 2 action set does not include postgresql-16!"
    return 1
  fi
  LC_ALL=C sort "${tmp_s2}" > "${out_step2_actions}"
  rm -f "${tmp_s2}"
  return 0
}

verify_live_step2_against_reviewed() {
  local expected_step2_actions="$1"
  local live_step2_tx="$2"
  local reviewed_step2_sha="$3"
  local live_step2_actions="${live_step2_tx}.canonical"

  extract_canonical_apt_actions "${live_step2_tx}" "${live_step2_actions}" || return 1
  local live_sha
  live_sha="$(sha256_file "${live_step2_actions}")"
  if [[ "${live_sha}" != "${reviewed_step2_sha}" ]] || ! cmp -s "${expected_step2_actions}" "${live_step2_actions}"; then
    printf '[ABORT] Live Step 2 package action set drifted from reviewed plan!\n' >&2
    printf '--- EXPECTED STEP 2 ACTIONS (sha256=%s) ---\n' "${reviewed_step2_sha}" >&2
    cat "${expected_step2_actions}" >&2
    printf '--- ACTUAL LIVE STEP 2 ACTIONS (sha256=%s) ---\n' "${live_sha}" >&2
    cat "${live_step2_actions}" >&2
    fail_abort "Unreviewed package action drift detected in Step 2 (postgresql-16) transaction!"
    return 1
  fi
  return 0
}

collect_policy_for_tx() {
  local tx_file="$1"
  local policy_out="$2"
  local use_sim="$3"
  shift 3
  local -a pkgs=("$@")
  local line
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    if [[ "${line}" =~ ^Inst[[:space:]]+([^[:space:]]+) ]]; then
      pkgs+=("${BASH_REMATCH[1]}")
    fi
  done < "${tx_file}"
  local pkgs_tmp="${WORKDIR}/policy-pkgs.tmp"
  printf '%s\n' "${pkgs[@]}" | LC_ALL=C sort -u > "${pkgs_tmp}"
  local -a uniq_pkgs=()
  mapfile -t uniq_pkgs < "${pkgs_tmp}"
  rm -f "${pkgs_tmp}"
  if [[ "${use_sim}" == "1" ]]; then
    APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-cache "${APT_SIM_OPTS[@]}" policy "${uniq_pkgs[@]}" > "${policy_out}"
  else
    env -u APT_CONFIG apt-cache policy "${uniq_pkgs[@]}" > "${policy_out}"
  fi
}

validate_apt_plan() {
  local sim_out="$1"
  local policy_out="$2"

  printf '\n%s\n' '--- COMPLETE PROPOSED APT PACKAGE TRANSACTION (FULL OUTPUT) ---'
  cat "${sim_out}"
  printf '%s\n\n' '--- END OF APT TRANSACTION ---'

  # 1. ZERO package removals & strictly reviewed upgrades only (shared strict parser!)
  #    Descriptive origin labels are validated via an exact allowlist and treated strictly as
  #    presentation metadata that MUST cross-match the actual signed candidate repository below.
  printf '%s\n' '--- EXPLICIT PACKAGE DEPENDENCY & PROVENANCE REVIEW ---'
  local inst_count=0
  local -A expected_ver_by_pkg=()
  local -A expected_origin_classes=()
  local -A approved_pkg_origin=()
  local line action_label

  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    assert_no_apt_tx_errors "${line}" || return 1
    [[ "${line}" =~ ^Inst[[:space:]]+ ]] || continue
    inst_count=$((inst_count + 1))

    parse_apt_inst_line "${line}" || return 1

    if [[ "${PARSED_INST_MODE}" == "UPGRADE" ]]; then
      action_label="UPGRADE(from=${PARSED_INST_OLD_VER})"
      if ! is_approved_apt_upgrade "${PARSED_INST_PKG}" "${PARSED_INST_OLD_VER}" "${PARSED_INST_NEW_VER}" "${PARSED_ORIGIN_CLASSES}"; then
        fail_abort "Unapproved system package upgrade rejected by reviewed policy: ${line}"
        return 1
      fi
    else
      action_label="NEW_INSTALL"
    fi

    if [[ -n "${expected_ver_by_pkg[${PARSED_INST_PKG}]:-}" ]]; then
      fail_abort "Duplicate APT Inst entry detected for package '${PARSED_INST_PKG}': ${line}"
      return 1
    fi

    expected_ver_by_pkg["${PARSED_INST_PKG}"]="${PARSED_INST_NEW_VER}"
    expected_origin_classes["${PARSED_INST_PKG}"]="${PARSED_ORIGIN_CLASSES}"
    approved_pkg_origin["${PARSED_INST_PKG}"]="${PARSED_INST_ORIGIN_RAW}"
    printf '  [PKG] %-30s | %-20s | ver=%-26s | arch=%-5s | class=%-38s | origin=%s\n' \
      "${PARSED_INST_PKG}" "${action_label}" "${PARSED_INST_NEW_VER}" "${PARSED_INST_ARCH}" "${PARSED_ORIGIN_CLASSES}" "${PARSED_INST_ORIGIN_RAW}"
  done < "${sim_out}"

  if (( inst_count == 0 )); then
    fail_abort 'No Inst entries found in APT transaction output!'
    return 1
  fi

  # 2. Cross-verify EVERY package's selected Candidate & ALL Version Table source rows in `policy_out`
  #    NEVER stop after the first approved row — inspect EVERY source row under the candidate version
  #    to detect unapproved, non-HTTP, inconsistent, or conflicting/ambiguous sources.
  local cur_pkg="" seen_cand=""
  local cand_count=0 in_version_table=0 in_candidate_ver=0 cand_ver_entries=0
  local -A seen_pkg_stanza=()
  local -A verified_policy_uri=()
  local -A verified_policy_matched_class=()
  local -A verified_policy_primary_comp=()
  local -A verified_policy_uri_by_class=()
  local -A verified_policy_row_count=()
  local pline

  while IFS= read -r pline || [[ -n "${pline}" ]]; do
    pline="${pline%$'\r'}"
    [[ "${pline}" =~ ^[[:space:]]*$ ]] && continue

    if [[ "${pline}" =~ ^([^[:space:]][^:]+):[[:space:]]*$ ]]; then
      cur_pkg="${BASH_REMATCH[1]}"
      if [[ -n "${seen_pkg_stanza[${cur_pkg}]:-}" ]]; then
        fail_abort "Ambiguous duplicate apt-cache policy stanza for package '${cur_pkg}'"
        return 1
      fi
      seen_pkg_stanza["${cur_pkg}"]=1
      seen_cand=""
      cand_count=0
      in_version_table=0
      in_candidate_ver=0
      cand_ver_entries=0
      continue
    fi
    [[ -n "${cur_pkg}" ]] || continue

    if [[ "${pline}" =~ ^[[:space:]]+Installed: ]]; then
      continue
    elif [[ "${pline}" =~ ^[[:space:]]+Candidate:[[:space:]]*(.*)$ ]]; then
      cand_count=$((cand_count + 1))
      if (( cand_count > 1 )); then
        fail_abort "Duplicate Candidate line in apt-cache policy for '${cur_pkg}'"
        return 1
      fi
      seen_cand="${BASH_REMATCH[1]}"
      seen_cand="${seen_cand%"${seen_cand##*[![:space:]]}"}"
      if [[ -n "${expected_ver_by_pkg[${cur_pkg}]:-}" ]]; then
        if [[ -z "${seen_cand}" || "${seen_cand}" == "(none)" || "${seen_cand}" != "${expected_ver_by_pkg[${cur_pkg}]}" ]]; then
          fail_abort "APT policy candidate mismatch for ${cur_pkg}: tx=${expected_ver_by_pkg[${cur_pkg}]}, policy=${seen_cand:-<empty>}"
          return 1
        fi
      fi
      continue
    elif [[ "${pline}" =~ ^[[:space:]]+Version[[:space:]]table:[[:space:]]*$ ]]; then
      in_version_table=1
      in_candidate_ver=0
      continue
    fi

    if (( in_version_table == 1 )); then
      if [[ "${pline}" =~ ^[[:space:]]{7,}(-?[0-9]+)[[:space:]]+(.+)$ ]]; then
        if (( in_candidate_ver == 1 )) && [[ -n "${expected_ver_by_pkg[${cur_pkg}]:-}" ]]; then
          local src_rest="${BASH_REMATCH[2]}"
          src_rest="${src_rest%"${src_rest##*[![:space:]]}"}"
          if [[ ! "${src_rest}" =~ ^(https?://[^[:space:]]+)[[:space:]]+([^[:space:]]+)[[:space:]]+([^[:space:]]+)[[:space:]]+Packages$ ]]; then
            fail_abort "Unapproved or non-HTTP candidate source in apt-cache policy for ${cur_pkg}: '${src_rest}'"
            return 1
          fi
          local uri="${BASH_REMATCH[1]}"
          local suite_comp="${BASH_REMATCH[2]}"
          local pkg_arch="${BASH_REMATCH[3]}"
          if [[ ! "${pkg_arch}" =~ ^(amd64|i386|all)$ ]]; then
            fail_abort "Unexpected package index architecture in apt-cache policy for ${cur_pkg}: '${pkg_arch}'"
            return 1
          fi

          local actual_class="" actual_comp=""
          if [[ "${uri}" == "https://apt.postgresql.org/pub/repos/apt" && "${suite_comp}" == "jammy-pgdg/main" ]]; then
            actual_class="PGDG"
            actual_comp="main"
          elif [[ "${uri}" =~ ^https?://(archive|security|id\.archive)\.ubuntu\.com/ubuntu$ ]] && \
               [[ "${suite_comp}" =~ ^(jammy|jammy-updates|jammy-security|jammy-backports)/(main|universe|restricted|multiverse)$ ]]; then
            actual_class="UBUNTU:${BASH_REMATCH[1]}"
            actual_comp="${BASH_REMATCH[2]}"
          else
            fail_abort "Unapproved APT repository URI or suite in apt-cache policy for ${cur_pkg}: uri=${uri} suite=${suite_comp}"
            return 1
          fi

          local exp_classes="${expected_origin_classes[${cur_pkg}]}"
          if [[ "${exp_classes}" == "PGDG" ]]; then
            if [[ "${actual_class}" != "PGDG" ]]; then
              fail_abort "Inconsistent/conflicting candidate origin for ${cur_pkg}: tx='${approved_pkg_origin[${cur_pkg}]}' (${exp_classes}), policy='${uri} ${suite_comp}' (${actual_class})"
              return 1
            fi
          elif [[ "${exp_classes}" == "UBUNTU:jammy-security,UBUNTU:jammy-updates" ]]; then
            if [[ "${actual_class}" != "UBUNTU:jammy-updates" && "${actual_class}" != "UBUNTU:jammy-security" ]]; then
              fail_abort "Inconsistent/conflicting candidate origin for dual-origin ${cur_pkg}: tx='${approved_pkg_origin[${cur_pkg}]}' (${exp_classes}), policy='${uri} ${suite_comp}' (${actual_class})"
              return 1
            fi
          else
            if [[ "${actual_class}" != UBUNTU:* ]]; then
              fail_abort "Cross-family candidate origin conflict for ${cur_pkg}: tx='${approved_pkg_origin[${cur_pkg}]}' (${exp_classes}), policy='${uri} ${suite_comp}' (${actual_class})"
              return 1
            fi
            if [[ "${actual_class}" != "${exp_classes}" ]]; then
              local dual_pocket_ok=0
              if [[ "${exp_classes}" == "UBUNTU:jammy-updates" && "${actual_class}" == "UBUNTU:jammy-security" && "${uri}" =~ ^https?://security\.ubuntu\.com/ubuntu$ ]]; then
                dual_pocket_ok=1
              elif [[ "${exp_classes}" == "UBUNTU:jammy-security" && "${actual_class}" == "UBUNTU:jammy-updates" && "${uri}" =~ ^https?://(archive|id\.archive)\.ubuntu\.com/ubuntu$ ]]; then
                dual_pocket_ok=1
              fi
              if (( dual_pocket_ok != 1 )); then
                fail_abort "Inconsistent/conflicting Ubuntu suite for ${cur_pkg}: tx='${approved_pkg_origin[${cur_pkg}]}' (${exp_classes}), policy='${uri} ${suite_comp}' (${actual_class})"
                return 1
              fi
            fi
          fi

          if [[ -n "${verified_policy_primary_comp[${cur_pkg}]:-}" && "${verified_policy_primary_comp[${cur_pkg}]}" != "${actual_comp}" ]]; then
            fail_abort "Ambiguous/conflicting repository component for ${cur_pkg}: '${verified_policy_primary_comp[${cur_pkg}]}' vs '${actual_comp}'"
            return 1
          fi
          local class_key="${cur_pkg}|${actual_class}"
          local uri_suite_val="${uri}|${suite_comp}"
          if [[ -n "${verified_policy_uri_by_class[${class_key}]:-}" && "${verified_policy_uri_by_class[${class_key}]}" != "${uri_suite_val}" ]]; then
            fail_abort "Ambiguous/conflicting candidate repository mirror for ${cur_pkg} (${actual_class}): '${verified_policy_uri_by_class[${class_key}]}' vs '${uri_suite_val}'"
            return 1
          fi

          verified_policy_primary_comp["${cur_pkg}"]="${actual_comp}"
          verified_policy_uri_by_class["${class_key}"]="${uri_suite_val}"
          verified_policy_matched_class["${class_key}"]=1
          verified_policy_row_count["${cur_pkg}"]=$(( ${verified_policy_row_count[${cur_pkg}]:-0} + 1 ))
          if [[ -z "${verified_policy_uri[${cur_pkg}]:-}" || "${actual_class}" == "${exp_classes}" ]]; then
            verified_policy_uri["${cur_pkg}"]="${uri} ${suite_comp}"
          fi
        fi
        continue
      elif [[ "${pline}" =~ ^[[:space:]]{1,6}(\*\*\*[[:space:]]+)?([^[:space:]]+)[[:space:]]+-?[0-9]+([[:space:]]+\(phased[[:space:]]+[0-9]+%\))?[[:space:]]*$ ]]; then
        local tbl_ver="${BASH_REMATCH[2]}"
        if [[ -n "${seen_cand}" && "${tbl_ver}" == "${seen_cand}" ]]; then
          cand_ver_entries=$((cand_ver_entries + 1))
          if (( cand_ver_entries > 1 )); then
            fail_abort "Ambiguous duplicate candidate version entry '${seen_cand}' in apt-cache policy for '${cur_pkg}'"
            return 1
          fi
          in_candidate_ver=1
        else
          in_candidate_ver=0
        fi
        continue
      elif (( in_candidate_ver == 1 )) && [[ -n "${expected_ver_by_pkg[${cur_pkg}]:-}" ]]; then
        fail_abort "Unrecognized line inside candidate version table for ${cur_pkg}: '${pline}'"
        return 1
      fi
    fi
  done < "${policy_out}"

  local pkg req_cls
  local -a req_classes=()
  for pkg in "${!expected_ver_by_pkg[@]}"; do
    if [[ -z "${seen_pkg_stanza[${pkg}]:-}" ]]; then
      fail_abort "Missing apt-cache policy stanza for package: ${pkg} (${expected_ver_by_pkg[${pkg}]})"
      return 1
    fi
    if (( ${verified_policy_row_count[${pkg}]:-0} < 1 )) || [[ -z "${verified_policy_uri[${pkg}]:-}" ]]; then
      fail_abort "Missing verified repository URI for package: ${pkg} (${expected_ver_by_pkg[${pkg}]}, expected=${expected_origin_classes[${pkg}]})"
      return 1
    fi
    IFS=',' read -r -a req_classes <<< "${expected_origin_classes[${pkg}]}"
    for req_cls in "${req_classes[@]}"; do
      if [[ "${verified_policy_matched_class[${pkg}|${req_cls}]:-0}" != "1" ]]; then
        fail_abort "Missing verified policy source matching listed origin '${req_cls}' for package: ${pkg} (${expected_ver_by_pkg[${pkg}]})"
        return 1
      fi
    done
  done

  local pg_pkg
  for pg_pkg in postgresql-16 postgresql-client-16; do
    if [[ -n "${expected_ver_by_pkg[${pg_pkg}]:-}" ]]; then
      if [[ "${expected_origin_classes[${pg_pkg}]:-}" != "PGDG" || "${verified_policy_uri[${pg_pkg}]:-}" != "https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main" ]]; then
        fail_abort "${pg_pkg} candidate origin MUST be https://apt.postgresql.org/pub/repos/apt jammy-pgdg/main; got '${verified_policy_uri[${pg_pkg}]:-none}'"
        return 1
      fi
    fi
  done

  printf '[PASS] Verified %d Inst package(s) & repository provenance cleanly (0 removals, 0 unapproved/conflicting origins or upgrades).\n' "${inst_count}"
  return 0
}

verify_postgresql_common_effective_guard() {
  local conftool_bin="${1:-/usr/bin/pg_conftool}"
  local maintfuncs="${2:-/usr/share/postgresql-common/maintscripts-functions}"
  local createcluster_conf="${3:-/etc/postgresql-common/createcluster.conf}"

  [[ -x "${conftool_bin}" && ! -L "${conftool_bin}" ]] || {
    fail_abort "Missing installed postgresql-common utility: ${conftool_bin}"
    return 1
  }
  [[ -r "${maintfuncs}" ]] || { fail_abort "Missing ${maintfuncs}"; return 1; }
  if ! grep -q 'create_main_cluster' "${maintfuncs}" 2>/dev/null; then
    fail_abort "${maintfuncs} does not inspect create_main_cluster — refusing unsafe server install!"
    return 1
  fi
  if [[ -L "${createcluster_conf}" ]] || [[ -L "$(dirname "${createcluster_conf}")/createcluster.d" ]]; then
    fail_abort "Symlink forbidden on postgresql-common config paths"
    return 1
  fi
  local eff_raw eff
  eff_raw="$("${conftool_bin}" "${createcluster_conf}" show -bs create_main_cluster 2>/dev/null)" || {
    fail_abort "${conftool_bin} failed resolving create_main_cluster from ${createcluster_conf}"
    return 1
  }
  eff="${eff_raw,,}"
  eff="${eff//[[:space:]]/}"
  if [[ "${eff}" != "false" && "${eff}" != "off" && "${eff}" != "0" && "${eff}" != "no" ]]; then
    fail_abort "Effective postgresql-common resolution (${conftool_bin}) returned create_main_cluster='${eff}' (expected false/off/no/0)!"
    return 1
  fi
  printf '%s' "${eff}"
  return 0
}

verify_node_runtime_chain_and_binary() {
  local node_runtime_base="$1"
  local node_dest_dir="$2"
  local node_version="$3"
  local expected_bin_sha="$4"

  assert_safe_dir_non_world_writable "/opt" "root:root" || return 1
  if [[ -e "/opt/mas-v4-staging" || -L "/opt/mas-v4-staging" ]]; then
    assert_safe_dir_non_world_writable "/opt/mas-v4-staging" "root:root" || return 1
  fi
  if [[ -e "${node_runtime_base}" || -L "${node_runtime_base}" ]]; then
    assert_safe_dir_non_world_writable "${node_runtime_base}" "root:root" || return 1
  fi
  if [[ -e "${node_dest_dir}" || -L "${node_dest_dir}" ]]; then
    assert_safe_dir_non_world_writable "${node_dest_dir}" "root:root" || return 1
    assert_safe_dir_non_world_writable "${node_dest_dir}/bin" "root:root" || return 1
    local bin_path="${node_dest_dir}/bin/node"
    assert_no_symlink_chain "${bin_path}" || return 1
    [[ -f "${bin_path}" && -x "${bin_path}" ]] || { fail_abort "Invalid Node binary: ${bin_path}"; return 1; }
    [[ "$(stat -c '%U:%G' "${bin_path}")" == "root:root" ]] || { fail_abort "Existing Node binary not root:root: ${bin_path}"; return 1; }
    local bmode g_d o_d
    bmode="$(normalize_octal_mode "$(stat -c '%a' "${bin_path}")")"
    g_d="${bmode:2:1}"; o_d="${bmode:3:1}"
    if (( (8#${g_d} & 2) != 0 || (8#${o_d} & 2) != 0 )); then
      fail_abort "Existing Node binary writable by group/other: ${bin_path} (${bmode})"
      return 1
    fi
    local actual_bin_sha
    actual_bin_sha="$(sha256_file "${bin_path}")"
    [[ "${actual_bin_sha}" == "${expected_bin_sha}" ]] || {
      fail_abort "Existing Node binary SHA-256 mismatch (${actual_bin_sha} != ${expected_bin_sha}); refuse execution as root!"
      return 1
    }
    local existing_ver
    existing_ver="$("${bin_path}" -v 2>/dev/null || printf 'invalid')"
    [[ "${existing_ver}" == "${node_version}" ]] || {
      fail_abort "Existing ${bin_path} version mismatch (${existing_ver} != ${node_version})"
      return 1
    }
  fi
  return 0
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${SL2E_ALLOW_SOURCE:-0}" == "1" ]]; then
  return 0
fi

_cli_fail_abort() {
  fail_abort "$1" || true
  exit 1
}

on_err_diag() {
  local rc="$1"
  local lineno="$2"
  local cmd="$3"
  printf '[DIAG] Stage 02 command failed | stage=%s | step=%s | line=%s | exit=%s | cmd=%s\n' \
    "${CURRENT_STAGE}" "${CURRENT_STEP}" "${lineno}" "${rc}" "${cmd}" >&2
}
trap 'on_err_diag $? $LINENO "$BASH_COMMAND"' ERR

MODE="dry-run"
CONFIRM_MAINT_WINDOW=0
NODE_VERSION="v24.18.0"
LOCAL_NODE_KEYRING=""
PLAN_FILE=""
EXTRA_AUTH_NODE_FPR=""

usage() {
  cat <<'EOF'
Usage: sl2e-02-install-pg16-and-node24.sh [options]
  --dry-run                     Run Stages 1–3 cleanly in isolated sim root, verify all dependencies, save protected plan (default)
  --execute                     Execute Stage 5 installation (requires root, --confirm-maintenance-window, reviewed --plan-file, & interactive TTY)
  --confirm-maintenance-window  Mandatory attestation of exam-free maintenance window
  --plan-file <path>            Path to protected mode-0600 Stage 2 plan manifest (auto-generated under private 0700 state dir if omitted on --dry-run)
  --node-version <v24.x.y>      Override exact reviewed Node.js v24 LTS version (default: v24.18.0)
  --nodejs-keyring <path>       Use pre-verified local Node.js pubring.kbx file
  --authorized-node-fpr <40hex> Explicitly allow one additional verified Node.js primary release key fingerprint
  -h, --help                    Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE="dry-run" ;;
    --execute) MODE="execute" ;;
    --confirm-maintenance-window) CONFIRM_MAINT_WINDOW=1 ;;
    --plan-file)
      [[ $# -ge 2 ]] || { printf '[ERROR] --plan-file requires path\n' >&2; exit 2; }
      PLAN_FILE="$2"
      shift
      ;;
    --node-version)
      [[ $# -ge 2 ]] || { printf '[ERROR] --node-version requires value\n' >&2; exit 2; }
      NODE_VERSION="$2"
      shift
      ;;
    --nodejs-keyring)
      [[ $# -ge 2 ]] || { printf '[ERROR] --nodejs-keyring requires path\n' >&2; exit 2; }
      LOCAL_NODE_KEYRING="$2"
      shift
      ;;
    --authorized-node-fpr)
      [[ $# -ge 2 ]] || { printf '[ERROR] --authorized-node-fpr requires 40-char hex fingerprint\n' >&2; exit 2; }
      EXTRA_AUTH_NODE_FPR="${2^^}"
      EXTRA_AUTH_NODE_FPR="${EXTRA_AUTH_NODE_FPR//[[:space:]]/}"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf '[ERROR] Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

WORKDIR="$(mktemp -d /tmp/mas-v4-sl2e-install.XXXXXX)"
chmod 0700 "${WORKDIR}"
SL2E_GNUPGHOME="${WORKDIR}/gnupg"
mkdir -p "${SL2E_GNUPGHOME}"
chmod 0700 "${SL2E_GNUPGHOME}"

cleanup() {
  rm -rf "${WORKDIR}"
}
trap cleanup EXIT

[[ "${NODE_VERSION}" =~ ^v24\.[0-9]+\.[0-9]+$ ]] || _cli_fail_abort "Invalid --node-version: ${NODE_VERSION} (must match v24.x.y)"
if [[ -n "${EXTRA_AUTH_NODE_FPR}" ]]; then
  [[ "${EXTRA_AUTH_NODE_FPR}" =~ ^[0-9A-F]{40}$ ]] || _cli_fail_abort "Invalid --authorized-node-fpr format (must be 40 uppercase hex chars)"
  AUTHORIZED_NODE_PRIMARY_FPRS+=("${EXTRA_AUTH_NODE_FPR}")
fi

printf '=== MAS V4 SL2E STAGE 02: PG 16 + NODE 24 INSTALLER (%s) ===\n' "${SCRIPT_VERSION}"
printf 'Mode: %s | Target Node: %s | UTC: %s\n' "${MODE}" "${NODE_VERSION}" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

# ==============================================================================
# STAGE 1: Read-Only Host & Collision Verification
# ==============================================================================
CURRENT_STAGE="STAGE1"
CURRENT_STEP="host-os-and-cgroup-checks"
printf '\n[STAGE 1] Verifying host environment & collision invariants (read-only)...\n'
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
else
  _cli_fail_abort '/etc/os-release missing'
fi
[[ "${ID:-}" == "ubuntu" && "${VERSION_ID:-}" == "22.04" && "${VERSION_CODENAME:-}" == "jammy" ]] || _cli_fail_abort "Required Ubuntu 22.04 jammy; got ${ID:-?}:${VERSION_ID:-?}"
[[ "$(uname -m)" == "x86_64" ]] || _cli_fail_abort 'Required x86_64 architecture'
[[ "$(stat -fc %T /sys/fs/cgroup)" == "cgroup2fs" ]] || _cli_fail_abort 'cgroup2fs required'

for req_ctrl in memory cpu pids; do
  grep -qw "${req_ctrl}" /sys/fs/cgroup/cgroup.controllers 2>/dev/null || _cli_fail_abort "Missing cgroup v2 controller: ${req_ctrl}"
done

CURRENT_STEP="port-and-cluster-collision-checks"
SS_LTN_FILE="${WORKDIR}/ss-ltn-stage1.txt"
ss -H -ltn > "${SS_LTN_FILE}"
if awk '$4 ~ /(:5432$|:55432$)/ {found=1} END{exit !found}' "${SS_LTN_FILE}"; then
  _cli_fail_abort 'Port 5432 or 55432 already listening before installation!'
fi
[[ ! -e /etc/postgresql/16/main && ! -L /etc/postgresql/16/main ]] || _cli_fail_abort 'Forbidden /etc/postgresql/16/main already exists!'
if command -v pg_lsclusters >/dev/null 2>&1; then
  PG_CLUSTERS_FILE="${WORKDIR}/pg-lsclusters-stage1.txt"
  pg_lsclusters -h > "${PG_CLUSTERS_FILE}"
  if awk '$1=="16" && $2=="main" {found=1} END{exit !found}' "${PG_CLUSTERS_FILE}"; then
    _cli_fail_abort 'SL2E-R01 violation: 16/main already exists in pg_lsclusters!'
  fi
fi

CURRENT_STEP="apt-collision-checks"
[[ ! -e /etc/apt/sources.list.d/nodesource.list && ! -e /etc/apt/sources.list.d/nodesource.sources ]] || _cli_fail_abort 'Forbidden NodeSource repository detected'
if [[ -e "${PGDG_LIST_PATH}" || -L "${PGDG_LIST_PATH}" || -e "${PGDG_KEYRING_PATH}" || -L "${PGDG_KEYRING_PATH}" || -e /etc/apt/sources.list.d/pgdg.sources ]]; then
  _cli_fail_abort "Pre-existing PGDG config/keyring detected (${PGDG_LIST_PATH} or ${PGDG_KEYRING_PATH}); refuse blind overwrite!"
fi
if grep -rq 'apt\.postgresql\.org' /etc/apt/sources.list /etc/apt/sources.list.d/ 2>/dev/null; then
  _cli_fail_abort 'Unidentified apt.postgresql.org entry found in system APT sources!'
fi
if [[ -e "${CREATECLUSTER_SNIPPET}" || -L "${CREATECLUSTER_SNIPPET}" ]]; then
  if [[ -L "${CREATECLUSTER_SNIPPET}" ]] || ! grep -Fq 'MAS V4 SL2E-R01 Guard' "${CREATECLUSTER_SNIPPET}" 2>/dev/null; then
    _cli_fail_abort "Unidentified pre-existing file/symlink at ${CREATECLUSTER_SNIPPET}; refuse overwrite!"
  fi
fi
if [[ -e "${PGDG_PIN_PATH}" || -L "${PGDG_PIN_PATH}" ]]; then
  if [[ -L "${PGDG_PIN_PATH}" ]] || ! grep -Fq 'MAS V4 SL2E PGDG Pin' "${PGDG_PIN_PATH}" 2>/dev/null; then
    _cli_fail_abort "Unidentified pre-existing file/symlink at ${PGDG_PIN_PATH}; refuse overwrite!"
  fi
fi

APACHE_BEFORE="$(systemctl is-active apache2.service 2>/dev/null || printf 'inactive')"
MARIADB_BEFORE="$(systemctl is-active mariadb.service 2>/dev/null || printf 'inactive')"
SSH_BEFORE="$(systemctl is-active ssh.service 2>/dev/null || printf 'inactive')"
printf '[PASS] Stage 1 complete (apache2=%s, mariadb=%s, ssh=%s)\n' "${APACHE_BEFORE}" "${MARIADB_BEFORE}" "${SSH_BEFORE}"

# ==============================================================================
# STAGE 2: Official Provenance Verification (Isolated Temporary GNUPGHOME)
# ==============================================================================
CURRENT_STAGE="STAGE2"
CURRENT_STEP="pgdg-key-provenance"
printf '\n[STAGE 2] Verifying official cryptographic provenance (isolated GNUPGHOME)...\n'

PGDG_TMP_KEY="${WORKDIR}/ACCC4CF8.asc"
PGDG_COLONS="${WORKDIR}/pgdg-key-colons.txt"
curl -fsSL --proto '=https' --tlsv1.2 --max-time 20 -o "${PGDG_TMP_KEY}" "${PGDG_KEY_URL}"
GNUPGHOME="${SL2E_GNUPGHOME}" gpg --batch --no-tty --homedir "${SL2E_GNUPGHOME}" --show-keys --with-colons "${PGDG_TMP_KEY}" > "${PGDG_COLONS}"
DETECTED_PGDG_FPR="$(awk -F: '$1=="fpr" && found==0 {print toupper($10); found=1}' "${PGDG_COLONS}")"
[[ "${DETECTED_PGDG_FPR}" == "${PGDG_EXPECTED_FPR}" ]] || _cli_fail_abort "PGDG primary fingerprint mismatch: expected ${PGDG_EXPECTED_FPR}, got ${DETECTED_PGDG_FPR}"
printf '[PASS] Official PGDG key fingerprint verified: %s\n' "${DETECTED_PGDG_FPR}"

CURRENT_STEP="node-clearsign-provenance"
NODE_BASE_URL="https://nodejs.org/dist/${NODE_VERSION}"
SHASUMS_ASC="${WORKDIR}/SHASUMS256.txt.asc"
SHASUMS_PLAIN="${WORKDIR}/SHASUMS256.txt"
VERIFIED_SHASUMS="${WORKDIR}/SHASUMS256.verified.txt"

curl -fsSL --proto '=https' --tlsv1.2 --max-time 20 -o "${SHASUMS_ASC}" "${NODE_BASE_URL}/SHASUMS256.txt.asc"
curl -fsSL --proto '=https' --tlsv1.2 --max-time 20 -o "${SHASUMS_PLAIN}" "${NODE_BASE_URL}/SHASUMS256.txt"

if ! grep -q '^-----BEGIN PGP SIGNED MESSAGE-----$' "${SHASUMS_ASC}" || ! grep -q '^-----BEGIN PGP SIGNATURE-----$' "${SHASUMS_ASC}"; then
  _cli_fail_abort 'SHASUMS256.txt.asc does not match expected upstream PGP clearsigned format!'
fi

NODE_KEYRING="${WORKDIR}/nodejs-pubring.kbx"
if [[ -n "${LOCAL_NODE_KEYRING}" ]]; then
  [[ -r "${LOCAL_NODE_KEYRING}" && ! -L "${LOCAL_NODE_KEYRING}" ]] || _cli_fail_abort "Invalid --nodejs-keyring file: ${LOCAL_NODE_KEYRING}"
  cp "${LOCAL_NODE_KEYRING}" "${NODE_KEYRING}"
else
  curl -fsSL --proto '=https' --tlsv1.2 --max-time 25 -o "${NODE_KEYRING}" "${NODE_KEYRING_URL}"
fi

GPG_STATUS="${WORKDIR}/node-gpgv-status.txt"
if ! GNUPGHOME="${SL2E_GNUPGHOME}" gpgv --homedir "${SL2E_GNUPGHOME}" --keyring "${NODE_KEYRING}" --status-fd 3 --output "${VERIFIED_SHASUMS}" "${SHASUMS_ASC}" 3> "${GPG_STATUS}" >/dev/null 2>&1; then
  cat "${GPG_STATUS}" >&2 || true
  _cli_fail_abort 'gpgv clearsign verification FAILED on SHASUMS256.txt.asc!'
fi
cmp -s "${VERIFIED_SHASUMS}" "${SHASUMS_PLAIN}" || _cli_fail_abort 'Extracted clearsigned SHASUMS256 payload differs from SHASUMS256.txt!'

NODE_SIGNING_SUBFPR="$(awk '$1=="[GNUPG:]" && $2=="VALIDSIG" && found==0 {print toupper($3); found=1}' "${GPG_STATUS}")"
NODE_PRIMARY_FPR="$(awk '$1=="[GNUPG:]" && $2=="VALIDSIG" && found==0 {print toupper(($12 != "" ? $12 : $3)); found=1}' "${GPG_STATUS}")"
[[ -n "${NODE_PRIMARY_FPR}" && -n "${NODE_SIGNING_SUBFPR}" ]] || _cli_fail_abort 'VALIDSIG status missing primary/subkey fingerprint!'

FPR_AUTHORIZED=0
for auth_fpr in "${AUTHORIZED_NODE_PRIMARY_FPRS[@]}"; do
  if [[ "${NODE_PRIMARY_FPR}" == "${auth_fpr}" ]]; then
    FPR_AUTHORIZED=1
    break
  fi
done
[[ "${FPR_AUTHORIZED}" -eq 1 ]] || _cli_fail_abort "Node.js primary signing key fingerprint NOT in pinned allowlist: ${NODE_PRIMARY_FPR}"
printf '[PASS] Node.js %s clearsigned SHASUMS256.txt.asc verified: primaryFpr=%s, subFpr=%s\n' \
  "${NODE_VERSION}" "${NODE_PRIMARY_FPR}" "${NODE_SIGNING_SUBFPR}"

CURRENT_STEP="node-tarball-checksum"
NODE_DIR_NAME="node-${NODE_VERSION}-linux-x64"
NODE_TARBALL_NAME="${NODE_DIR_NAME}.tar.xz"
NODE_TARBALL_PATH="${WORKDIR}/${NODE_TARBALL_NAME}"
NODE_EXPECTED_SHA_LINE="${WORKDIR}/node-tarball.sha256"
curl -fsSL --proto '=https' --tlsv1.2 --max-time 120 -o "${NODE_TARBALL_PATH}" "${NODE_BASE_URL}/${NODE_TARBALL_NAME}"
grep -F "  ${NODE_TARBALL_NAME}" "${VERIFIED_SHASUMS}" > "${NODE_EXPECTED_SHA_LINE}"
[[ "$(wc -l < "${NODE_EXPECTED_SHA_LINE}")" -eq 1 ]] || _cli_fail_abort "Expected exactly 1 checksum line for ${NODE_TARBALL_NAME}"
(
  cd "${WORKDIR}"
  sha256sum -c "${NODE_EXPECTED_SHA_LINE}"
) || _cli_fail_abort "SHA-256 verification FAILED for ${NODE_TARBALL_NAME}"
NODE_TARBALL_SHA256="$(sha256_file "${NODE_TARBALL_PATH}")"
NODE_BIN_TMP="${WORKDIR}/verified-node-bin"
tar -xOf "${NODE_TARBALL_PATH}" "${NODE_DIR_NAME}/bin/node" > "${NODE_BIN_TMP}"
EXPECTED_NODE_BIN_SHA="$(sha256_file "${NODE_BIN_TMP}")"
rm -f "${NODE_BIN_TMP}"
printf '[PASS] Verified %s (tarSha=%s, binSha=%s)\n' "${NODE_TARBALL_NAME}" "${NODE_TARBALL_SHA256}" "${EXPECTED_NODE_BIN_SHA}"

CURRENT_STEP="node-existing-path-audit"
NODE_DEST_DIR="${NODE_RUNTIME_BASE}/${NODE_DIR_NAME}"
NODE_SYMLINK="${NODE_RUNTIME_BASE}/node"
verify_node_runtime_chain_and_binary "${NODE_RUNTIME_BASE}" "${NODE_DEST_DIR}" "${NODE_VERSION}" "${EXPECTED_NODE_BIN_SHA}" || exit 1
if [[ -e "${NODE_SYMLINK}" || -L "${NODE_SYMLINK}" ]]; then
  if [[ -L "${NODE_SYMLINK}" ]]; then
    SYM_TARGET="$(readlink "${NODE_SYMLINK}")"
    [[ "${SYM_TARGET}" == "${NODE_DEST_DIR}" || "${SYM_TARGET}" == "${NODE_DIR_NAME}" ]] || \
      _cli_fail_abort "Unidentified existing symlink at ${NODE_SYMLINK} -> ${SYM_TARGET}; refuse overwrite!"
  else
    _cli_fail_abort "Existing non-symlink at ${NODE_SYMLINK}; refuse overwrite!"
  fi
fi

# ==============================================================================
# STAGE 3: Fully Isolated Two-Step APT Simulation (Unprivileged Safe)
# ==============================================================================
CURRENT_STAGE="STAGE3"
CURRENT_STEP="build-isolated-apt-config"
printf '\n[STAGE 3] Running fully isolated two-step APT simulation...\n'

SIM_ROOT="${WORKDIR}/apt-sim"
build_isolated_apt_opts "${SIM_ROOT}" "${PGDG_TMP_KEY}" "${VERSION_CODENAME}"

CURRENT_STEP="verify-isolated-apt-config"
EFFECTIVE_APT_DUMP="${WORKDIR}/apt-sim-effective-config.txt"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-config "${APT_SIM_OPTS[@]}" dump > "${EFFECTIVE_APT_DUMP}"
verify_isolated_apt_config "${SIM_ROOT}" "${EFFECTIVE_APT_DUMP}" || exit 1
printf '[PASS] Verified isolated APT config (cache/state/log strictly under sim root, 0 active invoke hooks).\n'

CURRENT_STEP="isolated-apt-update"
SIM_UPDATE_LOG="${WORKDIR}/apt-sim-update.log"
if ! APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-get "${APT_SIM_OPTS[@]}" update > "${SIM_UPDATE_LOG}" 2>&1; then
  cat "${SIM_UPDATE_LOG}" >&2 || true
  _cli_fail_abort "Isolated apt-get update failed (see output above)"
fi
if ! check_isolated_apt_update_log "${SIM_ROOT}" "${SIM_UPDATE_LOG}"; then
  cat "${SIM_UPDATE_LOG}" >&2 || true
  exit 1
fi

CURRENT_STEP="resolve-candidate-versions"
POL_PG16="${WORKDIR}/policy-single-postgresql-16.txt"
POL_CLIENT="${WORKDIR}/policy-single-postgresql-client-16.txt"
POL_COMMON="${WORKDIR}/policy-single-postgresql-common.txt"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-16 > "${POL_PG16}"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-client-16 > "${POL_CLIENT}"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-cache "${APT_SIM_OPTS[@]}" policy postgresql-common > "${POL_COMMON}"

PG16_VER="$(extract_single_apt_candidate_version "${POL_PG16}" "postgresql-16")" || exit 1
PG_CLIENT_VER="$(extract_single_apt_candidate_version "${POL_CLIENT}" "postgresql-client-16")" || exit 1
PG_COMMON_VER="$(extract_single_apt_candidate_version "${POL_COMMON}" "postgresql-common")" || exit 1
[[ "${PG16_VER}" =~ ^16\. ]] || _cli_fail_abort "Unexpected postgresql-16 candidate version: ${PG16_VER}"

CURRENT_STEP="simulate-step1-transaction"
SIM_TX_STEP1="${WORKDIR}/apt-tx-step1.txt"
SIM_POLICY_STEP1="${WORKDIR}/apt-policy-step1.txt"
SIM_STEP1_ACTIONS="${WORKDIR}/apt-step1-actions.canonical"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-get "${APT_SIM_OPTS[@]}" -s -V --no-install-recommends install \
  "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" > "${SIM_TX_STEP1}"
collect_policy_for_tx "${SIM_TX_STEP1}" "${SIM_POLICY_STEP1}" 1 postgresql-common postgresql-client-16
validate_apt_plan "${SIM_TX_STEP1}" "${SIM_POLICY_STEP1}" || exit 1
extract_canonical_apt_actions "${SIM_TX_STEP1}" "${SIM_STEP1_ACTIONS}" || exit 1
SIM_STEP1_SHA256="$(sha256_file "${SIM_TX_STEP1}")"
SIM_STEP1_ACTIONS_SHA256="$(sha256_file "${SIM_STEP1_ACTIONS}")"

CURRENT_STEP="simulate-full-transaction"
SIM_TX_FULL="${WORKDIR}/apt-tx-full.txt"
SIM_POLICY_FULL="${WORKDIR}/apt-policy-full.txt"
SIM_FULL_ACTIONS="${WORKDIR}/apt-full-actions.canonical"
EXPECTED_STEP2_ACTIONS="${WORKDIR}/apt-expected-step2-actions.canonical"
APT_CONFIG="${APT_SIM_CONFIG_FILE}" apt-get "${APT_SIM_OPTS[@]}" -s -V --no-install-recommends install \
  "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" "postgresql-16=${PG16_VER}" > "${SIM_TX_FULL}"
collect_policy_for_tx "${SIM_TX_FULL}" "${SIM_POLICY_FULL}" 1 postgresql-common postgresql-client-16 postgresql-16
validate_apt_plan "${SIM_TX_FULL}" "${SIM_POLICY_FULL}" || exit 1
extract_canonical_apt_actions "${SIM_TX_FULL}" "${SIM_FULL_ACTIONS}" || exit 1
compute_expected_step2_actions "${SIM_STEP1_ACTIONS}" "${SIM_FULL_ACTIONS}" "${EXPECTED_STEP2_ACTIONS}" || exit 1

SIM_FULL_SHA256="$(sha256_file "${SIM_TX_FULL}")"
SIM_FULL_ACTIONS_SHA256="$(sha256_file "${SIM_FULL_ACTIONS}")"
EXPECTED_STEP2_ACTIONS_SHA256="$(sha256_file "${EXPECTED_STEP2_ACTIONS}")"

printf '%s\n' '--- EXPECTED STEP 2 (postgresql-16) REVIEWED ACTION SET ---'
cat "${EXPECTED_STEP2_ACTIONS}"
printf '%s\n\n' '--- END OF EXPECTED STEP 2 ACTION SET ---'

if [[ "${MODE}" == "dry-run" ]]; then
  CURRENT_STEP="write-protected-plan-file"
  if [[ -z "${PLAN_FILE}" ]]; then
    if [[ "$(id -u)" -eq 0 ]]; then
      PLAN_DIR="/var/lib/mas-v4-sl2e-plans"
    else
      PLAN_DIR="${HOME}/.local/state/mas-v4-sl2e"
    fi
    install -d -m 0700 "${PLAN_DIR}"
    assert_no_symlink_chain "${PLAN_DIR}" || exit 1
    PLAN_FILE="$(mktemp "${PLAN_DIR}/stage02-plan-$(date -u '+%Y%m%dT%H%M%SZ').XXXXXX.env")"
    chmod 0600 "${PLAN_FILE}"
  else
    install -d -m 0700 "$(dirname "${PLAN_FILE}")"
    assert_safe_plan_path "${PLAN_FILE}" 0 || exit 1
  fi
  umask 0177
  cat <<EOF > "${PLAN_FILE}"
# MAS V4 SL2E Reviewed Stage 02 Installation Plan
PLAN_UTC=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
PGDG_FPR=${DETECTED_PGDG_FPR}
PG16_VER=${PG16_VER}
PG_CLIENT_VER=${PG_CLIENT_VER}
PG_COMMON_VER=${PG_COMMON_VER}
SIM_STEP1_SHA256=${SIM_STEP1_SHA256}
SIM_FULL_SHA256=${SIM_FULL_SHA256}
SIM_STEP1_ACTIONS_SHA256=${SIM_STEP1_ACTIONS_SHA256}
EXPECTED_STEP2_ACTIONS_SHA256=${EXPECTED_STEP2_ACTIONS_SHA256}
SIM_FULL_ACTIONS_SHA256=${SIM_FULL_ACTIONS_SHA256}
NODE_VERSION=${NODE_VERSION}
NODE_PRIMARY_FPR=${NODE_PRIMARY_FPR}
NODE_TARBALL_SHA256=${NODE_TARBALL_SHA256}
EXPECTED_NODE_BIN_SHA=${EXPECTED_NODE_BIN_SHA}
EOF
  chmod 0600 "${PLAN_FILE}"
  printf '[PASS] Protected unique plan written (mode 0600): %s\n' "${PLAN_FILE}"
  printf '       postgresql-16=%s | postgresql-client-16=%s | postgresql-common=%s\n' "${PG16_VER}" "${PG_CLIENT_VER}" "${PG_COMMON_VER}"
  printf '       Step1 Actions SHA=%s | Expected Step2 Actions SHA=%s\n' "${SIM_STEP1_ACTIONS_SHA256}" "${EXPECTED_STEP2_ACTIONS_SHA256}"
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
  printf 'SL2E_INSTALL_DRY_RUN_COMPLETE\n'
  exit 0
fi

# ==============================================================================
# STAGE 4 & 5: Authorized Execution (Strict Action-Set Parity + Real Guard Check)
# ==============================================================================
CURRENT_STAGE="STAGE4"
CURRENT_STEP="pre-execute-plan-parity"
[[ "$(id -u)" -eq 0 ]] || _cli_fail_abort '--execute must run as root (sudo)'
[[ "${CONFIRM_MAINT_WINDOW}" -eq 1 ]] || _cli_fail_abort '--execute requires --confirm-maintenance-window'
[[ -t 0 ]] || _cli_fail_abort '--execute requires an interactive TTY (no automated bypass permitted)'
[[ -n "${PLAN_FILE}" ]] || _cli_fail_abort 'Missing mandatory --plan-file <protected-dry-run-plan.env>!'
assert_safe_plan_path "${PLAN_FILE}" 1 || exit 1

REV_PG16_VER="$(read_plan_kv "${PLAN_FILE}" "PG16_VER")" || exit 1
REV_PG_CLIENT_VER="$(read_plan_kv "${PLAN_FILE}" "PG_CLIENT_VER")" || exit 1
REV_PG_COMMON_VER="$(read_plan_kv "${PLAN_FILE}" "PG_COMMON_VER")" || exit 1
REV_STEP1_ACTIONS_SHA256="$(read_plan_kv "${PLAN_FILE}" "SIM_STEP1_ACTIONS_SHA256")" || exit 1
REV_EXPECTED_STEP2_ACTIONS_SHA256="$(read_plan_kv "${PLAN_FILE}" "EXPECTED_STEP2_ACTIONS_SHA256")" || exit 1
REV_FULL_ACTIONS_SHA256="$(read_plan_kv "${PLAN_FILE}" "SIM_FULL_ACTIONS_SHA256")" || exit 1
REV_NODE_VER="$(read_plan_kv "${PLAN_FILE}" "NODE_VERSION")" || exit 1
REV_NODE_SHA="$(read_plan_kv "${PLAN_FILE}" "NODE_TARBALL_SHA256")" || exit 1
REV_BIN_SHA="$(read_plan_kv "${PLAN_FILE}" "EXPECTED_NODE_BIN_SHA")" || exit 1

if [[ "${PG16_VER}" != "${REV_PG16_VER}" || "${PG_CLIENT_VER}" != "${REV_PG_CLIENT_VER}" || \
      "${PG_COMMON_VER}" != "${REV_PG_COMMON_VER}" || "${SIM_STEP1_ACTIONS_SHA256}" != "${REV_STEP1_ACTIONS_SHA256}" || \
      "${EXPECTED_STEP2_ACTIONS_SHA256}" != "${REV_EXPECTED_STEP2_ACTIONS_SHA256}" || \
      "${SIM_FULL_ACTIONS_SHA256}" != "${REV_FULL_ACTIONS_SHA256}" || "${NODE_VERSION}" != "${REV_NODE_VER}" || \
      "${NODE_TARBALL_SHA256}" != "${REV_NODE_SHA}" || "${EXPECTED_NODE_BIN_SHA}" != "${REV_BIN_SHA}" ]]; then
  _cli_fail_abort "Live canonical package action set or artifact hash drifted from reviewed plan ${PLAN_FILE}! Re-run --dry-run."
fi
printf '[PASS] Live Stage 4 parity check MATCHES reviewed plan (%s).\n' "${PLAN_FILE}"

CURRENT_STEP="operator-tty-confirmation"
printf '\nKONFIRMASI JENDELA PEMELIHARAAN & TRANSAKSI:\n'
printf '  1) Pastikan TIDAK ADA ujian / remedial CBT lama yang sedang aktif.\n'
printf '  2) Versi tepat: postgresql-16=%s, postgresql-client-16=%s, postgresql-common=%s, Node=%s\n' \
  "${PG16_VER}" "${PG_CLIENT_VER}" "${PG_COMMON_VER}" "${NODE_VERSION}"
printf 'Ketik LANJUT-PG16-DAN-NODE24 untuk melanjutkan instalasi nyata: '
read -r OP_ACK
[[ "${OP_ACK}" == "LANJUT-PG16-DAN-NODE24" ]] || _cli_fail_abort 'Instalasi dibatalkan oleh operator'

# Stage 5a: Install PGDG keyring, repo, scoped preferences pin, & create_main_cluster guard
CURRENT_STAGE="STAGE5"
CURRENT_STEP="install-pgdg-repo-and-guard"
assert_safe_dir_non_world_writable "/etc/apt" "root:root" || exit 1
install -d -m 0755 -o root -g root /etc/apt/keyrings /etc/apt/preferences.d
install -m 0644 -o root -g root "${PGDG_TMP_KEY}" "${PGDG_KEYRING_PATH}"
printf 'deb [arch=amd64 signed-by=%s] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' \
  "${PGDG_KEYRING_PATH}" "${VERSION_CODENAME}" > "${PGDG_LIST_PATH}"
chmod 0644 "${PGDG_LIST_PATH}"
write_pgdg_pin_file "${PGDG_PIN_PATH}" "${VERSION_CODENAME}"
chmod 0644 "${PGDG_PIN_PATH}"
chown root:root "${PGDG_PIN_PATH}"

install -d -m 0755 -o root -g root "${CREATECLUSTER_CONF_DIR}"
cat <<'EOF' > "${CREATECLUSTER_SNIPPET}"
# MAS V4 SL2E-R01 Guard: Disable automatic creation of 16/main on port 5432
create_main_cluster = false
EOF
chmod 0644 "${CREATECLUSTER_SNIPPET}"
chown root:root "${CREATECLUSTER_SNIPPET}"

declare -a LIVE_APT_SEC_OPTS=(
  "-o" "Acquire::AllowInsecureRepositories=false"
  "-o" "Acquire::AllowDowngradeToInsecureRepositories=false"
  "-o" "APT::Get::AllowUnauthenticated=false"
)

env -u APT_CONFIG apt-get "${LIVE_APT_SEC_OPTS[@]}" update -qq

# Reconcile REAL live Step 1 simulation immediately prior to Step 5b install
CURRENT_STEP="live-step1-reconciliation"
LIVE_STEP1_TX="${WORKDIR}/live-step1-tx.txt"
LIVE_STEP1_POL="${WORKDIR}/live-step1-policy.txt"
LIVE_STEP1_ACTIONS="${WORKDIR}/live-step1-actions.canonical"
env -u APT_CONFIG apt-get "${LIVE_APT_SEC_OPTS[@]}" -s -V --no-install-recommends install \
  "postgresql-common=${PG_COMMON_VER}" "postgresql-client-16=${PG_CLIENT_VER}" > "${LIVE_STEP1_TX}"
collect_policy_for_tx "${LIVE_STEP1_TX}" "${LIVE_STEP1_POL}" 0 postgresql-common postgresql-client-16
validate_apt_plan "${LIVE_STEP1_TX}" "${LIVE_STEP1_POL}" || exit 1
extract_canonical_apt_actions "${LIVE_STEP1_TX}" "${LIVE_STEP1_ACTIONS}" || exit 1
LIVE_STEP1_ACTIONS_SHA="$(sha256_file "${LIVE_STEP1_ACTIONS}")"
if [[ "${LIVE_STEP1_ACTIONS_SHA}" != "${REV_STEP1_ACTIONS_SHA256}" ]] || ! cmp -s "${SIM_STEP1_ACTIONS}" "${LIVE_STEP1_ACTIONS}"; then
  _cli_fail_abort "Live Step 1 package action set drifted from reviewed plan (${LIVE_STEP1_ACTIONS_SHA} != ${REV_STEP1_ACTIONS_SHA256})!"
fi

# Stage 5b: Install postgresql-common + client first
CURRENT_STEP="install-postgresql-common-and-client"
DEBIAN_FRONTEND=noninteractive UCF_FORCE_CONFOLD=1 env -u APT_CONFIG apt-get "${LIVE_APT_SEC_OPTS[@]}" \
  -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
  install -y --no-install-recommends \
  "postgresql-common=${PG_COMMON_VER}" \
  "postgresql-client-16=${PG_CLIENT_VER}"

CURRENT_STEP="verify-effective-create-main-cluster"
EFFECTIVE_GUARD="$(verify_postgresql_common_effective_guard /usr/bin/pg_conftool /usr/share/postgresql-common/maintscripts-functions /etc/postgresql-common/createcluster.conf)" || exit 1
printf '[PASS] Verified actual postgresql-common (pg_conftool) suppression before server install: create_main_cluster=%s\n' "${EFFECTIVE_GUARD}"

# Reconcile REAL live Step 2 simulation explicitly against reviewed Step 2 action set (Full \ Step1)!
CURRENT_STEP="live-step2-action-set-parity"
LIVE_STEP2_TX="${WORKDIR}/live-step2-tx.txt"
LIVE_STEP2_POL="${WORKDIR}/live-step2-policy.txt"
env -u APT_CONFIG apt-get "${LIVE_APT_SEC_OPTS[@]}" -s -V --no-install-recommends install "postgresql-16=${PG16_VER}" > "${LIVE_STEP2_TX}"
collect_policy_for_tx "${LIVE_STEP2_TX}" "${LIVE_STEP2_POL}" 0 postgresql-16
validate_apt_plan "${LIVE_STEP2_TX}" "${LIVE_STEP2_POL}" || exit 1
verify_live_step2_against_reviewed "${EXPECTED_STEP2_ACTIONS}" "${LIVE_STEP2_TX}" "${REV_EXPECTED_STEP2_ACTIONS_SHA256}" || exit 1
printf '[PASS] Live Step 2 transaction action set matches reviewed Full\\Step1 set 100%%.\n'

# Stage 5c: Install pinned postgresql-16 server package (non-interactive ucf/dpkg safe for reviewed dbconfig upgrades)
CURRENT_STEP="install-postgresql-16"
DEBIAN_FRONTEND=noninteractive UCF_FORCE_CONFOLD=1 env -u APT_CONFIG apt-get "${LIVE_APT_SEC_OPTS[@]}" \
  -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
  install -y --no-install-recommends "postgresql-16=${PG16_VER}"

CURRENT_STEP="verify-post-install-r01"
[[ ! -e /etc/postgresql/16/main && ! -L /etc/postgresql/16/main ]] || _cli_fail_abort 'SL2E-R01 BREACH: /etc/postgresql/16/main created!'
PG_CLUSTERS_AFTER="${WORKDIR}/pg-lsclusters-after.txt"
pg_lsclusters -h > "${PG_CLUSTERS_AFTER}"
if awk '$1=="16" && $2=="main" {found=1} END{exit !found}' "${PG_CLUSTERS_AFTER}"; then
  _cli_fail_abort 'SL2E-R01 BREACH: 16/main detected in pg_lsclusters!'
fi
SS_LTN_AFTER="${WORKDIR}/ss-ltn-after.txt"
ss -H -ltn > "${SS_LTN_AFTER}"
if awk '$4 ~ /:5432$/ {found=1} END{exit !found}' "${SS_LTN_AFTER}"; then
  _cli_fail_abort 'SL2E-R01 BREACH: port 5432 became bound!'
fi
[[ -x /usr/lib/postgresql/16/bin/postgres ]] || _cli_fail_abort 'Missing /usr/lib/postgresql/16/bin/postgres after install'
printf '[PASS] Installed %s cleanly with ZERO 16/main and port 5432 unbound.\n' "$(/usr/lib/postgresql/16/bin/postgres --version)"

# Stage 5d: Isolated Node.js 24 LTS Extraction & Pre-Exec Integrity Audit
CURRENT_STEP="install-isolated-node24"
install -d -m 0755 -o root -g root /opt/mas-v4-staging "${NODE_RUNTIME_BASE}"
if [[ ! -d "${NODE_DEST_DIR}" ]]; then
  STAGE_EX="${WORKDIR}/node-extract"
  mkdir -p "${STAGE_EX}"
  tar -xJf "${NODE_TARBALL_PATH}" -C "${STAGE_EX}"
  [[ -x "${STAGE_EX}/${NODE_DIR_NAME}/bin/node" ]] || _cli_fail_abort 'Missing bin/node in extracted Node tarball'
  mv "${STAGE_EX}/${NODE_DIR_NAME}" "${NODE_DEST_DIR}"
  chown -R root:root "${NODE_DEST_DIR}"
  chmod -R a+rX,go-w "${NODE_DEST_DIR}"
fi
verify_node_runtime_chain_and_binary "${NODE_RUNTIME_BASE}" "${NODE_DEST_DIR}" "${NODE_VERSION}" "${EXPECTED_NODE_BIN_SHA}" || exit 1
ln -sfn "${NODE_DEST_DIR}" "${NODE_SYMLINK}"
ACTUAL_NODE_VER="$("${NODE_SYMLINK}/bin/node" -v)"
[[ "${ACTUAL_NODE_VER}" == "${NODE_VERSION}" ]] || _cli_fail_abort "Installed Node version mismatch: ${ACTUAL_NODE_VER} != ${NODE_VERSION}"
printf '[PASS] Installed & verified isolated Node.js %s at %s\n' "${ACTUAL_NODE_VER}" "${NODE_SYMLINK}/bin/node"

CURRENT_STEP="post-install-service-baseline"
APACHE_AFTER="$(systemctl is-active apache2.service 2>/dev/null || printf 'inactive')"
MARIADB_AFTER="$(systemctl is-active mariadb.service 2>/dev/null || printf 'inactive')"
SSH_AFTER="$(systemctl is-active ssh.service 2>/dev/null || printf 'inactive')"
if [[ "${APACHE_BEFORE}" == "active" && "${APACHE_AFTER}" != "active" ]] || \
   [[ "${MARIADB_BEFORE}" == "active" && "${MARIADB_AFTER}" != "active" ]] || \
   [[ "${SSH_BEFORE}" == "active" && "${SSH_AFTER}" != "active" ]]; then
  _cli_fail_abort "Protected school service degraded after install! apache2=${APACHE_AFTER} mariadb=${MARIADB_AFTER} ssh=${SSH_AFTER}"
fi

printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
printf 'SL2E_INSTALL_STAGE2_COMPLETE\n'
exit 0
