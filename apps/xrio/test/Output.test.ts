// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  ActionFailed,
  FetchData,
  FetchResponse,
  FetchUrlsResponse,
  HttpUrl,
  InvalidRequest,
  SucceededPage,
  Timeout,
  toErrorBody
} from "@xrio/contract"
import { Array as Arr, Effect, Exit, Logger, PlatformError, Schema, Sink, Stdio } from "effect"
import {
  failToStart,
  failWith,
  jsonLogger,
  jsonText,
  printableLine,
  sayNoScreenshot,
  screenshotNotWritten,
  writeFetched,
  writePages,
  writeScreenshotOf
} from "../src/Output.ts"

/** How a Fetch of one page ran, as its result's `meta` says, under the request `requestId`. */
const metaOf = (requestId: string) => ({
  requestId,
  status: 200,
  verdict: "ok",
  mode: "http",
  session: { id: "s1", os: "linux", exitCountry: "US" },
  cached: false,
  attempts: 1,
  timingsMs: { total: 10 },
  cost: { bytes: 100, browserMs: 0, llmTokens: 0, price: 0 }
})

/** A page that succeeded, whose rawHtml holds `characters` of U+0081, which `jsonText` writes as six each. */
const succeeded = (index: number, characters: number) =>
  Schema.decodeUnknownSync(SucceededPage)({
    url: `https://a.test/${index}`,
    status: "succeeded",
    data: { url: `https://a.test/${index}`, rawHtml: "\u0081".repeat(characters) },
    meta: metaOf(`request of ${index}`)
  })

describe("writePages", () => {
  it.effect("writes the pages' JSON a page at a time, the same text as the whole escaped at once, and a line break", () =>
    Effect.gen(function*() {
      const chunks: Array<string> = []
      const collect = () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
        )
      const failed = toErrorBody(new Timeout({ message: "late", timeoutMs: 1_000 }), "request of a")
      const response: FetchUrlsResponse = {
        data: {
          pages: [
            succeeded(0, 3),
            { url: Schema.decodeSync(HttpUrl)("https://a.test/failed"), status: "failed", ...failed },
            succeeded(2, 5)
          ]
        },
        meta: { requestId: "request of all" }
      }
      const written = yield* Effect.exit(
        writePages(response).pipe(Effect.provide(Stdio.layerTest({ stdout: collect, stderr: collect })))
      )
      // It ends with the failed page's code, once the JSON is written.
      assert.isTrue(Exit.isFailure(written))
      // Its start, each page, its end and the line break: no part holds more than one page.
      assert.strictEqual(chunks.length, 6)
      assert.strictEqual(chunks.at(-1), "\n")
      const whole = jsonText(JSON.stringify(Schema.encodeSync(FetchUrlsResponse)(response)))
      assert.strictEqual(chunks.join(""), `${whole}\n`)
    }))

  it.effect("writes pages whose JSON together is longer than a writer takes in one part, each part within it", () =>
    Effect.gen(function*() {
      // A writer that refuses a part longer than a bound, as a string past the longest one can hold would fail.
      const bound = 70_000
      let parts = 0
      const bounded = () =>
        Sink.forEach((chunk: string | Uint8Array) => {
          parts += 1
          return chunk.length > bound
            ? Effect.fail(PlatformError.systemError({ _tag: "WriteZero", module: "Stdio", method: "stdout" }))
            : Effect.void
        })
      // Ten pages, each about 60,000 characters as written, 600,000 together: past the bound, but no page is.
      const pages = Arr.makeBy(10, (index) => succeeded(index, 10_000))
      const written = yield* Effect.exit(
        writePages({ data: { pages }, meta: { requestId: "request of all" } }).pipe(
          Effect.provide(Stdio.layerTest({ stdout: bounded, stderr: bounded }))
        )
      )
      assert.isTrue(Exit.isSuccess(written))
      assert.strictEqual(parts, 13)
    }))

  it.effect("writes a page's error with its format characters escaped, as JSON that reads back the same", () =>
    Effect.gen(function*() {
      const failed = toErrorBody(new Timeout({ message: "late at /a\u202E", timeoutMs: 1_000 }), "request of a")
      const out = yield* written(
        writePages({
          data: { pages: [{ url: Schema.decodeSync(HttpUrl)("https://a.test/"), status: "failed", ...failed }] },
          meta: { requestId: "request of all" }
        })
      )
      assert.notInclude(out.stdout, "\u202E")
      assert.strictEqual(JSON.parse(out.stdout).data.pages[0].error.message, "late at /a\u202E")
    }))
})

