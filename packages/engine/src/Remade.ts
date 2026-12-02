// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"

/**
 * Makes a value of `schema` again from its encoding, with `change` applied
 * to that encoding: so that the value made holds exactly the schema's
 * declared fields, each as the value had it unless `change` gives it
 * another, whatever the fields are named. An error is made again this way
 * and not by a spread: an error is iterable, and its message is its own
 * property and not enumerable, as a `cause` would be, so a spread would not
 * copy them. `change` must give an encoding of a value of the schema: the
 * caller's mistake there is a defect.
 */
export const remade = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encode = Schema.encodeEffect(schema)
  const decode = Schema.decodeEffect(schema)
  return (value: S["Type"], change: (encoded: S["Encoded"]) => S["Encoded"]): Effect.Effect<S["Type"]> =>
    encode(value).pipe(
      Effect.flatMap((encoded) => decode(change(encoded))),
      Effect.orDie
    )
}
