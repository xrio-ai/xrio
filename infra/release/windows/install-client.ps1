# SPDX-License-Identifier: AGPL-3.0-only
# Installs the signing client simplysign.txt pins, on a runner GitHub hosts and
# discards after the job, and prints the folder it installed to. It runs
# nothing it downloaded before the installer's SHA-256 is the pinned one, its
# Authenticode signature is valid, timestamped, and names the pinned publisher
# and issuer, and its product code is the pinned one; then it installs it with
# Windows' own msiexec, quietly, and checks the installed executable's
# signature against the same publisher and issuer (the executable has no
# pinned SHA-256: the installer that wrote it has). An installer it refuses is
# removed before the script fails, so nothing after it can hand it to Windows
# Installer. Every refusal ends the script with an error, so that the job
# signs nothing with a client it has not checked.
#
# Usage: install-client.ps1 <folder for the download> [-Pin <record>]
# Pin is simplysign.txt but in the test of the refusals.
param([Parameter(Mandatory)][string]$Folder, [string]$Pin = (Join-Path $PSScriptRoot 'simplysign.txt'))

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$pinned = Read-Record $Pin @('version', 'url', 'sha256', 'publisher', 'issuer', 'product')
if (-not $pinned.url.StartsWith('https://files.certum.eu/', [StringComparison]::Ordinal)) { throw "${Pin}: the address is not Certum's" }

$null = New-Item -ItemType Directory -Path $Folder
$msi = Join-Path $Folder 'SimplySignDesktop.msi'
try {
  # Windows' own curl, over HTTPS alone, refusing any redirect away from it.
  & "$env:SystemRoot\System32\curl.exe" --fail --silent --show-error --proto '=https' --proto-redir '=https' --output $msi $pinned.url
  if ($LASTEXITCODE -ne 0) { throw "the download of $($pinned.url) failed with status $LASTEXITCODE" }
  $sha256 = Get-Sha256 $msi
  if ($sha256 -cne $pinned.sha256) { throw "the client's installer has the SHA-256 $sha256, not the pinned $($pinned.sha256)" }
  $null = Assert-Publisher $msi $pinned.publisher $pinned.issuer
  $product = Get-ProductCode $msi
  if ($product -cne $pinned.product) { throw "the client's installer is the product $product, not the pinned $($pinned.product)" }
} catch {
  Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
  throw
}
Write-Output "The installer of SimplySign Desktop $($pinned.version) has the pinned SHA-256 and a valid signature of $($pinned.publisher)."

$log = Join-Path $Folder 'install.log'
$install = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -Wait -PassThru `
  -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', '/l*v', "`"$log`"")
if ($install.ExitCode -ne 0) {
  Get-Content -LiteralPath $log -Tail 40 | Write-Output
  throw "msiexec ended with status $($install.ExitCode)"
}

$client = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe'
if (-not [System.IO.File]::Exists($client)) { throw "the install left no $client" }
$null = Assert-Publisher $client $pinned.publisher $pinned.issuer
# The product Windows Installer now records is the pinned one, which is what
# sign-out.ps1 uninstalls.
if (-not (Test-ProductInstalled $pinned.product)) { throw "Windows Installer does not record the product $($pinned.product) as installed" }
Write-Output (Split-Path -Parent $client)
