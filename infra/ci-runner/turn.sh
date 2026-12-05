# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# shellcheck disable=SC2034 # turn_why, turn_numbers and turn_asked are for its callers.
#
# The turns in which the build server's whole test suites start: CI's jobs'
# and the test runs' it starts for developers. One implementation for both:
# deploy.sh puts this file on the server beside the runners' other files; the
# runners read it, and the turns' folder, through read-only mounts, and the
# server's own test runs source the same copy, so that one count lets in both.
# Sourced.
#
# A fixed count of turns, not the server's load, lets suites in: each holds
# its turns while it runs, and a suite that asks while too few are free waits
# for others to end. Suites that waited for the load to drop all started as it
# dropped, and the load rose again under them.
#
# Who goes first: the server's own runs ask with a ticket, and get turns in
# the order they asked. A runner, which can leave no ticket, gives way to
# every ticket asked before it, and runners among themselves take a freed
# turn as they come. A suite that needs more turns than are free keeps those
# it takes and holds the reservation, and while it does, no other suite takes
# a turn: otherwise suites of one turn, which keep asking, could take each
# turn as it ends, and keep one of two turns out until its job gave up.
#
# The folder, $turn_dir, holds:
#
#   slots/1 to slots/<turn_count>  a turn each, held by a lock on the file
#   slots/<n>.held                 while there, no turn is given: the server
#                                  writes it when a run's container could not
#                                  be removed
#   reserve                        the reservation, held by a lock on the file
#   queue/<when>-<name>            a run of the server's waiting for its turn,
#                                  locked by that run, <when> being the time
#                                  it asked in nanoseconds, 19 digits
#   queue.lock                     every turn is given under its lock
#
# Only the server writes there: `turn_prepare` makes the files, and a run of
# its own asks with `turn_ask`. A runner opens nothing there for writing,
# since a lock can be taken on a file opened for reading, so it asks with
# nothing but the time it started waiting, and a turn goes to it once no run
# that asked before that still waits. The server never acts on a name a
# runner could have made.

# How many turns there are. A turn stands for about 12 CPUs, a browser
# suite's most over 10 s in CI on 2026-12-04 (10.6 to 13.4), so that the eight
# come to the server's 96; the static part's pnpm check, at 28.8 to 29.1,
# takes two. Suites peak at different times, and use 2 to 4 CPUs on average.
turn_count=${XRIO_TURN_COUNT:-8}
turn_dir=${XRIO_TURNS:-$HOME/xrio/turns}
# What this process holds: the turns' descriptors and numbers, and the
# reservation's descriptor, empty when it holds none.
turn_locks=() turn_numbers=() turn_reserved=''

# Makes the folder's files that are missing, on the server.
turn_prepare() {
  local k
  mkdir -p "$turn_dir/slots" "$turn_dir/queue" || return 1
  [[ -e $turn_dir/queue.lock ]] || : >"$turn_dir/queue.lock" || return 1
  [[ -e $turn_dir/reserve ]] || : >"$turn_dir/reserve" || return 1
  for ((k = 1; k <= turn_count; k++)); do
    [[ -e $turn_dir/slots/$k ]] || : >"$turn_dir/slots/$k" || return 1
  done
}

# Takes the queue's lock, by a descriptor it opens into its caller's local
# `queue_lock`. With `turn_lock_seconds` set, it waits at most that long, so
# that a caller with a bound of its own keeps to it; without it, it waits as
# long as the lock is held. Where it cannot open the lock, or take it in time,
# it fails, with no descriptor left open and why in `turn_why`. Both
# `turn_ask` and `turn_try` take the lock through it, so that the two wait
# alike.
turn_lock_queue() {
  if ! exec {queue_lock}<"$turn_dir/queue.lock"; then
    turn_why="$turn_dir holds no turns"
    return 1
  fi
  if ! flock ${turn_lock_seconds:+-w "$turn_lock_seconds"} "$queue_lock"; then
    exec {queue_lock}<&-
    turn_why="the turns' queue stayed locked"
    return 1
  fi
}

