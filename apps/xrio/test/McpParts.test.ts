// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { BatchCursor, batchCursor, JobId, readBatchCursor } from "@xrio/contract"
import { Effect, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { TestClock } from "effect/testing"
import { constants } from "node:buffer"
import {
  cursorOf,
  heldForMs,
  isPlace,
  make,
  maxHeldLength,
  maxPartLength,
  partEnd,
  readCursor,
  sweepEveryMs
} from "../src/McpParts.ts"

/** The held result a cursor names, as `readCursor` reads it; a defect for a cursor of anything else. */
const heldAt = (cursor: string | undefined) =>
  Effect.flatMap(
    readCursor(cursor ?? ""),
    (target) => target._tag === "Held" ? Effect.succeed(target) : Effect.die(`not a held result's cursor: ${cursor}`)
  )

/** The parts of `text`, from 0, each starting where the one before ends (`partEnd`). */
const partsOf = (text: string) => {
  const parts: Array<string> = []
  for (let start = 0; start < text.length;) {
    const end = partEnd(text, start)
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

describe("A tool's result in parts", () => {
  it("cuts after the last blank line within a part, else the last line break, else at the most it holds", () => {
    const paragraph = "a".repeat(15_000)
    assert.deepStrictEqual(partsOf(`${paragraph}\n\n${paragraph}`), [`${paragraph}\n\n`, paragraph])
    assert.deepStrictEqual(partsOf(`${paragraph}\n${paragraph}`), [`${paragraph}\n`, paragraph])
    const unbroken = "b".repeat(50_000)
    assert.deepStrictEqual(partsOf(unbroken).map((part) => part.length), [maxPartLength, maxPartLength, 10_000])
  })

  it("takes no break in a part's first half, so that no part is cut short", () => {
    const text = `${"a".repeat(5_000)}\n\n${"b".repeat(30_000)}`
    assert.strictEqual(partsOf(text)[0]?.length, maxPartLength)
  })

  it("never splits a character in two", () => {
    const text = `${"a".repeat(maxPartLength - 1)}😀${"b".repeat(10)}`
    const [first, second] = partsOf(text)
    assert.strictEqual(first, "a".repeat(maxPartLength - 1))
    assert.isTrue(second?.startsWith("😀"))
  })

  it("never parts a backslash from the character it escapes, counting each run of backslashes within its part", () => {
    // A run of backslashes longer than two parts, of odd length, so that its last escapes the backtick after it.
    const text = `a${"\\".repeat(2 * maxPartLength + 1)}\`${"b".repeat(10)}`
    const parts = partsOf(text)
    assert.strictEqual(parts.join(""), text)
    // Each part but the last ends after a run of even length, so that each, read alone, pairs its backslashes as the
    // whole text does, and the last starts with the backtick's escape whole.
    assert.lengthOf(parts, 3)
    for (const part of parts.slice(0, -1)) assert.strictEqual((/\\*$/u.exec(part)?.[0].length ?? 0) % 2, 0)
    assert.strictEqual(parts[0]?.length, maxPartLength - 1)
    assert.strictEqual(parts[2], `\\\\\\\`${"b".repeat(10)}`)
  })

  it("counts a run of backslashes from the part's start, not from the run's, so that no part reads the text before it", () => {
    // From the second of 20,001 backslashes, the part holds 20,000, an even run: the backtick after it is not escaped
    // within the part, where the whole run, counted back to its start, would make it so.
    const text = `${"\\".repeat(20_001)}\`${"b".repeat(10)}`
    assert.strictEqual(partEnd(text, 1), 20_001)
  })

  it.prop(
    "gives the text whole, once and in order, each part within its bound",
    [
      Schema.Array(
        Schema.Union([Schema.String.check(Schema.isMaxLength(9_000)), Schema.Literals(["\n", "\n\n"])])
      ).check(Schema.isMaxLength(20))
    ],
    ([pieces]) => {
      const text = pieces.join("")
      const parts = partsOf(text)
      assert.strictEqual(parts.join(""), text)
      for (const part of parts) assert.isAtMost(part.length, maxPartLength)
    }
  )
})

/** `text` as base64url writes it, as a cursor holds what it names. */
const of = (text: string) => Buffer.from(text).toString("base64url")

/** A held result's id, as `randomUUID` writes one. */
const anId = "4f0c2a71-d04b-4e56-9f3c-2a71d04b8e56"

/**
 * A held result's cursor, as the property tests make one, on every draw: its
 * id a UUID as `randomUUID` writes it, and its place any `isPlace` takes, so
 * that none is discarded.
 */
const HeldDraw = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  at: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: constants.MAX_STRING_LENGTH - 1 }))
})

/** A drawn held result's cursor, its id in the case `randomUUID` writes it. */
const heldTarget = ({ at, id }: typeof HeldDraw.Type) => ({ _tag: "Held", id: id.toLowerCase(), at }) as const

