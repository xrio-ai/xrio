// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Result } from "effect"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { createServer } from "node:net"
import { release, tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import { entriesAt, placeOf, reasonOf, recordedRelease, spellingsAt } from "xrio-contract/test/Spellings"
import { addressBook, user } from "xrio-contract/test/StandIns"
import { type EntryFunctions, entryWith, SecurityCallFailed } from "xrio-contract/windows"
import * as AccessList from "../src/AccessList.ts"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { icacls } from "./Icacls.ts"
import * as OwnerProcess from "./OwnerProcess.ts"

/** Where a stand-in says Windows made a security descriptor. */
const descriptor = 0x7000n

/**
 * The full path Windows reads `path` as, asked of its own `GetFullPathNameW`
 * through `functions`: a copy of the contract's read of it, kept apart from
 * the code it checks, with a fixed room of 1,024 characters and no second
 * try, which every spelling the tests give fits.
 */
const fullPathOf = (functions: EntryFunctions, path: string) => {
  const buffer = Buffer.alloc(2 * 1024)
  const length = functions.kernel.GetFullPathNameW(Buffer.from(`${path}\0`, "utf16le"), 1024, buffer, 0n)
  return length === 0 || length >= 1024 ? undefined : buffer.subarray(0, 2 * length).toString("utf16le")
}

/**
 * A named pipe of the test's own at `\\.\pipe\<name>`, served by Node's `net`
 * in this process for the scope, with how many connections it has taken; its
 * failure to listen fails it at once.
 */
const servedPipe = (name: string) =>
  Effect.gen(function*() {
    let connections = 0
    const server = createServer((socket) => {
      connections++
      socket.on("error", () => undefined)
      socket.end()
    })
    yield* Effect.acquireRelease(
      Effect.callback<void, Error>((resume) => {
        server.once("error", (error) => resume(Effect.fail(error)))
        server.listen(`\\\\.\\pipe\\${name}`, () => resume(Effect.void))
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void))
        })
    )
    return { connections: () => connections }
  })

describe("WindowsSecurity.functionsOf", () => {
  it.effect("refuses a Node without node:ffi, or without what the calls use of it, naming the release needed and this one", () =>
    Effect.gen(function*() {
      for (const module of [undefined, {}, { dlopen: "not a function" }, { dlopen: () => ({}) }]) {
        const failed = yield* Effect.flip(WindowsSecurity.functionsOf("C:\\Users\\a\\state", module, "24.22.1"))
        assert.strictEqual(failed.path, "C:\\Users\\a\\state")
        assert.strictEqual(failed.reason, NodeFfi.windowsNeeds("24.22.1"))
        assert.include(failed.reason, "on Windows, xrio needs Node 26.12.1 or later, and this is Node 24.22.1")
      }
    }))
})

