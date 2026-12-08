// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a package's build puts in the place of `src/WidevineCommand.ts` while
 * `src/WidevineRelease.ts` keeps the Widevine commands out of packages: no
 * command, nothing for Widevine as `xrio serve` starts, whatever
 * `XRIO_WIDEVINE_DOWNLOAD` says, and no module for any browser, whatever the
 * Widevine folder holds.
 */
import { Effect } from "effect"

/** The commands `xrio browser` takes for Widevine, as `WidevineCommand.widevineCommands` gives them: none. */
export const widevineCommands = [] as const

/**
 * What `xrio serve` does for Widevine before its Engine starts, as
 * `WidevineCommand.widevineAtStart` gives it, given the settings it read:
 * nothing, and nothing is asked of Google, whatever `XRIO_WIDEVINE_DOWNLOAD`
 * says.
 */
export const widevineAtStart = (_reads: unknown) => Effect.void

/**
 * The Engine's options with the module its browsers load, and the warnings
 * of its look, as `WidevineCommand.withWidevineModule` gives them: `options`
 * as they are, so that no browser is given a module, and no hint file names
 * one, whatever the Widevine folder holds; and no warning.
 */
export const withWidevineModule = <Options>(options: Options) =>
  Effect.succeed({ options, warnings: [] as ReadonlyArray<string> })
