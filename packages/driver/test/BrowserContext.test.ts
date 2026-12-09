// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Connection from "../src/Connection.ts"
import { makeFakeBrowser } from "./FakeBrowser.ts"
import { persona } from "./Persona.ts"

const answerContexts = (command: { readonly method: string }) =>
  command.method.endsWith("Context") ? { result: { browserContextId: "c1" } } : { result: {} }

describe("BrowserContext", () => {
  it.effect("creates the context any Chrome creates when there is no Session to apply", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, { proxyServer: "http://127.0.0.1:8080" })
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Target.createBrowserContext")
      assert.deepStrictEqual(sent.params, { proxyServer: "http://127.0.0.1:8080", proxyBypassList: "<-loopback>" })
      assert.strictEqual(context.id, "c1")
    }).pipe(Effect.scoped))

  it.effect("creates a Session's context with its Persona, timezone and languages in one command", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, {
        proxyServer: "http://127.0.0.1:8080",
        session: { persona, timezone: "Europe/Berlin", languages: ["de-DE", "de", "en"] }
      })
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Xrio.createSessionContext")
      assert.deepStrictEqual(sent.params, {
        persona,
        proxyServer: "http://127.0.0.1:8080",
        proxyBypassList: "<-loopback>",
        timezone: "Europe/Berlin",
        languages: ["de-DE", "de", "en"]
      })
      assert.strictEqual(context.id, "c1")
    }).pipe(Effect.scoped))

  it.effect("says whether a Session's proxy carries UDP, either way", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      for (const proxyCarriesUdp of [true, false]) {
        yield* BrowserContext.make(connection, {
          proxyServer: "http://127.0.0.1:8080",
          session: { persona, proxyCarriesUdp }
        })
        const sent = yield* browser.nextSent
        assert.deepStrictEqual(sent.params, {
          persona,
          proxyServer: "http://127.0.0.1:8080",
          proxyBypassList: "<-loopback>",
          proxyCarriesUdp
        })
      }
    }).pipe(Effect.scoped))

  it.effect("sends only the Session settings it has", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, { session: { persona } })
      const sent = yield* browser.nextSent
      assert.deepStrictEqual(sent.params, { persona })
    }).pipe(Effect.scoped))

  it.effect("creates a Session's context with no Persona, which presents the machine, by the Session's own command", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, {
        proxyServer: "http://127.0.0.1:8080",
        session: { timezone: "Europe/Berlin", proxyCarriesUdp: true }
      })
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Xrio.createSessionContext")
      assert.deepStrictEqual(sent.params, {
        proxyServer: "http://127.0.0.1:8080",
        proxyBypassList: "<-loopback>",
        timezone: "Europe/Berlin",
        proxyCarriesUdp: true
      })
    }).pipe(Effect.scoped))

  it.effect("disposes of a Session's context when its scope closes", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      yield* BrowserContext.make(connection, { session: { persona } }).pipe(Effect.scoped)
      const disposed = yield* browser.waitFor("Target.disposeBrowserContext")
      assert.deepStrictEqual(disposed.params, { browserContextId: "c1" })
    }).pipe(Effect.scoped))

  it.effect("tells the browser whether a context's navigations ignore Early Hints, either way", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser(answerContexts)
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, { session: { persona } })
      yield* browser.nextSent
      for (const ignored of [true, false]) {
        yield* BrowserContext.setEarlyHintsIgnored(context, ignored)
        const sent = yield* browser.nextSent
        assert.strictEqual(sent.method, "Xrio.setEarlyHintsIgnored")
        assert.deepStrictEqual(sent.params, { browserContextId: "c1", ignored })
      }
    }).pipe(Effect.scoped))

  it.effect("navigates a page through another page whose request the browser answers itself", () =>
    Effect.gen(function*() {
      // The navigation answered as Page.navigate's is, once it has committed.
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Xrio.navigateThrough"
          ? { result: { frameId: "F1", loaderId: "L1" } }
          : answerContexts(command)
      )
      const connection = yield* Connection.make(browser.transport)
      const context = yield* BrowserContext.make(connection, { session: { persona } })
      yield* browser.nextSent
      const params = {
        targetId: "T1",
        url: "https://a.test/",
        through: "https://b.test/goto",
        referrer: "https://b.test/",
        referrerPolicy: "origin" as const
      }
      const navigated = yield* BrowserContext.navigateThrough(context, params)
      const sent = yield* browser.nextSent
      assert.strictEqual(sent.method, "Xrio.navigateThrough")
      // The browser's own session, which alone knows the Xrio domain, with the page named by its target.
      assert.isUndefined(sent.sessionId)
      assert.deepStrictEqual(sent.params, params)
      assert.deepStrictEqual(navigated, { frameId: "F1", loaderId: "L1" })
    }).pipe(Effect.scoped))

  it.effect("fails with the browser's refusal and creates no context", () =>
    Effect.gen(function*() {
      const browser = yield* makeFakeBrowser((command) =>
        command.method === "Xrio.createSessionContext"
          ? { error: { code: -32602, message: "$/hardware/concurrency: The number is below its minimum" } }
          : undefined
      )
      const connection = yield* Connection.make(browser.transport)
      const error = yield* BrowserContext.make(connection, { session: { persona } }).pipe(Effect.scoped, Effect.flip)
      assert.include(error.message, "$/hardware/concurrency")
    }).pipe(Effect.scoped))
})
