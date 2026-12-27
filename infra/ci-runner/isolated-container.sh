#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by the tests that bind the wildcard address or signal processes:
# require_isolated_container <what> stops the test unless it runs in a Docker
# container with a network and a process namespace of its own, as CI's
# runners and the test-run tool's containers have. A container on the host's
# network sees the host's Docker bridge, docker0, and one that shares the
# host's processes has the host's init as its first process.
require_isolated_container() {
  local first
  first=$(cat /proc/1/comm 2>/dev/null) || first=''
  if [[ ! -f /.dockerenv || -e /sys/class/net/docker0 || -z $first || $first == systemd || $first == init ]]; then
    echo "$1 bind the wildcard address and signal processes, so they run only inside a Docker container with its own network and processes." >&2
    exit 1
  fi
}
