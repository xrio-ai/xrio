// SPDX-License-Identifier: AGPL-3.0-only
import { Content } from "@xrio-ai/content"
import type { Browser } from "@xrio-ai/driver"
import { Cause, Context, Duration, Effect, Exit, type FileSystem, Layer, Option, type Path, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { availableParallelism, totalmem } from "node:os"
import { EngineOutdated, maxBatchPageRequestBytes, maxBatchPageResultBytes } from "xrio-contract"
import * as Batcher from "./Batcher.ts"
import type * as BrowserHealth from "./BrowserHealth.ts"
import * as Cache from "./Cache.ts"
import {
  type CheckedScore,
  checkScore,
  type CompleteReadScore,
  readScore,
  UnreadableScore
} from "./CompleteReadScore.ts"
import * as CoreSizeLimit from "./CoreSizeLimit.ts"
import * as Cost from "./Cost.ts"
import * as Crawler from "./Crawler.ts"
import type { NameResolverUrl } from "./DnsOverHttps.ts"
import {
  cachePartition,
  ContentWorkers,
  defaultDirectExitIpMaxAgeMs,
  defaultJobPagesAtOnce,
  defaultMinFreeBytes,
  DirectExitIpMaxAgeMs,
  JobSettings,
  type JobSettingsInput,
  MaxBodyMiB,
  MinFreeBytes
} from "./EngineSettings.ts"
import * as Fetcher from "./Fetcher.ts"
import { completeReadScoreFile } from "./Files.ts"
import * as Guard from "./Guard.ts"
import * as JobQueue from "./JobQueue.ts"
import * as Jobs from "./Jobs.ts"
import * as LocationDatabase from "./LocationDatabase.ts"
import * as Mapper from "./Mapper.ts"
import type * as PersonaLibrary from "./PersonaLibrary.ts"
import * as Playbook from "./Playbook.ts"
import * as Politeness from "./Politeness.ts"
import type * as ProcessMemory from "./ProcessMemory.ts"
import * as Relay from "./Relay.ts"
import * as ReleaseCheck from "./ReleaseCheck.ts"
import * as RequestTracing from "./RequestTracing.ts"
import * as Searcher from "./Searcher.ts"
import * as SessionPool from "./SessionPool.ts"
import * as Storage from "./Storage.ts"
import * as WebhookOutbox from "./WebhookOutbox.ts"
import * as WebhookPost from "./WebhookPost.ts"
import * as WebhookSender from "./WebhookSender.ts"

export {
  cachePartition,
  ContentWorkers,
  defaultDirectExitIpMaxAgeMs,
  defaultMinFreeBytes,
  DirectExitIpMaxAgeMs,
  JobSettings,
  type JobSettingsInput,
  MaxBodyMiB,
  MinFreeBytes
}

/**
 * The JavaScript heap of each Content worker, in megabytes: 2 GiB on every
 * machine, rather than the one Node gives a process, which it sets from the
 * machine's memory (4 GiB on a machine of 16 GiB or more). So the pages a
 * worker cannot read for their size are the same everywhere, and, measured,
 * every page a heap of 4 GiB read, one of 2 GiB read too.
 */
export const contentWorkerHeapMb = 2048

/**
 * The most memory one Content worker holds at its heap's limit, with room
 * above the most measured: what each worker is counted to take when the
 * Engine sets how many there are. 4 GiB: with a heap of 2 GiB, the most a
 * worker was measured to hold, reading ten pages of 4 MiB of short elements
 * among the Engine's workers, was 3,221 MiB resident: more than its heap,
 * for what it holds outside it.
 */
export const contentWorkerMemory = 4 * 2 ** 30

/**
 * The memory the Engine's process may use, of a machine of `machine` bytes
 * whose container or control group limits the process to `constrained`, as
 * `process.constrainedMemory()` gives it: that limit when there is one below
 * the machine's, and otherwise the machine's memory. A process with no limit
 * reads 0, and one whose limit is above the machine's memory reads that.
 */
export const usableMemory = (machine: number, constrained: number): number =>
  constrained > 0 && constrained < machine ? constrained : machine

/**
 * How many worker processes turn pages into Formats when the settings name
 * no number: one for each processor but the one the Engine's own thread
 * keeps, no more than the pages the job queue fetches at once by default,
 * and no more than fit in half of `memory`, each counted at
 * `contentWorkerMemory`, so that pages made to take a worker's whole heap
 * cannot take more than half of what the Engine may use; and one at least.
 * The first starts with the Engine, and each other one when pages need it.
 */
export const defaultContentWorkers = (memory: number, processors: number): number =>
  Math.max(1, Math.min(defaultJobPagesAtOnce, processors - 1, Math.floor(memory / 2 / contentWorkerMemory)))

/** The number of Content workers cannot be used. */
export class InvalidContentWorkers extends Schema.TaggedError<InvalidContentWorkers>()("InvalidContentWorkers", {
  reason: Schema.String
}) {}

/** The machine the Engine runs on, as `contentWorkersFor` reads it. */
export interface ContentMachine {
  /** The machine's memory, in bytes (`os.totalmem()`). */
  readonly memory: number
  /** The limit on the process's memory, in bytes, or 0 for none (`process.constrainedMemory()`). */
  readonly constrained: number
  /** Its processors (`os.availableParallelism()`). */
  readonly processors: number
}

/** The machine this process runs on, as `contentWorkersFor` reads it. */
export const thisMachine = (): ContentMachine => ({
  memory: totalmem(),
  constrained: process.constrainedMemory(),
  processors: availableParallelism()
})

/**
 * How the Engine runs its Content workers for the setting `workers` on
 * `machine`: how many, the number given or else `defaultContentWorkers` of
 * the memory the Engine may use (`usableMemory`); each one's heap in
 * megabytes, `contentWorkerHeapMb`; and whether to warn that those workers at
 * their limit could take more than half that memory, as a number given may,
 * and as the one worker a machine of less than 8 GiB still gets does. With 0
 * workers there is no heap to give and nothing to warn of, though nothing
 * bounds what a page takes then but the Engine's own heap.
 */
export const contentWorkersFor = (workers: number | undefined, machine: ContentMachine) => {
  const memory = usableMemory(machine.memory, machine.constrained)
  const size = workers ?? defaultContentWorkers(memory, machine.processors)
  return { size, heapMb: contentWorkerHeapMb, memory, warn: size > 0 && size * contentWorkerMemory > memory / 2 }
}

/**
 * The Content service, reading pages in worker processes, or with none, on
 * the Engine's own thread, as `contentWorkersFor` sets them for this
 * machine, warning once as it starts when it says to.
 */
const contentLayer = (workers: number | undefined) =>
  Layer.unwrap(Effect.gen(function*() {
    const plan = contentWorkersFor(workers, thisMachine())
    const size = yield* Schema.decodeEffect(ContentWorkers)(plan.size).pipe(
      Effect.mapError((error) => new InvalidContentWorkers({ reason: error.message }))
    )
    if (size === 0) return Content.layer
    if (plan.warn) {
      yield* Effect.logWarning(
        "The Content workers, at their limit, could take more than half the memory the Engine may use"
      ).pipe(
        Effect.annotateLogs({
          workers: size,
          workerMemoryMiB: Math.round(contentWorkerMemory / 2 ** 20),
          usableMemoryMiB: Math.round(plan.memory / 2 ** 20)
        })
      )
    }
    return Content.layerWorkers({ size, heapMb: plan.heapMb })
  }))

/**
 * The warning the Engine logs once as it starts, with `completeReadsInAuto` on and a Proxy Source: no page is returned
 * before the browser's read of it through a Proxy Source, and every Session of the Engine leaves through it, so the
 * setting returns nothing early.
 */
export const proxiedCompleteReads =
  "completeReadsInAuto is set, and every Session leaves through the Proxy Source, through which no page is returned early"

/** The longest body cannot be used. */
export class InvalidMaxBodyMiB extends Schema.TaggedError<InvalidMaxBodyMiB>()("InvalidMaxBodyMiB", {
  reason: Schema.String
}) {}

/** `minFreeBytes` cannot be used: it is not a whole number of bytes from 0. */
export class InvalidMinFreeBytes extends Schema.TaggedError<InvalidMinFreeBytes>()("InvalidMinFreeBytes", {
  reason: Schema.String
}) {}

/**
 * The floor of free space an Engine keeps for `minFreeBytes`, its default if
 * not given, read with `room`, for a Batch's pages, each of which may still
 * write `maxBatchPageResultBytes` (`Storage.makeFloor`); none for 0.
 */
export const floorOf = (
  minFreeBytes: number | undefined,
  room: Storage.Floor["room"]
): Effect.Effect<Storage.Floor | undefined> => {
  const bytes = minFreeBytes ?? defaultMinFreeBytes
  return bytes === 0
    ? Effect.succeed(undefined)
    : Storage.makeFloor(bytes, room, maxBatchPageResultBytes, maxBatchPageRequestBytes)
}

/** `directExitIpMaxAgeMs` cannot be used: it is not a whole number of milliseconds from 0. */
export class InvalidDirectExitIpMaxAgeMs
  extends Schema.TaggedError<InvalidDirectExitIpMaxAgeMs>()("InvalidDirectExitIpMaxAgeMs", {
    reason: Schema.String
  })
{}

/** The job settings cannot be used. */
export class InvalidJobSettings extends Schema.TaggedError<InvalidJobSettings>()("InvalidJobSettings", {
  reason: Schema.String
}) {}

/** How the Engine sends Crawls' webhooks. */
export interface WebhookSettings {
  /**
   * The webhooks' own allow-list, apart from `allow`, the Guard's for pages:
   * the private, loopback, link-local or cloud-metadata destinations a
   * webhook may reach, each a host name, an IP address or a CIDR range, as
   * `allow` takes them, and the only ones it may reach over plain http. None
   * by default, so that a caller who may submit a Crawl reaches no such
   * destination unless the user opened it for webhooks.
   */
  readonly allow?: ReadonlyArray<string>
}

/** How to run the Engine. */
export interface EngineOptions {
  /** The browser Sessions run in, headless and, for headed Sessions, with windows. */
  readonly browser: SessionPool.SessionPoolOptions["browser"]
  /** The location database: a MaxMind DB file with city records, such as DB-IP Lite City. */
  readonly locationDatabase: string
  /**
   * The state directory, where the Engine keeps its state, such as
   * Playbooks, cached pages and jobs, private to this user. Created if needed.
   */
  readonly stateDirectory: string
  /** Where Sessions leave from; Direct, from this machine's own address, without one. */
  readonly proxySource?: SessionPool.ProxySource
  /** The IP echo endpoint; the default one if not given. */
  readonly echoEndpoint?: string
  /**
   * How long, in milliseconds, a Direct Session reuses the Exit IP the last
   * Direct check learned, instead of checking its own: an hour unless given
   * (`defaultDirectExitIpMaxAgeMs`), and with 0, every Session checks its
   * own. Kept in memory by this Engine alone. Sessions through a Proxy
   * Source each check their own exit whatever it is. A change of the
   * machine's network, as a VPN turned on, is not watched for: Sessions keep
   * the Exit IP learned before it until it is this old.
   */
  readonly directExitIpMaxAgeMs?: number
  /**
   * The DNS-over-HTTPS server that the Relay asks, through the Proxy Source,
   * for the addresses of a name request. Without one, such a request gets no
   * address through a Proxy Source.
   */
  readonly nameResolver?: NameResolverUrl
  /** Destinations on a private network that the Guard lets through. */
  readonly allow: ReadonlyArray<string>
  /** How Crawls' webhooks are sent; each setting left out takes its default, as `WebhookSettings` gives it. */
  readonly webhooks?: WebhookSettings
  /**
   * How hard the Engine may load each Site, across all its Sessions; each
   * limit left out takes its default, as `Politeness.SiteLimits` gives it.
   */
  readonly siteLimits?: Politeness.SiteLimitsSettings
  /**
   * How the Playbooks learn and forget: the Mode each pinned Site's attempts
   * are to start in, how long a Site is kept after its latest attempt, and
   * the share of requests in `auto` with `httpInAuto` that probe a cheaper
   * Mode.
   * Each setting left out takes its default, as `Playbook.PlaybookSettings`
   * gives it.
   */
  readonly playbooks?: Playbook.PlaybookSettingsInput
  /**
   * When the Session Pool replaces its browser: one that stops answering,
   * at once, and one that has started a number of Sessions or grown past a
   * memory size, once its open Sessions end. Each limit left out takes its
   * default, as `BrowserHealth.BrowserLimits` gives it.
   */
  readonly browserLimits?: BrowserHealth.BrowserLimitsSettings
  /**
   * How each browser starts: `Browser.launch` if not given. Another is for
   * tests that run the Engine on a stand-in browser, as the Session Pool's
   * own tests do, so that what is answered before any page is loaded can be
   * tested through the Engine's interfaces without a browser.
   */
  readonly launch?: SessionPool.SessionPoolOptions["launch"]
  /**
   * The maximum age, in milliseconds, of the cached results a request that
   * names none takes: 0 unless given, so that every page is fetched live.
   */
  readonly maxAgeMs?: number
  /**
   * How long, in milliseconds, a cached result is kept before it is
   * removed: 7 days unless given, at most a century, and never less than
   * `maxAgeMs`. A request that allows an older result takes none older.
   * Given, it also removes sooner the results already kept with a longer
   * time, by this Engine or another on the same state directory: this
   * Engine serves none older than it at the time a lookup starts, and
   * removes them once past it, at its first pass after that and after the
   * hour a write of the cache may take since they were stored. It lowers
   * their stored times, for the other Engines, a batch at a time as its
   * disk holds the change above the floor of free space, waiting for a
   * later pass otherwise. Left out, it lowers nothing, and neither does a
   * shorter `maxAgeMs`.
   */
  readonly keepCachedForMs?: number
  /** How the Engine runs jobs; each setting left out takes its default, as `JobSettings` gives it. */
  readonly jobs?: JobSettingsInput
  /**
   * How many worker processes turn pages into Formats and measure them for
   * their Verdicts, so that reading a large page, which can take seconds,
   * does not hold the Engine's own thread, and the pages of Fetches that end
   * together are read side by side: from 0 to 64, where 0 reads every page on
   * the Engine's thread, and by default as many as the paragraph below gives, at
   * most 4. Each worker is a process of its own, given an empty environment
   * and only the pages it reads. A page of fewer than 1,024 characters is
   * read on the Engine's thread when the worker it would go to is not
   * answering, as while it starts, or has a call in hand, rather than waiting
   * for it, one such read at a time, each in a turn of the event loop of its
   * own; a page inspected in a worker is rendered there, from the parse that
   * worker holds. Nothing can stop a read on the Engine's thread once it
   * runs, and every Fetch waits while it does. Under 1,024 characters, in
   * its steady reads, the costliest page still read took at most 58 ms for
   * an inspection and its render together in the CI runner's image, and
   * 94 ms beside 64 busy processes, and the thread takes each in a turn of
   * its own. Ten such pages at once, read through Content's worker layer
   * with its one worker kept busy, so that each was read on the calling
   * thread, each read timed, held it at most 96 ms for one read, and 114 ms
   * beside the load. A major collection by V8 can add about a fifth of a
   * second to any read on the Engine's thread, as to anything else it does,
   * whatever the page's size. The default
   * politeness limits pace the starts of the attempts of a Fetch's Site, the
   * Site of the URL it asks for: at most one a second,
   * with at most two in flight. Each attempt can read its page more than
   * once, whatever Site the page it reaches is on, after a redirect or a
   * later navigation: an inspection and a render, and in a browser Mode
   * another inspection when its wait condition holds, after its actions, and
   * for each document the page goes on to; and while it waits for text, a
   * read of the page's text at each check, at least 100 ms apart, until the
   * text shows or the page's time runs out. So two attempts waiting for text
   * can ask for about twenty such reads a second. Each such check renders the
   * whole page's text and searches for no main content, so it takes less than
   * a whole read.
   *
   * Each worker has a heap of 2 GiB (`contentWorkerHeapMb`). By default, one
   * for each processor but one, at most 4, and no more than fit in half the
   * memory the Engine's process may use, its container's limit when it has
   * one, each counted at `contentWorkerMemory`; one at least. A number given
   * is kept, and the Engine warns as it starts when those workers at their
   * limit could take more than half that memory. A page that alone runs its
   * worker out of memory fails its Fetch with `InvalidRequest`, and a page
   * whose Fetch runs out of time while it is read ends its worker, the Fetch
   * ending at its time with `Timeout`; either way the worker starts again for
   * the pages that follow. With 0, nothing bounds what reading a page takes
   * but the Engine's own heap, and nothing ends a page's reading: it holds
   * the Engine's thread until it is done, however long that takes, and every
   * other Fetch waits meanwhile.
   */
  readonly contentWorkers?: number
  /**
   * The longest body, in MiB, a Fetch reads whole of one response, once the
   * browser has undone its content encoding (`MaxBodyMiB`): 100 unless given.
   * A response read whole whose body is longer, or whose `Content-Length`
   * says so, fails its Fetch with `InvalidRequest`, whatever the Retry Rules
   * say, its message naming the bound, and nothing of it is kept; the
   * request's `actions` give the cases. In `http` Mode every page's body is read
   * whole; in a browser Mode, only one that may be a PDF (see
   * `InvalidRequest`), while the browser loads any other itself, and a file
   * to download that is no PDF, reached by an action, leaves the page where
   * it was. Each body the Engine reads is held in its memory whole, so this
   * bounds what one response can make it take.
   */
  readonly maxBodyMiB?: number
  /**
   * Whether a Fetch in `auto` may return its page before the browser's read
   * of it is in, in its `headless` attempt, on a direct Route. With it, the
   * Engine reads the page's main document as `http` Mode reads a body as soon
   * as its body has arrived, and reads the page's DOM at fixed moments after
   * that: at 0, 250, 500, 1,000 and 2,000 ms, each read followed by a layout
   * snapshot, and once more when nothing it waits for is pending after the
   * 1,000 ms read, unless that moment is close to one of those or leaves no
   * time for the read before the next. A score fitted on pairs of reads of
   * real pages (`completeReadScore`) says how sure the Engine is that the read
   * in hand holds the page, from the document, its requests and, at 1,000 and
   * 2,000 ms, the DOM; a read judged `ok` is returned at the first of those
   * moments where the score reaches its threshold, at 1,000 and 2,000 ms only
   * while no document, script or fetch is pending, nor was at any moment of
   * the DOM's read, but those to analytics, advertising and monitoring hosts,
   * of the requests the page's own DevTools session reports: a frame in a
   * process of its own, as a cross-site frame can be, is not seen. Each read
   * is decided on once the Engine has read it as `http` Mode does, and where
   * the browser's read comes first that is returned instead. Measured on
   * 2026-12-21 on 3,402 pages of 1,240 sites it was not fitted on, the share
   * of early reads that held at least half of a browser's read of the same
   * page was 99.28% for the reads it decided to return early (1,101 of 1,109,
   * observed; 95% interval 98.58% to 99.63%; 32.6% of reads), an estimated
   * 99.14% for the reads the Engine returned early by the rules fixed before
   * the reads that held less were known (924 of 932; 98.32% to 99.56%; 27.4%
   * of reads), and an estimated 99.86% for the reads this returns early (691
   * of 692; 99.19% to 99.97%; about 20% of reads), with checks added after
   * those reads were known that withhold a DOM read while a request the page
   * started was pending during it or as it is returned. A page whose document
   * reads whole and is then rewritten by its scripts can still be returned
   * early, and so can one whose request the browser reports only after a
   * decision has counted the page's requests. The reads at fixed moments are
   * its cost.
   * Its Markdown and text then end with the drawn text its main content left
   * out, under a heading of their own, and its other Formats are as `http`
   * Mode makes them. A read of the main document, which none of its scripts
   * ran on, has the `meta.mode` `http` and the served markup as its
   * `rawHtml`; a read of the DOM, which its scripts built, has the
   * `meta.mode` `headless` and that DOM's HTML as its `rawHtml`, as a
   * `headless` read gives it. Any other page is read by the
   * browser in the same navigation, as without this, and so is every page
   * through a Proxy Source, a request with a wait condition, actions, a
   * Screenshot or `fullPage`, and an attempt in `headed`.
   *
   * Given as `{ at: "bodyEnd", level }` (`Fetcher.CompleteReadsAtBodyEnd`),
   * the Engine decides at the main document's body end alone: it reads that
   * document as `http` Mode reads a body, scores it once, and returns it when
   * the body-end score reaches the threshold of `level`, `strict`, `high`,
   * `balanced` or `eager`, strictest first in the Engine's own score.
   * Nothing of the page is read after that: no DOM read, no layout snapshot,
   * no score, and a page not returned then is the browser's to read, as with
   * this off. A stricter level returns a part of the pages a looser one
   * returns, those the score is surer of. Measured on 2026-12-23 on 22,430
   * pages of sites the score was not fitted on, each read twice by a browser
   * that agreed with itself, the share of early reads that held at least half
   * of a browser's read of the same page, with its 95% interval and the share
   * of pages the level decided to answer early, was (how many a live Fetch
   * returns early is fewer, where the browser's read comes first):
   *
   * - `strict`: 99.30% (1,425 of 1,435; 98.72% to 99.62%), 6.4% of pages;
   * - `high`: 98.78% (3,489 of 3,532; 98.36% to 99.09%), 15.7% of pages;
   * - `balanced`: 98.15% (5,738 of 5,846; 97.77% to 98.47%), 26.1% of pages;
   * - `eager`: 96.35% (10,215 of 10,602; 95.98% to 96.69%), 47.3% of pages.
   *
   * Given as `{ at: "bodyEndAndHalfSecond", level }`
   * (`Fetcher.CompleteReadsWithSecondLook`), at `high`, `balanced` or
   * `eager`, the Engine decides at the body's end as above, and takes a
   * second look about 500 ms after it at a page not returned there: from the
   * page's requests, its metrics and layout size at 100, 250 and 500 ms, its
   * load events by then and one read of its HTML at 500 ms, it returns the
   * served document's read when the second look's score reaches the level's
   * threshold. It reads nothing more of the page after that. As the body
   * ends, it enables the page's metrics, which count from then; the reads
   * that follow are made only while the page has not been returned or left
   * to the browser. Measured on 2026-12-23 on 10,206 such pages, of sites
   * none of the score's parts was fitted or chosen on, the share of early
   * reads that held at least half of a browser's read, with its 95%
   * interval and the share of pages answered early at either moment, was:
   *
   * - `high`: 97.64% (5,002 of 5,123; 97.19% to 98.02%), 50.2% of pages;
   * - `balanced`: 96.27% (6,399 of 6,647; 95.79% to 96.70%), 65.1% of pages;
   * - `eager`: 94.27% (7,515 of 7,972; 93.74% to 94.76%), 78.1% of pages.
   *
   * At `strict`, a second look is valid only with `earlyReadMemory`, and
   * only a score with memory models takes it: a page of a Site with memory
   * is decided by those models at both moments, and any other page as at
   * `{ at: "bodyEnd", level: "strict" }`.
   *
   * Off unless given.
   */
  readonly completeReadsInAuto?: Fetcher.CompleteReadsInAuto
  /**
   * The score `completeReadsInAuto` decides by: the Engine's own
   * (`completeReadScoreFile`) unless given.
   */
  readonly completeReadScore?: CompleteReadScore
  /**
   * Whether the early answers of `completeReadsInAuto` at a level learn from
   * each Site's earlier pages, its Playbook keeping how much of the
   * browser's read each page's early read held
   * (`FetcherOptions.earlyReadMemory`). Off unless given.
   */
  readonly earlyReadMemory?: boolean
  /**
   * The rates from which each result's `meta.cost` gives an estimated
   * price: none unless given, and then no result has a price.
   */
  readonly rates?: Cost.RatesSettings
  /**
   * How many bytes the Engine keeps free on its state directory's disk for
   * its own writes, such as starting a job's page, cancelling a job or
   * opening its database: 1 GiB unless given (`defaultMinFreeBytes`). With
   * 0, it keeps none, and checks no room at all. The room counts the
   * database's free pages, which a removed job leaves, since the database
   * never shrinks, but for the part of the floor the file system's free
   * space keeps alone (`Storage.keptOnFileSystem`), 231,071,003 bytes or
   * all of a smaller floor: 64 MiB for the Engine's own writes through the
   * database's log, and one transaction of a removal, which writes about
   * the size of what it removes there. A removal takes a job's events in
   * transactions of their own, apart from its items, and the part counts
   * the two together, so that it holds a transaction of either: a page's
   * request, its Site and its result, with a copy of the request in the
   * index of keys and its row apart, since an item of a kind with keys may
   * be all key and any Engine on the state directory removes a job of any
   * kind past its time; and the rows of a transaction of a job's events,
   * which may lie apart.
   * It keeps room for each page being fetched, in any Engine on the state
   * directory, for the most its result may write, and for what the
   * database's write-ahead log holds, which a checkpoint may still copy
   * into its pages. The smallest floor that keeps these promises is one of
   * that part's full size: a smaller one above 0, all of it kept on the
   * file system, keeps less, such as no room for the cancel of a large
   * Batch.
   * The marks that tell a Batch it waits are among the Engine's own writes,
   * within that part: about 53 bytes for each Batch each time it starts to
   * wait.
   * - Short of room for the floor and one more page, the job queue starts
   *   no page of any Batch: they wait in the queue, and each Batch with a
   *   page left to start, its Site not held back, gets `batchWaiting`,
   *   until the room holds that and a quarter of the floor more of what it
   *   fell short of, the room above the floor or the file system's free
   *   space, as jobs expire or the disk is freed. Each gets
   *   `batchResumed` as its own next page starts.
   * - Short of room only for every page being fetched and the next, or only
   *   for the margin of the Batches that wait, the next waits, without an
   *   event, until one being fetched ends or the margin is met.
   * - A room that cannot be read is no reason to stop: the floor fails
   *   open. Batches that wait keep waiting; everything else, pages, submits
   *   and the cache, goes on as without a floor, with a warning.
   * - A Batch whose requests do not fit above it is refused with `Internal`,
   *   and a Fetch's result whose file would not fit is returned but not
   *   cached.
   *
   * The floor guards against the Engine's own stored data filling the disk:
   * a Batch's requests and results, and the cache's files. A reader that
   * keeps the database's log from being folded back for long, as another
   * program holding a read transaction does, lets the Engine's own small
   * writes add to the log past the part of the floor kept for them: a
   * lease's renewals, the Playbooks' attempts. As with another program that
   * fills the disk, the floor cannot keep room from that.
   *
   * Another program that fills the disk can still stop the Engine. The
   * floor can be undershot by the cache's files the other Engines on the
   * state directory are writing at once, each as large as the Fetch's result
   * it keeps, a screenshot's included: job items are counted across Engines,
   * and a cache's files only within the Engine that writes them.
   */
  readonly minFreeBytes?: number
  /**
   * The release check, which reads the release list it names at most once a
   * day, over this machine's own connection, and warns while the list has a
   * security build newer than the browser the Engine runs. None unless
   * given: the Engine then asks nothing of any list.
   */
  readonly releaseCheck?: ReleaseCheck.ReleaseCheckOptions
  /** How Search is set up: the backend a Search whose request names none searches on, when given. */
  readonly search?: Searcher.SearcherSettings
}

/**
 * The complete reads' setting with the score it decides by, when the switch
 * is on, as the Engine decoded and checked them as it started, and whether
 * that score was given in place of the Engine's own.
 */
export interface CompleteReads {
  readonly setting: Exclude<Fetcher.CompleteReadsInAuto, false>
  readonly score: CompleteReadScore
  readonly given: boolean
}

/**
 * The cache's settings, from the Engine's: its maximum age, how long it
 * keeps results, and its partition. The partition keys complete reads by
 * `completeReads`, the setting and the score the Fetcher decides by as the
 * Engine decoded and checked them, none with the switch off, not by the
 * values `options` holds, so that what the cache keys results by is what
 * decided them, even if those values changed after they were read.
 */
export const cacheSettings = (options: EngineOptions, completeReads?: CompleteReads): Cache.CacheSettings => {
  const { completeReadScore: _score, completeReadsInAuto: _setting, ...others } = options
  return {
    ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }),
    ...(options.keepCachedForMs === undefined ? {} : { keepCachedForMs: options.keepCachedForMs }),
    partition: cachePartition({
      ...others,
      ...(completeReads === undefined ? {} : {
        completeReadsInAuto: completeReads.setting,
        ...(completeReads.given ? { completeReadScore: completeReads.score } : {})
      })
    })
  }
}

