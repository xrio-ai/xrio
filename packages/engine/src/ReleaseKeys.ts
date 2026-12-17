// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The keys that sign the release list, as this release of `xrio` trusts
 * them, and the check of a list's signatures against them. A list is signed
 * with Ed25519, which Node verifies itself, so that nothing outside Node is
 * trusted with the check.
 */
import { Context, Result, Schema } from "effect"
import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto"

/** A key's identifier: the first 16 hexadecimal digits of the SHA-256 of its public half's 32 bytes. */
export const KeyId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{16}$/u, { message: "Expected a key identifier of 16 lowercase hexadecimal digits" })
)

/** One signature of a list: the identifier of the key that made it, and its 64 bytes in base64. */
export const Signature = Schema.Struct({
  key: KeyId,
  signature: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9+/]{86}==$/u, { message: "Expected an Ed25519 signature of 64 bytes in base64" })
  )
})
export type Signature = typeof Signature.Type

/**
 * The most signatures a list carries: one by each key that signs it, as
 * while one key replaces another, with room to spare. More are refused, so
 * that checking a list's signatures takes a bounded time.
 */
export const maxSignatures = 8

/** A public key this release trusts to sign the list. */
export interface TrustedKey {
  /** Its identifier (`KeyId`). */
  readonly id: string
  /** Its public half, as Node verifies with it. */
  readonly publicKey: KeyObject
}

/**
 * The key whose public half is `raw`, its 32 bytes in base64, or why it is
 * none: an Ed25519 public key, as `openssl pkey -pubout` gives it, less the
 * 12 bytes that name its algorithm.
 */
export const trustedKey = (raw: string): Result.Result<TrustedKey, string> => {
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(raw)) return Result.fail("Expected an Ed25519 public key of 32 bytes in base64")
  const bytes = Buffer.from(raw, "base64")
  try {
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") },
      format: "jwk"
    })
    return Result.succeed({ id: createHash("sha256").update(bytes).digest("hex").slice(0, 16), publicKey })
  } catch (error) {
    return Result.fail(`It is no Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The keys this release of `xrio` trusts to sign the list, as their public
 * halves: the key that signs it, and one whose private half is kept apart
 * from the repository and its workflows, so that, if the first is lost or
 * exposed, a list can still be signed by a key that never shared a place
 * with it. A half that is no key is left out, and the test of this set then
 * fails.
 */
const releaseKeyHalves: ReadonlyArray<string> = [
  // Signs the list.
  "Sx/czZ5APbBQEFfdMhh7+zaZR4lgYrqo7P4KaAdJUCs=",
  // Held apart to replace it.
  "Dhm8N1wtDclfYaAOVFaheeKHcqIXSYkyDLi/RnfhgA0="
]

let madeReleaseKeys: ReadonlyArray<TrustedKey> | undefined

/**
 * `releaseKeyHalves` as keys, made as they are first read rather than as the
 * module loads: a key object holds a handle of Node's own, which `xrio`'s
 * startup snapshot, holding this module loaded, could not keep.
 */
const releaseKeys = (): ReadonlyArray<TrustedKey> =>
  madeReleaseKeys ??= releaseKeyHalves.flatMap((raw) =>
    Result.match(trustedKey(raw), { onSuccess: (key) => [key], onFailure: () => [] })
  )

/**
 * The keys a list must be signed by, one of them at least: this release's
 * own (`releaseKeys`), unless a test gives its own.
 */
export const Trusted = Context.Reference<ReadonlyArray<TrustedKey>>("xrio/engine/ReleaseKeys", {
  defaultValue: () => releaseKeys()
})

/**
 * The identifiers of the keys of `keys` whose signatures among `signatures`
 * verify over `signed`, at least one, or why there is none. Signatures by a
 * key not among them are passed over, so that a list can be signed by a key
 * this release does not know beside one it does, as while one key replaces
 * another. Each key that verifies is named, so that what it signed can be
 * kept as that key's (`VerifiedLists`).
 */
export const signersOf = (
  signed: Uint8Array,
  signatures: ReadonlyArray<Signature>,
  keys: ReadonlyArray<TrustedKey>
): Result.Result<ReadonlyArray<string>, string> => {
  if (keys.length === 0) return Result.fail("this release of xrio trusts no key to sign it yet")
  if (signatures.length === 0) return Result.fail("it is not signed")
  const byTrusted = signatures.flatMap(({ key, signature }) => {
    const trusted = keys.find(({ id }) => id === key)
    return trusted === undefined ? [] : [{ trusted, signature }]
  })
  if (byTrusted.length === 0) return Result.fail("it is signed by no key this release of xrio trusts")
  const signers = byTrusted.flatMap(({ signature, trusted }) =>
    verify(null, signed, trusted.publicKey, Buffer.from(signature, "base64")) ? [trusted.id] : []
  )
  return signers.length === 0 ? Result.fail("its signature does not verify") : Result.succeed([...new Set(signers)])
}
