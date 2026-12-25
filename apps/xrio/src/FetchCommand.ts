// SPDX-License-Identifier: AGPL-3.0-only
import { Engine, Fetcher, Guard, SessionPool } from "@xrio-ai/engine"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import {
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  FetchRequest,
  FetchUrlsRequest,
  Format,
  Internal,
  InvalidRequest,
  maxScreenshotSize,
  type Mode,
  ScreenshotArea,
  toErrorBody,
  Warning,
  XrioError
} from "xrio-contract"
import { type ReadErrorBody, ReadFetchResponse, type ReadFetchUrlsResponse, type UnknownError } from "xrio-sdk/effect"
import { configFlag } from "./ConfigFile.ts"
import { type Connected, EngineConnection } from "./EngineConnection.ts"
import { storageLine } from "./EngineLines.ts"
import { engineUnavailable, exitCodes } from "./ExitCode.ts"
import {
  type Content,
  failToStart,
  failWith,
  failWithBody,
  sayNoScreenshot,
  screenshotNotWritten,
  sentence,
  warn,
  writeContent,
  writeFetched,
  writePages,
  writeRefusedContent,
  writeScreenshotOf
} from "./Output.ts"
import { pageFlags, pageOptionsOf } from "./PageOptions.ts"
import { agentMaxAgeMs, agentMaxAgeMsOf, durationInWords } from "./Remembered.ts"
import {
  allowEntryProblem,
  describeSource,
  engineOptionsFor,
  nameTheBrowser,
  proxyProblem,
  proxySourceOf,
  type Reads,
  readSettings,
  settingsFlags,
  telemetry,
  telemetryProblem,
  valuesOf
} from "./Settings.ts"
import { failToConnect, failWithClientError, failWithUnknownError } from "./ThroughEngine.ts"
import { withWidevineModule } from "./WidevineCommand.ts"
import { EngineLoadsWidevine } from "./WidevineRelease.ts"

const fetchFlags = {
  urls: Argument.String("url").pipe(
    Argument.atLeast(1),
    Argument.withDescription("The pages to fetch, http or https URLs, up to 10; several are written only as JSON")
  ),
  ...pageFlags,
  screenshot: Flag.String("screenshot").pipe(
    Flag.optional,
    Flag.withDescription(
      "Also write a PNG of the page as rendered to this file: its viewport, unless --screenshot-area says page; a response that shows no page, as a PDF the browser would save as a file, writes none and says so; with --json, the output carries the image too, as base64"
    )
  ),
  screenshotArea: Flag.Literals("screenshot-area", ScreenshotArea.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      `With --screenshot, viewport, the default, or page for the whole page, cut at ${
        maxScreenshotSize.width.toLocaleString("en-US")
      } by ${maxScreenshotSize.height.toLocaleString("en-US")} of the image's pixels`
    )
  ),
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      `Read the page live. Without it, where the maxAge setting is left unset, a page read in the last ${
        durationInWords(agentMaxAgeMs)
      } with the same options is written as it was read then, not loaded again, and a line on standard error says so: the page may have changed since, and a read that came back with little in it is written again as it was. A read with --fresh whose Verdict is ok is remembered in place of the earlier read, so a later fetch without it writes the fresh one; one that is blocked, fails or is empty leaves the earlier read as it was`
    )
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the response as JSON, with how it was obtained, or the error as JSON")
  ),
  inProcess: Flag.Boolean("in-process").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Run an Engine in this command's own process, with this command's settings, rather than send the request to the running Engine or start one: for a run that must leave no process behind, or whose settings are not the running Engine's"
    )
  ),
  config: configFlag,
  settings: settingsFlags
}

type FetchInput = Command.Command.Config.Infer<typeof fetchFlags>

const isXrioError = Schema.is(XrioError)

/**
 * Why a Guard cannot take a private destination of the settings' list
 * `read`, `allow` or `webhookAllow`, naming where it came from.
 */
const allowProblem = (entry: string, read: Reads["allow"]) =>
  `${describeSource(read.names, read.source)} cannot be used: ${allowEntryProblem(read.value, entry)}`

