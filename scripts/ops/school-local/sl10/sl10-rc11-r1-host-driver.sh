#!/usr/bin/env bash
# ==============================================================================
# KUSUMA ASSESSMENT - SL10-RC11-R1 Host Operational Driver
# Bound strictly to MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.
# Closes F02 (zero synthetic VERIFIED_INACTIVE_L42; fresh bound DB continuity),
# F03 (10 supervision gates: receipt, closure, pre-workspace/pre-launch/watchdog
# continuity, systemd-run/slice cgroup verification, parent watchdog liveness &
# staleness supervision, verified 0-descendant teardown, 2-phase DB cleanup),
# and F04 (strict mandatory identities & telemetry).
# Pure ASCII, LF-only, ZERO mktemp, ZERO rm -rf.
# ==============================================================================
set -u
export LC_ALL=C

DRIVER_VERSION="5.0.0-sl10-rc11-r1"
RUNNER_ID="MAS-V4-SL10-RC11-R1-1000U-7200S"
RELEASE_ID="MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH"
RELEASE_TAR_SHA256="520a85aff2f8f00dd4bb5f939563c9582cb0ff6357b96e7b997d77ed117d193d"
RELEASE_MANIFEST_SHA256="adb3604b97a33f28df1f4ca166839b43435813c0d9af40744312b72ff4316f8a"
CANDIDATE_TAR_SHA256="25a7f89ee863a38d3204c6f60a67b508032b81523837f3213dedc970ae528d3b"
DIST_TREE_SHA256="6ef2f461a41142a6809fa8d96f948d2e5837fcecc2623582543652c4f8acf245"
WEB_TREE_SHA256="88e7ef6951bc9d266e4b159e70e789c0d11d719ed1d2f6913630fb6b1b09fadb"
WEB_ENTRY_BUNDLE="index-1GX15142.js"
WEB_SW_VERSION="rc11-46cdfbed7512cff5"
EXPECTED_HOSTNAME="cbtmlati"
PROBE_PATH="/usr/local/libexec/mas-v4-sl2e-cluster-probe"
EXPECTED_PROBE_SHA256="c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c"

STAGING_OPT_CUR="/opt/mas-v4-staging/current"
STAGING_RUNNER_CUR="/opt/mas-v4-staging/runner-current"
STAGING_LOAD_BASE="/var/lib/mas-v4-staging/sl10-load"
RUNNER_SLICE="mas-v4-staging-runner.slice"
PG_SLICE="mas-v4-staging-pg16.slice"

R10_PROBE_EXEC_OK="NO"
R10_PROBE_EXEC_DETAIL="NOT_EXECUTED"
R10_PROBE_TELEM_OK="NO"
R10_PROBE_TELEM_DETAIL="UNVERIFIED"
R10_PROBE_SYSID=""
R10_PROBE_PID=""
R10_PROBE_VER=""

emit_kv() { printf '%s|%s\n' "$1" "$2"; }

