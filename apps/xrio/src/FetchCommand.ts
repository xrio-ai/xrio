// SPDX-License-Identifier: AGPL-3.0-only
import {
  decodeFetchRequest,
  decodeFetchUrlsRequest,
  failureMetaOf,
  type FetchRequest,
  FetchUrlsRequest,
  Format,
  Internal,
  InvalidRequest,
  maxScreenshotSize,
  Mode,
  PersonaOs,
  ScreenshotArea,
  type WaitCondition,
  XrioError
} from "@xrio/contract"
import { CallerText } from "@xrio/driver"
import { Engine, Fetcher, Guard, SessionPool } from "@xrio/engine"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { configFlag } from "./ConfigFile.ts"
import { engineUnavailable } from "./ExitCode.ts"
import {
  failToStart,
  failWith,
  sayNoScreenshot,
  screenshotNotWritten,
  warn,
  writeContent,
  writeFetched,
  writePages,
  writeScreenshotOf
} from "./Output.ts"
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

const fetchFlags = {
  urls: Argument.String("url").pipe(
    Argument.atLeast(1),
    Argument.withDescription("The pages to fetch, http or https URLs, up to 10; several are written only as JSON")
  ),
  format: Flag.Literals("format", Format.literals).pipe(
    Flag.withAlias("f"),
    Flag.atLeast(0),
    Flag.withDescription("What to write: markdown by default; with --json, may be repeated")
  ),
  fullPage: Flag.Boolean("full-page").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Markdown and text of the whole page, not only its main content")
  ),
  country: Flag.String("country").pipe(
    Flag.map((country) => country.toUpperCase()),
    Flag.optional,
    Flag.withDescription("Where the Exit IP should be, such as US; needs a Proxy Source that can choose")
  ),
  os: Flag.Literals("os", PersonaOs.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      "The operating system the Session presents: by default Windows on Linux in Xrio Browser, and otherwise this machine's own"
    )
  ),
  referer: Flag.String("referer").pipe(
    Flag.optional,
    Flag.withDescription(
      "The page the fetch arrives from, such as a search's results, as a link on it opened in a new tab; needs Xrio Browser. By default, in Xrio Browser, Google's results"
    )
  ),
  noReferer: Flag.Boolean("no-referer").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Arrive from no page, with no referer, in any browser")
  ),
  timeout: Flag.Int("timeout").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }))),
    Flag.withDefault(60),
    Flag.withDescription(
      "How many seconds the fetch may take once the browser runs, from 1 to 300; 60 by default"
    )
  ),
  mode: Flag.Literals("mode", Mode.literals).pipe(
    Flag.withDefault("auto"),
    Flag.withDescription(
      "How to fetch: http for the page as the server sent it, without running it; headless to load it; headed to load it in a browser with windows, which on Linux open out of sight on Xvfb; auto, the default, to load it in headless and move on to headed, on Linux with Xvfb, when headless falls short"
    )
  ),
  httpInAuto: Flag.Boolean("http-in-auto").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "With auto, also read the page in http where the Site's Playbook expects it to succeed, and probe http on a share of the Site's requests: faster and lighter where it works, but an http page can be judged ok and not be the page a browser shows, so auto leaves it out by default"
    )
  ),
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
  blockedPage: Flag.Boolean("blocked-page").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Also write a page the site refused, as a fetched page's content is written, and its Screenshot with --screenshot, before saying it was blocked; with --json, the error carries the page"
    )
  ),
  waitForSelector: Flag.String("wait-for-selector").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once an element this CSS selector matches is in it")
  ),
  waitForVisible: Flag.String("wait-for-visible").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once the first element this CSS selector matches is visible")
  ),
  waitForText: Flag.String("wait-for-text").pipe(
    Flag.optional,
    Flag.withDescription("Read the page once its text holds this, as written")
  ),
  waitForNetworkQuiet: Flag.Boolean("wait-for-network-quiet").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Read the page once none of its own requests has been in flight for half a second")
  ),
  waitMs: Flag.Int("wait-ms").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300_000 }))),
    Flag.optional,
    Flag.withDescription("Read the page this many milliseconds after its default wait, from 1 to 300000")
  ),
  action: Flag.String("action").pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      "An action to run on the page before it is read, as JSON, such as {\"type\":\"click\",\"selector\":\"#more\"}: click, type, scroll, wait, or script, whose code runs in the page apart from the page's own scripts, as in {\"type\":\"script\",\"code\":\"return document.title\"}, and whose value --json writes in data.scripts, or, for a refused page asked for with --blocked-page, in the error's details.page.scripts, which is absent when that page could not be read, or not in its time; may be repeated, and the actions run in order"
    )
  ),
  noHumanize: Flag.Boolean("no-humanize").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Send the actions' input, and answer the page's dialogs, at once rather than at a person's pace, which takes about 1.7 s a click and 0.2 s a character typed"
    )
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the response as JSON, with how it was obtained, or the error as JSON")
  ),
  config: configFlag,
  settings: settingsFlags
}

