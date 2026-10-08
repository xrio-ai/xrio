// SPDX-License-Identifier: MIT
import { Effect, type JsonSchema, Schema, type SchemaAST, SchemaRepresentation } from "effect"
import {
  personaDialectIdentity,
  PropertyRelations,
  propertyRelationsIdentity,
  propertyRelationsKeyword,
  propertyRelationsVocabulary
} from "./PropertyRelations.ts"

/** A construct or refinement cannot be translated without changing its meaning. */
export class UnsupportedPersonaSchema extends Schema.TaggedError<UnsupportedPersonaSchema>()(
  "UnsupportedPersonaSchema",
  { path: Schema.String, construct: Schema.String }
) {}

const unsupported = (path: string, construct: string) => Effect.fail(new UnsupportedPersonaSchema({ path, construct }))
const pointer = (value: string) => value.replaceAll("~", "~0").replaceAll("/", "~1")
const betweenPayload = Schema.Struct({ minimum: Schema.Finite, maximum: Schema.Finite })
const patternPayload = Schema.Struct({ source: Schema.String, flags: Schema.Literal("") })
// Lists are bounded like strings and numbers, so native decoding can bound them too.
const listLength = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4096 }))
const maxLengthPayload = Schema.Struct({ maxLength: listLength })
const minLengthPayload = Schema.Struct({ minLength: listLength })

/**
 * A character a pattern may hold: printable ASCII, or a character of the
 * Basic Multilingual Plane beyond the controls that is not a surrogate. Each
 * is one UTF-16 unit and one code point, so it means the same with and without
 * Unicode regex mode, and in a UTF-8 matcher such as RE2.
 */
const isPatternCharacter = (character: string): boolean => {
  const code = character.charCodeAt(0)
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xfffd && (code < 0xd800 || code > 0xdfff))
}

const supportsPattern = (source: string): boolean => {
  let inClass = false
  for (let index = 0; index < source.length; index++) {
    const character = source[index]
    if (character === undefined || !isPatternCharacter(character)) return false
    if (character === "\\") {
      if (source[++index] !== ".") return false
    } else if (character === "[") {
      if (inClass || source[index + 1] === "^") return false
      inClass = true
    } else if (character === "-" && inClass && source[index - 1] !== "[" && source[index + 1] !== "]") {
      // A range between two allowed characters can still span the surrogates,
      // which only some validators read as halves of one character.
      const from = source.charCodeAt(index - 1)
      const to = source.charCodeAt(index + 1)
      if (from < 0xd800 && to > 0xdfff) return false
    } else if (character === "]") {
      inClass = false
    } else if (character === "." && !inClass) {
      return false
    }
  }
  return !inClass
}

// Representation selects the encoded shape. Reject transformations before that
// selection can hide a decoding rule from the generated validator.
const inspectAst: (ast: SchemaAST.AST, path: string) => Effect.Effect<void, UnsupportedPersonaSchema> = Effect.fn(
  "PersonaGeneration.inspectAst"
)(function*(ast, path) {
  if (ast.encoding !== undefined) return yield* unsupported(path, "transformation")
  if (ast._tag === "Objects") {
    for (const property of ast.propertySignatures) {
      yield* inspectAst(property.type, `${path}/${pointer(String(property.name))}`)
    }
  } else if (ast._tag === "Arrays") {
    for (const item of ast.rest) yield* inspectAst(item, `${path}/items`)
  } else if (ast._tag === "Union") {
    for (const [index, branch] of ast.types.entries()) yield* inspectAst(branch, `${path}/anyOf/${index}`)
  } else if (ast._tag === "Suspend") {
    return yield* unsupported(path, "suspended or recursive schema")
  }
  return yield* Effect.void
})

const numericProperty = (
  node: SchemaRepresentation.Representation,
  references: SchemaRepresentation.References,
  visited: ReadonlySet<string> = new Set()
): boolean => {
  if (node._tag === "Reference") {
    const target = references[node.$ref]
    return Object.hasOwn(references, node.$ref) && target !== undefined && !visited.has(node.$ref) &&
      numericProperty(target, references, new Set([...visited, node.$ref]))
  }
  if (node._tag === "Number") return true
  if (node._tag === "Literal") return typeof node.literal === "number" && Number.isFinite(node.literal)
  return node._tag === "Union" && node.types.length > 0 &&
    node.types.every((branch) => numericProperty(branch, references, visited))
}

// A maximum length, given alone or inside a group of checks.
const boundsLength = (check: SchemaRepresentation.Check): boolean =>
  check._tag === "FilterGroup"
    ? check.checks.some(boundsLength)
    : check.representation?.id === "effect/schema/isMaxLength"

