// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Exit, FiberSet, type Scope, Semaphore, Stream } from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import type { CdpSessionId, Channel, ChannelEventMessage, Connection } from "./Connection.ts"
import type { CdpError } from "./Errors.ts"
import type { Browser, Target as TargetDomain } from "./generated/protocol.ts"

/**
 * What the driver follows of a BrowserContext: its pages, pop-ups included,
 * the frames that run in a renderer process apart from their parent frame's,
 * as a frame from another site does, and the dedicated workers any of them
 * starts, workers included, as the DevTools Protocol names them. A frame in
 * its parent frame's process, as a frame of its parent's site is, is no
 * target of its own: it is reached through the page or frame target that
 * holds that process's frames.
 */
export type TargetType = "page" | "iframe" | "worker"

/** A target of a followed BrowserContext, attached for control. Its channel reaches the target. */
export interface Target extends Channel {
  readonly targetId: TargetDomain.TargetID
  readonly cdpSessionId: CdpSessionId
  readonly type: TargetType
  /**
   * The page, frame or worker that started it, absent for a page. A frame's
   * id is its target's, so a frame target's id names it in its parent's frame
   * tree.
   */
  readonly parentId?: TargetDomain.TargetID
  /** The page that opened it, for a pop-up that can reach its opener. */
  readonly openerId?: TargetDomain.TargetID
}

/**
 * What a module does with each target of a BrowserContext it follows that
 * attaches while it follows: `setUp` once, then, while it still follows,
 * `navigated` each time the target navigates and `detached` once, each after
 * the one before has ended, so that `detached` is the last it hears of the
 * target. None may fail, and each runs to its end, uninterrupted. One that
 * dies is logged, and cuts no other follower short.
 */
export interface Follower {
  /**
   * Prepares a target the browser holds, before any of its scripts run: the
   * target runs once every follower's `setUp` has ended. Those of different
   * followers run at the same time.
   */
  readonly setUp?: (target: Target) => Effect.Effect<void>
  /** Runs when a page or frame goes to another URL: it may have left its process for another. */
  readonly navigated?: (target: Target) => Effect.Effect<void>
  /** Runs when a target has gone, or left its process: its channel no longer reaches it. */
  readonly detached?: (target: Target) => Effect.Effect<void>
}

/** A BrowserContext that `follow` follows. */
export interface Followed {
  /** Its targets that have been set up and have not gone, in the order they were attached. */
  readonly targets: Effect.Effect<ReadonlyArray<Target>>
}

/**
 * Follows the targets of BrowserContexts on one connection: the browser holds
 * each new page, frame in a process apart from its parent's and dedicated
 * worker of a followed BrowserContext until it is set up, and the driver
 * stays attached to it until it goes.
 *
 * The Runtime domain is never enabled, and no script runs in any target:
 * what a page could observe is only the time a target waits. Its followers'
 * set-ups and the following of its own frames and workers run at the same
 * time, so it waits as long as the slowest of them, at least one round
 * trip, and then for the one message that lets it run.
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
   * unheld and unused, until they close or the scope of `make` does, since
   * nothing tells those attachments from a page's own, such as `Page.open`'s.
   */
  readonly follow: (
    browserContext: BrowserContext,
    follower?: Follower
  ) => Effect.Effect<Followed, CdpError, Scope.Scope>
}

/** A target this module attached and keeps, until it goes. */
interface Attached {
  readonly target: Target
  readonly browserContextId: Browser.BrowserContextID
  /** The target whose channel reported it, absent for a page attached at the browser's level. */
  readonly parent: Attached | undefined
  readonly children: Set<Attached>
  /** Done once its set-up has ended and it runs. */
  readonly ready: Deferred.Deferred<void>
  /** The followers of its BrowserContext when it attached, which set it up and alone hear of it. */
  readonly followers: ReadonlyArray<Follower>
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
 * its own and its dedicated workers are followed. Its renderer holds its dedicated workers
 * whatever a filter leaves out, so that a worker left out would never run. A
 * service worker is the browser's, and one that DevTools stays attached to is
 * never stopped for being idle, which a page can notice.
 */
const childTargets: TargetDomain.TargetFilter = [{ type: "service_worker", exclude: true }, {}]

/** Discovery reports a page's or frame's navigations, for `Follower.navigated`. */
const navigatingTargets: TargetDomain.TargetFilter = [{ type: "page" }, { type: "iframe" }, { exclude: true }]

const followedTypes: ReadonlySet<string> = new Set<TargetType>(["page", "iframe", "worker"])

const isFollowedType = (type: string): type is TargetType => followedTypes.has(type)

// Lets a target that the browser holds run. It does not enable the Runtime
// domain, which nothing here does.
const resume = (channel: Channel) => Effect.ignore(channel.send("Runtime.runIfWaitingForDebugger"))

// A follower's part, logged should it die, so that it cuts no other follower short.
const guarded = (effect: Effect.Effect<void> | undefined, what: string) =>
  (effect ?? Effect.void).pipe(Effect.catchCause((cause) => Effect.logWarning(`A follower died ${what}`, cause)))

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
 * turned on through `Page.open`'s page, is left to that channel. When the
 * scope closes, it turns the browser's auto-attach and discovery off, which
 * lets every target the browser holds for it run and ends its attachments, so
 * the scope should last as long as the BrowserContexts followed.
 */
export const make = Effect.fn("Targets.make")(function*(connection: Connection) {
  // Each BrowserContext followed, with the followers of each `follow` given it.
  const followers = new Map<Browser.BrowserContextID, Set<Follower>>()
  // Every target this module keeps, by its channel and by its id.
  const byCdpSessionId = new Map<CdpSessionId, Attached>()
  const byTargetId = new Map<TargetDomain.TargetID, Attached>()
  const fibers = yield* FiberSet.make()
  const starting = yield* Semaphore.make(1)
  // Whether the browser may be following for this module, from the first
  // command that turns it on, answered or not; and whether it is.
  let started = false
  let following = false

  // Whether a follower of the target still follows its BrowserContext.
  const follows = (attached: Attached, follower: Follower) =>
    followers.get(attached.browserContextId)?.has(follower) === true

  // Lets a target run, and ends this module's attachment to it.
  const release = Effect.fn("Targets.release")(function*(parent: Channel, cdpSessionId: CdpSessionId) {
    yield* resume(connection.attached(cdpSessionId))
    yield* Effect.ignore(parent.send("Target.detachFromTarget", { sessionId: cdpSessionId }))
  })

  /**
   * Follows the frames and workers a held target starts, and runs its
   * followers' set-ups, all at once, then lets it run. A follower's set-up
   * that dies cuts no other short, and does not keep the target held.
   */
  const setUp = Effect.fn("Targets.setUp")(function*(attached: Attached) {
    const { target } = attached
    const followChildren = Effect.ignore(target.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: childTargets
    }))
    const setUps = attached.followers.map((follower) => guarded(follower.setUp?.(target), "setting a target up"))
    yield* Effect.all([followChildren, ...setUps], { concurrency: "unbounded", discard: true }).pipe(
      Effect.andThen(resume(target)),
      Effect.ensuring(Deferred.done(attached.ready, Exit.void))
    )
  })

