# SPDX-License-Identifier: AGPL-3.0-only
# Prints every visible window on the runner's desktop with its process, its
# title and the texts of its visible child windows that are not edit fields,
# such as labels, buttons and check boxes, never a field's
# (SignIn.psm1's Get-ShownTexts), so that a failed signing says what the
# client or signtool showed. Run on a failure of a signing job; the test
# workflow runs it too, as the signing jobs do.
#
# Usage: show-windows.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'SignInWindow.psm1')
Import-Module (Join-Path $PSScriptRoot 'SignIn.psm1')

foreach ($process in Get-Process) {
  foreach ($window in [XrioSigning.Windows]::TopLevelOf([uint32]$process.Id)) {
    $title = [XrioSigning.Windows]::Describe($window).Text
    $texts = @(Get-ShownTexts $window)
    Write-Output "$($process.ProcessName) ($($process.Id)): $title | $($texts -join ' | ')"
  }
}
