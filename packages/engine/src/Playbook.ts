// SPDX-License-Identifier: AGPL-3.0-only
import { Clock, Context, Duration, Effect, Layer, Random, Schema } from "effect"
import { SqlError } from "effect/sql/SqlError"
import { ResolvedMode, Verdict } from "xrio-contract"
import * as Site from "./Site.ts"
import {
  type Floor,
  holdsRemoval,
  isLocked,
  keptBesideRemoval,
  reasonOf,
  Storage,
  untilNewer,
  writtenBytesOfRemoval,
  writtenBytesOfScatteredRows,
  writtenBytesOfValue
} from "./Storage.ts"

/**
 * How many of a Site's latest attempts in each Mode its Playbook keeps and
 * learns from: older ones are forgotten, so a Site that changes what it
 * serves is learned again within this many attempts.
 */
export const attemptsKept = 20

/**
 * How many of a Site's latest `attemptsKept` attempts in `http` Mode must
 * have succeeded for `auto` to start its requests there, those that let it
 * (`FetchRequest.httpInAuto`): 90% of them. Until a Site has that many,
 * `auto` starts in `headless`, where a page that needs its scripts to show
 * its content still has it.
 */
export const succeededToStartInHttp = Math.ceil(attemptsKept * 0.9)

/**
 * The fewest characters of text a page read in `http` Mode must show for its
 * attempt to count as a success there. A page whose content its scripts build
 * is often sent as a shell that shows a line or two, a title, a notice to
 * turn JavaScript on, or nothing, and its Verdict is `ok` once it shows a
 * word and is read as no block; counted as a success, it would start the
 * Site's requests in `http`, where they would return that shell. A site's own
 * page in `http` that a browser shows the same, an article, a listing or a
 * search's results, shows more. A page this short in a browser Mode is what
 * the browser shows, so it counts there as its Verdict says, and so does a
 * page every Mode shows alike: a PDF, read from its bytes, and plain text or
 * JSON, which a browser shows as its text.
 */
export const fewestCharactersInHttp = 500

/**
 * The Modes `auto` runs in, cheapest first: a request starts in one, and the
 * Retry Rules' `escalate` moves it to the next. The Fetcher leaves `headed`
 * out where a headed browser's windows would open on the user's screen.
 */
export const autoModes = ["http", "headless", "headed"] as const satisfies ReadonlyArray<ResolvedMode>

const Milliseconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Characters = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * How many of a Site's latest pages scored for an early answer its Playbook
 * keeps (`EarlyRead`), as many as `attemptsKept` keeps of its attempts in a
 * Mode: a Site that changes what it serves is learned again within this many
 * pages.
 */
export const earlyReadsKept = 20

/**
 * The share of the browser's read an early read must hold for it to have
 * held the page: half, the bar the early answers' score was measured
 * against.
 */
export const heldCoverage = 0.5

const Coverage = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

/**
 * One page of a Site whose early answer was scored (`completeReadsInAuto`),
 * as its Playbook learns from it: how much of the browser's read of the page
 * its early read held, or nothing when the Engine never had both reads, as
 * for a page answered early, whose browser read never came, or one whose
 * browser read did not end `ok`.
 */
export const EarlyRead = Schema.Struct({
  site: Site.Site,
  /**
   * The share of the 5-word runs of the browser's read of the page that the
   * early read of its served document holds, from 0 to 1.
   */
  coverage: Schema.optionalKey(Coverage)
})
export type EarlyRead = typeof EarlyRead.Type

/**
 * Taken when a page's early read is scored (`Playbooks.markScored`), and
 * carried to its recording (`Playbooks.recordEarlyRead`), however long the
 * Engine then takes to set the two reads against each other: how many resets
 * this Engine had made by then, so that a reset of the Site after it keeps
 * the page from teaching the Site; and its number among the pages this
 * Engine has scored, which orders the Site's pages, so that the latest
 * `earlyReadsKept` scored are the ones kept, whichever is recorded first,
 * with no time of the page's kept.
 */
export interface EarlyReadMark {
  readonly resets: number
  readonly scored: number
}

