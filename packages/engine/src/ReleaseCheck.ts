// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The release check: an Engine that runs reads the release list at most once
 * a day, and warns while it names a security build newer than the browser
 * the Engine runs, or, for a browser this release of `xrio` is not made for,
 * one that it is. Given `autoUpdate`, it hands it a newer build to install.
 */
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  type FileSystem,
  Layer,
  Option,
  type Path,
  Ref,
  Schema
} from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { ReleaseCheckState } from "xrio-contract"
import * as ReleaseList from "./ReleaseList.ts"
import { runnableBuilds, SessionPool } from "./SessionPool.ts"
import { failedLocked, lockWait, reasonOf, retryingOnLock, StateDirectory, Storage } from "./Storage.ts"
import * as VerifiedLists from "./VerifiedLists.ts"

/**
 * A newer build the check hands `ReleaseCheckOptions.autoUpdate` to
 * install: the newest newer security build this release runs, whose
 * download can be installed, of the list this release goes by.
 */
export interface Update {
  /** The build's version. */
  readonly version: string
  /**
   * The build's identifier, as the list's record of it gives it, where it
   * does: so that a rebuild of the version installed is told from it.
   */
  readonly build: string | undefined
  /** The version of the browser the Engine runs, which it replaces. */
  readonly replaces: string
  /**
   * Where the build is a rebuild of the version the Engine runs
   * (`ReleaseList.Next`'s `Rebuild`), the identifier of the build it runs,
   * which the rebuild replaces; none for a build of another version.
   */
  readonly replacesBuild: string | undefined
  /** The list that names it, its signature verified by a key this release trusts. */
  readonly list: ReleaseList.ReleaseList
  /** The list's URL, which its download's URL is read against. */
  readonly listUrl: URL
  /** The platform its download is for, as the check compared the list for it. */
  readonly platform: string
  /**
   * The claim of the day's read it is handed under, whichever Engine made
   * it: a build is handed once for each claim at most, which an installer
   * that keeps its attempts can hold across Engines.
   */
  readonly claim: number
  /**
   * The key of the list whose claim that is (`VerifiedLists.keyOf`): each
   * list read on a state directory has claims of its own.
   */
  readonly listKey: string
}

/**
 * How the Engine checks for a newer build. `R` is what `autoUpdate` needs:
 * by default the state directory as the Engine's Storage opened it, which
 * the check's Layer gives it (`layer`); `run` takes it given already.
 */
export interface ReleaseCheckOptions<R = StateDirectory> {
  /** The release list to read. */
  readonly list: ReleaseList.ReleaseListUrl
  /**
   * Installs a newer build the list names, where `autoUpdate` is on. After
   * each turn of the check that does not fail, it is handed the build
   * `ReleaseList.nextBuild` chooses for the Engine's browser from the list
   * this release goes by, where that build replaces the browser, is newer
   * than it, as a later version or a rebuild of its own, and its download can
   * be installed (`Update`): once for each claim of the day's read at most,
   * which this Engine holds, and which the claim `Update` carries lets an
   * installer hold across Engines, so that an install that failed is tried
   * again at the first day's claim after it has ended, and never for a list
   * no key this release trusts verifies, since none is kept; and never while
   * an install it was handed still runs. It gives the version of the build it
   * made the default, or found the default, where that build stands for the
   * one handed, as new, one this release runs, and not a build of its
   * version that the list puts after it (`ReleaseList.standsFor`), whoever
   * installed it, or none, which the check's warning says, as done, from then
   * on. It runs beside the check's turns, so that the next claim comes when
   * it is due however long it takes. An Engine that closes interrupts it,
   * and so does the check's end once Storage finds a newer Engine's version
   * of the database (`run`), with no warning: a newer release's Engine on the
   * state directory checks for itself. What
   * it did, or why it did nothing, is its own to say; a failure of it is
   * warned of, and the check goes on. It may need the state directory as
   * the Engine's Storage opened it, which the check gives it, to keep there
   * which builds it began under a claim.
   */
  readonly autoUpdate?: ((update: Update) => Effect.Effect<string | undefined, never, R>) | undefined
}

/** The browser the Engine runs, as the check compares it with the list. */
export interface RunningBrowser {
  /** Whether it is Xrio Browser, the only browser the list's builds replace. */
  readonly xrioBrowser: boolean
  /** Its version, such as `156.0.8078.80`. */
  readonly version: string
  /**
   * Its build's identifier, as its archive's file gives it
   * (`SessionPool.browserBuild`), where it does, so that a rebuild of its
   * version on the list is told from it; none for any other browser. It is
   * the pool's first browser's, as its version is: a later browser of
   * another build is not compared, as the contract's `EngineBrowser` says.
   */
  readonly build: string | undefined
  /**
   * Which builds this release of `xrio` runs, as `SessionPool.runnableBuilds`
   * says. A build it does not run needs the release made for it.
   */
  readonly runnable: ReleaseList.Runnable
}

