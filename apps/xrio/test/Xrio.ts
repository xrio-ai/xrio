// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import type { WindowsEntryCalls } from "@xrio-ai/engine"
import { newStateDirectory } from "@xrio-ai/engine/test/Paths"
import { trusting } from "@xrio-ai/engine/test/ReleaseSigning"
import {
  type Cause,
  Clock,
  ConfigProvider,
  Console,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Queue,
  Runtime,
  Sink,
  Stdio,
  Stream,
  Terminal
} from "effect"
import { FetchHttpClient } from "effect/http"
import { format } from "node:util"
import { XrioClient } from "xrio-sdk/effect"
import { runWith, StdoutIsTerminal } from "../src/Cli.ts"
import { Place, type Whereabouts } from "../src/ConfigFile.ts"
import { EngineConnection, EngineNotReached } from "../src/EngineConnection.ts"
import { type Tools, UpdateTools } from "../src/Installation.ts"
import { FfiHost, NodeVersion } from "../src/NodeRelease.ts"
import { Registry } from "../src/NpmRegistry.ts"
import { PinFile } from "../src/PinnedBuild.ts"
import { onEntryCalls, onFileSystem } from "./FileSystemChange.ts"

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
   * Every `XRIO_*` variable of this process's is left out unless given here,
   * so that a developer's own settings, such as a proxy or a collector, do not
   * change what tests do or send, but `XRIO_BROWSER_PATH` and
   * `XRIO_LOCATION_DATABASE`, which name what is installed; and
   * `XRIO_STATE_DIRECTORY` is a new directory of the run's own, removed after
   * it, so that no test reads or writes a developer's state, such as its
   * Playbooks, cached pages or jobs. `XRIO_CONFIG` names an empty config file
   * of the run's own, so that no test reads a developer's `xrio.yaml`, and
   * `XRIO_BROWSER_DIRECTORY` an empty folder of the run's own, so that no
   * test runs a build a developer installed with `xrio browser update`.
   * `XRIO_RELEASE_CHECK` is `false`, and `XRIO_RELEASE_LIST` an address on
   * this machine's loopback, on port 1, which no test listens on, so that no
   * test reads the public release list, and a command that reads a list no
   * test named fails there; a test of their defaults gives them as
   * `undefined`.
   */
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * Where `xrio` runs, as it looks for `xrio.yaml`: the folder, the system and
   * the home folder; this process's own if left out.
   */
  readonly place?: Whereabouts
  /**
   * The file `xrio browser install` reads the release's pin from; a file of
   * the run's own that does not exist if left out, so that no test reads a
   * pin a developer's package build wrote.
   */
  readonly pinFile?: string
  /**
   * The npm registry `xrio update` reads; an address on this machine's
   * loopback, on port 1, which no test listens on, if left out, so that no
   * test reads the real registry.
   */
  readonly registry?: string
  /**
   * The package, Node and npm `xrio update` runs with; if left out, a
   * package root and an npm that do not exist, so that no test runs a real
   * npm, which would reach the real registry.
   */
  readonly updateTools?: Tools
  /** The Node version `xrio` checks as it starts, such as `24.22.0`; the running Node's if left out. */
  readonly nodeVersion?: string
  /** Whether `xrio` takes itself to run on Windows, and how it loads `node:ffi` there; the running Node's if left out. */
  readonly ffiHost?: { readonly windows: boolean; readonly load: () => object | undefined }
  /** The terminal the wizard's prompts read and draw on; the process's own if left out. */
  readonly terminal?: Terminal.Terminal
  /** Whether standard output is a terminal, where the prompts draw; true if left out, as for a person. */
  readonly stdoutIsTerminal?: boolean
  /**
   * Whether `xrio` loads every subcommand, as for a command line that asks
   * for help, rather than only those the command line needs
   * (`Cli.subcommandsFor`); false if left out, as `xrio` runs.
   */
  readonly allSubcommands?: boolean
  /**
   * The clock the run reads, a test clock for a case that moves time itself;
   * the live clock if left out.
   */
  readonly clock?: Clock.Clock
  /** Whether writing to standard output fails, as on a full disk. */
  readonly failingStdout?: boolean
  /** Whether writing to standard error fails, as when it is closed. */
  readonly failingStderr?: boolean
  /** A text whose writes to standard error fail, as on a stream that refuses them, while other writes are kept. */
  readonly failingStderrWith?: string
  /** A text whose writes to standard output fail, as on a stream closed after what came before, while others are kept. */
  readonly failingStdoutWith?: string
  /** What standard input holds; nothing if left out. */
  readonly stdin?: string
  /**
   * The Engine `xrio fetch` sends its requests to, by its URL and the key
   * the client sends; without it, `xrio fetch` runs the Engine in its own
   * process.
   */
  readonly engine?: { readonly url: string; readonly key: string; readonly agentMaxAgeMs?: number }
  /** A connection of the test's own, given to the commands that reach an Engine, over `engine`. */
  readonly connection?: EngineConnection["Service"]
  /**
   * Calls of Effect's file system to make otherwise, over Node's, as a test
   * makes a file system that is slow to answer: `xrio` runs on the result.
   */
  readonly fileSystem?: (live: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>
  /**
   * Windows' calls about an entry to make otherwise, over the ones given,
   * as `fileSystem` does for Effect's file system: on Windows, the key file,
   * the Engine's record and the state directory are read through these.
   */
  readonly entryCalls?: (live: WindowsEntryCalls.Calls) => Partial<WindowsEntryCalls.Calls>
  /**
   * Once it resolves, the run is interrupted, as SIGINT or SIGTERM would
   * interrupt it, and ends as it then ends, with what it wrote kept.
   */
  readonly interruptedAt?: Promise<void>
  /**
   * Once the run writes text holding this to standard error, it is
   * interrupted there, as `interruptedAt` says.
   */
  readonly interruptedAtStderr?: string
}