/** How a Site's early reads held, over the latest `earlyReadsKept` pages scored there. */
export interface EarlyReadRecord {
  /** How many pages were scored, up to `earlyReadsKept`. */
  readonly scored: number
  /** How many of them have a known coverage (`EarlyRead.coverage`). */
  readonly known: number
  /** How many of those held at least `heldCoverage` of the browser's read. */
  readonly held: number
  /** The mean and the lowest of the known coverages, when there is one. */
  readonly coverage: { readonly mean: number; readonly lowest: number } | undefined
}

/** One attempt at a page, as its Site's Playbook learns from it. */
export const Attempt = Schema.Struct({
  site: Site.Site,
  /** The Mode the attempt ran in. */
  mode: ResolvedMode,
  /** How the attempt ended. */
  verdict: Verdict,
  /**
   * How many characters of text the attempt's page shows, as Content counts
   * them (`PageSignals.characters`): an attempt in `http` whose page shows
   * fewer than `fewestCharactersInHttp` is no success. Without it the Verdict
   * alone counts, as for a page every Mode shows alike, a PDF, plain text or
   * JSON read as `http` reads a body; for an attempt that ended in a failure
   * rather than with a page, recorded `error` or `timeout`, whatever it
   * inspected before, since the count is taken only from an attempt's page;
   * and for an attempt kept before Playbooks kept the count. An attempt
   * whose page loaded and says only that it failed, also recorded `error`,
   * keeps its page's count, which decides nothing: its Verdict is no success
   * whatever the page shows. A refusal served as something that is no page,
   * as an image, is inspected as a page that shows nothing, and counts 0, as
   * a block it is no success either way.
   */
  shownCharacters: Schema.optionalKey(Characters),
  /**
   * When the attempt's page was first a block and then replaced itself with
   * a page that was not, as a check in the browser does once it passes: how
   * long that took, from the block's Verdict to the new page's.
   */
  clearedAfterMs: Schema.optionalKey(Milliseconds)
})
export type Attempt = typeof Attempt.Type

/** How a Site's attempts in one Mode ended, over the latest `attemptsKept` of them. */
export interface ModeRecord {
  /** How many attempts there were, up to `attemptsKept`. */
  readonly attempts: number
  /**
   * How many of them succeeded: their Verdict `ok`, and in `http`, a page
   * that shows at least `fewestCharactersInHttp` characters, or one kept
   * without a count (`Attempt.shownCharacters`), which its Verdict alone
   * decides.
   */
  readonly succeeded: number
  /** `succeeded` as a share of `attempts`, from 0 to 1. */
  readonly successRate: number
}

/** How long a Site's checks took to clear, over the attempts its Playbook keeps. */
export interface CheckClearance {
  /** How many of the attempts met a check that cleared. */
  readonly cleared: number
  /** The middle of their times, or the mean of the two middle ones, which may have a fraction. */
  readonly medianMs: number
  /** The longest of their times. */
  readonly longestMs: number
}

/** What the Engine has learned works for a Site, from its own attempts there. */
export interface Playbook {
  readonly site: Site.Site
  /** The Mode its settings pin the Site's attempts to start in, if they pin one. */
  readonly pinnedMode: ResolvedMode | undefined
  /** How its attempts in each Mode ended; a Mode it has no attempts in is left out. */
  readonly modes: Partial<Record<ResolvedMode, ModeRecord>>
  /** How long its checks took to clear, when one did. */
  readonly checks: CheckClearance | undefined
  /** How its early reads held, when a page of it was scored for an early answer. */
  readonly earlyReads: EarlyReadRecord | undefined
}

/**
 * A Playbook could not be read or changed: its storage failed, or an attempt
 * was not one it can keep, such as one cleared after a negative time.
 */
export class PlaybookFailed extends Schema.TaggedError<PlaybookFailed>()("PlaybookFailed", {
  reason: Schema.String,
  /**
   * Whether Storage gave up on the work for a lock: another connection's, at
   * the end of its wait, or, under a `CurrentLockCutoff`, this Engine's
   * connection, which the work got only after that cutoff.
   */
  locked: Schema.optional(Schema.Boolean)
}) {}

/**
 * The Mode each pinned Site's attempts are to start in, by Site, such as
 * `{ "example.com": "headless" }`: a request in `auto` starts there, whatever
 * the Site's attempts taught, and is never sent to a cheaper Mode to probe
 * it. A pin to `http` is the Engine operator's own choice of `http` for the
 * Site, so it holds for a request that does not let `auto` read a page in
 * `http` (`FetchRequest.httpInAuto`) too. A pin to `headed` starts there on
 * every operating system, as a request in `headed` does: on macOS and Windows
 * its windows open on the user's screen, and on Linux without Xvfb its
 * request is refused, though `auto` itself escalates to `headed` only on
 * Linux with Xvfb.
 */