/**
 * Why the Engine could not start: its settings, its state, the browser, the
 * location database, or the Persona library.
 */
export type EngineUnavailable =
  | Guard.InvalidAllowEntry
  | WebhookPost.InvalidWebhookAllowEntry
  | InvalidContentWorkers
  | InvalidMaxBodyMiB
  | Fetcher.InvalidMaxBodyBytes
  | Fetcher.InvalidCompleteReadsInAuto
  | UnreadableScore
  | BrowserHealth.InvalidBrowserLimits
  | Politeness.InvalidSiteLimits
  | InvalidJobSettings
  | InvalidMinFreeBytes
  | InvalidDirectExitIpMaxAgeMs
  | Cache.InvalidCacheSettings
  | Cost.InvalidRates
  | Playbook.InvalidPlaybookSettings
  | Storage.StorageUnavailable
  | Storage.MigrationFailed
  | Relay.InvalidProxySource
  | Relay.NodeWithoutFfi
  | ProcessMemory.MemoryUnreadable
  | SessionPool.CountryUnavailable
  | LocationDatabase.LocationDatabaseUnavailable
  | Browser.BrowserLaunchError
  | PersonaLibrary.PersonaLibraryError

/**
 * What an Engine has found of a newer release's version of its state
 * directory's database (`Storage.Newer`), as the contract's
 * `EngineOutdated`, which its interfaces answer every request with from
 * then on (`answeringOutdated`), but for those that stop it: what it has
 * found so far (`now`), and a wait until it finds it (`found`), for what an
 * interface keeps open, as a DevTools client's connection. An Engine gives
 * its own (`layer`); without one, as for a test's handlers, none is found.
 */
