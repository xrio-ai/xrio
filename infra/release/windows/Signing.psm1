# SPDX-License-Identifier: AGPL-3.0-only
# What the Windows signing scripts share: the pinned client's record, and the
# check of a file's Authenticode signature against a publisher. Every function
# throws on what it refuses, so that a script run with $ErrorActionPreference
# Stop ends there.

Set-StrictMode -Version 3.0

# The record of a key=value file such as simplysign.txt, its comments and
# blank lines left out. A line of another form, a key given twice, or a key
# in Keys that the file lacks, is refused.
function Read-Record {
  param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string[]]$Keys)
  $record = @{}
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -eq '' -or $line.StartsWith('#')) { continue }
    $at = $line.IndexOf('=')
    if ($at -lt 1) { throw "${Path}: a line is not key=value: $line" }
    $key = $line.Substring(0, $at)
    if ($record.ContainsKey($key)) { throw "${Path}: $key is given twice" }
    $record[$key] = $line.Substring($at + 1)
  }
  foreach ($key in $Keys) {
    if (-not $record.ContainsKey($key) -or $record[$key] -eq '') { throw "${Path}: no $key" }
  }
  $record
}

# The SHA-256 of a file, in lowercase hexadecimal.
function Get-Sha256 {
  param([Parameter(Mandatory)][string]$Path)
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { -join ($sha.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
  } finally { $stream.Dispose() }
}

# Refuses a file whose Authenticode signature Windows does not call valid, or
# whose signer's subject does not hold Publisher, or whose signer's issuer does
# not hold Issuer, each as one of the subject's comma-separated parts, or that
# carries no time stamp. Returns the signature.
function Assert-Publisher {
  param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$Publisher,
    [Parameter(Mandatory)][string]$Issuer
  )
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  if ($signature.Status -ne 'Valid') { throw "${Path}: its signature is $($signature.Status), not Valid: $($signature.StatusMessage)" }
  $signer = $signature.SignerCertificate
  if (-not (Test-NamePart $signer.Subject $Publisher)) { throw "${Path}: signed by $($signer.Subject), not $Publisher" }
  if (-not (Test-NamePart $signer.Issuer $Issuer)) { throw "${Path}: its signer was issued by $($signer.Issuer), not $Issuer" }
  if ($null -eq $signature.TimeStamperCertificate) { throw "${Path}: its signature carries no time stamp" }
  $signature
}

# Whether the distinguished name Name holds Part as one of its parts. A part's
# value may hold a comma, as "O=Asseco Data Systems S.A." does not but an
# organization can, so the parts are matched as Windows writes them: "K=V"
# after the start or ", ".
function Test-NamePart {
  param([string]$Name, [string]$Part)
  $Name -ceq $Part -or $Name.StartsWith("$Part, ", [StringComparison]::Ordinal) -or
    $Name.EndsWith(", $Part", [StringComparison]::Ordinal) -or $Name.Contains(", $Part, ")
}

Export-ModuleMember -Function Read-Record, Get-Sha256, Assert-Publisher, Test-NamePart
