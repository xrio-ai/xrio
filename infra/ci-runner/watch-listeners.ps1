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
#                                        off loopback was the job's, or if the
#                                        sampler did not sample until the stop
#
# Off loopback is any address but 127.0.0.1 and ::1. Windows sends the rest of
# 127.0.0.0/8 to loopback too, so a socket there is reachable from nowhere,
# but it is counted, which is what test-watch-listeners.ps1 relies on.
#
# A socket is the job's when its process descends from this job's
# Runner.Worker, the runner's process for the job, which starts every step:
# the nearest ancestor of that name when the watch starts. Windows keeps a
# process's parent id after the parent ends, and may give that id to a new
# process, so a chain of parents ends at an id no process has, or at a
# process that started after its child, which cannot be its parent. A process
# whose chain ends so is the job's too when it started after the watch did and
# runs a program from a folder of the job's: the runner's temporary folder,
# where the jobs install Node and Python, the workspace, or the user's
# temporary folder. The job's own processes outlive their parents, as an
# Engine that xrio starts detached outlives xrio. The runner's own services,
# and programs the image starts, hold sockets off loopback too, and open new
# ones during a run, some with their parent ended, as Firefox's launcher ends
# once it has started the browser; those run from the system's folders, and
# are listed, and fail nothing. So a process of the job's whose parent has
# ended and that runs a program from the system's folders is not seen as the
# job's.
#
# The sampler stops a process of the job's that it finds off loopback at once,
# by its id, so that the socket is reachable for at most a second, and the
# stop then fails the job. A socket that opens and closes between two samples,
# a second apart, is not seen.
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

# Every process, by its id: its parent's id, when it started, and its program.
function Get-ProcessTable {
  $table = @{}
  Get-CimInstance Win32_Process | ForEach-Object {
    $table[[int]$_.ProcessId] = @{
      Parent = [int]$_.ParentProcessId
      Started = $_.CreationDate
      Program = $_.ExecutablePath
    }
  }
  $table
}