/**
 * What another program wrote as the Engine could not start, for its lines to
 * follow `startProblem`'s, each as it wrote it (`failToStart`): the
 * browser's last lines of output, for a browser that did not start; none
 * otherwise.
 */
export const startOutput = (error: Engine.EngineUnavailable): ReadonlyArray<string> =>
  error._tag === "BrowserLaunchError" && error.stderr !== "" ? error.stderr.split("\n") : []

/**
 * Why the Engine did not start, in words for the person who set it up,
 * naming where a setting it could not use came from. Each reason is named
 * for what it is: a reason the Engine gains fails to compile here until it
 * has its own words.
 */
export const startProblem = (
  error: Engine.EngineUnavailable,
  reads: Pick<Reads, "allow" | "webhookAllow" | "proxy" | "contentWorkers" | "maxBodyMiB">
): string => {
  switch (error._tag) {
    case "BrowserLaunchError":
      // Its message may name the browser's path, and names none where the cause is the host's, as for a sandbox the
      // host's restriction stops; the browser's own lines are `startOutput`.
      return error.message
    case "LocationDatabaseUnavailable":
      // What a user of the installed command can do comes first, as what each command does rather than which one
      // fits: which settings name which browser, and what an earlier update left, is the commands' own to read
      // (`LocationDatabaseStep`), and each says why where it fetches nothing. `install` fetches the database this
      // release was tested with and makes the build it pins the default; `update`, run again after one that
      // installed a newer build, fetches that build's and keeps it; or a file of the user's own.
      // The path and the system's reason come last, with no colon before the path. The line's first `word:` starts
      // the cut of a URL's secrets in `xrio`'s output, and a `#` or a `?` after it then cuts the rest of the line:
      // so a path with a `#` loses only the reason, which repeats it, and one with a `word:` before its `#`, as
      // `C:` or `Geo:2026`, loses its own end and the reason, and never what to do, which needs no path: either
      // command fetches to the setting's default place, and a file of the user's own is named by the flag.
      return "No location database. Where no setting names one, xrio browser install fetches the one this release "
        + "was tested with, from the release list, and makes the build this release pins the default browser. After "
        + "an xrio browser update that installed a newer build, run xrio browser update again instead, which fetches "
        + "that build's and keeps it. "
        + "Or name any MaxMind DB file with city records with --location-database. "
        + `Its path is ${error.path}, where the system said: ${error.reason}`
    case "InvalidAllowEntry":
      return allowProblem(error.entry, reads.allow)
    case "InvalidWebhookAllowEntry":
      return allowProblem(error.entry, reads.webhookAllow)
    case "PersonaLibraryError":
      // What the decoder said of the file stays in: this line is xrio's own output to the person who installed the
      // build, whose files they are, and those words are what lets them fix a broken build. A Session's refusal,
      // which reaches a client of the Engine, leaves them out (`SessionPool.libraryRefusal`).
      return `${sentence(SessionPool.libraryRefusal(error))}${error.content === undefined ? "" : `: ${error.content}`}`
    case "InvalidSiteLimits":
      return `The Site limits cannot be used: ${error.reason}`
    case "InvalidBrowserLimits":
      return `The browser limits cannot be used: ${error.reason}`
    case "InvalidPlaybookSettings":
      return `The Playbooks' settings cannot be used: ${error.reason}`
    case "InvalidJobSettings":
      return `The job settings cannot be used: ${error.reason}`
    case "InvalidContentWorkers":
      return `${
        describeSource(reads.contentWorkers.names, reads.contentWorkers.source)
      } cannot be used: ${error.reason}`
    case "InvalidMaxBodyMiB":
    // The Fetcher's own refusal of the same setting, which the Engine reads as MiB first.
    case "InvalidMaxBodyBytes":
      return `${describeSource(reads.maxBodyMiB.names, reads.maxBodyMiB.source)} cannot be used: ${error.reason}`
    // A `StorageUnavailable`'s path is the state directory or its database, and its reason says which failed,
    // SQLite itself included; a `MigrationFailed` has its reason alone.
    case "StorageUnavailable":
    case "MigrationFailed":
      return storageLine(error, "KeepState")
    // Names the Node it needs and why: no setting changes it.
    case "NodeWithoutFfi":
      return error.message
    // No setting makes it readable: the system or this Node lacks the way to read it.
    case "MemoryUnreadable":
      return `The browsers' memory cannot be read here, so their memory limit cannot apply: ${error.reason}`
    case "InvalidCacheSettings":
      return `The cache's settings cannot be used: ${error.reason}`
    case "InvalidRates":
      return `The rates cannot be used: ${error.reason}`
    case "InvalidMinFreeBytes":
      return `The free space to keep (minFreeBytes) cannot be used: ${error.reason}`
    // No setting of the command's gives it: only a program that starts the Engine itself does.
    case "InvalidCompleteReadsInAuto":
      return `completeReadsInAuto cannot be used: ${error.reason}`
    // The score ships in the package and is read only with completeReadsInAuto on: no setting but that one changes it.
    case "UnreadableScore":
      return `The score that completeReadsInAuto decides by cannot be read, so the package is incomplete: ${error.reason}`
    case "InvalidDirectExitIpMaxAgeMs":
      return `How long a Direct Exit IP is reused (directExitIpMaxAgeMs) cannot be used: ${error.reason}`
    // Both come from the proxy's URL: its form, or the country its user name names.
    case "InvalidProxySource":
    case "CountryUnavailable":
      return proxyProblem(reads.proxy, error.reason)
    default:
      return error satisfies never
  }
}

