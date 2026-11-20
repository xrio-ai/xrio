// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Deferred, Duration, Effect, Exit, Option, Schema, Scope, Stream } from "effect"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import type { Channel } from "../src/Connection.ts"
import * as Page from "../src/Page.ts"
import * as Targets from "../src/Targets.ts"
import * as Timezones from "../src/Timezones.ts"
import { makeTestServer } from "./TestServer.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

const maxWait = "10 seconds"

// A timezone no test machine is expected to be in, and its offset on 1 January.
const timezone = "Asia/Tokyo"
const shown = "Asia/Tokyo -540"

const Scopes = Schema.Struct({
  frame: Schema.String,
  popup: Schema.String,
  dedicatedWorker: Schema.String
})

const launch = Browser.launch({
  executablePath: executablePath ?? "",
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "default",
  environment: Browser.environmentFrom(process.env)
})

/** The HTML of the document a channel reaches, read through the DOM domain. */
const html = (channel: Channel) =>
  Effect.gen(function*() {
    const { root } = yield* channel.send("DOM.getDocument", { depth: 0 })
    const { outerHTML } = yield* channel.send("DOM.getOuterHTML", { nodeId: root.nodeId })
    return outerHTML
  })

/** Each target as its type and how it relates to `page`, in the order they were attached. */
const related = (targets: ReadonlyArray<Targets.Target>, page: Page.Page) =>
  targets.map((target) =>
    [
      target.type,
      target.targetId === page.targetId
        ? "the page"
        : target.parentId === page.targetId
        ? "in the page"
        : target.openerId === page.targetId
        ? "opened by the page"
        : "unrelated"
    ].join(" ")
  )

