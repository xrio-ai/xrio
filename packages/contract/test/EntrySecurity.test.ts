// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Result, Schema } from "effect"
import * as EntrySecurity from "../src/EntrySecurity.ts"
import { reasonOf, recorded, spellingsAt } from "./Spellings.ts"
import { addressBook, sidBytes, user } from "./StandIns.ts"

/** One entry of a list as written into bytes: its type, flags and mask, and what follows them. */
interface Written {
  readonly type: number
  readonly flags: number
  readonly rights: number
  readonly after: Buffer
}

/** `entry` as the bytes of Windows' `ACE`: its header, its mask and what follows. */
const aceBytes = (entry: Written) => {
  const bytes = Buffer.alloc(8 + entry.after.byteLength)
  bytes.writeUInt8(entry.type, 0)
  bytes.writeUInt8(entry.flags, 1)
  bytes.writeUInt16LE(bytes.byteLength, 2)
  bytes.writeUInt32LE(entry.rights, 4)
  entry.after.copy(bytes, 8)
  return bytes
}

/** `entries` as the bytes of Windows' `ACL` of `revision`. */
const aclBytes = (entries: ReadonlyArray<Written>, revision = 2) => {
  const body = Buffer.concat(entries.map(aceBytes))
  const header = Buffer.alloc(8)
  header.writeUInt8(revision, 0)
  header.writeUInt16LE(8 + body.byteLength, 2)
  header.writeUInt16LE(entries.length, 4)
  return Buffer.concat([header, body])
}

/** A plain grant (type 0) or deny (type 1) of `rights` to `account`, with `flags`. */
const plain = (type: 0 | 1, flags: number, rights: number, account: string): Written => ({
  type,
  flags,
  rights,
  after: sidBytes(account)
})

/** A private folder's own list, as Windows keeps it. */
const privateEntries = [
  plain(0, 0x3, 0x1f01ff, user),
  plain(0, 0x3, 0x1f01ff, "S-1-5-18"),
  plain(0, 0x3, 0x20000, "S-1-3-4")
]

/** What a stand-in for the security functions was asked to do. */
interface Calls {
  opened: Array<{ readonly path: string; readonly access: number; readonly flags: number }>
  /** Each open, by whether it asked for backup semantics, and each close, by its handle, in the order made. */
  opensAndCloses: Array<"plain" | "backup" | bigint>
  read: Array<{ readonly objectType: number; readonly information: number }>
  closed: Array<bigint>
  freed: Array<bigint>
  statted: Array<string>
  /** The handle each read of an owner and list was given. */
  securityFrom: Array<bigint>
  /** The handle of each read of a file's bytes, and how many bytes it asked for. */
  readFrom: Array<{ readonly handle: bigint; readonly length: number }>
  /** The handle each read of the type of object a handle is on was given. */
  typed: Array<bigint>
  /** How many reads of a handle's attributes and names were made. */
  informed: number
  /** Each path whose full path Windows was asked for, with the room the answer was given. */
  asked: Array<{ readonly path: string; readonly size: number }>
  /** Each share's name Windows was asked to compare with a name of the shares of pipes. */
  compared: Array<string>
}

const handle = 0x44n
/** The handle an open with backup semantics gives, apart from a plain open's, so that a case tells which was read. */
const backupHandle = 0x45n
const invalid = 0xffffffffffffffffn
const descriptor = 0x7000n
const ownerAt = 0x7010n
const listAt = 0x7100n
const backupSemantics = 0x02000000
/** An open's flags with no link followed, and asking that what it reaches act for it only as an anonymous account. */
const asItself = 0x00200000 | 0x00100000

/** An error as `node:fs/promises` fails with, of `code`. */
const systemError = (code: string) => Object.assign(new Error(`${code}: as the system says`), { code })

/**
 * Stand-ins for Windows' security functions, which give an entry of
 * `attributes` and `links` names, owned by `owner`, whose list is the bytes
 * `acl`, with each step replaceable: whether a plain open and an open with
 * backup semantics give a handle, where each kind's opens may differ, one
 * after another, the last given holding for any later, the status of the read, the descriptor's
 * flags, whether the owner is there, whether reading its length throws, how
 * `lstat` ends, whether a list is given at all, the type of object the handle
 * is on, a disk's file or folder unless given, and the file's bytes, which
 * each read gives at most 7 of, as a read of a file may give fewer than it
 * asks for, and whether a read of them fails; and the full path Windows reads
 * each path as, the path itself unless `fullPaths` gives another, or none
 * where it gives `undefined`, written as `GetFullPathNameW` writes it, or its
 * length with its end where the room given is too small.
 */
