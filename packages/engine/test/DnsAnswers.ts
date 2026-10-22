// SPDX-License-Identifier: AGPL-3.0-only

/** One answer record: its type code and data, under the question's name or a name of its own. */
export interface AnswerRecord {
  readonly type: number
  readonly data: ReadonlyArray<number>
  /** The record's owner written out in full; by default a pointer to the question's name. */
  readonly owner?: string
}

/** A name as DNS writes it, label by label, without compression. */
export const encodeName = (name: string): Array<number> => [
  ...name.split(".").flatMap((label) => [label.length, ...Buffer.from(label, "ascii")]),
  0
]

/**
 * An answer to the query `asked`, as a resolver writes one: its header, with
 * `flags` (a successful recursive answer by default), its question, then
 * `records`.
 */
export const answer = (asked: Uint8Array, records: ReadonlyArray<AnswerRecord>, flags = 0x8180): Uint8Array =>
  Uint8Array.from([
    asked[0] ?? 0,
    asked[1] ?? 0,
    flags >> 8,
    flags & 0xff,
    0,
    1,
    records.length >> 8,
    records.length & 0xff,
    0,
    0,
    0,
    0,
    ...asked.subarray(12),
    ...records.flatMap((record) => [
      // A pointer to the question's name at offset 12, which resolvers use.
      ...(record.owner === undefined ? [0xc0, 0x0c] : encodeName(record.owner)),
      record.type >> 8,
      record.type & 0xff,
      0,
      1,
      0,
      0,
      0x0e,
      0x10,
      record.data.length >> 8,
      record.data.length & 0xff,
      ...record.data
    ])
  ])

/** The name and type of a query's first question, or undefined for a message without one. */
export const questionOf = (message: Uint8Array): { readonly name: string; readonly type: number } | undefined => {
  const labels: Array<string> = []
  let at = 12
  for (;;) {
    const length = message[at]
    if (length === undefined || length > 63) return undefined
    at += 1
    if (length === 0) break
    labels.push(Buffer.from(message.subarray(at, at + length)).toString("ascii"))
    at += length
  }
  if (at + 2 > message.length) return undefined
  return { name: labels.join("."), type: ((message[at] ?? 0) << 8) | (message[at + 1] ?? 0) }
}

const hexGroups = (part: string): Array<number> =>
  part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16))

/** The bytes of an IPv4 or IPv6 address written as text. */
export const addressBytes = (address: string): Array<number> => {
  if (!address.includes(":")) return address.split(".").map(Number)
  const [head = "", tail = ""] = address.split("::")
  const front = hexGroups(head)
  const back = hexGroups(tail)
  const groups = address.includes("::")
    ? [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back]
    : front
  return groups.flatMap((group) => [group >> 8, group & 0xff])
}
