// SPDX-License-Identifier: AGPL-3.0-only
import { CallerText } from "@xrio-dev/driver"
import { Layer } from "effect"
import { HttpBody } from "effect/http"
import { OtlpSerialization } from "effect/observability"
import { urlSecretsLeftOut } from "xrio-contract"

// What leaves the Engine with its telemetry. The Engine's own messages name
// a URL without its query, but not every message is the Engine's: one the
// browser's protocol gives, a dependency's, or a defect's is passed on as it
// is, and a failed span exports each error's message and stack. So every
// text sent to a collector is cleaned here, as it leaves, whatever made it.
//
// It cleans the URLs a URL parser writes, as a URL's `href` is, which are the
// ones such messages hold, and the same written into a JSON text. A raw text
// a parser would take and never writes, with a tab, a line break or `\` in a
// URL, is not its to find: a message that quotes a caller's text has it cut
// by the driver's `CallerText`. An operator's own paths and environment, such
// as the state directory or `TMPDIR`, are passed on as the system reports
// them, in a file system error, and are cut only as any exported string is,
// here.
//
// It works a line at a time, and errs toward cutting: on a line that holds a
// URL, everything from the first `?` or `#` after the URL starts to the end
// of the line goes, and in what is left, every authority loses its user name
// and password. That loses words rather than sending a secret, and keeps a
// stack's frames on their lines. Each step reads each character a bounded
// number of times, so a text costs time in proportion to its length.

const isSchemeCharacter = (character: string) => /[A-Za-z0-9+.-]/.test(character)
const isLetter = (character: string) => /[A-Za-z]/.test(character)

/** The first letter in `line` from `start` to `end`, where a scheme starts, or nothing. */
const firstLetter = (line: string, start: number, end: number) => {
  let at = start
  while (at < end && !isLetter(line.charAt(at))) at += 1
  return at === end ? undefined : at
}

/**
 * The length of the `//` at `at` in `line`, with any number of `\` before
 * each `/`, as a JSON text may escape it as `\/`, and as each JSON text it is
 * written in escapes that `\` again; 0 for none.
 */
const slashesAt = (line: string, at: number) => {
  let end = at
  for (let slash = 0; slash < 2; slash++) {
    while (line.charAt(end) === "\\") end += 1
    if (line.charAt(end) !== "/") return 0
    end += 1
  }
  return end - at
}

/** Where a URL starts in a line, and the colon after its scheme. */
interface UrlStart {
  readonly start: number
  readonly colon: number
}

/**
 * The next URL that starts in `line` at `from` or after: a scheme, from its
 * first letter, so `404https://` starts at its `h`, with anything after its
 * colon. A URL parser writes a URL of a scheme it does not know without `//`,
 * as `chrome:settings?q=1` and `web+notes:/entry` are, and with a space after
 * its colon, as `about: blank` is, so every scheme followed by anything
 * starts one, prose's `Error: none` too, which then loses only what follows a
 * `?` or `#` after it. Found from each colon, by walking back over the
 * characters a scheme holds no further than the last colon read, so that no
 * character is walked back over twice. A scheme of one letter followed by
 * `\` or `/`, but for the `//` of an authority, is a Windows drive, as in
 * `C:\Keys#2026` or `C:/Keys?x`, a path, and starts no URL: a path there
 * keeps its `?` and `#`.
 */
const nextUrlStart = (line: string, from: number): UrlStart | undefined => {
  let floor = from
  for (let colon = line.indexOf(":", from); colon !== -1; colon = line.indexOf(":", colon + 1)) {
    let runStart = colon
    while (runStart > floor && isSchemeCharacter(line.charAt(runStart - 1))) runStart -= 1
    floor = colon + 1
    const start = colon + 1 < line.length ? firstLetter(line, runStart, colon) : undefined
    if (start !== undefined && !isDrive(line, start, colon)) return { start, colon }
  }
  return undefined
}

