// SPDX-License-Identifier: AGPL-3.0-only

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** A PNG's size, in its own pixels. */
export interface Size {
  readonly width: number
  readonly height: number
}

/**
 * The width and height a PNG's header gives, or undefined for bytes that do
 * not start as a PNG does: its signature, then its `IHDR` chunk, whose first
 * two fields they are.
 */
export const size = (image: Uint8Array): Size | undefined => {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength)
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) return undefined
  if (bytes.toString("latin1", 12, 16) !== "IHDR") return undefined
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

// The base64 of a PNG's first 24 bytes, its signature and its header's size:
// 32 characters, which decode alone, without a copy of the whole image.
const headerLength = 32

/** The size of a PNG given in base64, read from its header alone, as `size` reads it. */
export const sizeOfBase64 = (data: string): Size | undefined => size(Buffer.from(data.slice(0, headerLength), "base64"))