/** What `effect` writes to standard output and standard error, which may end it. */
const written = <A, E>(effect: Effect.Effect<A, E, Stdio.Stdio>) =>
  Effect.gen(function*() {
    const out = { stdout: "", stderr: "" }
    const collect = (to: "stdout" | "stderr") => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          out[to] += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        })
      )
    yield* Effect.exit(
      effect.pipe(Effect.provide(Stdio.layerTest({ stdout: collect("stdout"), stderr: collect("stderr") })))
    )
    return out
  })

describe("an error xrio writes", () => {
  it.effect("keeps a refused request's field on a line of its own, and puts any other message on one line", () =>
    Effect.gen(function*() {
      const refused = new InvalidRequest({
        message: "Expected a two-letter country code in upper case, such as US\n  at [\"country\"]"
      })
      const text = yield* written(failWith(refused, "r", false, undefined, true))
      assert.deepStrictEqual(text.stderr.split("\n"), [
        "xrio: invalid_request: Expected a two-letter country code in upper case, such as US",
        "  at [\"country\"]",
        ""
      ])
      // Each of several problems, with its field.
      const several = new InvalidRequest({ message: "Expected a\n  at [\"a\"][0]\nExpected b\n  at [\"b\"]" })
      assert.deepStrictEqual((yield* written(failWith(several, "r", false, undefined, true))).stderr.split("\n"), [
        "xrio: invalid_request: Expected a",
        "  at [\"a\"][0]",
        "Expected b",
        "  at [\"b\"]",
        ""
      ])
      // A message that is not the request's own, whose values could forge such a line, stays on one line.
      const forged = new InvalidRequest({ message: "--action x\n  at [\"y\"]\nxrio: listening is not JSON" })
      assert.strictEqual((yield* written(failWith(forged, "r", false))).stderr.split("\n").length, 2)
    }))

  it.effect("shows a character and the text of its escape apart in a message the Engine builds, as a selector", () =>
    Effect.gen(function*() {
      const character = yield* written(
        failWith(new InvalidRequest({ message: "not a selector: div[\u200B" }), "r", false)
      )
      const text = yield* written(failWith(new InvalidRequest({ message: "not a selector: div[\\u200b" }), "r", false))
      assert.include(character.stderr, "div[\\u200b")
      assert.include(text.stderr, "div[\\\\u200b")
      // With --json, the message is as the Engine gave it, which reads back whole.
      const json = yield* written(failWith(new InvalidRequest({ message: "not a selector: div[\\u200b" }), "r", true))
      assert.strictEqual(JSON.parse(json.stdout).error.message, "not a selector: div[\\u200b")
    }))

  // A right-to-left override, which can show a path's end at its start, and a zero-width space.
  const hidden = "\u202E\u200B"

  it.effect("shows a format character in a script's error, its message and a start's refusal as an escape", () =>
    Effect.gen(function*() {
      const error = new ActionFailed({ message: `at /a${hidden}`, index: 0, scriptError: `threw ${hidden}\nat line 1` })
      const text = yield* written(failWith(error, "request", false))
      assert.include(text.stderr, "at /a\\u202e\\u200b")
      // The script's error keeps its line breaks, as its stack has them.
      assert.include(text.stderr, "threw \\u202e\\u200b\nat line 1")
      const started = yield* written(
        failToStart(`The Engine's state cannot be kept at /a${hidden}`, "request", false, 6)
      )
      assert.include(started.stderr, "/a\\u202e\\u200b")
      // With --json too, as JSON that reads back as the error.
      const json = yield* written(failWith(error, "request", true))
      assert.strictEqual(JSON.parse(json.stdout).error.message, `at /a${hidden}`)
      assert.notInclude(text.stderr + started.stderr + json.stdout, "\u202E")
    }))

  it.effect("keeps another program's lines after its own, as the browser wrote them, their format characters escaped", () =>
    Effect.gen(function*() {
      const started = yield* written(
        failToStart("The browser did not start", "r", false, 6, [`its line ${hidden}`, "\tits next"])
      )
      assert.strictEqual(started.stderr, "xrio: The browser did not start\nits line \\u202e\\u200b\n\tits next\n")
      // The text of an escape in another program's line shows apart from the character, its backslash doubled.
      const text = yield* written(failToStart("The browser did not start", "r", false, 6, ["its line \\u200b"]))
      assert.include(text.stderr, "its line \\\\u200b")
      // A line break in xrio's own message is no other program's line, and stays on its line.
      const forged = yield* written(
        failToStart("--host 0.0.0.0\nxrio: listening on http://127.0.0.1:4000/", "r", false, 2)
      )
      assert.strictEqual(forged.stderr.split("\n").length, 2)
      // With --json, the other program's lines follow the message.
      const json = yield* written(failToStart("The browser did not start", "r", true, 6, ["its line"]))
      assert.strictEqual(JSON.parse(json.stdout).error.message, "The browser did not start\nits line")
    }))

  it.effect("names a Screenshot's path so that a character and the text of its escape show apart as written", () =>
    Effect.gen(function*() {
      const character = printableLine(screenshotNotWritten("/a\u200B.png", { message: "denied" }))
      const text = printableLine(screenshotNotWritten("/a\\u200b.png", { message: "denied" }))
      assert.strictEqual(character, "Cannot write the Screenshot to /a\\u200b.png: denied")
      assert.strictEqual(text, "Cannot write the Screenshot to /a\\\\u200b.png: denied")
      const said = yield* written(sayNoScreenshot("/a\\u200b.png", "the response showed no page"))
      assert.include(said.stderr, "no Screenshot written to /a\\\\u200b.png")
    }))
})