const standIns = (
  calls: Calls,
  acl: Buffer = aclBytes(privateEntries),
  steps: {
    readonly attributes?: number
    readonly links?: number
    readonly plain?: boolean | ReadonlyArray<boolean>
    readonly backup?: boolean | ReadonlyArray<boolean>
    readonly information?: boolean
    readonly status?: number
    readonly control?: number | false
    readonly owner?: Buffer | false
    readonly lengthThrows?: boolean
    readonly lstat?: Error
    readonly listPointer?: false
    readonly contents?: Buffer
    readonly readFails?: boolean
    readonly type?: number
    readonly fullPaths?: ReadonlyMap<string, string | undefined>
    readonly compare?: (share: string, name: string) => number
  } = {}
): EntrySecurity.EntryFunctions => {
  const owner = steps.owner === false ? undefined : (steps.owner ?? sidBytes(user))
  let at = 0
  const made = { plain: 0, backup: 0 }
  const opens = (kind: "plain" | "backup"): boolean => {
    const given = steps[kind] ?? true
    if (typeof given === "boolean") return given
    made[kind] += 1
    return given[Math.min(made[kind], given.length) - 1] ?? true
  }
  return {
    kernel: {
      GetFullPathNameW: (given, size, buffer, filePart) => {
        assert.strictEqual(filePart, 0n)
        const path = given.toString("utf16le").replace(/\0$/u, "")
        calls.asked.push({ path, size })
        const answer = steps.fullPaths?.has(path) === true ? steps.fullPaths.get(path) : path
        if (answer === undefined) return 0
        if (answer.length + 1 > size) return answer.length + 1
        buffer.write(`${answer}\0`, "utf16le")
        return answer.length
      },
      CompareStringOrdinal: (first, firstLength, second, secondLength, ignoreCase) => {
        assert.deepStrictEqual([firstLength, secondLength, ignoreCase], [-1, -1, 1])
        const share = first.toString("utf16le").replace(/\0$/u, "")
        const name = second.toString("utf16le").replace(/\0$/u, "")
        calls.compared.push(share)
        return (steps.compare ?? ordinal)(share, name)
      },
      CreateFileW: (path, access, _share, _security, _disposition, flags) => {
        calls.opened.push({ path: path.toString("utf16le"), access, flags })
        const backup = (flags & backupSemantics) !== 0
        calls.opensAndCloses.push(backup ? "backup" : "plain")
        if (backup) return opens("backup") ? backupHandle : invalid
        return opens("plain") ? handle : invalid
      },
      CloseHandle: (closed) => {
        calls.closed.push(closed)
        calls.opensAndCloses.push(closed)
        return 1
      },
      LocalFree: (freed) => {
        calls.freed.push(freed)
        return 0n
      },
      GetFileType: (given) => {
        calls.typed.push(given)
        return steps.type ?? 1
      },
      GetFileInformationByHandle: (_handle, information) => {
        calls.informed += 1
        if (steps.information === false) return 0
        information.writeUInt32LE(steps.attributes ?? 0x20, 0)
        information.writeUInt32LE(steps.links ?? 1, 40)
        return 1
      },
      ReadFile: (given, buffer, length, read, overlapped) => {
        calls.readFrom.push({ handle: given, length })
        assert.strictEqual(overlapped, 0n)
        if (steps.readFails === true) return 0
        const bytes = (steps.contents ?? Buffer.alloc(0)).subarray(at, at + Math.min(length, 7))
        bytes.copy(buffer)
        at += bytes.byteLength
        read.writeUInt32LE(bytes.byteLength, 0)
        return 1
      }
    },
    security: {
      GetSecurityInfo: (givenHandle, objectType, information, ownerOut, _group, daclOut, _sacl, given) => {
        calls.securityFrom.push(givenHandle)
        calls.read.push({ objectType, information })
        if (steps.status !== undefined) return steps.status
        ownerOut.writeBigUInt64LE(owner === undefined ? 0n : ownerAt, 0)
        daclOut.writeBigUInt64LE(steps.listPointer === false ? 0n : listAt, 0)
        given.writeBigUInt64LE(descriptor, 0)
        return 0
      },
      GetSecurityDescriptorControl: (given, control) => {
        assert.strictEqual(given, descriptor)
        if (steps.control === false) return 0
        control.writeUInt16LE(steps.control ?? (0x4 | 0x1000), 0)
        return 1
      },
      GetLengthSid: (sid) => {
        assert.strictEqual(sid, ownerAt)
        if (steps.lengthThrows === true) throw new Error("access violation")
        return owner?.byteLength ?? 0
      }
    },
    toBuffer: (pointer, length) => {
      const memory = pointer === ownerAt ? owner : pointer === listAt ? acl : undefined
      assert.isDefined(memory, `no memory at ${pointer}`)
      return (memory ?? Buffer.alloc(0)).subarray(0, length)
    },
    lstat: (path) => {
      calls.statted.push(path)
      return steps.lstat === undefined ? Promise.resolve({}) : Promise.reject(steps.lstat)
    }
  }
}

const newCalls = (): Calls => ({
  opened: [],
  opensAndCloses: [],
  read: [],
  closed: [],
  freed: [],
  statted: [],
  securityFrom: [],
  readFrom: [],
  typed: [],
  informed: 0,
  asked: [],
  compared: []
})

/** The entries `privateEntries` are, as this module gives them. */
const privateList = [
  { type: 0, flags: 0x3, rights: 0x1f01ff, account: user },
  { type: 0, flags: 0x3, rights: 0x1f01ff, account: "S-1-5-18" },
  { type: 0, flags: 0x3, rights: 0x20000, account: "S-1-3-4" }
]

/**
 * The list read of an entry whose list is the bytes `acl`, with the
 * descriptor's flags `control`, or with no list given where `acl` is none.
 */
const listOf = (acl: Buffer | undefined, control: number) =>
  Effect.map(
    EntrySecurity.entryWith(
      standIns(newCalls(), acl, acl === undefined ? { control, listPointer: false } : { control }),
      "C:\\x"
    ),
    (found) => found?.list
  )

