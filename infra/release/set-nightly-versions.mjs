// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { releaseGroup } from "./fixed-group.mjs"

const [version] = process.argv.slice(2)
if (!/^\d+\.\d+\.\d+-next\.\d{8}$/u.test(version ?? "")) {
  process.stderr.write("Expected a nightly package version\n")
  process.exit(1)
}

const inGroup = releaseGroup(JSON.parse(readFileSync(".changeset/config.json", "utf8")))
if (inGroup === undefined) {
  process.stderr.write("The Changesets configuration has no fixed group for xrio-dev\n")
  process.exit(1)
}

const paths = ["apps", "packages"].flatMap((folder) =>
  readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) =>
    `${folder}/${entry.name}/package.json`
  ).filter((file) => existsSync(file))
)
for (const file of paths) {
  const manifest = JSON.parse(readFileSync(file, "utf8"))
  if (!inGroup(manifest.name)) continue
  manifest.version = version
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n")
}
