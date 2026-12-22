// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { CdpProtocolError, CdpTimeout, type Page } from "@xrio-ai/driver"
import { Clock, Deferred, Effect, Exit, Fiber, Latch, Option, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { CountryCode } from "xrio-contract"
import * as SearchSessions from "../src/SearchSessions.ts"
import type { Session } from "../src/SessionPool.ts"
import { withMonotonicTime } from "./WallClock.ts"

// The keeper of Search's Sessions, on a stand-in lender whose Sessions are
// numbers, which each Search makes, as its Fetch makes a Fresh Session, and
// hands to the keeper: when the keeper lends, readies, keeps and renews
// them. The Fetch's part, and the path through the Session Pool and a
// browser, are in `Searcher.integration.test.ts`.

const france = Schema.decodeSync(CountryCode)("FR")
const germany = Schema.decodeSync(CountryCode)("DE")

/**
 * What the Searches and the stand-in lender did: each Session a Search made,
 * with its country, readied and closed, and what each readying was counted.
 */
interface Lent {
  readonly made: Array<{ readonly id: number; readonly country: string | undefined }>
  readonly refreshed: Array<number>
  readonly closed: Array<number>
  readonly counted: Array<string>
  stopped: number
}

/** What a Search's `count` is given in these tests: a line naming the use, kept in `Lent.counted`. */
type Count = (line: string) => void

/**
 * A keeper on a stand-in lender, each readying waiting for `refreshGate`
 * when given, or failing while `failing` is set, and counted as stopped
 * when it is; `keepable` says which Sessions may be kept, every one unless
 * given. With it, `make` makes a Session as a Search's Fetch does, numbered
 * from 1, in a scope of its own, and `retireBrowser` retires a Session's
 * browser, as the Session Pool does past its memory limit, which the
 * keeper's wait for it learns a minute late with `watchLate`, as when that
 * wait has not run yet. It records what was done.
 */
const keeper = Effect.fn("test.keeper")(function*(
  options: {
    refreshGate?: Latch.Latch
    failing?: { on: boolean }
    keepable?: (id: number) => boolean
    watchLate?: boolean
  } = {}
) {
  const lent: Lent = { made: [], refreshed: [], closed: [], counted: [], stopped: 0 }
  // Each Session's browser's retirement, by the Session's number.
  const retirements = new Map<number, Deferred.Deferred<void>>()
  const lender: SearchSessions.Lender<number, string, Count> = {
    refresh: (id, _backend, count) =>
      Effect.gen(function*() {
        if (options.refreshGate !== undefined) {
          yield* options.refreshGate.await.pipe(Effect.onInterrupt(() =>
            Effect.sync(() => {
              lent.stopped++
            })
          ))
        }
        if (options.failing?.on === true) return yield* Effect.fail("the browser has gone")
        lent.refreshed.push(id)
        count(`readied ${id}`)
        return id
      }),
    keepable: (id) => options.keepable?.(id) ?? true,
    retired: (id) =>
      Effect.suspend(() => Deferred.await(retirements.get(id) ?? Deferred.makeUnsafe<void>())).pipe(
        Effect.delay(options.watchLate === true ? "1 minute" : "0 millis")
      ),
    isRetired: (id) => Effect.sync(() => Deferred.isDoneUnsafe(retirements.get(id) ?? Deferred.makeUnsafe<void>()))
  }
  const made = yield* SearchSessions.make(lender)
  const make = (country: CountryCode | undefined) =>
    Effect.gen(function*() {
      const id = lent.made.length + 1
      lent.made.push({ id, country })
      retirements.set(id, Deferred.makeUnsafe<void>())
      const scope = yield* Scope.make()
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          lent.closed.push(id)
        })
      )
      return { session: id, scope }
    })
  const retireBrowser = (id: number) =>
    Effect.suspend(() => {
      const retirement = retirements.get(id)
      return retirement === undefined ? Effect.void : Deferred.succeed(retirement, undefined).pipe(Effect.asVoid)
    })
  return { lent, take: made.take, make, retireBrowser, count: (line: string) => lent.counted.push(line) }
})

