# KUSUMA ASSESSMENT SL10-RC11-R1 - Read-Only Preflight Wrapper (Windows PowerShell 5.1)
# C01: BatchMode=no interactive SSH + non-throwing async stream capture + 2-channel PTY framing for -UseSudoPeer + full diagnostic report on any failure.
# Pure ASCII, Windows PowerShell 5.1 Set-StrictMode -Version 2.0 compatible.

param(
  [ValidateSet('SelfTest', 'LocalCheck', 'RemotePreflight')]
  [string]$Action = 'SelfTest',
  [string]$SshTarget = '',
  [int]$SshPort = 22,
  [string]$RunId = '',
  [switch]$IncludeDbContinuity,
  [ValidateSet('prod', 'staging_55432', 'both')]
  [string]$DbScope = 'both',
  [int]$LookaheadMin = 15,
  [switch]$UseSudoPeer,
  [ValidateSet('HOST', 'ISOLATED_TEST')]
  [string]$EvaluationMode = 'HOST',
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
$ReportPath = Join-Path $ReportDir "RC11-R1-PREFLIGHT-${Action}-${stamp}.txt"

Add-Line '=== KUSUMA ASSESSMENT SL10-RC11-R1 PREFLIGHT ==='
Add-Line "ACTION|$Action"
Add-Line "RUNNER_ID|$($script:Rc10RunnerId)"
Add-Line "RELEASE_ID|$($script:Rc10ReleaseId)"
Add-Line "RUN_ID|$effectiveRunId"
Add-Line "SSH_TARGET|$(if ([string]::IsNullOrWhiteSpace($SshTarget)) { 'LOCAL' } else { $SshTarget })"
Add-Line "SSH_PORT|$SshPort"
Add-Line "USE_SUDO_PEER|$([bool]$UseSudoPeer)"

$remoteStageDir = ''
$remoteStageCleanedByRemoteTrap = $false

try {
  if (-not (Test-Rc10RunId $effectiveRunId)) {
    Stop-Rc10R1 2 "Invalid -RunId: $effectiveRunId"
  }

  if ($Action -eq 'SelfTest') {
    $b64 = Get-Rc10EmbeddedPreflightB64 $RepoRoot
    $bash = Resolve-Rc10LocalBash
    $drvPath = Join-Path $RepoRoot 'scripts\ops\school-local\sl10\sl10-rc11-r1-host-driver.sh'
    $drvRes = Invoke-Rc10ProcessCapture -FilePath $bash -ArgumentList @($drvPath, '--self-test') -EnvOverrides @{ LC_ALL = 'C' } -CreateNoWindow
    if ($drvRes.ExitCode -ne 0) {
      Stop-Rc10R1 91 ("Host driver --self-test failed (exit=$($drvRes.ExitCode)): " + (Sanitize-Rc10DiagnosticText $drvRes.Stderr 600))
    }
    $null = Assert-Rc10PinsValid $RepoRoot

    $dupSample = @(
      'PREFLIGHT_SCHEMA_VERSION|sl10-rc11-r1-v1',
      'PROD_CONTINUITY_STATE|INACTIVE',
      'PROD_CONTINUITY_STATE|ACTIVE'
    )
    $dupParsed = Parse-Rc10PreflightLines $dupSample
    if ($dupParsed.hasValidSchema -or @($dupParsed.duplicateScalarKeys).Count -ne 1) {
      Stop-Rc10R1 91 'Duplicate scalar guard test failed.'
    }

    $bEndurance = Get-Rc10RunTimeoutBudget -Profile 'Endurance7200s' -EnduranceSec 7200
    if ($bEndurance.psSshTimeoutMs -ne 8760000 -or $bEndurance.driverMaxSec -ne 8580 -or $bEndurance.workerMaxSec -ne 8460) {
      Stop-Rc10R1 91 "Endurance timeout budget mismatch: $($bEndurance | ConvertTo-Json -Compress)"
    }

    Add-Line 'SELF_TEST|PASS'
    Add-Line 'DUPLICATE_SCALAR_GUARD|VERIFIED'
    Add-Line "EMBEDDED_PREFLIGHT_B64_LEN|$($b64.Length)"
    Add-Line "ENDURANCE_TIMEOUT_BUDGET_SEC|worker=$($bEndurance.workerMaxSec);driver=$($bEndurance.driverMaxSec);ssh=$($bEndurance.psSshTimeoutSec)"
    Add-Line 'RC10_SEALED_PINS|MATCHED'
    $FinalExit = 0
  } elseif ($Action -eq 'LocalCheck') {
    $b64 = Get-Rc10EmbeddedPreflightB64 $RepoRoot
    $null = Assert-Rc10PinsValid $RepoRoot
    Add-Line "EMBEDDED_PREFLIGHT_B64_LEN|$($b64.Length)"
    Add-Line 'RC10_SEALED_PINS|MATCHED'
    Add-Line 'ZERO_SSH_EXECUTED|YES'
    $FinalExit = 0
  } else {
    if ([string]::IsNullOrWhiteSpace($SshTarget)) {
      Stop-Rc10R1 2 '-SshTarget is required for RemotePreflight.'
    }
    $b64 = Get-Rc10EmbeddedPreflightB64 $RepoRoot
    $drvArgs = New-Object System.Collections.Generic.List[string]
    $drvArgs.Add('--run-id'); $drvArgs.Add($effectiveRunId)
    $skipPinArg = ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1' -and [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SKIP_PIN_ARG') -eq '1')
    if (-not $skipPinArg) {
      $pinJsonPath = Join-Path $RepoRoot 'scripts\ops\school-local\sl10\sl10-rc11-r1-pins.json'
      $expectedPinSha = Get-Rc10FileSha256 $pinJsonPath
      $drvArgs.Add('--expected-runner-pin-sha'); $drvArgs.Add($expectedPinSha)
    }
    if ($IncludeDbContinuity) {
      $drvArgs.Add('--include-db-continuity')
      $drvArgs.Add('--db-scope'); $drvArgs.Add($DbScope)
      $drvArgs.Add('--lookahead-min'); $drvArgs.Add("$LookaheadMin")
      if ($UseSudoPeer) { $drvArgs.Add('--use-sudo-peer') }
    }
    $rootPfx = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_ROOT_PREFIX')
    if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1' -and -not [string]::IsNullOrWhiteSpace($rootPfx)) {
      $drvArgs.Add('--root-prefix'); $drvArgs.Add($rootPfx)
    }
    $sysCtlBin = [Environment]::GetEnvironmentVariable('SL10_SYSTEMCTL_BIN')
    if (-not [string]::IsNullOrWhiteSpace($sysCtlBin)) {
      $drvArgs.Add('--systemctl-bin'); $drvArgs.Add($sysCtlBin)
    }

    $quotedArgs = (@($drvArgs) | ForEach-Object { ConvertTo-Rc10PosixQuote $_ }) -join ' '
    $res = $null
    $effectivePreflightStdout = ''

    if ($UseSudoPeer) {
      # Two-channel interactive PTY flow:
      # Channel 1 stages verified preflight script into private mktemp -d via stdin;
      # Channel 2 runs bash on ssh -tt PTY with R10_ALLOW_INTERACTIVE_SUDO=1 and unique framing markers.
      $stageStdin = "set -e; umask 077; d=`$(mktemp -d `"`${HOME:-/tmp}/rc11r1-pre.XXXXXX`"); chmod 700 `"`$d`"; base64 -d <<'__RC10_B64__' | gzip -dc > `"`$d/preflight.sh`"`n$b64`n__RC10_B64__`nchmod 0700 `"`$d/preflight.sh`"; printf 'STAGE_DIR=%s\n' `"`$d`"`n"
      Add-Line 'SSH_TRANSPORT_CHANNEL|CH1_STAGE_DATA_BATCHMODE_NO'
      $stageRes = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand 'bash -s' -StdinText $stageStdin -TimeoutMs 90000
      Add-Line "CH1_STAGE_DIAG|$($stageRes.DiagnosticSummary)"
      if ($stageRes.ExitCode -ne 0 -or $stageRes.TimedOut -or $stageRes.StdinBrokenPipe) {
        if ($stageRes.TimedOut) { Add-Line 'SSH_TRANSPORT_TIMEOUT|YES' }
        if ($stageRes.StdinBrokenPipe) { Add-Line 'SSH_STDIN_BROKEN_PIPE|YES' }
        if (-not [string]::IsNullOrWhiteSpace($stageRes.TransportError)) { Add-Line "SSH_TRANSPORT_ERROR|$($stageRes.TransportError)" }
        Add-Line "CH1_TRANSPORT_ERROR|$($stageRes.TransportError)"
        if (-not [string]::IsNullOrWhiteSpace($stageRes.Stdout)) { Add-Line ("CH1_STDOUT|" + (Sanitize-Rc10DiagnosticText $stageRes.Stdout 800)) }
        if (-not [string]::IsNullOrWhiteSpace($stageRes.Stderr)) { Add-Line ('REMOTE_STDERR|' + (Sanitize-Rc10DiagnosticText $stageRes.Stderr 1200)) }
        if ($stageRes.ExitCode -eq 255) {
          Add-Line 'PREFLIGHT_DIAGNOSTIC_HINT|SSH exit 255 pada Channel 1 staging (autentikasi/koneksi ditolak atau terputus). Pastikan sandi SSH benar pada prompt OpenSSH interaktif tanpa BatchMode=yes.'
        } elseif ($stageRes.StdinBrokenPipe) {
          Add-Line 'PREFLIGHT_DIAGNOSTIC_HINT|Stream stdin Channel 1 SSH terputus sebelum payload selesai dikirim; periksa REMOTE_STDERR dan CH1_STAGE_DIAG.'
        }
        Stop-Rc10R1 $(if ($stageRes.ExitCode -ne 0) { $stageRes.ExitCode } else { 35 }) "Remote preflight Channel 1 staging failed ($($stageRes.DiagnosticSummary))."
      }

      foreach ($ln in ($stageRes.Stdout -split "`r?`n")) {
        if ($ln.Trim() -match '^STAGE_DIR=(.+)$') {
          $remoteStageDir = $Matches[1].Trim()
        }
      }
      if ([string]::IsNullOrWhiteSpace($remoteStageDir)) {
        Add-Line ("CH1_STDOUT|" + (Sanitize-Rc10DiagnosticText $stageRes.Stdout 800))
        Stop-Rc10R1 35 'Remote preflight Channel 1 did not return STAGE_DIR.'
      }

      $markerNonce = [guid]::NewGuid().ToString('N').Substring(0, 12)
      $beginMarker = "===RC10_PRE_BEGIN_${markerNonce}==="
      $endMarker = "===RC10_PRE_END_${markerNonce}==="
      $qStage = ConvertTo-Rc10PosixQuote $remoteStageDir
      $sudoPrimeCmd = if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -ne '1') {
        'if command -v sudo >/dev/null 2>&1; then sudo -k >/dev/null 2>&1 || true; sudo -v || exit $?; fi; '
      } else { '' }
      $ptyCmd = "STAGE_DIR=$qStage; cleanup_rc10_stage() { sudo -k >/dev/null 2>&1 || true; if [ -n `"`$STAGE_DIR`" ] && [ -d `"`$STAGE_DIR`" ]; then find `"`$STAGE_DIR`" -depth \( -type f -o -type l \) -exec rm -f -- {} + 2>/dev/null || true; find `"`$STAGE_DIR`" -depth -type d -exec rmdir -- {} + 2>/dev/null || true; fi; }; trap cleanup_rc10_stage EXIT INT TERM; ${sudoPrimeCmd}printf '%s\n' '$beginMarker'; R10_ALLOW_INTERACTIVE_SUDO=1 bash `"`$STAGE_DIR/preflight.sh`" $quotedArgs; rc=`$?; printf '\n%s|RC=%s\n' '$endMarker' `"`$rc`"; exit `"`$rc`""

      Add-Line 'SSH_TRANSPORT_CHANNEL|CH2_INTERACTIVE_PTY_SUDO'
      $res = Invoke-Rc10InteractivePtySsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $ptyCmd -TimeoutMs 180000 -StreamToConsole
      Add-Line "CH2_PTY_DIAG|$($res.DiagnosticSummary)"
      if ($res.ExitCode -ne 124) { $remoteStageCleanedByRemoteTrap = $true }

      $framed = Extract-Rc10FramedOutput -RawText $res.Stdout -BeginMarker $beginMarker -EndMarker $endMarker
      if ($framed.FoundBegin -and $framed.FoundEnd) {
        $effectivePreflightStdout = $framed.FramedText
      } else {
        $effectivePreflightStdout = $res.Stdout
        Add-Line ("PTY_FRAME_WARNING|foundBegin=$($framed.FoundBegin);foundEnd=$($framed.FoundEnd)")
      }
    } else {
      $stdinWrapper = "set -o pipefail`nbase64 -d <<'__RC10_B64__' | gzip -dc | bash -s -- $quotedArgs`n$b64`n__RC10_B64__`n"
      Add-Line 'SSH_TRANSPORT_CHANNEL|CH1_READONLY_BATCHMODE_NO'
      $res = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand 'bash -s' -StdinText $stdinWrapper -TimeoutMs 150000
      Add-Line "CH1_EXEC_DIAG|$($res.DiagnosticSummary)"
      $effectivePreflightStdout = $res.Stdout
    }

    if ($res.TimedOut) { Add-Line 'SSH_TRANSPORT_TIMEOUT|YES' }
    if ($res.StdinBrokenPipe) { Add-Line 'SSH_STDIN_BROKEN_PIPE|YES' }
    if (-not [string]::IsNullOrWhiteSpace($res.TransportError)) { Add-Line "SSH_TRANSPORT_ERROR|$($res.TransportError)" }

    $parsed = Parse-Rc10PreflightLines @($effectivePreflightStdout -split "`r?`n")
    foreach ($ln in $parsed.rawLines) { Add-Line $ln }
    if (-not [string]::IsNullOrWhiteSpace($res.Stderr)) {
      Add-Line ('REMOTE_STDERR|' + (Sanitize-Rc10DiagnosticText $res.Stderr 1200))
    }

    $evalModeEff = if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') { $EvaluationMode } else { 'HOST' }
    $typed = Invoke-Rc10TypedPreflightEval -RepoRoot $RepoRoot -RawStdout $effectivePreflightStdout -Mode $evalModeEff
    if ($null -eq $typed.Parsed -or -not $parsed.hasValidSchema) {
      Add-Line ("PREFLIGHT_SCHEMA_INVALID|dup=$(@($parsed.duplicateScalarKeys) -join ',')|missing=$(@($parsed.missingStates) -join ',')")
      if ($res.ExitCode -eq 255) {
        Add-Line 'PREFLIGHT_DIAGNOSTIC_HINT|SSH exit 255 (autentikasi/koneksi ditolak atau terputus). Pastikan operator memasukkan sandi SSH dengan benar pada prompt OpenSSH interaktif tanpa BatchMode=yes.'
      } elseif ($res.StdinBrokenPipe) {
        Add-Line 'PREFLIGHT_DIAGNOSTIC_HINT|Stream stdin SSH terputus sebelum payload selesai dikirim; periksa stderr di atas.'
      }
      $FinalExit = if ($res.ExitCode -ne 0) { $res.ExitCode } else { 42 }
    } else {
      $p = $typed.Parsed
      Add-Line ('TYPED_PREFLIGHT_EVAL_JSON|' + ($p | ConvertTo-Json -Compress))
      Add-Line ('TYPED_PREFLIGHT_COMPLETED|' + $p.preflightCompleted)
      Add-Line ('TYPED_PROVISIONING_ELIGIBLE|' + $p.provisioningEligible)
      Add-Line ('TYPED_PROVISIONING_COMPLETED|' + $p.provisioningCompleted)
      Add-Line ('TYPED_STAGING_READY|' + $p.stagingReady)
      Add-Line ('TYPED_STRESS_ELIGIBLE|' + $p.stressEligible)
      Add-Line ('TYPED_STRESS_AUTHORIZED|' + $p.stressAuthorized)
      Add-Line ('TYPED_HOST_PROVISION_ELIGIBLE|' + $p.hostProvisionEligible)
      Add-Line ('TYPED_HOST_STRESS_ELIGIBLE|' + $p.hostStressEligible)
      Add-Line ('TYPED_PRODUCTION_DEPLOYMENT|' + $p.productionDeployment)
      Add-Line ('TYPED_BLOCKING_REASONS|' + (@($p.blockingReasons) -join ','))

      if ($typed.ExitCode -eq 0 -and $p.stagingReady) {
        $FinalExit = 0
      } elseif (-not $p.affirmativeCoreReady) {
        $FinalExit = if ($res.ExitCode -ne 0 -and $res.ExitCode -ne 40) { $res.ExitCode } else { 42 }
      } elseif (-not $p.stagingReady) {
        $FinalExit = 40
      } else {
        $FinalExit = if ($res.ExitCode -ne 0) { $res.ExitCode } else { 42 }
      }
    }
  }
} catch {
  $errMsg = $_.Exception.Message
  if ($errMsg -match '^RC11_R1_EXIT\|EXIT=(\d+)\|(.*)$') {
    $FinalExit = [int]$Matches[1]
    Add-Line ("PREFLIGHT_FAILURE_DETAIL|" + (Sanitize-Rc10DiagnosticText $Matches[2] 1200))
  } else {
    if ($FinalExit -eq 0 -or $FinalExit -eq 1) { $FinalExit = 1 }
    Add-Line ("PREFLIGHT_UNHANDLED_EXCEPTION|" + (Sanitize-Rc10DiagnosticText $errMsg 1200))
  }
  if ($null -ne $_.InvocationInfo -and -not [string]::IsNullOrWhiteSpace($_.InvocationInfo.PositionMessage)) {
    Add-Line ("PREFLIGHT_FAILURE_POSITION|" + ($_.InvocationInfo.ScriptLineNumber) + ':' + (Sanitize-Rc10DiagnosticText ($_.InvocationInfo.Line) 300))
  }
} finally {
  if (-not [string]::IsNullOrWhiteSpace($remoteStageDir) -and -not $remoteStageCleanedByRemoteTrap) {
    try {
      $qClean = ConvertTo-Rc10PosixQuote $remoteStageDir
      $cleanCmd = "if [ -d $qClean ]; then find $qClean -depth \( -type f -o -type l \) -exec rm -f -- {} + 2>/dev/null || true; find $qClean -depth -type d -exec rmdir -- {} + 2>/dev/null || true; fi"
      $null = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $cleanCmd -TimeoutMs 20000
    } catch {}
  }
  Add-Line "REPORT_PATH|$ReportPath"
  Add-Line "EXIT_CODE|$FinalExit"
  Write-Rc10TextReport -FilePath $ReportPath -Content (($outLines -join "`r`n") + "`r`n") -NoExplorer:$NoExplorer
}

exit $FinalExit
