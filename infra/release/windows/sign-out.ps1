# SPDX-License-Identifier: AGPL-3.0-only
# Ends the signing client's session on the runner, whatever the steps before
# it ended with: stops every process of the client, so that it holds the
# account no longer, and uninstalls it, which removes its cryptographic
# providers. The runner itself is discarded after the job, which is what
# guarantees that nothing of the session outlives it; this step makes the
# session end with the signing rather than with the job. It never needs the
# account's secrets.
#
# It uninstalls the product of the code simplysign.txt pins, and only when
# Windows Installer's own record has that product installed, never by a
# downloaded file: an installer that install-client.ps1 refused, or left
# behind, is never handed to Windows Installer. When the product is not
# installed, as after a refused download, it says so and uninstalls nothing.
#
# Usage: sign-out.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$installed = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop'
function Get-ClientProcesses {
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$installed\", [StringComparison]::OrdinalIgnoreCase) }
}
foreach ($process in Get-ClientProcesses) {
  Write-Output "Stopping the client's process $($process.ProcessId)"
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}

$product = (Read-Record (Join-Path $PSScriptRoot 'simplysign.txt') @('product')).product
if (-not (Test-ProductInstalled $product)) {
  Write-Output 'The client is not installed: nothing to uninstall.'
} else {
  $remove = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -Wait -PassThru -ArgumentList @('/x', $product, '/qn', '/norestart')
  if ($remove.ExitCode -ne 0) { throw "msiexec /x $product ended with status $($remove.ExitCode)" }
  if (Test-ProductInstalled $product) { throw "the client, product $product, is still installed after msiexec /x" }
  Write-Output "The client, product $product, is uninstalled."
}

$left = @(Get-ClientProcesses)
if ($left.Count -gt 0) { throw "the client's processes $(($left | ForEach-Object { $_.ProcessId }) -join ', ') are still running" }
