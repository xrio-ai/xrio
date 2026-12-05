// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/build.sh`'s `context` and `image` steps, on files made here:
 * `context` writes the image's build context with the commit and each
 * input's SHA-256 as the Dockerfile's arguments, the location database
 * unpacked from its gzip download, and refuses an input whose copy has
 * another SHA-256, a download that is not gzip, a sum not of 64 lowercase
 * hexadecimal digits, a commit not given by its full name, and a folder that
 * exists; `package` gives the package's build the release list whole; `image`
 * refuses a context whose build arguments it cannot read, before it runs
 * Docker. And its `save` step, against stand-ins for Docker and
 * check-image.sh: it saves an image only once the check passed it. None of
 * it needs Docker.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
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
  // The database's download, the gzip file a release list names, as its bytes.
  const download = gzipSync(inputs.database)
  const downloadSum = createHash("sha256").update(download).digest("hex")
  const pathOf = (name: string) => join(folder, name)
  const commit = "0123456789abcdef0123456789abcdef01234567"
  const contextWith = (overrides: { commit?: string; archiveSum?: string; databaseSum?: string } = {}) =>
    build(
      "context",
      pathOf("context"),
      overrides.commit ?? commit,
      pathOf("xrio.tgz"),
      pathOf("browser.tar.xz"),
      overrides.archiveSum ?? sha256(inputs.archive),
      pathOf("database.mmdb.gz"),
      overrides.databaseSum ?? downloadSum
    )

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-build-"))
    writeFileSync(pathOf("xrio.tgz"), inputs.package)
    writeFileSync(pathOf("browser.tar.xz"), inputs.archive)
    writeFileSync(pathOf("database.mmdb.gz"), download)
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("writes the context, with the database unpacked, and the commit and each input's SHA-256 as the Dockerfile's arguments", () => {
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    const context = pathOf("context")
    assert.strictEqual(readFileSync(join(context, "browser.tar.xz"), "utf8"), inputs.archive)
    assert.strictEqual(readFileSync(join(context, "location-database.mmdb"), "utf8"), inputs.database)
    assert.throws(
      () => statSync(join(context, "location-database.mmdb.gz")),
      undefined,
      undefined,
      "no download is left"
    )
    assert.strictEqual(readFileSync(join(context, "xrio.tgz"), "utf8"), inputs.package)
    assert.strictEqual(
      readFileSync(join(context, "Dockerfile"), "utf8"),
      readFileSync(new URL("../infra/image/Dockerfile", import.meta.url), "utf8")
    )
    // The image's user, neither root nor in root's group, runs it from a file COPY keeps the mode of.
    assert.strictEqual(statSync(join(context, "start.sh")).mode & 0o777, 0o755, "start.sh is 0755 whatever the umask")
    assert.deepStrictEqual(readFileSync(join(context, "build-args"), "utf8").trimEnd().split("\n"), [
      `XRIO_REVISION=${commit}`,
      `XRIO_PACKAGE_SHA256=${sha256(inputs.package)}`,
      `BROWSER_ARCHIVE_SHA256=${sha256(inputs.archive)}`,
      `LOCATION_DATABASE_SHA256=${sha256(inputs.database)}`,
      `LOCATION_DATABASE_DOWNLOAD_SHA256=${downloadSum}`
    ])
  })

  it("refuses a database download that is not gzip", () => {
    writeFileSync(pathOf("database.mmdb.gz"), inputs.database)
    const { status, stderr } = contextWith({ databaseSum: sha256(inputs.database) })
    assert.strictEqual(status, 1)
    assert.include(stderr, "does not unpack as gzip")
  })

  it("refuses an input whose SHA-256 is not the one given, and keeps no copy of it", () => {
    const { status, stderr } = contextWith({ databaseSum: sha256("another database") })
    assert.strictEqual(status, 1)
    assert.include(stderr, `has the SHA-256 ${downloadSum}, not ${sha256("another database")}`)
    assert.throws(() => statSync(join(pathOf("context"), "location-database.mmdb.gz")))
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

  it("refuses a commit not given by its full name in lowercase hexadecimal digits, before it makes the folder", () => {
    for (const given of [commit.slice(0, 12), commit.toUpperCase(), "HEAD", `${commit}0`, "v0.1.0"]) {
      const { status, stderr } = contextWith({ commit: given })
      assert.strictEqual(status, 1, given)
      assert.include(stderr, "is not a commit's full name in lowercase hexadecimal digits", given)
      assert.throws(() => statSync(pathOf("context")), undefined, undefined, given)
    }
    // Git's SHA-256 object names are taken as well.
    const { status, stderr } = contextWith({ commit: sha256("a commit") })
    assert.strictEqual(status, 0, stderr)
  })

  it("refuses a context folder that exists", () => {
    mkdirSync(pathOf("context"))
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 1)
    assert.include(stderr, "cannot be made, or exists")
  })

  it("refuses, before it runs Docker, a context whose build arguments are not each NAME=<SHA-256> or the commit", () => {
    assert.strictEqual(contextWith().status, 0)
    const lines = [
      "XRIO_PACKAGE_SHA256=not-a-sum",
      "--network=host",
      `lower_case=${sha256("x")}`,
      // A commit's 40 digits pass for XRIO_REVISION alone.
      `XRIO_PACKAGE_SHA256=${commit}`,
      "XRIO_REVISION=HEAD"
    ]
    for (const line of lines) {
      writeFileSync(join(pathOf("context"), "build-args"), `${line}\n`)
      const { status, stderr } = build("image", pathOf("context"), "xrio:test")
      assert.strictEqual(status, 1, line)
      assert.include(stderr, "holds a line other than NAME=<SHA-256> or XRIO_REVISION=<commit>", line)
    }
  })
})

