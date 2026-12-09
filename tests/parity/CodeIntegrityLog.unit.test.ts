// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Fiber, FileSystem, Schedule, Schema, Tracer } from "effect"
import { join } from "node:path"
import { parseRefusals, readLog, type Refusal, xmlText } from "./CodeIntegrityLog.ts"
import { running } from "./Launch.ts"

/** How a character is written in an event's XML. */
const Form = Schema.Literals(["as itself", "decimal", "hexadecimal"])

/** Code points a path may hold, those XML refuses among them, which the generator leaves out. */
const CodePoint = Schema.Int.check(Schema.isBetween({ minimum: 0x20, maximum: 0x2ffff }))

const isXmlCharacter = (codePoint: number) =>
  (codePoint >= 0x20 && codePoint <= 0xd7ff) || (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
  (codePoint >= 0x10000 && codePoint <= 0x10ffff)

/** The text of `codePoints`, those XML refuses left out. */
const textOf = (codePoints: ReadonlyArray<number>) => String.fromCodePoint(...codePoints.filter(isXmlCharacter))

const escapes: Readonly<Record<string, string>> = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  "\"": "&quot;",
  "'": "&apos;"
}

/** `text` as `wevtutil` could write it in an element, each character in its form, chosen in turn from `forms`. */
const encode = (text: string, forms: ReadonlyArray<typeof Form.Type>) =>
  Array.from(text).map((character, index) => {
    const codePoint = character.codePointAt(0)!
    switch (forms.length === 0 ? "as itself" : forms[index % forms.length]) {
      case "decimal":
        return `&#${codePoint};`
      case "hexadecimal":
        return `&#x${codePoint.toString(16)};`
      default:
        return escapes[character] ?? character
    }
  }).join("")

/** An event 3033 as `wevtutil qe /f:xml` writes it, with the fields the reading does not use around the two it does. */
const event = (refusal: Refusal, forms: ReadonlyArray<typeof Form.Type>, quote: string) =>
  `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><EventID>3033</EventID></System>` +
  `<EventData><Data Name=${quote}FileNameLength${quote}>${refusal.image.length}</Data>` +
  `<Data Name=${quote}FileNameBuffer${quote}>${encode(refusal.image, forms)}</Data>` +
  `<Data Name=${quote}ProcessNameLength${quote}>${refusal.process.length}</Data>` +
  `<Data Name=${quote}ProcessNameBuffer${quote}>${encode(refusal.process, forms)}</Data>` +
  `<Data Name=${quote}Status${quote}>3221226536</Data></EventData></Event>`

describe("parseRefusals", () => {
  it.prop(
    "reads each event's two paths, in order, however their characters are written",
    [
      Schema.Array(Schema.Tuple([Schema.Array(CodePoint), Schema.Array(CodePoint)])).check(Schema.isMaxLength(5)),
      Schema.Array(Form),
      Schema.Literals(["'", "\""])
    ],
    ([pairs, forms, quote]) => {
      const refusals = pairs.map(([process, image]) => ({ process: textOf(process), image: textOf(image) }))
      const xml = refusals.map((refusal) => event(refusal, forms, quote)).join("\r\n")
      assert.deepStrictEqual(Effect.runSync(parseRefusals(xml)), refusals)
    }
  )

  it("reads a path written with a hexadecimal reference", () => {
    const refusal = {
      process: "\\Device\\HarddiskVolume3\\é\\chrome.exe",
      image: "\\Device\\HarddiskVolume3\\é\\a.dll"
    }
    const xml = event(refusal, ["as itself"], "'").replaceAll("é", "&#xE9;")
    assert.deepStrictEqual(Effect.runSync(parseRefusals(xml)), [refusal])
  })

  it("fails on an event without one of its paths", () => {
    const xml = event({ process: "p", image: "i" }, [], "'").replace(/<Data Name='ProcessNameBuffer'>p<\/Data>/, "")
    const error = Effect.runSync(Effect.flip(parseRefusals(xml)))
    assert.strictEqual(error._tag, "CodeIntegrityLogError")
    assert.include(error.message, "without its two paths")
  })

  // `constructor` and `toString` name no XML entity, though every JavaScript
  // object has them.
  it("fails on a path that is not well-formed text", () => {
    for (
      const content of ["a&b", "a&#xD800;b", "a&#0;b", "a&#x110000;b", "a&nbsp;b", "a&constructor;b", "a&toString;b"]
    ) {
      const xml = event({ process: "p", image: "i" }, [], "'").replace(">i<", `>${content}<`)
      assert.strictEqual(Effect.runSync(Effect.flip(parseRefusals(xml)))._tag, "CodeIntegrityLogError", content)
    }
  })

  it("reads no refusal from a log with no event", () => {
    assert.deepStrictEqual(Effect.runSync(parseRefusals("")), [])
  })

  // So that a reading that fails shows in the case's trace as its own step.
  it("reads the log in a span of its own", () => {
    const names: Array<string> = []
    const tracer = Tracer.make({
      span(options) {
        names.push(options.name)
        return Tracer.nativeTracer.span(options)
      }
    })
    Effect.runSync(parseRefusals("").pipe(Effect.withTracer(tracer)))
    assert.include(names, "CodeIntegrityLog.parseRefusals")
  })
})