// A list of strings, numbers, booleans or literals of them.
const scalarItems = (node: SchemaRepresentation.Arrays, references: SchemaRepresentation.References): boolean => {
  const scalar = (item: SchemaRepresentation.Representation, visited: ReadonlySet<string>): boolean => {
    if (item._tag === "Reference") {
      const target = references[item.$ref]
      return target !== undefined && !visited.has(item.$ref) && scalar(target, new Set([...visited, item.$ref]))
    }
    if (item._tag === "Union") return item.types.every((branch) => scalar(branch, visited))
    return item._tag === "String" || item._tag === "Number" || item._tag === "Boolean" || item._tag === "Literal"
  }
  return node.rest.every((item) => scalar(item, new Set()))
}

const compileCheck: (
  check: SchemaRepresentation.Check,
  node: SchemaRepresentation.Representation,
  path: string,
  references: SchemaRepresentation.References
) => Effect.Effect<JsonSchema.JsonSchema, UnsupportedPersonaSchema> = Effect.fn("PersonaGeneration.compileCheck")(
  function*(check, node, path, references) {
    if (check._tag === "FilterGroup") {
      if (check.representation !== undefined) return yield* unsupported(path, "opaque filter group")
      return {
        allOf: yield* Effect.forEach(
          check.checks,
          (child, index) => compileCheck(child, node, `${path}/${index}`, references)
        )
      }
    }
    const representation = check.representation
    if (representation === undefined) return yield* unsupported(path, "opaque refinement without representation")
    if ((representation.schemas?.length ?? 0) > 0) return yield* unsupported(path, "refinement schema dependencies")
    const decodePayload = <T>(decoder: Schema.Decoder<T>) =>
      Schema.decodeUnknownEffect(decoder, { onExcessProperty: "error" })(representation.payload).pipe(
        Effect.mapError(() => new UnsupportedPersonaSchema({ path, construct: `invalid ${representation.id} payload` }))
      )
    switch (representation.id) {
      case "effect/schema/isInt":
        if (node._tag !== "Number" || representation.payload !== null) return yield* unsupported(path, "integer check")
        return { type: "integer" }
      case "effect/schema/isFinite":
        if (node._tag !== "Number" || representation.payload !== null) return yield* unsupported(path, "finite check")
        return {}
      case "effect/schema/isBetween": {
        if (node._tag !== "Number") return yield* unsupported(path, "numeric bounds on a non-number")
        const bounds = yield* decodePayload(betweenPayload)
        if (bounds.minimum > bounds.maximum) return yield* unsupported(path, "reversed numeric bounds")
        return { minimum: bounds.minimum, maximum: bounds.maximum }
      }
      case "effect/schema/isPattern": {
        if (node._tag !== "String") return yield* unsupported(path, "pattern on a non-string")
        const pattern = yield* decodePayload(patternPayload)
        // Positive classes and escaped dots of single-unit characters have the
        // same interpretation with and without Unicode regex mode. Wildcards
        // and negated classes can consume a surrogate pair differently in
        // another validator.
        if (!supportsPattern(pattern.source)) {
          return yield* unsupported(path, "pattern requires a supported expression")
        }
        yield* Effect.try({
          try: () => new RegExp(pattern.source),
          catch: () => new UnsupportedPersonaSchema({ path, construct: "invalid pattern expression" })
        })
        yield* Effect.try({
          try: () => new RegExp(pattern.source, "u"),
          catch: () => new UnsupportedPersonaSchema({ path, construct: "pattern incompatible with Unicode regex mode" })
        })
        return { pattern: pattern.source }
      }
      case "effect/schema/isMaxLength": {
        if (node._tag !== "Arrays") return yield* unsupported(path, "length bound on a non-list")
        return { maxItems: (yield* decodePayload(maxLengthPayload)).maxLength }
      }
      case "effect/schema/isMinLength": {
        if (node._tag !== "Arrays") return yield* unsupported(path, "length bound on a non-list")
        return { minItems: (yield* decodePayload(minLengthPayload)).minLength }
      }
      case "effect/schema/isUnique":
        // Effect compares items with its own equality, and JSON Schema compares
        // them structurally. The two agree only on plain values.
        if (node._tag !== "Arrays" || representation.payload !== null || !scalarItems(node, references)) {
          return yield* unsupported(path, "uniqueness of a list whose items are not plain values")
        }
        return { uniqueItems: true }
      case propertyRelationsIdentity: {
        if (node._tag !== "Objects") return yield* unsupported(path, "property relations on a non-object")
        const relations = yield* decodePayload(PropertyRelations)
        for (const relation of relations) {
          for (const name of [relation.left, relation.right]) {
            const property = node.propertySignatures.find((candidate) => candidate.name === name)
            if (property === undefined || property.isOptional || !numericProperty(property.type, references)) {
              return yield* unsupported(path, `relation requires a declared required numeric property: ${name}`)
            }
          }
        }
        return { xrioPropertyRelations: relations }
      }
      default:
        return yield* unsupported(path, representation.id)
    }
  }
)

