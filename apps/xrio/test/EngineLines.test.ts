// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Storage } from "@xrio-ai/engine"
import { DateTime, Duration, Effect, Option, Sink, Stdio } from "effect"
import { parse } from "../src/ConfigFile.ts"
import * as Lines from "../src/EngineLines.ts"
import { startProblem } from "../src/FetchCommand.ts"
import * as Finder from "../src/Finder.ts"
import { failToStart, warn, writeOwnOutput } from "../src/Output.ts"

/**
 * Every line `xrio status`, `xrio stop`, a refused `xrio serve`, `xrio mcp`,
 * and `xrio browser update` and `xrio browser install` on a state directory
 * that cannot be used, write that holds a path, a reason the system or Storage
 * gives, a configuration key or another caller's value, at least one row each,
 * the table the project asked for: made by a search for every line that puts
 * a value into text and goes to one of the writers, `failToStart` (through
 * `endWith` and the commands' `refuse` and `refused`), `writeOwnOutput`,
 * `warn`, for the lines of `xrio mcp` and `xrio browser`, and a config file's
 * `SettingProblem`. Each row's line is built from values that hold a `#`, a
 * `?` and a URL with a user name and a password, and written by the writer it
 * goes out by: it must keep what the row names, the line's last part among
 * its rows, and hold neither the query nor the password. A migration's
 * refusal has no row: its reason, Storage's own words and SQLite's, is
 * written whole (`storageLine`).
 */

/** A state directory whose path holds a URL with a user name and password, a query and a fragment. */
const path = "/srv/https:/reader:sample-password@example.test/state?token=sample-token#2/xrio"

/** A reason the system gives that quotes that path again, as a failed `lstat`'s message does. */
const reason = `ENOENT: no such file or directory, lstat '${path}/engine.lock'`

/** A configuration key written as such a URL. */
const key = "https://reader:sample-password@example.test/?token=sample-token#key"

/** The settings `startProblem` may name, as read from flags, which its state directory's line does not. */
const reads = {
  allow: {
    names: { key: ["allow"], flag: "allow", secret: false, kind: "relaxes" },
    value: [],
    source: { _tag: "Flag" }
  },
  webhookAllow: {
    names: { key: ["webhookAllow"], flag: "webhook-allow", secret: false, kind: "relaxes" },
    value: [],
    source: { _tag: "Flag" }
  },
  proxy: {
    names: { key: ["proxy"], variable: "XRIO_PROXY", secret: true, kind: "destination" },
    value: Option.none(),
    source: { _tag: "Flag" }
  },
  contentWorkers: {
    names: { key: ["contentWorkers"], flag: "content-workers", secret: false, kind: "relaxes" },
    value: Option.none(),
    source: { _tag: "Flag" }
  },
  maxBodyMiB: {
    names: { key: ["maxBodyMiB"], flag: "max-body-mib", secret: false, kind: "none" },
    value: 100,
    source: { _tag: "Flag" }
  }
} as const

/**
 * How this system's user stops an Engine no request reaches: on Windows, a
 * signal Node sends it from another process ends it at once, without its
 * shutdown, so no stop is named there.
 */
const stopsIt = process.platform === "win32"
  ? `ending its process, as taskkill /F does, stops it at once, without its shutdown, and the next xrio serve here removes the record it leaves`
  : "SIGTERM to its process stops it"

const wait = Duration.seconds(10)
const url = "http://127.0.0.1:43517"

/** What a writer writes to standard output and standard error, which may end it. */
const written = <A, E>(effect: Effect.Effect<A, E, Stdio.Stdio>) =>
  Effect.gen(function*() {
    const out = { stdout: "", stderr: "" }
    const collect = (to: "stdout" | "stderr") => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          out[to] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        })
      )
    yield* Effect.exit(
      effect.pipe(Effect.provide(Stdio.layerTest({ stdout: collect("stdout"), stderr: collect("stderr") })))
    )
    return out
  })

/** A line that goes to standard error through `failToStart`, as the commands end. */
const onStderr = (line: string) => written(failToStart(line, "r", false, 3)).pipe(Effect.map((out) => out.stderr))

