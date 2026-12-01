// SPDX-License-Identifier: MIT
import { Effect, Schema, SchemaIssue } from "effect"
import { cutAt, leftOut, urlSecretsLeftOut } from "./Cut.ts"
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
 * Where a key a refusal quotes is cut so that it holds no URL's secrets: at
 * its first `?`, `#`, `@`, `:`, `/` or `\`. A key the request does not take
 * can name a URL, in any form a parser takes, and the refusal can reach a
 * collector, so everything from where a query, a fragment or user info could
 * start goes, a scheme-relative URL's `//` among them. No key a request takes
 * holds one of them.
 */
const urlSecretStart = /[?#@:/\\]/

/**
 * The mark a refusal writes, in a path, for a key the request's schema does
 * not define, when the decoder names only `knownKeys`.
 */
const unknownField = "[a field the contract does not know]"

/**
 * A step of a path as a refusal names it, as Effect's own message does: a
 * place in an array as its number, any other key as JSON, cut, as
 * `["kkk…" [cut: 9,744 more characters left out]]`, and from where a URL's
 * secrets could start (`urlSecretStart`), as
 * `["page.html" [cut: what may hold a URL's secrets left out]]`. With
 * `knownKeys`, a key outside them is not quoted at all (`unknownField`).
 */
const keyText = (knownKeys: ReadonlySet<string> | undefined) => (step: PropertyKey | { readonly key: PropertyKey }) => {
  const key = typeof step === "object" ? step.key : step
  if (typeof key === "number") return `[${key}]`
  const text = String(key)
  if (knownKeys !== undefined && !knownKeys.has(text)) return unknownField
  const secretsAt = text.search(urlSecretStart)
  const { kept, left } = cutAt(secretsAt === -1 ? text : text.slice(0, secretsAt), maxQuotedKeyLength)
  const cutMark = secretsAt === -1 ? "" : ` ${urlSecretsLeftOut}`
  return `[${JSON.stringify(kept)}${left === 0 ? "" : ` ${leftOut(left)}`}${cutMark}]`
}

/**
 * How many of the keys at the top of `input` are not `knownKeys`, read by
 * their number alone: none when the input is no object.
 */
const unknownFieldCount = (input: unknown, knownKeys: ReadonlySet<string>) =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? Object.keys(input).filter((key) => !knownKeys.has(key)).length
    : 0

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
 * need its own bound. With `knownKeys`, no other key is quoted, and a last
 * line says how many fields at the request's top the contract does not
 * know, when there are more than one, since Effect names only the first.
 */
const refusalMessage = (issue: SchemaIssue.Issue, knownKeys: ReadonlySet<string> | undefined, input: unknown) => {
  const problems = standardIssues(issue).issues.map(({ message, path = [] }) =>
    path.length === 0 ? message : `${message}\n  at ${path.map(keyText(knownKeys)).join("")}`
  )
  const unknown = knownKeys === undefined ? 0 : unknownFieldCount(input, knownKeys)
  if (unknown > 1) problems.push(`The request holds ${unknown} fields the contract does not know`)
  return problems.join("\n")
}

/**
 * Decodes a request of `schema` as an interface receives it, from JSON or
 * any other form a caller writes: a field the schema does not declare, at
 * its top or within one of its fields, fails it with `InvalidRequest`, as
 * does anything else the schema refuses, the message naming the first such
 * field or problem, each part of it bounded (`refusalMessage`). Decoding
 * with Effect's default options would leave such a field out and run
 * without it, so that a misspelled option went unseen.
 *
 * With `knownKeys`, the names of the fields `schema` defines, a refusal
 * names no other key by its text. A key the schema does not define is the
 * caller's text, which can hold text of the request's own that no refusal
 * may quote, as a Search's query, in any form; the refusal says instead that
 * the request holds a field the contract does not know.
 */
export const requestDecoder = <S extends Schema.Constraint & { readonly DecodingServices: never }>(
  schema: S,
  knownKeys?: ReadonlySet<string>
) => {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })
  return (input: unknown): Effect.Effect<S["Type"], InvalidRequest> =>
    decode(input).pipe(
      Effect.mapError((error) => new InvalidRequest({ message: refusalMessage(error.issue, knownKeys, input) }))
    )
}
