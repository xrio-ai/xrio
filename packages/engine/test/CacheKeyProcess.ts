// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { FetchRequest } from "@xrio/contract"
import { Console, Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { fileURLToPath } from "node:url"
import * as Cache from "../src/Cache.ts"
import * as Engine from "../src/Engine.ts"

/** What the process prints: the cache's key, and how its locale orders two of the names in the key. */
const Printed = Schema.fromJsonString(Schema.Struct({ key: Schema.String, order: Schema.Int }))

// Estonian orders Z before T, and English after it.
const names = ["LC_TIME", "LC_ZED"] as const

/**
 * Prints the key of one request for an Engine whose browser has both
 * `names` in its environment, and the sign of comparing them in this
 * process's locale, which the locale's variables set as Node starts.
 */
const main = Effect.gen(function*() {
  const partition = Engine.cachePartition({
    browser: {
      executablePath: "/opt/xrio/chrome",
      headless: true,
      screen: { width: 1920, height: 1080 },
      environment: { [names[1]]: "1", [names[0]]: "et_EE.UTF-8" }
    },
    locationDatabase: "/var/xrio/location.mmdb",
    stateDirectory: "/var/xrio/state",
    allow: []
  })
  const request = yield* Schema.decodeEffect(FetchRequest)({ url: "https://example.com/" })
  const order = Math.sign(names[0].localeCompare(names[1]))
  yield* Console.log(yield* Schema.encodeEffect(Printed)({ key: Cache.keyOf(request, partition), order }))
})

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/**
 * Runs that process with `LC_ALL` set to `locale`, and gives what it printed,
 * with its exit code and stderr, so that a process that failed says why.
 */
export const run = Effect.fn("CacheKeyProcess.run")(function*(locale: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [fileURLToPath(import.meta.url)], { env: { LC_ALL: locale } })
  )
  const [stdout, stderr, exitCode] = yield* Effect.all([text(handle.stdout), text(handle.stderr), handle.exitCode], {
    concurrency: 3
  })
  return { printed: Schema.decodeOption(Printed)(stdout.trim()), exitCode, stderr }
}, Effect.scoped)

if (import.meta.main) NodeRuntime.runMain(main)
