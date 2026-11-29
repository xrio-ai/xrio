// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { createConnection, type Socket } from "node:net"

/**
 * A connection to `port` on `host`, destroyed when the scope closes, the test
 * failing or not, made before anything waits on it. With `allowHalfOpen`, it
 * keeps its own side open once the other ends, so that only the other can
 * close it.
 */
export const connection = (host: string, port: number, options: { readonly allowHalfOpen?: boolean } = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => createConnection({ host, port, ...options })),
    (socket) => Effect.sync(() => socket.destroy())
  )

/** A connection ended or failed before what was waited for came: what it had read, and why. */
export class ExchangeFailed extends Schema.TaggedError<ExchangeFailed>()("ExchangeFailed", {
  read: Schema.String,
  reason: Schema.String
}) {}

/**
 * Writes `request` to `socket` and waits until `done` says what it has read,
 * and whether the other side has ended, is enough, and gives what it read, its
 * bytes as they came; fails with what it read when the connection ends or
 * fails first. The wait can be interrupted, as by a timeout, since the
 * socket's release does not depend on it.
 */
export const exchange = (socket: Socket, request: string, done: (read: Buffer, ended: boolean) => boolean) =>
  Effect.callback<Buffer, ExchangeFailed>((resume) => {
    let read = Buffer.alloc(0)
    socket.on("data", (chunk: Buffer) => {
      read = Buffer.concat([read, chunk])
      if (done(read, false)) resume(Effect.succeed(read))
    })
    socket.on(
      "end",
      () =>
        resume(
          done(read, true)
            ? Effect.succeed(read)
            : Effect.fail(new ExchangeFailed({ read: read.toString("utf8"), reason: "the connection ended" }))
        )
    )
    socket.on(
      "error",
      (error) => resume(Effect.fail(new ExchangeFailed({ read: read.toString("utf8"), reason: error.message })))
    )
    socket.write(request)
  })

/** An answer as read: its status line, its headers, and its body. */
export interface Answer {
  readonly statusLine: string
  readonly headers: ReadonlyArray<string>
  readonly body: string
}

/**
 * The first answer in `bytes`, its body read up to the bytes its
 * `Content-Length` gives and then decoded, or none while they have not all
 * come.
 */
export const firstAnswer = (bytes: Buffer): Answer | undefined => {
  const end = bytes.indexOf("\r\n\r\n")
  if (end === -1) return undefined
  const head = bytes.subarray(0, end).toString("latin1")
  const [statusLine = "", ...headers] = head.split("\r\n")
  const length = Number(/^content-length: *(\d+)$/im.exec(head)?.[1] ?? 0)
  const body = bytes.subarray(end + 4, end + 4 + length)
  return body.length < length ? undefined : { statusLine, headers, body: body.toString("utf8") }
}

/**
 * Sends `request`, written whole, to `port` on `host`, and gives its first
 * answer, read whole by its `Content-Length`.
 */
export const answerTo = (host: string, port: number, request: string) =>
  Effect.gen(function*() {
    const read = yield* exchange(yield* connection(host, port), request, (bytes) => firstAnswer(bytes) !== undefined)
    return firstAnswer(read) ?? { statusLine: "", headers: [], body: "" }
  })

/**
 * Sends `request`, written whole, to `port` on `host`, on a connection that
 * keeps its own side open, and gives all the other side wrote once it has
 * ended its side, as a listener does after its answer to a `CONNECT`.
 */
export const answerToEnd = (host: string, port: number, request: string) =>
  Effect.gen(function*() {
    const socket = yield* connection(host, port, { allowHalfOpen: true })
    return (yield* exchange(socket, request, (_read, ended) => ended)).toString("utf8")
  })

/**
 * A `CONNECT` to `target`, `example.test:443` by default, with `headers`, a
 * `Host` of that name by default, and `authorization` as its header when
 * given, written whole.
 */
export const connectRequest = (
  authorization?: string,
  headers = "Host: example.test:443\r\n",
  target = "example.test:443"
) =>
  `CONNECT ${target} HTTP/1.1\r\n${headers}`
  + (authorization === undefined ? "" : `Authorization: ${authorization}\r\n`)
  + "\r\n"
