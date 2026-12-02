// SPDX-License-Identifier: AGPL-3.0-only
import { HttpUrl, MapUrl, maxDiscoveryUrlLength, maxLastModifiedLength } from "@xrio/contract"
import { Effect, Schema } from "effect"
import { Buffer } from "node:buffer"
import { constants, crc32, createInflateRaw } from "node:zlib"

const utf8 = new TextEncoder()

/**
 * A sitemap as sitemaps.org's protocol writes one: a `urlset` of the URLs a
 * Site lists, or a `sitemapindex` of more sitemaps to read. A document of
 * any other root element is `Other`, and lists nothing.
 */
export type Sitemap =
  | { readonly _tag: "UrlSet"; readonly urls: ReadonlyArray<SitemapUrl> }
  | { readonly _tag: "Index"; readonly sitemaps: ReadonlyArray<HttpUrl> }
  | { readonly _tag: "Other" }

/** One `url` entry of a `urlset`: its `loc`, and its `lastmod` when a Map can give it. */
export interface SitemapUrl {
  readonly url: HttpUrl
  /**
   * Its `lastmod`, as written but for the blanks around it, when it is a
   * date a Map's answer takes (`MapUrl`'s `lastModified`): of a W3C
   * Datetime form, a date that exists, and at most `maxLastModifiedLength`
   * characters. Any other, longer among them, gives none, and the entry is
   * still given.
   */
  readonly lastModified?: string
}

/** The most entries a sitemap is read for: 50,000, the most sitemaps.org lets one list. The rest are left out. */
export const maxEntries = 50_000

/**
 * The most bytes of a sitemap read, uncompressed: 50 MiB, 52,428,800 bytes,
 * the most sitemaps.org lets one be. The rest is left out, an entry the
 * bound cuts with it.
 */
export const maxBytes = 50 * 1024 * 1024

/**
 * The most characters of URL a sitemap's entries are read for: 100 Mi,
 * twice `maxBytes`. Each entry's `loc` counts, and the sitemap's own URL
 * with it when the `loc` is resolved against it, which parses that URL
 * again; and then the URL it gives, kept or left out for its length. A
 * relative `loc` gives a URL about as long as the sitemap's, which may be up
 * to `maxDiscoveryUrlLength`, so that without this bound 50,000 entries of
 * one character each would read and give 800 million. An entry that would
 * pass it ends the reading. A sitemap of absolute URLs written escaped, as
 * sitemaps.org asks, never meets it, since each is read once and given about
 * as long, within its entry's bytes. One whose URLs are written unescaped
 * may, since parsing escapes them and an escape is longer than what it
 * stands for, as `ü`'s two bytes give `%C3%BC` and a `"` gives `%22`: past
 * 25 MiB of such URLs, it may stop with entries left unread.
 */
export const maxUrlCharacters = 100 * 1024 * 1024

/** Whether `lastmod` is a date a Map's answer takes, as `SitemapUrl.lastModified` says. */
const isLastModified = Schema.is(MapUrl.fields.lastModified)

/**
 * Reads a sitemap's body as fetched: gzip-compressed, as a `.xml.gz` file is
 * served, when its first bytes say so (`gunzipped`), then parsed (`parse`).
 * Never fails. The compressed body's length is not bounded here, since a
 * sitemap of `maxBytes` compresses to a few more bytes at gzip's lowest
 * level: its caller bounds what it fetches, which bounds the compressed
 * bytes read, since a member can hold any number of empty deflate blocks.
 * What it decompresses is bounded by `maxMembers` members and `maxBytes` of
 * output, which a member's decompressor may pass by one chunk, of up to
 * 16 KiB, before the rest is cut. `stop` is asked as `parse` asks it.
 */
export const read = Effect.fn("Sitemap.read")(
  function*(body: Uint8Array, base: HttpUrl, stop: () => boolean = () => false) {
    return parse(isGzipAt(body, 0) ? yield* gunzipped(body) : body, base, stop)
  }
)

/** Whether a gzip member, by its first two bytes, starts at `at`. */
const isGzipAt = (body: Uint8Array, at: number): boolean => body[at] === 0x1f && body[at + 1] === 0x8b

/**
 * The most gzip members read: 1,024. A sitemap is written as one member, and
 * a tool that writes blocks of its own, as BGZF's of at most 64 KiB, writes
 * about 800 for `maxBytes`. Each member costs a decompressor of its own
 * whatever it gives, so that without this bound a body of empty members, of
 * 20 bytes each, would cost one for every 20 bytes. The members past it are
 * left out.
 */
export const maxMembers = 1_024

/**
 * The first `maxBytes` that `body`'s gzip stream holds, from its first
 * `maxMembers` members, read a member at a time as RFC 1952 writes one: its
 * header, its deflate data and its trailer. A member gives nothing, and ends
 * the reading, when its data has a fault or its trailer's CRC-32 and length
 * do not match what its data gave, since nothing of it can be trusted; so a
 * fault in a later member takes nothing from an earlier one. A member cut
 * short gives what it holds, and ends the reading, as do bytes after a
 * member that start no other. Decompression stops once it has `maxBytes`,
 * so that a small body that would expand past them costs no more; a member
 * that ends at them exactly is checked as any other. A lone member's output
 * is given as it is, already an array of its own (`inflated`), and only
 * several are joined, so that a sitemap read from one member is not copied
 * whole a second time; its decompressor's chunks are still held while
 * `inflated` copies them into that array.
 */
