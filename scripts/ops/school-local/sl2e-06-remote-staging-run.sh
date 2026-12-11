#!/usr/bin/env bash
# ==============================================================================
# MlatiGrade / MAS V4 — SL2E Stage 06: Bounded Remote Staging Migration & Test Runner
# Target : Physical Server cbtmlati (`/var/lib/mas-v4-staging/releases/<id>`)
# Status : SL2E STAGE 03 CORRECTIVE DELTA PENDING INDEPENDENT REVIEW | OPERATIONAL NO-GO
#
# Corrective Delta Hardening (v2.3.0 — R01, R02, R03, R04):
#   - R01: Closed-world 36-key contract invariant enforcement; installed runner at
#     /usr/local/libexec/mas-v4-sl2e-remote-run strictly reads immutable root-owned
#     /etc/mas-v4-staging/sl2e-common-paths.env (0644 root:root + ACL clean).
#   - R02: Immutable snapshots relocated to root-parented /var/lib/mas-v4-staging-snapshots
#     (0750 root:masv4-staging under root:root 0755 /var/lib); rejects --tarball under
#     worker-writable /var/lib/mas-v4-staging or /tmp; ZERO root install/chown under
#     worker-writable STAGING_HOME (release workspace created under masv4-staging identity);
#     root extracts immutable manifest to /var/lib/mas-v4-staging-snapshots/manifest-<id>.sha256
#     (0440 root:masv4-staging), enforces KillMode=control-group + zero residual processes
#     in runner slice between Phase 1 (deps) and Phase 2 (db), and independently verifies
#     workspace files against the root-owned immutable manifest (never trusts worker copy!).
#   - R03: Atomic PIPESTATUS array capture (`pipe_rc=("${PIPESTATUS[@]}")`) inside
#     `run_cmd_with_bounded_log` — zero unbound variable errors under set -u.
#   - R04: Non-overlapping 5 GiB staging disk budget sums STAGING_HOME + LOG_DIR +
#     SNAPSHOTS_BASE + PG_CLUSTER_LOG_DIR + PG_DATA_DIR without double counting.
# ==============================================================================

set -euo pipefail
export LC_ALL=C

SCRIPT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
EXPECTED_CONTRACT_VERSION="2.3.0-sl2e-stage03-corrective-delta"
RUNNER_IDENTITY_MARKER="# MlatiGrade / MAS V4 — SL2E Stage 06: Bounded Remote Staging Migration & Test Runner"
MAX_LOG_BYTES=$((20 * 1024 * 1024))
CGROUP_MEM_CEILING=1610612736
CGROUP_PIDS_CEILING=256
STAGING_DISK_BUDGET_MIB=5120
ROOT_FREE_MIN_GIB=25

fail_abort() {
  printf '[ABORT] %s\n' "$1" >&2
  return 1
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
    [[ ! -L "${cur}" ]] || { fail_abort "Symlink forbidden in chain: ${cur} (target=${target})"; return 1; }
    cur="$(dirname "${cur}")"
  done
  return 0
}

assert_owner_and_mode() {
  local target="$1"
  local kind="$2"
  local expected_owner="$3"
  local expected_mode
  expected_mode="$(normalize_octal_mode "$4")"
  assert_no_symlink_chain "${target}" || return 1
  if [[ "${kind}" == "d" ]]; then
    [[ -d "${target}" ]] || { fail_abort "Directory missing: ${target}"; return 1; }
  else
    [[ -f "${target}" ]] || { fail_abort "Regular file missing: ${target}"; return 1; }
  fi
  local owner mode
  owner="$(stat -c '%U:%G' "${target}" 2>/dev/null || printf 'unknown:unknown')"
  mode="$(normalize_octal_mode "$(stat -c '%a' "${target}" 2>/dev/null || printf '')")"
  [[ "${owner}" == "${expected_owner}" && "${mode}" == "${expected_mode}" ]] || {
    fail_abort "Unsafe owner/mode on ${target}: expected=${expected_owner} ${expected_mode}, actual=${owner} ${mode}"
    return 1
  }
  return 0
}

verify_existing_runner_identity() {
  local runner_path="$1"
  local marker="$2"
  assert_no_symlink_chain "${runner_path}" || return 1
  if [[ -e "${runner_path}" ]]; then
    assert_owner_and_mode "${runner_path}" f "root:root" "0755" || return 1
    if ! grep -Fq "${marker}" "${runner_path}" 2>/dev/null && \
       ! grep -Fq "# MAS V4 — SL2E Stage 06: Bounded Remote Staging Migration & Test Runner" "${runner_path}" 2>/dev/null; then
      fail_abort "Refusing to overwrite unidentified root-owned file at ${runner_path} (missing MAS V4 runner marker)"
      return 1
    fi
  fi
  return 0
}

prepare_protected_log_file() {
  local log_dir="$1"
  local log_file="$2"
  local staging_group="$3"
  assert_owner_and_mode "${log_dir}" d "root:${staging_group}" "0750" || return 1
  assert_no_symlink_chain "${log_file}" || return 1
  [[ ! -e "${log_file}" ]] || { fail_abort "Refusing pre-existing log target: ${log_file}"; return 1; }
  install -m 0640 -o root -g "${staging_group}" /dev/null "${log_file}"
  assert_owner_and_mode "${log_file}" f "root:${staging_group}" "0640" || return 1
  return 0
}

