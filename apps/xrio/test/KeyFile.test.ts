// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Logger, PlatformError, Redacted, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { format } from "node:util"
import * as KeyFile from "../src/KeyFile.ts"
import * as KeyFileProcess from "./KeyFileProcess.ts"

/** Runs `effect` with the umask at `mask`, as loose as a user may set it, and puts it back after. */
const underUmask = <A, E, R>(mask: number, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => process.umask(mask)),
    () => effect,
    (was) => Effect.sync(() => process.umask(was))
  )

/** Runs `effect`, and gives its result with the messages it logged. */
const withLogged = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const logged: Array<string> = []
  return effect.pipe(
    Effect.map((result) => ({ result, logged })),
    Effect.provide(Logger.layer([Logger.make(({ message }) => {
      logged.push(String(message))
    })]))
  )
}

/** The name of a file beside the key file, `engine.key.<suffix>`. */
const besideKey = (suffix: string) => `${KeyFile.fileName}.${suffix}`

/** A state directory that does not exist yet, in a temporary directory of the test's own. */
const missingStateDirectory = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  return join(yield* fileSystem.makeTempDirectoryScoped(), "share", "xrio")
})

const modeOf = (path: string) =>
  Effect.map(Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.stat(path)), (info) => info.mode & 0o777)

