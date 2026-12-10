# KUSUMA ASSESSMENT SL10-RC11-R1 - Staging Stress Runner Wrapper (Windows PowerShell 5.1)
# C01: BatchMode=no SSH + Channel 2 interactive PTY streaming capture + remote EXIT trap cleanup + full diagnostics.
# C04: Dynamic aligned timeout chain (Endurance7200s -> workerMaxSec=8460, driverMaxSec=8580, psSshTimeoutSec=8760 / 8760000ms).
# Pure ASCII, Windows PowerShell 5.1 Set-StrictMode -Version 2.0 compatible.

param(
  [ValidateSet('SelfTest', 'Run')]
  [string]$Action = 'Run',
  [string]$SshTarget = '',
  [int]$SshPort = 22,
  [string]$RunId = '',
  [string]$WindowAuthorityFile = '',
  [string]$Profile = 'Ramp100',
  [int]$EnduranceSec = 180,
  [switch]$SmokeOnly,
  [switch]$S13Diagnostics,
  [switch]$OwnerStressApproved,
  [string]$RemoteReleaseTar = '/var/tmp/MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH.tar.gz',
  [string]$RunnerDir = '/opt/mas-v4-staging/runner-current',
  [switch]$NoExplorer
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'sl10-rc11-r1-common.ps1')

$RepoRoot = Resolve-Rc10RepoRoot
$ReportDir = Resolve-Rc10ReportDir $RepoRoot
$effectiveRunId = if ([string]::IsNullOrWhiteSpace($RunId)) { New-Rc10RunId } else { $RunId }

if ($Profile -eq 'Endurance7200s' -and -not $SmokeOnly -and -not $PSBoundParameters.ContainsKey('EnduranceSec')) {
  $EnduranceSec = 7200
}

$outLines = New-Object System.Collections.Generic.List[string]
function Add-Line([string]$s) {
  $outLines.Add($s)
  Write-Output $s
}

$FinalExit = 1
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$ReportPath = Join-Path $ReportDir "RC11-R1-RUN-${Action}-${stamp}.txt"

Add-Line '=== KUSUMA ASSESSMENT SL10-RC11-R1 STAGING RUN ==='
Add-Line "ACTION|$Action"
Add-Line "RUNNER_ID|$($script:Rc10RunnerId)"
Add-Line "RELEASE_ID|$($script:Rc10ReleaseId)"
Add-Line "RUN_ID|$effectiveRunId"
Add-Line "PROFILE|$Profile"
Add-Line "WORKLOAD_ENDURANCE_SEC|$EnduranceSec"
if ($S13Diagnostics) { Add-Line 'DIAGNOSTIC_MODE|S13_MONITORING' }

$remoteTmpDir = ''
$remoteWinPath = ''
$remoteTmpCleanedByRemoteTrap = $false

