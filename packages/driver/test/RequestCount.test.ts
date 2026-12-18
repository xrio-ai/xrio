// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import * as RequestCount from "../src/RequestCount.ts"

const { briefMs, quietMs, silentMs } = RequestCount

describe("RequestCount", () => {
  it("is idle with no request, and half a second after the last one ended", () => {
    const count = RequestCount.make()
    assert.isTrue(count.idle(0))
    count.sent("R1", "Fetch", 0)
    assert.isFalse(count.idle(100))
    count.heard("R1", 100)
    count.ended("R1", 200)
    assert.isFalse(count.idle(200 + quietMs - 1))
    assert.isTrue(count.idle(200 + quietMs))
  })

  it("counts a request with no response however long it waits, so that a slow first call of a chain holds the wait", () => {
    const count = RequestCount.make()
    count.sent("R1", "Fetch", 0)
    assert.isFalse(count.idle(3_200))
    assert.isFalse(count.dataIdle(3_200))
    // Its answer comes, and the next of the chain is sent at once.
    count.heard("R1", 3_200)
    count.ended("R1", 3_250)
    count.sent("R2", "Fetch", 3_300)
    assert.isFalse(count.idle(3_300 + quietMs))
    assert.isFalse(count.dataIdle(3_300 + quietMs))
    count.ended("R2", 3_900)
    assert.isTrue(count.idle(3_900 + quietMs))
    assert.isTrue(count.dataIdle(3_900 + quietMs))
  })

  it("stops counting a body that went silent a second after its last data, though it never ends", () => {
    const count = RequestCount.make()
    count.sent("R1", "Fetch", 0)
    count.heard("R1", 50)
    // Data keeps coming in chunks, each well within a second of the one before.
    for (const at of [400, 800, 1_200]) count.heard("R1", at)
    assert.isFalse(count.idle(1_200 + silentMs - 1))
    // Silent since: it stopped counting at 2_200, and the network is idle half a second later.
    assert.isFalse(count.idle(1_200 + silentMs + quietMs - 1))
    assert.isTrue(count.idle(1_200 + silentMs + quietMs))
    assert.isTrue(count.dataIdle(1_200 + silentMs + quietMs))
    // Its end, long after, changes nothing.
    count.ended("R1", 20_000)
    assert.isTrue(count.idle(20_000))
  })

  it("counts a silent body again once data comes for it again", () => {
    const count = RequestCount.make()
    count.sent("R1", "Fetch", 0)
    count.heard("R1", 0)
    assert.isTrue(count.idle(silentMs + quietMs))
    count.heard("R1", 3_000)
    assert.isFalse(count.idle(3_000))
    assert.isTrue(count.idle(3_000 + silentMs + quietMs))
  })

  it("stops counting a beacon or a CORS preflight two seconds after it was sent, answered or not", () => {
    for (const type of ["Ping", "Preflight"]) {
      const count = RequestCount.make()
      count.sent("R1", type, 0)
      assert.isFalse(count.idle(briefMs - 1), type)
      // It brings the page no data.
      assert.isTrue(count.dataIdle(0), type)
      assert.isFalse(count.idle(briefMs + quietMs - 1), type)
      assert.isTrue(count.idle(briefMs + quietMs), type)
    }
    // Answered and still sending data, it stops all the same.
    const count = RequestCount.make()
    count.sent("R1", "Ping", 0)
    for (let at = 100; at <= 3_000; at += 100) count.heard("R1", at)
    assert.isTrue(count.idle(3_000))
    // Silent a second, it stopped at 1 s; data that comes as its two seconds end changes nothing.
    const late = RequestCount.make()
    late.sent("R1", "Ping", 0)
    late.heard("R1", 0)
    late.heard("R1", briefMs)
    assert.isTrue(late.idle(briefMs))
  })

  it("counts a request of a script's, a POST among them, until it is answered, as a site's API can answer late", () => {
    for (const type of ["Fetch", "XHR", undefined]) {
      const count = RequestCount.make()
      count.sent("R1", type, 0)
      assert.isFalse(count.idle(10_000), String(type))
      assert.isFalse(count.dataIdle(10_000), String(type))
      count.heard("R1", 10_000)
      count.ended("R1", 10_100)
      assert.isTrue(count.idle(10_100 + quietMs), String(type))
    }
  })

  it("starts a redirected request over, as the type it goes on with", () => {
    const count = RequestCount.make()
    count.sent("R1", "Ping", 0)
    count.heard("R1", 1_500)
    count.sent("R1", "Fetch", 1_500)
    assert.isFalse(count.idle(briefMs + quietMs + 1_000))
    count.ended("R1", 4_000)
    assert.isTrue(count.idle(4_000 + quietMs))
  })

  it("ignores the events of requests it was never told were sent", () => {
    const count = RequestCount.make()
    count.heard("R9", 0)
    count.ended("R9", 0)
    assert.isTrue(count.idle(0))
  })

  it.prop(
    "is idle exactly when no request counted at any moment of the last half second, by the rules on each",
    [Requests, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12_000 }))],
    ([made, now]) => {
      // Data for a request comes before it ends, as the page's network reports it.
      const requests = made.map((request) => ({
        ...request,
        heard: request.heard.filter((after) => request.endsAfter === undefined || after < request.endsAfter)
      }))
      const count = RequestCount.make()
      // Every event up to `now`, in order of time, as the page's network reports them.
      const events = requests.flatMap((request, index) => {
        const id = `R${index}`
        const { endsAfter, sentAt } = request
        return [
          { at: sentAt, order: 0, apply: () => count.sent(id, request.brief ? "Ping" : "Fetch", sentAt) },
          ...request.heard.map((after) => ({
            at: sentAt + after,
            order: 1,
            apply: () => count.heard(id, sentAt + after)
          })),
          ...(endsAfter === undefined ? [] : [{
            at: sentAt + endsAfter,
            order: 2,
            apply: () => count.ended(id, sentAt + endsAfter)
          }])
        ]
      }).filter(({ at }) => at <= now).toSorted((a, b) => a.at - b.at || a.order - b.order)
      for (const { apply } of events) apply()
      const model = (data: boolean) => {
        for (let moment = Math.max(0, now - quietMs); moment <= now; moment++) {
          if (requests.some((request) => (!data || !request.brief) && counts(request, moment))) return false
        }
        return true
      }
      assert.strictEqual(count.idle(now), model(false), JSON.stringify({ requests, now }))
      assert.strictEqual(count.dataIdle(now), model(true), JSON.stringify({ requests, now }))
    }
  )
})

/** A request as the property test makes it: when it is sent, when data for it comes, and when it ends, if it does. */
interface Made {
  readonly brief: boolean
  readonly sentAt: number
  readonly heard: ReadonlyArray<number>
  readonly endsAfter: number | undefined
}

const Requests = Schema.Array(
  Schema.Struct({
    brief: Schema.Boolean,
    sentAt: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_000 })),
    // Offsets from its sending, in any order: each is a time data came, the earliest its response.
    heard: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_000 }))).check(
      Schema.isMaxLength(4)
    ),
    endsAfter: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6_000 })))
  })
).check(Schema.isMaxLength(5))

/**
 * Whether `request` counts at `moment`, from the definition: sent and not yet
 * ended, its latest data, if any came, less than `silentMs` before, and, for
 * a beacon or a preflight, open less than `briefMs`.
 */
const counts = (request: Made, moment: number): boolean => {
  if (moment < request.sentAt) return false
  if (request.endsAfter !== undefined && moment >= request.sentAt + request.endsAfter) return false
  const heard = request.heard.map((after) => request.sentAt + after).filter((at) => at <= moment)
  if (heard.length > 0 && moment >= Math.max(...heard) + silentMs) return false
  return !request.brief || moment < request.sentAt + briefMs
}
