// SPDX-License-Identifier: AGPL-3.0-only
import type * as SocketTable from "../src/SocketTable.ts"

/** A socket to write into a table: its two ends as an address's bytes and a port, its user and its inode. */
export interface Written {
  readonly local: readonly [ReadonlyArray<number>, number]
  readonly remote: readonly [ReadonlyArray<number>, number]
  readonly user: number
  readonly inode: number
}

/** The header line Linux writes at the top of `/proc/net/tcp`. */
export const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"

/** An address's bytes as Linux writes them: each 32-bit word in the machine's byte order, in hex. */
const hexOf = (bytes: ReadonlyArray<number>, byteOrder: SocketTable.ByteOrder) => {
  const buffer = Buffer.from(bytes)
  return (byteOrder === "LE" ? buffer.swap32() : buffer).toString("hex").toUpperCase()
}

/** An entry's line, as Linux's `tcp4_seq_show` and `tcp6_seq_show` write one. */
const lineOf = (index: number, entry: Written, byteOrder: SocketTable.ByteOrder) => {
  const end = ([bytes, port]: readonly [ReadonlyArray<number>, number]) =>
    `${hexOf(bytes, byteOrder)}:${port.toString(16).toUpperCase().padStart(4, "0")}`
  return `${String(index).padStart(4)}: ${end(entry.local)} ${end(entry.remote)} 01 00000000:00000000 `
    + `00:00000000 00000000 ${String(entry.user).padStart(5)}        0 ${entry.inode} 1 0000000000000000 20 4 30 10 -1`
}

/** A table of `entries`, with its header, as Linux writes one. */
export const tableOf = (entries: ReadonlyArray<Written>, byteOrder: SocketTable.ByteOrder) =>
  [header, ...entries.map((entry, index) => lineOf(index, entry, byteOrder)), ""].join("\n")
