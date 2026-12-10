# KUSUMA ASSESSMENT SL10-RC11-R1 - Workstation PowerShell 5.1 Common Helpers
# Pure ASCII, Windows PowerShell 5.1 Set-StrictMode -Version 2.0 compatible.
# C01: BatchMode=no interactive OpenSSH + async ReadAsync/WriteAsync pipe-safe capture + 2-channel PTY framing.
# C04: Dynamic aligned timeout budget across PS 5.1 -> SSH -> Bash driver -> systemd-run RuntimeMaxSec.
# Additional recurring cost: IDR 0.

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:Rc10Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Rc10RunnerId = 'MAS-V4-SL10-RC11-R1-1000U-7200S'
$script:Rc10ReleaseId = 'MAS-V4-SL9-RELEASE-2026-12-09-L49P-KUSUMA-RC11-RAMP750-DB-PATH'
$script:Rc10PinnedReleaseTarSha256 = '520a85aff2f8f00dd4bb5f939563c9582cb0ff6357b96e7b997d77ed117d193d'
$script:Rc10PinnedManifestSha256 = 'adb3604b97a33f28df1f4ca166839b43435813c0d9af40744312b72ff4316f8a'
$script:Rc10PinnedCandidateTarSha256 = '25a7f89ee863a38d3204c6f60a67b508032b81523837f3213dedc970ae528d3b'
$script:Rc10PinnedWebTreeSha256 = '88e7ef6951bc9d266e4b159e70e789c0d11d719ed1d2f6913630fb6b1b09fadb'
$script:Rc10PinnedProbeSha256 = 'c531708c5284c95e66092c78ce5febdeffc8d12592c1c1a05d0630ab3a4cc24c'
$script:Rc10MaxEmbeddedPreflightB64 = 32000

$script:Rc10ScalarKeys = @(
  'PREFLIGHT_SCHEMA_VERSION',
  'DRIVER_VERSION',
  'RUNNER_ID',
  'RELEASE_ID',
  'RELEASE_TAR_SHA256',
  'RELEASE_MANIFEST_PIN_SHA256',
  'CANDIDATE_ARCHIVE_SHA256',
  'DIST_TREE_SHA256',
  'FRONTEND_WEB_TREE_SHA256',
  'FRONTEND_ENTRY_BUNDLE',
  'FRONTEND_SW_VERSION',
  'EXPECTED_STAGING_LEDGER',
  'PREFLIGHT_OBSERVED_AT_UTC',
  'EXECUTION_CONTEXT',
  'OBSERVATION_PROVENANCE',
  'RUN_ID',
  'DIAGNOSTIC_COMPLETED',
  'PROBE_HASH_INTEGRITY',
  'PROBE_EXECUTION_SUCCESS',
  'TELEMETRY_COMPLETENESS_VALIDITY',
  'STAGING_CLUSTER_IDENTITY',
  'CLUSTER_ISOLATION_STATUS',
  'PROD_DB_IDENTITY',
  'PROD_CONTINUITY_STATE',
  'PROVISIONING_ELIGIBLE',
  'PROVISIONING_COMPLETED',
  'STAGING_CONFIG_READINESS',
  'STAGING_READY',
  'STRESS_ELIGIBLE',
  'STRESS_AUTHORIZED',
  'PRODUCTION_DEPLOYMENT',
  'BLOCKER_CODES',
  'PREFLIGHT_VERDICT'
)

function Stop-Rc10R1 {
  param(
    [Parameter(Mandatory = $true)][int]$ExitCode,
    [Parameter(Mandatory = $true)][string]$Message
  )
  $script:FinalExit = $ExitCode
  throw [System.InvalidOperationException]::new("RC11_R1_EXIT|EXIT=$ExitCode|$Message")
}

function Resolve-Rc10RepoRoot {
  $here = $PSScriptRoot
  return (Resolve-Path (Join-Path $here '..\..\..\..')).Path
}

function Resolve-Rc10ReportDir([string]$RepoRoot) {
  $ov = [Environment]::GetEnvironmentVariable('SL10_TEST_REPORT_DIR')
  if (-not [string]::IsNullOrWhiteSpace($ov)) {
    if (-not (Test-Path -LiteralPath $ov)) { New-Item -ItemType Directory -Path $ov -Force | Out-Null }
    return (Resolve-Path -LiteralPath $ov).Path
  }
  $d = Join-Path $RepoRoot 'data\private\kusuma-experience-overhaul-20261205'
  if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  return $d
}

function Get-Rc10FileSha256([string]$FilePath) {
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    Stop-Rc10R1 14 "File not found for SHA-256: $FilePath"
  }
  return (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Test-Rc10RunId([string]$RunId) {
  if ([string]::IsNullOrWhiteSpace($RunId)) { return $false }
  if ($RunId -match '\.\.') { return $false }
  return ($RunId -match '^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$')
}

function New-Rc10RunId {
  $ts = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
  $rand = [guid]::NewGuid().ToString('N').Substring(0, 6)
  return "${ts}-${rand}"
}

function ConvertTo-Rc10PosixQuote([string]$Value) {
  return "'" + ($Value -replace "'", "'\''") + "'"
}

function Format-Rc10WinArg([string]$Value) {
  if ($Value -eq '') { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Sanitize-Rc10DiagnosticText([AllowEmptyString()][string]$Text = '', [int]$MaxLen = 1500) {
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  $t = $Text -replace 'PGPASSWORD=[^\s;''"]+', 'PGPASSWORD=***'
  $t = $t -replace '(password|secret|token)\s*[:=]\s*[^\s,;]+', '$1=***'
  $t = $t.Trim()
  if ($t.Length -gt $MaxLen) {
    return $t.Substring(0, $MaxLen) + '...(truncated)'
  }
  return $t
}

function Resolve-Rc10SshExecutable {
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockExe = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SSH_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockExe)) {
      if (-not (Test-Path -LiteralPath $mockExe -PathType Leaf)) {
        Stop-Rc10R1 10 "SL10_RC10_TEST_SSH_EXE does not exist: $mockExe"
      }
      return (Resolve-Path -LiteralPath $mockExe).Path
    }
  }
  $sysRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
  if (-not [string]::IsNullOrWhiteSpace($sysRoot)) {
    $winOpenSsh = Join-Path $sysRoot 'System32\OpenSSH\ssh.exe'
    if (Test-Path -LiteralPath $winOpenSsh -PathType Leaf) {
      return $winOpenSsh
    }
  }
  $cmds = @(Get-Command 'ssh.exe' -All -ErrorAction SilentlyContinue)
  foreach ($c in $cmds) {
    if ($c.Source -and ($c.Source -notmatch '\\Git\\(usr\\bin|bin)\\ssh\.exe$')) {
      return $c.Source
    }
  }
  if ($cmds.Count -gt 0 -and $cmds[0].Source) { return $cmds[0].Source }
  Stop-Rc10R1 10 'Native Windows OpenSSH ssh.exe not found (expected System32\OpenSSH\ssh.exe).'
}

function Resolve-Rc10SshKeygenExecutable {
  $sysRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
  if (-not [string]::IsNullOrWhiteSpace($sysRoot)) {
    $winKg = Join-Path $sysRoot 'System32\OpenSSH\ssh-keygen.exe'
    if (Test-Path -LiteralPath $winKg -PathType Leaf) {
      return $winKg
    }
  }
  $cmd = Get-Command 'ssh-keygen.exe' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  Stop-Rc10R1 10 'OpenSSH ssh-keygen.exe not found for strict known_hosts check.'
}

function Test-Rc10IsPipeOrDisposedException([Exception]$Ex) {
  $cur = $Ex
  while ($null -ne $cur) {
    if ($cur -is [System.IO.IOException] -or $cur -is [System.ObjectDisposedException]) {
      return $true
    }
    if ($cur -is [System.AggregateException]) {
      foreach ($inner in $cur.InnerExceptions) {
        if (Test-Rc10IsPipeOrDisposedException $inner) { return $true }
      }
    }
    $cur = $cur.InnerException
  }
  return $false
}

function Stop-Rc10ProcessTree([System.Diagnostics.Process]$Proc) {
  if ($null -eq $Proc) { return }
  try {
    if (-not $Proc.HasExited) {
      $pidNum = [int]$Proc.Id
      $tk = Get-Command 'taskkill.exe' -ErrorAction SilentlyContinue
      if ($tk -and $pidNum -gt 0) {
        $tkPsi = New-Object System.Diagnostics.ProcessStartInfo
        $tkPsi.FileName = $tk.Source
        $tkPsi.Arguments = "/PID $pidNum /T /F"
        $tkPsi.UseShellExecute = $false
        $tkPsi.CreateNoWindow = $true
        $tkPsi.RedirectStandardOutput = $true
        $tkPsi.RedirectStandardError = $true
        $tkProc = [System.Diagnostics.Process]::Start($tkPsi)
        if ($null -ne $tkProc) {
          [void]$tkProc.WaitForExit(3000)
          $tkProc.Dispose()
        }
      }
    }
  } catch {}
  try {
    if (-not $Proc.HasExited) { $Proc.Kill() }
  } catch {}
  try { [void]$Proc.WaitForExit(3000) } catch {}
}

