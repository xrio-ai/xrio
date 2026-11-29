// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { systemPath } from "@xrio/engine/test/Paths"
import { listen } from "@xrio/engine/test/Servers"
import { Effect, FileSystem, Schema } from "effect"
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { vi } from "vitest"
import { runningLine, stoppedLine } from "../src/EngineLines.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineNotRunning, engineUnavailable } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { withVariable } from "./ProcessVariable.ts"
import { xrio } from "./Xrio.ts"

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

/** A state directory of the test's own, resolved as Storage resolves one. */
const stateDirectory = Effect.flatMap(
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectoryScoped()),
  systemPath
)

/** A key as an Engine writes its key file: 32 random bytes, in base64url, and a line break. */
const newKey = () => `${randomBytes(32).toString("base64url")}\n`

/**
 * A stand-in for an Engine on `directory`: a process that holds it with a
 * record naming a listener of the test's own on `127.0.0.1`, which answers
 * every request as `answer` says, with whether it carried the key file's key
 * and its path, and the key file. Gives the holder and the requests the listener received.
 */
const standIn = (
  directory: string,
  answer: (keyed: boolean, path: string) => { readonly status: number; readonly body: string }
) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const key = newKey()
    yield* fileSystem.writeFileString(join(directory, KeyFile.fileName), key, { mode: 0o600 })
    const received: Array<IncomingMessage> = []
    const server = createServer((request, response) => {
      received.push(request)
      const answered = answer(request.headers.authorization === `Bearer ${key.trim()}`, request.url ?? "")
      response.writeHead(answered.status, { "content-type": "application/json" })
      response.end(answered.body)
    })
    const port = yield* listen(server, new Set<Socket>())
    const holder = yield* EngineRecordProcess.start(directory, `http://127.0.0.1:${port}`)
    assert.strictEqual(holder.line, "held")
    return { holder, received }
  })

/** What a stand-in Engine says of itself: Xrio Browser, and a newer build its release check warns of. */
const description = {
  browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
  releaseCheck: {
    state: "newer",
    version: "156.0.8078.95",
    warning: "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.80"
  }
} as const

/**
 * The answers an Engine gives with the key, its health and what it says of
 * itself (`description`) at `GET /v1/engine`, and the refusal it gives
 * without.
 */
const engineAnswer = (keyed: boolean, path = "/v1/health") =>
  !keyed
    ? { status: 401, body: JSON.stringify({ error: { type: "unauthorized", message: "no key" } }) }
    : path === "/v1/engine"
    ? { status: 200, body: JSON.stringify({ data: description, meta: { requestId: "r2" } }) }
    : { status: 200, body: JSON.stringify({ data: { status: "ok" }, meta: { requestId: "r1" } }) }

/** Runs `xrio <args>` as a process of its own, with `env` over a bare environment, to its end. */
const xrioProcess = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) =>
  Effect.callback<{ readonly code: number; readonly stdout: string; readonly stderr: string }>((resume) => {
    execFile(
      process.execPath,
      [main, ...args],
      { env: { PATH: process.env["PATH"] ?? "", ...env } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1
        resume(Effect.succeed({ code, stdout, stderr }))
      }
    )
  })

