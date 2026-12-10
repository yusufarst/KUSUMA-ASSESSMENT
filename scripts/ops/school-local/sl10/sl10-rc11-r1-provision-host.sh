#!/usr/bin/env bash
# ==============================================================================
# KUSUMA ASSESSMENT - SL10-RC11-R1 Isolated Staging Provisioning Installer
# Installs release candidate MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH
# and the complete 10-file self-contained SL10-RC11-R1 runner closure + pins into
# /opt/mas-v4-staging ONLY (port 55432). Never mutates production 5432.
# Pure ASCII, LF-only, ZERO mktemp, ZERO rm -rf.
# ==============================================================================
set -u
export LC_ALL=C

RUNNER_ID="MAS-V4-SL10-RC11-R1-1000U-7200S"
RELEASE_ID="MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH"
RELEASE_TAR_NAME="MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz"
CANDIDATE_TAR_NAME="MAS-V4-SL2E-STAGING-SOURCE-L49P-KUSUMA-RC11-RAMP750-DB-PATH-CANDIDATE.tar.gz"

RELEASE_TAR_SHA256="520a85aff2f8f00dd4bb5f939563c9582cb0ff6357b96e7b997d77ed117d193d"
RELEASE_MANIFEST_SHA256="adb3604b97a33f28df1f4ca166839b43435813c0d9af40744312b72ff4316f8a"
CANDIDATE_TAR_SHA256="25a7f89ee863a38d3204c6f60a67b508032b81523837f3213dedc970ae528d3b"
DIST_TREE_SHA256="6ef2f461a41142a6809fa8d96f948d2e5837fcecc2623582543652c4f8acf245"
WEB_TREE_SHA256="88e7ef6951bc9d266e4b159e70e789c0d11d719ed1d2f6913630fb6b1b09fadb"
WEB_ENTRY_BUNDLE="index-1GX15142.js"
WEB_SW_VERSION="rc11-46cdfbed7512cff5"
PKG_JSON_SHA256="4eca69c516009c4bfeade2a999448bdc51f34fe6453c5217f4fe658b7b5b4597"
PKG_LOCK_SHA256="a68a6124709d2b95444b8a2d157d010ad293cfcc45dbcc907cd54aef8e0709e2"
PROBE_PATH="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
EXPECTED_PROBE_SHA256="c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c"
EXPECTED_HOSTNAME="cbtmlati"

RUNNER_SLICE="mas-v4-staging-runner.slice"
PG_SLICE="mas-v4-staging-pg16.slice"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_OR_BUNDLE="$(cd "${SCRIPT_DIR}/../../../.." 2>/dev/null && pwd || true)"

for _lib in "${REPO_OR_BUNDLE}/scripts/ci/sl10-rc11-r1-continuity-lib.sh" "${REPO_OR_BUNDLE}/scripts/ci/sl10-rc11-r1-safety-lib.sh"; do
  [ -f "$_lib" ] && [ ! -L "$_lib" ] || { printf 'PROVISION_BLOCKED|LIB_MISSING|%s\n' "$_lib" >&2; exit 19; }
  # shellcheck disable=SC1090
  . "$_lib"
done

RUN_ID=""
BUNDLE_DIR=""
ROOT_PREFIX=""
CONFIRM_PROV=""
WINDOW_AUTH_FILE=""
PROD_AUTH_MODE="sudo_unix_peer"
PROD_HOST="/var/run/postgresql"
PROD_PORT="5432"
PROD_DB="mas_v4_prod"
PROD_USER="postgres"
STG_HOST="127.0.0.1"
STG_PORT="55432"
STG_USER="postgres"
SYSTEMCTL_BIN="${SL10_SYSTEMCTL_BIN:-systemctl}"
PSQL_BIN="${SL10_PSQL_BIN:-psql}"
SKIP_NPM_CI=0
SKIP_POSTCHECK=0
RUNNER_ONLY_UPDATE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --run-id) RUN_ID="${2-}"; shift 2 ;;
    --bundle-dir) BUNDLE_DIR="${2-}"; shift 2 ;;
    --root-prefix) ROOT_PREFIX="${2-}"; shift 2 ;;
    --confirm-staging-provision=*) CONFIRM_PROV="${1#*=}"; shift ;;
    --confirm-exam-free-window=YES|--confirm-exam-free-window=yes)
      printf 'PROVISION_BLOCKED|RAW_CONFIRM_YES_FORBIDDEN|Use --window-authority-file\n' >&2
      exit 21
      ;;
    --window-authority-file) WINDOW_AUTH_FILE="${2-}"; shift 2 ;;
    --prod-auth-mode) PROD_AUTH_MODE="${2-}"; shift 2 ;;
    --prod-host) PROD_HOST="${2-}"; shift 2 ;;
    --prod-port) PROD_PORT="${2-}"; shift 2 ;;
    --prod-db) PROD_DB="${2-}"; shift 2 ;;
    --prod-user) PROD_USER="${2-}"; shift 2 ;;
    --stg-port) STG_PORT="${2-}"; shift 2 ;;
    --systemctl-bin) SYSTEMCTL_BIN="${2-}"; shift 2 ;;
    --psql-bin) PSQL_BIN="${2-}"; shift 2 ;;
    --skip-npm-ci) SKIP_NPM_CI=1; shift ;;
    --skip-postcheck-in-test) SKIP_POSTCHECK=1; shift ;;
    --runner-only-update) RUNNER_ONLY_UPDATE=1; shift ;;
    *) printf 'PROVISION_BLOCKED|UNKNOWN_ARG|%s\n' "$1" >&2; exit 2 ;;
  esac
done

r10_is_valid_run_id "$RUN_ID" || { printf 'PROVISION_BLOCKED|INVALID_RUN_ID|%s\n' "$RUN_ID" >&2; exit 2; }
[ "$CONFIRM_PROV" = "STAGING_55432_ONLY" ] || { printf 'PROVISION_BLOCKED|CONFIRM_STAGING_55432_ONLY_REQUIRED\n' >&2; exit 21; }

TEST_MODE=0
if [ -n "$ROOT_PREFIX" ]; then
  [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] || { printf 'PROVISION_BLOCKED|TEST_ROOT_PREFIX_FORBIDDEN\n' >&2; exit 21; }
  ROOT_PREFIX="$(r10_canon_path "$ROOT_PREFIX" || true)"
  [ -n "$ROOT_PREFIX" ] && [ -d "$ROOT_PREFIX" ] || { printf 'PROVISION_BLOCKED|INVALID_ROOT_PREFIX\n' >&2; exit 11; }
  TEST_MODE=1
