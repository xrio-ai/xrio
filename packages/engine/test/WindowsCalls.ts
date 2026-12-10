// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { SecurityCallFailed } from "xrio-contract/windows"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"

// What the Engine's tests on Windows do to an entry as another program may, through the functions the Engine opens
// with node:ffi (`WindowsSecurity.functionsOf`), in the test's own process, starting no program: a first start of
// Windows PowerShell, which these tests once made such changes through, took about 3 s on a hosted runner doing
// nothing else, and a case that started one ran 34 s, past its 20 s limit, on a slow one.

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
const SE_DACL_AUTO_INHERITED = 0x0400
const SE_DACL_PROTECTED = 0x1000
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

/** What a call on an open entry gives: its value, or why it failed. */
type Outcome<A> = { readonly value: A } | { readonly failure: string }

/**
 * Opens the entry named `name` as `opening` says, runs `use` on its handle,
 * and closes it. Fails, naming `path`, where Windows opens nothing, or with
 * the failure `use` gives.
 */
const withHandle = Effect.fn("WindowsCalls.withHandle")(function*<A>(
  path: string,
  name: Buffer,
  opening: Opening,
  use: (functions: WindowsSecurity.Functions, handle: bigint) => Outcome<A>
) {
  const functions = yield* WindowsSecurity.functionsOf(path, NodeFfi.load(), process.versions.node)
  const outcome = yield* Effect.try({
    try: (): Outcome<A> => {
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
      if (handle === 0n || handle === INVALID_HANDLE_VALUE) return { failure: "Windows opened nothing there" }
      try {
        return use(functions, handle)
      } finally {
        kernel.CloseHandle(handle)
      }
    },
    catch: (cause) => new SecurityCallFailed({ path, reason: String(cause) })
  })
  return "value" in outcome ? outcome.value : yield* new SecurityCallFailed({ path, reason: outcome.failure })
})

/** Nothing, as a call that gives no value succeeds. */
const done: Outcome<undefined> = { value: undefined }

/**
 * Sets the access list of the folder or file at `path` to the one the
 * security descriptor's text `text` gives (SDDL), as .NET's
 * `SetAccessControl` sets it: a list the descriptor marks protected is set
 * as it is; any other as one that takes what its folder passes on, which
 * Windows adds again from the folder, as it does for a list a user sets.
 * Fails, changing nothing, where the text gives no list, or a null one,
 * which would let every account do anything with the entry.
 */
export const setList = Effect.fn("WindowsCalls.setList")(function*(path: string, text: string) {
  yield* withHandle(
    path,
    nameOf(path),
    { access: READ_CONTROL | WRITE_DAC, disposition: OPEN_EXISTING, flags: FILE_FLAG_BACKUP_SEMANTICS },
    ({ folder, read }, handle): Outcome<undefined> => {
      const pointer = Buffer.alloc(8)
      const converted = folder.security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        Buffer.from(`${text}\0`, "utf16le"),
        SDDL_REVISION_1,
        pointer,
        0n
      )
      if (converted === 0) return { failure: "Windows did not read the access list's text" }
      const descriptor = pointer.readBigUInt64LE(0)
      try {
        const present = Buffer.alloc(4)
        const dacl = Buffer.alloc(8)
        const control = Buffer.alloc(2)
        if (
          folder.security.GetSecurityDescriptorDacl(descriptor, present, dacl, Buffer.alloc(4)) === 0
          || read.security.GetSecurityDescriptorControl(descriptor, control, Buffer.alloc(4)) === 0
        ) {
          return { failure: "Windows did not read the descriptor it made from the text" }
        }
        if (present.readUInt32LE(0) === 0) return { failure: "the text gives no access list" }
        if (dacl.readBigUInt64LE(0) === 0n) return { failure: "the text gives a null access list" }
        const information = DACL_SECURITY_INFORMATION
          | ((control.readUInt16LE(0) & SE_DACL_PROTECTED) === 0
            ? UNPROTECTED_DACL_SECURITY_INFORMATION
            : PROTECTED_DACL_SECURITY_INFORMATION)
        const error = folder.security.SetSecurityInfo(
          handle,
          SE_FILE_OBJECT,
          information >>> 0,
          0n,
          0n,
          dacl.readBigUInt64LE(0),
          0n
        )
        return error === 0 ? done : { failure: `Windows gave error ${error} setting its access list` }
      } finally {
        folder.kernel.LocalFree(descriptor)
      }
    }
  )
})

