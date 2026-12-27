#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests watch-listeners.sh with real sockets. Its commands bind the wildcard
# address and the watch signals the processes it started, so it runs only in
# a Docker container, as CI's runners are, where a socket is the container's
# own: never on a machine's own network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
if [[ ! -f /.dockerenv ]]; then
  echo 'The listener watch tests bind the wildcard address, so they run only inside a Docker container.' >&2
  exit 1
fi
work=$(mktemp -d)
other=''
cleanup() {
  if [[ -n $other ]]; then kill "$other" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# bind.py ADDRESS SECONDS [PID-FILE [DELAY]] waits DELAY seconds, binds a UDP
# socket at ADDRESS, writes its process ID to PID-FILE, and holds the socket.
cat >"$work/bind.py" <<'PY'
import os, pathlib, socket, sys, time
if len(sys.argv) > 4:
    time.sleep(float(sys.argv[4]))
held = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
held.bind((sys.argv[1], 0))
if len(sys.argv) > 3:
    pathlib.Path(sys.argv[3]).write_text(str(os.getpid()))
time.sleep(float(sys.argv[2]))
PY
bind=$work/bind.py
# watch NAME COMMAND... runs the watch with the record $work/NAME.txt, and
# sets status to its exit status.
watch() {
  local name=$1
  shift
  status=0
  bash "$here/watch-listeners.sh" "$work/$name.txt" "$@" >"$work/$name.log" 2>&1 || status=$?
}
fails() {
  echo "$1" >&2
  [[ ! -f $work/$2.txt ]] || cat "$work/$2.txt" >&2
  cat "$work/$2.log" >&2
  exit 1
}
# Whether the process whose ID the file $1 holds has ended.
ended() { [[ -s $1 ]] && ! kill -0 "$(<"$1")" 2>/dev/null; }

# A socket on the wildcard address: stopped at once, its line in the record.
SECONDS=0
watch wildcard python3 "$bind" 0.0.0.0 60 "$work/wildcard.pid"
((status == 3 && SECONDS < 15)) || fails "A socket off loopback was not stopped (status $status)" wildcard
grep -q "^the command's socket off loopback, during .*python3" "$work/wildcard.txt" ||
  fails "The record names no socket of the command's off loopback" wildcard
ended "$work/wildcard.pid" || fails "The command holding a socket off loopback was left running" wildcard
grep -q "^watched: .* 1 of the command's sockets off loopback" "$work/wildcard.txt" ||
  fails "The record does not count the command's socket" wildcard

# One on loopback alone: the command's own status, every listing kept.
watch loopback python3 "$bind" 127.0.0.1 2
((status == 0)) || fails "A socket on loopback failed the watch (status $status)" loopback
grep -q "^watched: .* 0 of the command's sockets off loopback" "$work/loopback.txt" ||
  fails "The watch of a socket on loopback did not end whole" loopback
! grep -q "^the command's socket" "$work/loopback.txt" || fails "A socket on loopback was taken for one off it" loopback

# A command shorter than a second: still a listing during it and one after;
# its status passed on.
watch short bash -c 'exit 7'
((status == 7)) || fails "The command's status was not passed on (status $status)" short
for label in before during after; do
  grep -q "^== $label " "$work/short.txt" || fails "A short command's watch took no listing $label" short
done

# A child that leaves its parent, which ends, and binds after: still the
# command's, by its session.
# shellcheck disable=SC2016 # The child shell expands its positional arguments.
watch orphan bash -c 'python3 "$1" 0.0.0.0 60 "$2" 1.5 & exit 0' _ "$bind" "$work/orphan.pid"
((status == 3)) || fails "A child that left its parent was not stopped (status $status)" orphan
grep -q "^the command's socket off loopback" "$work/orphan.txt" || fails "The record names no socket of the orphan's" orphan
ended "$work/orphan.pid" || fails "The orphan holding a socket off loopback was left running" orphan

# Another process's socket, which this test starts in a session of its own
# after the baseline: written down, and nothing stopped.
setsid python3 "$bind" 0.0.0.0 60 "$work/other.pid" 1.5 &
other=$!
watch other python3 "$bind" 127.0.0.1 4
((status == 0)) || fails "Another process's socket stopped the watch (status $status)" other
grep -q "^another process's socket off loopback, during .*pid=$other," "$work/other.txt" ||
  fails "Another process's socket was not written down" other
kill "$other"
wait "$other" || true
other=''

# Listings that fail: before the command, which then never starts, and during
# it, which stops it. The stand-in runs the real ss for the first $XRIO_SS_OK
# calls.
real_ss=$(command -v ss)
mkdir "$work/ss"
cat >"$work/ss/ss" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
[[ $XRIO_REAL_SS != "$0" ]] || { echo "stand-in ss: given itself as the real ss" >&2; exit 2; }
count=$(($(cat "$XRIO_SS_COUNT" 2>/dev/null || echo 0) + 1))
echo "$count" >"$XRIO_SS_COUNT"
((count <= XRIO_SS_OK)) || exit 1
"$XRIO_REAL_SS" "$@"
# A socket off loopback no process is named for, past the first listing.
if ((count > 1)) && [[ -n ${XRIO_SS_UNNAMED:-} ]]; then
  echo 'udp   UNCONN 0      0            0.0.0.0:40000      0.0.0.0:*    ino:999999 sk:1'
fi
SH
chmod +x "$work/ss/ss"
with_ss() {
  rm -f "$work/ss-count"
  PATH="$work/ss:$PATH" XRIO_REAL_SS="$real_ss" XRIO_SS_COUNT="$work/ss-count" "$@"
}
XRIO_SS_OK=0 with_ss watch unlisted touch "$work/unlisted-ran"
((status == 125)) || fails "A watch that could not list passed (status $status)" unlisted
[[ ! -e $work/unlisted-ran ]] || fails "The command ran though the watch could not list" unlisted
grep -q '^the watch failed: the listing before' "$work/unlisted.txt" || fails "The failed listing was not written down" unlisted
XRIO_SS_OK=2 with_ss watch blinded python3 "$bind" 127.0.0.1 60 "$work/blinded.pid"
((status == 125)) || fails "A watch whose listing failed during the command passed (status $status)" blinded
ended "$work/blinded.pid" || fails "The command was left running once its watch failed" blinded
! grep -q '^watched: ' "$work/blinded.txt" || fails "A watch that failed wrote that it had run whole" blinded

# A socket off loopback the listing names no process for: the command's.
XRIO_SS_OK=1000 XRIO_SS_UNNAMED=1 with_ss watch unnamed python3 "$bind" 127.0.0.1 30
((status == 3)) || fails "A socket of no named process was not taken as the command's (status $status)" unnamed
grep -q "^the command's socket off loopback, during .*0.0.0.0:40000" "$work/unnamed.txt" ||
  fails "The record names no unnamed socket" unnamed

echo "Listener watch passed: a socket on the wildcard address stopped and its command ended, one on loopback watched whole, a short command listed before, during and after with its status, a child that left its parent stopped by its session, another process's socket written down without a stop, a listing that fails before the command or during it failing the watch, and a socket of no named process taken as the command's"
