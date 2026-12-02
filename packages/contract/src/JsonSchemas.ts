// SPDX-License-Identifier: MIT
import { Equal, JsonPointer, type JsonSchema, Record, Schema } from "effect"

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

/** The keywords whose value is a schema. */
const schemaKeywords = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties"
])

/** The keywords whose value is a list of schemas: `items` too, as draft 7 writes a tuple. */
const schemaListKeywords = new Set(["allOf", "anyOf", "items", "oneOf", "prefixItems"])

/** The keywords whose value maps names to schemas. */
const schemaMapKeywords = new Set(["$defs", "definitions", "dependentSchemas", "patternProperties", "properties"])

/**
 * `node`, a schema, with `step` applied to it and to every schema within it,
 * innermost first. It reaches a schema only where a keyword takes one, so a
 * value a keyword holds as it is, as `const`'s, `default`'s or `enum`'s, is
 * never read as a schema, whatever keys it has.
 */
const everySchema = (node: unknown, step: (schema: JsonSchema.JsonSchema) => unknown): unknown => {
  if (!isSchema(node)) return node
  const within = (value: unknown) => everySchema(value, step)
  const out = Record.map(node, (value, keyword) =>
    Array.isArray(value)
      ? schemaListKeywords.has(keyword) ? value.map(within) : value
      : schemaKeywords.has(keyword)
      ? within(value)
      : schemaMapKeywords.has(keyword) && isSchema(value)
      ? Record.map(value, within)
      : value)
  return step(out)
}

/** `node` and every schema within it, each property `withoutUndefined`. */
export const withoutUndefinedWithin = (node: unknown, resolve: Resolve): unknown =>
  everySchema(node, (schema) => {
    const properties = schema["properties"]
    return isSchema(properties)
      ? { ...schema, properties: Record.map(properties, (property) => withoutUndefined(property, resolve)) }
      : schema
  })

/**
 * `node` and every schema within it, each list's `prefixItems` left out
 * where every member of it is the list's `items`: Effect 4.1.4 writes a list
 * that may not be empty as its first item in `prefixItems`, the rest in
 * `items`, and `minItems: 1`. Draft 7 of JSON Schema has no `prefixItems`,
 * and reads `items` as every item's schema, so a strict reader of draft 7
 * refuses the whole schema, and a lenient one passes the keyword over. Where
 * every item has the same schema, `items` alone says what both keywords said,
 * in draft 7 as in draft 2020-12, and `minItems` keeps the list from being
 * empty in both. A tuple whose members differ keeps its `prefixItems`.
 */
const withoutRepeatedPrefixItems = (node: unknown): unknown =>
  everySchema(node, (schema) => {
    const { prefixItems, ...rest } = schema
    return Array.isArray(prefixItems) && "items" in rest &&
        prefixItems.every((member) => Equal.equals(member, rest["items"]))
      ? rest
      : schema
  })

/**
 * The name of the schema `ref`, a `$ref`, names among a document's `$defs`,
 * where Effect puts the schemas a document names; none for another reference.
 * Effect writes the name as a JSON Pointer's token in a URI fragment, so a
 * name that holds `/`, `~`, `#`, a space or a letter outside ASCII is escaped
 * in the reference, and is read back here as the key it has in `$defs`.
 */
const definitionName = (ref: unknown): string | undefined => {
  const tokens = typeof ref === "string" ? JsonPointer.parseUriFragment(ref) : undefined
  return tokens?.length === 2 && tokens[0] === "$defs" ? tokens[1] : undefined
}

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
    const name = definitionName(node["$ref"])
    const target = name === undefined ? undefined : definitions[name]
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
 * `node`, a schema, with each `$ref` to one of `definitions`, the schemas a
 * document names, written in its place, beside the keywords the reference
 * has. Draft 7 of JSON Schema reads no keyword beside a `$ref`, and has no
 * `$defs` to hold what one names, so a schema that names none reads alike in
 * draft 7 and draft 2020-12, and in a reader that follows no reference. A
 * reference within the schema it names, as a recursive schema has, cannot be
 * written in place: it stays, and its name is added to `kept`, so that the
 * document keeps what it names. No request of the contract has one.
 *
 * It reads the references Effect writes for the contract's schemas: each to
 * a whole schema the document names, with at most annotations beside it, as
 * `description`, since Effect 4.1.4 writes a named schema with a check of its
 * own in place, with no reference, and not a check beside a reference.
 * A schema of another shape, which only a `toJsonSchema` annotation of its
 * own could write, is not read rightly: a reference to a place within a
 * named schema stays as it is, while the document's `$defs` is left out, and
 * a check beside a reference replaces the named schema's own check of that
 * keyword, where both should hold. A test in the MCP server's tests holds
 * every tool's schema to the shape read here.
 */
const inlined = (
  node: unknown,
  definitions: Readonly<Record<string, unknown>>,
  kept: Set<string>,
  within: ReadonlySet<string> = new Set()
): unknown =>
  everySchema(node, (schema) => {
    const { $ref: ref, ...beside } = schema
    const name = definitionName(ref)
    if (name === undefined || !Object.hasOwn(definitions, name)) return schema
    if (within.has(name)) {
      kept.add(name)
      return schema
    }
    const written = inlined(definitions[name], definitions, kept, new Set([...within, name]))
    return { ...(isSchema(written) ? written : {}), ...beside }
  })

/**
 * The JSON Schema of what `schema` takes, as a tool of an agent-facing
 * interface gives its arguments: a field it does not declare refused
 * (`additionalProperties: false`), as the contract's decoders refuse one;
 * every schema it names written in place, its root as the Model Context
 * Protocol asks of a tool's input, and the rest so that it names none
 * (`inlined`); each field with a decoding default given as optional, not
 * nullable (`withoutUndefined`); and each list that may not be empty written
 * with `items` and `minItems` (`withoutRepeatedPrefixItems`). So it reads
 * alike in draft 7 and draft 2020-12 of JSON Schema, since a client of the
 * protocol may read a tool's input schema as either.
 */
export const argumentsJsonSchema = (schema: Schema.Top): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
  const resolve: Resolve = (ref) => {
    const name = definitionName(ref)
    return name === undefined ? undefined : document.definitions[name]
  }
  // A schema named alone, as the Retry Rules' are, can be a defaulted field's whole schema, written as one property is.
  const definitions = Record.map(
    document.definitions,
    (each) => withoutRepeatedPrefixItems(withoutUndefined(withoutUndefinedWithin(each, resolve), resolve))
  )
  const kept = new Set<string>()
  const written = inlined(
    withoutRepeatedPrefixItems(withoutUndefinedWithin(document.schema, resolve)),
    definitions,
    kept
  )
  return {
    ...(isSchema(written) ? written : {}),
    ...(kept.size === 0 ? {} : { $defs: definitions })
  }
}
