// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpError, Page } from "@xrio-dev/driver"
import { Effect, Exit, Fiber, Latch, Option, Scope, Semaphore } from "effect"
import type { CountryCode, SearchBackendName } from "xrio-contract"
import type { LentSession } from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import type { Session, SessionPool, SessionUsage } from "./SessionPool.ts"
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
 * How long a Session is kept, from when it began preparing, before it is
 * renewed: under the shortest time a proxy's sticky session was seen to keep
 * its exit, which bounds how long a Session goes on from the Exit IP it
 * checked and presents; nothing checks that exit again within it. A Session
 * that runs past it while a Search uses it is renewed once that Search is
 * done. One that reaches it while it waits for a Search is closed; so is one
 * that reaches it while it is prepared, or readied for the next Search, its
 * preparation stopped, however it stalls. Nothing is prepared in its place
 * until the next Search asks.
 */
export const keptForMs = 5 * 60_000

/**
 * How Sessions are made and readied, apart from when, which the keeper
 * decides (`make`), so that its rules can be held to a stand-in.
 */
export interface Lender<S, E> {
  /**
   * Prepares a Session for `backend` that leaves from `country`, or from
   * where Sessions leave by default, in the scope it lives in.
   */
  readonly prepare: (country: CountryCode | undefined, backend: SearchBackendName) => Effect.Effect<S, E, Scope.Scope>
  /**
   * Readies a Session a Search has used for the next one, its pages' cookies,
   * cache and storage cleared, in the scope it lives in.
   */
  readonly refresh: (session: S, backend: SearchBackendName) => Effect.Effect<void, E, Scope.Scope>
  /**
   * Whether `session` may be kept across Searches. One that may not is lent
   * to the one Search that takes it, and renewed after it.
   */
  readonly keepable: (session: S) => boolean
}

/**
 * A Session a Search took, until the scope it was taken in closes. Without
 * `keep` or `unused`, the Session is closed then, and its backend's next is
 * prepared at once; with either, the last of them called says what is done
 * with it.
 */
export interface Taken<S> {
  readonly session: S
  /**
   * Whether no Search used it before, so that what preparing it used counts
   * as this one's: a Search that gave it back `unused` leaves it so.
   */
  readonly first: boolean
  /**
   * Keeps it for its backend's next Search once the scope it was taken in
   * closes, its pages' state cleared (`Lender.refresh`), unless it has
   * served its Searches or its time, or may not be kept
   * (`Lender.keepable`): for a Search whose page in it read clean.
   */
  readonly keep: Effect.Effect<void>
  /**
   * Gives it back as it was taken once the scope it was taken in closes, for
   * a Search that never used it, as one whose page its Site's limits held:
   * not readied, and not counted among the Searches it serves, so that it
   * waits for its backend's next Search as if this one never took it. One
   * whose time ended meanwhile is closed, and nothing is prepared in its
   * place.
   */
  readonly unused: Effect.Effect<void>
}

/** What a Search does with the Session it took, once done with it (`Taken`). */
type Return = "renewed" | "kept" | "unused"

/** A Session the keeper holds, with the scope it lives in and what it is held to. */
interface Held<S> {
  readonly session: S
  readonly scope: Scope.Closeable
  readonly country: CountryCode | undefined
  /** When it is renewed, from when it began preparing (`keptForMs`). */
  readonly until: Monotonic.Moment
  /** The Searches that used it so far. */
  served: number
}

/**
 * A Session being prepared, or readied after a Search, in a fiber of the
 * keeper's, which leaves it in its backend's place once done. Its Session's
 * time's end stops it, should it not be done by then (`stop`).
 */
interface Preparation<S, E> {
  readonly country: CountryCode | undefined
  readonly fiber: Fiber.Fiber<Held<S>, E>
  /** Sleeps until its Session's time ends, then stops it, unless it is done by then, which ends this first. */
  readonly timer: Fiber.Fiber<void>
  done: boolean
  /** Whether its Session's time ended before it was done, which stopped it (`stop`). */
  expired: boolean
}

