// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Whether a package built from this checkout carries `xrio browser
 * widevine`, the commands that supply Google's Widevine module. Off: the
 * package's build (`scripts/build.ts`) puts `scripts/NoWidevineCommand.ts`
 * in the place of `WidevineCommand.ts`, and fails where its bundle holds
 * that module anyway, so that no package, and no release, draft or image
 * made from one, has the commands. `xrio` run from a checkout's source has
 * them either way. The packed command's check (`infra/packages`) fails
 * where a package's command takes them while this is off.
 */
export const widevineShips: boolean = false