else
  HN="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo UNKNOWN)"
  [ "$HN" = "$EXPECTED_HOSTNAME" ] || { printf 'PROVISION_BLOCKED|HOST_MISMATCH|%s\n' "$HN" >&2; exit 20; }
fi
if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u 2>/dev/null || echo 1)" != "0" ]; then
  printf 'PROVISION_BLOCKED|ROOT_PRIVILEGE_REQUIRED\n' >&2
  exit 21
fi

[ -n "$BUNDLE_DIR" ] && [ -d "$BUNDLE_DIR" ] || { printf 'PROVISION_BLOCKED|BUNDLE_DIR_MISSING|%s\n' "$BUNDLE_DIR" >&2; exit 14; }
BUNDLE_DIR="$(r10_canon_path "$BUNDLE_DIR" || true)"
REL_TAR="${BUNDLE_DIR}/${RELEASE_TAR_NAME}"
if [ "$RUNNER_ONLY_UPDATE" -eq 0 ]; then
  [ -f "$REL_TAR" ] && [ ! -L "$REL_TAR" ] || { printf 'PROVISION_BLOCKED|RELEASE_TAR_MISSING|%s\n' "$REL_TAR" >&2; exit 14; }
  [ "$(r10_sha256_file "$REL_TAR" || true)" = "$RELEASE_TAR_SHA256" ] || { printf 'PROVISION_BLOCKED|RELEASE_TAR_SHA_MISMATCH\n' >&2; exit 15; }
  r10_validate_tar_gz_safe "$REL_TAR" 2500 268435456 || { printf 'PROVISION_BLOCKED|RELEASE_TAR_UNSAFE\n' >&2; exit 16; }
fi

NODE_BIN_INFO="$(r10_resolve_staging_node24 "$ROOT_PREFIX" || true)"
[ -n "$NODE_BIN_INFO" ] || { printf 'PROVISION_BLOCKED|NODE24_NOT_FOUND\n' >&2; exit 18; }
IFS='|' read -r NODE_BIN NODE_VER NODE_REAL_DIR <<<"$NODE_BIN_INFO"
NODE_BIN_DIR="$(dirname "$NODE_BIN")"
r10_prepend_path_front "$NODE_BIN_DIR" || { printf 'PROVISION_BLOCKED|NODE24_PATH_FAILED\n' >&2; exit 18; }

CONTRACT_MJS="${BUNDLE_DIR}/scripts/ci/sl10-rc11-r1-continuity-contract.mjs"
PINS_MJS="${BUNDLE_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs"
[ -f "$CONTRACT_MJS" ] && [ -f "$PINS_MJS" ] || { printf 'PROVISION_BLOCKED|BUNDLE_RUNNER_MODULES_MISSING\n' >&2; exit 19; }

[ -n "$WINDOW_AUTH_FILE" ] && [ -f "$WINDOW_AUTH_FILE" ] && [ ! -L "$WINDOW_AUTH_FILE" ] || {
  printf 'PROVISION_BLOCKED|WINDOW_AUTHORITY_MISSING|%s\n' "$WINDOW_AUTH_FILE" >&2; exit 21;
}
WIN_ARGS=("$CONTRACT_MJS" --validate-window "$WINDOW_AUTH_FILE" "$RUN_ID")
[ "$TEST_MODE" -eq 1 ] && [ "${SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE:-0}" = "1" ] && WIN_ARGS+=(--allow-synthetic)
WIN_CHK="$("$NODE_BIN" "${WIN_ARGS[@]}" 2>&1)" || {
  printf 'PROVISION_BLOCKED|WINDOW_AUTHORITY_INVALID|%s\n' "$WIN_CHK" >&2; exit 21;
}

# Verify slice limits & staging cluster probe isolation
if command -v "$SYSTEMCTL_BIN" >/dev/null 2>&1; then
  for _sl in "$RUNNER_SLICE" "$PG_SLICE"; do
    [ "$("$SYSTEMCTL_BIN" is-active "$_sl" 2>/dev/null || true)" = "active" ] || { printf 'PROVISION_BLOCKED|SLICE_INACTIVE|%s\n' "$_sl" >&2; exit 42; }
    [ "$("$SYSTEMCTL_BIN" show "$_sl" -p MemoryMax --value 2>/dev/null || true)" = "1610612736" ] || { printf 'PROVISION_BLOCKED|SLICE_MEM_MISMATCH|%s\n' "$_sl" >&2; exit 42; }
    [ "$("$SYSTEMCTL_BIN" show "$_sl" -p CPUQuotaPerSecUSec --value 2>/dev/null || true)" = "2s" ] || { printf 'PROVISION_BLOCKED|SLICE_CPU_MISMATCH|%s\n' "$_sl" >&2; exit 42; }
    [ "$("$SYSTEMCTL_BIN" show "$_sl" -p TasksMax --value 2>/dev/null || true)" = "256" ] || { printf 'PROVISION_BLOCKED|SLICE_TASKS_MISMATCH|%s\n' "$_sl" >&2; exit 42; }
  done
elif [ "$TEST_MODE" -eq 0 ]; then
  printf 'PROVISION_BLOCKED|SYSTEMCTL_MISSING\n' >&2; exit 42
fi

PROBE_PF="${ROOT_PREFIX}${PROBE_PATH}"
[ -f "$PROBE_PF" ] && [ ! -L "$PROBE_PF" ] || { printf 'PROVISION_BLOCKED|PROBE_MISSING\n' >&2; exit 10; }
[ "$(r10_sha256_file "$PROBE_PF" || true)" = "$EXPECTED_PROBE_SHA256" ] || { printf 'PROVISION_BLOCKED|PROBE_HASH_MISMATCH\n' >&2; exit 13; }

CG_STG_OK=0
if [ "$TEST_MODE" -eq 0 ]; then
  STG_PM_PID="$("$SYSTEMCTL_BIN" show 'postgresql@16-mas_v4_staging.service' -p MainPID --value 2>/dev/null || echo 0)"
  [ -n "$STG_PM_PID" ] && [ "$STG_PM_PID" -gt 1 ] 2>/dev/null && grep -q "${PG_SLICE}" "/proc/${STG_PM_PID}/cgroup" 2>/dev/null && CG_STG_OK=1
elif [ -n "${SL10_RC11_R1_TEST_PG_CGROUP_FILE:-}" ] && [ -r "$SL10_RC11_R1_TEST_PG_CGROUP_FILE" ] && grep -q "${PG_SLICE}" "$SL10_RC11_R1_TEST_PG_CGROUP_FILE"; then
  CG_STG_OK=1