export const Outdated = Context.Reference<{
  readonly now: Effect.Effect<Option.Option<EngineOutdated>>
  readonly found: Effect.Effect<EngineOutdated>
}>("xrio/engine/Engine/Outdated", { defaultValue: () => ({ now: Effect.succeedNone, found: Effect.never }) })

/** The contract's `EngineOutdated` for the newer version Storage found. */
export const outdatedOf = (found: Storage.NewerDatabase): EngineOutdated =>
  new EngineOutdated({ message: found.message, databaseVersion: found.found, knownVersion: found.known })

/** `Outdated` as Storage finds it (`Storage.Newer`), as an Engine gives it (`layer`). */
export const outdatedLayer = Layer.effect(
  Outdated,
  Effect.map(Storage.Storage, ({ newer }) => ({
    now: Effect.map(newer.foundNow, Option.map(outdatedOf)),
    found: Effect.map(newer.found, outdatedOf)
  }))
)

/**
 * `error`, or, once the Engine has found a newer version of its database
 * (`Outdated`), `EngineOutdated` in its place: for a failure that comes
 * apart from a request's own end, as a stream's after its answer began.
 */
export const outdatedInPlaceOf = <E>(error: E): Effect.Effect<E | EngineOutdated> =>
  Effect.flatMap(Outdated, ({ now }) => Effect.map(now, (found) => Option.isSome(found) ? found.value : error))

