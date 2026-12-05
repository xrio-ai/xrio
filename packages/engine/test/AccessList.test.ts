// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { execFileSync, spawn } from "node:child_process"
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as FolderOwner from "../src/FolderOwner.ts"

/** A user's security identifier, of the form Windows gives a local account's. */
const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** `text`, which the test knows to be a list, parsed. */
const parsed = (text: string) => {
  const list = AccessList.parse(text)
  assert.isDefined(list, text)
  return list ?? { entries: [], protected: false }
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
    assert.deepStrictEqual(AccessList.parse("D:NO_ACCESS_CONTROL"), { entries: undefined, protected: false })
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

  it("refuses a list that leaves an owner other than this user its rights, unless it is about to set its own", () => {
    const list = parsed(`D:P(A;;FA;;;${user})(A;;FA;;;SY)`)
    assert.strictEqual(
      AccessList.problemOf(list, user),
      "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
    )
    assert.isUndefined(AccessList.problemOf(list, user, { ownerMayChange: true }))
  })

  it("refuses an owner given more than reading the list, and an entry with no list", () => {
    assert.strictEqual(
      AccessList.problemOf(parsed(`D:(A;;FA;;;${user})(A;OICI;WD;;;OW)`), user),
      "others may change it (its access list lets its owner change it)"
    )
    assert.strictEqual(
      AccessList.problemOf({ entries: undefined, protected: false }, user),
      "it has no access list, so anyone may read or change it"
    )
  })

  it("keeps the owner out only by an entry that holds for the entry itself", () => {
    assert.isFalse(AccessList.keepsOwnerOut(parsed(`D:(A;OICIIO;RC;;;OW)(A;;FA;;;${user})`)))
    assert.isTrue(AccessList.keepsOwnerOut(parsed(`D:AI(A;ID;RC;;;OW)(A;ID;FA;;;${user})`)))
    assert.isFalse(AccessList.keepsOwnerOut({ entries: undefined, protected: false }))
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

/** Text of `parts`, joined, at least `minimum` of them. */
const textOf = (parts: ReadonlyArray<string>, minimum: number) =>
  Arbitrary.schema(Schema.Array(Schema.Literals(parts)).check(Schema.isMinLength(minimum), Schema.isMaxLength(12)))
    .pipe(
      Arbitrary.map((chosen) => chosen.join(""))
    )

/** A path as `cacls` prints one: any name Windows allows, which holds no quote, spaces and drive letters among them. */
const PrintedPath = textOf(["C:", "D:", "\\", "a", "é", " ", "x y", "(", ")", ";", "'", "."], 1)

/** A list's text: its quotes within, a condition's, and a space before a quote among them. */
const PrintedText = textOf(["D:", "AI", "(", ")", ";", "A", "FA", "SY", "\"", " \"", "x", " ", "=="], 1)

describe("AccessList.printedList, for every line", () => {
  it.prop(
    "gives back the path and the list of any line a path and a non-empty list make, with any blanks after it",
    [PrintedPath, PrintedText, Arbitrary.schema(Schema.Literals(["", " ", "  ", "\t"]))],
    ([path, text, blanks]) => {
      const line = `${path} "${text}"${blanks}`
      assert.deepStrictEqual(AccessList.printedList(line), { path, text }, line)
    },
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "gives nothing for a line with no space before a quote",
    [Schema.String.check(
      Schema.makeFilter((line: string) => line.includes(" \"") ? "a space before a quote" : undefined)
    )],
    ([line]) => assert.isUndefined(AccessList.printedList(line), line),
    { arbitrary: { runs: 1_000 } }
  )

  it.prop(
    "never throws, and gives a path that starts the line and a list found within it",
    [Schema.String],
    ([line]) => {
      const printed = AccessList.printedList(line)
      assert.isTrue(
        printed === undefined || (line.startsWith(`${printed.path} "`) && line.includes(printed.text)),
        line
      )
    },
    { arbitrary: { runs: 1_000 } }
  )
})

describe("AccessList.stoppedAt", () => {
  const folder = "D:\\x\\state"

  it("names the entry within the folder a walk stopped at, as cacls printed it with no list", () => {
    // As a hosted runner's cacls printed them, for a result removed and a partial one renamed during a walk.
    assert.strictEqual(
      AccessList.stoppedAt(folder, "D:\\x\\state\\cache\\k2155.result "),
      `${folder}\\cache\\k2155.result`
    )
    const partial = `${folder}\\cache\\k4656.result.f102d587-f42c-475f-b8ae-bad127a583d1.partial`
    assert.strictEqual(AccessList.stoppedAt(folder, `${partial} `), partial)
    assert.strictEqual(AccessList.stoppedAt(folder, "d:\\X\\STATE\\key"), "d:\\X\\STATE\\key")
  })

  it("names nothing for a line that is no path within the folder", () => {
    for (
      const line of [
        "The system cannot find the file specified.",
        "",
        folder,
        "D:\\x\\statefile",
        "D:\\x\\state\\..\\other",
        "D:\\x\\other\\key",
        "E:\\x\\state\\key",
        "cache\\key"
      ]
    ) {
      assert.isUndefined(AccessList.stoppedAt(folder, line), line)
    }
  })

  it.prop(
    "names any entry within the folder, and never throws for any line",
    [textOf(["a", "b c", "é", "k1.result", "(", ";"], 1), Schema.String],
    ([name, line]) => {
      assert.strictEqual(AccessList.stoppedAt(folder, `${folder}\\${name}\\${name} `), `${folder}\\${name}\\${name}`)
      const named = AccessList.stoppedAt(folder, line)
      assert.isTrue(
        named === undefined || win32.normalize(named).toLowerCase().startsWith(`${folder.toLowerCase()}\\`),
        line
      )
    },
    { arbitrary: { runs: 1_000 } }
  )
})

describe("AccessList.passOnProblem", () => {
  it("takes a folder for one that makes what it holds private only where OWNER RIGHTS reaches all of it", () => {
    assert.isUndefined(AccessList.passOnProblem(parsed(AccessList.privateList(user)), user))
    for (const owner of ["(A;;RC;;;OW)", "(A;OI;RC;;;OW)", "(A;CI;RC;;;OW)", "(A;OICINP;RC;;;OW)"]) {
      const list = parsed(`D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)${owner}`)
      assert.include(AccessList.passOnProblem(list, user), "OWNER RIGHTS", owner)
    }
  })

  it("takes a folder for one whose files this user can open again only where its grant of every right reaches all of it", () => {
    // Every right on the folder alone, OWNER RIGHTS passed on: a file made there would give this user nothing.
    for (
      const own of [
        "(A;;FA;;;U)",
        "(A;OI;FA;;;U)",
        "(A;OICINP;FA;;;U)",
        "(A;OICI;FR;;;U)",
        "(A;OICI;FA;;;S-1-5-21-1-2-3-1002)"
      ]
    ) {
      const list = parsed(`D:P${own.replace(";U)", `;${user})`)}(A;;FA;;;SY)(A;OICI;RC;;;OW)`)
      assert.include(AccessList.passOnProblem(list, user), "could not open again", own)
    }
    // The machine's own administrator account, which a list writes as LA, as a hosted runner's lists wrote the
    // account the jobs run as: this user only when its identifier is that account's.
    const administrator = parsed("D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)")
    assert.isUndefined(AccessList.passOnProblem(administrator, "S-1-5-21-3844424287-2097225502-1594716964-500"))
    assert.include(AccessList.passOnProblem(administrator, user), "could not open again")
    // Every right written as the generic right, which a file takes as all of its own.
    assert.isUndefined(AccessList.passOnProblem(parsed(`D:P(A;OICI;GA;;;${user})(A;OICI;RC;;;OW)`), user))
  })
})

describe("AccessList.folderListProblem", () => {
  it("takes for private the list a private folder is given, with the administrators named or not", () => {
    assert.isUndefined(AccessList.folderListProblem(parsed(AccessList.privateList(user)), user))
    const administrators = parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;RC;;;OW)`)
    assert.isUndefined(AccessList.folderListProblem(administrators, user))
  })

  it("refuses the same entries where the list still takes from the folder above it", () => {
    const inheriting = parsed(AccessList.privateList(user).replace("D:PAI", "D:AI"))
    assert.isUndefined(AccessList.problemOf(inheriting, user))
    assert.include(AccessList.folderListProblem(inheriting, user), "takes entries from the folder above it")
  })

  it("refuses an entry that denies, whoever it names, as one that passes on a deny of reading to this user", () => {
    for (const deny of [`(D;OIIO;FR;;;${user})`, "(D;;WD;;;WD)", "(D;OICI;FA;;;S-1-5-21-1-2-3-1002)"]) {
      const list = parsed(`D:PAI${deny}(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
      assert.isUndefined(AccessList.problemOf(list, user), deny)
      assert.include(AccessList.folderListProblem(list, user), "denies", deny)
    }
  })

  it("refuses a grant to anyone but this user, the system, the administrators and OWNER RIGHTS, naming whom", () => {
    // A grant to the creator of what the folder will hold, which problemOf lets pass, is not of a private folder's.
    const list = parsed(`D:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
    assert.isUndefined(AccessList.problemOf(list, user))
    assert.include(AccessList.folderListProblem(list, user), "S-1-3-0")
  })
})

describe("AccessList.folderListProblem, of this user's grant", () => {
  it("refuses a folder whose grant of every right to this user is passed on alone, not given on the folder itself", () => {
    const list = parsed(`D:PAI(A;;FR;;;${user})(A;OICIIO;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
    assert.isUndefined(AccessList.passOnProblem(list, user))
    assert.include(AccessList.folderListProblem(list, user), "not on the folder itself")
  })
})

describe("AccessList.parentListProblem", () => {
  it("takes a folder that lets only this user, the system and the administrators add, rename or delete what it holds", () => {
    assert.isUndefined(AccessList.parentListProblem(parsed(AccessList.privateList(user)), user))
    // What a user's profile gives, with Users reading, and a grant to Authenticated Users passed on alone.
    const profile = parsed(
      `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${user})(A;;FR;;;BU)(A;OICIIO;0x1301bf;;;AU)`
    )
    assert.isUndefined(AccessList.parentListProblem(profile, user))
  })

  it("refuses one that lets anyone else add, rename or delete what it holds, or change its list, naming whom", () => {
    for (
      const [entry, named] of [
        ["(A;;0x4;;;AU)", "S-1-5-11 (Authenticated Users)"],
        ["(A;;0x2;;;BU)", "S-1-5-32-545 (Users)"],
        ["(A;;0x40;;;WD)", "S-1-1-0 (Everyone)"],
        ["(A;;WD;;;S-1-5-21-1-2-3-1002)", "S-1-5-21-1-2-3-1002"],
        ["(A;OICI;0x1301bf;;;AU)", "S-1-5-11 (Authenticated Users)"],
        ["(A;;0x1;;;OW)(A;;0x4;;;OW)", "S-1-3-4"]
      ] as const
    ) {
      const list = parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)${entry}`)
      assert.include(AccessList.parentListProblem(list, user), named, entry)
    }
    assert.include(AccessList.parentListProblem({ entries: undefined, protected: false }, user), "no access list")
  })
})

describe("AccessList.ownerProblemOf", () => {
  it("takes this user, the system and the Administrators group as owners", () => {
    for (const owner of [user, "S-1-5-18", "S-1-5-32-544"]) assert.isUndefined(AccessList.ownerProblemOf(owner, user))
  })

  it("refuses any other owner, naming it, a group by its name too", () => {
    for (
      const [owner, named] of [
        ["S-1-5-21-3844424287-2097225502-1594716964-1002", "S-1-5-21-3844424287-2097225502-1594716964-1002"],
        ["S-1-5-19", "S-1-5-19"],
        ["S-1-5-32-545", "S-1-5-32-545 (Users)"],
        // The machine's own administrator account is not the Administrators group, nor is TrustedInstaller.
        ["S-1-5-21-3844424287-2097225502-1594716964-500", "S-1-5-21-3844424287-2097225502-1594716964-500"],
        ["S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", "S-1-5-80-956008885"]
      ] as const
    ) {
      const problem = AccessList.ownerProblemOf(owner, user)
      assert.include(problem, `it is owned by ${named}`, owner)
      assert.include(problem, "another account, which may change its access list whatever the list says", owner)
    }
  })
})

describe("AccessList.repairRefusal", () => {
  const folder = "C:\\Users\\a\\state"

  it("lets a folder be made private whose list grants this user, the system, the administrators and OWNER RIGHTS alone", () => {
    const inherited = parsed(`D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${user})(A;OICIIO;RC;;;OW)`)
    assert.isUndefined(AccessList.repairRefusal(folder, inherited, user))
    // The machine's administrator account, which a list writes as LA, where this user is that account.
    const administrator = "S-1-5-21-3844424287-2097225502-1594716964-500"
    assert.isUndefined(AccessList.repairRefusal(folder, parsed("D:(A;;FA;;;LA)(A;;FA;;;SY)"), administrator))
  })

  it("leaves a folder whose list denies anything, whoever it names, giving the commands that remove each deny", () => {
    const administrator = "S-1-5-21-3844424287-2097225502-1594716964-500"
    for (
      const [list, identifier, named] of [
        [`D:AI(A;ID;FA;;;${user})(D;OIIO;FR;;;${user})`, user, user],
        [`D:(A;OICI;FA;;;${user})(D;;WD;;;SY)`, user, "S-1-5-18"],
        [`D:(A;OICI;FA;;;${user})(D;;FR;;;BA)`, user, "S-1-5-32-544"],
        [`D:(A;OICI;FA;;;${user})(D;OICIIO;GA;;;OW)`, user, "S-1-3-4"],
        ["D:(A;;FA;;;LA)(D;;FR;;;LA)", administrator, administrator]
      ] as const
    ) {
      const reason = AccessList.repairRefusal(folder, parsed(list), identifier)
      assert.include(reason, `its access list denies ${named}`, list)
      assert.include(reason, "xrio changes no folder whose list denies anything", list)
      assert.include(reason, `icacls "${folder}" /remove:d *${named}`, list)
    }
  })

  it("leaves a folder whose list grants or denies another account anything, giving the commands to make it private", () => {
    const granting = parsed(`D:AI(A;ID;FA;;;${user})(A;OICIID;FR;;;BU)`)
    const reason = AccessList.repairRefusal(folder, granting, user)
    assert.include(reason, "S-1-5-32-545 (Users)")
    assert.include(reason, `icacls "${folder}" /grant:r *${user}:(OI)(CI)F *S-1-5-18:(OI)(CI)F *S-1-3-4:(OI)(CI)(RC)`)
    assert.include(reason, `icacls "${folder}" /inheritance:r, then icacls "${folder}" /remove *S-1-5-32-545`)
    const denying = parsed(`D:(D;;FR;;;WD)(A;OICI;FA;;;${user})`)
    assert.include(AccessList.repairRefusal(folder, denying, user), "S-1-1-0 (Everyone)")
    const creator = parsed(`D:(A;OICIIO;GA;;;CO)(A;OICI;FA;;;${user})`)
    assert.include(AccessList.repairRefusal(folder, creator, user), "S-1-3-0")
    assert.include(AccessList.repairRefusal(folder, { entries: undefined, protected: false }, user), "no access list")
  })

  it("leaves a folder whose OWNER RIGHTS entry gives more than reading the list, as one that grants another account", () => {
    for (const entry of ["(A;;WD;;;OW)", "(A;OICIIO;FA;;;OW)", "(A;ID;0x2;;;OW)"]) {
      const list = parsed(`D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)${entry}`)
      const reason = AccessList.repairRefusal(folder, list, user)
      assert.include(reason, "more than reading the list, by an OWNER RIGHTS entry", entry)
      assert.include(reason, `icacls "${folder}" /grant:r *${user}:(OI)(CI)F *S-1-5-18:(OI)(CI)F *S-1-3-4:(OI)(CI)(RC)`)
    }
    const reading = parsed(`D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
    assert.isUndefined(AccessList.repairRefusal(folder, reading, user))
  })

  it("leaves a folder that denies an account it cannot name to icacls, as the administrator's alias for another user", () => {
    const list = parsed(`D:(D;;FR;;;LA)(A;OICI;FA;;;${user})`)
    const reason = AccessList.repairRefusal(folder, list, user)
    assert.include(reason, "its access list denies LA")
    assert.include(reason, "remove the entry that denies LA, which icacls cannot name, then run")
    assert.notInclude(reason, "/remove:d")
  })
})

describe("AccessList.folderListProblem, for every list", () => {
  it.prop(
    "takes no list that denies, or that still takes from the folder above it, for private",
    [Lists],
    ([{ control, entries }]) => {
      const text = `D:${control}${entries.map((entry) => writeEntry(entry)).join("")}`
      const list = AccessList.parse(text)
      assert.isDefined(list, text)
      if (list === undefined) return
      assert.strictEqual(list.protected, control.includes("P"), text)
      if (!list.protected || entries.some((entry) => entry.type.endsWith("D"))) {
        assert.isDefined(AccessList.folderListProblem(list, user), text)
      }
    },
    { arbitrary: { runs: 500 } }
  )
})

/** Runs Windows' own `icacls` with `args`, as a user would, to give an entry a list the module did not set. */
const icacls = (...args: Array<string>) =>
  execFileSync(win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe"), args, {
    windowsHide: true,
    stdio: "ignore"
  })