const compileNode: (
  node: SchemaRepresentation.Representation,
  references: SchemaRepresentation.References,
  path: string
) => Effect.Effect<JsonSchema.JsonSchema, UnsupportedPersonaSchema> = Effect.fn("PersonaGeneration.compileNode")(
  function*(node, references, path) {
    let schema: JsonSchema.JsonSchema
    switch (node._tag) {
      case "Reference":
        if (!Object.hasOwn(references, node.$ref)) return yield* unsupported(path, "unresolved reference")
        return { $ref: `#/$defs/${encodeURIComponent(pointer(node.$ref))}` }
      case "Null":
        schema = { type: "null" }
        break
      case "String":
        schema = { type: "string" }
        break
      case "Boolean":
        schema = { type: "boolean" }
        break
      case "Number":
        schema = { type: "number" }
        break
      case "Literal":
        if (
          typeof node.literal !== "string" && typeof node.literal !== "boolean" &&
          !(typeof node.literal === "number" && Number.isFinite(node.literal))
        ) return yield* unsupported(path, "non-JSON literal")
        schema = { const: node.literal }
        break
      case "Union": {
        const branches = yield* Effect.forEach(
          node.types,
          (branch, index) => compileNode(branch, references, `${path}/anyOf/${index}`)
        )
        schema = node.options?.mode === "oneOf" ? { oneOf: branches } : { anyOf: branches }
        break
      }
      case "Arrays": {
        const [item, ...more] = node.rest
        if (node.elements.length > 0 || item === undefined || more.length > 0) {
          return yield* unsupported(path, "tuple: a list must have one item type")
        }
        if (!node.checks.some(boundsLength)) {
          return yield* unsupported(path, "unbounded list: bound it with Schema.isMaxLength")
        }
        schema = { type: "array", items: yield* compileNode(item, references, `${path}/items`) }
        break
      }
      case "Objects": {
        if (node.indexSignatures.length > 0) return yield* unsupported(path, "index signature")
        // Effect's empty struct accepts non-nullish values, including primitives
        // and objects with undeclared keys. A closed JSON object would narrow it.
        if (node.propertySignatures.length === 0) return yield* unsupported(path, "empty object semantics")
        const entries: Array<readonly [string, JsonSchema.JsonSchema]> = []
        const required: Array<string> = []
        for (const property of node.propertySignatures) {
          if (typeof property.name !== "string") return yield* unsupported(path, "non-string property name")
          entries.push([
            property.name,
            yield* compileNode(property.type, references, `${path}/${pointer(property.name)}`)
          ])
          if (!property.isOptional) required.push(property.name)
        }
        schema = { type: "object", properties: Object.fromEntries(entries), required, additionalProperties: false }
        break
      }
      default:
        return yield* unsupported(path, node._tag)
    }
    const checks = yield* Effect.forEach(
      node.checks,
      (check, index) => compileCheck(check, node, `${path}/checks/${index}`, references)
    )
    return checks.length === 0 ? schema : { ...schema, allOf: checks }
  }
)

/**
 * Generate exact, closed JSON validation for the currently supported Persona
 * subset. Unsupported constructs fail with their location instead of becoming
 * approximations. The returned dialect and vocabulary work entirely offline.
 * This does not generate C++ or compare an input with the running browser.
 */
export const generatePersonaJsonSchema = Effect.fn("PersonaGeneration.generateJsonSchema")(
  function*(schema: Schema.Top) {
    yield* inspectAst(schema.ast, "$")
    const document = yield* Effect.try({
      try: () => SchemaRepresentation.toRepresentation(schema.ast),
      catch: () => new UnsupportedPersonaSchema({ path: "$", construct: "unrepresentable schema" })
    })
    const root = yield* compileNode(document.representation, document.references, "$")
    const definitions = yield* Effect.forEach(
      Object.entries(document.references),
      ([name, node]) =>
        compileNode(node, document.references, `$/$defs/${pointer(name)}`).pipe(
          Effect.map((definition) => [name, definition])
        )
    )
    return {
      schema: {
        $comment: "SPDX-License-Identifier: MIT. Generated from the input Effect Schema.",
        $schema: personaDialectIdentity,
        ...root,
        $defs: Object.fromEntries(definitions)
      },
      dialect: {
        $comment: "SPDX-License-Identifier: MIT. Generated Persona validation dialect.",
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $id: personaDialectIdentity,
        $dynamicAnchor: "meta",
        $vocabulary: {
          "https://json-schema.org/draft/2020-12/vocab/core": true,
          "https://json-schema.org/draft/2020-12/vocab/applicator": true,
          "https://json-schema.org/draft/2020-12/vocab/validation": true,
          [propertyRelationsVocabulary]: true
        },
        allOf: [
          { $ref: "https://json-schema.org/draft/2020-12/schema" },
          { properties: { xrioPropertyRelations: propertyRelationsKeyword.metaSchema } }
        ]
      }
    }
  }
)