/**
 * `request`, a request to the Engine, refused with `EngineOutdated` once the
 * Engine has found a newer version of its database (`Outdated`): before it
 * starts, and in place of whatever it ends with once one is found, its
 * answer as its failure, as when its own statement was the first Storage
 * refused for it, or a write of its own was refused while it still
 * answered, as a cached result's: an older Engine cannot vouch for what it
 * answers once a newer one serves its state. One interrupted ends so. A
 * request whose answer reports a write it committed, as a job's submission,
 * whose answer, the job's id, is the one way its caller can follow the job
 * the newer Engine runs, keeps it (`commits`), so that its caller does not
 * submit the job again.
 */
export const answeringOutdated = <A, E, R>(
  request: Effect.Effect<A, E, R>,
  options: { readonly commits?: boolean } = {}
): Effect.Effect<A, E | EngineOutdated, R> =>
  Effect.gen(function*() {
    const { now } = yield* Outdated
    const before = yield* now
    if (Option.isSome(before)) return yield* Effect.fail(before.value)
    const ended = yield* Effect.exit(request)
    if (Exit.isFailure(ended) && Cause.hasInterrupts(ended.cause)) return yield* ended
    if (Exit.isSuccess(ended) && options.commits === true) return yield* ended
    const after = yield* now
    return Option.isSome(after) ? yield* Effect.fail(after.value) : yield* ended
  })