describe("EntrySecurity.entryWith", () => {
  it.effect("reads a file's kind, names, owner and list from one handle and one read of both, and closes and frees all", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const found = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { links: 2 }),
        "C:\\state\\face\u{1F600}x"
      )
      assert.deepStrictEqual(found, {
        kind: "File",
        reparsePoint: false,
        links: 2,
        owner: user,
        list: { entries: privateList, protected: true }
      })
      // One open, for its security and attributes alone, by its extended path, a link not followed, and what it
      // reaches let act for it only as an anonymous account.
      assert.deepStrictEqual(calls.opened, [{
        path: "\\\\?\\C:\\state\\face\u{1F600}x\0",
        access: 0x00020000 | 0x80,
        flags: asItself
      }])
      // One read of the file's owner and list together.
      assert.deepStrictEqual(calls.read, [{ objectType: 1, information: 0x1 | 0x4 }])
      assert.deepStrictEqual(calls.closed, [handle])
      assert.deepStrictEqual(calls.freed, [descriptor])
      assert.deepStrictEqual(calls.statted, [])
    }))

  it.effect("opens a folder with backup semantics, as Windows opens one alone, and reads a link as itself", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const steps = { plain: false, attributes: 0x10 | 0x400 }
      const found = yield* EntrySecurity.entryWith(standIns(calls, undefined, steps), "C:\\state")
      assert.strictEqual(found?.kind, "Folder")
      assert.isTrue(found?.reparsePoint)
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [asItself, asItself | backupSemantics])
      assert.deepStrictEqual(calls.closed, [backupHandle])
      assert.deepStrictEqual(calls.securityFrom, [backupHandle])
    }))

  it.effect("refuses a file that opens only with backup semantics, plainly twice, as one whose list this user may not read, reading nothing of it through that handle", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(standIns(calls, undefined, { plain: false }), "C:\\state\\b")
      )
      assert.strictEqual(failed.path, "C:\\state\\b")
      assert.strictEqual(failed.reason, "this user may not read its access list")
      // Opened plainly, with backup semantics, then plainly once more, which failed as the first did.
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [asItself, asItself | backupSemantics, asItself])
      assert.deepStrictEqual(calls.read, [])
      assert.deepStrictEqual(calls.securityFrom, [])
      assert.deepStrictEqual(calls.closed, [backupHandle])
      // Where its bytes were asked for, the open asked to read them too, so the refusal names both, and not one of
      // them is read.
      const withBytes = newCalls()
      const refused = yield* Effect.flip(
        EntrySecurity.entryWith(
          standIns(withBytes, undefined, { plain: false, contents: Buffer.from("secret") }),
          "C:\\state\\b",
          64
        )
      )
      assert.strictEqual(refused.reason, "this user may not read it, or its access list")
      assert.deepStrictEqual(withBytes.readFrom, [])
      assert.deepStrictEqual(withBytes.securityFrom, [])
      assert.deepStrictEqual(withBytes.closed, [backupHandle])
    }))

  it.effect("reads, from a plain open tried once more, a file placed after its plain open failed, which the open with backup semantics then found", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const contents = Buffer.from("key")
      const found = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { plain: [false, true], contents }),
        "C:\\state\\engine.key",
        64
      )
      assert.deepStrictEqual(found, {
        kind: "File",
        reparsePoint: false,
        links: 1,
        owner: user,
        list: { entries: privateList, protected: true },
        contents
      })
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [asItself, asItself | backupSemantics, asItself])
      // The handle with backup semantics was closed before the second plain open, and nothing of the entry but its
      // type and attributes was read through it: its list and bytes came from the plain handle.
      assert.deepStrictEqual(calls.opensAndCloses, ["plain", "backup", backupHandle, "plain", handle])
      assert.deepStrictEqual(calls.securityFrom, [handle])
      assert.isTrue(calls.readFrom.length > 0 && calls.readFrom.every((read) => read.handle === handle))
      assert.deepStrictEqual(calls.statted, [])
    }))

  it.effect("reads, from a plain open tried once more, a file placed after both opens missed it, which lstat then found", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const found = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { plain: [false, true], backup: false }),
        "C:\\state\\engine.key"
      )
      assert.deepStrictEqual(found?.list.entries, privateList)
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [asItself, asItself | backupSemantics, asItself])
      assert.deepStrictEqual(calls.statted, ["\\\\?\\C:\\state\\engine.key"])
      assert.deepStrictEqual(calls.securityFrom, [handle])
      assert.deepStrictEqual(calls.closed, [handle])
    }))

  it.effect("reads a file's bytes from the one handle whose owner and list it reads, where they are asked for", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const contents = Buffer.from("{\"version\":\"156.0.8078.95\",\"executable\":\"chrome\"}")
      const found = yield* EntrySecurity.entryWith(standIns(calls, undefined, { contents }), "C:\\b\\current.json", 64)
      assert.deepStrictEqual(found?.contents, contents)
      assert.deepStrictEqual(found?.list.entries, privateList)
      // One open, which also reads data, and every read of bytes from that handle, the list read from it too.
      assert.deepStrictEqual(calls.opened.map((open) => open.access), [0x00020000 | 0x80 | 0x1])
      assert.deepStrictEqual(calls.read, [{ objectType: 1, information: 0x1 | 0x4 }])
      // The list and every read of the bytes were given the handle the one open gave.
      assert.deepStrictEqual(calls.securityFrom, [handle])
      assert.isAbove(calls.readFrom.length, 1)
      assert.isTrue(calls.readFrom.every((read) => read.handle === handle))
      assert.deepStrictEqual(calls.closed, [handle])
      // Not asked for, no data is read and the handle asks for none.
      const unasked = newCalls()
      const without = yield* EntrySecurity.entryWith(standIns(unasked, undefined, { contents }), "C:\\b\\current.json")
      assert.isUndefined(without?.contents)
      assert.deepStrictEqual(unasked.opened.map((open) => open.access), [0x00020000 | 0x80])
      assert.deepStrictEqual(unasked.readFrom, [])
    }))

  it.effect("reads one byte past the limit and no further, and no bytes of a folder or a link, failing where a read fails", () =>
    Effect.gen(function*() {
      const long = yield* EntrySecurity.entryWith(
        standIns(newCalls(), undefined, { contents: Buffer.alloc(40, 1) }),
        "C:\\x",
        20
      )
      assert.strictEqual(long?.contents?.byteLength, 21)
      for (const attributes of [0x10, 0x20 | 0x400, 0x10 | 0x400]) {
        const calls = newCalls()
        const steps = { attributes, plain: attributes !== 0x10, contents: Buffer.from("x") }
        const found = yield* EntrySecurity.entryWith(standIns(calls, undefined, steps), "C:\\x", 20)
        assert.isUndefined(found?.contents, String(attributes))
        assert.deepStrictEqual(calls.readFrom, [], String(attributes))
      }
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(
          standIns(calls, undefined, { contents: Buffer.from("x"), readFails: true }),
          "C:\\x",
          20
        )
      )
      assert.strictEqual(failed.reason, "its contents could not be read")
      assert.deepStrictEqual(calls.closed, [handle])
    }))

  it.effect("reads an entry with no list as one, an empty list as empty, and one that takes from above as not protected", () =>
    Effect.gen(function*() {
      // No list present, or one present as none, which Windows reads as letting anyone do anything.
      assert.deepStrictEqual(yield* listOf(aclBytes(privateEntries), 0x1000), { entries: undefined, protected: true })
      assert.deepStrictEqual(yield* listOf(undefined, 0x4 | 0x1000), { entries: undefined, protected: true })
      assert.deepStrictEqual(yield* listOf(aclBytes(privateEntries), 0x4), { entries: privateList, protected: false })
      assert.deepStrictEqual(yield* listOf(aclBytes([]), 0x4 | 0x1000), { entries: [], protected: true })
    }))

  it.effect("reads, from an open with backup semantics tried once more, a folder placed after both opens missed it, which lstat then found", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const found = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { plain: false, backup: [false, true], attributes: 0x10 }),
        "C:\\state"
      )
      assert.strictEqual(found?.kind, "Folder")
      assert.deepStrictEqual(found?.list.entries, privateList)
      // Each open tried once more, in the same order, and no further.
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [
        asItself,
        asItself | backupSemantics,
        asItself,
        asItself | backupSemantics
      ])
      assert.deepStrictEqual(calls.statted, ["\\\\?\\C:\\state"])
      assert.deepStrictEqual(calls.securityFrom, [backupHandle])
      assert.deepStrictEqual(calls.closed, [backupHandle])
    }))

  it.effect("refuses a file placed after both opens missed it that then opens only with backup semantics, reading nothing of it through that handle", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(
          standIns(calls, undefined, { plain: false, backup: [false, true], contents: Buffer.from("secret") }),
          "C:\\state\\engine.key",
          64
        )
      )
      assert.strictEqual(failed.reason, "this user may not read it, or its access list")
      // Each open tried once more, and no third plain open.
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [
        asItself,
        asItself | backupSemantics,
        asItself,
        asItself | backupSemantics
      ])
      assert.deepStrictEqual(calls.securityFrom, [])
      assert.deepStrictEqual(calls.readFrom, [])
      assert.deepStrictEqual(calls.closed, [backupHandle])
    }))

  it.effect("gives nothing only where an entry that cannot be opened is not there, and refuses one still there", () =>
    Effect.gen(function*() {
      const shut = { plain: false, backup: false }
      for (const opened of [0n, invalid, -1n]) {
        const calls = newCalls()
        const functions = standIns(calls, undefined, { ...shut, lstat: systemError("ENOENT") })
        const withHandle: EntrySecurity.EntryFunctions = {
          ...functions,
          kernel: {
            ...functions.kernel,
            CreateFileW: (...args) => {
              functions.kernel.CreateFileW(...args)
              return opened
            }
          }
        }
        assert.isUndefined(yield* EntrySecurity.entryWith(withHandle, "C:\\state\\x"), String(opened))
        assert.deepStrictEqual(calls.statted, ["\\\\?\\C:\\state\\x"])
        assert.deepStrictEqual(calls.closed, [])
      }
      // Still there, as lstat reads it: refused, saying so and which opens were tried.
      const calls = newCalls()
      const there = yield* Effect.flip(EntrySecurity.entryWith(standIns(calls, undefined, shut), "C:\\state\\x"))
      assert.strictEqual(there.path, "C:\\state\\x")
      assert.strictEqual(
        there.reason,
        "it is there, but it could not be opened to read its owner and access list, plainly or with backup semantics"
      )
      // Both opens were tried once more, since an entry placed after the first two would open so.
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [
        asItself,
        asItself | backupSemantics,
        asItself,
        asItself | backupSemantics
      ])
      assert.deepStrictEqual(calls.closed, [])
      // Where its bytes were asked for, the refusal names them with its owner and list.
      const withBytes = yield* Effect.flip(EntrySecurity.entryWith(standIns(newCalls(), undefined, shut), "C:\\x", 64))
      assert.strictEqual(
        withBytes.reason,
        "it is there, but it could not be opened to read its owner, access list and contents, plainly or with backup "
          + "semantics"
      )
      // Whether it is there cannot be read, by any failure but ENOENT: refused, with the system's words.
      for (const code of ["EACCES", "EPERM", "EBUSY", "ENOTDIR", "ELOOP", "EIO"]) {
        const failed = yield* Effect.flip(
          EntrySecurity.entryWith(standIns(newCalls(), undefined, { ...shut, lstat: systemError(code) }), "C:\\x")
        )
        assert.strictEqual(failed.path, "C:\\x")
        assert.strictEqual(
          failed.reason,
          `it could not be opened to read its owner and access list, and whether it is there could not be read: ${code}: `
            + "as the "
            + "system says",
          code
        )
      }
    }))

  it.effect("refuses, not reading whether it is there, a name given in the extended form that neither open reached and Node would read as another", () =>
    Effect.gen(function*() {
      const shut = { plain: false, backup: false, lstat: systemError("ENOENT") }
      for (
        const [given, nodeReads] of [
          ["\\\\?\\C:\\state\\x\\..\\engine.key", "\\\\?\\C:\\state\\engine.key"],
          ["\\\\?\\C:\\state\\.\\engine.key", "\\\\?\\C:\\state\\engine.key"],
          ["\\\\?\\C:\\state\\\\engine.key", "\\\\?\\C:\\state\\engine.key"]
        ] as const
      ) {
        const calls = newCalls()
        const failed = yield* Effect.flip(EntrySecurity.entryWith(standIns(calls, undefined, shut), given))
        assert.strictEqual(
          failed.reason,
          "it could not be opened to read its owner and access list, and whether it is there cannot be read: Node "
            + `reads its name as ${nodeReads}, another entry, where Windows reads it as written`,
          given
        )
        // Opened as written, and nothing read of another entry.
        assert.deepStrictEqual(calls.opened.map((open) => open.path), [`${given}\0`, `${given}\0`], given)
        assert.deepStrictEqual(calls.statted, [], given)
      }
    }))

  it.effect("fails at each later step, naming why, and closes and frees what it was given", () =>
    Effect.gen(function*() {
      for (
        const [acl, steps, reason, freed] of [
          [undefined, { information: false }, "its attributes could not be read", []],
          [undefined, { status: 5 }, "Windows gave error 5 reading its owner and access list", []],
          [undefined, { control: false }, "its access list's flags could not be read", [descriptor]],
          [undefined, { owner: false }, "its owner could not be read", [descriptor]],
          [undefined, { owner: Buffer.alloc(69, 1) }, "its owner could not be read", [descriptor]],
          [undefined, { owner: Buffer.from([9, 1, 0, 0]) }, "its owner is no security identifier", [descriptor]],
          [aclBytes(privateEntries, 3), {}, "its access list could not be read whole", [descriptor]],
          [undefined, { lengthThrows: true }, "reading its security failed: Error: access violation", [descriptor]]
        ] as const
      ) {
        const calls = newCalls()
        const failed = yield* Effect.flip(EntrySecurity.entryWith(standIns(calls, acl, steps), "C:\\x"))
        assert.strictEqual(failed.path, "C:\\x", reason)
        assert.strictEqual(failed.reason, reason)
        assert.deepStrictEqual(calls.closed, [handle], reason)
        assert.deepStrictEqual(calls.freed, [...freed], reason)
      }
    }))

  it.effect("reads no list it cannot read whole: an entry past its end, too short, or a plain one with no account", () =>
    Effect.gen(function*() {
      const whole = aclBytes(privateEntries)
      const withCount = (count: number) => {
        const bytes = Buffer.from(whole)
        bytes.writeUInt16LE(count, 4)
        return bytes
      }
      const withSize = (at: number, size: number) => {
        const bytes = Buffer.from(whole)
        bytes.writeUInt16LE(size, at)
        return bytes
      }
      for (
        const [what, acl] of [
          ["a count past the entries", withCount(4)],
          ["a list larger than Windows gave", withSize(2, whole.byteLength + 4)],
          ["an entry shorter than its header and mask", withSize(8 + 2, 4)],
          ["an entry past the list's end", withSize(8 + 2, whole.byteLength)],
          ["a header alone, cut short", whole.subarray(0, 6)],
          [
            "a plain grant whose account is no identifier",
            aclBytes([{ ...plain(0, 0, 1, user), after: Buffer.alloc(4) }])
          ],
          [
            "a plain deny whose account is cut short",
            aclBytes([{ ...plain(1, 0, 1, user), after: sidBytes(user).subarray(0, 12) }])
          ]
        ] as const
      ) {
        const failed = yield* Effect.flip(EntrySecurity.entryWith(standIns(newCalls(), acl), "C:\\x"))
        assert.strictEqual(failed.reason, "its access list could not be read whole", what)
      }
      // A count below the entries reads as many as it says, as Windows does.
      const fewer = yield* EntrySecurity.entryWith(standIns(newCalls(), withCount(1)), "C:\\x")
      assert.deepStrictEqual(fewer?.list.entries, privateList.slice(0, 1))
    }))

  it.effect("reads nothing of a handle on a pipe or another device, which has no directory bit either, and closes it", () =>
    Effect.gen(function*() {
      // Unknown, a character device and a pipe, as Windows' GetFileType numbers them, and a remote character device.
      for (const type of [0, 2, 3, 0x8002]) {
        const calls = newCalls()
        const failed = yield* Effect.flip(
          EntrySecurity.entryWith(standIns(calls, undefined, { type, contents: Buffer.from("x") }), "C:\\x", 64)
        )
        assert.strictEqual(failed.path, "C:\\x", String(type))
        assert.strictEqual(failed.reason, "it is no file or folder on a disk, as a pipe or another device is")
        assert.deepStrictEqual(calls.typed, [handle], String(type))
        assert.strictEqual(calls.informed, 0, String(type))
        assert.deepStrictEqual(calls.readFrom, [], String(type))
        assert.deepStrictEqual(calls.read, [], String(type))
        assert.deepStrictEqual(calls.closed, [handle], String(type))
      }
      // A folder's handle, opened with backup semantics, is on a disk too, and is read.
      const calls = newCalls()
      const folder = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { plain: false, attributes: 0x10 }),
        "C:\\state"
      )
      assert.strictEqual(folder?.kind, "Folder")
      assert.deepStrictEqual(calls.typed, [backupHandle])
    }))

  it.effect("reads each spelling as Windows reads it, opening the one name its answer gives, or refusing it opening nothing", () =>
    Effect.gen(function*() {
      const spellings = spellingsAt(recorded)
      assert.strictEqual(spellings.length, 80)
      // Windows' answers, as the runner gave them.
      const fullPaths = new Map(spellings.map((spelling) => [spelling.given, spelling.answer]))
      for (const spelling of spellings) {
        const { given } = spelling
        const calls = newCalls()
        const read = yield* Effect.result(EntrySecurity.entryWith(standIns(calls, undefined, { fullPaths }), given, 64))
        // Windows is asked how it reads the path, but for one in the extended form or one not fully qualified.
        assert.deepStrictEqual(calls.asked.map((asked) => asked.path), spelling.asked === false ? [] : [given], given)
        if ("refused" in spelling) {
          assert.isTrue(Result.isFailure(read), given)
          if (Result.isFailure(read)) {
            assert.strictEqual(read.failure.path, given, given)
            assert.strictEqual(read.failure.reason, reasonOf(spelling), given)
          }
          assert.deepStrictEqual(calls.opened, [], given)
          assert.deepStrictEqual(calls.statted, [], given)
        } else {
          assert.isTrue(Result.isSuccess(read), given)
          assert.deepStrictEqual(calls.opened.map((open) => open.path), [`${spelling.opened}\0`], given)
        }
      }
    }))

  it.effect("refuses a path Windows gives no full path for, or whose reading of it fails, opening nothing", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(standIns(calls, undefined, { fullPaths: new Map([["C:\\x", undefined]]) }), "C:\\x")
      )
      assert.strictEqual(failed.reason, "Windows could not read it as a path")
      assert.deepStrictEqual(calls.opened, [])
      const functions = standIns(newCalls())
      const throwing: EntrySecurity.EntryFunctions = {
        ...functions,
        kernel: {
          ...functions.kernel,
          GetFullPathNameW: () => {
            throw new Error("access violation")
          }
        }
      }
      const thrown = yield* Effect.flip(EntrySecurity.entryWith(throwing, "C:\\x"))
      assert.strictEqual(thrown.reason, "reading the full path Windows reads it as failed: Error: access violation")
    }))

  it.effect("refuses, opening nothing, a share Windows' own comparison reads as one of pipes', and one it cannot compare", () =>
    Effect.gen(function*() {
      for (const share of ["p\u00EDpe", "unread"]) {
        const calls = newCalls()
        const given = `\\\\server\\${share}\\engine.key`
        const failed = yield* Effect.flip(
          EntrySecurity.entryWith(standIns(calls, undefined, { compare: oddlyCompared }), given)
        )
        assert.strictEqual(
          failed.reason,
          `it is in the share ${
            JSON.stringify(share)
          }, through which a server gives its pipes and mailslots, not files, and only a file or a folder is read`
        )
        assert.include(calls.compared, share, share)
        assert.deepStrictEqual(calls.opened, [], share)
      }
      // A share Windows reads as none of them is opened, every name of them compared.
      const calls = newCalls()
      assert.isDefined(
        yield* EntrySecurity.entryWith(standIns(calls, undefined, { compare: oddlyCompared }), "\\\\server\\data\\x")
      )
      assert.deepStrictEqual(calls.compared, ["data", "data", "data"])
    }))

  it.effect("asks again, with the room Windows says its answer needs, where the first room is too small", () =>
    Effect.gen(function*() {
      const answer = `C:\\${"a".repeat(300)}`
      const calls = newCalls()
      const found = yield* EntrySecurity.entryWith(
        standIns(calls, undefined, { fullPaths: new Map([["C:\\a", answer]]) }),
        "C:\\a"
      )
      assert.isDefined(found)
      assert.deepStrictEqual(calls.asked, [{ path: "C:\\a", size: 260 }, { path: "C:\\a", size: answer.length + 1 }])
      assert.deepStrictEqual(calls.opened.map((open) => open.path), [`\\\\?\\${answer}\0`])
    }))

  it.effect("refuses an answer that names a volume or no drive in the extended form, and a server with no share, and opens a share named only like one of pipes", () =>
    Effect.gen(function*() {
      for (
        const [given, reason] of [
          ["\\\\?\\Volume{0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0}\\state", "names no drive and no share"],
          ["\\\\?\\GLOBALROOT\\Device\\Null", "names no drive and no share"],
          // A `/` in the extended form is part of a name, so neither is a share's root, nor a share's path.
          ["\\\\?\\UNC\\server\\share/file/", "names no drive and no share"],
          ["\\\\?\\UNC\\server/share\\x", "names no drive and no share"],
          ["\\\\?\\UNC\\server\\pipe/x", "names no drive and no share"],
          // The Kelvin sign and the long s, which a folding of case takes for a K and an s, name no drive to Windows.
          ["\\\\?\\\u212A:\\file", "names no drive and no share"],
          ["\\\\?\\\u017F:\\file", "names no drive and no share"],
          ["\\\\.\\\u212A:\\file", "names no drive and no share"],
          ["\u017F:\\file", "it is not fully qualified"],
          // A server alone is no share's, and is not fully qualified.
          ["\\\\?\\UNC\\server", "it is not fully qualified"],
          ["\\\\server", "it is not fully qualified"]
        ] as const
      ) {
        const calls = newCalls()
        const failed = yield* Effect.flip(EntrySecurity.entryWith(standIns(calls), given))
        assert.include(failed.reason, reason, given)
        assert.deepStrictEqual(calls.opened, [], given)
      }
      for (
        const [given, opened] of [
          ["\\\\server\\pipes\\engine.key", "\\\\?\\UNC\\server\\pipes\\engine.key"],
          ["\\\\server\\share\\pipe\\engine.key", "\\\\?\\UNC\\server\\share\\pipe\\engine.key"],
          ["\\\\server\\share\\", "\\\\?\\UNC\\server\\share\\"],
          // `UNC` in any case, and a drive's letter in either, as Windows reads them.
          ["\\\\?\\unc\\server\\share\\x", "\\\\?\\unc\\server\\share\\x"],
          ["\\\\?\\c:\\x", "\\\\?\\c:\\x"]
        ] as const
      ) {
        const calls = newCalls()
        assert.isDefined(yield* EntrySecurity.entryWith(standIns(calls), given), given)
        assert.deepStrictEqual(calls.opened.map((open) => open.path), [`${opened}\0`], given)
      }
    }))
})

