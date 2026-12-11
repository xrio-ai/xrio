// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpError, Page } from "@xrio-dev/driver"
import { Duration, Effect, Exit, Fiber, Latch, Option, Schema, Scope, Semaphore } from "effect"
import type { CountryCode, SearchBackendName } from "xrio-contract"
import type { LentSession } from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import type { Session, SessionPool, SessionUsage } from "./SessionPool.ts"

/**
 * How many Searches one Session serves before it is renewed, so that no
 * Exit IP carries more of them, tied together by its address, than one
 * person's searches would be.
 */
export const searchesPerSession = 30

/**
 * How long a Session is kept, from when it began preparing, before it is
 * renewed: under the shortest time a proxy's sticky session was seen to keep
 * its exit, so that a Session never goes on from another Exit IP than the
 * one it checked and presents. A Session that runs past it while a Search
 * uses it is renewed once that Search is done; one that reaches it while
 * idle is closed, and nothing is prepared until the next Search asks.
 */
export const keptForMs = 5 * 60_000

/** A backend's Session could not be had in the time its Search gave it. */
export class SearchSessionUnavailable extends Schema.TaggedError<SearchSessionUnavailable>()(
  "SearchSessionUnavailable",
  { reason: Schema.String }
) {}

/**
 * How Sessions are made and readied, apart from when, which the keeper
 * decides (`make`), so that its rules can be held to a stand-in.
 */
export interface Lender<S, E> {
  /** Prepares a Session that leaves from `country`, or from where Sessions leave by default, in the scope it lives in. */
  readonly prepare: (country: CountryCode | undefined) => Effect.Effect<S, E, Scope.Scope>
  /**
   * Readies a Session a Search has used for the next one, with nothing of
   * the pages before it kept but its connections, in the scope it lives in.
   */
  readonly refresh: (session: S, backend: SearchBackendName) => Effect.Effect<void, E, Scope.Scope>
}

/** A Session a Search took, until the scope it was taken in closes. */
export interface Taken<S> {
  readonly session: S
  /** Whether no Search took it before, so that what preparing it used counts as this one's. */
  readonly first: boolean
  /**
   * Keeps it for its backend's next Search once the scope it was taken in
   * closes, its pages' state cleared (`Lender.refresh`), unless it has
   * served its Searches or its time: for a Search whose page in it read
   * clean. Without it, the Session is closed then, and its backend's next is
   * prepared at once.
   */
  readonly keep: Effect.Effect<void>
}

/** A Session the keeper holds, with the scope it lives in and what it is held to. */
interface Held<S> {
  readonly session: S
  readonly scope: Scope.Closeable
  readonly country: CountryCode | undefined
  /** When it is renewed, from when it began preparing (`keptForMs`). */
  readonly until: Monotonic.Moment
  /** The Searches that took it so far. */
  served: number
}

/**
 * A Session being prepared, or readied after a Search, in a fiber of the
 * keeper's: claimed by the Search that waits for it, or, once done, left in
 * its backend's place for the next.
 */
interface Preparation<S, E> {
  readonly country: CountryCode | undefined
  readonly fiber: Fiber.Fiber<Held<S>, E>
  claimed: boolean
  done: boolean
}

/** What a backend's place holds: nothing, a Session being made ready, or one ready. */
type Place<S, E> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Preparing"; readonly preparation: Preparation<S, E> }
  | { readonly _tag: "Ready"; readonly held: Held<S> }

const empty = { _tag: "Empty" } as const

/**
 * The keeper of Search's Sessions: for each Search Backend, at most one
 * Session waits for its next Search, prepared ahead (`take`), and a Session
 * a Search used goes back to wait for the next once its pages' state is
 * cleared, so that only its connections carry from one Search to the next.
 * It is renewed, closed and a new one prepared in its place, after a Search
 * that does not keep it, as one whose page was refused or degraded, after
 * `searchesPerSession` Searches, and once `keptForMs` has passed. Every
 * Session lives in the scope the keeper is made in, which closes them all.
 */
