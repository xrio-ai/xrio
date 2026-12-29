#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by the tests that bind the wildcard address or signal processes:
# require_isolated_container <what> stops the test unless it runs in a Docker
# container with a network and a process namespace that are not the host's,
# as CI's runners and the test-run tool's containers have.
#
# The network: every interface but loopback is one end of a pair whose other
# end is elsewhere, as a container's veth on a Docker bridge is, which the
# kernel shows by an iflink other than the interface's own index; the host's
# network has interfaces of its own, a network card, a bridge or a tunnel,
# each its own link, and a container that shares it sees them. A container
# with no network has loopback alone. The processes: the first process is not
# the host's init. It tells a container from the host, and does not prove the
# container alone: one started into another container's network and process
# namespaces passes it too.
require_isolated_container() {
  local first interface own=''
  first=$(cat /proc/1/comm 2>/dev/null) || first=''
  for interface in /sys/class/net/*; do
    [[ -e $interface ]] || continue
    [[ ${interface##*/} != lo ]] || continue
    if [[ $(cat "$interface/iflink" 2>/dev/null) == "$(cat "$interface/ifindex" 2>/dev/null)" ]]; then
      own=${interface##*/}
    fi
  done
  if [[ ! -f /.dockerenv || -n $own || -z $first || $first == systemd || $first == init ]]; then
    echo "$1 bind the wildcard address and signal processes, so they run only inside a Docker container with its own network and processes." >&2
    exit 1
  fi
}
