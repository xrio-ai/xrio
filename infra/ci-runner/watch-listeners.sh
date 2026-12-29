#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# The listener watch of a command run on a Linux machine's own network, as
# stage-browser.sh runs the native tests on the build server: what the command
# starts must not be reachable from outside the machine, so its sockets bind
# loopback, and this lists every TCP listener and every UDP socket, connected
# ones included, before, during and after it, so that one bound to another
# address is seen even when it lives for less than the command.
#
#   watch-listeners.sh <record> <command> [<argument>...]
#
# It takes one listing as the baseline, then starts the command in a session
# of its own, takes a listing at once and then each second while the command
# runs, and one after it. A socket off loopback that the baseline lacks is the
# command's when the listing names no process for it, or when one of its
# processes descends from the command or is in the command's session or
# process group, which a child that leaves its parent keeps: the watch then
# ends every process of the command's by that reading, with TERM, then KILL
# after 10 s, and fails. What the command leaves running is watched for up to
# 10 s after it ends, and then ended the same way. Each process found so is
# followed, by its ID and start time, until it has ended, whatever its parent
# becomes meanwhile, and one that outlives KILL fails the watch; one that has
# ended but that its parent has not yet reaped, a zombie, has ended. Any other new
# socket off loopback is another process's, as a host shared with other work
# has, and is written down without stopping anything. Each new socket counts
# from the first listing that holds it.
#
# The record holds every listing whole, under a line naming it and its time;
# a line for each new socket off loopback, starting "the command's socket off
# loopback," or "another process's socket off loopback,", with the listing's
# line, which names its processes; a line starting "the watch failed:" if a
# listing could not be taken or written; and, last, once every listing was
# taken, a line starting "watched:" with the counts. Only a watch that wrote
# that line has run whole.
#
# It exits with the command's status when no socket of the command's was
# seen and every listing was taken, 3 when a socket of the command's was
# seen, and 125 when the watch failed, or when the record cannot be written;
# the command does not start before the baseline is taken.
#
# The listing is ss's, through sudo where it asks no password and root can
# read this user's open files, so that every socket's process is named
# whoever owns it; without sudo, a socket of another user's process reads
# as unnamed, and so as the command's. When the process a listing names has
# ended before the watch reads it, the socket is the command's too: the watch
# does not guess in its own favor.
#
# Off loopback is any address but 127.0.0.0/8, ::1 and ::ffff:127.0.0.0/104,
# Tailscale's own sockets set aside, which it opens anew when it rebinds: the
# same reading as the development tools' watches.
set -uo pipefail
set +m

