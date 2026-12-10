// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ReleaseList, SessionPool } from "@xrio-dev/engine"
import { unknownKey, unreadableOwnLibrary } from "@xrio-dev/engine/test/BuildFolder"
import { Effect, Exit, FileSystem, Option, Result, Schema } from "effect"
import { pinOfListFile, writePin } from "../scripts/PinnedBuildWriter.ts"
import * as PinnedBuild from "../src/PinnedBuild.ts"

/** The version of Xrio Browser the Engine's own Persona library is for, whose major version this release runs. */
const library = Option.getOrThrow(
  await Effect.runPromise(SessionPool.personaLibraryVersion().pipe(Effect.provide(NodeServices.layer)))
)
const [major = 0, minor = 0, build = 0, patch = 0] = library.split(".").map(Number)

/** A build older than the library's version, of its major version, which this release runs. */
const older = `${major}.${minor}.${build - 1}.${patch}`

/** A build of the next major version, which this release does not run. */
const beyond = `${major + 1}.0.${build}.${patch}`

/**
 * Addresses a list may be served from, as the Engine takes one: the pin must
 * be found in the list alike from each, a mirror on this machine among them.
 */
const listUrls = [
  new URL("https://releases.example/xrio/releases.json"),
  new URL("https://mirror.example/other/path/releases.json"),
  new URL("http://127.0.0.1:8080/releases.json")
]
const decodeList = Schema.decodeUnknownSync(ReleaseList.ReleaseList)

/** A download as the release list's writer writes one, for the archive `name` of the build `identifier`. */
const download = (name: string, identifier: string, digit: string) => ({
  url: `https://releases.example/downloads/${name}`,
  sha256: digit.repeat(64),
  size: 182_734_516,
  executable: "chrome",
  build: identifier,
  personaSchema: 1
})

/** A location database as the release list's writer gives a build one. */
const database = (digit: string) => ({
  url: `https://releases.example/downloads/dbip-city-lite-2026-12-${digit}.mmdb.gz`,
  sha256: digit.repeat(64),
  size: 21_473_164,
  buildEpoch: 1_764_547_200
})

/** When the fixtures' lists were written, as the list's writer gives a list its `issuedAt`. */
const issuedAt = Date.UTC(2026, 11, 4)

/** A release list as its writer writes one: this release's build first, with an archive for two platforms, then an earlier one. */
const written = {
  issuedAt,
  builds: [
    {
      version: library,
      security: true,
      downloads: {
        "linux-x64": download("xrio-browser-linux-x64.tar.xz", "0123456789abcdef", "a"),
        "linux-arm64": download("xrio-browser-linux-arm64.tar.xz", "fedcba9876543210", "b")
      },
      locationDatabase: database("c")
    },
    {
      version: older,
      security: true,
      downloads: { "linux-x64": download("xrio-browser-older-linux-x64.tar.xz", "00112233aabbccdd", "d") },
      locationDatabase: database("e")
    }
  ]
}

/** The first build of `written`, with `fields` in place of its own: a list `written` changed in its build to pin. */
const withFirst = (fields: Record<string, unknown>) => ({
  issuedAt,
  builds: [{ ...written.builds[0], ...fields }, ...written.builds.slice(1)]
})

/**
 * The pin of `list`, written as a file, read (`pinOfListFile`) and written
 * (`writePin`) as the package's build does, into a folder of its own: its
 * exit, and the pin's file.
 */
const pinFrom = (list: unknown) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const listFile = `${folder}/releases.json`
    yield* list instanceof Uint8Array
      ? fileSystem.writeFile(listFile, list)
      : fileSystem.writeFileString(listFile, typeof list === "string" ? list : JSON.stringify(list))
    const pinFile = `${folder}/${PinnedBuild.pinFileName}`
    const exit = yield* Effect.exit(Effect.flatMap(pinOfListFile(listFile), (pin) => writePin(pin, pinFile)))
    return { exit, pinFile }
  })

/** The pin in `pinFile`, as `xrio browser install` reads it. */
const readBack = (pinFile: string) => PinnedBuild.read().pipe(Effect.provideService(PinnedBuild.PinFile, pinFile))

/** `text` padded with blanks so that, served with as many signatures as a list carries, it is `bytes` bytes long. */
const servedAs = (text: string, bytes: number) => `${text}${" ".repeat(bytes - ReleaseList.fullySignedLength(text))}`

