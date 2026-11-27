// SPDX-License-Identifier: MIT
import { Schema } from "effect"

/**
 * `schema` as a field the OpenAPI document describes: with `description`,
 * written once, beside the field, and, for a field a request may leave out
 * and that then takes a value, that value as its `default`, the same one the
 * field's decoding default gives, which a test of the document checks.
 *
 * Effect carries an annotation into the document only from the field's own
 * schema, not from what wraps it, as an optional key or a decoding default
 * does, so this goes on the schema inside those. An annotation of a schema
 * that ends in a check goes on that check, and the document drops a check it
 * cannot write, as a URL's or a list's own filter, with its annotations; so
 * a schema whose last check is such a filter gets one more, which refuses
 * nothing and writes only the annotations. A check the document can write,
 * as a bound or a pattern, keeps them itself. The document is of what a
 * request and its answer hold on the wire, so a schema that decodes from
 * another, as a time from its text, is described on that other side.
 */
export const described = <S extends Schema.Top>(
  schema: S,
  description: string,
  options: { readonly default?: S["Encoded"] } = {}
): S["Rebuild"] => {
  const annotations = options.default === undefined ? { description } : { description, default: options.default }
  if (schema.ast.encoding !== undefined) return schema.pipe(Schema.annotateEncoded(annotations))
  const last = schema.ast.checks?.at(-1)
  return last === undefined || last.annotations?.toJsonSchema !== undefined
    ? schema.annotate(annotations)
    : schema.check(Schema.makeFilter(() => true, { ...annotations, toJsonSchema: () => ({}) }))
}
