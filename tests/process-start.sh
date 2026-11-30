# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# Shell functions with which a test script signals a process it took only
# while it is still that process, by the start Linux gives it in /proc, as
# the tests' own helpers do. Sourced; Linux only.
#
# Bash collects a background child as soon as it ends, in its SIGCHLD
# handler, and keeps its status for a later `wait`, so an ID a script took
# can be given to another process before the script signals it. A start read
# as the script took the ID, and read again right before the signal, tells
# the two apart. The process could still end, and its ID be given again,
# between that read and the signal, the window any signal sent by a number
# leaves.

# Sets `started_now` to the start of process $1: the 22nd field of
# /proc/<id>/stat, counted after the process's name, which may hold spaces,
# parentheses and newlines; or to nothing once the process is gone. The whole
# record is read, by the shell itself, which starts no process for it, so
# that a check that calls this right before a signal starts none either.
read_start() {
  local stat="" fields
  started_now=""
  # `read` ends with 1 at the record's end, which holds no NUL.
  { IFS= read -r -d '' stat <"/proc/$1/stat"; } 2>/dev/null || true
  [[ -n $stat ]] || return 0
  stat=${stat##*) }
  read -ra fields <<<"$stat"
  started_now=${fields[19]:-}
}

# Prints the start of process $1, as `read_start` reads it, for a script that
# notes it as it takes the ID.
start_of() {
  read_start "$1"
  echo "$started_now"
}

# Sends signal $1 to process $2 only while its start is $3, read now in this
# shell, and fails when it sends nothing: for no start given, or one that
# differs.
signal_if_started() {
  local signal=$1 pid=$2 started=$3
  read_start "$pid"
  [[ -n $started && $started_now == "$started" ]] || return 1
  kill -s "$signal" -- "$pid"
}

# Sends signal $1 to the process group that process $2 leads, only while that
# leader's start is $3, read now in this shell: while it runs, no other group
# can have its number. Fails when it sends nothing.
signal_group_if_started() {
  local signal=$1 pid=$2 started=$3
  read_start "$pid"
  [[ -n $started && $started_now == "$started" ]] || return 1
  kill -s "$signal" -- "-$pid"
}
