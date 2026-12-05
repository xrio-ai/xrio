// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { createHash } from "node:crypto"
import { checkedList, type CheckOptions } from "../scripts/ReleaseListCheck.ts"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import { makeTestKey, signedList, testKey } from "./ReleaseSigning.ts"

const at = "https://github.com/o/r/releases/download/browser-150.0.7800.12/"
const earlierAt = "https://github.com/o/r/releases/download/browser-150.0.7800.11/"
const archive = { name: "xrio-browser-150.0.7800.12-linux-x64.tar.xz", bytes: "the archive" }
const database = { name: "dbip-city-lite-2026-12.mmdb.gz", bytes: "the database" }
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** A file's record as the list's writer gives it, under `folder`. */
const recordOf = (file: { name: string; bytes: string }, folder = at) => ({
  url: `${folder}${file.name}`,
  sha256: sha256(file.bytes),
  size: Buffer.byteLength(file.bytes)
})

/** How a test's newest build differs from the one the writer would give. */
interface Changes {
  /** Fields of its archive's download, in place of the writer's; one set to undefined is left out. */
  readonly archive?: Readonly<Record<string, unknown>>
  /** Fields of its location database, in place of the writer's, or null for none. */
  readonly database?: Readonly<Record<string, unknown>> | null
  /** Whether it names its archive a second time, as the download of another platform. */
  readonly twice?: boolean
}

/** This release's build, naming its archive and its database, as `changes` leave it. */
const newest = (changes: Changes = {}) => {
  const download = { ...recordOf(archive), executable: "chrome", build: "0123456789abcdef", ...changes.archive }
  return {
    version: "150.0.7800.12",
    security: true,
    downloads: {
      "linux-x64": download,
      ...(changes.twice === true ? { "linux-arm64": { ...download, build: "00112233aabbccdd" } } : {})
    },
    ...(changes.database === null
      ? {}
      : { locationDatabase: { ...recordOf(database), buildEpoch: 1764547200, ...changes.database } })
  }
}

/** The build of the release published before it, with its files in `folder`. */
const earlier = (folder = earlierAt) => ({
  version: "150.0.7800.11",
  security: false,
  downloads: {
    "linux-x64": {
      url: `${folder}xrio-browser-150.0.7800.11-linux-x64.tar.xz`,
      sha256: "a".repeat(64),
      size: 1,
      executable: "chrome",
      build: "fedcba9876543210"
    }
  },
  locationDatabase: { url: `${folder}dbip-city-lite-2026-11.mmdb.gz`, sha256: "b".repeat(64), size: 1, buildEpoch: 1 }
})

const served = (builds: ReadonlyArray<unknown>, keys = [testKey]) =>
  Buffer.from(signedList({ issuedAt: 1764900000000, builds }, keys))

/** The check of `options`, with the release's two files written to a new folder: its refusal's message, or "passed". */
const check = (options: Partial<CheckOptions> & Pick<CheckOptions, "served">) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    for (const file of [archive, database]) yield* fileSystem.writeFileString(`${folder}/${file.name}`, file.bytes)
    return yield* checkedList({
      downloadsAt: at,
      earlierAt,
      files: [`${folder}/${archive.name}`, `${folder}/${database.name}`],
      ...options
    }).pipe(
      Effect.map(() => "passed"),
      Effect.catchTag("ReleaseListRefused", (error) => Effect.succeed(error.message))
    )
  }).pipe(Effect.scoped)

const refuses = (why: string, options: Partial<CheckOptions> & Pick<CheckOptions, "served">) =>
  Effect.map(check(options), (found) => assert.include(found, why))

// Trusting the tests' own key, which signs each list.
const trustingTestKey = Layer.succeed(ReleaseKeys.Trusted, [testKey.trusted])

