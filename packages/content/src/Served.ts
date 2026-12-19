// SPDX-License-Identifier: AGPL-3.0-only
import htmlEncodingSniffer from "html-encoding-sniffer"
import { computedMIMEType, MIMEType } from "whatwg-mimetype"
import { maxFormatsLength } from "xrio-contract"

/** A response header, as received: a name may come more than once. */
interface Header {
  readonly name: string
  readonly value: string
}

/** A response as a server sent it, before any browser built a document of it. */
export interface ServedResponse {
  /** The body, without its content encoding, such as gzip. */
  readonly body: Uint8Array
  /** The response's headers, in the order received. */
  readonly headers: ReadonlyArray<Header>
  /**
   * The body as text, when it was had only as the text a browser decoded it
   * to, by the encoding it declares: the text a page of it holds, which is
   * not decoded again. `body` is then that text's bytes in UTF-8, which tell
   * its media type as the bytes sent would, since the signatures sniffed are
   * ASCII.
   */
  readonly text?: string
}

/** The values of every header named `name`, in order. */
const valuesOf = (headers: ReadonlyArray<Header>, name: string) =>
  headers.filter((header) => header.name.toLowerCase() === name).map((header) => header.value)

/**
 * Whether a response forbids sniffing its type: its first
 * `X-Content-Type-Options` value is `nosniff`, as the Fetch standard's
 * "determine nosniff" reads it, and as Chrome honors for a navigation.
 */
const forbidsSniffing = (headers: ReadonlyArray<Header>) =>
  valuesOf(headers, "x-content-type-options").flatMap(splitHeaderValue)[0]?.toLowerCase() === "nosniff"

/**
 * What a response is, read as a page: a page, with the text the server sent
 * and the HTML a browser would build of it; a PDF, whose text is read from
 * its body; a file a browser downloads, by its media type; or something a
 * browser shows that is no page, such as an image, by its media type.
 */
export type Served =
  | {
    readonly _tag: "Page"
    /**
     * The media type the body was read as, its essence, sniffed where its
     * headers name none: as `text/html`, `image/svg+xml` or `text/plain`.
     */
    readonly mediaType: string
    /** The body as text, decoded as `readServed` says. */
    readonly text: string
    /**
     * The page's HTML: the text itself for HTML, SVG and XML with an element
     * in the XHTML, SVG or MathML namespace, and otherwise a `<pre>` document
     * of the text; or none for text whose `<pre>` document would be longer
     * than the HTML Content parses (`maxFormatsLength`), which is not made,
     * since its escapes can make it several times the text's length.
     */
    readonly html: string | undefined
    /**
     * Whether a browser shows it as its text, in a `<pre>` of its own, as
     * `html` holds it: plain text and JSON. XML that a browser does not render
     * as a page is in a `<pre>` too, but a browser shows it in a tree viewer
     * of its own or, with a stylesheet, renders it.
     */
    readonly shownAsText: boolean
  }
  | { readonly _tag: "Pdf" }
  | { readonly _tag: "Download"; readonly mediaType: string }
  | { readonly _tag: "NotAPage"; readonly mediaType: string }

/**
 * Splits a header's value on its commas, outside quoted strings, as the
 * Fetch standard's "get, decode, and split" does, so that each type of a
 * `Content-Type` that lists several is read on its own.
 */
const splitHeaderValue = (value: string): Array<string> => {
  const parts: Array<string> = []
  let part = ""
  let quoted = false
  for (let index = 0; index < value.length; index++) {
    const character = value[index] ?? ""
    if (character === "\\" && quoted) {
      part += character + (value[index + 1] ?? "")
      index++
      continue
    }
    if (character === "\"") quoted = !quoted
    if (character === "," && !quoted) {
      parts.push(part.trim())
      part = ""
      continue
    }
    part += character
  }
  parts.push(part.trim())
  return parts
}

/**
 * The response's media type, as the Fetch standard extracts it from every
 * `Content-Type` value: the last that parses, keeping the charset of an
 * earlier one of the same type when it names none; with that value as sent,
 * which the MIME Sniffing Standard reads for a server known to mislabel
 * binary files as text. `undefined` when none parses, and the body is then
 * sniffed.
 */
