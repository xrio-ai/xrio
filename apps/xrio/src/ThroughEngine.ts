// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Option, Schema, type Stdio } from "effect"
import { type Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { type EngineOutdated, Internal, InvalidRequest, type XrioError } from "xrio-contract"
import type { UnknownError, XrioClient } from "xrio-sdk/effect"
import { configFlag } from "./ConfigFile.ts"
import {
  EngineConnection,
  type EngineNotReached,
  type EngineOfAnotherRelease,
  type SettingsDiffer,
  type SettingsRefused
} from "./EngineConnection.ts"
import * as EngineLines from "./EngineLines.ts"
import { engineUnavailable, type Exit, exitCodeOf } from "./ExitCode.ts"
import { failToStart, failWith, failWithBody, type WrittenErrorBody } from "./Output.ts"
import {
  type Reads,
  readSettings,
  type Settings,
  settingsFlags,
  telemetry,
  telemetryProblem,
  valuesOf
} from "./Settings.ts"

/** The body of an error a client read from a newer Engine, which this `xrio` does not know, as the Engine gave it. */
const unknownErrorBody = (error: UnknownError): WrittenErrorBody => ({
  error: {
    type: error.type,
    message: error.message,
    retryable: error.retryable,
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...(error.details === undefined ? {} : { details: error.details })
  },
  ...(error.meta === undefined ? {} : { meta: error.meta })
})

/** What a call of the Engine's client fails with: the Engine's error, one of a newer Engine, or no answer it can use. */
export type ClientFailure = XrioClient.Failure<XrioError>

/**
 * Writes an error a client read from a newer Engine, of a type this `xrio`
 * does not know, as the Engine gave it, and ends `xrio` with its type's
 * code, or an internal failure's (`exitCodeOf`): what a script threw, or why
 * its code cannot be read, on the lines after its line, as for an error
 * this `xrio` knows.
 */
export const failWithUnknownError = (error: UnknownError, json: boolean) => {
  const scriptError = error.details?.["scriptError"]
  return failWithBody(
    unknownErrorBody(error),
    json,
    exitCodeOf(error.type),
    false,
    typeof scriptError === "string" ? scriptError : undefined
  )
}

/**
 * The origin of `url`, the Engine's, for a line that names where it was
 * asked: never its path, which holds a request's values, a job's id among
 * them, which a caller may have pasted a secret into.
 */
const originOf = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return "its URL"
  }
}

/**
 * Writes what a call of the Engine's client failed with, and ends `xrio`:
 * the Engine's error with its code, under the id the Engine gave the
 * request, as its own log lines name it; one this `xrio` does not know,
 * from a newer Engine, as the Engine gave it (`failWithUnknownError`); an
 * Engine that did not answer with `engineUnavailable`, and an answer the
 * contract does not describe as an internal failure, each named by its origin
 * alone (`originOf`) and under `requestId`, the id of what `xrio` gives
 * itself; the latter with its status and without the client's reason, which
 * can quote the answer's values, the request's path among them.
 */
export const failWithClientError = (error: ClientFailure, requestId: string, json: boolean) => {
  switch (error._tag) {
    case "UnknownError":
      return failWithUnknownError(error, json)
    case "EngineUnreachable":
      return failToStart(
        `The Engine at ${originOf(error.url)} did not answer: ${error.reason}`,
        requestId,
        json,
        engineUnavailable
      )
    case "UnexpectedResponse":
      return failWith(
        new Internal({
          message: `The answer from ${originOf(error.url)}, with status ${error.status}, is not one the Engine gives`
        }),
        requestId,
        json
      )
    default:
      return failWith(error, error.requestId, json)
  }
}

/**
 * Why a running Engine whose settings are not the command's cannot be used,
 * `error`, and what to do: run `xrio stop` and try again, and, where the
 * command can run its own Engine, `alsoInProcess`, use `--in-process`.
 */
export const settingsDifferLine = (error: SettingsDiffer, alsoInProcess: boolean) =>
  `${error.message}. Run xrio stop with this command's settings, its --state-directory and --config among them, and try again${
    alsoInProcess ? ", or use --in-process to run this command's own Engine" : ""
  }`

/**
 * Ends `xrio` for why a connection gave no Engine, under `requestId`: no
 * Engine reached, or one of another release not stopped, with
 * `engineUnavailable`; an Engine older than its state
 * directory's database, with its `engine_outdated`; a setting no Engine can run with,
 * as an invalid request, saying why; and a running Engine whose settings are
 * not the command's, as an invalid request, saying to run `xrio stop` and try
 * again, and, where the command can run its own Engine, `alsoInProcess`, to
 * use `--in-process`.
 */
