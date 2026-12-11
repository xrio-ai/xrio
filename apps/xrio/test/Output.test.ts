// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Exit, Logger, PlatformError, Schema, Sink, Stdio } from "effect"
import {
  ActionFailed,
  Blocked,
  FetchData,
  FetchResponse,
  FetchUrlsResponse,
  HttpUrl,
  InvalidRequest,
  SucceededPage,
  Timeout,
  toErrorBody
} from "xrio-contract"
import { ReadJobPartResponse } from "xrio-sdk/effect"
import {
  ArgumentsCut,
  argumentsCut,
  cleanedJsonLine,
  failToStart,
  failWith,
  heldPath,
  jsonLogger,
  jsonText,
  type OwnLine,
  ownLineText,
  printableLine,
  saidOf,
  sayNoScreenshot,
  screenshotNotWritten,
  valueCut,
  warn,
  writeFetched,
  writeJobPart,
  writeOutput,
  writeOwnOutput,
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
  cost: { bytes: 100, browserMs: 0, price: 0 }
})

/** A page that succeeded, whose rawHtml holds `characters` of U+0081, which `jsonText` writes as six each. */
const succeeded = (index: number, characters: number) =>
  Schema.decodeUnknownSync(SucceededPage)({
    url: `https://a.test/${index}`,
    status: "succeeded",
    data: { url: `https://a.test/${index}`, rawHtml: "\u0081".repeat(characters) },
    meta: metaOf(`request of ${index}`)
  })

const cut = " [cut: what may hold a URL's secrets left out]"

// The parts of a URL, of characters a URL holds unescaped.
const Label = Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,12}$/))
const Secret = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{8,24}$/))
const named = "https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
const secrets = ["PASSWORDSECRET2207", "QUERYSECRET4821", "reader"]

describe("cleanedJsonLine", () => {
  it("writes a log line's strings without a URL's query or user info, and keeps the JSON whole", () => {
    const line = JSON.stringify({
      message: `Opened ${named}`,
      annotations: { page: "https://shop.example/p?token=QUERYSECRET4821#part" },
      level: "WARN"
    })
    const cleaned = cleanedJsonLine(line)
    const read = JSON.parse(cleaned)
    assert.strictEqual(read.message, `Opened https://shop.example/p${cut}`)
    assert.strictEqual(read.annotations.page, `https://shop.example/p${cut}`)
    assert.strictEqual(read.level, "WARN")
    for (const secret of secrets) assert.notInclude(cleaned, secret)
    // A line that is not JSON is cleaned as a text.
    assert.strictEqual(
      cleanedJsonLine("At https://shop.example/p?token=QUERYSECRET4821"),
      `At https://shop.example/p${cut}`
    )
    // A line with nothing to cut is left as it is, with no mark, and a JSON line is not written again.
    assert.strictEqual(
      cleanedJsonLine("No config file at /home/u/C#/xrio.yaml"),
      "No config file at /home/u/C#/xrio.yaml"
    )
    assert.strictEqual(cleanedJsonLine("{ \"message\": \"ready\" }"), "{ \"message\": \"ready\" }")
  })

  it("cleans a key that names a URL, as a value is cleaned", () => {
    const cleaned = cleanedJsonLine(JSON.stringify({ annotations: { [named]: "seen" } }))
    assert.deepStrictEqual(JSON.parse(cleaned), { annotations: { [`https://shop.example/p${cut}`]: "seen" } })
    for (const secret of secrets) assert.notInclude(cleaned, secret)
  })

  it("marks each line that was cut, not the text's end, so a reader can tell which line lost what", () => {
    assert.strictEqual(
      cleanedJsonLine("Could not start https://shop.example/p?token=QUERYSECRET4821\nThe browser said: no display"),
      `Could not start https://shop.example/p${cut}\nThe browser said: no display`
    )
  })
})

