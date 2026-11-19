#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks where fetch-location-database.sh saves DB-IP Lite City when given no
# file: the folder for an application's caches that the xrio command reads by
# default, on macOS and on Linux with each kind of XDG_CACHE_HOME. A stand-in
# uname reports the system, and a stand-in curl serves a small database.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() {
  cat "$work/stderr" >&2 2>/dev/null || true
  echo "$*" >&2
  exit 1
}

mkdir -p "$work/bin"
cat >"$work/bin/uname" <<'EOF'
#!/usr/bin/env bash
[[ $1 == -s ]] && echo "$XRIO_TEST_SYSTEM"
EOF
# Writes a gzip of a few bytes to --output and answers 200, as DB-IP does.
cat >"$work/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
while (($# > 1)); do
  if [[ $1 == --output ]]; then output=$2; fi
  shift
done
printf 'database' | gzip >"$output"
printf 200
EOF
chmod +x "$work/bin/uname" "$work/bin/curl"

# Runs the script on `system` with XDG_CACHE_HOME as given, or unset with
# "unset", and checks that it saved the database at `expected`: a path
# relative to the home folder, unless it is absolute.
check() {
  local system=$1 cache_home=$2 expected=$3 home
  home=$(mktemp -d "$work/home.XXXXXX")
  local environment=(HOME="$home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM="$system")
  [[ $cache_home == unset ]] || environment+=(XDG_CACHE_HOME="$cache_home")
  (cd "$home" && env -i "${environment[@]}" bash "$here/fetch-location-database.sh" >"$work/stdout" 2>"$work/stderr") ||
    fail "$system with XDG_CACHE_HOME=$cache_home: the script failed"
  local saved=$home/$expected
  [[ $expected != /* ]] || saved=$expected
  [[ -f $saved && $(<"$saved") == database ]] ||
    fail "$system with XDG_CACHE_HOME=$cache_home: nothing at $expected; $(find "$home" "$work/elsewhere" -name '*.mmdb' 2>/dev/null)"
}

check Darwin unset 'Library/Caches/xrio/dbip-city-lite.mmdb'
check Darwin "$work/elsewhere" 'Library/Caches/xrio/dbip-city-lite.mmdb'
[[ ! -e $work/elsewhere ]] || fail "on macOS, the script used XDG_CACHE_HOME"
check Linux "$work/elsewhere" "$work/elsewhere/xrio/dbip-city-lite.mmdb"
check Linux unset '.cache/xrio/dbip-city-lite.mmdb'
check Linux '' '.cache/xrio/dbip-city-lite.mmdb'
check Linux cache '.cache/xrio/dbip-city-lite.mmdb'
echo "fetch-location-database.sh saves where the xrio command looks."
