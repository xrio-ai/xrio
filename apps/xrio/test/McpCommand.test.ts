// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import { EngineOutdated } from "xrio-contract"
import { EngineNotReached, SettingsDiffer } from "../src/EngineConnection.ts"
import { Exit as CliExit, exitCodes, usageError } from "../src/ExitCode.ts"
import { endCodeOf, endedWith, foundEngineProblem, makeLineWriter, readInput, settleOutput } from "../src/McpCommand.ts"
import type { ReadLine } from "../src/McpRelay.ts"
import { printableLine } from "../src/Output.ts"
import * as ProcessStages from "./ProcessStages.ts"
import * as StandardErrorProcess from "./StandardErrorProcess.ts"
import * as StuckOutputProcess from "./StuckOutputProcess.ts"

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))

describe("xrio mcp's writing of standard output", () => {
  it.live("fails a line with OutputClosed once a write has failed, the stream's error heard, not thrown", () =>
    Effect.gen(function*() {
      // A stream every write of which fails, as standard output once the client has closed its end of the pipe.
      const closed = new Writable({ write: (_chunk, _encoding, done) => done(new Error("write EPIPE")) })
      const write = yield* makeLineWriter(closed)
      const first = yield* Effect.flip(write("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"))
      // The stream's `error` event, which Node emits after the write's callback, has been heard by then.
      yield* Effect.sleep(10)
      const second = yield* Effect.flip(write("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}"))
      assert.deepStrictEqual([first.reason, second.reason], ["write EPIPE", "write EPIPE"])
      assert.isTrue(closed.destroyed)
    }))

  it.live("hears a write that fails once the scope it was made in has closed, as one still pending as the relay ends", () =>
    Effect.gen(function*() {
      // A stream that holds each write, as standard output whose reader has stopped reading.
      let fail: ((cause: Error) => void) | undefined
      const holding = () => fail !== undefined
      const blocked = new Writable({
        write: (_chunk, _encoding, done) => {
          fail = done
        }
      })
      const closed = Effect.callback<void>((resume) => {
        blocked.once("close", () => resume(Effect.void))
      })
      yield* Effect.scoped(Effect.gen(function*() {
        const write = yield* makeLineWriter(blocked)
        const pending = yield* Effect.forkChild(write("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"))
        while (!holding()) yield* Effect.sleep(5)
        yield* Fiber.interrupt(pending)
      }))
      // The write fails once its scope has closed; with no listener left, Node's `error` would be unhandled.
      fail?.(new Error("write EPIPE"))
      yield* closed
      assert.isTrue(blocked.destroyed)
    }))
})

/**
 * How long `ran` gives a process to end, its pipes closed, before it says it
 * is still running: 30 s on Windows, 10 s elsewhere. The process ends itself
 * after waits it is configured with, which a slow runner can stretch: a
 * config file's refusal whose standard error is not read waits up to 2 s for
 * its line (`WorkerOutput.diagnosticOutput`), then up to 2 s at its end for
 * its output (`McpCommand.settleOutput`); the command line's refusal, which
 * goes through Node's console, and a process whose output is held wait for
 * the end's 2 s alone. On a hosted Windows runner of ordinary speed, its
 * start took 1.5 to 2.2 s, and each later stage its configured wait and
 * under 0.5 s more. On slow ones, a case with no such wait took up to 7.4 s
 * from spawn to close. 30 s leaves 26 s past the longest configured wait,
 * over three times that, for the start, the refusal, any stretch of the
 * waits and the test hearing of the end, together. `ran` gives each
 * process's stages, so that a run past the limit names the stage it was in.
 */
const endLimitMs = process.platform === "win32" ? 30_000 : 10_000

/**
 * The mark `ran` judges a process at where its limit is longer, as on
 * Windows: 10 s after its spawn, the limit before it grew there. A process not
 * ended by then, its pipes closed, is said to have passed it, with its stages
 * so far and, on Windows, whether the system still ran it, and is let run on
 * to its limit, so that a slow run that still ends names its slow stage too.
 */
const markMs = 10_000

/** The limit of a case that makes `runs` runs of `ran`, each up to `endLimitMs`, with 10 s for the rest. */
const limitFor = (runs = 1) => ({ timeout: runs * endLimitMs + 10_000 })

