// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as SecurityCalls from "../src/SecurityCalls.ts"
import * as Storage from "../src/Storage.ts"
import { icacls } from "./Icacls.ts"

const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** `text`, a security identifier as Windows writes one, as the bytes it keeps it in. */
const sidBytes = (text: string) => {
  const [, , authority = "0", ...parts] = text.split("-")
  const bytes = Buffer.alloc(8 + 4 * parts.length)
  bytes.writeUInt8(1, 0)
  bytes.writeUInt8(parts.length, 1)
  bytes.writeUIntBE(Number(authority), 2, 6)
  parts.forEach((part, index) => bytes.writeUInt32LE(Number(part), 8 + 4 * index))
  return bytes
}

/** What a stand-in for the functions was asked to do. */
interface Calls {
  converted: Array<{ readonly text: string; readonly revision: number }>
  daclOf: Array<bigint>
  made: Array<{
    readonly name: string
    readonly access: number
    readonly objectAttributes: number
    readonly descriptor: bigint
    readonly share: number
    readonly disposition: number
    readonly options: number
  }>
  set: Array<{ readonly handle: bigint; readonly information: number; readonly dacl: bigint; readonly rest: bigint }>
  tokens: Array<{ readonly process: bigint; readonly access: number }>
  read: Array<{ readonly token: bigint; readonly informationClass: number }>
  closed: Array<bigint>
  freed: Array<bigint>
}

const newCalls = (): Calls => ({
  converted: [],
  daclOf: [],
  made: [],
  set: [],
  tokens: [],
  read: [],
  closed: [],
  freed: []
})

const descriptor = 0x7000n
/** Where a stand-in says the descriptor's access list is. */
const daclAt = 0x7100n
/** The handle a stand-in gives on a folder it makes. */
const folderHandle = 0x99n
const currentProcess = 0xffffffffffffffffn
const token = 0x88n

/**
 * Stand-ins for Windows' functions, each step replaceable: whether the
 * descriptor is made from its text and gives a list, the status of the
 * making, what setting the list again gives, whether the token is opened and
 * read, and where the record's pointer to its account leads. A buffer's
 * address is one it is given the first time it is asked for. The making
 * reads what its structure points to only inside the very buffer it is
 * given, which is all the call keeps alive, and fails the case otherwise.
 */
