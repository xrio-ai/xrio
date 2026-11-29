// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { keyFileName } from "@xrio/contract"
import { Duration, Effect, Exit, FileSystem, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as EngineRecord from "../src/EngineRecord.ts"
import { exitCodes } from "../src/ExitCode.ts"
import * as ProcessState from "../src/ProcessState.ts"
import {
  environmentFor,
  executablePath,
  type Launched,
  main,
  places,
  serve,
  stillOurs,
  type Where
} from "./ServeProcess.ts"
import { standIn } from "./StandInEngine.ts"

/**
 * Runs `xrio <args>` as a process of its own, with `where`'s environment and
 * `env` over it, `undefined` leaving a variable out, to its end, and gives
 * its code and what it wrote; `seen` is given what it writes to standard
 * error as it comes, while it runs.
 */
const xrioProcess = (
  where: Where,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = {},
  input?: ReadonlyArray<string>,
  seen: (text: string) => Effect.Effect<void> = () => Effect.void
) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const environment = Object.fromEntries(
      Object.entries({ ...environmentFor(where), ...env }).filter((entry): entry is [string, string] =>
        entry[1] !== undefined
      )
    )
    // Lines written to standard input, one a line, and the input then ended, as an MCP client writes to `xrio mcp`.
    const stdin = input === undefined
      ? {}
      : { stdin: Stream.make(...input.map((line) => new TextEncoder().encode(`${line}\n`))) }
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [main, ...args], { env: environment, ...stdin })
    )
    const [stdout, stderr, code] = yield* Effect.all([
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.mkString(Stream.decodeText(handle.stderr).pipe(Stream.tap(seen))),
      handle.exitCode
    ], { concurrency: "unbounded" })
    return { code, stdout, stderr }
  }).pipe(Effect.scoped)

/** The Engine whose record is in `stateDirectory`, by its process and its start, if the record can be read. */
const recorded = (stateDirectory: string): Launched | undefined => {
  try {
    const record: unknown = JSON.parse(readFileSync(join(stateDirectory, EngineRecord.recordFileName), "utf8"))
    return Schema.is(EngineRecord.EngineRecord)(record) ? { pid: record.pid, started: record.started } : undefined
  } catch {
    return undefined
  }
}

/** The process of the Engine whose record is in `stateDirectory`, if one can be read. */
const recordedPid = (stateDirectory: string) => recorded(stateDirectory)?.pid

/**
 * The places of a test's own, as `places` gives them, with the Engine a
 * command starts there stopped when the test's scope closes: by `xrio stop`,
 * and, where its start can be read, as on Linux, by SIGKILL if it still
 * runs, each Engine recorded and signalled only while it is still that
 * process. `run` runs `xrio` there as `xrioProcess` does, taking each Engine
 * a command starts as the command writes its debug line, while it runs, by
 * its process and its start read then; `note` records the record's Engine.
 */
