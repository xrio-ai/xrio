// SPDX-License-Identifier: AGPL-3.0-only
import { Storage } from "@xrio-ai/engine/Settings"
import { Duration, Effect, type FileSystem, type LogLevel, Option, Path, Predicate, Redacted, Schema } from "effect"
import { GlobalFlag } from "effect/cli"
import { spawn } from "node:child_process"
import { request } from "node:http"
import { debuglog } from "node:util"
import { engineProofPath, EngineProofResponse } from "xrio-contract"
import * as EngineProof from "./EngineProof.ts"
import * as EngineRecord from "./EngineRecord.ts"
import { engineRunning } from "./ExitCode.ts"
import * as KeyFile from "./KeyFile.ts"
import * as LogFile from "./LogFile.ts"
import { fileProblem } from "./Output.ts"
import * as ProcessState from "./ProcessState.ts"
import { Port } from "./Settings.ts"
import * as SteadyClock from "./SteadyClock.ts"

/**
 * An Engine found running on a state directory: what listens at its record's
 * URL proved it holds the key and is the record's process (`proven`), and no
 * key was sent to it. Its process's identity, as its record gives it
 * (`ProcessState.ProcessIdentity`), tells its process from another given its
 * id once it ends.
 */
export interface FoundEngine extends ProcessState.ProcessIdentity {
  /** The URL it listens on. */
  readonly url: string
  /** Its process. */
  readonly pid: number
  /**
   * The key of its key file: what the stop's digest is made with, and what a
   * request that carries the key sends, on a new connection after the proof
   * (a stated limit: a process that took the port in between would get it).
   */
  readonly key: Redacted.Redacted
  /** The id of this instance of the Engine, as its record gives it, the empty one for none (`EngineRecord.instance`). */
  readonly instance: string
}

/** No Engine answers on the state directory, or none started there in time. */
export class EngineNotFound extends Schema.TaggedError<EngineNotFound>()("EngineNotFound", {
  stateDirectory: Schema.String,
  reason: Schema.String
}) {}

/**
 * The variables of server mode and of the raw CDP endpoint, which an Engine a
 * client starts never gets, from its caller's environment or from
 * `FindOptions.variables`: so that it listens on loopback, asks for a key and
 * takes the key file's alone, and opens no raw CDP endpoint nobody asked it
 * for.
 */
export const neverPassed: ReadonlySet<string> = new Set([
  "XRIO_HOST",
  "XRIO_API_KEY",
  "XRIO_NO_AUTHENTICATION",
  "XRIO_CDP_PORT"
])

/**
 * The variable an Engine a client starts is given, set to `1`, so that it
 * says in `GET /v1/engine` that a client started it (`startedByClient`): a
 * client of another release may then stop it and start its own, which it
 * never does to an Engine `xrio serve` run by a person or a service started.
 */
const startedByClientVariable = "XRIO_STARTED_BY_CLIENT"

/** Whether `environment`, an Engine's own, says that a client started it (`startedByClientVariable`). */
export const startedByClient = (environment: Readonly<Record<string, string | undefined>>): boolean =>
  environment[startedByClientVariable] === "1"

/**
 * Whether `name` has a variable's form: letters, digits and `_`, not
 * starting with a digit. Another, as one holding `=`, which Node splits at
 * as it starts the child, could give it a variable under another name, one
 * `engineEnvironment` left out among them.
 */
const isVariableName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)

/**
 * `FindOptions.variables` holds a name that is no variable's
 * (`isVariableName`): refused before anything is opened or started. It keeps
 * nothing of the name, since the part after an `=` in one is a value, which a
 * log of the error would print.
 */
export class VariableNameInvalid extends Schema.TaggedError<VariableNameInvalid>()("VariableNameInvalid", {}) {
  override get message() {
    return "A variable for an Engine a client starts has a name that is no variable's: letters, digits and _, not "
      + "starting with a digit"
  }
}

/**
 * `FindOptions.variables` names `variable`, one of the variables an Engine a
 * client starts never gets (`neverPassed`): refused before anything is
 * opened or started.
 */
export class VariableNotPassed extends Schema.TaggedError<VariableNotPassed>()("VariableNotPassed", {
  variable: Schema.String
}) {
  override get message() {
    return `${this.variable} is never given to an Engine a client starts, which listens on loopback, asks for a key and `
      + "opens no raw CDP endpoint"
  }
}

/**
 * The most bytes one variable of a child's environment may hold, its name,
 * the `=` and the end of its text included: Linux's `MAX_ARG_STRLEN`, 32
 * pages of 4 KiB. A launch given a longer one fails.
 */
export const maxVariableBytes = 131_072

