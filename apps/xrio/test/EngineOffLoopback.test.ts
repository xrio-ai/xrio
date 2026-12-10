// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Storage } from "@xrio-dev/engine"
import { openedStateDirectory } from "@xrio-dev/engine/test/Paths"
import { Duration, Effect, Redacted, Schedule, Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { makeEngineKey } from "xrio-contract"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineRunning, engineUnavailable } from "../src/ExitCode.ts"
import * as Finder from "../src/Finder.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { printableLine } from "../src/Output.ts"
import * as ProcessState from "../src/ProcessState.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { xrio } from "./Xrio.ts"

/** How this system's user stops an Engine no request reaches: on Windows a signal Node sends it ends it at once. */
const stopsIt = process.platform === "win32"
  ? `ending its process, as taskkill /F does, stops it at once, without its shutdown, and the next xrio serve here removes the record it leaves`
  : "SIGTERM to its process stops it"

/**
 * A state directory of the test's own, opened as an Engine opens one, so
 * that it is private, and on Windows passes its access list on to what is
 * made in it, and resolved as Storage resolves one.
 */
const stateDirectory = openedStateDirectory

/**
 * A folder name that the cleaning of URL secrets reads, with the path before
 * it, as a URL whose fragment, from a later `#`, runs to the end of the line:
 * by its colon; or on Windows, which allows none in a name, by the drive's.
 */
const readsAsScheme = process.platform === "win32" ? "archive-2026" : "archive:2026"

