# SPDX-License-Identifier: AGPL-3.0-only
# Tests install-client.ps1's download when a try fails, with Windows' own
# curl and the vendor's real installer, through stand-in-proxy.ps1, which
# fails the tries its plan names, on a runner where the client is not
# installed:
#   - every try fails: three whose connection is never made, then one whose
#     transfer stops once the proxy has passed 4 MiB of the vendor's TLS,
#     its handshake included, which brings the try part of the installer.
#     The step must exit with a status other than 0, saying that the
#     download failed with curl's status 28 and curl's own reason, after
#     four tries, and leave the download's folder empty, so that nothing was
#     left to check;
#   - the first try's transfer stops in the same way and the second passes.
#     The step must exit 0, after two tries, with the installer it
#     checked, the pinned one, installed, and print the client's folder.
#     The client is then installed for the steps after this test.
# Each case runs install-client.ps1 as the release's step "Install the
# signing client" runs it: a script of the step's one line, run from the
# repository's root by Windows PowerShell with the step's flags, dot-sourced,
# so that its exit status is the step's, and is read, not inferred from its
# output. The proxy is given to that step through HTTPS_PROXY alone. Each case
# also reads the step's output while it runs: curl's note of its first try
# made again must be printed before the try after it connects, so that a
# step its limit ends still has its notes in the log.
#
# Run by windows-signing-test.yml in place of the release's step, under the
# listener watch, since the proxy listens on 127.0.0.1; exits 1 on any
# failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$pinned = Read-Record (Join-Path $PSScriptRoot 'simplysign.txt') @('version', 'url', 'sha256', 'product')
$scratch = Join-Path $env:RUNNER_TEMP 'test-install-retry'
$null = New-Item -ItemType Directory -Path $scratch
$download = Join-Path $env:RUNNER_TEMP 'client'
$client = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop'
# The release's step, line for line.
$step = Join-Path $scratch 'step.ps1'
[System.IO.File]::WriteAllLines($step, [string[]]@('infra/release/windows/install-client.ps1 "$env:RUNNER_TEMP\client"'))
$case = 0
$failures = 0

function Report([string]$what, $problem) {
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}

# Whether Text holds Part, read with no white space in either, since Windows
# PowerShell may break an error's message across lines where it prints it.
function Test-Holds([string]$Text, [string]$Part) {
  ($Text -replace '\s', '').Contains(($Part -replace '\s', ''))
}

# Runs the release's step with a stand-in proxy of Plan between curl and the
# vendor. Gives the step's exit status, all it printed, and the proxy's log.
function Invoke-Step([string]$Plan) {
  $script:case++
  $record = Join-Path $scratch "proxy-$script:case"
  $null = New-Item -ItemType Directory -Path $record
  $proxy = Start-Process -FilePath $powershell -PassThru -NoNewWindow `
    -RedirectStandardOutput (Join-Path $record 'out') -RedirectStandardError (Join-Path $record 'error') `
    -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      "`"$(Join-Path $PSScriptRoot 'stand-in-proxy.ps1')`"", '-Record', "`"$record`"", '-Plan', $Plan)
  try {
    $port = Join-Path $record 'port'
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while (-not [System.IO.File]::Exists($port)) {
      if ([DateTime]::UtcNow -gt $deadline -or $proxy.HasExited) {
        throw "the stand-in proxy did not listen: $([System.IO.File]::ReadAllText((Join-Path $record 'error')))"
      }
      Start-Sleep -Milliseconds 200
    }
    $env:HTTPS_PROXY = "http://127.0.0.1:$([System.IO.File]::ReadAllText($port))"
    $stdout = Join-Path $record 'step-out'
    $stderr = Join-Path $record 'step-error'
    try {
      $run = Start-Process -FilePath $powershell -PassThru -NoNewWindow -WorkingDirectory $root `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr `
        -ArgumentList "-NoLogo -NoProfile -NonInteractive -Command "". '$step'"""
      # Read once, so that the process keeps its exit status for this test.
      $null = $run.Handle
      # While the step runs: how many connections the proxy had taken when
      # its output first held curl's note of a try made again.
      $connectionsAtNote = $null
      while (-not $run.HasExited) {
        if ($null -eq $connectionsAtNote -and (Test-Holds (Read-Shared $stdout) 'in 10 seconds.')) {
          $connectionsAtNote = @((Read-Shared (Join-Path $record 'log')).Split("`n") | Where-Object { $_ -cmatch '^\d+ (hold|stall|pass|refuse) ' }).Count
        }
        Start-Sleep -Milliseconds 250
      }
      $run.WaitForExit()
      $status = $run.ExitCode
    } finally {
      Remove-Item -LiteralPath Env:HTTPS_PROXY
    }
  } finally {
    # By the process this test started, which its handle names.
    if (-not $proxy.HasExited) { $proxy.Kill(); $proxy.WaitForExit() }
  }
  $out = (Read-Shared $stdout) + "`n" + (Read-Shared $stderr)
  $log = @([System.IO.File]::ReadAllLines((Join-Path $record 'log')))
  Write-Host "     the proxy's log: $($log -join '; '); curl's first note of a try made again printed $(if ($null -eq $connectionsAtNote) { 'in none of the output read while the step ran' } else { "after $connectionsAtNote of its connections" })"
  [pscustomobject]@{ Status = $status; Output = $out; Log = $log; ConnectionsAtNote = $connectionsAtNote }
}

