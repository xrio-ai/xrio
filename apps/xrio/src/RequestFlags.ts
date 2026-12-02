// SPDX-License-Identifier: AGPL-3.0-only
import { timeoutMsLimits } from "@xrio/contract"
import { Option, Schema } from "effect"
import { Flag } from "effect/cli"

// What the commands that send the Engine a request read from their flags
// alike, whatever the request: a Fetch's, a Search's, a Map's, a Batch's or a Crawl's.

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

/** `description` with `sentence` added after a period, or `description` alone when there is no sentence. */
export const withSentence = (description: string, sentence: string | undefined) =>
  sentence === undefined ? description : `${description}. ${sentence}`

/**
 * `country` with its ASCII letters alone in upper case, so that a letter
 * whose upper case is two, as `ß`'s `SS`, cannot make a code the caller did
 * not type; and only when it is two code units long, as a code is, so that
 * a longer value, which the decoder refuses whatever its case, is not read
 * through before it is refused.
 */
export const countryCased = (country: string) =>
  country.length === 2 ? country.replace(/[a-z]/gu, (letter) => letter.toUpperCase()) : country

/**
 * `--country`, described by `description`: a country code in either case,
 * sent in upper case (`countryCased`), for the request's decoder to refuse
 * anything that is not a code.
 */
export const countryFlag = (description: string) =>
  Flag.String("country").pipe(Flag.map(countryCased), Flag.optional, Flag.withDescription(description))

/**
 * A request's optional field `name`, for a request's object to spread: with
 * `given`'s value when its flag was given, and no field at all otherwise, so
 * that the request leaves it out rather than holding an empty one.
 */
export const fieldWhenGiven = <A>(name: string, given: Option.Option<A>): { readonly [field: string]: A } =>
  Option.match(given, { onNone: () => ({}), onSome: (value) => ({ [name]: value }) })
