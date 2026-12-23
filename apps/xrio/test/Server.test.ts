// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Engine } from "@xrio-ai/engine"
import { migrateAsNewer, readAsNewer, refusal } from "@xrio-ai/engine/test/NewerEngine"
import { newStateDirectory } from "@xrio-ai/engine/test/Paths"
import { Context, Deferred, Effect, Fiber, Layer, Logger, Redacted, Result, Schema } from "effect"
import { HttpServer } from "effect/http"
import { IncomingMessage } from "node:http"
import { Socket } from "node:net"
import { Duplex, PassThrough } from "node:stream"
import { engineKeyForm, ErrorBody, HealthResponse, InvalidRequest, makeEngineKey, toErrorBody } from "xrio-contract"
import { exitCodes } from "../src/ExitCode.ts"
import * as Loopback from "../src/Loopback.ts"
import * as Server from "../src/Server.ts"
import { idleEngine, idleEngineWith } from "./IdleEngine.ts"
import { logged } from "./Logged.ts"
import * as McpClient from "./McpClient.ts"
import { answerTo, answerToEnd, connection, connectRequest, exchange } from "./RawHttp.ts"
import * as Rest from "./RestClient.ts"
import { xrio } from "./Xrio.ts"

const key = Rest.key

/** The type every JSON answer the Engine sends its clients is sent with, written out rather than read from the server. */
const utf8Json = "application/json; charset=utf-8"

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
  it.effect("takes a server's key beside the key file's, and names both when it refuses a key", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      const access = { key: Redacted.make(key), serverKey: Redacted.make(serverKey) }
      const served: Array<string> = []
      for (const given of [key, serverKey]) {
        const answer = yield* Rest.send({ path: "/v1/health", authorization: `Bearer ${given}` }, access)
        assert.strictEqual(answer.status, 200)
        served.push(answer.text)
      }
      const other = yield* Rest.send(
        { path: "/v1/health", authorization: `Bearer ${Redacted.value(makeEngineKey())}` },
        access
      )
      assert.strictEqual(other.status, 401)
      assert.strictEqual(
        messageOf({ body: Rest.jsonOf(other) }),
        "The key is neither the server's key this Engine was given nor the key in its key file"
      )
      const none = yield* Rest.send({ path: "/v1/health", authorization: null }, access)
      assert.include(
        messageOf({ body: Rest.jsonOf(none) }),
        "the server's key it was given, or the key in its key file"
      )
      // Neither key is written back, in any of the four answers.
      for (const given of [key, serverKey]) assert.notInclude([...served, other.text, none.text].join("\n"), given)
      // With the key file's key alone, as on loopback, the server's key is refused.
      assert.strictEqual((yield* Rest.send({ path: "/v1/health", authorization: `Bearer ${serverKey}` })).status, 401)
    }))

  it.effect("with its key off, serves a request with no key, and refuses one with an Origin, key or not", () =>
    Effect.gen(function*() {
      const access = { key: Redacted.make(key), authentication: "off" } as const
      assert.strictEqual((yield* Rest.send({ path: "/v1/health", authorization: null }, access)).status, 200)
      assert.strictEqual((yield* Rest.send({ path: "/v1/health", authorization: "Bearer wrong" }, access)).status, 200)
      for (const origin of ["https://example.com", "null", "http://127.0.0.1:1234"]) {
        for (const authorization of [null, `Bearer ${key}`]) {
          const page = yield* Rest.send({ path: "/v1/health", authorization, headers: { origin } }, access)
          assert.strictEqual(page.status, 400, origin)
          const body = decodeError(Rest.jsonOf(page))
          assert.strictEqual(body.error.type, "invalid_request")
          assert.strictEqual(
            body.error.message,
            "The Engine's key is off, so it refuses a request with an Origin header, which a browser adds to every request a page makes but a GET or a HEAD"
          )
          assert.isNull(page.headers.get("www-authenticate"))
        }
      }
      // A Fetch as a page could send it (`pageFetch`).
      const answers = yield* Rest.withHandler(
        async (handler) => {
          const fromPage = new Request("http://127.0.0.1/v1/fetch", {
            method: "POST",
            body: pageFetch(),
            headers: { origin: "https://a.example" }
          })
          const typeSent = fromPage.headers.get("content-type")
          const refused = await handler(fromPage)
          // The same without an Origin, as a local process sends it: its body is read as JSON, and the Guard refuses
          // its address.
          const read = await handler(new Request("http://127.0.0.1/v1/fetch", { method: "POST", body: pageFetch() }))
          return { typeSent, refused: refused.status, read: { status: read.status, body: await read.json() } }
        },
        Layer.empty,
        access
      )
      assert.isNull(answers.typeSent)
      assert.strictEqual(answers.refused, 400)
      assert.strictEqual(answers.read.status, 403)
      assert.strictEqual(decodeError(answers.read.body).error.type, "forbidden_target")
    }))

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
          ["/v1/nowhere", "POST"],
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

  it.effect("serves a document whose cost counts traffic and browser time alone, and that has no error for output a language model makes", () =>
    Effect.gen(function*() {
      const served = yield* send("/openapi.json", `Bearer ${key}`)
      assert.strictEqual(served.status, 200)
      // Every schema in the document that counts browser time, a result's cost and a failed Fetch's, and the types of
      // every error report, one answered alone or a failed page's, by reference or written out.
      const costs: Array<ReadonlyArray<string>> = []
      const types: Array<unknown> = []
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(visit)
        if (typeof node !== "object" || node === null) return
        const properties: unknown = Reflect.get(node, "properties")
        if (typeof properties === "object" && properties !== null) {
          if ("browserMs" in properties) costs.push(Object.keys(properties).toSorted())
          if ("retryable" in properties && "type" in properties) {
            const type: unknown = properties.type
            types.push(typeof type === "object" && type !== null ? Reflect.get(type, "enum") : undefined)
          }
        }
        Object.values(node).forEach(visit)
      }
      visit(served.body)
      assert.isNotEmpty(costs)
      for (const cost of costs) assert.deepStrictEqual(cost, ["browserMs", "bytes", "price"])
      const everyType = [
        "invalid_request",
        "unauthorized",
        "forbidden_target",
        "not_found",
        "rate_limited",
        "blocked",
        "navigation_failed",
        "timeout",
        "action_failed",
        "internal",
        "engine_outdated"
      ]
      // Each report's types are some of the eleven, and the reports together give all eleven.
      for (const set of types) {
        assert.isArray(set)
        assert.includeMembers(everyType, Array.isArray(set) ? set : [])
      }
      assert.sameMembers([...new Set(types.flatMap((set) => Array.isArray(set) ? set : []))], everyType)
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
      for (const path of ["/v1/nowhere", "/v1/health/", "/"]) {
        const found = yield* Rest.send({ path, method: "HEAD" })
        assert.strictEqual(found.status, 404, path)
        assert.strictEqual(found.text, "", path)
        assert.strictEqual(found.headers.get("content-type"), utf8Json, path)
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

  it.effect("sends every JSON answer with its charset: a route's, a refusal's, an error's and the MCP server's", () =>
    Effect.gen(function*() {
      const answers = {
        health: yield* Rest.send({ path: "/v1/health" }),
        document: yield* Rest.send({ path: "/openapi.json" }),
        withoutKey: yield* Rest.send({ path: "/v1/health", authorization: null }),
        notServed: yield* Rest.send({ path: "/v1/nowhere" }),
        undecodedPath: yield* Rest.send({ path: "/unknown%FF" }),
        undecodedBody: yield* Rest.send({ path: "/v1/fetch", method: "POST", body: { url: 1 } }),
        undecodedQuery: yield* Rest.send({ path: "/v1/jobs/019546f4-1e00-7000-8000-000000000000/pages?typo=1" })
      }
      for (const [name, answered] of Object.entries(answers)) {
        assert.strictEqual(answered.headers.get("content-type"), utf8Json, name)
      }
      const initialized = yield* Rest.withHandler((handler) =>
        McpClient.post(handler, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "xrio-tests", version: "1" } }
        })
      )
      assert.strictEqual(initialized.status, 200)
      assert.strictEqual(initialized.headers.get("content-type"), utf8Json)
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

/** A Fetch's body as a page could send it: a Blob of no type, so with no Content-Type and no preflight. */
const pageFetch = () => new Blob([JSON.stringify({ url: "http://10.0.0.1/" })])

/** The listener's own warnings among `lines`, beside the idle Engine's of its browser. */
const warningsIn = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.includes("\"level\":\"WARN\"") && line.includes("The Engine "))

/**
 * The port that `server`, built with the idle Engine in the scope this runs
 * in, listens on: on loopback alone, as every test here listens.
 */
const listenerPortOf = (server: ReturnType<typeof Server.layer>) =>
  Effect.gen(function*() {
    const built = yield* Layer.build(server.pipe(Layer.provide(idleEngine))).pipe(Effect.orDie)
    const { address } = Context.get(built, HttpServer.HttpServer)
    return address._tag === "UnixPathAddress" ? 0 : address.port
  })

describe("Server.layer, before it listens", () => {
  it.effect("refuses an address off loopback with no server's key, a server's key outside the form, the key off off loopback, and a name", () =>
    Effect.gen(function*() {
      const fileKey = Redacted.make(Rest.key)
      const conflicting: Server.ServerOptions = { host: "127.0.0.1", port: 0, key: fileKey, authentication: "off" }
      Object.assign(conflicting, { serverKey: makeEngineKey() })
      // Each is refused before anything listens. The addresses off loopback are documentation's, which no interface
      // holds, so that a refusal that broke would fail to listen rather than listen off loopback on this host.
      const refusals = [
        [{ host: "192.0.2.1", port: 0, key: fileKey }, "OffLoopback"],
        [{ host: "2001:db8::1", port: 0, key: fileKey }, "OffLoopback"],
        [{ host: "192.0.2.1", port: 0, key: fileKey, authentication: "off" }, "AuthenticationOffLoopback"],
        [{ host: "127.0.0.1", port: 0, key: fileKey, serverKey: Redacted.make("short") }, "ServerKeyInvalid"],
        [{ host: "192.0.2.1", port: 0, key: fileKey, serverKey: Redacted.make("short") }, "ServerKeyInvalid"],
        // The type has no room for a server's key with the key off; an object built at run time can still hold both,
        // which is what the listener's own refusal is for.
        [conflicting, "AuthenticationOffWithServerKey"],
        // A name, which the listener would look up, any text that is no IP address, and an IPv6 address in brackets,
        // with a server's key or without one.
        [{ host: "localhost", port: 0, key: fileKey }, "HostNotAnAddress"],
        [{ host: "[::1]", port: 0, key: fileKey }, "HostNotAnAddress"],
        [{ host: "localhost", port: 0, key: fileKey, authentication: "off" }, "HostNotAnAddress"],
        [{ host: "localhost", port: 0, key: fileKey, serverKey: makeEngineKey() }, "HostNotAnAddress"],
        [{ host: "rebound.example", port: 0, key: fileKey, serverKey: makeEngineKey() }, "HostNotAnAddress"],
        [{ host: "https://shop.example/p", port: 0, key: fileKey, serverKey: makeEngineKey() }, "HostNotAnAddress"]
      ] as const
      for (const [options, tag] of refusals) {
        const failed = yield* Effect.flip(
          Layer.build(Server.layer(options)).pipe(Effect.provide(idleEngine), Effect.scoped)
        )
        assert.strictEqual(failed._tag, tag, options.host)
      }
    }))
})

/** The answer to a request whose Host fails the Engine's Host check (`oneHost`). */
const badHostMessage =
  "The request is missing the Host header HTTP/1.1 requires, gives more than one, or gives one that is not a host the Engine takes, such as a name, an IPv4 address, or an IPv6 address in brackets with no zone, each with or without a port"

/**
 * Host fields, as a request's head writes them, that the Engine's Host check refuses: values that hold more than a
 * host and a port, an IPv4 address or a name in brackets, an IPv6 address with a zone, which Node's parser of
 * addresses takes and a Host never holds, an address of a future version, which HTTP's form allows and the Engine
 * refuses on its own rule, and two fields, of which Node keeps the first alone, whatever the second names, the same
 * one twice included.
 */
const malformedHosts = (port: number) => [
  "Host: [::1]rebound.example",
  `Host: [::1]:${port}x`,
  "Host: 127.0.0.1:80:80",
  "Host: [127.0.0.1",
  "Host: [127.0.0.1]",
  "Host: [localhost]",
  "Host: [::1%lo]",
  `Host: [::1%lo]:${port}`,
  // An address of a version not yet defined, which RFC 3986's form allows and the Engine refuses on purpose.
  "Host: [v1.a]",
  "Host: rebound.example/path",
  "Host: 127.0.0.1\r\nHost: rebound.example",
  "Host: rebound.example\r\nHost: 127.0.0.1",
  "Host: 127.0.0.1\r\nHost: 127.0.0.1",
  `Host: 127.0.0.1\r\nHost: 127.0.0.1:${port}`
]

describe("Server.layer, on a database a newer Engine migrated", () => {
  // On the live clock, as the other tests here that listen on a socket are.
  it.live(
    "answers every request with engine_outdated, but those that stop the Engine, once it finds the newer version",
    () =>
      Effect.gen(function*() {
        const directory = yield* newStateDirectory
        const built = yield* Layer.build(
          // Keep-alive comments a tenth of a second apart, so that a follower's stream shows it has begun.
          Server.layer({
            host: "127.0.0.1",
            port: 0,
            key: Redacted.make(key),
            sending: { atOnce: 4, stallMs: 30_000, keepAliveMs: 100 }
          }).pipe(
            Layer.provide(idleEngineWith({ stateDirectory: directory }))
          )
        ).pipe(Effect.orDie)
        const { address } = Context.get(built, HttpServer.HttpServer)
        const port = address._tag === "UnixPathAddress" ? 0 : address.port
        const ask = (
          method: string,
          path: string,
          options: { readonly body?: string; readonly keyless?: boolean } = {}
        ) =>
          answerTo(
            "127.0.0.1",
            port,
            `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n`
              + (options.keyless === true ? "" : `Authorization: Bearer ${key}\r\n`)
              + (options.body === undefined
                ? ""
                : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(options.body)}\r\n`)
              + `Connection: close\r\n\r\n${options.body ?? ""}`
          )
        assert.strictEqual((yield* ask("GET", "/v1/health")).statusLine, "HTTP/1.1 200 OK")
        // A Batch, which the idle Engine's queue never runs, whose events a client follows: it has taken them all, and
        // waits for the next.
        const submitted = yield* ask("POST", "/v1/batch", { body: JSON.stringify({ urls: ["https://example.com/"] }) })
        const { data: { id } } = JSON.parse(submitted.body)
        const socket = yield* connection("127.0.0.1", port, { allowHalfOpen: true })
        const begun = yield* Deferred.make<void>()
        const following = yield* Effect.forkChild(
          exchange(
            socket,
            `GET /v1/jobs/${id}/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${key}\r\n`
              + "Connection: close\r\n\r\n",
            (read, ended) => {
              // Its first keep-alive comment, which the stream writes once the route has read the job.
              if (read.includes(": keepalive")) Deferred.doneUnsafe(begun, Effect.void)
              return ended
            }
          ).pipe(Effect.map((read) => read.toString("utf8")))
        )
        yield* Deferred.await(begun).pipe(Effect.timeout("10 seconds"))

        yield* migrateAsNewer(directory)
        // The job queue's look for other Engines' changes, each second, is refused, and the Engine answers so from then on.
        let health = yield* ask("GET", "/v1/health")
        for (let wait = 0; health.statusLine === "HTTP/1.1 200 OK" && wait < 50; wait++) {
          yield* Effect.sleep("100 millis")
          health = yield* ask("GET", "/v1/health")
        }
        const outdated = toErrorBody(Engine.outdatedOf(refusal)).error
        const requests = [
          ["GET", "/v1/health"],
          ["GET", "/v1/engine"],
          ["GET", "/openapi.json"],
          ["POST", "/v1/fetch", JSON.stringify({ url: "https://example.com/" })],
          ["POST", "/v1/batch", JSON.stringify({ urls: ["https://example.com/"] })],
          ["GET", "/v1/jobs/0f8fad5b-d9cb-469f-a165-70867728950e"],
          ["GET", "/v1/playbooks/example.com"],
          ["POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })],
          ["GET", "/v1/nothing"]
        ] as const
        for (const [method, path, body] of requests) {
          const answer = yield* ask(method, path, body === undefined ? {} : { body })
          const where = `${method} ${path}`
          assert.strictEqual(answer.statusLine, "HTTP/1.1 503 Service Unavailable", where)
          const { requestId, ...error } = decodeError(JSON.parse(answer.body)).error
          assert.isString(requestId, where)
          assert.deepStrictEqual(error, outdated, where)
          // Not retryable: the same request to this Engine ends the same way, so no time to send it again is given.
          assert.isFalse(answer.headers.some((header) => /^retry-after:/i.test(header)), where)
        }
        assert.deepStrictEqual(outdated.details, { databaseVersion: refusal.found, knownVersion: refusal.known })
        assert.include(outdated.message, "stop this older xrio, or start it again on the newer release")
        // The follower, whose stream began before the migration, is woken, and its stream ends saying why.
        const followed = yield* Fiber.join(following).pipe(Effect.timeout("10 seconds"))
        assert.match(followed, /^HTTP\/1\.1 200 OK/)
        assert.match(followed, /event: failed\r?\ndata: \{"error":\{"type":"engine_outdated"/)
        // A CONNECT the access check lets in, which the Engine answers apart from its routes, as no proxy.
        const connected = yield* answerToEnd("127.0.0.1", port, connectRequest(`Bearer ${key}`, "Host: 127.0.0.1\r\n"))
        assert.match(connected, /^HTTP\/1\.1 503 Service Unavailable\r\n/)
        assert.include(connected, "\"type\":\"engine_outdated\"")
        // A challenge for its stop is still given, so that the older Engine can be stopped.
        const challenge = yield* ask("POST", "/v1/engine/challenge", { keyless: true })
        assert.strictEqual(challenge.statusLine, "HTTP/1.1 200 OK")
        // Its proof and its stop are answered as ever too, refused here for want of what this listener was not
        // given to prove, never engine_outdated.
        for (const path of ["/v1/engine/proof", "/v1/engine/stop"]) {
          const answer = yield* ask("POST", path, { keyless: true, body: "{}" })
          assert.notStrictEqual(answer.statusLine, "HTTP/1.1 503 Service Unavailable", path)
          assert.notInclude(answer.body, "engine_outdated", path)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )
})

describe("Server.layer, on a database a newer Engine migrated, a submission", () => {
  it.live("writes no job, refused on the REST API, the MCP server and the CLI alike", () =>
    Effect.gen(function*() {
      const directory = yield* newStateDirectory
      const built = yield* Layer.build(
        Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(key) }).pipe(
          Layer.provide(idleEngineWith({ stateDirectory: directory }))
        )
      ).pipe(Effect.orDie)
      const { address } = Context.get(built, HttpServer.HttpServer)
      const origin = `http://127.0.0.1:${address._tag === "UnixPathAddress" ? 0 : address.port}`
      const toListener: McpClient.Send = (request) =>
        fetch(new Request(`${origin}${new URL(request.url).pathname}`, request))
      const submissions = [
        { path: "/v1/batch", tool: "batch", body: { urls: ["https://example.com/"] } },
        { path: "/v1/crawl", tool: "crawl", body: { url: "https://example.com/" } }
      ] as const
      // At once after the migration: a submission's own write may be the first statement Storage refuses.
      yield* migrateAsNewer(directory)
      for (const { path, body } of submissions) {
        const answer = yield* Effect.promise(() =>
          fetch(`${origin}${path}`, {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify(body)
          })
        )
        assert.strictEqual(answer.status, 503, path)
        assert.include(yield* Effect.promise(() => answer.text()), "engine_outdated", path)
      }
      for (const { tool, body } of submissions) {
        const called = yield* Effect.promise(() =>
          McpClient.stateless(toListener, "tools/call", { name: tool, arguments: body }, { "mcp-name": tool })
        )
        assert.include(called.text, "engine_outdated", `the ${tool} tool`)
      }
      for (const args of [["batch", "https://example.com/"], ["crawl", "https://example.com/"]]) {
        const ran = yield* xrio(args, { engine: { url: origin, key } })
        assert.strictEqual(ran.code, exitCodes.engine_outdated, `xrio ${args[0]}: ${ran.stderr}`)
      }
      assert.deepStrictEqual(readAsNewer(directory, "SELECT COUNT(*) AS jobs FROM jobs"), [{ jobs: 0 }])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)
})

/** The ids of the jobs a database holds, as `readAsNewer` reads them. */
const decodeJobIds = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })))

/** A submission's answer, as far as its job's id. */
const decodeSubmitted = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))
)

