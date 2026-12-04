#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests check.sh: that it passes on the SDK as it is, and fails, saying why, on
# a copy whose wheel would hold a module the SDK does not own, as a copied
# dependency's would be, on one whose source distribution would hold a file
# not its own, on one whose archives would leave out its NOTICE, and on one
# whose source imports a module it does not declare while a pytest option
# and a hook keep the test that refuses it from running, and on one whose
# source imports a module the newest Python no longer has. Each runs check.sh
# in a copy of this folder, so that the SDK's own files are never changed.
#
# usage: test-check.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# copy <name>: a copy of the SDK's sources and project, without its environment.
copy() {
  mkdir "$work/$1"
  cp -R "$here/src" "$here/tests" "$here/pyproject.toml" "$here/uv.lock" "$here/README.md" "$here/LICENSE" \
    "$here/NOTICE" "$here/check.sh" "$work/$1/"
}

# refused <name> <said>...: check.sh fails in the copy <name>, and its output
# holds each <said>. Its output is left in `output`.
output=
refused() {
  local name=$1 said status=0
  shift
  output=$(cd "$work/$name" && UV_PROJECT_ENVIRONMENT="$work/$name/.venv" bash check.sh 2>&1) || status=$?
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
  "The package does not import as installed from the wheel on Python 3.15." \
  "The package does not import as installed from the source archive on Python 3.15."
if [[ $output == *"on Python 3.10."* ]]; then
  echo "check.sh refused an-import-gone-from-the-newest on Python 3.10, where it imports:" >&2
  echo "$output" >&2
  exit 1
fi

echo "check.sh passes the SDK and refuses a copied module, a stray file, a dropped NOTICE, an undeclared import a pytest option and hook keep untested, and an import the newest Python does not have"
