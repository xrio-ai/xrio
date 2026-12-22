# SPDX-License-Identifier: AGPL-3.0-only
# Tests verify-archive.ps1 on the archives make-verify-archives.py made in
# Archives, with the runner's own signtool and two certificates made for this
# run and trusted on the runner alone: Record's, which signed the stand-ins of
# signed.tar.xz, and Other's. verify-archive.ps1 must pass signed.tar.xz with
# Record, and refuse, each with its own message: that archive with the
# release's own certificate.txt or with Other; the archive whose files Other
# signed; the unsigned one; one whose chrome.exe changed after its signing;
# one that lacks a listed file; one with a PE file more, named as no PE file
# is or in a folder; one cut short; a SHA256SUMS that gives another SHA-256,
# leaves the archive out, names it twice or holds a line of another form; and
# a folder to unpack into that exists.
#
# Each case runs verify-archive.ps1 as the release's step windows-verify runs
# it: a script of the step's lines, $ErrorActionPreference Stop and the call
# by the script's path from the repository's root, dot-sourced by Windows
# PowerShell with the step's flags, so that its exit status is the step's.
# A pass must exit 0 and say so; a refusal must exit with another status and
# say why. Windows PowerShell ends such a step with the status of the last
# native program it ran when nothing ended it otherwise, so each case's status
# is read, not inferred from its output. Exits 1 on any failure, and 0 only
# when every case passed.
#
# Usage: test-verify-archive.ps1 -Archives <folder> -Record <record> -Other <record>
param(
  [Parameter(Mandatory)][string]$Archives,
  [Parameter(Mandatory)][string]$Record,
  [Parameter(Mandatory)][string]$Other
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).Path
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$release = Read-Record (Join-Path $PSScriptRoot 'certificate.txt') @('sha1')
$mine = Read-Record $Record @('sha1')
$theirs = Read-Record $Other @('sha1')
$count = @(Read-SignedFiles).Count
$sums = Join-Path $Archives 'SHA256SUMS'
$scratch = Join-Path $env:RUNNER_TEMP 'test-verify-archive'
$null = New-Item -ItemType Directory -Path $scratch
$case = 0
$failures = 0

function Report([string]$what, $problem) {
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}

