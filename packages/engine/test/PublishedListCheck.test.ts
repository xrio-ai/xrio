// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { checkedPublished, type PublishedOptions } from "../scripts/PublishedListCheck.ts"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"
import { makeTestKey, signedList, testKey } from "./ReleaseSigning.ts"

const version = "150.0.7800.12"
const at = `https://github.com/o/r/releases/download/browser-${version}/`

/** A build of `buildVersion`, as the list's writer gives one. */
const build = (buildVersion: string) => ({
  version: buildVersion,
  security: false,
  downloads: {
    "linux-x64": {
      url: `${at}xrio-browser-${buildVersion}-linux-x64.tar.xz`,
      sha256: "a".repeat(64),
      size: 1,
      executable: "chrome",
      build: "fedcba9876543210",
      personaSchema: 1
    }
  }
})

/** The list the branch serves before this release's. */
const branchList = { issuedAt: 1764000000000, builds: [build("150.0.7800.11")] }
/** This release's list: the branch's with its build added first, issued later, and `fields` over it. */
const releaseList = (fields: Readonly<Record<string, unknown>> = {}) => ({
  ...branchList,
  issuedAt: 1764900000000,
  builds: [build(version), ...branchList.builds],
  ...fields
})

const signed = (list: unknown, keys = [testKey]) => Buffer.from(signedList(list, keys))

/** The text `served` signs, as the list's writer wrote it; none where it is no such list. */
const textOf = (served: Uint8Array): Uint8Array => {
  try {
    const { list } = JSON.parse(Buffer.from(served).toString("utf8"))
    return typeof list === "string" ? Buffer.from(list, "utf8") : Buffer.alloc(0)
  } catch {
    return Buffer.alloc(0)
  }
}

/**
 * The check of `options`, the branch serving `branchList` and the release's
 * text the one `options.served` signs unless they give others: its
 * refusal's message, or "passed".
 */
const check = (options: Partial<PublishedOptions> & Pick<PublishedOptions, "served">) =>
  checkedPublished({
    unsigned: textOf(options.served),
    version,
    downloadsAt: at,
    branch: signed(branchList),
    ...options
  }).pipe(
    Effect.map(() => "passed"),
    Effect.catchTag("PublishedListRefused", (error) => Effect.succeed(error.message))
  )

const refuses = (why: string, options: Partial<PublishedOptions> & Pick<PublishedOptions, "served">) =>
  Effect.map(check(options), (found) => assert.include(found, why))

// Trusting the tests' own key, which signs each list.
const trustingTestKey = Layer.succeed(ReleaseKeys.Trusted, [testKey.trusted])

