// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type FileHolds, lookUp, LookupFailed, type Lookups, PathRefused } from "../src/FolderLookup.ts"

/**
 * This process's user, whose folders the lookup takes as the caller's own;
 * another user is any other id but root. Where the system has no users'
 * ids, the lookup reads no owner, and these tests do not run (below).
 */
const self = BigInt(process.geteuid?.() ?? 0)
const another = self + 1n

/** An entry of a stand-in file system: a folder of `mode` owned by `uid`, a regular file, or a link to `to`. */
type Entry =
  | {
    readonly kind: "folder"
    readonly mode: number
    readonly uid?: bigint
    /** Another path this folder is, as a file system that folds case reads two spellings as one. */
    readonly sameAs?: string
  }
  | { readonly kind: "file" }
  | { readonly kind: "link"; readonly to: Uint8Array | string; readonly uid?: bigint }

/**
 * The folder that holds a real entry of each kind, whose status a stand-in's
 * entry of that kind takes, with its own mode and owner: made before the
 * tests and removed after them.
 */
let made = ""
const real = (kind: Entry["kind"]) => join(made, kind)

/**
 * The calls of a file system that holds `entries`, by absolute path, the
 * root a folder of root's: what the lookup sees of folders it cannot make
 * on a real one, as another user's. A missing entry fails as the system's
 * `ENOENT`. Each entry's status is a real one of its kind, with the entry's
 * mode and owner in place of its own, and an inode of its path's own, or of
 * the path it is the same as.
 */
const files = (entries: Readonly<Record<string, Entry>>): Lookups => {
  const inodes = new Map<string, bigint>()
  const inodeOf = (path: string): bigint => {
    const entry = entries[path]
    const of = entry?.kind === "folder" && entry.sameAs !== undefined ? entry.sameAs : path
    const known = inodes.get(of) ?? BigInt(inodes.size + 1)
    inodes.set(of, known)
    return known
  }
  const at = (path: string) => {
    const entry = path === "/" ? ({ kind: "folder", mode: 0o755, uid: 0n } as const) : entries[path]
    return entry === undefined
      ? Promise.reject(Object.assign(new Error(`no ${path}`), { code: "ENOENT" }))
      : Promise.resolve(entry)
  }
  return {
    lstat: (path) =>
      at(path).then(async (entry) => {
        const info = await lstat(real(entry.kind), { bigint: true })
        const mode = entry.kind === "folder" ? entry.mode : entry.kind === "file" ? 0o644 : 0o777
        info.mode = (info.mode & ~0o7777n) | BigInt(mode)
        info.uid = ("uid" in entry ? entry.uid : undefined) ?? self
        info.ino = inodeOf(path)
        return info
      }),
    cwd: () => "/",
    readlink: (path) =>
      at(path).then((entry) =>
        entry.kind === "link"
          ? typeof entry.to === "string" ? new TextEncoder().encode(entry.to) : entry.to
          : Promise.reject(Object.assign(new Error(`not a link ${path}`), { code: "EINVAL" }))
      )
  }
}

const own = { kind: "folder", mode: 0o755 } as const

/** Both choices of what the file holds. */
const bothHolds: ReadonlyArray<FileHolds> = ["a secret", "no secret"]

