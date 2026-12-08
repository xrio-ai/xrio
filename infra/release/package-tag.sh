#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

# shellcheck source=nightly-date.sh
source "$(dirname "${BASH_SOURCE[0]}")/nightly-date.sh"

# shellcheck disable=SC2034 # The calling scripts read the parsed versions.
# Parse one release tag into the registry versions and, for nightly tags, its UTC date.
read_package_tag() {
  local pattern='^v([0-9]+\.[0-9]+\.[0-9]+)(-next\.([0-9]{8}))?$'
  [[ $1 =~ $pattern ]] || return 1
  npm_version=${BASH_REMATCH[1]}${BASH_REMATCH[2]}
  python_version=${BASH_REMATCH[1]}
  nightly_date=${BASH_REMATCH[3]}
  if [[ -n $nightly_date ]]; then
    valid_nightly_date "$nightly_date" || return 1
    node -e '
      const canonical = process.argv[1].split(".").every((part) =>
        Number.isSafeInteger(Number(part)) && String(Number(part)) === part)
      process.exit(canonical ? 0 : 1)
    ' "$python_version" || return 1
    python_version+=.dev$nightly_date
  fi
}
