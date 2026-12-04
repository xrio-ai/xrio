// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as AccessList from "../src/AccessList.ts"

/** A user's security identifier, of the form Windows gives a local account's. */
const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** `text`, which the test knows to be a list, parsed. */
const parsed = (text: string) => {
  const list = AccessList.parse(text)
  assert.isDefined(list, text)
  return list ?? { entries: [] }
}

describe("AccessList.parse", () => {
  it("reads the lists a hosted Windows runner gave, its folders' and its files'", () => {
    const folder = parsed(`D:PAI(A;OICI;RC;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;${user})`)
    assert.deepStrictEqual(folder.entries, [
      { type: "A", inheritOnly: false, rights: 0x20000, trustee: "OW" },
      { type: "A", inheritOnly: false, rights: 0x1f01ff, trustee: "SY" },
      { type: "A", inheritOnly: false, rights: 0x1f01ff, trustee: user }
    ])
    // A drive's root, whose folder rights `icacls` writes by the directory service's names, `LC` and `DC`.
    const root = parsed(
      "D:(A;;0x1200a9;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;CI;LC;;;BU)(A;CIIO;DC;;;BU)"
    )
    assert.deepStrictEqual(root.entries?.slice(4).map((entry) => [entry.rights, entry.inheritOnly]), [
      [0x4, false],
      [0x2, true]
    ])
    const file = parsed(`D:AI(D;;0x100116;;;WD)(A;;FR;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;${user})`)
    assert.deepStrictEqual(file.entries?.map((entry) => entry.type), ["D", "A", "A", "A"])
  })

  it("reads a list that is no list at all as one that lets anyone do anything", () => {
    assert.deepStrictEqual(AccessList.parse("D:NO_ACCESS_CONTROL"), { entries: undefined })
  })

  it("reads an entry with a condition, whose parentheses are its own", () => {
    const list = parsed(`D:(XA;;FR;;;WD;(@User.Department == "x"))(A;;FA;;;${user})`)
    assert.deepStrictEqual(list.entries?.map((entry) => entry.trustee), ["WD", user])
  })

  it("reads nothing it does not know, so that no entry is taken for less than it gives", () => {
    for (
      const text of [
        "",
        "O:BAD:(A;;FA;;;SY)",
        "D:(A;;FA;;;SY",
        "D:(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;;WD)",
        "D:(AU;SA;FA;;;WD)",
        "D:(A;XX;FA;;;WD)",
        "D:(A;;KA;;;WD)",
        "D:(A;;FA;;;)",
        "D:Q(A;;FA;;;SY)",
        "D:(A;;FA;;;SY)x"
      ]
    ) {
      assert.isUndefined(AccessList.parse(text), text)
    }
  })
})

