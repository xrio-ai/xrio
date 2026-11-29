// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The digests a client of this machine and the Engine show each other that
 * they hold the key file's key with, so that neither sends the key: the
 * Engine's proof (`EngineProof` in the contract), so that a client takes an
 * Engine only once it has shown it holds the key and is the process and the
 * instance its record names; and a client's request to stop
 * (`EngineStopRequest`), so that the Engine stops only for a client that
 * holds the key, and only the instance the request was made for.
 *
 * @module
 */
import { engineProofLabel, engineStopLabel } from "@xrio/contract"
import { Redacted } from "effect"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/** A new challenge: 32 random bytes, in base64url with no padding. */
export const newChallenge = (): string => randomBytes(32).toString("base64url")

/**
 * An HMAC-SHA-256 keyed with the UTF-8 of `key`, of the UTF-8 of `label`
 * and of each of `parts` after a 0 byte, in base64url with no padding.
 */
const digestOf = (key: Redacted.Redacted, label: string, parts: ReadonlyArray<string>): string =>
  createHmac("sha256", Redacted.value(key)).update([label, ...parts].join("\0")).digest("base64url")

/** Whether `given` is `expected`, compared in constant time once both are of the same length, as every digest is. */
const sameDigest = (expected: string, given: string): boolean => {
  const want = Buffer.from(expected, "utf8")
  const got = Buffer.from(given, "utf8")
  return got.length === want.length && timingSafeEqual(got, want)
}

/** A new id for an instance of the Engine (`EngineRecord.instance`): 32 random bytes, in base64url with no padding. */
export const newInstance = (): string => randomBytes(32).toString("base64url")

/**
 * The digest that proves `key` for `challenge`, the process `pid` and the
 * instance of the Engine `instance`, its record's (`EngineRecord.instance`):
 * an HMAC-SHA-256 keyed with the UTF-8 of `key`, of the UTF-8 of
 * `engineProofLabel`, a 0 byte, `challenge`, a 0 byte, `pid` in decimal
 * digits, a 0 byte and `instance`, in base64url with no padding.
 */
export const proofDigest = (key: Redacted.Redacted, challenge: string, pid: number, instance: string): string =>
  digestOf(key, engineProofLabel, [challenge, String(pid), instance])

/**
 * Whether `digest`, as an answer gave it, proves `key` for `challenge`, the
 * process `pid` and the instance `instance` (`proofDigest`).
 */
export const proves = (
  key: Redacted.Redacted,
  challenge: string,
  pid: number,
  instance: string,
  digest: string
): boolean => sameDigest(proofDigest(key, challenge, pid, instance), digest)

/**
 * The digest of a request to stop the process `pid`, the instance of the
 * Engine `instance`, as its record gives them, made with `key` for
 * `challenge`: an HMAC-SHA-256 keyed with the UTF-8 of `key`, of the UTF-8 of
 * `engineStopLabel`, a 0 byte, `challenge`, a 0 byte, `pid` in decimal
 * digits, a 0 byte and `instance`, in base64url with no padding.
 */
export const stopDigest = (key: Redacted.Redacted, challenge: string, pid: number, instance: string): string =>
  digestOf(key, engineStopLabel, [challenge, String(pid), instance])

/** Whether `digest`, as a request to stop gave it, was made with `key` for this instance (`stopDigest`). */
export const asksStop = (
  key: Redacted.Redacted,
  challenge: string,
  pid: number,
  instance: string,
  digest: string
): boolean => sameDigest(stopDigest(key, challenge, pid, instance), digest)
