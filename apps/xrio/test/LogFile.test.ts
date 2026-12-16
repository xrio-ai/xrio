// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { openedStateDirectory } from "@xrio-ai/engine/test/Paths"
import { servedPipe } from "@xrio-ai/engine/test/ServedPipe"
import { Effect, FileSystem, Layer, Logger, Redacted, References } from "effect"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { makeEngineKey } from "xrio-contract"
import * as LogFile from "../src/LogFile.ts"
import { ArgumentsCut, argumentsCut } from "../src/Output.ts"

/** The lines of the file at `file`, each read back as JSON. */
const linesOf = (file: string): ReadonlyArray<{ readonly message: unknown; readonly level: string }> =>
  readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))

/** The log's only logger, before the file's: one that keeps each message in `messages`. */
const collecting = (messages: Array<unknown>) => Logger.layer([Logger.make(({ message }) => messages.push(message))])

/** The first letter of each message of `lines`. */
const first = (lines: ReadonlyArray<{ readonly message: unknown }>) =>
  lines.map(({ message }) => String(message).slice(0, 1))

/**
 * `effect` with its log written to `file` (`LogFile.layer`), at `level`,
 * with no other logger; the file written whole once it ends, as the layer's
 * scope closes.
 */
const logging = <A, E, R>(
  file: string,
  effect: Effect.Effect<A, E, R>,
  { level = "Warn", limit }: { readonly level?: "Warn" | "Info"; readonly limit?: number } = {}
) =>
  effect.pipe(
    Effect.provide(Layer.provide(LogFile.layer(file, limit), Logger.layer([]))),
    Effect.provideService(References.MinimumLogLevel, level)
  )

