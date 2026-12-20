// SPDX-License-Identifier: AGPL-3.0-only
import { Engine, SessionPool, Storage } from "@xrio-ai/engine"
import { Config, Deferred, Duration, Effect, FileSystem, Layer, Option, Path, Redacted, References } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { randomUUID } from "node:crypto"
import { engineKeyForm } from "xrio-contract"
import { withAutoUpdate } from "./AutoUpdate.ts"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import * as CdpEndpoint from "./CdpEndpoint.ts"
import { configFlag } from "./ConfigFile.ts"
import * as Lines from "./EngineLines.ts"
import * as EngineProof from "./EngineProof.ts"
import * as EngineRecord from "./EngineRecord.ts"
import { engineRunning, engineUnavailable, usageError } from "./ExitCode.ts"
import { startOutput, startProblem } from "./FetchCommand.ts"
import * as Finder from "./Finder.ts"
import * as KeyFile from "./KeyFile.ts"
import * as LogFile from "./LogFile.ts"
import { failToStart, valueCut, writeListening } from "./Output.ts"
import * as ProcessState from "./ProcessState.ts"
import { agentMaxAgeMsOf } from "./Remembered.ts"
import { sendingRange } from "./RestHandlers.ts"
import * as Server from "./Server.ts"
import {
  comparable,
  defaultBuildFile,
  engineBrowserDirectory,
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
import * as SteadyClock from "./SteadyClock.ts"
import { version } from "./Version.ts"
import { widevineAtStart, withWidevineModule } from "./WidevineCommand.ts"
import { EngineLoadsWidevine, ServeTakesWidevine } from "./WidevineRelease.ts"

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
  cdpPort: Flag.Int("cdp-port").pipe(
    Flag.withSchema(Port),
    Flag.map(Option.some),
    Flag.withFallbackConfig(Config.option(Config.schema(Port, "XRIO_CDP_PORT"))),
    Flag.withDescription(
      "Turns on the raw CDP endpoint, which xrio serve alone serves, on this port of 127.0.0.1, whatever --host is, "
        + "or on a free one the system picks with 0: a DevTools client such as Playwright, given the key in the key "
        + "file, then drives a Client Session of its own there, which pages can tell apart from Chrome more easily "
        + "than the Engine's own interfaces, since such a client does in its pages what the Engine's driver never "
        + "does, such as enabling the Runtime domain. It takes the key file's key and its own checks whatever "
        + "--no-authentication says. As --host, --port and --no-authentication are, it is read from its flag or "
        + "variable alone, never from xrio.yaml, so that no file opens a listener. Without it, there is no endpoint "
        + "(or XRIO_CDP_PORT)"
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
  logFile: Flag.String("log-file").pipe(
    Flag.optional,
    Flag.withDescription(
      "Also write the log to this file, as JSON lines at the level --log-level sets, once the Engine holds its state "
        + "directory: made readable by this user alone by its mode, and on Windows as its folder's access list gives, "
        + "and moved to the same name with .1 after it, replacing an older "
        + `one, as it passes ${LogFile.maxBytes / 1024 / 1024} MB; a link or anything but a regular file there is not `
        + `written. An Engine xrio starts in the background writes ${LogFile.fileName} in its private state directory `
        + "so. The log names the sites the Engine fetches from, each URL by its origin alone"
    )
  ),
  config: configFlag,
  settings: settingsFlags
}

/**
 * What `GET /v1/engine` reads for each request of the build `autoUpdate`
 * made the default (`Server`'s `lastAutoUpdate`), for an Engine run with
 * `reads`: where it was started on this release's default file, as no
 * setting names its browser (`defaultBuildFile`), the one case in which
 * `autoUpdate` installs, the read for a request in that file's browser
 * directory of the builds this release runs
 * (`BrowserBuilds.lastAutoUpdateForRequest`), with the file system and paths
 * given to the Engine. None for an Engine whose browser a setting names,
 * which installs nothing and may run a build other than the default; none
 * either where the Persona library cannot be read, since no build is then
 * one this release runs.
 */
export const lastAutoUpdateFor = Effect.fn("ServeCommand.lastAutoUpdateFor")(function*(
  reads: Pick<Reads, "browser">
) {
  const defaultFile = defaultBuildFile(reads)
  if (Option.isNone(defaultFile)) return Effect.succeedNone
  const runnable = yield* SessionPool.runnableBuilds().pipe(Effect.option)
  if (Option.isNone(runnable)) return Effect.succeedNone
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return BrowserBuilds.lastAutoUpdateForRequest(engineBrowserDirectory(defaultFile.value), runnable.value).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path)
  )
})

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