function Invoke-Rc10ProcessCapture {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$ArgumentList = @(),
    [hashtable]$EnvOverrides = @{},
    [string]$StdinText = '',
    [int]$TimeoutMs = 120000,
    [switch]$DisableStdinRedirect,
    [switch]$StreamToConsole,
    [switch]$StreamStderrToConsole,
    [switch]$CreateNoWindow
  )
  if ($TimeoutMs -lt 500) { $TimeoutMs = 500 }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = ((@($ArgumentList) | ForEach-Object { Format-Rc10WinArg ([string]$_) }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = (-not [bool]$DisableStdinRedirect)
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $psi.CreateNoWindow = [bool]$CreateNoWindow

  foreach ($k in $EnvOverrides.Keys) {
    $psi.EnvironmentVariables[$k] = [string]$EnvOverrides[$k]
  }

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  $outMs = New-Object System.IO.MemoryStream
  $errMs = New-Object System.IO.MemoryStream
  $timedOut = $false
  $stdinBrokenPipe = $false
  $transportError = ''
  $sw = [System.Diagnostics.Stopwatch]::StartNew()

  try {
    [void]$proc.Start()

    $outBuf = New-Object byte[] 4096
    $errBuf = New-Object byte[] 4096
    $pumpState = @{
      OutTask        = $proc.StandardOutput.BaseStream.ReadAsync($outBuf, 0, $outBuf.Length)
      ErrTask        = $proc.StandardError.BaseStream.ReadAsync($errBuf, 0, $errBuf.Length)
      OutEof         = $false
      ErrEof         = $false
      TransportError = ''
    }

    $drainReaders = {
      param($ps, [bool]$FlushStdout, [bool]$FlushStderr)
      if (-not $ps.OutEof -and $ps.OutTask.IsCompleted) {
        if ($ps.OutTask.IsFaulted) {
          $ps.OutEof = $true
          if ([string]::IsNullOrEmpty($ps.TransportError) -and $null -ne $ps.OutTask.Exception) {
            $ps.TransportError = 'STDOUT_READ_FAULT:' + $ps.OutTask.Exception.GetBaseException().Message
          }
        } else {
          $nOut = [int]$ps.OutTask.GetAwaiter().GetResult()
          if ($nOut -le 0) {
            $ps.OutEof = $true
          } else {
            $outMs.Write($outBuf, 0, $nOut)
            if ($FlushStdout) {
              $chunkOut = $script:Rc10Utf8NoBom.GetString($outBuf, 0, $nOut)
              [Console]::Write($chunkOut)
            }
            $ps.OutTask = $proc.StandardOutput.BaseStream.ReadAsync($outBuf, 0, $outBuf.Length)
          }
        }
      }
      if (-not $ps.ErrEof -and $ps.ErrTask.IsCompleted) {
        if ($ps.ErrTask.IsFaulted) {
          $ps.ErrEof = $true
          if ([string]::IsNullOrEmpty($ps.TransportError) -and $null -ne $ps.ErrTask.Exception) {
            $ps.TransportError = 'STDERR_READ_FAULT:' + $ps.ErrTask.Exception.GetBaseException().Message
          }
        } else {
          $nErr = [int]$ps.ErrTask.GetAwaiter().GetResult()
          if ($nErr -le 0) {
            $ps.ErrEof = $true
          } else {
            $errMs.Write($errBuf, 0, $nErr)
            if ($FlushStderr) {
              $chunkErr = $script:Rc10Utf8NoBom.GetString($errBuf, 0, $nErr)
              [Console]::Error.Write($chunkErr)
            }
            $ps.ErrTask = $proc.StandardError.BaseStream.ReadAsync($errBuf, 0, $errBuf.Length)
          }
        }
      }
    }

    $flushStdout = [bool]$StreamToConsole
    $flushStderr = [bool]$StreamToConsole -or [bool]$StreamStderrToConsole

    if ($psi.RedirectStandardInput) {
      try {
        if (-not [string]::IsNullOrEmpty($StdinText)) {
          $inBytes = $script:Rc10Utf8NoBom.GetBytes($StdinText)
          $offset = 0
          $chunkSize = 4096
          while ($offset -lt $inBytes.Length) {
            if ($sw.ElapsedMilliseconds -ge $TimeoutMs) {
              $timedOut = $true
              break
            }
            $take = [Math]::Min($chunkSize, $inBytes.Length - $offset)
            $wTask = $proc.StandardInput.BaseStream.WriteAsync($inBytes, $offset, $take)
            while (-not $wTask.IsCompleted) {
              & $drainReaders $pumpState $flushStdout $flushStderr
              if ($sw.ElapsedMilliseconds -ge $TimeoutMs) {
                $timedOut = $true
                break
              }
              [void]$wTask.Wait(20)
            }
            if ($timedOut) { break }
            [void]$wTask.GetAwaiter().GetResult()
            $offset += $take
          }
          if (-not $timedOut -and -not $stdinBrokenPipe) {
            $fTask = $proc.StandardInput.BaseStream.FlushAsync()
            while (-not $fTask.IsCompleted) {
              & $drainReaders $pumpState $flushStdout $flushStderr
              if ($sw.ElapsedMilliseconds -ge $TimeoutMs) { $timedOut = $true; break }
              [void]$fTask.Wait(20)
            }
            if (-not $timedOut) { [void]$fTask.GetAwaiter().GetResult() }
          }
        }
      } catch {
        $ex = $_.Exception
        if (Test-Rc10IsPipeOrDisposedException $ex) {
          $stdinBrokenPipe = $true
        } elseif ([string]::IsNullOrEmpty($pumpState.TransportError)) {
          $pumpState.TransportError = 'STDIN_WRITE_ERROR:' + $ex.GetBaseException().Message
        }
      } finally {
        try { $proc.StandardInput.Close() } catch {
          if (Test-Rc10IsPipeOrDisposedException $_.Exception) {
            $stdinBrokenPipe = $true
          }
        }
      }
    }

    $exitDrainDeadlineMs = -1
    while ($true) {
      & $drainReaders $pumpState $flushStdout $flushStderr
      $hasExited = $false
      try { $hasExited = $proc.HasExited } catch { $hasExited = $false }

      if ($hasExited -and $pumpState.OutEof -and $pumpState.ErrEof) {
        break
      }
      if ($hasExited -and $exitDrainDeadlineMs -lt 0) {
        $exitDrainDeadlineMs = [int]$sw.ElapsedMilliseconds + 2000
      }
      if ($hasExited -and [int]$sw.ElapsedMilliseconds -ge $exitDrainDeadlineMs) {
        break
      }
      if (-not $hasExited -and [int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
        $timedOut = $true
        Stop-Rc10ProcessTree $proc
        $drainStopDeadline = [int]$sw.ElapsedMilliseconds + 1500
        while ((-not $pumpState.OutEof -or -not $pumpState.ErrEof) -and [int]$sw.ElapsedMilliseconds -lt $drainStopDeadline) {
          & $drainReaders $pumpState $flushStdout $flushStderr
          Start-Sleep -Milliseconds 15
        }
        break
      }

      $waitList = New-Object System.Collections.Generic.List[System.Threading.Tasks.Task]
      if (-not $pumpState.OutEof) { $waitList.Add($pumpState.OutTask) }
      if (-not $pumpState.ErrEof) { $waitList.Add($pumpState.ErrTask) }
      if ($waitList.Count -gt 0) {
        try {
          [void][System.Threading.Tasks.Task]::WaitAny($waitList.ToArray(), 25)
        } catch {}
      } else {
        Start-Sleep -Milliseconds 15
      }
    }

    & $drainReaders $pumpState $flushStdout $flushStderr
    $transportError = [string]$pumpState.TransportError

    $outStr = $script:Rc10Utf8NoBom.GetString($outMs.ToArray())
    $errStr = $script:Rc10Utf8NoBom.GetString($errMs.ToArray())
    if ($stdinBrokenPipe -and [string]::IsNullOrEmpty($transportError)) {
      $transportError = 'STDIN_PIPE_ENDED_BY_PEER'
    }
    $code = 1
    if ($timedOut) {
      $code = 124
    } else {
      try {
        if ($proc.HasExited) { $code = [int]$proc.ExitCode }
      } catch {
        $code = 1
      }
    }
    return @{
      ExitCode          = $code
      TimedOut          = $timedOut
      StdinBrokenPipe   = $stdinBrokenPipe
      TransportError    = $transportError
      Stdout            = $outStr
      Stderr            = $errStr
      DiagnosticSummary = "exit=$code;timedOut=$timedOut;stdinBrokenPipe=$stdinBrokenPipe;stdoutBytes=$($outMs.Length);stderrBytes=$($errMs.Length)"
    }
  } finally {
    $sw.Stop()
    $outMs.Dispose()
    $errMs.Dispose()
    $proc.Dispose()
  }
}

function Assert-Rc10KnownHostStrict {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22
  )
  if ($SshTarget -notmatch '^([A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+)$') {
    Stop-Rc10R1 21 "Unsafe SSH target syntax: $SshTarget"
  }
  $hostPart = $Matches[2]
  $knownHostKey = if ($SshPort -eq 22) { $hostPart } else { "[${hostPart}]:${SshPort}" }
  $sshKeygenExe = Resolve-Rc10SshKeygenExecutable

  $homeDir = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE } else { $env:HOME }
  $khFile = Join-Path $homeDir '.ssh\known_hosts'
  if (-not (Test-Path -LiteralPath $khFile -PathType Leaf)) {
    Stop-Rc10R1 21 "Strict known_hosts file missing: $khFile"
  }
  $res = Invoke-Rc10ProcessCapture -FilePath $sshKeygenExe -ArgumentList @('-F', $knownHostKey, '-f', $khFile) -TimeoutMs 10000 -CreateNoWindow
  $fps = @(@($res.Stdout -split "`r?`n") | Where-Object { $_ -and -not $_.StartsWith('#') })
  if ($res.ExitCode -ne 0 -or $fps.Count -eq 0) {
    Stop-Rc10R1 21 "Host key for $knownHostKey not found in known_hosts (StrictHostKeyChecking=yes)."
  }
  return @{ mode = 'OPENSSH_STRICT'; hostKey = $knownHostKey; entries = $fps.Count }
}

