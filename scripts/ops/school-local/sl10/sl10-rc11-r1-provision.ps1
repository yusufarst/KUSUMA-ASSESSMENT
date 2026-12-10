# KUSUMA ASSESSMENT SL10-RC11-R1 - Staging Provisioning Wrapper (Windows PowerShell 5.1)
# Primary live-proven transport:
#   NativeScp : Direct foreground System32 OpenSSH scp.exe (-F NUL -P <port> -l <kbps> ...)
#               uploading a single binary provisioning archive (provision-bundle.tar.gz) in 1 bounded attempt
#               with inherited interactive console authentication and zero fallback to failed transport modes.
# Legacy explicit modes preserved for regression tests only: Auto, SftpChunked, SshChunked.
# Channel 2: Pre-sudo independent SHA-256/size/tar-safety/release/pin/window/closure verification + interactive sudo execution.
# Pure ASCII, Windows PowerShell 5.1 Set-StrictMode -Version 2.0 compatible.

param(
  [ValidateSet('SelfTest', 'Provision', 'UpdateRunnerOnly')]
  [string]$Action = 'Provision',
  [string]$SshTarget = '',
  [int]$SshPort = 22,
  [string]$RunId = '',
  [string]$WindowAuthorityFile = '',
  [string]$ReleaseTarPath = '',
  [ValidateSet('NativeScp', 'Auto', 'SftpChunked', 'SshChunked')]
  [string]$TransportMode = 'NativeScp',
  [ValidateRange(64, 1024)]
  [int]$ChunkSizeKB = 256,
  [ValidateRange(1, 6)]
  [int]$MaxUploadAttempts = 1,
  [ValidateRange(0, 100000)]
  [int]$UploadBandwidthKbps = 512,
  [ValidateRange(0, 5000)]
  [int]$ChunkDelayMs = 0,
  [string]$ResumeStageName = '',
  [string[]]$CleanupStaleStageNames = @(),
  [switch]$KeepPartialOnFailure,
  [switch]$SkipNpmCiInTest,
  [switch]$SkipPostcheckInTest,
  [switch]$NoExplorer
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'sl10-rc11-r1-common.ps1')

$RepoRoot = Resolve-Rc10RepoRoot
$ReportDir = Resolve-Rc10ReportDir $RepoRoot
$effectiveRunId = if ([string]::IsNullOrWhiteSpace($RunId)) { New-Rc10RunId } else { $RunId }

$outLines = New-Object System.Collections.Generic.List[string]
function Add-Line([string]$s) {
  $outLines.Add($s)
  Write-Output $s
}

$FinalExit = 1
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$ReportPath = Join-Path $ReportDir "RC11-R1-PROVISION-${Action}-${stamp}.txt"

Add-Line '=== KUSUMA ASSESSMENT SL10-RC11-R1 STAGING PROVISIONING ==='
Add-Line "ACTION|$Action"
Add-Line "RUNNER_ID|$($script:Rc10RunnerId)"
Add-Line "RELEASE_ID|$($script:Rc10ReleaseId)"
Add-Line "RUN_ID|$effectiveRunId"
Add-Line "SSH_TARGET|$(if ([string]::IsNullOrWhiteSpace($SshTarget)) { 'LOCAL' } else { $SshTarget })"
Add-Line "SSH_PORT|$SshPort"
Add-Line "TRANSPORT_MODE|$TransportMode"
if ($TransportMode -eq 'NativeScp') {
  $effectiveScpBwKbps = if ($UploadBandwidthKbps -le 0) { 512 } else { $UploadBandwidthKbps }
  Add-Line "UPLOAD_BANDWIDTH_KBPS|$effectiveScpBwKbps"
  Add-Line 'MAX_UPLOAD_ATTEMPTS|1'
  if ($MaxUploadAttempts -ne 1) {
    Add-Line "NATIVE_SCP_ATTEMPTS_BOUNDED|requested=$MaxUploadAttempts|effective=1"
  }
} else {
  $effectiveScpBwKbps = $UploadBandwidthKbps
  Add-Line "CHUNK_SIZE_KB|$ChunkSizeKB"
  Add-Line "MAX_UPLOAD_ATTEMPTS|$MaxUploadAttempts"
}

$localPackDir = ''
$remoteStageName = ''
$remoteStageTouched = $false
$remoteDirCleanedByRemoteTrap = $false
$authOrHostFailed = $false

