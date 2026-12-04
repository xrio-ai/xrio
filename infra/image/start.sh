#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# The image's entry point, under tini: runs xrio with the arguments given, at
# a core size limit of 1 byte, soft and hard, so that a crash of the Engine,
# its browser or anything else it starts leaves no copy of its memory on
# disk; or refuses to run it, saying how to start the container instead.
#
# The Engine lowers its own limit to 1 byte too, but where it cannot, it
# warns and goes on: when the container starts with a hard limit of 0, which
# only a privileged process may raise, as a Docker daemon's default-ulimits
# can set for every container. A crash collector a core pattern pipes to is
# started at 0 and not at 1 byte, so the image refuses that limit rather
# than run with it.
set -eu
if ! prlimit --pid "$$" --core=1:1 2> /dev/null; then
  echo "xrio-start: the container's core size limit cannot be set to 1 byte, as its hard limit is below it: start the container with --ulimit core=1" >&2
  exit 1
fi
exec xrio "$@"
