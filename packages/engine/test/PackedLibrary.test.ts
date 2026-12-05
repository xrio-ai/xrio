// SPDX-License-Identifier: AGPL-3.0-only
// The Persona library an archive of this commit carries, as browser/tools/
// pack.py writes it, loaded by this commit's Engine through the command that
// loads an unpacked archive's library (scripts/check-build-library.ts). Both
// are the commit's own, so a library the Engine would refuse in an archive
// fails here, before any build is made. It starts python3, as packing does.
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** This repository's root, its packing tool and the command. */
const repository = fileURLToPath(new URL("../../..", import.meta.url))
const packer = join(repository, "browser/tools/pack.py")
const script = fileURLToPath(new URL("../scripts/check-build-library.ts", import.meta.url))

describe("the library an archive of this commit carries", () => {
  it("is one this commit's Engine loads", () => {
    const scratch = mkdtempSync(join(tmpdir(), "xrio-packed-library-"))
    try {
      const folder = join(scratch, "library")
      const written = spawnSync("python3", ["-B", packer, "--library", repository, folder], { encoding: "utf8" })
      assert.strictEqual(written.status, 0, written.stderr)
      const ran = spawnSync(process.execPath, [script, folder], { encoding: "utf8" })
      assert.strictEqual(ran.status, 0, ran.stderr)
      assert.include(ran.stdout, "passes this Engine's checks for Xrio Browser ")
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
