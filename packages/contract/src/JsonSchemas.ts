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

/** The keywords of a JSON Schema whose value lists schemas a value may match, each of which may declare its keys. */
const memberKeywords = ["anyOf", "oneOf", "allOf"]

/**
 * Whether `document`, a JSON Schema of a request, as `argumentsJsonSchema`
 * writes one, declares `key` in the object at `path`: the steps from the
 * request's top, `[]` for the top itself, each a property's name or an
 * array's place. It follows each `$ref` to the document's `$defs`, and each
 * member of `anyOf`, `oneOf` and `allOf`. A key is taken as declared at a
 * place if any member of the union there declares it, whichever member the
 * value is: so a refusal names `selector` beside a wait condition of
 * `time`, which only another condition declares, as a key the request
 * should not hold there. What it names is then a word of the contract, read
 * from the contract and never from the request, and naming it tells the
 * caller which field to take out. A key a schema matches by pattern, or
 * takes as a record's, is the caller's text, and not declared. A decoder
 * given it (`requestDecoder`) names a key a refusal meets only where the
 * request's schema declares it.
 */
export const declaredAt = (document: JsonSchema.JsonSchema) => {
  const definitions = isSchema(document["$defs"]) ? document["$defs"] : {}
  /** `node`, with the schema its `$ref` names and every member of its unions, each once. */
  const expand = (node: unknown, seen: Set<unknown> = new Set()): Array<JsonSchema.JsonSchema> => {
    if (!isSchema(node) || seen.has(node)) return []
    seen.add(node)
    const ref = node["$ref"]
    const target = typeof ref === "string" && ref.startsWith(definitionsPrefix)
      ? definitions[ref.slice(definitionsPrefix.length)]
      : undefined
    const members = memberKeywords.flatMap((keyword) => {
      const list = node[keyword]
      return Array.isArray(list) ? list : []
    })
    return [node, ...expand(target, seen), ...members.flatMap((member) => expand(member, seen))]
  }
  /** The schemas of what `nodes` hold at `step`: a property by its name, or an array's item by its place. */
  const within = (nodes: ReadonlyArray<JsonSchema.JsonSchema>, step: PropertyKey) =>
    nodes.flatMap((node) => {
      if (typeof step === "number") {
        const prefix = node["prefixItems"]
        const item = Array.isArray(prefix) && step < prefix.length ? prefix[step] : node["items"]
        return expand(item)
      }
      const properties = node["properties"]
      return typeof step === "string" && isSchema(properties) && Object.hasOwn(properties, step)
        ? expand(properties[step])
        : []
    })
  return (path: ReadonlyArray<PropertyKey>, key: string): boolean =>
    path.reduce(within, expand(document)).some((node) => {
      const properties = node["properties"]
      return isSchema(properties) && Object.hasOwn(properties, key)
    })
}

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
