// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { BatchRequest, FetchRequest } from "../src/index.ts"
import { argumentsJsonSchema } from "../src/JsonSchemas.ts"

describe("argumentsJsonSchema", () => {
  it("writes a request's root in place, as an object that takes no other field", () => {
    const schema = argumentsJsonSchema(FetchRequest)
    assert.strictEqual(schema["type"], "object")
    assert.strictEqual(schema["additionalProperties"], false)
    assert.isUndefined(schema["$ref"])
    assert.deepStrictEqual(schema["required"], ["url"])
  })

  it("gives a field with a decoding default as optional and not nullable, within its named schemas too", () => {
    const schema = Schema.decodeUnknownSync(Schema.Struct({
      properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
      $defs: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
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
    // The Retry Rules are a named schema of their own, defaulted, written as one property is.
    assert.isDefined(schema.$defs["RetryRulesEncoded"])
    assert.isUndefined(schema.$defs["RetryRulesEncoded"]?.["anyOf"])
  })
})
