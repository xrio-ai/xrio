// SPDX-License-Identifier: MIT
/**
 * What the tests of Windows' security calls and judges stand in for, in the
 * contract's, the Engine's and the TypeScript SDK's tests alike: the user they
 * read and judge for, a security identifier as Windows keeps it, and
 * `node:ffi`'s way of giving a buffer's address.
 */

/** A user's security identifier, of the form Windows gives a local account's. */
export const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** `text`, a security identifier as Windows writes one, as the bytes it keeps it in. */
export const sidBytes = (text: string) => {
  const [, , authority = "0", ...parts] = text.split("-")
  const bytes = Buffer.alloc(8 + 4 * parts.length)
  bytes.writeUInt8(1, 0)
  bytes.writeUInt8(parts.length, 1)
  bytes.writeUIntBE(Number(authority), 2, 6)
  parts.forEach((part, index) => bytes.writeUInt32LE(Number(part), 8 + 4 * index))
  return bytes
}

/** `node:ffi`'s `getRawPointer` for a stand-in: each buffer's address is one it is given the first time it is asked for. */
export const addressBook = () => {
  const buffers = new Map<bigint, Buffer>()
  return (buffer: Buffer) => {
    for (const [address, known] of buffers) if (known === buffer) return address
    const address = 0x10000n + BigInt(buffers.size) * 0x1000n
    buffers.set(address, buffer)
    return address
  }
}
