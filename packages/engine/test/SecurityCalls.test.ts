// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as SecurityCalls from "../src/SecurityCalls.ts"
import * as Storage from "../src/Storage.ts"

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
  made: Array<{ readonly path: string; readonly attributes: Buffer }>
  tokens: Array<{ readonly process: bigint; readonly access: number }>
  read: Array<{ readonly token: bigint; readonly informationClass: number }>
  closed: Array<bigint>
  freed: Array<bigint>
  statted: Array<string>
}

const newCalls = (): Calls => ({ converted: [], made: [], tokens: [], read: [], closed: [], freed: [], statted: [] })

const descriptor = 0x7000n
const currentProcess = 0xffffffffffffffffn
const token = 0x88n
/** Where a stand-in says a TOKEN_USER record given to it is. */
const recordAt = 0x9000n

/**
 * Stand-ins for Windows' functions, each step replaceable: whether the
 * descriptor is made from its text, whether the folder is made, how `lstat`
 * ends, whether the token is opened and read, and where the record's pointer
 * to its account leads.
 */
const standIns = (
  calls: Calls,
  steps: {
    readonly converted?: boolean
    readonly made?: boolean
    readonly makeThrows?: boolean
    readonly lstat?: Error
    readonly opened?: boolean
    readonly read?: boolean
    readonly accountAt?: number
  } = {}
): SecurityCalls.SecurityFunctions => ({
  kernel: {
    CreateDirectoryW: (path, attributes) => {
      calls.made.push({ path: path.toString("utf16le"), attributes: Buffer.from(attributes) })
      if (steps.makeThrows === true) throw new Error("access violation")
      return (steps.made ?? true) ? 1 : 0
    },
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
      const at = steps.accountAt ?? 16
      assert.isAtMost(16 + account.byteLength, size)
      information.writeBigUInt64LE(recordAt + BigInt(at), 0)
      account.copy(information, 16)
      returned.writeUInt32LE(16 + account.byteLength, 0)
      return 1
    }
  },
  getRawPointer: () => recordAt,
  lstat: (path) => {
    calls.statted.push(path)
    return steps.lstat === undefined ? Promise.resolve({}) : Promise.reject(steps.lstat)
  }
})

/** An error as `node:fs/promises` fails with, of `code`. */
const systemError = (code: string) => Object.assign(new Error(`${code}: as the system says`), { code })

const list = AccessList.privateList(user)

describe("SecurityCalls.makeFolderWith", () => {
  it.effect("makes the folder by its extended path with the descriptor Windows made from the list, and frees it", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.isTrue(yield* SecurityCalls.makeFolderWith(standIns(calls), "C:\\state\\it's $HOME `x", list))
      assert.deepStrictEqual(calls.converted, [{ text: `${list}\0`, revision: 1 }])
      assert.lengthOf(calls.made, 1)
      const [made] = calls.made
      assert.strictEqual(made?.path, "\\\\?\\C:\\state\\it's $HOME `x\0")
      // SECURITY_ATTRIBUTES: its length, the descriptor, and no handle passed on to children.
      assert.strictEqual(made?.attributes.byteLength, 24)
      assert.strictEqual(made?.attributes.readUInt32LE(0), 24)
      assert.strictEqual(made?.attributes.readBigUInt64LE(8), descriptor)
      assert.strictEqual(made?.attributes.readUInt32LE(16), 0)
      assert.deepStrictEqual(calls.freed, [descriptor])
      assert.deepStrictEqual(calls.statted, [])
    }))

  it.effect("gives false, and changes nothing, where an entry of the name is there already", () =>
    Effect.gen(function*() {
      const calls = newCalls()
      assert.isFalse(yield* SecurityCalls.makeFolderWith(standIns(calls, { made: false }), "C:\\state", list))
      assert.deepStrictEqual(calls.statted, ["\\\\?\\C:\\state"])
      assert.deepStrictEqual(calls.freed, [descriptor])
    }))

  it.effect("fails where the folder was not made and nothing is there, or whether anything is cannot be read", () =>
    Effect.gen(function*() {
      const missing = yield* Effect.flip(
        SecurityCalls.makeFolderWith(
          standIns(newCalls(), { made: false, lstat: systemError("ENOENT") }),
          "C:\\a\\b",
          list
        )
      )
      assert.deepStrictEqual(
        missing,
        new SecurityCalls.SecurityCallFailed({
          path: "C:\\a\\b",
          reason: "Windows did not make it, and nothing is there"
        })
      )
      const unread = yield* Effect.flip(
        SecurityCalls.makeFolderWith(
          standIns(newCalls(), { made: false, lstat: systemError("EPERM") }),
          "C:\\a\\b",
          list
        )
      )
      assert.strictEqual(unread.path, "C:\\a\\b")
      assert.include(unread.reason, "Windows did not make it, and whether an entry is there could not be read: EPERM")
    }))

  it.effect("makes nothing where Windows does not read the list, and frees the descriptor where the making throws", () =>
    Effect.gen(function*() {
      const unread = newCalls()
      const refused = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(unread, { converted: false }), "C:\\state", "D:(nonsense")
      )
      assert.strictEqual(refused.reason, "Windows did not read its access list")
      assert.deepStrictEqual(unread.made, [])
      assert.deepStrictEqual(unread.freed, [])
      const thrown = newCalls()
      const failed = yield* Effect.flip(
        SecurityCalls.makeFolderWith(standIns(thrown, { makeThrows: true }), "C:\\x", list)
      )
      assert.include(failed.reason, "making it failed: Error: access violation")
      assert.deepStrictEqual(thrown.freed, [descriptor])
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
          assert.deepStrictEqual(readdirSync(parent), ["state"])
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ).pipe(Effect.provide(NodeServices.layer)))
})
