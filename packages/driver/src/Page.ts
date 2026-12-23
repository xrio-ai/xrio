// SPDX-License-Identifier: AGPL-3.0-only
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Option,
  Ref,
  Result,
  Schedule,
  Schema,
  Scope,
  Stream
} from "effect"
import { type BrowserContext, navigateThrough } from "./BrowserContext.ts"
import type { CdpSessionId, Channel, EventMessage, SendOptions } from "./Connection.ts"
import { acquireMade, defaultTimeout, MessageBytes } from "./Connection.ts"
import type { CdpConnectionClosed, CdpError, CdpMessageTooLarge, CdpProtocolError, CdpTargetGone } from "./Errors.ts"
import { checkedFrom } from "./Framing.ts"
import type { DOM, Fetch, IO, Network, Page as PageDomain, Target } from "./generated/protocol.ts"
import { nowMs, sleepUntil } from "./HandClock.ts"
import * as Png from "./Png.ts"
import * as RequestCount from "./RequestCount.ts"
import { releaseOnFailure } from "./Scopes.ts"
import { setUpCommand, type Targets } from "./Targets.ts"
import * as WholePage from "./WholePage.ts"

/** A page: a browser tab in a BrowserContext, attached for control. Its channel reaches the page. */
export interface Page extends Channel {
  /**
   * What it is, as the DevTools Protocol names it: a page, so that a target
   * of another type, such as a frame's or a worker's the driver follows,
   * is never taken for one.
   */
  readonly type: "page"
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
  requestSent: Schema.Boolean,
  /** The navigation's loader, when the browser started one: its document's, and its response's request's. */
  loaderId: Schema.optional(Schema.String)
}) {}

/**
 * The browser loaded a held navigation's page instead of holding its
 * response at the DevTools Fetch domain, as it was asked to: Xrio's failure,
 * not the network's.
 */
export class NotHeld extends Schema.TaggedError<NotHeld>()("NotHeld", {
  url: Schema.String
}) {}

/**
 * A response's body is longer than its reader takes, `maxBodyBytes`, once
 * the browser has undone its content encoding. A streamed one
 * (`streamDocument`) is let go as it comes, and its page goes on loading
 * it. A held one is found so by its `Content-Length`, the length sent, or
 * as it is read. A held body read whole is refused by its length before any
 * of it is read; one whose first bytes decide whether the rest is read,
 * only once they have said so. The browser is asked to fail a held
 * response, so that the page does not get it, and nothing of its
 * body is kept; it may refuse, as for a response a newer navigation
 * replaced, and then the page goes on to that one (`DocumentBodies.stopped`
 * gives a response whose failing it took, or did not answer within its
 * command's time, as it may have taken it).
 */
export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()("BodyTooLarge", {
  url: Schema.String,
  maxBodyBytes: Schema.Number
}) {}

/**
 * A redirect of the page's own document that its caller would not follow
 * (`HoldOptions.mayFollow`, `DocumentBodiesOptions.mayFollow`): the browser
 * was asked to fail it at its response, before following it, so that its
 * target was never requested. `url` is the redirect's own URL, `target`
 * where it led (`redirectTarget`), and `requestId` the id the browser paused
 * it by (`Redirect.requestId`).
 */
export class RedirectRefused extends Schema.TaggedError<RedirectRefused>()("RedirectRefused", {
  url: Schema.String,
  target: Schema.String,
  requestId: Schema.String
}) {}

/**
 * What a page met in the stead of a document it would have loaded, which it
 * then did not get (`DocumentBodies.stopped`): a response held, a body past
 * its reader's bound, or a redirect its caller would not follow.
 */
export type Stop = HeldResponse | BodyTooLarge | RedirectRefused

/**
 * The browser sent an event the document snapshot could not take, from
 * before its first read of the frame: a message of the protocol it was not
 * built for.
 */
export class UnreadableEvent extends Schema.TaggedError<UnreadableEvent>()("UnreadableEvent", {
  /** The event's method, such as `Page.frameNavigated`. */
  method: Schema.String
}) {}

/** The page's renderer process crashed, while the page loaded or after. */
export class PageCrashed extends Schema.TaggedError<PageCrashed>()("PageCrashed", {
  url: Schema.String
}) {}

/** Where a navigation ended, and how far the page got. */
export interface Navigation {
  /** The page's URL after every redirect, scripted ones included. */
  readonly url: string
  /**
   * The loader of the document the navigation ended on, as the page's own
   * navigations during it have left it. Absent when the browser started none,
   * as for a navigation within the document, or never answered.
   */
  readonly loaderId?: Network.LoaderId | undefined
  /**
   * The HTTP response of the page's document. Absent when no response arrived
   * in time, or for documents without one.
   */
  readonly response?: Network.Response
  /** Whether the page's load event fired. */
  readonly loaded: boolean
  /**
   * Whether the network went quiet once the document had loaded, by
   * whichever measure says so first: at most two of the requests of the main
   * frame's document in flight for half a second, as Chrome measures it; or
   * none of them counted in flight for a whole half second after the load,
   * as the driver counts them (`networkIdle` of a document snapshot), which
   * no longer counts a body the page never reads, nor a beacon or a POST to
   * another Site the site never answers, and so says it of a page that holds
   * three of them.
   */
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
   * page, the network going quiet and the browser answering the page's own
   * commands for its new document. When the time is up, the navigation
   * returns what the page has reached. A navigation the browser fails within
   * that time fails with its reason, even when reading the browser's reports
   * of its requests takes it past the time: that reading sends three more
   * commands, each with the connection's usual 30-second limit. Should one of
   * them fail, as when the browser stops answering, the navigation fails with
   * that command's error instead.
   */
  readonly maxWait: Duration.Input
  /**
   * Runs once the browser's connection has taken the navigation's command:
   * the moment the page is asked for. A navigation that fails before, as on
   * a connection already closed, never runs it. It must not wait on
   * anything, as `onSent` must not.
   */
  readonly onNavigating?: Effect.Effect<void>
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
  /**
   * A page to send the navigation through, as a link that leads through a
   * redirecting page does: Xrio Browser answers that page's request itself
   * with a redirect to the navigation's URL, before anything of it is sent,
   * and starts none of the preconnects a navigation starts to its origin
   * (`Xrio.navigateThrough`, which the page's BrowserContext's connection
   * sends in place of `Page.navigate`). The request for the URL is then the
   * one after a redirect, with that request's headers, in their order. The
   * navigation is still the URL's: its result and its errors name the URL,
   * and the redirect, which no site sent, is never told as a request sent,
   * counted against `maxRedirects` or asked of `mayFollow`. A Session's page
   * alone, with a `referrer`: the browser refuses any other, and a build
   * before the command fails it with `CdpProtocolError`, as a command it
   * does not know.
   */
  readonly through?: Through
}

/** A page a navigation is sent through (`NavigateOptions.through`). */
export interface Through {
  /** Its URL: an https one with no fragment, other than the navigation's own. */
  readonly url: string
  /** The page's BrowserContext, whose connection sends the navigation. */
  readonly browserContext: BrowserContext
}

/**
 * How the driver answers each kind of dialog a page opens, `true` to accept.
 * An alert is accepted with OK, and the question before leaving a page with
 * Leave, so that the page goes on. A confirm and a prompt are answered with
 * Cancel, so that the page reads `false` and `null`: nothing the page asks
 * is agreed to.
 */
const acceptsDialog: { readonly [Type in PageDomain.DialogType]: boolean } = {
  alert: true,
  beforeunload: true,
  confirm: false,
  prompt: false
}

/**
 * How long the next dialog waits before its answer, in milliseconds, each
 * time it runs; a dialog that waits 0 is answered at once.
 */
export type DialogWait = Effect.Effect<number>

/**
 * A target's dialogs so far, as the connection reads their events: how many
 * it has opened, how many of those have closed, the number of each opening
 * its answer has not yet taken, and whether the count has ended, as it does
 * when the target is no longer answered.
 */
interface Dialogs {
  opened: number
  closed: number
  readonly waiting: Array<number>
  ended: boolean
}

/** A target's dialogs before the first. */
const noDialogs = (): Dialogs => ({ opened: 0, closed: 0, waiting: [], ended: false })

/** Ends `dialogs`' count, so that no answer still waiting on it is sent. */
const endDialogs = Effect.fn("Page.endDialogs")(function*(dialogs: Dialogs) {
  yield* Effect.sync(() => {
    dialogs.ended = true
  })
})

/** The events of a dialog's opening and closing. */
const dialogEvents = ["Page.javascriptDialogOpening", "Page.javascriptDialogClosed"] as const

/**
 * Counts `channel`'s dialogs in `dialogs` as the connection reads their
 * events, before it reads any message after them, until the calling scope
 * closes: so that whether a dialog is still the one open is known at once,
 * however far behind the answers' own stream falls. The count then ends, so
 * that no answer still waiting is sent, as it would be on counts that have
 * stopped.
 */
const countDialogs = Effect.fn("Page.countDialogs")(function*(channel: Channel, dialogs: Dialogs) {
  yield* Effect.addFinalizer(() => endDialogs(dialogs))
  yield* channel.observe(dialogEvents, (event) => {
    if (event.method === "Page.javascriptDialogClosed") {
      dialogs.closed = dialogs.opened
      return
    }
    dialogs.opened += 1
    dialogs.waiting.push(dialogs.opened)
  })
})

/**
 * Answers a dialog that opened on a target `dialogs` counts, as
 * `acceptsDialog` says for its type, with `answerFor`, once it has waited as
 * long as `wait` gives it, which is read in the order dialogs open, so that
 * they take their turns of `wait`'s budget in that order. The wait and the
 * answer go in a fiber of their own, so that one dialog's wait holds no
 * other's answer. A dialog that has closed by then, or been followed by
 * another, as when the page goes to another document, is left unanswered: the
 * browser answers whatever dialog is open, which is no longer this one. So
 * is a dialog whose count has ended, as its page's has once the page is no
 * longer answered, closing or not. That is checked as the wait ends, and
 * again in the step the transport takes the answer in, `answerFor`'s
 * `sendIf`, so that an answer whose dialog closed as it waited to be sent
 * is not sent. One the transport had taken when its dialog closes can still
 * reach the one after it, as nothing withdraws a command on its way.
 */
const answerDialog = Effect.fn("Page.answerDialog")(function*(
  type: PageDomain.DialogType,
  dialogs: Dialogs,
  wait: DialogWait,
  answerFor: (accept: boolean, sendIf: () => boolean) => Effect.Effect<unknown, unknown>
) {
  const mine = dialogs.waiting.shift()
  if (mine === undefined) return
  const ms = yield* wait
  yield* Effect.forkScoped(answerAfter(ms, mine, type, dialogs, answerFor))
})

/**
 * Answers the dialog that opened `mine`th on a target `dialogs` counts, as
 * `answerDialog` says, once `ms` milliseconds have passed, if it is still
 * the one open; a timer that wakes early is slept again.
 */
const answerAfter = Effect.fn("Page.answerAfter")(function*(
  ms: number,
  mine: number,
  type: PageDomain.DialogType,
  dialogs: Dialogs,
  answerFor: (accept: boolean, sendIf: () => boolean) => Effect.Effect<unknown, unknown>
) {
  if (ms > 0) yield* sleepUntil((yield* nowMs) + ms)
  // Still the dialog open: checked now, and again in the step the transport takes the answer in, so that an answer
  // whose dialog closed as it waited to be sent is not sent.
  const stillOpen = () => !dialogs.ended && dialogs.opened === mine && dialogs.closed < mine
  if (stillOpen()) yield* Effect.ignore(answerFor(acceptsDialog[type], stillOpen))
})

/**
 * Answers each dialog the page opens, after `wait`, as `answerDialog` says,
 * until the calling scope closes. With the Page domain enabled, the browser
 * leaves a page's dialogs to its DevTools client and holds the page until
 * the client answers, so a page that opened one would wait for good. A
 * dialog that has gone by the time its answer arrives is left as it is.
 */
const answerDialogs = Effect.fn("Page.answerDialogs")(function*(page: Channel, wait: DialogWait) {
  const dialogs = noDialogs()
  yield* countDialogs(page, dialogs)
  const openings = yield* page.listen("Page.javascriptDialogOpening")
  yield* openings.pipe(
    Stream.runForEach((opening) =>
      answerDialog(
        opening.type,
        dialogs,
        wait,
        (accept, sendIf) => page.send("Page.handleJavaScriptDialog", { accept }, { sendIf })
      )
    ),
    Effect.forkScoped
  )
})

/** A dialog's wait before its answer by default: none. */
const atOnce: DialogWait = Effect.succeed(0)

/**
 * What answers the dialogs of a BrowserContext's pages and pop-ups, from one
 * stream of the connection's events, so that its wait's budget is taken in
 * the order the browser opened them, whichever target opened each. Made by
 * `answerPopUpDialogs`.
 */
export interface DialogAnswerer {
  /**
   * Answers the dialogs of the page attached as `cdpSessionId` from now on,
   * until the calling scope closes; before its Page domain is enabled, so
   * that none goes unanswered.
   */
  readonly add: (cdpSessionId: CdpSessionId) => Effect.Effect<void, never, Scope.Scope>
}

/**
 * Answers each dialog of every pop-up of `browserContext` as `open` answers
 * its page's, after `wait`, at once unless given, until the calling scope
 * closes, and those of each page given to the answerer it returns, which
 * `open` takes as `dialogs`: all from one stream, as `DialogAnswerer` says.
 * A pop-up that can reach its opener may share the opener's renderer
 * process, and a dialog holds that process's pages, the opener's included,
 * until it is answered. `targets` follows the pop-up, and the browser holds
 * it until its Page domain is enabled, so that none of its dialogs goes
 * unanswered. Follow before the BrowserContext's first page opens.
 */
export const answerPopUpDialogs = Effect.fn("Page.answerPopUpDialogs")(
  function*(targets: Targets, browserContext: BrowserContext, wait: DialogWait = atOnce) {
    const { connection } = browserContext
    // The dialogs of each target this answerer answers: the pop-ups set up, and the pages added.
    const answered = new Map<CdpSessionId, Dialogs>()
    const openings = yield* connection.listenEverywhere(["Page.javascriptDialogOpening"])
    yield* openings.pipe(
      Stream.runForEach(({ cdpSessionId, params }) => {
        const dialogs = cdpSessionId === undefined ? undefined : answered.get(cdpSessionId)
        return cdpSessionId === undefined || dialogs === undefined
          ? Effect.void
          : answerDialog(
            params.type,
            dialogs,
            wait,
            (accept, sendIf) =>
              connection.attached(cdpSessionId).send("Page.handleJavaScriptDialog", { accept }, { sendIf })
          )
      }),
      Effect.forkScoped
    )
    const answerer: DialogAnswerer = {
      add: Effect.fn("Page.addToDialogAnswerer")(function*(cdpSessionId) {
        const dialogs = noDialogs()
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            answered.set(cdpSessionId, dialogs)
          }),
          () =>
            Effect.sync(() => {
              answered.delete(cdpSessionId)
            })
        )
        yield* countDialogs(connection.attached(cdpSessionId), dialogs)
      })
    }
    // Each pop-up's registration, in a scope of its own, closed as it detaches.
    const popUps = new Map<CdpSessionId, Scope.Closeable>()
    const answererScope = yield* Effect.scope
    yield* targets.follow(browserContext, {
      setUp: Effect.fn("Page.setUpPopUp")(function*(target) {
        if (target.type !== "page" || target.openerId === undefined) return
        const popUpScope = yield* Scope.fork(answererScope)
        popUps.set(target.cdpSessionId, popUpScope)
        yield* Scope.provide(answerer.add(target.cdpSessionId), popUpScope)
        yield* target.send("Page.enable", {}, setUpCommand)
      }),
      detached: Effect.fn("Page.removePopUp")(function*(target) {
        const popUpScope = popUps.get(target.cdpSessionId)
        popUps.delete(target.cdpSessionId)
        if (popUpScope !== undefined) yield* Scope.close(popUpScope, Exit.void)
      })
    })
    return answerer
  }
)

/** How `open` opens a page. */
export interface OpenOptions {
  /**
   * Runs when the scope closes, before the page is asked to close, while its
   * attachment holds, such as `Timezones.Given`'s `beforeClose` for a page
   * given a timezone through DevTools. Not for a page whose opening failed.
   */
  readonly beforeClose?: (page: Page) => Effect.Effect<void>
  /** How long each dialog waits before its answer; none unless given. Not with `dialogs`. */
  readonly dialogWait?: DialogWait
  /**
   * What answers the page's dialogs, with those of the BrowserContext's
   * other pages and pop-ups, as `answerPopUpDialogs` returns it, its own wait
   * and all; without it, the page answers its own, after `dialogWait`.
   */
  readonly dialogs?: DialogAnswerer
}

/**
 * Opens a page in a BrowserContext and attaches to it. Closing the scope
 * asks the browser to close the page, after `options.beforeClose`, as does
 * an opening that fails, before the error returns; neither waits for the
 * browser's answer, and the BrowserContext's own close ends the page in any
 * case. Nor does a caller that stops waiting for the page, as when its time
 * runs out, wait for the browser to open it: a page the browser opens after
 * that is closed as soon as its answer comes, however late, while the
 * connection lasts. The caller waits for it as long as for any command's
 * answer, and fails with a `CdpTimeout` past that. Each dialog the page or its
 * frames open is answered: by `options.dialogs`, after its own wait, when
 * given; otherwise by the page itself, after `options.dialogWait`, or at once
 * without one. An alert and the question before leaving a page are accepted,
 * and a confirm and a prompt are dismissed.
 *
 * Only the Page, Network and Inspector domains are enabled, to follow
 * navigations, notice crashes and answer the page's dialogs. None of them
 * changes anything a page can observe but how its dialogs are answered, as
 * above. The Runtime domain, which would, is never enabled.
 */
