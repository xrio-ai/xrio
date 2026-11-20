// SPDX-License-Identifier: AGPL-3.0-only
import { Schema, SchemaTransformation } from "effect"

/**
 * A field of a `/proc` status file, which Linux writes on a line of its own:
 * its name, a colon and a tab, then the value. A line break is only ever
 * `\n`, which Linux escapes in a thread's name, while a regular expression's
 * lines also end at `\r` and at Unicode's line separators.
 */
export const statusField = (status: string, name: string) => {
  const prefix = `${name}:\t`
  return status.split("\n").find((line) => line.startsWith(prefix))?.slice(prefix.length)
}

/** A number Linux writes in decimal, of the digits `pattern` allows. */
export const decimal = (pattern: RegExp) =>
  Schema.String.check(Schema.isPattern(pattern)).pipe(
    Schema.decodeTo(Schema.Int, SchemaTransformation.numberFromString)
  )
