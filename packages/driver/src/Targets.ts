// SPDX-License-Identifier: AGPL-3.0-only
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Option,
  Predicate,
  Schema,
  type Scope,
  Semaphore,
  Stream
} from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import {
  type CdpSessionId,
  type Channel,
  type ChannelEventMessage,
  type Connection,
  defaultTimeout,
  type SendOptions
} from "./Connection.ts"
import { CdpConnectionClosed, type CdpError } from "./Errors.ts"
import type { Browser, Page as PageDomain, Target as TargetDomain } from "./generated/protocol.ts"

/**
 * What the driver follows of a BrowserContext: its pages, pop-ups included,
 * the frames that run in a renderer process apart from their parent frame's,
 * as a frame from another site does, and the dedicated workers any of them
 * starts, a worker's own included. Each is named by its DevTools Protocol
 * type. A frame in its parent frame's process, as a frame of its parent's
 * site is, is no target of its own: it is reached through the page or frame
 * target that holds that process's frames.
 */
export type TargetType = "page" | "iframe" | "worker"

/**
 * A target of a followed BrowserContext, attached for control. Its channel
 * reaches the target. It is never a `Page` to the type checker, a page's
 * included, and checking its `type` does not make it one: its following
 * enables none of the domains `Page.open` enables, which `Page.navigate` and
 * the page observers read.
 */
export interface Target extends Channel {
  readonly targetId: TargetDomain.TargetID
  readonly cdpSessionId: CdpSessionId
  readonly type: TargetType
  /** Its URL as the browser described it when it was attached, which its navigations may since have changed. */
  readonly urlWhenAttached: string
  /**
   * The page, frame or worker that started it, absent for a page. A frame's
   * id is its target's, so a frame target's id names it in its parent's frame
   * tree.
   */
  readonly parentId?: TargetDomain.TargetID
  /**
   * The page that opened it, for a pop-up, which the browser names whether
   * or not the pop-up can reach it, `noopener` or not.
   */
  readonly openerId?: TargetDomain.TargetID
  /** The frame of that page that opened it, the page's own or one of its frames, which may be no target. */
  readonly openerFrameId?: PageDomain.FrameId
}

/**
 * How long closing pages may take: a command's usual time to answer, since a
 * close is a command, and only the browser, not a page, can keep it from
 * answering. A page that has not gone by then is left to go when it will.
 */
export const closeBound: Duration.Duration = defaultTimeout

/**
 * How long a target's set-up waits before it is logged as held still, by the
 * target's id and type: a command's usual time to answer. It still waits, and
 * the target is still held: a set-up goes to the target's renderer, which a
 * page can keep busy, as a frame of its site that runs a long task in the
 * same process does, so a set-up that takes longer may be the page taking its
 * time, not the browser failing.
 */
export const setUpHeldAfter: Duration.Duration = defaultTimeout

/**
 * How a follower's `setUp` sends a command to the target it sets up, or reads
 * another of the page's targets, as a pop-up's opener: with no time of its
 * own, since the command goes to a renderer that the page can keep busy. It
 * waits as the set-up waits, until it is answered, its target goes, which
 * fails it with `CdpTargetGone`, or the connection closes; the set-up itself
 * is cut short when its own target goes.
 */
export const setUpCommand: SendOptions = { timeout: Duration.infinity }

/**
 * A target was not set up, so the page it belongs to is closed rather than
 * let it run without its set-up: its set-up failed while the target was still
 * there.
 */
export class TargetNotSetUp extends Schema.TaggedError<TargetNotSetUp>()("TargetNotSetUp", {
  targetId: Schema.String,
  /** What it was. */
  targetType: Schema.Literals(["page", "iframe", "worker"]),
  /** The page closed for it: its own, or the page it belongs to. */
  pageId: Schema.String,
  message: Schema.String
}) {}

/**
 * What a module does with each target of a BrowserContext it follows that
 * attaches while it follows, but one whose page is closing, which no follower
 * sets up or hears of (see `follow`): `setUp` once, then, while it still
 * follows, `navigated` each time the target navigates and `detached` once,
 * each after the one before has ended, so that `detached` is the last it
 * hears of the target; and, for a page this module closes, `closing` before
 * it asks the browser to. `navigated`, `detached` and `closing` may not
 * fail: one that dies is logged, and cuts no other follower short. One still
 * running when the scope of `make` closes is interrupted, and that close
 * does not wait for it to end.
 */
