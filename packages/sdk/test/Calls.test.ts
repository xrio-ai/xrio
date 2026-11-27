// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { RestApi } from "@xrio/contract"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { OpenApi } from "effect/http-api"
import { declaredErrors } from "../src/Calls.ts"
import { EngineUnreachable, UnexpectedResponse } from "../src/ClientError.ts"
import * as XrioClient from "../src/XrioClient.ts"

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
  it("cover every operation of the REST API but its document, each with the errors the contract declares for it", () => {
    const operations = documented()
    assert.sameMembers([...Object.keys(declaredErrors), "engine.openApi"], [...operations.keys()])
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
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key: "k" }).pipe(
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