const gunzipped = Effect.fn("Sitemap.gunzipped")(function*(body: Uint8Array) {
  const kept: Array<Uint8Array> = []
  let length = 0
  let at = 0
  for (let members = 0; members < maxMembers && length < maxBytes; members++) {
    const dataStart = memberDataStart(body, at)
    if (dataStart === undefined) break
    const member = yield* inflated(body.subarray(dataStart), maxBytes - length)
    if (member.end === "fault") break
    const trailer = dataStart + member.consumed
    const whole = member.end === "ended" && trailer + trailerLength <= body.length
    if (whole && !trailerMatches(body.subarray(trailer, trailer + trailerLength), member.output)) break
    kept.push(member.output)
    length += member.output.length
    if (!whole) break
    at = trailer + trailerLength
  }
  const [lone, ...more] = kept
  return lone !== undefined && more.length === 0 ? lone : joined(kept, length)
})

/** `pieces`, which hold `length` bytes, in one array of their own. */
const joined = (pieces: ReadonlyArray<Uint8Array>, length: number): Uint8Array => {
  const whole = new Uint8Array(length)
  let offset = 0
  for (const piece of pieces) {
    whole.set(piece, offset)
    offset += piece.length
  }
  return whole
}

/** A member's trailer: its data's CRC-32, then its length modulo 2^32, each of four bytes, least significant first. */
const trailerLength = 8

/**
 * Where the deflate data of the gzip member that starts at `at` starts, past
 * its header and the optional fields its flags name; none when no member of
 * deflate data starts there, a reserved flag is set, or the header is cut.
 */
const memberDataStart = (body: Uint8Array, at: number): number | undefined => {
  if (body.length - at < 10 || !isGzipAt(body, at) || body[at + 2] !== 8) return undefined
  const flags = body[at + 3] ?? 0
  if ((flags & 0xe0) !== 0) return undefined
  let index = at + 10
  if ((flags & 0x04) !== 0) index += 2 + ((body[index] ?? 0) | ((body[index + 1] ?? 0) << 8))
  for (const named of [0x08, 0x10]) {
    if ((flags & named) === 0) continue
    const end = body.indexOf(0, index)
    if (end === -1) return undefined
    index = end + 1
  }
  if ((flags & 0x02) !== 0) index += 2
  return index <= body.length ? index : undefined
}

/**
 * What a member's deflate data gave, in an array of its own, so that what is
 * kept of a member is its output alone and not the decompressor's buffers it
 * was cut from; how its reading ended; and how many bytes of data it took.
 */
interface Inflated {
  readonly output: Uint8Array
  /**
   * `ended` at the data's own end; `room` when it gave more than the room
   * left; `input` when the input ended first, as in a body cut short; and
   * `fault` at a fault in the data.
   */
  readonly end: "ended" | "room" | "input" | "fault"
  readonly consumed: number
}

/**
 * The deflate data at the start of `data`, decompressed to at most `room`
 * bytes. Its end leaves the bytes after it, the trailer, unread. It reads
 * at least one byte past `room` before it stops, so that data that ends at `room`
 * exactly is told from data that goes on.
 */
const inflated = (data: Uint8Array, room: number): Effect.Effect<Inflated> =>
  Effect.callback<Inflated>((resume) => {
    const chunks: Array<Uint8Array> = []
    let length = 0
    let done = false
    // A sync flush at the input's end gives every byte data cut short holds, where a finish would fail it.
    const inflate = createInflateRaw({ finishFlush: constants.Z_SYNC_FLUSH })
    const finish = (end: Inflated["end"]) => {
      if (done) return
      done = true
      const consumed = inflate.bytesWritten
      inflate.destroy()
      resume(Effect.succeed({ output: joined(chunks, length), end, consumed }))
    }
    inflate.on("data", (chunk: Buffer) => {
      if (done) return
      if (length + chunk.length > room) {
        chunks.push(chunk.subarray(0, room - length))
        length = room
        return finish("room")
      }
      chunks.push(chunk)
      length += chunk.length
    })
    inflate.on("end", () => finish(inflate.bytesWritten < data.length ? "ended" : "input"))
    inflate.on("error", () => finish("fault"))
    inflate.end(data)
    return Effect.sync(() => inflate.destroy())
  })

/** Whether a member's trailer gives the CRC-32 and the length of `output`. */
const trailerMatches = (trailer: Uint8Array, output: Uint8Array): boolean => {
  const view = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength)
  return view.getUint32(0, true) === crc32(output) && view.getUint32(4, true) === output.length % 2 ** 32
}

