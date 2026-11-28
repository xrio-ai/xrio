// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it, layer } from "@effect/vitest"
import { engineKeyForm, ErrorBody, HealthResponse, InvalidRequest, makeEngineKey } from "@xrio/contract"
import { Effect, Logger, Redacted, Result, Schema } from "effect"
import { IncomingMessage } from "node:http"
import { Socket } from "node:net"
import { Duplex, PassThrough } from "node:stream"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { logged } from "./Logged.ts"
import * as Rest from "./RestClient.ts"

const key = Rest.key

/** Sends `path` to what the Engine serves, with `authorization` as its header when given, and reads its JSON. */
const send = (path: string, authorization?: string, method = "GET") =>
  Effect.map(
    Rest.send({ path, method, authorization: authorization ?? null }),
    (answered) => ({ ...answered, body: Rest.jsonOf(answered) })
  )

const decodeError = Schema.decodeUnknownSync(ErrorBody)

/** The message of an answer's error. */
const messageOf = (answered: { readonly body: unknown }) => decodeError(answered.body).error.message

/** Decodes a health answer refusing any field `HealthResponse` does not declare, so that a test reads what was written. */
const decodeHealth = Schema.decodeUnknownSync(HealthResponse, { onExcessProperty: "error" })

/** Asserts that `head` has no body, and `got`'s `Content-Type` and `Content-Length`, which `got` has. */
const answeredAsGet = (head: Rest.Answered, got: Rest.Answered, where: string) => {
  assert.strictEqual(head.text, "", where)
  for (const name of ["content-type", "content-length"]) {
    assert.isNotNull(got.headers.get(name), `${where} ${name}`)
    assert.strictEqual(head.headers.get(name), got.headers.get(name), `${where} ${name}`)
  }
}

