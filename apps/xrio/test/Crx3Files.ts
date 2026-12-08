// SPDX-License-Identifier: AGPL-3.0-only
/**
 * ZIP archives and CRX3 files written for the tests, as a component's
 * publisher writes them (`components/crx_file/crx_creator.cc`), signed by
 * keys made here, so that the reader and the verifier are tested against
 * files laid out as the update server's are, and against each way one can
 * be wrong.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto"
import { crc32, deflateRawSync } from "node:zlib"

/** One entry to write: a file with its bytes, or a folder, whose name ends with `/`. */
export interface ZipEntry {
  readonly name: string
  readonly bytes?: Uint8Array
  /** Its Unix mode, type bits included; 0o100644 for a file and 0o040755 for a folder where not given. */
  readonly mode?: number
  /** Whether to compress it with deflate rather than store it. */
  readonly deflate?: boolean
  /** A CRC-32 to write in place of its own, to write a damaged entry. */
  readonly crc?: number
  /** General purpose flags to write, as 1 for an encrypted entry. */
  readonly flags?: number
}

/** A ZIP archive of `entries`, made by a Unix archiver, with no comment. */
export const zipOf = (entries: ReadonlyArray<ZipEntry>): Uint8Array => {
  const locals: Array<Buffer> = []
  const centrals: Array<Buffer> = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const bytes = Buffer.from(entry.bytes ?? new Uint8Array())
    const stored = entry.deflate === true ? deflateRawSync(bytes) : bytes
    const crc = entry.crc ?? crc32(bytes)
    const mode = entry.mode ?? (entry.name.endsWith("/") ? 0o040755 : 0o100644)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(entry.flags ?? 0, 6)
    local.writeUInt16LE(entry.deflate === true ? 8 : 0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(entry.flags ?? 0, 8)
    central.writeUInt16LE(entry.deflate === true ? 8 : 0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(bytes.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((mode << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, stored)
    centrals.push(central, name)
    offset += local.length + name.length + stored.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

/** `value` as a protocol buffer varint. */
const varint = (value: number): Buffer => {
  const bytes: Array<number> = []
  let rest = value
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

/** A length-delimited protocol buffer field numbered `field`, holding `value`. */
export const lengthDelimited = (field: number, value: Uint8Array): Buffer =>
  Buffer.concat([varint(field * 8 + 2), varint(value.length), value])

/** A key pair made for a test: its private key, and its public key as a DER SubjectPublicKeyInfo with its SHA-256. */
export interface TestKey {
  readonly kind: "RSA" | "ECDSA"
  readonly privateKey: KeyObject
  readonly publicKey: Uint8Array
  readonly sha256: string
}

/** A new key pair of `kind`: RSA of 2048 bits, or ECDSA on P-256. */
export const keyOf = (kind: "RSA" | "ECDSA"): TestKey => {
  const pair = kind === "RSA"
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" })
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" })
  return { kind, privateKey: pair.privateKey, publicKey, sha256: createHash("sha256").update(publicKey).digest("hex") }
}

/** How to write a CRX3 file (`crx3Of`). */
export interface Crx3Parts {
  readonly archive: Uint8Array
  /** The keys that sign it, each in the list of its kind. */
  readonly signers: ReadonlyArray<TestKey>
  /** The 16 bytes it declares as its identifier, in hexadecimal: the first signer's where not given. */
  readonly crxId?: string
  /** A key whose proof is written in the list of the other kind. */
  readonly misfiled?: TestKey
  /** Bytes to write at the header's end, as a field a later version of the format may add. */
  readonly extraHeader?: Uint8Array
  /** The archive to write in the file in place of the one signed. */
  readonly archiveWritten?: Uint8Array
}

/** A CRX3 file of `parts.archive`, signed by `parts.signers` as Chromium's creator signs one. */
export const crx3Of = (parts: Crx3Parts): Uint8Array => {
  const crxId = Buffer.from(parts.crxId ?? parts.signers[0]?.sha256.slice(0, 32) ?? "", "hex")
  const signedData = lengthDelimited(1, crxId)
  const signedLength = Buffer.alloc(4)
  signedLength.writeUInt32LE(signedData.length)
  const signed = Buffer.concat([Buffer.from("CRX3 SignedData\x00", "latin1"), signedLength, signedData, parts.archive])
  const proof = (key: TestKey, field: number) =>
    lengthDelimited(
      field,
      Buffer.concat([lengthDelimited(1, key.publicKey), lengthDelimited(2, sign("sha256", signed, key.privateKey))])
    )
  const header = Buffer.concat([
    ...parts.signers.map((key) => proof(key, key.kind === "RSA" ? 2 : 3)),
    ...(parts.misfiled === undefined ? [] : [proof(parts.misfiled, parts.misfiled.kind === "RSA" ? 3 : 2)]),
    lengthDelimited(10000, signedData),
    parts.extraHeader ?? new Uint8Array()
  ])
  const start = Buffer.alloc(12)
  start.write("Cr24", 0, "latin1")
  start.writeUInt32LE(3, 4)
  start.writeUInt32LE(header.length, 8)
  return Buffer.concat([start, header, parts.archiveWritten ?? parts.archive])
}
