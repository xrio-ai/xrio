// SPDX-License-Identifier: MIT
import { Redacted, Schema } from "effect"
import { Base64Url } from "effect/encoding"

/** How many bytes an Engine's key encodes: 256 bits, which `makeEngineKey` makes random, past any guess. */
export const engineKeyBytes = 32

/**
 * The form of an Engine's key in words, for a refusal of a key outside it,
 * as what follows "which is" or "Expected an Engine's key,".
 */
export const engineKeyForm =
  "32 bytes in base64url without padding: 43 characters, each a letter, a digit, - or _, the last one of "
  + "A E I M Q U Y c g k o s w 0 4 8"

/**
 * The form of every key an Engine takes from a client, sent as
 * `Authorization: Bearer <key>`: the one in its key file, and the one a
 * server's clients are given, alike. It is `engineKeyBytes` bytes in
 * base64url without padding, as RFC 4648 (section 5) writes them: 43
 * characters, each a letter, a digit, `-` or `_`, every one of which RFC 6750
 * allows in a bearer token. 32 bytes are 256 bits and 43 characters carry
 * 258, so an encoder writes the last character's two low bits as 0, and the
 * last character of an encoding is one of 16. The form takes only those, so
 * that a decoder that holds those bits to 0, as RFC 4648 (section 3.5) lets
 * one, takes every key this takes. A client holds a key to it before it
 * sends one, and the Engine refuses a key outside it, so that a key one
 * takes is a key the other takes.
 *
 * The form says nothing of how a key was made: 43 `A`s are in it. A key
 * `makeEngineKey` makes is 256 random bits; one a user makes must come from
 * a source of random bytes for cryptography too.
 */
export const EngineKey = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u, { message: `Expected an Engine's key, ${engineKeyForm}` })
)

/** An Engine's key, `EngineKey`'s type. */
export type EngineKey = typeof EngineKey.Type

/**
 * A new Engine's key, of `engineKeyBytes` random bytes from the runtime's
 * source of them for cryptography, `crypto.getRandomValues`, which Node, the
 * other server runtimes and browsers each give, so that the Engine and any
 * client make keys the same way. It is `Redacted`, as every key is held, so
 * that a log line or an error that holds it shows none of it; a caller that
 * writes it out reads it with `Redacted.value`.
 */
export const makeEngineKey = (): Redacted.Redacted =>
  Redacted.make(Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(engineKeyBytes))))