/**
 * What a backend's place holds: nothing, a Session being made ready, one
 * ready, or the one lent to a Search, which no other Search waits for.
 */
type Place<S, E> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Preparing"; readonly preparation: Preparation<S, E> }
  | { readonly _tag: "Ready"; readonly held: Held<S> }
  | { readonly _tag: "Lent" }

const empty = { _tag: "Empty" } as const
const lentOut = { _tag: "Lent" } as const

/**
 * The keeper of Search's Sessions: for each Search Backend, at most one
 * Session, prepared ahead, which a Search takes when it is ready (`take`). A
 * Search never waits for it: one that finds it lent to another Search, or
 * still being prepared, takes none, and its page goes in a Fresh Session, as
 * without a keeper. A Session a Search used goes back to wait for the next
 * once its pages' cookies, cache and storage are cleared. What carries from
 * one Search to the next is then its connections, and the browser's own
 * records of a host's transport security (HSTS), which no clearing of a
 * Session's pages removes. It is renewed, closed and a new one prepared in
 * its place, after a Search that does not keep it, as one whose page was
 * refused or degraded, after `searchesPerSession` Searches, and once
 * `keptForMs` has passed. Every Session lives in the scope the keeper is
 * made in, which closes them all.
 */
export const make = Effect.fn("SearchSessions.make")(function*<S, E>(lender: Lender<S, E>) {
  const scope = yield* Effect.scope
  const lock = yield* Semaphore.make(1)
  const places = new Map<SearchBackendName, Place<S, E>>()
  const placeOf = (backend: SearchBackendName): Place<S, E> => places.get(backend) ?? empty
  const locked = lock.withPermits(1)

  // Closed in the keeper's scope, without waiting: closing a Session waits
  // on the browser, which a Search's answer never does. Not traced, as a
  // Fetch told that its URL is the caller's text closes its own Session
  // untraced, so that nothing of a Session's life is in a trace but the
  // keeper's own steps.
  const close = (held: Held<S>) =>
    Effect.asVoid(Effect.forkIn(Scope.close(held.scope, Exit.void).pipe(Effect.withTracerEnabled(false)), scope))

  // Whether `held`'s time has ended (`keptForMs`).
  const ended = (held: Held<S>) => Effect.map(Monotonic.now, (now) => now >= held.until)

  // Once a preparation is done, its timer stopped first, outside the lock,
  // which a timer that has fired may be waiting for: its Session waits in its
  // backend's place, if that place still holds the preparation and the
  // Session's time has not ended, and is closed if not, as when its time's
  // end stopped it.
  const settle = Effect.fn("SearchSessions.settle")(
    function*(backend: SearchBackendName, preparation: Preparation<S, E>, exit: Exit.Exit<Held<S>, E>) {
      yield* Fiber.interrupt(preparation.timer)
      yield* locked(Effect.gen(function*() {
        preparation.done = true
        const place = placeOf(backend)
        const holds = place._tag === "Preparing" && place.preparation === preparation
        if (holds) places.set(backend, empty)
        if (Exit.isFailure(exit)) {
          if (!preparation.expired) {
            yield* Effect.logDebug("A Search's Session could not be prepared ahead").pipe(
              Effect.annotateLogs({ backend, cause: exit.cause })
            )
          }
          return
        }
        if (holds && !(yield* ended(exit.value))) places.set(backend, { _tag: "Ready", held: exit.value })
        else yield* close(exit.value)
      }))
    }
  )

  // A Session whose time ended while it waited for a Search is closed, and
  // nothing is prepared in its place until a Search asks.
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

  // A preparation, or a readying, that its Session's time's end finds not
  // done is stopped, however it stalls, and its Session closed. It leaves
  // its backend's place, and nothing is prepared in its place until a
  // Search asks.
  const stop = Effect.fn("SearchSessions.stop")(function*(backend: SearchBackendName, preparation: Preparation<S, E>) {
    // Not stopped part way by the settling that stops this timer.
    yield* locked(Effect.uninterruptible(Effect.gen(function*() {
      if (preparation.done) return
      preparation.expired = true
      const place = placeOf(backend)
      if (place._tag === "Preparing" && place.preparation === preparation) places.set(backend, empty)
      yield* Effect.logDebug("A Search's Session reached its time before it was ready, so it is closed").pipe(
        Effect.annotateLogs({ backend })
      )
      // Stopped in the keeper's scope, not waited for here: stopping it
      // closes what it made of its Session, which waits on the browser, and
      // settles it, which waits for this lock.
      yield* Effect.forkIn(Fiber.interrupt(preparation.fiber), scope)
    })))
  })

  // Starts making `from`, or a new Session when none is given, ready for
  // `backend`'s next Search, in a fiber of the keeper's, in `backend`'s
  // place, and its timer, which stops it at its Session's time's end. Called
  // with the lock held.
  const start = Effect.fn("SearchSessions.start")(
    function*(backend: SearchBackendName, country: CountryCode | undefined, from?: Held<S>) {
      const until = from?.until ?? Monotonic.after(yield* Monotonic.now, keptForMs)
      const making: Effect.Effect<Held<S>, E> = from === undefined
        ? Effect.flatMap(Scope.fork(scope), (own) =>
          Effect.gen(function*() {
            const session = yield* lender.prepare(country, backend).pipe(Scope.provide(own))
            const held: Held<S> = { session, scope: own, country, until, served: 0 }
            // Closed once its time ends while it waits for a Search.
            yield* Effect.forkIn(
              Effect.andThen(Effect.sleep(Math.max(0, until - (yield* Monotonic.now))), expire(backend, held)),
              own
            )
            return held
          }).pipe(
            // Its Session closed however its making ends short of it, a stop
            // that comes once it is prepared, before it is held, included.
            Effect.onError(() => Scope.close(own, Exit.void))
          ))
        : lender.refresh(from.session, backend).pipe(
          Scope.provide(from.scope),
          Effect.as(from),
          Effect.onError(() => Scope.close(from.scope, Exit.void))
        )
      // Both begin once the preparation is recorded, which settling and
      // stopping it read.
      const recorded = Latch.makeUnsafe(false)
      const cell: { preparation?: Preparation<S, E> } = {}
      const begun = <A, E2>(effect: (preparation: Preparation<S, E>) => Effect.Effect<A, E2>) =>
        Effect.andThen(
          recorded.await,
          Effect.suspend(() => cell.preparation === undefined ? Effect.never : effect(cell.preparation))
        )
      const fiber = yield* Effect.forkIn(
        begun((preparation) => Effect.onExit(making, (exit) => settle(backend, preparation, exit))),
        scope
      )
      const timer = yield* Effect.forkIn(
        begun((preparation) =>
          Monotonic.now.pipe(
            Effect.flatMap((now) => Effect.sleep(Math.max(0, until - now))),
            Effect.andThen(stop(backend, preparation))
          )
        ),
        scope
      )
      const preparation: Preparation<S, E> = { country, fiber, timer, done: false, expired: false }
      cell.preparation = preparation
      places.set(backend, { _tag: "Preparing", preparation })
      yield* Latch.open(recorded)
    }
  )

  // After a Search that took `held`: as it was, when the Search never used
  // it, while its time lasts; kept, readied for the next, when the Search
  // kept it within its Searches and its time, and it may be kept; otherwise
  // closed, and the next prepared at once. One whose time ended while it
  // was not used is closed, with nothing prepared in its place.
  const giveBack = Effect.fn("SearchSessions.giveBack")(
    function*(backend: SearchBackendName, held: Held<S>, returned: Return) {
      yield* locked(Effect.gen(function*() {
        // Lent until now, its place holds nothing else.
        places.set(backend, empty)
        const timeEnded = yield* ended(held)
        if (returned === "unused") {
          held.served--
          if (!timeEnded) places.set(backend, { _tag: "Ready", held })
          else yield* close(held)
          return
        }
        const kept = returned === "kept"
        const keepable = lender.keepable(held.session)
        if (kept && keepable && held.served < searchesPerSession && !timeEnded) {
          yield* start(backend, held.country, held)
          return
        }
        yield* Effect.logDebug("A Search's Session is renewed").pipe(
          Effect.annotateLogs({
            backend,
            reason: !kept
              ? "not kept"
              : !keepable
              ? "not keepable"
              : held.served >= searchesPerSession
              ? "searches"
              : "time"
          })
        )
        yield* close(held)
        yield* start(backend, held.country)
      }))
    }
  )

  /**
   * Takes `backend`'s Session for a Search that leaves from `country`, when
   * one is ready for it, and none otherwise, at once. With none, the Search
   * goes on without it: its backend's Session is lent to another Search, or
   * still being prepared, which goes on; or none was there, or one for
   * another country or past its time was, which is closed, and one is
   * prepared for this Search's country, for the next. A Session taken is
   * given back as the scope it was taken in closes, however the Search ends.
   */
  const take = Effect.fn("SearchSessions.take")(
    function*(backend: SearchBackendName, country: CountryCode | undefined) {
      // Taken and its giving back registered in one step, which no
      // interruption splits.
      return yield* Effect.uninterruptible(Effect.gen(function*() {
        const held = yield* locked(Effect.gen(function*() {
          const place = placeOf(backend)
          if (place._tag === "Lent") return undefined
          if (place._tag === "Preparing") {
            if (place.preparation.country === country) return undefined
            places.set(backend, empty)
            yield* Effect.forkIn(Fiber.interrupt(place.preparation.fiber), scope)
          }
          if (place._tag === "Ready") {
            if (place.held.country === country && !(yield* ended(place.held))) {
              places.set(backend, lentOut)
              return place.held
            }
            places.set(backend, empty)
            yield* close(place.held)
          }
          yield* start(backend, country)
          return undefined
        }))
        if (held === undefined) return Option.none<Taken<S>>()
        held.served++
        let returned: Return = "renewed"
        yield* Effect.addFinalizer(() => giveBack(backend, held, returned))
        const taken: Taken<S> = {
          session: held.session,
          first: held.served === 1,
          keep: Effect.sync(() => {
            returned = "kept"
          }),
          unused: Effect.sync(() => {
            returned = "unused"
          })
        }
        return Option.some(taken)
      }))
    }
  )

  return { take }
})

