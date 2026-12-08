// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a package's build puts in the place of `src/WidevineCommand.ts` while
 * `src/WidevineRelease.ts` keeps the Widevine commands out of packages: no
 * command, and nothing for Widevine as `xrio serve` starts, whatever
 * `XRIO_WIDEVINE_DOWNLOAD` says.
 */
import { Effect } from "effect"

export const widevineCommands = [] as const

export const widevineAtStart = (_reads: unknown) => Effect.void
