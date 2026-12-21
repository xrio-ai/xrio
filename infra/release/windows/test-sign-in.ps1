# SPDX-License-Identifier: AGPL-3.0-only
# Tests SignIn.psm1's Invoke-SignIn against fake-client.ps1, a stand-in for
# the signing client's sign-in window, with a made-up address and link and a
# self-made certificate the stand-in imports on Ok as the client does once
# signed in: what reaches each field, the wait for the certificate, and each
# refusal. Run by windows-signing-test.yml on a runner with a desktop; exits 1
# on any failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'SignIn.psm1')
Import-Module (Join-Path $PSScriptRoot 'SignInWindow.psm1')
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$failures = 0
$folder = Join-Path $env:RUNNER_TEMP 'test-sign-in'
$null = New-Item -ItemType Directory -Path $folder -Force
$login = 'someone@example.invalid'
# RFC 6238's SHA-256 key, the ASCII text "12345678901234567890123456789012",
# in Base32 with its padding, as the account's link gives its key.
$link = 'otpauth://totp/Certum:someone%40example.invalid?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====&issuer=Certum&algorithm=SHA256&digits=6&period=30'
# 1111111111 is 29 seconds before its period ends, so no wait; RFC 6238 gives
# 67062674 for it with SHA-256, of which six digits are 062674.
$now = { 1111111111 }

# A certificate the stand-in imports on Ok, made here, written to a file with
# its key, and taken out of the store until then.
$made = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Xrio sign-in test' -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy Exportable
$pfx = Join-Path $folder 'account.pfx'
$pfxPassword = [Guid]::NewGuid().ToString()
$null = Export-PfxCertificate -Cert $made -FilePath $pfx -Password (ConvertTo-SecureString $pfxPassword -AsPlainText -Force)
$sha = [System.Security.Cryptography.SHA256]::Create()
$record = @{
  sha1 = $made.Thumbprint
  sha256 = -join ($sha.ComputeHash($made.RawData) | ForEach-Object { $_.ToString('X2') })
  subject = $made.Subject
  issuer = $made.Issuer
}
Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($made.Thumbprint)" -DeleteKey

function Start-Fake([string]$mode) {
  $out = Join-Path $folder "$mode.txt"
  Remove-Item -LiteralPath $out, "$out.error" -ErrorAction SilentlyContinue
  $arguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $PSScriptRoot 'fake-client.ps1')`"", $mode, "`"$out`"", "`"$pfx`"", $pfxPassword)
  $process = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $arguments -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while (@([XrioSigning.Windows]::TopLevelOf([uint32]$process.Id) | Where-Object { [XrioSigning.Windows]::Describe($_).Text -ceq 'SimplySign Desktop' }).Count -eq 0) {
    if ([DateTime]::UtcNow -gt $deadline -or $process.HasExited) {
      $failed = if ([System.IO.File]::Exists("$out.error")) { [System.IO.File]::ReadAllText("$out.error") } else { 'no error written' }
      throw "the stand-in in mode $mode showed no window: $failed"
    }
    Start-Sleep -Milliseconds 200
  }
  Start-Sleep -Milliseconds 500
  [pscustomobject]@{ Process = $process; Out = $out }
}

function Case([string]$what, [string]$mode, [scriptblock]$call, [string]$refusal, [scriptblock]$after) {
  $fake = Start-Fake $mode
  try {
    $problem = try { $null = & $call $fake; if ($refusal) { 'it was not refused' } } catch {
      $message = $_.Exception.Message
      if (-not $refusal) { "it failed: $message" }
      elseif (-not $message.StartsWith($refusal, [StringComparison]::Ordinal)) { "it was refused with: $message" }
      elseif ($message.Contains('GEZDGNBV') -or $message.Contains($login)) { 'its message holds the link or the address' }
      elseif ($message.Contains('text-of-a-field')) { 'its message holds the text of a field' }
    }
    if ($null -eq $problem -and $after) { $problem = & $after $fake }
  } finally {
    Stop-Process -Id $fake.Process.Id -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($record.sha1)" -DeleteKey -ErrorAction SilentlyContinue
  }
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}

