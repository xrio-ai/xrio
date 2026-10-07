// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { launch } from "./Launch.ts"
import { openRegularPage } from "./RegularPage.ts"
import { headerValue, serve } from "./Server.ts"

const Brand = Schema.Struct({ brand: Schema.String, version: Schema.String })
const Identity = Schema.Struct({
  userAgent: Schema.String,
  appVersion: Schema.String,
  appName: Schema.String,
  appCodeName: Schema.String,
  product: Schema.String,
  userAgentData: Schema.NullOr(Schema.Struct({
    brands: Schema.Array(Brand),
    uaFullVersion: Schema.String,
    fullVersionList: Schema.Array(Brand)
  }))
})
const Report = Schema.Struct({ page: Identity, frame: Identity, worker: Identity })

const probe = Effect.fn("BrowserIdentity.probe")(function*(
  regularProfile: boolean,
  extraSwitches: ReadonlyArray<string> = []
) {
  const site = yield* serve()
  const connection = yield* launch(extraSwitches)
  const page = regularProfile
    ? yield* openRegularPage(connection, site.url)
    : yield* Page.open(yield* BrowserContext.make(connection)).pipe(
      Effect.flatMap((openedPage) =>
        Page.navigate(openedPage, site.url, { maxWait: "10 seconds", until: "load" }).pipe(
          Effect.map((navigation) => ({ ...openedPage, navigation }))
        )
      )
    )
  assert.strictEqual(page.navigation.response?.status, 200, "the identity probe page")
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.report",
    awaitPromise: true,
    returnByValue: true
  }, { timeout: Duration.seconds(10) })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  const report = yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
  const { targetInfos } = yield* connection.send("Target.getTargets", {})
  assert.lengthOf(
    targetInfos.filter((target) => target.type === "iframe" && target.url === `http://localhost:${site.port}/frame`),
    1,
    "the cross-site frame has its own renderer target"
  )
  const hintHeaders = [
    { where: "page", key: `127.0.0.1:${site.port}/hints?page` },
    { where: "frame", key: `localhost:${site.port}/hints?frame` },
    { where: "worker", key: `127.0.0.1:${site.port}/hints?worker` }
  ].map(({ where, key }) => {
    const received = site.headers.get(key)
    assert.isDefined(received, `the server received ${key}`)
    return { where, rawHeaders: received }
  })
  yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout("10 seconds")), 0, "clean browser exit")
  return { report, hintHeaders }
})

const assertUnmarked = (value: string, where: string): void => {
  assert.notMatch(value, /xrio/i, where)
  assert.notMatch(value, /\b[a-f0-9]{7,40}\b|@\{#\d+\}/i, `${where}: no source revision`)
}

// No patch changes branding today; guard the executable against one that does.
// Cover the Engine's Sessions and standalone pages in the default profile.
// These numeric version fields must remain upstream release versions.
layer(NodeServices.layer, { excludeTestServices: true })("Browser identity", (it) => {
  for (const regularProfile of [false, true]) {
    it.effect(`browser identity has no project marker in ${regularProfile ? "the regular profile" : "a Session"}`, () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const version = (yield* fileSystem.readFileString(
          fileURLToPath(new URL("../../browser/chromium_version.txt", import.meta.url))
        )).trim()
        const majorVersion = version.split(".")[0]
        const { report, hintHeaders } = yield* probe(regularProfile)
        for (const [where, identity] of Object.entries(report)) {
          for (const key of ["userAgent", "appVersion", "appName", "appCodeName", "product"] as const) {
            assertUnmarked(identity[key], `${where}.${key}`)
          }
          assert.include(identity.userAgent, `Chrome/${majorVersion}.0.0.0`)
          assert.isNotNull(identity.userAgentData, `${where}: high-entropy identity is present`)
          const data = identity.userAgentData
          assert.strictEqual(data.uaFullVersion, version, `${where}: full numeric version`)
          for (const brand of [...data.brands, ...data.fullVersionList]) {
            assertUnmarked(brand.brand, `${where}: brand`)
            assertUnmarked(brand.version, `${where}: brand version`)
          }
          const browserBrands = data.fullVersionList.filter((brand) =>
            brand.brand === "Chromium" || brand.brand === "Google Chrome"
          )
          assert.isNotEmpty(browserBrands, `${where}: an actual browser brand is present`)
          for (const brand of browserBrands) assert.strictEqual(brand.version, version, `${where}: brand version`)
        }
        for (const { where, rawHeaders } of hintHeaders) {
          for (const value of rawHeaders) assertUnmarked(value, `${where}: server-observed request headers`)
          const fullVersion = headerValue(rawHeaders, "sec-ch-ua-full-version")
          const fullVersionList = headerValue(rawHeaders, "sec-ch-ua-full-version-list")
          assert.include(headerValue(rawHeaders, "user-agent") ?? "", `Chrome/${majorVersion}.0.0.0`)
          // WorkerFetchContext currently sends a UA without UA client hints.
          // Require page and frame hints, and validate worker hints if added later:
          // https://chromium.googlesource.com/chromium/src/+/refs/tags/154.0.8037.97/third_party/blink/renderer/core/loader/worker_fetch_context.cc
          if (where !== "worker" || fullVersion !== undefined) {
            assert.strictEqual(fullVersion, `"${version}"`, `${where}: full-version header`)
          }
          if (where !== "worker" || fullVersionList !== undefined) {
            assert.match(
              fullVersionList ?? "",
              new RegExp(`"(?:Chromium|Google Chrome)";v="${version.replaceAll(".", "\\.")}"`),
              `${where}: the browser brand has the full numeric version`
            )
          }
        }
      }))
  }

  // One real override checks UA propagation; revision detection needs no launch.
  // The switch does not inject brands or client hints, required above.
  it.effect("the identity check rejects a custom User-Agent containing the project name", () =>
    Effect.gen(function*() {
      const marker = "Xrio-identity-control"
      const { report, hintHeaders } = yield* probe(false, [`--user-agent=${marker}`])
      for (const [where, identity] of Object.entries(report)) {
        assert.strictEqual(identity.userAgent, marker, where)
        assert.throws(() => assertUnmarked(identity.userAgent, where))
      }
      for (const { rawHeaders } of hintHeaders) {
        assert.strictEqual(headerValue(rawHeaders, "user-agent"), marker, "the browser sent the custom UA")
      }
      for (
        const revision of [
          "revision/0123456789abcdef0123456789abcdef01234567",
          "revision/abc1234",
          "revision/@{#123456}"
        ]
      ) assert.throws(() => assertUnmarked(revision, "revision control"))
    }))
})
