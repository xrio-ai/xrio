// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Redacted, Result } from "effect"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync, symlinkSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { setTimeout } from "node:timers/promises"
import { inspect } from "node:util"
import { dataVariableOf, engineKeyForm, makeEngineKey, replacementMeaning } from "xrio-contract"
import { addressBook, sidBytes, user } from "xrio-contract/test/StandIns"
import { firstFfiRelease } from "xrio-contract/windows"
import { InvalidOptions, KeyUnavailable } from "../src/ClientError.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { key } from "./StandIn.ts"
import { icacls, makePrivate, onWindows, users } from "./WindowsFolders.ts"

/**
 * A new directory of the test's own, removed when the test's scope closes:
 * on Windows made private as the Engine makes a state directory, so that a
 * key file written in it is one the Engine takes.
 */
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "xrio-sdk-key-"))),
  (made) => Effect.promise(() => rm(made, { recursive: true, force: true }))
).pipe(Effect.tap(makePrivate))

/** What reading the key file of `stateDirectory` gives: the key, or why there is none. */
const readIn = (stateDirectory: string) =>
  KeyFile.read(stateDirectory).pipe(
    Effect.map(Redacted.value),
    Effect.catchTag("KeyUnavailable", (refused) => Effect.succeed(refused))
  )

/** Why the key file is refused on Windows at a name that is a link or a junction. */
const linkOrJunction = "it is a symbolic link or a junction, which is not followed"

/** Why there is no key file at its name. */
const noSuchFile = "there is no such file; xrio serve writes it as it starts"

/** Why reading the key file of `stateDirectory` was refused, or the key where it was not. */
const refusedIn = (stateDirectory: string) =>
  Effect.map(readIn(stateDirectory), (read) => (read instanceof KeyUnavailable ? read.reason : read))

/** The text of a string Windows takes, as UTF-16 with its NUL at the end. */
const wideText = (buffer: Buffer) => buffer.toString("utf16le").replace(/\0$/u, "")

/** A Node program that serves a named pipe at its first argument, answering each connection with its second and ending it, and prints a line as it listens and at each connection. */
const pipeServer = `
const [name, line] = process.argv.slice(1)
const server = require("node:net").createServer((socket) => {
  process.stdout.write("connected\\n")
  socket.on("error", () => undefined)
  socket.end(line)
})
server.listen(name, () => process.stdout.write("listening\\n"))
`

/** How long the pipe's server is given to say it listens, in real time. */
const readyWithin = 10_000

/**
 * A named pipe of the test's own at `name`, which answers whatever connects
 * with a key, served by a Node process of its own, so that a read this
 * process makes on its own thread, as the client's read on Windows is, cannot
 * hold its server; with how many connections it has printed. The process is
 * the scope's resource from its start, so it is ended as the scope closes
 * whatever follows, and its output is read in whole lines. It is ready once
 * it prints that it listens; its exit or its error before that, or no such
 * line within `readyWithin`, fails it, saying which.
 */
const servedPipe = (name: string) =>
  Effect.gen(function*() {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spawn(process.execPath, ["-e", pipeServer, name, key], { stdio: ["ignore", "pipe", "ignore"] })
      ),
      (started) => Effect.sync(() => started.kill())
    )
    let connections = 0
    yield* Effect.callback<void, string>((resume) => {
      let partial = ""
      let settled = false
      const settle = (result: Effect.Effect<void, string>) => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        resume(result)
      }
      const timer = globalThis.setTimeout(
        () => settle(Effect.fail(`it did not say it listens within ${readyWithin} ms`)),
        readyWithin
      )
      server.stdout.setEncoding("utf8")
      server.stdout.on("data", (text: string) => {
        const lines = `${partial}${text}`.split("\n")
        partial = lines.pop() ?? ""
        for (const line of lines) {
          if (line === "connected") connections++
          if (line === "listening") settle(Effect.void)
        }
      })
      server.on("error", (error) => settle(Effect.fail(`it could not be started: ${error.message}`)))
      server.on("exit", (code, signal) => settle(Effect.fail(`it exited before it listened, with ${code ?? signal}`)))
    })
    return { connections: () => connections }
  })

/** Time for the pipe's server to print a line a read connected it with, in real time whatever clock the test runs. */
const lineTime = Effect.promise(() => setTimeout(1_000))

/** What reading a key file of `mode`, in a state directory of the test's own, gives: the key, or why there is none. */
const readWith = (mode: number) =>
  Effect.gen(function*() {
    const stateDirectory = yield* directory
    const file = join(stateDirectory, "engine.key")
    yield* Effect.promise(() => writeFile(file, key, { mode: 0o600 }))
    yield* Effect.promise(() => chmod(file, mode))
    return yield* readIn(stateDirectory)
  })

