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
#                                        the baseline does not hold; fails
#                                        unless the sampler has sampled
#   watch-listeners.ps1 check <record>   fails unless the sampler still runs
#                                        and has sampled within 15 s, so that
#                                        a step that runs it first runs no
#                                        tests unwatched
#   watch-listeners.ps1 stop <record>    the sampler stopped, one last sample,
#                                        and what was seen; fails if a socket
#                                        off loopback was the job's, or if the
#                                        sampler had ended or had not sampled
#                                        within 15 s before the stop
#
# A UDP socket of the job's on every address whose every connection the
# Filtering Platform's audit records is a send to port 53 of the runner's own
# DNS servers is a resolver's, not a listener's, and is set aside on a line of
# its own (Get-ResolverSends). The audit is the job's to turn on; where it is
# off, such a socket stops the job as any other.
#
# Dot-sourced (". watch-listeners.ps1"), it defines its functions and does
# nothing else, for test-watch-listeners.ps1.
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
# once it has started the browser; those run from outside the job's folders,
# and are listed, and fail nothing. So a process of the job's whose parent has
# ended and that runs a program from outside the job's folders is not seen as
# the job's.
#
# The sampler stops a process of the job's that it finds off loopback at
# once, so that the socket is reachable for about a sample's interval and
# reading, a second or two, and the stop then fails the job. It stops the
# process it classified and no other: the one whose id it read, and whose
# start is the one the process table gave. A socket that opens and closes
# between two samples is not seen. No test here makes Windows give an id to
# another process on cue, so that a process stopped is the one classified
# rests on Windows keeping an id from any new process while a handle to the
# old one is open, which Stop-IfStarted takes before it reads the start.
#
# A sample that cannot read the sockets or the processes ends the sampler, and
# writes no beat, so that the next check and the stop fail; a call Windows
# cancelled while the runner was busy is read again once first. Tests that a step
# starts before such a failure run to their end unwatched, and the job then
# fails; the steps after it run none. The error it ended with is kept beside
# the record, and the check and the stop print it, even when their own query
# of the processes then fails.
#
# The beat is a file the sampler writes each second and each check reads. On
# Windows a write to a file another process holds open for reading fails, as
# Get-Content and Set-Content open it, so both open it through a handle that
# lets the other in, and the sampler tries a write again, for up to a second,
# while some other reader holds it: a beat that cannot be written in that
# time ends the sampler, as a failed sample does.
param([string]$Command, [string]$Record)
$ErrorActionPreference = "Stop"

$loopback = @("127.0.0.1", "::1")

# Every TCP listener and UDP endpoint, as "<protocol> <address>:<port> pid
# <pid>"; given a table, the time each query ended is added to it by each of
# its lines. Each cmdlet fails when it finds no socket of its kind, which is a
# reading too, of none; any other failure is thrown.
function Get-Sockets([hashtable]$ReadAt) {
  $read = {
    param([scriptblock]$Query)
    try {
      @(& $Query)
    } catch [Microsoft.PowerShell.Cmdletization.Cim.CimJobException] {
      if ($_.CategoryInfo.Category -ne "ObjectNotFound") { throw }
      @()
    }
  }
  $tcp = @(& $read { Get-NetTCPConnection -State Listen -ErrorAction Stop } | ForEach-Object {
      "tcp $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)"
    })
  $tcpRead = Get-Date
  $udp = @(& $read { Get-NetUDPEndpoint -ErrorAction Stop } | ForEach-Object {
      "udp $($_.LocalAddress):$($_.LocalPort) pid $($_.OwningProcess)"
    })
  $udpRead = Get-Date
  if ($null -ne $ReadAt) {
    foreach ($line in $tcp) { $ReadAt[$line] = $tcpRead }
    foreach ($line in $udp) { $ReadAt[$line] = $udpRead }
  }
  $tcp + $udp
}

# The name and the program's path of the process that held a socket, both
# from that process's entry in the table, $Process, as "<name> <path>". The
# table is read after the sockets, and Windows may give a process's id to a
# new one once it has ended. An id names one running process at a time, and
# the socket's process held it when the query that found the socket ended, at
# $Read, so the entry is that process's only if it started by then; one that
# started later was given the id since, and the line says "(process not
# read)", as it does where the table holds no process of the id. Where the
# entry is the socket's process but its path was not read, the path reads
# "(program not read)". A process given the id within the query itself, after
# its owner ended and before the query did, is taken for the owner: the
# reading has no time of its own for each socket.
function Get-SocketProcess($Process, [datetime]$Read) {
  if ($null -eq $Process -or $Process.Started -gt $Read) { return "(process not read)" }
  $program = if ($Process.Program) { $Process.Program } else { "(program not read)" }
  "$($Process.Name) $program"
}

