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
# a folder to unpack into that exists. Exits 1 on any failure.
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

$verify = Join-Path $PSScriptRoot 'verify-archive.ps1'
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

# Runs verify-archive.ps1 on <name> of Archives, unpacking into a new folder
# unless Folder is given, with SHA256SUMS or the lines Lines in its place.
function Invoke-Verify {
  param([string]$Name, [string]$Certificate = $Record, [string[]]$Lines, [string]$Folder)
  $script:case++
  $given = $sums
  if ($PSBoundParameters.ContainsKey('Lines')) {
    $given = Join-Path $scratch "sums-$script:case"
    [System.IO.File]::WriteAllLines($given, $Lines)
  }
  if (-not $Folder) { $Folder = Join-Path $scratch "unpacked-$script:case" }
  & $verify -Archive (Join-Path $Archives $Name) -Sums $given -Folder $Folder -Certificate $Certificate
}

# Whether verify-archive.ps1 refuses, with a message that holds each of Parts.
function Refused([string]$what, [scriptblock]$call, [string[]]$parts) {
  $problem = try { $null = & $call; 'it was not refused' } catch {
    $message = $_.Exception.Message
    $absent = @($parts | Where-Object { -not $message.Contains($_) })
    if ($absent.Count -gt 0) { "it was refused with: $message" }
  }
  Report $what $problem
}

$lines = [System.IO.File]::ReadAllLines($sums)
$line = @($lines | Where-Object { $_.EndsWith(' *signed.tar.xz', [StringComparison]::Ordinal) })[0]

$problem = try {
  $said = (Invoke-Verify 'signed.tar.xz') -join "`n"
  if (-not $said.Contains("each of its $count PE files passes signtool verify /pa, signed by $($mine.sha1)")) { "it said: $said" }
} catch { "it was refused with: $($_.Exception.Message)" }
Report 'the archive packed from files its record signed passes' $problem

Refused "the release's own certificate refuses it" { Invoke-Verify 'signed.tar.xz' (Join-Path $PSScriptRoot 'certificate.txt') } @(
  "$count of its $count PE files are refused", "signed by the certificate $($mine.sha1), not $($release.sha1)")
Refused 'the other certificate refuses it' { Invoke-Verify 'signed.tar.xz' $Other } @(
  "$count of its $count PE files are refused", "signed by the certificate $($mine.sha1), not $($theirs.sha1)")
Refused 'the files the other certificate signed are refused' { Invoke-Verify 'other.tar.xz' } @(
  "$count of its $count PE files are refused", "signed by the certificate $($theirs.sha1), not $($mine.sha1)")
Refused 'the unsigned files are refused' { Invoke-Verify 'unsigned.tar.xz' } @(
  "$count of its $count PE files are refused", 'signtool verify /pa refused it')
Refused 'a file changed after its signing is refused, alone' { Invoke-Verify 'changed.tar.xz' } @(
  "1 of its $count PE files are refused", 'chrome.exe: signtool verify /pa refused it')
Refused 'an archive that lacks a listed file is refused' { Invoke-Verify 'missing.tar.xz' } @(
  'holds no PE file chrome_elf.dll, which signed-files.txt lists')
Refused 'a PE file more, found by its header, is refused' { Invoke-Verify 'renamed.tar.xz' } @(
  'holds the PE files resources.bin, which signed-files.txt does not list')
Refused 'a PE file more, in a folder, is refused' { Invoke-Verify 'nested.tar.xz' } @(
  'holds the PE files swiftshader/extra.dll, which signed-files.txt does not list')
Refused 'an archive cut short is refused' { Invoke-Verify 'cut.tar.xz' } @("cut.tar.xz: Windows' tar could not unpack it")

$wrong = ('0' * 64) + ' *signed.tar.xz'
Refused 'a SHA256SUMS that gives another SHA-256 is refused' { Invoke-Verify 'signed.tar.xz' -Lines @($wrong) } @(
  "the $('0' * 64) SHA256SUMS gives it")
Refused 'a SHA256SUMS that leaves the archive out is refused' {
  Invoke-Verify 'signed.tar.xz' -Lines @($lines | Where-Object { $_ -cne $line })
} @('names signed.tar.xz 0 times, not once')
Refused 'a SHA256SUMS that names it twice is refused' { Invoke-Verify 'signed.tar.xz' -Lines @($line, $line) } @(
  'names signed.tar.xz 2 times, not once')
Refused 'a SHA256SUMS with a line of another form is refused' {
  Invoke-Verify 'signed.tar.xz' -Lines @($line, 'not a line of sha256sum')
} @('a line is not as sha256sum writes it: not a line of sha256sum')
$existing = Join-Path $scratch 'existing'
$null = New-Item -ItemType Directory -Path $existing
Refused 'a folder that exists is refused' { Invoke-Verify 'signed.tar.xz' -Folder $existing } @("$existing exists already")

if ($failures -gt 0) {
  Write-Output "$failures failed"
  exit 1
}
Write-Output 'every case passed'
# Not the status of the last program a case ran, as a refused archive's tar.
exit 0
