// SPDX-License-Identifier: AGPL-3.0-only
import { Context } from "effect"

/**
 * Whether `xrio` has `xrio browser widevine`, the commands that supply
 * Google's Widevine module, downloaded or copied from Google Chrome;
 * `XRIO_WIDEVINE_DOWNLOAD`, `xrio serve`'s opt-in to the download as it
 * starts, by which a container of the image is told to make it; and the
 * module's loading, by the browsers of the Engine `xrio serve` and `xrio
 * fetch` start. Off: `xrio browser` registers none of the commands, `xrio
 * serve` takes no notice of the variable, and no browser is given a module,
 * run from a package or from its source; and the
 * package's build (`scripts/build.ts`) puts `scripts/NoWidevineCommand.ts`
 * in the place of `WidevineCommand.ts`, and fails where its bundle holds
 * that module, the download, the copy or their Widevine folder's module
 * anyway, so that no package, and no release, draft or image made from one,
 * holds their code. Two checks of the packed command, in `infra/packages`,
 * refuse a package that holds them whatever this says, so that the change
 * that turns it on changes them too: `check-command.sh`'s, of the files a
 * release's draft holds, and `command-check.mjs`'s, of the installed
 * command's Widevine commands and of `xrio serve`'s variable; and those of
 * `infra/image` refuse an image's, as `build.sh` packs it and as
 * `check-image.sh` finds it given and installed.
 */
export const widevineShips: boolean = false

/**
 * Whether `xrio serve` reads `XRIO_WIDEVINE_DOWNLOAD`: `widevineShips`, as
 * every caller takes it. Users have no setting for it; a test of the order
 * of `xrio serve`'s steps gives true, run from source, where a package's
 * build has put a stand-in that does nothing in the place of what it runs.
 */
export const ServeTakesWidevine = Context.Reference<boolean>("xrio/xrio/WidevineRelease/ServeTakesWidevine", {
  defaultValue: () => widevineShips
})

/**
 * Whether the browsers of the Engine `xrio serve` and `xrio fetch` start
 * load the module in the Widevine folder (`WidevineCommand.withWidevineModule`):
 * `widevineShips`, as every caller takes it. Users have no setting for it;
 * a test of where the commands look for the module gives true, run from
 * source, where a package's build has put a stand-in that gives none in the
 * place of what they run.
 */
export const EngineLoadsWidevine = Context.Reference<boolean>("xrio/xrio/WidevineRelease/EngineLoadsWidevine", {
  defaultValue: () => widevineShips
})