const extractMediaType = (values: ReadonlyArray<string>) => {
  let found: { readonly type: MIMEType; readonly sent: string } | undefined
  let essence: string | undefined
  let charset: string | undefined
  for (const value of values.flatMap(splitHeaderValue)) {
    const parsed = MIMEType.parse(value)
    if (parsed === null || parsed.essence === "*/*") continue
    found = { type: parsed, sent: value }
    if (parsed.essence !== essence) {
      essence = parsed.essence
      charset = parsed.parameters.get("charset")
    } else if (!parsed.parameters.has("charset") && charset !== undefined) {
      parsed.parameters.set("charset", charset)
    }
  }
  return found
}

/**
 * Whether a `Content-Disposition` header asks for the body to be saved as a
 * file: any disposition type but `inline`, as RFC 6266 has a recipient treat
 * one it does not know. A header without a type, such as `filename=a.html`
 * alone, is inline, as Chrome reads it.
 */
const isAttachment = (header: string | undefined) => {
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? ""
  return type !== "" && !type.includes("=") && type !== "inline"
}

// The types the MIME Sniffing Standard sniffs a body for, as if it had none.
const unknownTypes: ReadonlySet<string> = new Set(["unknown/unknown", "application/unknown"])

// The start of a body without a type that Chrome reads as HTML: after white
// space, one of `kSniffableTags` in `net/base/mime_sniffer.cc`, compared as a
// prefix in any case, whatever follows it. So `<article>` is HTML by `<a`, as
// Chrome for Testing 156 read it, where the MIME Sniffing Standard asks for a
// space or `>` after each tag.
const chromeHtmlStart =
  /^[\t\n\v\f\r ]*<(?:!doctype html|script|html|!--|head|iframe|h1|div|font|table|a|style|title|b|body|br|p)/i

// The same list's first entry, read as XML.
const chromeXmlStart = /^[\t\n\v\f\r ]*<\?xml/

/**
 * How many of a body's first bytes `readServed` reads to tell what the
 * response is: Chrome's window for sniffing, `kMaxBytesToSniff` in
 * `net/base/mime_sniffer.h`, 1,024, the widest it reads, where the MIME
 * Sniffing Standard reads 1,445.
 */
export const sniffedBytes = 1024

// How many bytes Chrome looks for those tags in: `SniffForHTML` cuts a body to
// 512. A tag past them leaves the body to the other rules, as Chrome for
// Testing 156 read an untyped page with 600 spaces before its doctype as text.
const tagWindow = 512

const htmlTypes: ReadonlySet<string> = new Set(["text/html", "application/xhtml+xml"])

// An SVG, which Chrome builds a document of, as Chrome for Testing 156 did,
// though its type is an image's.
const svgType = "image/svg+xml"

/**
 * The `text/` types Chrome downloads rather than shows: Blink's own list,
 * `kUnsupportedTextTypes` in `third_party/blink/common/mime_util/mime_util.cc`.
 */
const downloadedTextTypes: ReadonlySet<string> = new Set([
  "text/calendar",
  "text/x-calendar",
  "text/x-vcalendar",
  "text/vcalendar",
  "text/vcard",
  "text/x-vcard",
  "text/directory",
  "text/ldif",
  "text/qif",
  "text/x-qif",
  "text/x-csv",
  "text/x-vcf",
  "text/rtf",
  "text/comma-separated-values",
  "text/csv",
  "text/tab-separated-values",
  "text/tsv",
  "text/ofx",
  "text/vnd.sun.j2me.app-descriptor",
  "text/x-ms-iqy",
  "text/x-ms-odc",
  "text/x-ms-rqy",
  "text/x-ms-contact"
])

/** The types besides `text/*` that Blink's same file says Chrome shows: JSON, some XML and script. */
const shownTextTypes: ReadonlySet<string> = new Set([
  "application/json",
  "application/xml",
  "application/atom+xml",
  "application/rss+xml",
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript"
])

/**
 * Whether Chrome shows a type itself: any `text/` type but those it
 * downloads, JSON, script, and the XML types, which Chrome shows in its tree
 * viewer or renders.
 */
const isShownByChrome = (essence: string) =>
  (essence.startsWith("text/") && !downloadedTextTypes.has(essence)) || shownTextTypes.has(essence) ||
  (essence.startsWith("application/") && essence.endsWith("+json"))

/**
 * The images Chrome shows: Blink's `kSupportedImageTypes`, in the same
 * file, with AVIF, whose decoder desktop builds have. Chrome downloads any
 * other image, as Chrome for Testing 156 downloaded an `image/tiff` page.
 */
const shownImageTypes: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/pjpeg",
  "image/jpg",
  "image/webp",
  "image/png",
  "image/apng",
  "image/gif",
  "image/bmp",
  "image/vnd.microsoft.icon",
  "image/x-icon",
  "image/x-xbitmap",
  "image/x-png",
  "image/avif"
])