describe("valueCut", () => {
  it("cuts a URL as a URL parser reads it, with a tab or a line break anywhere in it, and a control character before it", () => {
    for (
      const value of [
        "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        "https\t://reader@shop.example/p?token=QUERYSECRET4821#FRAGMENTSECRET6630",
        "\u001bhttps:\t//reader:PASSWORDSECRET2207@shop.example/p?token=\nQUERYSECRET4821#FRAGMENTSECRET6630",
        // A slash too many, which a URL parser reads past to the user info.
        "https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        // A raw space in the password, which only the parser reads past.
        "https://reader:PASSWORDSECRET2207 x@shop.example/p?token=QUERYSECRET4821",
        // Two URLs, which the parser reads as one, the second's colon as an empty port's.
        "https://first.example,https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        // And a path that holds a URL, which no parser reads as one, with each spelling of its slashes a parser
        // takes for a scheme that has an authority.
        "/home/u/https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        "/home/u/https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        "/home/u/https:\\\\reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821",
        "/home/u/https:reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      ]
    ) {
      const written = valueCut(value)
      assert.include(written, "shop.example/p")
      for (const secret of [...secrets, "FRAGMENTSECRET6630"]) {
        assert.notInclude(written, secret, JSON.stringify(value))
      }
    }
  })

  it.prop(
    "cuts a URL in each spelling a URL parser takes, alone or in a path, a scheme's case, its slashes and a tab included",
    [
      Schema.Literals(["http", "https", "HTTPS", "Https", "ws", "wss", "ftp"]),
      Schema.Literals(["//", "///", "/", "\\\\", "/\\", ""]),
      Secret,
      Secret,
      Label,
      Secret,
      Secret,
      Schema.Literals(["", "/home/u/", "./", "https://archive.example/web/"]),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 80 }))
    ],
    ([scheme, slashes, user, password, host, query, fragment, before, tabAt]) => {
      const url = `${before}${scheme}:${slashes}${user}:${password}@${host}.example/p?token=${query}#${fragment}`
      const spelled = `${url.slice(0, tabAt)}\t${url.slice(tabAt)}`
      const written = valueCut(spelled).replaceAll("\t", "")
      for (const secret of [user, password, query, fragment]) assert.notInclude(written, secret, spelled)
    }
  )

  it("cuts a URL in another URL's path, in a raw form or with no slashes, and one after a host and a space", () => {
    for (
      const value of [
        "https://archive.example/web/https:\t//reader:PASSWORDSECRET2207@shop.example/p",
        "https://archive.example/web/https:reader:PASSWORDSECRET2207@shop.example/p",
        "/nonexistent/https://outer.example https:///reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      ]
    ) {
      const written = valueCut(value)
      assert.include(written, "shop.example/p", value)
      for (const secret of secrets) assert.notInclude(written, secret, value)
    }
  })

  it("reads a user name that is a scheme's name as a URL parser reads it", () => {
    assert.strictEqual(
      valueCut("/home/u/https://ftp:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"),
      `/home/u/https://shop.example/p${cut}`
    )
  })

  it("leaves whole a value with nothing to cut, a URL with an `@` in its path among them", () => {
    for (const value of ["https://video.example/@channel", "/home/u/C#/xrio.yaml", "Ready?"]) {
      assert.strictEqual(valueCut(value), value)
    }
  })
})

