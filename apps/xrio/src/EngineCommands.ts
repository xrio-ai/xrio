// SPDX-License-Identifier: AGPL-3.0-only
import { Storage } from "@xrio/engine"
import { Duration, Effect, Option, Schema } from "effect"
import { Command } from "effect/cli"
import { randomUUID } from "node:crypto"
import { configFlag } from "./ConfigFile.ts"
import * as EngineAsked from "./EngineAsked.ts"
import * as Lines from "./EngineLines.ts"
import { engineNotRunning, engineUnavailable, usageError } from "./ExitCode.ts"
import * as Finder from "./Finder.ts"
import type { KeyFileUnavailable } from "./KeyFile.ts"
import { failToStart, writeOwnOutput } from "./Output.ts"
import { hasCode } from "./PrivateFile.ts"
import * as ProcessState from "./ProcessState.ts"
import { readSettings, settingsFlags, valuesOf } from "./Settings.ts"
import * as SteadyClock from "./SteadyClock.ts"

const engineFlags = { config: configFlag, settings: settingsFlags }

type EngineInput = Command.Command.Config.Infer<typeof engineFlags>

/** How long `xrio status` waits for an Engine that holds its state directory to answer. */
const statusWait = Duration.seconds(10)

/** How long `xrio stop` waits for the Engine's process to end once it has asked it to: it closes its browsers first. */
const stopWait = Duration.seconds(60)

/** Ends the command with `message` on standard error and `code`. */
const end = (message: string, code: number) => failToStart(message, randomUUID(), false, code)

/**
 * The state directory the settings name, as they name it: `lookWithin`
 * resolves it, without creating or changing it.
 */
const stateDirectoryOf = Effect.fnUntraced(function*(input: EngineInput) {
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => end(problem.message, usageError))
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
    Effect.catch((error) => end(Lines.unusableFolder(error.path, error.reason), engineUnavailable))
  )
  if (resolved._tag === "Unresolved") return { opened: given, found: { _tag: "Unknown" } as const }
  if (resolved.opened === undefined) {
    return yield* end(Lines.missingFolder(given), engineNotRunning)
  }
  const left = Math.max(deadline - (yield* SteadyClock.now), 1)
  return { opened: resolved.opened, found: yield* settled(resolved.opened, Duration.millis(left)) }
})

/**
 * What `Finder.look` finds on `stateDirectory`, waiting up to `wait` for an
 * Engine that holds it but was not found running yet, as one still
 * starting: each look bounded by the time left, but for the lock's check
 * (`Finder.look`), so that the wait ends when it says. A look that ends on
 * its bound before the lock's check, `Unknown`, comes only when the time
 * is out, so it ends the wait too, with what an earlier look learned, when
 * one did (`Finder.toldAfter`). When the wait ends with a key file's problem
 * kept (`Finder.keyProblemAfter`), it gives an Engine still starting with
 * that problem, in place of the `Starting` the wait learned.
 */
export const settled = Effect.fnUntraced(function*(stateDirectory: string, wait: Duration.Duration) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  let keyProblem: KeyFileUnavailable | undefined = undefined
  let told: Finder.Look | undefined = undefined
  // The look the wait ends on, with the key file's problem a look under the held lock found, as
  // `Finder.keyProblemAfter` keeps it, when the wait ends on a look that is not of no Engine or of one running.
  const ending = (found: Finder.Look): Finder.Look =>
    keyProblem !== undefined ? { _tag: "Starting", keyFile: keyProblem } : found
  while (true) {
    const left = Math.max(deadline - (yield* SteadyClock.now), 1)
    const found = yield* Finder.look(stateDirectory, Duration.millis(left)).pipe(
      Effect.catch((error) => end(Lines.fileLine(error), engineUnavailable))
    )
    keyProblem = Finder.keyProblemAfter(keyProblem, found)
    told = Finder.toldAfter(told, found)
    if (found._tag !== "Starting" || (yield* SteadyClock.now) + Duration.toMillis(Finder.lookEvery) >= deadline) {
      return ending(told)
    }
    yield* Finder.pauseBefore(deadline)
    // No look follows a pause that ended past the deadline.
    if ((yield* SteadyClock.now) >= deadline) return ending(told)
  }
})

