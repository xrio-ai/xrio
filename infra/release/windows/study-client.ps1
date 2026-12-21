# SPDX-License-Identifier: AGPL-3.0-only
# A study of the installed signing client, for writing its sign-in: it starts
# the client with no account, prints the windows of the client's processes
# with their UI Automation trees, the providers and readers it registered and
# its settings, and stops the processes it started. It types nothing and signs
# in to nothing. Temporary: the sign-in's own locating mode replaces it.
#
# Usage: study-client.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$folder = Join-Path $env:ProgramFiles 'Certum'
Write-Output "== Files under $folder"
Get-ChildItem -LiteralPath $folder -Recurse -File | ForEach-Object { '{0}  {1}' -f $_.Length, $_.FullName }
Write-Output '== Files named SimplySign* in System32'
Get-ChildItem -Path "$env:SystemRoot\System32\SimplySign*" -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }

$client = Join-Path $folder 'SimplySign Desktop\SimplySignDesktop.exe'
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$root = [System.Windows.Automation.AutomationElement]::RootElement

function Write-Tree($element, [int]$depth) {
  if ($depth -gt 12) { return }
  $c = $element.Current
  $patterns = ($element.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName -replace 'PatternIdentifiers.Pattern', '' }) -join ','
  Write-Output ('{0}{1} name="{2}" id="{3}" class="{4}" password={5} enabled={6} offscreen={7} patterns={8}' -f `
    ('  ' * $depth), $c.ControlType.ProgrammaticName, $c.Name, $c.AutomationId, $c.ClassName, $c.IsPassword, $c.IsEnabled, $c.IsOffscreen, $patterns)
  $child = $walker.GetFirstChild($element)
  while ($null -ne $child) { Write-Tree $child ($depth + 1); $child = $walker.GetNextSibling($child) }
}

function Get-ClientProcesses {
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) }
}

function Write-ClientWindows([string]$when) {
  Write-Output "== The client's processes and windows, $when"
  $ids = @(Get-ClientProcesses | ForEach-Object { Write-Output ('process {0}, parent {1}: {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine); [int]$_.ProcessId })
  $window = $walker.GetFirstChild($root)
  while ($null -ne $window) {
    if ($ids -contains $window.Current.ProcessId) { Write-Tree $window 0 }
    $window = $walker.GetNextSibling($window)
  }
}

$started = @()
foreach ($round in 1..3) {
  $process = Start-Process -FilePath $client -PassThru
  $started += $process.Id
  Write-Output "== Start $round of the client: process $($process.Id)"
  Start-Sleep -Seconds 15
  Write-ClientWindows "15 s after start $round"
}

Write-Output '== Cryptographic providers naming SimplySign or Certum'
& "$env:SystemRoot\System32\certutil.exe" -csplist | Select-String -Pattern 'SimplySign|Certum' | ForEach-Object { $_.Line }
Write-Output '== Smart card readers'
Get-PnpDevice -Class SmartCardReader -ErrorAction SilentlyContinue | ForEach-Object { '{0}  {1}  {2}' -f $_.Status, $_.FriendlyName, $_.InstanceId }
Write-Output '== Services naming SimplySign or Certum'
Get-CimInstance Win32_Service | Where-Object { "$($_.Name) $($_.PathName)" -match 'SimplySign|Certum' } | ForEach-Object { '{0}  {1}  {2}' -f $_.Name, $_.State, $_.PathName }
Write-Output '== The client settings under HKCU\Software\Certum'
if (Test-Path 'HKCU:\Software\Certum') {
  Get-ChildItem 'HKCU:\Software\Certum' -Recurse | ForEach-Object { $key = $_; $key.GetValueNames() | ForEach-Object { '{0}  {1} = {2}' -f $key.Name, $_, $key.GetValue($_) } }
}
Write-Output '== Run keys naming SimplySign'
foreach ($run in 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run') {
  $key = Get-Item $run
  $key.GetValueNames() | Where-Object { "$($key.GetValue($_))" -match 'SimplySign' } | ForEach-Object { '{0}  {1} = {2}' -f $run, $_, $key.GetValue($_) }
}

Write-Output '== Stopping the client'
Get-ClientProcesses | ForEach-Object { Write-Output "stopping $($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force }
