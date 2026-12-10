// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { SecurityCallFailed } from "xrio-contract/windows"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"

// What the Engine's tests on Windows do to an entry as another program may, through the functions the Engine opens
// with node:ffi (`WindowsSecurity.functionsOf`), in the test's own process. A first start of Windows PowerShell,
// which these tests once made such changes through, took about 3 s on a hosted runner doing nothing else, and a case
// that started one ran past its 20 s limit, to 34 s, on a slow one.

const DELETE = 0x00010000
const READ_CONTROL = 0x00020000
const WRITE_DAC = 0x00040000
const GENERIC_WRITE = 0x40000000
const FILE_SHARE_ALL = 0x1 | 0x2 | 0x4
const CREATE_NEW = 1
const OPEN_EXISTING = 3
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
const FILE_FLAG_DELETE_ON_CLOSE = 0x04000000
const SE_FILE_OBJECT = 1
const SDDL_REVISION_1 = 1
const DACL_SECURITY_INFORMATION = 0x4
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn

/** `path`, then `name`'s UTF-16 code units as they are, as Windows takes a path: in UTF-16, ending in a null. */
const nameOf = (path: string, name: ReadonlyArray<number> = []) =>
  Buffer.concat([Buffer.from(path, "utf16le"), Buffer.from(Uint16Array.from(name).buffer), Buffer.alloc(2)])

/** How an entry is opened: the access asked for, what to do where it is there or not, and the flags. */
interface Opening {
  readonly access: number
  readonly disposition: number
  readonly flags: number
}

/**
 * Opens the entry named `name` as `opening` says, runs `use` on its handle,
 * and closes it. Fails, naming `path`, where Windows opens nothing, or with
 * the reason `use` gives.
 */
const withHandle = Effect.fn("WindowsCalls.withHandle")(function*(
  path: string,
  name: Buffer,
  opening: Opening,
  use: (functions: WindowsSecurity.Functions, handle: bigint) => string | undefined
) {
  const functions = yield* WindowsSecurity.functionsOf(path, NodeFfi.load(), process.versions.node)
  const reason = yield* Effect.try({
    try: () => {
      const { kernel } = functions.read
      const handle = kernel.CreateFileW(
        name,
        opening.access,
        FILE_SHARE_ALL,
        0n,
        opening.disposition,
        opening.flags,
        0n
      )
      if (handle === 0n || handle === INVALID_HANDLE_VALUE) return "Windows opened nothing there"
      try {
        return use(functions, handle)
      } finally {
        kernel.CloseHandle(handle)
      }
    },
    catch: (cause) => new SecurityCallFailed({ path, reason: String(cause) })
  })
  return reason === undefined ? undefined : yield* new SecurityCallFailed({ path, reason })
})

/**
 * Sets the access list of the folder or file at `path` to the one the
 * security descriptor's text `text` gives (SDDL), as .NET's
 * `SetAccessControl` sets it: a list marked protected (`P`) is set as it
 * is; any other as one that takes what its folder passes on, which Windows
 * adds again from the folder, as it does for a list a user sets.
 */
export const setList = Effect.fn("WindowsCalls.setList")(function*(path: string, text: string) {
  yield* withHandle(
    path,
    nameOf(path),
    { access: READ_CONTROL | WRITE_DAC, disposition: OPEN_EXISTING, flags: FILE_FLAG_BACKUP_SEMANTICS },
    ({ folder: { kernel, security } }, handle) => {
      const pointer = Buffer.alloc(8)
      const read = security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        Buffer.from(`${text}\0`, "utf16le"),
        SDDL_REVISION_1,
        pointer,
        0n
      )
      if (read === 0) return "Windows did not read the access list's text"
      const descriptor = pointer.readBigUInt64LE(0)
      try {
        const dacl = Buffer.alloc(8)
        if (security.GetSecurityDescriptorDacl(descriptor, Buffer.alloc(4), dacl, Buffer.alloc(4)) === 0) {
          return "Windows gave no access list from the descriptor"
        }
        // The flags between "D:" and the list's first entry, where "P" marks it protected.
        const information = DACL_SECURITY_INFORMATION
          | (/^D:[A-Z]*P/.test(text) ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION)
        const error = security.SetSecurityInfo(
          handle,
          SE_FILE_OBJECT,
          information >>> 0,
          0n,
          0n,
          dacl.readBigUInt64LE(0),
          0n
        )
        return error === 0 ? undefined : `Windows gave error ${error} setting its access list`
      } finally {
        kernel.LocalFree(descriptor)
      }
    }
  )
})

/**
 * Makes an empty file named `name`, UTF-16 code units given as they are, in
 * the folder at `folder`, as a program that writes a name as Windows holds
 * it may: one with an unpaired surrogate among them, which no string of
 * Node's reaches Windows as.
 */
export const makeFileNamed = Effect.fn("WindowsCalls.makeFileNamed")(
  function*(folder: string, name: ReadonlyArray<number>) {
    yield* withHandle(
      folder,
      nameOf(`${folder}\\`, name),
      { access: GENERIC_WRITE, disposition: CREATE_NEW, flags: FILE_ATTRIBUTE_NORMAL },
      () => undefined
    )
  }
)

/** Removes the file named `name`, UTF-16 code units given as they are, from the folder at `folder`. */
export const removeFileNamed = Effect.fn("WindowsCalls.removeFileNamed")(
  function*(folder: string, name: ReadonlyArray<number>) {
    yield* withHandle(
      folder,
      nameOf(`${folder}\\`, name),
      { access: DELETE, disposition: OPEN_EXISTING, flags: FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT },
      () => undefined
    )
  }
)