type Kept = Effect.Success<ReturnType<typeof keeper>>

/** Lets the keeper's own fibers run, as its closes do once a Search is done. */
const settle = TestClock.adjust("1 millis")

/**
 * One Search on `backend` from `country`, as its page's Fetch takes the
 * Session: it readies the held one, or makes one and hands it over, unless
 * `uses` is false; then keeps it or not, and gives it back. Its Session,
 * "none" when none was lent, or "not used".
 */
const searchWith = (
  kept: Kept,
  options: { readonly keep: boolean; readonly country?: CountryCode; readonly uses?: boolean },
  backend: "bing" | "duckduckgo" = "bing"
) =>
  Effect.scoped(Effect.gen(function*() {
    const found = yield* kept.take(backend, options.country)
    if (Option.isNone(found)) return "none" as const
    const taken = found.value
    let session: number | "not used" = "not used"
    if (options.uses !== false) {
      if (Option.isSome(taken.held)) {
        session = yield* taken.held.value.ready(kept.count)
      } else {
        const made = yield* kept.make(options.country)
        yield* taken.adopt(made)
        session = made.session
      }
    }
    if (options.keep) yield* taken.keep
    return session
  })).pipe(Effect.tap(() => settle))

describe("SearchSessions", () => {
  it.effect("keeps the Session the first Search made and handed over, and readies it for each Search after", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.deepStrictEqual(kept.lent.made, [{ id: 1, country: undefined }])
      assert.deepStrictEqual(kept.lent.refreshed, [1, 1])
      assert.deepStrictEqual(kept.lent.counted, ["readied 1", "readied 1"])
      assert.deepStrictEqual(kept.lent.closed, [])
    }))

  it.effect("closes a Session a Search does not keep, and the next Search makes another", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: false })
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session once it has served its Searches", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      for (let search = 1; search <= SearchSessions.searchesPerSession; search++) {
        assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      }
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes after its Search a Session that may not be kept, as one of a browser other than Xrio Browser, though the Search keeps it", () =>
    Effect.gen(function*() {
      const kept = yield* keeper({ keepable: () => false })
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
      assert.deepStrictEqual(kept.lent.closed, [1, 2])
      assert.deepStrictEqual(kept.lent.refreshed, [])
    }))

  it.effect("closes a Session whose time ends while it waits", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* TestClock.adjust(SearchSessions.keptForMs)
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session whose time ends while a Search uses it, once that Search is done", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isSome(taken) && Option.isSome(taken.value.held)) yield* taken.value.held.value.ready(kept.count)
        yield* TestClock.adjust(SearchSessions.keptForMs)
        // In use, it is not closed under its Search.
        assert.deepStrictEqual(kept.lent.closed, [])
        if (Option.isSome(taken)) yield* taken.value.keep
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("closes a Session whose browser is retired while it waits, closes one retired while a Search uses it as that Search gives it back, and lends neither again", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      // Its browser retired, as past its memory limit, while the Session waits: closed at once, so that it keeps
      // that browser open no longer, and the next Search makes its own, on the browser that replaced it.
      yield* kept.retireBrowser(1)
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
      // Retired while a Search uses it: not closed under that Search, and closed once the Search gives it back,
      // though the Search keeps it.
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isSome(taken) && Option.isSome(taken.value.held)) yield* taken.value.held.value.ready(kept.count)
        yield* kept.retireBrowser(2)
        yield* settle
        assert.deepStrictEqual(kept.lent.closed, [1])
        if (Option.isSome(taken)) yield* taken.value.keep
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1, 2])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 3)
    }))

  it.effect("keeps no Session whose browser was retired before its Search handed it over, before its retirement is watched", () =>
    Effect.gen(function*() {
      // The keeper's wait for the retirement held back, as when it has not run yet.
      const kept = yield* keeper({ watchLate: true })
      // As with one Session a browser: the pool retires the browser as it starts the Search's Session.
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        if (Option.isNone(taken)) return
        const made = yield* kept.make(undefined)
        yield* kept.retireBrowser(made.session)
        yield* taken.value.adopt(made)
        yield* taken.value.keep
      }))
      // Closed as the Search gives it back, though it kept it, before any other Search takes.
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
      // The next Search makes its own.
      const next = yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        return Option.isSome(taken) && Option.isSome(taken.value.held) ? "lent the retired one" : "makes its own"
      }))
      assert.strictEqual(next, "makes its own")
    }))

  it.effect("lends no waiting Session whose browser was just retired, though the keeper's watch of it has not run", () =>
    Effect.gen(function*() {
      const kept = yield* keeper({ watchLate: true })
      yield* searchWith(kept, { keep: true })
      // Retired, and a Search takes at once, before the keeper's watch of that browser has run.
      yield* kept.retireBrowser(1)
      const next = yield* Effect.scoped(Effect.gen(function*() {
        const taken = yield* kept.take("bing", undefined)
        return Option.isSome(taken) && Option.isSome(taken.value.held) ? "lent the retired one" : "makes its own"
      }))
      assert.strictEqual(next, "makes its own")
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("closes the Session it holds for another country, and the Search for this one makes its own", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true, country: france })
      assert.strictEqual(yield* searchWith(kept, { keep: true, country: germany }), 2)
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true, country: germany }), 2)
    }))

  it.effect("keeps a Session for each backend apart", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true }, "bing")
      yield* searchWith(kept, { keep: true }, "duckduckgo")
      assert.strictEqual(yield* searchWith(kept, { keep: true }, "bing"), 1)
      assert.strictEqual(yield* searchWith(kept, { keep: true }, "duckduckgo"), 2)
    }))

  it.effect("lends a second Search at once nothing while the first holds the Session, or is still making it", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* Effect.scoped(Effect.gen(function*() {
        const first = yield* kept.take("bing", undefined)
        // The first has made nothing yet.
        assert.strictEqual(yield* searchWith(kept, { keep: true }), "none")
        if (Option.isSome(first)) {
          yield* first.value.adopt(yield* kept.make(undefined))
          assert.strictEqual(yield* searchWith(kept, { keep: true }), "none")
          yield* first.value.keep
        }
      }))
      yield* settle
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 1)
      assert.strictEqual(kept.lent.made.length, 1)
    }))

  it.effect("closes a held Session a Search took and never used, and holds nothing for one that made none", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      assert.strictEqual(yield* searchWith(kept, { keep: true, uses: false }), "not used")
      yield* searchWith(kept, { keep: true })
      // Nothing is given back unused: a Search that took the held Session and did not keep it closes it.
      assert.strictEqual(yield* searchWith(kept, { keep: true, uses: false }), "not used")
      assert.deepStrictEqual(kept.lent.refreshed, [])
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a held Session whose readying fails, as when its browser has gone, and keeps the one its Search makes in its place", () =>
    Effect.gen(function*() {
      const failing = { on: false }
      const kept = yield* keeper({ failing })
      yield* searchWith(kept, { keep: true })
      failing.on = true
      // As the Fetch does: the readying fails, and it makes a Fresh Session, which it hands over.
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = Option.getOrThrow(yield* kept.take("bing", undefined))
        const held = Option.getOrThrow(taken.held)
        assert.isTrue(Exit.isFailure(yield* Effect.exit(held.ready(kept.count))))
        yield* taken.adopt(yield* kept.make(undefined))
        yield* taken.keep
      }))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
      failing.on = false
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a held Session whose readying its Search stops waiting for", () =>
    Effect.gen(function*() {
      const refreshGate = Latch.makeUnsafe(true)
      const kept = yield* keeper({ refreshGate })
      yield* searchWith(kept, { keep: true })
      yield* Latch.close(refreshGate)
      const waiting = yield* searchWith(kept, { keep: true }).pipe(Effect.forkChild)
      yield* settle
      yield* Fiber.interrupt(waiting)
      yield* settle
      assert.strictEqual(kept.lent.stopped, 1)
      assert.deepStrictEqual(kept.lent.closed, [1])
      yield* Latch.open(refreshGate)
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session handed over after its Search gave its Session back, as a Fetch stopped at its own time hands it late", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      const late = yield* Effect.scoped(Effect.map(kept.take("bing", undefined), Option.getOrThrow))
      yield* late.adopt(yield* kept.make(undefined))
      yield* settle
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a held Session a Search took, though the Search is stopped as it takes it", () =>
    Effect.gen(function*() {
      const kept = yield* keeper()
      yield* searchWith(kept, { keep: true })
      // The Search is stopped at its first reading of the clock, as it takes the Session.
      const base = yield* Clock.Clock
      let readings = 0
      const stopping = withMonotonicTime(base, () => {
        readings++
        if (readings === 1) Fiber.getCurrent()?.interruptUnsafe()
        return base.monotonicTimeNanosUnsafe()
      })
      const stopped = yield* Effect.scoped(kept.take("bing", undefined)).pipe(
        Effect.provideService(Clock.Clock, stopping),
        Effect.forkChild
      )
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(stopped)))
      yield* settle
      // Not kept, so closed: nothing is given back unused.
      assert.deepStrictEqual(kept.lent.closed, [1])
      assert.strictEqual(yield* searchWith(kept, { keep: true }), 2)
    }))

  it.effect("closes a Session a Search gave back, though the keeper's scope closes before that close has run", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const kept = yield* keeper().pipe(Scope.provide(scope))
      yield* searchWith(kept, { keep: true })
      // A Search readies the kept Session and does not keep it: its close is queued in the keeper's scope, which
      // closes at once, before the queued close has run.
      yield* Effect.scoped(Effect.gen(function*() {
        const taken = Option.getOrThrow(yield* kept.take("bing", undefined))
        yield* Option.getOrThrow(taken.held).ready(kept.count)
      }))
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("closes a Session a Search gives back once the keeper's scope has begun to close, before the keeper's own finalizer runs", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const kept = yield* keeper().pipe(Scope.provide(scope))
      yield* searchWith(kept, { keep: true })
      // A finalizer of the same scope added after the keeper's, which runs first and holds the scope's close, as
      // the Engine's other parts do as it stops.
      const others = Latch.makeUnsafe(false)
      yield* Scope.addFinalizer(scope, others.await)
      // A Search holds the kept Session, readied, as the Engine begins to stop.
      const search = yield* Scope.make()
      const taken = Option.getOrThrow(yield* kept.take("bing", undefined).pipe(Scope.provide(search)))
      yield* Option.getOrThrow(taken.held).ready(kept.count)
      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* settle
      // The Search ends without keeping it, so it is closed, while the keeper's scope is closing.
      yield* Scope.close(search, Exit.void)
      yield* settle
      yield* Latch.open(others)
      yield* Fiber.join(stopping)
      assert.deepStrictEqual(kept.lent.closed, [1])
    }))

  it.effect("closes every Session it holds as its scope closes", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const kept = yield* keeper().pipe(Scope.provide(scope))
      yield* searchWith(kept, { keep: true }, "bing")
      yield* searchWith(kept, { keep: true }, "duckduckgo")
      yield* Scope.close(scope, Exit.void)
      yield* settle
      assert.deepStrictEqual(kept.lent.closed.toSorted((a, b) => a - b), [1, 2])
    }))
})

