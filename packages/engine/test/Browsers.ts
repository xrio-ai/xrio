// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert } from "@effect/vitest"
import { Browser, type Connection } from "@xrio-ai/driver"
import { Effect, FileSystem, Path, Schedule } from "effect"
import { pathToFileURL } from "node:url"
import { personaLibraryFolder } from "../src/Files.ts"
import * as PersonaLibrary from "../src/PersonaLibrary.ts"
import { folderForWrapper } from "./BuildFolder.ts"
import { timeScale } from "./TimeScale.ts"

/**
 * Whether a headed browser's windows stay out of sight here, as the Session
 * Pool reads it for a browser of this process's environment: on Linux, with
 * Xvfb on the PATH (`Browser.virtualDisplayAvailable`). The tests of headed
 * Sessions run only there, so that none opens a window on a developer's
 * screen.
 */
export const headedOutOfSight = await Effect.runPromise(
  Browser.virtualDisplayAvailable(Browser.environmentFrom(process.env)).pipe(Effect.provide(NodeServices.layer))
)

/** `word` quoted for a POSIX shell. */
const shellQuoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/**
 * The browsers a case runs in to compare them: the browser under test,
 * `XRIO_BROWSER_PATH`, and Chrome for Testing of the reference version
 * (packages/engine/tools/chrome-for-testing-version.sh) where the run names
 * it, `XRIO_REFERENCE_PATH`, which presents the machine. One entry when the
 * run names no reference browser.
 */
export const browsersToCompare: ReadonlyArray<string> = [
  ...new Set([
    process.env["XRIO_BROWSER_PATH"] ?? "",
    process.env["XRIO_REFERENCE_PATH"] ?? process.env["XRIO_BROWSER_PATH"] ?? ""
  ])
]

/**
 * The browser at `executablePath` behind a script that adds `switches` to
 * every launch, in a directory removed with the scope. Not for Windows.
 */
export const browserWith = (executablePath: string, switches: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const wrapper = path.join(yield* folderForWrapper(executablePath), "browser")
    const quoted = [executablePath, ...switches].map(shellQuoted)
    yield* fileSystem.writeFileString(wrapper, `#!/bin/sh\nexec ${quoted.join(" ")} "$@"\n`)
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })

/**
 * A script that starts the browsers at `executablePaths` in turn, one launch
 * each, round and round, as a pool whose browser is replaced by another
 * between its launches sees it, with the Persona library of the build of Xrio
 * Browser at `xrioBrowserPath` beside it, in a directory removed with the
 * scope. Not for Windows.
 */
export const alternatingBrowsers = Effect.fn("Browsers.alternatingBrowsers")(
  function*(xrioBrowserPath: string, executablePaths: ReadonlyArray<string>) {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = yield* folderForWrapper(xrioBrowserPath)
    const wrapper = path.join(folder, "browser")
    const launches = path.join(folder, "launches")
    yield* fileSystem.writeFileString(launches, "0\n")
    const starts = executablePaths.map((executable, index) => `  ${index}) exec ${shellQuoted(executable)} "$@" ;;`)
    yield* fileSystem.writeFileString(
      wrapper,
      [
        "#!/bin/sh",
        `launch=$(cat ${shellQuoted(launches)})`,
        `echo $((launch + 1)) > ${shellQuoted(launches)}`,
        `case $((launch % ${executablePaths.length})) in`,
        ...starts,
        "esac",
        ""
      ].join("\n")
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  }
)

/**
 * The browser at `executablePath` behind a script that records each launch's
 * arguments before it starts the browser, in a directory removed with the
 * scope, and what it recorded, a launch's arguments in order. Not for
 * Windows.
 */
export const recordingLaunches = (executablePath: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* folderForWrapper(executablePath)
    const wrapper = path.join(directory, "browser")
    const log = path.join(directory, "launches")
    // One argument a line, which no switch of the driver's holds a newline in, and a blank line after each launch.
    yield* fileSystem.writeFileString(
      wrapper,
      `#!/bin/sh\n{ printf '%s\\n' "$@"; echo; } >> ${shellQuoted(log)}\nexec ${shellQuoted(executablePath)} "$@"\n`
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    const launches = fileSystem.readFileString(log).pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((text) => text.split("\n\n").filter((launch) => launch !== "").map((launch) => launch.split("\n")))
    )
    return { path: wrapper, launches }
  })

