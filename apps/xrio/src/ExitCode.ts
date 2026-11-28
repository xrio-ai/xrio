// SPDX-License-Identifier: AGPL-3.0-only
import type { ErrorType } from "@xrio/contract"
import { Runtime, Schema } from "effect"

/**
 * The code `xrio` exits with for each type of error, so that a
 * script can tell failures apart. Success is 0.
 */
export const exitCodes: { readonly [Type in ErrorType]: number } = {
  internal: 1,
  invalid_request: 2,
  unauthorized: 4,
  forbidden_target: 5,
  not_found: 6,
  rate_limited: 7,
  blocked: 8,
  navigation_failed: 9,
  timeout: 10,
  extraction_failed: 11,
  action_failed: 12
}

/** The command line could not be read: the same code as an invalid request. */
export const usageError = 2

/**
 * `xrio browser update` installed nothing, and the build `xrio` ran is kept:
 * the Persona library could not be read, so what this release runs cannot
 * be told; the release list could not be read; a newer build is one this
 * release is not made for; the list names no build this release runs where
 * it needs one, in place of a browser it is not made for, or where none is
 * installed for it; or the build could not be downloaded, verified or
 * installed. It is 1, the code of an internal failure too, as for any
 * command that fails for a reason of its own rather than the request's.
 */
export const notUpdated = 1

/** The Engine could not start: its settings, its state directory, the browser, the location database or the Proxy Source. */
export const engineUnavailable = 3

/**
 * Ends `xrio` with a code, once what it had to say is written. The runtime
 * exits with the code, and reports nothing more.
 */
export class Exit extends Schema.TaggedError<Exit>()("Exit", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code
  }
  override readonly [Runtime.errorReported] = false
}
