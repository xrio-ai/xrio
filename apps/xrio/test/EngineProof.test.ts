// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { listen } from "@xrio-dev/engine/test/Servers"
import { Deferred, Effect, Layer, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import {
  bearerScheme,
  EngineChallengeResponse,
  engineLocalScheme,
  EngineProofResponse,
  EngineStopResponse,
  makeEngineKey
} from "xrio-contract"
import * as EngineProof from "../src/EngineProof.ts"
import * as Finder from "../src/Finder.ts"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { answerTo } from "./RawHttp.ts"
import { key } from "./RestClient.ts"

const decodeProof = Schema.decodeUnknownSync(Schema.fromJsonString(EngineProofResponse))
const decodeStop = Schema.decodeUnknownSync(Schema.fromJsonString(EngineStopResponse))
/** The id of the instance every listener of these tests is, as its record would give it. */
const instance = EngineProof.newInstance()

/** The one message of every refused stop, and of a challenge refused from off loopback. */
const stopRefusedMessage =
  "The Engine is stopped by a request made with the key file's key for this Engine's process and instance, and a "
  + "challenge it gave, over a connection from this machine"

const decodeChallenge = Schema.decodeUnknownSync(Schema.fromJsonString(EngineChallengeResponse))

/** The listener's port. */
const portOf = Effect.map(
  HttpServer.HttpServer,
  (server) => server.address._tag === "UnixPathAddress" ? 0 : server.address.port
)

/**
 * `method path` on the listener's port on 127.0.0.1, or at `at`, with
 * `authorization`, a JSON `body` and `contentType` when given, or `text` as
 * the body as it is: the answer's status, its body, and its `Connection` and
 * `WWW-Authenticate` headers.
 */
const ask = (
  method: string,
  path: string,
  options: {
    readonly authorization?: string
    readonly body?: unknown
    readonly text?: string
    readonly contentType?: string
    /** The address asked at, 127.0.0.1 unless given. */
    readonly at?: string
  } = {}
) =>
  Effect.gen(function*() {
    const port = yield* portOf
    return yield* Effect.promise(async () => {
      const body = options.text ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
      const contentType = options.contentType ?? (options.body === undefined ? undefined : "application/json")
      const response = await fetch(`http://${options.at ?? "127.0.0.1"}:${port}${path}`, {
        method,
        headers: {
          ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
          ...(contentType === undefined ? {} : { "content-type": contentType })
        },
        ...(body === undefined ? {} : { body })
      })
      return {
        status: response.status,
        text: await response.text(),
        connection: response.headers.get("connection"),
        authenticate: response.headers.get("www-authenticate")
      }
    })
  })

/** What `ask` gives. */
type Answer = Effect.Success<ReturnType<typeof ask>>

/**
 * `POST path` sent as it is to `at` on the listener's port (`RawHttp.answerTo`),
 * its target in absolute form, `http://<at>:<port><path>`, which `fetch` never
 * sends, with `authorization` and a JSON `body` when given: what `ask` gives.
 */
const askAbsolute = (
  at: string,
  path: string,
  options: { readonly authorization?: string; readonly body?: unknown } = {}
) =>
  Effect.gen(function*() {
    const port = yield* portOf
    const body = options.body === undefined ? "" : JSON.stringify(options.body)
    const answer = yield* Effect.scoped(answerTo(
      at,
      port,
      [
        `POST http://${at}:${port}${path} HTTP/1.1`,
        `Host: ${at}:${port}`,
        ...(options.authorization === undefined ? [] : [`Authorization: ${options.authorization}`]),
        ...(body === "" ? [] : ["Content-Type: application/json"]),
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body
      ].join("\r\n")
    ))
    const header = (name: string) => {
      const line = answer.headers.find((each) => each.toLowerCase().startsWith(`${name}:`))
      return line === undefined ? null : line.slice(name.length + 1).trim()
    }
    const asked: Answer = {
      status: Number(answer.statusLine.split(" ")[1]),
      text: answer.body,
      connection: header("connection"),
      authenticate: header("www-authenticate")
    }
    return asked
  })

/** An error's body, `text`, as JSON without its request id, which differs from one answer to the next. */
const withoutRequestId = (text: string): string => {
  const body = JSON.parse(text)
  assert.isString(body.error?.requestId, text)
  delete body.error.requestId
  return JSON.stringify(body)
}

/** `effect` with an Engine that starts no browser listening as `options` say. */
const servedWith = <A, E>(
  options: Server.ServerOptions,
  effect: Effect.Effect<A, E, HttpServer.HttpServer>
) =>
  effect.pipe(
    Effect.provide(
      Server.layer(options).pipe(
        Layer.provide(idleEngine),
        Layer.provideMerge(NodeServices.layer)
      )
    ),
    Effect.scoped
  )

describe("EngineProof", () => {
  it("proves the key for the challenge and the process it was made for, and for no other", () => {
    const right = Redacted.make(key)
    const challenge = EngineProof.newChallenge()
    const digest = EngineProof.proofDigest(right, challenge, 4242, instance)
    assert.match(digest, /^[A-Za-z0-9_-]{43}$/u)
    assert.isTrue(EngineProof.proves(right, challenge, 4242, instance, digest))
    assert.isFalse(EngineProof.proves(makeEngineKey(), challenge, 4242, instance, digest), "another key")
    assert.isFalse(EngineProof.proves(right, challenge, 4243, instance, digest), "another process")
    assert.isFalse(EngineProof.proves(right, challenge, 4242, EngineProof.newInstance(), digest), "another instance")
    assert.isFalse(EngineProof.proves(right, EngineProof.newChallenge(), 4242, instance, digest), "another challenge")
    assert.isFalse(EngineProof.proves(right, challenge, 4242, instance, digest.slice(1)), "a digest cut short")
    assert.notStrictEqual(EngineProof.newChallenge(), challenge)
  })

  it("takes a stop made with the key for its process and instance alone", () => {
    const right = Redacted.make(key)
    const challenge = EngineProof.newChallenge()
    const digest = EngineProof.stopDigest(right, challenge, 4242, instance)
    assert.isTrue(EngineProof.asksStop(right, challenge, 4242, instance, digest))
    assert.isFalse(EngineProof.asksStop(makeEngineKey(), challenge, 4242, instance, digest), "another key")
    assert.isFalse(EngineProof.asksStop(right, challenge, 4243, instance, digest), "another process")
    assert.isFalse(EngineProof.asksStop(right, challenge, 4242, EngineProof.newInstance(), digest), "another instance")
    assert.isFalse(EngineProof.asksStop(right, challenge, 4242, "", digest), "no instance")
    // Its own label: a proof of the same challenge and process does not stop it.
    assert.isFalse(
      EngineProof.asksStop(right, challenge, 4242, instance, EngineProof.proofDigest(right, challenge, 4242, instance))
    )
  })
})

describe("POST /v1/engine/proof and POST /v1/engine/stop", () => {
  // On the live clock, since it listens on a socket.
  it.live("gives the proof with no key on loopback, for this process, and not health or the proof's path by GET", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      const challenge = EngineProof.newChallenge()
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey), instance },
        Effect.all({
          proof: ask("POST", "/v1/engine/proof", { body: { challenge } }),
          health: ask("GET", "/v1/health"),
          // The proof is a POST: its path by GET is no route served without a key, and needs one.
          proofByGet: ask("GET", "/v1/engine/proof"),
          shortChallenge: ask("POST", "/v1/engine/proof", { body: { challenge: challenge.slice(1) } })
        })
      )
      assert.strictEqual(answers.proof.status, 200, answers.proof.text)
      const { data } = decodeProof(answers.proof.text)
      assert.deepStrictEqual(Object.keys(data), ["digest"])
      assert.isTrue(EngineProof.proves(Redacted.make(key), challenge, process.pid, instance, data.digest))
      assert.isFalse(EngineProof.proves(Redacted.make(serverKey), challenge, process.pid, instance, data.digest))
      // A route that takes the key names Bearer, its own scheme, the proof's path by GET among them.
      assert.strictEqual(answers.health.status, 401)
      assert.strictEqual(answers.health.authenticate, bearerScheme)
      assert.strictEqual(answers.proofByGet.status, 401)
      assert.strictEqual(answers.proofByGet.authenticate, bearerScheme)
      assert.strictEqual(answers.shortChallenge.status, 400)
    }))

  it.live("stops the Engine for a request made with the key file's key for its process and a challenge it gave, once", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      const stopped = yield* Deferred.make<void>()
      let stops = 0
      const answers = yield* servedWith(
        {
          host: "127.0.0.1",
          port: 0,
          instance,
          key: Redacted.make(key),
          serverKey: Redacted.make(serverKey),
          stop: Effect.sync(() => {
            stops++
          }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined)), Effect.asVoid)
        },
        Effect.gen(function*() {
          // A request to stop made with `madeWith` for `pid` and `madeFor`, of a challenge the Engine just gave, or
          // of `challenge` when given.
          const made = (
            madeWith: Redacted.Redacted,
            pid: number,
            madeFor: string = instance,
            challenge?: string
          ) =>
            Effect.gen(function*() {
              const given = challenge ??
                decodeChallenge((yield* ask("POST", "/v1/engine/challenge")).text).data.challenge
              return { challenge: given, digest: EngineProof.stopDigest(madeWith, given, pid, madeFor) }
            })
          // The key file's key itself, as a bearer token: the stop takes a digest, never a key.
          const fileKey = yield* ask("POST", "/v1/engine/stop", { authorization: `Bearer ${key}` })
          const server = yield* ask("POST", "/v1/engine/stop", { authorization: `Bearer ${serverKey}` })
          const refused = {
            otherKey: yield* ask("POST", "/v1/engine/stop", { body: yield* made(makeEngineKey(), process.pid) }),
            // A server's key, which opens the keyed routes, makes no stop.
            serverKey: yield* ask("POST", "/v1/engine/stop", {
              body: yield* made(Redacted.make(serverKey), process.pid)
            }),
            otherPid: yield* ask("POST", "/v1/engine/stop", { body: yield* made(Redacted.make(key), process.pid + 1) }),
            // This Engine's key and process id, as another instance given its port and id would have.
            otherInstance: yield* ask("POST", "/v1/engine/stop", {
              body: yield* made(Redacted.make(key), process.pid, EngineProof.newInstance())
            }),
            // A challenge of the client's own, which the Engine never gave.
            ownChallenge: yield* ask("POST", "/v1/engine/stop", {
              body: yield* made(Redacted.make(key), process.pid, instance, EngineProof.newChallenge())
            })
          }
          const before = stops
          const body = yield* made(Redacted.make(key), process.pid)
          const taken = yield* ask("POST", "/v1/engine/stop", { body })
          // The stop runs once the answer is written, or its connection closed before it was.
          yield* Deferred.await(stopped).pipe(
            Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.die("the stop did not run") })
          )
          // The same request, sent again, as by whoever heard it: its challenge is taken.
          const replayed = yield* ask("POST", "/v1/engine/stop", { body })
          return { fileKey, server, refused: { ...refused, replayed }, before, made: taken }
        })
      )
      // A key as a bearer token, with no body, is no stop: the stop reads its body, and takes a digest, never a key.
      assert.strictEqual(answers.fileKey.status, 400)
      assert.strictEqual(answers.server.status, 400)
      // Every refusal answers the same, whatever was wrong: its status, its header, and its error but its request id.
      const errors = new Set<string>()
      for (const [name, answer] of Object.entries(answers.refused)) {
        assert.strictEqual(answer.status, 401, name)
        // A 401 with the challenge HTTP asks of one, naming the Engine's own scheme: the stop takes no bearer token.
        assert.strictEqual(answer.authenticate, engineLocalScheme, name)
        errors.add(withoutRequestId(answer.text))
      }
      assert.deepStrictEqual([...errors].map((error) => JSON.parse(error).error.message), [
        stopRefusedMessage
      ])
      assert.strictEqual(answers.before, 0, "no refused request stopped it")
      assert.strictEqual(answers.made.status, 200, answers.made.text)
      assert.deepStrictEqual(decodeStop(answers.made.text).data, { status: "stopping" })
      assert.strictEqual(stops, 1)
    }))

  it.live("gives the proof with no key when the key is off, and stops for a request made with the key file's key alone", () =>
    Effect.gen(function*() {
      const challenge = EngineProof.newChallenge()
      const stopped = yield* Deferred.make<void>()
      let stops = 0
      const answers = yield* servedWith(
        {
          host: "127.0.0.1",
          port: 0,
          instance,
          key: Redacted.make(key),
          authentication: "off",
          stop: Effect.sync(() => {
            stops++
          }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined)), Effect.asVoid)
        },
        Effect.gen(function*() {
          const proof = yield* ask("POST", "/v1/engine/proof", { body: { challenge } })
          const challengeOf = Effect.map(
            ask("POST", "/v1/engine/challenge"),
            (answer) => decodeChallenge(answer.text).data.challenge
          )
          const stopChallenge = yield* challengeOf
          const otherKey = yield* ask("POST", "/v1/engine/stop", {
            body: {
              challenge: stopChallenge,
              digest: EngineProof.stopDigest(makeEngineKey(), stopChallenge, process.pid, instance)
            }
          })
          const before = stops
          const madeChallenge = yield* challengeOf
          const made = yield* ask("POST", "/v1/engine/stop", {
            body: {
              challenge: madeChallenge,
              digest: EngineProof.stopDigest(Redacted.make(key), madeChallenge, process.pid, instance)
            }
          })
          yield* Deferred.await(stopped).pipe(
            Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.die("the stop did not run") })
          )
          return { proof, otherKey, before, made }
        })
      )
      assert.strictEqual(answers.proof.status, 200)
      assert.isTrue(
        EngineProof.proves(
          Redacted.make(key),
          challenge,
          process.pid,
          instance,
          decodeProof(answers.proof.text).data.digest
        )
      )
      // With the key off, any process of the machine reaches the Engine, another user's included: one that does not
      // hold the key file's key stops nothing, and one that does, as xrio stop for an Engine run with
      // --no-authentication, does.
      assert.strictEqual(answers.otherKey.status, 401)
      assert.strictEqual(answers.before, 0)
      assert.strictEqual(answers.made.status, 200, answers.made.text)
      assert.strictEqual(stops, 1)
    }))

  it.live("reads the proof's request strictly and within its own bound, and its path as the router reads it", () =>
    Effect.gen(function*() {
      const challenge = EngineProof.newChallenge()
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), instance },
        Effect.all({
          // 43 characters, but the last one's two low bits are not 0: no 32 bytes are written so.
          notCanonical: ask("POST", "/v1/engine/proof", { body: { challenge: `${challenge.slice(0, 42)}B` } }),
          extraField: ask("POST", "/v1/engine/proof", { body: { challenge, pid: 1 } }),
          // The challenge's JSON, sent as another type: the Engine refuses a body whose Content-Type names another
          // type than JSON, and reads one that gives none as JSON.
          wrongType: ask("POST", "/v1/engine/proof", {
            text: JSON.stringify({ challenge }),
            contentType: "text/plain"
          }),
          // Sent as JSON, and not JSON.
          notJson: ask("POST", "/v1/engine/proof", {
            text: `{"challenge":"${challenge}"`,
            contentType: "application/json"
          }),
          // Far past the challenge's 43 characters and the 1,024 bytes read of the request.
          tooLong: ask("POST", "/v1/engine/proof", { body: { challenge, padding: "x".repeat(2_000) } }),
          // The router reads `%70` as `p`: so does the access check, and the request needs no key.
          escaped: ask("POST", "/v1/engine/%70roof", { body: { challenge } }),
          // The router takes `%2F` for part of its segment, and serves no such path: nor does the access check take
          // it for the proof's, so it needs a key as any other.
          joined: ask("POST", "/v1%2Fengine/proof", { body: { challenge } })
        })
      )
      for (const name of ["notCanonical", "extraField", "wrongType", "notJson", "tooLong"] as const) {
        assert.strictEqual(answers[name].status, 400, `${name}: ${answers[name].text}`)
        assert.include(answers[name].text, `"invalid_request"`, name)
      }
      assert.include(answers.tooLong.text, "1,024 bytes")
      assert.strictEqual(answers.escaped.status, 200, answers.escaped.text)
      const digest = decodeProof(answers.escaped.text).data.digest
      assert.isTrue(EngineProof.proves(Redacted.make(key), challenge, process.pid, instance, digest))
      assert.strictEqual(answers.joined.status, 401, answers.joined.text)
    }))

  it.live("stops for a request made with a challenge it gave, however many challenges and failing stops others send meanwhile", () =>
    Effect.gen(function*() {
      const stopped = yield* Deferred.make<void>()
      const answer = yield* servedWith(
        {
          host: "127.0.0.1",
          port: 0,
          instance,
          key: Redacted.make(key),
          stop: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid)
        },
        Effect.gen(function*() {
          const challengeOf = Effect.map(
            ask("POST", "/v1/engine/challenge"),
            (asked) => decodeChallenge(asked.text).data.challenge
          )
          const challenge = yield* challengeOf
          // Any process of the machine may ask for challenges without a key, as many as it likes, and send requests to
          // stop with them whose digest does not hold: none of them takes anything.
          for (let count = 0; count < 200; count++) {
            const other = yield* challengeOf
            const refused = yield* ask("POST", "/v1/engine/stop", {
              body: { challenge: other, digest: EngineProof.stopDigest(makeEngineKey(), other, process.pid, instance) }
            })
            assert.strictEqual(refused.status, 401)
          }
          const digest = EngineProof.stopDigest(Redacted.make(key), challenge, process.pid, instance)
          const taken = yield* ask("POST", "/v1/engine/stop", { body: { challenge, digest } })
          yield* Deferred.await(stopped).pipe(
            Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.die("the stop did not run") })
          )
          return taken
        })
      )
      assert.strictEqual(answer.status, 200, answer.text)
    }))

  it.live("leaves a challenge named by a stop whose digest does not hold to the stop that holds", () =>
    Effect.gen(function*() {
      const stopped = yield* Deferred.make<void>()
      const answers = yield* servedWith(
        {
          host: "127.0.0.1",
          port: 0,
          instance,
          key: Redacted.make(key),
          stop: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid)
        },
        Effect.gen(function*() {
          const challenge = decodeChallenge((yield* ask("POST", "/v1/engine/challenge")).text).data.challenge
          // Named first by a stop made with another key, which takes nothing, then by the stop that holds.
          const failing = yield* ask("POST", "/v1/engine/stop", {
            body: { challenge, digest: EngineProof.stopDigest(makeEngineKey(), challenge, process.pid, instance) }
          })
          const holding = yield* ask("POST", "/v1/engine/stop", {
            body: { challenge, digest: EngineProof.stopDigest(Redacted.make(key), challenge, process.pid, instance) }
          })
          yield* Deferred.await(stopped).pipe(
            Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.die("the stop did not run") })
          )
          return { failing, holding }
        })
      )
      assert.strictEqual(answers.failing.status, 401)
      assert.strictEqual(answers.holding.status, 200, answers.holding.text)
    }))

  // Off loopback only inside a container, on Docker's bridge network, as CI's runners are; skipped on any host.
  it.live.skipIf(!inContainer)(
    "serves the proof, a challenge and the stop to a connection from this machine alone, whatever key it carries",
    () =>
      Effect.gen(function*() {
        const address = ownAddress()
        assert.isDefined(address, "the container's own address")
        const serverKey = Redacted.value(makeEngineKey())
        const challenge = EngineProof.newChallenge()
        let stops = 0
        const answers = yield* servedWith(
          {
            host: "0.0.0.0",
            port: 0,
            instance,
            key: Redacted.make(key),
            serverKey: Redacted.make(serverKey),
            stop: Effect.sync(() => {
              stops++
            })
          },
          Effect.gen(function*() {
            const given = decodeChallenge((yield* ask("POST", "/v1/engine/challenge")).text).data.challenge
            const digest = EngineProof.stopDigest(Redacted.make(key), given, process.pid, instance)
            // Each route, from off loopback, with each credential: none, a token not in a key's form, a key of that
            // form that is neither key, the server's key and the key file's key, each with its target as a path and
            // in absolute form. The access check refuses every one with the route's own refusal, before the route
            // is looked up.
            const credentials = {
              none: undefined,
              malformed: "Bearer not-a-key",
              otherKey: `Bearer ${Redacted.value(makeEngineKey())}`,
              serverKey: `Bearer ${serverKey}`,
              fileKey: `Bearer ${key}`
            }
            const routes = {
              proof: { path: "/v1/engine/proof", body: { challenge } },
              challenge: { path: "/v1/engine/challenge", body: undefined },
              stop: { path: "/v1/engine/stop", body: { challenge: given, digest } }
            }
            const off: Array<{ readonly name: string; readonly route: string; readonly answer: Answer }> = []
            for (const [route, { body, path }] of Object.entries(routes)) {
              for (const [credential, authorization] of Object.entries(credentials)) {
                const sent = {
                  ...(authorization === undefined ? {} : { authorization }),
                  ...(body === undefined ? {} : { body })
                }
                off.push({
                  name: `${route} with ${credential}`,
                  route,
                  answer: yield* ask("POST", path, { at: address ?? "", ...sent })
                })
                off.push({
                  name: `${route} with ${credential}, in absolute form`,
                  route,
                  answer: yield* askAbsolute(address ?? "", path, sent)
                })
              }
            }
            return {
              off,
              healthWithNoKey: yield* ask("GET", "/v1/health", { at: address ?? "" }),
              onLoopback: yield* ask("POST", "/v1/engine/proof", { body: { challenge } })
            }
          })
        )
        // One answer for each route, whatever the request carries or lacks: the same status, the Engine's own
        // scheme, as on loopback, and the same body but its request id. No credential changes it.
        const bodies = new Map<string, Set<string>>()
        for (const { answer, name, route } of answers.off) {
          assert.strictEqual(answer.status, 401, `${name}: ${answer.text}`)
          assert.strictEqual(answer.authenticate, engineLocalScheme, name)
          const seen = bodies.get(route) ?? new Set<string>()
          bodies.set(route, seen.add(withoutRequestId(answer.text)))
        }
        assert.deepStrictEqual(
          Object.fromEntries(
            [...bodies].map(([route, seen]) => [route, [...seen].map((s) => JSON.parse(s).error.message)])
          ),
          {
            proof: ["The Engine gives its proof to a connection from this machine alone"],
            challenge: [stopRefusedMessage],
            stop: [stopRefusedMessage]
          }
        )
        assert.strictEqual(answers.healthWithNoKey.status, 401)
        assert.strictEqual(answers.healthWithNoKey.authenticate, bearerScheme)
        assert.strictEqual(stops, 0)
        assert.strictEqual(answers.onLoopback.status, 200)
      })
  )
})

describe("Finder.ask", () => {
  it.live("keeps the status of an answer whose body never comes, so that a refusal is not taken for no answer", () =>
    Effect.gen(function*() {
      const server = createServer((_, response) => {
        // The status and headers, and then nothing: the body never comes.
        response.writeHead(401, { "content-type": "application/json" })
        response.flushHeaders()
      })
      const port = yield* listen(server, new Set<Socket>())
      const answer = yield* Finder.ask(`http://127.0.0.1:${port}`, "/v1/engine/stop", { method: "POST", body: {} })
      assert.deepStrictEqual(answer, { status: 401 })
    }).pipe(Effect.scoped))
})
