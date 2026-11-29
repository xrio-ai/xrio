// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { NotFound, RestApi } from "@xrio/contract"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { OpenApi } from "effect/http-api"
import { declaredErrors } from "../src/Calls.ts"
import { EngineUnreachable, UnexpectedResponse } from "../src/ClientError.ts"
import * as XrioClient from "../src/XrioClient.ts"
import { key } from "./StandIn.ts"

const spec = OpenApi.fromApi(RestApi)

/**
 * Each operation of the document by its id, `group.endpoint`, with the tags of
 * the errors its responses refer to, each schema named for its error
 * (`BlockedError`).
 */
const documented = () =>
  new Map(
    Object.values(spec.paths).flatMap((item) =>
      Object.values(item ?? {}).flatMap((operation) =>
        typeof operation === "object" && operation !== null && "operationId" in operation
          ? [
            [
              operation.operationId,
              [...JSON.stringify(operation).matchAll(/#\/components\/schemas\/(\w+)Error"/g)].map(([, tag]) => tag)
            ] as const
          ]
          : []
      )
    )
  )

describe("The calls", () => {
  it("cover every operation of the REST API but its document and what the Engine says of itself, each with the errors the contract declares for it", () => {
    const operations = documented()
    // What the Engine says of itself is not sent because no SDK's call for it exists yet; a later change adds it.
    assert.sameMembers([...Object.keys(declaredErrors), "engine.openApi", "engine.describe"], [...operations.keys()])
    for (const [operation, tags] of Object.entries(declaredErrors)) {
      assert.sameMembers([...tags], [...new Set(operations.get(operation))], operation)
    }
  })
})

/** A runtime's `fetch` that answers every request with `body`, at status 200, as JSON. */
const answering = (body: () => ReadableStream<Uint8Array>): typeof globalThis.fetch => async () =>
  new Response(body(), { status: 200, headers: { "content-type": "application/json" } })

describe("A call's answer", () => {
  it.effect("is EngineUnreachable when its body's read fails without a system error code, and not for a whole body", () =>
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
      const failing = answering(() =>
        new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) })
      )
      const failure = yield* Effect.flip(client.health.pipe(Effect.provideService(FetchHttpClient.Fetch, failing)))
      assert.instanceOf(failure, EngineUnreachable)
      // A whole body that is not JSON is an answer, one the contract does not describe.
      const whole = answering(() => new Response("{").body ?? new ReadableStream())
      const notJson = yield* Effect.flip(client.health.pipe(Effect.provideService(FetchHttpClient.Fetch, whole)))
      assert.instanceOf(notJson, UnexpectedResponse)
    }))
})

/** A runtime's `fetch` that refuses every request with `unauthorized`, its body's `requestId` the one given. */
const refusing = (requestId?: string): typeof globalThis.fetch => async () =>
  new Response(
    JSON.stringify({
      error: {
        type: "unauthorized",
        message: "No key",
        retryable: false,
        ...(requestId === undefined ? {} : { requestId })
      }
    }),
    { status: 401, headers: { "content-type": "application/json" } }
  )

describe("The Effect client's failure", () => {
  it.effect("carries the id the Engine gave the request, as its answer gave it, beside the contract's error", () =>
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
      const identified = yield* Effect.flip(
        client.health.pipe(Effect.provideService(FetchHttpClient.Fetch, refusing("r7")))
      )
      assert.strictEqual(identified._tag, "Unauthorized")
      assert.strictEqual(identified._tag === "Unauthorized" ? identified.requestId : "", "r7")
      // The contract's own fields are as they were.
      assert.strictEqual(identified.message, "No key")
      const unidentified = yield* Effect.flip(
        client.health.pipe(Effect.provideService(FetchHttpClient.Fetch, refusing()))
      )
      assert.strictEqual(unidentified._tag, "Unauthorized")
      assert.isUndefined(unidentified._tag === "Unauthorized" ? unidentified.requestId : "")
      assert.notProperty(unidentified, "requestId")
    }))

  it.effect("holds no id for a request refused before it was sent, which had no answer", () =>
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
      const unsent = yield* Effect.flip(client.batch.get("."))
      assert.strictEqual(unsent._tag, "InvalidRequest")
      assert.notProperty(unsent, "requestId")
    }))

  it("takes a contract error a program makes as its failure, as the id is an optional field", () => {
    // Checked by the compiler, as `pnpm typecheck` builds the tests: a stand-in service's error is a failure of the
    // client's type.
    const made: XrioClient.Failure<NotFound> = new NotFound({ message: "made" })
    assert.notProperty(made, "requestId")
  })
})
