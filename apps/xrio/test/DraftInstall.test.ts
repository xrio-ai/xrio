// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { SessionPool } from "@xrio-ai/engine"
import { signedList, trusting } from "@xrio-ai/engine/test/ReleaseSigning"
import { Effect, FileSystem, Option, Tracer } from "effect"
import { isAbsolute, join, resolve, sep } from "node:path"
import * as DraftInstall from "../scripts/DraftInstall.ts"
import * as BrowserBuilds from "../src/BrowserBuilds.ts"
import { archiveOf, listedBuild, listText, platform, releases, sha256 } from "./ServedBuilds.ts"
import { xrio } from "./Xrio.ts"

/** The build this checkout runs, which a draft of its release holds. */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)

/** Where a draft's archive is, as its list gives it: the release's own address, which the script never asks. */
const draftUrl = "https://example.com/releases/download/v0.0.0/xrio-browser.tar.gz"

/**
 * A draft in a folder of the case's own: its list, `listed`'s text signed by
 * the tests' key, and `archive` as its archive, with the script's working
 * folder beside them, not yet made.
 */
const draftOf = (listed: string, archive: Uint8Array) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const files: DraftInstall.DraftFiles = {
      list: join(folder, "release-list.json"),
      archive: join(folder, "xrio-browser.tar.gz"),
      platform,
      folder: join(folder, "work")
    }
    yield* fileSystem.writeFileString(files.list, signedList(listed))
    yield* fileSystem.writeFile(files.archive, archive)
    return files
  })

/** Why the script refused `files`, the tests' key trusted unless `trusted` is false. */
const refusalOf = (files: DraftInstall.DraftFiles, trusted = true) =>
  Effect.flip(DraftInstall.installDraft(files).pipe(trusted ? trusting() : (effect) => effect)).pipe(
    Effect.map((error) => error.message)
  )

/** Whether the script made its browser directory, as an install that began would. */
const browserDirectoryMade = (files: DraftInstall.DraftFiles) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    return yield* fileSystem.exists(DraftInstall.foldersIn(files.folder).browserDirectory)
  })

