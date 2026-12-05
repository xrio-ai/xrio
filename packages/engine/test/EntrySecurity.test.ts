// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as EntrySecurity from "../src/EntrySecurity.ts"

/** What a stand-in for the security functions was asked to do. */
interface Calls {
  opened: Array<{ readonly path: string; readonly access: number; readonly flags: number }>
  closed: Array<bigint>
  freed: Array<bigint>
}

const handle = 0x44n
const invalid = 0xffffffffffffffffn
const descriptor = 0x7000n
const text = 0x8000n
const backupSemantics = 0x02000000

/**
 * Stand-ins for Windows' security functions, which give an entry of
 * `attributes` and `links` names whose list is `list`, with each step
 * replaceable: whether a plain open and an open with backup semantics give a
 * handle, the status of the list's read, and whether it is written as text.
 */
const standIns = (
  calls: Calls,
  list: string,
  steps: {
    readonly attributes?: number
    readonly links?: number
    readonly plain?: boolean
    readonly backup?: boolean
    readonly information?: boolean
    readonly status?: number
    readonly written?: boolean
  } = {}
): EntrySecurity.SecurityFunctions => {
  // The list as Windows writes it, with its ending zero, which the length it gives counts.
  const written = Buffer.from(`${list}\0`, "utf16le")
  return {
    kernel: {
      CreateFileW: (path, access, _share, _security, _disposition, flags) => {
        calls.opened.push({ path: path.toString("utf16le"), access, flags })
        const backup = (flags & backupSemantics) !== 0
        return (backup ? (steps.backup ?? true) : (steps.plain ?? true)) ? handle : invalid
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
      }
    },
    security: {
      GetSecurityInfo: (_handle, _type, _information, _owner, _group, _dacl, _sacl, given) => {
        if (steps.status !== undefined) return steps.status
        given.writeBigUInt64LE(descriptor, 0)
        return 0
      },
      ConvertSecurityDescriptorToStringSecurityDescriptorW: (_descriptor, _revision, _information, out, length) => {
        if (steps.written === false) return 0
        out.writeBigUInt64LE(text, 0)
        length.writeUInt32LE(written.length / 2, 0)
        return 1
      }
    },
    toBuffer: (pointer, length) => {
      assert.strictEqual(pointer, text)
      return written.subarray(0, length)
    }
  }
}

const newCalls = (): Calls => ({ opened: [], closed: [], freed: [] })

const list = "D:AI(A;ID;FA;;;SY)(XA;ID;FR;;;S-1-5-21-1-2-3-1001;(@USER.Project == \"\u00fcn\u00ef\"))"

describe("EntrySecurity.entryWith", () => {
  it.effect("reads a file's kind, names and list from one handle opened as any account opens one, and frees all", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const found = yield* EntrySecurity.entryWith(standIns(calls, list, { links: 2 }), "C:\\state\\face\u{1F600}x")
      assert.deepStrictEqual(found, { kind: "File", reparsePoint: false, links: 2, list })
      assert.deepStrictEqual(calls.opened, [{
        path: "\\\\?\\C:\\state\\face\u{1F600}x\0",
        access: 0x00020000 | 0x80,
        flags: 0x00200000
      }])
      assert.deepStrictEqual(calls.closed, [handle])
      assert.deepStrictEqual(calls.freed, [text, descriptor])
    }))

  it.effect("opens a folder with backup semantics, as Windows opens one alone, and reads a link as itself", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const steps = { plain: false, attributes: 0x10 | 0x400 }
      const found = yield* EntrySecurity.entryWith(standIns(calls, list, steps), "C:\\state")
      assert.deepStrictEqual(found, { kind: "Folder", reparsePoint: true, links: 1, list })
      assert.deepStrictEqual(calls.opened.map((open) => open.flags), [0x00200000, 0x00200000 | backupSemantics])
    }))

  it.effect("refuses a file that opens only with backup semantics, as one whose list this user may not read", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      const failed = yield* Effect.flip(
        EntrySecurity.entryWith(standIns(calls, list, { plain: false }), "C:\\state\\b")
      )
      assert.strictEqual(failed.path, "C:\\state\\b")
      assert.strictEqual(failed.reason, "this user may not read its access list")
      assert.deepStrictEqual(calls.closed, [handle])
    }))

  it.effect("gives nothing for an entry that cannot be opened, and fails at each later step, closing and freeing", () =>
    Effect.gen(function*() {
      const none = newCalls()
      assert.isUndefined(
        yield* EntrySecurity.entryWith(standIns(none, list, { plain: false, backup: false }), "C:\\x")
      )
      assert.deepStrictEqual(none.closed, [])
      for (
        const [steps, reason, freed] of [
          [{ information: false }, "its attributes could not be read", []],
          [{ status: 5 }, "Windows gave error 5 reading its access list", []],
          [{ written: false }, "its access list could not be written as text", [descriptor]]
        ] as const
      ) {
        const calls = newCalls()
        const failed = yield* Effect.flip(EntrySecurity.entryWith(standIns(calls, list, steps), "C:\\x"))
        assert.strictEqual(failed.reason, reason)
        assert.deepStrictEqual(calls.closed, [handle], reason)
        assert.deepStrictEqual(calls.freed, [...freed], reason)
      }
    }))
})

/** Runs Windows' own `icacls` with `args`. */
const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

/** Runs `script` in Windows PowerShell, given as its own text. */
const powershell = (script: string) =>
  execFileSync(
    win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, encoding: "utf8" }
  )

describe.runIf(process.platform === "win32")("EntrySecurity on Windows", () => {
  it.effect("reads each name as Windows holds it, a condition whole, and a hard link's names, from a private folder", () =>
    Effect.gen(function*() {
      const parent = mkdtempSync(join(tmpdir(), "entry-security-"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(parent, { recursive: true, force: true })))
      const folder = join(parent, "state")
      yield* AccessList.makePrivateFolder(folder)
      const identifier = yield* AccessList.user
      const own = yield* EntrySecurity.entryOf(folder)
      assert.strictEqual(own?.kind, "Folder")
      // Names outside the console's code page and outside the Basic Multilingual Plane, each read by its own path.
      for (const name of ["caf\u00e9", "\u0437\u0430\u043c\u0435\u0442\u043a\u0438", "face\u{1F600}x"]) {
        writeFileSync(join(folder, name), "x")
        const found = yield* EntrySecurity.entryOf(join(folder, name))
        assert.strictEqual(found?.kind, "File", name)
        const passed = AccessList.passedOn(AccessList.parse(own?.list ?? "")?.entries ?? [], "File")
        assert.isUndefined(
          AccessList.entryProblem(
            AccessList.parse(found?.list ?? "") ?? { entries: [], protected: true },
            passed,
            identifier
          ),
          name
        )
      }
      mkdirSync(join(folder, "sub"))
      assert.strictEqual((yield* EntrySecurity.entryOf(join(folder, "sub")))?.kind, "Folder")
      // A condition outside ASCII, set from a descriptor's text through .NET, read back whole.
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
      assert.include((yield* EntrySecurity.entryOf(conditional))?.list, `(@USER.Project == "\u00fcn\u00ef")`)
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
      assert.oneOf(refused.reason, [
        "this user may not read its access list",
        "it could not be opened to read its access list"
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
