// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { renameImport } from "./PortableExecutable.ts"

const header = 0x40
const optional = header + 24
const optionalSize = 240
const sectionTable = optional + optionalSize
const rawData = 0x200
const sectionAddress = 0x1000

/**
 * A 64-bit image with one section that holds an import directory of
 * `imports`, each name after the directory, then `decoy`, a string no import
 * names. Returns the image and where each import's name lies.
 */
const image = (imports: ReadonlyArray<string>, decoy: string) => {
  const directorySize = (imports.length + 1) * 20
  const names: Array<number> = []
  let end = rawData + directorySize
  for (const name of imports) {
    names.push(end)
    end += name.length + 1
  }
  const decoyAt = end
  end += decoy.length + 1
  const bytes = new Uint8Array(end)
  const view = new DataView(bytes.buffer)
  view.setUint32(0x3c, header, true)
  view.setUint32(header, 0x0000_4550, true)
  view.setUint16(header + 4, 0x8664, true)
  view.setUint16(header + 6, 1, true)
  view.setUint16(header + 20, optionalSize, true)
  view.setUint16(optional, 0x20b, true)
  view.setUint32(optional + 112 + 8, sectionAddress, true)
  view.setUint32(sectionTable + 8, end - rawData, true)
  view.setUint32(sectionTable + 12, sectionAddress, true)
  view.setUint32(sectionTable + 16, end - rawData, true)
  view.setUint32(sectionTable + 20, rawData, true)
  imports.forEach((name, index) => {
    const at = names[index]!
    view.setUint32(rawData + index * 20 + 12, sectionAddress + at - rawData, true)
    bytes.set(Buffer.from(name, "latin1"), at)
  })
  bytes.set(Buffer.from(decoy, "latin1"), decoyAt)
  return { bytes, names }
}

const nameAt = (bytes: Uint8Array, offset: number) =>
  Buffer.from(bytes.subarray(offset, bytes.indexOf(0, offset))).toString("latin1")

describe("renameImport", () => {
  it.prop(
    "rewrites the imports of that name, in any case, and no other byte",
    [
      Schema.Array(
        Schema.Literals([
          "ffmpeg.dll",
          "FFMPEG.DLL",
          "FFmpeg.Dll",
          "ffmpeg.dl",
          "ffmpeg.dll.dll",
          "chrome_elf.dll",
          "a.dll"
        ])
      ).check(Schema.isMaxLength(6)),
      Schema.Literals(["ffmpeg.dll", "", "xffmpeg.dll"])
    ],
    ([imports, decoy]) => {
      const { bytes, names } = image(imports, decoy)
      const before = bytes.slice()
      const matching = imports.flatMap((name, index) => name.toLowerCase() === "ffmpeg.dll" ? [names[index]!] : [])

      assert.deepStrictEqual(renameImport(bytes, "ffmpeg.dll", "ffmpeh.dll"), { rewritten: matching.length })
      const expected = before.slice()
      for (const offset of matching) expected.set(Buffer.from("ffmpeh.dll", "latin1"), offset)
      assert.deepStrictEqual(bytes, expected)
      imports.forEach((name, index) =>
        assert.strictEqual(nameAt(bytes, names[index]!), matching.includes(names[index]!) ? "ffmpeh.dll" : name)
      )
    }
  )

  it("reads a name shorter than the one sought at the image's end", () => {
    const { bytes } = image(["ffmpeg.dll", "a.dll"], "")
    assert.deepStrictEqual(renameImport(bytes.subarray(0, bytes.length - 1), "ffmpeg.dll", "ffmpeh.dll"), {
      rewritten: 1
    })
  })

  it("refuses a new name of another length, and changes nothing", () => {
    const { bytes } = image(["ffmpeg.dll"], "")
    const before = bytes.slice()
    assert.deepStrictEqual(renameImport(bytes, "ffmpeg.dll", "ffmpeg2.dll"), {
      malformed: "the new name is not as long as the old one"
    })
    assert.deepStrictEqual(bytes, before)
  })

  it("refuses what is not a 64-bit image", () => {
    assert.deepStrictEqual(renameImport(new Uint8Array(128), "ffmpeg.dll", "ffmpeh.dll"), {
      malformed: "no PE signature"
    })
    const { bytes } = image(["ffmpeg.dll"], "")
    new DataView(bytes.buffer).setUint16(optional, 0x10b, true)
    assert.deepStrictEqual(renameImport(bytes, "ffmpeg.dll", "ffmpeh.dll"), { malformed: "not a PE32+ image" })
  })

  it("refuses an import directory that runs past the image", () => {
    const { bytes } = image(["ffmpeg.dll"], "")
    assert.deepStrictEqual(renameImport(bytes.subarray(0, rawData + 10), "ffmpeg.dll", "ffmpeh.dll"), {
      malformed: "the import directory is cut"
    })
  })
})
