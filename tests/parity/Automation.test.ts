// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { launch } from "./Launch.ts"
import { headerValue, serve } from "./Server.ts"

const Reading = Schema.Struct({ webdriver: Schema.Boolean, userAgent: Schema.String })

/** What the probe page's `window.report` resolves to (see Server.ts). */
const Report = Schema.Struct({
  page: Reading,
  frame: Reading,
  worker: Schema.Struct({ userAgent: Schema.String })
})

/**
 * Opens the probe site in a fresh BrowserContext, as a Session would, and
 * reads its report. The frame must run in a renderer process of its own,
 * which starts with its own copy of the browser's switches.
 */
const probe = Effect.fn("probe")(function*(extraSwitches: ReadonlyArray<string> = []) {
  const site = yield* serve()
  const connection = yield* launch(extraSwitches)
  const page = yield* Page.open(yield* BrowserContext.make(connection))
  const navigation = yield* Page.navigate(page, site.url, { maxWait: "30 seconds" })
  assert.strictEqual(navigation.response?.status, 200, "the probe page")

  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.report",
    awaitPromise: true,
    returnByValue: true
  })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  const report = yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)

  const { targetInfos } = yield* connection.send("Target.getTargets", {})
  const frameTargets = targetInfos.filter((target) => target.type === "iframe" && target.url.endsWith("/frame"))
  assert.lengthOf(frameTargets, 1, "the frame runs in a renderer process of its own")

  return { report, headers: site.headers, port: site.port }
})

layer(NodeServices.layer, { excludeTestServices: true })("Automation", (it) => {
  // Patch "Set navigator.webdriver only on --enable-automation".
  it.effect("navigator.webdriver is false in every frame of a browser controlled over the pipe", () =>
    Effect.gen(function*() {
      const { report } = yield* probe()
      assert.isFalse(report.page.webdriver)
      assert.isFalse(report.frame.webdriver)
    }))

  // Patch "Set navigator.webdriver only on --enable-automation".
  it.effect("navigator.webdriver stays false with an ephemeral debugging port", () =>
    Effect.gen(function*() {
      const { report } = yield* probe(["--remote-debugging-port=0"])
      assert.isFalse(report.page.webdriver)
      assert.isFalse(report.frame.webdriver)
    }))

  // Patch "Set navigator.webdriver only on --enable-automation". Also shows
  // that the probe reads true where a browser reports it, in both frames.
  it.effect("navigator.webdriver is true when automation is asked for with --enable-automation", () =>
    Effect.gen(function*() {
      const { report } = yield* probe(["--enable-automation"])
      assert.isTrue(report.page.webdriver)
      assert.isTrue(report.frame.webdriver)
    }))

  // Patch "Leave Headless out of the User-Agent".
  it.effect("the User-Agent of a headless browser does not say Headless", () =>
    Effect.gen(function*() {
      const { report, headers, port } = yield* probe()
      for (const key of [`127.0.0.1:${port}/`, `localhost:${port}/frame`, `127.0.0.1:${port}/worker.js`]) {
        assert.isTrue(headers.has(key), key)
      }
      const seen = new Map([
        ["navigator.userAgent in the page", report.page.userAgent],
        ["navigator.userAgent in the frame", report.frame.userAgent],
        ["navigator.userAgent in the worker", report.worker.userAgent],
        ...[...headers].map(([key, raw]) =>
          [`the User-Agent header of ${key}`, headerValue(raw, "user-agent")] as const
        )
      ])
      for (const [where, userAgent] of seen) {
        assert.isDefined(userAgent, where)
        assert.notMatch(userAgent, /Headless/, where)
        assert.match(userAgent, / Chrome\/\d+\.0\.0\.0 /, where)
      }
    }))
})