/** What a command line asks `xrio fetch` for: its request, as the Engine reads it, and how the answer is written. */
interface Asked {
  readonly request: FetchRequest | FetchUrlsRequest
  /** The one Format written without `--json`, the request's first. */
  readonly format: Format
  /** The file the Screenshot is written to, when the command line asks for one. */
  readonly screenshotFile: string | undefined
}

/**
 * The request the command line asks for, refused, with the code of an
 * invalid request, where the command line alone shows it cannot be sent:
 * flags that contradict each other, an action that is no JSON, a request
 * every interface would refuse, or an answer that is written only as JSON
 * without `--json`, or what every page shares and no page could be fetched
 * with (`Fetcher.checkPageOptions`), whichever Engine would run it. A
 * refusal names `requestId`. The request takes a cached result up to
 * `maxAgeMs` old, 0 with `--fresh`, and with neither as the Engine's own
 * setting says.
 */
const ask = Effect.fn("xrio.fetch.ask")(
  function*(input: FetchInput, requestId: string, maxAgeMs: number | undefined) {
    const refuse = (error: XrioError) => failWith(error, requestId, input.json)
    // The request's own refusal, whose lines name its fields and quote none of its values, keeps them.
    const refuseRequest = (error: XrioError) => failWith(error, requestId, input.json, undefined, true)
    if (Option.isSome(input.screenshotArea) && Option.isNone(input.screenshot)) {
      return yield* refuse(new InvalidRequest({ message: "--screenshot-area needs --screenshot <file>" }))
    }
    // One file holds one page's Screenshot.
    if (Option.isSome(input.screenshot) && input.urls.length > 1) {
      return yield* refuse(new InvalidRequest({ message: "--screenshot writes one page's Screenshot: give one URL" }))
    }
    const screenshotFile = Option.getOrUndefined(input.screenshot)
    // What every page takes, whether one URL is given or several.
    const pageOptions = {
      ...yield* pageOptionsOf(input, refuse),
      ...(input.fresh ? { maxAgeMs: 0 } : maxAgeMs === undefined ? {} : { maxAgeMs }),
      ...(screenshotFile === undefined
        ? {}
        : { screenshot: Option.match(input.screenshotArea, { onNone: () => ({}), onSome: (area) => ({ area }) }) })
    }
    // One URL is a Fetch of one page, written as it is; several are the pages
    // of a `FetchUrlsRequest`, written as JSON. Decoded as every interface
    // decodes a request, so that a field an action does not take is refused.
    const request: FetchRequest | FetchUrlsRequest = input.urls.length === 1
      ? yield* decodeFetchRequest({ url: input.urls[0], ...pageOptions }).pipe(Effect.catch(refuseRequest))
      : yield* decodeFetchUrlsRequest({ urls: input.urls, ...pageOptions }).pipe(Effect.catch(refuseRequest))
    const asked: Asked = { request, format: request.formats[0], screenshotFile }
    if (asked.request instanceof FetchUrlsRequest && !input.json) {
      return yield* refuse(new InvalidRequest({ message: "Several URLs are written only as JSON: add --json" }))
    }
    if (asked.request.formats.length > 1 && !input.json) {
      return yield* refuse(new InvalidRequest({ message: "Several Formats are written only as JSON: add --json" }))
    }
    // After the refusals of an answer written only as JSON, which came first on `main` too.
    yield* Fetcher.checkPageOptions(request).pipe(Effect.catch(refuse))
    return asked
  }
)