const standIns = (
  calls: Calls,
  steps: {
    readonly converted?: boolean
    readonly daclRead?: boolean
    readonly present?: boolean
    readonly made?: number
    readonly setStatus?: number
    readonly makeThrows?: boolean
    readonly opened?: boolean
    readonly read?: boolean
    readonly accountAt?: number
  } = {}
): SecurityCalls.SecurityFunctions => {
  const buffers = new Map<bigint, Buffer>()
  const addressOf = (buffer: Buffer) => {
    for (const [address, known] of buffers) if (known === buffer) return address
    const address = 0x10000n + BigInt(buffers.size) * 0x1000n
    buffers.set(address, buffer)
    return address
  }
  /** The part of `buffer`, given to a call, that `address` points to, `length` bytes; the case fails if it is outside. */
  const within = (buffer: Buffer, address: bigint, length: number) => {
    const offset = Number(address - addressOf(buffer))
    assert.isTrue(offset >= 0 && offset + length <= buffer.byteLength, `${address} is outside the buffer passed`)
    return buffer.subarray(offset, offset + length)
  }
  return {
    nt: {
      NtCreateFile: (
        handle,
        access,
        attributes,
        ioStatus,
        size,
        fileAttributes,
        share,
        disposition,
        options,
        ea,
        eaLength
      ) => {
        if (steps.makeThrows === true) throw new Error("access violation")
        assert.strictEqual(attributes.readUInt32LE(0), 48)
        assert.strictEqual(attributes.readBigUInt64LE(8), 0n)
        assert.strictEqual(attributes.readBigUInt64LE(40), 0n)
        assert.strictEqual(ioStatus.byteLength, 16)
        assert.deepStrictEqual([size, fileAttributes, ea, eaLength], [0n, 0x80, 0n, 0])
        const objectName = within(attributes, attributes.readBigUInt64LE(16), 16)
        const characters = within(attributes, objectName.readBigUInt64LE(8), objectName.readUInt16LE(0))
        assert.strictEqual(objectName.readUInt16LE(2), characters.byteLength)
        calls.made.push({
          name: characters.toString("utf16le"),
          access,
          objectAttributes: attributes.readUInt32LE(24),
          descriptor: attributes.readBigUInt64LE(32),
          share,
          disposition,
          options
        })
        const status = steps.made ?? 0
        if (status === 0) handle.writeBigUInt64LE(folderHandle, 0)
        return status
      }
    },
    kernel: {
      GetCurrentProcess: () => currentProcess,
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
      ConvertStringSecurityDescriptorToSecurityDescriptorW: (text, revision, out, size) => {
        calls.converted.push({ text: text.toString("utf16le"), revision })
        assert.strictEqual(size, 0n)
        if (steps.converted === false) return 0
        out.writeBigUInt64LE(descriptor, 0)
        return 1
      },
      GetSecurityDescriptorDacl: (given, present, dacl) => {
        calls.daclOf.push(given)
        if (steps.daclRead === false) return 0
        present.writeUInt32LE(steps.present === false ? 0 : 1, 0)
        dacl.writeBigUInt64LE(steps.present === false ? 0n : daclAt, 0)
        return 1
      },
      SetSecurityInfo: (handle, objectType, information, owner, group, dacl, sacl) => {
        assert.strictEqual(objectType, 1)
        calls.set.push({ handle, information, dacl, rest: owner | group | sacl })
        return steps.setStatus ?? 0
      },
      OpenProcessToken: (process, access, out) => {
        calls.tokens.push({ process, access })
        if (steps.opened === false) return 0
        out.writeBigUInt64LE(token, 0)
        return 1
      },
      GetTokenInformation: (given, informationClass, information, size, returned) => {
        calls.read.push({ token: given, informationClass })
        if (steps.read === false) return 0
        const account = sidBytes(user)
        assert.isAtMost(16 + account.byteLength, size)
        information.writeBigUInt64LE(addressOf(information) + BigInt(steps.accountAt ?? 16), 0)
        account.copy(information, 16)
        returned.writeUInt32LE(16 + account.byteLength, 0)
        return 1
      }
    },
    getRawPointer: addressOf
  }
}

const list = AccessList.privateList(user)

