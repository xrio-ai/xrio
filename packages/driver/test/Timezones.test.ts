// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { BrowserContext } from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import * as Targets from "../src/Targets.ts"
import * as Timezones from "../src/Timezones.ts"
import {
  type Answer,
  attach,
  makeFakeBrowser,
  marker,
  nextAtOnce,
  type SentCommand,
  targetInfo
} from "./FakeBrowser.ts"

const timezone = "Asia/Tokyo"

/** Whether the parameters of `Emulation.setTimezoneOverride` name `refusing`. */
const refuses = (params: unknown, refusing: string | undefined) =>
  typeof params === "object" && params !== null && "timezoneId" in params && params.timezoneId === refusing

/**
 * Timezones on a fake browser that answers every command, and with
 * `refusing` a timezone, as a browser does a name its ICU does not know.
 * The commands that turn the browser's following on are read already.
 */
const setUp = (options: { readonly refusing?: string; readonly zone?: string } = {}) =>
  Effect.gen(function*() {
    const browser = yield* makeFakeBrowser((command: SentCommand): Answer =>
      command.method === "Emulation.setTimezoneOverride" && refuses(command.params, options.refusing)
        ? { error: { code: -32602, message: "Invalid timezone id" } }
        : { result: {} }
    )
    const connection = yield* Connection.make(browser.transport)
    const targets = yield* Targets.make(connection)
    const refusals: Array<string> = []
    const browserContext: BrowserContext = { id: "C1", connection }
    const scope = yield* Scope.make()
    yield* Scope.provide(
      Timezones.give(
        targets,
        browserContext,
        options.zone ?? timezone,
        (reason) => Effect.sync(() => refusals.push(reason))
      ),
      scope
    )
    yield* Effect.replicateEffect(browser.nextSent, 2)
    return { browser, connection, refusals, scope }
  })

