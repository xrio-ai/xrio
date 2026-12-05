# SPDX-License-Identifier: AGPL-3.0-only
# Makes, on a GitHub-hosted Windows runner, a machine the job discards, the
# two local standard accounts the Engine's tests of who may connect to a
# Session's port need there, and names them to the job's later steps:
#
# - XRIO_TEST_OTHER_ACCOUNT stands in for another user of the machine, whose
#   processes' connections the check must refuse, and runs the check itself,
#   which must tell its own account's connections from the runner's;
# - XRIO_STANDARD_ACCOUNT runs those tests as an account without the runner
#   account's administrator rights, as a user usually runs the Engine, since
#   what one process may read of another's differs between the two.
#
# Each is named as `<machine>\<name>`, and its password is in the variable of
# the same name ending in _PASSWORD. A password is made here, from the
# system's random number generator, and masked in the log before anything
# uses it; it is written to no file but the job's own list of variables for
# its later steps, which the runner keeps outside the repository and discards
# with the machine.
#
# Both accounts may read and run Node and the workspace, which the tests' own
# processes run from as either account; the standard account may also write
# to the workspace, where Vitest keeps its cache, and to a folder of its own,
# which run-as-account.ps1 gives it as its temporary and profile folders.
#
# usage: make-windows-accounts.ps1
$ErrorActionPreference = 'Stop'

$node = Split-Path -Parent (Get-Command node).Source
$workspace = $env:GITHUB_WORKSPACE
$letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

foreach ($account in @(
    @{ Variable = 'XRIO_TEST_OTHER_ACCOUNT'; Name = 'xrio-other'; Workspace = 'RX' },
    @{ Variable = 'XRIO_STANDARD_ACCOUNT'; Name = 'xrio-standard'; Workspace = 'M' }
  )) {
  # 32 letters and digits, each drawn by the system's random number
  # generator, then one of each kind Windows' password rules may ask for.
  # Letters and digits alone, since Git for Windows' bash, which runs the
  # job's test steps, rewrites a variable whose value looks like a path, as
  # one that starts with /, for the Windows programs it starts.
  $password = -join (1..32 | ForEach-Object { $letters[[Security.Cryptography.RandomNumberGenerator]::GetInt32($letters.Length)] }) + 'aA1'
  Write-Output "::add-mask::$password"
  $name = $account.Name
  New-LocalUser -Name $name -Password (ConvertTo-SecureString $password -AsPlainText -Force) `
    -AccountNeverExpires -Description 'A test account of this job' | Out-Null
  # An inheritable entry on each folder reaches what is in it, so no file is
  # changed one by one.
  icacls $node /grant "${name}:(OI)(CI)RX" /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls ${node}: $LASTEXITCODE" }
  icacls $workspace /grant "${name}:(OI)(CI)$($account.Workspace)" /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls ${workspace}: $LASTEXITCODE" }
  "$($account.Variable)=$env:COMPUTERNAME\$name" | Out-File -Append -Encoding utf8NoBOM $env:GITHUB_ENV
  "$($account.Variable)_PASSWORD=$password" | Out-File -Append -Encoding utf8NoBOM $env:GITHUB_ENV
}

$folder = Join-Path $env:RUNNER_TEMP 'xrio-standard'
New-Item -ItemType Directory $folder | Out-Null
icacls $folder /grant 'xrio-standard:(OI)(CI)F' /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls ${folder}: $LASTEXITCODE" }
"XRIO_STANDARD_ACCOUNT_FOLDER=$folder" | Out-File -Append -Encoding utf8NoBOM $env:GITHUB_ENV
Write-Output "Made $env:COMPUTERNAME\xrio-other and $env:COMPUTERNAME\xrio-standard, standard accounts"
