// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import {
  Blocked,
  FetchRequest,
  ForbiddenTarget,
  HttpUrl,
  Internal,
  maxPageDepth,
  NavigationFailed,
  Timeout
} from "@xrio/contract"
import { CdpConnectionClosed, CdpProtocolError, CdpTargetGone, CdpTimeout, Page, Targets } from "@xrio/driver"
import { Cause, Clock, Effect, Exit, Fiber, Logger, Option, References, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
  autoModesFrom,
  browserFailureOf,
  checkRequest,
  type DiagnosisFailure,
  diagnosticError,
  diagnosticRetryVerdictOf,
  failedOnItsExit,
  madeBy,
  NoAnswer,
  notSetUp,
  pdfRefused,
  refusedPageOf,
  rendererCrashed,
  retryVerdictOf,
  screenshotRefused,
  verdictOf,
  withinTimeLimit
} from "../src/Fetcher.ts"
import * as Guard from "../src/Guard.ts"

const failure = (reason: string, requestSent = false) =>
  new Page.NavigationError({ url: "https://a.test/", reason, download: false, requestSent })

describe("failedOnItsExit", () => {
  it("is true for a failed TLS handshake or tunnel, which no site has read a request on", () => {
    for (
      const reason of [
        "net::ERR_SSL_PROTOCOL_ERROR",
        "net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH",
        "net::ERR_TUNNEL_CONNECTION_FAILED"
      ]
    ) {
      assert.isTrue(failedOnItsExit(failure(reason)), reason)
    }
  })

  it("is false once a request was sent or redirected, which a server may have read", () => {
    assert.isFalse(failedOnItsExit(failure("net::ERR_SSL_PROTOCOL_ERROR", true)))
    assert.isFalse(failedOnItsExit(failure("net::ERR_TUNNEL_CONNECTION_FAILED", true)))
  })

  it("is false for errors a site gives when it refuses a request it has read, and for any other", () => {
    for (
      const reason of [
        "net::ERR_CONNECTION_CLOSED",
        "net::ERR_CONNECTION_RESET",
        "net::ERR_EMPTY_RESPONSE",
        "net::ERR_NAME_NOT_RESOLVED",
        "net::ERR_ABORTED",
        "Only http and https URLs can be loaded"
      ]
    ) {
      assert.isFalse(failedOnItsExit(failure(reason)), reason)
    }
  })
})

/** A page closed because its frame's set-up took longer than its bound. */
const notSetUpFrame = new Targets.TargetNotSetUp({
  targetId: "F1",
  targetType: "iframe",
  pageId: "P1",
  reason: "timedOut",
  message: "Setting up the page's frame took longer than 30s, so the page is closed rather than run"
})

/** One of each of the browser's failures, as an attempt can end with them. */
const browserFailed = [
  new Page.PageCrashed({ url: "https://a.test/" }),
  notSetUpFrame,
  new CdpTargetGone({ method: "DOM.getDocument" }),
  new CdpConnectionClosed({ reason: "The browser closed the connection" })
]

describe("verdictOf", () => {
  it("is the Verdict of the page an attempt judged, a block's included", () => {
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: false })), "ok")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: true })), "ok")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "challenge", pdf: false })), "challenge")
  })

  it("is error for a page that could not be loaded, and timeout for one that did not answer", () => {
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_CONNECTION_RESET"))), "error")
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_SSL_PROTOCOL_ERROR", true))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new NavigationFailed({ message: "", reason: "ERR_UNSAFE_PORT" }))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new NoAnswer({ url: "https://a.test/" }))), "timeout")
  })

  it("is none for a PDF with no text, which every Mode reads alike, so that it counts against none", () => {
    assert.isUndefined(verdictOf(Exit.succeed({ verdict: "empty", pdf: true })))
  })

  it("is none for an attempt that tells nothing of its Site", () => {
    const download = new Page.NavigationError({
      url: "https://a.test/file.csv",
      reason: "net::ERR_ABORTED",
      download: true,
      requestSent: true
    })
    assert.isUndefined(verdictOf(Exit.fail(download)))
    assert.isUndefined(verdictOf(Exit.fail(failure("net::ERR_TUNNEL_CONNECTION_FAILED"))))
    assert.isUndefined(verdictOf(Exit.fail(new Internal({ message: "The browser did not answer in time" }))))
    // The browser's failures, not the site's.
    for (const failed of browserFailed) assert.isUndefined(verdictOf(Exit.fail(failed)), failed._tag)
    assert.isUndefined(verdictOf(Exit.interrupt()))
    // The Fetch's own time running out, or a turn that never came, is no attempt's answer.
    assert.isUndefined(verdictOf(Exit.fail(new Timeout({ message: "", timeoutMs: 1_000 }))))
  })
})