describe("SecurityCalls.makeFolderWith", () => {
  it.effect("makes the folder by its extended path, with the descriptor Windows made from the list, and marks it through the handle the making gave", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.isTrue(yield* SecurityCalls.makeFolderWith(standIns(calls), "C:\\state\\it's $HOME `x", list))
      assert.deepStrictEqual(calls.converted, [{ text: `${list}\0`, revision: 1 }])
      // Made and never opened (FILE_CREATE), a folder (FILE_DIRECTORY_FILE), named as Windows' object manager names
      // the extended path, case aside as a path is read, with the descriptor; the handle may list the folder, read
      // and set its list, and wait on itself, and nothing more.
      assert.deepStrictEqual(calls.made, [{
        name: "\\??\\C:\\state\\it's $HOME `x",
        access: 0x00160001,
        objectAttributes: 0x40,
        descriptor,
        share: 7,
        disposition: 2,
        options: 0x21
      }])
      // The descriptor's own list set again through that handle, protected, and nothing else of it.
      assert.deepStrictEqual(calls.daclOf, [descriptor])
      assert.deepStrictEqual(calls.set, [{ handle: folderHandle, information: 0x80000004, dacl: daclAt, rest: 0n }])
      assert.deepStrictEqual(calls.closed, [folderHandle])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("names a server's share as Windows' object manager does", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.isTrue(yield* SecurityCalls.makeFolderWith(standIns(calls), "\\\\server\\share\\state", list))
      assert.strictEqual(calls.made[0]?.name, "\\??\\UNC\\server\\share\\state")
    }))

  it.effect("gives false, and sets nothing, where Windows says an entry of the name is there already", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.isFalse(
        yield* SecurityCalls.makeFolderWith(standIns(calls, { made: 0xc0000035 }), "C:\\state", list)
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("fails with Windows' status where the folder was not made for another reason", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(calls, { made: 0xc000003a }), "C:\\a\\b", list)
      )
      assert.deepStrictEqual(
        failed,
        new SecurityCalls.SecurityCallFailed({ path: "C:\\a\\b", reason: "Windows did not make it: status 0xc000003a" })
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
    }))

  it.effect("fails with Windows' error where the made folder's list cannot be marked, and closes and frees all", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(calls, { setStatus: 5 }), "C:\\state", list)
      )
      assert.deepStrictEqual(
        failed,
        new SecurityCalls.SecurityCallFailed({
          path: "C:\\state",
          reason: "it was made, but Windows gave error 5 marking its access list as passed on"
        })
      )
      assert.deepStrictEqual(calls.closed, [folderHandle])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("makes nothing where Windows does not read the list or gives none, and frees the descriptor where the making throws", () =>
    Effect.gen(function*() {
      const unread = newCalls()
      const refused = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(unread, { converted: false }), "C:\\state", "D:(nonsense")
      )
      assert.strictEqual(refused.reason, "Windows did not read its access list")
      assert.deepStrictEqual(unread.made, [])
      assert.deepStrictEqual(unread.freed, [])
      // A list Windows does not give from the descriptor, or a descriptor with none, which would open the folder to
      // every account.
      for (const steps of [{ daclRead: false }, { present: false }]) {
        const noList = newCalls()
        const listUnread = yield* Effect.flip(
          SecurityCalls.makeFolderWith(standIns(noList, steps), "C:\\state", list)
        )
        assert.strictEqual(listUnread.reason, "Windows gave no access list from its descriptor")
        assert.deepStrictEqual(noList.made, [])
        assert.deepStrictEqual(noList.freed, [descriptor])
      }
      const thrown = newCalls()
      const failed = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(thrown, { makeThrows: true }), "C:\\x", list)
      )
      assert.include(failed.reason, "making it failed: Error: access violation")
      assert.deepStrictEqual(thrown.freed, [descriptor])
    }))

  it.effect("refuses a path that has no extended form, making nothing", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const refused = yield* Effect.flip(SecurityCalls.makeFolderWith(standIns(calls), "", list))
      assert.strictEqual(refused.reason, "it is not a path Windows can make a folder at")
      assert.deepStrictEqual(calls.converted, [])
      assert.deepStrictEqual(calls.made, [])
    }))
})

describe("SecurityCalls.userWith", () => {
  it.effect("reads the account of this process's token, and closes the token", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.strictEqual(yield* SecurityCalls.userWith(standIns(calls)), user)
      // TOKEN_QUERY, of this process's own handle; TOKEN_USER, of the token opened.
      assert.deepStrictEqual(calls.tokens, [{ process: currentProcess, access: 0x8 }])
      assert.deepStrictEqual(calls.read, [{ token, informationClass: 1 }])
      assert.deepStrictEqual(calls.closed, [token])
    }))

  it.effect("fails where the token cannot be opened or read, or its record leads outside itself, and closes what it opened", () =>
    Effect.gen(function*() {
      const reason = "the account it runs as could not be read from its token"
      const unopened = newCalls()
      assert.strictEqual(
        (yield* Effect.flip(SecurityCalls.userWith(standIns(unopened, { opened: false })))).reason,
        reason
      )
      assert.deepStrictEqual(unopened.closed, [])
      for (const steps of [{ read: false }, { accountAt: 4_096 }, { accountAt: 0 }]) {
        const calls = newCalls()
        assert.strictEqual((yield* Effect.flip(SecurityCalls.userWith(standIns(calls, steps)))).reason, reason)
        assert.deepStrictEqual(calls.closed, [token])
      }
    }))
})

describe("SecurityCalls.functionsOf", () => {
  it.effect("refuses a Node without node:ffi, naming the release needed", () =>
    Effect.gen(function*() {
      const refused = yield* Effect.flip(SecurityCalls.functionsOf("C:\\state", undefined, "24.22.1"))
      assert.include(refused.reason, "on Windows, xrio needs Node 26.12.1 or later, and this is Node 24.22.1")
    }))
})

/** The ways `node:child_process` starts a program, each of which a case below holds unused. */
const starts = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const

