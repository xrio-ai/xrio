// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { readFileSync } from "node:fs"
import {
  CompleteReadScore,
  readScore,
  returnsAt,
  type ScoreMoment,
  scoreOf,
  valuesOf
} from "../src/CompleteReadScore.ts"
import { completeReadScoreFile } from "../src/Files.ts"

interface Case {
  readonly inputs: Readonly<Record<string, number>>
  readonly scores: Readonly<Record<ScoreMoment, number>>
  readonly returns: Readonly<Record<ScoreMoment, boolean>>
}

/**
 * Two small models the trainer fitted on made-up numbers, one recognizing a
 * missing value as NaN and one as zero, and made-up inputs, some exactly at a
 * split's threshold, each with the score the trainer gives it at each moment.
 */
const fixture = JSON.parse(readFileSync(new URL("./CompleteReadScore.fixture.json", import.meta.url), "utf8")) as {
  readonly score: unknown
  readonly cases: ReadonlyArray<Case>
}
const score = Schema.decodeUnknownSync(CompleteReadScore)(fixture.score)

describe("CompleteReadScore", () => {
  it("gives the trainer's score for every input and moment", () => {
    for (const testCase of fixture.cases) {
      for (const model of score.models) {
        assert.isAtMost(
          Math.abs(scoreOf(model, valuesOf(score, testCase.inputs)) - testCase.scores[model.moment]),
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
      const broken = structuredClone(fixture.score) as { models: Array<{ trees: Array<{ feature: Array<number> }> }> }
      broken.models[0]!.trees[0]!.feature[0] = 99
      const file = `${folder}/score.json`
      yield* fs.writeFileString(file, JSON.stringify(broken))
      const error = yield* Effect.flip(readScore(file))
      assert.strictEqual(error._tag, "UnreadableScore")
      assert.include(error.reason, "cannot be walked")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