describe("DraftInstall.installDraft", () => {
  it.effect("refuses a list this checkout's own keys do not verify, installing nothing", () =>
    Effect.gen(function*() {
      const archive = Buffer.from("a".repeat(1_000))
      const files = yield* draftOf(listText([{ version: library, archive, url: draftUrl }]), archive)
      const message = yield* refusalOf(files, false)
      assert.include(message, "The draft's list is refused, as xrio browser install refuses it")
      assert.include(message, "it is signed by no key this release of xrio trusts")
      assert.isFalse(yield* browserDirectoryMade(files))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses an archive of another SHA-256 or length than the list gives, installing nothing", () =>
    Effect.gen(function*() {
      const archive = Buffer.from("a".repeat(1_000))
      const listed = listText([{ version: library, archive, url: draftUrl }])
      const other = yield* draftOf(listed, Buffer.from("b".repeat(1_000)))
      assert.include(yield* refusalOf(other), "has another SHA-256 than the draft's list gives")
      assert.isFalse(yield* browserDirectoryMade(other))
      const longer = yield* draftOf(listed, Buffer.from("a".repeat(1_001)))
      assert.include(yield* refusalOf(longer), "is 1001 bytes long, where the draft's list gives 1000")
      assert.isFalse(yield* browserDirectoryMade(longer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a draft with no download for the platform, or a platform other than this machine's", () =>
    Effect.gen(function*() {
      const archive = Buffer.from("a".repeat(1_000))
      const elsewhere = platform === "linux-x64" ? "win32-x64" : "linux-x64"
      const files = yield* draftOf(
        listText([{ version: library, archive, url: draftUrl, platform: elsewhere }]),
        archive
      )
      assert.include(
        yield* refusalOf(files),
        `The draft's newest build, Xrio Browser ${library}, has no download for ${platform}`
      )
      assert.include(
        yield* refusalOf({ ...files, platform: elsewhere }),
        `This machine is ${platform}, not ${elsewhere}`
      )
      assert.isFalse(yield* browserDirectoryMade(files))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it("reads a relative working folder from the working directory, as Windows' storage takes no path without a drive", () => {
    const { browserDirectory, stateDirectory } = DraftInstall.foldersIn("work")
    assert.isTrue(isAbsolute(browserDirectory) && isAbsolute(stateDirectory))
    assert.strictEqual(stateDirectory, resolve("work", "state"))
    // A `..` is kept as written, so that after a symbolic link the system reads it from where the link leads.
    assert.include(DraftInstall.foldersIn(["link", "..", "work"].join(sep)).stateDirectory, `${sep}..${sep}`)
  })

  it.effect("refuses a draft whose newest build this checkout does not run, installing nothing", () =>
    Effect.gen(function*() {
      const archive = Buffer.from("a".repeat(1_000))
      const [major = 0] = library.split(".").map(Number)
      const beyond = `${major + 1}.0.0.0`
      const files = yield* draftOf(listText([{ version: beyond, archive, url: draftUrl }]), archive)
      assert.include(
        yield* refusalOf(files),
        `The draft's newest build, Xrio Browser ${beyond}, is not one this checkout is made to run`
      )
      assert.isFalse(yield* browserDirectoryMade(files))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Storage's refusals give their reason in a field of their own, not in their
  // message. The message is the same on every system; the fixture, a link to a
  // folder not there, is POSIX's: on Windows the script's own look sees the
  // link as a state directory already there, and making one may need a right
  // an account lacks.
  it.effect.skipIf(process.platform === "win32")(
    "says why its state directory cannot keep the list, installing nothing",
    () =>
      Effect.gen(function*() {
        const archive = Buffer.from("a".repeat(1_000))
        const files = yield* draftOf(listText([{ version: library, archive, url: draftUrl }]), archive)
        // A link left where the state directory goes, to a folder not there: the
        // script finds no state directory, and Storage cannot make one.
        const fileSystem = yield* FileSystem.FileSystem
        const { stateDirectory } = DraftInstall.foldersIn(files.folder)
        yield* fileSystem.makeDirectory(files.folder)
        yield* fileSystem.symlink(join(files.folder, "absent"), stateDirectory)
        const message = yield* refusalOf(files)
        assert.match(message, /cannot keep the list: \S/)
        assert.isFalse(yield* browserDirectoryMade(files))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a working folder an earlier run used, before reading anything", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = Buffer.from("a".repeat(1_000))
      const files = yield* draftOf(listText([{ version: library, archive, url: draftUrl }]), archive)
      const { browserDirectory, stateDirectory } = DraftInstall.foldersIn(files.folder)
      for (const directory of [browserDirectory, stateDirectory]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true })
        assert.include(yield* refusalOf(files), `${directory} is there already, from an earlier run: give a new folder`)
        yield* fileSystem.remove(directory, { recursive: true })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** A tracer that keeps each span it starts in `spans`, started as the native tracer starts it. */
const recording = (spans: Array<Tracer.Span>) =>
  Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options)
      spans.push(span)
      return span
    }
  })

/**
 * The steps of `xrio browser install` the script has no use for: the settings and the browser directory
 * a person's command line names, where the script is given its folder; the
 * pin a release's package carries, where the script takes the same pin from
 * the draft's list, as the package's build writes it from that list; a build
 * installed before, which the script's new browser directory holds none of;
 * the line the command writes to say what it did, and the one it writes
 * where this machine is too small for the build's default Personas; and the location
 * database's step, which comes after the browser's and is not the draft's
 * archive.
 */
const installOnly = new Set([
  "xrio.browser.readForBuilds",
  "Output.writeOwnOutput",
  "PinnedBuild.read",
  "BrowserBuilds.current",
  "BrowserBuilds.findInstalled",
  "LocationDatabaseStep.take",
  "MachineWarning.sayMachineWarning"
])

/**
 * The steps of our modules a run took itself, below the span named `root`,
 * by the names of their spans, sorted: each operation is an `Effect.fn`
 * named after its module, such as `BrowserBuilds.install`. A step is a span
 * whose nearest span above it, past the run's own, named with `own` first,
 * is `root`: the run's own may be arranged in any way that keeps the steps
 * they take. What a step does below it is the same function's in both runs,
 * and is left out, as it can differ from run to run with the timing alone, as
 * whether a browser's folder is still held when it closes. The steps
 * `installOnly` names are left out too, with the steps below them.
 */
const stepsBelow = (spans: ReadonlyArray<Tracer.Span>, root: string, own: string) => {
  const names = new Set<string>()
  for (const span of spans) {
    if (span.name.startsWith(own) || installOnly.has(span.name)) continue
    let parent = span.parent
    while (
      Option.isSome(parent) && parent.value._tag === "Span" && parent.value.name !== root
      && parent.value.name.startsWith(own) && !installOnly.has(parent.value.name)
    ) {
      parent = parent.value.parent
    }
    if (Option.isSome(parent) && parent.value._tag === "Span" && parent.value.name === root) names.add(span.name)
  }
  return [...names].toSorted()
}

// Not on Windows, whose stand-in build is a copy of Node made in seconds: the cases of BrowserCommand.test.ts that
// install one there hold the install's own steps there.
describe.skipIf(process.platform === "win32")("install-draft and xrio browser install", () => {
  // On the live clock, as the install waits for the stand-in browser to start on it.
  it.live("take the same steps of our modules, from the list to the build installed, and install the same build", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const archive = yield* archiveOf(library)
      // `xrio browser install`, with the release's pin and its list on 127.0.0.1, and a location database of the
      // user's own, so that its step fetches none.
      const scratch = yield* fileSystem.makeTempDirectoryScoped()
      const pinFile = join(scratch, "pinned-build.json")
      yield* fileSystem.writeFileString(
        pinFile,
        JSON.stringify({ version: library, downloads: { [platform]: { build: listedBuild, sha256: sha256(archive) } } })
      )
      // A rebuild of the version listed first, as the list's writer puts one: the pinned build is still the one
      // installed, as it is the draft's newest build the script installs.
      const rebuild = yield* archiveOf(library, { licenses: { "LICENSE.rebuild": "a rebuild\n" } })
      const { list } = yield* releases([
        { version: library, archive: rebuild, build: "1".repeat(16), file: "rebuild.tar.gz" },
        { version: library, archive }
      ])
      const installs = join(scratch, "browsers")
      const commandSpans: Array<Tracer.Span> = []
      const installed = yield* xrio(["browser", "install", "--release-list", list, "--browser-directory", installs], {
        env: { XRIO_BROWSER_PATH: undefined, XRIO_LOCATION_DATABASE: join(scratch, "own.mmdb") },
        pinFile
      }).pipe(Effect.withTracer(recording(commandSpans)))
      assert.strictEqual(installed.code, 0, installed.stderr)
      // The script, on a draft whose list gives the archive at the release's own address.
      const files = yield* draftOf(listText([{ version: library, archive, url: draftUrl }]), archive)
      const scriptSpans: Array<Tracer.Span> = []
      const done = yield* DraftInstall.installDraft(files).pipe(trusting(), Effect.withTracer(recording(scriptSpans)))
      assert.strictEqual(done.version, library)
      const command = stepsBelow(commandSpans, "xrio.browser.install", "xrio.")
      const script = stepsBelow(scriptSpans, "DraftInstall.installDraft", "DraftInstall.")
      // Seen at all: a tracer the runs did not use would leave both empty, and alike.
      for (
        const step of [
          "VerifiedLists.readNewer",
          "SessionPool.runnableBuilds",
          "PinnedBuild.downloadIn",
          "BrowserBuilds.install"
        ]
      ) {
        assert.include(script, step)
      }
      assert.deepStrictEqual(script, command)
      // The script's own steps are traced too, as every operation is.
      assert.include(scriptSpans.map(({ name }) => name), "DraftInstall.loopback")
      // The same build, the pinned one and not the rebuild listed before it.
      const defaultFile = BrowserBuilds.currentName(yield* SessionPool.runnableBuilds())
        ?? assert.fail("this release is made for no version")
      assert.deepStrictEqual(
        JSON.parse(
          yield* fileSystem.readFileString(join(DraftInstall.foldersIn(files.folder).browserDirectory, defaultFile))
        ),
        JSON.parse(yield* fileSystem.readFileString(join(installs, defaultFile)))
      )
      // The Session's step leaves the working folder's own config and database as they were, and no Engine running:
      // the stand-in build reads no page, so the step is refused once the command, and its Engine, have ended.
      const own = { "xrio.yaml": "# the user's own settings\n", "location.mmdb": "the user's own database\n" }
      for (const [name, text] of Object.entries(own)) yield* fileSystem.writeFileString(join(files.folder, name), text)
      const refusal = yield* Effect.flip(DraftInstall.sessionFrom(files.folder))
      assert.include(refusal.message, "xrio fetch exited with")
      for (const [name, text] of Object.entries(own)) {
        assert.strictEqual(yield* fileSystem.readFileString(join(files.folder, name)), text, name)
      }
      const { stateDirectory } = DraftInstall.foldersIn(files.folder)
      assert.isFalse(yield* fileSystem.exists(join(stateDirectory, "engine.json")), "an Engine still runs")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
