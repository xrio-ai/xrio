// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/BrowserCredits.ts`, which `infra/image/check-image.sh` runs
 * on the image's browser to find its credits, on resource packs made here:
 * it finds the page licenses.py writes, with a component's license, stored
 * as the browser stores a resource, plain, with gzip or with Brotli,
 * wherever it is in the pack; and refuses a pack without it, a page that
 * names no component with its license, one that does not start as
 * licenses.py writes it, and a pack it cannot read whole, the page in it or
 * not, each for its own reason, never by throwing. As a command, it exits
 * by what it finds, and refuses a call it cannot read and a file it cannot.
 */
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { creditsMark, creditsProblem } from "../infra/image/BrowserCredits.ts"

const script = fileURLToPath(new URL("../infra/image/BrowserCredits.ts", import.meta.url))

/** A component's entry, as licenses.py writes one. */
const entry = (name: string, license: string) =>
  `<div class="product">\n<span class="title">${name}</span>\n`
  + `<span class="homepage"><a href="https://example.com">homepage</a></span>\n`
  + `<label class="show" tabindex="0">\n<input type="checkbox" hidden>\n</label>\n`
  + `<div class="license">\n<pre>${license}</pre>\n</div>\n</div>\n`

const credits = `${creditsMark}<!doctype html>\n<title>Credits</title>\n${
  entry("2-dim General Purpose FFT Package", "Copyright(C) 1997,2001 Takuya OOURA.\nYou may use, copy, modify.")
}`

const compressions = ["plain", "gzip", "brotli"] as const
type Compression = (typeof compressions)[number]

/** `text` stored as the browser stores a resource: as it is, with gzip, or with Brotli after its mark and its size. */
const stored = (text: string, compression: Compression): Buffer => {
  if (compression === "gzip") return gzipSync(text)
  if (compression === "plain") return Buffer.from(text)
  const size = Buffer.alloc(6)
  size.writeUIntLE(Buffer.byteLength(text), 0, 6)
  return Buffer.concat([Buffer.from([0x1e, 0x9b]), size, brotliCompressSync(text)])
}

/** A resource pack of format 5 holding `resources` in order, as Chromium writes one. */
const packOf = (resources: ReadonlyArray<Buffer>) => {
  const header = Buffer.alloc(12)
  header.writeUInt32LE(5, 0)
  header.writeUInt8(1, 4)
  header.writeUInt16LE(resources.length, 8)
  const table = Buffer.alloc((resources.length + 1) * 6)
  let offset = header.length + table.length
  for (const [index, resource] of [...resources, Buffer.alloc(0)].entries()) {
    table.writeUInt16LE(index < resources.length ? 1000 + index : 0, index * 6)
    table.writeUInt32LE(offset, index * 6 + 2)
    offset += resource.length
  }
  return Buffer.concat([header, table, ...resources])
}

const others = [
  stored("<!doctype html><title>New Tab</title>", "plain"),
  stored("{\"a\": 1}", "brotli"),
  stored("body {}", "gzip")
]

/**
 * Other resources, each stored one of the three ways. A plain one starts with
 * a letter, so that it starts neither as a compressed resource nor as the page.
 */
const Resources = Schema.Array(Schema.Struct({ text: Schema.String, compression: Schema.Literals(compressions) }))
const resourcesOf = (resources: ReadonlyArray<{ readonly text: string; readonly compression: Compression }>) =>
  resources.map(({ compression, text }) => stored(compression === "plain" ? `r${text}` : text, compression))