# The folders of the job's, each ending in its separator, so that a folder is
# not taken for another whose name starts with its name.
$jobFolders = @($env:RUNNER_TEMP, $env:GITHUB_WORKSPACE, [IO.Path]::GetTempPath()) |
  Where-Object { $_ } |
  ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd("\") + "\" }

function Test-JobProgram([string]$Program) {
  if (-not $Program) { return $false }
  $full = [IO.Path]::GetFullPath($Program)
  @($jobFolders | Where-Object { $full.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
}

# Whether process $Id is the job's: it descends from process $Worker, by the
# parents $Processes gives, or its chain of parents breaks, at an id no process
# has or at a parent that started after its child, it started after $Since,
# and it runs a program from a folder of the job's.
function Test-Job([int]$Id, [int]$Worker, [hashtable]$Processes, [datetime]$Since) {
  $first = $Processes[$Id]
  $seen = @{}
  while ($Processes.ContainsKey($Id) -and -not $seen.ContainsKey($Id)) {
    if ($Id -eq $Worker) { return $true }
    $seen[$Id] = $true
    $process = $Processes[$Id]
    $parent = $process.Parent
    if (-not $Processes.ContainsKey($parent) -or $Processes[$parent].Started -gt $process.Started) {
      return $null -ne $first -and $first.Started -gt $Since -and (Test-JobProgram $first.Program)
    }
    $Id = $parent
  }
  $Id -eq $Worker
}

# The sockets off loopback that the baseline does not hold, each with its
# process's name and whether it is the job's, as lines for the record; with
# -Stop, each process of the job's among them is stopped.
function Get-NewSockets([string[]]$Baseline, [int]$Worker, [datetime]$Since, [switch]$Stop) {
  $new = @(Get-Sockets | Where-Object { (Test-OffLoopback $_) -and $_ -notin $Baseline })
  if ($new.Count -eq 0) { return }
  $processes = Get-ProcessTable
  foreach ($socket in $new) {
    $id = [int](($socket -split " ")[3])
    $name = (Get-Process -Id $id -ErrorAction SilentlyContinue).ProcessName
    if (Test-Job $id $Worker $processes $Since) {
      "job $socket $name"
      if ($Stop) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    } else {
      "other $socket $name"
    }
  }
}

$baselineFile = "$Record.baseline"
$workerFile = "$Record.worker"
$sinceFile = "$Record.since"
$samplerFile = "$Record.sampler"
$beatFile = "$Record.beat"

switch ($Command) {
  "start" {
    $processes = Get-ProcessTable
    $worker = $PID
    while ($processes.ContainsKey($worker) -and (Get-Process -Id $worker -ErrorAction SilentlyContinue).ProcessName -ne "Runner.Worker") {
      $worker = $processes[$worker].Parent
    }
    if ((Get-Process -Id $worker -ErrorAction SilentlyContinue).ProcessName -ne "Runner.Worker") {
      throw "No Runner.Worker among this process's ancestors: the watch runs as a step of a job"
    }
    $since = Get-Date
    $baseline = @(Get-Sockets)
    "The listeners before, $($baseline.Count), with this job's Runner.Worker $($worker):"
    $baseline | Sort-Object
    Set-Content $baselineFile $baseline
    Set-Content $workerFile $worker
    Set-Content $sinceFile $since.ToString("o")
    New-Item -ItemType File -Force $Record | Out-Null
    Remove-Item $beatFile -ErrorAction SilentlyContinue
    $sampler = Start-Process pwsh -PassThru -WindowStyle Hidden -ArgumentList @(
      "-NoProfile", "-NonInteractive", "-File", $PSCommandPath, "sample", $Record
    )
    Set-Content $samplerFile $sampler.Id
    # The start fails unless the sampler has sampled, so that no step runs
    # unwatched.
    $deadline = (Get-Date).AddSeconds(30)
    while (-not (Test-Path $beatFile)) {
      if ($sampler.HasExited -or (Get-Date) -gt $deadline) {
        throw "The sampler, process $($sampler.Id), did not sample"
      }
      Start-Sleep -Milliseconds 200
    }
    "The sampler: process $($sampler.Id)"
  }
  "sample" {
    $baseline = @(Get-Content $baselineFile)
    $worker = [int](Get-Content $workerFile)
    $since = [datetime]::Parse((Get-Content $sinceFile), $null, "RoundtripKind")
    $beats = 0
    while ($true) {
      Get-NewSockets $baseline $worker $since -Stop | Add-Content $Record
      $beats += 1
      Set-Content $beatFile $beats
      Start-Sleep -Seconds 1
    }
  }
  "stop" {
    $failed = @()
    $sampler = [int](Get-Content $samplerFile)
    # Stopped by the id it was started with, after checking that this id is
    # still the sampler and not a process that took a freed id.
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $sampler"
    if ($process -and $process.CommandLine -like "*watch-listeners.ps1*sample*") {
      Stop-Process -Id $sampler
    } else {
      $failed += "the sampler, process $sampler, had ended before the stop, so the run was not watched to its end"
    }
    $baseline = @(Get-Content $baselineFile)
    $worker = [int](Get-Content $workerFile)
    $since = [datetime]::Parse((Get-Content $sinceFile), $null, "RoundtripKind")
    Get-NewSockets $baseline $worker $since -Stop | Add-Content $Record
    "The sampler sampled $(Get-Content $beatFile -ErrorAction SilentlyContinue) times"
    $after = @(Get-Sockets)
    "The listeners after, $($after.Count):"
    $after | Sort-Object
    $seen = @(Get-Content $Record | Sort-Object -Unique)
    "Sockets off loopback seen during the run that the baseline does not hold, $($seen.Count), each once:"
    $seen
    $jobs = @($seen | Where-Object { $_ -like "job *" })
    if ($jobs.Count -gt 0) {
      $failed += "a process of this job held a socket off loopback, and was stopped: $($jobs -join '; ')"
    }
    if ($failed.Count -gt 0) {
      foreach ($reason in $failed) { "::error::The listener watch: $reason" }
      exit 1
    }
  }
}
