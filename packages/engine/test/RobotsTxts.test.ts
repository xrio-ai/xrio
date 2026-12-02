// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { HttpUrl } from "@xrio/contract"
import { Arbitrary, Effect, Logger, References, Schema } from "effect"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { type Fetcher, FileNotRead } from "../src/Fetcher.ts"
import * as Monotonic from "../src/Monotonic.ts"
import * as RobotsTxt from "../src/RobotsTxt.ts"
import * as RobotsTxts from "../src/RobotsTxts.ts"
import * as UrlNaming from "../src/UrlNaming.ts"

const body = new TextEncoder().encode("User-agent: *\nDisallow: /private\n")
const privatePage = new URL("https://example.com/private/page")

/** Whether an answer of `status` with `body` allows `/private/page`, or why its file is unreachable. */
const read = (status: number) => {
  const reading = RobotsTxts.readingOf({ status, body, whole: true })
  return reading._tag === "Read" ? RobotsTxt.allows(reading.robots, privatePage) : reading.reason
}

describe("RobotsTxts.readingOf", () => {
  it("reads a 2xx answer's body as the file, a 3xx or a 4xx as no file, and any other status as unreachable", () => {
    // Every status a browser can report, each class's ends among them, so that no status falls between two.
    for (let status = 0; status <= 999; status++) {
      const reading = RobotsTxts.readingOf({ status, body, whole: true })
      if (status >= 200 && status <= 299) {
        assert.deepStrictEqual(reading, { _tag: "Read", robots: RobotsTxt.parse(body) }, `${status}`)
      } else if (status >= 300 && status <= 499) {
        assert.deepStrictEqual(reading, { _tag: "Read", robots: RobotsTxt.allowsAll }, `${status}`)
      } else {
        assert.deepStrictEqual(reading, { _tag: "Unreachable", reason: `its server answered ${status}` }, `${status}`)
      }
    }
  })

  it("obeys a 200's rules, and allows every path, `/private` among them, for a redirect not followed or a 4xx", () => {
    assert.deepStrictEqual([200, 302, 401, 403, 404, 429].map(read), [false, true, true, true, true, true])
    assert.strictEqual(read(503), "its server answered 503")
  })
})

/** A reading of `rules` distinct rules, or an unreachable one. */
const readingOfSize = (rules: number, unreachable: boolean): RobotsTxts.Reading => {
  if (unreachable) return { _tag: "Unreachable", reason: "its server answered 503" }
  const lines = Array.from({ length: rules }, (_, index) => `Disallow: /${index}*page`)
  return whole(`User-agent: *\n${lines.join("\n")}`)
}

/** Readings kept, one after another, each of one of ten origins. */
const Keeps = Arbitrary.array(
  Arbitrary.all({
    origin: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))),
    rules: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 }))),
    unreachable: Arbitrary.schema(Schema.Boolean)
  }),
  { minLength: 10, maxLength: 30 }
)

/** The reading of a whole file of `text`. */
const whole = (text: string) => RobotsTxts.readingOf({ status: 200, body: new TextEncoder().encode(text), whole: true })

/**
 * A line of a rule or a sitemap, its key spelled as a site may, its value of
 * the characters whose compared form is longest: `*`, a `%` that starts no
 * escape, a character compared encoded, one outside ASCII, beside a plain
 * one, `/` and `$`.
 */
const RuleLine = Arbitrary.map(
  Arbitrary.all({
    key: Arbitrary.schema(Schema.Literals(["Allow:", "Disallow:", "allow :", "Sitemap:", "sitemap: "])),
    first: Arbitrary.schema(Schema.Literals(["/", "*"])),
    rest: Arbitrary.schema(
      Schema.Array(Schema.Literals(["*", "%", "\"", "é", "ツ", "a", "/", "$"])).check(Schema.isMaxLength(12))
    )
  }),
  ({ key, first, rest }) => `${key}${first}${rest.join("")}`
)

const MaxBytes = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 12_000 })))

const later = Monotonic.at(Number.POSITIVE_INFINITY)