/**
 * A program that changes the files of the folder its argument names until
 * it is stopped: `k<n>.result` written, as `y`, under a partial name and
 * renamed over its file, and another removed, every 10 ms. A change that
 * meets another process's read of a file is let go.
 */
const churnScript = `
const { renameSync, rmSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")
const [cache] = process.argv.slice(2)
let changes = 0
const change = () => {
  const file = join(cache, "k" + (changes % 5000) + ".result")
  const partial = file + "." + changes + ".partial"
  try {
    writeFileSync(partial, "y")
    renameSync(partial, file)
    rmSync(join(cache, "k" + ((changes * 7 + 2500) % 5000) + ".result"), { force: true })
  } catch {
    rmSync(partial, { force: true })
  }
  changes++
  setTimeout(change, 10)
}
change()
`

/** Runs `use` with a new folder of the user's temporary folder, removed after. */
const withFolder = <A, E>(use: (folder: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "access-list-"))),
    use,
    (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
  )

describe.runIf(process.platform === "win32")("AccessList on Windows", () => {
  it.effect("refuses, changing nothing, a folder whose own list grants another account a right or denies it one", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const granting = join(parent, "granting")
        mkdirSync(granting)
        icacls(granting, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        const denying = join(parent, "denying")
        mkdirSync(denying)
        icacls(denying, "/deny", "*S-1-1-0:(DE)")
        for (const [folder, named] of [[granting, "S-1-5-32-545 (Users)"], [denying, "S-1-1-0 (Everyone)"]] as const) {
          const before = yield* AccessList.read(folder)
          for (const change of [AccessList.ensurePrivate(folder), AccessList.makePrivate(folder)]) {
            const refused = yield* Effect.flip(change)
            assert.strictEqual(refused.path, folder)
            assert.include(refused.reason, named)
            assert.include(refused.reason, `icacls "${folder}" /remove *${named.split(" ")[0]}`)
          }
          assert.deepStrictEqual(yield* AccessList.read(folder), before)
        }
      })
    ))

  it.effect("refuses, changing nothing, a folder whose OWNER RIGHTS entry lets the owner change its list", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "owner")
        mkdirSync(folder)
        icacls(folder, "/grant", "*S-1-3-4:(WDAC)")
        const before = yield* AccessList.read(folder)
        for (const change of [AccessList.ensurePrivate(folder), AccessList.makePrivate(folder)]) {
          const refused = yield* Effect.flip(change)
          assert.strictEqual(refused.path, folder)
          assert.include(refused.reason, "more than reading the list, by an OWNER RIGHTS entry")
        }
        assert.deepStrictEqual(yield* AccessList.read(folder), before)
      })
    ))

  it.effect("makes a folder's own list private, and refuses, as it leaves it, an entry within with grants of its own", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        const inner = join(folder, "cache")
        mkdirSync(inner, { recursive: true })
        writeFileSync(join(folder, "key"), "x")
        writeFileSync(join(inner, "page"), "x")
        icacls(join(folder, "key"), "/grant", "*S-1-5-11:(R)")
        // Made under the user's temporary folder, it names only this user, the system and the administrators, with no
        // OWNER RIGHTS entry.
        assert.include(yield* AccessList.folderProblem(folder), "no OWNER RIGHTS entry keeps it out")
        yield* AccessList.makePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder, { within: false }))
        assert.isUndefined(yield* AccessList.privacyProblem(join(inner, "page")))
        // The key's own grant is left, and named.
        assert.include(yield* AccessList.privacyProblem(join(folder, "key")), "S-1-5-11 (Authenticated Users)")
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.include(refused.reason, `${join(folder, "key")} within it: other users may read it`)
        assert.include(refused.reason, "icacls /reset")
        icacls(join(folder, "key"), "/reset")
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

  it.effect("makes a folder private again whose grant to this user is not passed on, so that a file made there opens again", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        const identifier = yield* AccessList.user
        icacls(folder, "/inheritance:r", "/grant:r", `*${identifier}:F`, "*S-1-5-18:F", "*S-1-3-4:(OI)(CI)(RC)")
        // Under the user's temporary folder, icacls keeps what the folder took from above as grants of its own, passed
        // on, this user's among them, as a hosted runner showed: each of this user's is removed, and one given again for
        // the folder alone.
        icacls(folder, "/remove:g", `*${identifier}`)
        icacls(folder, "/grant", `*${identifier}:F`)
        assert.include(yield* AccessList.folderProblem(folder), "could not open again")
        yield* AccessList.ensurePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder))
        const file = join(folder, "key")
        writeFileSync(file, "x")
        assert.strictEqual(readFileSync(file, "utf8"), "x")
        assert.isUndefined(yield* AccessList.privacyProblem(file))
      })
    ))

  it.effect("refuses, changing nothing, a folder that passes on a deny of reading to this user, naming the command that removes it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        yield* AccessList.makePrivate(folder)
        const identifier = yield* AccessList.user
        // Passed on to files alone, so that the folder itself still lists and the grant of every right still stands.
        icacls(folder, "/deny", `*${identifier}:(OI)(IO)(R)`)
        assert.include(yield* AccessList.folderProblem(folder), "denies")
        const before = yield* AccessList.read(folder)
        for (const change of [AccessList.ensurePrivate(folder), AccessList.makePrivate(folder)]) {
          const refused = yield* Effect.flip(change)
          assert.strictEqual(refused.path, folder)
          assert.include(refused.reason, "xrio changes no folder whose list denies anything")
          assert.include(refused.reason, `icacls "${folder}" /remove:d *${identifier}`)
        }
        assert.deepStrictEqual(yield* AccessList.read(folder), before)
      })
    ))

  it.effect("reads the owner of an entry named with a last period or space, and refuses, changing nothing, a folder that holds one", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        for (const name of ["key.", "key "]) {
          // Made under the user's temporary folder, its list names this user, the system and the administrators alone.
          const folder = join(parent, name === "key." ? "period" : "space")
          mkdirSync(folder)
          // Named through the extended form, which keeps a last period or space that an ordinary path loses; no entry
          // is named as it would read without it.
          const entry = join(folder, name)
          writeFileSync(win32.toNamespacedPath(entry), "x")
          icacls(win32.toNamespacedPath(entry), "/setowner", "*S-1-5-19")
          // Read as named, not as the entry without its last period or space, which does not exist.
          assert.strictEqual(yield* FolderOwner.ownerOf(entry), "S-1-5-19", JSON.stringify(name))
          const folderList = yield* AccessList.read(folder)
          // The walk of the lists within, which runs before any owner is read, refuses it first: cacls names the
          // entry and cannot read its list, as a hosted runner showed, so the folder is refused with nothing changed.
          const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
          assert.strictEqual(refused.path, folder, JSON.stringify(name))
          assert.include(refused.reason, entry, refused.reason)
          assert.deepStrictEqual(yield* AccessList.read(folder), folderList, JSON.stringify(name))
          assert.deepStrictEqual(readdirSync(folder), [name])
          rmSync(win32.toNamespacedPath(entry))
        }
      })
    ))

  it.effect("refuses, changing nothing, to make private a folder that holds an entry another account owns", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // Made under the user's temporary folder, its list names this user, the system and the administrators alone.
        const folder = join(parent, "state")
        mkdirSync(folder)
        const key = join(folder, "key")
        writeFileSync(key, "x")
        // A list that names this user and the system alone, which the walk before the change takes, since the
        // folder's list would pass OWNER RIGHTS on; but its owner, another account, may have rewritten it and put
        // it back.
        icacls(key, "/inheritance:r", "/grant:r", `*${yield* AccessList.user}:F`, "*S-1-5-18:F")
        icacls(key, "/setowner", "*S-1-5-19")
        const folderList = yield* AccessList.read(folder)
        const keyList = yield* AccessList.read(key)
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.strictEqual(refused.path, key)
        assert.include(refused.reason, "it is owned by S-1-5-19, another account")
        assert.include(refused.reason, "so it may already have read or changed it")
        assert.deepStrictEqual(yield* AccessList.read(folder), folderList)
        assert.deepStrictEqual(yield* AccessList.read(key), keyList)
      })
    ))

  it.effect("makes a private folder that still takes from above take nothing, so that a grant made there later reaches nothing within", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        yield* AccessList.makePrivate(parent)
        // Made in a private folder, it takes that folder's private entries and nothing of its own.
        const folder = join(parent, "state")
        mkdirSync(folder)
        assert.include(yield* AccessList.folderProblem(folder), "takes entries from the folder above it")
        yield* AccessList.ensurePrivate(folder)
        assert.isUndefined(yield* AccessList.folderProblem(folder))
        icacls(parent, "/grant", "*S-1-5-32-545:(OI)(CI)(R)")
        const file = join(folder, "key")
        writeFileSync(file, "x")
        assert.isUndefined(yield* AccessList.privacyProblem(join(folder, "key")))
        assert.isUndefined(yield* AccessList.folderProblem(folder))
      })
    ))

  it.effect("refuses, changing nothing, to make private a folder that holds a hard link to a file outside it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const outside = join(parent, "outside")
        mkdirSync(outside)
        const file = join(outside, "engine.db")
        writeFileSync(file, "x")
        const folder = join(parent, "state")
        mkdirSync(folder)
        // Not private only for its missing OWNER RIGHTS entry, so that each entry within is private as it stands.
        const identifier = yield* AccessList.user
        icacls(folder, "/grant:r", `*${identifier}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F")
        icacls(folder, "/inheritance:r")
        linkSync(file, join(folder, "engine.db"))
        const outsideBefore = yield* AccessList.read(file)
        const folderBefore = yield* AccessList.read(folder)
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.strictEqual(refused.path, join(folder, "engine.db"))
        assert.include(refused.reason, "hard link")
        assert.deepStrictEqual(yield* AccessList.read(file), outsideBefore)
        assert.deepStrictEqual(yield* AccessList.read(folder), folderBefore)
      })
    ))

  it.effect("makes a folder private in the one call that makes it, whatever its name holds, and leaves nothing beside it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // A parent that lets other users add to what it holds, as a drive's root does.
        icacls(parent, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        // A space, a quote, a dollar sign and a backtick, each of which PowerShell would read in a command's text.
        const name = "it's $HOME `x"
        const folder = join(parent, name)
        assert.isTrue(yield* AccessList.makePrivateFolder(folder))
        assert.isUndefined(yield* AccessList.folderProblem(folder))
        assert.deepStrictEqual(readdirSync(parent), [name])
      })
    ))

  it.effect("leaves as it is, and gives false for, an entry another account made in the folder's place meanwhile", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        writeFileSync(join(folder, "key"), "theirs")
        icacls(folder, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        const before = yield* AccessList.read(folder)
        assert.isFalse(yield* AccessList.makePrivateFolder(folder))
        assert.deepStrictEqual(yield* AccessList.read(folder), before)
        assert.strictEqual(readFileSync(join(folder, "key"), "utf8"), "theirs")
        const file = join(parent, "file")
        writeFileSync(file, "theirs")
        assert.isFalse(yield* AccessList.makePrivateFolder(file))
        assert.strictEqual(readFileSync(file, "utf8"), "theirs")
        assert.deepStrictEqual(readdirSync(parent).toSorted(), ["file", "state"])
      })
    ))

  it.effect("refuses, changing nothing, a folder whose list takes a grant to another account from above", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = join(parent, "state")
        mkdirSync(folder)
        yield* AccessList.ensurePrivate(folder)
        const key = join(folder, "key")
        writeFileSync(key, "x")
        // As a copy, or icacls /reset /T, leaves it: the folder and the key take what the parent passes on.
        icacls(parent, "/grant", "*S-1-5-32-545:(OI)(CI)(R)")
        icacls(folder, "/reset", "/T")
        const folderList = yield* AccessList.read(folder)
        const keyList = yield* AccessList.read(key)
        assert.include(yield* AccessList.privacyProblem(key), "S-1-5-32-545 (Users)")
        const refused = yield* Effect.flip(AccessList.ensurePrivate(folder))
        assert.strictEqual(refused.path, folder)
        assert.include(refused.reason, "S-1-5-32-545 (Users)")
        assert.include(refused.reason, "xrio changes no folder another account could reach meanwhile")
        assert.deepStrictEqual(yield* AccessList.read(key), keyList)
        assert.deepStrictEqual(yield* AccessList.read(folder), folderList)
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

  it.effect(
    "walks again a folder whose walks stop at an entry another process removes or renames meanwhile",
    () =>
      withFolder((parent) =>
        Effect.gen(function*() {
          yield* AccessList.makePrivate(parent)
          const cache = join(parent, "cache")
          mkdirSync(cache)
          for (let index = 0; index < 5_000; index++) writeFileSync(join(cache, `k${index}.result`), "x")
          // Another process changes what the folder holds as a running Engine changes what it caches, faster: a result
          // written under a partial name and renamed over its file, and another removed, about every 10 ms. At about
          // 45 such changes a second, cacls stopped at a changed entry in 5 of 30 walks of 5,000 files on a hosted
          // runner, so that one walk of 20 stops all but certainly, and ten in a row all but never.
          const churn = join(parent, "churn.cjs")
          writeFileSync(churn, churnScript)
          const child = yield* Effect.acquireRelease(
            Effect.sync(() => spawn(process.execPath, [churn, cache], { stdio: "ignore", windowsHide: true })),
            (started) => Effect.sync(() => started.kill())
          )
          for (let walk = 0; walk < 20; walk++) assert.isUndefined(yield* AccessList.problemWithin(parent))
          // Stopped before its changes are counted, so that none is half made.
          yield* Effect.callback<void>((resume) => {
            child.once("exit", () => resume(Effect.void))
            child.kill()
          })
          const changed = readdirSync(cache).filter((name) => readFileSync(join(cache, name), "utf8") === "y")
          assert.isAbove(changed.length, 0)
        }).pipe(Effect.scoped)
      ),
    180_000
  )

  it.effect("fails, naming the entry, when every walk stops at an entry within whose list cacls cannot read", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        yield* AccessList.makePrivate(parent)
        writeFileSync(join(parent, "a"), "x")
        const hidden = join(parent, "b")
        writeFileSync(hidden, "x")
        // Reading its list is denied to this user and to its owner, which may otherwise always read it.
        icacls(hidden, "/deny", `*${yield* AccessList.user}:(RC)`, "*S-1-3-4:(RC)")
        const refused = yield* Effect.flip(AccessList.problemWithin(parent))
        assert.strictEqual(refused.path, parent)
        assert.include(refused.reason, `cacls stopped at ${hidden} within it in each of 10 walks`)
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
