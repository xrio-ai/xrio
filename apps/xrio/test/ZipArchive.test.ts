// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Result, Schema } from "effect"
import * as ZipArchive from "../src/ZipArchive.ts"
import { type ZipEntry, zipOf } from "./Crx3Files.ts"

const text = (value: string) => new TextEncoder().encode(value)

/** Why the archive of `entries` is refused, or a failure of the test where it is read. */
const refusal = (entries: ReadonlyArray<ZipEntry>, maxBytes = 1024) => {
  const read = ZipArchive.entriesOf(zipOf(entries), maxBytes)
  assert.isTrue(Result.isFailure(read))
  return Result.isFailure(read) ? read.failure : ""
}

describe("ZipArchive", () => {
  it("reads files stored and deflated, and folders", () => {
    const read = ZipArchive.entriesOf(
      zipOf([
        { name: "manifest.json", bytes: text("{\"version\":\"1.0.0.0\"}") },
        { name: "_platform_specific/" },
        {
          name: "_platform_specific/linux_x64/lib.so",
          bytes: text("library ".repeat(50)),
          deflate: true,
          mode: 0o100755
        }
      ]),
      1024
    )
    assert.deepStrictEqual(
      Result.isSuccess(read)
        ? read.success.map(({ bytes, ...rest }) => ({ ...rest, text: Buffer.from(bytes).toString() }))
        : read.failure,
      [
        { name: "manifest.json", kind: "File", text: "{\"version\":\"1.0.0.0\"}" },
        { name: "_platform_specific", kind: "Folder", text: "" },
        { name: "_platform_specific/linux_x64/lib.so", kind: "File", text: "library ".repeat(50) }
      ]
    )
  })

  it("refuses a name that could reach outside its folder", () => {
    for (const name of ["../escape", "/etc/passwd", "a/../../b", "a//b", "./a", "a\\b", "a\0b"]) {
      assert.match(refusal([{ name, bytes: text("x") }]), /is absolute, or holds|has an empty/, name)
    }
  })

  it("refuses a symbolic link, a name given twice, an encrypted entry and a damaged one", () => {
    assert.match(refusal([{ name: "link", bytes: text("/etc"), mode: 0o120777 }]), /neither a file nor a folder/)
    assert.match(refusal([{ name: "a", bytes: text("1") }, { name: "a", bytes: text("2") }]), /names "a" twice/)
    assert.match(refusal([{ name: "a", bytes: text("1"), flags: 1 }]), /is encrypted/)
    assert.match(refusal([{ name: "a", bytes: text("1"), crc: 7 }]), /not the length or the CRC-32/)
    assert.match(refusal([{ name: "a/", crc: 7 }]), /folder "a" gives a length or a CRC-32/)
  })

  it("refuses an archive whose files hold more than the bytes it may hold", () => {
    assert.match(
      refusal([{ name: "a", bytes: new Uint8Array(600) }, { name: "b", bytes: new Uint8Array(600) }]),
      /more than 1024 bytes/
    )
  })

  it.prop("reads back what an archive of any safe names holds", [
    Schema.Array(Schema.Tuple([Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,12}$/u)), Schema.Uint8Array]))
  ], ([files]) => {
    const unique = [...new Map(files).entries()]
    const read = ZipArchive.entriesOf(
      zipOf(unique.map(([name, bytes], index) => ({ name, bytes, deflate: index % 2 === 0 }))),
      1 << 20
    )
    assert.deepStrictEqual(
      Result.map(read, (entries) => entries.map(({ name, bytes }) => [name, Buffer.from(bytes)])),
      Result.succeed(unique.map(([name, bytes]) => [name, Buffer.from(bytes)]))
    )
  })

  it.prop("never throws on any bytes, and refuses what holds no archive's end", [Schema.Uint8Array], ([bytes]) => {
    const read = ZipArchive.entriesOf(bytes, 1 << 20)
    if (bytes.length < 22) assert.isTrue(Result.isFailure(read))
  })
})