/** A name of one to four characters, each a letter, a period or a space. */
const Name = Schema.Array(Schema.Literals(["a", ".", " "])).check(Schema.isMinLength(1), Schema.isMaxLength(4))

/** A server's or a share's name of one to three characters, each a letter, a period or a `/`. */
const ServerPart = Schema.Array(Schema.Literals(["a", ".", "/"])).check(Schema.isMinLength(1), Schema.isMaxLength(3))

/** The start of an answer, each form of a drive and a share Windows may give or a caller write in the extended form. */
const Root = Schema.Literals([
  "C:\\",
  "\\\\server\\share\\",
  "\\\\?\\C:\\",
  "\\\\.\\C:\\",
  "\\\\?\\UNC\\server\\share\\"
])

/** `root` as the extended form opens it. */
const extendedRoot = (root: string) =>
  root.startsWith("\\\\?\\")
    ? root
    : root.startsWith("\\\\.\\")
    ? `\\\\?\\${root.slice(4)}`
    : root.startsWith("\\\\")
    ? `\\\\?\\UNC\\${root.slice(2)}`
    : `\\\\?\\${root}`

describe("EntrySecurity.nameOf, for every answer", () => {
  it.prop(
    "opens the answer as the extended form writes it, refusing it exactly where it ends in a separator and is no root",
    [Root, Schema.Array(Name).check(Schema.isMaxLength(3)), Schema.Literals(["", "\\", "/"])],
    ([root, names, end]) => {
      const answer = `${root}${names.map((name) => name.join("")).join("\\")}${end}`
      // Windows' answer is the path itself, so that the rule is held on every answer the arbitraries make.
      const named = EntrySecurity.nameOf(answer, windowsAs())
      const isRoot = names.length === 0 && end === ""
      const endsInSeparator = /[\\/]$/u.test(answer) && !isRoot
      assert.strictEqual(named._tag, endsInSeparator ? "Refused" : "Open", answer)
      if (named._tag === "Open") {
        assert.strictEqual(named.name, `${extendedRoot(root)}${answer.slice(root.length)}`, answer)
      } else {
        assert.include(named.reason, "ends in a separator", answer)
      }
    }
  )

  it.prop(
    "refuses an extended answer whose server or share holds a /, which is part of a name there, and opens any other as written",
    [ServerPart, ServerPart],
    ([server, share]) => {
      const [serverName, shareName] = [server.join(""), share.join("")]
      const answer = `\\\\?\\UNC\\${serverName}\\${shareName}\\x`
      const named = EntrySecurity.nameOf(answer, windowsAs())
      const slashed = `${serverName}${shareName}`.includes("/")
      assert.strictEqual(named._tag, slashed ? "Refused" : "Open", answer)
      if (named._tag === "Open") assert.strictEqual(named.name, answer, answer)
      // Refused as naming no drive or share, or, where a `/` stands for a whole part, as not fully qualified.
      else assert.match(named.reason, /names no drive and no share|^it is not fully qualified/u, answer)
    }
  )

  it.prop(
    "refuses an answer through a share of pipes or mailslots, or SMB's own, in any case, the dotless i's among them, and no other share",
    [
      Schema.Literals(["pipe", "mailslot", "ipc$", "pipes", "share", "pip"]),
      Schema.Array(Schema.Literals(["lower", "upper", "dotless"]))
    ],
    ([share, cases]) => {
      // Each letter in either case, and an i as the dotless one, which JavaScript's folding of case keeps apart from
      // an I but its upper case does not.
      const cased = share.replaceAll(
        /./gu,
        (character, index: number) =>
          cases[index] === "upper"
            ? character.toUpperCase()
            : cases[index] === "dotless" && character === "i"
            ? "\u0131"
            : character
      )
      // Windows' own comparison as a stand-in that never finds two names one, so that the rule's own reading holds it.
      const named = EntrySecurity.nameOf(`\\\\server\\${cased}\\x`, windowsAs(undefined, () => 1))
      const isPipes = ["pipe", "mailslot", "ipc$"].includes(share)
      assert.strictEqual(named._tag, isPipes ? "Refused" : "Open", cased)
      if (named._tag === "Refused") assert.include(named.reason, `is in the share ${JSON.stringify(cased)}`)
    }
  )

  it("names a folder as nameOf does, a separator at its end its own, and refuses a volume's device given as one", () => {
    for (
      const [given, name, root] of [
        ["C:\\state", "\\\\?\\C:\\state", "\\\\?\\C:\\"],
        ["C:\\state\\", "\\\\?\\C:\\state\\", "\\\\?\\C:\\"],
        ["C:\\", "\\\\?\\C:\\", "\\\\?\\C:\\"],
        ["\\\\?\\C:\\", "\\\\?\\C:\\", "\\\\?\\C:\\"],
        ["\\\\server\\share\\state\\", "\\\\?\\UNC\\server\\share\\state\\", "\\\\?\\UNC\\server\\share\\"]
      ] as const
    ) {
      // Windows' answer is the path itself, so a refusal would name it as "it".
      assert.deepStrictEqual(
        EntrySecurity.folderNameOf(given, windowsAs()),
        { _tag: "Open", name, root, read: "it" },
        given
      )
    }
    // A volume's device, a pipe and a share of pipes, each refused as nameOf refuses it.
    for (const given of ["\\\\?\\C:", "\\\\.\\C:", "\\\\.\\pipe\\xrio", "\\\\server\\pipe\\xrio"]) {
      const folder = EntrySecurity.folderNameOf(given, windowsAs())
      assert.strictEqual(folder._tag, "Refused", given)
      assert.deepStrictEqual(folder, EntrySecurity.nameOf(given, windowsAs()), given)
    }
  })

  it("holds each spelling of the table to the folder's rule, which refuses all the read refuses but a separator at the end", () => {
    const spellings = spellingsAt(recorded)
    // Windows' answers, as the runner gave them.
    const fullPaths = new Map(spellings.map((spelling) => [spelling.given, spelling.answer]))
    for (const spelling of spellings) {
      const { given } = spelling
      const asked: Array<string> = []
      const folder = EntrySecurity.folderNameOf(given, windowsAs((path) => fullPaths.get(path) ?? path, ordinal, asked))
      assert.deepStrictEqual(asked, spelling.asked === false ? [] : [given], given)
      if ("refused" in spelling && spelling.refused !== "separator") {
        assert.deepStrictEqual(folder, { _tag: "Refused", reason: reasonOf(spelling) }, given)
        continue
      }
      assert.strictEqual(folder._tag, "Open", given)
      if (folder._tag === "Open" && "opened" in spelling) assert.strictEqual(folder.name, spelling.opened, given)
    }
  })

  it.prop(
    "asks Windows for every fully qualified path but one in the extended form, taken as written, and refuses one not fully qualified asking nothing",
    [
      Schema.Literals(["C:\\", "C:/", "c:\\", "\\\\", "//", "\\\\.\\", "\\\\?\\", "C:", "\\", "/", "", "a\\", "?:\\"]),
      Name
    ],
    ([start, name]) => {
      const path = `${start}${name.join("")}`
      const asked: Array<string> = []
      // GetFullPathNameW as a stand-in, which answers every path it is asked for with one of its own.
      const named = EntrySecurity.nameOf(path, windowsAs(() => "C:\\answer", undefined, asked))
      const extended = start === "\\\\?\\"
      // A drive with its separator, or two separators, a server's name and one more: one name after two
      // separators alone is a server's, with no share.
      const full = ["C:\\", "C:/", "c:\\", "\\\\.\\", "\\\\?\\"].includes(start)
      assert.deepStrictEqual(asked, full && !extended ? [path] : [], path)
      if (!full) {
        assert.deepStrictEqual(named, {
          _tag: "Refused",
          reason: "it is not fully qualified, from a drive's letter and its separator or a share's server and name, "
            + "so Windows would read it from this process's current folder or drive: name it in full"
        })
      } else if (!extended) {
        assert.deepStrictEqual(named, {
          _tag: "Open",
          name: "\\\\?\\C:\\answer",
          root: "\\\\?\\C:\\",
          read: "Windows reads it as C:\\answer, which"
        }, path)
      } else {
        // Taken as written, `\\?\` and one name, which names no drive and no share.
        assert.deepStrictEqual(named, {
          _tag: "Refused",
          reason: "it names no drive and no share, as a pipe's or another device's name does, and only a file or a "
            + "folder on a drive or a share is read"
        }, path)
      }
    }
  )
})