describe("Timezones", () => {
  it.effect("gives a page or frame its BrowserContext's timezone while the browser holds it, and a worker none", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* setUp()
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S1 Emulation.setTimezoneOverride",
        "S1 Target.setAutoAttach"
      ])
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["S1 Runtime.runIfWaitingForDebugger"])
      yield* attach(browser, "S1", "S2", targetInfo("F1", "iframe"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S2 Emulation.setTimezoneOverride",
        "S2 Target.setAutoAttach"
      ])
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["S2 Runtime.runIfWaitingForDebugger"])
      // In its creator's process, which has the timezone already.
      yield* attach(browser, "S1", "W1", targetInfo("W1", "worker"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["W1 Target.setAutoAttach"])
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["W1 Runtime.runIfWaitingForDebugger"])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["browser Browser.getVersion"])
    }))

  it.effect("reports a timezone the browser refuses once, and gives the BrowserContext's later targets none", () =>
    Effect.gen(function*() {
      const { browser, refusals } = yield* setUp({ refusing: "asia/tokyo", zone: "asia/tokyo" })
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S1 Emulation.setTimezoneOverride",
        "S1 Target.setAutoAttach"
      ])
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["S1 Runtime.runIfWaitingForDebugger"])
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S2 Runtime.runIfWaitingForDebugger",
        "S2 Target.setAutoAttach"
      ])
      assert.deepStrictEqual(refusals, ["Invalid timezone id"])
    }))

  it.effect("gives the timezone again to the pages and frames given it when one of them detaches or navigates", () =>
    Effect.gen(function*() {
      const { browser, connection } = yield* setUp()
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "F1", targetInfo("F1", "iframe"))
      yield* attach(browser, "S1", "F2", targetInfo("F2", "iframe"))
      yield* attach(browser, "S1", "W1", targetInfo("W1", "worker"))
      yield* nextAtOnce(browser, 11)
      // The process of a frame that leaves goes back to the machine's timezone.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "F1" }, "S1")
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "F2 Emulation.setTimezoneOverride",
        "S1 Emulation.setTimezoneOverride"
      ])
      // A worker given none, which leaves nothing to give again.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "W1" }, "S1")
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["browser Browser.getVersion"])
      // A navigation, maybe into another process.
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: targetInfo("F2", "iframe", "C1", "http://a.test/")
      })
      yield* browser.emit("Target.targetInfoChanged", {
        targetInfo: targetInfo("F2", "iframe", "C1", "http://a.test/next")
      })
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "F2 Emulation.setTimezoneOverride",
        "S1 Emulation.setTimezoneOverride"
      ])
    }))

  it.effect("closes the page of a target it could not give the timezone, and nothing for one that has gone", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command: SentCommand): Answer =>
        command.method === "Emulation.setTimezoneOverride"
          ? command.sessionId === "S1"
            ? { error: { code: -32000, message: "Internal error" } }
            : { error: { code: -32001, message: "Session with given id not found." } }
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const targets = yield* Targets.make(connection)
      yield* Timezones.give(targets, { id: "C1", connection }, timezone, () => Effect.void)
      yield* Effect.replicateEffect(browser.nextSent, 2)
      // Refused for another reason than the name: never run without it.
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      // Not given the timezone, so not frozen before its close.
      assert.deepStrictEqual(yield* nextAtOnce(browser, 3), [
        "S1 Emulation.setTimezoneOverride",
        "S1 Target.setAutoAttach",
        "browser Target.closeTarget"
      ])
      // Gone: nothing to close or run.
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S2 Emulation.setTimezoneOverride",
        "S2 Target.setAutoAttach"
      ])
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["browser Browser.getVersion"])
    }))

  it.effect("given before the BrowserContext's other follow, gives the timezone again while its pages close", () =>
    Effect.gen(function*() {
      // A browser that closes the first page but never answers for the second.
      const browser = yield* makeFakeBrowser((command: SentCommand): Answer | undefined =>
        command.method === "Target.closeTarget" && JSON.stringify(command.params).includes("P2")
          ? undefined
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const targets = yield* Targets.make(connection)
      const scope = yield* Scope.make()
      const browserContext: BrowserContext = { id: "C1", connection }
      // As the Session Pool does: the timezone, then its own following.
      yield* Scope.provide(Timezones.give(targets, browserContext, timezone, () => Effect.void), scope)
      yield* Scope.provide(targets.follow(browserContext), scope)
      yield* Effect.replicateEffect(browser.nextSent, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* attach(browser, "S1", "F1", targetInfo("F1", "iframe"))
      yield* attach(browser, undefined, "S2", targetInfo("P2", "page"))
      yield* attach(browser, "S2", "F2", targetInfo("F2", "iframe"))
      yield* nextAtOnce(browser, 12)
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      // Once the first page goes, the processes it held get the timezone again
      // from the page and frame still open, once for each that went.
      const givenAgain = new Set<string>()
      while (!givenAgain.has("S2") || !givenAgain.has("F2")) {
        const command = yield* browser.nextSent
        if (command.method === "Emulation.setTimezoneOverride") givenAgain.add(command.sessionId ?? "browser")
      }
      yield* TestClock.adjust(Targets.closeBound)
      yield* Fiber.join(closing)
      // Every page gone, so that the module's own close at the end waits for none.
      yield* browser.emit("Target.detachedFromTarget", { sessionId: "S2" })
    }))

  it.effect("freezes a page it gave the timezone before its close, and closes it all the same when the browser refuses", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command: SentCommand): Answer =>
        command.method === "Page.setWebLifecycleState"
          ? { error: { code: -32000, message: "Not attached to an active page" } }
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      yield* Timezones.give(targets, { id: "C1", connection }, timezone, () => Effect.void)
      yield* Effect.replicateEffect(browser.nextSent, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* Effect.replicateEffect(browser.nextSent, 3)
      // The module's own close closes the page, and the timezone's follow, beyond it, still follows.
      yield* Effect.forkChild(Scope.close(scope, Exit.void))
      const commands = yield* Effect.replicateEffect(browser.nextSent, 2)
      assert.deepStrictEqual(commands.map((command) => `${command.sessionId ?? "browser"} ${command.method}`), [
        "S1 Page.setWebLifecycleState",
        "browser Target.closeTarget"
      ])
    }))

  it.effect("freezes, through Page.open's own channel, a page it gave the timezone and no other, when beforeClose runs", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(() => ({ result: {} }))
      const connection = yield* Connection.make(browser.transport)
      const targets = yield* Targets.make(connection)
      const given = yield* Timezones.give(targets, { id: "C1", connection }, timezone, () => Effect.void)
      yield* Effect.replicateEffect(browser.nextSent, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* Effect.replicateEffect(browser.nextSent, 3)
      // Page.open's own attachment to the page, another channel than the one that gave it the timezone.
      yield* given.beforeClose({ type: "page", targetId: "P1", cdpSessionId: "S9", ...connection.attached("S9") })
      // Read one at a time: without the freeze, the first is the marker, and the diff shows it.
      yield* marker(connection)
      const frozen = yield* browser.nextSent
      assert.deepStrictEqual([frozen.sessionId, frozen.method, frozen.params], [
        "S9",
        "Page.setWebLifecycleState",
        { state: "frozen" }
      ])
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["browser Browser.getVersion"])
      // A page not given it, as one of another BrowserContext: nothing.
      yield* given.beforeClose({ type: "page", targetId: "P2", cdpSessionId: "S8", ...connection.attached("S8") })
      yield* marker(connection)
      assert.deepStrictEqual(yield* nextAtOnce(browser, 1), ["browser Browser.getVersion"])
    }))

  it.effect("freezes no page of a BrowserContext whose timezone the browser refused", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command: SentCommand): Answer =>
        command.method === "Emulation.setTimezoneOverride"
          ? { error: { code: -32602, message: "Invalid timezone ID" } }
          : { result: {} }
      )
      const connection = yield* Connection.make(browser.transport)
      const scope = yield* Scope.make()
      const targets = yield* Scope.provide(Targets.make(connection), scope)
      const given = yield* Timezones.give(targets, { id: "C1", connection }, "asia/tokyo", () => Effect.void)
      yield* Effect.replicateEffect(browser.nextSent, 2)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      yield* Effect.replicateEffect(browser.nextSent, 3)
      // Nor through the scope of Page.open.
      yield* given.beforeClose({ type: "page", targetId: "P1", cdpSessionId: "S1", ...connection.attached("S1") })
      yield* Effect.forkChild(Scope.close(scope, Exit.void))
      const commands = yield* Effect.replicateEffect(browser.nextSent, 1)
      assert.deepStrictEqual(commands.map((command) => `${command.sessionId ?? "browser"} ${command.method}`), [
        "browser Target.closeTarget"
      ])
    }))

  it.effect("stops giving a BrowserContext its timezone when the scope closes", () =>
    Effect.gen(function*() {
      const { browser, scope } = yield* setUp()
      yield* Scope.close(scope, Exit.void)
      yield* attach(browser, undefined, "S1", targetInfo("P1", "page"))
      assert.deepStrictEqual(yield* nextAtOnce(browser, 2), [
        "S1 Runtime.runIfWaitingForDebugger",
        "browser Target.detachFromTarget"
      ])
    }))
})
