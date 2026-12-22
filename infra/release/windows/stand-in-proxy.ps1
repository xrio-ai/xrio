# SPDX-License-Identifier: AGPL-3.0-only
# A stand-in for the network between the runner and the signing vendor, for
# test-install-retry.ps1: an HTTP proxy on 127.0.0.1, which curl reaches
# through HTTPS_PROXY, that takes a CONNECT to files.certum.eu:443 alone and
# treats each connection as the next word of Plan says:
#   hold   reads the CONNECT and never answers it, as a connection that is
#          never made
#   stall  opens the tunnel to the vendor and passes the first 4 MiB the
#          vendor sends, of TLS with its handshake, then nothing more, as a
#          transfer that stops
#   pass   opens the tunnel and passes everything, both ways
# A connection past the plan, or a CONNECT to any other address, is answered
# 403 and closed. The tunnel carries curl's TLS as it is, so curl checks the
# vendor's certificate itself. It writes its port to Record\port once it
# listens, and to Record\log a line for each connection, "<n> <word>
# <request line>", and one when a stalled transfer stops, "<n> stalled after
# <bytes> bytes"; then it runs until it is stopped.
#
# Usage: stand-in-proxy.ps1 -Record <folder> -Plan <word>,<word>,...
param([Parameter(Mandatory)][string]$Record, [Parameter(Mandatory)][string]$Plan)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

$words = $Plan.Split(',')
$target = 'files.certum.eu'
$stallAfter = 4MB
$log = Join-Path $Record 'log'

function Write-Log([string]$line) { [System.IO.File]::AppendAllText($log, "$line`n") }

function Send([System.IO.Stream]$stream, [string]$text) {
  $bytes = [System.Text.Encoding]::ASCII.GetBytes($text)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

# The request's head, up to its blank line, read byte by byte so that
# nothing of the TLS that follows it is taken.
function Read-Head([System.IO.Stream]$stream) {
  $bytes = [System.Collections.Generic.List[byte]]::new()
  while ($bytes.Count -lt 8192) {
    $read = $stream.ReadByte()
    if ($read -lt 0) { break }
    $bytes.Add([byte]$read)
    $count = $bytes.Count
    if ($count -ge 4 -and $bytes[$count - 4] -eq 13 -and $bytes[$count - 3] -eq 10 -and $bytes[$count - 2] -eq 13 -and $bytes[$count - 1] -eq 10) { break }
  }
  [System.Text.Encoding]::ASCII.GetString($bytes.ToArray())
}

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
[System.IO.File]::WriteAllText($log, '')
# Written whole, then moved into place, so that a reader never sees part of it.
[System.IO.File]::WriteAllText((Join-Path $Record 'port.part'), [string]$listener.LocalEndpoint.Port)
Move-Item -LiteralPath (Join-Path $Record 'port.part') -Destination (Join-Path $Record 'port')

# Every connection, kept until the proxy is stopped, so that a held or a
# stalled one stays open and curl alone decides when it has failed.
$kept = [System.Collections.Generic.List[object]]::new()
$n = 0
while ($true) {
  $client = $listener.AcceptTcpClient()
  $kept.Add($client)
  $n++
  try {
    $stream = $client.GetStream()
    $stream.ReadTimeout = 10000
    $first = (Read-Head $stream).Split("`r")[0]
    $word = if ($n -le $words.Count) { $words[$n - 1] } else { 'refuse' }
    if ($first -cne "CONNECT ${target}:443 HTTP/1.1") { $word = 'refuse' }
    Write-Log "$n $word $first"
    if ($word -ceq 'refuse') {
      Send $stream "HTTP/1.1 403 Forbidden`r`nContent-Length: 0`r`nConnection: close`r`n`r`n"
      $client.Close()
      continue
    }
    if ($word -ceq 'hold') { continue }
    $vendor = [System.Net.Sockets.TcpClient]::new($target, 443)
    $kept.Add($vendor)
    $upstream = $vendor.GetStream()
    Send $stream "HTTP/1.1 200 Connection established`r`n`r`n"
    $stream.ReadTimeout = [System.Threading.Timeout]::Infinite
    $null = $stream.CopyToAsync($upstream)
    if ($word -ceq 'pass') {
      $null = $upstream.CopyToAsync($stream)
      continue
    }
    $buffer = [byte[]]::new(65536)
    $passed = 0
    while ($passed -lt $stallAfter) {
      $read = $upstream.Read($buffer, 0, [Math]::Min($buffer.Length, $stallAfter - $passed))
      if ($read -le 0) { break }
      $stream.Write($buffer, 0, $read)
      $passed += $read
    }
    $stream.Flush()
    Write-Log "$n stalled after $passed bytes"
  } catch {
    Write-Log "$n failed: $($_.Exception.Message)"
  }
}