/**
 * The answer to `submit` of a stand-in Engine whose own Storage finds the
 * newer version right after the submission's job is written: once that job
 * is in the database, its first look for the version migrates the database
 * as a newer Engine does, and waits for the Engine's own look to find it.
 * A submission that keeps its answer (`commits`) looks no more after its
 * commit; one that does not looks, and so meets the finding, and is
 * answered `engine_outdated`. Gives the answer and the id of the job
 * written.
 */
const submittedAsItFinds = <A>(submit: (origin: string) => Effect.Effect<A>) =>
  Effect.gen(function*() {
    const directory = yield* newStateDirectory
    const engine = yield* Layer.build(idleEngineWith({ stateDirectory: directory })).pipe(Effect.orDie)
    const own = Context.get(engine, Engine.Outdated)
    const jobIds = () => decodeJobIds(readAsNewer(directory, "SELECT id FROM jobs")).map(({ id }) => id)
    let migrated = false
    const findingAfterTheWrite = {
      now: Effect.gen(function*() {
        if (!migrated && jobIds().length > 0) {
          migrated = true
          yield* migrateAsNewer(directory).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
          // The Engine's own look finds it within a second; a finding slower than the wait fails the test.
          yield* own.found.pipe(Effect.timeout("10 seconds"), Effect.orDie)
        }
        return yield* own.now
      }),
      found: own.found
    }
    const built = yield* Layer.build(
      Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(key) }).pipe(
        Layer.provide(Layer.succeed(Engine.Outdated, findingAfterTheWrite)),
        Layer.provide(Layer.succeedContext(engine))
      )
    ).pipe(Effect.orDie)
    const { address } = Context.get(built, HttpServer.HttpServer)
    const answer = yield* submit(`http://127.0.0.1:${address._tag === "UnixPathAddress" ? 0 : address.port}`)
    const written = jobIds()
    assert.lengthOf(written, 1, "the submission wrote no job, or more than one")
    return { answer, job: written[0] ?? "" }
  }).pipe(Effect.scoped)