describe("argumentsCut", () => {
  it("reads a long line once for each value it cuts, however often the value comes", () => {
    const value = "https://reader:PASSWORDSECRET2207@shop.example/p"
    const line = Array.from({ length: 100_000 }, () => value).join(" and ")
    const started = performance.now()
    const text = argumentsCut([value])(line)
    // With a look for the line's end after each of them, this took 3.1 seconds on the development machine.
    assert.isBelow(performance.now() - started, 1_000)
    assert.notInclude(text, "PASSWORDSECRET2207")
  })

  it("cuts a value of any length, found as text, where a pattern of its length would pass a regular expression's", () => {
    const long = `https://example.com/${"p".repeat(2_000_000)}?token=QUERYSECRET4821`
    const text = argumentsCut([long])(`No Batch has the id ${long}`)
    assert.include(text, "No Batch has the id https://example.com/")
    assert.notInclude(text, "QUERYSECRET4821")
  })

  it("cuts a value given after `=` to a short flag, and writes a `$&` in it as it is", () => {
    const raw = "https:\t//reader:PASSWORDSECRET2207@shop.example/p$&?token=QUERYSECRET4821"
    const text = argumentsCut(["fetch", `-f=${raw}`])(`Invalid value for flag --format: "${raw}". Expected one of`)
    assert.include(text, "Invalid value for flag --format")
    assert.include(text, "shop.example/p$&")
    for (const secret of secrets) assert.notInclude(text, secret)
  })

  it("cuts a longer argument before a shorter one it holds, which cut first would leave the longer one unfound", () => {
    // The shorter holds no `?` or `#`, so cut first it would leave the rest of the longer as it stands, whose tab
    // after the inner scheme hides that URL's user info from the step.
    const shorter = "https://u@archive.example"
    const longer = `${shorter}/web/https:\t//reader:PASSWORDSECRET2207@shop.example/p`
    const text = argumentsCut([shorter, longer])(`Refused ${longer}`)
    assert.include(text, "https://shop.example/p")
    assert.notInclude(text, "PASSWORDSECRET2207")
  })

  it("leaves a URL with an `@` in its path whole wherever a message names it", () => {
    const page = "https://shop.example/@team/p"
    assert.strictEqual(argumentsCut(["fetch", page])(`${page} was not ready in time`), `${page} was not ready in time`)
  })

  it("builds the cut for a long argument at once, one the step must read to its end", () => {
    // Paths no parser reads as a URL: with a colon every third character, which the step reads every one of;
    // of spaces, which a scan for white space at a value's ends would read again from each; and of authorities
    // with no `@`, which a search for one back to the start would read again from each, or that white space ends,
    // which a scan to an authority's last `@` past it would read again from each.
    const started = Date.now()
    argumentsCut([
      "fetch",
      "--wait-for-text",
      "/a:".repeat(20_000),
      `/${" ".repeat(60_000)}a`,
      `/${"http:a/".repeat(18_000)}`,
      `/${"http:a ".repeat(18_000)}`,
      "/a://".repeat(25_000)
    ])("Waiting")
    assert.isBelow(Date.now() - started, 1_000)
  })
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

/**
 * Fields of any names and JSON values, some of them named as an array's
 * index is, as `"0"`, which JSON writes before every other name.
 */
const Fields = Schema.Record(
  Schema.Union([Schema.String, Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]{0,8})$/))]),
  Schema.Json
)