describe("SearchSessions.poolLender", () => {
  it.live("readies a kept Session only once the page whose close the browser answered has gone, counting that wait", () =>
    Effect.gen(function*() {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const page = { send: () => Effect.void } as unknown as Page.Page
      // The Session's open pages; the pages open beside each page as it was opened; and its browser's time.
      const open = new Set<string>()
      const beside: Array<ReadonlyArray<string>> = []
      let browserMs = 0
      const session = {
        id: "S1",
        xrioBrowser: true,
        browserRetired: Effect.never,
        browserIsRetired: Effect.succeed(false),
        transferred: Effect.succeed(0),
        browserMs: Effect.sync(() => browserMs),
        targets: Effect.sync(() => [...open].map((targetId) => ({ targetId, type: "page" }))),
        browserContext: {
          connection: {
            // The browser answers a close at once, and the page goes 50 ms of its time later, as its unload runs
            // and the driver's attachment to it ends.
            send: (_method: string, params: { readonly targetId: string }) =>
              Effect.as(
                Effect.forkDetach(Effect.andThen(
                  Effect.sleep("50 millis"),
                  Effect.sync(() => {
                    browserMs += 50
                    open.delete(params.targetId)
                  })
                )),
                { success: true }
              )
          }
        },
        openPage: Effect.sync(() => {
          beside.push([...open])
          open.add(`P${beside.length}`)
          return page
        })
      }
      // The last Search's page, still open as the next Search readies the Session.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const kept = session as unknown as Session
      yield* Effect.scoped(kept.openPage)
      const counted: Array<{ readonly browserMs: Effect.Effect<number> }> = []
      yield* Effect.scoped(
        SearchSessions.poolLender(() => "https://results.example").refresh(kept, "bing", (usage) =>
          Effect.sync(() => {
            counted.push(usage)
          }))
      )
      assert.deepStrictEqual(beside, [[], []])
      assert.deepStrictEqual(yield* Effect.forEach(counted, (usage) => usage.browserMs), [50])
    }))

  it.effect("fails a readying whose close of the last Search's page goes unanswered, whether or not the browser still lists the page", () =>
    Effect.gen(function*() {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const page = { send: () => Effect.void } as unknown as Page.Page
      // The page the Session's targets hold, and whether the browser lists it.
      const timedOut = new CdpTimeout({ method: "Target.closeTarget", timeoutMs: 30_000 })
      const readying = (listed: boolean) => {
        const session = {
          id: "S1",
          xrioBrowser: true,
          browserRetired: Effect.never,
          browserIsRetired: Effect.succeed(false),
          transferred: Effect.succeed(0),
          browserMs: Effect.succeed(0),
          targets: Effect.succeed([{ targetId: "P1", type: "page" }]),
          browserContext: {
            connection: {
              send: (method: string) =>
                method === "Target.getTargets"
                  ? Effect.succeed({ targetInfos: listed ? [{ targetId: "P1", type: "page" }] : [] })
                  : Effect.fail(timedOut)
            }
          },
          openPage: Effect.succeed(page)
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const kept = session as unknown as Session
        return Effect.scoped(
          SearchSessions.poolLender(() => "https://results.example").refresh(kept, "bing", () => Effect.void)
        )
      }
      // Neither is the browser's answer that it will not close the page, so neither is read as one: the readying
      // fails as the close did, and the Search takes a Fresh Session.
      assert.deepStrictEqual(yield* Effect.flip(readying(false)), timedOut)
      assert.deepStrictEqual(yield* Effect.flip(readying(true)), timedOut)
    }))

  it.effect("lends a kept Session again once the browser has closed its last Search's page, or no longer has it, and closes one whose page the browser refuses to close", () =>
    Effect.gen(function*() {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const page = { send: () => Effect.void } as unknown as Page.Page
      // How the stand-in browser closes a Search's page: at once as the page's scope closes, as it usually does;
      // later, the close still under way as the next Search asks for the Session, though it closes the page when
      // asked again; gone, closed at once, though the Session's targets still hold it, as they do until the driver
      // has read the page's detachment; or never, refusing every close.
      const browser: { closes: "atOnce" | "later" | "gone" | "never" } = { closes: "atOnce" }
      // Each stand-in Session, by id, with the pages its targets hold, those the browser has, and whether it was
      // closed.
      const made: Array<
        { readonly id: string; readonly open: Set<string>; readonly inBrowser: Set<string>; closed: boolean }
      > = []
      const makeSession = Effect.gen(function*() {
        const record = {
          id: `S${made.length + 1}`,
          open: new Set<string>(),
          inBrowser: new Set<string>(),
          closed: false
        }
        made.push(record)
        let pages = 0
        const scope = yield* Scope.make()
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            record.closed = true
          })
        )
        // What the lender reads of a Session of the Session Pool's.
        const session = {
          id: record.id,
          xrioBrowser: true,
          browserRetired: Effect.never,
          browserIsRetired: Effect.succeed(false),
          transferred: Effect.succeed(0),
          browserMs: Effect.succeed(0),
          targets: Effect.sync(() => [...record.open].map((targetId) => ({ targetId, type: "page" }))),
          browserContext: {
            connection: {
              // As Chromium answers: a close of a page it no longer has, and one it refuses, with the same code.
              send: (method: string, params: { readonly targetId: string }) =>
                method === "Target.getTargets"
                  ? Effect.succeed({
                    targetInfos: [...record.inBrowser].map((targetId) => ({ targetId, type: "page" }))
                  })
                  : !record.inBrowser.has(params.targetId)
                  ? Effect.fail(
                    new CdpProtocolError({ method, code: -32602, message: "No target with given id found" })
                  )
                  : browser.closes === "never"
                  ? Effect.fail(
                    new CdpProtocolError({ method, code: -32602, message: "Specified target doesn't support closing" })
                  )
                  : Effect.sync(() => {
                    record.inBrowser.delete(params.targetId)
                    record.open.delete(params.targetId)
                    return { success: true }
                  })
            }
          },
          openPage: Effect.gen(function*() {
            const targetId = `${record.id}-P${++pages}`
            record.open.add(targetId)
            record.inBrowser.add(targetId)
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (browser.closes === "atOnce" || browser.closes === "gone") record.inBrowser.delete(targetId)
                if (browser.closes === "atOnce") record.open.delete(targetId)
              })
            )
            return page
          })
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return { session: session as unknown as Session, scope }
      })
      const kept = yield* SearchSessions.make(SearchSessions.poolLender(() => "https://results.example"))
      // One Search, as its page's Fetch takes the Session: it readies the held one, or, when there is none or its
      // readying fails, makes one and hands it over; then opens its page in it, which closes as the Search ends,
      // before the Session is given back, and keeps it. The id of the Session it used.
      const search = Effect.scoped(Effect.gen(function*() {
        const taken = Option.getOrThrow(yield* kept.take("bing", undefined))
        const readied = Option.isSome(taken.held)
          ? yield* Effect.exit(taken.held.value.ready(() => Effect.void))
          : undefined
        let session: Session
        if (readied !== undefined && Exit.isSuccess(readied)) {
          session = readied.value
        } else {
          const fresh = yield* makeSession
          yield* taken.adopt(fresh)
          session = fresh.session
        }
        yield* session.openPage
        yield* taken.keep
        return session.id
      })).pipe(Effect.tap(() => settle))
      assert.strictEqual(yield* search, "S1")
      assert.strictEqual(yield* search, "S1")
      // This Search's page is still closing as the next Search comes, which the browser closes when asked again.
      browser.closes = "later"
      assert.strictEqual(yield* search, "S1")
      browser.closes = "atOnce"
      assert.strictEqual(yield* search, "S1")
      assert.deepStrictEqual(made[0]?.open, new Set())
      // This Search's page has gone as the next Search comes, though the Session's targets still hold it: the
      // browser answers its close that it has no such page, which counts as closed.
      browser.closes = "gone"
      assert.strictEqual(yield* search, "S1")
      assert.strictEqual(yield* search, "S1")
      // The driver reads the pages' detachment.
      const first = made[0]
      assert.isDefined(first)
      for (const targetId of first.open) if (!first.inBrowser.has(targetId)) first.open.delete(targetId)
      browser.closes = "atOnce"
      assert.strictEqual(yield* search, "S1")
      assert.deepStrictEqual(first.open, new Set())
      // The browser refuses to close this Search's page, and refuses again as the next Search asks it to: that
      // Search takes a Fresh Session, and the kept one is closed.
      browser.closes = "never"
      assert.strictEqual(yield* search, "S1")
      assert.strictEqual(yield* search, "S2")
      browser.closes = "atOnce"
      assert.deepStrictEqual(made.map(({ closed, id }) => ({ id, closed })), [
        { id: "S1", closed: true },
        { id: "S2", closed: false }
      ])
      assert.strictEqual(yield* search, "S2")
    }))
})
