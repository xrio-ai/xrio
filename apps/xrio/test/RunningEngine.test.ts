// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { unusedPort } from "@xrio-ai/engine/test/Servers"
import { Effect, Option, Redacted, Schema } from "effect"
import { EngineOutdated, type EngineSettings } from "xrio-contract"
import type * as EngineAsked from "../src/EngineAsked.ts"
import {
  EngineConnection,
  EngineNotReached,
  EngineOfAnotherRelease,
  SettingsDiffer,
  SettingsRefused
} from "../src/EngineConnection.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import * as RunningEngine from "../src/RunningEngine.ts"
import { nameTheBrowser } from "../src/Settings.ts"
import { version } from "../src/Version.ts"
import { key } from "./RestClient.ts"
import { standIn } from "./StandInEngine.ts"
import { xrio } from "./Xrio.ts"

/** Settings as `Settings.comparable` gives them, with `values`. */
const settingsOf = (values: EngineSettings["values"]): EngineSettings => ({ form: 1, values })

const digest = (letter: string) => ({ digest: letter.repeat(43) })

describe("RunningEngine.differingSettings", () => {
  it("names each setting whose value differs, a digest by its own, and none that is the same", () => {
    const ours = settingsOf({ maxAge: 5, releaseCheck: false, proxy: digest("A"), echoEndpoint: null })
    assert.deepStrictEqual(RunningEngine.differingSettings(ours, ours), [])
    assert.deepStrictEqual(
      RunningEngine.differingSettings(
        ours,
        settingsOf({ maxAge: 6, releaseCheck: false, proxy: digest("B"), echoEndpoint: null })
      ),
      ["maxAge", "proxy"]
    )
  })

  it("names a setting unset on one side and set on the other, and one the Engine gives that the command has not", () => {
    const ours = settingsOf({ maxAge: 5, proxy: null })
    assert.deepStrictEqual(RunningEngine.differingSettings(ours, settingsOf({ maxAge: 5, proxy: digest("A") })), [
      "proxy"
    ])
    assert.deepStrictEqual(RunningEngine.differingSettings(ours, settingsOf({ maxAge: 5, proxy: null, newer: true })), [
      "newer"
    ])
    assert.deepStrictEqual(RunningEngine.differingSettings(settingsOf({ maxAge: 5, proxy: digest("A") }), ours), [
      "proxy"
    ])
  })
})

/** What an Engine says of itself with `settings`, read, a newer release check's state among it. */
const said = (settings: EngineSettings | undefined): EngineAsked.Asked => ({
  _tag: "Read",
  description: {
    browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
    // A state no Engine of this version gives, read openly.
    releaseCheck: { state: "later" },
    ...(settings === undefined ? {} : { settings })
  }
})