function Assert-Rc10InteractiveTtyAvailable {
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_MISSING_TTY') -eq '1') {
      Stop-Rc10R1 21 'Interactive operator TTY is required for privileged host SSH/sudo actions (no redirected stdin or BatchMode sudo).'
    }
    return
  }
  if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) {
    Stop-Rc10R1 21 'Interactive operator TTY is required for privileged host SSH/sudo actions (no redirected stdin or BatchMode sudo).'
  }
}

function ConvertTo-Rc10CompactShell([string]$RawText, [string]$StopMarker = '', [string]$AppendAfter = '') {
  $lines = $RawText -split "`r?`n"
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($ln in $lines) {
    if (-not [string]::IsNullOrEmpty($StopMarker) -and $ln.StartsWith($StopMarker)) { break }
    $t = $ln.Trim()
    if ($t -eq '' -or ($t.StartsWith('#') -and -not $t.StartsWith('#!/'))) { continue }
    $list.Add($t)
  }
  $joined = ($list -join "`n") + "`n"
  if (-not [string]::IsNullOrEmpty($AppendAfter)) { $joined += $AppendAfter }
  return $joined
}

function Get-Rc10EmbeddedPreflightB64([string]$RepoRoot) {
  $contPath = Join-Path $RepoRoot 'scripts\ci\sl10-rc11-r1-continuity-lib.sh'
  $safePath = Join-Path $RepoRoot 'scripts\ci\sl10-rc11-r1-safety-lib.sh'
  $drvPath = Join-Path $RepoRoot 'scripts\ops\school-local\sl10\sl10-rc11-r1-host-driver.sh'
  foreach ($p in @($contPath, $safePath, $drvPath)) {
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { Stop-Rc10R1 19 "Missing embedded preflight source: $p" }
  }
  $cTxt = ConvertTo-Rc10CompactShell ([IO.File]::ReadAllText($contPath, $script:Rc10Utf8NoBom)) ''
  $sTxt = ConvertTo-Rc10CompactShell ([IO.File]::ReadAllText($safePath, $script:Rc10Utf8NoBom)) '# RC11_R1_PREFLIGHT_STOP_HERE' "fi`n"
  $dTxt = ConvertTo-Rc10CompactShell ([IO.File]::ReadAllText($drvPath, $script:Rc10Utf8NoBom)) '# RC11_R1_PREFLIGHT_STOP_HERE'
  $combined = "R10_EMBEDDED_LIBS=1`nset -u`nexport LC_ALL=C`n" + $cTxt + $sTxt + $dTxt + "`ncmd_preflight `"`$@`"`nexit `$?`n"
  $rawBytes = $script:Rc10Utf8NoBom.GetBytes($combined)
  $ms = New-Object System.IO.MemoryStream
  $gz = New-Object System.IO.Compression.GzipStream($ms, [System.IO.Compression.CompressionLevel]::Optimal, $true)
  $gz.Write($rawBytes, 0, $rawBytes.Length)
  $gz.Close()
  $b64 = [Convert]::ToBase64String($ms.ToArray())
  $ms.Dispose()
  if ($b64.Length -gt $script:Rc10MaxEmbeddedPreflightB64) {
    Stop-Rc10R1 13 "Embedded preflight payload exceeds $($script:Rc10MaxEmbeddedPreflightB64) char bound ($($b64.Length))."
  }
  return $b64
}

function Resolve-Rc10LocalBash {
  foreach ($c in @('C:\Program Files\Git\bin\bash.exe', 'C:\Program Files\Git\usr\bin\bash.exe')) {
    if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
  }
  $cmd = Get-Command bash -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  Stop-Rc10R1 10 'Git Bash (bash.exe) not found for local transport test.'
}

function Get-Rc10TestPassthroughEnv {
  $h = @{ LC_ALL = 'C'; MSYS = 'winsymlinks:native' }
  $homePosix = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
  if (-not [string]::IsNullOrWhiteSpace($homePosix)) { $h['HOME'] = $homePosix }
  foreach ($k in @(
    'SL10_RC11_R1_ROOT_OVERRIDE', 'SL10_RC11_R1_TEST_ROOT_ALLOWED', 'SL10_RC11_R1_TEST_ROOT_PREFIX',
    'SL10_RC11_R1_ALLOW_SYNTHETIC_WINDOW_FIXTURE', 'SL10_RC11_R1_TEST_PG_CGROUP_FILE',
    'SL10_RC11_R1_TEST_PROBE_EXEC_CMD', 'SL10_RC11_R1_TEST_LOCAL_NO_SYSTEMD',
    'SL10_RC11_R1_TEST_WATCHDOG_SEC_OVERRIDE', 'SL10_RC11_R1_WATCHDOG_SEC_OVERRIDE',
    'SL10_RC11_R1_WATCHDOG_STALE_SEC', 'SL10_RC11_R1_REQUIRE_CGROUP_CHECK',
    'SL10_RC11_R1_TEST_DRIVER_MAX_SEC_OVERRIDE',
    'SL10_RC11_R1_LOAD_AUTHORIZED', 'SL10_RC11_R1_OWNER_STRESS_APPROVED',
    'SL10_SYSTEMCTL_BIN', 'SL10_PSQL_BIN', 'SL10_PROD_HOST_OVERRIDE',
    'SL10_STG_HOST_OVERRIDE', 'SL10_STG_AUTH_OVERRIDE', 'SL10_STG_TCP_HOST_OVERRIDE',
    'SL10_SAFETY_MAX_STALE_SEC', 'SL10_RC10_TEST_SFTP_EXE', 'SL10_RC10_TEST_SFTP_SERVER_EXE', 'SL10_RC10_TEST_SCP_EXE',
    'SL10_RC11_R1_TEST_FAIL_RUNNER_COPY', 'SL10_RC11_R1_TEST_FAIL_RUNNER_CHMOD', 'SL10_RC11_R1_TEST_FAIL_AFTER_RUNNER_SWAP',
    'SL10_RC11_R1_TEST_PROD_CONT_HOOK', 'SL10_RC11_R1_TEST_STAT_FILE', 'SL10_RC11_R1_TEST_SUDO_STAT_FILE',
    'SL10_RC11_R1_TEST_UID', 'SL10_RC11_R1_TEST_SUDO_MODE',
    'SL10_SUDO_BIN', 'SL10_RC10_TEST_SKIP_PIN_ARG'
  )) {
    $v = [Environment]::GetEnvironmentVariable($k)
    if ($null -ne $v -and $v -ne '') { $h[$k] = $v }
  }
  return $h
}

function Invoke-Rc10DataChannelSsh {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$RemoteCommand,
    [string]$StdinText = '',
    [int]$TimeoutMs = 120000
  )
  $sshArgs = @('-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'NumberOfPasswordPrompts=3', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-p', "$SshPort", $SshTarget, $RemoteCommand)
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockSsh = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SSH_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSsh)) {
      $sshExe = Resolve-Rc10SshExecutable
      return Invoke-Rc10ProcessCapture -FilePath $sshExe -ArgumentList $sshArgs -EnvOverrides (Get-Rc10TestPassthroughEnv) -StdinText $StdinText -TimeoutMs $TimeoutMs
    }
    $bash = Resolve-Rc10LocalBash
    $homePosix = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
    if ([string]::IsNullOrWhiteSpace($homePosix)) { Stop-Rc10R1 2 'SL10_RC11_R1_TEST_REMOTE_HOME required in local transport test mode.' }
    $envMap = Get-Rc10TestPassthroughEnv
    return Invoke-Rc10ProcessCapture -FilePath $bash -ArgumentList @('--noprofile', '--norc', '-c', $RemoteCommand) -EnvOverrides $envMap -StdinText $StdinText -TimeoutMs $TimeoutMs
  }
  $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
  $sshExeReal = Resolve-Rc10SshExecutable
  return Invoke-Rc10ProcessCapture -FilePath $sshExeReal -ArgumentList $sshArgs -StdinText $StdinText -TimeoutMs $TimeoutMs -StreamStderrToConsole
}