layer(Layer.merge(NodeServices.layer, trustingTestKey), { excludeTestServices: true })("ReleaseListCheck", (it) => {
  it.effect("passes a list signed by a trusted key whose newest build names the release's files, written on the earlier release", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* check({ served: served([newest(), earlier()]) }), "passed")
      // The first release: none published before it, and its build alone.
      assert.strictEqual(yield* check({ served: served([newest()]), earlierAt: undefined }), "passed")
      // Signed by another key besides one it trusts, as while one key replaces another.
      assert.strictEqual(yield* check({ served: served([newest(), earlier()], [makeTestKey(), testKey]) }), "passed")
    }))

  it.effect("refuses a list an Engine refuses: unsigned, signed by another key, or not a list", () =>
    Effect.gen(function*() {
      yield* refuses("its signature is refused: it is not signed", {
        served: Buffer.from(
          `${JSON.stringify({ list: JSON.stringify({ issuedAt: 1, builds: [newest()] }), signatures: [] })}\n`
        )
      })
      yield* refuses("it is signed by no key this release of xrio trusts", {
        served: served([newest(), earlier()], [makeTestKey()])
      })
      yield* refuses("it is no signed release list", {
        served: Buffer.from(JSON.stringify({ issuedAt: 1, builds: [] }))
      })
      yield* refuses("It names no build", { served: served([]) })
    }))

  it.effect("refuses this release's keys' trust in none, as before any key is added", () =>
    Effect.provideService(
      refuses("this release of xrio trusts no key to sign it yet", { served: served([newest(), earlier()]) }),
      ReleaseKeys.Trusted,
      []
    ))

  it.effect("refuses a newest build that names a file by another URL than this release's, whatever its SHA-256", () =>
    Effect.gen(function*() {
      // A discarded draft's list, of the same files, under the tag of that draft.
      const discarded = "https://github.com/o/r/releases/download/browser-150.0.7800.12-1/"
      yield* refuses(`names a file that is not one of this release's: ${discarded}${archive.name}`, {
        served: served([
          newest({ archive: { url: `${discarded}${archive.name}` } }),
          earlier()
        ])
      })
      yield* refuses("names a file that is not one of this release's: a URL that is not written as", {
        served: served([
          newest({ database: { url: at.replace("github.com", "GitHub.com") + database.name } }),
          earlier()
        ])
      })
    }))

  it.effect("refuses a newest build whose SHA-256 or length is not the file's", () =>
    Effect.gen(function*() {
      yield* refuses(`gives ${archive.name} a SHA-256 or length other than the file's`, {
        served: served([
          newest({ archive: { sha256: "e".repeat(64) } }),
          earlier()
        ])
      })
      yield* refuses(`gives ${database.name} a SHA-256 or length other than the file's`, {
        served: served([
          newest({ database: { size: Buffer.byteLength(database.bytes) + 1 } }),
          earlier()
        ])
      })
    }))

  it.effect("refuses a newest build that leaves a file out, names one twice, or names one an Engine would not download", () =>
    Effect.gen(function*() {
      yield* refuses(`does not name ${database.name}`, {
        served: served([
          newest({ database: null }),
          earlier()
        ])
      })
      yield* refuses(`names ${archive.name} twice`, {
        served: served([
          newest({ twice: true }),
          earlier()
        ])
      })
      yield* refuses("its download for linux-x64 is not one an Engine installs", {
        served: served([
          newest({ archive: { executable: undefined } }),
          earlier()
        ])
      })
    }))

  it.effect("refuses a list not written on the newest published release", () =>
    Effect.gen(function*() {
      const other = "https://github.com/o/r/releases/download/browser-150.0.7800.10/"
      yield* refuses(`is not the build of ${earlierAt}`, { served: served([newest(), earlier(other)]) })
      // A file below the earlier release's folder is not one of its files.
      yield* refuses(`is not the build of ${earlierAt}`, { served: served([newest(), earlier(`${earlierAt}x/`)]) })
      yield* refuses(`It holds its newest build alone, though it is to be written on ${earlierAt}`, {
        served: served([newest()])
      })
      yield* refuses("It holds builds before its newest, 150.0.7800.11 first, though no release was published", {
        served: served([newest(), earlier()]),
        earlierAt: undefined
      })
    }))

  it.effect("refuses folders that are no whole URL of a folder", () =>
    Effect.gen(function*() {
      const list = served([newest(), earlier()])
      yield* refuses("--downloads-at cannot be used: Expected the URL of a folder", {
        served: list,
        downloadsAt: at.slice(0, -1)
      })
      yield* refuses("--earlier-at cannot be used: The URL is not an https URL", {
        served: list,
        earlierAt: earlierAt.replace("https:", "http:")
      })
    }))
})