describe("RunningEngine.settingsVerdict", () => {
  const ours = settingsOf({ maxAge: 5, proxy: null })
  const verdict = (asked: EngineAsked.Asked) =>
    Effect.flip(Effect.as(RunningEngine.settingsVerdict(asked, ours, "http://127.0.0.1:41823/"), "went on"))

  it.effect("goes on with an Engine whose settings are the command's, a newer release check's state among what it says", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* Effect.flip(verdict(said(ours))), "went on")
    }))

  it.effect("ends with the engine_outdated of an Engine older than its state directory's database", () =>
    Effect.gen(function*() {
      const error = new EngineOutdated({ message: "stop this older xrio", databaseVersion: 19, knownVersion: 18 })
      assert.strictEqual(yield* verdict({ _tag: "Outdated", error }), error)
    }))

  it.effect("names each setting that differs, and, for an answer with no settings this xrio reads, why", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* verdict(said(settingsOf({ maxAge: 6, proxy: null }))),
        new SettingsDiffer({ settings: ["maxAge"] })
      )
      assert.deepStrictEqual(
        yield* verdict(said(undefined)),
        new SettingsDiffer({ settings: [], unread: "its answer, when asked them, gives none" })
      )
      assert.deepStrictEqual(
        yield* verdict({ _tag: "Unreadable" }),
        new SettingsDiffer({ settings: [], unread: "its answer, when asked them, is not one this xrio reads" })
      )
    }))

  it("says why the Engine's settings could not be read, naming each setting the check was to compare, and no value", () => {
    const unread = "its answer, when asked them, gives none"
    assert.strictEqual(
      new SettingsDiffer({ settings: [], unread }).message,
      `The running Engine does not say the settings it runs with in a form this xrio reads: ${unread}`
    )
    assert.strictEqual(
      new SettingsDiffer({ settings: ["webhookSecret"], unread }).message,
      "The running Engine does not say the settings it runs with in a form this xrio reads, so its webhookSecret "
        + `could not be compared with this command's: ${unread}`
    )
  })

  it.effect("ends an Engine that did not answer as one not reached, which xrio ends with engineUnavailable", () =>
    Effect.gen(function*() {
      const ended = yield* verdict({ _tag: "NoAnswer" })
      assert.instanceOf(ended, EngineNotReached)
      assert.include(
        ended instanceof EngineNotReached ? ended.reason : "",
        "did not answer when asked the settings it runs with"
      )
    }))
})

/** What an Engine of the release `release`, if it names one, says of itself, with `startedByClient` and `settings`. */
const ofRelease = (
  release: string | undefined,
  startedByClient: boolean | undefined,
  settings: EngineSettings | undefined
): EngineAsked.Asked => {
  const read = said(settings)
  return read._tag !== "Read" ? read : {
    _tag: "Read",
    description: {
      ...read.description,
      ...(release === undefined ? {} : { version: release }),
      ...(startedByClient === undefined ? {} : { startedByClient })
    }
  }
}

/** What a client-started Engine of 0.4.0 with `settings` says of itself, logging at `logLevel`. */
const logging = (logLevel: string, settings: EngineSettings): EngineAsked.Asked => {
  const read = ofRelease("0.4.0", true, settings)
  return read._tag === "Read" ? { _tag: "Read", description: { ...read.description, logLevel } } : read
}

/** A release's version, its numbers joined by dots, and `suffix` after them. */
const releaseOf = (release: ReadonlyArray<number>, suffix: string) => `${release.join(".")}${suffix}`

describe("RunningEngine.isLaterRelease", () => {
  const Part = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))
  const Release = Schema.Tuple([Part, Part, Part])

  it.prop(
    "orders two releases by major, minor and patch, in that order, whatever follows them",
    [Release, Release, Schema.Literals(["", "-rc.1", "-older"])],
    ([theirs, ours, suffix]) => {
      const differs = theirs.findIndex((number, index) => number !== ours[index])
      const later = differs !== -1 && (theirs[differs] ?? 0) > (ours[differs] ?? 0)
      assert.strictEqual(RunningEngine.isLaterRelease(releaseOf(theirs, suffix), releaseOf(ours, "")), later)
      // Never both ways: one release is later than another, or neither is, when they are the same.
      assert.isFalse(
        RunningEngine.isLaterRelease(releaseOf(theirs, ""), releaseOf(ours, suffix))
          && RunningEngine.isLaterRelease(releaseOf(ours, ""), releaseOf(theirs, suffix))
      )
    }
  )

  it("takes no version that does not start as a release's for later, nor any version as later than one", () => {
    assert.isTrue(RunningEngine.isLaterRelease("0.10.0", "0.9.9"))
    assert.isFalse(RunningEngine.isLaterRelease("unknown", "0.4.1"))
    assert.isFalse(RunningEngine.isLaterRelease("0.5.0", "unknown"))
    assert.isFalse(RunningEngine.isLaterRelease("v1", "0.4.1"))
  })
})