describe("AccessList.problemOf", () => {
  it("takes the list it sets for a folder, and what a file in it gets, for private", () => {
    const list = parsed(AccessList.privateList(user))
    assert.isUndefined(AccessList.problemOf(list, user))
    assert.isTrue(AccessList.keepsOwnerOut(list))
    const inherited = parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.isUndefined(AccessList.problemOf(inherited, user))
  })

  it("takes a grant to the administrators, or to the machine's administrator account, for none", () => {
    const list = parsed(`D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)(A;;FA;;;S-1-5-32-544)(A;;FA;;;${user})`)
    assert.isUndefined(AccessList.problemOf(list, user))
    assert.isFalse(AccessList.keepsOwnerOut(list))
  })

  it("refuses a grant to anyone else, naming whom, by what it lets them do", () => {
    const reading = parsed(`D:(A;;FA;;;${user})(A;;FR;;;BU)`)
    assert.strictEqual(
      AccessList.problemOf(reading, user),
      "other users may read it (its access list lets S-1-5-32-545 (Users) read it)"
    )
    assert.isUndefined(AccessList.problemOf(reading, user, { othersMayRead: true }))
    const changing = parsed(`D:(A;;FA;;;${user})(A;;0x2;;;S-1-5-21-1-2-3-1002)(A;;FW;;;WD)`)
    assert.strictEqual(
      AccessList.problemOf(changing, user, { othersMayRead: true }),
      "others may change it (its access list lets S-1-5-21-1-2-3-1002, S-1-1-0 (Everyone) change it)"
    )
  })

  it("refuses a grant passed on to what a folder will hold, as one on the folder itself", () => {
    const list = parsed(`D:P(A;OICI;FA;;;${user})(A;OICIIO;FR;;;AU)`)
    assert.include(AccessList.problemOf(list, user), "S-1-5-11 (Authenticated Users)")
  })

  it("passes over a creator's grant passed on alone, and entries that deny", () => {
    const list = parsed(`D:(D;;FA;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;${user})`)
    assert.isUndefined(AccessList.problemOf(list, user))
    // On the folder itself, a creator's grant names no one this module can tell, so it is refused.
    assert.isDefined(AccessList.problemOf(parsed("D:(A;;FA;;;CO)"), user))
  })

  it("refuses an owner given more than reading the list, and an entry with no list", () => {
    assert.strictEqual(
      AccessList.problemOf(parsed(`D:(A;;FA;;;${user})(A;OICI;WD;;;OW)`), user),
      "others may change it (its access list lets its owner change it)"
    )
    assert.strictEqual(
      AccessList.problemOf({ entries: undefined }, user),
      "it has no access list, so anyone may read or change it"
    )
  })

  it("keeps the owner out only by an entry that holds for the folder itself", () => {
    assert.isFalse(AccessList.keepsOwnerOut(parsed(`D:(A;OICIIO;RC;;;OW)(A;;FA;;;${user})`)))
    assert.isFalse(AccessList.keepsOwnerOut({ entries: undefined }))
  })
})

/** Runs `icacls` with `args`, as a user would, to give an entry a list the module did not set. */
const icacls = (...args: Array<string>) => execFileSync("icacls.exe", args, { windowsHide: true, stdio: "ignore" })

/** Runs `use` with a new folder of the user's temporary folder, removed after. */
const withFolder = <A, E>(use: (folder: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "access-list-"))),
    use,
    (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )

describe.runIf(process.platform === "win32")("AccessList on Windows", () => {
  it.effect("makes a folder private, and what it holds with it, whatever it had", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        writeFileSync(join(folder, "key"), "x")
        icacls(folder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        assert.include(yield* AccessList.privacyProblem(folder), "S-1-5-32-545 (Users)")
        yield* AccessList.makePrivate(folder)
        const list = yield* AccessList.read(folder)
        assert.isUndefined(AccessList.problemOf(list, yield* AccessList.user))
        assert.isTrue(AccessList.keepsOwnerOut(list))
        assert.isUndefined(yield* AccessList.privacyProblem(join(folder, "key")))
      })
    ))

  it.effect("sets a private folder's list again only where it is not private", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        yield* AccessList.ensurePrivate(folder)
        const inner = join(folder, "cache")
        mkdirSync(inner)
        // What the folder passes on keeps the one within it private, so its own list is left as it is.
        yield* AccessList.ensurePrivate(inner)
        const list = yield* AccessList.read(inner)
        assert.isTrue(list.entries?.every((entry) => entry.type === "A") ?? false)
        icacls(inner, "/grant", "*S-1-1-0:(R)")
        yield* AccessList.ensurePrivate(inner)
        assert.isUndefined(yield* AccessList.privacyProblem(inner))
      })
    ))

  it.effect("takes a file's own grants away, leaving what its folder passes on", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        yield* AccessList.makePrivate(parent)
        const file = join(parent, "engine.db")
        writeFileSync(file, "")
        icacls(file, "/grant", "*S-1-5-11:(R)")
        assert.strictEqual(
          yield* AccessList.privacyProblem(file),
          "other users may read it (its access list lets S-1-5-11 (Authenticated Users) read it)"
        )
        yield* AccessList.inheritOnly(file)
        assert.isUndefined(yield* AccessList.privacyProblem(file))
      })
    ))

  it.effect("fails, naming the entry, where there is none", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const missing = join(parent, "missing")
        const error = yield* Effect.flip(AccessList.read(missing))
        assert.strictEqual(error.path, missing)
      })
    ))
})
