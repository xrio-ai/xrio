// SPDX-License-Identifier: AGPL-3.0-only
import { presentsPersonasOn } from "@xrio-ai/engine/Machine"
import { Storage } from "@xrio-ai/engine/Settings"
import { Duration, Effect, Option, Path, Schema } from "effect"
import { Command } from "effect/cli"
import { lstat } from "node:fs/promises"
import { engineChallengePath, EngineChallengeResponse, engineStopPath, EngineStopResponse } from "xrio-contract"
import { configFlag } from "./ConfigFile.ts"
import * as EngineAsked from "./EngineAsked.ts"
import * as Lines from "./EngineLines.ts"
import * as EngineProof from "./EngineProof.ts"
import { engineNotRunning, engineUnavailable, exitCodes, usageError } from "./ExitCode.ts"
import * as Finder from "./Finder.ts"
import * as LogFile from "./LogFile.ts"
import { sayMachineWarning } from "./MachineWarning.ts"
import { endWith, writeOutput, writeOwnOutput } from "./Output.ts"
import * as ProcessState from "./ProcessState.ts"
import { readSettings, settingsFlags, valuesOf } from "./Settings.ts"
import * as SteadyClock from "./SteadyClock.ts"

const engineFlags = { config: configFlag, settings: settingsFlags }

type EngineInput = Command.Command.Config.Infer<typeof engineFlags>

/** How long `xrio status` waits for an Engine that holds its state directory to answer. */
const statusWait = Duration.seconds(10)

/** How long `xrio stop` waits for the Engine's process to end once it has asked it to: it closes its browsers first. */
const stopWait = Duration.seconds(60)

/**
 * Why a look on the state directory, or a stop of the Engine on it, ends the
 * command that made it, in the words of its line, and the code it ends with:
 * so that `xrio status` and `xrio stop` end with it as they say
 * (`endingWith`), and `xrio update`, which stops the Engine before it
 * changes anything, says it in its own way.
 */
export class Ending extends Schema.TaggedError<Ending>()("Ending", { message: Schema.String, code: Schema.Int }) {}

const ending = (message: string, code: number) => Effect.fail(new Ending({ message, code }))

/** `effect`, ended as `xrio status` and `xrio stop` end, with an `Ending`'s line on standard error and its code. */
const endingWith = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, (error) => error instanceof Ending, (error) => endWith(error.message, error.code))

/**
 * The state directory the settings name, as they name it: `lookWithin`
 * resolves it, without creating or changing it. The default build is not
 * resolved, as `status` and `stop` start no browser, so one that is refused
 * stops no look for a running Engine.
 */
const stateDirectoryOf = Effect.fnUntraced(function*(input: EngineInput) {
  const { reads } = yield* readSettings(input.config, input.settings, { resolveDefault: false }).pipe(
    Effect.catch((problem) => endWith(problem.message, usageError))
  )
  return valuesOf(reads).stateDirectory
})

/**
 * What `xrio status` and `xrio stop` find of the state directory `given`,
 * within one wait of `wait` from the start: the folder resolved as the
 * system reads it (`Storage.findStateDirectory`), and what the looks find
 * there (`settled`), with the time left. A command that only looks neither
 * creates a state directory nor changes one. With no folder there, which no
 * Engine can hold, the command ends with `engineNotRunning`. A folder not
 * resolved within the wait gives `Unknown` for `given` itself, since no
 * look could tell whether an Engine holds it.
 */
export const lookWithin = Effect.fn("EngineCommands.lookWithin")(function*(given: string, wait: Duration.Duration) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  const resolved = yield* Storage.findStateDirectory(given).pipe(
    Effect.map((opened) => ({ _tag: "Resolved" as const, opened })),
    Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.succeed({ _tag: "Unresolved" as const }) }),
    Effect.catch((error) => ending(Lines.storageLine(error, "Find"), engineUnavailable))
  )
  if (resolved._tag === "Unresolved") return { opened: given, found: { _tag: "Unknown" } as const }
  if (resolved.opened === undefined) {
    return yield* ending(Lines.missingFolder(given), engineNotRunning)
  }
  const left = Math.max(deadline - (yield* SteadyClock.now), 1)
  return { opened: resolved.opened, found: yield* settled(resolved.opened, Duration.millis(left)) }
})

