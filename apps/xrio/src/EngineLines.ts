// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The lines `xrio status`, `xrio stop`, a refused `xrio serve`, `xrio mcp`,
 * and `xrio fetch`, `xrio batch` and `xrio job` as they find or start one,
 * write about an Engine and its state directory, and `xrio browser update` and
 * `xrio browser install` about the release lists kept there, each given what
 * it names as it came: every path and value in them, a state directory, a
 * reason the system or Storage gives, which may quote a path again, is cut by
 * itself through `valueCut`, as `xrio config show` writes a path, so that a
 * URL's secrets it may hold are left out, and a URL in a value does not take
 * what the line gives after it, the process, the URL, the reason or the hint;
 * but for the reason of a database whose migration failed, which `storageLine`
 * gives whole. The writers then clean each line as a whole (`failToStart`,
 * `writeOwnOutput`, and `warn` for `xrio mcp`'s and `xrio browser`'s).
 * `EngineLines.test.ts` holds every line here to that, at least one row each,
 * but for that refusal of a migration, whose reason is not cut. Stated limits,
 * of `valueCut` and of the writers' cleaning (`failToStart`, `writeOwnOutput`
 * and `warn`), and not of these lines, each cutting more than it needs and
 * never less: `valueCut` cuts a reason from a quoted path's URL to the
 * reason's end, so a reason's own words after such a path, as "which does not
 * exist", may go; and where a value holds a `#` or a `?` with no scheme before
 * it, as a folder `C#` or a key `a#b` does, `valueCut` leaves it whole and the
 * line's cleaning then reads the line's own `word:` as a scheme, so a hint or
 * a reason after it may be lost. Neither keeps a secret; what `valueCut`
 * itself reads of a URL, and does not, its own comment says.
 *
 * @module
 */
import type { Storage } from "@xrio-ai/engine"
import { DateTime, Duration, Schema } from "effect"
import { type EngineDescription, ReleaseCheckState } from "xrio-contract"
import type { ReadBrowserCheck, ReadDescription, UnknownReleaseCheck } from "./EngineAsked.ts"
import type { EngineRecordUnavailable } from "./EngineRecord.ts"
import {
  type EngineNotFound,
  noLoopbackUrl,
  type StopOption,
  type VariableNameInvalid,
  type VariableNotPassed,
  type VariableTooLong
} from "./Finder.ts"
import type { KeyFileUnavailable } from "./KeyFile.ts"
import { fileProblem, printableLine, sentence, valueCut } from "./Output.ts"

/** A file of the Engine's, its key file, its lock or its record, that cannot be used, as a sentence. */
export const fileLine = (error: Parameters<typeof fileProblem>[0]) => sentence(fileProblem(error))

/**
 * What a command was doing with the state directory when its Storage
 * refused, which names the refusal's words (`storageLine`): `Find`, looking
 * for an Engine there, as `xrio status`, `xrio stop` and a command that finds
 * or starts one, as `xrio batch` and `xrio job`, do; `KeepState`, starting an
 * Engine in this process, which keeps its state there, as `xrio serve` does,
 * and `xrio fetch` where it runs its own Engine; and `ReadReleaseLists`, reading the release lists kept
 * there, as `xrio browser update` and `xrio browser install` do.
 */
export type StateUse = "Find" | "KeepState" | "ReadReleaseLists"

/**
 * Why the state directory's Storage could not be used, as a sentence, in the
 * words of what the command was doing there (`StateUse`). Every command that
 * says such a refusal takes its words from here, and a test holds each
 * command's message to them. Storage that cannot be used, its folder or a
 * database SQLite could not open (`StorageUnavailable`), names its path and
 * the system's reason, each cut by itself (`valueCut`), so that a URL in the
 * path does not take the reason or the hint after it. A database whose
 * migration failed (`MigrationFailed`), one a newer Engine migrated or whose
 * step failed, gives its reason, Storage's own words and SQLite's, whole, in
 * every use alike.
 */
