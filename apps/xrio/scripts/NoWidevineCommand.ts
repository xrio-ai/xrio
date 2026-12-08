// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a package's build puts in the place of `src/WidevineCommand.ts` while
 * `src/WidevineRelease.ts` keeps the Widevine commands out of packages: no
 * command, and nothing for Widevine as `xrio serve` starts, whatever
 * `XRIO_WIDEVINE_DOWNLOAD` says.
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