  /**
   * Each of the target's followers that still follows hears of an event, in
   * turn, once they have heard of the one before; then the next may be heard.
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
        if (follows(attached, follower)) yield* guarded(event(follower), "hearing of a target")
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
    return hear(attached, before, after, event)
  }

  // Records a target this module follows, and returns it.
  const keep = (
    cdpSessionId: CdpSessionId,
    targetInfo: TargetDomain.TargetInfo,
    type: TargetType,
    browserContextId: Browser.BrowserContextID,
    parent: Attached | undefined
  ): Attached => {
    const target: Target = {
      targetId: targetInfo.targetId,
      cdpSessionId,
      type,
      ...(parent === undefined ? {} : { parentId: parent.target.targetId }),
      ...(targetInfo.openerId === undefined ? {} : { openerId: targetInfo.openerId }),
      ...connection.attached(cdpSessionId)
    }
    const ready = Deferred.makeUnsafe<void>()
    const attached: Attached = {
      target,
      browserContextId,
      parent,
      children: new Set(),
      ready,
      followers: [...followers.get(browserContextId) ?? []],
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
    if (browserContextId === undefined || !followers.has(browserContextId) || !isFollowedType(type)) {
      return release(parentChannel, sessionId)
    }
    return setUp(keep(sessionId, targetInfo, type, browserContextId, parent))
  }

  // Forgets a target and what it started, whose attachments end with its own.
  const forget = (attached: Attached): ReadonlyArray<Attached> => {
    byCdpSessionId.delete(attached.target.cdpSessionId)
    if (byTargetId.get(attached.target.targetId) === attached) byTargetId.delete(attached.target.targetId)
    attached.parent?.children.delete(attached)
    return [attached, ...[...attached.children].flatMap(forget)]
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
    // runs in a fiber of its own, so that no target waits for another's, and
    // is never cut short, so that no target is left held.
    Stream.runForEach((event) =>
      FiberSet.run(
        fibers,
        Effect.uninterruptible(
          event.method === "Target.attachedToTarget"
            ? onAttached(event)
            : event.method === "Target.detachedFromTarget"
            ? onDetached(event.params.sessionId)
            : onChanged(event.params.targetInfo)
        )
      )
    ),
    Effect.forkScoped
  )

  // Before the events stop: turning auto-attach off ends the attachments it
  // made and lets every target the browser held for them run.
  yield* Effect.addFinalizer(() =>
    starting.withPermits(1)(Effect.suspend(() =>
      // Each one alone, since turning off what is not on succeeds.
      started
        ? Effect.andThen(
          // The browser refuses to turn its own auto-attach off without `flatten`.
          Effect.ignore(
            connection.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
          ),
          Effect.ignore(connection.send("Target.setDiscoverTargets", { discover: false }))
        )
        : Effect.void
    ))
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
    yield* turnOn
    const id = browserContext.id
    // A follower of its own, even when given the same object twice, so that each scope removes its own.
    const own: Follower = { ...follower }
    yield* Effect.acquireRelease(
      Effect.sync(() => followers.set(id, (followers.get(id) ?? new Set()).add(own))),
      () =>
        Effect.sync(() => {
          const remaining = followers.get(id)
          remaining?.delete(own)
          if (remaining?.size === 0) followers.delete(id)
        })
    )
    const followed: Followed = {
      targets: Effect.sync(() =>
        [...byCdpSessionId.values()]
          .filter((attached) => attached.browserContextId === id && Deferred.isDoneUnsafe(attached.ready))
          .map((attached) => attached.target)
      )
    }
    return followed
  })

  const targets: Targets = { follow }
  return targets
})