/**
 * Whether the scheme in `line` from `start` to the colon at `colon` is a
 * Windows drive's letter: one letter, followed by `\` or `/`, and not by the
 * `//` of an authority, escaped or not ({@link slashesAt}), as a URL of a
 * scheme of one letter, `a://host`, is written.
 */
const isDrive = (line: string, start: number, colon: number) =>
  colon - start === 1 && (line.charAt(colon + 1) === "\\" || line.charAt(colon + 1) === "/")
  && slashesAt(line, colon + 1) === 0

/**
 * Where the authority from `authorityStart`, just after a `//` or one
 * escaped as {@link slashesAt} reads it, ends: at its first `/`, escaped or
 * not, or space; or, when that follows another URL's `scheme:`, as in
 * `["https://one.example","https://two.example"]`, where that URL's scheme
 * starts.
 */
const authorityEndOf = (line: string, authorityStart: number) => {
  let end = authorityStart
  while (end < line.length && line.charAt(end) !== "/" && line.charAt(end) !== " ") end += 1
  while (end > authorityStart && line.charAt(end - 1) === "\\") end -= 1
  const colon = end - 1
  if (colon < authorityStart || line.charAt(colon) !== ":") return end
  let runStart = colon
  while (runStart > authorityStart && isSchemeCharacter(line.charAt(runStart - 1))) runStart -= 1
  return firstLetter(line, runStart, colon) ?? end
}

/**
 * `kept`, the part of a line before any cut, with the authority of every URL
 * in it written with `//`, escaped as {@link slashesAt} reads it, without its
 * user name and password: everything up to the authority's last `@`. A URL's
 * `href` has user info only after `//`.
 */
const withoutUserInfo = (kept: string) => {
  let cleaned = ""
  let read = 0
  for (let found = nextUrlStart(kept, 0); found !== undefined; found = nextUrlStart(kept, read)) {
    const slashes = slashesAt(kept, found.colon + 1)
    if (slashes === 0) {
      cleaned += kept.slice(read, found.colon + 1)
      read = found.colon + 1
      continue
    }
    const authorityStart = found.colon + 1 + slashes
    const authorityEnd = authorityEndOf(kept, authorityStart)
    const userInfoEnd = kept.slice(authorityStart, authorityEnd).lastIndexOf("@")
    const hostStart = userInfoEnd === -1 ? authorityStart : authorityStart + userInfoEnd + 1
    cleaned += kept.slice(read, authorityStart) + kept.slice(hostStart, authorityEnd)
    read = authorityEnd
  }
  return cleaned + kept.slice(read)
}

/**
 * `line`, a line of a text, without everything from the first `?` or `#`
 * after the first URL that starts in it, and with every URL's authority in
 * what is left without its user name and password.
 */
