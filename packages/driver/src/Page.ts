// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Duration, Effect, Exit, Option, Ref, Schema, Scope, Stream } from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import type { CdpSessionId, Channel, EventMessage } from "./Connection.ts"
import { CdpConnectionClosed } from "./Errors.ts"
import type { Network, Page as PageDomain, Target } from "./generated/protocol.ts"
import { releaseOnFailure } from "./Scopes.ts"

/** A page: a browser tab in a BrowserContext, attached for control. Its channel reaches the page. */
export interface Page extends Channel {
  readonly targetId: Target.TargetID
  readonly cdpSessionId: CdpSessionId
}

/** The browser could not load the page at all, for example because the host does not exist. */
export class NavigationError extends Schema.TaggedError<NavigationError>()("NavigationError", {
  url: Schema.String,
  /** The browser's network error, such as `net::ERR_NAME_NOT_RESOLVED`, or why the URL was refused. */
  reason: Schema.String,
  /** Whether the response was a file to download rather than a page. */
  download: Schema.Boolean,
  /**
   * Whether a server may have read a request of the navigation before it
   * failed: the browser reported sending one, which it does only on a
   * connection whose TLS handshake has completed, or a redirect led the
   * navigation on, the browser's own included, such as an upgrade to HTTPS.
   */
  requestSent: Schema.Boolean
}) {}

/** The page's renderer process crashed while it loaded. */
export class PageCrashed extends Schema.TaggedError<PageCrashed>()("PageCrashed", {
  url: Schema.String
}) {}

/** Where a navigation ended, and how far the page got. */
export interface Navigation {
  /** The page's URL after every redirect, scripted ones included. */
  readonly url: string
  /**
   * The HTTP response of the page's document. Absent when no response arrived
   * in time, or for documents without one.
   */
  readonly response?: Network.Response
  /** Whether the page's load event fired. */
  readonly loaded: boolean
  /** Whether the network went quiet: at most two connections for half a second, as Chrome measures it. */
  readonly networkQuiet: boolean
  /**
   * Whether the document is the browser's own error page, which it shows for
   * an HTTP error without a body: the response is the site's, the document is
   * not. The URL is still the site's.
   */
  readonly errorPage: boolean
}

/** How to navigate to a page, and how long to wait for it. */
export interface NavigateOptions {
  /**
   * How long the whole navigation may take: reaching the server, loading the
   * page and the network going quiet. When the time is up, the navigation
   * returns what the page has reached. A navigation the browser fails within
   * that time fails with its reason, even when reading the browser's reports
   * of its requests takes it past the time: that reading sends three more
   * commands, each with the connection's usual 30-second limit. Should one of
   * them fail, as when the browser stops answering, the navigation fails with
   * that command's error instead.
   */
  readonly maxWait: Duration.Input
  /**
   * What ends the wait: by default the wait rule, the page's `load` event and
   * then the network going quiet; or `load` alone, for a page whose content
   * is its own document, such as a short text answer.
   */
  readonly until?: "load" | "networkQuiet"
  /**
   * The page the navigation arrives from. The request's `Referer` and the
   * page's `document.referrer` hold what `referrerPolicy` keeps of it, by
   * default Chrome's: the origin alone for another origin, the whole URL for
   * the same origin, and nothing for an http page from an https one. In a
   * Session of Xrio Browser, a navigation to an http or https page from an
   * http or https referrer starts from the referring page: its requests carry
   * the `Sec-Fetch-Site` of a visit from that page. In a tab that has shown
   * only the blank page it opened with, as one from `open` has, the page
   * takes that blank page's place, as a link opened in a new tab does. Any
   * other Chrome, and Xrio Browser's regular profile, send the referrer with
   * `Sec-Fetch-Site: none`, which neither a click on a link nor the link
   * opened in a new tab sends.
   */
  readonly referrer?: string
  /**
   * The referring page's referrer policy, which a link on that page follows
   * unless it sets one of its own: `origin` sends the referrer's origin
   * alone, to an http page too. Without one, Chrome's default.
   */
  readonly referrerPolicy?: PageDomain.ReferrerPolicy
}

