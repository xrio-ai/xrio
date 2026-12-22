// SPDX-License-Identifier: AGPL-3.0-only
import { Page } from "@xrio-ai/driver"
import { Clock, type Context, Deferred, Effect, References, Schema } from "effect"
import { type Cost, HttpUrl } from "xrio-contract"
import * as Costs from "./Cost.ts"
import type { FetchedFile, Fetcher } from "./Fetcher.ts"
import * as Monotonic from "./Monotonic.ts"
import * as RobotsTxt from "./RobotsTxt.ts"
import * as UrlNaming from "./UrlNaming.ts"

/**
 * The robots.txt files a discovery has read: one for each origin it meets, a
 * scheme, host and port, which RFC 9309 makes the reach of a file. A Map
 * keeps its own, for its life, so that a file is read again by the next one,
 * as a site may have changed it. The Crawls an Engine runs share one set,
 * made with the job queue, since a Crawl's pages run as the queue's items,
 * on any Engine and after a restart: each file is kept for as long as
 * `Options.keptForMs` says, a day by default, as the RFC allows.
 */
export interface RobotsTxts {
  /**
   * Whether the robots.txt of `url`'s origin lets the discovery load `url`
   * (`RobotsTxt.allows`). The file is read first when none is kept for the
   * origin: once, however many of its URLs ask while it is read. Fails with
   * `RobotsTxtUnreachable` while the file cannot be read, when the RFC has a
   * crawler load nothing of the origin: its caller asks again later, and
   * the file is read again once `unreachableKeptMs` has passed.
   */
  readonly allows: (url: HttpUrl) => Effect.Effect<boolean, RobotsTxtUnreachable>
  /**
   * Whether the robots.txt of `url`'s origin lets the discovery load `url`,
   * as `allows` says, only when the file is kept already: none when it is
   * not, or was read as one that cannot be read, and no read of it begins.
   * For a URL a Crawl only reads of, never loads, so that no answer waits on
   * the file.
   */
  readonly allowsAsKept: (url: HttpUrl) => Effect.Effect<boolean | undefined>
  /**
   * The sitemaps the robots.txt of `url`'s origin names, in its `Sitemap`
   * lines (`RobotsTxt.sitemaps`), read as `allows` reads the file, and
   * failing as it does.
   */
  readonly sitemaps: (url: HttpUrl) => Effect.Effect<ReadonlyArray<string>, RobotsTxtUnreachable>
  /**
   * What the reads of files so far cost together, as `FileOptions.countCost`
   * tells each, one that gave no file included: a sum kept as each is told,
   * so that it takes the same memory however many files were read.
   */
  readonly cost: () => Cost
}

/**
 * An origin's robots.txt could not be read: a 5xx answer, a status RFC 9309
 * gives no reading, or no answer (`reason`). The RFC has a crawler load none
 * of the origin's pages until the file is read.
 */
export class RobotsTxtUnreachable extends Schema.TaggedError<RobotsTxtUnreachable>()("RobotsTxtUnreachable", {
  origin: Schema.String,
  reason: Schema.String
}) {}

/** How an origin's robots.txt was read: its rules, or why there are none yet. */
export type Reading =
  | { readonly _tag: "Read"; readonly robots: RobotsTxt.RobotsTxt }
  | { readonly _tag: "Unreachable"; readonly reason: string }

/**
 * The longest a file read is kept, by default: a day, the longest section
 * 2.4 of RFC 9309 recommends a crawler use one for. The section's exception,
 * using a file past that while a new read finds it unreachable, is not
 * taken: such a file is unreachable as any other.
 */
const defaultKeptForMs = 24 * 60 * 60 * 1_000

/**
 * How long a file that could not be read stays so before it is read again,
 * by default: a minute, the politeness limits' longest backoff by default,
 * so that an origin whose server fails is not asked again for each of its
 * URLs.
 */
const defaultUnreachableKeptMs = 60_000

/**
 * How long a read of a file may take, from its Session's preparing: 30
 * seconds, half a Fetch's default time, since a file of at most 500 KiB held
 * at its response renders nothing, and every URL of its origin waits for it.
 */
export const readTimeoutMs = 30_000

/**
 * The most redirects a read follows: five, the least section 2.3.1.2 of the
 * RFC asks of a crawler. Past them, the file is unavailable (`readingOf`).
 */
export const maxRedirects = 5

/**
 * The most memory a discovery's files keep once read, by default, as
 * `keptBytesOf` estimates it: 16 MiB. A Site can have any number of hosts,
 * so a discovery can meet any number of origins, and a bound by count would
 * either hold too little of the usual files of a few KiB or too much of the
 * largest: by bytes, thousands of the usual files are each read once, and
 * no file of 500 KiB is estimated past 12.3 MB, so each fits whole. Past
 * it, the file read longest ago is let go, and read again if its origin is
 * met again.
 */
