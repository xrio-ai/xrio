// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Engine's settings that a reader of them needs without running the
 * Engine, as `xrio` does on every command: their schemas, their defaults and
 * the cache's partition. Kept apart from the modules that run the Engine,
 * which re-export them, so that reading settings loads none of the browser's
 * driver, the content package or the Fetcher.
 */
import { Effect, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { defaultJobMaxStoredBytes, defaultJobRetentionMs } from "xrio-contract"
import { CompleteReadScore } from "./CompleteReadScore.ts"
import type { EngineOptions } from "./Engine.ts"

/** The longest body the Fetcher reads of one response unless told otherwise, and at most, in MiB. */
export const defaultMaxBodyMiB = 100

/**
 * The IP echo endpoint asked by default, Xrio's own; it answers with the one
 * line `ip=<address>` and gives no country. It is reached over IPv4 only, so
 * on an exit with both kinds of address the check reports the IPv4 one, and a
 * route that cannot reach IPv4 needs another endpoint set in its place.
 */
export const defaultExitIpEndpoint = "https://ip.xrio.com"

/** How long a Direct Session reuses the Exit IP an earlier Direct check learned by default: an hour, in milliseconds. */
export const defaultDirectExitIpMaxAgeMs = 3_600_000

/**
 * How long, in milliseconds, a Direct Session reuses the Exit IP the last
 * Direct check learned, instead of checking its own: a whole number from 0,
 * where 0 checks every Session. Every Direct Session leaves from the
 * machine's one exit, so a check repeated within the hour almost always
 * learns the same address. Its age counts the time the machine sleeps, so
 * that a laptop that wakes on another network after a long sleep checks
 * again. A change of the machine's network while it runs, as a VPN turned
 * on, is not watched for: Sessions keep the Exit IP learned before it until
 * it is this old.
 */
export const DirectExitIpMaxAgeMs = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
)

// Each default applies to a job setting the settings leave out: a few
// Sessions beside any Fetches, in the one browser, while the politeness
// limits keep each Site to its own share; the job queue's own lease; the
// time a finished job is kept by default; a wait for a held Site of ten
// times the longest backoff for errors by default, beyond which a hold fails
// the pages it keeps from their turns at once; and the bytes one job keeps
// at most (`defaultJobMaxStoredBytes`).
/** The pages the job queue fetches at once by default. */
export const defaultJobPagesAtOnce = 4
const defaultJobConcurrency = Effect.succeed(defaultJobPagesAtOnce)
const defaultLeaseMs = Effect.succeed(30_000)
const defaultKeepEndedForMs = Effect.succeed(defaultJobRetentionMs)
const defaultMaxSiteWaitMs = Effect.succeed(600_000)
const defaultMaxStoredBytes = Effect.succeed(defaultJobMaxStoredBytes)

// The longest a job is kept: a century, which keeps the time it is removed,
// its end plus this, well inside what a date can hold.
const maxKeepEndedForMs = 100 * 365 * 24 * 60 * 60 * 1_000