/**
 * How `keepingCaptures` keeps the browser's Screenshots from the driver:
 *
 * - `fails`: each `Page.captureScreenshot` is answered at once with an error,
 *   as by a browser that fails to draw the page, and the browser never sees it.
 * - `dropsAnswers`: each is passed to the browser, which draws the page, and
 *   its answer is dropped, as by a browser that never finishes drawing.
 * - `dropsWholePageAnswers`: as `dropsAnswers`, for each capture beyond the
 *   viewport, which a whole-page Screenshot's second capture is and which
 *   fires a `resize` event at the page; the first, of the viewport, which
 *   the driver measures the page with, is answered.
 * - `dropsFirstWholePageAnswer`: as `dropsWholePageAnswers`, for the first
 *   capture beyond the viewport alone: a page that goes on at its `resize`
 *   event is then never drawn as the document it left, however soon the
 *   browser could have drawn it, and the document that replaced it is drawn
 *   as any other.
 * - `crashes`: each capture beyond the viewport is passed to the browser, its
 *   answer dropped, and the page's renderer is then crashed with
 *   `Page.crash`, whose answer is dropped too. Give the browser
 *   `XRIO_ASAN_CRASHES_ON_PURPOSE` (`keepingCaptures`' `environment`), so
 *   that under ASan the results check accepts the fatal Chromium logs for it.
 * - `failsChecks`: as `dropsAnswers`, and each `Page.getFrameTree` from the
 *   first capture on, with which the driver checks the page's document, is
 *   answered at once with an error and never reaches the browser.
 * - `withholdsChecks`: as `dropsAnswers`, and each `Page.getFrameTree` from
 *   the first capture on is answered by no one.
 * - `slowsOpening`: no Screenshot is kept; once the browser has paused a
 *   response of 403 (`Fetch.requestPaused`), each
 *   `Target.createBrowserContext` and `Xrio.createSessionContext`, with which
 *   a Session begins, its Exit IP check's included, reaches the browser ten
 *   seconds late, thirty for an ASan build (`timeScale`). A Session made
 *   before then is not slowed. A Session's close is no use for this: it
 *   asks the browser to dispose of its BrowserContext without waiting.
 */
export type KeptCaptures =
  | "fails"
  | "dropsAnswers"
  | "dropsWholePageAnswers"
  | "dropsFirstWholePageAnswer"
  | "crashes"
  | "failsChecks"
  | "withholdsChecks"
  | "slowsOpening"

/**
 * The browser at `executablePath` behind a relay of its DevTools pipes that
 * keeps its Screenshots from the driver as `keeps` says, and passes
 * everything else on as it is. Messages on the pipes end with a NUL byte.
 * The browser gets the relay's environment and `environment`. Gives the path
 * of a program to launch as the browser, removed with the scope. Not for
 * Windows, which does not run its script.
 */