describe("Server.layer, a submission whose job is written as the Engine finds the newer version", () => {
  const submissions = [
    { path: "/v1/batch", tool: "batch", body: { urls: ["https://example.com/"] } },
    { path: "/v1/crawl", tool: "crawl", body: { url: "https://example.com/" } }
  ] as const

  it.live(
    "answers with the job on the REST API and the MCP server, for the newer Engine runs the job",
    () =>
      Effect.gen(function*() {
        for (const { path, body } of submissions) {
          const { answer, job } = yield* submittedAsItFinds((origin) =>
            Effect.promise(async () => {
              const response = await fetch(`${origin}${path}`, {
                method: "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify(body)
              })
              return { status: response.status, text: await response.text() }
            })
          )
          assert.strictEqual(answer.status, 202, `${path}: ${answer.text}`)
          assert.strictEqual(decodeSubmitted(answer.text).data.id, job, path)
        }
        for (const { tool, body } of submissions) {
          const { answer, job } = yield* submittedAsItFinds((origin) =>
            Effect.promise(() =>
              McpClient.stateless(
                (request) => fetch(new Request(`${origin}${new URL(request.url).pathname}`, request)),
                "tools/call",
                { name: tool, arguments: body },
                { "mcp-name": tool }
              )
            )
          )
          assert.notInclude(answer.text, "engine_outdated", `the ${tool} tool`)
          assert.include(answer.text, job, `the ${tool} tool`)
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000
  )
})

describe("Server.layer, as it starts", () => {
  it.live("logs its warnings once it listens, with its key off on loopback, and none when it cannot listen", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const kept = Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))])
      const open = { host: "127.0.0.1", key: Redacted.make(Rest.key), authentication: "off" } as const
      yield* Layer.build(Server.layer({ ...open, port: 0 }).pipe(Layer.provide(idleEngine), Layer.provide(kept))).pipe(
        Effect.scoped
      )
      const warnings = warningsIn(lines)
      assert.strictEqual(warnings.length, 1)
      assert.include(warnings[0] ?? "", "The Engine serves requests without its key on 127.0.0.1")
      // A port another listener holds: the Engine does not listen, and warns of nothing.
      lines.length = 0
      const failed = yield* Effect.gen(function*() {
        const taken = yield* listenerPortOf(Server.layer({ ...open, port: 0 }))
        return yield* Effect.flip(
          Layer.build(Server.layer({ ...open, port: taken }).pipe(Layer.provide(idleEngine), Layer.provide(kept)))
        )
      }).pipe(Effect.scoped)
      assert.strictEqual(failed._tag, "ServeError")
      assert.deepStrictEqual(warningsIn(lines), [])
    }))

  // On the live clock, as the other tests here that listen on a socket are.
  it.live("with its key off, serves a request through the listener only when its one Host names this machine's loopback", () =>
    Effect.gen(function*() {
      const port = yield* listenerPortOf(
        Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(Rest.key), authentication: "off" })
      )
      const statusOf = (host: string) =>
        Effect.map(
          answerTo("127.0.0.1", port, `GET /v1/health HTTP/1.1\r\n${host}\r\n\r\n`),
          (answer) => ({ status: answer.statusLine, body: answer.body, headers: answer.headers })
        )
      for (
        const host of ["Host: 127.0.0.1", `Host: 127.0.0.1:${port}`, `Host: localhost:${port}`, `Host: [::1]:${port}`]
      ) {
        assert.strictEqual((yield* statusOf(host)).status, "HTTP/1.1 200 OK", host)
      }
      // A page whose name a resolver turns into a loopback address sends its own name, and is refused, as is
      // another machine's address.
      for (const host of ["Host: rebound.example", `Host: rebound.example:${port}`, "Host: 192.0.2.1"]) {
        const refused = yield* statusOf(host)
        assert.strictEqual(refused.status, "HTTP/1.1 400 Bad Request", host)
        assert.include(
          decodeError(JSON.parse(refused.body)).error.message,
          "its Host must name an address of 127.0.0.0/8, [::1] or localhost"
        )
      }
      for (const host of malformedHosts(port)) {
        const refused = yield* statusOf(host)
        assert.strictEqual(refused.status, "HTTP/1.1 400 Bad Request", host)
        assert.strictEqual(decodeError(JSON.parse(refused.body)).error.message, badHostMessage, host)
        assert.notInclude(refused.headers.join("\n").toLowerCase(), "www-authenticate", host)
      }
    }).pipe(Effect.scoped))

  // On the live clock, as the other tests here that listen on a socket are.
  it.live("with its key on, refuses a Host that fails the Engine's Host check first, with a key or without one", () =>
    Effect.gen(function*() {
      const port = yield* listenerPortOf(Server.layer({ host: "127.0.0.1", port: 0, key: Redacted.make(Rest.key) }))
      const answerOf = (headers: string) => answerTo("127.0.0.1", port, `GET /v1/health HTTP/1.1\r\n${headers}\r\n\r\n`)
      for (const host of malformedHosts(port)) {
        for (const headers of [`${host}\r\nAuthorization: Bearer ${Rest.key}`, host]) {
          const refused = yield* answerOf(headers)
          assert.strictEqual(refused.statusLine, "HTTP/1.1 400 Bad Request", headers)
          assert.strictEqual(decodeError(JSON.parse(refused.body)).error.message, badHostMessage, headers)
          assert.notInclude(refused.headers.join("\n").toLowerCase(), "www-authenticate", headers)
        }
      }
      // A Host that passes the check, of another machine's name, is served with the key: only the key off reads whom
      // it names.
      for (const host of ["Host: 127.0.0.1", "Host: rebound.example", "Host: [2001:db8::1]:80"]) {
        assert.strictEqual(
          (yield* answerOf(`${host}\r\nAuthorization: Bearer ${Rest.key}`)).statusLine,
          "HTTP/1.1 200 OK",
          host
        )
      }
    }).pipe(Effect.scoped))
})