describe("writeJobPart", () => {
  it.effect("writes a part of a newer kind's pages as it came, a field of its own before its pages holding empty pages", () =>
    Effect.gen(function*() {
      const chunks: Array<string> = []
      const collect = () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
        )
      // Its own field comes before its pages, as the wire gives it, and holds the text an empty list of pages writes.
      const wire = {
        data: {
          kind: "survey",
          found: { pages: [] },
          pages: [{ url: "https://a.test/", status: "running", depth: 2 }],
          next: "c2"
        },
        meta: { requestId: "the part's request" }
      }
      const part = yield* Schema.decodeUnknownEffect(ReadJobPartResponse)(wire)
      yield* writeJobPart(part).pipe(Effect.provide(Stdio.layerTest({ stdout: collect, stderr: collect })))
      assert.deepStrictEqual(JSON.parse(chunks.join("")), wire)
    }))

  it.effect("writes a part of a newer kind's pages whose own field is named by a number, which JSON writes first", () =>
    Effect.gen(function*() {
      const wire = {
        data: { kind: "survey", "0": "x", pages: [{ url: "https://a.test/", status: "running" }] },
        meta: { requestId: "r" }
      }
      const part = yield* Schema.decodeUnknownEffect(ReadJobPartResponse)(wire)
      const out = yield* written(writeJobPart(part))
      assert.deepStrictEqual(JSON.parse(out.stdout), wire)
      assert.isTrue(out.stdout.endsWith("}\n"))
    }))

  it.effect.prop(
    "writes a part of a newer kind's pages, of fields of any names and values, as JSON that reads back as the part",
    [
      Schema.String.check(Schema.makeFilter((kind: string) => kind === "batch" ? "a Batch's kind" : undefined)),
      Fields,
      Schema.NonEmptyArray(Fields),
      // A cursor a client takes: one that is not well-formed text, which no URL can carry, is refused before.
      Schema.UndefinedOr(
        Schema.NonEmptyString.check(
          Schema.makeFilter((text: string) => text.isWellFormed() ? undefined : "text that is well formed")
        )
      )
    ],
    ([kind, fields, pageFields, next]) =>
      Effect.gen(function*() {
        const wire = {
          data: {
            ...fields,
            kind,
            pages: pageFields.map((own, index) => ({ ...own, url: `https://a.test/${index}`, status: "running" })),
            ...(next === undefined ? {} : { next })
          },
          meta: { requestId: "r" }
        }
        const part = yield* Schema.decodeUnknownEffect(ReadJobPartResponse)(wire)
        const out = yield* written(writeJobPart(part))
        // As JSON reads the part back: a value it writes otherwise, as `-0`, is compared as it reads.
        assert.deepStrictEqual(JSON.parse(out.stdout), JSON.parse(JSON.stringify(wire)))
      })
  )

  // The property above reads what is written with `JSON.parse`. Some of Node's releases, once they have read an
  // object whose key is a backslash, read a later key of one escaped character in the same place, as `"\n"`, as a
  // backslash too. Run with these checks, 24.15.0 to 24.22.0, 25.9.0, the 25 line's last, and 26.0.0 to 26.12.0
  // did so, at each end and at releases between; 24.22.1 and 26.12.1 on did not. Under them the property fails now
  // and then for a part written right: whenever one object in a draw has a backslash key and a later one, with the
  // same keys before it, has a key of one such escaped character. Each check follows a first key nothing else
  // names, so that no object read before decides where its keys go, and keeps the object with the backslash key
  // until the second read, so that a collection between the two cannot drop the shape that key made.
  it("JSON.parse reads a key of one escaped character as that character after a key that is a backslash, as the property above needs", () => {
    const cases = [
      { first: "the newline's own first key", escaped: String.raw`\n`, expected: "\n" },
      { first: "U+0000's own first key", escaped: String.raw`\u0000`, expected: "\u0000" }
    ]
    const read = cases.map(({ escaped, first }) => {
      const backslash = JSON.parse(String.raw`{"${first}":0,"\\":1}`)
      const after = JSON.parse(`{"${first}":0,"${escaped}":1}`)
      return [Object.keys(backslash)[1], Object.keys(after)[1]]
    })
    assert.deepStrictEqual(read, cases.map(({ expected }) => ["\\", expected]))
  })
})