/**
 * A process `ran` ran: its exit code, or still running where it had not
 * exited or its pipes had not closed by the limit; its standard error, as
 * read; and its stages (`stagesOf`).
 */
interface Ran {
  readonly code: number | null | "still running"
  readonly stderr: string
  readonly stages: string
}

/**
 * The stages of a process `ran` ran, in milliseconds after its spawn was
 * called, `begun`, in the order they came: what the test saw, `spawn`,
 * `exit`, `close`, its pipes' close, `mark`, where it passed `markMs`, and
 * `limit`, where the limit ran out,
 * among the lines `ProcessStages.ts` wrote from within, `marked`, `began`,
 * `loaded` and each `worker`; then those of `spawn`, `exit` and `close` the
 * test did not see. On Windows, the last `worker` is `xrio mcp`'s standard
 * streams made, once its modules have loaded and before its command line is
 * read: before it, the process's start; from it to `exit`, its command and
 * its end's waits; from `exit` to `close`, its pipes' close.
 */
const stagesOf = (begun: number, seen: ReadonlyArray<readonly [string, number]>, marked: string) => {
  const within = marked.split("\n").flatMap((line) => {
    const [stage, at] = line.split(" ")
    return stage === undefined || stage === "" || at === undefined ? [] : [[stage, Number(at)] as const]
  })
  const unseen = ["spawn", "exit", "close"].filter((stage) => !seen.some(([name]) => name === stage))
  const times = [...seen, ...within].toSorted(([, one], [, other]) => one - other)
    .map(([stage, at]) => `${stage} ${Math.round(at - begun)}`)
  return [times.join(", "), ...unseen.map((stage) => `no ${stage}`)].join("; ")
}

/** Whether the system runs a process of `pid`, by a signal 0 that only asks. */
const stillRunning = (pid: number | undefined) => {
  if (pid === undefined) return false
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

/** The text of the file at `path`, or nothing where the process wrote none. */
const textOf = (path: string) => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

/**
 * How a process of `args`, run by Node, ended within `endLimitMs`, its
 * standard output and standard error pipes, each read unless `held` names it,
 * held open and never read, or `closed` names it, whose reading end is closed
 * at once. On Windows each process's stages are also written to the test's
 * output, so that a run that passes gives them too.
 */
const ran = Effect.fn("McpCommandTest.ran")(function*(
  args: ReadonlyArray<string>,
  options: { readonly held?: "stdout" | "stderr"; readonly closed?: "stderr" } = {}
) {
  return yield* Effect.promise((): Promise<Ran> => {
    const folder = mkdtempSync(join(tmpdir(), "xrio-stages-"))
    const marks = join(folder, "stages")
    const seen: Array<readonly [string, number]> = []
    const see = (stage: string) => () => void seen.push([stage, ProcessStages.now()])
    const begun = ProcessStages.now()
    // With Node's compile cache off, which `xrio` would otherwise write in the developer's own folder for caches.
    const child = spawn(process.execPath, ["--import", ProcessStages.url, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1", [ProcessStages.variable]: marks }
    })
    child.once("spawn", see("spawn"))
    child.once("exit", see("exit"))
    child.once("close", see("close"))
    let stderr = ""
    for (const stream of ["stdout", "stderr"] as const) {
      if (stream === options.held) child[stream].pause()
      else if (stream === options.closed) child[stream].destroy()
      else child[stream].on("data", (chunk: Buffer) => void (stream === "stderr" && (stderr += chunk.toString())))
    }
    // On Windows, whether the system still runs the process as it is judged, which the test's own thread may not have
    // heard yet, if it was held. Elsewhere a process that ended meanwhile is not yet reaped, and would count as
    // running, so nothing is said.
    const judge = (stage: string) =>
      see(process.platform === "win32" ? `${stage} (${stillRunning(child.pid) ? "running" : "ended"})` : stage)()
    const mark = endLimitMs > markMs
      ? setTimeout(() => {
        judge("mark")
        const sofar = stagesOf(begun, seen, textOf(marks))
        // oxlint-disable-next-line no-console -- a slow run's stages, read in the runner's log, whether it ends or not.
        console.log(`The process passed ${markMs} ms; its stages so far, in ms after its spawn: ${sofar}`)
      }, markMs)
      : undefined
    let limit: NodeJS.Timeout | undefined
    return Promise.race([
      new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code))),
      new Promise<"still running">((resolve) => {
        limit = setTimeout(() => {
          judge("limit")
          resolve("still running")
        }, endLimitMs)
      })
    ]).then((code) => {
      clearTimeout(mark)
      clearTimeout(limit)
      if (code === "still running") child.kill("SIGKILL")
      const stages = stagesOf(begun, seen, textOf(marks))
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
      // oxlint-disable-next-line no-console -- the hosted runner's log is where a passing run's stages are read.
      if (process.platform === "win32") console.log(`The process's stages, in ms after its spawn: ${stages}`)
      return { code, stderr, stages }
    })
  })
})

