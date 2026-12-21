# SPDX-License-Identifier: AGPL-3.0-only
# Makes stand-ins for the files signed-files.txt lists, for a signing that
# must not touch a real build: a small program compiled here for each listed
# executable and a small library for each listed library, under the listed
# names in Folder, which must not exist, with Manifest written beside them as
# the release's job hands its files over, "<SHA-256>  <name>" a line. The
# trial with the real account signs these, and the test workflow runs this
# script exactly as the trial does.
#
# Usage: make-stand-ins.ps1 -Folder <folder> -Manifest <file>
param([Parameter(Mandatory)][string]$Folder, [Parameter(Mandatory)][string]$Manifest)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

if (Test-Path -LiteralPath $Folder) { throw "$Folder exists already" }
$built = Join-Path ([System.IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $built
$program = Join-Path $built 'program.exe'
$library = Join-Path $built 'library.dll'
Add-Type -TypeDefinition 'public static class Program { public static void Main() {} }' -OutputAssembly $program -OutputType ConsoleApplication
Add-Type -TypeDefinition 'public static class Library { public static int Value() { return 1; } }' -OutputAssembly $library -OutputType Library

$null = New-Item -ItemType Directory -Path $Folder
$lines = foreach ($name in Read-SignedFiles) {
  $from = if ($name.EndsWith('.exe', [StringComparison]::Ordinal)) { $program } else { $library }
  $to = Join-Path $Folder $name
  Copy-Item -LiteralPath $from -Destination $to
  "$(Get-Sha256 $to)  $name"
}
[System.IO.File]::WriteAllLines($Manifest, [string[]]$lines)
Remove-Item -LiteralPath $built -Recurse
Write-Output "Made $(@($lines).Count) stand-ins in $Folder"
