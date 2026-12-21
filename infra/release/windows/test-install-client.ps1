# SPDX-License-Identifier: AGPL-3.0-only
# Tests install-client.ps1's refusals and sign-out.ps1 after them, on a runner
# where the client is not installed: an address that is not the vendor's, an
# installer whose SHA-256 is not the pinned one, one whose signer is not the
# pinned publisher, and one of another product, each refused with the
# downloaded file removed; then sign-out.ps1, beside a file left at the
# download path, which finds no installed client, hands nothing to Windows
# Installer and leaves the file alone. Each record is simplysign.txt with one
# value changed. Run by windows-signing-test.yml before the client is
# installed, whose folder it leaves as it found it, absent; exits 1 on any
# failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$failures = 0
$folder = Join-Path $env:RUNNER_TEMP 'test-install-client'
$null = New-Item -ItemType Directory -Path $folder -Force
$pinned = Read-Record (Join-Path $PSScriptRoot 'simplysign.txt') @('version', 'url', 'sha256', 'publisher', 'issuer')
$install = Join-Path $PSScriptRoot 'install-client.ps1'

$case = 0
function Refused([string]$what, [string]$key, [string]$value, [string]$message) {
  $script:case++
  $record = Join-Path $folder "pin-$script:case.txt"
  $changed = $pinned.Clone(); $changed[$key] = $value
  [System.IO.File]::WriteAllLines($record, [string[]]@($changed.Keys | ForEach-Object { "$_=$($changed[$_])" }))
  $download = Join-Path $folder "download-$script:case"
  $problem = try { $null = & $install $download -Pin $record; 'it was not refused' } catch {
    if (-not $_.Exception.Message.Contains($message)) { "it was refused with: $($_.Exception.Message)" }
    elseif ([System.IO.File]::Exists((Join-Path $download 'SimplySignDesktop.msi'))) { 'it left the refused installer' }
  }
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}

Refused 'an address that is not the vendor''s' 'url' 'https://example.invalid/SimplySignDesktop.msi' "the address is not Certum's"
Refused 'an installer whose SHA-256 is not the pinned one' 'sha256' ('0' * 64) "the client's installer has the SHA-256 $($pinned.sha256), not the pinned $('0' * 64)"
Refused 'an installer whose signer is not the pinned publisher' 'publisher' 'O=Someone Else' 'not O=Someone Else'
Refused 'an installer of another product' 'product' '{00000000-0000-0000-0000-000000000000}' "the client's installer is the product $($pinned.product), not the pinned {00000000-0000-0000-0000-000000000000}"

# A file left at the download path the workflows use, as a failed download
# could leave one, which sign-out must neither hand to Windows Installer nor
# touch.
$left = Join-Path $env:RUNNER_TEMP 'client\SimplySignDesktop.msi'
if (Test-Path -LiteralPath (Split-Path -Parent $left)) { throw "$(Split-Path -Parent $left) exists before the client's install" }
$null = New-Item -ItemType Directory -Path (Split-Path -Parent $left)
[System.IO.File]::WriteAllText($left, 'not an installer')
$before = Get-Sha256 $left
$out = & (Join-Path $PSScriptRoot 'sign-out.ps1') | Out-String
if (-not $out.Contains('The client is not installed: nothing to uninstall.') -or $out.Contains('msiexec')) {
  $failures++; Write-Output "FAIL after the refusals, sign-out said: $out"
} elseif (-not [System.IO.File]::Exists($left) -or (Get-Sha256 $left) -cne $before) {
  $failures++; Write-Output 'FAIL sign-out touched the file left at the download path'
} else { Write-Output 'ok   after the refusals, sign-out finds no client, uninstalls nothing, and leaves a file at the download path alone' }
Remove-Item -LiteralPath $left
Remove-Item -LiteralPath (Split-Path -Parent $left)

if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case passed'
