# SPDX-License-Identifier: AGPL-3.0-only
"""Check the license evidence of a browser release against reviewed findings."""

from dataclasses import dataclass
import hashlib
import json
from pathlib import PurePosixPath
import re
import subprocess

from source_inputs import ANGLE_METAL_CACHE, MANIFEST, digest_file


class InventoryError(Exception):
    """An inventory could not be read, or requires review."""


METADATA_NAMES = ("README.chromium", "README.angle", "README.crashpad", "README.pdfium", "README.v8")
NOT_CONTENT = {
    ".bat", ".cmake", ".gn", ".gni", ".gyp", ".gypi", ".md", ".mk", ".ninja", ".pl", ".profdata",
    ".py", ".pyl", ".sh", ".toml", ".yml", ".yaml",
}
TEXT_CONTENT = {
    ".c", ".cc", ".cpp", ".css", ".cxx", ".defs", ".h", ".hh", ".hpp", ".html", ".idl",
    ".hxx", ".inc", ".js", ".m", ".mm", ".rs", ".s", ".svg", ".ts", ".xml",
}
COPYRIGHT_TEXT = (
    (r"Apple Public Source License(?: Version)?[, ]+2\.0", "APSL-2.0"),
    (r"Mozilla Public License(?: Version)?[, ]+1\.1", "MPL-1.1"),
    (r"Mozilla Public License(?: Version)?[, ]+(?:v\. )?2\.0", "MPL-2.0"),
    (r"Microsoft Public License", "MS-PL"),
    (r"Common Development and Distribution License", "CDDL"),
    (r"Common Public License", "CPL"),
    (r"Eclipse Public License", "EPL"),
)
# Legacy names here are the terms Chromium lists for shipped code. See the
# FSF license list and the component license texts for the compatibility reading.
COMPATIBLE = frozenset("""
    0bsd agpl-3.0-only agpl-3.0-or-later apache-2.0 apache-with-llvm-exception
    bsd-2-clause bsd-3-clause bsd-3-clause-clear bsd-source-code bsl-1.0 cc0-1.0
    fft2d ftl getopt hpnd hpnd-sell-variant icu ijg isc jsoncpp libc++ libtiff
    lgpl-2.0 lgpl-2.0-only lgpl-2.0-or-later lgpl-2.1 lgpl-2.1-only lgpl-2.1-or-later
    lgpl-3.0-only lgpl-3.0-or-later lzma-sdk-9.22 mit mit-0 mit-modern-variant
    mpl-2.0 naist-2003 ncsa pffft
    public-domain-md5 public-domain-ftglue sgi-b-2.0 spl-sqrt-floor sunpro
    unicode-3.0 unicode-dfs-2015 unicode-dfs-2016 unicode-tou unicode_org unlicense x11 zlib
    alliance-for-open-media-patent bsd-3-clause-clear-with-alliance-for-open-media-patent
    opus-patent-bsd-3-clause webm-project-patent bcrypt-solar-designer spencer-86
    blessing dtoa licenseref-public-domain-spandsp licenseref-takuya-ooura
    gpl-2.0-or-later gpl-2.0+ gpl-3.0 gpl-3.0-only gpl-3.0-or-later
    gpl-2.0-with-autoconf-exception
""".lower().split()) | {"bsd", "public domain", "apache 2.0", "http://www.unicode.org/copyright.html"}
SPDX_HEADER = re.compile(r"(?m)^\s*(?://+|/\*+|\*|#|<!--)\s*SPDX-License-Identifier:\s*([^\r\n*<]+)")
MD_DIVIDER = re.compile(r"(?m)^-{20} DEPENDENCY DIVIDER -{20}$")
MOZILLA_ALTERNATIVE = re.compile(
    r"(?:alternatively, the contents of this file may be used under the terms of"
    r".{0,200}GNU (?:Lesser )?General Public License Version (?:2 or later|2\.1 or later)"
    r"|under the terms of the GNU Lesser General Public License as published by the Free Software Foundation;"
    r" either version 2\.1 of the License, or \(at your option\) any later version)", re.I,
)
MAC_BUNDLE_PREFIX = re.compile(r"^Chromium\.app/Contents/Frameworks/")
MAC_HELPER_PREFIX = re.compile(r"^Chromium Framework\.framework/Versions/[^/]+/Helpers/")
MAC_POLICY_PREFIX = "Chromium.app/Contents/Resources/org.chromium.Chromium.manifest/"
MAC_MIG_INPUT = re.compile(r"^sdk/xcode_links/[^/]+/usr/include/mach/([a-z_]+)\.defs$")
MAC_MIG_OUTPUT = "gen/third_party/crashpad/crashpad/util/mach/"
RUST_ROOT = PurePosixPath("third_party/rust")
RUST_VENDOR = RUST_ROOT / "chromium_crates_io/vendor"
WINDOWS_CRT = {"libcmt.lib", "libvcruntime.lib", "libucrt.lib"}
HUNSPELL = PurePosixPath("third_party/hunspell/README.chromium")