/** Why `XRIO_API_KEY` is refused: the key file's own key, which every client of this user on this machine reads. */
const serverKeyIsKeyFiles = "XRIO_API_KEY cannot be used: it is the key in the state directory's key file, which every "
  + "client of this user on this machine reads; give a server's key of its own, such as one xrio key new makes"

/** Whether the server's key `given` is the key file's key, `key`, which a server's key may not be. */
const isKeyFilesKey = (given: Redacted.Redacted, key: Redacted.Redacted) =>
  Redacted.value(given) === Redacted.value(key)

/** Why `XRIO_API_KEY` is refused: a key outside the form of an Engine's key. */
const serverKeyOutsideForm = `XRIO_API_KEY cannot be used: it is not in the form of an Engine's key, ${engineKeyForm}`

/** Why `--no-authentication` is refused with `host`, cut as `offLoopback` cuts it: the key is off on loopback alone. */
const authenticationOffLoopback = (host: string) =>
  `--no-authentication cannot be used with --host ${valueCut(host)}: the Engine serves requests without its key on a `
  + "loopback address alone, in 127.0.0.0/8 or on ::1, where only processes of this machine reach it"

/**
 * Ends `xrio serve` because another Engine holds the state directory, with
 * `engineRunning`. The Engine is named by its record's process and URL,
 * with the commands that name and stop it, only once what listens at that
 * URL has proven it holds the key and is the record's process, as `xrio
 * status` checks it (`Finder.look`), by `EngineRunning.nameBy`, 3 s from
 * finding the lock held, its record's read included, since for a moment
 * after a crash the record there may be the killed Engine's. Otherwise the
 * line names neither command, and says the Engine is still starting, or was
 * not found running yet, or was not asked for its proof in time, when
 * reading its record left no time for the look or the look's check of the
 * lock did not end in time, or that its record could not be read within the
 * 3 s, in which cases both commands, which wait up to 10 s for it, may still
 * reach it; or which other file cannot be used and why; or, when the look
 * finds the state directory free, that the other Engine has stopped since.
 * An Engine in server mode at no loopback URL is named by its process, as
 * not asked for its proof, with how the user stops it
 * (`Finder.noLoopbackUrl`).
 */
const refuseRunning = (running: EngineRecord.EngineRunning) =>
  Effect.gen(function*() {
    // Each line cuts what it names by itself (`EngineLines`).
    const refused = (holder: Lines.Holder) =>
      failToStart(Lines.alreadyRuns(running.stateDirectory, holder), randomUUID(), false, engineRunning)
    if (running.unreadable !== undefined) {
      return yield* refused({ _tag: "File", error: { _tag: "EngineRecordUnavailable", ...running.unreadable } })
    }
    if (running.record === undefined) return yield* refused({ _tag: "Starting" })
    // The record's read came out of the same window, from the moment the lock was found held.
    const left = running.nameBy - (yield* SteadyClock.now)
    if (left <= 0) return yield* refused({ _tag: "NotAsked" })
    const looked = yield* Finder.look(running.stateDirectory, Duration.millis(left)).pipe(Effect.result)
    if (looked._tag === "Failure") return yield* refused({ _tag: "File", error: looked.failure })
    const found = looked.success
    if (found._tag === "Running") {
      return yield* refused({ _tag: "Running", pid: found.engine.pid, url: found.engine.url })
    }
    if (found._tag === "None") {
      return yield* failToStart(Lines.stoppedSince(running.stateDirectory), randomUUID(), false, engineRunning)
    }
    if (found._tag === "Unknown") return yield* refused({ _tag: "NotAsked" })
    if (found._tag === "NoLoopbackUrl") return yield* refused({ _tag: "NoLoopbackUrl", pid: found.pid })
    if (found._tag === "Starting" && found.keyFile !== undefined) {
      return yield* refused({ _tag: "File", error: found.keyFile })
    }
    // A record with no URL whose process is not the one that wrote it is a killed Engine's, as the one now holding
    // the lock takes over.
    if (running.record.url === undefined) return yield* refused({ _tag: "Starting" })
    return yield* refused({ _tag: "NotAtUrl" })
  })

