# SPDX-License-Identifier: AGPL-3.0-only
# Ends the signing client's session on the runner, whatever the steps before
# it ended with: stops every process of the client, so that it holds the
# account no longer, and uninstalls it, which removes its cryptographic
# providers. The runner itself is discarded after the job, which is what
# guarantees that nothing of the session outlives it; this step makes the
# session end with the signing rather than with the job. It never needs the
# account's secrets.
#
# Usage: sign-out.ps1 <folder install-client.ps1 downloaded to>
param([Parameter(Mandatory)][string]$Folder)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

$installed = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop'
$processes = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$installed\", [StringComparison]::OrdinalIgnoreCase) })
foreach ($process in $processes) {
  Write-Output "Stopping the client's process $($process.ProcessId)"
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
}

$msi = Join-Path $Folder 'SimplySignDesktop.msi'
if ([System.IO.File]::Exists($msi)) {
  $remove = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -Wait -PassThru -ArgumentList @('/x', "`"$msi`"", '/qn', '/norestart')
  if ($remove.ExitCode -ne 0) { throw "msiexec /x ended with status $($remove.ExitCode)" }
  Write-Output 'The client is uninstalled.'
}
$left = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$installed\", [StringComparison]::OrdinalIgnoreCase) })
if ($left.Count -gt 0) { throw "the client's processes $(($left | ForEach-Object { $_.ProcessId }) -join ', ') are still running" }