@dataclass(frozen=True)
class Finding:
    """License and provenance requiring review, with a representative input."""

    component: str
    license: str
    evidence: str
    path: str


def compatible(expression):
    """Resolve explicit alternatives and treat comma-separated terms as cumulative."""
    tokens = [part.strip() for part in re.split(r"(\bAND\b|\bOR\b|,|[()])", expression) if part.strip()]
    values, operators = [], []
    precedence = {"(": 0, "OR": 1, "AND": 2, ",": 2}

    def reduce_operator():
        right, left = values.pop(), values.pop()
        values.append((left or right) if operators.pop() == "OR" else (left and right))

    expects_license = True
    for token in tokens:
        if token == "(" and expects_license:
            operators.append(token)
        elif token == ")" and not expects_license:
            while operators and operators[-1] != "(":
                reduce_operator()
            if not operators:
                return False
            operators.pop()
        elif token in ("AND", "OR", ",") and not expects_license:
            while operators and precedence[operators[-1]] >= precedence[token]:
                reduce_operator()
            operators.append(token)
            expects_license = True
        elif token not in (*precedence, ")") and expects_license:
            values.append(token.lower() in COMPATIBLE or token == "Apache-2.0 WITH LLVM-exception")
            expects_license = False
        else:
            return False
    if expects_license or "(" in operators:
        return False
    while operators:
        reduce_operator()
    return values == [True]


def read_capture(out, platform, record):
    """Bind the source paths and platform to the same build pack.py read."""
    capture = json.loads((out / MANIFEST).read_text(encoding="utf-8"))
    if not (
        isinstance(capture, dict)
        and capture.get("target") == platform
        and capture.get("chromeBuild") == hashlib.sha256(record).hexdigest()
        and capture.get("args") == (out / "args.gn").read_text(encoding="utf-8")
        and isinstance(capture.get("files"), dict) and capture["files"]
        and isinstance(capture.get("fetched", {}), dict) and isinstance(capture.get("tools"), dict)
    ):
        raise InventoryError("missing or mismatched source capture")
    for name, digest in capture["files"].items():
        path = PurePosixPath(name)
        if (path.is_absolute() or ".." in path.parts or path.as_posix() != name or name == "."
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)):
            raise InventoryError(f"invalid source capture entry: {name}")
    return capture


def nearest_metadata(src, directory, cache):
    """Find the most specific upstream metadata without repeatedly walking parents."""
    if directory not in cache:
        cache[directory] = next(
            (directory / name for name in METADATA_NAMES if (src / directory / name).is_file()), None
        )
        if cache[directory] is None and directory != PurePosixPath("."):
            cache[directory] = nearest_metadata(src, directory.parent, cache)
    return cache[directory]


def metadata_terms(src, path):
    """Read the terms and named license files for each distinct metadata entry."""
    text = (src / path).read_text(encoding="utf-8", errors="replace")
    terms = []
    for entry in MD_DIVIDER.split(text):
        fields = dict(re.findall(r"(?mi)^\s*(Name|License|License File|Shipped(?: in Chromium)?): +([^\r\n]+)", entry))
        values = {key.lower(): value.strip() for key, value in fields.items()}
        if not values or values.get("shipped in chromium", values.get("shipped")) == "no":
            continue
        license = values.get("license", "Unknown license")
        if compatible(license):
            continue
        if path == HUNSPELL and license == "MPL-1.1":
            # Chromium's shorthand omits the alternatives that upstream grants
            # to its whole library, including headers with no individual terms.
            directory = src / path.parent
            if ("licensed under LGPL/GPL/MPL tri-license" in (directory / "README.md").read_text(encoding="utf-8")
                    and "LGPL-2.1-or-later" in file_terms(directory / "license.hunspell")):
                continue
        texts = []
        for name in values.get("license file", "").split(","):
            name = name.strip()
            if not name or name == "NOT_SHIPPED":
                continue
            location = (src / name[2:] if name.startswith("//") else src / path.parent / name).resolve()
            if location.is_relative_to(src) and location.is_file():
                texts.append(location.read_bytes())
        # Versions and copyright updates in README.chromium are independent of its terms.
        evidence = hashlib.sha256(b"\0".join([license.encode(), *texts])).hexdigest()
        terms.append((license, evidence))
    return terms


