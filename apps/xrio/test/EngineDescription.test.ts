// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ReleaseCheck } from "@xrio-dev/engine"
import { DateTime, Effect, Layer, Option, Redacted, Ref, Schema } from "effect"
import { HttpServer } from "effect/http"
import { type AutoUpdateInstall, EngineDescriptionResponse, type EngineSettings, makeEngineKey } from "xrio-contract"
import * as RestHandlers from "../src/RestHandlers.ts"
import * as Server from "../src/Server.ts"
import { idleEngine, idleEngineWith } from "./IdleEngine.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { key } from "./RestClient.ts"

/** Settings as `Settings.comparable` gives them, of a made-up Engine. */
const settings: EngineSettings = {
  form: 1,
  values: { maxAge: 5, releaseCheck: false, proxy: null, echoEndpoint: { digest: "D".repeat(43) } }
}

const decodeDescription = Schema.decodeUnknownSync(Schema.fromJsonString(EngineDescriptionResponse))

/** What the idle Engine says of itself to any request: the stand-in browser it runs, and no release check. */
const itself = {
  browser: { product: "HeadlessChrome/156.0.0.0", version: "156.0.0.0", xrioBrowser: false },
  releaseCheck: { state: "off" }
} as const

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

/**
 * `effect` with an Engine that starts no browser listening as `options` say,
 * with `settings`, with `releaseCheck` in place of its own release check's
 * status when given, and `engine` in place of the idle Engine when given.
 */
const servedWith = <A, E>(
  options: Server.ServerOptions,
  effect: Effect.Effect<A, E, HttpServer.HttpServer>,
  { engine = idleEngine, releaseCheck }: {
    readonly releaseCheck?: Layer.Layer<ReleaseCheck.ReleaseCheckStatus>
    readonly engine?: typeof idleEngine
  } = {}
) =>
  effect.pipe(
    Effect.provide(
      Server.layer({ ...options, settings }).pipe(
        Layer.provide(releaseCheck === undefined ? engine : Layer.merge(engine, releaseCheck)),
        Layer.provideMerge(NodeServices.layer)
      )
    ),
    Effect.scoped
  )