function Invoke-Rc10InteractivePtySsh {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$RemoteCommand,
    [int]$TimeoutMs = 300000,
    [switch]$StreamToConsole
  )
  $sshArgs = @('-tt', '-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'NumberOfPasswordPrompts=3', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-p', "$SshPort", $SshTarget, $RemoteCommand)
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_MISSING_TTY') -eq '1') {
      Stop-Rc10R1 21 'Interactive operator TTY missing for foreground privileged step.'
    }
    $mockSsh = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SSH_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSsh)) {
      $sshExe = Resolve-Rc10SshExecutable
      return Invoke-Rc10ProcessCapture -FilePath $sshExe -ArgumentList $sshArgs -EnvOverrides (Get-Rc10TestPassthroughEnv) -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamToConsole:$StreamToConsole
    }
    $bash = Resolve-Rc10LocalBash
    $homePosix = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
    if ([string]::IsNullOrWhiteSpace($homePosix)) { Stop-Rc10R1 2 'SL10_RC11_R1_TEST_REMOTE_HOME required in local transport test mode.' }
    $envMap = Get-Rc10TestPassthroughEnv
    $envMap['SSH_TTY'] = '/dev/pts/0'
    return Invoke-Rc10ProcessCapture -FilePath $bash -ArgumentList @('--noprofile', '--norc', '-c', $RemoteCommand) -EnvOverrides $envMap -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamToConsole:$StreamToConsole
  }
  $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
  Assert-Rc10InteractiveTtyAvailable
  $sshExeReal = Resolve-Rc10SshExecutable
  return Invoke-Rc10ProcessCapture -FilePath $sshExeReal -ArgumentList $sshArgs -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamToConsole:$StreamToConsole
}

function Invoke-Rc10InteractiveForegroundSsh {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$RemoteCommand,
    [int]$TimeoutMs = 300000
  )
  return Invoke-Rc10InteractivePtySsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $RemoteCommand -TimeoutMs $TimeoutMs -StreamToConsole
}

function Extract-Rc10FramedOutput {
  param(
    [AllowEmptyString()][string]$RawText = '',
    [Parameter(Mandatory = $true)][string]$BeginMarker,
    [Parameter(Mandatory = $true)][string]$EndMarker
  )
  $lines = @($RawText -split "`r?`n")
  $capturing = $false
  $foundBegin = $false
  $foundEnd = $false
  $captured = New-Object System.Collections.Generic.List[string]
  foreach ($ln in $lines) {
    $clean = $ln.TrimEnd("`r", "`n")
    if (-not $capturing) {
      if ($clean.Trim() -eq $BeginMarker) {
        $capturing = $true
        $foundBegin = $true
      }
      continue
    }
    if ($clean.Trim() -eq $EndMarker -or $clean.Trim().StartsWith("${EndMarker}|")) {
      $foundEnd = $true
      break
    }
    $captured.Add($clean)
  }
  return @{
    FoundBegin  = $foundBegin
    FoundEnd    = $foundEnd
    FramedLines = @($captured)
    FramedText  = ($captured -join "`n")
  }
}

function Get-Rc10RunTimeoutBudget {
  param(
    [string]$Profile = 'Ramp100',
    [int]$EnduranceSec = 180,
    [switch]$SmokeOnly,
    [int]$SetupReserveSec = -1,
    [int]$DrainReserveSec = -1,
    [int]$SafetyMarginSec = -1
  )
  $effWorkloadSec = $EnduranceSec
  if ($Profile -eq 'Endurance7200s' -and -not $SmokeOnly -and $effWorkloadSec -le 0) {
    $effWorkloadSec = 7200
  }
  if ($effWorkloadSec -lt 1) { $effWorkloadSec = 1 }
  $isSmokeWindow = [bool]$SmokeOnly -and ($effWorkloadSec -lt 60)
  $setupR = if ($SetupReserveSec -ge 0) { $SetupReserveSec } elseif ($isSmokeWindow) { 60 } else { 300 }
  $drainR = if ($DrainReserveSec -ge 0) { $DrainReserveSec } elseif ($isSmokeWindow) { 60 } else { 600 }
  $marginR = if ($SafetyMarginSec -ge 0) { $SafetyMarginSec } elseif ($isSmokeWindow) { 60 } else { 360 }
  $driverHr = if ($isSmokeWindow) { 60 } else { 120 }
  $sshHr = if ($isSmokeWindow) { 120 } else { 180 }

  [int]$workerMaxSec = $effWorkloadSec + $setupR + $drainR + $marginR
  [int]$driverMaxSec = $workerMaxSec + $driverHr
  [int]$psSshTimeoutSec = $driverMaxSec + $sshHr
  [int]$psSshTimeoutMs = $psSshTimeoutSec * 1000
  [int]$safetyMaxStaleSec = 180
  $staleEnv = [Environment]::GetEnvironmentVariable('SL10_SAFETY_MAX_STALE_SEC')
  $parsedStale = 0
  if (-not [string]::IsNullOrWhiteSpace($staleEnv) -and [int]::TryParse($staleEnv, [ref]$parsedStale) -and $parsedStale -ge 60) {
    $safetyMaxStaleSec = $parsedStale
  }
  return @{
    profile           = $Profile
    workloadSec       = $effWorkloadSec
    smokeOnly         = [bool]$SmokeOnly
    setupReserveSec   = $setupR
    drainReserveSec   = $drainR
    safetyMarginSec   = $marginR
    workerMaxSec      = $workerMaxSec
    driverMaxSec      = $driverMaxSec
    psSshTimeoutSec   = $psSshTimeoutSec
    psSshTimeoutMs    = $psSshTimeoutMs
    safetyMaxStaleSec = $safetyMaxStaleSec
  }
}

function Copy-Rc10LocalFileToRemote {
  param(
    [Parameter(Mandatory = $true)][string]$LocalPath,
    [Parameter(Mandatory = $true)][string]$RemotePath,
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [string]$Mode = '0640'
  )
  if (-not (Test-Path -LiteralPath $LocalPath -PathType Leaf)) {
    Stop-Rc10R1 14 "Local file missing for upload: $LocalPath"
  }
  $bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $LocalPath).Path)
  $b64 = [Convert]::ToBase64String($bytes)
  $qRemote = ConvertTo-Rc10PosixQuote $RemotePath
  $qMode = ConvertTo-Rc10PosixQuote $Mode
  $cmd = "set -e; umask 077; base64 -d > $qRemote; chmod $qMode $qRemote 2>/dev/null || true"
  $res = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $cmd -StdinText ($b64 + "`n") -TimeoutMs 180000
  if ($res.ExitCode -ne 0) {
    Stop-Rc10R1 35 "Remote file upload failed for ${RemotePath} (exit=$($res.ExitCode), brokenPipe=$($res.StdinBrokenPipe)): $($res.Stderr)"
  }
}

function Assert-Rc10PinsValid([string]$RepoRoot) {
  $pinsJs = Join-Path $RepoRoot 'scripts\ops\school-local\sl10\sl10-rc11-r1-pins.mjs'
  if (-not (Test-Path -LiteralPath $pinsJs -PathType Leaf)) { Stop-Rc10R1 19 "Missing pins script: $pinsJs" }
  $res = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList @($pinsJs, '--verify-repo-all') -TimeoutMs 60000 -CreateNoWindow
  if ($res.ExitCode -ne 0) {
    Stop-Rc10R1 19 ("RC10/SL10-RC11-R1 repo pins verification failed: " + $res.Stdout + ' ' + $res.Stderr)
  }
  return $res.Stdout
}

function Parse-Rc10PreflightLines([string[]]$Lines) {
  $scalars = @{}
  $dupKeys = New-Object System.Collections.Generic.List[string]
  $rawLines = New-Object System.Collections.Generic.List[string]
  foreach ($ln in $Lines) {
    $t = $ln.TrimEnd("`r", "`n")
    if ($t -eq '') { continue }
    $rawLines.Add($t)
    $idx = $t.IndexOf('|')
    if ($idx -gt 0) {
      $k = $t.Substring(0, $idx)
      $v = $t.Substring($idx + 1)
      if ($script:Rc10ScalarKeys -contains $k) {
        if ($scalars.ContainsKey($k)) {
          $dupKeys.Add($k)
        } else {
          $scalars[$k] = $v
        }
      }
    }
  }
  $missing = New-Object System.Collections.Generic.List[string]
  foreach ($req in $script:Rc10ScalarKeys) {
    if (-not $scalars.ContainsKey($req)) { $missing.Add($req) }
  }
  return @{
    scalars             = $scalars
    duplicateScalarKeys = @($dupKeys)
    missingStates       = @($missing)
    hasValidSchema      = ($dupKeys.Count -eq 0 -and $missing.Count -eq 0)
    rawLines            = @($rawLines)
  }
}

function Invoke-Rc10TypedPreflightEval {
  param(
    [Parameter(Mandatory = $true)][string]$RepoRoot,
    [AllowEmptyString()][string]$RawStdout = '',
    [Parameter(Mandatory = $true)][string]$Mode
  )
  $contractJs = Join-Path $RepoRoot 'scripts\ci\sl10-rc11-r1-continuity-contract.mjs'
  $res = Invoke-Rc10ProcessCapture -FilePath 'node' -ArgumentList @($contractJs, '--evaluate-preflight', $Mode) -StdinText $RawStdout -TimeoutMs 30000 -CreateNoWindow
  $parsed = $null
  if (-not [string]::IsNullOrWhiteSpace($res.Stdout)) {
    try { $parsed = ($res.Stdout | ConvertFrom-Json) } catch { $parsed = $null }
  }
  return @{
    ExitCode = $res.ExitCode
    Parsed   = $parsed
    Stdout   = $res.Stdout
    Stderr   = $res.Stderr
  }
}