/**
 * The job queue, which runs Batches and Crawls with the Fetcher under the
 * politeness limits that the Fetcher keeps to, with the job settings. A page
 * of a Site held for longer than it may wait is not kept back, so that it
 * fails at once, as a Fetch would, instead of waiting in the queue for the
 * hold. The Crawls' robots.txt files are read in the queue's scope, so that
 * its close stops the reads still going on, before the Fetcher closes. A
 * Crawl's webhook, which its database keeps beside the job, goes first as
 * the job's removal begins, which waits while deliveries to it are still to
 * send (`WebhookOutbox.removalHold`).
 */
const jobQueue = (settings: typeof JobSettings.Type, floor: Storage.Floor | undefined) =>
  Layer.unwrap(Effect.gen(function*() {
    const politeness = yield* Politeness.Politeness
    const pages = { maxSiteWaitMs: settings.maxSiteWaitMs }
    return JobQueue.layer({
      ...(floor === undefined ? {} : { floor }),
      handlers: [Batcher.handler(pages), yield* Crawler.handler(pages)],
      concurrency: settings.concurrency,
      lease: Duration.millis(settings.leaseMs),
      keepEndedFor: Duration.millis(settings.keepEndedForMs),
      maxStoredBytes: settings.maxStoredBytes,
      jobTables: WebhookOutbox.jobTables,
      removalHold: WebhookOutbox.removalHold,
      sites: {
        maxInFlight: politeness.limits.maxInFlight ?? Number.POSITIVE_INFINITY,
        intervalMs: politeness.limits.intervalMs,
        holds: politeness.holds(settings.maxSiteWaitMs)
      }
    })
  }))

