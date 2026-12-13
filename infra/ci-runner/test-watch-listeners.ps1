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
# 3. so is one that binds only once the process that started it detached has
#    ended, as an Engine that xrio starts outlives xrio, so that its chain of
#    parents no longer reaches the job;
# 4. a sampler that has ended fails the check and the stop;
# 5. so does one that still runs but has not sampled within 15 s;
# and, by the watch's functions:
# 6. a reading of the sockets that fails is thrown, not taken for none;
# 7. a process is stopped only if it is still the one that started when the
#    table says, so that one given a freed id is not, and its handle is taken
#    before its start is read;
# 8. a chain of parents breaks at a parent that started after its child, as a
#    reused id gives, and a process whose chain breaks is the job's only when
#    it started after the watch and runs a program from the job's folders;
# and, of the sampler's beat and its error:
# 9. the sampler goes on sampling, its count rising, while a reader holds
#    the beat open as the checks open it, letting writers in, and while
#    Get-Content reads it again and again, keeping writers out for a moment
#    each, and the checks run; and the checks pass while a writer holds the
#    beat open, as the sampler's write does;
# 10. a beat held so that no one may write it until the sampler has ended
#    ends the sampler, and the check and the stop print its error, the stop
#    even when its own last reading of the sockets fails, and each even when
#    its own query of the processes fails;
# 11. a sampler that cannot read the start's baseline keeps that error;
# 12. the start's wait for a sampler that ended before its first beat throws,
#    printing the error the sampler kept, by the start's own function;
# 13. a write of the sampler's that meets a beat held for less than it tries
#    is written once the hold is let go, and the same sampler goes on.
# 16. a UDP socket of the job's on every address is set aside only when every
#    connection of its own the audit records, each send from its port and any
#    receive, is a send to port 53 of the runner's DNS servers, on a line that
#    names those sends.
# 17. a job's line names its process's start and command line, and its
#    parent's id and command line, from the table read before the stop.
# 18. a reading Windows cancels while the runner is busy ("Call was
#    canceled by the message filter") is read again once a second later,
#    and any other failure, or a second cancelled call, ends the sampler.
# A process given a stopped process's id has no case here, since Windows does
# not do that on cue.
#
# usage: test-watch-listeners.ps1 <folder for the records>
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = "Stop"
$watch = Join-Path $PSScriptRoot "watch-listeners.ps1"
New-Item -ItemType Directory -Force $Folder | Out-Null
$failures = @()

# Runs the watch's start, then $Body with the record's path, then its stop;
# gives the stop's exit code and what it printed.
function Invoke-Watched([string]$Name, [scriptblock]$Body) {
  $record = Join-Path $Folder $Name
  & pwsh -NoProfile -NonInteractive -File $watch start $record | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "${Name}: the watch did not start" }
  & $Body $record
  $printed = & pwsh -NoProfile -NonInteractive -File $watch stop $record
  @{ Code = $LASTEXITCODE; Printed = ($printed -join "`n") }
}

# The programs, as files, so that no shell's quoting reaches them: a server on
# an address for some seconds, which waits first, when given a process's id,
# for that process to end; one that starts it detached, giving its own id;
# and one that only waits, listening on nothing.
$serverScript = Join-Path $Folder "server.js"
Set-Content $serverScript @'
const [address, seconds, launcher] = process.argv.slice(2)
const ended = (id) => {
  try {
    process.kill(Number(id), 0)
    return false
  } catch {
    return true
  }
}
const listen = () => {
  require("node:net").createServer().listen(0, address)
  setTimeout(() => process.exit(0), Number(seconds) * 1000)
}
const wait = () => (launcher === undefined || ended(launcher) ? listen() : setTimeout(wait, 100))
wait()
'@
$detachedScript = Join-Path $Folder "detached.js"
Set-Content $detachedScript @'
const child = require("node:child_process").spawn(
  process.execPath,
  [process.argv[2], "127.0.0.2", "60", String(process.pid)],
  { detached: true, stdio: "ignore" }
)
console.log(child.pid)
child.unref()
'@
$idleScript = Join-Path $Folder "idle.js"
Set-Content $idleScript @'
setTimeout(() => {}, Number(process.argv[2]) * 1000)
'@
# The program the servers run, which a sighting's line names after the name.
$nodeProgram = [regex]::Escape((Get-Command node -CommandType Application | Select-Object -First 1).Source)