/**
 * Runs `effect` with each of `node:child_process`'s ways of starting a
 * program replaced by one that records the program and fails, so that a
 * module that imports it, as an ES module does, finds the stand-in; and
 * gives what was started, the module put back as it was after.
 */
const recordingStarts = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const module: Record<string, unknown> = createRequire(import.meta.url)("node:child_process")
      const real = new Map(starts.map((name) => [name, module[name]]))
      const started: Array<string> = []
      for (const name of starts) {
        module[name] = (program: string) => {
          started.push(`${name} ${program}`)
          throw new Error(`a case holds that no program is started, and ${program} was`)
        }
      }
      syncBuiltinESMExports()
      return { module, real, started }
    }),
    ({ started }) => Effect.map(Effect.exit(effect), (exit) => ({ exit, started })),
    ({ module, real }) =>
      Effect.sync(() => {
        for (const [name, start] of real) module[name] = start
        syncBuiltinESMExports()
      })
  )

describe.runIf(process.platform === "win32")("SecurityCalls on Windows", () => {
  it.effect("reads this user and makes a state directory private, starting no program", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "security-calls-"))),
      (parent) =>
        Effect.gen(function*() {
          // Two missing parts, each made private, and the first read of this user in the process before them.
          const directory = join(parent, "state", "inner")
          const { exit, started } = yield* recordingStarts(
            Effect.zip(AccessList.user, Storage.openStateDirectory(directory, { refuseShared: true }))
          )
          assert.deepStrictEqual(started, [])
          assert.strictEqual(exit._tag, "Success", String(exit))
          const identifier = exit._tag === "Success" ? exit.value[0] : ""
          // The same account as Windows' own `whoami` gives, asked once nothing is recorded.
          const listed = execFileSync(
            win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe"),
            [
              "/user",
              "/fo",
              "csv",
              "/nh"
            ],
            { encoding: "utf8", windowsHide: true }
          )
          assert.include(listed, `"${identifier}"`)
          yield* AccessList.requirePrivate(directory)
          writeFileSync(join(directory, "file"), "x")
          yield* AccessList.requirePrivate(directory)
          // A change of the folder's list, as a user's icacls makes, keeps the file taking its entries from the
          // folder: the list is marked as one Windows passes on.
          icacls(directory, "/grant:r", "*S-1-3-4:(OI)(CI)(RC)")
          yield* AccessList.requirePrivate(directory)
          assert.deepStrictEqual(readdirSync(parent), ["state"])
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ).pipe(Effect.provide(NodeServices.layer)))

  it.effect("marks the folder it made, not an entry put in its place between the making and the marking", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "security-calls-"))),
      (parent) =>
        Effect.gen(function*() {
          const folder = join(parent, "state")
          const aside = join(parent, "aside")
          const functions = yield* SecurityCalls.functionsOf(folder, NodeFfi.load(), process.versions.node)
          // Windows' own functions, with the folder made moved aside, and a folder of an ordinary list put at its
          // name, right after the making and before the marking.
          const wrapped: SecurityCalls.SecurityFunctions = {
            ...functions,
            nt: {
              NtCreateFile: (...args) => {
                const status = functions.nt.NtCreateFile(...args)
                renameSync(folder, aside)
                mkdirSync(folder)
                return status
              }
            }
          }
          assert.isTrue(
            yield* SecurityCalls.makeFolderWith(wrapped, folder, AccessList.privateList(yield* AccessList.user))
          )
          // What was put at the name keeps the list it took from its parent, untouched; the folder made is private.
          const kept = yield* AccessList.read(folder)
          assert.isFalse(kept.protected)
          assert.isTrue((kept.entries ?? []).every((entry) => entry.inherited))
          yield* AccessList.requirePrivate(aside)
          // And marked through its handle: a file made in it keeps taking its entries from it after its list is
          // changed by icacls, which a folder without the mark would turn into entries of the file's own.
          writeFileSync(join(aside, "file"), "x")
          icacls(aside, "/grant:r", "*S-1-3-4:(OI)(CI)(RC)")
          yield* AccessList.requirePrivate(aside)
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ).pipe(Effect.provide(NodeServices.layer)))
})
