// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import {
  bodyEndScoreOf,
  checkScore,
  CompleteReadScore,
  memoryInputNames,
  memoryInputsOf,
  type MemoryModels,
  memoryScoreOf,
  readScore,
  returnsAt,
  returnsAtBodyEndAt,
  returnsAtSecondLookAt,
  returnsWithMemoryAt,
  ScoreMoment,
  scoreOf,
  SecondLookLevel,
  valuesOf
} from "../src/CompleteReadScore.ts"
import { completeReadScoreFile } from "../src/Files.ts"

const Moments = { bodyEnd: Schema.Number, "1000": Schema.Number }

/**
 * Two small models the trainer fitted on made-up numbers, one recognizing a
 * missing value as NaN and one as zero, and made-up inputs, some exactly at a
 * split's threshold, each with the score the trainer gives it at each moment.
 */
const Fixture = Schema.Struct({
  score: CompleteReadScore,
  cases: Schema.Array(Schema.Struct({
    inputs: Schema.Record(Schema.String, Schema.Number),
    scores: Schema.Struct(Moments),
    returns: Schema.Struct({ bodyEnd: Schema.Boolean, "1000": Schema.Boolean })
  }))
})
const fixture = Schema.decodeUnknownSync(Schema.fromJsonString(Fixture))(
  readFileSync(new URL("./CompleteReadScore.fixture.json", import.meta.url), "utf8")
)
const { score } = fixture

/**
 * Reads of real pages, as numeric inputs alone: each moment's own inputs by
 * the Engine's own score's names, its score there, null where the page's DOM
 * was not read then, whether that score returns the read there, and whether
 * the read it would return held at least half of a browser's read of the
 * same page in the same minute. Some held less, though the check of the
 * served document found them complete, which returned them before the score;
 * the score returns none of them. The others it returns, at the body's end or
 * at a DOM's read, each holding half.
 */
const Recorded = Schema.Struct({
  cases: Schema.Array(Schema.Struct({
    inputs: Schema.Struct({
      bodyEnd: Schema.Record(Schema.String, Schema.Number),
      "1000": Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
      "2000": Schema.optionalKey(Schema.Record(Schema.String, Schema.Number))
    }),
    scores: Schema.Record(ScoreMoment, Schema.NullOr(Schema.Number)),
    returns: Schema.Record(ScoreMoment, Schema.NullOr(Schema.Boolean)),
    heldHalf: Schema.Boolean
  }))
})
const recorded = Schema.decodeUnknownSync(Schema.fromJsonString(Recorded))(
  readFileSync(new URL("./CompleteReadScore.recorded.json", import.meta.url), "utf8")
)

/**
 * Pages read at a second look, as numeric inputs alone, by the Engine's own
 * score's names, each with the score the trainer gives it on the second
 * look's trees: at each level's threshold, the two nearest scores at or over
 * it and the two nearest under it, the lowest and the highest score, and the
 * two pages with the most inputs missing. A missing input is left out.
 */
const Looked = Schema.Struct({
  cases: Schema.Array(Schema.Struct({ inputs: Schema.Record(Schema.String, Schema.Number), score: Schema.Number }))
})
const looked = Schema.decodeUnknownSync(Schema.fromJsonString(Looked))(
  readFileSync(new URL("./CompleteReadScore.secondLook.json", import.meta.url), "utf8")
)

/**
 * Pages of Sites with memory, as numeric inputs alone, by the Engine's own
 * memory models' names, the memory's among them and the document's score
 * left out, each with the scores the trainer gives it on the body-end model
 * with memory and, given that score as the document's, on the second look
 * with memory: some returned at the body's end, some only at the second
 * look, some at neither, and two whose `DOMContentLoaded` came after the
 * look, missing as a missing input is.
 */
const Remembered = Schema.Struct({
  cases: Schema.Array(Schema.Struct({
    inputs: Schema.Record(Schema.String, Schema.Number),
    bodyEnd: Schema.Number,
    secondLook: Schema.Number
  }))
})
const remembered = Schema.decodeUnknownSync(Schema.fromJsonString(Remembered))(
  readFileSync(new URL("./CompleteReadScore.memory.json", import.meta.url), "utf8")
)

/**
 * A tree of as many nodes as `left` gives, with the branches `left` and
 * `right` give, each node splitting on the first input at 0.
 */
const treeOf = (left: ReadonlyArray<number>, right: ReadonlyArray<number>) => ({
  feature: left.map(() => 0),
  threshold: left.map(() => 0),
  defaultLeft: left.map(() => 1),
  missing: left.map(() => 0),
  left,
  right,
  leaf: [...left.keys(), left.length]
})