/** A line that goes to standard output through `writeOwnOutput`. */
const onStdout = (line: string) => written(writeOwnOutput(line)).pipe(Effect.map((out) => out.stdout))

/** A line that goes to standard error through `warn`, as `xrio mcp` names an Engine it starts and `xrio browser` says why it stopped. */
const onStderrWarned = (line: string) => written(warn(line)).pipe(Effect.map((out) => out.stderr))

/** A config file's refusal of `text`, as `xrio` writes it, through `failToStart`. */
const configRefusal = (text: string) =>
  Effect.flatMap(
    Effect.flip(parse(`${path}/xrio.yaml`, text, [["maxAge"], ["siteLimits", "maxInFlight"]])),
    (problem) => onStderr(problem.message)
  )

const keyFileProblem = { _tag: "KeyFileUnavailable", path: `${path}/engine.key`, reason } as const
const recordProblem = { _tag: "EngineRecordUnavailable", path: `${path}/engine.json`, reason } as const

/** Each row: the line's name, the line as it is written, and what it must keep, its last part among a line's rows. */
const rows: ReadonlyArray<readonly [name: string, written: Effect.Effect<string, unknown>, keeps: string]> = [
  // xrio status and xrio stop
  [
    "the state directory cannot be used",
    onStderr(Lines.storageLine(new Storage.StorageUnavailable({ path, reason }), "Find")),
    "cannot be used:"
  ],
  ["the state directory does not exist", onStderr(Lines.missingFolder(path)), ", which does not exist"],
  ["no Engine holds it", onStderr(Lines.noEngine(path)), "No Engine runs on"],
  ["whether one holds it could not be told", onStderr(Lines.notTold(path, wait)), "could not be told within 10s"],
  ["…, so none was asked to stop", onStderr(Lines.notTold(path, wait, { stop: true })), ", so none was asked to stop"],
  [
    "an Engine at no loopback URL",
    onStderr(Lines.atNoLoopbackUrl(path, 4242)),
    "process 4242, at no loopback URL, so it was not asked for its proof, and the key file's key was sent nowhere: "
    + stopsIt
  ],
  [
    "…, for xrio stop",
    onStderr(Lines.atNoLoopbackUrl(path, 4242, { stop: true })),
    `or to stop, and the key file's key was sent nowhere: ${stopsIt}`
  ],
  ["not found running within the wait", onStderr(Lines.notFoundWithin(path, wait)), "not found running within 10s"],
  [
    "…, so not asked to stop",
    onStderr(Lines.notFoundWithin(path, wait, { stop: true })),
    "10s, so it was not asked to stop"
  ],
  [
    "the running Engine, on standard output",
    onStdout(Lines.runningLine(path, { pid: 4242, url })),
    `: process 4242, at ${url}`
  ],
  [
    "what the running Engine runs and its release check warns of, on standard output",
    onStdout(Lines.describedLine({
      browser: { product: key, version: "156.0.8078.80", xrioBrowser: false },
      releaseCheck: { state: "newer", version: "156.0.8078.95", warning: `A newer build is at ${key}` }
    })),
    "; the release check warns: A newer build is at"
  ],
  [
    "what it runs, a check that finds no newer build, and the last install autoUpdate made",
    onStdout(Lines.describedLine({
      browser: { product: "HeadlessChrome/156.0.8078.95", version: "156.0.8078.95", xrioBrowser: true },
      releaseCheck: { state: "current" },
      lastAutoUpdate: {
        version: "156.0.8078.95",
        build: "0123456789abcdef",
        installedAt: DateTime.makeUnsafe("2026-12-05T01:02:03.004Z")
      }
    })),
    "It runs Xrio Browser 156.0.8078.95; the release check finds no newer security build; autoUpdate made Xrio "
    + "Browser 156.0.8078.95, build 0123456789abcdef, the default at 2026-12-05T01:02:03.004Z"
  ],
  [
    "the last browser check, which found the browser answering",
    onStdout(Lines.browserCheckLine({
      lastBrowserCheck: { at: DateTime.makeUnsafe("2026-12-16T14:20:01.002Z"), browser: "headless", result: "answered" }
    })),
    "Its last browser check, at 2026-12-16T14:20:01.002Z, found the headless browser: it and its network service "
    + "answering"
  ],
  [
    "the last browser check, which found the network service not answering",
    onStdout(Lines.browserCheckLine({
      lastBrowserCheck: {
        at: DateTime.makeUnsafe("2026-12-16T14:20:01.002Z"),
        browser: "headless",
        result: "networkServiceUnanswered"
      }
    })),
    "found the headless browser: its network service, which loads every page, not answering, so it was replaced, "
    + "and the next request starts a new one"
  ],
  [
    "the last browser check, with a result this xrio does not know",
    onStdout(Lines.browserCheckLine({
      lastBrowserCheck: { at: DateTime.makeUnsafe("2026-12-16T14:20:01.002Z"), browser: "headed", result: "later" }
    })),
    "found the headed browser: later, a result this xrio does not know"
  ],
  ["no browser check yet", onStdout(Lines.browserCheckLine({})), "It has run no browser check yet"],
  [
    "what it runs, Xrio Browser, and a check that has read no list",
    onStdout(Lines.describedLine({
      browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
      releaseCheck: { state: "notRead" }
    })),
    "It runs Xrio Browser 156.0.8078.80; the release check has read no release list yet"
  ],
  [
    "what it runs, Xrio Browser of a version not in the usual form, and a check that finds no newer build",
    onStdout(Lines.describedLine({ browser: { xrioBrowser: true }, releaseCheck: { state: "current" } })),
    "It runs Xrio Browser, of a version it does not report in the usual form; the release check finds no newer "
    + "security build"
  ],
  [
    "what it runs, another browser of a product not in the usual form, and a check that is off",
    onStdout(Lines.describedLine({ browser: { xrioBrowser: false }, releaseCheck: { state: "off" } })),
    "It runs a browser other than Xrio Browser, of a product it does not report in the usual form; the release "
    + "check is off"
  ],
  [
    "what it runs, and a check that names a build this release is made for, which is not newer",
    onStdout(Lines.describedLine({
      browser: { product: "HeadlessChrome/157.0.8100.20", version: "157.0.8100.20", xrioBrowser: true },
      releaseCheck: {
        state: "notMadeFor",
        version: "156.0.8078.95",
        warning: "This Engine runs Xrio Browser 157.0.8100.20, which this release of xrio is not made for"
      }
    })),
    "It runs Xrio Browser 157.0.8100.20; the release check warns: This Engine runs Xrio Browser 157.0.8100.20, "
    + "which this release of xrio is not made for"
  ],
  [
    "a check's state this xrio does not know, with a warning, as a newer Engine may give",
    onStdout(Lines.describedLine({
      browser: { xrioBrowser: true },
      releaseCheck: { state: "later", warning: `A later state, read at ${key}` }
    })),
    "; the release check warns: A later state, read at"
  ],
  [
    "a check's state this xrio does not know, with no warning",
    onStdout(Lines.describedLine({ browser: { xrioBrowser: true }, releaseCheck: { state: `later ${key}` } })),
    "; the release check's state is later"
  ],
  [
    "the running Engine did not say what it runs",
    onStdout(Lines.notDescribed()),
    "It did not say which browser it runs or what its release check has found"
  ],
  // xrio mcp
  [
    "an Engine started in the background, through warn",
    onStderrWarned(Lines.startedInBackground(path, 4242)),
    ": process 4242"
  ],
  [
    "an Engine of another release a client started, stopped and started again, through warn",
    onStderrWarned(Lines.restartedLine(path, "0.4.0", 4242, "0.4.1")),
    ", to start one of this release, xrio 0.4.1, in its place"
  ],
  [
    "an Engine of another release not stopped, on standard error",
    onStderr(Lines.anotherReleaseLine({
      stateDirectory: path,
      theirs: "0.4.0",
      ours: "0.4.1",
      why: "xrio serve started it, not a client"
    })),
    "which starts an Engine of this release"
  ],
  [
    "an Engine of a later release not stopped, on standard error",
    onStderr(Lines.anotherReleaseLine({
      stateDirectory: path,
      theirs: "0.5.0",
      ours: "0.4.1",
      why: "it is of a later release than this command",
      newer: true
    })),
    "or run xrio stop with this command's settings"
  ],
  [
    "the stop was answered and the process has ended, on standard output",
    onStdout(Lines.stoppedLine(path, 4242)),
    "to stop at its URL, and its process 4242 has ended"
  ],
  [
    "no challenge for the stop, with a status",
    onStderr(Lines.noChallenge(path, 4242, 401)),
    "was not asked to stop: no challenge for the stop came from its URL, which answered with status 401"
  ],
  [
    "no challenge for the stop, and no answer",
    onStderr(Lines.noChallenge(path, 4242, undefined)),
    "was not asked to stop: no challenge for the stop came from its URL"
  ],
  [
    "the process ended before it was asked to stop",
    onStderr(Lines.goneBeforeAsked(path, 4242)),
    "process 4242 ended before it was asked to stop"
  ],
  [
    "the stop is refused",
    onStderr(Lines.stopRefused(path, 4242, 401)),
    "was sent and refused: what answers at its URL answered with status 401"
  ],
  [
    "the stop is not confirmed, with no answer, the process still there",
    onStderr(Lines.stopUnconfirmed(path, 4242, undefined, false)),
    "could not be confirmed: no answer came from its URL, so whether it reached the Engine and whether it is "
    + "stopping are not known; xrio status tells"
  ],
  [
    "the stop is not confirmed, with a 200 that is not a stop's answer",
    onStderr(Lines.stopUnconfirmed(path, 4242, 200, false)),
    "could not be confirmed: its URL answered with status 200, not as the Engine answers a stop"
  ],
  [
    "the stop is not confirmed, the process ended since",
    onStderr(Lines.stopUnconfirmed(path, 4242, undefined, true)),
    "whether it is stopping are not known; its process has ended since"
  ],
  [
    "found ended after the wait",
    onStderr(Lines.endedLate(path, 4242, wait)),
    "was answered at its URL as the Engine answers a stop, and its process was found ended only after the 10s wait"
  ],
  [
    "not seen to end within the wait",
    onStderr(Lines.notSeenToEnd(path, 4242, wait)),
    "was answered at its URL as the Engine answers a stop, and its process was not seen to end within 10s"
  ],
  ["the key file cannot be used", onStderr(Lines.fileLine(keyFileProblem)), "cannot be used:"],
  ["the record cannot be used", onStderr(Lines.fileLine(recordProblem)), "cannot be used:"],
  // A command that finds or starts the Engine, as xrio mcp, xrio fetch, xrio batch and xrio job do
  [
    "no Engine could be found or started",
    onStderr(Lines.notFoundLine(new Finder.EngineNotFound({ stateDirectory: path, reason }))),
    "No Engine could be found or started on"
  ],
  // A refused xrio serve
  [
    "…, and a file of the Engine's",
    onStderr(Lines.alreadyRuns(path, { _tag: "File", error: recordProblem })),
    "cannot be used:"
  ],
  ["…, and is still starting", onStderr(Lines.alreadyRuns(path, { _tag: "Starting" })), ", and is still starting"],
  [
    "…, and was not asked in time",
    onStderr(Lines.alreadyRuns(path, { _tag: "NotAsked" })),
    "not asked for its proof in time"
  ],
  [
    "…: the running Engine",
    onStderr(Lines.alreadyRuns(path, { _tag: "Running", pid: 4242, url })),
    `: process 4242, at ${url}; xrio status names it, and xrio stop stops it`
  ],
  [
    "…, at no loopback URL",
    onStderr(Lines.alreadyRuns(path, { _tag: "NoLoopbackUrl", pid: 4242 })),
    stopsIt
  ],
  ["…, not at its record's URL", onStderr(Lines.alreadyRuns(path, { _tag: "NotAtUrl" })), "at its record's URL yet"],
  ["the other has stopped since", onStderr(Lines.stoppedSince(path)), ", and has stopped since: start again"],
  ["became another folder", onStderr(Lines.becameAnother(path, `${path}-other`)), " as the Engine opened it"],
  [
    "replaced as it was opened",
    onStderr(Lines.replacedAsOpened(path)),
    "was replaced as the Engine opened it: start again"
  ],
  ["the record cannot be written", onStderr(Lines.recordNotWritten(reason)), "cannot be written:"],
  [
    "Storage cannot keep the state there",
    onStderr(startProblem(new Storage.StorageUnavailable({ path, reason }), reads)),
    "; --state-directory names where to keep it"
  ],
  // xrio browser update and xrio browser install
  [
    "the release lists kept cannot be read",
    onStderrWarned(Lines.storageLine(new Storage.StorageUnavailable({ path, reason }), "ReadReleaseLists")),
    "; --state-directory names where they are kept"
  ],
  // A config file's refusals, which every command that reads one gives
  ["a config file's unknown key", configRefusal(`"${key}": 0\n`), "is no setting of xrio's"],
  ["a config file's unknown key in a group", configRefusal(`siteLimits:\n  "${key}": 0\n`), "siteLimits."],
  ["…, after the group's name", configRefusal(`siteLimits:\n  "${key}": 0\n`), "is no setting of xrio's"],
  [
    "…, written as a URL with no slashes",
    configRefusal(`siteLimits:\n  "https:reader:sample-password@example.test/state?token=sample-token": 0\n`),
    "is no setting of xrio's"
  ],
  [
    "a config file's cdpPort",
    configRefusal("cdpPort: 0\n"),
    "comes from xrio serve's --cdp-port or XRIO_CDP_PORT alone, never from a file"
  ],
  ["a config file that is no mapping", configRefusal("- 1\n"), "it must be a mapping of settings to their values"]
]