/** `process.geteuid` as Deno gives it to a program not allowed to read the user (`--allow-sys`): it throws. */
const uidDenied = (): number => {
  throw new Error(`Requires sys access to "uid", run again with the --allow-sys flag`)
}

/**
 * Runs an effect with `process.geteuid` as `standIn`, or with none when it is
 * `undefined`, as a runtime that will not say which user it runs as, and puts
 * the process's own back when it ends.
 */
const withEffectiveUser = (standIn: (() => number) | undefined) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const own = Object.getOwnPropertyDescriptor(process, "geteuid")
      Object.defineProperty(process, "geteuid", { value: standIn, configurable: true, writable: true })
      return own
    }),
    () => effect,
    (own) =>
      Effect.sync(() => {
        if (own === undefined) Reflect.deleteProperty(process, "geteuid")
        else Object.defineProperty(process, "geteuid", own)
      })
  )

/** The reason `KeyFile` gives for a state directory it cannot find, as xrio serve could not find its own. */
const notFound = (reason: string) =>
  `the state directory cannot be found, as xrio serve could not find its own: ${reason}. Give the client its key or another state directory`

/** The reason given for a state directory that `variable` names and the Engine would not take as a path. */
const unusable = (variable: string) =>
  notFound(
    `${variable} holds a NUL character, U+FFFD or an unpaired surrogate: no system takes a NUL in a path, an unpaired `
      + `surrogate is written as U+FFFD's bytes, and ${replacementMeaning}`
  )

/** The default state directory found in `place`, or why there is none. */
const found = (place: KeyFile.Place) =>
  Result.match(KeyFile.defaultStateDirectory(place), {
    onSuccess: (path) => path,
    onFailure: (refused) => ({ refused: refused.reason })
  })

describe("KeyFile.defaultStateDirectory", () => {
  const home = "/home/user"

  it("is the one XRIO_STATE_DIRECTORY names, when it is set and not empty", () => {
    for (const platform of ["linux", "darwin"]) {
      assert.strictEqual(found({ platform, home, env: { XRIO_STATE_DIRECTORY: "/srv/xrio" } }), "/srv/xrio")
    }
    assert.strictEqual(
      found({ platform: "linux", home, env: { XRIO_STATE_DIRECTORY: "" } }),
      "/home/user/.local/share/xrio"
    )
  })

  it("is xrio in Application Support on macOS, and in XDG_DATA_HOME or ~/.local/share elsewhere", () => {
    assert.strictEqual(
      found({ platform: "darwin", home, env: { XDG_DATA_HOME: "/data" } }),
      "/home/user/Library/Application Support/xrio"
    )
    assert.strictEqual(found({ platform: "linux", home, env: { XDG_DATA_HOME: "/data" } }), "/data/xrio")
    // A relative XDG_DATA_HOME, which the XDG Base Directory Specification says to ignore.
    for (const data of [undefined, "", "data"]) {
      assert.strictEqual(
        found({ platform: "linux", home, env: { XDG_DATA_HOME: data } }),
        "/home/user/.local/share/xrio",
        String(data)
      )
    }
  })

  it("is joined as written, as the Engine joins it, so that a .. goes up from where a link leads", () => {
    assert.strictEqual(
      found({ platform: "linux", home, env: { XDG_DATA_HOME: "/work/link/.." } }),
      "/work/link/../xrio"
    )
    assert.strictEqual(found({ platform: "linux", home: "/", env: {} }), "/.local/share/xrio")
    assert.strictEqual(found({ platform: "linux", home, env: { XDG_DATA_HOME: "/data/" } }), "/data/xrio")
  })

  it("cannot be found from a relative home folder, or from a folder whose name holds U+FFFD, as the Engine's", () => {
    assert.deepStrictEqual(found({ platform: "linux", home: "user", env: {} }), {
      refused: notFound("HOME is not an absolute path, and XDG_DATA_HOME is unset, empty or relative")
    })
    assert.deepStrictEqual(found({ platform: "darwin", home: "", env: {} }), {
      refused: notFound("HOME is not an absolute path")
    })
    // A relative home is not used when XDG_DATA_HOME names a folder.
    assert.strictEqual(found({ platform: "linux", home: "user", env: { XDG_DATA_HOME: "/data" } }), "/data/xrio")
    assert.deepStrictEqual(found({ platform: "linux", home, env: { XDG_DATA_HOME: "/d\uFFFDta" } }), {
      refused: notFound(`XDG_DATA_HOME holds U+FFFD: ${replacementMeaning}`)
    })
    assert.deepStrictEqual(found({ platform: "linux", home: "/home/\uFFFD", env: {} }), {
      refused: notFound(`HOME holds U+FFFD: ${replacementMeaning}`)
    })
  })
})