/** The marks of an access list: protected from what its folder passes on, and passed on automatically. */
export interface ListMarks {
  readonly protected: boolean
  readonly autoInherited: boolean
}

/** The marks of the access list of the folder or file at `path`, as Windows keeps them with the list. */
export const marksOf = Effect.fn("WindowsCalls.marksOf")(function*(path: string) {
  return yield* withHandle(
    path,
    nameOf(path),
    { access: READ_CONTROL, disposition: OPEN_EXISTING, flags: FILE_FLAG_BACKUP_SEMANTICS },
    ({ read: { kernel, security } }, handle): Outcome<ListMarks> => {
      const descriptor = Buffer.alloc(8)
      const error = security.GetSecurityInfo(
        handle,
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        Buffer.alloc(8),
        0n,
        Buffer.alloc(8),
        0n,
        descriptor
      )
      if (error !== 0) return { failure: `Windows gave error ${error} reading its access list` }
      const pointer = descriptor.readBigUInt64LE(0)
      try {
        const control = Buffer.alloc(2)
        if (security.GetSecurityDescriptorControl(pointer, control, Buffer.alloc(4)) === 0) {
          return { failure: "Windows did not read its descriptor's flags" }
        }
        const flags = control.readUInt16LE(0)
        return {
          value: {
            protected: (flags & SE_DACL_PROTECTED) !== 0,
            autoInherited: (flags & SE_DACL_AUTO_INHERITED) !== 0
          }
        }
      } finally {
        kernel.LocalFree(pointer)
      }
    }
  )
})

/**
 * Makes the folder `folder` with the access list `list` from the call that
 * makes it, as `WindowsSecurity.makeFolder` does, but with the marking that
 * follows the making left out, so that its list is not marked as one Windows
 * passes on automatically: a folder as a failed marking leaves it, or as a
 * program that makes a folder with a list and sets nothing after does.
 */
export const makeUnmarkedFolder = Effect.fn("WindowsCalls.makeUnmarkedFolder")(
  function*(folder: string, list: string) {
    const functions = (yield* WindowsSecurity.functionsOf(folder, NodeFfi.load(), process.versions.node)).folder
    const unmarked: WindowsSecurity.FolderFunctions = {
      ...functions,
      security: { ...functions.security, SetSecurityInfo: () => 0 }
    }
    return yield* WindowsSecurity.makeFolderWith(unmarked, folder, list)
  }
)

/**
 * Runs `use` with an empty file named `name`, UTF-16 code units given as
 * they are, in the folder at `folder`, made as a program that writes a name
 * as Windows holds it may, and removed after by that same name, however
 * `use` ends: one with an unpaired surrogate among them, which Node's file
 * functions, which take a path as UTF-8, write as U+FFFD instead, and so
 * can neither make nor remove. `made` runs once the file is there and
 * before `use`, as a part of the making, which nothing interrupts: a test's
 * place to act between the two.
 */
export const withFileNamed = <A, E, R>(
  folder: string,
  name: ReadonlyArray<number>,
  use: Effect.Effect<A, E, R>,
  made: Effect.Effect<void> = Effect.void
) =>
  Effect.acquireUseRelease(
    Effect.andThen(
      withHandle(
        folder,
        nameOf(`${folder}\\`, name),
        { access: GENERIC_WRITE, disposition: CREATE_NEW, flags: FILE_ATTRIBUTE_NORMAL },
        () => done
      ),
      made
    ),
    () => use,
    () =>
      Effect.orDie(withHandle(
        folder,
        nameOf(`${folder}\\`, name),
        { access: DELETE, disposition: OPEN_EXISTING, flags: FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT },
        () => done
      ))
  )