describe("retryVerdictOf", () => {
  it("is none for a PDF with no text, which every Mode reads alike, and a PDF's own Verdict otherwise", () => {
    assert.isUndefined(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: true })))
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "ok", pdf: true })), "ok")
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
  })

  it("is error for a page that failed on its Session's exit, which another exit can cure", () => {
    assert.strictEqual(retryVerdictOf(Exit.fail(failure("net::ERR_TUNNEL_CONNECTION_FAILED"))), "error")
    assert.strictEqual(retryVerdictOf(Exit.fail(failure("net::ERR_CONNECTION_RESET", true))), "error")
  })

  it("is the Verdict of a page, a block's included, and timeout for a page that did not answer", () => {
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
    assert.strictEqual(retryVerdictOf(Exit.succeed({ verdict: "captcha", pdf: false })), "captcha")
    assert.strictEqual(retryVerdictOf(Exit.fail(new NoAnswer({ url: "https://a.test/" }))), "timeout")
  })

  it("is none for an outcome no action can change: a file to download, a PDF that cannot be read, or the Engine's own failure", () => {
    const download = new Page.NavigationError({
      url: "https://a.test/file.csv",
      reason: "net::ERR_ABORTED",
      download: true,
      requestSent: true
    })
    assert.isUndefined(retryVerdictOf(Exit.fail(download)))
    assert.isUndefined(retryVerdictOf(Exit.fail(new Content.UnreadablePdf({ reason: "needsPassword", detail: "" }))))
    assert.isUndefined(retryVerdictOf(Exit.fail(new Internal({ message: "The browser did not answer in time" }))))
    assert.isUndefined(retryVerdictOf(Exit.interrupt()))
  })

  it("is none for the browser's failures, which a new Session meets instead, whatever the rules say", () => {
    for (const failed of browserFailed) assert.isUndefined(retryVerdictOf(Exit.fail(failed)), failed._tag)
  })
})

describe("browserFailureOf", () => {
  it("says how the browser failed an attempt: a crashed renderer, a target not set up or gone, a lost connection", () => {
    assert.deepStrictEqual(browserFailed.map((failed) => browserFailureOf(Cause.fail(failed))), [
      "its renderer crashed",
      "a target of its Session was not set up in time",
      "its page went away",
      "the browser's connection closed"
    ])
  })

  it("is none for a failure of the site's, of the Engine's own, or of a page that took its time", () => {
    // The Engine's own, though the browser's connection or a target's set-up is where it showed: a set-up that
    // failed rather than took too long, and a connection that closed on a defect in reading the browser's messages.
    const notSetUpFailed = new Targets.TargetNotSetUp({
      targetId: "F1",
      targetType: "iframe",
      pageId: "P1",
      reason: "failed",
      message: "Setting up the page's frame failed, so the page is closed rather than run"
    })
    const closedOnDefect = new CdpConnectionClosed({
      reason: "The connection stopped reading the browser's messages",
      defect: true
    })
    for (
      const failed of [
        failure("net::ERR_CONNECTION_RESET"),
        new NoAnswer({ url: "https://a.test/" }),
        new Blocked({ message: "refused", verdict: "blocked", status: 403, attempts: 1 }),
        new CdpProtocolError({ method: "DOM.getDocument", code: -32000, message: "No node found" }),
        new CdpTimeout({ method: "DOM.getDocument", timeoutMs: 30_000 }),
        new Page.DocumentKeptChanging({ message: "The document kept changing while it was read" }),
        new Internal({ message: "The browser did not answer in time" }),
        notSetUpFailed,
        closedOnDefect
      ]
    ) {
      assert.isUndefined(browserFailureOf(Cause.fail(failed)), failed._tag)
    }
    assert.isUndefined(browserFailureOf(Cause.interrupt()))
  })
})

