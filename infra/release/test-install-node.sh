#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks install-node.sh against a stand-in for curl, which records the URL
# it is asked for and writes a Node archive made here, in place of
# nodejs.org's, whose npm records its arguments. The script runs from a copy
# of this repository's layout whose Dockerfile pins that archive. Nothing
# reaches the network.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
repository=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  echo "$*" >&2
  exit 1
}

# A Node archive of the stand-in version, whose bin/npm records its arguments.
version=1.2.3
mkdir -p "$work/archive/node-v$version-linux-x64/bin" "$work/bin" "$work/repo/infra/release" "$work/repo/infra/ci-runner"
# shellcheck disable=SC2016 # the stand-in's own expansions, not this shell's
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >"$FAKE_LOG/npm"\n' >"$work/archive/node-v$version-linux-x64/bin/npm"
chmod +x "$work/archive/node-v$version-linux-x64/bin/npm"
tar -cJf "$work/node.tar.xz" -C "$work/archive" "node-v$version-linux-x64"
sum=$(sha256sum "$work/node.tar.xz")
sum=${sum%% *}
# curl, writing that archive to the file -o names, or failing with FAKE_CURL_FAILS set.
# shellcheck disable=SC2016 # the stand-in's own expansions, not this shell's
printf '#!/usr/bin/env bash
echo "${!#}" >>"$FAKE_LOG/urls"
[[ -z ${FAKE_CURL_FAILS:-} ]] || exit 22
for ((i = 1; i < $#; i++)); do
  j=$((i + 1))
  if [[ ${!i} == -o ]]; then cp "$FAKE_ARCHIVE" "${!j}"; fi
done
' >"$work/bin/curl"
chmod +x "$work/bin/curl"
ln -s "$here/install-node.sh" "$here/install-node-runtime.sh" "$work/repo/infra/release/"
# The Dockerfile's pins, with <sha256> as Node's.
dockerfile() { # <sha256>
  printf 'FROM ubuntu\nARG NODE_VERSION=%s\nARG NODE_SHA256=%s\nARG PNPM_VERSION="4.5.6"\n' "$version" "$1" \
    >"$work/repo/infra/ci-runner/Dockerfile"
}

run() { # [<script>]
  rm -rf "$work/log" "$work/temp"
  mkdir "$work/log" "$work/temp"
  : >"$work/log/path"
  PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ARCHIVE=$work/node.tar.xz RUNNER_TEMP=$work/temp \
    GITHUB_PATH=$work/log/path bash "${1:-$work/repo/infra/release/install-node.sh}" >"$work/stdout" 2>"$work/stderr"
}
refused() { # <the case> [<what the refusal says>]
  if run; then fail "Not refused: $1"; fi
  [[ -z ${2:-} ]] || grep -qF -- "$2" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$2\": $1"
  }
  [[ ! -s $work/log/path && ! -e $work/log/npm ]] || fail "Something was installed: $1"
}

# Node as pinned, on the job's PATH, with pnpm of the pinned version.
dockerfile "$sum"
run || {
  cat "$work/stderr" >&2
  fail "Refused: an archive of the pinned SHA-256"
}
[[ $(<"$work/log/urls") == "https://nodejs.org/dist/v$version/node-v$version-linux-x64.tar.xz" ]] ||
  fail "Another URL than the pinned version's was asked for: $(<"$work/log/urls")"
[[ $(<"$work/log/path") == "$work/temp/node/bin" ]] || fail "Node's folder was not put on the job's PATH"
[[ $(paste -sd ' ' "$work/log/npm") == "install --global --prefix $work/temp/node pnpm@4.5.6" ]] ||
  fail "pnpm was not installed at the pinned version into Node's folder: $(paste -sd ' ' "$work/log/npm")"

# The publishing job uses the same pinned archive without running npm.
rm "$work/log/npm"
PATH=$work/bin:$PATH FAKE_LOG=$work/log FAKE_ARCHIVE=$work/node.tar.xz \
  bash "$work/repo/infra/release/install-node-runtime.sh" "$work/node-only" >/dev/null
[[ -x $work/node-only/bin/npm ]] || fail "Node-only setup did not unpack the pinned archive"
[[ ! -e $work/log/npm ]] || fail "Node-only setup ran npm"

# Refusals, with nothing installed.
dockerfile "$(printf '0%.0s' {1..64})"
refused "an archive of another SHA-256" "computed checksum did NOT match"
dockerfile "$sum"
FAKE_CURL_FAILS=1 refused "a failed download"
printf 'FROM ubuntu\nARG NODE_VERSION=%s\n' "$version" >"$work/repo/infra/ci-runner/Dockerfile"
refused "a Dockerfile with no SHA-256 or pnpm" "pins no pnpm version this reads"
dockerfile "$sum"
if RUNNER_TEMP='' bash "$work/repo/infra/release/install-node.sh" 2>"$work/stderr"; then fail "Not refused: outside a job"; fi
grep -qF "RUNNER_TEMP and GITHUB_PATH are not set" "$work/stderr" || fail "Refused outside a job without saying why"

# This repository's Dockerfile: its pins are read, and the version it pins is the one asked for.
image_version=$(sed -n 's/^ARG NODE_VERSION=//p' "$repository/infra/ci-runner/Dockerfile")
FAKE_CURL_FAILS=1 run "$here/install-node.sh" && fail "Not refused: a failed download of this repository's pin"
[[ $(<"$work/log/urls") == "https://nodejs.org/dist/v$image_version/node-v$image_version-linux-x64.tar.xz" ]] ||
  fail "This repository's pinned Node, $image_version, was not the one asked for: $(<"$work/log/urls")"

echo "install-node.sh: every case passed"