/**
 * The outbox of Crawls' webhooks, in Storage, with its default lease, which
 * is within its bounds, so that building it cannot fail.
 */
const webhookOutbox = WebhookOutbox.layer().pipe(Layer.orDie)

/**
 * The webhooks' post, under a Guard of their own allow-list, with which the
 * Crawler checks a webhook's URL at submit and the sender posts each try.
 */
const webhookPost = (settings: WebhookSettings = {}) => WebhookPost.layer({ allow: settings.allow ?? [] })

/** Sends Crawls' deliveries in the background, on the outbox, the post and the Crawler, until the Engine closes. */
const webhookSender = WebhookSender.sending.pipe(Layer.provideMerge(WebhookSender.layer))

/** The complete reads as the Engine checked them, with the score the Fetcher takes (`CheckedScore`). */
interface CheckedReads extends CompleteReads {
  readonly score: CheckedScore
}

/**
 * `score`, refused when `setting` decides at the body's end at a level and
 * the score has no body-end model or no threshold at its level, or when it
 * takes a second look after it and the score has no second look or none at
 * its level, so that the Engine never starts with a setting under which a
 * moment it decides at could return no page; and, when `remembers`
 * (`earlyReadMemory`) and the score has memory models, when those have no
 * model or no threshold at the level for a moment the setting decides at,
 * so that no page of a Site with memory is left undecided there. A second
 * look at `strict`, which only the memory models take, needs them whatever
 * the score holds beside them.
 */