describe("RunningEngine.releaseVerdict", () => {
  const ours = settingsOf({ maxAge: 5, proxy: digest("A"), newer: true })
  const command = Option.some(ours)

  it("uses an Engine of the command's release, whoever started it and whatever its settings", () => {
    for (const startedByClient of [true, false, undefined]) {
      const asked = ofRelease("0.4.1", startedByClient, settingsOf({ maxAge: 6 }))
      assert.deepStrictEqual(RunningEngine.releaseVerdict(asked, "0.4.1", command), { _tag: "Use" })
    }
  })

  it("leaves an Engine older than its database to the check after, and ends with one that did not answer", () => {
    const error = new EngineOutdated({ message: "stop this older xrio", databaseVersion: 19, knownVersion: 18 })
    assert.deepStrictEqual(RunningEngine.releaseVerdict({ _tag: "Outdated", error }, "0.4.1", command), { _tag: "Use" })
    assert.deepStrictEqual(RunningEngine.releaseVerdict({ _tag: "NoAnswer" }, "0.4.1", command), {
      _tag: "Unanswered"
    })
  })

  it("starts again an Engine of another release a client started, whose settings are the command's where both have them", () => {
    // `older` is one the older release had and the newer has not; `newer` the reverse.
    const asked = ofRelease("0.4.0", true, settingsOf({ maxAge: 5, proxy: digest("A"), older: 3 }))
    assert.deepStrictEqual(RunningEngine.releaseVerdict(asked, "0.4.1", command), {
      _tag: "Restart",
      theirs: "0.4.0",
      logLevel: undefined
    })
  })

  it("never stops an Engine of a later release, whoever started it, as one a command left running since an upgrade meets", () => {
    for (const [theirs, startedByClient] of [["0.5.0", true], ["0.4.2", true], ["1.0.0", false]] as const) {
      assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease(theirs, startedByClient, ours), "0.4.1", command), {
        _tag: "Refuse",
        theirs,
        why: "it is of a later release than this command",
        newer: true
      })
    }
  })

  it("gives the level its log is written at with the restart, and refuses one at a level this xrio does not know", () => {
    assert.deepStrictEqual(RunningEngine.releaseVerdict(logging("debug", ours), "0.4.1", command), {
      _tag: "Restart",
      theirs: "0.4.0",
      logLevel: "Debug"
    })
    assert.deepStrictEqual(RunningEngine.releaseVerdict(logging("verbose", ours), "0.4.1", command), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "it logs at verbose, a level this xrio does not know"
    })
  })

  it("refuses an Engine of another release xrio serve started, naming its release", () => {
    assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease("0.4.0", false, ours), "0.4.1", command), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "xrio serve started it, not a client"
    })
  })

  it("refuses one that names no release or does not say who started it, as one older than both fields", () => {
    assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease(undefined, undefined, ours), "0.4.1", command), {
      _tag: "Refuse",
      why: "it does not say whether a client started it"
    })
    assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease("0.4.0", undefined, ours), "0.4.1", command), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "it does not say whether a client started it"
    })
    assert.deepStrictEqual(RunningEngine.releaseVerdict({ _tag: "Unreadable" }, "0.4.1", command), {
      _tag: "Refuse",
      why: "its answer, when asked what it is, is not one this xrio reads"
    })
  })

  it("refuses one a client started whose settings differ, naming each, or that gives none, so that none is lost", () => {
    const differing = ofRelease("0.4.0", true, settingsOf({ maxAge: 6, proxy: digest("B"), older: 3 }))
    assert.deepStrictEqual(RunningEngine.releaseVerdict(differing, "0.4.1", command), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "it runs with other settings than this command's: maxAge, proxy"
    })
    assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease("0.4.0", true, undefined), "0.4.1", command), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "it does not say the settings it runs with, which its successor would need"
    })
    assert.deepStrictEqual(RunningEngine.releaseVerdict(ofRelease("0.4.0", true, ours), "0.4.1", Option.none()), {
      _tag: "Refuse",
      theirs: "0.4.0",
      why: "this command's settings could not be made to compare with its"
    })
  })
})

