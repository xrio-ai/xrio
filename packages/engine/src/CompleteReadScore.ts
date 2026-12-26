// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The score that decides whether `auto` may return a page's read before the
 * browser's read of it is in (`FetcherOptions.completeReadsInAuto`): how
 * sure the Engine is that the read holds the page, from what it holds at the
 * moment it decides.
 *
 * The score is gradient-boosted trees, fitted on pairs of reads of real
 * pages: the early read, and a browser's read of the same page in the same
 * minute. Each moment at which a read may be returned has a model of its own,
 * a sum of trees over named inputs (`CompleteReadInputs`), and a threshold. A
 * read is returned at a moment only when its model's score there is at least
 * that threshold. Below it, the browser reads on. The three moments'
 * thresholds were set for at least 99% of the reads returned early to hold at
 * least half of the browser's read: measured on 2026-12-21 on 3,402 pages of
 * sites the score was not fitted on, 99.28% of the reads they decided to
 * return early did (1,101 of 1,109; 95% interval 98.58% to 99.63%). The
 * body-end model's thresholds at each level (`BodyEndLevel`) are set for
 * other shares, each measured apart. A second look (`SecondLookModel`)
 * scores a page the body's end at a level did not return once more, about
 * half a second after the body's end, from what the page showed by then.
 *
 * The trees are data, in the file `completeReadScoreFile` names, read once
 * when the Engine starts with the switch on. They are walked here as the
 * trainer walks them, so that a page's score is the trainer's within 1e-9,
 * though not always to the last bit, and the same every time for the same
 * inputs.
 */
import { Effect, FileSystem, Schema } from "effect"
import type { EarlyReadRecord } from "./Playbook.ts"

/**
 * One tree, as arrays indexed by internal node: node `j` splits on input
 * `feature[j]` at `threshold[j]`; `missing[j]` says how a missing value is
 * recognized there (0 never, 1 as zero, 2 as NaN) and `defaultLeft[j]`
 * (1 or 0) where it goes; `left[j]` and `right[j]` are the next node's index
 * when at least 0, and otherwise the leaf `~n`. A tree with no internal node
 * is its one leaf.
 */
const ScoreTree = Schema.Struct({
  feature: Schema.Array(Schema.Int),
  threshold: Schema.Array(Schema.Finite),
  defaultLeft: Schema.Array(Schema.Literals([0, 1])),
  missing: Schema.Array(Schema.Literals([0, 1, 2])),
  left: Schema.Array(Schema.Int),
  right: Schema.Array(Schema.Int),
  leaf: Schema.Array(Schema.Finite)
})
type ScoreTree = typeof ScoreTree.Type

/**
 * The moments a read may be returned at, in order: the main document's body
 * end, and the reads of the page's DOM about 1,000 and 2,000 ms after it.
 */
export const ScoreMoment = Schema.Literals(["bodyEnd", "1000", "2000"])
export type ScoreMoment = typeof ScoreMoment.Type

/**
 * The model of one moment: its trees, whose leaves are summed, and the score
 * at or over which the read is returned there.
 */
export const ScoreModel = Schema.Struct({
  moment: ScoreMoment,
  trees: Schema.Array(ScoreTree),
  threshold: Schema.Finite
})
export type ScoreModel = typeof ScoreModel.Type

/**
 * How sure the score must be for a read of a page's main document to be
 * returned at its body's end, when that is the only moment it decides at
 * (`FetcherOptions.completeReadsInAuto`), strictest first in the Engine's
 * own score, which a score given in its place need not keep: each a threshold
 * of the body-end model of its own. A stricter level's threshold is higher,
 * so it returns a part of the reads a looser one returns, those the score is
 * surer of.
 */
export const BodyEndLevel = Schema.Literals(["strict", "high", "balanced", "eager"])
export type BodyEndLevel = typeof BodyEndLevel.Type

/**
 * The levels a second look decides at (`SecondLookModel`): those of the
 * body's end (`BodyEndLevel`) but `strict`, for which no second look was
 * found that kept its share.
 */
export const SecondLookLevel = Schema.Literals(["high", "balanced", "eager"])
export type SecondLookLevel = typeof SecondLookLevel.Type

/**
 * The model of a second look, which scores a page the body's end did not
 * return at a level once more, about 500 ms after the body's end, from the
 * page's requests, metrics, layout and load events by then and a read of
 * its HTML then, set against its served document: its trees, over the
 * score's inputs as the moments' models' are, and the score at or over which
 * the served document's read is returned at each level it has.
 */
