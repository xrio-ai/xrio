#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only

# shellcheck disable=SC2034 # The calling scripts read the parsed versions.
# Parse one release tag into the registry versions and, for nightly tags, its UTC date.
read_package_tag() {
  local pattern='^v([0-9]+\.[0-9]+\.[0-9]+)(-next\.([0-9]{8}))?$'
  [[ $1 =~ $pattern ]] || return 1
  npm_version=${BASH_REMATCH[1]}${BASH_REMATCH[2]}
  python_version=${BASH_REMATCH[1]}
  nightly_date=${BASH_REMATCH[3]}
  if [[ -n $nightly_date ]]; then
    [[ $nightly_date != 0* ]] || return 1
    local utc_date=${nightly_date:0:4}-${nightly_date:4:2}-${nightly_date:6:2}
    node -e '
      const [version, date] = process.argv.slice(1)
      const canonical = version.split(".").every((part) =>
        Number.isSafeInteger(Number(part)) && String(Number(part)) === part)
      const midnight = new Date(date + "T00:00:00Z")
      const validDate = Number.isFinite(midnight.valueOf()) && midnight.toISOString().slice(0, 10) === date
      process.exit(canonical && validDate ? 0 : 1)
    ' "$python_version" "$utc_date" || return 1
    python_version+=.dev$nightly_date
  fi
}