function Read-Out($fake) {
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while (-not [System.IO.File]::Exists($fake.Out)) {
    if ([DateTime]::UtcNow -gt $deadline) { return $null }
    Start-Sleep -Milliseconds 200
  }
  , [System.IO.File]::ReadAllLines($fake.Out)
}

Case 'signs in: the address and the code reach their fields, and the certificate is waited for' 'signs-in' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $record -Wait 30 -Now $now
} $null {
  param($fake)
  $lines = Read-Out $fake
  if ($null -eq $lines) { 'the stand-in was not pressed' }
  elseif ($lines[0] -cne $login) { 'the address field did not get the address' }
  elseif ($lines[1] -cne '062674') { "the code field got $($lines[1]), not 062674" }
}
Case 'an error window of the client ends the wait, with its labels and never its fields' 'refuses' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $record -Wait 30 -Now $now
} 'the client answered the sign-in with another window: SimplySign Desktop | Invalid user name or token' $null
Case 'describing a window never reads a field''s text' 'nothing' {
  param($fake)
  $window = Find-SignInWindow ([uint32]$fake.Process.Id)
  Set-FieldText $window $window.Login 'text-of-a-field'
  # Read back by name, as only a test does, so the field holds the text.
  if ([XrioSigning.Windows]::TextOf($window.Login) -cne 'text-of-a-field') { throw 'the field did not take its text' }
  if ($null -ne [XrioSigning.Windows]::Describe($window.Login).Text) { throw 'Describe read the field''s text' }
  $read = @([XrioSigning.Windows]::ChildrenOf($window.Window) | Where-Object { [XrioSigning.Windows]::IsField($_.ClassName) -and $null -ne $_.Text })
  if ($read.Count -gt 0) { throw "ChildrenOf read the text of $($read.Count) fields" }
} $null $null
Case 'no certificate within the wait' 'nothing' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $record -Wait 3 -Now $now
} "the store holds no certificate $($record.sha1) 3 s after the sign-in" $null
Case 'a sign-in window without the code field' 'no-code' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $record -Wait 3 -Now $now
} 'the sign-in window has 0 of the label "One-time code:", not one' $null
Case 'a second window beside the sign-in window' 'two-windows' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $record -Wait 3 -Now $now
} "the client's process" $null
Case 'a process with no window' 'nothing' {
  param($fake) Invoke-SignIn -ProcessId $PID -Login $login -Link $link -Record $record -Wait 3 -Now $now
} "the client's process $PID shows 0 windows" $null
# Nothing typed and nothing pressed: the stand-in's address field, read
# here, is still empty, and Ok, which writes the stand-in's file, was never
# pressed.
$untouched = {
  param($fake)
  Start-Sleep -Seconds 2
  $window = Find-SignInWindow ([uint32]$fake.Process.Id)
  if ([XrioSigning.Windows]::TextOf($window.Login) -ne '') { 'the address field was filled' }
  elseif ([System.IO.File]::Exists($fake.Out)) { 'Ok was pressed' }
}
Case 'a link set wrong is refused before anything is typed or pressed' 'nothing' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link.Replace('&digits=6', '') -Record $record -Wait 3 -Now $now
} 'the one-time-code link has no digits' $untouched
Case 'a key cut short by one symbol is refused before anything is typed or pressed' 'nothing' {
  param($fake) Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link.Replace('GEZA====', 'GEZ') -Record $record -Wait 3 -Now $now
} 'the one-time-code secret is not Base32' $untouched
Case 'a certificate of another subject than the record is refused' 'signs-in' {
  param($fake)
  $other = $record.Clone(); $other.subject = 'CN=Someone else'
  Invoke-SignIn -ProcessId $fake.Process.Id -Login $login -Link $link -Record $other -Wait 30 -Now $now
} 'the signed-in account: its certificate''s subject is CN=Xrio sign-in test, not CN=Someone else' $null