describe("pdfRefused", () => {
  it("names why a PDF cannot be read, without the URL's query", () => {
    const url = "https://a.test/report.pdf?token=secret"
    const message = (reason: Content.UnreadablePdf["reason"]) =>
      pdfRefused(url, new Content.UnreadablePdf({ reason, detail: "Invalid PDF structure." })).message
    assert.deepStrictEqual([message("needsPassword"), message("damaged"), message("tooLarge")], [
      "https://a.test/report.pdf is a PDF that needs a password to open; Xrio reads PDFs anyone can open",
      "https://a.test/report.pdf is a PDF too damaged to read: Invalid PDF structure.",
      "https://a.test/report.pdf is a PDF too large to read"
    ])
    assert.strictEqual(
      pdfRefused(url, new Content.UnreadablePdf({ reason: "damaged", detail: "" }))._tag,
      "InvalidRequest"
    )
  })
})

describe("screenshotRefused", () => {
  it("refuses the request for a page that keeps going on during its captures, naming a whole page's resize event", () => {
    const url = "https://a.test/feed?token=secret"
    const page = screenshotRefused(url, "page")
    const viewport = screenshotRefused(url, "viewport")
    assert.deepStrictEqual([page._tag, viewport._tag], ["InvalidRequest", "InvalidRequest"])
    assert.deepStrictEqual([page.message, viewport.message], [
      "https://a.test/feed went on to another document during each capture of its Screenshot: drawing the whole page fires a resize event at it, which a viewport Screenshot does not",
      "https://a.test/feed went on to another document during each capture of its Screenshot"
    ])
  })
})

describe("notSetUp", () => {
  it("is a navigation that failed for want of a target's set-up, with the driver's reason", () => {
    const error = notSetUp(notSetUpFrame)
    assert.deepStrictEqual(
      [error._tag, error.reason, error.message],
      ["NavigationFailed", "TARGET_NOT_SET_UP", notSetUpFrame.message]
    )
  })
})

/** The message of the error for a page whose renderer crashed at `url`. */
const crashedAt = (url: string) => rendererCrashed(new Page.PageCrashed({ url })).message

describe("rendererCrashed", () => {
  it("names the document the page was at, its scheme kept and its query, fragment and credentials left out", () => {
    assert.deepStrictEqual(
      [
        crashedAt("https://user:secret@a.test/next?token=secret#part"),
        crashedAt("blob:https://a.test/0f6c1d2e?token=secret"),
        crashedAt("about:blank")
      ],
      [
        "The page's renderer crashed at https://a.test/next",
        "The page's renderer crashed at blob:https://a.test/0f6c1d2e",
        "The page's renderer crashed at about:blank"
      ]
    )
    assert.deepStrictEqual(
      [
        rendererCrashed(new Page.PageCrashed({ url: "https://a.test/" }))._tag,
        rendererCrashed(new Page.PageCrashed({ url: "https://a.test/" })).reason
      ],
      ["NavigationFailed", "PAGE_CRASHED"]
    )
  })
})

/** A request in `mode` with a wait condition. */
const waitingIn = (mode: string) =>
  Schema.decodeUnknownSync(FetchRequest)({ url: "http://127.0.0.1/", mode, waitFor: { type: "time", ms: 1_000 } })

/**
 * One error of each kind a diagnosis records with `diagnosticError`. A kind
 * added to `DiagnosisFailure` does not compile here until it has an example,
 * so the tests below reach it.
 */
const diagnosisFailures: { readonly [Tag in DiagnosisFailure["_tag"]]: Extract<DiagnosisFailure, { _tag: Tag }> } = {
  CdpProtocolError: new CdpProtocolError({ method: "DOM.getDocument", code: -32000, message: "No node found" }),
  CdpConnectionClosed: new CdpConnectionClosed({ reason: "The browser closed the connection" }),
  CdpTimeout: new CdpTimeout({ method: "DOM.getDocument", timeoutMs: 30_000 }),
  CdpTargetGone: new CdpTargetGone({ method: "DOM.getDocument" }),
  DocumentKeptChanging: new Page.DocumentKeptChanging({ message: "The document kept changing while it was read" }),
  UnreadableEvent: new Page.UnreadableEvent({ method: "Page.frameNavigated" }),
  PageCrashed: new Page.PageCrashed({ url: "https://a.test/" }),
  UnreadableContent: new Content.UnreadableContent({ reason: "the page's URL is not http or https" }),
  PageTooDeep: new Content.PageTooDeep({ maxDepth: 4096 }),
  PageTooManyElements: new Content.PageTooManyElements({ characters: 1022, maxElements: 517 }),
  InvalidSelector: new Page.InvalidSelector({ selector: "p[[" })
}

