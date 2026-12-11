// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { AccessList, WindowsEntryCalls } from "@xrio-dev/engine"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { Cause, Effect, Exit, Fiber, FileSystem, Result, Schema, Sink, Stdio, Stream } from "effect"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { dirname, isAbsolute, join, win32 } from "node:path"
import { EngineKey, makeEngineKey } from "xrio-contract"
import { Exit as XrioExit, exitCodes, usageError } from "../src/ExitCode.ts"
import {
  type Files,
  keptPrivate,
  KeyFiles,
  leftWords,
  newKeyIn,
  nodeFiles,
  reportOf,
  writeKeyToNewFile
} from "../src/KeyCommand.ts"
import { type OwnLine, printableLine, warn } from "../src/Output.ts"
import * as PrivateFile from "../src/PrivateFile.ts"
import { underUmask } from "./Umask.ts"
import { xrio } from "./Xrio.ts"

const isEngineKey = Schema.is(EngineKey)

/**
 * Whether this is Windows, which keeps no mode and has no umask, where a
 * path's folders are judged by their access lists rather than by the rule of
 * modes, owners' user ids and symbolic links Linux and macOS have
 * (`FolderLookup`), and a name may hold neither a quote nor a colon.
 */
const onWindows = process.platform === "win32"

/** The key `xrio key new` wrote to `path`: the file's one line, without its line break. */
const keyIn = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readFileString(path)).pipe(
    Effect.map((text) => {
      assert.isTrue(text.endsWith("\n"), "the file ends with a line break")
      return text.slice(0, -1)
    })
  )

/**
 * A folder of the test's own at `path`, with any folder above it the call
 * makes, each of mode `0755` whatever the umask: one that leaves a new
 * folder writable by its group, as `002` does, would have it refused. On
 * Windows, which keeps no mode, the folders alone, as the path's spelling
 * there, `/` or `\`, need not be the one `mkdirSync` gives back.
 */
const ownFolder = (path: string) => {
  const made = mkdirSync(path, { recursive: true })
  if (made === undefined || process.platform === "win32") return
  for (let at = path;; at = dirname(at)) {
    chmodSync(at, 0o755)
    if (at === made) break
  }
}

/** Node's own file system calls, but `path` read as another user's, as it would be in their home or their link. */
const asAnothers = (path: string): Files => ({
  ...nodeFiles,
  lstat: async (looked) => {
    const info = await nodeFiles.lstat(looked)
    return looked === path ? Object.assign(Object.create(info), { uid: 54_321n, mode: info.mode }) : info
  }
})

/** `line` as it reads before it is cleaned or escaped, each path in its place. */
const ownLineText = (line: OwnLine): string =>
  typeof line === "string" ? line : line.map((part) => typeof part === "string" ? part : part.path).join("")

/** `report`'s lines as they read before they are written, each path in its place. */
const asText = (report: ReturnType<typeof reportOf>) => ({
  ...report,
  message: ownLineText(report.message),
  leftLine: report.leftLine === undefined ? undefined : ownLineText(report.leftLine)
})

/** A failure of a file system call, with its error code, as Node gives one. */
const failure = (code: string) => Object.assign(new Error(code), { code })

/** `handle`'s methods, bound to it, for a test to replace one of. */
const bound = (handle: Awaited<ReturnType<Files["open"]>>) => ({
  chmod: (mode: number) => handle.chmod(mode),
  stat: (options: { readonly bigint: true }) => handle.stat(options),
  writeFile: (data: string) => handle.writeFile(data),
  sync: () => handle.sync(),
  close: () => handle.close()
})

/** The kind of a writing's failure, and the reason it gives, as its line tells it: none for one that wrote the key. */
const failureOf = (outcome: Result.Result<void, { readonly _tag: string; readonly reason?: string }>) =>
  Result.isFailure(outcome) ? { kind: outcome.failure._tag, reason: outcome.failure.reason } : undefined

/** Node's own file system calls, but a removal that fails, and, for `"write"`, a write that finds the disk full. */
const refusing = (fails: "write" | "none"): Files => ({
  ...nodeFiles,
  open: async (path, flags, mode) => {
    const handle = await nodeFiles.open(path, flags, mode)
    return fails === "write"
      ? { ...bound(handle), writeFile: () => Promise.reject(failure("ENOSPC")) }
      : bound(handle)
  },
  unlink: () => Promise.reject(failure("EACCES")),
  rmdir: () => Promise.reject(failure("ENOTEMPTY"))
})

/** A step a test's file system call waits at: `reached` once it is there, and it goes on once `passed` is. */
const gate = () => {
  let reached!: () => void
  const atStep = new Promise<void>((resolve) => (reached = resolve))
  let pass!: () => void
  const passed = new Promise<void>((resolve) => (pass = resolve))
  return { reached: () => reached(), atStep, passed, pass: () => pass() }
}

/** `effect`, interrupted once it reaches `gated`'s step, which goes on after, and run until it ends: how it ended. */
const interruptedAt = <A, E, R>(gated: ReturnType<typeof gate>, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const running = yield* Effect.forkChild(effect)
    yield* Effect.promise(() => gated.atStep)
    // Interrupted at once, before the step goes on, so that the interruption is there as it does.
    running.interruptUnsafe()
    gated.pass()
    return yield* Fiber.await(running)
  })

/** Whether `exit` is an interruption's alone. */
const interruptedOnly = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)

/** Standard error, collected: what was told to it so far, and the layer that collects it. */
const collectingStderr = () => {
  let told = ""
  const layer = Stdio.layerTest({
    stdout: () => Sink.drain,
    stderr: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          told += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        })
      ),
    stdin: Stream.empty
  })
  return { layer, told: () => told }
}

/** A new folder of the test's own, removed with its scope, named as the file system resolves it. */
const folder = Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()).pipe(
  Effect.map((made) => realpathSync(made))
)

