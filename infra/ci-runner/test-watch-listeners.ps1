# SPDX-License-Identifier: AGPL-3.0-only
# Checks watch-listeners.ps1 on the Windows runner it watches, as a step of a
# job, after the job's own watch has stopped, since the servers here would
# fail that watch. Each server listens on loopback, which nothing outside the
# machine reaches: 127.0.0.1, which the watch takes for loopback, or
# 127.0.0.2, which Windows also sends to loopback but the watch counts as off
# it. So:
# 1. a server on 127.0.0.1 passes;
# 2. a server on 127.0.0.2 is stopped by the sampler within seconds, and the
#    stop fails, naming it as the job's;
# 3. so is one started detached by a process that has since ended, as xrio
#    starts an Engine, whose chain of parents no longer reaches the job.
#
# usage: test-watch-listeners.ps1 <folder for the records>
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = "Stop"
$watch = Join-Path $PSScriptRoot "watch-listeners.ps1"
New-Item -ItemType Directory -Force $Folder | Out-Null
$failures = @()

# Runs the watch's start, then $Body, then its stop; gives the stop's exit
# code and what it printed.
function Invoke-Watched([string]$Name, [scriptblock]$Body) {
  $record = Join-Path $Folder $Name
  & pwsh -NoProfile -NonInteractive -File $watch start $record | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "${Name}: the watch did not start" }
  & $Body
  $printed = & pwsh -NoProfile -NonInteractive -File $watch stop $record
  @{ Code = $LASTEXITCODE; Printed = ($printed -join "`n") }
}

# A node server on $Address for $Seconds, its process given. The scripts are
# files, so that no shell's quoting reaches them.
$server = Join-Path $Folder "server.js"
Set-Content $server @'
const [address, seconds] = process.argv.slice(2)
require("node:net").createServer().listen(0, address)
setTimeout(() => process.exit(0), Number(seconds) * 1000)
'@
$detached = Join-Path $Folder "detached.js"
Set-Content $detached @'
const child = require("node:child_process").spawn(process.execPath, [process.argv[2], "127.0.0.2", "60"], {
  detached: true,
  stdio: "ignore"
})
console.log(child.pid)
child.unref()
'@
function Start-Server([string]$Address, [int]$Seconds) {
  Start-Process node -ArgumentList @($server, $Address, $Seconds) -PassThru -WindowStyle Hidden
}

# Whether $Process ends within $Seconds.
function Wait-Ended($Process, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while (-not $Process.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
  $Process.HasExited
}

# 1. Loopback.
$result = Invoke-Watched "loopback" {
  $server = Start-Server "127.0.0.1" 3
  if (-not (Wait-Ended $server 15)) { $script:failures += "loopback: the server on 127.0.0.1 did not end by itself" }
}
if ($result.Code -ne 0) { $failures += "loopback: the stop failed for a server on 127.0.0.1:`n$($result.Printed)" }

# 2. Off loopback, a process of the job's.
$result = Invoke-Watched "off-loopback" {
  $server = Start-Server "127.0.0.2" 60
  if (-not (Wait-Ended $server 10)) {
    $script:failures += "off loopback: the sampler did not stop the server on 127.0.0.2 within 10 s"
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "job tcp 127\.0\.0\.2:\d+ pid \d+ node") {
  $failures += "off loopback: the stop did not fail naming the server on 127.0.0.2 as the job's:`n$($result.Printed)"
}

# 3. Off loopback, a process whose parent has ended.
$result = Invoke-Watched "orphan" {
  $orphan = [int](& node $detached $server)
  Start-Sleep -Seconds 1
  $process = Get-Process -Id $orphan -ErrorAction SilentlyContinue
  if ($process -and -not (Wait-Ended $process 10)) {
    $script:failures += "orphan: the sampler did not stop the server on 127.0.0.2 whose parent had ended within 10 s"
    Stop-Process -Id $orphan -Force -ErrorAction SilentlyContinue
  }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "job tcp 127\.0\.0\.2:\d+ pid \d+ node") {
  $failures += "orphan: the stop did not fail naming the server on 127.0.0.2 as the job's:`n$($result.Printed)"
}

if ($failures.Count -gt 0) {
  foreach ($failure in $failures) { "::error::$failure" }
  exit 1
}
"The watch passed a server on 127.0.0.1, and stopped and failed on one on 127.0.0.2, its parent running or ended"
# The cases' stops that failed, as they should, leave their exit code in
# LASTEXITCODE, which the runner's shell would give as the step's.
exit 0
