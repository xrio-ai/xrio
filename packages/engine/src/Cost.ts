// SPDX-License-Identifier: AGPL-3.0-only
import type { Cost } from "@xrio/contract"
import { Schema } from "effect"

/**
 * A price for a quantity, from 0 to 2^53 - 1, in any currency: more than any
 * currency's price of a gigabyte or an hour, and little enough that no count
 * a result can have makes its price overflow.
 */
export const Rate = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))

/**
 * What the Engine's traffic and browser time cost the user, from which each
 * result's `meta.cost` gives an estimated price, in whatever currency the
 * rates are in. Neither is set unless the user sets it: only the user knows
 * what their Proxy Source and their machines cost.
 */
export const Rates = Schema.Struct({
  /**
   * The price of a gigabyte, 1,000,000,000 bytes, of the Proxy Source's
   * traffic. Direct Sessions' traffic goes through none, and it prices none
   * of theirs.
   */
  perGigabyte: Schema.optionalKey(Rate),
  /** The price of an hour of browser time. */
  perBrowserHour: Schema.optionalKey(Rate)
})
export type Rates = typeof Rates.Type

/** The rates as settings give them. */
export type RatesSettings = typeof Rates.Encoded

/** The rates in the settings cannot be used. */
export class InvalidRates extends Schema.TaggedError<InvalidRates>()("InvalidRates", {
  reason: Schema.String
}) {}

const bytesPerGigabyte = 1_000_000_000
const msPerHour = 3_600_000

/**
 * `cost` with its estimated price under `rates`: each rate given applied to
 * what it prices, and no price when neither is given. When the result's
 * Sessions went `direct`, from the machine's own address through no Proxy
 * Source, the rate for a gigabyte prices none of their bytes, though it still
 * gives a price, so that a user who set it sees what it priced. A price
 * `cost` already has is replaced.
 */
export const priced = (cost: Cost, rates: Rates, { direct }: { readonly direct: boolean }): Cost => {
  const { price: _price, ...counts } = cost
  const { perBrowserHour, perGigabyte } = rates
  if (perGigabyte === undefined && perBrowserHour === undefined) return counts
  const trafficRate = direct ? 0 : perGigabyte ?? 0
  const price = (counts.bytes / bytesPerGigabyte) * trafficRate
    + (counts.browserMs / msPerHour) * (perBrowserHour ?? 0)
  return { ...counts, price: withoutNoise(price) }
}

// Rates are decimal amounts, which binary arithmetic leaves with a tail of
// noise, as in 0.1 + 0.2 = 0.30000000000000004. Twelve significant digits
// are more than any rate is given with, and drop it.
const withoutNoise = (price: number) => Number(price.toPrecision(12))

/**
 * What `costs` came to together, as for a request of several Fetches: their
 * bytes and browser time added up, and their prices, when any has one, each
 * having been priced by the same rates.
 */
export const total = (costs: ReadonlyArray<Cost>): Cost => {
  const counts = costs.reduce((sum, cost) => ({
    bytes: sum.bytes + cost.bytes,
    browserMs: sum.browserMs + cost.browserMs
  }), { bytes: 0, browserMs: 0 })
  const prices = costs.flatMap((cost) => cost.price ?? [])
  return prices.length === 0
    ? counts
    : { ...counts, price: withoutNoise(prices.reduce((sum, price) => sum + price, 0)) }
}