try {
  if (-not (Test-Rc10RunId $effectiveRunId)) {
    Stop-Rc10R1 2 "Invalid -RunId: $effectiveRunId"
  }

  if ($Action -eq 'SelfTest') {
    $null = Assert-Rc10PinsValid $RepoRoot
    $sshPathChk = Resolve-Rc10SshExecutable
    $scpPathChk = Resolve-Rc10ScpExecutable
    $sftpPathChk = Resolve-Rc10SftpExecutable
    Add-Line 'SELF_TEST|PASS'
    Add-Line 'SINGLE_BUNDLE_PACKER|SUPPORTED'
    Add-Line 'RUNNER_ONLY_UPDATE|SUPPORTED'
    Add-Line 'NATIVE_SCP_TRANSPORT|SUPPORTED'
    Add-Line 'RESILIENT_UPLOAD_TRANSPORT|NATIVE_SCP_PRIMARY'
    Add-Line "SSH_BINARY_PATH|$sshPathChk"
    Add-Line "SCP_BINARY_AVAILABLE|$(if ([string]::IsNullOrWhiteSpace($scpPathChk)) { 'NO' } else { 'YES|' + $scpPathChk })"
    Add-Line "SFTP_BINARY_AVAILABLE|$(if ([string]::IsNullOrWhiteSpace($sftpPathChk)) { 'NO' } else { 'YES|' + $sftpPathChk })"
    Add-Line 'PRODUCTION_DEPLOYMENT|NO-GO'
    $FinalExit = 0
  } else {
    if ([string]::IsNullOrWhiteSpace($SshTarget)) {
      Stop-Rc10R1 2 '-SshTarget is required.'
    }
    if ([string]::IsNullOrWhiteSpace($WindowAuthorityFile) -or -not (Test-Path -LiteralPath $WindowAuthorityFile -PathType Leaf)) {
      Stop-Rc10R1 21 'A valid -WindowAuthorityFile JSON is required (legacy --confirm-exam-free-window=YES is permanently forbidden).'
    }

    # Strictly validate explicit stale stage names (no wildcards, no traversal, exact identity only)
    $validStaleNames = New-Object System.Collections.Generic.List[string]
    $seenStale = @{}
    foreach ($rawStale in @($CleanupStaleStageNames)) {
      if ([string]::IsNullOrWhiteSpace($rawStale)) { continue }
      $cand = $rawStale.Trim()
      if ($cand -match '\.\.' -or $cand -match '[\*\?\[\]/\\\s]' -or $cand -notmatch '^rc11r1-prov\.[A-Za-z0-9._-]{6,90}$') {
        Stop-Rc10R1 21 "Unsafe -CleanupStaleStageNames entry (exact stage name required, wildcards forbidden): $cand"
      }
      if (-not $seenStale.ContainsKey($cand)) {
        $seenStale[$cand] = $true
        $validStaleNames.Add($cand)
      }
    }
    if ($validStaleNames.Count -gt 4) {
      Stop-Rc10R1 21 "Too many -CleanupStaleStageNames entries (max 4 explicit names): $($validStaleNames.Count)"
    }

    $isRunnerOnly = ($Action -eq 'UpdateRunnerOnly')
    if ($isRunnerOnly -and $TransportMode -ne 'NativeScp') {
      Stop-Rc10R1 2 '-Action UpdateRunnerOnly requires -TransportMode NativeScp.'
    }
    if ($TransportMode -eq 'NativeScp' -and -not [string]::IsNullOrWhiteSpace($ResumeStageName)) {
      Stop-Rc10R1 2 '-ResumeStageName is not supported with -TransportMode NativeScp (uses a single fresh private staging directory).'
    }
    if (-not [string]::IsNullOrWhiteSpace($ResumeStageName)) {
      if ($ResumeStageName -match '\.\.' -or $ResumeStageName -notmatch '^rc11r1-prov\.[A-Za-z0-9._-]{6,90}$') {
        Stop-Rc10R1 21 "Unsafe -ResumeStageName format: $ResumeStageName"
      }
      $remoteStageName = $ResumeStageName
    } else {
      $remoteStageName = "rc11r1-prov.${effectiveRunId}." + ([guid]::NewGuid().ToString('N').Substring(0, 6))
    }

    $localTestMode = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1'
    $fastBackoff = ($localTestMode -and ([Environment]::GetEnvironmentVariable('SL10_RC10_TEST_FAST_BACKOFF') -eq '1'))
    $contractJs = Join-Path $RepoRoot 'scripts\ci\sl10-rc11-r1-continuity-contract.mjs'
    $valArgs = @($contractJs, '--validate-window', $WindowAuthorityFile, $effectiveRunId)
    if ($localTestMode -and [Environment]::GetEnvironmentVariable('SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE') -eq '1') {
      $valArgs += '--allow-synthetic'
    }
    $wVal = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList $valArgs -TimeoutMs 15000 -CreateNoWindow
    if ($wVal.ExitCode -ne 0) {
      Stop-Rc10R1 21 ("Local WindowAuthorityFile validation failed: " + (Sanitize-Rc10DiagnosticText ($wVal.Stdout + ' ' + $wVal.Stderr) 600))
    }

    $null = Assert-Rc10PinsValid $RepoRoot

    $relTar = ''
    if (-not $isRunnerOnly) {
      $relTar = if ([string]::IsNullOrWhiteSpace($ReleaseTarPath)) {
        Join-Path $RepoRoot 'data\private\kusuma-experience-overhaul-20261205\MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz'
      } else {
        $ReleaseTarPath
      }
      if ((Get-Rc10FileSha256 $relTar) -ne $script:Rc10PinnedReleaseTarSha256) {
        Stop-Rc10R1 15 'RC10 release tarball SHA-256 mismatch.'
      }
    }

    $localPackDir = Join-Path ([IO.Path]::GetTempPath()) ("rc11r1-pack-" + [guid]::NewGuid().ToString('N').Substring(0, 10))
    New-Item -ItemType Directory -Path $localPackDir -Force | Out-Null
    $pinsJs = Join-Path $RepoRoot 'scripts\ops\school-local\sl10\sl10-rc11-r1-pins.mjs'

    if ($TransportMode -eq 'NativeScp') {
      if ($isRunnerOnly) {
        $packRes = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList @($pinsJs, '--pack-runner-only', $localPackDir, $WindowAuthorityFile, '--run-id', $effectiveRunId) -TimeoutMs 60000 -CreateNoWindow
      } else {
        $packRes = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList @($pinsJs, '--pack-single-archive', $localPackDir, $WindowAuthorityFile, $relTar, '--run-id', $effectiveRunId) -TimeoutMs 120000 -CreateNoWindow
      }
      if ($packRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($packRes.Stdout)) {
        Stop-Rc10R1 35 ("Failed to pack single binary RC10 archive (exit=$($packRes.ExitCode)): " + (Sanitize-Rc10DiagnosticText ($packRes.Stderr + ' ' + $packRes.Stdout) 600))
      }
      $bundleMeta = $packRes.Stdout | ConvertFrom-Json
      $archiveFileName = [string]$bundleMeta.archiveName

      Add-Line "REMOTE_STAGE_NAME|$remoteStageName"
      Add-Line "BUNDLE_ARCHIVE_NAME|$archiveFileName"
      if ($isRunnerOnly) { Add-Line 'RUNNER_ONLY_UPDATE_MODE|YES|includesReleaseTar=False' }
      Add-Line "BUNDLE_BINARY_BYTES|$($bundleMeta.bundleBytes)"
      Add-Line "BUNDLE_SHA256|$($bundleMeta.bundleSha256)"
      Add-Line "BUNDLE_MANIFEST_SHA256|$($bundleMeta.manifestSha256)"

      # Step 1: Prepare unique private remote staging directory (mode 0700) and safely verify/clean any explicitly named stale stages.
      $qStageNamePrep = ConvertTo-Rc10PosixQuote $remoteStageName
      $staleArrayItems = (@($validStaleNames) | ForEach-Object { ConvertTo-Rc10PosixQuote $_ }) -join ' '
      $prepLines = @(
        'set -u',
        'umask 077',
        'RC10_STAGE_PREP_SELF=1',
        "R_STAGE_NAME=$qStageNamePrep",
        'R_HOME="$(readlink -f "${HOME:-/tmp}" 2>/dev/null || printf "%s" "${HOME:-/tmp}")"',
        'STAGE_DIR="${R_HOME}/${R_STAGE_NAME}"',
        'if ps -eo pid=,ppid=,args= >/dev/null 2>&1; then PS_SNAP="$(ps -eo pid=,ppid=,args= 2>/dev/null || true)"; else PS_SNAP="$(ps -ef 2>/dev/null || true)"; fi',
        'ACTIVE_OP="$(printf "%s\n" "$PS_SNAP" | awk -v me="$$" -v par="$PPID" ''index($0,"RC10_STAGE_PREP_SELF")>0{next} ($1==me || $1==par){next} ($0~/sl10-rc11-r1-provision-host\.sh/ || $0~/sl10-rc11-r1-host-driver\.sh/){print $0; exit}'')"',
        'if [ -n "$ACTIVE_OP" ]; then printf "STAGE_PREP_BLOCKED|ACTIVE_OPERATION_DETECTED\n" >&2; exit 16; fi',
        "STALE_LIST=($staleArrayItems)",
        'MY_UID="$(id -u)"',
        'for sname in "${STALE_LIST[@]}"; do',
        '  [ -n "${sname:-}" ] || continue',
        '  if [ "$sname" = "$R_STAGE_NAME" ]; then printf "STALE_STAGE_SKIP|%s|MATCHES_CURRENT_STAGE\n" "$sname"; continue; fi',
        '  case "$sname" in',
        '    rc11r1-prov.*);;',
        '    *) printf "STALE_STAGE_SKIP|%s|INVALID_PREFIX\n" "$sname"; continue ;;',
        '  esac',
        '  SDIR="${R_HOME}/${sname}"',
        '  if [ ! -e "$SDIR" ] && [ ! -L "$SDIR" ]; then printf "STALE_STAGE_CHECK|%s|ABSENT\n" "$sname"; continue; fi',
        '  if [ -L "$SDIR" ] || [ ! -d "$SDIR" ]; then printf "STALE_STAGE_SKIP|%s|SYMLINK_OR_NOT_DIR\n" "$sname"; continue; fi',
        '  CANON_S="$(readlink -f "$SDIR" 2>/dev/null || printf "")"',
        '  if [ "$CANON_S" != "${R_HOME}/${sname}" ]; then printf "STALE_STAGE_SKIP|%s|PATH_ESCAPE\n" "$sname"; continue; fi',
        '  DIR_UID="$(stat -c ''%u'' "$SDIR" 2>/dev/null || printf "")"',
        '  if [ ! -O "$SDIR" ] || { [ -n "$DIR_UID" ] && [ "$DIR_UID" != "$MY_UID" ]; }; then printf "STALE_STAGE_SKIP|%s|OWNER_MISMATCH\n" "$sname"; continue; fi',
        '  REF_PROC="$(printf "%s\n" "$PS_SNAP" | awk -v me="$$" -v par="$PPID" -v needle="$sname" ''index($0,"RC10_STAGE_PREP_SELF")>0{next} ($1==me || $1==par){next} index($0,needle)>0{print $0; exit}'')"',
        '  if [ -n "$REF_PROC" ]; then printf "STALE_STAGE_SKIP|%s|ACTIVE_PROCESS_REFERENCING_STAGE\n" "$sname"; continue; fi',
        '  UNSAFE_ENT=""',
        '  for ent in "$SDIR"/* "$SDIR"/.[!.]* "$SDIR"/..?*; do',
        '    [ -e "$ent" ] || [ -L "$ent" ] || continue',
        '    b="$(basename "$ent")"',
        '    if [ -L "$ent" ] || [ ! -f "$ent" ]; then UNSAFE_ENT="NON_FILE:${b}"; break; fi',
        '    case "$b" in',
        '      bundle-manifest.json|bundle-chunks.tsv|bundle.tar.gz|provision-bundle.tar.gz|runner-update-bundle.tar.gz|chunk-[0-9][0-9][0-9].bin|*.tmp|*.part) ;;',
        '      *) UNSAFE_ENT="UNEXPECTED:${b}"; break ;;',
        '    esac',
        '  done',
        '  if [ -n "$UNSAFE_ENT" ]; then printf "STALE_STAGE_SKIP|%s|UNSAFE_CONTENT|%s\n" "$sname" "$UNSAFE_ENT"; continue; fi',
        '  find "$SDIR" -maxdepth 1 -mindepth 1 -type f -exec rm -f -- {} + 2>/dev/null || true',
        '  rmdir -- "$SDIR" 2>/dev/null || true',
        '  if [ ! -e "$SDIR" ] && [ ! -L "$SDIR" ]; then printf "STALE_STAGE_CLEANED|%s|OK\n" "$sname"; else printf "STALE_STAGE_SKIP|%s|RMDIR_FAILED\n" "$sname"; fi',
        'done',
        'if [ -e "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ]; then printf "STAGE_PREP_FAILED|STAGE_ALREADY_EXISTS\n" >&2; exit 16; fi',
        'mkdir -m 700 "$STAGE_DIR" || { printf "STAGE_PREP_FAILED|MKDIR_FAILED\n" >&2; exit 35; }',
        'CANON_STG="$(readlink -f "$STAGE_DIR" 2>/dev/null || printf "")"',
        'if [ ! -d "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ] || [ "$CANON_STG" != "$STAGE_DIR" ]; then printf "STAGE_PREP_FAILED|CANON_MISMATCH\n" >&2; exit 15; fi',
        'printf "STAGE_PREP_OK|%s\n" "$R_STAGE_NAME"'
      )
      $prepCmd = $prepLines -join "`n"
      Add-Line 'SSH_STAGE_PREP_CHANNEL|CH0_STAGE_PREP'
      $prepRes = Invoke-Rc10PrepSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $prepCmd -TimeoutMs 45000
      Add-Line "CH0_STAGE_PREP_DIAG|$($prepRes.DiagnosticSummary)"
      if (-not [string]::IsNullOrWhiteSpace($prepRes.Stdout)) {
        foreach ($pln in @($prepRes.Stdout -split "`r?`n")) {
          $pt = $pln.Trim()
          if ($pt -ne '') { Add-Line $pt }
        }
      }
      if ($prepRes.ExitCode -ne 0 -or $prepRes.TimedOut -or ($prepRes.Stdout -notmatch ("STAGE_PREP_OK\|" + [regex]::Escape($remoteStageName)))) {
        $fClass = Get-Rc10TransportFailureClass -Stderr $prepRes.Stderr -Stdout $prepRes.Stdout -ExitCode $prepRes.ExitCode -TimedOut $prepRes.TimedOut
        if (-not [string]::IsNullOrWhiteSpace($prepRes.Stderr)) {
          Add-Line ('CH0_STAGE_PREP_STDERR|' + (Sanitize-Rc10DiagnosticText $prepRes.Stderr 500))
        }
        if ($fClass -eq 'AUTH_FAILED') {
          $authOrHostFailed = $true
          Add-Line 'CH1_FAILURE_CLASS|AUTH_FAILED'
          Stop-Rc10R1 255 "SSH authentication failed during stage preparation ($($prepRes.DiagnosticSummary))."
        }
        if ($fClass -eq 'HOSTKEY_FAILED') {
          $authOrHostFailed = $true
          Add-Line 'CH1_FAILURE_CLASS|HOSTKEY_FAILED'
          Stop-Rc10R1 21 "Strict host key verification failed during stage preparation ($($prepRes.DiagnosticSummary))."
        }
        Add-Line "CH1_FAILURE_CLASS|$fClass"
        $prepFailCode = if ($prepRes.ExitCode -gt 0) { $prepRes.ExitCode } else { 35 }
        Stop-Rc10R1 $prepFailCode "Remote private staging directory preparation failed ($($prepRes.DiagnosticSummary), class=$fClass)."
      }
      $remoteStageTouched = $true

      # Step 2: Channel 1 single binary archive upload via direct foreground System32 OpenSSH scp.exe (1 bounded attempt, zero fallback).
      Add-Line 'SSH_UPLOAD_CHANNEL|CH1_NATIVE_SCP_FOREGROUND'
      $mockScpEnv = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SCP_EXE')
      $requireScpInTest = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_REQUIRE_SCP') -eq '1'
      if ($localTestMode -and [string]::IsNullOrWhiteSpace($mockScpEnv) -and -not $requireScpInTest) {
        $testRemHome = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
        if ([string]::IsNullOrWhiteSpace($testRemHome)) {
          Stop-Rc10R1 2 'SL10_RC11_R1_TEST_REMOTE_HOME required in local transport test mode without SL10_RC10_TEST_SCP_EXE.'
        }
        $winRemHome = $testRemHome
        if ($winRemHome -match '^/([A-Za-z])/(.*)$') {
          $winRemHome = ($Matches[1].ToUpperInvariant() + ':\' + ($Matches[2] -replace '/', '\'))
        }
        $dstStageDir = Join-Path $winRemHome $remoteStageName
        $dstArchive = Join-Path $dstStageDir $archiveFileName
        Copy-Item -LiteralPath $bundleMeta.archivePath -Destination $dstArchive -Force
        Add-Line "CH1_NATIVE_SCP_LOCAL_TEST_COPY|OK|bytes=$($bundleMeta.bundleBytes)"
      } else {
        $scpRes = @{}
        Invoke-Rc10ForegroundNativeScp -SshTarget $SshTarget -SshPort $SshPort -LocalArchivePath ([string]$bundleMeta.archivePath) -RemoteRelativeDest "$remoteStageName/$archiveFileName" -BandwidthKbps $effectiveScpBwKbps -Result $scpRes
        Add-Line "CH1_NATIVE_SCP_ATTEMPT|attempt=1|bytes=$($bundleMeta.bundleBytes)|$($scpRes.DiagnosticSummary)"
        if ([int]$scpRes.ExitCode -ne 0) {
          Add-Line "CH1_NATIVE_SCP_FAILURE|attempt=1|exit=$($scpRes.ExitCode)|elapsedSec=$($scpRes.ElapsedSec)|noFallback=True"
          Add-Line 'CH1_FAILURE_CLASS|NATIVE_SCP_FAILED'
          $scpFailCode = if ([int]$scpRes.ExitCode -eq 255) { 255 } else { 35 }
          Stop-Rc10R1 $scpFailCode "Foreground NativeScp upload failed (exit=$($scpRes.ExitCode), elapsedSec=$($scpRes.ElapsedSec)). No retry or fallback was attempted."
        }
      }
      Add-Line "CH1_UPLOAD_VERDICT|OK|transport=NativeScp|archive=$($bundleMeta.archiveName)|bytes=$($bundleMeta.bundleBytes)|bandwidthKbps=$effectiveScpBwKbps"
    } else {
      $chunkBytes = $ChunkSizeKB * 1024
      $packRes = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList @($pinsJs, '--pack-bundle-dir', $localPackDir, $WindowAuthorityFile, $relTar, '--chunk-bytes', "$chunkBytes", '--run-id', $effectiveRunId) -TimeoutMs 120000 -CreateNoWindow
      if ($packRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($packRes.Stdout)) {
        Stop-Rc10R1 35 ("Failed to pack resilient RC10 provisioning bundle (exit=$($packRes.ExitCode)): " + (Sanitize-Rc10DiagnosticText ($packRes.Stderr + ' ' + $packRes.Stdout) 600))
      }
      $bundleMeta = $packRes.Stdout | ConvertFrom-Json

      Add-Line "REMOTE_STAGE_NAME|$remoteStageName"
      Add-Line "BUNDLE_BINARY_BYTES|$($bundleMeta.bundleBytes)"
      Add-Line "BUNDLE_SHA256|$($bundleMeta.bundleSha256)"
      Add-Line "BUNDLE_MANIFEST_SHA256|$($bundleMeta.manifestSha256)"
      Add-Line "BUNDLE_TSV_SHA256|$($bundleMeta.tsvSha256)"
      Add-Line "BUNDLE_CHUNK_COUNT|$($bundleMeta.chunkCount)"
      Add-Line "BUNDLE_CHUNK_SIZE_BYTES|$($bundleMeta.chunkSizeBytes)"

      $allFiles = New-Object System.Collections.Generic.List[hashtable]
      $allFiles.Add(@{ name = 'bundle-manifest.json'; bytes = [int64]$bundleMeta.manifestBytes; sha256 = ([string]$bundleMeta.manifestSha256).ToLowerInvariant() })
      $allFiles.Add(@{ name = 'bundle-chunks.tsv'; bytes = [int64]$bundleMeta.tsvBytes; sha256 = ([string]$bundleMeta.tsvSha256).ToLowerInvariant() })
      foreach ($ch in @($bundleMeta.chunks)) {
        $allFiles.Add(@{ name = [string]$ch.name; bytes = [int64]$ch.bytes; sha256 = ([string]$ch.sha256).ToLowerInvariant() })
      }

      $uploadSucceeded = $false
      $usedTransport = ''
      $lastFailureClass = ''

      $trySftp = ($TransportMode -eq 'Auto' -or $TransportMode -eq 'SftpChunked')
      $sftpAvailable = $false
      if ($trySftp) {
        if ($localTestMode) {
          $mockSftpEnv = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SFTP_EXE')
          $sftpSrvEnv = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SFTP_SERVER_EXE')
          if (-not [string]::IsNullOrWhiteSpace($mockSftpEnv)) {
            $null = Resolve-Rc10SftpExecutable
            $sftpAvailable = $true
          } elseif (-not [string]::IsNullOrWhiteSpace($sftpSrvEnv)) {
            $realSftpPath = Resolve-Rc10SftpExecutable
            $sftpAvailable = (-not [string]::IsNullOrWhiteSpace($realSftpPath))
          }
        } else {
          $realSftpPath = Resolve-Rc10SftpExecutable
          $sftpAvailable = (-not [string]::IsNullOrWhiteSpace($realSftpPath))
        }
        if (-not $sftpAvailable) {
          if ($TransportMode -eq 'SftpChunked') {
            Stop-Rc10R1 10 'Native Windows OpenSSH sftp.exe unavailable for explicit -TransportMode SftpChunked.'
          }
          Add-Line 'CH1_SFTP_FALLBACK|REASON=SFTP_BINARY_UNAVAILABLE'
          $trySftp = $false
        }
      }

      if ($trySftp) {
        Add-Line 'SSH_UPLOAD_CHANNEL|CH1_SFTP_BINARY_CHUNKED'
        for ($attempt = 1; $attempt -le $MaxUploadAttempts; $attempt++) {
          $filesToSend = New-Object System.Collections.Generic.List[hashtable]
          if ($attempt -gt 1 -or -not [string]::IsNullOrWhiteSpace($ResumeStageName)) {
            $probe = Get-Rc10RemoteStageChunkStatus -SshTarget $SshTarget -SshPort $SshPort -RemoteStageName $remoteStageName
            Add-Line "CH1_RESUME_PROBE_DIAG|attempt=$attempt|stage=$($probe.StageStatus)|$($probe.DiagnosticSummary)"
            if ($probe.ExitCode -ne 0 -or $probe.TimedOut) {
              if ($probe.FailureClass -eq 'AUTH_FAILED') {
                $authOrHostFailed = $true
                Add-Line 'CH1_FAILURE_CLASS|AUTH_FAILED'
                Stop-Rc10R1 255 "Channel 1 authentication failed during resume probe ($($probe.DiagnosticSummary))."
              }
              if ($probe.FailureClass -eq 'HOSTKEY_FAILED') {
                $authOrHostFailed = $true
                Add-Line 'CH1_FAILURE_CLASS|HOSTKEY_FAILED'
                Stop-Rc10R1 21 "Channel 1 host key verification failed during resume probe ($($probe.DiagnosticSummary))."
              }
              $lastFailureClass = $probe.FailureClass
              Add-Line "CH1_SFTP_FAILURE|attempt=$attempt|stage=RESUME_PROBE|class=$lastFailureClass|stderr=$(Sanitize-Rc10DiagnosticText $probe.Stderr 400)"
              if (-not $fastBackoff -and $attempt -lt $MaxUploadAttempts) { Start-Sleep -Seconds (2 * $attempt) }
              continue
            }
            if ($probe.StageStatus -eq 'SYMLINK' -or $probe.StageStatus -eq 'NOT_DIR' -or @($probe.Symlinks).Count -gt 0 -or @($probe.ExtraEntries).Count -gt 0) {
              $remoteStageTouched = $true
              Stop-Rc10R1 16 "Remote staging directory failed safety check (status=$($probe.StageStatus), symlinks=$(@($probe.Symlinks).Count), extra=$(@($probe.ExtraEntries).Count))."
            }
            $verifiedCnt = 0
            foreach ($f in $allFiles) {
              if ($probe.HaveFiles.ContainsKey($f.name)) {
                $hv = $probe.HaveFiles[$f.name]
                if ($hv.bytes -eq $f.bytes -and $hv.sha256 -eq $f.sha256) {
                  $verifiedCnt++
                  continue
                }
              }
              $filesToSend.Add($f)
            }
            Add-Line "CH1_SFTP_RESUME_PROBE|attempt=$attempt|verified=$verifiedCnt/$($allFiles.Count)|remaining=$($filesToSend.Count)"
            if ($filesToSend.Count -eq 0) {
              $uploadSucceeded = $true
              $usedTransport = 'SftpChunked'
              $remoteStageTouched = $true
              break
            }
          } else {
            foreach ($f in $allFiles) { $filesToSend.Add($f) }
          }

          $batchPath = Join-Path $localPackDir "upload-a${attempt}.sftp"
          $batchLines = New-Object System.Collections.Generic.List[string]
          $batchLines.Add("lcd `"$($localPackDir.Replace('\', '/'))`"")
          $testRemHome = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
          if ($localTestMode -and -not [string]::IsNullOrWhiteSpace($testRemHome)) {
            $batchLines.Add("cd `"$($testRemHome.Replace('\', '/'))`"")
          }
          $batchLines.Add("-mkdir $remoteStageName")
          $batchLines.Add("chmod 700 $remoteStageName")
          foreach ($f in $filesToSend) {
            $batchLines.Add("put `"$($f.name)`" `"$remoteStageName/$($f.name)`"")
          }
          $batchLines.Add('bye')
          [IO.File]::WriteAllText($batchPath, (($batchLines -join "`n") + "`n"), $script:Rc10Utf8NoBom)

          $sRes = Invoke-Rc10SftpBatch -SshTarget $SshTarget -SshPort $SshPort -BatchFilePath $batchPath -TimeoutMs 300000 -BufferBytes 16384 -MaxRequests 4 -BandwidthKbps $UploadBandwidthKbps -StreamStderrToConsole:(-not $localTestMode)
          $remoteStageTouched = $true
          Add-Line "CH1_SFTP_ATTEMPT|attempt=$attempt|files=$($filesToSend.Count)|$($sRes.DiagnosticSummary)"

          if ($sRes.ExitCode -eq 0 -and -not $sRes.TimedOut) {
            $uploadSucceeded = $true
            $usedTransport = 'SftpChunked'
            break
          }

          $fClass = Get-Rc10TransportFailureClass -Stderr $sRes.Stderr -Stdout $sRes.Stdout -ExitCode $sRes.ExitCode -TimedOut $sRes.TimedOut
          $lastFailureClass = $fClass
          Add-Line "CH1_SFTP_FAILURE|attempt=$attempt|class=$fClass|stderr=$(Sanitize-Rc10DiagnosticText $sRes.Stderr 500)"
          if ($fClass -eq 'AUTH_FAILED') {
            $authOrHostFailed = $true
            Add-Line 'CH1_FAILURE_CLASS|AUTH_FAILED'
            Stop-Rc10R1 255 "Channel 1 SFTP authentication failed ($($sRes.DiagnosticSummary))."
          }
          if ($fClass -eq 'HOSTKEY_FAILED') {
            $authOrHostFailed = $true
            Add-Line 'CH1_FAILURE_CLASS|HOSTKEY_FAILED'
            Stop-Rc10R1 21 "Channel 1 SFTP host key verification failed ($($sRes.DiagnosticSummary))."
          }
          if ($fClass -eq 'SFTP_SUBSYSTEM_UNAVAILABLE') {
            if ($TransportMode -eq 'Auto') {
              Add-Line 'CH1_SFTP_FALLBACK|REASON=SFTP_SUBSYSTEM_UNAVAILABLE'
              break
            }
            Stop-Rc10R1 35 "Remote SFTP subsystem unavailable under explicit -TransportMode SftpChunked."
          }
          if (-not $fastBackoff -and $attempt -lt $MaxUploadAttempts) {
            Start-Sleep -Seconds (2 * $attempt)
          }
        }
      }

      if (-not $uploadSucceeded -and ($TransportMode -eq 'SshChunked' -or $TransportMode -eq 'Auto')) {
        Add-Line 'SSH_UPLOAD_CHANNEL|CH1_SSH_BIDIRECTIONAL_CHUNKED'
        for ($attempt = 1; $attempt -le $MaxUploadAttempts; $attempt++) {
          $remoteStageTouched = $true
          $cRes = Invoke-Rc10ChunkedSshUpload -SshTarget $SshTarget -SshPort $SshPort -LocalStageDir $localPackDir -RemoteStageName $remoteStageName -BundleMeta $bundleMeta -TimeoutMs 420000 -ChunkDelayMs $ChunkDelayMs
          Add-Line "CH1_SSH_CHUNKED_ATTEMPT|attempt=$attempt|$($cRes.DiagnosticSummary)"
          if ($cRes.ExitCode -eq 0 -and -not $cRes.TimedOut -and $cRes.UploadComplete) {
            $uploadSucceeded = $true
            $usedTransport = 'SshChunked'
            break
          }
          $fClass = if ([string]::IsNullOrWhiteSpace($cRes.FailureClass)) { Get-Rc10TransportFailureClass -Stderr $cRes.Stderr -Stdout $cRes.Stdout -ExitCode $cRes.ExitCode -TimedOut $cRes.TimedOut } else { $cRes.FailureClass }
          $lastFailureClass = $fClass
          Add-Line "CH1_SSH_CHUNKED_FAILURE|attempt=$attempt|class=$fClass|stderr=$(Sanitize-Rc10DiagnosticText $cRes.Stderr 500)"
          if ($fClass -eq 'AUTH_FAILED') {
            $authOrHostFailed = $true
            Add-Line 'CH1_FAILURE_CLASS|AUTH_FAILED'
            Stop-Rc10R1 255 "Channel 1 SSH chunked authentication failed ($($cRes.DiagnosticSummary))."
          }
          if ($fClass -eq 'HOSTKEY_FAILED') {
            $authOrHostFailed = $true
            Add-Line 'CH1_FAILURE_CLASS|HOSTKEY_FAILED'
            Stop-Rc10R1 21 "Channel 1 SSH chunked host key verification failed ($($cRes.DiagnosticSummary))."
          }
          if (-not $fastBackoff -and $attempt -lt $MaxUploadAttempts) {
            Start-Sleep -Seconds (2 * $attempt)
          }
        }
      }

      if (-not $uploadSucceeded) {
        Add-Line "CH1_FAILURE_CLASS|$(if ([string]::IsNullOrWhiteSpace($lastFailureClass)) { 'UPLOAD_EXHAUSTED' } else { $lastFailureClass })"
        Stop-Rc10R1 35 "Resilient Channel 1 upload failed after bounded retries (mode=$TransportMode, lastClass=$lastFailureClass)."
      }

      Add-Line "CH1_UPLOAD_VERDICT|OK|transport=$usedTransport|chunks=$($bundleMeta.chunkCount)|bytes=$($bundleMeta.bundleBytes)"
    }

    # Channel 2: Pre-sudo full integrity verification against independently supplied expected hashes + safe tar extraction + closure pins verify + interactive sudo execution
    $provArgs = New-Object System.Collections.Generic.List[string]
    $provArgs.Add('--run-id'); $provArgs.Add($effectiveRunId)
    $provArgs.Add('--confirm-staging-provision=STAGING_55432_ONLY')
    if ($isRunnerOnly) { $provArgs.Add('--runner-only-update') }
    $rootPfx = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_ROOT_PREFIX')
    if ($localTestMode -and -not [string]::IsNullOrWhiteSpace($rootPfx)) {
      $provArgs.Add('--root-prefix'); $provArgs.Add($rootPfx)
      $provArgs.Add('--prod-auth-mode'); $provArgs.Add('tcp_noninteractive')
      $provArgs.Add('--prod-host'); $provArgs.Add('127.0.0.1')
    }
    if (-not $isRunnerOnly -and ($SkipNpmCiInTest -or $localTestMode)) { $provArgs.Add('--skip-npm-ci') }
    if (-not $isRunnerOnly -and $SkipPostcheckInTest) { $provArgs.Add('--skip-postcheck-in-test') }
    $quotedFixedArgs = (@($provArgs) | ForEach-Object { ConvertTo-Rc10PosixQuote $_ }) -join ' '

    $qStageName = ConvertTo-Rc10PosixQuote $remoteStageName
    $qBndSha = ConvertTo-Rc10PosixQuote ([string]$bundleMeta.bundleSha256)
    $qRelSha = if ($isRunnerOnly) { "''" } else { ConvertTo-Rc10PosixQuote ([string]$bundleMeta.releaseSha256) }
    $qPinsSha = ConvertTo-Rc10PosixQuote ([string]$bundleMeta.pinsSha256)
    $qWinSha = ConvertTo-Rc10PosixQuote ([string]$bundleMeta.windowAuthoritySha256)
    $expNodePath = if ($localTestMode -and -not [string]::IsNullOrWhiteSpace($rootPfx)) {
      ($rootPfx.TrimEnd('/') + '/opt/mas-v4-staging/runtime/node/bin/node')
    } else {
      '/opt/mas-v4-staging/runtime/node/bin/node'
    }
    $qNodeBin = ConvertTo-Rc10PosixQuote $expNodePath

    $provExecLine = if ($localTestMode) {
      "bash `"`$UNPACK_DIR/scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh`" $quotedFixedArgs --bundle-dir `"`$UNPACK_DIR`" --window-authority-file `"`$UNPACK_DIR/window-authority.json`""
    } else {
      "R10_ALLOW_INTERACTIVE_SUDO=1; export R10_ALLOW_INTERACTIVE_SUDO; sudo -k -n false 2>/dev/null || true; sudo bash `"`$UNPACK_DIR/scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh`" $quotedFixedArgs --bundle-dir `"`$UNPACK_DIR`" --window-authority-file `"`$UNPACK_DIR/window-authority.json`""
    }

    $ch2Prefix = @(
      'set -u',
      'umask 077',
      "R_STAGE_NAME=$qStageName",
      "EXP_BND_SHA=$qBndSha",
      "EXP_BND_BYTES=$($bundleMeta.bundleBytes)",
      "EXP_REL_SHA=$qRelSha",
      "EXP_PINS_SHA=$qPinsSha",
      "EXP_WIN_SHA=$qWinSha",
      "VERIFY_NODE=$qNodeBin",
      'R_HOME="$(readlink -f "${HOME:-/tmp}" 2>/dev/null || printf "%s" "${HOME:-/tmp}")"',
      'STAGE_DIR="${R_HOME}/${R_STAGE_NAME}"',
      'UNPACK_DIR="${STAGE_DIR}/unpacked"',
      'cleanup_rc10_prov() {',
      '  sudo -k >/dev/null 2>&1 || true',
      '  case "${STAGE_DIR:-}" in',
      '    "${R_HOME}/rc11r1-prov."*)',
      '      if [ -d "$STAGE_DIR" ] && [ ! -L "$STAGE_DIR" ]; then',
      '        find "$STAGE_DIR" -depth \( -type f -o -type l \) -exec rm -f -- {} + 2>/dev/null || true',
      '        find "$STAGE_DIR" -depth -type d -exec rmdir -- {} + 2>/dev/null || true',
      '      fi ;;',
      '  esac',
      '}',
      'trap cleanup_rc10_prov EXIT INT TERM',
      'if [ ! -d "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ]; then printf "STAGE_VERIFY_FAILED|STAGE_DIR_MISSING_OR_SYMLINK\n" >&2; exit 15; fi',
      'CANON_STG="$(readlink -f "$STAGE_DIR" 2>/dev/null || printf "%s" "$STAGE_DIR")"',
      'if [ "$CANON_STG" != "$STAGE_DIR" ]; then printf "STAGE_VERIFY_FAILED|STAGE_PATH_ESCAPE\n" >&2; exit 15; fi',
      'chmod 700 "$STAGE_DIR" || { printf "STAGE_VERIFY_FAILED|CHMOD_STAGE_FAILED\n" >&2; exit 35; }'
    )

    if ($TransportMode -eq 'NativeScp') {
      $expArchiveName = if ($isRunnerOnly) { 'runner-update-bundle.tar.gz' } else { 'provision-bundle.tar.gz' }
      $ch2VerifyStage = @(
        'for ent in "$STAGE_DIR"/* "$STAGE_DIR"/.[!.]* "$STAGE_DIR"/..?*; do',
        '  [ -e "$ent" ] || [ -L "$ent" ] || continue',
        '  b="$(basename "$ent")"',
        '  [ ! -L "$ent" ] || { printf "STAGE_VERIFY_FAILED|SYMLINK_ENTRY|%s\n" "$b" >&2; exit 15; }',
        '  case "$b" in',
        "    $expArchiveName)",
        '      [ -f "$ent" ] || { printf "STAGE_VERIFY_FAILED|NON_FILE_ENTRY|%s\n" "$b" >&2; exit 16; } ;;',
        '    *) printf "STAGE_VERIFY_FAILED|UNEXPECTED_STAGE_ENTRY|%s\n" "$b" >&2; exit 16 ;;',
        '  esac',
        'done',
        "BND_F=`"`${STAGE_DIR}/$expArchiveName`"",
        '[ -f "$BND_F" ] && [ ! -L "$BND_F" ] || { printf "STAGE_VERIFY_FAILED|ARCHIVE_MISSING\n" >&2; exit 14; }',
        'chmod 600 "$BND_F" 2>/dev/null || true',
        'ABND="$(wc -c < "$BND_F" | tr -d "[:space:]")"',
        '[ "$ABND" = "$EXP_BND_BYTES" ] || { printf "STAGE_VERIFY_FAILED|ARCHIVE_INCOMPLETE|%s\n" "$ABND" >&2; exit 14; }',
        '[ "$(sha256sum "$BND_F" | awk ''{print tolower($1)}'')" = "$EXP_BND_SHA" ] || { printf "STAGE_VERIFY_FAILED|ARCHIVE_SHA_MISMATCH\n" >&2; exit 15; }'
      )
      $verifyOkLine = if ($isRunnerOnly) {
        'printf "STAGE_INTEGRITY_VERIFIED|OK|mode=NativeScpRunnerOnly|bytes=%s|bundleSha=%s\n" "$EXP_BND_BYTES" "$EXP_BND_SHA"'
      } else {
        'printf "STAGE_INTEGRITY_VERIFIED|OK|mode=NativeScp|bytes=%s|bundleSha=%s\n" "$EXP_BND_BYTES" "$EXP_BND_SHA"'
      }
    } else {
      $qManSha = ConvertTo-Rc10PosixQuote ([string]$bundleMeta.manifestSha256)
      $qTsvSha = ConvertTo-Rc10PosixQuote ([string]$bundleMeta.tsvSha256)
      $ch2VerifyStage = @(
        "EXP_MAN_SHA=$qManSha",
        "EXP_TSV_SHA=$qTsvSha",
        "EXP_CHUNK_CNT=$($bundleMeta.chunkCount)",
        'for ent in "$STAGE_DIR"/* "$STAGE_DIR"/.[!.]* "$STAGE_DIR"/..?*; do',
        '  [ -e "$ent" ] || [ -L "$ent" ] || continue',
        '  b="$(basename "$ent")"',
        '  [ ! -L "$ent" ] || { printf "STAGE_VERIFY_FAILED|SYMLINK_ENTRY|%s\n" "$b" >&2; exit 15; }',
        '  case "$b" in',
        '    bundle-manifest.json|bundle-chunks.tsv|chunk-[0-9][0-9][0-9].bin)',
        '      [ -f "$ent" ] || { printf "STAGE_VERIFY_FAILED|NON_FILE_ENTRY|%s\n" "$b" >&2; exit 16; } ;;',
        '    *) printf "STAGE_VERIFY_FAILED|UNEXPECTED_STAGE_ENTRY|%s\n" "$b" >&2; exit 16 ;;',
        '  esac',
        'done',
        'MAN_F="${STAGE_DIR}/bundle-manifest.json"; TSV_F="${STAGE_DIR}/bundle-chunks.tsv"; BND_F="${STAGE_DIR}/bundle.tar.gz"',
        '[ -f "$MAN_F" ] && [ ! -L "$MAN_F" ] || { printf "STAGE_VERIFY_FAILED|MANIFEST_MISSING\n" >&2; exit 14; }',
        '[ "$(sha256sum "$MAN_F" | awk ''{print tolower($1)}'')" = "$EXP_MAN_SHA" ] || { printf "STAGE_VERIFY_FAILED|MANIFEST_SHA_MISMATCH\n" >&2; exit 15; }',
        '[ -f "$TSV_F" ] && [ ! -L "$TSV_F" ] || { printf "STAGE_VERIFY_FAILED|TSV_MISSING\n" >&2; exit 14; }',
        '[ "$(sha256sum "$TSV_F" | awk ''{print tolower($1)}'')" = "$EXP_TSV_SHA" ] || { printf "STAGE_VERIFY_FAILED|TSV_SHA_MISMATCH\n" >&2; exit 15; }',
        ': > "$BND_F" || { printf "STAGE_VERIFY_FAILED|REASSEMBLE_INIT_FAILED\n" >&2; exit 35; }',
        'seen=0',
        'while IFS="|" read -r cname cbytes csha; do',
        '  [ -n "${cname:-}" ] || continue',
        '  seen=$((seen + 1))',
        '  cf="${STAGE_DIR}/${cname}"',
        '  [ -f "$cf" ] && [ ! -L "$cf" ] || { printf "STAGE_VERIFY_FAILED|CHUNK_MISSING|%s\n" "$cname" >&2; exit 14; }',
        '  ab="$(wc -c < "$cf" | tr -d "[:space:]")"',
        '  [ "$ab" = "$cbytes" ] || { printf "STAGE_VERIFY_FAILED|CHUNK_SIZE_MISMATCH|%s\n" "$cname" >&2; exit 14; }',
        '  ah="$(sha256sum "$cf" | awk ''{print tolower($1)}'')"',
        '  [ "$ah" = "$csha" ] || { printf "STAGE_VERIFY_FAILED|CHUNK_SHA_MISMATCH|%s\n" "$cname" >&2; exit 15; }',
        '  cat -- "$cf" >> "$BND_F" || { printf "STAGE_VERIFY_FAILED|REASSEMBLE_WRITE_FAILED\n" >&2; exit 35; }',
        'done < "$TSV_F"',
        '[ "$seen" -eq "$EXP_CHUNK_CNT" ] || { printf "STAGE_VERIFY_FAILED|CHUNK_COUNT_MISMATCH|%s\n" "$seen" >&2; exit 14; }',
        'ABND="$(wc -c < "$BND_F" | tr -d "[:space:]")"',
        '[ "$ABND" = "$EXP_BND_BYTES" ] || { printf "STAGE_VERIFY_FAILED|ARCHIVE_INCOMPLETE|%s\n" "$ABND" >&2; exit 14; }',
        '[ "$(sha256sum "$BND_F" | awk ''{print tolower($1)}'')" = "$EXP_BND_SHA" ] || { printf "STAGE_VERIFY_FAILED|ARCHIVE_SHA_MISMATCH\n" >&2; exit 15; }'
      )
      $verifyOkLine = 'printf "STAGE_INTEGRITY_VERIFIED|OK|chunks=%s|bundleSha=%s\n" "$EXP_CHUNK_CNT" "$EXP_BND_SHA"'
    }

    $ch2Suffix = @(
      'TAR_LIST="$(tar -tvzf "$BND_F" 2>/dev/null)" || { printf "STAGE_VERIFY_FAILED|TAR_LIST_FAILED\n" >&2; exit 16; }',
      'printf "%s\n" "$TAR_LIST" | awk ''BEGIN{c=0;tb=0} NF==0{next} {t=substr($1,1,1); if(t!="-" && t!="d") exit 16; s=0; for(i=3;i<=NF-2;i++){if($i~/^[0-9]+$/){s=$i+0; break}} c++; tb+=s; if(c>64 || tb>67108864) exit 16}'' || { printf "STAGE_VERIFY_FAILED|TAR_UNSAFE_TYPE_OR_BOUND\n" >&2; exit 16; }',
      'TAR_NAMES="$(tar -tzf "$BND_F" 2>/dev/null)" || { printf "STAGE_VERIFY_FAILED|TAR_NAMES_FAILED\n" >&2; exit 16; }',
      'printf "%s\n" "$TAR_NAMES" | awk ''NF==0{next} {m=$0; if(substr(m,1,1)=="/" || substr(m,1,1)==sprintf("%c",92) || m~/^[A-Za-z]:/) exit 16; if(m==".." || index(m,"../")==1 || (length(m)>=3 && substr(m,length(m)-2)=="/..") || index(m,"/../")>0) exit 16; sub("/+$","",m); if(m!="" && s[m]++) exit 16}'' || { printf "STAGE_VERIFY_FAILED|TAR_PATH_UNSAFE\n" >&2; exit 16; }',
      'mkdir -m 700 "$UNPACK_DIR" || { printf "STAGE_VERIFY_FAILED|MKDIR_UNPACK_FAILED\n" >&2; exit 35; }',
      'tar -xzf "$BND_F" -C "$UNPACK_DIR" --no-same-owner --no-same-permissions || { printf "STAGE_VERIFY_FAILED|TAR_EXTRACT_FAILED\n" >&2; exit 16; }',
      'EX_REL="${UNPACK_DIR}/MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz"',
      'EX_PIN="${UNPACK_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.json"',
      'EX_WIN="${UNPACK_DIR}/window-authority.json"',
      $(if ($isRunnerOnly) {
        '[ ! -e "$EX_REL" ] && [ ! -L "$EX_REL" ] || { printf "STAGE_VERIFY_FAILED|UNEXPECTED_RELEASE_TAR_IN_RUNNER_ONLY\n" >&2; exit 16; }'
      } else {
        '[ -f "$EX_REL" ] && [ ! -L "$EX_REL" ] && [ "$(sha256sum "$EX_REL" | awk ''{print tolower($1)}'')" = "$EXP_REL_SHA" ] || { printf "STAGE_VERIFY_FAILED|RELEASE_TAR_IDENTITY_MISMATCH\n" >&2; exit 15; }'
      }),
      '[ -f "$EX_PIN" ] && [ ! -L "$EX_PIN" ] && [ "$(sha256sum "$EX_PIN" | awk ''{print tolower($1)}'')" = "$EXP_PINS_SHA" ] || { printf "STAGE_VERIFY_FAILED|PINS_IDENTITY_MISMATCH\n" >&2; exit 15; }',
      '[ -f "$EX_WIN" ] && [ ! -L "$EX_WIN" ] && [ "$(sha256sum "$EX_WIN" | awk ''{print tolower($1)}'')" = "$EXP_WIN_SHA" ] || { printf "STAGE_VERIFY_FAILED|WINDOW_IDENTITY_MISMATCH\n" >&2; exit 15; }',
      'chmod 0600 "$EX_WIN" 2>/dev/null || true',
      '[ -x "$VERIFY_NODE" ] || { printf "STAGE_VERIFY_FAILED|VERIFY_NODE_MISSING\n" >&2; exit 18; }',
      '"$VERIFY_NODE" "${UNPACK_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-pins.mjs" --verify-installed-runner "$UNPACK_DIR" --skip-mode-check >/dev/null || { printf "STAGE_VERIFY_FAILED|CLOSURE_PIN_MISMATCH\n" >&2; exit 19; }',
      'chmod 0750 "${UNPACK_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-provision-host.sh" "${UNPACK_DIR}/scripts/ops/school-local/sl10/sl10-rc11-r1-host-driver.sh" 2>/dev/null || true',
      $verifyOkLine,
      $provExecLine,
      'rc=$?',
      'exit "$rc"'
    )
    $remoteCmd = (@($ch2Prefix) + @($ch2VerifyStage) + @($ch2Suffix)) -join "`n"

    Add-Line 'SSH_EXEC_CHANNEL|CH2_INTERACTIVE_PTY_PROVISION'
    $runRes = Invoke-Rc10InteractivePtySsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $remoteCmd -TimeoutMs 600000 -StreamToConsole
    Add-Line "CH2_EXEC_DIAG|$($runRes.DiagnosticSummary)"
    if ($runRes.ExitCode -ne 124) { $remoteDirCleanedByRemoteTrap = $true }
    if (-not [string]::IsNullOrWhiteSpace($runRes.Stdout)) { Add-Line $runRes.Stdout.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($runRes.Stderr)) { Add-Line ('REMOTE_STDERR|' + (Sanitize-Rc10DiagnosticText $runRes.Stderr 1200)) }
    if (-not [string]::IsNullOrWhiteSpace($runRes.TransportError)) { Add-Line "SSH_TRANSPORT_ERROR|$($runRes.TransportError)" }
    $FinalExit = $runRes.ExitCode
  }
} catch {
  $errMsg = $_.Exception.Message
  if ($errMsg -match '^RC11_R1_EXIT\|EXIT=(\d+)\|(.*)$') {
    $FinalExit = [int]$Matches[1]
    Add-Line ('PROVISION_FAILURE_DETAIL|' + (Sanitize-Rc10DiagnosticText $Matches[2] 1200))
  } else {
    if ($FinalExit -eq 0 -or $FinalExit -eq 1) { $FinalExit = 1 }
    Add-Line ('PROVISION_UNHANDLED_EXCEPTION|' + (Sanitize-Rc10DiagnosticText $errMsg 1200))
  }
  if ($null -ne $_.InvocationInfo -and -not [string]::IsNullOrWhiteSpace($_.InvocationInfo.PositionMessage)) {
    Add-Line ("PROVISION_FAILURE_POSITION|" + ($_.InvocationInfo.ScriptLineNumber) + ':' + (Sanitize-Rc10DiagnosticText ($_.InvocationInfo.Line) 300))
  }
} finally {
  if (-not [string]::IsNullOrWhiteSpace($localPackDir) -and (Test-Path -LiteralPath $localPackDir)) {
    try { Remove-Item -LiteralPath $localPackDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  }
  if ($remoteStageTouched -and -not [string]::IsNullOrWhiteSpace($remoteStageName) -and -not $remoteDirCleanedByRemoteTrap -and -not $KeepPartialOnFailure -and -not $authOrHostFailed) {
    try {
      $qStgClean = ConvertTo-Rc10PosixQuote $remoteStageName
      $cleanLines = @(
        'set -u',
        "R_NAME=$qStgClean",
        'R_HOME="$(readlink -f "${HOME:-/tmp}" 2>/dev/null || printf "%s" "${HOME:-/tmp}")"',
        'STAGE_DIR="${R_HOME}/${R_NAME}"',
        'case "$R_NAME" in rc11r1-prov.*) if [ -d "$STAGE_DIR" ] && [ ! -L "$STAGE_DIR" ]; then find "$STAGE_DIR" -depth \( -type f -o -type l \) -exec rm -f -- {} + 2>/dev/null || true; find "$STAGE_DIR" -depth -type d -exec rmdir -- {} + 2>/dev/null || true; fi ;; esac'
      )
      $null = Invoke-Rc10PrepSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand ($cleanLines -join "`n") -TimeoutMs 30000
      Add-Line "REMOTE_STAGE_CLEANUP|ATTEMPTED|$remoteStageName"
    } catch {}
  } elseif ($KeepPartialOnFailure -and -not $remoteDirCleanedByRemoteTrap -and -not [string]::IsNullOrWhiteSpace($remoteStageName)) {
    Add-Line "REMOTE_STAGE_PRESERVED_FOR_RESUME|$remoteStageName"
  }
  Add-Line "REPORT_PATH|$ReportPath"
  Add-Line "EXIT_CODE|$FinalExit"
  Write-Rc10TextReport -FilePath $ReportPath -Content (($outLines -join "`r`n") + "`r`n") -NoExplorer:$NoExplorer
}

exit $FinalExit