const encodeFetchRequest = (request: FetchRequest) => Effect.orDie(Schema.encodeEffect(FetchRequest)(request))
const encodeFetchUrlsRequest = (request: FetchUrlsRequest) =>
  Effect.orDie(Schema.encodeEffect(FetchUrlsRequest)(request))

const encodeReadMeta = Schema.encodeSync(ReadFetchResponse.fields.meta)

/**
 * How the Fetch that gave `response` ran and what it cost, as an error
 * `xrio` gives after it reports it, with the fields the contract's
 * `FailureMeta` names, as JSON gives them: the Mode and Session of its last
 * attempt, the attempts, the whole Fetch's time and its cost. None for a
 * result from the cache, whose Fetch began no attempt, since the attempts
 * and the cost in its `meta` are those of the load it came from. Taken as
 * the client read them, so that a value this `xrio` does not know, as a
 * newer Engine's Mode, loses none of the cost: the error is written as a
 * body (`failWithBody`), which holds the `meta` as given. Its type is the
 * open one a client reads an error's `meta` with (`ReadErrorBody`), so that
 * a field `FailureMeta` gains is one this must give too.
 */
const failureMetaFor = (
  response: ReadFetchResponse
): NonNullable<(typeof ReadErrorBody.Encoded)["meta"]> | undefined => {
  const meta = encodeReadMeta(response.meta)
  if (meta.cached) return undefined
  const { attempts, cost, mode, session, timingsMs } = meta
  return { mode, session, attempts, timingsMs: { total: timingsMs.total }, cost }
}

/** When a result from the cache, `ageMs` old, was read, in words: "earlier" when its age is not given. */
const readWhen = (ageMs: number | undefined) => ageMs === undefined ? "earlier" : `${durationInWords(ageMs)} ago`

/**
 * What `xrio fetch` says on standard error of a result from the cache, read
 * `ageMs` ago: that it is a read made earlier, how long ago in words, and how
 * to read the page live.
 */
const rememberedLine = (ageMs: number | undefined) =>
  `This page is from the cache, read ${readWhen(ageMs)} and not loaded again; --fresh reads it live`

/**
 * What `xrio fetch` says on standard error of each warning the contract
 * names (`Warning`), for a command that asked for `asked`, its Mode: what it
 * means, and the flags that read the page again for what it may lack. A
 * wait needs a Mode that renders the page, which a command that asks for
 * `http` must name instead; `auto` starts a Fetch with a wait in a browser,
 * though it read the page in `http` without one, so it needs the wait alone.
 */
const warningLines = (asked: Mode): Record<Warning, string> => ({
  frameOnly: "The page showed little but its header, menus, side panels and footer, as an app not yet drawn, an empty "
    + "search, an error or a sign-in page does; if you expected more, "
    + `${asked === "http" ? "--mode auto with " : ""}--wait-for-selector or --wait-for-text waits for it`,
  headingContentLeftOut: "The main content given holds under half of the words the page shows under its own heading, "
    + "as when only one block of a listing, a thread or an article was taken, though about three such pages in ten "
    + "are whole; --full-page gives the whole page",
  smallShareOfPage: "The main content given holds under 30% of the words the page shows outside its frame, as "
    + "when a listing's page gave prose beside its items and not the items, though a short article on a long page is "
    + "flagged too; the frame is its header, menus and footer where they hold no heading, article or main region, "
    + "and its side panels unless one holds the heading that names the page; --full-page gives the whole page"
})