export const SecondLookModel = Schema.Struct({
  trees: Schema.Array(ScoreTree),
  levels: Schema.Record(SecondLookLevel, Schema.optionalKey(Schema.Finite))
})
export type SecondLookModel = typeof SecondLookModel.Type

/**
 * The inputs a Site's Playbook gives the memory models (`MemoryModels`), from
 * how its earlier pages' early reads held (`Playbook.EarlyReadRecord`): how
 * many pages were scored there and how many have a known coverage; of
 * those, the share that held half; and their mean and lowest coverage.
 */
export const memoryInputNames = [
  "m_scored",
  "m_known",
  "m_held_share",
  "m_coverage_mean",
  "m_coverage_lowest"
] as const

/**
 * The memory inputs of a Site's early reads (`memoryInputNames`), or none
 * when none of its pages has a known coverage: the memory models decide
 * only a page whose Site has taught them something.
 */
export const memoryInputsOf = (record: EarlyReadRecord | undefined): Record<string, number> | undefined =>
  record?.coverage === undefined ? undefined : {
    m_scored: record.scored,
    m_known: record.known,
    m_held_share: record.held / record.known,
    m_coverage_mean: record.coverage.mean,
    m_coverage_lowest: record.coverage.lowest
  }

/**
 * A memory model: its trees, over the memory models' inputs, and the score
 * at or over which the served document's read is returned at each level it
 * has.
 */
const MemoryModel = Schema.Struct({
  trees: Schema.Array(ScoreTree),
  levels: Schema.Record(BodyEndLevel, Schema.optionalKey(Schema.Finite))
})

/**
 * The models that decide a page whose Site's earlier pages taught how their
 * early reads held (`memoryInputsOf`), in place of the body-end model's
 * levels and the second look's: the names of the inputs their trees read,
 * in order, the score's own and `memoryInputNames` among them; the body-end
 * model with memory; and the second look with memory, if there is one,
 * which reads the body-end model's own score, as the second look does.
 */
export const MemoryModels = Schema.Struct({
  inputs: Schema.Array(Schema.String),
  bodyEnd: MemoryModel,
  secondLook: Schema.optionalKey(MemoryModel)
})
export type MemoryModels = typeof MemoryModels.Type

/**
 * The whole score: the names of the inputs its trees read, in order, a
 * model for each moment, in order, the body-end model's threshold at each
 * level it has (`BodyEndLevel`), for a score that decides at the body's end
 * alone, the model of a second look after it, if it has one
 * (`SecondLookModel`), and the models that decide with a Site's memory, if
 * it has them (`MemoryModels`).
 */
export const CompleteReadScore = Schema.Struct({
  inputs: Schema.Array(Schema.String),
  models: Schema.Array(ScoreModel),
  levels: Schema.optionalKey(Schema.Record(BodyEndLevel, Schema.optionalKey(Schema.Finite))),
  secondLook: Schema.optionalKey(SecondLookModel),
  memory: Schema.optionalKey(MemoryModels)
})
export type CompleteReadScore = typeof CompleteReadScore.Type

/** The score's file could not be read, or is not a score. */
export class UnreadableScore extends Schema.TaggedError<UnreadableScore>()("UnreadableScore", {
  reason: Schema.String
}) {}

const missingAsZero = 1
const missingAsNaN = 2
// The bound under which the trainer takes a value for zero, a 32-bit float's.
const zero = 1.0000000180025095e-35

/**
 * The leaf `tree` gives `values`, walked as the trainer walks a numerical
 * split: a NaN where the split has no branch for NaN counts as 0; a missing
 * value takes the split's default side; any other value goes left when it is
 * at most the threshold.
 */
const leafOf = (tree: ScoreTree, values: Float64Array): number => {
  if (tree.feature.length === 0) return tree.leaf[0]!
  let node = 0
  for (;;) {
    const missing = tree.missing[node]!
    let value = values[tree.feature[node]!]!
    if (Number.isNaN(value) && missing !== missingAsNaN) value = 0
    const isMissing = (missing === missingAsZero && value >= -zero && value <= zero) ||
      (missing === missingAsNaN && Number.isNaN(value))
    const goesLeft = isMissing ? tree.defaultLeft[node] === 1 : value <= tree.threshold[node]!
    const next = goesLeft ? tree.left[node]! : tree.right[node]!
    if (next < 0) return tree.leaf[~next]!
    node = next
  }
}

