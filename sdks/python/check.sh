#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Checks the Python SDK as CI does, but for its tests, which need an Engine:
# its format, lint and types on the oldest Python it supports, then its
# package. The package is built as PyPI would take it, checked with twine,
# each archive held to the SDK's own files, and installed with the locked
# versions of its dependencies in an environment of its own, from which it
# imports with its type information. uv must be on PATH, with the Pythons it
# names.
#
# usage: check.sh
set -euo pipefail
cd "$(dirname "$0")"
oldest=3.10
uv=(uv run --locked --python "$oldest")

"${uv[@]}" ruff format --check .
"${uv[@]}" ruff check .
"${uv[@]}" mypy

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
uv build --quiet --out-dir "$work/dist"
"${uv[@]}" twine check --strict "$work"/dist/*

# Each archive holds the SDK's own files and nothing else: no test, and no
# file of a dependency, which a user's installer fetches from its own
# publisher under its own license, so that none is ever bundled by mistake.
wheel=("$work"/dist/*.whl)
sdist=("$work"/dist/*.tar.gz)
version=$(uv version --short)
# The SDK's own modules, named one by one, so that a module copied into the
# package, as a dependency's would be, is no module of its own: add a module
# here when the package gains one.
modules=$(printf 'xrio/%s\n' __init__.py _client.py _errors.py _key_file.py _models.py _server_events.py py.typed)
expected_wheel=$(
  echo "$modules"
  printf '%s\n' "xrio-$version.dist-info/"{licenses/LICENSE,METADATA,RECORD,WHEEL}
)
# uv_build writes the project's pyproject.toml normalized, and keeps it as written beside it.
expected_sdist=$(
  while read -r module; do echo "xrio-$version/src/$module"; done <<< "$modules"
  printf '%s\n' "xrio-$version/"{LICENSE,PKG-INFO,README.md,pyproject.toml,pyproject.toml.orig}
)
# held <archive>: the archive's files, its directories left out, in byte order.
held() {
  "${uv[@]}" python -I -c '
import sys, tarfile, zipfile
path = sys.argv[1]
if path.endswith(".whl"):
    names = [name for name in zipfile.ZipFile(path).namelist() if not name.endswith("/")]
else:
    names = [member.name for member in tarfile.open(path).getmembers() if not member.isdir()]
print("\n".join(sorted(names)))
' "$1"
}
for archive in wheel sdist; do
  if [[ $archive == wheel ]]; then path=${wheel[0]} expected=$expected_wheel; else path=${sdist[0]} expected=$expected_sdist; fi
  if [[ $(held "$path") != "$(LC_ALL=C sort <<< "$expected")" ]]; then
    echo "The $archive holds other files than the SDK's own:" >&2
    diff <(LC_ALL=C sort <<< "$expected") <(held "$path") >&2 || true
    exit 1
  fi
done

uv export --quiet --locked --no-dev --no-emit-project --format requirements-txt --output-file "$work/locked.txt"
uv venv --quiet --python "$oldest" "$work/installed"
uv pip install --quiet --python "$work/installed" --require-hashes -r "$work/locked.txt"
uv pip install --quiet --python "$work/installed" --no-deps "${wheel[0]}"
(
  cd "$work"
  installed/bin/python -I -c '
import sys
from importlib.resources import files
from pathlib import Path
import xrio
assert Path(xrio.__file__).is_relative_to(Path(sys.argv[1]).resolve()), f"imported {xrio.__file__}"
assert files("xrio").joinpath("py.typed").is_file(), "the installed package has no py.typed"
' "$work/installed"
)
echo "The Python SDK's package is checked."
