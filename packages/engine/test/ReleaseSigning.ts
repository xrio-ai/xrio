// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Keys of the tests' own that sign release lists, as the project's key signs
 * the lists it serves, and the Engine's trust in them.
 */
import { Effect, Result } from "effect"
import { generateKeyPairSync, sign } from "node:crypto"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A key that signs lists: as a release trusts it, and its signature of a list's text. */
export interface TestKey {
  readonly trusted: ReleaseKeys.TrustedKey
  readonly sign: (text: string) => ReleaseKeys.Signature
}

/** A new key, made for one run of the tests and never kept. */
export const makeTestKey = (): TestKey => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64")
  const trusted = Result.getOrThrow(ReleaseKeys.trustedKey(raw))
  return {
    trusted,
    sign: (text) => ({
      key: trusted.id,
      signature: sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64")
    })
  }
}

/** The key the tests sign lists with, and trust (`trusting`). */
export const testKey = makeTestKey()

/**
 * `list`, its text as given or else its JSON, as it is served, signed by
 * each of `keys`, the test key by default.
 */
export const signedList = (list: unknown, keys: ReadonlyArray<TestKey> = [testKey]): string => {
  const text = typeof list === "string" ? list : JSON.stringify(list)
  return ReleaseList.servedText(text, keys.map((key) => key.sign(text)))
}

/** `effect`, trusting `keys`, the test key by default, as this release's own keys. */
export const trusting = (keys: ReadonlyArray<TestKey> = [testKey]) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, ReleaseKeys.Trusted, keys.map(({ trusted }) => trusted))