export const maxKeptBytes = 16 * 1024 * 1024

/** How long a discovery keeps what it read, and how much, each left out taking its default. */
export interface Options {
  /** The longest a file read is kept, in milliseconds: a day by default. */
  readonly keptForMs?: number
  /** How long a file that could not be read stays so before it is read again, in milliseconds: a minute by default. */
  readonly unreachableKeptMs?: number
  /** The most memory kept files take, as `keptBytesOf` estimates it: `maxKeptBytes` by default. */
  readonly maxKeptBytes?: number
  /**
   * Told of each origin's file read, as it is kept, before any caller that
   * waits for it is answered: so that a discovery that read the origin's file
   * before, and let it go, can hold what it judged by it to the file as it now
   * is. Not told of a file that could not be read.
   */
  readonly onRead?: (origin: string, robots: RobotsTxt.RobotsTxt) => void
}

/**
 * What an answer to a robots.txt's request says, by its status, as section
 * 2.3.1 of RFC 9309 reads it:
 *
 * - 2xx: the file, read as `RobotsTxt.parse` reads it, as one that may go
 *   on past the bytes read unless the read knows its body whole
 *   (`FetchedFile.whole`), so that a whole file's last line is a rule
 *   whether or not a line break ends it.
 * - 3xx: a redirect past `maxRedirects`, which the RFC lets a crawler take
 *   as an unavailable file, or one that names nowhere to go, which it leaves
 *   open and is read so too: every path allowed (`RobotsTxt.allowsAll`).
 * - 4xx: unavailable, every path allowed.
 * - 5xx, or any other status, which the RFC gives no reading: unreachable,
 *   no path allowed until the file is read.
 */
export const readingOf = (file: Pick<FetchedFile, "status" | "body" | "whole">): Reading => {
  const { status } = file
  if (status >= 200 && status <= 299) return { _tag: "Read", robots: RobotsTxt.parse(file.body, !file.whole) }
  if (status >= 300 && status <= 499) return { _tag: "Read", robots: RobotsTxt.allowsAll }
  return { _tag: "Unreachable", reason: `its server answered ${status}` }
}

// What an estimate counts for each object that holds a rule or a sitemap,
// and for each piece of a rule's text, beside two bytes for each UTF-16 unit
// of text. Measured on Node 26 against the heap a parsed file keeps, for the
// files of 500 KiB that hold the most rules, pieces, sitemaps and text: the
// estimate was 1.28 to 2.2 times the heap kept in each. No line of a file is
// estimated past 24 bytes for each of its bytes, `Allow:*` and its line
// break, 192 for 8, so no file of 500 KiB past 12.3 MB.
const bytesPerItem = 160
const bytesPerPiece = 16

/**
 * An estimate, no smaller than the heap measured, of the memory a discovery
 * keeps for an origin's reading: its origin's and its reason's text, and a
 * file's rules and sitemaps.
 */
export const keptBytesOf = (origin: string, reading: Reading): number => {
  let bytes = bytesPerItem + 2 * origin.length
  if (reading._tag === "Unreachable") return bytes + 2 * reading.reason.length
  for (const rule of reading.robots.rules) {
    bytes += bytesPerItem + bytesPerPiece * rule.literals.length
    for (const literal of rule.literals) bytes += 2 * literal.length
  }
  for (const sitemap of reading.robots.sitemaps) bytes += bytesPerItem + 2 * sitemap.length
  return bytes
}

/** A reading kept, until when it holds, and the memory it keeps. */
interface KeptFile {
  readonly reading: Reading
  readonly until: Monotonic.Moment
  readonly bytes: number
}

/**
 * The readings a discovery keeps, one for each origin, in the order they
 * were read, within `maxBytes` as `keptBytesOf` estimates them: keeping one
 * past it lets go of those read longest ago until the rest fit, the new one
 * among them if it alone is past it.
 */
export interface KeptFiles {
  /** The origin's reading, while it holds at `now`; one that no longer holds is let go. */
  readonly get: (origin: string, now: Monotonic.Moment) => Reading | undefined
  /** Keeps the origin's reading until `until`, as the one read last. */
  readonly keep: (origin: string, reading: Reading, until: Monotonic.Moment) => void
  /** The memory the readings kept take, as `keptBytesOf` estimates it. */
  readonly bytes: () => number
}