def header_terms(header):
    """Read declared SPDX and older license headers on their own source files."""
    if expressions := SPDX_HEADER.findall(header):
        return sorted({expression.strip().rstrip(".") for expression in expressions})
    joined = re.sub(r"\n\s*(?:\*|//)\s*", " ", header)
    if re.search(r"Incompatible With Secondary Licenses", joined, re.I):
        return ["MPL-2.0 without secondary-license permission"]
    terms = [term for pattern, term in COPYRIGHT_TEXT if re.search(pattern, joined, re.I)]
    if MOZILLA_ALTERNATIVE.search(joined):
        terms = [term for term in terms if term != "MPL-1.1"] + ["LGPL-2.1-or-later"]
    if not terms and "Use of this source code is governed by a BSD-style license" in header:
        terms = ["BSD-3-Clause"]
    return terms


def source_findings(src, inputs):
    """Use captured graph inputs to select metadata and file-level terms."""
    directories, metadata = {}, {}
    findings = {}
    for name, digest in sorted(inputs.items()):
        path = PurePosixPath(name)
        if (path.suffix.lower() in NOT_CONTENT or path.name in (*METADATA_NAMES, "BUILD")
                or re.match(r"^(LICENSE|NOTICE|COPYING)(\.|$)", path.name, re.I)):
            continue
        terms = file_terms(src / name) if path.suffix.lower() in TEXT_CONTENT else []
        origin = nearest_metadata(src, path.parent, directories)
        if path.is_relative_to(RUST_VENDOR):
            # gnrt writes the metadata beside the crate's GN target, outside its sources.
            crate, _, epoch = path.relative_to(RUST_VENDOR).parts[0].rpartition("-")
            origin = RUST_ROOT / crate.replace("-", "_") / epoch / "README.chromium"
        if origin not in metadata:
            metadata[origin] = metadata_terms(src, origin) if origin else []
        text_digests = dict(metadata[origin])
        direct = [(term, text_digests.get(term, hashlib.sha256(term.encode()).hexdigest()))
                  for term in terms if not compatible(term)]
        if origin and not terms:
            direct.extend(metadata[origin])
        if direct and digest_file(src / name) != digest:
            raise InventoryError(f"license input differs from the build capture: {name}")
        for license, evidence in direct:
            component = (origin.parent.as_posix() if origin else name)
            key = (component, license, evidence)
            findings.setdefault(key, Finding(*key, name))
    return list(findings.values())


def file_terms(path):
    """Read the license in the opening comment of a copyrightable input."""
    with path.open("rb") as file:
        text = file.read(8192).decode("utf-8-sig", errors="replace")
    prefix = re.match(r"(?:\s+|//[^\n]*|#[^\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->)*", text)[0]
    return header_terms(prefix)


def built_targets(src, out):
    """Read actual Ninja target names to check provenance of archive members."""
    siso = src / "third_party/siso/cipd/siso"
    result = subprocess.run(
        [str(siso), "query", "targets", "-all", "-C", str(out.relative_to(src))],
        cwd=src, capture_output=True, text=True, check=True,
    )
    targets = {line.rpartition(": ")[0] for line in result.stdout.splitlines() if ": " in line}
    if not targets:
        raise InventoryError("Siso lists no build targets")
    return targets


