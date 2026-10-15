// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Scope } from "effect"
import type { BrowserContext } from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import * as Timezones from "../src/Timezones.ts"
import { type Answer, makeFakeBrowser, type SentCommand } from "./FakeBrowser.ts"

type FakeBrowser = Effect.Success<ReturnType<typeof makeFakeBrowser>>

const timezone = "Asia/Tokyo"

/** A target of `browserContextId`, as the browser describes it. */
const target = (targetId: string, type: string, browserContextId = "C1", url = "") => ({
  targetId,
  type,
  title: "",
  url,
  attached: true,
  canAccessOpener: false,
  browserContextId
})

/** The browser attaching `targetInfo` as `sessionId`, on the channel of `parent`, the browser's without one. */
const attach = (
  browser: FakeBrowser,
  parent: string | undefined,
  sessionId: string,
  targetInfo: ReturnType<typeof target>,
  waitingForDebugger = true
) => browser.emit("Target.attachedToTarget", { sessionId, targetInfo, waitingForDebugger }, parent)

/** The next `count` commands, each as its channel, method and parameters. */
const nextCommands = (browser: FakeBrowser, count: number) =>
  Effect.map(
    Effect.replicateEffect(browser.nextSent, count),
    (commands) => commands.map((command) => [command.sessionId, command.method, command.params])
  )

// Sent after the commands a test expects, so that the next one is known to be this.
const marker = (connection: Connection.Connection) => connection.send("Browser.getVersion")

/** Whether the parameters of `Emulation.setTimezoneOverride` name `refusing`. */
const refuses = (params: unknown, refusing: string | undefined) =>
  typeof params === "object" && params !== null && "timezoneId" in params && params.timezoneId === refusing

/** Whether the parameters of `Target.setAutoAttach` turn it on. */
const autoAttaches = (params: unknown) =>
  typeof params === "object" && params !== null && "autoAttach" in params && params.autoAttach === true

/**
 * Timezones on a fake browser that answers every command, and with
 * `refusing` a timezone, as a browser does a name its ICU does not know.
 */
const setUp = (options: { readonly refusing?: string } = {}) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser((command: SentCommand): Answer =>
      command.method === "Emulation.setTimezoneOverride" && refuses(command.params, options.refusing)
        ? { error: { code: -32602, message: "Invalid timezone id" } }
        : { result: {} }
    )
    const connection = yield* Connection.make(browser.transport)
    const timezones = yield* Timezones.make(connection)
    const refusals: Array<string> = []
    const give = (id: string, zone = timezone) => {
      const browserContext: BrowserContext = { id, connection }
      return timezones.give(browserContext, zone, (reason) => Effect.sync(() => refusals.push(reason)))
    }
    return { browser, connection, give, refusals }
  })

const following = [
  [undefined, "Target.setDiscoverTargets", {
    discover: true,
    filter: [{ type: "page" }, { type: "iframe" }, { exclude: true }]
  }],
  [undefined, "Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "page" }, { exclude: true }]
  }]
]

// What the module sends when its scope closes.
const turnedOff = [
  [undefined, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
  [undefined, "Target.setDiscoverTargets", { discover: false }]
]

/**
 * Timezones in a scope of its own, on a fake browser that answers as `answer`
 * does, and a BrowserContext given a timezone there, or the error of giving it.
 */
const inOwnScope = (answer: (command: SentCommand) => Answer) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser(answer)
    const connection = yield* Connection.make(browser.transport)
    const scope = yield* Scope.make()
    const timezones = yield* Scope.provide(Timezones.make(connection), scope)
    const given = yield* Effect.exit(
      Scope.provide(timezones.give({ id: "C1", connection }, timezone, () => Effect.void), scope)
    )
    return { browser, scope, given }
  })

const childFollowing = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "service_worker", exclude: true }, {}]
}