export interface Follower {
  /**
   * Whether the line logged for a target of the BrowserContext that was not
   * set up leaves out what the browser said, keeping which step failed and
   * the tag of each error: for a caller whose texts hold nothing its own
   * code did not write. One follower of the BrowserContext asking is enough.
   */
  readonly withoutBrowserText?: boolean
  /**
   * Prepares a target the browser holds, before any of its scripts run: the
   * target runs once every follower's `setUp` has ended, however long that
   * takes. Those of different followers run at the same time. Should one fail
   * or die while the target is still there, the target never runs: the page
   * it belongs to is closed, and `Followed.failed` fails. Should the target,
   * or the connection, go first, the set-up is interrupted, and neither this
   * module nor the scope's close waits for it to end: the target's
   * `detached` does.
   */
  readonly setUp?: (target: Target) => Effect.Effect<void, CdpError>
  /** Runs when a page or frame goes to another URL: it may have left its process for another. */
  readonly navigated?: (target: Target) => Effect.Effect<void>
  /** Runs when a target has gone, or left its process: its channel no longer reaches it. */
  readonly detached?: (target: Target) => Effect.Effect<void>
  /**
   * Runs before this module asks the browser to close a page that this
   * follower set up, while its attachment still holds what was set up: the
   * close waits for every follower's `closing`, run at the same time, within
   * the close's bound, and one still running past it is interrupted and not
   * waited for. Not for a page closed otherwise, such as by the scope of
   * `Page.open`.
   */
  readonly closing?: (page: Target) => Effect.Effect<void>
}

/** A BrowserContext that `follow` follows. */
export interface Followed {
  /** Its targets that have been set up and have not gone, in the order they were attached. */
  readonly targets: Effect.Effect<ReadonlyArray<Target>>
  /**
   * Fails once one of its targets was not set up, and its page closed for
   * it, while the BrowserContext is followed; it never succeeds.
   */
  readonly failed: Effect.Effect<never, TargetNotSetUp>
}

/**
 * Follows the targets of BrowserContexts on one connection: the browser holds
 * each new page, frame in a process apart from its parent's and dedicated
 * worker of a followed BrowserContext until it is set up, and the driver
 * stays attached to it until it goes.
 *
 * The Runtime domain is never enabled, and no script runs in any target:
 * what a page could observe of this module itself is only the time a target
 * waits; what its followers send in `setUp` and `closing` is theirs. Its
 * followers' set-ups and the following of its own frames and workers run at
 * the same time, so it waits as long as the slowest of them, at least one
 * round trip, and then for the one message that lets it run. A target never
 * runs without its set-up: it waits for it as long as the set-up takes, and
 * is logged as held still past `setUpHeldAfter`. Only its own going, its
 * page's included, or the connection's ends that wait otherwise, so a page
 * whose frame is held is ended by closing the page.
 *
 * A target's set-up lasts only as long as the attachment that made it, so no
 * attachment ends while a page that holds it is open: when the last `follow`
 * of a BrowserContext ends, its pages are closed first, and so are every
 * BrowserContext's when the scope of `make` closes. Should a page not go
 * within `closeBound`, as when the browser has stopped answering, its
 * attachments stay until it goes, or until the browser closes.
 */
export interface Targets {
  /**
   * Follows every target of `browserContext`, of this connection's browser,
   * from now until the scope closes, with `follower`'s functions, if given:
   * follow before opening the BrowserContext's first page. A BrowserContext
   * may be followed several times at once, for several modules, and every
   * target is then attached once and set up by each.
   *
   * From the first BrowserContext followed on, the browser holds every new
   * page, of any BrowserContext, until this lets it run. A page of a
   * BrowserContext no longer or never followed waits for that one message,
   * which also ends the attachment. Pages already open stay attached to this,
   * unheld and unused, until they close or the scope of `make` turns
   * auto-attach off, since nothing tells those attachments from a page's
   * own, such as `Page.open`'s.
   *
   * Fails with `CdpConnectionClosed` once the scope of `make` has begun to
   * close, as it does with its browser, since a page of a BrowserContext
   * followed then would outlive its attachment; and should turning the
   * browser's following on fail, the follow fails, and follows nothing.
   *
   * A follower's set-up reaches only the targets that attach while it
   * follows, so a module whose set-up the BrowserContext's pages need until
   * they close should follow first: its scope, closing last, closes them.
   *
   * When the scope of the last `follow` of `browserContext` closes, the
   * BrowserContext's pages are closed, those that open meanwhile included,
   * and the close waits at most `closeBound` for them to go. A target that
   * attaches meanwhile has its page closed rather than set up. Should a page
   * not go within the bound, the BrowserContext stays in that state, its
   * pages attached and its new targets' pages closed, until its last page
   * has gone: none outlives what its followers set up in it.
   */
  readonly follow: (
    browserContext: BrowserContext,
    follower?: Follower
  ) => Effect.Effect<Followed, CdpError, Scope.Scope>
}