/**
 * `FindOptions.variables` names `variable` with a value too long for one
 * variable of a child's environment (`maxVariableBytes`), as many
 * `--allow`s joined into `XRIO_ALLOW` can be: refused where an Engine would
 * be started, so that one already running is still found, naming the
 * variable and never its value.
 */
export class VariableTooLong extends Schema.TaggedError<VariableTooLong>()("VariableTooLong", {
  variable: Schema.String
}) {
  override get message() {
    return `${this.variable}, as the caller's settings give it, takes ${maxVariableBytes.toLocaleString("en-US")} `
      + "bytes or more with its name, more than one variable of an Engine a client starts can hold"
  }
}

/**
 * Whether Node's log of child processes is on: as Node itself says, by the
 * `NODE_DEBUG` it started with, whatever `process.env` holds since. That log
 * writes each child's whole environment to standard error as it is started,
 * so an Engine started while it is on would have its caller's settings and
 * secrets, a proxy's among them, written there.
 */
const logsChildProcesses = (): boolean => debuglog("child_process").enabled

/** How long a client waits by default for an Engine to answer: one that starts launches its browser first. */
const defaultWait = Duration.seconds(60)

/** How long one request to the Engine, as its proof, may take before it is taken not to answer it. */
const askTimeout = Duration.seconds(2)

/** How long one look may take in all, its request for the Engine's proof included, unless it is given less. */
const lookTimeout = Duration.seconds(5)

/** How often a client looks again while it waits. */
export const lookEvery = Duration.millis(100)

/**
 * Waits `lookEvery` between two tries, or only the time left before
 * `deadline`, on `SteadyClock`'s clock, when that is less: so that a wait
 * never passes its deadline by a pause of its own.
 */
export const pauseBefore = (deadline: number) =>
  Effect.flatMap(
    SteadyClock.now,
    (now) => Effect.sleep(Duration.millis(Math.max(0, Math.min(Duration.toMillis(lookEvery), deadline - now))))
  )

/** How many Engines a client starts at most, each after the one before exited for finding another starting. */
const maxStarts = 3

/** The most bytes of an Engine's answer read: far more than one holds, so that another server's page is not read whole. */
const maxAnswerBytes = 4_096

/**
 * An Engine's answer: its status, and its body as text when it came whole
 * within `maxAnswerBytes` and in time. A status received with a body that did
 * not is kept, so that a refusal is never taken for no answer.
 */
export interface Answer {
  readonly status: number
  readonly body?: string
}

/**
 * Asks the Engine at `url` for `path` by `method`, with `body` as JSON when
 * given, within `askTimeout`: its answer, or none when no status came in
 * time. Sent only to a URL an Engine listens at (`isEngineUrl`), by
 * `node:http` with an agent of its own, so that no proxy the environment
 * names carries it, and with no redirect followed. It sends no key: it sends
 * the look's proof, a challenge for the stop and the stop
 * (`keylessPathList`), the stop with a digest made with the key in its place
 * (`EngineProof`), so that none of them gives the key to whatever answers at
 * the record's URL. A request that does carry the key, as
 * `EngineAsked.ask`'s, is sent otherwise, a stated limit.
 */
export const ask = Effect.fn("Finder.ask")(function*(
  url: string,
  path: string,
  options: { readonly method: "GET" | "POST"; readonly body?: unknown }
) {
  if (!EngineRecord.isEngineUrl(url)) return undefined
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  // The status as soon as it came, kept should the body not come whole.
  let status: number | undefined = undefined
  const statusAlone = (): Answer | undefined => status === undefined ? undefined : { status }
  return yield* Effect.callback<Answer | undefined>((resume) => {
    const sent = request(
      new URL(path, url),
      {
        agent: false,
        method: options.method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" } })
      },
      (response) => {
        status = response.statusCode ?? 0
        const chunks: Array<Buffer> = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > maxAnswerBytes) {
            sent.destroy()
            resume(Effect.succeed(statusAlone()))
          } else {
            chunks.push(chunk)
          }
        })
        response.on(
          "end",
          () => resume(Effect.succeed({ status: status ?? 0, body: Buffer.concat(chunks).toString("utf8") }))
        )
        response.on("error", () => resume(Effect.succeed(statusAlone())))
      }
    )
    sent.on("error", () => resume(Effect.succeed(statusAlone())))
    sent.end(body)
    return Effect.sync(() => sent.destroy())
  }).pipe(Effect.timeoutOrElse({ duration: askTimeout, orElse: () => Effect.sync(statusAlone) }))
})

const decodeProof = Schema.decodeUnknownOption(Schema.fromJsonString(EngineProofResponse))