/**
 * Parses a sitemap's first `maxBytes` bytes, read as UTF-8, the encoding
 * sitemaps.org asks of one, for its first `maxEntries` entries. Never fails:
 * what a fault leaves unreadable is left out, and what came before it is
 * kept.
 *
 * - The root element names the sitemap's kind, and the entries are its
 *   children `url` or `sitemap`, each taken at its end tag, so that one a
 *   fault or the byte bound cuts is left out. An entry's `loc` and `lastmod`
 *   are its first children of those names. The root's namespace, which is
 *   sitemaps.org's or one a site misspells or leaves out, is the one the
 *   entries and their fields must be in, so that an extension's own `loc`,
 *   as an image's, is never taken for the page's. A namespace's references
 *   are read, as an attribute's are.
 * - A `loc` is a URL, as written but for the blanks around it, resolved
 *   against `base`, the sitemap's own URL, as some sitemaps write one
 *   relative though sitemaps.org asks for absolute ones. An entry whose
 *   `loc` is missing, not UTF-8, longer than `maxDiscoveryUrlLength` as
 *   written or resolved, holds an element or is no http or https URL
 *   without user info, is left out. One that would take the characters of
 *   URL read past `maxUrlCharacters` ends the reading.
 * - A reference to one of XML's five entities or to a character, as `&amp;`
 *   or `&#38;`, is read as the character, and an `&` that starts none as
 *   itself, as a browser reads a page's text, since some sitemaps write a
 *   URL's `&` unescaped. A CDATA section is read as its text. No entity a
 *   document type declares is read, and no other document is.
 * - A comment, a processing instruction and a document type declaration are
 *   skipped, as are comments and processing instructions inside a document
 *   type's internal subset. Markup that is none of these, nor a tag, ends the
 *   reading, as does a tag down to an entry's fields with more than
 *   `maxDeclarations` namespace declarations or one it cannot read, since a
 *   declaration left unread could make an extension's element read as the
 *   sitemap's. End tags are matched to the elements they close down to an
 *   entry's fields, and one that closes another ends the reading; below the
 *   fields, where nothing is read, elements are counted and not named, so
 *   that what is kept of them does not grow with how deep they go.
 *
 * Each search for the end of a run of text or markup starts where the last
 * one ended, so that each byte is read a bounded number of times; and a
 * field or a declaration decodes no more of its text than its bound allows
 * (`textOf`). So the time a sitemap costs, and the memory it takes, are
 * bounded by its bytes, `maxEntries` and `maxUrlCharacters`. No regular
 * expression reads the body, but the contract's check of a `lastmod`, which
 * reads at most `maxLastModifiedLength` characters.
 *
 * Parsing holds its thread, so its caller can stop it: `stop` is asked once
 * every `stopEvery` units of the reading, a unit being a step, a run of
 * text or one piece of markup, or one byte or one attribute that a step
 * reads in a loop of its own, as a document type's or a tag's, so that no
 * one piece of markup, however long, is read whole before it is asked, but
 * for the search for the end of a comment, a processing instruction or a
 * CDATA section, one native search each, as `skippedMarkupEnd`'s stated
 * limit says. Once it says so, the reading ends with the entries taken
 * before, as at a fault, and `stop` is not asked again.
 */
