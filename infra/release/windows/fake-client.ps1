# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for the signing client's sign-in window, for test-sign-in.ps1: a
# Windows Forms window laid out as SimplySign Desktop 9.4.5.95's is, the
# labels "ID:" and "One-time code:" with a field to the right of each, the
# code's field hiding its text, and the buttons "&Ok" and "&Cancel". On Ok it
# writes the two fields' texts to Out, one per line, and then does what Mode
# says:
# - signs-in: imports the certificate of Pfx, as the client gives the store
#   the account's certificate once signed in;
# - refuses: shows a second window, as the client shows an error, with a
#   label and a field that holds text;
# - nothing: nothing more.
# Modes no-code and two-windows show a window without the code's field, or a
# second window beside the sign-in window, from the start.
#
# Usage: fake-client.ps1 <mode> <out> [<pfx> <pfx password>]
param(
  [Parameter(Mandatory)][ValidateSet('signs-in', 'refuses', 'nothing', 'no-code', 'two-windows')][string]$Mode,
  [Parameter(Mandatory)][string]$Out,
  [string]$Pfx,
  [string]$PfxPassword
)
$ErrorActionPreference = 'Stop'
# What failed goes beside Out, for the test to show, since this console is hidden.
trap { [System.IO.File]::WriteAllText("$Out.error", ($_ | Out-String)); exit 1 }
Add-Type -AssemblyName System.Windows.Forms
# The stand-in is started in a console of its own, which test-sign-in.ps1
# leaves shown, since a hidden start hides a Windows Forms window's first
# showing too; the console is hidden here, so that the sign-in window is the
# process's one visible window, as the client's is.
Add-Type -Namespace XrioTest -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hwnd, int show);
'@
$null = [XrioTest.Console]::ShowWindow([XrioTest.Console]::GetConsoleWindow(), 0)

$form = New-Object System.Windows.Forms.Form
$form.Text = 'SimplySign Desktop'
$form.ClientSize = New-Object System.Drawing.Size 460, 380
$form.StartPosition = 'CenterScreen'

function Add-Control($control, [int]$x, [int]$y, [int]$width, [int]$height, [string]$text) {
  $control.Location = New-Object System.Drawing.Point $x, $y
  $control.Size = New-Object System.Drawing.Size $width, $height
  $control.Text = $text
  $form.Controls.Add($control)
  $control
}
$null = Add-Control (New-Object System.Windows.Forms.Label) 20 20 60 14 'Login'
$null = Add-Control (New-Object System.Windows.Forms.Label) 20 262 30 14 'ID:'
$login = Add-Control (New-Object System.Windows.Forms.TextBox) 190 260 250 20 ''
if ($Mode -ne 'no-code') {
  $null = Add-Control (New-Object System.Windows.Forms.Label) 20 315 90 14 'One-time code:'
  $code = Add-Control (New-Object System.Windows.Forms.TextBox) 190 313 250 20 ''
  $code.UseSystemPasswordChar = $true
}
$ok = Add-Control (New-Object System.Windows.Forms.Button) 250 345 75 23 '&Ok'
$null = Add-Control (New-Object System.Windows.Forms.Button) 365 345 75 23 '&Cancel'

$ok.Add_Click({
  [System.IO.File]::WriteAllLines($Out, @($login.Text, $(if ($Mode -ne 'no-code') { $code.Text } else { '' })))
  switch ($Mode) {
    'signs-in' {
      $password = ConvertTo-SecureString $PfxPassword -AsPlainText -Force
      $null = Import-PfxCertificate -FilePath $Pfx -CertStoreLocation Cert:\CurrentUser\My -Password $password
    }
    'refuses' {
      $refusal = New-Object System.Windows.Forms.Form
      $refusal.Text = 'SimplySign Desktop'
      $null = $refusal.Controls.Add((New-Object System.Windows.Forms.Label -Property @{ Text = 'Invalid user name or token'; AutoSize = $true }))
      # A field with text in it, which the sign-in's refusal must not read.
      $null = $refusal.Controls.Add((New-Object System.Windows.Forms.TextBox -Property @{ Text = 'text-of-a-field'; Top = 40 }))
      $refusal.Show()
    }
  }
})

if ($Mode -eq 'two-windows') {
  $second = New-Object System.Windows.Forms.Form
  $second.Text = 'Another window'
  $form.Add_Shown({ $second.Show() })
}
[System.Windows.Forms.Application]::Run($form)
