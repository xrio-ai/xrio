# SPDX-License-Identifier: AGPL-3.0-only
# Generated cases for the signing scripts' parsers: Base32 and the
# one-time-code link (OneTimeCode.psm1), and the key=value records, the list
# of signed files and the manifest (Signing.psm1). Each property runs on many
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

Remove-Item -LiteralPath $folder -Recurse
if ($failures -gt 0) { Write-Output "$failures failed, seed $seed"; exit 1 }
Write-Output 'every property held'
