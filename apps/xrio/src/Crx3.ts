// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A CRX3 file, the format Chromium's component updater downloads a component
 * in, read and verified as Chromium's verifier verifies one before it
 * unpacks it (`components/crx_file/crx_verifier.cc`):
 *
 *   "Cr24", the format version 3 and the header's length, each four bytes,
 *   the last two little-endian; the header, a `CrxFileHeader` protocol
 *   buffer (`components/crx_file/crx3.proto`); then the archive, a ZIP file.
 *
 * Every proof in the header is a public key and its signature over
 * "CRX3 SignedData\x00", the length of the header's `signed_header_data` in
 * four little-endian bytes, `signed_header_data` itself and the archive, so
 * that one signature covers the archive whole. A file verifies when every
 * signature is good, and the keys whose SHA-256 the caller requires each
 * signed it: for a component, the component's own key, which Chromium pins
 * by its SHA-256 in the component's installer, and Google's publisher key,
 * which Chromium's verifier pins for every component.
 */
import { Result, Schema } from "effect"
import { createHash, createPublicKey, verify } from "node:crypto"

/** A CRX3 file is not one, or does not verify, and why. */
export class Crx3Refused extends Schema.TaggedError<Crx3Refused>()("Crx3Refused", { reason: Schema.String }) {}

const refused = (reason: string) => Result.fail(new Crx3Refused({ reason }))

/** The SHA-256 of `bytes`, in lowercase hexadecimal. */
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/**
 * The identifier Chromium gives the key whose SHA-256, in hexadecimal, is
 * `keyHash`: its first 16 bytes, each hexadecimal digit written as the
 * letter that many after `a`, as `oimompecagnajdejgnnjijobebaeigek` is for
 * Widevine's (`components/crx_file/id_util.cc`).
 */
