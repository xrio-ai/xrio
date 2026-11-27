// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { type BatchEvent, BatchServerEvent, NotFound } from "@xrio/contract"
import { Effect, Result, Schema, Stream } from "effect"
import { serverEventsOf, withRequestId } from "../src/RestHandlers.ts"
import { logged } from "./Logged.ts"

const ended: BatchEvent = { type: "batchEnded", sequence: 2, status: "completed" }

describe("withRequestId", () => {
  it.effect("answers a defect of the operation with internal under its own id, logged under that id first", () =>
    Effect.gen(function*() {
      let given = ""
      const { lines, result } = yield* logged(
        withRequestId("RestApi.test", (requestId) => {
          given = requestId
          return Effect.die(new Error("a bug"))
        })
      )
      assert.isTrue(Result.isFailure(result))
      const body = Result.isFailure(result) ? result.failure : undefined
      assert.deepStrictEqual([body?.error.type, body?.error.requestId], ["internal", given])
      assert.deepStrictEqual(lines.map(({ message, requestId }) => [message, requestId]), [
        ["The Engine failed to answer a request", given]
      ])
    }))

  it.effect("answers the operation's own error at its type under its own id", () =>
    Effect.gen(function*() {
      let given = ""
      const { result } = yield* logged(
        withRequestId("RestApi.test", (requestId) => {
          given = requestId
          return Effect.fail(new NotFound({ message: "No Batch has the id b" }))
        })
      )
      const body = Result.isFailure(result) ? result.failure : undefined
      assert.deepStrictEqual([body?.error.type, body?.error.requestId], ["not_found", given])
    }))
})

/** The events a stream gives, followed as the request `r1`, with the lines it logged. */
const followed = (events: Stream.Stream<BatchEvent, NotFound>) =>
  logged(Stream.runCollect(serverEventsOf(events, "r1")))

describe("serverEventsOf", () => {
  it.effect("gives each event as a result under the following request's id", () =>
    Effect.gen(function*() {
      const { result } = yield* followed(Stream.make(ended))
      assert.deepStrictEqual(Result.isSuccess(result) ? result.success : [], [
        { id: "2", event: "batchEnded", data: { data: ended, meta: { requestId: "r1" } } }
      ])
    }))

  it.effect("ends a stream that fails once begun with a failed event of its error, logged under the request's id", () =>
    Effect.gen(function*() {
      const { lines, result } = yield* followed(
        Stream.concat(Stream.make(ended), Stream.fail(new NotFound({ message: "No Batch has the id b" })))
      )
      const events = Result.isSuccess(result) ? result.success : []
      assert.deepStrictEqual(events.map((event) => event.event), ["batchEnded", "failed"])
      const last = events[1]
      assert.deepStrictEqual(last?.event === "failed" ? [last.data.error.type, last.data.error.requestId] : [], [
        "not_found",
        "r1"
      ])
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
    }))

  it.effect("ends a stream that dies with a failed event of internal, logged under the request's id", () =>
    Effect.gen(function*() {
      const { lines, result } = yield* followed(Stream.concat(Stream.make(ended), Stream.die(new Error("a bug"))))
      const last = Result.isSuccess(result) ? result.success[1] : undefined
      assert.strictEqual(last?.event === "failed" ? last.data.error.type : undefined, "internal")
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
    }))

  it.effect("ends a stream with a failed event of internal at an event its schema refuses, each event it gives one the encoder writes", () =>
    Effect.gen(function*() {
      // The schema takes no negative sequence: an event the Engine made wrongly, which the stream's encoder refuses.
      const wrong: BatchEvent = { type: "batchResumed", sequence: -1 }
      const { lines, result } = yield* followed(Stream.make(ended, wrong))
      const events = Result.isSuccess(result) ? result.success : []
      assert.deepStrictEqual(events.map((event) => event.event), ["batchEnded", "failed"])
      const last = events[1]
      assert.deepStrictEqual(last?.event === "failed" ? [last.data.error.type, last.data.error.requestId] : [], [
        "internal",
        "r1"
      ])
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), ["r1"])
      // Each event it gives is one the stream's encoder writes.
      for (const event of events) Schema.encodeSync(BatchServerEvent)(event)
    }))
})