describe("Timezones", () => {
  it.effect("sends nothing until a BrowserContext is given a timezone, then follows the browser's targets once", () =>
    Effect.gen(function*() {
      const { browser, connection, give } = yield* setUp()
      yield* marker(connection)
      yield* give("C1")
      yield* give("C2", "Europe/Berlin")
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 4), [
        [undefined, "Browser.getVersion", {}],
        ...following,
        [undefined, "Browser.getVersion", {}]
      ])
    }))

  it.effect("gives a page or frame the browser holds its timezone, and follows its frames, before letting it run", () =>
    Effect.gen(function*() {
      const { browser, give } = yield* setUp()
      yield* give("C1")
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", target("P1", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 3), [
        ["S1", "Emulation.setTimezoneOverride", { timezoneId: timezone }],
        ["S1", "Target.setAutoAttach", childFollowing],
        ["S1", "Runtime.runIfWaitingForDebugger", {}]
      ])
      yield* attach(browser, "S1", "S2", target("F1", "iframe"))
      assert.deepStrictEqual(yield* nextCommands(browser, 3), [
        ["S2", "Emulation.setTimezoneOverride", { timezoneId: timezone }],
        ["S2", "Target.setAutoAttach", childFollowing],
        ["S2", "Runtime.runIfWaitingForDebugger", {}]
      ])
    }))

  it.effect("lets run without the timezone, and stops following, a worker or another BrowserContext's target", () =>
    Effect.gen(function*() {
      const { browser, connection, give } = yield* setUp()
      yield* give("C1")
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", target("P1", "page"))
      yield* nextCommands(browser, 3)
      // In its creator's process, which has the timezone already.
      yield* attach(browser, "S1", "W1", target("W1", "worker"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["W1", "Runtime.runIfWaitingForDebugger", {}],
        ["S1", "Target.detachFromTarget", { sessionId: "W1" }]
      ])
      // Should the browser hold a service worker for it anyway: one that DevTools stays attached to never idles out.
      yield* attach(browser, undefined, "W2", target("W2", "service_worker"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["W2", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "W2" }]
      ])
      yield* attach(browser, undefined, "S2", target("P2", "page", "C2"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S2" }]
      ])
      // A target attached otherwise, as `Page.open` does, which the browser does not hold.
      yield* attach(browser, undefined, "S3", target("P1", "page"), false)
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
    }))

  it.effect("reports a timezone the browser refuses once, and lets the BrowserContext's targets run without it", () =>
    Effect.gen(function*() {
      const { browser, give, refusals } = yield* setUp({ refusing: "asia/tokyo" })
      yield* give("C1", "asia/tokyo")
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", target("P1", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 3), [
        ["S1", "Emulation.setTimezoneOverride", { timezoneId: "asia/tokyo" }],
        ["S1", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S1" }]
      ])
      yield* attach(browser, undefined, "S2", target("P2", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S2", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S2" }]
      ])
      assert.deepStrictEqual(refusals, ["Invalid timezone id"])
    }))

  it.effect("gives the timezone again to the pages and frames given it when one of them detaches or navigates", () =>
    Effect.gen(function*() {
      const { browser, connection, give } = yield* setUp()
      yield* give("C1")
      yield* nextCommands(browser, 2)
      yield* attach(browser, undefined, "S1", target("P1", "page"))
      yield* attach(browser, "S1", "F1", target("F1", "iframe"))
      yield* attach(browser, "S1", "F2", target("F2", "iframe"))
      yield* nextCommands(browser, 9)
      // To each, in any order.
      const givenAgain = Effect.map(
        Effect.replicateEffect(browser.nextSent, 2),
        (commands) => commands.map((command) => `${command.sessionId ?? "browser"} ${command.method}`).toSorted()
      )
      // The process of a frame that leaves goes back to the machine's timezone.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "F1" }, "S1")
      assert.deepStrictEqual(yield* givenAgain, [
        "F2 Emulation.setTimezoneOverride",
        "S1 Emulation.setTimezoneOverride"
      ])
      // A frame's first URL, then a change of its title alone: nothing to give again.
      yield* browser.emit("Target.targetInfoChanged", { targetInfo: target("F2", "iframe", "C1", "http://a.test/") })
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: { ...target("F2", "iframe", "C1", "http://a.test/"), title: "A" }
      })
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextCommands(browser, 1), [[undefined, "Browser.getVersion", {}]])
      // A navigation, maybe into another process.
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: target("F2", "iframe", "C1", "http://a.test/next")
      })
      assert.deepStrictEqual(yield* givenAgain, [
        "F2 Emulation.setTimezoneOverride",
        "S1 Emulation.setTimezoneOverride"
      ])
    }))

  it.effect("turns the browser's auto-attach and discovery off when its own scope closes", () =>
    Effect.gen(function*() {
      const { browser, given, scope } = yield* inOwnScope(() => ({ result: {} }))
      assert.isTrue(Exit.isSuccess(given))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
    }))

  it.effect("turns them off when its scope closes even if turning them on failed partway", () =>
    Effect.gen(function*() {
      const { browser, given, scope } = yield* inOwnScope((command) =>
        command.method === "Target.setAutoAttach" && command.sessionId === undefined && autoAttaches(command.params)
          ? { error: { code: -32000, message: "Refused" } }
          : { result: {} }
      )
      assert.isTrue(Exit.isFailure(given))
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(yield* nextCommands(browser, 2), turnedOff)
    }))

  it.effect("stops giving a BrowserContext its timezone when the scope closes", () =>
    Effect.gen(function*() {
      const { browser, give } = yield* setUp()
      const scope = yield* Scope.make()
      yield* Scope.provide(give("C1"), scope)
      yield* nextCommands(browser, 2)
      yield* Scope.close(scope, Exit.void)
      yield* attach(browser, undefined, "S1", target("P1", "page"))
      assert.deepStrictEqual(yield* nextCommands(browser, 2), [
        ["S1", "Runtime.runIfWaitingForDebugger", {}],
        [undefined, "Target.detachFromTarget", { sessionId: "S1" }]
      ])
    }))
})
