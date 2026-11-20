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
