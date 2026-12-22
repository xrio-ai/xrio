// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpError, Page } from "@xrio-ai/driver"
import { Effect, Exit, Fiber, Option, Schedule, Schema, Scope, Semaphore } from "effect"
import type { CountryCode, SearchBackendName } from "xrio-contract"
import * as Monotonic from "./Monotonic.ts"
import type { Session, SessionUsage } from "./SessionPool.ts"
import * as UrlNaming from "./UrlNaming.ts"

/**
 * How many Searches one Session serves before it is renewed, so that no
 * Session ties more of them together, by its connections and the proxy exit
 * it holds, than one person's searches would be. A Session that goes Direct
 * leaves from this machine's own address, which stays the same as Sessions
 * are renewed.
 */
export const searchesPerSession = 30

/**
 * How long a Session is kept, from when the Search that made it took it,
 * before it is renewed: under the shortest time a proxy's sticky session was
 * seen to keep its exit, which bounds how long a Session goes on from the
 * Exit IP it checked and presents; nothing checks that exit again within it.
 * A Session that runs past it while a Search uses it is renewed once that
 * Search is done; one that reaches it while it waits for a Search is closed.
 */
export const keptForMs = 5 * 60_000

/**
 * How a held Session is readied for its next Search, and whether one may be
 * kept, apart from when, which the keeper decides (`make`), so that its
 * rules can be held to a stand-in.
 */
export interface Lender<S, E, C> {
  /**
   * Readies a Session the keeper held for another Search, its pages'
   * cookies, cache and storage cleared, in the scope it lives in, giving
   * `count` what it uses from now: the Session as the Search is to use it.
   */
  readonly refresh: (session: S, backend: SearchBackendName, count: C) => Effect.Effect<S, E, Scope.Scope>
  /**
   * Whether `session` may be kept across Searches. One that may not is lent
   * to the one Search that made it, and closed after it.
   */
  readonly keepable: (session: S) => boolean
  /**
   * Waits until `session`'s browser takes no new Sessions, as when it is
   * retired past its memory limit, after which the browser closes once its
   * open Sessions end: the keeper then keeps `session` no longer, so that it
   * holds no such browser open, and later Searches go to the browser that
   * replaced it.
   */
  readonly retired: (session: S) => Effect.Effect<void>
  /**
   * Whether `session`'s browser takes no new Sessions now, as `retired`
   * waits for: read where the keeper keeps or lends a Session, so that one
   * retired before the keeper's wait for it has run is not kept or lent.
   */
  readonly isRetired: (session: S) => Effect.Effect<boolean>
}

/** A Session a Search made, with the scope that closes it, which its maker hands to the keeper (`Taken.adopt`). */
export interface Made<S> {
  readonly session: S
  readonly scope: Scope.Closeable
}

/**
 * A backend's Session a Search took, until the scope it was taken in closes:
 * the one the keeper held (`held`), or else the one the Search makes and
 * hands over (`adopt`). Without `keep`, every Session the Search took or
 * made is closed then: nothing is given back unused.
 */
export interface Taken<S, E, C> {
  /**
   * The Session the keeper held, which `ready` readies for the Search
   * (`Lender.refresh`); a readying that fails closes it. None when the
   * keeper held none for the Search's country.
   */
  readonly held: Option.Option<{ readonly ready: (count: C) => Effect.Effect<S, E> }>
  /**
   * Takes the Session the Search made, with its scope, as the one it uses:
   * kept or closed as the Search gives it back, and closed at once when the
   * Search has already given its Session back.
   */
  readonly adopt: (made: Made<S>) => Effect.Effect<void>
  /**
   * Keeps the Session the Search used for its backend's next Search once the
   * scope it was taken in closes, unless it has served its Searches or its
   * time, or may not be kept (`Lender.keepable`): for a Search whose page in
   * it read clean.
   */
  readonly keep: Effect.Effect<void>
}

/** A Session the keeper holds, with the scope it lives in and what it is held to. */
interface Held<S> {
  readonly session: S
  readonly scope: Scope.Closeable
  readonly country: CountryCode | undefined
  /** When it is renewed (`keptForMs`). */
  readonly until: Monotonic.Moment
  /** The Searches that used it so far. */
  served: number
  /** Whether its browser takes no new Sessions (`Lender.retired`), after which it is not kept. */
  browserRetired: boolean
}