/** The least time between two reads of one list, by any Engine on the state directory: a day. */
export const interval = Duration.days(1)

/**
 * How long a closing Engine waits for the list's answer to its own read, or
 * for another Engine's read it was waiting for to be kept, so that a short run,
 * such as one `xrio fetch`, tells and keeps what the list answers. The grace
 * is for the answer: what its own read brought is then kept, and its claim
 * after it, writes the Engine's stop waits for as for any other of the
 * Engine's.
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
  read_claim: Schema.NullOr(Schema.Int)
}))

/** What the state directory holds of the day of the list whose key is `key`: its last claim, and the claim last kept. */
const knownOf = (sql: Storage["Service"]["sql"], key: string) =>
  sql`SELECT checked_at, read_claim FROM release_checks WHERE list = ${key}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Known)),
    Effect.map(([row]) => row)
  )

/**
 * What `verified`, a list read from `list`, names for `platform`, as this
 * release, which reads `personaSchema`, judges its downloads
 * (`ReleaseList.foundIn`), if there is a list.
 */
const foundOf = (
  verified: Option.Option<ReleaseList.Verified>,
  list: ReleaseList.ReleaseListUrl,
  platform: string,
  personaSchema: number | undefined
): ReleaseList.Found | undefined =>
  Option.getOrUndefined(
    Option.map(verified, (read) => ReleaseList.foundIn(read.list, new URL(list), platform, personaSchema))
  )

/** The release of `xrio` that `next`, a build this release is not made for, needs, in words. */
const releaseWords = (next: Extract<ReleaseList.Next, { readonly _tag: "NeedsRelease" }>) => {
  const release = ReleaseList.releaseNeeded(next)
  return release === undefined
    ? "the release of xrio made for it"
    : release === "earlier"
    ? "an earlier release of xrio"
    : "a newer release of xrio"
}

/**
 * The warning of what `found`, the list's security builds for this platform,
 * name for `browser`, as `ReleaseList.nextBuild` chooses: the newest newer
 * build this release runs, which replaces it, naming `xrio browser update`
 * only when the update can install its download. For a browser this release
 * is not made for, the newest build it is made for, of any version, and,
 * where the newest security build on the list newer than the browser is not
 * that one, that newest one too, with the release it needs, so that the build
 * this release is made for hides no newer fix, whether it is earlier or newer
 * than the browser. Otherwise the newest newer build of all, as needing the
 * release of `xrio` made for it, by `ReleaseList.needsRelease`: a newer one
 * for a build of a later major version than this release is made for, or of
 * its major version with a library in a later Persona schema than it reads,
 * and an earlier one for a build of an earlier major version or schema; or,
 * where that version cannot be told, the release made for it, with no
 * direction. With no newer build, a rebuild of the browser's own version in
 * a Persona schema this release does not read is told the same way, by both
 * builds' identifiers. Each is `newer`, of a build newer than the browser,
 * but the last, of a build this release is made for that is not newer than
 * the browser it is not made for, which is `notMadeFor` (`ReleaseCheckState`).
 * Where `autoUpdate` said, for the build chosen, which build it made the
 * default (`installed`), that is said, as done, in place of the update: what
 * the default is now, which a later install may have changed, is
 * `xrio browser path`'s to say.
 */
const warningOf = (found: ReleaseList.Found, browser: RunningBrowser, installed: Installed | undefined) => {
  const next = ReleaseList.nextBuild(found, browser, browser.runnable)
  if (next === undefined) return undefined
  const { version } = next
  if (next._tag === "NeedsRelease") {
    // A rebuild of the browser's own version, in a Persona schema this release does not read, is told by both builds.
    const rebuild = "rebuild" in next ? next.rebuild : undefined
    const text = rebuild === undefined
      ? `A newer security build of Xrio Browser, ${version}, is available for ${releaseWords(next)}: this Engine runs `
        + browser.version
      : `A newer security build of Xrio Browser ${version}, its build ${rebuild.build}, is available for `
        + `${releaseWords(next)}: this Engine runs its build ${rebuild.replaces}`
    return { state: "newer", version, text } as const
  }
  // The list says its library's Persona schema, which this release reads; whether its entries pass this release's
  // checks only its archive shows, which the update reads before it installs anything where Sessions present
  // Personas.
  const installs = installed?.handed === handedKey(next)
    ? `, and Xrio Browser ${installed.current} was made the default for the Engines that start after it: xrio `
      + "browser path names the default now"
    : next.installable
    ? ", and xrio browser update installs it where this release can use its Persona library"
    : ""
  // For a browser this release is not made for, the newest fix on the list, where it is not the build that
  // replaces the browser, whether that build is earlier or newer: so that the build this release is made for
  // hides no newer fix.
  const newer = ReleaseList.runs(browser.runnable, browser.version)
    ? undefined
    : ReleaseList.newestNewer(found, browser.version)
  if (newer !== undefined && newer !== version) {
    // Led by the newer fix, whose version the warning's field gives.
    const text = `A newer security build of Xrio Browser, ${newer}, is available for `
      + `${
        releaseWords(ReleaseList.needsRelease(newer, browser.runnable, found))
      }: this Engine runs ${browser.version}, `
      + `which this release of xrio is not made for, and the security build ${version} is one it is made for`
      + installs
    return { state: "newer", version: newer, text } as const
  }
  // A rebuild of the browser's own version, which only the builds' identifiers tell apart.
  if (next._tag === "Rebuild") {
    const text = `A newer security build of Xrio Browser ${version}, its build ${next.build}, is available: this `
      + `Engine runs its build ${next.replaces}${installs}`
    return { state: "newer", version, text } as const
  }
  if (ReleaseList.isNewer(version, browser.version)) {
    const text = `A newer security build of Xrio Browser, ${version}, is available: this Engine runs ${browser.version}`
      + installs
    return { state: "newer", version, text } as const
  }
  const text = `This Engine runs Xrio Browser ${browser.version}, which this release of xrio is not made for: the `
    + `security build ${version} is one it is made for${installs}`
  return { state: "notMadeFor", version, text } as const
}

/** Warns of a list read that is not used, as of any list the check cannot read. */
const unread = (reason: string) =>
  Effect.logWarning("The release check could not read the release list").pipe(Effect.annotateLogs({ reason }))

/**
 * What a read brought, to be kept with its claim: the list, its signature
 * verified, or none when it could not be read or was refused.
 */
interface Unkept {
  readonly claim: number
  readonly read: Option.Option<ReleaseList.Verified>
}

/**
 * What one write of an `Unkept` did: why its list was refused, if it was,
 * and how the write of its claim failed, if it did.
 */
interface Kept {
  readonly refusal: string | undefined
  readonly failed: Option.Option<SqlError | Schema.SchemaError>
}

/**
 * What is left to keep of `unkept` once its write did `kept`: nothing, once
 * its claim is kept; otherwise its claim, with its list unless that list was
 * refused, which is never held.
 */
const leftOf = (unkept: Unkept, { failed, refusal }: Kept): Option.Option<Unkept> =>
  Option.isNone(failed)
    ? Option.none()
    : Option.some(refusal === undefined ? unkept : { claim: unkept.claim, read: Option.none() })

/**
 * The key of `next`, a build handed to `autoUpdate`, by which it is handed
 * once for each claim: its version and its identifier joined by a space, the
 * identifier empty where the list gives none, so that a rebuild of a version
 * handed already is handed too. It is compared whole and read nowhere else.
 */
const handedKey = (next: { readonly version: string; readonly build: string | undefined }) =>
  `${next.version} ${next.build ?? ""}`

/** What `autoUpdate` said of a build it was handed: the build it found or made the default in its place. */
interface Installed {
  /** The build handed, by its key (`handedKey`). */
  readonly handed: string
  /** The version of the build made the default, which stands for it. */
  readonly current: string
}

/**
 * What one turn leaves the next, held by `run` across them, a failed turn's
 * included: the warning in force while a read is under way or not yet kept,
 * a result read and not yet kept, and the claim whose read this Engine
 * waits for, if any. With them rides `report`, which no turn changes, so
 * that every call of `warnOf` that takes what was carried reaches it.
 */
interface Carried {
  warned: string | undefined
  unkept: Option.Option<Unkept>
  waitingFor: Option.Option<number>
  /**
   * The claim of the day's read `autoUpdate` was last handed a build under,
   * and every build handed under it, so that one build is handed once for
   * each claim at most.
   */
  handed: { readonly claim: number; readonly builds: Set<string> } | undefined
  /** Whether an install `autoUpdate` was handed still runs, while which it is handed nothing more. */
  installing: boolean
  /** What `autoUpdate` last said of the build it made or found the default, which the warning says. */
  installed: Installed | undefined
  /** Tells what the check has found as it warns of it (`ReleaseCheckStatus`). */
  readonly report: (state: ReleaseCheckState) => Effect.Effect<void>
}

/**
 * Warns of the build `ReleaseList.nextBuild` chooses from `found` for
 * `browser` (`warningOf`), unless that is the warning in force, and makes it
 * so; and reports what it found, `current`, or `newer` or `notMadeFor` with
 * that warning.
 * With no builds known, as before any read is kept, it does neither.
 */
const warnOf = (found: ReleaseList.Found | undefined, browser: RunningBrowser, carried: Carried) =>
  Effect.suspend(() => {
    if (found === undefined) return Effect.void
    const warning = warningOf(found, browser, carried.installed)
    const reported = carried.report(
      warning === undefined
        ? { state: "current" }
        : { state: warning.state, version: warning.version, warning: warning.text }
    )
    if (warning === undefined || warning.text === carried.warned) return reported
    return Effect.andThen(reported, Effect.logWarning(warning.text)).pipe(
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
 * The Engine that claims it reads the list and keeps it
 * (`VerifiedLists.keepNewer`), then the claim it came of, then warns of the
 * list this release goes by. A result the database refuses, as while another
 * Engine holds its lock, it holds, warns from, and tries to keep at its next
 * turn, `pendingLook` later, with no request; refused again, the turn fails,
 * and `run` waits as it does for any failure of the database, holding the
 * result still. A list that cannot be read, or that is earlier than the list
 * this release goes by (`VerifiedLists.refusalOf`), as the turn looked
 * before the read, or before or after it keeps it, is warned of, and that
 * list stands. Should the Engine close meanwhile, it waits up to
 * `closingGrace` for the read to end, keeps it, and tells it; with nothing
 * read by then, the list kept before is told.
 *
 * Each look goes by the list this release goes by
 * (`VerifiedLists.newestKept`): the greatest kept for its own keys, once it
 * has raised them to the list read last where its keys verify that, checked
 * again with its own keys and its downloads judged by its own rules,
 * whichever Engine read it. A look with nothing to raise takes no lock; one
 * that raises waits for another Engine's lock as any write does
 * (`Storage.lockWait`).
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
  /**
   * Keeps `unkept`: the list, unless it is earlier than the list this
   * release goes by, as when another Engine kept a later one meanwhile
   * (`VerifiedLists.keepNewer`), which is warned of; then the claim, only as
   * its own, which a clock moved back by a day can take over. The claim's
   * write comes after the list's, so that a claim found kept always has its
   * list kept. Gives why the list was refused, if it was, and how the
   * claim's write failed, if it did (`Kept`), which leaves the refusal, and
   * the list kept, standing. A failure of the list's write, where nothing
   * refuses the read, fails it, with the claim not written.
   */
  const keep = ({ claim, read }: Unkept) =>
    Effect.gen(function*() {
      const refusal = Option.isSome(read) ? yield* VerifiedLists.keepNewer(list, read.value) : undefined
      const failed = yield* sql`UPDATE release_checks SET read_claim = checked_at
        WHERE list = ${key} AND checked_at = ${claim}`.pipe(
        Effect.as(Option.none<SqlError>()),
        Effect.catch((error) => Effect.succeed(Option.some(error)))
      )
      return { refusal, failed } satisfies Kept
    }).pipe(Effect.tap(({ refusal }) => refusal === undefined ? Effect.void : unread(refusal)))
  /**
   * Keeps `unkept`, or holds what is left of it to keep at the next turn
   * (`leftOf`), with a warning, when the database refuses it, and gives
   * whether its list was refused for a later one kept meanwhile (`keep`).
   */
  const keepOrHold = (unkept: Unkept) =>
    keep(unkept).pipe(
      Effect.catch((error) => Effect.succeed<Kept>({ refusal: undefined, failed: Option.some(error) })),
      Effect.tap((kept) =>
        Effect.andThen(
          Option.match(kept.failed, {
            onNone: () => Effect.void,
            onSome: (error) =>
              Effect.logWarning("The release check could not keep what it read yet, and keeps it at its next turn")
                .pipe(Effect.annotateLogs({ reason: reasonOf(error) }))
          }),
          Effect.sync(() => {
            carried.unkept = leftOf(unkept, kept)
          })
        )
      ),
      Effect.map(({ refusal }) => refusal !== undefined)
    )
  const known = knownOf(sql, key)
  // A result held from an earlier turn, kept whole once begun: a refusal now fails the turn, so that `run`
  // waits longer each time, holding what is left of it.
  const held = carried.unkept
  if (Option.isSome(held)) {
    const kept = yield* Effect.uninterruptible(keep(held.value))
    carried.unkept = leftOf(held.value, kept)
    if (Option.isSome(kept.failed)) return yield* Effect.fail(kept.failed.value)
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
  // After the claim's row, so that a claim found kept has its list kept too.
  const kept = yield* VerifiedLists.newestKept(list)
  // None where no list is known yet, of which nothing is told.
  const before = foundOf(kept, list, platform, browser.runnable.personaSchema)
  /** What this Engine tells of a read: what it names, or what the list kept before names where it read nothing. */
  const toldOf = (read: Option.Option<ReleaseList.Verified>) =>
    Option.isSome(read) ? foundOf(read, list, platform, browser.runnable.personaSchema) : before
  /**
   * What is told once `read` has been kept or held, and its claim written
   * (`keepOrHold`), from one more look at what this release goes by, with no
   * lock (`VerifiedLists.newest`): the list read, where it was not refused
   * and is not earlier than what is kept now; otherwise what is kept now,
   * which another Engine may have kept while this one read and wrote, or,
   * where nothing is kept, the list kept before. A read held because its
   * write failed is told so too, once that look finds nothing later. Where
   * the look fails, nothing new is told. A list another Engine keeps after
   * that look is told at the next one: some look always comes last.
   */
  const toldAfter = (read: Option.Option<ReleaseList.Verified>, refused: boolean) =>
    VerifiedLists.newest(list).pipe(
      Effect.map((keptNow) =>
        Option.isSome(read) && !refused && VerifiedLists.refusalOf(read.value, keptNow) === undefined
          ? toldOf(read)
          : foundOf(keptNow, list, platform, browser.runnable.personaSchema) ?? before
      ),
      Effect.orElseSucceed(() => undefined)
    )
  // Made only when the row shows one is due, so that a turn that can send nothing makes no claim, and warns
  // from what was read before while the database refuses writes, once the first look has raised this release's
  // keys' lists, or given up waiting for the lock to (`VerifiedLists.newestKept`). The same rule is the
  // statement's WHERE, which decides between Engines that find a claim due at once: change both together.
  const due = earlier === undefined || now - earlier.checked_at >= claimApartMs
    || earlier.checked_at - now >= Duration.toMillis(interval)
  /**
   * What its own read brought within the grace, as the Engine closes, if
   * anything: kept, and told, or, where a later list kept meanwhile refused
   * it, that list (`toldAfter`). A database that fails as the Engine closes
   * leaves what was read not kept, and tells nothing new where it cannot be
   * read either.
   */
  const ownReadAsItCloses = (reading: Fiber.Fiber<Option.Option<ReleaseList.Verified>>) =>
    Fiber.await(reading).pipe(
      Effect.timeoutOption(closingGrace),
      Effect.map((ended) =>
        Option.flatMap(ended, (exit) => Exit.isSuccess(exit) ? exit.value : Option.none<ReleaseList.Verified>())
      ),
      Effect.flatMap((read) =>
        (Option.isNone(read) ? Effect.succeed(false) : keep({ claim: now, read }).pipe(
          Effect.map(({ refusal }) => refusal !== undefined),
          Effect.orElseSucceed(() => false)
        )).pipe(Effect.flatMap((refused) => toldAfter(read, refused)))
      ),
      Effect.flatMap((found) => warnOf(found, browser, carried)),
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
        Effect.tapError(() => warnOf(before, browser, carried))
      )
      if (claimed.length === 0) return false
      carried.waitingFor = Option.none()
      const reading = yield* Effect.forkDetach(
        ReleaseList.read(list).pipe(
          // Refused where it is earlier than the list kept, which a list served again would otherwise hide.
          Effect.flatMap((read) => {
            const earlierThanKept = VerifiedLists.refusalOf(read, kept)
            return earlierThanKept === undefined
              ? Effect.succeed(Option.some(read))
              : Effect.fail(new ReleaseList.ReleaseUnavailable({ reason: earlierThanKept }))
          }),
          Effect.catchTag("ReleaseUnavailable", (error) => Effect.as(unread(error.reason), Option.none()))
        )
      )
      const read = yield* restore(Fiber.join(reading)).pipe(Effect.onInterrupt(() => ownReadAsItCloses(reading)))
      // Told once kept, or held, so that a close after the keep still tells it; or, where a later list another Engine
      // kept meanwhile refused it, the list this release goes by.
      const refused = yield* keepOrHold({ claim: now, read })
      yield* warnOf(yield* toldAfter(read, refused), browser, carried)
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
  // After the row, as at the first look.
  const found = due
    ? foundOf(yield* VerifiedLists.newestKept(list), list, platform, browser.runnable.personaSchema)
    : before
  yield* warnOf(found ?? before, browser, carried)
  if (pending) return Duration.toMillis(pendingLook)
  // Nothing more to wait for, and the next day's warning is given again.
  carried.waitingFor = Option.none()
  carried.warned = undefined
  return Math.max(0, Math.min(claimApartMs, lastClaim + claimApartMs - after))
})

/**
 * What a closing Engine does while another's read, of the claim `claim`, is
 * under way: it looks every `closingLook`, for up to `closingGrace`, and
 * warns of that read's result once it is kept. Each look reads, which the
 * database's log lets through another Engine's lock, behind this Engine's
 * own last statements; but the look that finds the result kept also raises
 * this release's keys' lists to the list read last where its keys verify
 * that (`VerifiedLists.newestKept`), which waits for another Engine's lock
 * as any write does, up to `Storage.lockWait`, and so can end past the
 * grace.
 */
const lookAsItCloses = Effect.fn("ReleaseCheck.lookAsItCloses")(
  function*(
    list: ReleaseList.ReleaseListUrl,
    claim: number,
    browser: RunningBrowser,
    platform: string,
    carried: Carried
  ) {
    const { sql } = yield* Storage
    const looks = Math.ceil(Duration.toMillis(closingGrace) / Duration.toMillis(closingLook))
    let kept = false
    for (let tries = 0; tries < looks && !kept; tries++) {
      yield* Effect.sleep(closingLook)
      const row = yield* knownOf(sql, VerifiedLists.keyOf(list))
      kept = row?.read_claim === claim
      if (kept) {
        yield* warnOf(
          foundOf(yield* VerifiedLists.newestKept(list), list, platform, browser.runnable.personaSchema),
          browser,
          carried
        )
      }
    }
  },
  // A database that fails as the Engine closes leaves the warning to the next Engine.
  (effect) => Effect.ignore(effect)
)

/**
 * Hands `autoUpdate` the build it installs (`ReleaseCheckOptions.autoUpdate`)
 * of the list this release goes by for `list` (`VerifiedLists.newest`), a
 * look that writes nothing and takes no lock: the build
 * `ReleaseList.nextBuild` chooses for `browser`, where it replaces it, is
 * newer than it, and its download can be installed, unless `carried` has
 * handed it under the last claim of the day's read, which the row of the
 * list gives, whichever Engine made it. So a turn while another Engine's
 * read is under way, and the turns after it under the same claim, hand each
 * build once between them, whichever list names it, and the next day's
 * claim hands it again. Where `autoUpdate` says which build it made, or
 * found, the default in its place, the warning says so, as done, from then
 * on (`warningOf`), told from a new look at the list this release goes by
 * once the install has ended, since a turn beside it may have told of a
 * later list, and nothing new where that look fails. A look that fails hands
 * nothing, and the next turn looks again.
 */
const handUpdate = Effect.fn("ReleaseCheck.handUpdate")(function*(
  list: ReleaseList.ReleaseListUrl,
  browser: RunningBrowser,
  platform: string,
  autoUpdate: (update: Update) => Effect.Effect<string | undefined>,
  carried: Carried
) {
  const { sql } = yield* Storage
  const looked = yield* Effect.all([knownOf(sql, VerifiedLists.keyOf(list)), VerifiedLists.newest(list)]).pipe(
    Effect.option
  )
  if (Option.isNone(looked)) return
  const [row, kept] = looked.value
  if (row === undefined || Option.isNone(kept)) return
  const listUrl = new URL(list)
  const found = ReleaseList.foundIn(kept.value.list, listUrl, platform, browser.runnable.personaSchema)
  const next = ReleaseList.nextBuild(found, browser, browser.runnable)
  // A newer build, or a rebuild of the browser's own version, that the update can install.
  if (next === undefined || next._tag === "NeedsRelease" || !next.installable) return
  if (next._tag === "Replaces" && !ReleaseList.isNewer(next.version, browser.version)) return
  const claim = row.checked_at
  const handed = carried.handed?.claim === claim ? carried.handed.builds : new Set<string>()
  const key = handedKey(next)
  if (handed.has(key)) return
  handed.add(key)
  carried.handed = { claim, builds: handed }
  const current = yield* autoUpdate({
    version: next.version,
    build: next.build,
    replaces: browser.version,
    replacesBuild: next._tag === "Rebuild" ? next.replaces : undefined,
    list: kept.value.list,
    listUrl,
    platform,
    claim,
    listKey: VerifiedLists.keyOf(list)
  })
  if (current === undefined) return
  carried.installed = { handed: key, current }
  // From a new look, since turns ran beside the install and may have told of a later list; where it fails,
  // nothing new is told, and the next turn tells it.
  const now = yield* VerifiedLists.newest(list).pipe(
    Effect.map((keptNow) => foundOf(keptNow, list, platform, browser.runnable.personaSchema)),
    Effect.orElseSucceed(() => undefined)
  )
  yield* warnOf(now, browser, carried)
})

/** Whether the check reads the list for `browser`: Xrio Browser, whose version is four whole numbers. */
const reads = (browser: Pick<RunningBrowser, "xrioBrowser" | "version">) =>
  browser.xrioBrowser && Schema.is(ReleaseList.BuildVersion)(browser.version)

/**
 * What the check has found before it has read anything, for `browser`
 * (`ReleaseCheckStatus`): `notRead` for a browser it reads the list for,
 * and `off` for any other (`reads`).
 */
export const startingState = (browser: Pick<RunningBrowser, "xrioBrowser" | "version">): ReleaseCheckState => ({
  state: reads(browser) ? "notRead" : "off"
})

/**
 * The check, for as long as it runs, a `turn` at a time. A database that
 * fails, as when another Engine holds its lock past the wait, is warned of,
 * and tried again after `firstRetry`, doubled after each failure in a row up
 * to `interval`, so that it never stops the Engine and stops the check for
 * no longer than a day; a result read and not yet kept is kept first then.
 * An Engine that closes while it waits for another's read looks for that
 * read's result for `closingGrace`. For any browser but Xrio Browser it
 * reads nothing, and so for one whose version is not four whole numbers
 * (`ReleaseList.BuildVersion`), which it could not compare with a build's,
 * nor name in a warning `GET /v1/engine` gives (`reads`). It ends after the
 * turn in which Storage finds a newer Engine's version of the database
 * (`Storage.Newer`), its wait cut short by the finding: each statement it
 * would run from then on is refused, and it would only warn of that again.
 * With `options.autoUpdate`, each turn that ends hands it the build it
 * installs, if any (`handUpdate`), unless an install it was handed still
 * runs, beside the turns that follow, which a close interrupts; a failure
 * of it, a defect included, is warned of, and the check goes on.
 */
export const run = Effect.fn("ReleaseCheck.run")(
  function*(
    options: ReleaseCheckOptions<never>,
    browser: RunningBrowser,
    platform: string,
    report: (state: ReleaseCheckState) => Effect.Effect<void> = () => Effect.void
  ) {
    if (!browser.xrioBrowser) {
      return yield* Effect.logDebug("No release check: the browser is not Xrio Browser")
    }
    if (!reads(browser)) {
      return yield* Effect.logWarning("No release check: the browser does not report its version as four whole numbers")
    }
    const { newer } = yield* Storage
    const key = VerifiedLists.keyOf(options.list)
    let failures = 0
    const carried: Carried = {
      warned: undefined,
      unkept: Option.none(),
      waitingFor: Option.none(),
      handed: undefined,
      installing: false,
      installed: undefined,
      report
    }
    const { autoUpdate } = options
    // After a turn that ended, which has kept what it read, beside the turns that follow, one at a time: so that the
    // next claim comes when it is due however long an install takes. Anything but a close that ends it, a defect
    // included, is warned of, so that the check goes on whatever the install does. A child of the check, which a
    // close interrupts.
    const handed = autoUpdate === undefined
      ? Effect.void
      : Effect.suspend(() => {
        if (carried.installing) return Effect.void
        carried.installing = true
        return Effect.forkChild(
          handUpdate(options.list, browser, platform, autoUpdate, carried).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("autoUpdate failed, and the release check goes on", cause)
            ),
            Effect.ensuring(Effect.sync(() => {
              carried.installing = false
            }))
          )
        )
      })
    // A close while another Engine's read is under way looks for its result, whether it comes during the
    // wait between turns or during a turn's own reads of the database.
    const othersReadAsItCloses = Effect.suspend(() =>
      Option.match(carried.waitingFor, {
        onNone: () => Effect.void,
        onSome: (claim) => lookAsItCloses(options.list, claim, browser, platform, carried)
      })
    )
    const once = Effect.gen(function*() {
      const ended = yield* turn(key, options.list, browser, platform, carried).pipe(
        Effect.map((waitMs) => {
          failures = 0
          return { waitMs, ended: true }
        }),
        Effect.catch((error) => {
          const retryMs = Math.min(Duration.toMillis(interval), Duration.toMillis(firstRetry) * 2 ** failures)
          failures += 1
          return Effect.as(
            Effect.logWarning("The release check could not use its database, and tries again later").pipe(
              Effect.annotateLogs({ reason: reasonOf(error), retryInMs: retryMs })
            ),
            { waitMs: retryMs, ended: false }
          )
        })
      )
      if (ended.ended) yield* handed
      yield* Effect.raceFirst(Effect.sleep(Duration.millis(ended.waitMs)), Effect.asVoid(newer.found))
    })
    const turns = Effect.gen(function*() {
      while (Option.isNone(yield* newer.foundNow)) yield* once
    })
    // Around the whole loop, so that no step between two turns is without it.
    return yield* turns.pipe(Effect.onInterrupt(() => othersReadAsItCloses))
  }
)

/**
 * What the Engine's release check has found, as the Engine warns of it, for
 * `GET /v1/engine` (`ReleaseCheckState`): `off` where the check is off or
 * reads nothing for the browser (`reads`), `notRead` until a read of the
 * list is known, as the row of an earlier read or this Engine's own, and
 * then `current`, or the warning in force, as `newer` for a build newer
 * than the browser or `notMadeFor` for one that is not (`warningOf`). A read
 * that fails leaves it as it was.
 */
export class ReleaseCheckStatus extends Context.Service<ReleaseCheckStatus, {
  readonly current: Effect.Effect<ReleaseCheckState>
}>()("xrio/engine/ReleaseCheckStatus") {}

/**
 * Which builds this release runs, as `xrio browser update` asks it
 * (`runnableBuilds`). Where its own Persona library cannot be read, that is
 * warned of, and no build is taken as runnable.
 */
export const runnableOrNone = Effect.fn("ReleaseCheck.runnableOrNone")(function*() {
  return yield* runnableBuilds().pipe(
    Effect.catch((error) =>
      Effect.as(
        Effect.logWarning("The release check could not read the Persona library, and names no build runnable").pipe(
          // Without what the decoder said of the file, which a log, kept or exported by whoever runs the Engine,
          // leaves out.
          Effect.annotateLogs({ reason: `${error.entry}: ${error.reason}` })
        ),
        { madeFor: undefined, personaSchema: undefined }
      )
    )
  )
})

/**
 * The check as a Layer: it runs in the background, beside the Engine, from
 * once its browser has started until the Layer closes, comparing the list
 * with that browser on this machine's platform, by which builds this release
 * can run (`SessionPool.runnableBuilds`). Closing it cancels a claim still
 * waiting for its connection or between its tries, spending nothing, and
 * lets one past its last checkpoint finish and its request start, as the
 * Engine's stop waits for a statement it has begun. It then waits up to
 * `closingGrace` for a read under way, and keeps what the Engine's own read
 * brought, which can wait for the database's lock. It gives what the check
 * has found (`ReleaseCheckStatus`): `notRead` until a read is known, for a
 * browser it reads the list for, and `off` for another, which it reads
 * nothing for (`reads`). It stops as the Engine stops writing (`run`).
 * It gives `autoUpdate` the state directory as Storage opened it.
 */
export const layer = (
  options: ReleaseCheckOptions
): Layer.Layer<
  ReleaseCheckStatus,
  never,
  SessionPool | Storage | StateDirectory | FileSystem.FileSystem | Path.Path
> =>
  Layer.effect(
    ReleaseCheckStatus,
    Effect.gen(function*() {
      const pool = yield* SessionPool
      const stateDirectory = yield* StateDirectory
      const { autoUpdate } = options
      const found = yield* Ref.make(startingState({ xrioBrowser: pool.xrioBrowser, version: pool.browserVersion }))
      const runnable = yield* runnableOrNone()
      yield* Effect.forkScoped(
        run(
          {
            list: options.list,
            autoUpdate: autoUpdate === undefined
              ? undefined
              : (update) => autoUpdate(update).pipe(Effect.provideService(StateDirectory, stateDirectory))
          },
          { xrioBrowser: pool.xrioBrowser, version: pool.browserVersion, build: pool.browserBuild, runnable },
          ReleaseList.thisPlatform(),
          (state) => Ref.set(found, state)
        )
      )
      return ReleaseCheckStatus.of({ current: Ref.get(found) })
    })
  )

/** The status of an Engine whose release check is off, which reads no list. */
export const statusOff: Layer.Layer<ReleaseCheckStatus> = Layer.succeed(
  ReleaseCheckStatus,
  ReleaseCheckStatus.of({ current: Effect.succeed({ state: "off" }) })
)