/**
 * Opens a page in a BrowserContext and attaches to it. Closing the scope
 * closes the page; if opening fails, the page is closed before the error
 * returns.
 *
 * Only the Page, Network and Inspector domains are enabled, to follow
 * navigations and notice crashes. None of them changes anything a page can
 * observe, unlike the Runtime domain, which is never enabled.
 */
export const open = Effect.fn("Page.open")(function*(browserContext: BrowserContext) {
  return yield* releaseOnFailure(Effect.gen(function*() {
    const { connection } = browserContext
    const { targetId } = yield* Effect.acquireRelease(
      connection.send("Target.createTarget", { url: "about:blank", browserContextId: browserContext.id }),
      (created) => Effect.ignore(connection.send("Target.closeTarget", { targetId: created.targetId }))
    )
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page: Page = { targetId, cdpSessionId: sessionId, ...connection.attached(sessionId) }
    yield* page.send("Page.enable")
    yield* page.send("Page.setLifecycleEventsEnabled", { enabled: true })
    // Response bodies are never read, so the browser keeps none in memory.
    yield* page.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
    yield* page.send("Inspector.enable")
    return page
  }))
})

const navigationEvents = [
  "Page.lifecycleEvent",
  "Page.frameNavigated",
  "Network.responseReceived",
  "Inspector.targetCrashed"
] as const
type NavigationEvent = EventMessage<(typeof navigationEvents)[number]>

/** What a navigation has reached so far, for the main frame's current document. */
interface Progress {
  readonly frameId: PageDomain.FrameId
  readonly loaderId: Network.LoaderId
  readonly url: string
  /** The lifecycle events of the current document, such as "load". */
  readonly lifecycle: ReadonlySet<string>
  /** Document responses of the main frame, by the document they loaded. */
  readonly responses: ReadonlyMap<Network.LoaderId, Network.Response>
  /** Whether the current document is the browser's own error page. */
  readonly errorPage: boolean
  readonly crashed: boolean
}

/** Moves to a new document of the main frame, which starts its lifecycle over. */
const toDocument = (progress: Progress, loaderId: Network.LoaderId, url: string, errorPage: boolean): Progress =>
  loaderId === progress.loaderId
    ? { ...progress, url, errorPage }
    : { ...progress, loaderId, url, errorPage, lifecycle: new Set() }

const advance = (progress: Progress, item: NavigationEvent): Progress => {
  if (item.method === "Inspector.targetCrashed") return { ...progress, crashed: true }
  if (item.method === "Page.lifecycleEvent") {
    const event = item.params
    if (event.frameId !== progress.frameId) return progress
    // "init" starts a new document, possibly before its frameNavigated.
    const current = event.name === "init" ? toDocument(progress, event.loaderId, progress.url, false) : progress
    if (event.loaderId !== current.loaderId) return current
    return { ...current, lifecycle: new Set([...current.lifecycle, event.name]) }
  }
  if (item.method === "Page.frameNavigated") {
    const { frame } = item.params
    if (frame.id !== progress.frameId) return progress
    // The browser's own error page has an address of its own,
    // chrome-error://chromewebdata/, and names the site's as unreachable.
    return frame.unreachableUrl === undefined
      ? toDocument(progress, frame.loaderId, frame.url, false)
      : toDocument(progress, frame.loaderId, frame.unreachableUrl, true)
  }
  const event = item.params
  if (event.type !== "Document" || event.frameId !== progress.frameId) return progress
  return { ...progress, responses: new Map([...progress.responses, [event.loaderId, event.response]]) }
}

const isSettled = (progress: Progress, until: "load" | "networkQuiet"): boolean =>
  progress.lifecycle.has("load") && (until === "load" || progress.lifecycle.has("networkAlmostIdle"))

const toNavigation = (progress: Progress): Navigation => {
  const response = progress.responses.get(progress.loaderId)
  return {
    url: progress.url,
    ...(response === undefined ? {} : { response }),
    loaded: progress.lifecycle.has("load"),
    networkQuiet: progress.lifecycle.has("networkAlmostIdle"),
    errorPage: progress.errorPage
  }
}

const isWebUrl = (url: string): boolean => {
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:")
}

