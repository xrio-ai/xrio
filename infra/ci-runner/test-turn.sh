#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Tests turn.sh's turns in a folder of its own, with three turns: what it
# gives, in what order, the reservation of a suite that needs two, the bound
# on a try's and an ask's wait for the queue's lock, why an ask made no
# ticket, and that a runner, which opens nothing there for writing, takes
# turns and the reservation all the same from a folder and files it cannot
# write.
# Each holder is a process of the test's own, which holds its turns, or the
# queue's lock, until the test removes its file, or a caller the test waits
# for; the cleanup removes those files and waits for every holder.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
holders=()
cleanup() {
  rm -f "$work"/hold-*
  if ((${#holders[@]})); then wait "${holders[@]}" 2>/dev/null || true; fi
  chmod -R u+w "$work"
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
export XRIO_TURNS=$work/turns XRIO_TURN_COUNT=3
# shellcheck source=turn.sh
source "$here/turn.sh"
turn_prepare
for k in 1 2 3; do [[ -f $turn_dir/slots/$k ]] || fail "turn $k was not made"; done
[[ ! -e $turn_dir/slots/4 && -f $turn_dir/queue.lock && -d $turn_dir/queue && -f $turn_dir/reserve ]] ||
  fail "the folder is not as turn_prepare makes it"

# Waits up to 30 s for $@ to succeed.
wait_until() {
  for _ in {1..300}; do
    "$@" && return 0
    sleep 0.1
  done
  fail "timed out waiting for: $*"
}
# Starts a process named $1 that takes $2 turns, as a runner when $3 is
# "runner" or as a run of the server's otherwise, and holds them until the
# test removes hold-$1; it writes them, or why it got none, to took-$1.
hold() {
  local name=$1 needed=$2 kind=$3
  touch "$work/hold-$name"
  (
    asked=$(date +%s%N) ticket=''
    if [[ $kind != runner ]]; then
      turn_ask "$name" "a test's run" || exit 1
      asked=$turn_asked ticket=$turn_ticket
    fi
    until turn_try "$needed" "$asked" "$ticket"; do
      echo "waits: $turn_why" >"$work/why-$name"
      [[ -e $work/hold-$name ]] || exit 0
      sleep 0.1
    done
    echo "${turn_numbers[*]}" >"$work/took-$name"
    while [[ -e $work/hold-$name ]]; do sleep 0.1; done
  ) &
  holders+=("$!")
}
took() { [[ -s $work/took-$1 ]]; }
waits() { [[ $(cat "$work/why-$1" 2>/dev/null) == "waits: $2" ]]; }
free() { rm -f "$work/hold-$1"; }

# Turns are given until all are taken, and the next waits for one to end.
hold first 1 server
wait_until took first
hold second 2 runner
wait_until took second
[[ $(<"$work/took-first") == 1 && $(<"$work/took-second") == "2 3" ]] || fail "the turns given were $(cat "$work"/took-*)"
hold third 1 runner
wait_until waits third "all 3 turns are taken"
free first
wait_until took third
echo "Count: three turns given, and a fourth ask waited for one to end"
free second
free third
wait "${holders[@]}"
holders=()
rm -f "$work"/took-* "$work"/why-*

# In the order asked: a run of the server's that asked first and waits for
# two turns, holding the one that was free, keeps a runner that asked after it
# waiting, and says how many it holds of those it needs.
hold holder 2 server
wait_until took holder
hold waiting 2 server
wait_until waits waiting "it holds 1 of the 2 turns it needs, and the next to end go to it"
hold late 1 runner
wait_until waits late "1 run asked before this one"
took late && fail "a runner that asked after a waiting run took a turn before it"
free holder
wait_until took waiting
free waiting
wait_until took late
echo "Order: a runner that asked after a waiting run waited behind it"
free late
wait "${holders[@]}"
holders=()
rm -f "$work"/took-* "$work"/why-*

# The reservation: a runner that needs two turns while all are taken holds
# it, and a runner of one turn that asks after it gets no turn until the
# first has both, though each turn that ends is free to whichever asks first.
hold a 1 runner
hold b 1 runner
hold c 1 runner
wait_until took a
wait_until took b
wait_until took c
hold pair 2 runner
wait_until waits pair "all 3 turns are taken"
hold single 1 runner
wait_until waits single "a suite that needs more turns than were free holds the reservation"
free a
wait_until waits pair "it holds 1 of the 2 turns it needs, and the next to end go to it"
took single && fail "a runner of one turn took a turn while a runner of two held the reservation"
free b
wait_until took pair
took single && fail "a runner of one turn took a turn before the runner of two had both"
free c
wait_until took single
echo "Reservation: a runner of two turns took both before a runner of one that asked after it"
free pair
free single
wait "${holders[@]}"
holders=()
rm -f "$work"/took-* "$work"/why-*

# A caller with a bound of its own waits for the queue's lock with flock's own
# bound at turn_lock_seconds, when it tries and when it asks, gives up no
# sooner, and says why it got nothing; an ask that gives up makes no ticket.
# A function that stands in for flock in the caller writes down what it is
# given and runs the real one, so the lock is contended for real. A process
# of the test's own holds the lock until the test removes hold-lock, so a
# wait with no bound ends only then, and fails here as a wait for the outcome
# that timed out.
touch "$work/hold-lock"
(
  exec {lock}<"$turn_dir/queue.lock"
  flock "$lock"
  touch "$work/locked"
  while [[ -e $work/hold-lock ]]; do sleep 0.1; done
) &
holders+=("$!")
wait_until test -e "$work/locked"
(
  turn_lock_seconds=2
  # shellcheck disable=SC2329 # turn.sh calls it in flock's place.
  flock() { echo "flock $*" >>"$work/flocks"; command flock "$@"; }
  # Prints what a call of $@ gave, and says so where it took less than the
  # bound.
  timed() {
    local start=${EPOCHREALTIME/[.,]/} outcome=$1 waited
    if "$@"; then outcome+=": got it"; else outcome+=": $turn_why"; fi
    waited=$((${EPOCHREALTIME/[.,]/} - start))
    ((waited >= turn_lock_seconds * 1000000)) || outcome+=", after only $waited us"
    echo "$outcome"
  }
  timed turn_try 1 "$(date +%s%N)"
  timed turn_ask bounded "a test's run"
) >"$work/bounded.part" && mv "$work/bounded.part" "$work/bounded" &
holders+=("$!")
wait_until test -e "$work/bounded"
[[ $(<"$work/bounded") == "turn_try: the turns' queue stayed locked"$'\n'"turn_ask: the turns' queue stayed locked" ]] ||
  fail "a bounded wait for the queue's lock gave: $(<"$work/bounded")"
[[ $(sed -E 's/ [0-9]+$/ <fd>/' "$work/flocks") == "flock -w 2 <fd>"$'\n'"flock -w 2 <fd>" ]] ||
  fail "the waits for the queue's lock were not flock's own at turn_lock_seconds: $(<"$work/flocks")"
compgen -G "$turn_dir/queue/*-bounded" >/dev/null && fail "an ask that gave up left a ticket"
free lock
wait "${holders[@]}"
holders=()
rm -f "$work/locked" "$work/bounded" "$work/flocks"
echo "Lock bound: a try and an ask waited for the queue's lock with flock's bound at turn_lock_seconds, and gave up at it"

# Why an ask made no ticket: a folder with no turns, and a queue it cannot
# make a ticket in, as where queue is a file, which stops root too.
mkdir "$work/no-queue"
: >"$work/no-queue/queue.lock"
: >"$work/no-queue/queue"
(
  for folder in "$work/none" "$work/no-queue"; do
    if turn_dir=$folder turn_ask lost "a test's run" 2>/dev/null; then echo "made a ticket"; else echo "$turn_why"; fi
  done
) >"$work/lost"
[[ $(<"$work/lost") == "$work/none holds no turns"$'\n'"its ticket could not be made in $work/no-queue/queue" ]] ||
  fail "an ask that made no ticket gave: $(<"$work/lost")"
rm -rf "$work/no-queue" "$work/lost"
echo "No ticket: an ask said why where the folder held no turns, and where it could not make its ticket"

# A ticket whose run ended without removing it keeps no one waiting; the
# server's runs remove it, and a runner leaves it there.
: >"$turn_dir/queue/1000000000000000000-ended"
asked=$(date +%s%N)
turn_try 1 "$asked" || fail "a runner waited for an ended run's ticket: $turn_why"
turn_release
[[ -e $turn_dir/queue/1000000000000000000-ended ]] || fail "a runner removed a ticket"
turn_ask own "a test's run"
turn_try 1 "$turn_asked" "$turn_ticket" || fail "a run of the server's waited for an ended run's ticket: $turn_why"
turn_release
[[ ! -e $turn_dir/queue/1000000000000000000-ended && ! -e $turn_ticket ]] || fail "the server's run did not remove the ended ticket and its own"
exec {turn_ticket_lock}<&-
echo "Ended runs: an ended run's ticket kept no one waiting, and only the server's runs removed it"

# No turn is given while one is held for a container that was not removed.
: >"$turn_dir/slots/2.held"
turn_try 1 "$(date +%s%N)" && fail "a turn was given while one was held"
[[ $turn_why == "a turn is held for a container that could not be removed" ]] || fail "it waited because $turn_why"
rm "$turn_dir/slots/2.held"
echo "Held: no turn was given while one was held"

# More turns than there are, or none, are refused.
turn_try 4 "$(date +%s%N)" && fail "four turns were given of three"
turn_try 0 "$(date +%s%N)" && fail "no turns were given as a turn"

# A runner opens nothing in the folder for writing: with the folder and its
# files read-only, as the runners' mount gives them, a runner still takes
# turns, and the lock it takes keeps a run of the server's from them.
chmod -R a-w "$turn_dir"
hold reader 3 runner
wait_until took reader
[[ $(<"$work/took-reader") == "1 2 3" ]] || fail "a runner took $(<"$work/took-reader") from a read-only folder"
exec {fd}<"$turn_dir/slots/1"
flock -n "$fd" && fail "a lock taken through a file opened for reading did not hold the turn"
exec {fd}<&-
hold short 2 runner
wait_until waits short "all 3 turns are taken"
exec {fd}<"$turn_dir/reserve"
flock -n "$fd" && fail "a reservation taken through a file opened for reading did not hold"
exec {fd}<&-
free short
free reader
wait "${holders[@]}"
holders=()
echo "Read-only: a runner took and held turns, and the reservation, from a folder it could not write"
echo "Turn tests passed."
