// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Duration, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { CommandError, output } from "./Command.ts"

/** A name query sent to port 53, as `pktmon` decodes it: where it was sent from, its ID, its type and its name. */
export interface Query {
  readonly source: string
  readonly sourcePort: number
  readonly id: number
  /** As tcpdump writes it: `A`, `AAAA`, or `Type65` for HTTPS. */
  readonly type: string
  /** Lowercase, without the root's dot. */
  readonly name: string
}

/**
 * The query one line of `pktmon`'s real-time output decodes, in tcpdump's
 * form, `<address>.<port> > <address>.53: <id>[flags] [[...]] <type>? <name>.`,
 * after the Ethernet header's part where it prints one; nothing for any other
 * line, an answer coming back from port 53 among them.
 */
export const queryIn = (line: string): Query | undefined => {
  const parts = /(\S+)\.(\d+) > \S+\.53: (\d+)\S*(?: \[[^\]]*\])* (\S+)\? (\S+)/.exec(line)
  if (parts === null) return undefined
  const [, source = "", sourcePort, id, type = "", name = ""] = parts
  return { source, sourcePort: Number(sourcePort), id: Number(id), type, name: name.replace(/\.$/, "").toLowerCase() }
}

/**
 * Reads `lines`, as `pktmon start --capture -m real-time` prints them, until
 * the scope closes, once its first line has come within 10 s. `queries`
 * gives each query read so far once, though `pktmon` prints a packet at
 * each component it passes, and fails once the lines have ended: a reader
 * that has stopped would read a quiet machine where it reads nothing.
 */
export const readPacketMonitor = Effect.fn("PacketMonitor.readPacketMonitor")(function*<E>(
  lines: Stream.Stream<string, E>
) {
  const queries = new Map<string, Query>()
  let ended = false
  // Said when the lines end, since `pktmon` says there why it stopped, as
  // "Packet Monitor is already started." when another capture runs.
  let lastLine = ""
  const printing = yield* Deferred.make<void>()
  yield* lines.pipe(
    Stream.runForEach((line) =>
      Deferred.succeed(printing, undefined).pipe(
        Effect.andThen(Effect.sync(() => {
          if (line.trim() !== "") lastLine = line.trim()
          const query = queryIn(line)
          if (query === undefined) return
          const key = `${query.source}.${query.sourcePort} ${query.id} ${query.type} ${query.name}`
          if (!queries.has(key)) queries.set(key, query)
        }))
      )
    ),
    Effect.ensuring(Effect.sync(() => {
      ended = true
    })),
    Effect.forkScoped
  )
  const started = yield* Deferred.await(printing).pipe(Effect.timeoutOption(Duration.seconds(10)))
  if (started._tag === "None") return yield* new CommandError({ message: "pktmon printed nothing" })
  return {
    queries: Effect.suspend(() =>
      ended
        ? Effect.fail(
          new CommandError({ message: `pktmon ended while the machine was watched, its last line: ${lastLine}` })
        )
        : Effect.succeed<ReadonlyArray<Query>>([...queries.values()])
    )
  }
})

/**
 * Reads every packet to or from port 53 on this machine as `pktmon` sees it,
 * Windows's own packet monitor, from now until the scope closes, as
 * `readPacketMonitor` reads it. `pktmon` keeps one capture and one list of
 * filters for the whole machine, so this replaces any filters with its own,
 * and stops the capture and removes them as the scope closes.
 */
export const streamPacketMonitor = Effect.fn("PacketMonitor.streamPacketMonitor")(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  yield* output("pktmon", ["filter", "remove"])
  yield* output("pktmon", ["filter", "add", "lookups", "-p", "53"])
  const handle = yield* spawner.spawn(
    ChildProcess.make("pktmon", ["start", "--capture", "--pkt-size", "0", "-m", "real-time"], {
      stdin: "ignore",
      stderr: "ignore"
    })
  )
  yield* Effect.addFinalizer(() =>
    Effect.ignore(output("pktmon", ["stop"]).pipe(Effect.andThen(output("pktmon", ["filter", "remove"]))))
  )
  return yield* readPacketMonitor(handle.stdout.pipe(Stream.decodeText(), Stream.splitLines))
})