describe("GET /v1/engine", () => {
  it("gives the browser's product and version only where its product is of the usual form", () => {
    const xrio = { browserProduct: "HeadlessChrome/156.0.8078.80", browserVersion: "156.0.8078.80", xrioBrowser: true }
    assert.deepStrictEqual(RestHandlers.describedBrowser(xrio), {
      product: "HeadlessChrome/156.0.8078.80",
      version: "156.0.8078.80",
      xrioBrowser: true
    })
    // A product a browser may report, a path or another version's form, is not given; whether it is Xrio Browser is.
    for (
      const product of ["CustomChrome//opt/browser/chrome", "Chrome/156.0", "Chrome/156.0.8078.80 (/opt)", "/156.0.0.0"]
    ) {
      const version = product.replace(/^[^/]*\//u, "")
      assert.deepStrictEqual(
        RestHandlers.describedBrowser({ browserProduct: product, browserVersion: version, xrioBrowser: false }),
        { xrioBrowser: false },
        product
      )
    }
  })

  // On the live clock, since it listens on a socket.
  it.live("gives the browser the Engine runs and what its release check has found, to a server's key too", () =>
    Effect.gen(function*() {
      const serverKey = Redacted.value(makeEngineKey())
      // A build the release list may name, past the four-digit major and five-digit parts of a Persona's version.
      const newer = {
        state: "newer",
        version: "156.0.8078.100000",
        warning: "A newer security build of Xrio Browser, 156.0.8078.100000, is available: this Engine runs 156.0.0.0"
      } as const
      const status = Layer.succeed(
        ReleaseCheck.ReleaseCheckStatus,
        ReleaseCheck.ReleaseCheckStatus.of({ current: Effect.succeed(newer) })
      )
      const answer = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey) },
        description("127.0.0.1", `Bearer ${serverKey}`),
        { releaseCheck: status }
      )
      assert.strictEqual(answer.status, 200)
      assert.deepStrictEqual(decodeDescription(answer.text).data, { browser: itself.browser, releaseCheck: newer })
    }))

  // On the live clock, since it listens on a socket.
  it.live("gives the last install autoUpdate made, as read for each request, and nothing where it has made none", () =>
    Effect.gen(function*() {
      const made = {
        version: "156.0.8078.95",
        build: "0123456789abcdef",
        installedAt: DateTime.makeUnsafe("2026-12-05T01:02:03.004Z")
      }
      const recorded = yield* Ref.make(Option.none<AutoUpdateInstall>())
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), lastAutoUpdate: Ref.get(recorded) },
        Effect.gen(function*() {
          const before = yield* description("127.0.0.1", `Bearer ${key}`)
          yield* Ref.set(recorded, Option.some(made))
          return [before, yield* description("127.0.0.1", `Bearer ${key}`)] as const
        })
      )
      const [before, after] = answers
      assert.notProperty(decodeDescription(before.text).data, "lastAutoUpdate")
      assert.deepStrictEqual(decodeDescription(after.text).data.lastAutoUpdate, made)
      assert.include(after.text, `"installedAt":"2026-12-05T01:02:03.004Z"`)
    }))

  // On the live clock, since it listens on a socket.
  it.live("gives a browser whose product is not of the usual form as whether it is Xrio Browser alone", () =>
    Effect.gen(function*() {
      const answer = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key) },
        description("127.0.0.1", `Bearer ${key}`),
        { engine: idleEngineWith({ browserProduct: "CustomChrome//opt/browser/chrome" }) }
      )
      assert.strictEqual(answer.status, 200, answer.text)
      assert.notInclude(answer.text, "/opt/browser")
      assert.deepStrictEqual(decodeDescription(answer.text).data.browser, { xrioBrowser: false })
    }))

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
      assert.deepStrictEqual(decodeDescription(answers.file.text).data, { ...itself, settings })
      assert.strictEqual(answers.server.status, 200)
      assert.deepStrictEqual(decodeDescription(answers.server.text).data, itself)
      assert.strictEqual(answers.none.status, 401)
    }))

  it.live("gives the lines the Engine warned of as it started where it gives the settings, and none where there were none", () =>
    Effect.gen(function*() {
      const startWarnings = ["Google's Widevine module in /cache/widevine/4.10.2830.0 is not loaded: it is a link"]
      const serverKey = Redacted.value(makeEngineKey())
      const options = { host: "127.0.0.1", port: 0, key: Redacted.make(key), serverKey: Redacted.make(serverKey) }
      const warned = yield* servedWith(
        { ...options, startWarnings },
        Effect.all({
          file: description("127.0.0.1", `Bearer ${key}`),
          server: description("127.0.0.1", `Bearer ${serverKey}`)
        })
      )
      assert.deepStrictEqual(decodeDescription(warned.file.text).data, { ...itself, settings, startWarnings })
      // A server's key is a client's on another machine: a line may name a path of this one.
      assert.deepStrictEqual(decodeDescription(warned.server.text).data, itself)
      const none = yield* servedWith({ ...options, startWarnings: [] }, description("127.0.0.1", `Bearer ${key}`))
      assert.deepStrictEqual(decodeDescription(none.text).data, { ...itself, settings })
    }))

  it.live("gives no settings to a request with no key when the key is off, and gives them with the key file's key", () =>
    Effect.gen(function*() {
      const answers = yield* servedWith(
        { host: "127.0.0.1", port: 0, key: Redacted.make(key), authentication: "off" },
        Effect.all({ none: description("127.0.0.1"), file: description("127.0.0.1", `Bearer ${key}`) })
      )
      assert.strictEqual(answers.none.status, 200)
      assert.deepStrictEqual(decodeDescription(answers.none.text).data, itself)
      assert.deepStrictEqual(decodeDescription(answers.file.text).data, { ...itself, settings })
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
        assert.deepStrictEqual(decodeDescription(answers.offLoopback.text).data, itself)
        assert.deepStrictEqual(decodeDescription(answers.onLoopback.text).data, { ...itself, settings })
      })
  )
})