/** No reading kept yet, and at most `maxBytes` of them. */
export const keptFiles = (maxBytes: number): KeptFiles => {
  // In the order they were read, the one read longest ago first.
  const files = new Map<string, KeptFile>()
  let bytes = 0
  const letGo = (origin: string) => {
    const file = files.get(origin)
    if (file === undefined) return
    files.delete(origin)
    bytes -= file.bytes
  }
  return {
    get: (origin, now) => {
      const file = files.get(origin)
      if (file === undefined) return undefined
      if (now < file.until) return file.reading
      letGo(origin)
      return undefined
    },
    keep: (origin, reading, until) => {
      letGo(origin)
      const file: KeptFile = { reading, until, bytes: keptBytesOf(origin, reading) }
      files.set(origin, file)
      bytes += file.bytes
      for (const oldest of files.keys()) {
        if (bytes <= maxBytes) return
        letGo(oldest)
      }
    },
    bytes: () => bytes
  }
}

/**
 * `effect`, not traced when the naming it runs under names no text a site
 * chose, as the Relay holds back the spans of such a naming's connections: a
 * span that fails holds its error with every field, as a read's error names
 * the host it could not read from.
 */
const untracedUnlessNamed = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.gen(function*() {
    const { namesSiteText } = yield* UrlNaming.Current
    return yield* namesSiteText ? effect : Effect.withTracerEnabled(effect, false)
  })

/**
 * `effect` run in `own`, a discovery's context, but holding back what the
 * fiber that runs it holds back: the texts sites chose, when its naming names
 * none (`UrlNaming.Current`), and its spans, when it is not traced. A read of
 * a file serves every lookup that waits for it, so its log lines and spans
 * are its discovery's, not those of the lookup that happened to begin it;
 * but a lookup that holds texts back judges where a Fetch whose URL holds its
 * caller's text is sent, as a Map's start page's redirect, and the origin it
 * reads can be one a site wrote that text into. Whichever context's naming
 * names no site text, the read is not traced either (`untracedUnlessNamed`).
 */
const inOwnContext = <A, E>(effect: Effect.Effect<A, E>, own: Context.Context<never>): Effect.Effect<A, E> =>
  Effect.gen(function*() {
    const naming = yield* UrlNaming.Current
    const traced = yield* References.TracerEnabled
    const checked = untracedUnlessNamed(effect)
    const named = naming.namesSiteText ? checked : Effect.provideService(checked, UrlNaming.Current, naming)
    const held = traced ? named : Effect.withTracerEnabled(named, false)
    return yield* Effect.updateContext<A, E, never, never>(held, () => own)
  })

/** Where an origin's reading comes from: kept, a read another caller began, or one this caller begins. */
type Source =
  | { readonly _tag: "Kept"; readonly reading: Reading }
  | { readonly _tag: "Reading"; readonly done: Deferred.Deferred<Reading> }
  | { readonly _tag: "Begun"; readonly done: Deferred.Deferred<Reading> }

/**
 * No robots.txt file read yet, for a discovery that has just started or for
 * the Crawls of an Engine, read through
 * `fetcher` (`Fetcher.fetchFile`): each file's first `RobotsTxt.maxBytes`
 * bytes, and no more, so that a site that sends that many and then holds
 * its connection open is answered all the same, within `readTimeoutMs`,
 * following at most `maxRedirects` redirects in a row. A file is
 * read in a fiber of the scope's, so that a caller that stops waiting stops
 * no read another waits for, and the scope's close stops the reads still
 * going on; and in the context the files were made in, its logger, log
 * annotations and spans, holding back what the caller that begins the read
 * holds back (`inOwnContext`). How long a file is kept is told by that
 * context's clock alone, whatever clock a caller runs under.
 */
