// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks a browser release's draft list, its signed release list, before a
 * person publishes the release (`DraftListCheck`):
 *
 *   node scripts/check-draft-list.ts --downloads-at URL --location-database FILE
 *     --unsigned TEXT [--earlier LIST] [--branch BRANCH] LIST PLATFORM=ARCHIVE...
 *
 * LIST is the draft's `release-list.json`, as it is served, signed, and it
 * must sign TEXT, the draft's `release-list.unsigned.json`, byte for byte.
 * Its newest build must be the one the list's writer writes from each
 * ARCHIVE, as its PLATFORM's download, and from FILE, as its location
 * database, with their URLs under `--downloads-at`. `--earlier` is the list
 * of the release published before this one, as it is served: LIST must be
 * that list with one build added first, and one an Engine that kept that
 * list takes, issued later, or at once with a signed text whose SHA-256 is
 * the greater. Without an earlier list, LIST holds its newest build alone.
 * If the branch serves BRANCH, LIST must also keep its builds and be taken
 * by an Engine that kept BRANCH. It exits 0 only when every check passes,
 * and otherwise prints why and exits 1.
 */
import { main } from "./DraftListCheck.ts"

main()