export const keepingCaptures = (
  executablePath: string,
  keeps: KeptCaptures,
  environment: Readonly<Record<string, string>> = {}
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* folderForWrapper(executablePath)
    const relay = path.join(directory, "relay.mjs")
    const wrapper = path.join(directory, "browser")
    yield* fileSystem.writeFileString(
      relay,
      `import { spawn } from "node:child_process"
import { createReadStream, createWriteStream } from "node:fs"
const keeps = ${JSON.stringify(keeps)}
const browser = spawn(${JSON.stringify(executablePath)}, process.argv.slice(2), {
  stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"],
  env: { ...process.env, ...${JSON.stringify(environment)} }
})
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => browser.kill(signal))
browser.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)))
const toDriver = createWriteStream(null, { fd: 4 })
const toBrowser = browser.stdio[3]
const messages = (stream, each) => {
  let buffered = Buffer.alloc(0)
  stream.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    for (let end = buffered.indexOf(0); end !== -1; end = buffered.indexOf(0)) {
      each(buffered.subarray(0, end + 1))
      buffered = buffered.subarray(end + 1)
    }
  })
}
const parsed = (raw) => {
  try {
    return JSON.parse(raw.subarray(0, -1).toString())
  } catch {
    return undefined
  }
}
const failed = (message) => {
  const answer = { id: message.id, error: { code: -32000, message: "Kept by the relay" } }
  if (message.sessionId !== undefined) answer.sessionId = message.sessionId
  toDriver.write(JSON.stringify(answer) + "\\0")
}
// The ids of the commands passed to the browser whose answers are dropped.
const dropped = new Set()
// Ids of the relay's own commands, apart from the driver's, which count up.
let ownIds = 2 ** 30
let captured = false
// Whether a capture beyond the viewport was passed on yet, for \`dropsFirstWholePageAnswer\`.
let wholePageSeen = false
// How late \`slowsOpening\` passes a Session's making on: past any request's time in its test.
const openLateMs = ${10_000 * timeScale}
// Whether the browser has paused a response of 403, for \`slowsOpening\`.
let refusedSeen = false
messages(createReadStream(null, { fd: 3 }), (raw) => {
  const message = parsed(raw)
  const command = Number.isInteger(message?.id) ? message.method : undefined
  if (keeps === "slowsOpening") {
    if (refusedSeen && (command === "Target.createBrowserContext" || command === "Xrio.createSessionContext")) {
      return setTimeout(() => toBrowser.write(raw), openLateMs)
    }
    return toBrowser.write(raw)
  }
  if (command === "Page.captureScreenshot") {
    captured = true
    const wholePage = message.params?.captureBeyondViewport === true
    if (keeps === "fails") return failed(message)
    if (keeps === "crashes" && wholePage) {
      dropped.add(message.id)
      toBrowser.write(raw)
      const crash = { id: ownIds++, method: "Page.crash", sessionId: message.sessionId }
      dropped.add(crash.id)
      return toBrowser.write(JSON.stringify(crash) + "\\0")
    }
    if (keeps === "dropsFirstWholePageAnswer") {
      if (wholePage && !wholePageSeen) dropped.add(message.id)
      wholePageSeen ||= wholePage
    } else if ((keeps !== "dropsWholePageAnswers" && keeps !== "crashes") || wholePage) dropped.add(message.id)
  }
  if (command === "Page.getFrameTree" && captured) {
    if (keeps === "failsChecks") return failed(message)
    if (keeps === "withholdsChecks") return
  }
  toBrowser.write(raw)
})
messages(browser.stdio[4], (raw) => {
  const message = parsed(raw)
  if (message?.method === "Fetch.requestPaused" && message.params?.responseStatusCode === 403) refusedSeen = true
  if (Number.isInteger(message?.id) && message.method === undefined && dropped.delete(message.id)) return
  toDriver.write(raw)
})
`
    )
    yield* fileSystem.writeFileString(
      wrapper,
      `#!/bin/sh\nexec ${shellQuoted(process.execPath)} ${shellQuoted(relay)} "$@"\n`
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })

/**
 * The browser at `executablePath` behind a relay of its DevTools pipes that
 * counts what of response bodies the driver asks the browser for: the streams
 * of bodies it opens (`Fetch.takeResponseBodyAsStream`), and the bytes of each
 * answer to `IO.read`, which reads such a stream, and to
 * `Fetch.getResponseBody`, decoded from base64 where the answer says it is.
 * Everything is passed on as it came. Gives the path of a program to launch
 * as the browser, removed with the scope, and `bodyReads`, the counts so far
 * of every browser launched from it. Not for Windows, which does not run its
 * script.
 */
