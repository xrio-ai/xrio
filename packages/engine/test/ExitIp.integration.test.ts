// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Content } from "@xrio-ai/content"
import { Browser, BrowserContext } from "@xrio-ai/driver"
import { Duration, Effect, Schema } from "effect"
import { CountryCode } from "xrio-contract"
import * as ExitIp from "../src/ExitIp.ts"
import * as Guard from "../src/Guard.ts"
import * as Relay from "../src/Relay.ts"
import { makeStalledSite, makeTextSite } from "./Servers.ts"
import { timeScale } from "./TimeScale.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// An IP echo endpoint on loopback: at its root, answering as the default one
// does; at /trace, in lines of key=value with a country.
const endpoint = makeTextSite({
  "/": {
    status: 200,
    type: "text/plain; charset=utf-8",
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    body: "ip=2606:4700:4700::1111\n"
  },
  "/trace": { status: 200, body: "h=127.0.0.1\nip=93.184.216.34\nloc=de\n" },
  "/private": { status: 200, body: "ip=192.168.1.20\n" },
  "/broken": { status: 500, body: "failed" }
})

/** A BrowserContext whose traffic takes a Direct route through the Relay, with `allow` opened in the Guard. */
const openContext = (allow: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const relay = yield* Relay.make().pipe(Effect.provide(Guard.layer({ allow })))
    const { proxyServer } = yield* relay.open({ _tag: "Direct" })
    const { connection } = yield* Browser.launch({
      executablePath: executablePath ?? "",
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "disable_non_proxied_udp",
      environment: Browser.environmentFrom(process.env)
    })
    return yield* BrowserContext.make(connection, { proxyServer })
  })

const reasonOf = (error: { readonly _tag: string }) => "reason" in error ? String(error.reason) : ""

layer(NodeServices.layer, { excludeTestServices: true })("ExitIp with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "learns the Exit IP from a page in the Session's own context, through its route",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* endpoint
        const browserContext = yield* openContext(["127.0.0.1"])
        assert.deepStrictEqual(yield* ExitIp.check(browserContext, { endpoint: origin }), {
          address: "2606:4700:4700::1111",
          country: undefined
        })
        assert.deepStrictEqual(yield* ExitIp.check(browserContext, { endpoint: `${origin}/trace` }), {
          address: "93.184.216.34",
          country: yield* Schema.decodeEffect(CountryCode)("DE")
        })
        for (const [path, reason] of [["/broken", "500"], ["/private", "not a public address"]] as const) {
          const error = yield* Effect.flip(ExitIp.check(browserContext, { endpoint: `${origin}${path}` }))
          assert.strictEqual(error._tag, "ExitIpUnknown", path)
          assert.include(reasonOf(error), reason, path)
        }
      }).pipe(Effect.provide(Content.layer))
  )

  it.effect.skipIf(executablePath === undefined)(
    "refuses an answer that did not finish loading, which can hold a cut-off address",
    () =>
      Effect.gen(function*() {
        // Enough text for Chrome to show the page, then an address cut off
        // mid-way: the endpoint meant 93.184.216.34.
        const { origin } = yield* makeStalledSite(`h=${"a".repeat(4096)}\nip=93.184.216.3`)
        const browserContext = yield* openContext(["127.0.0.1"])
        const error = yield* Effect.flip(
          ExitIp.check(browserContext, { endpoint: origin, maxWait: Duration.seconds(2 * timeScale) })
        )
        assert.strictEqual(error._tag, "ExitIpUnknown")
        assert.include(reasonOf(error), "did not finish loading")
      }).pipe(Effect.provide(Content.layer))
  )

  it.effect.skipIf(executablePath === undefined)(
    "passes on the failure when the endpoint cannot be reached, here refused by the Guard",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* endpoint
        const browserContext = yield* openContext([])
        const error = yield* Effect.flip(ExitIp.check(browserContext, { endpoint: `${origin}/trace` }))
        assert.strictEqual(error._tag, "NavigationError")
        // A refused plain-HTTP request is closed without an answer.
        assert.include(reasonOf(error), "ERR_EMPTY_RESPONSE")
      }).pipe(Effect.provide(Content.layer))
  )
})
