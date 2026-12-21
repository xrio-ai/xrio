# SPDX-License-Identifier: AGPL-3.0-only
# Signs the Windows build's executables and libraries with the release's
# certificate, which a signed-in signing client gives Windows' certificate
# store, then dates each signature at the time stamp server and checks it.
#
# It signs exactly the files signed-files.txt lists, each as the job before it
# handed it over: Folder must hold those files and nothing else, and Manifest,
# lines of "<SHA-256>  <name>" as `sha256sum` writes them, must give each of
# them once and nothing else, with the SHA-256 the file has. So a file added to
# the build is refused, never signed. It signs with the certificate
# Certificate names (certificate.txt by default), found in the store by its
# SHA-1 thumbprint and refused unless its SHA-256, subject and issuer are the
# record's and its private key is there; it never takes a certificate by name.
#
# The signature is made first, for every file at once, and its time stamp
# after, file by file, so that a time stamp server that fails makes no new
# signature: each file's time stamp is tried up to five times over about ten
# minutes, and then the script fails. Every file is then checked by
# Assert-SignedBy. Any refusal or failure ends the script with an error, and
# the job uploads nothing.
#
# Usage: sign-files.ps1 -Folder <folder> -Manifest <file> [-Certificate <record>]
param(
  [Parameter(Mandatory)][string]$Folder,
  [Parameter(Mandatory)][string]$Manifest,
  [string]$Certificate = (Join-Path $PSScriptRoot 'certificate.txt'),
  # Seconds between a failed time stamp and the next try. The test shortens it.
  [int]$RetryWait = 120
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$record = Read-Record $Certificate @('sha1', 'sha256', 'subject', 'issuer', 'timestamp')
$names = Read-SignedFiles

$present = @(Get-ChildItem -LiteralPath $Folder -Recurse -Force | ForEach-Object { $_.FullName.Substring((Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\').Length + 1) })
$missing = @($names | Where-Object { $present -cnotcontains $_ })
$extra = @($present | Where-Object { $names -cnotcontains $_ })
if ($missing.Count -gt 0) { throw "$Folder lacks $($missing -join ', ')" }
if ($extra.Count -gt 0) { throw "$Folder holds $($extra -join ', '), which signed-files.txt does not list" }

$given = @{}
foreach ($line in [System.IO.File]::ReadAllLines($Manifest)) {
  if ($line -notmatch '^([0-9a-f]{64})  ([^\s]+)$') { throw "${Manifest}: a line is not `"<SHA-256>  <name>`"" }
  if ($given.ContainsKey($Matches[2])) { throw "${Manifest}: $($Matches[2]) is given twice" }
  $given[$Matches[2]] = $Matches[1]
}
foreach ($name in $given.Keys) { if ($names -cnotcontains $name) { throw "${Manifest}: $name is not listed in signed-files.txt" } }
$files = foreach ($name in $names) {
  if (-not $given.ContainsKey($name)) { throw "${Manifest}: $name is not given" }
  $path = Join-Path $Folder $name
  $sha256 = Get-Sha256 $path
  if ($sha256 -cne $given[$name]) { throw "${name}: its SHA-256 is $sha256, not the $($given[$name]) it was handed over with" }
  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -ne 'NotSigned') { throw "${name}: it is signed already" }
  $path
}

$store = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($record.sha1)" -ErrorAction SilentlyContinue
if ($null -eq $store) { throw "the store holds no certificate $($record.sha1): the signing client is not signed in" }
Assert-Certificate $store $record 'the store'
if (-not $store.HasPrivateKey) { throw "the certificate $($record.sha1) in the store has no private key" }
if ($store.NotAfter -le (Get-Date)) { throw "the certificate $($record.sha1) expired at $($store.NotAfter.ToUniversalTime().ToString('u'))" }

$signTool = Find-SignTool
Write-Output "Signing $($files.Count) files with $signTool"
$out = Invoke-Native $signTool (@('sign', '/sha1', $record.sha1, '/s', 'My', '/fd', 'sha256') + $files)
if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with status ${LASTEXITCODE}:`n$out" }

foreach ($path in $files) {
  $try = 1
  while ($true) {
    $out = Invoke-Native $signTool @('timestamp', '/tr', $record.timestamp, '/td', 'sha256', $path)
    if ($LASTEXITCODE -eq 0) { break }
    if ($try -ge 5) { throw "$(Split-Path -Leaf $path): the time stamp server $($record.timestamp) refused or failed five times:`n$out" }
    Write-Output "$(Split-Path -Leaf $path): try $try at the time stamp server failed, again in $RetryWait s"
    Start-Sleep -Seconds $RetryWait
    $try++
  }
}

foreach ($path in $files) {
  Assert-SignedBy $path $record $signTool
  Write-Output "$(Get-Sha256 $path)  $(Split-Path -Leaf $path)"
}
