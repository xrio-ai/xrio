// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as FolderOwner from "../src/FolderOwner.ts"
import * as FfiProcess from "./FfiProcess.ts"
import * as OwnerProcess from "./OwnerProcess.ts"

/** LocalSystem's security identifier, as Windows writes it into a buffer: revision 1, one part, authority 5, 18. */
const systemSid = Buffer.from([1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0])

/** What a stand-in for the owner functions was asked to do. */
interface Calls {
  opened: Array<{ readonly path: string; readonly access: number; readonly flags: number }>
  closed: Array<bigint>
  freed: Array<bigint>
}

const handle = 0x44n
const descriptor = 0x7000n
const ownerPointer = 0x7010n

/**
 * Stand-ins for Windows' owner functions, which give `sid` as the owner of
 * every entry, with each of their steps replaceable.
 */
const standIns = (
  calls: Calls,
  sid: Uint8Array = systemSid,
  steps: {
    readonly open?: bigint
    readonly status?: number
    readonly lengthThrows?: boolean
    readonly owner?: bigint
  } = {}
): FolderOwner.OwnerFunctions => ({
  kernel: {
    CreateFileW: (path, access, _share, _security, _disposition, flags) => {
      calls.opened.push({ path: path.toString("utf16le"), access, flags })
      return steps.open ?? handle
    },
    CloseHandle: (closed) => {
      calls.closed.push(closed)
      return 1
    },
    LocalFree: (freed) => {
      calls.freed.push(freed)
      return 0n
    }
  },
  security: {
    GetSecurityInfo: (_handle, _type, _information, owner, _group, _dacl, _sacl, given) => {
      if (steps.status !== undefined) return steps.status
      owner.writeBigUInt64LE(steps.owner ?? ownerPointer, 0)
      given.writeBigUInt64LE(descriptor, 0)
      return 0
    },
    GetLengthSid: () => {
      if (steps.lengthThrows === true) throw new Error("access violation")
      return sid.byteLength
    },
    CopySid: (length, destination) => {
      destination.set(sid.subarray(0, length))
      return 1
    }
  }
})

const newCalls = (): Calls => ({ opened: [], closed: [], freed: [] })

describe("FolderOwner.ownerWith", () => {
  it.effect("reads an entry's own owner, opened for its security alone by its extended path, and closes and frees all it was given", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.strictEqual(yield* FolderOwner.ownerWith(standIns(calls), "C:\\Users\\a\\state"), "S-1-5-18")
      // READ_CONTROL alone; a folder opened as one, and a link or a junction not followed.
      // In its extended form, which Windows does not normalize, so that a name's last period or space is kept.
      assert.deepStrictEqual(calls.opened, [{
        path: "\\\\?\\C:\\Users\\a\\state\0",
        access: 0x20000,
        flags: 0x02200000
      }])
      assert.deepStrictEqual(calls.closed, [handle])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("fails, naming the entry, where it cannot be opened, as Windows' invalid handle says", () =>
    Effect.gen(function*() {
      for (const open of [0n, 0xffffffffffffffffn, -1n]) {
        const calls = newCalls()
        const failed = yield* Effect.flip(FolderOwner.ownerWith(standIns(calls, systemSid, { open }), "C:\\x"))
        assert.strictEqual(failed.path, "C:\\x")
        assert.strictEqual(failed.reason, "it could not be opened to read its owner")
        assert.deepStrictEqual(calls.closed, [])
      }
    }))

  it.effect("fails with Windows' error where the owner cannot be read, closing the entry", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(FolderOwner.ownerWith(standIns(calls, systemSid, { status: 5 }), "C:\\x"))
      assert.strictEqual(failed.reason, "Windows gave error 5 reading its owner")
      assert.deepStrictEqual(calls.closed, [handle])
      assert.deepStrictEqual(calls.freed, [])
    }))

  it.effect("fails where there is no owner, or none that is a security identifier, freeing what it was given", () =>
    Effect.gen(function*() {
      const none = newCalls()
      const ownerless = yield* Effect.flip(FolderOwner.ownerWith(standIns(none, systemSid, { owner: 0n }), "C:\\x"))
      assert.strictEqual(ownerless.reason, "it has no owner")
      assert.deepStrictEqual(none.freed, [descriptor])
      const garbled = newCalls()
      const unread = yield* Effect.flip(FolderOwner.ownerWith(standIns(garbled, Buffer.from([9, 1, 0, 0])), "C:\\x"))
      assert.strictEqual(unread.reason, "its owner is no security identifier")
      assert.deepStrictEqual(garbled.closed, [handle])
    }))

  it.effect("fails, rather than end the process, where a call throws, and still closes and frees", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        FolderOwner.ownerWith(standIns(calls, systemSid, { lengthThrows: true }), "C:\\x")
      )
      assert.include(failed.reason, "reading its owner failed: Error: access violation")
      assert.deepStrictEqual(calls.closed, [handle])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))
})

