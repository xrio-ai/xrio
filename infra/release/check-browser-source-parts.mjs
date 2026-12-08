// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

/** Whether the release's uploaded assets match every numbered source part in its checksums. */
export const sourcePartsMatch = (version, assets, sums) => {
  const prefix = "xrio-browser-" + version + ".source.tar.xz.part"
  const parts = assets.filter(({ name }) => name.startsWith(prefix))
  const partSums = sums.trimEnd().split("\n").flatMap((line) => {
    const match = /^([0-9a-f]{64}) [ *]([^\s]+)$/u.exec(line)
    return match?.[2].startsWith(prefix) ? [[match[2], match[1]]] : []
  })
  if (parts.length === 0 || parts.length !== partSums.length) return false
  const checksums = new Map(partSums)
  for (let index = 1; index <= parts.length; index++) {
    const name = prefix + index
    const matches = parts.filter((asset) => asset.name === name)
    if (matches.length !== 1 || !checksums.has(name)) return false
    const [asset] = matches
    if (
      asset.digest !== "sha256:" + checksums.get(name) ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size >= 2147483648
    ) return false
  }
  return true
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, release, sums] = process.argv.slice(2)
  const { assets } = JSON.parse(readFileSync(release, "utf8"))
  if (!sourcePartsMatch(version, assets, readFileSync(sums, "utf8"))) process.exitCode = 1
}
