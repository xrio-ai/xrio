// SPDX-License-Identifier: AGPL-3.0-only
import { Engine, Storage } from "@xrio/engine"
import { Config, Effect, Layer, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { randomUUID } from "node:crypto"
import * as CdpEndpoint from "./CdpEndpoint.ts"
import { configFlag } from "./ConfigFile.ts"
import { engineUnavailable, usageError } from "./ExitCode.ts"
import { startOutput, startProblem } from "./FetchCommand.ts"
import * as KeyFile from "./KeyFile.ts"
import { failToStart, valueCut, writeListening } from "./Output.ts"
import { sendingRange } from "./RestHandlers.ts"
import * as Server from "./Server.ts"
import {
  engineOptionsFor,
  nameTheBrowser,
  Port,
  type Reads,
  readSettings,
  settingsFlags,
  telemetry,
  telemetryProblem,
  valuesOf
} from "./Settings.ts"

const serveFlags = {
  host: Flag.String("host").pipe(
    Flag.withFallbackConfig(Config.String("XRIO_HOST").pipe(Config.withDefault(Server.defaultHost))),
    Flag.withDescription(
      `The address to listen on, an IP address of this machine's loopback interface, in 127.0.0.0/8 or ::1, which no `
        + `other machine can reach: ${Server.defaultHost} by default (or XRIO_HOST)`
    )
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Port),
    Flag.withFallbackConfig(Config.schema(Port, "XRIO_PORT").pipe(Config.withDefault(0))),
    Flag.withDescription(
      "The TCP port to listen on: 0, the default, for a free one the system picks, which xrio serve writes to "
        + "standard output in the URL it listens on (or XRIO_PORT)"
    )
  ),
  config: configFlag,
  settings: settingsFlags
}

type ServeInput = Command.Command.Config.Infer<typeof serveFlags>

/** Ends `xrio serve` with `message`, as the Engine not starting. */
const refuse = (message: string, output: ReadonlyArray<string> = []) =>
  failToStart(message, randomUUID(), false, engineUnavailable, output)

/** Why the key file cannot be used, naming it; `failToStart` escapes it as it writes it. */
export const keyFileProblem = (error: { readonly path: string; readonly reason: string }) =>
  `The key file ${error.path} cannot be used: ${error.reason}`

/**
 * Ends `xrio serve` with `message`, as a setting that cannot be used, with
 * the code `xrio fetch` and `xrio config show` give one: so that a script can
 * tell a mistyped setting from an Engine that could not start.
 */
const refuseSetting = (message: string) => failToStart(message, randomUUID(), false, usageError)

/**
 * Why `host` is refused: an address off loopback needs server mode, which
 * this Engine does not have yet. The host is cut as a caller's value is
 * (`valueCut`), since it can come from `XRIO_HOST`, which the cut of the
 * command line's arguments does not read.
 */
const offLoopback = (host: string) =>
  `--host ${
    valueCut(host)
  } is not an IP address of this machine's loopback interface: the Engine listens on this machine `
  + "alone, in 127.0.0.0/8 or on ::1, until server mode, where every client needs an API key"

// No span lasts the Engine's life: under one, every request that carried no
// trace context of its own, and every job, would be a span of a single trace,
// whose root no collector receives while the Engine runs.
const run = Effect.fnUntraced(function*(input: ServeInput, reads: Reads) {
  // Refused before anything starts, so that nothing listens off loopback even for a moment.
  if (!Server.isLoopback(input.host)) {
    return yield* refuseSetting(offLoopback(input.host))
  }
  const settings = valuesOf(reads)
  if (Option.isNone(settings.browser)) {
    return yield* refuseSetting(nameTheBrowser)
  }
  const base = yield* engineOptionsFor(settings, settings.browser.value)
  // The command's Engine runs jobs, at the Engine's default concurrency: `xrio fetch` leaves them to it.
  const { concurrency: _leftToJobs, ...jobs } = base.jobs ?? {}
  const options: Engine.EngineOptions = { ...base, jobs }
  // The key file is in the state directory as the Engine's Storage opened it, which it does not open again. The raw
  // CDP endpoint only when its port is given, on a listener of its own, with the same key.
  const listeners = Layer.unwrap(
    Effect.gen(function*() {
      const stateDirectory = yield* Storage.StateDirectory
      const key = yield* KeyFile.ensure(stateDirectory.path)
      const listener = Server.layer({ host: input.host, port: input.port, key })
      return Option.match(settings.cdpPort, {
        onNone: () => listener,
        onSome: (port) => Layer.merge(listener, CdpEndpoint.layer({ port, key }))
      })
    })
  )
  return yield* Effect.gen(function*() {
    const server = yield* HttpServer.HttpServer
    yield* writeListening(yield* Effect.fromResult(NetAddress.formatUrl(server.address)))
    const endpoint = yield* Effect.serviceOption(CdpEndpoint.CdpEndpoint)
    if (Option.isSome(endpoint)) yield* writeListening(endpoint.value.url)
    return yield* Effect.never
  }).pipe(
    // The Engine starts first, so that the listeners take no request before it can answer, and stops last.
    Effect.provide(listeners.pipe(Layer.provideMerge(Engine.layer(options)))),
    Effect.catch((error) => {
      switch (error._tag) {
        case "Exit":
          return Effect.fail(error)
        case "KeyFileUnavailable":
          return refuse(keyFileProblem(error))
        case "OffLoopback":
          return refuseSetting(offLoopback(error.host))
        case "CdpEndpointUnavailable":
          return refuse(
            `The raw CDP endpoint cannot listen on ${CdpEndpoint.host} port ${error.port}: ${error.reason}`
          )
        case "SendingInvalid":
          return refuse(
            `The Engine cannot send Batches' results with ${error.setting} ${error.value}: it takes ${
              sendingRange(error)
            }`
          )
        case "ServeError":
          return refuse(`The Engine cannot listen on ${input.host} port ${input.port}: ${String(error.cause)}`)
        case "NetAddressError":
          return refuse(`The Engine's address cannot be written as a URL: ${error.message}`)
        default:
          return refuse(startProblem(error, reads), startOutput(error))
      }
    })
  )
})

/**
 * `xrio serve`: runs the Engine on the state directory until it is stopped,
 * by SIGINT or SIGTERM, with its HTTP listener on a loopback address, and
 * writes the URL it listens on to standard output once it does. With
 * `--cdp-port`, it also serves the raw CDP endpoint, on a listener of its own
 * on `127.0.0.1` (`CdpEndpoint`), and writes that endpoint's WebSocket URL on
 * the next line. Every request needs the key in the key file of the state
 * directory (`KeyFile`). It runs jobs, and its browsers stay up from one
 * request to the next. It reads the Engine's settings as `xrio fetch` does,
 * from a flag, a variable, the config file or a default, and its own two,
 * `--host` and `--port`, from their flag or variable alone. A setting that
 * cannot be used, a host off loopback included, ends it with the code of an
 * invalid request, as for `xrio fetch`; an Engine that cannot start, with
 * `engineUnavailable`.
 */
export const serveCommand = Command.make("serve", serveFlags, (input) =>
  Effect.gen(function*() {
    const { reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => refuseSetting(problem.message))
    )
    return yield* run(input, reads).pipe(
      Effect.provide(telemetry(valuesOf(reads))),
      Effect.catchTag("InvalidTelemetryOptions", (error) => refuse(telemetryProblem(error)))
    )
  })).pipe(
    Command.withDescription(
      "Run the Engine until it is stopped, listening on this machine for requests that carry the key in its key file"
    )
  )
