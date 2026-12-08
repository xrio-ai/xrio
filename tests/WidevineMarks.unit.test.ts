// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `check_no_widevine_download`, in `infra/packages/widevine-marks.sh`, which
 * `infra/packages/check-command.sh`, `infra/image/build.sh` and
 * `infra/image/check-image.sh` each call on an unpacked xrio package, on
 * folders made here.
 *
 * - It passes a package that names neither of the download's marks.
 * - It fails, naming the file, a package that names Google's update server.
 * - It fails a package with a file grep cannot read, which grep reports by
 *   its exit status 2, whether or not another file names a mark. Linux
 *   alone, as another account than root, for whom no mode keeps a file from
 *   being read.
 */
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const marks = fileURLToPath(new URL("../infra/packages/widevine-marks.sh", import.meta.url))

const marked = "fetch(\"https://update.googleapis.com/service/update2/json\")\n"

/**
 * Writes each file, by its path under `package/` with its text and mode, in
 * a folder of its own; runs the check on that `package/`, and removes the
 * folder after: the check's exit status and what it wrote on standard error.
 */
const checked = (files: Record<string, readonly [string, number]>) => {
  const folder = mkdtempSync(join(tmpdir(), "xrio-widevine-marks-"))
  try {
    for (const [path, [text, mode]] of Object.entries(files)) {
      const file = join(folder, "package", path)
      mkdirSync(join(file, ".."), { recursive: true })
      writeFileSync(file, text)
      chmodSync(file, mode)
    }
    const ran = spawnSync(
      "bash",
      ["-c", "source \"$1\" && check_no_widevine_download \"$2\"", "check", marks, join(folder, "package")],
      { encoding: "utf8" }
    )
    return { status: ran.status, stderr: ran.stderr }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

const plain = ["console.log(\"no download here\")\n", 0o644] as const

describe("check_no_widevine_download", () => {
  it("passes a package that names neither mark", () => {
    const { status, stderr } = checked({ "dist/main.js": plain })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(stderr, "")
  })

  it("fails a package that names Google's update server, naming the file", () => {
    const { status, stderr } = checked({ "dist/main.js": plain, "dist/download.js": [marked, 0o644] })
    assert.strictEqual(status, 1, stderr)
    assert.strictEqual(
      stderr,
      "the package holds the Widevine download, which names update.googleapis.com/service/update2: package/dist/download.js\n"
    )
  })

  describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("a file grep cannot read", () => {
    const unread = "grep could not read every file of the package for update.googleapis.com/service/update2 "
      + "(exit status 2), so it may hold the Widevine download"

    it("fails the package, beside a file that names a mark, saying both", () => {
      const { status, stderr } = checked({ "dist/download.js": [marked, 0o644], "dist/locked.js": [marked, 0o000] })
      assert.strictEqual(status, 1, stderr)
      assert.include(stderr, "names update.googleapis.com/service/update2: package/dist/download.js\n")
      assert.include(stderr, `${unread}\n`)
    })

    it("fails the package when no file it read names a mark", () => {
      const { status, stderr } = checked({ "dist/main.js": plain, "dist/locked.js": [marked, 0o000] })
      assert.strictEqual(status, 1, stderr)
      assert.notInclude(stderr, "the package holds the Widevine download")
      assert.include(stderr, `${unread}\n`)
    })
  })
})
