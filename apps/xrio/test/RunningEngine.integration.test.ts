// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, FileSystem, Option, Redacted, Schedule, Schema } from "effect"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { keyFileName } from "xrio-contract"
import * as EngineAsked from "../src/EngineAsked.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineUnavailable, exitCodes } from "../src/ExitCode.ts"
import * as ProcessState from "../src/ProcessState.ts"
import { version } from "../src/Version.ts"
import { environmentFor, executablePath, serve, type Where } from "./ServeProcess.ts"
import { standIn } from "./StandInEngine.ts"
import { otherRelease, placesWithEngine, recordedPid } from "./StartedEngines.ts"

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

/** The port of the URL the record in `stateDirectory` gives. */
const recordedPort = (stateDirectory: string): string => {
  const record: unknown = JSON.parse(readFileSync(join(stateDirectory, EngineRecord.recordFileName), "utf8"))
  return Schema.is(EngineRecord.EngineRecord)(record) && record.url !== undefined ? new URL(record.url).port : ""
}

/** The level the Engine on `stateDirectory` says it logs at, asked as a command of this machine asks it. */
const loggedAt = (stateDirectory: string) =>
  Effect.gen(function*() {
    const record: unknown = JSON.parse(readFileSync(join(stateDirectory, EngineRecord.recordFileName), "utf8"))
    if (!Schema.is(EngineRecord.EngineRecord)(record) || record.url === undefined) return undefined
    const key = Redacted.make(readFileSync(join(stateDirectory, keyFileName), "utf8").trim())
    const said = yield* EngineAsked.describe({ url: record.url, pid: record.pid, key, instance: record.instance ?? "" })
    return Option.getOrUndefined(said)?.logLevel
  })

/** A release no Engine of this checkout's runs, which `OtherRelease.ts` makes `xrio` say it is. */
const older = "0.0.1-older"

/** A request's line, as an MCP client writes one to `xrio mcp`. */
const requestLine = (id: number, method: string, params: unknown = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params })

/**
 * `xrio mcp` of the older release, on `where`'s state directory, left
 * running as an MCP client leaves it while `xrio` is upgraded: a way to send
 * a line and to wait up to 120 s for the answer under an id, what it wrote to
 * standard error, and a way to end its standard input and wait for its code.
 * It is killed when the scope closes, if it still runs, and waited for.
 */
