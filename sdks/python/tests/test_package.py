# SPDX-License-Identifier: MIT
"""The package as it is installed."""

import ast
import json
import sys
from collections.abc import Callable, Iterable
from importlib.metadata import Distribution, distributions, metadata, requires, version
from pathlib import Path, PurePosixPath

import pytest
from conftest import REPOSITORY
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

import xrio


def test_shares_the_one_version_of_every_package_of_xrio() -> None:
    contract = json.loads((REPOSITORY / "packages" / "contract" / "package.json").read_text())
    assert version("xrio") == contract["version"]


# What a runtime dependency of the MIT SDK may be licensed under: permissive licenses, and MPL-2.0, whose
# conditions attach to its own files and to whoever distributes them, for a dependency the SDK declares and a
# user's installer fetches from its publisher, never one the SDK's archives hold, which check.sh refuses.
ALLOWED_LICENSES = {"MIT", "BSD-3-Clause", "PSF-2.0", "MPL-2.0"}
CLASSIFIERS = {"License :: OSI Approved :: MIT License": "MIT"}


def _license(name: str) -> str:
    """A distribution's license, as its metadata gives it: its SPDX expression, its license field, or a classifier's."""
    meta = metadata(name)
    for field in ["License-Expression", "License"]:
        given = meta.get_all(field) or []
        if len(given) == 1 and given[0].strip():
            return str(given[0]).strip()
    named = {CLASSIFIERS[c] for c in meta.get_all("Classifier") or [] if c in CLASSIFIERS}
    return named.pop() if len(named) == 1 else "unknown"


def _runtime_dependencies(requires_of: Callable[[str], list[str] | None]) -> tuple[set[str], list[str]]:
    """Every distribution the SDK needs at run time on this Python, followed from its own requirements.

    With it, each requirement on the way that asks for extras: an installer installs what those extras require too,
    which this walk does not follow.
    """
    found: set[str] = set()
    with_extras: list[str] = []
    waiting = ["xrio"]
    while waiting:
        requirements = requires_of(waiting.pop()) or []
        with_extras.extend(_with_extras(requirements))
        for name in _declared(requirements):
            if name not in found:
                found.add(name)
                waiting.append(name)
    return found, with_extras


def _license_problems(
    requires_of: Callable[[str], list[str] | None], license_of: Callable[[str], str]
) -> dict[str, str]:
    """What the license test refuses among the SDK's runtime dependencies.

    Each dependency whose license is not on the list, with that license; and each requirement that asks for extras,
    whose own requirements, and so their licenses, the walk does not follow.
    """
    dependencies, with_extras = _runtime_dependencies(requires_of)
    problems = {name: given for name in sorted(dependencies) if (given := license_of(name)) not in ALLOWED_LICENSES}
    return problems | dict.fromkeys(with_extras, "asks for extras, whose requirements are not followed")


def test_depends_at_run_time_on_no_package_under_a_license_the_mit_sdk_cannot_take() -> None:
    assert {"httpx", "pydantic", "certifi"} <= _runtime_dependencies(requires)[0]
    assert _license_problems(requires, _license) == {}


def test_refuses_a_license_off_the_list_and_a_requirement_with_extras() -> None:
    requirements = {
        "xrio": ["pydantic[email]>=2", "httpx"],
        "pydantic": ["copyleft", 'anyio[trio]; extra == "async"'],
        "httpx": ["certifi"],
    }
    licenses = {"pydantic": "MIT", "httpx": "BSD-3-Clause", "certifi": "MPL-2.0", "copyleft": "GPL-3.0-only"}
    assert _license_problems(requirements.get, licenses.__getitem__) == {
        "copyleft": "GPL-3.0-only",
        "pydantic[email]>=2": "asks for extras, whose requirements are not followed",
    }


SOURCE = Path(xrio.__file__).parent
"""The folder of the SDK's own modules, as installed."""

LOADERS = {"code", "importlib", "logging.config", "pkgutil", "pydoc", "runpy", "zipimport"}
"""Modules of Python's own known to import a module by a name the program gives them, whole or in part.

`pydoc.locate` imports what it is given, `logging.config` the module of a handler's `class`, and `code` runs text.
"""

READERS = {"importlib.metadata.version"}
"""What of those modules the SDK uses, which reads what is installed and imports nothing.

The rest of `importlib.metadata` can import (an entry point's `load`), and so can `importlib.resources`, whose
`files` imports a package it is given by name.
"""