# Runs verify-archive.ps1 on <name> of Archives as the release's step runs
# it, unpacking into a new folder unless Folder is given, with SHA256SUMS or
# the lines Lines in its place. Gives its exit status and all it printed.
function Invoke-Verify {
  param([string]$Name, [string]$Certificate = $Record, [string[]]$Lines, [string]$Folder)
  $script:case++
  $given = $sums
  if ($PSBoundParameters.ContainsKey('Lines')) {
    $given = Join-Path $scratch "sums-$script:case"
    [System.IO.File]::WriteAllLines($given, $Lines)
  }
  if (-not $Folder) { $Folder = Join-Path $scratch "unpacked-$script:case" }
  $step = Join-Path $scratch "step-$script:case.ps1"
  [System.IO.File]::WriteAllLines($step, [string[]]@(
      "`$ErrorActionPreference = 'Stop'",
      "infra/release/windows/verify-archive.ps1 -Archive `"$(Join-Path $Archives $Name)`" -Sums `"$given`" -Folder `"$Folder`" -Certificate `"$Certificate`""
    ))
  Push-Location -LiteralPath $root
  try {
    $out = Invoke-Native $powershell @('-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ". '$step'")
    $status = $LASTEXITCODE
  } finally { Pop-Location }
  [pscustomobject]@{ Status = $status; Output = $out }
}

# Whether Text holds Part, read with no white space in either, since Windows
# PowerShell may break an error's message across lines where it prints it.
function Test-Holds([string]$Text, [string]$Part) {
  ($Text -replace '\s', '').Contains(($Part -replace '\s', ''))
}

# Whether the run Ran, as Invoke-Verify gives it, was refused: an exit status
# other than 0, and a message that holds each of Parts.
function Refused([string]$what, $ran, [string[]]$parts) {
  $absent = @($parts | Where-Object { -not (Test-Holds $ran.Output $_) })
  $problem = if ($ran.Status -eq 0) { "it exited 0, printing: $($ran.Output)" }
  elseif ($absent.Count -gt 0) { "it exited $($ran.Status), printing: $($ran.Output)" }
  Report $what $problem
}

$lines = [System.IO.File]::ReadAllLines($sums)
$line = @($lines | Where-Object { $_.EndsWith(' *signed.tar.xz', [StringComparison]::Ordinal) })[0]

$ran = Invoke-Verify 'signed.tar.xz'
$problem = if ($ran.Status -ne 0) { "it exited $($ran.Status), printing: $($ran.Output)" }
elseif (-not (Test-Holds $ran.Output "each of its $count PE files passes signtool verify /pa, signed by $($mine.sha1)")) {
  "it exited 0, printing: $($ran.Output)"
}
Report 'the archive packed from files its record signed passes, and exits 0' $problem

Refused "the release's own certificate refuses it" (Invoke-Verify 'signed.tar.xz' (Join-Path $PSScriptRoot 'certificate.txt')) @(
  "$count of its $count PE files are refused", "signed by the certificate $($mine.sha1), not $($release.sha1)")
Refused 'the other certificate refuses it' (Invoke-Verify 'signed.tar.xz' $Other) @(
  "$count of its $count PE files are refused", "signed by the certificate $($mine.sha1), not $($theirs.sha1)")
Refused 'the files the other certificate signed are refused' (Invoke-Verify 'other.tar.xz') @(
  "$count of its $count PE files are refused", "signed by the certificate $($theirs.sha1), not $($mine.sha1)")
Refused 'the unsigned files are refused' (Invoke-Verify 'unsigned.tar.xz') @(
  "$count of its $count PE files are refused", 'signtool verify /pa refused it')
Refused 'a file changed after its signing is refused, alone' (Invoke-Verify 'changed.tar.xz') @(
  "1 of its $count PE files are refused", 'chrome.exe: signtool verify /pa refused it')
Refused 'an archive that lacks a listed file is refused' (Invoke-Verify 'missing.tar.xz') @(
  'holds no PE file chrome_elf.dll, which signed-files.txt lists')
Refused 'a PE file more, found by its header, is refused' (Invoke-Verify 'renamed.tar.xz') @(
  'holds the PE files resources.bin, which signed-files.txt does not list')
Refused 'a PE file more, in a folder, is refused' (Invoke-Verify 'nested.tar.xz') @(
  'holds the PE files swiftshader/extra.dll, which signed-files.txt does not list')
Refused 'an archive cut short is refused' (Invoke-Verify 'cut.tar.xz') @("cut.tar.xz: Windows' tar could not unpack it")

$wrong = ('0' * 64) + ' *signed.tar.xz'
Refused 'a SHA256SUMS that gives another SHA-256 is refused' (Invoke-Verify 'signed.tar.xz' -Lines @($wrong)) @(
  "the $('0' * 64) SHA256SUMS gives it")
Refused 'a SHA256SUMS that leaves the archive out is refused' (
  Invoke-Verify 'signed.tar.xz' -Lines @($lines | Where-Object { $_ -cne $line })
) @('names signed.tar.xz 0 times, not once')
Refused 'a SHA256SUMS that names it twice is refused' (Invoke-Verify 'signed.tar.xz' -Lines @($line, $line)) @(
  'names signed.tar.xz 2 times, not once')
Refused 'a SHA256SUMS with a line of another form is refused' (
  Invoke-Verify 'signed.tar.xz' -Lines @($line, 'not a line of sha256sum')
) @('a line is not as sha256sum writes it: not a line of sha256sum')
$existing = Join-Path $scratch 'existing'
$null = New-Item -ItemType Directory -Path $existing
Refused 'a folder that exists is refused' (Invoke-Verify 'signed.tar.xz' -Folder $existing) @("$existing exists already, a refusal it does not give")

if ($failures -gt 0) {
  Write-Output "$failures failed"
  exit 1
}
Write-Output 'every case passed'
# Not the status of the last program a case ran, as a refused archive's tar.
exit 0
