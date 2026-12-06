// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { windowsSession } from "../persona/Sessions.ts"
import { browserEventBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

const Reading = Schema.Struct({
  pointers: Schema.Array(Schema.String),
  anyPointers: Schema.Array(Schema.String),
  hover: Schema.Boolean,
  anyHover: Schema.Boolean,
  anyHoverNone: Schema.Boolean,
  touchPoints: Schema.Int,
  background: Schema.String,
  transition: Schema.String,
  opacity: Schema.String
})

const serve = Effect.fn("SessionPreferences.serve")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
<style>
body { background: white; transition: transform 2s; opacity: .5; }
@media (prefers-color-scheme: dark) { body { background: black; } }
@media (prefers-reduced-motion: reduce) { body { transition-duration: 0s; } }
@media (prefers-reduced-transparency: reduce) { body { opacity: 1; } }
</style><body><script>
window.readPreferences = () => {
  const style = getComputedStyle(document.body);
  return {
    pointers: ["none", "coarse", "fine"].filter(value => matchMedia("(pointer: " + value + ")").matches),
    anyPointers: ["none", "coarse", "fine"].filter(value => matchMedia("(any-pointer: " + value + ")").matches),
    hover: matchMedia("(hover: hover)").matches,
    anyHover: matchMedia("(any-hover: hover)").matches,
    anyHoverNone: matchMedia("(any-hover: none)").matches,
    touchPoints: navigator.maxTouchPoints,
    background: style.backgroundColor, transition: style.transitionDuration, opacity: style.opacity
  };
};
</script>`)
  })
  const port = yield* listen(server)
  return `http://127.0.0.1:${port}/`
})

const read = Effect.fn("SessionPreferences.read")(function*(page: Page.Page) {
  const { result, exceptionDetails } = yield* page.send("Runtime.evaluate", {
    expression: "window.readPreferences()",
    returnByValue: true
  })
  assert.isUndefined(exceptionDetails)
  return yield* Schema.decodeUnknownEffect(Reading)(result.value)
})

layer(NodeServices.layer, { excludeTestServices: true })("Session preferences", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  it.effect("CSS uses Session defaults and restores them after explicit emulation", () =>
    Effect.gen(function*() {
      const url = yield* serve()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const session = windowsSession(product.replace(/^[^/]*\//, ""))
      const regular = yield* Page.open(yield* BrowserContext.make(connection))
      yield* Page.navigate(regular, url, { maxWait: browserEventBound })
      const host = yield* read(regular)
      const context = yield* BrowserContext.make(connection, {
        session: {
          ...session,
          persona: {
            ...session.persona,
            input: { pointer: "fine", hover: true, maxTouchPoints: 7 },
            preferences: { colorScheme: "dark", reducedMotion: true, reducedTransparency: true }
          }
        }
      })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, url, { maxWait: browserEventBound })
      const assigned = {
        pointers: ["fine"],
        anyPointers: ["coarse", "fine"],
        hover: true,
        anyHover: true,
        anyHoverNone: false,
        touchPoints: 7,
        background: "rgb(0, 0, 0)",
        transition: "0s",
        opacity: "1"
      }
      assert.deepEqual(yield* read(page), assigned)

      yield* page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
      yield* page.send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" })
      const touch = yield* read(page)
      assert.deepEqual(touch.pointers, ["coarse"])
      assert.deepEqual(touch.anyPointers, ["coarse"])
      assert.strictEqual(touch.touchPoints, 1)
      assert.isFalse(touch.hover)

      yield* page.send("Emulation.setEmitTouchEventsForMouse", { enabled: false })
      yield* page.send("Emulation.setTouchEmulationEnabled", { enabled: false })
      assert.deepEqual(yield* read(page), assigned)
      yield* page.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-reduced-motion", value: "no-preference" },
          { name: "prefers-reduced-transparency", value: "no-preference" }
        ]
      })
      const emulated = yield* read(page)
      assert.strictEqual(emulated.background, "rgb(255, 255, 255)")
      assert.strictEqual(emulated.transition, "2s")
      assert.strictEqual(emulated.opacity, "0.5")
      yield* page.send("Emulation.setEmulatedMedia", { features: [] })
      assert.deepEqual(yield* read(page), assigned)
      yield* Page.navigate(page, url, { maxWait: browserEventBound })
      assert.deepEqual(yield* read(page), assigned)
      assert.deepEqual(yield* read(regular), host)
    }))
})
