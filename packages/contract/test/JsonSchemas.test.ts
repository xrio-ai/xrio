// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Ajv2020 } from "ajv/dist/2020.js"
import { Ajv } from "ajv/dist/ajv.js"
import { Schema } from "effect"
import { BatchRequest, CrawlRequest, FetchRequest } from "../src/index.ts"
import { argumentsJsonSchema, declaredAt } from "../src/JsonSchemas.ts"

/**
 * A strict reader of draft 7, so that a keyword the draft does not know fails
 * the compile: Ajv takes `$defs` in draft 7 too, which the draft does not have.
 */
const draft7 = () => new Ajv({ strict: true }).removeKeyword("$defs")

describe("argumentsJsonSchema", () => {
  it("writes a request's root in place, as an object that takes no other field", () => {
    const schema = argumentsJsonSchema(FetchRequest)
    assert.strictEqual(schema["type"], "object")
    assert.strictEqual(schema["additionalProperties"], false)
    assert.isUndefined(schema["$ref"])
    assert.deepStrictEqual(schema["required"], ["url"])
  })

  it("gives a field with a decoding default as optional and not nullable, within the schemas it names too", () => {
    const schema = Schema.decodeUnknownSync(Schema.Struct({
      properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
    }))(argumentsJsonSchema(Schema.Struct(BatchRequest.fields)))
    assert.deepStrictEqual(Object.keys(schema.properties["mode"] ?? {}).toSorted(), [
      "default",
      "description",
      "enum",
      "type"
    ])
    // Every `null` left is a field's own, as `referer`'s, which has no default.
    assert.include(JSON.stringify(schema.properties["referer"]), `{"type":"null"}`)
    assert.lengthOf(JSON.stringify(schema).match(/\{"type":"null"\}/gu) ?? [], 1)
    // The Retry Rules are a named schema of their own, defaulted, written in place as one property is.
    assert.strictEqual(schema.properties["retryRules"]?.["type"], "object")
    assert.isUndefined(schema.properties["retryRules"]?.["anyOf"])
  })

  it("writes each schema the request names in place, so that it holds no $ref and no $defs", () => {
    for (const request of [FetchRequest, Schema.Struct(BatchRequest.fields), CrawlRequest]) {
      const text = JSON.stringify(argumentsJsonSchema(request))
      assert.notInclude(text, `"$ref"`)
      assert.notInclude(text, `"$defs"`)
    }
  })

  it("writes in place a schema whose name its reference escapes, which both drafts then read", () => {
    const schema = argumentsJsonSchema(Schema.Struct({
      slashed: Schema.String.annotate({ identifier: "some/title" }),
      spelled: Schema.Struct({ size: Schema.Number }).annotate({ identifier: "café ~ #1" })
    }))
    const text = JSON.stringify(schema)
    assert.notInclude(text, `"$ref"`)
    assert.notInclude(text, `"$defs"`)
    for (const validate of [new Ajv2020({ strict: true }).compile(schema), draft7().compile(schema)]) {
      assert.isTrue(validate({ slashed: "a", spelled: { size: 1 } }))
      assert.isFalse(validate({ slashed: 1, spelled: { size: 1 } }))
      assert.isFalse(validate({ slashed: "a", spelled: { size: "1" } }))
    }
  })

  it("keeps a recursive schema's reference, and the schemas it names under $defs", () => {
    interface Tree {
      readonly children: ReadonlyArray<Tree>
    }
    const Tree = Schema.Struct({
      children: Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Tree))
    }).annotate({ identifier: "Tree" })
    const schema = argumentsJsonSchema(Schema.Struct({ tree: Tree }))
    assert.isDefined(
      Schema.decodeUnknownSync(Schema.Struct({
        $defs: Schema.Record(Schema.String, Schema.Unknown)
      }))(schema).$defs["Tree"]
    )
    const validate = new Ajv2020({ strict: true }).compile(schema)
    assert.isTrue(validate({ tree: { children: [{ children: [] }] } }))
    assert.isFalse(validate({ tree: { children: [{ children: [1] }] } }))
  })

  it("keeps a value a keyword holds as it is, though it has the keys of a schema", () => {
    const value = {
      prefixItems: [{ type: "string" }],
      items: { type: "string" },
      properties: { name: { anyOf: [{ type: "string", default: "a" }, { type: "null" }] } },
      $ref: "#/$defs/Named"
    }
    const schema = argumentsJsonSchema(Schema.Struct({
      named: Schema.Struct({ size: Schema.Number }).annotate({ identifier: "Named" }),
      value: Schema.Record(Schema.String, Schema.Unknown).annotate({ default: value, examples: [value] })
    }))
    const property = Schema.decodeUnknownSync(Schema.Struct({
      properties: Schema.Struct({ value: Schema.Record(Schema.String, Schema.Unknown) })
    }))(schema).properties.value
    assert.deepStrictEqual(property["default"], value)
    assert.deepStrictEqual(property["examples"], [value])
  })

  it("writes a list that may not be empty with items and minItems, which draft 7 reads as draft 2020-12 does", () => {
    const schema = argumentsJsonSchema(Schema.Struct(BatchRequest.fields))
    // `urls`, `formats` and an action's `frame` are each such a list, in the request's root and its named schemas.
    assert.notInclude(JSON.stringify(argumentsJsonSchema(FetchRequest)), "prefixItems")
    assert.notInclude(JSON.stringify(schema), "prefixItems")
    const urls = Schema.decodeUnknownSync(Schema.Struct({
      properties: Schema.Struct({ urls: Schema.Record(Schema.String, Schema.Unknown) })
    }))(schema).properties.urls
    assert.deepStrictEqual(urls["items"], { type: "string" })
    assert.strictEqual(urls["minItems"], 1)
    for (const validate of [new Ajv2020({ strict: true }).compile(schema), draft7().compile(schema)]) {
      assert.isTrue(validate({ urls: ["https://example.com/"] }))
      assert.isTrue(validate({ urls: ["https://example.com/", "https://example.org/"], formats: ["html"] }))
      assert.isFalse(validate({ urls: [] }))
      assert.isFalse(validate({ urls: [1] }))
      assert.isFalse(validate({ urls: ["https://example.com/", 1] }))
      assert.isFalse(validate({ urls: ["https://example.com/"], formats: [] }))
    }
  })

  it("keeps the prefixItems of a list whose first items differ from the rest", () => {
    const schema = argumentsJsonSchema(Schema.Struct({
      flagged: Schema.TupleWithRest(Schema.Tuple([Schema.Boolean]), [Schema.String])
    }))
    const flagged = Schema.decodeUnknownSync(Schema.Struct({
      properties: Schema.Struct({ flagged: Schema.Record(Schema.String, Schema.Unknown) })
    }))(schema).properties.flagged
    assert.deepStrictEqual(flagged["prefixItems"], [{ type: "boolean" }])
    assert.deepStrictEqual(flagged["items"], { type: "string" })
  })
})

