# SPDX-License-Identifier: AGPL-3.0-only
# A study of the installed signing client, for writing its sign-in: it starts
# the client with no account, prints the windows of its processes with their
# child windows, finds the sign-in window's parts with SignInWindow.psm1, puts
# a made-up address and code in its fields and reads them back, and presses
# Cancel, never Ok, so that nothing is sent to the vendor. Temporary: the
# sign-in's own locating mode replaces it.
#
# Usage: study-client.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'SignInWindow.psm1')

$folder = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop'
$client = Join-Path $folder 'SimplySignDesktop.exe'

function Get-ClientProcesses {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) })
}

function Write-ClientWindows([string]$when) {
  Write-Output "== The client's processes and windows, $when"
  foreach ($process in Get-ClientProcesses) {
    Write-Output ('process {0}, parent {1}: {2}' -f $process.ProcessId, $process.ParentProcessId, $process.CommandLine)
    foreach ($handle in [XrioSigning.Windows]::TopLevelOf([uint32]$process.ProcessId)) {
      $window = [XrioSigning.Windows]::Describe($handle)
      Write-Output ('  window {0} class={1} text="{2}" at {3},{4}-{5},{6} style=0x{7:x8}' -f $handle, $window.ClassName, $window.Text, $window.Left, $window.Top, $window.Right, $window.Bottom, $window.Style)
      foreach ($child in [XrioSigning.Windows]::ChildrenOf($handle)) {
        Write-Output ('    child class={0} text="{1}" at {2},{3}-{4},{5} style=0x{6:x8} visible={7}' -f $child.ClassName, $child.Text, $child.Left, $child.Top, $child.Right, $child.Bottom, $child.Style, $child.Visible)
      }
    }
  }
}

foreach ($round in 1..2) {
  $process = Start-Process -FilePath $client -PassThru
  Write-Output "== Start $round of the client: process $($process.Id)"
  Start-Sleep -Seconds 15
  Write-ClientWindows "15 s after start $round"
}

$owners = @(Get-ClientProcesses | Where-Object { [XrioSigning.Windows]::TopLevelOf([uint32]$_.ProcessId).Count -gt 0 })
Write-Output "== Processes with a window: $(($owners | ForEach-Object { $_.ProcessId }) -join ', ')"
$signIn = Find-SignInWindow ([uint32]$owners[0].ProcessId)
Write-Output "== Found the sign-in window of process $($signIn.ProcessId); the code field hides its text: $($signIn.CodeHidden)"

Set-FieldText $signIn $signIn.Login 'study@example.invalid'
Set-FieldText $signIn $signIn.Code '000000'
Write-Output ('== Read back: the address field holds "{0}", the code field "{1}"' -f [XrioSigning.Windows]::TextOf($signIn.Login), [XrioSigning.Windows]::TextOf($signIn.Code))

Invoke-Button $signIn $signIn.Cancel
Start-Sleep -Seconds 3
Write-Output "== After Cancel, the sign-in window is still shown: $([XrioSigning.Windows]::Exists($signIn.Window))"
Write-ClientWindows 'after Cancel'

$again = Start-Process -FilePath $client -PassThru
Write-Output "== Start 3 of the client, after Cancel: process $($again.Id)"
Start-Sleep -Seconds 10
Write-ClientWindows '10 s after start 3'
$signIn = Find-SignInWindow ([uint32]$owners[0].ProcessId)
Write-Output ('== The sign-in window again; its address field holds "{0}"' -f [XrioSigning.Windows]::TextOf($signIn.Login))
Invoke-Button $signIn $signIn.Cancel

Write-Output '== Stopping the client'
foreach ($process in Get-ClientProcesses) { Write-Output "stopping $($process.ProcessId)"; Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
