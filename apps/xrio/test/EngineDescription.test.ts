// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { EngineDescriptionResponse, type EngineSettings, makeEngineKey } from "@xrio/contract"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { key } from "./RestClient.ts"

/** Settings as `Settings.comparable` gives them, of a made-up Engine. */
const settings: EngineSettings = {
  form: 1,
  values: { maxAge: 5, releaseCheck: false, proxy: null, echoEndpoint: { digest: "D".repeat(43) } }
}

const decodeDescription = Schema.decodeUnknownSync(Schema.fromJsonString(EngineDescriptionResponse))

/** `GET /v1/engine` at `address` on the listener's port, with `authorization` when given. */
const description = (address: string, authorization?: string) =>
  Effect.gen(function*() {
    const server = yield* HttpServer.HttpServer
    const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
    return yield* Effect.promise(async () => {
      const response = await fetch(`http://${address}:${port}/v1/engine`, {
        headers: authorization === undefined ? {} : { authorization }
      })
      return { status: response.status, text: await response.text() }
    })
  })

/** `effect` with an Engine that starts no browser listening as `options` say, with `settings`. */
const servedWith = <A, E>(
  options: Server.ServerOptions,
  effect: Effect.Effect<A, E, HttpServer.HttpServer>
) =>
  effect.pipe(
    Effect.provide(
      Server.layer({ ...options, settings }).pipe(Layer.provide(idleEngine), Layer.provideMerge(NodeServices.layer))
    ),
    Effect.scoped
  )

describe("GET /v1/engine", () => {
  // On the live clock, since it listens on a socket.
  it.live("gives the settings to a request on loopback with the key file's key, and not with a server's key", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey) },
        Effect.all({
          file: description("127.0.0.1", `Bearer ${key}`),
          server: description("127.0.0.1", `Bearer ${serverKey}`),
          none: description("127.0.0.1")
        })
      )
      assert.strictEqual(answers.file.status, 200)
      assert.deepStrictEqual(decodeDescription(answers.file.text).data, { settings })
      assert.strictEqual(answers.server.status, 200)
      assert.deepStrictEqual(decodeDescription(answers.server.text).data, {})
      assert.strictEqual(answers.none.status, 401)
    }))

  it.live("gives no settings to a request with no key when the key is off, and gives them with the key file's key", () =>
    Effect.gen(function*() {
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), authentication: "off" },
        Effect.all({ none: description("127.0.0.1"), file: description("127.0.0.1", `Bearer ${key}`) })
      )
      assert.strictEqual(answers.none.status, 200)
      assert.deepStrictEqual(decodeDescription(answers.none.text).data, {})
      assert.deepStrictEqual(decodeDescription(answers.file.text).data, { settings })
    }))

  // Off loopback only inside a container, on Docker's bridge network, as CI's runners are; skipped on any host.
  it.live.skipIf(!inContainer)(
    "gives no settings to a request with the key file's key from an address off loopback",
    () =>
      Effect.gen(function*() {
        const address = ownAddress()
        assert.isDefined(address, "the container's own address")
        const serverKey = Redacted.value(makeEngineKey())
        const answers = yield* servedWith(
          { host: "0.0.0.0", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey) },
          Effect.all({
            offLoopback: description(address ?? "", `Bearer ${key}`),
            onLoopback: description("127.0.0.1", `Bearer ${key}`)
          })
        )
        assert.strictEqual(answers.offLoopback.status, 200)
        assert.deepStrictEqual(decodeDescription(answers.offLoopback.text).data, {})
        assert.deepStrictEqual(decodeDescription(answers.onLoopback.text).data, { settings })
      })
  )
})
