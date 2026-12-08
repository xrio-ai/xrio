// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The files of a ZIP archive, read whole from its bytes, by its central
 * directory, as a CRX3 file's archive is unpacked once it verifies
 * (`Crx3.verifiedArchive`). Only what such an archive needs is read: files
 * stored or compressed with deflate, and folders. An archive that could put
 * anything elsewhere than its own folder, or that could read as another
 * archive than its bytes say, is refused: a name that is absolute, holds a
 * backslash, a NUL or an empty, `.` or `..` part, or that two entries share;
 * a symbolic link or another special file; encryption, ZIP64 or several
 * disks; a file whose bytes run past where the central directory starts,
 * or whose length or CRC-32 is not the one its entry gives; a folder whose
 * entry gives any length or CRC-32 at all; and more than `maxBytes` in all.
 */
import { Result } from "effect"
import { crc32, inflateRawSync } from "node:zlib"

/** One entry of an archive: a file, with its bytes, or a folder. */
export interface Entry {
  /** Its name in the archive, its parts separated by `/`, without the `/` a folder's name ends with. */
  readonly name: string
  readonly kind: "File" | "Folder"
  /** A file's bytes; none for a folder. */
  readonly bytes: Uint8Array
}

/** "PK\x05\x06", "PK\x01\x02" and "PK\x03\x04": the end of the central directory, its entries and the local headers. */
const endSignature = 0x06054b50
const centralSignature = 0x02014b50
const localSignature = 0x04034b50

/** The modes of a Unix file's type, in the high half of an entry's external attributes. */
const typeMask = 0o170000
const regularType = 0o100000
const folderType = 0o040000

/** Why `name` cannot be an entry's name, or none where it can (see the module's comment). */
const nameProblem = (name: string): string | undefined => {
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
    return "is absolute, or holds a backslash or a NUL"
  }
  const parts = (name.endsWith("/") ? name.slice(0, -1) : name).split("/")
  return parts.some((part) => part === "" || part === "." || part === "..")
    ? "has an empty, `.` or `..` part"
    : undefined
}

const fatalUtf8 = new TextDecoder("utf-8", { fatal: true })

/**
 * The entries of the archive `zip`, in its central directory's order, or why
 * it is refused (see the module's comment). Nothing of it is written
 * anywhere: placing the files is the caller's.
 */
export const entriesOf = (zip: Uint8Array, maxBytes: number): Result.Result<ReadonlyArray<Entry>, string> => {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  // The end record is the last 22 bytes before a comment of up to 65,535.
  let end = -1
  for (let at = zip.length - 22; at >= 0 && at >= zip.length - 22 - 0xffff; at--) {
    if (view.getUint32(at, true) === endSignature && at + 22 + view.getUint16(at + 20, true) === zip.length) {
      end = at
      break
    }
  }
  if (end < 0) return Result.fail("it has no end of a central directory")
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0) {
    return Result.fail("it spans several disks")
  }
  const count = view.getUint16(end + 10, true)
  const directorySize = view.getUint32(end + 12, true)
  const directoryStart = view.getUint32(end + 16, true)
  if (count === 0xffff || directorySize === 0xffffffff || directoryStart === 0xffffffff) {
    return Result.fail("it is a ZIP64 archive")
  }
  if (directoryStart + directorySize > end) return Result.fail("its central directory runs past its end record")
  const entries: Array<Entry> = []
  const names = new Set<string>()
  let total = 0
  let at = directoryStart
  for (let index = 0; index < count; index++) {
    if (at + 46 > directoryStart + directorySize || view.getUint32(at, true) !== centralSignature) {
      return Result.fail(`its central directory's entry ${index + 1} is not one`)
    }
    const madeBy = view.getUint16(at + 4, true) >> 8
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const crc = view.getUint32(at + 16, true)
    const compressedSize = view.getUint32(at + 20, true)
    const size = view.getUint32(at + 24, true)
    const nameLength = view.getUint16(at + 28, true)
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
    const mode = madeBy === 3 ? view.getUint32(at + 38, true) >>> 16 : 0
    const localStart = view.getUint32(at + 42, true)
    if (next > directoryStart + directorySize) return Result.fail(`its entry ${index + 1} runs past its directory`)
    let written: string
    try {
      written = fatalUtf8.decode(zip.subarray(at + 46, at + 46 + nameLength))
    } catch {
      return Result.fail(`its entry ${index + 1}'s name is not UTF-8`)
    }
    at = next
    const problem = nameProblem(written)
    if (problem !== undefined) return Result.fail(`its entry ${JSON.stringify(written)} ${problem}`)
    const kind = written.endsWith("/") || (mode & typeMask) === folderType ? "Folder" : "File"
    const name = written.endsWith("/") ? written.slice(0, -1) : written
    if ((mode & typeMask) !== 0 && (mode & typeMask) !== (kind === "Folder" ? folderType : regularType)) {
      return Result.fail(`its entry ${JSON.stringify(name)} is neither a file nor a folder`)
    }
    if (names.has(name)) return Result.fail(`it names ${JSON.stringify(name)} twice`)
    names.add(name)
    if ((flags & 1) !== 0) return Result.fail(`its entry ${JSON.stringify(name)} is encrypted`)
    if (compressedSize === 0xffffffff || size === 0xffffffff || localStart === 0xffffffff) {
      return Result.fail("it is a ZIP64 archive")
    }
    if (kind === "Folder") {
      if (compressedSize !== 0 || size !== 0 || crc !== 0) {
        return Result.fail(`its folder ${JSON.stringify(name)} gives a length or a CRC-32`)
      }
      entries.push({ name, kind, bytes: new Uint8Array() })
      continue
    }
    total += size
    if (total > maxBytes) return Result.fail(`its files hold more than ${maxBytes} bytes`)
    if (localStart + 30 > directoryStart || view.getUint32(localStart, true) !== localSignature) {
      return Result.fail(`its entry ${JSON.stringify(name)} has no local header`)
    }
    const dataStart = localStart + 30 + view.getUint16(localStart + 26, true) + view.getUint16(localStart + 28, true)
    if (dataStart + compressedSize > directoryStart) {
      return Result.fail(`its entry ${JSON.stringify(name)} runs past where its central directory starts`)
    }
    const stored = zip.subarray(dataStart, dataStart + compressedSize)
    let bytes: Uint8Array
    if (method === 0) {
      bytes = stored
    } else if (method === 8) {
      try {
        bytes = inflateRawSync(stored, { maxOutputLength: Math.max(size, 1) })
      } catch {
        return Result.fail(`its entry ${JSON.stringify(name)} cannot be inflated to the ${size} bytes it gives`)
      }
    } else {
      return Result.fail(`its entry ${JSON.stringify(name)} is compressed with method ${method}`)
    }
    if (bytes.length !== size || crc32(bytes) !== crc) {
      return Result.fail(`its entry ${JSON.stringify(name)} is not the length or the CRC-32 it gives`)
    }
    entries.push({ name, kind, bytes })
  }
  return Result.succeed(entries)
}