layer(NodeServices.layer, { excludeTestServices: true })("Targets", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "holds a frame of another site, a dedicated worker and a pop-up until set up, before their first script",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const browserContext = yield* BrowserContext.make(connection)
        // A set-up that takes long, and that the first line of each target's
        // script would show only if it ran first: the timezone, given to each
        // but the page the test opens, the one page without an opener. A
        // dedicated worker runs in its page's process, which the page alone
        // would otherwise leave on the machine's timezone.
        const setUp: Array<Targets.Target> = []
        yield* targets.follow(browserContext, {
          setUp: (target) =>
            target.type === "page" && target.openerId === undefined ? Effect.void : Effect.sleep("300 millis").pipe(
              Effect.andThen(target.send("Emulation.setTimezoneOverride", { timezoneId: timezone })),
              Effect.orDie,
              Effect.andThen(Effect.sync(() => setUp.push(target)))
            )
        })
        const page = yield* Page.open(browserContext)
        yield* Page.navigate(page, `${server.origin}/scopes`, { maxWait })
        // Only the test runs script in the page; the gesture lets it open a pop-up.
        const evaluation = yield* page.send("Runtime.evaluate", {
          expression: "readScopes()",
          awaitPromise: true,
          returnByValue: true,
          userGesture: true
        }, { timeout: Duration.seconds(15) })
        assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
        const first = yield* Schema.decodeUnknownEffect(Scopes)(evaluation.result.value)
        assert.deepStrictEqual(first, { frame: shown, popup: shown, dedicatedWorker: shown })
        assert.sameMembers(related(setUp, page), [
          "iframe in the page",
          "worker in the page",
          "page opened by the page"
        ])
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "holds a dedicated worker that a worker starts until set up, before its first script",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const browserContext = yield* BrowserContext.make(connection)
        // As above, given only to the worker a worker starts: the three share
        // one process, which the page and the first worker leave on the
        // machine's timezone.
        const workers = new Set<string>()
        yield* targets.follow(browserContext, {
          setUp: (target) => {
            if (target.type !== "worker") return Effect.void
            workers.add(target.targetId)
            return target.parentId === undefined || !workers.has(target.parentId)
              ? Effect.void
              : Effect.sleep("300 millis").pipe(
                Effect.andThen(target.send("Emulation.setTimezoneOverride", { timezoneId: timezone })),
                Effect.orDie
              )
          }
        })
        const page = yield* Page.open(browserContext)
        yield* Page.navigate(page, `${server.origin}/nested-worker`, { maxWait })
        const evaluation = yield* page.send("Runtime.evaluate", {
          expression: "readNested()",
          awaitPromise: true,
          returnByValue: true
        }, { timeout: Duration.seconds(15) })
        assert.strictEqual(evaluation.result.value, shown)
      })
  )

  for (const closing of ["the module's scope", "the last follow of its BrowserContext"] as const) {
    it.effect.skipIf(executablePath === undefined)(
      `closes a page before its attachment ends when ${closing} closes: it and its frame report only their Session's timezone, unloading included`,
      () =>
        Effect.gen(function*() {
          const server = yield* makeTestServer
          const { connection } = yield* launch
          const browserContext = yield* BrowserContext.make(connection)
          const scope = yield* Scope.make()
          const targets = closing === "the module's scope"
            ? yield* Scope.provide(Targets.make(connection), scope)
            : yield* Targets.make(connection)
          yield* Timezones.give(targets, browserContext, timezone, () => Effect.void).pipe(
            Scope.provide(closing === "the module's scope" ? yield* Scope.Scope : scope)
          )
          // Opened outside that scope, as a Fetch's page is, so that it is still open when the scope closes.
          const page = yield* Page.open(browserContext)
          yield* Page.navigate(page, `${server.origin}/reporting`, { until: "load", maxWait })
          yield* Effect.sleep("300 millis")
          yield* Scope.close(scope, Exit.void)
          // A page left open, its BrowserContext no longer followed, could start
          // a frame that ran without its set-up: this page is closed, and cannot.
          yield* Effect.ignore(page.send("Runtime.evaluate", {
            expression: `addReportingFrame(location.origin.replace(location.hostname, "third.localhost"))`
          }))
          yield* Effect.sleep("500 millis")
          const reports = server.received
            .filter((request) => request.startsWith("/report?"))
            .map((request) => new URLSearchParams(request.slice("/report?".length)))
          assert.deepStrictEqual([...new Set(reports.map((report) => report.get("zone")))], [shown])
          // Both were still reporting as they unloaded.
          assert.sameMembers(
            [
              ...new Set(
                reports.filter((report) => report.get("when") === "pagehide").map((report) => report.get("from"))
              )
            ],
            ["page", "frame"]
          )
        })
    )
  }

  for (const closing of ["the module's scope", "the last follow of its BrowserContext"] as const) {
    it.effect.skipIf(executablePath === undefined)(
      `reports only its Session's timezone from a page whose renderer is busy as it closes, when ${closing} closes`,
      () =>
        Effect.gen(function*() {
          const server = yield* makeTestServer
          const { connection } = yield* launch
          const browserContext = yield* BrowserContext.make(connection)
          const scope = yield* Scope.make()
          const targets = closing === "the module's scope"
            ? yield* Scope.provide(Targets.make(connection), scope)
            : yield* Targets.make(connection)
          yield* Timezones.give(targets, browserContext, timezone, () => Effect.void).pipe(
            Scope.provide(closing === "the module's scope" ? yield* Scope.Scope : scope)
          )
          const page = yield* Page.open(browserContext)
          yield* Page.navigate(page, `${server.origin}/reporting`, { until: "load", maxWait })
          yield* Effect.sleep("300 millis")
          // Busy for twice as long as the browser waits for a page's unload
          // handlers, from just before its close, which waits for the page to
          // say so: the browser closes the page, and ends its attachments,
          // before its renderer has run any of them.
          yield* page.send("Runtime.evaluate", {
            expression: `setTimeout(() => {
              navigator.sendBeacon("/busy")
              const end = Date.now() + 1000
              while (Date.now() < end);
            })`
          })
          yield* Effect.gen(function*() {
            while (!server.received.includes("/busy")) yield* Effect.sleep("5 millis")
          }).pipe(Effect.timeout(maxWait))
          yield* Scope.close(scope, Exit.void)
          // Time for the renderer to run what it still has to once free: its
          // unload handlers, in a browser that keeps a closed page's renderer
          // until it has run them, as Chrome does, and none in one that ends
          // the renderer with the close.
          yield* Effect.sleep("1500 millis")
          const reports = server.received
            .filter((request) => request.startsWith("/report?"))
            .map((request) => new URLSearchParams(request.slice("/report?".length)))
          assert.deepStrictEqual([...new Set(reports.map((report) => report.get("zone")))], [shown])
          // The frame, not kept busy, unloaded as the page closed.
          assert.include(
            reports.filter((report) => report.get("when") === "pagehide").map((report) => report.get("from")),
            "frame"
          )
        })
    )
  }

  it.effect.skipIf(executablePath === undefined)(
    "never lets a frame held when the module's scope closes run its script",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const browserContext = yield* BrowserContext.make(connection)
        const scope = yield* Scope.make()
        const targets = yield* Scope.provide(Targets.make(connection), scope)
        // A set-up that never ends, for the frame alone; followed beyond the
        // module's scope, so that the module's own close is what closes it.
        const held = yield* Deferred.make<void>()
        yield* targets.follow(browserContext, {
          setUp: (target) =>
            target.type === "iframe" ? Effect.andThen(Deferred.succeed(held, undefined), Effect.never) : Effect.void
        })
        const page = yield* Page.open(browserContext)
        // Its load waits for the frame, which never comes.
        yield* Effect.forkChild(page.send("Page.navigate", { url: `${server.origin}/held-frame-page` }))
        yield* Deferred.await(held)
        yield* Scope.close(scope, Exit.void)
        yield* Effect.sleep("500 millis")
        assert.notInclude(server.received, "/frame-ran")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "reads the document of a frame of another site through its target, which the page's channel cannot reach",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const browserContext = yield* BrowserContext.make(connection)
        const followed = yield* targets.follow(browserContext)
        const page = yield* Page.open(browserContext)
        yield* Page.navigate(page, `${server.origin}/other-site-frame`, { until: "load", maxWait })
        const frames = (yield* followed.targets).filter((target) => target.type === "iframe")
        assert.deepStrictEqual(related(frames, page), ["iframe in the page"])
        assert.include(yield* html(frames[0]!), "<p id=\"marker\">Frame</p>")
        const parent = yield* Page.content(page)
        assert.include(parent, "<p id=\"marker\">Parent</p>")
        assert.notInclude(parent, "<p id=\"marker\">Frame</p>")
      })
  )

  it.effect.skipIf(executablePath === undefined)(
    "leaves attached what another channel's auto-attach attached below a followed page",
    () =>
      Effect.gen(function*() {
        const server = yield* makeTestServer
        const { connection } = yield* launch
        const targets = yield* Targets.make(connection)
        const browserContext = yield* BrowserContext.make(connection)
        yield* targets.follow(browserContext)
        const page = yield* Page.open(browserContext)
        const attached = yield* page.listen("Target.attachedToTarget")
        yield* page.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
        yield* Page.navigate(page, `${server.origin}/other-site-frame`, { until: "load", maxWait })
        const frame = Option.getOrThrow(
          yield* attached.pipe(Stream.filter((event) => event.targetInfo.type === "iframe"), Stream.runHead)
        )
        // Still attached once the page has loaded: the frame's document is read through it.
        assert.include(yield* html(connection.attached(frame.sessionId)), "<p id=\"marker\">Frame</p>")
      })
  )
})