/** How the Engine runs jobs, such as Batch. */
export const JobSettings = Schema.Struct({
  /**
   * How many pages of jobs this Engine fetches at once, across all jobs: 4
   * by default, at most 1,000. With 0 it fetches none, and its jobs wait for
   * an Engine that does, as for a command that answers one Fetch.
   */
  concurrency: Schema.Natural.check(Schema.isLessThanOrEqualTo(1_000)).pipe(
    Schema.withDecodingDefault(defaultJobConcurrency)
  ),
  /**
   * How soon another Engine takes up the pages this one was fetching if it
   * is killed: 30,000 ms by default, from 1,000 to a day's 86,400,000. The
   * Engine renews the lease of each page it fetches every third of it.
   */
  leaseMs: Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 })).pipe(
    Schema.withDecodingDefault(defaultLeaseMs)
  ),
  /** How long a job this Engine ends is kept, with its results: 7 days by default, at most a century. */
  keepEndedForMs: Schema.Natural.check(Schema.isLessThanOrEqualTo(maxKeepEndedForMs)).pipe(
    Schema.withDecodingDefault(defaultKeepEndedForMs)
  ),
  /**
   * How long a hold of a Site, by its errors or its `Retry-After`, that
   * outlasts a page of a job's own time may last, from when the page finds
   * it, for the page to wait for it: 600,000 ms, 10 minutes, by default, at
   * most a day's 86,400,000. Such a page waits in the queue, where it takes
   * none of the pages fetched at once, so other Sites' pages are fetched
   * meanwhile, and starts again with all of its time once the hold ends.
   * Each hold is measured on its own, so a page whose Site is held again as
   * it starts waits again. A page whose Site is held longer fails with a
   * timeout, as a Fetch does, and with 0 every page whose Site is held past
   * its time does. A page already running waits out, in its place, a hold
   * that ends within its own time, as a Fetch does.
   */
  maxSiteWaitMs: Schema.Natural.check(Schema.isLessThanOrEqualTo(86_400_000)).pipe(
    Schema.withDecodingDefault(defaultMaxSiteWaitMs)
  ),
  /**
   * How many bytes one job this Engine queues keeps at most: its pages'
   * requests and results, as the database keeps them, in UTF-8; 32 GiB by
   * default (`defaultJobMaxStoredBytes`), at least 1. A job keeps the bound
   * it was queued with. One queued before jobs had bounds is checked against
   * the bound of each Engine that runs it, until one finds it full; that
   * Engine's bound is then kept with the job, so that every Engine after
   * says the same. The result of a Batch's page that would take it past them
   * is not kept, and the page ends `InvalidRequest`. From then each of its
   * pages waiting ends `InvalidRequest` too: one that never started says it
   * was not fetched, and one that had started before says it may have been.
   * Those being fetched end as they would, each kept if it fits. Those
   * errors are not counted. A Batch whose pages' requests alone take more is
   * refused with `InvalidRequest`.
   */
  maxStoredBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })).pipe(
    Schema.withDecodingDefault(defaultMaxStoredBytes)
  )
})

/** The job settings as settings give them, each one left out taking its default. */
export type JobSettingsInput = typeof JobSettings.Encoded

/**
 * How many worker processes turn pages into Formats: a whole number from 0 to
 * 64, where 0 reads every page on the Engine's own thread.
 */
export const ContentWorkers = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 }))

/**
 * The longest body, in MiB, a Fetch reads of one response, once the browser
 * has undone its content encoding: a whole number from 1 to 100. A body is
 * held whole in the Engine's memory, and a page of plain text becomes one
 * JavaScript string, its `&` escaped as 5 characters, which V8 holds up to
 * 2^29 - 24 characters long: 100 MiB of `&` leaves room for the markup
 * around it, 103 MiB would not.
 */
export const MaxBodyMiB = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))

/** The free space the Engine keeps by default on its state directory's disk: 1 GiB. */
export const defaultMinFreeBytes = 2 ** 30

/** A floor of free space, in bytes: a whole number from 0, where 0 keeps none. */
export const MinFreeBytes = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))

/**
 * Whether a variable of the browser's environment can change what a page
 * shows: its locale, time zone and fonts. The display variables never do:
 * a headless browser reads none of them, a headed one on Linux gets an X
 * server of its own, and on macOS and Windows Chrome reads none of them.
 * `HOME` and the XDG folders, where fontconfig finds a user's own fonts,
 * are normally the same for every run of one user. Others, such as `PATH` or `XDG_SESSION_ID`, differ between
 * shells and logins without changing a page, and would only keep one run of
 * `xrio` from taking another's results.
 */
const pageVariable = (name: string) =>
  ["LANG", "LANGUAGE", "TZ"].includes(name.toUpperCase()) || /^(LC_|FONTCONFIG_)/i.test(name)

/**
 * The digest of `score` as its Schema encodes it, its fields alone, or of
 * nothing for a value that is no score, which the Engine refuses as it
 * starts.
 */
const scoreDigest = (score: CompleteReadScore): string =>
  createHash("sha256").update(
    Option.match(Schema.encodeOption(CompleteReadScore)(score), {
      onNone: () => "",
      onSome: (encoded) => JSON.stringify(encoded)
    })
  ).digest("hex")