/** Takes a backend's Session, as the keeper's `take` does. */
export type Take<S> = (
  backend: SearchBackendName,
  country: CountryCode | undefined
) => Effect.Effect<Option.Option<Taken<S>>, never, Scope.Scope>

/** A page opened ahead in a Session, with the scope that closes it. */
interface PageAhead {
  readonly page: Page.Page
  readonly scope: Scope.Closeable
}

/** A Session of the Session Pool as the keeper holds it: its page opened ahead, and what preparing it used. */
export interface PooledSession {
  /** The Session, whose first page opened is the one opened ahead, cleared, when there is one. */
  readonly session: Session
  /** What it had used once ready, which its first Search's cost counts. */
  readonly prepared: { readonly transferred: number; readonly browserMs: number }
}

/** The errors of preparing a pooled Session. */
type PoolError = Effect.Error<ReturnType<SessionPool["Service"]["fresh"]>> | CdpError

/**
 * Sessions of `pool`, each with a page opened ahead: a Fresh Session's own,
 * and for a kept one, a new page in which its cookies, its cache and the
 * storage of its backend's results page's origin (`originOf`) are cleared
 * first. A results
 * page held as `http` Mode holds it runs nothing, so what it can leave is
 * its responses' cookies and their place in the cache. The page opened
 * ahead goes to the Session's next `openPage`, whose scope then closes it.
 *
 * A Session is prepared and readied as a Fetch told that its URL is the
 * caller's text is run (`FetchOptions.urlHoldsCallerText`): not traced, and
 * under a naming that names its backend's results page's origin alone, which
 * its route keeps for its whole life, so that what its connections log of a
 * later page, as a host a redirect wrote the query into, names nothing a
 * site chose.
 */