/**
 * The look a wait ends on, once it has made one, from what its looks
 * learned (`Finder.learnedAfter`): what they told, which every look sets,
 * so that `found`, its last, stands in only for the type; or, with the key
 * file's problem a look under the held lock found kept, an Engine still
 * starting with that problem, when the wait ends on a look that is not of
 * no Engine or of one running.
 */
const endingOf = ({ keyProblem, told }: Finder.Learned, found: Finder.Look): Finder.Look =>
  keyProblem !== undefined ? { _tag: "Starting", keyFile: keyProblem } : told ?? found

/**
 * What `Finder.look` finds on `stateDirectory`, waiting up to `wait` for an
 * Engine that holds it but was not found running yet, as one still
 * starting: each look bounded by the time left, but for the lock's check
 * (`Finder.look`), so that the wait ends when it says. A look that ends on
 * its bound before the lock's check, `Unknown`, comes only when the time
 * is out, so it ends the wait too, with what an earlier look learned, when
 * one did. When the wait ends with a key file's problem kept, it gives an
 * Engine still starting with that problem, in place of the `Starting` the
 * wait learned (`endingOf`).
 */
export const settled = Effect.fnUntraced(function*(stateDirectory: string, wait: Duration.Duration) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  let learned = Finder.nothingLearned
  while (true) {
    const left = Math.max(deadline - (yield* SteadyClock.now), 1)
    const found = yield* Finder.look(stateDirectory, Duration.millis(left)).pipe(
      Effect.catch((error) => ending(Lines.fileLine(error), engineUnavailable))
    )
    learned = Finder.learnedAfter(learned, found)
    if (found._tag !== "Starting" || (yield* SteadyClock.now) + Duration.toMillis(Finder.lookEvery) >= deadline) {
      return endingOf(learned, found)
    }
    yield* Finder.pauseBefore(deadline)
    // No look follows a pause that ended past the deadline.
    if ((yield* SteadyClock.now) >= deadline) return endingOf(learned, found)
  }
})

/**
 * Whether the process of `engine` has ended: no process has its id, or, on
 * Linux, this system reads a start or a boot its record gives and finds the
 * process with that id started at another time or the system booted again
 * (`ProcessState.sameProcess`), so that a process given its id once it ended
 * is not taken for it. Otherwise its id alone decides, a stated limit:
 * elsewhere than Linux, for a record that gives neither, and when this system
 * can read none of what the record gives, a process given its id within the
 * wait is not taken for the Engine ended; nor is one whose `/proc` entry
 * cannot be read, whose identity is then not known. On Linux, none of this is
 * read unless the record names the process-id namespace this process runs in,
 * and `/proc` numbers its entries as that namespace does
 * (`ProcessState.sameProcess`): for a record of another, whose ids name other
 * processes, or one that names none, as one written before records named it,
 * the process is never found ended: a stop answered in the stop's shape ends
 * with `engineUnavailable` once the wait is over, and a challenge not given or
 * a stop not confirmed end at once with `engineUnavailable`, each with its own
 * line.
 */
const hasEnded = Effect.fnUntraced(function*(engine: Finder.FoundEngine, from?: ProcessState.WatchedFrom) {
  const found = yield* ProcessState.sameProcess(engine.pid, engine, from)
  return found === "ended" || found === "other"
})

