// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { UnexpectedResponse } from "../src/ClientError.ts"
import { createClient } from "../src/index.ts"
import * as XrioClient from "../src/XrioClient.ts"
import { asIf, key, rejection, standIn } from "./StandIn.ts"

/** A request a stand-in received: its method, its path, and the key it carried, if any. */
interface Received {
  readonly method: string
  readonly path: string
  readonly authorization: string | undefined
}

/** The path and query a redirect points to, which no refusal may quote. */
const elsewhere = "/v1/elsewhere?token=held-back"

/** `FetchHttpClient` set not to follow a redirect, as the Effect client's documentation says a program sets it. */
const notFollowing = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))
)

/** A stand-in on 127.0.0.1 that records each request it receives and answers each with `answer`; and its URL. */
const recordingStandIn = (received: Array<Received>, answer: (url: string) => [number, Record<string, string>]) =>
  Effect.gen(function*() {
    let own = ""
    own = yield* standIn((request, _body, response) => {
      received.push({
        method: request.method ?? "",
        path: request.url ?? "",
        authorization: request.headers.authorization
      })
      const [status, headers] = answer(own)
      response.writeHead(status, headers).end(status === 200 ? JSON.stringify({ data: {}, meta: {} }) : "")
    })
    return own
  })

/**
 * The Engine's stand-in, answering every request with a redirect of `status`
 * to `location`, given its own URL and the other origin's, with no
 * `Location` when that gives none; another origin's stand-in, on another
 * port; both clients of the first, the Effect client through a transport
 * that does not follow; and what each stand-in received.
 */
const redirecting = (status: number, location: (own: string, other: string) => string | undefined) =>
  Effect.gen(function*() {
    const atOther: Array<Received> = []
    const other = yield* recordingStandIn(atOther, () => [200, { "content-type": "application/json" }])
    const atEngine: Array<Received> = []
    const url = yield* recordingStandIn(atEngine, (own) => {
      const to = location(own, other)
      return [status, to === undefined ? {} : { location: to }]
    })
    const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(notFollowing))
    const promised = yield* Effect.promise(() => createClient({ url, key }))
    return { client, promised, atEngine, atOther, url, other }
  })

/** The statuses of a redirect, each of which `fetch` follows unless asked not to. */
const statuses = [301, 302, 303, 307, 308] as const

/** A call of each kind through both clients, a Fetch and a follow of a Batch's events: what each failed with. */
const failuresOf = (made: Effect.Success<ReturnType<typeof redirecting>>) =>
  Effect.gen(function*() {
    const { client, promised } = made
    return [
      yield* Effect.flip(client.fetch({ url: "https://example.com/" })),
      yield* rejection(() => promised.fetch({ url: "https://example.com/" })),
      yield* Effect.flip(Stream.runDrain(client.batch.events("j1"))),
      yield* rejection(async () => {
        for await (const each of promised.batch.events("j1")) void each
      })
    ]
  })

/** One request for each of `failuresOf`'s calls, each where it was sent, with the key. */
const sentOnce: ReadonlyArray<Received> = [
  { method: "POST", path: "/v1/fetch", authorization: `Bearer ${key}` },
  { method: "POST", path: "/v1/fetch", authorization: `Bearer ${key}` },
  { method: "GET", path: "/v1/jobs/j1/events", authorization: `Bearer ${key}` },
  { method: "GET", path: "/v1/jobs/j1/events", authorization: `Bearer ${key}` }
]

/** Waits until `holds` does, checking every 10 ms, for at most 5 s. */
const eventually = (holds: () => boolean) =>
  Effect.promise(async () => {
    for (let tries = 0; tries < 500 && !holds(); tries++) await new Promise((resolve) => setTimeout(resolve, 10))
    return holds()
  })