export const storageLine = (problem: Storage.StorageUnavailable | Storage.MigrationFailed, use: StateUse): string => {
  if (problem._tag === "MigrationFailed") return `The state directory's database cannot be used: ${problem.reason}`
  const path = valueCut(problem.path)
  const reason = valueCut(problem.reason)
  switch (use) {
    case "Find":
      return `The state directory ${path} cannot be used: ${reason}`
    case "KeepState":
      return `The Engine's state cannot be kept at ${path}: ${reason}; --state-directory names where to keep it`
    case "ReadReleaseLists":
      return `The release lists read before cannot be read at ${path}: ${reason}; `
        + "--state-directory names where they are kept"
    default:
      return use satisfies never
  }
}

/** The state directory the settings name does not exist, so no Engine can hold it. */
export const missingFolder = (path: string) => `No Engine runs on ${valueCut(path)}, which does not exist`

/** No Engine holds the state directory. */
export const noEngine = (path: string) => `No Engine runs on ${valueCut(path)}`

/** A wait that ended before any look of it could tell whether an Engine holds the state directory. */
export const notTold = (path: string, wait: Duration.Duration, { stop = false }: StopOption = {}) =>
  `Whether an Engine holds ${valueCut(path)} could not be told within ${Duration.format(wait)}${
    stop ? ", so none was asked to stop" : ""
  }`

/** An Engine holds the state directory in server mode at no loopback URL (`Finder.noLoopbackUrl`). */
export const atNoLoopbackUrl = (path: string, pid: number, { stop = false }: StopOption = {}) =>
  `An Engine holds ${valueCut(path)} ${noLoopbackUrl(pid, { stop })}`

/** An Engine holds the state directory but was not found running within the wait. */
export const notFoundWithin = (
  path: string,
  wait: Duration.Duration,
  { stop = false }: StopOption = {}
) =>
  `An Engine holds ${valueCut(path)} but was not found running within ${Duration.format(wait)}${
    stop ? ", so it was not asked to stop" : ""
  }`

/**
 * Where an Engine `xrio` starts in the background on the state directory
 * writes its log (`LogFile`), on standard output, as the terminal shows it.
 */
export const logFileLine = (file: string) =>
  printableLine(`An Engine started in the background writes its log to ${valueCut(file)}`)

/** The running Engine on the state directory, on standard output, as the terminal shows it. */
export const runningLine = (path: string, engine: { readonly pid: number; readonly url: string }) =>
  printableLine(`An Engine runs on ${valueCut(path)}: process ${engine.pid}, at ${valueCut(engine.url)}`)

const isKnown = Schema.is(ReleaseCheckState)

/**
 * What the running Engine's release check has found, as `describedLine`
 * words it: a state this `xrio` does not know, as a newer Engine's, by its
 * warning when it gives one, and otherwise by its name.
 */
const releaseCheckWords = (found: ReleaseCheckState | UnknownReleaseCheck) => {
  if (!isKnown(found)) {
    return found.warning === undefined
      ? `the release check's state is ${valueCut(found.state)}, which this xrio does not know`
      : `the release check warns: ${valueCut(found.warning)}`
  }
  switch (found.state) {
    case "off":
      return "the release check is off"
    case "notRead":
      return "the release check has read no release list yet"
    case "current":
      return "the release check finds no newer security build"
    case "newer":
    case "notMadeFor":
      return `the release check warns: ${valueCut(found.warning)}`
    default:
      return found satisfies never
  }
}

/** The browser the running Engine runs, as `describedLine` words it: by its product, or by its kind where it gives none. */
const browserWords = ({ product, version, xrioBrowser }: EngineDescription["browser"]) =>
  xrioBrowser
    ? version === undefined
      ? "Xrio Browser, of a version it does not report in the usual form"
      : `Xrio Browser ${valueCut(version)}`
    : product === undefined
    ? "a browser other than Xrio Browser, of a product it does not report in the usual form"
    : `${valueCut(product)}, not Xrio Browser`