export const idOfKeyHash = (keyHash: string): string =>
  Array.from(keyHash.slice(0, 32), (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("")

/**
 * The fields of a protocol buffer message, `bytes`, that are of the
 * length-delimited kind, each by its field number, in their order: the only
 * kind a CRX3 header's messages hold. Fields of other kinds are passed over,
 * as a reader of a later version of the message passes over fields it does
 * not know; a group, which no message here has, a field number of 0, a
 * length past the message's end, or a number past what a safe integer holds
 * is refused.
 */
export const lengthDelimitedFields = (
  bytes: Uint8Array
): Result.Result<ReadonlyArray<{ readonly field: number; readonly value: Uint8Array }>, string> => {
  const fields: Array<{ readonly field: number; readonly value: Uint8Array }> = []
  let at = 0
  /** The varint at `at`, moving past it, or undefined where it is cut short or larger than a safe integer. */
  const varint = (): number | undefined => {
    let value = 0
    for (let scale = 1; at < bytes.length; scale *= 128) {
      const byte = bytes[at++] ?? 0
      value += (byte & 0x7f) * scale
      if (value > Number.MAX_SAFE_INTEGER) return undefined
      if (byte < 0x80) return value
    }
    return undefined
  }
  while (at < bytes.length) {
    const key = varint()
    if (key === undefined) return Result.fail("a field's key is cut short or too large")
    const field = Math.floor(key / 8)
    const wireType = key % 8
    if (field === 0) return Result.fail("a field is numbered 0")
    if (wireType === 0) {
      if (varint() === undefined) return Result.fail(`field ${field}'s number is cut short or too large`)
    } else if (wireType === 1 || wireType === 5) {
      at += wireType === 1 ? 8 : 4
      if (at > bytes.length) return Result.fail(`field ${field} runs past the message's end`)
    } else if (wireType === 2) {
      const length = varint()
      if (length === undefined || at + length > bytes.length) {
        return Result.fail(`field ${field} runs past the message's end`)
      }
      fields.push({ field, value: bytes.subarray(at, at + length) })
      at += length
    } else {
      return Result.fail(`field ${field} is of wire type ${wireType}, which no CRX3 message holds`)
    }
  }
  return Result.succeed(fields)
}

/** The last value of `field` among `fields`, as a protocol buffer reader takes a field given more than once. */
const lastOf = (fields: ReadonlyArray<{ readonly field: number; readonly value: Uint8Array }>, field: number) =>
  fields.findLast((each) => each.field === field)?.value

/** The four bytes "PK\x05\x06", "PK\x06\x06" and "PK\x06\x07" that start the ends of a ZIP file's records. */
const zipEnds = [[0x50, 0x4b, 0x05, 0x06], [0x50, 0x4b, 0x06, 0x06], [0x50, 0x4b, 0x06, 0x07]] as const

/** Whether `bytes` holds `sought` anywhere. */
const holds = (bytes: Uint8Array, sought: ReadonlyArray<number>) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(Buffer.from(sought))

/** The signature algorithm of each kind of proof a header holds, by its field number, and the key it takes. */
const proofKinds = [
  { field: 2, keyType: "rsa", name: "RSA" },
  { field: 3, keyType: "ec", name: "ECDSA" }
] as const

/** The SHA-256 of the keys that must each have signed a file, in lowercase hexadecimal. */
export interface RequiredKeys {
  /** The component's own key, whose identifier (`idOfKeyHash`) the file must declare. */
  readonly component: string
  /** The publisher's key, which signs every component it publishes. */
  readonly publisher: string
}

/**
 * The archive of the CRX3 file `file`, once it verifies: its header parses,
 * holds none of a ZIP file's end records, which could make the file unpack
 * as another archive than the one signed, as Chromium refuses; it declares
 * the component's identifier (`idOfKeyHash` of `keys.component`); every
 * proof's key is of its kind and its signature good; and both keys `keys`
 * names are among them. Anything else is refused, saying why.
 */
export const verifiedArchive = (file: Uint8Array, keys: RequiredKeys): Result.Result<Uint8Array, Crx3Refused> => {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  if (file.length < 12 || Buffer.from(file.subarray(0, 4)).toString("latin1") !== "Cr24") {
    return refused("it does not start as a CRX file does")
  }
  if (view.getUint32(4, true) !== 3) return refused(`it is of CRX format ${view.getUint32(4, true)}, not 3`)
  const headerLength = view.getUint32(8, true)
  if (12 + headerLength > file.length) return refused("its header runs past the file's end")
  const header = file.subarray(12, 12 + headerLength)
  const archive = file.subarray(12 + headerLength)
  if (zipEnds.some((end) => holds(header, end))) return refused("its header holds the end of a ZIP file's record")
  const fields = lengthDelimitedFields(header)
  if (Result.isFailure(fields)) return refused(`its header cannot be read: ${fields.failure}`)
  const signedData = lastOf(fields.success, 10000) ?? new Uint8Array()
  const signedFields = lengthDelimitedFields(signedData)
  if (Result.isFailure(signedFields)) return refused(`its signed data cannot be read: ${signedFields.failure}`)
  // The identifier as 16 bytes, the first half of the key's SHA-256.
  const declared = lastOf(signedFields.success, 1)
  if (declared === undefined || Buffer.from(declared).toString("hex") !== keys.component.slice(0, 32)) {
    return refused(`it does not declare the component ${idOfKeyHash(keys.component)}`)
  }
  const signedLength = Buffer.alloc(4)
  signedLength.writeUInt32LE(signedData.length)
  const signed = Buffer.concat([Buffer.from("CRX3 SignedData\x00", "latin1"), signedLength, signedData, archive])
  const signers = new Set<string>()
  for (const kind of proofKinds) {
    for (const proof of fields.success.filter((each) => each.field === kind.field)) {
      const proofFields = lengthDelimitedFields(proof.value)
      if (Result.isFailure(proofFields)) return refused(`an ${kind.name} proof cannot be read: ${proofFields.failure}`)
      const key = lastOf(proofFields.success, 1) ?? new Uint8Array()
      const signature = lastOf(proofFields.success, 2) ?? new Uint8Array()
      const keyHash = sha256Hex(key)
      const good = goodSignature(key, kind.keyType, signed, signature)
      if (good !== undefined) return refused(`the ${kind.name} proof of the key ${keyHash} ${good}`)
      signers.add(keyHash)
    }
  }
  if (!signers.has(keys.component)) return refused(`the component's key, ${keys.component}, did not sign it`)
  if (!signers.has(keys.publisher)) return refused(`the publisher's key, ${keys.publisher}, did not sign it`)
  return Result.succeed(archive)
}

/**
 * Why `signature` is not a good SHA-256 signature of `signed` by `key`, a
 * DER SubjectPublicKeyInfo of `keyType`, worded to follow "the proof", or
 * none where it is: RSA with PKCS #1 v1.5 padding, or ECDSA with a DER
 * signature, as Chromium verifies each.
 */
const goodSignature = (
  key: Uint8Array,
  keyType: "rsa" | "ec",
  signed: Uint8Array,
  signature: Uint8Array
): string | undefined => {
  let publicKey
  try {
    publicKey = createPublicKey({ key: Buffer.from(key), format: "der", type: "spki" })
  } catch {
    return "has a key that cannot be read"
  }
  if (publicKey.asymmetricKeyType !== keyType) return `has a key of type ${publicKey.asymmetricKeyType}`
  try {
    return verify("sha256", signed, publicKey, signature) ? undefined : "has a signature that does not verify"
  } catch {
    return "has a signature that cannot be read"
  }
}