describe("jsonText", () => {
  it("escapes what JSON leaves raw, so that a log line shows no format character and reads back the same", () => {
    const line = JSON.stringify({ message: "could not remove /state/\u202Ecache", at: "\u2028\u0085" })
    const escapedLine = jsonText(line)
    assert.notInclude(escapedLine, "\u202E")
    assert.strictEqual(escapedLine, "{\"message\":\"could not remove /state/\\u202ecache\",\"at\":\"\\u2028\\u0085\"}")
    assert.deepStrictEqual(JSON.parse(escapedLine), JSON.parse(line))
  })
})

describe("jsonLogger", () => {
  it.effect("writes a log line as JSON with a format character escaped, which reads back as the annotation", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      yield* Effect.logWarning("could not remove some of the files").pipe(
        Effect.annotateLogs("directory", "/state/\u202Ecache"),
        Effect.provide(Logger.layer([jsonLogger((line) => lines.push(line))]))
      )
      assert.strictEqual(lines.length, 1)
      const line = lines[0] ?? ""
      assert.include(line, "/state/\\u202ecache")
      assert.notInclude(line, "\u202E")
      assert.strictEqual(JSON.parse(line).annotations.directory, "/state/\u202Ecache")
    }))
})

describe("writeFetched", () => {
  it.effect("writes one page with --json, and its metadata Format, with a format character escaped, reading back", () =>
    Effect.gen(function*() {
      const title = "a title \u202E reversed"
      const response = Schema.decodeUnknownSync(FetchResponse)({
        data: { url: "https://a.test/", metadata: { title } },
        meta: metaOf("request of one")
      })
      for (const [format, json] of [["markdown", true], ["metadata", false]] as const) {
        const out = yield* written(writeFetched(response, format, json))
        assert.notInclude(out.stdout, "\u202E", format)
        const read = JSON.parse(out.stdout)
        assert.strictEqual(json ? read.data.metadata.title : read.title, title, format)
      }
    }))
})

describe("writeScreenshotOf", () => {
  it.effect("fails, for a path that names a URL, without the URL's query or user info in its error", () =>
    Effect.gen(function*() {
      const path = "/nonexistent/https://reader:PASSWORD7740@shop.example/shot.png?token=QUERY8812"
      const data = Schema.decodeUnknownSync(FetchData)({
        url: "https://x.test/",
        screenshot: { data: Buffer.from("png").toString("base64"), mediaType: "image/png", width: 1, height: 1 }
      })
      const error = yield* Effect.flip(writeScreenshotOf(path, data, "none"))
      for (const text of [error.message, String(error.cause)]) {
        assert.notInclude(text, "QUERY8812")
        assert.notInclude(text, "PASSWORD7740")
      }
    }).pipe(Effect.provide(NodeServices.layer)))
})