/** A BrowserContext followed, by every `follow` given it. */
interface FollowedContext {
  readonly followers: Set<Follower>
  /** Fails with the first of its targets not set up. */
  readonly failed: Deferred.Deferred<never, TargetNotSetUp>
  /** Whether its last `follow` is closing its pages, or ended with some still open. */
  closing: boolean
}

/** A target this module attached and keeps, until it goes. */
interface Attached {
  readonly target: Target
  readonly browserContextId: Browser.BrowserContextID
  /** The target whose channel reported it, absent for a page attached at the browser's level. */
  readonly parent: Attached | undefined
  readonly children: Set<Attached>
  /**
   * Done once its set-up has ended, cut short or not, and so has what this
   * module does with it: the target then runs, its page has been asked to
   * close, or it has gone.
   */
  readonly ready: Deferred.Deferred<void>
  /** Done once it has gone. */
  readonly gone: Deferred.Deferred<void>
  /** Its BrowserContext as followed when it attached. */
  readonly context: FollowedContext
  /**
   * The followers that set it up, and alone hear of it, while they follow:
   * none, for a target whose page was closing when it attached.
   */
  readonly followers: ReadonlyArray<Follower>
  /** Whether it was set up and let run. */
  runs: boolean
  /** Whether the browser has been asked to close it, a page. */
  closeAsked: boolean
  /**
   * Done once its followers have heard of everything so far: its set-up
   * first, then each event in the order it arrived, so that each hears of
   * the target's events one after another.
   */
  heard: Deferred.Deferred<void>
  /** The URL it was last at, or empty while it has none. */
  url: string
}

/** What the browser holds for this module: pages, pop-ups included. Frames and workers come from what starts them. */
const browserTargets: TargetDomain.TargetFilter = [{ type: "page" }, { exclude: true }]

/**
 * What the browser holds for this module below a page, frame or dedicated
 * worker: everything but service workers. Its frames in processes apart from
 * its own and its dedicated workers are followed. Its renderer holds its
 * dedicated workers whatever a filter leaves out, so that a worker left out
 * would never run. A service worker is the browser's, and one that DevTools
 * stays attached to is never stopped for being idle, which a page can notice.
 */
const childTargets: TargetDomain.TargetFilter = [{ type: "service_worker", exclude: true }, {}]

/** Discovery reports a page's or frame's navigations, for `Follower.navigated`. */
const navigatingTargets: TargetDomain.TargetFilter = [{ type: "page" }, { type: "iframe" }, { exclude: true }]

const followedTypes: ReadonlySet<string> = new Set<TargetType>(["page", "iframe", "worker"])

const isFollowedType = (type: string): type is TargetType => followedTypes.has(type)

// Lets a target that the browser holds run. It does not enable the Runtime
// domain, which nothing here does.
const resume = (channel: Channel) => Effect.ignore(channel.send("Runtime.runIfWaitingForDebugger"))

// What a target is to the page it belongs to, in a message.
const what: Readonly<Record<TargetType, string>> = {
  page: "the page",
  iframe: "the page's frame",
  worker: "the page's worker"
}

// How a target is told apart in a log.
const described = (target: Target) => ({ targetId: target.targetId, type: target.type })

/** What `cause` holds, without what any error says: each error's tag, or the kind of each other reason. */
const tagsOf = (cause: Cause.Cause<unknown>) =>
  cause.reasons.map((reason) =>
    Cause.isFailReason(reason) && Predicate.hasProperty(reason.error, "_tag") && typeof reason.error._tag === "string"
      ? reason.error._tag
      : reason._tag
  )

// A follower's notice, logged should it die, so that it cuts no other follower short.
const guarded = (effect: Effect.Effect<void> | undefined, target: Target) =>
  (effect ?? Effect.void).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("A follower died hearing of a target", cause).pipe(Effect.annotateLogs(described(target)))
    )
  )

// Interrupts a follower's part, without waiting for it to end: a follower's
// cleanup, which an interruption runs, could stall, and neither the bound nor
// the scope's close waits for it.
const cutShort = <A, E>(fiber: Fiber.Fiber<A, E>) => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber)))

