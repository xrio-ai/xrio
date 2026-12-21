# SPDX-License-Identifier: AGPL-3.0-only
# Tests sign-files.ps1 and Assert-SignedBy with the runner's own signtool, a
# self-made code-signing certificate trusted on the runner alone, and the
# vendor's real time stamp server: every refusal before anything is signed,
# then a signing of stand-ins for the twelve listed files, each a small
# program compiled here, checked file by file, and the checks' refusals of a
# file signed by another certificate or without a time stamp. Run by
# windows-signing-test.yml as the runner's administrator; exits 1 on any
# failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$failures = 0
$folder = Join-Path $env:RUNNER_TEMP 'test-sign-files'
$null = New-Item -ItemType Directory -Path $folder -Force
$names = Read-SignedFiles
$signTool = Find-SignTool

# A certificate for this test alone, trusted on this runner, which is
# discarded after the job, and its record as certificate.txt gives one.
function New-TestCertificate([string]$subject, [string]$path) {
  $made = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256
  $cer = Join-Path $folder "$($made.Thumbprint).cer"
  $null = Export-Certificate -Cert $made -FilePath $cer
  $null = Import-Certificate -FilePath $cer -CertStoreLocation Cert:\LocalMachine\Root
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $sha256 = -join ($sha.ComputeHash($made.RawData) | ForEach-Object { $_.ToString('X2') })
  [System.IO.File]::WriteAllLines($path, @("sha1=$($made.Thumbprint)", "sha256=$sha256", "subject=$($made.Subject)", "issuer=$($made.Issuer)", 'timestamp=http://time.certum.pl'))
  $made
}
$record = Join-Path $folder 'certificate.txt'
$other = Join-Path $folder 'other.txt'
$null = New-TestCertificate 'CN=Xrio signing test' $record
$null = New-TestCertificate 'CN=Xrio signing test, another' $other

# Two small programs, an executable and a library, compiled once.
$sources = Join-Path $folder 'built'
$null = New-Item -ItemType Directory -Path $sources -Force
Add-Type -TypeDefinition 'public static class Program { public static void Main() {} }' -OutputAssembly (Join-Path $sources 'program.exe') -OutputType ConsoleApplication
Add-Type -TypeDefinition 'public static class Library { public static int Value() { return 1; } }' -OutputAssembly (Join-Path $sources 'library.dll') -OutputType Library

$case = 0
# A folder holding a stand-in for each listed file and a manifest of them.
function New-Files {
  $script:case++
  $files = Join-Path $folder "case-$script:case"
  $null = New-Item -ItemType Directory -Path $files
  foreach ($name in $names) {
    $from = if ($name.EndsWith('.exe')) { 'program.exe' } else { 'library.dll' }
    Copy-Item -LiteralPath (Join-Path $sources $from) -Destination (Join-Path $files $name)
  }
  [pscustomobject]@{ Folder = $files; Manifest = (Join-Path $folder "case-$script:case.txt") }
}
function Write-Manifest($set, [string[]]$only = $names) {
  [System.IO.File]::WriteAllLines($set.Manifest, @($only | ForEach-Object { "$(Get-Sha256 (Join-Path $set.Folder $_))  $_" }))
}

function Refused([string]$what, [scriptblock]$call, [string]$message) {
  $problem = try { $null = & $call; 'it was not refused' } catch {
    if (-not $_.Exception.Message.StartsWith($message, [StringComparison]::Ordinal)) { "it was refused with: $($_.Exception.Message)" }
  }
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}
$sign = Join-Path $PSScriptRoot 'sign-files.ps1'

$set = New-Files; Write-Manifest $set
Copy-Item -LiteralPath (Join-Path $sources 'library.dll') -Destination (Join-Path $set.Folder 'extra.dll')
Refused 'a file the list does not name' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } "$($set.Folder) holds extra.dll, which signed-files.txt does not list"