/** A case of the contract's table of the default state directory, `StateDirectory.cases.json`, as this test reads it. */
interface StateDirectoryCase {
  readonly name: string
  readonly platform: string
  readonly home: string
  readonly dataHome: string | null
  readonly localAppData: string | null
  readonly path?: string
}

/** The contract's table, which its own test holds to its shapes, read whole. */
const stateDirectoryCases = (): ReadonlyArray<StateDirectoryCase> =>
  JSON.parse(readFileSync(new URL("../../contract/test/StateDirectory.cases.json", import.meta.url), "utf8")).cases

describe("KeyFile.defaultStateDirectory, by the contract's table", () => {
  it("is found from each place's environment where the table makes it, and refused where it refuses", () => {
    const cases = stateDirectoryCases()
    assert.isAbove(cases.length, 40)
    for (const each of cases) {
      const env = { XDG_DATA_HOME: each.dataHome ?? undefined, LOCALAPPDATA: each.localAppData ?? undefined }
      const result = KeyFile.defaultStateDirectory({ platform: each.platform, home: each.home, env })
      if (each.path === undefined) assert.isTrue(Result.isFailure(result), each.name)
      else assert.deepStrictEqual(result, Result.succeed(each.path), each.name)
    }
  })

  it("on Windows, is in LOCALAPPDATA, or in AppData\\Local in the profile's folder, as the Engine's is", () => {
    const home = "C:\\Users\\u"
    assert.strictEqual(
      found({ platform: "win32", home, env: { LOCALAPPDATA: "D:\\Local", XDG_DATA_HOME: "E:\\data" } }),
      "D:\\Local\\xrio\\State"
    )
    assert.strictEqual(
      found({ platform: "win32", home, env: { LOCALAPPDATA: "D:Local" } }),
      "C:\\Users\\u\\AppData\\Local\\xrio\\State"
    )
    assert.deepStrictEqual(found({ platform: "win32", home: "\\Users\\u", env: {} }), {
      refused: notFound(
        "USERPROFILE is not a fully qualified path, with a drive or a share, and LOCALAPPDATA is unset, empty or not fully qualified"
      )
    })
    assert.deepStrictEqual(found({ platform: "win32", home, env: { LOCALAPPDATA: "D:\\\uFFFD" } }), {
      refused: notFound(`LOCALAPPDATA holds U+FFFD: ${replacementMeaning}`)
    })
  })
})

/** The default state directory on `platform` found from `env` alone, or why there is none. */
const foundIn = (platform: string, home: string, env: Record<string, string>) =>
  KeyFile.defaultStateDirectoryOn(platform, home).pipe(
    Effect.catchTag("InvalidOptions", (refused) => Effect.succeed({ refused: refused.reason })),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )

describe("KeyFile.defaultStateDirectoryOn", () => {
  it.effect("reads LOCALAPPDATA on Windows whatever the case of its name, and XDG_DATA_HOME elsewhere", () =>
    Effect.gen(function*() {
      const home = "C:\\Users\\u"
      const env = { LocalAppData: "D:\\Local", XDG_DATA_HOME: "/srv/data" }
      assert.strictEqual(yield* foundIn("win32", home, env), "D:\\Local\\xrio\\State")
      assert.strictEqual(yield* foundIn("linux", "/home/u", env), "/srv/data/xrio")
      assert.strictEqual(
        yield* foundIn("darwin", "/Users/u", env),
        "/Users/u/Library/Application Support/xrio"
      )
      assert.strictEqual(
        yield* foundIn("win32", home, { XRIO_STATE_DIRECTORY: "D:\\state", LOCALAPPDATA: "D:\\Local" }),
        "D:\\state"
      )
      assert.strictEqual(yield* foundIn("win32", home, {}), "C:\\Users\\u\\AppData\\Local\\xrio\\State")
    }))
})

