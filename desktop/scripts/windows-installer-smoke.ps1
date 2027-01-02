[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ArtifactsDir,
  [ValidateSet('x64', 'arm64')][string]$Arch = 'x64',
  [string]$PreviousInstaller = '',
  [string]$PreviousInstallerSha256 = '',
  [string]$ExpectedInstallerSha256 = '',
  [switch]$RequireStandardUser,
  [switch]$AllUsers
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:CI -ne 'true') {
  throw 'This installer smoke mutates Windows installer registry state and may run only on an ephemeral CI runner.'
}

function Test-IsProcessElevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  try {
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
  } finally {
    $identity.Dispose()
  }
}

# Keep evidence outside the disposable fixture; never copy configuration trees.
function Write-SmokeDiagnostic {
  param([string]$Message)
  [Console]::Out.WriteLine($Message)
  # Direct Console writes are not reliably captured by Start-Transcript.
  Add-Content -LiteralPath (Join-Path $evidenceDir 'diagnostics.log') -Value $Message -Encoding UTF8 -ErrorAction Continue
}

function Remove-SmokeFixture {
  param([int]$MaxAttempts = 31, [int]$RetryDelayMilliseconds = 1000)

  # Only the GUID fixture created by this invocation may be removed. Never
  # broaden cleanup to the runner's profile or another process's temporary tree.
  $ownedRoot = [IO.Path]::GetFullPath($testRoot)
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
  if ([IO.Path]::GetDirectoryName($ownedRoot) -ne $tempRoot -or
      [IO.Path]::GetFileName($ownedRoot) -notmatch '^agentmates-installer-smoke-[a-f0-9]{32}$' -or
      $MaxAttempts -lt 1 -or $RetryDelayMilliseconds -lt 0) {
    throw "Refusing unexpected smoke fixture cleanup path or retry budget: $ownedRoot"
  }
  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    if (-not (Test-Path -LiteralPath $ownedRoot -ErrorAction Stop)) { return }
    if ((Get-Item -LiteralPath $ownedRoot -Force -ErrorAction Stop).Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Refusing reparse-point smoke fixture cleanup: $ownedRoot"
    }
    try {
      Remove-Item -LiteralPath $ownedRoot -Recurse -Force -ErrorAction Stop
      Write-SmokeDiagnostic ("Smoke fixture removed on attempt ${attempt}: $ownedRoot")
      return
    } catch {
      # Windows may still be releasing uninstall/background file handles. Retry
      # filesystem contention only; programming and other errors fail immediately.
      if ($_.Exception -isnot [IO.IOException] -and $_.Exception -isnot [UnauthorizedAccessException]) { throw }
      Write-SmokeDiagnostic ("Smoke fixture cleanup attempt $attempt/$MaxAttempts failed: $($_.Exception.Message)")
      if ($attempt -eq $MaxAttempts) {
        throw "Smoke fixture cleanup failed after $MaxAttempts attempts; remaining fixture: $ownedRoot; last error: $($_.Exception.Message)"
      }
      Start-Sleep -Milliseconds $RetryDelayMilliseconds
    }
  }
}

function New-SmokeResults {
  $results = [ordered]@{}
  foreach ($name in @('installer-identity', 'native-helper-regressions', 'packaged-smoke', 'packaged-recovery', 'accepted-split-restart', 'legacy-profile-refusal', 'legacy-profile-startup', 'previous-version-upgrade', 'packaged-profile-no-clr', 'elevated-refusal-no-clr', 'cleanup')) {
    $results[$name] = [ordered]@{ status = 'unexercised'; reason = 'Not reached.'; evidence = 'No completed assertion.' }
  }
  return $results
}

function Write-SmokeReport {
  param($Results, [string]$Directory, [string]$Failure, [string]$CleanupFailure)

  $status = if ($Failure -or $CleanupFailure) { 'failed' } else { 'passed' }
  $coverage = if (@($Results.Values | Where-Object { $_.status -eq 'unexercised' }).Count) { 'unexercised' } else { 'passed' }
  if (@($Results.Values | Where-Object { $_.status -eq 'failed' }).Count) { $coverage = 'failed' }
  $report = [ordered]@{
    schemaVersion = 1
    status = $status
    coverage = $coverage
    failure = $Failure
    cleanupFailure = $CleanupFailure
    checks = $Results
    evidenceBoundary = 'Packaged CI smoke and native function fixtures are separate evidence. Neither proves ordinary-user packaged branches on an elevated runner, interactive tray behavior, or release acceptance.'
  }
  $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Directory 'result.json') -Encoding UTF8
  $lines = @('## Windows installer smoke', '', "Execution: **$status**; coverage: **$coverage**.", '', '| Check | Status | Reason | Evidence |', '| --- | --- | --- | --- |')
  foreach ($name in $Results.Keys) {
    $check = $Results[$name]
    $reason = ([string]$check.reason -replace '[\r\n]+', ' ') -replace '\|', '&#124;'
    $evidence = ([string]$check.evidence -replace '[\r\n]+', ' ') -replace '\|', '&#124;'
    $lines += "| $name | $($check.status) | $reason | $evidence |"
  }
  $lines += @('', $report.evidenceBoundary, '', "Diagnostics: $Directory")
  foreach ($errorText in @($Failure, $CleanupFailure)) {
    if ($errorText) { $lines += ('Failure: ' + (($errorText -replace '[\r\n]+', ' ') -replace '<', '&lt;')) }
  }
  $lines | Set-Content -LiteralPath (Join-Path $Directory 'summary.md') -Encoding UTF8
  if ($env:GITHUB_STEP_SUMMARY) { $lines | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding UTF8 }
}

