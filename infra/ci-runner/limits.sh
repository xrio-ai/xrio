# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
#
# The limits of a CI runner's container, for `docker run`. remote.sh starts
# each runner with them, and browser/tools/run-asan.sh its container, which
# stands in for a runner so that the tests meet the conditions CI gives them:
#
# - A memory limit, so that one runaway job cannot take the memory of the
#   server's other jobs and builds.
# - 2 GiB of /dev/shm, where Chromium keeps shared memory; Docker's default of
#   64 MiB is too small.
# - No CPU limit: a job's bursts are not throttled, and share busy CPUs with
#   whatever else runs on the server. Without one, Node's
#   os.availableParallelism(), from which the Engine chooses the devices a
#   Session may present, matches the processor count the browser reports, the
#   host's. A CPU limit lowers Node's count but not the browser's.
# shellcheck disable=SC2034  # Read by the scripts that source this file.
readonly runner_limits=(--memory 16g --shm-size 2g)
