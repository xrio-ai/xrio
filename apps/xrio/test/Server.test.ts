// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { ErrorBody, HealthResponse } from "@xrio/contract"
import { Effect, Logger, Redacted, Schema } from "effect"
import { HttpRouter } from "effect/http"
import { IncomingMessage } from "node:http"
import { Socket } from "node:net"
import { Duplex, PassThrough } from "node:stream"
import * as Server from "../src/Server.ts"

const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb"

/**
 * Runs `use` with a handler of what the Engine serves with the key `key`, a
 * handler of the Web's requests and responses, so that nothing listens; the
 * handler is disposed of once `use` has ended.
 */
const withRoutes = <A>(use: (handler: (request: Request) => Promise<Response>) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(Server.routes(Redacted.make(key)), {
        disableLogger: true,
        routerConfig: Server.routerConfig
      })
    ),
    ({ handler }) => Effect.promise(() => use(handler)),
    ({ dispose }) => Effect.promise(dispose)
  )

/** `path` as a request, with `authorization` as its header when given. */
const requestOf = (path: string, authorization?: string, method = "GET") =>
  new Request(`http://127.0.0.1${path}`, { method, headers: authorization === undefined ? {} : { authorization } })

/** Sends `path` to what the Engine serves, with `authorization` as its header when given, and reads its JSON. */
const send = (path: string, authorization?: string, method = "GET") =>
  withRoutes(async (handler) => {
    const response = await handler(requestOf(path, authorization, method))
    return { status: response.status, headers: response.headers, body: await response.json() }
  })

const decodeError = Schema.decodeUnknownSync(ErrorBody)

/** Decodes a health answer refusing any field `HealthResponse` does not declare, so that a test reads what was written. */
const decodeHealth = Schema.decodeUnknownSync(HealthResponse, { onExcessProperty: "error" })

describe("Server.routes", () => {
  it.effect("answers its health to a request with the key", () =>
    Effect.gen(function*() {
      const answer = yield* send("/v1/health", `Bearer ${key}`)
      assert.strictEqual(answer.status, 200)
      assert.deepStrictEqual(decodeHealth(answer.body).data, { status: "ok" })
      // A request that obtained nothing has a meta of its id alone, as written, and each request, through one
      // handler, an id of its own.
      const ids = yield* withRoutes((handler) =>
        Promise.all(Array.from({ length: 2 }, async () => {
          const response = await handler(requestOf("/v1/health", `Bearer ${key}`))
          return decodeHealth(await response.json()).meta.requestId
        }))
      )
      assert.notStrictEqual(ids[0], ids[1])
      assert.isNotEmpty(ids[0])
      // The scheme's name in any case, as HTTP allows.
      assert.strictEqual((yield* send("/v1/health", `bearer ${key}`)).status, 200)
      // A path percent-encoded is the path it encodes, as URLs define it.
      assert.strictEqual((yield* send("/%76%31/%68ealth", `Bearer ${key}`)).status, 200)
    }))

  it.effect("refuses a request with no key, a wrong key or another scheme with unauthorized, in the contract's shape", () =>
    Effect.gen(function*() {
      for (
        const authorization of [
          undefined,
          "",
          "Bearer",
          `Bearer ${key.slice(1)}`,
          `Bearer ${key}x`,
          `Bearer ${key.toLowerCase()}`,
          `Basic ${Buffer.from(`xrio:${key}`).toString("base64")}`,
          key
        ]
      ) {
        const answer = yield* send("/v1/health", authorization)
        assert.strictEqual(answer.status, 401, String(authorization))
        assert.strictEqual(answer.headers.get("www-authenticate"), "Bearer")
        const body = decodeError(answer.body)
        assert.strictEqual(body.error.type, "unauthorized")
        assert.isFalse(body.error.retryable)
        // An error carries its request's id, as every answer does.
        assert.isNotEmpty(body.error.requestId ?? "")
        assert.notInclude(JSON.stringify(answer.body), key)
      }
    }))

  it.effect("answers a request with the key for what it does not serve with not_found, and one without it with unauthorized", () =>
    Effect.gen(function*() {
      for (
        const [path, method] of [
          ["/v1/fetch", "POST"],
          ["/", "GET"],
          ["/v1/health", "POST"],
          ["/v1//health", "GET"],
          ["/v1/health/", "GET"],
          ["/V1/health", "GET"],
          ["/v1/HEALTH", "GET"],
          ["/v1/health;x", "GET"],
          ["/v1/health;", "GET"]
        ] as const
      ) {
        const found = yield* send(path, `Bearer ${key}`, method)
        assert.strictEqual(found.status, 404, `${method} ${path}`)
        assert.strictEqual(decodeError(found.body).error.type, "not_found")
        const refused = yield* send(path, undefined, method)
        assert.strictEqual(refused.status, 401, `${method} ${path}`)
      }
    }))
  it.effect("answers a request with the key whose path does not decode with invalid_request, and one without it with unauthorized", () =>
    Effect.gen(function*() {
      for (const path of ["/unknown%FF", "/v1/health%", "/%E0%A4%A"]) {
        const refused = yield* send(path, `Bearer ${key}`)
        assert.strictEqual(refused.status, 400, path)
        assert.strictEqual(decodeError(refused.body).error.type, "invalid_request")
        assert.strictEqual((yield* send(path)).status, 401, path)
      }
    }))
})

