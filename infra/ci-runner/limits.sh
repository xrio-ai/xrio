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

# The runners' /tmp, in memory, where the tests keep the browsers' profiles.
# On the server's disk, which the builds share, a browser's syncs of its
# profile wait for the file system's journal behind the builds' writes, for
# seconds at a time, and its shutdown with them. Its pages count against the
# memory limit, so it holds at most 2 GiB: four times as much as a job puts
# there at once, and little enough that a full /tmp fails writes before the
# heaviest job, with it, would reach the memory limit. It allows
# executables, as the image's /tmp does.
#
# The ASan run keeps its /tmp on the container's disk. Its locale tests link
# the ASan browser, 5.4 GB, into a directory of the tests' temporary files,
# which works only on the browser's own file system; in memory it would take
# a third of the limit the tests need.
# shellcheck disable=SC2034
readonly runner_tmp=(--tmpfs "/tmp:rw,exec,nosuid,nodev,mode=1777,size=2g")
