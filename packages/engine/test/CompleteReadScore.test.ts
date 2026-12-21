// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import { CompleteReadScore, readScore, returnsAt, scoreOf, valuesOf } from "../src/CompleteReadScore.ts"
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