const placesWithEngine = Effect.gen(function*() {
  const where = yield* places
  const stateDirectory = where.stateDirectory ?? ""
  const launched: Array<Launched> = []
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function*() {
      // An Engine a command was starting, or one a later command started in place of another, is waited for, up to
      // the finder's 60 s in all, past it by at most one look's synchronous read of the lock, so that it is stopped
      // and not left running. Each look is `EngineRecord.look`'s, which looks at the lock without taking it and reads
      // the record only while another process holds it.
      // - Where the test succeeded, every command ran to its end and was read whole: the wait is while an Engine holds
      //   the state directory and has written no record (`Starting`), and a look that fails ends it.
      // - Where it did not, as one cut at its timeout, a command may have been cut between its Engine's spawn and its
      //   lock: the wait is until an Engine holds it with a record whose process is still that record's, so that a
      //   record a killed Engine left, read as a replacement takes the lock, is not taken for one that runs; a look
      //   that fails keeps it waiting.
      // The limits of this cleanup, each of which closing would need product code or a platform's own feature whose
      // only user would be this cleanup:
      // - an Engine whose start is cut before the line that names it is read, and that writes no record within the
      //   finder's 60 s, is not stopped;
      // - a process id reused in the moment between an Engine's spawn and the reading of its start could be taken for
      //   that Engine's, and one reused between the check that a process is still ours and its signal could be
      //   signalled, a signal by number being all POSIX gives;
      // - where no process's start can be read, as on macOS, an Engine is stopped by nothing but `xrio stop`'s request,
      //   so one that has published its record and stopped answering is left running.
      // The file is skipped without a browser, so it runs only where one is named: a container that ends with each
      // run ends an Engine one of these leaves running, a CI runner's container outlives its job, and on a machine
      // of one's own it is left to whoever ran the tests.
      const succeeded = Exit.isSuccess(exit)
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
      // Bounded by a deadline on the steady clock, which each look counts against as each sleep does. A look's read
      // of the lock is synchronous, and no timer cuts it, as `Finder.look`'s doc says of its own bound: so the wait can
      // pass its deadline by that one read.
      const deadline = performance.now() + 60_000
      const left = () => Math.max(0, deadline - performance.now())
      while (
        left() > 0
        && (yield* pending.pipe(
          Effect.timeoutOrElse({ duration: Duration.millis(left()), orElse: () => Effect.succeed(false) })
        ))
      ) {
        yield* Effect.sleep(Duration.millis(Math.min(500, left())))
      }
      yield* xrioProcess(where, ["stop"]).pipe(Effect.ignore)
      // The record as it then stands too, for an Engine no command was seen to start. Each Engine is signalled only
      // with an identity read for it, its start, and only while that is still its process's.
      const last = recorded(stateDirectory)
      for (const engine of last === undefined ? launched : [...launched, last]) {
        if (engine.started !== undefined && (yield* stillOurs(engine))) {
          yield* Effect.try(() => process.kill(engine.pid, "SIGKILL")).pipe(Effect.ignore)
        }
      }
    })
  )
  // The Engines named, each by its process and its start read then, so that a replacement given an earlier Engine's
  // process id is an Engine of its own; and each line that names one, counted, a replacement's among them. Read in
  // each command's standard error a whole line at a time as it comes, each command's own lines apart from another's,
  // so that a command that writes much, as under NODE_DEBUG, is not read again with each piece.
  const named = new Set<string>()
  const launches = { counted: 0 }
  const naming = /Started an Engine in the background on .*: process (\d+)/u
  const seenBy = () => {
    const partial = { text: "" }
    return (text: string) =>
      Effect.gen(function*() {
        const lines = `${partial.text}${text}`.split("\n")
        partial.text = lines.pop() ?? ""
        for (const line of lines) {
          const pid = naming.exec(line)?.[1]
          if (pid !== undefined) {
            launches.counted += 1
            const engine = { pid: Number(pid), started: yield* ProcessState.startOf(Number(pid)) }
            const identity = `${engine.pid}:${engine.started ?? ""}`
            if (!named.has(identity)) {
              named.add(identity)
              launched.push(engine)
            }
          }
        }
      })
  }
  const run = (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>> = {},
    input?: ReadonlyArray<string>
  ) => xrioProcess(where, args, env, input, seenBy())
  /** Records the Engine whose record is in the state directory, for the finalizer. */
  const note = Effect.sync(() => {
    const engine = recorded(stateDirectory)
    if (engine !== undefined) launched.push(engine)
    return engine?.pid
  })
  /** How many times the commands run here named an Engine as the finder spawned it. */
  const startedCount = () => launches.counted
  return { where, stateDirectory, note, run, startedCount }
})

/**
 * `ran`, bounded at 60 s, so that a run that does not end names itself,
 * `kind`, rather than leave a test to its timeout.
 */
const bounded = <A, E, R>(kind: string, ran: Effect.Effect<A, E, R>) =>
  ran.pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () => Effect.die(`${kind} did not end within 60 s`)
    })
  )

/** An id no Batch has: `xrio job show` asks the Engine for it and is told it is not there. */
const noBatch = "no-such-batch"