$evidenceDir = Join-Path ($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArtifactsDir)) "windows-installer-smoke-$Arch\$([Guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $evidenceDir -Force | Out-Null
$results = New-SmokeResults
$failure = ''
$cleanupFailure = ''
$activeCheck = 'installer-identity'
$launchNumber = 0
$transcriptStarted = $false
try {
  Start-Transcript -LiteralPath (Join-Path $evidenceDir 'transcript.log') -Force | Out-Null
  $transcriptStarted = $true
$resolvedArtifactsDir = (Resolve-Path -LiteralPath $ArtifactsDir).Path
$installers = @(Get-ChildItem -LiteralPath $resolvedArtifactsDir -File |
  Where-Object { $_.Name -like "EchoFlow-AgentMates-*-win-$Arch.exe" })
if ($installers.Count -ne 1) {
  throw "Expected exactly one Windows $Arch installer in $resolvedArtifactsDir, found $($installers.Count)."
}
$installer = $installers[0].FullName
$desktopPackage = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($installers[0].Name -cne "EchoFlow-AgentMates-$($desktopPackage.version)-win-$Arch.exe") {
  throw "Unexpected Windows installer version for $Arch"
}
$nativeArchitecture = @(Get-CimInstance Win32_Processor | Select-Object -ExpandProperty Architecture -Unique)
$expectedArchitecture = if ($Arch -eq 'arm64') { 12 } else { 9 }
if ($nativeArchitecture.Count -ne 1 -or $nativeArchitecture[0] -ne $expectedArchitecture) {
  throw "Installer smoke requires native Windows $Arch"
}
if ($AllUsers -and ($RequireStandardUser -or -not (Test-IsProcessElevated))) {
  throw 'All-users smoke requires an elevated ephemeral Windows runner and is incompatible with -RequireStandardUser'
}
if ($RequireStandardUser -and (Test-IsProcessElevated)) {
  throw 'Ordinary-user installer smoke requires a non-elevated CI process'
}
$installScope = if ($AllUsers) { '/allusers' } else { '/currentuser' }
$installerHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
if ($ExpectedInstallerSha256 -and $ExpectedInstallerSha256 -ne $installerHash) {
  throw 'Candidate installer SHA-256 does not match the release receipt'
}
function Resolve-PreviousPackage {
  param([string]$Path, [string]$Digest, [string]$CandidateDigest, [string]$CandidateVersion, [string]$Architecture)
  $name = [IO.Path]::GetFileName($Path)
  $pattern = "^(EchoFlow-AgentMates|EchoFlow-Code)-((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-win-$Architecture\.exe$"
  if ($name -cnotmatch $pattern) { throw 'Previous installer name or architecture mismatch' }
  $version = $Matches[2]
  $legacy = $Matches[1] -ceq 'EchoFlow-Code'
  if ([version]$version -ge [version]$CandidateVersion -or
      ($CandidateVersion -ceq '0.8.0' -and -not $legacy) -or
      ($legacy -and $version -cne '0.7.7') -or
      (-not $legacy -and [version]$version -le [version]'0.7.7')) {
    throw 'Expected an earlier supported desktop version and its original product name'
  }
  if ($CandidateDigest -notmatch '^[a-f0-9]{64}$' -or $Digest -notmatch '^[a-f0-9]{64}$' -or
      $Digest -eq $CandidateDigest -or -not (Test-Path -LiteralPath $Path -PathType Leaf) -or
      (Get-Item -LiteralPath $Path).Length -eq 0 -or
      (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Digest) {
    throw 'Direct upgrade requires distinct verified installer receipt digests'
  }
  return [pscustomobject]@{ name = $name; version = $version; legacy = $legacy; sha256 = $Digest.ToLowerInvariant() }
}
if ($PreviousInstaller -or $PreviousInstallerSha256) {
  $previousPackage = Resolve-PreviousPackage $PreviousInstaller $PreviousInstallerSha256 $ExpectedInstallerSha256 $desktopPackage.version $Arch
  $PreviousInstaller = (Resolve-Path -LiteralPath $PreviousInstaller).ProviderPath
}
$signed = $env:ECHOFLOW_WINDOWS_SIGNED -eq 'true'
if ($signed -and $env:ECHOFLOW_SIGNED_RECOVERY_SHA256 -notmatch '^[a-f0-9]{64}$') {
  throw 'Signed smoke requires the SignPath recovery SHA-256'
}
$results['installer-identity'] = [ordered]@{
  status = 'passed'; reason = "Native Windows $Arch $installScope, $($installers[0].Name)"
  target = "windows-$Arch"; version = $desktopPackage.version
  evidence = "SHA-256 $installerHash"; arch = $Arch; installer = $installers[0].Name; sha256 = $installerHash
}
Write-SmokeDiagnostic "Selected $($installers[0].Name) SHA-256 $installerHash"
if (-not $signed) { Write-SmokeDiagnostic 'Unsigned mode: SmartScreen may prompt. Interactive confirmation remains unexercised.' }

# A downloaded candidate can run on a clean runner without a build cache.
$rootDependencies = Join-Path $PSScriptRoot '..\..\node_modules'
if ($PreviousInstaller -and -not (Test-Path -LiteralPath $rootDependencies -PathType Container)) {
  $results['native-helper-regressions'].reason = 'Use the native fixture results from the build of this candidate.'
} else {
  $activeCheck = 'native-helper-regressions'
  Push-Location (Join-Path $PSScriptRoot '..\..')
  try {
    & bun test ./scripts/pr/windows-installer-process-check.test.ts ./scripts/pr/windows-installer-recovery.test.ts ./scripts/pr/windows-installer-upgrade.test.ts ./scripts/refresh-windows-update-metadata.test.ts
    if ($LASTEXITCODE -ne 0) { throw 'Native installer helper write or recovery regression failed.' }
    if ($PreviousInstaller -and $previousPackage.legacy) {
      & bun test ./scripts/pr/release-workflow.test.ts -t 'Windows v0.7.7 shared profile'
      if ($LASTEXITCODE -ne 0) { throw 'Legacy Windows upgrade launch regression failed.' }
    }
  } finally {
    Pop-Location
  }
  $results['native-helper-regressions'] = [ordered]@{ status = 'passed'; reason = 'Targeted native helper tests completed.'; evidence = 'Function-level fixtures only; see diagnostics.log and transcript.log.' }
}
$activeCheck = 'packaged-smoke'
$results['packaged-smoke'].reason = 'Packaged assertions have not all completed (not reached or interrupted).'

$testRoot = Join-Path ([IO.Path]::GetTempPath()) "agentmates-installer-smoke-$([Guid]::NewGuid().ToString('N'))"
$productIdentity = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\..\brand\product.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$installDir = Join-Path $testRoot "中文 安装目录\$($productIdentity.name)"
$appData = Join-Path $testRoot 'AppData\Roaming'
$localAppData = Join-Path $testRoot 'AppData\Local'
$userProfile = Join-Path $testRoot 'UserProfile'
$executableName = "$($productIdentity.name).exe"
$appExe = Join-Path $installDir $executableName
$uninstaller = Join-Path $installDir "Uninstall $executableName"
$recoveryHelper = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\build\recover-legacy-install-data.ps1')).Path
$processHelper = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\build\check-install-processes.ps1')).Path
. (Join-Path $PSScriptRoot '..\build\windows-installer-binary.ps1')
$siblingProcess = $null
$installProcess = $null
$bundledHelperProcess = $null

$savedEnvironment = @{}
foreach ($name in @('APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'ECHOFLOW_APP_PORTABLE_DIR', 'CC_HAHA_APP_PORTABLE_DIR', 'COMPLUS_Version')) {
  $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

function Invoke-ProcessExpectFailure {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [int]$ExpectedExitCode,
    [int]$TimeoutSeconds = 180
  )

  Write-SmokeDiagnostic ("$Stage starting...")
  $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -PassThru
  try {
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      throw "$Stage timed out after $TimeoutSeconds seconds."
    }
    if ($PSBoundParameters.ContainsKey('ExpectedExitCode')) {
      if ($process.ExitCode -ne $ExpectedExitCode) {
        # 22 means "a matching process is running" and 20 means "legacy recovery
        # refused to continue". Getting 22 where 20 was expected says the
        # installer stopped before it ever reached recovery, so the process list
        # is the evidence that separates a real regression from a dirty runner.
        Write-InstallerFallbackProcessDiagnostic -Context "$Stage (expected $ExpectedExitCode, got $($process.ExitCode))"
        throw "$Stage expected process exit code $ExpectedExitCode, received $($process.ExitCode)."
      }
    } elseif ($process.ExitCode -eq 0) {
      throw "$Stage unexpectedly succeeded with process exit code 0."
    }
    Write-SmokeDiagnostic ("$Stage failed safely with process exit code $($process.ExitCode).")
  } finally {
    $process.Dispose()
  }
}

# With no PowerShell, the published uninstaller searches tasklist by substring.
# Its own installed filename contains the application image name. Run a verified
# copy outside the installation, as electron-builder does during an upgrade.
function Copy-SmokeUninstaller {
  param([Parameter(Mandatory = $true)][string]$Source)

  $copy = Join-Path $testRoot "cleanup-$([Guid]::NewGuid().ToString('N')).exe"
  $expected = (Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash
  [IO.File]::Copy($Source, $copy)
  if ((Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash -ne $expected) {
    throw 'Smoke uninstaller copy does not match the installed executable'
  }
  return $copy
}

function Invoke-CheckedProcess {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [int]$TimeoutSeconds = 180,
    [switch]$ObserveOldUninstaller,
    [string]$ExpectedOldUninstaller = ''
  )

  if ($ExpectedOldUninstaller) {
    $expectedHash = (Get-FileHash -LiteralPath $ExpectedOldUninstaller -Algorithm SHA256).Hash
    $expectedDir = [IO.Path]::GetDirectoryName($ExpectedOldUninstaller)
  }

  Write-SmokeDiagnostic ("$Stage starting...")
  $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -PassThru
  $oldExitCode = $null
  try {
    if ($ObserveOldUninstaller) {
      # electron-builder retries failed copies and can fall back to the installed
      # executable. Pin each child until exit, within one setup timeout.
      $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
      $expectedName = [IO.Path]::GetFileName($ExpectedOldUninstaller)
      $filter = "ParentProcessId = $($process.Id) AND (Name = 'old-uninstaller.exe' OR Name = '$expectedName')"
      while (-not $process.WaitForExit(100) -and [DateTime]::UtcNow -lt $deadline) {
        $child = Get-CimInstance Win32_Process -Filter $filter
        if (-not $child) { continue }
        $oldExitCode = $null
        $old = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
        if ($null -eq $old) {
          Write-SmokeDiagnostic "$Stage missed old uninstaller PID $($child.ProcessId) before handle acquisition"
          continue
        }
        try {
          $null = $old.Handle
          if ($ExpectedOldUninstaller) {
            if (-not $child.CommandLine.EndsWith(" _?=$expectedDir", [StringComparison]::OrdinalIgnoreCase) -or
                $child.CommandLine -notmatch '(?:^|\s)--updated\s' -or
                $child.CommandLine -notmatch '(?:^|\s)/KEEP_APP_DATA\s' -or
                $child.CommandLine -notmatch "\s$installScope\s" -or
                $child.CommandLine -match '\s--delete-app-data(?:\s|$)' -or
                (Get-FileHash -LiteralPath $child.ExecutablePath -Algorithm SHA256).Hash -ne $expectedHash) {
              throw "$Stage observed an unexpected old uninstaller or installation directory"
            }
            Write-SmokeDiagnostic "$Stage verified old uninstaller PID $($old.Id), target $expectedDir, SHA-256 $expectedHash"
          }
          while (-not $old.WaitForExit(100) -and [DateTime]::UtcNow -lt $deadline) {
            if ($process.HasExited) { break }
          }
          if (-not $old.HasExited -and -not $old.WaitForExit(5000)) {
            Write-SmokeDiagnostic "$Stage old uninstaller PID $($old.Id) did not exit within 5 seconds of setup ending or timing out"
            $timedOut = -not $process.HasExited
            if ($timedOut) { $process.Kill() }
            if ($ExpectedOldUninstaller -and -not $old.HasExited) { $old.Kill() }
            if ($timedOut) { throw "$Stage timed out after $TimeoutSeconds seconds." }
            break
          }
          $oldExitCode = $old.ExitCode
          Write-SmokeDiagnostic "$Stage old uninstaller exit code $oldExitCode"
          if ($oldExitCode -eq 0) { break }
        } finally {
          $old.Dispose()
        }
      }
      $TimeoutSeconds = [Math]::Max(1, [int]($deadline - [DateTime]::UtcNow).TotalSeconds)
    }
    if ($ObserveOldUninstaller -and $null -eq $oldExitCode) {
      Write-SmokeDiagnostic "$Stage missing old uninstaller exit evidence"
    }
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
      throw "$Stage timed out after $TimeoutSeconds seconds."
    }
    Write-SmokeDiagnostic "$Stage installer exit code $($process.ExitCode)"
    if ($process.ExitCode -ne 0) {
      $failureInfo = [Exception]::new("$Stage failed with process exit code $($process.ExitCode).")
      $failureInfo.Data['ExitCode'] = $process.ExitCode
      $failureInfo.Data['ProcessId'] = $process.Id
      throw $failureInfo
    }
    if ($ObserveOldUninstaller) {
      if ($null -eq $oldExitCode) { throw "$Stage missing old uninstaller exit evidence" }
      if ($oldExitCode -ne 0) { throw "$Stage old uninstaller failed with exit code $oldExitCode" }
    }
    Write-SmokeDiagnostic ("$Stage completed successfully.")
  } finally {
    if (-not $process.HasExited) { $process.Kill() }
    $process.Dispose()
  }
}

$installerFallbackImageNames = @(
  $executableName,
  'agentmates-sidecar-x86_64-pc-windows-msvc.exe',
  'agentmates-sidecar-aarch64-pc-windows-msvc.exe',
  'agentmates-sidecar.exe',
  'claude-sidecar-x86_64-pc-windows-msvc.exe',
  'claude-sidecar-aarch64-pc-windows-msvc.exe',
  'claude-sidecar.exe',
  'OpenConsole.exe',
  'winpty-agent.exe',
  'rg.exe'
)

function Get-InstallerFallbackProcesses {
  # Not $matches: that is an automatic variable holding -match results.
  $running = @()
  foreach ($imageName in $installerFallbackImageNames) {
    $processName = [IO.Path]::GetFileNameWithoutExtension($imageName)
    foreach ($process in @(Get-Process -Name $processName -ErrorAction SilentlyContinue)) {
      if ($imageName -eq 'OpenConsole.exe') {
        $windowsApps = [regex]::Escape((Join-Path $env:ProgramFiles 'WindowsApps'))
        if ($process.Path -match "^$windowsApps\\Microsoft\.WindowsTerminal_\d+\.\d+\.\d+\.\d+_(x64|arm64|x86)__8wekyb3d8bbwe\\OpenConsole\.exe$") {
          $process.Dispose()
          continue
        }
      }
      $running += $process
    }
  }
  return $running
}

# The no-CLR stages assert an exit code that says *why* the installer stopped,
# so a stray same-named process anywhere on the runner silently rewrites the
# answer. Print what the fallback would have seen; a stage that expected 22 and
# got 22 for the wrong reason looks identical to a pass without this.
function Write-InstallerFallbackProcessDiagnostic {
  param([Parameter(Mandatory = $true)][string]$Context)

  Write-SmokeDiagnostic ("--- $Context : processes matching the installer's no-CLR image-name fallback ---")
  $running = @(Get-InstallerFallbackProcesses)
  if ($running.Count -eq 0) {
    Write-SmokeDiagnostic ('  (none)')
  } else {
    foreach ($process in $running) {
      $processPath = '<path unavailable>'
      try {
        if ($process.Path) { $processPath = $process.Path }
      } catch {
        # A process owned by another user denies path access; the name is the
        # part that matters here, since the name is all the fallback matches on.
      }
      Write-SmokeDiagnostic ("  PID=$($process.Id); Name=$($process.ProcessName); Path=$processPath")
    }
  }
  Write-SmokeDiagnostic ('--- end ---')
}

# Earlier steps in this same CI job start sidecars and helpers, and this script
# deliberately leaves probe processes running for the stages that assert on
# them. Anything still alive when a later stage runs would be attributed to that
# stage instead. Settle the field before a stage whose expected exit code
# depends on nothing matching.
function Clear-InstallerFallbackProcesses {
  param(
    [Parameter(Mandatory = $true)][string]$Context,
    [int]$TimeoutSeconds = 30
  )

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    $running = @(Get-InstallerFallbackProcesses)
    if ($running.Count -eq 0) { return }

    if ((Get-Date) -ge $deadline) {
      Write-InstallerFallbackProcessDiagnostic -Context "$Context (still present after ${TimeoutSeconds}s)"
      throw "Cannot attribute no-CLR refusal with unrelated processes still running: $Context"
    }

    # Same-name processes can belong to another installation. Only wait here.
    Start-Sleep -Milliseconds 250
  }
}

function Invoke-ProcessHelperExpectExit {
  param(
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][int]$ExpectedExitCode,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )

  $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  Write-SmokeDiagnostic ("$Stage starting...")
  & $windowsPowerShell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $processHelper @Arguments
  if ($LASTEXITCODE -ne $ExpectedExitCode) {
    throw "$Stage expected exit code $ExpectedExitCode, received $LASTEXITCODE."
  }
  Write-SmokeDiagnostic ("$Stage completed with expected exit code $ExpectedExitCode.")
}

function Invoke-ProcessHelperCleanup {
  param(
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )

  $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  Write-SmokeDiagnostic ("$Stage starting...")
  & $windowsPowerShell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $processHelper @Arguments
  if ($LASTEXITCODE -notin @(0, 1)) {
    throw "$Stage expected process exit code 0 (killed) or 1 (already stopped), received $LASTEXITCODE."
  }
  Write-SmokeDiagnostic ("$Stage completed with process exit code $LASTEXITCODE.")
}

function Write-InstalledApplicationDiagnostics {
  param(
    [Parameter(Mandatory = $true)][string]$WindowLog,
    [Parameter(Mandatory = $true)][string]$HostDiagnostics
  )

  foreach ($path in @($WindowLog, $HostDiagnostics)) {
    Write-SmokeDiagnostic ("--- installed application diagnostic: $path ---")
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      foreach ($line in @(Get-Content -LiteralPath $path -Tail 80 -ErrorAction SilentlyContinue)) {
        Write-SmokeDiagnostic ([string]$line)
      }
    } else {
      Write-SmokeDiagnostic ('  (missing)')
    }
    Write-SmokeDiagnostic ('--- end ---')
  }
}

