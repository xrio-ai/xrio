// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { win32 } from "node:path"
import { output } from "./Command.ts"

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
 * The query one line of `pktmon etl2txt`'s text decodes, in tcpdump's form,
 * `<address>.<port> > <address>.53: <id>[flags] [[...]] <type>? <name>.`,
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
 * The queries in `text`, as `pktmon etl2txt` writes a capture, each once in
 * the order first sent, though `pktmon` records a packet at each component
 * it passes.
 */
export const queriesIn = (text: string): ReadonlyArray<Query> => {
  const queries = new Map<string, Query>()
  for (const line of text.split(/\r?\n/)) {
    const query = queryIn(line)
    if (query === undefined) continue
    const key = `${query.source}.${query.sourcePort} ${query.id} ${query.type} ${query.name}`
    if (!queries.has(key)) queries.set(key, query)
  }
  return [...queries.values()]
}

/**
 * Captures every packet to or from port 53 on this machine with `pktmon`,
 * Windows's own packet monitor, from now until the scope closes. `queries`
 * reads the capture's file so far, as `queriesIn` does, without stopping it,
 * so that no reading leaves a moment uncaptured.
 *
 * `pktmon` keeps one capture and one list of filters for the whole machine,
 * so this replaces any filters with its own, and stops the capture and
 * removes them as the scope closes; a capture left running fails its start.
 * Run on one's own Windows machine, it removes the filters saved there for
 * any other capture, as it starts.
 * Its file is read rather than its real-time output, which on a check's
 * runner, after other tests' browsers, gave no packet its counters showed it
 * had captured. Its event session writes its file each second, by a flush
 * timer: without one, nothing reaches the file until the capture stops.
 */
export const capturePacketMonitor = Effect.fn("PacketMonitor.capturePacketMonitor")(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-lookups-" })
  const capture = win32.join(directory, "lookups.etl")
  yield* output("pktmon", ["filter", "remove"])
  yield* output("pktmon", ["filter", "add", "lookups", "-p", "53"])
  yield* output("pktmon", ["start", "--capture", "--pkt-size", "0", "--file-name", capture])
  yield* Effect.addFinalizer(() =>
    Effect.ignore(output("pktmon", ["stop"]).pipe(Effect.andThen(output("pktmon", ["filter", "remove"]))))
  )
  yield* output("logman", ["update", "trace", "PktMon", "-ft", "1", "-ets"])
  let readings = 0
  return {
    queries: Effect.gen(function*() {
      // A file of its own for each reading, so that readings at once do not meet.
      const text = win32.join(directory, `lookups-${++readings}.txt`)
      yield* output("pktmon", ["etl2txt", capture, "-o", text])
      // `etl2txt` writes UTF-16.
      return queriesIn(new TextDecoder("utf-16le").decode(yield* fileSystem.readFile(text)))
    })
  }
})
