// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/build.sh`'s `context` and `image` steps, on files made here:
 * `context` writes the image's build context with each input's SHA-256 as
 * the Dockerfile's argument, and refuses an input whose copy has another
 * SHA-256, a sum not of 64 lowercase hexadecimal digits, and a folder that
 * exists; `image` refuses a context whose build arguments it cannot read,
 * before it runs Docker. None of it needs Docker.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, assert, beforeEach, describe, it } from "vitest"

const script = fileURLToPath(new URL("../infra/image/build.sh", import.meta.url))

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * Runs build.sh with `args`, under a umask that takes every permission from
 * others and writing from the group, as a careful user's may: its exit
 * status and what it wrote on standard error.
 */
const build = (...args: ReadonlyArray<string>) => {
  const ran = spawnSync("bash", ["-c", "umask 027 && exec bash \"$0\" \"$@\"", script, ...args], { encoding: "utf8" })
  return { status: ran.status, stderr: ran.stderr }
}

describe("build.sh", () => {
  let folder = ""
  const inputs = { package: "the packed package", archive: "the browser's archive", database: "the database" }
  const pathOf = (name: string) => join(folder, name)
  const contextWith = (overrides: { archiveSum?: string; databaseSum?: string } = {}) =>
    build(
      "context",
      pathOf("context"),
      pathOf("xrio.tgz"),
      pathOf("browser.tar.xz"),
      overrides.archiveSum ?? sha256(inputs.archive),
      pathOf("database.mmdb"),
      overrides.databaseSum ?? sha256(inputs.database)
    )

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-build-"))
    writeFileSync(pathOf("xrio.tgz"), inputs.package)
    writeFileSync(pathOf("browser.tar.xz"), inputs.archive)
    writeFileSync(pathOf("database.mmdb"), inputs.database)
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("writes the context, with each input's SHA-256 as the Dockerfile's argument", () => {
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    const context = pathOf("context")
    assert.strictEqual(readFileSync(join(context, "browser.tar.xz"), "utf8"), inputs.archive)
    assert.strictEqual(readFileSync(join(context, "location-database.mmdb"), "utf8"), inputs.database)
    assert.strictEqual(readFileSync(join(context, "xrio.tgz"), "utf8"), inputs.package)
    assert.strictEqual(
      readFileSync(join(context, "Dockerfile"), "utf8"),
      readFileSync(new URL("../infra/image/Dockerfile", import.meta.url), "utf8")
    )
    // The image's user, neither root nor in root's group, runs it from a file COPY keeps the mode of.
    assert.strictEqual(statSync(join(context, "start.sh")).mode & 0o777, 0o755, "start.sh is 0755 whatever the umask")
    assert.deepStrictEqual(readFileSync(join(context, "build-args"), "utf8").trimEnd().split("\n"), [
      `XRIO_PACKAGE_SHA256=${sha256(inputs.package)}`,
      `BROWSER_ARCHIVE_SHA256=${sha256(inputs.archive)}`,
      `LOCATION_DATABASE_SHA256=${sha256(inputs.database)}`
    ])
  })

  it("refuses an input whose SHA-256 is not the one given, and keeps no copy of it", () => {
    const { status, stderr } = contextWith({ databaseSum: sha256("another database") })
    assert.strictEqual(status, 1)
    assert.include(stderr, `has the SHA-256 ${sha256(inputs.database)}, not ${sha256("another database")}`)
    assert.throws(() => statSync(join(pathOf("context"), "location-database.mmdb")))
  })

  it("refuses a sum that is not 64 lowercase hexadecimal digits", () => {
    for (const sum of [sha256(inputs.archive).toUpperCase(), sha256(inputs.archive).slice(1), "not a sum"]) {
      rmSync(pathOf("context"), { recursive: true, force: true })
      const { status, stderr } = contextWith({ archiveSum: sum })
      assert.strictEqual(status, 1, sum)
      assert.include(stderr, "is not a SHA-256 of 64 lowercase hexadecimal digits", sum)
    }
  })

  it("refuses a context folder that exists", () => {
    mkdirSync(pathOf("context"))
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 1)
    assert.include(stderr, "cannot be made, or exists")
  })

  it("refuses, before it runs Docker, a context whose build arguments are not each NAME=<SHA-256>", () => {
    assert.strictEqual(contextWith().status, 0)
    for (const line of ["XRIO_PACKAGE_SHA256=not-a-sum", "--network=host", `lower_case=${sha256("x")}`]) {
      writeFileSync(join(pathOf("context"), "build-args"), `${line}\n`)
      const { status, stderr } = build("image", pathOf("context"), "xrio:test")
      assert.strictEqual(status, 1, line)
      assert.include(stderr, "holds a line other than NAME=<SHA-256>", line)
    }
  })
})
