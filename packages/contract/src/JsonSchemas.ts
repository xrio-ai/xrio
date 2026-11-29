// SPDX-License-Identifier: MIT
import { type JsonSchema, Record, Schema } from "effect"

/** Whether `node` is a JSON Schema, an object of the document's. */
const isSchema = (node: unknown): node is JsonSchema.JsonSchema =>
  typeof node === "object" && node !== null && !Array.isArray(node)

/** Whether `node` is `{ "type": "null" }` alone, as Effect writes `undefined`. */
const isNullAlone = (node: unknown) => isSchema(node) && Object.keys(node).length === 1 && node["type"] === "null"

/** The schema a `$ref` names within a document, none for one it does not hold. */
export type Resolve = (ref: string) => unknown

/**
 * A property's schema without the `null` Effect 4.1.4 writes for the
 * `undefined` a decoding default takes: `anyOf` of the field's schema and
 * `{ "type": "null" }`, for a field whose schema, or the schema its `$ref`
 * names (`resolve`), has a `default`. A request is JSON, which carries no
 * `undefined`, and the contract's decoders refuse `null` there, so a document
 * gives such a field as optional and not nullable. A field that takes `null`,
 * as `referer`, has no default, and keeps its `null`.
 */
export const withoutUndefined = (property: unknown, resolve: Resolve): unknown => {
  if (!isSchema(property)) return property
  const members = property["anyOf"]
  if (!Array.isArray(members) || members.length !== 2) return property
  const field = members.find((member) => !isNullAlone(member))
  if (!isSchema(field) || !members.some(isNullAlone)) return property
  const ref = field["$ref"]
  const target = typeof ref === "string" ? resolve(ref) : undefined
  if (!("default" in field) && !(isSchema(target) && "default" in target)) return property
  const { anyOf: _members, ...rest } = property
  return { ...field, ...rest }
}

/** `node` and every schema within it, each property `withoutUndefined`. */
export const withoutUndefinedWithin = (node: unknown, resolve: Resolve): unknown => {
  if (Array.isArray(node)) return node.map((each) => withoutUndefinedWithin(each, resolve))
  if (!isSchema(node)) return node
  const out = Record.map(node, (each) => withoutUndefinedWithin(each, resolve))
  const properties = out["properties"]
  return isSchema(properties)
    ? { ...out, properties: Record.map(properties, (property) => withoutUndefined(property, resolve)) }
    : out
}

/** Where a JSON Schema document of Effect's puts the schemas it names. */
const definitionsPrefix = "#/$defs/"

/**
 * The JSON Schema of what `schema` takes, as a tool of an agent-facing
 * interface gives its arguments: a field it does not declare refused
 * (`additionalProperties: false`), as the contract's decoders refuse one; its
 * root written in place, as the Model Context Protocol asks of a tool's
 * input, and every schema it names under `$defs`; and each field with a
 * decoding default given as optional, not nullable (`withoutUndefined`).
 */
export const argumentsJsonSchema = (schema: Schema.Top): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
  const resolve: Resolve = (ref) =>
    ref.startsWith(definitionsPrefix) ? document.definitions[ref.slice(definitionsPrefix.length)] : undefined
  const ref = document.schema["$ref"]
  const root = typeof ref === "string" ? resolve(ref) ?? document.schema : document.schema
  // A schema named alone, as the Retry Rules' are, can be a defaulted field's whole schema, written as one property is.
  const definitions = Record.map(
    document.definitions,
    (each) => withoutUndefined(withoutUndefinedWithin(each, resolve), resolve)
  )
  const written = withoutUndefinedWithin(root, resolve)
  return {
    ...(isSchema(written) ? written : {}),
    ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions })
  }
}
