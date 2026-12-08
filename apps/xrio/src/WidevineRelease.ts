// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Whether `xrio` has `xrio browser widevine`, the commands that supply
 * Google's Widevine module. Off: `xrio browser` registers none of them, run
 * from a package or from its source; and the package's build
 * (`scripts/build.ts`) puts `scripts/NoWidevineCommand.ts` in the place of
 * `WidevineCommand.ts`, and fails where its bundle holds that module or the
 * download anyway, so that no package, and no release, draft or image made
 * from one, holds their code. Two checks of the packed command, in
 * `infra/packages`, refuse a package that holds them whatever this says, so
 * that the change that turns it on changes them too: `check-command.sh`'s,
 * of the files a release's draft holds, and `command-check.mjs`'s, of the
 * installed command; and those of `infra/image` refuse an image's, as
 * `build.sh` packs it and as `check-image.sh` finds it given and installed.
 */
export const widevineShips: boolean = false
