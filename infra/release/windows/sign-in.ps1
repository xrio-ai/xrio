# SPDX-License-Identifier: AGPL-3.0-only
# Signs the release's signing account in to the signing client that
# install-client.ps1 installed, unattended, so that signtool can sign with the
# account's certificate. The account's address and its one-time-code link
# come from the step's environment, as WINDOWS_SIGNING_LOGIN and
# WINDOWS_SIGNING_OTP_SECRET: the script reads both, masks the address, and
# removes both from its environment before it starts any program, so that no
# program it starts, the client among them, is given either. Neither is
# written to a file, given as an argument or printed.
#
# The client runs as a program in the notification area: its first start
# stays there, and a second start has it show its sign-in window, which it
# closes on Cancel and shows again on the next start (seen on the hosted
# runner, SimplySign Desktop 9.4.5.95). The sign-in itself is SignIn.psm1's,
# one attempt, never repeated.
#
# With -Locate, it needs no account and no environment: it starts the client,
# finds its sign-in window and every part the sign-in fills or presses,
# prints what it found, and presses Cancel. The test workflow runs it so, to
# see a changed client before a release does.
#
# Usage: sign-in.ps1 [-Locate] [-Certificate <record>]
param([switch]$Locate, [string]$Certificate = (Join-Path $PSScriptRoot 'certificate.txt'))

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

# The secrets leave the environment first, before anything else runs: a
# module's Add-Type starts the C# compiler, a program of its own, which would
# be given this process's environment as it then is. test-sign-in.ps1 holds
# that nothing is imported, added or started before these lines.
$login = [Environment]::GetEnvironmentVariable('WINDOWS_SIGNING_LOGIN')
$link = [Environment]::GetEnvironmentVariable('WINDOWS_SIGNING_OTP_SECRET')
[Environment]::SetEnvironmentVariable('WINDOWS_SIGNING_LOGIN', $null, 'Process')
[Environment]::SetEnvironmentVariable('WINDOWS_SIGNING_OTP_SECRET', $null, 'Process')

if (-not $Locate) {
  if ([string]::IsNullOrEmpty($login)) { throw 'WINDOWS_SIGNING_LOGIN is not set' }
  if ([string]::IsNullOrEmpty($link)) { throw 'WINDOWS_SIGNING_OTP_SECRET is not set' }
  [Console]::Out.WriteLine("::add-mask::$login")
}

Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')
Import-Module (Join-Path $PSScriptRoot 'OneTimeCode.psm1')
Import-Module (Join-Path $PSScriptRoot 'SignInWindow.psm1')
Import-Module (Join-Path $PSScriptRoot 'SignIn.psm1')
if (-not $Locate) {
  $record = Read-Record $Certificate @('sha1', 'sha256', 'subject', 'issuer')
  # A link set wrong fails here, before the client is started.
  $null = Read-OneTimeLink $link
}

$pin = Read-Record (Join-Path $PSScriptRoot 'simplysign.txt') @('publisher', 'issuer')
$client = Join-Path $env:ProgramFiles 'Certum\SimplySign Desktop\SimplySignDesktop.exe'
$null = Assert-Publisher $client $pin.publisher $pin.issuer

# The first start stays in the notification area; the second has it show its
# sign-in window, in the first start's process, and then ends.
$daemon = Start-Process -FilePath $client -PassThru
Start-Sleep -Seconds 10
if ($daemon.HasExited) { throw "the client's first start ended with status $($daemon.ExitCode)" }
$null = Start-Process -FilePath $client -PassThru
$deadline = [DateTime]::UtcNow.AddSeconds(30)
while ([XrioSigning.Windows]::TopLevelOf([uint32]$daemon.Id).Count -eq 0) {
  if ([DateTime]::UtcNow -gt $deadline) { throw "the client showed no sign-in window 30 s after its second start" }
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Seconds 1

if ($Locate) {
  $signIn = Find-SignInWindow ([uint32]$daemon.Id)
  Write-Output "The client's sign-in window, in its process $($daemon.Id), has the address field, the code field (hiding its text: $($signIn.CodeHidden)) and the buttons Ok and Cancel."
  if (-not $signIn.CodeHidden) { throw "the client's code field does not hide its text, as it did when this sign-in was written" }
  Invoke-Button $signIn $signIn.Cancel
  return
}

Invoke-SignIn -ProcessId ([uint32]$daemon.Id) -Login $login -Link $link -Record $record
