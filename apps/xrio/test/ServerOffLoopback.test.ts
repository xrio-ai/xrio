// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { engineKeyForm, ErrorBody, makeEngineKey } from "@xrio/contract"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpServer } from "effect/http"
import * as Server from "../src/Server.ts"
import { idleEngine } from "./IdleEngine.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { key } from "./RestClient.ts"

const decodeError = Schema.decodeUnknownSync(ErrorBody)

describe("Server.layer off loopback, inside a container", () => {
  // On the live clock, since it listens on a socket.
  it.live.skipIf(!inContainer)(
    "listens on every address with a server's key, and takes that key and the key file's, and no other",
    () =>
      Effect.gen(function*() {
        const serverKey = Redacted.value(makeEngineKey())
        const answers = yield* Effect.gen(function*() {
          const server = yield* HttpServer.HttpServer
          // Every address of the container's, as `0.0.0.0` names them.
          assert.strictEqual(server.address._tag, "InetAddressV4")
          const port = server.address._tag === "UnixPathAddress" ? 0 : server.address.port
          const address = ownAddress()
          assert.isDefined(address, "the container's own address")
          const send = (authorization?: string) =>
            Effect.promise(async () => {
              const response = await fetch(`http://${address}:${port}/v1/health`, {
                headers: authorization === undefined ? {} : { authorization }
              })
              return { status: response.status, text: await response.text() }
            })
          return {
            none: yield* send(),
            server: yield* send(`Bearer ${serverKey}`),
            file: yield* send(`Bearer ${key}`),
            other: yield* send(`Bearer ${Redacted.value(makeEngineKey())}`),
            outside: yield* send("Bearer short")
          }
        }).pipe(
          Effect.provide(
            Server.layer({ host: "0.0.0.0", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey) })
              .pipe(Layer.provide(idleEngine), Layer.provideMerge(NodeServices.layer))
          ),
          Effect.scoped
        )
        assert.strictEqual(answers.none.status, 401)
        assert.strictEqual(answers.server.status, 200)
        assert.strictEqual(answers.file.status, 200)
        assert.strictEqual(answers.other.status, 401)
        assert.strictEqual(
          decodeError(JSON.parse(answers.other.text)).error.message,
          "The key is neither the server's key this Engine was given nor the key in its key file"
        )
        assert.strictEqual(answers.outside.status, 401)
        assert.include(decodeError(JSON.parse(answers.outside.text)).error.message, engineKeyForm)
        // No answer holds either key.
        for (const answer of Object.values(answers)) {
          assert.notInclude(answer.text, serverKey)
          assert.notInclude(answer.text, key)
        }
      })
  )
})