verify_installed_probe() {
  local pf="${1:-$PROBE_PATH}" exp="${2:-$EXPECTED_PROBE_SHA256}" enf="${3:-1}" um puid pmode act
  [ -e "$pf" ] || { printf 'PROBE_MISSING|%s\n' "$pf"; return 10; }
  [ ! -L "$pf" ] && [ -f "$pf" ] || { printf 'PROBE_NOT_REGULAR|%s\n' "$pf"; return 11; }
  if [ "$enf" = "1" ] && command -v stat >/dev/null 2>&1; then
    um="$(stat -c '%u:%a' "$pf" 2>/dev/null || true)"; puid="${um%%:*}"; pmode="${um##*:}"
    [ "$puid" = "0" ] || { printf 'PROBE_NOT_ROOT_OWNED|uid=%s\n' "$puid"; return 12; }
    [ $(( (8#${pmode: -2:1}&2)|(8#${pmode: -1:1}&2) )) -eq 0 ] || { printf 'PROBE_WRITABLE_MODE|mode=%s\n' "$pmode"; return 12; }
  fi
  act="$(r10_sha256_file "$pf" || true)"
  [ "$act" = "$exp" ] || { printf 'PROBE_HASH_MISMATCH|expected=%s|actual=%s\n' "$exp" "$act"; return 13; }
  printf 'PROBE_HASH_OK|%s\n' "$act"
}

resolve_node24_path() {
  local info nb nv _nr; info="$(r10_resolve_staging_node24 "${1-}" || true)"; [ -n "$info" ] || return 1
  IFS='|' read -r nb nv _nr <<<"$info"; [ -n "$nb" ] && [ -n "$nv" ] || return 1; printf '%s|%s' "$nb" "$nv"
}

r10_validate_probe_telemetry_json() {
  local raw="$1" nb="$2" H="$3" F="${4:-}" M="${5:-300}" res="" rc=0
  [ -n "$raw" ] && [ -n "${raw//[[:space:]]/}" ] || { printf 'EMPTY_OUTPUT'; return 13; }
  [ -n "$nb" ] && [ -x "$nb" ] || { printf 'NODE24_UNAVAILABLE'; return 13; }
  res="$("$nb" -e '
const raw=require("fs").readFileSync(0,"utf8"),[H,F,M]=process.argv.slice(1),mx=(+M||300)*1000,fail=m=>{console.log(m);process.exit(13)},T=m=>{throw Error(m)};
function P(s){let i=0,n=s.length;const w=()=>{while(i<n&&" \t\r\n".includes(s[i]))i++},st=()=>{const a=i;if(s[i++]!=="\"")T("STR");while(i<n){const c=s[i++];if(c==="\\"){if(i>=n)T("ESC");i++}else if(c==="\"")return JSON.parse(s.slice(a,i))}T("UNTERM")},v=()=>{w();if(i>=n)T("EOF");const c=s[i];if(c==="{"){i++;w();const o=Object.create(null),u=new Set();if(s[i]==="}"){i++;return o}for(;;){w();const k=st();if(u.has(k))T("DUPLICATE_KEY:"+k);u.add(k);w();if(s[i++]!==":")T("COLON");o[k]=v();w();if(s[i]==="}"){i++;return o}if(s[i++]!==",")T("COMMA")}}if(c==="["){i++;w();const a=[];if(s[i]==="]"){i++;return a}for(;;){a.push(v());w();if(s[i]==="]"){i++;return a}if(s[i++]!==",")T("COMMA")}}if(c==="\"")return st();if(s.startsWith("true",i)){i+=4;return true}if(s.startsWith("false",i)){i+=5;return false}if(s.startsWith("null",i)){i+=4;return null}const m=/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));if(!m)T("TOK");i+=m[0].length;const x=+m[0];if(!Number.isFinite(x))T("NAN");return x};const r=v();w();if(i!==n)T("TRAILING");return r}
let d;try{d=P(raw)}catch(e){fail("MALFORMED_OR_DUPLICATE|"+(e?.message||e))}
if(!d||typeof d!=="object"||Array.isArray(d))fail("ROOT_NOT_OBJECT");
const has=Object.hasOwn,I=Number.isInteger,D="/var/lib/postgresql/16/mas_v4_staging",eq={provider:"NATIVE_PG16_STAGING",hostname:H,clusterName:"16/mas_v4_staging",serviceUnit:"postgresql@16-mas_v4_staging.service",serviceActive:true,serviceUser:"postgres",canonicalDataDir:D,liveDataDirectory:D,dataDirOwner:"postgres:postgres",dataDirMode:"0700",liveListenAddresses:"127.0.0.1",livePort:55432,probeViaUnixSocket:true,probeInetServerPort:null,rootIdentityFile:"/etc/mas-v4-staging/cluster-identity.json",rootIdentityOwner:"root:root",stagingOwner:"masv4-staging",forbidOfficialSchoolData:true};
for(const k of[...Object.keys(eq),..."osId osVersionId arch pgBinaryPath pgBinaryVersion serviceUid postmasterPid postmasterCmdline liveSystemIdentifier actualListeners clusterSystemIdentifier rootIdentityMode rootIdentityClusterSysId activeSessions childProcesses".split(" ")])if(!has(d,k))fail("MISSING_FIELD|"+k);
for(const[k,v]of Object.entries(eq))if(d[k]!==v)fail("INVALID_"+k+"|"+d[k]);
const sys=d.liveSystemIdentifier,pid=d.postmasterPid;
if(!d.osId||!d.osVersionId||!d.arch||typeof d.pgBinaryPath!=="string"||!d.pgBinaryPath.startsWith("/")||!/^16\.\d+$/.test(String(d.pgBinaryVersion)))fail("RUNTIME_META_INVALID");
if(!I(d.serviceUid)||d.serviceUid<0||!I(pid)||pid<=1||typeof d.postmasterCmdline!=="string"||!d.postmasterCmdline)fail("PROC_META_INVALID");
for(const k of"liveSystemIdentifier clusterSystemIdentifier rootIdentityClusterSysId".split(" "))if(!/^\d{10,25}$/.test(String(d[k])))fail("SYSID_INVALID|"+k);
if(sys!==d.clusterSystemIdentifier||sys!==d.rootIdentityClusterSysId)fail("CONTRADICTORY_SYSID");
if(F&&sys===F)fail("STAGING_CLUSTER_IS_PRODUCTION|"+sys);
if(!["0644","0640","0600"].includes(d.rootIdentityMode))fail("BAD_ID_MODE");
if(!Array.isArray(d.actualListeners)||!d.actualListeners.length)fail("EMPTY_LISTENERS");
let h=0;for(const l of d.actualListeners){if(!l||typeof l!=="object"||(l.localAddress!=="127.0.0.1"&&l.localAddress!=="::1")||l.port!==55432||typeof l.process!=="string"||!l.process||(l.pid!==null&&(!I(l.pid)||l.pid!==pid)))fail("BAD_LISTENER");if(l.localAddress==="127.0.0.1")h=1}
if(!h)fail("MISSING_127_LISTENER");
if(!Array.isArray(d.activeSessions)||d.activeSessions.some(s=>!s||typeof s!=="object"||s.datname==="mas_v4_prod"))fail("BAD_SESSIONS");
if(!Array.isArray(d.childProcesses)||d.childProcesses.some(c=>!c||typeof c!=="object"||!I(c.pid)||c.pid<=1||c.ppid!==pid||!I(c.uid)))fail("BAD_CHILDREN");
for(const t of"collectedAtUtc generatedAtUtc timestampUtc checkedAtUtc".split(" "))if(has(d,t)){if(typeof d[t]!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(d[t]))fail("BAD_TS");const ms=Date.parse(d[t]);if(!Number.isFinite(ms)||Math.abs(Date.now()-ms)>mx)fail("STALE_TELEMETRY")}
console.log(`PROBE_TELEMETRY_OK|sysid=${sys}|port=${d.livePort}|pid=${pid}|pgver=${d.pgBinaryVersion}`)
' "$H" "$F" "$M" <<<"$raw")" || rc=$?
  printf '%s' "$res"
  return "$rc"
}

r10_exec_and_validate_probe() {
  local pfx="$1" nb="$2" eh="$3" fs="${4:-}" can=0 isudo=0 raw="" rc=0 sec="${SL10_PROBE_TIMEOUT_SEC:-}" vr="" vrc=0
  local -a rn=() tw=()
  R10_PROBE_EXEC_OK=NO; R10_PROBE_EXEC_DETAIL=NOT_EXECUTED; R10_PROBE_TELEM_OK=NO; R10_PROBE_TELEM_DETAIL=UNVERIFIED
  R10_PROBE_SYSID=""; R10_PROBE_PID=""; R10_PROBE_VER=""
  if r10_is_test "$pfx" && [ -n "${SL10_RC11_R1_TEST_PROBE_EXEC_CMD:-}" ]; then rn=(bash -c "$SL10_RC11_R1_TEST_PROBE_EXEC_CMD"); can=1
  elif [ -z "$pfx" ] && [ "$(r10_uid)" = "0" ]; then rn=("$PROBE_PATH"); can=1
  elif [ -z "$pfx" ] && command -v sudo >/dev/null 2>&1; then
    if sudo -n -l "$PROBE_PATH" </dev/null >/dev/null 2>&1; then rn=(sudo -n "$PROBE_PATH"); can=1
    elif [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ] && { [ -t 0 ] || [ -n "${SSH_TTY:-}" ]; }; then rn=(sudo "$PROBE_PATH"); can=1; isudo=1; fi
  fi
  [ "$can" -eq 1 ] || { R10_PROBE_EXEC_DETAIL=NOT_EXECUTED_INTERACTIVE_SUDO_REQUIRED; R10_PROBE_TELEM_DETAIL=NOT_EXECUTED; return 13; }
  [ -n "$sec" ] || sec=$([ "$isudo" -eq 1 ] && echo 30 || echo 10)
  command -v timeout >/dev/null 2>&1 && tw=(timeout -k 2 "$sec")
  [ "$isudo" -eq 1 ] && { raw="$("${tw[@]}" "${rn[@]}")" || rc=$?; } || { raw="$("${tw[@]}" "${rn[@]}" </dev/null 2>/dev/null)" || rc=$?; }
  [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ] && { R10_PROBE_EXEC_DETAIL="TIMEOUT_${rc}"; R10_PROBE_TELEM_DETAIL=TIMEOUT; return 13; }
  [ "$rc" -eq 0 ] || { R10_PROBE_EXEC_DETAIL="NONZERO_EXIT_${rc}"; R10_PROBE_TELEM_DETAIL="EXEC_FAILED_EXIT_${rc}"; return 13; }
  [ -n "${raw//[[:space:]]/}" ] || { R10_PROBE_EXEC_DETAIL=EMPTY_STDOUT; R10_PROBE_TELEM_DETAIL=EMPTY_OUTPUT; return 13; }
  R10_PROBE_EXEC_OK=YES; R10_PROBE_EXEC_DETAIL=EXIT_0
  vr="$(r10_validate_probe_telemetry_json "$raw" "$nb" "$eh" "$fs" "${SL10_PROBE_MAX_STALE_SEC:-300}")" || vrc=$?
  [ "$vrc" -eq 0 ] && [[ "$vr" = PROBE_TELEMETRY_OK\|* ]] || { R10_PROBE_TELEM_DETAIL="${vr:-TELEMETRY_VALIDATION_FAILED}"; return 13; }
  local _t ts tp tpd tv; IFS='|' read -r _t ts tp tpd tv <<<"$vr"
  R10_PROBE_TELEM_OK=YES; R10_PROBE_TELEM_DETAIL="VALID_COMPLETE|${ts}|${tp}|${tpd}|${tv}"
  R10_PROBE_SYSID="${ts#sysid=}"; R10_PROBE_PID="${tpd#pid=}"; R10_PROBE_VER="${tv#pgver=}"
}

r10_ro_psql_single_val() {
  local h="$1" pt="$2" db="$3" u="$4" a="$5" po="$6" pb="$7" body="$8" sql out="" rc=0 sec=10 isudo=0
  command -v "$pb" >/dev/null 2>&1 || return 22
  sql=$(printf '\\set ON_ERROR_STOP 1\nBEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET LOCAL statement_timeout='\''3000ms'\'';\nSET LOCAL lock_timeout='\''1500ms'\'';\n%s\nCOMMIT;\n' "$body")
  local -a tw=() cmd=(env PGCONNECT_TIMEOUT=4 "$pb" -w -X -q --no-psqlrc -t -A -F '|' -h "$h" -p "$pt" -d "$db" -U "$u")
  if [ "$a" = "unix_peer" ] || [ "$a" = "sudo_unix_peer" ]; then
    local cu cid; cu="$(id -un 2>/dev/null || echo x)"; cid="$(r10_uid 1)"
    if [ "$cu" = "$po" ]; then :
    elif [ "$cid" = "0" ] && command -v runuser >/dev/null 2>&1; then cmd=(runuser -u "$po" -- "${cmd[@]}")
    elif [ "$cid" = "0" ]; then cmd=(su -s /bin/sh "$po" -c "$(printf '%q ' "${cmd[@]}")")
    elif [ "$a" = "sudo_unix_peer" ] && command -v sudo >/dev/null 2>&1; then
      if [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ] && { [ -t 0 ] || [ -n "${SSH_TTY:-}" ]; }; then cmd=(sudo -u "$po" -- "${cmd[@]}"); sec=30; isudo=1
      else cmd=(sudo -n -u "$po" -- "${cmd[@]}"); fi
    else return 22; fi
  fi
  command -v timeout >/dev/null 2>&1 && tw=(timeout -k 2 "$sec")
  [ "$isudo" -eq 1 ] && { out="$("${tw[@]}" "${cmd[@]}" <<<"$sql")" || rc=$?; } || { out="$("${tw[@]}" "${cmd[@]}" <<<"$sql" 2>&1)" || rc=$?; }
  [ "$rc" -eq 0 ] || return "$rc"; printf '%s' "$out"
}

r10_pg_auth_target() {
  R10_PG_AUTH="tcp_noninteractive"; R10_PG_HOST="$2"
  [ "$1" -eq 1 ] && { R10_PG_AUTH="sudo_unix_peer"; R10_PG_HOST="/var/run/postgresql"; }
  [ "$2" != "127.0.0.1" ] && [[ "$2" = /* ]] && { R10_PG_AUTH="unix_peer"; R10_PG_HOST="$2"; }
  [ -n "${3:-}" ] && { R10_PG_AUTH="${4:-unix_peer}"; R10_PG_HOST="$3"; }
}

cmd_preflight() {
  local run_id="" include_db=0 db_scope="both" lookahead=15 pfx="" use_sudo_peer=0 exp_runner_pin=""
  local prod_host="127.0.0.1" prod_port="5432" prod_db="mas_v4_prod" prod_user="postgres"
  local stg_host="127.0.0.1" stg_port="55432" stg_user="postgres" systemctl_bin="${SL10_SYSTEMCTL_BIN:-systemctl}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --run-id) run_id="${2-}"; shift 2 ;;
      --include-db-continuity) include_db=1; shift ;;
      --db-scope) db_scope="${2-both}"; shift 2 ;;
      --lookahead-min) lookahead="${2-15}"; shift 2 ;;
      --use-sudo-peer) use_sudo_peer=1; shift ;;
      --root-prefix) pfx="${2-}"; shift 2 ;;
      --prod-host) prod_host="${2-}"; shift 2 ;;
      --prod-port) prod_port="${2-}"; shift 2 ;;
      --prod-db) prod_db="${2-}"; shift 2 ;;
      --prod-user) prod_user="${2-}"; shift 2 ;;
      --stg-port) stg_port="${2-}"; shift 2 ;;
      --stg-user) stg_user="${2-}"; shift 2 ;;
      --systemctl-bin) systemctl_bin="${2-}"; shift 2 ;;
      --expected-runner-pin-sha) exp_runner_pin="${2-}"; shift 2 ;;
      *) printf 'ERROR|UNKNOWN_PREFLIGHT_ARG|%s\n' "$1" >&2; return 2 ;;
    esac
  done

  r10_is_valid_run_id "$run_id" || { printf 'ERROR|INVALID_OR_MISSING_RUN_ID|%s\n' "$run_id" >&2; return 2; }
  [ -z "$pfx" ] || [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] || { printf 'ERROR|TEST_ROOT_PREFIX_FORBIDDEN\n' >&2; return 2; }

  local blockers=""
  add_blocker() { case ",${blockers}," in *,"$1",*) ;; *) blockers="${blockers:+${blockers},}$1" ;; esac; }
  local obs_utc; obs_utc="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  local hn; hn="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo UNKNOWN)"
  local exec_ctx="LIVE_HOST" obs_prov="HOST_LIVE_OBSERVATION"
  [ -n "$pfx" ] && { exec_ctx="ISOLATED_TEST_SANDBOX"; obs_prov="ISOLATED_TEST_HARNESS"; }

  cat <<EOF
PREFLIGHT_SCHEMA_VERSION|sl10-rc11-r1-v1
DRIVER_VERSION|$DRIVER_VERSION
RUNNER_ID|$RUNNER_ID
RELEASE_ID|$RELEASE_ID
RELEASE_TAR_SHA256|$RELEASE_TAR_SHA256
RELEASE_MANIFEST_PIN_SHA256|$RELEASE_MANIFEST_SHA256
CANDIDATE_ARCHIVE_SHA256|$CANDIDATE_TAR_SHA256
DIST_TREE_SHA256|$DIST_TREE_SHA256
FRONTEND_WEB_TREE_SHA256|$WEB_TREE_SHA256
FRONTEND_ENTRY_BUNDLE|$WEB_ENTRY_BUNDLE
FRONTEND_SW_VERSION|$WEB_SW_VERSION
EXPECTED_STAGING_LEDGER|49|${R10_L49_STAGING_SQL_SHA256}
PREFLIGHT_OBSERVED_AT_UTC|$obs_utc
EXECUTION_CONTEXT|$exec_ctx
OBSERVATION_PROVENANCE|$obs_prov
RUN_ID|$run_id
EOF

  local probe_hash_state="UNVERIFIED" stg_cluster_id="UNVERIFIED" cluster_iso="BLOCKED" prod_id="UNVERIFIED" prod_state="UNKNOWN"
  local prod_cont_det="UNVERIFIED" stg_ceil="UNVERIFIED" stg_cfg_state="UNVERIFIED" prov_elig="NO" prov_done="NO" stg_ready="NO"
  local stress_elig="NO" final_rc=0 verdict="" rec_status="NOT_PROVISIONED" runner_cls="NOT_PROVISIONED"
  if [ -z "$pfx" ] && [ "$hn" != "$EXPECTED_HOSTNAME" ]; then
    add_blocker "HOST_IDENTITY_MISMATCH"
    local _uk=""
    for _uk in NODE_RUNTIME_STATUS "SLICE_${RUNNER_SLICE}" "SLICE_${PG_SLICE}" SLICE_LIMITS_STATUS STAGING_PG_CEILINGS PROD_CONTINUITY_DETAIL PROVISION_RECEIPT_STATUS RUNNER_CLOSURE_STATUS; do
      emit_kv "$_uk" "UNVERIFIED"
    done
    emit_kv "CGROUP_MEMBERSHIP_STATUS" "FAILED|HOST_MISMATCH"
    verdict="HOST_MISMATCH"; final_rc=20
  else
    local node_info="" node_bin="" node_status="MISSING"
    if node_info="$(resolve_node24_path "$pfx")"; then node_status="READY|${node_info}"; node_bin="${node_info%%|*}"; r10_prepend_path_front "$(dirname "$node_bin")" || true
    else add_blocker "NODE24_NOT_FOUND_OR_UNINSPECTABLE"; fi
    emit_kv "NODE_RUNTIME_STATUS" "$node_status"

    local slice_ok=0 slice_state="FAILED|UNVERIFIED" sl sm sc st sa
    sc_v() { "$systemctl_bin" show "$1" -p "$2" --value 2>/dev/null || echo "?"; }
    if command -v "$systemctl_bin" >/dev/null 2>&1; then
      slice_ok=1
      for sl in "$RUNNER_SLICE" "$PG_SLICE"; do
        sa="$("$systemctl_bin" is-active "$sl" 2>/dev/null || true)"; : "${sa:=inactive}"
        sm="$(sc_v "$sl" MemoryMax)"; sc="$(sc_v "$sl" CPUQuotaPerSecUSec)"; st="$(sc_v "$sl" TasksMax)"
        emit_kv "SLICE_${sl}" "active=${sa}|MemoryMax=${sm}|CPUQuotaPerSecUSec=${sc}|TasksMax=${st}"
        [ "$sa" = "active" ] && [ "$sm" = "1610612736" ] && [ "$sc" = "2s" ] && [ "$st" = "256" ] || { slice_ok=0; add_blocker "SLICE_LIMIT_MISMATCH_${sl}"; }
      done
      [ "$slice_ok" -eq 1 ] && slice_state="VERIFIED|1610612736:2s:256" || slice_state="FAILED|SLICE_LIMIT_MISMATCH"
    else
      emit_kv "SLICE_${RUNNER_SLICE}" UNAVAILABLE; emit_kv "SLICE_${PG_SLICE}" UNAVAILABLE
      add_blocker "SYSTEMCTL_UNAVAILABLE"; slice_state="FAILED|SYSTEMCTL_UNAVAILABLE"
    fi
    emit_kv "SLICE_LIMITS_STATUS" "$slice_state"

    local probe_res="" probe_pin_rc=0 enf_owner=1 probe_fail=0; [ -n "$pfx" ] && enf_owner=0
    probe_res="$(verify_installed_probe "${pfx}${PROBE_PATH}" "$EXPECTED_PROBE_SHA256" "$enf_owner")" || probe_pin_rc=$?
    [ "$probe_pin_rc" -eq 0 ] && probe_hash_state="PASS|${EXPECTED_PROBE_SHA256}" || { probe_hash_state="FAIL|${probe_res}"; probe_fail=1; add_blocker "CLUSTER_PROBE_PIN_FAILED"; }

    local prod_cont_rc=22 prod_sysid="" stg_pg_ok=0 stg_pg_det="NOT_CHECKED"
    if [ "$include_db" -eq 1 ]; then
      if [ "$db_scope" = "prod" ] || [ "$db_scope" = "both" ]; then
        r10_pg_auth_target "$use_sudo_peer" "$prod_host"; prod_cont_rc=0
        r10_run_single_tx_continuity_psql "$R10_PG_HOST" "$prod_port" "$prod_db" "$prod_user" "$lookahead" "$R10_PG_AUTH" "postgres" "L42_PROD" 16 "" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || prod_cont_rc=$?
        prod_state="$R10_CONT_STATE"; prod_sysid="$R10_CONT_SYSID"
        if [ "$prod_cont_rc" -eq 0 ] && [ "$R10_CONT_STATE" = "INACTIVE" ]; then
          local pvf="$R10_CONT_PG_VER"
          [[ "$pvf" =~ ^[0-9]+$ ]] && [ "$pvf" -ge 100000 ] && pvf="$((pvf/10000)).$((pvf%10000))"
          prod_id="MATCHED_L42_PROD|${R10_CONT_DB}:${R10_CONT_PORT}:ver=${pvf}:cols=${R10_CONT_MATCHED_COLS}/${R10_CONT_EXPECTED_COLS}:digest=${R10_CONT_LEDGER_SHA256}"
          prod_cont_det="sysid=${R10_CONT_SYSID}|all_p=${R10_CONT_ALL_P}|off_p=${R10_CONT_OFF_P}|open_s=${R10_CONT_OPEN_S}|hb_c=${R10_CONT_HB_C}|mal_s=${R10_CONT_MAL_S}|leg_g=${R10_CONT_LEG_G}|adv_l=${R10_CONT_ADV_L}"
        else
          prod_id="UNVERIFIED|reason=${R10_CONT_REASON}|profile=${R10_CONT_PROFILE}"; prod_cont_det="UNVERIFIED|reason=${R10_CONT_REASON}"
          add_blocker "PROD_CONTINUITY_${R10_CONT_STATE}_${R10_CONT_REASON}"
        fi
        emit_kv "CONT_PROD_5432" "rc=${prod_cont_rc}|state=${R10_CONT_STATE}|reason=${R10_CONT_REASON}|profile=${R10_CONT_PROFILE}|steps=${R10_CONT_STEPS}"
      fi
    else add_blocker "DB_CONTINUITY_NOT_REQUESTED"; fi
    emit_kv "PROD_CONTINUITY_DETAIL" "$prod_cont_det"

    if [ "$probe_pin_rc" -eq 0 ]; then
      r10_exec_and_validate_probe "$pfx" "$node_bin" "$EXPECTED_HOSTNAME" "$prod_sysid" || true
      if [ "$R10_PROBE_EXEC_OK" != "YES" ] || [ "$R10_PROBE_TELEM_OK" != "YES" ]; then
        probe_fail=1; [ "$R10_PROBE_EXEC_OK" != "YES" ] && add_blocker "PROBE_EXECUTION_${R10_PROBE_EXEC_DETAIL}" || add_blocker "PROBE_TELEMETRY_${R10_PROBE_TELEM_DETAIL}"
      fi
    fi

    if [ "$include_db" -eq 1 ] && { [ "$db_scope" = "staging_55432" ] || [ "$db_scope" = "both" ]; }; then
      r10_pg_auth_target "$use_sudo_peer" "$stg_host" "${SL10_STG_HOST_OVERRIDE:-}" "${SL10_STG_AUTH_OVERRIDE:-}"
      local sa="$R10_PG_AUTH" sh="$R10_PG_HOST" sr="" src=0
      sr="$(r10_ro_psql_single_val "$sh" "$stg_port" "postgres" "$stg_user" "$sa" "postgres" "${SL10_PSQL_BIN:-psql}" "SELECT 'R10_STG|'||current_database()::text||'|'||COALESCE(current_setting('port',TRUE),'')||'|'||current_setting('listen_addresses')||'|'||current_setting('max_connections')||'|'||current_setting('shared_buffers')||'|'||(SELECT system_identifier::text FROM pg_catalog.pg_control_system())||'|__END__';")" || src=$?
      if [ "$src" -ne 0 ]; then stg_pg_det="STAGING_PG_QUERY_FAILED"; add_blocker "STAGING_PG_AUTH_OR_CONN_FAILED"
      else
        local _t d pt la mc sb sid _e _x h=0 sl="" ln=""
        while IFS= read -r ln; do [[ "$ln" = R10_STG\|*\|__END__ ]] && { h=$((h+1)); sl="$ln"; }; done <<<"$sr"
        if [ "$h" -ne 1 ]; then stg_pg_det="STAGING_PG_AMBIGUOUS"; add_blocker "STAGING_PG_AMBIGUOUS"
        else
          IFS='|' read -r _t d pt la mc sb sid _e _x <<<"$sl"
          stg_ceil="max_connections=${mc}|shared_buffers=${sb}"
          if [ "$d" != "postgres" ] || [ "$pt" != "55432" ] || [ "$la" != "127.0.0.1" ] || [ "$mc" != "40" ] || [ "$sb" != "256MB" ]; then stg_pg_det="STAGING_PG_LIMIT_OR_ENDPOINT_MISMATCH"; add_blocker "STAGING_PG_RESOURCE_LIMIT_MISMATCH"
          elif [ -n "$prod_sysid" ] && [ "$sid" = "$prod_sysid" ]; then stg_pg_det="STAGING_IS_PROD"; add_blocker "STAGING_CLUSTER_IS_PRODUCTION"; probe_fail=1
          elif [ -n "$R10_PROBE_SYSID" ] && [ "$sid" != "$R10_PROBE_SYSID" ]; then stg_pg_det="STAGING_PROBE_SYSID_MISMATCH"; add_blocker "STAGING_PG_PROBE_SYSID_MISMATCH"; probe_fail=1
          else stg_pg_ok=1; stg_pg_det="OK|sysid=${sid}"; fi
        fi
      fi
      local ldb=""
      for ldb in mas_v4_sl2_dev mas_v4_sl2_test; do
        r10_run_single_tx_continuity_psql "$sh" "$stg_port" "$ldb" "$stg_user" "$lookahead" "$sa" "postgres" "ANY" 16 "$prod_sysid" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || true
        if [ "$R10_CONT_REASON" != "UNSUPPORTED_LEDGER_35" ] || [ "$R10_CONT_PROFILE" != "L35_STAGING_LEGACY" ]; then stg_pg_ok=0; add_blocker "PROTECTED_L35_DB_INVALID_${ldb}_${R10_CONT_REASON}"; fi
      done
    fi
    emit_kv "STAGING_PG_CEILINGS" "$stg_ceil"

    local cg_status="HOST_ONLY_VERIFICATION_REQUIRED" cg_live_ok=0 cg_test_ok=0
    if [ -z "$pfx" ]; then
      if [ -n "$R10_PROBE_PID" ] && [ -r "/proc/${R10_PROBE_PID}/cgroup" ] && grep -q "${PG_SLICE}" "/proc/${R10_PROBE_PID}/cgroup"; then cg_status="VERIFIED_LIVE_HOST|pid=${R10_PROBE_PID}|slice=${PG_SLICE}"; cg_live_ok=1
      else cg_status="FAILED|PG_NOT_IN_${PG_SLICE}"; add_blocker "PG_CGROUP_MEMBERSHIP_MISMATCH"; fi
    elif [ -n "${SL10_RC11_R1_TEST_PG_CGROUP_FILE:-}" ] && [ -r "$SL10_RC11_R1_TEST_PG_CGROUP_FILE" ]; then
      if grep -q "${PG_SLICE}" "$SL10_RC11_R1_TEST_PG_CGROUP_FILE"; then cg_status="VERIFIED_TEST_MOCK_CGROUP|slice=${PG_SLICE}"; cg_test_ok=1
      else cg_status="FAILED|TEST_PG_NOT_IN_${PG_SLICE}"; add_blocker "PG_CGROUP_MEMBERSHIP_MISMATCH"; fi
    else add_blocker "CGROUP_NOT_AFFIRMATIVELY_VERIFIED"; fi
    emit_kv "CGROUP_MEMBERSHIP_STATUS" "$cg_status"

    if [ "$probe_pin_rc" -eq 0 ] && [ "$R10_PROBE_EXEC_OK" = "YES" ] && [ "$R10_PROBE_TELEM_OK" = "YES" ] && [ "$slice_ok" -eq 1 ] && [ "$stg_pg_ok" -eq 1 ]; then
      stg_cluster_id="VERIFIED|sysid=${R10_PROBE_SYSID}:16/mas_v4_staging:55432"; cluster_iso="VERIFIED_VIA_PROBE"
    elif [ "$probe_pin_rc" -eq 0 ]; then stg_cluster_id="UNVERIFIED|${R10_PROBE_EXEC_DETAIL}:${R10_PROBE_TELEM_DETAIL}"; cluster_iso="BLOCKED|${stg_pg_det}"
    else stg_cluster_id="BLOCKED|PROBE_PIN_FAILED"; cluster_iso="BLOCKED|probe_pin_failed"; fi

    local cfg_res="" cfg_rc=0 opt_p="${pfx}${STAGING_OPT_CUR}"
    cfg_res="$(r10_inspect_staging_env_pair "$pfx")" || cfg_rc=$?
    if [ "$cfg_rc" -eq 0 ] && [ "$cfg_res" = "READY|VALID_SPLIT_ENV" ]; then stg_cfg_state="$cfg_res"
    elif [ "$cfg_rc" -eq 40 ]; then stg_cfg_state="PROVISIONING_REQUIRED|ENV_ABSENT"; add_blocker "STAGING_ENV_MISSING"
    elif [ "$cfg_rc" -eq 16 ] && [[ "$cfg_res" = PERMISSION_DENIED\|* ]]; then stg_cfg_state="UNINSPECTABLE|PERMISSION_DENIED"; add_blocker "STAGING_ENV_PERMISSION_DENIED"
    else stg_cfg_state="INVALID|${cfg_res}"; add_blocker "STAGING_ENV_INVALID"; fi

    local pr_raw="" pr_rc=0 pr_pd="NO" pab=0
    pr_raw="$(r10_inspect_provision_and_runner "$pfx" "$node_bin" "$exp_runner_pin")" || pr_rc=$?
    IFS=$'\x1f' read -r rec_status runner_cls pr_pd <<<"$pr_raw"
    : "${rec_status:=UNINSPECTABLE|EMPTY}" "${runner_cls:=UNINSPECTABLE|EMPTY}"
    case "$pr_rc" in
      0) [ "$pr_pd" = "YES" ] && [ "$stg_cfg_state" = "READY|VALID_SPLIT_ENV" ] && prov_done="YES" ;;
      40) emit_kv "PREREQUISITE_MISSING" "RC11_R1_CANDIDATE_NOT_PROVISIONED|${opt_p}"; add_blocker "CANDIDATE_NOT_PROVISIONED" ;;
      16) pab=1; add_blocker "POSTPROVISION_PERMISSION_DENIED" ;;
      15) pab=1; add_blocker "POSTPROVISION_INTEGRITY_TAMPERED" ;;
      *) pab=1; [[ "$runner_cls" = INVALID\|RUNNER_UPDATE_REQUIRED* ]] && add_blocker "RUNNER_UPDATE_REQUIRED" || add_blocker "POSTPROVISION_RECEIPT_OR_CLOSURE_INVALID" ;;
    esac
    emit_kv "PROVISION_RECEIPT_STATUS" "$rec_status"; emit_kv "RUNNER_CLOSURE_STATUS" "$runner_cls"

    local core_ready=0
    if [ "$prod_state" = "INACTIVE" ] && [ "$cluster_iso" = "VERIFIED_VIA_PROBE" ] && [ "$slice_ok" -eq 1 ] && \
       [[ "$node_status" = READY* ]] && [ "$stg_pg_ok" -eq 1 ] && [ "$pab" -eq 0 ] && \
       { [ "$stg_cfg_state" = "READY|VALID_SPLIT_ENV" ] || [ "$stg_cfg_state" = "PROVISIONING_REQUIRED|ENV_ABSENT" ]; }; then
      core_ready=1
    fi
    if [ "$core_ready" -eq 1 ]; then
      if [ "$exec_ctx" = "LIVE_HOST" ] && [ "$cg_live_ok" -eq 1 ]; then
        prov_elig="YES"; [ "$prov_done" = "YES" ] && [ "$stg_cfg_state" = "READY|VALID_SPLIT_ENV" ] && { stg_ready="YES"; stress_elig="YES"; }
      elif [ "$exec_ctx" = "ISOLATED_TEST_SANDBOX" ] && [ "$cg_test_ok" -eq 1 ]; then
        prov_elig="TEST_SANDBOX_ONLY"; [ "$prov_done" = "YES" ] && [ "$stg_cfg_state" = "READY|VALID_SPLIT_ENV" ] && stg_ready="TEST_SANDBOX_ONLY"
      fi
    fi

    if [ "$probe_fail" -eq 1 ]; then verdict="PROBE_OR_TELEMETRY_BLOCKED"; final_rc=13
    elif [ "$prod_state" != "INACTIVE" ]; then verdict="CONTINUITY_BLOCKED"; final_rc=41
    elif [ "$core_ready" -ne 1 ] || { [ "$cg_live_ok" -ne 1 ] && [ "$cg_test_ok" -ne 1 ]; }; then verdict="PREREQUISITES_BLOCKED"; final_rc=42
    elif [ "$prov_done" != "YES" ] || [ "$stg_cfg_state" != "READY|VALID_SPLIT_ENV" ]; then verdict="PROVISIONING_REQUIRED"; final_rc=40
    else verdict="READY_FOR_SEPARATELY_AUTHORIZED_EXECUTION"; final_rc=0; fi
  fi

  cat <<EOF
DIAGNOSTIC_COMPLETED|YES
PROBE_HASH_INTEGRITY|$probe_hash_state
PROBE_EXECUTION_SUCCESS|${R10_PROBE_EXEC_OK}|${R10_PROBE_EXEC_DETAIL}
TELEMETRY_COMPLETENESS_VALIDITY|${R10_PROBE_TELEM_OK}|${R10_PROBE_TELEM_DETAIL}
STAGING_CLUSTER_IDENTITY|$stg_cluster_id
CLUSTER_ISOLATION_STATUS|$cluster_iso
PROD_DB_IDENTITY|$prod_id
PROD_CONTINUITY_STATE|$prod_state
PROVISIONING_ELIGIBLE|$prov_elig
PROVISIONING_COMPLETED|$prov_done
STAGING_CONFIG_READINESS|$stg_cfg_state
STAGING_READY|$stg_ready
STRESS_ELIGIBLE|$stress_elig
STRESS_AUTHORIZED|NO
PRODUCTION_DEPLOYMENT|NO-GO
BLOCKER_CODES|${blockers:-NONE}
PREFLIGHT_VERDICT|$verdict
EOF
  return "$final_rc"
}
# RC11_R1_PREFLIGHT_STOP_HERE

R10_RUN_CLEANED=0; R10_RUN_ID_ACTIVE=""; R10_LOAD_BASE_ACTIVE=""; R10_RUN_DIR_ACTIVE=""; R10_WATCHDOG_PID=""
R10_LAUNCHER_PID=""; R10_SERVICE_MAIN_PID=""; R10_SERVICE_STARTTIME=""; R10_SERVICE_CGROUP=""
R10_WORKER_PGID_FILE=""; R10_WORKER_UNIT=""; R10_STATE_FILE_ACTIVE=""; R10_DB_PROOF_FILE=""
R10_SYSTEMCTL_BIN_ACTIVE="systemctl"; R10_CGROUP_ROOT_ACTIVE="/sys/fs/cgroup"; R10_PROC_ROOT_ACTIVE="/proc"
R10_PRIMARY_RC=0; R10_PRIMARY_ERR=""; R10_CLEANUP_RC=0; R10_CLEANUP_ERRS=""; R10_WATCHDOG_INTERVAL=60
R10_NODE_BIN_ACTIVE=""; R10_CONTRACT_MJS_ACTIVE=""; R10_ROOT_PREFIX_ACTIVE=""

r10_read_staging_admin_bootstrap_pw() {
  local pfx="${1:-}" envf=""
  envf="${pfx}/etc/mas-v4-staging/staging-admin.env"
  [ -f "$envf" ] && [ ! -L "$envf" ] && [ -r "$envf" ] || return 1
  awk '
    /^[[:space:]]*(#|$)/ { next }
    {
      sub(/\r$/, "")
      eq = index($0, "=")
      if (eq < 2) next
      k = substr($0, 1, eq - 1)
      v = substr($0, eq + 1)
      if (k == "MAS_PG_BOOTSTRAP_PASSWORD") { val = v }
    }
    END { if (length(val) >= 16) printf "%s", val }
  ' "$envf" 2>/dev/null
}

r10_is_valid_disposable_db_name() {
  local n="${1:-}"
  case "$n" in
    postgres|template0|template1|mas_v4_prod|mas_v4_sl2_dev|mas_v4_sl2_test) return 1 ;;
  esac
  [[ "$n" =~ ^mas_v4_sl2_test_run_[a-f0-9]{8,16}$ ]]
}

cmd_provision_staging() {
  local prov_sh="${SCRIPT_DIR}/sl10-rc11-r1-provision-host.sh"
  [ -f "$prov_sh" ] && [ ! -L "$prov_sh" ] || { printf 'PREREQUISITE_MISSING|RC11_R1_PROVISION_SCRIPT_MISSING\n' >&2; return 19; }
  bash "$prov_sh" "$@"
  return $?
}

r10_build_bound_safety_state_json() {
  local run_id="$1" profile="$2" phase="$3" provenance="$4" prod_db="$5"
  "$R10_NODE_BIN_ACTIVE" -e '
    const [runId, profile, phase, prov, prodDb, sysid, ledProf, stepsStr, ledSha, obsUtc, srvNow, state, reason, allP, offP, st20, st3h, openS, hbC, malS, legG, advL, fRows, releaseId, runnerId] = process.argv.slice(1);
    const steps = Number(stepsStr);
    const blk = state !== "INACTIVE";
    const obj = {
      schemaVersion: "sl10-rc11-r1-safety-state-v1",
      runnerId,
      releaseId,
      runId,
      profile,
      observationPhase: phase,
      observationProvenance: prov,
      querySucceeded: (reason !== "PSQL_NOT_FOUND" && reason !== "QUERY_ERROR" && reason !== "STATEMENT_TIMEOUT" && reason !== "LOCK_TIMEOUT"),
      synthesized: false,
      prodDbName: prodDb,
      prodClusterSystemId: sysid,
      ledgerProfile: ledProf,
      ledgerSteps: Number.isFinite(steps) ? steps : null,
      ledgerSha256: ledSha,
      observedAtUtc: obsUtc,
      serverNow: srvNow,
      continuityState: state,
      reasonCode: reason,
      disruptiveOpsBlocked: blk,
      periodicWatchdogIsAtomicExclusion: false,
      allPeriodCounts: {
        allInProgress: Number(allP),
        officialInProgress: Number(offP),
        staleGt20mInProgress: Number(st20),
        staleGt3hInProgress: Number(st3h),
        openActiveSessions: Number(openS),
        contradictoryHeartbeats: Number(hbC),
        malformedActiveSessions: Number(malS),
        legacyMaintenanceGuard: Number(legG),
        maintenanceAdvisoryLocks: Number(advL),
        fenceRows: (fRows === "null" || fRows === "" || fRows === "NULL") ? null : Number(fRows)
      }
    };
    console.log(JSON.stringify(obj));
  ' "$run_id" "$profile" "$phase" "$provenance" "$prod_db" "$R10_CONT_SYSID" "$R10_CONT_PROFILE" "${R10_CONT_STEPS:-0}" \
    "$R10_CONT_LEDGER_SHA256" "${R10_CONT_OBSERVED_AT_UTC:-$(date -u '+%Y-%m-%dT%H:%M:%SZ')}" "${R10_CONT_SERVER_NOW:-}" \
    "$R10_CONT_STATE" "$R10_CONT_REASON" "$R10_CONT_ALL_P" "$R10_CONT_OFF_P" "$R10_CONT_ST20" "$R10_CONT_ST3H" \
    "$R10_CONT_OPEN_S" "$R10_CONT_HB_C" "$R10_CONT_MAL_S" "$R10_CONT_LEG_G" "$R10_CONT_ADV_L" "${R10_CONT_F_ROWS:-null}" \
    "$RELEASE_ID" "$RUNNER_ID"
}

r10_kill_worker_tree_verified() {
  local kill_rep="" rem=0
  if [ -n "$R10_WORKER_UNIT" ]; then
    # Systemd mode: stop ONLY the exact run-specific transient service and its verified cgroup;
    # NEVER signal -PGID on R10_LAUNCHER_PID (which resides in the operator's SSH session scope).
    kill_rep="$(r10_stop_systemd_unit_verified "$R10_SYSTEMCTL_BIN_ACTIVE" "$R10_WORKER_UNIT" \
      "$R10_CGROUP_ROOT_ACTIVE" "$R10_SERVICE_CGROUP" "$R10_LAUNCHER_PID" "$R10_PROC_ROOT_ACTIVE" "$R10_SERVICE_MAIN_PID" 2>/dev/null)" || rem=$?
    [ -n "$kill_rep" ] && emit_kv "WORKER_STOP_REPORT" "$kill_rep"
    [ "$rem" -eq 0 ] || return 31
    return 0
  fi
  if [ -n "$R10_WORKER_PGID_FILE" ] && [ -f "$R10_WORKER_PGID_FILE" ]; then
    local pgid_val own_pgid
    pgid_val="$(tr -dc '0-9' < "$R10_WORKER_PGID_FILE" 2>/dev/null || true)"
    own_pgid="$(ps -o pgid= -p "$$" 2>/dev/null | tr -dc '0-9' || true)"
    if [ -n "$pgid_val" ] && [ "$pgid_val" -gt 1 ] 2>/dev/null && [ "$pgid_val" != "$$" ] && [ "$pgid_val" != "$own_pgid" ]; then
      kill_rep="$(r10_terminate_process_group_verified "$pgid_val" 20 "$R10_LAUNCHER_PID" 2>/dev/null)" || rem=$?
      [ -n "$kill_rep" ] && emit_kv "WORKER_STOP_REPORT" "$kill_rep"
      [ "$rem" -eq 0 ] || return 31
    fi
  fi
  return 0
}

run_stop_worker_and_cleanup() {
  local exit_rc=$? sig_name="${1:-EXIT}"
  [ "$R10_RUN_CLEANED" -eq 1 ] && return 0
  R10_RUN_CLEANED=1
  if [ "$sig_name" = "INT" ]; then R10_PRIMARY_RC=130; R10_PRIMARY_ERR="INTERRUPTED_BY_SIGINT"
  elif [ "$sig_name" = "TERM" ]; then R10_PRIMARY_RC=143; R10_PRIMARY_ERR="TERMINATED_BY_SIGTERM"
  elif [ "$R10_PRIMARY_RC" -eq 0 ] && [ "$exit_rc" -ne 0 ]; then R10_PRIMARY_RC="$exit_rc"; fi

  if [ -n "$R10_WATCHDOG_PID" ] && kill -0 "$R10_WATCHDOG_PID" 2>/dev/null; then
    kill -TERM "$R10_WATCHDOG_PID" 2>/dev/null || true; wait "$R10_WATCHDOG_PID" 2>/dev/null || true
  fi
  if ! r10_kill_worker_tree_verified; then
    R10_CLEANUP_RC=31; R10_CLEANUP_ERRS="${R10_CLEANUP_ERRS};worker_descendant_cleanup_failed"
  fi

  if [ -n "$R10_DB_PROOF_FILE" ] && [ -f "$R10_DB_PROOF_FILE" ] && [ ! -L "$R10_DB_PROOF_FILE" ]; then
    local db_name_p="" live_sysid="" live_oid="" live_comment="" has_cred="0" auth_rc=0 pg_bs_pw=""
    db_name_p="$("$R10_NODE_BIN_ACTIVE" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).databaseName||"")' "$R10_DB_PROOF_FILE" 2>/dev/null || true)"
    pg_bs_pw="${MAS_PG_BOOTSTRAP_PASSWORD:-}"
    if [ -z "$pg_bs_pw" ]; then
      pg_bs_pw="$(r10_read_staging_admin_bootstrap_pw "$R10_ROOT_PREFIX_ACTIVE" || true)"
    fi
    [ -n "$pg_bs_pw" ] && has_cred="1"
    if [ "$has_cred" = "1" ] && r10_is_valid_disposable_db_name "$db_name_p"; then
      local q_res=""
      q_res="$(PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -t -A -F '|' -h 127.0.0.1 -p 55432 -d postgres -U postgres -c \
        "SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()), COALESCE((SELECT oid::text FROM pg_catalog.pg_database WHERE datname = '${db_name_p}'), ''), COALESCE((SELECT pg_catalog.shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database WHERE datname = '${db_name_p}'), '');" 2>/dev/null || true)"
      IFS='|' read -r live_sysid live_oid live_comment <<<"$q_res"
    fi
    "$R10_NODE_BIN_ACTIVE" "$R10_CONTRACT_MJS_ACTIVE" --evaluate-db-cleanup "$R10_DB_PROOF_FILE" "$live_sysid" "$live_oid" "$has_cred" "$live_comment" >/dev/null 2>&1 || auth_rc=$?
    if [ "$auth_rc" -ne 0 ]; then
      R10_CLEANUP_RC=31; R10_CLEANUP_ERRS="${R10_CLEANUP_ERRS};db_quarantined_or_refused:${db_name_p}"
    else
      PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -h 127.0.0.1 -p 55432 -d postgres -U postgres -c \
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db_name_p}' AND pid <> pg_backend_pid();" >/dev/null 2>&1 || true
      if PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -h 127.0.0.1 -p 55432 -d postgres -U postgres -c "DROP DATABASE IF EXISTS \"${db_name_p}\";" >/dev/null 2>&1; then
        rm -f -- "$R10_DB_PROOF_FILE" 2>/dev/null || true
      else
        R10_CLEANUP_RC=31; R10_CLEANUP_ERRS="${R10_CLEANUP_ERRS};drop_db_failed:${db_name_p}"
      fi
    fi
  fi

  if [ "${SL10_RC11_R1_TEST_INJECT_CLEANUP_FAIL:-0}" = "1" ]; then
    R10_CLEANUP_RC=31; R10_CLEANUP_ERRS="${R10_CLEANUP_ERRS};injected_cleanup_failure"
  fi

  if [ "$R10_CLEANUP_RC" -eq 0 ] && [ -n "$R10_RUN_DIR_ACTIVE" ] && [ -d "$R10_RUN_DIR_ACTIVE" ] && [ "${SL10_RC11_R1_KEEP_RUN_DIR:-0}" != "1" ]; then
    if ! r10_safe_remove_run_owned_dir "$R10_LOAD_BASE_ACTIVE" "$R10_RUN_DIR_ACTIVE" "$R10_RUN_ID_ACTIVE" "$RUNNER_ID"; then
      R10_CLEANUP_RC=31; R10_CLEANUP_ERRS="${R10_CLEANUP_ERRS};safe_remove_failed"
    fi
  fi
  emit_kv "CLEANUP_REPORT" "run_id=${R10_RUN_ID_ACTIVE}|primary_rc=${R10_PRIMARY_RC}|cleanup_rc=${R10_CLEANUP_RC}|errs=$(r10_json_escape "${R10_CLEANUP_ERRS#;}")"
  [ "$R10_CLEANUP_RC" -ne 0 ] && exit "$R10_CLEANUP_RC"
  [ "$R10_PRIMARY_RC" -ne 0 ] && exit "$R10_PRIMARY_RC"
  return 0
}

run_fail() {
  local rc="$1" code="$2" detail="${3:-}"
  R10_PRIMARY_RC="$rc"; R10_PRIMARY_ERR="${code}|${detail}"
  printf 'RUN_BLOCKED|%s|%s\n' "$code" "$detail" >&2; exit "$rc"
}

cmd_run() {
  local run_id="" release_tar="" profile="Ramp100" endurance_sec="180" runner_dir="" pfx="" smoke_only=0 win_file="" s13_diagnostics=0
  local prod_auth="sudo_unix_peer" prod_host="/var/run/postgresql" prod_port="5432" prod_db="mas_v4_prod" prod_user="postgres"
  local systemctl_bin="${SL10_SYSTEMCTL_BIN:-systemctl}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --run-id) run_id="${2-}"; shift 2 ;;
      --release-tar) release_tar="${2-}"; shift 2 ;;
      --profile) profile="${2-Ramp100}"; shift 2 ;;
      --endurance-sec) endurance_sec="${2-180}"; shift 2 ;;
      --runner-dir) runner_dir="${2-}"; shift 2 ;;
      --window-authority-file) win_file="${2-}"; shift 2 ;;
      --smoke-only) smoke_only=1; shift ;;
      --s13-diagnostics) s13_diagnostics=1; shift ;;
      --root-prefix) pfx="${2-}"; shift 2 ;;
      --prod-auth-mode) prod_auth="${2-}"; shift 2 ;;
      --prod-host) prod_host="${2-}"; shift 2 ;;
      --prod-port) prod_port="${2-}"; shift 2 ;;
      --prod-db) prod_db="${2-}"; shift 2 ;;
      --prod-user) prod_user="${2-}"; shift 2 ;;
      --systemctl-bin) systemctl_bin="${2-}"; shift 2 ;;
      *) run_fail 2 "UNKNOWN_RUN_ARG" "$1" ;;
    esac
  done
  trap 'run_stop_worker_and_cleanup EXIT' EXIT
  trap 'run_stop_worker_and_cleanup INT' INT
  trap 'run_stop_worker_and_cleanup TERM' TERM

  r10_is_valid_run_id "$run_id" || run_fail 2 "INVALID_OR_MISSING_RUN_ID" "$run_id"
  [ "${SL10_RC11_R1_LOAD_AUTHORIZED:-0}" = "1" ] || run_fail 21 "SL10_RC11_R1_LOAD_AUTHORIZED_REQUIRED" ""
  [ "${SL10_RC11_R1_OWNER_STRESS_APPROVED:-0}" = "1" ] || run_fail 21 "OWNER_STRESS_APPROVAL_REQUIRED" ""
  local prof_rc=0; r10_is_valid_profile_and_duration "$profile" "$endurance_sec" "$smoke_only" || prof_rc=$?
  [ "$prof_rc" -eq 23 ] && run_fail 23 "SUSTAINED500_90M_IS_OWNER_WAIVED_NOT_TESTED" "$profile"
  [ "$prof_rc" -eq 0 ] || run_fail 2 "INVALID_PROFILE_OR_DURATION" "$profile"

  local test_mode=0 val_mode="HOST" obs_prov="HOST_PROD_DB_READONLY_QUERY"
  if [ -n "$pfx" ]; then
    [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] || run_fail 21 "TEST_ROOT_PREFIX_FORBIDDEN" "$pfx"
    pfx="$(r10_canon_path "$pfx" || true)"; [ -n "$pfx" ] && [ -d "$pfx" ] || run_fail 11 "INVALID_ROOT_PREFIX" "$pfx"
    test_mode=1; val_mode="ISOLATED_TEST"; obs_prov="ISOLATED_TEST_PG_QUERY"
  else
    local hn; hn="$(hostname -s 2>/dev/null || echo UNKNOWN)"
    [ "$hn" = "$EXPECTED_HOSTNAME" ] || run_fail 20 "HOST_IDENTITY_MISMATCH" "$hn"
  fi
  R10_ROOT_PREFIX_ACTIVE="$pfx"

  local r_base_raw="${runner_dir:-$(cd "${SCRIPT_DIR}/../../../.." && pwd)}"
  [ -e "$r_base_raw" ] || run_fail 19 "RUNNER_DIR_MISSING" "$r_base_raw"
  local r_base=""; r_base="$(r10_canon_path "$r_base_raw" || true)"
  [ -n "$r_base" ] && [ -d "$r_base" ] || run_fail 19 "RUNNER_DIR_INVALID" "$r_base_raw"
  local host_session_mjs="${r_base}/scripts/ops/school-local/sl10/sl10-rc11-r1-host-session.mjs"
  local pins_mjs="${r_base}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs"
  R10_CONTRACT_MJS_ACTIVE="${r_base}/scripts/ci/sl10-rc11-r1-continuity-contract.mjs"

  local node_info="" node_bin="" node_bin_dir=""; node_info="$(resolve_node24_path "$pfx" || true)"; node_bin="${node_info%%|*}"
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || run_fail 18 "NODE24_MISSING" ""
  node_bin_dir="$(dirname "$node_bin")"
  r10_prepend_path_front "$node_bin_dir" || run_fail 18 "NODE24_PATH_FAILED" ""
  R10_NODE_BIN_ACTIVE="$node_bin"

  # Supervision Gate 1 & 2: Window authority + Complete 10-file closure + Release tar + Split env + Provisioning receipt + Slice limits
  [ -n "$win_file" ] && [ -f "$win_file" ] && [ ! -L "$win_file" ] || run_fail 21 "WINDOW_AUTHORITY_MISSING" "$win_file"
  local -a wargs=("$R10_CONTRACT_MJS_ACTIVE" --validate-window "$win_file" "$run_id")
  [ "$test_mode" -eq 1 ] && [ "${SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE:-0}" = "1" ] && wargs+=(--allow-synthetic)
  "$node_bin" "${wargs[@]}" >/dev/null || run_fail 21 "WINDOW_AUTHORITY_REJECTED" ""

  local -a vargs=("$pins_mjs" --verify-installed-runner "$r_base")
  [ "$test_mode" -eq 1 ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && vargs+=(--skip-mode-check)
  "$node_bin" "${vargs[@]}" >/dev/null || run_fail 19 "RUNNER_CLOSURE_INVALID" "$r_base"

  [ -n "$release_tar" ] && [ -f "$release_tar" ] && [ ! -L "$release_tar" ] || run_fail 14 "RELEASE_TAR_MISSING" "$release_tar"
  [ "$(r10_sha256_file "$release_tar" || true)" = "$RELEASE_TAR_SHA256" ] || run_fail 15 "RELEASE_TAR_HASH_MISMATCH" ""
  r10_validate_tar_gz_safe "$release_tar" 2500 268435456 || run_fail 16 "UNSAFE_RELEASE_TAR" ""

  local prov_cur="${pfx}${STAGING_OPT_CUR}" run_cur="${pfx}${STAGING_RUNNER_CUR}" load_base="${pfx}${STAGING_LOAD_BASE}"
  local rec_path="${prov_cur}/PROVISION-RECEIPT-SL10-RC11-R1.json"
  [ -f "$rec_path" ] && [ ! -L "$rec_path" ] && [ -d "${prov_cur}/apps/server/node_modules" ] || run_fail 18 "STAGING_NOT_PROVISIONED" "$prov_cur"
  local real_rcur="$r_base"; [ -e "$run_cur" ] && real_rcur="$(r10_canon_path "$run_cur" || printf '%s' "$r_base")"
  local rec_chk=""
  rec_chk="$("$node_bin" -e '
    const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    const [rn,rl,rs,rm,rc,rw,rd]=process.argv.slice(2);
    const ok = r && r.schemaVersion==="sl10-rc11-r1-receipt-v1" && r.status==="COMPLETED" &&
      r.runnerId===rn && r.releaseId===rl && r.releaseSha256===rs && r.releaseManifestSha256===rm &&
      r.candidateSha256===rc && r.webTreeSha256===rw && r.installedRunnerDir===rd &&
      r.closureFilesCount===10 && r.productionDeployment==="NO-GO";
    if(!ok) process.exit(19);
  ' "$rec_path" "$RUNNER_ID" "$RELEASE_ID" "$RELEASE_TAR_SHA256" "$RELEASE_MANIFEST_SHA256" "$CANDIDATE_TAR_SHA256" "$WEB_TREE_SHA256" "$real_rcur" 2>&1)" || run_fail 19 "PROVISION_RECEIPT_INVALID" "$rec_chk"

  local cfg_chk="" cfg_rc=0; cfg_chk="$(r10_inspect_staging_env_pair "$pfx")" || cfg_rc=$?
  [ "$cfg_rc" -eq 0 ] && [ "$cfg_chk" = "READY|VALID_SPLIT_ENV" ] || run_fail 16 "SPLIT_ENV_INVALID" "$cfg_chk"
  r10_assert_no_symlink_chain "$load_base" "$load_base" 1 || run_fail 11 "UNSAFE_LOAD_BASE" "$load_base"
  [ ! -e "${load_base}/${run_id}" ] && [ ! -L "${load_base}/${run_id}" ] || run_fail 17 "RUN_DIR_COLLISION" "${load_base}/${run_id}"

  if [ "$test_mode" -eq 0 ] || [ "${SL10_RC11_R1_REQUIRE_CGROUP_CHECK:-0}" = "1" ]; then
    if command -v "$systemctl_bin" >/dev/null 2>&1; then
      local sl sm sc st sl_act
      for sl in "$RUNNER_SLICE" "$PG_SLICE"; do
        sl_act="$("$systemctl_bin" is-active "$sl" 2>/dev/null || true)"
        sm="$("$systemctl_bin" show "$sl" -p MemoryMax --value 2>/dev/null || true)"
        sc="$("$systemctl_bin" show "$sl" -p CPUQuotaPerSecUSec --value 2>/dev/null || true)"
        st="$("$systemctl_bin" show "$sl" -p TasksMax --value 2>/dev/null || true)"
        [ "$sl_act" = "active" ] || run_fail 46 "SLICE_INACTIVE" "$sl"
        [ "$sm" = "1610612736" ] || run_fail 46 "SLICE_MEM_MISMATCH" "${sl}:${sm}"
        [ "$sc" = "2s" ] || run_fail 46 "SLICE_CPU_MISMATCH" "${sl}:${sc}"
        [ "$st" = "256" ] || run_fail 46 "SLICE_TASKS_MISMATCH" "${sl}:${st}"
      done
    elif [ "$test_mode" -eq 0 ]; then
      run_fail 46 "SYSTEMCTL_REQUIRED" ""
    fi
  fi

  local stg_sysid_forb=""
  if [ "$test_mode" -eq 0 ] || [ -n "${SL10_RC11_R1_TEST_PROBE_EXEC_CMD:-}" ]; then
    verify_installed_probe "${pfx}${PROBE_PATH}" "$EXPECTED_PROBE_SHA256" $([ "$test_mode" -eq 1 ] && echo 0 || echo 1) >/dev/null || run_fail $? "PROBE_VERIFICATION_FAILED" ""
    r10_exec_and_validate_probe "$pfx" "$node_bin" "$EXPECTED_HOSTNAME" "" || run_fail 13 "PROBE_TELEMETRY_FAILED" "${R10_PROBE_EXEC_DETAIL}:${R10_PROBE_TELEM_DETAIL}"
    stg_sysid_forb="$R10_PROBE_SYSID"
  fi

  # Supervision Gate 4 (F02 - Gate 1 PRE_WORKSPACE): NEVER synthesize VERIFIED_INACTIVE_L42! Query authoritative prod DB first.
  local pre_ws_rc=0 pre_ws_json=""
  r10_run_single_tx_continuity_psql "$prod_host" "$prod_port" "$prod_db" "$prod_user" 15 "$prod_auth" "postgres" "L42_PROD" 16 "$stg_sysid_forb" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || pre_ws_rc=$?
  [ "$pre_ws_rc" -eq 0 ] && [ "$R10_CONT_STATE" = "INACTIVE" ] || run_fail 22 "PRE_WORKSPACE_CONTINUITY_BLOCKED" "${R10_CONT_STATE}:${R10_CONT_REASON}"
  pre_ws_json="$(r10_build_bound_safety_state_json "$run_id" "$profile" "PRE_WORKSPACE" "$obs_prov" "$prod_db")"

  local worker_grp=""
  if [ "$test_mode" -eq 0 ]; then
    worker_grp="masv4-staging"
    if [ "$(id -u 2>/dev/null || echo 1)" = "0" ] && command -v chgrp >/dev/null 2>&1; then
      chgrp "$worker_grp" "$load_base" 2>/dev/null || true
      chmod 0750 "$load_base" 2>/dev/null || true
    fi
  elif [ -n "${SL10_RC11_R1_TEST_WORKER_GROUP:-}" ]; then
    worker_grp="$SL10_RC11_R1_TEST_WORKER_GROUP"
  fi

  R10_RUN_ID_ACTIVE="$run_id"; R10_LOAD_BASE_ACTIVE="$load_base"
  r10_create_exclusive_run_dir "$load_base" "$run_id" "$RUNNER_ID" || run_fail 18 "EXCLUSIVE_RUN_DIR_FAILED" ""
  R10_RUN_DIR_ACTIVE="${load_base}/${run_id}"
  local ws_dir="${R10_RUN_DIR_ACTIVE}/workspace"
  local runner_rt_dir="${R10_RUN_DIR_ACTIVE}/runner-runtime"
  local worker_io_dir="${R10_RUN_DIR_ACTIVE}/worker-io"
  local worker_media_dir="${worker_io_dir}/media"
  r10_mkdir_0750 "$ws_dir" || run_fail 35 "MKDIR_WS_FAILED" ""
  r10_mkdir_0750 "$runner_rt_dir" || run_fail 35 "MKDIR_RUNNER_RT_FAILED" ""
  r10_mkdir_0750 "$worker_io_dir" || run_fail 35 "MKDIR_WORKER_IO_FAILED" ""
  r10_mkdir_0750 "$worker_media_dir" || run_fail 35 "MKDIR_WORKER_MEDIA_FAILED" ""
  cp -f -- "$win_file" "${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" || run_fail 35 "COPY_WINDOW_AUTH_FAILED" ""
  chmod 0640 "${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" 2>/dev/null || true

  # Prepare least-privilege read-only per-run runner runtime copy for masv4-staging worker
  # while keeping authoritative /opt/mas-v4-staging/runners/... root:root 0640/0750 untouched.
  mkdir -p "${runner_rt_dir}/scripts/ci" "${runner_rt_dir}/scripts/ops/school-local/sl10" || run_fail 35 "MKDIR_RUNNER_RT_SUB_FAILED" ""
  local _rt_ent="" _rt_rel="" _rt_mode=""
  for _rt_ent in \
    "scripts/ci/sl10-rc11-r1-ack-contract.mjs:0640" \
    "scripts/ci/sl10-rc11-r1-continuity-contract.mjs:0640" \
    "scripts/ci/sl10-rc11-r1-continuity-lib.sh:0640" \
    "scripts/ci/sl10-rc11-r1-safety-lib.sh:0640" \
    "scripts/ci/sl10-rc11-r1-adapter.mjs:0640" \
    "scripts/ci/sl10-rc11-r1-session-core.mjs:0640" \
    "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs:0640" \
    "scripts/ops/school-local/sl10/sl10-rc11-r1-host-session.mjs:0640" \
    "scripts/ops/school-local/sl10/sl10-rc11-r1-host-driver.sh:0750" \
    "scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh:0750" \
    "scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json:0640"; do
    _rt_rel="${_rt_ent%%:*}"; _rt_mode="${_rt_ent##*:}"
    cp -f -- "${r_base}/${_rt_rel}" "${runner_rt_dir}/${_rt_rel}" || run_fail 35 "COPY_RUNNER_RT_FAILED" "$_rt_rel"
    chmod "$_rt_mode" "${runner_rt_dir}/${_rt_rel}" 2>/dev/null || run_fail 35 "CHMOD_RUNNER_RT_FAILED" "$_rt_rel"
  done
  local -a rt_vargs=("${runner_rt_dir}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" --verify-installed-runner "$runner_rt_dir")
  [ "$test_mode" -eq 1 ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && rt_vargs+=(--skip-mode-check)
  "$node_bin" "${rt_vargs[@]}" >/dev/null || run_fail 19 "RUNNER_RUNTIME_CLOSURE_INVALID" "$runner_rt_dir"
  local worker_host_session_mjs="${runner_rt_dir}/scripts/ops/school-local/sl10/sl10-rc11-r1-host-session.mjs"

  R10_STATE_FILE_ACTIVE="${R10_RUN_DIR_ACTIVE}/prod-safety.state.json"
  R10_WORKER_PGID_FILE="${R10_RUN_DIR_ACTIVE}/worker.pgid"
  R10_DB_PROOF_FILE="${worker_io_dir}/.sl10-rc10-db-proof.json"

  r10_compute_run_timeout_budget "$profile" "$endurance_sec" "$smoke_only"
  local safety_max_stale="$R10_BUDGET_SAFETY_MAX_STALE_SEC"
  local worker_max_sec="$R10_BUDGET_WORKER_MAX_SEC"
  local driver_max_sec="$R10_BUDGET_DRIVER_MAX_SEC"
  if [ "$test_mode" -eq 1 ] && [[ "${SL10_RC11_R1_TEST_DRIVER_MAX_SEC_OVERRIDE:-}" =~ ^[0-9]+$ ]] && [ "${SL10_RC11_R1_TEST_DRIVER_MAX_SEC_OVERRIDE}" -ge 1 ]; then
    driver_max_sec="${SL10_RC11_R1_TEST_DRIVER_MAX_SEC_OVERRIDE}"
    worker_max_sec="$driver_max_sec"
  fi
  emit_kv "RUN_TIMEOUT_BUDGET" "workload=${R10_BUDGET_WORKLOAD_SEC}s|workerMaxSec=${worker_max_sec}|driverMaxSec=${driver_max_sec}|psSshTimeoutSec=${R10_BUDGET_PS_SSH_TIMEOUT_SEC}|safetyMaxStaleSec=${safety_max_stale}"

  r10_write_safety_state_atomic "$R10_STATE_FILE_ACTIVE" "$pre_ws_json" 0640 "$worker_grp" || run_fail 35 "INIT_STATE_WRITE_FAILED" ""
  "$R10_NODE_BIN_ACTIVE" "$R10_CONTRACT_MJS_ACTIVE" --validate-safety-state "$R10_STATE_FILE_ACTIVE" "$run_id" "$val_mode" "$safety_max_stale" "$profile" >/dev/null || run_fail 22 "PRE_WORKSPACE_SAFETY_VALIDATION_FAILED" ""

  r10_extract_tar_gz_verified "$release_tar" "$ws_dir" "$RELEASE_TAR_SHA256" 2500 268435456 || run_fail 15 "WS_RELEASE_EXTRACT_FAILED" ""
  [ "$(r10_sha256_file "${ws_dir}/RELEASE-MANIFEST.json" || true)" = "$RELEASE_MANIFEST_SHA256" ] || run_fail 15 "WS_RELEASE_MANIFEST_MISMATCH" ""

  # Extract sealed nested staging-source candidate archive inside the verified release
  # to materialize authoritative migrations/, apps/server/db/standalone-migrations/, and apps/server/src/config/env.ts.
  local cand_tar="${ws_dir}/backend/MAS-V4-SL2E-STAGING-SOURCE-L49P-KUSUMA-RC11-RAMP750-DB-PATH-CANDIDATE.tar.gz"
  [ -f "$cand_tar" ] && [ ! -L "$cand_tar" ] || run_fail 15 "WS_CANDIDATE_TAR_MISSING" "$cand_tar"
  r10_extract_tar_gz_verified "$cand_tar" "$ws_dir" "$CANDIDATE_TAR_SHA256" 2500 268435456 || run_fail 15 "WS_CANDIDATE_EXTRACT_FAILED" ""

  [ -d "${ws_dir}/migrations" ] && [ -f "${ws_dir}/migrations/20261118181847_core-schema-and-tables.sql" ] || run_fail 15 "WS_HISTORICAL_MIGRATIONS_MISSING" "${ws_dir}/migrations"
  [ -d "${ws_dir}/apps/server/db/standalone-migrations" ] && \
    [ -f "${ws_dir}/apps/server/db/standalone-migrations/0001_standalone_foundation_roles_and_schemas.sql" ] && \
    [ -f "${ws_dir}/apps/server/db/standalone-migrations/0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql" ] || \
    run_fail 15 "WS_STANDALONE_MIGRATIONS_MISSING" "${ws_dir}/apps/server/db/standalone-migrations"

  mkdir -p "${ws_dir}/apps/server" || run_fail 35 "WS_MKDIR_SERVER_FAILED" ""
  cp -a "${ws_dir}/backend-runtime/dist" "${ws_dir}/apps/server/dist" || run_fail 35 "WS_COPY_DIST_FAILED" ""
  cp -f -- "${ws_dir}/backend-runtime/package.json" "${ws_dir}/apps/server/package.json" || run_fail 35 "WS_COPY_PKG_JSON_FAILED" ""
  cp -f -- "${ws_dir}/backend-runtime/package-lock.json" "${ws_dir}/apps/server/package-lock.json" || run_fail 35 "WS_COPY_PKG_LOCK_FAILED" ""
  ln -sfn "${prov_cur}/apps/server/node_modules" "${ws_dir}/apps/server/node_modules" || run_fail 35 "WS_LINK_DEPS_FAILED" ""

  local mig_cnt=0 smig_cnt=0
  mig_cnt="$(find "${ws_dir}/migrations" -maxdepth 1 -type f -name '*.sql' 2>/dev/null | wc -l | tr -dc '0-9')"
  smig_cnt="$(find "${ws_dir}/apps/server/db/standalone-migrations" -maxdepth 1 -type f -name '*.sql' 2>/dev/null | wc -l | tr -dc '0-9')"
  [ "${mig_cnt:-0}" -ge 20 ] && [ "${smig_cnt:-0}" -ge 28 ] || run_fail 15 "WS_MIGRATION_COUNT_INSUFFICIENT" "migrations=${mig_cnt:-0}|standalone=${smig_cnt:-0}"
  emit_kv "WORKSPACE_BOOTSTRAP_PRECHECK" "PASS|candidateVerified=YES|migrations=${mig_cnt}|standaloneMigrations=${smig_cnt}"

  # Enforce least-privilege ownership/modes:
  # - run dir, workspace, runner-runtime, safety state, window authority: root:masv4-staging read-only (0750/0640)
  # - worker-io & media: masv4-staging:masv4-staging writable (0750)
  if [ -n "$worker_grp" ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ] && command -v chgrp >/dev/null 2>&1; then
    chgrp "$worker_grp" "$R10_RUN_DIR_ACTIVE" "${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" || run_fail 35 "CHGRP_RUN_DIR_FAILED" ""
    chgrp -R "$worker_grp" "$ws_dir" "$runner_rt_dir" || run_fail 35 "CHGRP_WS_RUNNER_FAILED" ""
    find "$ws_dir" -type d -exec chmod 0750 {} + || run_fail 35 "CHMOD_WS_DIR_FAILED" ""
    find "$ws_dir" -type f -exec chmod 0640 {} + || run_fail 35 "CHMOD_WS_FILE_FAILED" ""
    find "$runner_rt_dir" -type d -exec chmod 0750 {} + || run_fail 35 "CHMOD_RT_DIR_FAILED" ""
    chown -R "${worker_grp}:${worker_grp}" "$worker_io_dir" || run_fail 35 "CHOWN_WORKER_IO_FAILED" ""
    chmod 0750 "$worker_io_dir" "$worker_media_dir" || run_fail 35 "CHMOD_WORKER_IO_FAILED" ""
  fi
  if [ "$test_mode" -eq 0 ] && command -v runuser >/dev/null 2>&1; then
    runuser -u masv4-staging -- test -r "$worker_host_session_mjs" || run_fail 16 "WORKER_RUNNER_UNREADABLE" "$worker_host_session_mjs"
    runuser -u masv4-staging -- test -r "${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" || run_fail 16 "WORKER_WINDOW_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "$R10_STATE_FILE_ACTIVE" || run_fail 16 "WORKER_SAFETY_STATE_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/apps/server/dist/server.js" || run_fail 16 "WORKER_WORKSPACE_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/apps/server/package.json" || run_fail 16 "WORKER_PKG_JSON_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/migrations/20261118181847_core-schema-and-tables.sql" || run_fail 16 "WORKER_MIGRATIONS_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/apps/server/db/standalone-migrations/0001_standalone_foundation_roles_and_schemas.sql" || run_fail 16 "WORKER_STANDALONE_MIGRATIONS_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/apps/server/db/standalone-migrations/0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql" || run_fail 16 "WORKER_STANDALONE_MIGRATIONS_UNREADABLE" ""
    runuser -u masv4-staging -- test -r "${ws_dir}/apps/server/node_modules/pg/package.json" || run_fail 16 "WORKER_NODE_MODULES_UNREADABLE" "${prov_cur}/apps/server/node_modules"
    runuser -u masv4-staging -- test -w "$worker_io_dir" || run_fail 16 "WORKER_IO_UNWRITABLE" "$worker_io_dir"
    emit_kv "WORKER_ACCESS_PRECHECK" "PASS|user=masv4-staging|runnerMode=per_run_ro_copy|workerIoWritable=YES|migrationsReadable=YES"
  fi

  # Gate 2 PRE_WORKER_LAUNCH: fresh authoritative production continuity query immediately before launching worker!
  local pre_l_rc=0 pre_l_json=""
  r10_run_single_tx_continuity_psql "$prod_host" "$prod_port" "$prod_db" "$prod_user" 15 "$prod_auth" "postgres" "L42_PROD" 16 "$stg_sysid_forb" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || pre_l_rc=$?
  [ "$pre_l_rc" -eq 0 ] && [ "$R10_CONT_STATE" = "INACTIVE" ] || run_fail 22 "PRE_WORKER_LAUNCH_CONTINUITY_BLOCKED" "${R10_CONT_STATE}:${R10_CONT_REASON}"
  pre_l_json="$(r10_build_bound_safety_state_json "$run_id" "$profile" "PRE_WORKER_LAUNCH" "$obs_prov" "$prod_db")"
  r10_write_safety_state_atomic "$R10_STATE_FILE_ACTIVE" "$pre_l_json" 0640 "$worker_grp" || run_fail 35 "LAUNCH_STATE_WRITE_FAILED" ""
  "$R10_NODE_BIN_ACTIVE" "$R10_CONTRACT_MJS_ACTIVE" --validate-safety-state "$R10_STATE_FILE_ACTIVE" "$run_id" "$val_mode" "$safety_max_stale" "$profile" >/dev/null || run_fail 22 "PRE_LAUNCH_SAFETY_VALIDATION_FAILED" ""

  local worker_entry="${worker_host_session_mjs}"
  [ "$test_mode" -eq 1 ] && [ -n "${SL10_RC11_R1_TEST_WORKER_CMD:-}" ] && worker_entry="__TEST_WORKER_CMD__"

  local cgroup_gate_file="${R10_RUN_DIR_ACTIVE}/cgroup-verified.gate"
  local gate_timeout_ms="${SL10_CGROUP_GATE_TIMEOUT_MS:-20000}"
  local startup_timeout_sec="${SL10_RC11_R1_TEST_STARTUP_TIMEOUT_SEC:-15}"
  local use_systemd=0 systemd_run_bin="systemd-run" expected_worker_uid="" expected_worker_user="masv4-staging"
  local expected_cmd_sub="sl10-rc11-r1-host-session.mjs"

  if [ "$test_mode" -eq 0 ]; then
    use_systemd=1
    systemctl_bin="systemctl"
    R10_SYSTEMCTL_BIN_ACTIVE="systemctl"
    R10_CGROUP_ROOT_ACTIVE="/sys/fs/cgroup"
    R10_PROC_ROOT_ACTIVE="/proc"
    expected_worker_uid="$(id -u masv4-staging 2>/dev/null || true)"
    [ -n "$expected_worker_uid" ] && [ "$expected_worker_uid" != "0" ] || run_fail 46 "WORKER_USER_MASV4_STAGING_INVALID" "${expected_worker_uid:-EMPTY}"
  else
    R10_SYSTEMCTL_BIN_ACTIVE="$systemctl_bin"
    R10_CGROUP_ROOT_ACTIVE="${SL10_TEST_CGROUP_ROOT:-/sys/fs/cgroup}"
    R10_PROC_ROOT_ACTIVE="${SL10_TEST_PROC_ROOT:-/proc}"
    if [ "${SL10_RC11_R1_TEST_SYSTEMD_MODE:-0}" = "1" ]; then
      use_systemd=1
      systemd_run_bin="${SL10_SYSTEMD_RUN_BIN:-systemd-run}"
      expected_worker_uid="${SL10_RC11_R1_TEST_EXPECTED_WORKER_UID:-}"
      [ -n "${SL10_RC11_R1_TEST_EXPECTED_CMD_SUB:-}" ] && expected_cmd_sub="$SL10_RC11_R1_TEST_EXPECTED_CMD_SUB"
    fi
  fi

  local driver_start_sec="$SECONDS"
  local run_unit="mas-v4-sl10-rc11-r1-${run_id//[^0-9A-Za-z]/-}.service"
  if [ "$use_systemd" -eq 1 ]; then
    command -v "$systemd_run_bin" >/dev/null 2>&1 || run_fail 46 "SYSTEMD_RUN_REQUIRED" "$systemd_run_bin"
    command -v "$systemctl_bin" >/dev/null 2>&1 || run_fail 46 "SYSTEMCTL_REQUIRED" "$systemctl_bin"
    R10_WORKER_UNIT="$run_unit"
    local -a sd_cmd=(
      "$systemd_run_bin" --unit="$run_unit" --wait --pipe
      --uid=masv4-staging --gid=masv4-staging
      --slice="$RUNNER_SLICE" --property=KillMode=control-group --property=PrivateTmp=yes
      --property=MemoryMax=1536M --property=CPUQuota=200% --property=TasksMax=256
      --property="RuntimeMaxSec=${worker_max_sec}"
    )
    if [ "$test_mode" -eq 0 ]; then
      sd_cmd+=(
        --property="EnvironmentFile=${pfx}/etc/mas-v4-staging/staging-runtime.env"
        --property="EnvironmentFile=${pfx}/etc/mas-v4-staging/staging-admin.env"
      )
    else
      sd_cmd+=(--setenv=SL10_RC11_R1_TEST_MODE=1)
      [ "${SL10_RC11_R1_REQUIRE_CGROUP_CHECK:-0}" = "1" ] && sd_cmd+=(--setenv=SL10_RC11_R1_REQUIRE_CGROUP_CHECK=1)
      [ -n "${SL10_TEST_CGROUP_ROOT:-}" ] && sd_cmd+=(--setenv="SL10_TEST_CGROUP_ROOT=${SL10_TEST_CGROUP_ROOT}")
      [ -n "${SL10_TEST_PROC_CGROUP:-}" ] && sd_cmd+=(--setenv="SL10_TEST_PROC_CGROUP=${SL10_TEST_PROC_CGROUP}")
    fi
    sd_cmd+=(
      --setenv=SL10_RC11_R1_LOAD_AUTHORIZED=1 --setenv="SL10_RUN_ID=${run_id}" --setenv="SL10_RUN_DIR=${worker_io_dir}"
      --setenv="SL10_WORKSPACE=${ws_dir}" --setenv="SL10_PROFILE=${profile}" --setenv="SL10_ENDURANCE_SEC=${endurance_sec}"
      --setenv="SL10_SMOKE_ONLY=${smoke_only}" --setenv="SL10_EXPECTED_RELEASE=${RELEASE_ID}"
      --setenv="SL10_S13_DIAGNOSTICS=${s13_diagnostics}"
      --setenv="SL10_SAFETY_MAX_STALE_SEC=${safety_max_stale}"
      --setenv="SL10_PROD_SAFETY_STATE_FILE=${R10_STATE_FILE_ACTIVE}"
      --setenv="SL10_WINDOW_AUTHORITY_FILE=${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json"
      --setenv="SL10_RUN_DB_PROOF_FILE=${R10_DB_PROOF_FILE}"
      --setenv="SL10_CGROUP_GATE_FILE=${cgroup_gate_file}"
      --setenv="SL10_CGROUP_GATE_TIMEOUT_MS=${gate_timeout_ms}"
      --setenv="PATH=${PATH}"
      --working-directory="$ws_dir" "$node_bin" "$worker_host_session_mjs"
    )
    "${sd_cmd[@]}" &
    R10_LAUNCHER_PID="$!"

    # Bounded startup synchronization: resolve authoritative transient service MainPID & ControlGroup
    # from systemd (NEVER conflating R10_LAUNCHER_PID with R10_SERVICE_MAIN_PID).
    local sync_start="$SECONDS" synced=0 cg_chk="" cg_c_rc=0
    local seen_exec=0 pending_logged=0 observed_pid="" launcher_rc=0 startup_detail=""
    while true; do
      if r10_query_systemd_unit_props "$systemctl_bin" "$R10_WORKER_UNIT"; then
        r10_classify_systemd_worker_startup "$R10_WORKER_UNIT" "$seen_exec"
        seen_exec="$R10_SD_STARTUP_SEEN_EXEC"
        startup_detail="unit=${R10_WORKER_UNIT}|load=${R10_SD_LOAD}|active=${R10_SD_ACTIVE}|sub=${R10_SD_SUB}|result=${R10_SD_RESULT}|execStatus=${R10_SD_EXEC_STATUS}|execStartMono=${R10_SD_EXEC_START_MONOTONIC:-unknown}|execExitMono=${R10_SD_EXEC_EXIT_MONOTONIC:-unknown}"
        case "$R10_SD_STARTUP_STATE" in
          TERMINATED) run_fail 46 "WORKER_TERMINATED_BEFORE_CGROUP_VERIFIED" "$startup_detail" ;;
          LAUNCH_FAILED) run_fail 46 "WORKER_SYSTEMD_LAUNCH_FAILED" "$startup_detail" ;;
          INVALID) run_fail 46 "WORKER_SYSTEMD_STARTUP_STATE_INVALID" "$startup_detail" ;;
          PENDING)
            if [ "$pending_logged" -eq 0 ] && [ "$R10_SD_LOAD" = loaded ] && [ "$R10_SD_ACTIVE" = inactive ]; then
              emit_kv "WORKER_STARTUP_PENDING" "$startup_detail"
              pending_logged=1
            fi ;;
        esac
        if [ "$R10_SD_STARTUP_STATE" = VERIFY ] && kill -0 "$R10_LAUNCHER_PID" 2>/dev/null; then
          observed_pid="$R10_SD_MAIN_PID"
          cg_c_rc=0
          cg_chk="$(r10_verify_systemd_service_cgroup_and_identity \
            "$systemctl_bin" "$R10_WORKER_UNIT" "$RUNNER_SLICE" "$R10_LAUNCHER_PID" \
            "$worker_max_sec" "$expected_worker_user" "$expected_worker_uid" "$expected_cmd_sub" \
            "$R10_CGROUP_ROOT_ACTIVE" "$R10_PROC_ROOT_ACTIVE" 1610612736 200 256 "$observed_pid")" || cg_c_rc=$?
          if [ "$cg_c_rc" -eq 0 ]; then
            R10_SERVICE_MAIN_PID="$(awk -F'|' '{for(i=1;i<=NF;i++) if($i~/^mainPid=/){sub(/^mainPid=/,"",$i); print $i; exit}}' <<<"$cg_chk")"
            R10_SERVICE_STARTTIME="$(awk -F'|' '{for(i=1;i<=NF;i++) if($i~/^starttime=/){sub(/^starttime=/,"",$i); print $i; exit}}' <<<"$cg_chk")"
            R10_SERVICE_CGROUP="$(awk -F'|' '{for(i=1;i<=NF;i++) if($i~/^cgroup=/){sub(/^cgroup=/,"",$i); print $i; exit}}' <<<"$cg_chk")"
            [ -n "$R10_SERVICE_MAIN_PID" ] && [ -n "$R10_SERVICE_STARTTIME" ] && [ -n "$R10_SERVICE_CGROUP" ] || run_fail 46 "WORKER_VERIFIED_IDENTITY_PARSE_FAILED" "$cg_chk"
            emit_kv "WORKER_IDENTITY_VERIFIED" "$cg_chk"
            synced=1
            break
          elif [ "$cg_c_rc" -eq 47 ]; then
            run_fail 46 "WORKER_TERMINATED_BEFORE_CGROUP_VERIFIED" "$cg_chk"
          else
            # If /proc disappeared due to sudden exit, re-check unit state before failing
            if r10_query_systemd_unit_props "$systemctl_bin" "$R10_WORKER_UNIT" && { [ "$R10_SD_ACTIVE" = "inactive" ] || [ "$R10_SD_ACTIVE" = "failed" ]; }; then
              run_fail 46 "WORKER_TERMINATED_BEFORE_CGROUP_VERIFIED" "active=${R10_SD_ACTIVE}|result=${R10_SD_RESULT}|execStatus=${R10_SD_EXEC_STATUS}"
            fi
            run_fail 46 "WORKER_CGROUP_VERIFICATION_FAILED" "$cg_chk"
          fi
        fi
      fi
      if ! kill -0 "$R10_LAUNCHER_PID" 2>/dev/null; then
        wait "$R10_LAUNCHER_PID" 2>/dev/null || launcher_rc=$?
        if [ "$seen_exec" -eq 0 ] && [ "$launcher_rc" -gt 0 ] && [ "$launcher_rc" -lt 128 ]; then
          run_fail 46 "WORKER_SYSTEMD_LAUNCH_FAILED" "unit=${R10_WORKER_UNIT}|launcherExit=${launcher_rc}"
        fi
        run_fail 46 "WORKER_LAUNCHER_EXITED_BEFORE_CGROUP_READY" "unit=${R10_WORKER_UNIT}|launcherExit=${launcher_rc}|${startup_detail:-snapshot=unavailable}"
      fi
      if [ $((SECONDS - sync_start)) -ge "$startup_timeout_sec" ]; then
        run_fail 46 "WORKER_STARTUP_SYNC_TIMEOUT" "unit=${R10_WORKER_UNIT}|load=${R10_SD_LOAD:-UNKNOWN}|active=${R10_SD_ACTIVE:-UNKNOWN}|mainPid=${R10_SD_MAIN_PID:-0}"
      fi
      sleep 0.15
    done
    [ "$synced" -eq 1 ] || run_fail 46 "WORKER_STARTUP_SYNC_FAILED" "$R10_WORKER_UNIT"
  elif [ "${SL10_RC11_R1_TEST_LOCAL_NO_SYSTEMD:-0}" = "1" ]; then
    local -a w_launch=("$node_bin" "$worker_host_session_mjs")
    [ "$worker_entry" = "__TEST_WORKER_CMD__" ] && w_launch=(bash -c "$SL10_RC11_R1_TEST_WORKER_CMD")
    if command -v setsid >/dev/null 2>&1; then
      SL10_RC11_R1_LOAD_AUTHORIZED=1 SL10_RUN_ID="$run_id" SL10_RUN_DIR="$worker_io_dir" \
        SL10_WORKSPACE="$ws_dir" SL10_PROFILE="$profile" SL10_ENDURANCE_SEC="$endurance_sec" SL10_S13_DIAGNOSTICS="$s13_diagnostics" \
        SL10_SMOKE_ONLY="$smoke_only" SL10_EXPECTED_RELEASE="$RELEASE_ID" \
        SL10_SAFETY_MAX_STALE_SEC="$safety_max_stale" \
        SL10_PROD_SAFETY_STATE_FILE="$R10_STATE_FILE_ACTIVE" \
        SL10_WINDOW_AUTHORITY_FILE="${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" \
        SL10_RUN_DB_PROOF_FILE="$R10_DB_PROOF_FILE" SL10_RC11_R1_TEST_MODE=1 \
        setsid "${w_launch[@]}" &
    else
      SL10_RC11_R1_LOAD_AUTHORIZED=1 SL10_RUN_ID="$run_id" SL10_RUN_DIR="$worker_io_dir" \
        SL10_WORKSPACE="$ws_dir" SL10_PROFILE="$profile" SL10_ENDURANCE_SEC="$endurance_sec" SL10_S13_DIAGNOSTICS="$s13_diagnostics" \
        SL10_SMOKE_ONLY="$smoke_only" SL10_EXPECTED_RELEASE="$RELEASE_ID" \
        SL10_SAFETY_MAX_STALE_SEC="$safety_max_stale" \
        SL10_PROD_SAFETY_STATE_FILE="$R10_STATE_FILE_ACTIVE" \
        SL10_WINDOW_AUTHORITY_FILE="${R10_RUN_DIR_ACTIVE}/exam-free-window-authority.json" \
        SL10_RUN_DB_PROOF_FILE="$R10_DB_PROOF_FILE" SL10_RC11_R1_TEST_MODE=1 \
        "${w_launch[@]}" &
    fi
    R10_LAUNCHER_PID="$!"
    local w_pgid=""
    w_pgid="$(ps -o pgid= -p "$R10_LAUNCHER_PID" 2>/dev/null | tr -dc '0-9' || true)"
    printf '%s\n' "${w_pgid:-$R10_LAUNCHER_PID}" > "$R10_WORKER_PGID_FILE"
    if [ "${SL10_RC11_R1_REQUIRE_CGROUP_CHECK:-0}" = "1" ]; then
      local cg_chk="" cg_c_rc=0
      cg_chk="$(r10_verify_pid_cgroup_slice "$R10_LAUNCHER_PID" "$RUNNER_SLICE" \
        "${SL10_TEST_WORKER_PROC_CGROUP:-/proc/${R10_LAUNCHER_PID}/cgroup}" \
        "$R10_CGROUP_ROOT_ACTIVE" 1610612736 200 256)" || cg_c_rc=$?
      [ "$cg_c_rc" -eq 0 ] || run_fail 46 "WORKER_CGROUP_VERIFICATION_FAILED" "$cg_chk"
    fi
  else
    run_fail 46 "SYSTEMD_RUN_REQUIRED" ""
  fi

  # Independent background watchdog running FRESH bounded authoritative queries (never refreshes stale timestamps)
  local wd_abort_flag="${R10_RUN_DIR_ACTIVE}/watchdog.aborted"
  local wd_tick_file="${R10_RUN_DIR_ACTIVE}/watchdog.tick_epoch"
  local wd_pid_file="${R10_RUN_DIR_ACTIVE}/watchdog.pid"
  local wd_interval="${SL10_RC11_R1_WATCHDOG_SEC_OVERRIDE:-$R10_WATCHDOG_INTERVAL}"
  local wd_start_ep; wd_start_ep="$(date -u '+%s')"
  printf '%s\n' "$wd_start_ep" > "${wd_tick_file}.tmp" && mv -f -- "${wd_tick_file}.tmp" "$wd_tick_file"
  (
    w_sleep_pid=""
    trap '[ -n "$w_sleep_pid" ] && kill "$w_sleep_pid" 2>/dev/null || true; exit 0' TERM INT
    while kill -0 "$R10_LAUNCHER_PID" 2>/dev/null; do
      sleep "$wd_interval" &
      w_sleep_pid="$!"
      wait "$w_sleep_pid" 2>/dev/null || true
      w_sleep_pid=""
      kill -0 "$R10_LAUNCHER_PID" 2>/dev/null || break
      local w_rc=0 w_json=""
      r10_run_single_tx_continuity_psql "$prod_host" "$prod_port" "$prod_db" "$prod_user" 15 "$prod_auth" "postgres" "L42_PROD" 16 "$stg_sysid_forb" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || w_rc=$?
      w_json="$(r10_build_bound_safety_state_json "$run_id" "$profile" "WATCHDOG_TICK" "$obs_prov" "$prod_db")"
      if [ "${SL10_RC11_R1_TEST_HANG_WATCHDOG:-0}" = "1" ]; then
        sleep "${SL10_RC11_R1_TEST_HANG_SEC:-15}" &
        w_sleep_pid="$!"
        wait "$w_sleep_pid" 2>/dev/null || break
        w_sleep_pid=""
      fi
      if ! r10_write_safety_state_atomic "$R10_STATE_FILE_ACTIVE" "$w_json" 0640 "$worker_grp"; then
        printf 'STATE_WRITE_FAILED\n' > "$wd_abort_flag" 2>/dev/null || true; exit 35
      fi
      local tick_now; tick_now="$(date -u '+%s')"
      printf '%s\n' "$tick_now" > "${wd_tick_file}.tmp" 2>/dev/null && mv -f -- "${wd_tick_file}.tmp" "$wd_tick_file" 2>/dev/null || true
      if [ "$w_rc" -ne 0 ] || [ "$R10_CONT_STATE" != "INACTIVE" ]; then
        printf '%s|%s\n' "$R10_CONT_STATE" "$R10_CONT_REASON" > "$wd_abort_flag" 2>/dev/null || true; exit 22
      fi
    done
    exit 0
  ) &
  R10_WATCHDOG_PID="$!"
  printf '%s\n' "$R10_WATCHDOG_PID" > "$wd_pid_file" 2>/dev/null || true

  # Release startup barrier ONLY AFTER mandatory systemd MainPID + cgroup verification and watchdog start!
  if [ "$use_systemd" -eq 1 ]; then
    [ ! -f "$wd_abort_flag" ] || run_fail 22 "WATCHDOG_SAFETY_ABORT" "$(cat "$wd_abort_flag" 2>/dev/null || echo UNKNOWN)"
    kill -0 "$R10_WATCHDOG_PID" 2>/dev/null || run_fail 24 "WATCHDOG_DIED_UNEXPECTEDLY" "before_cgroup_gate"
    [ -f "$wd_tick_file" ] || run_fail 25 "WATCHDOG_STALE_OBSERVATION" "tick_file_missing_before_cgroup_gate"
    kill -0 "$R10_LAUNCHER_PID" 2>/dev/null || run_fail 46 "WORKER_LAUNCHER_EXITED_BEFORE_CGROUP_READY" "before_cgroup_gate"
    [ "$(r10_read_proc_starttime "$R10_SERVICE_MAIN_PID" "$R10_PROC_ROOT_ACTIVE" || true)" = "$R10_SERVICE_STARTTIME" ] ||
      run_fail 46 "WORKER_IDENTITY_CHANGED_BEFORE_CGROUP_GATE" "mainPid=${R10_SERVICE_MAIN_PID}"
    local gate_json=""
    gate_json="$(printf '{"schemaVersion":"sl10-rc11-r1-cgroup-gate-v1","status":"VERIFIED","runId":"%s","unit":"%s","slice":"%s","controlGroup":"%s","verifiedMainPid":%s,"verifiedStartTime":"%s","issuedAtUtc":"%s"}' \
      "$(r10_json_escape "$run_id")" "$(r10_json_escape "$R10_WORKER_UNIT")" "$(r10_json_escape "$RUNNER_SLICE")" \
      "$(r10_json_escape "$R10_SERVICE_CGROUP")" "$R10_SERVICE_MAIN_PID" "$(r10_json_escape "$R10_SERVICE_STARTTIME")" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
    r10_write_safety_state_atomic "$cgroup_gate_file" "$gate_json" 0640 "$worker_grp" || run_fail 35 "CGROUP_GATE_WRITE_FAILED" ""
    emit_kv "WORKER_CGROUP_GATE_RELEASED" "unit=${R10_WORKER_UNIT}|mainPid=${R10_SERVICE_MAIN_PID}"
  fi

  # Independent parent supervision loop checking worker exit, watchdog death/hang, continuity abort & ongoing cgroup integrity
  local wd_stale_limit="${SL10_RC11_R1_WATCHDOG_STALE_SEC:-}"
  if [ -z "$wd_stale_limit" ]; then
    wd_stale_limit=$((wd_interval * 3 + 30))
    [ "$wd_stale_limit" -lt 120 ] && wd_stale_limit=120
  fi

  local last_known_ep="$wd_start_ep" last_cg_recheck_sec="$SECONDS"
  while kill -0 "$R10_LAUNCHER_PID" 2>/dev/null; do
    if [ -f "$wd_abort_flag" ]; then
      run_fail 22 "WATCHDOG_SAFETY_ABORT" "$(cat "$wd_abort_flag" 2>/dev/null || echo UNKNOWN)"
    fi
    if ! kill -0 "$R10_WATCHDOG_PID" 2>/dev/null; then
      local wd_rc=0; wait "$R10_WATCHDOG_PID" 2>/dev/null || wd_rc=$?
      [ -f "$wd_abort_flag" ] && run_fail 22 "WATCHDOG_SAFETY_ABORT" "$(cat "$wd_abort_flag" 2>/dev/null || echo UNKNOWN)"
      kill -0 "$R10_LAUNCHER_PID" 2>/dev/null && run_fail 24 "WATCHDOG_DIED_UNEXPECTEDLY" "wd_rc=${wd_rc}"
      break
    fi
    if [ ! -f "$wd_tick_file" ]; then
      run_fail 25 "WATCHDOG_STALE_OBSERVATION" "tick_file_missing"
    fi
    local last_ep now_ep age_ep
    last_ep="$(tr -dc '0-9' < "$wd_tick_file" 2>/dev/null || true)"
    if [[ "$last_ep" =~ ^[0-9]+$ ]] && [ "$last_ep" -gt 0 ]; then
      last_known_ep="$last_ep"
    fi
    now_ep="$(date -u '+%s')"
    age_ep=$((now_ep - last_known_ep))
    local driver_elapsed=$((SECONDS - driver_start_sec))
    if [ "$driver_elapsed" -ge "$driver_max_sec" ]; then
      r10_write_safety_state_atomic "${R10_RUN_DIR_ACTIVE}/driver-timeout.json" \
        "{\"schemaVersion\":\"sl10-rc11-r1-driver-timeout-v1\",\"runId\":\"${run_id}\",\"profile\":\"${profile}\",\"driverTimeout\":true,\"elapsedSec\":${driver_elapsed},\"driverMaxSec\":${driver_max_sec},\"workerMaxSec\":${worker_max_sec}}" 0640 || true
      emit_kv "DRIVER_TIMEOUT" "elapsed=${driver_elapsed}|driverMaxSec=${driver_max_sec}|workerMaxSec=${worker_max_sec}"
      run_fail 124 "DRIVER_TIMEOUT" "elapsed=${driver_elapsed}s>=driverMaxSec=${driver_max_sec}s"
    fi
    if [ "$age_ep" -gt "$wd_stale_limit" ]; then
      run_fail 25 "WATCHDOG_STALE_OBSERVATION" "age=${age_ep}s>limit=${wd_stale_limit}s"
    fi
    if [ "$use_systemd" -eq 1 ]; then
      if [ "$test_mode" -eq 1 ] || [ $((SECONDS - last_cg_recheck_sec)) -ge 1 ]; then
        last_cg_recheck_sec="$SECONDS"
        local cg_rt="" cg_r_rc=0
        cg_rt="$(r10_verify_systemd_service_cgroup_and_identity \
          "$systemctl_bin" "$R10_WORKER_UNIT" "$RUNNER_SLICE" "$R10_LAUNCHER_PID" \
          "$worker_max_sec" "$expected_worker_user" "$expected_worker_uid" "$expected_cmd_sub" \
          "$R10_CGROUP_ROOT_ACTIVE" "$R10_PROC_ROOT_ACTIVE" 1610612736 200 256 \
          "$R10_SERVICE_MAIN_PID" "$R10_SERVICE_STARTTIME")" || cg_r_rc=$?
        if [ "$cg_r_rc" -eq 47 ]; then
          break
        elif [ "$cg_r_rc" -ne 0 ]; then
          if ! kill -0 "$R10_LAUNCHER_PID" 2>/dev/null; then break; fi
          if r10_query_systemd_unit_props "$systemctl_bin" "$R10_WORKER_UNIT" && { [ "$R10_SD_ACTIVE" = "inactive" ] || [ "$R10_SD_ACTIVE" = "failed" ] || [ "$R10_SD_ACTIVE" = "deactivating" ]; }; then
            break
          fi
          run_fail 46 "MID_RUN_CGROUP_BREACH" "$cg_rt"
        fi
      fi
    elif [ "${SL10_RC11_R1_REQUIRE_CGROUP_CHECK:-0}" = "1" ]; then
      local cg_rt="" cg_r_rc=0
      cg_rt="$(r10_verify_pid_cgroup_slice "$R10_LAUNCHER_PID" "$RUNNER_SLICE" \
        "${SL10_TEST_WORKER_PROC_CGROUP:-/proc/${R10_LAUNCHER_PID}/cgroup}" \
        "$R10_CGROUP_ROOT_ACTIVE" 1610612736 200 256)" || cg_r_rc=$?
      [ "$cg_r_rc" -eq 0 ] || run_fail 46 "MID_RUN_CGROUP_BREACH" "$cg_rt"
    fi
    sleep 0.2
  done

  local w_exit=0
  wait "$R10_LAUNCHER_PID" 2>/dev/null || w_exit=$?
  if [ -n "$R10_WATCHDOG_PID" ] && kill -0 "$R10_WATCHDOG_PID" 2>/dev/null; then
    kill -TERM "$R10_WATCHDOG_PID" 2>/dev/null || true
    wait "$R10_WATCHDOG_PID" 2>/dev/null || true
  fi
  [ -f "$wd_abort_flag" ] && run_fail 22 "WATCHDOG_SAFETY_ABORT" "$(cat "$wd_abort_flag" 2>/dev/null || echo UNKNOWN)"

  if [ "$use_systemd" -eq 1 ]; then
    r10_query_systemd_unit_props "$systemctl_bin" "$R10_WORKER_UNIT" 2>/dev/null || true
    emit_kv "WORKER_UNIT_EXIT" "unit=${R10_WORKER_UNIT}|active=${R10_SD_ACTIVE:-UNKNOWN}|result=${R10_SD_RESULT:-UNKNOWN}|execCode=${R10_SD_EXEC_CODE:-UNKNOWN}|execStatus=${R10_SD_EXEC_STATUS:-UNKNOWN}|launcherRc=${w_exit}"
    if [ "$w_exit" -ne 0 ]; then
      run_fail "$w_exit" "WORKER_FAILED" "worker_rc=${w_exit}|result=${R10_SD_RESULT:-UNKNOWN}|execStatus=${R10_SD_EXEC_STATUS:-UNKNOWN}"
    fi
    if [ "$R10_SD_RESULT" != "success" ] || { [ -n "$R10_SD_EXEC_STATUS" ] && [ "$R10_SD_EXEC_STATUS" != "0" ]; }; then
      local eff_ec=1
      [[ "$R10_SD_EXEC_STATUS" =~ ^[0-9]+$ ]] && [ "$R10_SD_EXEC_STATUS" -gt 0 ] && [ "$R10_SD_EXEC_STATUS" -lt 256 ] && eff_ec="$R10_SD_EXEC_STATUS"
      run_fail "$eff_ec" "WORKER_UNIT_RESULT_FAILED" "result=${R10_SD_RESULT:-UNKNOWN}|execStatus=${R10_SD_EXEC_STATUS:-UNKNOWN}"
    fi
  elif [ "$w_exit" -ne 0 ]; then
    run_fail "$w_exit" "WORKER_FAILED" "worker_rc=${w_exit}"
  fi

  # Authoritative workload result validation (prevents systemd Result=success from masking missing/failed workload!)
  if [ "$worker_entry" != "__TEST_WORKER_CMD__" ]; then
    local res_json_f="${worker_io_dir}/session-result-rc11-r1.json"
    [ -f "$res_json_f" ] && [ ! -L "$res_json_f" ] || run_fail 1 "WORKER_RESULT_FILE_MISSING" "$res_json_f"
    local res_chk="" res_chk_rc=0
    res_chk="$("$R10_NODE_BIN_ACTIVE" -e '
      const fs = require("fs");
      const [p, expRun, isSystemd] = process.argv.slice(1);
      const r = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!r || typeof r !== "object" || r.runId !== expRun) {
        console.error("RESULT_RUN_ID_MISMATCH"); process.exit(1);
      }
      if (r.schemaVersion === "sl10-rc11-r1-session-envelope-v1") {
        const ec = Number(r.exitCode);
        if (!Number.isInteger(ec) || ec !== 0) {
          console.error("RESULT_ENVELOPE_NONZERO:" + r.status + ":" + ec);
          process.exit(Number.isInteger(ec) && ec > 0 && ec < 256 ? ec : 1);
        }
        console.log("RESULT_VERIFIED|status=" + r.status + "|exitCode=0");
      } else if (isSystemd === "1") {
        console.error("RESULT_ENVELOPE_SCHEMA_INVALID"); process.exit(1);
      } else {
        console.log("RESULT_VERIFIED|testSimple=1");
      }
    ' "$res_json_f" "$run_id" "$use_systemd" 2>&1)" || res_chk_rc=$?
    [ "$res_chk_rc" -eq 0 ] || run_fail "$res_chk_rc" "WORKER_RESULT_VALIDATION_FAILED" "$res_chk"
    emit_kv "WORKER_RESULT_VERIFIED" "$res_chk"
  fi
  return 0
}

cmd_inspect_quarantined_db() {
  local run_id="" db_name="" pfx="" stg_host="127.0.0.1" stg_port="55432"
  local prod_auth="sudo_unix_peer" prod_host="/var/run/postgresql" prod_port="5432" prod_db="mas_v4_prod" prod_user="postgres"
  local systemctl_bin="${SL10_SYSTEMCTL_BIN:-systemctl}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --run-id) run_id="${2-}"; shift 2 ;;
      --database) db_name="${2-}"; shift 2 ;;
      --root-prefix) pfx="${2-}"; shift 2 ;;
      --stg-host) stg_host="${2-127.0.0.1}"; shift 2 ;;
      --stg-port) stg_port="${2-55432}"; shift 2 ;;
      --prod-auth-mode) prod_auth="${2-}"; shift 2 ;;
      --prod-host) prod_host="${2-}"; shift 2 ;;
      --prod-port) prod_port="${2-}"; shift 2 ;;
      --prod-db) prod_db="${2-}"; shift 2 ;;
      --prod-user) prod_user="${2-}"; shift 2 ;;
      --systemctl-bin) systemctl_bin="${2-}"; shift 2 ;;
      *) printf 'QUARANTINE_INSPECT_ERROR|UNKNOWN_ARG|%s\n' "$1" >&2; return 2 ;;
    esac
  done

  r10_is_valid_run_id "$run_id" || { printf 'QUARANTINE_INSPECT_ERROR|INVALID_RUN_ID|%s\n' "$run_id" >&2; return 2; }
  r10_is_valid_disposable_db_name "$db_name" || { printf 'QUARANTINE_INSPECT_ERROR|REFUSED_PERMANENT_OR_INVALID_DB|%s\n' "$db_name" >&2; return 31; }
  [ "$stg_host" = "127.0.0.1" ] && [ "$stg_port" = "55432" ] || { printf 'QUARANTINE_INSPECT_ERROR|STAGING_ENDPOINT_MUST_BE_127_0_0_1_55432|%s:%s\n' "$stg_host" "$stg_port" >&2; return 31; }

  local test_mode=0
  if [ -n "$pfx" ]; then
    [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] || { printf 'QUARANTINE_INSPECT_ERROR|TEST_ROOT_PREFIX_FORBIDDEN\n' >&2; return 21; }
    pfx="$(r10_canon_path "$pfx" || true)"; [ -n "$pfx" ] && [ -d "$pfx" ] || { printf 'QUARANTINE_INSPECT_ERROR|INVALID_ROOT_PREFIX\n' >&2; return 11; }
    test_mode=1
  else
    local hn; hn="$(hostname -s 2>/dev/null || echo UNKNOWN)"
    [ "$hn" = "$EXPECTED_HOSTNAME" ] || { printf 'QUARANTINE_INSPECT_ERROR|HOST_IDENTITY_MISMATCH|%s\n' "$hn" >&2; return 20; }
  fi

  local node_info="" node_bin=""
  node_info="$(resolve_node24_path "$pfx" || true)"; node_bin="${node_info%%|*}"
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || { printf 'QUARANTINE_INSPECT_ERROR|NODE24_MISSING\n' >&2; return 18; }

  local load_base="${pfx}${STAGING_LOAD_BASE}"
  local run_dir="${load_base}/${run_id}"
  local owner_ok="NO" proof_summary="ABSENT" res_summary="ABSENT" prov_ok="NO"
  if r10_verify_run_owned_dir "$load_base" "$run_dir" "$run_id" "$RUNNER_ID" >/dev/null 2>&1; then
    owner_ok="YES"
  fi
  local pf="${run_dir}/worker-io/.sl10-rc10-db-proof.json"
  local rf="${run_dir}/worker-io/session-result-rc11-r1.json"
  local ev_out=""
  ev_out="$("$node_bin" -e '
    const fs=require("fs");
    const [pf, rf, expRun, expDb, expRunner, expRel] = process.argv.slice(1);
    let pOk=false, rOk=false, migCnt=-1, pDesc="ABSENT", rDesc="ABSENT", pTag="";
    try {
      if (fs.existsSync(pf) && !fs.lstatSync(pf).isSymbolicLink()) {
        const p = JSON.parse(fs.readFileSync(pf,"utf8"));
        pOk = p && p.databaseName===expDb && p.runnerId===expRunner && p.releaseId===expRel && (p.phase==="CREATED" || p.phase==="RESERVED");
        pTag = String(p.dbCommentTag||"");
        pDesc = `phase=${p.phase||""}|db=${p.databaseName||""}|sysid=${p.verifiedClusterSysId||"EMPTY"}|oid=${p.pgDatabaseOid||"EMPTY"}|nonce=${p.runNonce?"PRESENT":"ABSENT"}`;
      }
    } catch (e) { pDesc = "INVALID_JSON"; }
    try {
      if (fs.existsSync(rf) && !fs.lstatSync(rf).isSymbolicLink()) {
        const r = JSON.parse(fs.readFileSync(rf,"utf8"));
        migCnt = Number(r?.bootstrapSteps?.migrationsAppliedCount ?? -1);
        rOk = r && r.runId===expRun && r.databaseName===expDb && r.runnerId===expRunner && r.releaseId===expRel && r.bootstrapSteps?.disposableDbCreated===true && r.cleanupOutcome?.quarantined===true;
        rDesc = `status=${r.status||""}|db=${r.databaseName||""}|created=${Boolean(r.bootstrapSteps?.disposableDbCreated)}|migApplied=${migCnt}|quarantined=${Boolean(r.cleanupOutcome?.quarantined)}`;
      }
    } catch (e) { rDesc = "INVALID_JSON"; }
    console.log([pOk?"YES":"NO", rOk?"YES":"NO", String(migCnt), pDesc, rDesc, pTag].join("\x1f"));
  ' "$pf" "$rf" "$run_id" "$db_name" "$RUNNER_ID" "$RELEASE_ID" 2>/dev/null || true)"
  local p_ok="NO" r_ok="NO" mig_applied="-1" proof_tag=""
  IFS=$'\x1f' read -r p_ok r_ok mig_applied proof_summary res_summary proof_tag <<<"$ev_out"
  [ "$owner_ok" = "YES" ] && [ "$p_ok" = "YES" ] && [ "$r_ok" = "YES" ] && prov_ok="YES"

  local pg_bs_pw="${MAS_PG_BOOTSTRAP_PASSWORD:-}"
  [ -z "$pg_bs_pw" ] && pg_bs_pw="$(r10_read_staging_admin_bootstrap_pw "$pfx" || true)"
  [ -n "$pg_bs_pw" ] || { printf 'QUARANTINE_INSPECT_ERROR|STAGING_ADMIN_CREDENTIAL_UNREADABLE\n' >&2; return 16; }

  local q_meta="" live_sysid="" live_port="" db_exists="NO" db_oid="" db_owner="" db_comment="" active_conns="0"
  q_meta="$(PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -t -A -F '|' -h "$stg_host" -p "$stg_port" -d postgres -U postgres -c \
    "BEGIN TRANSACTION READ ONLY; SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()), current_setting('port'), COALESCE((SELECT 'YES|' || d.oid::text || '|' || pg_catalog.pg_get_userbyid(d.datdba) || '|' || COALESCE(pg_catalog.shobj_description(d.oid,'pg_database'),'') FROM pg_catalog.pg_database d WHERE d.datname='${db_name}'), 'NO|||'), COALESCE((SELECT count(*)::text FROM pg_catalog.pg_stat_activity WHERE datname='${db_name}'), '0'); COMMIT;" 2>/dev/null || true)"
  IFS='|' read -r live_sysid live_port db_exists db_oid db_owner db_comment active_conns <<<"$q_meta"
  [ -n "$live_sysid" ] && [ "$live_port" = "55432" ] || { printf 'QUARANTINE_INSPECT_ERROR|STAGING_PG_QUERY_FAILED|%s\n' "$q_meta" >&2; return 22; }

  local user_tables="-1" mas_meta_tables="-1" public_tables="-1"
  if [ "$db_exists" = "YES" ]; then
    local q_tbl=""
    q_tbl="$(PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -t -A -F '|' -h "$stg_host" -p "$stg_port" -d "$db_name" -U postgres -c \
      "BEGIN TRANSACTION READ ONLY; SELECT count(*) FILTER (WHERE schemaname NOT IN ('pg_catalog','information_schema'))::text, count(*) FILTER (WHERE schemaname = 'mas_meta')::text, count(*) FILTER (WHERE schemaname = 'public')::text FROM pg_catalog.pg_tables; COMMIT;" 2>/dev/null || true)"
    IFS='|' read -r user_tables mas_meta_tables public_tables <<<"$q_tbl"
  fi

  local prod_rc=0
  r10_run_single_tx_continuity_psql "$prod_host" "$prod_port" "$prod_db" "$prod_user" 15 "$prod_auth" "postgres" "L42_PROD" 16 "$live_sysid" 3000 1500 12 300 0 "${SL10_PSQL_BIN:-psql}" || prod_rc=$?
  local prod_ok="NO"
  [ "$prod_rc" -eq 0 ] && [ "$R10_CONT_STATE" = "INACTIVE" ] && [ "$R10_CONT_SYSID" != "$live_sysid" ] && prod_ok="YES"

  local active_units="0"
  if command -v "$systemctl_bin" >/dev/null 2>&1; then
    active_units="$("$systemctl_bin" list-units 'mas-v4-sl10-rc11-r1-*.service' --state=running --no-legend --plain 2>/dev/null | grep -c 'mas-v4-sl10-rc11-r1-' || true)"
  fi

  local table_ok="NO"
  if [ "$db_exists" = "YES" ]; then
    if [ "$mig_applied" = "0" ] && [ "$user_tables" = "0" ]; then
      table_ok="YES"
    elif [ -n "$proof_tag" ] && [ "$db_comment" = "$proof_tag" ]; then
      table_ok="YES"
    fi
  fi

  local rec_elig="NO" rec_reason="READY"
  if [ "$db_exists" != "YES" ]; then rec_reason="DATABASE_NOT_FOUND_ON_STAGING_55432"
  elif [ "$prov_ok" != "YES" ]; then rec_reason="RUN_PROVENANCE_INCOMPLETE_OR_MISMATCHED"
  elif [ "$prod_ok" != "YES" ]; then rec_reason="PROD_CONTINUITY_NOT_INACTIVE"
  elif [ "${active_units:-0}" != "0" ]; then rec_reason="ACTIVE_RUNNER_SERVICE_PRESENT"
  elif [ "$db_owner" != "postgres" ]; then rec_reason="UNEXPECTED_DB_OWNER:${db_owner}"
  elif [ "${active_conns:-1}" != "0" ]; then rec_reason="ACTIVE_CONNECTIONS_PRESENT:${active_conns}"
  elif [ "$table_ok" != "YES" ]; then rec_reason="UNEXPECTED_TABLE_STATE:mig=${mig_applied},tables=${user_tables}"
  else rec_elig="YES"; fi

  emit_kv "QUARANTINE_INSPECT_MODE" "READ_ONLY_ZERO_MUTATION"
  emit_kv "INSPECTED_RUN_ID" "$run_id"
  emit_kv "INSPECTED_DATABASE" "$db_name"
  emit_kv "INSPECTED_STAGING_PORT" "$live_port"
  emit_kv "INSPECTED_STAGING_SYSID" "$live_sysid"
  emit_kv "INSPECTED_PROD_SYSID" "${R10_CONT_SYSID:-UNKNOWN}"
  emit_kv "INSPECTED_PROD_CONTINUITY" "${R10_CONT_STATE:-UNKNOWN}|${R10_CONT_REASON:-UNKNOWN}"
  emit_kv "INSPECTED_ACTIVE_RUNNER_UNITS" "${active_units:-0}"
  emit_kv "INSPECTED_RUN_DIR_OWNER_MARKER" "$owner_ok"
  emit_kv "INSPECTED_DB_PROOF" "$proof_summary"
  emit_kv "INSPECTED_SESSION_RESULT" "$res_summary"
  emit_kv "INSPECTED_RUN_DIR_PROVENANCE" "$prov_ok"
  emit_kv "INSPECTED_DB_EXISTS" "$db_exists"
  emit_kv "INSPECTED_DB_OID" "${db_oid:-NONE}"
  emit_kv "INSPECTED_DB_OWNER" "${db_owner:-NONE}"
  emit_kv "INSPECTED_DB_COMMENT" "${db_comment:-NONE}"
  emit_kv "INSPECTED_DB_ACTIVE_CONNS" "${active_conns:-0}"
  emit_kv "INSPECTED_DB_USER_TABLES" "total=${user_tables}|mas_meta=${mas_meta_tables}|public=${public_tables}"
  emit_kv "RECOVERY_ELIGIBLE" "${rec_elig}|${rec_reason}"
  emit_kv "PRODUCTION_DEPLOYMENT" "NO-GO"
  [ "$rec_elig" = "YES" ] && return 0
  return 31
}

cmd_recover_quarantined_db() {
  local run_id="" db_name="" exp_sysid="" exp_oid="" win_file="" confirm_tok="" pfx="" stg_host="127.0.0.1" stg_port="55432"
  local prod_auth="sudo_unix_peer" prod_host="/var/run/postgresql" prod_port="5432" prod_db="mas_v4_prod" prod_user="postgres"
  local systemctl_bin="${SL10_SYSTEMCTL_BIN:-systemctl}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --run-id) run_id="${2-}"; shift 2 ;;
      --database) db_name="${2-}"; shift 2 ;;
      --expected-staging-sysid) exp_sysid="${2-}"; shift 2 ;;
      --expected-db-oid) exp_oid="${2-}"; shift 2 ;;
      --window-authority-file) win_file="${2-}"; shift 2 ;;
      --confirm-quarantine-recovery) confirm_tok="${2-}"; shift 2 ;;
      --root-prefix) pfx="${2-}"; shift 2 ;;
      --stg-host) stg_host="${2-127.0.0.1}"; shift 2 ;;
      --stg-port) stg_port="${2-55432}"; shift 2 ;;
      --prod-auth-mode) prod_auth="${2-}"; shift 2 ;;
      --prod-host) prod_host="${2-}"; shift 2 ;;
      --prod-port) prod_port="${2-}"; shift 2 ;;
      --prod-db) prod_db="${2-}"; shift 2 ;;
      --prod-user) prod_user="${2-}"; shift 2 ;;
      --systemctl-bin) systemctl_bin="${2-}"; shift 2 ;;
      *) printf 'QUARANTINE_RECOVERY_BLOCKED|UNKNOWN_ARG|%s\n' "$1" >&2; return 2 ;;
    esac
  done

  [ "${SL10_RC11_R1_QUARANTINE_RECOVERY_AUTHORIZED:-0}" = "1" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|AUTH_ENV_REQUIRED\n' >&2; return 21; }
  [ "$confirm_tok" = "EXACT_STAGING_55432_ONLY" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|CONFIRM_TOKEN_REQUIRED\n' >&2; return 21; }
  r10_is_valid_run_id "$run_id" || { printf 'QUARANTINE_RECOVERY_BLOCKED|INVALID_RUN_ID|%s\n' "$run_id" >&2; return 2; }
  r10_is_valid_disposable_db_name "$db_name" || { printf 'QUARANTINE_RECOVERY_BLOCKED|REFUSED_PERMANENT_OR_INVALID_DB|%s\n' "$db_name" >&2; return 31; }
  [[ "$exp_sysid" =~ ^[0-9]{10,25}$ ]] || { printf 'QUARANTINE_RECOVERY_BLOCKED|INVALID_EXPECTED_SYSID|%s\n' "$exp_sysid" >&2; return 2; }
  [[ "$exp_oid" =~ ^[0-9]+$ ]] || { printf 'QUARANTINE_RECOVERY_BLOCKED|INVALID_EXPECTED_OID|%s\n' "$exp_oid" >&2; return 2; }
  [ "$stg_host" = "127.0.0.1" ] && [ "$stg_port" = "55432" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|STAGING_ENDPOINT_MUST_BE_127_0_0_1_55432|%s:%s\n' "$stg_host" "$stg_port" >&2; return 31; }

  local test_mode=0
  if [ -n "$pfx" ]; then
    [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|TEST_ROOT_PREFIX_FORBIDDEN\n' >&2; return 21; }
    pfx="$(r10_canon_path "$pfx" || true)"; [ -n "$pfx" ] && [ -d "$pfx" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|INVALID_ROOT_PREFIX\n' >&2; return 11; }
    test_mode=1
  else
    local hn; hn="$(hostname -s 2>/dev/null || echo UNKNOWN)"
    [ "$hn" = "$EXPECTED_HOSTNAME" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|HOST_IDENTITY_MISMATCH|%s\n' "$hn" >&2; return 20; }
  fi

  local node_info="" node_bin=""
  node_info="$(resolve_node24_path "$pfx" || true)"; node_bin="${node_info%%|*}"
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|NODE24_MISSING\n' >&2; return 18; }
  local contract_mjs="${R10_RUNNER_ROOT_CAND}/scripts/ci/sl10-rc11-r1-continuity-contract.mjs"
  [ -f "$contract_mjs" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|CONTRACT_MJS_MISSING\n' >&2; return 19; }

  [ -n "$win_file" ] && [ -f "$win_file" ] && [ ! -L "$win_file" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|WINDOW_AUTHORITY_MISSING\n' >&2; return 21; }
  local -a wargs=("$contract_mjs" --validate-window "$win_file" "$run_id")
  [ "$test_mode" -eq 1 ] && [ "${SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE:-0}" = "1" ] && wargs+=(--allow-synthetic)
  "$node_bin" "${wargs[@]}" >/dev/null || { printf 'QUARANTINE_RECOVERY_BLOCKED|WINDOW_AUTHORITY_REJECTED\n' >&2; return 21; }

  local insp_out="" insp_rc=0
  local -a iargs=(--run-id "$run_id" --database "$db_name" --stg-host "$stg_host" --stg-port "$stg_port" --prod-auth-mode "$prod_auth" --prod-host "$prod_host" --prod-port "$prod_port" --prod-db "$prod_db" --prod-user "$prod_user" --systemctl-bin "$systemctl_bin")
  [ -n "$pfx" ] && iargs+=(--root-prefix "$pfx")
  insp_out="$(cmd_inspect_quarantined_db "${iargs[@]}")" || insp_rc=$?
  printf '%s\n' "$insp_out"
  if [ "$insp_rc" -ne 0 ]; then
    printf 'QUARANTINE_RECOVERY_BLOCKED|PRECHECK_FAILED|rc=%s\n' "$insp_rc" >&2
    return "$insp_rc"
  fi

  local live_sysid="" live_oid=""
  live_sysid="$(awk -F'|' '$1=="INSPECTED_STAGING_SYSID"{print $2; exit}' <<<"$insp_out")"
  live_oid="$(awk -F'|' '$1=="INSPECTED_DB_OID"{print $2; exit}' <<<"$insp_out")"
  [ "$live_sysid" = "$exp_sysid" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|STAGING_SYSID_MISMATCH|expected=%s|actual=%s\n' "$exp_sysid" "$live_sysid" >&2; return 31; }
  [ "$live_oid" = "$exp_oid" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|DB_OID_MISMATCH|expected=%s|actual=%s\n' "$exp_oid" "$live_oid" >&2; return 31; }

  local pg_bs_pw="${MAS_PG_BOOTSTRAP_PASSWORD:-}"
  [ -z "$pg_bs_pw" ] && pg_bs_pw="$(r10_read_staging_admin_bootstrap_pw "$pfx" || true)"
  [ -n "$pg_bs_pw" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|STAGING_ADMIN_CREDENTIAL_UNREADABLE\n' >&2; return 16; }

  if ! PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -h "$stg_host" -p "$stg_port" -d postgres -U postgres -c "DROP DATABASE \"${db_name}\";" >/dev/null 2>&1; then
    printf 'QUARANTINE_RECOVERY_BLOCKED|DROP_DATABASE_FAILED|%s\n' "$db_name" >&2
    return 31
  fi

  local post_chk=""
  post_chk="$(PGPASSWORD="$pg_bs_pw" PGCONNECT_TIMEOUT=4 "${SL10_PSQL_BIN:-psql}" -w -X -q --no-psqlrc -t -A -F '|' -h "$stg_host" -p "$stg_port" -d postgres -U postgres -c \
    "SELECT (SELECT count(*)::text FROM pg_catalog.pg_database WHERE datname='${db_name}'), (SELECT count(*)::text FROM pg_catalog.pg_database WHERE datname IN ('mas_v4_sl2_dev','mas_v4_sl2_test'));" 2>/dev/null || true)"
  local rem_db="" prot_cnt=""
  IFS='|' read -r rem_db prot_cnt <<<"$post_chk"
  [ "$rem_db" = "0" ] || { printf 'QUARANTINE_RECOVERY_BLOCKED|POST_DROP_STILL_EXISTS|%s\n' "$post_chk" >&2; return 31; }

  local load_base="${pfx}${STAGING_LOAD_BASE}"
  local run_dir="${load_base}/${run_id}"
  local rd_cleaned="NO"
  if r10_safe_remove_run_owned_dir "$load_base" "$run_dir" "$run_id" "$RUNNER_ID"; then
    rd_cleaned="YES"
  else
    printf 'QUARANTINE_RECOVERY_BLOCKED|RUN_DIR_REMOVE_FAILED|%s\n' "$run_dir" >&2
    return 31
  fi

  emit_kv "QUARANTINE_RECOVERY" "SUCCESS|run_id=${run_id}|database=${db_name}|oid=${exp_oid}|sysid=${exp_sysid}|protectedStagingDbs=${prot_cnt:-UNKNOWN}|run_dir_cleaned=${rd_cleaned}"
  emit_kv "PRODUCTION_DEPLOYMENT" "NO-GO"
  return 0
}

cmd_self_test() {
  r10_is_valid_run_id "20261207T120000Z-rc11r1" || return 1
  r10_is_valid_run_id ".." && return 1
  printf '{"selfTest":"PASS","driverVersion":"%s","runnerId":"%s","releaseId":"%s","zeroMktemp":true,"zeroSyntheticInactive":true}\n' \
    "$DRIVER_VERSION" "$RUNNER_ID" "$RELEASE_ID"
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
R10_RUNNER_ROOT_CAND="$(cd "${SCRIPT_DIR}/../../../.." 2>/dev/null && pwd || true)"

r10_load_standalone_libs() {
  if [ "${R10_EMBEDDED_LIBS:-0}" != "1" ]; then
    local lib_name="" lib_path="" alt_path=""
    for lib_name in sl10-rc11-r1-continuity-lib.sh sl10-rc11-r1-safety-lib.sh; do
      lib_path="${R10_RUNNER_ROOT_CAND}/scripts/ci/${lib_name}"
      alt_path="${SCRIPT_DIR}/${lib_name}"
      if [ -f "$lib_path" ] && [ ! -L "$lib_path" ]; then
        :
      elif [ -f "$alt_path" ] && [ ! -L "$alt_path" ]; then
        lib_path="$alt_path"
      else
        printf 'ERROR|RC11_R1_LIB_MISSING|%s\n' "$lib_path" >&2; exit 19
      fi
      # shellcheck disable=SC1090
      . "$lib_path"
    done
  fi
}

main() {
  r10_load_standalone_libs
  local sub="${1-}"
  [ -z "$sub" ] && { echo "Usage: $0 <preflight|provision-staging|run|inspect-quarantined-db|recover-quarantined-db|--self-test> [args...]" >&2; return 2; }
  shift
  case "$sub" in
    --self-test) cmd_self_test "$@" ;;
    preflight) cmd_preflight "$@" ;;
    provision-staging) cmd_provision_staging "$@" ;;
    run) cmd_run "$@" ;;
    inspect-quarantined-db) cmd_inspect_quarantined_db "$@" ;;
    recover-quarantined-db) cmd_recover_quarantined_db "$@" ;;
    *) printf 'ERROR|UNKNOWN_SUBCOMMAND|%s\n' "$sub" >&2; return 2 ;;
  esac
}

main "$@"