/** One Search's taking of its backend's Session, from `take` until the keeper has done with it. */
interface Lending<S> {
  readonly backend: SearchBackendName
  readonly country: CountryCode | undefined
  /** When the Search took it, from which a Session it makes is held to its time. */
  readonly takenAt: Monotonic.Moment
  /** The Session the keeper held and lends, or none. */
  readonly from: Held<S> | undefined
  /** Whether the held Session was readied for the Search. */
  readied: boolean
  /** The Session the Search made and handed over, if it did. */
  made: Held<S> | undefined
  /** Whether the Search has given its Session back. */
  returned: boolean
}

/**
 * What a backend's place holds: nothing, a Session waiting for a Search, or
 * the one lent to a Search, which no other Search waits for.
 */
type Place<S> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Ready"; readonly held: Held<S> }
  | { readonly _tag: "Lent" }

const empty = { _tag: "Empty" } as const
const lentOut = { _tag: "Lent" } as const

/**
 * The keeper of Search's Sessions: for each Search Backend, at most one
 * Session, which a Search makes as it makes a Fresh Session, when the
 * keeper holds none, and hands to the keeper, which keeps it for the
 * backend's next Searches (`take`). A Search never waits for it: one that
 * finds it lent to another Search takes none. The keeper makes nothing and
 * runs nothing of its own but, for each Session a Search handed it, the
 * timer that closes it once its time ends while it waits, and the wait for
 * its browser's retirement (`Lender.retired`). Before each Search after the
 * one that made it, the Session's pages' cookies, cache and storage are
 * cleared, so that what
 * carries from one Search to the next is its connections, and the browser's
 * own records of a host's transport security (HSTS), which no clearing of a
 * Session's pages removes. It is closed after a Search that does not keep
 * it, as one whose page was refused or degraded, after `searchesPerSession`
 * Searches, once `keptForMs` has passed, and once its browser takes no new
 * Sessions (`Lender.retired`), at once while it waits and as it is given
 * back while a Search uses it; the next Search then makes another. As the keeper's scope closes, it closes the Sessions it holds and
 * waits for the closes already started; a Session lent to a Search then is
 * closed as that Search gives it back.
 */
