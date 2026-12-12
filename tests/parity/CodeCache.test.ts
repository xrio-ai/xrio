// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, type Page } from "@xrio-dev/driver"
import { Effect, Option, Schema, type Scope } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn } from "../SessionPage.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { attributeOf } from "./Report.ts"
import { hostedWindows } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { traceDuring } from "./Trace.ts"

// Distinct functions, each called once, so that V8 compiles every one; far
// above the size below which Chromium keeps no code for a script.
const script = [
  ...Array.from(
    { length: 400 },
    (_, index) =>
      `function f${index}(a) { let s = ${index}; for (let k = 0; k < 3; k++) s = (s * 31 + a + k) % 1000003; return s }`
  ),
  "var total = 0",
  "for (let index = 0; index < 400; index++) total += self['f' + index](index)"
].join("\n")

/**
 * Serves a page that runs the script, which the HTTP cache keeps: Chromium
 * keeps compiled code only for a script whose response it can serve again.
 */
const fixture = Effect.fn("CodeCache.fixture")(function*() {
  const server = createServer((request, response) => {
    if (request.url === "/script.js") {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" }).end(script)
    } else {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(`<!doctype html>
        <pre id="report"></pre><script src="/script.js"></script>
        <script>document.querySelector('#report').setAttribute('data-total', String(total))</script>`)
    }
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

/** Waits until the page has run the script. */
const ran = Effect.fn("CodeCache.ran")(function*(page: Page.Page) {
  yield* attributeOf(page, { attribute: "data-total" })
})

// The end of V8's compile of a script, which Blink records with the size of
// the compiled code it consumed, when it consumed any.
const Compile = Schema.Struct({
  name: Schema.Literal("v8.compile"),
  args: Schema.Struct({
    data: Schema.Struct({
      url: Schema.String,
      consumedCacheSize: Schema.optional(Schema.Number),
      cacheRejected: Schema.optional(Schema.Boolean)
    })
  })
})

/**
 * Loads the page `times` times, each in a tab of its own, closing it after
 * the script ran, and counts the loads whose compile of the script consumed
 * compiled code from the cache, as the browser's trace records them. Each
 * load must have one compile of the script in the trace.
 */
const consumedLoads = Effect.fn("CodeCache.consumedLoads")(function*<E, R>(
  connection: Connection.Connection,
  open: Effect.Effect<Page.Page, E, R | Scope.Scope>,
  times: number
) {
  const { events } = yield* traceDuring(
    connection,
    ["devtools.timeline"],
    Effect.forEach(Array.from({ length: times }), () => Effect.scoped(Effect.flatMap(open, ran)), { discard: true })
  )
  const compiles = events.flatMap((event) => {
    const compile = Schema.decodeUnknownOption(Compile)(event)
    return Option.isSome(compile) && compile.value.args.data.url.endsWith("/script.js") ? [compile.value.args.data] : []
  })
  assert.strictEqual(compiles.length, times, "one compile of the script per load")
  return compiles.filter((data) => (data.consumedCacheSize ?? 0) > 0 && data.cacheRejected !== true).length
})

// On a hosted Windows runner the trace held fewer compiles of the script than
// loads, 2 of 3 and 0 of 1, so the loads' cache use could not be counted.
layer(NodeServices.layer, { excludeTestServices: true })("Code cache", (it) => {
  it.effect.skipIf(hostedWindows)(
    "a Session keeps a script's compiled code for its next tabs, as a regular profile does",
    () =>
      Effect.gen(function*() {
        const url = yield* fixture()
        const connection = yield* launch()
        const regularConsumed = yield* consumedLoads(connection, openRegularPage(connection, url), 3)
        const session = yield* BrowserContext.make(connection)
        const sessionConsumed = yield* consumedLoads(connection, openPageIn(session, url), 3)
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
        // V8 stores compiled code after the second run and consumes it from the
        // third. Off the record, Chromium kept none, so a Session compiled the
        // script again in every tab, which a page can time.
        assert.isAbove(regularConsumed, 0, "the regular profile's control")
        assert.strictEqual(sessionConsumed, regularConsumed)
      })
  )

  it.effect.skipIf(hostedWindows)(
    "a Session's compiled code stays in it, and the regular profile's out of it",
    () =>
      Effect.gen(function*() {
        const url = yield* fixture()
        const connection = yield* launch()
        const first = yield* BrowserContext.make(connection)
        const second = yield* BrowserContext.make(connection)
        // Each BrowserContext's first load is a response of its own, whose time
        // matches no other BrowserContext's entry. A cache shared with another
        // would give that load the other's entry, which Blink discards because
        // the times differ, and the load stores its own entry in its place. So a
        // BrowserContext's later load consumes its own code only if no other one
        // loaded the script in between.
        const consumed = {
          regular: yield* consumedLoads(connection, openRegularPage(connection, url), 3),
          first: yield* consumedLoads(connection, openPageIn(first, url), 3),
          second: yield* consumedLoads(connection, openPageIn(second, url), 1),
          regularAgain: yield* consumedLoads(connection, openRegularPage(connection, url), 1),
          firstAgain: yield* consumedLoads(connection, openPageIn(first, url), 1)
        }
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
        assert.deepEqual(consumed, { regular: 1, first: 1, second: 0, regularAgain: 1, firstAgain: 1 })
      })
  )
})