const isKnownWarning = Schema.is(Warning)

/**
 * What `xrio fetch` says on standard error of `warning`, a warning in the
 * `meta` of a result a command that asked for `asked`, its Mode, was given:
 * its line (`warningLines`), or, for one a newer Engine gives that this
 * `xrio` does not know, its name and where to read it.
 */
const warningLine = (warning: string, asked: Mode) =>
  isKnownWarning(warning)
    ? warningLines(asked)[warning]
    : `The Engine gave a warning this xrio does not know, ${warning}; --json writes the result with it`

/**
 * Writes the pages of a Fetch of several URLs (`writePages`), after a line on
 * standard error, when any page is a result from the cache, that says how
 * many are, when the oldest of them was read, and how to read them live.
 */
const writeFetchedPages = Effect.fn("xrio.fetch.writeFetchedPages")(function*(response: ReadFetchUrlsResponse) {
  const { pages } = response.data
  // A page of a status a newer Engine gives is none this knows to be from the cache.
  const cached = pages.flatMap((page) =>
    page.status === "succeeded" && "data" in page && page.meta.cached ? [page.meta.ageMs] : []
  )
  if (cached.length > 0) {
    const ages = cached.filter((ageMs) => ageMs !== undefined)
    const oldest = ages.length === cached.length ? Math.max(...ages) : undefined
    const are = cached.length === 1 ? "is" : "are"
    yield* warn(
      `${cached.length} of the ${pages.length} pages ${are} from the cache, the oldest read ${readWhen(oldest)}, and `
        + "not loaded again; --fresh reads them live"
    )
  }
  return yield* writePages(response)
})

/**
 * Writes the answer to a Fetch of one URL: its Screenshot to its file, when
 * one is asked for, and then the result (`writeFetched`), after a line on
 * standard error for each of its warnings without `--json`, whose `meta`
 * holds them (`warningLine`): a result written as its content alone says
 * nothing else of what the page may lack. A warning's line that standard
 * error cannot take is let go, so that the result and the exit code are as
 * they would be without it. A Screenshot that
 * cannot be written, or a line saying none was written that standard error
 * cannot take, ends `xrio` as an internal failure: the page was fetched, but
 * not all of what was asked for is written, or told. That error reports how
 * the Fetch ran and what it cost, as an error the Fetch itself ended with
 * does (`failureMetaFor`), and `--json` writes it to standard output.
 */
const writeAnswer = Effect.fn("xrio.fetch.writeAnswer")(
  function*(response: ReadFetchResponse, asked: Asked, json: boolean, requestId: string | undefined) {
    const { screenshotFile } = asked
    if (screenshotFile !== undefined) {
      const failed = (message: string) => {
        const meta = failureMetaFor(response)
        const { error } = toErrorBody(new Internal({ message }), requestId)
        return failWithBody({ error, ...(meta === undefined ? {} : { meta }) }, json, exitCodes.internal)
      }
      yield* writeScreenshotOf(screenshotFile, response.data, "the response showed no page").pipe(
        Effect.catchTags({
          PlatformError: (error) => failed(screenshotNotWritten(screenshotFile, error)),
          Exit: () => failed(`Cannot say on standard error that no Screenshot was written to ${screenshotFile}`)
        })
      )
    }
    // The content says nothing of when it was read, and `meta` nothing of how to read it again: so a result from the
    // cache says both beside it, with --json too, whose standard output stays the JSON alone.
    if (response.meta.cached) yield* warn(rememberedLine(response.meta.ageMs))
    if (!json) {
      for (const warning of response.meta.warnings ?? []) {
        yield* warn(warningLine(warning, asked.request.mode)).pipe(Effect.catchTag("Exit", () => Effect.void))
      }
    }
    return yield* writeFetched(response, asked.format, json)
  }
)

/** A page the site refused, as a block carries it. */
type RefusedPage = Content & { readonly screenshot?: { readonly data: string } }

/**
 * Writes a page the site refused, `page`, with `--blocked-page` given,
 * before the block is told: its Screenshot to its file, and its content as
 * a fetched page's, unless the error, written as JSON, carries it. What is
 * told of the Screenshot is beside the block, which says what the site did:
 * a Screenshot that cannot be written is told, and a line of it that cannot
 * be written to standard error is let go, so that the block is still
 * written.
 */
