// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { runInNewContext } from "node:vm"
import { askOnDeviceModel, askUserMedia, batteryState, deepest, fastestBatch, readLimits } from "./Probe.ts"

/** Asks through the probe's own source, with `getUserMedia` answering as `answer` does. */
const ask = (answer: () => Promise<unknown>, bound: number): Promise<unknown> =>
  Promise.resolve(evaluated(askUserMedia)({ getUserMedia: answer }, { audio: true }, bound))

/** The probe's own function `source`, as a page runs it. */
const evaluated = (source: string): (...parameters: ReadonlyArray<unknown>) => unknown => {
  const result: unknown = runInNewContext(source, { setTimeout, structuredClone })
  if (typeof result !== "function") throw new TypeError("The source is not a function")
  return (...parameters) => Reflect.apply(result, undefined, parameters)
}

describe("askUserMedia", () => {
  it("answers pending once its bound passes, when getUserMedia never answers", async () => {
    assert.strictEqual(await ask(() => new Promise(() => {}), 20), "pending")
  })

  it("answers the name of the error getUserMedia rejects with", async () => {
    assert.strictEqual(
      await ask(() => Promise.reject(Object.assign(new Error("no device"), { name: "NotFoundError" })), 1000),
      "NotFoundError"
    )
  })

  it("answers allowed, and stops the tracks it was given", async () => {
    const stopped: Array<string> = []
    const stream = {
      getTracks: () => ["audio", "video"].map((kind) => ({ stop: () => stopped.push(kind) }))
    }
    assert.strictEqual(await ask(() => Promise.resolve(stream), 1000), "allowed")
    assert.deepStrictEqual(stopped, ["audio", "video"])
  })
})

/** An on-device model interface whose calls answer as `availability` and `create` do. */
const model = (availability: () => unknown, create: () => unknown) => ({ availability, create })

/** Asks through the probe's own source, as a page runs it. */
const askModel = (asked: ReturnType<typeof model>, bound: number): Promise<unknown> =>
  Promise.resolve(evaluated(askOnDeviceModel)(asked, bound))

const notSupported = () => Object.assign(new Error("no model"), { name: "NotSupportedError" })
const never = () => new Promise(() => {})

describe("askOnDeviceModel", () => {
  it("answers pending for each call that has not answered once its bound passes", async () => {
    assert.deepStrictEqual(await askModel(model(never, never), 20), { availability: "pending", create: "pending" })
  })

  it("answers the availability, and the name and message of the error a session is refused with", async () => {
    assert.deepStrictEqual(
      await askModel(model(() => Promise.resolve("unavailable"), () => Promise.reject(notSupported())), 1000),
      { availability: "unavailable", create: "NotSupportedError: no model" }
    )
  })

  it("tells a call that throws from one that rejects, and a session from an answer", async () => {
    assert.deepStrictEqual(
      await askModel(
        model(() => {
          throw notSupported()
        }, () => Promise.resolve({ prompt: () => "" })),
        1000
      ),
      { availability: "threw NotSupportedError: no model", create: "created" }
    )
  })
})

describe("batteryState", () => {
  const state = evaluated(batteryState)

  it("reads a battery's changing measurements alike from one browser's run to the next", () => {
    const before = state({ charging: false, level: 0.81, chargingTime: Infinity, dischargingTime: 5400 })
    const after = state({ charging: false, level: 0.8, chargingTime: Infinity, dischargingTime: 5160 })
    assert.deepStrictEqual(after, before)
    assert.deepStrictEqual(before, {
      charging: false,
      level: "partial",
      chargingTime: "Infinity",
      dischargingTime: "estimate"
    })
  })

  it("keeps a host on mains power as every browser reports it, and whether a battery charges", () => {
    assert.deepStrictEqual(state({ charging: true, level: 1, chargingTime: 0, dischargingTime: Infinity }), {
      charging: true,
      level: 1,
      chargingTime: 0,
      dischargingTime: "Infinity"
    })
    assert.notDeepEqual(
      state({ charging: true, level: 0.5, chargingTime: 1800, dischargingTime: Infinity }),
      state({ charging: false, level: 0.5, chargingTime: Infinity, dischargingTime: 1800 })
    )
  })
})

describe("fastestBatch", () => {
  const fastest = evaluated(fastestBatch)

  it("times storage on disk as fast though load slows every batch but one", () => {
    let time = 0
    // 2 µs an access, as on disk, and 50 ms more at the start of each of the
    // first 19 batches, where 2000 accesses timed as one run take 950 ms.
    const access = (index: number) => {
      if (index % 100 === 0 && index < 1900) time += 50
      time += 0.002
    }
    assert.isBelow(Number(fastest(access, () => time)), 1)
  })

  it("times storage in memory as slow in every batch", () => {
    let time = 0
    // 39 µs an access, as in the fastest batch of reads measured in memory, 3.9 ms for 100.
    assert.isAtLeast(Number(fastest(() => (time += 0.039), () => time)), 1)
  })
})

/** An attempt that throws `error` above `limit`, as running out of stack would. */
const failingAbove = (limit: number, error: () => Error) => (n: number) => {
  if (n > limit) throw error()
}

describe("deepest", () => {
  it("finds the largest depth that runs, for a RangeError and for a SyntaxError", () => {
    for (const limit of [0, 1, 2, 37, 896, 1024, 15_509]) {
      assert.strictEqual(evaluated(deepest)(failingAbove(limit, () => new RangeError("stack"))), limit)
      assert.strictEqual(evaluated(deepest)(failingAbove(limit, () => new SyntaxError("stack"))), limit)
    }
  })

  it("throws on any other error, which no stack gives", () => {
    assert.throws(() => evaluated(deepest)(failingAbove(10, () => new TypeError("not a stack"))), "not a stack")
  })

  it("stops at 2^20 when nothing fails", () => {
    assert.strictEqual(evaluated(deepest)(() => undefined), 1_048_576)
  })
})

describe("readLimits", () => {
  it("reads a depth for every shape, each where V8 runs out of stack", () => {
    const limits = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Int))(evaluated(readLimits)())
    assert.deepStrictEqual(Object.keys(limits), [
      "array",
      "parentheses",
      "object",
      "functionBodies",
      "template",
      "unary",
      "arrayInParentheses",
      "regexpGroups",
      "structuredClone"
    ])
    for (const [name, depth] of Object.entries(limits)) {
      assert.isAbove(depth, 100, name)
      // Node runs a regular expression of 2^20 nested groups, where a
      // browser runs out of stack far sooner, so only there may it reach the cap.
      if (name !== "regexpGroups") assert.isBelow(depth, 1_048_576, `${name} runs out of stack`)
    }
  })
})