/** A terminal no one types at: its input ends at once, so the wizard stops at its first prompt. */
export const quietTerminal = Terminal.make({
  columns: Effect.succeed(80),
  rows: Effect.succeed(24),
  size: Effect.die("no size is read"),
  readInput: Effect.tap(Queue.unbounded<Terminal.UserInput, Cause.Done>(), (queue) => Queue.end(queue)),
  readLine: Effect.die("no line is read"),
  display: () => Effect.void
})

/** A key pressed at a terminal: `name`, with `input` its character, if any. */
export const pressed = (name: string, input?: string): Terminal.UserInput => ({
  input: Option.fromNullishOr(input),
  key: { name, ctrl: false, meta: false, shift: false }
})

/** The keys a person presses to type `text`, one character at a time, and then the end of the line. */
export const typed = (text: string): ReadonlyArray<Terminal.UserInput> => [
  ...Array.from(text, (character) => pressed(character, character)),
  pressed("enter")
]

/**
 * A terminal that answers each of the wizard's prompts as it is first drawn
 * with the keys `keysFor` gives for what it shows, and ends its input, as a
 * person who quits, where it gives none.
 */
export const scriptedTerminal = (keysFor: (shown: string) => ReadonlyArray<Terminal.UserInput> | undefined) =>
  Effect.sync(() => {
    let current: Queue.Queue<Terminal.UserInput, Cause.Done> | undefined
    let drawn = true
    return Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die("the wizard reads no size"),
      readInput: Effect.tap(Queue.unbounded<Terminal.UserInput, Cause.Done>(), (queue) =>
        Effect.sync(() => {
          current = queue
          drawn = false
        })),
      readLine: Effect.die("the wizard reads no line"),
      display: (shown) =>
        Effect.suspend(() => {
          if (drawn || current === undefined) return Effect.void
          drawn = true
          const keys = keysFor(shown)
          return keys === undefined ? Queue.end(current) : Queue.offerAll(current, keys)
        }).pipe(Effect.asVoid)
    })
  })

/** A connection to the Engine at `url`, whose client sends `key`, as a test gives `xrio` one. */
const connectionTo = (
  { agentMaxAgeMs, key, url }: { readonly url: string; readonly key: string; readonly agentMaxAgeMs?: number }
) =>
  EngineConnection.of({
    connect: () =>
      XrioClient.make({ url, key }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.mapError((error) => new EngineNotReached({ reason: error.message })),
        Effect.map((client) => ({ client, agentMaxAgeMs }))
      )
  })

/** A standard stream that cannot be written to, as on a full disk. */
const failing = (method: "stdout" | "stderr") => () =>
  Sink.fail(PlatformError.systemError({ _tag: "WriteZero", module: "Stdio", method }))

/**
 * Runs `xrio` in this process with `args`, the command line without the
 * program's name, collecting what it writes to standard output and standard
 * error, through the Stdio service or the console, as effect/cli writes help.
 * The code is computed as the runtime of `main.ts` computes it. It runs on
 * the live clock, as the program does, whatever clock the test has, unless
 * given `clock`: on a test clock, which moves only when the test moves it,
 * none of the Engine's time limits would end a wait unless the test moved it
 * to that limit.
 */