describe("RunningEngine.portInPlaceOf", () => {
  const url = "http://127.0.0.1:43017"

  it("gives the one started in its place the running one's port where the command gives none, or 0, which asks for any", () => {
    for (const given of [undefined, "", "0"]) {
      assert.deepStrictEqual(RunningEngine.portInPlaceOf(url, given), {
        _tag: "Variables",
        variables: { XRIO_PORT: "43017" }
      })
    }
    // HTTP's own port, which a URL parser leaves out of the URL.
    assert.deepStrictEqual(RunningEngine.portInPlaceOf("http://127.0.0.1:80", undefined), {
      _tag: "Variables",
      variables: { XRIO_PORT: "80" }
    })
  })

  it("gives it nothing of its own where the command gives the same port, which it then has", () => {
    for (const given of ["43017", "043017"]) {
      assert.deepStrictEqual(RunningEngine.portInPlaceOf(url, given), { _tag: "Variables", variables: {} })
    }
  })

  it("starts none in its place where the command gives another port, saying both", () => {
    assert.deepStrictEqual(RunningEngine.portInPlaceOf(url, "8080"), {
      _tag: "Differs",
      why: "it listens on port 43017, and this command gives XRIO_PORT 8080"
    })
  })
})

/** A stand-in Engine that says it runs `release`, and whether a client started it, with the settings `ours`. */
const engineOf = (release: string, startedByClient: boolean, ours: EngineSettings) =>
  standIn((_request, response) => {
    const asked = ofRelease(release, startedByClient, ours)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(
      JSON.stringify({ data: asked._tag === "Read" ? asked.description : {}, meta: { requestId: "r1" } })
    )
  })
/** The settings of each stand-in Engine and of the command that finds it. */
const sharedSettings = settingsOf({ maxAge: 5 })
/** The Engine at `url`, as the finder gives one it found. */
const foundAt = (url: string) => ({ url, pid: 4242, key: Redacted.make(key), instance: "" })

