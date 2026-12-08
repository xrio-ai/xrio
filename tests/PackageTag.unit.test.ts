// SPDX-License-Identifier: AGPL-3.0-only
import { it } from "@effect/vitest"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import semver from "semver"
import { assert } from "vitest"

const parser = fileURLToPath(new URL("../infra/release/package-tag.sh", import.meta.url))
const VersionPart = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9999 }))
const Year = Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 9999 }))
const Month = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))
const Day = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 28 }))
const padded = (number: number, digits: number) => String(number).padStart(digits, "0")

const nightlyVersion = (tag: string) => {
  const result = spawnSync("bash", [
    "-c",
    "source \"$1\"; if read_package_tag \"$2\"; then printf \"%s\" \"$npm_version\"; fi",
    "bash",
    parser,
    tag
  ], { encoding: "utf8" })
  assert.equal(result.status, 0, String(result.error ?? result.stderr))
  return result.stdout
}

it.prop(
  "nightly tags produce canonical npm versions",
  [VersionPart, VersionPart, VersionPart, Year, Month, Day],
  ([major, minor, patch, year, month, day]) => {
    const date = `${year}${padded(month, 2)}${padded(day, 2)}`
    const version = `${major}.${minor}.${patch}-next.${date}`
    assert.equal(nightlyVersion(`v${version}`), semver.valid(version))
    assert.equal(nightlyVersion(`v0${version}`), "")
  },
  { arbitrary: { runs: 15 } }
)

it.prop(
  "refuses numeric prerelease identifiers beginning with zero",
  [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 })), Month, Day],
  ([year, month, day]) => {
    const date = `${padded(year, 4)}${padded(month, 2)}${padded(day, 2)}`
    assert.equal(nightlyVersion(`v1.2.3-next.${date}`), "")
  },
  { arbitrary: { runs: 15 } }
)