describe("LogFile", () => {
  it.effect("writes the log's lines as JSON lines, at the level the log is at, appended to what is there", () =>
    Effect.gen(function*() {
      const file = join(yield* openedStateDirectory, LogFile.fileName)
      yield* logging(file, Effect.andThen(Effect.logInfo("each request's line"), Effect.logWarning("first")))
      yield* logging(file, Effect.logError("second"))
      const lines = linesOf(file)
      assert.deepStrictEqual(lines.map(({ level, message }) => [level, message]), [["WARN", "first"], [
        "ERROR",
        "second"
      ]])
      yield* logging(file, Effect.logInfo("now at info"), { level: "Info" })
      assert.deepStrictEqual(linesOf(file).at(-1)?.message, "now at info")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect.skipIf(process.platform === "win32")(
    "makes the file readable and writable by its user alone, and tightens one others could read",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const made = join(directory, LogFile.fileName)
        yield* logging(made, Effect.logWarning("made"))
        assert.strictEqual(statSync(made).mode & 0o777, 0o600)
        const loose = join(directory, "loose.log")
        writeFileSync(loose, "", { mode: 0o644 })
        yield* logging(loose, Effect.logWarning("tightened"))
        assert.strictEqual(statSync(loose).mode & 0o777, 0o600)
        // The rotated copy is the file moved, so it keeps its mode, and the next file is made as the first was.
        yield* logging(made, Effect.forEach(["a", "b"], (word) => Effect.logWarning(word.repeat(300))), { limit: 400 })
        assert.strictEqual(statSync(LogFile.rotatedPath(made)).mode & 0o777, 0o600)
        assert.strictEqual(statSync(made).mode & 0o777, 0o600)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("moves the file to its rotated copy as a line would take it past the limit, replacing an older copy", () =>
    Effect.gen(function*() {
      const file = join(yield* openedStateDirectory, LogFile.fileName)
      const rotated = LogFile.rotatedPath(file)
      // Each line is about 420 bytes, so a limit of 1,300 takes three of them and no fourth.
      const words = ["a", "b", "c", "d", "e", "f", "g"]
      yield* logging(file, Effect.forEach(words, (word) => Effect.logWarning(word.repeat(300))), { limit: 1_300 })
      // Seven lines: three, then three in a second file that the third replaced as the copy, and the last.
      assert.deepStrictEqual(first(linesOf(rotated)), ["d", "e", "f"])
      assert.deepStrictEqual(first(linesOf(file)), ["g"])
      assert.isAtMost(statSync(rotated).size, 1_300)
      // A later Engine on the same file goes on from its size, rotating at the same limit.
      yield* logging(file, Effect.forEach(["h", "i", "j"], (word) => Effect.logWarning(word.repeat(300))), {
        limit: 1_300
      })
      assert.deepStrictEqual(first(linesOf(rotated)), ["g", "h", "i"])
      assert.deepStrictEqual(first(linesOf(file)), ["j"])
      // A line longer than the limit is written whole, to a file of its own.
      yield* logging(file, Effect.logWarning("k".repeat(2_600)), { limit: 1_300 })
      assert.deepStrictEqual(first(linesOf(rotated)), ["j"])
      assert.deepStrictEqual(first(linesOf(file)), ["k"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("writes no proxy's password, no URL's path or query and no key held redacted", () =>
    Effect.gen(function*() {
      const file = join(yield* openedStateDirectory, LogFile.fileName)
      const key = makeEngineKey()
      const proxy = "http://user-session-1:proxy-secret-word@proxy.example:8080"
      // A token in the path, as a link that resets a password carries it, and one in the query; and tokens in the
      // paths of an IPv6 host's URL, of a URL whose path has brackets, the second in brackets of its own, and of a
      // URL whose path has an apostrophe, which a browser keeps as it is, in quotes of its own.
      const page = "https://example.com/reset/path-secret-word?token=query-secret-word"
      const others =
        "http://[::1]:8080/reset/ipv6-secret-word and (https://example.com/tenant(acme)/paren-secret-word),"
        + " then 'https://example.com/o'brien/apostrophe-secret-word'."
      yield* logging(
        file,
        Effect.logWarning(`A tunnel through ${proxy} could not be opened, as ${others}`, key).pipe(
          Effect.annotateLogs({ proxy, page, key })
        )
      ).pipe(
        // The cut of the command line's arguments, as `xrio serve --proxy …` gives it.
        Effect.provideService(ArgumentsCut, argumentsCut(["serve", "--proxy", proxy]))
      )
      const written = readFileSync(file, "utf8")
      assert.include(written, "proxy.example")
      assert.include(written, "https://example.com")
      // Each URL by its origin, the text's own closing marks kept.
      assert.include(written, "http://[::1]:8080 and (https://example.com), then 'https://example.com'.")
      for (
        const secret of [
          "proxy-secret-word",
          "user-session-1",
          "path-secret-word",
          "query-secret-word",
          "ipv6-secret-word",
          "paren-secret-word",
          "acme",
          "brien",
          "apostrophe-secret-word",
          Redacted.value(key)
        ]
      ) {
        assert.notInclude(written, secret)
      }
      assert.strictEqual(linesOf(file).length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "warns once through the other loggers when the file cannot be opened, and the log goes on",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const directory = yield* openedStateDirectory
        // A folder where the file should be, which no open for writing takes.
        const file = join(directory, LogFile.fileName)
        yield* fileSystem.makeDirectory(file)
        const others: Array<unknown> = []
        const ended = yield* Effect.gen(function*() {
          yield* Effect.logWarning("first")
          // Past one flush, so that a second write would be tried.
          yield* Effect.sleep("1500 millis")
          yield* Effect.logWarning("second")
          return "went on"
        }).pipe(
          Effect.provide(Layer.provide(LogFile.layer(file), collecting(others))),
          Effect.provideService(References.MinimumLogLevel, "Warn")
        )
        assert.strictEqual(ended, "went on")
        const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
        assert.strictEqual(warnings.length, 1, String(others))
        assert.deepStrictEqual(
          others.filter((message) => String(message) === "first" || String(message) === "second"),
          [
            ["first"],
            ["second"]
          ]
        )
        assert.isFalse(existsSync(LogFile.rotatedPath(file)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  // A named pipe no program reads, as a log collector's that is down, which an open for writing would wait on.
  it.live.skipIf(process.platform === "win32")(
    "opens no path that is not a regular file, as a named pipe, and warns once, the log going on",
    () =>
      Effect.gen(function*() {
        const file = join(yield* openedStateDirectory, LogFile.fileName)
        assert.strictEqual(spawnSync("mkfifo", [file]).status, 0)
        const others: Array<unknown> = []
        const ended = yield* Effect.logWarning("first").pipe(
          Effect.as("went on"),
          Effect.provide(Layer.provide(LogFile.layer(file), collecting(others))),
          Effect.provideService(References.MinimumLogLevel, "Warn")
        )
        assert.strictEqual(ended, "went on")
        const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
        assert.strictEqual(warnings.length, 1, String(others))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  // On Windows, a look at a pipe's name, as `\\.\pipe\<name>`, connects to whatever process serves it: the path is
  // refused as a config file's is, before anything looks at it.
  it.live.skipIf(process.platform !== "win32")(
    "looks at no path Windows reads as a pipe's name, and warns once, the log going on",
    () =>
      Effect.gen(function*() {
        const name = `xrio-log-file-${process.pid}-${Date.now()}`
        const served = yield* servedPipe(name)
        const others: Array<unknown> = []
        const ended = yield* Effect.logWarning("first").pipe(
          Effect.as("went on"),
          Effect.provide(Layer.provide(LogFile.layer(`\\\\.\\pipe\\${name}`), collecting(others))),
          Effect.provideService(References.MinimumLogLevel, "Warn")
        )
        assert.strictEqual(ended, "went on")
        // Time for the pipe's server to take a connection anything made.
        yield* Effect.sleep("1 second")
        assert.strictEqual(served.connections(), 0)
        const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
        assert.strictEqual(warnings.length, 1, String(others))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  // A link at the path, as one to another of this user's files in a shared folder, is not followed.
  it.live.skipIf(process.platform === "win32")(
    "writes nothing through a link at the path, and warns once, the log going on",
    () =>
      Effect.gen(function*() {
        const directory = yield* openedStateDirectory
        const target = join(directory, "another file")
        writeFileSync(target, "kept\n", { mode: 0o644 })
        const file = join(directory, LogFile.fileName)
        symlinkSync(target, file)
        const others: Array<unknown> = []
        yield* Effect.logWarning("first").pipe(
          Effect.provide(Layer.provide(LogFile.layer(file), collecting(others))),
          Effect.provideService(References.MinimumLogLevel, "Warn")
        )
        assert.strictEqual(readFileSync(target, "utf8"), "kept\n")
        assert.strictEqual(statSync(target).mode & 0o777, 0o644)
        const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
        assert.strictEqual(warnings.length, 1, String(others))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000
  )

  it.effect("ends a last line a write cut short before it appends, so that each line after it reads as JSON", () =>
    Effect.gen(function*() {
      const file = join(yield* openedStateDirectory, LogFile.fileName)
      // As a full disk leaves a line.
      writeFileSync(file, "{\"message\":[\"cut sh")
      yield* logging(file, Effect.logWarning("whole"))
      const lines = readFileSync(file, "utf8").split("\n")
      assert.deepStrictEqual(lines[0], "{\"message\":[\"cut sh")
      assert.deepStrictEqual(JSON.parse(lines[1] ?? "").message, "whole")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "writes nothing more once a write fails, as a rotation the folder refuses, and warns once",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const file = join(yield* openedStateDirectory, LogFile.fileName)
        // A folder with a file in it where the rotated copy goes, which no move of a file replaces.
        yield* fileSystem.makeDirectory(LogFile.rotatedPath(file))
        writeFileSync(join(LogFile.rotatedPath(file), "kept"), "")
        const others: Array<unknown> = []
        const ended = yield* Effect.gen(function*() {
          yield* Effect.logWarning("a".repeat(300))
          // Each past one flush: the first written, the second's rotation refused, the third not tried.
          yield* Effect.sleep("1500 millis")
          yield* Effect.logWarning("b".repeat(300))
          yield* Effect.sleep("1500 millis")
          yield* Effect.logWarning("c".repeat(300))
          return "went on"
        }).pipe(
          Effect.provide(Layer.provide(LogFile.layer(file, 500), collecting(others))),
          Effect.provideService(References.MinimumLogLevel, "Warn")
        )
        assert.strictEqual(ended, "went on")
        const warnings = others.filter((message) => String(message).includes("The log file cannot be written"))
        assert.strictEqual(warnings.length, 1, String(others))
        assert.deepStrictEqual(first(linesOf(file)), ["a"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000
  )
})
