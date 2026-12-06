// SPDX-License-Identifier: AGPL-3.0-only
import { writeFileSync } from "node:fs"
import * as NodeFfi from "../src/NodeFfi.ts"

/** What of `node:ffi` the helper calls, which Node 24's types do not declare. */
interface Ffi {
  readonly dlopen: (path: string, signatures: object) => {
    readonly functions: {
      readonly CreateFileW: (
        name: Buffer,
        access: number,
        share: number,
        security: bigint,
        disposition: number,
        flags: number,
        template: bigint
      ) => bigint
      readonly DeviceIoControl: (
        handle: bigint,
        code: number,
        input: Buffer,
        inputSize: number,
        output: bigint,
        outputSize: number,
        returned: Buffer,
        overlapped: bigint
      ) => number
      readonly CloseHandle: (handle: bigint) => number
    }
  }
}

const signatures = {
  CreateFileW: { arguments: ["buffer", "uint32", "uint32", "uint64", "uint32", "uint32", "uint64"], return: "pointer" },
  DeviceIoControl: {
    arguments: ["pointer", "uint32", "buffer", "uint32", "uint64", "uint32", "buffer", "uint64"],
    return: "int32"
  },
  CloseHandle: { arguments: ["pointer"], return: "int32" }
} as const

/** Whether `module`, `node:ffi` as this Node loads it, can open a library's functions. */
const hasFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && "dlopen" in module && typeof module.dlopen === "function"

const GENERIC_WRITE = 0x40000000
const OPEN_EXISTING = 3
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FSCTL_SET_REPARSE_POINT = 0x000900a4
const IO_REPARSE_TAG_SYMLINK = 0xa000000c

/**
 * The reparse data of an absolute symbolic link whose target is `target`,
 * as Windows keeps it: its tag and length, then the offsets and lengths of
 * the substitute and the print name, its flags, none, which mark it
 * absolute, and the two names.
 */
const symbolicLinkData = (target: string) => {
  const name = Buffer.from(target, "utf16le")
  const names = Buffer.concat([name, Buffer.alloc(2), name, Buffer.alloc(2)])
  const data = Buffer.alloc(20 + names.byteLength)
  data.writeUInt32LE(IO_REPARSE_TAG_SYMLINK, 0)
  data.writeUInt16LE(12 + names.byteLength, 4)
  data.writeUInt16LE(0, 8)
  data.writeUInt16LE(name.byteLength, 10)
  data.writeUInt16LE(name.byteLength + 2, 12)
  data.writeUInt16LE(name.byteLength, 14)
  data.writeUInt32LE(0, 16)
  names.copy(data, 20)
  return data
}

/**
 * Makes `link` a symbolic link to a file's name whose target, stored as
 * Windows keeps it, is `target` as written, by Windows' own
 * `FSCTL_SET_REPARSE_POINT` through `node:ffi`: so that a target Node's and
 * Python's own calls would not store, as an object manager's path such as
 * `\Device\NamedPipe\<name>`, can be made. Nothing is opened but the link.
 * Windows lets an account with the right to make symbolic links do it, as a
 * hosted runner's; it throws where the call fails.
 */
export const absoluteLink = (link: string, target: string) => {
  const ffi = NodeFfi.load()
  if (!hasFfi(ffi)) throw new Error("this Node has no node:ffi")
  const { CreateFileW, DeviceIoControl, CloseHandle } = ffi.dlopen("kernel32.dll", signatures).functions
  writeFileSync(link, "")
  const handle = CreateFileW(
    Buffer.from(`${link}\0`, "utf16le"),
    GENERIC_WRITE,
    0,
    0n,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
    0n
  )
  try {
    const data = symbolicLinkData(target)
    if (DeviceIoControl(handle, FSCTL_SET_REPARSE_POINT, data, data.byteLength, 0n, 0, Buffer.alloc(4), 0n) === 0) {
      throw new Error(`the reparse point of ${link} could not be set`)
    }
  } finally {
    CloseHandle(handle)
  }
}