/**
 * `CompareStringOrdinal` without case as a stand-in, for names of ASCII:
 * `CSTR_EQUAL`, 2, where `share` and `name` are one but for case, and
 * otherwise `CSTR_LESS_THAN`, 1, or `CSTR_GREATER_THAN`, 3.
 */
function ordinal(share: string, name: string) {
  const [first, second] = [share.toUpperCase(), name.toUpperCase()]
  return first === second ? 2 : first < second ? 1 : 3
}

/** `CompareStringOrdinal` as Windows' table of upper case might read one character, and failing for another share. */
function oddlyCompared(share: string, name: string) {
  return share === "p\u00EDpe" && name === "PIPE" ? 2 : share === "unread" ? 0 : ordinal(share, name)
}

/**
 * Windows' reading as a stand-in: each path read as `fullPath` gives it, and
 * a share compared as `compare` does, `ordinal` unless given, each recorded.
 */
const windowsAs = (
  fullPath: (path: string) => string = (path) => path,
  compare: (share: string, name: string) => number = ordinal,
  asked: Array<string> = []
) =>
  EntrySecurity.windowsReadingOf({
    GetFullPathNameW: (given, _size, buffer) => {
      const path = given.toString("utf16le").replace(/\0$/u, "")
      asked.push(path)
      const answer = fullPath(path)
      buffer.write(`${answer}\0`, "utf16le")
      return answer.length
    },
    CompareStringOrdinal: (first, _firstLength, second) =>
      compare(first.toString("utf16le").replace(/\0$/u, ""), second.toString("utf16le").replace(/\0$/u, ""))
  })