export const open = Effect.fn("Page.open")(function*(browserContext: BrowserContext, options: OpenOptions = {}) {
  return yield* releaseOnFailure(Effect.gen(function*() {
    const { connection } = browserContext
    // Neither waited for past the caller's own wait, so that what the page
    // found is the answer at once, however late the browser answers either.
    // The opening's answer is waited for as long as any command's, but read
    // for as long as the connection lasts, so that a page the browser opens
    // after its caller gave up is closed then; the BrowserContext's own
    // close ends the page in any case.
    const { targetId } = yield* acquireMade(
      "Target.createTarget",
      (method, sendOptions) =>
        connection.send(method, { url: "about:blank", browserContextId: browserContext.id }, sendOptions),
      (created) => Effect.ignore(connection.send("Target.closeTarget", { targetId: created.targetId }))
    )
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page: Page = { type: "page", targetId, cdpSessionId: sessionId, ...connection.attached(sessionId) }
    // Before the Page domain is enabled, so that no dialog goes unanswered.
    yield* options.dialogs === undefined
      ? answerDialogs(page, options.dialogWait ?? atOnce)
      : options.dialogs.add(sessionId)
    yield* page.send("Page.enable")
    yield* page.send("Page.setLifecycleEventsEnabled", { enabled: true })
    // Response bodies are read through the Network domain only once `streamDocument` sets its buffers, so until then
    // the browser keeps none in memory.
    yield* page.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
    yield* page.send("Inspector.enable")
    // Added after the close, so that it runs before it.
    const { beforeClose } = options
    if (beforeClose !== undefined) yield* Effect.addFinalizer(() => beforeClose(page))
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

/**
 * How many of a frame's latest documents the document snapshot keeps the
 * response of: enough for a read of the frame that holds one while the frame
 * goes on to a few more, and few for a frame that keeps going on.
 */
const frameLoaders = 8

/**
 * How many of the main frame's latest documents the document snapshot counts
 * the requests of: the current one, and those a navigation under way or just
 * committed names, whose requests start before a read of the frame names them.
 */
const countedDocuments = 4

/**
 * The requests of the main frame's latest `countedDocuments` documents,
 * counted as the page's network reports them (`RequestCount`), each told
 * when its document loaded, so that a document's network reads as idle
 * by the count's rules rather than Chrome's: its `networkIdle` counts a body
 * never read, or a beacon never answered, in flight for good, and its
 * `networkAlmostIdle` allows two such requests, so a page that holds three
 * reaches neither, though it has long since drawn what it shows. Each event
 * is taken with the moment it came, in milliseconds on a monotonic clock.
 * Only `frameId`'s requests are counted, the main frame's.
 */
const mainFrameRequests = (frameId: string) => {
  const counts = new Map<Network.LoaderId, RequestCount.RequestCount>()
  const of = (loaderId: Network.LoaderId) => {
    const known = counts.get(loaderId)
    if (known !== undefined) return known
    const count = RequestCount.make()
    counts.set(loaderId, count)
    for (const oldest of counts.keys()) {
      if (counts.size <= countedDocuments) break
      counts.delete(oldest)
    }
    return count
  }
  return {
    take: (item: Observed, at: number): void => {
      if (item.method === "Network.requestWillBeSent") {
        const { documentURL, loaderId, request, requestId, type } = item.params
        // A WebSocket's handshake is no request the page waits on, and a data or blob URL none of the network's.
        if (item.params.frameId === frameId && type !== "WebSocket" && /^https?:/i.test(request.url)) {
          of(loaderId).sent(requestId, { type, method: request.method, url: request.url, documentUrl: documentURL }, at)
        }
      } else if (item.method === "Network.responseReceived" || item.method === "Network.dataReceived") {
        // A request's events after it was sent name only the request, which is one document's at most.
        for (const count of counts.values()) count.heard(item.params.requestId, at)
      } else if (item.method === "Network.loadingFinished" || item.method === "Network.loadingFailed") {
        for (const count of counts.values()) count.ended(item.params.requestId, at)
      } else if (item.method === "Page.lifecycleEvent" && item.params.name === "load") {
        if (item.params.frameId === frameId) of(item.params.loaderId).loaded(at)
      }
    },
    /**
     * Whether, at `now`, none of the requests of the document `loaderId`
     * has counted for half a second: none for a document whose requests
     * were never reported, as one the back-forward cache brings back.
     */
    idle: (loaderId: Network.LoaderId, now: number): boolean => counts.get(loaderId)?.idle(now) ?? true,
    /** Whether, at `now`, a request of the document `loaderId` that can bring it data has counted in the last half second. */
    awaitingData: (loaderId: Network.LoaderId, now: number): boolean => {
      const count = counts.get(loaderId)
      return count !== undefined && !count.dataIdle(now)
    },
    /**
     * Whether the document `loaderId` has loaded, and none of its requests
     * counted for a whole half second after it loaded.
     */
    quietSinceLoad: (loaderId: Network.LoaderId, now: number): boolean =>
      counts.get(loaderId)?.quietSinceLoad(now) ?? false
  }
}

/** The events `mainFrameRequests` takes. */
const requestEvents = [
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.dataReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
  "Page.lifecycleEvent"
] as const

type MainFrameRequests = ReturnType<typeof mainFrameRequests>

/** The events the document snapshot takes. */
const observedEvents = [
  ...navigationEvents,
  "Network.requestWillBeSent",
  "Network.dataReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
  "Page.frameRequestedNavigation",
  "Page.frameStoppedLoading",
  "Page.frameDetached"
] as const
type Observed = EventMessage<(typeof observedEvents)[number]>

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
    const reached = frame.unreachableUrl === undefined
      ? toDocument(progress, frame.loaderId, frame.url, false)
      : toDocument(progress, frame.loaderId, frame.unreachableUrl, true)
    // A document the back-forward cache brings back, as going back in history
    // can, loaded and went quiet before it was kept, and its lifecycle events
    // do not come again.
    return item.params.type === "BackForwardCacheRestore"
      ? { ...reached, lifecycle: new Set([...reached.lifecycle, "load", "networkAlmostIdle", "networkIdle"]) }
      : reached
  }
  const event = item.params
  if (event.type !== "Document" || event.frameId !== progress.frameId) return progress
  return { ...progress, responses: new Map([...progress.responses, [event.loaderId, event.response]]) }
}

/** What the browser answers a command it handles itself for a page whose new document it has not yet made active. */
const inactivePage = "Not attached to an active page"

/**
 * Waits, for at most two seconds, until the browser answers the commands it
 * handles itself for `page`, such as its history, reload and close. When a
 * navigation is about to commit in another renderer, as one to another site
 * does, the browser moves the page's DevTools session to the new document's
 * frame, which becomes active only once the browser has processed the
 * commit. The new renderer's load event, and what its scripts send, can come
 * first, and until then the browser refuses those commands as "Not attached
 * to an active page". Only that refusal sends the command again; any other
 * refusal ends the wait. Neither a refusal nor the end of the two seconds
 * fails it: a caller learns of a refusal from its own next command. A page
 * that has gone fails it with `CdpTargetGone`.
 * `navigate` already waits this way. Call it after a navigation not started
 * with `navigate`, such as one a click on a link starts.
 */
export const untilActive = Effect.fn("Page.untilActive")(function*(page: Page) {
  yield* page.send("Page.getNavigationHistory").pipe(
    Effect.retry({
      while: (error) => error._tag === "CdpProtocolError" && error.message === inactivePage,
      schedule: Schedule.spaced("10 millis")
    }),
    Effect.timeoutOption("2 seconds"),
    Effect.catchTag("CdpProtocolError", () => Effect.void)
  )
})

/** A watch for the page's renderer to crash, from `watchCrash`. */
export interface CrashWatch {
  /**
   * Fails with `PageCrashed` once the browser has reported the crash, at
   * once if it already has; otherwise it never ends.
   */
  readonly crashed: Effect.Effect<never, PageCrashed>
  /** Fails with `PageCrashed` if the browser has reported the crash by now, and otherwise succeeds at once. */
  readonly check: Effect.Effect<void, PageCrashed>
}

/**
 * Watches for the page's renderer to crash, from now until the calling
 * scope closes. A crashed renderer answers no command passed to it, so a
 * caller waiting for one, as input waits for its handler, races `crashed`
 * to end with the crash rather than at its own deadline. The error names
 * the main frame's latest document, `url` until it first navigates.
 */
export const watchCrash: (page: Page, url: string) => Effect.Effect<CrashWatch, never, Scope.Scope> = Effect.fn(
  "Page.watchCrash"
)(function*(page: Page, url: string) {
  const events = yield* page.listenAll(["Inspector.targetCrashed", "Page.frameNavigated"])
  const crash = yield* Deferred.make<void>()
  let current = url
  yield* events.pipe(
    Stream.runForEach((item) => {
      if (item.method === "Inspector.targetCrashed") return Deferred.succeed(crash, undefined)
      const { frame } = item.params
      if (frame.parentId === undefined) current = frame.unreachableUrl ?? frame.url
      return Effect.void
    }),
    Effect.forkScoped
  )
  const failed = Effect.suspend(() => Effect.fail(new PageCrashed({ url: current })))
  return {
    crashed: Deferred.await(crash).pipe(Effect.andThen(failed)),
    check: Effect.flatMap(Deferred.isDone(crash), (done) => done ? failed : Effect.void)
  }
})

/**
 * Whether the current document's network went quiet once it had loaded
 * (`Navigation.networkQuiet`): whichever comes first of Chrome's
 * `networkAlmostIdle`, which a document restored from the back-forward
 * cache has at once, and `requests`' count reading idle.
 */
const isQuiet = (progress: Progress, requests: MainFrameRequests, now: number): boolean =>
  progress.lifecycle.has("networkAlmostIdle") || requests.quietSinceLoad(progress.loaderId, now)

const isSettled = (progress: Progress, until: "load" | "networkQuiet", quiet: boolean): boolean =>
  progress.lifecycle.has("load") && (until === "load" || quiet)

const toNavigation = (progress: Progress, quiet: boolean): Navigation => {
  const response = progress.responses.get(progress.loaderId)
  return {
    url: progress.url,
    loaderId: progress.loaderId,
    ...(response === undefined ? {} : { response }),
    loaded: progress.lifecycle.has("load"),
    networkQuiet: quiet,
    errorPage: progress.errorPage
  }
}

const isWebUrl = (url: string): boolean => {
  const parsed = URL.parse(url)
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:")
}

/** The error for a URL the page is never navigated to. */
const notWebUrl = (url: string) =>
  new NavigationError({ url, reason: "Only http and https URLs can be loaded", download: false, requestSent: false })

/**
 * The error for a navigation sent through a page that names no page it
 * arrives from, which the browser would refuse: a link that leads through a
 * redirecting page is always on one.
 */
const throughWithoutReferrer = (url: string) =>
  new NavigationError({
    url,
    reason: "A navigation sent through a page needs the page it arrives from",
    download: false,
    requestSent: false
  })

/**
 * A URL as the browser writes it, as it reports a request's: the page sent
 * through, as its paused request names it.
 */
const written = (url: string) => URL.parse(url)?.href ?? url

/**
 * Sends the page to `url`, through `options.through` if given, arriving
 * from `options.referrer` if given. The browser answers once the navigation
 * commits or fails, so the command has no time limit of its own: its caller
 * bounds it. A navigation sent through a page goes on the BrowserContext's
 * connection, not the page's, so the page's end, which would fail the
 * page's own command with `CdpTargetGone`, ends it the same way, and so
 * does the browser's refusal of it once the page has gone: named as
 * `Page.navigate`, as the navigation's other waits name that end, so that
 * whichever reads it first, the caller gets the same error.
 */
const startNavigation = Effect.fn("Page.startNavigation")(
  function*(
    page: Page,
    url: string,
    options: Pick<NavigateOptions, "referrer" | "referrerPolicy" | "onNavigating" | "through">
  ) {
    const { referrer, referrerPolicy, onNavigating, through } = options
    const sendOptions = { timeout: Duration.infinity, ...(onNavigating === undefined ? {} : { onSent: onNavigating }) }
    const policy = referrerPolicy === undefined ? {} : { referrerPolicy }
    if (through === undefined) {
      return yield* page.send(
        "Page.navigate",
        { url, ...(referrer === undefined ? {} : { referrer }), ...policy },
        sendOptions
      )
    }
    if (referrer === undefined) return yield* throughWithoutReferrer(url)
    return yield* Effect.raceFirst(
      navigateThrough(
        through.browserContext,
        { targetId: page.targetId, url, through: written(through.url), referrer, ...policy },
        sendOptions
      ).pipe(
        Effect.catchTag(
          "CdpProtocolError",
          (error): Effect.Effect<never, CdpError> => page.hasEnded() ? page.ended("Page.navigate") : Effect.fail(error)
        )
      ),
      page.ended("Page.navigate")
    )
  }
)

/**
 * Chrome's answer to an HTTP error with an empty body: it shows its own error
 * page instead. The response still arrived, so the navigation carries it.
 */
const emptyHttpError = "net::ERR_HTTP_RESPONSE_CODE_FAILURE"

/** Chrome's answer to a navigation cancelled, as by the page's close. */
const aborted = "net::ERR_ABORTED"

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

/** The page's reports of the requests it sent, in a scope of their own, so that the watch can end early. */
interface SentRequests {
  readonly scope: Scope.Closeable
  readonly reports: Stream.Stream<
    EventMessage<"Network.requestWillBeSent" | "Network.requestWillBeSentExtraInfo">
  >
}

/**
 * Starts watching the page's requests and its reports of those it sent: for
 * a navigation that fails, until the browser has reported each of the
 * navigation's own requests, which tells whether one reached a server;
 * otherwise up to the browser's answer.
 */
const watchSentRequests = Effect.fn("Page.watchSentRequests")(function*(page: Page) {
  const scope = yield* Scope.fork(yield* Scope.Scope)
  const reports = yield* page.listenAll(["Network.requestWillBeSent", "Network.requestWillBeSentExtraInfo"]).pipe(
    Scope.provide(scope)
  )
  const watched: SentRequests = { scope, reports }
  return watched
})

/**
 * The error for a navigation the browser answered with a failure, telling
 * whether a request of it reached a server. Past a navigation's `maxWait` if
 * need be, since the browser has answered already. A command the browser
 * answers itself waits behind every task queued before it at the ordinary
 * priority, so each answer means at least one more of a report's tasks has
 * run: after one per task, the browser has reported every request of the
 * navigation it wrote. The redirect from the page a navigation was sent
 * through, `through`, is the browser's answer to a request it never sent,
 * so the request after it tells of none. A response for that page that a
 * server sent can only come after a site's own redirect, which tells of
 * its request first.
 *
 * A page the browser starts to close cancels its navigation, answered as
 * `net::ERR_ABORTED`, before it ends: from Chromium 159, at the close's
 * start, a round trip to the renderer for its unload handlers earlier
 * (`RenderFrameHostImpl::ClosePage`). The browser sends the renderer the
 * close right after it answers, on the channel that carries the page's
 * DevTools session, so a read of the page's frames sent after the answer
 * reaches the renderer after the close. A page that is closing then ends
 * before that read is answered, and the navigation fails with
 * `CdpTargetGone`, named as `Page.navigate`, as it does when the page ends
 * before the browser answers. A page that goes while its reports are read
 * fails it the same way. The read waits no longer than `left`, what is left
 * of the navigation's `maxWait`, so that a busy renderer cannot hold a
 * failure the browser has answered; a download, which the browser has told
 * apart already, is not read at all.
 */
const navigationFailure = Effect.fn("Page.navigationFailure")(function*(
  page: Page,
  url: string,
  answer: PageDomain.NavigateResult,
  sentRequests: SentRequests,
  left: Effect.Effect<Duration.Duration>,
  through: Through | undefined
) {
  const ended = () => page.ended("Page.navigate")
  for (let task = 0; task < reportTasks; task++) {
    yield* page.send("Browser.getVersion").pipe(Effect.catchTag("CdpTargetGone", ended))
  }
  const within = answer.errorText === aborted && answer.isDownload !== true ? yield* left : Duration.zero
  if (Duration.isGreaterThan(within, Duration.zero)) {
    // Any other failure of the read, as when a busy renderer does not
    // answer it in time, leaves the browser's answer as it is.
    yield* page.send("Page.getFrameTree", {}, { timeout: Duration.min(defaultTimeout, within) }).pipe(Effect.catchTags({
      CdpTargetGone: ended,
      CdpProtocolError: () => Effect.void,
      CdpTimeout: () => Effect.void,
      CdpMessageTooLarge: () => Effect.void
    }))
  }
  yield* Scope.close(sentRequests.scope, Exit.void)
  // The navigation's own request has the loader's id.
  const sent = sentRequests.reports.pipe(
    Stream.filter((event) =>
      event.method === "Network.requestWillBeSentExtraInfo"
        ? event.params.requestId === answer.loaderId
        : event.params.loaderId === answer.loaderId && event.params.redirectResponse !== undefined &&
          (through === undefined || event.params.redirectResponse.url !== written(through.url))
    )
  )
  return yield* new NavigationError({
    url,
    reason: answer.errorText ?? "",
    download: answer.isDownload === true,
    requestSent: Option.isSome(yield* Stream.runHead(sent)),
    ...(answer.loaderId === undefined ? {} : { loaderId: answer.loaderId })
  })
})

/**
 * Stops whatever the page is loading, as the browser's stop button does, so
 * that a navigation given up changes nothing later. A page that has ended
 * its connection is left as it is.
 */
export const stopLoading = Effect.fn("Page.stopLoading")(function*(page: Page) {
  yield* Effect.ignore(page.send("Page.stopLoading"))
})

/**
 * `Effect.timeoutOption` for a wait on `page`: `None` when the wait's time
 * runs out, unless the connection has read the page's end by then, when it
 * fails with that end, for `during`, as `page.ended` gives it. The end's
 * failure can still be on its way to the wait as its time runs out, and a
 * page that has gone is no wait left unfinished.
 */
const timeoutUnlessEnded = (page: Page, during: string, duration: Duration.Input) =>
<A, E, R>(
  wait: Effect.Effect<A, E, R>
): Effect.Effect<Option.Option<A>, E | CdpConnectionClosed | CdpTargetGone, R> =>
  wait.pipe(
    Effect.timeoutOption(duration),
    Effect.flatMap((reached) =>
      Option.isNone(reached) && page.hasEnded() ? page.ended(during) : Effect.succeed(reached)
    )
  )

/**
 * How often a navigation that waits for the network to go quiet reads the
 * request count between the page's events: a read takes no command, and
 * comes within this long of the count turning idle.
 */
const quietReadMs = 50

/**
 * Navigates the page and waits for it to load and the network to go quiet,
 * following redirects, scripted ones included, to the final document, for at
 * most `maxWait`, or for a failed navigation as `maxWait` describes. A page
 * that answers with an HTTP error is a navigation with that response. Once
 * the page has loaded, it also waits, for at most two seconds and within
 * `maxWait`, until the browser answers the commands it handles itself for the
 * page, such as its history, as `untilActive` does. Fails when the browser
 * cannot load the page at all, when the page crashes, with `CdpTargetGone`
 * when the page has gone, and for URLs other than http and https, which could
 * read local files or run script in the page.
 */
export const navigate = Effect.fn("Page.navigate")(function*(page: Page, url: string, options: NavigateOptions) {
  if (!isWebUrl(url)) return yield* notWebUrl(url)
  // Scoped, so that the subscription ends when the navigation does.
  return yield* Effect.scoped(Effect.gen(function*() {
    // One subscription, so that events arrive in the browser's order, made
    // before navigating, so that none is missed.
    const events = yield* page.listenAll(navigationEvents)
    // Counted as the connection reads each event, so that the count's moments are when each came, not when the
    // events' reader got to it. A page target's main frame has the target's id.
    const requests = mainFrameRequests(page.targetId)
    const clock = yield* Clock.Clock
    const monotonicMs = () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000
    yield* page.observe(requestEvents, (item) => requests.take(item, monotonicMs()))
    const quiet = (current: Progress) => isQuiet(current, requests, monotonicMs())
    const sentRequests = yield* watchSentRequests(page)
    // A crashed renderer leaves the navigation's command unanswered, which
    // would otherwise wait out `maxWait`: the crash ends it at once.
    const crash = yield* watchCrash(page, url)
    const until = options.until ?? "networkQuiet"
    // On the monotonic clock, so that a step of the system's clock, such as
    // a time sync makes, changes neither how long the page waits to settle
    // nor whether it waits at all.
    const startedAt = yield* Clock.monotonicTimeNanos

    // Bounded by `maxWait`, not by a timeout of its own.
    const answer = yield* Effect.raceFirst(startNavigation(page, url, options), crash.crashed).pipe(
      timeoutUnlessEnded(page, "Page.navigate", options.maxWait)
    )
    if (Option.isNone(answer)) {
      // The server never answered: stop the navigation, so that the page does
      // not change after it has been given up; on a fiber of its own, so that
      // this ends by `maxWait` however late the browser answers the stop.
      yield* Effect.forkDetach(stopLoading(page), { startImmediately: true })
      const navigation: Navigation = { url, loaded: false, networkQuiet: false, errorPage: false }
      return navigation
    }
    const started = answer.value
    const failure = started.errorText ?? ""
    if (failure !== "" && failure !== emptyHttpError) {
      return yield* navigationFailure(
        page,
        url,
        started,
        sentRequests,
        leftSince(options.maxWait, startedAt),
        options.through
      )
    }
    yield* Scope.close(sentRequests.scope, Exit.void)
    // Without a loader, the navigation stayed within the document, such as to an anchor.
    if (started.loaderId === undefined) {
      const navigation: Navigation = { url, loaded: true, networkQuiet: true, errorPage: false }
      return navigation
    }

    // What is left of `maxWait` once the browser has answered.
    const waited = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt)
    const left = Duration.millis(Math.max(0, Duration.toMillis(options.maxWait) - Duration.toMillis(waited)))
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
      // The count reads idle with time alone, half a second after its last request stopped counting, with no event
      // to tell: so it is read every `quietReadMs` as well, for as long as the events last.
      const reads = until === "networkQuiet" ? Stream.map(Stream.tick(quietReadMs), () => undefined) : Stream.empty
      yield* Effect.raceFirst(
        events.pipe(
          Stream.merge(reads, { haltStrategy: "left" }),
          Stream.mapEffect((item) =>
            item === undefined ? Ref.get(progress) : Ref.updateAndGet(progress, (current) => advance(current, item))
          ),
          Stream.takeUntil((current) => current.crashed || isSettled(current, until, quiet(current))),
          Stream.runDrain
        ),
        // The page's end as soon as the connection reads it, though the events that came before it are still
        // being read: a page that has gone gives nothing more to wait for.
        page.ended("Page.navigate")
      )
      const reached = yield* Ref.get(progress)
      if (reached.crashed) return yield* new PageCrashed({ url })
      // The events end before the page settles only when the connection
      // closes or the page has gone, as when it closed, which the channel
      // tells without a command the browser might leave unanswered.
      if (!isSettled(reached, until, quiet(reached))) return yield* page.ended("Page.navigate")
      // The browser answers the page's history itself, not the renderer; the
      // read races the crash still, should a browser leave it unanswered once
      // the renderer has gone.
      yield* Effect.raceFirst(untilActive(page), crash.crashed)
      return toNavigation(reached, quiet(reached))
    }).pipe(timeoutUnlessEnded(page, "Page.navigate", left))
    if (Option.isSome(settled)) return settled.value
    const reached = yield* Ref.get(progress)
    return toNavigation(reached, quiet(reached))
  }))
})

/** The response a held navigation stopped at: the document as the server sent it. */
export interface HeldResponse {
  /** The response's URL, after every redirect. */
  readonly url: string
  readonly status: number
  /** The response's headers, in the order received; a name may come more than once, as `Set-Cookie` does. */
  readonly headers: ReadonlyArray<Fetch.HeaderEntry>
  /**
   * The body, without the content encoding it was sent with, such as gzip,
   * and otherwise as sent; for one whose rest was not read, as `keepRest`
   * or `keepHeld` decide, its first bytes alone.
   */
  readonly body: Uint8Array
}

/** How to navigate to a page held at its response, and how long to wait for it. */
export type HoldOptions = Pick<NavigateOptions, "referrer" | "referrerPolicy" | "onNavigating" | "through"> & {
  /**
   * How long the whole navigation may take, its redirects and the body
   * included. A navigation that fails within it fails as `navigate`'s
   * `maxWait` describes. Once its response is held, the browser's answer to
   * the navigation, which ends it, is waited for within what `maxWait`
   * leaves, and for at most a command's usual 30 seconds.
   */
  readonly maxWait: Duration.Input
  /**
   * Runs once the final response is held, with its status and headers, as
   * they arrive and before its body is read: a body that is slow to come, or
   * never comes within `maxWait`, delays nothing it does.
   */
  readonly onHeld?: (response: Pick<HeldResponse, "url" | "status" | "headers">) => Effect.Effect<void>
  /**
   * Told, in the same step, as soon as a body past `maxBodyBytes` is found,
   * or a redirect `mayFollow` refused, before its failing goes to the
   * browser: the refusal the navigation ends with, however its failing goes.
   * It must neither wait nor fail.
   */
  readonly onRefused?: (refusal: BodyTooLarge | RedirectRefused) => void
  /**
   * The longest body to read, in bytes, once the browser has undone its
   * content encoding: a response with a longer one fails the navigation with
   * `BodyTooLarge`.
   */
  readonly maxBodyBytes: BodyBytes
  /**
   * Whether to read the rest of the body, from the response's headers and
   * its first `startBytes`, as many as `startBytes` gives for its headers, a
   * whole number, or all there are: a body it does not keep is those bytes
   * alone, its `HeldResponse.body`, the rest never read, whatever its
   * `Content-Length` says. When that says the body is past `maxBodyBytes`,
   * `keep` is asked first with no bytes: a response it keeps from its
   * headers alone is then refused with `BodyTooLarge` before any of it is
   * read, and any other is decided from its first bytes, and refused by its
   * length only when kept. All of it is read, up to `maxBodyBytes`, unless
   * given.
   */
  readonly keepRest?: {
    readonly startBytes: (response: Pick<HeldResponse, "url" | "status" | "headers">) => number
    readonly keep: (response: Pick<HeldResponse, "url" | "status" | "headers">, start: Uint8Array) => boolean
  }
  /**
   * The most redirects in a row of the page's document to follow, as a
   * reader of a site's robots.txt follows five: the redirect past them is the
   * response held, with its status and headers and none of its body, which
   * no browser shows. The browser says of each request whether a redirect
   * led to it, so a request it sends anew, as from the first URL again for a
   * critical client hint, starts the count again, and no spelling of a URL
   * does. As many as the browser follows, unless given.
   */
  readonly maxRedirects?: number
  /**
   * Asked of each redirect of the page's document that the hold would
   * follow, as its response arrives: one it answers `false` for is failed
   * there, before the browser follows it, so that its target is never
   * requested, and the hold fails with `RedirectRefused`. A redirect past
   * `maxRedirects` is held, not asked. Every redirect is followed unless
   * given.
   */
  readonly mayFollow?: (redirect: Redirect) => Effect.Effect<boolean>
}

/** A redirect of the page's own document, as its response arrived, before the browser follows it. */
export interface Redirect extends Pick<HeldResponse, "url" | "status" | "headers"> {
  /** Where it leads (`redirectTarget`). */
  readonly target: string
  /**
   * The id the browser paused it by, which no other response it pauses
   * shares: what a refusal of it carries (`RedirectRefused.requestId`).
   */
  readonly requestId: string
  /**
   * Its request's network id, which for a navigation's document is the
   * loader's id; `undefined` when the browser gave none.
   */
  readonly loaderId: Network.LoaderId | undefined
}

/**
 * The statuses Chrome follows a `Location` header for. A 300 is not one:
 * Chrome shows its page of choices.
 */
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/** Whether a response names where it redirects to: a `Location` header that is not empty, as Chrome reads one. */
const isRedirectTarget = (headers: ReadonlyArray<Fetch.HeaderEntry>) =>
  headers.some((header) => header.name.toLowerCase() === "location" && header.value !== "")

