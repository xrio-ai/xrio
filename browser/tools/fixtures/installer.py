# SPDX-License-Identifier: AGPL-3.0-only
"""A stand-in for the part of Chromium's
chrome/installer/linux/common/installer.py that pack.py calls, with its
names, types and rules: required and optional artifacts, stripped copies
named NAME.stripped, a directory artifact, the locales found in the output
directory and the setuid sandbox it adds unless told not to. The tests of
pack.py and of infra/ci-runner/stage-browser.sh put it where a checkout
holds the real one."""

import dataclasses
import pathlib


class StandardPermissions:
    EXECUTABLE = 0o755
    REGULAR = 0o644
    SANDBOX = 0o4755


class ArtifactType:
    BINARY = "binary"
    DIRECTORY = "directory"
    RESOURCE = "resource"


@dataclasses.dataclass
class Artifact:
    src: str | pathlib.Path
    dst: str | pathlib.Path
    artifact_type: str
    mode: int = StandardPermissions.REGULAR
    strip: bool = False
    is_optional: bool = False


@dataclasses.dataclass
class InstallerConfig:
    output_dir: pathlib.Path
    staging_dir: pathlib.Path
    channel: str
    branding: str
    arch: str
    target_os: str
    is_official_build: bool
    shlib_perms: int
    info_vars: dict = dataclasses.field(default_factory=dict)
    include_setuid_sandbox: bool = True

    def get_binary_artifacts(self):
        progname = self.info_vars["PROGNAME"]
        artifacts = [
            Artifact(f"{progname}.stripped", progname, ArtifactType.BINARY, StandardPermissions.EXECUTABLE),
            Artifact("chrome_crashpad_handler.stripped", "chrome_crashpad_handler", ArtifactType.BINARY,
                     StandardPermissions.EXECUTABLE),
            Artifact("chrome_management_service.stripped", "chrome-management-service", ArtifactType.BINARY,
                     StandardPermissions.EXECUTABLE),
            Artifact("lib/libc++.so", "lib/libc++.so", ArtifactType.BINARY, self.shlib_perms, strip=True,
                     is_optional=True),
            Artifact("libvulkan.so.1.stripped", "libvulkan.so.1", ArtifactType.BINARY, self.shlib_perms,
                     is_optional=True),
            Artifact("libqt6_shim.so.stripped", "libqt6_shim.so", ArtifactType.BINARY, self.shlib_perms,
                     is_optional=True),
            Artifact("vk_swiftshader_icd.json", "vk_swiftshader_icd.json", ArtifactType.BINARY,
                     StandardPermissions.REGULAR, is_optional=True),
        ]
        if self.include_setuid_sandbox:
            artifacts.append(Artifact(f"{progname}_sandbox.stripped", "chrome-sandbox", ArtifactType.BINARY,
                                      StandardPermissions.SANDBOX))
        return artifacts

    def get_resource_artifacts(self):
        artifacts = [
            Artifact("resources.pak", "resources.pak", ArtifactType.RESOURCE, StandardPermissions.REGULAR),
            Artifact("icudtl.dat", "icudtl.dat", ArtifactType.RESOURCE, StandardPermissions.REGULAR),
            Artifact("default_apps", "default_apps", ArtifactType.DIRECTORY, is_optional=True),
        ]
        for pak in (self.output_dir / "locales").glob("*.pak"):
            artifacts.append(Artifact(pak.relative_to(self.output_dir), pathlib.Path("locales") / pak.name,
                                      ArtifactType.RESOURCE, StandardPermissions.REGULAR))
        return artifacts

    def get_icon_artifacts(self):
        raise AssertionError("pack.py packs no icon")
