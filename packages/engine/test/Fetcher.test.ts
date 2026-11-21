// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Content } from "@xrio/content"
import { Blocked, FetchRequest, ForbiddenTarget, Internal, NavigationFailed, Timeout } from "@xrio/contract"
import { CdpConnectionClosed, CdpProtocolError, CdpTargetGone, CdpTimeout, Page, Targets } from "@xrio/driver"
import { Effect, Exit, Schema } from "effect"
import {
  autoModesFrom,
  checkRequest,
  type DiagnosisFailure,
  diagnosticError,
  diagnosticRetryVerdictOf,
  failedOnItsExit,
  NoAnswer,
  notSetUp,
  pdfRefused,
  rendererCrashed,
  retryVerdictOf,
  screenshotRefused,
  verdictOf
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

describe("verdictOf", () => {
  it("is the Verdict of the page an attempt judged, a block's included", () => {
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: false })), "ok")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "empty", pdf: false })), "empty")
    assert.strictEqual(verdictOf(Exit.succeed({ verdict: "ok", pdf: true })), "ok")
    const blocked = new Blocked({ message: "refused", verdict: "challenge", attempts: 1 })
    assert.strictEqual(verdictOf(Exit.fail(blocked)), "challenge")
  })

  it("is error for a page that could not be loaded or crashed, and timeout for one that did not answer", () => {
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_CONNECTION_RESET"))), "error")
    assert.strictEqual(verdictOf(Exit.fail(failure("net::ERR_SSL_PROTOCOL_ERROR", true))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new NavigationFailed({ message: "", reason: "ERR_UNSAFE_PORT" }))), "error")
    assert.strictEqual(verdictOf(Exit.fail(new Page.PageCrashed({ url: "https://a.test/" }))), "error")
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
    // The browser's failure, not the site's.
    assert.isUndefined(verdictOf(Exit.fail(notSetUpFrame)))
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
    const blocked = new Blocked({ message: "refused", verdict: "captcha", attempts: 1 })
    assert.strictEqual(retryVerdictOf(Exit.fail(blocked)), "captcha")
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
  it("is the Verdict of a diagnosed page, and error for one that could not be loaded or crashed", () => {
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "blocked" })), "blocked")
    const failed = { type: "NavigationFailed" as const, message: "ERR_CONNECTION_RESET" }
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error: failed })), "error")
    const crashed = { type: "NavigationFailed" as const, message: "PAGE_CRASHED" }
    assert.strictEqual(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error: crashed })), "error")
  })

  it("is none for what ends a diagnosis: a target not set up, a file to download, the Engine's own failure", () => {
    for (
      const error of [
        { type: "NavigationFailed" as const, message: notSetUp(notSetUpFrame).reason },
        { type: "InvalidRequest" as const, message: "ERR_ABORTED" },
        { type: "Internal" as const, message: "The browser did not answer in time" }
      ]
    ) {
      assert.isUndefined(diagnosticRetryVerdictOf(Exit.succeed({ verdict: "error", error })), error.message)
    }
    assert.isUndefined(diagnosticRetryVerdictOf(Exit.fail(new Internal({ message: "" }))))
  })
})
