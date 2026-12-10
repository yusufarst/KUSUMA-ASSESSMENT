#!/usr/bin/env bash
# ==============================================================================
# KUSUMA ASSESSMENT - SL10-RC11-R1 Operational Safety Library (Sanitized)
# Run ID validation, symlink-free exclusive workspace, safe tar validation,
# live cgroup v2 hierarchy & limit enforcement, atomic writes, and verified teardown.
# Pure ASCII, LF-only, ZERO mktemp, ZERO recursive force-delete wildcards.
# ==============================================================================
if [ "${R10_SAFETY_LIB_LOADED:-0}" != "1" ]; then
R10_SAFETY_LIB_LOADED=1

R10_ATOMIC_SEQ=0

r10_sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" 2>/dev/null | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" 2>/dev/null | awk '{print tolower($1)}'
  else return 1; fi
}

r10_canon_path() {
  if command -v readlink >/dev/null 2>&1 && readlink -f / >/dev/null 2>&1; then readlink -f "$1" 2>/dev/null
  elif command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null
  else return 1; fi
}

r10_is_valid_run_id() {
  local rid="${1-}"
  [[ "$rid" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{4,62}[A-Za-z0-9]$ ]] || return 1
  case "$rid" in *..*|*/*|*\\*) return 1 ;; esac
  [ -n "${rid//./}" ]
}

STAGING_ETC_DIR="/etc/mas-v4-staging"
STAGING_RUNTIME_ENV="/etc/mas-v4-staging/staging-runtime.env"
STAGING_ADMIN_ENV="/etc/mas-v4-staging/staging-admin.env"

r10_is_test() { [ -n "$1" ] && [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ]; }
r10_uid() { id -u 2>/dev/null || echo "${1:-1000}"; }

r10_stat_meta_lookup() {
  local pfx="$1" ap="$2" rp="$3" ov="" cid par k="FILE" u="0" g="0" m="0600" rd="0" xr="0" st=""
  if r10_is_test "$pfx" && [ -n "${SL10_RC11_R1_TEST_STAT_FILE:-}" ] && [ -f "$SL10_RC11_R1_TEST_STAT_FILE" ]; then
    ov="$(awk -F'|' -v r="$rp" '$1==r{v=$2"|"$3"|"$4"|"$5"|"$6"|"$7} END{print v}' "$SL10_RC11_R1_TEST_STAT_FILE" 2>/dev/null || true)"
    [ -n "$ov" ] && { printf '%s' "$ov"; return 0; }
  fi
  if r10_is_test "$pfx" && [ -n "${SL10_RC11_R1_TEST_UID:-}" ]; then cid="$SL10_RC11_R1_TEST_UID"; else cid="$(r10_uid)"; fi
  [ -L "$ap" ] && { printf 'SYMLINK|0|0|0777|0|0'; return 0; }
  if [ ! -e "$ap" ]; then
    par="$(dirname "$ap")"
    [ -d "$par" ] && [ ! -L "$par" ] && [ "$cid" != "0" ] && [ ! -x "$par" ] && { printf 'EACCES_PARENT|0|0|0000|0|0'; return 0; }
    printf 'ABSENT|0|0|0000|0|0'; return 0
  fi
  [ -d "$ap" ] && k="DIR"
  ([ -r "$ap" ] || [ "$cid" = "0" ]) && rd="1"
  ([ -x "$ap" ] || [ "$cid" = "0" ]) && xr="1"
  command -v stat >/dev/null 2>&1 && st="$(stat -c '%u|%g|%a' "$ap" 2>/dev/null || true)"
  [ -n "$st" ] && IFS='|' read -r u g m <<<"$st"
  if r10_is_test "$pfx" && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]]; then
    u="0"; g="0"
    if [ "$k" = "DIR" ]; then m="0750"
    elif [[ "$rp" = *runtime.env ]]; then m="0640"
    else m="0600"; fi
  fi
  printf '%s|%s|%s|%s|%s|%s' "$k" "$u" "$g" "$m" "$rd" "$xr"
}

r10_eval_staging_env_pair_once() {
  local pfx="$1" etc="${1}${STAGING_ETC_DIR}" rt="${1}${STAGING_RUNTIME_ENV}" ad="${1}${STAGING_ADMIN_ENV}"
  local ek eu eg em er ex rk ru rg rm rr rx ak au ag am ar ax out="" rc=0
  pbad() { printf '%s|%s' "$1" "$2"; return "${3:-16}"; }
  IFS='|' read -r ek eu eg em er ex <<<"$(r10_stat_meta_lookup "$pfx" "$etc" "$STAGING_ETC_DIR")"
  [ "$ek" = "SYMLINK" ] && { pbad SYMLINK staging_etc_symlink 15; return $?; }
  [ "$ek" = "EACCES_PARENT" ] || { [ "$ek" = "DIR" ] && [ "$ex" = "0" ]; } && { pbad PERMISSION_DENIED etc_unsearchable; return $?; }
  IFS='|' read -r rk ru rg rm rr rx <<<"$(r10_stat_meta_lookup "$pfx" "$rt" "$STAGING_RUNTIME_ENV")"
  IFS='|' read -r ak au ag am ar ax <<<"$(r10_stat_meta_lookup "$pfx" "$ad" "$STAGING_ADMIN_ENV")"
  [ "$rk" = "SYMLINK" ] || [ "$ak" = "SYMLINK" ] && { pbad SYMLINK env_file_symlink 15; return $?; }
  [ "$rk" = "EACCES_PARENT" ] || [ "$ak" = "EACCES_PARENT" ] && { pbad PERMISSION_DENIED etc_unsearchable; return $?; }
  [ "$ek" = "ABSENT" ] && [ "$rk" = "ABSENT" ] && [ "$ak" = "ABSENT" ] && { pbad ABSENT etc_and_files_missing 40; return $?; }
  [ "$ek" != "DIR" ] && { pbad INVALID "etc_not_dir:$ek"; return $?; }
  [ "$rk" = "ABSENT" ] && [ "$ak" = "ABSENT" ] && { pbad ABSENT both_env_files_missing 40; return $?; }
  [ "$rk" = "ABSENT" ] || [ "$ak" = "ABSENT" ] && { pbad PARTIAL_ABSENT "runtime=$rk,admin=$ak" 40; return $?; }
  [ "$rk" = "FILE" ] && [ "$ak" = "FILE" ] || { pbad INVALID non_regular_env_file; return $?; }
  [ "$rr" = "1" ] && [ "$ar" = "1" ] || { pbad PERMISSION_DENIED env_unreadable; return $?; }
  local ne="0${em#0}" nrt="0${rm#0}" nad="0${am#0}"
  [ "$eu" = "0" ] && { [ "$ne" = "0750" ] || [ "$ne" = "0755" ]; } || { pbad INVALID "unsafe_etc_mode:$eu:$em"; return $?; }
  [ "$ru" = "0" ] && { [ "$nrt" = "0640" ] || [ "$nrt" = "0600" ]; } || { pbad INVALID "unsafe_runtime_mode:$ru:$rg:$nrt"; return $?; }
  [ "$au" = "0" ] && [ "$ag" = "0" ] && [ "$nad" = "0600" ] || { pbad INVALID "unsafe_admin_mode:$au:$ag:$nad"; return $?; }
  out="$(awk '
    function F(m){print "INVALID|"m; exit 16}
    function B(k,x){if(k in rt&&(rt[k]!~/^[0-9]+$/||rt[k]+0<1||rt[k]+0>x))F("bad_resource_limit")}
    NR==FNR{s=1} NR!=FNR{s=2} /^[[:space:]]*(#|$)/{next}
    {
      sub(/\r$/,""); eq=index($0,"="); if(eq<2)next; k=substr($0,1,eq-1); v=substr($0,eq+1)
      if(v~/(^|[^0-9])5432([^0-9]|$)|mas_v4_prod|asesmen\.sman1mlati\.sch\.id/ || (k~/PORT|DB_NAME/ && (v=="5432"||v=="mas_v4_prod")))F("targets_production:"k)
      if(s==1){if(k~/^MAS_PG_(BOOTSTRAP|MIGRATOR|MAINTENANCE)_PASSWORD$/)F("privileged_secret_in_runtime:"k); rt[k]=v} else ad[k]=v
    }
    END{
      if(rt["MAS_CLUSTER_ISOLATION_PROVIDER"]!="NATIVE_PG16_STAGING")F("bad_provider")
      if(rt["MAS_DB_HOST"]!="127.0.0.1"||rt["MAS_DB_PORT"]!="55432")F("bad_endpoint")
      if(rt["MAS_DB_RUNTIME_USER"]!="mas_app_runtime"||rt["NODE_ENV"]=="production")F("bad_runtime_identity")
      if(rt["MAS_DB_NAME"]!="mas_v4_sl2_dev"&&rt["MAS_DB_NAME"]!="mas_v4_sl2_test")F("bad_staging_db")
      B("MAS_DB_POOL_MAX",24); B("MAS_REALTIME_MAX_STREAMS",700); B("MAS_MEDIA_MAX_INFLIGHT_READS",48)
      r=rt["MAS_DB_RUNTIME_PASSWORD"]; c=rt["MAS_COOKIE_SECRET"]; b=ad["MAS_PG_BOOTSTRAP_PASSWORD"]; m=ad["MAS_PG_MIGRATOR_PASSWORD"]; t=ad["MAS_PG_MAINTENANCE_PASSWORD"]
      if(length(r)<16||length(c)<16||length(b)<16||length(m)<16||length(t)<16)F("missing_secret")
      if(r==b||r==m||r==t||b==m||b==t||m==t)F("runtime_admin_secret_reuse")
      print "READY|VALID_SPLIT_ENV"
    }' "$rt" "$ad" 2>/dev/null)" || rc=$?
  printf '%s' "${out:-INVALID|env_parse_failed}"
  return "$rc"
}

r10_sudo_ro_call() {
  local pfx="$1" fns="$2" vh="$3" body="$4" tag="$5" sb="sudo" sf="" ss=10 ok=0
  r10_is_test "$pfx" && [ -n "${SL10_SUDO_BIN:-}" ] && sb="$SL10_SUDO_BIN"
  if command -v "$sb" >/dev/null 2>&1; then
    if "$sb" -n true </dev/null >/dev/null 2>&1; then sf="-n"; ok=1
    elif [ "${R10_ALLOW_INTERACTIVE_SUDO:-0}" = "1" ] && { [ -t 0 ] || [ -n "${SSH_TTY:-}" ]; }; then ss=30; ok=1; fi
  fi
  [ "$ok" -eq 1 ] || return 126
  local fd="" th="" raw="" ec=0 nl=$'\n' ln="" vr="" vm=""
  local -a cp=("$sb")
  [ -n "$sf" ] && cp+=("$sf")
  cp+=(--)
  # shellcheck disable=SC2086
  fd="$(declare -f $fns 2>/dev/null || true)"; [ -n "$fd" ] || return 126
  if r10_is_test "$pfx"; then
    local ts="${SL10_RC11_R1_TEST_STAT_FILE:-}"
    [ "${SL10_RC11_R1_TEST_SUDO_STAT_FILE+1}" = "1" ] && ts="$SL10_RC11_R1_TEST_SUDO_STAT_FILE"
    th="$(printf 'export SL10_RC11_R1_TEST_ROOT_ALLOWED=1 SL10_RC11_R1_TEST_UID=0 SL10_RC11_R1_TEST_STAT_FILE=%q\n' "$ts")"
  else
    th="unset SL10_RC11_R1_TEST_ROOT_ALLOWED SL10_RC11_R1_TEST_UID SL10_RC11_R1_TEST_STAT_FILE SL10_RC11_R1_TEST_SUDO_STAT_FILE"
  fi
  local -a tw=(); command -v timeout >/dev/null 2>&1 && tw=(timeout -k 2 "$ss")
  raw="$("${tw[@]}" "${cp[@]}" bash -c "set -u${nl}${vh}${nl}${th}${nl}${fd}${nl}${body}${nl}" _ "$pfx")" || ec=$?
  [ "$ec" -eq 0 ] || return 126
  while IFS= read -r ln; do
    ln="${ln%$'\r'}"
    case "$ln" in "${tag}|"*)
      local r c m; r="${ln#${tag}|}"; c="${r%%|*}"; m="${r#*|}"
      [[ "$c" =~ ^[0-9]+$ ]] && [ -n "$m" ] && [ "$m" != "$r" ] && { vr="$c"; vm="$m"; } ;;
    esac
  done <<<"$raw"
  [ -n "$vr" ] && [ -n "$vm" ] || return 126
  printf '%s' "$vm"; return "$vr"
}

r10_inspect_staging_env_pair() {
  local pfx="${1:-}" out="" rc=0
  out="$(r10_eval_staging_env_pair_once "$pfx")" || rc=$?
  if [ "$rc" -eq 16 ] && [[ "$out" = PERMISSION_DENIED\|* ]] && [ "${R10_ENV_INSIDE_SUDO:-0}" != "1" ]; then
    local vh sr="" sc=0
    vh="$(printf 'export LC_ALL=C R10_ENV_INSIDE_SUDO=1\nSTAGING_ETC_DIR=%q\nSTAGING_RUNTIME_ENV=%q\nSTAGING_ADMIN_ENV=%q\n' "$STAGING_ETC_DIR" "$STAGING_RUNTIME_ENV" "$STAGING_ADMIN_ENV")"
    sr="$(r10_sudo_ro_call "$pfx" "r10_is_test r10_uid r10_stat_meta_lookup r10_eval_staging_env_pair_once" "$vh" 'ro="";rc=0;ro="$(r10_eval_staging_env_pair_once "${1:-}")"||rc=$?;printf "\nR10_EV|%s|%s\n" "$rc" "$ro"' R10_EV)" || sc=$?
    [ "$sc" -ne 126 ] && { printf '%s' "$sr"; return "$sc"; }
    printf 'PERMISSION_DENIED|sudo_env_inspection_denied'; return 16
  fi
  printf '%s' "$out"; return "$rc"
}

r10_eval_provision_and_runner_once() {
  local pfx="$1" nb="$2" ep="${3-}" ob="${1}/opt/mas-v4-staging" op="${1}${STAGING_OPT_CUR}" rc="${1}${STAGING_RUNNER_CUR}" lb="${1}${STAGING_LOAD_BASE}"
  local rp="${op}/PROVISION-RECEIPT-SL10-RC11-R1.json" mp="${op}/RELEASE-MANIFEST.json" PD="UNINSPECTABLE|PERMISSION_DENIED" k u g m r x k2 u2 g2 m2 r2 x2 mm="" c=0
  em() { printf '%s\x1f%s\x1f%s' "$1" "$2" "$3"; return "$4"; }
  pE() { em "$1|$2" "$1|$2" NO "$3"; }
  chkF() {
    IFS='|' read -r k u g m r x <<<"$(r10_stat_meta_lookup "$pfx" "$1" "$2")"
    [ "$k" = "ABSENT" ] && return 40; [ "$k" = "SYMLINK" ] && return 15
    [ "$k" = "EACCES_PARENT" ] || [ "$r" = "0" ] && return 16; [ "$k" = "FILE" ] || return 15
    mm="000${m}"; mm="${mm: -3}"; [ "$u" = "0" ] && [ $(( (8#${mm:1:1}&2)|(8#${mm:2:1}&2) )) -eq 0 ] || return 15
  }
  IFS='|' read -r k u g m r x <<<"$(r10_stat_meta_lookup "$pfx" "$ob" "/opt/mas-v4-staging")"
  [ "$k" = "SYMLINK" ] && { pE TAMPERED opt_sym 15; return $?; }
  [ "$k" = "EACCES_PARENT" ] || { [ "$k" = "DIR" ] && [ "$x" = "0" ]; } && { pE "$PD" opt_perm 16; return $?; }
  [ "$k" = "ABSENT" ] && { em NOT_PROVISIONED NOT_PROVISIONED NO 40; return $?; }
  IFS='|' read -r k u g m r x <<<"$(r10_stat_meta_lookup "$pfx" "$op" "$STAGING_OPT_CUR")"
  IFS='|' read -r k2 u2 g2 m2 r2 x2 <<<"$(r10_stat_meta_lookup "$pfx" "$rc" "$STAGING_RUNNER_CUR")"
  [ "$k" = "ABSENT" ] && [ "$k2" = "ABSENT" ] && { em NOT_PROVISIONED NOT_PROVISIONED NO 40; return $?; }
  [ "$k" = "EACCES_PARENT" ] || [ "$k2" = "EACCES_PARENT" ] && { pE "$PD" opt_perm 16; return $?; }
  local obc ro rr; obc="$(r10_canon_path "$ob" || printf '%s' "$ob")"
  ro="$(r10_canon_path "$op" || true)"; rr="$(r10_canon_path "$rc" || true)"
  [ -n "$ro" ] && [ -d "$ro" ] && [ -n "$rr" ] && [ -d "$rr" ] || { pE INVALID cur_bad 19; return $?; }
  case "$ro" in "${obc}/releases/"*) ;; *) pE TAMPERED rel_esc 15; return $? ;; esac
  case "$rr" in "${obc}/runners/"*) ;; *) pE TAMPERED run_esc 15; return $? ;; esac
  c=0; chkF "$rp" "${STAGING_OPT_CUR}/PROVISION-RECEIPT-SL10-RC11-R1.json" || c=$?
  [ "$c" -eq 40 ] && { em NOT_PROVISIONED NOT_PROVISIONED NO 40; return $?; }
  [ "$c" -eq 16 ] && { pE "$PD" receipt_perm 16; return $?; }
  [ "$c" -eq 0 ] || { pE TAMPERED "receipt:${u}:${m}" 15; return $?; }
  c=0; chkF "$mp" "${STAGING_OPT_CUR}/RELEASE-MANIFEST.json" || c=$?
  [ "$c" -eq 16 ] && { pE "$PD" manifest_perm 16; return $?; }
  [ "$c" -eq 0 ] && [ "$(r10_sha256_file "$mp" || true)" = "$RELEASE_MANIFEST_SHA256" ] || { pE TAMPERED manifest_sha 15; return $?; }
  [ -d "${ro}/apps/server/node_modules" ] && [ ! -L "${ro}/apps/server/node_modules" ] && [ -d "$lb" ] && [ ! -L "$lb" ] || { pE INVALID dirs_bad 19; return $?; }
  [ -n "$nb" ] && [ -x "$nb" ] || { pE INVALID node24_bad 18; return $?; }
  local ok=""
  ok="$("$nb" -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")),a=process.argv;console.log(r&&r.schemaVersion==="sl10-rc11-r1-receipt-v1"&&r.status==="COMPLETED"&&r.runnerId===a[2]&&r.releaseId===a[3]&&r.releaseSha256===a[4]&&r.releaseManifestSha256===a[5]&&r.candidateSha256===a[6]&&r.webTreeSha256===a[7]&&r.installedRunnerDir===a[8]&&(!r.installedReleaseDir||r.installedReleaseDir===a[9])&&r.closureFilesCount===10&&r.productionDeployment==="NO-GO"?"OK":"BAD")' "$rp" "$RUNNER_ID" "$RELEASE_ID" "$RELEASE_TAR_SHA256" "$RELEASE_MANIFEST_SHA256" "$CANDIDATE_TAR_SHA256" "$WEB_TREE_SHA256" "$rr" "$ro" 2>/dev/null || echo ERR)"
  [ "$ok" = "OK" ] || { pE INVALID receipt_bad 19; return $?; }
  local rv="VALID_COMPLETE|runner=${RUNNER_ID}|release=${RELEASE_ID}|manifest=${RELEASE_MANIFEST_SHA256}" f="" rf=""
  local pm="scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" pj="scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json"
  for rf in "${rr}/${pm}" "${rr}/${pj}" "${rr}/scripts/ci"/* "${rr}/scripts/ops/school-local/sl10"/*; do
    [ -e "$rf" ] || [ -L "$rf" ] || [ "$rf" = "${rr}/${pm}" ] || [ "$rf" = "${rr}/${pj}" ] || continue
    f="${rf#"${rr}/"}"; c=0; chkF "$rf" "${STAGING_RUNNER_CUR}/${f}" || c=$?
    [ "$c" -eq 16 ] && { em "$rv" "$PD|${f}" NO 16; return $?; }
    [ "$c" -eq 0 ] || { em "$rv" "TAMPERED|${f}:${k}:${u}:${m}" NO 15; return $?; }
  done
  local -a va=("${rr}/${pm}" --verify-installed-runner "$rr")
  [ -n "$pfx" ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && va+=(--skip-mode-check)
  "$nb" "${va[@]}" >/dev/null 2>&1 || { em "$rv" "TAMPERED|closure" NO 15; return $?; }
  [ -n "$ep" ] && [ "$(r10_sha256_file "${rr}/${pj}" || true)" != "$ep" ] && { em "$rv" "INVALID|RUNNER_UPDATE_REQUIRED|pin" NO 19; return $?; }
  em "$rv" "VERIFIED_IMMUTABLE_CLOSURE|files=10|pins=1" YES 0
}

r10_inspect_provision_and_runner() {
  local pfx="${1:-}" nb="${2:-}" ep="${3:-}" out="" rc=0
  out="$(r10_eval_provision_and_runner_once "$pfx" "$nb" "$ep")" || rc=$?
  if [ "$rc" -eq 16 ] && [ "${R10_PROV_INSIDE_SUDO:-0}" != "1" ]; then
    local vh="export LC_ALL=C R10_PROV_INSIDE_SUDO=1"$'\n' sr="" sc=0 v=""
    for v in STAGING_OPT_CUR STAGING_RUNNER_CUR STAGING_LOAD_BASE RUNNER_ID RELEASE_ID RELEASE_TAR_SHA256 RELEASE_MANIFEST_SHA256 CANDIDATE_TAR_SHA256 WEB_TREE_SHA256; do vh+="$(printf '%s=%q' "$v" "${!v}")"$'\n'; done
    vh+="$(printf 'R10_NB=%q\nR10_EP=%q' "$nb" "$ep")"$'\n'
    sr="$(r10_sudo_ro_call "$pfx" "r10_is_test r10_uid r10_sha256_file r10_canon_path r10_stat_meta_lookup r10_eval_provision_and_runner_once" "$vh" 'ro="";rc=0;ro="$(r10_eval_provision_and_runner_once "${1:-}" "$R10_NB" "$R10_EP")"||rc=$?;printf "\nR10_PV|%s|%s\n" "$rc" "$ro"' R10_PV)" || sc=$?
    [ "$sc" -ne 126 ] && { printf '%s' "$sr"; return "$sc"; }
    local d="UNINSPECTABLE|PERMISSION_DENIED|sudo_denied"; printf '%s\x1f%s\x1fNO' "$d" "$d"; return 16
  fi
  printf '%s' "$out"; return "$rc"
}

r10_prepend_path_front() {
  [ -n "${1:-}" ] && [ -d "$1" ] || return 1
  case "${PATH:-}:" in "${1}:"*) ;; *) PATH="${1}${PATH:+:${PATH}}" ;; esac
  export PATH
}

r10_exec_owner_mode_ok() {
  local pfx="$1" ap="$2" rp="$3" is_lnk="${4:-0}" ov="" u="" g="" m="" mm=""
  if r10_is_test "$pfx" && [ -n "${SL10_RC11_R1_TEST_STAT_FILE:-}" ] && [ -f "$SL10_RC11_R1_TEST_STAT_FILE" ]; then
    ov="$(awk -F'|' -v r="$rp" '$1==r{v=$2"|"$3"|"$4"|"$5} END{print v}' "$SL10_RC11_R1_TEST_STAT_FILE" 2>/dev/null || true)"
  fi
  if [ -n "$ov" ]; then
    IFS='|' read -r _ u g m <<<"$ov"
  else
    r10_is_test "$pfx" && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]] && return 0
    command -v stat >/dev/null 2>&1 || return 1
    ov="$(stat -c '%u|%g|%a' "$ap" 2>/dev/null || true)"; [ -n "$ov" ] || return 1
    IFS='|' read -r u g m <<<"$ov"
  fi
  [ "$u" = "0" ] && [ "$g" = "0" ] || return 1
  if [ "$is_lnk" = "0" ]; then
    [[ "$m" =~ ^[0-7]{3,4}$ ]] || return 1
    mm="000${m}"; mm="${mm: -3}"
    [ $(( (8#${mm:1:1}&2)|(8#${mm:2:1}&2) )) -eq 0 ] || return 1
  fi
  return 0
}

r10_resolve_staging_node24() {
  local pfx="${1-}" rt="${1}/opt/mas-v4-staging/runtime" ne="${1}/opt/mas-v4-staging/runtime/node" rtr="" nr="" nb="" nbr="" v="" d="" rel=""
  for d in "${1}/opt" "${1}/opt/mas-v4-staging" "$rt"; do
    [ -d "$d" ] && [ ! -L "$d" ] || return 1
    rel="$d"; [ -n "$pfx" ] && rel="${d#"$pfx"}"
    r10_exec_owner_mode_ok "$pfx" "$d" "$rel" 0 || return 1
  done
  [ -L "$ne" ] && { r10_exec_owner_mode_ok "$pfx" "$ne" "/opt/mas-v4-staging/runtime/node" 1 || return 1; }
  rtr="$(r10_canon_path "$rt" || true)"; nr="$(r10_canon_path "$ne" || true)"
  [ -n "$rtr" ] && [ -n "$nr" ] && [ -d "$nr" ] && [ ! -L "$nr" ] && [ -d "${nr}/bin" ] && [ ! -L "${nr}/bin" ] || return 1
  [ "$nr" = "${rtr}/node" ] || [[ "$nr" = "${rtr}/"* ]] || return 1
  nb="${ne}/bin/node"; nbr="${nr}/bin/node"
  [ -f "$nbr" ] && [ ! -L "$nbr" ] && [ -x "$nbr" ] || return 1
  for d in "$nr" "${nr}/bin" "$nbr"; do
    rel="$d"; [ -n "$pfx" ] && rel="${d#"$pfx"}"
    r10_exec_owner_mode_ok "$pfx" "$d" "$rel" 0 || return 1
  done
  v="$("$nb" -v 2>/dev/null || true)"; [[ "$v" =~ ^v24\.[0-9]+\.[0-9]+$ ]] || return 1
  printf '%s|%s|%s' "$nb" "$v" "$nr"
}
# RC11_R1_PREFLIGHT_STOP_HERE

r10_is_valid_profile_and_duration() {
  local prof="${1-}"
  local sec="${2-}"
  local smoke_only="${3:-0}"
  if [ "$prof" = "Sustained500_90m" ]; then
    return 23
  fi
  case "$prof" in
    Ramp100|Ramp250|Ramp427|Operational12Room|Ramp500|Ramp750|Ramp850|Ramp1000|Mixed1000|StudentOnly1000|Endurance7200s) ;;
    *) return 2 ;;
  esac
  [[ "$sec" =~ ^[0-9]+$ ]] || return 2
  local min_s=60
  [ "$smoke_only" = "1" ] && min_s=1
  if [ "$sec" -lt "$min_s" ] || [ "$sec" -gt 7200 ]; then
    return 2
  fi
  if [ "$prof" = "Endurance7200s" ] && [ "$smoke_only" != "1" ] && [ "$sec" -ne 7200 ]; then
    return 2
  fi
  return 0
}

r10_assert_no_symlink_chain() {
  local root_dir="$1"
  local target_path="$2"
  local check_world_writable="${3:-1}"
  [ -n "$root_dir" ] && [ -n "$target_path" ] || return 10
  [ -e "$root_dir" ] && [ ! -L "$root_dir" ] && [ -d "$root_dir" ] || return 11
  local root_canon=""
  root_canon="$(r10_canon_path "$root_dir" || true)"
  [ -n "$root_canon" ] && [ "$root_canon" = "$root_dir" ] || return 12

  case "$target_path" in
    "$root_dir"|"$root_dir"/*) ;;
    *) return 13 ;;
  esac

  local cur="$root_dir"
  local rel="${target_path#"$root_dir"}"
  rel="${rel#/}"
  local old_ifs="$IFS"
  IFS='/'
  for seg in $rel; do
    [ -z "$seg" ] && continue
    [ "$seg" = "." ] || [ "$seg" = ".." ] && { IFS="$old_ifs"; return 14; }
    cur="${cur}/${seg}"
    if [ -L "$cur" ]; then
      IFS="$old_ifs"; return 15
    fi
    if [ -e "$cur" ] && [ "$check_world_writable" = "1" ] && command -v stat >/dev/null 2>&1; then
      local mode=""
      mode="$(stat -c '%a' "$cur" 2>/dev/null || true)"
      if [ -n "$mode" ]; then
        local last="${mode: -1}"
        if [ "$((8#$last & 2))" -ne 0 ]; then
          IFS="$old_ifs"; return 16
        fi
      fi
    fi
  done
  IFS="$old_ifs"
  return 0
}

r10_mkdir_0750() {
  local d="$1"
  if [ "${SL10_RC11_R1_TEST_ROOT_ALLOWED:-0}" = "1" ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]]; then
    mkdir "$d"
  else
    mkdir -m 0750 "$d"
  fi
}

r10_create_exclusive_run_dir() {
  local base_dir="$1"
  local run_id="$2"
  local owner_tag="$3"
  r10_is_valid_run_id "$run_id" || return 2
  r10_assert_no_symlink_chain "$base_dir" "$base_dir" 1 || return 11
  local run_dir="${base_dir}/${run_id}"
  if [ -e "$run_dir" ] || [ -L "$run_dir" ]; then
    return 17
  fi
  r10_mkdir_0750 "$run_dir" || return 18
  local canon_dir=""
  canon_dir="$(r10_canon_path "$run_dir" || true)"
  if [ "$canon_dir" != "$run_dir" ]; then
    rmdir "$run_dir" 2>/dev/null || true
    return 19
  fi
  local marker="${run_dir}/.sl10-run-owner.json"
  (umask 0137 && printf '{"runId":"%s","ownerTag":"%s","canonicalPath":"%s","pid":%s,"uid":%s}\n' \
    "$run_id" "$owner_tag" "$canon_dir" "$$" "$(id -u 2>/dev/null || echo 0)" > "$marker") || return 20
  return 0
}

r10_verify_run_owned_dir() {
  local base_dir="$1"
  local run_dir="$2"
  local expected_run_id="$3"
  local expected_owner_tag="$4"
  r10_is_valid_run_id "$expected_run_id" || return 2
  r10_assert_no_symlink_chain "$base_dir" "$run_dir" 0 || return 11
  [ "$run_dir" = "${base_dir}/${expected_run_id}" ] || return 12
  [ -d "$run_dir" ] && [ ! -L "$run_dir" ] || return 13
  local canon_dir=""
  canon_dir="$(r10_canon_path "$run_dir" || true)"
  [ "$canon_dir" = "$run_dir" ] || return 14
  local marker="${run_dir}/.sl10-run-owner.json"
  [ -f "$marker" ] && [ ! -L "$marker" ] || return 15
  local raw=""
  raw="$(cat "$marker" 2>/dev/null || true)"
  [ -n "$raw" ] || return 16
  printf '%s' "$raw" | grep -q "\"runId\":\"${expected_run_id}\"" || return 17
  printf '%s' "$raw" | grep -q "\"ownerTag\":\"${expected_owner_tag}\"" || return 18
  printf '%s' "$raw" | grep -q "\"canonicalPath\":\"${canon_dir}\"" || return 19
  return 0
}

r10_safe_remove_run_owned_dir() {
  local base_dir="$1"
  local run_dir="$2"
  local expected_run_id="$3"
  local expected_owner_tag="$4"
  r10_verify_run_owned_dir "$base_dir" "$run_dir" "$expected_run_id" "$expected_owner_tag" || return $?
  find "$run_dir" -depth \( -type f -o -type l \) -exec rm -f -- {} + || return 25
  find "$run_dir" -depth -type d -exec rmdir -- {} + || return 25
  [ ! -e "$run_dir" ] && [ ! -L "$run_dir" ] || return 26
  return 0
}

r10_validate_tar_gz_safe() {
  local tar_path="$1"
  local max_members="${2:-2500}"
  local max_total_bytes="${3:-268435456}"
  [ -f "$tar_path" ] && [ ! -L "$tar_path" ] || return 10
  local list_out=""
  list_out="$(tar -tvzf "$tar_path" 2>/dev/null)" || return 11
  local rc=0
  awk -v max_m="$max_members" -v max_b="$max_total_bytes" '
    NF == 0 { next }
    {
      count++
      if (count > max_m) exit 12
      ftype = substr($1, 1, 1)
      if (ftype != "-" && ftype != "d") exit 13
      mode_str = substr($1, 2, 9)
      if (mode_str ~ /[sStT]/ || substr($1, 9, 1) == "w") exit 14
      sz = ($3 ~ /^[0-9]+$/) ? ($3 + 0) : (($5 ~ /^[0-9]+$/) ? ($5 + 0) : -1)
      if (sz < 0) exit 15
      total_bytes += sz
      if (total_bytes > max_b) exit 16
    }
    END {
      if (count == 0) exit 17
    }
  ' <<<"$list_out" || rc=$?
  [ "$rc" -eq 0 ] || return "$rc"

  local names_out=""
  names_out="$(tar -tzf "$tar_path" 2>/dev/null)" || return 11
  awk '
    {
      mpath = $0
      if (mpath == "") next
      count++
      if (mpath ~ /^\// || mpath ~ /^\\/ || mpath ~ /^[A-Za-z]:/) exit 18
      if (mpath == ".." || mpath ~ /^\.\.\// || mpath ~ /\/\.\.$/ || mpath ~ /\/\.\.\//) exit 18
      norm = mpath
      sub(/^\.\//, "", norm)
      sub(/\/$/, "", norm)
      if (norm == "") next
      if (norm ~ /^\// || norm ~ /\.\.\// || norm == ".." || norm ~ /\/\.\.$/) exit 18
      if (seen[norm]++) exit 19
    }
    END {
      if (count == 0) exit 17
    }
  ' <<<"$names_out" || rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  return 0
}

r10_extract_tar_gz_verified() {
  local tar_path="$1"
  local dest_dir="$2"
  local expected_sha="$3"
  local max_members="${4:-2500}"
  local max_total_bytes="${5:-268435456}"
  [ -d "$dest_dir" ] && [ ! -L "$dest_dir" ] || return 10
  local actual_sha=""
  actual_sha="$(r10_sha256_file "$tar_path" || true)"
  [ -n "$actual_sha" ] && [ "$actual_sha" = "$expected_sha" ] || return 15
  r10_validate_tar_gz_safe "$tar_path" "$max_members" "$max_total_bytes" || return 16
  tar -xzf "$tar_path" -C "$dest_dir" --no-same-owner --no-same-permissions || return 17
  return 0
}

r10_write_safety_state_atomic() {
  local state_file="$1"
  local payload="$2"
  local mode="${3:-0640}"
  local group_name="${4:-}"
  local parent_dir=""
  parent_dir="$(dirname "$state_file")"
  [ -d "$parent_dir" ] && [ ! -L "$parent_dir" ] || return 10
  [ ! -L "$state_file" ] || return 11
  [ -n "$payload" ] || return 12
  R10_ATOMIC_SEQ=$((R10_ATOMIC_SEQ + 1))
  local tmp_file="${state_file}.tmp.$$.${R10_ATOMIC_SEQ}"
  [ ! -e "$tmp_file" ] && [ ! -L "$tmp_file" ] || return 13
  if ! (umask 0177 && printf '%s\n' "$payload" > "$tmp_file"); then
    rm -f -- "$tmp_file" 2>/dev/null || true
    return 14
  fi
  if [ -n "$group_name" ] && [ "$(id -u 2>/dev/null || echo 1)" = "0" ] && command -v chgrp >/dev/null 2>&1; then
    if ! chgrp "$group_name" "$tmp_file" 2>/dev/null; then
      rm -f -- "$tmp_file" 2>/dev/null || true
      return 15
    fi
  fi
  if ! chmod "$mode" "$tmp_file" 2>/dev/null; then
    rm -f -- "$tmp_file" 2>/dev/null || true
    return 15
  fi
  if [ ! -s "$tmp_file" ]; then
    rm -f -- "$tmp_file" 2>/dev/null || true
    return 16
  fi
  if ! mv -f -- "$tmp_file" "$state_file"; then
    rm -f -- "$tmp_file" 2>/dev/null || true
    return 17
  fi
  return 0
}

# Closes F03: verifies actual cgroup v2 slice membership & resource bounds on any live or isolated proc/cgroup tree.
r10_verify_pid_cgroup_slice() {
  local pid="$1"
  local expected_slice="$2"
  local proc_cg_path="${3:-/proc/${pid}/cgroup}"
  local cgroup_root="${4:-/sys/fs/cgroup}"
  local max_mem="${5:-1610612736}"
  local max_cpu_pct="${6:-200}"
  local max_pids="${7:-256}"

  [ -r "$proc_cg_path" ] || { printf 'CGROUP_PROC_MISSING|%s' "$proc_cg_path"; return 46; }
  local cg_rel=""
  cg_rel="$(awk -F: '$1=="0"{print $3; exit}' "$proc_cg_path" 2>/dev/null || true)"
  [ -n "$cg_rel" ] || { printf 'CGROUP_V2_ENTRY_MISSING|%s' "$proc_cg_path"; return 46; }
  case "/${cg_rel}/" in
    *"/${expected_slice}/"*) ;;
    *) printf 'CGROUP_SLICE_MISMATCH|expected=%s|actual=%s' "$expected_slice" "$cg_rel"; return 46 ;;
  esac

  local root_canon=""
  root_canon="$(r10_canon_path "$cgroup_root" || true)"
  [ -n "$root_canon" ] && [ -d "$root_canon" ] || { printf 'CGROUP_ROOT_MISSING|%s' "$cgroup_root"; return 46; }

  local cur="${root_canon}/${cg_rel#/}"
  cur="${cur%/}"
  [ -d "$cur" ] || { printf 'CGROUP_DIR_MISSING|%s' "$cur"; return 46; }

  local eff_mem="" eff_pids="" eff_cpu="" mraw="" praw="" craw="" qv="" pv="" pct=""
  while [ -n "$cur" ] && [ "${#cur}" -ge "${#root_canon}" ]; do
    if [ -r "${cur}/memory.max" ]; then
      mraw="$(tr -d '[:space:]' < "${cur}/memory.max" 2>/dev/null || true)"
      if [[ "$mraw" =~ ^[0-9]+$ ]]; then
        if [ -z "$eff_mem" ] || [ "$mraw" -lt "$eff_mem" ]; then eff_mem="$mraw"; fi
      fi
    fi
    if [ -r "${cur}/pids.max" ]; then
      praw="$(tr -d '[:space:]' < "${cur}/pids.max" 2>/dev/null || true)"
      if [[ "$praw" =~ ^[0-9]+$ ]]; then
        if [ -z "$eff_pids" ] || [ "$praw" -lt "$eff_pids" ]; then eff_pids="$praw"; fi
      fi
    fi
    if [ -r "${cur}/cpu.max" ]; then
      read -r qv pv < "${cur}/cpu.max" 2>/dev/null || true
      if [[ "$qv" =~ ^[0-9]+$ ]] && [[ "$pv" =~ ^[0-9]+$ ]] && [ "$pv" -gt 0 ]; then
        pct="$(( (qv * 100) / pv ))"
        if [ -z "$eff_cpu" ] || [ "$pct" -lt "$eff_cpu" ]; then eff_cpu="$pct"; fi
      fi
    fi
    [ "$cur" = "$root_canon" ] && break
    cur="$(dirname "$cur")"
  done

  [ -n "$eff_mem" ] && [ "$eff_mem" -le "$max_mem" ] || { printf 'CGROUP_MEM_LIMIT_BREACH|actual=%s|max=%s' "${eff_mem:-NONE}" "$max_mem"; return 46; }
  [ -n "$eff_cpu" ] && [ "$eff_cpu" -le "$max_cpu_pct" ] || { printf 'CGROUP_CPU_LIMIT_BREACH|actual=%s|max=%s' "${eff_cpu:-NONE}" "$max_cpu_pct"; return 46; }
  [ -n "$eff_pids" ] && [ "$eff_pids" -le "$max_pids" ] || { printf 'CGROUP_PIDS_LIMIT_BREACH|actual=%s|max=%s' "${eff_pids:-NONE}" "$max_pids"; return 46; }
  printf 'CGROUP_VERIFIED|slice=%s|mem=%s|cpu=%s|pids=%s' "$expected_slice" "$eff_mem" "$eff_cpu" "$eff_pids"
  return 0
}

r10_parse_systemd_timespan_ms() {
  local raw="${1-}"
  [ -n "$raw" ] || return 1
  case "$raw" in infinity|""|"[not set]") return 1 ;; esac
  awk -v s="$raw" '
    BEGIN {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (s == "" || s == "infinity") exit 1
      n = split(s, parts, /[[:space:]]+/)
      total = 0
      for (i = 1; i <= n; i++) {
        p = parts[i]
        if (match(p, /^([0-9]+(\.[0-9]+)?)(us|ms|s|min|h|d|w)$/)) {
          if (p ~ /us$/) { v = substr(p, 1, length(p) - 2) + 0; total += v / 1000 }
          else if (p ~ /ms$/) { v = substr(p, 1, length(p) - 2) + 0; total += v }
          else if (p ~ /min$/) { v = substr(p, 1, length(p) - 3) + 0; total += v * 60000 }
          else if (p ~ /s$/) { v = substr(p, 1, length(p) - 1) + 0; total += v * 1000 }
          else if (p ~ /h$/) { v = substr(p, 1, length(p) - 1) + 0; total += v * 3600000 }
          else if (p ~ /d$/) { v = substr(p, 1, length(p) - 1) + 0; total += v * 86400000 }
          else if (p ~ /w$/) { v = substr(p, 1, length(p) - 1) + 0; total += v * 604800000 }
          else exit 1
        } else if (p ~ /^[0-9]+$/) {
          total += (p + 0) / 1000
        } else {
          exit 1
        }
      }
      if (total <= 0) exit 1
      printf "%.0f", total
    }
  '
}

r10_query_systemd_unit_props() {
  local sc_bin="$1" unit_name="$2"
  R10_SD_ID=""; R10_SD_LOAD=""; R10_SD_ACTIVE=""; R10_SD_SUB=""; R10_SD_RESULT=""
  R10_SD_MAIN_PID=""; R10_SD_EXEC_MAIN_PID=""; R10_SD_EXEC_CODE=""; R10_SD_EXEC_STATUS=""
  R10_SD_EXEC_START_MONOTONIC=""; R10_SD_EXEC_EXIT_MONOTONIC=""
  R10_SD_SLICE=""; R10_SD_CGROUP=""; R10_SD_MEM_MAX=""; R10_SD_CPU_QUOTA=""
  R10_SD_TASKS_MAX=""; R10_SD_KILL_MODE=""; R10_SD_RUNTIME_MAX=""; R10_SD_USER=""; R10_SD_GROUP=""
  local raw="" ln="" k="" v=""
  raw="$("$sc_bin" show "$unit_name" \
    -p Id -p LoadState -p ActiveState -p SubState -p Result \
    -p MainPID -p ExecMainPID -p ExecMainCode -p ExecMainStatus \
    -p ExecMainStartTimestampMonotonic -p ExecMainExitTimestampMonotonic \
    -p Slice -p ControlGroup -p MemoryMax -p CPUQuotaPerSecUSec \
    -p TasksMax -p KillMode -p RuntimeMaxUSec -p User -p Group 2>/dev/null)" || return 1
  [ -n "$raw" ] || return 1
  while IFS= read -r ln; do
    ln="${ln%$'\r'}"
    case "$ln" in *=*) k="${ln%%=*}"; v="${ln#*=}" ;; *) continue ;; esac
    case "$k" in
      Id) R10_SD_ID="$v" ;;
      LoadState) R10_SD_LOAD="$v" ;;
      ActiveState) R10_SD_ACTIVE="$v" ;;
      SubState) R10_SD_SUB="$v" ;;
      Result) R10_SD_RESULT="$v" ;;
      MainPID) R10_SD_MAIN_PID="$v" ;;
      ExecMainPID) R10_SD_EXEC_MAIN_PID="$v" ;;
      ExecMainCode) R10_SD_EXEC_CODE="$v" ;;
      ExecMainStatus) R10_SD_EXEC_STATUS="$v" ;;
      ExecMainStartTimestampMonotonic) R10_SD_EXEC_START_MONOTONIC="$v" ;;
      ExecMainExitTimestampMonotonic) R10_SD_EXEC_EXIT_MONOTONIC="$v" ;;
      Slice) R10_SD_SLICE="$v" ;;
      ControlGroup) R10_SD_CGROUP="$v" ;;
      MemoryMax) R10_SD_MEM_MAX="$v" ;;
      CPUQuotaPerSecUSec) R10_SD_CPU_QUOTA="$v" ;;
      TasksMax) R10_SD_TASKS_MAX="$v" ;;
      KillMode) R10_SD_KILL_MODE="$v" ;;
      RuntimeMaxUSec) R10_SD_RUNTIME_MAX="$v" ;;
      User) R10_SD_USER="$v" ;;
      Group) R10_SD_GROUP="$v" ;;
    esac
  done <<<"$raw"
  [ -n "$R10_SD_ID" ] && [ -n "$R10_SD_LOAD" ] && [ -n "$R10_SD_ACTIVE" ]
}

# Classify one snapshot; PENDING never authorizes cgroup verification or gate release.
r10_classify_systemd_worker_startup() {
  local unit="$1" seen_exec="$2"
  R10_SD_STARTUP_STATE=PENDING
  R10_SD_STARTUP_SEEN_EXEC="$seen_exec"
  if [ "$R10_SD_ID" != "$unit" ]; then
    R10_SD_STARTUP_STATE=INVALID
    return
  fi
  if [[ "$R10_SD_MAIN_PID" =~ ^[1-9][0-9]*$ || "$R10_SD_EXEC_MAIN_PID" =~ ^[1-9][0-9]*$ ||
        "$R10_SD_EXEC_START_MONOTONIC" =~ ^[1-9][0-9]*$ || "$R10_SD_EXEC_EXIT_MONOTONIC" =~ ^[1-9][0-9]*$ ]]; then
    R10_SD_STARTUP_SEEN_EXEC=1
  fi
  case "$R10_SD_LOAD" in
    not-found)
      [ "$R10_SD_STARTUP_SEEN_EXEC" -eq 0 ] || R10_SD_STARTUP_STATE=TERMINATED
      return ;;
    loaded) ;;
    *) R10_SD_STARTUP_STATE=LAUNCH_FAILED; return ;;
  esac
  case "$R10_SD_ACTIVE" in
    active)
      if [[ "$R10_SD_MAIN_PID" =~ ^[0-9]+$ ]] && [ "$R10_SD_MAIN_PID" -gt 1 ]; then
        R10_SD_STARTUP_STATE=VERIFY
      fi ;;
    activating) ;;
    inactive)
      if [ "$R10_SD_STARTUP_SEEN_EXEC" -ne 0 ] || [ "$R10_SD_SUB" != dead ] || [ "$R10_SD_RESULT" != success ] ||
         [ "$R10_SD_MAIN_PID" != 0 ] || [ "$R10_SD_EXEC_MAIN_PID" != 0 ] || [ "$R10_SD_EXEC_CODE" != 0 ] ||
         [ "$R10_SD_EXEC_STATUS" != 0 ] || [ "$R10_SD_EXEC_START_MONOTONIC" != 0 ] || [ "$R10_SD_EXEC_EXIT_MONOTONIC" != 0 ]; then
        R10_SD_STARTUP_STATE=TERMINATED
      fi ;;
    failed)
      if [ "$R10_SD_STARTUP_SEEN_EXEC" -eq 1 ]; then R10_SD_STARTUP_STATE=TERMINATED
      else R10_SD_STARTUP_STATE=LAUNCH_FAILED; fi ;;
    deactivating) R10_SD_STARTUP_STATE=TERMINATED ;;
    *) R10_SD_STARTUP_STATE=INVALID ;;
  esac
}

r10_read_proc_starttime() {
  local pid="$1" proc_root="${2:-/proc}" stat_f="" raw="" after="" st=""
  [[ "$pid" =~ ^[0-9]+$ ]] && [ "$pid" -gt 1 ] || return 1
  stat_f="${proc_root%/}/${pid}/stat"
  [ -r "$stat_f" ] || return 1
  raw="$(cat "$stat_f" 2>/dev/null || true)"
  case "$raw" in *")"*) ;; *) return 1 ;; esac
  after="${raw##*\)}"
  st="$(awk '{print $20}' <<<"$after" 2>/dev/null || true)"
  [[ "$st" =~ ^[0-9]+$ ]] && [ "$st" -gt 0 ] || return 1
  printf '%s' "$st"
}

r10_verify_systemd_service_cgroup_and_identity() {
  local sc_bin="$1" unit_name="$2" expected_slice="$3" launcher_pid="$4"
  local expected_worker_max_sec="$5" expected_user="$6" expected_uid="$7" expected_cmd_sub="$8"
  local cgroup_root="${9:-/sys/fs/cgroup}" proc_root="${10:-/proc}"
  local max_mem="${11:-1610612736}" max_cpu_pct="${12:-200}" max_pids="${13:-256}"
  local exp_main_pid="${14:-}" exp_starttime="${15:-}"

  R10_VERIFIED_MAIN_PID=""; R10_VERIFIED_STARTTIME=""; R10_VERIFIED_CGROUP=""
  if ! r10_query_systemd_unit_props "$sc_bin" "$unit_name"; then
    printf 'SYSTEMD_UNIT_QUERY_FAILED|unit=%s' "$unit_name"; return 46
  fi
  if [ "$R10_SD_ID" != "$unit_name" ]; then
    printf 'SYSTEMD_UNIT_ID_MISMATCH|expected=%s|actual=%s' "$unit_name" "$R10_SD_ID"; return 46
  fi
  if [ "$R10_SD_ACTIVE" = "inactive" ] || [ "$R10_SD_ACTIVE" = "failed" ] || [ "$R10_SD_ACTIVE" = "deactivating" ]; then
    printf 'SYSTEMD_UNIT_TERMINATED|active=%s|sub=%s|result=%s|execStatus=%s' "$R10_SD_ACTIVE" "$R10_SD_SUB" "$R10_SD_RESULT" "$R10_SD_EXEC_STATUS"
    return 47
  fi
  if [ "$R10_SD_LOAD" != "loaded" ] || [ "$R10_SD_ACTIVE" != "active" ]; then
    printf 'SYSTEMD_UNIT_NOT_ACTIVE|load=%s|active=%s|sub=%s' "$R10_SD_LOAD" "$R10_SD_ACTIVE" "$R10_SD_SUB"; return 46
  fi
  if [ "$R10_SD_SLICE" != "$expected_slice" ]; then
    printf 'SYSTEMD_SLICE_MISMATCH|expected=%s|actual=%s' "$expected_slice" "${R10_SD_SLICE:-EMPTY}"; return 46
  fi
  case "/${R10_SD_CGROUP}/" in
    *"/${expected_slice}/"*) ;;
    *) printf 'SYSTEMD_CONTROLGROUP_SLICE_MISMATCH|expected=%s|actual=%s' "$expected_slice" "${R10_SD_CGROUP:-EMPTY}"; return 46 ;;
  esac
  case "$R10_SD_CGROUP" in
    /*"/${unit_name}") ;;
    *) printf 'SYSTEMD_CONTROLGROUP_UNIT_MISMATCH|expectedUnit=%s|actual=%s' "$unit_name" "${R10_SD_CGROUP:-EMPTY}"; return 46 ;;
  esac
  if [ "$R10_SD_KILL_MODE" != "control-group" ]; then
    printf 'SYSTEMD_KILLMODE_MISMATCH|actual=%s' "${R10_SD_KILL_MODE:-EMPTY}"; return 46
  fi
  if [ -n "$expected_user" ] && [ "$R10_SD_USER" != "$expected_user" ]; then
    printf 'SYSTEMD_USER_MISMATCH|expected=%s|actual=%s' "$expected_user" "${R10_SD_USER:-EMPTY}"; return 46
  fi
  if ! [[ "$R10_SD_MEM_MAX" =~ ^[0-9]+$ ]] || [ "$R10_SD_MEM_MAX" -le 0 ] || [ "$R10_SD_MEM_MAX" -gt "$max_mem" ]; then
    printf 'SYSTEMD_SERVICE_MEM_LIMIT_INVALID|actual=%s|max=%s' "${R10_SD_MEM_MAX:-EMPTY}" "$max_mem"; return 46
  fi
  if ! [[ "$R10_SD_TASKS_MAX" =~ ^[0-9]+$ ]] || [ "$R10_SD_TASKS_MAX" -le 0 ] || [ "$R10_SD_TASKS_MAX" -gt "$max_pids" ]; then
    printf 'SYSTEMD_SERVICE_TASKS_LIMIT_INVALID|actual=%s|max=%s' "${R10_SD_TASKS_MAX:-EMPTY}" "$max_pids"; return 46
  fi
  local cpu_ms="" max_cpu_ms=$((max_cpu_pct * 10))
  cpu_ms="$(r10_parse_systemd_timespan_ms "$R10_SD_CPU_QUOTA" 2>/dev/null || true)"
  if ! [[ "$cpu_ms" =~ ^[0-9]+$ ]] || [ "$cpu_ms" -le 0 ] || [ "$cpu_ms" -gt "$max_cpu_ms" ]; then
    printf 'SYSTEMD_SERVICE_CPU_LIMIT_INVALID|actual=%s|maxMs=%s' "${R10_SD_CPU_QUOTA:-EMPTY}" "$max_cpu_ms"; return 46
  fi
  local rt_ms="" rt_sec=""
  rt_ms="$(r10_parse_systemd_timespan_ms "$R10_SD_RUNTIME_MAX" 2>/dev/null || true)"
  if ! [[ "$rt_ms" =~ ^[0-9]+$ ]] || [ "$rt_ms" -le 0 ]; then
    printf 'SYSTEMD_RUNTIME_MAX_INVALID|actual=%s' "${R10_SD_RUNTIME_MAX:-EMPTY}"; return 46
  fi
  rt_sec=$((rt_ms / 1000))
  if [ "$rt_sec" -le 0 ] || [ "$rt_sec" -gt "$expected_worker_max_sec" ]; then
    printf 'SYSTEMD_RUNTIME_MAX_EXCEEDS_BUDGET|actualSec=%s|budgetSec=%s' "$rt_sec" "$expected_worker_max_sec"; return 46
  fi

  local mpid="$R10_SD_MAIN_PID"
  if ! [[ "$mpid" =~ ^[0-9]+$ ]] || [ "$mpid" -le 1 ]; then
    printf 'SYSTEMD_MAIN_PID_INVALID|mainPid=%s' "${mpid:-EMPTY}"; return 46
  fi
  if [ -n "$launcher_pid" ] && [ "$mpid" = "$launcher_pid" ]; then
    printf 'WORKER_PID_CONFLATED_WITH_LAUNCHER|pid=%s' "$mpid"; return 46
  fi
  if [ -n "$exp_main_pid" ] && [ "$mpid" != "$exp_main_pid" ]; then
    printf 'WORKER_MAIN_PID_CHANGED|expected=%s|actual=%s' "$exp_main_pid" "$mpid"; return 46
  fi

  local st=""
  st="$(r10_read_proc_starttime "$mpid" "$proc_root" || true)"
  if [ -z "$st" ]; then
    printf 'WORKER_PROC_STAT_MISSING|mainPid=%s' "$mpid"; return 46
  fi
  if [ -n "$exp_starttime" ] && [ "$st" != "$exp_starttime" ]; then
    printf 'WORKER_PID_REUSE_DETECTED|mainPid=%s|expectedStart=%s|actualStart=%s' "$mpid" "$exp_starttime" "$st"; return 46
  fi

  local cmd_f="${proc_root%/}/${mpid}/cmdline" cmd_txt=""
  [ -r "$cmd_f" ] || { printf 'WORKER_CMDLINE_MISSING|mainPid=%s' "$mpid"; return 46; }
  cmd_txt="$(tr '\0' ' ' < "$cmd_f" 2>/dev/null || true)"
  if [ -n "$expected_cmd_sub" ]; then
    case "$cmd_txt" in
      *"$expected_cmd_sub"*) ;;
      *) printf 'WORKER_CMDLINE_MISMATCH|mainPid=%s|expectedSub=%s' "$mpid" "$expected_cmd_sub"; return 46 ;;
    esac
  fi

  if [ -n "$expected_uid" ]; then
    local st_f="${proc_root%/}/${mpid}/status" ruid="" euid=""
    [ -r "$st_f" ] || { printf 'WORKER_STATUS_MISSING|mainPid=%s' "$mpid"; return 46; }
    read -r _ ruid euid _ < <(awk '$1=="Uid:"{print $1,$2,$3; exit}' "$st_f" 2>/dev/null || true)
    if [ "$ruid" != "$expected_uid" ] || [ "$euid" != "$expected_uid" ] || [ "$euid" = "0" ]; then
      printf 'WORKER_UID_MISMATCH|mainPid=%s|expected=%s|actual=%s:%s' "$mpid" "$expected_uid" "${ruid:-EMPTY}" "${euid:-EMPTY}"; return 46
    fi
  fi

  local proc_cg="${proc_root%/}/${mpid}/cgroup" proc_cg_rel=""
  [ -r "$proc_cg" ] || { printf 'WORKER_PROC_CGROUP_MISSING|mainPid=%s' "$mpid"; return 46; }
  proc_cg_rel="$(awk -F: '$1=="0"{print $3; exit}' "$proc_cg" 2>/dev/null || true)"
  if [ "$proc_cg_rel" != "$R10_SD_CGROUP" ]; then
    printf 'WORKER_PROC_CGROUP_MISMATCH|expected=%s|actual=%s' "$R10_SD_CGROUP" "${proc_cg_rel:-EMPTY}"; return 46
  fi

  local cg_root_c="" unit_cg_dir="" slice_cg_dir="" cg_out="" cg_rc=0
  cg_root_c="$(r10_canon_path "$cgroup_root" || true)"
  [ -n "$cg_root_c" ] && [ -d "$cg_root_c" ] || { printf 'CGROUP_ROOT_MISSING|%s' "$cgroup_root"; return 46; }
  unit_cg_dir="${cg_root_c}/${R10_SD_CGROUP#/}"
  unit_cg_dir="${unit_cg_dir%/}"
  [ -r "${unit_cg_dir}/cgroup.procs" ] || { printf 'UNIT_CGROUP_PROCS_MISSING|%s' "$unit_cg_dir"; return 46; }
  if ! awk -v p="$mpid" '$1==p{f=1; exit} END{exit(f?0:1)}' "${unit_cg_dir}/cgroup.procs" 2>/dev/null; then
    printf 'MAIN_PID_NOT_IN_UNIT_CGROUP_PROCS|mainPid=%s|cgroup=%s' "$mpid" "$R10_SD_CGROUP"; return 46
  fi

  # Verify effective limits from service cgroup up through parent slice
  cg_out="$(r10_verify_pid_cgroup_slice "$mpid" "$expected_slice" "$proc_cg" "$cgroup_root" "$max_mem" "$max_cpu_pct" "$max_pids")" || cg_rc=$?
  [ "$cg_rc" -eq 0 ] || { printf '%s' "$cg_out"; return 46; }

  # Explicitly verify parent slice cgroup directory itself carries bounded ceilings
  slice_cg_dir="$(dirname "$unit_cg_dir")"
  case "$slice_cg_dir" in
    *"/${expected_slice}") ;;
    *) printf 'PARENT_SLICE_DIR_MISMATCH|expected=%s|actual=%s' "$expected_slice" "$slice_cg_dir"; return 46 ;;
  esac
  local sm="" sp="" sq="" sv="" spct=""
  sm="$(tr -d '[:space:]' < "${slice_cg_dir}/memory.max" 2>/dev/null || true)"
  sp="$(tr -d '[:space:]' < "${slice_cg_dir}/pids.max" 2>/dev/null || true)"
  read -r sq sv < "${slice_cg_dir}/cpu.max" 2>/dev/null || true
  if ! [[ "$sm" =~ ^[0-9]+$ ]] || [ "$sm" -gt "$max_mem" ]; then
    printf 'PARENT_SLICE_MEM_BREACH|actual=%s|max=%s' "${sm:-NONE}" "$max_mem"; return 46
  fi
  if ! [[ "$sp" =~ ^[0-9]+$ ]] || [ "$sp" -gt "$max_pids" ]; then
    printf 'PARENT_SLICE_PIDS_BREACH|actual=%s|max=%s' "${sp:-NONE}" "$max_pids"; return 46
  fi
  if ! [[ "$sq" =~ ^[0-9]+$ ]] || ! [[ "$sv" =~ ^[0-9]+$ ]] || [ "$sv" -le 0 ]; then
    printf 'PARENT_SLICE_CPU_MISSING|actual=%s' "${sq:-NONE}"; return 46
  fi
  spct=$(( (sq * 100) / sv ))
  if [ "$spct" -gt "$max_cpu_pct" ]; then
    printf 'PARENT_SLICE_CPU_BREACH|actual=%s|max=%s' "$spct" "$max_cpu_pct"; return 46
  fi

  R10_VERIFIED_MAIN_PID="$mpid"
  R10_VERIFIED_STARTTIME="$st"
  R10_VERIFIED_CGROUP="$R10_SD_CGROUP"
  printf 'SYSTEMD_WORKER_CGROUP_OK|unit=%s|launcherPid=%s|mainPid=%s|starttime=%s|cgroup=%s|%s' \
    "$unit_name" "${launcher_pid:-0}" "$mpid" "$st" "$R10_SD_CGROUP" "$cg_out"
  return 0
}

r10_stop_systemd_unit_verified() {
  local sc_bin="$1" unit_name="$2" cgroup_root="${3:-/sys/fs/cgroup}" svc_cg="${4:-}" launcher_pid="${5:-}" proc_root="${6:-/proc}" main_pid="${7:-0}"
  local t0_ms t1_ms forced=0 rem=0 i=0 cg_procs="" act=""
  t0_ms="$(date +%s%3N 2>/dev/null || echo 0)"

  if [ -z "$svc_cg" ]; then
    r10_query_systemd_unit_props "$sc_bin" "$unit_name" 2>/dev/null && svc_cg="$R10_SD_CGROUP" || true
  fi
  "$sc_bin" stop "$unit_name" 2>/dev/null || true
  local cg_root_c=""
  cg_root_c="$(r10_canon_path "$cgroup_root" 2>/dev/null || printf '%s' "$cgroup_root")"
  [ -n "$svc_cg" ] && cg_procs="${cg_root_c%/}/${svc_cg#/}/cgroup.procs"

  for i in 1 2 3 4 5 6 7 8 9 10; do
    act="$("$sc_bin" show "$unit_name" -p ActiveState --value 2>/dev/null || echo inactive)"
    rem=0
    if [ -n "$cg_procs" ] && [ -r "$cg_procs" ]; then
      rem="$(awk 'NF>0{c++} END{print c+0}' "$cg_procs" 2>/dev/null || echo 0)"
    fi
    if [ "$rem" -eq 0 ] && { [ "$act" = "inactive" ] || [ "$act" = "failed" ] || [ -z "$act" ]; }; then
      break
    fi
    sleep 0.1
  done

  if [ "$rem" -gt 0 ] || { [ "$act" != "inactive" ] && [ "$act" != "failed" ] && [ -n "$act" ]; }; then
    forced=1
    "$sc_bin" kill --kill-who=all -s SIGKILL "$unit_name" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      act="$("$sc_bin" show "$unit_name" -p ActiveState --value 2>/dev/null || echo inactive)"
      rem=0
      if [ -n "$cg_procs" ] && [ -r "$cg_procs" ]; then
        rem="$(awk 'NF>0{c++} END{print c+0}' "$cg_procs" 2>/dev/null || echo 0)"
      fi
      if [ "$rem" -eq 0 ] && { [ "$act" = "inactive" ] || [ "$act" = "failed" ] || [ -z "$act" ]; }; then
        break
      fi
      sleep 0.1
    done
  fi

  # Reap launcher PID gently if still alive after unit stopped (ONLY exact verified systemd-run client PID, NEVER -PGID!)
  if [ -n "$launcher_pid" ] && [[ "$launcher_pid" =~ ^[0-9]+$ ]] && [ "$launcher_pid" -gt 1 ]; then
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$launcher_pid" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$launcher_pid" 2>/dev/null; then
      local lcmd=""
      [ -r "${proc_root%/}/${launcher_pid}/cmdline" ] && lcmd="$(tr '\0' ' ' < "${proc_root%/}/${launcher_pid}/cmdline" 2>/dev/null || true)"
      case "$lcmd" in
        *"$unit_name"*) kill -TERM "$launcher_pid" 2>/dev/null || true ;;
      esac
      for i in 1 2 3 4 5; do
        kill -0 "$launcher_pid" 2>/dev/null || break
        sleep 0.1
      done
    fi
    wait "$launcher_pid" 2>/dev/null || true
  fi

  "$sc_bin" reset-failed "$unit_name" 2>/dev/null || true

  rem=0
  if [ -n "$cg_procs" ] && [ -r "$cg_procs" ]; then
    rem="$(awk 'NF>0{c++} END{print c+0}' "$cg_procs" 2>/dev/null || echo 0)"
  fi
  t1_ms="$(date +%s%3N 2>/dev/null || echo 0)"
  local elapsed_ms=0
  [[ "$t0_ms" =~ ^[0-9]+$ ]] && [[ "$t1_ms" =~ ^[0-9]+$ ]] && [ "$t1_ms" -ge "$t0_ms" ] && elapsed_ms=$((t1_ms - t0_ms))
  printf 'unit=%s|mainPid=%s|launcherPid=%s|remaining=%s|forced_kill=%s|stop_latency_ms=%s' \
    "$unit_name" "${main_pid:-0}" "${launcher_pid:-0}" "$rem" "$forced" "$elapsed_ms"
  [ "$rem" -eq 0 ] || return 31
  return 0
}

r10_collect_descendant_pids() {
  local root_pid="$1"
  [[ "$root_pid" =~ ^[0-9]+$ ]] && [ "$root_pid" -gt 1 ] || return 0
  local table=""
  table="$(ps -eo pid=,ppid=,stat= 2>/dev/null || true)"
  [ -n "$table" ] || return 0
  awk -v root="$root_pid" '
    {
      p=$1+0; pp=$2+0; st=$3
      if (p > 1 && substr(st,1,1) != "Z") {
        children[pp] = children[pp] " " p
      }
    }
    END {
      q[1]=root; head=1; tail=1; seen[root]=1
      while (head <= tail) {
        cur = q[head++]
        n = split(children[cur], arr, " ")
        for (i=1; i<=n; i++) {
          ch = arr[i]+0
          if (ch > 1 && !seen[ch]) {
            seen[ch]=1; q[++tail]=ch; out[++k]=ch
          }
        }
      }
      for (i=k; i>=1; i--) print out[i]
    }
  ' <<<"$table"
}

r10_pgid_alive_count() {
  local pgid="$1"
  ps -eo pid=,pgid=,stat= 2>/dev/null | awk -v g="$pgid" '$2==g && substr($3,1,1)!="Z" {c++} END{print c+0}'
}

r10_terminate_process_group_verified() {
  local pgid="$1"
  local grace_tenths="${2:-20}"
  local lead_pid="${3:-}"
  [[ "$pgid" =~ ^[0-9]+$ ]] && [ "$pgid" -gt 1 ] || return 10
  local t0_ms t1_ms forced=0 desc="" p=""
  t0_ms="$(date +%s%3N 2>/dev/null || echo 0)"

  if [ -n "$lead_pid" ] && [[ "$lead_pid" =~ ^[0-9]+$ ]]; then
    desc="$(r10_collect_descendant_pids "$lead_pid" || true)"
    for p in $desc; do
      kill -TERM "$p" 2>/dev/null || true
    done
    kill -TERM "$lead_pid" 2>/dev/null || true
  fi
  kill -TERM -- "-${pgid}" 2>/dev/null || true

  local i=0 alive=0 desc_alive=0
  while [ "$i" -lt "$grace_tenths" ]; do
    alive="$(r10_pgid_alive_count "$pgid")"
    desc_alive=0
    if [ -n "$lead_pid" ]; then
      for p in $lead_pid $desc; do
        kill -0 "$p" 2>/dev/null && desc_alive=$((desc_alive + 1))
      done
    fi
    [ "$alive" -eq 0 ] && [ "$desc_alive" -eq 0 ] && break
    sleep 0.1
    i=$((i + 1))
  done

  alive="$(r10_pgid_alive_count "$pgid")"
  desc_alive=0
  if [ -n "$lead_pid" ]; then
    for p in $lead_pid $desc; do
      kill -0 "$p" 2>/dev/null && desc_alive=$((desc_alive + 1))
    done
  fi
  if [ "$alive" -gt 0 ] || [ "$desc_alive" -gt 0 ]; then
    forced=1
    if [ -n "$lead_pid" ]; then
      for p in $desc; do
        kill -KILL "$p" 2>/dev/null || true
      done
      kill -KILL "$lead_pid" 2>/dev/null || true
    fi
    kill -KILL -- "-${pgid}" 2>/dev/null || true
    sleep 0.2
  fi

  alive="$(r10_pgid_alive_count "$pgid")"
  desc_alive=0
  if [ -n "$lead_pid" ]; then
    for p in $lead_pid $desc; do
      kill -0 "$p" 2>/dev/null && desc_alive=$((desc_alive + 1))
    done
  fi
  local rem=$((alive + desc_alive))
  t1_ms="$(date +%s%3N 2>/dev/null || echo 0)"
  local lat=0
  if [[ "$t0_ms" =~ ^[0-9]+$ ]] && [[ "$t1_ms" =~ ^[0-9]+$ ]] && [ "$t1_ms" -ge "$t0_ms" ]; then
    lat=$((t1_ms - t0_ms))
  fi
  printf 'pgid=%s|remaining=%s|forced_kill=%s|stop_latency_ms=%s\n' "$pgid" "$rem" "$forced" "$lat"
  [ "$rem" -eq 0 ] || return 12
  return 0
}

r10_compute_run_timeout_budget() {
  local prof="${1:-Ramp100}" sec="${2:-180}" smoke="${3:-0}"
  local setup_ov="${4:-}" drain_ov="${5:-}" margin_ov="${6:-}"
  if [ "$prof" = "Endurance7200s" ] && [ "$smoke" != "1" ] && { [ -z "$sec" ] || [ "$sec" = "0" ]; }; then
    sec=7200
  fi
  [[ "$sec" =~ ^[0-9]+$ ]] || sec=180
  [ "$sec" -lt 1 ] && sec=1
  local setup_r=300 drain_r=600 margin_r=360 driver_hr=120 ssh_hr=180
  if [ "$smoke" = "1" ] && [ "$sec" -lt 60 ]; then
    setup_r=60; drain_r=60; margin_r=60; driver_hr=60; ssh_hr=120
  fi
  [[ "$setup_ov" =~ ^[0-9]+$ ]] && setup_r="$setup_ov"
  [[ "$drain_ov" =~ ^[0-9]+$ ]] && drain_r="$drain_ov"
  [[ "$margin_ov" =~ ^[0-9]+$ ]] && margin_r="$margin_ov"
  R10_BUDGET_WORKLOAD_SEC="$sec"
  R10_BUDGET_SETUP_SEC="$setup_r"
  R10_BUDGET_DRAIN_SEC="$drain_r"
  R10_BUDGET_MARGIN_SEC="$margin_r"
  R10_BUDGET_WORKER_MAX_SEC=$((sec + setup_r + drain_r + margin_r))
  R10_BUDGET_DRIVER_MAX_SEC=$((R10_BUDGET_WORKER_MAX_SEC + driver_hr))
  R10_BUDGET_PS_SSH_TIMEOUT_SEC=$((R10_BUDGET_DRIVER_MAX_SEC + ssh_hr))
  R10_BUDGET_PS_SSH_TIMEOUT_MS=$((R10_BUDGET_PS_SSH_TIMEOUT_SEC * 1000))
  local stale_eff="${SL10_SAFETY_MAX_STALE_SEC:-180}"
  if [[ "$stale_eff" =~ ^[0-9]+$ ]] && [ "$stale_eff" -ge 60 ]; then
    R10_BUDGET_SAFETY_MAX_STALE_SEC="$stale_eff"
  else
    R10_BUDGET_SAFETY_MAX_STALE_SEC=180
  fi
  export SL10_SAFETY_MAX_STALE_SEC="$R10_BUDGET_SAFETY_MAX_STALE_SEC"
  return 0
}

r10_resolve_staging_npm() {
  local pfx="${1-}" nb="${2-}" node_real="${3-}"
  [ -n "$nb" ] && [ -x "$nb" ] || return 1
  local nb_dir="" npm_cand="" npm_real="" npm_rel="" cur="" crel=""
  nb_dir="$(dirname "$nb")"
  [ -n "$node_real" ] || node_real="$(r10_canon_path "$(dirname "$nb_dir")" || true)"
  [ -n "$node_real" ] && [ -d "$node_real" ] || return 1
  npm_cand="${nb_dir}/npm"
  [ -e "$npm_cand" ] && [ -x "$npm_cand" ] || return 1
  if [ -L "$npm_cand" ]; then
    r10_exec_owner_mode_ok "$pfx" "$npm_cand" "/opt/mas-v4-staging/runtime/node/bin/npm" 1 || return 1
  fi
  npm_real="$(r10_canon_path "$npm_cand" || true)"
  [ -n "$npm_real" ] && [ -f "$npm_real" ] && [ ! -L "$npm_real" ] && [ -x "$npm_real" ] && [ -r "$npm_real" ] || return 1
  if [ -L "$npm_cand" ]; then
    [ "$npm_real" = "${node_real}/lib/node_modules/npm/bin/npm-cli.js" ] || return 1
  else
    [ "$npm_real" = "${node_real}/bin/npm" ] || return 1
  fi
  npm_rel="$npm_real"; [ -n "$pfx" ] && npm_rel="${npm_real#"$pfx"}"
  r10_exec_owner_mode_ok "$pfx" "$npm_real" "$npm_rel" 0 || return 1
  cur="$(dirname "$npm_real")"
  while [ "$cur" != "$node_real" ]; do
    [ -d "$cur" ] && [ ! -L "$cur" ] || return 1
    crel="$cur"; [ -n "$pfx" ] && crel="${cur#"$pfx"}"
    r10_exec_owner_mode_ok "$pfx" "$cur" "$crel" 0 || return 1
    cur="$(dirname "$cur")"
    [ "$cur" != "/" ] || return 1
  done
  printf '%s' "$npm_cand"
  return 0
}

fi
