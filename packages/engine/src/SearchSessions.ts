// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpError, Page } from "@xrio-dev/driver"
import { Cause, Duration, Effect, Exit, Fiber, Latch, Option, Schema, Scope, Semaphore } from "effect"
import type { CountryCode, SearchBackendName } from "xrio-contract"
import type { LentSession } from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import type { Session, SessionPool, SessionUsage } from "./SessionPool.ts"
import * as UrlNaming from "./UrlNaming.ts"

/**
 * How many Searches one Session serves before it is renewed, so that no
 * Exit IP carries more of them, tied together by its address, than one
 * person's searches would be.
 */
export const searchesPerSession = 30

/**
 * How long a Session is kept, from when it began preparing, before it is
 * renewed: under the shortest time a proxy's sticky session was seen to keep
 * its exit, which bounds how long a Session goes on from the Exit IP it
 * checked and presents; nothing checks that exit again within it. A Session
 * that runs past it while a Search uses it is renewed once that Search is
 * done; one that reaches it while idle, or while it is readied for the next
 * Search, is closed, and nothing is prepared until the next Search asks.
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
  /**
   * Prepares a Session for `backend` that leaves from `country`, or from
   * where Sessions leave by default, in the scope it lives in.
   */
  readonly prepare: (country: CountryCode | undefined, backend: SearchBackendName) => Effect.Effect<S, E, Scope.Scope>
  /**
   * Readies a Session a Search has used for the next one, with nothing of
   * the pages before it kept but its connections, in the scope it lives in.
   */
  readonly refresh: (session: S, backend: SearchBackendName) => Effect.Effect<void, E, Scope.Scope>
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
   * served its Searches or its time: for a Search whose page in it read
   * clean.
   */
  readonly keep: Effect.Effect<void>
  /**
   * Gives it back as it was taken once the scope it was taken in closes, for
   * a Search that never used it, as one whose page its Site's limits held:
   * not readied, and not counted among the Searches it serves, so that it
   * waits for its backend's next Search as if this one never took it. One
   * whose time ended meanwhile, or whose backend's place holds another by
   * then, is closed, and nothing is prepared in its place.
   */
  readonly unused: Effect.Effect<void>
}

/** What a Search does with the Session it took, once done with it (`Taken`). */
type Return = "renewed" | "kept" | "unused"

/** A Session the keeper holds, with the scope it lives in and what it is held to. */
interface Held<S, E> {
  readonly session: S
  readonly scope: Scope.Closeable
  readonly country: CountryCode | undefined
  /** When it is renewed, from when it began preparing (`keptForMs`). */
  readonly until: Monotonic.Moment
  /** The Searches that used it so far. */
  served: number
  /** Its readying for its backend's next Search, while one runs, which its time's end stops. */
  readying: Preparation<S, E> | undefined
}

/**
 * A Session being prepared, or readied after a Search, in a fiber of the
 * keeper's: claimed by the Search that waits for it, or, once done, left in
 * its backend's place for the next.
 */
interface Preparation<S, E> {
  readonly country: CountryCode | undefined
  readonly fiber: Fiber.Fiber<Held<S, E>, E>
  claimed: boolean
  done: boolean
  /** Whether its Session's time ended while it was readied, which stopped it (`expire`). */
  expired: boolean
}