export const parse = (body: Uint8Array, base: HttpUrl, stop: () => boolean = () => false): Sitemap => {
  const bytes = Buffer.from(body.buffer, body.byteOffset, Math.min(body.byteLength, maxBytes))
  let at = startsWith(bytes, 0, byteOrderMark) ? byteOrderMark.length : 0
  // The elements open, as far down as an entry's field; below that, how many more are open, unread.
  const open: Array<OpenElement> = []
  let deeper = 0
  let kind: "UrlSet" | "Index" | undefined
  let root: RootNamespace = { declared: "" }
  let entries = 0
  let urlCharacters = 0
  const urls: Array<SitemapUrl> = []
  const sitemaps: Array<HttpUrl> = []
  let entry: { loc?: FieldText; lastmod?: FieldText } = {}
  // The field whose text is being read: an entry's `loc` or `lastmod`.
  let field: FieldText | undefined
  const halted = haltedBy(stop)

  /** Counts `characters` of URL read; false when they pass `maxUrlCharacters`, which ends the reading. */
  const count = (characters: number): boolean => {
    urlCharacters += characters
    return urlCharacters <= maxUrlCharacters
  }

  /** Takes the entry that just ended; false when it ends the reading. */
  const takeEntry = (): boolean => {
    entries += 1
    const loc = entry.loc?.value()
    if (loc === undefined || loc === "") return true
    // An absolute http or https URL is parsed alone, and gives the URL it would against the sitemap's.
    const absolute = isAbsoluteHttp(loc)
    if (!count(loc.length + (absolute ? 0 : base.length))) return false
    const parsed = absolute ? URL.parse(loc) : URL.parse(loc, base)
    if (parsed === null) return true
    if (!count(parsed.href.length)) return false
    const url = httpUrlOf(parsed)
    if (url === undefined) return true
    if (kind === "Index") {
      sitemaps.push(url)
      return true
    }
    const lastmod = entry.lastmod?.value()
    // A copy, so that a short date keeps no longer run of the sitemap's text it was cut from.
    urls.push(lastmod !== undefined && isLastModified(lastmod) ? { url, lastModified: copyOf(lastmod) } : { url })
    return true
  }

  while (at < bytes.length) {
    if (entries === maxEntries || halted()) break
    const lessThan = bytes.indexOf(0x3c, at)
    const textEnd = lessThan === -1 ? bytes.length : lessThan
    if (field !== undefined && textEnd > at) field.addEncoded(bytes, at, textEnd, halted)
    // Text with no markup after it, as the byte bound cuts it, ends no field.
    if (lessThan === -1) break
    at = lessThan
    const next = bytes[at + 1]
    if (next === 0x21 || next === 0x3f) {
      const skipped = skippedMarkupEnd(bytes, at, field, halted)
      if (skipped === -1) break
      at = skipped
      continue
    }
    const tag = tagAt(bytes, at, open.length < fieldDepth, halted)
    if (tag === undefined) break
    at = tag.end
    if (tag.closing) {
      if (deeper > 0) {
        deeper -= 1
        continue
      }
      const element = open.pop()
      if (element === undefined || !bytes.subarray(tag.nameStart, tag.nameEnd).equals(element.name)) break
      const depth = open.length + 1
      if (depth === 1) break
      if (depth === entryDepth && element.read && !takeEntry()) break
      if (depth === fieldDepth) field = undefined
      continue
    }
    if (open.length === fieldDepth) {
      // An element inside a field, which is then not text alone and is left
      // out, or one further down, which nothing reads.
      field?.spoil()
      if (!tag.empty) deeper += 1
      continue
    }
    const parent = open.at(-1)
    const name = bytes.subarray(tag.nameStart, tag.nameEnd)
    const local = name.subarray(name.indexOf(0x3a) + 1)
    const depth = open.length + 1
    if (depth === 1) {
      kind = local.equals(urlsetName) ? "UrlSet" : local.equals(sitemapindexName) ? "Index" : undefined
      const found = kind === undefined ? undefined : rootNamespaceOf(name, tag.declarations)
      if (found === undefined) return { _tag: "Other" }
      root = found
    }
    const scope = withDeclarations(parent?.scope, tag.declarations, root)
    let isRead = depth === 1
    if (depth === entryDepth) {
      isRead = parent?.read === true && local.equals(kind === "Index" ? sitemapName : urlName) &&
        isInRootNamespace(name, scope, root)
      if (isRead) entry = {}
    } else if (depth === fieldDepth && parent?.read === true) {
      const which = local.equals(locName) ? "loc" : local.equals(lastmodName) ? "lastmod" : undefined
      // The first of each name is the entry's; a second is left unread.
      if (which !== undefined && entry[which] === undefined && isInRootNamespace(name, scope, root)) {
        isRead = true
        field = fieldText(which === "loc" ? maxDiscoveryUrlLength : maxLastModifiedLength)
        entry[which] = field
      }
    }
    if (tag.empty) {
      // An empty root holds no entry, and an empty field no text.
      if (depth === 1) break
      if (depth === entryDepth && isRead && !takeEntry()) break
      field = undefined
      continue
    }
    open.push({ name, scope, read: isRead })
  }
  if (kind === "Index") return { _tag: "Index", sitemaps }
  if (kind === "UrlSet") return { _tag: "UrlSet", urls }
  return { _tag: "Other" }
}

/**
 * How many units of its reading `parse` takes between two askings of its
 * `stop`: 1,024, so that the asking, as a reading of a clock, costs little
 * beside them, and a reading of a sitemap's most bytes asks it some 50,000
 * times at most.
 */
const stopEvery = 1_024

/**
 * Whether a reading should stop, asked once for each unit of it: `stop` is
 * asked at every `stopEvery`th, and once it has said so, every later asking
 * says so too, without asking it again.
 */
type Halted = () => boolean

/** The `Halted` of a reading `stop` stops. */
const haltedBy = (stop: () => boolean): Halted => {
  let units = 0
  let stopped = false
  return () => {
    if (!stopped && ++units % stopEvery === 0) stopped = stop()
    return stopped
  }
}

/** How deep a sitemap's root, its entries and their fields are: 1, 2 and 3. */
const entryDepth = 2
const fieldDepth = 3

const byteOrderMark = Uint8Array.of(0xef, 0xbb, 0xbf)
const urlsetName = Buffer.from("urlset")
const sitemapindexName = Buffer.from("sitemapindex")
const urlName = Buffer.from("url")
const sitemapName = Buffer.from("sitemap")
const locName = Buffer.from("loc")
const lastmodName = Buffer.from("lastmod")
const xmlns = Buffer.from("xmlns")
const commentStart = Buffer.from("<!--")
const commentEnd = Buffer.from("-->")
const cdataStart = Buffer.from("<![CDATA[")
const cdataEnd = Buffer.from("]]>")
const doctypeStart = Buffer.from("<!DOCTYPE")
const processingStart = Buffer.from("<?")
const processingEnd = Buffer.from("?>")
const closingAngle = Buffer.from(">")