export const PinnedModes = Schema.Record(Site.Site, ResolvedMode)
export type PinnedModes = typeof PinnedModes.Type

/** The pinned Modes as settings give them, checked as the Playbooks start. */
export type PinnedModesSettings = typeof PinnedModes.Encoded

// How long a Site's Playbook is kept after its latest attempt by default:
// 30 days, long enough for a Site fetched every few weeks to keep what it
// taught, short enough that the Playbooks do not keep every site the user
// ever fetched.
const defaultForgetAfterMs = 30 * 24 * 60 * 60 * 1_000

// One request in 20 probes a cheaper Mode: often enough that a Site that
// comes to serve `http` is learned within a few hundred requests, rarely
// enough that a Site that does not costs one or two more requests in 20, as
// a probe that falls short escalates to `headless` at once, or after one
// new Session in `http` for a refusal, or one new exit there for an
// `error`, as the default rules order.
const defaultProbeShare = 1 / 20

/** How the Playbooks learn and forget. */
export const PlaybookSettings = Schema.Struct({
  /** The Mode each pinned Site's attempts are to start in, by Site; none by default. */
  pinnedModes: PinnedModes.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /**
   * How long a Site's Playbook is kept after its latest attempt: 30 days by
   * default. A Site with no attempt for this long is to be forgotten, every
   * attempt at it deleted from Storage, by the next look of an Engine, which
   * looks as it starts and once a minute while it runs, and is learned again
   * from its next attempts as a new one is. With 0, a Site is to be
   * forgotten by the first look after its attempt. Under the Engine's floor
   * of free space, a look whose removal's log the file system could not
   * hold, beside the room kept for the pages running, the cache's files
   * being written, what a checkpoint still owes the database and the part
   * of the floor kept there, waits for a later one, keeping the Site
   * meanwhile.
   */
  forgetAfterMs: Schema.Natural.pipe(Schema.withDecodingDefault(Effect.succeed(defaultForgetAfterMs))),
  /**
   * The share of a Site's requests in `auto` that let it read the page in
   * `http` (`FetchRequest.httpInAuto`), from 0 to 1, that start in the
   * Mode just cheaper than the one its Playbook expects to succeed, so that
   * the Playbook keeps learning how that Mode does there: 1 in 20 by default.
   * A request in `auto` that does not let it never probes.
   * A Site that comes to serve `http` is learned that way, and a request
   * whose probe fails escalates as its Retry Rules say. With 0, no request
   * probes; with 1, every one does. A pinned Site is never probed.
   */
  probeShare: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(defaultProbeShare))
  )
})

/** The Playbooks' settings as settings give them, each one left out taking its default. */
export type PlaybookSettingsInput = typeof PlaybookSettings.Encoded

/** The Playbooks' settings cannot be used. */
export class InvalidPlaybookSettings extends Schema.TaggedError<InvalidPlaybookSettings>()("InvalidPlaybookSettings", {
  reason: Schema.String
}) {}

/**
 * The Mode a Site's Playbook expects to succeed: its pinned Mode, if it has
 * one, and otherwise `http` when at least `succeededToStartInHttp` of its
 * latest attempts there succeeded (`ModeRecord.succeeded`), and `headless`
 * when not. It never learns to expect `headed`, which `auto` reaches only by
 * escalating, or by a pin, so a Site that needs it takes its attempts in
 * `headless` first: no measurement yet tells which Sites need it often
 * enough to start there.
 */
export const expectedMode = (playbook: Playbook): ResolvedMode => {
  const { modes, pinnedMode } = playbook
  if (pinnedMode !== undefined) return pinnedMode
  return (modes.http?.succeeded ?? 0) >= succeededToStartInHttp ? "http" : "headless"
}

/**
 * The Mode a request in `auto` starts in: the one its Site's Playbook expects
 * to succeed, or, when the request `probes`, the Mode just cheaper than it,
 * if there is one. A pinned Site is never probed.
 */