export const make = Effect.fn("SearchSessions.make")(function*<S, E>(lender: Lender<S, E>) {
  const scope = yield* Effect.scope
  const lock = yield* Semaphore.make(1)
  const places = new Map<SearchBackendName, Place<S, E>>()
  const placeOf = (backend: SearchBackendName): Place<S, E> => places.get(backend) ?? empty
  const locked = lock.withPermits(1)

  // Closed in the keeper's scope, without waiting: closing a Session waits
  // on the browser, which a Search's answer never does.
  const close = (held: Held<S>) => Effect.asVoid(Effect.forkIn(Scope.close(held.scope, Exit.void), scope))

  // Waiting in its place, until its time ends while no Search takes it.
  const ready = (backend: SearchBackendName, held: Held<S>) => {
    places.set(backend, { _tag: "Ready", held })
  }

  // Once a preparation is done: its Session goes to the Search that claimed
  // it, or else waits in its backend's place, if that place still holds the
  // preparation, and is closed if not.
  const settle = (backend: SearchBackendName, preparation: Preparation<S, E>, exit: Exit.Exit<Held<S>, E>) =>
    locked(Effect.suspend(() => {
      preparation.done = true
      const place = placeOf(backend)
      const holds = place._tag === "Preparing" && place.preparation === preparation
      if (holds) places.set(backend, empty)
      if (preparation.claimed || Exit.isFailure(exit)) {
        return Exit.isFailure(exit)
          ? Effect.logDebug("A Search's Session could not be prepared ahead").pipe(
            Effect.annotateLogs({ backend, cause: exit.cause })
          )
          : Effect.void
      }
      if (holds) {
        ready(backend, exit.value)
        return Effect.void
      }
      return close(exit.value)
    }))

  // Starts making `held`, or a new Session when none is given, ready for
  // `backend`'s next Search, in a fiber of the keeper's. Called with the lock held.
  const start = (backend: SearchBackendName, country: CountryCode | undefined, from?: Held<S>) =>
    Effect.gen(function*() {
      const making: Effect.Effect<Held<S>, E> = from === undefined
        ? Effect.gen(function*() {
          const until = Monotonic.after(yield* Monotonic.now, keptForMs)
          const own = yield* Scope.fork(scope)
          const session = yield* lender.prepare(country).pipe(
            Scope.provide(own),
            Effect.onError(() => Scope.close(own, Exit.void))
          )
          const held: Held<S> = { session, scope: own, country, until, served: 0 }
          // Closed once its time ends while it waits for a Search.
          yield* Effect.forkIn(
            Effect.andThen(Effect.sleep(Math.max(0, until - (yield* Monotonic.now))), expire(backend, held)),
            own
          )
          return held
        })
        : lender.refresh(from.session, backend).pipe(
          Scope.provide(from.scope),
          Effect.as(from),
          Effect.onError(() => Scope.close(from.scope, Exit.void))
        )
      // Begun once its preparation is recorded, which settling it reads.
      const recorded = Latch.makeUnsafe(false)
      const cell: { preparation?: Preparation<S, E> } = {}
      const fiber = yield* Effect.forkIn(
        Effect.andThen(
          recorded.await,
          Effect.onExit(
            making,
            (exit) => cell.preparation === undefined ? Effect.void : settle(backend, cell.preparation, exit)
          )
        ),
        scope
      )
      const preparation: Preparation<S, E> = { country, fiber, claimed: false, done: false }
      cell.preparation = preparation
      places.set(backend, { _tag: "Preparing", preparation })
      yield* Latch.open(recorded)
      return preparation
    })

  // A Session whose time ended while it waited for a Search is closed, and
  // nothing is prepared in its place until a Search asks.
  const expire = (backend: SearchBackendName, held: Held<S>) =>
    locked(Effect.suspend(() => {
      const place = placeOf(backend)
      if (place._tag !== "Ready" || place.held !== held) return Effect.void
      places.set(backend, empty)
      return Effect.andThen(
        Effect.logDebug("A Search's Session reached its time while it waited, so it is closed").pipe(
          Effect.annotateLogs({ backend })
        ),
        close(held)
      )
    }))

  // After a Search that took `held`: kept, readied for the next, when the
  // Search kept it within its Searches and its time; otherwise closed, and
  // the next prepared at once.
  const giveBack = (backend: SearchBackendName, held: Held<S>, kept: boolean) =>
    locked(Effect.gen(function*() {
      const now = yield* Monotonic.now
      const keeps = kept && held.served < searchesPerSession && now < held.until
      if (keeps && placeOf(backend)._tag === "Empty") {
        yield* start(backend, held.country, held)
        return
      }
      if (!keeps) {
        yield* Effect.logDebug("A Search's Session is renewed").pipe(
          Effect.annotateLogs({
            backend,
            reason: !kept ? "not kept" : held.served >= searchesPerSession ? "searches" : "time"
          })
        )
      }
      yield* close(held)
      if (placeOf(backend)._tag === "Empty") yield* start(backend, held.country)
    }))

  // Stops waiting for `preparation`, as a Search that gave up on it: once
  // done, its Session waits in its backend's place, unless that holds
  // another, and is closed; else it is left to finish there, or stopped
  // when that place holds another.
  const unclaim = (backend: SearchBackendName, preparation: Preparation<S, E>) =>
    locked(Effect.gen(function*() {
      if (!preparation.claimed) return
      preparation.claimed = false
      const free = placeOf(backend)._tag === "Empty"
      if (!preparation.done) {
        if (free) places.set(backend, { _tag: "Preparing", preparation })
        else yield* Effect.forkIn(Fiber.interrupt(preparation.fiber), scope)
        return
      }
      const exit = yield* Fiber.await(preparation.fiber)
      if (Exit.isFailure(exit)) return
      if (free) ready(backend, exit.value)
      else yield* close(exit.value)
    }))

  /**
   * Takes `backend`'s Session for a Search that leaves from `country`: the
   * one waiting for it, when it leaves from there and its time has not
   * ended; the one being made ready for it, once ready; or else a new one,
   * any other closed. Waits at most `maxWaitMs`, and fails with
   * `SearchSessionUnavailable` past it, or when it cannot be prepared: one
   * still being prepared then is left to wait for the next Search.
   */
  const take = (backend: SearchBackendName, country: CountryCode | undefined, maxWaitMs: number) =>
    Effect.gen(function*() {
      const found = yield* locked(Effect.gen(function*() {
        const place = placeOf(backend)
        const now = yield* Monotonic.now
        if (place._tag === "Ready") {
          places.set(backend, empty)
          if (place.held.country === country && now < place.held.until) {
            return { _tag: "Held" as const, held: place.held }
          }
          yield* close(place.held)
        }
        if (place._tag === "Preparing" && !place.preparation.claimed) {
          if (place.preparation.country === country) {
            place.preparation.claimed = true
            places.set(backend, empty)
            return { _tag: "Preparing" as const, preparation: place.preparation }
          }
          places.set(backend, empty)
          yield* Effect.forkIn(Fiber.interrupt(place.preparation.fiber), scope)
        }
        const preparation = yield* start(backend, country)
        preparation.claimed = true
        places.set(backend, empty)
        return { _tag: "Preparing" as const, preparation }
      }))
      const held = found._tag === "Held" ? found.held : yield* Fiber.join(found.preparation.fiber).pipe(
        Effect.timeoutOption(Duration.millis(Math.max(0, maxWaitMs))),
        Effect.mapError((error) =>
          new SearchSessionUnavailable({ reason: `it could not be prepared: ${String(error)}` })
        ),
        Effect.flatMap(Option.match({
          onNone: () => Effect.fail(new SearchSessionUnavailable({ reason: "it was not prepared in its time" })),
          onSome: Effect.succeed
        })),
        Effect.onExit((exit) => Exit.isSuccess(exit) ? Effect.void : unclaim(backend, found.preparation))
      )
      held.served++
      let kept = false
      yield* Effect.addFinalizer(() => giveBack(backend, held, kept))
      const taken: Taken<S> = {
        session: held.session,
        first: held.served === 1,
        keep: Effect.sync(() => {
          kept = true
        })
      }
      return taken
    })

  return { take }
})

/** Takes a backend's Session, as the keeper's `take` does. */
export type Take<S> = (
  backend: SearchBackendName,
  country: CountryCode | undefined,
  maxWaitMs: number
) => Effect.Effect<Taken<S>, SearchSessionUnavailable, Scope.Scope>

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
 */
export const poolLender = (pool: SessionPool["Service"], originOf: (backend: SearchBackendName) => string) => {
  const holders = new WeakMap<Session, { ahead: PageAhead | undefined }>()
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
    prepare: (country) =>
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
      }),
    refresh: ({ session }, backend) => openAhead(session, backend)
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