LOADING_NAMES = {"ImportString", "__import__", "exec", "eval", "import_module"}
"""The functions that import a module by a name the program gives them, or run text that can, by name.

pydantic's `ImportString`, a declared dependency's own, imports the name a value gives it.
"""


def _loaders(text: str) -> set[str]:
    """What in a module's source can import by name.

    That is each part of a module of `LOADERS` that is imported, but those `READERS` names, and each use of a
    function of `LOADING_NAMES`: by an import, by its name or attribute, called or not, or as a string, as `getattr`
    or a module's `__dict__` would take it. It reads no more than that: a name built as the program runs, the import
    system's own objects, as `sys.meta_path`, and any module that imports by a name it is given and is not among
    `LOADERS` are beyond it.
    """
    loaders: set[str] = set()
    for node in ast.walk(ast.parse(text)):
        named: list[str] = []
        if isinstance(node, ast.Import):
            named = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module is not None:
            named = [f"{node.module}.{alias.name}" for alias in node.names]
            loaders.update(alias.name for alias in node.names if alias.name in LOADING_NAMES)
        elif isinstance(node, ast.Name) and node.id in LOADING_NAMES:
            loaders.add(node.id)
        elif isinstance(node, ast.Attribute) and node.attr in LOADING_NAMES:
            loaders.add(node.attr)
        elif isinstance(node, ast.Constant) and node.value in LOADING_NAMES:
            loaders.add(str(node.value))
        for name in named:
            loading = any(name == loader or name.startswith(f"{loader}.") for loader in LOADERS)
            if loading and name not in READERS:
                loaders.add(name)
    return loaders


@pytest.mark.parametrize(
    ("source", "imports", "loaders"),
    [
        ("import json\nfrom pydantic import BaseModel", [["json"], ["pydantic", "pydantic.BaseModel"]], set()),
        ("from importlib.metadata import version", [["importlib.metadata", "importlib.metadata.version"]], set()),
        ("from . import _models\nfrom ._errors import XrioError", [], set()),
        ("import yaml.composer as composer", [["yaml.composer"]], set()),
        (
            "from importlib import import_module as load",
            [["importlib", "importlib.import_module"]],
            {"importlib.import_module", "import_module"},
        ),
        ("import importlib\nimportlib.__import__('yaml')", [["importlib"]], {"importlib", "__import__"}),
        ("import builtins\nbuiltins.__import__('yaml')", [["builtins"]], {"__import__"}),
        ("import builtins\nbuiltins.__dict__['__import__']('anyio')", [["builtins"]], {"__import__"}),
        ("import builtins\nbuiltins.__dict__['exec']('import anyio')", [["builtins"]], {"exec"}),
        ("import code\ncode.InteractiveInterpreter().runsource('import anyio')", [["code"]], {"code"}),
        (
            "from pydantic import ImportString, TypeAdapter",
            [["pydantic", "pydantic.ImportString"], ["pydantic", "pydantic.TypeAdapter"]],
            {"ImportString"},
        ),
        ("load = __import__", [], {"__import__"}),
        ("import importlib.util", [["importlib.util"]], {"importlib.util"}),
        ("import importlib.metadata", [["importlib.metadata"]], {"importlib.metadata"}),
        (
            "from importlib.metadata import EntryPoint",
            [["importlib.metadata", "importlib.metadata.EntryPoint"]],
            {"importlib.metadata.EntryPoint"},
        ),
        (
            "from importlib.resources import files",
            [["importlib.resources", "importlib.resources.files"]],
            {"importlib.resources.files"},
        ),
        ("from pkgutil import resolve_name", [["pkgutil", "pkgutil.resolve_name"]], {"pkgutil.resolve_name"}),
        ("import runpy", [["runpy"]], {"runpy"}),
        ("import pydoc\npydoc.locate('yaml')", [["pydoc"]], {"pydoc"}),
        ("from logging import config", [["logging", "logging.config"]], {"logging.config"}),
        ("import logging\nlogging.getLogger('xrio')", [["logging"]], set()),
    ],
)
def test_reads_each_import_and_each_way_to_import_by_name(
    source: str, imports: list[list[str]], loaders: set[str]
) -> None:
    assert (_imported_modules(source), _loaders(source)) == (imports, loaders)