/**
 * Whether what listens at `url` proves it holds `key` and is the process
 * `pid` and the instance `instance`, its record's, without the key being
 * sent: asked for its proof of a new challenge (`POST /v1/engine/proof`,
 * which needs no key), it answers `200` with a digest equal to the one made
 * here of that challenge, `pid` and `instance`, compared in constant time
 * (`EngineProof.proves`). A listener that holds another key, is another
 * process than `pid`, as one that took a killed Engine's port, or is another
 * instance, as an Engine started since with the same port, process id and
 * key, cannot make it. The Engine answers it once it has started and takes
 * requests, as it answers its health, so a proof answered is the Engine
 * answering.
 */
const proven = Effect.fn("Finder.proven")(function*(
  url: string,
  key: Redacted.Redacted,
  pid: number,
  instance: string
) {
  const challenge = EngineProof.newChallenge()
  const answer = yield* ask(url, engineProofPath, { method: "POST", body: { challenge } })
  if (answer?.status !== 200 || answer.body === undefined) return false
  return Option.match(decodeProof(answer.body), {
    onNone: () => false,
    onSome: ({ data }) => EngineProof.proves(key, challenge, pid, instance, data.digest)
  })
})

/** What `look` finds of the Engine on a state directory. */
export type Look =
  | { readonly _tag: "None" }
  | { readonly _tag: "Unknown" }
  | {
    readonly _tag: "Starting"
    /**
     * Why the key file could not be read, when it was gone or replaced as it
     * was read while an Engine held the state directory: of no weight while
     * the wait goes on, since a new Engine may be making its own, and what a
     * wait names when it ends on this look, or on a later one before a look
     * reads the key file or finds no Engine or one running
     * (`learnedAfter`).
     */
    readonly keyFile?: KeyFile.KeyFileUnavailable
    /**
     * Set when this look read the key file whole, whether or not its bound
     * or the end it is given ended it after, so that a problem an earlier
     * look found is gone.
     */
    readonly keyRead?: true
  }
  | { readonly _tag: "Running"; readonly engine: FoundEngine }
  /**
   * An Engine in server mode on one address off loopback, whose record names
   * no URL, since no loopback address reaches it: it is not asked for its
   * health, and the key file's key is sent nowhere.
   */
  | { readonly _tag: "NoLoopbackUrl"; readonly pid: number }

const starting: Look = { _tag: "Starting" }

const unknown: Look = { _tag: "Unknown" }

const startingKeyRead: Look = { _tag: "Starting", keyRead: true }

/** Whether a line is `xrio stop`'s, which also says the Engine was not asked to stop. */
export interface StopOption {
  readonly stop?: boolean
}

/**
 * How the user stops an Engine that no request can reach, on `platform`: by
 * SIGTERM to its process, which it takes as it takes Ctrl+C, and shuts down.
 * On Windows no stop is named: there a signal Node's `process.kill` sends
 * from another process ends it at once, as `taskkill /F` does, so its
 * shutdown does not run, and the record it leaves is removed by the next
 * Engine to start on its state directory (`EngineRecord.hold`).
 */
const howToStop = (platform: NodeJS.Platform) =>
  platform === "win32"
    ? "ending its process, as taskkill /F does, stops it at once, without its shutdown, and the next xrio serve "
      + "here removes the record it leaves"
    : "SIGTERM to its process stops it"

/**
 * What every line says of an Engine in server mode on one address off
 * loopback, `pid`, whose record names no loopback URL: that it was not asked
 * for its proof, and with `stop`, not to stop either; that the key file's
 * key was sent nowhere; and how this system's user stops it (`howToStop`).
 */
export const noLoopbackUrl = (pid: number, options: StopOption = {}, platform = process.platform) =>
  `in server mode, process ${pid}, at no loopback URL, so it was not asked for its proof${
    options.stop === true ? " or to stop" : ""
  }, and the key file's key was sent nowhere: ${howToStop(platform)}`

/**
 * Whether the process a record with no URL names is the Engine that wrote it
 * (`ProcessState.sameProcess`): on Linux, only when the record gives when it
 * started and in which boot of the system, and this system reads both and
 * finds them so, so that a process given the id of a killed Engine, in this
 * boot or after a restart, is not taken for it; a record with no start or no
 * boot, one that names another process-id namespace than this process's or
 * none, one of another time namespace, or with no `timeNamespace`, whose start
 * is not compared, and a reading this system cannot make, are not taken there.
 * Elsewhere, where no start is read, a process with its id is taken for it, a
 * stated limit.
 */
const holderRuns = Effect.fn("Finder.holderRuns")(function*(record: EngineRecord.EngineRecord) {
  const found = yield* ProcessState.sameProcess(record.pid, record)
  // On Linux, which gives a process's start, only a match holds: a record with none, as `xrio serve` writes when it
  // cannot read its own, names no process that can be told from another given its id, and nor does a reading this
  // system cannot make. Elsewhere, a process with the id is taken for it.
  return process.platform === "linux" ? found === "same" : found !== "ended"
})

