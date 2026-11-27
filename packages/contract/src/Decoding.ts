// SPDX-License-Identifier: MIT
import { Effect, Schema, SchemaIssue } from "effect"
import { cutAt, leftOut } from "./Cut.ts"
import { InvalidRequest } from "./Errors.ts"

/**
 * The most characters of one key a refusal's message quotes, as the path to
 * what it refuses names it: 256. A request can name a key as long as its
 * body, so a longer key is quoted cut there, and after the quote, outside
 * it, the message says how many characters were left out, so that what is
 * quoted is only what the caller wrote.
 */
export const maxQuotedKeyLength = 256

/**
 * A step of a path as a refusal names it, as Effect's own message does: a
 * place in an array as its number, any other key as JSON, cut, as
 * `["kkk…" [cut: 9,744 more characters left out]]`.
 */
const keyText = (step: PropertyKey | { readonly key: PropertyKey }) => {
  const key = typeof step === "object" ? step.key : step
  if (typeof key === "number") return `[${key}]`
  const { kept, left } = cutAt(String(key), maxQuotedKeyLength)
  return `[${JSON.stringify(kept)}${left === 0 ? "" : ` ${leftOut(left)}`}]`
}

const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/**
 * The message of a refusal of `issue`: each problem as Effect's own message
 * writes it, `<problem>` and then `  at ["field"][0]["nested"]` on a line of
 * its own, but with each key cut to `maxQuotedKeyLength`, so that the message
 * stays short however long a key the request names, and still names where
 * the problem is. A problem quotes nothing of the request's values: the
 * request is decoded without its input reported, so Effect's own messages
 * quote none, and each check of the requests decoded this way that gives a
 * message of its own gives a fixed one. A check that quoted its input would
 * need its own bound.
 */
const refusalMessage = (issue: SchemaIssue.Issue) =>
  standardIssues(issue).issues.map(({ message, path = [] }) =>
    path.length === 0 ? message : `${message}\n  at ${path.map(keyText).join("")}`
  ).join("\n")

/**
 * Decodes a request of `schema` as an interface receives it, from JSON or
 * any other form a caller writes: a field the schema does not declare, at
 * its top or within one of its fields, fails it with `InvalidRequest`, as
 * does anything else the schema refuses, the message naming the first such
 * field or problem, each part of it bounded (`refusalMessage`). Decoding
 * with Effect's default options would leave such a field out and run
 * without it, so that a misspelled option went unseen.
 */
export const requestDecoder = <S extends Schema.Constraint & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })
  return (input: unknown): Effect.Effect<S["Type"], InvalidRequest> =>
    decode(input).pipe(Effect.mapError((error) => new InvalidRequest({ message: refusalMessage(error.issue) })))
}