$set = New-Files; Write-Manifest $set; Remove-Item -LiteralPath (Join-Path $set.Folder 'chrome.dll')
Refused 'a listed file missing' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } "$($set.Folder) lacks chrome.dll"

$set = New-Files; Write-Manifest $set; Add-Content -LiteralPath (Join-Path $set.Folder 'chrome.exe') -Value 'changed'
Refused 'a file changed since it was handed over' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } 'chrome.exe: its SHA-256 is'

$set = New-Files; Write-Manifest $set ($names | Where-Object { $_ -ne 'ffmpeg.dll' })
Refused 'a listed file the manifest does not give' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } "$($set.Manifest): ffmpeg.dll is not given"

$set = New-Files; Write-Manifest $set; Add-Content -LiteralPath $set.Manifest -Value "$('0' * 64)  other.dll"
Refused 'a manifest that gives a file the list does not name' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } "$($set.Manifest): other.dll is not listed in signed-files.txt"

$set = New-Files
$thumbprint = (Read-Record $record @('sha1')).sha1
$null = Invoke-Native $signTool @('sign', '/sha1', $thumbprint, '/s', 'My', '/fd', 'sha256', (Join-Path $set.Folder 'vulkan-1.dll'))
Write-Manifest $set
Refused 'a file signed already' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record } 'vulkan-1.dll: it is signed already'

$set = New-Files; Write-Manifest $set
$absent = Join-Path $folder 'absent.txt'
[System.IO.File]::WriteAllLines($absent, @("sha1=$('A' * 40)", "sha256=$('B' * 64)", 'subject=CN=Nobody', 'issuer=CN=Nobody', 'timestamp=http://time.certum.pl'))
Refused 'a certificate the store does not hold' { & $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $absent } "the store holds no certificate $('A' * 40): the signing client is not signed in"

$set = New-Files; Write-Manifest $set
try {
  $printed = @(& $sign -Folder $set.Folder -Manifest $set.Manifest -Certificate $record -RetryWait 20)
  $sums = @($printed | Where-Object { $_ -match '^[0-9a-f]{64}  ' })
  if ($sums.Count -ne $names.Count) { throw "it printed $($sums.Count) sums, not $($names.Count)" }
  foreach ($name in $names) { Assert-SignedBy (Join-Path $set.Folder $name) (Read-Record $record @('sha1', 'sha256', 'subject', 'issuer')) $signTool }
  Write-Output "ok   signs and time stamps the $($names.Count) listed files, each checked"
} catch { $failures++; Write-Output "FAIL signing the listed files: $($_.Exception.Message)" }

$signed = Join-Path $set.Folder 'chrome.exe'
Refused 'a file signed by another certificate than the record' { Assert-SignedBy $signed (Read-Record $other @('sha1', 'sha256', 'subject', 'issuer')) $signTool } "${signed}: signed by the certificate"

$untimed = Join-Path $folder 'untimed.exe'
Copy-Item -LiteralPath (Join-Path $sources 'program.exe') -Destination $untimed
$null = Invoke-Native $signTool @('sign', '/sha1', $thumbprint, '/s', 'My', '/fd', 'sha256', $untimed)
Refused 'a signature without a time stamp' { Assert-SignedBy $untimed (Read-Record $record @('sha1', 'sha256', 'subject', 'issuer')) $signTool } "${untimed}: its signature carries no time stamp"

$sha1 = Join-Path $folder 'sha1.exe'
Copy-Item -LiteralPath (Join-Path $sources 'program.exe') -Destination $sha1
$null = Invoke-Native $signTool @('sign', '/sha1', $thumbprint, '/s', 'My', '/fd', 'sha1', '/tr', 'http://time.certum.pl', '/td', 'sha256', $sha1)
Refused 'a signature that hashes the file with SHA-1' { Assert-SignedBy $sha1 (Read-Record $record @('sha1', 'sha256', 'subject', 'issuer')) $signTool } "${sha1}: its signature does not hash the file with SHA-256"

if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case passed'