describe.runIf(FfiProcess.hasFfi)("WindowsSecurity on a Node whose node:ffi is turned off", () => {
  it.effect(
    "refuses the read of an entry with the release it needs, where the Engine reads one",
    () =>
      Effect.gen(function*() {
        const folder = mkdtempSync(join(tmpdir(), "entry-security-"))
        try {
          const { printed } = yield* OwnerProcess.run("read", folder, ["--no-experimental-ffi"])
          assert.deepStrictEqual(
            printed,
            Option.some({ _tag: "AccessListUnavailable", reason: NodeFfi.windowsNeeds(process.versions.node) })
          )
        } finally {
          rmSync(folder, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  // Only Windows reads entries as a state directory opens.
  it.effect.runIf(process.platform === "win32")(
    "refuses the open of a state directory with the release it needs, as an Engine started outside xrio",
    () =>
      Effect.gen(function*() {
        const parent = mkdtempSync(join(tmpdir(), "entry-security-"))
        try {
          const { printed } = yield* OwnerProcess.run("open", join(parent, "state"), ["--no-experimental-ffi"])
          assert.deepStrictEqual(
            printed,
            Option.some({ _tag: "StorageUnavailable", reason: NodeFfi.windowsNeeds(process.versions.node) })
          )
          assert.deepStrictEqual(readdirSync(parent), [])
        } finally {
          rmSync(parent, { recursive: true, force: true })
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )
})

/** Runs `script` in Windows PowerShell, given as its own text. */
const powershell = (script: string) =>
  execFileSync(
    win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, encoding: "utf8" }
  )

describe.runIf(process.platform === "win32")("WindowsSecurity on Windows", () => {
  it.effect("reads each name as Windows holds it, a conditional entry by its type alone, and a hard link's names", () =>
    Effect.gen(function*() {
      const parent = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(parent, { recursive: true, force: true })))
      const folder = join(parent, "state")
      yield* AccessList.makePrivateFolder(folder)
      const identifier = yield* AccessList.user
      const own = yield* WindowsSecurity.entryOf(folder)
      assert.strictEqual(own?.kind, "Folder")
      assert.isTrue(own?.list.protected)
      // In the order Windows keeps them, which may differ from the order the list was written in.
      assert.sameDeepMembers(
        own?.list.entries?.map((entry) => [entry.type, entry.flags, entry.account]) ?? [],
        [[0, 3, identifier], [0, 3, "S-1-5-18"], [0, 3, "S-1-3-4"]]
      )
      // Names outside the console's code page and outside the Basic Multilingual Plane, each read by its own path.
      const ownList = yield* AccessList.read(folder)
      for (const name of ["caf\u00e9", "\u0437\u0430\u043c\u0435\u0442\u043a\u0438", "face\u{1F600}x"]) {
        writeFileSync(join(folder, name), "x")
        const found = yield* AccessList.readEntry(join(folder, name))
        assert.strictEqual(found?.kind, "File", name)
        assert.isUndefined(
          AccessList.entryProblem(
            found?.list ?? { entries: [], protected: true },
            AccessList.passedOn(ownList.entries ?? [], "File"),
            identifier
          ),
          name
        )
      }
      mkdirSync(join(folder, "sub"))
      assert.strictEqual((yield* WindowsSecurity.entryOf(join(folder, "sub")))?.kind, "Folder")
      // A conditional grant, set from a descriptor's text through .NET, read as an entry of its own type, with no
      // account read.
      const conditional = join(folder, "conditional")
      writeFileSync(conditional, "x")
      powershell(
        [
          "$ErrorActionPreference = 'Stop'",
          `$path = '${conditional}'`,
          "$security = [System.IO.File]::GetAccessControl($path)",
          `$security.SetSecurityDescriptorSddlForm('D:AI(A;ID;FA;;;${identifier})(A;ID;RC;;;OW)(XA;;FR;;;SY;(@User.Project == "\u00fcn\u00ef"))')`,
          "[System.IO.File]::SetAccessControl($path, $security)"
        ].join("\n")
      )
      // The conditional entry, of its own type with no account read; the others, plain grants, as Windows gives them
      // from the folder again when a list is set.
      const read = yield* WindowsSecurity.entryOf(conditional)
      const entries = read?.list.entries ?? []
      assert.deepStrictEqual(
        entries.filter((entry) => entry.type !== 0).map((entry) => [entry.type, entry.account]),
        [[9, undefined]]
      )
      assert.isTrue(entries.filter((entry) => entry.type === 0).every((entry) => entry.account?.startsWith("S-1-")))
      assert.include(entries.map((entry) => entry.account), identifier)
      // A file of two names, counted by the handle.
      const outside = join(parent, "outside")
      writeFileSync(outside, "x")
      linkSync(outside, join(folder, "linked"))
      assert.strictEqual((yield* WindowsSecurity.entryOf(join(folder, "linked")))?.links, 2)
      // Nothing there.
      assert.isUndefined(yield* WindowsSecurity.entryOf(join(folder, "missing")))
      // A file whose list this user and its owner are denied reading.
      const hidden = join(folder, "hidden")
      writeFileSync(hidden, "x")
      icacls(hidden, "/deny", `*${identifier}:(RC)`, "*S-1-3-4:(RC)")
      // Opened with backup semantics where this account's backup privilege is enabled, as a hosted runner's is, and
      // not opened at all where it is not.
      const refused = yield* Effect.flip(WindowsSecurity.entryOf(hidden))
      assert.isTrue(
        refused.reason === "this user may not read its access list"
          || refused.reason.startsWith("it is there, but it could not be opened to read its owner and access list"),
        refused.reason
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a file's name given with a separator after it, which Windows reads as a folder's, opening nothing", () =>
    Effect.gen(function*() {
      const folder = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
      const file = join(folder, "engine.key")
      writeFileSync(file, "a key")
      const functions = (yield* WindowsSecurity.functionsOf(file, NodeFfi.load(), process.versions.node)).read
      // Windows' own functions, each open counted.
      let opens = 0
      const counted: EntryFunctions = {
        ...functions,
        kernel: {
          ...functions.kernel,
          CreateFileW: (...args) => {
            opens++
            return functions.kernel.CreateFileW(...args)
          }
        }
      }
      for (const given of [`${file}\\`, `${file}/`]) {
        const refused = yield* Effect.flip(entryWith(counted, given, 64))
        assert.strictEqual(refused.path, given)
        assert.include(refused.reason, "ends in a separator, which asks for a folder")
      }
      assert.strictEqual(opens, 0)
      // The file by its own name is read.
      assert.strictEqual((yield* entryWith(counted, file, 64))?.contents?.toString("utf8"), "a key")
    }).pipe(Effect.scoped))

  it.effect(
    "reads each spelling as this Windows reads it, through Windows' own functions, connecting to no pipe",
    () =>
      Effect.gen(function*() {
        const parent = mkdtempSync(join(tmpdir(), "entry-security-"))
        const pipe = `xrio-spellings-${process.pid}-${Date.now()}`
        const place = placeOf(join(parent, "norm"), pipe)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(win32.toNamespacedPath(parent), { recursive: true, force: true }))
        )
        // Made by the extended form, which keeps every name as written.
        const entries = entriesAt(place)
        for (const folder of entries.folders) mkdirSync(win32.toNamespacedPath(folder))
        for (const [file, text] of entries.files) writeFileSync(win32.toNamespacedPath(file), text)
        const served = yield* servedPipe(pipe)
        const functions = (yield* WindowsSecurity.functionsOf(place.base, NodeFfi.load(), process.versions.node)).read
        // Windows' own functions, each name opened recorded.
        const opened: Array<string> = []
        const recording: EntryFunctions = {
          ...functions,
          kernel: {
            ...functions.kernel,
            CreateFileW: (...args) => {
              opened.push(args[0].toString("utf16le").replace(/\0$/u, ""))
              return functions.kernel.CreateFileW(...args)
            }
          }
        }
        const spellings = spellingsAt(place)
        assert.strictEqual(spellings.length, 80)
        // A device's name is read as each release reads it, so its rows hold only on the release they were recorded on.
        const recordedHere = release() === recordedRelease
        // The drive's administrative share, which a Windows may have turned off; required on the hosted runners.
        const shareServed = process.env["GITHUB_ACTIONS"] === "true" || existsSync(`${place.share}\\`)
        for (const spelling of spellings) {
          const { given } = spelling
          if (spelling.byRelease === true && !recordedHere) continue
          if (spelling.throughShare === true && !shareServed) continue
          // This Windows answers as the runner the answers were recorded on did.
          if (spelling.asked !== false) assert.strictEqual(fullPathOf(functions, given), spelling.answer, given)
          opened.length = 0
          const read = yield* Effect.result(entryWith(recording, given, 64))
          if ("refused" in spelling) {
            assert.isTrue(Result.isFailure(read), given)
            if (Result.isFailure(read)) assert.strictEqual(read.failure.reason, reasonOf(spelling), given)
            assert.deepStrictEqual(opened, [], given)
            continue
          }
          assert.strictEqual(opened[0], spelling.opened, given)
          if (spelling.reads === "Unread") {
            // Nothing is read, and the read refuses, since whether anything is there cannot be read.
            assert.isTrue(Result.isFailure(read), given)
            if (Result.isFailure(read)) assert.include(read.failure.reason, "whether it is there c", given)
            continue
          }
          assert.isTrue(Result.isSuccess(read), `${given}: ${Result.isFailure(read) ? read.failure.reason : ""}`)
          const found = Result.isSuccess(read) ? read.success : undefined
          if (spelling.reads === "Nothing") assert.isUndefined(found, given)
          else if (spelling.reads === "Folder") assert.strictEqual(found?.kind, "Folder", given)
          else assert.strictEqual(found?.contents?.toString("utf8"), spelling.reads.file, given)
        }
        // Time for the pipe's server to take a connection any read made.
        yield* Effect.promise(() => setTimeout(1_000))
        assert.strictEqual(served.connections(), 0)
      }).pipe(Effect.scoped),
    120_000
  )

  it.effect(
    "refuses a share of pipes or mailslots spelled with a dotless i, as Windows may compare it, connecting to no pipe",
    () =>
      Effect.gen(function*() {
        const pipe = `xrio-dotless-${process.pid}-${Date.now()}`
        const served = yield* servedPipe(pipe)
        const functions = (yield* WindowsSecurity.functionsOf(tmpdir(), NodeFfi.load(), process.versions.node)).read
        for (const share of ["p\u0131pe", "P\u0131PE", "\u0131pc$", "ma\u0131lslot"]) {
          const given = `\\\\localhost\\${share}\\${pipe}`
          const refused = yield* Effect.flip(entryWith(functions, given, 64))
          assert.include(refused.reason, `is in the share ${JSON.stringify(share)}`, given)
        }
        yield* Effect.promise(() => setTimeout(1_000))
        assert.strictEqual(served.connections(), 0)
      }).pipe(Effect.scoped),
    60_000
  )

  it.effect("reads as a link, with no bytes, a name made a link to the very same file just before its one open", () =>
    Effect.gen(function*() {
      const folder = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
      const file = join(folder, "current.json")
      const aside = join(folder, "aside.json")
      writeFileSync(file, "{}")
      const functions = (yield* WindowsSecurity.functionsOf(file, NodeFfi.load(), process.versions.node)).read
      // Windows' own functions, with the name made a link to the very same file, moved aside, just before the open.
      let changed = false
      const wrapped: EntryFunctions = {
        ...functions,
        kernel: {
          ...functions.kernel,
          CreateFileW: (...args) => {
            if (!changed) {
              changed = true
              renameSync(file, aside)
              symlinkSync(aside, file, "file")
            }
            return functions.kernel.CreateFileW(...args)
          }
        }
      }
      const found = yield* entryWith(wrapped, file, 64)
      assert.isTrue(changed)
      assert.isTrue(found?.reparsePoint)
      assert.isUndefined(found?.contents)
    }).pipe(Effect.scoped))

  it.effect("reads the owner Windows set, and of a junction its own, not that of the folder it leads to", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "entry-security-"))),
      (parent) =>
        Effect.gen(function*() {
          // A folder this process makes is this user's or, made with an administrator's full rights, the
          // administrators'; either is an owner a private folder may have.
          const own = (yield* WindowsSecurity.entryOf(parent))?.owner ?? ""
          assert.isUndefined(AccessList.ownerProblemOf(own, yield* AccessList.user), own)
          const folder = join(parent, "folder")
          mkdirSync(folder)
          for (const owner of ["S-1-5-19", "S-1-5-18", "S-1-5-32-545"]) {
            icacls(folder, "/setowner", `*${owner}`)
            assert.strictEqual((yield* WindowsSecurity.entryOf(folder))?.owner, owner)
          }
          const junction = join(parent, "junction")
          symlinkSync(folder, junction, "junction")
          const read = yield* WindowsSecurity.entryOf(junction)
          assert.strictEqual(read?.owner, own)
          assert.isTrue(read?.reparsePoint)
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ))
})

/** What a stand-in for the functions that make a folder was asked to do. */
interface FolderCalls {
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
  closed: Array<bigint>
  freed: Array<bigint>
}

const newFolderCalls = (): FolderCalls => ({
  converted: [],
  daclOf: [],
  made: [],
  set: [],
  closed: [],
  freed: []
})

/** Where a stand-in says the descriptor's access list is. */
const daclAt = 0x7100n
/** The handle a stand-in gives on a folder it makes. */
const folderHandle = 0x99n

/**
 * Stand-ins for Windows' functions that make a folder, each step
 * replaceable: whether the descriptor is made from its text and gives a
 * list, the status of the making, and what setting the list again gives.
 * The making reads what its structure points to only inside the very buffer
 * it is given, which is all the call keeps alive, and fails the case
 * otherwise.
 */
const folderStandIns = (
  calls: FolderCalls,
  steps: {
    readonly converted?: boolean
    readonly daclRead?: boolean
    readonly present?: boolean
    readonly made?: number
    readonly setStatus?: number
    readonly makeThrows?: boolean
  } = {}
): WindowsSecurity.FolderFunctions => {
  const addressOf = addressBook()
  /** The part of `buffer`, given to a call, that `address` points to, `length` bytes; the case fails if it is outside. */
  const within = (buffer: Buffer, address: bigint, length: number) => {
    const offset = Number(address - addressOf(buffer))
    assert.isTrue(offset >= 0 && offset + length <= buffer.byteLength, `${address} is outside the buffer passed`)
    return buffer.subarray(offset, offset + length)
  }
  return {
    nt: {
      NtCreateFile: (
        handleOut,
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
        if (status === 0) handleOut.writeBigUInt64LE(folderHandle, 0)
        return status
      }
    },
    kernel: {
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
      SetSecurityInfo: (marked, objectType, information, owner, group, dacl, sacl) => {
        assert.strictEqual(objectType, 1)
        calls.set.push({ handle: marked, information, dacl, rest: owner | group | sacl })
        return steps.setStatus ?? 0
      }
    },
    getRawPointer: addressOf
  }
}

const list = AccessList.privateList(user)

describe("WindowsSecurity.makeFolderWith", () => {
  it.effect("makes the folder by its extended path, with the descriptor Windows made from the list, and marks it through the handle the making gave", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      assert.isTrue(yield* WindowsSecurity.makeFolderWith(folderStandIns(calls), "C:\\state\\it's $HOME `x", list))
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
      const calls = newFolderCalls()
      assert.isTrue(yield* WindowsSecurity.makeFolderWith(folderStandIns(calls), "\\\\server\\share\\state", list))
      assert.strictEqual(calls.made[0]?.name, "\\??\\UNC\\server\\share\\state")
    }))

  it.effect("gives false, and sets nothing, where Windows says an entry of the name is there already", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      assert.isFalse(
        yield* WindowsSecurity.makeFolderWith(folderStandIns(calls, { made: 0xc0000035 }), "C:\\state", list)
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("fails with Windows' status where the folder was not made for another reason", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const failed = yield* Effect.flip(
        WindowsSecurity.makeFolderWith(folderStandIns(calls, { made: 0xc000003a }), "C:\\a\\b", list)
      )
      assert.deepStrictEqual(
        failed,
        new SecurityCallFailed({ path: "C:\\a\\b", reason: "Windows did not make it: status 0xc000003a" })
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
    }))

  it.effect("fails with Windows' error where the made folder's list cannot be marked, and closes and frees all", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const failed = yield* Effect.flip(
        WindowsSecurity.makeFolderWith(folderStandIns(calls, { setStatus: 5 }), "C:\\state", list)
      )
      assert.deepStrictEqual(
        failed,
        new SecurityCallFailed({
          path: "C:\\state",
          reason: "it was made, but Windows gave error 5 marking its access list as passed on"
        })
      )
      assert.deepStrictEqual(calls.closed, [folderHandle])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("makes nothing where Windows does not read the list or gives none, and frees the descriptor where the making throws", () =>
    Effect.gen(function*() {
      const unread = newFolderCalls()
      const refused = yield* Effect.flip(
        WindowsSecurity.makeFolderWith(folderStandIns(unread, { converted: false }), "C:\\state", "D:(nonsense")
      )
      assert.strictEqual(refused.reason, "Windows did not read its access list")
      assert.deepStrictEqual(unread.made, [])
      assert.deepStrictEqual(unread.freed, [])
      // A list Windows does not give from the descriptor, or a descriptor with none, which would open the folder to
      // every account.
      for (const steps of [{ daclRead: false }, { present: false }]) {
        const noList = newFolderCalls()
        const listUnread = yield* Effect.flip(
          WindowsSecurity.makeFolderWith(folderStandIns(noList, steps), "C:\\state", list)
        )
        assert.strictEqual(listUnread.reason, "Windows gave no access list from its descriptor")
        assert.deepStrictEqual(noList.made, [])
        assert.deepStrictEqual(noList.freed, [descriptor])
      }
      const thrown = newFolderCalls()
      const failed = yield* Effect.flip(
        WindowsSecurity.makeFolderWith(folderStandIns(thrown, { makeThrows: true }), "C:\\x", list)
      )
      assert.include(failed.reason, "making it failed: Error: access violation")
      assert.deepStrictEqual(thrown.freed, [descriptor])
    }))

  it.effect("refuses a path that has no extended form, making nothing", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const refused = yield* Effect.flip(WindowsSecurity.makeFolderWith(folderStandIns(calls), "", list))
      assert.strictEqual(refused.reason, "it is not a path Windows can make a folder at")
      assert.deepStrictEqual(calls.converted, [])
      assert.deepStrictEqual(calls.made, [])
    }))
})

describe.runIf(process.platform === "win32")("WindowsSecurity on Windows, making a folder", () => {
  it.effect("marks the folder it made, not an entry put in its place between the making and the marking", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "entry-security-"))),
      (parent) =>
        Effect.gen(function*() {
          const folder = join(parent, "state")
          const aside = join(parent, "aside")
          const functions = (yield* WindowsSecurity.functionsOf(folder, NodeFfi.load(), process.versions.node)).folder
          // Windows' own functions, with the folder made moved aside, and a folder of an ordinary list put at its
          // name, right after the making and before the marking.
          const wrapped: WindowsSecurity.FolderFunctions = {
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
            yield* WindowsSecurity.makeFolderWith(wrapped, folder, AccessList.privateList(yield* AccessList.user))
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
