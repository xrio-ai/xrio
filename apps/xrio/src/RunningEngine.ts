// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer, LogLevel, Option, type Redacted } from "effect"
import { timingSafeEqual } from "node:crypto"
import * as http from "node:http"
import * as https from "node:https"
import { type EngineOutdated, type EngineSettings, engineSettingsForm, type SettingValue } from "xrio-contract"
import { XrioClient } from "xrio-sdk/effect"
import * as EngineAsked from "./EngineAsked.ts"
import * as EngineCommands from "./EngineCommands.ts"
import {
  EngineConnection,
  EngineNotReached,
  EngineOfAnotherRelease,
  SettingsDiffer,
  SettingsRefused
} from "./EngineConnection.ts"
import * as EngineLines from "./EngineLines.ts"
import * as Finder from "./Finder.ts"
import * as LogFile from "./LogFile.ts"
import { valueCut, warn } from "./Output.ts"
import * as ProcessState from "./ProcessState.ts"
import { comparable, engineOptionsFor, engineVariables, nameTheBrowser, type Reads, valuesOf } from "./Settings.ts"
import { settingValue } from "./SettingsDigest.ts"
import { version } from "./Version.ts"

/** Whether two digests, as `GET /v1/engine` gives them, are one, compared in constant time. */
const sameDigest = (ours: string, theirs: string): boolean => {
  const left = Buffer.from(ours)
  const right = Buffer.from(theirs)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Whether two settings' values, as `Settings.comparable` gives them, are one: a digest by its own, in constant time. */
const sameValue = (ours: SettingValue | undefined, theirs: SettingValue | undefined): boolean => {
  if (typeof ours === "object" && ours !== null && typeof theirs === "object" && theirs !== null) {
    return sameDigest(ours.digest, theirs.digest)
  }
  return ours === theirs
}

/**
 * The keys of the settings that differ between the command's, `ours`, and
 * the running Engine's, `theirs`: the command's in their order, then any the
 * Engine gives that the command has not. Every setting of the form is
 * compared, so that a value of the Engine's that is unset in the command's,
 * or set in its alone, is named too.
 */
export const differingSettings = (ours: EngineSettings, theirs: EngineSettings): ReadonlyArray<string> => {
  const names = [...Object.keys(ours.values), ...Object.keys(theirs.values).filter((name) => !(name in ours.values))]
  return names.filter((name) => !sameValue(ours.values[name], theirs.values[name]))
}

/**
 * What a command does with the running Engine, given what it said of itself
 * (`EngineAsked.ask`), by the release of `xrio` it runs (`releaseVerdict`):
 * goes on to use it (`Use`); ends, as it did not answer (`Unanswered`);
 * stops it and starts one of its own release in its place (`Restart`); or
 * refuses it, saying why it was not stopped (`Refuse`).
 */
export type ReleaseVerdict =
  | { readonly _tag: "Use" }
  | { readonly _tag: "Unanswered" }
  | { readonly _tag: "Restart"; readonly theirs: string; readonly logLevel: LogLevel.LogLevel | undefined }
  | { readonly _tag: "Refuse"; readonly theirs?: string; readonly why: string; readonly newer?: true }

/** A release's numbers, as its version starts, `major.minor.patch`; none for a version that does not start so. */
const releaseNumbers = (release: string): ReadonlyArray<number> | undefined => {
  const numbers = /^(\d+)\.(\d+)\.(\d+)/u.exec(release)
  return numbers === null ? undefined : numbers.slice(1).map(Number)
}

/** Whether `theirs` is a later release than `ours`, by their numbers (`releaseNumbers`); not where either has none. */
export const isLaterRelease = (theirs: string, ours: string): boolean => {
  const [their, our] = [releaseNumbers(theirs), releaseNumbers(ours)]
  if (their === undefined || our === undefined) return false
  const differs = their.findIndex((number, index) => number !== our[index])
  return differs !== -1 && (their[differs] ?? 0) > (our[differs] ?? 0)
}

/**
 * What a command of the release `ours` does with the Engine that said
 * `asked` of itself, where its own settings, as `GET /v1/engine` gives an
 * Engine's, are `settings`, none where it cannot make them. An Engine of the
 * same release is used, and so is one older than its state directory's
 * database, which the checks after this one end the command for. One that
 * did not answer ends the command, and one of another release, one that
 * says none, as one older than the field, or one whose answer this `xrio`
 * cannot read, is never used: a request may give a field it does not know,
 * which it would refuse. It is stopped and started again on this release
 * only where it is of an earlier release (`isLaterRelease`), so that a
 * command left running across an upgrade, as an MCP client's `xrio mcp`,
 * which would start the release now installed in its place and then refuse
 * that one too, never stops the newer one, and the Engine only moves on to
 * later releases; only where it says a client started it, so never one
 * `xrio serve` run by a person or a service started; and only where it runs
 * with this command's
 * settings, each it gives that this command has, so that the Engine started
 * in its place keeps them: one of the newer release may have settings the
 * older one has not, and the reverse. The level of its log goes with the
 * verdict, for the one started in its place; one this `xrio` does not know
 * is refused, since that one could not keep it. Any other is refused, saying
 * why.
 */
export const releaseVerdict = (
  asked: EngineAsked.Asked,
  ours: string,
  settings: Option.Option<EngineSettings>
): ReleaseVerdict => {
  if (asked._tag === "Outdated") return { _tag: "Use" }
  if (asked._tag === "NoAnswer") return { _tag: "Unanswered" }
  if (asked._tag === "Unreadable") {
    return { _tag: "Refuse", why: "its answer, when asked what it is, is not one this xrio reads" }
  }
  const { version: theirs, startedByClient, logLevel: logged, settings: running } = asked.description
  if (theirs === ours) return { _tag: "Use" }
  const named = theirs === undefined ? {} : { theirs }
  if (theirs === undefined || startedByClient === undefined) {
    return { _tag: "Refuse", ...named, why: "it does not say whether a client started it" }
  }
  if (isLaterRelease(theirs, ours)) {
    return { _tag: "Refuse", ...named, why: "it is of a later release than this command", newer: true }
  }
  if (!startedByClient) return { _tag: "Refuse", ...named, why: "xrio serve started it, not a client" }
  if (Option.isNone(settings)) {
    return { _tag: "Refuse", ...named, why: "this command's settings could not be made to compare with its" }
  }
  if (running === undefined) {
    return {
      _tag: "Refuse",
      ...named,
      why: "it does not say the settings it runs with, which its successor would need"
    }
  }
  const differing = Object.keys(running.values).filter((name) =>
    name in settings.value.values && !sameValue(settings.value.values[name], running.values[name])
  )
  if (differing.length > 0) {
    return { _tag: "Refuse", ...named, why: `it runs with other settings than this command's: ${differing.join(", ")}` }
  }
  const logLevel = LogLevel.values.find((level) => LogFile.levelWord(level) === logged)
  return logged !== undefined && logLevel === undefined
    ? { _tag: "Refuse", ...named, why: `it logs at ${logged}, a level this xrio does not know` }
    : { _tag: "Restart", theirs, logLevel }
}

/**
 * The variables an Engine started in place of the one at `url` is given
 * beside the command's, where `given` is the `XRIO_PORT` the command gives
 * an Engine it starts, if any: with none, or `0`, which asks for any, the
 * port the running one listens on, so that a client that reaches it there
 * still does, HTTP's 80 where its URL names none; with the same port, none
 * of its own; with another port, none at all, since the one started would
 * not listen where the running one does, and why (`Differs`).
 */
export const portInPlaceOf = (
  url: string,
  given: string | undefined
): { readonly _tag: "Variables"; readonly variables: Readonly<Record<string, string>> } | {
  readonly _tag: "Differs"
  readonly why: string
} => {
  // A URL parser leaves out a scheme's default port, which is the one an Engine's `http:` URL with none listens on.
  const running = new URL(url).port || "80"
  if (given === undefined || given === "" || Number(given) === 0) {
    return { _tag: "Variables", variables: { XRIO_PORT: running } }
  }
  return Number(given) === Number(running)
    ? { _tag: "Variables", variables: {} }
    : { _tag: "Differs", why: `it listens on port ${running}, and this command gives XRIO_PORT ${given}` }
}

/** Why the Engine `found` is not reached: it did not answer when asked what it is (`findOfThisRelease`). */
const unanswered = (found: Finder.FoundEngine) =>
  new EngineNotReached({
    reason: `The Engine at ${valueCut(found.url)} did not answer when asked which release of xrio it runs`
  })

/** What an Engine started in the place of another keeps of it: its port, as a variable, and its log's level. */
export interface InPlace {
  readonly variables: Readonly<Record<string, string>>
  readonly logLevel?: LogLevel.LogLevel
}

/** What `findOfThisRelease` needs of its caller. */
export interface ReleaseCheck<E, R, Said> {
  /**
   * Finds the Engine on the state directory, or starts one, as
   * `Finder.findOrStart` does, giving one it starts the variables of
   * `inPlace` beside the command's, and its log level, where it gives one,
   * over the command's: what one started in the place of another keeps of it.
   */
  readonly find: (inPlace: InPlace) => Effect.Effect<Finder.FoundEngine, E, R>
  /** The state directory, as the command's settings name it. */
  readonly stateDirectory: string
  /** The `XRIO_PORT` an Engine the command starts is given, none where none (`Finder.givenPort`). */
  readonly port: string | undefined
  /** The command's settings, as `GET /v1/engine` gives an Engine's, made with `key`; none where it cannot make them. */
  readonly settings: (key: Redacted.Redacted) => Option.Option<EngineSettings>
  /** Writes `line` to standard error, whatever the log level. */
  readonly say: (line: string) => Effect.Effect<void, never, Said>
}

/**
 * The Engine on the state directory that `check.find` finds or starts, with
 * what it said of itself, once it is of this `xrio`'s own release
 * (`releaseVerdict`). One of another release that a client started, with
 * this command's settings, is stopped, as `xrio stop` stops that one
 * Engine, by its process and its instance (`EngineCommands.stopFound`), so
 * that one found in its place since is not; the line that says so goes to
 * standard error (`check.say`) at once, so that what follows, a start that
 * fails among it, is read with it; then `find` is run again, which starts
 * one of this release on the port the stopped one listened on, unless the
 * command gives one (`portInPlaceOf`), and at the level it logged at. Any other of another release ends
 * the command (`EngineOfAnotherRelease`), and so does one that cannot be
 * stopped, or one found in its place that is not of this release either;
 * one that did not answer, within `EngineAsked.describeTimeout`, is not
 * reached (`EngineNotReached`). Each Engine is asked what it is once
 * (`EngineAsked.ask`), and what it said is given back, for the checks that
 * follow.
 */
export const findOfThisRelease = Effect.fn("RunningEngine.findOfThisRelease")(function*<E, R, Said>(
  check: ReleaseCheck<E, R, Said>
) {
  const { stateDirectory } = check
  const refused = (theirs: string | undefined, why: string, newer?: true) =>
    new EngineOfAnotherRelease({
      stateDirectory,
      ...(theirs === undefined ? {} : { theirs }),
      ours: version,
      why,
      ...(newer === undefined ? {} : { newer })
    })
  const found = yield* check.find({ variables: {} })
  const asked = yield* EngineAsked.ask(found)
  const verdict = releaseVerdict(asked, version, check.settings(found.key))
  if (verdict._tag === "Use") return { found, asked }
  if (verdict._tag === "Unanswered") return yield* unanswered(found)
  if (verdict._tag === "Refuse") return yield* refused(verdict.theirs, verdict.why, verdict.newer)
  const port = portInPlaceOf(found.url, check.port)
  if (port._tag === "Differs") return yield* refused(verdict.theirs, port.why)
  yield* EngineCommands.stopFound(stateDirectory, found).pipe(
    Effect.catchTag("Ending", (ending) => refused(verdict.theirs, `it could not be stopped: ${ending.message}`))
  )
  yield* check.say(EngineLines.restartedLine(stateDirectory, verdict.theirs, found.pid, version))
  const started = yield* check.find({
    variables: port.variables,
    ...(verdict.logLevel === undefined ? {} : { logLevel: verdict.logLevel })
  })
  const askedAgain = yield* EngineAsked.ask(started)
  // An Engine of another release again, as one another client of that release started in the instant between, is
  // refused: stopping Engines in turn with another client is no way to end.
  const again = releaseVerdict(askedAgain, version, check.settings(started.key))
  if (again._tag === "Unanswered") return yield* unanswered(started)
  if (again._tag !== "Use") {
    return yield* refused(
      again.theirs,
      "the Engine found in its place once it was stopped is of another release too"
    )
  }
  return { found: started, asked: askedAgain }
})

/**
 * The client's transport to the found Engine: Node's own HTTP client, with
 * agents of its own, as `EngineAsked` and the finder ask the Engine, so that
 * no proxy the environment names carries the key file's key off the machine,
 * as the runtime's `fetch` would where `NODE_USE_ENV_PROXY` is set. It follows
 * no redirect, which the client refuses anyway. Its agents are made here,
 * outside any scope, so that they last as long as the command that uses the
 * client, whose process ends them. A stated limit: under `NODE_DEBUG`, Node
 * writes each request's options to standard error, its path among them, so a
 * job's id and a cursor the command line gave; the key, set on the request's
 * headers, which Effect redacts as Node writes them, is not among what it
 * writes.
 */
const direct = NodeHttpClient.layerNodeHttpNoAgent.pipe(
  Layer.provide(
    Layer.sync(NodeHttpClient.HttpAgent)(() => ({ http: new http.Agent(), https: new https.Agent() }))
  )
)

/**
 * Why the finder found no Engine, `line`, and, where the Engine it started,
 * process `pid`, has not `ended`, that it still runs: named, so that it can
 * be found, and with what `xrio stop` can do once it answers, which it cannot
 * before. One that has ended is not named, since nothing is left to stop.
 */
export const notFoundReason = (line: string, pid: number | undefined, ended: boolean): string =>
  pid === undefined || ended
    ? line
    : `${line}. The Engine it started, process ${pid}, still runs: once it answers, xrio stop with this command's settings stops it`

/**
 * What a command does with what the running Engine at `url` said of itself
 * (`asked`), given its own settings, `ours`: goes on where the settings it
 * gives are the command's; ends where it did not answer (`EngineNotReached`),
 * as an Engine that cannot be reached; ends with its `engine_outdated`,
 * where it is older than its state directory's database, which tells the
 * user what to do; and ends where its answer gives no settings this `xrio`
 * reads, saying why, or settings that differ, naming each (`SettingsDiffer`).
 */
export const settingsVerdict = (
  asked: EngineAsked.Asked,
  ours: EngineSettings,
  url: string
): Effect.Effect<void, EngineNotReached | EngineOutdated | SettingsDiffer> => {
  if (asked._tag === "Outdated") return Effect.fail(asked.error)
  if (asked._tag === "NoAnswer") {
    return Effect.fail(
      new EngineNotReached({
        reason: `The Engine at ${valueCut(url)} did not answer when asked the settings it runs with`
      })
    )
  }
  if (asked._tag === "Unreadable") {
    return Effect.fail(
      new SettingsDiffer({ settings: [], unread: "its answer, when asked them, is not one this xrio reads" })
    )
  }
  // Settings in a form this `xrio` does not read, as a newer Engine's, are no description it reads (`Unreadable`).
  const theirs = asked.description.settings
  if (theirs === undefined) {
    return Effect.fail(new SettingsDiffer({ settings: [], unread: "its answer, when asked them, gives none" }))
  }
  const differing = differingSettings(ours, theirs)
  return differing.length > 0 ? Effect.fail(new SettingsDiffer({ settings: differing })) : Effect.void
}

/**
 * Whether `xrio mcp` may use the Engine `found`: not one older than its
 * state directory's database, nor one that signs a Crawl's webhook with
 * another secret than the one `reads` set. `xrio mcp` uses an Engine it
 * finds with that Engine's own settings but for this one: the MCP server's
 * crawl tool runs in the Engine and signs with the Engine's secret, so an
 * agent's Crawls would otherwise be signed with a secret its receiver, given
 * this one, refuses, each delivery given up unseen. With no secret set, the
 * Engine's own is used, as its other settings are. With one, the Engine is
 * asked the settings it runs with (`EngineAsked.ask`) and its
 * `webhookSecret` compared by its digest, as `settingsVerdict` compares each
 * setting, neither side giving the secret; one that differs, or an answer
 * that gives none this `xrio` reads, which names `webhookSecret` and why,
 * ends the connection (`SettingsDiffer`), never with a value, and one that
 * did not answer is not reached (`EngineNotReached`). Whatever the secret,
 * it asks first, and an Engine older than its state directory's database,
 * which answers with `engine_outdated`, ends the connection with that error,
 * so that `xrio mcp` says why as it starts, its default settings among those
 * it starts with; with no secret set, any other answer, none among them,
 * lets it go on.
 */
export const foundEngineVerdict = Effect.fn("RunningEngine.foundEngineVerdict")(
  function*(found: Finder.FoundEngine, reads: Pick<Reads, "webhookSecret">) {
    const asked = yield* EngineAsked.ask(found)
    if (asked._tag === "Outdated") return yield* asked.error
    const ours = reads.webhookSecret.value
    if (Option.isNone(ours)) return yield* Effect.void
    const name = "webhookSecret"
    // This setting alone, on each side: an Engine `xrio mcp` finds runs with its own others.
    const alone = (value: SettingValue | undefined): EngineSettings => ({
      form: engineSettingsForm,
      values: { [name]: value ?? null }
    })
    const theirs = asked._tag === "Read" && asked.description.settings?.form === engineSettingsForm
      ? { ...asked, description: { ...asked.description, settings: alone(asked.description.settings.values[name]) } }
      : asked
    return yield* settingsVerdict(theirs, alone(settingValue(found.key, name, ours)), found.url).pipe(
      // An answer that gives no settings this `xrio` reads names the one setting this check was to compare.
      Effect.mapError((problem) =>
        problem._tag === "SettingsDiffer" && problem.unread !== undefined
          ? new SettingsDiffer({ settings: [name], unread: problem.unread })
          : problem
      )
    )
  }
)

/**
 * A client of the Engine on the state directory `reads` name, which finds
 * that Engine or starts one (`Finder.findOrStart`), given the command's
 * settings as variables, `config` among them, so that one it starts runs
 * with them. A setting no Engine can run with is refused before anything
 * starts (`SettingsRefused`): none named and none installed, as `xrio serve`
 * refuses it. A browser named by a path that is not there is `xrio serve`'s
 * to find as it launches it, and an Engine started so exits before it is
 * found, which the finder says. An Engine already running is
 * used only with the command's settings: each of them is compared with the
 * settings it says it runs with (`EngineAsked.ask`, within its 2 s, a newer
 * Engine's release check read openly), a value of text by its digest keyed
 * with the key file's key, in constant time, so that neither side gives a
 * path, a URL or a secret (`settingsVerdict`). One that did not answer is
 * not reached; any setting that differs, or an answer that gives none this
 * `xrio` reads, ends the command (`SettingsDiffer`). Before that, an Engine
 * of another release of `xrio` is stopped and started again on this one, or
 * refused, as `findOfThisRelease` says. Every request that
 * carries the key goes to the found Engine's loopback URL directly
 * (`direct`). Each Engine the finder starts is named in a debug line as it
 * starts, and, where the finder found none running, in the reason while it
 * still runs (`notFoundReason`).
 */
const connectWith = Effect.fn("RunningEngine.connect")(function*(reads: Reads, config: Option.Option<string>) {
  const settings = valuesOf(reads)
  // The Engine's options as `xrio serve` makes them, for the browser it runs: made before anything starts, so that
  // a browser named alone that no folder of `PATH` holds, or none at all, is refused here and starts nothing, as
  // `xrio serve` would refuse it.
  if (Option.isNone(settings.browser)) return yield* new SettingsRefused({ reason: nameTheBrowser })
  const options = yield* engineOptionsFor(settings, settings.browser.value).pipe(
    Effect.mapError((unusable) => new SettingsRefused({ reason: unusable.message }))
  )
  const started: Array<number> = []
  // Each Engine it starts is named in a debug log line as it is started, so that one that never comes to answer can
  // be found by its process; at the default level nothing is written, so that a command's output is as it was.
  const runInBackground = Effect.runForkWith(yield* Effect.context())
  const variables = engineVariables(config, reads)
  const find = (inPlace: InPlace) =>
    Finder.findOrStart(settings.stateDirectory, {
      variables: { ...variables, ...inPlace.variables },
      ...(inPlace.logLevel === undefined ? {} : { logLevel: inPlace.logLevel }),
      onStart: (pid) => {
        started.push(pid)
        void runInBackground(Effect.logDebug(EngineLines.startedInBackground(settings.stateDirectory, pid)))
      }
    }).pipe(
      Effect.catch((problem) =>
        Effect.gen(function*() {
          const line = EngineLines.notFoundLine(problem)
          const pid = started.at(-1)
          // Named only while it still runs: one the finder saw exit is gone, and `xrio stop` would find nothing.
          const ended = pid === undefined ? true : yield* ProcessState.hasEnded(pid)
          return yield* new EngineNotReached({ reason: notFoundReason(line, pid, ended) })
        })
      )
    )
  const { found, asked } = yield* findOfThisRelease({
    find,
    stateDirectory: settings.stateDirectory,
    port: Finder.givenPort(variables),
    settings: (key) => Option.some(comparable(reads, key, Option.some(options))),
    // xrio's own line, whatever the log level, as the command's other lines of its own.
    say: (line) => Effect.ignore(warn(line))
  })
  yield* settingsVerdict(asked, comparable(reads, found.key, Option.some(options)), found.url)
  const client = yield* XrioClient.make({ url: found.url, key: found.key }).pipe(
    Effect.provide(direct),
    Effect.mapError((error) => new EngineNotReached({ reason: error.message }))
  )
  // The verdict let only an Engine whose description was read through.
  const agentMaxAgeMs = asked._tag === "Read" ? asked.description.agentMaxAgeMs : undefined
  return { client, agentMaxAgeMs }
})

/** `connectWith`, on Node's file system, which the finder and the browser's look read. */
const connect = (reads: Reads, config: Option.Option<string>) =>
  connectWith(reads, config).pipe(Effect.provide(NodeServices.layer))

/** The connection a command of the CLI reaches the Engine through: the running Engine, found or started. */
export const connection = EngineConnection.of({ connect })
