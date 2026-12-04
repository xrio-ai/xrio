# SPDX-License-Identifier: AGPL-3.0-only
# Runs a program, from the current folder, as the standard account
# make-windows-accounts.ps1 made and named in XRIO_STANDARD_ACCOUNT, and
# exits with the program's status, its output and errors passed on as they
# come.
#
# The program gets the system's own variables, the PATH, the account
# XRIO_TEST_OTHER_ACCOUNT and its password, which the tests use to start a
# process as another user, and the account's own folder as its temporary
# and profile folders; nothing else of the job's environment reaches it, the
# standard account's own password among it.
#
# usage: run-as-account.ps1 <program> [<argument>...]
param(
  [Parameter(Mandatory, Position = 0)][string]$Program,
  [Parameter(Position = 1, ValueFromRemainingArguments)][string[]]$Arguments = @()
)
$ErrorActionPreference = 'Stop'

$account = $env:XRIO_STANDARD_ACCOUNT.Split([char]'\', 2)
$start = [System.Diagnostics.ProcessStartInfo]::new((Get-Command $Program).Source)
foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
$start.Domain = $account[0]
$start.UserName = $account[1]
$start.Password = ConvertTo-SecureString $env:XRIO_STANDARD_ACCOUNT_PASSWORD -AsPlainText -Force
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.WorkingDirectory = (Get-Location).Path
$start.Environment.Clear()
foreach ($name in 'SystemRoot', 'SystemDrive', 'windir', 'PATH', 'PATHEXT', 'COMPUTERNAME',
  'XRIO_TEST_OTHER_ACCOUNT', 'XRIO_TEST_OTHER_ACCOUNT_PASSWORD') {
  $start.Environment[$name] = [Environment]::GetEnvironmentVariable($name)
}
foreach ($name in 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE') {
  $start.Environment[$name] = $env:XRIO_STANDARD_ACCOUNT_FOLDER
}
$child = [System.Diagnostics.Process]::Start($start)
$output = $child.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
$errors = $child.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
$child.WaitForExit()
$output.Wait()
$errors.Wait()
exit $child.ExitCode