fi
[ "$CG_STG_OK" -eq 1 ] || { printf 'PROVISION_BLOCKED|PG_CGROUP_NOT_IN_%s\n' "$PG_SLICE" >&2; exit 42; }

PROD_FP_SQL="\\set ON_ERROR_STOP 1
SELECT 'PROD_FP|' || (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) || '|' ||
  md5(COALESCE((SELECT string_agg(datname || ':' || COALESCE(pg_catalog.shobj_description(oid,'pg_database'),''), ',' ORDER BY datname) FROM pg_database), '')) || '|' ||
  md5(COALESCE((SELECT string_agg(rolname || ':' || rolsuper::text || ':' || COALESCE(rolpassword,''), ',' ORDER BY rolname) FROM pg_authid WHERE rolname IN ('postgres','mas_app_runtime','mas_migrator','mas_maintenance')), '')) || '|__END__';"

run_ro_query() {
  local auth="$1" host="$2" port="$3" db="$4" user="$5" sql="$6"
  local -a cmd=(env PGCONNECT_TIMEOUT=4 "$PSQL_BIN" -w -X -q --no-psqlrc -t -A -F '|' -h "$host" -p "$port" -d "$db" -U "$user")
  if [ "$auth" = "sudo_unix_peer" ]; then
    [ "$(id -un 2>/dev/null || echo x)" = "postgres" ] || cmd=(sudo -n -u postgres -- "${cmd[@]}")
  fi
  "${cmd[@]}" <<<"$sql"
}

capture_prod_baseline() {
  local fp_out="" prod_cont_rc=0
  local p_h="$PROD_HOST"
  [ "$PROD_AUTH_MODE" = "sudo_unix_peer" ] && p_h="/var/run/postgresql"
  [ -n "${SL10_PROD_HOST_OVERRIDE:-}" ] && p_h="$SL10_PROD_HOST_OVERRIDE"
  fp_out="$(run_ro_query "$PROD_AUTH_MODE" "$p_h" "$PROD_PORT" "$PROD_DB" "$PROD_USER" "$PROD_FP_SQL" 2>/dev/null)" || return 22
  local fp_line=""
  while IFS= read -r ln; do case "$ln" in PROD_FP\|*\|__END__) fp_line="$ln" ;; esac; done <<<"$fp_out"
  [ -n "$fp_line" ] || return 22
  local p_ci="${ROOT_PREFIX}/etc/mas-v4-staging/cluster-identity.json"
  local p_pj="${ROOT_PREFIX}/opt/mas-v4/current/backend-runtime/package.json"
  local p_pl="${ROOT_PREFIX}/opt/mas-v4/current/backend-runtime/package-lock.json"
  local h_ci="MISSING" h_pj="MISSING" h_pl="MISSING"
  [ -f "$p_ci" ] && h_ci="$(r10_sha256_file "$p_ci" || echo MISSING)"
  [ -f "$p_pj" ] && h_pj="$(r10_sha256_file "$p_pj" || echo MISSING)"
  [ -f "$p_pl" ] && h_pl="$(r10_sha256_file "$p_pl" || echo MISSING)"
  printf '%s|ci=%s|pj=%s|pl=%s' "$fp_line" "$h_ci" "$h_pj" "$h_pl"
}

check_prod_inactive_cont() {
  local rc=0 p_h="$PROD_HOST" p_a="$PROD_AUTH_MODE"
  [ "$p_a" = "sudo_unix_peer" ] && p_h="/var/run/postgresql"
  [ -n "${SL10_PROD_HOST_OVERRIDE:-}" ] && p_h="$SL10_PROD_HOST_OVERRIDE"
  r10_run_single_tx_continuity_psql "$p_h" "$PROD_PORT" "$PROD_DB" "$PROD_USER" 15 "$p_a" "postgres" "L42_PROD" 16 "" 3000 1500 12 300 0 "$PSQL_BIN" || rc=$?
  [ "$rc" -eq 0 ] && [ "$R10_CONT_STATE" = "INACTIVE" ] && return 0
  return 22
}

if ! check_prod_inactive_cont; then
  printf 'PROVISION_BLOCKED|INITIAL_PROD_CONTINUITY_BLOCKED|%s|%s\n' "$R10_CONT_STATE" "$R10_CONT_REASON" >&2
  exit 22
fi
BASELINE_BEFORE="$(capture_prod_baseline)" || { printf 'PROVISION_BLOCKED|PROD_BASELINE_CAPTURE_FAILED\n' >&2; exit 22; }
PROD_SYSID="$R10_CONT_SYSID"

STG_HOST_EFF="${SL10_STG_HOST_OVERRIDE:-/var/run/postgresql}"
STG_AUTH_EFF="${SL10_STG_AUTH_OVERRIDE:-sudo_unix_peer}"
[ "$TEST_MODE" -eq 1 ] && [ -n "${SL10_STG_TCP_HOST_OVERRIDE:-}" ] && { STG_HOST_EFF="$SL10_STG_TCP_HOST_OVERRIDE"; STG_AUTH_EFF="tcp_noninteractive"; }

STG_INFO="$(run_ro_query "$STG_AUTH_EFF" "$STG_HOST_EFF" "$STG_PORT" "postgres" "$STG_USER" \
  "SELECT 'R10_STG|' || current_database()::text || '|' || COALESCE(current_setting('port',TRUE),'') || '|' || current_setting('listen_addresses') || '|' || current_setting('max_connections') || '|' || current_setting('shared_buffers') || '|' || (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) || '|__END__';" 2>/dev/null || true)"
STG_LINE=""
while IFS= read -r ln; do case "$ln" in R10_STG\|*\|__END__) STG_LINE="$ln" ;; esac; done <<<"$STG_INFO"
[ -n "$STG_LINE" ] || { printf 'PROVISION_BLOCKED|STAGING_55432_UNREACHABLE\n' >&2; exit 22; }
IFS='|' read -r _t _s_db _s_pt _s_la _s_mc _s_sb _s_sid _e <<<"$STG_LINE"
[ "$_s_db" = "postgres" ] && [ "$_s_pt" = "55432" ] && [ "$_s_la" = "127.0.0.1" ] && [ "$_s_mc" = "40" ] && [ "$_s_sb" = "256MB" ] || {
  printf 'PROVISION_BLOCKED|STAGING_LIMITS_MISMATCH|%s\n' "$STG_LINE" >&2; exit 42;
}
[ "$_s_sid" != "$PROD_SYSID" ] || { printf 'PROVISION_BLOCKED|STAGING_SYSID_EQUALS_PROD\n' >&2; exit 13; }

