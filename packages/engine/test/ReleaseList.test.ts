// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Duration, Effect, FileSystem, Option, Result, Schema, Struct } from "effect"
import { createHash } from "node:crypto"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import * as SessionPool from "../src/SessionPool.ts"
import { type Answer, serveReleases } from "./ReleaseServer.ts"
import { makeTestKey, signedList, testKey, trusting } from "./ReleaseSigning.ts"

const decodeUrl = Schema.decodeUnknownResult(ReleaseList.ReleaseListUrl)
const urlOf = (url: string) => Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(url)

const list = {
  issuedAt: 1_764_806_400_000,
  builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } }]
}

/** Why reading the list at `/releases.json` of a server that answers `answer` fails, within `maxWait`. */
const refusal = (answer: Answer, maxWait: Duration.Input = "5 seconds") =>
  Effect.gen(function*() {
    const { origin } = yield* serveReleases(() => answer)
    const error = yield* Effect.flip(ReleaseList.read(urlOf(`${origin}/releases.json`), maxWait))
    return error.reason
  }).pipe(Effect.scoped, trusting())

// Small numbers, so that two versions often share their first numbers.
const Part = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
const Version = Schema.Tuple([Part, Part, Part, Part])

/** A build of `version` with a download for `platform`. */
const build = (version: string, security: boolean, platform = "linux-x64") => ({
  version,
  security,
  downloads: { [platform]: {} }
})

/**
 * A list of security builds for `platform`, linux-x64 by default, each a
 * version and the Persona schema its download names, every download one an
 * update can install, its browser at `executable` in its archive.
 */
const listOfSchemas = (
  builds: ReadonlyArray<readonly [string, number, string?]>,
  platform = "linux-x64",
  executable = "chrome"
) => ({
  issuedAt: 1,
  builds: builds.map(([version, personaSchema, identifier = "0".repeat(16)]) => ({
    version,
    security: true,
    downloads: {
      [platform]: {
        url: "b.tar.gz",
        sha256: "0".repeat(64),
        size: 1,
        executable,
        build: identifier,
        personaSchema
      }
    }
  }))
})

/** A release made for 156.0.8078.80, which runs any build of its major version. */
const of156 = { madeFor: "156.0.8078.80", personaSchema: 1 }

/** Whether `installed` stands for `chosen` for a release made for 156, its version's builds in `order`. */
const stands = (installed: ReleaseList.KnownBuild, chosen: ReleaseList.KnownBuild, order: Array<string> = []) =>
  ReleaseList.standsFor(of156, installed, chosen, order)

/** A build of `version` whose identifier is `identifier`, unknown by default. */
const known = (version: string, identifier?: string): ReleaseList.KnownBuild => ({ version, build: identifier })

// Any code point but a surrogate's, so that multibyte and astral characters are among them.
const Character = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x10ffff }))).pipe(
  Arbitrary.filter((point) => point < 0xd800 || point > 0xdfff),
  Arbitrary.map((point) => String.fromCodePoint(point))
)
const Note = Arbitrary.array(Character).pipe(Arbitrary.map((characters) => characters.join("")))
const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }))
// Lengths about 32 bytes, 32 itself among them often.
const Bytes = Arbitrary.array(Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))), {
  minLength: 30,
  maxLength: 34
})

/** Why `result` failed, or nothing where it succeeded. */
const failureOf = (result: Result.Result<unknown, string>) => Option.getOrElse(Result.getFailure(result), () => "")

/** Why `served` is no list this release uses, trusting `keys`, the test key by default; none if it is one. */
const whyRefused = (served: string, keys = [testKey]) =>
  Option.getOrUndefined(Result.getFailure(ReleaseList.opened(Buffer.from(served), keys.map(({ trusted }) => trusted))))

/** The list a read gives, if any. */
const listOf = (read: Result.Result<ReleaseList.Verified, string>) => Result.map(read, (verified) => verified.list)

/** One of `values`. */
const oneOf = <const Values extends ReadonlyArray<string>>(values: Values) => Arbitrary.schema(Schema.Literals(values))

/**
 * One part of a URL: one of `clean`, or, about one time in seven or eight,
 * as the runner leans its draws toward their bounds, one of `odd`, forms
 * that make a URL not whole, the forms found so far among them. So about a
 * third of the URLs made of these parts are whole, and a property on whole
 * URLs asserts in hundreds of a run's cases.
 */
const urlPart = (clean: ReadonlyArray<string>, odd: ReadonlyArray<string>) =>
  Arbitrary.all([
    oneOf(clean),
    oneOf(odd),
    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })))
  ])
    .pipe(Arbitrary.map(([cleanPart, oddPart, draw]): string => draw === 0 ? oddPart : cleanPart))

/** The parts of whole URLs. */
const whole = {
  host: ["releases.example", "a.example", "127.0.0.1", "[::1]", "xn--bcher-kva.example"],
  port: ["", ":8443", ":1"],
  segment: ["downloads", "a.tar.xz", "v1", "a%20b", "~x", ""],
  query: ["", "?a=1", "?a=b&c=d"],
  fragment: ["", "#b"]
} as const

/** The text of a URL from its parts: its scheme and slashes, user name, host, port, the slash before its path, the path's segments, query and fragment. */
const textOfParts = (
  [start, userInfo, host, port, slash, segments, query, fragment]: readonly [
    string,
    string,
    string,
    string,
    string,
    ReadonlyArray<string>,
    string,
    string
  ]
) => `${start}${userInfo}${host}${port}${slash}${segments.join("/")}${query}${fragment}`

/** URLs made of `whole`'s parts, with an odd part among them now and then (`urlPart`). */
const UrlText = Arbitrary.all([
  urlPart(["https://"], ["http://", "file://", "https:/", "https:", "", " https://", "HTTPS://"]),
  urlPart([""], ["user@", "user:secret@", ":secret@", "@"]),
  urlPart(whole.host, ["RELEASES.example", "releases.example.", "base.invalid\\", ""]),
  urlPart(whole.port, [":443", ":08443", ":"]),
  urlPart(["/"], ["", "\\", "//"]),
  Arbitrary.array(urlPart(whole.segment, ["..", ".", "%2e", "%2E", ".%2e", "\\", " ", "a b"]), { maxLength: 4 }),
  urlPart(whole.query, ["?", "? "]),
  urlPart(whole.fragment, ["#", "# "])
]).pipe(Arbitrary.map(textOfParts))

