// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Checks a published browser release's list before the `release-list`
 * branch serves it (`PublishedListCheck`):
 *
 *   node scripts/check-published-list.ts --unsigned TEXT --version VERSION --downloads-at URL
 *     --assets ASSETS [--branch BRANCH | --nightly] LIST
 *
 * LIST is the release's `release-list.json`, as it is served, signed, and it
 * must sign TEXT, the release's `release-list.unsigned.json`, byte for byte;
 * its newest build must be VERSION, the release tag's, with every file of it
 * in the folder URL, the release's own under its tag, and among ASSETS, the
 * release's files as GitHub gives them in JSON, of the SHA-256 and size the
 * list gives. If the branch serves BRANCH, LIST must also keep its builds
 * and be taken by an Engine that kept BRANCH. Use --nightly for a nightly
 * list without a stable branch to compare. It exits 0 only when every
 * check passes, and otherwise prints why and exits 1.
 */
import { main } from "./PublishedListCheck.ts"

main()
