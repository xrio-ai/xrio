// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { systemPath } from "./Paths.ts"

/**
 * Writes small MaxMind DB files, the location database's format, for tests,
 * as the format's specification describes it
 * (https://maxmind.github.io/MaxMind-DB/): a search tree of 24-bit records,
 * then the data section, then the metadata. The tree is over IPv6 addresses,
 * with IPv4 under `::/96` as in DB-IP's and MaxMind's files, or over IPv4
 * alone.
 */

/** A value in a record. Whole numbers are written as unsigned 32-bit integers, others as doubles. */
type Value = string | number | ReadonlyArray<Value> | { readonly [key: string]: Value }

/** A network, such as `93.184.216.0/24` or `2001:db8::/32`, and the record of every address in it. */
export type Entry = readonly [network: string, record: Value]

/** How to write the file. */
export interface WriteOptions {
  /** The IP version of the tree, 4 or 6, which the metadata states; 6 if not given. Any other number is written to the metadata only. */
  readonly ipVersion?: number
  /**
   * The type of database the metadata states: `Xrio-Test-City` if not given;
   * a number in its place, or none with `null`, as a malformed file has it.
   */
  readonly databaseType?: string | number | null
  /**
   * When the metadata says the database was built, in seconds since 1970 UTC:
   * `buildEpoch` if not given; a string in its place, as a malformed file has it.
   */
  readonly buildEpoch?: number | string
}

/** When a test's database was built, as its metadata says, unless its options say otherwise: 2025-10-04 UTC. */
export const buildEpoch = 1_759_536_000

// The data types this writer uses; the extended ones (above 7) are written
// after a control byte of type 0.
const utf8String = 2
const double = 3
const uint32 = 6
const map = 7
const array = 11

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

/** A field's control byte, its extended type byte if any, and the bytes of a size above 28. */
const control = (type: number, size: number): Uint8Array => {
  const head = (type > 7 ? 0 : type) << 5
  const extended = type > 7 ? [type - 7] : []
  if (size < 29) return Uint8Array.from([head | size, ...extended])
  if (size < 285) return Uint8Array.from([head | 29, ...extended, size - 29])
  const rest = size - 285
  return Uint8Array.from([head | 30, ...extended, rest >> 8, rest & 0xff])
}

const isList = (value: Value): value is ReadonlyArray<Value> => Array.isArray(value)

const encode = (value: Value): Uint8Array => {
  if (typeof value === "string") {
    const text = new TextEncoder().encode(value)
    return concat([control(utf8String, text.length), text])
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 0 && value < 2 ** 32) {
      const bytes: Array<number> = []
      for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256)
      return concat([control(uint32, bytes.length), Uint8Array.from(bytes)])
    }
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setFloat64(0, value)
    return concat([control(double, 8), bytes])
  }
  if (isList(value)) return concat([control(array, value.length), ...value.map(encode)])
  const fields = Object.entries(value)
  return concat([control(map, fields.length), ...fields.flatMap(([key, field]) => [encode(key), encode(field)])])
}

/** The 16 bytes of an IPv4 or IPv6 address, IPv4 as `::a.b.c.d`. */
const addressBytes = (address: string): Uint8Array => {
  const bytes = new Uint8Array(16)
  if (address.includes(".")) {
    for (const [index, part] of address.split(".").entries()) bytes[12 + index] = Number(part)
    return bytes
  }
  const [head = "", tail = ""] = address.split("::")
  const headGroups = head === "" ? [] : head.split(":")
  const tailGroups = tail === "" ? [] : tail.split(":")
  const zeros = Array.from({ length: 8 - headGroups.length - tailGroups.length }, () => "0")
  for (const [index, group] of [...headGroups, ...zeros, ...tailGroups].entries()) {
    const value = Number.parseInt(group, 16)
    bytes[2 * index] = value >> 8
    bytes[2 * index + 1] = value & 0xff
  }
  return bytes
}

const bitAt = (bytes: Uint8Array, depth: number): 0 | 1 => ((bytes[depth >> 3] ?? 0) >> (7 - (depth & 7))) & 1 ? 1 : 0

/** A record in the search tree: another node, a record in the data section, or nothing. */
type Slot = { readonly node: number } | { readonly data: number } | undefined

/** A MaxMind DB file holding `entries`, whose networks must not overlap. */
export const maxMindDb = (entries: ReadonlyArray<Entry>, options: WriteOptions = {}): Uint8Array => {
  const ipVersion = options.ipVersion ?? 6
  const records = entries.map(([, record]) => encode(record))
  const offsets: Array<number> = []
  let end = 0
  for (const record of records) {
    offsets.push(end)
    end += record.length
  }

  const nodes: Array<[Slot, Slot]> = [[undefined, undefined]]
  for (const [index, [network]] of entries.entries()) {
    const [address = "", length = ""] = network.split("/")
    const bytes = ipVersion === 4 ? addressBytes(address).slice(12) : addressBytes(address)
    const prefix = Number(length) + (ipVersion !== 4 && address.includes(".") ? 96 : 0)
    let node = 0
    for (let depth = 0; depth < prefix - 1; depth++) {
      const side = bitAt(bytes, depth)
      const next = nodes[node]?.[side]
      if (next !== undefined && "node" in next) {
        node = next.node
        continue
      }
      nodes.push([undefined, undefined])
      const created = nodes.length - 1
      const current = nodes[node]
      if (current !== undefined) current[side] = { node: created }
      node = created
    }
    const leaf = nodes[node]
    if (leaf !== undefined) leaf[bitAt(bytes, prefix - 1)] = { data: offsets[index] ?? 0 }
  }

  // A record holds a node's number, the node count for nothing, or the node
  // count plus 16 plus an offset in the data section.
  const nodeCount = nodes.length
  const valueOf = (slot: Slot) =>
    slot === undefined ? nodeCount : "node" in slot ? slot.node : nodeCount + 16 + slot.data
  const tree = new Uint8Array(nodeCount * 6)
  for (const [index, [left, right]] of nodes.entries()) {
    for (const [half, slot] of [[0, left], [3, right]] as const) {
      const value = valueOf(slot)
      tree.set([value >> 16, (value >> 8) & 0xff, value & 0xff], index * 6 + half)
    }
  }

  const databaseType = options.databaseType === undefined ? "Xrio-Test-City" : options.databaseType
  const metadata = encode({
    node_count: nodeCount,
    record_size: 24,
    ip_version: ipVersion,
    ...(databaseType === null ? {} : { database_type: databaseType }),
    languages: ["en"],
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: options.buildEpoch ?? buildEpoch,
    description: { en: "A location database for tests" }
  })
  const marker = Uint8Array.from([0xab, 0xcd, 0xef, ...new TextEncoder().encode("MaxMind.com")])
  return concat([tree, new Uint8Array(16), ...records, marker, metadata])
}

/**
 * Writes `bytes` to a file of its own, which is removed when the scope
 * closes, and gives its path. Its folder is made in the system's folder for
 * temporary files as the system resolves it, since Effect joins a prefixed
 * folder to `TMPDIR` by the path's text, which a `..` after a link would
 * send elsewhere.
 */
export const temporaryFile = (bytes: Uint8Array) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      directory: yield* systemPath(tmpdir()),
      prefix: "xrio-location-"
    })
    const path = join(directory, "location.mmdb")
    yield* fileSystem.writeFile(path, bytes)
    return path
  })