CODE_SUFFIXES = {".py", ".pyc", ".so", ".pyd", ".pyi"}
"""The suffixes of a module's files: source, bytecode with no source and extension modules, which Python imports, and
stubs, which a type checker reads in a module's place."""


def _importable(paths: list[PurePosixPath]) -> list[PurePosixPath]:
    """A distribution's files inside the folder Python imports from: not its metadata, scripts or bytecode caches."""
    return [
        path
        for path in paths
        if path.parts[0] != ".."
        and not path.parts[0].endswith((".dist-info", ".data"))
        and "__pycache__" not in path.parts
    ]


def _folders(path: PurePosixPath) -> list[str]:
    """The folders of a file's path as module names: a stub-only package's `name-stubs`, which a type checker reads in
    the package `name`'s place, as `name`."""
    folders = list(path.parts[:-1])
    if folders and folders[0].endswith("-stubs"):
        folders[0] = folders[0].removesuffix("-stubs")
    return folders


def _module_files(paths: list[PurePosixPath]) -> dict[str, set[PurePosixPath]]:
    """The modules a distribution's files hold, by their dotted paths, each with its files: each file of code, by its
    name's first part.

    A package counts by its `__init__` file, of any of those suffixes, so a namespace folder, which has none, is no
    module here.
    """
    found: dict[str, set[PurePosixPath]] = {}
    for path in _importable(paths):
        if path.suffix in CODE_SUFFIXES:
            folders = _folders(path)
            stem = path.name.partition(".")[0]
            module = ".".join(folders if stem == "__init__" else [*folders, stem])
            found.setdefault(module, set()).add(path)
    return found


def _folders_in(paths: list[PurePosixPath]) -> set[str]:
    """The folders that hold a distribution's files, of code or not, by their dotted paths.

    Python imports any folder on its path, or in a package's, as a namespace package, one that holds only data too.
    """
    return {".".join(_folders(path)[:depth]) for path in _importable(paths) for depth in range(1, len(path.parts))}


InstalledFile = tuple[PurePosixPath, str]
"""A distribution's file: its path in the folder the distribution is installed in, and what tells it from another
distribution's file at that path: the folder, and the file's hash in the distribution's record of files."""


def _installed(*paths: str, folder: str = "site-packages", digest: str = "") -> list[InstalledFile]:
    """A fixture distribution's files, installed in `folder`, each with the hash `digest` in its record."""
    return [(PurePosixPath(path), f"{folder}/{path}#{digest}") for path in paths]


def _module_owners(distributions: list[tuple[str, list[InstalledFile]]]) -> dict[str, list[set[str]]]:
    """The distributions that hold each module, or each namespace folder, by its dotted path, as groups each of which
    needs a declared distribution.

    A path that some distribution holds as a module, a package by its `__init__` file included, is held by those
    distributions alone, in a group for each of its files. A file is told apart by the folder it is installed in and
    its hash in the record: so the distributions that ship one file, as a pkgutil-style namespace's `__init__.py` is
    shipped alike by each in it, are one group; and another file of the same module is another group, which Python or
    a type checker may take first, as an extension module beside a `.py` file, a stub, the same path in another
    folder on Python's path, or the same path with other contents, which only one of the distributions installed. A
    folder that no distribution holds as a module is a namespace, as `jaraco` is, or a namespace folder inside a
    package, and is one group of every distribution with a file in it.
    """
    modules: dict[str, dict[str, set[str]]] = {}
    folders: dict[str, set[str]] = {}
    for name, files in distributions:
        identity = dict(files)
        paths = list(identity)
        for module, held in _module_files(paths).items():
            for path in held:
                modules.setdefault(module, {}).setdefault(identity[path], set()).add(canonicalize_name(name))
        for folder in _folders_in(paths):
            folders.setdefault(folder, set()).add(canonicalize_name(name))
    return {
        **{folder: [holders] for folder, holders in folders.items()},
        **{module: list(files.values()) for module, files in modules.items()},
    }


def _installed_owners(found: Iterable[Distribution] | None = None) -> dict[str, list[set[str]]]:
    """The installed distributions that hold each module, read from each one's own record of files: `found`, or
    every distribution installed.

    A file is named by the folder the distribution is installed in, its path there and its hash in the record; a file
    recorded with no hash, by its distribution too, since nothing shows its contents to be another's.

    Not from `packages_distributions`, which on Python 3.10 reads only a `top_level.txt`, which many wheels lack, and
    which names a namespace's top-level name for every distribution in it.
    """
    return _module_owners(
        [
            (
                distribution.metadata["Name"],
                [
                    (
                        PurePosixPath(file.as_posix()),
                        f"{distribution.locate_file('')}/{file.as_posix()}#"
                        + (file.hash.value if file.hash else f"unhashed:{distribution.metadata['Name']}"),
                    )
                    for file in distribution.files or []
                ],
            )
            for distribution in (distributions() if found is None else found)
        ]
    )