const writeRefusedPage = Effect.fn("xrio.fetch.writeRefusedPage")(
  function*(
    page: RefusedPage | undefined,
    asked: Asked,
    json: boolean
  ) {
    const { screenshotFile } = asked
    if (screenshotFile !== undefined) {
      yield* (page === undefined
        ? sayNoScreenshot(screenshotFile, "the refused page could not be read into its Formats, in time or at all")
        : writeScreenshotOf(
          screenshotFile,
          page,
          "none was drawn of the refused page: its response showed no page, or the browser did not draw it in time"
        ).pipe(
          Effect.catchTag("PlatformError", (unwritten) => warn(screenshotNotWritten(screenshotFile, unwritten)))
        )).pipe(Effect.catchTag("Exit", () => Effect.void))
    }
    if (page !== undefined && !json) yield* writeContent(page, asked.format)
  }
)

/**
 * Writes `page`, the page a site refused that a block carries, before the
 * block is told, as `--blocked-page` asks: given, as `writeRefusedPage`
 * writes it; by default, without `--json`, its content on standard error,
 * marked as what the site answered in place of the page, or in an HTML
 * Format only where it can be read (`writeRefusedContent`), so that
 * standard output stays as empty as for any other failure, and nothing is
 * written to `--screenshot`'s file; and with `--no-blocked-page`, or by
 * default with `--json`, whose error carries the page, nothing.
 */
const writeBlockedPage = (page: RefusedPage | undefined, asked: Asked, input: FetchInput) =>
  Option.match(input.blockedPage, {
    onNone: () => page === undefined || input.json ? Effect.void : writeRefusedContent(page, asked.format),
    onSome: (given) => given ? writeRefusedPage(page, asked, input.json) : Effect.void
  })

/**
 * Writes `error`, an error the Fetch ended with, as either path does: a
 * Block after its page (`writeBlockedPage`), and every error as its error
 * body with `--json`, or a line on standard error, under `requestId`;
 * without `--json`, `xrio` exits as an internal failure when it cannot
 * write that line either.
 */
const writeFailed = Effect.fn("xrio.fetch.writeFailed")(
  function*(error: XrioError, asked: Asked, input: FetchInput, requestId: string | undefined) {
    if (error._tag === "Blocked") yield* writeBlockedPage(error.page, asked, input)
    return yield* failWith(error, requestId, input.json)
  }
)

const decodeReadPage = Schema.decodeUnknownOption(ReadFetchResponse.fields.data)

/**
 * Writes `error`, an error of a newer Engine's that this `xrio` does not
 * know, as the Engine gave it, and ends with its type's code or an internal
 * failure's (`exitCodeOf`), with a script's error, when its details hold
 * one, on the lines after its line, as for an error it knows. A Block among
 * them, as one holding a Verdict this `xrio` does not know, is written
 * after its page as its details give it, which the client reads openly
 * (`writeBlockedPage`).
 */
const writeUnknown = Effect.fn("xrio.fetch.writeUnknown")(
  function*(error: UnknownError, asked: Asked, input: FetchInput) {
    if (error.type === "blocked") {
      yield* writeBlockedPage(Option.getOrUndefined(decodeReadPage(error.details?.["page"])), asked, input)
    }
    return yield* failWithUnknownError(error, input.json)
  }
)

/**
 * Runs the Engine in `xrio`'s own process, with the settings `reads`, for
 * the one request `asked`, and writes its answer, as `xrio fetch` does.
 * What can be refused without the browser is refused before it starts.
 */
