// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release check: an Engine that runs reads the release list at most once
 * a day, and warns while it names a security build newer than the browser
 * the Engine runs.
 */
import { Clock, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import * as ReleaseList from "./ReleaseList.ts"
import { SessionPool } from "./SessionPool.ts"
import { failedLocked, lockWait, reasonOf, retryingOnLock, Storage } from "./Storage.ts"

/** How the Engine checks for a newer build. */
export interface ReleaseCheckOptions {
  /** The release list to read. */
  readonly list: ReleaseList.ReleaseListUrl
}

/** The browser the Engine runs, as the check compares it with the list. */
export interface RunningBrowser {
  /** Whether it is Xrio Browser, the only browser the list's builds replace. */
  readonly xrioBrowser: boolean
  /** Its version, such as `156.0.8078.80`. */
  readonly version: string
  /**
   * Whether this release of `xrio` runs that one version alone, as where
   * Sessions present Personas, whose library is for one exact version: any
   * other build then needs the release made for it.
   */
  readonly runsOneVersion: boolean
}

/** The least time between two reads of one list, by any Engine on the state directory: a day. */
export const interval = Duration.days(1)

/**
 * How long a closing Engine waits for the list's answer to its own read, or
 * for another Engine's read it was waiting for to be kept, so that a short run,
 * such as one `xrio fetch`, tells and keeps what the list answers. The grace
 * is for the answer: what its own read brought is then kept in one write,
 * which the Engine's stop waits for as for any other write of the Engine's.
 * The day's one request is spent when it leaves: an answer that comes after
 * the grace is not read, and an Engine that runs longer reads the list the
 * next day.
 */
export const closingGrace = Duration.seconds(2)

/** How often an Engine looks again while a read is under way or its result is not yet kept. */
const pendingLook = Duration.seconds(5)

/** How often a closing Engine looks for another's read within `closingGrace`. */
const closingLook = Duration.millis(250)

const lockWaitMs = Duration.toMillis(lockWait)

/**
 * The least time between two claims of one list: a day, and the database's
 * longest wait for its lock, since a claim's time is read before its
 * statement waits for the lock. So the day runs from the claim: one claim,
 * and one request, in any day, as the Engine's clock reads it, however long
 * a claim waits. A request leaves a little after its claim, by its wait for
 * this Engine's connection to the database and by its connect, so two
 * requests can come those few seconds closer than a day.
 */
const claimApartMs = Duration.toMillis(interval) + lockWaitMs

/**
 * A margin past which an Engine that waits for another's read takes it as
 * stopped, from the read's claim: the answer's two waits, the claim's and
 * its result's waits for the lock, one more turn for a result whose write
 * was refused and kept at its Engine's next, and a second such turn as a
 * margin. A read whose result is kept later still counts, but an Engine
 * that stopped waiting for it learns of it only at its next read, a day
 * later.
 */
const readMarginMs = 2 * Duration.toMillis(ReleaseList.defaultMaxWait) + 2 * lockWaitMs
  + 2 * (Duration.toMillis(pendingLook) + lockWaitMs)

/**
 * Whether the claim of `row` is a read under way at `at`: its result not yet
 * kept, and `readMarginMs` not yet past since it was claimed.
 */
const underWayAt = (row: { readonly checked_at: number; readonly read_claim: number | null }, at: number) =>
  row.read_claim !== row.checked_at && at < row.checked_at + readMarginMs

/** The first wait after the database fails, doubled after each failure in a row, up to `interval`. */
const firstRetry = Duration.minutes(1)

const Claimed = Schema.Array(Schema.Struct({ checked_at: Schema.Int }))

const Known = Schema.Array(Schema.Struct({
  checked_at: Schema.Int,
  read_claim: Schema.NullOr(Schema.Int),
  security_versions: Schema.NullOr(Schema.fromJsonString(Schema.Array(ReleaseList.BuildVersion)))
}))

/** What the state directory holds of the list whose day is `key`: its last claim, the claim last kept, and its builds. */
const knownOf = (sql: Storage["Service"]["sql"], key: string) =>
  sql`SELECT checked_at, read_claim, security_versions FROM release_checks WHERE list = ${key}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Known)),
    Effect.map(([row]) => row)
  )

/**
 * The list as its request asks for it, the key of its day: its origin, its
 * path and its query, as Node sends them, without a fragment, which no
 * request sends, nor a lone `?`, which Node drops; so that two ways of
 * writing one request share one day.
 */
const keyOf = (list: ReleaseList.ReleaseListUrl) => {
  const url = new URL(list)
  return `${url.origin}${url.pathname}${url.search}`
}

/**
 * The warning of what `versions`, the list's security builds for this
 * platform, name newer than `browser`: the newest of its major version, when
 * this release runs it, as one that replaces it; and otherwise the newest of
 * all, of a later major version if there is one, as needing a newer release
 * of `xrio`, as any build of a later major version does, and any other build
 * does for a browser this release runs one version of alone.
 */
const warningOf = (versions: ReadonlyArray<string>, browser: RunningBrowser) => {
  const { laterMajor, sameMajor } = ReleaseList.newerThan(versions, browser.version)
  const replaces = sameMajor !== undefined && !browser.runsOneVersion
  const version = replaces ? sameMajor : laterMajor ?? sameMajor
  if (version === undefined) return undefined
  const text = !replaces
    ? `A newer security build of Xrio Browser, ${version}, is available for a newer release of xrio: this Engine `
      + `runs ${browser.version}`
    : `A newer security build of Xrio Browser, ${version}, is available: this Engine runs ${browser.version}`
  return { version, text }
}

/** What a read brought, to be kept under its claim: the list's security builds, or none when it could not be read. */
interface Unkept {
  readonly claim: number
  readonly versions: Option.Option<ReadonlyArray<string>>
}

/**
 * What one turn leaves the next, held by `run` across them, a failed turn's
 * included: the warning in force while a read is under way or not yet kept,
 * a result read and not yet kept, and the claim whose read this Engine
 * waits for, if any.
 */
interface Carried {
  warned: string | undefined
  unkept: Option.Option<Unkept>
  waitingFor: Option.Option<number>
}

/** Warns of what `versions` name newer than `browser`, unless that is the warning in force, and makes it so. */
const warnOfNewer = (versions: ReadonlyArray<string>, browser: RunningBrowser, carried: Carried) =>
  Effect.suspend(() => {
    const warning = warningOf(versions, browser)
    if (warning === undefined || warning.text === carried.warned) return Effect.void
    return Effect.logWarning(warning.text).pipe(
      Effect.annotateLogs({ version: warning.version, runningVersion: browser.version }),
      Effect.tap(() =>
        Effect.sync(() => {
          carried.warned = warning.text
        })
      )
    )
  })

/**
 * One turn of the check, and how long to wait for the next.
 *
 * It claims the day's read of the list, in one statement, when no Engine on
 * the state directory has claimed it within `claimApartMs`, so that the
 * Engines there claim it once a day at most between them, as their clocks
 * read, whenever each starts and whatever their clocks read within a day of
 * each other; each claim sends one request. A last claim a day or more ahead
 * of now, as after a clock moved back that far, is due again.
 *
 * The Engine that claims it reads the list, warns of what it names as soon
 * as it has read it, and keeps it, with the claim it came of, in one write.
 * A result the database refuses, as while another Engine holds its lock, it
 * holds, warns from, and tries to keep at its next turn, `pendingLook` later,
 * with no request; refused again, the turn fails, and `run` waits as it
 * does for any failure of the database, holding the result still. A list
 * that cannot be read is warned of, and the builds read before stand. Should
 * the Engine close meanwhile, it waits up to `closingGrace` for the read to
 * end, tells it, and keeps it in one write; with nothing read by then, the
 * builds read before are told.
 *
 * An Engine that finds another's read under way warns at once of what was
 * read before, and looks again every `pendingLook` until that read is kept
 * or `readMarginMs` has passed, then warns again only if it names another
 * build. Each Engine then waits until the next claim is due.
 */
const turn = Effect.fn("ReleaseCheck.turn")(function*(
  key: string,
  list: ReleaseList.ReleaseListUrl,
  browser: RunningBrowser,
  platform: string,
  carried: Carried
) {
  const { sql } = yield* Storage
  // Only under its own claim, which a clock moved back by a day can take over.
  const keep = ({ claim, versions }: Unkept) =>
    sql`UPDATE release_checks SET read_claim = checked_at,
      security_versions = coalesce(${Option.getOrNull(Option.map(versions, (found) => JSON.stringify(found)))},
        security_versions)
      WHERE list = ${key} AND checked_at = ${claim}`
  /** Keeps `read`, or holds it to keep at the next turn, with a warning, when the database refuses it. */
  const keepOrHold = (read: Unkept) =>
    keep(read).pipe(
      Effect.as(Option.none<Unkept>()),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("The release check could not keep what it read yet, and keeps it at its next turn").pipe(
            Effect.annotateLogs({ reason: reasonOf(error) })
          ),
          Option.some(read)
        )
      ),
      Effect.tap((held) =>
        Effect.sync(() => {
          carried.unkept = held
        })
      )
    )
  const known = knownOf(sql, key)
  // A result held from an earlier turn, kept whole once begun: a refusal now fails the turn, so that `run`
  // waits longer each time.
  const held = carried.unkept
  if (Option.isSome(held)) {
    yield* Effect.uninterruptible(keep(held.value))
    carried.unkept = Option.none()
  }
  /**
   * A look at the row, which a close can interrupt, and what it finds of
   * another Engine's read under way at `at`, recorded in the same step, so
   * that a close from the moment the look has ended looks for that read's
   * result.
   */
  const lookAndRecord = (at: number) =>
    Effect.uninterruptibleMask((restore) =>
      restore(known).pipe(
        Effect.tap((row) =>
          Effect.sync(() => {
            if (row !== undefined && underWayAt(row, at)) carried.waitingFor = Option.some(row.checked_at)
          })
        )
      )
    )
  const now = yield* Clock.currentTimeMillis
  const earlier = yield* lookAndRecord(now)
  const before = earlier?.security_versions ?? []
  // Made only when the row shows one is due, so that a turn that can send nothing makes no claim, and warns
  // from what was read before while the database refuses writes. The same rule is the statement's WHERE,
  // which decides between Engines that find a claim due at once: change both together.
  const due = earlier === undefined || now - earlier.checked_at >= claimApartMs
    || earlier.checked_at - now >= Duration.toMillis(interval)
  /** What its own read brought within the grace, as the Engine closes, if anything: told, and kept in one write. */
  const ownReadAsItCloses = (reading: Fiber.Fiber<Option.Option<ReadonlyArray<string>>>) =>
    Fiber.await(reading).pipe(
      Effect.timeoutOption(closingGrace),
      Effect.map((ended) =>
        Option.flatMap(ended, (exit) => Exit.isSuccess(exit) ? exit.value : Option.none<ReadonlyArray<string>>())
      ),
      Effect.tap((versions) => warnOfNewer(Option.getOrElse(versions, () => before), browser, carried)),
      Effect.tap((versions) => Option.isSome(versions) ? Effect.ignore(keep({ claim: now, versions })) : Effect.void),
      Effect.andThen(Fiber.interrupt(reading))
    )
  // The claim, the read's start and its handler for a close run as one, so that no close falls between a
  // claim and its read, or between the read and its handler. A close while the claim waits for its
  // connection, between its tries, or until its last checkpoint just before its statement, spends nothing.
  // After that checkpoint, only the wait for the list's answer can be interrupted, and a close then tells
  // and keeps what it brings within the grace. Once read, it is told and kept whole: the Engine's stop waits
  // for those writes as for any other.
  const readOwn = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      if (!due) return false
      // The claim waits for this Engine's connection to the database, which it reserves, in a wait a close
      // cancels, spending nothing; a last checkpoint, just before the statement, cancels a close that came
      // meanwhile. From the statement on, the claim and its request start as one step: a claim a close could
      // still cancel after its statement ran would spend the day's one check and send nothing. The statement
      // runs on the reserved connection rather than through the client's own path, which would wait for the
      // connection with interruption off: so it has a span of its own here, takes none of the client's row
      // transforms, which Storage sets none of, and is tried again, below, while another Engine holds the lock.
      const statement = sql`INSERT INTO release_checks (list, checked_at) VALUES (${key}, ${now})
        ON CONFLICT (list) DO UPDATE SET checked_at = excluded.checked_at
        WHERE excluded.checked_at - checked_at >= ${claimApartMs}
          OR checked_at - excluded.checked_at >= ${Duration.toMillis(interval)}
        RETURNING checked_at`
      const [text, parameters] = statement.compile()
      // One try: the connection reserved, in a wait a close cancels; nothing more once the wait for another
      // Engine's lock has ended meanwhile (`inTime`); then the last checkpoint, and the statement. Tried again
      // while that lock refuses it, by Storage's own rule for its writes, to which the region's `restore` is
      // given so that a close cancels its pauses between tries too. A refused try writes nothing, so a close
      // among the tries spends nothing either.
      const claimed = yield* retryingOnLock<ReadonlyArray<unknown>, SqlError, never>(
        (inTime) =>
          Effect.scoped(
            Effect.flatMap(
              restore(sql.reserve),
              (connection) =>
                Effect.andThen(
                  inTime,
                  Effect.andThen(restore(Effect.void), connection.execute(text, parameters, undefined))
                )
            )
          ),
        failedLocked,
        restore
      ).pipe(
        Effect.withSpan("ReleaseCheck.claim"),
        Effect.flatMap(Schema.decodeUnknownEffect(Claimed)),
        // A claim the database refuses fails the turn, so that `run` waits; what was read before is told first.
        Effect.tapError(() => warnOfNewer(before, browser, carried))
      )
      if (claimed.length === 0) return false
      carried.waitingFor = Option.none()
      const reading = yield* Effect.forkDetach(
        ReleaseList.read(list).pipe(
          Effect.map((found) => Option.some(ReleaseList.securityVersions(found, platform))),
          Effect.catchTag("ReleaseUnavailable", (error) =>
            Effect.as(
              Effect.logWarning("The release check could not read the release list").pipe(
                Effect.annotateLogs({ reason: error.reason })
              ),
              Option.none()
            ))
        )
      )
      const versions = yield* restore(Fiber.join(reading)).pipe(Effect.onInterrupt(() => ownReadAsItCloses(reading)))
      yield* warnOfNewer(Option.getOrElse(versions, () => before), browser, carried)
      yield* keepOrHold({ claim: now, versions })
      return true
    })
  )
  if (readOwn && Option.isSome(carried.unkept)) return Duration.toMillis(pendingLook)
  // Read again only when this turn changed the row, or another Engine claimed it first, whose read it then
  // records as it looks; otherwise the one look stands.
  const after = yield* Clock.currentTimeMillis
  const row = !due ? earlier : readOwn ? yield* known : yield* lookAndRecord(after)
  const lastClaim = row?.checked_at ?? now
  // Another Engine's read under way, as the look that gave `row` found it and recorded it.
  const pending = !readOwn && row !== undefined && underWayAt(row, due ? after : now)
  yield* warnOfNewer(row?.security_versions ?? before, browser, carried)
  if (pending) return Duration.toMillis(pendingLook)
  // Nothing more to wait for, and the next day's warning is given again.
  carried.waitingFor = Option.none()
  carried.warned = undefined
  return Math.max(0, Math.min(claimApartMs, lastClaim + claimApartMs - after))
})

/**
 * What a closing Engine does while another's read, of the claim `claim`, is
 * under way: it looks every `closingLook`, for up to `closingGrace`, and
 * warns of that read's result once it is kept. Each look is a read, which
 * the database's log lets through another Engine's lock, behind this
 * Engine's own last statements.
 */
const lookAsItCloses = Effect.fn("ReleaseCheck.lookAsItCloses")(
  function*(key: string, claim: number, browser: RunningBrowser, carried: Carried) {
    const { sql } = yield* Storage
    const looks = Math.ceil(Duration.toMillis(closingGrace) / Duration.toMillis(closingLook))
    let kept = false
    for (let tries = 0; tries < looks && !kept; tries++) {
      yield* Effect.sleep(closingLook)
      const row = yield* knownOf(sql, key)
      kept = row?.read_claim === claim
      if (kept) yield* warnOfNewer(row?.security_versions ?? [], browser, carried)
    }
  },
  // A database that fails as the Engine closes leaves the warning to the next Engine.
  (effect) => Effect.ignore(effect)
)

/**
 * The check, for as long as it runs, a `turn` at a time. A database that
 * fails, as when another Engine holds its lock past the wait, is warned of,
 * and tried again after `firstRetry`, doubled after each failure in a row up
 * to `interval`, so that it never stops the Engine and stops the check for
 * no longer than a day; a result read and not yet kept is kept first then.
 * An Engine that closes while it waits for another's read looks for that
 * read's result for `closingGrace`. For any browser but Xrio Browser it
 * reads nothing.
 */
export const run = Effect.fn("ReleaseCheck.run")(
  function*(options: ReleaseCheckOptions, browser: RunningBrowser, platform: string) {
    if (!browser.xrioBrowser) {
      return yield* Effect.logDebug("No release check: the browser is not Xrio Browser")
    }
    const key = keyOf(options.list)
    let failures = 0
    const carried: Carried = { warned: undefined, unkept: Option.none(), waitingFor: Option.none() }
    // A close while another Engine's read is under way looks for its result, whether it comes during the
    // wait between turns or during a turn's own reads of the database.
    const othersReadAsItCloses = Effect.suspend(() =>
      Option.match(carried.waitingFor, {
        onNone: () => Effect.void,
        onSome: (claim) => lookAsItCloses(key, claim, browser, carried)
      })
    )
    const once = Effect.gen(function*() {
      const waitMs = yield* turn(key, options.list, browser, platform, carried).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            failures = 0
          })
        ),
        Effect.catch((error) => {
          const retryMs = Math.min(Duration.toMillis(interval), Duration.toMillis(firstRetry) * 2 ** failures)
          failures += 1
          return Effect.as(
            Effect.logWarning("The release check could not use its database, and tries again later").pipe(
              Effect.annotateLogs({ reason: reasonOf(error), retryInMs: retryMs })
            ),
            retryMs
          )
        })
      )
      yield* Effect.sleep(Duration.millis(waitMs))
    })
    // Around the whole loop, so that no step between two turns is without it.
    return yield* Effect.forever(once).pipe(Effect.onInterrupt(() => othersReadAsItCloses))
  }
)

/**
 * The check as a Layer: it runs in the background, beside the Engine, from
 * once its browser has started until the Layer closes, comparing the list
 * with that browser on this machine's platform. A pool whose Sessions
 * present Personas runs its browser's one version alone. Closing it cancels a
 * claim still waiting for its connection or between its tries, spending
 * nothing, and lets one past its last checkpoint finish and its request
 * start, as the Engine's stop waits for a statement it has begun. It then
 * waits up to `closingGrace` for a read under way, and keeps what the
 * Engine's own read brought in one write, which can wait for the database's
 * lock.
 */
export const layer = (options: ReleaseCheckOptions): Layer.Layer<never, never, SessionPool | Storage> =>
  Layer.effectDiscard(Effect.gen(function*() {
    const pool = yield* SessionPool
    yield* Effect.forkScoped(
      run(
        options,
        { xrioBrowser: pool.xrioBrowser, version: pool.browserVersion, runsOneVersion: pool.presentsPersonas },
        ReleaseList.thisPlatform()
      )
    )
  }))
