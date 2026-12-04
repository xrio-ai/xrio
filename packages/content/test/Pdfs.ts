// SPDX-License-Identifier: AGPL-3.0-only
// PDFs written for tests, byte by byte, so that each fixture states what it
// holds: text runs placed as a word processor places them, a title and a
// language, a page that is only an image, and encryption. The content
// package exports this file as `@xrio-dev/content/test/Pdfs` for the Engine's
// tests, which read the same PDFs through a browser: test code only.
import { createCipheriv, createHash, randomBytes } from "node:crypto"
import { constants, deflateRawSync, deflateSync } from "node:zlib"

/** A run of text at one place, in one font: how a PDF holds its text. */
export interface Run {
  readonly text: string
  /** From the page's left edge, in points. */
  readonly x: number
  /** The baseline, from the page's top edge, in points. */
  readonly y: number
  readonly size: number
  readonly bold?: boolean
  /**
   * Set in a Japanese font the PDF names without embedding it, whose codes
   * are UCS-2: a reader needs a predefined character map to read its text.
   */
  readonly japanese?: boolean
}

/**
 * A page: its text runs, in the order the content stream draws them, an
 * image and nothing else, or a content stream whose filter is a string, not
 * a name, so that reading the page fails with an error that quotes it.
 */
export type PdfPage = ReadonlyArray<Run> | { readonly image: true } | { readonly filterNotAName: string }

/** What `pdfOf` writes: the pages, and what the document says of itself. */
export interface PdfOptions {
  readonly pages: ReadonlyArray<PdfPage>
  /** The document's title, in its information dictionary. */
  readonly title?: string
  /** The document's language, in its catalog. */
  readonly language?: string
  /**
   * Turns every page half a turn, as `/Rotate 180` does, each run drawn
   * upside down so that it shows upright, where `x` and `y` place it.
   */
  readonly rotated?: boolean
  /**
   * Encrypts the document with AES-256, as Acrobat 9 does: with a user
   * password, which a reader must be given to open it, or with an owner
   * password alone, which leaves it open to anyone, as a document that only
   * restricts printing or copying is.
   */
  readonly encryption?: { readonly userPassword: string; readonly ownerPassword: string }
}

const pageWidth = 612
const pageHeight = 792

/**
 * Text as WinAnsiEncoding bytes, the encoding of the standard fonts here:
 * Latin-1, with the bullet and the dashes at their own places.
 */
const winAnsi = (text: string): Buffer =>
  Buffer.from(
    Array.from(text, (character) => {
      if (character === "•") return 0x95
      if (character === "–") return 0x96
      if (character === "—") return 0x97
      const code = character.codePointAt(0) ?? 0x3f
      return code <= 0xff ? code : 0x3f
    })
  )

/** A text string as PDF reads one with a byte order mark: UTF-16BE. */
const textString = (text: string): Buffer => {
  const units = Buffer.alloc(2 + text.length * 2)
  units.writeUInt16BE(0xfeff, 0)
  for (let index = 0; index < text.length; index++) units.writeUInt16BE(text.charCodeAt(index), 2 + index * 2)
  return units
}

const hex = (bytes: Uint8Array) => `<${Buffer.from(bytes).toString("hex")}>`

/** UCS-2 big-endian bytes, the codes of a font with the `UniJIS-UCS2-H` encoding. */
const ucs2 = (text: string): Buffer => Buffer.from(text, "utf16le").swap16()

const contentOf = (page: PdfPage, rotated: boolean): string => {
  if ("image" in page) return `q 300 0 0 300 156 300 cm /Im1 Do Q`
  if ("filterNotAName" in page) return ""
  return page.map((run) => {
    const font = run.japanese === true ? "F3" : run.bold === true ? "F2" : "F1"
    const text = run.japanese === true ? ucs2(run.text) : winAnsi(run.text)
    // Half a turn shows the page's user space upside down, so a run is drawn
    // upside down from the opposite corner to show upright at `x` and `y`.
    const place = rotated
      ? `-1 0 0 -1 ${pageWidth - run.x} ${run.y} Tm`
      : `${run.x} ${pageHeight - run.y} Td`
    return `BT /${font} ${run.size} Tf ${place} ${hex(text)} Tj ET`
  }).join("\n")
}

/** AES-256 as PDF encrypts a string or a stream: a random initialization vector, then the ciphertext. */
const aes = (key: Buffer, data: Uint8Array): Buffer => {
  const iv = randomBytes(16)
  const cipher = createCipheriv("aes-256-cbc", key, iv)
  return Buffer.concat([iv, cipher.update(data), cipher.final()])
}

