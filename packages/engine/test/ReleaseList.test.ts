// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Result, Schema } from "effect"
import * as ReleaseList from "../src/ReleaseList.ts"
import { type Answer, serveReleases } from "./ReleaseServer.ts"

const decodeUrl = Schema.decodeUnknownResult(ReleaseList.ReleaseListUrl)
const urlOf = (url: string) => Schema.decodeUnknownSync(ReleaseList.ReleaseListUrl)(url)

const list = { builds: [{ version: "156.0.8078.95", security: true, downloads: { "linux-x64": {} } }] }

/** Why reading the list at `/releases.json` of a server that answers `answer` fails, within `maxWait`. */
const refusal = (answer: Answer, maxWait: Duration.Input = "5 seconds") =>
  Effect.gen(function*() {
    const { origin } = yield* serveReleases(() => answer)
    const error = yield* Effect.flip(ReleaseList.read(urlOf(`${origin}/releases.json`), maxWait))
    return error.reason
  }).pipe(Effect.scoped)

// Small numbers, so that two versions often share their first numbers.
const Part = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
const Version = Schema.Tuple([Part, Part, Part, Part])

/** A build of `version` with a download for `platform`. */
const build = (version: string, security: boolean, platform = "linux-x64") => ({
  version,
  security,
  downloads: { [platform]: {} }
})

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

  it("finds the security builds for a platform, and the newest of them newer than a build, by major version", () => {
    const versions = ReleaseList.securityVersions({
      builds: [
        build("156.0.8078.95", true),
        build("156.0.8078.100", true),
        build("156.0.8078.110", false),
        build("156.0.8078.120", true, "darwin-arm64"),
        build("157.0.8100.1", true),
        build("157.0.8100.9", true),
        build("156.0.8078.70", true)
      ]
    }, "linux-x64")
    assert.deepStrictEqual(versions, [
      "156.0.8078.95",
      "156.0.8078.100",
      "157.0.8100.1",
      "157.0.8100.9",
      "156.0.8078.70"
    ])
    assert.deepStrictEqual(ReleaseList.newerThan(versions, "156.0.8078.80"), {
      sameMajor: "156.0.8078.100",
      laterMajor: "157.0.8100.9"
    })
    assert.deepStrictEqual(ReleaseList.newerThan(versions, "157.0.8100.9"), {
      sameMajor: undefined,
      laterMajor: undefined
    })
  })

  it.effect("reads a list, ignoring the fields it does not know and what a download holds", () =>
    Effect.gen(function*() {
      const { origin } = yield* serveReleases(() => [200, {}, JSON.stringify({ ...list, signedBy: "someone" })])
      assert.deepStrictEqual(yield* ReleaseList.read(urlOf(`${origin}/releases.json`)), list)
    }).pipe(Effect.scoped))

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
        const body = JSON.stringify(list)
        // Begun at 600 ms and ended 600 ms later, past one wait of 1 second in all and within each of the two.
        const { origin } = yield* serveReleases(() => ({ body, beginsAfterMs: 600, endsAfterMs: 600 }))
        assert.deepStrictEqual(yield* ReleaseList.read(urlOf(`${origin}/releases.json`), "1 second"), list)
        // Begun at once and ended after its wait, or never, or ended late while it sends a little every 300 ms:
        // given up when its wait to end is over, which counts from its start, not from the last that came.
        const late = [{ endsAfterMs: 1_500 }, { endsAfterMs: "never" }, { endsAfterMs: 1_500, everyMs: 300 }] as const
        for (const answer of late) {
          assert.strictEqual(
            yield* refusal({ body, beginsAfterMs: 0, ...answer }, "1 second"),
            "its answer did not end in time"
          )
        }
        // The default: 30 seconds, for each of the two.
        assert.strictEqual(Duration.toMillis(Duration.fromInputUnsafe(ReleaseList.defaultMaxWait)), 30_000)
      }).pipe(Effect.scoped),
    { timeout: 15_000 }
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

  it.effect("refuses an answer other than 200, a long answer and one that is no list", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* refusal([404, {}, "not found"]), "it answered 404")
      assert.strictEqual(
        yield* refusal([200, {}, " ".repeat(1024 * 1024 + 1)]),
        "its answer is longer than 1048576 bytes"
      )
      assert.match(
        yield* refusal([200, {}, JSON.stringify({ builds: [{ version: "156" }] })]),
        /^its answer is no release list: /
      )
      assert.match(yield* refusal([200, {}, "<!DOCTYPE html>"]), /^its answer is no release list: /)
    }))
})