/** Whether a response is a redirect Chrome follows: one of `redirectStatuses`, naming where it leads. */
const followsAsRedirect = (status: number | undefined, headers: ReadonlyArray<Fetch.HeaderEntry>) =>
  status !== undefined && redirectStatuses.has(status) && isRedirectTarget(headers)

/**
 * Where a redirect response at `url` leads: its first `Location` header that
 * is not empty, resolved against `url` as a browser resolves it; the header
 * as sent when it does not resolve to a URL, which Chrome then refuses to
 * follow.
 */
export const redirectTarget = (url: string, headers: ReadonlyArray<Fetch.HeaderEntry>): string => {
  const location = headers.find((header) => header.name.toLowerCase() === "location" && header.value !== "")
  const value = location?.value ?? ""
  return URL.parse(value, url)?.href ?? value
}

/**
 * The header the browser's own redirect from a page a navigation is sent
 * through carries, with the reason its network service gives the redirect it
 * makes in place of a request (`Non-Authoritative-Reason`), as it gives one
 * for each redirect it makes itself, such as an upgrade to HTTPS.
 */
const answeredReason = { name: "non-authoritative-reason", value: "Answered" }

/**
 * Whether a paused response is the browser's own redirect from the page a
 * navigation was sent through, `through.from`, to that navigation's URL,
 * `through.to` (`DocumentBodiesOptions.through`): the response, in the page's
 * own frame, to the first request of a chain for that page, a `GET`, which
 * the browser answers with a 302 before anything of it is sent, as it
 * answers a critical client hint's return there, carrying the reason it
 * gives that redirect (`answeredReason`), and leading to that URL as
 * written, its fragment included, as the browser writes it. The browser
 * marks a request a site's redirect led to (`redirectedRequestId`): one for
 * that page is sent, and its response is the site's. So is any other
 * response from that page's server: one without the reason; another status,
 * as a 307 or a 308 that would send a form's `POST` on with its body; the
 * answer to another method; or a redirect to another URL, or to that one
 * with another fragment or none; as when the browser refused the navigation
 * sent through it, or it failed before its redirect, and the page went
 * there by itself after. That server can still send the reason on a 302 of
 * its own, answering a `GET`, to the navigation's very URL as written, which
 * then reads as the browser's. Its outcome is the one the browser's own
 * redirect gives, so it gets nothing past `mayFollow` that the navigation
 * did not ask for.
 */
const isAnsweredThrough = (page: Page, through: AnsweredThrough | undefined, event: Fetch.RequestPausedEvent) => {
  const headers = event.responseHeaders ?? []
  if (
    through === undefined || event.frameId !== page.targetId || event.redirectedRequestId !== undefined ||
    event.responseErrorReason !== undefined || event.request.method !== "GET" ||
    event.request.url !== written(through.from) || event.responseStatusCode !== 302 ||
    !followsAsRedirect(event.responseStatusCode, headers) ||
    !headers.some(({ name, value }) => name.toLowerCase() === answeredReason.name && value === answeredReason.value)
  ) return false
  return redirectTarget(event.request.url, headers) === written(through.to)
}

/** `event`, a paused response of the page's own document that redirects, as `mayFollow` is asked of it. */
const redirectOf = (event: Fetch.RequestPausedEvent, status: number, headers: ReadonlyArray<Fetch.HeaderEntry>) => {
  const redirect: Redirect = {
    url: event.request.url,
    status,
    headers,
    target: redirectTarget(event.request.url, headers),
    requestId: event.requestId,
    loaderId: event.networkId
  }
  return redirect
}

// The releases of `navigateHeld`'s holds still going on, by the page's
// channel, each until the browser has answered it or the page has gone.
const releasing = new Map<string, Fiber.Fiber<void>>()

// Waits for the page's hold to be released, if one is being, for at most
// `within`: what enables the Fetch domain on the page again waits, so that a
// release that ends after cannot disable the domain under it. Whether it
// was released in time.
const releasedOn = Effect.fn("Page.releasedOn")(function*(page: Page, within: Duration.Input = Duration.infinity) {
  const release = releasing.get(page.cdpSessionId)
  if (release === undefined) return true
  return Option.isSome(yield* Fiber.await(release).pipe(Effect.timeoutOption(within)))
})

// Releases the page's hold on a fiber of its own, by stopping the page's
// loading first: the Fetch domain lets a response it holds through when it
// is disabled, and the page would then render it, or save it as a file. So
// that what the hold found is the answer at once, however late the browser
// answers these; the next hold on the page waits for it (`releasedOn`).
const releaseHold = Effect.fn("Page.releaseHold")(function*(page: Page) {
  const release = yield* stopLoading(page).pipe(
    Effect.andThen(Effect.ignore(page.send("Fetch.disable"))),
    Effect.forkDetach({ startImmediately: true })
  )
  releasing.set(page.cdpSessionId, release)
  release.addObserver(() => {
    if (releasing.get(page.cdpSessionId) === release) releasing.delete(page.cdpSessionId)
  })
})

/**
 * Navigates the page to `url` and holds its document at the response, so
 * that the browser sends the request a navigation sends, its referrer
 * included, and nothing renders: no script runs and no subresource loads,
 * but for what a 103 (Early Hints) names, which Chrome preloads and
 * preconnects to outside DevTools, where the hold cannot stop it, unless the
 * page's BrowserContext ignores Early Hints
 * (`BrowserContext.setEarlyHintsIgnored`, Xrio Browser's alone).
 * In Xrio Browser this holds after a redirect too. In any other Chrome
 * build, DevTools' interception, which holds the response, leaves the next
 * request's client hints where the first request had them, where a
 * navigation moves them to the end.
 * Each redirect is followed as the browser follows it, its cookies stored,
 * up to `maxRedirects` in a row, and the final response's body is read as a
 * DevTools stream, counted as it comes, after the browser has undone its
 * content encoding, up to `maxBodyBytes`, as `readDocumentBodies` reads a
 * body, or only its first bytes when `keepRest` keeps none of the rest, and
 * then failed, so the page stays on the document it had.
 * Its request is held at the response stage of the DevTools Fetch domain,
 * which the page has only for the navigation.
 *
 * `None` when no final response arrived within `maxWait`; the navigation is
 * then stopped, and the hold released, without waiting for the browser's
 * answers: a later hold on the page, or `readDocumentBodies`, waits for
 * them first. Fails as `navigate` does when the browser cannot load the
 * page at all, a redirect the network refuses included; with `PageCrashed`
 * at once when the page's renderer crashes; with `BodyTooLarge` for a body
 * longer than `maxBodyBytes`, once that is found, whatever the browser then
 * answers or when; with `RedirectRefused` for a redirect `mayFollow`
 * refused, the same way; and with `NotHeld` should the browser load the page
 * without holding it. Likewise, once a held response's body is read, whole
 * or as far as `keepRest` keeps it, that response is the answer whatever
 * the browser then answers or when, `maxWait` and a failed navigation
 * command included: its failing, and the end of the navigation that follows
 * it, are waited for no longer than `maxWait` leaves. A crashed renderer, a
 * closed page and a closed connection, which end the page itself, still
 * fail it with `PageCrashed` or their own error.
 */
export const navigateHeld = Effect.fn("Page.navigateHeld")(function*(page: Page, url: string, options: HoldOptions) {
  if (!isWebUrl(url)) return yield* notWebUrl(url)
  // Before interception is asked for, as the navigation would refuse it.
  if (options.through !== undefined && options.referrer === undefined) return yield* throughWithoutReferrer(url)
  // An earlier hold's release first, within this call's own time, which it
  // counts against, as it does the hold's setting up: every wait below is of
  // what is left of `maxWait` since this moment. On the monotonic clock, as
  // `navigate` counts its time, so that a step of the system's clock does not
  // lengthen it.
  const before = yield* Clock.monotonicTimeNanos
  if (!(yield* releasedOn(page, options.maxWait))) return Option.none<HeldResponse>()
  return yield* Effect.scoped(Effect.gen(function*() {
    const paused = yield* page.listen("Fetch.requestPaused")
    const sentRequests = yield* watchSentRequests(page)
    const keepRest = options.keepRest
    // A held body past the bound, as soon as it is found, or a redirect
    // `mayFollow` refused, as soon as it is: what the hold ends with.
    let refused: BodyTooLarge | RedirectRefused | undefined
    // The response held, once its body is read, before its request is failed.
    let heldBefore: HeldResponse | undefined
    // Kept, and told, once: as the body's reader finds it, before what it closes after.
    const refuse = (refusal: BodyTooLarge | RedirectRefused) => {
      if (refused !== undefined) return
      refused = refusal
      options.onRefused?.(refusal)
    }
    // A crashed renderer answers neither the navigation nor anything the hold
    // asks of the page, which would otherwise wait out `maxWait`: the crash
    // ends it at once.
    const crash = yield* watchCrash(page, url)
    // Released by stopping the navigation first: the Fetch domain lets a
    // response it holds through when it is disabled, and the page then
    // renders it, as Chrome for Testing 156 did with a response whose body
    // nobody had asked for. That is the moment between its pause and the
    // request for its body, which an interruption can fall in. On a fiber of
    // its own, so that what the hold found, as a body past the bound, is the
    // answer at once, however late the browser answers these.
    // The release is registered before interception is asked for, so that
    // the hold is released however the asking ends: the browser may enable
    // interception after the command gave up, or was cut short. Asked within
    // what is left of `maxWait`, so that a browser that does not answer
    // leaves the hold with no response at its time, and raced with the
    // crash, which ends the hold as a crash does at any other moment.
    yield* Effect.addFinalizer(() => releaseHold(page))
    const enableWithin = Duration.min(defaultTimeout, yield* leftSince(options.maxWait, before))
    const enabled = yield* Effect.exit(Effect.raceFirst(
      page.send("Fetch.enable", {
        patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }]
      }, { timeout: enableWithin }),
      crash.crashed
    ))
    if (Exit.isFailure(enabled)) {
      const failure = Cause.findErrorOption(enabled.cause)
      const byHold = Duration.isLessThan(enableWithin, defaultTimeout)
      if (byHold && Option.isSome(failure) && failure.value._tag === "CdpTimeout") return Option.none<HeldResponse>()
      return yield* Effect.failCause(enabled.cause)
    }
    const navigating = yield* startNavigation(page, url, options).pipe(Effect.forkScoped)
    // The page sent through, if any, and the URL the browser's own redirect from it leads to (`isAnsweredThrough`).
    const through = options.through === undefined ? undefined : { from: options.through.url, to: url }

    // The redirects in a row followed so far, which `maxRedirects` bounds.
    // The browser marks a request a redirect led to (`redirectedRequestId`),
    // so one without the mark starts the count again: the navigation's first
    // request, or one the browser sends anew from the first URL when a
    // redirect asks for a critical client hint, whose requests are not more
    // redirects in a row. No URL is compared, so that no spelling of one, as
    // with a fragment the browser does not send, starts the count again.
    let redirects = 0
    // Each response of the page's document: a redirect goes on, up to
    // `maxRedirects`, a failed response goes on to fail the navigation, and
    // any other is the one held.
    const held = paused.pipe(
      Stream.mapEffect((event) => {
        const goOn = page.send("Fetch.continueRequest", { requestId: event.requestId }).pipe(Effect.as(undefined))
        const status = event.responseStatusCode
        const headers = event.responseHeaders ?? []
        const own = event.frameId === page.targetId && event.responseErrorReason === undefined
        // First, so that the browser's own redirect, which starts a chain, as a Critical-CH restart's return
        // does, starts the count again too.
        if (own && event.redirectedRequestId === undefined) redirects = 0
        // The browser's own redirect from the page sent through, which no site sent: never counted or asked of.
        if (isAnsweredThrough(page, through, event)) return goOn
        const redirect = followsAsRedirect(status, headers)
        const followed = redirect && redirects < (options.maxRedirects ?? Number.POSITIVE_INFINITY)
        if (!own || status === undefined) return goOn
        if (followed) {
          redirects++
          const { mayFollow } = options
          if (mayFollow === undefined) return goOn
          const asked = redirectOf(event, status, headers)
          return Effect.flatMap(mayFollow(asked), (follows): Effect.Effect<undefined, CdpError | RedirectRefused> => {
            if (follows) return goOn
            // Kept before its request is failed, so that a navigation the
            // browser ends for that failure, answered first, is this refusal
            // and not a navigation's failure; and the refusal whatever ends
            // the page after it, as a body past the bound is.
            const refusal = new RedirectRefused({ url: asked.url, target: asked.target, requestId: asked.requestId })
            refuse(refusal)
            return page.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" }).pipe(
              Effect.ignore,
              Effect.andThen(Effect.fail(refusal))
            )
          })
        }
        return Effect.gen(function*() {
          const responded = { url: event.request.url, status, headers }
          if (options.onHeld !== undefined) yield* options.onHeld(responded)
          // Bounded by `maxWait`, as the whole body may take long to come.
          // Failed whether it was read or not, so that the domain, once
          // disabled, has nothing to let through. A redirect's body is not
          // read: no browser shows it.
          const body = yield* Effect.exit(
            redirect ? Effect.succeed(new Uint8Array(0)) : takeBody(
              page,
              event.requestId,
              responded,
              options.maxBodyBytes,
              keepRest === undefined
                ? undefined
                : { startBytes: keepRest.startBytes(responded), keep: (start) => keepRest.keep(responded, start) },
              refuse
            )
          )
          // Kept before the request is failed, so that a navigation the browser
          // ends for that failure, answered before this goes on, is the body's
          // refusal and not a navigation's failure.
          if (Exit.isFailure(body)) {
            const failure = Cause.findErrorOption(body.cause)
            if (Option.isSome(failure) && failure.value instanceof BodyTooLarge) refuse(failure.value)
          }
          // The response held, its body read whole or as far as `keepRest`
          // keeps it, kept before its request is failed, so that a navigation
          // the browser ends for that failure, answered first, is this
          // response and not a navigation's failure.
          const response: HeldResponse | undefined = Exit.isSuccess(body)
            ? { ...responded, body: body.value }
            : undefined
          heldBefore = response
          // A body past the bound is its refusal however its failing goes:
          // the browser refuses to fail a request it no longer has. So is a
          // response held, its body read, as when the browser has ended the
          // navigation for it first.
          const failing = yield* Effect.exit(
            page.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" })
          )
          if (refused !== undefined) return yield* refused
          // A failing that finds the page itself gone, not only the request,
          // ends the hold as that does, whatever the read did.
          if (Exit.isFailure(failing)) {
            const failure = Cause.findErrorOption(failing.cause)
            if (Option.isSome(failure) && endsPage(failure.value)) return yield* failure.value
          }
          // The read's own failure, not its failing's.
          if (Exit.isFailure(body)) return yield* Effect.failCause(body.cause)
          return response
        })
      }),
      Stream.filter((response) => response !== undefined),
      Stream.runHead,
      // The events end before a response is held only when the connection
      // closes or the page has gone, as when it closed.
      Effect.flatMap(Option.match({
        onNone: () => page.ended("Page.navigate"),
        onSome: Effect.succeed
      }))
    )
    // The browser answers the navigation only once it ends, so an answer
    // before a response is held is a failure.
    const ended = Fiber.join(navigating).pipe(Effect.map((answer) => ({ _tag: "Ended" as const, answer })))
    // Once a body past the bound was found, it is the answer, whatever ends
    // the page after it, a crash or the connection's close included: the
    // body, not the renderer or the browser, ended the page. So is a
    // response whose body was read, when only the navigation's command fails
    // after it, and not the page (`endsPage`).
    const reached = yield* Effect.raceFirst(
      Effect.raceFirst(held.pipe(Effect.map((response) => ({ _tag: "Held" as const, response }))), ended),
      crash.crashed
    ).pipe(
      Effect.catch((error) =>
        refused !== undefined
          ? Effect.fail(refused)
          : heldBefore === undefined || endsPage(error)
          ? Effect.fail(error)
          : Effect.succeed({ _tag: "Held" as const, response: heldBefore })
      ),
      Effect.timeoutOption(yield* leftSince(options.maxWait, before))
    )
    // A body found past the bound is the answer, though failing its request
    // took the rest of the time, and so is a response whose body was read.
    if (Option.isNone(reached)) {
      if (refused !== undefined) return yield* refused
      return heldBefore === undefined ? Option.none<HeldResponse>() : Option.some(heldBefore)
    }
    if (reached.value._tag === "Ended") {
      if (refused !== undefined) return yield* refused
      // The held response, its body read, whose failing the browser answered
      // by ending the navigation before the hold went on.
      if (heldBefore !== undefined) return Option.some(heldBefore)
      const { answer } = reached.value
      if (answer.errorText === undefined) return yield* new NotHeld({ url })
      return yield* navigationFailure(
        page,
        url,
        answer,
        sentRequests,
        leftSince(options.maxWait, before),
        options.through
      )
    }
    // The failed response ends the navigation, which the browser answers at
    // once; within a command's usual time, and the hold's own, so that a
    // browser that stops answering cannot hold the caller, and raced with the
    // crash, whose renderer answers never. The release stops it if need be.
    // A failed navigation command leaves the response the answer; what ends
    // the page does not.
    yield* Effect.raceFirst(Fiber.join(navigating), crash.crashed).pipe(
      Effect.timeoutOption(Duration.min(defaultTimeout, yield* leftSince(options.maxWait, before))),
      Effect.catch((error) => endsPage(error) ? Effect.fail(error) : Effect.succeed(Option.none()))
    )
    return Option.some(reached.value.response)
  }))
})

// What ends a page itself, its renderer's crash, its closing or the
// connection's, rather than one command of it: a hold's response, its body
// read, is not its answer then.
const endsPage = (error: { readonly _tag: string }) =>
  error._tag === "PageCrashed" || error._tag === "CdpTargetGone" || error._tag === "CdpConnectionClosed"

// What is left of `budget` since `since`, a time on the monotonic clock:
// none once it has passed.
const leftSince = (budget: Duration.Input, since: bigint) =>
  Effect.map(
    Clock.monotonicTimeNanos,
    (now) =>
      Duration.max(Duration.zero, Duration.subtract(Duration.fromInputUnsafe(budget), Duration.nanos(now - since)))
  )

// How many of a held body's first bytes `keepHeld` is given: enough for a
// format's signature, such as a PDF's `%PDF-`.
const heldStart = 5

/**
 * The length a response's `Content-Length` gives its body, when every one it
 * sends agrees; `undefined` for none, as for a body sent in chunks. Under a
 * content encoding it is the length sent, which undoing the encoding nearly
 * always lengthens: an encoder shortens what it can, and grows what it cannot
 * by a small fraction. A caller that refuses a body by it refuses the length
 * sent, and so, rarely, one that would have fit once decoded, as one whose
 * gzip header carries optional fields the decoded body does not.
 */
export const declaredLength = (headers: ReadonlyArray<Fetch.HeaderEntry>): number | undefined => {
  const lengths = new Set(
    headers.filter((header) => header.name.toLowerCase() === "content-length")
      .flatMap((header) => header.value.split(","))
      .map((value) => value.trim())
  )
  const [length] = lengths
  return lengths.size === 1 && length !== undefined && /^\d+$/.test(length) ? Number(length) : undefined
}

/**
 * A number of bytes that bounds a body: a whole number, at least 1, which
 * only a decode of this schema makes, or `make` for one known to be such, so
 * that the functions that take one need not check it. Any other, `Infinity`
 * among them, would bound nothing.
 */
export const BodyBytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.brand("BodyBytes"))
export type BodyBytes = typeof BodyBytes.Type

/**
 * Reads a DevTools stream up to `most` bytes more, or to its end, after the
 * pieces `chunks` already holds: its pieces, how many bytes they hold, and
 * whether the stream ended. Each read waits for the bytes to come, so the
 * caller bounds it.
 */
const readStream = Effect.fn("Page.readStream")(function*(
  page: Page,
  handle: IO.StreamHandle,
  most: number,
  chunks: ReadonlyArray<Buffer> = []
) {
  const read: Array<Buffer> = [...chunks]
  const before = chunks.reduce((total, chunk) => total + chunk.length, 0)
  let length = before
  let ended = false
  while (!ended && length - before < most) {
    const answer = yield* page.send(
      "IO.read",
      { handle, size: Math.min(most - (length - before), 1 << 20) },
      { timeout: Duration.infinity }
    )
    const chunk = Buffer.from(answer.data, answer.base64Encoded === true ? "base64" : "utf8")
    read.push(chunk)
    length += chunk.length
    ended = answer.eof
  }
  return { chunks: read, length, ended }
})

/**
 * Reads the body of the held response `requestId` as a DevTools stream,
 * counted as it comes, after the browser has undone its content encoding,
 * so that a body is never read past `maxBodyBytes`. One whose
 * `Content-Length` is over it (`declaredLength`) is not read at all, and one
 * that runs past it is read no further; either fails with `BodyTooLarge`,
 * keeping nothing of it. Given `keepRest`, the body's first
 * `keepRest.startBytes` are read first, or all there are, or one more than
 * `maxBodyBytes` when that is fewer, and `keepRest.keep` says from them
 * whether the rest is read; one it does not keep is those bytes alone,
 * whatever its `Content-Length`, and only one it keeps is refused by it: at
 * once when `keep`, given no bytes, keeps it from its headers alone. The
 * stream is closed once read, or once the read is given up, without waiting
 * for the browser's reply.
 *
 * A body past the bound is given up in the middle, and its response failed
 * then, before the rest of it has come; `onTooLarge` is told of it as it is
 * found, before the stream's close goes to the browser. The protocol leaves a command on a
 * request before its body has arrived undefined; Chrome for Testing 156 ends
 * the navigation at once, which the tests of bodies past the bound check.
 */
const takeBody = Effect.fn("Page.takeBody")(function*(
  page: Page,
  requestId: Fetch.RequestId,
  response: Pick<HeldResponse, "url" | "headers">,
  maxBodyBytes: number,
  keepRest?: { readonly startBytes: number; readonly keep: (start: Uint8Array) => boolean },
  onTooLarge?: (refusal: BodyTooLarge) => void
) {
  const found = new BodyTooLarge({ url: response.url, maxBodyBytes })
  // Told as soon as it is found, so that what closes after, the stream or the connection, cannot come first.
  const tooLarge = Effect.suspend(() => {
    onTooLarge?.(found)
    return Effect.fail(found)
  })
  const declared = declaredLength(response.headers)
  const declaredTooLarge = declared !== undefined && declared > maxBodyBytes
  // A body to be read whole, as one whose headers alone keep it, `keepRest`
  // given no bytes, is refused by its length before any of it is read.
  if (declaredTooLarge && (keepRest === undefined || keepRest.keep(new Uint8Array(0)))) return yield* tooLarge
  // One whose headers alone tell that none of it is kept is none of it, and
  // its stream, which the read does not need, is not asked for.
  if (keepRest?.startBytes === 0 && !keepRest.keep(new Uint8Array(0))) return Buffer.alloc(0)
  // Taken where the caller's time can cut it short, as a stream the browser
  // gives after that is released with the request the caller then fails or
  // lets go; closed once taken, however its read ends, by a command left to
  // run on its own: the caller's time, cut short, waits for no reply to it.
  const { stream } = yield* page.send("Fetch.takeResponseBodyAsStream", { requestId })
  return yield* Effect.ensuring(
    Effect.gen(function*() {
      const start = keepRest === undefined
        ? undefined
        : yield* readStream(page, stream, Math.min(keepRest.startBytes, maxBodyBytes + 1))
      if (start !== undefined && start.length > maxBodyBytes) return yield* tooLarge
      const kept = start !== undefined && keepRest?.keep(Buffer.concat(start.chunks)) === true
      // One `keepRest` keeps is refused by its length once its first bytes
      // have said so, though they are the whole body decoded.
      if (kept && declaredTooLarge) return yield* tooLarge
      const stops = start !== undefined && (start.ended || !kept)
      // One byte past the bound, to tell a body that ends there from a longer one.
      const read = stops
        ? start
        : yield* readStream(page, stream, maxBodyBytes + 1 - (start?.length ?? 0), start?.chunks)
      if (read.length > maxBodyBytes) return yield* tooLarge
      return Buffer.concat(read.chunks)
    }),
    Effect.forkDetach(Effect.ignore(page.send("IO.close", { handle: stream })), { startImmediately: true })
  )
})