function Assert-UpgradeLaunch {
  param(
    [int]$Port, [string]$ExpectedVersion, $Session, [string]$ExpectedConfigDir,
    [switch]$ReadinessOnly, [datetime]$ReadbackDeadline = [datetime]::MinValue
  )

  $base = "http://127.0.0.1:$Port"
  $options = @{ UseBasicParsing = $true; TimeoutSec = 5; MaximumRedirection = 0 }
  $status = Invoke-RestMethod @options -Uri "$base/api/status"
  $runtime = Invoke-RestMethod @options -Uri "$base/api/status/diagnostics"
  # The v0.7.7 sidecar predates APP_VERSION. Its installed EXE is checked separately.
  $legacyStatus = $ExpectedVersion -ceq '0.7.7' -and $status.version -ceq '999.0.0-local'
  if ($status.status -isnot [string] -or $status.status -cne 'ok' -or $status.version -isnot [string] -or
      ($status.version -cne $ExpectedVersion -and -not $legacyStatus) -or
      $runtime.platform -isnot [string] -or $runtime.platform -cne 'win32' -or
      $runtime.arch -isnot [string] -or $runtime.arch -cne $Arch) {
    throw "Unexpected installed version, platform or architecture for Windows $Arch v$ExpectedVersion"
  }
  Write-SmokeDiagnostic "Verified Windows $Arch v$ExpectedVersion, running sidecar $($status.version)"
  if (-not $Session) { return $status.version }

  if ($ExpectedConfigDir -and ($runtime.configDir -isnot [string] -or
      [IO.Path]::GetFullPath($runtime.configDir) -ne [IO.Path]::GetFullPath($ExpectedConfigDir))) {
    throw 'Unexpected config directory for upgrade session'
  }
  $list = Invoke-RestMethod @options -Uri "$base/api/sessions"
  if ($ExpectedVersion -ceq '0.7.7') {
    # The fallback list can show a transcript before the published index commits it.
    $indexed = $list.index.indexed
    if (($indexed -isnot [int] -and $indexed -isnot [long]) -or $indexed -lt 1) {
      throw 'Original v0.7.7 session has not been indexed'
    }
    # v0.7.7 starts search after the session index. Migration needs both databases.
    $db = Join-Path $runtime.configDir 'cc-haha\db'
    foreach ($name in @('index-v1.sqlite', 'search-index-v1.sqlite')) {
      $file = Get-Item -LiteralPath (Join-Path $db $name) -ErrorAction SilentlyContinue
      if ($null -eq $file -or $file.PSIsContainer -or $file.Length -eq 0) {
        throw "Waiting for original v0.7.7 database $name"
      }
    }
  }
  foreach ($fixture in $Session) {
    $matchesById = @($list.sessions | Where-Object { $_.id -is [string] -and $_.id -ceq $fixture.id })
    if ($list.sessions -isnot [array] -or $matchesById.Count -ne 1 -or
        ($ExpectedVersion -ceq '0.7.7' -and $list.sessions.Count -ne 1)) {
      throw 'Unexpected upgrade session list for the original session'
    }
    if ($ExpectedConfigDir -and $fixture.ContainsKey('workDir')) {
      $encoded = [Uri]::EscapeDataString($fixture.workDir)
      $scoped = Invoke-RestMethod @options -Uri "$base/api/sessions?project=$encoded"
      $rows = @($scoped.sessions | Where-Object { $_.id -is [string] -and $_.id -ceq $fixture.id })
      if ($scoped.sessions -isnot [array] -or $rows.Count -ne 1 -or
          ($ExpectedVersion -ceq '0.7.7' -and $scoped.sessions.Count -ne 1)) {
        throw "Unexpected project for upgrade session $($fixture.id)"
      }
      # A parent Git repository can make projectRoot differ from the recorded cwd.
      $listedDir = $matchesById[0].PSObject.Properties['workDir']
      if ($listedDir -and ($listedDir.Value -isnot [string] -or $listedDir.Value -cne $fixture.workDir)) {
        throw "Unexpected project in the global list for $($fixture.id)"
      }
      foreach ($row in $scoped.sessions) {
        if ($row.projectPath -isnot [string] -or $row.projectPath -cne $fixture.projectPath -or
            $row.workDir -isnot [string] -or $row.workDir -cne $fixture.workDir -or
            $row.workDirExists -isnot [bool] -or -not $row.workDirExists) {
          throw "Unexpected project for upgrade session $($fixture.id)"
        }
      }
    }
    $history = Invoke-RestMethod @options -Uri "$base/api/sessions/$($fixture.id)/messages?mode=full"
    $messageId = [Guid]::Empty
    if ($history.page.historyComplete -isnot [bool] -or -not $history.page.historyComplete -or
        $history.messages -isnot [array] -or $history.messages.Count -ne 1 -or
        $history.messages[0].type -isnot [string] -or $history.messages[0].type -cne 'user' -or
        $history.messages[0].id -isnot [string] -or -not [Guid]::TryParseExact($history.messages[0].id, 'D', [ref]$messageId) -or
        ($null -ne $fixture.messageId -and $history.messages[0].id -cne $fixture.messageId) -or
        ($null -eq $fixture.messageId -and $history.messages[0].id -cnotmatch '\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z') -or
        $history.messages[0].content -isnot [string] -or $history.messages[0].content -cne $fixture.content) {
      throw 'Relaunch message identity or content mismatch'
    }
    if (-not $fixture.ContainsKey('sharedProfileName')) {
      Write-SmokeDiagnostic "Reopened session $($fixture.id) and verified message $messageId"
      continue
    }
    if ($ExpectedVersion -ceq '0.7.7') {
      if ($ReadinessOnly) { continue }
      $body = @{ displayName = $fixture.sharedProfileName } | ConvertTo-Json -Compress
      $updated = Invoke-RestMethod @options -Method Put -Uri "$base/api/desktop-ui/preferences/profile" -ContentType 'application/json' -Body $body
      if ($updated.ok -isnot [bool] -or -not $updated.ok -or $updated.preferences.profile.displayName -isnot [string] -or
          $updated.preferences.profile.displayName -cne $fixture.sharedProfileName) {
        throw 'Original v0.7.7 could not save the shared UI preference'
      }
      # The published host writes collaboration in a second namespace on first use.
      $stop = Invoke-RestMethod @options -Method Post -Uri "$base/api/session-collaboration/$($fixture.id)/stop" -ContentType 'application/json' -Body '{}'
      if ($stop.ok -isnot [bool] -or -not $stop.ok) {
        throw 'Original v0.7.7 could not stop collaboration'
      }
    } else {
      $saved = Invoke-RestMethod @options -Uri "$base/api/desktop-ui/preferences/profile"
      if ($saved.profile.displayName -isnot [string] -or $saved.profile.displayName -cne $fixture.sharedProfileName) {
        throw 'Upgraded application did not load the original shared UI preference'
      }
    }
    # A lost status response must never replay the non-idempotent stop.
    while ($true) {
      try {
        $group = Invoke-RestMethod @options -Uri "$base/api/session-collaboration/$($fixture.id)/status"
        if ($group.members -isnot [array] -or $group.members.Count -ne 1 -or
            $group.members[0].sessionId -cne $fixture.id -or $group.members[0].rootSessionId -cne $fixture.id -or
            $group.members[0].state -cne 'stopped' -or $group.members[0].stopped -isnot [bool] -or -not $group.members[0].stopped -or
            $group.messages -isnot [array] -or $group.messages.Count -ne 0) {
          throw 'Expected stopped collaboration for the original shared session'
        }
        break
      } catch {
        if ((Get-Date) -ge $ReadbackDeadline) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
    Write-SmokeDiagnostic "Verified shared v0.7.7 history $($fixture.id), stopped collaboration and UI preference on v$ExpectedVersion"
  }
  if ($ExpectedVersion -cne '0.7.7') {
    foreach ($fixture in $Session) {
      $fixture['relaunchVersion'] = $status.version
      $fixture['sessionReopened'] = $true
      $fixture['contentVerified'] = $true
    }
  }
  return $status.version
}

function Invoke-InstalledApplicationSmoke {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$InstallDirectory,
    [Parameter(Mandatory = $true)][string]$IsolatedUserProfile,
    [string]$ConfigDir = (Join-Path $localAppData $productIdentity.name),
    [switch]$PreviousVersion,
    [string]$ExpectedVersion,
    $Session,
    [int]$TimeoutSeconds = 60
  )

  # v0.7.7 recorded its host port under the isolated home, independently
  # of the Local Electron profile. Leave the storage override unset on both.
  $diagnosticDir = $productIdentity.configDir
  if ($PreviousVersion) {
    $ConfigDir = Join-Path $IsolatedUserProfile '.claude'
    $diagnosticDir = 'cc-haha'
  }
  $serverStateFile = Join-Path $configDir 'desktop-server-state.json'
  $windowLog = Join-Path $testRoot 'electron-window-smoke.jsonl'
  $hostDiagnostics = Join-Path (Join-Path $configDir $diagnosticDir) 'diagnostics\electron-host.log'
  # An inherited validation session suppresses the host's port receipt.
  $launchOverrides = @(
    'APP_VERSION',
    'CC_HAHA_LOCAL_INDEX',
    'AGENTMATES_LOCAL_INDEX',
    'ECHOFLOW_LOCAL_INDEX',
    'CC_HAHA_MIGRATION_VALIDATION',
    'ECHOFLOW_MIGRATION_VALIDATION',
    'ECHOFLOW_CLAUDE_CODE_RUNTIME_CONFIG',
    'WEBVIEW2_USER_DATA_FOLDER',
    'ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG',
    'CC_HAHA_ELECTRON_WINDOW_SMOKE_LOG'
  )
  $smokeEnvironmentNames = $launchOverrides + @(
    'CLAUDE_CONFIG_DIR',
    'HOME',
    'CI',
    'NO_PROXY',
    'no_proxy'
  )
  $savedSmokeEnvironment = @{}
  foreach ($name in $smokeEnvironmentNames) {
    $savedSmokeEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
  }

  $script:launchNumber += 1
  $application = $null
  try {
    Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue
    foreach ($name in $launchOverrides) {
      [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
    # Each launch must supply its own readiness evidence, not a previous launch's files.
    foreach ($stale in @($windowLog, $serverStateFile)) {
      if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Force }
    }
    if ($PreviousVersion) {
      $env:CC_HAHA_ELECTRON_WINDOW_SMOKE_LOG = $windowLog
    } else {
      $env:ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG = $windowLog
    }
    $env:HOME = $IsolatedUserProfile
    Remove-Item Env:CI -ErrorAction SilentlyContinue
    $env:NO_PROXY = '127.0.0.1,localhost,::1'
    $env:no_proxy = '127.0.0.1,localhost,::1'

    Write-SmokeDiagnostic ("Installed application Unicode-path smoke starting: $FilePath")
    $application = Start-Process -FilePath $FilePath -PassThru
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastFailure = 'waiting for the Electron window, server state, and loopback responses'

    while ($true) {
      if ((Get-Date) -ge $deadline) {
        throw "Installed application Unicode-path smoke timed out after $TimeoutSeconds seconds: $lastFailure"
      }
      if ($application.HasExited) {
        throw "Installed application exited before readiness with process exit code $($application.ExitCode)."
      }

      $windowEvent = if (Test-Path -LiteralPath $windowLog -PathType Leaf) {
        Select-String -LiteralPath $windowLog -Encoding UTF8 -SimpleMatch -Pattern '"reason":"after-final-show"', '"reason":"storage-bootstrap:' | Select-Object -Last 1
      }
      if (-not $windowEvent) {
        $lastFailure = 'Electron did not record after-final-show'
        Start-Sleep -Milliseconds 250
        continue
      }
      if ($windowEvent.Line.Contains('"reason":"storage-bootstrap:')) {
        throw ($windowEvent.Line | ConvertFrom-Json).reason
      }

      if (-not (Test-Path -LiteralPath $serverStateFile -PathType Leaf)) {
        $lastFailure = "server state file is missing: $serverStateFile"
        Start-Sleep -Milliseconds 250
        continue
      }

      try {
        if ($Session) {
          $snapshot = $windowEvent.Line | ConvertFrom-Json
          if ($snapshot.reason -cne 'after-final-show' -or $snapshot.visible -isnot [bool] -or -not $snapshot.visible -or
              $snapshot.destroyed -isnot [bool] -or $snapshot.destroyed) {
            throw 'Waiting for a visible Electron window'
          }
        }
        $serverState = Get-Content -LiteralPath $serverStateFile -Raw | ConvertFrom-Json
        $port = $serverState.lastPort
        if (($port -isnot [int] -and $port -isnot [long]) -or $port -lt 1 -or $port -gt 65535) {
          throw "invalid server port $port"
        }
        $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
        $healthPayload = $health.Content | ConvertFrom-Json
        if ($health.StatusCode -ne 200 -or $healthPayload.status -ne 'ok') {
          throw "health returned HTTP $($health.StatusCode): $($health.Content)"
        }
        $root = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/" -TimeoutSec 2
        if ($root.StatusCode -ne 200 -or $root.Content -notmatch '<html') {
          throw "application root returned HTTP $($root.StatusCode) without HTML"
        }
        $reportedVersion = if ($ExpectedVersion) {
          $probe = @{ Port = $port; ExpectedVersion = $ExpectedVersion; Session = $Session; ExpectedConfigDir = $ConfigDir }
          Assert-UpgradeLaunch @probe -ReadinessOnly
        }
      } catch {
        $lastFailure = ([string]$_.Exception.Message) -replace '[\r\n]+', ' '
        Start-Sleep -Milliseconds 250
        continue
      }

      # Only reads belong in the readiness retry. A failed PUT or POST may already have committed.
      if ($Session -and $ExpectedVersion -ceq '0.7.7') {
        $reportedVersion = Assert-UpgradeLaunch @probe -ReadbackDeadline $deadline
      }
      if ($application.HasExited) {
        throw "Installed application exited during readiness with process exit code $($application.ExitCode)."
      }
      break
    }
  } catch {
    Write-InstalledApplicationDiagnostics -WindowLog $windowLog -HostDiagnostics $hostDiagnostics
    throw
  } finally {
    try {
      if ($null -ne $application) {
        try {
          Invoke-ProcessHelperCleanup `
            -Stage 'Installed application Unicode-path smoke cleanup' `
            -Arguments @(
              '-InstallDir', $InstallDirectory,
              '-ProcessName', [IO.Path]::GetFileName($FilePath),
              '-Action', 'KillForce',
              '-InstallerPid', [string]$PID
            ) | ForEach-Object { Write-SmokeDiagnostic ([string]$_) }
        } finally {
          try {
            if (-not $application.WaitForExit(30000)) {
              Stop-Process -Id $application.Id -Force -ErrorAction SilentlyContinue
              $null = $application.WaitForExit(5000)
              throw 'Installed application did not exit after Unicode-path smoke cleanup.'
            }
          } finally {
            $application.Dispose()
          }
        }
      }
    } finally {
      # Preserve this launch before the next launch removes its readiness log.
      foreach ($entry in @(@{ source = $windowLog; name = 'window.jsonl' }, @{ source = $hostDiagnostics; name = 'host.log' })) {
        if (Test-Path -LiteralPath $entry.source -PathType Leaf) {
          Copy-Item -LiteralPath $entry.source -Destination (Join-Path $evidenceDir "launch-$launchNumber-$($entry.name)") -ErrorAction Continue
        }
      }
      foreach ($name in $smokeEnvironmentNames) {
        $value = $savedSmokeEnvironment[$name]
        if ($null -eq $value) {
          [Environment]::SetEnvironmentVariable($name, $null, 'Process')
        } else {
          [Environment]::SetEnvironmentVariable($name, [string]$value, 'Process')
        }
      }
    }
  }
  # PowerShell emits return values before running finally. Only report a clean launch.
  Write-SmokeDiagnostic (
    "Installed application Unicode-path smoke passed (window shown; /health and / served from port $port).")
  return $reportedVersion
}

function Assert-InstallerRegistration {
  param([switch]$PreviousVersion, [switch]$SameProduct, [switch]$Removed)

  # electron-builder UUIDv5 keys for the published and current desktop app IDs.
  $key = if ($PreviousVersion -and -not $SameProduct) { '07d0e591-9bc6-566f-a3d9-c3e3d8d98e53' } else { '1be20602-0afb-5672-9589-caf881ba884d' }
  $scope = if ($AllUsers) { 'HKLM:' } else { 'HKCU:' }
  foreach ($hive in @('HKCU:', 'HKLM:')) {
    $entry = "$hive\Software\Microsoft\Windows\CurrentVersion\Uninstall\$key"
    $location = "$hive\Software\$key"
    if ($Removed -or $hive -ne $scope) {
      if ((Test-Path -LiteralPath $entry) -or (Test-Path -LiteralPath $location)) {
        throw "Unexpected installer registration under $hive for $key"
      }
      continue
    }
    $expected = if ($PreviousVersion) { $previousUninstaller } else { $uninstaller }
    if ((Get-ItemProperty -LiteralPath $entry).UninstallString -ne ('"{0}" {1}' -f $expected, $installScope) -or
        (Get-ItemProperty -LiteralPath $location).InstallLocation -ne [IO.Path]::GetDirectoryName($expected)) {
      throw "Incorrect $installScope registration for $expected"
    }
    Write-SmokeDiagnostic "Verified $installScope registration under $hive for $expected"
  }
}

function Assert-InstalledPayload {
  Assert-InstallerRegistration
  $updater = Join-Path $installDir 'resources\app-update.yml'
  if (-not (Test-Path -LiteralPath $updater -PathType Leaf) -or (Get-Item -LiteralPath $updater).Length -eq 0) {
    throw 'Installed application is missing app-update.yml'
  }
  $version = (Get-Item -LiteralPath $appExe).VersionInfo.ProductVersion
  if ($version -notin @($desktopPackage.version, "$($desktopPackage.version).0")) { throw "Unexpected installed version: $version" }
  & (Join-Path $PSScriptRoot 'windows-installer-artifacts.ps1') -ApplicationDir $installDir -Arch $Arch -ExpectedRecoverySha256 $env:ECHOFLOW_SIGNED_RECOVERY_SHA256
  if ($signed) {
    $installedBridge = Get-ChildItem -LiteralPath (Join-Path $installDir 'resources\installer-recovery') -File
    foreach ($path in @($installer, $appExe, $installedBridge.FullName)) {
      $signature = Get-AuthenticodeSignature -LiteralPath $path
      if ($null -eq $signature.SignerCertificate -or $signature.Status -notin @('Valid', 'UnknownError') -or
          ($env:REQUIRE_TRUSTED_WINDOWS_SIGNATURE -eq 'true' -and $signature.Status -ne 'Valid')) {
        throw "Installed Authenticode verification failed for $path ($($signature.Status))"
      }
    }
  }
}

function Invoke-LegacyRecoveryDiagnostic {
  $packagedBridge = if ($Arch -eq 'arm64') {
    Join-Path $installDir 'resources\installer-recovery\installer-storage-recovery-aarch64-pc-windows-msvc.exe'
  } else {
    Join-Path $installDir 'resources\installer-recovery\installer-storage-recovery-x86_64-pc-windows-msvc.exe'
  }
  if (-not (Test-Path -LiteralPath $packagedBridge -PathType Leaf)) {
    throw 'Packaged installer storage recovery runtime is missing'
  }
  $recoveryBridge = Join-Path $testRoot 'installer-storage-recovery.exe'
  Copy-Item -LiteralPath $packagedBridge -Destination $recoveryBridge
  $source = Join-Path $installDir 'CLAUDE_CONFIG_DIR'
  $settings = Join-Path $source 'settings.json'
  $ownership = Join-Path $source 'app.json'
  $target = Join-Path $localAppData $productIdentity.name
  $location = Join-Path $userProfile '.echoflow-storage\active-root.sqlite'
  if (Test-Path -LiteralPath $target) { throw 'The recovery diagnostic requires an absent destination.' }
  $ready = @(& $recoveryBridge --profile $target --install-dir $installDir)
  if ($LASTEXITCODE -ne 0 -or $ready.Count -ne 1) { throw 'Packaged recovery returned no single default-upgrade receipt' }
  $receipt = $ready[0] | ConvertFrom-Json
  if ($receipt.version -ne 1 -or $receipt.state -cne 'ready' -or $receipt.root -ne $target) {
    throw 'Packaged recovery returned a different default upgrade destination or state'
  }
  $ready[0] | Set-Content -LiteralPath (Join-Path $evidenceDir 'recovery-receipt.json') -Encoding UTF8
  New-Item -ItemType Directory -Path $source | Out-Null
  [IO.File]::WriteAllText($settings, '{"installerRecoveryFixture":true}')
  [IO.File]::WriteAllText($ownership, (@{ owner = $productIdentity.name; appId = $productIdentity.appId; schemaVersion = 1 } | ConvertTo-Json -Compress))
  $protectedFiles = @($settings, $ownership, $appExe, $uninstaller, $packagedBridge)
  $hasLocation = Test-Path -LiteralPath $location
  if ($hasLocation) { $protectedFiles += $location }
  $originalHashes = @{}
  foreach ($file in $protectedFiles) { $originalHashes[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
  $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $installParameter = if ($AllUsers) { '-PerMachineInstallDir' } else { '-PerUserInstallDir' }
  $arguments = @(
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    $recoveryHelper,
    $installParameter,
    $installDir,
    '-CandidateInstallDir',
    $installDir,
    '-UserDataDir',
    (Join-Path $appData $productIdentity.name),
    '-LocalUserDataDir',
    (Join-Path $localAppData $productIdentity.name),
    '-DesktopPackageName',
    $productIdentity.slug,
    '-LegacyDesktopPackageName',
    $productIdentity.legacyDesktopPackageNames[0],
    '-RecoveryBridge',
    $recoveryBridge,
    '-ProcessName',
    $executableName,
    '-InstallerIdentitySafety',
    'trusted-user'
  )

  Write-SmokeDiagnostic ('Packaged legacy recovery refusal diagnostic starting...')
  $other = if ($Arch -eq 'arm64') { 'x64' } else { 'arm64' }
  $wrongArch = @(& $windowsPowerShell @arguments -RecoveryArchitecture $other 2>&1)
  if ($LASTEXITCODE -ne 20 -or ($wrongArch -join ' ') -notlike '*Wrong recovery architecture*') {
    throw 'Mismatched recovery architecture did not stop the helper before execution'
  }
  $arguments += @('-RecoveryArchitecture', $Arch)
  $mutex = [Threading.Mutex]::new($false, 'Global\EchoFlowCode-InstallerStorageRecovery')
  try {
    if (-not $mutex.WaitOne(0)) { throw 'Unexpected recovery already running in isolated smoke' }
    try {
      $busy = @(& $windowsPowerShell @arguments 2>&1)
      if ($LASTEXITCODE -ne 20 -or ($busy -join ' ') -notlike '*Another installer storage recovery is in progress*') {
        throw 'Concurrent installer recovery reached discovery or the bridge'
      }
    } finally {
      $mutex.ReleaseMutex()
    }
  } finally {
    $mutex.Dispose()
  }
  # The retry must reacquire the lock and reach the independent native guard.
  $output = @(& $windowsPowerShell @arguments 2>&1)
  $exitCode = $LASTEXITCODE
  foreach ($line in $output) {
    Write-SmokeDiagnostic ([string]$line)
  }
  $expectedStop = 'Shared installer storage recovery blocked (exit 20): Installer storage recovery stopped: Storage migration blocked: Windows native'
  if ($exitCode -ne 20 -or ($output -join ' ') -notlike "*$expectedStop*") {
    throw "Packaged legacy recovery did not report a Windows native inventory refusal (helper exit $exitCode)."
  }
  Invoke-ProcessExpectFailure -FilePath $installer -Stage 'Install-contained data refusal' -ExpectedExitCode 20 -Arguments $updateArguments
  foreach ($file in $protectedFiles) {
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $originalHashes[$file]) {
      throw "Packaged legacy recovery changed a protected fixture file before refusing: $file"
    }
  }
  if (@(Get-ChildItem -LiteralPath $source -Force).Count -ne 2 -or (Test-Path -LiteralPath $target) -or
      (!$hasLocation -and (Test-Path -LiteralPath $location))) {
    throw 'Packaged legacy recovery created source, destination, or startup receipt state before refusing.'
  }
  Write-SmokeDiagnostic ('Packaged installer recovery refused at the Windows native inventory gate and preserved the install-contained source. Installed files, destination and startup receipt retained their original state.')
  $results['packaged-recovery'] = [ordered]@{
    status = 'passed'; reason = 'Default ready receipt, wrong architecture, concurrent lock, retry and packaged refusal checked.'
    evidence = "Recovery SHA-256 $($originalHashes[$packagedBridge]); exit 20 preserved the old installation and source. See recovery-receipt.json."
  }
  Remove-Item -LiteralPath $settings, $ownership -Force
  Remove-Item -LiteralPath $source
}

function New-PreviousVersionProfile {
  param([string]$Kind, [string]$Directory, [string]$Version = '0.7.7')

  $internal = Join-Path $Directory $productIdentity.configDir
  New-Item -ItemType Directory -Path $internal -Force | Out-Null
  $marker = Join-Path $Directory 'app.json'
  $sentinel = Join-Path $internal 'previous-version.json'
  $unknown = [ordered]@{ root = $Kind; nested = [ordered]@{ retain = $true; values = @(0, $false, '中文', $null) } }
  $original = @{ owner = $previousIdentity.name; appId = $previousIdentity.appId; schemaVersion = 1; previousVersion = $Version; unknown = $unknown }
  [IO.File]::WriteAllText($marker, ($original | ConvertTo-Json -Depth 8 -Compress))
  [IO.File]::WriteAllText($sentinel, (@{ version = $Version; unknown = $unknown } | ConvertTo-Json -Depth 8 -Compress))
  return @{
    kind = $Kind; version = $Version; marker = $marker; sentinel = $sentinel
    unknownJson = ($unknown | ConvertTo-Json -Depth 8 -Compress)
    markerHash = (Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash
    sentinelHash = (Get-FileHash -LiteralPath $sentinel -Algorithm SHA256).Hash
  }
}

function Assert-PreviousVersionProfile {
  param([string]$Stage, [switch]$Original, [string]$RetainedBrowserHash)

  $version = $profiles[0].version
  $legacy = $version -ceq '0.7.7'
  if ($profiles[0].kind -cne 'Local' -or $profiles[0].marker -cne (Join-Path $profileDir 'app.json')) {
    throw "Direct v$version upgrade lost the original Local profile on $Stage"
  }
  $expectedRoaming = Join-Path $env:APPDATA $productIdentity.legacyDesktopPackageNames[0]
  $roamingInternal = Join-Path $expectedRoaming $productIdentity.configDir
  if ($RetainedBrowserHash) {
    $browserFile = Join-Path $expectedRoaming 'Local Storage\leveldb\000001.log'
    if ($profileDir -cne (Join-Path $localAppData $productIdentity.storageName) -or
        $profiles.Count -ne 1 -or (Test-Path -LiteralPath (Join-Path $expectedRoaming 'app.json')) -or
        (Get-FileHash -LiteralPath $browserFile -Algorithm SHA256).Hash -ne $RetainedBrowserHash) {
      throw "Direct v$version upgrade altered the retained browser profile on $Stage"
    }
  } elseif ($legacy -and ($profiles.Count -ne 2 -or $profiles[1].kind -cne 'Roaming' -or
      $profiles[1].marker -cne (Join-Path $expectedRoaming 'app.json') -or
      $profiles[1].sentinel -cne (Join-Path $roamingInternal 'previous-version.json') -or
      ([IO.File]::GetAttributes($expectedRoaming) -band [IO.FileAttributes]::ReparsePoint) -or
      ([IO.File]::GetAttributes($roamingInternal) -band [IO.FileAttributes]::ReparsePoint) -or
      @(Get-ChildItem -LiteralPath $expectedRoaming -Force).Count -ne 2 -or
      @(Get-ChildItem -LiteralPath $roamingInternal -Force).Count -ne 1)) {
    throw "Direct v$version upgrade changed retained profile $expectedRoaming on $Stage"
  } elseif (-not $legacy -and ($profiles.Count -ne 1 -or (Test-Path -LiteralPath $expectedRoaming))) {
    throw "Direct v$version upgrade created an unexpected legacy profile on $Stage"
  }
  foreach ($profile in $profiles) {
    # Only Local is the published active root. Roaming is retained in place.
    $adopted = $legacy -and $profile.kind -eq 'Local' -and -not $Original
    $identity = if ($adopted) { $productIdentity } else { $previousIdentity }
    foreach ($file in @($profile.marker, $profile.sentinel)) {
      if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) {
        throw "Direct v$version upgrade linked $file on $Stage"
      }
    }
    $markerHash = (Get-FileHash -LiteralPath $profile.marker -Algorithm SHA256).Hash
    $saved = Get-Content -LiteralPath $profile.marker -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($saved.owner -isnot [string] -or $saved.owner -cne $identity.name -or
        $saved.appId -isnot [string] -or $saved.appId -cne $identity.appId -or
        ($saved.schemaVersion -isnot [int] -and $saved.schemaVersion -isnot [long]) -or
        $saved.schemaVersion -ne 1 -or $saved.previousVersion -isnot [string] -or $saved.previousVersion -cne $version -or
        (ConvertTo-Json -InputObject $saved.unknown -Depth 8 -Compress) -cne $profile.unknownJson -or
        ((-not $adopted -or $Stage -ne 'startup') -and $markerHash -ne $profile.markerHash) -or
        (Get-FileHash -LiteralPath $profile.sentinel -Algorithm SHA256).Hash -ne $profile.sentinelHash) {
      throw "Direct v$version upgrade changed $($profile.kind) profile on $Stage"
    }
    if ($adopted -and $Stage -eq 'startup') { $profile.markerHash = $markerHash }
    Write-SmokeDiagnostic "Verified v$version $($profile.kind) $($profile.marker) on $Stage (owner $($saved.owner), unknown fields and sentinel SHA-256 $($profile.sentinelHash))"
  }
  $otherName = if ($legacy -or $RetainedBrowserHash) { $productIdentity.name } else { $productIdentity.storageName }
  foreach ($parent in @($localAppData, $appData)) {
    if (Test-Path -LiteralPath (Join-Path $parent $otherName)) {
      throw "Direct v$version upgrade split the original profile on $Stage under $parent"
    }
  }
}

function New-UpgradeSession {
  param([string]$Directory, [string]$Version, [string]$Project = (Join-Path $env:USERPROFILE 'project'))

  # Beyond MAX_SANITIZED_LENGTH both versions truncate and append a Bun hash.
  if ($Project.Length -gt 200) { throw 'Upgrade fixture project exceeds the 200-character short-path limit' }
  $session = @{
    workDir = $Project
    projectPath = $Project -creplace '[^a-zA-Z0-9]', '-'
    id = [Guid]::NewGuid().ToString()
    messageId = [Guid]::NewGuid().ToString()
    content = "Upgrade fixture $([Guid]::NewGuid())"
  }
  $entry = @{
    type = 'user'; sessionId = $session.id; uuid = $session.messageId; parentUuid = $null
    timestamp = '2026-01-01T00:00:01Z'; cwd = $Project; version = $Version
    isSidechain = $false; userType = 'external'; message = @{ role = 'user'; content = $session.content }
  }
  $session['relativePath'] = "projects\$($session.projectPath)\$($session.id).jsonl"
  $session['file'] = Join-Path $Directory $session.relativePath
  New-Item -ItemType Directory -Path $Project, ([IO.Path]::GetDirectoryName($session.file)) -Force | Out-Null
  [IO.File]::WriteAllText($session.file, ($entry | ConvertTo-Json -Compress) + [Environment]::NewLine)
  $session['sha256'] = (Get-FileHash -LiteralPath $session.file -Algorithm SHA256).Hash
  return $session
}

function Get-UpgradeSessionEvidence {
  param([hashtable]$LocalSession, [hashtable]$SharedSession)

  # Only the shared session was visible to v0.7.7. Other sources have just the Local fixture.
  $session = if ($SharedSession) { $SharedSession } else { $LocalSession }
  return [ordered]@{
    sessionReopened = $session.sessionReopened; contentVerified = $session.contentVerified
    relaunchVersion = $session.relaunchVersion; sessionId = $session.id; messageId = $session.messageId; transcriptSha256 = $session.sha256
  }
}

function Assert-UpgradeTranscripts {
  param([string]$Stage, [hashtable]$Hashes)

  foreach ($file in $Hashes.Keys) {
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Hashes[$file]) {
      throw "Direct upgrade changed the transcript on ${Stage}: $file"
    }
  }
}

# The published host writes its own shared indexes. Exercise historical
# split databases and markerless Chromium state in a separate disposable home.
function Invoke-SplitProfileSmoke {
  if (-not $PreviousInstaller) {
    # A dev build can exercise an already-owned Local profile without an older installer.
    $previousVersion = $desktopPackage.version
    $previousIdentity = $productIdentity
  }
  $previousRoot = Join-Path $testRoot 'previous-version'
  $localAppData = Join-Path $previousRoot 'Local'
  $appData = Join-Path $previousRoot 'Roaming'
  $userProfile = Join-Path $previousRoot 'Home'
  $profileDir = Join-Path $localAppData $productIdentity.storageName
  $internalDir = Join-Path $profileDir $productIdentity.configDir
  $originalEnvironment = @($env:LOCALAPPDATA, $env:APPDATA, $env:USERPROFILE, $env:HOME)
  try {
    $env:LOCALAPPDATA = $localAppData
    $env:APPDATA = $appData
    $env:USERPROFILE = $userProfile
    $env:HOME = $userProfile
    # Electron resolves the Windows Roaming known folder before binding the redirected Local profile.
    New-Item -ItemType Directory -Path (Join-Path $userProfile 'AppData\Roaming') -Force | Out-Null
    $profiles = @(New-PreviousVersionProfile -Kind Local -Directory $profileDir -Version $previousVersion)
    # The old package can leave Chromium storage without an app marker alongside populated Local.
    $browser = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
    New-Item -ItemType Directory -Path "$browser\Local Storage\leveldb", "$browser\Partitions" -Force | Out-Null
    foreach ($name in @('Local State', 'Preferences', '.updaterId', 'DIPS-wal')) {
      [IO.File]::WriteAllText((Join-Path $browser $name), '{}')
    }
    $browserFile = Join-Path $browser 'Local Storage\leveldb\000001.log'
    [IO.File]::WriteAllText($browserFile, 'retained browser state')
    $browserHash = (Get-FileHash -LiteralPath $browserFile -Algorithm SHA256).Hash
    & bun --no-env-file (Join-Path $PSScriptRoot '..\..\scripts\quality-gate\package-smoke\windowsSplit.ts') $previousRoot
    if ($LASTEXITCODE -ne 0) { throw 'Could not seed the two historical Windows databases' }
    # The historical split record has no uuid. The history API generates one on each read.
    $splitSession = @{ id = '0ba36d9b-19a8-423c-b659-3b83e9ed92c1'; messageId = $null; content = 'offline' }
    $sharedHome = Join-Path $userProfile '.claude'
    # A truncated legacy appearance preference must not block the first window.
    $appearance = Join-Path $sharedHome 'appearance-state.json'
    [IO.File]::WriteAllText($appearance, '{')
    $appearanceHash = (Get-FileHash -LiteralPath $appearance -Algorithm SHA256).Hash
    $savedAppearance = Join-Path $internalDir 'migration-history\windows-split-v1\sources\appearance-state.json'
    $localAppearance = Join-Path $profileDir 'appearance-state.json'
    $sessionFile = "projects\example\$($splitSession.id).jsonl"
    $childFile = "projects\example\$($splitSession.id)\subagents\agent-1.jsonl"
    $hashes = @{}
    foreach ($relativePath in @($sessionFile, $childFile)) {
      $source = Join-Path $sharedHome $relativePath
      $hashes[$source] = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
      $hashes[(Join-Path $profileDir $relativePath)] = $hashes[$source]
      Write-SmokeDiagnostic "Split transcript $relativePath SHA-256 $($hashes[$source])"
    }
    $wal = Join-Path $sharedHome 'echoflow-code\db\index-v1.sqlite-wal'
    $walHash = (Get-FileHash -LiteralPath $wal -Algorithm SHA256).Hash
    $old = Join-Path $sharedHome 'cc-haha'
    $accepted = Join-Path $internalDir 'migration-history\windows-split-v1\accepted.json'
    foreach ($launch in @('startup', 'relaunch', 'retired-provider')) {
      if ($launch -eq 'retired-provider') {
        $receiptHash = (Get-FileHash -LiteralPath $accepted -Algorithm SHA256).Hash
        Move-Item -LiteralPath $old -Destination (Join-Path $previousRoot 'retired-provider')
      }
      $null = Invoke-InstalledApplicationSmoke -FilePath $appExe -InstallDirectory $installDir -IsolatedUserProfile $userProfile -ConfigDir $profileDir -ExpectedVersion $desktopPackage.version -Session $splitSession
      Assert-PreviousVersionProfile -Stage $launch -RetainedBrowserHash $browserHash
      if ((Get-FileHash -LiteralPath $appearance -Algorithm SHA256).Hash -ne $appearanceHash -or
          (Get-FileHash -LiteralPath $savedAppearance -Algorithm SHA256).Hash -ne $appearanceHash -or
          ((Test-Path -LiteralPath $localAppearance) -and (Get-FileHash -LiteralPath $localAppearance -Algorithm SHA256).Hash -eq $appearanceHash)) {
        throw "Windows split storage lost or published a truncated appearance file on $launch"
      }
      Assert-UpgradeTranscripts -Stage $launch -Hashes $hashes
      $saved = Get-Content -LiteralPath (Join-Path $internalDir 'providers.json') -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($saved.activeId -cne 'active' -or $saved.providers.id -cnotcontains 'older' -or
          (Get-FileHash -LiteralPath $wal -Algorithm SHA256).Hash -ne $walHash -or
          (Test-Path -LiteralPath (Join-Path $profileDir 'projects\example\unrelated.jsonl'))) {
        throw 'Windows split storage failed provider, project isolation or original WAL verification'
      }
      Write-SmokeDiagnostic "Verified split profile on $launch with active and imported providers, parent and subagent transcript hashes, retained WAL SHA-256 $walHash"
    }
    if ((Test-Path -LiteralPath $old) -or (Get-FileHash -LiteralPath $accepted -Algorithm SHA256).Hash -ne $receiptHash) {
      throw 'Restart recreated the retired provider directory or replaced the accepted snapshot receipt'
    }
    $results['accepted-split-restart'] = [ordered]@{
      status = 'passed'; reason = 'Installed desktop reopened the saved session after the old provider directory was moved away.'
      evidence = "Window, server, providers, transcripts and WAL verified on three starts. Accepted receipt SHA-256 $receiptHash"
    }
  } finally {
    $env:LOCALAPPDATA = $originalEnvironment[0]
    $env:APPDATA = $originalEnvironment[1]
    $env:USERPROFILE = $originalEnvironment[2]
    $env:HOME = $originalEnvironment[3]
  }
}

function Invoke-PreviousVersionUpgrade {
  $previousRoot = Join-Path $testRoot 'launched-version'
  $localAppData = Join-Path $previousRoot 'Local'
  $userProfile = Join-Path $previousRoot 'Home'
  $appData = Join-Path $previousRoot 'Roaming'
  $previousVersion = $previousPackage.version
  if ($previousPackage.legacy) {
    $previousInstallDir = Join-Path $testRoot '旧'
    $previousIdentity = @{ name = $productIdentity.storageName; appId = 'com.echoflow.code.desktop' }
    $profileDir = Join-Path $localAppData $productIdentity.storageName
    $previousExe = Join-Path $previousInstallDir "$($productIdentity.storageName).exe"
    $previousUninstaller = Join-Path $previousInstallDir "Uninstall $($productIdentity.storageName).exe"
  } else {
    $previousIdentity = $productIdentity
    # Use the final product subdirectory expected by the assisted installer.
    $previousInstallDir = Join-Path $testRoot "旧\$($productIdentity.name)"
    $profileDir = Join-Path $localAppData $productIdentity.name
    $previousExe = Join-Path $previousInstallDir "$($productIdentity.name).exe"
    $previousUninstaller = Join-Path $previousInstallDir "Uninstall $($productIdentity.name).exe"
  }
  $installDir = Join-Path $testRoot "升级\$($productIdentity.name)"
  $appExe = Join-Path $installDir "$($productIdentity.name).exe"
  $uninstaller = Join-Path $installDir "Uninstall $($productIdentity.name).exe"
  $roamingDir = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
  New-Item -ItemType Directory -Path $localAppData, $appData, $userProfile -Force | Out-Null
  $env:APPDATA = $appData
  $env:LOCALAPPDATA = $localAppData
  $env:USERPROFILE = $userProfile
  $env:HOME = $userProfile
  $projectDir = $null
  $upgradeFailed = $false
  try {
    Write-SmokeDiagnostic "Selected v$previousVersion $Arch SHA-256 $PreviousInstallerSha256"
    $setupArguments = @('/S', $installScope, "/D=$previousInstallDir")
    try {
      Invoke-CheckedProcess -FilePath $PreviousInstaller -Stage "Original v$previousVersion install" -Arguments $setupArguments
    } catch {
      # Retry only a pristine v0.7.7 stub crash, before setup has created any state.
      $details = $_.Exception.Data
      if (-not $previousPackage.legacy -or $details['ExitCode'] -ne -1073741819 -or !$details['ProcessId']) { throw }
      if ((Test-Path -LiteralPath $previousInstallDir) -or
          (Get-ChildItem -LiteralPath $previousRoot -Recurse -File -Force -ErrorAction Stop) -or
          (Get-CimInstance Win32_Process -Filter "ParentProcessId = $($details['ProcessId'])" -ErrorAction Stop)) { throw }
      Assert-InstallerRegistration -PreviousVersion -Removed
      Assert-InstallerRegistration -Removed
      if ((Get-FileHash -LiteralPath $PreviousInstaller -Algorithm SHA256).Hash -ne $PreviousInstallerSha256 -or
          (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $ExpectedInstallerSha256) { throw }
      Invoke-CheckedProcess -FilePath $PreviousInstaller -Stage 'Original v0.7.7 install retry' -Arguments $setupArguments
    }
    Assert-WindowsInstallerBinary -Path $previousExe -Arch $Arch
    $updater = Join-Path $previousInstallDir 'resources\app-update.yml'
    if ((Get-Item -LiteralPath $previousExe).VersionInfo.ProductVersion -notin @($previousVersion, "$previousVersion.0") -or
        (Get-Item -LiteralPath $updater).Length -eq 0 -or (Get-Item -LiteralPath $previousUninstaller).Length -eq 0) {
      throw 'Original installation version, uninstaller or updater configuration mismatch'
    }
    Assert-InstallerRegistration -PreviousVersion -SameProduct:(-not $previousPackage.legacy)
    Write-SmokeDiagnostic "Original v$previousVersion application $previousExe SHA-256 $((Get-FileHash -LiteralPath $previousExe -Algorithm SHA256).Hash)"
    $profiles = @(
      New-PreviousVersionProfile -Kind Local -Directory $profileDir -Version $previousVersion
      if ($previousPackage.legacy) {
        New-PreviousVersionProfile -Kind Roaming -Directory $roamingDir -Version $previousVersion
      }
    )
    # The project path is repeated in the transcript name. Keep it short enough for Windows PowerShell.
    $projectParent = [IO.Path]::GetTempPath()
    if ($env:RUNNER_TEMP -and $env:RUNNER_TEMP.Length -lt $projectParent.Length -and
        $env:RUNNER_TEMP -match '^[A-Za-z]:[\\/]' -and (Test-Path -LiteralPath $env:RUNNER_TEMP -PathType Container)) {
      $projectParent = $env:RUNNER_TEMP
    }
    $projectDir = New-Item -ItemType Directory -Path (Join-Path $projectParent ([IO.Path]::GetRandomFileName()))
    $session = New-UpgradeSession -Directory $profileDir -Version $previousVersion -Project $projectDir.FullName
    $transcriptHashes = @{ $session.file = $session.sha256 }
    $sharedSession = $null
    if ($previousPackage.legacy) {
      # v0.7.7 stored sessions in the shared home even with Electron bound to Local.
      $sharedSession = New-UpgradeSession -Directory (Join-Path $userProfile '.claude') -Version $previousVersion -Project $projectDir.FullName
      $sharedSession['sharedProfileName'] = "Upgrade $($sharedSession.id)"
      $transcriptHashes[$sharedSession.file] = $sharedSession.sha256
      $transcriptHashes[(Join-Path $profileDir $sharedSession.relativePath)] = $sharedSession.sha256
    }
    Assert-PreviousVersionProfile -Stage 'fixture' -Original
    $previousReportedVersion = Invoke-InstalledApplicationSmoke -FilePath $previousExe -InstallDirectory $previousInstallDir -IsolatedUserProfile $userProfile -ConfigDir $profileDir -PreviousVersion:($previousPackage.legacy) -ExpectedVersion $previousVersion -Session $sharedSession
    Assert-PreviousVersionProfile -Stage 'original startup' -Original
    $upgradeArguments = @('--updated', '/S', $installScope, "/D=$installDir")
    if ($previousPackage.legacy) {
      # A third profile cannot be mistaken for the recognized Local/Roaming pair.
      $conflictingRoot = Join-Path $appData $productIdentity.slug
      New-Item -ItemType Directory -Path $conflictingRoot | Out-Null
      $conflictingSettings = Join-Path $conflictingRoot 'settings.json'
      [IO.File]::WriteAllText($conflictingSettings, '{"retain":true}')
      Invoke-ProcessExpectFailure -FilePath $installer -Stage 'Conflicting Windows application profiles' -ExpectedExitCode 20 -Arguments $upgradeArguments
      if ([IO.File]::ReadAllText($conflictingSettings) -cne '{"retain":true}' -or
          -not (Test-Path -LiteralPath $previousExe -PathType Leaf) -or
          -not (Test-Path -LiteralPath $previousUninstaller -PathType Leaf) -or (Test-Path -LiteralPath $appExe)) {
        throw 'Profile conflict changed installed applications or settings'
      }
      Assert-PreviousVersionProfile -Stage 'conflict' -Original
      Remove-Item -LiteralPath $conflictingSettings
      Remove-Item -LiteralPath $conflictingRoot
    }
    try {
      $upgrade = @{ FilePath = $installer; ObserveOldUninstaller = $true; Arguments = $upgradeArguments }
      if ($previousPackage.legacy) {
        Invoke-CheckedProcess @upgrade -Stage 'Direct v0.7.7 upgrade' -ExpectedOldUninstaller $previousUninstaller
      } else {
        Invoke-CheckedProcess @upgrade -Stage "Direct v$previousVersion upgrade" -ExpectedOldUninstaller $previousUninstaller
      }
    } catch {
      # A refusal must preserve both profiles. Keep the setup error primary.
      try { Assert-PreviousVersionProfile -Stage 'failed upgrade' -Original }
      catch { Write-SmokeDiagnostic "Profile verification after failure: $($_.Exception.Message)" }
      throw
    }
    if ((Test-Path -LiteralPath $previousExe) -or (Test-Path -LiteralPath $previousUninstaller)) {
      throw "Direct upgrade left the original v$previousVersion installation in place"
    }
    Assert-PreviousVersionProfile -Stage 'upgrade' -Original
    if ($previousPackage.legacy) { Assert-InstallerRegistration -PreviousVersion -Removed }
    Assert-InstalledPayload
    foreach ($launch in @('startup', 'relaunch')) {
      $reopen = @(
        if ($sharedSession) { $sharedSession }
        if ($launch -eq 'relaunch') { $session }
      )
      $reportedVersion = Invoke-InstalledApplicationSmoke -FilePath $appExe -InstallDirectory $installDir -IsolatedUserProfile $userProfile -ConfigDir $profileDir -ExpectedVersion $desktopPackage.version -Session $reopen
      if ($launch -eq 'startup') { $upgradedVersion = $reportedVersion }
      Assert-PreviousVersionProfile -Stage $launch
      Assert-UpgradeTranscripts -Stage $launch -Hashes $transcriptHashes
    }
    Invoke-SplitProfileSmoke
  } catch {
    $upgradeFailed = $true
    Write-SmokeDiagnostic "Direct upgrade failed: $($_.Exception.Message)"
    throw
  } finally {
    try {
      if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
        Invoke-CheckedProcess -FilePath (Copy-SmokeUninstaller $uninstaller) -Stage 'Remove upgraded fixture' -Arguments @('/S', '/KEEP_APP_DATA', $installScope, "_?=$installDir") -TimeoutSeconds 120
      }
      if (Test-Path -LiteralPath $previousUninstaller -PathType Leaf) {
        Invoke-CheckedProcess -FilePath (Copy-SmokeUninstaller $previousUninstaller) -Stage 'Remove original fixture' -Arguments @('/S', '/KEEP_APP_DATA', $installScope, "_?=$previousInstallDir") -TimeoutSeconds 120
      }
    } catch {
      $script:cleanupFailure = [string]$_.Exception.Message
      $results['cleanup'] = [ordered]@{ status = 'failed'; reason = $script:cleanupFailure; evidence = 'Direct upgrade fixture uninstall failed.' }
      if (-not $upgradeFailed) { throw }
    } finally {
      if ($projectDir) { $projectDir.Delete() }
    }
  }
  if (Test-Path -LiteralPath $appExe) { throw 'Uninstall left the upgraded executable in place' }
  Assert-InstallerRegistration -Removed
  Assert-PreviousVersionProfile -Stage 'uninstall'
  Assert-UpgradeTranscripts -Stage 'uninstall' -Hashes $transcriptHashes
  $results['previous-version-upgrade'] = [ordered]@{
    status = 'passed'; reason = "v$previousVersion $installScope original launch, direct NSIS upgrade to v$($desktopPackage.version), two candidate launches and uninstall."
    source = $previousPackage; sentinelSha256 = $profiles[0].sentinelHash; launches = 2; standardUser = -not (Test-IsProcessElevated)
    schemaVersion = 1; target = "windows-$Arch"; nativeArch = $Arch; releaseSha = $env:RELEASE_SHA
    runId = [long]$env:GITHUB_RUN_ID; runAttempt = [long]$env:GITHUB_RUN_ATTEMPT
    previousVersion = $previousPackage.version; previousSha256 = $previousPackage.sha256
    previousReportedVersion = $previousReportedVersion
    installerSha256 = $installerHash; upgradedVersion = $upgradedVersion
    evidence = "Source SHA-256 $PreviousInstallerSha256. Verified final old uninstaller and setup exited 0, retained profile markers and sentinels, reopened the original session and checked its message. See launch logs and diagnostics.log."
  } + (Get-UpgradeSessionEvidence -LocalSession $session -SharedSession $sharedSession)
}

function Invoke-LegacyStartupRefusal {
  # Watch only the error dialog owned by this launch. No desktop session may
  # open on an unowned root or with an unqualified native inventory.
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type -Name StorageDialog -Namespace InstallerSmoke -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    public static bool Confirm(IntPtr window) {
      const uint TDM_CLICK_BUTTON = 0x0400 + 102;
      const int IDOK = 1;
      return PostMessageW(window, TDM_CLICK_BUTTON, new IntPtr(IDOK), IntPtr.Zero);
    }
'@
  $marker = Join-Path $legacyPortable 'app.json'
  foreach ($ownership in @('unmarked', 'owned')) {
    if ($ownership -eq 'owned') {
      [IO.File]::WriteAllText($marker, (@{ owner = $productIdentity.name; appId = $productIdentity.appId; schemaVersion = 1 } | ConvertTo-Json -Compress))
    }
    $reason = if ($ownership -eq 'owned') { 'Storage migration blocked: Windows native' } else { 'Unproven or future storage ownership' }
    foreach ($attempt in 1, 2) {
      $application = Start-Process -FilePath $appExe -PassThru
      try {
        $null = $application.Handle
        $deadline = [DateTime]::UtcNow.AddSeconds(60)
        $owner = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $application.Id)
        $dialogHandle = [IntPtr]::Zero
        $message = ''
        do {
          if ($application.WaitForExit(250)) { throw 'Legacy launch exited without the expected storage diagnostic' }
          $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $owner)
          foreach ($dialog in $windows) {
            $controls = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
            $message = $dialog.Current.Name + ' ' + (@($controls | ForEach-Object { $_.Current.Name }) -join ' ')
            if (-not $message.Contains('Data directory unavailable') -or -not $message.Contains($reason)) { continue }
            $dialogHandle = [IntPtr]$dialog.Current.NativeWindowHandle
            break
          }
        } until ($dialogHandle -ne [IntPtr]::Zero -or [DateTime]::UtcNow -ge $deadline)
        if ($dialogHandle -eq [IntPtr]::Zero) {
          throw "Expected $ownership storage refusal dialog is missing. Observed: $($message.Substring(0, [Math]::Min($message.Length, 400)))"
        }
        if (-not [InstallerSmoke.StorageDialog]::Confirm($dialogHandle) -or
            -not $application.WaitForExit(10000) -or $application.ExitCode -ne 1) {
          throw 'Legacy storage refusal did not exit cleanly with code 1'
        }
      } finally {
        if (-not $application.HasExited) { $application.Kill() }
        $application.Dispose()
      }
      if ((Get-FileHash -LiteralPath $legacyModeFile -Algorithm SHA256).Hash -ne $legacyModeHash -or
          [IO.File]::ReadAllText($legacySentinelFile) -cne 'legacy-profile-must-survive' -or
          (Test-Path -LiteralPath (Join-Path $legacyPortable 'desktop-server-state.json')) -or
          (Test-Path -LiteralPath (Join-Path $localAppData $productIdentity.name))) {
        throw "Legacy profile changed after $ownership refusal on attempt $attempt"
      }
      Write-SmokeDiagnostic "Legacy $ownership attempt $attempt refused with exit 1 and preserved selection and sentinel."
    }
  }
  $results['legacy-profile-refusal'] = [ordered]@{
    status = 'passed'; reason = 'Unmarked and owned legacy directories refused on startup and retry.'
    evidence = 'Storage diagnostics, exit 1, unchanged pointer and sentinel, no new server state.'
  }
}