/**
 * Where the markup that starts with `<!` or `<?` at `at` ends: a comment, a
 * processing instruction or a document type declaration, which the reading
 * skips, or a CDATA section, whose text goes to `field`. The index right
 * after it, or -1 when the bytes end first or it is none of these.
 *
 * A stated limit: the search for the end of a comment, a processing
 * instruction or a CDATA section is one native search, which `halted` cannot
 * stop, so a reading stopped while it runs ends once it does, as long after
 * as one search takes over a body of at most `maxBytes`: 181 ms measured
 * for a CDATA section of 48 MiB on Node 26. It is not cut into pieces that
 * ask `halted` between them, since that bound holds it.
 */
const skippedMarkupEnd = (bytes: Buffer, at: number, field: FieldText | undefined, halted: Halted): number => {
  if (startsWith(bytes, at, commentStart)) return after(bytes.indexOf(commentEnd, at + commentStart.length), commentEnd)
  if (startsWith(bytes, at, processingStart)) {
    return after(bytes.indexOf(processingEnd, at + processingStart.length), processingEnd)
  }
  if (startsWith(bytes, at, doctypeStart)) {
    return after(doctypeEnd(bytes, at + doctypeStart.length, halted), closingAngle)
  }
  if (startsWith(bytes, at, cdataStart)) {
    const end = bytes.indexOf(cdataEnd, at + cdataStart.length)
    if (end !== -1) field?.addRaw(bytes, at + cdataStart.length, end)
    return after(end, cdataEnd)
  }
  // Any other `<!` is markup no sitemap holds.
  return -1
}

/** The index right after `marker`, found at `end`, or -1 when it was not found. */
const after = (end: number, marker: Buffer): number => end === -1 ? -1 : end + marker.length

/**
 * Where a document type declaration that starts before `from` ends: the
 * index of its `>`, past any internal subset in brackets, any quoted literal,
 * and any comment or processing instruction inside the subset; or -1, as
 * when the reading is `halted` first, a byte at a time. Nothing it declares
 * is read.
 */
const doctypeEnd = (bytes: Buffer, from: number, halted: Halted): number => {
  let quote = 0
  let brackets = 0
  for (let index = from; index < bytes.length; index++) {
    if (halted()) return -1
    const byte = bytes[index] ?? 0
    if (quote !== 0) {
      if (byte === quote) quote = 0
    } else if (byte === 0x22 || byte === 0x27) {
      quote = byte
    } else if (brackets > 0 && (startsWith(bytes, index, commentStart) || startsWith(bytes, index, processingStart))) {
      const [start, end] = startsWith(bytes, index, commentStart)
        ? [commentStart, commentEnd]
        : [processingStart, processingEnd]
      const found = bytes.indexOf(end, index + start.length)
      if (found === -1) return -1
      index = found + end.length - 1
    } else if (byte === 0x5b) {
      brackets++
    } else if (byte === 0x5d) {
      brackets = Math.max(0, brackets - 1)
    } else if (byte === 0x3e && brackets === 0) {
      return index
    }
  }
  return -1
}

/** An element open, as far down as a field: its name, its namespaces' scope, and whether it is read. */
interface OpenElement {
  readonly name: Buffer
  readonly scope: NamespaceScope | undefined
  readonly read: boolean
}

/**
 * The root's namespace, which the entries and their fields must be in: the
 * text a declaration gives it, `""` for none; or, for a prefix no
 * declaration binds, that prefix, which only the same prefix, unbound too,
 * matches.
 */
type RootNamespace = { readonly declared: string } | { readonly unbound: string }

/**
 * The namespace of a root named `name`, by its own declarations, the last
 * one of a prefix winning; none when its prefix is not UTF-8.
 */
const rootNamespaceOf = (name: Buffer, declarations: ReadonlyArray<Declaration>): RootNamespace | undefined => {
  const prefix = prefixOf(name)
  if (prefix === undefined) return undefined
  let declared: string | undefined
  for (const declaration of declarations) {
    if (declaration.prefix === prefix) declared = declaration.namespace
  }
  if (declared !== undefined) return { declared }
  return prefix === "" ? { declared: "" } : { unbound: prefix }
}

/**
 * Whether each prefix an element declares, `""` for the default namespace,
 * names the root's namespace, then its parent's scope. Each declaration's
 * text is compared with the root's once, as it is read, and is not kept, so
 * that what a parse keeps of declarations is bounded by the elements open.
 * Each element with declarations adds a level, and keeps no copy of the
 * levels above it; a lookup reads at most one level for each element open,
 * three.
 */
interface NamespaceScope {
  readonly declared: ReadonlyMap<string, boolean>
  readonly parent: NamespaceScope | undefined
}