/**
 * The longest body `readDocumentBodies` hands back to the page: 72 MiB.
 * Chrome reads a message from its client up to 100 MiB, and ends the whole
 * connection past it (`kReceiveBufferSizeForDevTools` in Chromium's
 * `devtools_pipe_handler.cc`), and a body goes in one message, as base64, a
 * third longer.
 */
export const maxHandBackBytes: BodyBytes = BodyBytes.make(72 * 1024 * 1024)

/** The responses `readDocumentBodies` has read and held, each as it was last. */
export interface DocumentBodies {
  /**
   * The response the document `loaderId` loaded, its body read and handed
   * back; `None` when it was not, or when the page's main frame has since
   * committed another document: only the current one's, and those handed
   * back since, are kept.
   */
  readonly of: (loaderId: Network.LoaderId) => Option.Option<HeldResponse>
  /**
   * The last response held rather than let through, its body read, or as
   * much of it as `keepHeld` was given when it kept none; `None` when none
   * was held.
   */
  readonly held: () => Option.Option<HeldResponse>
  /**
   * That response, when it is the one the document `loaderId` would have
   * loaded: held as decided, too long to hand back, or handed back and
   * refused; `None` when the last one held is another's, or none was.
   */
  readonly heldOf: (loaderId: Network.LoaderId) => Option.Option<HeldResponse>
  /**
   * The last response, read or held, whose body was found longer than
   * `maxBodyBytes`, which is then failed; `None` when none was. It is given
   * as soon as the size is found, before the browser answers the failing,
   * which it may refuse, as for a request a newer navigation replaced:
   * `stopped` gives one whose failing the browser took, or did not answer
   * within its command's time, as it may have taken it.
   */
  readonly tooLarge: () => Option.Option<BodyTooLarge>
  /**
   * The last response the page did not get that a caller reading the page
   * meets in its stead: one read to be handed back and held, too long to hand
   * back, one past the bound, read or held, or a redirect `mayFollow`
   * refused, as `RedirectRefused`; each once the browser has
   * failed its request, or has not answered the failing within its command's
   * time, which counts as failed; none the browser said it no longer had,
   * as one a newer navigation replaced. `None` while there is
   * none. The page keeps the document it had, so a caller reading the page
   * meanwhile reads a document the page has left. A response held as
   * decided, as one Chrome would save, within the bound, is not one: Chrome
   * too leaves the page where it was.
   */
  readonly stopped: () => Option.Option<Stop>
  /**
   * Waits until there is one, and gives the first, as it was when it
   * stopped: `stopped` gives the last, which a later stop may replace.
   */
  readonly whenStopped: Effect.Effect<Stop>
  /** The first response stopped, which `whenStopped` gives, at once; `None` until one is. */
  readonly firstStopped: () => Option.Option<Stop>
  /**
   * Waits until no response the page did not get is still being failed:
   * once one is, `stopped` says whether the browser still had it. A caller
   * that ends meanwhile, its page settled or its time up, reads its end as
   * that response's.
   */
  readonly settled: Effect.Effect<void>
  /** The response being failed that `stopped` would then give, while one is; `None` once none is. */
  readonly stopping: () => Option.Option<Stop>
}

/**
 * What `readDocumentBodies` does with a response to one of the page's own
 * documents: lets it through unread; reads its body and then hands it to
 * the page, so that the page loads it as it would have; or reads its body
 * and fails it, holding it as `navigateHeld` does, so that the page keeps the
 * document it had and the browser does nothing with the response, such as
 * save it as a file.
 */
export type BodyReading = "unread" | "read" | "held"

/** How `readDocumentBodies` reads the page's document responses. */
export interface DocumentBodiesOptions {
  /** What to do with a response, by its status and headers, as they arrive. */
  readonly decide: (response: Pick<HeldResponse, "url" | "status" | "headers">) => BodyReading
  /**
   * Runs with each response to be read or held, its status and headers, the
   * loader's id of the document it is the response to, and how many times
   * the document's request was sent before the one it answers
   * (`sentBefore`), before its body: a body that is slow to come, or never
   * comes, delays nothing it does.
   */
  readonly onRead?: (
    response: Pick<HeldResponse, "url" | "status" | "headers"> & {
      readonly loaderId: Network.LoaderId
      readonly sentBefore: number
    }
  ) => Effect.Effect<void>
  /** Whether to read the rest of a held body, from its headers and its first five bytes; all of it unless given. */
  readonly keepHeld?: (response: Pick<HeldResponse, "url" | "status" | "headers">, start: Uint8Array) => boolean
  /** The longest body to read, in bytes, once the browser has undone its content encoding. */
  readonly maxBodyBytes: BodyBytes
  /** The longest body to hand back to the page, in bytes: `maxHandBackBytes` unless given, and never more. */
  readonly maxHandBackBytes?: BodyBytes
  /**
   * Asked of each redirect of the page's own document as its response
   * arrives, the redirects of a document the page goes to by itself
   * included: one it answers `false` for is failed there, before the browser
   * follows it, so that its target is never requested, and is then
   * `stopped`, as `RedirectRefused`, if the browser still had it. Every
   * redirect is followed unless given.
   */
  readonly mayFollow?: (redirect: Redirect) => Effect.Effect<boolean>
  /**
   * A navigation of the page's sent through a page
   * (`NavigateOptions.through`): the browser's own redirect from that page,
   * `from`, to the navigation's URL, `to`, which no site sent, goes on unread
   * and is never asked of `mayFollow`. That is a redirect from the first
   * request for that page in a chain of the page's own frame, of the
   * navigation sent through it, that leads to `to`; a redirect from that
   * page to anywhere else is the site's, whatever its headers say. The first
   * such redirect after this is called names that navigation by
   * its loader (its `networkId`), which a Critical-CH restart's return to
   * the page keeps, and only a redirect of that loader is the browser's
   * after it. Another navigation of the page's, as a later visit to that
   * page, has a loader of its own, and its redirect is the site's, asked of
   * as any other, however the navigation sent through ended: a commit, a
   * response with no content, as a 204, or a failure.
   */
  readonly through?: AnsweredThrough
}

/**
 * A navigation sent through a page (`NavigateOptions.through`), as
 * `DocumentBodiesOptions.through` names it: the page it is sent through,
 * `from`, by its URL, and the navigation's own URL, `to`, which the
 * browser's redirect from that page leads to.
 */
export interface AnsweredThrough {
  readonly from: string
  readonly to: string
}

// The statuses of a response the page does not load in place of its
// document: it keeps the one it has.
const noDocument: ReadonlySet<number> = new Set([204, 205])

// The headers a response read is handed back without: its cookies, which
// the network layer stored as the headers arrived, and which Chromium's
// interception may apply again from a response handed back
// (`InterceptionJob::ProcessSetCookies`), though Chrome for Testing 156
// applied none of a navigation's, even changed; and its encoding and length,
// since the body read is the one the browser decoded.
const notHandedBack: ReadonlySet<string> = new Set(["set-cookie", "content-encoding", "content-length"])

/**
 * Reads the body of each response to the page's own documents, from now
 * until the calling scope closes, as `options.decide` says from its headers,
 * as it arrives and before the page gets it: the navigation's, and every
 * document the page goes on to. Redirects, frames' documents and failed
 * responses go through unread, a redirect once `options.mayFollow`, if
 * given, has let it. Each body is read as a DevTools stream,
 * counted as it comes, after the browser has undone its content encoding,
 * up to `options.maxBodyBytes`: a response whose `Content-Length` is longer
 * is not read at all, but for a held one whose first five bytes `keepHeld`
 * decides from, which are read first, and one whose body runs longer is read
 * no further. `tooLarge` gives either at once, and the browser is asked to
 * fail it, so that the page keeps the document it had; it may refuse, as
 * for a response a newer navigation replaced, which the page then goes on
 * to, and `stopped` gives one whose failing it took, or did not answer. So
 * one response's body never makes the caller hold more.
 *
 * A response read reaches the page only once its whole body has arrived, and
 * then as a response made of what was read, with `Fetch.fulfillRequest`: a
 * body taken as a stream cannot go on unchanged, and the browser's own whole
 * read of a body (`Fetch.getResponseBody`) has no bound. The response handed
 * back keeps its status and headers but its `Set-Cookie`, `Content-Encoding`
 * and `Content-Length`; the page then sees in its navigation timing no
 * protocol and no time for the final response's headers, and for a body
 * that was sent compressed, no encoding, and encoded and transferred sizes
 * of the body as decoded. A body longer than `options.maxHandBackBytes`
 * cannot be handed back, and is held instead, as is one the browser refuses
 * to take back. A response whose body could not be read goes through unread
 * when its body was not yet taken, and is failed otherwise. Each response
 * read to be handed back that is too long to hand back, and each past the
 * bound, held or not, is `stopped`, wherever the page met it, once the
 * browser has failed its request, or has not answered the failing within
 * its command's time; one the browser said it no longer had is not.
 *
 * A held response's body is read the same way, but once its first five
 * bytes have come, or all there are, `options.keepHeld` says from them and
 * the response's headers whether the rest is read; one it does not keep is
 * held with those bytes alone, as soon as they come, however long the rest
 * would take. A held response is never let through.
 *
 * The responses are held at the response stage of the DevTools Fetch domain,
 * as `navigateHeld` holds one, so in a Chrome build other than Xrio Browser
 * a document's request after a redirect carries its client hints where the
 * first request had them, as `navigateHeld` describes. The responses read
 * are kept by the request's network id, which for a navigation's document
 * Chrome makes its loader's id, so that the document a page loaded finds
 * its response.
 */
export const readDocumentBodies = Effect.fn("Page.readDocumentBodies")(function*(
  page: Page,
  options: DocumentBodiesOptions
) {
  yield* releasedOn(page)
  const responses = new Map<string, HeldResponse>()
  let held: HeldResponse | undefined
  // The loader whose response `held` is.
  let heldBy: string | undefined
  let tooLarge: BodyTooLarge | undefined
  let stopped: Stop | undefined
  // The first response stopped, which `whenStopped` and `firstStopped` give.
  const firstStopped = yield* Deferred.make<Stop>()
  let first: Stop | undefined
  // The responses being failed that would then be stopped, and whether none is.
  const stopping = new Set<Stop>()
  let lastStopping: Stop | undefined
  const noneStopping = yield* Latch.make(true)
  const stop = (response: Stop) =>
    Effect.andThen(
      Effect.sync(() => {
        stopped = response
        first ??= response
      }),
      Effect.asVoid(Deferred.succeed(firstStopped, response))
    )
  const maxHandBack = Math.min(options.maxHandBackBytes ?? maxHandBackBytes, maxHandBackBytes)
  // The paused responses, with the browser's reports that a document's request
  // is sent, on one subscription, so that each response is counted in its
  // place among its request's sendings (`countSent`).
  const paused = yield* page.listenAll(["Network.requestWillBeSent", "Fetch.requestPaused"])
  // The loader of the navigation sent through the page, once the browser's first redirect for it has named it
  // (`DocumentBodiesOptions.through`).
  let answeredLoader: string | undefined
  const sentBefore = new Map<string, number>()
  // Only the page's current document is read, and the bodies of those it has
  // left would add up, document by document: each the main frame commits lets
  // go of every other's, a newer navigation having ended theirs. One handed
  // back that the page does not load, a 204 or a 205, leaves the document
  // and its body as they were, and keeps nothing of its own. One taken back
  // lets go of all but the current document's body and the one taken back
  // just before it: so at most three are kept once the browser has answered
  // each hand-back. A body is kept from before it is handed back, as the
  // page may load it at once, and the others go only once the browser has
  // taken it; responses are read one at a time, so while one is handed
  // back, four may be kept.
  let current: string | undefined
  // The documents whose bodies are being handed back, the browser yet to say whether it took them.
  const handingBack = new Set<string>()
  // The order each document's body was handed back in, so that a commit lets
  // go only of those handed back before it: the browser may report a
  // document's commit after it has taken the next one back.
  const handedBackAt = new Map<string, number>()
  let handBacks = 0
  const committed = yield* page.listen("Page.frameNavigated")
  yield* committed.pipe(
    Stream.runForEach(({ frame }) =>
      Effect.sync(() => {
        if (frame.parentId !== undefined) return
        current = frame.loaderId
        // But for those being handed back now, and those handed back after
        // it, which the page may commit next; a document not handed back keeps
        // the last that was.
        const committedAt = handedBackAt.get(frame.loaderId) ?? Math.max(-1, ...handedBackAt.values()) - 1
        for (const loaderId of responses.keys()) {
          const at = handedBackAt.get(loaderId) ?? -1
          if (loaderId === frame.loaderId || handingBack.has(loaderId) || at > committedAt) continue
          responses.delete(loaderId)
          handedBackAt.delete(loaderId)
        }
      })
    ),
    Effect.forkScoped
  )
  // Released as `navigateHeld`'s hold is (`releaseHold`).
  yield* Effect.acquireRelease(
    page.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }]
    }),
    () => releaseHold(page)
  )
  yield* paused.pipe(
    Stream.runForEach((report) => {
      if (report.method === "Network.requestWillBeSent") {
        countSent(sentBefore, page, report.params)
        return Effect.void
      }
      const event = report.params
      const { networkId, requestId } = event
      const status = event.responseStatusCode
      const headers = event.responseHeaders ?? []
      const url = event.request.url
      const own = event.frameId === page.targetId && event.responseErrorReason === undefined
      const redirect = followsAsRedirect(status, headers)
      const reading = own && status !== undefined && networkId !== undefined && !redirect
        ? options.decide({ url, status, headers })
        : "unread"
      const goOn = page.send("Fetch.continueRequest", { requestId })
      // Whether the browser failed it: it refuses a request it no longer has, as when a newer navigation replaced it.
      // Refused only when the browser says so: one it does not answer, as
      // one the command's own time runs out on, still had the request.
      const failed = page.send("Fetch.failRequest", { requestId, errorReason: "Aborted" }).pipe(
        Effect.as(true),
        Effect.catchTag("CdpProtocolError", () => Effect.succeed(false)),
        Effect.catch(() => Effect.succeed(true))
      )
      const fail = Effect.asVoid(failed)
      // Failed, and then stopped, if the browser still had it; `settled` waits
      // for it meanwhile, and `stopping` gives it.
      const failAndStop = Effect.fn("Page.failAndStop")(function*(stops: Stop) {
        stopping.add(stops)
        lastStopping = stops
        yield* Effect.gen(function*() {
          yield* noneStopping.close
          if (yield* failed) yield* stop(stops)
        }).pipe(
          Effect.ensuring(Effect.suspend(() => {
            stopping.delete(stops)
            if (stopping.size > 0) return Effect.void
            lastStopping = undefined
            return Effect.asVoid(noneStopping.open)
          }))
        )
      })
      const { mayFollow } = options
      if (
        networkId !== undefined && isAnsweredThrough(page, options.through, event) &&
        (answeredLoader ?? networkId) === networkId
      ) {
        answeredLoader = networkId
        return Effect.ignore(goOn)
      }
      if (own && redirect && status !== undefined && mayFollow !== undefined) {
        const asked = redirectOf(event, status, headers)
        return Effect.flatMap(
          mayFollow(asked),
          (follows) =>
            follows
              ? Effect.ignore(goOn)
              : failAndStop(new RedirectRefused({ url: asked.url, target: asked.target, requestId: asked.requestId }))
        )
      }
      // A response the page has gone from cannot go on, and needs not.
      if (reading === "unread" || status === undefined || networkId === undefined) return Effect.ignore(goOn)
      const response = { url, status, headers }
      const keepHeld = options.keepHeld
      // Held, and failed; then, when `stops`, stopped, so that a caller that
      // ends with it finds the request failed already.
      const hold = (body: Uint8Array, stops: boolean) =>
        Effect.sync(() => {
          held = { ...response, body }
          heldBy = networkId
          return held
        }).pipe(Effect.flatMap((heldNow) => stops ? failAndStop(heldNow) : fail))
      // Kept from before it is handed back, as the page may load it at once;
      // taken, the bodies of the others but the current document's go, and all
      // but one go once the page's main frame commits one of them (above).
      // Refused, it is held instead, and not stopped: Chrome refuses a
      // request it no longer has, as when a newer navigation replaced it.
      const handBack = Effect.fn("Page.handBack")(function*(body: Uint8Array) {
        responses.set(networkId, { ...response, body })
        handingBack.add(networkId)
        const taken = yield* page.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: status,
          responseHeaders: headers.filter(({ name }) => !notHandedBack.has(name.toLowerCase())),
          body: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("base64")
        }).pipe(
          // Refused only when the browser says so; one it does not answer, as
          // one the command's own time runs out on, may yet have been taken.
          Effect.as(true),
          Effect.catchTag("CdpProtocolError", () => Effect.succeed(false)),
          Effect.catch(() => Effect.succeed(true)),
          Effect.ensuring(Effect.sync(() => void handingBack.delete(networkId)))
        )
        if (!taken && current !== networkId) {
          responses.delete(networkId)
          yield* hold(body, false)
          return
        }
        // One the page does not load, as a 204 or a 205, is no document it
        // commits: nothing of it is kept, and it lets go of no other's.
        if (noDocument.has(status)) {
          if (current !== networkId) responses.delete(networkId)
          return
        }
        // Taken, or the page's document already: numbered, and kept, with
        // the current document's and the one taken back just before, whose
        // commit the browser may report after this was taken; the others go.
        const at = handBacks++
        handedBackAt.set(networkId, at)
        for (const loaderId of responses.keys()) {
          if (loaderId === networkId || loaderId === current || handingBack.has(loaderId)) continue
          if ((handedBackAt.get(loaderId) ?? -1) === at - 1) continue
          responses.delete(loaderId)
          handedBackAt.delete(loaderId)
        }
      })
      const onRead = options.onRead?.({ ...response, loaderId: networkId, sentBefore: sentBefore.get(networkId) ?? 0 })
      return (onRead ?? Effect.void).pipe(
        Effect.andThen(
          takeBody(
            page,
            requestId,
            response,
            options.maxBodyBytes,
            reading === "held" && keepHeld !== undefined
              ? { startBytes: heldStart, keep: (start) => keepHeld(response, start) }
              : undefined,
            // Given as soon as it is found, before the stream's close goes to the browser.
            (refusal) => {
              tooLarge = refusal
            }
          )
        ),
        Effect.matchEffect({
          onSuccess: (body) =>
            reading === "held" ? hold(body, false) : body.length > maxHandBack ? hold(body, true) : handBack(body),
          onFailure: (error) => {
            if (error instanceof BodyTooLarge) {
              tooLarge = error
              // Stopped, wherever the page met it: a body past the bound is one read whole, or kept to be.
              return failAndStop(error)
            }
            // Not read: on, if its body was not taken; failed, if it was, as the browser then refuses to go on.
            return reading === "held" ? fail : goOn.pipe(Effect.catch(() => fail))
          }
        })
      )
    }),
    Effect.forkScoped
  )
  const bodies: DocumentBodies = {
    of: (loaderId) => Option.fromNullishOr(responses.get(loaderId)),
    held: () => Option.fromNullishOr(held),
    heldOf: (loaderId) => heldBy === loaderId ? Option.fromNullishOr(held) : Option.none(),
    tooLarge: () => Option.fromNullishOr(tooLarge),
    stopped: () => Option.fromNullishOr(stopped),
    whenStopped: Deferred.await(firstStopped),
    firstStopped: () => Option.fromNullishOr(first),
    settled: noneStopping.await,
    stopping: () => Option.fromNullishOr(lastStopping)
  }
  return bodies
})

/**
 * The page's HTML, as the browser gave it, was longer than its reader takes,
 * `maxBytes`: the browser's answer was longer, the HTML as Chrome writes it
 * in JSON, every UTF-16 code unit outside ASCII as a six-byte `\uXXXX`
 * escape and a quote or a backslash as two bytes, so none of it was kept.
 */
export class HtmlTooLarge extends Schema.TaggedError<HtmlTooLarge>()("HtmlTooLarge", {
  /** The bound it passed, in bytes. */
  maxBytes: Schema.Number
}) {}

/**
 * The page's current HTML, as the browser has built it. Read through the DOM
 * domain, so no script runs in the page. Bounded only by the connection's
 * own bound on a message; `contentWithin` reads it up to a bound of its own.
 * A page that goes on to another document between the read's two commands
 * is read again, as `onCurrentDocument` reads it, until its caller's time
 * ends the read.
 *
 * The content of every shadow root the page created, open or closed, is
 * included as a `<template shadowrootmode>` element inside its host, the
 * markup of declarative shadow DOM: pages built from web components keep
 * their text there. The browser's own shadow roots, such as a video's
 * controls, are never included.
 */
export const content = Effect.fn("Page.content")(function*(page: Page) {
  return yield* readContent(page, (channel, nodeId) => outerHtmlOf(channel, { nodeId }, undefined))
})

/**
 * The page's current HTML, as `content` reads it, up to `maxBytes`, the
 * longest the browser's answer may be: the HTML as Chrome writes it in JSON,
 * every UTF-16 code unit outside ASCII as a six-byte escape, and at least
 * 64 KiB, as the connection reads no answer by less. Past it, the read fails
 * with `HtmlTooLarge` once the answer has ended, none of it kept past the
 * bound; an answer the browser stops partway ends as an answer that never
 * comes does, at the command's time. An answer past a lower bound of the
 * connection's own (`ConnectionOptions.maxMessageBytes`) fails as any
 * command's does, with `CdpMessageTooLarge`.
 */
export const contentWithin = Effect.fn("Page.contentWithin")(
  function*(page: Page, maxBytes: BodyBytes, { readAgain }: ReadAgainOptions = {}) {
    return yield* readContent(page, (channel, nodeId) => outerHtmlWithin(channel, { nodeId }, maxBytes), readAgain)
  }
)

/** What a read on the page's current document tells its caller of what the page took away from it. */
export interface ReadAgainOptions {
  /** Told what the page took away, and when, each time the read is made again for it (`onCurrentDocument`). */
  readonly readAgain?: (taken: TakenAway) => Effect.Effect<void>
}

