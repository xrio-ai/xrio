#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs a command as the current user in a network namespace set up for the
# leak tests:
#
#   tests/leaks/network.sh pnpm exec vitest run --project leaks
#
# The namespace has loopback and three dummy interfaces:
#
# - leak0, the machine's own addresses, which no page may learn: 198.51.100.7
#   and 2001:db8::7, with its link-local address, and the default routes;
# - exit0, the exit's IPv6 address 2001:db8:e::1, which with 127.0.0.3 only
#   the tests' upstream proxy connects from;
# - far0, the targets' IPv6 addresses 2001:db8:f::4 and 2001:db8:f::5, with
#   127.0.0.4 and 127.0.0.5 for IPv4.
#
# Every resolver /etc/resolv.conf names gets its address in the namespace, and
# a listener there records each DNS query to the file XRIO_LEAK_DNS_LOG names,
# so any name resolved on the machine shows. The listener starts while this
# script is root in the outer user namespace, since port 53 needs it and the
# runner's container can neither mount nor change /proc/sys; the inner one
# maps the user back, since Chrome does not run as root.
set -euo pipefail
uid="$(id -u)"
gid="$(id -g)"
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here="$(cd "$(dirname "$0")" && pwd)"
log="$(mktemp -t xrio-leak-dns.XXXXXX)"
readonly uid gid here log
trap 'rm -f "$log"' EXIT
# shellcheck disable=SC2016 # Expanded by the inner shell, from its arguments.
unshare --user --map-root-user --net -- bash -c '
  set -euo pipefail
  uid=$1 gid=$2 here=$3 log=$4
  shift 4
  ip link set lo up
  ip link add leak0 type dummy
  ip addr add 198.51.100.7/24 dev leak0
  ip -6 addr add 2001:db8::7/64 dev leak0 nodad
  ip link set leak0 up
  # A default route, as a real machine has: without one, Chrome finds no
  # network to gather WebRTC candidates on, and the checks would see less.
  ip route add default dev leak0
  ip -6 route add default dev leak0
  ip link add exit0 type dummy
  ip -6 addr add 2001:db8:e::1/128 dev exit0 nodad
  ip link set exit0 up
  ip link add far0 type dummy
  ip -6 addr add 2001:db8:f::4/128 dev far0 nodad
  ip -6 addr add 2001:db8:f::5/128 dev far0 nodad
  ip link set far0 up
  resolvers=()
  while read -r keyword address _; do
    [[ $keyword == nameserver ]] || continue
    resolvers+=("$address")
    # Loopback addresses are already the namespace'\''s own.
    if [[ $address != 127.* && $address != ::1 ]]; then
      if [[ $address == *:* ]]; then ip -6 addr add "$address/128" dev leak0 nodad; else ip addr add "$address/32" dev leak0; fi
    fi
  done < /etc/resolv.conf
  # The listener is signalled only while it has the start read as it was started (process-start.sh).
  source "$here/../process-start.sh"
  node "$here/resolver.ts" "$log" "${resolvers[@]}" &
  listener=$!
  started=$(start_of "$listener")
  for _ in $(seq 50); do grep -q "^listening" "$log" 2>/dev/null && break; sleep 0.1; done
  if ! grep -q "^listening" "$log"; then
    echo "The DNS listener did not start" >&2
    signal_if_started TERM "$listener" "$started" || true
    exit 1
  fi
  status=0
  unshare --user --map-user="$uid" --map-group="$gid" -- env XRIO_LEAK_DNS_LOG="$log" "$@" || status=$?
  # A listener that ended during the run recorded none of the queries after: the run fails.
  signal_if_started TERM "$listener" "$started" || { echo "The DNS listener ended during the run" >&2; exit 1; }
  exit "$status"
' leak-namespace "$uid" "$gid" "$here" "$log" "$@"
