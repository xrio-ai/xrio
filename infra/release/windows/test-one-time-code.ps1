# SPDX-License-Identifier: AGPL-3.0-only
# Tests OneTimeCode.psm1: RFC 6238's own test values for each hash, Base32 as
# RFC 4648 gives it, and each refusal of a link, whose message must not hold
# the link's secret. Run by windows-signing-test.yml; exits 1 on any failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'OneTimeCode.psm1')

$failures = 0
function Check([string]$what, [scriptblock]$test) {
  try {
    $result = & $test
    if ($result -ne $true) { throw "gave $result" }
    Write-Output "ok   $what"
  } catch {
    $script:failures++
    Write-Output "FAIL $what`: $($_.Exception.Message)"
  }
}
function Refused([string]$what, [scriptblock]$call, [string]$message) {
  $problem = try { $null = & $call; 'it was accepted' } catch {
    if ($_.Exception.Message -cne $message) { "it was refused with: $($_.Exception.Message)" }
    elseif ($_.Exception.Message.Contains('GEZDGNBV')) { 'its message holds the secret' }
  }
  if ($null -eq $problem) { Write-Output "ok   $what" } else { $script:failures++; Write-Output "FAIL $what`: $problem" }
}

# RFC 6238, Appendix B: the keys are the ASCII text "12345678901234567890"
# repeated to the hash's length, and the codes are of 8 digits.
$ascii = [System.Text.Encoding]::ASCII
$keys = @{
  SHA1 = $ascii.GetBytes('12345678901234567890')
  SHA256 = $ascii.GetBytes('12345678901234567890123456789012')
  SHA512 = $ascii.GetBytes('1234567890123456789012345678901234567890123456789012345678901234')
}
$vectors = @(
  @(59, '94287082', '46119246', '90693936'),
  @(1111111109, '07081804', '68084774', '25091201'),
  @(1111111111, '14050471', '67062674', '99943326'),
  @(1234567890, '89005924', '91819424', '93441116'),
  @(2000000000, '69279037', '90698825', '38618901'),
  @(20000000000, '65353130', '77737706', '47863826')
)
foreach ($vector in $vectors) {
  $time = [long]$vector[0]
  foreach ($pair in @(@('SHA1', 1), @('SHA256', 2), @('SHA512', 3))) {
    $algorithm = $pair[0]; $expected = $vector[$pair[1]]
    Check "RFC 6238, $algorithm at $time" { (Get-OneTimeCode -Key $keys[$algorithm] -Algorithm $algorithm -Digits 8 -Period 30 -UnixSeconds $time) -ceq $expected }
  }
}
Check 'six digits are the last six of the eight, as RFC 4226 truncates' {
  (Get-OneTimeCode -Key $keys.SHA256 -Algorithm SHA256 -Digits 6 -Period 30 -UnixSeconds 59) -ceq '119246'
}
Check 'a code keeps its leading zero' {
  (Get-OneTimeCode -Key $keys.SHA1 -Algorithm SHA1 -Digits 8 -Period 30 -UnixSeconds 1111111109) -ceq '07081804'
}
Check 'the seconds left in a period' { (Get-SecondsLeft -Period 30 -UnixSeconds 59) -eq 1 -and (Get-SecondsLeft -Period 30 -UnixSeconds 60) -eq 30 }

