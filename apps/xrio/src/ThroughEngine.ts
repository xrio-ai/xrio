// SPDX-License-Identifier: AGPL-3.0-only
import { Internal, InvalidRequest, type XrioError } from "@xrio/contract"
import type { UnknownError, XrioClient } from "@xrio/sdk/effect"
import { Effect, Option, type Stdio } from "effect"
import {
  EngineConnection,
  type EngineNotReached,
  type SettingsDiffer,
  type SettingsRefused
} from "./EngineConnection.ts"
import { engineUnavailable, type Exit, exitCodeOf } from "./ExitCode.ts"
import { failToStart, failWith, failWithBody, type WrittenErrorBody } from "./Output.ts"
import type { Reads } from "./Settings.ts"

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
 * Ends `xrio` for why a connection gave no Engine, under `requestId`: no
 * Engine reached, with `engineUnavailable`; a setting no Engine can run with,
 * as an invalid request, saying why; and a running Engine whose settings are
 * not the command's, as an invalid request, saying to run `xrio stop` and try
 * again, and, where the command can run its own Engine, `alsoInProcess`, to
 * use `--in-process`.
 */
export const failToConnect = (
  error: EngineNotReached | SettingsDiffer | SettingsRefused,
  requestId: string,
  json: boolean,
  alsoInProcess: boolean
) => {
  if (error._tag === "EngineNotReached") return failToStart(error.reason, requestId, json, engineUnavailable)
  if (error._tag === "SettingsRefused") return failWith(new InvalidRequest({ message: error.message }), requestId, json)
  return failWith(
    new InvalidRequest({
      message:
        `${error.message}. Run xrio stop with this command's settings, its --state-directory and --config among them, and try again${
          alsoInProcess ? ", or use --in-process to run this command's own Engine" : ""
        }`
    }),
    requestId,
    json
  )
}

/**
 * A client of the Engine that runs on the state directory the settings
 * `reads` name, with them and the config file `config` names, through the
 * caller's `EngineConnection`; or the end of `xrio` for why it gave none
 * (`failToConnect`), or with `engineUnavailable` when the caller provides
 * no connection.
 */
export const clientOf = Effect.fn("ThroughEngine.clientOf")(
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
    return yield* connection.value.connect(reads, config).pipe(
      Effect.catch((error) => failToConnect(error, requestId, json, false))
    )
  }
)