export const failToConnect = (
  error: EngineNotReached | EngineOfAnotherRelease | EngineOutdated | SettingsDiffer | SettingsRefused,
  requestId: string,
  json: boolean,
  alsoInProcess: boolean
) => {
  if (error._tag === "EngineNotReached") return failToStart(error.reason, requestId, json, engineUnavailable)
  if (error._tag === "EngineOfAnotherRelease") {
    return failToStart(EngineLines.anotherReleaseLine(error), requestId, json, engineUnavailable)
  }
  if (error._tag === "EngineOutdated") return failWith(error, requestId, json)
  if (error._tag === "SettingsRefused") return failWith(new InvalidRequest({ message: error.message }), requestId, json)
  return failWith(new InvalidRequest({ message: settingsDifferLine(error, alsoInProcess) }), requestId, json)
}

/**
 * A client of the Engine that runs on the state directory the settings
 * `reads` name, with them and the config file `config` names, through the
 * caller's `EngineConnection`; or the end of `xrio` for why it gave none
 * (`failToConnect`), or with `engineUnavailable` when the caller provides
 * no connection.
 */
const clientOf = Effect.fn("ThroughEngine.clientOf")(
  function*(
    reads: Reads,
    config: Option.Option<string>,
    requestId: string,
    json: boolean
  ): Effect.fn.Return<XrioClient.XrioClient["Service"], Exit, Stdio.Stdio> {
    const connection = yield* Effect.serviceOption(EngineConnection)
    if (Option.isNone(connection)) {
      return yield* failToStart("No Engine can be reached from this xrio", requestId, json, engineUnavailable)
    }
    const { client } = yield* connection.value.connect(reads, config).pipe(
      Effect.catch((error) => failToConnect(error, requestId, json, false))
    )
    return client
  }
)

/** The flags every command that reaches the Engine takes, beside its own. */
export const engineFlags = {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write the Engine's answer as JSON, as its REST API gives it, or the error as JSON")
  ),
  config: configFlag,
  settings: settingsFlags
}

type EngineInput = Command.Command.Config.Infer<typeof engineFlags>

/** How a command refuses what it cannot send, before any Engine is reached: the error, under the command's id. */
export type Refuse = (error: XrioError, keepLines?: boolean) => Effect.Effect<never, Exit, Stdio.Stdio>

/**
 * The request `fields` give, as the Engine reads it: decoded by `decode`,
 * the contract's decoder of the request, as every interface decodes one, so
 * that a value or a field the request does not take is refused (`Refuse`)
 * before any Engine is reached, its message naming the field, quoting none
 * of the request's values, and its lines kept; then refused where `check`
 * refuses it, as what no Engine could run; and sent as JSON, as `schema`
 * encodes it, its defaults filled in: the contract's own, which the Engine
 * would apply.
 */
export const encodedRequest = Effect.fn("ThroughEngine.encodedRequest")(function*<A, I>(
  decode: (fields: unknown) => Effect.Effect<A, InvalidRequest>,
  schema: Schema.Codec<A, I>,
  fields: object,
  refuse: Refuse,
  check: (request: A) => Effect.Effect<void, XrioError> = () => Effect.void
) {
  const request = yield* decode(fields).pipe(Effect.catch((error) => refuse(error, true)))
  yield* check(request).pipe(Effect.catch((error) => refuse(error)))
  return yield* Effect.orDie(Schema.encodeEffect(schema)(request))
})

/**
 * Runs a command that reaches the Engine, in a span named `name`, under the
 * collector the command line's settings name. A setting that cannot be used
 * is refused as an invalid request, before anything else, as `xrio fetch`
 * refuses one. Then `prepare` checks the rest of the command line, with the
 * settings read, refusing (`Refuse`) what cannot be sent, before any Engine
 * is reached, so that a command line that cannot be used ends with its own
 * code. Then `use` runs with a client of the Engine on the state directory
 * the settings name (`clientOf`) and what `prepare` gave, and `xrio` ends
 * with what a call of the client failed with (`failWithClientError`). Each
 * error is written under the command's own request id, but the Engine's,
 * under the id the Engine gave it.
 */
export const withClient = <P, A, R1, R2>(
  name: string,
  input: EngineInput,
  prepare: (refuse: Refuse, settings: Settings) => Effect.Effect<P, Exit, R1>,
  use: (client: XrioClient.XrioClient["Service"], prepared: P) => Effect.Effect<A, ClientFailure | Exit, R2>
) =>
  Effect.gen(function*() {
    const requestId = randomUUID()
    const refuse: Refuse = (error, keepLines = false) => failWith(error, requestId, input.json, undefined, keepLines)
    const { reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => refuse(new InvalidRequest({ message: problem.message })))
    )
    return yield* Effect.gen(function*() {
      const prepared = yield* prepare(refuse, valuesOf(reads))
      const client = yield* clientOf(reads, input.config, requestId, input.json)
      return yield* use(client, prepared).pipe(
        Effect.catch((error) =>
          error._tag === "Exit" ? Effect.fail(error) : failWithClientError(error, requestId, input.json)
        )
      )
    }).pipe(
      Effect.withSpan(name),
      Effect.provide(telemetry(valuesOf(reads))),
      Effect.catchTag(
        "InvalidTelemetryOptions",
        (error) => failToStart(telemetryProblem(error), requestId, input.json, engineUnavailable)
      )
    )
  })
