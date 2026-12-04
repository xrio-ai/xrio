// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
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
      { type: "A", inheritOnly: false, passedOnWhole: true, rights: 0x20000, trustee: "OW" },
      { type: "A", inheritOnly: false, passedOnWhole: true, rights: 0x1f01ff, trustee: "SY" },
      { type: "A", inheritOnly: false, passedOnWhole: true, rights: 0x1f01ff, trustee: user }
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

/** The two-letter rights the parser knows, by the masks they stand for. */
const rightMasks = {
  GA: 0x10000000,
  GR: 0x80000000,
  GW: 0x40000000,
  GX: 0x20000000,
  RC: 0x00020000,
  SD: 0x00010000,
  WD: 0x00040000,
  WO: 0x00080000,
  FA: 0x001f01ff,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200a0,
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100
} as const

/** An entry as a list writes it: a type, flags, rights by name or as a mask, and a trustee. */
const WrittenEntry = Schema.Struct({
  type: Schema.Literals(["A", "D", "XA", "XD"]),
  flags: Schema.Array(Schema.Literals(["OI", "CI", "NP", "IO", "ID"])).check(Schema.isMaxLength(5)),
  rights: Schema.Array(
    Schema.Literals([
      "GA",
      "GR",
      "GW",
      "GX",
      "RC",
      "SD",
      "WD",
      "WO",
      "FA",
      "FR",
      "FW",
      "FX",
      "CC",
      "DC",
      "LC",
      "SW",
      "RP",
      "WP",
      "DT",
      "LO",
      "CR"
    ])
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(3)
  ),
  asMask: Schema.Boolean,
  trustee: Schema.Literals(["SY", "OW", "CO", "CG", "BA", "BU", "WD", "LA", user, "S-1-5-21-1-2-3-1002"])
})

/** The mask `rights` stand for together. */
const maskOf = (rights: ReadonlyArray<keyof typeof rightMasks>) =>
  rights.reduce((mask, name) => (mask | rightMasks[name]) >>> 0, 0)

/** `entry` as a list writes it, with `rightsText` in place of its rights where given. */
const writeEntry = (entry: typeof WrittenEntry.Type, rightsText?: string) =>
  `(${entry.type};${entry.flags.join("")};${
    rightsText ?? (entry.asMask ? `0x${maskOf(entry.rights).toString(16)}` : entry.rights.join(""))
  };;;${entry.trustee})`

const Lists = Arbitrary.all({
  control: Arbitrary.schema(Schema.Literals(["", "P", "AI", "PAI", "AR"])),
  entries: Arbitrary.array(Arbitrary.schema(WrittenEntry), { maxLength: 6 })
})

