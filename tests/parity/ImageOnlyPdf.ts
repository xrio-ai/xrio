// SPDX-License-Identifier: AGPL-3.0-only
import { deflateSync } from "node:zlib"

/**
 * Each letter of `imageOnlyPdfText`, as seven rows of five pixels, `#` for
 * ink.
 */
const glyphs: Readonly<Record<string, ReadonlyArray<string>>> = {
  X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."]
}

/** The word the image shows, in letters large enough for OCR. */
export const imageOnlyPdfText = "XRIO"

const scale = 16
const glyphColumns = 6
const margin = 2

/** The word as a grayscale image, black on white, a byte a pixel. */
const wordImage = () => {
  const width = (imageOnlyPdfText.length * glyphColumns + margin * 2) * scale
  const height = (7 + margin * 2) * scale
  const pixels = Buffer.alloc(width * height, 255)
  for (let index = 0; index < imageOnlyPdfText.length; index++) {
    for (const [row, line] of (glyphs[imageOnlyPdfText.charAt(index)] ?? []).entries()) {
      for (let column = 0; column < line.length; column++) {
        if (line.charAt(column) !== "#") continue
        const left = (margin + index * glyphColumns + column) * scale
        const top = (margin + row) * scale
        for (let y = top; y < top + scale; y++) pixels.fill(0, y * width + left, y * width + left + scale)
      }
    }
  }
  return { width, height, pixels }
}

/**
 * A one-page PDF whose page holds an image of a word and no text, the kind
 * Chrome's PDF viewer sends to optical character recognition.
 */
export const imageOnlyPdf = (): Buffer => {
  const image = wordImage()
  const imageData = deflateSync(image.pixels)
  const contents = Buffer.from(`q ${image.width / 2} 0 0 ${image.height / 2} 72 600 cm /Im0 Do Q\n`)
  const objects: ReadonlyArray<Buffer> = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>"
    ),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${imageData.length} >>\nstream\n`
      ),
      imageData,
      Buffer.from("\nendstream")
    ]),
    Buffer.concat([Buffer.from(`<< /Length ${contents.length} >>\nstream\n`), contents, Buffer.from("endstream")])
  ]
  const parts: Array<Buffer> = [Buffer.from("%PDF-1.4\n")]
  const offsets: Array<number> = []
  let length = parts[0]!.length
  for (const [index, body] of objects.entries()) {
    offsets.push(length)
    const object = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")])
    parts.push(object)
    length += object.length
  }
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  parts.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${
      objects.length + 1
    } /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`
  ))
  return Buffer.concat(parts)
}
