# SPDX-License-Identifier: AGPL-3.0-only
# Checks that run-as-account.ps1 refuses, before it starts anything, with
# status 2 and a line that says why, each line it cannot run as it means to,
# one case each:
# 1. no account variable;
# 2. an account variable that names no account as <machine>\<name>;
# 3. an account whose password variable is empty;
# 4. -FolderFrom with no variable after it;
# 5. -Keep with no variable after it;
# 6. -FolderFrom naming a variable that holds no folder;
# 7. -Keep naming the account's own password variable as written;
# 8. -Keep naming it in small letters, since Windows reads a variable's name
#    in any case;
# 9. -FolderFrom naming it as written;
# 10. -FolderFrom naming it in small letters;
# 11. no program after the options;
# 12. a program the PATH does not hold.
# Each case names an account no one made, so that a check the script skipped
# would fail at the start of the process, with another message, and not run
# anything as a real account.
#
# usage: test-run-as-account.ps1
$ErrorActionPreference = 'Stop'

$script = Join-Path $PSScriptRoot 'run-as-account.ps1'
$account = "$([Environment]::MachineName)\xrio-none"

# Runs the script with `Words` and these variables set for it alone, and
# gives its exit code and what it printed.
function Invoke-RunAs([hashtable]$Variables, [string[]]$Words) {
  $saved = @{}
  foreach ($name in $Variables.Keys) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $Variables[$name])
  }
  try {
    $printed = & pwsh -NoProfile -NonInteractive -File $script @Words 2>&1 | Out-String
    @{ Code = $LASTEXITCODE; Printed = $printed }
  } finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }
}

$named = @{ XRIO_TEST_RUN_AS = $account; XRIO_TEST_RUN_AS_PASSWORD = 'made-up'; XRIO_TEST_RUN_AS_FOLDER = $null }
$cases = @(
  @{ Name = 'no account variable'; Variables = @{}; Words = @(); Says = 'run-as-account.ps1: usage: run-as-account.ps1' },
  @{
    Name = 'an account with no machine'
    Variables = @{ XRIO_TEST_RUN_AS = 'xrio-none'; XRIO_TEST_RUN_AS_PASSWORD = 'made-up' }
    Words = @('XRIO_TEST_RUN_AS', 'node')
    Says = 'run-as-account.ps1: XRIO_TEST_RUN_AS names no account as <machine>\<name>'
  },
  @{
    Name = 'no password'
    Variables = @{ XRIO_TEST_RUN_AS = $account; XRIO_TEST_RUN_AS_PASSWORD = $null }
    Words = @('XRIO_TEST_RUN_AS', 'node')
    Says = 'run-as-account.ps1: XRIO_TEST_RUN_AS_PASSWORD holds no password'
  },
  @{
    Name = '-FolderFrom with no variable'
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-FolderFrom')
    Says = 'run-as-account.ps1: -FolderFrom names no variable'
  },
  @{ Name = '-Keep with no variable'; Variables = $named; Words = @('XRIO_TEST_RUN_AS', '-Keep'); Says = 'run-as-account.ps1: -Keep names no variable' },
  @{
    Name = 'a folder variable that holds no folder'
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-FolderFrom', 'XRIO_TEST_RUN_AS_FOLDER', 'node')
    Says = 'run-as-account.ps1: XRIO_TEST_RUN_AS_FOLDER holds no folder'
  },
  @{
    Name = "-Keep of the account's own password"
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-Keep', 'XRIO_TEST_RUN_AS_PASSWORD', 'node')
    Says = "run-as-account.ps1: -Keep XRIO_TEST_RUN_AS_PASSWORD would pass on the account's own password"
  },
  @{
    Name = "-Keep of the account's own password in small letters"
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-Keep', 'PATH', '-Keep', 'xrio_test_run_as_password', 'node')
    Says = "run-as-account.ps1: -Keep xrio_test_run_as_password would pass on the account's own password"
  },
  @{
    Name = "-FolderFrom of the account's own password"
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-FolderFrom', 'XRIO_TEST_RUN_AS_PASSWORD', 'node')
    Says = "run-as-account.ps1: -FolderFrom XRIO_TEST_RUN_AS_PASSWORD would pass on the account's own password"
  },
  @{
    Name = "-FolderFrom of the account's own password in small letters"
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-FolderFrom', 'xrio_test_run_as_password', 'node')
    Says = "run-as-account.ps1: -FolderFrom xrio_test_run_as_password would pass on the account's own password"
  },
  @{
    Name = 'no program'
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', '-PassInput', '-Keep', 'PATH')
    Says = 'run-as-account.ps1: no program to run'
  },
  @{
    Name = 'a program the PATH does not hold'
    Variables = $named
    Words = @('XRIO_TEST_RUN_AS', 'xrio-no-such-program')
    Says = 'run-as-account.ps1: finds no program xrio-no-such-program'
  }
)

$failures = @()
foreach ($case in $cases) {
  $result = Invoke-RunAs $case.Variables $case.Words
  if ($result.Code -ne 2) {
    $failures += "$($case.Name): the script exited with $($result.Code), not 2:`n$($result.Printed)"
  } elseif (-not $result.Printed.Contains($case.Says)) {
    $failures += "$($case.Name): the script did not say `"$($case.Says)`":`n$($result.Printed)"
  }
}

if ($failures.Count -gt 0) {
  foreach ($failure in $failures) { "::error::$failure" }
  exit 1
}
"run-as-account.ps1 refused each of $($cases.Count) lines it cannot run, saying why: $(($cases | ForEach-Object { $_.Name }) -join '; ')"
# The cases' refusals, as they should, leave status 2 in LASTEXITCODE, which
# the runner's shell would give as the step's.
exit 0