/** The type of a PDF, which Chrome shows in its PDF viewer. */
const pdfType = "application/pdf"

/**
 * Types Chrome saves as a file, under which servers send PDFs:
 * `application/octet-stream`, the standard type for bytes of no stated kind;
 * `binary/octet-stream`, a nonstandard form of it some servers send;
 * `application/x-pdf`, an old name for a PDF's type, which Chrome's PDF
 * viewer does not take; and `application/force-download`, which some servers
 * send to have any file saved. Chrome for Testing 156 downloaded a PDF sent
 * under each, and showed the same bytes sent as `application/pdf` in its
 * viewer. A body under one of them is a PDF only when its first bytes say so.
 */
const savedTypes: ReadonlySet<string> = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-pdf",
  "application/force-download"
])

// How many first bytes say a body is a PDF: its signature, `%PDF-`.
const startsAsPdfBytes = 5

/** Whether a body starts as a PDF's does, with `%PDF-`, as Chrome names a PDF by its first bytes. */
const startsAsPdf = (body: Uint8Array) => Buffer.from(body.subarray(0, startsAsPdfBytes)).toString("latin1") === "%PDF-"

/**
 * Whether Chrome shows a type in a viewer of its own, which is no page: an
 * image it shows, a sound or a video. Every sound and video counts, though
 * Chrome downloads one it cannot play: either way the Fetch fails.
 */
const isShownInAViewer = (essence: string) =>
  shownImageTypes.has(essence) || essence.startsWith("audio/") || essence.startsWith("video/")

// The namespaces Blink renders whatever the XML type that brings them.
const renderedNamespaces: ReadonlySet<string> = new Set([
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1998/Math/MathML"
])

const isSpace = (character: string | undefined) =>
  character === " " || character === "\t" || character === "\n" || character === "\r"

// Where markup that holds no element ends, by how it starts: a comment, a
// CDATA section and a processing instruction.
const skipped: ReadonlyArray<readonly [start: string, end: string]> = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<?", "?>"]
]

/**
 * Reads a start tag's attributes from `from`, the character after its name:
 * where the tag ends, past its `>`, and whether it closes itself; `undefined`
 * when a quoted value or the tag never ends. Each namespace it declares goes
 * to `bind`, the default one under the prefix `""`. Each character is read
 * once.
 */
const readAttributes = (text: string, from: number, bind: (prefix: string, namespace: string) => void) => {
  let index = from
  while (index < text.length) {
    const character = text[index]
    if (character === ">") return { end: index + 1, selfClosing: false }
    if (character === "/" && text[index + 1] === ">") return { end: index + 2, selfClosing: true }
    if (isSpace(character) || character === "/") {
      index++
      continue
    }
    const keyStart = index
    while (index < text.length && !isSpace(text[index]) && !"=/>".includes(text[index] ?? "")) index++
    const key = text.slice(keyStart, index)
    while (isSpace(text[index])) index++
    if (text[index] !== "=") continue
    index++
    while (isSpace(text[index])) index++
    const quote = text[index]
    let value: string
    if (quote === "\"" || quote === "'") {
      const close = text.indexOf(quote, index + 1)
      if (close === -1) return undefined
      value = text.slice(index + 1, close)
      index = close + 1
    } else {
      const valueStart = index
      while (index < text.length && !isSpace(text[index]) && text[index] !== ">") index++
      value = text.slice(valueStart, index)
    }
    if (key === "xmlns") bind("", decodeReferences(value))
    else if (key.startsWith("xmlns:")) bind(key.slice("xmlns:".length), decodeReferences(value))
  }
  return undefined
}