/**
 * What a wait of up to `wait` finds of the process `pid`, checked at once
 * and after each pause (`Finder.pauseBefore`): `ended`, when a check that
 * ended by the deadline found it ended; `endedLate`, when only a check that
 * ended past the deadline found it ended, as one after a pause that ended
 * late or one that crossed the deadline, so that it may have ended in time
 * or not; and `running`, when a check at or past the deadline found it
 * running. The time is read once after each check.
 */
export const endsWithin = Effect.fnUntraced(function*(pid: number, wait: Duration.Duration) {
  const deadline = (yield* SteadyClock.now) + Duration.toMillis(wait)
  while (true) {
    const isEnded = yield* ProcessState.hasEnded(pid)
    const now = yield* SteadyClock.now
    if (isEnded) return now > deadline ? ("endedLate" as const) : ("ended" as const)
    if (now >= deadline) return "running" as const
    yield* Finder.pauseBefore(deadline)
  }
})

/** No process has the id a signal was sent to: it ended, and its parent read its status. */
class ProcessGone extends Schema.TaggedError<ProcessGone>()("ProcessGone", { pid: Schema.Number }) {}

/** The signal that asks the Engine's process to stop could not be sent, as to another user's process. */
class SignalRefused extends Schema.TaggedError<SignalRefused>()("SignalRefused", {
  pid: Schema.Number,
  reason: Schema.String
}) {}

/**
 * Asks the process `pid` to stop, by SIGTERM: `sent`; `gone` when no process
 * has that id any more, as when the Engine ended between the look that found
 * it and the signal; or `SignalRefused`, saying why it could not be sent.
 */
export const signalStop = Effect.fn("EngineCommands.signalStop")(function*(pid: number) {
  return yield* Effect.try({
    try: () => {
      process.kill(pid, "SIGTERM")
      return "sent" as const
    },
    catch: (cause) =>
      hasCode(cause, "ESRCH")
        ? new ProcessGone({ pid })
        : new SignalRefused({ pid, reason: cause instanceof Error ? cause.message : String(cause) })
  }).pipe(Effect.catchTag("ProcessGone", () => Effect.succeed("gone" as const)))
})

/**
 * `xrio status`: whether an Engine runs on the state directory the settings
 * name. One that runs, and answers a health request sent with the key, is
 * named by its process and URL on standard output, and the command exits 0.
 * A second line says which browser it runs and what its release check has
 * found, as it says of itself (`GET /v1/engine`), or that it did not say,
 * with no such answer in time, which leaves the exit code 0.
 * With none, it says so and exits with `engineNotRunning`. One that holds
 * the state directory but is not found running is waited for up to 10 s, as
 * one still starting, and then ends the command with `engineUnavailable`;
 * so do a wait in which no look could tell whether an Engine holds the
 * state directory, a file of the Engine's it cannot use, and, at once, an Engine
 * in server mode on one address off loopback, whose record names no
 * loopback URL, which it sends nothing. It writes nothing in the state
 * directory.
 */