# Asks for a turn for a run of the server's, named $1 and described by $2:
# makes its ticket, locked by the descriptor `turn_ticket_lock` until the run
# closes it or ends, and sets `turn_asked` and `turn_ticket`. It waits for the
# queue's lock as `turn_lock_queue` says. Where it cannot take that lock, or
# make the ticket, it fails, with no ticket made and why in `turn_why`.
turn_ask() {
  local queue_lock
  turn_lock_queue || return 1
  turn_asked=$(date +%s%N)
  turn_ticket=$turn_dir/queue/$turn_asked-$1
  if ! exec {turn_ticket_lock}>"$turn_ticket"; then
    exec {queue_lock}<&-
    turn_why="its ticket could not be made in $turn_dir/queue"
    return 1
  fi
  flock "$turn_ticket_lock"
  echo "$2" >&"$turn_ticket_lock"
  exec {queue_lock}<&-
}

# Makes one try for $1 turns for a run that asked at $2, in nanoseconds; $3,
# for a run of the server's, is its ticket, which a turn given removes. It
# waits for the queue's lock as `turn_lock_queue` says. On success it holds the
# turns by the descriptors in `turn_locks`, their numbers in `turn_numbers`,
# until `turn_release` or the end of the process and of every process that
# inherited them. Otherwise it fails, with why in `turn_why`; when it needs
# more than one turn and too few were free, it keeps those it took, if any,
# and the reservation for its next try.
turn_try() {
  local needed=$1 asked=$2 ticket=${3:-} queue_lock other when fd k ahead=0
  if ! [[ $needed =~ ^[1-9][0-9]*$ ]] || ((needed > turn_count)); then
    turn_why="$needed turns asked of $turn_count"
    return 1
  fi
  turn_lock_queue || return 1
  for other in "$turn_dir"/queue/[0-9]*; do
    [[ -e $other && $other != "$ticket" ]] || continue
    when=${other##*/}
    when=${when%%-*}
    if ! [[ $when =~ ^[0-9]{19}$ ]] || ((10#$when >= 10#$asked)); then continue; fi
    exec {fd}<"$other" || continue
    if flock -n "$fd"; then
      # Ended without removing its ticket; the server's own runs remove it.
      if [[ -n $ticket ]]; then rm -f -- "$other"; fi
    else
      ahead=$((ahead + 1))
    fi
    exec {fd}<&-
  done
  if ((ahead > 0)); then
    turn_release
    turn_why="$ahead $( ((ahead == 1)) && echo run || echo runs) asked before this one"
  elif compgen -G "$turn_dir/slots/*.held" >/dev/null; then
    turn_release
    turn_why="a turn is held for a container that could not be removed"
  elif [[ -z $turn_reserved ]] && ! exec {turn_reserved}<"$turn_dir/reserve"; then
    turn_reserved=''
    turn_why="$turn_dir holds no reservation"
  elif ! flock -n "$turn_reserved"; then
    exec {turn_reserved}<&-
    turn_reserved=''
    turn_why="a suite that needs more turns than were free holds the reservation"
  else
    for ((k = 1; k <= turn_count && ${#turn_numbers[@]} < needed; k++)); do
      exec {fd}<"$turn_dir/slots/$k" || continue
      if flock -n "$fd"; then
        turn_locks+=("$fd") turn_numbers+=("$k")
      else
        exec {fd}<&-
      fi
    done
    if ((${#turn_numbers[@]} == needed)); then
      exec {turn_reserved}<&-
      turn_reserved=''
      if [[ -n $ticket ]]; then rm -f -- "$ticket"; fi
      exec {queue_lock}<&-
      return 0
    fi
    # A suite of one turn needs no reservation: the next turn to end is all
    # it waits for.
    if ((needed == 1)); then
      exec {turn_reserved}<&-
      turn_reserved=''
    fi
    if ((${#turn_numbers[@]} == 0)); then
      turn_why="all $turn_count turns are taken"
    else
      turn_why="it holds ${#turn_numbers[@]} of the $needed turns it needs, and the next to end go to it"
    fi
  fi
  exec {queue_lock}<&-
  return 1
}

# Gives back the turns, and the reservation, this process holds.
turn_release() {
  local fd
  for fd in "${turn_locks[@]}"; do exec {fd}<&-; done
  if [[ -n $turn_reserved ]]; then exec {turn_reserved}<&-; fi
  turn_locks=() turn_numbers=() turn_reserved=''
}
