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
# signs nothing with a client it has not checked. A download that fails is
# tried again, up to four tries in all, as the comment at it says, and is
# checked only once a try has brought it whole; test-install-retry.ps1 tests
# that.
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
  # A try that fails as curl counts a failure transient (a connection not
  # made in 30 s, a transfer under 1 KiB/s for 60 s, a name not resolved, or
  # an HTTP status curl counts as transient, as 408, 429, 500, 502, 503 or
  # 504) is made again, three times at most, after a pause of 10 s, or a
  # longer one when the server's Retry-After asks for it; curl decides on no
  # new try once 10 minutes have passed since the first began. Any other
  # failure, as a connection cut mid-transfer, ends the download at once.
  # The step's limit of 15 minutes is the hard stop of all the tries. Before
  # each new try curl empties the file of what the failed one wrote, and a
  # download that fails is removed below, so the file checked is what one
  # whole try brought. A step its limit ends leaves the part it had, which
  # nothing after it reads: the sign-in runs only after this step
  # succeeded, and sign-out.ps1 leaves a file at the download path alone.
  # curl's lines, its notes of a try made again among them, which it writes
  # to its error stream, are printed as it writes them, so that the log
  # holds them even when the step's limit ends curl, and, written so, they
  # stop nothing.
  & {
    $ErrorActionPreference = 'Continue'
    & "$env:SystemRoot\System32\curl.exe" --fail --no-progress-meter --proto '=https' --proto-redir '=https' `
      --connect-timeout 30 --speed-limit 1024 --speed-time 60 --retry 3 --retry-delay 10 --retry-max-time 600 `
      --output $msi $pinned.url 2>&1 | ForEach-Object { Write-Host "$_" }
  }
  $status = $LASTEXITCODE
  if ($status -ne 0) { throw "the download of $($pinned.url) failed with status $status" }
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