/**
 * What a wait of up to `wait` finds of the process of `engine`, checked at
 * once and after each pause (`Finder.pauseBefore`), as `hasEnded` reads it:
 * `ended`, when a check that ended by the deadline found it ended;
 * `endedLate`, when only a check that ended past the deadline found it ended,
 * as one after a pause that ended late or one that crossed the deadline, so
 * that it may have ended in time or not; and `notEnded`, when a check at or
 * past the deadline did not find it ended, so that its exit is not confirmed:
 * it still runs, or what this system reads cannot tell a process with its id
 * from the record's, as when its `/proc` entry cannot be read, or the record
 * lacks a start or a boot to compare. The time is read once after each check.
 * No signal is sent to it.
 */
export const endsWithin = Effect.fnUntraced(function*(engine: Finder.FoundEngine, wait: Duration.Duration) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  // Where this process watches from does not change during the wait, so it is read once.
  const from = yield* ProcessState.watchedFrom()
  while (true) {
    const isEnded = yield* hasEnded(engine, from)
    const now = yield* SteadyClock.now
    if (isEnded) return now > deadline ? ("endedLate" as const) : ("ended" as const)
    if (now >= deadline) return "notEnded" as const
    yield* Finder.pauseBefore(deadline)
  }
})

const decodeStop = Schema.decodeUnknownOption(Schema.fromJsonString(EngineStopResponse))

const decodeChallenge = Schema.decodeUnknownOption(Schema.fromJsonString(EngineChallengeResponse))

/**
 * Asks `engine`, proven to hold the key (`Finder.look`), to stop: it asks the
 * Engine for a challenge (`POST /v1/engine/challenge`), and sends
 * `POST /v1/engine/stop` with that challenge and the stop's digest of it, made
 * with the key for its process id and the instance its record gives
 * (`EngineProof.stopDigest`), and no key. It gives `noChallenge` when no
 * challenge came from the Engine's URL, with the status that came, if one did,
 * so that no stop was sent; `asked` once what answers there answered in the
 * stop's shape, which proves nothing of who answered; `refused` with a status
 * of 400 or above that came from the URL; and `unconfirmed` when no status
 * came, as for a connection that failed before anything was sent or an answer
 * not in time, or another status came, a `202` or a `200` that is not a stop's
 * answer, a body that did not come whole among them, with that status, so that
 * whether the stop reached the Engine and whether it is stopping are not
 * known. Whatever answers at its URL by then, as a process that took its port
 * once it ended, learns nothing of the key, and the digest stops no other
 * process.
 */
const askStop = Effect.fn("EngineCommands.askStop")(function*(engine: Finder.FoundEngine) {
  // A challenge the Engine gives, which it takes for one request to stop alone.
  const given = yield* Finder.ask(engine.url, engineChallengePath, { method: "POST" })
  const decoded = given?.status === 200 ? decodeChallenge(given.body) : Option.none()
  if (Option.isNone(decoded)) return { _tag: "noChallenge", status: given?.status } as const
  const { challenge } = decoded.value.data
  const digest = EngineProof.stopDigest(engine.key, challenge, engine.pid, engine.instance)
  const answer = yield* Finder.ask(engine.url, engineStopPath, { method: "POST", body: { challenge, digest } })
  if (answer === undefined) return { _tag: "unconfirmed", status: undefined } as const
  // A status of 400 or above is a refusal; any other but the Engine's own answer confirms nothing, a 202 among them.
  if (answer.status >= 400) return { _tag: "refused", status: answer.status } as const
  return answer.status === 200 && Option.isSome(decodeStop(answer.body))
    ? { _tag: "asked" } as const
    : { _tag: "unconfirmed", status: answer.status } as const
})

/**
 * Writes where an Engine started in the background on `stateDirectory`
 * writes its log (`LogFile`), on standard output, when a log file is there,
 * whether or not that Engine still runs: so that the log of one that hung or
 * ended can be found. A file that cannot be looked at is taken for none, and
 * so is anything there but a regular file, a link included, which the Engine
 * writes no log to.
 */
