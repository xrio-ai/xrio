#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Checks the Python SDK as CI does, but for its tests, which need an Engine:
# its format, lint and types on the oldest Python it supports, the tests of
# what its package imports and depends on, which need none, then its
# package. The package is built as PyPI would take it, checked with twine,
# each archive held to the SDK's own files, and each archive, the wheel and
# the source archive, installed as an installer would, with the dependencies
# it names held to the lock, in a new environment of its own, on the oldest
# Python the SDK supports and on the newest it is tested on, from which it
# imports with its type information and at the project's version. uv must be
# on PATH, with the Pythons it names.
#
# usage: check.sh
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
cd "$(dirname "$0")"
# The Pythons CI tests the SDK on, the oldest and the newest of the runner
# image's, which test-check.sh holds them to. uv never downloads one.
oldest=3.10
newest=3.15
uv=(uv run --locked --python "$oldest")

"${uv[@]}" ruff format --check .
"${uv[@]}" ruff check .
"${uv[@]}" mypy
# The tests of what the package imports and depends on, by name, with
# `addopts` cleared and `conftest.py` not loaded as a plugin, so that neither
# can deselect or skip them: they hold what the source imports, and what the
# SDK depends on, to what it declares and to the licenses it may take, and
# need nothing beyond this folder.
package_tests=(
  tests/test_package.py::test_depends_at_run_time_on_no_package_under_a_license_the_mit_sdk_cannot_take
  tests/test_package.py::test_refuses_a_license_off_the_list_and_a_requirement_with_extras
  tests/test_package.py::test_reads_each_import_and_each_way_to_import_by_name
  tests/test_package.py::test_holds_each_submodule_of_a_shared_namespace_to_the_distribution_that_holds_it
  tests/test_package.py::test_tells_installed_files_apart_by_folder_and_recorded_hash
  tests/test_package.py::test_counts_as_declared_only_what_the_license_test_follows
  tests/test_package.py::test_reads_the_sources_and_stubs_of_the_sdk
  tests/test_package.py::test_imports_only_python_itself_and_what_it_declares
)
"${uv[@]}" pytest -q -o addopts="" --noconftest -p no:cacheprovider "${package_tests[@]}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
uv build --quiet --out-dir "$work/dist"
"${uv[@]}" twine check --strict "$work"/dist/*

# Each archive holds the SDK's own files and nothing else: no test, and no
# file of a dependency, which a user's installer fetches from its own
# publisher under its own license, so that none is ever bundled by mistake.
# Among them are its LICENSE and NOTICE, so that an archive without either
# fails too.
wheel=("$work"/dist/*.whl)
sdist=("$work"/dist/*.tar.gz)
version=$(uv version --short)
# The SDK's own modules, named one by one, so that a module copied into the
# package, as a dependency's would be, is no module of its own: add a module
# here when the package gains one.
modules=$(printf 'xrio/%s\n' __init__.py _client.py _errors.py _key_file.py _models.py _server_events.py py.typed)
expected_wheel=$(
  echo "$modules"
  printf '%s\n' "xrio-$version.dist-info/"{licenses/LICENSE,licenses/NOTICE,METADATA,RECORD,WHEEL}
)
# uv_build writes the project's pyproject.toml normalized, and keeps it as written beside it.
expected_sdist=$(
  while read -r module; do echo "xrio-$version/src/$module"; done <<< "$modules"
  printf '%s\n' "xrio-$version/"{LICENSE,NOTICE,PKG-INFO,README.md,pyproject.toml,pyproject.toml.orig}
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

# Each archive is installed as a user's installer takes it, on each Python,
# into a new environment of its own. The source archive is built into a
# wheel there through PEP 517, by the build backend the archive names, fetched
# from the index into an environment of its own on that Python, as pip builds
# it; uv would otherwise build it with the backend it carries itself, which a
# user's installer does not have. Each archive is installed with the
# dependencies its own metadata names, at the versions and hashes the lock
# gives, so that an archive that dropped one does not import, and one that
# brought one the lock does not pin fails too. Every step that fails is named
# before the check fails.
uv export --quiet --locked --no-dev --no-emit-project --format requirements-txt --output-file "$work/locked.txt"
failed=()
for python in "$oldest" "$newest"; do
  for archive in wheel sdist; do
    environment="$work/installed-$python-$archive"
    if [[ $archive == wheel ]]; then
      path=${wheel[0]} name="The wheel"
    else
      name="The source archive"
      if ! uv build --quiet --python "$python" --force-pep517 --wheel --out-dir "$work/from-sdist-$python" "${sdist[0]}"; then
        failed+=("$name does not build into a wheel on Python $python.")
        continue
      fi
      built=("$work/from-sdist-$python"/*.whl)
      path=${built[0]}
      if [[ $(held "$path") != "$(held "${wheel[0]}")" ]]; then
        diff <(held "${wheel[0]}") <(held "$path") >&2 || true
        failed+=("$name builds a wheel that holds other files than the wheel on Python $python.")
        continue
      fi
    fi
    if ! uv venv --quiet --python "$python" "$environment" \
      || ! uv pip install --quiet --python "$environment" --constraints "$work/locked.txt" "$path"; then
      failed+=("$name does not install on Python $python.")
      continue
    fi
    # Every distribution installed beside the SDK is one the lock pins, at
    # its version: a constraint pins only what is asked for.
    if ! "$environment/bin/python" -I -c '
import re
import sys
from importlib.metadata import distributions

def normalized(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()

with open(sys.argv[1]) as locked_file:
    locked = {
        (normalized(match[1]), match[2])
        for match in re.finditer(r"^([A-Za-z0-9._-]+)==([^\s;]+)", locked_file.read(), re.MULTILINE)
    }
installed = {(normalized(distribution.metadata["Name"]), distribution.version) for distribution in distributions()}
unpinned = sorted(f"{name}=={version}" for name, version in installed - locked if name != "xrio")
assert not unpinned, f"installed but not pinned by the lock: {unpinned}"
' "$work/locked.txt"; then
      failed+=("$name installs a distribution the lock does not pin on Python $python.")
      continue
    fi
    # From the work folder, with -I, so that the SDK's own sources are not
    # what imports.
    if ! (cd "$work" && "$environment/bin/python" -I -c '
import sys
from importlib.metadata import version
from importlib.resources import files
from pathlib import Path
import xrio
assert Path(xrio.__file__).is_relative_to(Path(sys.argv[1]).resolve()), f"imported {xrio.__file__}"
assert files("xrio").joinpath("py.typed").is_file(), "the installed package has no py.typed"
installed = version("xrio")
assert installed == sys.argv[2], f"installed version {installed}, not {sys.argv[2]}"
' "$environment" "$version"); then
      failed+=("$name does not import as installed on Python $python.")
    fi
  done
done
if ((${#failed[@]} > 0)); then
  printf '%s\n' "${failed[@]}" >&2
  exit 1
fi
echo "The Python SDK's package is checked."