describe("RobotsTxts.keptFiles", () => {
  it.prop(
    "never keeps more than its memory, and counts what it keeps as the readings it gives back",
    [MaxBytes, Keeps],
    ([maxBytes, keeps]) => {
      const kept = RobotsTxts.keptFiles(maxBytes)
      for (const { origin, rules, unreachable } of keeps) {
        kept.keep(`https://${origin}.example`, readingOfSize(rules, unreachable), later)
        assert.isAtMost(kept.bytes(), maxBytes)
        const held = Array.from({ length: 10 }, (_, index) => `https://${index}.example`).flatMap((name) => {
          const reading = kept.get(name, Monotonic.at(0))
          return reading === undefined ? [] : [RobotsTxts.keptBytesOf(name, reading)]
        })
        assert.strictEqual(kept.bytes(), held.reduce((sum, bytes) => sum + bytes, 0))
      }
    },
    // Of 500 draws in five seeds sampled, 172 to 219 let go of an older
    // reading to keep a new one, and 121 to 138 let go of a new one alone
    // past the memory.
    { arbitrary: { runs: 500 } }
  )

  it("lets go of the reading read longest ago, however recently it was asked for, and one that no longer holds", () => {
    const reading = readingOfSize(3, false)
    const one = RobotsTxts.keptBytesOf("https://a.example", reading)
    const kept = RobotsTxts.keptFiles(2.5 * one)
    kept.keep("https://a.example", reading, later)
    kept.keep("https://b.example", reading, later)
    assert.deepStrictEqual(kept.get("https://a.example", Monotonic.at(0)), reading)
    kept.keep("https://c.example", reading, later)
    const held = ["a", "b", "c"].map((name) => kept.get(`https://${name}.example`, Monotonic.at(0)) !== undefined)
    assert.deepStrictEqual(held, [false, true, true])
    kept.keep("https://d.example", reading, Monotonic.at(10))
    assert.isUndefined(kept.get("https://d.example", Monotonic.at(10)))
    assert.strictEqual(kept.bytes(), one)
  })

  it.prop(
    "estimates no rule or sitemap line past 24 bytes for each of its bytes, its line break among them",
    [RuleLine],
    ([line]) => {
      const bytes = new TextEncoder().encode(`${line}\n`).byteLength
      const estimated = RobotsTxts.keptBytesOf("https://a.example", whole(`User-agent: *\n${line}\n`)) -
        RobotsTxts.keptBytesOf("https://a.example", whole("User-agent: *\n"))
      assert.isAtMost(estimated, 24 * bytes, line)
    },
    // Of 1,000 draws in five seeds sampled, each is a line the file keeps,
    // a rule or a sitemap; 58 to 67 are a rule of `*`s alone, the densest
    // kind, and each seed drew a line estimated at the bound, 24 bytes a byte.
    { arbitrary: { runs: 1_000 } }
  )

  it("finds room for any file of 500 KiB at 24 bytes for each of its bytes", () => {
    // Every other line, a `User-agent` line, a comment or one the parser
    // skips, keeps nothing, and a rule written twice is kept once, so a
    // file's estimate is no more than its rule and sitemap lines' and the
    // origin's, which the property above bounds.
    assert.isBelow(24 * RobotsTxt.maxBytes + 1_000, RobotsTxts.maxKeptBytes)
  })
})

describe("RobotsTxts.readingOf, of a body that fills the bytes a read takes", () => {
  it("leaves out a last line with no line break of a body that may go on, as one the limit may have cut", () => {
    assert.deepStrictEqual(
      [lastAllowed("Disallow: /last", false), lastAllowed("Disallow: /last\n", false)],
      [true, false]
    )
  })

  it("obeys the last line of a body known whole, with a line break or without", () => {
    assert.deepStrictEqual(
      [lastAllowed("Disallow: /last", true), lastAllowed("Disallow: /last\n", true)],
      [false, false]
    )
  })
})

// The garbage collector, which `--expose-gc` gives a context made after it is set.
setFlagsFromString("--expose-gc")
const gc: unknown = runInNewContext("gc")

const collect = () => {
  if (typeof gc === "function") Reflect.apply(gc, undefined, [])
}

/** The heap that a reading of `file` keeps, as the mean of five, each read anew, and the first of them. */
const heapKept = (file: Uint8Array) => {
  collect()
  const before = process.memoryUsage().heapUsed
  const kept = Array.from({ length: 5 }, () => RobotsTxts.readingOf({ status: 200, body: file.slice(), whole: true }))
  collect()
  const after = process.memoryUsage().heapUsed
  return {
    reading: kept[0] ?? RobotsTxts.readingOf({ status: 200, body: file, whole: true }),
    bytes: (after - before) / kept.length
  }
}