export const make = Effect.fn("SearchSessions.make")(function*<S, E, C>(lender: Lender<S, E, C>) {
  const lock = yield* Semaphore.make(1)
  const places = new Map<SearchBackendName, Place<S>>()
  const placeOf = (backend: SearchBackendName): Place<S> => places.get(backend) ?? empty
  const locked = lock.withPermits(1)
  // Whether the keeper has begun to stop, after which it keeps nothing and
  // every close is waited for where it is asked.
  let shut = false
  // The closes started before then and still running, which the keeper's
  // stop waits for. They run outside its scope: a fiber forked into a scope
  // that has begun closing never runs, and the Engine's stop can close that
  // scope before the keeper's own finalizer runs, while other finalizers of
  // the same scope still wait.
  const closing = new Set<Fiber.Fiber<void>>()

  // Started without waiting while the keeper runs, since closing a Session
  // waits on the browser, which a Search's answer never does; once it has
  // begun to stop, waited for. A close is not interrupted. Its Session's
  // scope closes untraced, as a Fetch told that its URL is the caller's text
  // closes its own Session untraced, so that nothing of a Session's life is
  // in a trace but the keeper's own steps. Closing one twice closes it once.
  const close = Effect.fn("SearchSessions.close")(function*(held: Held<S>) {
    const closed = Scope.close(held.scope, Exit.void).pipe(Effect.withTracerEnabled(false))
    if (shut) {
      yield* closed
      return
    }
    const fiber = yield* Effect.forkDetach(closed, { uninterruptible: true })
    closing.add(fiber)
    fiber.addObserver(() => closing.delete(fiber))
  })

  // As the keeper's scope closes: from then on every close is waited for,
  // the Sessions it holds are closed, and the closes already started are
  // waited for. A Session lent to a Search then is closed as that Search
  // gives it back, a Session a Search made living in a scope of the Search's
  // Fetch's own until then.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      shut = true
      yield* locked(Effect.gen(function*() {
        for (const [backend, place] of places) {
          if (place._tag === "Ready") {
            places.set(backend, empty)
            yield* close(place.held)
          }
        }
      }))
      yield* Fiber.awaitAll(closing)
    })
  )

  // Whether `held`'s time has ended (`keptForMs`).
  const ended = (held: Held<S>) => Effect.map(Monotonic.now, (now) => now >= held.until)

  // A Session whose time ended while it waited for a Search is closed.
  const expire = Effect.fn("SearchSessions.expire")(function*(backend: SearchBackendName, held: Held<S>) {
    yield* locked(Effect.gen(function*() {
      const place = placeOf(backend)
      if (place._tag !== "Ready" || place.held !== held) return
      places.set(backend, empty)
      yield* Effect.logDebug("A Search's Session reached its time while it waited, so it is closed").pipe(
        Effect.annotateLogs({ backend })
      )
      yield* close(held)
    }))
  })

  // A Session whose browser takes no new Sessions is kept no longer: closed
  // at once while it waits, and as it is given back while a Search uses it.
  const retire = Effect.fn("SearchSessions.retire")(function*(backend: SearchBackendName, held: Held<S>) {
    yield* locked(Effect.gen(function*() {
      held.browserRetired = true
      const place = placeOf(backend)
      if (place._tag !== "Ready" || place.held !== held) return
      places.set(backend, empty)
      yield* Effect.logDebug("A Search's Session's browser was retired while the Session waited, so it is closed").pipe(
        Effect.annotateLogs({ backend })
      )
      yield* close(held)
    }))
  })

  // Readies the held Session for `lending`'s Search, in the Search's own
  // fiber; one whose readying fails or is stopped is closed.
  const ready = (lending: Lending<S>, from: Held<S>) =>
    Effect.fn("SearchSessions.ready")(function*(count: C) {
      return yield* lender.refresh(from.session, lending.backend, count).pipe(
        Scope.provide(from.scope),
        Effect.tap(() =>
          Effect.sync(() => {
            lending.readied = true
          })
        ),
        Effect.onError(() => locked(Effect.suspend(() => close(from))))
      )
    })

  // Takes the Session `lending`'s Search made, held to its time from when the
  // Search took it, with the timer that closes it once that ends while it
  // waits, and the wait for its browser's retirement; closed at once when the Search has already given its Session
  // back, as after a Fetch stopped at its own time hands it over late.
  const adopt = (lending: Lending<S>) =>
    Effect.fn("SearchSessions.adopt")(function*(made: Made<S>) {
      yield* locked(Effect.gen(function*() {
        const held: Held<S> = {
          session: made.session,
          scope: made.scope,
          country: lending.country,
          until: Monotonic.after(lending.takenAt, keptForMs),
          served: 0,
          browserRetired: false
        }
        if (lending.returned || lending.made !== undefined || shut) {
          yield* close(held)
          return
        }
        lending.made = held
        yield* Effect.forkIn(
          Effect.andThen(Effect.sleep(Math.max(0, held.until - (yield* Monotonic.now))), expire(lending.backend, held)),
          held.scope
        )
        yield* Effect.forkIn(Effect.andThen(lender.retired(held.session), retire(lending.backend, held)), held.scope)
      }))
    })

  // After a Search that took `lending`'s Session: the Session it used, the
  // one it made or else the held one once readied, kept within its Searches
  // and its time when the Search kept it and it may be kept, and closed
  // otherwise. A held Session the Search did not use, readied or not, is
  // closed: nothing is given back unused. Its place is then free, or holds
  // the Session kept.
  const giveBack = Effect.fn("SearchSessions.giveBack")(function*(lending: Lending<S>, kept: boolean) {
    yield* locked(Effect.gen(function*() {
      const backend = lending.backend
      lending.returned = true
      places.set(backend, empty)
      const from = lending.from
      const used = lending.made ?? (from !== undefined && lending.readied ? from : undefined)
      if (from !== undefined && used !== from) yield* close(from)
      if (used === undefined) return
      const timeEnded = shut || (yield* ended(used))
      used.served++
      const keepable = lender.keepable(used.session)
      // Read here too, as the wait for its browser's retirement may not have run yet.
      if (yield* lender.isRetired(used.session)) used.browserRetired = true
      if (kept && keepable && used.served < searchesPerSession && !timeEnded && !used.browserRetired) {
        places.set(backend, { _tag: "Ready", held: used })
        return
      }
      yield* Effect.logDebug("A Search's Session is renewed").pipe(
        Effect.annotateLogs({
          backend,
          reason: !kept
            ? "not kept"
            : !keepable
            ? "not keepable"
            : used.browserRetired
            ? "browser retired"
            : used.served >= searchesPerSession
            ? "searches"
            : "time"
        })
      )
      yield* close(used)
    }))
  })

  /**
   * Takes `backend`'s Session for a Search that leaves from `country`, at
   * once: the one the keeper holds, when it leaves from there and its time
   * has not ended, or else a place for the Session the Search makes, any
   * other closed; or none, when the backend's Session is lent to another
   * Search, which the Search does not wait for. What the Search took is
   * given back as the scope it was taken in closes, however the Search
   * ends.
   */
  const take = Effect.fn("SearchSessions.take")(
    function*(backend: SearchBackendName, country: CountryCode | undefined) {
      // Taken and its giving back registered in one step, which no
      // interruption splits.
      return yield* Effect.uninterruptible(Effect.gen(function*() {
        const takenAt = yield* Monotonic.now
        const lending = yield* locked(Effect.gen(function*() {
          const place = placeOf(backend)
          if (place._tag === "Lent") return undefined
          let from: Held<S> | undefined
          if (place._tag === "Ready") {
            // Its browser read here too, as the wait for its retirement may not have run yet.
            const lendable = place.held.country === country && !(yield* ended(place.held))
              && !(yield* lender.isRetired(place.held.session))
            if (lendable) from = place.held
            else yield* close(place.held)
          }
          places.set(backend, lentOut)
          const taking: Lending<S> = {
            backend,
            country,
            takenAt,
            from,
            readied: false,
            made: undefined,
            returned: false
          }
          return taking
        }))
        if (lending === undefined) return Option.none<Taken<S, E, C>>()
        let kept = false
        yield* Effect.addFinalizer(() => giveBack(lending, kept))
        const from = lending.from
        const taken: Taken<S, E, C> = {
          held: from === undefined ? Option.none() : Option.some({ ready: ready(lending, from) }),
          adopt: adopt(lending),
          keep: Effect.sync(() => {
            kept = true
          })
        }
        return Option.some(taken)
      }))
    }
  )

  return { take }
})