describe("Server.layer, a request with no Host", () => {
  // On the live clock, as the other tests here that listen on a socket are.
  it.live("refuses one of HTTP/1.1 in the contract's shape, in both modes, where Node would answer bare, and serves one of HTTP/1.0", () =>
    Effect.gen(function*() {
      const fileKey = Redacted.make(Rest.key)
      for (const access of [{ key: fileKey }, { key: fileKey, authentication: "off" as const }]) {
        const port = yield* listenerPortOf(Server.layer({ host: "127.0.0.1", port: 0, ...access }))
        const health = (version: string) =>
          answerTo("127.0.0.1", port, `GET /v1/health ${version}\r\nAuthorization: Bearer ${Rest.key}\r\n\r\n`)
        const refused = yield* health("HTTP/1.1")
        assert.strictEqual(refused.statusLine, "HTTP/1.1 400 Bad Request", access.authentication)
        assert.strictEqual(decodeError(JSON.parse(refused.body)).error.message, badHostMessage)
        assert.strictEqual((yield* health("HTTP/1.0")).statusLine, "HTTP/1.1 200 OK", access.authentication)
      }
    }).pipe(Effect.scoped))

  // On the live clock, as the other tests here that listen on a socket are.
  it.live("refuses a CONNECT of HTTP/1.1, which Node hands over with no Host, in both modes, and answers one of HTTP/1.0", () =>
    Effect.gen(function*() {
      const fileKey = Redacted.make(Rest.key)
      for (const access of [{ key: fileKey }, { key: fileKey, authentication: "off" as const }]) {
        const port = yield* listenerPortOf(Server.layer({ host: "127.0.0.1", port: 0, ...access }))
        const connect = (version: string) =>
          answerTo("127.0.0.1", port, `CONNECT 192.0.2.1:443 ${version}\r\nAuthorization: Bearer ${Rest.key}\r\n\r\n`)
        const refused = yield* connect("HTTP/1.1")
        assert.strictEqual(refused.statusLine, "HTTP/1.1 400 Bad Request", access.authentication)
        assert.strictEqual(decodeError(JSON.parse(refused.body)).error.message, badHostMessage)
        // HTTP/1.0 asks for no Host: the access check lets it in, and the Engine is no proxy.
        assert.strictEqual((yield* connect("HTTP/1.0")).statusLine, "HTTP/1.1 404 Not Found", access.authentication)
      }
    }).pipe(Effect.scoped))
})