/** A model's score: the sum of its trees' leaves, added in order. */
export const scoreOf = (model: { readonly trees: ReadonlyArray<ScoreTree> }, values: Float64Array): number => {
  let sum = 0
  for (const tree of model.trees) sum += leafOf(tree, values)
  return sum
}

/** The inputs in the score's order, one that is not given as NaN, which the trees read as missing. */
export const valuesOf = (score: CompleteReadScore, inputs: Readonly<Record<string, number>>): Float64Array =>
  Float64Array.from(score.inputs, (name) => inputs[name] ?? Number.NaN)

/**
 * Whether the read may be returned at `moment`: its model's score on
 * `inputs` reaches its threshold. A moment the score has no model for
 * returns nothing.
 */
export const returnsAt = (
  score: CompleteReadScore,
  moment: ScoreMoment,
  inputs: Readonly<Record<string, number>>
): boolean => scoreReaches(score, moment, (model) => model.threshold, inputs)

/**
 * Whether the read of a page's main document may be returned at its body's
 * end at `level`: the body-end model's score on `inputs` reaches the
 * level's threshold. A score with no body-end model, or no threshold at that
 * level, returns nothing.
 */
export const returnsAtBodyEndAt = (
  score: CompleteReadScore,
  level: BodyEndLevel,
  inputs: Readonly<Record<string, number>>
): boolean => scoreReaches(score, "bodyEnd", () => score.levels?.[level], inputs)

/**
 * The body-end model's score on `inputs`, which a second look reads among
 * its inputs, or none when the score has no body-end model.
 */
export const bodyEndScoreOf = (
  score: CompleteReadScore,
  inputs: Readonly<Record<string, number>>
): number | undefined => {
  const model = score.models.find((each) => each.moment === "bodyEnd")
  return model === undefined ? undefined : scoreOf(model, valuesOf(score, inputs))
}

/**
 * Whether the served document's read of a page may be returned at a second
 * look at `level` (`SecondLookModel`): the second look's score on `inputs`
 * reaches the level's threshold. A score with no second look, or no
 * threshold at that level, returns nothing.
 */
export const returnsAtSecondLookAt = (
  score: CompleteReadScore,
  level: SecondLookLevel,
  inputs: Readonly<Record<string, number>>
): boolean => {
  const look = score.secondLook
  const threshold = look?.levels[level]
  return look !== undefined && threshold !== undefined && scoreOf(look, valuesOf(score, inputs)) >= threshold
}

/**
 * Whether the served document's read of a page may be returned with its
 * Site's memory (`MemoryModels`) at `level`, at the body's end or at a
 * second look: that memory model's score on `inputs`, which hold the
 * memory's (`memoryInputsOf`), reaches the level's threshold. A score with
 * no such model, or no threshold at that level, returns nothing.
 */
export const returnsWithMemoryAt = (
  score: CompleteReadScore,
  at: "bodyEnd" | "secondLook",
  level: BodyEndLevel,
  inputs: Readonly<Record<string, number>>
): boolean => {
  const threshold = score.memory?.[at]?.levels[level]
  const value = memoryScoreOf(score, at, inputs)
  return threshold !== undefined && value !== undefined && value >= threshold
}

/**
 * A memory model's score on `inputs`, which hold the memory's
 * (`memoryInputsOf`), or none when the score has no such model. The body-end
 * model's is what the second look with memory reads as the document's score
 * (`doc_score`), as the second look reads the body-end model's.
 */
export const memoryScoreOf = (
  score: CompleteReadScore,
  at: "bodyEnd" | "secondLook",
  inputs: Readonly<Record<string, number>>
): number | undefined => {
  const memory = score.memory
  const model = memory?.[at]
  return memory === undefined || model === undefined
    ? undefined
    : scoreOf(model, Float64Array.from(memory.inputs, (name) => inputs[name] ?? Number.NaN))
}

/**
 * Whether the score of `moment`'s model on `inputs` reaches the threshold
 * `thresholdOf` gives it; never with no model there, or no threshold.
 */