const scoreAtLevel = Effect.fn("Engine.scoreAtLevel")(function*(
  score: CheckedScore,
  setting: Exclude<Fetcher.CompleteReadsInAuto, false>,
  remembers: boolean
) {
  if (setting === true) return score
  if (!score.models.some((model) => model.moment === "bodyEnd")) {
    return yield* new UnreadableScore({ reason: "the score has no body-end model" })
  }
  if (score.levels?.[setting.level] === undefined) {
    return yield* new UnreadableScore({ reason: `the score has no threshold at the level ${setting.level}` })
  }
  if (
    setting.at === "bodyEndAndHalfSecond" && setting.level !== "strict" &&
    score.secondLook?.levels[setting.level] === undefined
  ) {
    return yield* new UnreadableScore({ reason: `the score has no second look at the level ${setting.level}` })
  }
  const memory = remembers ? score.memory : undefined
  if (setting.at === "bodyEndAndHalfSecond" && setting.level === "strict" && memory === undefined) {
    return yield* new UnreadableScore({ reason: "the score has no second look with memory at the level strict" })
  }
  if (memory !== undefined && memory.bodyEnd.levels[setting.level] === undefined) {
    return yield* new UnreadableScore({
      reason: `the score has no body-end model with memory at the level ${setting.level}`
    })
  }
  if (
    memory !== undefined && setting.at === "bodyEndAndHalfSecond" &&
    memory.secondLook?.levels[setting.level] === undefined
  ) {
    return yield* new UnreadableScore({
      reason: `the score has no second look with memory at the level ${setting.level}`
    })
  }
  return score
})

/**
 * The Engine: its Guard, its Relay, the location database, the Session
 * Pool, which starts the browser, the politeness limits, its Storage in the
 * state directory, the Playbooks, the cache, the Fetcher, which teaches the
 * Playbooks, the job queue in Storage, which runs Batches through the
 * Batcher and Crawls through the Crawler, and is read for a job of either
 * kind through `Jobs`, the sender of Crawls' webhooks, from the outbox the
 * Crawler keeps them in, the Searcher, which fetches
 * results pages through the Fetcher, and the Mapper, which reads sitemaps
 * and pages through it, wired together as every interface needs them. The
 * Session Pool is given too, for an interface that hands Sessions to clients
 * outside the Engine, as the raw CDP endpoint hands its Client Sessions,
 * which share the Fetcher's browsers. Closing the Layer first hands the
 * pages of jobs it was fetching back to the queue, then waits for the
 * Fetches and diagnoses whose own time ran out, and what a Search or a Map
 * stopped as its time ran out, to finish closing their pages and Sessions,
 * which they do after answering, then stops the browser, and then closes
 * the database. Before the browser starts, on Linux, it lowers this
 * process's core size limit to 1 byte, so that the browser and every other
 * process it starts inherit it (`CoreSizeLimit`). Storage opens the state
 * directory once, after the settings are read and before anything else, and
 * every part of the Engine takes the path it resolved to, which the Layer
 * also gives as `Storage.StateDirectory`. With `releaseCheck`, the release
 * check runs beside it, from once the browser has started, and stops before
 * the browser does; the Layer gives what it has found
 * (`ReleaseCheck.ReleaseCheckStatus`), `off` without it. It gives what
 * Storage finds of a newer release's version of the database (`Outdated`),
 * and its work in the background stops once Storage finds one
 * (`Storage.untilNewer`). As it starts, before anything else, it warns when
 * Node's own tracing or debugging of requests is on, which records the
 * requests it makes (`RequestTracing`).
 */
