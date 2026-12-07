// SPDX-License-Identifier: AGPL-3.0-only

/** Lists the string keys and values of a parsed workflow. */
export const stringsOf = (value) => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(stringsOf)
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...stringsOf(inner)])
  }
  return []
}
