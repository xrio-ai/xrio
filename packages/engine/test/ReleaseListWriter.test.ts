// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Layer, Result, Schema } from "effect"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import {
  archiveOf,
  copyFile,
  headLength,
  machineOf,
  readCopy,
  readLocationDatabase,
  releaseList,
  type WriteOptions
} from "../scripts/ReleaseListWriter.ts"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import { buildEpoch } from "./MaxMindDb.ts"
import {
  archiveIn,
  archiveVersion,
  arm64,
  type Contents,
  databaseBytes,
  databaseIn,
  databaseName,
  elfFor,
  firstBuild,
  macExecutable,
  machOArm64,
  machOFor,
  machOX64,
  peArm64,
  peFor,
  peX64,
  universalArm64,
  windowsExecutable,
  x64
} from "./ReleaseFiles.ts"
import { serveReleases } from "./ReleaseServer.ts"
import { makeTestKey, signedList, testKey } from "./ReleaseSigning.ts"

const version = archiveVersion
const [first, second, rebuilt] = [firstBuild, "fedcba9876543210", "00112233aabbccdd"]

const urlOf = (url: string) => Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(url)
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const decodeList = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseList.ReleaseList))
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/**
 * Makes the archives at `a` and `b` one length: the shorter gets zero bytes
 * at its end up to the other's length, which xz reads as stream padding,
 * since every xz stream's length, and so their difference, is a multiple of
 * four.
 */
const ofOneLength = (a: string, b: string) => {
  const [lengthOfA, lengthOfB] = [statSync(a).size, statSync(b).size]
  const [shorter, by] = lengthOfA < lengthOfB ? [a, lengthOfB - lengthOfA] : [b, lengthOfA - lengthOfB]
  assert.strictEqual(by % 4, 0)
  appendFileSync(shorter, Buffer.alloc(by))
}

/** What the list gives the location database at `path`, downloaded from `downloadsAt`. */
const databaseEntry = (path: string, downloadsAt: string): ReleaseList.LocationDatabaseDownload => {
  const bytes = readFileSync(path)
  return { url: `${downloadsAt}${databaseName}`, sha256: sha256(bytes), size: bytes.length, buildEpoch }
}

/** The whole body of `response`. */
const bodyOf = (response: IncomingMessage) =>
  Effect.promise(async () => Buffer.concat(await response.toArray()) as Uint8Array)

/** An archive for `platform`, `name` in `at`, as `contents` say. */
const one = (at: string, platform: string, name: string, contents: Contents = {}) => ({
  platform,
  path: archiveIn(at, name, contents)
})

/** What a list of the one Linux archive at `path` is written from, added to `previous` if given. */
const linuxList = (path: string, previous?: string): WriteOptions => ({
  archives: [{ platform: "linux-x64", path }],
  locationDatabase: databaseIn(dirname(path)),
  downloadsAt: "https://releases.example/downloads/",
  security: true,
  previous: previous === undefined ? undefined : Buffer.from(previous),
  copiesIn: dirname(path)
})

/** An earlier build whose `note`, a field the Engine does not read, is `note`. */
const noted = (note: string) => ({ version: "156.0.8078.70", security: true, note, downloads: {} })

/** As many signatures as a list carries, each as long as any: as the Engine's bound on a list's length is measured. */
const fullySigned = Array.from({ length: ReleaseKeys.maxSignatures }, () => testKey.sign(""))

/**
 * An earlier list signed by the test key whose U+FFFD's three bytes are one
 * byte that breaks UTF-8: read leniently, it is the text signed.
 */
const signedWithReplacement = signedList({ issuedAt: 1, builds: [noted("\ufffd")] })
const brokenUtf8 = (() => {
  const served = Buffer.from(signedWithReplacement)
  const at = served.indexOf(Buffer.from("\ufffd"))
  return Buffer.concat([served.subarray(0, at), Buffer.of(0xff), served.subarray(at + 3)])
})()

/** An earlier list of one build (`noted`). */
const listOf = (note: string) => ({ issuedAt: 1, builds: [noted(note)] })

/**
 * An earlier list of one build (`noted`), signed, whose text, as the writer
 * writes a list, is `bytes` long once signed as fully as a list is: the
 * length the Engine's bound is on.
 */
const listOfLength = (bytes: number) => {
  const written = (note: string) =>
    Buffer.byteLength(ReleaseList.servedText(`${JSON.stringify(listOf(note), null, 2)}\n`, fullySigned))
  return signedList(listOf("x".repeat(bytes - written(""))))
}

/** An earlier list, signed, of one build, of another version and identifier, whose own fields `fields` give. */
const earlierWith = (fields: Record<string, unknown>) =>
  signedList({ issuedAt: 1, builds: [{ version: "156.0.8078.70", security: true, downloads: {}, ...fields }] })

const databaseUrl = `https://releases.example/downloads/${databaseName}`

/** A PE file whose DOS header gives its PE header's place as the last a 32-bit field holds. */
const farHeader = (() => {
  const head = peFor(peX64)
  head.writeUInt32LE(0xffff_ffff, 0x3c)
  return head
})()

const script = fileURLToPath(new URL("../scripts/write-release-list.ts", import.meta.url))