// Runs a follower's part in a fiber of its own, and waits for it to end; cut
// short, should this be interrupted.
const apart = (part: Effect.Effect<void>) =>
  Effect.flatMap(
    Effect.forkDetach(part),
    (fiber) => Effect.asVoid(Effect.onInterrupt(Fiber.await(fiber), () => cutShort(fiber)))
  )

/**
 * Whether a failure says that the target, or the connection to the browser,
 * has gone, so that there is nothing to close: some failure among its
 * reasons, should several set-ups have failed at once.
 */
const saysGone = (cause: Cause.Cause<CdpError>) =>
  cause.reasons.some((reason) =>
    Cause.isFailReason(reason)
    && (reason.error._tag === "CdpConnectionClosed" || reason.error._tag === "CdpTargetGone")
  )

/**
 * A deadline `bound` from now, as a reading of the monotonic clock, so that a
 * step of the system's clock, such as a time sync makes, neither ends a close
 * at once nor lets it run on past its bound.
 */
const deadlineIn = (bound: Duration.Duration) =>
  Effect.map(Clock.monotonicTimeNanos, (now) => Duration.sum(Duration.nanos(now), bound))

/** The time left until `deadline`, a reading of the monotonic clock. */
const left = (deadline: Duration.Duration) =>
  Effect.map(
    Clock.monotonicTimeNanos,
    (now) => Duration.max(Duration.zero, Duration.subtract(deadline, Duration.nanos(now)))
  )

/** The page a target belongs to: itself, for a page. */
const pageOf = (attached: Attached): Attached => attached.parent === undefined ? attached : pageOf(attached.parent)

const events = [
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.targetInfoChanged"
] as const

/**
 * Starts following targets on `connection`, for the BrowserContexts that
 * `follow` is given. It sends nothing to the browser until the first is. It
 * takes over the browser's own target following on `connection`, so make one
 * per connection, and nothing else there should turn the browser's
 * auto-attach or discovery on or off: two would end each other's
 * attachments. What another channel's own auto-attach attaches, such as one
 * turned on through `Page.open`'s page, is left to that channel.
 *
 * When the scope closes, it first closes every page it keeps, of every
 * BrowserContext followed, those that open meanwhile included, while their
 * attachments still hold their set-ups: a page whose attachment ended first
 * would run on without what its followers set up, its unload handlers
 * included. A target that attaches meanwhile has its page closed rather than
 * set up, and a `follow` that starts meanwhile fails. Once every page has
 * gone, and no BrowserContext is followed any longer, it turns the browser's
 * auto-attach and discovery off, which ends its attachments. Should a page
 * not go, as when the browser has stopped answering, or a BrowserContext
 * still be followed, it turns nothing off: every attachment stays, and the
 * browser holds every new page, of any BrowserContext, until it closes. The
 * whole close takes at most `closeBound`, and waits for no follower's part
 * still running, which it interrupts. The scope should last as long as the
 * browser, as the BrowserContexts followed do.
 */