/** Characters a header's value may hold that are not whitespace, as a key would be written. */
const KeyText = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]+$/))

describe("Server.bearerKey", () => {
  it.prop(
    "reads the key after the scheme's name, each of its letters in either case, with spaces between and after",
    [
      KeyText,
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
      Schema.Tuple(Array.from({ length: 6 }, () => Schema.Boolean))
    ],
    ([text, before, after, upper]) => {
      const scheme = ["b", "e", "a", "r", "e", "r"].map((letter, index) =>
        upper[index] === true ? letter.toUpperCase() : letter
      ).join(
        ""
      )
      assert.strictEqual(Server.bearerKey(`${scheme}${" ".repeat(before)}${text}${" ".repeat(after)}`), text)
    }
  )

  it.prop(
    "reads no key from a header that does not start with the scheme and a space, or that holds more than one word after it",
    [Schema.String, KeyText, KeyText],
    ([anything, first, second]) => {
      if (!/^bearer /i.test(anything)) assert.isUndefined(Server.bearerKey(anything), anything)
      assert.isUndefined(Server.bearerKey(`Bearer ${first} ${second}`))
      assert.isUndefined(Server.bearerKey(`Basic ${first}`))
      assert.isUndefined(Server.bearerKey(`Bearer\t${first}`))
    }
  )
})

const Octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

describe("Server.isLoopback", () => {
  it.prop(
    "takes an IPv4 address exactly when its first octet is 127",
    [Octet, Octet, Octet, Octet],
    ([a, b, c, d]) => {
      assert.strictEqual(Server.isLoopback(`${a}.${b}.${c}.${d}`), a === 127)
    }
  )

  it("takes the loopback interface's addresses alone, and no name", () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1"]) {
      assert.isTrue(Server.isLoopback(host), host)
    }
    for (
      const host of [
        "0.0.0.0",
        "::",
        "192.168.1.10",
        "10.0.0.1",
        "128.0.0.1",
        "::2",
        "localhost",
        "",
        "127.1",
        "fe80::1"
      ]
    ) {
      assert.isFalse(Server.isLoopback(host), host)
    }
  })
})

/**
 * Hands a `CONNECT` request with `authorization` to the listener
 * `Server.answerConnect` gives, on a stream standing in for the socket of a
 * client that keeps its side open, and gives the status, headers and body it
 * wrote, whether the socket was then destroyed, and the messages logged.
 */
const connect = (authorization?: string) =>
  Effect.gen(function*() {
    const logged: Array<string> = []
    const onConnect = yield* Server.answerConnect(Redacted.make(key)).pipe(
      Effect.provide(Logger.layer([Logger.make(({ message }) => {
        logged.push(String(message))
      })]))
    )
    return { ...yield* connectThrough(onConnect, authorization), logged }
  })

/**
 * What `onConnect`, the listener `answerConnect` gives, answers a `CONNECT`
 * with `authorization` as its header, to `target` when one is given.
 */
const connectThrough = (
  onConnect: (request: IncomingMessage, socket: Duplex) => void,
  authorization?: string,
  target?: string
) =>
  Effect.gen(function*() {
    const request = new IncomingMessage(new Socket())
    request.headers = authorization === undefined ? {} : { authorization }
    if (target !== undefined) request.url = target
    // As the socket of a client that keeps its own side open: what the Engine writes is kept, and nothing is
    // read from it, so it ends only if the Engine destroys it.
    const chunks: Array<Buffer> = []
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk)
        done()
      }
    })
    const text = yield* Effect.promise(() => {
      const written = new Promise<string>((resolve) => {
        socket.on("finish", () => setImmediate(() => resolve(Buffer.concat(chunks).toString("utf8"))))
      })
      onConnect(request, socket)
      return written
    })
    const [head = "", body = ""] = text.split("\r\n\r\n")
    const [statusLine = "", ...headers] = head.split("\r\n")
    return {
      statusLine,
      headers: headers.map((line) => line.toLowerCase()),
      body: JSON.parse(body),
      destroyed: socket.destroyed
    }
  })