export const startingMode = (playbook: Playbook, probes: boolean): ResolvedMode => {
  const expected = expectedMode(playbook)
  const cheaper = autoModes[autoModes.indexOf(expected) - 1]
  return probes && playbook.pinnedMode === undefined && cheaper !== undefined ? cheaper : expected
}

/**
 * The Playbooks: what the Engine learns, Site by Site, from its own
 * attempts, which Modes succeed there and how long its checks take to clear,
 * for `auto` to choose where an attempt starts. They are kept in the Engine's
 * Storage, on the machine that learned them, and not sent anywhere: people
 * who collect web data are rightly sensitive about anything that could
 * reveal which sites they visit. For the same reason, a Site with no attempt
 * for the settings' `forgetAfterMs` is forgotten.
 */
export class Playbooks extends Context.Service<Playbooks, {
  /**
   * Learns from one attempt, forgetting its Site's attempts in its Mode
   * beyond the latest `attemptsKept`, and keeps the Site for another
   * `forgetAfterMs` from now.
   */
  readonly record: (attempt: Attempt) => Effect.Effect<void, PlaybookFailed>
  /**
   * Learns how one page's early read held, forgetting its Site's pages
   * beyond the latest `earlyReadsKept` in the order they were scored, and keeps
   * the Site for another `forgetAfterMs` from now; unless this Engine has
   * reset the Site since the page was scored (`mark`), as while the reads
   * were rendered or set against each other, so that a page fetched before a
   * reset never teaches the Site after it.
   */
  readonly recordEarlyRead: (read: EarlyRead, mark: EarlyReadMark) => Effect.Effect<void, PlaybookFailed>
  /** The mark of a page whose early read is scored now, for its recording (`recordEarlyRead`). */
  readonly markScored: () => EarlyReadMark
  /** A Site's Playbook; one that has no attempts yet has no Modes. */
  readonly show: (site: Site.Site) => Effect.Effect<Playbook, PlaybookFailed>
  /** How a Site's early reads held (`Playbook.earlyReads`), read alone. */
  readonly earlyReads: (site: Site.Site) => Effect.Effect<EarlyReadRecord | undefined, PlaybookFailed>
  /**
   * The Mode a request in `auto` for a page of the Site starts in when it
   * lets `auto` read the page in `http` (see {@link startingMode}): a random
   * `probeShare` of its requests probe the Mode just cheaper than the one its
   * Playbook expects to succeed.
   */
  readonly startingMode: (site: Site.Site) => Effect.Effect<ResolvedMode, PlaybookFailed>
  /**
   * The Mode the settings pin the Site's attempts to start in, if they pin
   * one: read from the settings alone, without the database, so that a pin
   * to `headed` is known where the Site's attempts cannot be read, both for
   * the Fetcher's refusal of it before the cache and for where the Fetch
   * starts.
   */
  readonly pinnedMode: (site: Site.Site) => ResolvedMode | undefined
  /**
   * Forgets every attempt at a Site, how its early reads held, and when its
   * latest attempt was, so that its Playbook is learned again from scratch.
   * A pinned Mode stays, since the settings give it. Gives how many attempts
   * were forgotten, as the REST API's reset answers. A
   * recording of an attempt made before it, still waiting for another
   * Engine's lock, can land after it (`Storage.lockWait`); so can one page's
   * early read scored before it in another Engine on the same state
   * directory, which knows nothing of this Engine's resets.
   */
  readonly reset: (site: Site.Site) => Effect.Effect<number, PlaybookFailed>
}>()("xrio/engine/Playbooks") {}

const Rows = Schema.Array(Schema.Struct({
  mode: ResolvedMode,
  verdict: Verdict,
  cleared_after_ms: Schema.NullOr(Milliseconds),
  shown_characters: Schema.NullOr(Characters)
}))

/** Whether a kept attempt succeeded, as `ModeRecord.succeeded` counts it. */
const countsAsSuccess = (row: typeof Rows.Type[number]): boolean =>
  row.verdict === "ok"
  && (row.mode !== "http" || row.shown_characters === null || row.shown_characters >= fewestCharactersInHttp)

const EarlyReadRows = Schema.Array(Schema.Struct({ coverage: Schema.NullOr(Coverage) }))

const LatestScored = Schema.Array(Schema.Struct({ latest: Schema.Int }))

