#!/usr/bin/env bash
# ==============================================================================
# KUSUMA ASSESSMENT - SL10-RC7-R3 Generic Operational Safety Library (Sanitized)
# Run ID validation, symlink-free exclusive run workspace, ownership verification,
# safe tarball validation, cgroup v2 hierarchy enforcement, atomic state write,
# and verified process-group termination. Pure ASCII, LF-only, ZERO mktemp.
# ==============================================================================
if [ "${R3_SAFETY_LIB_LOADED:-0}" != "1" ]; then
R3_SAFETY_LIB_LOADED=1

R3_ATOMIC_SEQ=0

r3_sha256_file() {
  local p="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$p" 2>/dev/null | awk '{print tolower($1)}'
    return $?
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$p" 2>/dev/null | awk '{print tolower($1)}'
    return $?
  fi
  return 1
}

r3_canon_path() {
  local p="$1"
  if command -v readlink >/dev/null 2>&1 && readlink -f / >/dev/null 2>&1; then
    readlink -f "$p" 2>/dev/null
    return $?
  fi
  if command -v realpath >/dev/null 2>&1; then
    realpath "$p" 2>/dev/null
    return $?
  fi
  return 1
}

r3_is_valid_run_id() {
  local rid="${1-}"
  [ -n "$rid" ] || return 1
  [[ "$rid" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{4,62}[A-Za-z0-9]$ ]] || return 1
  case "$rid" in
    *..*) return 1 ;;
    */*|*\\*) return 1 ;;
  esac
  # Reject dot-only segment strings just in case regex is relaxed later
  local cleaned="${rid//./}"
  [ -n "$cleaned" ] || return 1
  return 0
}
# R3_PREFLIGHT_STOP_HERE

r3_is_valid_profile_and_duration() {
  local prof="${1-}"
  local sec="${2-}"
  local smoke_only="${3:-0}"
  if [ "$prof" = "Sustained500_90m" ]; then
    return 23
  fi
  case "$prof" in
    Ramp100|Ramp250|Ramp427|Ramp500|Ramp750|Ramp850|Ramp1000|Mixed1000|StudentOnly1000|Endurance7200s) ;;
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

r3_assert_no_symlink_chain() {
  local root_dir="$1"
  local target_path="$2"
  local check_world_writable="${3:-1}"
  [ -n "$root_dir" ] && [ -n "$target_path" ] || return 10
  [ -e "$root_dir" ] && [ ! -L "$root_dir" ] && [ -d "$root_dir" ] || return 11
  local root_canon=""
  root_canon="$(r3_canon_path "$root_dir" || true)"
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

r3_mkdir_0750() {
  local d="$1"
  if [ "${SL10_RC7_R3_TEST_ROOT_ALLOWED:-0}" = "1" ] && [[ "$(uname -s 2>/dev/null || echo '')" =~ MINGW|MSYS ]]; then
    mkdir "$d"
  else
    mkdir -m 0750 "$d"
  fi
}

r3_create_exclusive_run_dir() {
  local base_dir="$1"
  local run_id="$2"
  local owner_tag="$3"
  r3_is_valid_run_id "$run_id" || return 2
  r3_assert_no_symlink_chain "$base_dir" "$base_dir" 1 || return 11
  local run_dir="${base_dir}/${run_id}"
  if [ -e "$run_dir" ] || [ -L "$run_dir" ]; then
    return 17
  fi
  # Atomic mkdir WITHOUT -p fails closed if race or pre-existing entry occurs
  r3_mkdir_0750 "$run_dir" || return 18
  local canon_dir=""
  canon_dir="$(r3_canon_path "$run_dir" || true)"
  if [ "$canon_dir" != "$run_dir" ]; then
    rmdir "$run_dir" 2>/dev/null || true
    return 19
  fi
  local marker="${run_dir}/.sl10-run-owner.json"
  (umask 0137 && printf '{"runId":"%s","ownerTag":"%s","canonicalPath":"%s","pid":%s,"uid":%s}\n' \
    "$run_id" "$owner_tag" "$canon_dir" "$$" "$(id -u 2>/dev/null || echo 0)" > "$marker") || return 20
  return 0
}

r3_verify_run_owned_dir() {
  local base_dir="$1"
  local run_dir="$2"
  local expected_run_id="$3"
  local expected_owner_tag="$4"
  r3_is_valid_run_id "$expected_run_id" || return 2
  r3_assert_no_symlink_chain "$base_dir" "$run_dir" 0 || return 11
  [ "$run_dir" = "${base_dir}/${expected_run_id}" ] || return 12
  [ -d "$run_dir" ] && [ ! -L "$run_dir" ] || return 13
  local canon_dir=""
  canon_dir="$(r3_canon_path "$run_dir" || true)"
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

r3_safe_remove_run_owned_dir() {
  local base_dir="$1"
  local run_dir="$2"
  local expected_run_id="$3"
  local expected_owner_tag="$4"
  r3_verify_run_owned_dir "$base_dir" "$run_dir" "$expected_run_id" "$expected_owner_tag" || return $?
  rm -rf -- "$run_dir" || return 25
  [ ! -e "$run_dir" ] && [ ! -L "$run_dir" ] || return 26
  return 0
}

r3_validate_tar_gz_safe() {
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

r3_extract_tar_gz_verified() {
  local tar_path="$1"
  local dest_dir="$2"
  local expected_sha="$3"
  local max_members="${4:-2500}"
  local max_total_bytes="${5:-268435456}"
  [ -d "$dest_dir" ] && [ ! -L "$dest_dir" ] || return 10
  local actual_sha=""
  actual_sha="$(r3_sha256_file "$tar_path" || true)"
  [ -n "$actual_sha" ] && [ "$actual_sha" = "$expected_sha" ] || return 15
  r3_validate_tar_gz_safe "$tar_path" "$max_members" "$max_total_bytes" || return 16
  tar -xzf "$tar_path" -C "$dest_dir" --no-same-owner --no-same-permissions || return 17
  return 0
}

r3_verify_cgroup_v2_limits() {
  local cg_root="${1:-/sys/fs/cgroup}"
  local proc_cg="${2:-/proc/self/cgroup}"
  local expected_slice="$3"
  local max_mem_bytes="${4:-1610612736}"
  local max_cpu_pct="${5:-200}"
  local max_pids="${6:-256}"

  r3_assert_no_symlink_chain "$cg_root" "$cg_root" 0 || return 10
  [ -r "$proc_cg" ] || return 11
  local rel=""
  rel="$(awk -F: '$1=="0"{if(v=="") v=$3} END{print v}' "$proc_cg" 2>/dev/null || true)"
  [ -n "$rel" ] && [[ "$rel" = /* ]] || return 12
  case "/${rel}/" in
    *"/${expected_slice}/"*) ;;
    *) return 13 ;;
  esac

  local target_dir="${cg_root}${rel}"
  r3_assert_no_symlink_chain "$cg_root" "$target_dir" 0 || return 14
  [ -d "$target_dir" ] || return 15

  local cur="$target_dir"
  local eff_mem="" eff_pids="" eff_cpu_pct=""
  while [ "$cur" != "$cg_root" ] && [[ "$cur" = "$cg_root/"* ]]; do
    if [ -r "${cur}/memory.max" ]; then
      local mr=""
      mr="$(tr -d '[:space:]' < "${cur}/memory.max" 2>/dev/null || true)"
      if [ -n "$mr" ] && [ "$mr" != "max" ]; then
        [[ "$mr" =~ ^[0-9]+$ ]] && [ "$mr" -gt 0 ] || return 16
        if [ -z "$eff_mem" ] || [ "$mr" -lt "$eff_mem" ]; then eff_mem="$mr"; fi
      fi
    fi
    if [ -r "${cur}/pids.max" ]; then
      local pr=""
      pr="$(tr -d '[:space:]' < "${cur}/pids.max" 2>/dev/null || true)"
      if [ -n "$pr" ] && [ "$pr" != "max" ]; then
        [[ "$pr" =~ ^[0-9]+$ ]] && [ "$pr" -gt 0 ] || return 17
        if [ -z "$eff_pids" ] || [ "$pr" -lt "$eff_pids" ]; then eff_pids="$pr"; fi
      fi
    fi
    if [ -r "${cur}/cpu.max" ]; then
      local c_q="" c_p=""
      read -r c_q c_p _ < "${cur}/cpu.max" 2>/dev/null || true
      if [ -n "$c_q" ] && [ "$c_q" != "max" ]; then
        [[ "$c_q" =~ ^[0-9]+$ ]] && [[ "$c_p" =~ ^[0-9]+$ ]] && [ "$c_p" -gt 0 ] || return 18
        local pct=$(( (c_q * 100) / c_p ))
        [ "$((c_q * 100))" -gt "$((pct * c_p))" ] && pct=$((pct + 1))
        if [ -z "$eff_cpu_pct" ] || [ "$pct" -lt "$eff_cpu_pct" ]; then eff_cpu_pct="$pct"; fi
      fi
    fi
    cur="$(dirname "$cur")"
  done

  [ -n "$eff_mem" ] && [ "$eff_mem" -gt 0 ] && [ "$eff_mem" -le "$max_mem_bytes" ] || return 21
  [ -n "$eff_cpu_pct" ] && [ "$eff_cpu_pct" -gt 0 ] && [ "$eff_cpu_pct" -le "$max_cpu_pct" ] || return 22
  [ -n "$eff_pids" ] && [ "$eff_pids" -gt 0 ] && [ "$eff_pids" -le "$max_pids" ] || return 23

  printf 'slice=%s|rel=%s|memory_max=%s|cpu_pct=%s|pids_max=%s\n' \
    "$expected_slice" "$rel" "$eff_mem" "$eff_cpu_pct" "$eff_pids"
  return 0
}

r3_write_safety_state_atomic() {
  local state_file="$1"
  local payload="$2"
  local mode="${3:-0640}"
  local parent_dir=""
  parent_dir="$(dirname "$state_file")"
  [ -d "$parent_dir" ] && [ ! -L "$parent_dir" ] || return 10
  [ ! -L "$state_file" ] || return 11
  [ -n "$payload" ] || return 12
  R3_ATOMIC_SEQ=$((R3_ATOMIC_SEQ + 1))
  local tmp_file="${state_file}.tmp.$$.${R3_ATOMIC_SEQ}"
  [ ! -e "$tmp_file" ] && [ ! -L "$tmp_file" ] || return 13
  if ! (umask 0177 && printf '%s\n' "$payload" > "$tmp_file"); then
    rm -f -- "$tmp_file" 2>/dev/null || true
    return 14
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

r3_pgid_alive_count() {
  local pgid="$1"
  ps -eo pid=,pgid=,stat= 2>/dev/null | awk -v g="$pgid" '$2==g && substr($3,1,1)!="Z" {c++} END{print c+0}'
}

r3_terminate_process_group_verified() {
  local pgid="$1"
  local grace_tenths="${2:-20}" # 20 * 0.1s = 2.0s default
  [[ "$pgid" =~ ^[0-9]+$ ]] && [ "$pgid" -gt 1 ] || return 10
  local t0_ms t1_ms forced=0
  t0_ms="$(date +%s%3N 2>/dev/null || echo 0)"
  kill -TERM -- "-${pgid}" 2>/dev/null || true
  local i=0 alive=0
  while [ "$i" -lt "$grace_tenths" ]; do
    alive="$(r3_pgid_alive_count "$pgid")"
    [ "$alive" -eq 0 ] && break
    sleep 0.1
    i=$((i + 1))
  done
  alive="$(r3_pgid_alive_count "$pgid")"
  if [ "$alive" -gt 0 ]; then
    forced=1
    kill -KILL -- "-${pgid}" 2>/dev/null || true
    sleep 0.2
  fi
  alive="$(r3_pgid_alive_count "$pgid")"
  t1_ms="$(date +%s%3N 2>/dev/null || echo 0)"
  local lat=0
  if [[ "$t0_ms" =~ ^[0-9]+$ ]] && [[ "$t1_ms" =~ ^[0-9]+$ ]] && [ "$t1_ms" -ge "$t0_ms" ]; then
    lat=$((t1_ms - t0_ms))
  fi
  printf 'pgid=%s|remaining=%s|forced_kill=%s|stop_latency_ms=%s\n' "$pgid" "$alive" "$forced" "$lat"
  [ "$alive" -eq 0 ] || return 12
  return 0
}

fi