/**
 * The Engine on `stateDirectory`, a state directory as Storage resolves it,
 * within `timeout` in all: none, when no Engine holds it; unknown, when the
 * look ends before it has found whether one holds it; one starting, when one
 * holds it but is not found running: it has written no record yet, nothing
 * answers at the record's URL, the record is not found the same after an
 * answer, its record or its key file was replaced as it was read, or its key
 * file is not there, as when a new Engine takes over, or the look does not
 * end in time once it has found the lock held, or `endsWith` ends it then;
 * one at no loopback URL, when its record names none, as an Engine in server
 * mode on one address off loopback writes it, and its process is the one that
 * wrote it (`holderRuns`); or one running. A look that `timeout` or
 * `endsWith` ends gives what it found so far: unknown before the lock's
 * check, and one starting after it, whose key file was read whole once that
 * read is done. A record is taken only once what listens at its URL has
 * proven it holds the key file's key and is the process and the instance the
 * record names (`proven`), and the record is then read again and found the
 * same, its process, URL and instance. The key is sent to none of them: what
 * cannot prove it, as another user's process that took a killed Engine's
 * port, learns nothing of it, and the record is taken for one still
 * starting, as a killed Engine's is once a new one takes over.
 * Nothing is written in the state directory: the lock is looked at read-only,
 * and the key read (`KeyFile.read`). Each part of a look is bounded by
 * `timeout` but the lock file's open and read, which SQLite makes
 * synchronously, so no timer fires until they return: on a file system that
 * stalls on them, a look waits for them. The state directory is a local
 * folder of the user's own, where Storage makes the same calls for every read
 * and write the Engine does.
 */
export const look = Effect.fn("Finder.look")(function*(
  stateDirectory: string,
  timeout: Duration.Duration = lookTimeout,
  endsWith?: Effect.Effect<void>
) {
  let lockFound = false
  let keyFound = false
  const once = Effect.gen(function*() {
    const held = yield* EngineRecord.isHeld(stateDirectory)
    lockFound = true
    if (!held) return { _tag: "None" } satisfies Look
    const record = yield* EngineRecord.readRecord(stateDirectory)
    if (Option.isNone(record)) return starting
    const url = record.value.url
    if (url === undefined) {
      // A record with no URL, of an Engine in server mode off loopback, while its process is there; once it is gone,
      // the record is a killed Engine's, which the Engine now taking over removes, as of one still starting.
      return (yield* holderRuns(record.value))
        ? { _tag: "NoLoopbackUrl", pid: record.value.pid } satisfies Look
        : starting
    }
    const read = yield* KeyFile.read(stateDirectory).pipe(Effect.result)
    if (read._tag === "Failure") return yield* afterKeyFile(stateDirectory, read.failure)
    const key = read.success
    keyFound = true
    const instance = record.value.instance ?? ""
    if (!(yield* proven(url, key, record.value.pid, instance))) return startingKeyRead
    const again = yield* EngineRecord.look(stateDirectory)
    const same = again._tag === "Running" && again.record.pid === record.value.pid
      && again.record.url === url && (again.record.instance ?? "") === instance
    const running: Look = {
      _tag: "Running",
      engine: {
        url,
        pid: record.value.pid,
        key,
        ...ProcessState.identityOf(record.value),
        instance
      }
    }
    return same ? running : startingKeyRead
  })
  // What a look cut short found so far, by its bound or by `endsWith`: one that read the key file whole has read
  // it, as one that ends by itself.
  const cut = Effect.sync((): Look => keyFound ? startingKeyRead : lockFound ? starting : unknown)
  const raced = endsWith === undefined ? once : Effect.raceFirst(once, Effect.andThen(endsWith, cut))
  return yield* raced.pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => cut }))
})

/**
 * What a look finds once the key file could not be read, `error` saying
 * why. A key file gone or replaced as it was read, as when an Engine
 * stopped, its key was removed and a new Engine is making its own, is no
 * error of its own: the look reads the lock again, and finds no Engine when
 * none holds it now, and otherwise one still starting, with the key file's
 * problem for a wait that ends on this look to name. Any other problem of
 * the key file's, as one others may read, is the look's error.
 */
const afterKeyFile = Effect.fn("Finder.afterKeyFile")(
  function*(stateDirectory: string, error: KeyFile.KeyFileUnavailable) {
    if (error.missing !== true && error.replaced !== true) return yield* error
    if (!(yield* EngineRecord.isHeld(stateDirectory))) return { _tag: "None" } satisfies Look
    return { _tag: "Starting", keyFile: error } satisfies Look
  }
)

