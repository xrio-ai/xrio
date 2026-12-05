#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks where fetch-location-database.sh saves DB-IP Lite City when given no
# file: the folder for an application's caches that the xrio command reads by
# default, on macOS and on Linux with each kind of XDG_CACHE_HOME; and that
# --download keeps the file served as it came. A stand-in uname reports the
# system, and a stand-in curl serves a small database, a copy of which it
# leaves in $XRIO_TEST_SERVED.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# A TMPDIR with the setgid bit would give it to every folder made below, and the modes checked below would read 2700.
chmod g-s "$work"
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
cp "$output" "$XRIO_TEST_SERVED"
printf 200
EOF
chmod +x "$work/bin/uname" "$work/bin/curl"

# Runs the script on `system` with XDG_CACHE_HOME as given, or unset with
# "unset", and checks that it saved the database at `expected`: a path
# relative to the home folder, unless it is absolute.
check() {
  local system=$1 cache_home=$2 expected=$3 home
  home=$(mktemp -d "$work/home.XXXXXX")
  local environment=(HOME="$home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM="$system" XRIO_TEST_SERVED="$work/served")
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

# --download keeps the gzip file served, byte for byte, beside the database it unpacks.
home=$(mktemp -d "$work/home.XXXXXX")
run=(env -i HOME="$home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM=Linux XRIO_TEST_SERVED="$work/served")
"${run[@]}" bash "$here/fetch-location-database.sh" --download "$home/release/dbip.mmdb.gz" "$home/db.mmdb" \
  >"$work/stdout" 2>"$work/stderr" || fail "with --download: the script failed"
cmp -s "$work/served" "$home/release/dbip.mmdb.gz" || fail "with --download: the kept file is not the one served"
[[ $(<"$home/db.mmdb") == database ]] || fail "with --download: the database is not saved"
[[ -z $(find "$home" -name '.dbip-city-lite.*') ]] || fail "with --download: a partial file is left"
if "${run[@]}" bash "$here/fetch-location-database.sh" --download >"$work/stdout" 2>"$work/stderr"; then
  fail "--download without a file was taken"
fi
grep -q -- "--download needs a file" "$work/stderr" || fail "--download without a file: $(<"$work/stderr")"

# Under a umask that lets the group write, as many systems set, and, on Linux, under a default ACL that lets the group
# write, which the system applies in place of the umask: each folder the script makes, for the database or the kept
# file, above them too, is this user's alone, as `xrio browser update` asks of the database's; a folder already there
# is left as it is.
mode_of() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}
# Gives the folder `$1` a default ACL of rwx for its owner and group and r-x for others, as `setfacl -d -m
# g::rwx,o::rx` would, through the attribute Linux keeps it in, since CI's image has no setfacl.
group_writable_default_acl() {
  python3 -c '
import os, struct, sys
entries = ((0x01, 7), (0x04, 7), (0x20, 5))  # the owner, the group, others
acl = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", tag, perm, 0xFFFFFFFF) for tag, perm in entries)
os.setxattr(sys.argv[1], "system.posix_acl_default", acl)
' "$1"
}
cases=(umask)
[[ $(uname -s) != Linux ]] || cases+=("default ACL")
for case in "${cases[@]}"; do
  umask_home=$(mktemp -d "$work/home.XXXXXX")
  mkdir -m 775 "$umask_home/.cache" "$umask_home/release"
  chmod 775 "$umask_home"
  if [[ $case == "default ACL" ]]; then
    for folder in "$umask_home/.cache" "$umask_home/release"; do
      group_writable_default_acl "$folder" || fail "cannot give $folder a default ACL"
    done
  fi
  (umask 002 && env -i HOME="$umask_home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM=Linux XRIO_TEST_SERVED="$work/served" \
    bash "$here/fetch-location-database.sh" --download "$umask_home/release/dbip/kept/kept.mmdb.gz" \
    >"$work/stdout" 2>"$work/stderr") || fail "under a group-writable $case: the script failed"
  [[ $(<"$umask_home/.cache/xrio/dbip-city-lite.mmdb") == database ]] ||
    fail "under a group-writable $case: the database is not saved"
  for made in .cache/xrio release/dbip release/dbip/kept; do
    [[ $(mode_of "$umask_home/$made") == 700 ]] ||
      fail "under a group-writable $case: $made, which the script made, is $(mode_of "$umask_home/$made")"
  done
  for kept in "" .cache release; do
    [[ $(mode_of "$umask_home/$kept") == 775 ]] ||
      fail "under a group-writable $case: ~/$kept, which was there, is $(mode_of "$umask_home/$kept")"
  done
done

# Folders whose names end in a newline, each made as named, for the database and for the kept file.
names_home=$(mktemp -d "$work/home.XXXXXX")
newline='
'
cache="$names_home/cache$newline"
env -i HOME="$names_home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM=Linux XRIO_TEST_SERVED="$work/served" \
  bash "$here/fetch-location-database.sh" --download "$cache/kept$newline/kept.mmdb.gz" "$cache/xrio$newline/db.mmdb" \
  >"$work/stdout" 2>"$work/stderr" || fail "with folder names that end in a newline: the script failed"
[[ $(<"$cache/xrio$newline/db.mmdb") == database ]] || fail "with folder names that end in a newline: no database"
cmp -s "$work/served" "$cache/kept$newline/kept.mmdb.gz" || fail "with folder names that end in a newline: no kept file"
for made in "$cache" "$cache/xrio$newline" "$cache/kept$newline"; do
  [[ $(mode_of "$made") == 700 ]] || fail "with folder names that end in a newline: a folder made is $(mode_of "$made")"
done

# A folder that cannot be made is refused with mkdir's own reason, before anything is downloaded.
rm -f "$work/served"
touch "$names_home/file"
if env -i HOME="$names_home" PATH="$work/bin:$PATH" XRIO_TEST_SYSTEM=Linux XRIO_TEST_SERVED="$work/served" \
  bash "$here/fetch-location-database.sh" "$names_home/file/xrio/db.mmdb" >"$work/stdout" 2>"$work/stderr"; then
  fail "a folder that cannot be made was taken"
fi
grep -q "cannot make the folder $names_home/file: .*File exists" "$work/stderr" ||
  fail "a folder that cannot be made: $(<"$work/stderr")"
[[ ! -e $work/served ]] || fail "a folder that cannot be made: the database was downloaded"

# Refused before anything is downloaded: --download as the database's own file, by its path or through a link, or as a
# folder. A CDPATH the caller sets reaches the script.
refused() {
  local why=$1
  shift
  rm -f "$work/served"
  if "${run[@]}" ${CDPATH:+"CDPATH=$CDPATH"} bash "$here/fetch-location-database.sh" "$@" >"$work/stdout" \
    2>"$work/stderr"; then
    fail "$* was taken"
  fi
  grep -q -- "$why" "$work/stderr" || fail "$*: $(<"$work/stderr")"
  [[ ! -e $work/served ]] || fail "$*: the database was downloaded"
}
refused "names the database's own file" --download "$home/db.mmdb" "$home/db.mmdb"
ln -s "$home" "$work/home-link"
refused "names the database's own file" --download "$work/home-link/db.mmdb" "$home/db.mmdb"
refused "names a folder" --download "$home/release" "$home/db.mmdb"
# On a first fetch, with neither file there yet: through a link; relative paths with CDPATH set, which a `cd` would
# search; and a file inside the database's own path.
ln -s "$home/release" "$work/release-link"
refused "names the database's own file" --download "$work/release-link/fresh.mmdb" "$home/release/fresh.mmdb"
(cd "$home" && CDPATH=$home refused "names the database's own file" --download release/fresh.mmdb "$home/release/fresh.mmdb")
(cd "$home" && refused "inside the database's own path" --download fresh.mmdb/original.mmdb.gz fresh.mmdb)
refused "is a folder" "$home/release"
[[ ! -e $home/fresh.mmdb && ! -e $home/release/fresh.mmdb ]] || fail "a refused run made a file or a folder"
# A `.` or `..` folder in either path, in an empty folder: through `staging` once made, the first would keep both
# files at db.mmdb, and the second make db.mmdb a folder.
empty=$(mktemp -d "$work/empty.XXXXXX")
dots="holds a . or .. folder: write the path without one"
(cd "$empty" && refused "$dots" --download staging/../db.mmdb db.mmdb)
(cd "$empty" && refused "$dots" --download staging/../db.mmdb/original.mmdb.gz db.mmdb)
(cd "$empty" && refused "$dots" --download kept.mmdb.gz staging/../db.mmdb)
(cd "$empty" && refused "$dots" --download ./kept.mmdb.gz db.mmdb)
(cd "$empty" && refused "$dots" staging/.)
# The database inside --download's path, which would make the kept file's path a folder and keep the file inside it,
# as written and with a name that ends in a newline.
inside="the database's path is inside --download's own path"
(cd "$empty" && refused "$inside" --download kept.mmdb.gz kept.mmdb.gz/db.mmdb)
(cd "$empty" && refused "$inside" --download "kept.mmdb.gz$newline" "kept.mmdb.gz$newline/db.mmdb")
# A relative path that starts with `-`, which a command the script runs would read as an option.
dash="starts with -, which the commands this script runs read as an option"
(cd "$empty" && refused "$dash" -db.mmdb)
(cd "$empty" && refused "$dash" -/db.mmdb)
(cd "$empty" && refused "$dash" --download -/kept.mmdb.gz db.mmdb)
[[ -z $(ls -A "$empty") ]] || fail "a refused run made a file or a folder: $(ls -A "$empty")"
# A database whose name ends in a newline, beside a link to a folder named as it is without the newline: a kept file
# inside the database's path is refused as such, and not read as a file inside the folder the link names.
linked=$(mktemp -d "$work/linked.XXXXXX")
mkdir "$linked/folder"
ln -s folder "$linked/db.mmdb"
(cd "$linked" && refused "inside the database's own path" --download "db.mmdb$newline/kept.mmdb.gz" "db.mmdb$newline")
[[ $(ls -A "$linked") == "db.mmdb${newline}folder" && -z $(ls -A "$linked/folder") ]] ||
  fail "a database name that ends in a newline: a refused run made a file or a folder"
# Two folders there already, whose names differ by a trailing newline alone, hold two files: each is kept where named.
pair=$(mktemp -d "$work/pair.XXXXXX")
mkdir "$pair/d" "$pair/d$newline"
"${run[@]}" bash "$here/fetch-location-database.sh" --download "$pair/d$newline/db.mmdb" "$pair/d/db.mmdb" \
  >"$work/stdout" 2>"$work/stderr" || fail "with folders that differ by a trailing newline: the script failed"
[[ $(<"$pair/d/db.mmdb") == database ]] || fail "with folders that differ by a trailing newline: no database"
cmp -s "$work/served" "$pair/d$newline/db.mmdb" || fail "with folders that differ by a trailing newline: no kept file"
echo "fetch-location-database.sh saves where the xrio command looks, and keeps the download where asked."