describe("diagnosticError", () => {
  it("gives every error a diagnosis can carry a message", () => {
    for (const [tag, error] of Object.entries(diagnosisFailures)) {
      assert.notStrictEqual(diagnosticError(error).message.trim(), "", tag)
    }
  })

  it("says of each error what a Fetch says of it, and a crashed renderer's reason", () => {
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(diagnosisFailures).map(([tag, error]) => [tag, diagnosticError(error)])),
      {
        CdpProtocolError: { type: "Internal", message: "The browser: No node found" },
        CdpConnectionClosed: { type: "Internal", message: "The browser: The browser closed the connection" },
        CdpTimeout: { type: "Internal", message: "The browser did not answer DOM.getDocument in time" },
        CdpTargetGone: { type: "Internal", message: "The browser: the page went away during DOM.getDocument" },
        DocumentKeptChanging: { type: "Internal", message: "The document kept changing while it was read" },
        UnreadableEvent: {
          type: "Internal",
          message: "The browser sent an event that could not be read: Page.frameNavigated"
        },
        PageCrashed: { type: "NavigationFailed", message: "PAGE_CRASHED" },
        UnreadableContent: {
          type: "Internal",
          message: "The page could not be read: the page's URL is not http or https"
        },
        PageTooDeep: {
          type: "InvalidRequest",
          message:
            "The page holds more than 4,096 elements open inside one another, more than Xrio parses, so no Format of it can be made"
        },
        PageTooManyElements: {
          type: "InvalidRequest",
          message:
            "The page makes more than 517 elements from its 1,022 characters, one for each two characters and 6, more than Xrio parses, so no Format of it can be made"
        },
        InvalidSelector: { type: "InvalidRequest", message: "The browser cannot read the selector p[[" }
      }
    )
  })
})

describe("checkRequest", () => {
  it.effect("names a URL the Guard refuses without its query, which can hold a token, keeping it whole in url", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: [] })
      const request = Schema.decodeUnknownSync(FetchRequest)({ url: "http://127.0.0.1/admin?token=s3cret#part" })
      const error = yield* Effect.flip(checkRequest(request, guard))
      assert.instanceOf(error, ForbiddenTarget)
      assert.match(error.message, /^The Guard refuses http:\/\/127\.0\.0\.1\/admin: /)
      assert.notInclude(error.message, "s3cret")
      assert.strictEqual(error.url, request.url)
    }))

  it.effect("refuses a wait condition in http Mode, which renders nothing to wait for", () =>
    Effect.gen(function*() {
      const guard = yield* Guard.make({ allow: ["127.0.0.1"] })
      const error = yield* Effect.flip(checkRequest(waitingIn("http"), guard))
      assert.deepStrictEqual([error._tag, error.message], [
        "InvalidRequest",
        "A wait condition needs a Mode that renders the page, and http renders nothing: use auto, headless or headed"
      ])
      for (const mode of ["auto", "headless", "headed"]) yield* checkRequest(waitingIn(mode), guard)
    }))
})

describe("autoModesFrom", () => {
  it("escalates up to headed where a headed Session's windows stay out of sight, and up to headless elsewhere", () => {
    assert.deepStrictEqual(autoModesFrom("http", true), ["http", "headless", "headed"])
    assert.deepStrictEqual(autoModesFrom("headless", true), ["headless", "headed"])
    assert.deepStrictEqual(autoModesFrom("headed", true), ["headed"])
    assert.deepStrictEqual(autoModesFrom("http", false), ["http", "headless"])
    assert.deepStrictEqual(autoModesFrom("headless", false), ["headless"])
    // A pin to headed is honored there too, alone.
    assert.deepStrictEqual(autoModesFrom("headed", false), ["headed"])
  })
})