const inProcess = Effect.fn("xrio.fetch.inProcess")(
  function*(input: FetchInput, reads: Reads, requestId: string, asked: Asked) {
    const settings = valuesOf(reads)
    const refuse = (error: XrioError) => failWith(error, requestId, input.json)
    if (Option.isNone(settings.browser)) {
      return yield* refuse(new InvalidRequest({ message: nameTheBrowser }))
    }
    const browser = settings.browser.value
    const { request } = asked
    const source = proxySourceOf(settings)

    // What can be refused without the browser is refused before it starts:
    // for one URL, the request, the Guard's refusal of its URL among it; for
    // several, what their pages share, which `ask` and the checks below
    // refuse, since a URL the Guard refuses fails its own page alone.
    const guard = yield* Guard.make({ allow: settings.allow }).pipe(
      Effect.catch((error) => refuse(new InvalidRequest({ message: allowProblem(error.entry, reads.allow) })))
    )
    if (!(request instanceof FetchUrlsRequest)) yield* Fetcher.checkRequest(request, guard).pipe(Effect.catch(refuse))
    yield* SessionPool.routeFor(Option.getOrUndefined(source), "check", request.country).pipe(
      Effect.catchTags({
        CountryUnavailable: (error) => refuse(Fetcher.countryRefused(error)),
        InvalidProxySource: (error) =>
          failToStart(startProblem(error, reads), requestId, input.json, engineUnavailable, startOutput(error))
      })
    )
    yield* SessionPool.checkOs(request.persona?.os).pipe(
      Effect.catchTag("OsUnavailable", (error) => refuse(Fetcher.osRefused(error)))
    )
    // Built once, so that the check reads the environment the browser starts with; with the module its browsers
    // load, only where widevineShips says so.
    const built = yield* engineOptionsFor(settings, browser).pipe(
      Effect.catch((problem) => refuse(new InvalidRequest({ message: problem.message })))
    )
    const options = (yield* EngineLoadsWidevine) ? (yield* withWidevineModule(built)).options : built
    yield* SessionPool.checkHeaded(request.mode === "headed", options.browser.environment).pipe(
      Effect.catchTag("HeadedUnavailable", (error) => refuse(Fetcher.headedRefused(error)))
    )

    // Written while the Engine still runs: stopping the browser takes a moment. Refused, as the Engine's REST API
    // refuses a request, once the Engine has found its database at a newer release's version.
    return yield* Effect.gen(function*() {
      const fetcher = yield* Fetcher.Fetcher
      if (request instanceof FetchUrlsRequest) {
        // What every page shares, refused once more as the Engine's REST API refuses it, now that the Engine knows
        // what its browser can do: the checks above ran before it started.
        yield* Engine.answeringOutdated(fetcher.refuseShared(request))
        return yield* writeFetchedPages(yield* Engine.answeringOutdated(fetcher.fetchUrls(request, { requestId })))
      }
      const answer = yield* Engine.answeringOutdated(fetcher.fetch(request, { requestId }))
      return yield* writeAnswer(answer, asked, input.json, requestId)
    }).pipe(
      Effect.provide(Engine.layer(options)),
      Effect.catch((error) => {
        if (error._tag === "Exit") return Effect.fail(error)
        if (isXrioError(error)) return writeFailed(error, asked, input, requestId)
        return failToStart(startProblem(error, reads), requestId, input.json, engineUnavailable, startOutput(error))
      })
    )
  }
)

/**
 * Sends the request `asked` to a running Engine through its REST API, with
 * `client`, and writes the answer as `inProcess` writes its own Engine's
 * (`writeFailed`). The Engine's error ends `xrio` with its code, written
 * under the id the Engine gave the request, as its own log lines name it;
 * one this `xrio` does not know, from a newer Engine, is written as the
 * Engine gave it (`writeUnknown`). An Engine that does not answer ends
 * `xrio` with `engineUnavailable`, and an answer the contract does not
 * describe as an internal failure, each under `requestId`, the id of what
 * `xrio` gives itself; one it gives after a result came, under the result's.
 * A request that names no maximum age is sent with `defaultMaxAgeMs`, and
 * with none where that is none, so that the Engine's own setting applies.
 */
