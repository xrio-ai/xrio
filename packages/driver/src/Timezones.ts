// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FiberSet, type Scope, Semaphore, Stream } from "effect"
import type { BrowserContext } from "./BrowserContext.ts"
import type { CdpSessionId, Channel, ChannelEventMessage, Connection } from "./Connection.ts"
import type { CdpError } from "./Errors.ts"
import type { Browser, Target } from "./generated/protocol.ts"

/**
 * Gives BrowserContexts a timezone through DevTools, for a browser that sets
 * none for a whole BrowserContext: any Chrome, and Xrio Browser for a
 * BrowserContext without a Session's settings.
 *
 * DevTools sets a timezone in one renderer process at a time, through a
 * target in it. A timezone set on a page alone reaches whatever runs in the
 * page's process, but not the page's frames from other sites or its pop-ups
 * of other sites, which run in processes of their own: a script that compares
 * them sees two timezones. So every page and every frame from another site of
 * such a BrowserContext is followed, and the browser holds each one until it
 * has the timezone, before any of its scripts run.
 *
 * Workers are not followed. A dedicated worker runs in its creator's process,
 * and ends with it. A shared worker runs in its creator's process too, but
 * can outlive its creator while another page connects to it. A service worker
 * runs in some process of its site: its page's in the runs measured. A shared
 * or service worker has the timezone while a page or frame given it remains in
 * its process, and reads the machine's in a process that none holds any longer,
 * until one is set up there again. A service worker that DevTools stays
 * attached to is never stopped for being idle, which a page can notice, so
 * following one would cost more than it gives.
 *
 * In each process, the first target given the timezone holds it for all the
 * others. When that target closes, or its frame moves to another process, the
 * process goes back to the machine's timezone, so the timezone is given again
 * to the BrowserContext's pages and frames whenever one of them closes or
 * changes its URL. A script in another frame of that process may read the
 * machine's timezone in between, and one that moves without changing its URL,
 * as a reload into a new process does, is not given it again.
 */
export interface Timezones {
  /**
   * Shows `timezone`, an IANA name such as `Europe/Berlin`, to the scripts
   * of every page and frame that `browserContext`, of this connection's
   * browser, starts from now until the scope closes, and to the workers that
   * run in their processes: give it before opening the BrowserContext's first
   * page. Pages that the site opens itself, such as pop-ups, get it too.
   *
   * The browser takes a name only as its ICU writes it and knows it, so it
   * refuses `europe/berlin` and `+01:00`, and may refuse a name newer than
   * its ICU. `refused` then runs, once, with the browser's reason, and the
   * BrowserContext keeps the browser's own timezone.
   *
   * From the first BrowserContext given a timezone on, the browser holds every
   * new page, of any BrowserContext, until this lets it run. Another
   * BrowserContext's page, and a given BrowserContext's dedicated worker, wait
   * for that one message; a page or frame of a given BrowserContext waits for
   * two round trips first, one giving it the timezone and one following its
   * own frames. Pages already open then stay attached to this, unheld and
   * unused, until they close or the scope of `make` does, since nothing tells
   * those attachments from a page's own, such as `Page.open`'s.
   */
  readonly give: (
    browserContext: BrowserContext,
    timezone: string,
    refused: (reason: string) => Effect.Effect<void>
  ) => Effect.Effect<void, CdpError, Scope.Scope>
}

/** A BrowserContext's timezone, and the BrowserContext's pages and frames given it, by their channels. */
interface GivenTimezone {
  readonly timezone: string
  readonly refused: (reason: string) => Effect.Effect<void>
  readonly targets: Set<CdpSessionId>
}

/** What the browser holds for this module: pages, pop-ups included. Frames come from their pages. */
const browserTargets: Target.TargetFilter = [{ type: "page" }, { exclude: true }]

/**
 * Everything a page or frame starts but its service workers: its frames from
 * other sites, and its dedicated workers, which its renderer holds whatever a
 * filter leaves out, so that one left out would never run.
 */
const childTargets: Target.TargetFilter = [{ type: "service_worker", exclude: true }, {}]

/** Discovery reports a page's or frame's navigations, after which a process it left may have lost its timezone. */
const navigatingTargets: Target.TargetFilter = [{ type: "page" }, { type: "iframe" }, { exclude: true }]

/** Whether a target is a page or a frame from another site, which may run in a process of its own. */
const isFrame = (type: string) => type === "page" || type === "iframe"

// JSON-RPC's code for invalid parameters: the browser's answer to a timezone its ICU does not know.
const invalidParams = -32602

// Lets a target that the browser holds run. It does not enable the Runtime
// domain, which nothing here does.
const resume = (child: Channel) => Effect.ignore(child.send("Runtime.runIfWaitingForDebugger"))

const followed = [
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.targetInfoChanged",
  "Target.targetDestroyed"
] as const

/**
 * Starts following the targets of the BrowserContexts given a timezone. It
 * sends nothing to the browser until the first is. It takes over the
 * browser's own target following on `connection`, so make one per connection,
 * and nothing else there should turn the browser's auto-attach or discovery
 * on or off: two would detach each other's sessions, and the timezone with
 * them. When the scope closes, it turns the browser's auto-attach and
 * discovery off, which lets every target the browser holds for it run and
 * ends its sessions. The pages and frames still open then go back to the
 * machine's timezone, so the scope should last as long as the BrowserContexts
 * given one.
 */
