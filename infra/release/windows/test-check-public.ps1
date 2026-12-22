# SPDX-License-Identifier: AGPL-3.0-only
# Tests check-public.ps1, which refuses the Windows signing unless the
# repository is public both in the run's event and as GitHub gives it now.
# Each case runs the script in Windows PowerShell of its own, as the release's
# job does. GitHub's API is stood in for by a function named Invoke-RestMethod,
# which the script's call takes before the cmdlet: it records the address and
# the authorization it was asked with, then answers as the case says, or
# fails. One case runs the real cmdlet against a loopback port that nothing
# listens on, so that an answer that never comes refuses too. Run by
# windows-signing-test.yml; exits 1 on any failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$powershell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$script = Join-Path $PSScriptRoot 'check-public.ps1'
$folder = Join-Path ([System.IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $folder
$asked = Join-Path $folder 'asked.txt'
$answerFile = Join-Path $folder 'answer.json'
$failures = 0
$env:GITHUB_TOKEN = 'stand-in-token'

# Runs check-public.ps1 with Event as the event's visibility. With Answer, the
# stand-in answers that JSON, or fails when it is 'fail'; without it, the
# real cmdlet asks Api. Gives the exit status, the output, and what the
# stand-in was asked, or $null when it was not asked.
function Invoke-Check([string]$Event, [string]$Answer, [string]$Api = 'https://api.github.example') {
  Remove-Item -LiteralPath $asked, $answerFile -ErrorAction SilentlyContinue
  $lines = @()
  if ($Answer) {
    [System.IO.File]::WriteAllText($answerFile, $Answer)
    $lines += 'function Invoke-RestMethod {'
    $lines += '  param([string]$Uri, [hashtable]$Headers, [int]$TimeoutSec, [switch]$UseBasicParsing)'
    $lines += "  [System.IO.File]::WriteAllText('$asked', `"`$Uri `$(`$Headers['Authorization'])`")"
    $lines += "  `$text = [System.IO.File]::ReadAllText('$answerFile')"
    $lines += "  if (`$text -eq 'fail') { throw 'the stand-in refused the request' }"
    $lines += '  $text | ConvertFrom-Json'
    $lines += '}'
  }
  $lines += "& '$script' -EventVisibility '$Event' -Api '$Api' -Repository 'owner/name'"
  $lines += 'exit $LASTEXITCODE'
  $wrapper = Join-Path $folder 'case.ps1'
  [System.IO.File]::WriteAllLines($wrapper, $lines)
  $output = Invoke-Native $powershell @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $wrapper)
  $status = $LASTEXITCODE
  $request = if (Test-Path -LiteralPath $asked) { [System.IO.File]::ReadAllText($asked) } else { $null }
  @{ Status = $status; Output = $output; Asked = $request }
}

# One case: the status it must end with, and a piece of text its output must hold.
function Case([string]$what, [hashtable]$run, [int]$status, [string]$holds, [scriptblock]$also = { $null }) {
  $problem = if ($run.Status -ne $status) { "it ended $($run.Status), not $status" }
  elseif (-not $run.Output.Contains($holds)) { "its output does not hold '$holds'" }
  else { & $also $run }
  if ($null -ne $problem) { $script:failures++; Write-Output "FAIL $what`: $problem; output: $($run.Output)" }
  else { Write-Output "ok   $what" }
}

$request = 'https://api.github.example/repos/owner/name Bearer stand-in-token'
Case 'public in the event and now: passes, asking GitHub for the repository with the token' `
  (Invoke-Check 'public' '{"visibility":"public"}') 0 'The repository is public' {
  param($run) if ($run.Asked -cne $request) { "the stand-in was asked '$($run.Asked)', not '$request'" }
}
foreach ($now in @('private', 'internal', 'Public', '')) {
  Case "public in the event, '$now' now: refused" (Invoke-Check 'public' "{`"visibility`":`"$now`"}") 1 `
    "::error::Nothing is signed: GitHub now gives the repository's visibility as '$now', not public"
}
Case 'public in the event, an answer with no visibility: refused' (Invoke-Check 'public' '{"name":"name"}') 1 `
  "GitHub now gives the repository's visibility as '', not public"
Case 'public in the event, a request that fails: refused' (Invoke-Check 'public' 'fail') 1 `
  '::error::Nothing is signed: the stand-in refused the request'
foreach ($event in @('private', 'internal', 'Public', '')) {
  Case "'$event' in the event, public now: refused before GitHub is asked" (Invoke-Check $event '{"visibility":"public"}') 1 `
    "::error::Nothing is signed: The run's event gives the repository's visibility as '$event', not public" {
    param($run) if ($null -ne $run.Asked) { "the stand-in was asked '$($run.Asked)'" }
  }
}
# Port 9, discard, which nothing on a hosted runner listens on: the connection is refused.
Case 'public in the event, no answer from GitHub: refused' (Invoke-Check 'public' '' 'http://127.0.0.1:9') 1 `
  '::error::Nothing is signed:'

Remove-Item -LiteralPath $folder -Recurse
if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case held'
# Ended here, since Windows PowerShell would otherwise end with the status
# of the last program it ran, a case's check that refused as tested.
exit 0