/**
 * A Batch's part, as the property tests make one, on every draw: its
 * contract's cursor one the contract writes for the same Batch, at a page
 * before its last, so that every draw names a part the Batch reader takes.
 */
const PartDraw = Schema.Tuple([
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/u)),
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9_998 }))
])
const partTarget = ([batch, position]: readonly [string, number]) =>
  ({ _tag: "JobPart", job: JobId.make(batch), cursor: batchCursor(JobId.make(batch), position) }) as const

/** Reads `cursor`, as a tool does: what it names, or the refusal's tag. */
const read = (cursor: string) =>
  Effect.runSync(
    Effect.match(readCursor(cursor), { onFailure: (refused) => refused._tag, onSuccess: (target) => target })
  )

describe("A tool's cursor", () => {
  const aBatchCursor = BatchCursor.make("MC5hLWJhdGNo")

  it.effect("reads back what it names", () =>
    Effect.gen(function*() {
      const held = { _tag: "Held", id: anId, at: 20_000 } as const
      const part = { _tag: "JobPart", job: JobId.make("a.batch"), cursor: aBatchCursor } as const
      assert.deepStrictEqual(yield* readCursor(cursorOf(held)), held)
      assert.deepStrictEqual(yield* readCursor(cursorOf(part)), part)
    }))

  it("writes a job's part's cursor in the form an Engine wrote it when a Batch was the one kind, so that one reads on", () => {
    const part = { _tag: "JobPart", job: JobId.make("a.batch"), cursor: aBatchCursor } as const
    assert.strictEqual(cursorOf(part), Base64Url.encode(`b.${aBatchCursor}.a.batch`))
  })

  it.prop(
    "gives back what any held result's cursor it wrote names, every draw a held one",
    [HeldDraw],
    ([draw]) => {
      const target = heldTarget(draw)
      assert.deepStrictEqual(read(cursorOf(target)), target)
    }
  )

  it.prop(
    "gives back what any Batch part's cursor it wrote names, every draw one the Batch takes",
    [PartDraw],
    ([draw]) => {
      const target = partTarget(draw)
      assert.deepStrictEqual(read(cursorOf(target)), target)
      // The contract's own reader takes its cursor for the Batch it names, as `Batcher.pages` reads it.
      assert.strictEqual(Effect.runSync(readBatchCursor(target.cursor, target.job)), draw[1])
    }
  )

  it.prop(
    "refuses a held result's cursor with one character changed, or reads it as the cursor of what it then names, on every draw",
    [HeldDraw, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })), Schema.Char],
    ([draw, place, character]) => {
      const cursor = cursorOf(heldTarget(draw))
      const at = place % cursor.length
      const changed = `${cursor.slice(0, at)}${character}${cursor.slice(at + 1)}`
      const found = read(changed)
      // Every draw asserts one of the two: most changed cursors are refused, and those read are written back as given.
      if (typeof found === "string") assert.strictEqual(found, "InvalidRequest")
      else assert.strictEqual(cursorOf(found), changed)
    }
  )

  it.prop(
    "refuses a Batch part's cursor with one character changed, or reads it as the cursor of what it then names, on every draw",
    [PartDraw, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })), Schema.Char],
    ([draw, place, character]) => {
      const cursor = cursorOf(partTarget(draw))
      const at = place % cursor.length
      const changed = `${cursor.slice(0, at)}${character}${cursor.slice(at + 1)}`
      const found = read(changed)
      if (typeof found === "string") assert.strictEqual(found, "InvalidRequest")
      else assert.strictEqual(cursorOf(found), changed)
    }
  )

  it.effect("refuses any text that is not one it writes, with invalid_request", () =>
    Effect.gen(function*() {
      for (
        const cursor of [
          "",
          "not base64url!",
          of("h.12."),
          of(`h..${anId}`),
          // A held result's id is a version 4 UUID, as the Engine makes one, and its place past its start and
          // before the longest text there can be.
          of("h.12.an-id"),
          of("h.20000.00000000-0000-0000-0000-000000000000"),
          of(`h.0.${anId}`),
          of(`h.${constants.MAX_STRING_LENGTH}.${anId}`),
          of(`h.20000.${anId.toUpperCase()}`),
          // A leading zero, which no tool writes.
          of(`h.020000.${anId}`),
          of(`x.12.${anId}`),
          // The contract's cursor holds no `.`, and only its alphabet.
          of("b.not+a+cursor.a-batch"),
          // Base64 padding, which a cursor goes without.
          `${of(`h.20000.${anId}`)}=`
        ]
      ) {
        const refused = yield* Effect.flip(readCursor(cursor))
        assert.strictEqual(refused._tag, "InvalidRequest", cursor)
      }
    }))
})