/** How a Site's early reads held, from the rows kept for it; none when it has none. */
const earlyReadsOf = (rows: typeof EarlyReadRows.Type): EarlyReadRecord | undefined => {
  if (rows.length === 0) return undefined
  const known = rows.flatMap((row) => row.coverage === null ? [] : [row.coverage])
  return {
    scored: rows.length,
    known: known.length,
    held: known.filter((coverage) => coverage >= heldCoverage).length,
    coverage: known.length === 0
      ? undefined
      : { mean: known.reduce((sum, each) => sum + each, 0) / known.length, lowest: Math.min(...known) }
  }
}

const Sites = Schema.Array(Schema.Struct({ site: Schema.String }))

const failed = (error: { readonly message: string }) =>
  new PlaybookFailed({ reason: reasonOf(error), locked: error instanceof SqlError && isLocked(error) })

// How often the Playbooks look for Sites to forget, from their start.
const forgetEvery = Duration.minutes(1)

// How long a Site's latest reset is kept for its early reads' recordings (`Playbooks.recordEarlyRead`): an hour, far
// past the longest a recording begun before it can wait, a Fetch's time (at most 290 s), the late recording's few
// seconds after it, and Content's reading of two pages, so that the resets of a long-running Engine are not all kept.
const resetsKeptMs = Duration.toMillis(Duration.hours(1))

// How many Sites one transaction forgets: 5, so that it removes at most 300
// attempts, `attemptsKept` in each of the three Modes for each Site, and 100
// early reads, `earlyReadsKept` for each, each a row of one Site name and a
// few small fields. The measurements below were made before Sites kept early
// reads, which add at most a third to a transaction's rows. SQLite runs a statement
// without yielding, so a look that finds many Sites, as one does 30 days
// after an upgrade gave every Site the same time, forgets them in short
// transactions, between which a Fetch's own reads and writes take their turn.
// A Site's attempts are recorded among other Sites' over time, so its rows
// lie far apart in the table, and each transaction writes table pages
// scattered across it, with each removed row overwritten. Measured so on an
// AMD EPYC 9455 in Linux, at 100,000 Sites with 60 attempts each, in the
// order the look takes them after an upgrade, a transaction of 5 Sites held
// the thread for 5.2 to 5.4 ms on average, against 107 ms at 100 Sites, in
// about the same time in all, and its longest hold was 122 to 132 ms; a hold
// over 120 ms came at every size in that order, 147 ms at 1 Site and 247 ms
// at 100. Holds that long were measured later to be waits on the disk: a sync
// of the log as a transaction commits, or of the database in SQLite's
// automatic checkpoint, which takes that long while another program writes
// heavily to the same disk, and which does not depend on the transaction's
// size. Where the Sites come in the order they were fetched, 5 Sites a
// transaction took 1.4 to 2.5 times as long in all as 100, for an average
// hold below a millisecond.
const forgetPerTransaction = 5

// The bytes of an attempt's row, or a Site's, besides its Site: its Mode,
// Verdict, times, the characters its page showed and the record's own,
// within this.
const attemptRowBytes = 64

const RowBytes = Schema.Tuple([Schema.Struct({ bytes: Schema.Number, rows: Schema.Number })])

