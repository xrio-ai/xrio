// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { sourcePartsMatch } from "./check-browser-source-parts.mjs"

const version = "156.0.8078.80"
const prefix = "xrio-browser-" + version + ".source.tar.xz.part"
const sha256Of = (text) => createHash("sha256").update(text).digest("hex")
const asset = (index) => ({ name: prefix + index, digest: "sha256:" + sha256Of(String(index)), size: index + 1 })
const line = ({ name, digest }, index) => digest.slice(7) + (index % 2 === 0 ? " *" : "  ") + name
const sums = (parts) => parts.map(line).join("\n") + "\n"

for (let count = 1; count <= 32; count++) {
  const parts = Array.from({ length: count }, (_, index) => asset(index + 1))
  for (let start = 0; start < count; start++) {
    const rotated = [...parts.slice(start), ...parts.slice(0, start)]
    assert.equal(sourcePartsMatch(version, rotated, sums(parts.toReversed())), true)
    const rest = rotated.slice(1)
    const [removed] = rotated
    const gap = [asset(count + 2), ...rest]
    assert.equal(sourcePartsMatch(version, gap, sums(gap)), false)
    assert.equal(sourcePartsMatch(version, rest, sums(rotated)), false)
    if (rest.length > 0) {
      assert.equal(sourcePartsMatch(version, rotated, sums([rest[0], ...rest])), false)
      assert.equal(sourcePartsMatch(version, [rest[0], ...rest], sums(rotated)), false)
    }
    assert.equal(
      sourcePartsMatch(version, [{ ...removed, digest: "sha256:" + sha256Of("different") }, ...rest], sums(rotated)),
      false
    )
    assert.equal(sourcePartsMatch(version, [{ ...removed, size: 0 }, ...rest], sums(rotated)), false)
  }
}
process.stdout.write(
  "Browser source parts accept complete numbered sets and refuse gaps, duplicates and wrong digests\n"
)