describe.skipIf(executablePath === undefined)("a command of the CLI and the running Engine", () => {
  it.live(
    "starts one Engine for fifty calls with the same settings flag, and refuses none",
    () =>
      Effect.gen(function*() {
        const { stateDirectory, note, run, startedCount } = yield* placesWithEngine
        const first = yield* run(["job", "show", noBatch, "--max-age", "7", "--log-level", "debug"])
        const engine = yield* note
        assert.strictEqual(first.code, exitCodes.not_found, first.stderr)
        assert.isDefined(engine, "the Engine the first call started")
        for (let call = 2; call <= 50; call++) {
          const ran = yield* run(["job", "show", noBatch, "--max-age", "7", "--log-level", "debug"])
          assert.strictEqual(ran.code, exitCodes.not_found, `call ${call}: ${ran.stderr}`)
        }
        assert.strictEqual(recordedPid(stateDirectory), engine, "the Engine running after the fiftieth call")
        // One Engine started across the fifty calls, each naming any it started in its debug line.
        assert.strictEqual(startedCount(), 1, "the Engines the fifty calls started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    300_000
  )

  it.live(
    "ends with the code of an invalid request, naming the setting, for a flag, a variable and a config file's key that differ",
    () =>
      Effect.gen(function*() {
        const { where, stateDirectory, note, run } = yield* placesWithEngine
        const fileSystem = yield* FileSystem.FileSystem
        const started = yield* run(["job", "show", noBatch, "--max-age", "7", "--log-level", "debug"])
        const engine = yield* note
        assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
        // A config file that gives what the test's own gives, and a Site's age of its own.
        const otherConfig = join(where.configFile, "..", "other.yaml")
        yield* fileSystem.writeFileString(
          otherConfig,
          `${yield* fileSystem.readFileString(where.configFile)}maxAge: 8\n`
        )
        const differing: ReadonlyArray<readonly [string, ReadonlyArray<string>, Readonly<Record<string, string>>]> = [
          ["a flag", ["--max-age", "8"], {}],
          ["a variable", [], { XRIO_MAX_AGE: "8" }],
          ["a config file's key", [], { XRIO_CONFIG: otherConfig }]
        ]
        for (const [given, flags, env] of differing) {
          for (const command of [["job", "show", noBatch], ["fetch", "https://example.com/"]]) {
            const ran = yield* run([...command, ...flags], env)
            assert.strictEqual(ran.code, exitCodes.invalid_request, `${given}, ${command[0]}: ${ran.stderr}`)
            assert.include(ran.stderr, "other settings than this command's: maxAge", `${given}, ${command[0]}`)
            assert.include(ran.stderr, "Run xrio stop with this command's settings", `${given}, ${command[0]}`)
          }
        }
        assert.strictEqual(recordedPid(stateDirectory), engine, "the Engine running after the refusals")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live("names a secret that differs without its value in what it writes", () =>
    Effect.gen(function*() {
      const { note, run } = yield* placesWithEngine
      const started = yield* run(["job", "show", noBatch, "--log-level", "debug"])
      yield* note
      assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
      const proxy = "http://user-session-1:proxy-secret-4471@127.0.0.1:9"
      for (const json of [[], ["--json"]]) {
        const ran = yield* run(["job", "show", noBatch, ...json], { XRIO_PROXY: proxy })
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(`${ran.stdout}${ran.stderr}`, "other settings than this command's: proxy")
        assert.notInclude(`${ran.stdout}${ran.stderr}`, "proxy-secret-4471")
        assert.notInclude(`${ran.stdout}${ran.stderr}`, "user-session-1")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 120_000)

  it.live(
    "runs xrio fetch --in-process with its own settings beside a running Engine whose settings differ",
    () =>
      Effect.gen(function*() {
        const { stateDirectory, note, run } = yield* placesWithEngine
        const page = "<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>The river runs to the sea.</p>"
        // The page, and the echo endpoint that the command's own Engine reads its egress from, on 127.0.0.1.
        const site = yield* standIn((request, response) => {
          const echo = request.url === "/trace"
          response.writeHead(200, { "content-type": echo ? "text/plain" : "text/html" })
          response.end(echo ? "ip=93.184.216.34\nloc=de\n" : page)
        })
        const origin = { origin: site.url }
        const started = yield* run(["job", "show", noBatch, "--max-age", "7", "--log-level", "debug"])
        const engine = yield* note
        assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
        // Loopback, which the Guard lets through only where the settings allow it.
        const fetched = yield* run([
          "fetch",
          "--in-process",
          "--max-age",
          "8",
          "--allow",
          "127.0.0.1",
          "--echo-endpoint",
          `${origin.origin}/trace`,
          `${origin.origin}/rivers`
        ])
        assert.strictEqual(fetched.code, 0, fetched.stderr)
        assert.include(fetched.stdout, "Rivers of Europe")
        // The running Engine is as it was, and still takes a command with its own settings.
        assert.strictEqual(recordedPid(stateDirectory), engine)
        const after = yield* run(["job", "show", noBatch, "--max-age", "7"])
        assert.strictEqual(after.code, exitCodes.not_found, after.stderr)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  it.live(
    "sends no request that carries the key file's key through a proxy the environment names, from the Engine's start on",
    () =>
      Effect.gen(function*() {
        const { note, run } = yield* placesWithEngine
        // A proxy of the test's own, which records each plain HTTP request that reaches it and answers 502, which would
        // end the call otherwise than with not_found, as Node's environment proxy would be used: set for
        // the command that starts the Engine, which then finds it, asks its settings and sends the call, and for one
        // that finds it running.
        const proxy = yield* standIn((_request, response) => {
          response.writeHead(502)
          response.end()
        })
        const viaProxy = {
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: proxy.url,
          http_proxy: proxy.url,
          HTTPS_PROXY: proxy.url,
          https_proxy: proxy.url,
          NO_PROXY: "",
          no_proxy: ""
        }
        for (const call of ["the call that starts the Engine", "a call that finds it running"]) {
          const ran = yield* run(["job", "show", noBatch, "--log-level", "debug"], viaProxy)
          yield* note
          assert.strictEqual(ran.code, exitCodes.not_found, `${call}: ${ran.stderr}`)
        }
        assert.deepStrictEqual(proxy.taken, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "writes neither key in anything under NODE_DEBUG=*, for each kind of command that sends the key file's key to the Engine",
    () =>
      Effect.gen(function*() {
        const { where, stateDirectory, note, run } = yield* placesWithEngine
        // Loopback, which the Guard lets through only where the settings allow it: so every command takes the setting,
        // and xrio serve too. The Engine is xrio serve's, in server mode with a server's key on loopback, as a user
        // runs one, and without NODE_DEBUG.
        const allow = ["--allow", "127.0.0.1"]
        const serverKeyValue = `${"Q".repeat(42)}A`
        const serverKey = { XRIO_API_KEY: serverKeyValue }
        yield* serve(where, allow, { variables: serverKey })
        yield* note
        const key = readFileSync(join(stateDirectory, keyFileName), "utf8").trim()
        const site = yield* standIn((_request, response) => {
          response.writeHead(200, { "content-type": "text/html" })
          response.end("<!DOCTYPE html><title>Rivers</title><p>The river runs to the sea.</p>")
        })
        // Every section of Node's own log on: what each command, and Node beneath it, writes to standard error. And the
        // server's key in each command's environment, as the shell that started the Engine in server mode holds it,
        // which no command sends: neither key may be in what any writes.
        const debug = { NODE_DEBUG: "*" }
        const mcpLines = [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "xrio-tests", version: "1" }
            }
          }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        ]
        const runs: ReadonlyArray<
          readonly [string, { readonly code: number | null; readonly stdout: string; readonly stderr: string }, number]
        > = [
          [
            "one that asks the Engine of itself",
            yield* bounded("one that asks the Engine of itself", run(["status", ...allow], { ...debug, ...serverKey })),
            0
          ],
          [
            "a fetch",
            yield* bounded(
              "a fetch",
              run(["fetch", "--mode", "http", ...allow, `${site.url}/rivers`], {
                ...debug,
                ...serverKey
              })
            ),
            0
          ],
          [
            "a job's read",
            yield* bounded("a job's read", run(["job", "pages", noBatch, ...allow], { ...debug, ...serverKey })),
            exitCodes.not_found
          ],
          [
            "the MCP relay's post",
            yield* bounded("the MCP relay's post", run(["mcp", ...allow], { ...debug, ...serverKey }, mcpLines)),
            0
          ]
        ]
        for (const [kind, ran, code] of runs) {
          assert.strictEqual(ran.code, code, `${kind}: ${ran.stderr.slice(-2000)}`)
          // Node's log was on: its lines start with their section's name and the process.
          assert.match(ran.stderr, /^[A-Z_]+ \d+:/mu, kind)
          assert.notInclude(`${ran.stdout}${ran.stderr}`, key, kind)
          assert.notInclude(`${ran.stdout}${ran.stderr}`, serverKeyValue, kind)
        }
        // The status's line of what the Engine says of itself, which only its request with the key, answered, gives.
        assert.match(runs[0]?.[1].stdout ?? "", /^It runs /mu, runs[0]?.[1].stderr.slice(-2000))
        // The relay's post reached the Engine, the key with it: the Engine's answer to initialize came back, not an
        // error of the relay's. The relay ends at the end of standard input, which here comes at once, so it sends
        // nothing after that answer.
        const mcp = runs.at(-1)?.[1]
        assert.match(mcp?.stdout ?? "", /"id":1,"result":\{"protocolVersion":/u)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )
})