/** Whole URLs alone, made of `whole`'s parts. */
const WholeUrlText = Arbitrary.all([
  oneOf(whole.host),
  oneOf(whole.port),
  Arbitrary.array(oneOf(whole.segment), { maxLength: 4 }),
  oneOf(whole.query),
  oneOf(whole.fragment)
]).pipe(
  Arbitrary.map(([host, port, segments, query, fragment]) =>
    textOfParts(["https://", "", host, port, "/", segments, query, fragment])
  )
)

/** The addresses a list may be served from that a download's URL is read against, and `address`, where it parses. */
const listAddresses = (address: string) =>
  [
    "https://releases.example/releases.json",
    "https://other.example/a/b/",
    "http://127.0.0.1:8080/list.json",
    "file:///lists/releases.json",
    address
  ].flatMap((text) => {
    const parsed = URL.parse(text)
    return parsed === null ? [] : [parsed]
  })

/** Asserts that `url` reads as itself against each of `addresses`. */
const readsAsItself = (url: string, addresses: ReadonlyArray<URL>) => {
  for (const address of addresses) assert.strictEqual(URL.parse(url, address.href)?.href, url, address.href)
}

describe("ReleaseList", () => {
  it.each(
    [
      ["https://releases.example/browsers.json", true],
      ["http://127.0.0.1:8080/browsers.json", true],
      ["http://127.1:8080/browsers.json", true],
      ["http://[::1]:8080/browsers.json", true],
      ["http://localhost:8080/browsers.json", false],
      ["http://releases.example/browsers.json", false],
      ["https://user:secret@releases.example/browsers.json", false],
      ["ftp://releases.example/browsers.json", false],
      ["/browsers.json", false],
      [" https://releases.example/browsers.json", false]
    ] as const
  )("takes %s as a release list's address: %s", (url, taken) => {
    assert.strictEqual(Result.isSuccess(decodeUrl(url)), taken)
  })

  it.prop(
    "takes every URL made of whole parts, and each reads as itself against any address",
    [WholeUrlText, UrlText],
    ([url, address]) => {
      assert.strictEqual(ReleaseList.wholeUrlProblem(url), undefined, url)
      readsAsItself(url, listAddresses(address))
    }
  )

  it.prop(
    "takes a download's URL as whole only where it is https, with no user name or password, and reads as its own text against any address",
    [UrlText, UrlText],
    ([url, address]) => {
      if (ReleaseList.wholeUrlProblem(url) !== undefined) return
      const parsed = URL.parse(url)
      assert.strictEqual(parsed?.href, url)
      assert.strictEqual(parsed?.protocol, "https:")
      assert.strictEqual(`${parsed?.username}${parsed?.password}`, "")
      readsAsItself(url, listAddresses(address))
    },
    // Many, since a form not found yet may need two odd parts at once, and each case takes microseconds.
    { arbitrary: { runs: 2_000 } }
  )

  it.effect("makes URLs of which many are whole and many are not, so that both properties assert", () =>
    Effect.gen(function*() {
      const urls = yield* Arbitrary.sampleEffect(UrlText, { count: 200, seed: 1 })
      const taken = urls.filter((url) => ReleaseList.wholeUrlProblem(url) === undefined).length
      assert.isAtLeast(taken, 50)
      assert.isAtLeast(urls.length - taken, 20)
    }))

  it.each(
    [
      ["https://releases.example/downloads/a.tar.xz", undefined],
      ["./downloads/a.tar.xz", "is no absolute URL"],
      ["http://releases.example/downloads/a.tar.xz", "is not an https URL"],
      ["http://127.0.0.1:8081/a.tar.xz", "is not an https URL"],
      ["https://user@releases.example/a.tar.xz", "has a user name or password"],
      ["https://user:secret@releases.example/a.tar.xz", "has a user name or password"],
      ["https://:secret@releases.example/a.tar.xz", "has a user name or password"],
      ["https://RELEASES.example:443/downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
      ["https:/downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
      ["https:downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
      ["https:/base.invalid/../downloads/a.tar.xz", "is not written as the URL Standard's parser writes it back"],
      ["https://releases.example/a.tar.xz ", "is not written as the URL Standard's parser writes it back"],
      ["https://releases.example", "is not written as the URL Standard's parser writes it back"],
      ["https://user@Releases.example/a.tar.xz", "has a user name or password"]
    ] as const
  )("reads %s as a whole download URL, or why not: %s", (url, why) => {
    assert.strictEqual(ReleaseList.wholeUrlProblem(url), why)
  })

  it.prop(
    "orders versions as their numbers do, major first",
    [Version, Version],
    ([a, b]) => {
      const [x, y] = [a.join("."), b.join(".")]
      const differs = a.findIndex((number, index) => number !== b[index])
      const newer = differs !== -1 && (a[differs] ?? 0) > (b[differs] ?? 0)
      assert.strictEqual(ReleaseList.isNewer(x, y), newer)
      assert.isFalse(ReleaseList.isNewer(x, y) && ReleaseList.isNewer(y, x))
      assert.isTrue(Schema.is(ReleaseList.BuildVersion)(x))
    }
  )

  it.each(["156.0.8078", "156.0.8078.80.1", "156.0.08078.80", "156.0.8078.x", "1560000000.0.0.0"])(
    "takes no %s as a build's version",
    (version) => {
      assert.isFalse(Schema.is(ReleaseList.BuildVersion)(version))
    }
  )

  it("chooses the build that replaces a browser by what this release runs, or else one that needs its release, and why", () => {
    const found = {
      versions: ["156.0.8078.95", "156.0.8078.100", "157.0.8100.9"],
      installable: ["156.0.8078.100"],
      personaSchemas: new Map(),
      builds: new Map()
    }
    const replaces100: ReleaseList.Next = {
      _tag: "Replaces",
      version: "156.0.8078.100",
      build: undefined,
      installable: true
    }
    assert.deepStrictEqual(ReleaseList.nextBuild(found, known("156.0.8078.80"), of156), replaces100)
    // A browser newer than the version this release is made for, its own library's, is replaced by a newer one of
    // its major version, whatever its version, as each build carries its own library.
    assert.deepStrictEqual(ReleaseList.nextBuild(found, known("156.0.8078.95"), of156), replaces100)
    // A browser of an earlier major version than this release runs is replaced by a build this release runs.
    assert.deepStrictEqual(ReleaseList.nextBuild(found, known("155.0.8000.90"), of156), replaces100)
    // A build this release does not run needs its release, and why is measured against what this release is made for.
    assert.deepStrictEqual(
      ReleaseList.nextBuild({ ...found, versions: ["157.0.8100.9"] }, known("156.0.8078.80"), of156),
      {
        _tag: "NeedsRelease",
        version: "157.0.8100.9",
        reason: "LaterMajor",
        madeFor: "156.0.8078.80"
      }
    )
    assert.deepStrictEqual(
      ReleaseList.nextBuild(
        { versions: ["156.0.8078.95"], installable: [], personaSchemas: new Map(), builds: new Map() },
        known("155.0.8000.90"),
        {
          madeFor: "157.0.8100.9",
          personaSchema: 1
        }
      ),
      { _tag: "NeedsRelease", version: "156.0.8078.95", reason: "EarlierMajor", madeFor: "157.0.8100.9" }
    )
    // A release made for no version that can be told runs none.
    assert.deepStrictEqual(
      ReleaseList.nextBuild(found, known("156.0.8078.80"), { madeFor: undefined, personaSchema: undefined }),
      {
        _tag: "NeedsRelease",
        version: "157.0.8100.9",
        reason: "Unknown"
      }
    )
    // A browser this release does not run is replaced by the newest build it runs, of any version, an older one too.
    assert.deepStrictEqual(ReleaseList.nextBuild(found, known("157.0.8100.9"), of156), replaces100)
    // With no build this release runs on the list, such a browser is told of none that replaces it.
    assert.isUndefined(
      ReleaseList.nextBuild(
        { versions: ["157.0.8100.9"], installable: [], personaSchemas: new Map(), builds: new Map() },
        known("157.0.8100.9"),
        of156
      )
    )
  })

  it("chooses the newest build this release runs where none is installed, or else the newest that needs its release", () => {
    const found = {
      versions: ["156.0.8078.95", "156.0.8078.100", "157.0.8100.9"],
      installable: ["156.0.8078.100"],
      personaSchemas: new Map(),
      builds: new Map()
    }
    assert.deepStrictEqual(ReleaseList.nextBuild(found, undefined, of156), {
      _tag: "Replaces",
      version: "156.0.8078.100",
      build: undefined,
      installable: true
    })
    assert.deepStrictEqual(
      ReleaseList.nextBuild(
        { versions: ["157.0.8100.9"], installable: [], personaSchemas: new Map(), builds: new Map() },
        undefined,
        of156
      ),
      {
        _tag: "NeedsRelease",
        version: "157.0.8100.9",
        reason: "LaterMajor",
        madeFor: "156.0.8078.80"
      }
    )
    assert.isUndefined(
      ReleaseList.nextBuild(
        { versions: [], installable: [], personaSchemas: new Map(), builds: new Map() },
        undefined,
        of156
      )
    )
    assert.strictEqual(ReleaseList.newestNewer(found, "156.0.8078.95"), "157.0.8100.9")
    assert.isUndefined(ReleaseList.newestNewer(found, "157.0.8100.9"))
  })

  it("passes over a build whose library is in another Persona schema for an older one this release reads", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    // .82's library is in a later schema than this release reads, .81's in its own.
    const both = ReleaseList.foundIn(
      listOfSchemas([["156.0.8078.82", 2], ["156.0.8078.81", 1]]),
      listUrl,
      "linux-x64",
      1
    )
    assert.deepStrictEqual(both.personaSchemas, new Map([["156.0.8078.82", 2], ["156.0.8078.81", 1]]))
    assert.isFalse(ReleaseList.runsBuild(of156, both, "156.0.8078.82"))
    assert.isTrue(ReleaseList.runsBuild(of156, both, "156.0.8078.81"))
    assert.deepStrictEqual(ReleaseList.nextBuild(both, known("156.0.8078.80"), of156), {
      _tag: "Replaces",
      version: "156.0.8078.81",
      build: "0".repeat(16),
      installable: true
    })
    // With .82 alone, it needs a newer release, by its schema; with a release that reads a later one, an earlier.
    const later = ReleaseList.foundIn(listOfSchemas([["156.0.8078.82", 2]]), listUrl, "linux-x64", 1)
    assert.deepStrictEqual(ReleaseList.nextBuild(later, known("156.0.8078.80"), of156), {
      _tag: "NeedsRelease",
      version: "156.0.8078.82",
      reason: "LaterSchema",
      personaSchema: 2,
      reads: 1,
      rebuild: undefined
    })
    const earlier = ReleaseList.foundIn(listOfSchemas([["156.0.8078.82", 1]]), listUrl, "linux-x64", 1)
    assert.deepStrictEqual(ReleaseList.nextBuild(earlier, known("156.0.8078.80"), { ...of156, personaSchema: 2 }), {
      _tag: "NeedsRelease",
      version: "156.0.8078.82",
      reason: "EarlierSchema",
      personaSchema: 1,
      reads: 2,
      rebuild: undefined
    })
    // A build of another major version is measured by its major version, whatever its schema.
    const beyond = ReleaseList.foundIn(listOfSchemas([["157.0.8100.9", 2]]), listUrl, "linux-x64", 1)
    const beyondNext = ReleaseList.nextBuild(beyond, known("156.0.8078.80"), of156)
    assert.strictEqual(beyondNext?._tag === "NeedsRelease" ? beyondNext.reason : undefined, "LaterMajor")
  })

  it.effect("reads a macOS build's identifier beside its app bundle, so that a rebuild of its version is newer", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const [rebuilt, built] = ["a".repeat(16), "b".repeat(16)]
      // As a macOS build's archive unpacks: its app bundle, with the file that names the build beside it.
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const executable = "Chromium.app/Contents/MacOS/Chromium"
      yield* fileSystem.makeDirectory(`${folder}/Chromium.app/Contents/MacOS`, { recursive: true })
      yield* fileSystem.writeFileString(`${folder}/${executable}`, "")
      yield* fileSystem.writeFileString(
        `${folder}/xrio-build.json`,
        JSON.stringify({ version: "156.0.8078.81", build: built })
      )
      const running = known("156.0.8078.81", yield* SessionPool.buildIdentifierOf(`${folder}/${executable}`))
      assert.strictEqual(running.build, built, "The build's identifier was not read through its executable's path")
      const found = ReleaseList.foundIn(
        listOfSchemas([["156.0.8078.81", 1, rebuilt], ["156.0.8078.81", 1, built]], "darwin-arm64", executable),
        new URL("https://releases.test/browsers/list.json"),
        "darwin-arm64",
        1
      )
      assert.isTrue(ReleaseList.isNewerBuild(found, "156.0.8078.81", running))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it("names a rebuild of the running build's version as newer only where the list puts it before that build", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const [rebuilt, built, other] = ["a".repeat(16), "b".repeat(16), "c".repeat(16)]
    // The list's writer puts a rebuild of a version before the build it replaces.
    const found = ReleaseList.foundIn(
      listOfSchemas([["156.0.8078.81", 1, rebuilt], ["156.0.8078.81", 1, built]]),
      listUrl,
      "linux-x64",
      1
    )
    assert.deepStrictEqual(
      found.builds,
      new Map([["156.0.8078.81", {
        chosen: rebuilt,
        newest: { build: rebuilt, personaSchema: 1 },
        inOrder: [rebuilt, built]
      }]])
    )
    const rebuild: ReleaseList.Next = {
      _tag: "Rebuild",
      version: "156.0.8078.81",
      build: rebuilt,
      replaces: built,
      installable: true
    }
    assert.isTrue(ReleaseList.isNewerBuild(found, "156.0.8078.81", known("156.0.8078.81", built)))
    assert.deepStrictEqual(ReleaseList.nextBuild(found, known("156.0.8078.81", built), of156), rebuild)
    // The rebuild itself, a build whose identifier is not known, and one the list does not name, as one packed by
    // hand, are replaced by none of their version, since the list does not say which came later.
    for (const running of [rebuilt, undefined, other]) {
      assert.isFalse(ReleaseList.isNewerBuild(found, "156.0.8078.81", known("156.0.8078.81", running)), running)
      assert.isUndefined(ReleaseList.nextBuild(found, known("156.0.8078.81", running), of156), running)
    }
    // A build listed before the rebuild is not replaced by it.
    const reversed = ReleaseList.foundIn(
      listOfSchemas([["156.0.8078.81", 1, built], ["156.0.8078.81", 1, rebuilt]]),
      listUrl,
      "linux-x64",
      1
    )
    assert.isUndefined(ReleaseList.nextBuild(reversed, known("156.0.8078.81", built), of156))
    // A rebuild in a Persona schema this release does not read, listed before the build it runs, needs the release
    // that reads it, told with both builds; the rebuild itself, a build whose identifier is not known, and one the
    // list does not name need none.
    const otherSchema = ReleaseList.foundIn(
      listOfSchemas([["156.0.8078.81", 2, rebuilt], ["156.0.8078.81", 1, built]]),
      listUrl,
      "linux-x64",
      1
    )
    assert.deepStrictEqual(ReleaseList.nextBuild(otherSchema, known("156.0.8078.81", built), of156), {
      _tag: "NeedsRelease",
      version: "156.0.8078.81",
      reason: "LaterSchema",
      personaSchema: 2,
      reads: 1,
      rebuild: { build: rebuilt, replaces: built }
    })
    assert.deepStrictEqual(
      ReleaseList.nextBuild(otherSchema, known("156.0.8078.81", built), { ...of156, personaSchema: 3 }),
      {
        _tag: "NeedsRelease",
        version: "156.0.8078.81",
        reason: "EarlierSchema",
        personaSchema: 2,
        reads: 3,
        rebuild: { build: rebuilt, replaces: built }
      }
    )
    for (const running of [rebuilt, undefined, other]) {
      assert.isUndefined(ReleaseList.nextBuild(otherSchema, known("156.0.8078.81", running), of156), running)
    }
    // A build that fixed no security issue keeps its place in the order: a security rebuild listed before it replaces
    // it, though the update takes security builds alone.
    const ofBoth = listOfSchemas([["156.0.8078.81", 1, rebuilt], ["156.0.8078.81", 1, built]])
    const notSecurity = ReleaseList.foundIn(
      {
        ...ofBoth,
        builds: ofBoth.builds.map((listed, index) => index === 1 ? { ...listed, security: false } : listed)
      },
      listUrl,
      "linux-x64",
      1
    )
    assert.deepStrictEqual(notSecurity.versions, ["156.0.8078.81"])
    assert.deepStrictEqual(ReleaseList.nextBuild(notSecurity, known("156.0.8078.81", built), of156), rebuild)
    // A newer version still replaces any build of an earlier one, its identifier aside.
    const newer = ReleaseList.foundIn(
      listOfSchemas([["156.0.8078.82", 1, other], ["156.0.8078.81", 1, rebuilt], ["156.0.8078.81", 1, built]]),
      listUrl,
      "linux-x64",
      1
    )
    assert.deepStrictEqual(ReleaseList.nextBuild(newer, known("156.0.8078.81", rebuilt), of156), {
      _tag: "Replaces",
      version: "156.0.8078.82",
      build: other,
      installable: true
    })
  })

  it("finds what a list of many builds and platforms within its bound names for one, in one pass", () => {
    // 3,000 security builds, each with a record for ten platforms that no update can use, well within the list's
    // 1 MiB bound: a scan of every build for each platform's every version read them some millions of times, and
    // took seconds on the Engine's thread.
    const platforms = Array.from({ length: 10 }, (_, index) => `platform-${index}`)
    const builds = Array.from({ length: 3_000 }, (_, index) => ({
      version: `156.0.${8_000 + Math.floor(index / 100)}.${index % 100}`,
      security: true,
      downloads: Object.fromEntries(platforms.map((platform) => [platform, {}]))
    }))
    const text = JSON.stringify({ issuedAt: 1, builds })
    assert.isBelow(text.length, 1024 * 1024)
    const large = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseList.ReleaseList))(text)
    // Counts each read of a build from the list, however the pass goes over it.
    let reads = 0
    const counted = new Proxy(large.builds, {
      get: (target, key, receiver) => {
        if (typeof key === "string" && /^\d+$/u.test(key)) reads++
        return Reflect.get(target, key, receiver)
      }
    })
    const found = ReleaseList.foundIn(
      { issuedAt: 1, builds: counted },
      new URL("https://releases.test/list.json"),
      "platform-9",
      1
    )
    assert.lengthOf(found.versions, 3_000)
    assert.deepStrictEqual(found.installable, [])
    // One pass: each build read once.
    assert.strictEqual(reads, builds.length)
  })

  it("names the builds a release runs by its major version", () => {
    assert.strictEqual(ReleaseList.runsName(of156), "156")
    assert.strictEqual(ReleaseList.runsName({ madeFor: "156.0.8078.95", personaSchema: 1 }), "156")
    assert.isUndefined(ReleaseList.runsName({ madeFor: undefined, personaSchema: undefined }))
  })

  it("takes a build there already for the one chosen where it is as new, this release runs it, and no rebuild replaces it", () => {
    assert.isTrue(stands(known("156.0.8078.95"), known("156.0.8078.95")))
    assert.isTrue(stands(known("156.0.8078.100"), known("156.0.8078.95")))
    assert.isFalse(stands(known("156.0.8078.90"), known("156.0.8078.95")))
    // As new, or newer, but one this release does not run: installed over.
    assert.isFalse(stands(known("157.0.8100.9"), known("156.0.8078.95")))
    // Of one version, a rebuild the list puts before the build installed is installed in its place; the build
    // installed stands for one listed after it, as an earlier rebuild another install took, and for its own.
    const [later, earlier, unlisted] = ["a".repeat(16), "b".repeat(16), "c".repeat(16)]
    const order = [later, earlier]
    assert.isFalse(stands(known("156.0.8078.95", earlier), known("156.0.8078.95", later), order))
    assert.isTrue(stands(known("156.0.8078.95", later), known("156.0.8078.95", earlier), order))
    assert.isTrue(stands(known("156.0.8078.95", later), known("156.0.8078.95", later), order))
    // A build with no known identifier, or one the list does not name, and a list that gives no order, compare by
    // version alone.
    assert.isTrue(stands(known("156.0.8078.95"), known("156.0.8078.95", later), order))
    assert.isTrue(stands(known("156.0.8078.95", unlisted), known("156.0.8078.95", later), order))
    assert.isTrue(stands(known("156.0.8078.95", earlier), known("156.0.8078.95", later)))
    // A newer version stands for an earlier one whatever their identifiers.
    assert.isTrue(stands(known("156.0.8078.100", earlier), known("156.0.8078.95", later), order))
    assert.isFalse(
      ReleaseList.standsFor(
        { madeFor: undefined, personaSchema: undefined },
        known("156.0.8078.100"),
        known("156.0.8078.95"),
        []
      )
    )
  })

  it("finds a version's download for a platform among its records for each, as the update can use it, or why not", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const download = {
      url: "b.tar.gz",
      sha256: "0".repeat(64),
      size: 1,
      executable: "chrome",
      build: "0".repeat(16),
      personaSchema: 1
    }
    const at = (version: string, url: string) => ({
      version,
      security: true,
      downloads: { "linux-x64": { ...download, url } }
    })
    const twice = {
      issuedAt: 1,
      builds: [
        { version: "156.0.8078.95", security: true, downloads: { "darwin-arm64": download } },
        { version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } },
        build("156.0.8078.100", true),
        {
          version: "156.0.8078.110",
          security: true,
          downloads: { "linux-x64": { ...download, executable: "../chrome" } }
        },
        at("156.0.8078.120", "ftp://releases.test/b.tar.gz"),
        at("156.0.8078.130", "http://127.0.0.1:8080/b.tar.gz"),
        // A NUL, which ends no path the system reads.
        {
          version: "156.0.8078.140",
          security: true,
          downloads: { "linux-x64": { ...download, executable: "chrome\u0000" } }
        },
        // A path that names a folder, the archive's own.
        { version: "156.0.8078.160", security: true, downloads: { "linux-x64": { ...download, executable: "./" } } },
        { version: "156.0.8078.170", security: true, downloads: { "linux-x64": { ...download, executable: "bin/." } } },
        // Without its build's identifier, or with one of capitals.
        { version: "156.0.8078.180", security: true, downloads: { "linux-x64": Struct.omit(download, ["build"]) } },
        {
          version: "156.0.8078.190",
          security: true,
          downloads: { "linux-x64": { ...download, build: "0".repeat(15) + "A" } }
        }
      ]
    }
    assert.deepStrictEqual(
      ReleaseList.downloadOf(twice, listUrl, "156.0.8078.95", "linux-x64", 1),
      Result.succeed({ download, url: new URL("https://releases.test/browsers/b.tar.gz") })
    )
    const why = (version: string) => Result.getFailure(ReleaseList.downloadOf(twice, listUrl, version, "linux-x64", 1))
    assert.deepStrictEqual(why("156.0.8078.150"), Option.some("the list gives no download of it for linux-x64"))
    assert.include(Option.getOrElse(why("156.0.8078.140"), () => ""), "its executable is not a path inside its archive")
    assert.include(Option.getOrElse(why("156.0.8078.160"), () => ""), "its executable is not a path inside its archive")
    assert.include(Option.getOrElse(why("156.0.8078.170"), () => ""), "its executable is not a path inside its archive")
    assert.include(Option.getOrElse(why("156.0.8078.100"), () => ""), "its download for linux-x64 cannot be read")
    assert.include(Option.getOrElse(why("156.0.8078.180"), () => ""), "its download for linux-x64 cannot be read")
    assert.include(
      Option.getOrElse(why("156.0.8078.190"), () => ""),
      "Expected a build identifier of 16 lowercase hexadecimal digits"
    )
    assert.include(Option.getOrElse(why("156.0.8078.120"), () => ""), "Expected an https URL")
    // A list elsewhere may not name a download on this machine over plain http.
    assert.include(
      Option.getOrElse(why("156.0.8078.130"), () => ""),
      "Expected no URL of another host to lead to plain http on this machine"
    )
    assert.deepStrictEqual(ReleaseList.foundIn(twice, listUrl, "linux-x64", 1).installable, ["156.0.8078.95"])
  })

  it("judges a version listed twice for a platform by its first record in the release's schema, in the update and the warning alike", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const download = {
      url: "b.tar.gz",
      sha256: "0".repeat(64),
      size: 1,
      executable: "chrome",
      build: "0".repeat(16),
      personaSchema: 1
    }
    // The first record of .95 for linux-x64 is one the update refuses; the second, one it would take.
    const listed = {
      issuedAt: 1,
      builds: [
        { version: "156.0.8078.95", security: true, downloads: { "linux-x64": { ...download, url: "ftp://a/b" } } },
        { version: "156.0.8078.95", security: true, downloads: { "linux-x64": download } }
      ]
    }
    assert.include(
      Option.getOrElse(
        Result.getFailure(ReleaseList.downloadOf(listed, listUrl, "156.0.8078.95", "linux-x64", 1)),
        () => ""
      ),
      "Expected an https URL"
    )
    assert.deepStrictEqual(ReleaseList.foundIn(listed, listUrl, "linux-x64", 1), {
      versions: ["156.0.8078.95", "156.0.8078.95"],
      installable: [],
      personaSchemas: new Map(),
      // Each record's build, though neither can be installed: the first is the one the update would take.
      builds: new Map([["156.0.8078.95", {
        chosen: "0".repeat(16),
        newest: { build: "0".repeat(16), personaSchema: 1 },
        inOrder: ["0".repeat(16), "0".repeat(16)]
      }]])
    })
  })

  it("passes over a signed next build when selecting a stable browser and database", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const version = "156.0.8078.95"
    const platform = "linux-x64"
    const identifier = "1".repeat(16)
    const download = {
      url: "stable.tar.gz",
      sha256: "0".repeat(64),
      size: 1,
      executable: "chrome",
      build: identifier,
      personaSchema: 1
    }
    const database = { url: "stable.mmdb.gz", sha256: "a".repeat(64), size: 2, buildEpoch: 1_759_536_000 }
    const stable = { version, security: true, downloads: { [platform]: download }, locationDatabase: database }
    const next = {
      ...stable,
      channel: "next",
      downloads: { [platform]: { ...download, url: "next.tar.gz", sha256: "1".repeat(64) } },
      locationDatabase: { ...database, url: "next.mmdb.gz" }
    }
    const read =
      Result.getOrThrow(ReleaseList.opened(Buffer.from(signedList({ issuedAt: 1, builds: [next, stable] })), [
        testKey.trusted
      ])).list
    assert.deepStrictEqual(ReleaseList.foundIn(read, listUrl, platform, 1).builds.get(version)?.inOrder, [identifier])
    assert.deepStrictEqual(
      Result.map(ReleaseList.downloadOf(read, listUrl, version, platform, 1), (usable) => usable.download),
      Result.succeed(download)
    )
    assert.deepStrictEqual(
      Result.map(
        ReleaseList.downloadOfBuild(read, listUrl, version, identifier, platform),
        (usable) => usable.download
      ),
      Result.succeed(download)
    )
    assert.deepStrictEqual(
      Result.map(
        ReleaseList.locationDatabaseOf(read, listUrl, version, identifier, platform),
        (usable) => usable.database
      ),
      Result.succeed(database)
    )
  })

  it("finds a version's download by its build identifier past a record of it that cannot be used", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const pinned = "1".repeat(16)
    const download = {
      url: "b.tar.gz",
      sha256: "0".repeat(64),
      size: 1,
      executable: "chrome",
      build: pinned,
      personaSchema: 1
    }
    const refused = { ...download, url: "ftp://a/b" }
    // A build of 156.0.8078.95 for each record, in order, as its download for linux-x64.
    const found = (...records: ReadonlyArray<unknown>) =>
      ReleaseList.downloadOfBuild(
        {
          issuedAt: 1,
          builds: records.map((record) => ({
            version: "156.0.8078.95",
            security: false,
            downloads: { "linux-x64": record }
          }))
        },
        listUrl,
        "156.0.8078.95",
        pinned,
        "linux-x64"
      )
    // A record of another identifier, and one of the pinned identifier the install cannot use, before a usable one.
    const usable = found({ ...download, build: "2".repeat(16) }, refused, download)
    assert.deepStrictEqual(Result.map(usable, ({ download: { url } }) => url), Result.succeed("b.tar.gz"))
    // An unusable record alone gives its own reason, not that there is none.
    assert.include(Option.getOrElse(Result.getFailure(found(refused)), () => ""), "Expected an https URL")
    assert.deepStrictEqual(
      Result.getFailure(found({ ...download, build: "2".repeat(16) })),
      Option.some(`the release list gives no download of its build ${pinned} for linux-x64`)
    )
  })

  it("finds a build's location database by its download's identifier, past a rebuild, or why it cannot", () => {
    const listUrl = new URL("https://releases.test/browsers/list.json")
    const pinned = "1".repeat(16)
    const download = {
      url: "b.tar.gz",
      sha256: "0".repeat(64),
      size: 1,
      executable: "chrome",
      build: pinned,
      personaSchema: 1
    }
    const database = { url: "dbip-city-lite.mmdb.gz", sha256: "a".repeat(64), size: 2, buildEpoch: 1_759_536_000 }
    // A build of 156.0.8078.95 for each pair, in order: its download for linux-x64 and its database, if any.
    const found = (...builds: ReadonlyArray<readonly [download: unknown, database?: unknown]>) =>
      ReleaseList.locationDatabaseOf(
        {
          issuedAt: 1,
          builds: builds.map(([record, locationDatabase]) => ({
            version: "156.0.8078.95",
            security: true,
            downloads: { "linux-x64": record },
            ...(locationDatabase === undefined ? {} : { locationDatabase })
          }))
        },
        listUrl,
        "156.0.8078.95",
        pinned,
        "linux-x64"
      )
    // A rebuild's database, and one of the build that cannot be used, are passed over for the build's own.
    assert.deepStrictEqual(
      found([{ ...download, build: "2".repeat(16) }, { ...database, size: 3 }], [download, { url: 5 }], [
        download,
        database
      ]),
      Result.succeed({ database, url: new URL("https://releases.test/browsers/dbip-city-lite.mmdb.gz") })
    )
    assert.strictEqual(failureOf(found([download])), "the release list gives its build no location database")
    assert.include(
      failureOf(found([download, { ...database, buildEpoch: -1 }])),
      "its location database cannot be read: "
    )
    assert.include(
      failureOf(found([download, { ...database, url: "http://127.0.0.1/db.mmdb.gz" }])),
      "its location database's URL cannot be used: Expected no URL of another host to lead to plain http"
    )
    assert.strictEqual(
      failureOf(found([{ ...download, build: "2".repeat(16) }, database])),
      `the release list gives no download of its build ${pinned} for linux-x64`
    )
    // Decoding a list keeps a build's database, which a list's schema would otherwise drop.
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(ReleaseList.ReleaseList)({
        issuedAt: 1,
        builds: [{ version: "156.0.8078.95", security: true, downloads: {}, locationDatabase: database }]
      }).builds[0]?.locationDatabase,
      database
    )
  })

  it("finds the security builds for a platform", () => {
    const { versions } = ReleaseList.foundIn(
      {
        issuedAt: 1,
        builds: [
          build("156.0.8078.95", true),
          build("156.0.8078.100", true),
          build("156.0.8078.110", false),
          build("156.0.8078.120", true, "darwin-arm64"),
          build("157.0.8100.1", true),
          build("157.0.8100.9", true),
          build("156.0.8078.70", true)
        ]
      },
      new URL("https://releases.test/list.json"),
      "linux-x64",
      1
    )
    assert.deepStrictEqual(versions, [
      "156.0.8078.95",
      "156.0.8078.100",
      "157.0.8100.1",
      "157.0.8100.9",
      "156.0.8078.70"
    ])
  })

  it.effect("reads a list, ignoring the fields it does not know and what a download holds", () =>
    Effect.gen(function*() {
      const { origin } = yield* serveReleases(() => [200, {}, signedList({ ...list, signedBy: "someone" })])
      assert.deepStrictEqual((yield* ReleaseList.read(urlOf(`${origin}/releases.json`))).list, list)
    }).pipe(Effect.scoped, trusting()))

  it.effect("refuses a redirect, which could have the request carry back something of the server's own", () =>
    Effect.gen(function*() {
      assert.strictEqual(
        yield* refusal([302, { location: "/v2/releases.json?client=abc123" }, ""]),
        "it answered 302, a redirect, which a release list may not answer: name the URL it is at"
      )
    }))

  // On the live clock, whose time passes as the server holds its answer.
  it.live("gives up on a list that does not answer in time", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* refusal("stall", "200 millis"), "it did not answer in time")
    }))

  // On the live clock, whose time passes as the server holds its answer's end.
  it.live(
    "gives an answer that began in time as long again to end, and gives up on one that does not end in it",
    () =>
      Effect.gen(function*() {
        const body = signedList(list)
        // Begun at 2 seconds and ended 2 seconds later: past one wait of 3 seconds in all, and within each of the two
        // by a second, so that a request slow to reach the server on a loaded machine still begins in time.
        const { origin } = yield* serveReleases(() => ({ body, beginsAfterMs: 2_000, endsAfterMs: 2_000 }))
        assert.deepStrictEqual((yield* ReleaseList.read(urlOf(`${origin}/releases.json`), "3 seconds")).list, list)
        // Begun at once and ended after its wait, or never, or ended late while it sends a little every 900 ms:
        // given up when its wait to end is over, which counts from its start, not from the last that came.
        const late = [{ endsAfterMs: 4_500 }, { endsAfterMs: "never" }, { endsAfterMs: 4_500, everyMs: 900 }] as const
        for (const answer of late) {
          assert.strictEqual(
            yield* refusal({ body, beginsAfterMs: 0, ...answer }, "3 seconds"),
            "its answer did not end in time"
          )
        }
        // The default: 30 seconds, for each of the two.
        assert.strictEqual(Duration.toMillis(Duration.fromInputUnsafe(ReleaseList.defaultMaxWait)), 30_000)
      }).pipe(Effect.scoped, trusting()),
    // About 4 seconds for the answer taken and 3 for each of the three given up.
    { timeout: 30_000 }
  )

  // On the live clock: a client that gives up before an answer begins leaves the server none of its timers.
  it.live("ends a split answer's timers when its client gives up before the answer begins", () =>
    Effect.gen(function*() {
      // A wait of half a second, wide enough for the request to reach the server on a loaded machine.
      const server = yield* serveReleases(() => ({
        body: "{}",
        beginsAfterMs: 1_000,
        endsAfterMs: "never",
        everyMs: 20
      }))
      const error = yield* Effect.flip(ReleaseList.read(urlOf(`${server.origin}/releases.json`), "500 millis"))
      assert.strictEqual(error.reason, "it did not answer in time")
      // The answer was asked for and its timer armed, so that its cleanup is what this case tests.
      assert.lengthOf(server.received, 1)
      // Past the wait to begin, when the answer's interval would have started.
      yield* Effect.sleep("700 millis")
      assert.strictEqual(server.timers(), 0)
    }).pipe(Effect.scoped))

  it.effect("follows a download's redirects, and refuses a URL of another host that leads to plain http here", () =>
    Effect.gen(function*() {
      // Another host of this machine, at the server's port, once it listens.
      let elsewhere = ""
      const { origin, received } = yield* serveReleases((path): Answer =>
        path === "/latest"
          ? [302, { location: "/v2/build.tar.gz" }, ""]
          : path === "/v2/build.tar.gz"
          ? [200, {}, "archive"]
          : path === "/elsewhere"
          ? [302, { location: `${elsewhere}/build.tar.gz` }, ""]
          : [404, {}, ""]
      )
      elsewhere = origin.replace("127.0.0.1", "127.0.0.2")
      const from = new URL(`${origin}/releases.json`)
      const response = yield* ReleaseList.openDownload(new URL(`${origin}/latest`), from, "5 seconds")
      assert.strictEqual(response.statusCode, 200)
      assert.deepStrictEqual(received.map(({ line }) => line), [
        "GET /latest HTTP/1.1",
        "GET /v2/build.tar.gz HTTP/1.1"
      ])
      const error = yield* Effect.flip(ReleaseList.openDownload(new URL(`${origin}/elsewhere`), from, "5 seconds"))
      assert.strictEqual(
        error.reason,
        "it redirected to a URL that cannot be used: Expected no URL of another host to lead to plain http on this "
          + "machine"
      )
      // The list's own URL is held to the same rule: a list elsewhere may not name a download here over plain http.
      const asked = received.length
      const named = yield* Effect.flip(
        ReleaseList.openDownload(
          new URL(`${origin}/v2/build.tar.gz`),
          new URL("https://releases.test/list.json"),
          "5 seconds"
        )
      )
      assert.strictEqual(
        named.reason,
        "its URL cannot be used: Expected no URL of another host to lead to plain http on this machine"
      )
      assert.lengthOf(received, asked)
    }).pipe(Effect.scoped))

  it.effect("refuses an answer other than 200, a long answer and one that is no list", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* refusal([404, {}, "not found"]), "it answered 404")
      assert.strictEqual(
        yield* refusal([200, {}, " ".repeat(1024 * 1024 + 1)]),
        "its answer is longer than 1048576 bytes"
      )
      assert.match(
        yield* refusal([200, {}, signedList({ issuedAt: 1, builds: [{ version: "156" }] })]),
        /^it is no release list: /
      )
      // Signed, without the time it was issued at, or with one past the latest a Date holds.
      assert.match(yield* refusal([200, {}, signedList({ builds: [] })]), /^it is no release list: /)
      assert.match(
        yield* refusal([200, {}, signedList({ issuedAt: 8_640_000_000_000_001, builds: [] })]),
        /^it is no release list: /
      )
      assert.match(yield* refusal([200, {}, "<!DOCTYPE html>"]), /^it is no signed release list: /)
    }))

  describe("its signature", () => {
    const other = makeTestKey()
    const text = JSON.stringify(list)

    it("reads a list signed by a key it trusts, beside one it does not, as while one key replaces another", () => {
      assert.deepStrictEqual(
        listOf(ReleaseList.opened(Buffer.from(signedList(list)), [testKey.trusted])),
        Result.succeed(list)
      )
      assert.deepStrictEqual(
        listOf(ReleaseList.opened(Buffer.from(signedList(list, [other, testKey])), [testKey.trusted])),
        Result.succeed(list)
      )
      assert.isUndefined(whyRefused(signedList(list, [other]), [testKey, other]))
    })

    it("refuses a list unsigned, signed by another key, or by none this release trusts", () => {
      assert.strictEqual(whyRefused(ReleaseList.servedText(text, [])), "its signature is refused: it is not signed")
      assert.strictEqual(
        whyRefused(signedList(list, [other])),
        "its signature is refused: it is signed by no key this release of xrio trusts"
      )
      assert.strictEqual(
        whyRefused(signedList(list), []),
        "its signature is refused: this release of xrio trusts no key to sign it yet"
      )
      // A list as written before lists were signed.
      assert.match(whyRefused(text) ?? "", /^it is no signed release list: /)
    })

    it("refuses a list changed after it was signed, and a signature another key made under a trusted key's name", () => {
      // A security build added to a signed list, its signature kept.
      const changed = JSON.stringify({ ...list, builds: [...list.builds, build("156.0.8078.200", true)] })
      assert.strictEqual(
        whyRefused(ReleaseList.servedText(changed, [testKey.sign(text)])),
        "its signature is refused: its signature does not verify"
      )
      const forged = { ...other.sign(text), key: testKey.trusted.id }
      assert.strictEqual(
        whyRefused(ReleaseList.servedText(text, [forged])),
        "its signature is refused: its signature does not verify"
      )
    })

    it("refuses more signatures than a list carries, and text whose UTF-8 is another text's", () => {
      const nine = Array.from({ length: ReleaseKeys.maxSignatures + 1 }, () => testKey.sign(text))
      assert.match(whyRefused(ReleaseList.servedText(text, nine)) ?? "", /^it is no signed release list: .*at most 8/su)
      // A lone surrogate, which UTF-8 holds as U+FFFD: the bytes signed would not be the text read.
      const lone = `${text.slice(0, -1)},"note":"\ud800"}`
      assert.strictEqual(
        whyRefused(ReleaseList.servedText(lone, [testKey.sign(lone)])),
        "its list is not text that UTF-8 can hold"
      )
    })

    it.prop(
      "verifies and reads back any well-formed text, multibyte and astral characters among it, as the bytes it is served as",
      [Note],
      ([note]) => {
        const noted = JSON.stringify({ ...list, note })
        const served = Buffer.from(ReleaseList.servedText(noted, [testKey.sign(noted)]))
        const read = Result.flatMap(
          ReleaseList.textOf(served),
          (decoded) => ReleaseList.verifiedText(decoded, [testKey.trusted])
        )
        assert.deepStrictEqual(read, Result.succeed(noted))
        assert.deepStrictEqual(listOf(ReleaseList.opened(served, [testKey.trusted])), Result.succeed(list))
      }
    )

    it.prop(
      "measures any text, as a writer bounds it, at the length it is served with as many signatures as a list carries",
      [Note],
      ([note]) => {
        const noted = JSON.stringify({ ...list, note })
        const signatures = Array.from({ length: ReleaseKeys.maxSignatures }, () => testKey.sign(noted))
        assert.strictEqual(
          ReleaseList.fullySignedLength(noted),
          Buffer.byteLength(ReleaseList.servedText(noted, signatures))
        )
      }
    )

    it.prop(
      "refuses any text with a character added under the signature of the text before",
      [Note, Character, Position],
      ([note, added, position]) => {
        const noted = JSON.stringify({ ...list, note })
        const at = position % (note.length + 1)
        const changed = JSON.stringify({ ...list, note: `${note.slice(0, at)}${added}${note.slice(at)}` })
        assert.strictEqual(
          whyRefused(ReleaseList.servedText(changed, [testKey.sign(noted)])),
          "its signature is refused: its signature does not verify"
        )
      }
    )

    it.prop("refuses a served list that any byte makes other than UTF-8", [Note, Position], ([note, position]) => {
      const served = Buffer.from(signedList({ ...list, note }))
      const at = position % (served.length + 1)
      // 0xFF begins no UTF-8 sequence and continues none.
      const broken = Buffer.concat([served.subarray(0, at), Buffer.of(0xff), served.subarray(at)])
      assert.deepStrictEqual(ReleaseList.textOf(broken), Result.fail("it is not UTF-8 text"))
      assert.deepStrictEqual(ReleaseList.opened(broken, [testKey.trusted]), Result.fail("it is not UTF-8 text"))
    })

    it.effect("refuses a list whose U+FFFD is served as bytes that break UTF-8, which would read as the text signed", () =>
      Effect.gen(function*() {
        const served = Buffer.from(signedList({ ...list, note: "\ufffd" }))
        // U+FFFD's own three bytes, replaced by one that a lenient read would take for it.
        const at = served.indexOf(Buffer.from("\ufffd"))
        assert.isAtLeast(at, 0)
        const broken = Buffer.concat([served.subarray(0, at), Buffer.of(0xff), served.subarray(at + 3)])
        assert.strictEqual(Buffer.from(broken).toString("utf8"), served.toString("utf8"))
        assert.strictEqual(yield* refusal([200, {}, broken]), "it is not UTF-8 text")
      }))

    it.prop("takes any 32 bytes as a key, by the first 16 digits of their SHA-256, and no other length", [Bytes], ([
      bytes
    ]) => {
      const raw = Buffer.from(bytes)
      const key = ReleaseKeys.trustedKey(raw.toString("base64"))
      if (raw.length === 32) {
        assert.strictEqual(Result.getOrThrow(key).id, createHash("sha256").update(raw).digest("hex").slice(0, 16))
      } else {
        assert.isTrue(Result.isFailure(key))
      }
    })

    it("takes a key's 32 bytes in base64, and names it by the first 16 digits of their SHA-256", () => {
      const raw = Buffer.alloc(32, 7)
      const key = ReleaseKeys.trustedKey(raw.toString("base64"))
      assert.strictEqual(
        Result.getOrThrow(key).id,
        createHash("sha256").update(raw).digest("hex").slice(0, 16)
      )
      for (const malformed of ["", raw.subarray(0, 31).toString("base64"), `${raw.toString("base64")} `]) {
        assert.isTrue(Result.isFailure(ReleaseKeys.trustedKey(malformed)))
      }
    })

    it.effect("is checked against this release's two keys, the signing key and the one held apart, and no other", () =>
      Effect.gen(function*() {
        // Written out again, so that a change to the keys this release trusts is made here too, on purpose.
        const halves = ["Sx/czZ5APbBQEFfdMhh7+zaZR4lgYrqo7P4KaAdJUCs=", "Dhm8N1wtDclfYaAOVFaheeKHcqIXSYkyDLi/RnfhgA0="]
        const trusted = yield* ReleaseKeys.Trusted
        assert.deepStrictEqual(
          trusted.map(({ id, publicKey }) => ({
            id,
            raw: Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64")
          })),
          halves.map((raw) => ({
            id: createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex").slice(0, 16),
            raw
          }))
        )
        const { origin } = yield* serveReleases(() => [200, {}, signedList(list)])
        const error = yield* Effect.flip(ReleaseList.read(urlOf(`${origin}/releases.json`)))
        assert.strictEqual(error.reason, "its signature is refused: it is signed by no key this release of xrio trusts")
      }).pipe(Effect.scoped))
  })
})