# A file another process may still be writing, read whole as it is now.
function Read-Shared([string]$Path) {
  if (-not [System.IO.File]::Exists($Path)) { return '' }
  $stream = [System.IO.FileStream]::new($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try { [System.IO.StreamReader]::new($stream).ReadToEnd() } finally { $stream.Dispose() }
}

# The words of the proxy's connections, in order, as its log gives them.
function Get-Tries($ran) {
  @($ran.Log | Where-Object { $_ -cmatch '^\d+ (hold|stall|pass|refuse) ' } | ForEach-Object { $_.Split(' ')[1] }) -join ','
}

if (Test-Path -LiteralPath $download) { throw "$download exists before the client's install" }

$ran = Invoke-Step 'hold,hold,hold,stall'
$ran.Output | Write-Output
$left = @(Get-ChildItem -LiteralPath $download -Force -ErrorAction SilentlyContinue)
# curl's note of a try made again starts "Will retry in" or "Retrying in",
# by its version, so only what follows is read.
$problem = if ($ran.Status -eq 0) { 'it exited 0' }
elseif (-not (Test-Holds $ran.Output "the download of $($pinned.url) failed with status 28")) { "it exited $($ran.Status) with another reason" }
elseif (-not (Test-Holds $ran.Output 'curl: (28)')) { "it exited $($ran.Status), without curl's reason" }
elseif (-not (Test-Holds $ran.Output 'in 10 seconds. 3 retries left')) { "it exited $($ran.Status), without curl's note of a try made again" }
elseif ($null -eq $ran.ConnectionsAtNote) { "curl's note of its first try made again was in none of the output read while the step ran" }
elseif ($ran.ConnectionsAtNote -ne 1) { "curl's note of its first try made again was printed after $($ran.ConnectionsAtNote) connections, not 1, before the second connected" }
elseif ((Get-Tries $ran) -cne 'hold,hold,hold,stall') { "it made the tries $(Get-Tries $ran), not hold,hold,hold,stall" }
elseif (-not ($ran.Log -ccontains "4 stalled after $(4MB) bytes")) { "its last try did not stop after 4 MiB of TLS" }
elseif ($left.Count -gt 0) { "it left $(@($left | ForEach-Object { $_.Name }) -join ', ') in $download" }
Report 'a download whose every try fails ends the step with a status other than 0 and the reason, after four tries, and leaves nothing to check' $problem
if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Recurse -Force }

$ran = Invoke-Step 'stall,pass'
$ran.Output | Write-Output
$installer = Join-Path $download 'SimplySignDesktop.msi'
$last = @($ran.Output.Split("`n") | Where-Object { $_.Trim() })[-1].Trim()
$problem = if ($ran.Status -ne 0) { "it exited $($ran.Status)" }
elseif ($null -eq $ran.ConnectionsAtNote) { "curl's note of the try made again was in none of the output read while the step ran" }
elseif ($ran.ConnectionsAtNote -ne 1) { "curl's note of the try made again was printed after $($ran.ConnectionsAtNote) connections, not 1, before the second connected" }
elseif ((Get-Tries $ran) -cne 'stall,pass') { "it made the tries $(Get-Tries $ran), not stall,pass" }
elseif (-not ($ran.Log -ccontains "1 stalled after $(4MB) bytes")) { 'its first try did not stop after 4 MiB of TLS' }
elseif (-not (Test-Holds $ran.Output "The installer of SimplySign Desktop $($pinned.version) has the pinned SHA-256")) { 'it did not say it checked the installer' }
elseif (-not [System.IO.File]::Exists($installer) -or (Get-Sha256 $installer) -cne $pinned.sha256) { 'the installer it left is not the pinned one' }
elseif (-not (Test-ProductInstalled $pinned.product)) { "Windows Installer does not record the product $($pinned.product) as installed" }
elseif ($last -cne $client) { "its last line is $last, not $client" }
Report 'a download whose first try stops mid-transfer and whose second passes installs the installer it checked, and exits 0' $problem

if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case passed'
# Ended here, since Windows PowerShell would otherwise end with the status
# of the last program it ran, a case's step, which may have failed as tested.
exit 0
