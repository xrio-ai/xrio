// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { BatchPartResponse, type WebhookSecret } from "xrio-contract"
import * as Server from "../src/Server.ts"

/** The Engine's key in these tests. */
export const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0HA"

/**
 * `of` with its last character changed to another of the 16 an Engine's key
 * may end in, so that it is another key in the same form (`EngineKey`).
 */
export const otherKey = (of: string): string => `${of.slice(0, -1)}${of.endsWith("A") ? "E" : "A"}`

/** A request to what the Engine serves. */
export interface Sent {
  readonly path: string
  readonly method?: string
  /** The `Authorization` header; the key's, as `Bearer <key>`, when not given, and none when `null`. */
  readonly authorization?: string | null
  /** A body, written as JSON unless it is a string. */
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
}

/** What the Engine answered: its status, headers and body as text. */
export interface Answered {
  readonly status: number
  readonly headers: Headers
  readonly text: string
}

/** A handler of the Web's requests, as `HttpRouter.toWebHandler` makes one. */
export type Handler = (request: Request) => Promise<Response>

/**
 * Runs `use` with a handler of what the Engine serves (`Server.routes`) to
 * `access`, the key `key` alone unless given, with the secret its MCP
 * server's crawl tool signs a webhook with when `access` names one, and the
 * maximum age an agent's Fetch takes by default when `access` names one, run with
 * the Engine this test provides and with `telemetry`, through the Web's
 * requests and responses, so that nothing listens; the handler is disposed
 * of once `use` has ended, which closes `telemetry`, so that it sends what
 * it holds.
 */
export const withHandler = <A>(
  use: (handler: Handler) => Promise<A>,
  telemetry: Layer.Layer<never> = Layer.empty,
  access: Server.Access & { readonly webhookSecret?: WebhookSecret; readonly agentMaxAgeMs?: number } = {
    key: Redacted.make(key)
  }
) =>
  Effect.gen(function*() {
    const services = yield* Effect.context<Server.EngineServices>()
    // The telemetry under the routes, as `xrio serve` provides it, so that what runs as they are built exports too.
    const routes = Server.routes(access).pipe(
      Layer.provideMerge(telemetry),
      Layer.provide(Layer.succeedContext(services))
    )
    return yield* Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(routes, { ...Server.serveOptions, middleware: Server.inServerSpan(access) })
      ),
      ({ handler }) => Effect.promise(() => use(handler)),
      ({ dispose }) => Effect.promise(dispose)
    )
  })

/** `sent` as a request of the Web's, its body written as JSON unless it is a string. */
export const requestOf = (sent: Sent): Request => {
  const authorization = sent.authorization === undefined ? `Bearer ${key}` : sent.authorization
  const body = sent.body === undefined
    ? undefined
    : typeof sent.body === "string"
    ? sent.body
    : JSON.stringify(sent.body)
  return new Request(`http://127.0.0.1${sent.path}`, {
    method: sent.method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...sent.headers
    },
    ...(body === undefined ? {} : { body })
  })
}

/**
 * Sends `sent` to what the Engine serves, as `withHandler` does, and reads
 * the answer's body whole, so that a stream of events is read until it ends.
 */
export const send = (sent: Sent, access?: Server.Access) =>
  withHandler(
    async (handler): Promise<Answered> => {
      const response = await handler(requestOf(sent))
      return { status: response.status, headers: response.headers, text: await response.text() }
    },
    Layer.empty,
    access
  )

/**
 * Reads `reader` until `forMs` after it is called, unless the body ends
 * first: what it read, as `text` decodes it, and whether the body was still
 * open then. The caller cuts the connection itself.
 */
const readFor = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  text: InstanceType<typeof TextDecoder>,
  forMs: number
) => {
  const deadline = new Promise<"cut">((resolve) => setTimeout(() => resolve("cut"), forMs))
  let read = ""
  while (true) {
    const next = await Promise.race([reader.read(), deadline])
    if (next === "cut") return { read, open: true }
    if (next.done) return { read, open: false }
    read += text.decode(next.value, { stream: true })
  }
}

/**
 * Sends `sent` as `send` does, reads the answer's body until `forMs` after
 * the answer arrives, unless it ends first, and then cuts the connection, as a
 * client whose connection dropped: what arrived before the cut, and whether
 * the cut came while the stream was still open, rather than after it ended.
 */
export const sendAndCut = (sent: Sent, forMs: number) =>
  withHandler(async (handler): Promise<Answered & { readonly cutWhileOpen: boolean }> => {
    const response = await handler(requestOf(sent))
    const reader = response.body?.getReader()
    if (reader === undefined) {
      return { status: response.status, headers: response.headers, text: "", cutWhileOpen: false }
    }
    const { open, read } = await readFor(reader, new TextDecoder(), forMs)
    await reader.cancel()
    return { status: response.status, headers: response.headers, text: read, cutWhileOpen: open }
  })

