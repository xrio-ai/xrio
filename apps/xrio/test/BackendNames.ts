// SPDX-License-Identifier: AGPL-3.0-only
import { SearchBackendName } from "@xrio/contract"

/**
 * The names a test that reads a text for Search Backends looks for: each
 * backend the contract lists, in its order, and last google, which is none,
 * so that a text offering it as one is found too. One list, so that the
 * tests of the help, `xrio config show` and the served document look for
 * the same names.
 */
export const backendNames: ReadonlyArray<string> = [...SearchBackendName.literals, "google"]

/** How often `text` holds each of `backendNames` as a word, in any letter case, in their order. */
export const namings = (text: string) =>
  backendNames.map((name) => text.match(new RegExp(String.raw`\b${name}\b`, "giu"))?.length ?? 0)