# Base32 as RFC 4648 writes it, with the RFC 6238 SHA-1 key among it.
$base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
Check 'Base32 of the RFC 6238 SHA-1 key' { $ascii.GetString((ConvertFrom-Base32 $base32)) -ceq '12345678901234567890' }
Check 'Base32 in lower case' { $ascii.GetString((ConvertFrom-Base32 'mzxw6ytbojtg633cmfza')) -ceq 'foobarfoobar' }
Check 'Base32 with its trailing padding' { $ascii.GetString((ConvertFrom-Base32 'MZXW6YTBOJTG633CMFZA====')) -ceq 'foobarfoobar' }
Refused 'Base32 with a character outside its alphabet' { ConvertFrom-Base32 'GEZDGNBVGY3TQOJ1GEZDGNBV' } 'the one-time-code secret is not Base32'
Refused 'Base32 with padding inside it' { ConvertFrom-Base32 'GEZDGNBV=GY3TQOJQGEZDGNBV' } 'the one-time-code secret is not Base32'
Refused 'a key under 80 bits' { ConvertFrom-Base32 'GEZDGNBVGY3TQOI=' } 'the one-time-code secret is shorter than 80 bits'
Refused 'a key cut by one symbol, to a length Base32 never has' { ConvertFrom-Base32 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZ' } 'the one-time-code secret is not Base32'
Refused 'padding that does not complete the last group' { ConvertFrom-Base32 'MZXW6YTBOJTG633CMFZA===' } 'the one-time-code secret is not Base32'
Refused 'bits left over that are not zero' { ConvertFrom-Base32 'MZXW6YTBOJTG633CMFZB' } 'the one-time-code secret is not Base32'

$good = "otpauth://totp/Certum:someone%40example.com?secret=$base32&issuer=Certum&algorithm=SHA256&digits=6&period=30"
Check 'a whole link' {
  $read = Read-OneTimeLink $good
  $read.Algorithm -ceq 'SHA256' -and $read.Digits -eq 6 -and $read.Period -eq 30 -and $ascii.GetString($read.Key) -ceq '12345678901234567890'
}
Check 'a link whose parameters come in another order, with one more' {
  $read = Read-OneTimeLink "otpauth://totp/Certum:someone?period=30&digits=8&image=x&algorithm=SHA1&issuer=Certum&secret=$base32"
  $read.Algorithm -ceq 'SHA1' -and $read.Digits -eq 8
}
Refused 'a bare Base32 secret' { Read-OneTimeLink $base32 } 'the one-time-code secret is not an otpauth://totp/ link'
Refused 'a counter-based link' { Read-OneTimeLink $good.Replace('otpauth://totp/', 'otpauth://hotp/') } 'the one-time-code secret is not an otpauth://totp/ link'
Refused 'a link with no parameters' { Read-OneTimeLink 'otpauth://totp/Certum:someone' } 'the one-time-code link has no parameters'
foreach ($name in 'secret', 'algorithm', 'digits', 'period', 'issuer') {
  $without = ($good.Split('?')[0]) + '?' + (($good.Split('?')[1].Split('&') | Where-Object { -not $_.StartsWith("$name=") }) -join '&')
  Refused "a link without $name" { Read-OneTimeLink $without } "the one-time-code link has no $name"
}
Refused 'a link that gives a parameter twice' { Read-OneTimeLink "$good&digits=6" } 'the one-time-code link gives digits twice'
# The name of a parameter the reader does not take is part of the secret
# link, so its refusal names it only as "a parameter".
Refused 'a link that gives another parameter twice, without naming it' { Read-OneTimeLink "$good&MARKERPART=1&MARKERPART=2" } 'the one-time-code link gives a parameter twice'
Refused 'a link of another issuer' { Read-OneTimeLink $good.Replace('issuer=Certum', 'issuer=Other') } 'the one-time-code link is not one of Certum'
Refused 'a link with MD5' { Read-OneTimeLink $good.Replace('SHA256', 'MD5') } 'the one-time-code link names an algorithm other than SHA1, SHA256 or SHA512'
Refused 'a link with 7 digits' { Read-OneTimeLink $good.Replace('digits=6', 'digits=7') } 'the one-time-code link gives digits other than 6 or 8'
Refused 'a link with a period of 60' { Read-OneTimeLink $good.Replace('period=30', 'period=60') } 'the one-time-code link gives a period other than 30'
Refused 'a link whose secret is not Base32' { Read-OneTimeLink $good.Replace($base32, 'GEZDGNBV1Y3TQOJQ') } 'the one-time-code secret is not Base32'

if ($failures -gt 0) { Write-Output "$failures failed"; exit 1 }
Write-Output 'every case passed'
