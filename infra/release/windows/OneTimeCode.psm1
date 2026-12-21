# SPDX-License-Identifier: AGPL-3.0-only
# The signing account's one-time code, from the otpauth:// link its phone app
# was set up with, as RFC 6238 computes a time-based code. The link is a
# secret: nothing here prints, logs or returns it, and a refusal names the
# part that is wrong, never its value.

Set-StrictMode -Version 3.0

# The parts of an otpauth:// link the code needs: the key, the hash and how
# many digits, every how many seconds. A link that is not a time-based one,
# that lacks or repeats one of secret, algorithm, digits, period and issuer,
# or that gives one this script does not take, is refused, so that a link set
# wrong fails before the sign-in rather than as a wrong code at Certum.
function Read-OneTimeLink {
  param([Parameter(Mandatory)][AllowEmptyString()][string]$Link)
  $prefix = 'otpauth://totp/'
  if (-not $Link.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'the one-time-code secret is not an otpauth://totp/ link' }
  $query = $Link.IndexOf('?')
  if ($query -lt 0) { throw 'the one-time-code link has no parameters' }
  $parts = @{}
  foreach ($pair in $Link.Substring($query + 1).Split('&')) {
    $at = $pair.IndexOf('=')
    if ($at -lt 1) { throw 'the one-time-code link has a parameter that is not name=value' }
    $name = $pair.Substring(0, $at)
    if ($parts.ContainsKey($name)) { throw "the one-time-code link gives $name twice" }
    $parts[$name] = [Uri]::UnescapeDataString($pair.Substring($at + 1))
  }
  foreach ($name in 'secret', 'algorithm', 'digits', 'period', 'issuer') {
    if (-not $parts.ContainsKey($name) -or $parts[$name] -eq '') { throw "the one-time-code link has no $name" }
  }
  if ($parts.issuer -cne 'Certum') { throw 'the one-time-code link is not one of Certum' }
  if ($parts.algorithm -cnotin 'SHA1', 'SHA256', 'SHA512') { throw 'the one-time-code link names an algorithm other than SHA1, SHA256 or SHA512' }
  if ($parts.digits -cnotin '6', '8') { throw 'the one-time-code link gives digits other than 6 or 8' }
  if ($parts.period -cne '30') { throw 'the one-time-code link gives a period other than 30' }
  [pscustomobject]@{
    Key = ConvertFrom-Base32 $parts.secret
    Algorithm = $parts.algorithm
    Digits = [int]$parts.digits
    Period = 30
  }
}

# The bytes of an RFC 4648 Base32 text, upper or lower case, with or without
# its trailing = padding. Any other character, padding inside the text, or a
# key shorter than 80 bits, which no phone app's key is, is refused.
function ConvertFrom-Base32 {
  param([Parameter(Mandatory)][string]$Text)
  $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  $digits = $Text.TrimEnd('=').ToUpperInvariant()
  $bytes = New-Object System.Collections.Generic.List[byte]
  [int]$buffer = 0
  [int]$bits = 0
  foreach ($character in $digits.ToCharArray()) {
    $value = $alphabet.IndexOf($character)
    if ($value -lt 0) { throw 'the one-time-code secret is not Base32' }
    $buffer = (($buffer -shl 5) -bor $value) -band 0xFFFF
    $bits += 5
    if ($bits -ge 8) {
      $bits -= 8
      $bytes.Add([byte](($buffer -shr $bits) -band 0xFF))
    }
  }
  if ($bytes.Count -lt 10) { throw 'the one-time-code secret is shorter than 80 bits' }
  , $bytes.ToArray()
}

# The code RFC 6238 gives for Key at UnixSeconds: the HMAC of the count of
# periods since 1970, its dynamic truncation, and that many decimal digits.
function Get-OneTimeCode {
  param(
    [Parameter(Mandatory)][byte[]]$Key,
    [Parameter(Mandatory)][ValidateSet('SHA1', 'SHA256', 'SHA512')][string]$Algorithm,
    [Parameter(Mandatory)][ValidateSet(6, 8)][int]$Digits,
    [Parameter(Mandatory)][int]$Period,
    [Parameter(Mandatory)][long]$UnixSeconds
  )
  $counter = [BitConverter]::GetBytes([long][Math]::Floor($UnixSeconds / $Period))
  if ([BitConverter]::IsLittleEndian) { [Array]::Reverse($counter) }
  $hmac = switch ($Algorithm) {
    'SHA1' { New-Object System.Security.Cryptography.HMACSHA1 (, $Key) }
    'SHA256' { New-Object System.Security.Cryptography.HMACSHA256 (, $Key) }
    'SHA512' { New-Object System.Security.Cryptography.HMACSHA512 (, $Key) }
  }
  try { $hash = $hmac.ComputeHash($counter) } finally { $hmac.Dispose() }
  $offset = $hash[$hash.Length - 1] -band 0x0F
  $binary = (([long]($hash[$offset] -band 0x7F)) -shl 24) -bor (([long]$hash[$offset + 1]) -shl 16) -bor
    (([long]$hash[$offset + 2]) -shl 8) -bor ([long]$hash[$offset + 3])
  ($binary % [long][Math]::Pow(10, $Digits)).ToString().PadLeft($Digits, '0')
}

# The seconds left in the period that UnixSeconds falls in.
function Get-SecondsLeft {
  param([Parameter(Mandatory)][int]$Period, [Parameter(Mandatory)][long]$UnixSeconds)
  $Period - ($UnixSeconds % $Period)
}

Export-ModuleMember -Function Read-OneTimeLink, ConvertFrom-Base32, Get-OneTimeCode, Get-SecondsLeft