describe("FolderOwner.functionsOf", () => {
  it.effect("refuses a Node without node:ffi, naming the release needed and this one", () =>
    Effect.gen(function*() {
      for (const module of [undefined, {}, { dlopen: "not a function" }]) {
        const failed = yield* Effect.flip(FolderOwner.functionsOf("C:\\Users\\a\\state", module, "24.22.1"))
        assert.strictEqual(failed.path, "C:\\Users\\a\\state")
        assert.strictEqual(failed.reason, FolderOwner.withoutFfi("24.22.1"))
        assert.include(failed.reason, "on Windows, xrio needs Node 26.12.1 or later, and this is Node 24.22.1")
      }
    }))

  it.effect("fails, rather than end the process, where a library cannot be opened", () =>
    Effect.gen(function*() {
      const module = {
        dlopen: () => {
          throw new Error("no such library")
        }
      }
      const failed = yield* Effect.flip(FolderOwner.functionsOf("C:\\x", module, "26.13.1"))
      assert.include(failed.reason, "Windows' security functions could not be opened: Error: no such library")
    }))
})

describe.runIf(FfiProcess.hasFfi)("FolderOwner on a Node whose node:ffi is turned off", () => {
  it.effect(
    "refuses the owner's read with the release it needs, where the Engine judges an owner",
    () =>
      Effect.gen(function*() {
        const folder = mkdtempSync(join(tmpdir(), "folder-owner-"))
        try {
          const { printed } = yield* OwnerProcess.run("owner", folder, ["--no-experimental-ffi"])
          assert.deepStrictEqual(
            printed,
            Option.some({ _tag: "AccessListUnavailable", reason: FolderOwner.withoutFfi(process.versions.node) })
          )
        } finally {
          rmSync(folder, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  // Only Windows reads owners as a state directory opens.
  it.effect.runIf(process.platform === "win32")(
    "refuses the open of a state directory with the release it needs, as an Engine started outside xrio",
    () =>
      Effect.gen(function*() {
        const parent = mkdtempSync(join(tmpdir(), "folder-owner-"))
        try {
          const { printed } = yield* OwnerProcess.run("open", join(parent, "state"), ["--no-experimental-ffi"])
          assert.deepStrictEqual(
            printed,
            Option.some({ _tag: "StorageUnavailable", reason: FolderOwner.withoutFfi(process.versions.node) })
          )
          assert.deepStrictEqual(readdirSync(parent), [])
        } finally {
          rmSync(parent, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )
})

/** Runs Windows' own `icacls` with `args`. */
const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

describe.runIf(process.platform === "win32")("FolderOwner on Windows", () => {
  it.effect("reads the owner Windows set, and of a junction its own, not that of the folder it leads to", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "folder-owner-"))),
      (parent) =>
        Effect.gen(function*() {
          // A folder this process makes is this user's or, made with an administrator's full rights, the
          // administrators'; either is an owner a private folder may have.
          const own = yield* FolderOwner.ownerOf(parent)
          assert.isUndefined(AccessList.ownerProblemOf(own, yield* AccessList.user), own)
          const folder = join(parent, "folder")
          mkdirSync(folder)
          for (const owner of ["S-1-5-19", "S-1-5-18", "S-1-5-32-545"]) {
            icacls(folder, "/setowner", `*${owner}`)
            assert.strictEqual(yield* FolderOwner.ownerOf(folder), owner)
          }
          const junction = join(parent, "junction")
          symlinkSync(folder, junction, "junction")
          assert.strictEqual(yield* FolderOwner.ownerOf(junction), own)
          const missing = yield* Effect.flip(FolderOwner.ownerOf(join(parent, "missing")))
          assert.strictEqual(missing.reason, "it could not be opened to read its owner")
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ))
})