describe("xrio's own text", () => {
  it.effect("writes an error's message cleaned, before its type and after it the retry hint", () =>
    Effect.gen(function*() {
      const late = yield* written(
        failWith(new Timeout({ message: `${named} was not ready`, timeoutMs: 1 }), "a", false)
      )
      assert.strictEqual(late.stderr, `xrio: timeout: https://shop.example/p${cut} (trying again may work)\n`)
      // The page's own URL starts the cut, so the step cuts from the first `#` after it: in the message the
      // Fetcher writes for a wait that ends, an id selector is lost with the rest of its line, though that URL
      // holds no query.
      const wait = yield* written(
        failWith(
          new Timeout({
            message: "https://example.com/ was not ready in time: the wait for the element #more did not end",
            timeoutMs: 1
          }),
          "b",
          false
        )
      )
      assert.strictEqual(
        wait.stderr,
        `xrio: timeout: https://example.com/ was not ready in time: the wait for the element${cut} (trying again may work)\n`
      )
    }))

  it.effect("writes a line with a `#` and no URL before it whole", () =>
    Effect.gen(function*() {
      const { stderr } = yield* written(
        failWith(
          new InvalidRequest({ message: "No config file at /home/u/C#/xrio.yaml, which --config names" }),
          "c",
          false
        )
      )
      assert.strictEqual(
        stderr,
        "xrio: invalid_request: No config file at /home/u/C#/xrio.yaml, which --config names\n"
      )
    }))

  it.effect("writes what a script threw cleaned, on standard error and with --json", () =>
    Effect.gen(function*() {
      const threw = new ActionFailed({ message: "The script threw", index: 0, scriptError: `Error: at ${named}` })
      const plain = yield* written(failWith(threw, "d", false))
      assert.include(plain.stderr, `Error: at https://shop.example/p${cut}`)
      const json = yield* written(failWith(threw, "e", true))
      assert.strictEqual(JSON.parse(json.stdout).error.details.scriptError, `Error: at https://shop.example/p${cut}`)
      for (const secret of secrets) assert.notInclude(plain.stderr + json.stdout, secret)
    }))

  it.effect("writes a refused page the caller asked for whole with --json, and the error's message cleaned", () =>
    Effect.gen(function*() {
      const page = Schema.decodeUnknownSync(FetchData)({
        url: "https://shop.example/search?q=shoes",
        links: ["https://shop.example/search?q=boots#results"],
        html: "<a href='/p?id=1' style='color:#fff'>p</a>"
      })
      const blocked = new Blocked({
        message: `Blocked at ${named}`,
        verdict: "challenge",
        status: 403,
        attempts: 1,
        page
      })
      const { stdout } = yield* written(failWith(blocked, "f", true))
      const body = JSON.parse(stdout)
      assert.strictEqual(body.error.message, `Blocked at https://shop.example/p${cut}`)
      assert.deepStrictEqual(body.error.details.page.links, ["https://shop.example/search?q=boots#results"])
      assert.strictEqual(body.error.details.page.html, "<a href='/p?id=1' style='color:#fff'>p</a>")
      for (const secret of secrets) assert.notInclude(stdout, secret)
    }))

  it.effect("writes a warning that names a resolved path holding a URL without its user info", () =>
    Effect.gen(function*() {
      // The system resolves `https://reader:…@shop.example/p` in a path as `https:/reader:…@shop.example/p`, and an
      // `sftp://` one as `sftp:/`.
      for (const scheme of ["https", "sftp"]) {
        const { stderr } = yield* written(
          warn(`The build at /tmp/${scheme}:/reader:PASSWORDSECRET2207@shop.example/p/chrome is broken`)
        )
        assert.include(stderr, "shop.example/p/chrome", scheme)
        for (const secret of ["reader", "PASSWORDSECRET2207"]) assert.notInclude(stderr, secret, scheme)
      }
    }))

  it.effect("writes a warning without a URL's query or user info", () =>
    Effect.gen(function*() {
      const { stderr } = yield* written(warn(`No Screenshot written for ${named}`))
      assert.strictEqual(stderr, `xrio: No Screenshot written for https://shop.example/p${cut}\n`)
    }))

  it.effect("writes a path xrio holds from a Windows drive's root whole and escaped, past the cut of a URL's secrets and the arguments' cut, and cleans the rest of its line", () =>
    Effect.gen(function*() {
      // A Windows path's drive reads as a URL's scheme, so the line's cleaning would cut the path at its `#`; with
      // backslashes alone and no `:`, `?`, `*` or `@` after the drive, it holds no other scheme, authority or query.
      for (const path of ["C:\\Keys#2026\\clients.key", "c:\\Keys\\a#b\\.xrio-0a1b\\key"]) {
        const { stderr } = yield* written(
          warn(["a new key is in ", heldPath(path, "win32"), `, of mode 0600, and ${named} too`]).pipe(
            Effect.provideService(ArgumentsCut, argumentsCut(["key", "new", path]))
          )
        )
        assert.strictEqual(
          stderr,
          `xrio: a new key is in ${printableLine(path)}, of mode 0600, and https://shop.example/p${cut}\n`,
          path
        )
      }
      // A control character in the path is escaped, as in any line of xrio's.
      const { stderr } = yield* written(warn([heldPath("C:\\keys\\a\nb\u001b[2J", "win32"), " is taken"]))
      assert.strictEqual(stderr, `xrio: ${printableLine("C:\\keys\\a\nb\u001b[2J")} is taken\n`)
      assert.notInclude(stderr, "\u001b")
      assert.strictEqual(stderr.split("\n").length, 2)
    }))

  it("takes a drive's letter from A to Z alone, not a character that folds to one", () => {
    assert.isTrue(heldPath("C:\\Keys#2026\\clients.key", "win32").whole)
    assert.isTrue(heldPath("z:\\Keys#2026\\clients.key", "win32").whole)
    // The Kelvin sign and the long s fold to `k` and `s` in a case-insensitive Unicode match.
    for (const drive of ["\u212A", "\u017F"]) assert.isFalse(heldPath(`${drive}:\\Keys#2026\\k`, "win32").whole, drive)
  })

  it.effect("writes a path held on Windows whole on standard output, escaped once, and the rest of its line cleaned", () =>
    Effect.gen(function*() {
      const path = "C:\\users\\Keys#2026\\browser\\current-x64.json"
      const out = yield* written(writeOwnOutput(["Installed it at ", heldPath(path, "win32"), `, and ${named}`]))
      assert.strictEqual(out.stdout, `Installed it at ${printableLine(path)}, and https://shop.example/p${cut}\n`)
      // A format character a folder's name holds, as a direction's override, is escaped, not sent to the terminal.
      const turned = "C:\\work#1\u202Eabc\\.claude\\skills\\xrio\\SKILL.md"
      const skill = yield* written(writeOwnOutput(["claude: wrote ", heldPath(turned, "win32")]))
      assert.strictEqual(skill.stdout, `claude: wrote ${printableLine(turned)}\n`)
      assert.notInclude(skill.stdout, "\u202E")
      // A path the line's text names escaped is written whole escaped once, and as that text where it is not whole.
      const named2 = "C:\\users\\xrio#maps\\GeoLite2-City.mmdb"
      const once = yield* written(warn(["at ", heldPath(named2, "win32", printableLine(named2))]))
      assert.strictEqual(once.stderr, `xrio: at ${printableLine(named2)}\n`)
      // A text cut before a path keeps a space before it.
      const spaced = yield* written(warn([`${named} `, heldPath("C:\\Keys\\a.lock", "win32")]))
      assert.strictEqual(spaced.stderr, `xrio: https://shop.example/p${cut} ${printableLine("C:\\Keys\\a.lock")}\n`)
    }))

  it.effect("writes a line in parts on standard output and standard error as the same line as one text, but for a path held on Windows", () =>
    Effect.gen(function*() {
      const lines: ReadonlyArray<OwnLine> = [
        // No path held: its parts are cleaned as one text, so that a URL split across them is still read whole.
        ["Opening https://reader:PASSWORDSECRET2207@shop.example", "/p?token=QUERYSECRET4821"],
        // A path a URL's cleaning would cut more of, or off Windows.
        ["At ", heldPath("C://reader@example.invalid/key?token=QUERYSECRET4821", "win32"), ", made"],
        ["At ", heldPath("C:/Keys#2026/clients.key", "win32"), ", made"],
        ["At ", heldPath("C:\\Keys#2026\\clients.key", "linux"), ", made"],
        ["At ", heldPath("/home/me/https:/reader:PASSWORDSECRET2207@host/c?token=QUERYSECRET4821", "linux"), ", made"]
      ]
      const unlike: Array<string> = []
      for (const line of lines) {
        const text = ownLineText(line)
        const pairs = [
          [yield* written(writeOwnOutput(line)), yield* written(writeOwnOutput(text))],
          [yield* written(warn(line)), yield* written(warn(text))]
        ] as const
        for (const [parts, asText] of pairs) {
          const held = ["PASSWORDSECRET2207", "QUERYSECRET4821"].filter((secret) =>
            (parts.stdout + parts.stderr).includes(secret)
          )
          if (parts.stdout !== asText.stdout || parts.stderr !== asText.stderr || held.length > 0) unlike.push(text)
        }
      }
      assert.deepStrictEqual(unlike, [])
    }))

  it("says an error's line where its words name a path held, and its message otherwise", () => {
    const line: OwnLine = [heldPath("C:\\Keys#2026\\k", "win32"), " is gone"]
    assert.strictEqual(saidOf({ message: ownLineText(line), line }), line)
    assert.strictEqual(saidOf({ message: "is gone" }), "is gone")
  })

  it.effect("cleans a line with any other path xrio holds as one text, as it cleans any of its lines, and every such line off Windows", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [string, NodeJS.Platform]> = [
        // A URL given as the file to write, with user info, a query and a fragment.
        ["https://user:PASSWORDSECRET2207@example.invalid/c?token=QUERYSECRET4821#frag", "win32"],
        // User info with no scheme, and the same resolved under a drive, which holds a second `:`; the cleaning reads
        // the first `user:` as a scheme with no authority, so it cuts the query alone, as for any line.
        ["user:pw@host/x?token=QUERYSECRET4821", "win32"],
        ["C:\\work\\user:pw@host\\x?token=QUERYSECRET4821", "win32"],
        // An authority after the drive, a query, a forward slash, and user info in a folder's name.
        ["C://reader@example.invalid/key?token=QUERYSECRET4821#frag", "win32"],
        ["C:/keys/file?token=QUERYSECRET4821", "win32"],
        ["C:/Keys#2026/clients.key", "win32"],
        ["C:\\Keys\\a@b\\k", "win32"],
        // A relative URL-like target, resolved under a drive.
        ["C:\\work\\https:\\user:PASSWORDSECRET2207@host\\c?token=QUERYSECRET4821", "win32"],
        // A drive-absolute path off Windows, cleaned as before.
        ["C:\\Keys#2026\\clients.key", "linux"],
        ["/home/me/https:/user:PASSWORDSECRET2207@host/c?token=QUERYSECRET4821", "linux"]
      ]
      // Every case that is not written as its line as one text, or that holds a secret, a password with a scheme
      // before it or a query, so that each one is told; `user:pw@host` keeps its `pw` as any line does.
      const unlike: Array<string> = []
      for (const [path, platform] of cases) {
        const parts = yield* written(warn(["no key written to ", heldPath(path, platform), ": it is full"]))
        const asText = yield* written(warn(`no key written to ${path}: it is full`))
        const held = ["PASSWORDSECRET2207", "QUERYSECRET4821"].filter((secret) => parts.stderr.includes(secret))
        if (parts.stderr !== asText.stderr || held.length > 0) unlike.push(`${platform} ${path}`)
      }
      assert.deepStrictEqual(unlike, [])
    }))

  it.effect("cuts an argument the command line gave in a raw form, a tab after its scheme, where a message quotes it", () =>
    Effect.gen(function*() {
      const raw = "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      const { stderr } = yield* written(
        failToStart(`No location database at ${raw}`, "g", false, 3).pipe(
          Effect.provideService(ArgumentsCut, argumentsCut(["fetch", "--location-database", raw]))
        )
      )
      assert.include(stderr, "No location database at")
      for (const secret of secrets) assert.notInclude(stderr, secret)
    }))

  it.effect("writes the browser's lines after a start's refusal cleaned, on standard error and with --json", () =>
    Effect.gen(function*() {
      const lines = ["DevTools listening", `Opening ${named}`]
      const plain = yield* written(failToStart("Could not start the browser", "i", false, 3, lines))
      assert.include(plain.stderr, `Opening https://shop.example/p${cut}`)
      const json = yield* written(failToStart("Could not start the browser", "j", true, 3, lines))
      assert.include(JSON.parse(json.stdout).error.message, `Opening https://shop.example/p${cut}`)
      for (const secret of secrets) assert.notInclude(plain.stderr + json.stdout, secret)
    }))

  it.effect("cuts a query a line break in a value holds apart from its URL, as the message is shown on one line", () =>
    Effect.gen(function*() {
      const host = "https://shop.example/p\n?token=QUERYSECRET4821#FRAGMENTSECRET6630"
      const { stderr } = yield* written(failToStart(`--host ${host} is not an IP address`, "h", false, 2))
      assert.include(stderr, "--host https://shop.example/p")
      for (const secret of ["QUERYSECRET4821", "FRAGMENTSECRET6630"]) assert.notInclude(stderr, secret)
    }))

  it.effect("says it cannot write without a URL's secrets that the platform's failure holds", () =>
    Effect.gen(function*() {
      const failure = PlatformError.systemError({
        _tag: "Unknown",
        module: "Stdio",
        method: "stdout",
        description: `EPIPE at ${named}`
      })
      const standardError: Array<string> = []
      const keep = () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => standardError.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
        )
      yield* Effect.exit(
        writeOutput("a line").pipe(Effect.provide(Stdio.layerTest({ stdout: () => Sink.fail(failure), stderr: keep })))
      )
      assert.strictEqual(
        standardError.join(""),
        `xrio: cannot write to stdout: Unknown: Stdio.stdout: EPIPE at https://shop.example/p${cut}\n`
      )
    }))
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