export const make = Effect.fn("Timezones.make")(function*(connection: Connection) {
  const byContext = new Map<Browser.BrowserContextID, GivenTimezone>()
  // The timezone given to each page and frame, by the target's channel.
  const timezoneOf = new Map<CdpSessionId, GivenTimezone>()
  // The URL each page and frame of a given BrowserContext was last at.
  const urls = new Map<Target.TargetID, string>()
  const fibers = yield* FiberSet.make()
  const starting = yield* Semaphore.make(1)
  // Whether the browser may be following for this module, from the first
  // command that turns it on, answered or not; and whether it is.
  let started = false
  let following = false

  const setTimezone = (cdpSessionId: CdpSessionId, timezone: string) =>
    connection.attached(cdpSessionId).send("Emulation.setTimezoneOverride", { timezoneId: timezone })

  // Lets a target run, and stops following it.
  const release = (parent: Channel, cdpSessionId: CdpSessionId) =>
    Effect.andThen(
      resume(connection.attached(cdpSessionId)),
      Effect.ignore(parent.send("Target.detachFromTarget", { sessionId: cdpSessionId }))
    )

  // Gives the timezone again to every page and frame given it: to any
  // process whose holder has gone, it is new.
  const giveAgain = (given: GivenTimezone) =>
    Effect.forEach(given.targets, (target) => Effect.ignore(setTimezone(target, given.timezone)), {
      concurrency: "unbounded",
      discard: true
    })

  /** Gives a page or frame that the browser holds its BrowserContext's timezone, follows its frames, and lets it run. */
  const setUp = Effect.fn("Timezones.setUp")(function*(
    id: Browser.BrowserContextID,
    given: GivenTimezone,
    parent: Channel,
    cdpSessionId: CdpSessionId
  ) {
    const set = yield* setTimezone(cdpSessionId, given.timezone).pipe(
      Effect.as(true),
      Effect.catchTag("CdpProtocolError", (error) =>
        error.code !== invalidParams || byContext.get(id) !== given
          ? Effect.succeed(false)
          : Effect.sync(() => byContext.delete(id)).pipe(
            Effect.andThen(given.refused(error.message)),
            Effect.as(false)
          )),
      // The target has gone, or the connection with it.
      Effect.orElseSucceed(() => false)
    )
    if (!set || byContext.get(id) !== given) {
      yield* release(parent, cdpSessionId)
      return
    }
    given.targets.add(cdpSessionId)
    timezoneOf.set(cdpSessionId, given)
    const child = connection.attached(cdpSessionId)
    yield* Effect.ignore(child.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: childTargets
    }))
    yield* resume(child)
  })

  const attached = (event: ChannelEventMessage<"Target.attachedToTarget">) =>
    Effect.suspend(() => {
      const { sessionId, targetInfo, waitingForDebugger } = event.params
      // At the browser's level, the browser holds only what it attached for
      // this module: a page attached otherwise, as `Page.open` does, is not
      // this module's to set up or detach.
      if (event.cdpSessionId === undefined && !waitingForDebugger) return Effect.void
      const parent = event.cdpSessionId === undefined ? connection : connection.attached(event.cdpSessionId)
      const id = targetInfo.browserContextId
      const given = id === undefined ? undefined : byContext.get(id)
      if (id === undefined || given === undefined || !isFrame(targetInfo.type)) return release(parent, sessionId)
      if (targetInfo.url !== "") urls.set(targetInfo.targetId, targetInfo.url)
      return setUp(id, given, parent, sessionId)
    })

  const detached = (cdpSessionId: CdpSessionId) =>
    Effect.suspend(() => {
      const given = timezoneOf.get(cdpSessionId)
      if (given === undefined) return Effect.void
      timezoneOf.delete(cdpSessionId)
      given.targets.delete(cdpSessionId)
      return giveAgain(given)
    })

  // A page or frame that navigates may leave its process, and the timezone
  // with it, if it held it there. A change of its title alone sends nothing.
  const changed = (targetInfo: Target.TargetInfo) =>
    Effect.suspend(() => {
      const given = targetInfo.browserContextId === undefined ? undefined : byContext.get(targetInfo.browserContextId)
      if (given === undefined || targetInfo.url === "") return Effect.void
      const before = urls.get(targetInfo.targetId)
      urls.set(targetInfo.targetId, targetInfo.url)
      return before === undefined || before === targetInfo.url ? Effect.void : giveAgain(given)
    })

  const events = yield* connection.listenEverywhere(followed)
  yield* events.pipe(
    // In the order they arrive, so that a target is known before it detaches;
    // each in a fiber of its own, so that no target waits for another's, and
    // never cut short, so that no target is left held.
    Stream.runForEach((event) =>
      FiberSet.run(
        fibers,
        Effect.uninterruptible(
          event.method === "Target.attachedToTarget"
            ? attached(event)
            : event.method === "Target.detachedFromTarget"
            ? detached(event.params.sessionId)
            : event.method === "Target.targetInfoChanged"
            ? changed(event.params.targetInfo)
            : Effect.sync(() => urls.delete(event.params.targetId))
        )
      )
    ),
    Effect.forkScoped
  )

  // Before the events stop: turning auto-attach off detaches the sessions it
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

  const follow = starting.withPermits(1)(Effect.suspend(() =>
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

  const give = Effect.fn("Timezones.give")(function*(
    browserContext: BrowserContext,
    timezone: string,
    refused: (reason: string) => Effect.Effect<void>
  ) {
    yield* follow
    const given: GivenTimezone = { timezone, refused, targets: new Set() }
    yield* Effect.acquireRelease(
      Effect.sync(() => byContext.set(browserContext.id, given)),
      () =>
        Effect.sync(() => {
          if (byContext.get(browserContext.id) === given) byContext.delete(browserContext.id)
          for (const target of given.targets) timezoneOf.delete(target)
          given.targets.clear()
        })
    )
  })

  const timezones: Timezones = { give }
  return timezones
})
