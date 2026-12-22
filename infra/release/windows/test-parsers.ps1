# SPDX-License-Identifier: AGPL-3.0-only
# Generated cases for the signing scripts' parsers: Base32 and the
# one-time-code link (OneTimeCode.psm1), and the key=value records, the list
# of signed files, the manifest, the line SHA256SUMS gives a file and the PE
# header (Signing.psm1). Each property runs on many
# inputs made from a seeded generator, which the test prints, so that a
# failure is run again with XRIO_TEST_SEED set to it; test-one-time-code.ps1
# keeps the standard's own values beside these. Run by windows-signing-test.yml;
# exits 1 on any failure.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
Import-Module (Join-Path $PSScriptRoot 'OneTimeCode.psm1')
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1')

$seed = if ($env:XRIO_TEST_SEED) { [int]$env:XRIO_TEST_SEED } else { [Environment]::TickCount -band 0x7FFFFFFF }
Write-Output "seed $seed"
$random = New-Object System.Random $seed
$runs = 200
$failures = 0
$folder = Join-Path ([System.IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $folder

# Runs Body on Runs generated inputs; Body returns $null when the property
# holds and what went wrong when not. The first failure is shown, with its
# input.
function Property([string]$what, [scriptblock]$generate, [scriptblock]$body) {
  for ($run = 1; $run -le $runs; $run++) {
    $case = & $generate
    $problem = try { & $body $case } catch { "it threw: $($_.Exception.Message)" }
    if ($null -ne $problem) { $script:failures++; Write-Output "FAIL $what, run $run`: $problem; input: $($case | ConvertTo-Json -Compress -Depth 4)"; return }
  }
  Write-Output "ok   $what ($runs runs)"
}
function Refusal([scriptblock]$call, [string]$message) {
  try { $null = & $call; 'it was accepted' } catch { if (-not $_.Exception.Message.Contains($message)) { "it was refused with: $($_.Exception.Message)" } }
}

$alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function New-Bytes([int]$least, [int]$most) { $bytes = New-Object byte[] ($random.Next($least, $most + 1)); $random.NextBytes($bytes); , $bytes }
# RFC 4648's Base32, written here apart from the module's reader, with its padding.
function ConvertTo-Base32([byte[]]$bytes) {
  $text = New-Object System.Text.StringBuilder
  $buffer = 0; $bits = 0
  foreach ($byte in $bytes) {
    $buffer = (($buffer -shl 8) -bor $byte) -band 0xFFFF; $bits += 8
    while ($bits -ge 5) { $bits -= 5; $null = $text.Append($alphabet[($buffer -shr $bits) -band 31]) }
  }
  if ($bits -gt 0) { $null = $text.Append($alphabet[($buffer -shl (5 - $bits)) -band 31]) }
  while ($text.Length % 8 -ne 0) { $null = $text.Append('=') }
  $text.ToString()
}
function Same([byte[]]$a, [byte[]]$b) { $a.Length -eq $b.Length -and [System.Linq.Enumerable]::SequenceEqual($a, $b) }

Property 'Base32 reads back what was written, padded or not, in either case' { , (New-Bytes 10 64) } {
  param($bytes)
  $text = ConvertTo-Base32 $bytes
  foreach ($form in $text, $text.TrimEnd('='), $text.ToLowerInvariant()) {
    if (-not (Same (ConvertFrom-Base32 $form) $bytes)) { return "it read $form otherwise" }
  }
}
Property 'Base32 with a symbol outside its alphabet is refused' { , (New-Bytes 10 64) } {
  param($bytes)
  $text = (ConvertTo-Base32 $bytes).TrimEnd('=')
  $at = $random.Next(0, $text.Length)
  $bad = '0189!-_ /+'[$random.Next(0, 10)]
  Refusal { ConvertFrom-Base32 ($text.Substring(0, $at) + $bad + $text.Substring($at + 1)) } 'is not Base32'
}
Property 'Base32 cut to a length it never has, or with its padding wrong, is refused' { , (New-Bytes 10 64) } {
  param($bytes)
  $text = (ConvertTo-Base32 $bytes).TrimEnd('=')
  # Cut to the nearest shorter length that leaves 1, 3 or 6 symbols in the last group.
  $cut = $text.Length - 1
  while (($cut % 8) -notin 1, 3, 6) { $cut-- }
  $problem = Refusal { ConvertFrom-Base32 $text.Substring(0, $cut) } 'is not Base32'
  if ($null -ne $problem) { return "cut to $cut`: $problem" }
  $tail = $text.Length % 8
  if ($tail -ne 0) {
    $wrong = ((8 - $tail) % 8) + $random.Next(1, 3)
    Refusal { ConvertFrom-Base32 ($text + ('=' * $wrong)) } 'is not Base32'
  }
}

$base = @{ secret = ''; issuer = 'Certum'; algorithm = 'SHA256'; digits = '6'; period = '30' }
function New-Link($parts, [string[]]$extra) {
  $pairs = @($parts.Keys | ForEach-Object { "$_=$([Uri]::EscapeDataString($parts[$_]))" }) + $extra
  $shuffled = $pairs | Sort-Object { $random.Next() }
  "otpauth://totp/Certum:someone%40example.invalid?$($shuffled -join '&')"
}
Property 'a link reads the same in any order of its parameters, with others beside them' {
  $parts = $base.Clone()
  $parts.secret = ConvertTo-Base32 (New-Bytes 10 64)
  $parts.algorithm = @('SHA1', 'SHA256', 'SHA512')[$random.Next(0, 3)]
  $parts.digits = @('6', '8')[$random.Next(0, 2)]
  @{ parts = $parts; extra = @(1..$random.Next(0, 3) | ForEach-Object { "x$_=$($random.Next())" }) }
} {
  param($case)
  $read = Read-OneTimeLink (New-Link $case.parts $case.extra)
  if (-not (Same $read.Key (ConvertFrom-Base32 $case.parts.secret))) { 'its key differs' }
  elseif ($read.Algorithm -cne $case.parts.algorithm -or $read.Digits -ne [int]$case.parts.digits -or $read.Period -ne 30) { 'its parameters differ' }
}
Property 'a link without one of its parameters, or with one twice, is refused and names it' {
  $parts = $base.Clone(); $parts.secret = ConvertTo-Base32 (New-Bytes 10 32)
  @{ parts = $parts; name = @('secret', 'issuer', 'algorithm', 'digits', 'period')[$random.Next(0, 5)]; twice = $random.Next(0, 2) -eq 1 }
} {
  param($case)
  $parts = $case.parts.Clone()
  if ($case.twice) { Refusal { Read-OneTimeLink (New-Link $parts @("$($case.name)=$($parts[$case.name])")) } "gives $($case.name) twice" }
  else { $parts.Remove($case.name); Refusal { Read-OneTimeLink (New-Link $parts @()) } "has no $($case.name)" }
}

function New-Name([string]$characters, [int]$least, [int]$most) { -join (1..$random.Next($least, $most + 1) | ForEach-Object { $characters[$random.Next(0, $characters.Length)] }) }
$nameCharacters = 'abcdefghijklmnopqrstuvwxyz0123456789_-'
Property 'a record reads back its keys and values, around comments and blank lines' {
  $record = @{}
  foreach ($index in 1..$random.Next(1, 8)) { $record["k$index$(New-Name $nameCharacters 0 6)"] = New-Name 'abc=xyz ,.:/0123' 1 20 }
  $record
} {
  param($record)
  $lines = @('# a comment', '') + @($record.Keys | ForEach-Object { "$_=$($record[$_])"; if ($random.Next(0, 3) -eq 0) { '# between' } })
  $path = Join-Path $folder 'record.txt'
  [System.IO.File]::WriteAllLines($path, [string[]]$lines)
  $read = Read-Record $path ([string[]]$record.Keys)
  foreach ($key in $record.Keys) { if ($read[$key] -cne $record[$key]) { return "$key read as $($read[$key])" } }
  if ($read.Count -ne $record.Count) { return 'it read another key' }
  [System.IO.File]::WriteAllLines($path, [string[]]($lines + @(@($record.Keys)[0] + '=again')))
  $problem = Refusal { Read-Record $path @() } 'is given twice'
  if ($null -ne $problem) { return "a key twice: $problem" }
  [System.IO.File]::WriteAllLines($path, [string[]]($lines + @('no equals sign')))
  Refusal { Read-Record $path @() } 'is not key=value'
}
Property 'the list of signed files reads back its names, and refuses a name twice or not a plain file name' {
  # The comma keeps a list of one name a list.
  , @(1..$random.Next(1, 15) | ForEach-Object { "$(New-Name $nameCharacters 1 12)$_$(@('.exe', '.dll')[$random.Next(0, 2)])" })
} {
  param($names)
  $path = Join-Path $folder 'list.txt'
  [System.IO.File]::WriteAllLines($path, [string[]](@('# a comment', '') + $names))
  $read = @(Read-SignedFiles $path)
  if (($read -join '|') -cne ($names -join '|')) { return 'it read other names' }
  [System.IO.File]::WriteAllLines($path, [string[]]($names + @($names[$random.Next(0, $names.Count)])))
  $problem = Refusal { Read-SignedFiles $path } 'is given twice'
  if ($null -ne $problem) { return "a name twice: $problem" }
  $bad = @('sub/file.dll', '..\file.exe', 'file.txt', 'C:file.dll', 'file .exe')[$random.Next(0, 5)]
  [System.IO.File]::WriteAllLines($path, [string[]]($names + @($bad)))
  Refusal { Read-SignedFiles $path } 'is not the name of an executable or library'
}
Property 'a manifest reads back each name with its SHA-256, and refuses a line of another form or a name twice' {
  $manifest = @{}
  foreach ($index in 1..$random.Next(1, 15)) { $manifest["$(New-Name $nameCharacters 1 12)$index.dll"] = -join ((New-Bytes 32 32) | ForEach-Object { $_.ToString('x2') }) }
  $manifest
} {
  param($manifest)
  $lines = @($manifest.Keys | ForEach-Object { "$($manifest[$_])  $_" })
  $path = Join-Path $folder 'manifest.txt'
  [System.IO.File]::WriteAllLines($path, [string[]]$lines)
  $read = Read-Manifest $path
  foreach ($name in $manifest.Keys) { if ($read[$name] -cne $manifest[$name]) { return "$name read as $($read[$name])" } }
  if ($read.Count -ne $manifest.Count) { return 'it read another name' }
  [System.IO.File]::WriteAllLines($path, [string[]]($lines + @($lines[$random.Next(0, $lines.Count)])))
  $problem = Refusal { Read-Manifest $path } 'is given twice'
  if ($null -ne $problem) { return "a name twice: $problem" }
  $line = $lines[0]
  $bad = @($line.ToUpperInvariant(), $line.Replace('  ', ' '), $line.Substring(1), "$line extra", "$($line.Substring(0, 64))  ")[$random.Next(0, 5)]
  [System.IO.File]::WriteAllLines($path, [string[]]($lines + @($bad)))
  Refusal { Read-Manifest $path } 'is not "<SHA-256>  <name>"'
}

$hexCharacters = '0123456789abcdef'
# A SHA256SUMS of Others' rows and Times rows for Name, in a random order,
# each row in one of the two forms sha256sum writes. Gives its rows and the
# SHA-256 of Name's first row.
function New-Sums([string]$name, [int]$times) {
  $rows = New-Object System.Collections.ArrayList
  # Counted loops: a range such as 1..0 counts down, and runs twice.
  $others = $random.Next(0, 12)
  for ($index = 1; $index -le $others; $index++) { $null = $rows.Add(@{ hex = New-Name $hexCharacters 64 64; name = "$(New-Name $nameCharacters 1 12)$index.tar.xz" }) }
  $hex = New-Name $hexCharacters 64 64
  for ($time = 1; $time -le $times; $time++) { $null = $rows.Insert($random.Next(0, $rows.Count + 1), @{ hex = $hex; name = $name }) }
  $lines = @($rows | ForEach-Object { "$($_.hex) $(@(' ', '*')[$random.Next(0, 2)])$($_.name)" })
  @{ lines = $lines; hex = $hex }
}
$sumsName = 'xrio-browser-1.2.3.4-win32-x64.tar.xz'
Property 'SHA256SUMS gives the SHA-256 of a file it names once, among other rows of either form' { New-Sums $sumsName 1 } {
  param($case)
  $path = Join-Path $folder 'SHA256SUMS'
  [System.IO.File]::WriteAllLines($path, [string[]]$case.lines)
  $read = Read-SumsLine $path $sumsName
  if ($read -cne $case.hex) { "it read $read" }
}
Property 'SHA256SUMS that names a file other than once is refused, with how many times' {
  $times = @(0, 2, 3)[$random.Next(0, 3)]
  @{ times = $times; sums = New-Sums $sumsName $times }
} {
  param($case)
  $path = Join-Path $folder 'SHA256SUMS'
  [System.IO.File]::WriteAllLines($path, [string[]]$case.sums.lines)
  Refusal { Read-SumsLine $path $sumsName } "names $sumsName $($case.times) times, not once"
}
Property 'SHA256SUMS with one row of another form is refused, whichever row it is' {
  $sums = New-Sums $sumsName 1
  @{ lines = $sums.lines; at = $random.Next(0, $sums.lines.Count); how = $random.Next(0, 9) }
} {
  param($case)
  $lines = [string[]]$case.lines.Clone()
  $row = $lines[$case.at]
  $hex = $row.Substring(0, 64); $rest = $row.Substring(64)
  $lines[$case.at] = switch ($case.how) {
    0 { ('a' + $hex.Substring(1)).ToUpperInvariant() + $rest }
    1 { $hex.Substring(1) + $rest }
    2 { $hex + 'a' + $rest }
    3 { $hex + "`t" + $rest.Substring(2) }
    4 { "$row " }
    5 { " $row" }
    6 { $hex + ' ' + $rest }
    7 { "$hex$rest x" }
    8 { '' }
  }
  $path = Join-Path $folder 'SHA256SUMS'
  [System.IO.File]::WriteAllLines($path, $lines)
  Refusal { Read-SumsLine $path $sumsName } 'a line is not as sha256sum writes it'
}

# Whether Bytes are a PE file's, as browser/tools/pack.py's certificate_entry()
# tells one, written here apart from the module's reader: 64 bytes or more,
# "MZ" first, and "PE\0\0" at the offset 0x3C gives, with 26 bytes there.
function Test-PeOracle([byte[]]$bytes) {
  if ($bytes.Length -lt 64 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { return $false }
  $at = [int64]$bytes[0x3C] + 256 * ([int64]$bytes[0x3D] + 256 * ([int64]$bytes[0x3E] + 256 * [int64]$bytes[0x3F]))
  if ($at + 26 -gt $bytes.Length) { return $false }
  $bytes[$at] -eq 0x50 -and $bytes[$at + 1] -eq 0x45 -and $bytes[$at + 2] -eq 0 -and $bytes[$at + 3] -eq 0
}
$peSeen = @{ $true = 0; $false = 0 }
Property 'a file is PE as pack.py tells one, whatever its length, its header offset, and where it is cut' {
  $bytes = New-Bytes 0 400
  if ($bytes.Length -ge 2 -and $random.Next(0, 5) -ne 0) { $bytes[0] = 0x4D; $bytes[1] = 0x5A }
  if ($bytes.Length -ge 64) {
    $pick = $random.Next(0, 20)
    $at = if ($pick -lt 14) { [int64]$random.Next(64, $bytes.Length + 1) } elseif ($pick -lt 17) { [int64]$random.Next(0, 64) } else { [int64]4294967040 + $random.Next(0, 256) }
    [BitConverter]::GetBytes([uint32]$at).CopyTo($bytes, 0x3C)
    if ($random.Next(0, 5) -ne 0) {
      $signature = [byte[]](0x50, 0x45, 0, 0)
      for ($index = 0; $index -lt 4 -and $at + $index -lt $bytes.Length; $index++) { $bytes[$at + $index] = $signature[$index] }
    }
  }
  , $bytes
} {
  param($bytes)
  $path = Join-Path $folder 'file.bin'
  [System.IO.File]::WriteAllBytes($path, $bytes)
  $expected = Test-PeOracle $bytes
  $script:peSeen[$expected]++
  $read = Test-PortableExecutable $path
  if ($read -ne $expected) { "it read $read, not $expected, of $($bytes.Length) bytes" }
}
if ($peSeen[$true] -eq 0 -or $peSeen[$false] -eq 0) { $failures++; Write-Output "FAIL the PE cases were all $($peSeen[$true] -gt 0): none of the other kind was made" }

Remove-Item -LiteralPath $folder -Recurse
if ($failures -gt 0) { Write-Output "$failures failed, seed $seed"; exit 1 }
Write-Output 'every property held'