describe("the record of an Engine in server mode", () => {
  it("gives the loopback URL that reaches an Engine, and none for one address off loopback", () => {
    assert.strictEqual(EngineRecord.recordUrl("http://127.0.0.1:43517"), "http://127.0.0.1:43517")
    assert.strictEqual(EngineRecord.recordUrl("http://127.0.0.2:43517"), "http://127.0.0.2:43517")
    assert.strictEqual(EngineRecord.recordUrl("http://[::1]:43517"), "http://[::1]:43517")
    // Every address of a family: that family's loopback address reaches it.
    assert.strictEqual(EngineRecord.recordUrl("http://0.0.0.0:43517"), "http://127.0.0.1:43517")
    assert.strictEqual(EngineRecord.recordUrl("http://[::]:43517"), "http://[::1]:43517")
    // Every address of IPv4 as IPv6 maps it, which Node writes `[::ffff:0:0]`; an IPv4 loopback address so mapped is
    // loopback, and kept as it is.
    assert.strictEqual(EngineRecord.recordUrl("http://[::ffff:0:0]:43517"), "http://127.0.0.1:43517")
    assert.strictEqual(EngineRecord.recordUrl("http://[::ffff:7f00:2]:43517"), "http://[::ffff:7f00:2]:43517")
    // HTTP's own port, which a URL leaves out.
    assert.strictEqual(EngineRecord.recordUrl("http://0.0.0.0"), "http://127.0.0.1")
    // One address off loopback, which no loopback address reaches, mapped or not, and a URL that does not parse.
    assert.isUndefined(EngineRecord.recordUrl("http://[::ffff:c000:207]:43517"))
    assert.isUndefined(EngineRecord.recordUrl("http://"))
    assert.isUndefined(EngineRecord.recordUrl("http://192.0.2.7:43517"))
    assert.isUndefined(EngineRecord.recordUrl("http://[2001:db8::7]:43517"))
  })

  it("reads a record with no URL, and refuses one whose URL is off loopback", () => {
    const decode = Schema.decodeUnknownExit(Schema.fromJsonString(EngineRecord.EngineRecord))
    assert.deepStrictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))("{\"pid\":42}"), {
      pid: 42
    })
    assert.strictEqual(decode("{\"pid\":42,\"url\":\"http://192.0.2.7:43517\"}")._tag, "Failure")
    assert.strictEqual(decode("{\"pid\":42,\"url\":\"http://0.0.0.0:43517\"}")._tag, "Failure")
  })

  it.live(
    "has xrio status, xrio stop, the finder and a second xrio serve name an Engine in server mode off loopback, and send it nothing",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // Its key file is there, so that nothing but the record's missing URL keeps a client from sending the key.
        writeFileSync(join(directory, KeyFile.fileName), `${Redacted.value(makeEngineKey())}\n`, { mode: 0o600 })
        const holder = yield* EngineRecordProcess.start(directory, "none")
        assert.strictEqual(holder.line, "held")
        const pid = holder.child.pid ?? 0
        const found = yield* Finder.look(directory)
        assert.deepStrictEqual(found, { _tag: "NoLoopbackUrl", pid })
        const hint = `and the key file's key was sent nowhere: ${stopsIt}`
        const named = `in server mode, process ${pid}, at no loopback URL, so it was not asked for its proof`
        const env = { XRIO_STATE_DIRECTORY: directory }
        const status = yield* xrio(["status"], { env })
        assert.strictEqual(status.code, engineUnavailable, status.stderr)
        assert.strictEqual(status.stdout, "")
        assert.include(status.stderr, printableLine(`An Engine holds ${directory} ${named}, ${hint}`))
        const stop = yield* xrio(["stop"], { env })
        assert.strictEqual(stop.code, engineUnavailable, stop.stderr)
        assert.include(stop.stderr, printableLine(`An Engine holds ${directory} ${named} or to stop, ${hint}`))
        const refused = yield* Effect.flip(Finder.findOrStart(directory, { xrio: ["/nonexistent/xrio"] }))
        assert.strictEqual(refused._tag, "EngineNotFound")
        assert.include(
          refused._tag === "EngineNotFound" ? refused.reason : "",
          `an Engine holds it ${named}, ${hint}`
        )
        const serve = yield* xrio(["serve"], { env: { XRIO_BROWSER_PATH: undefined, ...env } })
        assert.strictEqual(serve.code, engineRunning, serve.stderr)
        assert.include(
          serve.stderr,
          printableLine(`An Engine already runs on the state directory ${directory}, ${named}, ${hint}`)
        )
        assert.isNull(holder.child.exitCode)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect("takes a record with no URL whose process has ended for a killed Engine's, as of one still starting", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // A process that has ended and been reaped: its id names no process now.
      const ended = spawnSync(process.execPath, ["-e", ""]).pid
      yield* EngineRecord.hold(directory)
      yield* EngineRecord.publish(directory, { pid: ended })
      assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live.skipIf(process.platform !== "linux")(
    "takes a record with no URL whose process has exited but not been reaped for a killed Engine's",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        // A shell starts a process, prints its id, and becomes `sleep`, which never reads that process's status:
        // so once the process exits, it stays a process that has exited, `Z`, until `sleep` ends. The process
        // exits only once its parent is `sleep`, since the shell itself reaps a child that exits before its
        // `exec`, as one that exits at once can. It is given its parent's id, since its own `$PPID` would name
        // whatever adopted it if the parent were gone before it started; and it exits once that parent is gone,
        // or after about as long as `sleep` lasts, so that it never outlives the test.
        const childScript = [
          `checks=0`,
          `while [ "$checks" -lt 3000 ] && read -r name < "/proc/$1/comm"; do`,
          `  [ "$name" = sleep ] && exit`,
          `  checks=$((checks + 1))`,
          `  sleep 0.01`,
          `done`
        ].join("\n")
        const parent = yield* Effect.acquireRelease(
          Effect.sync(() =>
            spawn("sh", ["-c", `sh -c "$1" sh "$$" & echo $!; exec sleep 30`, "sh", childScript], {
              stdio: ["ignore", "pipe", "ignore"]
            })
          ),
          (child) => Effect.sync(() => child.kill("SIGKILL"))
        )
        const exited = yield* Effect.callback<number>((resume) => {
          parent.stdout.once("data", (data: Buffer) => resume(Effect.succeed(Number(data.toString().trim()))))
        })
        yield* Effect.sync(() => readFileSync(`/proc/${exited}/stat`, "utf8")).pipe(
          Effect.repeat({
            until: (stat) => stat.charAt(stat.lastIndexOf(")") + 2) === "Z",
            schedule: Schedule.spaced("20 millis")
          }),
          Effect.timeoutOrElse({ duration: Duration.seconds(5), orElse: () => Effect.die("the process never exited") })
        )
        yield* EngineRecord.hold(directory)
        yield* EngineRecord.publish(directory, { pid: exited })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(process.platform !== "linux")(
    "takes a record with no URL whose process id another process now has, as its start shows, for a killed Engine's",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const started = yield* ProcessState.startOf(process.pid)
        assert.isDefined(started)
        yield* EngineRecord.hold(directory)
        // This process's id, as a process given the id of an Engine killed before it would have, with that Engine's
        // start: not this process's.
        // With this boot's id, so that the start alone tells it apart.
        const boot = yield* ProcessState.currentBoot()
        // In this process's namespace, as `xrio serve` writes its own, so that the start alone is what differs.
        const pidNamespace = yield* ProcessState.currentPidNamespace()
        const timeNamespace = yield* ProcessState.currentTimeNamespace()
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          started: `${started}0`,
          ...(boot === undefined ? {} : { boot }),
          ...(pidNamespace === undefined ? {} : { pidNamespace }),
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
        // With this process's own start, the record is its own.
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          ...(started === undefined ? {} : { started }),
          ...(boot === undefined ? {} : { boot }),
          ...(pidNamespace === undefined ? {} : { pidNamespace }),
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "NoLoopbackUrl", pid: process.pid })
        // And with no namespace, as a record written before records named it: no Engine it can name.
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          ...(started === undefined ? {} : { started }),
          ...(boot === undefined ? {} : { boot })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(process.platform !== "linux")(
    "takes a record with no URL and no start for no Engine it can name, on Linux, where every Engine writes its start",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        yield* EngineRecord.hold(directory)
        // This process's id, there and running, in its namespace, with no start: nothing tells it from another
        // given that id.
        const pidNamespace = yield* ProcessState.currentPidNamespace()
        const timeNamespace = yield* ProcessState.currentTimeNamespace()
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          ...(pidNamespace === undefined ? {} : { pidNamespace }),
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.live(
    "keeps how this system stops an Engine at no loopback URL in every line, whatever the state directory's path",
    () =>
      Effect.gen(function*() {
        // A path the cleaning of URL secrets reads as a URL whose fragment runs to the end of the line.
        // Made as an Engine makes a state directory, so that on Windows it is private, taking nothing from the
        // folder above it.
        const directory = yield* Storage.openStateDirectory(join(yield* stateDirectory, "states", readsAsScheme, "#2"))
        const holder = yield* EngineRecordProcess.start(directory, "none")
        assert.strictEqual(holder.line, "held")
        for (const command of ["status", "stop"]) {
          const ran = yield* xrio([command], { env: { XRIO_STATE_DIRECTORY: directory } })
          assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
          assert.include(ran.stderr, `process ${holder.child.pid}, at no loopback URL`)
          assert.include(ran.stderr, stopsIt)
        }
        // A second xrio serve's refusal keeps them too.
        const serve = yield* xrio(["serve"], { env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(serve.code, engineRunning, serve.stderr)
        assert.include(serve.stderr, `process ${holder.child.pid}, at no loopback URL`)
        assert.include(serve.stderr, stopsIt)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "keeps what follows the state directory's path whole in the lines that name a file of the Engine's",
    () =>
      Effect.gen(function*() {
        // Made as an Engine makes a state directory, so that on Windows it is private, taking nothing from the
        // folder above it.
        const directory = yield* Storage.openStateDirectory(join(yield* stateDirectory, "states", readsAsScheme, "#2"))
        // A holder with a record and no key file: each line names the key file and why it cannot be used.
        const holder = yield* EngineRecordProcess.start(directory, "http://127.0.0.1:2")
        assert.strictEqual(holder.line, "held")
        const serve = yield* xrio(["serve"], { env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(serve.code, engineRunning, serve.stderr)
        assert.include(serve.stderr, "cannot be used: there is none")
        const status = yield* xrio(["status"], { env: { XRIO_STATE_DIRECTORY: directory } })
        assert.strictEqual(status.code, engineUnavailable, status.stderr)
        assert.include(status.stderr, "cannot be used: there is none")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect("has a second xrio serve say an Engine is still starting beside a killed Engine's record with no URL", () =>
    Effect.gen(function*() {
      const directory = yield* stateDirectory
      // A process that has ended and been reaped, whose record names no URL, as a killed server-mode Engine's does
      // while the Engine now holding the lock takes over.
      const ended = spawnSync(process.execPath, ["-e", ""]).pid
      yield* EngineRecord.hold(directory)
      yield* EngineRecord.publish(directory, { pid: ended })
      const serve = yield* xrio(["serve"], { env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: directory } })
      assert.strictEqual(serve.code, engineRunning, serve.stderr)
      assert.include(serve.stderr, ", and is still starting")
      assert.notInclude(serve.stderr, "record's URL")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.skipIf(process.platform !== "linux")(
    "takes a record with no URL from another boot of the system, or with no boot, for no Engine it can name",
    () =>
      Effect.gen(function*() {
        const directory = yield* stateDirectory
        const started = yield* ProcessState.startOf(process.pid)
        const boot = yield* ProcessState.currentBoot()
        assert.isDefined(started)
        assert.isDefined(boot)
        const pidNamespace = yield* ProcessState.currentPidNamespace()
        const timeNamespace = yield* ProcessState.currentTimeNamespace()
        assert.isDefined(pidNamespace)
        yield* EngineRecord.hold(directory)
        // This process's id, start and namespace, as a process of a later boot could have, with another boot's id.
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          started: started ?? "",
          boot: `${boot}-before`,
          pidNamespace,
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
        // And with no boot at all.
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          started: started ?? "",
          pidNamespace,
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "Starting" })
        // With this boot's id, the record is this process's own.
        yield* EngineRecord.publish(directory, {
          pid: process.pid,
          started: started ?? "",
          boot: boot ?? "",
          pidNamespace,
          ...(timeNamespace === undefined ? {} : { timeNamespace })
        })
        assert.deepStrictEqual(yield* Finder.look(directory), { _tag: "NoLoopbackUrl", pid: process.pid })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )
})