describe("KeyFile.defaultStateDirectory's named directory", () => {
  it("is refused where it holds what the Engine refuses in a path, and a character past U+FFFF is taken", () => {
    const home = "/home/user"

    for (const named of ["/srv/x\u0000y", "/srv/x\uFFFD", "/srv/x\uD800", "/srv/x\uDC00y"]) {
      assert.deepStrictEqual(
        found({ platform: "linux", home, env: { XRIO_STATE_DIRECTORY: named } }),
        { refused: unusable("XRIO_STATE_DIRECTORY") },
        JSON.stringify(named)
      )
    }
    assert.strictEqual(
      found({ platform: "linux", home, env: { XRIO_STATE_DIRECTORY: "/srv/\u{1F600}" } }),
      "/srv/\u{1F600}"
    )
    assert.deepStrictEqual(found({ platform: "linux", home: "/home/\u0000", env: {} }), { refused: unusable("HOME") })
  })
})

describe("KeyFile.read", () => {
  it.effect("takes the key the file holds, with space around it, and keeps it redacted", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* directory
      yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), ` ${key}\n\n`, { mode: 0o600 }))
      const read = yield* KeyFile.read(stateDirectory)
      assert.strictEqual(Redacted.value(read), key)
      assert.notInclude(inspect(read), key)
    }).pipe(Effect.scoped))

  it.effect("reads the key file of the state directory XRIO_STATE_DIRECTORY names when given none", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* directory
      yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key, { mode: 0o600 }))
      const read = yield* KeyFile.read(undefined).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { XRIO_STATE_DIRECTORY: stateDirectory } })
        )
      )
      assert.strictEqual(Redacted.value(read), key)
    }).pipe(Effect.scoped))

  /**
   * A folder of the test's own, `link` leading to `real/sub` in it, so that
   * `link/..` is `real`, where the key is written in `xrio`, and not the
   * folder `link` is in, as reading the `..` by the path's text would have it.
   */
  const throughLink = Effect.gen(function*() {
    const root = yield* directory
    yield* Effect.promise(() => mkdir(join(root, "real", "sub"), { recursive: true }))
    yield* Effect.promise(() => mkdir(join(root, "real", "xrio")))
    yield* Effect.promise(() => symlink(join(root, "real", "sub"), join(root, "link")))
    yield* Effect.promise(() => writeFile(join(root, "real", "xrio", "engine.key"), key, { mode: 0o600 }))
    return root
  })

  // Windows reads a `..` by the path's text, so there it goes up from the link itself.
  it.effect.skipIf(onWindows)(
    "reads the key file through a state directory whose .. follows a link, as the Engine opens it",
    () =>
      Effect.gen(function*() {
        const root = yield* throughLink
        const given = yield* KeyFile.read(`${root}/link/../xrio`)
        assert.strictEqual(Redacted.value(given), key)
        const named = yield* KeyFile.read(undefined).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { XRIO_STATE_DIRECTORY: `${root}/link/../xrio` } })
          )
        )
        assert.strictEqual(Redacted.value(named), key)
      }).pipe(Effect.scoped)
  )

  // XDG_DATA_HOME is read where the default state directory is in it, which is not macOS's.
  it.effect.skipIf(process.platform !== "linux")(
    "reads the key file through an XDG_DATA_HOME whose .. follows a link, on Linux",
    () =>
      Effect.gen(function*() {
        const root = yield* throughLink
        const read = yield* KeyFile.read(undefined).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { XDG_DATA_HOME: `${root}/link/..` } })
          )
        )
        assert.strictEqual(Redacted.value(read), key)
      }).pipe(Effect.scoped)
  )

  it.effect("fails with InvalidOptions naming why, for a state directory the Engine would not take", () =>
    Effect.gen(function*() {
      for (
        const [given, reason] of [
          ["", "it is empty"],
          [
            "/srv/\uFFFD",
            "as xrio serve would not take it either: it holds a NUL character, U+FFFD or an unpaired surrogate: no "
            + `system takes a NUL in a path, an unpaired surrogate is written as U+FFFD's bytes, and ${replacementMeaning}`
          ]
        ] as const
      ) {
        const refused = yield* Effect.flip(KeyFile.read(given))
        assert.instanceOf(refused, InvalidOptions, JSON.stringify(given))
        assert.include(
          refused instanceof InvalidOptions ? refused.reason : "",
          `the state directory given cannot be used: ${reason}`,
          JSON.stringify(given)
        )
      }
      const named = yield* Effect.flip(
        KeyFile.read(undefined).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { XRIO_STATE_DIRECTORY: "/srv/\uFFFD" } })
          )
        )
      )
      assert.instanceOf(named, InvalidOptions)
      assert.strictEqual(named instanceof InvalidOptions ? named.reason : "", unusable("XRIO_STATE_DIRECTORY"))
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "fails with InvalidOptions naming why, when the default state directory cannot be found, on Linux",
    () =>
      Effect.gen(function*() {
        const unreadable = yield* Effect.flip(
          KeyFile.read(undefined).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { XDG_DATA_HOME: "/srv/\uFFFD" } })
            )
          )
        )
        assert.instanceOf(unreadable, InvalidOptions)
        assert.strictEqual(
          unreadable instanceof InvalidOptions ? unreadable.reason : "",
          notFound(`XDG_DATA_HOME holds U+FFFD: ${replacementMeaning}`)
        )
      })
  )

  it.effect("fails with InvalidOptions, not a defect, when the program's configuration cannot give the variables", () =>
    Effect.gen(function*() {
      const failing = ConfigProvider.make(() =>
        Effect.fail(new ConfigProvider.SourceError({ message: "the configuration's source is down" }))
      )
      const read = yield* Effect.flip(
        KeyFile.read(undefined).pipe(Effect.provideService(ConfigProvider.ConfigProvider, failing))
      )
      assert.instanceOf(read, InvalidOptions)
      // macOS's default reads no variable of its own.
      const folder = dataVariableOf(process.platform)
      const names = folder === undefined ? "XRIO_STATE_DIRECTORY" : `XRIO_STATE_DIRECTORY and ${folder}`
      assert.include(read.message, `${names} cannot be read from the program's configuration`)
    }))

  it.effect("refuses a file that holds no key, or more than a key file holds, without saying what it holds", () =>
    Effect.gen(function*() {
      // 43 characters whose last no 32 bytes' encoding ends in, outside the contract's form, among them.
      for (const text of ["", "not a key", "a".repeat(43), `${key}x`, `${key}\n${key}`, `${key}${" ".repeat(1_024)}`]) {
        const stateDirectory = yield* directory
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), text, { mode: 0o600 }))
        const read = yield* readIn(stateDirectory)
        assert.instanceOf(read, KeyUnavailable, JSON.stringify(text.slice(0, 50)))
        if (!(read instanceof KeyUnavailable)) continue
        assert.strictEqual(read.reason, `it holds no key in the form of an Engine's key, which is ${engineKeyForm}`)
        assert.strictEqual(read.path, join(stateDirectory, "engine.key"))
        if (text !== "") assert.notInclude(read.message, text.trim())
      }
    }).pipe(Effect.scoped))

  // Windows keeps no such mode, and gives every file the same uid.
  it.effect.skipIf(process.platform === "win32")(
    "refuses a key file the group or other users have any right to, as the Engine does, and takes this user's alone",
    () =>
      Effect.gen(function*() {
        // Each right of the group's and of other users' alone, and the usual modes of a file left open to them.
        for (const mode of [0o601, 0o602, 0o604, 0o610, 0o620, 0o640, 0o644, 0o664, 0o666]) {
          const text = mode.toString(8).padStart(4, "0")
          const read = yield* readWith(mode)
          assert.instanceOf(read, KeyUnavailable, text)
          assert.strictEqual(
            read instanceof KeyUnavailable ? read.reason : "",
            `the group or other users have rights to it (mode ${text}), and the Engine refuses such a key file`
          )
          assert.notInclude(read instanceof KeyUnavailable ? read.message : "", key)
        }
        for (const mode of [0o600, 0o400, 0o700]) {
          assert.strictEqual(yield* readWith(mode), key, mode.toString(8))
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(process.platform === "win32")(
    "refuses a key file that belongs to another user, as the Engine does",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key, { mode: 0o600 }))
        // Its own file, taken for another user's, since a test cannot make a file of another user's.
        const uid = process.geteuid?.() ?? 0
        const refused = yield* Effect.flip(KeyFile.read(stateDirectory, { owner: uid + 1 }))
        assert.instanceOf(refused, KeyUnavailable)
        assert.strictEqual(
          refused instanceof KeyUnavailable ? refused.reason : "",
          `it belongs to another user (uid ${uid}), and the Engine refuses such a key file`
        )
        assert.notInclude(refused.message, key)
        assert.strictEqual(Redacted.value(yield* KeyFile.read(stateDirectory, { owner: uid })), key)
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(process.platform === "win32")(
    "refuses a key file whose owner cannot be checked, where the runtime will not say which user it runs as",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key, { mode: 0o600 }))
        for (const [standIn, name] of [[uidDenied, "a geteuid that throws"], [undefined, "no geteuid"]] as const) {
          const read = yield* readIn(stateDirectory).pipe(withEffectiveUser(standIn))
          assert.instanceOf(read, KeyUnavailable, name)
          assert.strictEqual(
            read instanceof KeyUnavailable ? read.reason : "",
            "the user this program runs as cannot be read, so whose the file is cannot be checked: "
              + "allow the program to read which user it runs as (in Deno, --allow-sys=uid), or give the client its key",
            name
          )
        }
        assert.strictEqual(yield* readIn(stateDirectory), key)
      }).pipe(Effect.scoped)
  )

  it.effect("refuses what is not a file, without following a link or waiting on a pipe", () =>
    Effect.gen(function*() {
      const missing = yield* directory
      const holdsDirectory = yield* directory
      yield* Effect.promise(() => mkdir(join(holdsDirectory, "engine.key")))
      const linked = yield* directory
      const elsewhere = join(yield* directory, "key")
      yield* Effect.promise(() => writeFile(elsewhere, key, { mode: 0o600 }))
      yield* Effect.promise(() => symlink(elsewhere, join(linked, "engine.key")))
      const underFile = yield* directory
      yield* Effect.promise(() => writeFile(join(underFile, "state"), "not a directory"))
      // Windows has no named pipe in a folder. On any other, one no process writes to: a read that waited on it
      // would never end.
      const piped = onWindows ? undefined : yield* directory
      if (piped !== undefined) execFileSync("mkfifo", [join(piped, "engine.key")])
      const cases: ReadonlyArray<readonly [string, string]> = [
        [missing, noSuchFile],
        [holdsDirectory, "it is not a file"],
        [linked, onWindows ? linkOrJunction : "it is a symbolic link, which is not followed"],
        // A state directory that is a file, whose key file the system cannot open: on Linux and macOS its code, not
        // its message; on Windows no such entry, as Windows says of a path through a file.
        [join(underFile, "state"), onWindows ? noSuchFile : "it cannot be read (ENOTDIR)"],
        ...(piped === undefined ? [] : [[piped, "it is not a file"] as const])
      ]
      for (const [stateDirectory, reason] of cases) {
        const read = yield* readIn(stateDirectory)
        assert.instanceOf(read, KeyUnavailable, reason)
        assert.strictEqual(read instanceof KeyUnavailable ? read.reason : "", reason)
        assert.strictEqual(
          read instanceof KeyUnavailable ? read.message : "",
          `The Engine's key file ${join(stateDirectory, "engine.key")} cannot be used: ${reason}`
        )
      }
    }).pipe(Effect.scoped))

  it.effect("refuses to read the key file on Windows where the runtime has no node:ffi, naming the Node release that has it", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* directory
      yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key, { mode: 0o600 }))
      // None, as on Node 24, and one that lacks a function the read calls.
      for (const module of [undefined, { dlopen: () => undefined, toBuffer: () => undefined }]) {
        const read = yield* readIn(stateDirectory).pipe(
          Effect.provideService(KeyFile.FfiHost, { windows: true, load: () => Promise.resolve(module) })
        )
        assert.instanceOf(read, KeyUnavailable, JSON.stringify(module))
        assert.strictEqual(
          read instanceof KeyUnavailable ? read.reason : "",
          `on Windows, who may read it is read through Node's node:ffi, which Node ${firstFfiRelease} and later have `
            + "and this runtime has not: run the client on such a Node, or give the client its key"
        )
      }
    }).pipe(Effect.scoped))

  it.effect("refuses the key file on Windows where the account this process runs as cannot be read", () =>
    Effect.gen(function*() {
      const stateDirectory = yield* directory
      yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key))
      // A node:ffi whose Windows functions refuse to open this process's token.
      const ffi = {
        dlopen: (library: string) => ({
          functions: library === "kernel32.dll"
            ? { GetCurrentProcess: () => 1n, CloseHandle: () => 1 }
            : { OpenProcessToken: () => 0 }
        }),
        toBuffer: () => Buffer.alloc(0),
        getRawPointer: () => 0n
      }
      const read = yield* refusedIn(stateDirectory).pipe(
        Effect.provideService(KeyFile.FfiHost, { windows: true, load: () => Promise.resolve(ffi) })
      )
      assert.strictEqual(
        read,
        "who may read it cannot be checked, since for this process the account it runs as could not be read: "
          + "its token could not be opened; give the client its key"
      )
    }).pipe(Effect.scoped))

  it.effect.runIf(onWindows)(
    "reads a key file only this user may read on Windows, and refuses one whose access list lets other users read it",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        const file = join(stateDirectory, "engine.key")
        yield* Effect.promise(() => writeFile(file, key))
        assert.strictEqual(yield* readIn(stateDirectory), key)
        icacls(file, "/grant", `*${users}:(R)`)
        const read = yield* readIn(stateDirectory)
        assert.instanceOf(read, KeyUnavailable)
        assert.strictEqual(
          read instanceof KeyUnavailable ? read.reason : "",
          `other users may read it (its access list lets ${users} (Users) read it), and the Engine refuses such a key file`
        )
        assert.notInclude(read instanceof KeyUnavailable ? read.message : "", key)
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "refuses on Windows a symbolic link at the key file's name to a private key, unfollowed",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        // The key kept aside, private as the folder passes its list on, and a link to it put at its name.
        const kept = join(stateDirectory, "kept.key")
        yield* Effect.promise(() => writeFile(kept, key))
        symlinkSync(kept, join(stateDirectory, "engine.key"), "file")
        assert.strictEqual(yield* refusedIn(stateDirectory), linkOrJunction)
        assert.strictEqual(readFileSync(kept, "utf8"), key)
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "refuses on Windows a junction at the key file's name to a private folder that holds a key",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        const inner = join(stateDirectory, "inner")
        yield* Effect.promise(() => mkdir(inner))
        yield* Effect.promise(() => writeFile(join(inner, "engine.key"), key))
        symlinkSync(inner, join(stateDirectory, "engine.key"), "junction")
        assert.strictEqual(yield* refusedIn(stateDirectory), linkOrJunction)
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "reads on Windows a state directory in its extended form as written, as Windows opens it, and refuses one with a . or .. part",
    () =>
      Effect.gen(function*() {
        const stateDirectory = yield* directory
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key))
        yield* Effect.promise(() => mkdir(join(stateDirectory, "inner")))
        const extended = `\\\\?\\${stateDirectory}`
        // Node's path module would read each as this state directory, where Windows opens it as written and finds no
        // such file; so whether anything is there cannot be read by Node, and the key file is refused. The key file's
        // name is joined as written, as the client joins it.
        for (const given of [`${extended}\\inner\\..`, `${extended}\\.`]) {
          const reason = yield* refusedIn(given)
          assert.include(reason, "whether it is there cannot be read: Node reads its name as", given)
          assert.notStrictEqual(reason, key, given)
        }
        assert.strictEqual(yield* refusedIn(extended), key)
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "reads on Windows a state directory whose name ends in a period or a space as Windows reads it, the one without, beside one with it",
    () =>
      Effect.gen(function*() {
        const parent = yield* directory
        // A private folder of the name an ordinary path reads, and for each end one of the name as written, made
        // through the extended form, which keeps a last period or space, private too and holding a key of its own.
        const plain = join(parent, "State")
        yield* Effect.promise(() => mkdir(plain))
        yield* Effect.promise(() => writeFile(join(plain, "engine.key"), key))
        assert.strictEqual(yield* refusedIn(plain), key)
        for (const name of ["State.", "State "]) {
          const ending = join(parent, name)
          const other = Redacted.value(makeEngineKey())
          yield* Effect.promise(() => mkdir(win32.toNamespacedPath(ending)))
          yield* Effect.promise(() => writeFile(win32.toNamespacedPath(join(ending, "engine.key")), other))
          // An ordinary path reads the folder of the name without its end, as Windows reads it and as the Engine
          // resolves its state directory, before the key file's name is joined to it; the extended form reads the one
          // of the name as written.
          assert.strictEqual(yield* refusedIn(ending), key, JSON.stringify(name))
          assert.strictEqual(yield* refusedIn(win32.toNamespacedPath(ending)), other, JSON.stringify(name))
          yield* Effect.promise(() => rm(win32.toNamespacedPath(ending), { recursive: true }))
        }
      }).pipe(Effect.scoped)
  )

  it.effect(
    "refuses on Windows a volume's device given as the state directory by the folder's rule, opening nothing, and opens the key file at a drive's root",
    () =>
      Effect.gen(function*() {
        // A node:ffi whose Windows functions read every path as Windows would read these, record each name opened, and
        // give a handle that is a pipe's, so that the read refuses it before it would ask the host whether anything is
        // at the name; the account is the contract's stand-in user, read from a token as the contract's tests give one.
        const opened: Array<string> = []
        const account = sidBytes(user)
        const addressOf = addressBook()
        const ffi = {
          dlopen: (library: string) => ({
            functions: library === "kernel32.dll"
              ? {
                GetCurrentProcess: () => 1n,
                CloseHandle: () => 1,
                GetFullPathNameW: (path: Buffer, _size: number, answer: Buffer) => {
                  const read = wideText(path).replaceAll("/", "\\")
                  answer.write(`${read}\0`, "utf16le")
                  return read.length
                },
                CompareStringOrdinal: () => 1,
                CreateFileW: (path: Buffer) => {
                  opened.push(wideText(path))
                  return 0x44n
                },
                // A pipe, as Windows' GetFileType numbers it.
                GetFileType: () => 3
              }
              : {
                OpenProcessToken: (_process: bigint, _access: number, token: Buffer) => {
                  token.writeBigUInt64LE(2n, 0)
                  return 1
                },
                GetTokenInformation: (_token: bigint, _kind: number, record: Buffer) => {
                  record.writeBigUInt64LE(addressOf(record) + 16n, 0)
                  account.copy(record, 16)
                  return 1
                }
              }
          }),
          toBuffer: () => Buffer.alloc(0),
          getRawPointer: addressOf
        }
        const onWindowsWith = Effect.provideService(KeyFile.FfiHost, {
          windows: true,
          load: () => Promise.resolve(ffi)
        })
        // The volume itself, by either form of its device's name, is refused by the folder's rule, with nothing opened.
        for (const volume of ["\\\\?\\Q:", "\\\\.\\Q:"]) {
          opened.length = 0
          const reason = yield* refusedIn(volume).pipe(onWindowsWith)
          assert.include(reason, `the folder it is in, ${volume}, is not read:`, volume)
          assert.include(reason, "names no drive and no share", volume)
          assert.deepStrictEqual(opened, [], volume)
        }
        // The drive's root, in each form, opens the key file there, and the refusal names it by Windows' reading: as
        // written in the extended form, and the root itself for `Q:/` too.
        for (
          const [root, named] of [
            ["\\\\?\\Q:\\", "\\\\?\\Q:\\engine.key"],
            ["Q:\\", "Q:\\engine.key"],
            ["Q:/", "Q:\\engine.key"]
          ] as const
        ) {
          opened.length = 0
          const read = yield* readIn(root).pipe(onWindowsWith)
          assert.instanceOf(read, KeyUnavailable, root)
          if (!(read instanceof KeyUnavailable)) continue
          assert.strictEqual(read.path, named, root)
          assert.strictEqual(read.reason, "it is no file or folder on a disk, as a pipe or another device is", root)
          assert.deepStrictEqual(opened, ["\\\\?\\Q:\\engine.key"], root)
        }
      })
  )

  it.effect.runIf(onWindows)(
    "reads on Windows a relative state directory from the client's working directory",
    () =>
      Effect.gen(function*() {
        const parent = yield* directory
        const stateDirectory = join(parent, "State")
        yield* Effect.promise(() => mkdir(stateDirectory))
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key))
        // The working directory moved to the parent for the case, and back after it.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = process.cwd()
            process.chdir(parent)
            return before
          }),
          (before) => Effect.sync(() => process.chdir(before))
        )
        for (const given of ["State", ".\\State", "State\\..\\State"]) {
          assert.strictEqual(yield* refusedIn(given), key, given)
        }
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "refuses on Windows a state directory in the pipe namespace, connecting to no pipe served there",
    () =>
      Effect.gen(function*() {
        const stateDirectory = `\\\\.\\pipe\\xrio-sdk-${randomBytes(6).toString("hex")}`
        const pipe = yield* servedPipe(`${stateDirectory}\\engine.key`)
        const reason = yield* refusedIn(stateDirectory)
        yield* lineTime
        assert.strictEqual(pipe.connections(), 0)
        assert.include(reason, "it names no drive and no share")
      }).pipe(Effect.scoped)
  )

  it.effect.runIf(onWindows)(
    "refuses on Windows a pipe reached through a share on this machine, connecting to no pipe served there",
    () =>
      Effect.gen(function*() {
        // A path through a server's share of pipes reaches its pipes, this machine's among them.
        const name = `xrio-sdk-${randomBytes(6).toString("hex")}`
        const pipe = yield* servedPipe(`\\\\.\\pipe\\${name}\\engine.key`)
        const stateDirectory = `\\\\localhost\\pipe\\${name}`
        const reason = yield* refusedIn(stateDirectory)
        yield* lineTime
        assert.strictEqual(pipe.connections(), 0)
        assert.include(reason, `it is in the share "pipe"`)
      }).pipe(Effect.scoped)
  )
})

describe("The tests' pipe server", () => {
  it.effect("fails at once, saying so, where its process exits before it listens", () =>
    Effect.gen(function*() {
      // A name in a folder that does not exist, where no pipe or socket can be made, so the server exits at its start.
      const started = Date.now()
      const failed = yield* Effect.flip(
        servedPipe(join(tmpdir(), `xrio-sdk-none-${randomBytes(6).toString("hex")}`, "x"))
      )
      assert.include(failed, "it exited before it listened")
      assert.isBelow(Date.now() - started, readyWithin)
    }).pipe(Effect.scoped))
})
