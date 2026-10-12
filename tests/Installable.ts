// SPDX-License-Identifier: AGPL-3.0-only
import { crc32, deflateSync } from "node:zlib"

const chunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, checksum])
}

/**
 * A gray square PNG of 192 pixels, a common launcher icon size, above the
 * 144 pixels Chromium requires of an installable manifest's icon.
 */
export const installableIcon = (() => {
  const size = 192
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bits per sample
  header[9] = 2 // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, 0x80)])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk("IEND", Buffer.alloc(0))
  ])
})()

/** A manifest that makes its page installable, with the icon at `iconUrl`. */
export const installableManifest = (iconUrl: string) =>
  JSON.stringify({
    name: "Install probe",
    start_url: "/",
    display: "standalone",
    icons: [{ src: iconUrl, sizes: "192x192", type: "image/png" }]
  })
