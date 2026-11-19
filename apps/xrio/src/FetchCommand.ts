// SPDX-License-Identifier: AGPL-3.0-only
import { FetchRequest, Format, InvalidRequest, Mode, PersonaOs, XrioError } from "@xrio/contract"
import { Engine, Fetcher, Guard, SessionPool } from "@xrio/engine"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { engineUnavailable } from "./ExitCode.ts"
import { failToStart, failWith, writeFetched } from "./Output.ts"
import { engineOptions, proxySource, settingsFlags } from "./Settings.ts"

const fetchFlags = {
  url: Argument.String("url").pipe(Argument.withDescription("The page to fetch, an http or https URL")),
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
      "How to fetch: http for the page as the server sent it, without running it; headless to load it; auto, for now the same as headless; headed comes later"
    )
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the response as JSON, with how it was obtained, or the error as JSON")
  ),
  ...settingsFlags
}

type FetchInput = Command.Command.Config.Infer<typeof fetchFlags>

const isXrioError = Schema.is(XrioError)

/** Why the Engine did not start, in words for the person who set it up. */
const startProblem = (error: Engine.EngineUnavailable, input: FetchInput): string => {
  if (error._tag === "BrowserLaunchError") return `${error.message}${error.stderr === "" ? "" : `\n${error.stderr}`}`
  if (error._tag === "LocationDatabaseUnavailable") {
    return `No location database at ${error.path} (${error.reason}); `
      + "packages/engine/tools/fetch-location-database.sh downloads one, or name yours with --location-database"
  }
  if (error._tag === "InvalidAllowEntry") {
    return `--allow ${error.entry} is not a host name, an IP address or a CIDR range (${input.allow.join(", ")})`
  }
  if (error._tag === "PersonaLibraryError") {
    return `The Persona library's ${error.entry} does not fit this browser: ${error.reason}`
  }
  if (error._tag === "InvalidSiteLimits") return `The Site limits cannot be used: ${error.reason}`
  if (error._tag === "InvalidPinnedModes") return `The pinned Modes cannot be used: ${error.reason}`
  if (error._tag === "StorageUnavailable") {
    return `The state directory cannot be used: ${error.path}: ${error.reason}; name another with --state-directory`
  }
  if (error._tag === "MigrationFailed") return `The state directory's database cannot be used: ${error.reason}`
  return `XRIO_PROXY cannot be used: ${error.reason}`
}

const run = Effect.fn("xrio.fetch")(function*(input: FetchInput) {
  const requestId = randomUUID()
  const refuse = (error: XrioError) => failWith(error, requestId, input.json)
  if (input.noReferer && Option.isSome(input.referer)) {
    return yield* refuse(new InvalidRequest({ message: "Give --referer or --no-referer, not both" }))
  }
  const request = yield* Schema.decodeUnknownEffect(FetchRequest)({
    url: input.url,
    ...(input.format.length === 0 ? {} : { formats: input.format }),
    mode: input.mode,
    fullPage: input.fullPage,
    timeoutMs: input.timeout * 1000,
    ...Option.match(input.country, { onNone: () => ({}), onSome: (country) => ({ country }) }),
    ...Option.match(input.os, { onNone: () => ({}), onSome: (os) => ({ persona: { os } }) }),
    ...Option.match(input.referer, {
      onNone: () => input.noReferer ? { referer: null } : {},
      onSome: (referer) => ({ referer })
    })
  }).pipe(Effect.catch((error) => refuse(new InvalidRequest({ message: error.message }))))
  const [format, ...more] = request.formats
  if (more.length > 0 && !input.json) {
    return yield* refuse(new InvalidRequest({ message: "Several Formats are written only as JSON: add --json" }))
  }
  const source = yield* proxySource.pipe(
    Effect.catch((problem) => failToStart(problem.message, requestId, input.json, engineUnavailable))
  )

  // What can be refused without the browser is refused before it starts.
  const guard = yield* Guard.make({ allow: input.allow }).pipe(
    Effect.catch((error) =>
      refuse(
        new InvalidRequest({ message: `--allow ${error.entry} is not a host name, an IP address or a CIDR range` })
      )
    )
  )
  yield* Fetcher.checkRequest(request, guard).pipe(Effect.catch(refuse))
  yield* SessionPool.routeFor(Option.getOrUndefined(source), "check", request.country).pipe(
    Effect.catchTags({
      CountryUnavailable: (error) => refuse(Fetcher.countryRefused(error)),
      InvalidProxySource: (error) => failToStart(startProblem(error, input), requestId, input.json, engineUnavailable)
    })
  )
  yield* SessionPool.checkOs(request.persona?.os).pipe(
    Effect.catchTag("OsUnavailable", (error) => refuse(Fetcher.osRefused(error)))
  )

  // Written while the Engine still runs: stopping the browser takes a moment.
  return yield* Effect.gen(function*() {
    const fetcher = yield* Fetcher.Fetcher
    const response = yield* fetcher.fetch(request, { requestId })
    return yield* writeFetched(response, format, input.json)
  }).pipe(
    Effect.provide(Engine.layer(engineOptions(input, source))),
    Effect.catch((error) => {
      if (error._tag === "Exit") return Effect.fail(error)
      if (isXrioError(error)) return refuse(error)
      return failToStart(startProblem(error, input), requestId, input.json, engineUnavailable)
    })
  )
})

/** `xrio fetch <url>`: fetches one page and writes its content to standard output. */
export const fetchCommand = Command.make("fetch", fetchFlags, run).pipe(
  Command.withDescription("Fetch one page and write its content to standard output")
)