describe("The runtime's own fetch, which a transport that follows redirects uses", () => {
  // What `XrioClient.make`'s documentation says of a transport that follows redirects rests on this: the runtime's
  // `fetch`, following by default, sends `Authorization` again on a redirect to the same origin, and removes it on one
  // to another. A runtime that changes it fails here, whichever Node the checks run on.
  it.effect(`keeps Authorization on a redirect to the same origin, and removes it on one to another, on Node ${process.version}`, () =>
    Effect.gen(function*() {
      const atOther: Array<Received> = []
      const other = yield* recordingStandIn(atOther, () => [200, {}])
      const atStart: Array<Received> = []
      let own = ""
      own = yield* standIn((request, _body, response) => {
        const path = request.url ?? ""
        atStart.push({ method: request.method ?? "", path, authorization: request.headers.authorization })
        const to = path === "/same" ? `${own}/landed` : path === "/cross" ? `${other}/landed` : undefined
        response.writeHead(to === undefined ? 200 : 302, to === undefined ? {} : { location: to }).end()
      })
      const sent = { headers: { authorization: `Bearer ${key}` } }
      yield* Effect.promise(() => fetch(`${own}/same`, sent).then((answer) => answer.text()))
      yield* Effect.promise(() => fetch(`${own}/cross`, sent).then((answer) => answer.text()))
      assert.deepStrictEqual(atStart, [
        { method: "GET", path: "/same", authorization: `Bearer ${key}` },
        { method: "GET", path: "/landed", authorization: `Bearer ${key}` },
        { method: "GET", path: "/cross", authorization: `Bearer ${key}` }
      ])
      assert.deepStrictEqual(atOther, [{ method: "GET", path: "/landed", authorization: undefined }])
    }).pipe(Effect.scoped))
})