describe("KeyFile.ensure", () => {
  it.effect("makes a key private to the user in a private state directory, whatever the umask", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const key = yield* underUmask(0o000, KeyFileProcess.ensureOpened(stateDirectory))
      const file = join(stateDirectory, KeyFile.fileName)
      assert.strictEqual(yield* modeOf(file), 0o600)
      assert.strictEqual(yield* modeOf(stateDirectory), 0o700)
      assert.isTrue(Schema.is(KeyFile.Key)(Redacted.value(key)))
      assert.strictEqual(yield* fileSystem.readFileString(file), `${Redacted.value(key)}\n`)
      // Nothing but the key file is left of its writing.
      assert.deepStrictEqual(yield* fileSystem.readDirectory(stateDirectory), [KeyFile.fileName])
      // Written as text or JSON, as a log line would write it, the key shows nothing of itself.
      assert.notInclude(`${format("%s %o", key, key)} ${JSON.stringify({ key })}`, Redacted.value(key))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the key from one start to the next, tightening a looser state directory", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const first = yield* KeyFileProcess.ensureOpened(stateDirectory)
      yield* fileSystem.chmod(stateDirectory, 0o755)
      const second = yield* KeyFileProcess.ensureOpened(stateDirectory)
      assert.strictEqual(Redacted.value(second), Redacted.value(first))
      assert.strictEqual(yield* modeOf(join(stateDirectory, KeyFile.fileName)), 0o600)
      assert.strictEqual(yield* modeOf(stateDirectory), 0o700)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a key file other users may read or change, keeping it as it is", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const key = yield* KeyFileProcess.ensureOpened(stateDirectory)
      const file = join(stateDirectory, KeyFile.fileName)
      for (const mode of [0o644, 0o640, 0o602, 0o660]) {
        yield* fileSystem.chmod(file, mode)
        const error = yield* Effect.flip(KeyFileProcess.ensureOpened(stateDirectory))
        assert.instanceOf(error, KeyFile.KeyFileUnavailable)
        assert.include(error.reason, `mode ${mode.toString(8).padStart(4, "0")}`)
        assert.include(error.reason, "remove it")
        assert.notInclude(error.reason, Redacted.value(key))
        assert.strictEqual(yield* modeOf(file), mode)
        assert.strictEqual(yield* fileSystem.readFileString(file), `${Redacted.value(key)}\n`)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a file that holds no key, leaving it for its user to remove, and then makes a new key", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
      const file = join(stateDirectory, KeyFile.fileName)
      for (const text of ["", "not a key\n", "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCe"]) {
        yield* fileSystem.writeFileString(file, text, { mode: 0o600 })
        // Engines starting at once on it are all refused, so none runs with a key the file does not hold.
        const errors = yield* Effect.all(
          Array.from({ length: 8 }, () => Effect.flip(KeyFileProcess.ensureOpened(stateDirectory))),
          {
            concurrency: "unbounded"
          }
        )
        for (const error of errors) assert.include(error.reason, "it holds no key")
        assert.strictEqual(yield* fileSystem.readFileString(file), text)
      }
      yield* fileSystem.remove(file)
      const key = yield* KeyFileProcess.ensureOpened(stateDirectory)
      assert.isTrue(Schema.is(KeyFile.Key)(Redacted.value(key)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("removes a key a stopped Engine left half written, and neither one being written now nor a user's own file", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
      const leftBehind = besideKey("0d9c5a3e-8f6b-4e21-9a7d-3c4b5e6f7a81")
      const beingWritten = besideKey("6b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")
      const twoMinutesAgo = new Date(Date.now() - 120_000)
      for (
        const file of [leftBehind, beingWritten, besideKey("old"), besideKey("F2A8B6C4-1D3E-4F5A-9B7C-8D6E5F4A3B21")]
      ) {
        yield* fileSystem.writeFileString(join(stateDirectory, file), "q7Vh0cX2mB9sL", { mode: 0o600 })
        if (file !== beingWritten) yield* fileSystem.utimes(join(stateDirectory, file), twoMinutesAgo, twoMinutesAgo)
      }
      yield* KeyFileProcess.ensureOpened(stateDirectory)
      assert.sameMembers(yield* fileSystem.readDirectory(stateDirectory), [
        KeyFile.fileName,
        beingWritten,
        besideKey("old"),
        besideKey("F2A8B6C4-1D3E-4F5A-9B7C-8D6E5F4A3B21")
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("gives Engines starting at once on one state directory the same key", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const keys = yield* Effect.all(Array.from({ length: 16 }, () => KeyFileProcess.ensureOpened(stateDirectory)), {
        concurrency: "unbounded"
      })
      assert.strictEqual(new Set(keys.map(Redacted.value)).size, 1)
      assert.strictEqual(
        yield* fileSystem.readFileString(join(stateDirectory, KeyFile.fileName)),
        `${Redacted.value(keys[0]!)}\n`
      )
      assert.deepStrictEqual(yield* fileSystem.readDirectory(stateDirectory), [KeyFile.fileName])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("fails with the file's path when the state directory cannot hold it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = join(yield* fileSystem.makeTempDirectoryScoped(), "state")
      yield* fileSystem.writeFileString(stateDirectory, "")
      const error = yield* Effect.flip(KeyFile.ensure(stateDirectory))
      assert.instanceOf(error, KeyFile.KeyFileUnavailable)
      assert.strictEqual(error.path, join(stateDirectory, KeyFile.fileName))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes the key again when another start removes it before it is linked, as one held past a minute would see", () => {
    let links = 0
    return Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const key = yield* KeyFileProcess.ensureOpened(stateDirectory)
      assert.strictEqual(links, 2)
      assert.strictEqual(
        yield* fileSystem.readFileString(join(stateDirectory, KeyFile.fileName)),
        `${Redacted.value(key)}\n`
      )
      assert.deepStrictEqual(yield* fileSystem.readDirectory(stateDirectory), [KeyFile.fileName])
    }).pipe(
      Effect.scoped,
      Effect.provide(KeyFileProcess.fileSystemWith((real) => ({
        // The first key written is taken away before its link, as another start's sweep would.
        link: (from, to) => links++ === 0 ? Effect.andThen(real.remove(from), real.link(from, to)) : real.link(from, to)
      })))
    )
  })

  it.effect("fails with the system's own reason when the state directory goes away as the key is written", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* missingStateDirectory
      const error = yield* Effect.flip(KeyFileProcess.ensureOpened(stateDirectory))
      assert.instanceOf(error, KeyFile.KeyFileUnavailable)
      assert.include(error.reason, "NotFound")
      assert.notInclude(error.reason, "each time")
    }).pipe(
      Effect.scoped,
      Effect.provide(KeyFileProcess.fileSystemWith((real) => ({
        // Each write finds no folder, as when the state directory was removed after it was made.
        writeFileString: (path, data, options) =>
          path.includes(`${KeyFile.fileName}.`)
            ? Effect.andThen(real.remove(dirname(path), { recursive: true }), real.writeFileString(path, data, options))
            : real.writeFileString(path, data, options)
      })))
    ))

  it.live("refuses a key file that is not a file, without reading it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const file = join(stateDirectory, KeyFile.fileName)
      const refused = Effect.flip(KeyFileProcess.ensureOpened(stateDirectory)).pipe(
        Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.die("the start waited on the key file") })
      )
      yield* fileSystem.makeDirectory(file, { recursive: true })
      assert.include((yield* refused).reason, "is a directory, not a file")
      yield* fileSystem.remove(file, { recursive: true })
      // A named pipe, which a read would wait on for a writer.
      yield* Effect.sync(() => execFileSync("mkfifo", [file]))
      assert.include((yield* refused).reason, "is a named pipe, not a file")
      yield* fileSystem.remove(file)
      // A link to a key elsewhere, which would be taken from outside the private directory, and one to nothing.
      const elsewhere = join(dirname(stateDirectory), "elsewhere.key")
      yield* fileSystem.writeFileString(elsewhere, "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb\n", { mode: 0o600 })
      yield* fileSystem.symlink(elsewhere, file)
      assert.include((yield* refused).reason, "is a symbolic link, not a file")
      yield* fileSystem.remove(elsewhere)
      assert.include((yield* refused).reason, "is a symbolic link, not a file")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("starts when a key left half written cannot be removed, and says so", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* missingStateDirectory
      const fileSystem = yield* FileSystem.FileSystem
      yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
      const stray = join(stateDirectory, besideKey("0d9c5a3e-8f6b-4e21-9a7d-3c4b5e6f7a81"))
      yield* fileSystem.writeFileString(stray, "q7Vh0cX2mB9sL", { mode: 0o600 })
      yield* fileSystem.utimes(stray, new Date(0), new Date(0))
      const { result: key, logged } = yield* withLogged(KeyFileProcess.ensureOpened(stateDirectory))
      assert.isTrue(Schema.is(KeyFile.Key)(Redacted.value(key)))
      assert.isTrue(yield* fileSystem.exists(stray))
      assert.isTrue(logged.some((line) => line.includes("cannot be removed")), logged.join("\n"))
    }).pipe(
      Effect.scoped,
      Effect.provide(KeyFileProcess.fileSystemWith((real) => ({
        remove: (path, options) =>
          path.includes("0d9c5a3e")
            ? Effect.fail(
              PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "remove" })
            )
            : real.remove(path, options)
      })))
    ))

  it.effect("starts when the state directory cannot be listed for keys left half written, and says so", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* missingStateDirectory
      const { result: key, logged } = yield* withLogged(KeyFileProcess.ensureOpened(stateDirectory))
      assert.isTrue(Schema.is(KeyFile.Key)(Redacted.value(key)))
      assert.isTrue(logged.some((line) => line.includes("cannot be looked for")), logged.join("\n"))
    }).pipe(
      Effect.scoped,
      Effect.provide(KeyFileProcess.fileSystemWith(() => ({
        readDirectory: () =>
          Effect.fail(
            PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readDirectory" })
          )
      })))
    ))

  it.effect("refuses a key file put in another's place between its check and its read", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
      yield* fileSystem.writeFileString(join(stateDirectory, KeyFile.fileName), `${"q".repeat(43)}\n`, { mode: 0o600 })
      yield* fileSystem.writeFileString(join(stateDirectory, "checked.key"), `${"q".repeat(43)}\n`, { mode: 0o600 })
      const error = yield* Effect.flip(KeyFileProcess.ensureOpened(stateDirectory))
      assert.include(error.reason, "it was replaced as it was read")
    }).pipe(
      Effect.scoped,
      // The check sees another file than the one then opened, as when the place was replaced in between.
      Effect.provide(KeyFileProcess.checkSeesAnother)
    ))

  it.effect(
    "refuses, without waiting, a named pipe put in a key file's place between its check and its open",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stateDirectory = yield* missingStateDirectory
        yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
        yield* Effect.sync(() => execFileSync("mkfifo", [join(stateDirectory, KeyFile.fileName)]))
        yield* fileSystem.writeFileString(join(stateDirectory, "checked.key"), `${"q".repeat(43)}\n`, { mode: 0o600 })
        // In a process of its own, killed after 10 s if it waits on the pipe, since nothing interrupts an open.
        const printed = yield* KeyFileProcess.run(stateDirectory)
        assert.include(printed, "refused: it was replaced as it was read")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 20_000 }
  )

  it.effect("refuses a key file longer than a key file may be, whatever its first bytes hold", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      yield* fileSystem.makeDirectory(stateDirectory, { recursive: true })
      const file = join(stateDirectory, KeyFile.fileName)
      const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb"
      // A key, spaces to the most a key file holds, and then more.
      yield* fileSystem.writeFileString(file, `${key}${" ".repeat(1_024 - key.length)}not a key`, { mode: 0o600 })
      assert.include((yield* Effect.flip(KeyFileProcess.ensureOpened(stateDirectory))).reason, "it holds no key")
      // Up to the most, with spaces around the key, it is the key.
      yield* fileSystem.writeFileString(file, `  ${key}${" ".repeat(1_024 - key.length - 2)}`, { mode: 0o600 })
      assert.strictEqual(Redacted.value(yield* KeyFileProcess.ensureOpened(stateDirectory)), key)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a key file that belongs to another user, and leaves it as it was", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* missingStateDirectory
      const key = yield* KeyFileProcess.ensureOpened(stateDirectory)
      const file = join(stateDirectory, KeyFile.fileName)
      // Its own file, taken for another user's: the check is by owner, read through the handle the key is read from.
      const another = (process.geteuid?.() ?? 0) + 1
      const error = yield* Effect.flip(KeyFileProcess.ensureOpened(stateDirectory, { owner: another }))
      assert.include(error.reason, "it belongs to another user")
      assert.include(error.reason, "remove it")
      assert.notInclude(error.reason, Redacted.value(key))
      assert.strictEqual(yield* fileSystem.readFileString(file), `${Redacted.value(key)}\n`)
      assert.strictEqual(yield* modeOf(file), 0o600)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

/** Gives `content` to each call in pieces of at most `piece` bytes, as a read may come back short. */
const pieces =
  (content: Uint8Array, piece: number) => (buffer: Buffer, offset: number, length: number, position: number) =>
    Effect.sync(() => {
      const bytesRead = Math.max(0, Math.min(piece, length, content.length - position))
      buffer.set(content.subarray(position, position + bytesRead), offset)
      return bytesRead
    })

describe("KeyFile.readBounded", () => {
  it.effect.prop(
    "reads a file whole up to the bound, however short each read comes back, and nothing of one longer",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_100 })),
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_100 }))
    ],
    ([size, piece]) =>
      Effect.gen(function*() {
        const content = Uint8Array.from({ length: size }, (_, index) => index % 251)
        const read = yield* KeyFile.readBounded(pieces(content, piece), KeyFile.maxKeyFileBytes)
        if (size > KeyFile.maxKeyFileBytes) assert.isUndefined(read)
        else assert.deepStrictEqual(read === undefined ? undefined : Uint8Array.from(read), content)
      })
  )
})

describe("KeyFile.sameEntry", () => {
  it("takes one entry's numbers as one, whether they are given signed or unsigned", () => {
    const top = 2n ** 64n - 1n
    assert.isTrue(KeyFile.sameEntry({ dev: -1n, ino: -5n }, { dev: top, ino: top - 4n }))
    assert.isTrue(KeyFile.sameEntry({ dev: 66_311n, ino: 2n ** 63n + 5n }, { dev: 66_311n, ino: -(2n ** 63n) + 5n }))
    assert.isFalse(KeyFile.sameEntry({ dev: 66_311n, ino: 12n }, { dev: 66_311n, ino: 13n }))
    assert.isFalse(KeyFile.sameEntry({ dev: 1n, ino: 12n }, { dev: 2n, ino: 12n }))
    assert.isFalse(KeyFile.sameEntry({ dev: 1n, ino: undefined }, { dev: 1n, ino: undefined }))
  })
})