/** A security identifier's authority, of any Windows writes in decimal, and up to fifteen parts. */
const Identifier = Arbitrary.schema(
  Schema.Struct({
    authority: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 32 - 1 })),
    parts: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 32 - 1 }))).check(
      Schema.isMaxLength(15)
    )
  })
)

/** `identifier` as Windows writes it. */
const identifierText = (identifier: { readonly authority: number; readonly parts: ReadonlyArray<number> }) =>
  ["S-1", identifier.authority, ...identifier.parts].join("-")

/** An entry of any type, flags and mask: a plain grant or deny with an account, any other with any bytes after. */
const AnyEntry = Arbitrary.all({
  type: Arbitrary.schema(Schema.Literals([0, 1, 2, 5, 9, 10, 11, 17, 255])),
  flags: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))),
  rights: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 32 - 1 }))),
  account: Identifier,
  after: Arbitrary.schema(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))).check(
      Schema.isMaxLength(40)
    )
  )
})

describe("EntrySecurity.entryWith, for every list", () => {
  it.prop(
    "reads back every entry of a list as written, the account of a plain one and of no other",
    [Arbitrary.array(AnyEntry, { maxLength: 8 }), Arbitrary.schema(Schema.Literals([2, 4]))],
    ([entries, revision]) => {
      const written = entries.map((entry): Written => ({
        type: entry.type,
        flags: entry.flags,
        rights: entry.rights,
        after: entry.type <= 1 ? sidBytes(identifierText(entry.account)) : Buffer.from(entry.after)
      }))
      const found = Effect.runSync(EntrySecurity.entryWith(standIns(newCalls(), aclBytes(written, revision)), "C:\\x"))
      assert.deepStrictEqual(
        found?.list.entries,
        entries.map((entry) => ({
          type: entry.type,
          flags: entry.flags,
          rights: entry.rights,
          account: entry.type <= 1 ? identifierText(entry.account) : undefined
        }))
      )
    },
    { arbitrary: { runs: 500 } }
  )
})

