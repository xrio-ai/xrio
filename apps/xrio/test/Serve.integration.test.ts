// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Batcher } from "@xrio-ai/engine"
import { ArticleSite, engineLayer } from "@xrio-ai/engine/test/ArticleSite"
import { type Export, makeCollector } from "@xrio-ai/engine/test/Collector"
import { listenerInodes, listeningOf, stillListening } from "@xrio-ai/engine/test/ProcessListeners"
import { freePort, listen, unusedPort } from "@xrio-ai/engine/test/Servers"
import { Duration, Effect, Exit, Fiber, FileSystem, Redacted, Schedule, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { delimiter, dirname, join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  BatchRequest,
  EngineDescriptionResponse,
  EngineSettings,
  ErrorBody,
  HealthResponse,
  HttpUrl,
  makeEngineKey,
  maxRequestBodyBytes
} from "xrio-contract"
import { logFileLine } from "../src/EngineLines.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineNotRunning, engineRunning, engineUnavailable } from "../src/ExitCode.ts"
import * as KeyFile from "../src/KeyFile.ts"
import * as LogFile from "../src/LogFile.ts"
import { settingValue } from "../src/SettingsDigest.ts"
import * as FinderProcess from "./FinderProcess.ts"
import { inContainer, ownAddress } from "./Isolation.ts"
import { answerTo, connection, connectRequest, exchange } from "./RawHttp.ts"
import { otherKey } from "./RestClient.ts"
import {
  endEngines,
  environmentFor,
  executablePath,
  type Launched,
  main,
  places,
  recordedEngine,
  serve,
  stillOurs,
  type Where
} from "./ServeProcess.ts"

/**
 * Runs `node <script> <args>` with `where`'s environment, and `env` over it,
 * `undefined` leaving a variable out, to its end, and gives its code and what
 * it wrote.
 */
const runToEnd = (
  where: Where,
  script: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = {}
) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const environment = Object.fromEntries(
      Object.entries({ ...environmentFor(where), ...env }).filter((entry): entry is [string, string] =>
        entry[1] !== undefined
      )
    )
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [script, ...args], { env: environment }))
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr)),
      handle.exitCode
    ], { concurrency: "unbounded" })
    return { code, stdout, stderr }
  }).pipe(Effect.scoped)

/** Each process `ps` lists, by its id, its parent's and its process group's. */
const processes = () =>
  execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" }).trim().split("\n").map((line) => {
    const [pid = 0, ppid = 0, pgid = 0] = line.trim().split(/\s+/).map(Number)
    return { pid, ppid, pgid }
  })

/** Whether `pid` has ended: `ps` lists none with that id, or lists it as one that has exited, `Z`, unread by any parent. */
const hasEnded = (pid: number) => {
  const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()
  return stat === "" || stat.startsWith("Z")
}

/** Waits until `holds` holds, looking every 100 ms, and fails with `what` if it does not within `within`. */
const until = (holds: () => boolean, what: string, within: Duration.Input = "30 seconds") =>
  Effect.sync(holds).pipe(
    Effect.repeat({ until: (held) => held, schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(`${what} did not happen in time`) }),
    Effect.asVoid
  )

/**
 * The Engines a test's clients started on `stateDirectory`, each by its
 * process and, on Linux, its start: those the clients wrote to `startedFile`
 * as they started them, and the one the Engine record names. An Engine still
 * starting is waited for first, up to the finder's 60 s, past it by at most one
 * look's synchronous read of the lock, as the finder's own look is bounded:
 * where the case `succeeded`, while an Engine holds the state directory with
 * no record yet; where it did not, as one cut at its time out, which may have
 * cut a client between its Engine's spawn and the line naming it, until an
 * Engine holds it with a record whose process is still that record's, a look
 * that fails keeping it waiting. An Engine whose start is cut before the line
 * that names it, and that writes no record within those 60 s, is not found, a
 * stated limit of this cleanup.
 */
const startedEngines = (stateDirectory: string, startedFile: string, succeeded: boolean) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const pending = EngineRecord.look(stateDirectory).pipe(
      Effect.flatMap((found) =>
        succeeded
          ? Effect.succeed(found._tag === "Starting")
          : found._tag === "Running"
          ? Effect.map(stillOurs({ pid: found.record.pid, started: found.record.started }), (ours) => !ours)
          : Effect.succeed(true)
      ),
      Effect.orElseSucceed(() => !succeeded)
    )
    const deadline = performance.now() + 60_000
    const left = () => Math.max(0, deadline - performance.now())
    while (
      left() > 0
      && (yield* pending.pipe(
        Effect.timeoutOrElse({ duration: Duration.millis(left()), orElse: () => Effect.succeed(false) })
      ))
    ) {
      yield* Effect.sleep(Duration.millis(Math.min(100, left())))
    }
    const written = yield* fileSystem.readFileString(startedFile).pipe(Effect.orElseSucceed(() => ""))
    const engines = written.split("\n").filter((line) => line !== "").map((line): Launched => {
      const [pid = "", started = ""] = line.split(" ")
      return { pid: Number(pid), started: started === "" ? undefined : started }
    })
    const recorded = recordedEngine(stateDirectory)
    return recorded === undefined ? engines : [...engines, recorded]
  })

/**
 * The file a test's clients write the Engines they start to, beside
 * `where`'s cache folder, with each of those Engines and the record's ended
 * when the scope closes, whatever became of the test (`startedEngines`,
 * `endEngines`).
 */