describe("diagnosticRetryVerdictOf", () => {
  it("is the Verdict of a diagnosed page, and error for one that could not be loaded", () => {
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "blocked" })), "blocked")
    const failed = { type: "NavigationFailed" as const, message: "ERR_CONNECTION_RESET" }
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error: failed })), "error")
  })

  it("is none for the browser's failure, which a new Session meets instead, whatever the rules say", () => {
    const error = { type: "NavigationFailed" as const, message: "PAGE_CRASHED" }
    const exit = Exit.succeed({ verdict: "error" as const, error, browserFailure: "its renderer crashed" })
    assert.isUndefined(diagnosticRetryVerdictOf(exit))
  })

  it("is none for what ends a diagnosis: a file to download, the Engine's own failure", () => {
    for (
      const error of [
        { type: "InvalidRequest" as const, message: "ERR_ABORTED" },
        // A target whose set-up failed, rather than took too long, which is not the browser's failure.
        { type: "NavigationFailed" as const, message: notSetUp(notSetUpFrame).reason },
        { type: "Internal" as const, message: "The browser did not answer in time" }
      ]
    ) {
      assert.isUndefined(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error })), error.message)
    }
    assert.isUndefined(diagnosticRetryVerdictOf(Exit.fail(new Internal({ message: "" }))))
  })
})

/** How a load that takes `ms` milliseconds, settling on `settled` in turn first, ends within one second. */
const endOf = (ms: number, ...settled: ReadonlyArray<Blocked | undefined>) =>
  Effect.gen(function*() {
    const fiber = yield* withinTimeLimit(
      1_000,
      (settle) => Effect.forEach(settled, settle).pipe(Effect.andThen(Effect.sleep(ms)), Effect.as("loaded"))
    ).pipe(Effect.exit, Effect.forkChild)
    yield* TestClock.adjust(2_000)
    return yield* Fiber.join(fiber)
  })

describe("withinTimeLimit", () => {
  const refusal = { message: "refused", verdict: "captcha", status: 200, attempts: 2 } as const
  const refused = new Blocked(refusal)
  const withPage = new Blocked({ ...refusal, page: { url: "https://a.test/", markdown: "# Listings" } })

  it.effect("returns what the load gives in time, whatever it settled on", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* endOf(500, refused), Exit.succeed("loaded"))
    }))

  it.effect("fails with Timeout when the time runs out before the load settled on a block", () =>
    Effect.gen(function*() {
      const ended = yield* endOf(1_500)
      const error = Exit.isFailure(ended) ? Option.getOrUndefined(Exit.findErrorOption(ended)) : undefined
      assert.instanceOf(error, Timeout)
    }))

  it.effect("fails with the last block the load settled on when the time runs out after, as while its Sessions close", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* endOf(1_500, refused), Exit.fail(refused))
      assert.deepStrictEqual(yield* endOf(1_500, refused, withPage), Exit.fail(withPage))
    }))

  it.effect("fails with the block it settled on whatever the load then fails with, a defect included", () =>
    Effect.gen(function*() {
      const failing = (after: Effect.Effect<never, Internal>, settleFirst: boolean) =>
        withinTimeLimit(1_000, (settle) => (settleFirst ? settle(refused) : Effect.void).pipe(Effect.andThen(after)))
          .pipe(Effect.exit)
      const internal = new Internal({ message: "The browser stopped answering" })
      assert.deepStrictEqual(yield* failing(Effect.fail(internal), true), Exit.fail(refused))
      assert.deepStrictEqual(yield* failing(Effect.die(Object.create(null)), true), Exit.fail(refused))
      // Before the load settled on a block, its failure is its own.
      assert.deepStrictEqual(yield* failing(Effect.fail(internal), false), Exit.fail(internal))
      // A block of the load's own, as with its page, is the one it ends with.
      const ended = yield* withinTimeLimit(
        1_000,
        (settle) => settle(refused).pipe(Effect.andThen(Effect.fail(withPage)))
      )
        .pipe(Effect.exit)
      assert.deepStrictEqual(ended, Exit.fail(withPage))
    }))

  it.effect("fails with Timeout when the load unsettled its block before the time ran out, as a new attempt does", () =>
    Effect.gen(function*() {
      const ended = yield* endOf(1_500, refused, undefined)
      const error = Exit.isFailure(ended) ? Option.getOrUndefined(Exit.findErrorOption(ended)) : undefined
      assert.instanceOf(error, Timeout)
    }))
})