// On a system with no users' ids, as Windows, the lookup reads no owner, and a link there needs a privilege.
describe.skipIf(process.platform === "win32" || process.geteuid === undefined)("FolderLookup.lookUp", () => {
  beforeAll(() => {
    made = mkdtempSync(join(tmpdir(), "xrio-lookup-"))
    mkdirSync(join(made, "folder"))
    writeFileSync(join(made, "file"), "")
    symlinkSync("folder", join(made, "link"))
  })
  afterAll(() => rmSync(made, { recursive: true, force: true }))

  it.effect("reaches a folder whose path only this user and root can change", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/home/me/.claude",
        files({ "/home": { ...own, uid: 0n }, "/home/me": own, "/home/me/.claude": own }),
        "a secret"
      )
      assert.deepStrictEqual(found, { reached: "/home/me/.claude", groupWritable: [] })
    }))

  it.effect("takes a sticky folder any user may write in, as /tmp, root's or this user's, and names it for neither choice", () =>
    Effect.gen(function*() {
      for (const holds of bothHolds) {
        for (const uid of [0n, self]) {
          const found = yield* lookUp(
            "/tmp/me",
            files({ "/tmp": { kind: "folder", mode: 0o1777, uid }, "/tmp/me": own }),
            holds
          )
          assert.deepStrictEqual(found, { reached: "/tmp/me", groupWritable: [] }, `${holds}, ${uid}`)
        }
      }
    }))

  it.effect("refuses a folder another user owns, a sticky one included, and every folder below it", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/srv/shared/me",
        files({ "/srv": own, "/srv/shared": { kind: "folder", mode: 0o1777, uid: another }, "/srv/shared/me": own }),
        "a secret"
      )
      assert.deepStrictEqual(found, { shared: "/srv/shared", who: "its owner" })
    }))

  it.effect("refuses a folder its group or any user may write in without the sticky bit", () =>
    Effect.gen(function*() {
      for (const [mode, who] of [[0o775, "its group"], [0o757, "anyone"]] as const) {
        const found = yield* lookUp(
          "/home/me",
          files({ "/home": { kind: "folder", mode }, "/home/me": own }),
          "a secret"
        )
        assert.deepStrictEqual(found, { shared: "/home", who })
      }
    }))

  it.effect("takes a folder its group may write in for a file that holds no secret, and names it; refuses the rest as for a secret", () =>
    Effect.gen(function*() {
      const entries = { "/home": { kind: "folder", mode: 0o775 }, "/home/me": { kind: "folder", mode: 0o770 } } as const
      assert.deepStrictEqual(yield* lookUp("/home/me", files(entries), "no secret"), {
        reached: "/home/me",
        groupWritable: ["/home", "/home/me"]
      })
      assert.deepStrictEqual(yield* lookUp("/home/me", files(entries), "a secret"), {
        shared: "/home",
        who: "its group"
      })
      const open = { "/srv": { kind: "folder", mode: 0o757 } } as const
      assert.deepStrictEqual(yield* lookUp("/srv", files(open), "no secret"), { shared: "/srv", who: "anyone" })
      const others = { "/srv": { kind: "folder", mode: 0o775, uid: another } } as const
      assert.deepStrictEqual(yield* lookUp("/srv", files(others), "no secret"), { shared: "/srv", who: "its owner" })
      const theirLink = { "/home": own, "/home/me": { kind: "link", to: "/home", uid: another } } as const
      assert.deepStrictEqual(yield* lookUp("/home/me", files(theirLink), "no secret"), {
        shared: "/home/me",
        who: "the link's owner"
      })
    }))

  it.effect("names a folder its group may write in once, by the spelling first reached, though two spellings reach it", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/Users/Alice/link",
        files({
          "/Users": own,
          "/Users/Alice": { kind: "folder", mode: 0o775 },
          "/Users/Alice/link": { kind: "link", to: "/Users/alice/skills" },
          "/Users/alice": { kind: "folder", mode: 0o775, sameAs: "/Users/Alice" },
          "/Users/alice/skills": own
        }),
        "no secret"
      )
      assert.deepStrictEqual(found, { reached: "/Users/alice/skills", groupWritable: ["/Users/Alice"] })
    }))

  it.effect("names a folder its group may write in once, though a link leads back through it", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/home/me/.claude",
        files({
          "/home": own,
          "/home/me": { kind: "folder", mode: 0o775 },
          "/home/me/.claude": { kind: "link", to: "/home/me/dotfiles/claude" },
          "/home/me/dotfiles": own,
          "/home/me/dotfiles/claude": own
        }),
        "no secret"
      )
      assert.deepStrictEqual(found, { reached: "/home/me/dotfiles/claude", groupWritable: ["/home/me"] })
    }))

  it.effect("refuses a link another user owns, who may change where it leads, even to a folder of this user's", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/home/me/.claude",
        files({
          "/home": own,
          "/home/me": own,
          "/home/me/.claude": { kind: "link", to: "/home/me/kept", uid: another },
          "/home/me/kept": own
        }),
        "a secret"
      )
      assert.deepStrictEqual(found, { shared: "/home/me/.claude", who: "the link's owner" })
    }))

  it.effect("follows a link as the system does, a relative one from its own folder and `..` after it from where it leads", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/home/me/skills/../kept",
        files({
          "/home": own,
          "/home/me": own,
          "/home/me/skills": { kind: "link", to: "../other/inner" },
          "/home/other": own,
          "/home/other/inner": own,
          "/home/other/kept": own
        }),
        "a secret"
      )
      assert.deepStrictEqual(found, { reached: "/home/other/kept", groupWritable: [] })
    }))

  it.effect("checks the folders a link leads through, and refuses one another user may change there", () =>
    Effect.gen(function*() {
      const found = yield* lookUp(
        "/home/me/.claude",
        files({
          "/home": own,
          "/home/me": own,
          "/home/me/.claude": { kind: "link", to: "/srv/open/claude" },
          "/srv": own,
          "/srv/open": { kind: "folder", mode: 0o777 },
          "/srv/open/claude": own
        }),
        "a secret"
      )
      assert.deepStrictEqual(found, { shared: "/srv/open", who: "anyone" })
    }))

  it.effect("gives up on a path that goes through more than 40 links, as Linux does, for either choice", () =>
    Effect.gen(function*() {
      for (const holds of bothHolds) {
        const error = yield* Effect.flip(lookUp("/loop", files({ "/loop": { kind: "link", to: "/loop" } }), holds))
        assert.deepStrictEqual(error, new PathRefused({ reason: "its path goes through too many symbolic links" }))
      }
    }))

  it.effect("refuses a link to a name that is not UTF-8 text, for either choice, so that no other name is followed", () =>
    Effect.gen(function*() {
      for (const holds of bothHolds) {
        const error = yield* Effect.flip(
          lookUp("/bad", files({ "/bad": { kind: "link", to: new Uint8Array([0x2f, 0xff]) } }), holds)
        )
        assert.deepStrictEqual(
          error,
          new PathRefused({ reason: "a link on its path leads to a name that is not UTF-8 text" })
        )
      }
    }))

  it.effect("gives the system's code for a folder that is missing, and its own words for one that is no folder", () =>
    Effect.gen(function*() {
      for (const holds of bothHolds) {
        const missing = yield* Effect.flip(lookUp("/gone/me", files({}), holds))
        assert.deepStrictEqual(missing, new LookupFailed({ code: "ENOENT" }))
        const file = yield* Effect.flip(lookUp("/notes/me", files({ "/notes": { kind: "file" } }), holds))
        assert.deepStrictEqual(file, new PathRefused({ reason: "a part of its path is not a folder" }))
      }
    }))
})
