#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs a command as the current user in a new network namespace that has
# loopback alone, for the parity harness, whose browsers must not reach
# anything outside the host:
#
#   tests/reference/isolated.sh pnpm test:reference
#
# The outer user namespace maps the user to root there, which may bring
# loopback up; the inner one maps it back to itself, since Chrome does not
# run as root.
set -euo pipefail
uid="$(id -u)"
gid="$(id -g)"
readonly uid gid
# shellcheck disable=SC2016 # Expanded by the inner shell, from its arguments.
exec unshare --user --map-root-user --net -- bash -c '
  ip link set lo up
  exec unshare --user --map-user="$0" --map-group="$1" -- "${@:2}"
' "$uid" "$gid" "$@"
