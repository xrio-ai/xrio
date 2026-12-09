// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Schedule, Schema, Stream } from "effect"
import { execFile } from "node:child_process"
import { dirname, join, win32 } from "node:path"
import { browserEventBound, launch } from "./Launch.ts"
import { renameImport } from "./PortableExecutable.ts"

/**
 * On Windows, a renderer started from chrome.exe loads only images Microsoft
 * signed and the libraries the browser names by their full paths. A build
 * with AddressSanitizer leaves that rule out, as Chromium does, so the cases
 * that hold it run on Windows builds without it.
 */
const ruleApplies = process.platform === "win32" && process.env["XRIO_BROWSER_VARIANT"] !== "asan"

/** The codecs' own library, which chrome.dll imports, and the name the refused copy takes. */
const codecLibrary = "ffmpeg.dll"
const renamedLibrary = "ffmpeh.dll"

/**
 * What chrome.exe exits with when it cannot load chrome.dll
 * (CHROME_RESULT_CODE_MISSING_DATA), as a renderer does when the rule refuses
 * a library chrome.dll imports.
 */
const missingData = 7

class CodeIntegrityLogError extends Schema.TaggedError<CodeIntegrityLogError>()("CodeIntegrityLogError", {
  message: Schema.String
}) {}

/**
 * One event 3033 of the CodeIntegrity Operational log: `process` tried to load
 * `image`, which did not meet Microsoft's signing level. Both are device
 * paths, as the event's own data gives them, whatever language Windows
 * renders its message in.
 */
interface Refusal {
  readonly process: string
  readonly image: string
}

const xmlText = (text: string) =>
  text.replace(
    /&(lt|gt|quot|apos|amp);/g,
    (_, name: string) => ({ lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" })[name] ?? ""
  )

/** An event's data field by its name, as `wevtutil` writes it in XML. */
const dataField = (event: string, name: string) => {
  const value = new RegExp(`<Data Name=['"]${name}['"]>([^<]*)</Data>`).exec(event)?.[1]
  return value === undefined ? undefined : xmlText(value)
}

/**
 * The CodeIntegrity Operational log's events 3033 written from `from` to now,
 * read from their structured data. A log that cannot be read, or an event
 * without its two paths, fails the case, so that a refusal nothing records
 * never passes as one.
 */
const refusalsSince = Effect.fn("CodeIntegrity.refusalsSince")(function*(from: Date) {
  const window = `@SystemTime>='${from.toISOString()}' and @SystemTime<='${new Date().toISOString()}'`
  const xml = yield* Effect.callback<string, CodeIntegrityLogError>((resume) => {
    execFile(
      win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "wevtutil.exe"),
      [
        "qe",
        "Microsoft-Windows-CodeIntegrity/Operational",
        `/q:*[System[(EventID=3033) and TimeCreated[${window}]]]`,
        "/f:xml",
        "/c:1000"
      ],
      { windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resume(
          error === null
            ? Effect.succeed(stdout)
            : Effect.fail(
              new CodeIntegrityLogError({ message: `wevtutil cannot read the log: ${error.message} ${stderr}` })
            )
        )
    )
  })
  const refusals: Array<Refusal> = []
  for (const [event] of xml.matchAll(/<Event[\s>][\s\S]*?<\/Event>/g)) {
    const loader = dataField(event, "ProcessNameBuffer")
    const image = dataField(event, "FileNameBuffer")
    if (loader === undefined || image === undefined) {
      return yield* new CodeIntegrityLogError({ message: `an event 3033 without its two paths: ${event}` })
    }
    refusals.push({ process: loader, image })
  }
  return refusals
})

/** `path` as a pattern for its place on its volume, after the volume's device. */
const onDevice = (path: string) => path.replace(/^[A-Za-z]:/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * A pattern for the whole of `path`, a file under the browser's copy, as the
 * CodeIntegrity log names it: on its volume's device, in either of two forms.
 * The log names a process by the path it was started by, which keeps a
 * folder given in its short (8.3) form, as a hosted runner's temporary folder
 * is, and an image it refused by its full, long path.
 */
const devicePath = Effect.fn("CodeIntegrity.devicePath")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const long = join(yield* fileSystem.realPath(dirname(path)), win32.basename(path))
  return new RegExp(`^\\\\Device\\\\HarddiskVolume\\d+(?:${onDevice(path)}|${onDevice(long)})$`, "i")
})

/**
 * How long the copy's removal waits out a file Windows still holds. On a
 * hosted runner, right after the browser started from the copy has closed,
 * no process whose program or command line names the copy is left, yet its
 * removal can find a file busy; 10 seconds later it succeeds. What holds the
 * file then is outside the browser, so the removal waits for it, within a
 * browser event's bound, and fails on anything but a busy file.
 */
const releaseWait = Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: browserEventBound }))

/** Removes the copy's temporary folder, waiting out a busy file as `releaseWait` says. */
const removeCopy = Effect.fn("CodeIntegrity.removeCopy")(function*(temporary: string) {
  const fileSystem = yield* FileSystem.FileSystem
  yield* fileSystem.remove(temporary, { recursive: true }).pipe(
    Effect.retry({ while: (error) => error.reason._tag === "Busy", schedule: releaseWait })
  )
})