// The HTML of the document or element `node` names, its answer read as `options` bound it.
const outerHtmlOf = (
  channel: Channel,
  node: { readonly nodeId: DOM.NodeId } | { readonly backendNodeId: DOM.BackendNodeId },
  options: SendOptions | undefined
) =>
  Effect.map(
    channel.send("DOM.getOuterHTML", { ...node, includeShadowDOM: true }, options),
    ({ outerHTML }) => outerHTML
  )

// The same, up to `maxBytes`, as `contentWithin` reads it, or the whole of it without a bound.
const outerHtmlWithin = (
  channel: Channel,
  node: { readonly nodeId: DOM.NodeId } | { readonly backendNodeId: DOM.BackendNodeId },
  maxBytes: BodyBytes | undefined
) =>
  maxBytes === undefined ? outerHtmlOf(channel, node, undefined) : outerHtmlOf(channel, node, {
    maxBytes: MessageBytes.make(maxBytes)
  }).pipe(
    // Past this read's own bound, not the connection's lower one.
    Effect.catchTag("CdpMessageTooLarge", (error): Effect.Effect<never, CdpMessageTooLarge | HtmlTooLarge> =>
      error.maxBytes >= Math.max(maxBytes, checkedFrom)
        ? Effect.fail(new HtmlTooLarge({ maxBytes: error.maxBytes }))
        : Effect.fail(error))
  )

// The page's HTML: its document's node read, and then that node's HTML by `outer`, read again from the first should
// the page take the document away between the two (`onCurrentDocument`).
const readContent = Effect.fn("Page.readContent")(function*<E>(
  page: Page,
  outer: (channel: Channel, nodeId: DOM.NodeId) => Effect.Effect<string, E>,
  readAgain?: (taken: TakenAway) => Effect.Effect<void>
) {
  return yield* onCurrentDocument(page, (channel) =>
    Effect.gen(function*() {
      const { root } = yield* channel.send("DOM.getDocument", { depth: 0 })
      return yield* outer(channel, root.nodeId)
    }), readAgain)
})

/**
 * Watches the main document until the calling scope closes. Its snapshot
 * pairs the current frame's loader with that loader's response, including
 * redirects that happen after `navigate` returns, and tells whether the main
 * frame is on its way to another document. Each event is taken as the
 * connection reads it, so a snapshot reflects every event the browser sent
 * before it answered the snapshot's last read of the frame. Once the page's
 * renderer has crashed, a snapshot fails with `PageCrashed`, one already
 * waiting for the browser's answer included, which a crashed renderer never
 * gives. No script runs in the page.
 */
export const observeDocument = Effect.fn("Page.observeDocument")(function*(page: Page) {
  // Set up in a child of the calling scope, closed at once when setting up
  // fails or is interrupted, so as to leave neither an observer nor its
  // finalizer behind.
  return yield* releaseOnFailure(watchDocument(page))
})

const watchDocument = (page: Page) =>
  Effect.gen(function*() {
    // Done once the page's renderer has crashed: the browser never answers a
    // command it would pass to that renderer, so a read waiting on one ends
    // with the crash rather than a command's whole limit later. Set as each
    // crash event arrives, before the first read of the frame too, and by the
    // same handler as `progress` after it, so that no crash goes unseen.
    const crash = yield* Deferred.make<void>()
    // The events that come before the first read of the frame, taken once it is known.
    const early: Array<Observed> = []
    let take: (item: Observed) => void = (item) => {
      early.push(item)
      if (item.method === "Inspector.targetCrashed") Deferred.doneUnsafe(crash, Exit.void)
    }
    yield* page.observe(observedEvents, (item) => take(item))
    // The first read, raced with the crash, of a page that is at its blank
    // document until it reports another.
    const crashedFirst = Deferred.await(crash).pipe(
      Effect.andThen(Effect.suspend(() => {
        const committed = early.findLast((item) =>
          item.method === "Page.frameNavigated" && item.params.frame.parentId === undefined
        )
        return Effect.fail(
          new PageCrashed({
            url: committed?.method === "Page.frameNavigated" ? committed.params.frame.url : "about:blank"
          })
        )
      }))
    )
    const { frameTree: { frame } } = yield* Effect.raceFirst(page.send("Page.getFrameTree"), crashedFirst)
    let progress: Progress = {
      frameId: frame.id,
      loaderId: frame.loaderId,
      url: frame.url,
      lifecycle: new Set(),
      responses: new Map(),
      errorPage: frame.unreachableUrl !== undefined,
      crashed: false
    }
    const documentRequests = new Map<Network.RequestId, Network.LoaderId>()
    const failures = new Map<Network.LoaderId, string>()
    // The main frame's requests of each of its latest documents, and when each loaded (`mainFrameRequests`); unlike
    // Chrome's `networkIdle`, which is said once a document, a count tells whether a document is idle now, though
    // the page asks for more after it. Times on the connection's monotonic clock, read as each event is taken.
    const clock = yield* Clock.Clock
    const monotonicMs = () => Number(clock.monotonicTimeNanosUnsafe()) / 1_000_000
    const requests = mainFrameRequests(frame.id)
    // The document responses of each of the page's frames below the main one
    // that the page's network reports, by the frame, until it goes, and by
    // the loader of the document each brought: the latest `frameLoaders` of
    // each, so that a later document's does not take the place of one a read
    // of the frame still holds.
    const frameResponses = new Map<PageDomain.FrameId, Map<Network.LoaderId, Network.Response>>()
    // From the page's request to take the main frame to another document, as a
    // click on a link or a form's submission makes, until a document commits or
    // the frame stops loading, as it does for a response that is no page, such
    // as a 204 or a download. A navigation within the document, to an anchor or
    // by `pushState`, is none, and neither is a link opened in a new tab or
    // downloaded. `history.back()` starts in a task of the page's own
    // and makes no frameRequestedNavigation event.
    let navigating = false
    // How many documents the main frame has committed, so that a read can tell one came while it waited.
    let commits = 0
    const live = (item: Observed) => {
      requests.take(item, monotonicMs())
      if (item.method === "Page.frameRequestedNavigation") {
        if (item.params.frameId === frame.id && item.params.disposition === "currentTab") navigating = true
        return
      }
      if (item.method === "Page.frameStoppedLoading") {
        if (item.params.frameId === frame.id) navigating = false
        return
      }
      if (item.method === "Page.frameNavigated" && item.params.frame.id === frame.id) {
        navigating = false
        commits++
      }
      if (item.method === "Network.requestWillBeSent") {
        const { frameId, loaderId, requestId, type } = item.params
        if (type === "Document" && frameId === frame.id) documentRequests.set(requestId, loaderId)
        return
      }
      if (item.method === "Network.dataReceived" || item.method === "Network.loadingFinished") return
      // A frame swapped into another process, as one that goes to another site is, stays the page's.
      if (item.method === "Page.frameDetached") {
        if (item.params.reason === "remove") frameResponses.delete(item.params.frameId)
        return
      }
      if (
        item.method === "Network.responseReceived" && item.params.type === "Document" &&
        item.params.frameId !== undefined && item.params.frameId !== frame.id
      ) {
        const byLoader = frameResponses.get(item.params.frameId) ?? new Map<Network.LoaderId, Network.Response>()
        byLoader.delete(item.params.loaderId)
        byLoader.set(item.params.loaderId, item.params.response)
        for (const oldest of byLoader.keys()) {
          if (byLoader.size <= frameLoaders) break
          byLoader.delete(oldest)
        }
        frameResponses.set(item.params.frameId, byLoader)
      }
      if (item.method === "Network.loadingFailed") {
        const loaderId = documentRequests.get(item.params.requestId)
        if (loaderId !== undefined && !item.params.canceled && item.params.errorText !== emptyHttpError) {
          failures.set(loaderId, item.params.errorText)
        }
        return
      }
      progress = advance(progress, item)
      if (item.method === "Inspector.targetCrashed") Deferred.doneUnsafe(crash, Exit.void)
    }
    // The early events are taken, and every later one as the connection reads
    // it, in one step, so that none the connection reads comes between them.
    // One it cannot take fails the snapshot as `UnreadableEvent`.
    let replaying: Observed | undefined
    yield* Effect.try({
      try: () => {
        for (const item of early) {
          replaying = item
          live(item)
        }
        early.length = 0
        take = live
      },
      catch: () => new UnreadableEvent({ method: replaying?.method ?? "" })
    })
    // Fails with `PageCrashed` once the renderer has crashed, and never succeeds.
    const crashed = Deferred.await(crash).pipe(
      Effect.andThen(Effect.suspend(() => Effect.fail(new PageCrashed({ url: progress.url }))))
    )
    const snapshot = Effect.fn("Page.documentSnapshot")(function*() {
      // A document's response can come a moment after the frame's answer, as
      // the network reports it apart from the page: give it that moment;
      // absence stays explicit. A document that commits from when the frame
      // is asked for until the snapshot gives its result, the wait and what
      // follows it included, may make the answer stale: the browser may have
      // answered before the commit or after it, and the count of commits
      // cannot tell which, so the frame is read again, up to
      // `frameReads` times; a page that goes on committing is then given as
      // still on its way. A crashed renderer answers no read, so a crash
      // already taken sends none, and one taken during a read or its wait
      // ends both at once.
      const readAndWait = (before: number) =>
        Effect.gen(function*() {
          const read = (yield* page.send("Page.getFrameTree")).frameTree.frame
          if (isWebUrl(read.url)) {
            for (let pending = 0; pending < 100; pending++) {
              const answered = progress.responses.has(read.loaderId) || failures.has(read.loaderId)
              // The observer counts commits as the connection reads them, between these waits.
              if (answered || commits !== before) break
              yield* Effect.sleep("1 millis")
            }
          }
          return read
        })
      // Each read's commits are counted from when it began, and compared in
      // the same step as what is given below, so that no commit taken in
      // between is missed.
      let currentFrame: PageDomain.Frame
      let before: number
      let reads = 0
      do {
        // Done at once when the crash is taken already, so that no read is sent.
        if (progress.crashed) return yield* crashed
        before = commits
        currentFrame = yield* Effect.raceFirst(readAndWait(before), crashed)
        reads++
      } while (commits !== before && reads < frameReads)
      const movedOn = commits !== before
      const current = progress
      // The crash may have come after the frame tree answered.
      if (current.crashed) return yield* crashed
      const reached = toDocument(
        current,
        currentFrame.loaderId,
        currentFrame.unreachableUrl ?? currentFrame.url,
        currentFrame.unreachableUrl !== undefined
      )
      const now = monotonicMs()
      return {
        ...toNavigation(reached, isQuiet(reached, requests, now)),
        loaderId: reached.loaderId,
        /**
         * The page's revision as the frame was read for this document: how
         * many documents the main frame had committed then, as `revision`
         * counts them, so that a later count tells whether the page has left
         * this document since, though it came back to it.
         */
        revision: before,
        /**
         * Whether the document has loaded and its network is idle now: none
         * of the main frame's http(s) requests it made counted in flight for
         * half a second, where Chrome's measure, one of the two
         * `networkQuiet` takes, allows two. A page an app draws from data it
         * asks for after its load can hold two such requests open long after
         * it is quiet. Unlike `networkQuiet`, which once said stays said, it
         * tells whether the network is idle now. The driver counts them from the page's
         * network, as `RequestCount` says: a request stops counting once it
         * ends, once its response has come and no data has for a second, or,
         * a beacon or a CORS preflight, once it has been open two seconds, as
         * does a POST to another Site that has had no response in that time,
         * until one comes; so a body the page never reads, or a beacon or a
         * report the site never answers, holds it no longer, where Chrome
         * counts each in flight for good.
         */
        networkIdle: reached.lifecycle.has("load") && requests.idle(reached.loaderId, now),
        networkError: failures.get(reached.loaderId),
        /**
         * Whether the page has asked to take the main frame to another
         * document, which has neither committed nor stopped loading yet. The
         * page asks while it handles the input that leads there, before the
         * browser answers that input's command, though a form's submission may
         * start only in a later task. `history.back()` starts in a task
         * of the page's own. A read sent right after input can reach the page
         * first and return the document it is leaving. A caller that needs the
         * destination waits for it, as with navigation a script starts on a
         * timer. While a navigation to another document is under way, the
         * browser can hold the commands it passes to the page, this read
         * included, until the navigation commits or stops.
         * The `navigating` flag is also true if a document committed during
         * each of the snapshot's reads of the frame. In that case, the last
         * read can name a document the page has already left.
         */
        navigating: navigating || movedOn
      }
    })
    return Object.assign(snapshot, {
      /**
       * Whether the page may still be bringing the document `loaderId` its
       * data, as the page's network and frame have reported so far, at once
       * and with no command, so that a caller can tell while the browser
       * holds a read: a request of the document's, but a beacon or a
       * preflight, counted in flight in the last half second, as a
       * snapshot's `networkIdle` counts them, since the next of a chain of
       * them follows the one before at once; or a navigation the page asked
       * for under way, which takes it to the document it is going to.
       */
      awaitingData: (loaderId: Network.LoaderId): boolean =>
        navigating || requests.awaitingData(loaderId, monotonicMs()),
      /**
       * Fails with `PageCrashed` once the page's renderer has crashed, and
       * never succeeds: a read the page's renderer would answer can race it,
       * since a crashed renderer answers nothing.
       */
      crashed,
      /**
       * The response the document of `frameId`, a frame below the main one,
       * that `loaderId` loaded came with, as the page's network reported it,
       * at once and with no command, whatever address the document has given
       * itself since, as with `history.replaceState`, and whatever documents
       * the frame went on to after it, of its latest `frameLoaders`. None when
       * the network reported none for that document, as for one no response
       * brought, or a frame that has gone.
       */
      frameResponse: (frameId: PageDomain.FrameId, loaderId: Network.LoaderId): Network.Response | undefined =>
        frameResponses.get(frameId)?.get(loaderId),
      /**
       * How many documents the main frame has committed since the page was
       * first watched, as their events have told so far, at once and with no
       * command: one that commits counts here as soon as the connection reads
       * its event, before a snapshot reads the frame, and after a crash too.
       * It only grows, a document restored from the back-forward cache
       * included, so a document the page left and came back to is told apart
       * from one it never left.
       */
      revision: (): number => commits
    })
  })

/**
 * Whether a document is a PDF, which Chrome shows in its PDF viewer, by the
 * type Chrome reports for it: the viewer's page holds none of the PDF's text.
 */
export const showsPdf = (document: Pick<Navigation, "response">): boolean =>
  document.response?.mimeType === "application/pdf"

/** Reads which document the page holds now, as `observeDocument` returns it. */
export type CurrentDocument = Effect.Success<ReturnType<typeof observeDocument>>

/**
 * How many times a document snapshot reads the frame when a document commits
 * during each read and its wait for the document's response: enough for a
 * page that goes on to another document or two by itself as it is read, by a
 * script or a refresh, and few enough that a page that never settles is given
 * at once as still on its way. A redirect commits no document of its own.
 */
const frameReads = 3

/** What `readDocument` reads besides the HTML. */
export interface ReadDocumentOptions {
  /**
   * A selector whose elements' drawn sizes, as `drawnSizes` measures them,
   * to read of the same document: none are read without one.
   */
  readonly drawnSelector?: string
  /** The minimum size to read, as `drawnSizes`' `atLeast`; only with `drawnSelector`. */
  readonly drawnAtLeast?: DrawnSize
  /** The longest HTML to read, as `contentWithin` reads it: past it, the read fails with `HtmlTooLarge`. */
  readonly maxHtmlBytes?: BodyBytes
  /**
   * Told what the page took away, and when, each time its HTML or its sizes
   * are read again for it, as `onCurrentDocument` reads them, and each time
   * the document changed between the two reads of `current`, as its document:
   * timed at the first time those reads were refused for the document they
   * named, when they were, since the page had left it by then, and otherwise
   * as the second read of `current` is asked for.
   */
  readonly readAgain?: (taken: TakenAway) => Effect.Effect<void>
}

/**
 * Reads the page's HTML between two calls of `current`, from
 * `observeDocument`, and returns it with the second when both name the same
 * document, so that the HTML and the document's response are of one document.
 * With `drawnSelector`, it also reads the sizes at which that document draws
 * the selector's elements. A page that went on to another document meanwhile
 * is read again, and one that takes away the document, or an element, that
 * its HTML's or its sizes' read names between two of that read's commands has
 * that read made again, as `onCurrentDocument` makes it: each at once the
 * first time, and then `readAgainStep` apart, as often as the page goes on
 * so, with no bound of its own, `readAgain` told each time, so that only the
 * caller's time ends it. A page whose renderer crashes while it is read
 * fails with `PageCrashed` at once, a read of its HTML or its sizes already
 * waiting included. When the page holds one of Chrome's own error pages, as
 * for an HTTP error without a body, or its PDF viewer, whose page holds none
 * of the PDF's text, its HTML is empty and nothing is drawn: nothing of it is
 * the site's. Fails with `InvalidSelector` for a `drawnSelector` the browser
 * cannot read, and with `HtmlTooLarge` for an HTML longer than `maxHtmlBytes`
 * when the page is still on that document; one it went on from meanwhile is
 * read again. The page is on the same document only at the same revision of
 * its commits (`revision`), so one it left and came back to while it was
 * read, as from the back-forward cache, is read again too.
 */
export const readDocument = Effect.fn("Page.readDocument")(
  function*(
    page: Page,
    current: CurrentDocument,
    { drawnAtLeast, drawnSelector, maxHtmlBytes, readAgain }: ReadDocumentOptions = {}
  ) {
    for (let tries = 0;; tries++) {
      yield* paceReadAgain(tries)
      const before = yield* current()
      // The first time this try's reads were refused for the document they named, which the page had left by then.
      let documentRefused: TakenAway | undefined
      const told = readAgain === undefined ? undefined : (taken: TakenAway) => {
        if (taken.what === "document") documentRefused ??= taken
        return readAgain(taken)
      }
      // The document as the page now holds it, and when `before` was left by: at that first refusal, or else the
      // moment it was asked for, however long the answer takes, as when it waits for the document's response.
      const lookAgain = Effect.map(
        Effect.zip(takenNow("document"), current()),
        ([asked, now]) => [documentRefused ?? asked, now] as const
      )
      const sitesOwn = !before.errorPage && !showsPdf(before)
      // Raced with the crash, which these reads would otherwise wait out for
      // a command's whole limit.
      const html = sitesOwn
        ? yield* Effect.raceFirst(
          readContent(page, (channel, nodeId) => outerHtmlWithin(channel, { nodeId }, maxHtmlBytes), told),
          current.crashed
        ).pipe(
          // An HTML too long is this document's only when the page is still on it: one it went on from is read
          // again, as any document that changed while it was read is.
          Effect.catchTag("HtmlTooLarge", (tooLarge) =>
            Effect.flatMap(
              lookAgain,
              ([taken, now]) =>
                now.loaderId === before.loaderId && now.revision === before.revision
                  ? Effect.fail(tooLarge)
                  : Effect.succeed(taken)
            ))
        )
        : ""
      let taken: TakenAway
      if (typeof html === "string") {
        const sizes = sitesOwn && drawnSelector !== undefined
          ? yield* Effect.raceFirst(readDrawnSizes(page, drawnSelector, drawnAtLeast, told), current.crashed)
          : []
        const [asked, after] = yield* lookAgain
        // The same document only at the same revision: one the page left and came back to, as from the
        // back-forward cache, while its HTML was read, may have given another's HTML, and is read again.
        if (before.loaderId === after.loaderId && before.revision === after.revision) {
          return { navigation: after, html, drawnSizes: sizes }
        }
        taken = asked
      } else {
        taken = html
      }
      if (readAgain !== undefined) yield* readAgain(taken)
    }
  }
)

/**
 * Where across the viewport a frame must show to fill the page, as a share
 * of the viewport's width and of its height: at each of these, both ways,
 * nine points from near one corner to near the other. At a twentieth of
 * each side from its edges, they leave room for the margin a body keeps by
 * default and a scroll bar.
 */
const fillPoints = [0.05, 0.5, 0.95]

/** The document of a frame that fills the page, as `readFillingFrame` reads it. */
export interface FillingFrame {
  /** The frame's id, which names it in the page's frame tree. */
  readonly frameId: PageDomain.FrameId
  /** The loader of the document read, which names that document. */
  readonly loaderId: Network.LoaderId
  /**
   * Its address, as the browser gives it: `about:blank` for one a script
   * wrote, `about:srcdoc` for a `srcdoc`, either with a fragment the
   * document has given itself.
   */
  readonly url: string
  /**
   * The page's base URL, which a frame a script wrote or a `srcdoc` takes as
   * its own, its own `<base>` read against it: the address against which to
   * read such a frame's HTML, as a browser reads it.
   */
  readonly parentBaseUrl: string | undefined
  /**
   * The address the page asked the frame for: its owner element's `src` as
   * the document was read, read against the page's base URL; none for one
   * without a `src`, and none for a `srcdoc`, which the browser shows in
   * place of any `src`, nor for a blank document a script wrote, whatever its
   * `src`. The frame's document is at another when the site led the frame on
   * from there, by a redirect or by replacing it.
   */
  readonly requested: string | undefined
  readonly html: string
  /**
   * The response its document came with, as the page's network reported it
   * for that document, by its loader (`CurrentDocument`'s `frameResponse`);
   * none when it reported none, as for a document no response brought. Its
   * address is the one the frame's document was brought from, whatever
   * address the document has given itself since, as with
   * `history.replaceState`.
   */
  readonly response: Network.Response | undefined
}

/**
 * What `readFillingFrame` found: the frame's document; no frame that fills
 * the page; or a page that went on to another document while it read, whose
 * new document is the caller's to read again.
 */
export type FillingFrameRead =
  | { readonly _tag: "Read"; readonly frame: FillingFrame }
  | { readonly _tag: "None" }
  | { readonly _tag: "MovedOn" }

/** The channel a frame's document is read through: the page's for a frame in its process, else its own target's. */
type FrameTargets = (frameId: PageDomain.FrameId) => Effect.Effect<Channel | undefined>

