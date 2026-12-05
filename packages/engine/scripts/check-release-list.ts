// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks a draft release's signed release list before a person publishes
 * the release (`ReleaseListCheck`):
 *
 *   node scripts/check-release-list.ts --downloads-at URL [--earlier-at URL]
 *     LIST FILE...
 *
 * LIST is the draft's `release-list.json`, as it is served, signed; each
 * FILE is one of the release's archives or its location database, which the
 * list's newest build must name, each once, by its URL under `--downloads-at`
 * and its SHA-256 and length. `--earlier-at` is the folder of the newest
 * release published before this one, whose build the list's second build
 * must be; without it, the list must hold its newest build alone. It exits
 * 0 only when every check passes, and otherwise prints why and exits 1.
 */
import { main } from "./ReleaseListCheck.ts"

main()
