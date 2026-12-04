# SPDX-License-Identifier: AGPL-3.0-only
# The listener watch of a job on a GitHub-hosted Windows runner: what the job
# starts must not be reachable from outside the machine, so its tests bind
# 127.0.0.1 or ::1, and this reads every TCP listener and UDP endpoint before,
# during and after the job's tests, so that one that binds another address is
# seen even when it lives for less than the job.
#
#   watch-listeners.ps1 start <record>   the listeners now, printed and kept
#                                        as the baseline, and a sampler
#                                        started that adds to the record each
#                                        second the sockets off loopback that
#                                        the baseline does not hold
#   watch-listeners.ps1 stop <record>    the sampler stopped, one last sample,
#                                        and what was seen; fails if a socket
#                                        off loopback was the job's
#
# A socket is the job's when its process descends from this job's
# Runner.Worker, the runner's process for the job, which starts every step:
# the nearest ancestor of that name when the watch starts. The runner's own
# services, and programs the image starts, hold sockets off loopback too, and
# open new ones during a run; those are listed, and fail nothing. A socket
# whose process has ended before a sample reads it cannot be traced, and one
# that ends between two samples is not seen: the samples are a second apart.
param(
  [Parameter(Mandatory)][ValidateSet("start", "stop", "sample")][string]$Command,
  [Parameter(Mandatory)][string]$Record
)
$ErrorActionPreference = "Stop"

$loopback = @("127.0.0.1", "::1")

# Every TCP listener and UDP endpoint, as "<protocol> <address>:<port> pid <pid>".
function Get-Sockets {
  @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
      "tcp $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)"
    }) + @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue | ForEach-Object {
      "udp $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)"
    })
}

function Test-OffLoopback([string]$Socket) {
  $address = ($Socket -split " ")[1] -replace ":\d+$", ""
  $address -notin $loopback
}

# Whether process $Id descends from process $Ancestor, by the parents that
# $Processes, a table of process id to parent id, gives.
function Test-Descends([int]$Id, [int]$Ancestor, [hashtable]$Processes) {
  $seen = @{}
  while ($Processes.ContainsKey($Id) -and -not $seen.ContainsKey($Id)) {
    if ($Id -eq $Ancestor) { return $true }
    $seen[$Id] = $true
    $Id = $Processes[$Id]
  }
  $Id -eq $Ancestor
}

function Get-ProcessTable {
  $table = @{}
  Get-CimInstance Win32_Process | ForEach-Object { $table[[int]$_.ProcessId] = [int]$_.ParentProcessId }
  $table
}

# The sockets off loopback that the baseline does not hold, each with its
# process's name and whether it is the job's, as lines for the record.
function Get-NewSockets([string[]]$Baseline, [int]$Worker) {
  $new = @(Get-Sockets | Where-Object { (Test-OffLoopback $_) -and $_ -notin $Baseline })
  if ($new.Count -eq 0) { return }
  $processes = Get-ProcessTable
  foreach ($socket in $new) {
    $id = [int](($socket -split " ")[3])
    $name = (Get-Process -Id $id -ErrorAction SilentlyContinue).ProcessName
    $whose = if (Test-Descends $id $Worker $processes) { "job" } else { "other" }
    "$whose $socket $name"
  }
}

$baselineFile = "$Record.baseline"
$workerFile = "$Record.worker"
$samplerFile = "$Record.sampler"

switch ($Command) {
  "start" {
    $processes = Get-ProcessTable
    $worker = $PID
    while ($processes.ContainsKey($worker) -and (Get-Process -Id $worker -ErrorAction SilentlyContinue).ProcessName -ne "Runner.Worker") {
      $worker = $processes[$worker]
    }
    if ((Get-Process -Id $worker -ErrorAction SilentlyContinue).ProcessName -ne "Runner.Worker") {
      throw "No Runner.Worker among this process's ancestors: the watch runs as a step of a job"
    }
    $baseline = @(Get-Sockets)
    "The listeners before, $($baseline.Count), with this job's Runner.Worker $($worker):"
    $baseline | Sort-Object
    Set-Content $baselineFile $baseline
    Set-Content $workerFile $worker
    New-Item -ItemType File -Force $Record | Out-Null
    $sampler = Start-Process pwsh -PassThru -WindowStyle Hidden -ArgumentList @(
      "-NoProfile", "-NonInteractive", "-File", $PSCommandPath, "sample", $Record
    )
    Set-Content $samplerFile $sampler.Id
    "The sampler: process $($sampler.Id)"
  }
  "sample" {
    $baseline = @(Get-Content $baselineFile)
    $worker = [int](Get-Content $workerFile)
    while ($true) {
      Get-NewSockets $baseline $worker | Add-Content $Record
      Start-Sleep -Seconds 1
    }
  }
  "stop" {
    $sampler = [int](Get-Content $samplerFile)
    # Stopped by the id it was started with, after checking that this id is
    # still the sampler and not a process that took a freed id.
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $sampler"
    if ($process -and $process.CommandLine -like "*watch-listeners.ps1*sample*") {
      Stop-Process -Id $sampler
    } else {
      "The sampler, process $sampler, had ended before the stop: the record holds its samples until then"
    }
    $baseline = @(Get-Content $baselineFile)
    $worker = [int](Get-Content $workerFile)
    Get-NewSockets $baseline $worker | Add-Content $Record
    $after = @(Get-Sockets)
    "The listeners after, $($after.Count):"
    $after | Sort-Object
    $seen = @(Get-Content $Record | Sort-Object -Unique)
    "Sockets off loopback seen during the run that the baseline does not hold, $($seen.Count), each once:"
    $seen
    $jobs = @($seen | Where-Object { $_ -like "job *" })
    if ($jobs.Count -gt 0) {
      "::error::A process of this job held a socket off loopback: $($jobs -join '; ')"
      exit 1
    }
  }
}