/**
 * `save`, run from a copy of build.sh with a stand-in for check-image.sh
 * beside it and a stand-in for `docker` first on `PATH`, each logging its
 * arguments one to a line, so that the cases assert each call's exact words.
 * No container runs and nothing is saved by Docker. check-image.sh has its
 * own test, CheckImage.unit.test.ts; the two joined for real, on a built
 * image, need Docker, which the CI runners do not have, and run on the
 * build server instead, where an image is saved for a release: there a good
 * image is saved, and one check-image.sh refuses is not.
 */
describe("build.sh save", () => {
  // Resolved before `PATH` changes, so that no stand-in is ever taken for it.
  const realBash = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim()
  const id = `sha256:${"a".repeat(64)}`
  let folder = ""
  const pathOf = (...names: ReadonlyArray<string>) => join(folder, ...names)
  const end = "--end of call--"

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-save-"))
    mkdirSync(pathOf("tree", "infra", "image"), { recursive: true })
    mkdirSync(pathOf("bin"))
    writeFileSync(pathOf("tree", "infra", "image", "build.sh"), readFileSync(script))
    writeFileSync(
      pathOf("tree", "infra", "image", "check-image.sh"),
      `printf '%s\\n' check-image.sh "$@" '${end}' >> "$LOG"\nexit "\${CHECK_STATUS:-0}"\n`
    )
    writeFileSync(
      pathOf("bin", "docker"),
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' docker "$@" '${end}' >> "$LOG"`,
        `if [[ $# == 5 && $1 == image && $2 == inspect && $3 == --format && $4 == '{{.Id}}' ]]; then`,
        `  [[ -z \${DOCKER_NO_IMAGE:-} ]] || { echo "Error: No such image: $5" >&2; exit 1; }`,
        `  echo '${id}'; exit 0`,
        "fi",
        "if [[ $# == 4 && $1 == save && $2 == --output ]]; then",
        `  printf 'part of %s' "$4" > "$3"`,
        `  [[ -z \${DOCKER_SAVE_FAILS:-} ]] || exit 1`,
        `  printf 'the archive of %s' "$4" > "$3"; exit 0`,
        "fi",
        `echo "stand-in docker: a call it does not know" >&2; exit 2`,
        ""
      ].join("\n"),
      { mode: 0o755 }
    )
    writeFileSync(pathOf("xrio.tgz"), "the packed package")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /** Runs save under umask 027: its status, standard error, and each call logged, as its words. */
  const save = (dir: string, env: Record<string, string> = {}) => {
    const ran = spawnSync(
      realBash,
      [
        "-c",
        "umask 027 && exec \"$0\" \"$@\"",
        realBash,
        pathOf("tree", "infra", "image", "build.sh"),
        "save",
        "xrio:test",
        pathOf("xrio.tgz"),
        dir
      ],
      {
        encoding: "utf8",
        env: { ...process.env, ...env, LOG: pathOf("log"), PATH: `${pathOf("bin")}:${process.env.PATH ?? ""}` }
      }
    )
    let logged = ""
    try {
      logged = readFileSync(pathOf("log"), "utf8")
    } catch {
      // Nothing was called.
    }
    const calls = logged.split(`${end}\n`).filter((call) => call !== "").map((call) => call.trimEnd().split("\n"))
    return { status: ran.status, stderr: ran.stderr, calls }
  }
  const inspect = ["docker", "image", "inspect", "--format", "{{.Id}}", "xrio:test"]

  it("checks the image by its ID, and only then saves that ID, readable by every user", () => {
    const dir = pathOf("images", "v0.1.0")
    mkdirSync(pathOf("images"))
    const { calls, status, stderr } = save(dir)
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(calls, [
      inspect,
      ["check-image.sh", id, pathOf("xrio.tgz")],
      ["docker", "save", "--output", join(dir, "xrio-image.tar.partial"), id]
    ])
    assert.strictEqual(readFileSync(join(dir, "xrio-image.tar"), "utf8"), `the archive of ${id}`)
    assert.throws(() => statSync(join(dir, "xrio-image.tar.partial")))
    // The runner's own user in its container is not this one.
    assert.strictEqual(statSync(dir).mode & 0o777, 0o755)
    assert.strictEqual(statSync(join(dir, "xrio-image.tar")).mode & 0o777, 0o644)
  })

  it("saves nothing, and makes no folder, when check-image.sh does not pass the image", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { CHECK_STATUS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "check-image.sh did not pass xrio:test")
    assert.deepStrictEqual(calls, [inspect, ["check-image.sh", id, pathOf("xrio.tgz")]])
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("leaves no folder when docker save fails", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { DOCKER_SAVE_FAILS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "docker save did not save xrio:test")
    assert.strictEqual(calls.length, 3)
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("refuses a folder that exists, and one whose parent is no folder, before it asks Docker anything", () => {
    mkdirSync(pathOf("v0.1.0"))
    const existing = save(pathOf("v0.1.0"))
    assert.strictEqual(existing.status, 1)
    assert.include(existing.stderr, "exists")
    assert.deepStrictEqual(existing.calls, [])
    const orphan = save(pathOf("nowhere", "v0.1.0"))
    assert.strictEqual(orphan.status, 1)
    assert.include(orphan.stderr, "is not a folder")
    assert.deepStrictEqual(orphan.calls, [])
  })

  it("refuses an image Docker does not have, before it runs the check", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { DOCKER_NO_IMAGE: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "Docker has no image xrio:test")
    assert.deepStrictEqual(calls, [inspect])
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })
})

