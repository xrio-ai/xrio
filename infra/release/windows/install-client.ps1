# SPDX-License-Identifier: AGPL-3.0-only
# Installs the signing client simplysign.txt pins, on a runner GitHub hosts and
# discards after the job, and prints the folder it installed to. It runs
# nothing it downloaded before the file's SHA-256 is the pinned one and its
# Authenticode signature is valid, timestamped, and names the pinned publisher
# and issuer; then it installs it with Windows' own msiexec, quietly, and
# checks the client's executable the same way. Every refusal ends the script
# with an error, so that the job signs nothing with a client it has not
# checked.
#
# Usage: install-client.ps1 <folder for the download>
param([Parameter(Mandatory)][string]$Folder)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$pin = Read-Record (Join-Path $PSScriptRoot 'simplysign.txt') @('version', 'url', 'sha256', 'publisher', 'issuer')
if (-not $pin.url.StartsWith('https://files.certum.eu/', [StringComparison]::Ordinal)) { throw "simplysign.txt: the address is not Certum's" }

$null = New-Item -ItemType Directory -Path $Folder
$msi = Join-Path $Folder 'SimplySignDesktop.msi'
# Windows' own curl, over HTTPS alone, refusing any redirect away from it.
& "$env:SystemRoot\System32\curl.exe" --fail --silent --show-error --proto '=https' --proto-redir '=https' --output $msi $pin.url
if ($LASTEXITCODE -ne 0) { throw "the download of $($pin.url) failed with status $LASTEXITCODE" }

$sha256 = Get-Sha256 $msi
if ($sha256 -cne $pin.sha256) { throw "the client's installer has the SHA-256 $sha256, not the pinned $($pin.sha256)" }
$null = Assert-Publisher $msi $pin.publisher $pin.issuer
Write-Output "The installer of SimplySign Desktop $($pin.version) has the pinned SHA-256 and a valid signature of $($pin.publisher)."

$log = Join-Path $Folder 'install.log'
$install = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -Wait -PassThru `
  -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', '/l*v', "`"$log`"")
if ($install.ExitCode -ne 0) {
  Get-Content -LiteralPath $log -Tail 40 | Write-Output
  throw "msiexec ended with status $($install.ExitCode)"
}

$client = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe'
if (-not [System.IO.File]::Exists($client)) { throw "the install left no $client" }
$null = Assert-Publisher $client $pin.publisher $pin.issuer
Write-Output (Split-Path -Parent $client)
