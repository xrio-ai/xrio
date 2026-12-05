# SPDX-License-Identifier: AGPL-3.0-only
# Runs a program as a local account and exits with the program's status, its
# output and errors passed on as they come: the one place that starts a
# process as another Windows account, for the job's run of the tests as the
# standard account make-windows-accounts.ps1 made, and for the tests' own
# processes run as the account that stands in for another user.
#
# usage: run-as-account.ps1 <account variable> [-PassInput]
#          [-FolderFrom <variable>] [-Keep <variable>]... <program> [<argument>...]
#
# - <account variable> names the variable that holds the account, as
#   `<machine>\<name>`; its password is in the variable of the same name
#   ending in _PASSWORD.
# - -PassInput passes this script's input on to the program, and closes the
#   program's input when its own ends; without it, the program's input is
#   not redirected.
# - -FolderFrom names a variable that holds a folder of the account's own,
#   given to the program as its temporary and profile folders.
# - -Keep names a variable passed on to the program, once for each.
#
# Neither -FolderFrom nor -Keep may name the account's own password variable,
# in any case of letters, as Windows reads a variable's name.
#
# A line it cannot run as it means to, it refuses before anything starts,
# with status 2 and one line that says why; test-run-as-account.ps1 holds
# each refusal.
#
# The program gets the system's own variables, the PATH and those -Keep
# names, and nothing else of the caller's environment, the account's own
# password among it. It starts in the current folder, which the account must
# be able to enter.
#
# Every option and the account are given as variables' names, never as
# values, so that no password reaches a command line, and no path is
# rewritten by Git for Windows' bash, which rewrites a word that looks like a
# path for the Windows programs it starts.
#
# The script reads its options itself, from the front of the line, and has no
# param() block: PowerShell would bind a parameter to any word that starts
# its name, wherever it is on the line, so a program's own -t would set a
# parameter named -TemporaryFolder. Without one, PowerShell passes every word
# on as it is, but for a word written -name:value, which it splits in two.
$ErrorActionPreference = 'Stop'

# Refuses the line, before anything starts, with one line on the error
# stream that says why, which PowerShell's own error view could wrap or cut.
function Exit-Refused([string]$Reason) {
  [Console]::Error.WriteLine("run-as-account.ps1: $Reason")
  exit 2
}

$words = [System.Collections.Generic.Queue[string]]::new([string[]]$args)
if ($words.Count -eq 0) { Exit-Refused 'usage: run-as-account.ps1 <account variable> [<option>]... <program> [<argument>...]' }
$accountVariable = $words.Dequeue()
$passInput = $false
$folderVariable = $null
$kept = [System.Collections.Generic.List[string]]::new()
# Each option that names a variable, with the name it gives.
$given = [System.Collections.Generic.List[string[]]]::new()
# The variable's name that follows the option just read.
function Read-Name([string]$option) {
  $null = $words.Dequeue()
  if ($words.Count -eq 0) { Exit-Refused "$option names no variable" }
  $name = $words.Dequeue()
  $given.Add(@($option, $name))
  $name
}
:options while ($words.Count -gt 0) {
  switch ($words.Peek()) {
    '-PassInput' { $passInput = $true; $null = $words.Dequeue() }
    '-FolderFrom' { $folderVariable = Read-Name '-FolderFrom' }
    '-Keep' { $kept.Add((Read-Name '-Keep')) }
    default { break options }
  }
}
# No option may hand the program the account's own password, in any case of
# letters, as Windows reads a variable's name. Another account's password may
# be kept, as when the program starts processes as that account.
foreach ($pair in $given) {
  $option, $variable = $pair
  if ($variable -ieq "${accountVariable}_PASSWORD") {
    Exit-Refused "$option $variable would pass on the account's own password"
  }
}
if ($words.Count -eq 0) { Exit-Refused 'no program to run' }
$program = $words.Dequeue()

$account = [Environment]::GetEnvironmentVariable($accountVariable)
if ([string]::IsNullOrEmpty($account) -or -not $account.Contains('\')) {
  Exit-Refused "$accountVariable names no account as <machine>\<name>"
}
$password = [Environment]::GetEnvironmentVariable("${accountVariable}_PASSWORD")
if ([string]::IsNullOrEmpty($password)) { Exit-Refused "${accountVariable}_PASSWORD holds no password" }
$folder = $null
if ($null -ne $folderVariable) {
  $folder = [Environment]::GetEnvironmentVariable($folderVariable)
  if ([string]::IsNullOrEmpty($folder)) { Exit-Refused "$folderVariable holds no folder" }
}

$domain, $name = $account.Split([char]'\', 2)
# The first program of that name on the PATH, as a shell finds it: asked for
# applications alone, Get-Command lists every match.
$found = Get-Command -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue $program
if ($null -eq $found) { Exit-Refused "finds no program $program" }
$start = [System.Diagnostics.ProcessStartInfo]::new($found.Source)
foreach ($argument in $words) { $start.ArgumentList.Add($argument) }
$start.Domain = $domain
$start.UserName = $name
$start.Password = ConvertTo-SecureString $password -AsPlainText -Force
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $passInput
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.WorkingDirectory = (Get-Location).Path
$start.Environment.Clear()
foreach ($variable in @('SystemRoot', 'SystemDrive', 'windir', 'PATH', 'PATHEXT') + $kept) {
  $start.Environment[$variable] = [Environment]::GetEnvironmentVariable($variable)
}
if ($null -ne $folder) {
  foreach ($variable in 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE') {
    $start.Environment[$variable] = $folder
  }
}
$child = [System.Diagnostics.Process]::Start($start)
$output = $child.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
$errors = $child.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
if ($passInput) {
  [Console]::OpenStandardInput().CopyTo($child.StandardInput.BaseStream)
  $child.StandardInput.Close()
}
$child.WaitForExit()
$output.Wait()
$errors.Wait()
exit $child.ExitCode