/** `parent`'s scope with an element's own declarations over it, the last one of a prefix winning. */
const withDeclarations = (
  parent: NamespaceScope | undefined,
  declarations: ReadonlyArray<Declaration>,
  root: RootNamespace
): NamespaceScope | undefined =>
  declarations.length === 0 ? parent : {
    declared: new Map(
      declarations.map(({ namespace, prefix }) => [prefix, "declared" in root && namespace === root.declared])
    ),
    parent
  }

/** Whether `scope` binds `prefix` to the root's namespace, nearest first; none when it does not bind it. */
const lookUp = (scope: NamespaceScope | undefined, prefix: string): boolean | undefined => {
  for (let level = scope; level !== undefined; level = level.parent) {
    const isRoot = level.declared.get(prefix)
    if (isRoot !== undefined) return isRoot
  }
  return undefined
}

/**
 * Whether an element named `name` is in the root's namespace, by its prefix
 * in `scope`: without a prefix or a default declared, it is in none, `""`;
 * and with a prefix no declaration binds, only when the root's prefix is the
 * same and unbound too.
 */
const isInRootNamespace = (name: Buffer, scope: NamespaceScope | undefined, root: RootNamespace): boolean => {
  const prefix = prefixOf(name)
  if (prefix === undefined) return false
  const bound = lookUp(scope, prefix)
  if (bound !== undefined) return bound
  return prefix === "" ? "declared" in root && root.declared === "" : "unbound" in root && root.unbound === prefix
}

/** The prefix of an element's name, `""` for none; none when it is not UTF-8. */
const prefixOf = (name: Buffer): string | undefined => {
  const colon = name.indexOf(0x3a)
  return colon === -1 ? "" : strictText(name.subarray(0, colon))
}

/** A namespace declaration of a tag: `xmlns`'s, with the prefix `""`, or `xmlns:<prefix>`'s. */
interface Declaration {
  readonly prefix: string
  readonly namespace: string
}

const noDeclarations: ReadonlyArray<Declaration> = []

/**
 * The most namespace declarations a tag down to an entry's fields may make:
 * 64, far more than any sitemap's root makes for the extensions it uses. A
 * tag with more ends the reading, so that what a tag's declarations keep is
 * bounded, and none is left unread.
 */
const maxDeclarations = 64

/**
 * The most characters of a namespace a tag declares, its references read:
 * 2,048, far more than sitemaps.org's and its extensions' run to. A longer
 * one ends the reading, so that a declaration costs a bounded time to
 * decode and to compare.
 */
export const maxNamespaceLength = 2_048

/** A start or end tag: where its name is, whether it ends an element or is empty (`/>`), where it ends, and its declarations. */
interface Tag {
  readonly nameStart: number
  readonly nameEnd: number
  readonly closing: boolean
  readonly empty: boolean
  /** The index right after its `>`. */
  readonly end: number
  readonly declarations: ReadonlyArray<Declaration>
}

/**
 * The tag that starts with the `<` at `at`, with its namespace declarations
 * when `declarations` asks for them; none when it is no tag as XML writes
 * one, the bytes end before its `>`, or, when its declarations are read, it
 * makes more than `maxDeclarations` or one that cannot be read
 * (`declarationOf`). An attribute's value is searched for its closing quote
 * once, so a `>` inside it does not end the tag. None, too, once the reading
 * is `halted`, which each attribute and each byte of a name or a run of
 * blanks asks.
 */
const tagAt = (bytes: Buffer, at: number, declarations: boolean, halted: Halted): Tag | undefined => {
  const closing = bytes[at + 1] === 0x2f
  const nameStart = at + (closing ? 2 : 1)
  const nameEnd = nameEndAt(bytes, nameStart, halted)
  if (nameEnd === nameStart || halted()) return undefined
  let found: Array<Declaration> | undefined
  let index = nameEnd
  for (;;) {
    while (isBlank(bytes[index] ?? 0) && !halted()) index++
    if (halted()) return undefined
    if (index >= bytes.length) return undefined
    const byte = bytes[index]
    const empty = byte === 0x2f && !closing
    if (empty && bytes[index + 1] !== 0x3e) return undefined
    if (byte === 0x3e || empty) {
      return { nameStart, nameEnd, closing, empty, end: index + (empty ? 2 : 1), declarations: found ?? noDeclarations }
    }
    if (closing) return undefined
    // An attribute: its name, `=`, and its value in quotes.
    const attributeStart = index
    index = nameEndAt(bytes, index, halted)
    if (index === attributeStart) return undefined
    const attributeEnd = index
    while (isBlank(bytes[index] ?? 0) && !halted()) index++
    if (bytes[index] !== 0x3d) return undefined
    index++
    while (isBlank(bytes[index] ?? 0) && !halted()) index++
    const quote = bytes[index] ?? 0
    if (quote !== 0x22 && quote !== 0x27) return undefined
    const valueEnd = bytes.indexOf(quote, index + 1)
    if (valueEnd === -1) return undefined
    if (declarations) {
      const declaration = declarationOf(bytes, attributeStart, attributeEnd, index + 1, valueEnd, halted)
      if (declaration === "unreadable") return undefined
      if (declaration !== undefined) {
        found ??= []
        if (found.length === maxDeclarations) return undefined
        found.push(declaration)
      }
    }
    index = valueEnd + 1
  }
}