const writeLogFile = Effect.fn("EngineCommands.writeLogFile")(function*(stateDirectory: string) {
  const file = (yield* Path.Path).join(stateDirectory, LogFile.fileName)
  const found = yield* Effect.tryPromise(() => lstat(file)).pipe(Effect.option)
  if (Option.isSome(found) && found.value.isFile()) yield* writeOwnOutput(Lines.logFileLine(file))
})

/**
 * Says what Sessions of an Engine started with these settings on this
 * machine present, with the browser the settings name, or the build `xrio
 * browser install` or `update` made the default, where this machine is too
 * small for its Persona library's default (`sayMachineWarning`), on Linux,
 * the one system whose browser presents Personas: of such an Engine, and not
 * of one found running, which may have been started with another browser or
 * on fewer processors, and logged its own as its browsers started. Settings
 * that cannot be read, or that name no browser, say nothing here: the look
 * on the state directory says what is wrong with them, and the Engine as it
 * starts.
 */
const writeMachineWarning = Effect.fn("EngineCommands.writeMachineWarning")(function*(input: EngineInput) {
  if (!presentsPersonasOn(process.platform)) return
  // The settings' read is within the warning's wait too: it resolves the default build, reading its library.
  yield* sayMachineWarning(
    readSettings(input.config, input.settings).pipe(Effect.map(({ reads }) => reads.browser.value)),
    "For an Engine started with these settings: "
  )
})

/**
 * `xrio status`: whether an Engine runs on the state directory the settings
 * name. One that runs, and proves it holds the key and is its record's
 * process (`Finder.look`), to which no request of the look carries the key,
 * is named by the process it proved and its URL on standard output, and the
 * command exits 0. A second line says which browser it runs, what its
 * release check has found, and the build `autoUpdate` made the default,
 * while it is, where it gives one, and a third its last browser check, when
 * it ran and what it found, as it says of itself
 * (`GET /v1/engine`), asked with the key on a new connection after the proof, a
 * stated limit, or that it did not say, with no such answer in time, which
 * leaves the exit code 0; or, for an Engine older than its state
 * directory's database, which answers with `engine_outdated`, the error's
 * own words on standard error, saying what to do, and the command exits
 * with that error's code. With none, it says so and exits with
 * `engineNotRunning`. One that holds the state directory but is not found
 * running is waited for up to 10 s, as one still starting, and then ends
 * the command with `engineUnavailable`; so do a wait in which no look could
 * tell whether an Engine holds the state directory, a file of the Engine's
 * it cannot use, and, at once, an Engine in server mode on one address off
 * loopback, whose record names no loopback URL, which it sends nothing.
 * Whatever the look found or ended with, as a lock file it cannot read, it
 * then names the log file an Engine it starts in the background writes, when
 * there is one (`writeLogFile`), on standard output; and before that, whether
 * an Engine runs or not, what Sessions present with the browser the settings
 * run where this machine is too small for its Persona library's default
 * (`writeMachineWarning`). It writes nothing in the state directory.
 */
export const statusCommand = Command.make("status", engineFlags, (input) =>
  Effect.gen(function*() {
    // Each line cuts what it names by itself (`EngineLines`).
    const given = yield* stateDirectoryOf(input)
    return yield* lookWithin(given, statusWait).pipe(
      endingWith,
      Effect.flatMap(({ found, opened }) => told(opened, found)),
      Effect.ensuring(writeMachineWarning(input).pipe(Effect.ignore)),
      Effect.ensuring(writeLogFile(given).pipe(Effect.ignore))
    )
  })).pipe(Command.withDescription(
    "Say whether an Engine runs on the state directory, with its process and URL, its browser, its release check, its "
      + "last browser check, what it found for its browsers to load as it started and did not load, and why, what "
      + "Sessions present where this machine is too small for the default, and where an Engine started in the "
      + "background writes its log"
  ))