describe("Finder.findOrStart with an Engine running", () => {
  it.live("finds it whatever the variables for one it would start, a variable too long or an XRIO_PORT no port", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const { holder } = yield* standIn(directory, engineAnswer)
      const tooLong = { XRIO_ALLOW: "a".repeat(Finder.maxVariableBytes) }
      assert.strictEqual((yield* Finder.findOrStart(directory, { variables: tooLong })).pid, holder.child.pid)
      const found = yield* withVariable("XRIO_PORT", "port-text-9", Finder.findOrStart(directory))
      assert.strictEqual(found.pid, holder.child.pid)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("xrio status and xrio stop", () => {
  it.effect("say no Engine runs on a state directory that does not exist, and create none", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const missing = join(yield* stateDirectory, "missing")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineNotRunning, command)
        assert.include(ran.stderr, `No Engine runs on ${missing}, which does not exist`, command)
        assert.strictEqual(ran.stdout, "", command)
      }
      assert.isFalse(yield* fileSystem.exists(missing))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("say no Engine runs on a state directory no Engine holds", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      // A folder as one only xrio fetch has run on: its mode as the user left it, and no lock file.
      yield* fileSystem.chmod(directory, 0o755)
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(ran.code, engineNotRunning, command)
        assert.include(ran.stderr, `No Engine runs on ${directory}`, command)
      }
      assert.deepStrictEqual(yield* fileSystem.readDirectory(directory), [])
      assert.strictEqual((yield* fileSystem.stat(directory)).mode & 0o777, 0o755)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "neither name nor stop a process that holds the state directory but does not answer at its record's URL",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const fileSystem = yield* FileSystem.FileSystem
        // Its record names a port where nothing listens, as a process that is not the Engine it claims would.
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
        assert.strictEqual(holder.line, "held")
        // Its key file, as an Engine writes one before it listens.
        const keyFile = join(directory, KeyFile.fileName)
        const key = newKey()
        yield* fileSystem.writeFileString(keyFile, key, { mode: 0o600 })
        const before = (yield* fileSystem.readDirectory(directory)).toSorted()
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, engineUnavailable)
        assert.include(status.stderr, `An Engine holds ${directory} but was not found running within 10s`)
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable)
        assert.include(stop.stderr, "so it was not asked to stop")
        // A SIGTERM would have ended the holder, which lets the state directory go as it ends.
        yield* Effect.sleep("500 millis")
        assert.strictEqual((yield* EngineRecord.look(directory))._tag, "Running", "the holder still holds it")
        // Neither command wrote in the state directory, nor removed anything there.
        assert.deepStrictEqual((yield* fileSystem.readDirectory(directory)).toSorted(), before)
        assert.strictEqual(yield* fileSystem.readFileString(keyFile), key)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live("name the key file, not the record, when the key file cannot be used", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const directory = yield* stateDirectory
      const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
      assert.strictEqual(holder.line, "held")
      const keyFile = join(directory, KeyFile.fileName)
      yield* fileSystem.writeFileString(keyFile, newKey())
      yield* fileSystem.chmod(keyFile, 0o644)
      const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(status.code, engineUnavailable)
      assert.include(status.stderr, `The key file ${keyFile} cannot be used: other users may read or change it`)
      assert.notInclude(status.stderr, "record")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live(
    "say no Engine runs, with 14, when the Engine's process is gone by the time it is asked to stop",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* standIn(directory, engineAnswer)
        // A process that has ended and been reaped, whose id no process has now: the record names it, as the
        // record of an Engine that ended between the look that found it and the signal would.
        const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
        yield* EngineRecordProcess.exited(gone)
        const found = yield* EngineRecord.look(directory)
        const url = found._tag === "Running" ? found.record.url : ""
        writeFileSync(join(directory, EngineRecord.recordFileName), JSON.stringify({ pid: gone.pid, url }), {
          mode: 0o600
        })
        // The signal to that id answers as the system does for an id no process has, so that no signal reaches
        // a process given the id since.
        const kill = process.kill.bind(process)
        const signals = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (target !== gone.pid || signal !== "SIGTERM") return kill(target, signal)
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
        })
        yield* Effect.addFinalizer(() => Effect.sync(() => signals.mockRestore()))
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineNotRunning, stop.stderr)
        assert.include(
          stop.stderr,
          `No Engine runs on ${directory}: its process ${gone.pid} ended before it was asked to stop`
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live("name and stop a holder that answers as an Engine does, and only once it has", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      const { holder, received } = yield* standIn(directory, engineAnswer)
      const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(status.code, 0, status.stderr)
      assert.include(status.stdout, `An Engine runs on ${directory}: process ${holder.child.pid}`)
      // Then what it says of itself, asked after its health, on a line of its own.
      assert.include(
        status.stdout,
        "\nIt runs Xrio Browser 156.0.8078.80; the release check warns: A newer security build of Xrio Browser, "
          + "156.0.8078.95, is available: this Engine runs 156.0.8078.80\n"
      )
      assert.deepStrictEqual(received.map((request) => `${request.method} ${request.url}`), [
        "GET /v1/health",
        "GET /v1/engine"
      ])
      const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(stop.code, 0, stop.stderr)
      assert.include(stop.stdout, `Stopped the Engine on ${directory}: process ${holder.child.pid}`)
      // The holder has ended: its exit reaches this process as an event, which may come a moment after `xrio stop`
      // saw the process gone.
      yield* EngineRecordProcess.exited(holder.child).pipe(
        Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
      )
      assert.deepStrictEqual(yield* EngineRecord.look(directory), { _tag: "None" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live("say an Engine that does not say what it runs runs, with exit code 0", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // Its health with the key, and nothing it says of itself, as a server that does not serve the route.
      const { holder } = yield* standIn(
        directory,
        (keyed, path) => path === "/v1/engine" ? { status: 404, body: "{}" } : engineAnswer(keyed)
      )
      const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(status.code, 0, status.stderr)
      const [running, said, ...rest] = status.stdout.split("\n")
      assert.include(running, `An Engine runs on ${directory}: process ${holder.child.pid}, at http://127.0.0.1:`)
      assert.strictEqual(said, "It did not say which browser it runs or what its release check has found")
      assert.deepStrictEqual(rest, [""])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 60_000)

  it.live(
    "write the state directory's path without a URL's secrets a folder of it holds, naming and stopping it",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder whose path holds a URL with a password, as a path the system resolved writes `https://u:p@host`.
        const base = yield* stateDirectory
        const directory = join(base, "https:", "reader:sample-password@example.test", "state")
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        assert.notInclude(status.stdout, "sample-password")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `process ${holder.child.pid}`)
        assert.notInclude(stop.stdout, "sample-password")
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "keep the process and URL whole in their lines when the state directory's path reads as a URL with a fragment",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder name the cleaning of URL secrets reads as a URL whose fragment runs to the end of the line.
        const directory = join(yield* stateDirectory, "states", "archive:2026", "#2")
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        const { url } = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
          readFileSync(join(directory, EngineRecord.recordFileName), "utf8")
        )
        assert.include(status.stdout, `: process ${holder.child.pid}, at ${url}`)
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `: process ${holder.child.pid}`)
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "cut a URL's query a line break in the state directory's path would hide, keeping the process",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // A folder `https:` holding one whose name has a line feed before a query: read line by line, the query would
        // be on a line with no URL before it.
        const directory = join(yield* stateDirectory, "https:", "reader.example\n?token=sample-secret")
        yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 })
        const { holder } = yield* standIn(directory, engineAnswer)
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `: process ${holder.child.pid}, at http://127.0.0.1:`)
        assert.notInclude(status.stdout, "sample-secret")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, 0, stop.stderr)
        assert.include(stop.stdout, `: process ${holder.child.pid}`)
        assert.notInclude(stop.stdout, "sample-secret")
        yield* EngineRecordProcess.exited(holder.child).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.die("the holder did not end") })
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect("say a state directory under a path that reads as a URL with a fragment does not exist, saying so whole", () =>
    Effect.gen(function*() {
      const missing = join(yield* stateDirectory, "states", "archive:2026", "#2", "state")
      for (const command of ["status", "stop"]) {
        const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineNotRunning, ran.stderr)
        assert.include(ran.stderr, ", which does not exist")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "take a 200 that is not an Engine's health answer for no Engine answering, and signal nothing",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // As a development server with a fallback route answers every path.
        const { holder } = yield* standIn(directory, () => ({ status: 200, body: "<!doctype html><p>Welcome</p>" }))
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, engineUnavailable)
        assert.include(status.stderr, "was not found running within 10s")
        const stop = yield* xrio(["stop"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(stop.code, engineUnavailable)
        assert.isNull(holder.child.exitCode)
        assert.strictEqual((yield* EngineRecord.look(directory))._tag, "Running", "the holder still holds it")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "send the health request and the one for what it says of itself straight to the Engine, never through a proxy",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const { holder, received } = yield* standIn(directory, engineAnswer)
        // A proxy of the test's own, which records what reaches it, as Node's environment proxy would be used.
        const proxied: Array<string> = []
        const proxy = createServer((request, response) => {
          proxied.push(`${request.method} ${request.url}`)
          response.writeHead(502)
          response.end()
        })
        const proxyPort = yield* listen(proxy, new Set<Socket>())
        const configFile = join(yield* stateDirectory, "xrio.yaml")
        yield* fileSystem.writeFileString(configFile, "")
        const status = yield* xrioProcess(["status"], {
          XRIO_STATE_DIRECTORY: directory,
          XRIO_CONFIG: configFile,
          HOME: yield* stateDirectory,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          http_proxy: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: "",
          no_proxy: ""
        })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        assert.deepStrictEqual(proxied, [])
        assert.deepStrictEqual(received.map((request) => request.url), ["/v1/health", "/v1/engine"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "take a record only once it is found the same after the Engine at its URL has answered",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const recordFile = join(directory, EngineRecord.recordFileName)
        // An Engine that replaced the holder's record between a client's read and its answer, as one started after a
        // killed Engine does: the holder's process must not be named for it.
        let replaced = false
        const { holder } = yield* standIn(directory, (keyed) => {
          if (!replaced) {
            replaced = true
            const url = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
              readFileSync(recordFile, "utf8")
            ).url
            writeFileSync(recordFile, JSON.stringify({ pid: process.pid, url }), { mode: 0o600 })
          }
          return engineAnswer(keyed)
        })
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.notInclude(status.stdout, `process ${holder.child.pid},`)
        assert.include(status.stdout, `process ${process.pid},`)
        assert.isTrue(yield* fileSystem.exists(recordFile))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live.skipIf(process.getuid?.() === 0)(
    "name a lock file they cannot read, rather than saying no Engine runs",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
        assert.strictEqual(holder.line, "held")
        const lockFile = join(directory, EngineRecord.lockFileName)
        yield* fileSystem.chmod(lockFile, 0o000)
        for (const command of ["status", "stop"]) {
          const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: directory } })
          assert.strictEqual(ran.code, engineUnavailable, command)
          assert.include(ran.stderr, `The Engine's file ${lockFile} cannot be used: it cannot be read`, command)
        }
        yield* fileSystem.chmod(lockFile, 0o600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "keep the key out of what Node writes with NODE_DEBUG=net as it sends the health request",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* stateDirectory
        const { holder } = yield* standIn(directory, engineAnswer)
        const key = (yield* fileSystem.readFileString(join(directory, KeyFile.fileName))).trim()
        const configFile = join(yield* stateDirectory, "xrio.yaml")
        yield* fileSystem.writeFileString(configFile, "")
        const status = yield* xrioProcess(["status"], {
          XRIO_STATE_DIRECTORY: directory,
          XRIO_CONFIG: configFile,
          HOME: yield* stateDirectory,
          NODE_DEBUG: "net,http"
        })
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `process ${holder.child.pid}`)
        // Node wrote its debugging lines, and none of them holds the key.
        assert.include(status.stderr, "NET")
        assert.notInclude(status.stderr, key)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it("write the state directory as the terminal shows it, its format characters escaped", () => {
    assert.strictEqual(
      runningLine("/data/\u202Eetats", { pid: 4242, url: "http://127.0.0.1:43517" }),
      "An Engine runs on /data/\\u202eetats: process 4242, at http://127.0.0.1:43517"
    )
    assert.strictEqual(
      stoppedLine("/data/\u001b[31mstate", 4242),
      "Stopped the Engine on /data/\\u001b[31mstate: process 4242"
    )
  })
})