/**
 * The declaration an attribute makes, when its name is `xmlns` or
 * `xmlns:<prefix>`; none for any other attribute; and `unreadable` when its
 * prefix is not UTF-8, or its value is not UTF-8 or longer than
 * `maxNamespaceLength` once its references are read.
 */
const declarationOf = (
  bytes: Buffer,
  nameStart: number,
  nameEnd: number,
  valueStart: number,
  valueEnd: number,
  halted: Halted
): Declaration | "unreadable" | undefined => {
  if (!startsWith(bytes, nameStart, xmlns) || nameEnd < nameStart + xmlns.length) return undefined
  const prefixed = nameEnd > nameStart + xmlns.length
  if (prefixed && bytes[nameStart + xmlns.length] !== 0x3a) return undefined
  const prefix = prefixed ? strictText(bytes.subarray(nameStart + xmlns.length + 1, nameEnd)) : ""
  const namespace = prefix === undefined ? undefined : textOf(bytes, valueStart, valueEnd, maxNamespaceLength, halted)
  return prefix === undefined || namespace === undefined ? "unreadable" : { prefix, namespace }
}

/**
 * The index of the first byte at or after `at` that ends a name: a blank,
 * `/`, `=`, `<`, `>`, or the bytes' end; or where the reading was `halted`.
 */
const nameEndAt = (bytes: Buffer, at: number, halted: Halted): number => {
  let index = at
  while (index < bytes.length && !halted()) {
    const byte = bytes[index] ?? 0
    if (isBlank(byte) || byte === 0x2f || byte === 0x3d || byte === 0x3c || byte === 0x3e) break
    index++
  }
  return index
}

/** XML's blanks: the space, the tab, the carriage return and the line feed. */
const isBlank = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a

/** Whether `bytes` hold `sequence` at `at`. */
const startsWith = (bytes: Uint8Array, at: number, sequence: Uint8Array): boolean => {
  if (at + sequence.length > bytes.length) return false
  for (let index = 0; index < sequence.length; index++) {
    if (bytes[at + index] !== sequence[index]) return false
  }
  return true
}

// Keeps a byte order mark inside a text as the character it is: only a document's first bytes hold one that is not.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** `bytes` as UTF-8, or none when they are not. */
const strictText = (bytes: Uint8Array): string | undefined => {
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * `bytes` as UTF-8, when they are and hold at most `most` UTF-16 code units;
 * otherwise none. Bytes that must hold more are not decoded: a code unit
 * takes at most three bytes, so more than three bytes for each unit allowed
 * hold more units than that. So what is decoded is bounded by `most`,
 * however many bytes there are.
 */
const textWithin = (bytes: Uint8Array, most: number): string | undefined => {
  if (bytes.length > 3 * most) return undefined
  const text = strictText(bytes)
  return text !== undefined && text.length <= most ? text : undefined
}

/**
 * The text from `start` to `end`, UTF-8, with each reference read as the
 * character it stands for and an `&` that starts none as itself
 * (`referenceAt`); none when it is not UTF-8 or holds more than `most`
 * UTF-16 code units, which it stops reading at (`textWithin`). A reference
 * is one character however many leading zeros it is written with. A run
 * between two `&`s never cuts a character, which no byte of a longer UTF-8
 * sequence can end. Each byte is read at most twice: once in a reference
 * that turns out to be none, and once in the run after its `&`.
 */
const textOf = (bytes: Buffer, start: number, end: number, most: number, halted: Halted): string | undefined => {
  let text = ""
  let at = start
  while (at < end) {
    // Searched up to `end` alone, so that no byte past the text is read for it.
    const ampersand = bytes.subarray(at, end).indexOf(0x26)
    const runEnd = ampersand === -1 ? end : at + ampersand
    const run = textWithin(bytes.subarray(at, runEnd), most - text.length)
    if (run === undefined) return undefined
    text += run
    if (runEnd === end) break
    const reference = referenceAt(bytes, runEnd, end, halted)
    text += reference?.character ?? "&"
    if (text.length > most) return undefined
    at = reference?.end ?? runEnd + 1
  }
  return text
}

/** The text of an entry's field, read a run at a time (`fieldText`). */
interface FieldText {
  /** The text, the blanks around it taken off, or none when it is left out. */
  readonly value: () => string | undefined
  /** Leaves the field out, as one that holds an element. */
  readonly spoil: () => void
  /** Adds the text from `start` to `end`, between markup, its references read. */
  readonly addEncoded: (bytes: Buffer, start: number, end: number, halted: Halted) => void
  /** Adds a CDATA section's text, from `start` to `end`, as it is. */
  readonly addRaw: (bytes: Buffer, start: number, end: number) => void
}

/**
 * How many characters of blanks a field's text may hold beside the most its
 * text takes: far more than the indentation and line breaks a sitemap puts
 * around a `loc` or a `lastmod`.
 */
const blanksRoom = 1_024

/**
 * A field's text, as its runs are read. It is left out, and reads nothing
 * more, once it holds more than `most` and `blanksRoom` characters, blanks
 * included, an element, or bytes that are not UTF-8; and no more of its
 * bytes are decoded than those characters allow (`textOf`), so that what a
 * field costs to decode is bounded by its bound alone. Its value is none,
 * too, when its text without the blanks around it is longer than `most`.
 */
const fieldText = (most: number): FieldText => {
  const limit = most + blanksRoom
  let text = ""
  let spoiled = false
  const spoil = () => {
    spoiled = true
    text = ""
  }
  const add = (decode: (room: number) => string | undefined) => {
    if (spoiled) return
    const piece = decode(limit - text.length)
    if (piece === undefined) return spoil()
    text += piece
  }
  return {
    value: () => {
      if (spoiled) return undefined
      let start = 0
      let end = text.length
      while (start < end && isBlank(text.charCodeAt(start))) start++
      while (end > start && isBlank(text.charCodeAt(end - 1))) end--
      return end - start > most ? undefined : text.slice(start, end)
    },
    spoil,
    addEncoded: (bytes, start, end, halted) => add((room) => textOf(bytes, start, end, room, halted)),
    addRaw: (bytes, start, end) => add((room) => textWithin(bytes.subarray(start, end), room))
  }
}

/** The characters XML's five predefined entities stand for, by name. */
const entities: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", "\""],
  ["apos", "'"]
])