/** What `xrio status` says of `found`, the look on the state directory `opened`. */
const told = Effect.fn("EngineCommands.told")(function*(opened: string, found: Finder.Look) {
  if (found._tag === "Running") {
    yield* writeOwnOutput(Lines.runningLine(opened, found.engine))
    // What the Engine says of itself, asked with the key the look found, in one call.
    const asked = yield* EngineAsked.ask(found.engine)
    if (asked._tag === "Outdated") return yield* endWith(asked.error.message, exitCodes.engine_outdated)
    if (asked._tag !== "Read") return yield* writeOwnOutput(Lines.notDescribed())
    yield* writeOwnOutput(Lines.describedLine(asked.description))
    yield* writeOwnOutput(Lines.browserCheckLine(asked.description))
    // As given, escaped and not cleaned again: the Engine cut each path in them as it made them, and a second
    // cleaning, after the line's prefix, reads a path's `?` or `#` as a URL's and cuts the reason.
    return yield* Effect.forEach(Lines.startWarningLines(asked.description), writeOutput, { discard: true })
  }
  if (found._tag === "None") return yield* endWith(Lines.noEngine(opened), engineNotRunning)
  if (found._tag === "Unknown") return yield* endWith(Lines.notTold(opened, statusWait), engineUnavailable)
  if (found._tag === "NoLoopbackUrl") {
    return yield* endWith(Lines.atNoLoopbackUrl(opened, found.pid), engineUnavailable)
  }
  if (found._tag === "Starting" && found.keyFile !== undefined) {
    return yield* endWith(Lines.fileLine(found.keyFile), engineUnavailable)
  }
  return yield* endWith(Lines.notFoundWithin(opened, statusWait), engineUnavailable)
})

/**
 * What `stopOn` did of the Engine on a state directory, with the line that
 * says it: `Stopped`, once it saw the stop answered and the process end; or
 * `NoneRunning`, where no Engine holds the state directory, or there is no
 * such folder, or its process ended before it was asked to stop or once its
 * stop could not be confirmed.
 */
export type Stopped =
  | { readonly _tag: "Stopped"; readonly line: string }
  | { readonly _tag: "NoneRunning"; readonly line: string }

/**
 * Stops the Engine on the state directory `given`, as `xrio stop` says,
 * and gives what it did (`Stopped`); every other end of it, an Engine it
 * could not stop or not tell of, fails with the line and code `xrio stop`
 * ends with (`Ending`).
 */
export const stopOn = Effect.fn("EngineCommands.stopOn")(function*(given: string) {
  const { opened, found } = yield* lookWithin(given, statusWait).pipe(
    Effect.catchTag("Ending", (error) =>
      // No folder there is no Engine running, as for `xrio status`.
      error.code === engineNotRunning
        ? Effect.succeed({ opened: given, found: { _tag: "Missing", line: error.message } as const })
        : Effect.fail(error))
  )
  if (found._tag === "Missing") return { _tag: "NoneRunning", line: found.line } satisfies Stopped
  if (found._tag === "None") return { _tag: "NoneRunning", line: Lines.noEngine(opened) } satisfies Stopped
  if (found._tag === "Unknown") {
    return yield* ending(Lines.notTold(opened, statusWait, { stop: true }), engineUnavailable)
  }
  if (found._tag === "NoLoopbackUrl") {
    return yield* ending(Lines.atNoLoopbackUrl(opened, found.pid, { stop: true }), engineUnavailable)
  }
  if (found._tag === "Starting" && found.keyFile !== undefined) {
    return yield* ending(Lines.fileLine(found.keyFile), engineUnavailable)
  }
  if (found._tag === "Starting") {
    return yield* ending(Lines.notFoundWithin(opened, statusWait, { stop: true }), engineUnavailable)
  }
  return yield* stopFound(opened, found.engine)
})