export const make = Effect.fn("RobotsTxts.make")(function*(
  fetcher: Pick<Fetcher["Service"], "fetchFile">,
  options: Options = {}
) {
  const scope = yield* Effect.scope
  const own = yield* Effect.context()
  // The files' clock, by which a file kept is kept until a time and looked up against it.
  const clock = yield* Clock.Clock
  const keptForMs = options.keptForMs ?? defaultKeptForMs
  const unreachableKeptMs = options.unreachableKeptMs ?? defaultUnreachableKeptMs
  const kept = keptFiles(options.maxKeptBytes ?? maxKeptBytes)
  // The reads going on, each until it has ended and its reading is kept.
  const reads = new Map<string, Deferred.Deferred<Reading>>()
  // What the reads cost together.
  let cost: Cost = Costs.total([])

  // A span of its own for each read, so that a trace counts the reads and shows none under a lookup, since one read
  // serves each lookup that waits for it.
  const read = Effect.fn("RobotsTxts.read")(function*(origin: string) {
    const reading = yield* fetcher.fetchFile(HttpUrl.make(`${origin}/robots.txt`), {
      maxBytes: Page.BodyBytes.make(RobotsTxt.maxBytes),
      maxRedirects,
      timeoutMs: readTimeoutMs,
      countCost: (spent) => {
        cost = Costs.total([cost, spent])
      }
    }).pipe(
      Effect.map(readingOf),
      Effect.catchTag("FileNotRead", (error) => Effect.succeed<Reading>({ _tag: "Unreachable", reason: error.reason }))
    )
    // The origin and why it could not be read, which a site chose, are named only where the read's naming names
    // what sites wrote: a read begun to judge where a Fetch whose URL holds its caller's text is sent, as a Map's
    // start page, names neither, since a site can write the caller's text into the host it sends the Fetch to.
    if (reading._tag === "Read") {
      const { namesSiteText } = yield* UrlNaming.Current
      yield* Effect.logDebug("Read the origin's robots.txt").pipe(
        Effect.annotateLogs({ ...(namesSiteText ? { origin } : {}), rules: reading.robots.rules.length })
      )
    } else {
      yield* Effect.logInfo("The origin's robots.txt could not be read, so none of its pages is loaded yet").pipe(
        UrlNaming.annotateConnection("origin", origin, reading.reason)
      )
    }
    return reading
  })

  /**
   * The origin's reading as kept, or the read of it going on, which this
   * call begins when there is none. The files' clock, the lookups and a new
   * read's entry are read and made in one synchronous step, so that no other caller
   * can look between them and begin a read of its own; and the whole is
   * uninterruptible, so that a caller stopped after it made the entry still
   * begins the read that the entry's other callers wait for. A read that
   * ends is kept and leaves the reads going on in one step too. The read runs
   * in the files' own context (`inOwnContext`), since it serves each caller
   * that waits for it.
   */
  const sourceOf = Effect.fn("RobotsTxts.sourceOf")(function*(origin: string) {
    const source = yield* Effect.sync((): Source => {
      const reading = kept.get(origin, Monotonic.nowOf(clock))
      if (reading !== undefined) return { _tag: "Kept", reading }
      const going = reads.get(origin)
      if (going !== undefined) return { _tag: "Reading", done: going }
      const done = Deferred.makeUnsafe<Reading>()
      reads.set(origin, done)
      return { _tag: "Begun", done }
    })
    if (source._tag !== "Begun") return source
    const readAndKeep = read(origin).pipe(
      Effect.tap((reading) =>
        Effect.sync(() => {
          const until = Monotonic.after(
            Monotonic.nowOf(clock),
            reading._tag === "Read" ? keptForMs : unreachableKeptMs
          )
          kept.keep(origin, reading, until)
          reads.delete(origin)
          if (reading._tag === "Read") options.onRead?.(origin, reading.robots)
        })
      ),
      Effect.onExit((exit) =>
        Effect.andThen(
          Effect.sync(() => {
            if (reads.get(origin) === source.done) reads.delete(origin)
          }),
          Deferred.done(source.done, exit)
        )
      )
    )
    yield* inOwnContext(readAndKeep, own).pipe(Effect.forkIn(scope, { startImmediately: true }))
    return source
  }, Effect.uninterruptible)

  /** The rules of `url`'s origin, read first when none are kept, or why they cannot be read yet. */
  const robotsOf = Effect.fn("RobotsTxts.robotsOf")(function*(url: HttpUrl) {
    const { origin } = new URL(url)
    const source = yield* sourceOf(origin)
    const reading = source._tag === "Kept" ? source.reading : yield* Deferred.await(source.done)
    if (reading._tag === "Unreachable") return yield* new RobotsTxtUnreachable({ origin, reason: reading.reason })
    return reading.robots
  })

  const allows = Effect.fn("RobotsTxts.allows")(function*(url: HttpUrl) {
    return RobotsTxt.allows(yield* robotsOf(url), new URL(url))
  })

  const allowsAsKept = Effect.fn("RobotsTxts.allowsAsKept")(function*(url: HttpUrl) {
    const reading = yield* Effect.sync(() => kept.get(new URL(url).origin, Monotonic.nowOf(clock)))
    return reading?._tag === "Read" ? RobotsTxt.allows(reading.robots, new URL(url)) : undefined
  })

  const sitemaps = Effect.fn("RobotsTxts.sitemaps")(function*(url: HttpUrl) {
    return (yield* robotsOf(url)).sitemaps
  })

  const robotsTxts: RobotsTxts = { allows, allowsAsKept, sitemaps, cost: () => cost }
  return robotsTxts
})