describe("Server.answerConnect", () => {
  it.effect("answers a CONNECT without the key with unauthorized, and with it with not_found, then closes and logs it", () =>
    Effect.gen(function*() {
      const refused = yield* connect()
      assert.strictEqual(refused.statusLine, "HTTP/1.1 401 Unauthorized")
      assert.include(refused.headers, "www-authenticate: bearer")
      assert.include(refused.headers, "connection: close")
      assert.strictEqual(decodeError(refused.body).error.type, "unauthorized")
      // Each answer under a request id of its own, as every answer of the routes.
      assert.isNotEmpty(decodeError(refused.body).error.requestId ?? "")
      // Closed by the Engine once it has answered, whatever the client does with its own side.
      assert.isTrue(refused.destroyed)
      assert.include(refused.logged, "Sent HTTP response")
      const wrong = yield* connect(`Bearer ${key.slice(1)}`)
      assert.strictEqual(wrong.statusLine, "HTTP/1.1 401 Unauthorized")
      const served = yield* connect(`Bearer ${key}`)
      assert.strictEqual(served.statusLine, "HTTP/1.1 404 Not Found")
      assert.strictEqual(decodeError(served.body).error.type, "not_found")
      assert.isNotEmpty(decodeError(served.body).error.requestId ?? "")
      // Through one listener, each answer has an id of its own.
      const onConnect = yield* Server.answerConnect(Redacted.make(key))
      const ids = yield* Effect.forEach(
        [undefined, `Bearer ${key}`],
        (authorization) =>
          Effect.map(connectThrough(onConnect, authorization), ({ body }) => decodeError(body).error.requestId)
      )
      assert.notStrictEqual(ids[0], ids[1])
      assert.isTrue(served.destroyed)
      assert.notInclude(JSON.stringify([refused, wrong, served]), key)
    }))

  it.effect("logs a CONNECT's target without its query, fragment, user name or password", () =>
    Effect.gen(function*() {
      const logged: Array<string> = []
      const onConnect = yield* Server.answerConnect(Redacted.make(key)).pipe(
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))]))
      )
      const targets = [
        ["/page?token=TARGETSECRET2290#part", "/page"],
        // An `@` in a query or a fragment, which ends no user info.
        ["/page?email=alice@example.com&token=TARGETSECRET2290", "/page"],
        ["/page#to=alice@example.com&token=TARGETSECRET2290", "/page"],
        ["/page#FRAGMENTSECRET4418", "/page"],
        // A scheme-relative target, and one Node takes with a single slash, each holding user info: all up to
        // the last `@` goes.
        ["//reader:PASSWORDSECRET6161@shop.example/p?token=TARGETSECRET2290", "shop.example/p"],
        ["https:/reader:PASSWORDSECRET6161@shop.example/p", "shop.example/p"],
        // A CONNECT's own form, an authority, with a user name and password, or a user name alone.
        ["reader:PASSWORDSECRET6161@shop.example:443", "shop.example:443"],
        ["reader@shop.example:443", "shop.example:443"]
      ] as const
      for (const [target, kept] of targets) {
        logged.length = 0
        yield* connectThrough(onConnect, undefined, target)
        const line = logged.find((entry) => entry.includes("Sent HTTP response")) ?? ""
        assert.include(line, `"http.url":"${kept} [cut: what may hold a URL's secrets left out]"`, target)
        for (const secret of ["TARGETSECRET2290", "FRAGMENTSECRET4418", "PASSWORDSECRET6161", "reader"]) {
          assert.notInclude(line, secret)
        }
      }
    }))

  it.effect("lets a socket that fails, as when its client resets the connection, go without an error thrown", () =>
    Effect.gen(function*() {
      const onConnect = yield* Server.answerConnect(Redacted.make(key))
      const socket = new PassThrough()
      onConnect(new IncomingMessage(new Socket()), socket)
      // With no listener of its own, this would throw, and end the process.
      assert.doesNotThrow(() => socket.emit("error", new Error("read ECONNRESET")))
      assert.isTrue(socket.destroyed)
    }))
})

describe("Server.layer", () => {
  it.effect("refuses an address off loopback before it listens", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        Effect.provide(Effect.void, Server.layer({ host: "0.0.0.0", port: 0, key: Redacted.make(key) }))
      )
      assert.deepStrictEqual(error, new Server.OffLoopback({ host: "0.0.0.0" }))
    }))
})