describe("ReleaseListWriter", () => {
  it("breaks, for its tests, a signed list that a lenient read takes for the list signed", () => {
    assert.isFalse(brokenUtf8.equals(Buffer.from(signedWithReplacement)))
    assert.strictEqual(Buffer.from(brokenUtf8).toString("utf8"), signedWithReplacement)
  })

  it.prop(
    "reads <platform>=<file> for a platform an archive is made for, whatever the file's name holds",
    [
      Schema.Literals(["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"]),
      Schema.String.check(Schema.isMinLength(1))
    ],
    ([platform, path]) => {
      const archive = archiveOf(`${platform}=${path}`)
      assert.deepStrictEqual(Result.isSuccess(archive) ? archive.success : archive.failure, { platform, path })
    }
  )

  it.each(
    [
      ["browser.tar.xz", "Expected <platform>=<archive>"],
      ["linux-x64=", "Expected <platform>=<archive>"],
      [
        "=browser.tar.xz",
        "No archive of Xrio Browser is made for : expected one of linux-x64, linux-arm64, darwin-arm64, win32-x64"
      ],
      ["Linux-x64=browser.tar.xz", "No archive of Xrio Browser is made for Linux-x64"],
      // Node names the processor x64, so no x64 machine would look for this one.
      ["linux-amd64=browser.tar.xz", "No archive of Xrio Browser is made for linux-amd64"],
      // An Intel Mac's: no archive is made for one.
      ["darwin-x64=browser.tar.xz", "No archive of Xrio Browser is made for darwin-x64"],
      // Windows on arm64's: no archive is made for one.
      ["win32-arm64=browser.tar.xz", "No archive of Xrio Browser is made for win32-arm64"]
    ] as const
  )("refuses %s as an archive", (argument, why) => {
    const archive = archiveOf(argument)
    assert.isTrue(Result.isFailure(archive) && archive.failure.startsWith(why), String(archive))
  })

  it.prop(
    "reads a PE32+ executable's machine wherever its whole PE header lies within the bytes read, and none cut short",
    [
      // From the end of the DOS header to the last place a PE header with PE32+'s fixed fields alone fits.
      Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: headLength - 24 - 112 })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff })),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: headLength }))
    ],
    ([at, machine, length, short]) => {
      // An optional header of PE32+'s fixed fields at least, as long as fits after `at` at most.
      const optionalHeader = 112 + length % (headLength - 24 - at - 112 + 1)
      const head = peFor(machine, { at, optionalHeader })
      assert.strictEqual(machineOf.PE(head), machine)
      // As the bytes read give it, followed by the rest of the file.
      assert.strictEqual(machineOf.PE(Buffer.concat([head, Buffer.alloc(headLength)]).subarray(0, headLength)), machine)
      assert.isUndefined(machineOf.PE(head.subarray(0, Math.max(0, head.length - short))))
    }
  )

  it.each(
    [
      ["a DLL's", peFor(peX64, { characteristics: 0x2022 })],
      ["an object file's, no executable image", peFor(peX64, { characteristics: 0x0020 })],
      ["a 32-bit PE file's", peFor(peX64, { magic: 0x10b })],
      // As the bytes read give it: whole but for its last byte.
      ["one that ends past the bytes read", peFor(peX64, { at: headLength - 263 }).subarray(0, headLength)],
      [
        "one whose optional header is declared shorter than PE32+'s fixed fields",
        peFor(peX64, { optionalHeader: 111 })
      ],
      // As the bytes read give it, the optional header declared 0xffff bytes long.
      [
        "one whose optional header is declared past the bytes read",
        peFor(peX64, { optionalHeader: 0xffff }).subarray(0, headLength)
      ],
      ["one its DOS header places past any file", farHeader],
      ["one of no PE signature", peFor(peX64).fill(0, 0x78, 0x7c)]
    ] as const
  )("reads no machine from a PE header that is %s", (_, head) => {
    assert.isUndefined(machineOf.PE(head))
  })
})

// Trusting the tests' own key, which signs each earlier list.
const trustingTestKey = Layer.succeed(ReleaseKeys.Trusted, [testKey.trusted])