/**
 * `text` as a reader of `printable` and `printableLine` reads it back: `\\`
 * as a backslash, `\u` and four hexadecimal digits as the code unit they
 * name, and any other backslash as itself.
 */
const decoded = (text: string) =>
  text.replace(
    /\\(?:\\|u([0-9a-f]{4}))/gu,
    (_, unit: string | undefined) => unit === undefined ? "\\" : String.fromCharCode(Number.parseInt(unit, 16))
  )

/**
 * The pieces of a text of backslashes, `u`s and the text of escapes, mixed with what
 * `printable` and `printableLine` escape: a control character, a tab, a line
 * break, a line separator and format characters, a language tag among them.
 */
const Mixed = Schema.Array(
  Schema.Literals([
    "\\",
    "u",
    "U",
    "x",
    "0",
    "e",
    "{",
    "}",
    " ",
    "\t",
    "\n",
    "\u0000",
    "\u001b",
    "\u0085",
    "\u2028",
    "\u202E",
    "\u200B",
    "\u{E0001}"
  ])
)

/**
 * What `failToStart` writes of another program's line, `line`, as `printable`
 * writes it: after xrio's own line, and before the line break it ends with,
 * which it adds only to a line that does not end with one already.
 */
const printedAsOutput = (line: string) =>
  written(failToStart("The browser did not start", "r", false, 6, [line])).pipe(
    Effect.map(({ stderr }) => {
      const printed = stderr.slice("xrio: The browser did not start\n".length)
      return line.endsWith("\n") ? printed : printed.slice(0, -1)
    })
  )