// XML's predefined entities, and its character references, decimal or hexadecimal.
const references = /&(?:(amp|lt|gt|quot|apos)|#([0-9]+)|#x([0-9a-fA-F]+));/g
const predefined: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" }

/**
 * An attribute's value as XML reads it: its references replaced, so that
 * `http://www.w3.org/1999/xhtm&#108;` names the XHTML namespace. Other
 * entities, which a document type declares, are left as written.
 */
const decodeReferences = (value: string) =>
  value.replace(
    references,
    (reference, name: string | undefined, decimal: string | undefined, hex: string | undefined) => {
      if (name !== undefined) return predefined[name] ?? reference
      const code = decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number.parseInt(decimal, 10)
      return code <= 0x10ffff ? String.fromCodePoint(code) : reference
    }
  )

/**
 * Where a document type declaration that starts before `from` ends, past its
 * `>`: its internal subset, in brackets, and the quoted strings, comments and
 * processing instructions in either may hold any `>`, `]` or quote.
 * `undefined` when it never ends. Each character is read once.
 */
const declarationEnd = (text: string, from: number): number | undefined => {
  let index = from
  let inSubset = false
  while (index < text.length) {
    const character = text[index]
    if (character === "\"" || character === "'") {
      const close = text.indexOf(character, index + 1)
      if (close === -1) return undefined
      index = close + 1
    } else if (text.startsWith("<!--", index)) {
      const close = text.indexOf("-->", index + 4)
      if (close === -1) return undefined
      index = close + 3
    } else if (text.startsWith("<?", index)) {
      const close = text.indexOf("?>", index + 2)
      if (close === -1) return undefined
      index = close + 2
    } else if (character === "[") {
      inSubset = true
      index++
    } else if (character === "]") {
      inSubset = false
      index++
    } else if (character === ">" && !inSubset) {
      return index + 1
    } else {
      index++
    }
  }
  return undefined
}

/**
 * Whether XML text is a document Chrome renders rather than shows in its
 * tree viewer: Blink renders one once it has seen an element in the XHTML,
 * SVG or MathML namespace (`HasNoStyleInformation` in
 * `xml_document_parser.cc`), as Chrome for Testing 156 rendered XHTML sent as
 * `application/xml`, SVG sent as `text/xml`, and an Atom feed with XHTML
 * content. Each element's namespace is resolved from the declarations in
 * scope, its own included, their references decoded; a declaration no
 * element uses, and markup in a comment, a CDATA section, a processing
 * instruction or a document type declaration, put no element in a
 * namespace. The XML is not checked to be well formed: XML with such an
 * element is the text itself here, whatever else it holds, malformed or
 * styled. XML with none is a `<pre>` document, this Mode's choice, though
 * Chrome renders some of it, such as XML a stylesheet styles or transforms.
 *
 * One pass over the text, each character read once, and each binding kept
 * once: a scan that went back over a body, or copied the bindings in scope
 * at each element, would let a small response hold the thread for minutes or
 * take the process's memory.
 */
const isRenderedXml = (text: string): boolean => {
  // Each prefix's namespaces, the one in scope last, the default one under
  // `""`; and for each open element, the prefixes it bound, which its end
  // takes back. Each binding is kept once, whatever the depth.
  const bindings = new Map<string, Array<string>>()
  const open: Array<ReadonlyArray<string>> = []
  const unbind = (prefixes: ReadonlyArray<string>) => {
    for (const prefix of prefixes) bindings.get(prefix)?.pop()
  }
  let index = 0
  for (;;) {
    const start = text.indexOf("<", index)
    if (start === -1) return false
    const markup = skipped.find(([opener]) => text.startsWith(opener, start))
    if (markup !== undefined) {
      const close = text.indexOf(markup[1], start + markup[0].length)
      if (close === -1) return false
      index = close + markup[1].length
      continue
    }
    if (text.startsWith("<!", start)) {
      const end = declarationEnd(text, start + 2)
      if (end === undefined) return false
      index = end
      continue
    }
    const closing = text[start + 1] === "/"
    let cursor = start + (closing ? 2 : 1)
    const nameStart = cursor
    while (cursor < text.length && !isSpace(text[cursor]) && !"/><".includes(text[cursor] ?? "")) cursor++
    const name = text.slice(nameStart, cursor)
    if (name === "") {
      index = start + 1
      continue
    }
    if (closing) {
      unbind(open.pop() ?? [])
      index = cursor
      continue
    }
    const bound: Array<string> = []
    const read = readAttributes(text, cursor, (prefix, namespace) => {
      const namespaces = bindings.get(prefix) ?? []
      namespaces.push(namespace)
      bindings.set(prefix, namespaces)
      bound.push(prefix)
    })
    if (read === undefined) return false
    const prefix = name.includes(":") ? name.slice(0, name.indexOf(":")) : ""
    if (renderedNamespaces.has(bindings.get(prefix)?.at(-1) ?? "")) return true
    if (read.selfClosing) unbind(bound)
    else open.push(bound)
    index = read.end
  }
}

/** The encoding a byte order mark at the start of `body` names. */
const byteOrderMark = (body: Uint8Array): string | undefined => {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return "UTF-8"
  if (body[0] === 0xff && body[1] === 0xfe) return "UTF-16LE"
  if (body[0] === 0xfe && body[1] === 0xff) return "UTF-16BE"
  return undefined
}

// The labels of the Encoding standard's "replacement" encoding, which Node's
// TextDecoder does not take: a body in one decodes as one U+FFFD, so that
// none of its bytes are read.
const replacementLabels: ReadonlySet<string> = new Set([
  "csiso2022kr",
  "hz-gb-2312",
  "iso-2022-cn",
  "iso-2022-cn-ext",
  "iso-2022-kr"
])

/** The Encoding standard's name for an encoding's label; none for a label it does not know. */
const encodingOf = (label: string): string | undefined => {
  const key = label.trim().toLowerCase()
  if (replacementLabels.has(key)) return "replacement"
  try {
    return new TextDecoder(key).encoding
  } catch {
    // An unknown label throws a RangeError; the encoding is then found another way.
    return undefined
  }
}

/**
 * The encoding the body declares. Text Chrome shows in a `<pre>` names one
 * only by its byte order mark or the response's charset. HTML is sniffed by
 * the HTML standard's algorithm: the byte order mark, the charset, its
 * `<meta>` by the standard's prescan, and then an XML declaration, as the
 * sniffer also reads. XML is sniffed as WebKit sniffs it: the byte order
 * mark, the charset, then its XML declaration. `undefined` when nothing
 * names one, which shows as the sniffer answering with whichever default it
 * is given.
 */
const declaredEncoding = (body: Uint8Array, kind: "html" | "xml" | "text", charset: string | undefined) => {
  if (kind === "text") return byteOrderMark(body) ?? (charset === undefined ? undefined : encodingOf(charset))
  const sniff = (defaultEncoding: string) =>
    htmlEncodingSniffer(body, {
      transportLayerEncodingLabel: charset,
      xml: kind === "xml",
      defaultEncoding
    })
  const declared = sniff("UTF-8")
  return declared === sniff("windows-1252") ? declared : undefined
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

/**
 * The text of an HTML or plain-text body that names no encoding: UTF-8 if
 * its bytes are UTF-8, and otherwise windows-1252. Chrome instead runs its
 * encoding detector, which finds a legacy encoding such as Shift_JIS but
 * never UTF-8, and falls back to the default of its locale: Chrome for
 * Testing 156, in English, read Shift_JIS HTML and plain text as Shift_JIS,
 * and UTF-8 HTML and plain text as windows-1252.
 */
const undeclared = (body: Uint8Array): string => {
  try {
    return strictUtf8.decode(body)
  } catch {
    // Not UTF-8: a TypeError, which leaves windows-1252.
    return new TextDecoder("windows-1252").decode(body)
  }
}

/**
 * The body as text, in the encoding it declares. Without one, XML and JSON
 * are UTF-8, each byte that is not UTF-8 read as U+FFFD, as Chrome reads them, its
 * detector off for them; HTML and plain text are read as `undeclared` says.
 * In the "replacement" encoding, a body is one U+FFFD, as Chrome shows it.
 */
const decode = (body: Uint8Array, kind: "html" | "xml" | "json" | "text", charset: string | undefined): string => {
  const encoding = declaredEncoding(body, kind === "json" ? "text" : kind, charset)
  if (encoding === undefined) {
    return kind === "xml" || kind === "json"
      ? new TextDecoder().decode(body)
      : undeclared(body)
  }
  if (encoding.toLowerCase() === "replacement") return body.length === 0 ? "" : "\uFFFD"
  try {
    return new TextDecoder(encoding).decode(body)
  } catch {
    // An encoding the standard names that Node cannot decode, such as x-user-defined.
    return undeclared(body)
  }
}

/** What `escapeHtml` writes for each character it escapes, so that markup in text stays text. */
const escapes: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" }

// The characters `escapes` names, as one class to match each of them.
const escaped = new RegExp(`[${Object.keys(escapes).join("")}]`, "g")

/**
 * Text as HTML text, so that markup in it stays text: each character
 * `escapes` names, as it writes it. One pass with a function for each match
 * took 395 ms on an Apple M4 Pro for 30 MiB of `ab&<c>de `, a third of its
 * characters escaped, against 813 ms for one `replaceAll` for each.
 */
const escapeHtml = (text: string) => text.replaceAll(escaped, (character) => escapes[character] ?? character)

const preStart = "<html><head></head><body><pre>"
const preEnd = "</pre></body></html>"

// How many characters more `escapeHtml` writes for each it escapes, by code.
const escapedExtra: Readonly<Record<number, number>> = Object.fromEntries(
  Object.entries(escapes).map(([character, written]) => [character.charCodeAt(0), written.length - 1])
)

/**
 * Whether the `<pre>` document of `text` is at most `maxLength` characters,
 * counted without making it, each character `escapeHtml` escapes as long as
 * it writes it. A text too long before any escape is not read. It reads the
 * text by code unit, about 2 ms a MiB on an Apple M4 Pro, five times faster
 * than by character, and stops once the document passes `maxLength`.
 */
const preDocumentFits = (text: string, maxLength: number): boolean => {
  let length = preStart.length + text.length + preEnd.length
  for (let index = 0; index < text.length && length <= maxLength; index++) {
    length += escapedExtra[text.charCodeAt(index)] ?? 0
  }
  return length <= maxLength
}

/**
 * The type of a body sent as `text/plain`, with any parameters, as Chrome
 * reads it (`SniffMimeType` in `net/base/mime_sniffer.cc`): text unless its
 * bytes look binary; then one of the few images, sounds and videos Chrome's
 * table for the network names by their first bytes; text still for a PDF;
 * and text for the starts that table names as text, `#!`, `%!`, `From` and
 * `>From`; and otherwise a file to download. So Chrome for Testing 156 showed
 * a PNG, played a WebM and an MP3 tagged with ID3, showed a PDF and those
 * four starts as text, and downloaded PostScript, a ZIP, an MP4 and a TIFF,
 * all sent as `text/plain` with binary bytes.
 */
const plainTextType = (sniffed: Uint8Array, sent: MIMEType): MIMEType => {
  // `text/plain` alone makes the standard check any body sent as plain text for binary bytes.
  if (computedMIMEType(sniffed, { contentTypeHeader: "text/plain" }).essence === "text/plain") return sent
  const start = Buffer.from(sniffed.subarray(0, 11)).toString("latin1")
  if (start.startsWith("%PDF-")) return sent
  if (start.startsWith("%!PS-Adobe-")) return new MIMEType("application/postscript")
  // Starts the table names as text: a script's and a mailbox's.
  if (["#!", "%!", "From", ">From"].some((text) => start.startsWith(text))) return sent
  if (start.startsWith("ID3")) return new MIMEType("audio/mpeg")
  if (start.startsWith("\x1a\x45\xdf\xa3")) return new MIMEType("video/webm")
  // The images that table names; the standard's signatures find them alike.
  const named = computedMIMEType(sniffed, { noSniff: true })
  return networkImageTypes.has(named.essence) ? named : new MIMEType("application/octet-stream")
}

// The images Chrome's table for the network names by their first bytes, which
// it then shows: GIF, PNG, JPEG, BMP and WebP.
const networkImageTypes: ReadonlySet<string> = new Set([
  "image/gif",
  "image/png",
  "image/jpeg",
  "image/bmp",
  "image/webp"
])

/**
 * A response's media type as Chrome reads it, checked in Chrome for Testing
 * 156:
 * - With `nosniff`, the type sent, unsniffed, or `text/plain` without one.
 * - A body without a type, or with one that names none, whose first 512
 *   bytes start with one of Chrome's HTML tags is HTML (`chromeHtmlStart`),
 *   or with `<?xml`, XML; otherwise the standard's other rules apply.
 * - `text/plain` with any parameters is read as `plainTextType` says; the
 *   MIME Sniffing Standard checks only four exact values of the header, as
 *   from a server known to mislabel files.
 * - Otherwise, as the MIME Sniffing Standard's algorithm reads it, from the
 *   first 1,024 bytes, as many as Chrome sniffs.
 */
const typeOf = (
  body: Uint8Array,
  extracted: { readonly type: MIMEType; readonly sent: string } | undefined,
  noSniff: boolean
): MIMEType => {
  if (noSniff) return extracted?.type ?? new MIMEType("text/plain")
  // The bytes Chrome sniffs (`sniffedBytes`).
  const sniffed = body.subarray(0, sniffedBytes)
  if (extracted === undefined || unknownTypes.has(extracted.type.essence)) {
    const start = Buffer.from(body.subarray(0, tagWindow)).toString("latin1")
    if (chromeHtmlStart.test(start)) return new MIMEType("text/html")
    if (chromeXmlStart.test(start)) return new MIMEType("text/xml")
    // A PDF, which Chrome names by its first bytes and the standard reads with HTML.
    if (start.startsWith("%PDF-")) return new MIMEType(pdfType)
    // The standard's other rules, without its own reading of HTML and XML,
    // which it would look for past Chrome's window: the flag that skips it.
    return computedMIMEType(sniffed, { noSniff: true })
  }
  if (extracted.type.essence === "text/plain") return plainTextType(sniffed, extracted.type)
  // As sent, which the standard's check for files mislabeled as plain text reads.
  return computedMIMEType(sniffed, { contentTypeHeader: extracted.sent })
}

/**
 * Reads a response as a page, as Chrome would show it:
 * - A PDF is a PDF, whose text the caller reads from the body, even when its
 *   `Content-Disposition` asks for it to be saved as a file, and when it is
 *   sent as `application/octet-stream`, `binary/octet-stream`,
 *   `application/x-pdf` or `application/force-download`, which Chrome saves
 *   as a file, and its first bytes say it is a PDF.
 * - Any other response Chrome saves as a file, by its `Content-Disposition`,
 *   is a download whatever its type.
 * - The media type is the one the Fetch standard extracts from the
 *   `Content-Type` values, then sniffed as the MIME Sniffing Standard says,
 *   with Chrome's own readings `typeOf` lists, `nosniff` among them.
 * - HTML is a page, and so is an SVG, which Chrome builds a document of, and
 *   XML with an element in the XHTML, SVG or MathML namespace, which Chrome
 *   renders (`isRenderedXml`). So is text Chrome shows, such as JSON or plain
 *   text, in the `<pre>` of a document: Chrome's own for plain text and
 *   JSON, and this Mode's choice for other XML, which Chrome shows in its
 *   tree viewer or, with a stylesheet, renders.
 * - An image, a sound or a video, which Chrome shows in a viewer of its own,
 *   is no page. Any other type is a download, as in Chrome, the `text/`
 *   types Chrome downloads, such as `text/csv`, among them.
 *
 * The text is decoded as `decode` says: in the encoding it declares, as
 * `declaredEncoding` finds it, else by its kind, XML and JSON as UTF-8, HTML
 * and plain text as `undeclared` says; or it is the response's `text`, when
 * it has one.
 */
export const readServed = (response: ServedResponse): Served => {
  const { body, headers } = response
  const extracted = extractMediaType(valuesOf(headers, "content-type"))
  const noSniff = forbidsSniffing(headers)
  const mediaType = typeOf(body, extracted, noSniff)
  const { essence } = mediaType
  // A PDF Chrome would save as a file is read too, one sent under a type
  // Chrome saves as a file among them: its text is what the caller asked for.
  if (essence === pdfType || (savedTypes.has(essence) && startsAsPdf(body))) return { _tag: "Pdf" }
  // Chrome refuses a response whose dispositions differ; the last stands for them here.
  if (isAttachment(valuesOf(headers, "content-disposition").at(-1))) return { _tag: "Download", mediaType: essence }
  const isMarkup = htmlTypes.has(essence) || essence === svgType
  if (!isMarkup && isShownInAViewer(essence)) return { _tag: "NotAPage", mediaType: essence }
  if (!isMarkup && !isShownByChrome(essence)) return { _tag: "Download", mediaType: essence }
  const charset = extracted?.type.parameters.get("charset")
  // XHTML and SVG are XML, and decoded as XML is: Chrome reads a `<meta>` for HTML alone.
  const kind = essence === "text/html"
    ? "html"
    : mediaType.isXML()
    ? "xml"
    : essence === "application/json" || essence === "text/json" || essence.endsWith("+json")
    ? "json"
    : "text"
  const text = response.text ?? decode(body, kind, charset)
  const isDocument = isMarkup || (kind === "xml" && isRenderedXml(text))
  return {
    _tag: "Page",
    mediaType: essence,
    text,
    html: isDocument
      ? text
      : !preDocumentFits(text, maxFormatsLength)
      ? undefined
      : `${preStart}${escapeHtml(text)}${preEnd}`,
    shownAsText: kind === "json" || kind === "text"
  }
}

// The types whose supplied value the MIME Sniffing Standard reads the body
// for, beside those `typeOf` sniffs itself: an image, a sound or a video,
// which it matches against their signatures. `*/*`, which it reads as
// unknown, never reaches here: `extractMediaType` skips it, as the Fetch
// standard does.
const sniffsSupplied = (essence: string) =>
  essence.startsWith("image/") || essence.startsWith("audio/") || essence.startsWith("video/") ||
  essence === "application/ogg"

/**
 * How many of a body's first bytes `readServed` needs, given the response's
 * headers, to tell whether it is a file to download, as `isDownload` asks:
 * `sniffedBytes` when its type is read from its bytes, as for one sent
 * without a type, with an unknown one, as plain text, or as an image, a
 * sound or a video; five, a PDF's signature, for one sent under a type
 * Chrome saves as a file, which is a PDF when it starts as one, its
 * sniffing forbidden or not; and none when its headers alone tell, as for
 * any other type sent, one whose sniffing they forbid, and an attachment
 * that cannot be a PDF, whatever its type. `readServed`, given none of such
 * an attachment's bytes, names it by the type it was sent as, where its
 * bytes could name another, as a GIF sent as `image/png`.
 */
export const bytesToTell = (headers: ReadonlyArray<Header>): number => {
  const extracted = extractMediaType(valuesOf(headers, "content-type"))
  const essence = extracted?.type.essence
  const noSniff = forbidsSniffing(headers)
  // Only a body sent without a type, or with an unknown one, can be sniffed to a PDF; one sent as a PDF, or under a
  // type Chrome saves as a file, is one by its type or its first five bytes.
  const mayBeSniffedPdf = !noSniff && (essence === undefined || unknownTypes.has(essence))
  // An attachment that cannot be a PDF is a file to download by its headers alone.
  const attached = isAttachment(valuesOf(headers, "content-disposition").at(-1))
  if (attached && !mayBeSniffedPdf && essence !== pdfType && !savedTypes.has(essence ?? "")) return 0
  const sniffs = !noSniff &&
    (essence === undefined || unknownTypes.has(essence) || essence === "text/plain" || sniffsSupplied(essence))
  if (sniffs) return sniffedBytes
  return savedTypes.has(essence ?? "text/plain") ? startsAsPdfBytes : 0
}

/**
 * Whether `readServed` reads the response as a file to download, given its
 * headers and its body's first `bytesToTell` bytes, or all of it when
 * shorter: the bytes after those never change it, so the rest of such a
 * body need not be read. A page, a PDF and a response that is no page, such
 * as an image, are not.
 */
export const isDownload = (response: ServedResponse): boolean =>
  readServed({ ...response, body: response.body.subarray(0, sniffedBytes) })._tag === "Download"

/**
 * Whether a response's headers leave it to be a PDF, as Chrome reads them,
 * so that its body is needed to tell, and what Chrome would do with it:
 * `shown`, in its PDF viewer, or `saved` as a file, when they ask for that;
 * `undefined` when they leave it to be no PDF. They leave it to be one when
 * the type they name is a PDF's, or when they name none that parses, or one
 * the MIME Sniffing Standard treats as unknown, and allow sniffing, so that
 * Chrome reads a body that starts with `%PDF-` as a PDF; and when they name
 * `application/octet-stream`, `binary/octet-stream`, `application/x-pdf` or
 * `application/force-download`, which Chrome saves as a file, `saved`. Any
 * other response is no PDF, whatever its body: Chrome shows a PDF sent as
 * `text/plain` as text.
 */
export const mayBePdf = (headers: ReadonlyArray<Header>): "shown" | "saved" | undefined => {
  const extracted = extractMediaType(valuesOf(headers, "content-type"))
  const essence = extracted?.type.essence
  // A type Chrome saves as a file, which servers send PDFs under, may be a PDF too.
  if (essence !== undefined && savedTypes.has(essence)) return "saved"
  const may = essence === pdfType ||
    (!forbidsSniffing(headers) && (extracted === undefined || unknownTypes.has(extracted.type.essence)))
  if (!may) return undefined
  return isAttachment(valuesOf(headers, "content-disposition").at(-1)) ? "saved" : "shown"
}

/**
 * Whether a response is a PDF, by its headers and its body's first bytes, as
 * `readServed` reads it whole: a PDF's type, whatever its bytes, since a
 * reader finds a PDF's header past a blank line or a byte order mark; or a
 * body that starts with `%PDF-`, sent as `application/octet-stream`,
 * `binary/octet-stream`, `application/x-pdf` or `application/force-download`,
 * without a type, with one that does not parse, or with one the MIME
 * Sniffing Standard treats as unknown, which Chrome sniffs. So both Modes
 * decide alike, one from a held body's first bytes, the other from the whole
 * body.
 */
export const isPdf = (response: ServedResponse): boolean => readServed(response)._tag === "Pdf"