const scoreReaches = (
  score: CompleteReadScore,
  moment: ScoreMoment,
  thresholdOf: (model: ScoreModel) => number | undefined,
  inputs: Readonly<Record<string, number>>
): boolean => {
  const model = score.models.find((each) => each.moment === moment)
  const threshold = model === undefined ? undefined : thresholdOf(model)
  return model !== undefined && threshold !== undefined && scoreOf(model, valuesOf(score, inputs)) >= threshold
}

/**
 * Why a tree of `score` cannot be walked, or none when every one can: its
 * arrays differ in length, or it names an input, a node or a leaf it does
 * not have, or its nodes are not one tree from node 0, each reached once,
 * as a node that leads back to one before it would be, whose walk never
 * ends.
 */
const brokenTreeOf = (score: CompleteReadScore): string | undefined => {
  const inputs = score.inputs.length
  const models = [
    ...score.models.map((model) => ({ name: `the ${model.moment} model`, trees: model.trees, inputs })),
    ...(score.secondLook === undefined ? [] : [{ name: "the second look", trees: score.secondLook.trees, inputs }]),
    ...(score.memory === undefined ? [] : [
      { name: "the body-end model with memory", trees: score.memory.bodyEnd.trees, inputs: score.memory.inputs.length },
      ...(score.memory.secondLook === undefined ? [] : [{
        name: "the second look with memory",
        trees: score.memory.secondLook.trees,
        inputs: score.memory.inputs.length
      }])
    ])
  ]
  for (const model of models) {
    for (const [index, tree] of model.trees.entries()) {
      const nodes = tree.feature.length
      const sameLength = [tree.threshold, tree.defaultLeft, tree.missing, tree.left, tree.right].every((array) =>
        array.length === nodes
      )
      const leaves = tree.leaf.length
      const reaches = (next: number) => next >= 0 ? next < nodes : ~next < leaves
      if (
        !sameLength || leaves !== (nodes === 0 ? 1 : nodes + 1) ||
        tree.feature.some((input) => input < 0 || input >= model.inputs) ||
        !tree.left.every(reaches) || !tree.right.every(reaches) || !isOneTree(tree)
      ) return `${model.name}'s tree ${index} cannot be walked`
    }
  }
  return undefined
}

/**
 * Whether every node of `tree`, whose children are all nodes or leaves it
 * has, is reached from node 0 once and once only, so that each walk passes
 * at most every node once.
 */
const isOneTree = (tree: ScoreTree): boolean => {
  const nodes = tree.feature.length
  if (nodes === 0) return true
  const reached = new Uint8Array(nodes)
  const next = [0]
  let count = 0
  for (let node = next.pop(); node !== undefined; node = next.pop()) {
    if (reached[node] === 1) return false
    reached[node] = 1
    count++
    for (const child of [tree.left[node]!, tree.right[node]!]) if (child >= 0) next.push(child)
  }
  return count === nodes
}

/**
 * A score whose every tree can be walked (`brokenTreeOf`), as `readScore`
 * and `checkScore` give one: the only score the Fetcher takes
 * (`FetcherOptions.completeReadScore`), so that whatever builds it, no page
 * is scored by a broken tree, nor by one whose walk would not end.
 */
const CheckedScore = CompleteReadScore.check(Schema.makeFilter(brokenTreeOf)).pipe(
  Schema.brand("CheckedScore")
)
export type CheckedScore = typeof CheckedScore.Type

const decodeText = Schema.decodeUnknownEffect(Schema.fromJsonString(CheckedScore), { onExcessProperty: "error" })
const decodeValue = Schema.decodeUnknownEffect(CheckedScore, { onExcessProperty: "error" })

/**
 * Reads the score from `file`, refusing one that is not a score, or whose
 * trees cannot be walked (`CheckedScore`).
 */
export const readScore = Effect.fn("CompleteReadScore.readScore")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(
    Effect.mapError((error) => new UnreadableScore({ reason: `${file}: ${error.message}` }))
  )
  return yield* decodeText(text).pipe(
    Effect.mapError((error) => new UnreadableScore({ reason: `${file}: ${error.message}` }))
  )
})

/**
 * Checks a score given as a value, `from` naming where it came from, as
 * `readScore` checks one it reads: refused unless it is a score whose every
 * tree can be walked (`CheckedScore`).
 */
export const checkScore = Effect.fn("CompleteReadScore.checkScore")(function*(given: unknown, from: string) {
  return yield* decodeValue(given).pipe(
    Effect.mapError((error) => new UnreadableScore({ reason: `${from}: ${error.message}` }))
  )
})
