// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { key, standIn } from "./StandIn.ts"
import { makePrivate, onWindows } from "./WindowsFolders.ts"

const child = fileURLToPath(new URL("NodeModules.ts", import.meta.url))

/**
 * A stand-in of an Engine on 127.0.0.1 that answers a health request with the
 * key in the REST API's wire format, closed with the scope, and its URL.
 */
const healthy = standIn((request, _body, response) => {
  const ok = request.headers.authorization === `Bearer ${key}`
  response.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
  response.end(JSON.stringify(
    ok
      ? { data: { status: "ok" }, meta: { requestId: "r1" } }
      : { error: { type: "unauthorized", message: "No key", retryable: false } }
  ))
})

/**
 * This process's environment without the variables that name a proxy: a client given no key refuses to send a
 * key file's key where one could carry it, which a developer's own proxy would make every case do.
 */
const withoutProxies = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(https?|all|no)_proxy$/i.test(name))
)

/** Each of Node's modules imported for a client of each entry, made with `options`, that asks for health. */
const nodeModulesFor = (options: Record<string, string>) =>
  Effect.promise(() =>
    new Promise<ReadonlyArray<{ readonly module: string; readonly by: string }>>((resolve, reject) =>
      execFile(process.execPath, [child, JSON.stringify(options)], { env: withoutProxies }, (error, stdout, stderr) => {
        if (error === null) resolve(JSON.parse(stdout))
        else reject(new Error(`${error.message}\n${stderr}`))
      })
    )
  )

// Each case runs two processes of its own, each of which loads the SDK's and the contract's sources: longer than
// the default limit when the machine is busy.
describe("A client", () => {
  it.effect(
    "of either entry, given its key, loads none of Node's modules, and given none, the key file's alone, with its Windows read's there",
    () =>
      Effect.gen(function*() {
        const url = yield* healthy
        assert.deepStrictEqual(yield* nodeModulesFor({ url, key }), [])

        const stateDirectory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "xrio-sdk-modules-"))),
          (made) => Effect.promise(() => rm(made, { recursive: true, force: true }))
        ).pipe(Effect.tap(makePrivate))
        yield* Effect.promise(() => writeFile(join(stateDirectory, "engine.key"), key, { mode: 0o600 }))
        const loaded = yield* nodeModulesFor({ url, stateDirectory })
        // On Windows, the key file is read through node:ffi, by the contract's read, which only Windows loads, with
        // the rest of the contract's Windows entry, its move.
        const windowsEntry = [join("contract", "src", "EntrySecurity.ts"), join("contract", "src", "WindowsMove.ts")]
        assert.sameMembers([...new Set(loaded.map(({ module }) => module))], [
          "node:fs",
          "node:fs/promises",
          "node:os",
          ...(onWindows ? ["node:ffi", "node:path"] : [])
        ])
        assert.isTrue(
          loaded.every(({ by }) =>
            by.endsWith(join("src", "KeyFile.ts")) || (onWindows && windowsEntry.some((file) => by.endsWith(file)))
          ),
          JSON.stringify(loaded)
        )
      }).pipe(Effect.scoped),
    { timeout: 30_000 }
  )
})