/** What a backend's place holds: nothing, a Session being made ready, or one ready. */
type Place<S, E> =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Preparing"; readonly preparation: Preparation<S, E> }
  | { readonly _tag: "Ready"; readonly held: Held<S, E> }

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
  // on the browser, which a Search's answer never does. Not traced, as a
  // Fetch told that its URL is the caller's text closes its own Session
  // untraced, so that nothing of a Session's life is in a trace but the
  // keeper's own steps.
  const close = (held: Held<S, E>) =>
    Effect.asVoid(Effect.forkIn(Scope.close(held.scope, Exit.void).pipe(Effect.withTracerEnabled(false)), scope))

  // Whether `held`'s time has ended (`keptForMs`).
  const ended = (held: Held<S, E>) => Effect.map(Monotonic.now, (now) => now >= held.until)

  // Once a preparation is done: its Session goes to the Search that claimed
  // it; or else waits in its backend's place, if that place still holds the
  // preparation and the Session's time has not ended, as it can have while
  // it was readied; and is closed if not.
  const settle = Effect.fn("SearchSessions.settle")(
    function*(backend: SearchBackendName, preparation: Preparation<S, E>, exit: Exit.Exit<Held<S, E>, E>) {
      yield* locked(Effect.gen(function*() {
        preparation.done = true
        if (Exit.isSuccess(exit) && exit.value.readying === preparation) exit.value.readying = undefined
        const place = placeOf(backend)
        const holds = place._tag === "Preparing" && place.preparation === preparation
        if (holds) places.set(backend, empty)
        if (Exit.isFailure(exit)) {
          yield* Effect.logDebug("A Search's Session could not be prepared ahead").pipe(
            Effect.annotateLogs({ backend, cause: exit.cause })
          )
          return
        }
        if (preparation.claimed) return
        if (holds && !(yield* ended(exit.value))) places.set(backend, { _tag: "Ready", held: exit.value })
        else yield* close(exit.value)
      }))
    }
  )

  // A Session whose time ended while it waited for a Search is closed, and
  // nothing is prepared in its place until a Search asks. So is one whose
  // time ended while it was readied, its readying stopped, which closes it,
  // so that a readying that stalls holds it no longer than its time, nor
  // keeps a Search waiting for it: one that waits takes a new Session.
  const expire = Effect.fn("SearchSessions.expire")(function*(backend: SearchBackendName, held: Held<S, E>) {
    yield* locked(Effect.gen(function*() {
      const place = placeOf(backend)
      if (place._tag === "Ready" && place.held === held) {
        places.set(backend, empty)
        yield* Effect.logDebug("A Search's Session reached its time while it waited, so it is closed").pipe(
          Effect.annotateLogs({ backend })
        )
        yield* close(held)
        return
      }
      const readying = held.readying
      if (readying === undefined || readying.done) return
      readying.expired = true
      if (place._tag === "Preparing" && place.preparation === readying) places.set(backend, empty)
      yield* Effect.logDebug("A Search's Session reached its time while it was readied, so it is closed").pipe(
        Effect.annotateLogs({ backend })
      )
      // Stopped in the keeper's scope, not waited for here: its Session's
      // scope, which stopping it closes, holds this step's own fiber.
      yield* Effect.forkIn(Fiber.interrupt(readying.fiber), scope)
    }))
  })

  // Starts making `from`, or a new Session when none is given, ready for
  // `backend`'s next Search, in a fiber of the keeper's, in `backend`'s
  // place. Called with the lock held.
  const start = Effect.fn("SearchSessions.start")(
    function*(backend: SearchBackendName, country: CountryCode | undefined, from?: Held<S, E>) {
      const making: Effect.Effect<Held<S, E>, E> = from === undefined
        ? Effect.gen(function*() {
          const until = Monotonic.after(yield* Monotonic.now, keptForMs)
          const own = yield* Scope.fork(scope)
          const session = yield* lender.prepare(country, backend).pipe(
            Scope.provide(own),
            Effect.onError(() => Scope.close(own, Exit.void))
          )
          const held: Held<S, E> = { session, scope: own, country, until, served: 0, readying: undefined }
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
      const preparation: Preparation<S, E> = { country, fiber, claimed: false, done: false, expired: false }
      cell.preparation = preparation
      if (from !== undefined) from.readying = preparation
      places.set(backend, { _tag: "Preparing", preparation })
      yield* Latch.open(recorded)
      return preparation
    }
  )

  // After a Search that took `held`: as it was, when the Search never used
  // it, while its time lasts and its backend's place is free, and otherwise
  // closed, with nothing prepared in its place; kept, readied for the next,
  // when the Search kept it within its Searches and its time; otherwise
  // closed, and the next prepared at once.
  const giveBack = Effect.fn("SearchSessions.giveBack")(
    function*(backend: SearchBackendName, held: Held<S, E>, returned: Return) {
      yield* locked(Effect.gen(function*() {
        const timeEnded = yield* ended(held)
        if (returned === "unused") {
          held.served--
          if (placeOf(backend)._tag === "Empty" && !timeEnded) places.set(backend, { _tag: "Ready", held })
          else yield* close(held)
          return
        }
        const kept = returned === "kept"
        const keeps = kept && held.served < searchesPerSession && !timeEnded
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
    }
  )

  // Stops waiting for `preparation`, as a Search that gave up on it: once
  // done, its Session waits in its backend's place, unless that holds
  // another or its time has ended, and is closed; else it is left to finish
  // there, or stopped when that place holds another.
  const unclaim = Effect.fn("SearchSessions.unclaim")(
    function*(backend: SearchBackendName, preparation: Preparation<S, E>) {
      yield* locked(Effect.gen(function*() {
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
        if (free && !(yield* ended(exit.value))) places.set(backend, { _tag: "Ready", held: exit.value })
        else yield* close(exit.value)
      }))
    }
  )

  // Claims `backend`'s Session for `country`: the one waiting, when it
  // leaves from there and its time has not ended; or the one being made
  // ready for it; or else a new one, any other closed.
  const claim = Effect.fn("SearchSessions.claim")(
    function*(backend: SearchBackendName, country: CountryCode | undefined) {
      return yield* locked(Effect.gen(function*() {
        const place = placeOf(backend)
        if (place._tag === "Ready") {
          places.set(backend, empty)
          if (place.held.country === country && !(yield* ended(place.held))) {
            return { _tag: "Held" as const, held: place.held }
          }
          yield* close(place.held)
        }
        if (place._tag === "Preparing" && !place.preparation.claimed) {
          places.set(backend, empty)
          if (place.preparation.country === country) {
            place.preparation.claimed = true
            return { _tag: "Preparing" as const, preparation: place.preparation }
          }
          yield* Effect.forkIn(Fiber.interrupt(place.preparation.fiber), scope)
        }
        const preparation = yield* start(backend, country)
        preparation.claimed = true
        places.set(backend, empty)
        return { _tag: "Preparing" as const, preparation }
      }))
    }
  )

  /**
   * Takes `backend`'s Session for a Search that leaves from `country`, as
   * `claim` finds it, once ready. Waits at most `maxWaitMs`, and fails with
   * `SearchSessionUnavailable` past it, or when it cannot be prepared: one
   * still being prepared then is left to wait for the next Search. One
   * whose time ended while it was readied, its readying stopped then or not,
   * is renewed, and the Search waits for the new one in what is left of its
   * time. Each Session taken is given
   * back as the scope it was taken in closes, however the Search ends: the
   * Search holds it from the moment it leaves the keeper's place, since
   * nothing between can be interrupted.
   */
  const take = Effect.fn("SearchSessions.take")(
    function*(backend: SearchBackendName, country: CountryCode | undefined, maxWaitMs: number) {
      const until = Monotonic.after(yield* Monotonic.now, maxWaitMs)
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          for (;;) {
            const found = yield* claim(backend, country)
            // Awaited, not joined, so that a readying its Session's time
            // stopped (`expire`) leads to a new Session, not to the Search's
            // own end.
            const held = found._tag === "Held" ? found.held : yield* restore(
              Fiber.await(found.preparation.fiber).pipe(
                Effect.timeoutOption(Duration.millis(Math.max(0, until - (yield* Monotonic.now))))
              )
            ).pipe(
              Effect.flatMap(Option.match({
                onNone: () => Effect.fail(new SearchSessionUnavailable({ reason: "it was not prepared in its time" })),
                onSome: (exit) =>
                  Exit.isSuccess(exit)
                    ? Effect.succeed(exit.value)
                    : found.preparation.expired
                    ? Effect.succeed(undefined)
                    : Effect.fail(
                      new SearchSessionUnavailable({
                        reason: `it could not be prepared: ${
                          Option.match(Cause.findErrorOption(exit.cause), {
                            onNone: () => "its preparation was stopped",
                            onSome: String
                          })
                        }`
                      })
                    )
              })),
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) && exit.value !== undefined ? Effect.void : unclaim(backend, found.preparation)
              )
            )
            if (held === undefined) continue
            if (yield* ended(held)) {
              yield* giveBack(backend, held, "renewed")
              continue
            }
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
            return taken
          }
        })
      )
    }
  )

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
 *
 * A Session is prepared and readied as a Fetch told that its URL is the
 * caller's text is run (`FetchOptions.urlHoldsCallerText`): not traced, and
 * under a naming that names its backend's results page's origin alone, which
 * its route keeps for its whole life, so that what its connections log of a
 * later page, as a host a redirect wrote the query into, names nothing a
 * site chose.
 */
export const poolLender = (pool: SessionPool["Service"], originOf: (backend: SearchBackendName) => string) => {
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
    refresh: ({ session }, backend) => openAhead(session, backend).pipe(asCallerText(backend))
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