export const countingBodyReads = (executablePath: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* folderForWrapper(executablePath)
    const relay = path.join(directory, "relay.mjs")
    // One line for each stream opened and each answer read, appended by every launch.
    const records = path.join(directory, "body-reads")
    // The relay's splitting of a pipe into its messages, tested in `PipeMessages.test.ts`.
    const pipeMessages = pathToFileURL(path.join(import.meta.dirname, "PipeMessages.ts")).href
    const wrapper = path.join(directory, "browser")
    yield* fileSystem.writeFileString(records, "")
    yield* fileSystem.writeFileString(
      relay,
      `import { spawn } from "node:child_process"
import { pipeMessages } from ${JSON.stringify(pipeMessages)}
import { appendFileSync, createReadStream, createWriteStream } from "node:fs"
const browser = spawn(${JSON.stringify(executablePath)}, process.argv.slice(2), {
  stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"]
})
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => browser.kill(signal))
browser.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)))
const toDriver = createWriteStream(null, { fd: 4 })
const toBrowser = browser.stdio[3]
const parsed = (text) => {
  try {
    const message = JSON.parse(text)
    return message !== null && typeof message === "object" ? message : undefined
  } catch {
    return undefined
  }
}
const record = (line) => appendFileSync(${JSON.stringify(records)}, line + "\\n")
// The ids of the commands that read a body, whose answers are counted.
const reads = new Set()
createReadStream(null, { fd: 3 }).on("data", pipeMessages((raw, text) => {
  const message = parsed(text)
  if (message?.method === "Fetch.takeResponseBodyAsStream") record("stream")
  if ((message?.method === "IO.read" || message?.method === "Fetch.getResponseBody") && Number.isSafeInteger(message.id)) {
    reads.add(message.id)
  }
  toBrowser.write(raw)
}))
browser.stdio[4].on("data", pipeMessages((raw, text) => {
  const message = parsed(text)
  if (Number.isSafeInteger(message?.id) && message.method === undefined && reads.delete(message.id)) {
    const data = message.result?.data ?? message.result?.body
    if (typeof data === "string") {
      record(String(message.result.base64Encoded === true ? Buffer.from(data, "base64").length : Buffer.byteLength(data)))
    }
  }
  toDriver.write(raw)
}))
`
    )
    yield* fileSystem.writeFileString(
      wrapper,
      `#!/bin/sh\nexec ${shellQuoted(process.execPath)} ${shellQuoted(relay)} "$@"\n`
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    const bodyReads = fileSystem.readFileString(records).pipe(
      Effect.orDie,
      Effect.map((text) => {
        const lines = text.split("\n").filter((line) => line !== "")
        return {
          streams: lines.filter((line) => line === "stream").length,
          bytes: lines.filter((line) => line !== "stream").reduce((total, line) => total + Number(line), 0)
        }
      })
    )
    return { path: wrapper, bodyReads }
  })

/**
 * Whether the browser is Xrio Browser, asked here rather than of the Session
 * Pool: Xrio Browser refuses a Persona for another browser version, where any
 * other Chrome does not know the command.
 */
export const isXrioBrowser = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const [first] = yield* PersonaLibrary.read(personaLibraryFolder)
    const persona = first === undefined
      ? undefined
      : PersonaLibrary.complete(first[1].device, "en-US", "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
    if (persona === undefined) return false
    return yield* connection.send("Xrio.createSessionContext", { persona: { ...persona, browserVersion: "1.0.0.0" } })
      .pipe(
        Effect.as(true),
        Effect.catchTag("CdpProtocolError", (error) => Effect.succeed(!error.message.includes("wasn't found")))
      )
  })

/** Whether the browser at `executablePath` is Xrio Browser, asked in a launch of its own. */
export const isXrioBrowserAt = (executablePath: string) =>
  Effect.scoped(Effect.gen(function*() {
    const { connection } = yield* Browser.launch({
      executablePath,
      headless: true,
      screen: { width: 1920, height: 1080 },
      webRtcPolicy: "default",
      environment: Browser.environmentFrom(process.env)
    })
    return yield* isXrioBrowser(connection)
  }))

/**
 * The directory of the browser on `connection`, read from its version page,
 * as the Session Pool does not expose it.
 */