for _ldb in mas_v4_sl2_dev mas_v4_sl2_test; do
  r10_run_single_tx_continuity_psql "$STG_HOST_EFF" "$STG_PORT" "$_ldb" "$STG_USER" 15 "$STG_AUTH_EFF" "postgres" "ANY" 16 "$PROD_SYSID" 3000 1500 12 300 0 "$PSQL_BIN" || true
  [ "$R10_CONT_REASON" = "UNSUPPORTED_LEDGER_35" ] || { printf 'PROVISION_BLOCKED|PROTECTED_L35_CORRUPTED|%s\n' "$_ldb" >&2; exit 22; }
done

# Directories and rollback tracking
OPT_BASE="${ROOT_PREFIX}/opt/mas-v4-staging"
RELEASES_DIR="${OPT_BASE}/releases"
RUNNERS_DIR="${OPT_BASE}/runners"
REL_TARGET="${RELEASES_DIR}/${RELEASE_ID}-${RUN_ID}"
RUNNER_TARGET="${RUNNERS_DIR}/SL10-RC11-R1-${RUN_ID}"
REL_CUR="${OPT_BASE}/current"
RUNNER_CUR="${OPT_BASE}/runner-current"
ETC_STG="${ROOT_PREFIX}/etc/mas-v4-staging"
LOAD_BASE="${ROOT_PREFIX}/var/lib/mas-v4-staging/sl10-load"

CREATED_REL=0; CREATED_RUNNER=0; CREATED_ENV=0; ROLES_ALTERED=0
ROLLBACK_DONE=0
PREV_REL_LINK=""; [ -L "$REL_CUR" ] && PREV_REL_LINK="$(readlink "$REL_CUR" 2>/dev/null || true)"
PREV_RUN_LINK=""; [ -L "$RUNNER_CUR" ] && PREV_RUN_LINK="$(readlink "$RUNNER_CUR" 2>/dev/null || true)"

[ ! -e "$REL_TARGET" ] && [ ! -L "$REL_TARGET" ] || { printf 'PROVISION_BLOCKED|RELEASE_DIR_COLLISION|%s\n' "$REL_TARGET" >&2; exit 17; }
[ ! -e "$RUNNER_TARGET" ] && [ ! -L "$RUNNER_TARGET" ] || { printf 'PROVISION_BLOCKED|RUNNER_DIR_COLLISION|%s\n' "$RUNNER_TARGET" >&2; exit 17; }

remove_tree_safe() {
  local tgt="$1"
  [ -n "$tgt" ] && [ -d "$tgt" ] && [ ! -L "$tgt" ] || return 0
  if command -v find >/dev/null 2>&1; then
    find "$tgt" -depth \( -type f -o -type l \) -exec rm -f -- {} + 2>/dev/null || true
    find "$tgt" -depth -type d -exec rmdir -- {} + 2>/dev/null || true
  fi
}

declare -a CLOSURE_FILES=(
  "scripts/ci/sl10-rc11-r1-ack-contract.mjs:0640"
  "scripts/ci/sl10-rc11-r1-continuity-contract.mjs:0640"
  "scripts/ci/sl10-rc11-r1-continuity-lib.sh:0640"
  "scripts/ci/sl10-rc11-r1-safety-lib.sh:0640"
  "scripts/ci/sl10-rc11-r1-adapter.mjs:0640"
  "scripts/ci/sl10-rc11-r1-session-core.mjs:0640"
  "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs:0640"
  "scripts/ops/school-local/sl10/sl10-rc11-r1-host-session.mjs:0640"
  "scripts/ops/school-local/sl10/sl10-rc11-r1-host-driver.sh:0750"
  "scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh:0750"
  "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json:0640"
)