layer(Layer.merge(NodeServices.layer, trustingTestKey), { excludeTestServices: true })("PublishedListCheck", (it) => {
  it.effect("passes the release's list, newer than the branch's, or with no branch yet", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* check({ served: signed(releaseList()) }), "passed")
      // The first release, before the branch is made.
      const first = { issuedAt: 1764900000000, builds: [build(version)] }
      assert.strictEqual(yield* check({ served: signed(first), branch: undefined }), "passed")
      // Signed by another key besides one it trusts, as while one key replaces another.
      assert.strictEqual(yield* check({ served: signed(releaseList(), [makeTestKey(), testKey]) }), "passed")
      // The branch's own list, as when a release is published again: taken, and the branch left as it is.
      const same = signed(releaseList())
      assert.strictEqual(yield* check({ served: same, branch: same }), "passed")
    }))

  it.effect("refuses a list an Engine refuses: unsigned, signed by another key, or not a list", () =>
    Effect.gen(function*() {
      const unsigned = Buffer.from(ReleaseList.servedText(JSON.stringify(releaseList()), []))
      yield* refuses(
        "The release's list is refused, as an Engine refuses it: its signature is refused: it is not signed",
        {
          served: unsigned
        }
      )
      yield* refuses("it is signed by no key this release of xrio trusts", {
        served: signed(releaseList(), [makeTestKey()])
      })
      const notSigned = Buffer.from(JSON.stringify(releaseList()))
      yield* refuses("it is no signed release list", { served: notSigned })
      yield* refuses(
        `is ${ReleaseList.maxListBytes + 1} bytes long, past the ${ReleaseList.maxListBytes} an Engine reads`,
        {
          served: Buffer.concat([
            signed(releaseList()),
            Buffer.from(" ".repeat(ReleaseList.maxListBytes + 1 - signed(releaseList()).length))
          ])
        }
      )
    }))

  it.effect("refuses every list while this release trusts no key", () =>
    Effect.provideService(
      refuses("this release of xrio trusts no key to sign it yet", { served: signed(releaseList()) }),
      ReleaseKeys.Trusted,
      []
    ))

  it.effect("refuses a list that does not sign the text the writer wrote, byte for byte", () =>
    Effect.gen(function*() {
      const served = signed(releaseList())
      const text = textOf(served)
      const why = "does not sign, byte for byte, the text the list's writer wrote in its run"
      yield* refuses(why, { served, unsigned: Buffer.concat([text, Buffer.from("\n")]) })
      yield* refuses(why, { served, unsigned: textOf(signed(releaseList({ issuedAt: 1764900000001 }))) })
    }))

  it.effect("refuses a list whose newest build is not the release's version", () =>
    Effect.gen(function*() {
      yield* refuses(`gives 150.0.7800.13 as its newest build, not ${version}, the version of the release's tag`, {
        served: signed(releaseList({ builds: [build("150.0.7800.13"), ...branchList.builds] }))
      })
      // The list of the release published before, published again under this release's tag.
      yield* refuses(`gives 150.0.7800.11 as its newest build, not ${version}`, {
        served: signed({ ...branchList, issuedAt: 1764900000000 })
      })
      yield* refuses(`gives no build as its newest build, not ${version}`, {
        served: signed({ issuedAt: 1764900000000, builds: [] })
      })
    }))

  it.effect("refuses a list whose newest build names a file outside the release's own folder", () =>
    Effect.gen(function*() {
      const why = "not a file of"
      // The list of browser-150.0.7800.12 carried over to the release of its rebuild, browser-150.0.7800.12-2.
      yield* refuses(`gives its newest build a file at ${at}xrio-browser-${version}-linux-x64.tar.xz, ${why} `, {
        served: signed(releaseList()),
        downloadsAt: `https://github.com/o/r/releases/download/browser-${version}-2/`
      })
      const newest = build(version)
      const withDownload = (download: Readonly<Record<string, unknown>>) =>
        signed(releaseList({ builds: [{ ...newest, downloads: { "linux-x64": download } }] }))
      const download = newest.downloads["linux-x64"]
      yield* refuses(why, { served: withDownload({ ...download, url: `${at}nested/archive.tar.xz` }) })
      yield* refuses(why, { served: withDownload({ ...download, url: at }) })
      yield* refuses(
        `gives its newest build a file at https://github.com/o/r/releases/download/other/database.mmdb.gz`,
        {
          served: signed(releaseList({
            builds: [{
              ...newest,
              locationDatabase: {
                url: "https://github.com/o/r/releases/download/other/database.mmdb.gz",
                sha256: "b".repeat(64),
                size: 1,
                buildEpoch: 1
              }
            }]
          }))
        }
      )
      assert.strictEqual(
        yield* check({
          served: signed(releaseList({
            builds: [{
              ...newest,
              locationDatabase: { url: `${at}database.mmdb.gz`, sha256: "b".repeat(64), size: 1, buildEpoch: 1 }
            }]
          }))
        }),
        "passed"
      )
      yield* refuses("gives its newest build no download", {
        served: signed(releaseList({ builds: [{ ...newest, downloads: {} }] }))
      })
      yield* refuses("The release's folder cannot be used", { served: signed(releaseList()), downloadsAt: "not a URL" })
    }))

  it.effect("refuses a list an Engine that kept the branch's list refuses", () =>
    Effect.gen(function*() {
      yield* refuses(
        "An Engine that kept the list the branch serves now refuses it: it was issued at 2025-11-24T16:00:00.000Z, "
          + "before the list issued at 2025-12-05T02:00:00.000Z",
        { served: signed(releaseList({ issuedAt: 1764000000000 })), branch: signed(releaseList()) }
      )
      // Issued at once: an Engine keeps the list whose signed text has the greater SHA-256.
      const atOnce = (note: number) => releaseList({ issuedAt: branchList.issuedAt, note })
      const branchDigest = createHash("sha256").update(JSON.stringify(branchList)).digest("hex")
      const digestOf = (note: number) => createHash("sha256").update(JSON.stringify(atOnce(note))).digest("hex")
      const lesser = Array.from({ length: 64 }, (_, n) => n).find((n) => digestOf(n) < branchDigest)
      const greater = Array.from({ length: 64 }, (_, n) => n).find((n) => digestOf(n) > branchDigest)
      assert.isDefined(lesser)
      assert.isDefined(greater)
      yield* refuses("it was issued at 2025-11-24T16:00:00.000Z, as was another list read here earlier", {
        served: signed(atOnce(lesser ?? 0))
      })
      assert.strictEqual(yield* check({ served: signed(atOnce(greater ?? 0)) }), "passed")
    }))

  it.effect("refuses where the branch's list is one an Engine refuses, saying what a person does", () =>
    Effect.gen(function*() {
      // As after the signing key was replaced with no list signed by both: the branch's key is not this release's.
      yield* refuses("a person sets the branch by hand or removes it, and runs the workflow again", {
        served: signed(releaseList()),
        branch: signed(branchList, [makeTestKey()])
      })
      yield* refuses("The list the branch serves now is refused, as an Engine refuses it: its signature is refused", {
        served: signed(releaseList()),
        branch: signed(branchList, [makeTestKey()])
      })
      yield* refuses("The list the branch serves now is refused", {
        served: signed(releaseList()),
        branch: Buffer.from("not JSON")
      })
    }))
})