export const make = Effect.fn("Targets.make")(function*(connection: Connection) {
  // Each BrowserContext followed, with the followers of each `follow` given it.
  const contexts = new Map<Browser.BrowserContextID, FollowedContext>()
  // Every target this module keeps, by its channel and by its id.
  const byCdpSessionId = new Map<CdpSessionId, Attached>()
  const byTargetId = new Map<TargetDomain.TargetID, Attached>()
  const fibers = yield* FiberSet.make()
  const starting = yield* Semaphore.make(1)
  // Whether the browser may be following for this module, from the first
  // command that turns it on, answered or not; and whether it is.
  let started = false
  let following = false
  // Whether the scope is closing, from its first step: no target is set up then.
  let closing = false
  // Whether the connection has ended, after which no page can be seen to go.
  let ended = false
  yield* Effect.forkScoped(Effect.andThen(connection.closed, Effect.sync(() => (ended = true))))
  const hasEnded = () => ended

  // Whether a follower of the target still follows its BrowserContext.
  const follows = (attached: Attached, follower: Follower) => attached.context.followers.has(follower)

  /**
   * Asks the browser to close a page this module keeps, once, and waits until
   * it has gone: its attachment, and what was set up through it, hold until
   * then, through its unload handlers. Its going is what counts, not the
   * browser's answer, which a close it refuses or never answers would hold
   * up; a connection that has ended leaves nothing to wait for. Its
   * followers' `closing` runs first.
   */
  const closePage = Effect.fn("Targets.closePage")(function*(page: Attached) {
    const gone = Effect.raceFirst(Deferred.await(page.gone), connection.closed)
    if (page.closeAsked) {
      yield* gone
    } else {
      page.closeAsked = true
      const ask = Effect.forEach(
        page.followers.filter((follower) => follows(page, follower)),
        // Apart, so that a close cut short at its bound waits for no follower's cleanup.
        (follower) => apart(guarded(follower.closing?.(page.target), page.target)),
        { concurrency: "unbounded", discard: true }
      ).pipe(
        Effect.andThen(connection.send("Target.closeTarget", { targetId: page.target.targetId })),
        Effect.ignore,
        Effect.andThen(Effect.never)
      )
      yield* Effect.raceFirst(gone, ask)
    }
  })

  /**
   * Closes the pages `open` gives, again and again until none is left, so
   * that a page that opens meanwhile is closed too, by `deadline`, a
   * reading of the monotonic clock. Whether every page went, or the
   * connection ended.
   */
  const closeEvery = Effect.fn("Targets.closeEvery")(function*(
    open: () => ReadonlyArray<Attached>,
    deadline: Duration.Duration
  ) {
    while (!hasEnded() && open().length > 0) {
      const closed = yield* Effect.forEach(open(), closePage, { concurrency: "unbounded", discard: true }).pipe(
        Effect.timeoutOption(yield* left(deadline))
      )
      if (Option.isNone(closed)) return false
    }
    return true
  })

  // The pages this module keeps, those of one following of a BrowserContext or all.
  const pagesOf = (context?: FollowedContext) => () =>
    [...byCdpSessionId.values()].filter((attached) =>
      attached.parent === undefined && (context === undefined || attached.context === context)
    )

  // Lets a target run, and ends this module's attachment to it.
  const release = Effect.fn("Targets.release")(function*(parent: Channel, cdpSessionId: CdpSessionId) {
    yield* resume(connection.attached(cdpSessionId))
    yield* Effect.ignore(parent.send("Target.detachFromTarget", { sessionId: cdpSessionId }))
  })

  /**
   * Closes the page of a target that was not set up, rather than let it run
   * without its set-up, and fails its BrowserContext's `failed`. Nothing,
   * for a target that has gone already.
   */
  const notSetUp = Effect.fn("Targets.notSetUp")(function*(attached: Attached, cause: Cause.Cause<unknown>) {
    if (byCdpSessionId.get(attached.target.cdpSessionId) !== attached) return
    const page = pageOf(attached)
    const { target } = attached
    const error = new TargetNotSetUp({
      targetId: target.targetId,
      targetType: target.type,
      pageId: page.target.targetId,
      message: `Setting up ${what[target.type]} failed, so the page is closed rather than run`
    })
    const withoutBrowserText = [...attached.context.followers].some((follower) => follower.withoutBrowserText === true)
    // The line may fail, as with a logger that throws, which leaves the page to close and `failed` to fail all the same.
    yield* Effect.exit(
      (withoutBrowserText
        ? Effect.logWarning(error.message).pipe(Effect.annotateLogs({ failedWith: tagsOf(cause) }))
        : Effect.logWarning(error.message, cause)).pipe(Effect.annotateLogs(described(target)))
    )
    yield* Deferred.fail(attached.context.failed, error)
    yield* closePage(page).pipe(Effect.timeoutOption(closeBound))
  })

  /**
   * Waits for a target's set-up, for as long as it takes, and then lets the
   * target run; or, should the set-up fail while the target is still there,
   * closes its page. Should the target go first, its page's going or the
   * connection's included, nothing is left to let run or close: the set-up
   * is cut short, and not waited for, as it is when this is interrupted. A
   * set-up still held past `setUpHeldAfter` is logged once, at the info
   * level, by the target's id and type and never its URL, so that a slow
   * frame shows where a failed set-up does: the log, since a caller may run
   * this module untraced, as the Engine does to keep the browser's words out
   * of its traces. A part of the set-up that fails, `failed` says at once,
   * before the parts beside it, cut short, have ended, so that a part whose
   * cleanup stalls holds up no page's close.
   */
  const supervise = Effect.fn("Targets.supervise")(function*(
    attached: Attached,
    setting: Fiber.Fiber<void, CdpError>,
    failed: Deferred.Deferred<never, CdpError>
  ) {
    const stop = cutShort(setting)
    const gone = Effect.as(
      Effect.raceFirst(Deferred.await(attached.gone), connection.closed),
      Option.none<Exit.Exit<void, CdpError>>()
    )
    // The line may fail, as with a logger that throws, which ends neither the wait nor the set-up.
    const heldStill = Effect.sleep(setUpHeldAfter).pipe(
      Effect.andThen(Effect.exit(
        Effect.logInfo(`Setting up ${what[attached.target.type]} is still held, and is waited for`).pipe(
          Effect.annotateLogs({ ...described(attached.target), heldFor: Duration.format(setUpHeldAfter) })
        )
      )),
      Effect.andThen(Effect.never)
    )
    const outcome = yield* Effect.map(Fiber.await(setting), Option.some).pipe(
      Effect.raceFirst(Effect.map(Effect.exit(Deferred.await(failed)), Option.some)),
      Effect.raceFirst(gone),
      Effect.raceFirst(heldStill),
      Effect.onInterrupt(() => stop)
    )
    if (Option.isNone(outcome)) {
      yield* stop
    } else if (Exit.isSuccess(outcome.value)) {
      attached.runs = true
      yield* resume(attached.target)
    } else if (!saysGone(outcome.value.cause)) {
      // Not told that the target or the connection has gone.
      yield* notSetUp(attached, outcome.value.cause)
    }
  })

  /**
   * Follows the frames and workers a held target starts, and runs its
   * followers' set-ups, all at once, then lets it run, however long they
   * take. Should any fail while the target is still there, its page is
   * closed instead.
   */
  const setUp = Effect.fn("Targets.setUp")(function*(attached: Attached) {
    const { target } = attached
    const followChildren = target.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: childTargets
    }, setUpCommand)
    const setUps = attached.followers.map((follower) => follower.setUp?.(target) ?? Effect.void)
    // The first part to fail, told as it fails, while the others are still being cut short.
    const failed = yield* Deferred.make<never, CdpError>()
    // In a fiber of its own, cut short without waiting for it to end.
    const setting = yield* Effect.forkDetach(
      Effect.all(
        [followChildren, ...setUps].map((part) => Effect.onError(part, (cause) => Deferred.failCause(failed, cause))),
        { concurrency: "unbounded", discard: true }
      )
    )
    // The target's first notice waits for this to end, and for the set-up
    // too, cut short or not, so that no follower hears of the target before
    // its set-up has ended; neither this nor the scope's close waits for it.
    const ready = Effect.forkDetach(Effect.andThen(Fiber.await(setting), Deferred.done(attached.ready, Exit.void)))
    yield* Effect.ensuring(supervise(attached, setting, failed), Effect.asVoid(ready))
  })

  /**
   * Each of the target's followers that still follows hears of an event, in
   * turn, once they have heard of the one before; then the next may be heard.
   * `tell` runs it apart, so that the scope's close, cutting it short, does
   * not wait for it, though the next is heard only once it has ended.
   */
  const hear = Effect.fn("Targets.hear")(
    function*(
      attached: Attached,
      before: Deferred.Deferred<void>,
      _after: Deferred.Deferred<void>,
      event: (follower: Follower) => Effect.Effect<void> | undefined
    ) {
      yield* Deferred.await(before)
      for (const follower of attached.followers) {
        if (follows(attached, follower)) yield* guarded(event(follower), attached.target)
      }
    },
    (effect, _attached, _before, after) => Effect.ensuring(effect, Deferred.done(after, Exit.void))
  )

  // Takes the event's place in line at once, in the order events arrive, and
  // returns its hearing, which waits its turn.
  const tell = (attached: Attached, event: (follower: Follower) => Effect.Effect<void> | undefined) => {
    const before = attached.heard
    const after = Deferred.makeUnsafe<void>()
    attached.heard = after
    return apart(hear(attached, before, after, event))
  }

  // Records a target this module follows, and returns it.
  const keep = (
    cdpSessionId: CdpSessionId,
    targetInfo: TargetDomain.TargetInfo,
    type: TargetType,
    browserContextId: Browser.BrowserContextID,
    context: FollowedContext,
    parent: Attached | undefined,
    setsUp: boolean
  ): Attached => {
    const target: Target = {
      targetId: targetInfo.targetId,
      cdpSessionId,
      type,
      urlWhenAttached: targetInfo.url,
      ...(parent === undefined ? {} : { parentId: parent.target.targetId }),
      ...(targetInfo.openerId === undefined ? {} : { openerId: targetInfo.openerId }),
      ...(targetInfo.openerFrameId === undefined ? {} : { openerFrameId: targetInfo.openerFrameId }),
      ...connection.attached(cdpSessionId)
    }
    const ready = Deferred.makeUnsafe<void>()
    const attached: Attached = {
      target,
      browserContextId,
      parent,
      children: new Set(),
      ready,
      gone: Deferred.makeUnsafe<void>(),
      context,
      followers: setsUp ? [...context.followers] : [],
      runs: false,
      closeAsked: false,
      heard: ready,
      url: targetInfo.url
    }
    byCdpSessionId.set(cdpSessionId, attached)
    byTargetId.set(targetInfo.targetId, attached)
    parent?.children.add(attached)
    return attached
  }

  const onAttached = (event: ChannelEventMessage<"Target.attachedToTarget">): Effect.Effect<void> => {
    const { sessionId, targetInfo, waitingForDebugger } = event.params
    const parent = event.cdpSessionId === undefined ? undefined : byCdpSessionId.get(event.cdpSessionId)
    // Below a target, only this module's channels report what it holds:
    // another channel's auto-attach, as one on `Page.open`'s page, is that
    // channel's. At the browser's level, the browser holds only what it
    // attached for this module: a page attached otherwise is not this
    // module's to set up or detach.
    if (event.cdpSessionId === undefined ? !waitingForDebugger : parent === undefined) return Effect.void
    const parentChannel = parent?.target ?? connection
    const { browserContextId, type } = targetInfo
    const context = browserContextId === undefined ? undefined : contexts.get(browserContextId)
    if (browserContextId === undefined || context === undefined || !isFollowedType(type)) {
      return release(parentChannel, sessionId)
    }
    // While its pages close, or its own page does, a new target would outlive
    // its attachment: its page is closed too, and no follower, having set
    // up nothing in it, hears of it.
    const pageCloses = closing || context.closing || (parent !== undefined && pageOf(parent).closeAsked)
    const attached = keep(sessionId, targetInfo, type, browserContextId, context, parent, !pageCloses)
    if (pageCloses) {
      Deferred.doneUnsafe(attached.ready, Exit.void)
      return closePage(pageOf(attached)).pipe(Effect.timeoutOption(closeBound))
    }
    return setUp(attached)
  }

  // Forgets a target and what it started, whose attachments end with its own.
  const forget = (attached: Attached): ReadonlyArray<Attached> => {
    byCdpSessionId.delete(attached.target.cdpSessionId)
    if (byTargetId.get(attached.target.targetId) === attached) byTargetId.delete(attached.target.targetId)
    attached.parent?.children.delete(attached)
    // Once it is no longer kept, so that a close waiting for it finds it gone.
    Deferred.doneUnsafe(attached.gone, Exit.void)
    const gone = [attached, ...[...attached.children].flatMap(forget)]
    // A BrowserContext whose last follow ended with pages still open stops
    // being followed once its last one has gone.
    const { browserContextId, context } = attached
    if (
      context.closing && context.followers.size === 0 && contexts.get(browserContextId) === context
      && pagesOf(context)().length === 0
    ) {
      contexts.delete(browserContextId)
    }
    return gone
  }

  const onDetached = (cdpSessionId: CdpSessionId): Effect.Effect<void> => {
    const attached = byCdpSessionId.get(cdpSessionId)
    if (attached === undefined) return Effect.void
    const told = forget(attached).map((gone) => tell(gone, (follower) => follower.detached?.(gone.target)))
    return Effect.all(told, { concurrency: "unbounded", discard: true })
  }

  // A change of a target's title alone, or its first URL, is no navigation.
  const onChanged = (targetInfo: TargetDomain.TargetInfo): Effect.Effect<void> => {
    const attached = byTargetId.get(targetInfo.targetId)
    if (attached === undefined || targetInfo.url === "") return Effect.void
    const before = attached.url
    attached.url = targetInfo.url
    if (before === "" || before === targetInfo.url) return Effect.void
    return tell(attached, (follower) => follower.navigated?.(attached.target))
  }

  const received = yield* connection.listenEverywhere(events)
  yield* received.pipe(
    // Each handler records what the event changes at once, in the order
    // events arrive, so that a target is known before its frames attach or
    // it detaches. What it returns, the commands and what followers hear,
    // runs in a fiber of its own, so that no target waits for another's.
    // Only the scope's close cuts one short, once it has closed its pages,
    // or run out of time.
    Stream.runForEach((event) =>
      FiberSet.run(
        fibers,
        event.method === "Target.attachedToTarget"
          ? onAttached(event)
          : event.method === "Target.detachedFromTarget"
          ? onDetached(event.params.sessionId)
          : onChanged(event.params.targetInfo)
      )
    ),
    Effect.forkScoped
  )

  // Before the events stop, so that pages closing are seen to go: first the
  // pages, while their attachments hold; then, once every one has gone and
  // no BrowserContext is followed any longer, auto-attach off, which ends the
  // attachments it made. The whole close within the bound.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      closing = true
      const deadline = yield* deadlineIn(closeBound)
      if (!(yield* closeEvery(pagesOf(), deadline))) {
        yield* Effect.logWarning(
          "Pages did not close in time, so their attachments stay until the browser closes, and nothing runs unset"
        ).pipe(Effect.annotateLogs({ pages: pagesOf()().length }))
        return
      }
      // A BrowserContext still followed, a `follow` that is starting
      // included, may open a page while auto-attach goes off, which would let
      // it run unset: the browser keeps holding every new page instead, of
      // any BrowserContext, until it closes.
      yield* starting.withPermits(1)(Effect.suspend(() => {
        if ([...contexts.values()].some((context) => context.followers.size > 0)) {
          return Effect.logDebug("BrowserContexts are still followed, so the browser keeps holding new pages")
        }
        // Each one alone, since turning off what is not on succeeds.
        return started
          ? Effect.andThen(
            // The browser refuses to turn its own auto-attach off without `flatten`.
            Effect.ignore(
              connection.send("Target.setAutoAttach", {
                autoAttach: false,
                waitForDebuggerOnStart: false,
                flatten: true
              })
            ),
            Effect.ignore(connection.send("Target.setDiscoverTargets", { discover: false }))
          )
          : Effect.void
      })).pipe(Effect.timeoutOption(yield* left(deadline)))
    })
  )

  const turnOn = starting.withPermits(1)(Effect.suspend(() =>
    following ? Effect.void : Effect.gen(function*() {
      started = true
      yield* connection.send("Target.setDiscoverTargets", { discover: true, filter: navigatingTargets })
      yield* connection.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: browserTargets
      })
      following = true
    })
  ))

  const follow = Effect.fn("Targets.follow")(function*(browserContext: BrowserContext, follower: Follower = {}) {
    const id = browserContext.id
    // A follower of its own, even when given the same object twice, so that each scope removes its own.
    const own: Follower = { ...follower }
    // The last to stop following closes the pages it followed first, those
    // that open meanwhile included, and a target attaching meanwhile has its
    // page closed, so that none runs on without its set-up. Should a page
    // not go in time, the BrowserContext stays closing until its last page
    // has gone. While the scope of `make` closes, its own close closes them,
    // and the BrowserContext stays, closing, so that what attaches meanwhile
    // still has its page closed rather than run unset. Once, though a failed
    // turn-on and the scope's close may both ask.
    const unfollow = Effect.fn("Targets.unfollow")(function*(context: FollowedContext) {
      if (!context.followers.has(own)) return
      let forgettable = true
      if (context.followers.size === 1) {
        context.closing = true
        if (pagesOf(context)().length > 0) {
          const deadline = yield* deadlineIn(closeBound)
          forgettable = !closing && (yield* closeEvery(pagesOf(context), deadline))
        }
      }
      context.followers.delete(own)
      if (context.followers.size === 0 && forgettable && contexts.get(id) === context) contexts.delete(id)
    })
    // Followed before following is turned on, so that a close that begins
    // meanwhile finds it followed, and leaves auto-attach on. Once the close
    // has begun, it may turn auto-attach off at any moment, which would let
    // this follow's pages run unset: refused.
    const followedContext = yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (closing) {
          return Effect.fail(
            new CdpConnectionClosed({ reason: "The driver no longer follows targets here: its browser is closing" })
          )
        }
        // One whose pages close for a `follow` that ended is followed anew:
        // what attaches below those pages has its page closed all the same.
        const current = contexts.get(id)
        const context: FollowedContext = current !== undefined && !current.closing
          ? current
          : { followers: new Set(), failed: Deferred.makeUnsafe(), closing: false }
        context.followers.add(own)
        contexts.set(id, context)
        return Effect.succeed(context)
      }),
      unfollow
    )
    // A follow that fails to turn following on follows nothing from then on.
    yield* Effect.onError(turnOn, () => unfollow(followedContext))
    const followed: Followed = {
      targets: Effect.sync(() =>
        [...byCdpSessionId.values()]
          .filter((attached) => attached.browserContextId === id && attached.runs)
          .map((attached) => attached.target)
      ),
      failed: Deferred.await(followedContext.failed)
    }
    return followed
  })

  const targets: Targets = { follow }
  return targets
})
