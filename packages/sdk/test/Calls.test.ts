// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import * as Contract from "@xrio/contract"
import { Cause, Effect, Exit, Layer, Stream, Tracer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { OpenApi } from "effect/http-api"
import { declaredErrors, exportedErrorNames } from "../src/Calls.ts"
import { createClient } from "../src/Client.ts"
import { EngineUnreachable, UnexpectedResponse } from "../src/ClientError.ts"
import * as EffectEntry from "../src/effect.ts"
import * as XrioClient from "../src/XrioClient.ts"
import { asIf, key } from "./StandIn.ts"

const spec = OpenApi.fromApi(Contract.RestApi)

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
  it("cover every operation of the REST API but its document, what the Engine says of itself, its proof, its challenge and its stop, each with the errors the contract declares for it", () => {
    const operations = documented()
    // What the Engine says of itself is not sent because no SDK's call for it exists yet; a later change adds it.
    // Its proof, its challenge and its stop are for clients of its own machine that hold the key file's key alone.
    assert.sameMembers(
      [
        ...Object.keys(declaredErrors),
        "engine.openApi",
        "engine.describe",
        "engine.prove",
        "engine.challenge",
        "engine.stop"
      ],
      [...operations.keys()]
    )
    for (const [operation, tags] of Object.entries(declaredErrors)) {
      assert.sameMembers([...tags], [...new Set(operations.get(operation))], operation)
    }
  })
})

describe("The clients' groups", () => {
  it.effect("read a job of any kind under `jobs` alone, and submit a Batch and a Crawl under their kinds", () =>
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
      const promised = yield* Effect.promise(() => createClient({ url: "http://127.0.0.1:1", key }))
      // A job's reads take a Batch or a Crawl, so none is named for a Batch, and no old name is kept beside them.
      for (const each of [client, promised]) {
        assert.sameMembers(Object.keys(each.batch), ["submit"])
        assert.sameMembers(Object.keys(each.crawl), ["submit"])
        assert.sameMembers(Object.keys(each.jobs), ["get", "events", "pages", "everyPage", "cancel"])
      }
    }))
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
      const unsent = yield* Effect.flip(client.jobs.get("."))
      assert.strictEqual(unsent._tag, "InvalidRequest")
      assert.notProperty(unsent, "requestId")
    }))

  it.effect("refuses a job's id no path can name, naming it a job's of any kind, in each read of a job", () =>
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
      const reads = (id: string) => [
        client.jobs.get(id),
        client.jobs.cancel(id),
        Effect.asVoid(client.jobs.pages(id)),
        Stream.runDrain(client.jobs.events(id)),
        Stream.runDrain(client.jobs.everyPage(id))
      ]
      for (
        const [id, message] of [
          // Not text, as a program without types may give one.
          [asIf<string>(7), "A job's id is text"],
          ["", "A job's id is text that is not empty"],
          [".", ". is no job's id: no path can name it"],
          ["..", ".. is no job's id: no path can name it"],
          ["j\uD800", "A job's id is text that is well formed: this one holds half of a character"]
        ] as const
      ) {
        for (const read of reads(id)) {
          const refused = yield* Effect.flip(read)
          assert.deepStrictEqual([refused._tag, refused.message], ["InvalidRequest", message], message)
        }
      }
    }))

  it("takes a contract error a program makes as its failure, as the id is an optional field", () => {
    // Checked by the compiler, as `pnpm typecheck` builds the tests: a stand-in service's error is a failure of the
    // client's type.
    const made: XrioClient.Failure<Contract.NotFound> = new Contract.NotFound({ message: "made" })
    assert.notProperty(made, "requestId")
  })
})

/** The names of the errors a failed request's span ends with, as Effect's OTLP tracer exports them. */
const exportedName = (name: string) =>
  Effect.gen(function*() {
    const ended: Array<Exit.Exit<unknown, unknown>> = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        const end = span.end.bind(span)
        span.end = (time, exit) => {
          if (span.name === "GET /v1/jobs/{id}") ended.push(exit)
          end(time, exit)
        }
        return span
      }
    })
    const transport = Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make(() => Effect.die(Object.assign(new Error("refused"), { name })))
    )
    yield* Effect.flatMap(
      XrioClient.make({ url: "http://127.0.0.1:1", key }).pipe(Effect.provide(transport)),
      (client) => Effect.exit(client.jobs.get("JOBSECRET4417"))
    ).pipe(Effect.withTracer(tracer))
    const [exit] = ended
    return exit !== undefined && Exit.isFailure(exit)
      ? Cause.prettyErrors(exit.cause).map((error) => error.name)
      : []
  })

describe("A failed request's span", () => {
  it.effect("keeps each error's name on the SDK's list, and gives every other as Error, one from a request's value among them", () =>
    Effect.gen(function*() {
      for (const name of exportedErrorNames) assert.deepStrictEqual(yield* exportedName(name), [name], name)
      // Names off the list: one made from the request's own value, one that is not an identifier, one with a letter
      // outside ASCII, and a plain identifier the list does not hold.
      for (const name of ["RefusedJOBSECRET4417", "Refused JOBSECRET4417", "ÉchecTransport", "ProxyError"]) {
        assert.deepStrictEqual(yield* exportedName(name), ["Error"], name)
      }
    }))
})

/** The names of the error constructors `holder` holds, `Error` and each whose prototype is an `Error`. */
const errorsOf = (holder: object) =>
  Object.getOwnPropertyNames(holder).filter((name) => {
    const value: unknown = Reflect.get(holder, name)
    return typeof value === "function" && (value === Error || Reflect.get(value, "prototype") instanceof Error)
  })

describe("The SDK's list of error names", () => {
  it("holds the name of each error the runtime has, JavaScript's and the platform's", () => {
    // Read from the runtime itself, the globals and `WebAssembly`'s, not from the list, so that a name the list
    // leaves out fails here.
    const webAssembly: unknown = Reflect.get(globalThis, "WebAssembly")
    const ownErrors = [
      ...errorsOf(globalThis),
      ...(typeof webAssembly === "object" && webAssembly !== null ? errorsOf(webAssembly) : [])
    ]
    assert.includeMembers(ownErrors, ["SuppressedError", "CompileError"])
    for (const name of ownErrors) assert.isTrue(exportedErrorNames.has(name), name)
  })
})

describe("The Effect client's module", () => {
  it("exports of the contract the error class of each type of error and the union of them, and nothing else of the contract's", () => {
    const fromContract = Object.keys(EffectEntry).filter((name) =>
      Reflect.get(Contract, name) !== undefined && Reflect.get(EffectEntry, name) === Reflect.get(Contract, name)
    )
    assert.sameMembers(fromContract, [...Object.keys(Contract.errorInfo), "XrioError"])
  })
})
