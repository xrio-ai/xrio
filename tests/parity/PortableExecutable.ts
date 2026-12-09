// SPDX-License-Identifier: AGPL-3.0-only

/** What `renameImport` did: how many import entries it rewrote. */
export type Renamed = { readonly rewritten: number } | { readonly malformed: string }

const peSignature = 0x0000_4550
const pe32Plus = 0x20b
const importDirectoryEntry = 1
const importDescriptorSize = 20
const sectionHeaderSize = 40

/**
 * Rewrites, in place, the name of each library `image`, a 64-bit Windows
 * image, imports as `from` to `to`, read from its import directory rather than
 * by searching its bytes, so a string elsewhere in the image is left as it
 * is. Names compare without case, as the Windows loader compares them, and
 * `to` must be as long as `from`, since the name is rewritten where it lies.
 */
export const renameImport = (image: Uint8Array, from: string, to: string): Renamed => {
  if (to.length !== from.length) return { malformed: "the new name is not as long as the old one" }
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength)
  const inImage = (offset: number, length: number) => offset >= 0 && offset + length <= image.byteLength
  if (!inImage(0x3c, 4)) return { malformed: "no DOS header" }
  const header = view.getUint32(0x3c, true)
  if (!inImage(header, 24) || view.getUint32(header, true) !== peSignature) return { malformed: "no PE signature" }
  const sections = view.getUint16(header + 6, true)
  const optionalSize = view.getUint16(header + 20, true)
  const optional = header + 24
  if (!inImage(optional, 120) || view.getUint16(optional, true) !== pe32Plus) return { malformed: "not a PE32+ image" }
  const imports = view.getUint32(optional + 112 + importDirectoryEntry * 8, true)
  const table = optional + optionalSize
  if (!inImage(table, sections * sectionHeaderSize)) return { malformed: "the section table is cut" }

  // The file offset of a relative virtual address, through the section that holds it.
  const offsetOf = (address: number): number | undefined => {
    for (let index = 0; index < sections; index++) {
      const section = table + index * sectionHeaderSize
      const start = view.getUint32(section + 12, true)
      const size = Math.max(view.getUint32(section + 8, true), view.getUint32(section + 16, true))
      if (address >= start && address < start + size) {
        return view.getUint32(section + 20, true) + address - start
      }
    }
    return undefined
  }

  const directory = offsetOf(imports)
  if (imports === 0 || directory === undefined) return { malformed: "no import directory" }
  const wanted = from.toLowerCase()
  let rewritten = 0
  for (let descriptor = directory;; descriptor += importDescriptorSize) {
    if (!inImage(descriptor, importDescriptorSize)) return { malformed: "the import directory is cut" }
    const nameAddress = view.getUint32(descriptor + 12, true)
    if (nameAddress === 0) break
    const name = offsetOf(nameAddress)
    // A name ends at its first zero byte, which must lie in the image.
    const nameEnd = name === undefined ? -1 : image.indexOf(0, name)
    if (name === undefined || nameEnd < 0) return { malformed: "an import's name is outside the image" }
    if (
      nameEnd - name === from.length &&
      Buffer.from(image.subarray(name, nameEnd)).toString("latin1").toLowerCase() === wanted
    ) {
      image.set(Buffer.from(to, "latin1"), name)
      rewritten++
    }
  }
  return { rewritten }
}
