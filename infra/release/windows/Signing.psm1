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
  param([Parameter(Mandatory)][string]$Path, [string[]]$Keys = @())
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

# The names signed-files.txt lists, in its order. A name given twice, one
# that is not a plain file name, or none at all, is refused.
function Read-SignedFiles {
  param([string]$Path = (Join-Path $PSScriptRoot 'signed-files.txt'))
  $names = @(foreach ($line in [System.IO.File]::ReadAllLines($Path)) { if ($line -ne '' -and -not $line.StartsWith('#')) { $line } })
  if ($names.Count -eq 0) { throw "${Path}: lists no file" }
  foreach ($name in $names) {
    if ($name -notmatch '^[A-Za-z0-9_.-]+\.(exe|dll)$') { throw "${Path}: $name is not the name of an executable or library at the archive's top" }
  }
  if (@($names | Sort-Object -Unique).Count -ne $names.Count) { throw "${Path}: a name is given twice" }
  $names
}

# The product code an installer gives in its Property table, read through
# Windows Installer's own scripting object, which reads the file as data.
function Get-ProductCode {
  param([Parameter(Mandatory)][string]$Path)
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $database = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($Path, 0))
  $view = $database.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $database, @("SELECT ``Value`` FROM ``Property`` WHERE ``Property`` = 'ProductCode'"))
  try {
    $null = $view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null)
    $row = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null)
    if ($null -eq $row) { throw "${Path}: gives no product code" }
    $row.GetType().InvokeMember('StringData', 'GetProperty', $null, $row, @(1))
  } finally {
    $null = $view.GetType().InvokeMember('Close', 'InvokeMethod', $null, $view, $null)
    $null = [System.Runtime.InteropServices.Marshal]::ReleaseComObject($view)
    $null = [System.Runtime.InteropServices.Marshal]::ReleaseComObject($database)
  }
}

# Whether Windows Installer has the product of this code installed for the
# machine, as its own record says (INSTALLSTATE_DEFAULT, 5).
function Test-ProductInstalled {
  param([Parameter(Mandatory)][string]$Code)
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $installer.GetType().InvokeMember('ProductState', 'GetProperty', $null, $installer, @($Code)) -eq 5
}

# The files a manifest gives, each name with its SHA-256 in lowercase, from
# lines of "<SHA-256>  <name>" as `sha256sum` writes them. A line of another
# form, a name given twice, or no line at all, is refused.
function Read-Manifest {
  param([Parameter(Mandatory)][string]$Path)
  $given = @{}
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -cnotmatch '^([0-9a-f]{64})  ([^\s]+)$') { throw "${Path}: a line is not `"<SHA-256>  <name>`"" }
    if ($given.ContainsKey($Matches[2])) { throw "${Path}: $($Matches[2]) is given twice" }
    $given[$Matches[2]] = $Matches[1]
  }
  if ($given.Count -eq 0) { throw "${Path}: gives no file" }
  $given
}

# The SHA-256 a SHA256SUMS file gives the file Name, in lowercase, from lines
# as `sha256sum --binary` or `sha256sum` writes them: "<SHA-256> *<name>" or
# "<SHA-256>  <name>", a name with no white space that does not start with
# "*", as no name of a release's files does. A line of another form is
# refused, and so is a file that names Name other than once.
function Read-SumsLine {
  param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Name)
  $given = @(foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
      if ($line -cnotmatch '^([0-9a-f]{64}) [ *]([^\s*][^\s]*)$') { throw "${Path}: a line is not as sha256sum writes it: $line" }
      if ($Matches[2] -ceq $Name) { $Matches[1] }
    })
  if ($given.Count -ne 1) { throw "${Path}: names $Name $($given.Count) times, not once" }
  $given[0]
}

# Whether the file at Path is a PE file, as browser/tools/pack.py's
# certificate_entry() tells one: a DOS header of 64 bytes that starts "MZ",
# and, at the offset its 0x3C gives, the 24 bytes of "PE\0\0" and the COFF
# header, with the two after them, all within the file.
function Test-PortableExecutable {
  param([Parameter(Mandatory)][string]$Path)
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $head = New-Object byte[] 64
    if ($stream.Read($head, 0, 64) -lt 64 -or $head[0] -ne 0x4D -or $head[1] -ne 0x5A) { return $false }
    $at = [int64][BitConverter]::ToUInt32($head, 0x3C)
    if ($at + 26 -gt $stream.Length) { return $false }
    $null = $stream.Seek($at, [System.IO.SeekOrigin]::Begin)
    $signature = New-Object byte[] 4
    $stream.Read($signature, 0, 4) -eq 4 -and $signature[0] -eq 0x50 -and $signature[1] -eq 0x45 -and
      $signature[2] -eq 0 -and $signature[3] -eq 0
  } finally { $stream.Dispose() }
}

# signtool.exe of the newest Windows SDK on the runner, for x64, refused
# unless Microsoft signed it.
function Find-SignTool {
  $found = @(Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\signtool.exe" -File |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending)
  if ($found.Count -eq 0) { throw 'the runner has no signtool.exe of a Windows SDK for x64' }
  $signTool = $found[0].FullName
  $null = Assert-Publisher $signTool 'O=Microsoft Corporation' 'O=Microsoft Corporation'
  $signTool
}

# Refuses a file whose Authenticode signature is not a valid signature of
# the certificate Record names, made with SHA-256 and time stamped, as both
# signtool's own check under the default Authenticode verification policy,
# /pa, and PowerShell's reading of the signature say.
function Assert-SignedBy {
  param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Record, [Parameter(Mandatory)][string]$SignTool)
  $out = Invoke-Native $SignTool @('verify', '/pa', '/v', $Path)
  if ($LASTEXITCODE -ne 0) { throw "${Path}: signtool verify /pa refused it:`n$out" }
  if (-not $out.Contains('Hash of file (sha256)')) { throw "${Path}: its signature does not hash the file with SHA-256" }
  if (-not $out.Contains('Number of files successfully Verified: 1')) { throw "${Path}: signtool verify /pa did not verify it:`n$out" }
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  if ($signature.Status -ne 'Valid') { throw "${Path}: its signature is $($signature.Status): $($signature.StatusMessage)" }
  Assert-Certificate $signature.SignerCertificate $Record $Path
  if ($null -eq $signature.TimeStamperCertificate) { throw "${Path}: its signature carries no time stamp" }
}