/**
 * Chrome's answer to an HTTP error with an empty body: it shows its own error
 * page instead. The response still arrived, so the navigation carries it.
 */
const emptyHttpError = "net::ERR_HTTP_RESPONSE_CODE_FAILURE"

/**
 * How many tasks of Chrome's main thread bring in its report of a request it
 * wrote, all at the ordinary priority. The first, which takes the browser's
 * copy of the request's DevTools channel, is queued when the request is made,
 * before it goes out; each later one is queued by the one before: the network
 * service's copy of that channel, then the report on it. A navigation's
 * failure arrives at a higher priority and queues its handling, which answers
 * `Page.navigate`, at the ordinary priority: behind the first task, but not
 * necessarily behind the two queued after it. So Chrome can answer before it
 * reports the navigation's request. Counting all three does not rely on the
 * first having run by then.
 */
const reportTasks = 3

/**
 * Navigates the page and waits for it to load and the network to go quiet,
 * following redirects, scripted ones included, to the final document, for at
 * most `maxWait`, or for a failed navigation as `maxWait` describes. A page
 * that answers with an HTTP error is a navigation with that response. Fails
 * when the browser cannot load the page at all, when the page crashes, and
 * for URLs other than http and https, which could read local files or run
 * script in the page.
 */
export const navigate = Effect.fn("Page.navigate")(function*(page: Page, url: string, options: NavigateOptions) {
  if (!isWebUrl(url)) {
    return yield* new NavigationError({
      url,
      reason: "Only http and https URLs can be loaded",
      download: false,
      requestSent: false
    })
  }
  // Scoped, so that the subscription ends when the navigation does.
  return yield* Effect.scoped(Effect.gen(function*() {
    // One subscription, so that events arrive in the browser's order, made
    // before navigating, so that none is missed.
    const events = yield* page.listenAll(navigationEvents)
    // The page's requests, and its reports of those it sent: for a navigation
    // that fails, until the browser has reported each of the navigation's own
    // requests, which tells whether one reached a server; otherwise up to the
    // browser's answer.
    const requestsScope = yield* Scope.fork(yield* Scope.Scope)
    const requests = yield* page.listenAll(["Network.requestWillBeSent", "Network.requestWillBeSentExtraInfo"]).pipe(
      Scope.provide(requestsScope)
    )
    const until = options.until ?? "networkQuiet"
    const startedAt = yield* Clock.currentTimeMillis

    // Bounded by `maxWait`, not by a timeout of its own.
    const { referrer, referrerPolicy } = options
    const answer = yield* page.send(
      "Page.navigate",
      {
        url,
        ...(referrer === undefined ? {} : { referrer }),
        ...(referrerPolicy === undefined ? {} : { referrerPolicy })
      },
      { timeout: Duration.infinity }
    ).pipe(
      Effect.timeoutOption(options.maxWait)
    )
    if (Option.isNone(answer)) {
      // The server never answered: stop the navigation, so that the page does
      // not change after it has been given up.
      yield* Effect.ignore(page.send("Page.stopLoading"))
      const navigation: Navigation = { url, loaded: false, networkQuiet: false, errorPage: false }
      return navigation
    }
    const started = answer.value
    const failure = started.errorText ?? ""
    if (failure !== "" && failure !== emptyHttpError) {
      // Past `maxWait` if need be, since the browser has answered already. A
      // command the browser answers itself waits behind every task queued
      // before it at the ordinary priority, so each answer means at least one
      // more of a report's tasks has run: after one per task, the browser has
      // reported every request of the navigation it wrote.
      for (let task = 0; task < reportTasks; task++) yield* page.send("Browser.getVersion")
      yield* Scope.close(requestsScope, Exit.void)
      // The navigation's own request has the loader's id.
      const sent = requests.pipe(
        Stream.filter((event) =>
          event.method === "Network.requestWillBeSentExtraInfo"
            ? event.params.requestId === started.loaderId
            : event.params.loaderId === started.loaderId && event.params.redirectResponse !== undefined
        )
      )
      return yield* new NavigationError({
        url,
        reason: failure,
        download: started.isDownload === true,
        requestSent: Option.isSome(yield* Stream.runHead(sent))
      })
    }
    yield* Scope.close(requestsScope, Exit.void)
    // Without a loader, the navigation stayed within the document, such as to an anchor.
    if (started.loaderId === undefined) {
      const navigation: Navigation = { url, loaded: true, networkQuiet: true, errorPage: false }
      return navigation
    }

    // What is left of `maxWait` once the browser has answered.
    const left = Duration.toMillis(options.maxWait) - ((yield* Clock.currentTimeMillis) - startedAt)
    const progress = yield* Ref.make<Progress>({
      frameId: started.frameId,
      loaderId: started.loaderId,
      url,
      lifecycle: new Set(),
      responses: new Map(),
      errorPage: false,
      crashed: false
    })
    const settled = yield* Effect.gen(function*() {
      yield* events.pipe(
        Stream.mapEffect((item) => Ref.updateAndGet(progress, (current) => advance(current, item))),
        Stream.takeUntil((current) => current.crashed || isSettled(current, until)),
        Stream.runDrain
      )
      const reached = yield* Ref.get(progress)
      if (reached.crashed) return yield* new PageCrashed({ url })
      // The events end before the page settles only when the connection closes.
      if (!isSettled(reached, until)) {
        return yield* new CdpConnectionClosed({ reason: "The connection closed while the page was loading" })
      }
      return toNavigation(reached)
    }).pipe(Effect.timeoutOption(Duration.millis(Math.max(0, left))))
    return Option.isSome(settled) ? settled.value : toNavigation(yield* Ref.get(progress))
  }))
})