describe("a backslash xrio writes", () => {
  it.prop("reads back as given in a line of xrio's", [Mixed], ([pieces]) => {
    const text = pieces.join("")
    assert.strictEqual(decoded(printableLine(text)), text, JSON.stringify(text))
  })

  it.effect.prop("reads back as given in another program's line", [Mixed], ([pieces]) =>
    Effect.gen(function*() {
      const text = pieces.join("")
      assert.strictEqual(decoded(yield* printedAsOutput(text)), text, JSON.stringify(text))
    }))

  it.effect("is doubled only where a u, another backslash or an escape follows it", () =>
    Effect.gen(function*() {
      // What each writes in a line of xrio's and in another program's, which leaves a tab as it is.
      const cases: ReadonlyArray<readonly [string, string, string]> = [
        ["C:\\Users\\x", "C:\\Users\\x", "C:\\Users\\x"],
        ["C:\\users", "C:\\\\users", "C:\\\\users"],
        ["a\\\u202Eb", "a\\\\\\u202eb", "a\\\\\\u202eb"],
        ["a\\\tb", "a\\\\\\u0009b", "a\\\tb"],
        ["a\\\\b", "a\\\\\\b", "a\\\\\\b"],
        ["trailing\\", "trailing\\", "trailing\\"]
      ]
      for (const [text, line, output] of cases) {
        assert.strictEqual(printableLine(text), line, JSON.stringify(text))
        assert.strictEqual(yield* printedAsOutput(text), output, JSON.stringify(text))
      }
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
