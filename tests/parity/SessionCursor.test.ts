// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { windowsSession } from "../persona/Sessions.ts"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"

// Drawing 10,000 translucent rectangles keeps SVG setup within an instrumented
// renderer's request timeout. Over 32 moves, the release control blocked for
// 0.47 to 0.50 seconds, well above the empty-size fallback.
const cursor = (dimensions: string) => {
  const rectangles = Array.from(
    { length: 10 },
    (_, index) => `<rect x="${index * 9}" y="${index * 7}" width="40" height="40" fill="red" opacity=".3"/>`
  ).join("")
  const groups = Array.from(
    { length: 3 },
    (_group, level) =>
      `<g id="g${level + 1}">${
        Array.from({ length: 10 }, (_, index) => `<use href="#g${level}" transform="rotate(${index * 7} 50 50)"/>`)
          .join("")
      }</g>`
  ).join("")
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" ${dimensions} viewBox="0 0 100 100"><defs><g id="g0">${rectangles}</g>${groups}</defs><use href="#g3"/></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}"), crosshair`
}

const serve = Effect.fn("SessionCursor.serve")(function*() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
<style>body{margin:0;display:flex}div{width:50vw;height:100vh}</style><body>
<div id="sized" style='cursor:${cursor("width=\"32\" height=\"32\"")}'></div>
<div id="unsized" style='cursor:${cursor("")}'></div><script>
window.start = () => {
  const channel = new MessageChannel(), targets = [];
  let last = performance.now(), blocked = 0;
  const onMove = event => targets.push(event.target.id);
  addEventListener('mousemove', onMove);
  channel.port1.onmessage = () => {
    const now = performance.now(), gap = now-last;
    // Ignore ordinary message-loop gaps; cursor drawing takes far longer.
    if(gap > 4) blocked += gap;
    last = now;
    channel.port2.postMessage(0);
  };
  channel.port2.postMessage(0);
  window.stop = () => {
    removeEventListener('mousemove', onMove);
    channel.port1.close();channel.port2.close();
    return {blocked,targets};
  };
};
</script>`)
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const Timing = Schema.Struct({ blocked: Schema.Finite, targets: Schema.Array(Schema.String) })
const movesPerSample = 32

const measure = Effect.fn("SessionCursor.measure")(function*(page: Page.Page, region: "sized" | "unsized") {
  const position = yield* page.send("Runtime.evaluate", {
    expression: `document.getElementById('${region}').getBoundingClientRect().x + innerWidth/4`,
    returnByValue: true
  })
  assert.isUndefined(position.exceptionDetails)
  const center = yield* Schema.decodeUnknownEffect(Schema.Finite)(position.result.value)
  const started = yield* page.send("Runtime.evaluate", { expression: "start()" })
  assert.isUndefined(started.exceptionDetails)
  for (let move = 0; move < movesPerSample; move++) {
    yield* page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: center + (move % 2) * 10, y: 100 })
  }
  const result = yield* page.send("Runtime.evaluate", { expression: "stop()", returnByValue: true })
  assert.isUndefined(result.exceptionDetails)
  const timing = yield* Schema.decodeUnknownEffect(Timing)(result.result.value)
  assert.deepEqual(timing.targets, Array.from({ length: movesPerSample }, () => region))
  return timing.blocked
})

layer(NodeServices.layer, { excludeTestServices: true })("Session cursors", (it) => {
  it.effect("Windows draws an unsized SVG cursor while Mac skips it", () =>
    Effect.gen(function*() {
      const url = yield* serve()
      const connection = yield* launch()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const version = product.replace(/^[^/]*\//, "")
      for (const name of ["windows", "macos"] as const) {
        const base = windowsSession(version)
        const session: BrowserContext.SessionSettings = {
          ...base,
          persona: {
            ...base.persona,
            id: `cursor-${name}`,
            operatingSystem: {
              name,
              platformVersion: name === "windows" ? "19.0.0" : "15.5.0",
              architecture: "x86",
              bitness: "64",
              wow64: false
            }
          }
        }
        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Page.open(yield* BrowserContext.make(connection, { session }))
          yield* Page.navigate(page, url, { maxWait: "10 seconds" })
          const sized: Array<number> = []
          const unsized: Array<number> = []
          for (let round = 0; round < 2; round++) {
            sized.push(yield* measure(page, "sized"))
            unsized.push(yield* measure(page, "unsized"))
          }
          const sizedBlocked = Math.min(...sized)
          const unsizedBlocked = Math.min(...unsized)
          const samples = `${sized.join(", ")} / ${unsized.join(", ")}`
          // The measured unsized/control ratio was 1.03 on Windows and zero
          // on Mac. Broad cutoffs tolerate machine speed and scheduling noise.
          assert.isAbove(sizedBlocked, 200, `sized SVG control: ${samples}`)
          if (name === "windows") {
            assert.isAbove(unsizedBlocked, sizedBlocked * 0.3, `Windows draws both: ${samples}`)
          } else {
            assert.isBelow(unsizedBlocked, sizedBlocked * 0.25, `Mac skips the unsized SVG: ${samples}`)
          }
        }))
      }
    }))
})
