// SPDX-License-Identifier: AGPL-3.0-only
import { FetchRequest, Format, InvalidRequest, Mode, XrioError } from "@xrio/contract"
import { Engine, Fetcher, Guard, SessionPool, StorageState } from "@xrio/engine"
import { Cause, Effect, type FileSystem, Option, Schema, type Stdio } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { engineUnavailable, type Exit } from "./ExitCode.ts"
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
  timeout: Flag.Int("timeout").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 }))),
    Flag.withDefault(60),
    Flag.withDescription(
      "Browser work budget in seconds, including launch and Session preparation, from 1 to 300; 60 by default"
    )
  ),
  mode: Flag.Literals("mode", Mode.literals).pipe(
    Flag.withDefault("auto"),
    Flag.withDescription("How to fetch; for now auto and headless, which are the same")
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
const startProblem = (error: Engine.OwnedEngineError | Fetcher.OwnedFetchError, input: FetchInput): string => {
  if (error._tag === "LocationDatabaseUnavailable") {
    return `No location database at ${error.path} (${error.reason}); `
      + "packages/engine/tools/fetch-location-database.sh downloads one, or name yours with --location-database"
  }
  if (error._tag === "InvalidAllowEntry") {
    return `--allow ${error.entry} is not a host name, an IP address or a CIDR range (${input.allow.join(", ")})`
  }
  if (error._tag === "InvalidProxySource" || error._tag === "CountryUnavailable") {
    return `XRIO_PROXY cannot be used: ${error.reason}`
  }
  if (error._tag === "EngineRecoveryRetainedError") {
    return `Browser startup retained prior ownership: ${
      error.outcomes.filter((outcome) => outcome._tag === "Retained")
        .map((outcome) => `${outcome.record.runId} (${outcome.errorTag})`).join(", ")
    }`
  }
  if (error._tag === "BrowserRunRetainedError") {
    return `Browser cleanup retained Run ${error.run.runId} (${error.phase}, ${error.errorTag}): ${error.reason}`
  }
  if ("reason" in error) return `The browser ownership operation failed: ${error.reason}`
  return `The browser ownership operation failed (${error._tag}): ${error.message}`
}

const run: (input: FetchInput) => Effect.Effect<
  void,
  Exit | Engine.OwnedEngineError | Fetcher.OwnedFetchError,
  FileSystem.FileSystem | Stdio.Stdio
> = Effect.fn("xrio.fetch")(function*(input: FetchInput) {
  const requestId = randomUUID()
  const refuse = (error: XrioError) => failWith(error, requestId, input.json)
  const request = yield* Schema.decodeUnknownEffect(FetchRequest)({
    url: input.url,
    ...(input.format.length === 0 ? {} : { formats: input.format }),
    mode: input.mode,
    fullPage: input.fullPage,
    timeoutMs: input.timeout * 1000,
    ...Option.match(input.country, { onNone: () => ({}), onSome: (country) => ({ country }) })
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

  // The State connection owns startup admission until work and native cleanup join.
  const completed = yield* Engine.useFresh(
    engineOptions(input, source),
    (fetcher) => fetcher.fetch(request, { requestId })
  )
    .pipe(
      Effect.provide(StorageState.layer({ directory: input.stateDirectory })),
      Effect.catchCause(
        (cause): Effect.Effect<never, Exit | Engine.OwnedEngineError | Fetcher.OwnedFetchError, Stdio.Stdio> => {
          if (Cause.hasInterrupts(cause) || Cause.hasDies(cause)) return Effect.failCause(cause)
          const failures = cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
          const error = failures[0]
          if (failures.length === 1 && error !== undefined && isXrioError(error)) return refuse(error)
          const message = failures.map((failure) =>
            isXrioError(failure)
              ? `${failure._tag}: ${failure.message}`
              : startProblem(failure, input)
          ).join("; ")
          return failToStart(message, requestId, input.json, engineUnavailable)
        }
      )
    )
  yield* Effect.logDebug("Owned Engine operation completed", {
    browserStatus: completed.value.browserStatus,
    close: completed.value.close,
    recovery: completed.recovery
  })
  // A consumer must never receive a successful response before storage retirement.
  return yield* writeFetched(completed.value.value, format, input.json)
})

/** `xrio fetch <url>`: fetches one page and writes its content to standard output. */
export const fetchCommand: Command.Command<
  "fetch",
  FetchInput,
  {},
  Exit | Engine.OwnedEngineError | Fetcher.OwnedFetchError,
  FileSystem.FileSystem | Stdio.Stdio
> = Command.make("fetch", fetchFlags, run).pipe(
  Command.withDescription("Fetch one page and write its content to standard output")
)
