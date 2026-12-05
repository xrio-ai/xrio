// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/BrowserCredits.ts`, which `infra/image/check-image.sh` runs
 * on the image's browser to find its credits, on resource packs made here:
 * it finds the page licenses.py writes, with a component's license, stored
 * as the browser stores a resource, plain, with gzip or with Brotli,
 * wherever it is in the pack; and refuses a pack without it, a page that
 * names no component with its license, one that does not start as
 * licenses.py writes it, and a pack it cannot read whole, the page in it or
 * not, each for its own reason, never by throwing: each pack Chromium's own
 * loader refuses, for each of its reasons, and one whose offsets lie inside
 * its header or its tables. It finds the page in a pack with aliases. As a
 * command, it exits by what it finds, and refuses a call it cannot read and
 * a file it cannot.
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

/**
 * A resource pack of format 5 holding `resources` in order, as Chromium
 * writes one, and an alias for each index of `aliases`, naming that entry.
 */
const packOf = (resources: ReadonlyArray<Buffer>, aliases: ReadonlyArray<number> = []) => {
  const header = Buffer.alloc(12)
  header.writeUInt32LE(5, 0)
  header.writeUInt8(1, 4)
  header.writeUInt16LE(resources.length, 8)
  header.writeUInt16LE(aliases.length, 10)
  const table = Buffer.alloc((resources.length + 1) * 6)
  const aliasTable = Buffer.alloc(aliases.length * 4)
  let offset = header.length + table.length + aliasTable.length
  for (const [index, resource] of [...resources, Buffer.alloc(0)].entries()) {
    table.writeUInt16LE(index < resources.length ? 1000 + index : 0, index * 6)
    table.writeUInt32LE(offset, index * 6 + 2)
    offset += resource.length
  }
  for (const [index, named] of aliases.entries()) {
    aliasTable.writeUInt16LE(2000 + index, index * 4)
    aliasTable.writeUInt16LE(named, index * 4 + 2)
  }
  return Buffer.concat([header, table, aliasTable, ...resources])
}

/** The offset `pack`'s table gives its entry `index`, where that entry's data starts. */
const offsetIn = (pack: Buffer, index: number) => pack.readUInt32LE(12 + index * 6 + 2)

/** A copy of `from`, changed by `write`. */
const changed = (from: Buffer, write: (bytes: Buffer) => void) => {
  const broken = Buffer.from(from)
  write(broken)
  return broken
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
    "finds the page wherever it is among other resources, however each is stored, with aliases of any of them",
    [
      Resources,
      Resources,
      Schema.Literals(compressions),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })))
    ],
    ([before, after, compression, named]) => {
      const resources = [...resourcesOf(before), stored(credits, compression), ...resourcesOf(after)]
      assert.isUndefined(creditsProblem(packOf(resources, named.map((index) => index % resources.length))))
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
    "gives why or finds the page, and never throws, for a pack of any tables and any bytes",
    [
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 }))).check(Schema.isMaxLength(6)),
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))).check(Schema.isMaxLength(4)),
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })),
      Schema.Uint8Array
    ],
    ([encoding, offsets, named, aliases, data]) => {
      // A header of the encoding given that fits, a table of the offsets given, `aliases` counted and those `named`
      // written, so that the count may be more or fewer than the table holds, then the bytes given.
      const count = Math.max(offsets.length - 1, 0)
      const header = Buffer.alloc(12)
      header.writeUInt32LE(5, 0)
      header.writeUInt8(encoding, 4)
      header.writeUInt16LE(count, 8)
      header.writeUInt16LE(aliases, 10)
      const table = Buffer.alloc((count + 1) * 6)
      for (const [index, offset] of offsets.entries()) table.writeUInt32LE(offset, index * 6 + 2)
      const aliasTable = Buffer.alloc(named.length * 4)
      for (const [index, target] of named.entries()) aliasTable.writeUInt16LE(target, index * 4 + 2)
      const problem = creditsProblem(Buffer.concat([header, table, aliasTable, data]))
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
      const resources = [...resourcesOf(before), stored(credits, compression), ...resourcesOf(after)]
      const pack = packOf(resources, [resources.length - 1])
      const problem = creditsProblem(pack.subarray(0, at % pack.length))
      assert.match(
        problem ?? "",
        /^(it is not a resource pack of format 5|it ends inside its tables of resources and aliases|the offset of its entry \d+ lies outside its data)$/u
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

  it("refuses each pack Chromium's loader refuses, and one whose offsets lie inside its header or its tables", () => {
    const pack = packOf([...others, stored(credits, "brotli")])
    const pageThenOne = packOf([...others, stored(credits, "brotli"), stored("last", "plain")])
    /** The pack with the offset of its entry `index` set to `offset`; the entry past the last marks the end. */
    const withOffset = (index: number, offset: number) =>
      changed(pack, (bytes) => bytes.writeUInt32LE(offset, 12 + index * 6 + 2))
    const cases: ReadonlyArray<readonly [Buffer, string]> = [
      [changed(pack, (bytes) => bytes.writeUInt32LE(4, 0)), "it is not a resource pack of format 5"],
      // The version alone, which a pack too short to hold its counts starts with.
      [pack.subarray(0, 4), "it is not a resource pack of format 5"],
      [changed(pack, (bytes) => bytes.writeUInt8(3, 4)), "its text encoding 3 is none of binary, UTF-8 and UTF-16"],
      [pack.subarray(0, 20), "it ends inside its tables of resources and aliases"],
      // An alias count whose table cannot fit, the rest of the pack as it was; 32,768 aliases take 131,072 bytes.
      [changed(pack, (bytes) => bytes.writeUInt16LE(32_768, 10)), "it ends inside its tables of resources and aliases"],
      [
        withOffset(others.length + 1, pack.length + 1),
        `the offset of its entry ${others.length + 1} lies outside its data`
      ],
      // A resource that starts in the header, and one that starts in the table, each before the page.
      [withOffset(0, 0), "the offset of its entry 0 lies outside its data"],
      [withOffset(0, 12), "the offset of its entry 0 lies outside its data"],
      // A resource that starts past where the next one does, every offset inside the data.
      [withOffset(1, offsetIn(pack, 2) + 1), "its entry 2 starts before its entry 1"],
      // Cut right after the page, so that only the end of the resource after it lies outside.
      [
        pageThenOne.subarray(0, offsetIn(pageThenOne, others.length + 1)),
        `the offset of its entry ${others.length + 2} lies outside its data`
      ],
      // An alias of the entry past the last, which marks the end and is no resource, and one past that.
      [
        packOf([...others, stored(credits, "brotli")], [0, others.length + 1]),
        `its alias 1 names the entry ${others.length + 1}, which is no resource of it`
      ],
      [
        packOf([...others, stored(credits, "brotli")], [65_535]),
        "its alias 0 names the entry 65535, which is no resource of it"
      ]
    ]
    for (const [broken, why] of cases) assert.strictEqual(creditsProblem(broken), why)
  })

  it("finds the page in a pack whose text encoding is binary, UTF-8 or UTF-16, with an alias of its last resource", () => {
    const pack = packOf([...others, stored(credits, "brotli")], [others.length])
    for (const encoding of [0, 1, 2]) {
      assert.isUndefined(creditsProblem(Buffer.concat([pack.subarray(0, 4), Buffer.of(encoding), pack.subarray(5)])))
    }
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