const endsStartedEngines = (where: Where & { readonly stateDirectory: string }) =>
  Effect.gen(function*() {
    const startedFile = join(dirname(where.cacheFolder), "started")
    yield* Effect.addFinalizer((exit) =>
      startedEngines(where.stateDirectory, startedFile, Exit.isSuccess(exit)).pipe(
        Effect.flatMap((engines) => endEngines(where, engines)),
        Effect.ignore
      )
    )
    return startedFile
  })

/**
 * The words of process `pid`'s command line, or its variables, as `/proc`
 * gives them; nothing when they cannot be read, as for a process that has
 * ended.
 */
const procWords = (pid: number, file: "cmdline" | "environ"): ReadonlyArray<string> | undefined => {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8").split("\0")
  } catch {
    return undefined
  }
}

/**
 * Whether process `pid` is an Engine's browser, by its command line's first
 * word, the executable the Engine was given: not merely any child of the
 * Engine's, as a content worker is.
 */
const isBrowser = (pid: number) => procWords(pid, "cmdline")?.[0] === executablePath

/** Sends `GET path` to `url` with `authorization` when given, and gives the status and the JSON body. */
const get = (url: string, path: string, authorization?: string) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}${path}`, {
      headers: authorization === undefined ? {} : { authorization }
    })
    return { status: response.status, body: await response.json() }
  })

/** Sends `POST path` to `url` with `body` as its body, and the key `key`, and gives the status and the JSON body. */
const post = (url: string, path: string, key: string, body: string) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body
    })
    return { status: response.status, body: await response.json() }
  })

/**
 * Sends a `CONNECT` to the Engine at `address`, with `authorization` when
 * given, keeping its own side of the connection open, and gives all it
 * answered once the Engine has ended its side; with `reset`, it resets the
 * connection as soon as the answer starts instead, as a client that goes away
 * does. The socket is destroyed when the scope closes.
 */
const connectTo = (address: URL, authorization?: string, reset = false) =>
  Effect.gen(function*() {
    const socket = yield* connection(address.hostname, Number(address.port), { allowHalfOpen: true })
    const answered = yield* exchange(
      socket,
      connectRequest(authorization),
      (read, ended) => reset ? read.length > 0 : ended
    )
    if (reset) socket.resetAndDestroy()
    return answered.toString("utf8")
  })

/** Sends `request`, written whole, to the Engine at `address` and gives its answer's status line. */
const sendRaw = (address: URL, request: string) =>
  Effect.map(answerTo(address.hostname, Number(address.port), request), (answer) => answer.statusLine)

/** A span as OTLP/HTTP's JSON gives it, with what these tests read of it. */
const ExportedSpan = Schema.Struct({
  traceId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  name: Schema.String,
  kind: Schema.optional(Schema.Number)
})

/** The body of a request to a collector's `/v1/traces`, with what these tests read of it. */
const TracesBody = Schema.Struct({
  resourceSpans: Schema.optional(Schema.Array(Schema.Struct({
    scopeSpans: Schema.optional(Schema.Array(Schema.Struct({ spans: Schema.optional(Schema.Array(ExportedSpan)) })))
  })))
})

/** Every span in the traces a collector received, from each request's JSON body. */
const exportedSpans = (received: ReadonlyArray<Export>): ReadonlyArray<typeof ExportedSpan.Type> =>
  received.filter((sent) => sent.path === "/v1/traces").flatMap((sent) => {
    const body = Schema.decodeUnknownSync(TracesBody)(JSON.parse(sent.body))
    return (body.resourceSpans ?? []).flatMap((resource) =>
      (resource.scopeSpans ?? []).flatMap((scope) => scope.spans ?? [])
    )
  })

// OTLP's number for a span a server made for a request it took.
const serverKind = 2

/** An Engine's start ended because its port was in use: that port. */
class PortTaken extends Schema.TaggedError<PortTaken>()("PortTaken", { port: Schema.Number }) {}

/**
 * An Engine a client starts with the browser named by a link of a name of
 * its own, `xrio-named-browser`, in a folder of its own: by that name alone,
 * which only `PATH`'s first folder then holds, or by the link's path. The
 * Engine starts, gives in `GET /v1/engine` the settings the client makes
 * its own, and both hold the digest of the file it launched: on macOS the
 * build's own, since a Chromium build there loads its framework from beside
 * the path it was started by, so that through a link outside its app it
 * finds none and ends; elsewhere the link, by its name, in its folder as
 * the system resolves it, since a program can read the name it was started
 * by, as a snap's does.
 */
const startedThroughLink = (namedBy: "name" | "path") =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const where = yield* places
    const { stateDirectory } = where
    const startedFile = yield* endsStartedEngines(where)
    const folder = yield* fileSystem.makeTempDirectoryScoped()
    const link = join(folder, "xrio-named-browser")
    // A link's target is read from the link's own folder, so a relative path to the browser is made absolute first.
    yield* fileSystem.symlink(resolve(executablePath ?? ""), link)
    const ran = yield* runToEnd(
      where,
      FinderProcess.path,
      [stateDirectory, startedFile, "--browser", namedBy === "name" ? "xrio-named-browser" : link],
      { PATH: `${folder}${delimiter}${process.env["PATH"] ?? ""}` }
    )
    const found = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ url: Schema.String, pid: Schema.Int, settings: EngineSettings }))
    )(ran.stdout.trim())
    const key = readFileSync(join(stateDirectory, KeyFile.fileName), "utf8").trim()
    const described = yield* get(found.url, "/v1/engine", `Bearer ${key}`)
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(EngineDescriptionResponse)(described.body).data.settings,
      found.settings
    )
    const launched = process.platform === "darwin"
      ? yield* fileSystem.realPath(executablePath ?? "")
      : join(yield* fileSystem.realPath(folder), "xrio-named-browser")
    assert.deepStrictEqual(found.settings.values["browser"], settingValue(Redacted.make(key), "browser", launched))
    const stopped = yield* runToEnd(where, main, ["stop"])
    assert.strictEqual(stopped.code, 0, stopped.stderr)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe.skipIf(executablePath === undefined)("xrio serve", () => {
  it.live("listens on 127.0.0.1, answers its health with the key alone, keeps the key out of its logs, and stops on SIGTERM", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const { drained, handle, url } = yield* serve(where)
      const address = new URL(url)
      assert.strictEqual(address.hostname, "127.0.0.1")
      assert.isAbove(Number(address.port), 0)

      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      const health = yield* get(url, "/v1/health", `Bearer ${key}`)
      assert.strictEqual(health.status, 200)
      // A request that obtained nothing has a meta of its id alone, as written: decoded refusing any other field.
      const healthy = Schema.decodeUnknownSync(HealthResponse, { onExcessProperty: "error" })(health.body)
      assert.deepStrictEqual(healthy.data, { status: "ok" })
      assert.isNotEmpty(healthy.meta.requestId)
      for (const authorization of [undefined, `Bearer ${otherKey(key)}`]) {
        const refused = yield* get(url, "/v1/health", authorization)
        assert.strictEqual(refused.status, 401)
        assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(refused.body).error.type, "unauthorized")
      }

      // The REST API over the listener: a Fetch is decoded from its body and refused for what it asks, and a
      // body longer than the Engine reads, or one with a field no Fetch takes, is refused in the contract's shape.
      for (
        const [body, status, type] of [
          [JSON.stringify({ url: "http://10.0.0.1/" }), 403, "forbidden_target"],
          [JSON.stringify({ url: "http://10.0.0.1/", visibel: true }), 400, "invalid_request"],
          [`{"url":"http://10.0.0.1/"${" ".repeat(maxRequestBodyBytes)}}`, 400, "invalid_request"]
        ] as const
      ) {
        const answered = yield* post(url, "/v1/fetch", key, body)
        assert.strictEqual(answered.status, status, type)
        assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(answered.body).error.type, type)
      }

      // A CONNECT, which Node hands the server apart from every other request, is answered too, and its
      // connection closed by the Engine; one its client resets leaves the Engine answering.
      for (
        const [authorization, status, label] of [[undefined, 401, "without the key"], [
          `Bearer ${key}`,
          404,
          "with it"
        ]] as const
      ) {
        const answered = yield* connectTo(address, authorization)
        assert.match(answered, new RegExp(`^HTTP/1.1 ${status} `), label)
      }
      yield* connectTo(address, undefined, true)
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      // A target in absolute form is refused, since it would be read as a URL, its `.` segments taken out;
      // an `Expect` the Engine does not meet is no way past the key.
      const host = `Host: ${address.host}\r\n`
      const withKey = `Authorization: Bearer ${key}\r\n`
      assert.strictEqual(
        yield* sendRaw(address, `GET ${url}/v1/./health HTTP/1.1\r\n${host}${withKey}\r\n`),
        "HTTP/1.1 400 Bad Request"
      )
      assert.strictEqual(
        yield* sendRaw(address, `GET /v1/health HTTP/1.1\r\n${host}Expect: example\r\n\r\n`),
        "HTTP/1.1 401 Unauthorized"
      )
      assert.strictEqual(
        yield* sendRaw(address, `GET /v1/health HTTP/1.1\r\n${host}${withKey}Expect: example\r\n\r\n`),
        "HTTP/1.1 200 OK"
      )
      // A request for an upgrade, of any protocol, is a request as any other: the key is checked first.
      for (
        const [upgrade, body] of [
          ["Upgrade: example\r\nTransfer-Encoding: chunked\r\n", "0\r\n\r\n"],
          ["Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", ""]
        ] as const
      ) {
        const label = upgrade.split("\r\n")[0] ?? ""
        const asked = `GET /v1/health HTTP/1.1\r\n${host}Connection: Upgrade\r\n${upgrade}`
        assert.strictEqual(yield* sendRaw(address, `${asked}\r\n${body}`), "HTTP/1.1 401 Unauthorized", label)
        assert.strictEqual(yield* sendRaw(address, `${asked}${withKey}\r\n${body}`), "HTTP/1.1 200 OK", label)
      }
      // One whose client keeps its side open, until the scope closes, holds nothing: the stop below is not held by it.
      yield* connectTo(address)
      // The Engine's listening socket, on Linux, whose /proc it reads; elsewhere its URL alone.
      const linux = process.platform === "linux"
      const held = linux ? listenerInodes(handle.pid, Number(address.port)) : new Set<string>()
      if (linux) assert.isNotEmpty(held, "the Engine's listener")

      const stopping = Date.now()
      yield* handle.kill({ killSignal: "SIGTERM" })
      // Ended by its signal, as a program the user stopped, well before the 20 s a held connection would make it wait.
      assert.strictEqual(yield* handle.exitCode, 130)
      assert.isBelow(Date.now() - stopping, 15_000)
      // Its listener is closed once it has stopped, no child of its holding it: read by the socket's own number, so
      // that another listener given the port meanwhile, whatever it answers, is not taken for the Engine's.
      // Elsewhere, as before, nothing answers at its URL, which another listener given the port could.
      if (linux) assert.isFalse(stillListening(held), "the Engine's listener once it has stopped")
      else {
        const after = yield* Effect.exit(Effect.tryPromise(() => fetch(`${url}/v1/health`)))
        assert.isTrue(after._tag === "Failure", "nothing listens once it has stopped")
      }
      // It logged each request, a CONNECT's too, and nothing of the key, up to its last line.
      const written = yield* drained
      assert.include(written.stderr, "Sent HTTP response")
      assert.include(written.stderr, `"http.method":"CONNECT"`)
      assert.notInclude(written.stderr, key)
      assert.strictEqual(written.stdout, `${url}\n`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --log-file, writes the lines of its log to that file too, with no key, for its user alone", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const logFile = join(where.stateDirectory, LogFile.fileName)
      // At the level `serve` gives every Engine of these tests, all, which logs each request.
      const { drained, handle, url } = yield* serve(where, ["--log-file", logFile])
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
      // Written whole as it stopped: each line JSON, and each one standard error has too.
      const written = readFileSync(logFile, "utf8")
      const lines = written.split("\n").filter((line) => line !== "")
      assert.include(written, "Sent HTTP response")
      assert.notInclude(written, key)
      const stderr = new Set((yield* drained).stderr.split("\n"))
      for (const line of lines) {
        JSON.parse(line)
        assert.isTrue(stderr.has(line), line)
      }
      if (process.platform !== "win32") assert.strictEqual(statSync(logFile).mode & 0o777, 0o600)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("opens a state directory given with .. after a symbolic link once, its database, its key file and its private folder one folder", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const folder = dirname(where.stateDirectory)
      // `link/..` is `outer` for the system, which follows the link to `outer/inner` first, and `folder` for
      // the path's text.
      yield* fileSystem.makeDirectory(join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.symlink(join(folder, "outer", "inner"), join(folder, "link"))
      const given = `${join(folder, "link")}${sep}..${sep}state`
      const resolved = join(folder, "outer", "state")
      const { handle, url } = yield* serve({ ...where, stateDirectory: given })
      assert.includeMembers(yield* fileSystem.readDirectory(resolved), ["engine.db", KeyFile.fileName])
      assert.strictEqual((yield* fileSystem.stat(resolved)).mode & 0o777, 0o700)
      assert.isFalse(yield* fileSystem.exists(join(folder, "state")))
      const key = (yield* fileSystem.readFileString(join(resolved, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("opens the state directory a config file named through a symbolic link and .. gives, relative to its folder, as the system reads it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const folder = dirname(where.configFile)
      // The file is in `outer/conf`, named as `link/../conf`: its `stateDirectory: state` is made absolute
      // against the folder as written, so the Engine is given a `..` after a link the user never wrote there.
      yield* fileSystem.makeDirectory(join(folder, "outer", "inner"), { recursive: true })
      yield* fileSystem.makeDirectory(join(folder, "outer", "conf"))
      yield* fileSystem.symlink(join(folder, "outer", "inner"), join(folder, "link"))
      const settings = yield* fileSystem.readFileString(where.configFile)
      yield* fileSystem.writeFileString(
        join(folder, "outer", "conf", "xrio.yaml"),
        `${settings}stateDirectory: state\n`
      )
      const configFile = `${join(folder, "link")}${sep}..${sep}conf${sep}xrio.yaml`
      const resolved = join(folder, "outer", "conf", "state")
      const { handle, url } = yield* serve({ ...where, stateDirectory: undefined, configFile })
      assert.includeMembers(yield* fileSystem.readDirectory(resolved), ["engine.db", KeyFile.fileName])
      assert.strictEqual((yield* fileSystem.stat(resolved)).mode & 0o777, 0o700)
      assert.isFalse(yield* fileSystem.exists(join(folder, "conf")))
      const key = (yield* fileSystem.readFileString(join(resolved, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("sends each request that carries no trace context as a trace of its own while it runs, under no span of the Engine's life", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const collector = yield* makeCollector()
      const where = yield* places
      const { handle, url } = yield* serve(where, ["--otlp-endpoint", collector.endpoint])
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      for (const _ of [1, 2]) assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      // Both requests' spans reach the collector while the Engine still runs, each the root of its own trace.
      const requests = yield* Effect.sync(() =>
        exportedSpans(collector.received).filter((span) => span.kind === serverKind)
      ).pipe(
        Effect.repeat({ until: (spans) => spans.length >= 2, schedule: Schedule.spaced("250 millis") }),
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => Effect.die("the requests' spans were not sent while the Engine ran")
        })
      )
      assert.strictEqual(new Set(requests.map((span) => span.traceId)).size, requests.length)
      for (const span of requests) assert.isTrue(span.parentSpanId === undefined || span.parentSpanId === "")
      yield* handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* handle.exitCode, 130)
      // A span of the Engine's life would be sent as it stops, with what is left: there is none.
      assert.notInclude(exportedSpans(collector.received).map((span) => span.name), "xrio.serve")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("takes a server's key from XRIO_API_KEY beside the key file's, and writes neither", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const serverKey = Redacted.value(makeEngineKey())
      const { drained, handle, url } = yield* serve(where, [], { variables: { XRIO_API_KEY: serverKey } })
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${serverKey}`)).status, 200)
      assert.strictEqual((yield* get(url, "/v1/health", `Bearer ${key}`)).status, 200)
      const other = yield* get(url, "/v1/health", `Bearer ${otherKey(serverKey)}`)
      assert.strictEqual(other.status, 401)
      yield* handle.kill({ killSignal: "SIGTERM" })
      const written = yield* drained
      for (const given of [serverKey, key]) {
        assert.notInclude(`${written.stdout}${written.stderr}${JSON.stringify(other.body)}`, given)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("with --no-authentication, serves a request with no key on loopback, refuses a page's, and warns", () =>
    Effect.gen(function*() {
      const where = yield* places
      const { drained, handle, url } = yield* serve(where, ["--no-authentication"])
      assert.strictEqual((yield* get(url, "/v1/health")).status, 200)
      const page = yield* Effect.promise(async () => {
        const response = await fetch(`${url}/v1/health`, { headers: { origin: "https://page.example" } })
        return { status: response.status, body: await response.json() }
      })
      assert.strictEqual(page.status, 400)
      assert.strictEqual(Schema.decodeUnknownSync(ErrorBody)(page.body).error.type, "invalid_request")
      const address = new URL(url)
      assert.strictEqual(
        yield* sendRaw(address, "GET /v1/health HTTP/1.1\r\nHost: rebound.example\r\n\r\n"),
        "HTTP/1.1 400 Bad Request"
      )
      yield* handle.kill({ killSignal: "SIGTERM" })
      const written = yield* drained
      assert.include(written.stderr, "The Engine serves requests without its key on 127.0.0.1")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Off loopback only inside a container, on Docker's bridge network, as CI's runners are; skipped on any host.
  it.live.skipIf(!inContainer)(
    "listens off loopback with a server's key, from the container's own address, and warns of plain HTTP",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const serverKey = Redacted.value(makeEngineKey())
        const { drained, handle, url } = yield* serve(where, ["--host", "0.0.0.0"], {
          variables: { XRIO_API_KEY: serverKey }
        })
        const port = new URL(url).port
        const own = ownAddress()
        assert.isDefined(own, "the container's own address")
        assert.strictEqual((yield* get(`http://${own}:${port}`, "/v1/health", `Bearer ${serverKey}`)).status, 200)
        assert.strictEqual((yield* get(`http://${own}:${port}`, "/v1/health")).status, 401)
        // Its record gives the loopback URL that reaches it, where a client of this machine sends the key file's key,
        // which the Engine takes beside the server's: xrio status names it there.
        const record: unknown = JSON.parse(
          readFileSync(join(where.stateDirectory, EngineRecord.recordFileName), "utf8")
        )
        assert.deepInclude(record, { url: `http://127.0.0.1:${port}` })
        const status = yield* runToEnd(where, main, ["status"])
        assert.strictEqual(status.code, 0, status.stderr)
        assert.include(status.stdout, `at http://127.0.0.1:${port}`)
        yield* handle.kill({ killSignal: "SIGTERM" })
        const written = yield* drained
        assert.include(written.stderr, "over plain HTTP")
        assert.notInclude(`${written.stdout}${written.stderr}`, serverKey)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Off loopback only inside a container, as the case above.
  it.live.skipIf(!inContainer)(
    "gives its family's loopback address in its record on every address of IPv6, or of IPv4 as IPv6 maps it, where xrio status reaches it with the key file's key",
    () =>
      Effect.gen(function*() {
        for (const [host, loopback] of [["::", "[::1]"], ["::ffff:0.0.0.0", "127.0.0.1"]] as const) {
          yield* Effect.gen(function*() {
            const where = yield* places
            const { handle, url } = yield* serve(where, ["--host", host], {
              variables: { XRIO_API_KEY: Redacted.value(makeEngineKey()) }
            })
            const port = new URL(url).port
            const record: unknown = JSON.parse(
              readFileSync(join(where.stateDirectory, EngineRecord.recordFileName), "utf8")
            )
            assert.deepInclude(record, { url: `http://${loopback}:${port}` }, host)
            const status = yield* runToEnd(where, main, ["status"])
            assert.strictEqual(status.code, 0, status.stderr)
            assert.include(status.stdout, `at http://${loopback}:${port}`)
            yield* handle.kill({ killSignal: "SIGTERM" })
          }).pipe(Effect.scoped)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // Off loopback only inside a container, as the cases above.
  it.live.skipIf(!inContainer)(
    "writes no URL in its record on one address off loopback, which xrio status and xrio stop name and ask nothing",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const own = ownAddress()
        assert.isDefined(own, "the container's own address")
        const { handle } = yield* serve(where, ["--host", own ?? ""], {
          variables: { XRIO_API_KEY: Redacted.value(makeEngineKey()) }
        })
        const record = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
          readFileSync(join(where.stateDirectory, EngineRecord.recordFileName), "utf8")
        )
        assert.isUndefined(record.url)
        for (const command of ["status", "stop"]) {
          const ran = yield* runToEnd(where, main, [command])
          assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
          assert.include(ran.stderr, "at no loopback URL, so it was not asked for its proof")
        }
        // Not asked to stop: SIGTERM, as the line says, stops it.
        yield* handle.kill({ killSignal: "SIGTERM" })
        assert.strictEqual(yield* handle.exitCode, 130)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("listens on another loopback address and the port it is given", () =>
    Effect.gen(function*() {
      const where = yield* places
      // `freePort` lets the port go before the Engine binds it, and another listener can be given it meanwhile, which
      // ends the Engine before it listens: a start that ends so, saying the port is in use, is made again on another
      // port, twice at most, each in a scope of its own, closed before the next. Any other end fails the case.
      const started = yield* Effect.gen(function*() {
        const given = yield* freePort("::1")
        const served = yield* serve(where, ["--host", "::1", "--port", String(given)]).pipe(
          Effect.catchDefect((defect) =>
            String(defect).includes(`The Engine cannot listen on ::1 port ${given}: Error: listen EADDRINUSE`)
              ? Effect.fail(new PortTaken({ port: given }))
              : Effect.die(defect)
          )
        )
        return { given, url: served.url }
      }).pipe(Effect.scoped, Effect.retry({ times: 2, while: (error) => error._tag === "PortTaken" }), Effect.orDie)
      assert.strictEqual(started.url, `http://[::1]:${started.given}`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("runs the jobs waiting in its state directory", () =>
    Effect.gen(function*() {
      const where = yield* places
      // An Engine of the test's own on the same state directory, which runs no
      // job, puts a Batch in the queue and reads it.
      const { pages, visits } = yield* Effect.gen(function*() {
        const site = yield* ArticleSite
        const batcher = yield* Batcher.Batcher
        const urls = [site.url("127.0.0.1", "/article/first"), site.url("127.0.0.1", "/article/last")]
        const batch = yield* batcher.submit(
          new BatchRequest({ urls: Schema.decodeUnknownSync(Schema.NonEmptyArray(HttpUrl))(urls) })
        )
        assert.strictEqual((yield* batcher.get(batch)).status, "running")
        yield* serve(where, ["--allow", "127.0.0.1", "--echo-endpoint", site.url("127.0.0.1", "/trace")])
        const ended = yield* batcher.get(batch).pipe(
          Effect.repeat({ until: (found) => found.status !== "running", schedule: Schedule.spaced("250 millis") }),
          Effect.timeoutOrElse({ duration: Duration.seconds(90), orElse: () => Effect.die("the Batch never ended") })
        )
        assert.strictEqual(ended.status, "completed")
        return {
          pages: (yield* batcher.pages(batch)).pages.map((page) => page.status),
          visits: site.visits.map((visit) => visit.path)
        }
      }).pipe(Effect.provide(engineLayer({ concurrency: 0, contentWorkers: 0, stateDirectory: where.stateDirectory })))
      assert.deepStrictEqual(pages, ["succeeded", "succeeded"])
      assert.sameMembers(visits, ["/article/first", "/article/last"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("refuses a second xrio serve on the state directory, naming the first, and starts once the first is killed by SIGKILL", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      const first = yield* serve(where)
      const record = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
        yield* fileSystem.readFileString(join(where.stateDirectory, EngineRecord.recordFileName))
      )
      assert.strictEqual(record.url, first.url)
      const second = yield* runToEnd(where, main, ["serve"])
      assert.strictEqual(second.code, engineRunning, second.stderr)
      assert.include(second.stderr, `process ${record.pid}, at ${first.url}`)
      assert.strictEqual(second.stdout, "")
      // Named first, before any refusal of the second's own settings, whichever it would be refused for: no browser
      // named, one no folder holds, an address off loopback with no server's key, and a server's key that is the key
      // file's.
      const fileKey = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      for (
        const [args, env] of [
          [["serve"], { XRIO_BROWSER_PATH: undefined }],
          [["serve", "--browser", "xrio-missing-browser"], {}],
          [["serve", "--host", "0.0.0.0"], {}],
          [["serve"], { XRIO_API_KEY: fileKey }]
        ] as const
      ) {
        const refused = yield* runToEnd(where, main, args, env)
        // Named by its arguments and its variables' names, since two cases share their arguments.
        const named = `${args.join(" ")} ${Object.keys(env).join(" ")}`
        assert.strictEqual(refused.code, engineRunning, `${named}: ${refused.stderr}`)
        assert.include(refused.stderr, `process ${record.pid}, at ${first.url}`, named)
      }
      // Killed as the system kills a process, with no chance to let the state directory go.
      yield* first.handle.kill({ killSignal: "SIGKILL" })
      yield* first.handle.exitCode.pipe(Effect.ignore)
      const third = yield* serve(where)
      // The killed Engine's record is replaced by the new one's: another process, at the URL it wrote.
      const after = Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(
        yield* fileSystem.readFileString(join(where.stateDirectory, EngineRecord.recordFileName))
      )
      assert.notStrictEqual(after.pid, record.pid)
      assert.strictEqual(after.url, third.url)
      const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
      assert.strictEqual((yield* get(third.url, "/v1/health", `Bearer ${key}`)).status, 200)
      yield* third.handle.kill({ killSignal: "SIGTERM" })
      assert.strictEqual(yield* third.handle.exitCode, 130)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Only inside a container, as the cases above, so that a change that passed some of the four, as `XRIO_HOST` and a
  // server's key, could make the Engine listen off loopback there alone; and on Linux, whose `/proc` it reads.
  it.live.skipIf(!inContainer || process.platform !== "linux")(
    "starts an Engine for a client whose environment holds server mode's variables and XRIO_CDP_PORT on loopback alone, asking for the key, with none of them and no raw CDP endpoint",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const { stateDirectory } = where
        const startedFile = yield* endsStartedEngines(where)
        // A port the system gives no listener that asks for any, so that neither another process nor the Engine's own
        // listener can be given it.
        const cdpPort = unusedPort
        // Were all of them passed, the Engine would refuse to start, since the key off and a server's key cannot both
        // be given, so nothing listens off loopback even then.
        const ran = yield* runToEnd(where, FinderProcess.path, [stateDirectory, startedFile], {
          XRIO_HOST: "0.0.0.0",
          XRIO_API_KEY: Redacted.value(makeEngineKey()),
          XRIO_NO_AUTHENTICATION: "true",
          XRIO_CDP_PORT: String(cdpPort)
        })
        const engine = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ url: Schema.String, pid: Schema.Int }))
        )(ran.stdout.trim())
        assert.match(engine.url, /^http:\/\/127\.0\.0\.1:\d+$/)
        assert.strictEqual((yield* get(engine.url, "/v1/health")).status, 401)
        // Its REST listener on 127.0.0.1, and no other: bound on loopback alone, not on every address, which its
        // loopback URL would reach as well, and with no raw CDP endpoint, which nobody asked it for, at the port the
        // client's environment named or any other. The case opens no Session, so the Relay listens on nothing. Read
        // from the Engine's own sockets, in its /proc entry, so that another process listening at the container's own
        // address on the same port, or on any port, whatever it answers, is not taken for the Engine.
        const enginePort = Number(new URL(engine.url).port)
        assert.deepStrictEqual(
          listeningOf(engine.pid),
          [{ address: "127.0.0.1", port: enginePort }],
          `the Engine's listeners, XRIO_CDP_PORT naming ${cdpPort}`
        )
        const environment = readFileSync(`/proc/${engine.pid}/environ`, "utf8").split("\0")
        for (const name of ["XRIO_HOST", "XRIO_API_KEY", "XRIO_NO_AUTHENTICATION", "XRIO_CDP_PORT"]) {
          assert.isUndefined(environment.find((entry) => entry.startsWith(`${name}=`)), name)
        }
        const stopped = yield* runToEnd(where, main, ["stop"])
        assert.strictEqual(stopped.code, 0, stopped.stderr)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  // On Linux, whose `/proc` it reads.
  it.live.skipIf(process.platform !== "linux")(
    "starts an Engine for a client with the settings its flags gave, in its variables, so that no process's arguments hold them or the client's proxy, no other child of the Engine has the proxy, and GET /v1/engine gives the client's own settings",
    () =>
      Effect.gen(function*() {
        const where = yield* places
        const { stateDirectory } = where
        const startedFile = yield* endsStartedEngines(where)
        // A proxy no Fetch reaches: the port is closed, so a Fetch through it fails once the browser has started.
        const proxy = "http://user-session-1:proxy-secret@127.0.0.1:9"
        const echo = "https://echo.test/echo-secret"
        const ran = yield* runToEnd(
          where,
          FinderProcess.path,
          [stateDirectory, startedFile, "--max-age", "7", "--echo-endpoint", echo],
          { XRIO_PROXY: proxy }
        )
        const found = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ url: Schema.String, pid: Schema.Int, settings: EngineSettings }))
        )(ran.stdout.trim())
        assert.strictEqual(found.settings.values["maxAge"], 7)
        const key = readFileSync(join(stateDirectory, KeyFile.fileName), "utf8").trim()
        const described = yield* get(found.url, "/v1/engine", `Bearer ${key}`)
        assert.strictEqual(described.status, 200)
        // The settings it runs with; its browser is the one this machine has.
        assert.deepStrictEqual(
          Schema.decodeUnknownSync(EngineDescriptionResponse)(described.body).data.settings,
          found.settings
        )
        // A Fetch, so that the Engine starts its browser, whose processes are the Engine's children.
        yield* post(found.url, "/v1/fetch", key, JSON.stringify({ url: "https://example.com/" }))
        const descendants = () => {
          const all = processes()
          const under: Array<number> = []
          let next = [found.pid]
          while (next.length > 0) {
            next = all.filter((one) => next.includes(one.ppid)).map((one) => one.pid)
            under.push(...next)
          }
          return under
        }
        yield* until(() => descendants().some(isBrowser), "the Engine's browser")
        const children = descendants()
        let browsers = 0
        for (const pid of [found.pid, ...children]) {
          const words = procWords(pid, "cmdline")
          const environment = procWords(pid, "environ")
          // A child that ended between the listing and the reads has nothing to read; the browser, which runs on, has.
          if (words === undefined || environment === undefined) continue
          if (words[0] === executablePath) browsers++
          const line = words.join(" ")
          assert.isFalse(line.includes("proxy-secret"), `process ${pid}'s command line holds the proxy's password`)
          assert.isFalse(line.includes("echo-secret"), `process ${pid}'s command line holds the echo endpoint's path`)
          if (pid !== found.pid) {
            assert.isFalse(
              environment.some((entry) => entry.includes("proxy-secret")),
              `process ${pid}'s environment holds the proxy`
            )
          }
        }
        assert.isAbove(browsers, 0, "no browser process was read")
        // The Engine has them as variables, the proxy where its client read it.
        const environment = procWords(found.pid, "environ") ?? []
        assert.isTrue(environment.includes("XRIO_MAX_AGE=7"), "XRIO_MAX_AGE in the Engine's environment")
        assert.isTrue(
          environment.includes(`XRIO_ECHO_ENDPOINT=${echo}`),
          "XRIO_ECHO_ENDPOINT in the Engine's environment"
        )
        assert.isTrue(environment.includes(`XRIO_PROXY=${proxy}`), "XRIO_PROXY in the Engine's environment")
        const stopped = yield* runToEnd(where, main, ["stop"])
        assert.strictEqual(stopped.code, 0, stopped.stderr)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "starts the browser a client names alone, by the link PATH holds, and gives in GET /v1/engine the file it launched",
    () => startedThroughLink("name")
  )

  it.live(
    "starts the browser a client names by a link's path, and gives in GET /v1/engine the file it launched",
    () => startedThroughLink("path")
  )

  it.live(
    "fails its start on the first file PATH holds of a browser named alone when that file cannot run, naming it, and tries no later folder",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const where = yield* places
        // The first folder holds a file of the name that cannot run; the second, the browser itself by that name.
        const first = yield* fileSystem.makeTempDirectoryScoped()
        const second = yield* fileSystem.makeTempDirectoryScoped()
        yield* fileSystem.writeFileString(join(first, "xrio-named-browser"), "not a program\n")
        yield* fileSystem.chmod(join(first, "xrio-named-browser"), 0o644)
        yield* fileSystem.symlink(executablePath ?? "", join(second, "xrio-named-browser"))
        const ran = yield* runToEnd(where, main, ["serve", "--browser", "xrio-named-browser"], {
          PATH: `${first}${delimiter}${second}${delimiter}${process.env["PATH"] ?? ""}`
        })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        // The file's folder as the system resolves it, as the Engine names it: on macOS the temporary folder is behind
        // a link.
        assert.include(
          ran.stderr,
          `Could not start the browser at ${
            join(yield* fileSystem.realPath(first), "xrio-named-browser")
          }: PermissionDenied`
        )
        assert.strictEqual(ran.stdout, "")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live("starts one Engine for two clients that ask at once, which xrio status names and xrio stop stops", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const where = yield* places
      // The Engines the clients start are no processes of the test's: each client writes the process of each it
      // starts to this file as it starts it, and each is ended here whatever the test finds.
      const startedFile = yield* endsStartedEngines(where)
      const FoundLine = Schema.fromJsonString(Schema.Struct({ url: Schema.String, pid: Schema.Int }))
      const [one, two] = yield* Effect.all(
        [
          runToEnd(where, FinderProcess.path, [where.stateDirectory, startedFile]),
          runToEnd(where, FinderProcess.path, [where.stateDirectory, startedFile])
        ],
        { concurrency: "unbounded" }
      )
      const found = [one, two].map((ran) => Schema.decodeUnknownSync(FoundLine)(ran.stdout.trim()))
      assert.deepStrictEqual(found[0], found[1])
      const engine = found[0]
      assert.isDefined(engine)
      if (engine === undefined) return
      // The Engine they started is detached: the leader of a process group of its own, which neither the test's
      // group nor a client's is.
      const listed = processes().find((each) => each.pid === engine.pid)
      assert.strictEqual(listed?.pgid, engine.pid)
      assert.notStrictEqual(listed?.pgid, processes().find((each) => each.pid === process.pid)?.pgid)
      const status = yield* runToEnd(where, main, ["status"])
      assert.strictEqual(status.code, 0, status.stderr)
      assert.include(status.stdout, `process ${engine.pid}, at ${engine.url}`)
      // Its log goes to a file in its state directory, which only its user may read, and which the status names.
      const logFile = join(yield* fileSystem.realPath(where.stateDirectory), LogFile.fileName)
      assert.include(status.stdout, logFileLine(logFile))
      if (process.platform !== "win32") assert.strictEqual(statSync(logFile).mode & 0o777, 0o600)
      const stopped = yield* runToEnd(where, main, ["stop"])
      assert.strictEqual(stopped.code, 0, stopped.stderr)
      assert.include(stopped.stdout, `process ${engine.pid}`)
      const after = yield* runToEnd(where, main, ["status"])
      assert.strictEqual(after.code, engineNotRunning, after.stderr)
      assert.isFalse(yield* fileSystem.exists(join(where.stateDirectory, EngineRecord.recordFileName)))
      const stopAgain = yield* runToEnd(where, main, ["stop"])
      assert.strictEqual(stopAgain.code, engineNotRunning, stopAgain.stderr)
      assert.isTrue(hasEnded(engine.pid), "the Engine's process has ended")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "answers a Fetch still loading when xrio stop arrives with 503 and no body, closes its browsers, and leaves a Batch's page in progress to the next Engine",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const where = yield* places
        // Pages that never answer, so that the Fetch and the Batch's page are still loading when the stop comes.
        const visits: Array<string> = []
        const stalled = createServer((request) => {
          visits.push(request.url ?? "")
        })
        const port = yield* listen(stalled, new Set<Socket>())
        // Room for both pages of the one site at once.
        const args = ["--allow", "127.0.0.1", "--site-max-in-flight", "4"]
        const engine = yield* serve(where, args)
        const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
        const send = (path: string, body: unknown) =>
          Effect.promise(async () => {
            try {
              const response = await fetch(`${engine.url}${path}`, {
                method: "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(90_000)
              })
              return { status: response.status, body: await response.text() }
            } catch (cause) {
              return { failed: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause) }
            }
          })
        const fetching = yield* send("/v1/fetch", { url: `http://127.0.0.1:${port}/stalled` }).pipe(Effect.forkScoped)
        const submitted = yield* send("/v1/batch", { urls: [`http://127.0.0.1:${port}/batched`], timeoutMs: 120_000 })
        assert.strictEqual("status" in submitted ? submitted.status : submitted.failed, 202)
        yield* until(() => visits.includes("/stalled") && visits.includes("/batched"), "the two pages' requests")
        const pid = recordedEngine(where.stateDirectory)?.pid
        assert.isDefined(pid)
        // Its browsers, among the processes it started.
        const children = processes().filter((each) => each.ppid === pid).map((each) => each.pid)
        assert.isNotEmpty(children)
        const stopped = yield* runToEnd(where, main, ["stop"])
        assert.strictEqual(stopped.code, 0, stopped.stderr)
        // Stopped by xrio stop's request, which it answered itself, and not by a signal, which ends it with 130.
        assert.strictEqual(yield* engine.handle.exitCode, 0)
        // Its server, interrupted as the Engine stops, answers the request it was serving 503, with no body: what a
        // Fetch still loading gets, as against the error shape an Engine that runs on gives.
        assert.deepStrictEqual(yield* Fiber.join(fetching), { status: 503, body: "" })
        assert.deepStrictEqual(children.filter((child) => !hasEnded(child)), [], "every process it started has ended")
        // The stop handed the Batch's page back to the queue, its lease cleared, rather than leaving it to its
        // lease's end, 30 s on, as a crash would.
        const items = yield* Effect.sync(() => {
          const database = new DatabaseSync(join(where.stateDirectory, "engine.db"), { readOnly: true })
          try {
            return database.prepare("SELECT status, lease FROM job_items").all()
          } finally {
            database.close()
          }
        })
        assert.deepStrictEqual(items.map((item) => ({ ...item })), [{ status: "queued", lease: null }])
        // And the next Engine fetches it again.
        yield* serve(where, args)
        yield* until(
          () => visits.filter((visit) => visit === "/batched").length >= 2,
          "the Batch's page fetched again",
          "20 seconds"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