/** The build `autoUpdate` made the default, as `describedLine` words it, if it gives one. */
const lastAutoUpdateWords = (made: ReadDescription["lastAutoUpdate"]) =>
  made === undefined
    ? ""
    : `; autoUpdate made Xrio Browser ${made.version}, build ${made.build}, the default at `
      + DateTime.formatIso(made.installedAt)

/**
 * The browser the running Engine runs, what its release check has found,
 * and the build `autoUpdate` made the default, where it gives one, as it
 * says of itself (`GET /v1/engine`), on standard output after
 * `runningLine`, as the terminal shows it.
 */
export const describedLine = (described: Pick<ReadDescription, "browser" | "releaseCheck" | "lastAutoUpdate">) =>
  printableLine(
    `It runs ${browserWords(described.browser)}; ${releaseCheckWords(described.releaseCheck)}`
      + lastAutoUpdateWords(described.lastAutoUpdate)
  )

/** What the Engine's last browser check found, as `browserCheckLine` words it: a result this `xrio` does not know as it is. */
const browserCheckFound = (result: string) => {
  switch (result) {
    case "answered":
      return "it and its network service answering"
    case "grown":
      return "it past its memory limit, so it takes no new Sessions"
    case "unanswered":
      return "it not answering, so it was replaced, and the next request starts a new one"
    case "networkServiceUnanswered":
      return "its network service, which loads every page, not answering, so it was replaced, and the next request "
        + "starts a new one"
    case "disconnected":
      return "its connection closed"
    default:
      return `${valueCut(result)}, a result this xrio does not know`
  }
}

/**
 * The running Engine's last browser check, as it says of itself
 * (`GET /v1/engine`), on standard output after `describedLine`: when it
 * ran, which browser it checked and what it found, or that none has run
 * yet. It is as old as its time: a browser that stops answering after it
 * is found by the next check, or by a request whose page gets no answer.
 */
export const browserCheckLine = (described: Pick<ReadDescription, "lastBrowserCheck">) =>
  printableLine(
    described.lastBrowserCheck === undefined
      ? "It has run no browser check yet"
      : browserCheckWords(described.lastBrowserCheck)
  )

const browserCheckWords = ({ at, browser, result }: ReadBrowserCheck) =>
  `Its last browser check, at ${DateTime.formatIso(at)}, found the ${valueCut(browser)} browser: `
  + browserCheckFound(result)

/**
 * The warnings the running Engine gave as it started of what it found for
 * its browsers to load and did not load, as it says of
 * itself (`GET /v1/engine`), each on standard output after `describedLine`,
 * escaped as the terminal shows it (`printableLine`) and not cleaned again:
 * the Engine cut each path in them as it made them, and none where it gives
 * none.
 */
export const startWarningLines = (described: Pick<ReadDescription, "startWarnings">): ReadonlyArray<string> =>
  (described.startWarnings ?? []).map((warning) => printableLine(`It warned as it started: ${warning}`))

/**
 * The running Engine did not say what it runs, on standard output after
 * `runningLine`: no answer in time, or one that is not a `200` the contract
 * describes within its bound (`EngineAsked.ask`).
 */
export const notDescribed = () =>
  printableLine("It did not say which browser it runs or what its release check has found")

/**
 * An Engine a client has started in the background on the state directory,
 * by its process, so that one that never comes to answer can be found.
 */
export const startedInBackground = (path: string, pid: number) =>
  `Started an Engine in the background on ${valueCut(path)}: process ${pid}`

/**
 * A command stopped the Engine of another release, `theirs`, process `pid`,
 * which a client had started on the state directory, to start one of its own
 * release, `ours`, in its place: said once the stop is seen, before the
 * start, so that a start that fails is read with it.
 */
export const restartedLine = (path: string, theirs: string, pid: number, ours: string) =>
  `Stopped the Engine of xrio ${valueCut(theirs)} on ${valueCut(path)}, process ${pid}, which a client had `
  + `started, to start one of this release, xrio ${valueCut(ours)}, in its place`

