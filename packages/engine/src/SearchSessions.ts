// SPDX-License-Identifier: AGPL-3.0-only
import type { CdpError, Page } from "@xrio-dev/driver"
import { Effect, Exit, Fiber, Option, Scope, Semaphore } from "effect"
import type { CountryCode, SearchBackendName } from "xrio-contract"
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
 * done; one that reaches it while it waits for a Search is closed.
 */
export const keptForMs = 5 * 60_000

/**
 * How Sessions are made and readied, apart from when, which the keeper
 * decides (`make`), so that its rules can be held to a stand-in. Each is
 * given the Search's own `count`, which it passes what the Session uses.
 */
export interface Lender<S, E, C> {
  /**
   * Prepares a Session for `backend` that leaves from `country`, or from
   * where Sessions leave by default, in the scope it lives in, giving
   * `count` what it uses from when it begins preparing.
   */
  readonly prepare: (
    country: CountryCode | undefined,
    backend: SearchBackendName,
    count: C
  ) => Effect.Effect<S, E, Scope.Scope>
  /**
   * Readies a Session the keeper held for another Search, its pages'
   * cookies, cache and storage cleared, in the scope it lives in, giving
   * `count` what it uses from now.
   */
  readonly refresh: (session: S, backend: SearchBackendName, count: C) => Effect.Effect<void, E, Scope.Scope>
  /**
   * Whether `session` may be kept across Searches. One that may not is lent
   * to the one Search that made it, and closed after it.
   */
  readonly keepable: (session: S) => boolean
}

/**
 * A backend's Session a Search took, until the scope it was taken in closes:
 * the one the keeper held, or one the Search makes. Without `keep` or
 * `unused`, the Session is closed then; with either, the last of them called
 * says what is done with it.
 */