const octet = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
const uint32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }))
const uint64 = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 2n ** 64n - 1n }))

/** A security identifier's bytes: revision 1, a 48-bit authority in network order, and its parts. */
const identifierBytes = (authority: bigint, parts: ReadonlyArray<number>) => {
  const sid = new Uint8Array(8 + 4 * parts.length)
  const view = new DataView(sid.buffer)
  sid[0] = 1
  sid[1] = parts.length
  view.setUint16(2, Number(authority >> 32n))
  view.setUint32(4, Number(authority & 0xffff_ffffn))
  parts.forEach((part, index) => view.setUint32(8 + 4 * index, part, true))
  return sid
}

const authorityOf = Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 2n ** 48n - 1n }))
const sidParts = Schema.Array(uint32).check(Schema.isMaxLength(15))

describe("EntrySecurity.sidText", () => {
  it("writes identifiers as Windows writes them", () => {
    assert.strictEqual(EntrySecurity.sidText(identifierBytes(5n, [18])), "S-1-5-18")
    assert.strictEqual(
      EntrySecurity.sidText(identifierBytes(5n, [21, 1_004_336_348, 1_177_238_915, 682_003_330, 1001])),
      "S-1-5-21-1004336348-1177238915-682003330-1001"
    )
    // An authority past 32 bits is written in hex, in twelve digits.
    assert.strictEqual(EntrySecurity.sidText(identifierBytes(0x1_0000_0000n, [7])), "S-1-0x000100000000-7")
  })

  it.prop(
    "reads back any identifier's authority and parts, and nothing from bytes cut short or of another revision",
    [authorityOf, sidParts, octet],
    ([authority, parts, revision]) => {
      const sid = identifierBytes(authority, parts)
      const text = EntrySecurity.sidText(sid)
      const [, one, written, ...rest] = (text ?? "").split("-")
      assert.strictEqual(one, "1")
      assert.strictEqual(
        written,
        authority < 2n ** 32n ? authority.toString() : `0x${authority.toString(16).toUpperCase().padStart(12, "0")}`
      )
      assert.deepStrictEqual(rest.map(Number), parts)
      assert.isUndefined(EntrySecurity.sidText(sid.subarray(0, sid.length - 1)))
      if (revision !== 1) assert.isUndefined(EntrySecurity.sidText(Uint8Array.of(revision, ...sid.subarray(1))))
    }
  )
})