/**
 * Why a command does not use the Engine of another release on the state
 * directory, and did not stop it (`EngineOfAnotherRelease`): both releases,
 * the one it runs as it says it, why it was not stopped, and what to do: for
 * one of a later release, start the command again, as a command left running
 * across an upgrade, which then runs the release installed.
 */
export const anotherReleaseLine = (
  error: {
    readonly stateDirectory: string
    readonly theirs?: string
    readonly ours: string
    readonly why: string
    readonly newer?: true
  }
) =>
  `The Engine on ${valueCut(error.stateDirectory)} runs ${
    error.theirs === undefined ? "a release of xrio it does not name" : `xrio ${valueCut(error.theirs)}`
  }, and this command is xrio ${valueCut(error.ours)}; it was not stopped for one of this release to start, since `
  + `${error.why}. `
  + (error.newer === true
    ? "Start this command again, as by restarting the MCP client that runs xrio mcp after an upgrade, so that it "
      + "runs the release installed; or run xrio stop with this command's settings, its --state-directory and "
      + "--config among them, and try again, which starts an Engine of this release"
    : "Run xrio stop with this command's settings, its --state-directory and --config among them, and try again, "
      + "which starts an Engine of this release")

/**
 * The request to stop was answered at the Engine's URL as the Engine answers
 * a stop, and the record's process has ended since, on standard output, as
 * the terminal shows it. It says what was seen, not that the request ended
 * the process: the answer proves nothing of who gave it.
 */
export const stoppedLine = (path: string, pid: number) =>
  printableLine(`Asked the Engine on ${valueCut(path)} to stop at its URL, and its process ${pid} has ended`)

/**
 * No challenge for the stop came from the Engine's URL, with the status that
 * came, if one did, so that no stop was sent. What came is what answered at
 * that URL, which need not be the Engine; with no status, nothing answered,
 * or not in time.
 */
export const noChallenge = (path: string, pid: number, status: number | undefined) =>
  `The Engine on ${valueCut(path)}, process ${pid}, was not asked to stop: no challenge for the stop came from its `
  + `URL${status === undefined ? "" : `, which answered with status ${status}`}`

/** The Engine's process ended between the look that found it and the request to stop, which was not sent. */
export const goneBeforeAsked = (path: string, pid: number) =>
  `No Engine runs on ${valueCut(path)}: its process ${pid} ended before it was asked to stop`

/**
 * The request to stop was sent and refused, with the status that came from
 * the Engine's URL, which need not be the Engine's.
 */
export const stopRefused = (path: string, pid: number, status: number) =>
  `The request to stop the Engine on ${valueCut(path)}, process ${pid}, was sent and refused: what answers at its `
  + `URL answered with status ${status}`

/**
 * The request to stop could not be confirmed, so whether it reached the
 * Engine and whether it is stopping are not known: with no status, nothing
 * answered from the Engine's URL, as for a connection that failed before
 * anything was sent, or not in time; with one, a status below 400 came that
 * is not how the Engine answers a stop, as a `202`, or a `200` whose body is
 * not a stop's answer or did not come whole. With whether its process has
 * ended since.
 */
export const stopUnconfirmed = (path: string, pid: number, status: number | undefined, ended: boolean) =>
  `The request to stop the Engine on ${valueCut(path)}, process ${pid}, could not be confirmed: ${
    status === undefined
      ? "no answer came from its URL"
      : `its URL answered with status ${status}, not as the Engine answers a stop`
  }, so whether it reached the Engine and whether it is stopping are not known${
    ended ? "; its process has ended since" : "; xrio status tells whether it still runs"
  }`

/**
 * The request to stop was answered at the Engine's URL as the Engine answers
 * a stop, and the record's process was found ended only after the wait.
 */