export interface Taken<S, E, C> {
  /**
   * Readies the Session, in the caller's time: makes it, when the keeper
   * held none, or else clears its pages' state (`Lender`), giving `count`
   * what it uses, as the lender does. Its work runs in a fiber of the
   * keeper's, so that it ends, and is closed if need be, however the
   * caller stops waiting for it; a caller stopped while it waits stops it.
   * Asked again, it waits for the same work.
   */
  readonly ready: (count: C) => Effect.Effect<S, E>
  /**
   * Keeps it for its backend's next Search once the scope it was taken in
   * closes, unless it has served its Searches or its time, or may not be
   * kept (`Lender.keepable`): for a Search whose page in it read clean.
   */
  readonly keep: Effect.Effect<void>
  /**
   * Gives it back as it was taken once the scope it was taken in closes, for
   * a Search that never used it, as one whose page its Site's limits held:
   * not counted among the Searches it serves, so that it waits for its
   * backend's next Search. One whose time ended meanwhile is closed.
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

/** One Search's taking of its backend's Session, from `take` until the keeper has done with it. */
interface Lending<S, E> {
  readonly backend: SearchBackendName
  readonly country: CountryCode | undefined
  /** The Session the keeper held and lends, or none when the Search makes one. */
  readonly from: Held<S> | undefined
  /** The work that readies it, once the Search asked (`Taken.ready`). */
  work: Fiber.Fiber<Held<S>, E> | undefined
  /** Whether that work has ended. */
  done: boolean
  /** Whether the Search gave the Session back while that work still ran, so that what it ends with is closed. */
  abandoned: boolean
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
 * Session, which a Search makes in its own time when the keeper holds none,
 * and which the keeper then keeps for the backend's next Searches (`take`).
 * A Search never waits for it: one that finds it lent to another Search
 * takes none, and its page goes in a Fresh Session, as without a keeper.
 * Nothing is made or readied but in a Search's own path. Before each Search
 * after its first, the Session's pages' cookies, cache and storage are
 * cleared, so that what carries from one Search to the next is its
 * connections, and the browser's own records of a host's transport security
 * (HSTS), which no clearing of a Session's pages removes. It is closed after
 * a Search that does not keep it, as one whose page was refused or degraded,
 * after `searchesPerSession` Searches, and once `keptForMs` has passed; the
 * next Search then makes another. Every Session lives in the scope the
 * keeper is made in, which closes them all.
 */
export const make = Effect.fn("SearchSessions.make")(function*<S, E, C>(lender: Lender<S, E, C>) {
  const scope = yield* Effect.scope
  const lock = yield* Semaphore.make(1)
  const places = new Map<SearchBackendName, Place<S>>()
  const placeOf = (backend: SearchBackendName): Place<S> => places.get(backend) ?? empty
  const locked = lock.withPermits(1)

  // Closed in the keeper's scope, without waiting: closing a Session waits
  // on the browser, which a Search's answer never does. Not traced, as a
  // Fetch told that its URL is the caller's text closes its own Session
  // untraced, so that nothing of a Session's life is in a trace but the
  // keeper's own steps. Closing one twice closes it once.
  const close = (held: Held<S>) =>
    Effect.asVoid(Effect.forkIn(Scope.close(held.scope, Exit.void).pipe(Effect.withTracerEnabled(false)), scope))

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

  // What readies `lending`'s Session: the one it lends, its pages' state
  // cleared, or a new one, made in a scope of its own, with the timer that
  // closes it once its time ends while it waits. Each closes what it made of
  // its Session however it ends short of it, the scope it made and the step
  // that set its cleanup on error being one step no stop can split.
  const readying = (lending: Lending<S, E>, count: C): Effect.Effect<Held<S>, E> => {
    const from = lending.from
    if (from !== undefined) {
      return Effect.uninterruptibleMask((restore) =>
        restore(lender.refresh(from.session, lending.backend, count)).pipe(
          Scope.provide(from.scope),
          Effect.as(from),
          Effect.onError(() => Scope.close(from.scope, Exit.void))
        )
      )
    }
    return Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(Scope.fork(scope), (own) =>
        restore(Effect.gen(function*() {
          const until = Monotonic.after(yield* Monotonic.now, keptForMs)
          const session = yield* lender.prepare(lending.country, lending.backend, count).pipe(Scope.provide(own))
          const held: Held<S> = { session, scope: own, country: lending.country, until, served: 0 }
          yield* Effect.forkIn(
            Effect.andThen(Effect.sleep(Math.max(0, until - (yield* Monotonic.now))), expire(lending.backend, held)),
            own
          )
          return held
        })).pipe(Effect.onError(() => Scope.close(own, Exit.void))))
    )
  }

  // Once `lending`'s readying has ended: what it made is closed, if its
  // Search gave it back while it ran.
  const readied = Effect.fn("SearchSessions.readied")(
    function*(lending: Lending<S, E>, exit: Exit.Exit<Held<S>, E>) {
      yield* locked(Effect.gen(function*() {
        lending.done = true
        if (lending.abandoned && Exit.isSuccess(exit)) yield* close(exit.value)
      }))
    }
  )

  // Readies `lending`'s Session in a fiber of the keeper's, once, and waits
  // for it, stopping it should the caller stop waiting.
  const ready = (lending: Lending<S, E>) => (count: C): Effect.Effect<S, E> =>
    Effect.gen(function*() {
      const work = lending.work ?? (yield* locked(Effect.suspend(() =>
        lending.work === undefined
          ? Effect.map(
            Effect.forkIn(Effect.onExit(readying(lending, count), (exit) => readied(lending, exit)), scope),
            (forked) => {
              lending.work = forked
              return forked
            }
          )
          : Effect.succeed(lending.work)
      )))
      const held = yield* Fiber.join(work).pipe(
        Effect.onInterrupt(() => Effect.asVoid(Effect.forkIn(Fiber.interrupt(work), scope)))
      )
      return held.session
    })

  // After a Search that took `lending`'s Session. With its readying still
  // running, it is stopped, and what it made is closed as it ends; what it
  // readies is closed too. With none asked, the Session the keeper held goes
  // back as it was. Otherwise, once readied: as it was, when the Search never
  // used it, while its time lasts; kept, when the Search kept it within its
  // Searches and its time, and it may be kept; and closed otherwise. Its
  // place is then free, or holds it, never another lent to a Search.
  const giveBack = Effect.fn("SearchSessions.giveBack")(
    function*(lending: Lending<S, E>, returned: Return) {
      yield* locked(Effect.gen(function*() {
        const backend = lending.backend
        places.set(backend, empty)
        const work = lending.work
        if (work === undefined) {
          if (lending.from !== undefined) {
            if (yield* ended(lending.from)) yield* close(lending.from)
            else places.set(backend, { _tag: "Ready", held: lending.from })
          }
          return
        }
        if (!lending.done) {
          lending.abandoned = true
          if (lending.from !== undefined) yield* close(lending.from)
          yield* Effect.forkIn(Fiber.interrupt(work), scope)
          return
        }
        const exit = yield* Fiber.await(work)
        if (Exit.isFailure(exit)) {
          // Closed as its readying failed, or never begun, when it was stopped
          // before its first step: closed here in either case.
          if (lending.from !== undefined) yield* close(lending.from)
          return
        }
        const held = exit.value
        const timeEnded = yield* ended(held)
        if (returned === "unused") {
          if (timeEnded) yield* close(held)
          else places.set(backend, { _tag: "Ready", held })
          return
        }
        held.served++
        const kept = returned === "kept"
        const keepable = lender.keepable(held.session)
        if (kept && keepable && held.served < searchesPerSession && !timeEnded) {
          places.set(backend, { _tag: "Ready", held })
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
      }))
    }
  )

  /**
   * Takes `backend`'s Session for a Search that leaves from `country`, at
   * once: the one the keeper holds, when it leaves from there and its time
   * has not ended, or else one for the Search to make, any other closed; or
   * none, when the backend's Session is lent to another Search, which the
   * Search does not wait for. The Session is readied in the Search's own
   * time (`Taken.ready`), and given back as the scope it was taken in
   * closes, however the Search ends.
   */
  const take = Effect.fn("SearchSessions.take")(
    function*(backend: SearchBackendName, country: CountryCode | undefined) {
      // Taken and its giving back registered in one step, which no
      // interruption splits.
      return yield* Effect.uninterruptible(Effect.gen(function*() {
        const lending = yield* locked(Effect.gen(function*() {
          const place = placeOf(backend)
          if (place._tag === "Lent") return undefined
          let from: Held<S> | undefined
          if (place._tag === "Ready") {
            if (place.held.country === country && !(yield* ended(place.held))) from = place.held
            else yield* close(place.held)
          }
          places.set(backend, lentOut)
          const taking: Lending<S, E> = { backend, country, from, work: undefined, done: false, abandoned: false }
          return taking
        }))
        if (lending === undefined) return Option.none<Taken<S, E, C>>()
        let returned: Return = "renewed"
        yield* Effect.addFinalizer(() => giveBack(lending, returned))
        const taken: Taken<S, E, C> = {
          ready: ready(lending),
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
export type Take<S, E, C> = (
  backend: SearchBackendName,
  country: CountryCode | undefined
) => Effect.Effect<Option.Option<Taken<S, E, C>>, never, Scope.Scope>

/** A page opened ahead in a Session, with the scope that closes it. */
interface PageAhead {
  readonly page: Page.Page
  readonly scope: Scope.Closeable
}

/** The errors of preparing a pooled Session. */
type PoolError = Effect.Error<ReturnType<SessionPool["Service"]["fresh"]>> | CdpError

/** How a pooled Session's use is counted: as a Fresh Session's preparation counts it (`FreshOptions.countUsage`). */
type CountUsage = (usage: SessionUsage) => Effect.Effect<void>

/**
 * Sessions of `pool`, each with a page opened ahead: a Fresh Session's own,
 * and for a kept one, a new page in which its cookies, its cache and the
 * storage of its backend's results page's origin (`originOf`) are cleared
 * first. A results page held as `http` Mode holds it runs nothing, so what
 * it can leave is its responses' cookies, their place in the cache, and the
 * transport security a host's response asks the browser to keep, which no
 * clearing removes. The page opened ahead goes to the Session's next
 * `openPage`, whose scope then closes it. A Session made is counted from
 * when it begins preparing, as the pool counts a Fresh Session; one readied,
 * from when its readying begins, so that each byte and millisecond it
 * spends for Searches is counted once, and its time waiting between them in
 * none.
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
  const lender: Lender<Session, PoolError, CountUsage> = {
    prepare: (country, backend, countUsage) =>
      Effect.gen(function*() {
        const fresh = yield* pool.fresh({ ...(country === undefined ? {} : { country }), countUsage })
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
        return session
      }).pipe(asCallerText(backend)),
    refresh: (session, backend, countUsage) =>
      Effect.gen(function*() {
        const transferredFrom = yield* session.transferred
        const browserMsFrom = yield* session.browserMs
        yield* countUsage({
          transferred: Effect.map(session.transferred, (now) => now - transferredFrom),
          browserMs: Effect.map(session.browserMs, (now) => now - browserMsFrom)
        })
        yield* openAhead(session, backend)
      }).pipe(asCallerText(backend)),
    // Only a Session of Xrio Browser's: another browser, as stock Chrome,
    // loads the subresources a held page's Early Hints name, whose responses
    // could leave state a later Search would carry. Read of each Session,
    // since the pool may start another browser than its first.
    keepable: (session) => session.xrioBrowser
  }
  return lender
}