describe("creditsProblem", () => {
  it("finds the credits page stored plain, with gzip or with Brotli, among other resources", () => {
    for (const compression of compressions) {
      assert.isUndefined(creditsProblem(packOf([...others, stored(credits, compression), stored("last", "plain")])))
    }
  })

  it.prop(
    "finds the page wherever it is among other resources, however each is stored",
    [Resources, Resources, Schema.Literals(compressions)],
    ([before, after, compression]) => {
      assert.isUndefined(
        creditsProblem(packOf([...resourcesOf(before), stored(credits, compression), ...resourcesOf(after)]))
      )
    }
  )

  it.prop("refuses a pack of other resources, however each is stored", [Resources], ([resources]) => {
    assert.strictEqual(
      creditsProblem(packOf(resourcesOf(resources))),
      "it holds no page of credits that licenses.py wrote"
    )
  })

  it.prop("gives why, and never throws, for any bytes", [Schema.Uint8Array], ([bytes]) => {
    assert.isString(creditsProblem(bytes))
  })

  it.prop(
    "gives why or finds the page, and never throws, for a pack of any table and any bytes",
    [
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 }))).check(Schema.isMaxLength(6)),
      Schema.Uint8Array
    ],
    ([offsets, data]) => {
      // A header that fits, a table of the offsets given, then the bytes given.
      const count = Math.max(offsets.length - 1, 0)
      const header = Buffer.alloc(12)
      header.writeUInt32LE(5, 0)
      header.writeUInt16LE(count, 8)
      const table = Buffer.alloc((count + 1) * 6)
      for (const [index, offset] of offsets.slice(0, count + 1).entries()) table.writeUInt32LE(offset, index * 6 + 2)
      const problem = creditsProblem(Buffer.concat([header, table, data]))
      assert.isTrue(problem === undefined || typeof problem === "string")
    }
  )

  it.prop(
    "refuses every cut of a pack, wherever its page is, for a reason a cut can have",
    [
      Resources,
      Resources,
      Schema.Literals(compressions),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))
    ],
    ([before, after, compression, at]) => {
      const pack = packOf([...resourcesOf(before), stored(credits, compression), ...resourcesOf(after)])
      const problem = creditsProblem(pack.subarray(0, at % pack.length))
      assert.match(
        problem ?? "",
        /^(it is not a resource pack of format 5|it ends inside its table of resources|its resource \d+ lies outside it)$/u
      )
    }
  )

  it("refuses a page that names no component with its license", () => {
    for (
      const page of [
        creditsMark,
        `${creditsMark}<title>Credits</title>`,
        `${creditsMark}${entry("A component", "")}`,
        `${creditsMark}${entry("A component", " \n ")}`,
        `${creditsMark}${entry(" ", "Its license")}`,
        // A name in one entry and a license only in the next, which has no name.
        `${creditsMark}${entry("A component", "")}${entry("", "Its license")}`
      ]
    ) {
      assert.strictEqual(
        creditsProblem(packOf([...others, stored(page, "brotli")])),
        "its page of credits names no component with its license",
        page
      )
    }
  })

  it("refuses a page that names licenses.py further in, not at its start", () => {
    assert.strictEqual(
      creditsProblem(packOf([...others, stored(`<!-- Credits placeholder. -->\n${credits}`, "brotli")])),
      "it holds no page of credits that licenses.py wrote"
    )
  })

  it("refuses a pack of another format, one too short for a header, one cut inside its table, and one whose offsets lie outside it", () => {
    const pack = packOf([...others, stored(credits, "brotli")])
    const pageThenOne = packOf([...others, stored(credits, "brotli"), stored("last", "plain")])
    const otherFormat = Buffer.from(pack)
    otherFormat.writeUInt32LE(4, 0)
    /** The pack with the offset of its entry `index` set to `offset`; the entry past the last marks the end. */
    const withOffset = (index: number, offset: number) => {
      const broken = Buffer.from(pack)
      broken.writeUInt32LE(offset, 12 + index * 6 + 2)
      return broken
    }
    const cases: ReadonlyArray<readonly [Buffer, string]> = [
      [otherFormat, "it is not a resource pack of format 5"],
      // The version alone, which a pack too short to hold its counts starts with.
      [pack.subarray(0, 4), "it is not a resource pack of format 5"],
      [pack.subarray(0, 20), "it ends inside its table of resources"],
      [withOffset(others.length + 1, pack.length + 1), `its resource ${others.length} lies outside it`],
      // A resource that starts past where the next one does, every end inside the pack.
      [withOffset(1, pack.readUInt32LE(12 + 2 * 6 + 2) + 1), "its resource 1 lies outside it"],
      // Cut right after the page, so that only the resource after it lies outside.
      [
        pageThenOne.subarray(0, pageThenOne.readUInt32LE(12 + (others.length + 1) * 6 + 2)),
        `its resource ${others.length + 1} lies outside it`
      ]
    ]
    for (const [broken, why] of cases) assert.strictEqual(creditsProblem(broken), why)
  })

  it("refuses a resource marked as Brotli's that is not", () => {
    const problem = creditsProblem(
      packOf([Buffer.concat([stored(credits, "brotli").subarray(0, 8), Buffer.from("not brotli")])])
    )
    assert.match(problem ?? "", /^its resource 0 cannot be decompressed: /u)
  })
})

/** Runs the command with `args`: its exit status and what it wrote on standard error. */
const run = (...args: ReadonlyArray<string>) => {
  const ran = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })
  return { status: ran.status, stderr: ran.stderr }
}

/** Runs the command on `pack`, written to a file of a folder of its own, removed after. */
const runOn = (pack: Buffer) => {
  const folder = mkdtempSync(join(tmpdir(), "xrio-browser-credits-"))
  try {
    const path = join(folder, "resources.pak")
    writeFileSync(path, pack)
    return { path, ...run(path) }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe("BrowserCredits.ts, as a command", () => {
  it("exits 0 on a pack that holds the page, and 1, saying why, on one that does not", () => {
    const found = runOn(packOf([...others, stored(credits, "brotli")]))
    assert.strictEqual(found.status, 0, found.stderr)
    assert.strictEqual(found.stderr, "")
    const missing = runOn(packOf(others))
    assert.strictEqual(missing.status, 1)
    assert.strictEqual(
      missing.stderr,
      `BrowserCredits.ts: ${missing.path}: it holds no page of credits that licenses.py wrote\n`
    )
  })

  it("refuses a call without one pack, and a pack it cannot read", () => {
    for (const args of [[], ["a.pak", "b.pak"]]) {
      const { status, stderr } = run(...args)
      assert.strictEqual(status, 1)
      assert.strictEqual(stderr, "BrowserCredits.ts: usage: BrowserCredits.ts <resources.pak>\n")
    }
    const absent = join(tmpdir(), "xrio-browser-credits-absent", "resources.pak")
    const { status, stderr } = run(absent)
    assert.strictEqual(status, 1)
    assert.match(stderr, /^BrowserCredits\.ts: .*resources\.pak: it cannot be read: ENOENT/u)
  })
})
