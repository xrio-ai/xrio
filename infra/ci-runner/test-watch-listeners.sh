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
# shellcheck source=infra/ci-runner/isolated-container.sh
source "$here/isolated-container.sh"
require_isolated_container "The listener watch tests"
work=$(mktemp -d)
other=''
cleanup() {
  if [[ -n $other ]]; then kill "$other" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# bind.py ADDRESS SECONDS [PID-FILE [DELAY]] writes its process ID to
# PID-FILE, waits DELAY seconds, binds a UDP socket at ADDRESS and holds it.
# With BIND_AFTER, it waits instead until that record names the command the
# watch started, which it does once the baseline is taken; with BIND_SETSID,
# it starts a session of its own first; with BIND_NAME, it takes that name;
# with BIND_IGNORE_TERM, it ignores TERM; with BIND_PEER, it connects the
# socket to that address, port 9.
cat >"$work/bind.py" <<'PY'
import ctypes, os, pathlib, socket, sys, time
if len(sys.argv) > 3:
    pathlib.Path(sys.argv[3]).write_text(str(os.getpid()))
if os.environ.get("BIND_SETSID"):
    os.setsid()
if os.environ.get("BIND_IGNORE_TERM"):
    import signal
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if os.environ.get("BIND_NAME"):
    ctypes.CDLL(None).prctl(15, os.environ["BIND_NAME"].encode(), 0, 0, 0)
if os.environ.get("BIND_AFTER"):
    record = pathlib.Path(os.environ["BIND_AFTER"])
    while "the command, process" not in (record.read_text() if record.exists() else ""):
        time.sleep(0.05)
if len(sys.argv) > 4:
    time.sleep(float(sys.argv[4]))
held = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
held.bind((sys.argv[1], 0))
if os.environ.get("BIND_PEER"):
    held.connect((os.environ["BIND_PEER"], 9))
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
# Whether the process whose ID the file $1 holds has ended, and the command
# its record, $1 with .txt for .pid, names, which may have been stopped
# before it wrote the file.
ended() {
  local command
  command=$(sed -n 's/^the command, process \([0-9]*\),.*/\1/p' "${1%.pid}.txt")
  [[ -n $command ]] && ! kill -0 "$command" 2>/dev/null || return 1
  [[ ! -s $1 ]] || ! kill -0 "$(<"$1")" 2>/dev/null
}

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

# A command shorter than a second: still the listing taken right after its
# start, which may come after it has ended, and one after; its status passed
# on.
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

# A helper that starts a session of its own, under a name with spaces and
# parentheses, while its parent waits: still the command's, by its parent,
# and ended.
# shellcheck disable=SC2016 # The child shell expands its positional arguments.
BIND_SETSID=1 BIND_NAME='a) b (c' watch helper bash -c 'python3 "$1" 0.0.0.0 60 "$2" & wait' _ "$bind" "$work/helper.pid"
((status == 3)) || fails "A helper in a session of its own was not stopped (status $status)" helper
# ss names it by its name's first part, as it reads up to a parenthesis;
# the watch reads the process's status whole.
grep -q "^the command's socket off loopback, during .*pid=$(<"$work/helper.pid")," "$work/helper.txt" ||
  fails "The record names no socket of the helper's" helper
ended "$work/helper.pid" || fails "The helper holding a socket off loopback was left running" helper

# The same helper ignoring TERM, so that its parent ends first and it no
# longer descends from the command: still followed, and ended by KILL.
# shellcheck disable=SC2016 # The child shell expands its positional arguments.
BIND_SETSID=1 BIND_IGNORE_TERM=1 watch stubborn bash -c 'python3 "$1" 0.0.0.0 60 "$2" & wait' _ "$bind" "$work/stubborn.pid"
((status == 3)) || fails "A helper that ignores TERM was not stopped (status $status)" stubborn
ended "$work/stubborn.pid" || fails "A helper that outlived its parent was left running" stubborn

# The same, under a subreaper that reaps only the watch, so that the helper,
# once killed, stays a zombie with its start time until the watch has ended:
# it has ended, and the watch says so.
cat >"$work/subreaper.py" <<'PY'
import ctypes, subprocess, sys
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
sys.exit(subprocess.run(sys.argv[1:]).returncode)
PY
status=0
# shellcheck disable=SC2016 # The child shell expands its positional arguments.
BIND_SETSID=1 BIND_IGNORE_TERM=1 python3 "$work/subreaper.py" bash "$here/watch-listeners.sh" "$work/unreaped.txt" \
  bash -c 'python3 "$1" 0.0.0.0 60 "$2" & wait' _ "$bind" "$work/unreaped.pid" >"$work/unreaped.log" 2>&1 || status=$?
((status == 3)) || fails "A helper ended but not yet reaped failed the watch (status $status)" unreaped
grep -q "^watched: .* 1 of the command's sockets off loopback" "$work/unreaped.txt" ||
  fails "The watch of a helper ended but not yet reaped did not end whole" unreaped

# A UDP socket connected to a peer off loopback, which ss lists apart from
# the unconnected ones: the command's. Only where the container has a route
# off loopback, without which no such socket can be made.
connected=skipped
if [[ -n $(ip route show default 2>/dev/null) ]]; then
  BIND_PEER=192.0.2.1 watch connected python3 "$bind" 0.0.0.0 60 "$work/connected.pid"
  ((status == 3)) || fails "A connected UDP socket off loopback was not stopped (status $status)" connected
  grep -q "^the command's socket off loopback, during .*192\.0\.2\.1:9" "$work/connected.txt" ||
    fails "The record names no connected socket" connected
  ended "$work/connected.pid" || fails "The command holding a connected socket was left running" connected
  connected=stopped
fi

# Another process's socket, which this test starts in a session of its own
# once the baseline is taken: written down, and nothing stopped.
BIND_AFTER=$work/other.txt setsid python3 "$bind" 0.0.0.0 60 "$work/other.pid" &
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
if ((count > 1)) && [[ -n ${XRIO_SS_EMPTY:-} ]]; then exit 0; fi
if ((count > 1)) && [[ -n ${XRIO_SS_GENERATED:-} ]]; then
  exec python3 "$XRIO_SS_GENERATED" listing
fi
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

# A listing that comes back empty, after a baseline that held a socket on
# loopback, which this test holds: no socket, and nothing stopped.
python3 "$bind" 127.0.0.1 60 &
other=$!
XRIO_SS_OK=1000 XRIO_SS_EMPTY=1 with_ss watch empty sleep 2
((status == 0)) || fails "An empty listing stopped the watch (status $status)" empty
! grep -q "socket off loopback," "$work/empty.txt" || fails "An empty listing was read as a socket" empty
kill "$other"
wait "$other" || true
other=''

# A listing that cannot be read, its parser failing at the baseline or past
# it: the watch fails, the command not started or stopped.
real_awk=$(command -v awk)
mkdir "$work/awk"
cat >"$work/awk/awk" <<'SH'
#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
[[ $XRIO_REAL_AWK != "$0" ]] || { echo "stand-in awk: given itself as the real awk" >&2; exit 2; }
count=$(($(cat "$XRIO_AWK_COUNT" 2>/dev/null || echo 0) + 1))
echo "$count" >"$XRIO_AWK_COUNT"
((count <= XRIO_AWK_OK)) || exit 2
exec "$XRIO_REAL_AWK" "$@"
SH
chmod +x "$work/awk/awk"
with_awk() {
  rm -f "$work/awk-count"
  PATH="$work/awk:$PATH" XRIO_REAL_AWK="$real_awk" XRIO_AWK_COUNT="$work/awk-count" "$@"
}
XRIO_AWK_OK=0 with_awk watch unread touch "$work/unread-ran"
((status == 125)) || fails "A baseline that could not be read passed (status $status)" unread
[[ ! -e $work/unread-ran ]] || fails "The command ran though the baseline could not be read" unread
XRIO_AWK_OK=1 with_awk watch misread python3 "$bind" 0.0.0.0 60 "$work/misread.pid"
((status == 125)) || fails "A listing that could not be read passed (status $status)" misread
grep -q '^the watch failed: the listing during could not be read' "$work/misread.txt" || fails "The unread listing was not written down" misread
ended "$work/misread.pid" || fails "The command was left running once its listing could not be read" misread

# A socket off loopback the listing names no process for: the command's.
XRIO_SS_OK=1000 XRIO_SS_UNNAMED=1 with_ss watch unnamed python3 "$bind" 127.0.0.1 30
((status == 3)) || fails "A socket of no named process was not taken as the command's (status $status)" unnamed
grep -q "^the command's socket off loopback, during .*0.0.0.0:40000" "$work/unnamed.txt" ||
  fails "The record names no unnamed socket" unnamed

# Generated listings, as a property test of how the watch reads one: sockets
# on and off loopback, over IPv4, IPv6 and IPv4 in IPv6, with and without an
# interface's scope; with no process, the command, another process, or both,
# named with spaces, parentheses and commas; Tailscale's among them; TCP's
# listeners and its connections, UDP's sockets unconnected and connected. The
# baseline is the real listing, whose inodes none of the generated ones take,
# and one listing past it holds them all, so the watch stops on it and reads
# each. Every TCP listener and UDP socket off loopback is the command's when
# no process or the command is named, and another's otherwise; none on
# loopback, no TCP connection, and none of Tailscale's, is written down.
# XRIO_WATCH_SEED repeats a run.
cat >"$work/generated.py" <<'PY'
import json, os, pathlib, random, re, sys

state = pathlib.Path(os.environ["XRIO_GENERATED_STATE"])
if sys.argv[1] == "listing":
    record = pathlib.Path(os.environ["XRIO_SS_RECORD"]).read_text()
    command = re.search(r"^the command, process (\d+),", record, re.M).group(1)
    other = os.environ["XRIO_OTHER_PID"]
    rng = random.Random(int(os.environ["XRIO_WATCH_SEED"]))
    octet = lambda: str(rng.randrange(256))
    on = [
        lambda: f"127.{octet()}.{octet()}.{octet()}",
        lambda: "[::1]",
        lambda: f"[::ffff:127.{octet()}.{octet()}.{octet()}]",
    ]
    off = [
        lambda: "0.0.0.0",
        lambda: f"10.{octet()}.{octet()}.{octet()}",
        lambda: "128.0.0.1",
        lambda: "126.255.255.255",
        lambda: "[::]",
        lambda: "[fe80::1]",
        lambda: f"[::ffff:10.0.{octet()}.{octet()}]",
        lambda: "[::127.0.0.1]",
    ]
    names = ["python3", "a b", "a) b (c", "x,y", "(", ")"]
    lines, expected = [], {}
    for inode in range(1000, 1000 + int(os.environ.get("XRIO_GENERATED_COUNT", "300"))):
        loopback = rng.random() < 0.4
        address = rng.choice(on if loopback else off)()
        if rng.random() < 0.3:
            address += "%" + rng.choice(["lo", "eth0", "tailscale0"])
        owners = rng.choice([[], [command], [other], [other, command], [other, other]])
        tailscale = rng.random() < 0.05
        users = ",".join(f'("{"tailscaled" if tailscale else rng.choice(names)}",pid={pid},fd={rng.randrange(3, 99)})' for pid in owners)
        protocol = rng.choice(["tcp", "udp"])
        connected = rng.random() < 0.3
        state_word = {("tcp", False): "LISTEN", ("tcp", True): "ESTAB", ("udp", False): "UNCONN", ("udp", True): "ESTAB"}[(protocol, connected)]
        peer = f"192.0.2.{octet()}:{rng.randrange(1, 65536)}" if connected else "0.0.0.0:*"
        process = f" users:({users})" if owners else ""
        lines.append(f"{protocol} {state_word} 0 0 {address}:{rng.randrange(1, 65536)} {peer}{process} ino:{inode} sk:{inode:x}")
        if loopback or (tailscale and owners) or (protocol == "tcp" and connected):
            continue
        expected[str(inode)] = "command" if not owners or command in owners else "other"
    if "command" not in expected.values():
        lines.append(f"udp UNCONN 0 0 0.0.0.0:9 0.0.0.0:* ino:999 sk:3e7")
        expected["999"] = "command"
    if not state.exists():
        state.write_text(json.dumps(expected))
    print("\n".join(lines))
else:
    expected = json.loads(state.read_text())
    seen = {}
    for line in pathlib.Path(sys.argv[2]).read_text().splitlines():
        match = re.match(r"^(the command's|another process's) socket off loopback, .*? ino:(\d+) ", line + " ")
        if match:
            seen[match.group(2)] = "command" if match.group(1) == "the command's" else "other"
    wrong = {inode: (expected.get(inode), seen.get(inode)) for inode in set(expected) | set(seen) if expected.get(inode) != seen.get(inode)}
    if wrong:
        sys.exit(f"sockets read otherwise than generated (inode: expected, read): {dict(sorted(wrong.items())[:10])}")
    print(len(expected))
PY
seed=${XRIO_WATCH_SEED:-$RANDOM}
setsid sleep 120 &
other=$!
XRIO_SS_OK=1000 XRIO_SS_GENERATED=$work/generated.py XRIO_SS_RECORD=$work/generated.txt XRIO_OTHER_PID=$other \
  XRIO_WATCH_SEED=$seed XRIO_GENERATED_STATE=$work/generated.json with_ss watch generated sleep 30
((status == 3)) || fails "A generated listing did not stop the watch (status $status, seed $seed)" generated
XRIO_GENERATED_STATE=$work/generated.json python3 "$work/generated.py" check "$work/generated.txt" >"$work/generated.count" ||
  fails "A generated listing was read wrong (seed $seed)" generated
kill "$other"
wait "$other" || true
other=''

echo "Listener watch passed: a socket on the wildcard address stopped and its command ended, one on loopback watched whole, a short command listed before, right after its start and after, with its status, a child that left its parent stopped by its session, a helper in a session of its own under an odd name stopped by its parent and ended, another process's socket written down without a stop, an empty listing read as none, a listing that fails or cannot be read before the command or during it failing the watch, a socket of no named process taken as the command's, a helper that outlived its parent ended by KILL, and one ended but not yet reaped counted as ended, a connected UDP socket off loopback $connected, and $(<"$work/generated.count") generated sockets off loopback each read as generated (seed $seed)"