/**
 * The document of the frame that fills the page, when one does: at each of
 * nine points across the viewport (`fillPoints`), the browser's own hit test
 * (`DOM.getNodeForLocation`) finds the same frame, a child of the page's main
 * frame, so that a frame the page clips, covers or hides, or that is smaller
 * than the viewport, does not fill it, and one inside a shadow root does. The
 * test is asked first with every element drawn there, those that take no
 * pointer events included; where an element of those is over the frame, it
 * is asked again without them, and the frame shows there only when that
 * element is drawn transparent (`makeTransparency`), as an invisible splash
 * is.
 * Neither the frame nor any element it is drawn within is drawn transparent
 * itself, which the hit test does not tell, as it does a frame hidden by
 * `visibility`. The frame holds a document of the web or one a script wrote,
 * or a `srcdoc`, at any fragment, not the browser's own error page, which the
 * browser shows for a frame it could not load.
 *
 * Its HTML is read between two reads of its document's loader, the response
 * taken for the loader both give, so that its HTML and its response are of
 * one document: a frame that went on to another document meanwhile, or whose
 * document a command no longer names as it goes, as its loader then tells,
 * is read again, through the page or its target as it is then. A frame the
 * page takes away as it is read, as by taking its owner out or putting
 * another in its place, is found again, and a read of the page that names a
 * node the page took away between two of its commands, as by taking out an
 * element drawn transparent, is made again. Each is made again at the pace
 * of `onCurrentDocument` and as often, with no bound of its own, `readAgain`
 * told each time what was taken away, the frame's document or the frame as
 * an element, timed when the command that showed it was refused or asked,
 * so that only the caller's time ends it. `None` for no frame that fills the
 * page, and for a frame whose read a command refuses while its document
 * stays. `MovedOn` when `read`, the document `readDocument` read, is no
 * longer the page's, at the same revision, once the frame is read, whatever
 * was found: `readAgain` is then told, once, that the page took its
 * document away, timed as `readDocument` times a document that changed, at
 * the first time a read of the page's was refused for the document it
 * named, or anything else was taken away once the page had left that
 * document, which is then told as the page's document, the frame having gone
 * with it; and otherwise as the last look at the page's document is asked;
 * so that the caller, which reads the page again, is told of every document
 * the page went on from, as that. Once the page has left that document,
 * before the read or as it goes, the frame is neither looked for, read nor
 * found again.
 *
 * Its limits: a frame that moves between its own renderer process and the
 * page's as it is read, as one that goes on to a document of the page's own
 * site does, may be read as `None`, its loader missed in the one process
 * while its document is in the other; and where two elements that take no
 * pointer events lie over the frame, a transparent one above an opaque one,
 * the frame is read as shown through both.
 *
 * A frame in the page's renderer process, as one of the page's own site
 * usually is, is read through the page; one in a process of its own, as one
 * of another site or a sandboxed one is, through its own target, which
 * `frameTarget` gives by the frame's id, `None` when it has none. Its HTML is
 * read as `content` reads the page's, up to `maxHtmlBytes` as `contentWithin`
 * does, through the DOM domain; the viewport's size comes from
 * `Page.getLayoutMetrics`, and the frame's document's loader from
 * `Page.getFrameTree` (`frameLoader`). The `Runtime` domain stays off, and no
 * script runs in the page or the frame. Whether the rest of the page draws
 * anything is the caller's to judge, from the page's HTML.
 */
export const readFillingFrame = Effect.fn("Page.readFillingFrame")(function*(
  page: Page,
  current: CurrentDocument,
  read: { readonly loaderId: Network.LoaderId | undefined; readonly revision: number },
  frameTarget: FrameTargets,
  { maxHtmlBytes, readAgain }: {
    readonly maxHtmlBytes?: BodyBytes
    /**
     * Told what the page took away each time the frame's finding or its read
     * is made again, and that the page took its document away when it ends
     * `MovedOn`.
     */
    readonly readAgain?: (taken: TakenAway) => Effect.Effect<void>
  } = {}
) {
  // Whether the page has left the document `readDocument` read, as its commits tell, with no command.
  const leftRead = () => current.revision() !== read.revision
  // The first time the read met the page's own document taken away, which `readAgain` was told: a finding refused
  // for the page's document, or anything taken away once the page had left the document read, which is told as
  // the page's document, since the frame went with it.
  let documentLeft: TakenAway | undefined
  const told = (taken: TakenAway, byThePage: boolean) =>
    Effect.suspend(() => {
      const left = leftRead()
      const tell: TakenAway = left ? { what: "document", atMs: taken.atMs } : taken
      if (left || (byThePage && taken.what === "document")) documentLeft ??= tell
      return readAgain === undefined ? Effect.void : readAgain(tell)
    })
  // The document of the frame `findFillingFrame` found, read again at the pace `onCurrentDocument` reads again and
  // as often while the frame goes on to another, `readAgain` told each time; the frame taken away, should the page
  // take it away meanwhile, for it to be found again.
  const readFound = (filling: Found) =>
    Effect.gen(function*() {
      const { frameId, owner, baseUrl } = filling
      for (let tries = 0;; tries++) {
        yield* paceReadAgain(tries)
        // The page may have left the document read while the read waited, which the caller reads again for.
        if (leftRead()) return undefined
        const found = yield* readFrameDocument(page, frameId, owner, baseUrl, frameTarget, maxHtmlBytes)
        if (found === "unreadable") return undefined
        if (isAgain(found)) {
          if (found.again.what === "element" || leftRead()) return found
          yield* told(found.again, false)
          continue
        }
        return {
          ...found,
          frameId,
          parentBaseUrl: baseUrl,
          response: current.frameResponse(frameId, found.loaderId)
        }
      }
    })
  // Found and read again, at the pace `onCurrentDocument` reads again and as often, while the page takes the frame
  // away as it is found or read, `readAgain` told each time. A command refused for any other reason, or a target
  // gone, finds no frame. Once the page has left the document read, which the caller reads again for, its frame is
  // neither looked for, read nor found again, a finding `onCurrentDocument` makes again included; what was taken
  // away when the page left it is told first, as timed then.
  const frame = Effect.gen(function*() {
    for (let tries = 0;; tries++) {
      yield* paceReadAgain(tries)
      const filling = yield* onCurrentDocument(
        page,
        (channel) => leftRead() ? Effect.undefined : findFillingFrame(channel, frameTarget),
        (taken) => told(taken, true)
      )
      if (filling === undefined || (!isAgain(filling) && leftRead())) return undefined
      const found = isAgain(filling) ? filling : yield* readFound(filling)
      if (!isAgain(found)) return found
      yield* told(found.again, false)
      if (leftRead()) return undefined
    }
  }).pipe(Effect.catchTags({ CdpProtocolError: () => Effect.undefined, CdpTargetGone: () => Effect.undefined }))
  const found = yield* Effect.raceFirst(frame, current.crashed)
  const [asked, after] = yield* Effect.zip(takenNow("document"), current())
  let result: FillingFrameRead
  if (after.loaderId !== read.loaderId || after.revision !== read.revision) {
    // Told once: as the read met it, or else as the last look found it.
    if (readAgain !== undefined && documentLeft === undefined) yield* readAgain(asked)
    result = { _tag: "MovedOn" }
  } else if (found === undefined) {
    result = { _tag: "None" }
  } else {
    result = { _tag: "Read", frame: found }
  }
  return result
})

/** The frame `findFillingFrame` found, with its owner and the page's base URL. */
interface Found {
  readonly frameId: PageDomain.FrameId
  readonly owner: DOM.BackendNodeId
  readonly baseUrl: string | undefined
}

/**
 * A frame's finding or read to make again, for what the page took away as it
 * was made: the frame itself, as an `element`, to be found again, or the
 * frame's `document`, to be read again; timed as `TakenAway` says.
 */
interface Again {
  readonly again: TakenAway
}

/** Whether a frame's finding or read is to be made again. */
const isAgain = (found: unknown): found is Again => typeof found === "object" && found !== null && "again" in found

/** What was taken away from a frame's finding or read, at this moment: when the command that showed it was refused. */
const againNow = (what: TakenAway["what"]): Effect.Effect<Again> => Effect.map(takenNow(what), (again) => ({ again }))

/**
 * The child of the page's main frame that fills the page, as
 * `readFillingFrame` says, read through `page`: none when no frame does;
 * the frame taken away (`Again`) when the page took it away as it was found,
 * so that it is found again: a hit lands in a frame of the page's process
 * that the frame tree read before the hits does not hold, as one the page put
 * in place of the frame an earlier hit named; a hit names another frame than
 * the earlier hits, or none, and the frame they named has no owner left; or
 * the frame the hits found is in neither frame tree (`frameLoader`), nor has
 * an owner, by the time its owner is read. Each is timed at that hit's answer,
 * or as the browser refused the owner.
 */
const findFillingFrame = Effect.fn("Page.findFillingFrame")(function*(page: Channel, frameTarget: FrameTargets) {
  // The hit tests need no node's id, and with the DOM agent enabled the browser would bind the nodes they hit,
  // with their ancestors' children, and report each change the page makes among them as an event, which a page
  // that changes them in task after task sends faster than they are read, holding each command after: so the
  // agent is let go of first, and the document's node read only once something is to be read of its elements.
  yield* Effect.ignore(page.send("DOM.disable", {}, { timeout: releaseTimeout }))
  const { frameTree } = yield* page.send("Page.getFrameTree")
  const mainId = frameTree.frame.id
  const document = yield* Effect.cached(Effect.map(page.send("DOM.getDocument", { depth: 0 }), ({ root }) => root))
  const transparency = makeTransparency(page, Effect.map(document, ({ nodeId }) => nodeId))
  const { cssLayoutViewport: viewport } = yield* page.send("Page.getLayoutMetrics")
  // The child of the main frame a hit shows, by the frame it hit into, or the frame's owner it hit; taken away for a
  // frame of the page's process the tree read before the hits does not hold, as one the page put in place of
  // another since. A frame of another process is not in the page's tree, and shows by its owner's hit alone.
  const frameOf = (hit: DOM.GetNodeForLocationResult) => {
    if (hit.frameId === mainId) {
      return Effect.map(page.send("DOM.describeNode", { backendNodeId: hit.backendNodeId }), ({ node }) => node.frameId)
    }
    const child = childHolding(frameTree, hit.frameId)
    return child === undefined ? againNow("element") : Effect.succeed(child)
  }
  let frameId: PageDomain.FrameId | undefined
  for (const across of fillPoints) {
    for (const down of fillPoints) {
      const point = { x: Math.floor(viewport.clientWidth * across), y: Math.floor(viewport.clientHeight * down) }
      const top = yield* page.send("DOM.getNodeForLocation", { ...point, ignorePointerEventsNone: true })
      let shown = yield* frameOf(top)
      // An element over the frame that takes no pointer events, which hides it unless it is drawn transparent.
      if (shown === undefined && top.frameId === mainId) {
        const under = yield* page.send("DOM.getNodeForLocation", point)
        const beneath = yield* frameOf(under)
        if (beneath !== undefined && (yield* transparency.covers(top.backendNodeId))) shown = beneath
      }
      if (isAgain(shown)) return shown
      // Another frame than the earlier hits found, or none: two frames, a page the frame does not fill, or the page
      // taking out the frame they found, as to put another in its place, when that frame has no owner left.
      if (frameId !== undefined && shown !== frameId) {
        const earlier = frameId
        return yield* page.send("DOM.getFrameOwner", { frameId: earlier }).pipe(
          Effect.as(undefined),
          Effect.catchTag("CdpProtocolError", () => againNow("element"))
        )
      }
      if (shown === undefined || shown === mainId) return undefined
      frameId = shown
    }
  }
  if (frameId === undefined) return undefined
  const found = frameId
  const owner = yield* page.send("DOM.getFrameOwner", { frameId }).pipe(
    Effect.map(({ backendNodeId }) => backendNodeId),
    Effect.catchTag("CdpProtocolError", (error) =>
      Effect.gen(function*() {
        // Timed at the refusal, before the frame trees confirm it.
        const taken = yield* againNow("element")
        if ((yield* frameLoader(page, found, frameTarget(found))) === undefined) return taken
        return yield* Effect.fail(error)
      }))
  )
  if (isAgain(owner)) return owner
  if (yield* transparency.covers(owner)) return undefined
  return { frameId, owner, baseUrl: (yield* document).baseURL }
})

/**
 * The frame's document, its HTML and the address its owner's `src` asks for
 * (`FillingFrame.requested`, read against `pageBase`, the page's base URL),
 * between two reads of its loader. The frame's document taken away (`Again`)
 * when the two differ, as when it went on to another document meanwhile, as
 * when the page gave its owner another `src`, timed as the second is asked;
 * and so when a command of the read is refused and the frame's loader has
 * changed since the first, timed at the refusal, or the frame's own target
 * goes, as early as the first read of its loader: to be read again. A refusal while the loader stays is the command's
 * own, and the read fails with it. The frame taken away for a frame in
 * neither frame tree (`frameLoader`) and with no owner left, as when the page
 * took its owner out or put another in its place, to be found again;
 * `unreadable` for a frame with no channel to read it through, or whose
 * document is none a site made.
 */
const readFrameDocument = Effect.fn("Page.readFrameDocument")(function*(
  page: Page,
  frameId: PageDomain.FrameId,
  owner: DOM.BackendNodeId,
  pageBase: string | undefined,
  frameTarget: FrameTargets,
  maxHtmlBytes: BodyBytes | undefined
) {
  // The frame's own target, asked for once in the read, and only for a frame the page's process does not hold.
  let asked: { readonly target: Channel | undefined } | undefined
  const targetOnce = Effect.suspend(() =>
    asked === undefined
      ? Effect.map(frameTarget(frameId), (target) => {
        asked = { target }
        return target
      })
      : Effect.succeed(asked.target)
  )
  // The frame's own target gone as its loader is first read, as when the page put another frame in its place: read
  // again, as for a target gone later in the read.
  const before = yield* frameLoader(page, frameId, targetOnce).pipe(
    Effect.catchTag("CdpTargetGone", () => againNow("document"))
  )
  if (isAgain(before)) return before
  // In neither frame tree: gone when it has no owner left, as when the page took its owner out or put another in
  // its place, and otherwise held where no channel of the read reaches it.
  if (before === undefined) {
    return yield* page.send("DOM.getFrameOwner", { frameId }).pipe(
      Effect.as("unreadable" as const),
      Effect.catchTag("CdpProtocolError", () => againNow("element"))
    )
  }
  // A refusal, timed as it came, is the frame's document going on when the frame's loader has changed since `before`.
  const refused = (error: CdpProtocolError) =>
    Effect.gen(function*() {
      const taken = yield* againNow("document")
      if ((yield* frameLoader(page, frameId, targetOnce)) === before) return yield* Effect.fail(error)
      return taken
    })
  const read = Effect.gen(function*() {
    const { node } = yield* page.send("DOM.describeNode", { backendNodeId: owner })
    const { contentDocument } = node
    const target = contentDocument === undefined ? yield* targetOnce : undefined
    const document = contentDocument ??
      (target === undefined ? undefined : (yield* target.send("DOM.getDocument", { depth: 0 })).root)
    if (document === undefined) return "unreadable" as const
    const url = document.documentURL ?? ""
    if (!isFramed(url)) return "unreadable" as const
    const html = target === undefined
      ? yield* outerHtmlWithin(page, { backendNodeId: document.backendNodeId }, maxHtmlBytes)
      : yield* outerHtmlWithin(target, { nodeId: document.nodeId }, maxHtmlBytes)
    const lookedAgain = yield* againNow("document")
    if ((yield* frameLoader(page, frameId, targetOnce)) !== before) return lookedAgain
    // A blank document a script wrote, or a `srcdoc`, is asked for at no address, whatever `src` the owner has.
    const src = attributeOf(node, "src")?.trim()
    const requested = isAbout(url, "blank") || isAbout(url, "srcdoc") || src === undefined || src === ""
      ? undefined
      : URL.parse(src, pageBase)?.href
    return { loaderId: before, url, html, requested }
  })
  // The frame's own target gone, as when it went on to a document of another process: read again.
  return yield* read.pipe(
    Effect.catchTags({ CdpProtocolError: refused, CdpTargetGone: () => againNow("document") })
  )
})

/**
 * The loader of the document the page's frame `frameId` holds now, from the
 * frame tree that holds it: the page's, for a frame in its process, or the
 * frame's own target's, which `target` gives; none for a frame neither
 * holds, as one that has gone. Through the Page domain alone.
 */
const frameLoader = Effect.fn("Page.frameLoader")(function*(
  page: Channel,
  frameId: PageDomain.FrameId,
  target: Effect.Effect<Channel | undefined>
) {
  const own = frameIn((yield* page.send("Page.getFrameTree")).frameTree, frameId)?.loaderId
  if (own !== undefined) return own
  const channel = yield* target
  if (channel === undefined) return undefined
  return (yield* channel.send("Page.getFrameTree")).frameTree.frame.loaderId
})

/**
 * Which of the elements of the document whose node `root` reads the browser draws
 * transparent, read once, as needed: those whose computed `opacity` is 0, and
 * every element within one in the DOM, through shadow roots. Read through the
 * DOM domain alone. Each such element is read whole, with what it holds, the
 * document of a frame in the page's process included, which only a page that
 * draws elements transparent costs. Its limit: an element a host assigns to
 * a `<slot>` within a transparent element of its shadow root is drawn within
 * it, but is not within it in the DOM, and is not read so.
 */
const makeTransparency = <E>(page: Channel, root: Effect.Effect<DOM.NodeId, E>) => {
  let within: Set<DOM.BackendNodeId> | undefined
  const read = Effect.gen(function*() {
    const { nodeIds } = yield* page.send("DOM.getNodesForSubtreeByStyle", {
      nodeId: yield* root,
      computedStyles: [{ name: "opacity", value: "0" }],
      pierce: true
    })
    const nodes = yield* Effect.forEach(
      nodeIds,
      (nodeId) =>
        Effect.map(page.send("DOM.describeNode", { nodeId, depth: -1, pierce: true }), (described) => described.node),
      { concurrency: "unbounded" }
    )
    const drawn = new Set<DOM.BackendNodeId>()
    // Each node and what it holds, its children and its shadow roots, not a frame's document.
    const walk = (node: DOM.Node) => {
      if (drawn.has(node.backendNodeId)) return
      drawn.add(node.backendNodeId)
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child)
    }
    for (const node of nodes) walk(node)
    return drawn
  })
  return {
    /** Whether the browser draws the element `node`, a backend node of the document, transparent. */
    covers: (node: DOM.BackendNodeId) =>
      Effect.gen(function*() {
        within ??= yield* read
        return within.has(node)
      })
  }
}

/** The frame `frameId` in `tree`, wherever it is in it. */
const frameIn = (tree: PageDomain.FrameTree, frameId: PageDomain.FrameId): PageDomain.Frame | undefined =>
  tree.frame.id === frameId
    ? tree.frame
    : (tree.childFrames ?? []).map((child) => frameIn(child, frameId)).find((frame) => frame !== undefined)

/** The child of `tree`'s frame whose frames hold `frameId`, itself included; none when none does. */
const childHolding = (tree: PageDomain.FrameTree, frameId: PageDomain.FrameId): PageDomain.FrameId | undefined =>
  (tree.childFrames ?? []).find((child) => frameIn(child, frameId) !== undefined)?.frame.id

/** The value of a node's attribute `name`, as the DOM domain describes it; none when it has none. */
const attributeOf = (node: DOM.Node, name: string): string | undefined => {
  const attributes = node.attributes ?? []
  for (let at = 0; at + 1 < attributes.length; at += 2) {
    if (attributes[at] === name) return attributes[at + 1]
  }
  return undefined
}

/** Whether `url` is `about:<name>`, at any fragment, as `about:srcdoc#install`. */
const isAbout = (url: string, name: string): boolean => url === `about:${name}` || url.startsWith(`about:${name}#`)

// Whether a frame's document is one a site or its script made: one of the web, or a blank one a script wrote into,
// or a `srcdoc`, at any fragment, and not the browser's own error page.
const isFramed = (url: string): boolean => isWebUrl(url) || isAbout(url, "blank") || isAbout(url, "srcdoc")

/**
 * Counts in `sent`, by request id, how many times the request of each of
 * `page`'s documents was sent before its latest sending, from the browser's
 * report that it sends one: each redirect sends it again, and so does a
 * response that asks for a client hint as critical, which the browser throws
 * away. Frames' documents are left out.
 */
const countSent = (sent: Map<string, number>, page: Page, params: Network.RequestWillBeSentEvent) => {
  // A page target's main frame has the target's id.
  if (params.type !== "Document" || params.frameId !== page.targetId) return
  sent.set(params.requestId, params.redirectResponse === undefined ? 0 : (sent.get(params.requestId) ?? 0) + 1)
}

/**
 * What the browser reports of a response to one of the page's documents, each
 * with the loader's id of the document, and how many times the document's
 * request was sent before the one the response answers (`sentBefore`), which
 * names the response among its request's: a response as the network received
 * it, by its status, headers and the URL it answered (`Network`); a redirect
 * the network received that the browser followed, or the browser's resend
 * for a client hint after a response the network received, its status then
 * the browser's 307, by its status and the URL it answered, as the browser
 * sends the request again, when the network had not reported the headers
 * before it by then (`Redirected`); or the response the page got (`Page`).
 */
export type DocumentResponse =
  | {
    readonly _tag: "Network"
    readonly loaderId: Network.LoaderId
    readonly sentBefore: number
    readonly url: string
    readonly status: number
    readonly headers: Network.Headers
  }
  | {
    readonly _tag: "Redirected"
    readonly loaderId: Network.LoaderId
    readonly sentBefore: number
    readonly url: string
    readonly status: number
  }
  | {
    readonly _tag: "Page"
    readonly loaderId: Network.LoaderId
    readonly sentBefore: number
    readonly response: Network.Response
  }

/**
 * What the browser reports of the responses to the page's documents, from now
 * until the calling scope closes, in the order it reports them; start
 * watching before navigating: for the navigation and for every document the
 * page goes on to, scripted ones included. Frames' documents are left out.
 *
 * Each response the network receives for a document's request comes as
 * `Network`, as its headers arrive, a redirect's included. The browser sends
 * the request again after a redirect, and to send a client hint a response
 * asked for as critical. It may report the headers of the response before
 * that only after it reports the request sent again, and says when it will
 * (`redirectHasExtraInfo`): those come as they arrive, named as that
 * response, before or after the page's response. Chrome 156 reports no
 * headers of the response to a request it sent again for a client hint.
 *
 * A redirect the network received whose headers it has not reported when
 * the browser sends the request again comes then too, as `Redirected`, from
 * the browser's report of the redirect, and its headers later, as `Network`,
 * so that a redirect followed is never missed while they are awaited. The
 * browser says which redirects the network received: it reports headers as
 * the network received them only of a request it sent over the network
 * (`redirectHasExtraInfo`). One it says it will report none of is not
 * reported, as one the browser made itself, as to upgrade a request to
 * HTTPS, or took from its cache: the site sent nothing for it in this
 * request. A request the browser sends again with a client hint the site's
 * response asked for comes as `Redirected` when that response's headers are
 * still owed, its status then the browser's 307.
 *
 * The response the page gets comes as `Page`: a text one only once the
 * browser has sniffed its first 1,024 bytes, or its end, so that one whose
 * body stalls short of them never comes; one whose body `readDocumentBodies`
 * reads, once that body has been read; and one it holds never.
 */
