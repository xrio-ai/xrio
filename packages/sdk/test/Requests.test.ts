// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { XrioApiError } from "../src/index.ts"
import { clients, rejection, standIn } from "./StandIn.ts"

/** A request the stand-in received: its method, its path and its body as JSON. */
interface Received {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

/**
 * A stand-in on 127.0.0.1 that records each request it receives and answers
 * each with an error this client knows, so that a call ends as soon as its
 * request is sent; with both clients of it, and what it received.
 */
const recording = Effect.gen(function*() {
  const received: Array<Received> = []
  const url = yield* standIn((request, body, response) => {
    const json: unknown = JSON.parse(body)
    received.push({ method: request.method ?? "", path: request.url ?? "", body: json })
    response.writeHead(500, { "content-type": "application/json" }).end(
      JSON.stringify({ error: { type: "internal", message: "m", retryable: false } })
    )
  })
  const [client, promised] = yield* clients(url)
  return { client, promised, received }
})

/** A Fetch whose `url` is a getter of its class, which JSON does not write. */
class Getter {
  get url() {
    return "https://example.com/"
  }
}

/** A Fetch of one URL that writes itself, as JSON, as a Fetch of another. */
class Moved {
  readonly url = "https://example.com/"
  toJSON() {
    return { url: "https://other.example/" }
  }
}

/** A Fetch that JSON writes as nothing, as its `toJSON` gives `undefined`. */
class Nothing {
  readonly url = "https://example.com/"
  toJSON() {
    return undefined
  }
}

/** A Fetch that cannot be written as JSON. */
class Unwritable {
  readonly url = "https://example.com/"
  toJSON(): never {
    throw new Error("not this one")
  }
}

describe("A client's request", () => {
  it.effect("is sent as its caller wrote it, with no default filled in, through both clients", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      const fetch = { url: "https://example.com/" }
      const fetchUrls = { urls: ["https://example.com/a", "https://example.com/b"] } as const
      // A value the caller set to what happens to be the default is sent, since they wrote it.
      const batch = { urls: ["https://example.com/a"], formats: ["markdown"] } as const
      yield* Effect.flip(client.fetch(fetch))
      yield* Effect.flip(client.fetchUrls(fetchUrls))
      yield* Effect.flip(client.batch.submit(batch))
      yield* rejection(() => promised.fetch(fetch))
      yield* rejection(() => promised.fetchUrls(fetchUrls))
      yield* rejection(() => promised.batch.submit(batch))
      const each = [
        { method: "POST", path: "/v1/fetch", body: fetch },
        { method: "POST", path: "/v1/fetch", body: fetchUrls },
        { method: "POST", path: "/v1/batch", body: batch }
      ]
      assert.deepStrictEqual(received, [...each, ...each])
    }).pipe(Effect.scoped))

  it.effect("is checked as it is written, so that what is sent is what was checked, whatever object it is", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      // A getter JSON does not write: written as `{}`, which has no URL, and so refused before sending.
      const getter = yield* Effect.flip(client.fetch(new Getter()))
      assert.strictEqual(getter._tag, "InvalidRequest")
      // A `toJSON`: checked and sent as what it writes, the other URL.
      yield* Effect.flip(client.fetch(new Moved()))
      yield* rejection(() => promised.fetch(new Moved()))
      // A `toJSON` that throws: refused, not a defect.
      const unwritable = yield* Effect.flip(client.fetch(new Unwritable()))
      assert.strictEqual(unwritable._tag, "InvalidRequest")
      assert.include(unwritable.message, "cannot be written as JSON")
      // A `toJSON` that gives nothing: refused, not a defect.
      const nothing = yield* Effect.flip(client.fetch(new Nothing()))
      assert.strictEqual(nothing._tag, "InvalidRequest")
      assert.include(nothing.message, "cannot be written as JSON")
      for (
        const call of [
          () => promised.fetch(new Getter()),
          () => promised.fetch(new Nothing()),
          () => promised.fetch(new Unwritable())
        ]
      ) {
        const rejected = yield* rejection(call)
        assert.instanceOf(rejected, XrioApiError)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      const moved = { method: "POST", path: "/v1/fetch", body: { url: "https://other.example/" } }
      assert.deepStrictEqual(received, [moved, moved])
    }).pipe(Effect.scoped))

  it.effect("is still checked as the Engine checks it, and one it would refuse is not sent", () =>
    Effect.gen(function*() {
      const { client, promised, received } = yield* recording
      // A field the contract does not have, as a misspelling.
      const fetch = { url: "https://example.com/", formatz: ["markdown"] }
      const batch = { urls: ["https://example.com/"], timeoutMS: 1_000 } as const
      const refused = yield* Effect.flip(client.fetch(fetch))
      assert.strictEqual(refused._tag, "InvalidRequest")
      const refusedBatch = yield* Effect.flip(client.batch.submit(batch))
      assert.strictEqual(refusedBatch._tag, "InvalidRequest")
      for (const call of [() => promised.fetch(fetch), () => promised.batch.submit(batch)]) {
        const rejected = yield* rejection(call)
        assert.instanceOf(rejected, XrioApiError)
        assert.strictEqual(rejected instanceof XrioApiError ? rejected.type : "", "invalid_request")
      }
      assert.deepStrictEqual(received, [])
    }).pipe(Effect.scoped))
})
