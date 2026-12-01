// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { priced, Rate, total } from "../src/Cost.ts"

// 2.5 gigabytes and an hour and a half.
const counts = { bytes: 2_500_000_000, browserMs: 5_400_000 }

// Through a Proxy Source, and Direct.
const proxied = { direct: false }
const direct = { direct: true }

describe("priced", () => {
  it("gives no price without a rate, and drops one the cost had", () => {
    assert.deepStrictEqual(priced(counts, {}, proxied), counts)
    assert.deepStrictEqual(priced({ ...counts, price: 3 }, {}, proxied), counts)
  })

  it("prices the traffic by the gigabyte and the browser time by the hour", () => {
    assert.strictEqual(priced(counts, { perGigabyte: 4 }, proxied).price, 10)
    assert.strictEqual(priced(counts, { perBrowserHour: 0.5 }, proxied).price, 0.75)
    assert.strictEqual(priced(counts, { perGigabyte: 4, perBrowserHour: 0.5 }, proxied).price, 10.75)
  })

  it("leaves the counts as they were", () => {
    const { price: _price, ...rest } = priced(counts, { perGigabyte: 4, perBrowserHour: 0.5 }, proxied)
    assert.deepStrictEqual(rest, counts)
  })

  it("gives a price of 0 for rates of 0, and for a result that used nothing", () => {
    assert.strictEqual(priced(counts, { perGigabyte: 0, perBrowserHour: 0 }, proxied).price, 0)
    assert.strictEqual(priced({ bytes: 0, browserMs: 0 }, { perGigabyte: 4 }, proxied).price, 0)
  })

  it("keeps a small request's price, without the noise of binary arithmetic", () => {
    // A tenth of a gigabyte and a fifth of an hour at 1 each: 0.1 + 0.2.
    assert.strictEqual(
      priced({ bytes: 100_000_000, browserMs: 720_000 }, {
        perGigabyte: 1,
        perBrowserHour: 1
      }, proxied).price,
      0.3
    )
    // 52 kB at 8 a gigabyte and 1.1 s at 0.09 an hour.
    assert.strictEqual(
      priced({ bytes: 52_000, browserMs: 1_100 }, { perGigabyte: 8, perBrowserHour: 0.09 }, proxied)
        .price,
      0.0004435
    )
  })

  it("keeps a finite price at the highest rates for the highest counts", () => {
    const most = Schema.decodeUnknownSync(Rate)(Number.MAX_SAFE_INTEGER)
    const largest = { bytes: Number.MAX_SAFE_INTEGER, browserMs: Number.MAX_SAFE_INTEGER }
    assert.isTrue(Number.isFinite(priced(largest, { perGigabyte: most, perBrowserHour: most }, proxied).price))
    assert.throws(() => Schema.decodeUnknownSync(Rate)(Number.MAX_SAFE_INTEGER + 2))
  })

  it("prices no Direct traffic, though a rate for it still gives a price", () => {
    assert.strictEqual(priced(counts, { perGigabyte: 4 }, direct).price, 0)
    assert.strictEqual(priced(counts, { perGigabyte: 4, perBrowserHour: 0.5 }, direct).price, 0.75)
    assert.deepStrictEqual(priced(counts, {}, direct), counts)
  })
})

describe("total", () => {
  it("adds up the counts, and the prices when any has one, without binary arithmetic's tail", () => {
    assert.deepStrictEqual(total([]), { bytes: 0, browserMs: 0 })
    assert.deepStrictEqual(total([counts, counts]), { bytes: 5_000_000_000, browserMs: 10_800_000 })
    assert.deepStrictEqual(
      total([{ ...counts, price: 0.1 }, { ...counts, price: 0.2 }]),
      { bytes: 5_000_000_000, browserMs: 10_800_000, price: 0.3 }
    )
  })
})