/** The longest name of the five entities, `quot`'s and `apos`'s. */
const maxEntityNameLength = 4

/**
 * The reference that starts with the `&` at `at`, before `end`: the
 * character it stands for, and the index right after its `;`; none when it
 * is no reference to one of XML's five entities or to a character XML
 * allows. A reference to a character may have any number of leading zeros,
 * as XML allows; its digits are read once, and its value held no higher than
 * past U+10FFFF, which no character is.
 */
const referenceAt = (
  bytes: Buffer,
  at: number,
  end: number,
  halted: Halted
): { readonly character: string; readonly end: number } | undefined => {
  if (bytes[at + 1] === 0x23) {
    const hex = bytes[at + 2] === 0x78
    const isDigitOf = hex ? isHexDigit : isDigit
    const digitsStart = at + (hex ? 3 : 2)
    let index = digitsStart
    let code = 0
    while (index < end && isDigitOf(bytes[index] ?? 0) && !halted()) {
      code = Math.min(code * (hex ? 16 : 10) + digitValue(bytes[index] ?? 0), pastUnicode)
      index++
    }
    if (index === digitsStart || index >= end || bytes[index] !== 0x3b || !isXmlCharacter(code)) return undefined
    return { character: String.fromCodePoint(code), end: index + 1 }
  }
  let index = at + 1
  while (index < end && index - at <= maxEntityNameLength && isLetter(bytes[index] ?? 0)) index++
  if (index >= end || bytes[index] !== 0x3b) return undefined
  const character = entities.get(bytes.toString("latin1", at + 1, index))
  return character === undefined ? undefined : { character, end: index + 1 }
}

/** One past the last code point, U+10FFFF. */
const pastUnicode = 0x110000

const isDigit = (byte: number): boolean => byte >= 0x30 && byte <= 0x39
const isHexDigit = (byte: number): boolean =>
  isDigit(byte) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66)
const isLetter = (byte: number): boolean => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)

/** The value of a decimal or hex digit's byte. */
const digitValue = (byte: number): number => byte <= 0x39 ? byte - 0x30 : (byte | 0x20) - 0x57

/** Whether XML 1.0 allows the code point in a document: the tab, the line breaks, and all else but the other controls, the surrogates, U+FFFE and U+FFFF. */
const isXmlCharacter = (code: number): boolean =>
  code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)

/**
 * Whether `loc` starts with `http://` or `https://`, in any letter case: a
 * URL the parser reads as absolute whatever the sitemap's URL is, so that it
 * is parsed alone, and the sitemap's URL is not parsed again for it. Any
 * other, as `https:/a`, which takes the sitemap's host when its scheme is the
 * sitemap's, is resolved against it.
 */
const isAbsoluteHttp = (loc: string): boolean => {
  const head = loc.slice(0, 8).toLowerCase()
  return head.startsWith("http://") || head === "https://"
}

/**
 * `url` as an `HttpUrl`: none when it is not an http or https URL without
 * user info, or longer than `maxDiscoveryUrlLength`, which no discovery
 * loads. Those are the checks `HttpUrl` makes, made here on the URL as
 * parsed, so that it is not parsed again to make one.
 */
const httpUrlOf = (url: URL): HttpUrl | undefined => {
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (url.username !== "" || url.password !== "" || url.href.length > maxDiscoveryUrlLength) return undefined
  return HttpUrl.make(url.href, { disableChecks: true })
}

/** A string of its own with `text`'s characters, which keeps nothing that `text` was sliced from. */
const copyOf = (text: string): string => strictUtf8.decode(utf8.encode(text))