/**
 * The Engine that holds the state directory `given` names, as `EngineRunning`,
 * if one does, its record or why that cannot be read included: looked for as
 * `xrio status` looks, writing nothing there (`EngineRecord.holder`). A state
 * directory or a lock file that cannot be looked at is taken for no Engine,
 * so that the start goes on to the refusal it would give anyway.
 */
const engineOn = (given: string) =>
  Effect.gen(function*() {
    const directory = yield* Storage.findStateDirectory(given)
    return directory === undefined ? undefined : yield* EngineRecord.holder(directory)
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * `effect` with its log also written to `file`, when one is given, beside
 * standard error, in the same form and at the same level (`LogFile.layer`).
 */
const withLogFile = (file: Option.Option<string>) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Option.match(file, { onNone: () => effect, onSome: (path) => Effect.provide(effect, LogFile.layer(path)) })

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
  // A server's key that is the key file's own, refused before anything starts: read from a key file already in the
  // state directory as Storage resolves it, which writes nothing. One made later is new, so it cannot be the server's
  // key, which the listener checks again with the key the Engine took.
  if (Option.isSome(given)) {
    const folder = yield* Storage.findStateDirectory(settings.stateDirectory).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    const kept = folder === undefined ? Option.none() : yield* KeyFile.read(folder).pipe(Effect.option)
    if (Option.isSome(kept) && isKeyFilesKey(given.value, kept.value)) return yield* refuseSetting(serverKeyIsKeyFiles)
  }
  if (Option.isNone(settings.browser)) return yield* refuseSetting(nameTheBrowser)
  // An Engine that serves keeps running, so it is the one that installs what its release check finds (`autoUpdate`).
  const base = yield* engineOptionsFor(settings, settings.browser.value).pipe(
    Effect.flatMap((options) => withAutoUpdate(options, reads)),
    Effect.catch((unusable) => refuseSetting(unusable.message))
  )
  // Google's Widevine module, downloaded where XRIO_WIDEVINE_DOWNLOAD asks, as in the image, once every setting above
  // is taken, so that one refused asks nothing of Google, and before the state directory is opened, so that a download
  // that fails leaves no state behind; so the module is in place before the Engine starts. Only where widevineShips
  // says so, run from a package or from its source.
  if (yield* ServeTakesWidevine) {
    yield* widevineAtStart(reads).pipe(
      Effect.catch((error) =>
        error._tag === "WidevineNotSupplied" ? refuse(error.message) : refuseSetting(error.message)
      )
    )
  }
  // The module the Engine's browsers load, read once the download above has put one in place, and the warnings of
  // that look, as they were logged, which `GET /v1/engine` gives too; only where widevineShips says so.
  const { options: loading, warnings: startWarnings } = (yield* EngineLoadsWidevine)
    ? yield* withWidevineModule(base)
    : { options: base, warnings: [] }
  // The command's Engine runs jobs, at the Engine's default concurrency: `xrio fetch` leaves them to it.
  const { concurrency: _leftToJobs, ...jobs } = loading.jobs ?? {}
  // The state directory is held for this Engine before the Engine starts, so that a second one starts nothing:
  // opened as Storage opens it, and given to the Engine as it resolved, which Storage's opening gives back.
  const stateDirectory = yield* Storage.openStateDirectory(base.stateDirectory).pipe(
    Effect.catch((error) => refuse(startProblem(error, reads), startOutput(error)))
  )
  const lock = yield* EngineRecord.hold(stateDirectory).pipe(
    Effect.catch((error) =>
      error._tag === "EngineRunning"
        ? refuseRunning(error)
        : refuse(Lines.fileLine(error))
    )
  )
  const options: Engine.EngineOptions = { ...loading, jobs, stateDirectory }
  // Done once a client of this machine with the key file's key has asked the Engine to stop (`xrio stop`).
  const stopAsked = yield* Deferred.make<void>()
  // The id of this instance of the Engine, made once, for its record, its proof and the requests to stop it.
  const instance = EngineProof.newInstance()
  // The key file is in the state directory as the Engine's Storage opened it, which it does not open again: the
  // folder held above, which a folder moved into its place meanwhile would not be. The raw CDP endpoint only when
  // its port is given, on a listener of its own, with the same key.
  const listeners = Layer.unwrap(
    Effect.gen(function*() {
      const opened = yield* Storage.StateDirectory
      if (opened.path !== stateDirectory) {
        return yield* refuse(
          Lines.becameAnother(stateDirectory, opened.path)
        )
      }
      const key = yield* KeyFile.ensure(opened.path)
      const lastAutoUpdate = yield* lastAutoUpdateFor(reads)
      // A server's key is the one a client on another machine is given; were it the key file's, that client would
      // hold what every client of this user on this machine reads, and be given what only the key file's key is given, as the
      // Engine's settings (`Server.fromThisMachine`).
      if (Option.isSome(given) && isKeyFilesKey(given.value, key)) return yield* refuseSetting(serverKeyIsKeyFiles)
      // The level the log is written at: `--log-level`'s, or the command's default.
      const logLevel = yield* References.MinimumLogLevel
      const listener = Server.layer({
        host: input.host,
        port: input.port,
        key,
        // What `GET /v1/engine` gives every client, to tell an Engine of another release from its own, and whether it
        // may stop it to start its own: only one a client started.
        version,
        startedByClient: Finder.startedByClient(process.env),
        // The level it logs at, so that one a client starts in its place logs at it too.
        logLevel: LogFile.levelWord(logLevel),
        // What `GET /v1/engine` gives a client of this machine, to tell whether it runs with the client's settings.
        settings: comparable(reads, key, Option.some(options)),
        // The build `autoUpdate` made the default in the browser directory these settings name, while it is, where no
        // setting names the browser (`lastAutoUpdateFor`).
        lastAutoUpdate,
        // Why the Engine did not load what it found for its browsers as it started, which `xrio status` says.
        startWarnings,
        // What the MCP server's crawl tool signs a webhook's deliveries with.
        webhookSecret: Option.getOrUndefined(settings.webhookSecret),
        // How old a result an agent's Fetch takes when it gives no maxAgeMs: 10 minutes, unless maxAge is set.
        agentMaxAgeMs: agentMaxAgeMsOf(reads),
        stop: Deferred.succeed(stopAsked, undefined).pipe(Effect.asVoid),
        instance,
        ...(input.noAuthentication
          ? { authentication: "off" as const }
          : { serverKey: Option.getOrUndefined(given), authentication: "required" as const })
      })
      // The endpoint takes the key file's key alone, whatever `--no-authentication` says.
      return Option.match(input.cdpPort, {
        onNone: () => listener,
        onSome: (port) => Layer.merge(listener, CdpEndpoint.layer({ port, key }))
      })
    })
  )
  return yield* Effect.gen(function*() {
    const server = yield* HttpServer.HttpServer
    const url = yield* Effect.fromResult(NetAddress.formatUrl(server.address))
    // The folder the Engine opened, its database and its key file in it, is the one whose lock it holds, and not
    // one moved to the same path since: only then is the record clients find the Engine by written, once it listens.
    // A folder moved and replaced between the hold and Storage's open is caught here only after Storage has opened
    // it, which a parent folder another user can write allows: a stated limit, which keeping the state directory in a
    // folder only its user can change rules out.
    if (!(yield* EngineRecord.holdsLockIn(stateDirectory, lock))) {
      return yield* refuse(
        Lines.replacedAsOpened(stateDirectory)
      )
    }
    // The record gives the loopback URL clients on this machine reach the Engine at, and none for one address off
    // loopback, so that the key file's key is never sent off loopback.
    const recorded = EngineRecord.recordUrl(url)
    // Its start from its own entry, its boot and its namespaces, so that a client can tell it from another
    // process given its id (`ProcessState.ownIdentity`).
    yield* EngineRecord.publish(stateDirectory, {
      pid: process.pid,
      ...(recorded === undefined ? {} : { url: recorded }),
      ...(yield* ProcessState.ownIdentity()),
      instance
    })
    yield* writeListening(url)
    const endpoint = yield* Effect.serviceOption(CdpEndpoint.CdpEndpoint)
    if (Option.isSome(endpoint)) yield* writeListening(endpoint.value.url)
    // Runs until a signal interrupts it, or a stop asked by request ends it, which then ends the Engine as a signal
    // does, with exit code 0.
    return yield* Deferred.await(stopAsked)
  }).pipe(
    // The Engine starts first, so that the listeners take no request before it can answer, and stops last.
    Effect.provide(listeners.pipe(Layer.provideMerge(Engine.layer(options)))),
    // Its log file, written only once this Engine holds the state directory, so that one that finds another holding
    // it never rotates the other's file; set up before the Engine starts and closed after it stops.
    withLogFile(input.logFile),
    Effect.catch((error) => {
      switch (error._tag) {
        case "Exit":
          return Effect.fail(error)
        case "KeyFileUnavailable":
          return refuse(Lines.fileLine(error))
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
        case "EngineRecordUnavailable":
          return refuse(Lines.recordNotWritten(error.reason))
        default:
          return refuse(startProblem(error, reads), startOutput(error))
      }
    })
  )
})