layer(idleEngine)("Server.routes", (it) => {
  it.effect("answers its health to a request with the key", () =>
    Effect.gen(function*() {
      const answer = yield* send("/v1/health", `Bearer ${key}`)
      assert.strictEqual(answer.status, 200)
      assert.deepStrictEqual(decodeHealth(answer.body).data, { status: "ok" })
      // A request that obtained nothing has a meta of its id alone, as written, and each request, through one
      // handler, an id of its own.
      const ids = yield* Rest.withHandler((handler) =>
        Promise.all(Array.from({ length: 2 }, async () => {
          const response = await handler(Rest.requestOf({ path: "/v1/health" }))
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

  it.effect("says why a key is refused: one outside the form of an Engine's key, or one in it that is not this Engine's", () =>
    Effect.gen(function*() {
      // Each outside the form, a credential with whitespace within it included, which is no key but is one given.
      for (
        const outside of [
          key.slice(1),
          `${key}x`,
          `${key.slice(1)}=`,
          `${key.slice(1)}.`,
          `${key.slice(0, -1)}B`,
          "short",
          "abc def"
        ]
      ) {
        const answer = yield* send("/v1/health", `Bearer ${outside}`)
        assert.strictEqual(answer.status, 401, outside)
        assert.strictEqual(
          messageOf(answer),
          `The key is not in the form of an Engine's key, which is ${engineKeyForm}`,
          outside
        )
      }
      const another = Redacted.value(makeEngineKey())
      const answer = yield* send("/v1/health", `Bearer ${another}`)
      assert.strictEqual(answer.status, 401)
      assert.strictEqual(messageOf(answer), "The key is not the key in this Engine's key file")
    }))

  it.effect("answers a request with the key for what it does not serve with not_found, and one without it with unauthorized", () =>
    Effect.gen(function*() {
      for (
        const [path, method] of [
          ["/v1/search", "POST"],
          ["/", "GET"],
          ["/v1/health", "POST"],
          ["/v1/health", "PUT"],
          ["/v1/health", "PATCH"],
          ["/v1/health", "DELETE"],
          ["/v1/health", "OPTIONS"],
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
      // Its answer names the method and nothing of the target, which a client can have written a secret into, a
      // path holding a `;` included.
      for (
        const path of [
          "/v1/nowhere/reader%3APASSWORDSECRET5521%40example.com",
          "/v1/playbooks/reader:PASSWORDSECRET5521@example.com;x",
          "/v1/playbooks/example.com/more?token=QUERYSECRET7310"
        ]
      ) {
        const found = yield* send(path, `Bearer ${key}`)
        assert.strictEqual(found.status, 404, path)
        assert.strictEqual(decodeError(found.body).error.message, "The Engine serves nothing at this path for GET")
        for (const secret of ["PASSWORDSECRET5521", "QUERYSECRET7310"]) {
          assert.notInclude(JSON.stringify(found.body), secret, path)
        }
      }
    }))

  it.effect("answers a HEAD of a path it serves to a GET as that GET, with no body, and of any other with not_found", () =>
    Effect.gen(function*() {
      for (const path of ["/v1/health", "/openapi.json"]) {
        const got = yield* Rest.send({ path })
        const head = yield* Rest.send({ path, method: "HEAD" })
        assert.strictEqual(head.status, 200, path)
        answeredAsGet(head, got, path)
        // A HEAD needs the key, as its GET does.
        const refused = yield* Rest.send({ path, method: "HEAD", authorization: null })
        assert.strictEqual(refused.status, 401, path)
        assert.strictEqual(refused.headers.get("www-authenticate"), "Bearer", path)
      }
      // The contract's not_found, by its Content-Type and Content-Length, which Effect's own bare 404 has not;
      // its message names the HEAD, so its length is not its GET's.
      for (const path of ["/v1/search", "/v1/health/", "/"]) {
        const found = yield* Rest.send({ path, method: "HEAD" })
        assert.strictEqual(found.status, 404, path)
        assert.strictEqual(found.text, "", path)
        assert.strictEqual(found.headers.get("content-type"), "application/json", path)
        assert.isAbove(Number(found.headers.get("content-length")), 0, path)
      }
      // A HEAD gets what its GET gets, an error's status included: a query the job's route does not take.
      const job = "/v1/jobs/019546f4-1e00-7000-8000-000000000000/pages?typo=1"
      const gotJob = yield* Rest.send({ path: job })
      const headJob = yield* Rest.send({ path: job, method: "HEAD" })
      assert.strictEqual(gotJob.status, 400)
      assert.strictEqual(headJob.status, 400)
      answeredAsGet(headJob, gotJob, job)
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

describe("Server.bearerCredential", () => {
  it.prop(
    "reads the credential after the scheme's name and its spaces, whitespace within it kept, the spaces after it not",
    [
      KeyText,
      KeyText,
      Schema.Literals([" ", "  ", "\t", " \t "]),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
    ],
    ([first, second, within, before, after]) => {
      const text = `${first}${within}${second}`
      assert.strictEqual(Server.bearerCredential(`Bearer${" ".repeat(before)}${text}${" ".repeat(after)}`), text)
      assert.strictEqual(Server.bearerCredential(`bEaReR${" ".repeat(before)}${first}`), first)
    }
  )

  it.prop(
    "reads one exactly when the header starts with the scheme, its spaces and anything but a space",
    [Schema.String, Schema.Literals(["Bearer", "bearer", "BEARER"]), Schema.Literals(["", " ", "  ", " \t"])],
    ([anything, scheme, spaces]) => {
      for (const header of [anything, `${scheme}${spaces}${anything}`]) {
        assert.strictEqual(Server.bearerCredential(header) !== undefined, /^bearer +[^ ]/i.test(header), header)
      }
      assert.isUndefined(Server.bearerCredential("Bearer   "))
      assert.isUndefined(Server.bearerCredential(undefined))
      // Whitespace that is not a space, after the scheme's spaces, is the credential's, which the form then refuses.
      assert.strictEqual(Server.bearerCredential("Bearer \tx"), "\tx")
    }
  )

  it("reads a long run of spaces within a credential in time that grows with its length alone", () => {
    const spaces = " ".repeat(200_000)
    const started = performance.now()
    assert.strictEqual(Server.bearerCredential(`Bearer x${spaces}y${spaces}`), `x${spaces}y`)
    assert.isUndefined(Server.bearerKey(`Bearer x${spaces}y`))
    assert.isBelow(performance.now() - started, 1_000)
  })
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
    const messages: Array<string> = []
    const onConnect = yield* Server.answerConnect(Redacted.make(key)).pipe(
      Effect.provide(Logger.layer([Logger.make(({ message }) => {
        messages.push(String(message))
      })]))
    )
    return { ...yield* connectThrough(onConnect, { authorization }), logged: messages }
  })

/**
 * What `onConnect`, the listener `answerConnect` gives, answers a `CONNECT`
 * with `authorization` as its header, to `target` when one is given, or with
 * `headers` alone when they are given.
 */
const connectThrough = (
  onConnect: (request: IncomingMessage, socket: Duplex) => void,
  sent: {
    readonly authorization?: string | undefined
    readonly target?: string
    readonly headers?: IncomingMessage["headers"]
  } = {}
) =>
  Effect.gen(function*() {
    const request = new IncomingMessage(new Socket())
    request.headers = sent.headers ?? (sent.authorization === undefined ? {} : { authorization: sent.authorization })
    if (sent.target !== undefined) request.url = sent.target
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
          Effect.map(connectThrough(onConnect, { authorization }), ({ body }) => decodeError(body).error.requestId)
      )
      assert.notStrictEqual(ids[0], ids[1])
      assert.isTrue(served.destroyed)
      assert.notInclude(JSON.stringify([refused, wrong, served]), key)
    }))

  it.effect("logs a CONNECT with its method and status and nothing of its target, encoded or not", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const onConnect = yield* Server.answerConnect(Redacted.make(key)).pipe(
        Effect.provide(Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))]))
      )
      const targets = [
        "/page?token=TARGETSECRET2290#FRAGMENTSECRET4418",
        "//reader:PASSWORDSECRET6161@shop.example/p?token=TARGETSECRET2290",
        "reader:PASSWORDSECRET6161@shop.example:443",
        // Percent-encoded, which no cut of a credential by its delimiters reads.
        "reader%3APASSWORDSECRET6161%40shop.example:443",
        "shop.example:443%3Ftoken%3DTARGETSECRET2290"
      ]
      for (const target of targets) {
        lines.length = 0
        yield* connectThrough(onConnect, { target })
        const line = lines.find((entry) => entry.includes("Sent HTTP response")) ?? ""
        assert.include(line, `"http.method":"CONNECT"`, target)
        assert.include(line, `"http.status":401`, target)
        assert.notInclude(line, "http.url", target)
        for (
          const secret of ["TARGETSECRET2290", "FRAGMENTSECRET4418", "PASSWORDSECRET6161", "reader", "shop.example"]
        ) {
          assert.notInclude(line, secret, target)
        }
      }
    }))

  it.effect("reads no key of a CONNECT its first check refuses, and reads it of one that check lets by", () =>
    Effect.gen(function*() {
      const onConnect = yield* Server.answerConnect(
        Redacted.make(key),
        (request) =>
          request.headers["origin"] === undefined
            ? undefined
            : new InvalidRequest({ message: "A request with an Origin is refused" })
      )
      // Headers whose key records each time it is read.
      const reads: Array<string> = []
      const withKey = (others: Record<string, string>) => {
        const headers: IncomingMessage["headers"] = { ...others }
        Object.defineProperty(headers, "authorization", {
          enumerable: true,
          get: () => {
            reads.push("authorization")
            return `Bearer ${key}`
          }
        })
        return headers
      }
      const refused = yield* connectThrough(onConnect, { headers: withKey({ origin: "https://example.com" }) })
      assert.strictEqual(refused.statusLine, "HTTP/1.1 400 Bad Request")
      assert.deepStrictEqual(reads, [])
      const answered = yield* connectThrough(onConnect, { headers: withKey({}) })
      assert.strictEqual(answered.statusLine, "HTTP/1.1 404 Not Found")
      assert.isNotEmpty(reads)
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

layer(idleEngine)("Server.layer", (it) => {
  it.effect("refuses an address off loopback before it listens", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(
        Effect.provide(Effect.void, Server.layer({ host: "0.0.0.0", port: 0, key: Redacted.make(key) }))
      )
      assert.deepStrictEqual(error, new Server.OffLoopback({ host: "0.0.0.0" }))
    }))
})

describe("Server.answerDefects", () => {
  it.effect("answers an app that dies with internal, in the contract's shape, its cause logged under the id it gives", () =>
    Effect.gen(function*() {
      const { lines, result } = yield* logged(Server.answerDefects(Effect.die(new Error("a bug"))))
      const response = Result.isSuccess(result) ? result.success : undefined
      assert.strictEqual(response?.status, 500)
      const body = decodeError(JSON.parse(new TextDecoder().decode(
        response?.body._tag === "Uint8Array" ? response.body.body : new Uint8Array()
      )))
      assert.strictEqual(body.error.type, "internal")
      assert.isNotEmpty(body.error.requestId ?? "")
      assert.deepStrictEqual(lines.map(({ requestId }) => requestId), [body.error.requestId])
    }))
})