describe("A place a held result's cursor names", () => {
  it("is past a result's start and before the longest text there can be", () => {
    assert.deepStrictEqual([0, 1, constants.MAX_STRING_LENGTH - 1, constants.MAX_STRING_LENGTH, 1.5].map(isPlace), [
      false,
      true,
      true,
      false,
      false
    ])
  })
})

describe("The results the Engine holds", () => {
  it.effect("give a short result whole, holding nothing, and a long one a part at a time to its end", () =>
    Effect.gen(function*() {
      const held = yield* make
      const short = yield* held.first("fetch", "short", { after: "after" })
      assert.deepStrictEqual(short, { text: "short", start: 0, end: 5, length: 5, isError: false, next: "after" })
      const text = "c".repeat(45_000)
      const first = yield* held.first("fetch", text, { after: "after", isError: true })
      assert.strictEqual(first.text.length, maxPartLength)
      const target = yield* heldAt(first.next)
      const second = yield* held.next("fetch", target.id, target.at)
      const third = yield* held.next("fetch", target.id, second.end)
      assert.deepStrictEqual([second.start, second.end, third.end], [maxPartLength, 2 * maxPartLength, text.length])
      // At its end, the cursor given with it; every part an error's, as the first.
      assert.strictEqual(third.next, "after")
      assert.deepStrictEqual([first.isError, second.isError, third.isError], [true, true, true])
      assert.strictEqual(first.text + second.text + third.text, text)
      // Another tool's cursor, and a place outside the result, are refused.
      assert.strictEqual((yield* Effect.flip(held.next("job", target.id, target.at)))._tag, "InvalidRequest")
      assert.strictEqual((yield* Effect.flip(held.next("fetch", target.id, text.length)))._tag, "InvalidRequest")
    }).pipe(Effect.scoped))

  it.effect("read a cursor of their own tool and result from its place, and refuse one at or past the result's end", () =>
    Effect.gen(function*() {
      const held = yield* make
      const text = "e".repeat(45_000)
      const target = yield* heldAt((yield* held.first("fetch", text)).next)
      // A place where no part ended, which reads the result its holder may read whole: a stated limit.
      assert.strictEqual((yield* held.next("fetch", target.id, 1)).start, 1)
      for (const at of [text.length, text.length + 1]) {
        assert.strictEqual((yield* Effect.flip(held.next("fetch", target.id, at)))._tag, "InvalidRequest", String(at))
      }
    }).pipe(Effect.scoped))

  it.effect("let a result go once it has not been read for the time they hold one", () =>
    Effect.gen(function*() {
      const held = yield* make
      const first = yield* held.first("fetch", "d".repeat(45_000))
      const target = yield* heldAt(first.next)
      yield* TestClock.adjust(heldForMs - 1)
      // A read holds it on for as long again.
      yield* held.next("fetch", target.id, target.at)
      yield* TestClock.adjust(heldForMs - 1)
      yield* held.next("fetch", target.id, target.at)
      yield* TestClock.adjust(heldForMs)
      assert.strictEqual((yield* Effect.flip(held.next("fetch", target.id, target.at)))._tag, "NotFound")
    }).pipe(Effect.scoped))

  it.effect("let a result go within a sweep of its time, with no call to look", () =>
    Effect.gen(function*() {
      const held = yield* make
      yield* held.first("fetch", "d".repeat(45_000))
      assert.strictEqual(yield* held.length, 45_000)
      yield* TestClock.adjust(heldForMs - 1)
      assert.strictEqual(yield* held.length, 45_000)
      yield* TestClock.adjust(sweepEveryMs + 1)
      assert.strictEqual(yield* held.length, 0)
    }).pipe(Effect.scoped))

  it.effect("let the result read least recently go once they would hold more than their bound, but the last held", () =>
    Effect.gen(function*() {
      const held = yield* make
      // Three results of a third of the bound and more: the first is let go for the third, but for its read.
      const length = Math.floor(maxHeldLength / 3) + 1
      const ids: Array<string> = []
      for (const letter of ["e", "f"]) {
        ids.push((yield* heldAt((yield* held.first("fetch", letter.repeat(length))).next)).id)
      }
      const [first, second] = ids
      // The first is read again, so that the second is the one read least recently.
      yield* held.next("fetch", first ?? "", maxPartLength)
      yield* held.first("fetch", "g".repeat(length))
      assert.strictEqual((yield* Effect.flip(held.next("fetch", second ?? "", maxPartLength)))._tag, "NotFound")
      yield* held.next("fetch", first ?? "", maxPartLength)
      // One longer than the bound is held alone.
      const alone = yield* heldAt((yield* held.first("fetch", "h".repeat(maxHeldLength + 1))).next)
      yield* held.next("fetch", alone.id, maxPartLength)
      assert.strictEqual((yield* Effect.flip(held.next("fetch", first ?? "", maxPartLength)))._tag, "NotFound")
    }).pipe(Effect.scoped))
})
