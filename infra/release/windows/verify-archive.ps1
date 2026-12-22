# SPDX-License-Identifier: AGPL-3.0-only
# Checks a release's Windows archive as a person downloads it, on Windows,
# with Windows' own tools, Microsoft's signtool and this folder's scripts
# alone, before anything else of the job that runs it is installed:
# 1. its SHA-256 is the one Sums, the release's SHA256SUMS, gives its file
#    name, on a line as `sha256sum --binary` or `sha256sum` writes it, and
#    Sums names it once;
# 2. unpacked by Windows' own tar into Folder, which must not exist, its PE
#    files, found by their header and not their name, as browser/tools/pack.py
#    finds them, are exactly the files signed-files.txt lists, each at the
#    archive's top;
# 3. each of them is signed by the certificate Certificate names
#    (certificate.txt by default), as Signing.psm1's Assert-SignedBy checks it:
#    signtool verify /pa, the file hashed with SHA-256, a signature PowerShell
#    reads as valid, its signer by both thumbprints, its subject and issuer,
#    and a time stamp.
# Every listed file is checked before it fails, so that one run names every
# file refused. Each program it runs, tar and signtool, has its status read
# where it runs. Any refusal throws, which ends the script there and, under
# $ErrorActionPreference Stop as the release's step runs it, ends Windows
# PowerShell with status 1, whatever ran before. A pass exits 0, so that the
# step does not end with the status of a program it ran last.
#
# Usage: verify-archive.ps1 -Archive <archive> -Sums <SHA256SUMS> -Folder <folder> [-Certificate <record>]
param(
  [Parameter(Mandatory)][string]$Archive,
  [Parameter(Mandatory)][string]$Sums,
  [Parameter(Mandatory)][string]$Folder,
  [string]$Certificate = (Join-Path $PSScriptRoot 'certificate.txt')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

# Full paths, since .NET's file calls below resolve a relative one from the
# process's folder, not PowerShell's.
$Archive = (Resolve-Path -LiteralPath $Archive).Path
$Sums = (Resolve-Path -LiteralPath $Sums).Path
$Folder = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Folder)
$record = Read-Record $Certificate @('sha1', 'sha256', 'subject', 'issuer')
$names = @(Read-SignedFiles)
$name = Split-Path -Leaf $Archive

# 1. The archive's SHA-256, against its one line in Sums.
$given = @(foreach ($line in [System.IO.File]::ReadAllLines($Sums)) {
    if ($line -cnotmatch '^([0-9a-f]{64}) [ *]([^\s]+)$') { throw "${Sums}: a line is not as sha256sum writes it: $line" }
    if ($Matches[2] -ceq $name) { $Matches[1] }
  })
if ($given.Count -ne 1) { throw "${Sums}: names $name $($given.Count) times, not once" }
$sha256 = Get-Sha256 $Archive
if ($sha256 -cne $given[0]) { throw "${name}: its SHA-256 is $sha256, not the $($given[0]) SHA256SUMS gives it" }
Write-Output "$name matches its line in SHA256SUMS, $sha256"

# 2. Unpacked by Windows' own tar, named by its full path, as an install
# unpacks it; then its PE files, by their header: "MZ", and "PE\0\0" where
# the DOS header's offset at 0x3C points.
if (Test-Path -LiteralPath $Folder) { throw "$Folder exists already" }
$null = New-Item -ItemType Directory -Path $Folder
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$out = Invoke-Native $tar @('-xf', $Archive, '-C', $Folder)
if ($LASTEXITCODE -ne 0) { throw "${name}: Windows' tar could not unpack it, status ${LASTEXITCODE}:`n$out" }

function Test-PortableExecutable {
  param([Parameter(Mandatory)][string]$Path)
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $head = New-Object byte[] 64
    if ($stream.Read($head, 0, 64) -lt 64 -or $head[0] -ne 0x4D -or $head[1] -ne 0x5A) { return $false }
    $at = [BitConverter]::ToUInt32($head, 0x3C)
    if ($at + 4 -gt $stream.Length) { return $false }
    $null = $stream.Seek($at, [System.IO.SeekOrigin]::Begin)
    $signature = New-Object byte[] 4
    $stream.Read($signature, 0, 4) -eq 4 -and $signature[0] -eq 0x50 -and $signature[1] -eq 0x45 -and
      $signature[2] -eq 0 -and $signature[3] -eq 0
  } finally { $stream.Dispose() }
}

$root = (Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\')
$found = @(Get-ChildItem -LiteralPath $Folder -Recurse -Force -File | Where-Object { Test-PortableExecutable $_.FullName } |
    ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') })
$missing = @($names | Where-Object { $found -cnotcontains $_ })
$extra = @($found | Where-Object { $names -cnotcontains $_ })
if ($missing.Count -gt 0) { throw "${name}: holds no PE file $($missing -join ', '), which signed-files.txt lists" }
if ($extra.Count -gt 0) { throw "${name}: holds the PE files $($extra -join ', '), which signed-files.txt does not list" }
Write-Output "${name}: its $($found.Count) PE files are those signed-files.txt lists"

# 3. Each signed by the record's certificate, every one checked before the
# script fails.
$signTool = Find-SignTool
$refused = @(foreach ($file in $names) {
    try {
      Assert-SignedBy (Join-Path $Folder $file) $record $signTool
      Write-Host "signed by $($record.sha1): $file"
    } catch { $_.Exception.Message }
  })
if ($refused.Count -gt 0) { throw "${name}: $($refused.Count) of its $($names.Count) PE files are refused:`n$($refused -join "`n")" }
Write-Output "${name}: each of its $($names.Count) PE files passes signtool verify /pa, signed by $($record.sha1) with a time stamp"
# Its status, given whatever a program it ran last exited with: a step that
# runs this in Windows PowerShell ends with the last native program's status.
exit 0