/**
 * How `StuckOutputProcess` ended within `endLimitMs`, its standard output, or its
 * standard error with `stream` so, a pipe held open and never read, so that
 * its write of a long line waits on it.
 */
const stuckRan = (stream: "stdout" | "stderr") => ran([StuckOutputProcess.path, stream], { held: stream })

describe("xrio mcp's end", () => {
  it.live("gives up on standard output past its wait when a write is still pending, as to a client that reads no more", () =>
    Effect.gen(function*() {
      // A stream that never finishes a write, as standard output whose reader stays open but reads no more.
      const stuck = new Writable({ highWaterMark: 1, write: () => undefined })
      const write = yield* makeLineWriter(stuck)
      yield* Effect.forkChild(write("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"))
      yield* Effect.yieldNow
      let gaveUp = false
      yield* settleOutput([stuck], 50, () => {
        gaveUp = true
      })
      assert.isTrue(gaveUp)
    }))

  it("gives the end's exit code: 130 on a signal, a refusal's own, 1 for another failure, and 0 otherwise", () => {
    assert.deepStrictEqual(
      [
        endCodeOf(Exit.interrupt()),
        endCodeOf(Exit.fail(new CliExit({ code: 3 }))),
        endCodeOf(Exit.fail("broke")),
        endCodeOf(Exit.die(new Error("broke"))),
        endCodeOf(Exit.void)
      ],
      [130, 3, exitCodes.internal, exitCodes.internal, 0]
    )
  })

  it("ends a refusal whose line on standard error was never written with 1, and anything else as it ended", () => {
    const refusal = new CliExit({ code: usageError })
    assert.deepStrictEqual(
      [endedWith(refusal, true), endedWith(refusal, false), endedWith("broke", true)],
      [new CliExit({ code: exitCodes.internal }), refusal, "broke"]
    )
  })

  it.live(
    "says why it cannot start, through the command, and exits with the refusal's code",
    () =>
      Effect.gen(function*() {
        const folder = mkdtempSync(join(tmpdir(), "xrio-mcp-"))
        yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
        // A key no setting has: refused as the settings are read, before any Engine is sought. On Windows the line goes
        // through standard error's worker, and the end waits for it before the process ends.
        const config = join(folder, "xrio.yaml")
        writeFileSync(config, "noSuchSetting: 1\n")
        const refused = yield* ran([main, "mcp", "--config", config])
        assert.strictEqual(refused.code, usageError, `${refused.stages}\n${refused.stderr}`)
        assert.include(refused.stderr, `The config file ${printableLine(config)} cannot be used`)
      }).pipe(Effect.scoped),
    limitFor()
  )

  it.live.runIf(process.platform === "win32")(
    "ends with its refusal's code, on Windows, when its refusal is longer than standard error holds and is not read",
    () =>
      Effect.gen(function*() {
        const folder = mkdtempSync(join(tmpdir(), "xrio-mcp-"))
        yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
        // An explicit key of 128 KiB, which the refusal names whole: more than the pipe holds. Its line waits for the
        // reader no longer than 2 s, and the end's own wait then ends the process, with the refusal's code.
        const config = join(folder, "xrio.yaml")
        writeFileSync(config, `? ${"k".repeat(128 * 1024)}\n: 1\n`)
        const refused = yield* ran([main, "mcp", "--config", config], { held: "stderr" })
        assert.strictEqual(refused.code, usageError, refused.stages)
      }).pipe(Effect.scoped),
    limitFor()
  )

  it.live.runIf(process.platform === "win32")(
    "ends, on Windows, when its command line is refused at length into standard error that is not read",
    () =>
      Effect.gen(function*() {
        // An unknown option of 20,000 zero-width spaces, within the 32,767 characters a Windows command line holds,
        // which the refusal quotes, each as its six-character escape, with the help: some 137 KB, more than the pipe
        // holds. `xrio` gives `xrio mcp` its streams before the command line is read, so the end's own wait ends it:
        // the parser's refusal and the help go through Node's console, whose write waits for nothing, onto standard
        // error's worker, which alone waits on the reader, and the end then gives that write 2 s.
        const refused = yield* ran([main, "mcp", `--${"\u200B".repeat(20_000)}`], { held: "stderr" })
        assert.strictEqual(refused.code, usageError, refused.stages)
      }),
    limitFor()
  )

  it.live.runIf(process.platform === "win32")(
    "ends with 1, on Windows, when its short refusal cannot be written to standard error its reader has closed",
    () =>
      Effect.gen(function*() {
        const folder = mkdtempSync(join(tmpdir(), "xrio-mcp-"))
        yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(folder, { recursive: true, force: true })))
        // Its line waits for the worker's write, so its failure is heard: a line standard error cannot take ends
        // `xrio` with 1, as on Linux and macOS, not with the refusal's code.
        const config = join(folder, "xrio.yaml")
        writeFileSync(config, "noSuchSetting: 1\n")
        const refused = yield* ran([main, "mcp", "--config", config], { closed: "stderr" })
        assert.strictEqual(refused.code, exitCodes.internal, refused.stages)
      }).pipe(Effect.scoped),
    limitFor()
  )

  it.live(
    "says every line on standard error past what it holds at once, as a reader takes them, and ends with 0",
    () =>
      Effect.gen(function*() {
        const said = yield* ran([StandardErrorProcess.path])
        assert.strictEqual(said.code, 0, `${said.stages}\n${said.stderr.slice(-500)}`)
        const numbers = said.stderr.split("\n").flatMap((line) => /^xrio: (\d+) /u.exec(line)?.[1] ?? [])
        assert.deepStrictEqual(numbers, Array.from({ length: StandardErrorProcess.lines.count }, (_, at) => `${at}`))
        assert.include(said.stderr, "the last line")
      }),
    limitFor()
  )

  it.live(
    "says every log line on standard error through the console, as a reader takes them, and ends with 0",
    () =>
      Effect.gen(function*() {
        const said = yield* ran([StandardErrorProcess.path, "console"])
        assert.strictEqual(said.code, 0, `${said.stages}\n${said.stderr.slice(-500)}`)
        const numbers = said.stderr.split("\n").flatMap((line) => /^xrio: (\d+) /u.exec(line)?.[1] ?? [])
        assert.deepStrictEqual(numbers, Array.from({ length: StandardErrorProcess.lines.count }, (_, at) => `${at}`))
      }),
    limitFor()
  )

  it.live.runIf(process.platform === "win32")(
    "goes on to its end, on Windows, once the reader has closed standard error",
    () =>
      Effect.gen(function*() {
        // Each write to standard error's worker then fails: held, not thrown, so log lines, which take no failure, go
        // on to an end with 0; while a line of `xrio`'s own that standard error cannot take ends it with 1, as on
        // Linux and macOS.
        const logged = yield* ran([StandardErrorProcess.path, "console"], { closed: "stderr" })
        const own = yield* ran([StandardErrorProcess.path], { closed: "stderr" })
        assert.deepStrictEqual([logged.code, own.code], [0, exitCodes.internal], `${logged.stages}\n${own.stages}`)
      }),
    limitFor(2)
  )

  it.live(
    "ends a process whose standard output is a pipe held open and not read, once its wait has passed",
    () =>
      Effect.gen(function*() {
        // The process ends of itself, with no failure, which Effect's runtime ends no process on, and its held line keeps
        // it running: only the end's own wait, past its 2 s, ends it, with that end's code, 0. On Windows its end is
        // TerminateProcess, with the same code.
        const stuck = yield* stuckRan("stdout")
        assert.strictEqual(stuck.code, 0, stuck.stages)
      }),
    limitFor()
  )

  it.live.runIf(process.platform === "win32")(
    "ends a process whose standard error is a pipe held open and not read, on Windows, once its wait has passed",
    () =>
      Effect.gen(function*() {
        // Node writes standard error synchronously too there: routed through a worker, the end still comes.
        const stuck = yield* stuckRan("stderr")
        assert.strictEqual(stuck.code, 0, stuck.stages)
      }),
    limitFor()
  )

  it.live("waits for standard output's pending writes, and gives up on nothing once they are done", () =>
    Effect.gen(function*() {
      // A stream that finishes each write a little later, as a client that reads its answers.
      const slow = new Writable({ highWaterMark: 1, write: (_chunk, _encoding, done) => void setTimeout(done, 20) })
      const write = yield* makeLineWriter(slow)
      const written = yield* Effect.forkChild(write("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"))
      yield* Effect.yieldNow
      let gaveUp = false
      yield* settleOutput([slow], 2_000, () => {
        gaveUp = true
      })
      yield* Fiber.join(written)
      assert.deepStrictEqual([gaveUp, slow.writableLength], [false, 0])
    }))
})