readonly usage="usage: watch-listeners.sh <record> <command> [<argument>...]"
if (($# < 2)); then
  echo "$usage" >&2
  exit 2
fi
record=$1
shift

stamp() { date -u +%FT%T.%3NZ; }
failed=0
fail() {
  failed=1
  echo "watch-listeners.sh: $1" >&2
  printf 'the watch failed: %s\n' "$1" >>"$record" 2>/dev/null
  return 1
}
: >"$record" || {
  echo "watch-listeners.sh: $record cannot be written" >&2
  exit 125
}

# Resolved once, so that sudo runs the ss the caller's PATH names.
ss_path=$(command -v ss) || {
  fail "no ss to list the sockets with"
  exit 125
}
# Through sudo only where root can read another user's open files, which is
# how ss names a socket's process: in a container root may lack the
# capability, and its ss would name no process of this user's.
if sudo -n readlink "/proc/$$/fd/2" >/dev/null 2>&1; then lister=(sudo -n "$ss_path"); else lister=("$ss_path"); fi
# Bounded, so that a listing that hangs fails the watch instead of leaving it
# blind.
# Every TCP and UDP socket: the reading below keeps TCP's listeners alone, and
# every UDP socket, a connected one too, since it is bound where it is.
listing() { timeout -k 5 10 "${lister[@]}" -Htuanpe; }

# A listing's sockets off loopback, one a line: protocol, local address and
# inode, which tells a socket from another at the same address; the unit
# separator; the process IDs the listing names for it, none or more; the unit
# separator; the listing's line. The separator is not whitespace, so that an
# empty field is read as one. A blank line, as an empty listing gives, is no
# socket.
off_loopback() {
  awk 'NF == 0 { next }
  $1 == "tcp" && $2 != "LISTEN" { next }
  {
    a = $5; gsub(/%[^]:]+/, "", a)
    inode = ""; for (i = 7; i <= NF; i++) if ($i ~ /^ino:/) inode = $i
    if (a ~ /^(127\.[0-9.]+|\[::1\]|\[::ffff:127\.[0-9.]+\]):[0-9]+$/) next
    if ($0 ~ /"tailscaled"/) next
    pids = ""; rest = $0
    while (match(rest, /pid=[0-9]+/)) {
      pids = pids " " substr(rest, RSTART + 4, RLENGTH - 4)
      rest = substr(rest, RSTART + RLENGTH)
    }
    print $1 " " a " " inode "\037" pids "\037" $0
  }'
}

command_pid=''
# Sets state, parent, group, session and start, its start time in clock
# ticks since boot, to those of the process $1; fails once it is gone. The name in the
# stat line may hold spaces and parentheses, so the fields are read after its
# last parenthesis.
read_stat() {
  local stat fields
  { stat=$(<"/proc/$1/stat"); } 2>/dev/null || return 1
  stat=${stat##*) }
  read -r -a fields <<<"$stat"
  state=${fields[0]} parent=${fields[1]} group=${fields[2]} session=${fields[3]} start=${fields[19]}
}
# Whether the process $1 is the command's, in its session or group or below
# it: 0 when it is, 1 when it is not, 2 when it ended before it could be read.
relation() {
  local state parent group session start
  read_stat "$1" || return 2
  ((session == command_pid || group == command_pid)) && return 0
  while ((parent > 1)); do
    ((parent == command_pid)) && return 0
    read_stat "$parent" || return 1
  done
  return 1
}
# Whether a socket's process $1 counts as the command's: it is, or it ended
# before the watch could tell.
the_commands() {
  relation "$1"
  (($? != 1))
}

baseline='' found=0 others=0 samples=0
declare -A seen=()
# Takes one listing, labeled $1, writes it to the record, and, past the
# baseline, a line for each new socket off loopback. Fails on a listing or a
# write that fails.
sample() {
  local label=$1 now listed parsed key pids line pid ours
  now=$(stamp)
  if ! listed=$(listing); then
    fail "the listing $label could not be taken"
    return
  fi
  printf '== %s %s\n%s\n' "$label" "$now" "$listed" >>"$record" || {
    fail "the listing $label could not be written"
    return
  }
  if ! parsed=$(off_loopback <<<"$listed"); then
    fail "the listing $label could not be read"
    return
  fi
  samples=$((samples + 1))
  if [[ $label == before ]]; then
    baseline=$(cut -d $'\037' -f1 <<<"$parsed")
    return 0
  fi
  while IFS=$'\037' read -r key pids line; do
    [[ -n $key && -z ${seen[$key]:-} ]] || continue
    grep -qxF -- "$key" <<<"$baseline" && continue
    seen[$key]=1
    ours=false
    if [[ -z ${pids// /} ]]; then ours=true; fi
    for pid in $pids; do
      if the_commands "$pid"; then
        ours=true
        follow "$pid"
      fi
    done
    if $ours; then
      found=$((found + 1))
      printf "the command's socket off loopback, %s %s: %s\n" "$label" "$now" "$line" >>"$record"
      printf "watch-listeners.sh: the command's socket off loopback, %s: %s\n" "$label" "$line" >&2
    else
      others=$((others + 1))
      printf "another process's socket off loopback, %s %s: %s\n" "$label" "$now" "$line" >>"$record"
    fi || {
      fail "the socket $key could not be written"
      return
    }
  done <<<"$parsed"
  return 0
}

# The command's processes, by the same reading as its sockets': those in its
# session or group, which a child that leaves its parent keeps, and those
# below it, which a child that starts a session of its own keeps while its
# parent lives. Each as its ID, a colon and its start time; a zombie, which
# has ended, is none.
members() {
  local stat pid state parent group session start
  for stat in /proc/[0-9]*/stat; do
    pid=${stat#/proc/}
    pid=${pid%/stat}
    if relation "$pid" && read_stat "$pid" && [[ $state != [ZX] ]]; then echo "$pid:$start"; fi
  done
}
# The command's processes found so far, kept until each has ended, so that
# one whose parent ends first is still ended: the owners of the command's
# sockets as they are seen, and the command's processes at each look below.
declare -A followed=()
# Follows the process $1 from now on, if it still runs.
follow() {
  local state parent group session start
  if read_stat "$1"; then followed[$1:$start]=1; fi
}
# Sets left to the IDs of the followed processes that still run, each the
# process found, by its start time, and not another given its ID since, nor
# a zombie, which has ended though its parent has not yet reaped it, having
# added the command's processes now running.
alive() {
  local member pid state parent group session start
  left=''
  for member in $(members); do followed[$member]=1; done
  for member in "${!followed[@]}"; do
    pid=${member%%:*}
    if read_stat "$pid" && [[ $state != [ZX] && $start == "${member#*:}" ]]; then left+="$pid "; else unset "followed[$member]"; fi
  done
}
# Ends the command's processes: TERM, then KILL after 10 s; fails the watch
# when one is still there 5 s after that.
end_session() {
  local left tries=0
  [[ -n $command_pid ]] || return 0
  alive
  [[ -n $left ]] || return 0
  # shellcheck disable=SC2086 # One process ID a word.
  kill -TERM $left 2>/dev/null
  while alive && [[ -n $left ]] && ((tries < 100)); do
    sleep 0.1
    tries=$((tries + 1))
  done
  [[ -n $left ]] || return 0
  # shellcheck disable=SC2086 # One process ID a word.
  kill -KILL $left 2>/dev/null
  tries=0
  while alive && [[ -n $left ]] && ((tries < 50)); do
    sleep 0.1
    tries=$((tries + 1))
  done
  [[ -z $left ]] || fail "the command's processes ${left% } did not end"
}
trap end_session EXIT
trap 'end_session; exit 143' TERM
trap 'end_session; exit 130' INT
trap 'end_session; exit 129' HUP

sample before || exit 125
# Not a process group's leader, as a job of a shell without job control is
# not, setsid makes the command the leader of a new session in place,
# without forking: the command's process ID is the session's.
setsid "$@" &
command_pid=$!
printf 'the command, process %s, started %s: %s\n' "$command_pid" "$(stamp)" "$*" >>"$record"
running() { [[ -n $(jobs -rp) ]]; }
# Once the command has ended, what it left running is watched
# for up to 10 s more, then ended below.
sample during
ended=''
while ((!failed && !found)); do
  if ! running; then
    [[ -n $(members) ]] || break
    ended=${ended:-$SECONDS}
    ((SECONDS - ended < 10)) || break
  fi
  sleep 1
  sample during
done
if ((failed || found)); then end_session; fi
wait "$command_pid"
status=$?
# Once more after the command, for what it left running.
((failed)) || sample after
end_session
command_pid=''
if ((failed)); then exit 125; fi
printf 'watched: %d listings, %d of the command'"'"'s sockets off loopback, %d of other processes'"'"'; the command exited %d\n' \
  "$samples" "$found" "$others" "$status" >>"$record" || exit 125
if ((found)); then exit 3; fi
exit "$status"