const median = (sorted: ReadonlyArray<number>): number => {
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** A Site's Playbook from the attempts kept for it. */
const playbookOf = (
  site: Site.Site,
  pinnedMode: ResolvedMode | undefined,
  rows: typeof Rows.Type,
  earlyReadRows: typeof EarlyReadRows.Type
): Playbook => {
  const modes: Partial<Record<ResolvedMode, ModeRecord>> = {}
  for (const mode of ResolvedMode.literals) {
    const inMode = rows.filter((row) => row.mode === mode)
    if (inMode.length === 0) continue
    const succeeded = inMode.filter(countsAsSuccess).length
    modes[mode] = { attempts: inMode.length, succeeded, successRate: succeeded / inMode.length }
  }
  const cleared = rows.flatMap((row) => row.cleared_after_ms === null ? [] : [row.cleared_after_ms])
    .toSorted((a, b) => a - b)
  return {
    site,
    pinnedMode,
    modes,
    checks: cleared.length === 0
      ? undefined
      : { cleared: cleared.length, medianMs: median(cleared), longestMs: cleared[cleared.length - 1]! },
    earlyReads: earlyReadsOf(earlyReadRows)
  }
}

/**
 * Reads the settings, checking that each pinned key is a Site, as
 * `Site.ofHost` reads it: a host such as `shop.example.com` is refused with
 * its Site, which the pin must name instead, so that no pin covers more than
 * it says. A check on the record's key schema would not do: a record drops a
 * key its key schema refuses, which would ignore such a pin without a word.
 */
const checkSettings = Effect.fn("Playbooks.checkSettings")(function*(input: PlaybookSettingsInput) {
  const settings = yield* Schema.decodeEffect(PlaybookSettings)(input).pipe(
    Effect.mapError((error) => new InvalidPlaybookSettings({ reason: error.message }))
  )
  for (const key of Object.keys(settings.pinnedModes)) {
    const read = Site.named(key)
    if (read._tag === "NotASite") {
      return yield* new InvalidPlaybookSettings({
        reason: read.site === undefined ? `${key} is not a host name` : `${key} is not a Site; its Site is ${read.site}`
      })
    }
  }
  return settings
})

/**
 * Builds the Playbooks on the Engine's Storage, with its settings. Until the
 * scope closes, they look for Sites to forget once a minute, from their
 * start, and remove each one whose latest attempt is `forgetAfterMs` old or
 * older, once the file system holds the removal's log beside the room
 * `floor`, the Engine's floor of free space, keeps there for the pages
 * running, the files being written and a checkpoint's copy, if given.
 * Several Engines may share one database, each
 * forgetting by its own setting, so the shortest of theirs is the one that
 * holds, once the disk has room.
 */
export const make = Effect.fn("Playbooks.make")(function*(input: PlaybookSettingsInput = {}, floor?: Floor) {
  const { forgetAfterMs, pinnedModes: pinned, probeShare } = yield* checkSettings(input)
  const { sql, newer } = yield* Storage

  const record = Effect.fn("Playbooks.record")(function*(attempt: Attempt) {
    const { clearedAfterMs, mode, shownCharacters, site, verdict } = yield* Schema.decodeEffect(Attempt)(attempt)
    // A Site past the most a DNS name takes is no host's that can be
    // fetched: nothing is learned of it, and none of it is kept.
    if (Buffer.byteLength(site) > Site.maxSiteBytes) return
    const now = yield* Clock.currentTimeMillis
    yield* sql.withTransaction(Effect.gen(function*() {
      yield* sql`INSERT INTO playbook_attempts (site, mode, verdict, cleared_after_ms, shown_characters)
        VALUES (${site}, ${mode}, ${verdict}, ${clearedAfterMs ?? null}, ${shownCharacters ?? null})`
      // Another Engine's clock may be a little ahead: a Site's latest
      // attempt never moves back.
      yield* sql`INSERT INTO playbook_sites (site, last_attempt_at) VALUES (${site}, ${now})
        ON CONFLICT (site) DO UPDATE SET last_attempt_at = max(last_attempt_at, excluded.last_attempt_at)`
      yield* sql`DELETE FROM playbook_attempts WHERE site = ${site} AND mode = ${mode} AND sequence NOT IN (
        SELECT sequence FROM playbook_attempts WHERE site = ${site} AND mode = ${mode}
        ORDER BY sequence DESC LIMIT ${attemptsKept}
      )`
    }))
  }, Effect.mapError(failed))

  // The resets this Engine has made, numbered from 1, each counted before its transaction begins, so that a recording
  // whose transaction reads them runs wholly before the reset's deletion or sees it; and each Site's latest reset, with
  // when it was, kept only for `resetsKeptMs`, past which no recording begun before it can still land.
  let resetsMade = 0
  const latestResets = new Map<Site.Site, { readonly number: number; readonly at: number }>()
  // The pages scored, numbered on from the highest number the database keeps, so that a page scored after a restart
  // orders after those scored before it. A database that cannot be read numbers from 0, ordering the pages kept
  // before it as later, until they leave the window.
  let scoredMade = yield* sql`SELECT COALESCE(MAX(scored), 0) AS latest FROM playbook_early_reads`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(LatestScored)),
    Effect.map(([row]) => row?.latest ?? 0),
    Effect.orElseSucceed(() => 0)
  )
  const markScored = (): EarlyReadMark => ({ resets: resetsMade, scored: ++scoredMade })

  const recordEarlyRead = Effect.fn("Playbooks.recordEarlyRead")(function*(read: EarlyRead, mark: EarlyReadMark) {
    const { coverage, site } = yield* Schema.decodeEffect(EarlyRead)(read)
    // As for an attempt: a Site no host can have is not kept.
    if (Buffer.byteLength(site) > Site.maxSiteBytes) return
    const now = yield* Clock.currentTimeMillis
    yield* sql.withTransaction(Effect.gen(function*() {
      if ((latestResets.get(site)?.number ?? 0) > mark.resets) return
      yield* sql`INSERT INTO playbook_early_reads (site, scored, coverage)
        VALUES (${site}, ${mark.scored}, ${coverage ?? null})`
      yield* sql`INSERT INTO playbook_sites (site, last_attempt_at) VALUES (${site}, ${now})
        ON CONFLICT (site) DO UPDATE SET last_attempt_at = max(last_attempt_at, excluded.last_attempt_at)`
      yield* sql`DELETE FROM playbook_early_reads WHERE site = ${site} AND sequence NOT IN (
        SELECT sequence FROM playbook_early_reads WHERE site = ${site}
          ORDER BY scored DESC, sequence DESC LIMIT ${earlyReadsKept}
      )`
    }))
  }, Effect.mapError(failed))

  const pinnedMode = (site: Site.Site): ResolvedMode | undefined =>
    Object.hasOwn(pinned, site) ? pinned[site] : undefined

  const attemptRowsOf = (site: Site.Site) =>
    sql`SELECT mode, verdict, cleared_after_ms, shown_characters FROM playbook_attempts
      WHERE site = ${site} ORDER BY sequence`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Rows)))

  const earlyReadRowsOf = (site: Site.Site) =>
    sql`SELECT coverage FROM playbook_early_reads WHERE site = ${site} ORDER BY sequence`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(EarlyReadRows))
    )

  const show = Effect.fn("Playbooks.show")(function*(site: Site.Site) {
    const [rows, earlyReadRows] = yield* Effect.all([attemptRowsOf(site), earlyReadRowsOf(site)]).pipe(
      Effect.mapError(failed)
    )
    return playbookOf(site, pinnedMode(site), rows, earlyReadRows)
  })

  const earlyReads = Effect.fn("Playbooks.earlyReads")(function*(site: Site.Site) {
    return earlyReadsOf(yield* earlyReadRowsOf(site).pipe(Effect.mapError(failed)))
  })

  const chooseStartingMode = Effect.fn("Playbooks.startingMode")(function*(site: Site.Site) {
    // From its attempts alone: which Mode to start in learns nothing from how early reads held.
    const playbook = playbookOf(site, pinnedMode(site), yield* attemptRowsOf(site).pipe(Effect.mapError(failed)), [])
    // `Random.next` is below 1, so a share of 1 probes every time and 0 never.
    return startingMode(playbook, (yield* Random.next) < probeShare)
  })

  const reset = Effect.fn("Playbooks.reset")(function*(site: Site.Site) {
    resetsMade += 1
    latestResets.set(site, { number: resetsMade, at: yield* Clock.currentTimeMillis })
    const forgotten = yield* sql.withTransaction(Effect.gen(function*() {
      yield* sql`DELETE FROM playbook_sites WHERE site = ${site}`
      yield* sql`DELETE FROM playbook_early_reads WHERE site = ${site}`
      return yield* sql`DELETE FROM playbook_attempts WHERE site = ${site} RETURNING sequence`
    })).pipe(Effect.mapError(failed))
    return forgotten.length
  })

  // Forgets up to `forgetPerTransaction` of the Sites whose latest attempt
  // is at `cutoff` or before. It looks for them before taking the
  // database's write lock, and takes it only when there are some, so that a
  // look that finds nothing never waits for another Engine's lock. The
  // transaction checks each Site's time again, so one attempted in between
  // is kept. Gives how many Sites it found, and how many it forgot.
  const forgetSome = Effect.fn("Playbooks.forgetSome")(function*(cutoff: number) {
    const found = yield* sql`SELECT site FROM playbook_sites WHERE last_attempt_at <= ${cutoff}
      LIMIT ${forgetPerTransaction}`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Sites)))
    if (found.length === 0) return { found: 0, forgotten: 0 }
    const due = sql`SELECT site FROM playbook_sites
      WHERE ${sql.in("site", found.map(({ site }) => site))} AND last_attempt_at <= ${cutoff}`
    const forgotten = yield* sql.withTransaction(Effect.gen(function*() {
      // Removing rows overwrites their pages through the log
      // (`secure_delete`), so a removal the file system could not hold,
      // beside the room the items running keep and the part of the floor it
      // keeps alone, waits for the next pass, as the job queue's does. Room
      // that cannot be read is no reason to wait.
      if (floor !== undefined) {
        const pending = yield* floor.pending.bytes
        const room = yield* Effect.option(floor.room)
        const [rows] = yield* sql`SELECT
            (SELECT COALESCE(SUM(octet_length(site) + ${attemptRowBytes}), 0) FROM playbook_attempts
              WHERE site IN (${due}))
            + (SELECT COALESCE(SUM(octet_length(site) + ${attemptRowBytes}), 0) FROM playbook_early_reads
              WHERE site IN (${due}))
            + (SELECT COALESCE(SUM(octet_length(site) + ${attemptRowBytes}), 0) FROM playbook_sites
              WHERE site IN (${due})) AS bytes,
            (SELECT COUNT(*) FROM playbook_attempts WHERE site IN (${due}))
            + (SELECT COUNT(*) FROM playbook_early_reads WHERE site IN (${due}))
            + (SELECT COUNT(*) FROM playbook_sites WHERE site IN (${due})) AS rows`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RowBytes))
        )
        const removal = writtenBytesOfRemoval(floor.itemBytes + Site.maxSiteBytes + floor.inputBytes)
        if (
          room._tag === "Some" &&
          !holdsRemoval(
            room.value,
            pending,
            writtenBytesOfScatteredRows(rows?.bytes ?? 0, rows?.rows ?? 0),
            writtenBytesOfValue(floor.itemBytes),
            keptBesideRemoval(floor.bytes, removal)
          )
        ) {
          return undefined
        }
      }
      yield* sql`DELETE FROM playbook_attempts WHERE site IN (${due})`
      yield* sql`DELETE FROM playbook_early_reads WHERE site IN (${due})`
      return yield* sql`DELETE FROM playbook_sites WHERE site IN (${due}) RETURNING site`
    }))
    return forgotten === undefined
      ? { found: found.length, forgotten: 0, held: true }
      : { found: found.length, forgotten: forgotten.length, held: false }
  })

  // Whether the last pass waited to forget some Sites for room, so that each
  // change is logged once.
  let held = false

  // Forgets every Site past its time, as of now. A look that fails is
  // logged, and the next one tries again: it runs beside the Fetches, so
  // forgetting never fails one. Only how many Sites were forgotten is
  // logged, never which.
  const forget = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    for (const [site, { at }] of latestResets) if (at <= now - resetsKeptMs) latestResets.delete(site)
    const cutoff = now - forgetAfterMs
    let forgotten = 0
    let heldNow = false
    while (true) {
      const some = yield* forgetSome(cutoff)
      forgotten += some.forgotten
      if (some.held) {
        heldNow = true
        break
      }
      if (some.found < forgetPerTransaction) break
      yield* Effect.yieldNow
    }
    if (heldNow && !held) {
      yield* Effect.logWarning(
        "The Playbooks wait to forget some Sites with no recent attempt: the disk has too little room for the log"
      )
    }
    held = heldNow
    if (forgotten > 0) {
      yield* Effect.logInfo("The Playbooks forgot the Sites with no recent attempt").pipe(
        Effect.annotateLogs({ sites: forgotten })
      )
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("The Playbooks could not forget the Sites with no recent attempt", error)
    ),
    Effect.withSpan("Playbooks.forget")
  )

  // Until the Engine stops writing, when every forgetting would be refused.
  yield* Effect.forkScoped(untilNewer(newer, forget.pipe(Effect.andThen(Effect.sleep(forgetEvery)), Effect.forever)))

  return Playbooks.of({
    record,
    recordEarlyRead,
    markScored,
    show,
    earlyReads,
    startingMode: chooseStartingMode,
    pinnedMode,
    reset
  })
})

/** The Playbooks as a Layer, with their settings, for the Engine to provide. */
export const layer = (settings: PlaybookSettingsInput = {}, floor?: Floor) =>
  Layer.effect(Playbooks, make(settings, floor))