describe("refusedPageOf", () => {
  const url = "https://a.test/listings"
  const html = "<!DOCTYPE html><title>Listings</title><h1>Listings</h1><p>Three rooms by the river.</p>"

  /** A refused page as an attempt judged it, read in this process, as with `contentWorkers: 0`. */
  const refused = Effect.gen(function*() {
    const content = yield* Content.Content
    const inspected = yield* content.inspect({ html, url }, { mode: "headless" })
    return { url, status: 200, verdict: "captcha" as const, inspected, rawHtml: html, pdf: false }
  })
  const request = new FetchRequest({
    url: Schema.decodeSync(HttpUrl)(url),
    formats: ["markdown"],
    blockedPage: true
  })

  it.effect("carries the page in the request's Formats when they are made by the cutoff", () =>
    Effect.gen(function*() {
      const { page } = yield* refusedPageOf(request, yield* refused, (yield* Clock.currentTimeMillis) + 60_000)
      assert.include(page?.markdown ?? "", "Three rooms by the river.")
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("leaves out a page whose cutoff has passed", () =>
    Effect.gen(function*() {
      const { page } = yield* refusedPageOf(request, yield* refused, (yield* Clock.currentTimeMillis) - 1)
      assert.isUndefined(page)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("leaves out a page too deep to read into its Formats, and logs why", () =>
    Effect.gen(function*() {
      const content = yield* Content.Content
      // A refusal in http Mode whose <noscript> holds an element it never
      // closes: read for its Verdict, with scripting on, the <noscript> is
      // text, and the page nests within the bound; read again for its
      // Formats, with scripting off, its element holds the rest, one level
      // past the bound.
      const deep = `<!DOCTYPE html><title>Refused</title><noscript><div></noscript>${"<div>".repeat(maxPageDepth - 2)}`
      const inspected = yield* content.inspect({ html: deep, url }, { mode: "http" })
      const tooDeep = { url, status: 403, verdict: "blocked" as const, inspected, rawHtml: deep, pdf: false }
      const reasons: Array<unknown> = []
      const logger = Logger.make((options) => {
        reasons.push(options.fiber.getRef(References.CurrentLogAnnotations)["reason"])
      })
      const { page: carried } = yield* refusedPageOf(request, tooDeep, (yield* Clock.currentTimeMillis) + 60_000).pipe(
        Effect.provide(Logger.layer([logger]))
      )
      assert.isUndefined(carried)
      assert.deepStrictEqual(reasons, [
        `it could not be read into its Formats: it holds more than ${
          maxPageDepth.toLocaleString("en-US")
        } elements open inside one another`
      ])
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))

  it.effect("carries no page of a response that was no page", () =>
    Effect.gen(function*() {
      const noPage = { ...(yield* refused), noPage: true as const }
      const { page } = yield* refusedPageOf(request, noPage, (yield* Clock.currentTimeMillis) + 60_000)
      assert.isUndefined(page)
    }).pipe(Effect.scoped, Effect.provide(Content.layer)))
})

/**
 * Holds this thread for `ms` milliseconds, as a page read on the Engine's
 * thread does, and gives "made"; `began` records that it began.
 */
const holdingTheThread = (ms: number, began: { value: boolean }) =>
  Effect.sync(() => {
    began.value = true
    const until = Date.now() + ms
    while (Date.now() < until) {
      // Nothing else runs on this thread meanwhile, the deadline's timer included.
    }
    return "made"
  })

/** What `madeBy` gives of work that takes `ms` milliseconds, with a deadline one second away. */
const madeIn = (ms: number) =>
  Effect.gen(function*() {
    const deadline = (yield* Clock.currentTimeMillis) + 1_000
    const fiber = yield* madeBy(deadline, Effect.sleep(ms).pipe(Effect.as("made"))).pipe(Effect.forkChild)
    yield* TestClock.adjust(2_000)
    return yield* Fiber.join(fiber)
  })

describe("madeBy", () => {
  it.effect("gives what is made by the deadline", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* madeIn(500), Option.some("made"))
    }))

  it.effect("gives none of work the deadline cuts off", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* madeIn(1_500), Option.none())
    }))

  it.effect("begins no work when no time is left", () =>
    Effect.gen(function*() {
      let began = false
      const made = yield* madeBy(
        yield* Clock.currentTimeMillis,
        Effect.sync(() => {
          began = true
        })
      )
      assert.deepStrictEqual([made, began], [Option.none(), false])
    }))

  it.live("gives none of work that holds the thread past the deadline and ends before its timer fires", () =>
    Effect.gen(function*() {
      const began = { value: false }
      // A deadline far enough off that the work begins before it, however late this test runs.
      const made = yield* madeBy((yield* Clock.currentTimeMillis) + 200, holdingTheThread(400, began))
      assert.deepStrictEqual([made, began.value], [Option.none(), true])
    }))
})