function Invoke-NoClrProfileSmoke {
  $profiles = [ordered]@{
    Local = Join-Path $localAppData $productIdentity.name
    Roaming = Join-Path $appData $productIdentity.name
    LocalPackage = Join-Path $localAppData $productIdentity.slug
    RoamingPackage = Join-Path $appData $productIdentity.slug
    LocalLegacy = Join-Path $localAppData $productIdentity.legacyDesktopPackageNames[0]
    RoamingLegacy = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
  }
  $backupRoot = Join-Path $testRoot 'saved-profile-fixtures'
  New-Item -ItemType Directory -Path $backupRoot | Out-Null
  $savedProfiles = @()
  $fixtureProfiles = @()
  $savedClr = $env:COMPLUS_Version
  try {
    foreach ($kind in $profiles.Keys) {
      if (Test-Path -LiteralPath $profiles[$kind]) {
        Move-Item -LiteralPath $profiles[$kind] -Destination (Join-Path $backupRoot $kind)
        $savedProfiles += $kind
      }
    }
    $fixtureProfiles = @($profiles.Values)
    # Match JSON.stringify(value, null, 2): LF, UTF-8 without BOM, no final newline.
    $defaultMode = "{`n  `"mode`": `"default`",`n  `"portable_dir`": null`n}"
    $utf8 = New-Object Text.UTF8Encoding($false)
    $elevated = Test-IsProcessElevated
    if ($elevated) {
      $results['packaged-profile-no-clr'] = [ordered]@{ status = 'unexercised'; reason = 'Elevated runner cannot qualify the profile-specific branches.'; evidence = 'Native NSIS fixtures are function-level evidence, not packaged trusted-user validation.' }
      $script:activeCheck = 'elevated-refusal-no-clr'
    } else {
      $results['elevated-refusal-no-clr'] = [ordered]@{ status = 'unexercised'; reason = 'Runner is not elevated.'; evidence = 'This run exercises packaged trusted-user profile branches instead.' }
      $script:activeCheck = 'packaged-profile-no-clr'
    }
    $completedCases = 0
    if ($elevated) {
      Write-SmokeDiagnostic ('UNEXERCISED: packaged profile-specific success and refusal branches on this elevated runner. These cases verify installer refusal and preservation of the fixture files; native NSIS fixtures are separate function-level evidence, not packaged trusted-user validation.')
    }
    foreach ($kind in @('Local', 'Roaming')) {
      foreach ($scenario in @('default-absent-other', 'default-empty-other', 'default-implicit', 'default-implicit-empty-other', 'dual-root', 'other-root-content', 'portable-mode', 'bad-mode', 'journal', 'legacy-profile', 'package-profile')) {
        foreach ($profile in $fixtureProfiles) {
          if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force }
        }
        $selected = $profiles[$kind]
        $other = if ($kind -eq 'Local') { $profiles.Roaming } else { $profiles.Local }
        New-Item -ItemType Directory -Path $selected -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path $selected 'app-mode.json'), $defaultMode, $utf8)
        [IO.File]::WriteAllText((Join-Path $selected 'sentinel.txt'), 'must-survive-failed-upgrade', $utf8)
        switch ($scenario) {
          'default-empty-other' { New-Item -ItemType Directory -Path $other -Force | Out-Null }
          { $_ -in @('default-implicit', 'default-implicit-empty-other') } {
            Remove-Item -LiteralPath (Join-Path $selected 'app-mode.json')
            [IO.File]::WriteAllText((Join-Path $selected 'preferences.json'), '{"theme":"dark"}', $utf8)
            [IO.File]::WriteAllText((Join-Path $selected 'window-state.json'), '{"width":1000}', $utf8)
            if ($scenario -eq 'default-implicit-empty-other') { New-Item -ItemType Directory -Path $other -Force | Out-Null }
          }
          { $_ -in @('legacy-profile', 'package-profile') } {
            $suffix = if ($scenario -eq 'legacy-profile') { 'Legacy' } else { 'Package' }
            $alias = $profiles["$kind$suffix"]
            New-Item -ItemType Directory -Path $alias -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $alias 'app-mode.json'), $defaultMode, $utf8)
          }
          'dual-root' {
            New-Item -ItemType Directory -Path $other -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $other 'app-mode.json'), $defaultMode, $utf8)
          }
          'other-root-content' {
            New-Item -ItemType Directory -Path (Join-Path $other 'Cache') -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $other 'Cache\keep'), 'not provably empty', $utf8)
          }
          'portable-mode' { [IO.File]::WriteAllText((Join-Path $selected 'app-mode.json'), '{"mode":"portable","portable_dir":null}', $utf8) }
          'bad-mode' { [IO.File]::WriteAllText((Join-Path $selected 'app-mode.json'), '{broken', $utf8) }
          'journal' { [IO.File]::WriteAllText((Join-Path $selected 'data-migration-v1.json'), '{"version":1,"status":{"stage":"completed"}}', $utf8) }
        }
        $before = @(Get-ChildItem -LiteralPath @($fixtureProfiles | Where-Object { Test-Path -LiteralPath $_ }) -Recurse -File -Force -ErrorAction Stop | ForEach-Object {
          "$($_.FullName)|$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
        } | Sort-Object)
        $exeHash = (Get-FileHash -LiteralPath $appExe -Algorithm SHA256).Hash
        Clear-InstallerFallbackProcesses -Context "Before no-CLR $kind-only $scenario reinstall"
        Write-SmokeDiagnostic ("No-CLR profile fixture: $kind-only $scenario")
        $env:COMPLUS_Version = 'v0.0.0-test-invalid-clr'
        if (Test-IsProcessElevated) {
          Invoke-ProcessExpectFailure -FilePath $installer -Stage 'Elevated installer refusal without CLR' -ExpectedExitCode 20 -Arguments $updateArguments
        } elseif ($scenario -like 'default-*') {
          Invoke-CheckedProcess -FilePath $installer -Stage 'Trusted-user default-mode reinstall without CLR' -Arguments $updateArguments
        } else {
          Invoke-ProcessExpectFailure -FilePath $installer -Stage "No-CLR $kind $scenario refusal" -ExpectedExitCode 20 -Arguments $updateArguments
        }
        $env:COMPLUS_Version = $savedClr
        $after = @(Get-ChildItem -LiteralPath @($fixtureProfiles | Where-Object { Test-Path -LiteralPath $_ }) -Recurse -File -Force -ErrorAction Stop | ForEach-Object {
          "$($_.FullName)|$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
        } | Sort-Object)
        if ($before.Count -ne $after.Count -or $null -ne (Compare-Object $before $after -CaseSensitive)) {
          throw "No-CLR $kind $scenario changed profile fixtures or sentinels."
        }
        if (-not (Test-Path -LiteralPath $appExe -PathType Leaf) -or (Get-FileHash -LiteralPath $appExe -Algorithm SHA256).Hash -ne $exeHash) {
          throw "Reinstall removed the application executable or changed its bytes: $appExe"
        }
        $completedCases += 1
      }
    }
    $results[$script:activeCheck] = [ordered]@{ status = 'passed'; reason = "All $completedCases Local/Roaming cases completed."; evidence = 'Expected installer exit codes, unchanged fixture hashes and executable hash; see diagnostics.log and transcript.log.' }
    $script:activeCheck = 'packaged-smoke'
  } finally {
    $env:COMPLUS_Version = $savedClr
    foreach ($profile in $fixtureProfiles) {
      if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force }
    }
    foreach ($kind in $savedProfiles) {
      Move-Item -LiteralPath (Join-Path $backupRoot $kind) -Destination $profiles[$kind]
    }
  }
}

try {
  Assert-InstallerRegistration -Removed
  Assert-InstallerRegistration -PreviousVersion -Removed
  Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:ECHOFLOW_APP_PORTABLE_DIR -ErrorAction SilentlyContinue
  Remove-Item Env:CC_HAHA_APP_PORTABLE_DIR -ErrorAction SilentlyContinue
  if ($PreviousInstaller) {
    $activeCheck = 'previous-version-upgrade'
    Invoke-PreviousVersionUpgrade
    $activeCheck = 'packaged-smoke'
  } else {
    $results['previous-version-upgrade'].reason = 'Previous installer and candidate receipt digests were not supplied.'
  }
  New-Item -ItemType Directory -Path $appData, $localAppData, $userProfile -Force | Out-Null
  $env:APPDATA = $appData
  $env:LOCALAPPDATA = $localAppData
  $env:USERPROFILE = $userProfile
  $env:HOME = $userProfile

  # Baseline before anything here starts a process. Whatever this prints was put
  # there by earlier steps of the job or by the runner image, and it is exactly
  # what the no-CLR stages would misattribute to themselves.
  Write-InstallerFallbackProcessDiagnostic -Context 'Runner baseline before fresh install'

  if ($AllUsers) {
    $freshArguments = @('/S', '/allusers', "/D=$installDir")
    $updateArguments = @('--updated', '/S', '/allusers', "/D=$installDir")
  } else {
    $freshArguments = @('/S', '/currentuser', "/D=$installDir")
    $updateArguments = @('--updated', '/S', '/currentuser', "/D=$installDir")
  }
  Invoke-CheckedProcess -FilePath $installer -Stage 'Fresh install' -Arguments $freshArguments
  if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) {
    throw "Fresh install did not create the application executable: $appExe"
  }
  Assert-InstalledPayload
  Invoke-InstalledApplicationSmoke `
    -FilePath $appExe `
    -InstallDirectory $installDir `
    -IsolatedUserProfile $userProfile
  $freshStorage = Join-Path $localAppData $productIdentity.name
  $freshSentinel = Join-Path $freshStorage 'fresh-profile-sentinel.txt'
  [IO.File]::WriteAllText($freshSentinel, 'fresh-profile-must-survive')
  $obsoleteFile = Join-Path $installDir 'resources\obsolete-smoke-file.txt'
  [IO.File]::WriteAllText($obsoleteFile, 'remove-on-upgrade')
  $deepestFile = Get-ChildItem -LiteralPath $installDir -File -Recurse -Force |
    Sort-Object { $_.FullName.Length } -Descending | Select-Object -First 1
  Write-SmokeDiagnostic "Longest installed path ($($deepestFile.FullName.Length) characters): $($deepestFile.FullName)"
  Invoke-CheckedProcess -FilePath $installer -Stage 'Default profile upgrade' -ObserveOldUninstaller -ExpectedOldUninstaller $uninstaller -Arguments $updateArguments
  if (Test-Path -LiteralPath $obsoleteFile) {
    throw 'Default profile upgrade left an obsolete file in the installation directory.'
  }
  Assert-InstalledPayload
  Invoke-InstalledApplicationSmoke `
    -FilePath $appExe `
    -InstallDirectory $installDir `
    -IsolatedUserProfile $userProfile
  if ([IO.File]::ReadAllText($freshSentinel) -cne 'fresh-profile-must-survive') {
    throw 'The fresh install changed its default profile sentinel on second launch.'
  }
  Write-SmokeDiagnostic ('Fresh default profile retained its sentinel on second launch.')
  if (-not $PreviousInstaller) {
    $activeCheck = 'accepted-split-restart'
    Invoke-SplitProfileSmoke
    $activeCheck = 'packaged-smoke'
  }
  Move-Item -LiteralPath $freshStorage -Destination (Join-Path $testRoot 'fresh-storage')
  $activeCheck = 'packaged-recovery'
  Invoke-LegacyRecoveryDiagnostic
  $activeCheck = 'packaged-smoke'

  $legacyProfile = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
  $legacyPortable = Join-Path $userProfile 'legacy portable data'
  New-Item -ItemType Directory -Path $legacyProfile, $legacyPortable -Force | Out-Null
  $legacyModeFile = Join-Path $legacyProfile 'app-mode.json'
  [IO.File]::WriteAllText($legacyModeFile, (@{ mode = 'portable'; portable_dir = $legacyPortable } | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
  $legacyModeHash = (Get-FileHash -LiteralPath $legacyModeFile -Algorithm SHA256).Hash
  $legacySentinelFile = Join-Path $legacyPortable 'profile-sentinel.txt'
  [IO.File]::WriteAllText($legacySentinelFile, 'legacy-profile-must-survive')

  Invoke-CheckedProcess -FilePath $installer -Stage 'Legacy-package profile reinstall' -Arguments $updateArguments
  if ((Get-FileHash -LiteralPath $legacyModeFile -Algorithm SHA256).Hash -ne $legacyModeHash -or
      [IO.File]::ReadAllText($legacySentinelFile) -ne 'legacy-profile-must-survive') {
    throw 'Legacy-package profile reinstall changed its persisted pointer or sentinel.'
  }
  foreach ($profileRoot in @($appData, $localAppData)) {
    foreach ($name in @($productIdentity.name, $productIdentity.slug, $productIdentity.legacyDesktopPackageNames[0])) {
      $candidate = Join-Path $profileRoot $name
      if ($candidate -ne $legacyProfile -and (Test-Path -LiteralPath $candidate)) {
        $state = @(Get-ChildItem -LiteralPath $candidate -Force | Where-Object { $_.Name -cnotin @('Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'Crashpad', 'logs') })
        if ($state.Count -gt 0) { throw "Legacy-package profile reinstall created competing state: $candidate" }
      }
    }
  }
  $results['legacy-profile-startup'] = [ordered]@{ status = 'unexercised'; reason = 'Windows native per-PID inventory is not qualified for legacy migration. The unmarked portable fixture also lacks ownership evidence.'; evidence = 'Packaged reinstall preserved the pointer and sentinel.' }
  Write-SmokeDiagnostic ('UNEXERCISED: legacy-package profile startup and relaunch require portable-root ownership and qualified Windows native inventory. Packaged reinstall preserved the pointer and sentinel.')
  $activeCheck = 'legacy-profile-refusal'
  Invoke-LegacyStartupRefusal
  $activeCheck = 'packaged-smoke'

  $processProbeSource = Join-Path $env:SystemRoot 'System32\ping.exe'
  $siblingDir = "$installDir Tools"
  $siblingProbe = Join-Path $siblingDir $executableName
  New-Item -ItemType Directory -Path $siblingDir -Force | Out-Null
  Copy-Item -LiteralPath $processProbeSource -Destination $siblingProbe
  $siblingProcess = Start-Process -FilePath $siblingProbe -ArgumentList @('-t', '127.0.0.1') -PassThru
  Start-Sleep -Milliseconds 500
  Invoke-CheckedProcess -FilePath $installer -Stage 'Sibling-prefix process reinstall' -Arguments $updateArguments
  if ($siblingProcess.HasExited) {
    throw 'Sibling-prefix process was mistaken for an install-directory process.'
  }
  Write-SmokeDiagnostic ('Sibling-prefix process remains running after reinstall.')

  $installProbe = Join-Path $installDir 'install-process-probe.exe'
  Copy-Item -LiteralPath $processProbeSource -Destination $installProbe
  $installProcess = Start-Process -FilePath $installProbe -ArgumentList @('-t', '127.0.0.1') -PassThru
  Start-Sleep -Milliseconds 500
  Invoke-ProcessHelperExpectExit `
    -Stage 'Install-directory process detection' `
    -ExpectedExitCode 0 `
    -Arguments @(
      '-InstallDir', $installDir,
      '-ProcessName', $executableName,
      '-Action', 'Find',
      '-InstallerPid', [string]$PID
    )
  Invoke-CheckedProcess -FilePath $installer -Stage 'Install-directory process reinstall' -Arguments $updateArguments
  if (-not $installProcess.HasExited) {
    throw 'Install-directory process was not terminated before reinstall.'
  }

  Stop-Process -Id $siblingProcess.Id -Force
  $siblingProcess.WaitForExit()
  $siblingProcess.Dispose()
  $siblingProcess = $null

  Clear-InstallerFallbackProcesses -Context 'Before no-CLR external bundled-helper process reinstall'
  $bundledHelperProbe = Join-Path $siblingDir 'OpenConsole.exe'
  Copy-Item -LiteralPath $processProbeSource -Destination $bundledHelperProbe
  $bundledHelperProcess = Start-Process -FilePath $bundledHelperProbe -ArgumentList @('-t', '127.0.0.1') -PassThru
  Start-Sleep -Milliseconds 500
  $env:COMPLUS_Version = 'v0.0.0-test-invalid-clr'
  Invoke-ProcessExpectFailure -FilePath $installer -Stage 'No-CLR external bundled-helper process reinstall' -ExpectedExitCode 22 -Arguments $updateArguments
  if ($bundledHelperProcess.HasExited) {
    throw 'No-CLR exact-image fallback terminated an external bundled-helper process.'
  }
  Remove-Item Env:COMPLUS_Version -ErrorAction SilentlyContinue
  Stop-Process -Id $bundledHelperProcess.Id -Force
  $bundledHelperProcess.WaitForExit()
  $bundledHelperProcess.Dispose()
  $bundledHelperProcess = $null

  Invoke-NoClrProfileSmoke

  $legacyDir = Join-Path $installDir 'CLAUDE_CONFIG_DIR'
  $legacySentinel = Join-Path $legacyDir 'settings.json'
  New-Item -ItemType Directory -Path $legacyDir -Force | Out-Null
  Set-Content -LiteralPath $legacySentinel -Value 'must-survive-failed-upgrade' -NoNewline
  # Same reason as the stage above: this one also expects 20, so it has to start
  # from a field where nothing matches the name list. The preceding installer run
  # can leave its own uninstaller helper behind briefly.
  Clear-InstallerFallbackProcesses -Context 'Before no-CLR portable reinstall'
  $env:COMPLUS_Version = 'v0.0.0-test-invalid-clr'
  Invoke-ProcessExpectFailure -FilePath $installer -Stage 'Portable reinstall without CLR' -ExpectedExitCode 20 -Arguments $updateArguments
  Remove-Item Env:COMPLUS_Version -ErrorAction SilentlyContinue
  if ((Get-Content -LiteralPath $legacySentinel -Raw) -ne 'must-survive-failed-upgrade') {
    throw 'Portable reinstall without CLR modified legacy data instead of failing closed.'
  }

  $results['packaged-smoke'] = [ordered]@{ status = 'passed'; reason = 'All reached packaged smoke assertions completed.'; evidence = 'Two default-profile Unicode-path launches with fresh loopback readiness, sentinel preservation, and process/refusal checks. Profile-specific no-CLR coverage is reported separately.' }
  Write-SmokeDiagnostic ('Windows installer smoke execution passed; consult result.json for passed/failed/unexercised coverage.')
} catch {
  $failure = [string]$_.Exception.Message
  $results[$activeCheck] = [ordered]@{ status = 'failed'; reason = $failure; evidence = 'See diagnostics.log and transcript.log and available launch logs; later assertions were not reached.' }
  throw
} finally {
  try {
  foreach ($probeProcess in @($installProcess, $siblingProcess, $bundledHelperProcess)) {
    if ($null -ne $probeProcess) {
      if (-not $probeProcess.HasExited) {
        Stop-Process -Id $probeProcess.Id -Force -ErrorAction SilentlyContinue
      }
      $probeProcess.Dispose()
    }
  }
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    # NSIS waits for the copied uninstaller when the unquoted _?= target comes last.
    Invoke-CheckedProcess -FilePath (Copy-SmokeUninstaller $uninstaller) -Stage 'Cleanup uninstall' -Arguments @('/S', '/KEEP_APP_DATA', $installScope, "_?=$installDir") -TimeoutSeconds 120
    Assert-InstallerRegistration -Removed
  }
  } catch {
    $cleanupFailure = [string]$_.Exception.Message
    $results['cleanup'] = [ordered]@{ status = 'failed'; reason = $cleanupFailure; evidence = 'See diagnostics.log and transcript.log; original smoke failure is retained separately.' }
    if (-not $failure) { throw }
  } finally {
    try {
      foreach ($name in $savedEnvironment.Keys) {
        $value = $savedEnvironment[$name]
        if ($null -eq $value) {
          [Environment]::SetEnvironmentVariable($name, $null, 'Process')
        } else {
          [Environment]::SetEnvironmentVariable($name, [string]$value, 'Process')
        }
      }
      Remove-SmokeFixture
      if (-not $cleanupFailure) {
        $results['cleanup'] = [ordered]@{ status = 'passed'; reason = 'Probe disposal, uninstall, environment restoration and fixture removal completed.'; evidence = 'See diagnostics.log and transcript.log.' }
      }
    } catch {
      $priorCleanupFailure = $cleanupFailure
      $cleanupFailure = (@($cleanupFailure, [string]$_.Exception.Message) | Where-Object { $_ }) -join '; '
      $results['cleanup'] = [ordered]@{ status = 'failed'; reason = $cleanupFailure; evidence = 'Fixture/environment cleanup failed; diagnostics remain outside the fixture.' }
      if (-not $failure -and -not $priorCleanupFailure) { throw }
    }
  }
}
} catch {
  if (-not $failure -and -not $cleanupFailure) {
    $failure = [string]$_.Exception.Message
    $results[$activeCheck] = [ordered]@{ status = 'failed'; reason = $failure; evidence = 'See diagnostics.log and transcript.log; later checks were not reached.' }
  }
  throw
} finally {
  try {
    Write-SmokeReport -Results $results -Directory $evidenceDir -Failure $failure -CleanupFailure $cleanupFailure
  } finally {
    if ($transcriptStarted) { Stop-Transcript | Out-Null }
    Write-SmokeDiagnostic ("Windows installer smoke evidence: $evidenceDir")
  }
}

# Only a successful run including cleanup can supply the matrix upgrade receipt.
if ($PreviousInstaller -and $env:RELEASE_SHA) {
  if ($env:RELEASE_SHA -cnotmatch '^[0-9a-f]{40}$' -or !$env:GITHUB_RUN_ID -or !$env:GITHUB_RUN_ATTEMPT) {
    throw 'Missing upgrade candidate or run identity'
  }
  $results['previous-version-upgrade'] | ConvertTo-Json -Depth 8 |
    Set-Content -LiteralPath (Join-Path $resolvedArtifactsDir "upgrade-windows-$Arch.json") -Encoding UTF8
}