/**
 * A kept Session that still holds the page of an earlier Search, whose close
 * the browser refused: it is not lent again.
 */
export class PageLeftOpen extends Schema.TaggedError<PageLeftOpen>()("PageLeftOpen", {
  message: Schema.String
}) {}

/** How a pooled Session's use is counted: as a Fresh Session's preparation counts it (`FreshOptions.countUsage`). */
type CountUsage = (usage: SessionUsage) => Effect.Effect<void>

/** How often a page the browser answered it would close is read again, until it has gone. */
const goneCheckMs = 10

/**
 * Whether the browser still has the page `targetId` names, as its own list of
 * its pages says.
 */
const browserHas = Effect.fn("SearchSessions.browserHas")(function*(session: Session, targetId: string) {
  const { targetInfos } = yield* session.browserContext.connection.send("Target.getTargets", {
    filter: [{ type: "page" }]
  })
  return targetInfos.some((target) => target.targetId === targetId)
})

/**
 * Sessions of the Session Pool, made as Fresh Sessions by a Search's Fetch
 * and held by the keeper: each readied for its next Search with a new page
 * in which its cookies, its cache and the storage of its backend's results
 * page's origin (`originOf`) are cleared first, which that Search's Fetch
 * opens as its page. A results page held as `http` Mode holds it runs
 * nothing, so what it can leave is its responses' cookies, their place in
 * the cache, and the transport security a host's response asks the browser
 * to keep, which no clearing removes. A Session readied is counted from
 * when its readying begins, so that each byte and millisecond it spends for
 * Searches is counted once, and its time waiting between them in none; the
 * Search that made it counted all of it before, as a Fresh Session's.
 *
 * A Session is readied as a Fetch told that its URL is the caller's text is
 * run (`FetchOptions.urlHoldsCallerText`): in a span of its own, which names
 * nothing of it, with none of its steps traced, and under a naming that
 * names its backend's results page's origin alone, so that nothing of it
 * names what a site chose.
 */