/**
 * The page's current HTML, as the browser has built it. Read through the DOM
 * domain, so no script runs in the page.
 *
 * The content of every shadow root the page created, open or closed, is
 * included as a `<template shadowrootmode>` element inside its host, the
 * markup of declarative shadow DOM: pages built from web components keep
 * their text there. The browser's own shadow roots, such as a video's
 * controls, are never included.
 */
export const content = Effect.fn("Page.content")(function*(page: Page) {
  const read = Effect.gen(function*() {
    const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
    const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId: root.nodeId, includeShadowDOM: true })
    return outerHTML
  })
  // A navigation between the two commands invalidates the node; reading
  // again gets the new document.
  return yield* read.pipe(Effect.retry({ times: 2, while: (error) => error._tag === "CdpProtocolError" }))
})

/**
 * Watches the main document until the calling scope closes. Its snapshot
 * pairs the current frame's loader with that loader's response, including
 * redirects that happen after `navigate` returns. No script runs in the page.
 */
export const observeDocument = Effect.fn("Page.observeDocument")(function*(page: Page) {
  const events = yield* page.listenAll([
    ...navigationEvents,
    "Network.requestWillBeSent",
    "Network.loadingFailed"
  ])
  const { frameTree: { frame } } = yield* page.send("Page.getFrameTree")
  const progress = yield* Ref.make<Progress>({
    frameId: frame.id,
    loaderId: frame.loaderId,
    url: frame.url,
    lifecycle: new Set(),
    responses: new Map(),
    errorPage: frame.unreachableUrl !== undefined,
    crashed: false
  })
  const documentRequests = new Map<Network.RequestId, Network.LoaderId>()
  const failures = new Map<Network.LoaderId, string>()
  yield* events.pipe(
    Stream.runForEach((item) => {
      if (item.method === "Network.requestWillBeSent") {
        if (item.params.type === "Document" && item.params.frameId === frame.id) {
          documentRequests.set(item.params.requestId, item.params.loaderId)
        }
        return Effect.void
      }
      if (item.method === "Network.loadingFailed") {
        const loaderId = documentRequests.get(item.params.requestId)
        if (loaderId !== undefined && !item.params.canceled && item.params.errorText !== emptyHttpError) {
          failures.set(loaderId, item.params.errorText)
        }
        return Effect.void
      }
      return Ref.update(progress, (current) => advance(current, item))
    }),
    Effect.forkScoped
  )
  return Effect.fn("Page.documentSnapshot")(function*() {
    const { frameTree: { frame: currentFrame } } = yield* page.send("Page.getFrameTree")
    // Replies and event reduction run in separate fibers. Give an already
    // queued response time to reach the observer; absence stays explicit.
    let current = yield* Ref.get(progress)
    if (isWebUrl(currentFrame.url)) {
      for (let pending = 0; pending < 100; pending++) {
        if (current.responses.has(currentFrame.loaderId) || failures.has(currentFrame.loaderId)) break
        yield* Effect.sleep("1 millis")
        current = yield* Ref.get(progress)
      }
    }
    if (current.crashed) return yield* new PageCrashed({ url: current.url })
    const reached = toDocument(
      current,
      currentFrame.loaderId,
      currentFrame.unreachableUrl ?? currentFrame.url,
      currentFrame.unreachableUrl !== undefined
    )
    return {
      ...toNavigation(reached),
      loaderId: reached.loaderId,
      networkError: failures.get(reached.loaderId)
    }
  })
})

