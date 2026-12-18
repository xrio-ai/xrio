// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import * as RequestCount from "../src/RequestCount.ts"

const { quietMs, sendMs, silentMs } = RequestCount

describe("RequestCount", () => {
  it("is idle with no request, and half a second after the last one ended", () => {
    const count = RequestCount.make()
    assert.isTrue(count.idle(0))
    count.sent("R1", "GET", 0)
    assert.isFalse(count.idle(100))
    count.heard("R1", 100)
    count.ended("R1", 200)
    assert.isFalse(count.idle(200 + quietMs - 1))
    assert.isTrue(count.idle(200 + quietMs))
  })

  it("counts a GET with no response however long it waits, so that a slow first call of a chain holds the wait", () => {
    const count = RequestCount.make()
    count.sent("R1", "GET", 0)
    assert.isFalse(count.idle(3_200))
    assert.isFalse(count.getsIdle(3_200))
    // Its answer comes, and the next of the chain is sent at once.
    count.heard("R1", 3_200)
    count.ended("R1", 3_250)
    count.sent("R2", "GET", 3_300)
    assert.isFalse(count.idle(3_300 + quietMs))
    assert.isFalse(count.getsIdle(3_300 + quietMs))
    count.ended("R2", 3_900)
    assert.isTrue(count.idle(3_900 + quietMs))
    assert.isTrue(count.getsIdle(3_900 + quietMs))
  })

  it("stops counting a body that went silent a second after its last data, though it never ends", () => {
    const count = RequestCount.make()
    count.sent("R1", "GET", 0)
    count.heard("R1", 50)
    // Data keeps coming in chunks, each well within a second of the one before.
    for (const at of [400, 800, 1_200]) count.heard("R1", at)
    assert.isFalse(count.idle(1_200 + silentMs - 1))
    // Silent since: it stopped counting at 2_200, and the network is idle half a second later.
    assert.isFalse(count.idle(1_200 + silentMs + quietMs - 1))
    assert.isTrue(count.idle(1_200 + silentMs + quietMs))
    assert.isTrue(count.getsIdle(1_200 + silentMs + quietMs))
    // Its end, long after, changes nothing.
    count.ended("R1", 20_000)
    assert.isTrue(count.idle(20_000))
  })

  it("counts a silent body again once data comes for it again", () => {
    const count = RequestCount.make()
    count.sent("R1", "GET", 0)
    count.heard("R1", 0)
    assert.isTrue(count.idle(silentMs + quietMs))
    count.heard("R1", 3_000)
    assert.isFalse(count.idle(3_000))
    assert.isTrue(count.idle(3_000 + silentMs + quietMs))
  })

  it("stops counting a request other than a GET or a HEAD two seconds after it was sent, answered or not", () => {
    for (const method of ["POST", "PUT", "OPTIONS"]) {
      const count = RequestCount.make()
      count.sent("R1", method, 0)
      assert.isFalse(count.idle(sendMs - 1), method)
      // A GET counts none of it.
      assert.isTrue(count.getsIdle(0), method)
      assert.isFalse(count.idle(sendMs + quietMs - 1), method)
      assert.isTrue(count.idle(sendMs + quietMs), method)
    }
    // Answered and still sending data, it stops all the same.
    const count = RequestCount.make()
    count.sent("R1", "POST", 0)
    for (let at = 100; at <= 3_000; at += 100) count.heard("R1", at)
    assert.isTrue(count.idle(3_000))
    // A HEAD counts as a GET does.
    count.sent("R2", "HEAD", 3_000)
    assert.isFalse(count.idle(3_000 + sendMs + quietMs))
    assert.isFalse(count.getsIdle(3_000 + sendMs + quietMs))
  })

  it("starts a redirected request over, as the method it goes on with", () => {
    const count = RequestCount.make()
    count.sent("R1", "POST", 0)
    // A 303 sends it on as a GET, which counts until its response.
    count.heard("R1", 1_500)
    count.sent("R1", "GET", 1_500)
    assert.isFalse(count.idle(sendMs + quietMs + 1_000))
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
    ([requests, now]) => {
      const count = RequestCount.make()
      // Every event up to `now`, in order of time, as the page's network reports them.
      const events = requests.flatMap((request, index) => {
        const id = `R${index}`
        const { endsAfter, sentAt } = request
        return [
          { at: sentAt, order: 0, apply: () => count.sent(id, request.gets ? "GET" : "POST", sentAt) },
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
      const model = (gets: boolean) => {
        for (let moment = Math.max(0, now - quietMs); moment <= now; moment++) {
          if (requests.some((request) => (!gets || request.gets) && counts(request, moment))) return false
        }
        return true
      }
      assert.strictEqual(count.idle(now), model(false), JSON.stringify({ requests, now }))
      assert.strictEqual(count.getsIdle(now), model(true), JSON.stringify({ requests, now }))
    }
  )
})

/** A request as the property test makes it: when it is sent, when data for it comes, and when it ends, if it does. */
interface Made {
  readonly gets: boolean
  readonly sentAt: number
  readonly heard: ReadonlyArray<number>
  readonly endsAfter: number | undefined
}

const Requests = Schema.Array(
  Schema.Struct({
    gets: Schema.Boolean,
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
 * a request other than a GET or a HEAD, open less than `sendMs`.
 */
const counts = (request: Made, moment: number): boolean => {
  if (moment < request.sentAt) return false
  if (request.endsAfter !== undefined && moment >= request.sentAt + request.endsAfter) return false
  const heard = request.heard.map((after) => request.sentAt + after).filter((at) => at <= moment)
  if (heard.length > 0 && moment >= Math.max(...heard) + silentMs) return false
  return request.gets || moment < request.sentAt + sendMs
}