export const xrio = (args: ReadonlyArray<string>, options: XrioOptions = {}) =>
  Effect.scoped(Effect.gen(function*() {
    const written = { stdout: "", stderr: "" }
    // The run, once forked to be interrupted: interrupted at once, in the write itself, when standard error is given
    // the text a test waits for, so that the interruption is there as the run's next step begins.
    const forked: { running?: Fiber.Fiber<unknown, unknown> } = {}
    const { interruptedAt, interruptedAtStderr } = options
    const append = (to: "stdout" | "stderr", text: string) => {
      written[to] += text
      if (to === "stderr" && interruptedAtStderr !== undefined && written.stderr.includes(interruptedAtStderr)) {
        forked.running?.interruptUnsafe()
      }
    }
    const collect = (to: "stdout" | "stderr") => () =>
      Sink.forEach((chunk: string | Uint8Array) => {
        const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
        const failingWith = to === "stderr" ? options.failingStderrWith : options.failingStdoutWith
        const refused = failingWith !== undefined && text.includes(failingWith)
        return refused
          ? Effect.fail(PlatformError.systemError({ _tag: "WriteZero", module: "Stdio", method: to }))
          : Effect.sync(() => append(to, text))
      })
    const stdio = Stdio.layerTest({
      stdout: options.failingStdout === true ? failing("stdout") : collect("stdout"),
      stderr: options.failingStderr === true ? failing("stderr") : collect("stderr"),
      ...(options.stdin === undefined ? {} : { stdin: Stream.succeed(new TextEncoder().encode(options.stdin)) })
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
    const { stateDirectory, configFile, browserDirectory, noPin, noPackage } = yield* Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const file = `${folder}/xrio.yaml`
      yield* fileSystem.writeFileString(file, "")
      return {
        stateDirectory: yield* newStateDirectory,
        configFile: file,
        noPin: `${folder}/pinned-build.json`,
        noPackage: `${folder}/no-package`,
        // Missing, so that no run starts a build a developer installed, and on Windows none is refused as a folder
        // that was there and is not private.
        browserDirectory: `${folder}/browsers`
      }
    }).pipe(Effect.provide(NodeServices.layer))
    const installed = new Set(["XRIO_BROWSER_PATH", "XRIO_LOCATION_DATABASE"])
    const variables: Readonly<Record<string, string | undefined>> = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("XRIO_") || installed.has(name))
      ),
      XRIO_STATE_DIRECTORY: stateDirectory,
      XRIO_CONFIG: configFile,
      XRIO_BROWSER_DIRECTORY: browserDirectory,
      XRIO_RELEASE_CHECK: "false",
      XRIO_RELEASE_LIST: "http://127.0.0.1:1/release-list.json",
      ...options.env
    }
    const env = Object.fromEntries(
      Object.entries(variables).filter((entry): entry is [string, string] => entry[1] !== undefined)
    )
    const exit = yield* Effect.exit(
      runWith(args, { allSubcommands: options.allSubcommands === true }).pipe(
        (effect) =>
          interruptedAt === undefined && interruptedAtStderr === undefined ? effect : Effect.gen(function*() {
            const running = yield* Effect.forkChild(effect)
            forked.running = running
            if (interruptedAt !== undefined) {
              yield* Effect.promise(() => interruptedAt)
              yield* Fiber.interrupt(running)
            }
            return yield* Fiber.join(running)
          }),
        // The file system's change applies within the layer that gives Node's, which it is made from.
        (effect) => (options.fileSystem === undefined ? effect : onFileSystem(options.fileSystem, effect)),
        (effect) => (options.entryCalls === undefined ? effect : onEntryCalls(options.entryCalls, effect)),
        options.terminal === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, options.terminal),
        Effect.provideService(StdoutIsTerminal, options.stdoutIsTerminal ?? true),
        Effect.provideService(PinFile, options.pinFile ?? noPin),
        Effect.provideService(Registry, options.registry ?? "http://127.0.0.1:1/"),
        Effect.provideService(
          UpdateTools,
          options.updateTools ?? { packageRoot: noPackage, node: process.execPath, npm: `${noPackage}/npm-cli.js` }
        ),
        options.nodeVersion === undefined
          ? (effect) => effect
          : Effect.provideService(NodeVersion, options.nodeVersion),
        options.ffiHost === undefined ? (effect) => effect : Effect.provideService(FfiHost, options.ffiHost),
        Effect.provide(Layer.merge(NodeServices.layer, stdio)),
        Effect.provideService(Console.Console, console),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
        options.place === undefined ? (effect) => effect : Effect.provideService(Place, options.place),
        options.connection !== undefined
          ? Effect.provideService(EngineConnection, options.connection)
          : options.engine === undefined
          ? (effect) => effect
          : Effect.provideService(EngineConnection, connectionTo(options.engine)),
        Effect.provideService(Clock.Clock, options.clock ?? Clock.Clock.defaultValue()),
        // Release lists signed by the tests' own key, as this release's keys sign the lists it reads.
        trusting()
      )
    )
    let code = -1
    Runtime.defaultTeardown(exit, (exitCode) => {
      code = exitCode
    })
    const ran: Ran = { ...written, code }
    return ran
  }))

/**
 * Where the location database is by default for a user whose home folder is
 * `home`, with no XDG variable set: in `~/Library/Caches/xrio` on macOS, and
 * in `~/.cache/xrio` on Linux.
 */
export const defaultDatabaseIn = (home: string) =>
  process.platform === "darwin"
    ? `${home}/Library/Caches/xrio/dbip-city-lite.mmdb`
    : `${home}/.cache/xrio/dbip-city-lite.mmdb`