function Start-Server([string]$Address, [int]$Seconds) {
  Start-Process node -ArgumentList @($serverScript, $Address, $Seconds) -PassThru -WindowStyle Hidden
}

# Whether $Process ends within $Seconds.
function Wait-Ended($Process, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while (-not $Process.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
  $Process.HasExited
}

# 1. Loopback.
$result = Invoke-Watched "loopback" {
  $process = Start-Server "127.0.0.1" 3
  if (-not (Wait-Ended $process 15)) { $script:failures += "loopback: the server on 127.0.0.1 did not end by itself" }
}
if ($result.Code -ne 0) { $failures += "loopback: the stop failed for a server on 127.0.0.1:`n$($result.Printed)" }

# 2. Off loopback, a process of the job's.
$result = Invoke-Watched "off-loopback" {
  $process = Start-Server "127.0.0.2" 60
  if (-not (Wait-Ended $process 10)) {
    $script:failures += "off loopback: the sampler did not stop the server on 127.0.0.2 within 10 s"
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "job tcp 127\.0\.0\.2:\d+ pid \d+ node $nodeProgram") {
  $failures += "off loopback: the stop did not fail naming the server on 127.0.0.2, with its program, as the job's:`n$($result.Printed)"
}

# 3. Off loopback, bound once the process that started it had ended.
$result = Invoke-Watched "orphan" {
  $orphan = [int](& node $detachedScript $serverScript)
  Start-Sleep -Seconds 1
  $process = Get-Process -Id $orphan -ErrorAction SilentlyContinue
  if ($process -and -not (Wait-Ended $process 10)) {
    $script:failures += "orphan: the sampler did not stop the server on 127.0.0.2 whose parent had ended within 10 s"
    Stop-Process -Id $orphan -Force -ErrorAction SilentlyContinue
  }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "job tcp 127\.0\.0\.2:\d+ pid \d+ node $nodeProgram") {
  $failures += "orphan: the stop did not fail naming the server on 127.0.0.2, with its program, as the job's:`n$($result.Printed)"
}

# 4. A sampler that has ended, stopped here by the id the start wrote.
$result = Invoke-Watched "sampler-ended" {
  param($record)
  Stop-Process -Id ([int](Get-Content "$record.sampler")) -Force
  Start-Sleep -Seconds 1
  $printed = & pwsh -NoProfile -NonInteractive -File $watch check $record
  if ($LASTEXITCODE -eq 0) { $script:failures += "sampler ended: the check passed:`n$($printed -join "`n")" }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "the sampler had ended before the stop") {
  $failures += "sampler ended: the stop did not fail saying so:`n$($result.Printed)"
}

# 5. A sampler that still runs but has stopped sampling: suspended here, by
# the id the start wrote, with a beat of 20 s ago written for it.
Add-Type -Namespace WatchTest -Name Native -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);
'@
$result = Invoke-Watched "sampler-stalled" {
  param($record)
  $sampler = Get-Process -Id ([int](Get-Content "$record.sampler"))
  $status = [WatchTest.Native]::NtSuspendProcess($sampler.Handle)
  if ($status -ne 0) { throw "sampler stalled: NtSuspendProcess gave $status" }
  Start-Sleep -Seconds 1
  Set-Content "$record.beat" "1 $((Get-Date).AddSeconds(-20).ToString('o'))"
  $printed = & pwsh -NoProfile -NonInteractive -File $watch check $record
  if ($LASTEXITCODE -eq 0) { $script:failures += "sampler stalled: the check passed:`n$($printed -join "`n")" }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "the sampler had not sampled within 15 s before the stop") {
  $failures += "sampler stalled: the stop did not fail saying so:`n$($result.Printed)"
}

# The beat's count in $Record, read again where a write empties it for a moment.
function Get-BeatCount([string]$Record) {
  foreach ($try in 1..50) {
    $parts = "$(Get-Content "$Record.beat" -ErrorAction SilentlyContinue)" -split " "
    if ($parts.Count -eq 2) { return [int]$parts[0] }
    Start-Sleep -Milliseconds 20
  }
  throw "no beat in $Record.beat"
}

# 9. Readers of the beat while the sampler writes it: before the beat was
# shared, the first write that met such a read ended the sampler.
$result = Invoke-Watched "beat-read" {
  param($record)
  $start = Get-BeatCount $record
  # A handle held for 5 s, as the checks open the beat.
  $sharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
  $held = [IO.File]::Open("$record.beat", [IO.FileMode]::Open, [IO.FileAccess]::Read, $sharing)
  try { Start-Sleep -Seconds 5 } finally { $held.Dispose() }
  $shared = Get-BeatCount $record
  if ($shared -lt $start + 2) { $script:failures += "beat read: $($shared - $start) samples while a shared handle held the beat for 5 s" }
  # Get-Content's reads for 5 s on end, with a check each second.
  $end = (Get-Date).AddSeconds(5)
  $next = Get-Date
  while ((Get-Date) -lt $end) {
    $null = Get-Content "$record.beat" -ErrorAction SilentlyContinue
    if ((Get-Date) -ge $next) {
      $printed = & pwsh -NoProfile -NonInteractive -File $watch check $record
      if ($LASTEXITCODE -ne 0) { $script:failures += "beat read: a check failed:`n$($printed -join "`n")" }
      $next = (Get-Date).AddSeconds(1)
    }
  }
  $read = Get-BeatCount $record
  if ($read -lt $shared + 2) { $script:failures += "beat read: $($read - $shared) samples while Get-Content read the beat for 5 s" }
  # A writer holding the beat open, as the sampler's write does, while checks
  # read it: a check whose read kept writers out could not open it, and would
  # find no beat.
  $writer = [IO.File]::Open("$record.beat", [IO.FileMode]::Open, [IO.FileAccess]::Write, $sharing)
  try {
    foreach ($try in 1..3) {
      $printed = & pwsh -NoProfile -NonInteractive -File $watch check $record
      if ($LASTEXITCODE -ne 0) { $script:failures += "beat read: a check failed while a writer held the beat:`n$($printed -join "`n")" }
    }
  } finally {
    $writer.Dispose()
  }
}
if ($result.Code -ne 0) {
  $failures += "beat read: the stop failed:`n$($result.Printed)"
}

# 10. A beat held so that no one may write it, until the sampler has ended,
# 15 s at most, and then let go.
$result = Invoke-Watched "beat-held" {
  param($record)
  $sampler = Get-Process -Id ([int](Get-Content "$record.sampler"))
  # Taken between two of the sampler's writes, which hold the file for a moment.
  $held = $null
  foreach ($try in 1..50) {
    try {
      $held = [IO.File]::Open("$record.beat", [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
      break
    } catch [IO.IOException] {
      Start-Sleep -Milliseconds 20
    }
  }
  if (-not $held) { throw "beat held: the beat could not be taken" }
  try {
    if (-not $sampler.WaitForExit(15000)) { $script:failures += "beat held: the sampler did not end within 15 s" }
  } finally {
    $held.Dispose()
  }
  $printed = (& pwsh -NoProfile -NonInteractive -File $watch check $record) -join "`n"
  if ($LASTEXITCODE -eq 0 -or $printed -notmatch "The sampler's error:" -or $printed -notmatch "Write-Beat") {
    $script:failures += "beat held: the check did not fail printing the sampler's error:`n$printed"
  }
  # A stop whose last reading of the sockets fails, as the sampler's might have.
  $printed = (& pwsh -NoProfile -NonInteractive -Command {
      param($Watch, $Record)
      function Get-NetUDPEndpoint { throw "a reading that failed" }
      & $Watch stop $Record
    } -args $watch, $record 2>&1) -join "`n"
  if ($LASTEXITCODE -eq 0 -or $printed -notmatch "The sampler's error:" -or $printed -notmatch "Write-Beat") {
    $script:failures += "beat held: a stop whose reading failed did not print the sampler's error:`n$printed"
  }
  # A check and a stop whose query of the processes fails, as the sampler's
  # might have: each must print the sampler's error before it fails.
  foreach ($step in "check", "stop") {
    $printed = (& pwsh -NoProfile -NonInteractive -Command {
        param($Watch, $Step, $Record)
        function Get-CimInstance { throw "a query that failed" }
        & $Watch $Step $Record
      } -args $watch, $step, $record 2>&1) -join "`n"
    if ($LASTEXITCODE -eq 0 -or $printed -notmatch "The sampler's error:" -or $printed -notmatch "Write-Beat" -or
      $printed -notmatch "a query that failed") {
      $script:failures += "beat held: a $step whose query of the processes failed did not print the sampler's error:`n$printed"
    }
  }
}
if ($result.Code -eq 0 -or $result.Printed -notmatch "the sampler had ended before the stop" -or
  $result.Printed -notmatch "The sampler's error:") {
  $failures += "beat held: the stop did not fail printing the sampler's error:`n$($result.Printed)"
}

# 11. A sampler started on a record with no baseline, which it reads first.
$bare = Join-Path $Folder "no-baseline"
& pwsh -NoProfile -NonInteractive -File $watch sample $bare 2>$null | Out-Null
$kept = "$(Get-Content "$bare.sampler-error" -Raw -ErrorAction SilentlyContinue)"
if ($LASTEXITCODE -eq 0 -or $kept -notmatch "no-baseline\.baseline") {
  $failures += "no baseline: the sampler did not end keeping its error:`n$kept"
}

# The beat in $Record as its count and its time, read as the checks read it,
# letting the sampler write meanwhile; nothing where a write has emptied it.
function Get-SharedBeat([string]$Record) {
  $sharing = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
  try {
    $stream = [IO.File]::Open("$Record.beat", [IO.FileMode]::Open, [IO.FileAccess]::Read, $sharing)
  } catch [IO.IOException] {
    return
  }
  try {
    $parts = [IO.StreamReader]::new($stream).ReadToEnd().Trim() -split " "
  } finally {
    $stream.Dispose()
  }
  if ($parts.Count -eq 2) { @{ Count = [int]$parts[0]; At = [datetime]::Parse($parts[1], $null, "RoundtripKind") } }
}

# 13. A beat held for 0.6 s so that no one may write it, and let go for
# 0.2 s, again and again until a write of the sampler's met a hold: the
# sampler times a beat as it begins its write, so a beat whose time falls
# within a hold was begun while the file was held, and was written only once
# the hold was let go. The same sampler then goes on.
$result = Invoke-Watched "beat-recovered" {
  param($record)
  $sampler = Get-Process -Id ([int](Get-Content "$record.sampler"))
  $met = $null
  $deadline = (Get-Date).AddSeconds(30)
  while (-not $met -and (Get-Date) -lt $deadline) {
    try {
      $held = [IO.File]::Open("$record.beat", [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    } catch [IO.IOException] {
      # The sampler's write holds it for a moment.
      Start-Sleep -Milliseconds 20
      continue
    }
    $from = Get-Date
    try {
      Start-Sleep -Milliseconds 600
    } finally {
      $to = Get-Date
      $held.Dispose()
    }
    Start-Sleep -Milliseconds 200
    $beat = Get-SharedBeat $record
    # A beat timed in the hold's last 0.1 s might have been opened only after it.
    if ($beat -and $beat.At -gt $from -and $beat.At -lt $to.AddMilliseconds(-100)) { $met = $beat }
  }
  if (-not $met) {
    $script:failures += "beat recovered: no write of the sampler's met a hold within 30 s"
  } elseif ($sampler.HasExited) {
    $script:failures += "beat recovered: the sampler ended after its write met a hold"
  } else {
    # Read until a later beat is whole, for up to 5 s, since a read that
    # meets the sampler's write finds the beat empty.
    $deadline = (Get-Date).AddSeconds(5)
    do {
      Start-Sleep -Milliseconds 200
      $later = Get-SharedBeat $record
    } until (($later -and $later.Count -gt $met.Count) -or (Get-Date) -gt $deadline)
    if (-not $later -or $later.Count -le $met.Count) {
      $script:failures += "beat recovered: the sampler wrote no beat after the one that met a hold"
    }
  }
}
if ($result.Code -ne 0) {
  $failures += "beat recovered: the stop failed:`n$($result.Printed)"
}

# 6. to 8., and 12., by the watch's functions, in a scope of their own.
$functions = & {
  . $watch
  $found = @()

  # 6. A reading that fails, as a cmdlet's does: with an error that does not
  # end the command unless -ErrorAction says so.
  function Get-NetUDPEndpoint {
    [CmdletBinding()] param()
    Write-Error "a reading that failed"
  }
  try {
    Get-Sockets | Out-Null
    $found += "a failed reading: Get-Sockets took it for none"
  } catch {
    if ("$_" -notmatch "a reading that failed") { $found += "a failed reading: Get-Sockets threw $_" }
  }
  Remove-Item Function:\Get-NetUDPEndpoint

  # 7. A process stopped only as itself.
  $process = Start-Process node -ArgumentList @($idleScript, 60) -PassThru -WindowStyle Hidden
  Start-Sleep -Milliseconds 500
  $started = (Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)").CreationDate
  if (Stop-SameProcess $process.Id $started.AddSeconds(-5)) { $found += "another start: the process was stopped" }
  if ($process.HasExited) { $found += "another start: the process ended" }
  if (-not (Stop-SameProcess $process.Id $started)) { $found += "its own start: the process was not stopped" }
  if (-not (Wait-Ended $process 5)) {
    $found += "its own start: the process did not end"
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  }
  # The order of what it does to a stand-in for the process: its handle taken
  # before its start is read and before it is stopped.
  $steps = [Collections.Generic.List[string]]::new()
  $stand = [pscustomobject]@{}
  $stand | Add-Member ScriptProperty Handle { $steps.Add("handle"); [IntPtr]1 }
  $stand | Add-Member ScriptProperty StartTime { $steps.Add("start"); $standStart }
  $stand | Add-Member ScriptMethod Kill { $steps.Add("stop") }
  $standStart = Get-Date
  try {
    if (-not (Stop-IfStarted $stand $standStart)) { $found += "the handle first: the stand-in was not stopped" }
  } catch {
    $found += "the handle first: Stop-IfStarted threw $_"
  }
  if (($steps -join " ") -ne "handle start stop") { $found += "the handle first: the steps were $($steps -join ', ')" }
  # A process that ended before its handle was taken is not stopped, and
  # nothing is thrown.
  $ended = [pscustomobject]@{}
  $ended | Add-Member ScriptProperty Handle { throw [InvalidOperationException]::new("No process is associated with this object.") }
  try {
    if (Stop-IfStarted $ended $standStart) { $found += "an ended process: it was taken as stopped" }
  } catch {
    $found += "an ended process: Stop-IfStarted threw $_"
  }

  # 8. Chains of parents in a made-up table, where 1 is the Runner.Worker.
  $since = [datetime]"2026-01-01T12:00:00"
  $program = Join-Path ([IO.Path]::GetTempPath()) "node.exe"
  $system = "C:\Windows\System32\svchost.exe"
  $table = @{
    1 = @{ Parent = 0; Started = $since.AddHours(-1); Program = $system }
    2 = @{ Parent = 1; Started = $since.AddMinutes(1); Program = $program }
    3 = @{ Parent = 2; Started = $since.AddMinutes(2); Program = $program }
    # Its parent's id now names a process that started after it.
    4 = @{ Parent = 5; Started = $since.AddMinutes(3); Program = $program }
    5 = @{ Parent = 1; Started = $since.AddMinutes(4); Program = $program }
    # Its parent has ended.
    6 = @{ Parent = 99; Started = $since.AddMinutes(5); Program = $program }
    7 = @{ Parent = 99; Started = $since.AddMinutes(5); Program = $system }
    8 = @{ Parent = 99; Started = $since.AddMinutes(-5); Program = $program }
  }
  $expected = @{ 2 = $true; 3 = $true; 4 = $true; 6 = $true; 7 = $false; 8 = $false }
  foreach ($id in $expected.Keys) {
    if ((Test-Job $id 1 $table $since) -ne $expected[$id]) { $found += "the made-up table: process $id is not $($expected[$id])" }
  }
  # Process 4 is the job's by its program, not through process 5, whose id
  # its parent's was: with a system program it is not.
  $table[4].Program = $system
  if (Test-Job 4 1 $table $since) { $found += "the made-up table: process 4, from the system's folders, is the job's through a reused id" }

  # 12. The start's wait for a sampler that ended before its first beat,
  # having kept its error, as case 11's sampler does.
  $errorFile = Join-Path $Folder "ended-early.sampler-error"
  Set-Content $errorFile "System.IO.IOException: a reading that failed"
  $gone = [pscustomobject]@{ HasExited = $true; Id = 4242 }
  $printed = (& {
      try {
        Wait-FirstBeat $gone (Join-Path $Folder "ended-early.beat") $errorFile
      } catch {
        "threw: $_"
      }
    }) -join "`n"
  if ($printed -notmatch "The sampler's error:`nSystem\.IO\.IOException: a reading that failed" -or
    $printed -notmatch "threw: The sampler, process 4242, did not sample") {
    $found += "a sampler that ended: the start's wait did not throw printing its error:`n$printed"
  }

  # 14. A sighting's process, from its entry in the table: its name and
  # program, named only for a process that started by the time the query that
  # found its socket ended. The table is read after the sockets, so an entry
  # that started later is a process given the id since, as Windows may.
  $read = [datetime]"2026-12-12T12:00:00"
  $sightings = @(
    @{ What = "its own process"; Process = @{ Started = $read.AddSeconds(-1); Program = "C:\Tools\server.exe"; Name = "server" }; Expected = "server C:\Tools\server.exe" },
    @{ What = "its own process, started as the query ended"; Process = @{ Started = $read; Program = "C:\Tools\server.exe"; Name = "server" }; Expected = "server C:\Tools\server.exe" },
    @{ What = "a process given the id after the query"; Process = @{ Started = $read.AddSeconds(1); Program = "C:\Tools\other.exe"; Name = "other" }; Expected = "(process not read)" },
    @{ What = "no process of the id"; Process = $null; Expected = "(process not read)" },
    @{ What = "its own process, whose program was not read"; Process = @{ Started = $read.AddSeconds(-1); Program = $null; Name = "server" }; Expected = "server (program not read)" }
  )
  foreach ($case in $sightings) {
    $named = Get-SocketProcess $case.Process $read
    if ($named -ne $case.Expected) { $found += "a sighting's process, $($case.What): $named" }
  }

  # 15. The same, through Get-NewSockets, with the readers stood in for: a
  # socket whose process started while the sockets were being read, after the
  # watch began reading them, is named; one whose entry started after the
  # reading, a process given the id since, is not.
  function Get-NetTCPConnection {
    [CmdletBinding()] param([string]$State)
  }
  function Get-NetUDPEndpoint {
    [CmdletBinding()] param()
    $script:ownerStarted = Get-Date
    Start-Sleep -Milliseconds 20
    [pscustomobject]@{ LocalAddress = "127.0.0.2"; LocalPort = 5353; OwningProcess = 4242 }
  }
  foreach ($case in @(
      @{ What = "started during the reading"; Later = 0; Expected = "other udp 127.0.0.2:5353 pid 4242 server C:\Tools\server.exe" },
      @{ What = "given the id after the reading"; Later = 5; Expected = "other udp 127.0.0.2:5353 pid 4242 (process not read)" }
    )) {
    $later = $case.Later
    function Get-ProcessTable {
      @{ 4242 = @{ Parent = 99; Started = $script:ownerStarted.AddSeconds($later); Program = "C:\Tools\server.exe"; Name = "server" } }
    }
    $lines = @(Get-NewSockets @() 1 (Get-Date).AddMinutes(-1))
    if ($lines.Count -ne 1 -or $lines[0] -ne $case.Expected) {
      $found += "Get-NewSockets, a socket's process $($case.What): $($lines -join '; ')"
    }
  }
  Remove-Item Function:\Get-NetTCPConnection, Function:\Get-NetUDPEndpoint, Function:\Get-ProcessTable

  # 16. A resolver's socket among the job's: a UDP socket on every address
  # whose every connection the audit records is a send to port 53 of the
  # runner's DNS servers is set aside, on a line naming its sends; any other
  # send, a receive, a server not the runner's, a socket on one address, or no
  # send recorded keeps it the job's. Process 1 is the Runner.Worker.
  $dns = @("192.0.2.53")
  function Get-NetTCPConnection {
    [CmdletBinding()] param([string]$State)
  }
  $workerStarted = (Get-Date).AddHours(-1)
  $browserStarted = (Get-Date).AddMinutes(-1)
  function Get-ProcessTable {
    @{
      1 = @{ Parent = 0; Started = $workerStarted; Program = "C:\Runner\Runner.Worker.exe"; Name = "Runner.Worker"; CommandLine = "Runner.Worker.exe spawnclient" }
      4242 = @{ Parent = 1; Started = $browserStarted; Program = "C:\Tools\browser.exe"; Name = "browser"; CommandLine = "browser.exe --type=utility" }
    }
  }
  # What a job's line adds about process 4242: its start, its command line and its parent's.
  $detail = ", started $($browserStarted.ToUniversalTime().ToString('o')), command line: browser.exe --type=utility, parent 1: Runner.Worker.exe spawnclient"
  $toDns = @{ Outbound = $true; SourcePort = 53800; Address = "192.0.2.53"; Port = 53 }
  foreach ($case in @(
      @{ What = "sends to the runner's DNS server alone"; Address = "0.0.0.0"; Audited = @($toDns, $toDns); Expected = "resolver udp 0.0.0.0:53800 pid 4242 browser C:\Tools\browser.exe, set aside: it sent only to the runner's DNS servers, 192.0.2.53:53 (2)" },
      @{ What = "the same on IPv6's every address"; Address = "::"; Audited = @($toDns); Expected = "resolver udp :::53800 pid 4242 browser C:\Tools\browser.exe, set aside: it sent only to the runner's DNS servers, 192.0.2.53:53 (1)" },
      @{ What = "a send elsewhere beside its lookups"; Address = "0.0.0.0"; Audited = @($toDns, @{ Outbound = $true; SourcePort = 53800; Address = "198.51.100.7"; Port = 3478 }); Expected = "job udp 0.0.0.0:53800 pid 4242 browser C:\Tools\browser.exe$detail" },
      @{ What = "a lookup to a server not the runner's"; Address = "0.0.0.0"; Audited = @(@{ Outbound = $true; SourcePort = 53800; Address = "198.51.100.53"; Port = 53 }); Expected = "job udp 0.0.0.0:53800 pid 4242 browser C:\Tools\browser.exe$detail" },
      @{ What = "a receive"; Address = "0.0.0.0"; Audited = @($toDns, @{ Outbound = $false; SourcePort = 53; Address = "192.0.2.53"; Port = 53800 }); Expected = "job udp 0.0.0.0:53800 pid 4242 browser C:\Tools\browser.exe$detail" },
      @{ What = "one address, not every one"; Address = "198.51.100.4"; Audited = @($toDns); Expected = "job udp 198.51.100.4:53800 pid 4242 browser C:\Tools\browser.exe$detail" },
      @{ What = "no send recorded"; Address = "0.0.0.0"; Audited = @(); Expected = "job udp 0.0.0.0:53800 pid 4242 browser C:\Tools\browser.exe$detail" },
      @{ What = "a socket on port 53 whose process looked up from another socket"; Address = "0.0.0.0"; LocalPort = 53; Audited = @(@{ Outbound = $true; SourcePort = 50000; Address = "192.0.2.53"; Port = 53 }); Expected = "job udp 0.0.0.0:53 pid 4242 browser C:\Tools\browser.exe$detail" }
    )) {
    $address = $case.Address
    $audited = $case.Audited
    $localPort = if ($case.LocalPort) { $case.LocalPort } else { 53800 }
    function Get-NetUDPEndpoint {
      [CmdletBinding()] param()
      [pscustomobject]@{ LocalAddress = $address; LocalPort = $localPort; OwningProcess = 4242 }
    }
    function Get-AuditedConnections([int]$Port, [int]$Id, [datetime]$Since) {
      if ($Port -eq $localPort -and $Id -eq 4242) { $audited }
    }
    $lines = @(Get-NewSockets @() 1 (Get-Date).AddMinutes(-2) $dns)
    if ($lines.Count -ne 1 -or $lines[0] -ne $case.Expected) {
      $found += "a resolver's socket, $($case.What): $($lines -join '; ')"
    }
  }
  Remove-Item Function:\Get-NetTCPConnection, Function:\Get-NetUDPEndpoint, Function:\Get-ProcessTable, Function:\Get-AuditedConnections

  # 17. What a job's line adds about its process: its start, its command line
  # and its parent's, only where the entry is the socket's own process, and the
  # parent's only where the parent started before it.
  $read = [datetime]"2026-12-13T12:00:00Z"
  $child = @{ Parent = 7; Started = $read.AddSeconds(-5); CommandLine = "chrome.exe --type=utility" }
  $details = @(
    @{ What = "its process and its parent"; Process = $child; Parent = @{ Started = $read.AddMinutes(-1); CommandLine = "chrome.exe" }; Expected = ", started 2026-12-13T11:59:55.0000000Z, command line: chrome.exe --type=utility, parent 7: chrome.exe" },
    @{ What = "a parent's id given to a later process"; Process = $child; Parent = @{ Started = $read.AddSeconds(-1); CommandLine = "other.exe" }; Expected = ", started 2026-12-13T11:59:55.0000000Z, command line: chrome.exe --type=utility, parent 7: (ended)" },
    @{ What = "an ended parent"; Process = $child; Parent = $null; Expected = ", started 2026-12-13T11:59:55.0000000Z, command line: chrome.exe --type=utility, parent 7: (ended)" },
    @{ What = "a command line not read"; Process = @{ Parent = 7; Started = $read.AddSeconds(-5); CommandLine = $null }; Parent = $null; Expected = ", started 2026-12-13T11:59:55.0000000Z, command line: (command line not read), parent 7: (ended)" },
    @{ What = "a process given the id after the reading"; Process = @{ Parent = 7; Started = $read.AddSeconds(1); CommandLine = "other.exe" }; Parent = $null; Expected = "" },
    @{ What = "no process of the id"; Process = $null; Parent = $null; Expected = "" }
  )
  foreach ($case in $details) {
    $added = Get-JobDetail $case.Process $case.Parent $read
    if ($added -ne $case.Expected) { $found += "a job's detail, $($case.What): $added" }
  }

  # 18. A reading Windows cancels while the runner is busy is read again
  # once; any other failure, and a second cancelled call, is thrown.
  $canceled = "Call was canceled by the message filter."
  foreach ($case in @(
      @{ What = "a cancelled call, then a reading"; Failures = @($canceled); Expected = "read"; Calls = 2 },
      @{ What = "another failure"; Failures = @("Access is denied."); Expected = "threw: Access is denied."; Calls = 1 },
      @{ What = "two cancelled calls"; Failures = @($canceled, $canceled); Expected = "threw: $canceled"; Calls = 2 }
    )) {
    $script:failures18 = [Collections.Generic.Queue[string]]::new([string[]]$case.Failures)
    $script:calls18 = 0
    $result = & {
      try {
        Invoke-Sample {
          $script:calls18 += 1
          if ($script:failures18.Count -gt 0) { throw [Exception]::new($script:failures18.Dequeue()) }
          "read"
        }
      } catch {
        "threw: $($_.Exception.Message)"
      }
    }
    if ($result -ne $case.Expected -or $script:calls18 -ne $case.Calls) {
      $found += "a sample, $($case.What): $result after $($script:calls18) readings"
    }
  }
  $found
}
$failures += @($functions)

if ($failures.Count -gt 0) {
  foreach ($failure in $failures) { "::error::$failure" }
  exit 1
}
"The watch passed a server on 127.0.0.1, stopped and failed on one on 127.0.0.2 with its parent running or ended, failed with its sampler ended or not sampling, kept sampling while its beat was read, passed its checks while a writer held the beat, failed printing the sampler's error when its beat could not be written, even with the stop's own reading or the check's and the stop's query of the processes failed, kept the error of a sampler with no baseline, threw from the start's wait for a sampler that ended printing its error, wrote a beat held for less than it tries once let go and went on, threw a failed reading, stopped a process only as itself and through its handle, read the made-up chains of parents, named a sighting's process and program only for the socket's own process, set aside a resolver's socket only for sends to the runner's DNS servers alone, named a stopped process's command line and its parent's, and read a cancelled call again once"
# The cases' stops that failed, as they should, leave their exit code in
# LASTEXITCODE, which the runner's shell would give as the step's.
exit 0
