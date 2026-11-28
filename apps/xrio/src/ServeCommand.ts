// SPDX-License-Identifier: AGPL-3.0-only
import { engineKeyForm } from "@xrio/contract"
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
  secret,
  settingsFlags,
  telemetry,
  telemetryProblem,
  valuesOf
} from "./Settings.ts"

const serveFlags = {
  host: Flag.String("host").pipe(
    Flag.withFallbackConfig(Config.String("XRIO_HOST").pipe(Config.withDefault(Server.defaultHost))),
    Flag.withDescription(
      `The address to listen on: ${Server.defaultHost} by default, an IP address of this machine's loopback interface, `
        + "in 127.0.0.0/8 or ::1, which no other machine can reach; any other IP address, never a name, only with a "
        + "server's key in XRIO_API_KEY, which a client on another machine then sends, over plain HTTP (or XRIO_HOST)"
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
  noAuthentication: Flag.Boolean("no-authentication").pipe(
    Flag.withFallbackConfig(Config.Boolean("XRIO_NO_AUTHENTICATION").pipe(Config.withDefault(false))),
    Flag.withDescription(
      "Serve the REST API without its key, on a loopback address alone, where only processes of this machine reach "
        + "it; a request with an Origin header, which a browser adds to every request a page makes but a GET or a "
        + "HEAD, and one whose Host names no loopback address, are still refused; the raw CDP endpoint, when --cdp-port "
        + "turns it on, still takes the key file's key and its own checks (or XRIO_NO_AUTHENTICATION=true)"
    )
  ),
  config: configFlag,
  settings: settingsFlags
}

/**
 * A server's key, from `XRIO_API_KEY` alone, never a flag, where a process
 * list would show it: none when the variable is unset, empty or blank, as
 * every secret variable is read (`Settings.secret`).
 */
const serverKeyVariable = secret("XRIO_API_KEY")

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
 * Why `host` is refused: an address off loopback needs a server's key. The
 * host is cut as a caller's value is (`valueCut`), since it can come from
 * `XRIO_HOST`, which the cut of the command line's arguments does not read.
 */
const offLoopback = (host: string) =>
  `--host ${
    valueCut(host)
  } is not an IP address of this machine's loopback interface, so other machines may reach it: the `
  + "Engine listens there only with a server's key, which a client on another machine then sends, in the variable XRIO_API_KEY, "
  + `never a flag: ${engineKeyForm}`

/** Why `xrio serve` refuses to listen, for each reason `Server.listenProblem` gives, in words. */
const listenRefusal = (problem: Server.ListenProblem): string =>
  problem._tag === "ServerKeyInvalid"
    ? serverKeyOutsideForm
    : problem._tag === "AuthenticationOffLoopback"
    ? authenticationOffLoopback(problem.host)
    : problem._tag === "AuthenticationOffWithServerKey"
    ? authenticationOffWithServerKey
    : problem._tag === "HostNotAnAddress"
    ? hostNotAnAddress(problem.host)
    : offLoopback(problem.host)

/** Why `host` is refused, cut as `offLoopback` cuts it: the Engine listens on an IP address alone, and looks up no name. */
const hostNotAnAddress = (host: string) =>
  `--host ${valueCut(host)} is not an IP address: the Engine listens on an IP address of this machine's, written `
  + "without brackets, such as 127.0.0.1, ::1, or 0.0.0.0 with a server's key, and looks up no name"

/** Why `--no-authentication` and `XRIO_API_KEY` are refused together. */
const authenticationOffWithServerKey =
  "--no-authentication and XRIO_API_KEY cannot both be given: the one turns the key off, the other gives one"

/** Why `XRIO_API_KEY` is refused: a key outside the form of an Engine's key. */
const serverKeyOutsideForm = `XRIO_API_KEY cannot be used: it is not in the form of an Engine's key, ${engineKeyForm}`

/** Why `--no-authentication` is refused with `host`, cut as `offLoopback` cuts it: the key is off on loopback alone. */
const authenticationOffLoopback = (host: string) =>
  `--no-authentication cannot be used with --host ${valueCut(host)}: the Engine serves requests without its key on a `
  + "loopback address alone, in 127.0.0.0/8 or on ::1, where only processes of this machine reach it"

// No span lasts the Engine's life: under one, every request that carried no
// trace context of its own, and every job, would be a span of a single trace,
// whose root no collector receives while the Engine runs.
const run = Effect.fnUntraced(function*(input: ServeInput, reads: Reads) {
  const given = yield* serverKeyVariable.pipe(Effect.catch((problem) => refuseSetting(problem.message)))
  // Refused before anything starts, so that nothing listens off loopback, or without its key, even for a moment;
  // by the rule the listener checks again (`Server.listenProblem`).
  const problem = Server.listenProblem({
    host: input.host,
    serverKey: Option.getOrUndefined(given),
    authentication: input.noAuthentication ? "off" : "required"
  })
  if (problem !== undefined) return yield* refuseSetting(listenRefusal(problem))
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
      const listener = Server.layer({
        host: input.host,
        port: input.port,
        key,
        ...(input.noAuthentication
          ? { authentication: "off" as const }
          : { serverKey: Option.getOrUndefined(given), authentication: "required" as const })
      })
      // The endpoint takes the key file's key alone, whatever `--no-authentication` says.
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
        case "AuthenticationOffLoopback":
        case "AuthenticationOffWithServerKey":
        case "ServerKeyInvalid":
        case "HostNotAnAddress":
          return refuseSetting(listenRefusal(error))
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
          return refuse(
            `The Engine cannot listen on ${valueCut(input.host)} port ${input.port}: ${String(error.cause)}`
          )
        case "NetAddressError":
          return refuse(`The Engine's address cannot be written as a URL: ${error.message}`)
        default:
          return refuse(startProblem(error, reads), startOutput(error))
      }
    })
  )
})

/**
 * `xrio serve`: runs the Engine on the state directory until it is stopped, by
 * SIGINT or SIGTERM, with its HTTP listener on a loopback address, or on
 * another with a server's key from `XRIO_API_KEY`, and writes the URL it
 * listens on to standard output once it does. With `--cdp-port`, it also serves
 * the raw CDP endpoint, on a listener of its own on `127.0.0.1`
 * (`CdpEndpoint`), and writes that endpoint's WebSocket URL on the next line.
 * Every request to the HTTP listener needs the key in the key file of the state
 * directory (`KeyFile`), or the server's key when one is given, unless
 * `--no-authentication` turns the key off, on a loopback address alone: the
 * endpoint takes the key file's key alone, whatever that says. It runs jobs,
 * and its browsers stay up from one request to the next. It reads the Engine's
 * settings as `xrio fetch` does, from a flag, a variable, the config file or a
 * default; its own, `--host`, `--port` and `--no-authentication`, from their
 * flag or variable alone; and `XRIO_API_KEY` from its variable alone. A setting
 * that cannot be used, a host off loopback with no key included, ends it with
 * the code of an invalid request, as for `xrio fetch`; an Engine that cannot
 * start, with `engineUnavailable`.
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
      "Run the Engine until it is stopped. It takes requests that carry the key in its key file, or the server's key "
        + "given in XRIO_API_KEY, which also lets it listen off loopback, over plain HTTP. With --no-authentication, "
        + "on loopback alone, it takes local processes' requests without a key, and refuses one with an Origin header "
        + "or a Host that names no loopback address"
    )
  )
