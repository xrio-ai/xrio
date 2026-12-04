#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests check.sh: that it passes on the SDK as it is, and fails, saying why, on
# a copy whose wheel would hold a module the SDK does not own, as a copied
# dependency's would be, on one whose source distribution would hold a file
# not its own, on one whose archives would leave out its NOTICE, and on one
# whose source imports a module it does not declare while a pytest option
# and a hook keep the test that refuses it from running, on one whose source
# imports a module the newest Python no longer has, on one whose build
# backend the newest Python does not get, and, through a stand-in for uv, on a
# wheel whose metadata leaves out a dependency and on a source archive whose
# wheel does not import on the newest Python; and that check.sh's Pythons are
# the runner image's oldest and newest. Each case runs check.sh in a copy of
# this folder, so that the SDK's own files are never changed.
#
# usage: test-check.sh
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The real uv, found once, before any PATH below puts the stand-in first: a
# lookup made after that finds the stand-in, which would then run itself.
real_uv=$(command -v uv) || real_uv=
if [[ $real_uv != /* ]]; then
  echo "uv is not an executable on PATH" >&2
  exit 1
fi

# copy <name>: a copy of the SDK's sources and project, without its environment.
copy() {
  mkdir "$work/$1"
  cp -R "$here/src" "$here/tests" "$here/pyproject.toml" "$here/uv.lock" "$here/README.md" "$here/LICENSE" \
    "$here/NOTICE" "$here/check.sh" "$here/check_package.py" "$work/$1/"
}

# A stand-in for uv, put first on PATH for a case that sets `wheel_edit`: it
# runs the real uv, then, after a build, changes the wheel that build wrote,
# as a build backend that writes what the source does not say would. No change
# to the SDK's own files can make the two builds' wheels differ, since `uv
# build` builds its wheel from the source archive. `release-metadata` drops
# httpx from the metadata of the wheel built from the project, and
# `source-on-3.15` adds an import of imghdr, which Python 3.15 does not have,
# to the wheel the source archive is built into on Python 3.15. Each edit
# fails when it finds nothing to change. It refuses to run when the uv it is
# given is itself, which would start one more of it for each call, without
# end.
mkdir "$work/bin"
cat > "$work/bin/uv" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${XRIO_TEST_REAL_UV-} -ef ${BASH_SOURCE[0]} ]]; then
  echo "uv stand-in: XRIO_TEST_REAL_UV names the stand-in itself, not the real uv" >&2
  exit 2
fi
"$XRIO_TEST_REAL_UV" "$@"
[[ ${1-} == build ]] || exit 0
out= python= pep517=false
arguments=("$@")
for ((i = 0; i < ${#arguments[@]}; i++)); do
  case ${arguments[i]} in
    --out-dir) out=${arguments[i + 1]} ;;
    --python) python=${arguments[i + 1]} ;;
    --force-pep517) pep517=true ;;
  esac
done
case $XRIO_TEST_WHEEL_EDIT in
  release-metadata) [[ $pep517 == false ]] || exit 0 ;;
  source-on-3.15) [[ $pep517 == true && $python == 3.15 ]] || exit 0 ;;
esac
wheels=("$out"/*.whl)
exec python3 -I "$XRIO_TEST_WHEEL_EDITOR" "$XRIO_TEST_WHEEL_EDIT" "${wheels[0]}"
EOF
chmod +x "$work/bin/uv"
# The edited file's line in the wheel's RECORD gets its new hash and size, as
# a build backend's own RECORD would give them, so that the edited wheel
# stays one an installer that checks RECORD takes.
cat > "$work/edit-wheel.py" <<'EOF'
import base64
import csv
import hashlib
import io
import os
import sys
import zipfile

edit, path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(path) as wheel:
    entries = [(info, wheel.read(info)) for info in wheel.infolist()]
edited: dict[str, bytes] = {}
for info, data in entries:
    if edit == "release-metadata" and info.filename.endswith(".dist-info/METADATA"):
        lines = data.decode().splitlines(keepends=True)
        kept = [line for line in lines if not line.startswith("Requires-Dist: httpx")]
        if kept != lines:
            edited[info.filename] = "".join(kept).encode()
    elif edit == "source-on-3.15" and info.filename == "xrio/__init__.py":
        edited[info.filename] = data + b"\nimport imghdr\n"
if not edited:
    sys.exit(f"{path}: nothing to change for {edit}")
recorded: set[str] = set()
with zipfile.ZipFile(f"{path}.new", "w", zipfile.ZIP_DEFLATED) as wheel:
    for info, data in entries:
        data = edited.get(info.filename, data)
        if info.filename.endswith(".dist-info/RECORD"):
            rows = list(csv.reader(io.StringIO(data.decode())))
            for row in rows:
                if row and row[0] in edited:
                    new = edited[row[0]]
                    digest = base64.urlsafe_b64encode(hashlib.sha256(new).digest()).rstrip(b"=").decode()
                    row[1:3] = [f"sha256={digest}", str(len(new))]
                    recorded.add(row[0])
            text = io.StringIO()
            csv.writer(text, lineterminator="\n").writerows(rows)
            data = text.getvalue().encode()
        wheel.writestr(info, data)
if recorded != edited.keys():
    sys.exit(f"{path}: RECORD does not list {sorted(edited.keys() - recorded)}")
os.replace(f"{path}.new", path)
EOF

# The stand-in refuses, in one line, a XRIO_TEST_REAL_UV that names itself,
# by its own path, through a link, and as `command -v uv` finds it once the
# stand-in is first on PATH. Each call is bounded in time, so that a stand-in
# that does run itself stops within seconds.
ln -s "$work/bin/uv" "$work/uv-link"
for given in "$work/bin/uv" "$work/uv-link" "$(PATH="$work/bin:$PATH" command -v uv)"; do
  status=0
  said=$(XRIO_TEST_REAL_UV=$given timeout -k 1 2 "$work/bin/uv" --version 2>&1) || status=$?
  if ((status != 2)) || [[ $said != "uv stand-in: XRIO_TEST_REAL_UV names the stand-in itself, not the real uv" ]]; then
    echo "the stand-in for uv, given $given as the real uv, exited $status (124 or 137: it ran itself until stopped) and said:" >&2
    echo "$said" >&2
    exit 1
  fi
done

# refused <name> <said>...: check.sh fails in the copy <name>, and its output
# holds each <said>. Its output is left in `output`. With `wheel_edit` set,
# check.sh runs with the stand-in for uv making that edit.
output=
wheel_edit=
refused() {
  local name=$1 said status=0 path=$PATH
  shift
  if [[ -n $wheel_edit ]]; then path="$work/bin:$PATH"; fi
  output=$(
    cd "$work/$name" \
      && PATH=$path XRIO_TEST_REAL_UV=$real_uv XRIO_TEST_WHEEL_EDIT=$wheel_edit \
        XRIO_TEST_WHEEL_EDITOR="$work/edit-wheel.py" UV_PROJECT_ENVIRONMENT="$work/$name/.venv" bash check.sh 2>&1
  ) || status=$?
  if ((status == 0)); then
    echo "check.sh passed $name, which it must refuse" >&2
    exit 1
  fi
  for said in "$@"; do
    if [[ $output != *"$said"* ]]; then
      echo "check.sh refused $name, but its output does not say \"$said\":" >&2
      echo "$output" >&2
      exit 1
    fi
  done
}

# not_said <name> <text>...: the output check.sh gave the copy <name> holds no <text>.
not_said() {
  local name=$1 text
  shift
  for text in "$@"; do
    if [[ $output == *"$text"* ]]; then
      echo "check.sh refused $name, and its output says \"$text\", which it must not:" >&2
      echo "$output" >&2
      exit 1
    fi
  done
}

copy as-it-is
(cd "$work/as-it-is" && UV_PROJECT_ENVIRONMENT="$work/as-it-is/.venv" bash check.sh > /dev/null)

copy a-copied-module
printf '# SPDX-License-Identifier: MIT\n"""A dependency, copied in."""\n' > "$work/a-copied-module/src/xrio/vendored.py"
refused a-copied-module "The wheel holds other files than the SDK's own"

copy a-stray-file
printf '\n[tool.uv.build-backend]\nsource-include = ["tests/conftest.py"]\n' >> "$work/a-stray-file/pyproject.toml"
refused a-stray-file "The sdist holds other files than the SDK's own"

# A project that names its LICENSE alone among its license files, as it
# did before it had a NOTICE.
copy a-dropped-notice
project="$work/a-dropped-notice/pyproject.toml"
sed 's/^license-files = .*/license-files = ["LICENSE"]/' "$project" > "$project.new"
mv "$project.new" "$project"
grep -qx 'license-files = \["LICENSE"\]' "$project"
refused a-dropped-notice "The wheel holds other files than the SDK's own"

# An undeclared import, anyio, which only httpx requires, with the test that
# refuses it deselected through `addopts` and skipped by a hook in
# conftest.py: check.sh runs that test by name, with `addopts` cleared and
# conftest.py not loaded as a plugin, so neither can keep it from running.
copy a-deselected-test
python3 -I - "$work/a-deselected-test" <<'EOF'
import pathlib
import sys

copy = pathlib.Path(sys.argv[1])


def change(path: pathlib.Path, old: str, new: str) -> None:
    """Replaces `old` in the file at `path`, failing when it is not there, so that a case never runs unchanged."""
    text = path.read_text()
    if old not in text:
        sys.exit(f"{path} does not hold {old!r}")
    path.write_text(text.replace(old, new, 1))


client = copy / "src" / "xrio" / "_client.py"
change(client, "\nimport httpx\n", "\nimport anyio\nimport httpx\n")
change(client, "\nDEFAULT_TIMEOUT = ", "\n_CANCELLED = anyio.get_cancelled_exc_class\n\nDEFAULT_TIMEOUT = ")
deselect = '"--deselect=tests/test_package.py::test_imports_only_python_itself_and_what_it_declares", '
change(copy / "pyproject.toml", 'addopts = ["', f'addopts = [{deselect}"')
conftest = copy / "tests" / "conftest.py"
conftest.write_text(
    conftest.read_text()
    + "\n\ndef pytest_runtest_setup(item: pytest.Item) -> None:\n"
    + '    """Skips the test of what the source imports."""\n'
    + '    if item.name == "test_imports_only_python_itself_and_what_it_declares":\n'
    + '        pytest.skip("skipped by a hook")\n'
)
EOF
refused a-deselected-test "FAILED tests/test_package.py::test_imports_only_python_itself_and_what_it_declares"

# An import of imghdr, a module of Python's own until 3.13, which removed it:
# the lint, the types and the tests of what the source imports pass on the
# oldest Python, and the package imports there, but on the newest neither
# archive's install imports.
copy an-import-gone-from-the-newest
python3 -I - "$work/an-import-gone-from-the-newest" <<'EOF'
import pathlib
import sys

client = pathlib.Path(sys.argv[1]) / "src" / "xrio" / "_client.py"
text = client.read_text()
for old, new in (
    ("\nimport contextlib\n", "\nimport contextlib\nimport imghdr\n"),
    ("\nDEFAULT_TIMEOUT = ", "\n_IMAGE_TESTS = imghdr.tests\n\nDEFAULT_TIMEOUT = "),
):
    if old not in text:
        sys.exit(f"{client} does not hold {old!r}")
    text = text.replace(old, new, 1)
client.write_text(text)
EOF
refused an-import-gone-from-the-newest \
  "The wheel does not import as installed on Python 3.15." \
  "The source archive does not import as installed on Python 3.15."
not_said an-import-gone-from-the-newest "on Python 3.10."

# A build backend required only below Python 3.15: the wheel, built once,
# installs on both, while the source archive builds into a wheel on 3.10 and
# not on 3.15, where an installer finds no backend to build it with.
copy a-backend-gone-from-the-newest
project="$work/a-backend-gone-from-the-newest/pyproject.toml"
sed 's/^requires = \["uv_build>=0.13.10,<0.14"\]$/requires = ["uv_build>=0.13.10,<0.14; python_version < '\''3.15'\''"]/' "$project" > "$project.new"
mv "$project.new" "$project"
grep -qx 'requires = \["uv_build>=0.13.10,<0.14; python_version < '\''3.15'\''"\]' "$project"
refused a-backend-gone-from-the-newest "The source archive does not build into a wheel on Python 3.15."
not_said a-backend-gone-from-the-newest "The wheel " "on Python 3.10."

# A wheel whose metadata leaves out httpx, which the SDK imports, while the
# project and the lock still name it: installed with what its own metadata
# names, it does not import, on either Python, and the source archive's wheel,
# which names httpx, does.
copy a-wheel-without-a-dependency
wheel_edit=release-metadata
refused a-wheel-without-a-dependency \
  "The wheel does not import as installed on Python 3.10." \
  "The wheel does not import as installed on Python 3.15."
wheel_edit=
not_said a-wheel-without-a-dependency "The source archive "

# The wheel the source archive is built into on Python 3.15 imports imghdr,
# with the same files as the wheel: only the source archive's install on
# 3.15 does not import, which shows that it is that wheel, and not the one
# built from the project, that is installed for the source archive there.
copy a-source-wheel-broken-on-the-newest
wheel_edit=source-on-3.15
refused a-source-wheel-broken-on-the-newest "The source archive does not import as installed on Python 3.15."
wheel_edit=
not_said a-source-wheel-broken-on-the-newest "The wheel " "on Python 3.10."

# check.sh's Pythons are the oldest and the newest the runner image installs,
# so that a Python the image adds is one the check takes up.
image=$(sed -n 's/^ARG PYTHON_VERSIONS="\(.*\)"$/\1/p' "$here/../../infra/ci-runner/Dockerfile")
read -r -a versions <<< "$image"
if ((${#versions[@]} == 0)); then
  echo "infra/ci-runner/Dockerfile names no PYTHON_VERSIONS" >&2
  exit 1
fi
sorted=$(printf '%s\n' "${versions[@]%.*}" | sort -V)
for bound in oldest newest; do
  if [[ $bound == oldest ]]; then want=$(head -n 1 <<< "$sorted"); else want=$(tail -n 1 <<< "$sorted"); fi
  if ! grep -qx "$bound=$want" "$here/check.sh"; then
    echo "check.sh's $bound Python is not $want, the $bound the runner image installs ($image)" >&2
    exit 1
  fi
done

echo "check.sh passes the SDK and refuses a copied module, a stray file, a dropped NOTICE, an undeclared import a pytest option and hook keep untested, an import and a build backend the newest Python does not have, a wheel that leaves out a dependency and a source archive whose wheel does not import on the newest Python, and names the runner image's oldest and newest Python"