export const endedLate = (path: string, pid: number, wait: Duration.Duration) =>
  `The request to stop the Engine on ${valueCut(path)}, process ${pid}, was answered at its URL as the Engine `
  + `answers a stop, and its process was found ended only after the ${Duration.format(wait)} wait`

/**
 * The request to stop was answered at the Engine's URL as the Engine answers a
 * stop, and the record's process was not seen to end within the wait: it still
 * runs, or what this system reads cannot tell a process with its id from the
 * record's, as when its `/proc` entry cannot be read or the record lacks a
 * start or a boot to compare, so whether it is the record's is not known.
 */
export const notSeenToEnd = (path: string, pid: number, wait: Duration.Duration) =>
  `The request to stop the Engine on ${valueCut(path)}, process ${pid}, was answered at its URL as the Engine `
  + `answers a stop, and its process was not seen to end within ${Duration.format(wait)}`

/** What a refused `xrio serve` found of the Engine that holds the state directory (`alreadyRuns`). */
export type Holder =
  | { readonly _tag: "File"; readonly error: Parameters<typeof fileProblem>[0] }
  | { readonly _tag: "Starting" }
  | { readonly _tag: "NotAsked" }
  | { readonly _tag: "Running"; readonly pid: number; readonly url: string }
  | { readonly _tag: "NoLoopbackUrl"; readonly pid: number }
  | { readonly _tag: "NotAtUrl" }

/** A second `xrio serve` refused, as another Engine holds the state directory, with what it found of that one. */
export const alreadyRuns = (path: string, holder: Holder) => {
  const prefix = `An Engine already runs on the state directory ${valueCut(path)}`
  switch (holder._tag) {
    case "File":
      return `${prefix}, and ${fileProblem(holder.error)}`
    case "Starting":
      return `${prefix}, and is still starting`
    case "NotAsked":
      return `${prefix}, and was not asked for its proof in time`
    case "Running":
      return `${prefix}: process ${holder.pid}, at ${
        valueCut(holder.url)
      }; xrio status names it, and xrio stop stops it`
    case "NoLoopbackUrl":
      return `${prefix}, ${noLoopbackUrl(holder.pid)}`
    case "NotAtUrl":
      return `${prefix}, and was not found running at its record's URL yet`
    default:
      return holder satisfies never
  }
}

/** The Engine that held the state directory when a second `xrio serve` found it held has stopped since. */
export const stoppedSince = (path: string) =>
  `Another Engine held the state directory ${valueCut(path)}, and has stopped since: start again`

/** The state directory resolved to another folder as the Engine's Storage opened it. */
export const becameAnother = (path: string, opened: string) =>
  `The state directory ${valueCut(path)} became ${valueCut(opened)} as the Engine opened it`

/** The state directory was moved and replaced between `xrio serve`'s hold on it and its Storage's open. */
export const replacedAsOpened = (path: string) =>
  `The state directory ${valueCut(path)} was replaced as the Engine opened it: start again`

/** The record of the running Engine could not be written, and why. */
export const recordNotWritten = (reason: string) =>
  `The record of the running Engine cannot be written: ${valueCut(reason)}`

/**
 * Why no Engine could be found or started, as a sentence for standard
 * error, each path and reason cut as `xrio status` cuts them
 * (this module's own).
 */
export const notFoundLine = (
  problem:
    | EngineNotFound
    | VariableNameInvalid
    | VariableNotPassed
    | VariableTooLong
    | EngineRecordUnavailable
    | KeyFileUnavailable
    | Storage.StorageUnavailable
) =>
  // A refusal of the caller's settings as the Engine's variables, whose message names no value.
  problem._tag === "VariableNameInvalid" || problem._tag === "VariableNotPassed" || problem._tag === "VariableTooLong"
    ? problem.message
    : problem._tag === "EngineNotFound"
    ? `No Engine could be found or started on ${valueCut(problem.stateDirectory)}: ${valueCut(problem.reason)}`
    : problem._tag === "StorageUnavailable"
    ? storageLine(problem, "Find")
    : fileLine(problem)
