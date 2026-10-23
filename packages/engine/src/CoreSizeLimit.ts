// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Layer, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** A core size limit, soft and hard, each a number of bytes or `unlimited`, as Linux writes them. */
export interface Limit {
  readonly soft: string
  readonly hard: string
}

/** The core size limit in the text of a `/proc/<pid>/limits` file, if it has one. */
export const limitIn = (limits: string): Limit | undefined => {
  const found = /^Max core file size\s+(\S+)\s+(\S+)/m.exec(limits)
  return found === null ? undefined : { soft: found[1] ?? "", hard: found[2] ?? "" }
}

const hardZeroReason =
  "it started with a hard limit of 0, which only a privileged process may raise: start it with 1 byte, or lower the soft limit alone"

/**
 * The environment `prlimit` starts with: of the Engine's, only `PATH`, by
 * which it is found. `prlimit` needs no other variable, and the Engine's
 * environment holds credentials, the proxy's among them, which a record of
 * `prlimit`'s crash would keep: on Linux, a crash collector such as
 * systemd-coredump records the crashing process's environment, where its
 * user can read it.
 */
const prlimitEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> => {
  const path = environment["PATH"]
  return path === undefined ? {} : { PATH: path }
}

/**
 * Lowers the core size limit of this process, the Engine's, to 1 byte, soft
 * and hard, on Linux, and does nothing elsewhere.
 *
 * A process that crashes, as Node does when V8 runs out of heap and calls
 * `abort()`, ends by its signal's default action, and the system then saves
 * its whole memory where its core pattern says: a file, in its working
 * directory or at the path the pattern names, or a crash collector's store,
 * outside every directory Xrio removes. The Engine's memory holds the pages,
 * Screenshots and cookies it handles, and its own settings, the proxy's
 * credentials among them.
 *
 * 1 byte, not 0: the kernel writes no core file when the limit is under a
 * page, and starts no collector a core pattern pipes to when it is exactly 1.
 * With 0 it would still start one and leave the choice to it: Ubuntu 22.04's
 * systemd-coredump, as packaged, is not told the limit and keeps the core,
 * and one that is told it keeps the process's environment and open files.
 * Hard as well as soft, so that every process the Engine starts inherits it
 * and none can raise it: Xvfb and Google Chrome among them, which do not
 * lower it themselves as Xrio Browser does.
 *
 * Node has no call to set its own limits, so util-linux's `prlimit` sets them
 * on this process, unless a launch already gave it 1 byte, as `docker run
 * --ulimit core=1` and systemd's `LimitCORE=1` do. When it cannot, the Engine
 * keeps the limit it inherits and warns: when `prlimit` is not installed, or
 * when the hard limit is 0, which only a privileged process may raise. So
 * whoever turns core files off for the Engine gives it 1 byte, never 0.
 *
 * `prlimit` is found by the Engine's `PATH`, and starts with that variable
 * alone (`prlimitEnvironment`); with no `PATH`, it is looked for only in the
 * C library's default directories, `/usr/bin` and `/bin` with glibc, and
 * starts with none.
 */
export const lower = Effect.fn("CoreSizeLimit.lower")(function*(platform: NodeJS.Platform = process.platform) {
  if (platform !== "linux") return
  const fileSystem = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const inherited = yield* fileSystem.readFileString("/proc/self/limits").pipe(
    Effect.map(limitIn),
    Effect.orElseSucceed(() => undefined)
  )
  if (inherited?.soft === "1" && inherited.hard === "1") return
  const failure = yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make("prlimit", ["--pid", String(process.pid), "--core=1:1"], {
        env: prlimitEnvironment(process.env),
        extendEnv: false,
        stdin: "ignore",
        stdout: "ignore"
      })
    )
    const [stderr, exitCode] = yield* Effect.all(
      [handle.stderr.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
      { concurrency: 2 }
    )
    return exitCode === 0 ? undefined : stderr.trim() || `prlimit exited with ${exitCode}`
  })).pipe(
    Effect.catch((error) =>
      Effect.succeed(error.reason._tag === "NotFound" ? "prlimit, from util-linux, is not installed" : error.message)
    )
  )
  if (failure === undefined) return
  yield* Effect.logWarning("The Engine keeps the core size limit it inherits, so a crash can leave its memory on disk")
    .pipe(Effect.annotateLogs({ reason: inherited?.hard === "0" ? hardZeroReason : failure }))
})

/** Lowers the Engine's core size limit as it is built: see `lower`. */
export const layer = Layer.effectDiscard(lower())
