// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `check_third_party_notices`, in `infra/packages/license-files.sh`, which
 * `infra/packages/check-command.sh` and `infra/image/check-image.sh` each
 * call on the packed xrio package they check, on packed packages made here.
 *
 * - It passes a package whose `THIRD_PARTY_NOTICES.txt` lists a bundled
 *   package as the package's build writes one: a line of 80 `=`, its name
 *   and version, its `License:` line, and a license file's heading with text
 *   under it.
 * - It fails, saying so, a file cut to its heading; one whose entries lack
 *   their `License:` line, or the text under each file's heading; one that
 *   lists only code embedded in a package, with no package of its own; and
 *   a package without the file.
 * - `check-image.sh`, given a package whose notices and image both hold only
 *   the heading, fails on the package, before Docker is asked anything.
 */
import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const licenseFiles = fileURLToPath(new URL("../infra/packages/license-files.sh", import.meta.url))
const checkImage = fileURLToPath(new URL("../infra/image/check-image.sh", import.meta.url))

const rule = "=".repeat(80)

/** The paragraph the build starts the file with. */
const heading = [
  "Third-party notices",
  "",
  "This package bundles code from the packages below, each under its own",
  "license.",
  ""
].join("\n")

/** An entry as the build writes one, with `lines` between its heading and its files. */
const entry = (title: string, lines: ReadonlyArray<string>, files: ReadonlyArray<readonly [string, string]>) =>
  [rule, title, ...lines, ...files.flatMap(([file, text]) => ["", `---- ${file} ----`, "", text]), ""].join("\n")

const mitLicense = "MIT License\n\nCopyright (c) 2023 Effectful Technologies Inc"

const written = `${heading}\n${entry("effect 4.1.4", ["License: MIT"], [["LICENSE", mitLicense]])}`

/**
 * Packs a package holding the files every build of the xrio package holds,
 * with `notices` as its `THIRD_PARTY_NOTICES.txt`, or without one when it is
 * `undefined`, in a folder of its own; runs `run` on the packed file, and
 * removes the folder after.
 */
const withPacked = <A>(notices: string | undefined, run: (packed: string) => A): A => {
  const folder = mkdtempSync(join(tmpdir(), "xrio-notices-check-"))
  try {
    const files: Record<string, string | undefined> = {
      LICENSE: "The license's text.\n",
      NOTICE: "The notice's text.\n",
      "LOCATION_DATABASE_NOTICE.txt": "The location database's credit.\n",
      "THIRD_PARTY_NOTICES.txt": notices
    }
    mkdirSync(join(folder, "package"))
    for (const [name, text] of Object.entries(files)) {
      if (text !== undefined) writeFileSync(join(folder, "package", name), text)
    }
    const packed = join(folder, "xrio.tgz")
    const tar = spawnSync("tar", ["-czf", packed, "-C", folder, "package"], { encoding: "utf8" })
    assert.strictEqual(tar.status, 0, tar.stderr)
    return run(packed)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** Runs `check_third_party_notices` on `packed`: its exit status and what it wrote on standard error. */
const checkNotices = (packed: string) => {
  const ran = spawnSync(
    "bash",
    ["-c", "source \"$1\" && check_third_party_notices \"$2\"", "check", licenseFiles, packed],
    { encoding: "utf8" }
  )
  return { status: ran.status, stderr: ran.stderr }
}

const refusal = "xrio.tgz's THIRD_PARTY_NOTICES.txt lists no bundled package with its license's text\n"

describe("check_third_party_notices", () => {
  it("passes a package whose notices list a bundled package as the build writes one", () => {
    withPacked(written, (packed) => {
      const { status, stderr } = checkNotices(packed)
      assert.strictEqual(status, 0, stderr)
      assert.strictEqual(stderr, "")
    })
  })

  it("passes one whose package lists its copyright lines, and an empty file, before a file with text", () => {
    const notices = `${heading}\n${
      entry("pdfjs-dist 6.5.438", ["License: Apache-2.0", "Copyright 2012 Mozilla Foundation"], [
        ["NOTICE", ""],
        ["LICENSE", "Apache License\nVersion 2.0, January 2004"]
      ])
    }`
    withPacked(notices, (packed) => assert.strictEqual(checkNotices(packed).status, 0))
  })

  it("fails a file cut to its heading, entries without a license or its text, and code embedded alone", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["the heading alone", heading],
      ["the rule and the heading alone", `${heading}\n${rule}\n`],
      ["no License: line", `${heading}\n${entry("effect 4.1.4", [], [["LICENSE", mitLicense]])}`],
      ["no license file", `${heading}\n${entry("effect 4.1.4", ["License: MIT"], [])}`],
      [
        "no text under the file's heading",
        `${heading}\n${entry("effect 4.1.4", ["License: MIT"], [["LICENSE", " \n\t"]])}`
      ],
      [
        "a License: line without a license",
        `${heading}\n${entry("effect 4.1.4", ["License: "], [["LICENSE", mitLicense]])}`
      ],
      [
        "code embedded in a package alone",
        `${heading}\n${
          entry("brotli, embedded in pdfjs-dist 6.5.438 as external/brotli/decode.js", ["License: MIT"], [[
            "LICENSE",
            mitLicense
          ]])
        }`
      ],
      // A license's text after the entry's end, in the next entry, which has no name.
      [
        "a license's text only in an entry without a name",
        `${heading}\n${entry("effect 4.1.4", ["License: MIT"], [])}${
          entry("", ["License: MIT"], [["LICENSE", mitLicense]])
        }`
      ]
    ]
    for (const [name, notices] of cases) {
      withPacked(notices, (packed) => {
        const { status, stderr } = checkNotices(packed)
        assert.strictEqual(status, 1, name)
        assert.strictEqual(stderr, refusal, name)
      })
    }
  })

  it("fails a package without the file, saying it cannot be read", () => {
    withPacked(undefined, (packed) => {
      const { status, stderr } = checkNotices(packed)
      assert.strictEqual(status, 1)
      assert.include(stderr, "xrio.tgz's THIRD_PARTY_NOTICES.txt cannot be read\n")
    })
  })
})

describe("check-image.sh, given a packed package", () => {
  it("fails one whose notices hold only their heading, before it reads the image", () => {
    withPacked(heading, (packed) => {
      const ran = spawnSync("bash", [checkImage, "xrio-notices-check:no-such-image", packed], { encoding: "utf8" })
      assert.strictEqual(ran.status, 1, ran.stderr)
      assert.strictEqual(
        ran.stderr,
        refusal + `check-image.sh: ${packed} is not a package the image may be compared with\n`
      )
    })
  })
})