export const observeDocumentResponses = Effect.fn("Page.observeDocumentResponses")(function*(page: Page) {
  const reports = yield* page.listenAll([
    "Network.requestWillBeSent",
    "Network.responseReceivedExtraInfo",
    "Network.responseReceived"
  ])
  // How many times each document's request was sent before its latest sending, by the request's id.
  const sentBefore = new Map<string, number>()
  // Each document's request, by its id, since the network's reports of a
  // response name only the request: the loader's id of its document; the URL
  // it last asked for; whether the network has reported the response to it
  // since then; and, oldest first, the responses before it whose headers the
  // network has yet to report, by the URL each answered and its sending.
  const documents = new Map<
    Network.RequestId,
    {
      readonly loaderId: Network.LoaderId
      url: string
      reported: boolean
      readonly owed: Array<{ readonly url: string; readonly sentBefore: number }>
    }
  >()
  return reports.pipe(
    Stream.filterMap((report): Result.Result<DocumentResponse, void> => {
      if (report.method === "Network.requestWillBeSent") {
        const { params } = report
        const before = sentBefore.get(params.requestId)
        countSent(sentBefore, page, params)
        if (params.type !== "Document" || params.frameId !== page.targetId) return Result.failVoid
        const request = documents.get(params.requestId)
        if (request === undefined || params.redirectResponse === undefined) {
          documents.set(params.requestId, {
            loaderId: params.loaderId,
            url: params.request.url,
            reported: false,
            owed: []
          })
          return Result.failVoid
        }
        // A redirect the network received whose headers have not come: owed, and told now.
        const redirect = { url: request.url, sentBefore: before ?? 0 }
        const owed = params.redirectHasExtraInfo && !request.reported
        if (owed) request.owed.push(redirect)
        request.url = params.request.url
        request.reported = false
        return owed
          ? Result.succeed({
            _tag: "Redirected",
            loaderId: request.loaderId,
            ...redirect,
            status: params.redirectResponse.status
          })
          : Result.failVoid
      }
      if (report.method === "Network.responseReceivedExtraInfo") {
        const { params } = report
        const request = documents.get(params.requestId)
        if (request === undefined) return Result.failVoid
        // The headers the network owes the oldest response before the request was sent again, or else the last one's.
        const earlier = request.owed.shift()
        if (earlier === undefined) request.reported = true
        return Result.succeed({
          _tag: "Network",
          loaderId: request.loaderId,
          url: earlier?.url ?? request.url,
          sentBefore: earlier?.sentBefore ?? sentBefore.get(params.requestId) ?? 0,
          status: params.statusCode,
          headers: params.headers
        })
      }
      const { params } = report
      if (params.type !== "Document" || params.frameId !== page.targetId) return Result.failVoid
      return Result.succeed({
        _tag: "Page",
        loaderId: params.loaderId,
        sentBefore: sentBefore.get(params.requestId) ?? 0,
        response: params.response
      })
    })
  )
})

/**
 * The body of a page's document as `streamDocument` read it: the bytes the
 * server sent, once the browser has undone their content encoding
 * (`Served`); or the text the browser decoded them to by the document's
 * character encoding (`Decoded`), as it gives a body it read whole at the
 * load's end and could decode, from which the bytes cannot be had again.
 */
export type StreamedBody =
  | { readonly _tag: "Served"; readonly bytes: Uint8Array }
  | { readonly _tag: "Decoded"; readonly text: string }

/**
 * Why `streamDocument` has no body of a document whose load finished: the
 * browser's refusal to give it, as when it no longer held it, or its body
 * ran past `StreamOptions.maxBodyBytes`.
 */
export type UnreadBody = Exclude<CdpError, CdpConnectionClosed | CdpTargetGone> | BodyTooLarge

/**
 * The first of a page's main-frame documents whose load ended, as
 * `streamDocument` gives it, with the URL its request last asked for, after
 * every redirect, and the response the page got for it, when one came; its
 * request's id, which for a document is its loader's id too, so that a
 * caller can tell whether the page still shows it; and when its load ended,
 * finished or failed, by the clock's monotonic time, in milliseconds, before
 * a body the stream did not carry was read:
 * - `Loaded`: its load finished, and `body` is its whole body;
 * - `Unread`: its load finished, but its body could not be had, and `error`
 *   says why;
 * - `Failed`: its load failed, and `reason` is the browser's network error,
 *   such as `net::ERR_CONNECTION_REFUSED`, or it finished with no response
 *   reported.
 */
export type StreamedDocument =
  | {
    readonly _tag: "Loaded"
    readonly requestId: Network.RequestId
    readonly endedAt: number
    readonly url: string
    readonly response: Network.Response
    readonly body: StreamedBody
  }
  | {
    readonly _tag: "Unread"
    readonly requestId: Network.RequestId
    readonly endedAt: number
    readonly url: string
    readonly response: Network.Response | undefined
    readonly error: UnreadBody
  }
  | {
    readonly _tag: "Failed"
    readonly requestId: Network.RequestId
    readonly endedAt: number
    readonly url: string
    readonly response: Network.Response | undefined
    readonly reason: string
  }

/** How `streamDocument` reads a page's documents. */
export interface StreamOptions {
  /**
   * The longest body it keeps, by the lengths the browser reports of the
   * chunks it received, once it has undone their content encoding: one that
   * runs past it is let go as it comes, and given as `Unread` with
   * `BodyTooLarge`, while the page goes on loading it.
   */
  readonly maxBodyBytes: BodyBytes
}

// The Network domain's buffers while a document streams, in bytes: the
// browser keeps a document's first bytes until its stream is on, and keeps
// a body whole, up to the second bound, for the read at its load's end.
const streamBuffers = { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 20_000_000 }

// The buffers as `open` sets them, which `streamDocument` sets again once
// it ends, so that the browser keeps no body for a page no one reads.
const noBuffers = { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }

const streamEvents = [
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.dataReceived",
  "Network.loadingFinished",
  "Network.loadingFailed"
] as const

// What the browser answers for a body asked for before the renderer of the
// document it went to holds it, as for a small body that ended before the
// page moved to that renderer: asked again until it does, for a while.
const noResource = "No resource with given identifier found"

const isNoResource = (error: CdpError) => error._tag === "CdpProtocolError" && error.message === noResource

/**
 * A command's failure that leaves the page as it was, so that a document's
 * body is read another way, or not at all: not its page's end.
 */
const isRefusal = (error: CdpError): error is Exclude<CdpError, CdpConnectionClosed | CdpTargetGone> =>
  error._tag !== "CdpTargetGone" && error._tag !== "CdpConnectionClosed"

/**
 * Asks the browser to stream the body of the document `requestId`, giving
 * what it held of it until then; none when the ask failed, as when the
 * page's renderer does not know the request, or its answer was lost.
 */
const askStream = Effect.fn("Page.askStream")(function*(page: Page, requestId: Network.RequestId) {
  return yield* page.send("Network.streamResourceContent", { requestId }).pipe(
    Effect.map(({ bufferedData }) => Option.some(Buffer.from(bufferedData, "base64"))),
    Effect.catchIf(isRefusal, () => Effect.succeedNone)
  )
})

/**
 * Reads the whole body of the document `requestId` once its load has
 * finished. While the browser does not know it yet, asks again every 25 ms,
 * each ask to be answered within 3 s of the first refusal, so that past
 * them it fails with `CdpTimeout`. Gives that, or a refusal of another kind,
 * as a failed result, and so a body past `maxBodyBytes` by its own
 * length: its bytes, or its text's UTF-16 code units. Each unit was decoded
 * from one byte or more, so a text's length is a lower bound on its bytes,
 * and a text within the bound may have been decoded from more bytes than
 * the bound; `streamDocument` also counts the bytes the browser reported.
 */
const readEndedBody = Effect.fn("Page.readEndedBody")(function*(
  page: Page,
  requestId: Network.RequestId,
  url: string,
  maxBodyBytes: BodyBytes
) {
  const ask = (deadline?: number) =>
    page.send("Network.getResponseBody", { requestId }, deadline === undefined ? {} : { deadline })
  return yield* ask().pipe(
    Effect.catchIf(isNoResource, () =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        ask(now + 3_000).pipe(
          // Ends at the deadline, which fails the ask that would pass it.
          Effect.retry({ while: isNoResource, schedule: Schedule.spaced("25 millis") })
        ))),
    Effect.map(({ base64Encoded, body }): Result.Result<StreamedBody, UnreadBody> => {
      const read: StreamedBody = base64Encoded
        ? { _tag: "Served", bytes: Buffer.from(body, "base64") }
        : { _tag: "Decoded", text: body }
      const atLeast = read._tag === "Served" ? read.bytes.length : read.text.length
      return atLeast > maxBodyBytes ? Result.fail(new BodyTooLarge({ url, maxBodyBytes })) : Result.succeed(read)
    }),
    Effect.catchIf(isRefusal, (refusal) => Effect.succeed(Result.fail(refusal)))
  )
})

/**
 * Sets the page's Network buffers back to none once the calling scope
 * closes, without waiting for the browser's answer, so that a page that
 * does not answer holds back no close. Added to the scope itself, and in a
 * function of its own, so that what the scope keeps until it closes holds
 * the page alone: neither what `streamDocument` reads nor the context it
 * runs in, whose span holds the wait it gives, and so the document.
 */
const unsetBuffersOnClose = Effect.fnUntraced(function*(page: Page) {
  yield* Scope.addFinalizer(
    yield* Scope.Scope,
    Effect.asVoid(
      Effect.forkDetach(Effect.ignore(page.send("Network.enable", noBuffers)), { startImmediately: true })
    )
  )
})

/**
 * Reads the body of the page's main-frame documents as it arrives, from now
 * until the first of them whose load ended, finished or failed, or until
 * the calling scope closes; start it before navigating, and run one at a
 * time on a page, the next once the scope of the one before has closed,
 * since that close sets the Network buffers back to none. Gives a wait for that document, which fails once the
 * page has gone, or the connection has closed, before then, or once the
 * page's renderer has crashed. Nothing more is read or kept once the wait
 * has ended.
 *
 * It only observes: it holds, changes and sends again nothing of the load,
 * so that the page loads as it would without it. It sets the Network
 * domain's buffers, which the browser keeps response bodies in, until the
 * scope closes, and asks the browser to stream each document's body as the
 * document's request is sent (`Network.streamResourceContent`), so that
 * each chunk's bytes come with the report that it arrived. The browser
 * cannot stream a document whose request the page's renderer does not
 * know, as when the page goes to another renderer for it, nor one whose
 * body ended before the ask; a body whose stream was not on is read whole
 * once its load has finished (`Network.getResponseBody`), which the browser
 * gives as the text it decoded it to when it could decode it, and keeps up
 * to 20,000,000 bytes of. Frames' documents are left out. Each chunk's
 * bytes come as base64 in the browser's report of it, so the connection
 * must read events that long (`ConnectionOptions.maxMessageBytes`), as its
 * default does.
 */
export const streamDocument = Effect.fn("Page.streamDocument")(function*(page: Page, options: StreamOptions) {
  const { maxBodyBytes } = options
  // Before the buffers are set, so that a caller that stops waiting for the
  // answer leaves none set.
  yield* unsetBuffersOnClose(page)
  const first = yield* Deferred.make<StreamedDocument, CdpConnectionClosed | CdpTargetGone | PageCrashed>()
  // What reads the page's events and what it keeps, closed once the wait
  // has ended, however, so that no event is read and nothing kept after.
  const reading = yield* Scope.fork(yield* Scope.Scope)
  yield* Effect.forkScoped(Effect.andThen(Effect.exit(Deferred.await(first)), Scope.close(reading, Exit.void)))
  // Each of the main frame's documents being loaded, by its request's id:
  // the URL it last asked for; the page's response; whether its stream is
  // on, with what it held and each chunk's bytes since, in order, which is
  // its whole body, and how many bytes those are; and how many bytes the
  // browser reports it received. The chunks are let go once either count
  // runs past the bound.
  interface Loading {
    url: string
    response: Network.Response | undefined
    streams: boolean
    chunks: Array<Uint8Array>
    kept: number
    received: number
  }
  const loading = new Map<Network.RequestId, Loading>()
  yield* Scope.addFinalizer(reading, Effect.sync(() => loading.clear()))
  // The URL of the document the page last asked for, for a crash.
  let lastUrl = "about:blank"
  // When each request's load ended, as the connection read the event, by
  // its id, not when the documents' reader got to it, which may be waiting
  // on the browser's answer to a stream it asked for.
  const clock = yield* Clock.Clock
  const endedAt = new Map<Network.RequestId, number>()
  yield* Scope.addFinalizer(reading, Effect.sync(() => endedAt.clear()))
  // As the connection reads them, apart from the documents' reader, which
  // can wait on a command that a crashed renderer never answers, from
  // before the buffers are set, which it may not answer either.
  yield* Scope.provide(
    page.observe(
      ["Network.requestWillBeSent", "Network.loadingFinished", "Network.loadingFailed", "Inspector.targetCrashed"],
      (event) => {
        if (event.method === "Inspector.targetCrashed") {
          Deferred.doneUnsafe(first, Exit.fail(new PageCrashed({ url: lastUrl })))
        } else if (event.method === "Network.requestWillBeSent") {
          if (event.params.type === "Document" && event.params.frameId === page.targetId) {
            lastUrl = event.params.request.url
          }
        } else {
          endedAt.set(event.params.requestId, Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n))
        }
      }
    ),
    reading
  )
  const set = yield* page.send("Network.enable", streamBuffers).pipe(
    Effect.as(true),
    Effect.raceFirst(Effect.as(Effect.exit(Deferred.await(first)), false)),
    // A setup that failed, or whose caller stopped waiting, ends the reading too, since no wait is given to end it.
    Effect.onExit((exit) => Exit.isSuccess(exit) ? Effect.void : Scope.close(reading, Exit.void))
  )
  if (!set) return Deferred.await(first)
  const events = yield* Scope.provide(page.listenAll(streamEvents), reading)
  const pastBound = (document: Loading) => document.kept > maxBodyBytes || document.received > maxBodyBytes
  /** Keeps `bytes` of the stream of `document`, unless they take it past the bound, which lets go of all of it. */
  const keep = (document: Loading, bytes: Uint8Array) => {
    document.kept += bytes.length
    if (pastBound(document)) document.chunks = []
    else document.chunks.push(bytes)
  }
  const read = (event: EventMessage<typeof streamEvents[number]>) =>
    Effect.gen(function*() {
      // Only the first document whose load ends is given, though an event may come before the reading has closed.
      if (Deferred.isDoneUnsafe(first)) return
      if (event.method === "Network.requestWillBeSent") {
        const { frameId, request, requestId, type } = event.params
        // A page target's main frame has the target's id.
        if (type !== "Document" || frameId !== page.targetId) return
        const known = loading.get(requestId)
        // Sent again after a redirect, under the same id: its stream, if any, goes on.
        if (known !== undefined) {
          known.url = request.url
          return
        }
        const document: Loading = {
          url: request.url,
          response: undefined,
          streams: false,
          chunks: [],
          kept: 0,
          received: 0
        }
        loading.set(requestId, document)
        // Awaited before the events that came after the ask are read, which
        // carry the bytes that came after what the browser held until then.
        // An ask that failed leaves the stream off, though the browser may
        // have turned it on, as when its answer was lost: what came before
        // the chunks would be missing, so the body is read at the end.
        const held = yield* askStream(page, requestId)
        if (Option.isSome(held)) {
          document.streams = true
          keep(document, held.value)
        }
        return
      }
      const { requestId } = event.params
      const document = loading.get(requestId)
      if (document === undefined) return
      const { url, response } = document
      if (event.method === "Network.responseReceived") {
        document.response = event.params.response
      } else if (event.method === "Network.dataReceived") {
        const { data, dataLength } = event.params
        document.received += dataLength
        // A chunk that came before the stream was on carries nothing: its bytes were held.
        if (pastBound(document)) document.chunks = []
        else if (document.streams && data !== undefined) keep(document, Buffer.from(data, "base64"))
      } else if (event.method === "Network.loadingFailed") {
        const ended = endedAt.get(requestId) ?? Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)
        yield* Deferred.succeed(first, {
          _tag: "Failed",
          requestId,
          endedAt: ended,
          url,
          response,
          reason: event.params.errorText
        })
      } else {
        const ended = endedAt.get(requestId) ?? Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n)
        const body = pastBound(document)
          ? Result.fail(new BodyTooLarge({ url, maxBodyBytes }))
          : !document.streams || document.kept === 0
          ? yield* readEndedBody(page, requestId, url, maxBodyBytes)
          : Result.succeed<StreamedBody>({ _tag: "Served", bytes: Buffer.concat(document.chunks) })
        yield* Deferred.succeed(
          first,
          Result.isFailure(body)
            ? { _tag: "Unread", requestId, endedAt: ended, url, response, error: body.failure }
            : response === undefined
            ? { _tag: "Failed", requestId, endedAt: ended, url, response, reason: "No response was reported" }
            : { _tag: "Loaded", requestId, endedAt: ended, url, response, body: body.success }
        )
      }
    })
  // Once the page's events end, so has the page.
  yield* Effect.forkIn(
    Deferred.complete(first, Effect.andThen(Stream.runForEach(events, read), page.ended("Page.streamDocument"))),
    reading
  )
  return Deferred.await(first)
})

// How long a page's main frame must have had no request in flight to count
// as quiet, so that the gap between one request's end and the next one's
// start, as when one script loads another, is not taken for the end.
const quietFor = Duration.millis(500)

/**
 * Tracks main-frame requests on the attached target until the scope closes. The
 * returned wait requires zero requests for 500 ms, within its budget. Start
 * tracking before navigation so requests already in flight are counted.
 * Child frames and workers are not tracked. A cross-site frame's navigation
 * starts on the parent channel but completes on its own, so counting that
 * request here would leave a completed navigation in flight forever.
 * Once the page has gone, or the connection has closed, the wait fails at
 * once with what ended it, as the page's `ended` gives it, a wait already
 * under way included, whatever the tracking has read of the events before:
 * its requests in flight would otherwise never end, and a page with none
 * would be given as quiet.
 */