def asset_findings(out, capture, paths, targets):
    """Check packed paths that need separate asset or toolchain provenance."""
    findings = []
    for name, source in sorted(paths.items()):
        # The font set is independently pinned and verified by the packer.
        if source in targets or name.startswith("xrio_fonts/"):
            continue
        if capture["target"] == "mac":
            copied = MAC_BUNDLE_PREFIX.sub("", source)
            helper = MAC_HELPER_PREFIX.sub("", copied)
            policy = source.removeprefix("Chromium.app/Contents/Resources/") if source.startswith(MAC_POLICY_PREFIX) else source
            # The outer app copies the completed framework and policy bundles.
            # Ninja names the leaf outputs by their paths before that copy.
            if any(candidate in targets and (out / candidate).is_file()
                   and digest_file(out / source) == digest_file(out / candidate)
                   for candidate in {copied, helper, policy} - {source}):
                continue
        license = "No build target for packed asset"
        findings.append(Finding(name, license, digest_file(out / source), name))
    for name, asset in capture.get("fetched", {}).items():
        if not (
            isinstance(asset, dict) and isinstance(asset.get("sha256"), str)
            and re.fullmatch("[0-9a-f]{64}", asset["sha256"])
        ):
            raise InventoryError(f"invalid fetched asset record: {name}")
        license = "Precompiled shader cache, terms unclear" if name == ANGLE_METAL_CACHE else "Fetched asset, terms unclear"
        findings.append(Finding(name, license, asset["sha256"], name))
    if capture["target"] == "win" and "chrome.dll" in paths and not re.search(
        r"(?m)^\s*is_component_build\s*=\s*true\s*$", capture["args"]
    ):
        libraries = capture["tools"].get("Windows toolchain", {}).get("files", {})
        crt = {name: digest for name, digest in libraries.items()
               if PurePosixPath(name).name.lower() in WINDOWS_CRT and "/enclave/" not in name.lower()}
        if {PurePosixPath(name).name.lower() for name in crt} != WINDOWS_CRT:
            raise InventoryError("no evidence of the statically linked Windows C runtime")
        evidence = hashlib.sha256(json.dumps(crt, sort_keys=True).encode()).hexdigest()
        findings.append(Finding("Microsoft C runtime", "Microsoft redistribution terms", evidence, "chrome.dll"))
    if capture["target"] == "mac":
        for name in sorted(targets):
            match = MAC_MIG_INPUT.fullmatch(name)
            if not match or not (out / f"{MAC_MIG_OUTPUT}{match[1]}Server.c").is_file():
                continue
            for license in file_terms(out / name):
                if not compatible(license):
                    findings.append(Finding(f"Crashpad SDK input {match[1]}.defs", license, digest_file(out / name), name))
    return findings


def inventory(src, out, platform, record, paths):
    """List the findings for the captured inputs and selected output files."""
    try:
        capture = read_capture(out, platform, record)
        targets = built_targets(src, out)
        return sorted(
            source_findings(src, capture["files"]) + asset_findings(out, capture, paths, targets),
            key=lambda finding: (finding.component, finding.license, finding.path),
        )
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise InventoryError(f"cannot read license evidence: {error}") from None


def check_inventory(repo, platform, findings):
    """Refuse an unreviewed component or a change to its evidenced terms."""
    try:
        path = repo / f"browser/license-inventory/{platform}.json"
        reviewed = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(reviewed, dict) or reviewed.get("platform") != platform:
            raise InventoryError(f"{platform}: wrong reviewed inventory")
        accepted = set()
        for row in reviewed["findings"]:
            component, license, evidence = (row[key] for key in ("component", "license", "evidence"))
            if (not all(isinstance(value, str) and value for value in (component, license, evidence))
                    or not re.fullmatch("[0-9a-f]{64}", evidence)
                    or row["proposal"] not in ("remove", "permission")):
                raise InventoryError(f"{platform}: invalid reviewed finding")
            entry = (component, license, evidence)
            if entry in accepted:
                raise InventoryError(f"{platform}: repeated reviewed finding for {component}")
            accepted.add(entry)
    except (KeyError, TypeError, OSError, ValueError) as error:
        raise InventoryError(f"{platform}: cannot read reviewed inventory: {error}") from None
    new = [f"{item.license}: {item.path} ({item.evidence})" for item in findings
           if (item.component, item.license, item.evidence) not in accepted]
    if new:
        raise InventoryError(f"{platform}: unreviewed license findings:\n" + "\n".join(new))