# sign-in.ps1 itself: its secrets leave its environment before anything is
# imported, added or started, as its first statements, read from its own text;
# and run with made-up secrets, it refuses a link set wrong, before the client
# is started, and names neither secret.
$signInScript = Join-Path $PSScriptRoot 'sign-in.ps1'
$tokens = $null; $parseErrors = $null
$statements = [System.Management.Automation.Language.Parser]::ParseFile($signInScript, [ref]$tokens, [ref]$parseErrors).EndBlock.Statements
function Get-StatementIndex([scriptblock]$test) {
  for ($index = 0; $index -lt $statements.Count; $index++) { if (& $test $statements[$index]) { return $index } }
  -1
}
$starts = Get-StatementIndex {
  param($statement)
  $starting = $statement.FindAll({
    param($node)
    ($node -is [System.Management.Automation.Language.CommandAst] -and
      ($node.GetCommandName() -in 'Import-Module', 'Add-Type', 'Start-Process' -or $node.InvocationOperator -ne 'Unknown')) -or
    ($node -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and $node.Member.Extent.Text -eq 'Start')
  }, $true)
  @($starting).Count -gt 0
}
foreach ($name in 'WINDOWS_SIGNING_LOGIN', 'WINDOWS_SIGNING_OTP_SECRET') {
  $cleared = Get-StatementIndex { param($statement) $statement.Extent.Text -ceq "[Environment]::SetEnvironmentVariable('$name', `$null, 'Process')" }
  if ($cleared -ge 0 -and $starts -ge 0 -and $cleared -lt $starts) { Write-Output "ok   sign-in.ps1 clears $name before it imports, adds or starts anything" }
  else { $failures++; Write-Output "FAIL sign-in.ps1 clears $name at statement $cleared, and first imports, adds or starts at $starts" }
}

function Invoke-SignInScript([hashtable]$environment) {
  $start = New-Object System.Diagnostics.ProcessStartInfo "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $start.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$signInScript`""
  $start.UseShellExecute = $false
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  foreach ($name in 'WINDOWS_SIGNING_LOGIN', 'WINDOWS_SIGNING_OTP_SECRET') { $start.EnvironmentVariables.Remove($name) }
  foreach ($name in $environment.Keys) { $start.EnvironmentVariables[$name] = $environment[$name] }
  $process = [System.Diagnostics.Process]::Start($start)
  $out = $process.StandardOutput.ReadToEndAsync()
  $err = $process.StandardError.ReadToEnd()
  $process.WaitForExit()
  [pscustomobject]@{ Status = $process.ExitCode; Text = $out.Result + $err }
}
function Script-Case([string]$what, [hashtable]$environment, [string]$expected) {
  $run = Invoke-SignInScript $environment
  $problem = if ($run.Status -eq 0) { 'it ended with status 0' }
    elseif (-not $run.Text.Contains($expected)) { "it did not say: $expected" }
    elseif ($run.Text.Contains('GEZDGNBV') -or $run.Text.Contains('MARKERPART') -or $run.Text.Replace("::add-mask::$login", '').Contains($login)) { 'it printed a secret' }
    elseif (@(Get-Process -Name SimplySignDesktop -ErrorAction SilentlyContinue).Count -gt 0) { 'it started the client' }
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}
Script-Case 'sign-in.ps1 with no address is refused' @{ WINDOWS_SIGNING_OTP_SECRET = $link } 'WINDOWS_SIGNING_LOGIN is not set'
Script-Case 'sign-in.ps1 with no link is refused' @{ WINDOWS_SIGNING_LOGIN = $login } 'WINDOWS_SIGNING_OTP_SECRET is not set'
Script-Case 'sign-in.ps1 with a link set wrong is refused before the client starts' @{ WINDOWS_SIGNING_LOGIN = $login; WINDOWS_SIGNING_OTP_SECRET = $link.Replace('&digits=6', '') } 'the one-time-code link has no digits'
Script-Case 'sign-in.ps1 with another parameter twice is refused without its name' @{ WINDOWS_SIGNING_LOGIN = $login; WINDOWS_SIGNING_OTP_SECRET = "$link&MARKERPART=1&MARKERPART=2" } 'the one-time-code link gives a parameter twice'

if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case passed'