describe("Server.startWarnings", () => {
  it("warns of plain HTTP off loopback, and of the key off, and of nothing else", () => {
    const fileKey = Redacted.make(Rest.key)
    assert.deepStrictEqual(Server.startWarnings({ host: "127.0.0.1", port: 0, key: fileKey }), [])
    const [plain] = Server.startWarnings({ host: "0.0.0.0", port: 0, key: fileKey, serverKey: makeEngineKey() })
    assert.include(plain ?? "", "over plain HTTP")
    assert.include(plain ?? "", "Put it behind something that ends TLS, or on a network you trust")
    const [open] = Server.startWarnings({ host: "127.0.0.1", port: 0, key: fileKey, authentication: "off" })
    assert.include(open ?? "", "The Engine serves requests without its key on 127.0.0.1")
  })
})

const Octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const Port = Schema.Literals(["", ":", ":0", ":8080", ":65535"])

describe("Server.isHostForm", () => {
  it.prop(
    "takes a name of the characters a name may hold, its % before two hex digits, or an IPv6 address in brackets, with or without a port",
    [
      Schema.String.check(Schema.isPattern(/^[\w.~!$&'()*+,;=-]*$/)),
      Schema.String.check(Schema.isPattern(/^[\dA-Fa-f]{2}$/)),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
      Port
    ],
    ([name, hex, groups, port]) => {
      assert.isTrue(Server.isHostForm(`${name}${port}`), name)
      assert.isTrue(Server.isHostForm(`${name}%${hex}${name}${port}`), name)
      // Eight groups of 16 bits, as many as were drawn and zeros after.
      const eight = [...groups, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8)
      assert.isTrue(Server.isHostForm(`[${eight.map((group) => group.toString(16)).join(":")}]${port}`))
    }
  )

  it.prop(
    "refuses an IPv6 address with a zone, whatever the zone, with or without a port",
    [Schema.String, Port],
    ([zone, port]) => {
      assert.isFalse(Server.isHostForm(`[::1%${zone}]${port}`), zone)
      assert.isFalse(Server.namesLoopback(`[::1%${zone}]${port}`), zone)
    }
  )

  it("refuses what holds more than a host and a port, and a % before no two hex digits", () => {
    for (const host of ["a/b", "a b", "a@b", "a:b", "a:80:80", "[127.0.0.1]", "[localhost]", "[::1", "a%2", "a%zz"]) {
      assert.isFalse(Server.isHostForm(host), host)
    }
    for (const host of ["", ":80", "a%2Fb", "xn--bcher-kva.example"]) assert.isTrue(Server.isHostForm(host), host)
  })
})

describe("Server.namesLoopback", () => {
  it.prop(
    "takes a loopback address, IPv6 in brackets, or localhost in any case, with or without a port",
    [
      Octet,
      Octet,
      Octet,
      Port,
      Schema.Literals(["[::1]", "[::ffff:127.0.0.1]"]),
      Schema.Tuple(Array.from({ length: 9 }, () => Schema.Boolean))
    ],
    ([b, c, d, port, bracketed, upper]) => {
      assert.isTrue(Server.namesLoopback(`127.${b}.${c}.${d}${port}`))
      assert.isTrue(Server.namesLoopback(`${bracketed}${port}`))
      const localhost = "localhost".split("").map((letter, index) =>
        upper[index] === true ? letter.toUpperCase() : letter
      )
        .join("")
      assert.isTrue(Server.namesLoopback(`${localhost}${port}`), localhost)
    }
  )

  it.prop(
    "refuses a loopback address followed by anything but a port",
    [Octet, Schema.String.check(Schema.isPattern(/^[^:\d]./)), Port],
    ([d, rest, port]) => {
      assert.isFalse(Server.namesLoopback(`127.0.0.${d}${rest}`), rest)
      assert.isFalse(Server.namesLoopback(`[::1]${rest}${port}`), rest)
      assert.isFalse(Server.namesLoopback(`[::1]${port}${rest}`), rest)
    }
  )

  it("refuses another machine's name or address, and takes no Host at all", () => {
    for (
      const host of [
        "rebound.example",
        "rebound.example:80",
        "192.0.2.1",
        "[2001:db8::1]",
        "[::1",
        "localhost.example",
        "[127.0.0.1]",
        "[127.0.0.1]:80",
        "[localhost]",
        "[::1%lo]",
        "[::1%lo]:80",
        "[::1%25lo]"
      ]
    ) {
      assert.isFalse(Server.namesLoopback(host), host)
    }
    assert.isTrue(Server.namesLoopback(undefined))
  })
})

describe("Loopback.isLoopback", () => {
  it.prop(
    "takes an IPv4 address exactly when its first octet is 127",
    [Octet, Octet, Octet, Octet],
    ([a, b, c, d]) => {
      assert.strictEqual(Loopback.isLoopback(`${a}.${b}.${c}.${d}`), a === 127)
    }
  )

  it("takes the loopback interface's addresses alone, and no name", () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1"]) {
      assert.isTrue(Loopback.isLoopback(host), host)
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
      assert.isFalse(Loopback.isLoopback(host), host)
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
    const onConnect = yield* Server.answerConnect({ key: Redacted.make(key) }).pipe(
      Effect.provide(Logger.layer([Logger.make(({ message }) => {
        messages.push(String(message))
      })]))
    )
    return { ...yield* connectThrough(onConnect, { authorization }), logged: messages }
  })

/**
 * What `onConnect`, the listener `answerConnect` gives, answers a `CONNECT` of
 * HTTP/1.1 with `authorization` as its header, to `target` when one is given,
 * or with `headers` when they are given, and a `Host` of `127.0.0.1` when they
 * give none, written into `headers` itself, since a copy would read a key
 * whose reads a test counts.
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
    // As Node gives a CONNECT of HTTP/1.1: with one Host field, in its headers and its raw headers alike.
    const request = new IncomingMessage(new Socket())
    request.httpVersion = "1.1"
    const given = sent.headers ?? (sent.authorization === undefined ? {} : { authorization: sent.authorization })
    if (!("host" in given)) given["host"] = "127.0.0.1"
    request.headers = given
    request.rawHeaders = ["Host", String(given["host"])]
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
      // As JSON with its charset, as every JSON answer of the routes.
      assert.include(refused.headers, `content-type: ${utf8Json}`)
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
      const onConnect = yield* Server.answerConnect({ key: Redacted.make(key) })
      const ids = yield* Effect.forEach(
        [undefined, `Bearer ${key}`],
        (authorization) =>
          Effect.map(connectThrough(onConnect, { authorization }), ({ body }) => decodeError(body).error.requestId)
      )
      assert.notStrictEqual(ids[0], ids[1])
      assert.isTrue(served.destroyed)
      assert.notInclude(JSON.stringify([refused, wrong, served]), key)
    }))

  it.effect("answers a CONNECT with the key off as not_found, and one with an Origin as invalid_request", () =>
    Effect.gen(function*() {
      const onConnect = yield* Server.answerConnect({ key: Redacted.make(key), authentication: "off" })
      const served = yield* connectThrough(onConnect)
      assert.strictEqual(served.statusLine, "HTTP/1.1 404 Not Found")
      const page = yield* connectThrough(onConnect, { headers: { origin: "https://example.com" } })
      assert.strictEqual(page.statusLine, "HTTP/1.1 400 Bad Request")
      assert.strictEqual(decodeError(page.body).error.type, "invalid_request")
      assert.notInclude(page.headers, "www-authenticate: bearer")
    }))

  it.effect("logs a CONNECT with its method and status and nothing of its target, encoded or not", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const onConnect = yield* Server.answerConnect({ key: Redacted.make(key) }).pipe(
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
        { key: Redacted.make(key) },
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
      const onConnect = yield* Server.answerConnect({ key: Redacted.make(key) })
      const socket = new PassThrough()
      onConnect(new IncomingMessage(new Socket()), socket)
      // With no listener of its own, this would throw, and end the process.
      assert.doesNotThrow(() => socket.emit("error", new Error("read ECONNRESET")))
      assert.isTrue(socket.destroyed)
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