export const poolLender = (
  pool: Pick<SessionPool["Service"], "fresh">,
  originOf: (backend: SearchBackendName) => string
) => {
  const holders = new WeakMap<Session, { ahead: PageAhead | undefined }>()
  // As a Fetch of the caller's text runs, for `backend`'s results page.
  const asCallerText = (backend: SearchBackendName) => <A, E2, R>(effect: Effect.Effect<A, E2, R>) =>
    effect.pipe(
      Effect.withTracerEnabled(false),
      Effect.provideService(UrlNaming.Current, UrlNaming.callerText(originOf(backend)))
    )
  const openAhead = Effect.fn("SearchSessions.openAhead")(function*(session: Session, clearing?: SearchBackendName) {
    const holder = holders.get(session)
    if (holder === undefined) return
    if (holder.ahead !== undefined) yield* Scope.close(holder.ahead.scope, Exit.void)
    holder.ahead = undefined
    const scope = yield* Scope.fork(yield* Scope.Scope)
    const page = yield* session.openPage.pipe(Scope.provide(scope), Effect.onError(() => Scope.close(scope, Exit.void)))
    if (clearing !== undefined) {
      yield* page.send("Network.clearBrowserCookies")
      yield* page.send("Network.clearBrowserCache")
      yield* page.send("Storage.clearDataForOrigin", { origin: originOf(clearing), storageTypes: "all" })
    }
    holder.ahead = { page, scope }
  })
  const lender: Lender<PooledSession, PoolError> = {
    prepare: (country, backend) =>
      Effect.gen(function*() {
        const fresh = yield* pool.fresh(country === undefined ? {} : { country })
        const holder: { ahead: PageAhead | undefined } = { ahead: undefined }
        const session: Session = {
          ...fresh,
          openPage: Effect.gen(function*() {
            const ahead = holder.ahead
            if (ahead === undefined) return yield* fresh.openPage
            holder.ahead = undefined
            yield* Effect.addFinalizer(() => Scope.close(ahead.scope, Exit.void))
            return ahead.page
          })
        }
        holders.set(session, holder)
        yield* openAhead(session)
        return { session, prepared: { transferred: yield* fresh.transferred, browserMs: yield* fresh.browserMs } }
      }).pipe(asCallerText(backend)),
    refresh: ({ session }, backend) => openAhead(session, backend).pipe(asCallerText(backend)),
    // Only a Session of Xrio Browser's: another browser, as stock Chrome,
    // loads the subresources a held page's Early Hints name, whose responses
    // could leave state a later Search would carry. Read of each Session,
    // since the pool may start another browser than its first.
    keepable: ({ session }) => session.xrioBrowser
  }
  return lender
}

/**
 * `taken`, lent to a Fetch (`LentSessionOptions`): what it used from now,
 * and, on its first Search, what preparing it used too, so that each byte
 * and millisecond it spends for Searches is counted once, but its time
 * waiting between them, which no Search spends.
 */
export const lent = Effect.fn("SearchSessions.lent")(function*({ first, session }: Taken<PooledSession>) {
  const transferredFrom = yield* session.session.transferred
  const browserMsFrom = yield* session.session.browserMs
  const before = first ? session.prepared : { transferred: 0, browserMs: 0 }
  const usage: SessionUsage = {
    transferred: Effect.map(session.session.transferred, (now) => now - transferredFrom + before.transferred),
    browserMs: Effect.map(session.session.browserMs, (now) => now - browserMsFrom + before.browserMs)
  }
  const lentSession: LentSession = { session: session.session, usage }
  return lentSession
})
