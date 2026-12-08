// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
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
 * The CodeIntegrity Operational log's events 3033 written from `from` to now,
 * as `wevtutil` gives them in text. Each says which process tried to load
 * which image that did not meet Microsoft's signing level, both by their
 * device paths. A log that cannot be read fails the case, so that a refusal
 * nothing records never passes as one.
 */
const refusalsSince = (from: Date) =>
  Effect.callback<string, CodeIntegrityLogError>((resume) => {
    const window = `@SystemTime>='${from.toISOString()}' and @SystemTime<='${new Date().toISOString()}'`
    execFile(
      win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "wevtutil.exe"),
      [
        "qe",
        "Microsoft-Windows-CodeIntegrity/Operational",
        `/q:*[System[(EventID=3033) and TimeCreated[${window}]]]`,
        "/f:text",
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

/**
 * A pattern for `path`, a file under the browser's copy, as the CodeIntegrity
 * log names it: on its volume's device, by its full, long path, so that a
 * temporary folder given in its short form still matches.
 */
const devicePath = (path: string): string => {
  const long = join(realpathSync.native(dirname(path)), win32.basename(path))
  const escaped = long.replace(/^[A-Za-z]:/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return `\\\\Device\\\\HarddiskVolume\\d+${escaped}`
}

/**
 * A copy of the browser's whole folder, in a temporary folder that is removed
 * by its path with the scope, once the browser started from it has closed.
 */
const copyOfBrowser = Effect.fn("CodeIntegrity.copyOfBrowser")(function*() {
  const executable = process.env["XRIO_BROWSER_PATH"]
  assert.isDefined(executable, "XRIO_BROWSER_PATH names the build")
  const fileSystem = yield* FileSystem.FileSystem
  const folder = join(yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-parity-code-integrity-" }), "browser")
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
        assert.notMatch(yield* refusalsSince(started), new RegExp(devicePath(join(copy.folder, "chrome.exe")), "i"))
      })
  )

  // Patch "Admit the codec library to Windows renderers": the codec library
  // is admitted by its exact name and path, not as any library beside the
  // browser. The same bytes under another name, which chrome.dll is made to
  // import instead, are refused, and the renderer exits as it starts.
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
        yield* Page.open(yield* BrowserContext.make(connection)).pipe(Effect.ignore, Effect.forkScoped)
        const crash = yield* crashed.pipe(Stream.runHead, Effect.timeout(browserEventBound))
        assert.isTrue(crash._tag === "Some", "a renderer ended")
        assert.strictEqual(crash._tag === "Some" ? crash.value.errorCode : undefined, missingData)
        // Exit code 7 says only that chrome.dll did not load; the log says why.
        const refusal = `\\(${devicePath(copy.executable)}\\) attempted to load ${
          devicePath(join(copy.folder, renamedLibrary))
        } that did not meet the Microsoft signing level requirements`
        assert.match(yield* refusalsSince(started), new RegExp(refusal, "i"))
      })
  )
})