/**
 * A copy of the browser's whole folder, in a temporary folder that is removed
 * by its path with the scope, once the browser started from it has closed.
 */
const copyOfBrowser = Effect.fn("CodeIntegrity.copyOfBrowser")(function*() {
  const executable = process.env["XRIO_BROWSER_PATH"]
  assert.isDefined(executable, "XRIO_BROWSER_PATH names the build")
  const fileSystem = yield* FileSystem.FileSystem
  const temporary = yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "xrio-parity-code-integrity-" }),
    (made) => removeCopy(made).pipe(Effect.orDie)
  )
  const folder = join(temporary, "browser")
  yield* fileSystem.copy(dirname(executable), folder)
  return { folder, executable: join(folder, "chrome.exe") }
})

/** Opens a page in a fresh BrowserContext; it answers only once its renderer runs. */
const openPage = Effect.fn("CodeIntegrity.openPage")(function*(executable?: string) {
  const connection = yield* launch([], undefined, {}, undefined, executable)
  const page = yield* Page.open(yield* BrowserContext.make(connection))
  const { frameTree } = yield* page.send("Page.getFrameTree", {})
  return frameTree.frame.url
})

layer(NodeServices.layer, { excludeTestServices: true })("CodeIntegrity", (it) => {
  // Patch "Admit the codec library to Windows renderers": without it, every
  // renderer on Windows exits as it starts, and a page never answers.
  it.effect("a driven page's renderer starts and answers Page.enable", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* openPage(), "about:blank")
    }))

  // The control for the case after it: a copy of the folder, unchanged, runs
  // pages as the folder itself does, and the rule refuses nothing in it.
  it.effect.skipIf(!ruleApplies)(
    "a copy of the browser's folder starts a page's renderer",
    () =>
      Effect.gen(function*() {
        const started = new Date()
        const copy = yield* copyOfBrowser()
        assert.strictEqual(yield* openPage(copy.executable), "about:blank")
        const copied = yield* devicePath(copy.executable)
        const refused = (yield* refusalsSince(started)).filter((refusal) => copied.test(refusal.process))
        assert.deepStrictEqual(refused, [], "no image refused to the copy's processes")
      })
  )

  // Patch "Admit the codec library to Windows renderers": the codec library
  // is admitted by its name. The same bytes under another name, which
  // chrome.dll is made to import instead, are refused, and the renderer exits
  // as it starts. That the name is joined to the browser's own folder, as
  // chrome.dll's is, is the patch's source: Chromium's GetModulePath, whose
  // full path the sandbox opens the file by.
  it.effect.skipIf(!ruleApplies)(
    "the codec library under another name is refused in a renderer",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const started = new Date()
        const copy = yield* copyOfBrowser()
        const library = join(copy.folder, "chrome.dll")
        const original = yield* fileSystem.readFile(library)
        // A copy: readFile gives a Buffer, whose slice shares its memory.
        const rewritten = new Uint8Array(original)
        assert.deepStrictEqual(renameImport(rewritten, codecLibrary, renamedLibrary), { rewritten: 1 })
        const changed: Array<number> = []
        for (let offset = 0; offset < rewritten.length; offset++) {
          if (rewritten[offset] !== original[offset]) changed.push(offset)
        }
        assert.lengthOf(changed, 1, "only the import's name changed, in its one differing letter")
        yield* fileSystem.writeFile(library, rewritten)
        yield* fileSystem.copy(join(copy.folder, codecLibrary), join(copy.folder, renamedLibrary))

        // The browser's own process runs outside the rule, so it starts from
        // the rewritten copy: launch waits for it to answer.
        const connection = yield* launch([], undefined, {}, undefined, copy.executable)
        yield* connection.send("Target.setDiscoverTargets", { discover: true })
        const crashed = yield* connection.listen("Target.targetCrashed")
        const browserContext = yield* BrowserContext.make(connection)
        // The case's own page: the launch's first tab has a renderer too.
        const { targetId } = yield* connection.send("Target.createTarget", {
          url: "about:blank",
          browserContextId: browserContext.id
        })
        const crash = yield* crashed.pipe(
          Stream.filter((event) => event.targetId === targetId),
          Stream.runHead,
          Effect.timeout(browserEventBound)
        )
        assert.isTrue(crash._tag === "Some", "the case's page's renderer ended")
        assert.strictEqual(crash._tag === "Some" ? crash.value.errorCode : undefined, missingData)
        // Exit code 7 says only that chrome.dll did not load; the log says
        // why. Windows can write the event after the crash is reported, so it
        // is read until it is there, within the bound a browser's event has.
        const loader = yield* devicePath(copy.executable)
        const image = yield* devicePath(join(copy.folder, renamedLibrary))
        const recorded = yield* refusalsSince(started).pipe(
          Effect.map((refusals) =>
            refusals.some((refusal) => loader.test(refusal.process) && image.test(refusal.image))
          ),
          Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("500 millis") }),
          Effect.timeout(browserEventBound)
        )
        assert.isTrue(recorded, "event 3033 records the copy's chrome.exe refused the renamed library")
      })
  )
})