function Test-OffLoopback([string]$Socket) {
  $address = ($Socket -split " ")[1] -replace ":\d+$", ""
  $address -notin $loopback
}

# Every process, by its id: its parent's id, when it started, its program and
# its command line.
function Get-ProcessTable {
  $table = @{}
  Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
    $table[[int]$_.ProcessId] = @{
      Parent = [int]$_.ParentProcessId
      Started = $_.CreationDate
      Program = $_.ExecutablePath
      Name = [IO.Path]::GetFileNameWithoutExtension($_.Name)
      CommandLine = $_.CommandLine
    }
  }
  $table
}

# What a job's sighting adds about its process, so that a process the watch
# stops is named whatever it was: when it started, its command line, and its
# parent's id and command line, all from the table read before the stop. Its
# entry is $Process, read as Get-SocketProcess reads it, so nothing is added
# where that entry is not the socket's process; the parent's entry, $Parent,
# is taken only if it started before its child, as an id Windows gave to a
# new process would not.
function Get-JobDetail($Process, $Parent, [datetime]$Read) {
  if ($null -eq $Process -or $Process.Started -gt $Read) { return "" }
  $command = if ($Process.CommandLine) { $Process.CommandLine } else { "(command line not read)" }
  $parentCommand = if ($null -eq $Parent -or $Parent.Started -gt $Process.Started) {
    "(ended)"
  } elseif ($Parent.CommandLine) {
    $Parent.CommandLine
  } else {
    "(command line not read)"
  }
  ", started $($Process.Started.ToUniversalTime().ToString('o')), command line: $command, parent $($Process.Parent): $parentCommand"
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

# Stops process $Id if it is still the process that started at $Started, and
# says whether it did.
function Stop-SameProcess([int]$Id, [datetime]$Started) {
  $process = Get-Process -Id $Id -ErrorAction SilentlyContinue
  if (-not $process) { return $false }
  try {
    Stop-IfStarted $process $Started
  } finally {
    $process.Dispose()
  }
}

# Stops $Process, a process found by its id, if it started at $Started, and
# says whether it did. Its handle is taken first, which holds the process the
# id names at that moment: while a handle to it is open, Windows gives its id
# to no other process. The start is then read and the stop made through that
# handle, so that a process given the id after the first one ended is neither
# compared nor stopped; without the handle, each would open the process by its
# id again. A table's start and the system's differ below a millisecond, in
# how each rounds it.
function Stop-IfStarted($Process, [datetime]$Started) {
  try {
    $null = $Process.Handle
    if ([math]::Abs(($Process.StartTime - $Started).TotalMilliseconds) -ge 1) { return $false }
    $Process.Kill()
    $true
  } catch [InvalidOperationException], [ComponentModel.Win32Exception] {
    # It ended before its handle was taken, or cannot be opened.
    $false
  }
}

# The runner's own DNS servers, to which a resolver's socket may send
# (Get-ResolverSends).
function Get-DnsServers {
  @(Get-DnsClientServerAddress -ErrorAction Stop | ForEach-Object { $_.ServerAddresses })
}

# The UDP connections the audit recorded since $Since by process $Id with
# port $Port at either end, each as its direction, its source port, and its
# far end's address and port: the Filtering Platform's event 5156, which a
# job turns on with auditpol, and none where it is off. Either end, so that
# a receive counts whichever of its ends the event gives as the socket's.
function Get-AuditedConnections([int]$Port, [int]$Id, [datetime]$Since) {
  $query = "*[System[EventID=5156 and TimeCreated[@SystemTime>='$($Since.ToUniversalTime().ToString("o"))']] and " +
    "EventData[Data[@Name='ProcessID']='$Id' and Data[@Name='Protocol']='17' and " +
    "(Data[@Name='SourcePort']='$Port' or Data[@Name='DestPort']='$Port')]]"
  try {
    $events = @(Get-WinEvent -LogName Security -FilterXPath $query -ErrorAction Stop)
  } catch {
    if ($_.FullyQualifiedErrorId -like "NoMatchingEventsFound*") { return }
    throw
  }
  foreach ($event in $events) {
    $data = @{}
    foreach ($item in ([xml]$event.ToXml()).Event.EventData.Data) { $data[$item.Name] = $item.'#text' }
    # The event's code for an outbound connection.
    @{
      Outbound = $data.Direction -eq "%%14593"
      SourcePort = [int]$data.SourcePort
      Address = $data.DestAddress
      Port = [int]$data.DestPort
    }
  }
}

# A resolver's socket among the job's, set aside: Windows lists a UDP socket
# without its far end, so one on every address that only sends lookups, as a
# browser's own resolver or Node's opens, reads as one that listens. $Socket
# of process $Id is set aside when the audit records a send from its port by
# that process, and every connection of the socket's own it records there is
# a send to port 53 of one of $DnsServers, the runner's own: this gives those sends, as
# "<address>:53 (<count>)", and nothing for any other socket, nor where the
# audit is off. The audit is read again a second later when it holds none
# yet, since it may record a send a moment after the socket was read.
function Get-ResolverSends([string]$Socket, [int]$Id, [datetime]$Since, [string[]]$DnsServers) {
  if ($Socket -notmatch "^udp (0\.0\.0\.0|::):(\d+) ") { return }
  $port = [int]$Matches[2]
  # The socket's own: each send that left from its port, and each receive,
  # whichever of its ends the event gives as the socket's; a send another
  # socket of the process made to a far port of that number is not its own.
  $own = { @(Get-AuditedConnections $port $Id $Since | Where-Object { -not $_.Outbound -or $_.SourcePort -eq $port }) }
  $connections = & $own
  if ($connections.Count -eq 0) {
    Start-Sleep -Seconds 1
    $connections = & $own
  }
  if ($connections.Count -eq 0) { return }
  foreach ($connection in $connections) {
    if (-not $connection.Outbound -or $connection.Port -ne 53 -or $connection.Address -notin $DnsServers) { return }
  }
  ($connections | Group-Object { $_.Address } | ForEach-Object { "$($_.Name):53 ($($_.Count))" }) -join ", "
}

# The sockets off loopback that the baseline does not hold, each with its
# process's name, its program's path and whether it is the job's, as lines for
# the record, a job's with what Get-JobDetail adds; with -Stop, each process of
# the job's among them is stopped, but for a resolver's socket, which is set
# aside on its own line with its sends (Get-ResolverSends). The path tells
# apart processes of one name, as two browsers' "chrome"; both come from one
# entry of the process table, and only from the socket's own process
# (Get-SocketProcess).
function Get-NewSockets([string[]]$Baseline, [int]$Worker, [datetime]$Since, [string[]]$DnsServers, [switch]$Stop) {
  $readAt = @{}
  $new = @(Get-Sockets $readAt | Where-Object { (Test-OffLoopback $_) -and $_ -notin $Baseline })
  if ($new.Count -eq 0) { return }
  $processes = Get-ProcessTable
  foreach ($socket in $new) {
    $id = [int](($socket -split " ")[3])
    $process = Get-SocketProcess $processes[$id] $readAt[$socket]
    if (Test-Job $id $Worker $processes $Since) {
      $sends = Get-ResolverSends $socket $id $Since $DnsServers
      if ($sends) {
        "resolver $socket $process, set aside: it sent only to the runner's DNS servers, $sends"
        continue
      }
      $entry = $processes[$id]
      $parent = if ($null -ne $entry) { $processes[$entry.Parent] }
      "job $socket $process$(Get-JobDetail $entry $parent $readAt[$socket])"
      if ($Stop -and $processes.ContainsKey($id)) { Stop-SameProcess $id $processes[$id].Started | Out-Null }
    } else {
      "other $socket $process"
    }
  }
}

# Whether $ErrorRecord, or an exception inside it, is a call Windows's
# management service cancelled while the runner was busy: "Call was
# canceled by the message filter", which a reading of the sockets or the
# processes met on a loaded runner and which reading again a second later
# gets past.
function Test-CanceledCall($ErrorRecord) {
  $exception = $ErrorRecord.Exception
  while ($null -ne $exception) {
    if ($exception.Message -like "*canceled by the message filter*") { return $true }
    $exception = $exception.InnerException
  }
  $false
}

# Runs $Sample, a reading, and runs it once more a second later when it
# fails with a cancelled call (Test-CanceledCall). Any other failure, and a
# second one, is thrown, as any failed reading is: the sampler then ends.
function Invoke-Sample([scriptblock]$Sample) {
  try {
    & $Sample
  } catch {
    if (-not (Test-CanceledCall $_)) { throw }
    Start-Sleep -Seconds 1
    & $Sample
  }
}

# The error a sampler ended with, as it wrote it to $File, for a start, a
# check or a stop that finds it ended or not sampling: nothing when it wrote
# none, as when it was stopped from outside.
function Get-SamplerError([string]$File) {
  $text = "$(Get-Content $File -Raw -ErrorAction SilentlyContinue)".Trim()
  if ($text) { "The sampler's error:"; $text }
}

# Waits for $Sampler, a process just started, to write its first beat to
# $BeatFile: when it ends first, or 30 s pass, it prints the error the
# sampler kept in $ErrorFile and throws, so that no step runs unwatched.
function Wait-FirstBeat($Sampler, [string]$BeatFile, [string]$ErrorFile) {
  $deadline = (Get-Date).AddSeconds(30)
  while (-not (Test-Path $BeatFile)) {
    if ($Sampler.HasExited -or (Get-Date) -gt $deadline) {
      Get-SamplerError $ErrorFile
      throw "The sampler, process $($Sampler.Id), did not sample"
    }
    Start-Sleep -Milliseconds 200
  }
}

if ($MyInvocation.InvocationName -eq ".") { return }
if ($Command -notin @("start", "check", "stop", "sample") -or -not $Record) {
  throw "usage: watch-listeners.ps1 start|check|stop <record>"
}

$baselineFile = "$Record.baseline"
$workerFile = "$Record.worker"
$sinceFile = "$Record.since"
$samplerFile = "$Record.sampler"
$beatFile = "$Record.beat"
$samplerErrorFile = "$Record.sampler-error"

# How the sampler and the checks open the beat: each lets the other read and
# write it meanwhile, so that a check's read never keeps the sampler's write
# out, and lets it be removed, as the start removes an earlier run's beat.
$beatSharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete

# The errors Windows gives for a file another process holds in a way that
# keeps this open out, a sharing or a lock violation, as HRESULTs, which
# PowerShell reads as the signed 32-bit numbers an exception's HResult is.
$heldElsewhere = @(0x80070020, 0x80070021)

# Writes $Text as the beat, and tries again, every 20 ms for up to a second,
# while another process holds the file in a way that keeps a writer out, as
# Get-Content does. Any other failure is thrown at once, and one that
# outlasts the second is thrown then.
function Write-Beat([string]$Text) {
  $deadline = (Get-Date).AddSeconds(1)
  while ($true) {
    try {
      $stream = [IO.File]::Open($beatFile, [IO.FileMode]::Create, [IO.FileAccess]::Write, $beatSharing)
      try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
        $stream.Write($bytes, 0, $bytes.Length)
      } finally {
        $stream.Dispose()
      }
      return
    } catch [IO.IOException] {
      if ($_.Exception.HResult -notin $heldElsewhere -or (Get-Date) -gt $deadline) { throw }
      Start-Sleep -Milliseconds 20
    }
  }
}

