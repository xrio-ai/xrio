// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Clock, Effect, FileSystem, Schema } from "effect"
import { createServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { openRegularPage } from "../RegularPage.ts"
import { openPageIn } from "../SessionPage.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { NetLog, preconnectsPendingAt, resolvers } from "./NetLog.ts"
import { hostedWindows } from "./Scheduling.ts"
import { listen } from "./Server.ts"

/** What an origin serves at a path, HTML unless `type` says otherwise, at once or after `heldFor` milliseconds. */
interface Served {
  readonly body: string
  readonly type?: string
  readonly heldFor?: number
}

/**
 * A local origin that counts every connection opened to it, whether or not
 * it carries a request, and serves the page `serve` gives for each path,
 * calling `answering` with the path and the count just before it answers.
 * While a page is held, its navigation's connection is busy, so a preconnect
 * to its origin needs a connection of its own. Connections close after each
 * response, so a later preconnect never finds one idle.
 */
const origin = Effect.fn("SessionPreconnect.origin")(function*(
  serve: (path: string) => Served | undefined,
  answering: (path: string, connections: number) => void = () => {}
) {
  let connections = 0
  const server = createServer((request, response) => {
    const path = request.url ?? "/"
    const page = serve(path)
    const answer = () => {
      answering(path, connections)
      if (page === undefined) response.writeHead(404, { connection: "close" }).end()
      else {
        response.writeHead(200, {
          "content-type": page.type ?? "text/html",
          "cache-control": "no-store",
          connection: "close"
        }).end(page.body)
      }
    }
    if (page?.heldFor === undefined) answer()
    else setTimeout(answer, page.heldFor).unref()
  })
  server.on("connection", () => {
    connections += 1
  })
  const port = yield* listen(server)
  return { url: `http://127.0.0.1:${port}`, port, connections: () => connections }
})

/**
 * A server that accepts connections, counts them and never answers, so that
 * a browser's TLS handshake with it stays open: the connections a navigation
 * and a preconnect to it make are still being set up.
 */
const silent = Effect.fn("SessionPreconnect.silent")(function*() {
  let connections = 0
  const server = createTcpServer((socket) => {
    connections += 1
    socket.on("error", () => socket.destroy())
  })
  return { url: `https://127.0.0.1:${yield* listen(server)}/`, connections: () => connections }
})

/** How far the NetLog's clock and this process's may be apart, in milliseconds. */
const clockTolerance = 50

/** How long a held page waits: far longer than a preconnect takes to start on loopback. */
const held = 1000

/**
 * Waits until `count` reaches `expected` or five seconds pass, then a little
 * longer for any connection beyond it, and returns the count.
 */
const settled = Effect.fn("SessionPreconnect.settled")(function*(count: () => number, expected: number) {
  for (let waited = 0; count() < expected && waited < 5000; waited += 20) yield* Effect.sleep("20 millis")
  yield* Effect.sleep("300 millis")
  return count()
})

/**
 * Opens `url` in a page of `context`, a Session's BrowserContext, or of the
 * regular profile without one, which closes with the scope. A page's hint
 * reaches the browser after it loads, and is dropped once its frame is gone,
 * so a page waits open for what its hints do.
 */
const open = (connection: Connection.Connection, context: BrowserContext.BrowserContext | undefined, url: string) =>
  context === undefined ? openRegularPage(connection, url) : openPageIn(context, url)

/** Loads `url` as `open` does, and closes the page. */
const load = Effect.fn("SessionPreconnect.load")(function*(
  connection: Connection.Connection,
  context: BrowserContext.BrowserContext | undefined,
  url: string
) {
  yield* open(connection, context, url)
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true })("Session preconnect", (it) => {
  // On a hosted Windows runner the regular profile counted 4 connections
  // where 2 were expected, the Session's 2 as expected.
  it.effect.skipIf(hostedWindows)(
    "a Session preconnects to the origin it navigates to, as a regular profile does",
    () =>
      Effect.gen(function*() {
        const connection = yield* launch()
        const page = { body: "<!doctype html><title>Held</title>", heldFor: held }
        const counts = new Map<string, number>()
        const regularOrigin = yield* origin(() => page, (_, connections) => counts.set("regular", connections))
        const sessionOrigin = yield* origin(() => page, (_, connections) => counts.set("session", connections))
        yield* load(connection, undefined, `${regularOrigin.url}/`)
        yield* load(connection, yield* BrowserContext.make(connection), `${sessionOrigin.url}/`)
        // The navigation's connection, and one more from the loading
        // predictor's preconnect for two, while the first is busy.
        assert.deepEqual(Object.fromEntries(counts), { regular: 2, session: 2 })
      })
  )

  it.effect("a Session opens the connection its page asks for with link rel=preconnect, as a regular profile does", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const regularOrigin = yield* origin(() => undefined)
      const sessionOrigin = yield* origin(() => undefined)
      const hinting = yield* origin((path) => ({
        body: `<!doctype html><link rel="preconnect" href="${
          path === "/regular" ? regularOrigin.url : sessionOrigin.url
        }">`
      }))
      // The connections to the hinted origin, while the page stays open.
      const hinted = Effect.fn("SessionPreconnect.hinted")(function*(
        context: BrowserContext.BrowserContext | undefined,
        path: string,
        target: { readonly connections: () => number }
      ) {
        yield* open(connection, context, `${hinting.url}${path}`)
        return yield* settled(target.connections, 1)
      }, Effect.scoped)
      assert.deepEqual(
        {
          regular: yield* hinted(undefined, "/regular", regularOrigin),
          session: yield* hinted(yield* BrowserContext.make(connection), "/session", sessionOrigin)
        },
        { regular: 1, session: 1 }
      )
    }))

  // On a hosted Windows runner the Session's preconnects to its learned
  // origin counted [0, 0, 0] where [0, 0, 1] was expected: fewer of its own,
  // none of another profile's.
  it.effect.skipIf(hostedWindows)(
    "a Session preconnects to the origins it learned a page uses, and only it does, as a regular profile does",
    () =>
      Effect.gen(function*() {
        const used = yield* origin(() => ({ body: "", type: "text/css" }))
        const page = `<!doctype html><link rel="stylesheet" href="http://used.test/style.css">`
        // Connections to the origin the page uses when the held page is
        // answered, before the page could ask for anything there.
        let whenAnswered = 0
        const learning = yield* origin(
          (path) =>
            path === "/held"
              ? { body: page, heldFor: held }
              : path === "/start"
              ? { body: "<!doctype html>", heldFor: held }
              : undefined,
          (path) => {
            if (path === "/held") whenAnswered = used.connections()
          }
        )
        // The predictor learns nothing from a URL with a port, so the origins
        // are names that resolve to the fixtures'.
        const connection = yield* launch([
          `--host-resolver-rules=MAP learning.test 127.0.0.1:${learning.port}, MAP used.test 127.0.0.1:${used.port}`
        ])
        // The connections a BrowserContext's predictor opened to the origin
        // the page uses, on each of `loads` loads of the held page.
        const predicted = Effect.fn("SessionPreconnect.predicted")(function*(
          context: BrowserContext.BrowserContext | undefined,
          loads: number
        ) {
          const connections: Array<number> = []
          for (let n = 0; n < loads; n += 1) {
            const before = used.connections()
            yield* load(connection, context, "http://learning.test/held")
            connections.push(whenAnswered - before)
          }
          return connections
        })
        // A predictor starts with the first load it sees, learns from the
        // second and predicts from the third.
        const session = yield* predicted(yield* BrowserContext.make(connection), 3)
        // Another Session's predictor. The first load of a page whose URL has a
        // port starts it without teaching it anything, and the second gives it
        // the time the first Session's had to finish starting. Had it read the
        // first Session's learning, it would then predict on its next load.
        const other = yield* BrowserContext.make(connection)
        yield* load(connection, other, `${learning.url}/start`)
        yield* load(connection, other, `${learning.url}/start`)
        const otherSession = yield* predicted(other, 1)
        // The regular profile's: had it read the Session's learning, it would
        // predict from its second load, not its third.
        const regular = yield* predicted(undefined, 3)
        assert.deepEqual({ session, otherSession, regular }, {
          session: [0, 0, 1],
          otherSession: [0],
          regular: [0, 0, 1]
        })
      })
  )

  it.effect("a Session resolves no hinted name on the machine when its proxy lookup fails", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-session-preconnect-" })
      // The profile's proxy, which a Session without one of its own takes,
      // comes from a PAC script that fails for the hinted names; a mandatory
      // one reports the failure instead of falling back to DIRECT.
      const pac = yield* origin(() => ({
        type: "application/x-ns-proxy-autoconfig",
        body: "function FindProxyForURL(url, host) {" +
          " if (host.endsWith('.hinted.test')) throw new Error('no proxy'); return 'DIRECT'; }"
      }))
      yield* fileSystem.makeDirectory(`${directory}/Default`, { recursive: true })
      yield* fileSystem.writeFileString(
        `${directory}/Default/Preferences`,
        JSON.stringify({ proxy: { mode: "pac_script", pac_url: `${pac.url}/proxy.pac`, pac_mandatory: true } })
      )
      const hinting = yield* origin((path) => {
        const name = `${path.slice(1)}.hinted.test`
        return {
          body:
            `<!doctype html><link rel="preconnect" href="https://${name}/"><link rel="dns-prefetch" href="//${name}">`
        }
      })
      const logPath = `${directory}/netlog.json`
      // Each hinted name resolves to an address of its own, which the resolver
      // logs. Chromium takes `--no-proxy-server` over the profile's proxy, so
      // the profile's proxy file needs the driver's switch left out.
      const connection = yield* launch(
        [
          `--log-net-log=${logPath}`,
          "--host-resolver-rules=MAP session.hinted.test 127.0.0.3, MAP regular.hinted.test 127.0.0.4"
        ],
        directory,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ["--no-proxy-server"]
      )
      yield* Effect.scoped(Effect.gen(function*() {
        yield* open(connection, yield* BrowserContext.make(connection), `${hinting.url}/session`)
        yield* open(connection, undefined, `${hinting.url}/regular`)
        // Time for the hints' lookups, which fail at once, with both pages open.
        yield* Effect.sleep("2 seconds")
      }))
      yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      const log = yield* Schema.decodeEffect(NetLog)(yield* fileSystem.readFileString(logPath))
      // A page's hinted name is resolved once for each hint: for the
      // preconnect hint's https URL, and for the page's scheme for the
      // dns-prefetch hint. The regular profile keeps Chromium's fallback and
      // resolves its name for both hints, which shows the log would hold the
      // Session's.
      const resolved = Effect.fn("SessionPreconnect.resolved")(function*(address: string) {
        return {
          preconnect: (yield* resolvers(log, `https://${address}`)).length,
          dnsPrefetch: (yield* resolvers(log, `http://${address}`)).length
        }
      })
      const regular = yield* resolved("127.0.0.4")
      assert.deepEqual(
        {
          session: yield* resolved("127.0.0.3"),
          regular: { preconnect: regular.preconnect > 0, dnsPrefetch: regular.dnsPrefetch > 0 }
        },
        { session: { preconnect: 0, dnsPrefetch: 0 }, regular: { preconnect: true, dnsPrefetch: true } }
      )
    }))

  // On a hosted Windows runner no socket of a preconnect to the page's origin
  // was in its handshake when the Session's disposal began.
  it.effect.skipIf(hostedWindows)(
    "a Session ends cleanly while its predictor's preconnect is still being set up",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const logPath = `${yield* fileSystem.makeTempDirectoryScoped()}/netlog.json`
        const connection = yield* launch([`--log-net-log=${logPath}`])
        // The server completes no handshake and stays open until the browser has
        // closed, so a handshake with it ends only when the browser gives it up.
        const never = yield* silent()
        const disposalBegan = yield* Effect.scoped(Effect.gen(function*() {
          const session = yield* BrowserContext.make(connection)
          const page = yield* Page.open(session)
          yield* Effect.forkScoped(page.send("Page.navigate", { url: never.url }))
          // The predictor's preconnect and the navigation, waiting for the
          // server's half of the handshake: on one socket when the socket pool
          // binds the navigation to the preconnect's connect job, and on two
          // otherwise, so the server counts one or two. A failing run's NetLog
          // on a Mac showed the first: the preconnect began before the
          // navigation's request, and its connect job was bound to the request
          // (SOCKET_POOL_BOUND_TO_CONNECT_JOB).
          assert.isAtLeast(yield* settled(never.connections, 1), 1)
          // The Session ends while the browser runs, which answers its disposal.
          const began = yield* Clock.currentTimeMillis
          yield* connection.send("Target.disposeBrowserContext", { browserContextId: session.id })
          return began
        }))
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
        // A preconnect's own socket to the page's origin was still in its
        // handshake when the disposal began, followed from the preconnect's pool
        // request whether or not the navigation took its connect job over; the
        // navigation's own connection is never counted. The NetLog's clock and
        // this process's agree to within a few milliseconds, so the log is read
        // at `clockTolerance` before the disposal began: a preconnect asked for
        // after that is not counted, and a socket that left its handshake in
        // those last milliseconds is.
        const log = yield* Schema.decodeEffect(NetLog)(yield* fileSystem.readFileString(logPath))
        assert.isNotEmpty(
          yield* preconnectsPendingAt(log, new URL(never.url).origin, disposalBegan - clockTolerance),
          "no socket of a preconnect to the page's origin was in its handshake when the Session's disposal began"
        )
      })
  )
})