/**
 * Stops `engine`, the Engine a look found on the state directory `opened`,
 * as `stopOn` does once it has found it, and gives what it did (`Stopped`):
 * the stop is made for that Engine's process and instance (`askStop`), so
 * that another found in its place since, which proves another instance, is
 * not stopped.
 */
export const stopFound = Effect.fn("EngineCommands.stopFound")(function*(opened: string, engine: Finder.FoundEngine) {
  const { pid } = engine
  const asked = yield* askStop(engine)
  // Given no challenge, the Engine was not asked to stop: one whose process has ended since the look is none.
  if (asked._tag === "noChallenge") {
    return (yield* hasEnded(engine))
      ? { _tag: "NoneRunning", line: Lines.goneBeforeAsked(opened, pid) } satisfies Stopped
      : yield* ending(Lines.noChallenge(opened, pid, asked.status), engineUnavailable)
  }
  if (asked._tag === "refused") return yield* ending(Lines.stopRefused(opened, pid, asked.status), engineUnavailable)
  // Unconfirmed, whether it is stopping is not known: whether its process has ended since says what can be said,
  // and one that has leaves no Engine running.
  if (asked._tag === "unconfirmed") {
    const ended = yield* hasEnded(engine)
    const line = Lines.stopUnconfirmed(opened, pid, asked.status, ended)
    return ended ? { _tag: "NoneRunning", line } satisfies Stopped : yield* ending(line, engineUnavailable)
  }
  const ended = yield* endsWithin(engine, stopWait)
  if (ended === "endedLate") return yield* ending(Lines.endedLate(opened, pid, stopWait), engineUnavailable)
  if (ended === "notEnded") return yield* ending(Lines.notSeenToEnd(opened, pid, stopWait), engineUnavailable)
  return { _tag: "Stopped", line: Lines.stoppedLine(opened, pid) } satisfies Stopped
})

/**
 * `xrio stop`: asks the Engine on the state directory the settings name to
 * stop, by a request it answers itself (`POST /v1/engine/stop`), as Ctrl-C to
 * `xrio serve` stops it, once what listens at the URL its record gives has
 * proven it holds the key and is the record's process (`Finder.look`), and
 * signals no process. No request of it carries the key: the stop carries a
 * digest made with it for the Engine's process (`askStop`). Once an answer in
 * the stop's shape comes from the record's URL, which proves nothing of who
 * gave it, it waits up to 60 s for the record's process to end, which the
 * Engine's does once it has stopped taking requests, handed back the pages of
 * jobs it was fetching, closed its browsers, let its state directory go and
 * ended its telemetry; and exits 0 once it has, with a line on standard output
 * that says what it saw, the request answered and the process ended, not that
 * the request ended it. Every status it names came from the record's URL,
 * which need not be the Engine's. With no Engine, or one whose process has
 * ended once no challenge came from its URL or the stop could not be
 * confirmed, it exits with `engineNotRunning`. It exits with
 * `engineUnavailable` with one not found running, or when whether one holds
 * the state directory could not be told, within 10 s; a file of the Engine's
 * it cannot use; a stop refused, whether the process runs or not; a challenge
 * not given, or a stop not confirmed, while the process is not found ended, as
 * one that still runs or one whose `/proc` entry could not be read; or one not
 * found ended within the wait; and so, at once and asking nothing, with one in
 * server mode on one address off loopback, whose record names no loopback URL.
 */
export const stopCommand = Command.make("stop", engineFlags, (input) =>
  Effect.gen(function*() {
    // Each line cuts what it names by itself (`EngineLines`).
    const stopped = yield* stopOn(yield* stateDirectoryOf(input)).pipe(endingWith)
    return stopped._tag === "Stopped"
      ? yield* writeOwnOutput(stopped.line)
      : yield* endWith(stopped.line, engineNotRunning)
  })).pipe(Command.withDescription("Stop the Engine on the state directory, once it has closed its browsers"))