describe("RunningEngine.findOfThisRelease", () => {
  it.live("gives an Engine of this release back as found, with what it said, having asked it that alone", () =>
    Effect.gen(function*() {
      const engine = yield* engineOf(version, true, sharedSettings)
      const lines: Array<string> = []
      const current = yield* RunningEngine.findOfThisRelease({
        find: () => Effect.succeed(foundAt(engine.url)),
        stateDirectory: "/a/state",
        port: undefined,
        settings: () => Option.some(sharedSettings),
        say: (line) => Effect.sync(() => lines.push(line))
      })
      assert.strictEqual(current.found.url, engine.url)
      assert.strictEqual(current.asked._tag, "Read")
      assert.deepStrictEqual(engine.taken.map(({ method, path }) => `${method} ${path}`), ["GET /v1/engine"])
      assert.deepStrictEqual(lines, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("ends as not reached with an Engine that does not answer when asked what it is, using none", () =>
    Effect.gen(function*() {
      const silent = yield* standIn((request) => {
        request.socket.destroy()
      })
      const ended = yield* Effect.flip(
        RunningEngine.findOfThisRelease({
          find: () => Effect.succeed(foundAt(silent.url)),
          stateDirectory: "/a/state",
          port: undefined,
          settings: () => Option.some(sharedSettings),
          say: () => Effect.void
        })
      )
      assert.instanceOf(ended, EngineNotReached)
      assert.include(
        ended instanceof EngineNotReached ? ended.reason : "",
        "did not answer when asked which release of xrio it runs"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses an Engine of another release xrio serve started, naming both releases, and asks it to stop nothing", () =>
    Effect.gen(function*() {
      const engine = yield* engineOf("0.0.1-older", false, sharedSettings)
      const refused = yield* Effect.flip(
        RunningEngine.findOfThisRelease({
          find: () => Effect.succeed(foundAt(engine.url)),
          stateDirectory: "/a/state",
          port: undefined,
          settings: () => Option.some(sharedSettings),
          say: () => Effect.void
        })
      )
      assert.deepStrictEqual(
        refused,
        new EngineOfAnotherRelease({
          stateDirectory: "/a/state",
          theirs: "0.0.1-older",
          ours: version,
          why: "xrio serve started it, not a client"
        })
      )
      assert.deepStrictEqual(engine.taken.map(({ method, path }) => `${method} ${path}`), ["GET /v1/engine"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("RunningEngine.notFoundReason", () => {
  const line = "No Engine could be found or started on /a/state: not found running within 60s"

  it("names the Engine the finder started while it still runs, with what xrio stop can do once it answers", () => {
    assert.strictEqual(
      RunningEngine.notFoundReason(line, 4242, false),
      `${line}. The Engine it started, process 4242, still runs: once it answers, xrio stop with this command's settings stops it`
    )
  })

  it("names none once it has ended, as one the finder saw exit, and none where nothing was started", () => {
    assert.strictEqual(RunningEngine.notFoundReason(line, 4242, true), line)
    assert.strictEqual(RunningEngine.notFoundReason(line, undefined, true), line)
  })
})

/** A connection that ends with `error`, counting each time it is asked. */
const refusing = (error: EngineOfAnotherRelease | SettingsDiffer | SettingsRefused) => {
  const asked = { count: 0 }
  const connection = EngineConnection.of({
    connect: () =>
      Effect.suspend(() => {
        asked.count += 1
        return Effect.fail(error)
      })
  })
  return { asked, connection }
}

describe("a command whose Engine runs with other settings", () => {
  it.effect("ends with the code of an invalid request, naming each setting, and fetch's says to use --in-process", () =>
    Effect.gen(function*() {
      const { connection } = refusing(new SettingsDiffer({ settings: ["maxAge", "proxy"] }))
      const fetched = yield* xrio(["fetch", "https://example.com/"], { connection })
      assert.strictEqual(fetched.code, exitCodes.invalid_request)
      assert.include(fetched.stderr, "other settings than this command's: maxAge, proxy")
      assert.include(
        fetched.stderr,
        "Run xrio stop with this command's settings, its --state-directory and --config among them, and try again, or use --in-process"
      )
      const shown = yield* xrio(["job", "show", "a-batch"], { connection })
      assert.strictEqual(shown.code, exitCodes.invalid_request)
      assert.include(
        shown.stderr,
        "other settings than this command's: maxAge, proxy. Run xrio stop with this command's settings"
      )
      assert.notInclude(shown.stderr, "--in-process")
    }))

  it.effect("writes the refusal as JSON with --json, and refuses a setting no Engine can run with the same way", () =>
    Effect.gen(function*() {
      const differ = refusing(new SettingsDiffer({ settings: [] }))
      const json = yield* xrio(["job", "show", "a-batch", "--json"], { connection: differ.connection })
      assert.strictEqual(json.code, exitCodes.invalid_request)
      assert.include(json.stdout, "\"type\":\"invalid_request\"")
      assert.include(json.stdout, "does not say the settings it runs with in a form this xrio reads")
      const refused = refusing(new SettingsRefused({ reason: "The browser cannot be run" }))
      const fetched = yield* xrio(["fetch", "https://example.com/"], { connection: refused.connection })
      assert.strictEqual(fetched.code, exitCodes.invalid_request)
      assert.include(fetched.stderr, "The browser cannot be run")
    }))

  it.effect("ends with engineUnavailable for an Engine of another release, naming both and xrio stop, and as JSON with --json", () =>
    Effect.gen(function*() {
      const { connection } = refusing(
        new EngineOfAnotherRelease({
          stateDirectory: "/a/state",
          theirs: "0.4.0",
          ours: "0.4.1",
          why: "xrio serve started it, not a client"
        })
      )
      const line = "The Engine on /a/state runs xrio 0.4.0, and this command is xrio 0.4.1; it was not stopped for one "
        + "of this release to start, since xrio serve started it, not a client. Run xrio stop with this command's "
        + "settings, its --state-directory and --config among them, and try again, which starts an Engine of this "
        + "release"
      for (const command of [["fetch", "https://example.com/"], ["job", "show", "a-batch"]]) {
        const ran = yield* xrio(command, { connection })
        assert.strictEqual(ran.code, engineUnavailable, command[0])
        assert.include(ran.stderr, line, command[0])
      }
      for (const command of [["fetch", "https://example.com/"], ["job", "show", "a-batch"]]) {
        const json = yield* xrio([...command, "--json"], { connection })
        assert.strictEqual(json.code, engineUnavailable, command[0])
        assert.include(json.stdout, "runs xrio 0.4.0, and this command is xrio 0.4.1", command[0])
      }
    }))

  it.effect("runs fetch with --in-process without asking for the running Engine", () =>
    Effect.gen(function*() {
      const { asked, connection } = refusing(new SettingsDiffer({ settings: ["maxAge"] }))
      // A browser that is not there, so that the command's own Engine is refused before it starts anything.
      const fetched = yield* xrio([
        "fetch",
        "--in-process",
        "--browser",
        "/nonexistent/browser",
        "https://example.com/"
      ], {
        connection
      })
      assert.strictEqual(asked.count, 0)
      assert.notInclude(fetched.stderr, "other settings")
      assert.notStrictEqual(fetched.code, 0)
    }))

  it.effect("refuses a command with no browser named and none installed before any Engine is started, as xrio serve would", () =>
    Effect.gen(function*() {
      // The harness's own browser folder is empty, and no browser is named: so no Engine can run.
      for (
        const command of [["fetch", "https://example.com/"], ["batch", "https://example.com/"], [
          "job",
          "show",
          "a-batch"
        ]]
      ) {
        const ran = yield* xrio(command, {
          connection: RunningEngine.connection,
          env: { XRIO_BROWSER_PATH: undefined }
        })
        assert.strictEqual(ran.code, exitCodes.invalid_request, `${command[0]}: ${ran.stderr}`)
        assert.include(ran.stderr, nameTheBrowser, command[0])
        assert.notInclude(ran.stderr, "still runs", command[0])
      }
    }))

  it.effect("names the Engine by its origin alone where it did not answer, or gave an answer it never gives, so that nothing pasted into a job's id is written", () =>
    Effect.gen(function*() {
      const id = "https://reader:pasted-password-3318@example.test/?token=pasted-token-5520"
      // An Engine at a port nothing listens at; and one that answers every request with a body that is not JSON.
      const notJson = yield* standIn((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end("not JSON")
      })
      // And one whose follow gives an event whose id echoes the request's path, which the client's reason quotes.
      const echoing = yield* standIn((request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(`id: ${request.url ?? ""}\nevent: pageEnded\ndata: {}\n\n`)
      })
      const engines = [
        [`http://127.0.0.1:${unusedPort}`, ["job", "show"], engineUnavailable, "did not answer"],
        [notJson.url, ["job", "show"], exitCodes.internal, "is not one the Engine gives"],
        [echoing.url, ["job", "events"], exitCodes.internal, "is not one the Engine gives"]
      ] as const
      for (const [url, command, code, line] of engines) {
        for (const json of [[], ["--json"]]) {
          const ran = yield* xrio([...command, id, ...json], { engine: { url, key } })
          const written = `${ran.stdout}${ran.stderr}`
          assert.strictEqual(ran.code, code, ran.stderr)
          assert.include(written, url, line)
          assert.include(written, line)
          for (const secret of ["pasted-password-3318", "pasted-token-5520", "reader"]) {
            assert.notInclude(written, secret, `${line} ${json.join("")}`)
          }
        }
      }
    }))
})
