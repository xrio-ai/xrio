// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, type Connection, Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { linuxSessionsFor, windowsSession } from "../persona/Sessions.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { concurrentTests, hostedWindows } from "./Scheduling.ts"
import { crossSite, serveBlankPage } from "./Server.ts"
import { personasHere, withoutPersonas } from "./Skips.ts"

/**
 * Asks for WebAuthn's client capabilities from a page, as a page asks: a
 * first call, a second a second later, while the first may still wait, and
 * once both have answered, a third. Each time is from the page's first call.
 */
const askThrice = `(async () => {
  const start = performance.now()
  const timed = () => PublicKeyCredential.getClientCapabilities().then(() => Math.round(performance.now() - start))
  const first = timed()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const second = timed()
  const [firstMs, secondMs] = await Promise.all([first, second])
  const thirdStart = performance.now()
  await PublicKeyCredential.getClientCapabilities()
  return { firstMs, secondMs, thirdMs: Math.round(performance.now() - thirdStart) }
})()`

const Answers = Schema.Struct({ firstMs: Schema.Number, secondMs: Schema.Number, thirdMs: Schema.Number })

/**
 * Makes the requests a page makes once it reads that a platform
 * authenticator is there: a platform create(), a get() and a platform
 * create() with the payment extension, one after another, each aborted by the
 * page after two seconds, as a page's own timeout ends it. The payment one is
 * last: while a request is pending, Chromium refuses another from the same
 * frame (AuthenticatorStatus::PENDING_REQUEST). Each gives its error's name
 * and how long it took, or "pending" if it was still unsettled a second after
 * the abort, as Chrome on Windows left the payment create(). The page is on
 * localhost, a domain WebAuthn takes for its relying party, which 127.0.0.1 is
 * not.
 */
const request = `(async () => {
  const random = (n) => crypto.getRandomValues(new Uint8Array(n))
  const platform = { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" }
  const creation = (extra) => (signal) => navigator.credentials.create({ signal, publicKey: {
    rp: { id: "localhost", name: "probe" }, user: { id: random(16), name: "probe", displayName: "Probe" },
    challenge: random(32), pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: platform, ...extra } })
  const calls = [
    creation({}),
    (signal) => navigator.credentials.get({ signal, publicKey: { rpId: "localhost", challenge: random(32) } }),
    creation({ extensions: { payment: { isPayment: true } } })
  ]
  const results = []
  for (const call of calls) {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 2000)
    const start = performance.now()
    const settled = call(controller.signal).then(() => "resolved", (error) => error.name)
    const name = await Promise.race([settled, new Promise((resolve) => setTimeout(() => resolve("pending"), 3000))])
    results.push({ name, ms: Math.round(performance.now() - start) })
  }
  return results
})()`

const Requests = Schema.Array(Schema.Struct({ name: Schema.String, ms: Schema.Number }))

/**
 * Opens the page in a new BrowserContext, created with `session` when given,
 * and asks thrice; also how long the context had existed when the first
 * answer came, by the test's clock, which starts before the context does.
 */