describe("xmlText", () => {
  it("replaces the five named references and numeric ones", () => {
    assert.strictEqual(xmlText("&lt;&gt;&amp;&quot;&apos;&#65;&#x1F600;"), "<>&\"'A\u{1F600}")
  })
})

/** A stand-in for `wevtutil`: Node, running `script`. */
const standIn = (script: string) => [process.execPath, ["-e", script]] as const

/**
 * A process ID as the stand-in writes it. Only a positive one names a single
 * process: 0 would name the case's own process group.
 */
const ProcessId = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0))

layer(NodeServices.layer, { excludeTestServices: true })("readLog", (it) => {
  it.effect("reads the program's output as UTF-16, without its byte order mark", () =>
    Effect.gen(function*() {
      const [program, args] = standIn(
        `process.stdout.write(Buffer.from("\\uFEFF<Event>é \\u{1F600}</Event>", "utf16le"))`
      )
      assert.strictEqual(yield* readLog(program, args), "<Event>é \u{1F600}</Event>")
    }))

  it.effect("fails when the program fails", () =>
    Effect.gen(function*() {
      const [program, args] = standIn(`process.stderr.write("no such log"); process.exit(5)`)
      const error = yield* Effect.flip(readLog(program, args))
      assert.strictEqual(error._tag, "CodeIntegrityLogError")
      assert.include(error.message, "no such log")
    }))

  // The case waits for an event within a bound; a reading that bound
  // interrupts must not leave its program running. The stand-in gives its
  // process ID by renaming a file it has written whole, so that the case
  // never reads it half written, and ends by itself after 20 seconds, longer
  // than the case waits, so that a reading that fails to end it fails the
  // case without leaving it running.
  it.effect("ends the program when interrupted", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-code-integrity-log-" })
      const pidFile = join(folder, "pid")
      const written = JSON.stringify(`${pidFile}.part`)
      const [program, args] = standIn(
        `const fs = require("node:fs"); fs.writeFileSync(${written}, String(process.pid)); ` +
          `fs.renameSync(${written}, ${JSON.stringify(pidFile)}); setTimeout(() => {}, 20_000)`
      )
      const reading = yield* Effect.forkChild(readLog(program, args))
      const pid = yield* fileSystem.readFileString(pidFile).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ProcessId)),
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 200 })
      )
      assert.isTrue(running(pid), "the stand-in runs")
      yield* Fiber.interrupt(reading)
      const ended = yield* Effect.sync(() => !running(pid)).pipe(
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis"), times: 100 })
      )
      assert.isTrue(ended, `the stand-in ${pid} still runs after the reading's interruption`)
    }))
})
