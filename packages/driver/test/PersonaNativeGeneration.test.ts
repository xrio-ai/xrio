// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Persona } from "xrio-contract"
import { GeneratedFileMismatch } from "../scripts/GeneratedFiles.ts"
import { nativePattern } from "../scripts/NativePattern.ts"
import { generatePersonaNative, runPersonaGeneration } from "../scripts/PersonaNativeGeneration.ts"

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

it.effect("names each struct after its place in the schema, with branches of the same fields merged", () =>
  Effect.gen(function*() {
    const { header } = yield* generatePersonaNative(Persona)
    for (const name of ["PersonaOperatingSystem", "PersonaHardware", "PersonaDisplay", "PersonaInput", "Persona"]) {
      assert.strictEqual(header.split(`struct ${name} {`).length - 1, 1, name)
    }
    assert.notMatch(header, /PersonaObject|PersonaUnion|persona_generated/)
  }))

it.effect("uses a declared type name instead of the derived one", () =>
  Effect.gen(function*() {
    const inner = Schema.Struct({ ready: Schema.Boolean }).annotate({ identifier: "PersonaReadiness" })
    const { header } = yield* generatePersonaNative(Schema.Struct({ state: inner }))
    assert.include(header, "struct PersonaReadiness {")
    assert.notInclude(header, "struct PersonaState {")
  }))

it.effect("gives a declared union of different types a name of its own", () =>
  Effect.gen(function*() {
    const level = Schema.Union([Schema.Boolean, Schema.Null]).annotate({ identifier: "PersonaLevel" })
    const { header } = yield* generatePersonaNative(Schema.Struct({ level, other: Schema.NullOr(Schema.Boolean) }))
    assert.include(header, "using PersonaLevel = std::variant<bool, std::monostate>;")
    assert.include(header, "std::variant<bool, std::monostate> other{};")
  }))

it.effect("generates a vector for a bounded list and names its struct items after the list", () =>
  Effect.gen(function*() {
    const text = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ()-]{1,64}$/))
    const { header, source } = yield* generatePersonaNative(Schema.Struct({
      families: Schema.Array(text).check(Schema.isMaxLength(512), Schema.isUnique()),
      voices: Schema.Array(Schema.Struct({ name: text, local: Schema.Boolean })).check(Schema.isMaxLength(64))
    }))
    assert.include(header, "#include <vector>")
    assert.include(header, "std::vector<std::string> families{};")
    assert.include(header, "struct PersonaVoicesItem {")
    assert.include(header, "std::vector<PersonaVoicesItem> voices{};")
    assert.include(source, "Expected a list")
    assert.include(source, "list.size() < 0 || list.size() > 512")
    assert.include(source, "The list repeats an item")
  }))

it.effect("reads a list's bounds from a group of checks", () =>
  Effect.gen(function*() {
    const { source } = yield* generatePersonaNative(
      Schema.Struct({ flags: Schema.Array(Schema.Boolean).check(Schema.isMaxLength(3).and(Schema.isMinLength(1))) })
    )
    assert.include(source, "list.size() < 1 || list.size() > 3")
  }))

it.effect("adds list support to the generated code only when a list is declared", () =>
  Effect.gen(function*() {
    const withoutLists = yield* generatePersonaNative(Schema.Struct({ flag: Schema.Boolean }))
    assert.notInclude(withoutLists.header, "<vector>")
    assert.notInclude(withoutLists.source, "string_number_conversions")
    const withLists = yield* generatePersonaNative(Persona)
    assert.include(withLists.header, "<vector>")
    assert.include(withLists.source, "string_number_conversions")
  }))

it.effect("refuses union branches that hold different fields under one name", () =>
  Effect.gen(function*() {
    const definition = Schema.Struct({
      pick: Schema.Union([Schema.Struct({ a: Schema.Boolean }), Schema.Struct({ b: Schema.Boolean })])
    })
    const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.construct, "PersonaPick would name two different types")
  }))

it.effect("refuses to merge branches whose fields differ only in their JSON names", () =>
  Effect.gen(function*() {
    const definition = Schema.Struct({
      pick: Schema.Union([Schema.Struct({ aBC: Schema.Boolean }), Schema.Struct({ aBc: Schema.Boolean })])
    })
    const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
    assert.include(error.construct, "PersonaPick would name two different types")
  }))

it.effect.each<readonly [string, Schema.Top]>([
  [
    "a struct and a declared union",
    Schema.Struct({
      foo: Schema.Struct({ ready: Schema.Boolean }),
      other: Schema.Union([Schema.Boolean, Schema.Null]).annotate({ identifier: "PersonaFoo" })
    })
  ],
  ["a struct and the decoding error", Schema.Struct({ validationError: Schema.Struct({ ready: Schema.Boolean }) })]
])("refuses one native type name for %s", ([, definition]) =>
  Effect.gen(function*() {
    const error = yield* generatePersonaNative(definition).pipe(Effect.flip)
    assert.strictEqual(error._tag, "UnsupportedPersonaSchema")
    assert.include(error.construct, "would name two different types")
  }))