def _is_declared(needs: list[str], owners: dict[str, list[set[str]]], declared: set[str]) -> bool:
    """Whether an import is of modules that declared distributions hold, the packages it runs on the way included.

    Of the deepest path the import names, `a.b` for `from a import b`, each prefix that an installed distribution
    holds as a module is a module Python runs to import it: `a`'s `__init__.py`, then `a.b` when `b` is a submodule.
    The import is declared when some prefix is held, and each group of the distributions that hold a held prefix has a
    declared one. So in a namespace that several distributions share, whether a folder with no `__init__.py` or one
    each of them ships, as a pkgutil-style namespace's is, each submodule counts as the distribution's that holds it;
    and a declared distribution's submodule under another distribution's package is declared only with that package.
    """
    parts = needs[-1].split(".")
    held = [
        owners[prefix]
        for prefix in (".".join(parts[:length]) for length in range(1, len(parts) + 1))
        if prefix in owners
    ]
    return bool(held) and all(group & declared for groups in held for group in groups)


def _imported_modules(text: str) -> list[list[str]]:
    """Each absolute import of a module's source, as the module paths that would meet it.

    `import a.b` needs `a.b`. `from a import b` needs `a`, or `a.b` when `b` is a submodule, as in a namespace.
    """
    found: list[list[str]] = []
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.Import):
            found.extend([alias.name] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module is not None:
            found.extend([node.module, f"{node.module}.{alias.name}"] for alias in node.names)
    return found


def test_holds_each_submodule_of_a_shared_namespace_to_the_distribution_that_holds_it() -> None:
    assert {
        module: {path.as_posix() for path in paths}
        for module, paths in _module_files(
            [
                PurePosixPath("typing_extensions.py"),
                PurePosixPath("pydantic_core/_core.cpython-310.so"),
                PurePosixPath("compiled/__init__.abi3.so"),
                PurePosixPath("sourceless/__init__.pyc"),
                PurePosixPath("cached/__pycache__/mod.cpython-310.pyc"),
                PurePosixPath("cached/data.json"),
                PurePosixPath("stubbed/__init__.pyi"),
                PurePosixPath("listed-stubs/__init__.pyi"),
                PurePosixPath("listed/__init__.py"),
            ]
        ).items()
    } == {
        "typing_extensions": {"typing_extensions.py"},
        "pydantic_core._core": {"pydantic_core/_core.cpython-310.so"},
        "compiled": {"compiled/__init__.abi3.so"},
        "sourceless": {"sourceless/__init__.pyc"},
        "stubbed": {"stubbed/__init__.pyi"},
        "listed": {"listed-stubs/__init__.pyi", "listed/__init__.py"},
    }
    owners = _module_owners(
        [
            ("jaraco-functools", _installed("jaraco/functools/__init__.py")),
            ("jaraco-context", _installed("jaraco/context.py")),
            (
                "backports-tarfile",
                _installed("backports/__init__.py", "backports/tarfile/__init__.py"),
            ),
            ("backports-zstd", _installed("backports/__init__.py", "backports/zstd/__init__.py")),
            ("fixture-share", _installed("fixtureshare/__init__.py")),
            ("fixture-extra", _installed("fixtureshare/extra.py")),
            ("fixture-namespace", _installed("fixtureshare/extras/context.py")),
            ("fixture-assets", _installed("fixtureshare/assets/schema.json")),
            ("fixture-compiled", _installed("fixturecompiled/__init__.abi3.so")),
            ("fixture-compiled-extra", _installed("fixturecompiled/extra.py")),
            ("fixture-probe", _installed("probe/__init__.py", "probe/__init__.pyi")),
            ("fixture-probe-stubs", _installed("probe/extra.pyi")),
            ("fixture-fast", _installed("fast.py")),
            ("fixture-fast-native", _installed("fast.abi3.so")),
            ("fixture-listed", _installed("listed/__init__.py")),
            ("types-listed", _installed("listed-stubs/__init__.pyi")),
            ("fixture-license-probe", _installed("license_probe/__init__.py", digest="a")),
            ("fixture-license-probe-fork", _installed("license_probe/__init__.py", digest="b")),
            ("fixture-elsewhere", _installed("elsewhere/__init__.py")),
            ("fixture-elsewhere-user", _installed("elsewhere/__init__.py", folder="user-site")),
        ]
    )
    declared = {"jaraco-functools", "backports-tarfile", "fixture-share"}
    assert _is_declared(["jaraco.functools"], owners, declared)
    assert _is_declared(["jaraco.functools", "jaraco.functools.wraps"], owners, declared)
    assert not _is_declared(["jaraco", "jaraco.context"], owners, declared)
    # A namespace folder inside a declared package, which another distribution's modules make, is that one's.
    assert not _is_declared(["fixtureshare.extras"], owners, declared)
    assert not _is_declared(["fixtureshare", "fixtureshare.extras"], owners, declared)
    assert _is_declared(["fixtureshare.extras.context"], owners, {*declared, "fixture-namespace"})
    # A folder of data alone is a namespace package too, held by the distribution whose files are in it.
    assert not _is_declared(["fixtureshare.assets"], owners, declared)
    assert _is_declared(["fixtureshare.assets"], owners, {*declared, "fixture-assets"})
    # A package whose `__init__` is compiled is held by its distribution, as one whose `__init__.py` is.
    assert not _is_declared(["fixturecompiled", "fixturecompiled.extra"], owners, {"fixture-compiled-extra"})
    assert _is_declared(["fixturecompiled.extra"], owners, {"fixture-compiled-extra", "fixture-compiled"})
    # A stub is a module's file a type checker reads, so a stub another distribution holds needs it declared.
    assert _is_declared(["probe"], owners, {"fixture-probe"})
    assert not _is_declared(["probe", "probe.extra"], owners, {"fixture-probe"})
    assert _is_declared(["probe", "probe.extra"], owners, {"fixture-probe", "fixture-probe-stubs"})
    # Each file of one module, which Python or a type checker may take first, needs a declared holder.
    assert not _is_declared(["fast"], owners, {"fixture-fast"})
    assert _is_declared(["fast"], owners, {"fixture-fast", "fixture-fast-native"})
    assert not _is_declared(["listed"], owners, {"fixture-listed"})
    assert _is_declared(["listed"], owners, {"fixture-listed", "types-listed"})
    # One path that two distributions record with other contents, or that two folders on Python's path each hold,
    # is two files: Python loads one of them, and each needs a declared holder.
    assert not _is_declared(["license_probe"], owners, {"fixture-license-probe"})
    assert _is_declared(["license_probe"], owners, {"fixture-license-probe", "fixture-license-probe-fork"})
    assert not _is_declared(["elsewhere"], owners, {"fixture-elsewhere"})
    assert _is_declared(["elsewhere"], owners, {"fixture-elsewhere", "fixture-elsewhere-user"})
    assert _is_declared(["backports.tarfile"], owners, declared)
    assert not _is_declared(["backports.zstd"], owners, declared)
    assert not _is_declared(["backports", "backports.zstd"], owners, declared)
    assert _is_declared(["fixtureshare", "fixtureshare.helper"], owners, declared)
    assert not _is_declared(["fixtureshare.extra"], owners, declared)
    assert not _is_declared(["fixtureshare", "fixtureshare.extra"], owners, declared)
    assert not _is_declared(["unknown"], owners, declared)
    # A declared submodule under a package another distribution holds runs that package's `__init__.py` too.
    assert not _is_declared(["fixtureshare.extra"], owners, {"fixture-extra"})
    assert not _is_declared(["fixtureshare", "fixtureshare.extra"], owners, {"fixture-extra"})
    assert _is_declared(["fixtureshare.extra"], owners, {"fixture-extra", "fixture-share"})


def _write_distribution(folder: Path, name: str, path: str, digest: str) -> Distribution:
    """A distribution installed in `folder`, whose record names one file, `path`, with the hash `digest`, or none; the
    file is written, last writer's contents, as an installer would leave it."""
    info = folder / f"{name.replace('-', '_')}-1.0.dist-info"
    info.mkdir(parents=True)
    # `files` leaves out a recorded file that is not there.
    (folder / path).parent.mkdir(parents=True, exist_ok=True)
    (folder / path).write_text(f"# {name}\n")
    (info / "METADATA").write_text(f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0\n")
    (info / "RECORD").write_text(f"{path},{f'sha256={digest}' if digest else ''},\n{info.name}/RECORD,,\n")
    return Distribution.at(info)


def test_tells_installed_files_apart_by_folder_and_recorded_hash(tmp_path: Path) -> None:
    def owners(*claims: tuple[str, str, str]) -> dict[str, list[set[str]]]:
        return _installed_owners(
            _write_distribution(tmp_path / folder, name, "license_probe/__init__.py", digest)
            for folder, name, digest in claims
        )

    # One file, recorded alike by two distributions in one folder, as a pkgutil-style namespace's `__init__.py` is.
    assert owners(("alike", "fixture-a", "AAAA"), ("alike", "fixture-b", "AAAA"))["license_probe"] == [
        {"fixture-a", "fixture-b"}
    ]
    # Other contents at one path, the same path in two folders, and a path recorded with no hash are two files.
    assert len(owners(("hashes", "fixture-a", "AAAA"), ("hashes", "fixture-b", "BBBB"))["license_probe"]) == 2
    assert len(owners(("one", "fixture-a", "AAAA"), ("two", "fixture-b", "AAAA"))["license_probe"]) == 2
    assert len(owners(("blank", "fixture-a", ""), ("blank", "fixture-b", ""))["license_probe"]) == 2


def _applying(requirements: list[str]) -> list[Requirement]:
    """The requirements that apply on this Python, as the license test follows them: none under an extra."""
    return [
        requirement
        for requirement in map(Requirement, requirements)
        if requirement.marker is None or requirement.marker.evaluate({"extra": ""})
    ]


def _declared(requirements: list[str]) -> set[str]:
    """The distributions requirements declare for this Python, as the license test follows them."""
    return {canonicalize_name(requirement.name) for requirement in _applying(requirements)}


def _with_extras(requirements: list[str]) -> list[str]:
    """The requirements that apply on this Python and ask for extras, whose own requirements the license test skips."""
    return [str(requirement) for requirement in _applying(requirements) if requirement.extras]


def test_counts_as_declared_only_what_the_license_test_follows() -> None:
    requirements = [
        "httpx>=0.28,<1",
        'anyio; extra == "async"',
        'exceptiongroup; python_version < "3.0"',
        "pydantic[email]>=2",
        'httpx[http2]; extra == "fast"',
    ]
    assert _declared(requirements) == {"httpx", "pydantic"}
    assert _with_extras(requirements) == ["pydantic[email]>=2"]


def _source_files(folder: Path) -> list[Path]:
    """The SDK's files of Python: its modules, and any stub, whose imports a user's type checker reads in its place."""
    return sorted([*folder.rglob("*.py"), *folder.rglob("*.pyi")])


def test_reads_the_sources_and_stubs_of_the_sdk(tmp_path: Path) -> None:
    for name in ["_client.py", "_client.pyi", "sub/__init__.pyi", "py.typed", "notes.txt"]:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("")
    assert [path.relative_to(tmp_path).as_posix() for path in _source_files(tmp_path)] == [
        "_client.py",
        "_client.pyi",
        "sub/__init__.pyi",
    ]


def test_imports_only_python_itself_and_what_it_declares() -> None:
    # Python finds a module wherever the environment installed it, so the SDK's source can import a dependency of a
    # dependency without declaring it; the license test above follows every requirement as installed, but what the
    # SDK depends on is what it declares, so that nothing it imports is left to another package's requirements. Only
    # the requirements the license test follows count as declared, so that one under an extra is not.
    declared = _declared(requires("xrio") or [])
    assert {"httpx", "pydantic", "typing-extensions"} <= declared
    owners = _installed_owners()
    undeclared: dict[str, list[str]] = {}
    by_name: dict[str, set[str]] = {}
    for path in _source_files(SOURCE):
        module = str(path.relative_to(SOURCE))
        text = path.read_text()
        loaders = _loaders(text)
        if loaders:
            by_name[module] = loaders
        for needs in _imported_modules(text):
            top = needs[0].partition(".")[0]
            ours = top in sys.stdlib_module_names or top == "xrio"
            if not ours and not _is_declared(needs, owners, declared):
                undeclared.setdefault(needs[0], []).append(module)
    assert undeclared == {}
    # A module imported by a name the program gives is one no reading of the source can hold to the declarations.
    assert by_name == {}