/** An answer's body read as JSON. */
export const jsonOf = (answered: Answered): unknown => JSON.parse(answered.text)

/** Decodes `schema` as a client reads an answer, refusing any field it does not declare. */
export const decoder = <S extends Schema.Constraint & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })

/**
 * The whole server-sent events in `text`, each with its id, its name and its
 * data read as JSON: those ended by their blank line, so that one still
 * arriving is not read in part.
 */
export const serverEvents = (text: string) =>
  text.split("\n\n").slice(0, -1).filter((block) => block.trim() !== "" && !block.startsWith(":")).map((block) => {
    const fields = Object.fromEntries(
      block.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()])
    )
    return { id: fields["id"], event: fields["event"], data: JSON.parse(fields["data"] ?? "null") as unknown }
  })

/**
 * The Engine's listener on this machine's loopback, at a port the system
 * picks, as `xrio serve` listens, with the key `key`: for tests whose
 * requests go through Node's own server, as a client's do.
 */
export const listening = Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(key) })

/** The port the listener this test runs (`listening`) listens on. */
export const listenerPort = Effect.map(
  HttpServer.HttpServer,
  ({ address }) => address._tag === "UnixPathAddress" ? 0 : address.port
)

/** The Engine the listener this test runs (`listening`) serves, as `xrio` is given one: its URL on loopback and `key`. */
export const listenerEngine = Effect.map(listenerPort, (port) => ({ engine: { url: `http://127.0.0.1:${port}`, key } }))

/**
 * Sends `sent` to the listener this test runs (`listening`), over a
 * connection of its own, and reads the answer's body whole, so that a
 * stream of events is read until it ends.
 */
export const sendOver = (sent: Sent) =>
  Effect.gen(function*() {
    const port = yield* listenerPort
    const request = requestOf(sent)
    return yield* Effect.promise(async (): Promise<Answered> => {
      const response = await fetch(`http://127.0.0.1:${port}${sent.path}`, {
        method: request.method,
        headers: request.headers,
        ...(request.body === null ? {} : { body: await request.text() })
      })
      return { status: response.status, headers: response.headers, text: await response.text() }
    })
  })

/**
 * Opens `path`'s stream of events on the listener this test runs, with the
 * key and `headers`, and gives a reader of it: `until` reads until a whole
 * event named `name` has arrived, and gives every whole event read so far;
 * `cut(forMs)` reads on until `forMs` after it is called, unless the stream
 * ends first, then cuts the connection, as one that dropped, and gives every
 * whole event read through the cut and whether the stream was still open.
 * Otherwise the connection closes with the scope.
 */
export const openEvents = (path: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function*() {
    const port = yield* listenerPort
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    const response = yield* Effect.promise(() =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { authorization: `Bearer ${key}`, ...headers },
        signal: controller.signal
      })
    )
    const reader = response.body?.getReader()
    const text = new TextDecoder()
    let read = ""
    const until = (name: string) =>
      Effect.promise(async () => {
        if (reader === undefined) return serverEvents(read)
        while (!serverEvents(read).some((event) => event.event === name)) {
          const { done, value } = await reader.read()
          if (done) break
          read += text.decode(value, { stream: true })
        }
        return serverEvents(read)
      })
    const cut = (forMs: number) =>
      Effect.promise(async () => {
        if (reader === undefined) return { events: serverEvents(read), open: false }
        const { open, read: more } = await readFor(reader, text, forMs)
        read += more
        controller.abort()
        return { events: serverEvents(read), open }
      })
    return { status: response.status, until, cut }
  })

/**
 * Every part of `batch`'s pages, read through the REST API with `sender`, as
 * `send` or `sendOver`, from the first by each part's cursor to the next,
 * each with the bytes its answer's body took.
 */
export const partsOf = <E, R>(sender: (sent: Sent) => Effect.Effect<Answered, E, R>, batch: string) =>
  Effect.gen(function*() {
    const parts: Array<BatchPartResponse & { readonly bytes: number }> = []
    let cursor: string | undefined
    while (true) {
      const answered = yield* sender({
        path: `/v1/jobs/${batch}/pages${cursor === undefined ? "" : `?cursor=${cursor}`}`
      })
      if (answered.status !== 200) {
        return yield* Effect.die(new Error(`a part answered ${answered.status}: ${answered.text.slice(0, 500)}`))
      }
      const part = decoder(BatchPartResponse)(jsonOf(answered))
      parts.push({ ...part, bytes: Buffer.byteLength(answered.text) })
      if (part.data.next === undefined) return parts
      cursor = part.data.next
    }
  })
