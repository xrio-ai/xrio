#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks that the runner image installs every Ubuntu package from the snapshot
# its Dockerfile names, and removes the base image's PPA source before apt
# runs; it cannot see what the base image lists. A package step that runs
# before the snapshot is set installs from the live archive, which keeps only
# the newest version of each package in each pocket, so a build without a
# layer cache fails once a pinned update is replaced; a PPA's snapshot stops
# resolving within weeks, and apt-get update then fails. The check reads the
# Dockerfile, without Docker. It requires a snapshot id declared after FROM, a
# later step giving it to apt, a step removing the PPA source, and no apt step
# before either of those, and it must refuse a copy that loses any one of them.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The number of the first line matching $2 in the Dockerfile $1, comments left
# out; empty when there is none.
first_line() {
  grep -n -E "$2" "$1" | grep -v -E '^[0-9]+:[[:space:]]*#' | head -n 1 | cut -d: -f1 || true
}

# Fails, saying why, unless the Dockerfile $1 names a snapshot after its FROM,
# where its steps can read it, and sets it and removes the base image's PPA
# source before any step that runs apt.
check() {
  local snapshot from argument setting removal apt
  snapshot=$(sed -n -E 's/^ARG UBUNTU_SNAPSHOT=(.*)$/\1/p' "$1")
  [[ $snapshot =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || {
    echo "no ARG UBUNTU_SNAPSHOT names a snapshot, such as 20261024T000000Z" >&2
    return 1
  }
  from=$(first_line "$1" '^FROM ')
  argument=$(first_line "$1" '^ARG UBUNTU_SNAPSHOT=')
  setting=$(first_line "$1" 'APT::Snapshot.*UBUNTU_SNAPSHOT.*/etc/apt/apt\.conf\.d/')
  removal=$(first_line "$1" '(^|[[:space:]])rm [^#]*/etc/apt/sources\.list\.d/')
  # apt or apt-get as a command, by name or from a bin directory, in a shell
  # step or Docker's exec form.
  apt=$(first_line "$1" '(^|[^[:alnum:]_/-]|/s?bin/)apt(-get)?[[:space:]"]')
  [[ -n $setting ]] || {
    echo "no step writes UBUNTU_SNAPSHOT into apt's configuration" >&2
    return 1
  }
  ((from < argument && argument < setting)) || {
    echo "the snapshot is declared on line $argument, which must be after FROM on line $from and before line $setting sets it" >&2
    return 1
  }
  [[ -z $apt ]] || ((setting < apt)) || {
    echo "line $apt runs apt before line $setting sets the snapshot" >&2
    return 1
  }
  [[ -n $removal ]] || {
    echo "no step removes the base image's PPA source from /etc/apt/sources.list.d" >&2
    return 1
  }
  [[ -z $apt ]] || ((removal < apt)) || {
    echo "line $apt runs apt before line $removal removes the PPA source" >&2
    return 1
  }
}

# Fails unless the copy in $work, which has $1, is refused for saying $2.
refused() {
  if check "$work/Dockerfile" 2>"$work/reason"; then
    echo "A Dockerfile with $1 passed the check" >&2
    exit 1
  fi
  grep -qF "$2" "$work/reason" || {
    echo "A Dockerfile with $1 was refused for another reason: $(<"$work/reason")" >&2
    exit 1
  }
}

# Writes the Dockerfile to $work with the step $1 added before the snapshot.
with_step_first() {
  sed -E "/^USER root\$/a\\
$1" "$here/Dockerfile" >"$work/Dockerfile"
}

# Writes the Dockerfile to $work with its removal of the PPA source taken out
# ("none") or moved to the end ("last").
with_ppa_removal() {
  sed -E 's#^RUN rm /etc/apt/sources\.list\.d/[^ ]+ \\$#RUN true \\#' "$here/Dockerfile" >"$work/Dockerfile"
  [[ $1 != last ]] || grep -E '^RUN rm /etc/apt/sources\.list\.d/' "$here/Dockerfile" | sed -E 's/ \\$//' >>"$work/Dockerfile"
}

# Writes the Dockerfile to $work with its snapshot declared first or last.
with_snapshot_declared() {
  local declaration rest
  declaration=$(grep -E '^ARG UBUNTU_SNAPSHOT=' "$here/Dockerfile")
  rest=$(grep -v -E '^ARG UBUNTU_SNAPSHOT=' "$here/Dockerfile")
  if [[ $1 == first ]]; then printf '%s\n%s\n' "$declaration" "$rest"; else printf '%s\n%s\n' "$rest" "$declaration"; fi >"$work/Dockerfile"
}

check "$here/Dockerfile" || {
  echo "infra/ci-runner/Dockerfile does not install its packages from its snapshot" >&2
  exit 1
}

grep -v -E 'APT::Snapshot' "$here/Dockerfile" >"$work/Dockerfile"
refused "a snapshot it never gives apt" "no step writes UBUNTU_SNAPSHOT"

with_step_first 'RUN apt-get update && apt-get install -y --no-install-recommends jq'
refused "a package step before its snapshot" "sets the snapshot"

with_step_first 'RUN ["apt-get", "install", "-y", "jq"]'
refused "a package step in exec form before its snapshot" "sets the snapshot"

with_step_first 'RUN ["/usr/bin/apt-get", "install", "-y", "jq"]'
refused "a package step by apt-get's full path before its snapshot" "sets the snapshot"

with_ppa_removal none
refused "the base image's PPA source kept" "no step removes the base image's PPA source"

with_ppa_removal last
refused "the base image's PPA source removed after apt runs" "removes the PPA source"

sed -E 's/^(ARG UBUNTU_SNAPSHOT=).*/\1latest/' "$here/Dockerfile" >"$work/Dockerfile"
refused "a snapshot id that names no moment" "names a snapshot"

with_snapshot_declared first
refused "its snapshot declared before FROM" "must be after FROM"

with_snapshot_declared last
refused "its snapshot declared after the step that sets it" "sets it"

echo "The runner image installs its Ubuntu packages from snapshot $(sed -n -E 's/^ARG UBUNTU_SNAPSHOT=(.*)$/\1/p' "$here/Dockerfile")"
