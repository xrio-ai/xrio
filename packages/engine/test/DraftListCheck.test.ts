// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll } from "vitest"
import { checkedList, type CheckOptions } from "../scripts/DraftListCheck.ts"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import { buildEpoch } from "./MaxMindDb.ts"
import { archiveIn, databaseIn, firstBuild, macExecutable, windowsExecutable } from "./ReleaseFiles.ts"
import { makeTestKey, signedList, testKey } from "./ReleaseSigning.ts"

const at = "https://github.com/o/r/releases/download/browser-150.0.7800.12/"
const earlierAt = "https://github.com/o/r/releases/download/browser-150.0.7800.11/"
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

// The release's files, made once for this file's tests, as the packing tool and DB-IP make them.
const folder = mkdtempSync(join(tmpdir(), "draft-list-"))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const archivePath = archiveIn(folder, "xrio-browser-150.0.7800.12-linux-x64.tar.xz", { version: "150.0.7800.12" })
// Signed, as the release gives it, with an identifier of its own.
const macBuild = "00112233aabbccdd"
const macArchivePath = archiveIn(folder, "xrio-browser-150.0.7800.12-darwin-arm64.tar.xz", {
  version: "150.0.7800.12",
  build: macBuild,
  macOS: true
})
// Signed, as the release gives it, with an identifier of its own.
const windowsBuild = "4455667788990011"
const windowsArchivePath = archiveIn(folder, "xrio-browser-150.0.7800.12-win32-x64.tar.xz", {
  version: "150.0.7800.12",
  build: windowsBuild,
  windows: true
})
const databasePath = databaseIn(folder)
const archive = { name: basename(archivePath), bytes: readFileSync(archivePath) }
const macArchive = { name: basename(macArchivePath), bytes: readFileSync(macArchivePath) }
const windowsArchive = { name: basename(windowsArchivePath), bytes: readFileSync(windowsArchivePath) }
const database = { name: basename(databasePath), bytes: readFileSync(databasePath) }

/** A file's record as the list's writer gives it, under `at`. */
const recordOf = (file: { name: string; bytes: Uint8Array }) => ({
  url: `${at}${file.name}`,
  sha256: sha256(file.bytes),
  size: file.bytes.length
})

/** How a test's newest build differs from the one the writer would give. */
interface Changes {
  /** Fields of its archive's download, in place of the writer's; one set to undefined is left out. */
  readonly archive?: Readonly<Record<string, unknown>>
  /** Fields of its location database, in place of the writer's, or null for none. */
  readonly database?: Readonly<Record<string, unknown>> | null
  /** Downloads for other platforms, beside its archive's. */
  readonly others?: Readonly<Record<string, unknown>>
}

/** This release's build, naming its archive and its database, as `changes` leave it. */
const newest = (changes: Changes = {}) => ({
  version: "150.0.7800.12",
  security: true,
  downloads: {
    "linux-x64": {
      ...recordOf(archive),
      executable: "chrome",
      build: firstBuild,
      personaSchema: 1,
      ...changes.archive
    },
    ...changes.others
  },
  ...(changes.database === null
    ? {}
    : { locationDatabase: { ...recordOf(database), buildEpoch, ...changes.database } })
})

/** The list of the release published before this one, with a field the Engine does not read. */
const earlierList = {
  issuedAt: 1764000000000,
  note: "a field the Engine does not read",
  builds: [{
    version: "150.0.7800.11",
    security: false,
    downloads: {
      "linux-x64": {
        url: `${earlierAt}xrio-browser-150.0.7800.11-linux-x64.tar.xz`,
        sha256: "a".repeat(64),
        size: 1,
        executable: "chrome",
        build: "fedcba9876543210",
        personaSchema: 1
      }
    },
    locationDatabase: {
      url: `${earlierAt}dbip-city-lite-2026-11.mmdb.gz`,
      sha256: "b".repeat(64),
      size: 1,
      buildEpoch: 1
    }
  }]
}

const signed = (list: unknown, keys = [testKey]) => Buffer.from(signedList(list, keys))