export const browserDirectory = (connection: Connection.Connection) =>
  Effect.gen(function*() {
    const path = yield* Path.Path
    const { targetId } = yield* connection.send("Target.createTarget", { url: "chrome://version" })
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const profile = yield* connection.attached(sessionId).send("Runtime.evaluate", {
      expression: "document.getElementById('profile_path')?.textContent",
      returnByValue: true
    }).pipe(
      Effect.flatMap(({ result }) =>
        typeof result.value === "string" && result.value.length > 0
          ? Effect.succeed(result.value)
          : Effect.fail("version page not ready")
      ),
      Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 })
    )
    assert.isTrue(path.isAbsolute(profile), "the browser reports an absolute profile path")
    yield* connection.send("Target.closeTarget", { targetId })
    return path.dirname(profile)
  })

/**
 * The browser at `executablePath` behind a relay of its DevTools pipes that
 * holds the browser's answer to each capture beyond the viewport, which a
 * whole-page Screenshot is, until the page's main frame has committed another
 * document since the capture was asked for, before the answer or after it, and
 * then for `settleMs` more, so that whoever asked has read that document's
 * events before it reads the answer. The main frame is the one the driver's
 * `Page.getFrameTree` names; another document is a `Page.frameNavigated` of
 * that frame whose loader differs from the one it had when the capture began. A
 * capture of a page whose main frame the relay has not yet seen named is passed
 * on unheld. Only a successful answer, a result with the image's data and no
 * error, is held. The relay reads a frame from the browser with the driver's
 * own `Frames.readFrame`, from the same bytes in the same order, which it
 * passes on as they came. A frame tree asked before a commit the relay has
 * since seen keeps that commit's loader. Only a successful answer to
 * `Page.getFrameTree` names the main frame, and only a commit of the frame a
 * capture began in releases it. Everything else, frames that are no message
 * among it, is passed on as it is, for the driver to judge.
 */
