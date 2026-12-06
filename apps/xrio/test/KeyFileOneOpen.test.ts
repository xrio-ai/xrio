// SPDX-License-Identifier: AGPL-3.0-only
// On Windows, the key file and the Engine's record are read through one
// handle on the entry at their name, which gives their access list with their
// bytes. These cases change the name in the gaps a reader had that opened the
// name with Node's `open`, which follows a link, and read its list by the path
// after its bytes, comparing what `lstat` gave before and after: they wrap
// Node's `open`, and its handle's reads, and the file system's `lstat`, none of
// which the one-handle reader calls.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Storage } from "@xrio-dev/engine"
import { icacls } from "@xrio-dev/engine/test/Icacls"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem, Option, type Path, Redacted } from "effect"
import { readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { vi } from "vitest"
import { makeEngineKey } from "xrio-contract"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as KeyFile from "../src/KeyFile.ts"

/** What a case wants run as a call it wraps is made on a path, and whether it ran. */
interface Hook {
  readonly path: string
  readonly run: () => void
}

/** The hooks this file's cases set, and the one runner of a hook, which `vi.mock`'s factory, hoisted, can reach. */
const hooks = vi.hoisted(() => {
  const state = {
    /** Run just before Node's `open` of its path. */
    beforeOpen: undefined as Hook | undefined,
    /** Run once a read through a handle Node's `open` gave for its path finds the end of the file. */
    atEnd: undefined as Hook | undefined,
    ran: false,
    /** Runs `hook` once, where `path` is its path. */
    run: (hook: Hook | undefined, path: unknown) => {
      if (hook !== undefined && path === hook.path && !state.ran) {
        state.ran = true
        hook.run()
      }
    }
  }
  return state
})

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      hooks.run(hooks.beforeOpen, args[0])
      const handle = await actual.open(...args)
      // Each read, with the hook run once a read gives no byte, before the reader goes on.
      handle.read = new Proxy(handle.read.bind(handle), {
        apply: (target, self, given: ReadonlyArray<unknown>) => {
          const reading: unknown = Reflect.apply(target, self, given)
          return reading instanceof Promise
            ? reading.then((result: unknown) => {
              if (typeof result === "object" && result !== null && "bytesRead" in result && result.bytesRead === 0) {
                hooks.run(hooks.atEnd, args[0])
              }
              return result
            })
            : reading
        }
      })
      return handle
    }
  }
})

/** The Users group, every account of the machine. */
const users = "S-1-5-32-545"

/** A reader of a private file in a state directory, with a text it takes there and what it gives of one. */
interface Reader {
  readonly what: string
  readonly name: string
  readonly text: () => string
  readonly read: (
    directory: string
  ) => Effect.Effect<string, { readonly reason: string }, FileSystem.FileSystem | Path.Path>
}

/** A key as the key file holds it. */
const keyText = () => `${Redacted.value(makeEngineKey())}\n`

/** The text of a record of an Engine at a port of its own, so that each record is told apart by its URL. */
const recordText = () => {
  const port = 1_024 + Math.floor(Math.random() * 60_000)
  return JSON.stringify({ pid: port, url: `http://127.0.0.1:${port}` })
}

const readers: ReadonlyArray<Reader> = [
  {
    what: "xrio's read of the key file",
    name: KeyFile.fileName,
    text: keyText,
    read: (directory) => Effect.map(KeyFile.read(directory), (key) => `${Redacted.value(key)}\n`)
  },
  {
    what: "an Engine's read of the key file as it starts",
    name: KeyFile.fileName,
    text: keyText,
    read: (directory) => Effect.map(KeyFile.ensure(directory), (key) => `${Redacted.value(key)}\n`)
  },
  {
    what: "the read of the Engine's record",
    name: EngineRecord.recordFileName,
    text: recordText,
    read: (directory) =>
      Effect.map(
        EngineRecord.readRecord(directory),
        (record) => Option.isSome(record) ? JSON.stringify({ pid: record.value.pid, url: record.value.url }) : "none"
      )
  }
]

/** A new state directory, private as an Engine opens it, resolved as the system reads it, removed with the scope. */
const stateDirectory = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* Storage.openStateDirectory(
    join(yield* systemPath(yield* fileSystem.makeTempDirectoryScoped()), "state")
  )
})

describe.runIf(process.platform === "win32")("the Engine's private files on Windows, read through one open", () => {
  for (const reader of readers) {
    it.effect(`${reader.what} takes no file others may read with the list of another put at its name meanwhile`, () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const file = join(directory, reader.name)
        const kept = join(directory, "kept")
        const aside = join(directory, "aside")
        // At the name, a file other users may read; beside it, a private one, made as the folder passes its list on.
        const shared = reader.text()
        writeFileSync(file, shared)
        icacls(file, "/grant", `*${users}:(R)`)
        writeFileSync(kept, reader.text())
        // Once its bytes are read through an open by the name, the private file is put at the name, where a list
        // read by the path finds it; and just before an `lstat` that follows, the shared file is put back, so that
        // the entry read before and after is the one whose bytes were read.
        let restored = false
        hooks.ran = false
        hooks.atEnd = {
          path: file,
          run: () => {
            renameSync(file, aside)
            renameSync(kept, file)
          }
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => (hooks.atEnd = undefined)))
        const live = yield* FileSystem.FileSystem
        const read = yield* Effect.flip(
          reader.read(directory).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...live,
              lstat: (at) =>
                Effect.suspend(() => {
                  if (at === file && hooks.ran && !restored) {
                    restored = true
                    renameSync(file, kept)
                    renameSync(aside, file)
                  }
                  return live.lstat(at)
                })
            })
          )
        )
        // The one open reads the file at the name with its own list, and calls neither Node's `open` nor `lstat`.
        // Where a reader read the list by the path after the bytes, it took the shared file's bytes with the private
        // file's list.
        assert.isFalse(hooks.ran)
        assert.include(read.reason, "other users may read")
        assert.include(read.reason, `${users} (Users)`)
        assert.strictEqual(readFileSync(file, "utf8"), shared)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

    it.effect(`${reader.what} takes the file at its name, never through a link to it put there between a look and an open`, () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const file = join(directory, reader.name)
        const aside = join(directory, "aside")
        const text = reader.text()
        writeFileSync(file, text)
        // Just before an open by the name, the file is moved aside in the folder and a link to it, the very same
        // file, put at its name, which such an open follows.
        hooks.ran = false
        hooks.beforeOpen = {
          path: file,
          run: () => {
            renameSync(file, aside)
            symlinkSync(aside, file, "file")
          }
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => (hooks.beforeOpen = undefined)))
        const taken = yield* reader.read(directory)
        // The one open reads the file at the name as itself, and the name is never made a link. Where a reader
        // opened the name with Node's `open`, the file it read was not the entry `lstat` found at the name before.
        assert.isFalse(hooks.ran)
        assert.strictEqual(taken, text)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
  }
})