/**
 * The key file's problem a wait keeps once a look has given `found`, `kept`
 * being the one it kept before: the problem a look under a held lock found,
 * kept through looks that end before they read the key file, as one cut
 * short by its bound before that read, and dropped once a look reads the key
 * file, whether its bound ends it after that or not, or finds no Engine or
 * one running. What `findOrStart` and `xrio status` and `xrio stop` name
 * when their wait ends with a problem kept.
 */
const keyProblemAfter = (
  kept: KeyFile.KeyFileUnavailable | undefined,
  found: Look
): KeyFile.KeyFileUnavailable | undefined => {
  if (found._tag === "None" || found._tag === "Running" || found._tag === "NoLoopbackUrl") return undefined
  if (found._tag === "Starting" && found.keyFile !== undefined) return found.keyFile
  if (found._tag === "Starting" && found.keyRead === true) return undefined
  return kept
}

/** How to start an Engine, and how long to wait for one. */
export interface FindOptions {
  /** The command that runs `xrio`, to which `serve` is added: this process's own by default. */
  readonly xrio?: ReadonlyArray<string>
  /** How long to wait for an Engine to answer: 60 s by default. */
  readonly wait?: Duration.Duration
  /** Told the process of each Engine started, as it starts, for a caller that must end each Engine it started. */
  readonly onStart?: (pid: number) => void
  /**
   * The variables an Engine started is given over this process's
   * environment, so that it runs with the caller's settings: those
   * `Settings.engineVariables` makes of the command's reads. Never a flag,
   * so that none is in the Engine's arguments, which any process of the
   * machine can read. One of `neverPassed` is refused (`VariableNotPassed`),
   * and so are a name that is no variable's (`VariableNameInvalid`) and one
   * too long for a child's environment (`VariableTooLong`).
   */
  readonly variables?: Readonly<Record<string, string>>
  /**
   * The level an Engine started logs at, over the one the caller's
   * `--log-level` gives (`serveArguments`), as for one started in the place
   * of another that logged at it.
   */
  readonly logLevel?: LogLevel.LogLevel
}

/**
 * The Node options of this process that an Engine a client starts keeps,
 * each with its reason: none. `xrio`'s code is TypeScript, which Node runs as
 * it is on every release the workspace takes, so nothing more is needed to
 * load it; `pnpm xrio`'s `--env-file-if-exists` gives variables,
 * which the Engine already has from this process's environment. Any other
 * option is left out, among them an inspector's, which would make an Engine
 * that outlives this process wait for a debugger, or leave an inspector on
 * loopback that any local process can attach to without the key, and a
 * config file's, whose `nodeOptions` can give an inspector's option. A user
 * who needs Node options or a debugger in the Engine starts `xrio serve`
 * themselves. Each entry is kept as the one word it is in `execArgv`: an
 * option added here whose value may come as the next word needs that word
 * kept with it, or the Engine's script is taken for it.
 */
const engineNodeOptions: ReadonlySet<string> = new Set()

/** The name of one of Node's options: up to any `=`, with each `_` read as `-`, as Node reads it. */
const optionName = (option: string) => (option.split("=", 1)[0] ?? option).replaceAll("_", "-")

/**
 * The command for an Engine a client starts, made from this process's Node
 * (`execPath`), its options (`execArgv`) and its script: Node, the options
 * `engineNodeOptions` names, and the script.
 */
const engineCommand = (
  execPath: string,
  execArgv: ReadonlyArray<string>,
  script: string
): ReadonlyArray<string> => [
  execPath,
  ...execArgv.filter((option) => engineNodeOptions.has(optionName(option))),
  script
]

/** This process's own `xrio`, for an Engine it starts (`engineCommand`). */
const thisXrio = (): ReadonlyArray<string> => engineCommand(process.execPath, process.execArgv, process.argv[1] ?? "")

/**
 * The environment an Engine a client starts gets: this process's, its state
 * directory set, and `NODE_OPTIONS` left out, for the reason
 * `engineNodeOptions` gives; Node reads no `--env-file` the Engine is not
 * given, so none gives it back. `XRIO_HOST`, `XRIO_API_KEY`,
 * `XRIO_NO_AUTHENTICATION` and `XRIO_CDP_PORT` are left out too, so that an
 * Engine a client starts listens on loopback, asks for a key and takes the
 * key file's alone, and opens no raw CDP endpoint nobody asked it for,
 * whatever its caller's environment holds (`neverPassed`); `XRIO_PORT`
 * stays. Then `variables`, the caller's settings (`FindOptions.variables`),
 * are set over it, none of those four among them, which `findOrStart`
 * refuses before it starts anything; and `startedByClientVariable` last, so
 * that the Engine says a client started it.
 */