describe("EntrySecurity.tokenUserAccount", () => {
  it.prop(
    "reads any bytes without failing, and from a view at any offset",
    [
      Schema.Array(octet).check(Schema.isMaxLength(4 * 192)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 }))
    ],
    ([bytes, offset]) => {
      const record = Uint8Array.from(bytes).subarray(Math.min(offset, bytes.length))
      EntrySecurity.sidText(record)
      EntrySecurity.tokenUserAccount(record, 0n)
    }
  )

  it.prop(
    "reads the identifier the record points to after its fields, and nothing for a pointer into its fields or past it",
    [authorityOf, sidParts, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32 })), uint64],
    ([authority, parts, gap, address]) => {
      const sid = identifierBytes(authority, parts)
      const record = new Uint8Array(16 + gap + sid.length)
      record.set(sid, 16 + gap)
      const view = new DataView(record.buffer)
      const at = (offset: bigint) => view.setBigUint64(0, BigInt.asUintN(64, address + offset), true)
      at(16n + BigInt(gap))
      assert.strictEqual(EntrySecurity.tokenUserAccount(record, address), EntrySecurity.sidText(sid))
      for (const outside of [8n, BigInt(record.length), -1n]) {
        at(outside)
        assert.isUndefined(EntrySecurity.tokenUserAccount(record, address))
      }
    }
  )
})

describe("EntrySecurity.functionsOf", () => {
  it.effect("refuses a module without node:ffi, or without what the reads use of it, for the reason its caller gives", () =>
    Effect.gen(function*() {
      for (const module of [undefined, {}, { dlopen: "not a function" }, { dlopen: () => ({}) }]) {
        const failed = yield* Effect.flip(EntrySecurity.functionsOf("C:\\Users\\a\\state", module, "no node:ffi here"))
        assert.strictEqual(failed.path, "C:\\Users\\a\\state")
        assert.strictEqual(failed.reason, "no node:ffi here")
      }
    }))

  it.effect("fails, rather than end the process, where a library cannot be opened", () =>
    Effect.gen(function*() {
      const module = {
        dlopen: () => {
          throw new Error("no such library")
        },
        toBuffer: () => Buffer.alloc(0),
        getRawPointer: () => 0n
      }
      const failed = yield* Effect.flip(EntrySecurity.functionsOf("C:\\x", module, "no node:ffi here"))
      assert.include(failed.reason, "Windows' security functions could not be opened: Error: no such library")
    }))
})

/** What a stand-in for the functions that read this process's account was asked to do. */
interface UserCalls {
  tokens: Array<{ readonly process: bigint; readonly access: number }>
  read: Array<{ readonly token: bigint; readonly informationClass: number }>
  closed: Array<bigint>
}

const newUserCalls = (): UserCalls => ({ tokens: [], read: [], closed: [] })

const currentProcess = 0xffffffffffffffffn
const token = 0x88n

/**
 * Stand-ins for Windows' functions that read this process's account, each
 * step replaceable: whether the token is opened and read, and where the
 * record's pointer to its account leads, counted from the record's address.
 */
const userStandIns = (
  calls: UserCalls,
  steps: { readonly opened?: boolean; readonly read?: boolean; readonly accountAt?: number } = {}
): EntrySecurity.UserFunctions => {
  const addressOf = addressBook()
  return {
    kernel: {
      GetCurrentProcess: () => currentProcess,
      CloseHandle: (closed) => {
        calls.closed.push(closed)
        return 1
      }
    },
    security: {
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

/** Why `userWith` fails where the step its reason names failed. */
const failedRead = (step: string) => `the account it runs as could not be read: ${step}`

describe("EntrySecurity.userWith", () => {
  it.effect("reads the account of this process's token, and closes the token", () =>
    Effect.gen(function*() {
      const calls = newUserCalls()
      assert.strictEqual(yield* EntrySecurity.userWith(userStandIns(calls)), user)
      // TOKEN_QUERY, of this process's own handle; TOKEN_USER, of the token opened.
      assert.deepStrictEqual(calls.tokens, [{ process: currentProcess, access: 0x8 }])
      assert.deepStrictEqual(calls.read, [{ token, informationClass: 1 }])
      assert.deepStrictEqual(calls.closed, [token])
    }))

  it.effect("fails, naming it, where the token cannot be opened, and closes nothing", () =>
    Effect.gen(function*() {
      const calls = newUserCalls()
      const failed = yield* Effect.flip(EntrySecurity.userWith(userStandIns(calls, { opened: false })))
      assert.strictEqual(failed.reason, failedRead("its token could not be opened"))
      assert.deepStrictEqual(calls.read, [])
      assert.deepStrictEqual(calls.closed, [])
    }))

  it.effect("fails, naming it, where the token's account cannot be read, and closes the token", () =>
    Effect.gen(function*() {
      const calls = newUserCalls()
      const failed = yield* Effect.flip(EntrySecurity.userWith(userStandIns(calls, { read: false })))
      assert.strictEqual(failed.reason, failedRead("its token's account could not be read"))
      assert.deepStrictEqual(calls.closed, [token])
    }))

  it.effect("fails, naming it, where the record's pointer to the account leads outside it or into its own fields, and closes the token", () =>
    Effect.gen(function*() {
      for (const accountAt of [4_096, 0]) {
        const calls = newUserCalls()
        const failed = yield* Effect.flip(EntrySecurity.userWith(userStandIns(calls, { accountAt })))
        assert.strictEqual(failed.reason, failedRead("its token's record holds no valid account identifier"))
        assert.deepStrictEqual(calls.closed, [token])
      }
    }))
})