export const poolLender = (originOf: (backend: SearchBackendName) => string) => {
  // As a Fetch of the caller's text runs, for `backend`'s results page.
  const asCallerText = (backend: SearchBackendName) => <A, E2, R>(effect: Effect.Effect<A, E2, R>) =>
    effect.pipe(
      Effect.withTracerEnabled(false),
      Effect.provideService(UrlNaming.Current, UrlNaming.callerText(originOf(backend)))
    )
  const refresh = Effect.fn("SearchSessions.refresh")(
    function*(session: Session, backend: SearchBackendName, countUsage: CountUsage) {
      // Counted from here, so that the wait below for an earlier page to go
      // is counted too.
      const transferredFrom = yield* session.transferred
      const browserMsFrom = yield* session.browserMs
      yield* countUsage({
        transferred: Effect.map(session.transferred, (now) => now - transferredFrom),
        browserMs: Effect.map(session.browserMs, (now) => now - browserMsFrom)
      })
      // A page's close is asked of the browser without waiting for its
      // answer, so an earlier Search's page may still be open, as when that
      // close is still under way, or the browser refused it. Each is asked
      // to close again. The browser answers before the page has gone, its
      // unload and its detachment still to come, so the page is waited for
      // until it has, as the driver's own close of a page waits, within the
      // time the Search's Fetch gives the readying, after which the Session
      // is closed. A close the browser answers it does not carry out is
      // settled by what the browser lists after it, not by what its answer
      // says, since Chromium gives a page it no longer has and a page it will
      // not close the same code: a page no longer listed has gone, so it
      // counts as closed, though the Session's targets may still hold it until
      // the driver has read its detachment. One still listed keeps the
      // Session from being lent again: the Search takes a Fresh Session, and
      // this one is closed, its pages with it. A close that fails otherwise,
      // unanswered or with the connection gone, fails the readying as it is.
      const pages = (yield* session.targets).filter((target) => target.type === "page")
      for (const { targetId } of pages) {
        const open = Effect.map(session.targets, (targets) => targets.some((target) => target.targetId === targetId))
        const refused = yield* session.browserContext.connection.send("Target.closeTarget", { targetId }).pipe(
          Effect.as(false),
          Effect.catchTag("CdpProtocolError", () => Effect.succeed(true))
        )
        if (refused) {
          if (yield* browserHas(session, targetId)) {
            return yield* new PageLeftOpen({
              message: "The browser did not close a page of the kept Session's last Search, so it is not lent again"
            })
          }
          continue
        }
        yield* Effect.repeat(open, { while: (isOpen) => isOpen, schedule: Schedule.spaced(goneCheckMs) })
      }
      // The page, cleared, in a scope of its own, which the Fetch's page's
      // scope closes once it takes it as its page.
      const pageScope = yield* Scope.fork(yield* Scope.Scope)
      const page: Page.Page = yield* session.openPage.pipe(
        Scope.provide(pageScope),
        Effect.onError(() => Scope.close(pageScope, Exit.void))
      )
      yield* Effect.gen(function*() {
        yield* page.send("Network.clearBrowserCookies")
        yield* page.send("Network.clearBrowserCache")
        yield* page.send("Storage.clearDataForOrigin", { origin: originOf(backend), storageTypes: "all" })
      }).pipe(Effect.onError(() => Scope.close(pageScope, Exit.void)))
      let opened = false
      const readied: Session = {
        ...session,
        openPage: Effect.gen(function*() {
          if (opened) return yield* session.openPage
          opened = true
          yield* Effect.addFinalizer(() => Scope.close(pageScope, Exit.void))
          return page
        })
      }
      return readied
    },
    (effect, _session, backend) => asCallerText(backend)(effect)
  )
  const lender: Lender<Session, CdpError | PageLeftOpen, CountUsage> = {
    refresh,
    // Only a Session of Xrio Browser's: another browser, as stock Chrome,
    // loads the subresources a held page's Early Hints name, whose responses
    // could leave state a later Search would carry. Read of each Session,
    // since the pool may start another browser than its first.
    keepable: (session) => session.xrioBrowser,
    retired: (session) => session.browserRetired,
    isRetired: (session) => session.browserIsRetired
  }
  return lender
}