describe("xrio mcp's reading of standard input", () => {
  it.live("hands on every line, the last without a line break among them, before it ends", () =>
    Effect.gen(function*() {
      const input = new PassThrough()
      const handed: Array<ReadLine> = []
      const relay = {
        // Each line handed on a while after it comes, as one waits for room among the messages in flight.
        line: (read: ReadLine) => Effect.sleep(5).pipe(Effect.andThen(Effect.sync(() => void handed.push(read))))
      }
      input.write("{\"a\":1}\n{\"b\"")
      input.end(":2}\n{\"c\":3}")
      yield* readInput(relay, input)
      assert.deepStrictEqual(handed, [
        { _tag: "Line", line: "{\"a\":1}" },
        { _tag: "Line", line: "{\"b\":2}" },
        { _tag: "Line", line: "{\"c\":3}" }
      ])
    }))

  it.live("hands on no more of a chunk's lines once its reading has been stopped", () =>
    Effect.gen(function*() {
      const input = new PassThrough()
      const handed: Array<ReadLine> = []
      const first = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const relay = {
        // The first line waits for room until the reading has been stopped, as standard output closed meanwhile.
        line: (read: ReadLine) =>
          Effect.suspend(() => {
            handed.push(read)
            return handed.length === 1
              ? Deferred.succeed(first, undefined).pipe(Effect.andThen(Deferred.await(go)))
              : Effect.void
          })
      }
      const reading = yield* Effect.forkChild(readInput(relay, input))
      input.write("{\"a\":1}\n{\"b\":2}\n{\"c\":3}\n")
      yield* Deferred.await(first)
      yield* Fiber.interrupt(reading)
      yield* Deferred.succeed(go, undefined)
      // The chunk's other lines would follow at once, were they handed on.
      yield* Effect.sleep(20)
      assert.deepStrictEqual(handed, [{ _tag: "Line", line: "{\"a\":1}" }])
    }))
})

describe("xrio mcp's refusal of an Engine it found", () => {
  it("gives an Engine whose settings differ, or that is older than its database, as refused, in the refusal's words, and one that did not answer as not reached", () => {
    const refused = foundEngineProblem(new SettingsDiffer({ settings: ["webhookSecret"] }))
    assert.strictEqual(refused._tag, "EngineRefused")
    assert.include(refused.reason, "The running Engine runs with other settings than this command's: webhookSecret")
    // One older than its state directory's database is refused in its engine_outdated's words.
    const outdated = foundEngineProblem(
      new EngineOutdated({ message: "stop this older xrio", databaseVersion: 19, knownVersion: 18 })
    )
    assert.deepStrictEqual(outdated._tag === "EngineRefused" ? outdated.reason : outdated._tag, "stop this older xrio")
    const unanswered = foundEngineProblem(new EngineNotReached({ reason: "The Engine did not answer" }))
    assert.deepStrictEqual(
      unanswered._tag === "EngineGone" ? [unanswered.reason, unanswered.mayHaveArrived] : unanswered._tag,
      ["The Engine did not answer", false]
    )
  })
})
