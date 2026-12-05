// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Duration, Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { CommandError } from "./Command.ts"

/**
 * A name lookup mDNSResponder starts for a process, or a browse for a
 * service type, as the system makes one for a browser's discovery of cast
 * devices. macOS's log hides the name or the type as `<private>` but writes
 * a hash of it, the same for every process that asks for it, by which a
 * lookup is told from another.
 */
export interface Lookup {
  readonly _tag: "Lookup"
  readonly hash: string
  readonly pid: number
  readonly process: string
}

/** A background download session nsurlsessiond opens for an application, named by its bundle identifier. */
export interface DownloadSession {
  readonly _tag: "DownloadSession"
  readonly bundleIdentifier: string
}

/** The services whose log the phone-home check reads. */
const services = ["mDNSResponder", "nsurlsessiond"]

/** One entry of `log stream --style ndjson`: the fields read here. */
const Entry = Schema.Struct({ processImagePath: Schema.String, eventMessage: Schema.String })

/**
 * What a log entry's message says, from `service`: a lookup's start, or a
 * browse's, by the hash of its name or service type and the process that
 * asked, or a background download session's, by the application it is for;
 * nothing for any other message.
 */
export const entryOf = (service: string, message: string): Lookup | DownloadSession | undefined => {
  if (service === "mDNSResponder") {
    const client = /client pid: (\d+) \((.*?)\)(?:,|$)/.exec(message)
    const hash = /<dn:([^>]+)>/.exec(message)?.[1]
    return message.includes(" START ") && client !== null && hash !== undefined
      ? { _tag: "Lookup", hash, pid: Number(client[1]), process: client[2] ?? "" }
      : undefined
  }
  if (service === "nsurlsessiond") {
    const bundleIdentifier = /\bSession <[^>]*> is for <([^<>]+)>/.exec(message)?.[1]
    return bundleIdentifier === undefined ? undefined : { _tag: "DownloadSession", bundleIdentifier }
  }
  return undefined
}

/** The entry one line of `log stream --style ndjson` holds, or nothing for a line that is not one the check reads. */
export const entryIn = (line: string): Lookup | DownloadSession | undefined => {
  if (!line.startsWith("{")) return undefined
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Entry))(line)
  if (decoded._tag === "None") return undefined
  const service = decoded.value.processImagePath.split("/").at(-1) ?? ""
  return entryOf(service, decoded.value.eventMessage)
}

/**
 * Reads `lines`, as `log stream --style ndjson` prints them, until the scope
 * closes, once its first line has come within 10 s. `entries` gives the
 * entries it has read so far, and fails once the lines have ended, as when
 * `log stream` exits: a reader that has stopped would read a quiet machine
 * where it reads nothing.
 */
export const readSystemLog = Effect.fn("SystemLog.readSystemLog")(function*<E>(lines: Stream.Stream<string, E>) {
  const entries: Array<Lookup | DownloadSession> = []
  let ended = false
  const streaming = yield* Deferred.make<void>()
  yield* lines.pipe(
    // Its first line, before any entry, says what it filters by.
    Stream.runForEach((line) =>
      Deferred.succeed(streaming, undefined).pipe(
        Effect.andThen(Effect.sync(() => {
          const entry = entryIn(line)
          if (entry !== undefined) entries.push(entry)
        }))
      )
    ),
    Effect.ensuring(Effect.sync(() => {
      ended = true
    })),
    Effect.forkScoped
  )
  const started = yield* Deferred.await(streaming).pipe(Effect.timeoutOption(Duration.seconds(10)))
  if (started._tag === "None") return yield* new CommandError({ message: "log stream printed nothing" })
  return {
    entries: Effect.suspend(() =>
      ended
        ? Effect.fail(new CommandError({ message: "log stream ended while the machine was watched" }))
        : Effect.succeed<ReadonlyArray<Lookup | DownloadSession>>([...entries])
    )
  }
})

/**
 * Reads the system log of mDNSResponder and nsurlsessiond as it is written,
 * from now until the scope closes, through `log stream` as root, which
 * reads it without changing what the system logs, as `readSystemLog` reads
 * it.
 */
export const streamSystemLog = Effect.fn("SystemLog.streamSystemLog")(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const predicate = services.map((service) => `process == "${service}"`).join(" OR ")
  const handle = yield* spawner.spawn(
    ChildProcess.make("sudo", ["-n", "log", "stream", "--predicate", predicate, "--style", "ndjson"], {
      stdin: "ignore",
      stderr: "ignore"
    })
  )
  return yield* readSystemLog(handle.stdout.pipe(Stream.decodeText(), Stream.splitLines))
})