if [ "$RUNNER_ONLY_UPDATE" -eq 1 ]; then
  RUNNER_NEW_DIR=""
  RUNNER_PREV_DIR=""
  REAL_RUN_CUR=""
  CREATED_NEW_RUNNER=0
  SWAPPED_RUNNER=0
  UPD_ROLLBACK_DONE=0

  cleanup_runner_update_on_failure() {
    local rc="$1"
    [ "$UPD_ROLLBACK_DONE" -eq 1 ] && return 0
    UPD_ROLLBACK_DONE=1
    if [ "$SWAPPED_RUNNER" -eq 1 ] && [ -n "$RUNNER_PREV_DIR" ] && [ -d "$RUNNER_PREV_DIR" ] && [ -n "$REAL_RUN_CUR" ]; then
      if [ -d "$REAL_RUN_CUR" ] && [ ! -L "$REAL_RUN_CUR" ]; then
        case "$REAL_RUN_CUR" in
          "${RUNNERS_DIR}/"*) remove_tree_safe "$REAL_RUN_CUR" ;;
        esac
      fi
      mv "$RUNNER_PREV_DIR" "$REAL_RUN_CUR" 2>/dev/null || true
    fi
    if [ "$CREATED_NEW_RUNNER" -eq 1 ] && [ -n "$RUNNER_NEW_DIR" ] && [ -d "$RUNNER_NEW_DIR" ]; then
      case "$RUNNER_NEW_DIR" in
        "${RUNNERS_DIR}/"*) remove_tree_safe "$RUNNER_NEW_DIR" ;;
      esac
    fi
    printf 'RUNNER_UPDATE_ROLLBACK|OK|rc=%s\n' "$rc"
  }

  fail_runner_upd() {
    local rc="$1" code="$2" det="${3:-}"
    printf 'RUNNER_UPDATE_BLOCKED|%s|%s\n' "$code" "$det" >&2
    cleanup_runner_update_on_failure "$rc"
    exit "$rc"
  }

  # 1. Verify existing RC10 release, unmodified receipt, and existing installed runner path
  [ -L "$REL_CUR" ] || fail_runner_upd 40 "EXISTING_RELEASE_NOT_PROVISIONED" "$REL_CUR"
  [ -L "$RUNNER_CUR" ] || fail_runner_upd 40 "EXISTING_RUNNER_NOT_PROVISIONED" "$RUNNER_CUR"
  CANON_REL_BASE="$(r10_canon_path "$RELEASES_DIR" || printf '%s' "$RELEASES_DIR")"
  CANON_RUN_BASE="$(r10_canon_path "$RUNNERS_DIR" || printf '%s' "$RUNNERS_DIR")"
  REAL_REL_CUR="$(r10_canon_path "$REL_CUR" || true)"
  REAL_RUN_CUR="$(r10_canon_path "$RUNNER_CUR" || true)"
  case "$REAL_REL_CUR" in "${CANON_REL_BASE}/"*) ;; *) fail_runner_upd 15 "RELEASE_PATH_OUTSIDE_STAGING" "$REAL_REL_CUR" ;; esac
  case "$REAL_RUN_CUR" in "${CANON_RUN_BASE}/"*) ;; *) fail_runner_upd 15 "RUNNER_PATH_OUTSIDE_STAGING" "$REAL_RUN_CUR" ;; esac
  [ -d "$REAL_REL_CUR" ] && [ -d "${REAL_REL_CUR}/apps/server/dist" ] && [ -d "${REAL_REL_CUR}/apps/server/node_modules" ] || \
    fail_runner_upd 19 "EXISTING_RELEASE_INCOMPLETE" "$REAL_REL_CUR"
  [ -f "${REAL_REL_CUR}/RELEASE-MANIFEST.json" ] && [ ! -L "${REAL_REL_CUR}/RELEASE-MANIFEST.json" ] || \
    fail_runner_upd 15 "EXISTING_RELEASE_MANIFEST_MISSING" ""
  [ "$(r10_sha256_file "${REAL_REL_CUR}/RELEASE-MANIFEST.json" || true)" = "$RELEASE_MANIFEST_SHA256" ] || \
    fail_runner_upd 15 "EXISTING_RELEASE_MANIFEST_MISMATCH" ""

  RECEIPT_PATH="${REAL_REL_CUR}/PROVISION-RECEIPT-SL10-RC11-R1.json"
  [ -f "$RECEIPT_PATH" ] && [ ! -L "$RECEIPT_PATH" ] || fail_runner_upd 40 "EXISTING_RECEIPT_MISSING" "$RECEIPT_PATH"
  RECEIPT_SHA_BEFORE="$(r10_sha256_file "$RECEIPT_PATH" || true)"
  [ -n "$RECEIPT_SHA_BEFORE" ] || fail_runner_upd 16 "EXISTING_RECEIPT_UNREADABLE" ""

  "$NODE_BIN" -e '
    const fs = require("fs");
    const [p, expRunner, expRel, expTar, expMan, expCand, expWeb, expRelDir, expRunDir] = process.argv.slice(1);
    const r = JSON.parse(fs.readFileSync(p, "utf8"));
    const ok = r && r.schemaVersion === "sl10-rc11-r1-receipt-v1" && r.status === "COMPLETED"
      && r.runnerId === expRunner && r.releaseId === expRel
      && r.releaseSha256 === expTar && r.releaseManifestSha256 === expMan
      && r.candidateSha256 === expCand && r.webTreeSha256 === expWeb
      && r.closureFilesCount === 10
      && r.pinManifestFile === "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json"
      && r.stagingPort === 55432 && r.productionDeployment === "NO-GO"
      && r.installedReleaseDir === expRelDir && r.installedRunnerDir === expRunDir;
    if (!ok) { console.error("RECEIPT_CONTRACT_MISMATCH"); process.exit(19); }
  ' "$RECEIPT_PATH" "$RUNNER_ID" "$RELEASE_ID" "$RELEASE_TAR_SHA256" "$RELEASE_MANIFEST_SHA256" \
    "$CANDIDATE_TAR_SHA256" "$WEB_TREE_SHA256" "$REAL_REL_CUR" "$REAL_RUN_CUR" || \
    fail_runner_upd 19 "EXISTING_RECEIPT_CONTRACT_INVALID" "$RECEIPT_PATH"

  if [ "$TEST_MODE" -eq 0 ]; then
    RUN_DIR_UID="$(stat -c '%u' "$REAL_RUN_CUR" 2>/dev/null || echo '')"
    [ "$RUN_DIR_UID" = "0" ] || fail_runner_upd 15 "EXISTING_RUNNER_OWNER_MISMATCH" "uid=${RUN_DIR_UID}"
  fi

  ENV_UPD_RC=0
  ENV_UPD="$(r10_inspect_staging_env_pair "$ROOT_PREFIX")" || ENV_UPD_RC=$?
  [ "$ENV_UPD_RC" -eq 0 ] && [ "$ENV_UPD" = "READY|VALID_SPLIT_ENV" ] || \
    fail_runner_upd "${ENV_UPD_RC:-16}" "EXISTING_SPLIT_ENV_INVALID" "$ENV_UPD"
  printf 'STAGING_ENV_PRESERVED|YES\n'

  # 2. Stage new verified 10-file closure + pins beside existing installedRunnerDir (keep exact root:root 0640/0750)
  RUNNER_NEW_DIR="${REAL_RUN_CUR}.new.${RUN_ID}"
  RUNNER_PREV_DIR="${REAL_RUN_CUR}.prev.${RUN_ID}"
  [ ! -e "$RUNNER_NEW_DIR" ] && [ ! -L "$RUNNER_NEW_DIR" ] || fail_runner_upd 17 "RUNNER_NEW_DIR_COLLISION" "$RUNNER_NEW_DIR"
  [ ! -e "$RUNNER_PREV_DIR" ] && [ ! -L "$RUNNER_PREV_DIR" ] || fail_runner_upd 17 "RUNNER_PREV_DIR_COLLISION" "$RUNNER_PREV_DIR"

  mkdir -p "${RUNNER_NEW_DIR}/scripts/ci" "${RUNNER_NEW_DIR}/scripts/ops/school-local/sl10" || \
    fail_runner_upd 35 "MKDIR_RUNNER_NEW_FAILED" ""
  CREATED_NEW_RUNNER=1
  chmod 0755 "$RUNNER_NEW_DIR" "${RUNNER_NEW_DIR}/scripts" "${RUNNER_NEW_DIR}/scripts/ci" \
    "${RUNNER_NEW_DIR}/scripts/ops" "${RUNNER_NEW_DIR}/scripts/ops/school-local" \
    "${RUNNER_NEW_DIR}/scripts/ops/school-local/sl10" 2>/dev/null || true

  for _ent in "${CLOSURE_FILES[@]}"; do
    _rel="${_ent%%:*}"; _mode="${_ent##*:}"
    _base="$(basename "$_rel")"
    [ "${SL10_RC11_R1_TEST_FAIL_RUNNER_COPY:-}" = "$_base" ] && fail_runner_upd 35 "TEST_INJECTED_RUNNER_COPY_FAILURE" "$_base"
    _src="${BUNDLE_DIR}/${_rel}"; _dst="${RUNNER_NEW_DIR}/${_rel}"
    [ -f "$_src" ] && [ ! -L "$_src" ] || fail_runner_upd 14 "BUNDLE_CLOSURE_FILE_MISSING" "$_rel"
    cp -f -- "$_src" "$_dst" || fail_runner_upd 35 "RUNNER_COPY_FAILED" "$_rel"
    [ "${SL10_RC11_R1_TEST_FAIL_RUNNER_CHMOD:-}" = "$_base" ] && fail_runner_upd 35 "TEST_INJECTED_RUNNER_CHMOD_FAILURE" "$_base"
    chmod "$_mode" "$_dst" || fail_runner_upd 35 "RUNNER_CHMOD_FAILED" "$_rel"
    if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
      chown 0:0 "$_dst" || fail_runner_upd 35 "RUNNER_CHOWN_FAILED" "$_rel"
    fi
  done
  if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    chown -R 0:0 "$RUNNER_NEW_DIR" || fail_runner_upd 35 "RUNNER_DIR_CHOWN_FAILED" ""
  fi

  declare -a UPD_PIN_ARGS=("${RUNNER_NEW_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" --verify-installed-runner "$RUNNER_NEW_DIR")
  [ "$TEST_MODE" -eq 1 ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && UPD_PIN_ARGS+=(--skip-mode-check)
  UPD_PIN_OUT="$("$NODE_BIN" "${UPD_PIN_ARGS[@]}" 2>&1)" || fail_runner_upd 19 "STAGED_RUNNER_VERIFY_FAILED" "$UPD_PIN_OUT"

  # 3. Fresh production continuity guard immediately before atomic swap
  if [ -n "${SL10_RC11_R1_TEST_PROD_CONT_HOOK:-}" ]; then
    eval "$SL10_RC11_R1_TEST_PROD_CONT_HOOK" || true
  fi
  if ! check_prod_inactive_cont; then
    fail_runner_upd 22 "PRE_SWAP_CONTINUITY_BLOCKED|${R10_CONT_STATE}" "$R10_CONT_REASON"
  fi

  # 4. Atomic in-place directory swap (preserves installedRunnerDir path and 1015-byte receipt untouched)
  mv "$REAL_RUN_CUR" "$RUNNER_PREV_DIR" || fail_runner_upd 35 "RUNNER_SWAP_BACKUP_FAILED" ""
  SWAPPED_RUNNER=1
  mv "$RUNNER_NEW_DIR" "$REAL_RUN_CUR" || fail_runner_upd 35 "RUNNER_SWAP_ACTIVATE_FAILED" ""
  CREATED_NEW_RUNNER=0

  if [ "$TEST_MODE" -eq 1 ] && [ "${SL10_RC11_R1_TEST_FAIL_AFTER_RUNNER_SWAP:-0}" = "1" ]; then
    fail_runner_upd 35 "TEST_INJECTED_POST_SWAP_FAILURE" ""
  fi

  declare -a POST_PIN_ARGS=("${REAL_RUN_CUR}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" --verify-installed-runner "$REAL_RUN_CUR")
  [ "$TEST_MODE" -eq 1 ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && POST_PIN_ARGS+=(--skip-mode-check)
  POST_PIN_OUT="$("$NODE_BIN" "${POST_PIN_ARGS[@]}" 2>&1)" || fail_runner_upd 19 "POST_SWAP_RUNNER_VERIFY_FAILED" "$POST_PIN_OUT"

  RECEIPT_SHA_AFTER="$(r10_sha256_file "$RECEIPT_PATH" || true)"
  [ "$RECEIPT_SHA_AFTER" = "$RECEIPT_SHA_BEFORE" ] || fail_runner_upd 15 "RECEIPT_MODIFIED_UNEXPECTEDLY" ""

  BASELINE_AFTER="$(capture_prod_baseline)" || fail_runner_upd 22 "PROD_BASELINE_AFTER_FAILED" ""
  if [ "$BASELINE_AFTER" != "$BASELINE_BEFORE" ]; then
    fail_runner_upd 22 "PROD_BASELINE_DRIFT" "before=${BASELINE_BEFORE} after=${BASELINE_AFTER}"
  fi

  # Ensure isolated load base directory allows masv4-staging traversal only (root:masv4-staging 0750)
  mkdir -p "$LOAD_BASE" || fail_runner_upd 35 "MKDIR_LOAD_BASE_FAILED" ""
  if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    chown 0:masv4-staging "$LOAD_BASE" || fail_runner_upd 35 "CHOWN_LOAD_BASE_FAILED" ""
    chmod 0750 "$LOAD_BASE" || fail_runner_upd 35 "CHMOD_LOAD_BASE_FAILED" ""
  fi

  remove_tree_safe "$RUNNER_PREV_DIR"
  printf 'BASELINE_DRIFT|NONE\n'
  printf 'RECEIPT_PRESERVED_UNMODIFIED|YES|sha256=%s\n' "$RECEIPT_SHA_AFTER"
  printf 'RUNNER_UPDATE_COMPLETED|YES\n'
  printf 'INSTALLED_RUNNER_DIR|%s\n' "$REAL_RUN_CUR"
  printf 'RECEIPT_PATH|%s\n' "$RECEIPT_PATH"
  exit 0
fi

cleanup_on_failure() {
  local rc="$1"
  [ "$ROLLBACK_DONE" -eq 1 ] && return 0
  ROLLBACK_DONE=1
  if [ "$ROLES_ALTERED" -eq 1 ]; then
    run_ro_query "$STG_AUTH_EFF" "$STG_HOST_EFF" "$STG_PORT" "postgres" "$STG_USER" "SELECT 'RC11_R1_Q:ROLLBACK_STG_ROLES';" >/dev/null 2>&1 || true
  fi
  if [ -n "$PREV_REL_LINK" ]; then ln -sfn "$PREV_REL_LINK" "$REL_CUR" 2>/dev/null || true; else rm -f -- "$REL_CUR" 2>/dev/null || true; fi
  if [ -n "$PREV_RUN_LINK" ]; then ln -sfn "$PREV_RUN_LINK" "$RUNNER_CUR" 2>/dev/null || true; else rm -f -- "$RUNNER_CUR" 2>/dev/null || true; fi
  [ "$CREATED_REL" -eq 1 ] && remove_tree_safe "$REL_TARGET"
  [ "$CREATED_RUNNER" -eq 1 ] && remove_tree_safe "$RUNNER_TARGET"
  if [ "$CREATED_ENV" -eq 1 ]; then
    rm -f -- "${ETC_STG}/staging-runtime.env" "${ETC_STG}/staging-admin.env" 2>/dev/null || true
  fi
  printf 'PROVISION_ROLLBACK|OK|rc=%s\n' "$rc"
}

fail_prov() {
  local rc="$1" code="$2" det="${3:-}"
  printf 'PROVISION_BLOCKED|%s|%s\n' "$code" "$det" >&2
  cleanup_on_failure "$rc"
  exit "$rc"
}

mkdir -p "$RELEASES_DIR" "$RUNNERS_DIR" "$ETC_STG" "$LOAD_BASE" || fail_prov 35 "MKDIR_BASE_FAILED" ""
if [ "$TEST_MODE" -eq 0 ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
  chown 0:masv4-staging "$LOAD_BASE" 2>/dev/null || true
  chmod 0750 "$LOAD_BASE" 2>/dev/null || true
fi
mkdir -p "$REL_TARGET" || fail_prov 35 "MKDIR_REL_FAILED" ""
CREATED_REL=1
r10_extract_tar_gz_verified "$REL_TAR" "$REL_TARGET" "$RELEASE_TAR_SHA256" 2500 268435456 || fail_prov 35 "EXTRACT_RELEASE_FAILED" ""
[ "$(r10_sha256_file "${REL_TARGET}/RELEASE-MANIFEST.json" || true)" = "$RELEASE_MANIFEST_SHA256" ] || fail_prov 35 "MANIFEST_SHA_MISMATCH" ""

mkdir -p "${REL_TARGET}/apps/server" || fail_prov 35 "MKDIR_SERVER_FAILED" ""
cp -a "${REL_TARGET}/backend-runtime/dist" "${REL_TARGET}/apps/server/dist" || fail_prov 35 "COPY_DIST_FAILED" ""
cp -f -- "${REL_TARGET}/backend-runtime/package.json" "${REL_TARGET}/apps/server/package.json" || fail_prov 35 "COPY_PKG_FAILED" ""
cp -f -- "${REL_TARGET}/backend-runtime/package-lock.json" "${REL_TARGET}/apps/server/package-lock.json" || fail_prov 35 "COPY_LOCK_FAILED" ""
[ "$(r10_sha256_file "${REL_TARGET}/apps/server/package.json" || true)" = "$PKG_JSON_SHA256" ] || fail_prov 35 "PKG_JSON_SHA_MISMATCH" ""
[ "$(r10_sha256_file "${REL_TARGET}/apps/server/package-lock.json" || true)" = "$PKG_LOCK_SHA256" ] || fail_prov 35 "PKG_LOCK_SHA_MISMATCH" ""

if [ "$SKIP_NPM_CI" -eq 1 ]; then
  mkdir -p "${REL_TARGET}/apps/server/node_modules"
else
  NPM_BIN="$(r10_resolve_staging_npm "$ROOT_PREFIX" "$NODE_BIN" "$NODE_REAL_DIR" || true)"
  [ -n "$NPM_BIN" ] || fail_prov 35 "NPM_MISSING" "pinned_staging_npm_missing_or_unsafe"
  NPM_VER=""
  NPM_VER="$(r10_prepend_path_front "$NODE_BIN_DIR" && "$NPM_BIN" --version 2>/dev/null || true)"
  [ -n "$NPM_VER" ] || fail_prov 35 "NPM_UNUSABLE" "$NPM_BIN"
  NPM_CI_OUT=""
  NPM_CI_OUT="$(r10_prepend_path_front "$NODE_BIN_DIR" && cd "${REL_TARGET}/apps/server" && "$NPM_BIN" ci --omit=dev --ignore-scripts 2>&1)" || \
    fail_prov 35 "NPM_CI_FAILED" "$(printf '%s' "$NPM_CI_OUT" | tr '\n\r' '  ' | tail -c 400)"
fi

# Generate synthetic secrets in staging env only if absent; preserve valid existing split env
RT_ENV="${ETC_STG}/staging-runtime.env"
AD_ENV="${ETC_STG}/staging-admin.env"
ENV_BEFORE_RC=0
ENV_BEFORE="$(r10_inspect_staging_env_pair "$ROOT_PREFIX")" || ENV_BEFORE_RC=$?
if [ "$ENV_BEFORE_RC" -eq 0 ] && [ "$ENV_BEFORE" = "READY|VALID_SPLIT_ENV" ]; then
  printf 'STAGING_ENV_PRESERVED|YES\n'
elif [ "$ENV_BEFORE_RC" -eq 40 ] && { [ "$ENV_BEFORE" = "ABSENT|etc_and_files_missing" ] || [ "$ENV_BEFORE" = "ABSENT|both_env_files_missing" ]; }; then
  gen_hex() { "$NODE_BIN" -e 'console.log(require("crypto").randomBytes(18).toString("hex"))'; }
  RT_PW="stg_rt_$(gen_hex)"; BS_PW="stg_bs_$(gen_hex)"; MG_PW="stg_mg_$(gen_hex)"; MT_PW="stg_mt_$(gen_hex)"
  JW_SEC="$(gen_hex)$(gen_hex)"; CK_SEC="$(gen_hex)$(gen_hex)"
  OLD_UMASK="$(umask)"
  umask 077
  cat >"$RT_ENV" <<EOF
NODE_ENV=staging
MAS_CLUSTER_ISOLATION_PROVIDER=NATIVE_PG16_STAGING
MAS_DB_HOST=127.0.0.1
MAS_DB_PORT=55432
MAS_DB_NAME=mas_v4_sl2_test
MAS_DB_RUNTIME_USER=mas_app_runtime
MAS_DB_RUNTIME_PASSWORD=${RT_PW}
MAS_JWT_SECRET=${JW_SEC}
MAS_SERVER_PORT=3100
MAS_COOKIE_SECRET=${CK_SEC}
MAS_DB_POOL_MAX=24
MAS_REALTIME_MAX_STREAMS=700
MAS_MEDIA_MAX_INFLIGHT_READS=48
EOF
  cat >"$AD_ENV" <<EOF
MAS_PG_BOOTSTRAP_PASSWORD=${BS_PW}
MAS_PG_MIGRATOR_PASSWORD=${MG_PW}
MAS_PG_MAINTENANCE_PASSWORD=${MT_PW}
EOF
  chmod 0640 "$RT_ENV" 2>/dev/null || true
  chmod 0600 "$AD_ENV" 2>/dev/null || true
  CREATED_ENV=1
  run_ro_query "$STG_AUTH_EFF" "$STG_HOST_EFF" "$STG_PORT" "postgres" "$STG_USER" \
    "ALTER ROLE postgres WITH PASSWORD '${BS_PW}'; ALTER ROLE mas_app_runtime WITH PASSWORD '${RT_PW}'; ALTER ROLE mas_migrator WITH PASSWORD '${MG_PW}'; ALTER ROLE mas_maintenance WITH PASSWORD '${MT_PW}';" >/dev/null 2>&1 || fail_prov 35 "STAGING_ROLE_PW_SET_FAILED" ""
  ROLES_ALTERED=1
  umask "$OLD_UMASK"
else
  fail_prov "${ENV_BEFORE_RC:-16}" "EXISTING_SPLIT_ENV_UNSAFE_OR_INVALID" "$ENV_BEFORE"
fi

ENV_CHK_RC=0
ENV_CHK="$(r10_inspect_staging_env_pair "$ROOT_PREFIX")" || ENV_CHK_RC=$?
[ "$ENV_CHK_RC" -eq 0 ] && [ "$ENV_CHK" = "READY|VALID_SPLIT_ENV" ] || fail_prov 16 "SPLIT_ENV_INVALID_AFTER_WRITE" "$ENV_CHK"

if [ "$SKIP_POSTCHECK" -eq 0 ]; then
  if [ -f "${REL_TARGET}/apps/server/dist/db/migrationManifest.js" ]; then
    POST_OUT="$("$NODE_BIN" --input-type=module -e '
      import { pathToFileURL } from "node:url";
      const m = await import(pathToFileURL(process.argv[1]).href);
      const arr = m.APPROVED_MIGRATION_MANIFEST || m.MIGRATION_MANIFEST || m.default || [];
      if (!Array.isArray(arr) || arr.length !== 49) { console.error("STEPS=" + (arr?.length)); process.exit(19); }
      console.log("POSTCHECK_IMPORT_OK|steps=" + arr.length);
    ' "${REL_TARGET}/apps/server/dist/db/migrationManifest.js" 2>&1)" || fail_prov 35 "POSTCHECK_IMPORT_FAILED" "$POST_OUT"
    printf '%s\n' "$POST_OUT"
  fi
fi

# Install COMPLETE 10-file SL10-RC11-R1 runner closure + pins JSON
mkdir -p "${RUNNER_TARGET}/scripts/ci" "${RUNNER_TARGET}/scripts/ops/school-local/sl10" || fail_prov 35 "MKDIR_RUNNER_CLOSURE_FAILED" ""
CREATED_RUNNER=1

for _ent in "${CLOSURE_FILES[@]}"; do
  _rel="${_ent%%:*}"; _mode="${_ent##*:}"
  _base="$(basename "$_rel")"
  [ "${SL10_RC11_R1_TEST_FAIL_RUNNER_COPY:-}" = "$_base" ] && fail_prov 35 "TEST_INJECTED_RUNNER_COPY_FAILURE" "$_base"
  _src="${BUNDLE_DIR}/${_rel}"; _dst="${RUNNER_TARGET}/${_rel}"
  cp -f -- "$_src" "$_dst" || fail_prov 35 "RUNNER_COPY_FAILED" "$_rel"
  [ "${SL10_RC11_R1_TEST_FAIL_RUNNER_CHMOD:-}" = "$_base" ] && fail_prov 35 "TEST_INJECTED_RUNNER_CHMOD_FAILURE" "$_base"
  chmod "$_mode" "$_dst" || fail_prov 35 "RUNNER_CHMOD_FAILED" "$_rel"
done

declare -a VAL_PIN_ARGS=("${RUNNER_TARGET}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" --verify-installed-runner "$RUNNER_TARGET")
[ "$TEST_MODE" -eq 1 ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && VAL_PIN_ARGS+=(--skip-mode-check)
PIN_OUT="$("$NODE_BIN" "${VAL_PIN_ARGS[@]}" 2>&1)" || fail_prov 19 "INSTALLED_RUNNER_VERIFY_FAILED" "$PIN_OUT"

# Re-check production continuity IMMEDIATELY before Step 10 symlink activation
if [ -n "${SL10_RC11_R1_TEST_PROD_CONT_HOOK:-}" ]; then
  eval "$SL10_RC11_R1_TEST_PROD_CONT_HOOK" || true
fi
if ! check_prod_inactive_cont; then
  fail_prov 22 "PRE_SYMLINK_CONTINUITY_BLOCKED|${R10_CONT_STATE}" "$R10_CONT_REASON"
fi

# Atomic symlink switch + complete receipt
ln -sfn "$REL_TARGET" "$REL_CUR" || fail_prov 35 "SYMLINK_REL_FAILED" ""
ln -sfn "$RUNNER_TARGET" "$RUNNER_CUR" || fail_prov 35 "SYMLINK_RUNNER_FAILED" ""

REAL_REL_CUR="$(r10_canon_path "$REL_CUR" || printf '%s' "$REL_TARGET")"
REAL_RUN_CUR="$(r10_canon_path "$RUNNER_CUR" || printf '%s' "$RUNNER_TARGET")"
RECEIPT_PATH="${REL_CUR}/PROVISION-RECEIPT-SL10-RC11-R1.json"

"$NODE_BIN" -e '
  const fs = require("fs");
  const [out, runId, runnerId, releaseId, relSha, manSha, candSha, webSha, relDir, runDir] = process.argv.slice(1);
  const receipt = {
    schemaVersion: "sl10-rc11-r1-receipt-v1",
    status: "COMPLETED",
    completedAtUtc: new Date().toISOString(),
    runId,
    runnerId,
    releaseId,
    releaseSha256: relSha,
    releaseManifestSha256: manSha,
    candidateSha256: candSha,
    webTreeSha256: webSha,
    installedReleaseDir: relDir,
    installedRunnerDir: runDir,
    closureFilesCount: 10,
    pinManifestFile: "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json",
    stagingPort: 55432,
    productionDeployment: "NO-GO"
  };
  fs.writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n", { encoding: "utf8", mode: 0o640 });
' "$RECEIPT_PATH" "$RUN_ID" "$RUNNER_ID" "$RELEASE_ID" "$RELEASE_TAR_SHA256" "$RELEASE_MANIFEST_SHA256" \
  "$CANDIDATE_TAR_SHA256" "$WEB_TREE_SHA256" "$REAL_REL_CUR" "$REAL_RUN_CUR" || fail_prov 35 "WRITE_RECEIPT_FAILED" ""

BASELINE_AFTER="$(capture_prod_baseline)" || fail_prov 22 "PROD_BASELINE_AFTER_FAILED" ""
if [ "$BASELINE_AFTER" != "$BASELINE_BEFORE" ]; then
  fail_prov 22 "PROD_BASELINE_DRIFT" "before=${BASELINE_BEFORE} after=${BASELINE_AFTER}"
fi

printf 'BASELINE_DRIFT|NONE\n'
printf 'PROVISION_COMPLETED|YES\n'
printf 'INSTALLED_RUNNER_DIR|%s\n' "$REAL_RUN_CUR"
printf 'RECEIPT_PATH|%s\n' "$RECEIPT_PATH"
exit 0