function Write-Rc10TextReport {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$Content,
    [switch]$NoExplorer
  )
  [IO.File]::WriteAllText($FilePath, $Content, $script:Rc10Utf8NoBom)
  $noExpEnv = [Environment]::GetEnvironmentVariable('SL10_TEST_NO_EXPLORER') -eq '1'
  if (-not $NoExplorer -and -not $noExpEnv) {
    try { Start-Process -FilePath 'explorer.exe' -ArgumentList ("/select,`"$FilePath`"") | Out-Null } catch {}
  }
}

function Resolve-Rc10SftpExecutable {
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockSftp = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SFTP_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSftp)) {
      if (-not (Test-Path -LiteralPath $mockSftp -PathType Leaf)) {
        Stop-Rc10R1 10 "SL10_RC10_TEST_SFTP_EXE does not exist: $mockSftp"
      }
      return (Resolve-Path -LiteralPath $mockSftp).Path
    }
  }
  $sysRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
  if (-not [string]::IsNullOrWhiteSpace($sysRoot)) {
    $winSftp = Join-Path $sysRoot 'System32\OpenSSH\sftp.exe'
    if (Test-Path -LiteralPath $winSftp -PathType Leaf) {
      return $winSftp
    }
  }
  $cmds = @(Get-Command 'sftp.exe' -All -ErrorAction SilentlyContinue)
  foreach ($c in $cmds) {
    if ($c.Source -and ($c.Source -notmatch '\\Git\\(usr\\bin|bin)\\sftp\.exe$')) {
      return $c.Source
    }
  }
  return ''
}

function Get-Rc10TransportFailureClass {
  param(
    [AllowEmptyString()][string]$Stderr = '',
    [AllowEmptyString()][string]$Stdout = '',
    [int]$ExitCode = 1,
    [bool]$TimedOut = $false
  )
  $combined = ($Stderr + "`n" + $Stdout)
  if ($combined -match '(?i)Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key in') {
    return 'HOSTKEY_FAILED'
  }
  if ($combined -match '(?i)Permission denied|Authentication failed|Too many authentication failures|No more authentication methods') {
    return 'AUTH_FAILED'
  }
  if ($combined -match '(?i)subsystem request failed|Cannot initialize SFTP|sftp-server.*not found|request for subsystem.*sftp') {
    return 'SFTP_SUBSYSTEM_UNAVAILABLE'
  }
  if ($TimedOut -or $combined -match '(?i)timed out|Operation timed out') {
    return 'TIMEOUT'
  }
  if ($combined -match '(?i)Connection reset|Broken pipe|Connection closed|Write failed|unexpected EOF') {
    return 'CONNECTION_RESET'
  }
  return 'TRANSPORT_ERROR'
}

function Invoke-Rc10SftpBatch {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$BatchFilePath,
    [int]$TimeoutMs = 300000,
    [int]$BufferBytes = 16384,
    [int]$MaxRequests = 4,
    [int]$BandwidthKbps = 0,
    [switch]$StreamStderrToConsole
  )
  if (-not (Test-Path -LiteralPath $BatchFilePath -PathType Leaf)) {
    Stop-Rc10R1 14 "SFTP batch file missing: $BatchFilePath"
  }
  $sftpArgs = New-Object System.Collections.Generic.List[string]
  # BatchMode=no MUST precede -b so OpenSSH first-match-wins keeps interactive auth ahead of -b batchmode yes.
  $sftpArgs.Add('-o'); $sftpArgs.Add('BatchMode=no')
  $sftpArgs.Add('-o'); $sftpArgs.Add('StrictHostKeyChecking=yes')
  $sftpArgs.Add('-o'); $sftpArgs.Add('NumberOfPasswordPrompts=3')
  $sftpArgs.Add('-o'); $sftpArgs.Add('ConnectTimeout=15')
  $sftpArgs.Add('-o'); $sftpArgs.Add('ServerAliveInterval=15')
  $sftpArgs.Add('-o'); $sftpArgs.Add('ServerAliveCountMax=3')
  $sftpArgs.Add('-o'); $sftpArgs.Add('TCPKeepAlive=yes')
  $sftpArgs.Add('-o'); $sftpArgs.Add('Compression=no')
  $sftpArgs.Add('-P'); $sftpArgs.Add("$SshPort")
  $sftpArgs.Add('-B'); $sftpArgs.Add("$BufferBytes")
  $sftpArgs.Add('-R'); $sftpArgs.Add("$MaxRequests")
  if ($BandwidthKbps -gt 0) {
    $sftpArgs.Add('-l'); $sftpArgs.Add("$BandwidthKbps")
  }
  $sftpArgs.Add('-b'); $sftpArgs.Add($BatchFilePath)
  $sftpArgs.Add($SshTarget)

  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockSftp = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SFTP_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSftp)) {
      $resolvedMock = Resolve-Rc10SftpExecutable
      $cap = Invoke-Rc10ProcessCapture -FilePath $resolvedMock -ArgumentList @($sftpArgs) -EnvOverrides (Get-Rc10TestPassthroughEnv) -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamStderrToConsole:$StreamStderrToConsole
      $cap['Available'] = $true
      return $cap
    }
    $sftpSrv = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SFTP_SERVER_EXE')
    if (-not [string]::IsNullOrWhiteSpace($sftpSrv)) {
      $realSftp = Resolve-Rc10SftpExecutable
      if ([string]::IsNullOrWhiteSpace($realSftp)) {
        return @{ Available = $false; ExitCode = 10; TimedOut = $false; StdinBrokenPipe = $false; TransportError = 'SFTP_BINARY_MISSING'; Stdout = ''; Stderr = ''; DiagnosticSummary = 'sftp_binary_missing' }
      }
      $localArgs = @('-D', $sftpSrv, '-B', "$BufferBytes", '-R', "$MaxRequests", '-b', $BatchFilePath)
      $envMap = Get-Rc10TestPassthroughEnv
      $envMap['PATH'] = 'C:\Program Files\Git\usr\bin;' + $env:PATH
      $cap = Invoke-Rc10ProcessCapture -FilePath $realSftp -ArgumentList $localArgs -EnvOverrides $envMap -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamStderrToConsole:$StreamStderrToConsole
      $cap['Available'] = $true
      return $cap
    }
    return @{ Available = $false; ExitCode = 127; TimedOut = $false; StdinBrokenPipe = $false; TransportError = 'LOCAL_TEST_NO_SFTP_MOCK'; Stdout = ''; Stderr = ''; DiagnosticSummary = 'sftp_not_configured_in_local_test' }
  }

  $sftpExe = Resolve-Rc10SftpExecutable
  if ([string]::IsNullOrWhiteSpace($sftpExe)) {
    return @{ Available = $false; ExitCode = 10; TimedOut = $false; StdinBrokenPipe = $false; TransportError = 'SFTP_BINARY_MISSING'; Stdout = ''; Stderr = ''; DiagnosticSummary = 'sftp_binary_missing' }
  }
  $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
  Assert-Rc10InteractiveTtyAvailable
  $capReal = Invoke-Rc10ProcessCapture -FilePath $sftpExe -ArgumentList @($sftpArgs) -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamStderrToConsole:$StreamStderrToConsole
  $capReal['Available'] = $true
  return $capReal
}

function Get-Rc10RemoteStageChunkStatus {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$RemoteStageName,
    [int]$TimeoutMs = 45000
  )
  $qName = ConvertTo-Rc10PosixQuote $RemoteStageName
  $probeLines = @(
    'set -u',
    "R_NAME=$qName",
    'R_HOME="$(readlink -f "${HOME:-/tmp}" 2>/dev/null || printf "%s" "${HOME:-/tmp}")"',
    'STAGE_DIR="${R_HOME}/${R_NAME}"',
    'if [ -L "$STAGE_DIR" ]; then printf "STAGE_STATUS|SYMLINK\n"; exit 15; fi',
    'if [ ! -e "$STAGE_DIR" ]; then printf "STAGE_STATUS|ABSENT\n"; exit 0; fi',
    'if [ ! -d "$STAGE_DIR" ]; then printf "STAGE_STATUS|NOT_DIR\n"; exit 15; fi',
    'chmod 700 "$STAGE_DIR" 2>/dev/null || true',
    'printf "STAGE_STATUS|EXISTS|%s\n" "$STAGE_DIR"',
    'for f in "$STAGE_DIR"/* "$STAGE_DIR"/.[!.]* "$STAGE_DIR"/..?*; do',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    '  b="$(basename "$f")"',
    '  if [ -L "$f" ]; then printf "STAGE_SYMLINK|%s\n" "$b"; continue; fi',
    '  case "$b" in',
    '    *.tmp|*.part) rm -f -- "$f" 2>/dev/null || true; printf "CLEANED_TMP|%s\n" "$b" ;;',
    '    bundle-manifest.json|bundle-chunks.tsv|chunk-[0-9][0-9][0-9].bin)',
    '      if [ -f "$f" ]; then',
    '        sz="$(wc -c < "$f" | tr -d "[:space:]")"',
    '        sh="$(sha256sum "$f" | awk ''{print tolower($1)}'') "',
    '        printf "HAVE_FILE|%s|%s|%s\n" "$b" "$sz" "$sh"',
    '      else',
    '        printf "EXTRA_ENTRY|%s\n" "$b"',
    '      fi ;;',
    '    *) printf "EXTRA_ENTRY|%s\n" "$b" ;;',
    '  esac',
    'done'
  )
  $cmd = $probeLines -join "`n"
  $res = Invoke-Rc10DataChannelSsh -SshTarget $SshTarget -SshPort $SshPort -RemoteCommand $cmd -StdinText '' -TimeoutMs $TimeoutMs
  $fClass = ''
  if ($res.ExitCode -ne 0 -or $res.TimedOut) {
    $fClass = Get-Rc10TransportFailureClass -Stderr $res.Stderr -Stdout $res.Stdout -ExitCode $res.ExitCode -TimedOut $res.TimedOut
  }
  $stageStatus = 'UNKNOWN'
  $haveFiles = @{}
  $symlinks = New-Object System.Collections.Generic.List[string]
  $extraEntries = New-Object System.Collections.Generic.List[string]
  foreach ($rawLn in @($res.Stdout -split "`r?`n")) {
    $ln = $rawLn.Trim()
    if ($ln -eq '') { continue }
    if ($ln -match '^STAGE_STATUS\|([A-Z_]+)') {
      $stageStatus = $Matches[1]
    } elseif ($ln -match '^HAVE_FILE\|([^|]+)\|([0-9]+)\|([0-9a-fA-F]{64})') {
      $haveFiles[$Matches[1]] = @{ bytes = [int64]$Matches[2]; sha256 = $Matches[3].ToLowerInvariant() }
    } elseif ($ln -match '^STAGE_SYMLINK\|(.+)$') {
      $symlinks.Add($Matches[1])
    } elseif ($ln -match '^EXTRA_ENTRY\|(.+)$') {
      $extraEntries.Add($Matches[1])
    }
  }
  return @{
    ExitCode          = $res.ExitCode
    TimedOut          = $res.TimedOut
    FailureClass      = $fClass
    StageStatus       = $stageStatus
    HaveFiles         = $haveFiles
    Symlinks          = @($symlinks)
    ExtraEntries      = @($extraEntries)
    Stdout            = $res.Stdout
    Stderr            = $res.Stderr
    DiagnosticSummary = $res.DiagnosticSummary
  }
}