/**
 * `package`, run from a copy of build.sh with a stand-in for
 * infra/packages/pack.sh beside it, whose pack_package logs the arguments it
 * is given one to a line and packs nothing, so that the cases assert what
 * the package's build would be given. pack_package builds and packs the
 * xrio package for real, with a release list and without one, in
 * infra/packages/test-check-command.sh.
 */
describe("build.sh package", () => {
  let folder = ""
  const pathOf = (...names: ReadonlyArray<string>) => join(folder, ...names)

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-package-"))
    mkdirSync(pathOf("tree", "infra", "image"), { recursive: true })
    mkdirSync(pathOf("tree", "infra", "packages"))
    writeFileSync(pathOf("tree", "infra", "image", "build.sh"), readFileSync(script))
    writeFileSync(
      pathOf("tree", "infra", "packages", "pack.sh"),
      "pack_package() {\n  printf '%s\\n' \"$@\" > \"$LOG\"\n  printf 'packed' > \"$2/xrio.tgz\"\n  echo \"$2/xrio.tgz\"\n}\n"
    )
    writeFileSync(pathOf("release-list.json"), "{}")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /** Runs package in `folder` with `args`: its status, standard error, and the arguments pack_package was given. */
  const packageWith = (...args: ReadonlyArray<string>) => {
    const ran = spawnSync("bash", [pathOf("tree", "infra", "image", "build.sh"), "package", ...args], {
      cwd: folder,
      encoding: "utf8",
      env: { ...process.env, LOG: pathOf("log") }
    })
    let given: ReadonlyArray<string> | undefined
    try {
      given = readFileSync(pathOf("log"), "utf8").trimEnd().split("\n")
    } catch {
      given = undefined
    }
    return { status: ran.status, stderr: ran.stderr, given }
  }

  it("gives the package's build the release list by its whole path, so that the package pins its build", () => {
    const { given, status, stderr } = packageWith("xrio.tgz", "--release-list", "release-list.json")
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(given?.slice(2), ["--release-list", pathOf("release-list.json")])
    assert.strictEqual(given?.[0], pathOf("tree", "apps", "xrio"))
    assert.strictEqual(readFileSync(pathOf("xrio.tgz"), "utf8"), "packed")
  })

  it("gives the build nothing more without a release list", () => {
    const { given, status, stderr } = packageWith("xrio.tgz")
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(given?.length, 2)
  })

  it("refuses a release list that is not a file, and another option, before it builds anything", () => {
    const missing = packageWith("xrio.tgz", "--release-list", "missing.json")
    assert.strictEqual(missing.status, 1)
    assert.include(missing.stderr, "missing.json is not a file")
    const other = packageWith("xrio.tgz", "--list", "release-list.json")
    assert.strictEqual(other.status, 1)
    assert.include(other.stderr, "usage:")
    assert.strictEqual(other.given, undefined)
    assert.strictEqual(missing.given, undefined)
  })
})
