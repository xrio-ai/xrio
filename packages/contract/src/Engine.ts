// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { requestMetaAlone } from "./Common.ts"
import { described } from "./Field.ts"

/** The form of `EngineSettings` this contract gives: a later one changes it, so that no older client misreads it. */
export const engineSettingsForm = 1

/** The label each setting's digest is made under, ahead of the setting's key and its value (`EngineSettings`). */
export const settingsDigestLabel = "xrio-settings-digest-1"

/**
 * A setting's value whose text is not given: an HMAC-SHA-256, keyed with the
 * UTF-8 of the key file's key, of the UTF-8 of `settingsDigestLabel`, a 0
 * byte, the setting's key, a 0 byte, and the value as JSON with no
 * whitespace, every object's keys sorted by their UTF-16 code units, every
 * list in its order and text escaped as ECMAScript's `JSON.stringify`
 * escapes it, a lone surrogate among it as a `\u` escape of four lowercase
 * hexadecimal digits, in base64url with no padding.
 */
export const SettingDigest = Schema.Struct({
  digest: described(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
    "The HMAC-SHA-256 of the setting's key and value, keyed with the key file's key, in base64url"
  )
})
export type SettingDigest = typeof SettingDigest.Type

/** One setting's value as the Engine gives it: a number, a boolean, `null` when unset, or a digest of any other. */
export const SettingValue = Schema.Union([Schema.Null, Schema.Boolean, Schema.Finite, SettingDigest])
export type SettingValue = typeof SettingValue.Type

/**
 * The settings the Engine runs with, each by its key in `xrio.yaml`, dotted
 * for a nested one, as a flag, a variable, the config file or a default gave
 * it, with no path, URL or secret in them: a value that is or holds text is
 * given as its digest (`SettingDigest`), which only a holder of the key file's
 * key can make, so that a client of this machine can tell whether the Engine
 * runs with its own settings and learns nothing more.
 */
export const EngineSettings = Schema.Struct({
  form: described(Schema.Literal(engineSettingsForm), "The form of these settings: 1"),
  values: described(
    Schema.Record(Schema.String, SettingValue),
    "Each setting by its key in xrio.yaml: a number, a boolean, null when unset, or the digest of any other value"
  )
})
export type EngineSettings = typeof EngineSettings.Type

/** What the Engine says of itself, `GET /v1/engine`'s answer. */
export const EngineDescription = Schema.Struct({
  settings: Schema.optionalKey(
    described(
      EngineSettings,
      "The settings the Engine runs with, given only to a request on a loopback address that carries the key file's key"
    )
  )
})
export type EngineDescription = typeof EngineDescription.Type

/** The answer to `GET /v1/engine`: what the Engine says of itself in `data`, and in `meta` the request's id alone. */
export const EngineDescriptionResponse = Schema.Struct({
  data: described(EngineDescription, "What the Engine says of itself"),
  meta: requestMetaAlone
})
export type EngineDescriptionResponse = typeof EngineDescriptionResponse.Type
