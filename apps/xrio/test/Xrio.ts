// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Clock, ConfigProvider, Console, Effect, FileSystem, Layer, PlatformError, Runtime, Sink, Stdio } from "effect"
import { format } from "node:util"
import { runWith } from "../src/Cli.ts"

/** What `xrio` wrote, and the code it would have exited with. */
interface Ran {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
}

/** How to run `xrio`. */
interface XrioOptions {
  /**
   * Variables over this process's environment, `undefined` to leave one out.
   * `XRIO_PROXY` is always left out unless given here, so that a developer's
   * own proxy does not change what tests do, `XRIO_MAX_AGE` and
   * `XRIO_CONTENT_WORKERS` likewise,
   * `XRIO_OTLP_ENDPOINT` so that no test sends to a developer's collector, and
   * `XRIO_STATE_DIRECTORY` is a new directory of the run's own, removed after
   * it, so that no test reads or writes a developer's state, such as its
   * Playbooks, cached pages or jobs.
   */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Whether writing to standard output fails, as on a full disk. */
  readonly failingStdout?: boolean
  /** Whether writing to standard error fails, as when it is closed. */
  readonly failingStderr?: boolean
}

/** A standard stream that cannot be written to, as on a full disk. */
const failing = (method: "stdout" | "stderr") => () =>
  Sink.fail(PlatformError.systemError({ _tag: "WriteZero", module: "Stdio", method }))

/**
 * Runs `xrio` in this process with `args`, the command line without the
 * program's name, collecting what it writes to standard output and standard
 * error, through the Stdio service or the console, as effect/cli writes help.
 * The code is computed as the runtime of `main.ts` computes it. It runs on
 * the live clock, as the program does, whatever clock the test has: on a
 * test clock, which moves only when the test moves it, none of the Engine's
 * time limits would ever end a wait.
 */
export const xrio = (args: ReadonlyArray<string>, options: XrioOptions = {}) =>
  Effect.scoped(Effect.gen(function*() {
    const written = { stdout: "", stderr: "" }
    const append = (to: "stdout" | "stderr", text: string) => {
      written[to] += text
    }
    const collect = (to: "stdout" | "stderr") => () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => append(to, typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)))
      )
    const stdio = Stdio.layerTest({
      stdout: options.failingStdout === true ? failing("stdout") : collect("stdout"),
      stderr: options.failingStderr === true ? failing("stderr") : collect("stderr")
    })
    const console = new Proxy(globalThis.console, {
      get: (target, key, receiver) => {
        if (key === "log" || key === "info") {
          return (...items: Array<unknown>) => append("stdout", `${format(...items)}\n`)
        }
        if (key === "error" || key === "warn") {
          return (...items: Array<unknown>) => append("stderr", `${format(...items)}\n`)
        }
        return Reflect.get(target, key, receiver)
      }
    })
    const variables: Readonly<Record<string, string | undefined>> = {
      ...process.env,
      XRIO_PROXY: undefined,
      XRIO_MAX_AGE: undefined,
      XRIO_CONTENT_WORKERS: undefined,
      XRIO_OTLP_ENDPOINT: undefined,
      XRIO_PRICE_PER_GIGABYTE: undefined,
      XRIO_PRICE_PER_BROWSER_HOUR: undefined,
      XRIO_STATE_DIRECTORY: yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
        Effect.provide(NodeServices.layer)
      ),
      ...options.env
    }
    const env = Object.fromEntries(
      Object.entries(variables).filter((entry): entry is [string, string] => entry[1] !== undefined)
    )
    const exit = yield* Effect.exit(
      runWith(args).pipe(
        Effect.provide(Layer.merge(NodeServices.layer, stdio)),
        Effect.provideService(Console.Console, console),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
        Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())
      )
    )
    let code = -1
    Runtime.defaultTeardown(exit, (exitCode) => {
      code = exitCode
    })
    const ran: Ran = { ...written, code }
    return ran
  }))