const engineEnvironment = (
  stateDirectory: string,
  variables: Readonly<Record<string, string>> = {}
): Readonly<Record<string, string | undefined>> => ({
  ...Object.fromEntries(
    Object.entries({ ...process.env, ...variables }).filter(([name]) =>
      name !== "NODE_OPTIONS" && !neverPassed.has(name)
    )
  ),
  XRIO_STATE_DIRECTORY: stateDirectory,
  [startedByClientVariable]: "1"
})

/**
 * The `XRIO_PORT` an Engine a client starts with `variables` is given
 * (`engineEnvironment`), none where none.
 */
export const givenPort = (variables: Readonly<Record<string, string>> = {}): string | undefined =>
  engineEnvironment("", variables)["XRIO_PORT"]

/**
 * What a wait has been told once a look has given `found`, `told` being what
 * the looks before it told: `found`, but for a look cut short before the
 * lock's check (`Unknown`), which learned nothing and so keeps what an
 * earlier look of the same wait told, as `keyProblemAfter` keeps a key
 * file's problem through it. A wait whose every look was cut short could
 * not tell.
 */
const toldAfter = (told: Look | undefined, found: Look): Look =>
  found._tag === "Unknown" && told !== undefined ? told : found

/**
 * What a wait of `findOrStart`, `xrio status` or `xrio stop` has learned
 * from its looks: what they told (`toldAfter`), none before the first, and
 * the key file's problem it keeps (`keyProblemAfter`), none unless a look
 * found one. One value, so that the two are kept from the same looks.
 */
export interface Learned {
  readonly told: Look | undefined
  readonly keyProblem: KeyFile.KeyFileUnavailable | undefined
}

/** What a wait has learned before its first look: nothing. */
export const nothingLearned: Learned = { told: undefined, keyProblem: undefined }

/** What a wait has learned once a look has given `found`, `learned` being what the looks before it learned. */
export const learnedAfter = (learned: Learned, found: Look): Learned => ({
  told: toldAfter(learned.told, found),
  keyProblem: keyProblemAfter(learned.keyProblem, found)
})

/**
 * The code of the error Node threw as it refused a launch, as
 * `ERR_INVALID_ARG_VALUE` or `E2BIG`, and never its message, which can quote
 * a variable's value: `unknown` for an error with no code of that form.
 */
const refusalCode = (error: unknown): string => {
  const code: unknown = Predicate.isObject(error) && "code" in error ? error.code : undefined
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/u.test(code) ? code : "unknown"
}

/** `XRIO_PORT`'s text read as `--port` falls back to it: by the same `Port`, as text. */
const decodePort = Schema.decodeUnknownOption(Schema.toCodecStringTree(Port))

/**
 * Whether `xrio serve` reads `text`, `XRIO_PORT` as an Engine a client
 * starts is given it (`engineEnvironment`), as a port: unset or empty,
 * which is its default, or text its `Port` reads.
 */
const portReadable = (text: string | undefined): boolean =>
  text === undefined || text === "" || Option.isSome(decodePort(text))

/** How an Engine a client started stands. */
type Started =
  | { readonly _tag: "Running" }
  | { readonly _tag: "Exited"; readonly code: number | null }
  | { readonly _tag: "NotStarted"; readonly reason: string }

/** An Engine a client started: how it stands, and an effect that ends once it has exited or failed to start. */
interface StartedEngine {
  readonly state: () => Started
  readonly ended: Effect.Effect<void>
}

/**
 * The arguments after `serve` of an Engine a client starts on
 * `stateDirectory`, which has no standard error anyone reads: its log goes
 * to `LogFile.fileName` there, at `logLevel` where the caller gives one,
 * else at the level `--log-level` gave the caller's command, or
 * `LogFile.defaultLevel` when it gave none. An Engine already running keeps
 * the level it was started with.
 */
const serveArguments = Effect.fn("Finder.serveArguments")(function*(
  stateDirectory: string,
  logLevel: LogLevel.LogLevel | undefined
) {
  const path = yield* Path.Path
  const given = Option.flatten(yield* Effect.serviceOption(GlobalFlag.LogLevel))
  const level = logLevel ?? Option.getOrElse(given, () => LogFile.defaultLevel)
  return ["--log-file", path.join(stateDirectory, LogFile.fileName), "--log-level", LogFile.levelWord(level)]
})

/**
 * Starts `xrio serve` in the background on `stateDirectory`, with
 * `environment`, which names it in `XRIO_STATE_DIRECTORY` (`engineEnvironment`):
 * detached, in a process group and a session of its own, so that neither
 * the caller's terminal nor the end of the caller's process group reaches
 * it, with no standard input, output or error, and not waited for, its log
 * written to a file in the state directory instead (`serveArguments`); on
 * Windows, with no console window. Gives how it stands, read as the client
 * waits, and when it ends, so that
 * a look the client is in ends with it.
 */
