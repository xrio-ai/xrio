// SPDX-License-Identifier: AGPL-3.0-only
import { timeoutMsLimits } from "@xrio/contract"
import { Option, Schema } from "effect"
import { Flag } from "effect/cli"

// What the commands that send the Engine a request read from their flags
// alike, whatever the request: a Fetch's, a Batch's or a Search's.

/**
 * `--timeout`: how many seconds `what` may take, the request's `timeoutMs`
 * in seconds, its bounds and its default the contract's
 * (`timeoutMsLimits`), so that the command line and the request cannot part.
 */
export const timeoutFlag = (what: string) => {
  const minimum = timeoutMsLimits.minimum / 1000
  const maximum = timeoutMsLimits.maximum / 1000
  const byDefault = timeoutMsLimits.byDefault / 1000
  return Flag.Int("timeout").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum, maximum }))),
    Flag.withDefault(byDefault),
    Flag.withDescription(`How many seconds ${what}, from ${minimum} to ${maximum}; ${byDefault} by default`)
  )
}

/**
 * A request's optional field `name`, for a request's object to spread: with
 * `given`'s value when its flag was given, and no field at all otherwise, so
 * that the request leaves it out rather than holding an empty one.
 */
export const fieldWhenGiven = <A>(name: string, given: Option.Option<A>): { readonly [field: string]: A } =>
  Option.match(given, { onNone: () => ({}), onSome: (value) => ({ [name]: value }) })