type FetchInput = Command.Command.Config.Infer<typeof fetchFlags>

/**
 * The wait conditions the command line names, as the request takes them,
 * each flag at most one; the request takes one at most.
 */
const waitConditions = (
  input: Pick<
    FetchInput,
    "waitForSelector" | "waitForVisible" | "waitForText" | "waitForNetworkQuiet" | "waitMs"
  >
): ReadonlyArray<typeof WaitCondition.Encoded> => [
  ...Option.toArray(Option.map(input.waitForSelector, (selector) => ({ type: "selector" as const, selector }))),
  ...Option.toArray(
    Option.map(input.waitForVisible, (selector) => ({ type: "selector" as const, selector, visible: true }))
  ),
  ...Option.toArray(Option.map(input.waitForText, (text) => ({ type: "text" as const, text }))),
  ...(input.waitForNetworkQuiet ? [{ type: "networkQuiet" as const }] : []),
  ...Option.toArray(Option.map(input.waitMs, (ms) => ({ type: "time" as const, ms })))
]

/** An action as the command line gives it: JSON, which the request then decodes. */
const ActionJson = Schema.fromJsonString(Schema.Unknown)

const isXrioError = Schema.is(XrioError)

/** Why the Guard cannot take a private destination of the settings', naming where it came from. */
const allowProblem = (entry: string, reads: Pick<Reads, "allow">) =>
  `${describeSource(reads.allow.names, reads.allow.source)} cannot be used: ${
    allowEntryProblem(reads.allow.value, entry)
  }`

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
  reads: Pick<Reads, "allow" | "proxy" | "contentWorkers" | "maxBodyMiB">
): string => {
  switch (error._tag) {
    case "BrowserLaunchError":
      // Its message names the browser's path; the browser's own lines are `startOutput`.
      return error.message
    case "LocationDatabaseUnavailable":
      // The system's reason comes last. The line's first `word:` starts the cut of a URL's secrets in `xrio`'s
      // output, usually the path's own last part, before the `: ` after it; the reason repeats the path, so a
      // `#` or a `?` in it then cuts the rest of the line, which loses that reason alone, unless the path holds a
      // colon before such a `#` or `?`.
      return `No location database at ${error.path}: `
        + "packages/engine/tools/fetch-location-database.sh downloads one, or name yours with --location-database. "
        + `The system said: ${error.reason}`
    case "InvalidAllowEntry":
      return allowProblem(error.entry, reads)
    case "PersonaLibraryError":
      return `The Persona library's ${error.entry} does not fit this browser: ${error.reason}`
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
    case "StorageUnavailable":
      // Its path is the state directory or its database; its reason says
      // which failed, SQLite itself included.
      return `The Engine's state cannot be kept at ${error.path}: ${error.reason}; --state-directory names where to keep it`
    case "MigrationFailed":
      return `The state directory's database cannot be used: ${error.reason}`
    case "InvalidCacheSettings":
      return `The cache's settings cannot be used: ${error.reason}`
    case "InvalidRates":
      return `The rates cannot be used: ${error.reason}`
    case "InvalidMinFreeBytes":
      return `The free space to keep (minFreeBytes) cannot be used: ${error.reason}`
    // Both come from the proxy's URL: its form, or the country its user name names.
    case "InvalidProxySource":
    case "CountryUnavailable":
      return proxyProblem(reads.proxy, error.reason)
    default:
      return error satisfies never
  }
}