export const layer = (
  options: EngineOptions
): Layer.Layer<
  | Fetcher.Fetcher
  | Playbook.Playbooks
  | Batcher.Batcher
  | Crawler.Crawler
  | Jobs.Jobs
  | Searcher.Searcher
  | Mapper.Mapper
  | Storage.StateDirectory
  | SessionPool.SessionPool
  | ReleaseCheck.ReleaseCheckStatus,
  EngineUnavailable,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> => {
  const guard = Guard.layer({ allow: options.allow })
  // One Content service, and with it one set of workers, for the Session
  // Pool's checks and the Fetcher's pages.
  const content = contentLayer(options.contentWorkers)
  // One Relay, for the Session Pool's Sessions and the Searcher's own client,
  // which leaves by a Session's Route through it.
  const relay = Relay.layer(options.nameResolver === undefined ? {} : { nameResolver: options.nameResolver }).pipe(
    Layer.provide(guard)
  )
  const pool = SessionPool.layer({
    browser: options.browser,
    ...(options.proxySource === undefined ? {} : { proxySource: options.proxySource }),
    ...(options.echoEndpoint === undefined ? {} : { echoEndpoint: options.echoEndpoint }),
    ...(options.directExitIpMaxAgeMs === undefined ? {} : { directExitIpMaxAgeMs: options.directExitIpMaxAgeMs }),
    ...(options.browserLimits === undefined ? {} : { browserLimits: options.browserLimits }),
    ...(options.launch === undefined ? {} : { launch: options.launch })
  }).pipe(
    Layer.provide(Layer.mergeAll(
      relay,
      LocationDatabase.layer(options.locationDatabase),
      content
    ))
  )
  // One Storage, so that the Playbooks, the cache and the job queue share one
  // database, with the room left on its disk, which the floor of free space
  // reads, and the state directory as it opened it.
  const storage = Storage.roomLayer().pipe(Layer.provideMerge(Storage.layer(options.stateDirectory)))
  const playbooks = (floor: Storage.Floor | undefined) => Playbook.layer(options.playbooks, floor)
  const cache = (directory: string, floor: Storage.Floor | undefined, completeReads: CheckedReads | undefined) =>
    Cache.layer(directory, { ...cacheSettings(options, completeReads), ...(floor === undefined ? {} : { floor }) })
  // One set of politeness limits, so that the job queue reads the limits
  // the Fetcher keeps to.
  const fetcher = (
    directory: string,
    rates: Cost.Rates,
    maxBodyMiB: number,
    floor: Storage.Floor | undefined,
    completeReads: CheckedReads | undefined
  ) =>
    Fetcher.layer({
      rates,
      maxBodyBytes: maxBodyMiB * Fetcher.mebibyte,
      ...(completeReads === undefined ? {} : {
        completeReadsInAuto: completeReads.setting,
        completeReadScore: completeReads.score,
        ...(options.earlyReadMemory === true ? { earlyReadMemory: true } : {})
      })
    }).pipe(
      // Keyed by the setting and the score the Fetcher is given, as the Engine decoded and checked them.
      Layer.provide(Layer.mergeAll(content, guard, cache(directory, floor, completeReads))),
      // The Session Pool is given beside the Fetcher, so that the raw CDP endpoint's Sessions share its browsers.
      Layer.provideMerge(Layer.mergeAll(pool, playbooks(floor), Politeness.layer(options.siteLimits))),
      Layer.provide(CoreSizeLimit.layer)
    )
  // The job settings, the rates, the longest body and the complete reads'
  // score are read before anything starts. The job queue is built after the
  // Fetcher, so closed before it: no page of a job is left running in a
  // browser that has stopped. Storage is opened first, so that a state
  // directory it cannot use stops the Engine before the browser starts, and
  // closed last.
  return Layer.unwrap(
    Effect.all([
      Schema.decodeEffect(JobSettings)(options.jobs ?? {}).pipe(
        Effect.mapError((error) => new InvalidJobSettings({ reason: error.message }))
      ),
      Schema.decodeEffect(Cost.Rates)(options.rates ?? {}).pipe(
        Effect.mapError((error) => new Cost.InvalidRates({ reason: error.message }))
      ),
      Schema.decodeEffect(MaxBodyMiB)(options.maxBodyMiB ?? Fetcher.defaultMaxBodyMiB).pipe(
        Effect.mapError((error) => new InvalidMaxBodyMiB({ reason: error.message }))
      ),
      Schema.decodeEffect(Schema.UndefinedOr(MinFreeBytes))(options.minFreeBytes).pipe(
        Effect.mapError((error) => new InvalidMinFreeBytes({ reason: error.message }))
      ),
      // Read here, though only the Session Pool uses it, so that a value it cannot use stops the Engine before
      // anything starts.
      Schema.decodeEffect(Schema.UndefinedOr(DirectExitIpMaxAgeMs))(options.directExitIpMaxAgeMs).pipe(
        Effect.mapError((error) => new InvalidDirectExitIpMaxAgeMs({ reason: error.message }))
      ),
      // The switch and its memory's, then its score, read only with it on, so that an Engine without it reads nothing
      // more as it starts; a score given is checked as the file is.
      Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.Boolean))(options.earlyReadMemory).pipe(
        Effect.mapError((error) =>
          new Fetcher.InvalidCompleteReadsInAuto({ reason: `earlyReadMemory: ${error.message}` })
        ),
        Effect.andThen(
          Schema.decodeUnknownEffect(Schema.UndefinedOr(Fetcher.CompleteReadsInAuto), { onExcessProperty: "error" })(
            options.completeReadsInAuto
          ).pipe(Effect.mapError((error) => new Fetcher.InvalidCompleteReadsInAuto({ reason: error.message })))
        ),
        Effect.flatMap((setting) => {
          const refusal = setting === undefined
            ? undefined
            : Fetcher.secondLookRefusal(setting, options.earlyReadMemory === true)
          return refusal === undefined
            ? Effect.succeed(setting)
            : Effect.fail(new Fetcher.InvalidCompleteReadsInAuto({ reason: refusal }))
        }),
        // Kept, not refused, so that a user who keeps the setting and names a Proxy Source for one run is not stopped,
        // but told once that it does nothing there.
        Effect.tap((setting) =>
          setting === undefined || setting === false || options.proxySource === undefined
            ? Effect.void
            : Effect.logWarning(proxiedCompleteReads)
        ),
        Effect.flatMap((setting) =>
          setting === undefined || setting === false
            ? Effect.succeed(undefined)
            : Effect.suspend(() => {
              const given = options.completeReadScore
              return (given === undefined ? readScore(completeReadScoreFile) : checkScore(given, "completeReadScore"))
                .pipe(
                  Effect.flatMap((score) => scoreAtLevel(score, setting, options.earlyReadMemory === true)),
                  Effect.map((score): CheckedReads => ({ setting, score, given: given !== undefined }))
                )
            })
        )
      )
    ]).pipe(
      Effect.map(([settings, rates, maxBodyMiB, minFreeBytes, , completeReads]) =>
        Layer.unwrap(Effect.gen(function*() {
          const room = yield* Storage.StorageRoom
          const stateDirectory = yield* Storage.StateDirectory
          const floor = yield* floorOf(minFreeBytes, room.read)
          const engine = Layer.mergeAll(
            // The job routes' reader of any kind on the same queue as the
            // Batcher and the Crawler it asks; and the webhooks' sender, on
            // the same Crawler and outbox, which stops before them.
            Layer.merge(Jobs.layer, webhookSender).pipe(
              Layer.provideMerge(Layer.merge(Batcher.layer, Crawler.layer)),
              Layer.provideMerge(Layer.merge(webhookOutbox, webhookPost(options.webhooks))),
              Layer.provide(jobQueue(settings, floor).pipe(Layer.provide(guard)))
            ),
            Searcher.layer(options.search, rates).pipe(Layer.provide(Layer.merge(guard, relay))),
            Mapper.layer.pipe(Layer.provide(guard))
          ).pipe(
            Layer.provideMerge(fetcher(stateDirectory.path, rates, maxBodyMiB, floor, completeReads)),
            Layer.provideMerge(Layer.succeed(Storage.StateDirectory, stateDirectory))
          )
          // On the Fetcher's own pool, which the build shares, so that it
          // reads the browser that pool started, and closes before it, and
          // given the state directory as Storage opened it, for `autoUpdate`.
          // The core size limit comes first, whichever builds the pool.
          return options.releaseCheck === undefined
            ? Layer.mergeAll(engine, ReleaseCheck.statusOff, outdatedLayer)
            : Layer.mergeAll(
              engine,
              ReleaseCheck.layer(options.releaseCheck).pipe(
                Layer.provide(pool),
                Layer.provide(Layer.succeed(Storage.StateDirectory, stateDirectory))
              ),
              outdatedLayer
            )
              .pipe(
                Layer.provide(CoreSizeLimit.layer)
              )
        })).pipe(Layer.provide(storage))
      )
    )
  ).pipe(Layer.provide(RequestTracing.layer))
}
