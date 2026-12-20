// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { folderForWrapper } from "@xrio-ai/engine/test/BuildFolder"
import { Effect, FileSystem, Schema } from "effect"
import { join } from "node:path"
import { FetchResponse } from "xrio-contract"
import { executablePath } from "./ServeProcess.ts"
import { standIn } from "./StandInEngine.ts"
import { placesWithEngine } from "./StartedEngines.ts"

/** `text` as one word of a POSIX shell, in single quotes. */
const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * A browser that records each of its launches and then runs `browser`, as
 * the same process, so that the Engine connects to it and stops it as it
 * would `browser` itself. A launch is a start with the switch the driver
 * controls a browser over, `--remote-debugging-pipe`, so that a start that
 * only asks the browser's version does not count. Gives `path`, the script to
 * name as the browser, and `count`, which reads how many launches there have
 * been so far, each a line the script added to a file of its own. The Engine
 * passes the browser only the few variables a browser needs, so a variable
 * naming that file would not reach the script: its path is written into it.
 */
const countingBrowser = (browser: string) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const folder = yield* folderForWrapper(browser)
    const launches = join(folder, "launches")
    const path = join(folder, "browser")
    yield* fileSystem.writeFileString(launches, "")
    yield* fileSystem.writeFileString(
      path,
      [
        "#!/bin/sh",
        "for switch in \"$@\"; do",
        "  if [ \"$switch\" = --remote-debugging-pipe ]; then",
        `    echo launched >> ${shellWord(launches)}`,
        "    break",
        "  fi",
        "done",
        `exec ${shellWord(browser)} "$@"`,
        ""
      ].join("\n")
    )
    yield* fileSystem.chmod(path, 0o700)
    const count = fileSystem.readFileString(launches).pipe(
      Effect.map((text) => text.split("\n").filter((line) => line !== "").length)
    )
    return { path, count }
  })

describe.skipIf(executablePath === undefined)("xrio fetch and the browser of the running Engine", () => {
  it.live(
    "starts one browser for two default calls in a row on one state directory",
    () =>
      Effect.gen(function*() {
        const { note, run, startedCount } = yield* placesWithEngine
        const browser = yield* countingBrowser(executablePath ?? "")
        const env = { XRIO_BROWSER_PATH: browser.path }
        const site = yield* standIn((request, response) => {
          const echo = request.url === "/trace"
          response.writeHead(200, { "content-type": echo ? "text/plain" : "text/html" })
          response.end(
            echo
              ? "ip=93.184.216.34\nloc=de\n"
              : "<!DOCTYPE html><title>Rivers</title><h1>Rivers of Europe</h1><p>The river runs to the sea.</p>"
          )
        })
        // Headless, so that each call loads its page in the Engine's browser, as `meta.mode` shows: in auto, a call
        // may be answered over plain HTTP and never use it. Fresh, so that each call is loaded live: neither takes a
        // cached page, and neither leaves one. Loopback, which the Guard lets through only where the settings allow it,
        // and the echo endpoint the Engine reads its egress from, on the same site.
        const fetch = [
          "fetch",
          "--json",
          "--fresh",
          "--mode",
          "headless",
          "--allow",
          "127.0.0.1",
          "--echo-endpoint",
          `${site.url}/trace`,
          `${site.url}/rivers`
        ]
        const engines: Array<number | undefined> = []
        for (const call of ["the first call", "the second call"]) {
          const ran = yield* run([...fetch, "--log-level", "debug"], env)
          engines.push(yield* note)
          assert.strictEqual(ran.code, 0, `${call}: ${ran.stderr}`)
          const response = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FetchResponse))(ran.stdout.trim())
          assert.include(response.data.markdown ?? "", "Rivers of Europe", call)
          // Loaded live in the browser, not taken from the cache.
          assert.deepStrictEqual([response.meta.mode, response.meta.cached], ["headless", false], call)
          assert.strictEqual(yield* browser.count, 1, `the browsers launched after ${call}`)
        }
        // The second call reached the Engine the first started, and started no other.
        assert.isDefined(engines[0], "the Engine the first call started")
        assert.deepStrictEqual(engines, [engines[0], engines[0]], "the Engines the calls ran on")
        assert.strictEqual(startedCount(), 1, "the Engines the two calls started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )
})