/** A tree of one node whose right branch leads back to it, so that a walk to the right never ends. */
const looping = treeOf([-1], [0])

describe("CompleteReadScore", () => {
  it("gives the trainer's score for every input and moment", () => {
    for (const testCase of fixture.cases) {
      for (const model of score.models) {
        assert.isAtMost(
          Math.abs(
            scoreOf(model, valuesOf(score, testCase.inputs)) -
              testCase.scores[model.moment === "bodyEnd" ? "bodyEnd" : "1000"]
          ),
          1e-9
        )
      }
    }
  })

  it("gives the same score every time", () => {
    for (const testCase of fixture.cases) {
      for (const model of score.models) {
        const first = scoreOf(model, valuesOf(score, testCase.inputs))
        assert.isTrue(Object.is(first, scoreOf(model, valuesOf(score, testCase.inputs))))
      }
    }
  })

  it("returns a read at a moment only when its score reaches the threshold", () => {
    const returned = fixture.cases.map((testCase) => returnsAt(score, "bodyEnd", testCase.inputs))
    assert.deepStrictEqual(returned, fixture.cases.map((testCase) => testCase.returns.bodyEnd))
    assert.isTrue(returned.includes(true))
    assert.isTrue(returned.includes(false))
  })

  it("returns a read at the body's end at a level only when the body-end score reaches that level's threshold", () => {
    const bodyEnd = score.models.find((model) => model.moment === "bodyEnd")!
    const scores = fixture.cases.map((testCase) => scoreOf(bodyEnd, valuesOf(score, testCase.inputs)))
    // Between the lowest and the highest score, so that each level returns some reads and leaves others.
    const middle = (Math.min(...scores) + Math.max(...scores)) / 2
    const leveled = {
      ...score,
      levels: { strict: Math.max(...scores), high: middle, eager: -Infinity }
    }
    for (const [index, testCase] of fixture.cases.entries()) {
      assert.strictEqual(returnsAtBodyEndAt(leveled, "strict", testCase.inputs), scores[index]! >= Math.max(...scores))
      assert.strictEqual(returnsAtBodyEndAt(leveled, "high", testCase.inputs), scores[index]! >= middle)
      assert.isTrue(returnsAtBodyEndAt(leveled, "eager", testCase.inputs))
      // The body-end model's own threshold decides the three moments' setting alone.
      assert.strictEqual(returnsAt(leveled, "bodyEnd", testCase.inputs), testCase.returns.bodyEnd)
    }
    assert.sameMembers([
      ...new Set(fixture.cases.map((testCase) => returnsAtBodyEndAt(leveled, "high", testCase.inputs)))
    ], [true, false])
  })

  it("returns nothing at the body's end at a level the score has no threshold for, nor without a body-end model", () => {
    const leveledElsewhere = { ...score, levels: { strict: -Infinity } }
    const noBodyEnd = {
      ...score,
      models: score.models.filter((model) => model.moment !== "bodyEnd"),
      levels: { strict: -Infinity, high: -Infinity, balanced: -Infinity, eager: -Infinity }
    }
    for (const testCase of fixture.cases) {
      assert.isTrue(returnsAtBodyEndAt(leveledElsewhere, "strict", testCase.inputs))
      assert.isFalse(returnsAtBodyEndAt(leveledElsewhere, "eager", testCase.inputs))
      assert.isFalse(returnsAtBodyEndAt(score, "strict", testCase.inputs))
      assert.isFalse(returnsAtBodyEndAt(noBodyEnd, "eager", testCase.inputs))
    }
  })

  it("returns nothing at a moment the score has no model for", () => {
    for (const testCase of fixture.cases) assert.isFalse(returnsAt(score, "2000", testCase.inputs))
  })

  it.effect("reads the Engine's own score", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      assert.deepStrictEqual(shipped.models.map((model) => model.moment), ["bodyEnd", "1000", "2000"])
      assert.deepStrictEqual(shipped.models.map((model) => model.trees.length), [200, 200, 200])
      assert.strictEqual(new Set(shipped.inputs).size, shipped.inputs.length)
      // A threshold at each level, strictest first, the strictest the three moments' own at the body's end.
      assert.deepStrictEqual(shipped.levels, { strict: 3.446, high: 2.931, balanced: 2.521, eager: 1.756 })
      assert.strictEqual(shipped.levels?.strict, shipped.models[0]!.threshold)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads the Engine's own second look, after the moments' inputs, at every level but the strictest", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      assert.strictEqual(shipped.secondLook?.trees.length, 200)
      assert.deepStrictEqual(shipped.secondLook?.levels, {
        high: 1.8145995188558375,
        balanced: 1.2497835851935757,
        eager: 0.7194796086883382
      })
      // Its inputs follow the moments' 308, whose trees index them as before.
      assert.strictEqual(shipped.inputs.length, 368)
      assert.deepStrictEqual(shipped.inputs.slice(308, 311), ["doc_score", "r500_pending", "r500_started"])
      assert.deepStrictEqual(shipped.inputs.slice(-2), ["h_runs", "h_html"])
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("gives the trainer's score at the second look, and returns the read at a level only when it is reached", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      const look = shipped.secondLook!
      const names = new Set(shipped.inputs)
      for (const [index, testCase] of looked.cases.entries()) {
        for (const name of Object.keys(testCase.inputs)) assert.isTrue(names.has(name), name)
        const given = scoreOf(look, valuesOf(shipped, testCase.inputs))
        assert.isAtMost(Math.abs(given - testCase.score), 1e-9, String(index))
        assert.isTrue(Object.is(given, scoreOf(look, valuesOf(shipped, testCase.inputs))))
        for (const level of SecondLookLevel.literals) {
          assert.strictEqual(
            returnsAtSecondLookAt(shipped, level, testCase.inputs),
            given >= look.levels[level]!,
            `${index} ${level}`
          )
        }
      }
      // Each level returns some of the pages and leaves others.
      for (const level of SecondLookLevel.literals) {
        assert.sameMembers([
          ...new Set(looked.cases.map((testCase) => returnsAtSecondLookAt(shipped, level, testCase.inputs)))
        ], [true, false])
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it("returns nothing at a second look the score does not have, or at a level it has no threshold for", () => {
    const leaf = { feature: [], threshold: [], defaultLeft: [], missing: [], left: [], right: [], leaf: [0.5] }
    const highAlone = { ...score, secondLook: { trees: [leaf], levels: { high: 0 } } }
    for (const testCase of fixture.cases) {
      assert.isTrue(returnsAtSecondLookAt(highAlone, "high", testCase.inputs))
      assert.isFalse(returnsAtSecondLookAt(highAlone, "eager", testCase.inputs))
      assert.isFalse(returnsAtSecondLookAt(score, "high", testCase.inputs))
    }
  })

  it("gives the body-end score a second look reads, none without a body-end model", () => {
    const bodyEnd = score.models.find((model) => model.moment === "bodyEnd")!
    for (const testCase of fixture.cases) {
      assert.strictEqual(bodyEndScoreOf(score, testCase.inputs), scoreOf(bodyEnd, valuesOf(score, testCase.inputs)))
      assert.isUndefined(
        bodyEndScoreOf({ ...score, models: score.models.filter((model) => model !== bodyEnd) }, testCase.inputs)
      )
    }
  })

  it.effect("decides on real reads as the score was measured to, by their inputs at each moment", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      const names = new Set(shipped.inputs)
      for (const [index, testCase] of recorded.cases.entries()) {
        // Each moment's inputs, with those of the moments before it, as the Fetcher holds them there.
        const inputs: Record<string, number> = {}
        for (const moment of ["bodyEnd", "1000", "2000"] as const) {
          const own = testCase.inputs[moment]
          if (own === undefined) {
            assert.isNull(testCase.returns[moment], `${index} ${moment}`)
            continue
          }
          for (const name of Object.keys(own)) assert.isTrue(names.has(name), name)
          Object.assign(inputs, own)
          const model = shipped.models.find((each) => each.moment === moment)!
          assert.isAtMost(Math.abs(scoreOf(model, valuesOf(shipped, inputs)) - testCase.scores[moment]!), 1e-9)
          assert.strictEqual(returnsAt(shipped, moment, inputs), testCase.returns[moment], `${index} ${moment}`)
        }
      }
      const thin = recorded.cases.filter((testCase) => !testCase.heldHalf)
      const held = recorded.cases.filter((testCase) => testCase.heldHalf)
      assert.isAbove(thin.length, 0)
      // Each thin read, which the check of its served document found complete, is returned at no moment.
      for (const testCase of thin) {
        assert.strictEqual(testCase.inputs.bodyEnd["s_check_Complete"], 1)
        assert.notInclude(Object.values(testCase.returns), true)
      }
      // Each read that held half is returned at a moment, each moment among them.
      const firsts = held.map((testCase) => ScoreMoment.literals.find((moment) => testCase.returns[moment] === true))
      assert.sameMembers([...new Set(firsts)], ["bodyEnd", "1000", "2000"])
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("checks a score given as the file is checked, refusing a tree whose walk would not end", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* checkScore(score, "given"), score)
      const [first, ...others] = score.models
      const refused = [
        // A node that leads back to itself, to one before it, or to one reached from another branch.
        { ...score, models: [{ ...first!, trees: [looping] }, ...others] },
        { ...score, models: [{ ...first!, trees: [treeOf([1, -2], [-1, 0])] }] },
        { ...score, models: [{ ...first!, trees: [treeOf([1, -2, -3], [1, -1, -4])] }] },
        // A node no branch reaches.
        { ...score, models: [{ ...first!, trees: [treeOf([-1, -2], [-3, -1])] }] },
        // A second look's tree whose walk would not end, and a second look at a level there is none of.
        { ...score, secondLook: { trees: [looping], levels: { high: 0 } } },
        { ...score, secondLook: { trees: [], levels: { strict: 0 } } },
        // Not a score at all, as a caller's own value can be.
        { ...score, models: [{ ...first!, moment: "500" }] },
        { ...score, extra: true }
      ]
      for (const [index, given] of refused.entries()) {
        const error = yield* Effect.flip(checkScore(given, "completeReadScore"))
        assert.strictEqual(error._tag, "UnreadableScore", String(index))
        assert.match(error.reason, /^completeReadScore: /)
      }
    }))

  it.effect("refuses a score whose tree names an input it does not have, or whose walk would not end", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const [first, ...others] = score.models
      const [tree, ...trees] = first!.trees
      for (
        const broken of [
          { ...tree!, feature: [99, ...tree!.feature.slice(1)] },
          looping
        ]
      ) {
        const file = `${folder}/score.json`
        yield* fs.writeFileString(
          file,
          JSON.stringify({ ...score, models: [{ ...first!, trees: [broken, ...trees] }, ...others] })
        )
        const error = yield* Effect.flip(readScore(file))
        assert.strictEqual(error._tag, "UnreadableScore")
        assert.include(error.reason, "cannot be walked")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** A tree of one node that splits on the input `feature` at `at`, its leaves 0 to the left and 1 to the right. */
const splitOn = (feature: number, at: number) => ({
  feature: [feature],
  threshold: [at],
  defaultLeft: [1 as const],
  missing: [2 as const],
  left: [-1],
  right: [-2],
  leaf: [0, 1]
})

describe("CompleteReadScore with a Site's memory", () => {
  // Memory models over one of the score's inputs and the memory's: the body end returns a page whose Site's early
  // reads held half or more of the time at `strict`, and any page at `eager`; the second look a page whose lowest
  // coverage passes 0.3, at `high`.
  const inputs = [score.inputs[0]!, ...memoryInputNames]
  const memory: MemoryModels = {
    inputs,
    bodyEnd: { trees: [splitOn(inputs.indexOf("m_held_share"), 0.49)], levels: { strict: 1, eager: 0 } },
    secondLook: { trees: [splitOn(inputs.indexOf("m_coverage_lowest"), 0.3)], levels: { high: 1 } }
  }
  const remembering: CompleteReadScore = { ...score, memory }

  it("gives a Site's memory inputs from its early reads, none until one of its pages has a known coverage", () => {
    assert.isUndefined(memoryInputsOf(undefined))
    assert.isUndefined(memoryInputsOf({ scored: 3, known: 0, held: 0, coverage: undefined }))
    assert.deepStrictEqual(memoryInputsOf({ scored: 5, known: 4, held: 3, coverage: { mean: 0.65, lowest: 0.2 } }), {
      m_scored: 5,
      m_known: 4,
      m_held_share: 0.75,
      m_coverage_mean: 0.65,
      m_coverage_lowest: 0.2
    })
    assert.deepStrictEqual(
      Object.keys(memoryInputsOf({ scored: 1, known: 1, held: 1, coverage: { mean: 1, lowest: 1 } })!),
      [
        ...memoryInputNames
      ]
    )
  })

  it("returns a read with memory at a level only when that memory model's score reaches the level's threshold", () => {
    const heldOften = memoryInputsOf({ scored: 4, known: 4, held: 3, coverage: { mean: 0.7, lowest: 0.4 } })!
    const heldRarely = memoryInputsOf({ scored: 4, known: 4, held: 1, coverage: { mean: 0.3, lowest: 0.1 } })!
    assert.isTrue(returnsWithMemoryAt(remembering, "bodyEnd", "strict", heldOften))
    assert.isFalse(returnsWithMemoryAt(remembering, "bodyEnd", "strict", heldRarely))
    assert.isTrue(returnsWithMemoryAt(remembering, "bodyEnd", "eager", heldRarely))
    assert.isTrue(returnsWithMemoryAt(remembering, "secondLook", "high", heldOften))
    assert.isFalse(returnsWithMemoryAt(remembering, "secondLook", "high", heldRarely))
  })

  it("returns nothing with memory at a level its model has no threshold for, nor without the model", () => {
    const heldOften = memoryInputsOf({ scored: 4, known: 4, held: 4, coverage: { mean: 1, lowest: 1 } })!
    assert.isFalse(returnsWithMemoryAt(remembering, "bodyEnd", "high", heldOften))
    assert.isFalse(returnsWithMemoryAt(remembering, "secondLook", "strict", heldOften))
    assert.isFalse(returnsWithMemoryAt(score, "bodyEnd", "strict", heldOften))
    const { secondLook: _secondLook, ...bodyEndAlone } = memory
    assert.isFalse(returnsWithMemoryAt({ ...score, memory: bodyEndAlone }, "secondLook", "high", heldOften))
  })

  it.effect("checks a memory model's trees against the memory models' own inputs", () =>
    Effect.gen(function*() {
      // An input past the score's own, which the memory models have.
      const past = score.inputs.length + 2
      const wide = { ...memory, inputs: [...score.inputs, ...memoryInputNames] }
      const reaching = { ...wide, bodyEnd: { trees: [splitOn(past, 0)], levels: {} } }
      assert.isDefined(yield* checkScore({ ...score, memory: reaching }, "score"))
      for (
        const broken of [
          { ...memory, bodyEnd: { trees: [splitOn(inputs.length, 0)], levels: {} } },
          { ...memory, secondLook: { trees: [looping], levels: {} } }
        ]
      ) {
        const error = yield* Effect.flip(checkScore({ ...score, memory: broken }, "score"))
        assert.include(error.reason, "with memory's tree 0 cannot be walked")
      }
    }))

  it.effect("reads the Engine's own memory models, at strict alone, after the score's inputs and the memory's", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      const shippedMemory = shipped.memory!
      assert.strictEqual(shippedMemory.bodyEnd.trees.length, 200)
      assert.strictEqual(shippedMemory.secondLook?.trees.length, 200)
      assert.deepStrictEqual(shippedMemory.bodyEnd.levels, { strict: 3.7054256221592587 })
      assert.deepStrictEqual(shippedMemory.secondLook?.levels, { strict: 3.3373844188711197 })
      assert.strictEqual(new Set(shippedMemory.inputs).size, shippedMemory.inputs.length)
      const memoryAt = shippedMemory.inputs.indexOf(memoryInputNames[0])
      assert.deepStrictEqual(shippedMemory.inputs.slice(memoryAt, memoryAt + 6), [...memoryInputNames, "doc_score"])
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("gives the trainer's scores with memory, the second look reading the body end's as the document's", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      const names = new Set(shipped.memory!.inputs)
      const decided = { bodyEnd: new Set<boolean>(), secondLook: new Set<boolean>() }
      for (const [index, testCase] of remembered.cases.entries()) {
        for (const name of Object.keys(testCase.inputs)) assert.isTrue(names.has(name), name)
        const bodyEnd = memoryScoreOf(shipped, "bodyEnd", testCase.inputs)!
        assert.isAtMost(Math.abs(bodyEnd - testCase.bodyEnd), 1e-9, `${index} bodyEnd`)
        const withDocument = { ...testCase.inputs, doc_score: bodyEnd }
        const secondLook = memoryScoreOf(shipped, "secondLook", withDocument)!
        assert.isAtMost(Math.abs(secondLook - testCase.secondLook), 1e-9, `${index} secondLook`)
        const returns = {
          bodyEnd: returnsWithMemoryAt(shipped, "bodyEnd", "strict", testCase.inputs),
          secondLook: returnsWithMemoryAt(shipped, "secondLook", "strict", withDocument)
        }
        assert.strictEqual(returns.bodyEnd, bodyEnd >= shipped.memory!.bodyEnd.levels.strict!, `${index}`)
        assert.strictEqual(returns.secondLook, secondLook >= shipped.memory!.secondLook!.levels.strict!, `${index}`)
        decided.bodyEnd.add(returns.bodyEnd)
        decided.secondLook.add(returns.secondLook)
      }
      // Each moment returns some of the pages and leaves others.
      assert.sameMembers([...decided.bodyEnd], [true, false])
      assert.sameMembers([...decided.secondLook], [true, false])
    }).pipe(Effect.provide(NodeServices.layer)))
})