try {
  if (-not (Test-Rc10RunId $effectiveRunId)) {
    Stop-Rc10R1 2 "Invalid -RunId: $effectiveRunId"
  }

  $budget = Get-Rc10RunTimeoutBudget -Profile $Profile -EnduranceSec $EnduranceSec -SmokeOnly:$SmokeOnly
  $effectiveSshTimeoutMs = $budget.psSshTimeoutMs
  $testTimeoutOverrideEnv = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_PS_SSH_TIMEOUT_MS')
  $parsedTestMs = 0
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1' -and -not [string]::IsNullOrWhiteSpace($testTimeoutOverrideEnv) -and [int]::TryParse($testTimeoutOverrideEnv, [ref]$parsedTestMs) -and $parsedTestMs -ge 500) {
    $effectiveSshTimeoutMs = $parsedTestMs
  }
  Add-Line "RUN_TIMEOUT_BUDGET|workload=$($budget.workloadSec)s|workerMaxSec=$($budget.workerMaxSec)|driverMaxSec=$($budget.driverMaxSec)|psSshTimeoutSec=$($budget.psSshTimeoutSec)|psSshTimeoutMs=$($effectiveSshTimeoutMs)|safetyMaxStaleSec=$($budget.safetyMaxStaleSec)"

  if ($Action -eq 'SelfTest') {
    $null = Assert-Rc10PinsValid $RepoRoot
    $bEnd = Get-Rc10RunTimeoutBudget -Profile 'Endurance7200s' -EnduranceSec 7200
    if ($bEnd.workerMaxSec -ne 8460 -or $bEnd.driverMaxSec -ne 8580 -or $bEnd.psSshTimeoutSec -ne 8760 -or $bEnd.psSshTimeoutMs -ne 8760000 -or $bEnd.safetyMaxStaleSec -ne 180) {
      Stop-Rc10R1 91 'Endurance7200s timeout budget self-test check failed.'
    }
    Add-Line 'SELF_TEST|PASS'
    Add-Line 'ENDURANCE_7200S_TIMEOUT_ALIGNED|8760000ms'
    Add-Line 'PRODUCTION_DEPLOYMENT|NO-GO'
    $FinalExit = 0
  } else {
    if ($Profile -eq 'Sustained500_90m') {
      Stop-Rc10R1 23 'Profile Sustained500_90m is OWNER WAIVED / NOT TESTED and disabled in SL10-RC11-R1.'
    }
    if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOAD_AUTHORIZED') -ne '1') {
      Stop-Rc10R1 21 'SL10_RC11_R1_LOAD_AUTHORIZED=1 environment authorization is required.'
    }
    if (-not $OwnerStressApproved) {
      Stop-Rc10R1 21 '-OwnerStressApproved switch is required.'
    }
    if ([string]::IsNullOrWhiteSpace($SshTarget)) {
      Stop-Rc10R1 2 '-SshTarget is required.'
    }
    if ([string]::IsNullOrWhiteSpace($WindowAuthorityFile) -or -not (Test-Path -LiteralPath $WindowAuthorityFile -PathType Leaf)) {
      Stop-Rc10R1 21 'A valid -WindowAuthorityFile JSON is required and uploaded strictly to staging.'
    }

    $localTestMode = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1'
    $contractJs = Join-Path $RepoRoot 'scripts\ci\sl10-rc11-r1-continuity-contract.mjs'
    $valArgs = @($contractJs, '--validate-window', $WindowAuthorityFile, $effectiveRunId)
    if ($localTestMode -and [Environment]::GetEnvironmentVariable('SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE') -eq '1') {
      $valArgs += '--allow-synthetic'
    }
    $wVal = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList $valArgs -TimeoutMs 15000 -CreateNoWindow
    if ($wVal.ExitCode -ne 0) {
      Stop-Rc10R1 21 ('Local WindowAuthorityFile validation failed: ' + (Sanitize-Rc10DiagnosticText ($wVal.Stdout + ' ' + $wVal.Stderr) 600))
    }

    $null = Assert-Rc10PinsValid $RepoRoot

    $winBytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $WindowAuthorityFile).Path)
    $winB64 = [Convert]::ToBase64String($winBytes)
    $stageStdin = "set -e; umask 077; d=`$(mktemp -d `"`${HOME:-/tmp}/rc11r1-run.XXXXXX`"); chmod 700 `"`$d`"; base64 -d <<'__RC10_WIN_B64__' > `"`$d/window-authority.json`"`n$winB64`n__RC10_WIN_B64__`nchmod 0600 `"`$d/window-authority.json`"; printf 'STAGE_DIR=%s\n' `"`$d`"`n"
    Add-Line 'SSH_STAGE_CHANNEL|CH1_WINDOW_AUTHORITY_BATCHMODE_NO'
    $mkRes = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand 'bash -s' -StdinText $stageStdin -TimeoutMs 60000
    Add-Line "CH1_STAGE_DIAG|$($mkRes.DiagnosticSummary)"
    if ($mkRes.ExitCode -ne 0 -or $mkRes.TimedOut -or $mkRes.StdinBrokenPipe) {
      if ($mkRes.TimedOut) { Add-Line 'SSH_TRANSPORT_TIMEOUT|YES' }
      if ($mkRes.StdinBrokenPipe) { Add-Line 'SSH_STDIN_BROKEN_PIPE|YES' }
      if (-not [string]::IsNullOrWhiteSpace($mkRes.TransportError)) { Add-Line "SSH_TRANSPORT_ERROR|$($mkRes.TransportError)" }
      Add-Line "CH1_TRANSPORT_ERROR|$($mkRes.TransportError)"
      if (-not [string]::IsNullOrWhiteSpace($mkRes.Stderr)) { Add-Line ('REMOTE_STDERR|' + (Sanitize-Rc10DiagnosticText $mkRes.Stderr 1200)) }
      Stop-Rc10R1 $(if ($mkRes.ExitCode -ne 0) { $mkRes.ExitCode } else { 35 }) "Failed to stage remote window authority ($($mkRes.DiagnosticSummary))."
    }
    foreach ($ln in ($mkRes.Stdout -split "`r?`n")) {
      if ($ln.Trim() -match '^STAGE_DIR=(.+)$') {
        $remoteTmpDir = $Matches[1].Trim()
      }
    }
    if ([string]::IsNullOrWhiteSpace($remoteTmpDir)) {
      Stop-Rc10R1 35 'Remote staging did not return STAGE_DIR for run window authority.'
    }
    $remoteWinPath = "$remoteTmpDir/window-authority.json"

    $runArgs = New-Object System.Collections.Generic.List[string]
    $rootPfx = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_ROOT_PREFIX')
    $effectiveRunnerDir = if ($localTestMode -and -not [string]::IsNullOrWhiteSpace($rootPfx) -and $RunnerDir -eq '/opt/mas-v4-staging/runner-current') {
      ($rootPfx.TrimEnd('/') + '/opt/mas-v4-staging/runner-current')
    } else {
      $RunnerDir
    }
    $runArgs.Add('run')
    $runArgs.Add('--run-id'); $runArgs.Add($effectiveRunId)
    $runArgs.Add('--release-tar'); $runArgs.Add($RemoteReleaseTar)
    $runArgs.Add('--profile'); $runArgs.Add($Profile)
    $runArgs.Add('--endurance-sec'); $runArgs.Add("$($budget.workloadSec)")
    $runArgs.Add('--runner-dir'); $runArgs.Add($effectiveRunnerDir)
    $runArgs.Add('--window-authority-file'); $runArgs.Add($remoteWinPath)
    if ($SmokeOnly) { $runArgs.Add('--smoke-only') }
    if ($S13Diagnostics) { $runArgs.Add('--s13-diagnostics') }

    if ($localTestMode -and -not [string]::IsNullOrWhiteSpace($rootPfx)) {
      $runArgs.Add('--root-prefix'); $runArgs.Add($rootPfx)
      $runArgs.Add('--prod-auth-mode'); $runArgs.Add('tcp_noninteractive')
      $runArgs.Add('--prod-host'); $runArgs.Add('127.0.0.1')
    }
    $sysCtlBin = [Environment]::GetEnvironmentVariable('SL10_SYSTEMCTL_BIN')
    if (-not [string]::IsNullOrWhiteSpace($sysCtlBin)) {
      $runArgs.Add('--systemctl-bin'); $runArgs.Add($sysCtlBin)
    }

    $quotedRunArgs = (@($runArgs) | ForEach-Object { ConvertTo-Rc10PosixQuote $_ }) -join ' '
    $driverScript = ConvertTo-Rc10PosixQuote ($effectiveRunnerDir.TrimEnd('/') + '/scripts/ops/school-local/sl10/sl10-rc11-r1-host-driver.sh')
    $envPrefix = "SL10_RC11_R1_LOAD_AUTHORIZED=1 SL10_RC11_R1_OWNER_STRESS_APPROVED=1 SL10_SAFETY_MAX_STALE_SEC=$($budget.safetyMaxStaleSec)"
    $qRem = ConvertTo-Rc10PosixQuote $remoteTmpDir
    $qWin = ConvertTo-Rc10PosixQuote $remoteWinPath
    $innerRunCmd = if ($localTestMode) {
      "$envPrefix bash $driverScript $quotedRunArgs"
    } else {
      "R10_ALLOW_INTERACTIVE_SUDO=1; export R10_ALLOW_INTERACTIVE_SUDO; sudo -k -n false 2>/dev/null || true; sudo $envPrefix bash $driverScript $quotedRunArgs"
    }
    $remoteCmd = "STAGE_DIR=$qRem; WIN_FILE=$qWin; cleanup_rc10_run() { sudo -k >/dev/null 2>&1 || true; rm -f -- `"`$WIN_FILE`" 2>/dev/null || true; rmdir -- `"`$STAGE_DIR`" 2>/dev/null || true; }; trap cleanup_rc10_run EXIT INT TERM; $innerRunCmd; rc=`$?; exit `"`$rc`""

    Add-Line 'SSH_EXEC_CHANNEL|CH2_INTERACTIVE_PTY_RUN'
    $res = Invoke-Rc10InteractivePtySsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $remoteCmd -TimeoutMs $effectiveSshTimeoutMs -StreamToConsole
    Add-Line "CH2_EXEC_DIAG|$($res.DiagnosticSummary)"
    if ($res.ExitCode -ne 124) { $remoteTmpCleanedByRemoteTrap = $true }
    if ($res.TimedOut) { Add-Line 'SSH_TRANSPORT_TIMEOUT|YES' }
    if ($res.StdinBrokenPipe) { Add-Line 'SSH_STDIN_BROKEN_PIPE|YES' }
    if (-not [string]::IsNullOrWhiteSpace($res.TransportError)) { Add-Line "SSH_TRANSPORT_ERROR|$($res.TransportError)" }
    if (-not [string]::IsNullOrWhiteSpace($res.Stdout)) { Add-Line $res.Stdout.TrimEnd() }
    if (-not [string]::IsNullOrWhiteSpace($res.Stderr)) { Add-Line ('REMOTE_STDERR|' + (Sanitize-Rc10DiagnosticText $res.Stderr 1200)) }
    $FinalExit = $res.ExitCode
  }
} catch {
  $errMsg = $_.Exception.Message
  if ($errMsg -match '^RC11_R1_EXIT\|EXIT=(\d+)\|(.*)$') {
    $FinalExit = [int]$Matches[1]
    Add-Line ('RUN_FAILURE_DETAIL|' + (Sanitize-Rc10DiagnosticText $Matches[2] 1200))
  } else {
    if ($FinalExit -eq 0 -or $FinalExit -eq 1) { $FinalExit = 1 }
    Add-Line ('RUN_UNHANDLED_EXCEPTION|' + (Sanitize-Rc10DiagnosticText $errMsg 1200))
  }
  if ($null -ne $_.InvocationInfo -and -not [string]::IsNullOrWhiteSpace($_.InvocationInfo.PositionMessage)) {
    Add-Line ("RUN_FAILURE_POSITION|" + ($_.InvocationInfo.ScriptLineNumber) + ':' + (Sanitize-Rc10DiagnosticText ($_.InvocationInfo.Line) 300))
  }
} finally {
  if (-not [string]::IsNullOrWhiteSpace($remoteTmpDir) -and -not $remoteTmpCleanedByRemoteTrap) {
    try {
      $qRem = ConvertTo-Rc10PosixQuote $remoteTmpDir
      $qWin = ConvertTo-Rc10PosixQuote $remoteWinPath
      $null = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand "rm -f -- $qWin 2>/dev/null || true; rmdir -- $qRem 2>/dev/null || true" -TimeoutMs 30000
    } catch {}
  }
  Add-Line "REPORT_PATH|$ReportPath"
  Add-Line "EXIT_CODE|$FinalExit"
  Write-Rc10TextReport -FilePath $ReportPath -Content (($outLines -join "`r`n") + "`r`n") -NoExplorer:$NoExplorer
}

exit $FinalExit