const olderMcpLeftRunning = (where: Where) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(process.execPath, [otherRelease, "mcp"], {
        env: { ...environmentFor(where), OTHER_RELEASE: older },
        stdio: ["pipe", "pipe", "pipe"]
      })
      const written = { stdout: "", stderr: "" }
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (text: string) => void (written.stdout += text))
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (text: string) => void (written.stderr += text))
      const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)))
      const send = (line: string) => Effect.sync(() => void child.stdin.write(`${line}\n`))
      const answerTo = (id: number) =>
        Effect.suspend(() =>
          Effect.fromNullishOr(
            written.stdout.split("\n").find((line) => line.startsWith(`{"jsonrpc":"2.0","id":${id},`))
          )
        ).pipe(
          Effect.retry({ schedule: Schedule.spaced("100 millis") }),
          Effect.timeoutOrElse({
            duration: "120 seconds",
            orElse: () => Effect.die(`no answer to ${id}: ${written.stderr.slice(-2000)}`)
          })
        )
      const close = Effect.promise(() => {
        child.stdin.end()
        return exited
      })
      return { child, written, send, answerTo, close, exited }
    }),
    ({ child, exited }) =>
      Effect.andThen(
        Effect.sync(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL")),
        Effect.promise(() => exited).pipe(Effect.timeoutOption(10_000))
      )
  )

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
        // One Engine started across the fifty calls, each naming any it started in its debug line: one of the same
        // release is used as it is.
        assert.strictEqual(startedCount(), 1, "the Engines the fifty calls started")
        assert.notInclude(first.stderr, "Stopped the Engine of xrio")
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

  it.live(
    "refuses a running Engine whose Search Backend setting differs from the command's, one set and the other unset among them",
    () =>
      Effect.gen(function*() {
        const { note, run } = yield* placesWithEngine
        const started = yield* run(["job", "show", noBatch, "--search-backend", "duckduckgo", "--log-level", "debug"])
        yield* note
        assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
        const differing: ReadonlyArray<readonly [string, ReadonlyArray<string>, Readonly<Record<string, string>>]> = [
          ["none", [], {}],
          ["another by its flag", ["--search-backend", "bing"], {}],
          ["another by its variable", [], { XRIO_SEARCH_BACKEND: "bing" }]
        ]
        for (const [given, flags, env] of differing) {
          const ran = yield* run(["job", "show", noBatch, ...flags], env)
          assert.strictEqual(ran.code, exitCodes.invalid_request, `${given}: ${ran.stderr}`)
          assert.include(ran.stderr, "other settings than this command's: search.backend", given)
        }
        const same = yield* run(["job", "show", noBatch], { XRIO_SEARCH_BACKEND: "duckduckgo" })
        assert.strictEqual(same.code, exitCodes.not_found, same.stderr)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "refuses a running Engine whose complete reads in auto differ from the command's, off and the body's end alone among them",
    () =>
      Effect.gen(function*() {
        const { note, run } = yield* placesWithEngine
        const started = yield* run(["job", "show", noBatch, "--complete-reads-in-auto", "high", "--log-level", "debug"])
        yield* note
        assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
        const differing: ReadonlyArray<readonly [string, ReadonlyArray<string>, Readonly<Record<string, string>>]> = [
          ["unset", [], {}],
          ["off", ["--complete-reads-in-auto", "off"], {}],
          ["another level by its flag", ["--complete-reads-in-auto", "eager"], {}],
          ["the body's end alone by its variable", [], { XRIO_COMPLETE_READS_IN_AUTO: "high-body-end" }]
        ]
        for (const [given, flags, env] of differing) {
          const ran = yield* run(["job", "show", noBatch, ...flags], env)
          assert.strictEqual(ran.code, exitCodes.invalid_request, `${given}: ${ran.stderr}`)
          assert.include(ran.stderr, "other settings than this command's: completeReadsInAuto", given)
        }
        const same = yield* run(["job", "show", noBatch], { XRIO_COMPLETE_READS_IN_AUTO: "high" })
        assert.strictEqual(same.code, exitCodes.not_found, same.stderr)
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

  it.live(
    "asks the running Engine's own maximum age for an agent's Fetch: 10 minutes where its maxAge is unset, and none where xrio serve or the command was given --max-age 0",
    () =>
      Effect.gen(function*() {
        const allow = ["--allow", "127.0.0.1"]
        const site = yield* standIn((_request, response) => {
          response.writeHead(200, { "content-type": "text/html" })
          response.end("<!DOCTYPE html><title>Rivers</title><p>The river runs to the sea.</p>")
        })
        const page = `${site.url}/rivers`
        // Three Engines, each on a state directory of its own: one as xrio serve starts by default; one given
        // --max-age 0 on its command line alone, which every command's own settings leave unset and still match; and
        // one as xrio serve starts by default again, whose commands are given --max-age 0, which matches its unset
        // setting too.
        const runs = [
          [[], [], "This page is from the cache"],
          [["--max-age", "0"], [], undefined],
          [[], ["--max-age", "0"], undefined]
        ] as const
        for (const [engine, command, said] of runs) {
          const { note, run, where } = yield* placesWithEngine
          yield* serve(where, [...allow, ...engine])
          yield* note
          const fetchOnce = bounded("a fetch", run(["fetch", "--mode", "http", ...allow, ...command, page]))
          const [first, second] = [yield* fetchOnce, yield* fetchOnce]
          for (const ran of [first, second]) assert.strictEqual(ran.code, 0, ran.stderr.slice(-2000))
          const named = `xrio serve ${engine.join(" ")}, xrio fetch ${command.join(" ")}`
          assert.notInclude(first.stderr, "from the cache", named)
          if (said === undefined) assert.notInclude(second.stderr, "from the cache", named)
          else assert.include(second.stderr, said, second.stderr.slice(-2000))
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    240_000
  )

  // The helper's own case: the Engine a command starts writes to no output, so without what the helper keeps a
  // failure says only that it exited. A shell script stands for the browser.
  it.live.skipIf(process.platform === "win32")(
    "says what an Engine a command started wrote when it exits before it is found",
    () =>
      Effect.gen(function*() {
        const { where, run } = yield* placesWithEngine
        const fileSystem = yield* FileSystem.FileSystem
        // A browser that cannot start, which stops the Engine as it starts, before it is found running.
        const browser = join(dirname(where.cacheFolder), "browser-that-exits")
        yield* fileSystem.writeFileString(browser, "#!/bin/sh\necho 'the stand-in browser exits at once' >&2\nexit 1\n")
        yield* fileSystem.chmod(browser, 0o755)
        const ran = yield* run(["job", "show", noBatch], { XRIO_BROWSER_PATH: browser })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        assert.match(ran.stderr, /exited with 3 before it was found running/u)
        assert.match(ran.stderr, /What the Engine of process \d+ wrote:\n/u)
        assert.include(ran.stderr, "the stand-in browser exits at once")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "stops an Engine of another release a client started, and starts one of its own in its place, for a command and xrio mcp",
    () =>
      Effect.gen(function*() {
        const { stateDirectory, note, run } = yield* placesWithEngine
        // Each at the level that writes no warning: the line is the command's own, written whatever the level. And
        // at another level than the older Engine's, so that the replacement's level is the one passed on to it.
        const commands: ReadonlyArray<readonly [ReadonlyArray<string>, number]> = [
          [["job", "show", noBatch, "--log-level", "error"], exitCodes.not_found],
          // Its standard input ended at once, after which it exits 0, once it has found its Engine.
          [["mcp", "--log-level", "error"], 0]
        ]
        for (const [command, code] of commands) {
          // The Engine of this release the command before started, stopped, since a command of the older release
          // never stops one of a later release.
          if (recordedPid(stateDirectory) !== undefined) {
            const stopped = yield* run(["stop"], {}, [])
            assert.strictEqual(stopped.code, 0, stopped.stderr)
          }
          // An Engine of the older release, which a command of that release starts in the background.
          const started = yield* run(
            ["job", "show", noBatch, "--log-level", "debug"],
            { OTHER_RELEASE: older },
            undefined,
            otherRelease
          )
          const engine = yield* note
          assert.strictEqual(started.code, exitCodes.not_found, started.stderr)
          assert.isDefined(engine, "the Engine of the older release")
          const port = recordedPort(stateDirectory)
          const ran = yield* run(command, {}, [])
          assert.strictEqual(ran.code, code, `${command[0]}: ${ran.stderr}`)
          assert.include(ran.stderr, `Stopped the Engine of xrio ${older} on `, command[0])
          assert.include(ran.stderr, `which a client had started, to start one of this release, xrio ${version}`)
          const replacement = yield* note
          assert.isDefined(replacement, `${command[0]}: the Engine started in its place`)
          assert.notStrictEqual(replacement, engine, command[0])
          assert.strictEqual(recordedPort(stateDirectory), port, `${command[0]}: the port it listens on`)
          // The level the older Engine logged at, debug, and not this command's.
          assert.strictEqual(yield* loggedAt(stateDirectory), "debug", `${command[0]}: the level it logs at`)
          assert.isTrue(yield* ProcessState.hasEnded(engine ?? 0), `${command[0]}: the older Engine has ended`)
        }
        assert.strictEqual(recordedPid(stateDirectory), yield* note, "the Engine of this release, still running")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    300_000
  )

  it.live(
    "refuses an Engine of another release xrio serve started, naming both releases and xrio stop, and leaves it running",
    () =>
      Effect.gen(function*() {
        const { where, stateDirectory, note, run } = yield* placesWithEngine
        yield* serve(where, [], { variables: { OTHER_RELEASE: older }, script: otherRelease })
        const engine = yield* note
        assert.isDefined(engine, "the Engine xrio serve of the older release started")
        for (const command of [["job", "show", noBatch], ["fetch", "https://example.com/"], ["mcp"]]) {
          const ran = yield* run(command, {}, [])
          assert.strictEqual(ran.code, engineUnavailable, `${command[0]}: ${ran.stderr}`)
          assert.include(ran.stderr, `runs xrio ${older}, and this command is xrio ${version}`, command[0])
          assert.include(ran.stderr, "since xrio serve started it, not a client", command[0])
          assert.include(ran.stderr, "Run xrio stop with this command's settings", command[0])
        }
        assert.strictEqual(recordedPid(stateDirectory), engine, "the Engine xrio serve started, still the record's")
        assert.isFalse(yield* ProcessState.hasEnded(engine ?? 0), "the Engine xrio serve started, still running")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "refuses, from a command of an earlier release, an Engine of a later one xrio serve started, saying to start the command again, and leaves it running",
    () =>
      Effect.gen(function*() {
        const { where, stateDirectory, note, run } = yield* placesWithEngine
        yield* serve(where, [])
        const engine = yield* note
        assert.isDefined(engine, "the Engine xrio serve of this release started")
        for (const command of [["job", "show", noBatch], ["mcp"]]) {
          const ran = yield* run(command, { OTHER_RELEASE: older }, [], otherRelease)
          assert.strictEqual(ran.code, engineUnavailable, `${command[0]}: ${ran.stderr}`)
          assert.include(ran.stderr, `runs xrio ${version}, and this command is xrio ${older}`, command[0])
          assert.include(ran.stderr, "since it is of a later release than this command", command[0])
          assert.include(ran.stderr, "Start this command again", command[0])
        }
        assert.strictEqual(recordedPid(stateDirectory), engine, "the Engine xrio serve started, still the record's")
        assert.isFalse(yield* ProcessState.hasEnded(engine ?? 0), "the Engine xrio serve started, still running")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  )

  it.live(
    "leaves running the Engine of a later release that a command started in the place of an xrio mcp's own, when that xrio mcp, left running, finds the Engine again, and refuses it",
    () =>
      Effect.gen(function*() {
        const { stateDirectory, where, note, run } = yield* placesWithEngine
        // An MCP client's xrio mcp of the older release, which starts an Engine of its release, and stays open.
        const relay = yield* olderMcpLeftRunning(where)
        yield* relay.send(requestLine(1, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "xrio-tests", version: "1" }
        }))
        assert.include(yield* relay.answerTo(1), `"result":{"protocolVersion":`, relay.written.stderr)
        yield* relay.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
        const olderEngine = yield* note
        assert.isDefined(olderEngine, "the Engine the older xrio mcp started")
        // After the upgrade, a command of this release starts one of its own in that Engine's place.
        const ran = yield* run(["job", "show", noBatch], {}, [])
        assert.strictEqual(ran.code, exitCodes.not_found, ran.stderr)
        assert.include(ran.stderr, `Stopped the Engine of xrio ${older} on `)
        const engine = yield* note
        assert.notStrictEqual(engine, olderEngine)
        // The older xrio mcp's next request finds the Engine again, which does not have its session, and refuses it.
        yield* relay.send(requestLine(2, "ping"))
        const pinged = yield* relay.answerTo(2)
        assert.include(pinged, `runs xrio ${version}, and this command is xrio ${older}`, relay.written.stderr)
        assert.include(pinged, "Start this command again")
        assert.strictEqual(recordedPid(stateDirectory), engine, "the Engine of this release, still the record's")
        assert.isFalse(yield* ProcessState.hasEnded(engine ?? 0), "the Engine of this release, still running")
        assert.strictEqual(yield* relay.close, 0, relay.written.stderr)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    300_000
  )
})