const run = Effect.fn("xrio.fetch")(function*(input: FetchInput, reads: Reads, requestId: string) {
  const settings = valuesOf(reads)
  const refuse = (error: XrioError) => failWith(error, requestId, input.json)
  // The request's own refusal, whose lines name its fields and quote none of its values, keeps them.
  const refuseRequest = (error: XrioError) => failWith(error, requestId, input.json, undefined, true)
  if (Option.isNone(settings.browser)) {
    return yield* refuse(
      new InvalidRequest({ message: nameTheBrowser })
    )
  }
  const browser = settings.browser.value
  if (input.noReferer && Option.isSome(input.referer)) {
    return yield* refuse(new InvalidRequest({ message: "Give --referer or --no-referer, not both" }))
  }
  if (Option.isSome(input.screenshotArea) && Option.isNone(input.screenshot)) {
    return yield* refuse(new InvalidRequest({ message: "--screenshot-area needs --screenshot <file>" }))
  }
  // One file holds one page's Screenshot.
  if (Option.isSome(input.screenshot) && input.urls.length > 1) {
    return yield* refuse(new InvalidRequest({ message: "--screenshot writes one page's Screenshot: give one URL" }))
  }
  const screenshotFile = Option.getOrUndefined(input.screenshot)
  const [waitFor, ...moreWaits] = waitConditions(input)
  if (moreWaits.length > 0) {
    return yield* refuse(
      new InvalidRequest({ message: "Give one wait condition at most: one --wait-for-* or --wait-ms" })
    )
  }
  const actions = yield* Effect.forEach(input.action, (action) =>
    Schema.decodeUnknownEffect(ActionJson)(action).pipe(
      // The text, as given, can name a URL, which a message must not hold with its query or user info.
      Effect.catch(() =>
        refuse(new InvalidRequest({ message: `--action ${CallerText.withoutPlainTextSecrets(action)} is not JSON` }))
      )
    ))
  // What every page takes, whether one URL is given or several.
  const pageOptions = {
    ...(input.format.length === 0 ? {} : { formats: input.format }),
    mode: input.mode,
    httpInAuto: input.httpInAuto,
    fullPage: input.fullPage,
    timeoutMs: input.timeout * 1000,
    blockedPage: input.blockedPage,
    ...(waitFor === undefined ? {} : { waitFor }),
    ...(actions.length === 0 ? {} : { actions }),
    humanize: !input.noHumanize,
    ...Option.match(input.country, { onNone: () => ({}), onSome: (country) => ({ country }) }),
    ...Option.match(input.os, { onNone: () => ({}), onSome: (os) => ({ persona: { os } }) }),
    ...Option.match(input.referer, {
      onNone: () => input.noReferer ? { referer: null } : {},
      onSome: (referer) => ({ referer })
    }),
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
  const [format, ...moreFormats] = request.formats
  if (request instanceof FetchUrlsRequest && !input.json) {
    return yield* refuse(new InvalidRequest({ message: "Several URLs are written only as JSON: add --json" }))
  }
  if (moreFormats.length > 0 && !input.json) {
    return yield* refuse(new InvalidRequest({ message: "Several Formats are written only as JSON: add --json" }))
  }
  const source = proxySourceOf(settings)

  // What can be refused without the browser is refused before it starts:
  // for several URLs, what their pages share, since a URL the Guard refuses
  // fails its own page alone.
  const guard = yield* Guard.make({ allow: settings.allow }).pipe(
    Effect.catch((error) => refuse(new InvalidRequest({ message: allowProblem(error.entry, reads) })))
  )
  yield* (request instanceof FetchUrlsRequest
    ? Fetcher.checkPageOptions(request)
    : Fetcher.checkRequest(request, guard))
    .pipe(Effect.catch(refuse))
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
  // Built once, so that the check reads the environment the browser starts with.
  const options = yield* engineOptionsFor(settings, browser)
  yield* SessionPool.checkHeaded(request.mode === "headed", options.browser.environment).pipe(
    Effect.catchTag("HeadedUnavailable", (error) => refuse(Fetcher.headedRefused(error)))
  )

  // Written while the Engine still runs: stopping the browser takes a moment.
  return yield* Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    if (request instanceof FetchUrlsRequest) {
      // What every page shares, refused once more as the Engine's REST API refuses it, now that the Engine knows
      // what its browser can do: the checks above ran before it started.
      yield* fetcher.refuseShared(request)
      return yield* writePages(yield* fetcher.fetchUrls(request, { requestId }))
    }
    const response = yield* fetcher.fetch(request, { requestId })
    // The page was fetched, but not all of what was asked for is written, or told: an internal failure, which
    // reports how the Fetch ran and what it cost, as an error the Fetch itself ended with does, unless the result
    // came from the cache, whose Fetch began no attempt. That covers a Screenshot that cannot be written to its
    // file, and a line saying none was written that standard error cannot take, after which `--json` still writes
    // the error body, with that `meta`, to standard output.
    if (screenshotFile !== undefined) {
      const failed = (message: string) => {
        const meta = failureMetaOf(response.meta)
        return refuse(new Internal({ message, ...(meta === undefined ? {} : { meta }) }))
      }
      yield* writeScreenshotOf(screenshotFile, response.data, "the response showed no page").pipe(
        Effect.catchTags({
          PlatformError: (error) => failed(screenshotNotWritten(screenshotFile, error)),
          Exit: () => failed(`Cannot say on standard error that no Screenshot was written to ${screenshotFile}`)
        })
      )
    }
    return yield* writeFetched(response, format, input.json)
  }).pipe(
    Effect.provide(Engine.layer(options)),
    Effect.catch((error) => {
      if (error._tag === "Exit") return Effect.fail(error)
      // A refused page, asked for, is written before the error is told: its
      // Screenshot to its file, and its content as a fetched page's, unless
      // the error, written as JSON, carries it. What is told of the Screenshot
      // is beside the block, which says what the site did: a Screenshot that
      // cannot be written is told, and a line of it that cannot be written to
      // standard error is let go, so that the block is still written. With
      // `--json` that is the error body on standard output; without it, the
      // block is a line on standard error too, and `xrio` exits as an internal
      // failure when it cannot write that one either.
      if (error._tag === "Blocked" && input.blockedPage) {
        const { page } = error
        return Effect.gen(function*() {
          if (screenshotFile !== undefined) {
            yield* (page === undefined
              ? sayNoScreenshot(
                screenshotFile,
                "the refused page could not be read into its Formats, in time or at all"
              )
              : writeScreenshotOf(
                screenshotFile,
                page,
                "none was drawn of the refused page: its response showed no page, or the browser did not draw it in time"
              ).pipe(
                Effect.catchTag("PlatformError", (unwritten) => warn(screenshotNotWritten(screenshotFile, unwritten)))
              )).pipe(Effect.catchTag("Exit", () => Effect.void))
          }
          if (page !== undefined && !input.json) yield* writeContent(page, format)
          return yield* refuse(error)
        })
      }
      if (isXrioError(error)) return refuse(error)
      return failToStart(startProblem(error, reads), requestId, input.json, engineUnavailable, startOutput(error))
    })
  )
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
    Command.withDescription("Fetch one page, or up to 10, and write their content to standard output")
  )