# The beat's text, or nothing where there is no beat or it cannot be read now.
function Read-Beat {
  try {
    $stream = [IO.File]::Open($beatFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, $beatSharing)
  } catch [IO.IOException] {
    return
  }
  try {
    [IO.StreamReader]::new($stream).ReadToEnd()
  } finally {
    $stream.Dispose()
  }
}

# The sampler's process, if it still runs, as the process table gives it: the
# process of the id it was started with, whose command line is still the
# sampler's, so that a process that took a freed id is not taken for it.
function Get-Sampler {
  $sampler = [int](Get-Content $samplerFile)
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $sampler"
  if ($process -and $process.CommandLine -like "*watch-listeners.ps1*sample*$Record*") { $process }
}

# The sampler's last beat, as its count and its time, or nothing before its
# first. The sampler writes the file again each second, which empties it for
# a moment, so a read that finds no beat is tried again here.
function Get-Beat {
  foreach ($try in 1..5) {
    $beat = "$(Read-Beat)".Trim() -split " "
    if ($beat.Count -eq 2) {
      return @{ Count = $beat[0]; At = [datetime]::Parse($beat[1], $null, "RoundtripKind") }
    }
    Start-Sleep -Milliseconds 100
  }
}

# Whether $Beat is within 15 s, a sampler's interval and readings with time
# to spare on a busy runner.
function Test-Recent($Beat) {
  $null -ne $Beat -and ((Get-Date) - $Beat.At).TotalSeconds -le 15
}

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
    Remove-Item $beatFile, $samplerErrorFile -ErrorAction SilentlyContinue
    # Started through the shell, as Start-Process does unless asked to redirect
    # an output, so that the sampler outlives this step: started without it,
    # as a redirection starts it, it ends with the step. It keeps its own
    # error instead.
    $sampler = Start-Process pwsh -PassThru -WindowStyle Hidden -ArgumentList @(
      "-NoProfile", "-NonInteractive", "-File", $PSCommandPath, "sample", $Record
    )
    Set-Content $samplerFile $sampler.Id
    Wait-FirstBeat $sampler $beatFile $samplerErrorFile
    "The sampler: process $($sampler.Id)"
  }
  "sample" {
    try {
      $baseline = @(Get-Content $baselineFile)
      $worker = [int](Get-Content $workerFile)
      $since = [datetime]::Parse((Get-Content $sinceFile), $null, "RoundtripKind")
      $dnsServers = Get-DnsServers
      $beats = 0
      while ($true) {
        # A sample that fails throws before its beat, and ends the sampler,
        # but for a cancelled call, read again once (Invoke-Sample).
        Invoke-Sample { Get-NewSockets $baseline $worker $since $dnsServers -Stop } | Add-Content $Record
        $beats += 1
        Write-Beat "$beats $((Get-Date).ToString('o'))"
        Start-Sleep -Seconds 1
      }
    } catch {
      Set-Content $samplerErrorFile "$($_.Exception.GetType().FullName): $($_.Exception.Message)`n$($_.ScriptStackTrace)"
      exit 1
    }
  }
  "check" {
    $beat = Get-Beat
    # A query of the processes that fails here may have failed the sampler
    # too, so the error the sampler kept is printed before this one ends the
    # step. A function's output would be lost with its throw, so each step
    # prints it itself.
    try {
      $sampler = Get-Sampler
    } catch {
      Get-SamplerError $samplerErrorFile
      throw
    }
    if (-not $sampler -or -not (Test-Recent $beat)) {
      Get-SamplerError $samplerErrorFile
      "::error::The listener watch: its sampler has ended or stopped sampling, so no tests run unwatched"
      exit 1
    }
    "The listener watch samples: $($beat.Count) samples, the last at $($beat.At.ToString('o'))"
  }
  "stop" {
    $failed = @()
    # As in the check.
    try {
      $sampler = Get-Sampler
    } catch {
      Get-SamplerError $samplerErrorFile
      throw
    }
    $beat = Get-Beat
    if (-not $sampler -or -not (Stop-SameProcess $sampler.ProcessId $sampler.CreationDate)) {
      $failed += "the sampler had ended before the stop, so the run was not watched to its end"
    } elseif (-not (Test-Recent $beat)) {
      $failed += "the sampler had not sampled within 15 s before the stop, so the run was not watched to its end"
    }
    # Printed before the last readings, which may fail as the sampler's did.
    if ($failed.Count -gt 0) { Get-SamplerError $samplerErrorFile }
    $baseline = @(Get-Content $baselineFile)
    $worker = [int](Get-Content $workerFile)
    $since = [datetime]::Parse((Get-Content $sinceFile), $null, "RoundtripKind")
    Get-NewSockets $baseline $worker $since (Get-DnsServers) -Stop | Add-Content $Record
    "The sampler's last beat: $(if ($beat) { "$($beat.Count) samples, the last at $($beat.At.ToString('o'))" } else { "none" })"
    $after = @(Get-Sockets)
    "The listeners after, $($after.Count):"
    $after | Sort-Object
    $seen = @(Get-Content $Record | Sort-Object -Unique)
    "Sockets off loopback seen during the run that the baseline does not hold, $($seen.Count) distinct sightings, each once:"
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
