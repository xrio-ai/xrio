// SPDX-License-Identifier: AGPL-3.0-only
import { settingsDigestLabel, type SettingValue } from "@xrio/contract"
import { Option, Predicate, Redacted } from "effect"
import { createHmac } from "node:crypto"

/** A setting's value as JSON can hold it: an `Option` as its value or `null`, and a redacted value as what it holds. */
const plainValue = (value: unknown): unknown =>
  Option.isOption(value)
    ? Option.match(value, { onNone: () => null, onSome: plainValue })
    : Redacted.isRedacted(value)
    ? Redacted.value(value)
    : value

/**
 * `value` as JSON with no whitespace, every object's keys sorted by their
 * UTF-16 code units, every list in its order, and text escaped as
 * `JSON.stringify` escapes it, a lone surrogate as a `\u` escape: so that two
 * equal values give the same text, and a client in another language can make
 * it as the contract's `SettingDigest` says.
 */
const sortedJson = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(sortedJson).join(",")}]`
    : Predicate.isObject(value)
    ? `{${
      Object.keys(value).toSorted().map((name) =>
        `${JSON.stringify(name)}:${sortedJson((value as Record<string, unknown>)[name])}`
      ).join(",")
    }}`
    : JSON.stringify(value)

/**
 * The setting `name`'s value, `value`, as `GET /v1/engine` gives it
 * (`SettingValue`): a number, a boolean, or `null` when unset, as it is; any
 * other value, which is or holds text, as its digest, an HMAC-SHA-256 keyed
 * with the UTF-8 of `key`, the key file's, over the UTF-8 of
 * `settingsDigestLabel`, a 0 byte, `name`, a 0 byte and the value as JSON,
 * every object's keys sorted (`sortedJson`), in base64url with no padding: so
 * that no two settings' digests can stand for each other, and a client that
 * holds the key makes the same digest of the same value.
 */
export const settingValue = (key: Redacted.Redacted, name: string, value: unknown): SettingValue => {
  const plain = plainValue(value)
  if (plain === null || typeof plain === "boolean" || typeof plain === "number") return plain
  return {
    digest: createHmac("sha256", Redacted.value(key)).update(`${settingsDigestLabel}\0${name}\0${sortedJson(plain)}`)
      .digest("base64url")
  }
}
