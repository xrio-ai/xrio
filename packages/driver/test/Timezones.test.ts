// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Scope } from "effect"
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