/** The draft's list: the earlier list with `build` added first, issued later, and `fields` over it. */
const draftList = (build: unknown = newest(), fields: Readonly<Record<string, unknown>> = {}) => ({
  ...earlierList,
  issuedAt: 1764900000000,
  builds: [build, ...earlierList.builds],
  ...fields
})

/** The text `served`, a list as it is served, signs, as the list's writer wrote it; none where it is no such list. */
const signedTextOf = (served: Uint8Array): Uint8Array => {
  try {
    const { list } = JSON.parse(Buffer.from(served).toString("utf8"))
    return typeof list === "string" ? Buffer.from(list, "utf8") : Buffer.alloc(0)
  } catch {
    return Buffer.alloc(0)
  }
}

/**
 * The check of `options`, of the release's files and, unless `options` give
 * another, of the text `options.served` signs as the writer's: its refusal's
 * message, or "passed".
 */
const check = (options: Partial<CheckOptions> & Pick<CheckOptions, "served">) =>
  checkedList({
    earlier: signed(earlierList),
    downloadsAt: at,
    archives: [{ platform: "linux-x64", path: archivePath }],
    locationDatabase: databasePath,
    unsigned: signedTextOf(options.served),
    ...options
  }).pipe(
    Effect.map(() => "passed"),
    Effect.catchTag("ListRefused", (error) => Effect.succeed(error.message))
  )

const refuses = (why: string, options: Partial<CheckOptions> & Pick<CheckOptions, "served">) =>
  Effect.map(check(options), (found) => assert.include(found, why))

// Trusting the tests' own key, which signs each list.
const trustingTestKey = Layer.succeed(ReleaseKeys.Trusted, [testKey.trusted])