describe("PinnedBuildWriter", () => {
  it.effect(
    "pins the list's first build, which xrio browser install then reads and finds in that list, field for field",
    () =>
      Effect.gen(function*() {
        const { exit, pinFile } = yield* pinFrom(written)
        assert.isTrue(Exit.isSuccess(exit))
        const pin = Option.getOrThrow(yield* readBack(pinFile))
        const [first] = written.builds
        assert.deepStrictEqual(pin, {
          version: library,
          downloads: {
            "linux-x64": { build: "0123456789abcdef", sha256: "a".repeat(64) },
            "linux-arm64": { build: "fedcba9876543210", sha256: "b".repeat(64) }
          },
          locationDatabase: { sha256: "c".repeat(64), size: 21_473_164, buildEpoch: 1_764_547_200 }
        })
        // The pin and the list agree where install looks: each platform's download, found by the pin, wherever the
        // list is served from.
        const list = decodeList(written)
        for (const [platform, listed] of Object.entries(first?.downloads ?? {})) {
          const pinned = PinnedBuild.pinnedFor(pin, platform)
          assert.isDefined(pinned, platform)
          if (pinned === undefined) continue
          for (const listUrl of listUrls) {
            const usable = PinnedBuild.downloadIn(list, listUrl, pin.version, pinned, platform)
            assert.deepStrictEqual(Result.isSuccess(usable) ? usable.success.download : usable.failure, listed)
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("pins no location database for a first build that gives none, as a list written by hand may", () =>
    Effect.gen(function*() {
      const { locationDatabase: _, ...first } = written.builds[0] ?? {}
      const { exit, pinFile } = yield* pinFrom({ issuedAt, builds: [first] })
      assert.isTrue(Exit.isSuccess(exit))
      const pin = Option.getOrThrow(yield* readBack(pinFile))
      assert.isFalse(Object.hasOwn(pin, "locationDatabase"))
      assert.deepStrictEqual(Object.keys(pin.downloads).toSorted(), ["linux-arm64", "linux-x64"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  const refusals: ReadonlyArray<readonly [string, unknown, string]> = [
    ["text that is no JSON", "{", "it is no release list"],
    [
      "a list the Engine does not read",
      { issuedAt, builds: [{ version: library, downloads: {} }] },
      "it is no release list"
    ],
    ["a list of no build", { issuedAt, builds: [] }, "it names no build"],
    ["a next build as the first build", withFirst({ channel: "next" }), "its first build is for the next channel"],
    ["a list with no time it was written", { builds: written.builds }, "it is no release list"],
    [
      "a list whose bytes break UTF-8",
      Buffer.concat([Buffer.from(JSON.stringify(written).slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")]),
      "The release list cannot be read: it is not UTF-8 text"
    ],
    ["a first build with no download", withFirst({ downloads: {} }), `its first build, ${library}, has no download`],
    [
      "a first build with a download install cannot read",
      withFirst({ downloads: { "linux-x64": { ...download("a.tar.xz", "0123456789abcdef", "a"), sha256: "A" } } }),
      "its first build cannot be pinned"
    ],
    [
      "a first build with a download that names no build",
      withFirst({ downloads: { "linux-x64": { ...download("a.tar.xz", "0123456789abcdef", "a"), build: undefined } } }),
      "its first build cannot be pinned"
    ],
    [
      "a first build with a location database that cannot be read",
      withFirst({ locationDatabase: { ...database("c"), buildEpoch: -1 } }),
      "its first build cannot be pinned"
    ],
    [
      "a first build this release does not run",
      withFirst({ version: beyond }),
      `The release list's first build, ${beyond}, is not one this release of xrio runs`
    ],
    ...["plan9-x64", "linux-x86_64", "linux-", "linux"].map((platform) =>
      [
        `a first build with a download for ${platform}, a platform Node never names`,
        withFirst({ downloads: { [platform]: download("a.tar.xz", "0123456789abcdef", "a") } }),
        `has a download for ${platform}, which is not a platform as Node names one`
      ] as const
    ),
    ...[
      ["of plain http", "http://releases.example/downloads/a.tar.xz", "is not an https URL"],
      ["of plain http to this machine", "http://127.0.0.1:8081/a.tar.xz", "is not an https URL"],
      ["relative to the list", "a.tar.xz", "is no absolute URL"],
      [
        "with no host of its own",
        "https:/downloads/a.tar.xz",
        "is not written as the URL Standard's parser writes it back"
      ],
      ["with its host in capitals", "https://Releases.example/a.tar.xz", "is not written as the URL Standard's parser"],
      ["with a user name", "https://user@releases.example/a.tar.xz", "has a user name or password"]
    ].flatMap(([form = "", url = "", reason = ""]) => [
      [
        `a first build with a download URL ${form}`,
        withFirst({ downloads: { "linux-x64": { ...download("a.tar.xz", "0123456789abcdef", "a"), url } } }),
        `the URL of its download for linux-x64 ${reason}`
      ] as const,
      [
        `a first build with a location database URL ${form}`,
        withFirst({ locationDatabase: { ...database("c"), url } }),
        `the URL of its location database ${reason}`
      ] as const
    ]),
    [
      "a first build whose Linux download's library is in another Persona schema than this release reads",
      withFirst({ downloads: { "linux-x64": { ...download("a.tar.xz", "0123456789abcdef", "a"), personaSchema: 2 } } }),
      "The release list's first build's download for linux-x64 has a Persona library in Persona schema 2, and this "
      + "release of xrio reads schema 1"
    ],
    [
      "a list past the length the Engine reads",
      servedAs(JSON.stringify(written), ReleaseList.maxListBytes + 1),
      `bytes long as served, signed, past the ${ReleaseList.maxListBytes} the Engine reads`
    ]
  ]

  for (const [name, list, reason] of refusals) {
    it.effect(`refuses ${name}, and writes no pin`, () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const { exit, pinFile } = yield* pinFrom(list)
        assert.isTrue(Exit.isFailure(exit))
        if (Exit.isFailure(exit)) assert.include(String(exit.cause), reason)
        assert.isFalse(yield* fileSystem.exists(pinFile))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
  }

  it.effect("says which entry of this release's own Persona library it cannot read, and why, and writes no pin", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { folder, refused } = yield* unreadableOwnLibrary
      const { exit, pinFile } = yield* pinFrom(written).pipe(
        Effect.provideService(SessionPool.OwnLibraryFolder, folder)
      )
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        assert.include(
          String(exit.cause),
          `What this release of xrio runs cannot be told: ${refused}: this release cannot read it: `
        )
        // For the maintainer building the package from their own checkout: what the decoder said stays in.
        assert.include(String(exit.cause), unknownKey)
      }
      assert.isFalse(yield* fileSystem.exists(pinFile))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads a list of the length the Engine reads once it is served, signed, to its last byte", () =>
    Effect.gen(function*() {
      const { exit, pinFile } = yield* pinFrom(servedAs(JSON.stringify(written), ReleaseList.maxListBytes))
      assert.isTrue(Exit.isSuccess(exit))
      assert.strictEqual(Option.getOrThrow(yield* readBack(pinFile)).version, library)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("pins a macOS download whose library is in another Persona schema, as no library is loaded there", () =>
    Effect.gen(function*() {
      const laterSchema = { ...download("a.tar.xz", "0123456789abcdef", "a"), personaSchema: 2 }
      const { exit, pinFile } = yield* pinFrom(withFirst({ downloads: { "darwin-arm64": laterSchema } }))
      assert.isTrue(Exit.isSuccess(exit))
      assert.strictEqual(Option.getOrThrow(yield* readBack(pinFile)).version, library)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("pins an earlier build of its major version than its own library is for, on Linux as on macOS", () =>
    Effect.gen(function*() {
      for (const platform of ["linux-x64", "darwin-arm64"]) {
        const earlier = withFirst({
          version: older,
          downloads: { [platform]: download("a.tar.xz", "0123456789abcdef", "a") }
        })
        const { exit, pinFile } = yield* pinFrom(earlier)
        assert.isTrue(Exit.isSuccess(exit), platform)
        assert.strictEqual(Option.getOrThrow(yield* readBack(pinFile)).version, older, platform)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("takes the pin whole when it reads the list, so that a list removed after is still pinned", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const [listFile, pinFile] = [`${folder}/releases.json`, `${folder}/${PinnedBuild.pinFileName}`]
      yield* fileSystem.writeFileString(listFile, JSON.stringify(written))
      const pin = yield* pinOfListFile(listFile)
      yield* fileSystem.remove(listFile)
      yield* writePin(pin, pinFile)
      assert.strictEqual(Option.getOrThrow(yield* readBack(pinFile)).version, library)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes over no pin there already, and leaves it as it was", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const [listFile, pinFile] = [`${folder}/releases.json`, `${folder}/${PinnedBuild.pinFileName}`]
      yield* fileSystem.writeFileString(listFile, JSON.stringify(written))
      yield* fileSystem.writeFileString(pinFile, "earlier\n")
      const exit = yield* Effect.exit(Effect.flatMap(pinOfListFile(listFile), (pin) => writePin(pin, pinFile)))
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.include(String(exit.cause), `${pinFile} cannot be written`)
      assert.strictEqual(yield* fileSystem.readFileString(pinFile), "earlier\n")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
