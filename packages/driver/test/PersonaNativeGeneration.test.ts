// SPDX-License-Identifier: AGPL-3.0-only
import { assert, it } from "@effect/vitest"
import { Persona } from "@xrio/contract"
import { Effect, Schema } from "effect"
import { readFileSync } from "node:fs"
import { generatePersonaNative } from "../scripts/PersonaNativeGeneration.ts"

it.effect("refuses unbounded native string patterns instead of narrowing their meaning", () =>
  Effect.gen(function*() {
    const definition = Schema.Struct({ value: Schema.String.check(Schema.isPattern(/^[a-z]+$/)) })
    const error = yield* Effect.flip(generatePersonaNative(definition))
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.path, "/value")
    assert.include(error.construct, "unbounded")
  }))

it.effect.each<readonly [Schema.Top, string]>([
  [Schema.String, "finite anchored"],
  [Schema.String.check(Schema.isPattern(/a{1,2}/)), "whole-string"],
  [Schema.String.check(Schema.isPattern(/^a|b$/)), "complete expression"],
  [Schema.String.check(Schema.isPattern(new RegExp("^[]$"))), "empty native"],
  [Schema.String.check(Schema.isPattern(/^a{1001}$/)), "count limit"],
  [Schema.String.check(Schema.isPattern(/^a{01,02}$/)), "canonical"],
  [Schema.String.check(Schema.isPattern(/^(a{100}){100}$/)), "expanded operations"],
  [Schema.String.check(Schema.isPattern(/^a{1,}$/)), "unbounded"],
  [Schema.Literal("\u00e9"), "ASCII"],
  [Schema.Struct({ class: Schema.Boolean }), "identifier"],
  [Schema.Struct({ aBC: Schema.Boolean, aBc: Schema.Boolean }), "collision"],
  [Schema.Struct({ "with-dash": Schema.Boolean }), "identifier"],
  [Schema.String.check(Schema.isPattern(new RegExp(`^${"(".repeat(33)}a${")".repeat(33)}$`))), "nested groups"]
])("rejects unsupported native semantics %s", ([definition, construct]) =>
  Effect.gen(function*() {
    const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.construct, construct)
  }))

it.effect("keeps committed native artifacts synchronized and deterministic", () =>
  Effect.gen(function*() {
    const artifacts = yield* generatePersonaNative(Persona)
    assert.deepStrictEqual(yield* generatePersonaNative(Persona), artifacts)
    assert.strictEqual(
      readFileSync(new URL("../../../browser/xrio/common/persona.h", import.meta.url), "utf8"),
      artifacts.header
    )
    assert.strictEqual(
      readFileSync(new URL("../../../browser/xrio/common/persona.cc", import.meta.url), "utf8"),
      artifacts.source
    )
  }))

it.effect.each(["^(a{600}){2}$", "^(?:a{400}){3}$", "^(?:a{20}){60}$"])(
  "rejects nested repetition products that RE2 cannot compile: %s",
  (pattern) =>
    Effect.gen(function*() {
      const error = yield* generatePersonaNative(Schema.String.check(Schema.isPattern(new RegExp(pattern)))).pipe(
        Effect.flip
      )
      assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
      assert.include(error.construct, "nested repetition")
    })
)

const wrapped = (definition: Schema.Top, levels: number): Schema.Top => {
  let result = definition
  for (let level = 0; level < levels; level++) result = Schema.Struct({ next: result })
  return result
}

it.effect("checks the complete depth when a previously compiled reference is reused", () =>
  Effect.gen(function*() {
    const shared = wrapped(Schema.Boolean, 36).annotate({ identifier: "sharedDeep" })
    const definition = Schema.Struct({ early: shared, later: wrapped(shared, 35) })
    const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.construct, "64 levels")
  }))

it.effect("admits cached references at the reachable depth limit", () =>
  Effect.gen(function*() {
    const shared = wrapped(Schema.Boolean, 36).annotate({ identifier: "sharedDeep" })
    yield* generatePersonaNative(Schema.Struct({ early: shared, later: wrapped(shared, 26) }))
  }))

it.effect("refuses a cached reference one level above the reachable depth limit", () =>
  Effect.gen(function*() {
    const shared = wrapped(Schema.Boolean, 36).annotate({ identifier: "sharedDeep" })
    const error = yield* generatePersonaNative(Schema.Struct({ early: shared, later: wrapped(shared, 27) })).pipe(
      Effect.flip
    )
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.path, "/later/")
    assert.include(error.construct, "64 levels")
  }))

it.effect.prop("admits generated finite ASCII definitions without changing their identity", [
  Schema.String.check(Schema.isPattern(/^[a-z0-9]{1,16}$/)),
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))
], ([literal, count]) =>
  Effect.gen(function*() {
    const definition = Schema.String.check(Schema.isPattern(new RegExp(`^(?:${literal}|[a-z]){0,${count}}$`)))
    const first = yield* generatePersonaNative(definition)
    assert.deepStrictEqual(yield* generatePersonaNative(definition), first)
  }))
