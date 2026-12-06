// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Option, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as EntrySecurity from "../src/EntrySecurity.ts"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as FfiProcess from "./FfiProcess.ts"
import { icacls } from "./Icacls.ts"
import * as OwnerProcess from "./OwnerProcess.ts"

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

const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** A private folder's own list, as Windows keeps it. */
const privateEntries = [
  plain(0, 0x3, 0x1f01ff, user),
  plain(0, 0x3, 0x1f01ff, "S-1-5-18"),
  plain(0, 0x3, 0x20000, "S-1-3-4")
]

/** What a stand-in for the security functions was asked to do. */
interface Calls {
  opened: Array<{ readonly path: string; readonly access: number; readonly flags: number }>
  read: Array<{ readonly objectType: number; readonly information: number }>
  closed: Array<bigint>
  freed: Array<bigint>
  statted: Array<string>
  /** The handle each read of an owner and list was given. */
  securityFrom: Array<bigint>
  /** The handle of each read of a file's bytes, and how many bytes it asked for. */
  readFrom: Array<{ readonly handle: bigint; readonly length: number }>
}

const handle = 0x44n
/** The handle an open with backup semantics gives, apart from a plain open's, so that a case tells which was read. */
const backupHandle = 0x45n
const invalid = 0xffffffffffffffffn
const descriptor = 0x7000n
const ownerAt = 0x7010n
const listAt = 0x7100n
const backupSemantics = 0x02000000

/** An error as `node:fs/promises` fails with, of `code`. */
const systemError = (code: string) => Object.assign(new Error(`${code}: as the system says`), { code })

/**
 * Stand-ins for Windows' security functions, which give an entry of
 * `attributes` and `links` names, owned by `owner`, whose list is the bytes
 * `acl`, with each step replaceable: whether a plain open and an open with
 * backup semantics give a handle, the status of the read, the descriptor's
 * flags, whether the owner is there, whether reading its length throws, how
 * `lstat` ends, whether a list is given at all, and the file's bytes, which
 * each read gives at most 7 of, as a read of a file may give fewer than it
 * asks for, and whether a read of them fails.
 */