/** A file of one `Disallow` rule of `unit` repeated to just under 500 KiB, with its line break. */
const oneLongRule = (unit: string) => {
  const head = "User-agent: *\nDisallow: /"
  const unitBytes = new TextEncoder().encode(unit).length
  const units = Math.floor((RobotsTxt.maxBytes - head.length - 1) / unitBytes)
  return new TextEncoder().encode(`${head}${unit.repeat(units)}\n`)
}

/** A file of `maxBytes` exactly: the `*` group, comments, and `tail` last. */
const filledTo = (tail: string) => {
  const head = "User-agent: *\n"
  const comment = "# a line of the file's own\n"
  const room = RobotsTxt.maxBytes - head.length - tail.length
  const pad = comment.repeat(Math.floor(room / comment.length))
  return new TextEncoder().encode(head + pad + "#".repeat(room - pad.length - 1) + "\n" + tail)
}

/** Whether a file of `maxBytes` exactly that ends with `tail`, read as `known` whole or not, allows `/last`. */
const lastAllowed = (tail: string, known: boolean) => {
  const filled = filledTo(tail)
  assert.strictEqual(filled.byteLength, RobotsTxt.maxBytes)
  const reading = RobotsTxts.readingOf({ status: 200, body: filled, whole: known })
  return reading._tag === "Read" && RobotsTxt.allows(reading.robots, new URL("https://example.com/last"))
}

/** A file of the `*` group with as many lines `line` makes as fit in 500 KiB, of ASCII. */
const manyLines = (line: (index: number) => string) => {
  let text = "User-agent: *\n"
  for (let index = 0; text.length < RobotsTxt.maxBytes - 80; index++) text += `${line(index)}\n`
  return new TextEncoder().encode(text)
}

describe("RobotsTxts.keptBytesOf", () => {
  it("estimates no less than the heap a file of 500 KiB keeps, a pattern's compared form flat", () => {
    assert.isFunction(gc)
    // One long rule of ASCII, of a character compared encoded, and of `*`: a
    // form built a character at a time kept 16.4 and 28.7 MB for the first two.
    // Then the files of the most rules, of the most pieces and of the most
    // sitemaps; and one short sitemap on a line a long comment fills, which,
    // kept as a slice of its line, kept all of it.
    const files = {
      a: oneLongRule("a"),
      "é": oneLongRule("é"),
      "*": oneLongRule("*"),
      rules: manyLines((index) => `Allow:/${index.toString(36)}`),
      pieces: manyLines((index) => `Allow:/${index.toString(36)}${"*".repeat(40)}`),
      sitemaps: manyLines((index) => `Sitemap: https://a.b/${index}`),
      "sitemap on a long line": new TextEncoder().encode(
        `Sitemap: https://example.com/sitemap.xml #${"x".repeat(RobotsTxt.maxBytes - 100)}\n`
      )
    }
    for (const [name, file] of Object.entries(files)) {
      const { bytes, reading } = heapKept(file)
      assert.isAtMost(bytes, RobotsTxts.keptBytesOf("https://a.example", reading), name)
    }
  })
})

describe("RobotsTxts' log lines", () => {
  it.effect("name an origin a site chose, and why its file could not be read, only where the read may name site text", () =>
    Effect.gen(function*() {
      // A host a site chose to send a Fetch to, which could hold its caller's text.
      const origin = "https://secrethost.example.com"
      const unreachable: Pick<Fetcher["Service"], "fetchFile"> = {
        fetchFile: (url) => Effect.fail(new FileNotRead({ url, reason: "the Guard refuses its host: secrethost" }))
      }
      const readWith = (naming: UrlNaming.UrlNaming) =>
        Effect.gen(function*() {
          const lines: Array<string> = []
          const logger = Logger.make((options) => {
            lines.push(JSON.stringify([options.message, options.fiber.getRef(References.CurrentLogAnnotations)]))
          })
          const robots = yield* RobotsTxts.make(unreachable)
          yield* Effect.flip(robots.allows(HttpUrl.make(`${origin}/page`))).pipe(
            Effect.provideService(UrlNaming.Current, naming),
            Effect.provide(Logger.layer([logger]))
          )
          return lines.join("\n")
        }).pipe(Effect.scoped)
      // A read begun by a Fetch whose URL holds its caller's text, as a Map's start page judging its redirect.
      const callers = yield* readWith(UrlNaming.callerText("https://example.com"))
      assert.include(callers, "could not be read")
      assert.notInclude(callers, "secrethost")
      // Any other read names both.
      const others = yield* readWith(UrlNaming.byDefault)
      assert.include(others, origin)
      assert.include(others, "the Guard refuses its host: secrethost")
    }))
})