describe("declaredAt", () => {
  const declares = declaredAt(argumentsJsonSchema(CrawlRequest))

  it("takes a key where its object's schema declares it, through each $ref, union member and array's items", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<string | number>, string]> = [
      [[], "url"],
      [[], "retryRules"],
      [["retryRules"], "maxAttempts"],
      [["waitFor"], "selector"],
      [["waitFor"], "ms"],
      [["actions", 0], "selector"],
      [["actions", 3], "code"],
      [["actions", 0, "for"], "text"],
      [["persona"], "os"]
    ]
    for (const [path, key] of cases) assert.isTrue(declares(path, key), `${JSON.stringify(path)} ${key}`)
  })

  it("follows a $ref whose name it escapes to the schema of that name", () => {
    const named = declaredAt({
      type: "object",
      properties: { value: { $ref: "#/$defs/some~1title%20caf%C3%A9" } },
      $defs: { "some/title café": { type: "object", properties: { size: { type: "number" } } } }
    })
    assert.isTrue(named(["value"], "size"))
    assert.isFalse(named(["value"], "value"))
  })

  it("refuses a key its object's schema does not declare, though another object's does", () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<string | number>, string]> = [
      [[], "selector"],
      [[], "maxAttempts"],
      [["waitFor"], "maxAttempts"],
      [["retryRules"], "selector"],
      [["actions"], "selector"],
      [["url"], "url"],
      [["nowhere"], "url"],
      [[], "toString"],
      [[], "__proto__"]
    ]
    for (const [path, key] of cases) assert.isFalse(declares(path, key), `${JSON.stringify(path)} ${key}`)
  })
})
