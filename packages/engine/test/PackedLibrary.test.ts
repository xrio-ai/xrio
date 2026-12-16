// SPDX-License-Identifier: AGPL-3.0-only
// The Persona library an archive of this commit carries, as browser/tools/
// pack.py writes it, loaded by this commit's Engine through the command that
// loads an unpacked archive's library (scripts/check-build-library.ts). Both
// are the commit's own, so a library the Engine would refuse in an archive
// fails here, before any build is made. It starts python3, as packing does.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { runToEnd } from "./TestProcess.ts"

/** This repository's root, its packing tool and the command. */
const repository = fileURLToPath(new URL("../../..", import.meta.url))
const packer = join(repository, "browser/tools/pack.py")
const script = fileURLToPath(new URL("../scripts/check-build-library.ts", import.meta.url))

/** This process's environment, which both programs inherit, as Python on Windows needs more of it than `PATH`. */
const inherited = Object.fromEntries(
  Object.entries(process.env).flatMap(([name, value]) => value === undefined ? [] : [[name, value]])
)

// On a hosted Windows runner the two programs took 6.7 s in one run and
// 47.8 s in a later one of the same code, so there the case may take 120 s;
// elsewhere it keeps the run's limit.
const limit = process.platform === "win32" ? 120_000 : undefined

layer(NodeServices.layer, { excludeTestServices: true })("the library an archive of this commit carries", (it) => {
  it.effect("is one this commit's Engine loads", () =>
    Effect.gen(function*() {
      const folder = join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "library")
      const written = yield* runToEnd("python3", ["-B", packer, "--library", repository, folder], inherited)
      assert.strictEqual(written.exitCode, 0, written.stderr)
      const ran = yield* runToEnd(process.execPath, [script, folder], inherited)
      assert.strictEqual(ran.exitCode, 0, ran.stderr)
      assert.include(ran.stdout, "passes this Engine's checks for Xrio Browser ")
    }).pipe(Effect.scoped), limit)
})