const lineWithoutSecrets = (line: string) => {
  const found = nextUrlStart(line, 0)
  if (found === undefined) return line
  const secretsStart = line.slice(found.start).search(/[?#]/)
  return withoutUserInfo(secretsStart === -1 ? line : line.slice(0, found.start + secretsStart))
}

/**
 * `text` with each URL in it written without its user name and password,
 * and each line that holds a URL without everything from the first `?` or
 * `#` after the URL starts. It finds a URL as a URL parser writes it, in a
 * text or in a JSON text, at any depth, `/` escaped as `\/` or not: any
 * `scheme:` followed by anything. What it cannot clean stays: a URL without
 * a scheme, such as `shop.example.com/a?token=1`; a raw text no parser
 * writes: a tab or a carriage return right before a scheme's colon, which
 * hides the URL, or among the slashes after it, `\` for `/`, a special
 * scheme without `//`, or a raw space in a user name or password, each of
 * which hides the user info; and a line break in a URL, which leaves the
 * next line whole; a URL whose `://` or delimiters are percent-encoded, such
 * as `https%3A%2F%2F`, or written in a JSON text as `\u` escapes, such as
 * `\u003f` for `?`, which `JSON.stringify` never writes for them and no text
 * the Engine sends holds; a URL whose scheme is one letter followed by `\`
 * or `/` but no `//`, which is read as a Windows drive and kept whole; and a
 * token that
 * is not in a URL at all.
 */
export const withoutUrlSecrets = (text: string): string =>
  text.includes(":") ? text.split("\n").map(lineWithoutSecrets).join("\n") : text

/**
 * An OTLP attribute's key that names a URL's query or fragment on its own,
 * such as `url.query`, which Effect's HTTP server sets for each request with
 * a query: a query without its URL, such as `token=1`, holds no `scheme:`
 * the step could find, so the attribute is known by its key.
 */
const urlPartKey = /(^|\.)(query|fragment)$/

/**
 * An OTLP attribute's key that names a URL, a request's target or its path,
 * such as `http.url`, `http.target`, `url.full` or `url.path`, whose value
 * may be a target with no scheme, such as `/page?token=1` or
 * `//reader:pw@host/p`, which the step could not find as a URL, or a URL
 * whose path holds one.
 */
const urlKey = /(^|\.)(url|target|full|path)$/

/**
 * The names of the Engine's MCP server's tools, which the export keeps where
 * Effect's MCP server records the name of a tool a client called, and only
 * there: one place for both, so that every tool's name is one the export keeps.
 * It lives here rather than with the server, since the export is built apart
 * from it, with the Engine's telemetry; a name left here after its tool is gone
 * would be kept, and no other.
 */
export const mcpToolNames = ["search", "fetch", "map", "batch", "crawl", "job"] as const

const isMcpToolName = (name: string) => mcpToolNames.some((tool) => tool === name)

/**
 * The attributes of a span of Effect's MCP server, one it makes for each
 * request and marks with `mcp.method.name`, that the export sends as they
 * are: those the library sets from values of its own, the method, the
 * protocol's revision, the transport, the operation and the outcome; and a
 * tool's name when it is one of the server's (`mcpToolNames`). Every other
 * is sent as the mark, since the library records the client's own text in
 * them as sent, a JSON-RPC id, a session's id, a tool's or a prompt's name
 * or a resource's URI, which no cut of a URL's secrets can bound, and a
 * session's id lets whoever holds the key act in that client's session, where
 * a collector may be a third party's. So an attribute a later version records
 * from the client is masked too.
 */
const mcpKept = new Set([
  "mcp.method.name",
  "mcp.protocol.version",
  "network.transport",
  "gen_ai.operation.name",
  "rpc.status_code",
  "error.type"
])

/** An OTLP attribute, as the export reads one. */
interface Attribute {
  readonly key: string
  readonly value: unknown
}

const isAttribute = (value: unknown): value is Attribute =>
  typeof value === "object" && value !== null && "key" in value && typeof value.key === "string" && "value" in value

/**
 * `attribute`, of a span of Effect's MCP server, as it is sent: as it is
 * when `mcpKept` names it, or it is a tool's name of the server's, and as
 * the mark otherwise.
 */
const mcpAttributeSent = (attribute: Attribute): Attribute => {
  const { key, value } = attribute
  if (mcpKept.has(key)) return attribute
  const toolName = typeof value === "object" && value !== null && "stringValue" in value ? value.stringValue : undefined
  if (key === "gen_ai.tool.name" && typeof toolName === "string" && isMcpToolName(toolName)) return attribute
  return { key, value: { stringValue: urlSecretsLeftOut } }
}

/**
 * `value` with its attributes sent as `mcpAttributeSent` sends them, when it
 * is a span of Effect's MCP server, which an attribute `mcp.method.name`
 * marks; nothing for any other.
 */
const mcpSpanSent = (value: unknown): unknown => {
  if (typeof value !== "object" || value === null || !("attributes" in value)) return undefined
  const { attributes } = value
  if (!Array.isArray(attributes) || !attributes.some((each) => isAttribute(each) && each.key === "mcp.method.name")) {
    return undefined
  }
  return { ...value, attributes: attributes.map((each) => isAttribute(each) ? mcpAttributeSent(each) : each) }
}

/**
 * A span name Effect's MCP server gives a request, its method and the name
 * the client sent, as `tools/call <name>`: sent so for a tool's call whose
 * name is one of the server's tools, and as the method alone otherwise, a
 * prompt's among them, whatever its name.
 */
const callersSpanName = /^(tools\/call|prompts\/get) (.*)$/s

/**
 * What an OTLP attribute, `{ key, value }`, is sent as when its key tells
 * what it holds, or nothing for one sent as any other: one of a
 * {@link urlPartKey} as the mark alone; one of a {@link urlKey} with its
 * string cut as a request's target is (`CallerText.withoutTargetSecrets`),
 * without its query and fragment, then without its user info in any form a
 * parser writes, ending with the mark when anything was cut.
 */
const attributeSent = (value: unknown): { readonly key: string; readonly value: unknown } | undefined => {
  if (typeof value !== "object" || value === null || !("key" in value) || !("value" in value)) return undefined
  const { key, value: attribute } = value
  if (typeof key !== "string") return undefined
  if (urlPartKey.test(key)) return { key, value: { stringValue: urlSecretsLeftOut } }
  if (!urlKey.test(key) || typeof attribute !== "object" || attribute === null) return undefined
  if (!("stringValue" in attribute) || typeof attribute.stringValue !== "string") return undefined
  const cleaned = CallerText.withoutTargetSecrets(attribute.stringValue)
  return cleaned === attribute.stringValue ? undefined : { key, value: { stringValue: cleaned } }
}

// The JSON replacer of the export: a span Effect's MCP server names for a
// request's method and the name its client sent, by its method alone unless
// it is a tool's call naming one of the server's tools (`callersSpanName`),
// and with its attributes sent as `mcpSpanSent` sends them; each string in it
// cleaned; an attribute whose key tells it holds a URL's query, fragment or
// whole URL sent as `attributeSent` gives it; and, as Effect's own JSON
// serialization writes them, a number that is not finite as a string and
// bytes as base64. The holder is read for bytes, since a Buffer's `toJSON`
// runs before the replacer.
function cleanedForExport(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const spanName = key === "name" && typeof value === "string" ? callersSpanName.exec(value) : null
  if (spanName !== null) {
    return spanName[1] === "tools/call" && isMcpToolName(spanName[2] ?? "")
      ? spanName[0]
      : spanName[1]
  }
  if (typeof value === "string") return withoutUrlSecrets(value)
  const span = mcpSpanSent(value)
  if (span !== undefined) return span
  const attribute = attributeSent(value)
  if (attribute !== undefined) return attribute
  if (typeof value === "number" && !Number.isFinite(value)) return String(value)
  const held = this[key]
  if (key === "bytesValue" && held instanceof Uint8Array) return Buffer.from(held).toString("base64")
  return value
}

const json = (data: unknown) => HttpBody.text(JSON.stringify(data, cleanedForExport), "application/json")

/**
 * OTLP/HTTP's JSON, as Effect's exporters send it, with every string in it, a
 * span's status message, its events' attributes, such as an exception's message
 * and stack, a log's body and attributes, and every other, cleaned by
 * {@link withoutUrlSecrets}; and each attribute whose key tells what it holds
 * sent as {@link attributeSent} gives it: a query or fragment alone, such as
 * `url.query`, as the mark, and a URL, a target or a path, such as `http.url` or
 * `url.path`, cut as a request's target is. A span of Effect's MCP server sends
 * only the attributes it sets from values of its own, and a tool's name of the
 * server's, every other as the mark (`mcpSpanSent`), and is named for its method
 * alone unless it is a tool's call naming one of the server's tools.
 */
export const serialization = Layer.succeed(OtlpSerialization.OtlpSerialization, {
  traces: json,
  metrics: json,
  logs: json
})