describe("xrio key new", () => {
  it.effect("writes a new Engine's key to a new file of mode 0600, and shows none of it, in its log either", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const path = join(scratch, "clients.key")
      const ran = yield* xrio(["key", "new", path, "--log-level", "debug"])
      assert.strictEqual(ran.code, 0, ran.stderr)
      const key = yield* keyIn(path)
      assert.isTrue(isEngineKey(key), key.length.toString())
      // Windows keeps no mode: its access list is read in the Windows cases.
      if (!onWindows) assert.strictEqual(statSync(path).mode & 0o777, 0o600)
      assert.strictEqual(ran.stdout, "")
      // As the system resolves it: on macOS the temporary folder is behind a link.
      assert.include(
        ran.stderr,
        printableLine(
          `xrio: a new key is in ${
            join(realpathSync(scratch), "clients.key")
          }, ${keptPrivate}; it is written nowhere else`
        )
      )
      // None of the key, not even the half of it a line could hold, is on standard error, the log's lines among it.
      for (const part of [key, key.slice(0, 22), key.slice(21)]) assert.notInclude(ran.stderr, part)
      // The file it was written to first is gone: the one file there is the key's.
      assert.deepStrictEqual(readdirSync(scratch), ["clients.key"])
      // Each run makes a key of its own.
      const other = join(scratch, "other.key")
      assert.strictEqual((yield* xrio(["key", "new", other])).code, 0)
      assert.notStrictEqual(yield* keyIn(other), key)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows has no umask, and keeps no mode.
  it.effect.skipIf(onWindows)(
    "makes the file 0600 under a umask that would leave it less",
    () =>
      Effect.gen(function*() {
        const path = `${yield* folder}/clients.key`
        // Created under it, the file would be 0400, which its owner cannot write. The writer alone runs under it:
        // the command's own setup writes files of its own, which the umask would keep it from.
        const { left, outcome } = yield* underUmask(0o277, writeKeyToNewFile(path, makeEngineKey()))
        assert.isUndefined(failureOf(outcome))
        assert.isUndefined(left)
        assert.strictEqual(statSync(path).mode & 0o777, 0o600)
        assert.isTrue(isEngineKey(yield* keyIn(path)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a path that reads as a URL with a user and a query, and writes none of them on standard error", () =>
    Effect.gen(function*() {
      // Starts as a drive's path does on Windows, where a path `xrio` holds may be written whole: this one is not.
      const ran = yield* xrio(["key", "new", "C://reader@example.invalid/key?token=fake#sample"])
      assert.notStrictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.include(ran.stderr, "xrio: ")
      for (const secret of ["reader", "token", "fake", "sample"]) assert.notInclude(ran.stderr, secret)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a path that is taken, by a file or a symbolic link, even one to nothing, and changes nothing", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const file = join(scratch, "clients.key")
      writeFileSync(file, "a key kept\n", { mode: 0o644 })
      const ran = yield* xrio(["key", "new", file])
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.include(
        ran.stderr,
        printableLine(`xrio: ${file} is taken: xrio key new writes a new file only, and changed nothing there`)
      )
      assert.strictEqual(yield* (yield* FileSystem.FileSystem).readFileString(file), "a key kept\n")
      // A symbolic link needs a privilege on Windows, which keeps no mode: the file alone is tried there.
      if (onWindows) return
      assert.strictEqual(statSync(file).mode & 0o777, 0o644)

      // A link to nothing: nothing is written through it, and what it names is still not there.
      const missing = `${scratch}/missing`
      const toNothing = `${scratch}/to-nothing.key`
      symlinkSync(missing, toNothing)
      assert.strictEqual((yield* xrio(["key", "new", toNothing])).code, usageError)
      assert.isTrue(lstatSync(toNothing).isSymbolicLink())
      assert.isFalse(existsSync(missing))

      // A link to a file: the file is as it was.
      const target = `${scratch}/target`
      writeFileSync(target, "")
      const toFile = `${scratch}/to-file.key`
      symlinkSync(target, toFile)
      assert.strictEqual((yield* xrio(["key", "new", toFile])).code, usageError)
      assert.isTrue(lstatSync(toFile).isSymbolicLink())
      assert.strictEqual(yield* (yield* FileSystem.FileSystem).readFileString(target), "")
      // Nothing but what the test put there is left.
      assert.deepStrictEqual(readdirSync(scratch).toSorted(), [
        "clients.key",
        "target",
        "to-file.key",
        "to-nothing.key"
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("ends with code 1 and leaves nothing where the file cannot be written, a path through a folder not there among them", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // Windows reads `..` by its text, so that the second names a file in `scratch`, which it writes.
      const paths = [
        join(scratch, "missing", "clients.key"),
        ...(onWindows ? [] : [`${scratch}/missing/../clients.key`])
      ]
      for (const path of paths) {
        const ran = yield* xrio(["key", "new", path])
        assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.include(
          ran.stderr,
          printableLine(`xrio: no key written to ${path}: a folder on its path does not exist; nothing is put there`)
        )
      }
      // `..` after a folder that is not there is not taken out: nothing was written to the folder above it.
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows refuses a quote in a name, and reads a backslash as a separator.
  it.effect.skipIf(onWindows)(
    "names a file whose name holds a quote and a backslash as every message of xrio's does, escaped once",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        const name = `say "hi" a\\b c\\u.key`
        const ran = yield* xrio(["key", "new", `${scratch}/${name}`])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.isTrue(isEngineKey(yield* keyIn(`${scratch}/${name}`)))
        // The terminal shows the backslash before a `u` doubled, where the text of an escape would follow it, the one
        // before a `b` as it is, and nothing else changed.
        const shown = `${realpathSync(scratch)}/say "hi" a\\b c\\\\u.key`
        assert.include(ran.stderr, `a new key is in ${shown}, of mode 0600`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("writes a file whose name is as long as a name may be", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // 255 bytes, the most a name may hold on the usual file systems: the staged file's name is its own, shorter.
      const long = join(scratch, "k".repeat(255))
      const ran = yield* xrio(["key", "new", long])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.isTrue(isEngineKey(yield* keyIn(long)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A path through a symbolic link, which Windows' walk refuses rather than follows.
  it.effect.skipIf(onWindows)(
    "writes a file through a folder behind a link",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // Named as the file system resolves it, the link's folder in place of the link.
        ownFolder(`${scratch}/real`)
        symlinkSync(`${scratch}/real`, `${scratch}/via`)
        const linked = yield* xrio(["key", "new", `${scratch}/via/clients.key`])
        assert.strictEqual(linked.code, 0, linked.stderr)
        assert.include(linked.stderr, `a new key is in ${realpathSync(scratch)}/real/clients.key, of mode 0600`)
        assert.deepStrictEqual(readdirSync(`${scratch}/real`), ["clients.key"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // As root, a folder of mode 0500 is one this user may write in: the case is not there to test. Windows keeps no mode.
  it.effect.skipIf(process.getuid?.() === 0 || onWindows)(
    "refuses a path that is taken as taken in a folder this user may not write in",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        const locked = `${scratch}/locked`
        ownFolder(locked)
        writeFileSync(`${locked}/clients.key`, "a key kept\n")
        chmodSync(locked, 0o500)
        const ran = yield* xrio(["key", "new", `${locked}/clients.key`]).pipe(
          Effect.ensuring(Effect.sync(() => chmodSync(locked, 0o700)))
        )
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.include(ran.stderr, "is taken")
        assert.deepStrictEqual(readdirSync(locked), ["clients.key"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("ends with its own code though standard error refuses its line, 0 once the key is written and 2 for a path taken", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const ran = yield* xrio(["key", "new", join(scratch, "clients.key")], { failingStderr: true })
      assert.strictEqual(ran.code, 0)
      assert.isTrue(isEngineKey(yield* keyIn(join(scratch, "clients.key"))))
      assert.deepStrictEqual(readdirSync(scratch), ["clients.key"])
      const taken = yield* xrio(["key", "new", join(scratch, "clients.key")], { failingStderr: true })
      assert.strictEqual(taken.code, usageError)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses the key when its file's close fails, and leaves nothing", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const files: Files = {
        ...nodeFiles,
        open: async (path, flags, mode) => {
          const handle = await nodeFiles.open(path, flags, mode)
          return { ...bound(handle), close: () => handle.close().then(() => Promise.reject(failure("EIO"))) }
        }
      }
      const { left, outcome } = yield* writeKeyToNewFile(join(scratch, "clients.key"), makeEngineKey(), files)
      assert.deepStrictEqual(failureOf(outcome), { kind: "KeyNotWritten", reason: "the close failed (EIO)" })
      assert.isUndefined(left)
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows keeps no mode: there the file's access list is judged in its place, in the Windows cases.
  it.effect.skipIf(onWindows)(
    "refuses a mode other than 0600 before any of the key is written, a special bit set among them",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // A file system that keeps a mode of its own, 0644 or 0600 with the set-user-ID or sticky bit, and a removal
        // that fails, so that what was written stays to read. The permission bits are set on the file itself; a special
        // bit is reported by the handle's stat alone, since macOS refuses a sticky bit on a file to a user not root.
        for (const [kept, told] of [[0o644, "0644"], [0o4600, "4600"], [0o1600, "1600"]] as const) {
          const files: Files = {
            ...refusing("none"),
            open: async (path, flags, mode) => {
              const handle = await nodeFiles.open(path, flags, mode)
              return {
                ...bound(handle),
                chmod: () => handle.chmod(kept & 0o777),
                stat: async (options) => {
                  const stats = await handle.stat(options)
                  stats.mode = (stats.mode & ~0o7777n) | BigInt(kept)
                  return stats
                }
              }
            }
          }
          const { left, outcome } = yield* writeKeyToNewFile(`${scratch}/clients-${told}.key`, makeEngineKey(), files)
          assert.deepStrictEqual(failureOf(outcome), {
            kind: "KeyNotWritten",
            reason: `its file system leaves it mode ${told}, not 0600`
          })
          assert.strictEqual(left?.file, "none of the key")
          assert.strictEqual(readFileSync(`${left?.folder}/key`, "utf8"), "")
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a path taken between its first check and the link, and one linked in place of the new key", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // Another file is put at the target just before the link.
      const taken = join(scratch, "taken.key")
      const takenFirst: Files = {
        ...nodeFiles,
        link: (existing, linked) => {
          writeFileSync(linked, "a key kept\n")
          return nodeFiles.link(existing, linked)
        }
      }
      const raced = yield* writeKeyToNewFile(taken, makeEngineKey(), takenFirst)
      assert.strictEqual(failureOf(raced.outcome)?.kind, "PathTaken")
      assert.strictEqual(readFileSync(taken, "utf8"), "a key kept\n")
      assert.deepStrictEqual(readdirSync(scratch), ["taken.key"])
      // The target read back after the link is another file than the one the key was written to.
      const other = join(scratch, "other")
      writeFileSync(other, "")
      const swapped = join(scratch, "swapped.key")
      let reads = 0
      const readsOther: Files = {
        ...nodeFiles,
        lstat: (path) => {
          if (path !== swapped) return nodeFiles.lstat(path)
          reads += 1
          return reads === 1 ? nodeFiles.lstat(path) : nodeFiles.lstat(other)
        }
      }
      const checked = yield* writeKeyToNewFile(swapped, makeEngineKey(), readsOther)
      assert.deepStrictEqual(failureOf(checked.outcome), {
        kind: "KeyNotChecked",
        reason: "what is there is not the file the key was written to"
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // A folder's write bits and sticky bit, which Windows does not keep: its access list is judged there.
  it.effect.skipIf(onWindows)(
    "refuses a path through a folder any user may change the entries of without the sticky bit, and takes one with it",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        const open = `${scratch}/open`
        ownFolder(open)
        chmodSync(open, 0o777)
        // The target's folder, and a folder of the user's own inside it: either way the path goes through it.
        ownFolder(`${open}/mine`)
        for (const target of [`${open}/clients.key`, `${open}/mine/clients.key`]) {
          const refused = yield* writeKeyToNewFile(target, makeEngineKey())
          assert.deepStrictEqual(failureOf(refused.outcome), {
            kind: "KeyNotWritten",
            reason: `${open} has the write bit set for any user: write the key in a folder only you can change`
          }, target)
        }
        assert.deepStrictEqual(readdirSync(open), ["mine"])
        // A folder its group may write in: another member could rename what is in it, so it is refused too.
        const grouped = `${scratch}/grouped`
        ownFolder(grouped)
        chmodSync(grouped, 0o775)
        const byGroup = yield* writeKeyToNewFile(`${grouped}/clients.key`, makeEngineKey())
        assert.deepStrictEqual(failureOf(byGroup.outcome), {
          kind: "KeyNotWritten",
          reason:
            `${grouped} has its group's write bit set, and its group may hold another user: write the key in a folder only you can change, such as one after chmod g-w`
        })
        assert.deepStrictEqual(readdirSync(grouped), [])
        chmodSync(grouped, 0o1775)
        assert.isUndefined(failureOf((yield* writeKeyToNewFile(`${grouped}/clients.key`, makeEngineKey())).outcome))
        // With the sticky bit, where only the folder's owner and root may rename another's entries, and the owner is
        // this user.
        chmodSync(open, 0o1777)
        const written = yield* writeKeyToNewFile(`${open}/mine/clients.key`, makeEngineKey())
        assert.isUndefined(failureOf(written.outcome))
        assert.deepStrictEqual(readdirSync(`${open}/mine`), ["clients.key"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(process.geteuid === undefined)(
    "refuses a path through a folder another user owns, who may rename its entries",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // The target's folder read as another user's, as it would be in their home.
        const others = asAnothers(scratch)
        const refused = yield* writeKeyToNewFile(`${scratch}/clients.key`, makeEngineKey(), others)
        assert.deepStrictEqual(failureOf(refused.outcome), {
          kind: "KeyNotWritten",
          reason:
            `${scratch} is another user's, who may change its entries: write the key in a folder only you can change`
        })
        assert.deepStrictEqual(readdirSync(scratch), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("tells a read back that fails, a link denied and a removal that finds its file gone, each as it is", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // The target read back after the link fails.
      const unread = join(scratch, "unread.key")
      let reads = 0
      const readBack = yield* writeKeyToNewFile(unread, makeEngineKey(), {
        ...nodeFiles,
        lstat: (path) => {
          if (path !== unread) return nodeFiles.lstat(path)
          reads += 1
          return reads === 1 ? nodeFiles.lstat(path) : Promise.reject(failure("EIO"))
        }
      })
      assert.deepStrictEqual(failureOf(readBack.outcome), {
        kind: "KeyNotChecked",
        reason: "it could not be read back (EIO)"
      })
      // The link denied by a policy.
      const denied = yield* writeKeyToNewFile(join(scratch, "denied.key"), makeEngineKey(), {
        ...nodeFiles,
        link: () => Promise.reject(failure("EPERM"))
      })
      assert.deepStrictEqual(failureOf(denied.outcome), {
        kind: "KeyNotWritten",
        reason: "the link into place was denied (EPERM), as by a file system that cannot link a file, or a policy"
      })
      assert.isUndefined(denied.left)
      // A removal that finds its file already gone leaves nothing to tell.
      const gone = yield* writeKeyToNewFile(join(scratch, "gone.key"), makeEngineKey(), {
        ...nodeFiles,
        unlink: (path) => nodeFiles.unlink(path).then(() => Promise.reject(failure("ENOENT")))
      })
      assert.isUndefined(failureOf(gone.outcome))
      assert.isUndefined(gone.left)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("ends with the code of how the writing ended, with 1 for anything left beside the target", () =>
    Effect.gen(function*() {
      const left = { folder: "/home/me/.xrio-Ab12Cd", file: "the key" } as const
      const done = Result.succeed(undefined)
      // A taken path's outcome, as the writer gives it.
      const scratch = yield* folder
      writeFileSync(join(scratch, "k"), "a key kept\n")
      const { outcome: taken } = yield* writeKeyToNewFile(join(scratch, "k"), makeEngineKey())
      assert.strictEqual(reportOf({ outcome: done, left: undefined }, "k", "/home/me/k").code, 0)
      assert.deepStrictEqual(asText(reportOf({ outcome: done, left }, "k", "/home/me/k")), {
        message: `a new key is in /home/me/k, ${keptPrivate}`,
        leftLine: `a copy of the new key is left in ${join(left.folder, "key")}: remove it and its folder`,
        code: exitCodes.internal
      })
      assert.strictEqual(reportOf({ outcome: taken, left: undefined }, "k", "k").code, usageError)
      assert.strictEqual(reportOf({ outcome: taken, left }, "k", "k").code, exitCodes.internal)
      // A file not written, and one linked that may not hold the key, each with its line.
      const notWritten = yield* writeKeyToNewFile(join(scratch, "full.key"), makeEngineKey(), refusing("write"))
      assert.deepStrictEqual(
        asText(reportOf({ outcome: notWritten.outcome, left: undefined }, "full.key", "full.key")),
        {
          message:
            "no key written to full.key: its file system, or this user's share of it, is full; nothing is put there",
          leftLine: undefined,
          code: exitCodes.internal
        }
      )
      let reads = 0
      const notChecked = yield* writeKeyToNewFile(join(scratch, "unread.key"), makeEngineKey(), {
        ...nodeFiles,
        lstat: (path) => {
          if (path !== join(scratch, "unread.key")) return nodeFiles.lstat(path)
          reads += 1
          return reads === 1 ? nodeFiles.lstat(path) : Promise.reject(failure("EIO"))
        }
      })
      assert.deepStrictEqual(
        asText(reportOf({ outcome: notChecked.outcome, left: undefined }, "unread.key", "unread.key")),
        {
          message: "unread.key may not hold the new key: it could not be read back (EIO); remove it, and run xrio key "
            + "new again",
          leftLine: undefined,
          code: exitCodes.internal
        }
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("starts each run of one writing with nothing left of the run before it", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // One effect, run twice: the first leaves its copy, the second finds the path taken and leaves nothing.
      const writing = writeKeyToNewFile(join(scratch, "clients.key"), makeEngineKey(), refusing("none"))
      const first = yield* writing
      assert.strictEqual(first.left?.file, "the key")
      const second = yield* writing
      assert.strictEqual(failureOf(second.outcome)?.kind, "PathTaken")
      assert.isUndefined(second.left)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("removes what it made when interrupted while its file opens", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const gated = gate()
      // The open finishes after the interruption: the file it made must still be removed.
      let opened = false
      const removed: Array<string> = []
      const files: Files = {
        ...nodeFiles,
        open: async (path, flags, mode) => {
          gated.reached()
          await gated.passed
          const handle = await nodeFiles.open(path, flags, mode)
          opened = true
          return handle
        },
        unlink: (path) => {
          removed.push(path)
          return nodeFiles.unlink(path)
        }
      }
      yield* interruptedAt(gated, writeKeyToNewFile(join(scratch, "clients.key"), makeEngineKey(), files))
      assert.isTrue(opened)
      assert.lengthOf(removed, 1)
      assert.match(removed[0] ?? "", /[/\\]\.xrio-[^/\\]+[/\\]key$/)
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("finishes a link begun when interrupted, its check included", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const target = join(scratch, "clients.key")
      const gated = gate()
      // The reads of the target, the first check's and, after the link, the link's check's.
      let reads = 0
      const files: Files = {
        ...nodeFiles,
        lstat: (path) => {
          if (path === target) reads += 1
          return nodeFiles.lstat(path)
        },
        link: async (existing, linked) => {
          gated.reached()
          await gated.passed
          return nodeFiles.link(existing, linked)
        }
      }
      const stderr = collectingStderr()
      const ended = yield* interruptedAt(
        gated,
        newKeyIn(target).pipe(Effect.provideService(KeyFiles, files), Effect.provide(stderr.layer))
      )
      assert.isTrue(interruptedOnly(ended))
      assert.deepStrictEqual(readdirSync(scratch), ["clients.key"])
      assert.isTrue(isEngineKey(yield* keyIn(target)))
      assert.strictEqual(reads, 2, "the link's check ran after the interruption")
      assert.strictEqual(
        stderr.told(),
        printableLine(`xrio: a new key is in ${target}, ${keptPrivate}; it is written nowhere else`) + "\n"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("tells what it could not remove when interrupted, its cleanup's included, with the key once it is in place", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // The folders of the runs told so far.
      const seen = new Set<string>()
      for (const at of ["write", "unlink"] as const) {
        const target = join(scratch, `${at}.key`)
        const gated = gate()
        const waits = async () => {
          gated.reached()
          await gated.passed
        }
        // Interrupted as the key is written, before the link, or as the removal after the link waits; either way the
        // removal fails, and the copy left is told here.
        const files: Files = at === "write"
          ? {
            ...refusing("none"),
            open: async (path, flags, mode) => {
              const handle = await nodeFiles.open(path, flags, mode)
              return { ...bound(handle), writeFile: (data) => waits().then(() => handle.writeFile(data)) }
            }
          }
          : { ...refusing("none"), unlink: () => waits().then(() => Promise.reject(failure("EACCES"))) }
        const stderr = collectingStderr()
        const ended = yield* interruptedAt(
          gated,
          newKeyIn(target).pipe(Effect.provideService(KeyFiles, files), Effect.provide(stderr.layer))
        )
        assert.isTrue(interruptedOnly(ended), at)
        const made = readdirSync(scratch).find((name) => name.startsWith(".xrio-") && !seen.has(name))
        seen.add(made ?? "")
        const copy = join(scratch, made ?? "", "key")
        assert.strictEqual(
          stderr.told(),
          printableLine(
            at === "write"
              ? `xrio: a file that may hold part of the new key is left in ${copy}: remove it and its folder`
              : `xrio: a new key is in ${target}, ${keptPrivate}`
          ) + "\n"
            + (at === "write"
              ? ""
              : printableLine(`xrio: a copy of the new key is left in ${copy}: remove it and its folder`) + "\n"),
          at
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names a leftover file on Windows by its folder joined with a backslash, so that a path with a # stays whole", () =>
    Effect.gen(function*() {
      const own = "C:\\Keys#2026\\.xrio-0a1b"
      for (const file of ["the key", "part of the key", "none of the key"] as const) {
        const stderr = collectingStderr()
        yield* warn(leftWords({ folder: own, file }, "win32") ?? "").pipe(Effect.provide(stderr.layer))
        assert.include(stderr.told(), ` ${printableLine(`${own}\\key`)}: remove it and its folder\n`, file)
      }
      const stderr = collectingStderr()
      yield* warn(leftWords({ folder: own, file: undefined }, "win32") ?? "").pipe(Effect.provide(stderr.layer))
      assert.strictEqual(stderr.told(), `xrio: an empty folder is left in ${printableLine(own)}: remove it\n`)
    }))

  it.effect("gives what it could not remove, the file with its folder and how much of the key it holds", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const written = yield* writeKeyToNewFile(join(scratch, "written.key"), makeEngineKey(), refusing("none"))
      assert.isUndefined(failureOf(written.outcome))
      assert.strictEqual(written.left?.file, "the key")
      const copy = join(written.left?.folder ?? "", "key")
      assert.isTrue(isEngineKey(yield* keyIn(copy)))
      assert.strictEqual(
        ownLineText(leftWords(written.left) ?? ""),
        `a copy of the new key is left in ${copy}: remove it and its folder`
      )
      const cut = yield* writeKeyToNewFile(join(scratch, "cut.key"), makeEngineKey(), refusing("write"))
      assert.deepStrictEqual(failureOf(cut.outcome), {
        kind: "KeyNotWritten",
        reason: "its file system, or this user's share of it, is full"
      })
      assert.strictEqual(cut.left?.file, "part of the key")
      // A folder that stays with its file removed is empty, and told so.
      assert.strictEqual(
        ownLineText(leftWords({ folder: join(scratch, ".xrio-x"), file: undefined }) ?? ""),
        `an empty folder is left in ${join(scratch, ".xrio-x")}: remove it`
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows refuses a colon and a question mark in a name.
  it.effect.skipIf(onWindows)(
    "tells what it left beside the target on a line of its own, which the cut of a URL's query in the path's line keeps",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // A path that reads as a URL with a query, `http:/local/clients?old.key`, whose line `xrio`'s output cuts from
        // the `?` to its end; the removal after the link fails, so that a copy of the key stays.
        ownFolder(`${scratch}/http:`)
        ownFolder(`${scratch}/http:/local`)
        const target = `${scratch}/http:/local/clients?old.key`
        const stderr = collectingStderr()
        const ended = yield* Effect.exit(
          newKeyIn(target).pipe(Effect.provideService(KeyFiles, refusing("none")), Effect.provide(stderr.layer))
        )
        assert.deepStrictEqual(
          Exit.isFailure(ended) ? Cause.squash(ended.cause) : undefined,
          new XrioExit({ code: exitCodes.internal })
        )
        const made = readdirSync(`${scratch}/http:/local`).find((name) => name.startsWith(".xrio-"))
        const [pathLine, leftLine, ...rest] = stderr.told().split("\n")
        assert.match(pathLine ?? "", /^xrio: a new key is in /)
        assert.notInclude(pathLine ?? "", "old.key")
        assert.deepStrictEqual([leftLine, rest], [
          `xrio: a copy of the new key is left in ${scratch}/http:/local/${made}/key: remove it and its folder`,
          [""]
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Symbolic links and write bits, which Windows' walk neither follows nor reads: its own cases are below.
  it.effect.skipIf(onWindows)(
    "follows a path as the file system looks it up, a link followed by .. included, and checks every folder on the way",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // `via/..` is `real`, where the link leads, not `scratch`: a `keys` beside `via`, open to anyone, is not on the way.
        ownFolder(`${scratch}/real/inner`)
        ownFolder(`${scratch}/real/keys`)
        ownFolder(`${scratch}/keys`)
        chmodSync(`${scratch}/keys`, 0o777)
        symlinkSync("real/inner", `${scratch}/via`)
        const through = yield* writeKeyToNewFile(`${scratch}/via/../keys/clients.key`, makeEngineKey())
        assert.isUndefined(failureOf(through.outcome))
        assert.deepStrictEqual(readdirSync(`${scratch}/real/keys`), ["clients.key"])
        assert.deepStrictEqual(readdirSync(`${scratch}/keys`), [])
        // A link to a link through a folder open to anyone, which could change where the second leads.
        ownFolder(`${scratch}/protected`)
        ownFolder(`${scratch}/shared`)
        chmodSync(`${scratch}/shared`, 0o777)
        symlinkSync("../protected", `${scratch}/shared/hop`)
        symlinkSync("shared/hop", `${scratch}/alias`)
        const chained = yield* writeKeyToNewFile(`${scratch}/alias/clients.key`, makeEngineKey())
        assert.deepStrictEqual(failureOf(chained.outcome), {
          kind: "KeyNotWritten",
          reason: `${scratch}/shared has the write bit set for any user: write the key in a folder only you can change`
        })
        assert.deepStrictEqual(readdirSync(`${scratch}/protected`), [])
        // Links that lead to each other, a file on the way, and a path that names a folder.
        symlinkSync("loop-b", `${scratch}/loop-a`)
        symlinkSync("loop-a", `${scratch}/loop-b`)
        writeFileSync(`${scratch}/file`, "")
        for (
          const [target, reason] of [
            [`${scratch}/loop-a/clients.key`, "its path goes through too many symbolic links"],
            [`${scratch}/file/clients.key`, "a part of its path is not a folder"],
            [`${scratch}/new/`, "its path names a folder: name a file"]
          ] as const
        ) {
          const refused = yield* writeKeyToNewFile(target, makeEngineKey())
          assert.deepStrictEqual(failureOf(refused.outcome), { kind: "KeyNotWritten", reason }, target)
        }
        assert.isFalse(existsSync(`${scratch}/new`))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // The lookup's lstat of the target's folder, which Windows' walk does not make: it reads each folder on the worker.
  it.effect.skipIf(onWindows)(
    "stops when interrupted as it looks the path up, and writes and tells nothing",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        const gated = gate()
        // The lookup's step into the target's folder, after the first check of the target.
        const files: Files = {
          ...nodeFiles,
          lstat: async (path) => {
            if (path === scratch) {
              gated.reached()
              await gated.passed
            }
            return nodeFiles.lstat(path)
          }
        }
        const stderr = collectingStderr()
        const ended = yield* interruptedAt(
          gated,
          newKeyIn(`${scratch}/clients.key`).pipe(Effect.provideService(KeyFiles, files), Effect.provide(stderr.layer))
        )
        assert.isTrue(interruptedOnly(ended))
        assert.deepStrictEqual(readdirSync(scratch), [])
        assert.strictEqual(stderr.told(), "")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Symbolic links on the path, which Windows' walk refuses rather than follows.
  it.effect.skipIf(onWindows)(
    "names the key where it was linked, though a link on its path changes, and when interrupted as it links",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // Through a link, so that the path as given is not where the key goes.
        ownFolder(`${scratch}/real`)
        ownFolder(`${scratch}/other`)
        writeFileSync(`${scratch}/other/changed.key`, "a key kept\n")
        symlinkSync("real", `${scratch}/via`)
        // Interrupted as it links: the line names the key where it was linked.
        const gated = gate()
        const gatedFiles: Files = {
          ...nodeFiles,
          link: async (existing, linked) => {
            gated.reached()
            await gated.passed
            return nodeFiles.link(existing, linked)
          }
        }
        const stderr = collectingStderr()
        const ended = yield* interruptedAt(
          gated,
          newKeyIn(`${scratch}/via/link.key`).pipe(
            Effect.provideService(KeyFiles, gatedFiles),
            Effect.provide(stderr.layer)
          )
        )
        assert.isTrue(interruptedOnly(ended))
        assert.strictEqual(
          stderr.told(),
          `xrio: a new key is in ${scratch}/real/link.key, of mode 0600; it is written nowhere else\n`
        )
        // The link turned to another folder, which holds a file of that name, after the lookup and before the link:
        // the key goes where the lookup reached, and the line names it there, not the other folder's file.
        const turning: Files = {
          ...nodeFiles,
          link: (existing, linked) => {
            unlinkSync(`${scratch}/via`)
            symlinkSync("other", `${scratch}/via`)
            return nodeFiles.link(existing, linked)
          }
        }
        const turned = collectingStderr()
        yield* newKeyIn(`${scratch}/via/changed.key`).pipe(
          Effect.provideService(KeyFiles, turning),
          Effect.provide(turned.layer)
        )
        assert.strictEqual(
          turned.told(),
          `xrio: a new key is in ${scratch}/real/changed.key, of mode 0600; it is written nowhere else\n`
        )
        assert.isTrue(isEngineKey(yield* keyIn(`${scratch}/real/changed.key`)))
        assert.strictEqual(readFileSync(`${scratch}/other/changed.key`, "utf8"), "a key kept\n")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("writes a relative path from the working directory", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      ownFolder(`${scratch}/keys`)
      const here: Files = {
        ...nodeFiles,
        cwd: () => scratch,
        // A process whose working directory is `scratch`, from which a relative path is looked up.
        lstat: (path) => nodeFiles.lstat(isAbsolute(path) ? path : join(scratch, path))
      }
      const written = yield* writeKeyToNewFile(join("keys", "clients.key"), makeEngineKey(), here)
      assert.isUndefined(failureOf(written.outcome))
      assert.strictEqual(written.at, join(scratch, "keys", "clients.key"))
      assert.isTrue(isEngineKey(yield* keyIn(join(scratch, "keys", "clients.key"))))
      const stderr = collectingStderr()
      yield* newKeyIn(join("keys", "other.key")).pipe(
        Effect.provideService(KeyFiles, here),
        Effect.provide(stderr.layer)
      )
      assert.strictEqual(
        stderr.told(),
        printableLine(
          `xrio: a new key is in ${join(scratch, "keys", "other.key")}, ${keptPrivate}; it is written nowhere else`
        ) + "\n"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // As root, a folder of mode 0000 is one this user may look in: the case is not there to test. Windows keeps no
  // mode, and reads `..` and `./` by their text.
  it.effect.skipIf(process.getuid?.() === 0 || onWindows)(
    "refuses a path the file system refuses to look up, as it refuses it",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // `..` after a folder this user may not look in: the file system refuses the whole path.
        ownFolder(`${scratch}/closed`)
        chmodSync(`${scratch}/closed`, 0o000)
        const closed = yield* writeKeyToNewFile(`${scratch}/closed/../clients.key`, makeEngineKey()).pipe(
          Effect.ensuring(Effect.sync(() => chmodSync(`${scratch}/closed`, 0o700)))
        )
        assert.deepStrictEqual(failureOf(closed.outcome), {
          kind: "KeyNotWritten",
          reason: "this user may not look in a folder on its path (EACCES)"
        })
        // A path past the system's longest, made so by `./`, which names no step.
        const long = yield* writeKeyToNewFile(`${scratch}/${"./".repeat(2100)}clients.key`, makeEngineKey())
        assert.deepStrictEqual(failureOf(long.outcome), {
          kind: "KeyNotWritten",
          reason: "its path, or the path of the file the key is first written to beside it, is too long"
        })
        // Neither wrote anything: not where `..` and `./` lead if dropped by a walk that does not ask the file system,
        // and no folder of the run's own left behind.
        assert.deepStrictEqual(readdirSync(scratch), ["closed"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses a path whose first check fails for another cause than nothing there, as the file system says", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const target = join(scratch, "clients.key")
      // The first look at the target fails with EIO; every other call is Node's own, so a writer that took the
      // failure for nothing there would go on and write the key.
      let looks = 0
      const failingFirst: Files = {
        ...nodeFiles,
        lstat: (path) => path === target && (looks += 1) === 1 ? Promise.reject(failure("EIO")) : nodeFiles.lstat(path)
      }
      const { outcome } = yield* writeKeyToNewFile(target, makeEngineKey(), failingFirst)
      assert.deepStrictEqual(failureOf(outcome), { kind: "KeyNotWritten", reason: "the look failed (EIO)" })
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // macOS's file system, APFS, stores only names that are UTF-8 text, and refuses to make this one (EILSEQ); Windows'
  // names are UTF-16, and its walk follows no link.
  it.effect.skipIf(process.platform === "darwin" || onWindows)(
    "refuses a link to a name that is not UTF-8, beside one a lossy reading of it would give",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        // A link to a folder whose name ends with a byte that is not UTF-8, beside one whose name ends with the
        // character a lossy reading would give in its place.
        const odd = Buffer.concat([Buffer.from(`${scratch}/odd`), Buffer.from([0xff])])
        mkdirSync(odd)
        ownFolder(`${scratch}/odd\uFFFD`)
        symlinkSync(Buffer.concat([Buffer.from("odd"), Buffer.from([0xff])]), `${scratch}/via`)
        const linked = yield* writeKeyToNewFile(`${scratch}/via/clients.key`, makeEngineKey())
        assert.deepStrictEqual(failureOf(linked.outcome), {
          kind: "KeyNotWritten",
          reason: "a link on its path leads to a name that is not UTF-8 text"
        })
        assert.deepStrictEqual(readdirSync(`${scratch}/odd\uFFFD`), [])
        assert.deepStrictEqual(readdirSync(odd), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(process.geteuid === undefined)(
    "refuses a link another user owns, who may change where it leads, even in a sticky folder",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/real`)
        symlinkSync("real", `${scratch}/via`)
        // The link read as another user's, in a sticky folder, as /tmp is, where its owner may replace it.
        chmodSync(scratch, 0o1777)
        const others = asAnothers(`${scratch}/via`)
        const refused = yield* writeKeyToNewFile(`${scratch}/via/clients.key`, makeEngineKey(), others)
        assert.deepStrictEqual(failureOf(refused.outcome), {
          kind: "KeyNotWritten",
          reason:
            `${scratch}/via is a link another user owns, who may change where it leads: write the key in a folder only you can change`
        })
        assert.deepStrictEqual(readdirSync(`${scratch}/real`), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // A symbolic link on the path, which Windows' walk refuses rather than follows.
  it.effect.skipIf(onWindows)(
    "follows a link whose target starts with a byte order mark to that name, not to the one without it",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/real`)
        ownFolder(`${scratch}/\uFEFFreal`)
        symlinkSync("\uFEFFreal", `${scratch}/via`)
        const written = yield* writeKeyToNewFile(`${scratch}/via/clients.key`, makeEngineKey())
        assert.isUndefined(failureOf(written.outcome))
        assert.strictEqual(written.at, `${scratch}/\uFEFFreal/clients.key`)
        assert.deepStrictEqual(readdirSync(`${scratch}/\uFEFFreal`), ["clients.key"])
        assert.deepStrictEqual(readdirSync(`${scratch}/real`), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // The working directory's name as the rule on Linux and macOS checks it (`workingDirectory`); Windows keeps a
  // process's working directory from being removed.
  it.effect.skipIf(onWindows)(
    "refuses a relative path where the working directory is gone, in words",
    () =>
      Effect.gen(function*() {
        const gone: Files = {
          ...nodeFiles,
          cwd: () => {
            throw failure("ENOENT")
          }
        }
        const refused = yield* writeKeyToNewFile("clients.key", makeEngineKey(), gone)
        assert.deepStrictEqual(failureOf(refused.outcome), {
          kind: "KeyNotWritten",
          reason: "a folder on its path does not exist"
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Symbolic links on the path, which Windows' walk refuses rather than follows.
  it.effect.skipIf(onWindows)(
    "names where the file was linked when what is there cannot be read back, though a link on its path turned",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/real`)
        ownFolder(`${scratch}/other`)
        writeFileSync(`${scratch}/other/clients.key`, "a key kept\n")
        symlinkSync("real", `${scratch}/via`)
        let linked = false
        const turning: Files = {
          ...nodeFiles,
          link: async (existing, target) => {
            unlinkSync(`${scratch}/via`)
            symlinkSync("other", `${scratch}/via`)
            await nodeFiles.link(existing, target)
            linked = true
          },
          lstat: (path) => linked ? Promise.reject(failure("EIO")) : nodeFiles.lstat(path)
        }
        const stderr = collectingStderr()
        yield* Effect.exit(
          newKeyIn(`${scratch}/via/clients.key`).pipe(
            Effect.provideService(KeyFiles, turning),
            Effect.provide(stderr.layer)
          )
        )
        assert.strictEqual(
          stderr.told(),
          `xrio: ${scratch}/real/clients.key may not hold the new key: it could not be read back (EIO); remove it, and run `
            + "xrio key new again\n"
        )
        assert.strictEqual(readFileSync(`${scratch}/other/clients.key`, "utf8"), "a key kept\n")
        // As `reportOf` names them: a place taken and a file that may not hold the key by where it was linked.
        const taken = yield* writeKeyToNewFile(`${scratch}/other/clients.key`, makeEngineKey())
        assert.include(
          ownLineText(reportOf(taken, "via/clients.key", "/there/clients.key").message),
          "/there/clients.key is taken"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // The working directory's name as the rule on Linux and macOS checks it (`workingDirectory`), which Windows' resolving
  // does not take.
  it.effect.skipIf(onWindows)(
    "refuses a relative path where the working directory's name leads elsewhere, as one not UTF-8 does once decoded",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/here`)
        ownFolder(`${scratch}/there`)
        // The runtime's name for the working directory leads to `there`, though the process is in `here`.
        const lossy: Files = {
          ...nodeFiles,
          cwd: () => `${scratch}/there`,
          lstat: (path) => nodeFiles.lstat(path === "." ? `${scratch}/here` : path)
        }
        const refused = yield* writeKeyToNewFile("clients.key", makeEngineKey(), lossy)
        assert.deepStrictEqual(failureOf(refused.outcome), {
          kind: "KeyNotWritten",
          reason:
            "the working directory's name, as the runtime gives it, does not lead to it: give the file's path whole"
        })
        assert.deepStrictEqual([readdirSync(`${scratch}/here`), readdirSync(`${scratch}/there`)], [[], []])
        // A name that leads to nothing, as a name that is not UTF-8 text usually does once decoded: the same refusal.
        const nowhere = yield* writeKeyToNewFile("clients.key", makeEngineKey(), {
          ...lossy,
          cwd: () => `${scratch}/odd\uFFFD`
        })
        assert.deepStrictEqual(failureOf(nowhere.outcome), {
          kind: "KeyNotWritten",
          reason:
            "the working directory's name, as the runtime gives it, does not lead to it: give the file's path whole"
        })
        // A name the file system refuses to look up, as below a folder this user may not look in: its own reason.
        const closed = yield* writeKeyToNewFile("clients.key", makeEngineKey(), {
          ...lossy,
          lstat: (path) => path === `${scratch}/there` ? Promise.reject(failure("EACCES")) : lossy.lstat(path)
        })
        assert.deepStrictEqual(failureOf(closed.outcome), {
          kind: "KeyNotWritten",
          reason: "this user may not look in a folder on its path (EACCES)"
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // The working directory's name as the rule on Linux and macOS checks it (`workingDirectory`), which Windows' resolving
  // does not take.
  it.effect.skipIf(onWindows)(
    "refuses a relative path whose working directory's name is renamed after its check, and tells no other folder's file as taken",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/here`)
        ownFolder(`${scratch}/there`)
        // The process in `here`; the working directory's name checked, then made to lead to `there`, another folder of
        // this user's, before the lookup. The file system, reading the path as given from where the process is, reaches
        // `here`, and the run is refused; `there` holding a file of the name is told as nothing.
        for (const holding of [false, true]) {
          if (holding) writeFileSync(`${scratch}/there/clients.key`, "a key kept\n")
          let checked = false
          const renamed = yield* writeKeyToNewFile("clients.key", makeEngineKey(), {
            ...nodeFiles,
            cwd: () => `${scratch}/there`,
            lstat: (path) => {
              if (!isAbsolute(path)) return nodeFiles.lstat(`${scratch}/here/${path}`)
              if (path === `${scratch}/there` && !checked) {
                checked = true
                return nodeFiles.lstat(`${scratch}/here`)
              }
              return nodeFiles.lstat(path)
            }
          })
          assert.strictEqual(failureOf(renamed.outcome)?.kind, "KeyNotWritten", String(holding))
          assert.include(failureOf(renamed.outcome)?.reason ?? "", "the file system follows its path to another folder")
          assert.deepStrictEqual(
            [readdirSync(`${scratch}/here`), readdirSync(`${scratch}/there`)],
            [[], holding ? ["clients.key"] : []]
          )
        }
        assert.strictEqual(readFileSync(`${scratch}/there/clients.key`, "utf8"), "a key kept\n")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("refuses an empty path as a command line that cannot be used", () =>
    Effect.gen(function*() {
      const empty = yield* xrio(["key", "new", ""])
      assert.strictEqual(empty.code, usageError, empty.stderr)
      assert.strictEqual(
        empty.stderr,
        "xrio: xrio key new needs the path of the file to write the key to: name a file\n"
      )
      assert.deepStrictEqual(failureOf((yield* writeKeyToNewFile("", makeEngineKey())).outcome), {
        kind: "KeyNotWritten",
        reason: "its path is empty: name a file"
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names a place found taken at the link where the link was made, with code 2", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      ownFolder(join(scratch, "real"))
      // Through a link, so that the line names the folder it leads to; on Windows, whose walk follows no link, the
      // folder itself.
      if (!onWindows) symlinkSync("real", `${scratch}/via`)
      const takenAtTheLink: Files = { ...nodeFiles, link: () => Promise.reject(failure("EEXIST")) }
      const stderr = collectingStderr()
      const ended = yield* Effect.exit(
        newKeyIn(join(scratch, onWindows ? "real" : "via", "clients.key")).pipe(
          Effect.provideService(KeyFiles, takenAtTheLink),
          Effect.provide(stderr.layer)
        )
      )
      assert.deepStrictEqual(
        Exit.isFailure(ended) ? Cause.squash(ended.cause) : undefined,
        new XrioExit({ code: usageError })
      )
      assert.strictEqual(
        stderr.told(),
        printableLine(
          `xrio: ${
            join(scratch, "real", "clients.key")
          } is taken: xrio key new writes a new file only, and changed nothing there`
        ) + "\n"
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // /proc's links, which Windows does not have.
  it.effect.skipIf(onWindows)(
    "refuses a path the file system follows elsewhere than its links' text leads, as through a link of /proc",
    () =>
      Effect.gen(function*() {
        const scratch = yield* folder
        ownFolder(`${scratch}/real`)
        ownFolder(`${scratch}/other`)
        symlinkSync("real", `${scratch}/via`)
        const reason =
          "the file system follows its path to another folder than its links' text names, or to none, as a link of /proc's "
          + "or a name changed as it ran can: give the path without links, and run xrio key new again"
        // The file system reaching another folder by the path than the lookup does by the link's text, or none.
        for (const kernel of [`${scratch}/other`, `${scratch}/gone`]) {
          const elsewhere: Files = {
            ...nodeFiles,
            lstat: (path) => nodeFiles.lstat(path === `${scratch}/via/.` ? kernel : path)
          }
          const refused = yield* writeKeyToNewFile(`${scratch}/via/clients.key`, makeEngineKey(), elsewhere)
          assert.deepStrictEqual(failureOf(refused.outcome), { kind: "KeyNotWritten", reason }, kernel)
        }
        assert.deepStrictEqual([readdirSync(`${scratch}/real`), readdirSync(`${scratch}/other`)], [[], []])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})

describe.runIf(onWindows)("xrio key new on Windows, by the folders' access lists", () => {
  /** Everyone, by its security identifier, as `icacls` takes it. */
  const everyone = "*S-1-1-0"

  it.effect("writes the key to a file kept to this account and the system by its access list, as the Engine judges its own key file", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const path = join(scratch, "clients.key")
      const ran = yield* xrio(["key", "new", path])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stderr,
        printableLine(
          `xrio: a new key is in ${path}, ${keptPrivate}; it is written nowhere else`
        )
      )
      assert.isTrue(isEngineKey(yield* keyIn(path)))
      assert.deepStrictEqual(readdirSync(scratch), ["clients.key"])
      // As a client reads the Engine's key file: its list read from the handle its bytes come from, and judged.
      const found = yield* PrivateFile.read(path, 1024)
      assert.isTrue(found?.kind === "File" && "windows" in found)
      if (found?.kind === "File" && "windows" in found) {
        assert.isUndefined(PrivateFile.accessProblem({ windows: found.windows }))
      }
      // Exactly what a private folder passes on to a file, as each file of the Engine's private state directory
      // holds: this user and the system every right, its owner reading the list alone, each inherited.
      const user = yield* AccessList.user
      const privateFolder = join(scratch, "private")
      assert.isTrue(yield* AccessList.makePrivateFolder(privateFolder))
      const passed = AccessList.passedOn((yield* AccessList.read(privateFolder)).entries ?? [], "File")
      assert.isUndefined(AccessList.entryProblem(yield* AccessList.read(path), passed, user))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a folder on the way whose access list lets another account delete what it holds, making nothing in it", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const open = join(scratch, "open")
      mkdirSync(join(open, "mine"), { recursive: true })
      icacls(open, "/grant", `${everyone}:(DC)`)
      // The target's folder, and a folder of the user's own inside it: either way the path goes through it.
      for (const target of [join(open, "clients.key"), join(open, "mine", "clients.key")]) {
        const refused = yield* writeKeyToNewFile(target, makeEngineKey())
        assert.deepStrictEqual(failureOf(refused.outcome), {
          kind: "KeyNotWritten",
          reason: `${open}: its access list lets S-1-1-0 (Everyone) write in it or its attributes, rename or delete it `
            + "or what it holds, or change its list or its owner: write the key in a folder only you can change"
        }, target)
      }
      assert.deepStrictEqual(readdirSync(open), ["mine"])
      assert.deepStrictEqual(readdirSync(join(open, "mine")), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names a target whose folder holds a # whole, as the path it wrote the key to", () =>
    Effect.gen(function*() {
      const keys = join(yield* folder, "Keys#2026")
      mkdirSync(keys)
      const path = join(keys, "clients.key")
      const ran = yield* xrio(["key", "new", path])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.include(
        ran.stderr,
        printableLine(`xrio: a new key is in ${path}, ${keptPrivate}; it is written nowhere else`) + "\n"
      )
      assert.isTrue(isEngineKey(yield* keyIn(path)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a junction on the way, which it does not follow nor looks through, and a path that ends with a backslash", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      mkdirSync(join(scratch, "real"))
      // Where the junction leads, a file of the name: a lookup through the junction would find the path taken.
      writeFileSync(join(scratch, "real", "clients.key"), "a key kept\n")
      // A junction needs no privilege, as a symbolic link does.
      symlinkSync(join(scratch, "real"), join(scratch, "via"), "junction")
      const looked: Array<string> = []
      const files: Files = {
        ...nodeFiles,
        lstat: (path) => {
          looked.push(path)
          return nodeFiles.lstat(path)
        }
      }
      const through = yield* writeKeyToNewFile(join(scratch, "via", "clients.key"), makeEngineKey(), files)
      assert.deepStrictEqual(failureOf(through.outcome), {
        kind: "KeyNotWritten",
        reason:
          `${
            join(scratch, "via")
          } is a link or a junction, which xrio key new does not follow on Windows: give the path without links or `
          + "junctions"
      })
      // Refused before anything is looked up at the path.
      assert.deepStrictEqual(looked, [])
      const named = yield* writeKeyToNewFile(`${join(scratch, "new")}\\`, makeEngineKey())
      assert.deepStrictEqual(failureOf(named.outcome), {
        kind: "KeyNotWritten",
        reason: "its path names a folder: name a file"
      })
      assert.deepStrictEqual(readdirSync(join(scratch, "real")), ["clients.key"])
      assert.strictEqual(readFileSync(join(scratch, "real", "clients.key"), "utf8"), "a key kept\n")
      assert.isFalse(existsSync(join(scratch, "new")))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a path in Windows' extended form, and a name that ends in a period or a space, writing nothing", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // Windows reads `..` in the extended form as written, where resolving it would name `scratch`'s own file.
      const extended = yield* writeKeyToNewFile(`\\\\?\\${join(scratch, "missing")}\\..\\clients.key`, makeEngineKey())
      assert.deepStrictEqual(failureOf(extended.outcome), {
        kind: "KeyNotWritten",
        reason:
          "its path is in Windows' extended or device form, which xrio key new does not take, since Windows reads "
          + "it as written and Node otherwise: name the file by its ordinary path"
      })
      for (const name of ["clients.key.", "clients.key "]) {
        // Refused by how Windows reads the whole path (`Storage.windowsProblemOf`), before anything is looked up.
        const dropped = failureOf((yield* writeKeyToNewFile(join(scratch, name), makeEngineKey())).outcome)
        assert.strictEqual(dropped?.kind, "KeyNotWritten", name)
        assert.match(
          dropped?.reason ?? "",
          /another entry: name it as Windows reads it, without a period or a space at the end of a part$/u,
          name
        )
      }
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a folder on the way whose name ends in a space, and a share's root alone, looking nothing up at either", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const looked: Array<string> = []
      const files: Files = {
        ...nodeFiles,
        lstat: (path) => {
          looked.push(path)
          return nodeFiles.lstat(path)
        }
      }
      // `State ` keeps its space within the longer path and loses it as a folder's own path, so the walk would judge
      // `State`, another folder. Refused by its text, whether either is there.
      const spaced = yield* writeKeyToNewFile(join(scratch, "State ", "clients.key"), makeEngineKey(), files)
      assert.deepStrictEqual(failureOf(spaced.outcome), {
        kind: "KeyNotWritten",
        reason: "its part \"State \" ends in a period or a space, which Windows drops where the part ends a path, so "
          + "that a folder on the way could not be read as itself: name it without that end"
      })
      // A share named without a separator after it, which resolves to the share's root: no file's name is in it.
      const share = yield* writeKeyToNewFile("\\\\nowhere.invalid\\share", makeEngineKey(), files)
      assert.deepStrictEqual(failureOf(share.outcome), {
        kind: "KeyNotWritten",
        reason: "its path names a drive's or a share's root: name a file"
      })
      assert.deepStrictEqual(looked, [])
      assert.deepStrictEqual(readdirSync(scratch), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names a folder its making left when the making failed after it, on a line of its own, and removes nothing", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // A folder whose name holds a `#`, which a line's cut of what reads as a URL would take from the path.
      const keys = join(scratch, "Keys#2026")
      mkdirSync(keys)
      const calls = yield* WindowsEntryCalls.Calls
      let made: string | undefined
      // A making that makes the folder and then fails, as one whose marking of the list fails does.
      const failingAfter: WindowsEntryCalls.Calls = {
        read: calls.read,
        makePrivateFolder: (path) =>
          Effect.andThen(
            Effect.sync(() => {
              mkdirSync(path)
              made = path
            }),
            Effect.fail(new AccessList.AccessListUnavailable({ path, reason: "marking its list failed" }))
          )
      }
      const stderr = collectingStderr()
      const ended = yield* Effect.exit(
        newKeyIn(join(keys, "clients.key")).pipe(
          Effect.provideService(WindowsEntryCalls.Calls, failingAfter),
          Effect.provide(stderr.layer)
        )
      )
      assert.deepStrictEqual(
        Exit.isFailure(ended) ? Cause.squash(ended.cause) : undefined,
        new XrioExit({ code: exitCodes.internal })
      )
      assert.isDefined(made)
      const [line, leftLine, ...rest] = stderr.told().split("\n")
      // The line names the target, a path `xrio` holds, whole, its `#` included; what stays is told on a line of its
      // own.
      assert.strictEqual(
        line,
        printableLine(
          `xrio: no key written to ${join(keys, "clients.key")}: a folder of its own could not be made private beside `
            + "it: marking its list failed; nothing is put there"
        )
      )
      assert.deepStrictEqual([leftLine, rest], [
        printableLine(
          `xrio: something is, or may be, at ${made ?? ""}, where xrio key new tried to make a folder of its own: `
            + "remove it if it is an empty folder you did not make"
        ),
        [""]
      ])
      // Nothing removed: the folder is there.
      assert.isTrue(existsSync(made ?? ""))
      assert.deepStrictEqual(readdirSync(keys), [win32.basename(made ?? "")])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("names nothing where the making failed before making anything, and uses no name at which something is", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      const calls = yield* WindowsEntryCalls.Calls
      // The first name looked at for a folder of its own is made there first, as another's folder already there.
      let existing: string | undefined
      const files: Files = {
        ...nodeFiles,
        lstat: (path) => {
          if (existing === undefined && win32.basename(path).startsWith(".xrio-")) {
            mkdirSync(path)
            existing = path
          }
          return nodeFiles.lstat(path)
        }
      }
      const asked: Array<string> = []
      const failingBefore: WindowsEntryCalls.Calls = {
        read: calls.read,
        makePrivateFolder: (path) =>
          Effect.andThen(
            Effect.sync(() => asked.push(path)),
            Effect.fail(new AccessList.AccessListUnavailable({ path, reason: "the worker could not start" }))
          )
      }
      const written = yield* writeKeyToNewFile(join(scratch, "clients.key"), makeEngineKey(), files).pipe(
        Effect.provideService(WindowsEntryCalls.Calls, failingBefore)
      )
      assert.deepStrictEqual(failureOf(written.outcome), {
        kind: "KeyNotWritten",
        reason: "a folder of its own could not be made private beside it: the worker could not start"
      })
      assert.isUndefined(written.left)
      // The name at which a folder was already is never asked for, and that folder is as it was.
      assert.isDefined(existing)
      assert.notInclude(asked, existing)
      assert.lengthOf(asked, 1)
      assert.deepStrictEqual(readdirSync(scratch), [win32.basename(existing ?? "")])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses the key before any of it is written where its file, as made, is not private to this account", () =>
    Effect.gen(function*() {
      const scratch = yield* folder
      // The folder of the run's own made private, as the writer makes it; the file made in it then given a grant of
      // reading to Everyone, as a stand-in for a file system that left it less than private. Its removal fails, so
      // that the file stays to read.
      const files: Files = {
        ...refusing("none"),
        open: async (path, flags, mode) => {
          const handle = await nodeFiles.open(path, flags, mode)
          icacls(path, "/grant", `${everyone}:(R)`)
          return bound(handle)
        }
      }
      const { left, outcome } = yield* writeKeyToNewFile(join(scratch, "clients.key"), makeEngineKey(), files)
      const failed = failureOf(outcome)
      assert.strictEqual(failed?.kind, "KeyNotWritten")
      assert.match(failed?.reason ?? "", /^its file, as made, is not private to this account: .*S-1-1-0/u)
      assert.strictEqual(left?.file, "none of the key")
      assert.strictEqual(readFileSync(join(left?.folder ?? "", "key"), "utf8"), "")
      assert.isFalse(existsSync(join(scratch, "clients.key")))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