check_path_acl_clean() {
  local target="$1"
  [[ "${target}" == /* && ! -L "${target}" && -e "${target}" ]] || { fail_abort "Invalid path for ACL check: ${target}"; return 1; }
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
      fail_abort "ACL python3 check failed on ${target}: ${py_out}"
      return 1
    fi
  fi
  if [[ -z "${acl_result}" ]]; then
    command -v getfacl >/dev/null 2>&1 || { fail_abort "No ACL inspection tool (python3/getfacl) available for ${target}"; return 1; }
    local gf_out="" gf_rc=0
    set +e
    gf_out="$(getfacl --numeric --absolute-names --physical -- "${target}" 2>&1)"
    gf_rc=$?
    set -e
    (( gf_rc == 0 )) || { fail_abort "getfacl failed on ${target}"; return 1; }
    local gline bu=0 bg=0 bo=0
    while IFS= read -r gline || [[ -n "${gline}" ]]; do
      [[ -z "${gline}" || "${gline}" == \#* ]] && continue
      if [[ "${gline}" =~ ^user::[rwx-]{3}([[:space:]]|$) ]]; then bu=1
      elif [[ "${gline}" =~ ^group::[rwx-]{3}([[:space:]]|$) ]]; then bg=1
      elif [[ "${gline}" =~ ^other::[rwx-]{3}([[:space:]]|$) ]]; then bo=1
      else fail_abort "Extended or default ACL detected via getfacl on ${target}: ${gline}"; return 1
      fi
    done <<< "${gf_out}"
    (( bu == 1 && bg == 1 && bo == 1 )) || { fail_abort "Malformed getfacl output on ${target}"; return 1; }
    acl_result="ACL_STATUS=NO_EXTENDED_ACL"
  fi
  [[ "${acl_result}" == "ACL_STATUS=NO_EXTENDED_ACL" ]] || { fail_abort "ACL check failed on ${target}: ${acl_result}"; return 1; }
  local ls_line ls_mode
  ls_line="$(ls -ld -- "${target}" 2>/dev/null)" || { fail_abort "ls -ld failed on ${target}"; return 1; }
  ls_mode="${ls_line%%[[:space:]]*}"
  [[ "${ls_mode}" != *+ ]] || { fail_abort "ls -ld '+' ACL indicator detected on ${target}"; return 1; }
  return 0
}

verify_root_parented_trust_chain() {
  local target_dir="$1"
  local expected_owner="$2"
  local expected_mode="$3"
  local stop_root="${4:-/}"
  local staging_home_forbid="${5:-/var/lib/mas-v4-staging}"
  case "${target_dir}" in
    /var/log|/var/log/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*|"${staging_home_forbid}"|"${staging_home_forbid}"/*)
      fail_abort "Unsafe root-managed directory location refused: ${target_dir}"
      return 1
      ;;
  esac
  local cur
  cur="$(dirname "${target_dir}")"
  while true; do
    assert_owner_and_mode "${cur}" d "root:root" "0755" || return 1
    check_path_acl_clean "${cur}" || return 1
    [[ "${cur}" == "${stop_root}" || "${cur}" == "/" ]] && break
    cur="$(dirname "${cur}")"
  done
  assert_owner_and_mode "${target_dir}" d "${expected_owner}" "${expected_mode}" || return 1
  check_path_acl_clean "${target_dir}" || return 1
  return 0
}

verify_log_dir_full_trust_chain() {
  local log_dir="$1"
  local staging_group="$2"
  local stop_root="${3:-/}"
  verify_root_parented_trust_chain "${log_dir}" "root:${staging_group}" "0750" "${stop_root}"
}

verify_snapshots_dir_full_trust_chain() {
  local snap_dir="$1"
  local staging_group="$2"
  local stop_root="${3:-/}"
  verify_root_parented_trust_chain "${snap_dir}" "root:${staging_group}" "0750" "${stop_root}"
}

# R02: Validate source tarball provenance & promote safely to root-controlled immutable snapshot
validate_source_tarball_provenance() {
  local src_tar="$1"
  local staging_home_forbid="${2:-/var/lib/mas-v4-staging}"
  assert_no_symlink_chain "${src_tar}" || return 1
  [[ -f "${src_tar}" ]] || { fail_abort "Missing or non-regular source tarball: ${src_tar}"; return 1; }
  case "${src_tar}" in
    "${staging_home_forbid}"|"${staging_home_forbid}"/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*)
      fail_abort "Refusing source tarball under worker-writable or shared temp directory: ${src_tar} (stage under root-owned path)"
      return 1
      ;;
  esac
  local src_owner src_mode g_d o_d
  src_owner="$(stat -c '%U:%G' "${src_tar}" 2>/dev/null || printf 'unknown:unknown')"
  src_mode="$(normalize_octal_mode "$(stat -c '%a' "${src_tar}" 2>/dev/null || printf '')")"
  if [[ "${src_owner}" == "masv4-staging:"* ]]; then
    fail_abort "Refusing worker-owned source tarball: ${src_tar} (${src_owner})"
    return 1
  fi
  [[ "${src_mode}" =~ ^[0-7]{4}$ ]] || { fail_abort "Invalid source tarball mode: ${src_mode}"; return 1; }
  g_d="${src_mode:2:1}"; o_d="${src_mode:3:1}"
  if (( (g_d & 2) != 0 || (o_d & 2) != 0 )); then
    fail_abort "Refusing group/world-writable source tarball: ${src_tar} (mode=${src_mode})"
    return 1
  fi
  return 0
}

promote_source_tarball_to_immutable_snapshot() {
  local node_bin="$1"
  local src_tar="$2"
  local snap_dir="$3"
  local snap_tar="$4"
  local staging_group="$5"
  local stop_root="${6:-/}"

  verify_snapshots_dir_full_trust_chain "${snap_dir}" "${staging_group}" "${stop_root}" || return 1
  validate_source_tarball_provenance "${src_tar}" || return 1
  assert_no_symlink_chain "${snap_tar}" || return 1
  [[ ! -e "${snap_tar}" && ! -L "${snap_tar}" ]] || { fail_abort "Refusing pre-existing snapshot target: ${snap_tar}"; return 1; }

  # Single-FD O_NOFOLLOW copy into O_CREAT|O_EXCL destination inside root-controlled snap_dir
  "${node_bin}" -e '
const fs = require("node:fs");
const [src, dst] = process.argv.slice(1);
const MAX_BYTES = 25 * 1024 * 1024;
const oNf = fs.constants.O_NOFOLLOW ?? 0;
const inFd = fs.openSync(src, fs.constants.O_RDONLY | oNf);
try {
  const st = fs.fstatSync(inFd);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_BYTES) {
    throw new Error("Invalid source tarball size or non-regular file");
  }
  const outFd = fs.openSync(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNf, 0o440);
  try {
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_BYTES) throw new Error("Source tarball exceeded 25 MiB during copy");
      fs.writeSync(outFd, buf, 0, n);
    }
    fs.fsyncSync(outFd);
  } finally {
    fs.closeSync(outFd);
  }
} finally {
  fs.closeSync(inFd);
}
' "${src_tar}" "${snap_tar}" || {
    rm -f "${snap_tar}" 2>/dev/null || true
    fail_abort "Failed promoting source tarball to immutable snapshot ${snap_tar}"
    return 1
  }
  chown "root:${staging_group}" "${snap_tar}"
  chmod 0440 "${snap_tar}"
  assert_owner_and_mode "${snap_tar}" f "root:${staging_group}" "0440" || return 1
  check_path_acl_clean "${snap_tar}" || return 1
  return 0
}

# R02: Create release workspace strictly under unprivileged masv4-staging identity (ZERO root writes under STAGING_HOME)
create_worker_release_workspace() {
  local staging_user="$1"
  local staging_home="$2"
  local releases_base="$3"
  local new_workspace="$4"

  assert_owner_and_mode "${staging_home}" d "${staging_user}:${staging_user}" "0750" || return 1
  assert_owner_and_mode "${releases_base}" d "${staging_user}:${staging_user}" "0750" || return 1
  [[ "${new_workspace}" == "${releases_base}/"* ]] || { fail_abort "Workspace escapes releases base: ${new_workspace}"; return 1; }
  [[ "${new_workspace}" =~ ^/[A-Za-z0-9_./-]+$ ]] || { fail_abort "Unsafe characters in workspace path: ${new_workspace}"; return 1; }
  [[ ! -e "${new_workspace}" && ! -L "${new_workspace}" ]] || { fail_abort "Pre-existing release workspace refused: ${new_workspace}"; return 1; }

  local mk_cmd="set -eu
umask 0077
[ ! -L '${staging_home}' ] && [ -d '${staging_home}' ]
[ ! -L '${releases_base}' ] && [ -d '${releases_base}' ]
[ ! -e '${new_workspace}' ] && [ ! -L '${new_workspace}' ]
mkdir '${new_workspace}'
chmod 0700 '${new_workspace}'"
  su -s /bin/sh "${staging_user}" -c "${mk_cmd}" || {
    fail_abort "Failed creating release workspace ${new_workspace} as ${staging_user}"
    return 1
  }
  assert_owner_and_mode "${new_workspace}" d "${staging_user}:${staging_user}" "0700" || return 1
  return 0
}

# R02: Verify ZERO residual processes remain inside runner slice between Phase 1 and Phase 2
assert_zero_residual_runner_procs() {
  local cgroup_root="$1"
  local runner_slice="$2"
  assert_no_symlink_chain "${cgroup_root}" || return 1
  local cg_rel=""
  cg_rel="$(systemctl show -p ControlGroup --value "${runner_slice}" 2>/dev/null || printf '')"
  cg_rel="${cg_rel//$'\r'/}"
  cg_rel="${cg_rel%$'\n'}"
  if [[ -z "${cg_rel}" || ! -d "${cgroup_root}${cg_rel}" ]]; then
    return 0
  fi
  local slice_dir="${cgroup_root}${cg_rel}"
  assert_no_symlink_chain "${slice_dir}" || return 1
  local found_pids=""
  local pfile pid_content
  while IFS= read -r pfile; do
    [[ -r "${pfile}" ]] || continue
    pid_content="$(tr -d '[:space:]' < "${pfile}" 2>/dev/null || printf '')"
    if [[ -n "${pid_content}" ]]; then
      found_pids="${found_pids:+${found_pids},}${pfile}:${pid_content}"
    fi
  done < <(find "${slice_dir}" -type f -name 'cgroup.procs' 2>/dev/null || true)

  if [[ -n "${found_pids}" ]]; then
    fail_abort "Residual worker processes detected in ${runner_slice} before Phase 2: ${found_pids}"
    return 1
  fi
  return 0
}

# R02: Independently verify workspace files against ROOT-OWNED immutable manifest (NEVER trusts worker copy!)
verify_workspace_against_immutable_manifest() {
  local node_bin="$1"
  local workspace_dir="$2"
  local immutable_manifest="$3"
  local staging_group="$4"

  assert_owner_and_mode "${immutable_manifest}" f "root:${staging_group}" "0440" || return 1
  assert_no_symlink_chain "${workspace_dir}" || return 1
  [[ -d "${workspace_dir}" ]] || { fail_abort "Missing workspace directory: ${workspace_dir}"; return 1; }

  "${node_bin}" -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [wsDir, manPath] = process.argv.slice(1);
const oNf = fs.constants.O_NOFOLLOW ?? 0;

function readRegularNoFollow(absPath) {
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | oNf);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("Non-regular file: " + absPath);
    const h = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      h.update(buf.subarray(0, n));
    }
    return { bytes: total, sha: h.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

const manBuf = fs.readFileSync(manPath);
const manText = manBuf.toString("utf8").trim();
if (!manText) throw new Error("Empty immutable manifest");
const lines = manText.split("\n");
const wsReal = fs.realpathSync(wsDir);

for (const line of lines) {
  const m = line.match(/^([0-9a-f]{64})  ([^ ]+)  \((\d+) bytes\)$/);
  if (!m) throw new Error("Malformed immutable manifest line: " + line);
  const [, expSha, rel, expBytesStr] = m;
  if (rel.startsWith("/") || rel.includes("\\") || rel.split("/").includes("..")) {
    throw new Error("Unsafe relative path in immutable manifest: " + rel);
  }
  const abs = path.join(wsReal, rel);
  // Check no symlink at any parent segment inside workspace
  let cur = abs;
  while (cur !== wsReal && cur.startsWith(wsReal + path.sep)) {
    const lst = fs.lstatSync(cur);
    if (lst.isSymbolicLink()) throw new Error("Symlink planted in workspace: " + cur);
    cur = path.dirname(cur);
  }
  const actual = readRegularNoFollow(abs);
  if (actual.sha !== expSha || actual.bytes !== Number.parseInt(expBytesStr, 10)) {
    throw new Error(`Workspace tampering detected on ${rel}: expected=${expSha} (${expBytesStr}B), actual=${actual.sha} (${actual.bytes}B)`);
  }
}
console.log(`[PASS] Verified ${lines.length} workspace source files against root-owned immutable manifest (${path.basename(manPath)})`);
' "${workspace_dir}" "${immutable_manifest}" || {
    fail_abort "Workspace integrity verification against root-owned immutable manifest FAILED!"
    return 1
  }
  return 0
}

compute_staging_disk_usage_mib() {
  local -a existing_dirs=()
  local d
  for d in "$@"; do
    [[ -n "${d}" && -d "${d}" && ! -L "${d}" ]] && existing_dirs+=("${d}")
  done
  if (( ${#existing_dirs[@]} == 0 )); then
    printf '0'
    return 0
  fi
  local du_out
  du_out="$(du -sm "${existing_dirs[@]}" 2>/dev/null || printf '')"
  awk '{sum += $1} END {print sum + 0}' <<< "${du_out}"
}

sl2e_bounded_log_sink() {
  local log_file="$1"
  local max_bytes="$2"
  local written=0
  local line
  local line_bytes
  while IFS= read -r line || [[ -n "${line}" ]]; do
    printf '%s\n' "${line}"
    line_bytes=$(( ${#line} + 1 ))
    written=$(( written + line_bytes ))
    if (( written > max_bytes )); then
      printf '\n[ABORT] Bounded runner log limit exceeded (> %d bytes)\n' "${max_bytes}" >&2
      return 1
    fi
    if ! printf '%s\n' "${line}" >> "${log_file}"; then
      printf '[ABORT] Log write failure to %s!\n' "${log_file}" >&2
      return 1
    fi
  done
  return 0
}

# R03 FIX: Atomic capture of entire PIPESTATUS array immediately after pipeline (nounset-safe & errexit-preserving!)
run_cmd_with_bounded_log() {
  local log_file="$1"
  local max_bytes="$2"
  shift 2
  [[ "${1:-}" == "--" ]] && shift
  local -a pipe_rc=()
  local run_rc=1
  local sink_rc=1
  local had_errexit=0
  [[ $- == *e* ]] && had_errexit=1

  set +e
  "$@" 2>&1 | sl2e_bounded_log_sink "${log_file}" "${max_bytes}"
  pipe_rc=("${PIPESTATUS[@]}")
  if (( had_errexit == 1 )); then
    set -e
  fi

  run_rc="${pipe_rc[0]:-1}"
  sink_rc="${pipe_rc[1]:-1}"
  if (( sink_rc != 0 )); then
    fail_abort "Bounded log sink failed (sink_rc=${sink_rc}, cmd_rc=${run_rc}, max_bytes=${max_bytes})"
    return 1
  fi
  return "${run_rc}"
}

resolve_self_cgroup_dir() {
  local cgroup_root="$1"
  local expected_slice_segment="$2"
  assert_no_symlink_chain "${cgroup_root}" || return 1
  [[ -r /proc/self/cgroup ]] || { fail_abort 'Unreadable /proc/self/cgroup'; return 1; }
  local self_rel
  self_rel="$(awk -F: '$1=="0" {if (v=="") v=$3} END {print v}' /proc/self/cgroup)"
  [[ -n "${self_rel}" && "${self_rel}" == /* ]] || { fail_abort "Invalid /proc/self/cgroup path: '${self_rel}'"; return 1; }
  case "/${self_rel}/" in
    *"/${expected_slice_segment}/"*) ;;
    *)
      fail_abort "SL2E-F07 BREACH: Worker /proc/self/cgroup '${self_rel}' is NOT inside '${expected_slice_segment}'!"
      return 1
      ;;
  esac
  local full_dir="${cgroup_root}${self_rel}"
  assert_no_symlink_chain "${full_dir}" || return 1
  [[ -d "${full_dir}" ]] || { fail_abort "Missing resolved self cgroup directory: ${full_dir}"; return 1; }
  printf '%s' "${full_dir}"
}

parse_cpu_max_ok() {
  local raw="${1:-}"
  raw="${raw//$'\r'/}"
  if [[ "${raw}" =~ ^max[[:space:]]+[0-9]+$ ]]; then
    return 2
  fi
  if [[ "${raw}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
    local quota="${BASH_REMATCH[1]}" period="${BASH_REMATCH[2]}"
    (( period > 0 && quota > 0 && quota <= 2 * period )) && return 0
    return 1
  fi
  return 1
}

verify_cgroup_limits_in_hierarchy() {
  local cgroup_root="$1"
  local target_dir="$2"
  local expected_slice_segment="$3"

  assert_no_symlink_chain "${cgroup_root}" || return 1
  assert_no_symlink_chain "${target_dir}" || return 1
  [[ -d "${target_dir}" ]] || { fail_abort "Missing cgroup dir: ${target_dir}"; return 1; }

  local root_canon target_canon
  root_canon="$(readlink -f "${cgroup_root}")"
  target_canon="$(readlink -f "${target_dir}")"
  [[ "${target_canon}" == "${root_canon}/"* ]] || { fail_abort "Outside cgroup root: ${target_canon}"; return 1; }
  local rel_under_root="${target_canon#"${root_canon}"}"
  case "/${rel_under_root}/" in
    *"/${expected_slice_segment}/"*) ;;
    *) fail_abort "Path '${rel_under_root}' missing '${expected_slice_segment}'"; return 1 ;;
  esac

  local eff_mem="" eff_pids="" eff_cpu="" eff_cpu_num="" eff_cpu_den=""
  local cur="${target_canon}"
  while [[ "${cur}" != "${root_canon}" && "${cur}" == "${root_canon}/"* ]]; do
    if [[ -r "${cur}/memory.max" ]]; then
      local mraw
      mraw="$(tr -d '[:space:]' < "${cur}/memory.max" 2>/dev/null || printf '')"
      if [[ "${mraw}" != "max" ]]; then
        [[ "${mraw}" =~ ^[0-9]+$ ]] && (( mraw > 0 )) || { fail_abort "Malformed memory.max at ${cur}: '${mraw}'"; return 1; }
        [[ -z "${eff_mem}" ]] || (( mraw < eff_mem )) && eff_mem="${mraw}"
      fi
    fi
    if [[ -r "${cur}/pids.max" ]]; then
      local praw
      praw="$(tr -d '[:space:]' < "${cur}/pids.max" 2>/dev/null || printf '')"
      if [[ "${praw}" != "max" ]]; then
        [[ "${praw}" =~ ^[0-9]+$ ]] && (( praw > 0 )) || { fail_abort "Malformed pids.max at ${cur}: '${praw}'"; return 1; }
        [[ -z "${eff_pids}" ]] || (( praw < eff_pids )) && eff_pids="${praw}"
      fi
    fi
    if [[ -r "${cur}/cpu.max" ]]; then
      local craw="" c_rc=0
      IFS= read -r craw < "${cur}/cpu.max" || true
      parse_cpu_max_ok "${craw}" || c_rc=$?
      (( c_rc == 1 )) && { fail_abort "Malformed or excessive cpu.max at ${cur}: '${craw}'"; return 1; }
      if (( c_rc == 0 )) && [[ "${craw}" =~ ^([0-9]+)[[:space:]]+([0-9]+)$ ]]; then
        local cnum="${BASH_REMATCH[1]}" cden="${BASH_REMATCH[2]}"
        if [[ -z "${eff_cpu}" ]] || (( cnum * eff_cpu_den < eff_cpu_num * cden )); then
          eff_cpu="${craw}"; eff_cpu_num="${cnum}"; eff_cpu_den="${cden}"
        fi
      fi
    fi
    cur="$(dirname "${cur}")"
  done

  [[ -n "${eff_mem}" ]] && (( eff_mem > 0 && eff_mem <= CGROUP_MEM_CEILING )) || { fail_abort "Effective memory.max invalid/unlimited: ${eff_mem:-none}"; return 1; }
  [[ -n "${eff_cpu}" ]] && (( eff_cpu_num > 0 && eff_cpu_den > 0 && eff_cpu_num <= 2 * eff_cpu_den )) || { fail_abort "Effective cpu.max invalid/unlimited: ${eff_cpu:-none}"; return 1; }
  [[ -n "${eff_pids}" ]] && (( eff_pids > 0 && eff_pids <= CGROUP_PIDS_CEILING )) || { fail_abort "Effective pids.max invalid/unlimited: ${eff_pids:-none}"; return 1; }
  printf 'memory.max=%s|cpu.max=%s|pids.max=%s|cgroup=%s' "${eff_mem}" "${eff_cpu}" "${eff_pids}" "${rel_under_root}"
  return 0
}

bounded_stream_audit_and_extract() {
  local node_bin="$1"
  local tar_path="$2"
  local expected_sha="$3"
  local extract_dir="${4:-}"
  local write_manifest_out="${5:-}"

  "${node_bin}" -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");

const [tarPath, expectedSha, extractDir, writeManifestOut] = process.argv.slice(1);
const MAX_COMPRESSED = 25 * 1024 * 1024;
const MAX_UNCOMPRESSED = 50 * 1024 * 1024;
const RAW_LIMIT = MAX_UNCOMPRESSED + 1024 * 1024;
const FORBIDDEN = [/(^|\/)\.git(\/|$)/i, /(^|\/)node_modules(\/|$)/i, /(^|\/)\.env(\.(?!example$)[^/]*)?$/i, /^data\//i, /^backups\//i, /^legacy\//i];

(async () => {
  const oNf = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(tarPath, fs.constants.O_RDONLY | oNf);
  const st = fs.fstatSync(fd);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_COMPRESSED) {
    fs.closeSync(fd);
    throw new Error("Invalid archive file or compressed size exceeds 25 MiB");
  }
  const rs = fs.createReadStream(null, { fd, autoClose: true, start: 0 });
  let compBytes = 0, uncompBytes = 0, payloadBytes = 0;
  const tarHash = crypto.createHash("sha256");

  const meter = new Transform({
    transform(chunk, _e, cb) {
      compBytes += chunk.length;
      if (compBytes > MAX_COMPRESSED) return cb(new Error("Compressed stream cap exceeded"));
      tarHash.update(chunk);
      cb(null, chunk);
    }
  });
  const gunzip = zlib.createGunzip({ chunkSize: 32 * 1024, maxOutputLength: RAW_LIMIT });

  let tail = Buffer.alloc(0), state = "HEADER", cur = null, rem = 0, pad = 0, curFd = null, eof = false;
  const seen = new Set(), parsed = new Map(), manChunks = [];
  let manBytes = 0;

  const finishFile = () => {
    if (curFd !== null) { fs.closeSync(curFd); curFd = null; }
    parsed.set(cur.name, { sha: cur.hash.digest("hex"), bytes: cur.size });
    cur = null;
    state = pad > 0 ? "PAD" : "HEADER";
  };

  const onHdr = (hdr) => {
    if (hdr.every((b) => b === 0)) { eof = true; state = "EOF"; return; }
    const rec = Number.parseInt(hdr.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : hdr[i];
    if (!Number.isFinite(rec) || rec !== sum) throw new Error("Invalid USTAR header checksum");
    const type = hdr.subarray(156, 157).toString("ascii");
    if (type !== "0" && type !== "\0") throw new Error("Forbidden tar entry type: " + type);
    const n = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const p = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const full = p ? `${p}/${n}` : n;
    if (!full || full.startsWith("/") || full.includes("\\") || full.split("/").includes("..")) {
      throw new Error("Unsafe tar member path: " + full);
    }
    if (full !== "SL2E-SOURCE-MANIFEST-SHA256.txt" && FORBIDDEN.some((r) => r.test(full))) {
      throw new Error("Forbidden path pattern in archive: " + full);
    }
    if (seen.has(full)) throw new Error("Duplicate tar member: " + full);
    seen.add(full);
    const szStr = hdr.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    if (!/^[0-7]+$/.test(szStr)) throw new Error("Bad size string: " + full);
    const sz = Number.parseInt(szStr, 8);
    if (!Number.isSafeInteger(sz) || sz < 0) throw new Error("Bad size: " + full);
    payloadBytes += sz;
    if (payloadBytes > MAX_UNCOMPRESSED) throw new Error("Uncompressed archive exceeds 50 MiB cap");
    rem = sz; pad = (512 - (sz % 512)) % 512;
    cur = { name: full, size: sz, hash: crypto.createHash("sha256") };
    if (extractDir && full !== "SL2E-SOURCE-MANIFEST-SHA256.txt") {
      const dest = path.join(extractDir, full);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const mode = full.endsWith(".sh") || full.endsWith(".mjs") ? 0o755 : 0o644;
      curFd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNf, mode);
    }
    if (sz === 0) finishFile(); else state = "DATA";
  };

  const sink = new Transform({
    transform(chunk, _e, cb) {
      try {
        uncompBytes += chunk.length;
        if (uncompBytes > RAW_LIMIT) throw new Error("Decompressed stream limit exceeded");
        tail = tail.length ? Buffer.concat([tail, chunk]) : chunk;
        while (tail.length > 0) {
          if (state === "EOF") {
            if (tail.length >= 512) {
              if (!tail.subarray(0, 512).every((b) => b === 0)) throw new Error("Non-zero trailer after EOF");
              tail = tail.subarray(512);
              continue;
            }
            break;
          }
          if (state === "HEADER") {
            if (tail.length < 512) break;
            const hdr = tail.subarray(0, 512);
            tail = tail.subarray(512);
            onHdr(hdr);
            continue;
          }
          if (state === "DATA") {
            const take = Math.min(rem, tail.length);
            const slice = tail.subarray(0, take);
            cur.hash.update(slice);
            if (cur.name === "SL2E-SOURCE-MANIFEST-SHA256.txt") {
              manBytes += slice.length;
              if (manBytes > 1024 * 1024) throw new Error("Manifest too large");
              manChunks.push(Buffer.from(slice));
            }
            if (curFd !== null) fs.writeSync(curFd, slice);
            rem -= take;
            tail = tail.subarray(take);
            if (rem === 0) finishFile();
            continue;
          }
          if (state === "PAD") {
            const skip = Math.min(pad, tail.length);
            pad -= skip;
            tail = tail.subarray(skip);
            if (pad === 0) state = "HEADER";
          }
        }
        cb();
      } catch (err) {
        if (curFd !== null) { try { fs.closeSync(curFd); } catch {} curFd = null; }
        cb(err);
      }
    }
  });

  await pipeline(rs, meter, gunzip, sink);
  if (state !== "EOF" || !eof || rem > 0 || pad > 0 || (tail.length > 0 && !tail.every((b) => b === 0))) {
    throw new Error("Truncated tar stream");
  }
  const actualSha = tarHash.digest("hex");
  if (actualSha !== expectedSha) throw new Error(`Archive SHA-256 mismatch: expected=${expectedSha}, actual=${actualSha}`);
  if (!parsed.has("SL2E-SOURCE-MANIFEST-SHA256.txt")) throw new Error("Missing SL2E-SOURCE-MANIFEST-SHA256.txt");

  const manBuf = Buffer.concat(manChunks);
  const lines = manBuf.toString("utf8").trim().split("\n");
  if (lines.length + 1 !== parsed.size) throw new Error(`Manifest/archive member count mismatch (${lines.length + 1} vs ${parsed.size})`);
  for (const line of lines) {
    const m = line.match(/^([0-9a-f]{64})  ([^ ]+)  \((\d+) bytes\)$/);
    if (!m) throw new Error("Invalid manifest line: " + line);
    const p = parsed.get(m[2]);
    if (!p || p.sha !== m[1] || p.bytes !== Number.parseInt(m[3], 10)) {
      throw new Error("Archive member mismatch vs manifest: " + m[2]);
    }
  }
  if (writeManifestOut) {
    const mFd = fs.openSync(writeManifestOut, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNf, 0o440);
    try { fs.writeSync(mFd, manBuf); fs.fsyncSync(mFd); } finally { fs.closeSync(mFd); }
  }
  console.log(`[PASS] Stream-verified immutable archive: sha256=${actualSha}, members=${parsed.size}, uncompressed=${payloadBytes} B${extractDir ? " [EXTRACTED]" : ""}`);
})().catch((e) => { console.error("[FAIL]", e.message); process.exit(1); });
' "${tar_path}" "${expected_sha}" "${extract_dir}" "${write_manifest_out}"
}

# R01: Closed-world 36-key contract loader & invariant validator
load_sl2e_paths_contract() {
  local script_dir contract_file require_root_owner
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  contract_file="${1:-}"
  require_root_owner="${2:-0}"

  if [[ -z "${contract_file}" ]]; then
    if [[ "$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")" == "/usr/local/libexec/mas-v4-sl2e-remote-run" ]]; then
      contract_file="/etc/mas-v4-staging/sl2e-common-paths.env"
      require_root_owner=1
    else
      contract_file="${script_dir}/sl2e-common-paths.env"
    fi
  fi

  [[ ! -L "${contract_file}" && -f "${contract_file}" ]] || {
    fail_abort "Missing or symlinked shared contract file: ${contract_file}"
    return 1
  }
  case "${contract_file}" in
    /var/lib/mas-v4-staging|/var/lib/mas-v4-staging/*|/tmp|/tmp/*|/var/tmp|/var/tmp/*)
      fail_abort "Refusing untrusted or worker-writable shared contract path: ${contract_file}"
      return 1
      ;;
  esac

  local c_owner c_mode g_d o_d
  c_owner="$(stat -c '%U:%G' "${contract_file}" 2>/dev/null || printf 'unknown:unknown')"
  c_mode="$(normalize_octal_mode "$(stat -c '%a' "${contract_file}" 2>/dev/null || printf '')")"
  if [[ "${c_owner}" == "masv4-staging:"* || "${c_owner}" == *":masv4-staging" ]]; then
    fail_abort "Refusing worker-owned shared contract: ${contract_file} (${c_owner})"
    return 1
  fi
  if (( require_root_owner == 1 )) && [[ "${c_owner}" != "root:root" ]]; then
    fail_abort "Installed contract must be owned root:root on ${contract_file}, actual=${c_owner}"
    return 1
  fi
  [[ "${c_mode}" =~ ^[0-7]{4}$ ]] || { fail_abort "Invalid contract mode: ${c_mode}"; return 1; }
  g_d="${c_mode:2:1}"; o_d="${c_mode:3:1}"
  if (( (g_d & 2) != 0 || (o_d & 2) != 0 )); then
    fail_abort "Refusing group/world-writable shared contract: ${contract_file} (mode=${c_mode})"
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
      fail_abort "Malformed contract line in ${contract_file}: ${line}"
      return 1
    }
    key="${BASH_REMATCH[1]}"
    val="${BASH_REMATCH[2]}"
    [[ -z "${seen_kv[${key}]+x}" ]] || { fail_abort "Duplicate key in ${contract_file}: ${key}"; return 1; }
    [[ -n "${expected_kv[${key}]+x}" ]] || { fail_abort "Unexpected key in ${contract_file}: ${key}"; return 1; }
    [[ "${val}" == "${expected_kv[${key}]}" ]] || {
      fail_abort "Contract invariant mismatch on ${key}: expected=${expected_kv[${key}]}, actual=${val}"
      return 1
    }
    seen_kv["${key}"]=1
  done < "${contract_file}"
  for key in "${!expected_kv[@]}"; do
    [[ -n "${seen_kv[${key}]+x}" ]] || { fail_abort "Missing required key in ${contract_file}: ${key}"; return 1; }
  done
  return 0
}

if [[ "${BASH_SOURCE[0]}" != "$0" && "${SL2E_ALLOW_SOURCE:-0}" == "1" ]]; then
  return 0
fi

_cli_fail_abort() {
  fail_abort "$1" || true
  exit 1
}

EXECUTE_RUN=0
CONFIRM_MAINT_WINDOW=0
EXPECTED_SHA256=""
STAGING_HOME="/var/lib/mas-v4-staging"
SOURCE_TARBALL="/root/mas-v4-sl2e-stage/MAS-V4-SL2E-STAGING-SOURCE.tar.gz"
RELEASES_BASE="/var/lib/mas-v4-staging/releases"
SNAPSHOTS_BASE="/var/lib/mas-v4-staging-snapshots"
LEGACY_OBSOLETE_SNAPSHOTS_DIR="/var/lib/mas-v4-staging/verified-snapshots"
LOG_DIR="/var/lib/mas-v4-staging-logs"
LEGACY_OBSOLETE_LOG_DIR="/var/log/mas-v4-staging"
PG_CLUSTER_LOG_DIR="/var/lib/mas-v4-staging-pglogs"
PG_DATA_DIR="/var/lib/postgresql/16/mas_v4_staging"
RUNTIME_ENV="/etc/mas-v4-staging/staging-runtime.env"
ADMIN_ENV="/etc/mas-v4-staging/staging-admin.env"
INSTALLED_CONTRACT_FILE="/etc/mas-v4-staging/sl2e-common-paths.env"
NODE_SYMLINK="/opt/mas-v4-staging/runtime/node"
RUNNER_SLICE="mas-v4-staging-runner.slice"
PROBE_DIR="/usr/local/libexec"
INSTALLED_RUNNER="/usr/local/libexec/mas-v4-sl2e-remote-run"
LOCK_FILE="/run/mas-v4-sl2e-runner.lock"
STAGING_USER="masv4-staging"
WORKER_PHASE=""
INTERNAL_WORKSPACE=""
IMMUTABLE_TARBALL=""
IMMUTABLE_MANIFEST=""
DEV_BOOTSTRAP_MODE="fresh"
TEST_BOOTSTRAP_MODE="fresh"

load_sl2e_paths_contract || _cli_fail_abort 'Invalid or missing sl2e-common-paths.env contract'

usage() {
  cat <<'EOF'
Usage: sl2e-06-remote-staging-run.sh [options]
  --dry-run                         Verify archive SHA-256 & bounded USTAR structure without unpacking (default)
  --execute                         Execute inside bounded mas-v4-staging-runner.slice (requires root + --confirm-maintenance-window + --expected-sha256)
  --confirm-maintenance-window      Mandatory attestation that school CBT exams are NOT running
  --expected-sha256 <64hex>         Mandatory independently supplied SHA-256 of MAS-V4-SL2E-STAGING-SOURCE.tar.gz
  --tarball <path>                  Path to root-staged source tarball (default: /root/mas-v4-sl2e-stage/MAS-V4-SL2E-STAGING-SOURCE.tar.gz; NEVER under /var/lib/mas-v4-staging or /tmp)
  --dev-bootstrap-mode <mode>       mas_v4_sl2_dev mode: fresh (default), continue-interrupted, or existing
  --test-bootstrap-mode <mode>      mas_v4_sl2_test mode: fresh (default), continue-interrupted, or existing
  -h, --help                        Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) EXECUTE_RUN=0 ;;
    --execute) EXECUTE_RUN=1 ;;
    --confirm-maintenance-window) CONFIRM_MAINT_WINDOW=1 ;;
    --expected-sha256)
      [[ $# -ge 2 ]] || { printf '[ERROR] --expected-sha256 requires 64 hex chars\n' >&2; exit 2; }
      EXPECTED_SHA256="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
      shift
      ;;
    --tarball)
      [[ $# -ge 2 ]] || { printf '[ERROR] --tarball requires path\n' >&2; exit 2; }
      SOURCE_TARBALL="$2"
      shift
      ;;
    --dev-bootstrap-mode)
      [[ $# -ge 2 ]] || { printf '[ERROR] --dev-bootstrap-mode requires fresh|continue-interrupted|existing\n' >&2; exit 2; }
      [[ "$2" == "fresh" || "$2" == "continue-interrupted" || "$2" == "existing" ]] || {
        printf '[ERROR] Invalid --dev-bootstrap-mode: %s (expected fresh, continue-interrupted, or existing)\n' "$2" >&2
        exit 2
      }
      DEV_BOOTSTRAP_MODE="$2"
      shift
      ;;
    --test-bootstrap-mode)
      [[ $# -ge 2 ]] || { printf '[ERROR] --test-bootstrap-mode requires fresh|continue-interrupted|existing\n' >&2; exit 2; }
      [[ "$2" == "fresh" || "$2" == "continue-interrupted" || "$2" == "existing" ]] || {
        printf '[ERROR] Invalid --test-bootstrap-mode: %s (expected fresh, continue-interrupted, or existing)\n' "$2" >&2
        exit 2
      }
      TEST_BOOTSTRAP_MODE="$2"
      shift
      ;;
    --internal-phase)
      [[ $# -ge 5 ]] || { printf '[ERROR] --internal-phase <deps|db> <workspace> <immutable_tar> <immutable_manifest>\n' >&2; exit 2; }
      WORKER_PHASE="$2"
      INTERNAL_WORKSPACE="$3"
      IMMUTABLE_TARBALL="$4"
      IMMUTABLE_MANIFEST="$5"
      EXECUTE_RUN=1
      shift 4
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

[[ "${EXPECTED_SHA256}" =~ ^[0-9a-f]{64}$ ]] || _cli_fail_abort 'Must pass valid 64-hex --expected-sha256 independently supplied from Stage 05!'

# Verify full Node.js installation path chain before executing node
assert_no_symlink_chain "/opt/mas-v4-staging/runtime" || exit 1
[[ -L "${NODE_SYMLINK}" ]] || _cli_fail_abort "Missing ${NODE_SYMLINK} symlink"
NODE_REAL_DIR="$(readlink -f "${NODE_SYMLINK}")"
NODE_BIN="${NODE_REAL_DIR}/bin/node"
assert_owner_and_mode "/opt" d "root:root" "0755" || exit 1
assert_owner_and_mode "/opt/mas-v4-staging" d "root:root" "0755" || exit 1
assert_owner_and_mode "/opt/mas-v4-staging/runtime" d "root:root" "0755" || exit 1
assert_owner_and_mode "${NODE_REAL_DIR}" d "root:root" "0755" || exit 1
assert_owner_and_mode "${NODE_BIN}" f "root:root" "0755" || exit 1

if [[ -z "${WORKER_PHASE}" ]]; then
  validate_source_tarball_provenance "${SOURCE_TARBALL}" "${STAGING_HOME}" || exit 1
  bounded_stream_audit_and_extract "${NODE_BIN}" "${SOURCE_TARBALL}" "${EXPECTED_SHA256}" "" ""
fi

if [[ "${EXECUTE_RUN}" -eq 0 ]]; then
  printf '[DRY-RUN] Bounded streaming archive checksum, USTAR structure, and Node runtime (%s) verified (logs=%s, snapshots=%s).\n' "$("${NODE_BIN}" -v)" "${LOG_DIR}" "${SNAPSHOTS_BASE}"
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
  exit 0
fi

check_budgets_and_services() {
  local phase_label="$1"
  local b_apache="$2"
  local b_mariadb="$3"
  local b_ssh="$4"

  local root_free_gib staging_used_mib
  root_free_gib=$(( $(df -Pk / | awk 'NR==2 {print $4}') / 1024 / 1024 ))
  (( root_free_gib >= ROOT_FREE_MIN_GIB )) || _cli_fail_abort "[${phase_label}] Root disk free too low: ${root_free_gib} GiB (< ${ROOT_FREE_MIN_GIB} GiB)"
  # Non-overlapping top-level sibling staging directories (zero double counting!)
  staging_used_mib="$(compute_staging_disk_usage_mib "${STAGING_HOME}" "${LOG_DIR}" "${SNAPSHOTS_BASE}" "${PG_CLUSTER_LOG_DIR}" "${PG_DATA_DIR}")"
  (( staging_used_mib <= STAGING_DISK_BUDGET_MIB )) || _cli_fail_abort "[${phase_label}] Staging disk budget exceeded: ${staging_used_mib} MiB (> ${STAGING_DISK_BUDGET_MIB} MiB)"

  [[ ! -e /etc/postgresql/16/main && ! -L /etc/postgresql/16/main ]] || _cli_fail_abort "[${phase_label}] SL2E-R01 breach!"
  local a_now m_now s_now
  a_now="$(systemctl is-active apache2.service 2>/dev/null || printf 'inactive')"
  m_now="$(systemctl is-active mariadb.service 2>/dev/null || printf 'inactive')"
  s_now="$(systemctl is-active ssh.service 2>/dev/null || printf 'inactive')"
  if [[ "${b_apache}" == "active" && "${a_now}" != "active" ]] || \
     [[ "${b_mariadb}" == "active" && "${m_now}" != "active" ]] || \
     [[ "${b_ssh}" == "active" && "${s_now}" != "active" ]]; then
    _cli_fail_abort "[${phase_label}] Protected school service degraded! apache2=${a_now} mariadb=${m_now} ssh=${s_now}"
  fi
  printf '[PASS] [%s] Budgets & services OK (diskFree=%d GiB, stagingUsed=%d MiB across home+logs+snapshots+pglogs+pgdata, apache2=%s, mariadb=%s, ssh=%s)\n' \
    "${phase_label}" "${root_free_gib}" "${staging_used_mib}" "${a_now}" "${m_now}" "${s_now}"
}

# ==============================================================================
# PARENT DISPATCHER (Root — Lock, Immutable Snapshot+Manifest, Protected Log, Two Phases)
# ==============================================================================
if [[ -z "${WORKER_PHASE}" ]]; then
  [[ "$(id -u)" -eq 0 ]] || _cli_fail_abort '--execute must run as root to spawn bounded workers safely'
  [[ "${CONFIRM_MAINT_WINDOW}" -eq 1 ]] || _cli_fail_abort '--execute requires --confirm-maintenance-window'
  assert_owner_and_mode "${INSTALLED_CONTRACT_FILE}" f "root:root" "0644" || exit 1
  check_path_acl_clean "${INSTALLED_CONTRACT_FILE}" || exit 1
  load_sl2e_paths_contract "${INSTALLED_CONTRACT_FILE}" 1 || exit 1
  assert_owner_and_mode "${RUNTIME_ENV}" f "root:${STAGING_USER}" "0640" || exit 1
  check_path_acl_clean "${RUNTIME_ENV}" || exit 1
  assert_owner_and_mode "${ADMIN_ENV}" f "root:root" "0600" || exit 1
  check_path_acl_clean "${ADMIN_ENV}" || exit 1
  assert_owner_and_mode "${PROBE_DIR}" d "root:root" "0755" || exit 1
  check_path_acl_clean "${PROBE_DIR}" || exit 1
  verify_log_dir_full_trust_chain "${LOG_DIR}" "${STAGING_USER}" || exit 1
  verify_snapshots_dir_full_trust_chain "${SNAPSHOTS_BASE}" "${STAGING_USER}" || exit 1
  [[ ! -e "${LEGACY_OBSOLETE_LOG_DIR}" && ! -L "${LEGACY_OBSOLETE_LOG_DIR}" ]] || _cli_fail_abort "Obsolete log path ${LEGACY_OBSOLETE_LOG_DIR} present; inspect before running!"
  [[ ! -e "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" && ! -L "${LEGACY_OBSOLETE_SNAPSHOTS_DIR}" ]] || _cli_fail_abort "Obsolete worker-parented snapshot path ${LEGACY_OBSOLETE_SNAPSHOTS_DIR} present; inspect before running!"

  exec 9> "${LOCK_FILE}"
  flock -n 9 || _cli_fail_abort "Another SL2E staging runner instance holds ${LOCK_FILE} — parallel runs refused!"

  APACHE_BEFORE="$(systemctl is-active apache2.service 2>/dev/null || printf 'inactive')"
  MARIADB_BEFORE="$(systemctl is-active mariadb.service 2>/dev/null || printf 'inactive')"
  SSH_BEFORE="$(systemctl is-active ssh.service 2>/dev/null || printf 'inactive')"
  check_budgets_and_services "PRE-RUN" "${APACHE_BEFORE}" "${MARIADB_BEFORE}" "${SSH_BEFORE}"

  su -s /bin/sh "${STAGING_USER}" -c "sudo -n /usr/local/libexec/mas-v4-sl2e-cluster-probe" >/dev/null || _cli_fail_abort 'Pre-run native cluster probe failed'

  verify_existing_runner_identity "${INSTALLED_RUNNER}" "${RUNNER_IDENTITY_MARKER}" || exit 1
  install -m 0755 -o root -g root "$0" "${INSTALLED_RUNNER}"

  STAMP="$(date -u '+%Y%m%dT%H%M%SZ')-$$"
  NEW_WORKSPACE="${RELEASES_BASE}/rel-${STAMP}"
  # Create release workspace strictly under masv4-staging identity (ZERO root writes under STAGING_HOME)
  create_worker_release_workspace "${STAGING_USER}" "${STAGING_HOME}" "${RELEASES_BASE}" "${NEW_WORKSPACE}" || exit 1

  # Promote verified tarball into root-anchored /var/lib/mas-v4-staging-snapshots & extract root-owned immutable manifest
  SNAPSHOT_TAR="${SNAPSHOTS_BASE}/src-${STAMP}.tar.gz"
  SNAPSHOT_MANIFEST="${SNAPSHOTS_BASE}/manifest-${STAMP}.sha256"
  promote_source_tarball_to_immutable_snapshot "${NODE_BIN}" "${SOURCE_TARBALL}" "${SNAPSHOTS_BASE}" "${SNAPSHOT_TAR}" "${STAGING_USER}" || exit 1
  bounded_stream_audit_and_extract "${NODE_BIN}" "${SNAPSHOT_TAR}" "${EXPECTED_SHA256}" "" "${SNAPSHOT_MANIFEST}"
  chown "root:${STAGING_USER}" "${SNAPSHOT_MANIFEST}"
  chmod 0440 "${SNAPSHOT_MANIFEST}"
  assert_owner_and_mode "${SNAPSHOT_MANIFEST}" f "root:${STAGING_USER}" "0440" || exit 1
  check_path_acl_clean "${SNAPSHOT_MANIFEST}" || exit 1

  RUN_LOG="${LOG_DIR}/sl2e-stage06-${STAMP}.log"
  prepare_protected_log_file "${LOG_DIR}" "${RUN_LOG}" "${STAGING_USER}" || exit 1

  run_bounded_phase() {
    local phase_arg="$1"
    shift
    local -a extra_env_args=("$@")
    local unit_name="mas-v4-sl2e-${phase_arg}-${STAMP}.service"
    run_cmd_with_bounded_log "${RUN_LOG}" "${MAX_LOG_BYTES}" -- \
      systemd-run \
      --unit="${unit_name}" \
      --wait \
      --pipe \
      --collect \
      --uid="${STAGING_USER}" \
      --gid="${STAGING_USER}" \
      --slice="${RUNNER_SLICE}" \
      --property=KillMode=control-group \
      --property=PrivateTmp=yes \
      --working-directory="${NEW_WORKSPACE}" \
      "${extra_env_args[@]}" \
      "${INSTALLED_RUNNER}" \
      --expected-sha256 "${EXPECTED_SHA256}" \
      --dev-bootstrap-mode "${DEV_BOOTSTRAP_MODE}" \
      --test-bootstrap-mode "${TEST_BOOTSTRAP_MODE}" \
      --internal-phase "${phase_arg}" "${NEW_WORKSPACE}" "${SNAPSHOT_TAR}" "${SNAPSHOT_MANIFEST}"
  }

  printf '[PHASE 1/2] Dispatching credential-free dependency & build worker into %s...\n' "${RUNNER_SLICE}"
  run_bounded_phase "deps" || exit $?

  # R02: Enforce clean phase boundary before credential-bearing Phase 2
  assert_zero_residual_runner_procs "/sys/fs/cgroup" "${RUNNER_SLICE}" || exit 1
  verify_workspace_against_immutable_manifest "${NODE_BIN}" "${NEW_WORKSPACE}" "${SNAPSHOT_MANIFEST}" "${STAGING_USER}" || exit 1
  check_budgets_and_services "MID-RUN" "${APACHE_BEFORE}" "${MARIADB_BEFORE}" "${SSH_BEFORE}"

  printf '[PHASE 2/2] Dispatching isolated PG16 migration & integration test worker (ZERO npm install)...\n'
  run_bounded_phase "db" -p "EnvironmentFile=${RUNTIME_ENV}" -p "EnvironmentFile=${ADMIN_ENV}" || exit $?

  assert_zero_residual_runner_procs "/sys/fs/cgroup" "${RUNNER_SLICE}" || exit 1
  check_budgets_and_services "POST-RUN" "${APACHE_BEFORE}" "${MARIADB_BEFORE}" "${SSH_BEFORE}"
  printf '[PASS] Log=%s (%s bytes)\n' "${RUN_LOG}" "$(stat -c '%s' "${RUN_LOG}")"
  printf 'OPERATIONAL_STATUS=OPERATIONAL NO-GO\n'
  printf 'SL2E_REMOTE_STAGING_TESTS_PASSED\n'
  exit 0
fi

# ==============================================================================
# BOUNDED SLICE WORKERS (Inside mas-v4-staging-runner.slice as masv4-staging)
# ==============================================================================
[[ "$(id -un)" == "${STAGING_USER}" ]] || _cli_fail_abort "Worker must execute as ${STAGING_USER}"
SELF_CG_DIR="$(resolve_self_cgroup_dir "/sys/fs/cgroup" "${RUNNER_SLICE}")" || exit 1
CG_SUMMARY="$(verify_cgroup_limits_in_hierarchy "/sys/fs/cgroup" "${SELF_CG_DIR}" "${RUNNER_SLICE}")" || exit 1
printf '[PASS] [%s] Verified /proc/self/cgroup & effective ancestor ceilings: %s\n' "${WORKER_PHASE}" "${CG_SUMMARY}"

export PATH="${NODE_REAL_DIR}/bin:/usr/local/bin:/usr/bin:/bin"
cd "${INTERNAL_WORKSPACE}"

if [[ "${WORKER_PHASE}" == "deps" ]]; then
  for forbidden_var in MAS_PG_BOOTSTRAP_PASSWORD MAS_PG_MIGRATOR_PASSWORD MAS_PG_MAINTENANCE_PASSWORD MAS_DB_RUNTIME_PASSWORD MAS_PG_RUNTIME_PASSWORD; do
    [[ -z "${!forbidden_var:-}" ]] || _cli_fail_abort "SECURITY BREACH: DB credential '${forbidden_var}' exposed to dependency-installation Phase 1!"
  done
  [[ -z "$(ls -A "${INTERNAL_WORKSPACE}")" ]] || _cli_fail_abort "Workspace ${INTERNAL_WORKSPACE} not empty!"
  assert_owner_and_mode "${IMMUTABLE_TARBALL}" f "root:${STAGING_USER}" "0440" || exit 1
  assert_owner_and_mode "${IMMUTABLE_MANIFEST}" f "root:${STAGING_USER}" "0440" || exit 1

  printf '[STEP 1] Extracting single-fd verified immutable archive into %s...\n' "${INTERNAL_WORKSPACE}"
  bounded_stream_audit_and_extract "${NODE_BIN}" "${IMMUTABLE_TARBALL}" "${EXPECTED_SHA256}" "${INTERNAL_WORKSPACE}" ""

  printf '[STEP 2] Running credential-free npm ci (300s cap)...\n'
  timeout -k 10s 300s npm --prefix apps/server ci --no-audit --no-fund

  printf '[STEP 3] Running static validator, TypeScript & ESLint (bounded timeouts)...\n'
  timeout -k 5s 60s node tests/validate-migrations-static.mjs
  timeout -k 10s 120s npm --prefix apps/server run typecheck
  timeout -k 10s 120s npm --prefix apps/server run lint
  printf '[PASS] Phase 1 (deps + static/typecheck/lint) complete with ZERO DB credential exposure.\n'
  exit 0
fi

if [[ "${WORKER_PHASE}" == "db" ]]; then
  [[ "${MAS_CLUSTER_ISOLATION_PROVIDER:-}" == "NATIVE_PG16_STAGING" ]] || _cli_fail_abort 'MAS_CLUSTER_ISOLATION_PROVIDER must be NATIVE_PG16_STAGING'
  [[ "${MAS_DB_HOST:-}" == "127.0.0.1" && "${MAS_DB_PORT:-}" == "55432" ]] || _cli_fail_abort 'Non-isolated DB endpoint in environment'

  # R02: Re-verify ALL tracked repository files against ROOT-OWNED immutable manifest (NEVER worker copy!)
  verify_workspace_against_immutable_manifest "${NODE_BIN}" "${INTERNAL_WORKSPACE}" "${IMMUTABLE_MANIFEST}" "${STAGING_USER}" || exit 1

  printf '[STEP 4] Running native cluster probe...\n'
  timeout -k 5s 20s sudo -n /usr/local/libexec/mas-v4-sl2e-cluster-probe >/dev/null

  printf '[STEP 5] Running manifest migrations (forward-upgrade + idempotent replay) via verified tsx (NO npm install, devMode=%s, testMode=%s)...\n' "${DEV_BOOTSTRAP_MODE}" "${TEST_BOOTSTRAP_MODE}"
  (
    cd "${INTERNAL_WORKSPACE}/apps/server"
    case "${DEV_BOOTSTRAP_MODE}" in
      fresh)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_dev --bootstrap-new-database
        ;;
      continue-interrupted)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_dev --continue-interrupted-bootstrap
        ;;
      existing)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_dev
        ;;
      *)
        printf '[ABORT] Invalid DEV_BOOTSTRAP_MODE: %s\n' "${DEV_BOOTSTRAP_MODE}" >&2
        exit 2
        ;;
    esac
    timeout -k 10s 120s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_dev

    case "${TEST_BOOTSTRAP_MODE}" in
      fresh)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_test --bootstrap-new-database
        ;;
      continue-interrupted)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_test --continue-interrupted-bootstrap
        ;;
      existing)
        timeout -k 10s 180s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_test
        ;;
      *)
        printf '[ABORT] Invalid TEST_BOOTSTRAP_MODE: %s\n' "${TEST_BOOTSTRAP_MODE}" >&2
        exit 2
        ;;
    esac
    timeout -k 10s 120s ./node_modules/.bin/tsx src/scripts/migrate.ts --database mas_v4_sl2_test
  )

  printf '[STEP 6] Running Vitest integration suite directly via verified vitest binary (300s cap)...\n'
  (
    cd "${INTERNAL_WORKSPACE}/apps/server"
    timeout -k 10s 300s ./node_modules/.bin/vitest run
  )
  printf '[PASS] Phase 2 (PG16 migrations + integration tests) passed cleanly.\n'
  exit 0
fi

_cli_fail_abort "Unknown worker phase: ${WORKER_PHASE}"