export const holdingWholePageCaptures = (executablePath: string, settleMs = 200) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* folderForWrapper(executablePath)
    const relay = path.join(directory, "relay.mjs")
    // The driver's own reading of the browser's messages, which Node runs from its TypeScript.
    const frames = pathToFileURL(path.join(import.meta.dirname, "..", "..", "driver", "src", "Frames.ts")).href
    // The relay's splitting of a pipe into its messages, tested in `PipeMessages.test.ts`.
    const pipeMessages = pathToFileURL(path.join(import.meta.dirname, "PipeMessages.ts")).href
    const wrapper = path.join(directory, "browser")
    // Messages on the pipes end with a NUL byte. The relay passes every one on
    // at once but a held answer, which it passes on once the main frame of the
    // page it was asked of has committed another document since it was asked,
    // whether that commit comes before the answer or after.
    yield* fileSystem.writeFileString(
      relay,
      `import { spawn } from "node:child_process"
import { readFrame } from ${JSON.stringify(frames)}
import { pipeMessages } from ${JSON.stringify(pipeMessages)}
import { createReadStream, createWriteStream } from "node:fs"
const browser = spawn(${JSON.stringify(executablePath)}, process.argv.slice(2), {
  stdio: ["inherit", "inherit", "inherit", "pipe", "pipe"]
})
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => browser.kill(signal))
browser.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)))
const toDriver = createWriteStream(null, { fd: 4 })
const toBrowser = browser.stdio[3]
// Each session's main frame and the loader of its document: the frame the
// driver's \`Page.getFrameTree\` names, and the loader of its last commit.
const documents = new Map()
// The \`Page.getFrameTree\` commands asked, by id, each with its session and
// how many main-frame commits that session had then.
const frameTrees = new Map()
// Each session's count of commits in its main frame.
const commits = new Map()
// Each capture beyond the viewport asked for, by its id: the session it was
// asked of, its main frame and document then, whether that frame has since
// committed another document, and the browser's answer, once it has come.
// The answer is passed on once both have come, in whichever order.
const captures = new Map()
const release = (id) => {
  const capture = captures.get(id)
  if (capture.committed && capture.answer !== undefined) {
    captures.delete(id)
    setTimeout(() => toDriver.write(capture.answer), ${settleMs})
  }
}
// A message's text as an object, or nothing for a frame that is not one.
const parsed = (text) => {
  try {
    const message = JSON.parse(text)
    return message !== null && typeof message === "object" ? message : undefined
  } catch {
    return undefined
  }
}
// Each pipe's messages, each with its own bytes and its text.
const messages = (stream, each) => stream.on("data", pipeMessages(each))
messages(createReadStream(null, { fd: 3 }), (raw, text) => {
  const message = parsed(text)
  if (message?.method === "Page.getFrameTree" && Number.isSafeInteger(message.id)) {
    frameTrees.set(message.id, { sessionId: message.sessionId, commits: commits.get(message.sessionId) ?? 0 })
  }
  // A capture of a page whose main frame is not yet known is not held.
  const shown = documents.get(message?.sessionId)
  if (
    message?.method === "Page.captureScreenshot" && message.params?.captureBeyondViewport === true &&
    Number.isSafeInteger(message.id) && shown !== undefined
  ) {
    captures.set(message.id, { sessionId: message.sessionId, shown: { ...shown }, committed: false, answer: undefined })
  }
  toBrowser.write(raw)
})
// The browser's output goes on to the driver byte for byte, each message as
// it came, but a held answer, which goes on later. The relay reads it as the
// driver does: its text as \`pipeMessages\` gives it, read by the driver's own
// \`readFrame\`. An empty message is passed on and not read, as the driver
// leaves it out.
const fromBrowser = (each) => messages(browser.stdio[4], (raw, text) => {
  if (text === "") toDriver.write(raw)
  else each(readFrame(text), raw)
})
fromBrowser((read, raw) => {
  const response = read !== undefined && "response" in read ? read.response : undefined
  const event = read !== undefined && "event" in read ? read.event : undefined
  if (response !== undefined && frameTrees.has(response.id)) {
    const { sessionId, commits: then } = frameTrees.get(response.id)
    frameTrees.delete(response.id)
    // Only a successful answer, which the driver takes as one, names the frame.
    const frame = response.error === undefined ? response.result?.frameTree?.frame : undefined
    const known = documents.get(sessionId)
    // An answer asked before a commit the relay has since seen names the
    // frame, but its loader is older than that commit's, which stands.
    const stale = (commits.get(sessionId) ?? 0) !== then && known?.frameId === frame?.id
    if (typeof frame?.id === "string" && typeof frame.loaderId === "string" && !stale) {
      documents.set(sessionId, { frameId: frame.id, loaderId: frame.loaderId })
    }
  }
  if (response !== undefined && captures.has(response.id)) {
    // Only a successful answer, a result with the image's data and no error,
    // is held; any other goes on as it is, for the driver to judge.
    if (response.error === undefined && typeof response.result?.data === "string") {
      captures.get(response.id).answer = raw
      release(response.id)
      return
    }
    captures.delete(response.id)
  }
  toDriver.write(raw)
  // A commit in the session's main frame. It is another document for a capture
  // whose loader differs from the one the frame had when the capture began.
  const frame = event?.method === "Page.frameNavigated" ? event.params?.frame : undefined
  const known = documents.get(event?.sessionId)
  if (known !== undefined && frame?.id === known.frameId && typeof frame.loaderId === "string") {
    known.loaderId = frame.loaderId
    commits.set(event.sessionId, (commits.get(event.sessionId) ?? 0) + 1)
  }
  if (typeof frame?.id === "string" && typeof frame.loaderId === "string") {
    // A capture is released only by its own frame, as it was when it began.
    for (const [id, capture] of captures) {
      if (
        capture.sessionId === event.sessionId && !capture.committed &&
        frame.id === capture.shown.frameId && frame.loaderId !== capture.shown.loaderId
      ) {
        capture.committed = true
        release(id)
      }
    }
  }
})
`
    )
    yield* fileSystem.writeFileString(
      wrapper,
      `#!/bin/sh\nexec ${shellQuoted(process.execPath)} ${shellQuoted(relay)} "$@"\n`
    )
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })
