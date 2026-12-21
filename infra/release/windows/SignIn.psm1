# SPDX-License-Identifier: AGPL-3.0-only
# One sign-in to the signing client's account, through its sign-in window: the
# account's address in its first field, the one-time code of this moment in
# its second, then Ok, then a wait for the certificate the record names to
# appear in the user's store with its private key, which is how the client
# says the account is signed in. One attempt, never repeated: the vendor
# refuses a code it has refused again in the same period, and repeated wrong
# codes can lock the account, so a failed sign-in is the end of the run.

Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'OneTimeCode.psm1')
Import-Module (Join-Path $PSScriptRoot 'SignInWindow.psm1')
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

# The texts of a window's visible child windows that are not edit fields,
# such as labels, buttons and check boxes, never a field's, whose text
# Describe does not read: Windows gives another process an edit
# field's text, a hidden one's too, and a window the client shows after a
# refused sign-in may hold the address or the code.
function Get-ShownTexts {
  param([Parameter(Mandatory)][IntPtr]$Window)
  [XrioSigning.Windows]::ChildrenOf($Window) |
    Where-Object { $_.Visible -and -not [XrioSigning.Windows]::IsField($_.ClassName) -and -not [string]::IsNullOrEmpty($_.Text) } |
    ForEach-Object { $_.Text }
}

# Signs the account in through the sign-in window of the process ProcessId.
# Login is the account's address and Link its otpauth:// link; neither is
# printed, and every message here names what failed, never a value. Waits at
# most Wait seconds for the certificate; a window of the client's other than
# the sign-in window, such as an error, ends the wait at once, its title and
# the texts of its labels and buttons given, never of its fields.
# Now gives the time, so that a test can hold it.
function Invoke-SignIn {
  param(
    [Parameter(Mandatory)][uint32]$ProcessId,
    [Parameter(Mandatory)][string]$Login,
    [Parameter(Mandatory)][string]$Link,
    [Parameter(Mandatory)]$Record,
    [int]$Wait = 60,
    [scriptblock]$Now = { [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
  )
  $otp = Read-OneTimeLink $Link
  $signIn = Find-SignInWindow $ProcessId
  Set-FieldText $signIn $signIn.Login $Login

  # A code with fewer than 20 seconds left could expire before the vendor
  # reads it; wait for the next period instead.
  $left = Get-SecondsLeft -Period $otp.Period -UnixSeconds (& $Now)
  if ($left -lt 20) { Start-Sleep -Seconds ($left + 1) }
  $code = Get-OneTimeCode -Key $otp.Key -Algorithm $otp.Algorithm -Digits $otp.Digits -Period $otp.Period -UnixSeconds (& $Now)
  # Masked before it reaches any field, written straight to the job's output so
  # that no caller can hold it back.
  [Console]::Out.WriteLine("::add-mask::$code")
  Set-FieldText $signIn $signIn.Code $code
  $code = $null
  Invoke-Button $signIn $signIn.Ok
  $pressed = [DateTime]::UtcNow

  $deadline = $pressed.AddSeconds($Wait)
  while ([DateTime]::UtcNow -lt $deadline) {
    $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($Record.sha1)" -ErrorAction SilentlyContinue
    if ($null -ne $certificate -and $certificate.HasPrivateKey) {
      Assert-Certificate $certificate $Record 'the signed-in account'
      Write-Output ("Signed in: the store holds the certificate $($Record.sha1) with its private key, {0:0.0} s after Ok." -f ([DateTime]::UtcNow - $pressed).TotalSeconds)
      return
    }
    $other = @([XrioSigning.Windows]::TopLevelOf($ProcessId) | Where-Object { $_ -ne $signIn.Window })
    if ($other.Count -gt 0) {
      $texts = @(foreach ($window in $other) {
        $described = [XrioSigning.Windows]::Describe($window)
        (@($described.Text) + @(Get-ShownTexts $window)) -join ' | '
      })
      throw "the client answered the sign-in with another window: $($texts -join '; ')"
    }
    Start-Sleep -Milliseconds 500
  }
  throw "the store holds no certificate $($Record.sha1) $Wait s after the sign-in: the account is not signed in"
}

Export-ModuleMember -Function Invoke-SignIn, Get-ShownTexts