layer(Layer.merge(NodeServices.layer, trustingTestKey), { excludeTestServices: true })("DraftListCheck", (it) => {
  it.effect("passes the earlier list with this release's build added first, signed by a trusted key", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* check({ served: signed(draftList()) }), "passed")
      // The first release: no list before it, and its build alone.
      assert.strictEqual(
        yield* check({ served: signed({ issuedAt: 1764900000000, builds: [newest()] }), earlier: undefined }),
        "passed"
      )
      // Signed by another key besides one it trusts, as while one key replaces another.
      assert.strictEqual(yield* check({ served: signed(draftList(), [makeTestKey(), testKey]) }), "passed")
    }))

  it.effect("refuses a list an Engine refuses: unsigned, signed by another key, or not a list", () =>
    Effect.gen(function*() {
      yield* refuses("its signature is refused: it is not signed", {
        served: Buffer.from(ReleaseList.servedText(JSON.stringify(draftList()), []))
      })
      yield* refuses("it is signed by no key this release of xrio trusts", {
        served: signed(draftList(), [makeTestKey()])
      })
      yield* refuses("it is no signed release list", { served: Buffer.from(JSON.stringify(draftList())) })
      yield* refuses("The draft's list names no build", { served: signed({ issuedAt: 1764900000000, builds: [] }) })
      yield* refuses("The earlier list is refused, as an Engine refuses it: its signature is refused", {
        served: signed(draftList()),
        earlier: signed(earlierList, [makeTestKey()])
      })
    }))

  it.effect("refuses a stable draft list containing a retired nightly build", () =>
    refuses("The stable draft's list contains a nightly build", {
      served: signed({ ...draftList(), builds: [{ ...newest(), channel: "next" }] }),
      earlier: undefined
    }))

  it.effect("refuses every list while this release trusts no key", () =>
    Effect.provideService(
      refuses("this release of xrio trusts no key to sign it yet", { served: signed(draftList()) }),
      ReleaseKeys.Trusted,
      []
    ))

  it.effect("refuses a list longer than an Engine reads, and takes one of that length", () =>
    Effect.gen(function*() {
      const list = signed(draftList())
      // JSON's own whitespace after the list, which the Engine's reader takes.
      const ofLength = (bytes: number) => Buffer.concat([list, Buffer.from(" ".repeat(bytes - list.length))])
      assert.strictEqual(yield* check({ served: ofLength(ReleaseList.maxListBytes) }), "passed")
      yield* refuses(
        `is ${ReleaseList.maxListBytes + 1} bytes long, past the ${ReleaseList.maxListBytes} an Engine reads`,
        {
          served: ofLength(ReleaseList.maxListBytes + 1)
        }
      )
      yield* refuses("The earlier list is", {
        served: list,
        earlier: Buffer.concat([signed(earlierList), Buffer.from(" ".repeat(ReleaseList.maxListBytes))])
      })
    }))

  it.effect("refuses a list an Engine that kept the earlier list refuses", () =>
    Effect.gen(function*() {
      yield* refuses("An Engine that kept the earlier list refuses it: it was issued at 2025-11-", {
        served: signed(draftList(newest(), { issuedAt: 1763000000000 }))
      })
      // Issued at once: an Engine keeps the list whose signed text has the greater SHA-256, so the first note
      // that makes the draft's lesser makes a list it refuses.
      const atOnce = (note: number) => draftList(newest(), { issuedAt: earlierList.issuedAt, note })
      const earlierDigest = sha256(JSON.stringify(earlierList))
      const note = Array.from({ length: 64 }, (_, n) => n).find((n) =>
        sha256(JSON.stringify(atOnce(n))) < earlierDigest
      )
      assert.isDefined(note)
      yield* refuses("as was another list read here earlier, which is the one kept", {
        served: signed(atOnce(note ?? 0))
      })
    }))

  it.effect("refuses a list that is not the earlier list with one build added first", () =>
    Effect.gen(function*() {
      const notEarlier = "It is not the earlier list with one build added first"
      yield* refuses(notEarlier, { served: signed(draftList(newest(), { note: "changed" })) })
      yield* refuses(notEarlier, { served: signed(draftList(newest(), { added: true })) })
      const { note: _note, ...withoutNote } = draftList()
      yield* refuses(notEarlier, { served: signed(withoutNote) })
      yield* refuses(notEarlier, {
        served: signed({ ...draftList(), builds: [newest(), { ...earlierList.builds[0], security: true }] })
      })
      yield* refuses(notEarlier, { served: signed({ ...draftList(), builds: [newest()] }) })
      yield* refuses("It holds builds before its newest, though no release was published before this one", {
        served: signed(draftList()),
        earlier: undefined
      })
    }))

  it.effect("refuses a newest build that names a file by another URL than this release's, whatever its SHA-256", () =>
    Effect.gen(function*() {
      // A discarded draft's list, of the same files, under the tag of that draft.
      const discarded = "https://github.com/o/r/releases/download/browser-150.0.7800.12-1/"
      yield* refuses(`is not ${archive.name} of this release, but ${discarded}${archive.name}`, {
        served: signed(draftList(newest({ archive: { url: `${discarded}${archive.name}` } })))
      })
      yield* refuses("is not written as", {
        served: signed(draftList(newest({ database: { url: at.replace("github.com", "GitHub.com") + database.name } })))
      })
    }))

  it.effect("refuses each file given another's place: the archive as the database, or the database as the archive", () =>
    Effect.gen(function*() {
      const swapped = newest({ archive: recordOf(database), database: recordOf(archive) })
      yield* refuses(`Its newest build's download for linux-x64 is not ${archive.name} of this release`, {
        served: signed(draftList(swapped))
      })
    }))

  it.effect("refuses a newest build whose SHA-256 or length is not the file's", () =>
    Effect.gen(function*() {
      yield* refuses(`gives ${archive.name} other sha256 than the list's writer reads from the file`, {
        served: signed(draftList(newest({ archive: { sha256: "e".repeat(64) } })))
      })
      yield* refuses(`gives ${database.name} other size than the list's writer reads from the file`, {
        served: signed(draftList(newest({ database: { size: database.bytes.length + 1 } })))
      })
    }))

  it.effect("passes a macOS archive's download whose executable is its app's, and refuses one that names chrome", () =>
    Effect.gen(function*() {
      const archives = [
        { platform: "linux-x64", path: archivePath },
        { platform: "darwin-arm64", path: macArchivePath }
      ]
      const macRecord = { ...recordOf(macArchive), executable: macExecutable, build: macBuild, personaSchema: 1 }
      assert.strictEqual(
        yield* check({ served: signed(draftList(newest({ others: { "darwin-arm64": macRecord } }))), archives }),
        "passed"
      )
      yield* refuses(`download for darwin-arm64 gives ${macArchive.name} other executable than`, {
        served: signed(draftList(newest({ others: { "darwin-arm64": { ...macRecord, executable: "chrome" } } }))),
        archives
      })
    }))

  it.effect("passes a Windows archive's download whose executable is chrome.exe, and refuses one that names chrome", () =>
    Effect.gen(function*() {
      const archives = [
        { platform: "linux-x64", path: archivePath },
        { platform: "win32-x64", path: windowsArchivePath }
      ]
      const windowsRecord = {
        ...recordOf(windowsArchive),
        executable: windowsExecutable,
        build: windowsBuild,
        personaSchema: 1
      }
      assert.strictEqual(
        yield* check({ served: signed(draftList(newest({ others: { "win32-x64": windowsRecord } }))), archives }),
        "passed"
      )
      yield* refuses(`download for win32-x64 gives ${windowsArchive.name} other executable than`, {
        served: signed(draftList(newest({ others: { "win32-x64": { ...windowsRecord, executable: "chrome" } } }))),
        archives
      })
    }))

  it.effect("refuses a newest build with downloads for other platforms than the archives', or a record left out", () =>
    Effect.gen(function*() {
      yield* refuses("has downloads for linux-arm64, linux-x64, not for linux-x64", {
        served: signed(draftList(newest({ others: { "linux-arm64": recordOf(archive) } })))
      })
      yield* refuses(`download for linux-x64 gives ${archive.name} other executable than`, {
        served: signed(draftList(newest({ archive: { executable: undefined } })))
      })
      yield* refuses(`location database gives ${database.name} other buildEpoch, sha256, size, url than`, {
        served: signed(draftList(newest({ database: null })))
      })
    }))

  it.effect("refuses a list that does not sign the writer's text byte for byte, as one that says another security", () =>
    Effect.gen(function*() {
      const notWritten = "The draft's list does not sign, byte for byte, the text the list's writer wrote in the run"
      const written = JSON.stringify(draftList())
      // The writer marked the build a security one, and the list signed says it is not.
      yield* refuses(notWritten, {
        served: signed(draftList({ ...newest(), security: false })),
        unsigned: Buffer.from(written)
      })
      // The same list, as JSON, with one more byte.
      yield* refuses(notWritten, { served: signed(draftList()), unsigned: Buffer.from(`${written}\n`) })
      assert.strictEqual(yield* check({ served: signed(written), unsigned: Buffer.from(written) }), "passed")
    }))

  it.effect("refuses a newest build whose fields are not those the list's writer reads from the files", () =>
    Effect.gen(function*() {
      yield* refuses(
        "Its newest build is 150.0.7800.13, but xrio-browser-150.0.7800.12-linux-x64.tar.xz holds a build of 150.0.7800.12",
        {
          served: signed(draftList({ ...newest(), version: "150.0.7800.13" }))
        }
      )
      // An executable the archive does not hold, as the Engine would fail to run it once installed.
      yield* refuses(`gives ${archive.name} other executable than`, {
        served: signed(draftList(newest({ archive: { executable: "chrome-wrapper" } })))
      })
      yield* refuses(`gives ${archive.name} other build than`, {
        served: signed(draftList(newest({ archive: { build: "fedcba9876543210" } })))
      })
      yield* refuses(`gives ${archive.name} other note than`, {
        served: signed(draftList(newest({ archive: { note: "a field the writer does not write" } })))
      })
      yield* refuses(`gives ${database.name} other buildEpoch than`, {
        served: signed(draftList(newest({ database: { buildEpoch: buildEpoch + 86_400 } })))
      })
    }))

  it.effect("refuses a downloads' folder that is no URL of a folder, and no archive", () =>
    Effect.gen(function*() {
      const list = signed(draftList())
      yield* refuses("The downloads' folder cannot be used: Expected the URL of a folder", {
        served: list,
        downloadsAt: at.slice(0, -1)
      })
      yield* refuses("No archive of the release was given", { served: list, archives: [] })
    }))
})