# Runs a program and returns what it printed, its errors among it, setting
# $LASTEXITCODE. Windows PowerShell makes each line a native program writes to
# its error stream a terminating error under $ErrorActionPreference Stop, so
# the program runs under Continue, and its exit status alone says whether it
# failed.
function Invoke-Native {
  param([Parameter(Mandatory)][string]$Program, [Parameter(Mandatory)][string[]]$Arguments)
  $ErrorActionPreference = 'Continue'
  (& $Program @Arguments 2>&1 | ForEach-Object { "$_" }) -join "`n"
}

# Refuses a certificate that is not the one Record names by its two
# thumbprints, its subject and its issuer.
function Assert-Certificate {
  param([Parameter(Mandatory)]$Certificate, [Parameter(Mandatory)]$Record, [Parameter(Mandatory)][string]$What)
  if ($Certificate.Thumbprint -cne $Record.sha1) { throw "${What}: signed by the certificate $($Certificate.Thumbprint), not $($Record.sha1)" }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $sha256 = -join ($sha.ComputeHash($Certificate.RawData) | ForEach-Object { $_.ToString('X2') }) } finally { $sha.Dispose() }
  if ($sha256 -cne $Record.sha256) { throw "${What}: its certificate's SHA-256 is $sha256, not $($Record.sha256)" }
  if ($Certificate.Subject -cne $Record.subject) { throw "${What}: its certificate's subject is $($Certificate.Subject), not $($Record.subject)" }
  if ($Certificate.Issuer -cne $Record.issuer) { throw "${What}: its certificate's issuer is $($Certificate.Issuer), not $($Record.issuer)" }
}

# Refuses a repository whose visibility, as What gives it, is not exactly
# public: the release's Windows signing runs only in a public repository, the
# one kind in which GitHub holds windows-signing's required reviewer on the
# organization's plan.
function Assert-Public {
  param([AllowEmptyString()][string]$Visibility, [Parameter(Mandatory)][string]$What)
  if ($Visibility -cne 'public') { throw "$What gives the repository's visibility as '$Visibility', not public" }
}

Export-ModuleMember -Function Invoke-Native, Read-Record, Read-Manifest, Read-SumsLine, Test-PortableExecutable, Get-ProductCode, Test-ProductInstalled, Get-Sha256, Assert-Publisher, Test-NamePart, Read-SignedFiles, Find-SignTool, Assert-SignedBy, Assert-Certificate, Assert-Public