export const statusCommand = Command.make("status", engineFlags, (input) =>
  Effect.gen(function*() {
    // Each line cuts what it names by itself (`EngineLines`).
    const { opened, found } = yield* lookWithin(yield* stateDirectoryOf(input), statusWait)
    if (found._tag === "Running") {
      yield* writeOwnOutput(Lines.runningLine(opened, found.engine))
      // What the Engine says of itself, asked with the key the look found, in one call.
      const described = yield* EngineAsked.describe(found.engine)
      return yield* writeOwnOutput(Option.match(described, { onNone: Lines.notDescribed, onSome: Lines.describedLine }))
    }
    if (found._tag === "None") return yield* end(Lines.noEngine(opened), engineNotRunning)
    if (found._tag === "Unknown") return yield* end(Lines.notTold(opened, statusWait), engineUnavailable)
    if (found._tag === "NoLoopbackUrl") return yield* end(Lines.atNoLoopbackUrl(opened, found.pid), engineUnavailable)
    if (found._tag === "Starting" && found.keyFile !== undefined) {
      return yield* end(Lines.fileLine(found.keyFile), engineUnavailable)
    }
    return yield* end(Lines.notFoundWithin(opened, statusWait), engineUnavailable)
  })).pipe(Command.withDescription(
    "Say whether an Engine runs on the state directory, with its process and URL, its browser and its release check"
  ))

/**
 * `xrio stop`: asks the Engine on the state directory the settings name to
 * stop, by SIGTERM to its process, as Ctrl-C to `xrio serve` does, once
 * what listens at the URL its record gives has answered a health request
 * sent with the key. It then waits up to 60 s for that process to end,
 * which it does once it has stopped taking requests, handed back the pages
 * of jobs it was fetching, closed its browsers, let its state directory go
 * and ended its telemetry; and exits 0 with a line on standard output once
 * it has. With no Engine, or one whose process is gone at the signal, it
 * exits with `engineNotRunning`; with one not found running, or when
 * whether one holds the state directory could not be told, within 10 s, a
 * file of the Engine's it cannot use, one the signal cannot reach
 * (`SignalRefused`), or one not found ended within the wait, with
 * `engineUnavailable`; so, at once and with no signal, with one in server
 * mode on one address off loopback, whose record names no loopback URL.
 *
 * Not yet closed: the signal goes to the record's process id, which another
 * process may have once the Engine has ended. The next change closes it:
 * `xrio stop` asks the Engine, proven to hold the key, to stop by a request
 * it answers itself, and signals no process id.
 */
export const stopCommand = Command.make("stop", engineFlags, (input) =>
  Effect.gen(function*() {
    // Each line cuts what it names by itself (`EngineLines`).
    const { opened, found } = yield* lookWithin(yield* stateDirectoryOf(input), statusWait)
    if (found._tag === "None") return yield* end(Lines.noEngine(opened), engineNotRunning)
    if (found._tag === "Unknown") {
      return yield* end(Lines.notTold(opened, statusWait, { stop: true }), engineUnavailable)
    }
    if (found._tag === "NoLoopbackUrl") {
      return yield* end(Lines.atNoLoopbackUrl(opened, found.pid, { stop: true }), engineUnavailable)
    }
    if (found._tag === "Starting" && found.keyFile !== undefined) {
      return yield* end(Lines.fileLine(found.keyFile), engineUnavailable)
    }
    if (found._tag === "Starting") {
      return yield* end(Lines.notFoundWithin(opened, statusWait, { stop: true }), engineUnavailable)
    }
    const { pid } = found.engine
    const signaled = yield* signalStop(pid).pipe(
      Effect.catchTag(
        "SignalRefused",
        (refused) => end(Lines.signalRefused(pid, refused.reason), engineUnavailable)
      )
    )
    if (signaled === "gone") {
      return yield* end(Lines.goneAtSignal(opened, pid), engineNotRunning)
    }
    const ending = yield* endsWithin(pid, stopWait)
    if (ending === "endedLate") {
      return yield* end(Lines.endedLate(opened, pid, stopWait), engineUnavailable)
    }
    if (ending === "running") {
      return yield* end(Lines.stillRuns(opened, pid, stopWait), engineUnavailable)
    }
    return yield* writeOwnOutput(Lines.stoppedLine(opened, pid))
  })).pipe(Command.withDescription("Stop the Engine on the state directory, once it has closed its browsers"))