const startEngine = Effect.fn("Finder.startEngine")(function*(
  stateDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  options: FindOptions
) {
  const xrio = options.xrio ?? thisXrio()
  const serve = ["serve", ...yield* serveArguments(stateDirectory, options.logLevel)]
  return yield* Effect.sync(() => {
    const [command = process.execPath, ...args] = xrio
    let state: Started = { _tag: "Running" }
    const { promise: ended, resolve: end } = Promise.withResolvers<void>()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args, ...serve], {
        detached: true,
        stdio: "ignore",
        env: environment,
        // On Windows, no console window of its own, which would stay open on the user's desktop while it runs.
        windowsHide: true
      })
    } catch (error) {
      // A launch Node refuses at once, as one whose environment the system cannot hold, throws rather than emits. Its
      // message can quote what it refused, a variable's value among them, so the reason gives its code alone.
      const failed: Started = { _tag: "NotStarted", reason: `Node refused to start it (${refusalCode(error)})` }
      return { state: (): Started => failed, ended: Effect.void } satisfies StartedEngine
    }
    child.once("exit", (code) => {
      state = { _tag: "Exited", code }
      end()
    })
    child.once("error", (error) => {
      state = { _tag: "NotStarted", reason: error.message }
      end()
    })
    child.unref()
    if (child.pid !== undefined) options.onStart?.(child.pid)
    return { state: (): Started => state, ended: Effect.promise(() => ended) } satisfies StartedEngine
  })
})

/**
 * Why the wait ends at once for the Engine a client started, if it does: one
 * that could not start, or exited for another reason than finding one
 * running.
 */
const failure = (state: Started | undefined) =>
  state?._tag === "NotStarted"
    ? `no Engine could be started: ${state.reason}`
    : state?._tag === "Exited" && state.code !== engineRunning
    ? `the Engine started there exited with ${
      state.code ?? "a signal"
    } before it was found running; xrio serve, run in a terminal with the same settings, says why`
    : undefined

/**
 * The Engine running on `stateDirectory`, started in the background when
 * none is: the function the CLI and the MCP server call to reach an Engine.
 * The state directory is opened as the Engine's Storage opens it, so that
 * every spelling of one folder finds one Engine. When no Engine holds it,
 * one is started (`startEngine`); then the caller looks every 100 ms, each
 * look bounded by the time left but for the lock's check (`look`), and each
 * pause too (`pauseBefore`), until an Engine answers with its proof (`proven`),
 * for at most `wait`. An Engine it started that exits for finding another
 * holding the state directory, as when two callers start one at once, is
 * not waited for: if the state directory is then free, it starts another,
 * up to `maxStarts` in all. One that exits for any other reason, or cannot
 * be started, ends the wait, saying so: at once during a look, which its
 * exit ends, and once the pause ends during a pause, at most `lookEvery`
 * later; no look follows it, and a wait that ends at its deadline says why.
 * An Engine in server mode at no loopback URL ends the wait at once, named
 * as such, with nothing sent to it (`noLoopbackUrl`). Variables for an
 * Engine it starts that name one of `neverPassed`, or a name that is no
 * variable's, are refused at once (`VariableNotPassed`,
 * `VariableNameInvalid`), before the state directory is opened; variables
 * too long for a child's environment are refused where an Engine would be
 * started (`VariableTooLong`), so that one already running is still found.
 * One that exits at once is told by its exit code, with `xrio serve` to run
 * in a terminal to see why: a stated limit, since its output goes nowhere,
 * and its log reaches its log file only once it holds the state directory.
 *
 * A stated limit: an Engine's state can change during a look, so the
 * finder's answer is of an instant within the call, and its deadline is kept
 * to within one pause, `lookEvery`, and what the system's scheduler adds.
 */