const standIns = (
  calls: Calls,
  acl: Buffer = aclBytes(privateEntries),
  steps: {
    readonly attributes?: number
    readonly links?: number
    readonly plain?: boolean
    readonly backup?: boolean
    readonly information?: boolean
    readonly status?: number
    readonly control?: number | false
    readonly owner?: Buffer | false
    readonly lengthThrows?: boolean
    readonly lstat?: Error
    readonly listPointer?: false
    readonly contents?: Buffer
    readonly readFails?: boolean
  } = {}
): EntrySecurity.EntryFunctions => {
  const owner = steps.owner === false ? undefined : (steps.owner ?? sidBytes(user))
  let at = 0
  return {
    kernel: {
      CreateFileW: (path, access, _share, _security, _disposition, flags) => {
        calls.opened.push({ path: path.toString("utf16le"), access, flags })
        const backup = (flags & backupSemantics) !== 0
        if (backup) return (steps.backup ?? true) ? backupHandle : invalid
        return (steps.plain ?? true) ? handle : invalid
      },
      CloseHandle: (closed) => {
        calls.closed.push(closed)
        return 1
      },
      LocalFree: (freed) => {
        calls.freed.push(freed)
        return 0n
      },
      GetFileInformationByHandle: (_handle, information) => {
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
  read: [],
  closed: [],
  freed: [],
  statted: [],
  securityFrom: [],
  readFrom: []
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
      // One open, for its security and attributes alone, by its extended path, a link not followed.
      assert.deepStrictEqual(calls.opened, [{
        path: "\\\\?\\C:\\state\\face\u{1F600}x\0",
        access: 0x00020000 | 0x80,
        flags: 0x00200000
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
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [0x00200000, 0x00200000 | backupSemantics])
      assert.deepStrictEqual(calls.closed, [backupHandle])
      assert.deepStrictEqual(calls.securityFrom, [backupHandle])
    }))

  it.effect("refuses a file that opens only with backup semantics, as one whose list this user may not read", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(standIns(calls, undefined, { plain: false }), "C:\\state\\b")
      )
      assert.strictEqual(failed.path, "C:\\state\\b")
      assert.strictEqual(failed.reason, "this user may not read its access list")
      assert.deepStrictEqual(calls.read, [])
      assert.deepStrictEqual(calls.closed, [backupHandle])
      // Where its bytes were asked for, the open asked to read them too, so the refusal names both.
      const withBytes = yield* Effect.flip(
        EntrySecurity.entryWith(standIns(newCalls(), undefined, { plain: false }), "C:\\state\\b", 64)
      )
      assert.strictEqual(withBytes.reason, "this user may not read it, or its access list")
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
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [0x00200000, 0x00200000 | backupSemantics])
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
  it.effect("refuses a Node without node:ffi, or without what the calls use of it, naming the release needed and this one", () =>
    Effect.gen(function*() {
      for (const module of [undefined, {}, { dlopen: "not a function" }, { dlopen: () => ({}) }]) {
        const failed = yield* Effect.flip(EntrySecurity.functionsOf("C:\\Users\\a\\state", module, "24.22.1"))
        assert.strictEqual(failed.path, "C:\\Users\\a\\state")
        assert.strictEqual(failed.reason, NodeFfi.windowsNeeds("24.22.1"))
        assert.include(failed.reason, "on Windows, xrio needs Node 26.12.1 or later, and this is Node 24.22.1")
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
      const failed = yield* Effect.flip(EntrySecurity.functionsOf("C:\\x", module, "26.13.1"))
      assert.include(failed.reason, "Windows' security functions could not be opened: Error: no such library")
    }))
})

describe.runIf(FfiProcess.hasFfi)("EntrySecurity on a Node whose node:ffi is turned off", () => {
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

describe.runIf(process.platform === "win32")("EntrySecurity on Windows", () => {
  it.effect("reads each name as Windows holds it, a conditional entry by its type alone, and a hard link's names", () =>
    Effect.gen(function*() {
      const parent = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(parent, { recursive: true, force: true })))
      const folder = join(parent, "state")
      yield* AccessList.makePrivateFolder(folder)
      const identifier = yield* AccessList.user
      const own = yield* EntrySecurity.entryOf(folder)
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
      assert.strictEqual((yield* EntrySecurity.entryOf(join(folder, "sub")))?.kind, "Folder")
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
      const read = yield* EntrySecurity.entryOf(conditional)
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
      assert.strictEqual((yield* EntrySecurity.entryOf(join(folder, "linked")))?.links, 2)
      // Nothing there.
      assert.isUndefined(yield* EntrySecurity.entryOf(join(folder, "missing")))
      // A file whose list this user and its owner are denied reading.
      const hidden = join(folder, "hidden")
      writeFileSync(hidden, "x")
      icacls(hidden, "/deny", `*${identifier}:(RC)`, "*S-1-3-4:(RC)")
      // Opened with backup semantics where this account's backup privilege is enabled, as a hosted runner's is, and
      // not opened at all where it is not.
      const refused = yield* Effect.flip(EntrySecurity.entryOf(hidden))
      assert.isTrue(
        refused.reason === "this user may not read its access list"
          || refused.reason.startsWith("it is there, but it could not be opened to read its owner and access list"),
        refused.reason
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads as a link, with no bytes, a name made a link to the very same file just before its one open", () =>
    Effect.gen(function*() {
      const folder = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
      const file = join(folder, "current.json")
      const aside = join(folder, "aside.json")
      writeFileSync(file, "{}")
      const functions = yield* EntrySecurity.functionsOf(file, NodeFfi.load(), process.versions.node)
      // Windows' own functions, with the name made a link to the very same file, moved aside, just before the open.
      let changed = false
      const wrapped: EntrySecurity.EntryFunctions = {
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
      const found = yield* EntrySecurity.entryWith(wrapped, file, 64)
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
          const own = (yield* EntrySecurity.entryOf(parent))?.owner ?? ""
          assert.isUndefined(AccessList.ownerProblemOf(own, yield* AccessList.user), own)
          const folder = join(parent, "folder")
          mkdirSync(folder)
          for (const owner of ["S-1-5-19", "S-1-5-18", "S-1-5-32-545"]) {
            icacls(folder, "/setowner", `*${owner}`)
            assert.strictEqual((yield* EntrySecurity.entryOf(folder))?.owner, owner)
          }
          const junction = join(parent, "junction")
          symlinkSync(folder, junction, "junction")
          const read = yield* EntrySecurity.entryOf(junction)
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

/** What a stand-in for the functions that read this process's account was asked to do. */
interface UserCalls {
  tokens: Array<{ readonly process: bigint; readonly access: number }>
  read: Array<{ readonly token: bigint; readonly informationClass: number }>
  closed: Array<bigint>
}

const newUserCalls = (): UserCalls => ({ tokens: [], read: [], closed: [] })

/** Where a stand-in says the descriptor's access list is. */
const daclAt = 0x7100n
/** The handle a stand-in gives on a folder it makes. */
const folderHandle = 0x99n
const currentProcess = 0xffffffffffffffffn
const token = 0x88n

/** `node:ffi`'s `getRawPointer` for a stand-in: each buffer's address is one it is given the first time it is asked for. */
const addressBook = () => {
  const buffers = new Map<bigint, Buffer>()
  return (buffer: Buffer) => {
    for (const [address, known] of buffers) if (known === buffer) return address
    const address = 0x10000n + BigInt(buffers.size) * 0x1000n
    buffers.set(address, buffer)
    return address
  }
}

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
): EntrySecurity.FolderFunctions => {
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

const list = AccessList.privateList(user)

describe("EntrySecurity.makeFolderWith", () => {
  it.effect("makes the folder by its extended path, with the descriptor Windows made from the list, and marks it through the handle the making gave", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      assert.isTrue(yield* EntrySecurity.makeFolderWith(folderStandIns(calls), "C:\\state\\it's $HOME `x", list))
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
      assert.isTrue(yield* EntrySecurity.makeFolderWith(folderStandIns(calls), "\\\\server\\share\\state", list))
      assert.strictEqual(calls.made[0]?.name, "\\??\\UNC\\server\\share\\state")
    }))

  it.effect("gives false, and sets nothing, where Windows says an entry of the name is there already", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      assert.isFalse(
        yield* EntrySecurity.makeFolderWith(folderStandIns(calls, { made: 0xc0000035 }), "C:\\state", list)
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("fails with Windows' status where the folder was not made for another reason", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.makeFolderWith(folderStandIns(calls, { made: 0xc000003a }), "C:\\a\\b", list)
      )
      assert.deepStrictEqual(
        failed,
        new EntrySecurity.SecurityCallFailed({ path: "C:\\a\\b", reason: "Windows did not make it: status 0xc000003a" })
      )
      assert.deepStrictEqual(calls.set, [])
      assert.deepStrictEqual(calls.closed, [])
    }))

  it.effect("fails with Windows' error where the made folder's list cannot be marked, and closes and frees all", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.makeFolderWith(folderStandIns(calls, { setStatus: 5 }), "C:\\state", list)
      )
      assert.deepStrictEqual(
        failed,
        new EntrySecurity.SecurityCallFailed({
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
        EntrySecurity.makeFolderWith(folderStandIns(unread, { converted: false }), "C:\\state", "D:(nonsense")
      )
      assert.strictEqual(refused.reason, "Windows did not read its access list")
      assert.deepStrictEqual(unread.made, [])
      assert.deepStrictEqual(unread.freed, [])
      // A list Windows does not give from the descriptor, or a descriptor with none, which would open the folder to
      // every account.
      for (const steps of [{ daclRead: false }, { present: false }]) {
        const noList = newFolderCalls()
        const listUnread = yield* Effect.flip(
          EntrySecurity.makeFolderWith(folderStandIns(noList, steps), "C:\\state", list)
        )
        assert.strictEqual(listUnread.reason, "Windows gave no access list from its descriptor")
        assert.deepStrictEqual(noList.made, [])
        assert.deepStrictEqual(noList.freed, [descriptor])
      }
      const thrown = newFolderCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.makeFolderWith(folderStandIns(thrown, { makeThrows: true }), "C:\\x", list)
      )
      assert.include(failed.reason, "making it failed: Error: access violation")
      assert.deepStrictEqual(thrown.freed, [descriptor])
    }))

  it.effect("refuses a path that has no extended form, making nothing", () =>
    Effect.gen(function*() {
      const calls = newFolderCalls()
      const refused = yield* Effect.flip(EntrySecurity.makeFolderWith(folderStandIns(calls), "", list))
      assert.strictEqual(refused.reason, "it is not a path Windows can make a folder at")
      assert.deepStrictEqual(calls.converted, [])
      assert.deepStrictEqual(calls.made, [])
    }))
})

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

describe.runIf(process.platform === "win32")("EntrySecurity on Windows, making a folder", () => {
  it.effect("marks the folder it made, not an entry put in its place between the making and the marking", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "entry-security-"))),
      (parent) =>
        Effect.gen(function*() {
          const folder = join(parent, "state")
          const aside = join(parent, "aside")
          const functions = yield* EntrySecurity.functionsOf(folder, NodeFfi.load(), process.versions.node)
          // Windows' own functions, with the folder made moved aside, and a folder of an ordinary list put at its
          // name, right after the making and before the marking.
          const wrapped: EntrySecurity.FolderFunctions = {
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
            yield* EntrySecurity.makeFolderWith(wrapped, folder, AccessList.privateList(yield* AccessList.user))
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