/**
 * The Engine's settings that change what a Fetch returns, which keep its
 * cached results apart from those of other settings: the browser, by the
 * file it launches (`browser.executablePath`), and its screen, which decide
 * the Persona, what a page lays out and the referer a request gets by
 * default; the Widevine module its browsers load, by its folder
 * (`browser.widevineModule`), so that a page that shows otherwise to a
 * browser with Widevine is never returned from what was read without it,
 * nor from another module's; the variables of its environment that set its
 * locale, time zone and fonts, `LANG`, `LANGUAGE`, `TZ`, `LC_*` and
 * `FONTCONFIG_*`; the location database, which gives a Session its timezone
 * and languages; how Sessions leave, Direct or through which Proxy Source,
 * without its password; the private destinations the Guard lets through, so
 * that a page it no longer allows is never returned from the cache; the
 * longest body a Fetch reads, its default included, so that no result kept
 * before there was a bound is returned; and the Sites pinned to `http`, so
 * that a page read there under a pin is never returned to a request in `auto`
 * without `httpInAuto` once the pin is gone; and whether a request in `auto`
 * takes a complete read of a page's main document at its body's end
 * (`completeReadsInAuto`), and at which moments and level, and at a level by
 * a score given in place of the Engine's own, and whether its early answers
 * at a level learn from each Site's earlier pages (`earlyReadMemory`), so
 * that such a page is never returned once it is off, nor under another
 * setting of it, another score at a level, or with memory other than it was
 * returned with. A change to any of them keeps
 * apart the results of every Site.
 *
 * `xrio` gives the browser as a path, a browser named alone as the file its
 * `PATH` holds of that name, so that two `PATH`s that find two programs share
 * no result.
 *
 * Runs whose home or XDG folders differ share their results, so a run that
 * changes the user's own fonts should use a state directory of its own.
 * Whether a browser has windows is no setting of the Engine's: the Session
 * Pool runs a headless and a headed browser, as each request's Mode asks,
 * and a headed browser on Linux has an X server of its own, which no
 * variable changes. A request in `auto` takes a result whichever browser
 * gave it, as it already did one from `http` or `headless`.
 */
export const cachePartition = (options: EngineOptions): string => {
  const source = options.proxySource?.url
  // A URL that cannot be read stops the Engine at the Relay.
  const parsed = source !== undefined && URL.canParse(source) ? new URL(source) : undefined
  return JSON.stringify({
    browser: {
      executablePath: options.browser.executablePath,
      screen: options.browser.screen,
      // Left out where none is given, so that the key results were kept under before there was one is the same.
      widevineModule: options.browser.widevineModule,
      // By code unit, as `allow` is: an order by the process's locale would
      // change the key, and lose every result kept, with the locale alone.
      environment: Object.entries(options.browser.environment)
        .filter(([name]) => pageVariable(name))
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    },
    locationDatabase: options.locationDatabase,
    route: source === undefined ? "direct" : `${parsed?.protocol}//${parsed?.username}@${parsed?.host}`,
    allow: options.allow.toSorted(),
    // The longest body read, which decides whether a page is a result at
    // all, and which Mode reads it: its default included, so that a result
    // kept before there was a bound, under a key without one, is not found.
    maxBodyMiB: options.maxBodyMiB ?? defaultMaxBodyMiB,
    // The Sites pinned to `http`, whose requests in `auto` read their page
    // there without `httpInAuto`: a page read so is never returned to such a
    // request once its pin is gone. A pin to another Mode reads the page in a
    // browser, as such a request does without it.
    pinnedToHttp: Object.entries(options.playbooks?.pinnedModes ?? {})
      .flatMap(([site, mode]) => mode === "http" ? [site] : [])
      .toSorted(),
    // Whether a request in `auto` takes a complete read of a page's main
    // document at its body's end, as `http` Mode reads a body, and at which
    // moments and level: such a page is never returned once it is off, nor
    // under another setting of it, which returns other pages early. Left out
    // while it is off, so that the key results were kept under before there
    // was one is the same.
    ...(options.completeReadsInAuto === true
      ? { completeReadsInAuto: true }
      : typeof options.completeReadsInAuto === "object"
      ? { completeReadsInAuto: { at: options.completeReadsInAuto.at, level: options.completeReadsInAuto.level } }
      : {}),
    // At a level, at the body's end alone or with a second look, a score given in place of the Engine's own, by the
    // digest of what its fields hold, as the score's Schema encodes them, whatever else the value carries: a read one
    // score returned is never returned under another, which might not return it. Left out for the Engine's own, and
    // for `true`, whose key stays as it was before there were levels.
    ...(typeof options.completeReadsInAuto === "object" && options.completeReadScore !== undefined
      ? { completeReadScore: scoreDigest(options.completeReadScore) }
      : {}),
    // At a level, whether the early answers learn from each Site's earlier pages, which returns other pages early.
    // Left out while it is off, so that the key results were kept under before there was one is the same.
    ...(typeof options.completeReadsInAuto === "object" && options.earlyReadMemory === true
      ? { earlyReadMemory: true }
      : {})
  })
}