describe("AccessList.parse, for every list", () => {
  it.prop(
    "reads back every entry of a list written of known types, flags, rights and trustees",
    [Lists],
    ([{ control, entries }]) => {
      const text = `D:${control}${entries.map((entry) => writeEntry(entry)).join("")}`
      assert.deepStrictEqual(
        AccessList.parse(text)?.entries,
        entries.map((entry) => ({
          type: entry.type,
          inheritOnly: entry.flags.includes("IO"),
          passedOnWhole: entry.flags.includes("OI") && entry.flags.includes("CI") && !entry.flags.includes("NP"),
          rights: maskOf(entry.rights),
          trustee: entry.trustee
        })),
        text
      )
    },
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "reads nothing of a list with one type, flag or right it does not know, wherever it is",
    [
      Lists,
      Arbitrary.schema(WrittenEntry),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
      Arbitrary.schema(Schema.Literals(["type", "flag", "right"]))
    ],
    ([{ control, entries }, odd, at, what]) => {
      const unknown = what === "type"
        ? writeEntry({ ...odd, type: "A" }).replace("(A;", "(OA;")
        : what === "flag"
        ? writeEntry({ ...odd, flags: [] }).replace(/^\(([A-Z]+);;/u, "($1;SA;")
        : writeEntry(odd, `${odd.rights.join("")}KA`)
      const written = entries.map((entry) => writeEntry(entry))
      written.splice(Math.min(at, written.length), 0, unknown)
      const text = `D:${control}${written.join("")}`
      assert.isUndefined(AccessList.parse(text), text)
    },
    { arbitrary: { runs: 500 } }
  )

  it.prop(
    "gives a list or nothing for any text of a list's own characters, and never throws",
    [
      Arbitrary.schema(
        Schema.Array(
          Schema.Literals(["D:", "P", "AI", "(", ")", ";", "A", "D", "OI", "CI", "IO", "FA", "0x1f", "SY", "S-1-5-"])
        )
          .check(Schema.isMaxLength(30))
      ),
      Arbitrary.schema(Schema.Boolean)
    ],
    ([parts, prefixed]) => {
      const text = `${prefixed ? "D:" : ""}${parts.join("")}`
      const list = AccessList.parse(text)
      assert.isTrue(list === undefined || list.entries === undefined || Array.isArray(list.entries), text)
    },
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "takes the list it sets for any user for one private to that user, and the owner kept out",
    [Arbitrary.schema(
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 }))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(5)
      )
    )],
    ([parts]) => {
      const identifier = `S-1-5-21-${parts.join("-")}`
      const list = AccessList.parse(AccessList.privateList(identifier))
      assert.isDefined(list)
      assert.isUndefined(list === undefined ? "none" : AccessList.problemOf(list, identifier))
      assert.isTrue(list !== undefined && AccessList.keepsOwnerOut(list))
    }
  )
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
    const list = parsed(
      `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;LA)(A;;FA;;;S-1-5-32-544)(A;;FA;;;${user})(A;;RC;;;OW)`
    )
    assert.isUndefined(AccessList.problemOf(list, user))
  })

  it("refuses a grant to anyone else, naming whom, by what it lets them do", () => {
    const reading = parsed(`D:(A;;FA;;;${user})(A;;FR;;;BU)(A;;RC;;;OW)`)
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
    const list = parsed(`D:P(A;OICI;FA;;;${user})(A;OICIIO;FR;;;AU)(A;OICI;RC;;;OW)`)
    assert.include(AccessList.problemOf(list, user), "S-1-5-11 (Authenticated Users)")
  })

  it("passes over a grant to the creator of what a folder will hold, and entries that deny", () => {
    const list = parsed(`D:(D;;FA;;;WD)(A;OICIIO;GA;;;CO)(A;OICI;FA;;;${user})(A;OICI;RC;;;OW)`)
    assert.isUndefined(AccessList.problemOf(list, user))
    // On the folder itself, a creator's grant names no one this module can tell, so it is refused.
    assert.isDefined(AccessList.problemOf(parsed(`D:(A;;FA;;;CO)(A;;RC;;;OW)`), user))
  })

  it("refuses a grant to the creator's group, which Windows passes on as a group of other accounts", () => {
    const list = parsed(`D:(A;OICIIO;FR;;;CG)(A;OICI;FA;;;${user})(A;OICI;RC;;;OW)`)
    assert.strictEqual(
      AccessList.problemOf(list, user),
      "other users may read it (its access list lets S-1-3-1 read it)"
    )
  })

  it("refuses a list that leaves an owner it cannot see its rights, unless it is about to set its own", () => {
    const list = parsed(`D:P(A;;FA;;;${user})(A;;FA;;;SY)`)
    assert.strictEqual(
      AccessList.problemOf(list, user),
      "its owner, which xrio does not read, may change its access list, since no OWNER RIGHTS entry keeps it out"
    )
    assert.isUndefined(AccessList.problemOf(list, user, { ownerMayChange: true }))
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

  it("keeps the owner out only by an entry that holds for the entry itself", () => {
    assert.isFalse(AccessList.keepsOwnerOut(parsed(`D:(A;OICIIO;RC;;;OW)(A;;FA;;;${user})`)))
    assert.isTrue(AccessList.keepsOwnerOut(parsed(`D:AI(A;ID;RC;;;OW)(A;ID;FA;;;${user})`)))
    assert.isFalse(AccessList.keepsOwnerOut({ entries: undefined }))
  })
})

describe("AccessList.printedList", () => {
  it("takes an entry's list from a line cacls printed, quotes of a condition within it included", () => {
    assert.deepStrictEqual(
      AccessList.printedList(`D:\\x\\cond "D:AI(XA;;FR;;;WD;(@USER.Department == "x"))(A;;FA;;;LA)"`),
      { path: "D:\\x\\cond", text: `D:AI(XA;;FR;;;WD;(@USER.Department == "x"))(A;;FA;;;LA)` }
    )
    assert.deepStrictEqual(AccessList.printedList(`C:\\a b\\c "D:PAI(A;;FA;;;SY)"  `), {
      path: "C:\\a b\\c",
      text: "D:PAI(A;;FA;;;SY)"
    })
    assert.isUndefined(AccessList.printedList("Successfully processed 1 files"))
    assert.isUndefined(AccessList.printedList(`C:\\a ""`))
  })
})

describe("AccessList.passOnProblem", () => {
  it("takes a folder for one that makes what it holds private only where OWNER RIGHTS reaches all of it", () => {
    assert.isUndefined(AccessList.passOnProblem(parsed(AccessList.privateList(user))))
    for (const owner of ["(A;;RC;;;OW)", "(A;OI;RC;;;OW)", "(A;CI;RC;;;OW)", "(A;OICINP;RC;;;OW)"]) {
      const list = parsed(`D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)${owner}`)
      assert.isDefined(AccessList.passOnProblem(list), owner)
    }
  })
})

/** Runs Windows' own `icacls` with `args`, as a user would, to give an entry a list the module did not set. */
const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