function Invoke-Rc10ChunkedSshUpload {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$LocalStageDir,
    [Parameter(Mandatory = $true)][string]$RemoteStageName,
    [Parameter(Mandatory = $true)]$BundleMeta,
    [int]$TimeoutMs = 420000,
    [int]$ChunkDelayMs = 0
  )
  if ($TimeoutMs -lt 5000) { $TimeoutMs = 5000 }
  $qStage = ConvertTo-Rc10PosixQuote $RemoteStageName
  $recvLines = @(
    'set -u',
    'umask 077',
    "R_NAME=$qStage",
    'R_HOME="$(readlink -f "${HOME:-/tmp}" 2>/dev/null || printf "%s" "${HOME:-/tmp}")"',
    'STAGE_DIR="${R_HOME}/${R_NAME}"',
    'if [ -L "$STAGE_DIR" ]; then printf "CHUNK_RECV_ERR|SYMLINK_STAGE|%s\n" "$STAGE_DIR"; exit 15; fi',
    'mkdir -p "$STAGE_DIR" || { printf "CHUNK_RECV_ERR|MKDIR_FAILED\n"; exit 35; }',
    'chmod 700 "$STAGE_DIR" || { printf "CHUNK_RECV_ERR|CHMOD_FAILED\n"; exit 35; }',
    'CANON_STAGE="$(readlink -f "$STAGE_DIR" 2>/dev/null || printf "%s" "$STAGE_DIR")"',
    'if [ "$CANON_STAGE" != "${R_HOME}/${R_NAME}" ]; then printf "CHUNK_RECV_ERR|STAGE_ESCAPE\n"; exit 16; fi',
    'for f in "$STAGE_DIR"/* "$STAGE_DIR"/.[!.]* "$STAGE_DIR"/..?*; do',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    '  b="$(basename "$f")"',
    '  if [ -L "$f" ]; then printf "CHUNK_RECV_ERR|SYMLINK_ENTRY|%s\n" "$b"; exit 15; fi',
    '  case "$b" in',
    '    *.tmp|*.part) rm -f -- "$f" 2>/dev/null || true ;;',
    '    bundle-manifest.json|bundle-chunks.tsv|chunk-[0-9][0-9][0-9].bin)',
    '      [ -f "$f" ] || { printf "CHUNK_RECV_ERR|NON_FILE|%s\n" "$b"; exit 16; }',
    '      sz="$(wc -c < "$f" | tr -d "[:space:]")"',
    '      sh="$(sha256sum "$f" | awk ''{print tolower($1)}'')"',
    '      printf "HAVE_FILE|%s|%s|%s\n" "$b" "$sz" "$sh" ;;',
    '    *) printf "CHUNK_RECV_ERR|UNEXPECTED_ENTRY|%s\n" "$b"; exit 16 ;;',
    '  esac',
    'done',
    'printf "READY_FOR_CHUNKS\n"',
    'while IFS= read -r hdr; do',
    '  hdr="${hdr%$''\r''}"',
    '  case "$hdr" in',
    '    "") continue ;;',
    '    DONE) printf "UPLOAD_COMPLETE|%s\n" "$STAGE_DIR"; exit 0 ;;',
    '    "PUT|"*)',
    '      IFS="|" read -r _p fn eb es <<<"$hdr"',
    '      case "$fn" in',
    '        bundle-manifest.json|bundle-chunks.tsv|chunk-[0-9][0-9][0-9].bin) ;;',
    '        *) printf "CHUNK_RECV_ERR|BAD_FILENAME|%s\n" "$fn"; exit 16 ;;',
    '      esac',
    '      b64f="${STAGE_DIR}/${fn}.b64.tmp"; tmpf="${STAGE_DIR}/${fn}.tmp"',
    '      got_end=0',
    '      {',
    '        while IFS= read -r b6line; do',
    '          b6line="${b6line%$''\r''}"',
    '          if [ "$b6line" = "END_PUT" ]; then got_end=1; break; fi',
    '          printf "%s\n" "$b6line"',
    '        done',
    '      } > "$b64f"',
    '      if [ "$got_end" -ne 1 ]; then rm -f -- "$b64f" "$tmpf"; printf "CHUNK_ACK|%s|MISMATCH\n" "$fn"; exit 15; fi',
    '      base64 -d < "$b64f" > "$tmpf" 2>/dev/null || { rm -f -- "$b64f" "$tmpf"; printf "CHUNK_ACK|%s|MISMATCH\n" "$fn"; exit 15; }',
    '      rm -f -- "$b64f"',
    '      asz="$(wc -c < "$tmpf" | tr -d "[:space:]")"',
    '      ash="$(sha256sum "$tmpf" | awk ''{print tolower($1)}'')"',
    '      if [ "$asz" != "$eb" ] || [ "$ash" != "$es" ]; then rm -f -- "$tmpf"; printf "CHUNK_ACK|%s|MISMATCH\n" "$fn"; exit 15; fi',
    '      chmod 600 "$tmpf" && mv -f "$tmpf" "${STAGE_DIR}/${fn}" || { rm -f -- "$tmpf"; printf "CHUNK_ACK|%s|MISMATCH\n" "$fn"; exit 35; }',
    '      printf "CHUNK_ACK|%s|OK\n" "$fn" ;;',
    '    *) printf "CHUNK_RECV_ERR|BAD_CMD\n"; exit 16 ;;',
    '  esac',
    'done',
    'printf "CHUNK_RECV_ERR|EOF_WITHOUT_DONE\n"',
    'exit 35'
  )
  $recvCmd = $recvLines -join "`n"

  $sshArgs = @('-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'NumberOfPasswordPrompts=3', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes', '-o', 'Compression=no', '-p', "$SshPort", $SshTarget, $recvCmd)
  $isLocalTest = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1'
  $fileToRun = ''
  $argListToRun = @()
  $envOverrides = @{}

  if ($isLocalTest) {
    $mockSsh = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SSH_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSsh)) {
      $fileToRun = Resolve-Rc10SshExecutable
      $argListToRun = @($sshArgs)
      $envOverrides = Get-Rc10TestPassthroughEnv
    } else {
      $fileToRun = Resolve-Rc10LocalBash
      $homePosix = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
      if ([string]::IsNullOrWhiteSpace($homePosix)) { Stop-Rc10R1 2 'SL10_RC11_R1_TEST_REMOTE_HOME required in local transport test mode.' }
      $fileToRun = $fileToRun
      $argListToRun = @('--noprofile', '--norc', '-c', $recvCmd)
      $envOverrides = Get-Rc10TestPassthroughEnv
    }
  } else {
    $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
    Assert-Rc10InteractiveTtyAvailable
    $fileToRun = Resolve-Rc10SshExecutable
    $argListToRun = @($sshArgs)
  }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $fileToRun
  $psi.Arguments = ((@($argListToRun) | ForEach-Object { Format-Rc10WinArg ([string]$_) }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $psi.CreateNoWindow = $true
  foreach ($k in $envOverrides.Keys) {
    $psi.EnvironmentVariables[$k] = [string]$envOverrides[$k]
  }

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  $outMs = New-Object System.IO.MemoryStream
  $errMs = New-Object System.IO.MemoryStream
  $lineBuf = New-Object System.Text.StringBuilder
  $completedLines = New-Object System.Collections.Generic.List[string]
  $lineCursor = 0
  $timedOut = $false
  $stdinBrokenPipe = $false
  $transportError = ''
  $uploadedCount = 0
  $resumedCount = 0
  $uploadComplete = $false
  $remoteStageDir = ''
  $chunkAckFailed = $false
  $sw = [System.Diagnostics.Stopwatch]::StartNew()

  try {
    [void]$proc.Start()
    $outBuf = New-Object byte[] 4096
    $errBuf = New-Object byte[] 4096
    $pump = @{
      OutTask        = $proc.StandardOutput.BaseStream.ReadAsync($outBuf, 0, $outBuf.Length)
      ErrTask        = $proc.StandardError.BaseStream.ReadAsync($errBuf, 0, $errBuf.Length)
      OutEof         = $false
      ErrEof         = $false
      TransportError = ''
      FlushStderr    = (-not $isLocalTest)
    }

    $drainChunkIo = {
      param($pState)
      if (-not $pState.OutEof -and $pState.OutTask.IsCompleted) {
        if ($pState.OutTask.IsFaulted) {
          $pState.OutEof = $true
          if ([string]::IsNullOrEmpty($pState.TransportError) -and $null -ne $pState.OutTask.Exception) {
            $pState.TransportError = 'STDOUT_READ_FAULT:' + $pState.OutTask.Exception.GetBaseException().Message
          }
        } else {
          $nOut = [int]$pState.OutTask.GetAwaiter().GetResult()
          if ($nOut -le 0) {
            $pState.OutEof = $true
          } else {
            $outMs.Write($outBuf, 0, $nOut)
            $txt = $script:Rc10Utf8NoBom.GetString($outBuf, 0, $nOut)
            for ($ci = 0; $ci -lt $txt.Length; $ci++) {
              $ch = $txt[$ci]
              if ($ch -eq "`n") {
                $completedLines.Add($lineBuf.ToString().TrimEnd("`r"))
                $lineBuf.Length = 0
              } else {
                [void]$lineBuf.Append($ch)
              }
            }
            $pState.OutTask = $proc.StandardOutput.BaseStream.ReadAsync($outBuf, 0, $outBuf.Length)
          }
        }
      }
      if (-not $pState.ErrEof -and $pState.ErrTask.IsCompleted) {
        if ($pState.ErrTask.IsFaulted) {
          $pState.ErrEof = $true
          if ([string]::IsNullOrEmpty($pState.TransportError) -and $null -ne $pState.ErrTask.Exception) {
            $pState.TransportError = 'STDERR_READ_FAULT:' + $pState.ErrTask.Exception.GetBaseException().Message
          }
        } else {
          $nErr = [int]$pState.ErrTask.GetAwaiter().GetResult()
          if ($nErr -le 0) {
            $pState.ErrEof = $true
          } else {
            $errMs.Write($errBuf, 0, $nErr)
            if ($pState.FlushStderr) {
              [Console]::Error.Write($script:Rc10Utf8NoBom.GetString($errBuf, 0, $nErr))
            }
            $pState.ErrTask = $proc.StandardError.BaseStream.ReadAsync($errBuf, 0, $errBuf.Length)
          }
        }
      }
    }

    $writeStdinAsync = {
      param([string]$PayloadText)
      $inBytes = $script:Rc10Utf8NoBom.GetBytes($PayloadText)
      $off = 0
      $blk = 4096
      while ($off -lt $inBytes.Length) {
        if ([int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
          throw [System.TimeoutException]::new('CHUNK_STDIN_WRITE_TIMEOUT')
        }
        $take = [Math]::Min($blk, $inBytes.Length - $off)
        $wt = $proc.StandardInput.BaseStream.WriteAsync($inBytes, $off, $take)
        while (-not $wt.IsCompleted) {
          & $drainChunkIo $pump
          if ([int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
            throw [System.TimeoutException]::new('CHUNK_STDIN_WRITE_TIMEOUT')
          }
          [void]$wt.Wait(20)
        }
        [void]$wt.GetAwaiter().GetResult()
        $off += $take
      }
      $ft = $proc.StandardInput.BaseStream.FlushAsync()
      while (-not $ft.IsCompleted) {
        & $drainChunkIo $pump
        if ([int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
          throw [System.TimeoutException]::new('CHUNK_STDIN_FLUSH_TIMEOUT')
        }
        [void]$ft.Wait(20)
      }
      [void]$ft.GetAwaiter().GetResult()
    }

    $waitStep = {
      param($pState)
      $wArr = New-Object System.Collections.Generic.List[System.Threading.Tasks.Task]
      if (-not $pState.OutEof) { $wArr.Add($pState.OutTask) }
      if (-not $pState.ErrEof) { $wArr.Add($pState.ErrTask) }
      if ($wArr.Count -gt 0) {
        try { [void][System.Threading.Tasks.Task]::WaitAny($wArr.ToArray(), 25) } catch {}
      } else {
        Start-Sleep -Milliseconds 15
      }
    }

    # Phase 1: NEVER write to stdin until remote prints READY_FOR_CHUNKS (interactive auth/hostkey stay intact)
    $readyReceived = $false
    $haveMap = @{}
    while (-not $readyReceived) {
      & $drainChunkIo $pump
      while ($lineCursor -lt $completedLines.Count) {
        $ln = $completedLines[$lineCursor]
        $lineCursor++
        if ($ln -match '^HAVE_FILE\|([^|]+)\|([0-9]+)\|([0-9a-fA-F]{64})$') {
          $haveMap[$Matches[1]] = @{ bytes = [int64]$Matches[2]; sha256 = $Matches[3].ToLowerInvariant() }
        } elseif ($ln.Trim() -eq 'READY_FOR_CHUNKS') {
          $readyReceived = $true
          break
        }
      }
      if ($readyReceived) { break }
      $exited = $false
      try { $exited = $proc.HasExited } catch { $exited = $false }
      if ($exited -and $pump.OutEof) { break }
      if ([int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
        $timedOut = $true
        Stop-Rc10ProcessTree $proc
        break
      }
      & $waitStep $pump
    }

    # Phase 2: Send manifest, tsv, and chunks sequentially waiting for CHUNK_ACK|<name>|OK on each
    if ($readyReceived -and -not $timedOut) {
      $orderedFiles = New-Object System.Collections.Generic.List[hashtable]
      $orderedFiles.Add(@{ name = 'bundle-manifest.json'; bytes = [int64]$BundleMeta.manifestBytes; sha256 = [string]$BundleMeta.manifestSha256 })
      $orderedFiles.Add(@{ name = 'bundle-chunks.tsv'; bytes = [int64]$BundleMeta.tsvBytes; sha256 = [string]$BundleMeta.tsvSha256 })
      foreach ($ch in @($BundleMeta.chunks)) {
        $orderedFiles.Add(@{ name = [string]$ch.name; bytes = [int64]$ch.bytes; sha256 = [string]$ch.sha256 })
      }

      try {
        foreach ($entry in $orderedFiles) {
          $fName = [string]$entry.name
          $fBytes = [int64]$entry.bytes
          $fSha = ([string]$entry.sha256).ToLowerInvariant()
          if ($haveMap.ContainsKey($fName)) {
            $hv = $haveMap[$fName]
            if ($hv.bytes -eq $fBytes -and $hv.sha256 -eq $fSha) {
              $resumedCount++
              continue
            }
          }
          $localF = Join-Path $LocalStageDir $fName
          $rawBytes = [IO.File]::ReadAllBytes($localF)
          $b64Block = [Convert]::ToBase64String($rawBytes, [Base64FormattingOptions]::InsertLineBreaks).Replace("`r`n", "`n")
          $frame = "PUT|$fName|$fBytes|$fSha`n$b64Block`nEND_PUT`n"
          & $writeStdinAsync $frame

          $gotAck = $false
          while (-not $gotAck) {
            & $drainChunkIo $pump
            while ($lineCursor -lt $completedLines.Count) {
              $ackLn = $completedLines[$lineCursor]
              $lineCursor++
              if ($ackLn -eq "CHUNK_ACK|$fName|OK") {
                $gotAck = $true
                $uploadedCount++
                break
              } elseif ($ackLn -eq "CHUNK_ACK|$fName|MISMATCH" -or $ackLn.StartsWith('CHUNK_RECV_ERR|')) {
                $chunkAckFailed = $true
                break
              }
            }
            if ($gotAck -or $chunkAckFailed) { break }
            $exited = $false
            try { $exited = $proc.HasExited } catch { $exited = $false }
            if ($exited -and $pump.OutEof) { break }
            if ([int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
              $timedOut = $true
              Stop-Rc10ProcessTree $proc
              break
            }
            & $waitStep $pump
          }
          if (-not $gotAck -or $chunkAckFailed -or $timedOut) { break }
          if ($ChunkDelayMs -gt 0) {
            $delayEnd = [int]$sw.ElapsedMilliseconds + $ChunkDelayMs
            while ([int]$sw.ElapsedMilliseconds -lt $delayEnd -and [int]$sw.ElapsedMilliseconds -lt $TimeoutMs) {
              & $drainChunkIo $pump
              Start-Sleep -Milliseconds 15
            }
          }
        }

        if (-not $chunkAckFailed -and -not $timedOut -and ($uploadedCount + $resumedCount) -eq $orderedFiles.Count) {
          & $writeStdinAsync "DONE`n"
        }
      } catch {
        $ex = $_.Exception
        if ($ex.GetBaseException() -is [System.TimeoutException]) {
          $timedOut = $true
          Stop-Rc10ProcessTree $proc
        } elseif (Test-Rc10IsPipeOrDisposedException $ex) {
          $stdinBrokenPipe = $true
        } elseif ([string]::IsNullOrEmpty($pump.TransportError)) {
          $pump.TransportError = 'CHUNK_STDIN_WRITE_ERROR:' + $ex.GetBaseException().Message
        }
      } finally {
        try { $proc.StandardInput.Close() } catch {}
      }
    } else {
      try { $proc.StandardInput.Close() } catch {}
    }

    $exitDeadline = -1
    while ($true) {
      & $drainChunkIo $pump
      while ($lineCursor -lt $completedLines.Count) {
        $ln = $completedLines[$lineCursor]
        $lineCursor++
        if ($ln -match '^UPLOAD_COMPLETE\|(.+)$') {
          $uploadComplete = $true
          $remoteStageDir = $Matches[1].Trim()
        }
      }
      $exited = $false
      try { $exited = $proc.HasExited } catch { $exited = $false }
      if ($exited -and $pump.OutEof -and $pump.ErrEof) { break }
      if ($exited -and $exitDeadline -lt 0) { $exitDeadline = [int]$sw.ElapsedMilliseconds + 2000 }
      if ($exited -and [int]$sw.ElapsedMilliseconds -ge $exitDeadline) { break }
      if (-not $exited -and [int]$sw.ElapsedMilliseconds -ge $TimeoutMs) {
        $timedOut = $true
        Stop-Rc10ProcessTree $proc
        break
      }
      & $waitStep $pump
    }

    & $drainChunkIo $pump
    $transportError = [string]$pump.TransportError
    if ($stdinBrokenPipe -and [string]::IsNullOrEmpty($transportError)) {
      $transportError = 'STDIN_PIPE_ENDED_BY_PEER'
    }
    $outStr = $script:Rc10Utf8NoBom.GetString($outMs.ToArray())
    $errStr = $script:Rc10Utf8NoBom.GetString($errMs.ToArray())
    $code = 1
    if ($timedOut) {
      $code = 124
    } else {
      try { if ($proc.HasExited) { $code = [int]$proc.ExitCode } } catch { $code = 1 }
    }
    $fClass = ''
    if ($code -ne 0 -or $timedOut -or -not $uploadComplete) {
      $fClass = Get-Rc10TransportFailureClass -Stderr $errStr -Stdout $outStr -ExitCode $code -TimedOut $timedOut
    }
    return @{
      ExitCode          = $code
      TimedOut          = $timedOut
      StdinBrokenPipe   = $stdinBrokenPipe
      FailureClass      = $fClass
      UploadComplete    = $uploadComplete
      RemoteStageDir    = $remoteStageDir
      UploadedCount     = $uploadedCount
      ResumedCount      = $resumedCount
      TransportError    = $transportError
      Stdout            = $outStr
      Stderr            = $errStr
      DiagnosticSummary = "exit=$code;timedOut=$timedOut;brokenPipe=$stdinBrokenPipe;uploaded=$uploadedCount;resumed=$resumedCount;uploadComplete=$uploadComplete"
    }
  } finally {
    $sw.Stop()
    $outMs.Dispose()
    $errMs.Dispose()
    $proc.Dispose()
  }
}

function Resolve-Rc10ScpExecutable {
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockScp = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SCP_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockScp)) {
      if (-not (Test-Path -LiteralPath $mockScp -PathType Leaf)) {
        Stop-Rc10R1 10 "SL10_RC10_TEST_SCP_EXE does not exist: $mockScp"
      }
      return (Resolve-Path -LiteralPath $mockScp).Path
    }
  }
  $sysRoot = [Environment]::GetEnvironmentVariable('SystemRoot')
  if (-not [string]::IsNullOrWhiteSpace($sysRoot)) {
    $winScp = Join-Path $sysRoot 'System32\OpenSSH\scp.exe'
    if (Test-Path -LiteralPath $winScp -PathType Leaf) {
      return $winScp
    }
  }
  $cmds = @(Get-Command 'scp.exe' -All -ErrorAction SilentlyContinue)
  foreach ($c in $cmds) {
    if ($c.Source -and ($c.Source -notmatch '\\Git\\(usr\\bin|bin)\\scp\.exe$')) {
      return $c.Source
    }
  }
  return ''
}

function Invoke-Rc10PrepSsh {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$RemoteCommand,
    [int]$TimeoutMs = 45000
  )
  $sshArgs = @(
    '-F', 'NUL',
    '-p', "$SshPort",
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'BatchMode=no',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    $SshTarget,
    $RemoteCommand
  )
  if ([Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1') {
    $mockSsh = [Environment]::GetEnvironmentVariable('SL10_RC10_TEST_SSH_EXE')
    if (-not [string]::IsNullOrWhiteSpace($mockSsh)) {
      $sshExe = Resolve-Rc10SshExecutable
      return Invoke-Rc10ProcessCapture -FilePath $sshExe -ArgumentList $sshArgs -EnvOverrides (Get-Rc10TestPassthroughEnv) -TimeoutMs $TimeoutMs -DisableStdinRedirect
    }
    $bash = Resolve-Rc10LocalBash
    $homePosix = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_TEST_REMOTE_HOME')
    if ([string]::IsNullOrWhiteSpace($homePosix)) { Stop-Rc10R1 2 'SL10_RC11_R1_TEST_REMOTE_HOME required in local transport test mode.' }
    $envMap = Get-Rc10TestPassthroughEnv
    return Invoke-Rc10ProcessCapture -FilePath $bash -ArgumentList @('--noprofile', '--norc', '-c', $RemoteCommand) -EnvOverrides $envMap -TimeoutMs $TimeoutMs -DisableStdinRedirect
  }
  $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
  Assert-Rc10InteractiveTtyAvailable
  $sshExeReal = Resolve-Rc10SshExecutable
  return Invoke-Rc10ProcessCapture -FilePath $sshExeReal -ArgumentList $sshArgs -TimeoutMs $TimeoutMs -DisableStdinRedirect -StreamStderrToConsole
}

function Invoke-Rc10ForegroundNativeScp {
  param(
    [Parameter(Mandatory = $true)][string]$SshTarget,
    [int]$SshPort = 22,
    [Parameter(Mandatory = $true)][string]$LocalArchivePath,
    [Parameter(Mandatory = $true)][string]$RemoteRelativeDest,
    [int]$BandwidthKbps = 512,
    [Parameter(Mandatory = $true)][hashtable]$Result
  )
  if (-not (Test-Path -LiteralPath $LocalArchivePath -PathType Leaf)) {
    Stop-Rc10R1 14 "Local provisioning archive missing for NativeScp: $LocalArchivePath"
  }
  $resolvedLocal = (Resolve-Path -LiteralPath $LocalArchivePath).Path
  if ($resolvedLocal.StartsWith('-')) {
    Stop-Rc10R1 21 "Unsafe local archive path starting with '-': $resolvedLocal"
  }
  if ($RemoteRelativeDest -match '\.\.' -or $RemoteRelativeDest -notmatch '^rc11r1-prov\.[A-Za-z0-9._-]{6,90}/(provision-bundle|runner-update-bundle)\.tar\.gz$') {
    Stop-Rc10R1 21 "Unsafe remote NativeScp destination path: $RemoteRelativeDest"
  }
  if ($SshTarget -notmatch '^([A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+)$') {
    Stop-Rc10R1 21 "Unsafe SSH target syntax for NativeScp: $SshTarget"
  }
  if ($BandwidthKbps -lt 64 -or $BandwidthKbps -gt 100000) {
    Stop-Rc10R1 2 "Invalid NativeScp bandwidth limit (expected 64..100000 kbps): $BandwidthKbps"
  }

  $isLocalTest = [Environment]::GetEnvironmentVariable('SL10_RC11_R1_LOCAL_TRANSPORT_TEST') -eq '1'
  $scpExe = Resolve-Rc10ScpExecutable
  if ([string]::IsNullOrWhiteSpace($scpExe)) {
    Stop-Rc10R1 10 'Native Windows OpenSSH scp.exe not found (expected System32\OpenSSH\scp.exe).'
  }

  if (-not $isLocalTest) {
    $null = Assert-Rc10KnownHostStrict -SshTarget $SshTarget -SshPort $SshPort
    Assert-Rc10InteractiveTtyAvailable
  }

  $remoteSpec = "${SshTarget}:${RemoteRelativeDest}"
  # Exact foreground System32 OpenSSH scp.exe argument sequence validated on live school host.
  $scpArgs = @(
    '-F', 'NUL',
    '-P', "$SshPort",
    '-l', "$BandwidthKbps",
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'BatchMode=no',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    $resolvedLocal,
    $remoteSpec
  )

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $exitCode = 1
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    # Direct foreground invocation via PowerShell call operator with inherited interactive console (no stdin/stdout/stderr redirection or background job).
    & $scpExe @scpArgs
    if ($null -ne $LASTEXITCODE) {
      $exitCode = [int]$LASTEXITCODE
    }
  } finally {
    $ErrorActionPreference = $prevEap
    $sw.Stop()
  }

  $elapsedSec = [Math]::Round($sw.Elapsed.TotalSeconds, 2)
  $Result['ExitCode'] = $exitCode
  $Result['ElapsedSec'] = $elapsedSec
  $Result['ScpExecutable'] = $scpExe
  $Result['BandwidthKbps'] = $BandwidthKbps
  $Result['RemoteSpec'] = $remoteSpec
  $Result['DiagnosticSummary'] = "exit=$exitCode;elapsedSec=$elapsedSec;bandwidthKbps=$BandwidthKbps;foreground=True"
}