/**
 * The responses to the page's documents, from now until the calling scope
 * closes; start watching before navigating. Each comes once, as its headers
 * arrive, before its page has loaded: the response a document's request
 * gets after its redirects, for the navigation and for every document the
 * page goes on to, scripted ones included. Frames' documents are left out.
 */
export const observeDocumentResponses = Effect.fn("Page.observeDocumentResponses")(function*(page: Page) {
  const responses = yield* page.listen("Network.responseReceived")
  return responses.pipe(
    // A page target's main frame has the target's id.
    Stream.filter((event) => event.type === "Document" && event.frameId === page.targetId),
    Stream.map((event) => event.response)
  )
})

/**
 * Tracks main-frame requests on the attached target until the scope closes. The
 * returned wait requires zero requests for 500 ms, within its budget. Start
 * tracking before navigation so requests already in flight are counted.
 * Child frames and workers are not tracked. A cross-site frame's navigation
 * starts on the parent channel but completes on its own, so counting that
 * request here would leave a completed navigation in flight forever.
 */
export const observeNetwork = Effect.fn("Page.observeNetwork")(function*(page: Page) {
  const events = yield* page.listenAll([
    "Network.requestWillBeSent",
    "Network.loadingFinished",
    "Network.loadingFailed"
  ])
  const { frameTree: { frame } } = yield* page.send("Page.getFrameTree")
  const state = yield* Ref.make({ requests: new Set<string>(), quietSince: yield* Clock.currentTimeMillis })
  yield* events.pipe(
    Stream.runForEach((item) =>
      Effect.gen(function*() {
        const now = yield* Clock.currentTimeMillis
        yield* Ref.update(state, (current) => {
          const requests = new Set(current.requests)
          if (item.method === "Network.requestWillBeSent") {
            if (item.params.frameId !== frame.id) return current
            requests.add(item.params.requestId)
          } else {
            if (!requests.delete(item.params.requestId)) return current
          }
          return { requests, quietSince: requests.size === 0 ? now : current.quietSince }
        })
      })
    ),
    Effect.forkScoped
  )
  return Effect.fn("Page.waitForNetworkQuiet")(function*(maxWait: Duration.Input) {
    return yield* Effect.gen(function*() {
      while (true) {
        const current = yield* Ref.get(state)
        const now = yield* Clock.currentTimeMillis
        if (current.requests.size === 0 && now - current.quietSince >= 500) return true
        yield* Effect.sleep("50 millis")
      }
    }).pipe(Effect.timeoutOption(maxWait), Effect.map(Option.isSome))
  })
})

/** Whether a selector has an attached node in the current document. */
export const hasSelector = Effect.fn("Page.hasSelector")(function*(page: Page, selector: string) {
  const query = Effect.gen(function*() {
    const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    return nodeId !== 0
  })
  return yield* query.pipe(Effect.retry({ times: 2, while: (error) => error._tag === "CdpProtocolError" }))
})

/** A JPEG of the viewport, as base64; capture is bounded by ten seconds. */
export const screenshot = Effect.fn("Page.screenshot")(function*(page: Page) {
  const { data } = yield* page.send("Page.captureScreenshot", {
    format: "jpeg",
    quality: 70,
    captureBeyondViewport: false
  }, { timeout: Duration.seconds(10) })
  return data
})
