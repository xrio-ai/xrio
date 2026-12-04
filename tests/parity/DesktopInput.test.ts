// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { browserEventBound, launch } from "./Launch.ts"
import { serve } from "./Server.ts"

const Input = Schema.Struct({
  fine: Schema.Boolean,
  coarse: Schema.Boolean,
  none: Schema.Boolean,
  anyFine: Schema.Boolean,
  hover: Schema.Boolean,
  anyHover: Schema.Boolean,
  touchPoints: Schema.Number
})
const Report = Schema.Struct({
  page: Schema.Struct({ input: Input }),
  frame: Schema.Struct({ input: Input })
})

const probe = Effect.fn("DesktopInput.probe")(function*() {
  const site = yield* serve()
  const connection = yield* launch()
  const page = yield* Page.open(yield* BrowserContext.make(connection))
  yield* Page.navigate(page, site.url, { maxWait: browserEventBound })
  return { connection, page }
})

layer(NodeServices.layer, { excludeTestServices: true })("Desktop input", (it) => {
  it.effect("a headless desktop has a fine pointer and hover in every frame", () =>
    Effect.gen(function*() {
      const { connection, page } = yield* probe()
      const reading = yield* page.send("Runtime.evaluate", {
        expression: "window.report",
        awaitPromise: true,
        returnByValue: true
      })
      assert.isUndefined(reading.exceptionDetails)
      const report = yield* Schema.decodeUnknownEffect(Report)(reading.result.value)
      const { targetInfos } = yield* connection.send("Target.getTargets", {})
      assert.lengthOf(targetInfos.filter((target) => target.type === "iframe" && target.url.endsWith("/frame")), 1)
      for (const input of [report.page.input, report.frame.input]) {
        assert.deepEqual(input, {
          fine: true,
          coarse: false,
          none: false,
          anyFine: true,
          hover: true,
          anyHover: true,
          touchPoints: 0
        })
      }
      yield* page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 30, y: 30 })
      yield* page.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: 30,
        y: 30,
        button: "left",
        clickCount: 1
      })
      yield* page.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 30,
        y: 30,
        button: "left",
        clickCount: 1
      })
      const clicked = yield* page.send("Runtime.evaluate", { expression: "window.clicked", returnByValue: true })
      assert.strictEqual(clicked.result.value, true, "the reported pointer can dispatch a trusted click")
    }))

  it.effect("explicit touch emulation keeps its coarse pointer and touch capability", () =>
    Effect.gen(function*() {
      const { page } = yield* probe()
      yield* page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
      yield* page.send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" })
      const reading = yield* page.send("Runtime.evaluate", { expression: "window.input()", returnByValue: true })
      assert.isUndefined(reading.exceptionDetails)
      const input = yield* Schema.decodeUnknownEffect(Input)(reading.result.value)
      assert.isTrue(input.coarse)
      assert.isFalse(input.fine)
      assert.isFalse(input.hover)
      assert.strictEqual(input.touchPoints, 1)
    }))
})