describe("A client", () => {
  it.effect("refuses an answer that is a redirect, naming its status and at most the origin it points to, and the Promise client follows none, through both clients", () =>
    Effect.gen(function*() {
      for (const status of statuses) {
        for (
          const [where, location, origin] of [
            ["a path of the same origin", (own: string) => `${own}${elsewhere}`, (own: string) => own],
            ["a relative path", () => elsewhere, (own: string) => own],
            ["another origin", (_own: string, other: string) => `${other}${elsewhere}`, (_own, other) => other]
          ] as const satisfies ReadonlyArray<
            readonly [string, (own: string, other: string) => string, (own: string, other: string) => string]
          >
        ) {
          const made = yield* redirecting(status, location)
          const reason = `it is a redirect to ${origin(made.url, made.other)}, which the client does not follow`
          const name = `${status} to ${where}`
          for (const failure of yield* failuresOf(made)) {
            assert.instanceOf(failure, UnexpectedResponse, name)
            if (failure instanceof UnexpectedResponse) {
              assert.strictEqual(failure.status, status, name)
              assert.strictEqual(failure.reason, reason, name)
              assert.notInclude(failure.message, "elsewhere", name)
              assert.notInclude(failure.message, "held-back", name)
            }
          }
          // One request for each call, each where the call sent it: none was sent again, with the key or without it,
          // to where the redirect pointed.
          assert.deepStrictEqual(made.atEngine, sentOnce, name)
          assert.deepStrictEqual(made.atOther, [], name)
        }
      }
    }).pipe(Effect.scoped))

  it.effect("gives up the body of a redirect it refuses, which the Engine's stand-in holds open, through both clients", () =>
    Effect.gen(function*() {
      let closed = 0
      const url = yield* standIn((request, _body, response) => {
        request.socket.once("close", () => {
          closed += 1
        })
        response.writeHead(302, { location: elsewhere })
        response.write("held open")
      })
      const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(notFollowing))
      const promised = yield* Effect.promise(() => createClient({ url, key }))
      const effect = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(effect, UnexpectedResponse)
      assert.isTrue(yield* eventually(() => closed === 1))
      const promise = yield* rejection(() => promised.fetch({ url: "https://example.com/" }))
      assert.instanceOf(promise, UnexpectedResponse)
      assert.isTrue(yield* eventually(() => closed === 2))
    }).pipe(Effect.scoped))

  it.effect("aborts the request of a redirect it refuses, and cancels its body, through a transport of the program's own", () =>
    Effect.gen(function*() {
      // A transport that is not the runtime's `fetch`, answering every request with a redirect whose body stays open,
      // and keeping the signal each request is given.
      const signals: Array<AbortSignal> = []
      let cancelled = 0
      const transport = HttpClient.make((request, _url, signal) => {
        signals.push(signal)
        return Effect.succeed(HttpClientResponse.fromWeb(
          request,
          new Response(
            new ReadableStream({
              start: () => undefined,
              cancel: () => {
                cancelled += 1
              }
            }),
            {
              status: 302,
              headers: { location: elsewhere }
            }
          )
        ))
      })
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, transport))
      )
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(failure, UnexpectedResponse)
      assert.deepStrictEqual(signals.map((signal) => signal.aborted), [true])
      assert.strictEqual(cancelled, 1)
    }).pipe(Effect.scoped))

  it.effect("reads a redirect a transport of the program's fails with when it carries it, as a decoding of its own does", () =>
    Effect.gen(function*() {
      let cancelled = 0
      const transport = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request,
              response: HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream({
                    start: () => undefined,
                    cancel: () => {
                      cancelled += 1
                    }
                  }),
                  { status: 302, headers: { location: elsewhere } }
                )
              )
            })
          })
        )
      )
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, transport))
      )
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(failure, UnexpectedResponse)
      if (failure instanceof UnexpectedResponse) {
        assert.strictEqual(failure.status, 302)
        assert.strictEqual(failure.reason, "it is a redirect to http://127.0.0.1:1, which the client does not follow")
      }
      assert.strictEqual(cancelled, 1)
    }).pipe(Effect.scoped))

  it.effect("reads a redirect a transport of the program's gives as a failure of its own status, as filterStatusOk does", () =>
    Effect.gen(function*() {
      const atEngine: Array<Received> = []
      const url = yield* recordingStandIn(atEngine, () => [302, { location: elsewhere }])
      const filtered = Layer.effect(HttpClient.HttpClient)(
        Effect.map(HttpClient.HttpClient, (given) => HttpClient.filterStatusOk(given))
      ).pipe(Layer.provide(notFollowing))
      const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(filtered))
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(failure, UnexpectedResponse)
      if (failure instanceof UnexpectedResponse) {
        assert.strictEqual(failure.status, 302)
        assert.strictEqual(failure.reason, `it is a redirect to ${url}, which the client does not follow`)
      }
      assert.deepStrictEqual(atEngine, [sentOnce[0]])
    }).pipe(Effect.scoped))

  it.effect("reads the Engine's error a transport of the program's gives as a failure of its own status, as filterStatusOk does", () =>
    Effect.gen(function*() {
      const url = yield* standIn((_request, _body, response) => {
        response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
          error: { type: "unauthorized", message: "No key", retryable: false, requestId: "r4" }
        }))
      })
      const filtered = Layer.effect(HttpClient.HttpClient)(
        Effect.map(HttpClient.HttpClient, (given) => HttpClient.filterStatusOk(given))
      ).pipe(Layer.provide(notFollowing))
      const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(filtered))
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.strictEqual(failure._tag, "Unauthorized")
      assert.strictEqual(failure._tag === "Unauthorized" ? failure.requestId : "", "r4")
    }).pipe(Effect.scoped))

  it.effect("keeps a transport's refusal of an answer it did not want a failure, when that answer is not an error's or a redirect", () =>
    Effect.gen(function*() {
      const url = yield* standIn((_request, _body, response) => {
        response.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: { status: "ok" }, meta: { requestId: "r1" } }))
      })
      const filtered = Layer.effect(HttpClient.HttpClient)(
        Effect.map(HttpClient.HttpClient, (given) => HttpClient.filterStatus(given, (status) => status === 204))
      ).pipe(Layer.provide(notFollowing))
      const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(filtered))
      const failure = yield* Effect.flip(client.health)
      assert.strictEqual(failure._tag, "EngineUnreachable")
    }).pipe(Effect.scoped))

  it.effect("names a relative Location's origin by the URL its transport gives the answer, or by the request's when it gives none", () =>
    Effect.gen(function*() {
      for (
        const [given, origin] of [
          // A transport that is not the runtime's `fetch`, whose answer gives its own URL, as one that followed a
          // redirect of its own would: a redirect to a path of that URL's origin.
          ["http://gateway.example/hop", "http://gateway.example"],
          // One whose answer's URL is unknown, which Effect's own answers give as "".
          ["", "http://127.0.0.1:1"]
        ] as const
      ) {
        const transport = HttpClient.make((request) => {
          const answer = HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 302, headers: { location: "/moved" } })
          )
          return Effect.succeed(
            Object.defineProperty(asIf<HttpClientResponse.HttpClientResponse>(Object.create(answer)), "url", {
              value: given
            })
          )
        })
        const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
          Effect.provide(Layer.succeed(HttpClient.HttpClient, transport))
        )
        const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
        assert.instanceOf(failure, UnexpectedResponse, given)
        if (failure instanceof UnexpectedResponse) {
          assert.strictEqual(failure.reason, `it is a redirect to ${origin}, which the client does not follow`, given)
        }
      }
    }).pipe(Effect.scoped))

  it.effect("names a relative Location's origin by the URL its answer came from, after a redirect a transport followed", () =>
    Effect.gen(function*() {
      // The transport is the runtime's `fetch`, following as it does by default: the Engine's stand-in sends it to
      // another origin, which answers with a redirect `fetch` does not follow, to a path of its own.
      const atOther: Array<Received> = []
      const other = yield* recordingStandIn(atOther, () => [300, { location: "/moved" }])
      const url = yield* standIn((_request, _body, response) => {
        response.writeHead(307, { location: `${other}/hop` }).end()
      })
      const client = yield* XrioClient.make({ url, key }).pipe(Effect.provide(FetchHttpClient.layer))
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(failure, UnexpectedResponse)
      if (failure instanceof UnexpectedResponse) {
        assert.strictEqual(failure.status, 300)
        assert.strictEqual(failure.reason, `it is a redirect to ${other}, which the client does not follow`)
      }
      assert.deepStrictEqual(atOther, [{ method: "POST", path: "/hop", authorization: undefined }])
    }).pipe(Effect.scoped))

  it.effect("names a relative Location's origin by the request it answered, which a transport of the program's may have sent elsewhere", () =>
    Effect.gen(function*() {
      const atOther: Array<Received> = []
      const other = yield* recordingStandIn(atOther, () => [302, { location: "/moved" }])
      const elsewhereSent = Layer.effect(HttpClient.HttpClient)(
        Effect.map(
          HttpClient.HttpClient,
          (given) =>
            HttpClient.mapRequest(
              given,
              (request) => HttpClientRequest.setUrl(request, `${other}${new URL(request.url).pathname}`)
            )
        )
      ).pipe(Layer.provide(notFollowing))
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(elsewhereSent))
      const failure = yield* Effect.flip(client.fetch({ url: "https://example.com/" }))
      assert.instanceOf(failure, UnexpectedResponse)
      if (failure instanceof UnexpectedResponse) {
        assert.strictEqual(failure.reason, `it is a redirect to ${other}, which the client does not follow`)
      }
      assert.strictEqual(atOther.length, 1)
    }).pipe(Effect.scoped))

  it.effect("names no origin for a redirect whose Location is missing, cannot be read, has no origin, or holds the client's key, through both clients", () =>
    Effect.gen(function*() {
      for (
        const location of [
          () => undefined,
          () => "http://[::1",
          () => "data:,elsewhere",
          // An origin that echoes the key, as an answer may: its host is written in lowercase, as a URL's is.
          () => `http://${key.toLowerCase()}.example${elsewhere}`
        ]
      ) {
        const made = yield* redirecting(302, location)
        for (const failure of yield* failuresOf(made)) {
          assert.instanceOf(failure, UnexpectedResponse)
          if (failure instanceof UnexpectedResponse) {
            assert.strictEqual(failure.reason, "it is a redirect, which the client does not follow")
            assert.notInclude(failure.message.toLowerCase(), key.toLowerCase())
          }
        }
        assert.deepStrictEqual(made.atEngine, sentOnce)
      }
    }).pipe(Effect.scoped))
})
