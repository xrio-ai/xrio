// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import {
  checkScore,
  CompleteReadScore,
  readScore,
  returnsAt,
  ScoreMoment,
  scoreOf,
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

/** A tree of one node whose right branch leads back to it, so that a walk to the right never ends. */
const looping = {
  feature: [0],
  threshold: [0],
  defaultLeft: [1],
  missing: [0],
  left: [-1],
  right: [0],
  leaf: [0, 1]
} as const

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

  it("returns nothing at a moment the score has no model for", () => {
    for (const testCase of fixture.cases) assert.isFalse(returnsAt(score, "2000", testCase.inputs))
  })

  it.effect("reads the Engine's own score", () =>
    Effect.gen(function*() {
      const shipped = yield* readScore(completeReadScoreFile)
      assert.deepStrictEqual(shipped.models.map((model) => model.moment), ["bodyEnd", "1000", "2000"])
      assert.deepStrictEqual(shipped.models.map((model) => model.trees.length), [200, 200, 200])
      assert.strictEqual(new Set(shipped.inputs).size, shipped.inputs.length)
    }).pipe(Effect.provide(NodeServices.layer)))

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
        {
          ...score,
          models: [{
            ...first!,
            trees: [{
              ...looping,
              feature: [0, 0],
              threshold: [0, 0],
              defaultLeft: [1, 1],
              missing: [0, 0],
              left: [1, -2],
              right: [-1, 0],
              leaf: [0, 1, 2]
            }]
          }]
        },
        {
          ...score,
          models: [{
            ...first!,
            trees: [{
              ...looping,
              feature: [0, 0, 0],
              threshold: [0, 0, 0],
              defaultLeft: [1, 1, 1],
              missing: [0, 0, 0],
              left: [1, -2, -3],
              right: [1, -1, -4],
              leaf: [0, 1, 2, 3]
            }]
          }]
        },
        // A node no branch reaches.
        {
          ...score,
          models: [{
            ...first!,
            trees: [{
              ...looping,
              feature: [0, 0],
              threshold: [0, 0],
              defaultLeft: [1, 1],
              missing: [0, 0],
              left: [-1, -2],
              right: [-3, -1],
              leaf: [0, 1, 2]
            }]
          }]
        },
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

  it.effect("refuses a score whose tree names an input it does not have", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const [first, ...others] = score.models
      const [tree, ...trees] = first!.trees
      const broken = {
        ...score,
        models: [{ ...first!, trees: [{ ...tree!, feature: [99, ...tree!.feature.slice(1)] }, ...trees] }, ...others]
      }
      const file = `${folder}/score.json`
      yield* fs.writeFileString(file, JSON.stringify(broken))
      const error = yield* Effect.flip(readScore(file))
      assert.strictEqual(error._tag, "UnreadableScore")
      assert.include(error.reason, "cannot be walked")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
