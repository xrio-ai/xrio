// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Console, Effect, Exit, Option, Stdio, Terminal } from "effect"
import { running } from "../src/Cli.ts"
import { Exit as XrioExit, exitCodes } from "../src/ExitCode.ts"
import { quietTerminal } from "./Xrio.ts"

const named = "https://reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821#FRAGMENTSECRET6630"
const secrets = ["PASSWORDSECRET2207", "QUERYSECRET4821", "FRAGMENTSECRET6630", "reader"]

/**
 * Runs `program` as `xrio` runs a command line, `args`, keeping what it
 * writes to standard error, and as `outputs` what it writes to standard
 * output.
 */
const ran = <A, R>(args: ReadonlyArray<string>, program: Effect.Effect<A, never, R>) =>
  Effect.gen(function*() {
    const errors: Array<string> = []
    const outputs: Array<string> = []
    const console = yield* Console.Console
    const keeping = new Proxy(console, {
      get: (target, key, receiver) =>
        key === "error"
          ? (...parts: ReadonlyArray<unknown>) => void errors.push(parts.map(String).join(" "))
          : key === "log"
          ? (...parts: ReadonlyArray<unknown>) => void outputs.push(parts.map(String).join(" "))
          : Reflect.get(target, key, receiver)
    })
    const exit = yield* Effect.exit(running(args, program)).pipe(
      Effect.provideService(Console.Console, keeping),
      // For the check of the Node release, which writes nothing on a release in the range, as the tests run on.
      Effect.provide(Stdio.layerTest({}))
    )
    return { errors, outputs, exit }
  })

describe("running", () => {
  it.effect("writes a log line that names a URL as JSON, without its query, fragment or user info", () =>
    Effect.gen(function*() {
      const { errors } = yield* ran(
        ["fetch"],
        Effect.logWarning(`Opened ${named}`).pipe(Effect.annotateLogs({ page: named }))
      )
      const line = errors.find((written) => written.includes("Opened")) ?? ""
      // A line of JSON still, with its timestamp and fiber id, which the cut must not reach.
      const read = JSON.parse(line)
      assert.include(read.message, "Opened https://shop.example/p")
      assert.match(read.fiberId, /^#\d+$/)
      for (const secret of secrets) assert.notInclude(line, secret)
    }))

  it.effect("keeps a log line JSON when an argument the cut changes is quoted in it as JSON quotes it", () =>
    Effect.gen(function*() {
      // A URL whose query closes a JSON string and opens a field: cut in the line as a text, it would break the JSON.
      const value = "https://shop.example/?q=1\",\"level\":\"WARN\""
      const { errors } = yield* ran(
        ["fetch", "https://example.com/", "--wait-for-text", value],
        Effect.logWarning(`Waiting for ${value}`)
      )
      const line = errors.find((written) => written.includes("Waiting")) ?? ""
      const read = JSON.parse(line)
      assert.strictEqual(read.level, "WARN")
      assert.match(read.fiberId, /^#\d+$/)
      assert.notInclude(read.message, "level")
    }))

  it.effect("cuts an argument given in a raw form from a warning's log line and a defect's, before the rest is cleaned", () =>
    Effect.gen(function*() {
      const raw = "https:\t//reader:PASSWORDSECRET2207@shop.example/p?token=QUERYSECRET4821"
      const args = ["fetch", "https://example.com/", "--wait-ms", raw]
      const warned = yield* ran(args, Effect.logWarning(`Waiting ${raw}`))
      const died = yield* ran(args, Effect.die(new Error(`Lost ${raw}`)))
      for (const { errors } of [warned, died]) {
        assert.isNotEmpty(errors)
        for (const line of errors) {
          JSON.parse(line)
          for (const secret of secrets) assert.notInclude(line, secret)
        }
      }
    }))

  it.effect("writes what the console is given to standard error cleaned, as it formats it, an error or a format string", () =>
    Effect.gen(function*() {
      const { errors } = yield* ran(
        ["fetch"],
        Effect.all([
          Console.error(`Opened ${named}`),
          Console.log(`Opened ${named}`),
          Console.error(new Error(`Lost ${named}`)),
          Console.error("%s?%s#%s", "https://shop.example/p", "token=QUERYSECRET4821", "FRAGMENTSECRET6630")
        ])
      )
      assert.lengthOf(errors, 4)
      for (const line of errors) {
        assert.include(line, "https://shop.example/p")
        for (const secret of secrets) assert.notInclude(line, secret)
      }
    }))

  it.effect("writes a log line that names a resolved path holding a URL without its user info", () =>
    Effect.gen(function*() {
      // The system resolves `https://reader:…@shop.example/p` in a path as `https:/reader:…@shop.example/p`, and
      // `sftp://` as `sftp:/`, as a state directory's warnings name it.
      for (
        const directory of [
          "/tmp/https:/reader:PASSWORDSECRET2207@shop.example/p",
          "/tmp/sftp:/reader:PASSWORDSECRET2207@shop.example/p"
        ]
      ) {
        const { errors } = yield* ran(
          ["fetch"],
          Effect.logWarning("The cache could not remove some of the files it no longer keeps").pipe(
            Effect.annotateLogs({ directory: `${directory}/cache` })
          )
        )
        assert.lengthOf(errors, 1)
        const line = errors[0] ?? ""
        JSON.parse(line)
        assert.include(line, "shop.example/p/cache", directory)
        for (const secret of ["reader", "PASSWORDSECRET2207"]) assert.notInclude(line, secret, directory)
      }
    }))

  it.effect("writes a JSON line with a key given twice to standard error without the secrets of the one JSON drops", () =>
    Effect.gen(function*() {
      // JSON reads the last `message` alone, so its strings hold nothing to cut, while the line still does.
      const line = `{"message":"${named}","message":"ready"}`
      const { errors } = yield* ran(["fetch"], Console.error(line))
      assert.lengthOf(errors, 1)
      for (const secret of secrets) assert.notInclude(errors[0] ?? "", secret)
    }))

  it.effect("writes to standard error, cleaned, once the terminal is read, whatever the command line asked", () =>
    Effect.gen(function*() {
      // As the wizard's command block quotes an answer typed at its prompt, which no argument holds: once the
      // terminal is read, `log` goes to standard error, cleaned, though `--completions` asked for output.
      const read = Effect.gen(function*() {
        const terminal = yield* Terminal.Terminal
        yield* Effect.scoped(terminal.readInput)
        yield* Console.log(`Command ready\n  $ xrio config show --echo-endpoint '${named}'`)
      })
      const { errors, outputs } = yield* ran(["config", "show", "--completions=bash"], read).pipe(
        Effect.provideService(Terminal.Terminal, quietTerminal)
      )
      assert.isEmpty(outputs)
      const written = errors.join("\n")
      assert.include(written, "https://shop.example/p")
      for (const secret of secrets) assert.notInclude(written, secret)
    }))

  it.effect("logs a failure of no command's own cleaned, and ends as an internal failure", () =>
    Effect.gen(function*() {
      const { errors, exit } = yield* ran(["fetch"], Effect.die(new Error(`Lost ${named}`)))
      assert.isTrue(Exit.isFailure(exit))
      const error = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
      assert.deepStrictEqual(error, new XrioExit({ code: exitCodes.internal }))
      const line = errors.find((written) => written.includes("xrio failed")) ?? ""
      assert.isNotEmpty(line)
      for (const secret of secrets) assert.notInclude(line, secret)
    }))
})
