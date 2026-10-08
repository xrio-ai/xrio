// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { networkInterfaces } from "node:os"

/** The parity harness cannot run: a browser is not named, or the network is not isolated. */
export class ReferenceSetupError extends Schema.TaggedError<ReferenceSetupError>()("ReferenceSetupError", {
  message: Schema.String
}) {}

/**
 * The executable a variable names. The harness fails without it rather than
 * skip, since a run that compared nothing must not pass.
 */
export const executable = (variable: string, what: string) => {
  const path = process.env[variable]
  return path === undefined || path === ""
    ? Effect.fail(new ReferenceSetupError({ message: `Name ${what} in ${variable}` }))
    : Effect.succeed(path)
}

/**
 * Fails unless the harness runs in a network namespace with loopback alone,
 * as `tests/reference/isolated.sh` makes one. A BrowserContext's proxy does
 * not hold a browser's own background requests, so without it they could
 * leave the host, and answers from outside could reach the comparison.
 */
export const checkIsolated = Effect.fn("Setup.checkIsolated")(function*() {
  const names = Object.keys(networkInterfaces())
  if (names.length === 1 && names[0] === "lo") return names
  return yield* new ReferenceSetupError({
    message: `The parity harness runs only in a network namespace with loopback alone, and this one has ${
      names.join(", ")
    }: run it through tests/reference/isolated.sh`
  })
})