export const findOrStart = Effect.fn("Finder.findOrStart")(function*(
  stateDirectory: string,
  options: FindOptions = {}
) {
  // Copied once, as the call begins: what is checked here and below is then what is launched, whatever the caller
  // does with its own object meanwhile.
  const variables: Readonly<Record<string, string>> = { ...options.variables }
  if (Object.keys(variables).some((name) => !isVariableName(name))) return yield* new VariableNameInvalid()
  const refused = Object.keys(variables).find((name) => neverPassed.has(name))
  if (refused !== undefined) return yield* new VariableNotPassed({ variable: refused })
  const wait = options.wait ?? defaultWait
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  // The wait covers the state directory's open too: one that has not been opened when it ends is told so.
  const opened = yield* Storage.openStateDirectory(stateDirectory).pipe(
    Effect.timeoutOrElse({
      duration: wait,
      orElse: () =>
        Effect.fail(
          new EngineNotFound({ stateDirectory, reason: "it could not be opened before the wait ended" })
        )
    })
  )
  const notFound = (reason: string) => new EngineNotFound({ stateDirectory: opened, reason })
  let started: StartedEngine | undefined
  let starts = 0
  // What the wait has learned from its looks (`learnedAfter`).
  let learned = nothingLearned
  while (true) {
    // How the Engine this client started stands, read once for this pass. One that has failed ends the wait
    // before another look, whether time is left or not: one that ended during a pause is told now, not after
    // a look that cannot change it. One that still ran when read has its end race the look, so that an end
    // that comes after this read, however soon, ends the look and is told at once.
    const before = started?.state()
    const failed = failure(before)
    if (failed !== undefined) return yield* notFound(failed)
    const left = deadline - (yield* SteadyClock.now)
    if (left <= 0) {
      const { keyProblem, told } = learned
      return yield* notFound(
        keyProblem !== undefined
          ? `the Engine that holds it was not found running in time, and ${fileProblem(keyProblem)}`
          : started !== undefined
          ? "no Engine was found running in time after one was started"
          : told?._tag === "None"
          ? "no Engine held it at the last look, and the wait ended before one could be started"
          : told === undefined || told._tag === "Unknown"
          ? "the wait ended before it could tell whether an Engine holds it"
          : "the Engine that holds it was not found running in time"
      )
    }
    // A lock file this user cannot read, as a start killed before it set the file's mode leaves one, is no
    // reason not to start an Engine: its start makes the file's mode right, or exits 13 if one holds it. Taken
    // for no Engine, it is waited out with the rest of the time, as one still starting is.
    const looked = look(
      opened,
      Duration.millis(left),
      started !== undefined && before?._tag === "Running" ? started.ended : undefined
    ).pipe(
      Effect.catchTag(
        "EngineRecordUnavailable",
        (error) =>
          error.unreadableLock === true
            ? Effect.succeed({ _tag: "None" } satisfies Look)
            : Effect.fail(error)
      )
    )
    const found = yield* looked
    if (found._tag === "Running") return found.engine
    if (found._tag === "NoLoopbackUrl") return yield* notFound(`an Engine holds it ${noLoopbackUrl(found.pid)}`)
    learned = learnedAfter(learned, found)
    // Read again: an Engine that failed during the look is told now, so that its exit is not taken for a free
    // folder, as `free` would take it, and another Engine started after it.
    const state = started?.state()
    const failedNow = failure(state)
    if (failedNow !== undefined) return yield* notFound(failedNow)
    // The look may have taken all the time left: then no Engine is started, and the wait ends now, not a
    // pause later.
    if ((yield* SteadyClock.now) >= deadline) continue
    const free = found._tag === "None" && (state === undefined || state._tag === "Exited")
    if (free && starts < maxStarts) {
      // A variable no environment can hold, refused where an Engine would be started, so that one already running
      // is still found.
      const tooLong = Object.entries(variables).find(([name, value]) =>
        Buffer.byteLength(`${name}=${value}`) + 1 > maxVariableBytes
      )
      if (tooLong !== undefined) return yield* new VariableTooLong({ variable: tooLong[0] })
      // `XRIO_PORT` is passed on, and an Engine started with one it cannot read exits at once: said here, of the
      // environment that Engine would be given, its caller's variables over this process's, rather than as that
      // Engine's exit code alone.
      const environment = engineEnvironment(opened, variables)
      if (!portReadable(environment["XRIO_PORT"])) {
        return yield* notFound(
          "no Engine was started: XRIO_PORT, which an Engine a client starts is given, is not a port from 0 to 65535"
        )
      }
      // Not started while Node logs its children's environments, which hold the caller's settings and secrets.
      if (logsChildProcesses()) {
        return yield* notFound(
          "no Engine was started: NODE_DEBUG turns on Node's log of child processes, which would write the Engine's "
            + "environment, its settings and secrets among them, to standard error"
        )
      }
      // Started with the environment the checks above read, so that what they found holds of what is launched.
      started = yield* startEngine(opened, environment, options)
      starts++
    }
    yield* pauseBefore(deadline)
  }
}) satisfies (
  stateDirectory: string,
  options?: FindOptions
) => Effect.Effect<
  FoundEngine,
  | EngineNotFound
  | EngineRecord.EngineRecordUnavailable
  | KeyFile.KeyFileUnavailable
  | Storage.StorageUnavailable
  | VariableNameInvalid
  | VariableNotPassed
  | VariableTooLong,
  FileSystem.FileSystem | Path.Path
>