/**
 * `xrio serve`: runs the Engine on the state directory until it is stopped, by
 * SIGINT or SIGTERM, or by `xrio stop`'s request (`POST /v1/engine/stop`),
 * after which it exits 0, with its HTTP listener on a loopback address, or on
 * another with a server's key from `XRIO_API_KEY`, and writes the URL it
 * listens on to standard output once it does. With `--cdp-port`, it also
 * serves the raw CDP endpoint, on a listener of its own on `127.0.0.1`
 * (`CdpEndpoint`), and writes that endpoint's WebSocket URL on the next line.
 * Every request to the HTTP listener needs the key in the key file of the
 * state directory (`KeyFile`), or the server's key when one is given, unless
 * `--no-authentication` turns the key off, on a loopback address alone: the
 * endpoint takes the key file's key alone, whatever that says. Three requests
 * over a connection from a loopback address carry no key, the Engine's proof,
 * a challenge for its stop and its stop (`keylessPathList`); the stop carries
 * a digest made with the key file's key in its place, which it is taken for
 * alone, so that `xrio status`'s and `xrio stop`'s look for the Engine and the
 * stop send no key to what they have not proven; a request that does carry the
 * key, as `xrio status`'s for what the Engine says of itself, goes on a new
 * connection after the proof, a stated limit. It runs jobs, and its browsers
 * stay up from one request to the next. With `--log-file`, it also writes
 * its log to that file once it holds the state directory, size-capped with
 * one rotated copy (`LogFile.layer`), as an Engine a client starts in the
 * background does (`Finder.findOrStart`). It reads the Engine's settings as
 * `xrio fetch` does, from a flag, a variable, the config file or a default;
 * its own, `--host`, `--port`, `--no-authentication` and `--cdp-port`, from
 * their flag or variable alone, so that no file moves or opens a listener; and
 * `XRIO_API_KEY` from its variable alone. A setting that cannot be used, a
 * host off loopback with no key included, ends it with the code of an invalid
 * request, as for `xrio fetch`; an Engine that cannot start, with
 * `engineUnavailable`.
 */
export const serveCommand = Command.make("serve", serveFlags, (input) =>
  Effect.gen(function*() {
    const { reads } = yield* readSettings(input.config, input.settings).pipe(
      Effect.catch((problem) => refuseSetting(problem.message))
    )
    // An Engine already on the state directory is named before any refusal of this command's own settings, its
    // telemetry's, its listener's, its server's key's and its browser's among them: looked for without writing
    // anything, so that a refused start leaves no state behind. Settings that cannot be read name no state
    // directory, so their refusal comes first.
    const running = yield* engineOn(valuesOf(reads).stateDirectory)
    if (running !== undefined) return yield* refuseRunning(running)
    return yield* run(input, reads).pipe(
      // The state directory's hold lasts the Engine's life, and is let go as the command ends.
      Effect.scoped,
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