const throughEngine = Effect.fn("xrio.fetch.throughEngine")(
  function*(
    client: Connected["client"],
    defaultMaxAgeMs: number | undefined,
    asked: Asked,
    input: FetchInput,
    requestId: string
  ) {
    return yield* Effect.gen(function*() {
      // Sent as JSON, its defaults filled in: the contract's own, which the Engine would apply, and the maximum age
      // the command asks for a request that names none.
      const { request } = asked
      const withMaxAge = <A extends object>(encoded: A) =>
        request.maxAgeMs === undefined && defaultMaxAgeMs !== undefined
          ? { ...encoded, maxAgeMs: defaultMaxAgeMs }
          : encoded
      if (request instanceof FetchUrlsRequest) {
        return yield* writeFetchedPages(yield* client.fetchUrls(withMaxAge(yield* encodeFetchUrlsRequest(request))))
      }
      const response = yield* client.fetch(withMaxAge(yield* encodeFetchRequest(request)))
      return yield* writeAnswer(response, asked, input.json, response.meta.requestId)
    }).pipe(
      Effect.catch((error) => {
        switch (error._tag) {
          case "Exit":
            return Effect.fail(error)
          case "UnknownError":
            return writeUnknown(error, asked, input)
          case "EngineUnreachable":
          case "UnexpectedResponse":
            return failWithClientError(error, requestId, input.json)
          default:
            return writeFailed(error, asked, input, error.requestId)
        }
      })
    )
  }
)

/**
 * Asks for the request the command line gives, refusing it under
 * `requestId`, the id of what `xrio` itself refuses, and sends it through
 * the caller's `EngineConnection`, as `xrio` gives its commands the running
 * Engine, found or started with this command's settings, to that Engine's
 * REST API (`throughEngine`); or ends `xrio` for why it gave none
 * (`failToConnect`). With `--in-process`, or where the caller provides no
 * connection, as tests do, it runs the request in `xrio`'s own process
 * (`inProcess`). A request that names no maximum age takes the one an
 * agent's Fetch takes. In `xrio`'s own process, that is this command's
 * settings' (`Remembered.agentMaxAgeMsOf`). Through a running Engine, where
 * this command leaves `maxAge` unset, it is the Engine's, as the Engine says
 * it, which follows the Engine's own settings, so that one started with
 * `maxAge` set is not overridden by a command that leaves it unset; and
 * where this command sets `maxAge`, 0 among them, it is none, so that the
 * Engine applies its own setting, which the Engine was found running with
 * only where it is the command's too (`settingsVerdict`).
 */
const run = Effect.fn("xrio.fetch")(function*(input: FetchInput, reads: Reads, requestId: string) {
  const connection = yield* Effect.serviceOption(EngineConnection)
  const ownProcess = input.inProcess || Option.isNone(connection)
  const asked = yield* ask(input, requestId, ownProcess ? agentMaxAgeMsOf(reads) : undefined)
  if (ownProcess || Option.isNone(connection)) return yield* inProcess(input, reads, requestId, asked)
  const connected = yield* connection.value.connect(reads, input.config).pipe(
    Effect.catch((error) => failToConnect(error, requestId, input.json, true))
  )
  const defaultMaxAgeMs = agentMaxAgeMsOf(reads) === undefined ? undefined : connected.agentMaxAgeMs
  return yield* throughEngine(connected.client, defaultMaxAgeMs, asked, input, requestId)
})

/**
 * `xrio fetch <url>...`: fetches one page and writes its content to standard
 * output, or up to 10 pages side by side and writes each one's result or
 * error as JSON, sending what it records to the collector the settings name.
 * A setting that cannot be used is refused as an invalid request, before
 * anything else.
 */
export const fetchCommand = Command.make("fetch", fetchFlags, (input) =>
  Effect.gen(function*() {
    const requestId = randomUUID()
    const { reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => failWith(new InvalidRequest({ message: problem.message }), requestId, input.json))
    )
    return yield* run(input, reads, requestId).pipe(
      Effect.provide(telemetry(valuesOf(reads))),
      Effect.catchTag(
        "InvalidTelemetryOptions",
        (error) => failToStart(telemetryProblem(error), requestId, input.json, engineUnavailable)
      )
    )
  })).pipe(
    Command.withDescription(
      `Fetch one page, or up to 10, and write their content to standard output: a page read in the last ${
        durationInWords(agentMaxAgeMs)
      } with the same options is written as it was read then, unless the maxAge setting is set; --fresh reads it live; `
        + "a warning of what a page may lack is said on standard error, or with --json only in meta.warnings"
    )
  )