const askIn = Effect.fn("SessionWebAuthn.askIn")(function*(
  connection: Connection.Connection,
  url: string,
  session?: BrowserContext.SessionSettings
) {
  const made = performance.now()
  const context = yield* BrowserContext.make(connection, session === undefined ? {} : { session })
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url, { maxWait: "15 seconds" })
  const asked = performance.now()
  const evaluation = yield* page.send(
    "Runtime.evaluate",
    { expression: askThrice, awaitPromise: true, returnByValue: true },
    { timeout: "60 seconds" }
  )
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  const answers = yield* Schema.decodeUnknownEffect(Answers)(evaluation.result.value)
  return { ...answers, contextAgeAtFirstMs: asked - made + answers.firstMs }
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Session WebAuthn", (it) => {
  it.effect(
    "a Windows Session's first getClientCapabilities answers 2.2 seconds after it, one asked while it waits answers with it, and a later one at once",
    (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch()
        const url = yield* serveBlankPage()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const answers = yield* askIn(connection, url, windowsSession(product.replace(/^[^/]*\//, "")))
        assert.isAtLeast(answers.firstMs, 2200, "the first call")
        // Well short of a Linux Session's 25 seconds, with room for a loaded host.
        assert.isBelow(answers.firstMs, 5000, "the first call")
        assert.isBelow(Math.abs(answers.secondMs - answers.firstMs), 200, "the call made while the first waited")
        assert.isBelow(answers.thirdMs, 500, "a call after the first answered")
      })
  )

  it.effect(
    "a Linux Session answers getClientCapabilities once it is 25 seconds old, and then at once",
    (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch()
        const url = yield* serveBlankPage()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const [linux] = linuxSessionsFor(product.replace(/^[^/]*\//, ""))
        assert.isDefined(linux, "a Linux Session")
        const answers = yield* askIn(connection, url, linux)
        // The test's clock starts before the context, and the page's after the
        // test asks, so this is the context's age give or take the few
        // milliseconds a command takes to reach the page.
        assert.isAtLeast(answers.contextAgeAtFirstMs, 24_500, "the context's age at the first answer")
        assert.isBelow(answers.contextAgeAtFirstMs, 30_000, "the context's age at the first answer")
        assert.isBelow(Math.abs(answers.secondMs - answers.firstMs), 200, "the call made while the first waited")
        assert.isBelow(answers.thirdMs, 500, "a call after the first answered")
      })
  )

  it.effect(
    "no create() or get() of a Windows Session settles before the page aborts it, as in Chrome on Windows",
    (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch()
        const url = crossSite(yield* serveBlankPage())
        const { product } = yield* connection.send("Browser.getVersion", {})
        const context = yield* BrowserContext.make(connection, {
          session: windowsSession(product.replace(/^[^/]*\//, ""))
        })
        const page = yield* Page.open(context)
        yield* Page.navigate(page, url, { maxWait: "15 seconds" })
        const evaluation = yield* page.send(
          "Runtime.evaluate",
          { expression: request, awaitPromise: true, returnByValue: true },
          { timeout: "30 seconds" }
        )
        assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
        const results = yield* Schema.decodeUnknownEffect(Requests)(evaluation.result.value)
        const [platform, lookup, payment] = results
        // Chrome on Windows ends the platform create() and the get() at the
        // page's abort, and left the payment create() unsettled past it, which
        // a Session may do too.
        assert.strictEqual(platform?.name, "AbortError", "the platform create()")
        assert.strictEqual(lookup?.name, "AbortError", "the get()")
        assert.include(["AbortError", "pending"], payment?.name, "the payment create()")
        for (const { ms } of results) assert.isAtLeast(ms, 1900, "a request ended only by the page")
      })
  )

  it.effect(
    "a Session disposed while its capabilities answer waits, and a browser closed while another does, end cleanly",
    (test) =>
      Effect.gen(function*() {
        test.skip(!personasHere, withoutPersonas)
        const connection = yield* launch()
        const url = yield* serveBlankPage()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const [linux] = linuxSessionsFor(product.replace(/^[^/]*\//, ""))
        assert.isDefined(linux, "a Linux Session")
        // Asks for the capabilities in a new Linux Session, whose answer waits
        // until it is 25 seconds old, and returns once the browser holds it:
        // isUserVerifyingPlatformAuthenticatorAvailable() takes the same
        // pipe after it and answers without a wait.
        const ask = Effect.fn("SessionWebAuthn.ask")(function*() {
          const context = yield* BrowserContext.make(connection, { session: linux })
          const page = yield* Page.open(context)
          yield* Page.navigate(page, url, { maxWait: "15 seconds" })
          const evaluation = yield* page.send("Runtime.evaluate", {
            expression:
              "(async () => { void PublicKeyCredential.getClientCapabilities(); await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable() })()",
            awaitPromise: true
          })
          assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
          return context
        })
        const disposed = yield* ask()
        // The Session began before its call, so its held answer is due within
        // 25 seconds of now.
        const asked = performance.now()
        yield* connection.send("Target.disposeBrowserContext", { browserContextId: disposed.id })
        // Past that, so the held answer comes due after the Session, its frame
        // and its pipe went.
        yield* Effect.sleep(`${Math.max(0, 26_000 - (performance.now() - asked))} millis`)
        yield* connection.send("Browser.getVersion", {})
        // Another answer still waits when the browser closes.
        yield* ask()
        yield* connection.send("Browser.close", {}).pipe(Effect.ignore)
        assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
      })
  )

  // On Windows the 500 ms bound does not hold for Chrome itself, whose first
  // call took 0.4 to 2.2 seconds on the device the patch measured. On a hosted
  // Windows runner the first call took 511 to 1746 ms and the second
  // 1774 ms, and once the page had not loaded when it was asked.
  it.effect.skipIf(hostedWindows)(
    "a BrowserContext without a Persona answers getClientCapabilities at once",
    () =>
      Effect.gen(function*() {
        const connection = yield* launch()
        const answers = yield* askIn(connection, yield* serveBlankPage())
        assert.isBelow(answers.firstMs, 500, "the first call")
        assert.isBelow(answers.secondMs, 1500, "the second call, a second after the first")
        assert.isBelow(answers.thirdMs, 500, "a call after both answered")
      })
  )
})
