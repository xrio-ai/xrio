# SPDX-License-Identifier: AGPL-3.0-only
# Makes a code-signing certificate for a test, with its key in the user's
# store, trusts it on this runner alone, which is discarded after the job, and
# writes its record to Record in certificate.txt's form, so that the signing
# scripts can be run whole with no account. Prints the certificate's SHA-1
# thumbprint.
#
# Usage: new-test-certificate.ps1 -Subject <subject> -Record <file>
param([Parameter(Mandatory)][string]$Subject, [Parameter(Mandatory)][string]$Record)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

$made = New-SelfSignedCertificate -Type CodeSigningCert -Subject $Subject -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256
$cer = Join-Path ([System.IO.Path]::GetTempPath()) "$($made.Thumbprint).cer"
$null = Export-Certificate -Cert $made -FilePath $cer
$null = Import-Certificate -FilePath $cer -CertStoreLocation Cert:\LocalMachine\Root
Remove-Item -LiteralPath $cer
$sha = [System.Security.Cryptography.SHA256]::Create()
try { $sha256 = -join ($sha.ComputeHash($made.RawData) | ForEach-Object { $_.ToString('X2') }) } finally { $sha.Dispose() }
[System.IO.File]::WriteAllLines($Record, [string[]]@("sha1=$($made.Thumbprint)", "sha256=$sha256", "subject=$($made.Subject)", "issuer=$($made.Issuer)", 'timestamp=http://time.certum.pl'))
Write-Output $made.Thumbprint