describe("the lines of xrio status, xrio stop, a refused xrio serve, xrio mcp and xrio browser", () => {
  for (const [name, line, keeps] of rows) {
    it.effect(`keep what they give and leave out a URL's secrets: ${name}`, () =>
      Effect.gen(function*() {
        const text = yield* line
        assert.include(text, keeps, text)
        assert.notInclude(text, "sample-password", text)
        assert.notInclude(text, "sample-token", text)
      }))
  }
})

describe("an Engine at no loopback URL", () => {
  it("names SIGTERM to its process as its stop, and on Windows that ending its process skips its shutdown", () => {
    for (const platform of ["linux", "darwin"] as const) {
      assert.match(
        Finder.noLoopbackUrl(4242, { stop: true }, platform),
        /: SIGTERM to its process stops it$/u,
        platform
      )
    }
    const onWindows = Finder.noLoopbackUrl(4242, { stop: true }, "win32")
    assert.match(onWindows, /: ending its process, as taskkill \/F does, stops it at once, without its shutdown, /u)
    assert.match(onWindows, /and the next xrio serve here removes the record it leaves$/u)
    assert.notInclude(onWindows, "SIGTERM")
  })
})

describe("the state directory's refusals, as every command says them", () => {
  const folder = new Storage.StorageUnavailable({ path: "/var/xrio/state", reason: "permission denied" })
  const database = new Storage.MigrationFailed({ reason: "it is at version 9, from a newer Engine; this one knows 8" })

  it("word each use's refusal of the folder, and the database's alike in every use", () => {
    assert.strictEqual(
      Lines.storageLine(folder, "Find"),
      "The state directory /var/xrio/state cannot be used: permission denied"
    )
    assert.strictEqual(
      Lines.storageLine(folder, "KeepState"),
      "The Engine's state cannot be kept at /var/xrio/state: permission denied; --state-directory names where to keep it"
    )
    assert.strictEqual(
      Lines.storageLine(folder, "ReadReleaseLists"),
      "The release lists read before cannot be read at /var/xrio/state: permission denied; --state-directory names "
        + "where they are kept"
    )
    for (const use of ["Find", "KeepState", "ReadReleaseLists"] as const) {
      assert.strictEqual(
        Lines.storageLine(database, use),
        "The state directory's database cannot be used: it is at version 9, from a newer Engine; this one knows 8",
        use
      )
    }
  })

  it("are what an Engine that starts here, and a command that finds one, say", () => {
    for (const problem of [folder, database]) {
      assert.strictEqual(startProblem(problem, reads), Lines.storageLine(problem, "KeepState"), problem._tag)
    }
    assert.strictEqual(Lines.notFoundLine(folder), Lines.storageLine(folder, "Find"))
  })
})
