// SPDX-License-Identifier: MIT
import { Option, Predicate, Schema, SchemaRepresentation } from "effect"

/** Persistent identity for the supported numeric property comparisons. */
export const propertyRelationsIdentity = "xrio/schema/propertyRelations/1"
/** Required JSON Schema vocabulary; its identifier does not initiate a request. */
export const propertyRelationsVocabulary = "https://xrio.com/schemas/vocabularies/property-relations/1"
/** Offline dialect identifier for exact Persona validation. */
export const personaDialectIdentity = "https://xrio.com/schemas/persona-core-dialect/1"

const propertyName = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9]*$/))
/** Declarative numeric comparisons shared by the schema and its generated outputs. */
export const PropertyRelations = Schema.Array(Schema.Struct({
  left: propertyName,
  operator: Schema.Literals(["atMost", "equal"]),
  right: propertyName
}))
export type PropertyRelations = typeof PropertyRelations.Type

const propertyRelationFailure = (relations: PropertyRelations, input: unknown): string | undefined => {
  if (!Predicate.isReadonlyObject(input)) return "Expected an object with numeric properties"
  for (const relation of relations) {
    if (!Object.hasOwn(input, relation.left) || !Object.hasOwn(input, relation.right)) {
      return `Expected declared numeric properties ${relation.left} and ${relation.right}`
    }
    const left = input[relation.left]
    const right = input[relation.right]
    if (typeof left !== "number" || typeof right !== "number" || !Number.isFinite(left) || !Number.isFinite(right)) {
      return `Expected finite numeric properties ${relation.left} and ${relation.right}`
    }
    if (relation.operator === "atMost" ? left > right : left !== right) {
      return `Expected ${relation.left} to ${relation.operator === "atMost" ? "be at most" : "equal"} ${relation.right}`
    }
  }
  return undefined
}

/** Reject missing, non-finite or contradictory numeric properties. */
export const matchesPropertyRelations = (relations: PropertyRelations, input: unknown): boolean =>
  propertyRelationFailure(relations, input) === undefined

/** Create the authoritative filter from the same rules emitted by the generator. */
export const propertyRelations = (relations: PropertyRelations) =>
  Schema.makeFilter(
    (input: unknown) => propertyRelationFailure(relations, input),
    { representation: { id: propertyRelationsIdentity, payload: relations } }
  )

/**
 * JSON Schema validator extension. Register with a Draft 2020-12 validator
 * before loading the supplied dialect. A validator must reject the dialect
 * unless it implements the required vocabulary.
 */
export const propertyRelationsKeyword = {
  keyword: "xrioPropertyRelations",
  type: "object" as const,
  schemaType: "array" as const,
  metaSchema: SchemaRepresentation.toJsonSchemaDocument(
    SchemaRepresentation.toRepresentation(PropertyRelations.ast),
    { onExcessProperty: "error" }
  ).schema,
  validate: (rules: unknown, input: unknown): boolean => {
    const decoded = Schema.decodeUnknownOption(PropertyRelations, { onExcessProperty: "error" })(rules)
    return Option.isSome(decoded) && matchesPropertyRelations(decoded.value, input)
  }
}