layer(Layer.merge(NodeServices.layer, trustingTestKey), { excludeTestServices: true })(
  "ReleaseListWriter, on disk",
  (it) => {
    const folder = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped())

    it.effect("writes a list the Engine reads, from which each archive and the database download as the list gives", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const archives = ([
          { platform: "linux-x64", build: first, contents: { machine: x64 }, executable: "chrome" },
          { platform: "linux-arm64", build: second, contents: { machine: arm64 }, executable: "chrome" },
          // As the release signs it: an identifier of its own, which the packing tool gives the signed archive.
          { platform: "darwin-arm64", build: rebuilt, contents: { macOS: true }, executable: macExecutable },
          {
            platform: "win32-x64",
            build: "4455667788990011",
            contents: { windows: true },
            executable: windowsExecutable
          }
        ] satisfies ReadonlyArray<{ platform: string; build: string; contents: Contents; executable: string }>).map((
          { build, contents, executable, platform }
        ) => {
          const name = `browser-${platform}.tar.xz`
          return { platform, name, build, executable, path: archiveIn(at, name, { build, ...contents }) }
        })
        const locationDatabase = databaseIn(at)
        let list = ""
        const { origin } = yield* serveReleases((path) => {
          if (path === "/releases.json") return [200, { "content-type": "application/json" }, signedList(list)]
          if (path === `/downloads/${databaseName}`) return [200, {}, readFileSync(locationDatabase)]
          const served = archives.find(({ name }) => path === `/downloads/${name}`)
          return served === undefined ? [404, {}, ""] : [200, {}, readFileSync(served.path)]
        })
        const downloadsAt = `${origin}/downloads/`
        list = yield* releaseList({ archives, locationDatabase, downloadsAt, security: true, copiesIn: at })
        const listUrl = new URL(`${origin}/releases.json`)
        // The Engine's reading leaves the database out: its fetch reads the list's text, as an Engine of this release would.
        const [listed] = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              builds: Schema.Tuple([Schema.Struct({ locationDatabase: ReleaseList.LocationDatabaseDownload })])
            })
          )
        )(list).builds
        assert.deepStrictEqual(listed.locationDatabase, databaseEntry(locationDatabase, downloadsAt))
        const database = yield* Effect.scoped(
          Effect.flatMap(ReleaseList.openDownload(new URL(listed.locationDatabase.url), listUrl, "5 seconds"), bodyOf)
        )
        assert.strictEqual(sha256(database), listed.locationDatabase.sha256)
        const { list: read } = yield* ReleaseList.read(urlOf(listUrl.href))
        for (const { build, executable, name, path, platform } of archives) {
          assert.deepStrictEqual(ReleaseList.foundIn(read, listUrl, platform, 1), {
            versions: [version],
            installable: [version],
            personaSchemas: new Map([[version, 1]]),
            builds: new Map([[version, { chosen: build, newest: { build, personaSchema: 1 }, inOrder: [build] }]])
          })
          const usable = ReleaseList.downloadOf(read, listUrl, version, platform, 1)
          assert.isTrue(Result.isSuccess(usable), platform)
          if (Result.isFailure(usable)) return
          const bytes = readFileSync(path)
          assert.deepStrictEqual(usable.success.download, {
            url: `${origin}/downloads/${name}`,
            sha256: sha256(bytes),
            size: bytes.length,
            executable,
            build,
            personaSchema: 1
          })
          const body = yield* Effect.scoped(
            Effect.flatMap(ReleaseList.openDownload(usable.success.url, listUrl, "5 seconds"), bodyOf)
          )
          assert.strictEqual(sha256(body), usable.success.download.sha256, platform)
        }
      }))

    it.effect("puts the build first, keeping each earlier build and every field of the list as they were", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const path = archiveIn(at, "browser.tar.xz")
        const locationDatabase = databaseIn(at)
        const earlier = {
          note: "a field this writer does not know",
          issuedAt: 1,
          builds: [{
            version: "156.0.8078.70",
            security: true,
            notice: "a field the Engine does not read",
            downloads: {
              "linux-x64": {
                url: "https://releases.example/old.tar.xz",
                sha256: "2".repeat(64),
                size: 9,
                executable: "chrome",
                build: "2222222222222222",
                extra: [1]
              }
            }
          }]
        }
        const text = yield* releaseList({
          archives: [{ platform: "linux-x64", path }],
          locationDatabase,
          downloadsAt: "https://releases.example/156.0.8078.80/",
          security: false,
          previous: Buffer.from(signedList(earlier)),
          copiesIn: at
        })
        const bytes = readFileSync(path)
        const { issuedAt } = decodeList(text)
        // Issued as it was written.
        assert.isAbove(issuedAt, Date.now() - 60_000)
        assert.deepStrictEqual(decodeJson(text), {
          note: earlier.note,
          issuedAt,
          builds: [
            {
              version,
              security: false,
              downloads: {
                "linux-x64": {
                  url: "https://releases.example/156.0.8078.80/browser.tar.xz",
                  sha256: sha256(bytes),
                  size: bytes.length,
                  executable: "chrome",
                  build: first,
                  personaSchema: 1
                }
              },
              locationDatabase: databaseEntry(locationDatabase, "https://releases.example/156.0.8078.80/")
            },
            ...earlier.builds
          ]
        })
      }))

    it.effect("lists a security rebuild of a version first, so that its download is the one the update takes", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const built = yield* releaseList(linuxList(archiveIn(at, "browser.tar.xz")))
        const rebuild = yield* releaseList(
          linuxList(archiveIn(at, "rebuild.tar.xz", { build: rebuilt }), signedList(built))
        )
        const listUrl = new URL("https://releases.example/releases.json")
        const usable = ReleaseList.downloadOf(decodeList(rebuild), listUrl, version, "linux-x64", 1)
        assert.strictEqual(Result.isSuccess(usable) ? usable.success.download.build : usable.failure, rebuilt)
      }))

    it.effect("describes the archive it copied, though another is renamed onto its path after the copy", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const path = archiveIn(at, "browser.tar.xz")
        const bytes = readFileSync(path)
        const copied = yield* copyFile(path, at)
        // Another build put at the path once the archive is copied, as a staging step that replaces it would.
        renameSync(archiveIn(at, "replacement.tar.xz", { build: rebuilt }), path)
        const read = yield* readCopy(copied, "linux-x64", "https://releases.example/downloads/")
        assert.deepStrictEqual(read.download, {
          url: "https://releases.example/downloads/browser.tar.xz",
          sha256: sha256(bytes),
          size: bytes.length,
          executable: "chrome",
          build: first,
          personaSchema: 1
        })
      }).pipe(Effect.scoped))

    it.effect("describes the archive it copied, though another of its length and write time is written over it", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const path = archiveIn(at, "browser.tar.xz")
        const other = archiveIn(`${at}/other`, "browser.tar.xz", { build: rebuilt })
        ofOneLength(path, other)
        const bytes = readFileSync(path)
        const written = new Date("2026-12-01T12:00:00.000Z")
        utimesSync(path, written, written)
        const copied = yield* copyFile(path, at)
        // Another build written over the file itself, as `cp` writes, with the first's length and write time, so that
        // nothing of the file tells the two apart.
        const replacement = readFileSync(other)
        assert.notStrictEqual(sha256(replacement), sha256(bytes))
        writeFileSync(path, replacement)
        utimesSync(path, written, written)
        const after = statSync(path)
        assert.deepStrictEqual([after.size, after.mtime.getTime()], [bytes.length, written.getTime()])
        const read = yield* readCopy(copied, "linux-x64", "https://releases.example/downloads/")
        assert.deepStrictEqual(read.download, {
          url: "https://releases.example/downloads/browser.tar.xz",
          sha256: sha256(bytes),
          size: bytes.length,
          executable: "chrome",
          build: first,
          personaSchema: 1
        })
      }).pipe(Effect.scoped))

    /** Why `releaseList` refuses a list of the archives `make` makes in a folder, with the other options given. */
    const refusal = (
      make: (folder: string) => ReadonlyArray<WriteOptions["archives"][number]>,
      options:
        & Partial<Omit<WriteOptions, "archives" | "copiesIn" | "locationDatabase" | "previous">>
        & { readonly previous?: string | Uint8Array } = {},
      database: (folder: string) => string = databaseIn
    ) =>
      Effect.gen(function*() {
        const at = yield* folder
        const archives = make(at)
        const error = yield* Effect.flip(
          releaseList({
            archives,
            locationDatabase: database(at),
            downloadsAt: "https://releases.example/downloads/",
            security: true,
            copiesIn: at,
            ...options,
            previous: typeof options.previous === "string" ? Buffer.from(options.previous) : options.previous
          })
        )
        return error.message
      })

    it.effect.each(
      [
        [
          "archives of two versions",
          (at: string) => [
            one(at, "linux-x64", "a.tar.xz"),
            one(at, "linux-arm64", "b.tar.xz", { version: "156.0.8078.81", machine: arm64 })
          ],
          `The archives are of more than one build: ${version} and 156.0.8078.81`
        ],
        [
          "two archives for one platform",
          (at: string) => [one(at, "linux-x64", "a.tar.xz"), one(at, "linux-x64", "b.tar.xz", { build: second })],
          "Name one archive for each platform"
        ],
        [
          "two archives of one file name",
          (at: string) => [
            one(at, "linux-x64", "a.tar.xz"),
            one(`${at}/other`, "linux-arm64", "a.tar.xz", { machine: arm64 })
          ],
          "Name archives of different file names"
        ],
        [
          "an archive without its xrio-build.json",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { buildFile: null })],
          "holds no xrio-build.json that can be read"
        ],
        [
          "an archive whose xrio-build.json is a folder that holds one",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { buildFileInFolder: true })],
          "holds no xrio-build.json that can be read"
        ],
        [
          "an archive whose xrio-build.json names no version",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { buildFile: JSON.stringify({ build: first }) })],
          "'s xrio-build.json cannot be read"
        ],
        [
          "an archive whose xrio-build.json names no identifier",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { build: "0123456789ABCDEF" })],
          "'s xrio-build.json cannot be read: Expected a build identifier of 16 lowercase hexadecimal digits"
        ],
        [
          "a DCHECK build's archive, which CI alone tests",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { variant: "dcheck" })],
          "a.tar.xz is the archive of a dcheck build, which CI alone tests: list a release build's"
        ],
        [
          "an archive whose xrio-build.json names no variant",
          (at: string) => [
            one(at, "linux-x64", "a.tar.xz", {
              buildFile: JSON.stringify({ version, build: first, inputs: "1".repeat(64) })
            })
          ],
          "'s xrio-build.json cannot be read"
        ],
        [
          "an archive whose xrio-build.json names no Persona schema",
          (at: string) => [
            one(at, "linux-x64", "a.tar.xz", {
              buildFile: JSON.stringify({ version, build: first, variant: "release", inputs: "1".repeat(64) })
            })
          ],
          "'s xrio-build.json cannot be read"
        ],
        [
          "an archive whose xrio-build.json is no JSON",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { buildFile: "{" })],
          "'s xrio-build.json cannot be read"
        ],
        [
          "an archive without its chrome",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "none" })],
          "holds no chrome"
        ],
        [
          "an archive whose chrome is only a folder's file",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "folder" })],
          "holds no chrome"
        ],
        [
          "an archive that holds chrome twice",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "twice" })],
          "holds chrome other than as one file its user may run"
        ],
        [
          "an archive whose chrome may not be run",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "not runnable" })],
          "holds chrome other than as one file its user may run"
        ],
        [
          "an archive whose chrome is a link",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "link" })],
          "holds chrome other than as one file its user may run"
        ],
        [
          "an archive whose chrome is no ELF executable",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executable: "script" })],
          "'s chrome is no ELF executable built for linux-x64"
        ],
        [
          "an archive for x64 named as one for arm64",
          (at: string) => [one(at, "linux-arm64", "a.tar.xz", { machine: x64 })],
          "'s chrome is no ELF executable built for linux-arm64"
        ],
        [
          "an archive whose chrome is a Mach-O executable",
          (at: string) => [one(at, "linux-arm64", "a.tar.xz", { executableBytes: machOFor(machOArm64) })],
          "'s chrome is no ELF executable built for linux-arm64"
        ],
        [
          "a Linux archive named as a macOS one, its executable at its top",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { executableBytes: machOFor(machOArm64) })],
          `holds no ${macExecutable}`
        ],
        [
          "a macOS archive without its app's executable",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executable: "none" })],
          `holds no ${macExecutable}`
        ],
        [
          "a macOS archive whose app's executable is a link",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executable: "link" })],
          `holds ${macExecutable} other than as one file its user may run`
        ],
        [
          "a macOS archive whose app's executable may not be run",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executable: "not runnable" })],
          `holds ${macExecutable} other than as one file its user may run`
        ],
        [
          "a macOS archive whose app's executable is an ELF executable",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executableBytes: elfFor(arm64) })],
          `'s ${macExecutable} is no Mach-O executable built for darwin-arm64`
        ],
        [
          "a macOS archive whose app's executable is built for x86-64",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executableBytes: machOFor(machOX64) })],
          `'s ${macExecutable} is no Mach-O executable built for darwin-arm64`
        ],
        [
          "a macOS archive whose app's executable is universal",
          (at: string) => [one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executableBytes: universalArm64 })],
          `'s ${macExecutable} is no Mach-O executable built for darwin-arm64`
        ],
        [
          "a macOS archive whose app's executable is a library for arm64",
          (at: string) => [
            // MH_DYLIB.
            one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executableBytes: machOFor(machOArm64, 6) })
          ],
          `'s ${macExecutable} is no Mach-O executable built for darwin-arm64`
        ],
        [
          // A byte short of its 32-byte header, though its magic, CPU type and file type are whole.
          "a macOS archive whose app's executable is cut short within its header",
          (at: string) => [
            one(at, "darwin-arm64", "a.tar.xz", { macOS: true, executableBytes: machOFor(machOArm64).subarray(0, 31) })
          ],
          `'s ${macExecutable} is no Mach-O executable built for darwin-arm64`
        ],
        [
          "a Linux archive named as a Windows one",
          (at: string) => [one(at, "win32-x64", "a.tar.xz")],
          `holds no ${windowsExecutable}`
        ],
        [
          "a Windows archive whose chrome.exe may not be run",
          (at: string) => [one(at, "win32-x64", "a.tar.xz", { windows: true, executable: "not runnable" })],
          `holds ${windowsExecutable} other than as one file its user may run`
        ],
        [
          "a Windows archive whose chrome.exe is an ELF executable",
          (at: string) => [one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: elfFor(x64) })],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          "a Windows archive whose chrome.exe is built for arm64",
          (at: string) => [one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: peFor(peArm64) })],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          "a Windows archive whose chrome.exe is a DLL",
          (at: string) => [
            one(at, "win32-x64", "a.tar.xz", {
              windows: true,
              executableBytes: peFor(peX64, { characteristics: 0x2022 })
            })
          ],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          // A byte short of its optional header's magic, though its signature and machine are whole.
          "a Windows archive whose chrome.exe is cut short within its optional header's magic",
          (at: string) => [
            one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: peFor(peX64).subarray(0, 0x78 + 25) })
          ],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          // Its magic whole, the rest of the 240 bytes its COFF header declares missing.
          "a Windows archive whose chrome.exe is cut short within its optional header, after its magic",
          (at: string) => [
            one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: peFor(peX64).subarray(0, 0x78 + 26) })
          ],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          // Whole, but its PE header ends a byte too far into the file for the bytes the writer reads.
          "a Windows archive whose chrome.exe's PE header ends past the bytes read",
          (at: string) => [
            one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: peFor(peX64, { at: headLength - 263 }) })
          ],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          "a Windows archive whose chrome.exe is a Mach-O executable",
          (at: string) => [one(at, "win32-x64", "a.tar.xz", { windows: true, executableBytes: machOFor(machOArm64) })],
          `'s ${windowsExecutable} is no PE executable built for win32-x64`
        ],
        [
          // A byte short of its 64-byte header, though its magic and machine are whole.
          "an archive whose chrome is cut short within its header",
          (at: string) => [one(at, "linux-x64", "a.tar.xz", { executableBytes: elfFor(x64).subarray(0, 63) })],
          "'s chrome is no ELF executable built for linux-x64"
        ],
        [
          "an archive for a platform without archives",
          (at: string) => [one(at, "win32-arm64", "a.tar.xz")],
          "No archive of Xrio Browser is made for win32-arm64"
        ],
        ["no archive", () => [], "Name at least one archive"]
      ] as const
    )("refuses %s", ([, make, why]) =>
      Effect.gen(function*() {
        const message = yield* refusal(make)
        assert.include(message, why)
      }))

    it.effect.each(
      [
        ["http://releases.example/downloads/", "Expected an https URL"],
        ["https://user:secret@releases.example/downloads/", "Expected a URL without a user name or password"],
        ["https://releases.example/downloads", "Expected the URL of a folder"],
        ["https://releases.example/downloads/?tag=1", "Expected the URL of a folder"],
        ["downloads/", "Expected an absolute URL"]
      ] as const
    )("refuses %s as the downloads' folder", ([downloadsAt, why]) =>
      Effect.gen(function*() {
        const message = yield* refusal((at) => [one(at, "linux-x64", "a.tar.xz")], { downloadsAt })
        assert.include(message, `The downloads' folder cannot be used: ${why}`)
      }))

    it.effect.each(
      [
        ["no JSON", "{", "The earlier list cannot be used: it is no signed release list"],
        [
          "unsigned, as a list was written before lists were signed",
          JSON.stringify({ issuedAt: 1, builds: [] }),
          "The earlier list cannot be used: it is no signed release list"
        ],
        [
          "signed, with a byte that breaks UTF-8 in place of its U+FFFD, which a lenient read takes for the text signed",
          brokenUtf8,
          "The earlier list cannot be used: it is not UTF-8 text"
        ],
        [
          "signed by a key this release does not trust",
          signedList({ issuedAt: 1, builds: [] }, [makeTestKey()]),
          "The earlier list cannot be used: its signature is refused: it is signed by no key this release of xrio trusts"
        ],
        [
          "changed after it was signed",
          ReleaseList.servedText(JSON.stringify({ issuedAt: 2, builds: [] }), [
            testKey.sign(JSON.stringify({ issuedAt: 1, builds: [] }))
          ]),
          "The earlier list cannot be used: its signature is refused: its signature does not verify"
        ],
        [
          "issued later than this machine's clock reads",
          // The latest time a Date holds.
          signedList({ issuedAt: 8_640_000_000_000_000, builds: [] }),
          "check this machine's clock"
        ],
        [
          "no release list",
          signedList({ issuedAt: 1, builds: [{ version: "156" }] }),
          "The earlier list is no release list"
        ],
        [
          "a list that names the build already",
          signedList({
            issuedAt: 1,
            builds: [{ version, security: true, downloads: { "linux-x64": { build: first } } }]
          }),
          `The earlier list names the build ${first} already, of ${version}`
        ],
        [
          "a list that names the archive's URL already, for another build",
          signedList({
            issuedAt: 1,
            builds: [{
              version: "156.0.8078.70",
              security: true,
              downloads: { "linux-x64": { url: "https://releases.example/downloads/a.tar.xz", build: second } }
            }]
          }),
          "The earlier list names https://releases.example/downloads/a.tar.xz already, for 156.0.8078.70"
        ],
        ...[
          // The same request, as the Engine sends it: an empty query and a fragment aside.
          "https://releases.example/downloads/a.tar.xz?",
          "https://releases.example/downloads/a.tar.xz#archive"
        ].map((url) =>
          [
            `a list that names the archive's URL already, written ${url}`,
            signedList({
              issuedAt: 1,
              builds: [{ version: "156.0.8078.70", security: true, downloads: { "linux-x64": { url, build: second } } }]
            }),
            "The earlier list names https://releases.example/downloads/a.tar.xz already, for 156.0.8078.70"
          ] as const
        ),
        // Each the archive's URL as the Engine reads it from a list at https://releases.example/releases.json.
        ...[
          ["./downloads/a.tar.xz", "is no absolute URL"],
          ["http://releases.example/downloads/a.tar.xz", "is not an https URL"],
          [
            "https://RELEASES.example:443/downloads/a.tar.xz",
            "is not written as the URL Standard's parser writes it back"
          ],
          ["https:/downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
          ["https:downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
          ["https:/base.invalid/../downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
          // Of another file, so that only the rule on a whole URL refuses it.
          ["https://user:secret@releases.example/downloads/b.tar.xz", "has a user name or password"]
        ].map(([url, why]) =>
          [
            `a list with a download's URL that cannot be compared, ${url}`,
            signedList({
              issuedAt: 1,
              builds: [{ version: "156.0.8078.70", security: true, downloads: { "linux-x64": { url, build: second } } }]
            }),
            `The earlier list gives 156.0.8078.70 a download whose URL ${why}`
          ] as const
        ),
        [
          "a list that fits the length the Engine reads until the build is added",
          listOfLength(ReleaseList.maxListBytes),
          `past the ${ReleaseList.maxListBytes} the Engine reads`
        ]
      ] as const
    )("refuses an earlier list that is %s", ([, previous, why]) =>
      Effect.gen(function*() {
        const message = yield* refusal((at) => [one(at, "linux-x64", "a.tar.xz")], { previous })
        assert.include(message, why)
      }))

    it.effect.each(
      [
        ["no gzip file", Buffer.from("database"), "is no gzip file that can be unpacked"],
        ["a gzip file cut short", databaseBytes().subarray(0, 40), "is no gzip file that can be unpacked"],
        ["a gzip file of no MaxMind DB file", gzipSync(Buffer.from("database")), "holds no MaxMind DB file"],
        [
          "a database of countries",
          databaseBytes({ databaseType: "DBIP-Country-Lite" }),
          "is a database of type DBIP-Country-Lite, not DB-IP Lite City (DBIP-City-Lite)"
        ],
        // A user's own file, which no release may pass on.
        [
          "MaxMind's GeoLite2 City",
          databaseBytes({ databaseType: "GeoLite2-City" }),
          "is a database of type GeoLite2-City, not DB-IP Lite City (DBIP-City-Lite)"
        ],
        ["a database of no IP version", databaseBytes({ ipVersion: 5 }), "'s metadata cannot be read"],
        [
          "a database whose metadata names no type",
          databaseBytes({ databaseType: null }),
          "'s metadata cannot be read"
        ],
        ["a database whose type is a number", databaseBytes({ databaseType: 7 }), "'s metadata cannot be read"],
        [
          "built in 1970",
          databaseBytes({ buildEpoch: 0 }),
          "'s metadata gives a build time before 2000, 1970-01-01T00:00:00.000Z"
        ],
        [
          "built in the last second before 2000",
          databaseBytes({ buildEpoch: 946_684_799 }),
          "'s metadata gives a build time before 2000, 1999-12-31T23:59:59.000Z"
        ],
        // The reader reads it as a number, 0.
        [
          "a database whose build time is an empty string",
          databaseBytes({ buildEpoch: "" }),
          "'s metadata gives a build time before 2000, 1970-01-01T00:00:00.000Z"
        ],
        // The reader reads it as no number.
        [
          "a database whose build time is a word",
          databaseBytes({ buildEpoch: "soon" }),
          "'s metadata gives no build time"
        ],
        [
          "a database whose build time is no whole number of seconds",
          databaseBytes({ buildEpoch: 1_764_547_200.5 }),
          "'s metadata gives no build time"
        ]
      ] as const
    )("refuses a location database that is %s", ([, bytes, why]) =>
      Effect.gen(function*() {
        const message = yield* refusal((at) => [one(at, "linux-x64", "a.tar.xz")], {}, (at) =>
          databaseIn(at, databaseName, bytes))
        assert.include(message, `${databaseName}${why.startsWith("'") ? "" : " "}${why}`)
      }))

    it.effect("takes DB-IP Lite City of IPv4 alone too, with its own build time", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const copied = yield* copyFile(
          databaseIn(at, databaseName, databaseBytes({ ipVersion: 4, buildEpoch: 1_764_547_200 })),
          at
        )
        const read = yield* readLocationDatabase(copied, "https://releases.example/downloads/")
        assert.strictEqual(read.url, `https://releases.example/downloads/${databaseName}`)
        assert.strictEqual(read.buildEpoch, 1_764_547_200)
      }).pipe(Effect.scoped))

    it.effect("takes a location database built in the first second of 2000", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const copied = yield* copyFile(databaseIn(at, databaseName, databaseBytes({ buildEpoch: 946_684_800 })), at)
        const read = yield* readLocationDatabase(copied, "https://releases.example/downloads/")
        assert.strictEqual(read.buildEpoch, 946_684_800)
      }).pipe(Effect.scoped))

    it.effect("describes the location database it copied, though another is renamed onto its path after the copy", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const path = databaseIn(at)
        const copied = yield* copyFile(path, at)
        renameSync(databaseIn(`${at}/other`, databaseName, databaseBytes({ buildEpoch: buildEpoch + 86_400 })), path)
        const read = yield* readLocationDatabase(copied, "https://releases.example/downloads/")
        const bytes = databaseBytes()
        assert.deepStrictEqual(read, {
          url: `https://releases.example/downloads/${databaseName}`,
          sha256: sha256(bytes),
          size: bytes.length,
          buildEpoch
        })
      }).pipe(Effect.scoped))

    it.effect("refuses a location database named as one of the archives", () =>
      Effect.gen(function*() {
        const message = yield* refusal((at) => [one(at, "linux-x64", "a.tar.xz")], {}, (at) =>
          databaseIn(`${at}/database`, "a.tar.xz"))
        assert.include(message, "Name the location database and the archives by different file names")
      }))

    it.effect.each(
      [
        [
          "contains a retired nightly build",
          earlierWith({ channel: "next" }),
          "The earlier list contains a nightly build"
        ],
        [
          "names the database's URL for another file",
          earlierWith({ locationDatabase: { url: databaseUrl, sha256: "3".repeat(64) } }),
          `The earlier list names ${databaseUrl} already, for 156.0.8078.70, as another file`
        ],
        [
          "names the database's URL for an archive",
          earlierWith({ downloads: { "linux-x64": { url: databaseUrl, build: second } } }),
          `The earlier list names ${databaseUrl} already, for 156.0.8078.70, as another file`
        ],
        // A field of another type hides none of the others.
        [
          "names the database's URL for a database whose SHA-256 is null",
          earlierWith({ locationDatabase: { url: databaseUrl, sha256: null } }),
          `The earlier list names ${databaseUrl} already, for 156.0.8078.70, as another file`
        ],
        [
          "names the database's URL for an archive whose identifier is a number",
          earlierWith({ downloads: { "linux-x64": { url: databaseUrl, build: 5 } } }),
          `The earlier list names ${databaseUrl} already, for 156.0.8078.70, as another file`
        ],
        [
          "names an archive's URL for an archive whose SHA-256 is a number",
          earlierWith({
            downloads: { "linux-x64": { url: "https://releases.example/downloads/a.tar.xz", build: second, sha256: 3 } }
          }),
          "The earlier list names https://releases.example/downloads/a.tar.xz already, for 156.0.8078.70"
        ],
        [
          "names an archive's URL for its database",
          earlierWith({
            locationDatabase: { url: "https://releases.example/downloads/a.tar.xz", sha256: "3".repeat(64) }
          }),
          "The earlier list names https://releases.example/downloads/a.tar.xz already, for 156.0.8078.70"
        ],
        [
          "gives a database a URL that cannot be compared",
          earlierWith({ locationDatabase: { url: `./downloads/${databaseName}` } }),
          "The earlier list gives 156.0.8078.70 a download whose URL is no absolute URL"
        ]
      ] as const
    )("refuses an earlier list that %s", ([, previous, why]) =>
      Effect.gen(function*() {
        const message = yield* refusal((at) => [one(at, "linux-x64", "a.tar.xz")], { previous })
        assert.include(message, why)
      }))

    it.effect("lists one database for two builds where it is the same file, as for two releases of one month", () =>
      Effect.gen(function*() {
        const at = yield* folder
        const built = yield* releaseList(linuxList(archiveIn(at, "browser.tar.xz")))
        const rebuild = yield* releaseList(
          linuxList(archiveIn(at, "rebuild.tar.xz", { build: rebuilt }), signedList(built))
        )
        const builds = decodeJson(rebuild)
        assert.deepStrictEqual(
          Schema.decodeUnknownSync(
            Schema.Struct({
              builds: Schema.Array(Schema.Struct({ locationDatabase: ReleaseList.LocationDatabaseDownload }))
            })
          )(builds).builds.map(({ locationDatabase }) => locationDatabase),
          [
            databaseEntry(`${at}/${databaseName}`, "https://releases.example/downloads/"),
            databaseEntry(`${at}/${databaseName}`, "https://releases.example/downloads/")
          ]
        )
      }))

    it.effect("refuses an earlier list it cannot use before it reads any archive", () =>
      Effect.gen(function*() {
        // An archive that is not there, which reading it would fail on.
        const message = yield* refusal((at) => [{ platform: "linux-x64", path: `${at}/missing.tar.xz` }], {
          previous: brokenUtf8
        })
        assert.strictEqual(message, "The earlier list cannot be used: it is not UTF-8 text")
      }))

    it.effect("adds a build to a list just short of the length the Engine reads that still fits", () =>
      Effect.gen(function*() {
        const path = archiveIn(yield* folder, "a.tar.xz")
        const text = yield* releaseList(linuxList(path, listOfLength(ReleaseList.maxListBytes - 2_000)))
        assert.isAtMost(Buffer.byteLength(ReleaseList.servedText(text, fullySigned)), ReleaseList.maxListBytes)
        assert.deepStrictEqual(decodeList(text).builds.map((build) => build.version), [version, "156.0.8078.70"])
      }))

    // One run of the command, a Node process of its own, which reads its --previous file as bytes.
    it.effect(
      "refuses, as a command, an earlier list whose bytes break UTF-8, before it reads any archive",
      () =>
        Effect.gen(function*() {
          const at = yield* folder
          writeFileSync(`${at}/previous.json`, brokenUtf8)
          databaseIn(at)
          const ran = spawnSync(process.execPath, [
            script,
            "--downloads-at",
            "https://releases.example/b/",
            "--security",
            "yes",
            "--location-database",
            databaseName,
            "--previous",
            `${at}/previous.json`,
            "--out",
            `${at}/releases.json`,
            "linux-x64=missing.tar.xz"
          ], { cwd: at, encoding: "utf8" })
          assert.strictEqual(ran.status, 1, ran.stderr)
          assert.include(ran.stderr, "write-release-list: The earlier list cannot be used: it is not UTF-8 text")
          assert.sameMembers(readdirSync(at), ["previous.json", databaseName])
        }),
      { timeout: 30_000 }
    )

    // Five runs of the command, each a Node process of its own: about 3 s alone, longer beside a whole suite.
    it.effect(
      "writes the list as a command, to a new file only, and never prints the downloads' URL it refuses",
      () =>
        Effect.gen(function*() {
          const at = yield* folder
          // A relative name with a colon, which tar would take for another host's file if it were given the name.
          const name = "xrio-2026-12-04T12:00:00Z-linux-x64.tar.xz"
          archiveIn(at, name)
          databaseIn(at)
          const out = `${at}/releases.json`
          const command = (downloadsAt: string, ...archives: ReadonlyArray<string>) =>
            spawnSync(process.execPath, [
              script,
              "--downloads-at",
              downloadsAt,
              "--security",
              "no",
              "--location-database",
              databaseName,
              "--out",
              out,
              ...archives
            ], {
              cwd: at,
              encoding: "utf8"
            })
          const unlisted = command("https://releases.example/b/", "win32-arm64=browser.tar.xz")
          assert.strictEqual(unlisted.status, 1, unlisted.stderr)
          assert.include(
            unlisted.stderr,
            "win32-arm64=browser.tar.xz: No archive of Xrio Browser is made for win32-arm64"
          )
          for (
            const [downloadsAt, secret, why] of [
              [
                "https://user:secret-password@releases.example/b/",
                "secret-password",
                "Expected a URL without a user name or password"
              ],
              ["https://releases.example/b/?token=secret-token", "secret-token", "Expected the URL of a folder"]
            ] as const
          ) {
            const refused = command(downloadsAt, `linux-x64=${name}`)
            assert.strictEqual(refused.status, 1, refused.stderr)
            assert.include(refused.stderr, `The downloads' folder cannot be used: ${why}`)
            assert.notInclude(`${refused.stdout}${refused.stderr}`, secret)
          }
          const written = command("https://releases.example/b/", `linux-x64=${name}`)
          assert.strictEqual(written.status, 0, written.stderr)
          // The archive's copy, made beside the list, is gone with its folder.
          assert.sameMembers(readdirSync(at), [name, `${name}.tree`, databaseName, "releases.json"])
          const list = readFileSync(out, "utf8")
          assert.deepStrictEqual(
            decodeList(list).builds.map((build) => ({ security: build.security, version: build.version })),
            [{ security: false, version }]
          )
          const again = command("https://releases.example/b/", `linux-x64=${name}`)
          assert.strictEqual(again.status, 1, again.stderr)
          assert.include(again.stderr, `${out} cannot be written`)
          assert.strictEqual(readFileSync(out, "utf8"), list)
        }),
      { timeout: 30_000 }
    )
  }
)
