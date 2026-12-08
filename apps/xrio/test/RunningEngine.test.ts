// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { unusedPort } from "@xrio-dev/engine/test/Servers"
import { Effect } from "effect"
import { EngineOutdated, type EngineSettings } from "xrio-contract"
import type * as EngineAsked from "../src/EngineAsked.ts"
import { EngineConnection, EngineNotReached, SettingsDiffer, SettingsRefused } from "../src/EngineConnection.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import * as RunningEngine from "../src/RunningEngine.ts"
import { nameTheBrowser } from "../src/Settings.ts"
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
const refusing = (error: SettingsDiffer | SettingsRefused) => {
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
        assert.include(ran.stderr, nameTheBrowser(), command[0])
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
