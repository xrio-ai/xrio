// SPDX-License-Identifier: MIT
/**
 * What the tests of Windows' security calls and judges stand in for, in the
 * contract's and the Engine's tests alike: the user they read and judge for,
 * and `node:ffi`'s way of giving a buffer's address.
 */

/** A user's security identifier, of the form Windows gives a local account's. */
export const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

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