/** Runs `use` with a new folder of the user's temporary folder, removed after. */
const withFolder = <A, E>(use: (folder: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "access-list-"))),
    use,
    (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )

describe.runIf(process.platform === "win32")("AccessList on Windows", () => {
  it.effect("makes a folder's own list private, and refuses, as it leaves it, an entry within with grants of its own", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        const inner = join(folder, "cache")
        mkdirSync(inner, { recursive: true })
        writeFileSync(join(folder, "key"), "x")
        writeFileSync(join(inner, "page"), "x")
        icacls(folder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        icacls(join(folder, "key"), "/grant", "*S-1-5-11:(R)")
        assert.include(yield* AccessList.folderProblem(folder), "S-1-5-32-545 (Users)")
        yield* AccessList.makePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder, { within: false }))
        assert.isUndefined(yield* AccessList.privacyProblem(join(inner, "page")))
        // The key's own grant is left, and named.
        assert.include(yield* AccessList.privacyProblem(join(folder, "key")), "S-1-5-11 (Authenticated Users)")
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.include(refused.reason, `${join(folder, "key")} within it: other users may read it`)
        assert.include(refused.reason, "icacls /reset")
        yield* AccessList.resetToFolder(join(folder, "key"))
        yield* AccessList.ensurePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder))
      })
    ))

  it.effect("judges each entry within a folder in one run, none in an empty one, and refuses a junction unread", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        yield* AccessList.makePrivate(parent)
        assert.isUndefined(yield* AccessList.problemWithin(parent))
        mkdirSync(join(parent, "a b"))
        writeFileSync(join(parent, "a b", "c"), "x")
        writeFileSync(join(parent, "d"), "x")
        assert.isUndefined(yield* AccessList.problemWithin(parent))
        icacls(join(parent, "a b", "c"), "/grant", "*S-1-5-32-545:(R)")
        assert.strictEqual(
          yield* AccessList.problemWithin(parent),
          `${
            join(parent, "a b", "c")
          } within it: other users may read it (its access list lets S-1-5-32-545 (Users) read it)`
        )
        rmSync(join(parent, "a b"), { recursive: true })
        const outside = mkdtempSync(join(tmpdir(), "access-list-outside-"))
        try {
          symlinkSync(outside, join(parent, "link"), "junction")
          assert.include(yield* AccessList.problemWithin(parent), "is a link or a junction")
        } finally {
          rmSync(join(parent, "link"), { force: true })
          rmSync(outside, { recursive: true, force: true })
        }
      })
    ))

  it.effect(
    "reads a listing of more than a megabyte, ending at the first entry not private",
    () =>
      withFolder((parent) =>
        Effect.gen(function*() {
          yield* AccessList.makePrivate(parent)
          const long = "x".repeat(120)
          for (let index = 0; index < 8_000; index++) writeFileSync(join(parent, `${long}${index}`), "")
          assert.isUndefined(yield* AccessList.problemWithin(parent))
          icacls(join(parent, `${long}7999`), "/grant", "*S-1-5-32-545:(R)")
          assert.include(yield* AccessList.problemWithin(parent), `${long}7999 within it`)
        })
      ),
    120_000
  )

  it.effect("refuses a write-ahead log with a grant of its own when the state directory is checked, and leaves it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        yield* AccessList.ensurePrivate(folder)
        const inner = join(folder, "cache")
        mkdirSync(inner)
        // What the folder passes on keeps the one within it private, so its own list is left as it is.
        yield* AccessList.ensurePrivate(inner)
        const log = join(folder, "engine.db-wal")
        writeFileSync(log, "")
        icacls(log, "/grant", "*S-1-1-0:(R)")
        yield* AccessList.ensurePrivate(folder, { within: false })
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.include(refused.reason, `${log} within it`)
        assert.include(yield* AccessList.privacyProblem(log), "S-1-1-0 (Everyone)")
      })
    ))

  it.effect("makes a folder private again whose OWNER RIGHTS entry is not passed on to all it holds", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        const identifier = yield* AccessList.user
        icacls(folder, "/inheritance:r", "/grant:r", `*${identifier}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-3-4:(RC)")
        assert.include(yield* AccessList.folderProblem(folder), "passes on no OWNER RIGHTS entry")
        yield* AccessList.ensurePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder))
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
        yield* AccessList.resetToFolder(file)
        assert.isUndefined(yield* AccessList.privacyProblem(file))
      })
    ))

  it.effect("refuses a file whose own list leaves its owner its rights, though it names no one else", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        yield* AccessList.makePrivate(parent)
        const file = join(parent, "key")
        writeFileSync(file, "x")
        icacls(file, "/inheritance:r", "/grant:r", `*${yield* AccessList.user}:F`, "*S-1-5-18:F")
        assert.include(yield* AccessList.privacyProblem(file), "no OWNER RIGHTS entry keeps it out")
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
