// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs"
import { join } from "node:path"
import semver from "semver"
import { assert, describe, it } from "vitest"
import { readManifest, root, workspace } from "../infra/packages/Workspace.ts"

/** The Node range the workspace's own manifest declares. */
const range = readManifest(root).engines?.node ?? ""

/**
 * Node's releases whose `JSON.parse`, once it has read an object with a key
 * that is a backslash, reads a later key of one escaped character in the same
 * place, as `"\n"`, as a backslash too: each was run with the check of
 * apps/xrio/test/Output.test.ts that holds it. Node fixed it in 24.22.1 and
 * 26.12.1, by "deps: V8: backport 93cd21e8254b" ("skip fast transition path
 * for escaped keys") in each one's release notes; 25.9.0, the 25 line's last
 * release, has no such fix.
 */
const misreadingEscapedKeys = [
  "24.15.0",
  "24.16.0",
  "24.18.1",
  "24.20.0",
  "24.21.0",
  "24.22.0",
  "25.9.0",
  "26.0.0",
  "26.5.0",
  "26.9.0",
  "26.10.0",
  "26.11.0",
  "26.11.1",
  "26.12.0"
]

/** Releases with the fix, each run with the same two parses. */
const fixed = ["24.22.1", "24.22.2", "24.22.3", "24.23.0", "26.12.1", "26.13.0", "26.13.1", "26.14.0"]

describe("the Node range the manifests declare", () => {
  it("is one range, written alike in each workspace package that declares one, the published packages and xrio's among them", () => {
    const manifests = [
      ["package.json", readManifest(root)] as const,
      ...workspace().map(({ folder, manifest }) => [`${folder}/package.json`, manifest] as const)
    ]
    const declared = manifests.flatMap(([path, manifest]) => {
      const node = manifest.engines?.node
      return node === undefined ? [] : [[path, node] as const]
    })
    assert.includeMembers(
      declared.map(([path]) => path),
      // xrio's, which the command reads to refuse a release outside it as it starts.
      ["package.json", "apps/xrio/package.json", "packages/contract/package.json", "packages/sdk/package.json"]
    )
    assert.deepStrictEqual(declared, declared.map(([path]) => [path, range] as const))
  })

  it("takes in no release whose JSON.parse misreads an escaped key, and each release with the fix", () => {
    assert.isNotNull(semver.validRange(range), range)
    assert.deepStrictEqual(misreadingEscapedKeys.filter((version) => semver.satisfies(version, range)), [])
    assert.deepStrictEqual(fixed.filter((version) => !semver.satisfies(version, range)), [])
    // The 25 line ended without the fix, so none of its releases is taken in, not only the one listed.
    assert.isFalse(semver.intersects(range, "25.x"), range)
  })

  it("is the range the README's requirements name", () => {
    assert.include(readFileSync(join(root, "README.md"), "utf8"), `Node \`${range}\`, the range`)
  })

  // The xrio image's users run its Node, so that one is held as the runner's
  // is; and it is the runner's, on which the tests pass.
  it.each(["infra/ci-runner/Dockerfile", "infra/image/Dockerfile"])("takes in the Node of %s", (path) => {
    const version = nodeVersionOf(path)
    assert.isDefined(version, "the image's NODE_VERSION")
    assert.isTrue(semver.satisfies(version ?? "", range), `${version} in ${range}`)
  })

  it("is the Node of the xrio image the Node of CI's runner image", () => {
    assert.strictEqual(nodeVersionOf("infra/image/Dockerfile"), nodeVersionOf("infra/ci-runner/Dockerfile"))
  })
})

/** The Node version the Dockerfile at `path` names in its NODE_VERSION. */
function nodeVersionOf(path: string): string | undefined {
  return /^ARG NODE_VERSION=(\S+)$/m.exec(readFileSync(join(root, path), "utf8"))?.[1]
}