it.effect.each<readonly [Schema.Top, string]>([
  [Schema.Boolean, "using Persona = bool;"],
  [Schema.Union([Schema.Boolean, Schema.Null]), "using Persona = std::variant<bool, std::monostate>;"],
  [Schema.Struct({ ready: Schema.Boolean }).annotate({ identifier: "PersonaReady" }), "using Persona = PersonaReady;"]
])("names the root Persona when its own type is %s", ([definition, alias]) =>
  Effect.gen(function*() {
    const { header } = yield* generatePersonaNative(definition)
    assert.include(header, alias)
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

it.effect.each<readonly [string, string, number]>([
  ["^[a-z]{0,4}$", "^[a-z]{0,4}$", 4],
  ["^[À-ɏ]{0,4}$", "^[\\x{C0}-\\x{24F}]{0,4}$", 8],
  ["^Bokmål$", "^Bokm\\x{E5}l$", 7],
  ["^[a-zÀ]€$", "^[a-z\\x{C0}]\\x{20AC}$", 5]
])("writes %s for RE2 in ASCII, bounding it in UTF-8 bytes", ([source, re2, bytes]) =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* nativePattern(source, "$"), { source: re2, maximumBytes: bytes })
  }))

it.effect("refuses a class range that spans the surrogates", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(nativePattern("^[\uD7FF-\uE000]{2}$", "$"))
    assert.include(error.construct, "surrogates")
  }))

it.effect.each(["^\u{1F600}$", "^a\u0085$", "^\u0007$", "^\uFFFE$"])(
  "refuses a pattern with a character outside the printable Basic Multilingual Plane: %j",
  (source) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(nativePattern(source, "$"))
      assert.include(error.construct, "Basic Multilingual Plane")
    })
)

const committedDirectory = fileURLToPath(new URL("../../../browser/xrio/common/", import.meta.url))

/**
 * A copy of the committed `persona.h` and `persona.cc` in a folder of the test's own, with `edit` applied to
 * the copy of `file`, so that a case can change either without touching the repository.
 */
const copyOfNativeDefinition = Effect.fn("copyOfNativeDefinition")(function*(
  file: "persona.h" | "persona.cc",
  edit: (text: string) => string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-persona-" })
  for (const name of ["persona.h", "persona.cc"]) {
    const text = yield* fileSystem.readFileString(path.join(committedDirectory, name))
    if (name === file && edit(text) === text) return yield* Effect.die(`the edit of ${file} changed nothing`)
    yield* fileSystem.writeFileString(path.join(directory, name), name === file ? edit(text) : text)
  }
  return { directory, output: path.join(directory, file) }
})

layer(NodeServices.layer, { excludeTestServices: true })("runPersonaGeneration", (it) => {
  it.effect("finds the committed native definition equal to what the Persona schema generates", () =>
    runPersonaGeneration(["--check"], committedDirectory))

  it.effect.each(
    [
      // Read as text, the file would lose the mark and equal what the generator writes.
      ["a byte order mark in persona.h", "persona.h", (text: string) => `\uFEFF${text}`],
      ["a byte order mark in persona.cc", "persona.cc", (text: string) => `\uFEFF${text}`],
      [
        "persona.cc's license line",
        "persona.cc",
        (text: string) =>
          text.replace("// SPDX-License-Identifier: AGPL-3.0-only\n", "// SPDX-License-Identifier: MIT\n")
      ]
    ] as const
  )("with --check, fails on %s and writes nothing", ([, file, edit]) =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, output } = yield* copyOfNativeDefinition(file, edit)
      const before = yield* fileSystem.readFile(output)
      const error = yield* Effect.flip(runPersonaGeneration(["--check"], directory))
      assert.instanceOf(error, GeneratedFileMismatch)
      assert.strictEqual(error.path, output)
      assert.include(error.message, "generate:persona")
      assert.deepStrictEqual(yield* fileSystem.readFile(output), before)
    }))

  it.effect("without --check, writes the native definition the Persona schema generates", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { directory } = yield* copyOfNativeDefinition("persona.h", (text) => `${text}// edited\n`)
      yield* runPersonaGeneration([], directory)
      for (const name of ["persona.h", "persona.cc"]) {
        assert.deepStrictEqual(
          yield* fileSystem.readFile(path.join(directory, name)),
          yield* fileSystem.readFile(path.join(committedDirectory, name))
        )
      }
    }))

  it.effect("without --check, makes the folder of the native definition when it is missing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = path.join(yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-persona-" }), "common")
      yield* runPersonaGeneration([], directory)
      for (const name of ["persona.h", "persona.cc"]) {
        assert.deepStrictEqual(
          yield* fileSystem.readFile(path.join(directory, name)),
          yield* fileSystem.readFile(path.join(committedDirectory, name))
        )
      }
    }))

  it.effect("refuses any argument but --check, and writes nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const { directory, output } = yield* copyOfNativeDefinition("persona.h", (text) => `${text}// edited\n`)
      const edited = yield* fileSystem.readFile(output)
      for (const argumentsValues of [["--chek"], ["--check", "--check"]]) {
        assert.instanceOf(yield* Effect.flip(runPersonaGeneration(argumentsValues, directory)), Schema.SchemaError)
      }
      assert.deepStrictEqual(yield* fileSystem.readFile(output), edited)
    }))
})