export const observeNetwork = Effect.fn("Page.observeNetwork")(function*(page: Page) {
  const events = yield* page.listenAll([
    "Network.requestWillBeSent",
    "Network.loadingFinished",
    "Network.loadingFailed"
  ])
  const { frameTree: { frame } } = yield* page.send("Page.getFrameTree")
  // Times on the monotonic clock, so that a step of the system's clock
  // neither keeps a quiet page from counting as quiet nor counts one as quiet
  // before its 500 ms.
  const state = yield* Ref.make({ requests: new Set<string>(), quietSince: yield* Clock.monotonicTimeNanos })
  yield* events.pipe(
    Stream.runForEach((item) =>
      Effect.gen(function*() {
        const now = yield* Clock.monotonicTimeNanos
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
  // Why the page's channel ended, as the channel itself tells it, which learns it as the connection reads it,
  // not the events' reader, which can be behind.
  const ended = page.ended("Page.waitForNetworkQuiet")
  return Effect.fn("Page.waitForNetworkQuiet")(function*(maxWait: Duration.Input) {
    return yield* Effect.gen(function*() {
      while (true) {
        // In one step, the channel's end read first, so that no message the connection reads can come between it
        // and the verdict: a page that has gone is never given as quiet, and fails it at once.
        const quiet = yield* Clock.clockWith((clock) =>
          Effect.suspend(() => {
            if (page.hasEnded()) return ended
            const current = Ref.getUnsafe(state)
            return Effect.succeed(
              current.requests.size === 0 &&
                Duration.isGreaterThanOrEqualTo(
                  Duration.nanos(clock.monotonicTimeNanosUnsafe() - current.quietSince),
                  quietFor
                )
            )
          })
        )
        if (quiet) return true
        // Ended by the page's end too, at once.
        yield* Effect.raceFirst(Effect.sleep("50 millis"), ended)
      }
    }).pipe(
      timeoutUnlessEnded(page, "Page.waitForNetworkQuiet", maxWait),
      Effect.map(Option.isSome)
    )
  })
})

/** The browser cannot read a selector, as `querySelector` would throw for it. */
export class InvalidSelector extends Schema.TaggedError<InvalidSelector>()("InvalidSelector", {
  selector: Schema.String
}) {}

/** What the browser answers a query whose selector it cannot read. */
const unreadableSelector = "DOM Error while querying"

/** What the browser answers for the box of an element it renders no box for. */
export const noBoxModel = "Could not compute box model."

/** A node a command names by an id an earlier command gave: the DOM domain's, or the browser's for the node's life. */
type NamedNode = { readonly nodeId: DOM.NodeId } | { readonly backendNodeId: DOM.BackendNodeId }

/** The node a command's parameters name by its id, if they name one. */
const namedNode: (params: unknown) => Option.Option<NamedNode> = Schema.decodeUnknownOption(Schema.Union([
  Schema.Struct({ nodeId: Schema.Number }),
  Schema.Struct({ backendNodeId: Schema.Number })
]))

/** The id of the document's node in an answer to `DOM.getDocument`. */
const documentNodeOf: (answer: unknown) => Option.Option<{ readonly root: { readonly nodeId: DOM.NodeId } }> = Schema
  .decodeUnknownOption(Schema.Struct({ root: Schema.Struct({ nodeId: Schema.Number }) }))

/**
 * What the page took away from a read on its current document, as
 * `onCurrentDocument` reads it again, and when.
 */
export interface TakenAway {
  /**
   * The `document`, whose node every id of the read came from, as when the
   * page went on to another, or an `element` of it, as when the page took one
   * out and maybe put another in its place.
   */
  readonly what: "document" | "element"
  /**
   * When the browser refused the command that showed it, in milliseconds on
   * the monotonic clock (`Clock.monotonicTimeNanos`), before the read checked
   * it and let go of what it bound: a caller that times it against a moment
   * of its own reads it so, whatever the browser held after.
   */
  readonly atMs: number
}

/** What was taken away, at this moment. */
const takenNow = (what: TakenAway["what"]): Effect.Effect<TakenAway> =>
  Effect.map(Clock.monotonicTimeNanos, (nanos) => ({ what, atMs: Number(nanos / 1_000_000n) }))

/**
 * The wait before try `tries`, counted from 0, of a read made again because
 * the page took away what it read: none before the first two, so that a page
 * that did so once is read again at once, and `readAgainStep` before each
 * after, so that one that goes on doing so is read about 20 times a second.
 * The driver's reads made again take it, and so does a caller that reads the
 * page again for the same reason, so that every read made again goes at one
 * pace.
 */
export const paceReadAgain = Effect.fn("Page.paceReadAgain")(function*(tries: number) {
  if (tries > 1) yield* Effect.sleep(readAgainStep)
})

/**
 * Whether `node` still names a node of the channel's target, as the browser
 * reads its id now. The browser drops the id it gave a node once the page
 * takes the node out of its document, and every id it gave once the page
 * goes on to another document, as at each `DOM.getDocument`; it refuses a
 * command that names an id it dropped. Any other failure says nothing of the
 * node, and is the check's own: a check the browser holds past its limit, as
 * while the page runs a long task, fails with `CdpTimeout`, which a caller
 * that makes a held read again (as the Engine's do) makes again.
 */
const namesANode = Effect.fn("Page.namesANode")(function*(channel: Channel, node: NamedNode) {
  return yield* channel.send("DOM.describeNode", { ...node, depth: 0 }).pipe(
    Effect.as(true),
    Effect.catchTag("CdpProtocolError", () => Effect.succeed(false))
  )
})

/**
 * Whether an answer names nodes by ids the browser gave them for it, as a
 * query's matches, a style's or a point's: the browser then keeps those
 * nodes, their ancestors and their ancestors' children bound
 * (`PushNodePathToFrontend`), and from then on reports each node the page
 * takes out of, or puts into, such a parent, as an event, whether anything
 * reads it or not. The document's own node, which `DOM.getDocument` gives at
 * depth 0 with no children, is not named so.
 */
const namesBoundNodes: (answer: unknown) => boolean = (() => {
  const decode = Schema.decodeUnknownOption(Schema.Struct({
    nodeId: Schema.optionalKey(Schema.Number),
    nodeIds: Schema.optionalKey(Schema.Array(Schema.Number))
  }))
  return (answer) =>
    Option.match(decode(answer), {
      onNone: () => false,
      onSome: ({ nodeId, nodeIds }) => (nodeId ?? 0) !== 0 || (nodeIds?.length ?? 0) > 0
    })
})()

/**
 * How long `DOM.disable` may take, sent once a read is done: a renderer that
 * does not answer by then is held by a long task, and its next read enables
 * the DOM agent again, as each read's `DOM.getDocument` does.
 */
const releaseTimeout = "500 millis"

/**
 * How long `onCurrentDocument` waits before each read again after its first:
 * the step `waitForNetworkQuiet` polls at, so that a page that goes on taking
 * away what is read is read about 20 times a second, not as fast as the
 * browser refuses it, which takes the Engine's thread from other requests.
 */
const readAgainStep = "50 millis"

/**
 * Runs `read` on the channel's current document, through a channel that
 * keeps, of each command the browser refuses, the node it named by an id.
 * When `read` fails with such a refusal and the id no longer names a node
 * (`namesANode`), the page took that node away between the command that gave
 * the id and the one that named it, as by going on to another document or
 * taking the node out of its document, and `read` runs again, from its
 * first command, on the document as it now is; `readAgain` is told what was
 * taken away, the document when the id was that of the document's own node,
 * read so by `DOM.getDocument`. The first time, it runs again at once, so
 * that a page that took a node away once, as most that do, waits for
 * nothing; after that, `readAgainStep` after each try. It runs again as often
 * as the page goes on so, with no bound of its own: only its caller's time
 * ends it. When the id still names its node, the refusal is the command's
 * own, as for a selector the browser cannot read, and `read` fails with it;
 * when the check cannot be made, `read` fails with the check's failure.
 * So a page that takes nothing away is sent the same commands as without it,
 * but for one `DOM.disable` after a try that bound nodes (below), and one
 * more only once a read has failed.
 *
 * Once a try whose answers named nodes the browser bound for it
 * (`namesBoundNodes`) is done, however it ended, an interruption included,
 * with the check of a refusal it met, `DOM.disable` lets go of them: nothing
 * in the driver listens for the DOM domain's events, and a page that changes
 * a bound node's parent, then or at any time after, would otherwise send one
 * for each change, as often as tens of thousands a second, for as long as
 * the page stays open. The read waits for it only until the transport has
 * taken it, so that the caller's next command follows it and a renderer that
 * holds its answer, as while the page runs a long task, holds nothing of the
 * read's; the events the page sent before the browser handled it may still
 * come after the read, and have come by the answer to the next command,
 * which the browser handles after it. The next read's
 * `DOM.getDocument` enables the domain again. Nothing else of the driver's
 * holds a node's id past one read: the actions' reads take their own ids,
 * from their own `DOM.getDocument`, after any read of this one's.
 */
export const onCurrentDocument = Effect.fn("Page.onCurrentDocument")(function*<C extends Channel, A, E>(
  channel: C,
  read: (channel: C) => Effect.Effect<A, E>,
  readAgain?: (taken: TakenAway) => Effect.Effect<void>
) {
  // The id of the document's node as each try read it; whether an answer named nodes the browser bound for it; and
  // each refusal of a command that named a node, with that node, as the try met them.
  let documentNode: DOM.NodeId | undefined
  let bound = false
  const refused = new Map<unknown, NamedNode>()
  const send: C["send"] = (method, ...args) =>
    channel.send(method, ...args).pipe(
      Effect.tap((answer) =>
        Effect.sync(() => {
          bound ||= namesBoundNodes(answer)
          if (method !== "DOM.getDocument") return
          documentNode = Option.getOrUndefined(Option.map(documentNodeOf(answer), ({ root }) => root.nodeId))
        })
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (error._tag !== "CdpProtocolError") return
          Option.map(namedNode(args[0]), (node) => refused.set(error, node))
        })
      )
    )
  const watched: C = { ...channel, send }
  // Lets go of the nodes the try bound, if it bound any, once the try is done with them, the refusals' check among it:
  // `DOM.disable` waited for only until the transport has taken it, so that no command of the caller's goes before it
  // and no answer of a renderer held by a long task holds the read's own; or until its send ends without, as on a
  // closed connection.
  const release = Effect.suspend(() => {
    const binding = bound
    bound = false
    if (!binding) return Effect.void
    return Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const sending = yield* Effect.forkDetach(
        Effect.ignore(
          channel.send("DOM.disable", {}, { timeout: releaseTimeout, onSent: Deferred.succeed(sent, undefined) })
        )
      )
      yield* Effect.raceFirst(Deferred.await(sent), Fiber.await(sending))
    })
  })
  for (let tries = 0;; tries++) {
    yield* paceReadAgain(tries)
    documentNode = undefined
    refused.clear()
    // The try, and the check of the node a refusal named, let go of what they bound however they end, an
    // interruption included.
    const tried = yield* Effect.gen(function*() {
      const exit = yield* Effect.exit(read(watched))
      if (Exit.isSuccess(exit)) return { exit, taken: undefined, named: undefined }
      const failure = Cause.findErrorOption(exit.cause)
      const node = Option.isSome(failure) ? refused.get(failure.value) : undefined
      if (node === undefined) return { exit, taken: undefined, named: undefined }
      const taken = yield* takenNow("nodeId" in node && node.nodeId === documentNode ? "document" : "element")
      return { exit, taken, named: yield* Effect.exit(namesANode(channel, node)) }
    }).pipe(Effect.onExit(() => release))
    const { exit, taken, named } = tried
    if (Exit.isSuccess(exit) || taken === undefined || named === undefined) return yield* exit
    if (Exit.isFailure(named)) return yield* Effect.failCause(named.cause)
    if (named.value) return yield* exit
    if (readAgain !== undefined) yield* readAgain(taken)
  }
})

/**
 * The first element `selector` matches within the node `within`, a document
 * or an element, as `querySelector` finds it: its node's id, or 0 when none
 * matches. Fails with `InvalidSelector` for a selector the browser cannot
 * read. A node's id is good until the next `DOM.getDocument`. `options`
 * are the command's, such as how long it may wait.
 */
export const querySelector = Effect.fn("Page.querySelector")(
  function*(page: Channel, within: DOM.NodeId, selector: string, options?: SendOptions) {
    const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: within, selector }, options).pipe(
      Effect.catchIf(
        (error) => error._tag === "CdpProtocolError" && error.message === unreadableSelector,
        () => Effect.fail(new InvalidSelector({ selector }))
      )
    )
    return nodeId
  }
)

/**
 * The first element `selector` matches in the page's current document, as
 * `querySelector` finds it: its node's id, or 0 when none matches.
 */
const firstMatch = Effect.fn("Page.firstMatch")(function*(page: Channel, selector: string) {
  const { root } = yield* page.send("DOM.getDocument", { depth: 0 })
  return yield* querySelector(page, root.nodeId, selector)
})

/**
 * Whether a selector has an attached node in the current document, read
 * again should the page take the document away as it is read
 * (`onCurrentDocument`). Fails with `InvalidSelector` for a selector the
 * browser cannot read.
 */
export const hasSelector = Effect.fn("Page.hasSelector")(
  function*(page: Page, selector: string, { readAgain }: ReadAgainOptions = {}) {
    return yield* onCurrentDocument(
      page,
      (channel) => Effect.map(firstMatch(channel, selector), (nodeId) => nodeId !== 0),
      readAgain
    )
  }
)

/**
 * The box model of an element that is shown: rendered, with a box, and its
 * computed `visibility` neither `hidden` nor `collapse`. Read through the DOM
 * domain alone: the CSS domain, which would read the computed style more
 * directly, loads the page's style sheets again as it is enabled.
 */
const shownBox = Effect.fn("Page.shownBox")(function*(page: Channel, nodeId: DOM.NodeId) {
  const box = yield* page.send("DOM.getBoxModel", { nodeId }).pipe(
    Effect.map(({ model }) => Option.some(model)),
    Effect.catchIf(
      (error) => error._tag === "CdpProtocolError" && error.message === noBoxModel,
      () => Effect.succeedNone
    )
  )
  if (Option.isNone(box)) return box
  // The element and those within it whose `visibility` hides them. It
  // inherits, so the element's own computed value is the one that counts.
  const { nodeIds } = yield* page.send("DOM.getNodesForSubtreeByStyle", {
    nodeId,
    computedStyles: [{ name: "visibility", value: "hidden" }, { name: "visibility", value: "collapse" }]
  })
  return nodeIds.includes(nodeId) ? Option.none() : box
})

/** The left, top, right and bottom of a quad's bounding rectangle. */
const boundsOf = (quad: DOM.Quad) => {
  const xs = quad.filter((_, at) => at % 2 === 0)
  const ys = quad.filter((_, at) => at % 2 === 1)
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
}

/**
 * Whether the first element a selector matches in the current document is
 * visible: rendered, with a box of some width and height, and its computed
 * `visibility` neither `hidden` nor `collapse`. An element outside the
 * viewport, covered by another, or transparent counts as visible. Read
 * through the DOM domain alone, so no script runs, and read again should the
 * page take the document or that element away as it is read
 * (`onCurrentDocument`). Fails with `InvalidSelector` for a selector the
 * browser cannot read.
 */
export const isVisible = Effect.fn("Page.isVisible")(
  function*(page: Page, selector: string, { readAgain }: ReadAgainOptions = {}) {
    return yield* onCurrentDocument(page, (channel) =>
      Effect.gen(function*() {
        const nodeId = yield* firstMatch(channel, selector)
        if (nodeId === 0) return false
        const box = yield* shownBox(channel, nodeId)
        return Option.isSome(box) && box.value.width > 0 && box.value.height > 0
      }), readAgain)
  }
)

/**
 * The elements whose computed `opacity` is 0, and those `selector` matches
 * within one: they are drawn, but nothing of them shows. Opacity does not
 * inherit, so each fully transparent element's own matches are found under
 * it.
 */
const transparentAmong = Effect.fn("Page.transparentAmong")(
  function*(page: Channel, root: DOM.NodeId, selector: string) {
    const { nodeIds: transparent } = yield* page.send("DOM.getNodesForSubtreeByStyle", {
      nodeId: root,
      computedStyles: [{ name: "opacity", value: "0" }]
    })
    // The queries go out together, so that none waits for the answer to the
    // one before it: in Chrome 156, 3,001 of them took 23 to 33 ms so, and
    // 178 to 357 ms one after another.
    const within = yield* Effect.forEach(
      transparent,
      (nodeId) => page.send("DOM.querySelectorAll", { nodeId, selector }),
      { concurrency: "unbounded" }
    )
    return new Set([...transparent, ...within.flatMap(({ nodeIds }) => nodeIds)])
  }
)

/** How much of the viewport an element is drawn over, in CSS pixels. */
export interface DrawnSize {
  readonly width: number
  readonly height: number
}

/**
 * The sizes at which the current document draws the elements `selector`
 * matches, in document order: of each element shown (rendered, with a box,
 * and not hidden by `visibility`), the part of its border box within the
 * viewport, leaving out those with no part there. Elements in frames and
 * shadow roots are not matched. Unlike `isVisible`, an element whose
 * computed `opacity` is 0, or that is within one, does not count: nothing of
 * it shows. As with `isVisible`, an element covered by another, partly
 * transparent, or cut off by an ancestor's `overflow` counts as drawn, at
 * its whole box. With `atLeast`, a minimum size, an element drawn smaller in
 * either dimension is left out too, before any is checked for transparency,
 * which takes a command for each fully transparent element of the page, sent
 * together. Read through the DOM domain alone, so no script runs and the
 * page cannot tell, and read again should the page take the document or one
 * of those elements away as it is read (`onCurrentDocument`), until its
 * caller's time ends the read. Fails with `InvalidSelector` for a selector
 * the browser cannot read.
 */
export const drawnSizes = Effect.fn("Page.drawnSizes")(function*(
  page: Page,
  selector: string,
  atLeast: DrawnSize = { width: 0, height: 0 }
) {
  return yield* readDrawnSizes(page, selector, atLeast)
})

// `drawnSizes`, `readAgain` told what the page took away each time the read is made again (`onCurrentDocument`).
const readDrawnSizes = Effect.fn("Page.readDrawnSizes")(function*(
  page: Page,
  selector: string,
  atLeast: DrawnSize = { width: 0, height: 0 },
  readAgain?: (taken: TakenAway) => Effect.Effect<void>
) {
  return yield* onCurrentDocument(page, (channel) =>
    Effect.gen(function*() {
      const { root } = yield* channel.send("DOM.getDocument", { depth: 0 })
      const { nodeIds } = yield* channel.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector }).pipe(
        Effect.catchIf(
          (error) => error._tag === "CdpProtocolError" && error.message === unreadableSelector,
          () => Effect.fail(new InvalidSelector({ selector }))
        )
      )
      if (nodeIds.length === 0) return []
      const { cssLayoutViewport: viewport } = yield* channel.send("Page.getLayoutMetrics")
      const drawn: Array<{ readonly nodeId: DOM.NodeId; readonly size: DrawnSize }> = []
      for (const nodeId of nodeIds) {
        const box = yield* shownBox(channel, nodeId)
        if (Option.isNone(box)) continue
        // Its border box, in CSS pixels from the viewport's top left.
        const { left, top, right, bottom } = boundsOf(box.value.border)
        const width = Math.min(right, viewport.clientWidth) - Math.max(left, 0)
        const height = Math.min(bottom, viewport.clientHeight) - Math.max(top, 0)
        if (width > 0 && height > 0 && width >= atLeast.width && height >= atLeast.height) {
          drawn.push({ nodeId, size: { width, height } })
        }
      }
      const transparent = drawn.length === 0
        ? new Set<DOM.NodeId>()
        : yield* transparentAmong(channel, root.nodeId, selector)
      return drawn.filter(({ nodeId }) => !transparent.has(nodeId)).map(({ size }) => size)
    }), readAgain)
})

// The size of the PNG whose answer starts with `head`: the image's base64 after the answer's `"data":"`.
const sizeOfAnswer = (head: string) => {
  const field = "\"data\":\""
  const at = head.indexOf(field)
  return at === -1 ? undefined : Png.sizeOfBase64(head.slice(at + field.length))
}

/** How large, in the image's own pixels, `screenshot` may take a whole page. */
export interface ScreenshotCut {
  /** The widest the image may be; a wider page is cut on its right. */
  readonly maxWidth: number
  /** The tallest the image may be; a taller page is cut at its bottom. */
  readonly maxHeight: number
}

/** How `screenshot` captures a page. */
export type ScreenshotOptions =
  & {
    /** How long each capture may take: ten seconds unless given. */
    readonly timeout?: Duration.Input
    /**
     * The longest the image's answer may be, in bytes: its base64 in the
     * browser's JSON. Past it, the capture fails with `CdpMessageTooLarge`,
     * the connection keeping no more of it than its start and end. The image
     * of the viewport a whole page is sized by first is held only to the
     * connection's own bound, as is every capture without it. A whole page's
     * first image past the bound that missed the cut, as its answer's first
     * bytes give its size, is captured again, within the bound too.
     */
    readonly maxBytes?: MessageBytes
  }
  & (
    /** JPEG at quality 70, smaller, of the viewport. */
    | { readonly format: "jpeg" }
    | {
      /** PNG, which keeps every pixel. */
      readonly format: "png"
      /**
       * The whole page, as wide and as tall as its document as the browser
       * draws it, rather than the viewport alone, cut from its top left at
       * `maxWidth` by `maxHeight` of the image's own pixels, or a pixel short
       * of either at a fractional device pixel ratio.
       */
      readonly wholePage?: ScreenshotCut
    }
  )

/**
 * An image of the page as rendered, as base64, at the page's device pixel
 * ratio, rounded to whole pixels: of its viewport, scroll bars included, or
 * of the whole page. No script runs in the page.
 *
 * The browser draws the whole page at the size of its viewport and its device
 * pixel ratio, and leaves both as they were. On the way, it sets the page's
 * viewport to one pixel by one and back, in two steps, so each draw fires a
 * `resize` event at the page's window and at its `visualViewport`, and a
 * `change` event on each of its media queries whose result differs at one
 * pixel by one. At a page that runs a frame loop they come in one of two
 * orders. Where both steps reach the page before its next frame, it gets one
 * of each, in which those sizes read as before, each `change`'s value as
 * before. Where a frame or more of the page's run between the two steps, as
 * on a loaded machine, it gets each twice: first a `resize` in which its
 * window reads one pixel by one and its `visualViewport` no more than that,
 * each `change`'s value its result at that size; that size read in each of
 * the page's frames until the next step, a run with no other size in it; then
 * a `resize` in which they read as before, each `change`'s value as before,
 * before the next frame's read. At a page that runs no frame loop, those
 * events now and then read other sizes and values, and the page is now and
 * then laid out at one pixel by one for a frame; in every capture
 * measured, of a still page of colored bands, the image still showed the page
 * at its own size, as the same page's image without that layout did. With
 * windows the page sometimes gets mouse events where the pointer rests. It
 * hides the page's scroll bars as it draws, which, where a scroll bar takes
 * room, as on Linux, stay hidden until the page next lays itself out, as it
 * does when its document changes: meanwhile
 * `document.documentElement.clientWidth` and `visualViewport.width` read as the
 * viewport's whole width, and, where the page also scrolls sideways,
 * `clientHeight` and `visualViewport.height` as its whole height. A viewport
 * capture does none of this. Content that a page loads only once it scrolls
 * into view, such as lazy images, is drawn as it stands.
 *
 * So where a scroll bar took room, the page is drawn wider than the browser
 * reports it laid out, at the whole viewport's width, which a viewport
 * image, encoded for speed, gives first. How tall it is laid out at that
 * width cannot be read, since its layout goes back as soon as it lays itself
 * out again, so its height is taken as growing in the same proportion as the
 * width it is laid out at: by 15 parts in the width it had for a 15-pixel
 * scroll bar, under a hundredth at 1,920 CSS pixels and about 1.1% at 1,366.
 * Content whose height follows that width, as a full-width block of a set
 * aspect ratio does, is then never cut, and a page whose height does not
 * grow keeps a strip below it as long as it grew. Content narrower than the
 * viewport by a fixed margin m grows faster, so a page of it of height H
 * loses H × 15m / (W × (W - m)) at the bottom, for a width W laid out: about
 * 0.3%, 51 pixels of a 16,000-pixel page, beside a 300-pixel sidebar at 1,366
 * CSS pixels. A page laid out otherwise at that width, as by a media or
 * container query whose width falls between the two, can be taller still,
 * and is cut at the height taken.
 *
 * The cut goes by the device pixel ratio read from the viewport's width in
 * whole device pixels, which at a fractional ratio is a little off; an
 * image that misses the cut is captured once more: a side it was cut on, or
 * came out past the cut on, at the ratio it was drawn at, and a side that
 * fit whole at the ratio its clip was cut by.
 */
export const screenshot = Effect.fn("Page.screenshot")(function*(page: Page, options: ScreenshotOptions) {
  const timeout = options.timeout ?? Duration.seconds(10)
  // A capture, its answer read up to `maxBytes`, or the connection's own bound without one.
  // Given `onTooLarge`, an answer past the bound gives it its first bytes (`SendOptions.onTooLarge`).
  const capture = (
    clip: PageDomain.Viewport | undefined,
    optimizeForSpeed: boolean,
    maxBytes?: MessageBytes,
    onTooLarge?: (head: string) => void
  ) =>
    Effect.map(
      page.send("Page.captureScreenshot", {
        format: options.format,
        ...(options.format === "jpeg" ? { quality: 70 } : {}),
        ...(optimizeForSpeed ? { optimizeForSpeed } : {}),
        ...(clip === undefined ? {} : { clip, captureBeyondViewport: true })
      }, {
        timeout,
        ...(maxBytes === undefined ? {} : { maxBytes }),
        ...(onTooLarge === undefined ? {} : { onTooLarge })
      }),
      ({ data }) => data
    )
  const wholePage = options.format === "png" ? options.wholePage : undefined
  if (wholePage === undefined) return yield* capture(undefined, false, options.maxBytes)
  const { cssContentSize, cssLayoutViewport, layoutViewport } = yield* page.send(
    "Page.getLayoutMetrics",
    {},
    { timeout }
  )
  // The device pixel ratio, from the viewport's width in whole device
  // pixels, which only this deprecated field still gives, and in CSS pixels.
  const ratio = layoutViewport.clientWidth / cssLayoutViewport.clientWidth
  const viewportImage = yield* capture(undefined, true)
  const viewport = Png.sizeOfBase64(viewportImage)
  // Not a PNG, which the caller refuses, rather than another area.
  if (viewport === undefined) return viewportImage
  // How much wider the viewport is drawn than it was laid out, in device
  // pixels: content sized to it grows by as much, whatever overflows it.
  const grown = viewport.width / layoutViewport.clientWidth
  const drawn = {
    width: Math.max(cssContentSize.width, Math.round(viewport.width / ratio)),
    height: Math.max(
      Math.ceil(cssContentSize.height * grown),
      Math.round(viewport.height / ratio)
    )
  }
  let ratios = WholePage.both(ratio)
  let data = ""
  // The first image may miss the cut, as a fractional ratio draws it, and is
  // then captured again. One past the bound is let go as it comes, but its
  // answer's first bytes, `{"id":…,"result":{"data":"` and the start of its
  // base64, give its size, which says whether it missed the cut: so the first
  // image is held to the bound as the second is, and a page that draws
  // otherwise from one capture to the next is captured again all the same.
  for (let shot = 0; shot < 2; shot++) {
    const cssClip = WholePage.clip(drawn, wholePage, ratios)
    let head: string | undefined
    const taken = yield* Effect.result(capture(cssClip, false, options.maxBytes, (start) => {
      head = start
    }))
    if (Result.isFailure(taken)) {
      const image = shot === 0 && head !== undefined ? sizeOfAnswer(head) : undefined
      const again = image === undefined
        ? undefined
        : WholePage.ratiosToCutAgain(drawn, wholePage, cssClip, image, ratios)
      if (again === undefined) return yield* Effect.fail(taken.failure)
      ratios = again
      continue
    }
    data = taken.success
    const image = Png.sizeOfBase64(data)
    if (image === undefined) return data
    const again = WholePage.ratiosToCutAgain(drawn, wholePage, cssClip, image, ratios)
    if (again === undefined) return data
    ratios = again
  }
  return data
})