/** One block encrypted without an initialization vector or padding, as the key's wrappings are. */
const aesBlock = (key: Buffer, data: Buffer, mode: "aes-256-cbc" | "aes-256-ecb"): Buffer => {
  const cipher = createCipheriv(mode, key, mode === "aes-256-cbc" ? Buffer.alloc(16) : null).setAutoPadding(false)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

const sha256 = (...parts: ReadonlyArray<Uint8Array>) => {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(part)
  return hash.digest()
}

/**
 * The standard security handler's revision 5 (AES-256, Adobe's extension
 * level 3): the file's key, and the dictionary that lets a reader with the
 * right password recover it.
 */
const securityOf = (userPassword: string, ownerPassword: string) => {
  const key = randomBytes(32)
  const user = Buffer.from(userPassword, "utf8")
  const owner = Buffer.from(ownerPassword, "utf8")
  const [userValidation, userKey, ownerValidation, ownerKey] = [0, 1, 2, 3].map(() => randomBytes(8))
  const u = Buffer.concat([sha256(user, userValidation!), userValidation!, userKey!])
  const o = Buffer.concat([sha256(owner, ownerValidation!, u), ownerValidation!, ownerKey!])
  const ue = aesBlock(sha256(user, userKey!), key, "aes-256-cbc")
  const oe = aesBlock(sha256(owner, ownerKey!, u), key, "aes-256-cbc")
  // Printing allowed, copying not: a document that restricts what a reader does.
  const permissions = -3904 + 4
  const perms = Buffer.alloc(16)
  perms.writeInt32LE(permissions, 0)
  perms.writeInt32LE(-1, 4)
  perms.write("Tadb", 8, "latin1")
  const dictionary = `<< /Filter /Standard /V 5 /R 5 /Length 256 /P ${permissions} ` +
    `/CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> /StmF /StdCF /StrF /StdCF ` +
    `/O ${hex(o)} /U ${hex(u)} /OE ${hex(oe)} /UE ${hex(ue)} /Perms ${hex(aesBlock(key, perms, "aes-256-ecb"))} >>`
  return { key, dictionary }
}

/** A PDF of the given pages, each 8.5 by 11 inches, with Helvetica and Helvetica Bold. */
export const pdfOf = (options: PdfOptions): Uint8Array => {
  const security = options.encryption === undefined
    ? undefined
    : securityOf(options.encryption.userPassword, options.encryption.ownerPassword)
  const encrypt = (data: Uint8Array): Uint8Array => security === undefined ? data : aes(security.key, data)
  const objects: Array<string | { readonly dictionary: string; readonly stream: Uint8Array }> = []
  const add = (object: (typeof objects)[number]) => objects.push(object)
  // 1: the catalog, 2: the pages, 3 and 4: the fonts, 5: the image, 6: the
  // information, 7 to 9: the Japanese font, its descendant and its descriptor.
  add(
    `<< /Type /Catalog /Pages 2 0 R${
      options.language === undefined ? "" : ` /Lang ${hex(encrypt(winAnsi(options.language)))}`
    } >>`
  )
  const firstPage = 10
  add(
    `<< /Type /Pages /Count ${options.pages.length} /Kids [${
      options.pages.map((_, index) => `${firstPage + index * 2} 0 R`).join(" ")
    }] >>`
  )
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")
  add({
    dictionary: "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8",
    stream: encrypt(Buffer.from([0x20, 0xe0, 0xe0, 0x20]))
  })
  add(options.title === undefined ? "<< >>" : `<< /Title ${hex(encrypt(textString(options.title)))} >>`)
  add("<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /UniJIS-UCS2-H /DescendantFonts [8 0 R] >>")
  add(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /FontDescriptor 9 0 R /CIDSystemInfo << /Registry ${
      hex(encrypt(Buffer.from("Adobe")))
    } /Ordering ${hex(encrypt(Buffer.from("Japan1")))} /Supplement 2 >> >>`
  )
  add(
    "<< /Type /FontDescriptor /FontName /HeiseiKakuGo-W5 /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>"
  )
  for (const [index, page] of options.pages.entries()) {
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}]${
        options.rotated === true ? " /Rotate 180" : ""
      } /Contents ${
        firstPage + index * 2 + 1
      } 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 7 0 R >> /XObject << /Im1 5 0 R >> >> >>`
    )
    add({
      dictionary: "filterNotAName" in page ? `/Filter [(${page.filterNotAName})]` : "",
      stream: encrypt(Buffer.from(contentOf(page, options.rotated === true), "latin1"))
    })
  }
  if (security !== undefined) add(security.dictionary)

  const chunks: Array<Buffer> = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")]
  let length = chunks[0]!.length
  const offsets: Array<number> = []
  for (const [index, object] of objects.entries()) {
    offsets.push(length)
    const body = typeof object === "string"
      ? Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, "latin1")
      : Buffer.concat([
        Buffer.from(
          `${index + 1} 0 obj\n<< ${object.dictionary} /Length ${object.stream.length} >>\nstream\n`,
          "latin1"
        ),
        object.stream,
        Buffer.from("\nendstream\nendobj\n", "latin1")
      ])
    chunks.push(body)
    length += body.length
  }
  const id = hex(randomBytes(16))
  const trailer = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  }trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R /ID [${id} ${id}]${
    security === undefined ? "" : ` /Encrypt ${objects.length} 0 R`
  } >>\nstartxref\n${length}\n%%EOF\n`
  chunks.push(Buffer.from(trailer, "latin1"))
  return Buffer.concat(chunks)
}

/** A block of a document, as its author wrote it. */
export type Block =
  | { readonly heading: 1 | 2 | 3; readonly text: string }
  | { readonly paragraph: string }
  | { readonly bullet: string }
  | { readonly numbered: string }
  | { readonly lettered: string }

const headingSizes = { 1: 22, 2: 16, 3: 13 } as const
const bodySize = 11
const lineAdvance = 14
const margin = 72
const pageRight = pageWidth - margin
// Where a list item's marker starts, and where its text and wrapped lines do.
const markerX = margin + 6
const textX = margin + 20
// Where this layout sets its tab stops: every half inch from the margin.
const tabStop = 36

// Helvetica's widths, in thousandths of its size: its lowercase letters, and
// a rough width for anything else, enough to wrap lines where a word
// processor would.
const helvetica: Readonly<Record<string, number>> = {
  " ": 278,
  a: 556,
  b: 556,
  c: 500,
  d: 556,
  e: 556,
  f: 278,
  g: 556,
  h: 556,
  i: 222,
  j: 222,
  k: 500,
  l: 222,
  m: 833,
  n: 556,
  o: 556,
  p: 556,
  q: 556,
  r: 333,
  s: 500,
  t: 278,
  u: 556,
  v: 500,
  w: 722,
  x: 500,
  y: 500,
  z: 500,
  ",": 278,
  ".": 278
}
const otherWidth = 667

/** How wide `text` is in Helvetica at `size`, in points. */
const widthOf = (text: string, size: number): number =>
  Array.from(text).reduce((width, character) => width + (helvetica[character] ?? otherWidth), 0) * size / 1000

/**
 * Words wrapped into lines no wider than `width` at the body's size, the
 * first no wider than `firstWidth`, as a word processor wraps them.
 */
const wrap = (text: string, width: number, firstWidth = width): Array<string> => {
  const lines: Array<string> = []
  let line = ""
  for (const word of text.split(" ")) {
    const longer = line === "" ? word : `${line} ${word}`
    if (line !== "" && widthOf(longer, bodySize) > (lines.length === 0 ? firstWidth : width)) {
      lines.push(line)
      line = word
    } else {
      line = longer
    }
  }
  if (line !== "") lines.push(line)
  return lines
}

/**
 * The runs of a document laid out as a word processor lays one out: headings
 * larger and bold, paragraphs wrapped with a gap between them, and list items
 * with their marker in a run of its own and their text indented past it.
 * Pages break as the text reaches the bottom margin.
 */
export const layOut = (blocks: ReadonlyArray<Block>): Array<Array<Run>> => {
  const pages: Array<Array<Run>> = [[]]
  let y = margin
  let number = 0
  const line = (runs: ReadonlyArray<Omit<Run, "y">>, advance: number) => {
    if (y + advance > pageHeight - margin) {
      pages.push([])
      y = margin
    }
    y += advance
    pages.at(-1)!.push(...runs.map((run) => ({ ...run, y })))
  }
  for (const block of blocks) {
    if ("heading" in block) {
      const size = headingSizes[block.heading]
      y += size * 0.6
      line([{ text: block.text, x: margin, size, bold: true }], size * 1.3)
      number = 0
    } else if ("paragraph" in block) {
      y += lineAdvance * 0.5
      for (const text of wrap(block.paragraph, pageRight - margin)) {
        line([{ text, x: margin, size: bodySize }], lineAdvance)
      }
      number = 0
    } else {
      const marker = "bullet" in block
        ? "•"
        : "numbered" in block
        ? `${++number}.`
        : `${String.fromCodePoint(0x60 + ++number)}.`
      const text = "bullet" in block ? block.bullet : "numbered" in block ? block.numbered : block.lettered
      // The text starts at its indent, unless the marker reaches it, as
      // "10." does: then at the next tab stop past the marker, as a tab
      // after the marker puts it, rather than over the marker.
      const markerEnd = markerX + widthOf(marker, bodySize)
      const start = markerEnd < textX ? textX : margin + (Math.floor((markerEnd - margin) / tabStop) + 1) * tabStop
      wrap(text, pageRight - textX, pageRight - start).forEach((part, index) =>
        line(
          index === 0
            ? [{ text: marker, x: markerX, size: bodySize }, { text: part, x: start, size: bodySize }]
            : [{ text: part, x: textX, size: bodySize }],
          lineAdvance
        )
      )
    }
  }
  return pages
}

/** A stream object of `data` compressed with Flate, its dictionary's other entries `dictionary`. */
const flate = (data: Buffer, dictionary = "") =>
  Buffer.concat([
    Buffer.from(`<< ${dictionary}/Length ${data.length} /Filter /FlateDecode >>\nstream\n`),
    data,
    Buffer.from("\nendstream")
  ])

/**
 * What an inflating PDF's content holds (`inflatingPdfOf`): `filler`, between
 * `open` and `close`, as `content` says: in its page's content, `joined`
 * from streams of 64 MiB at most, which a reader joins into the page's
 * content, or in `one` stream; or in its XMP `metadata`, one stream.
 */
export interface Inflating {
  readonly filler: string
  readonly open?: string
  readonly close?: string
  readonly content?: "joined" | "one" | "metadata"
}

/**
 * A one-page PDF of about a kilobyte a mebibyte, whose content inflates to
 * `mebibytes` of `filler`, spaces unless given, between `open` and `close`,
 * after a line of text and all in one text object, made in a fraction of a
 * second from the same compressed 64 MiB again and again, and the rest.
 * Spaces run a reader out of the memory its buffers take; numbers in one
 * array, `0 ` between `[` and `] TJ`, out of its heap, as it builds the array
 * before it draws it. Joined, as unless told otherwise, the content is
 * streams, which a reader holds all at once; as one stream, its pieces are
 * each compressed to start afresh, so that the same compressed bytes follow
 * one another, ending with a checksum of zeros, which pdf.js does not check;
 * as metadata, that one stream is the catalog's XMP metadata, and the page's
 * content only its line of text. pdf.js, refused memory, fails a page whose
 * content is joined, but returns one whose one stream it was reading
 * without its text, and a PDF whose metadata it was reading without it.
 */
export const inflatingPdfOf = (
  mebibytes: number,
  { close = "", content = "joined", filler, open = "" }: Inflating = { filler: " " }
): Uint8Array => {
  const head = `BT /F1 24 Tf 72 712 Td (Hello) Tj\n${open}`
  const tail = `\n${close}\nET\n`
  // Whole pieces of 64 MiB, and the rest, each compressed once, by `compress`.
  const pieces = (compress: (fill: Buffer) => Buffer) => {
    const whole = Math.floor(mebibytes / 64)
    const rest = mebibytes - 64 * whole
    const piece = whole === 0 ? undefined : compress(Buffer.alloc(64 * 1024 * 1024, filler))
    return [
      ...Array.from({ length: whole }, () => piece ?? Buffer.alloc(0)),
      ...(rest === 0 ? [] : [compress(Buffer.alloc(rest * 1024 * 1024, filler))])
    ]
  }
  const oneStream = (first: string, last: string) =>
    Buffer.concat([
      // zlib's header, the pieces as raw deflate, each flushed in full to start afresh, and the checksum.
      Buffer.from([0x78, 0x9c]),
      deflateRawSync(first, { finishFlush: constants.Z_FULL_FLUSH }),
      ...pieces((fill) => deflateRawSync(fill, { level: 9, finishFlush: constants.Z_FULL_FLUSH })),
      deflateRawSync(last),
      Buffer.alloc(4)
    ])
  const streams = content === "metadata"
    ? [deflateSync("BT /F1 24 Tf 72 712 Td (Hello) Tj ET\n")]
    : content === "joined"
    ? [deflateSync(head), ...pieces((fill) => deflateSync(fill, { level: 9 })), deflateSync(tail)]
    : [oneStream(head, tail)]
  const inMetadata = content === "metadata"
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R${inMetadata ? ` /Metadata ${streams.length + 5} 0 R` : ""} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents [${
      streams.map((_, index) => `${index + 5} 0 R`).join(" ")
    }] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...streams.map((data) => flate(data)),
    ...(inMetadata ? [flate(oneStream("", ""), "/Type /Metadata /Subtype /XML ")] : [])
  ]
  const parts: Array<Buffer> = [Buffer.from("%PDF-1.4\n")]
  let length = parts[0]?.length ?? 0
  const offsets = objects.map((object, index) => {
    const offset = length
    const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from("\nendobj\n")])
    parts.push(part)
    length += part.length
    return offset
  })
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${
        objects.length + 1
      } /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`
    )
  )
  return Buffer.concat(parts)
}
