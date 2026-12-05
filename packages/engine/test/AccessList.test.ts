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
    const passedOn = { objectInherit: true, containerInherit: true, noPropagate: false }
    assert.deepStrictEqual(folder.entries, [
      {
        type: "A",
        inheritOnly: false,
        inherited: false,
        ...passedOn,
        rights: 0x20000,
        trustee: "OW"
      },
      {
        type: "A",
        inheritOnly: false,
        inherited: false,
        ...passedOn,
        rights: 0x1f01ff,
        trustee: "SY"
      },
      {
        type: "A",
        inheritOnly: false,
        inherited: false,
        ...passedOn,
        rights: 0x1f01ff,
        trustee: user
      }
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
    assert.deepStrictEqual(file.entries?.map((entry) => [entry.type, entry.inherited]), [
      ["D", false],
      ["A", false],
      ["A", true],
      ["A", true]
    ])
  })

  it("reads a list that is no list at all as one that lets anyone do anything", () => {
    assert.deepStrictEqual(AccessList.parse("D:NO_ACCESS_CONTROL"), { entries: undefined, protected: false })
  })

  it("reads an entry with a condition, whose parentheses are its own, and keeps the condition", () => {
    const list = parsed(`D:(XA;;FR;;;WD;(@User.Department == "x"))(A;;FA;;;${user})`)
    assert.deepStrictEqual(list.entries?.map((entry) => entry.trustee), ["WD", user])
    assert.deepStrictEqual(list.entries?.map((entry) => entry.condition), [`(@User.Department == "x")`, undefined])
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
  /** The condition a conditional entry (`XA`, `XD`) holds under, written after its trustee; none where it is empty. */
  condition: Schema.Literals(["", `(@User.Project == "a")`, `(@Resource.Tag != "\u00fc")`, `(@User.A == "x;y")`]),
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
/** Whether `entry` is written with its condition: a conditional entry's, where it has one. */
const writesCondition = (entry: typeof WrittenEntry.Type) => entry.type.startsWith("X") && entry.condition !== ""

const writeEntry = (entry: typeof WrittenEntry.Type, rightsText?: string) =>
  `(${entry.type};${entry.flags.join("")};${
    rightsText ?? (entry.asMask ? `0x${maskOf(entry.rights).toString(16)}` : entry.rights.join(""))
  };;;${entry.trustee}${writesCondition(entry) ? `;${entry.condition}` : ""})`

const Lists = Arbitrary.all({
  control: Arbitrary.schema(Schema.Literals(["", "P", "AI", "PAI", "AR"])),
  entries: Arbitrary.array(Arbitrary.schema(WrittenEntry), { maxLength: 6 })
})

describe("AccessList.parse, for every list", () => {
  it.prop(
    "reads back every entry of a list written of known types, flags, rights, trustees and conditions",
    [Lists],
    ([{ control, entries }]) => {
      const text = `D:${control}${entries.map((entry) => writeEntry(entry)).join("")}`
      assert.deepStrictEqual(
        AccessList.parse(text)?.entries,
        entries.map((entry) => ({
          type: entry.type,
          inheritOnly: entry.flags.includes("IO"),
          inherited: entry.flags.includes("ID"),
          objectInherit: entry.flags.includes("OI"),
          containerInherit: entry.flags.includes("CI"),
          noPropagate: entry.flags.includes("NP"),
          rights: maskOf(entry.rights),
          trustee: entry.trustee,
          ...(writesCondition(entry) ? { condition: entry.condition } : {})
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

  it("refuses a list that leaves an owner other than this user its rights", () => {
    const list = parsed(`D:P(A;;FA;;;${user})(A;;FA;;;SY)`)
    assert.strictEqual(
      AccessList.problemOf(list, user),
      "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
    )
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

describe("AccessList.refusalOf", () => {
  it("takes a folder whose list is the one private form, with the administrators named or not", () => {
    assert.isUndefined(AccessList.refusalOf(parsed(AccessList.privateList(user)), user))
    // The machine's administrator account, which a list writes as LA, where this user is that account.
    const administrator = "S-1-5-21-3844424287-2097225502-1594716964-500"
    const list = parsed("D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;RC;;;OW)")
    assert.isUndefined(AccessList.refusalOf(list, administrator))
  })

  it("refuses any other list, saying in words what is not private, the private form and the ways on, and no command", () => {
    for (
      const [list, why] of [
        [`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;OICIIO;RC;;;OW)`, "no OWNER RIGHTS entry keeps it out"],
        [`D:AI(A;ID;FA;;;${user})(A;OICIID;FR;;;BU)(A;ID;RC;;;OW)`, "S-1-5-32-545 (Users)"],
        [`D:PAI(A;OICI;FA;;;${user})(A;OICI;RC;;;OW)(D;;FR;;;LA)`, "an entry that denies"],
        [`D:PAI(A;OICI;FA;;;${user})(A;OICI;WD;;;OW)`, "lets its owner change it"],
        [`D:AI(A;OICI;FA;;;${user})(A;OICI;RC;;;OW)`, "takes entries from the folder above it"]
      ] as const
    ) {
      const reason = AccessList.refusalOf(parsed(list), user) ?? ""
      assert.include(reason, why, list)
      assert.include(
        reason,
        "xrio changes no folder that was already there: name a folder that does not exist yet, and xrio makes it "
          + "private, or check what this one holds, make it private and run again",
        list
      )
      assert.include(reason, "a private folder's access list gives this user every right", list)
      assert.notInclude(reason, "icacls", list)
    }
    assert.include(AccessList.refusalOf({ entries: undefined, protected: false }, user), "no access list")
  })
})

/** What a folder of `text`'s list passes on to an entry of `kind`, as a list writes it. */
const passed = (text: string, kind: AccessList.EntryKind) => AccessList.passedOn(parsed(text).entries ?? [], kind)

describe("AccessList.passedOn", () => {
  it("gives a file and a folder made in a private folder its entries, the folder's passed on again", () => {
    const own = AccessList.privateList(user)
    assert.deepStrictEqual(passed(own, "File"), parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`).entries)
    assert.deepStrictEqual(
      passed(own, "Folder"),
      parsed(`D:AI(A;OICIID;FA;;;${user})(A;OICIID;FA;;;SY)(A;OICIID;RC;;;OW)`).entries
    )
  })

  it("gives generic rights as what they stand for where they hold, and passes them on as written", () => {
    assert.deepStrictEqual(passed("D:P(A;OICIIO;GA;;;BA)", "File"), parsed("D:AI(A;ID;FA;;;BA)").entries)
    assert.deepStrictEqual(
      passed("D:P(A;OICIIO;GA;;;BA)", "Folder"),
      parsed("D:AI(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)").entries
    )
  })

  it("passes on to files alone, through a folder, and no further where an entry says so", () => {
    assert.deepStrictEqual(passed("D:P(A;OI;FR;;;BA)", "Folder"), parsed("D:AI(A;OIIOID;FR;;;BA)").entries)
    assert.deepStrictEqual(passed("D:P(A;CI;FR;;;BA)", "File"), [])
    assert.deepStrictEqual(passed("D:P(A;OICINP;FR;;;BA)", "Folder"), parsed("D:AI(A;ID;FR;;;BA)").entries)
    assert.deepStrictEqual(passed("D:P(A;OINP;FR;;;BA)", "Folder"), [])
    assert.deepStrictEqual(passed("D:P(A;;FA;;;BA)", "File"), [])
  })
})

describe("AccessList.entryProblem", () => {
  const own = parsed(AccessList.privateList(user)).entries ?? []
  const toFile = AccessList.passedOn(own, "File")

  it("takes an entry whose list is exactly what the private folder it is in passes on", () => {
    const file = parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.isUndefined(AccessList.entryProblem(file, toFile, user))
    const folder = parsed(`D:AI(A;OICIID;FA;;;${user})(A;OICIID;FA;;;SY)(A;OICIID;RC;;;OW)`)
    assert.isUndefined(AccessList.entryProblem(folder, AccessList.passedOn(own, "Folder"), user))
  })

  it("refuses an entry with an entry of its own, though it names this user alone, or that takes nothing from its folder", () => {
    const ownEntry = parsed(`D:AI(A;;FR;;;${user})(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(ownEntry, toFile, user), "holds an entry of its own")
    const kept = parsed(`D:PAI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(kept, toFile, user), "takes nothing from the folder it is in")
  })

  it("refuses an inherited list the folder did not pass on, as a file moved in from another folder keeps", () => {
    const denying = parsed(`D:AI(D;ID;FR;;;${user})(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(denying, toFile, user), "an entry that denies")
    const otherAccounts = parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(otherAccounts, toFile, user), "S-1-5-32-544")
    const lacking = parsed(`D:AI(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.include(
      AccessList.entryProblem(lacking, toFile, user),
      `lacks the entries the folder passes on to it for ${user}`
    )
    const lessRight = parsed(`D:AI(A;ID;FR;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(lessRight, toFile, user), "holds entries the folder does not pass on to it")
  })

  it("refuses an entry whose conditional entry holds under another condition than the one the folder passes on", () => {
    const conditional = parsed(`D:PAI(A;OICI;FA;;;${user})(XA;OICI;FR;;;SY;(@User.Project == "a"))(A;OICI;RC;;;OW)`)
    const toConditional = AccessList.passedOn(conditional.entries ?? [], "File")
    const same = parsed(`D:AI(A;ID;FA;;;${user})(XA;ID;FR;;;SY;(@User.Project == "a"))(A;ID;RC;;;OW)`)
    assert.isUndefined(AccessList.entryProblem(same, toConditional, user))
    const other = parsed(`D:AI(A;ID;FA;;;${user})(XA;ID;FR;;;SY;(@User.Project == "b"))(A;ID;RC;;;OW)`)
    assert.include(
      AccessList.entryProblem(other, toConditional, user),
      "holds entries the folder does not pass on to it"
    )
    assert.include(AccessList.entryProblem(other, toConditional, user), "lacks the entries the folder passes on to it")
  })

  it("refuses an entry its folder's list would leave private, where it grants another account a right", () => {
    const reading = parsed(`D:AI(A;ID;FR;;;BU)(A;ID;FA;;;${user})(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(reading, toFile, user), "S-1-5-32-545 (Users)")
    assert.include(AccessList.entryProblem({ entries: undefined, protected: false }, toFile, user), "no access list")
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

/** Why the entry at `path` is not private to this user, by the list read there (`AccessList.problemOf`). */
const problemAt = (path: string) =>
  Effect.map(
    Effect.all([AccessList.read(path), AccessList.user]),
    ([list, identifier]) => AccessList.problemOf(list, identifier)
  )

/**
 * Makes `folder`, which is missing, private in the one call that makes it, as
 * `xrio` makes a state directory, and gives it.
 */
const privateFolder = (folder: string) => Effect.as(AccessList.makePrivateFolder(folder), folder)

describe.runIf(process.platform === "win32")("AccessList on Windows", () => {
  it.effect("refuses, changing nothing, a folder whose own list grants another account a right, denies one, or lets the owner change it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const granting = join(parent, "granting")
        mkdirSync(granting)
        icacls(granting, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        const denying = yield* privateFolder(join(parent, "denying"))
        icacls(denying, "/deny", "*S-1-1-0:(DE)")
        const owner = yield* privateFolder(join(parent, "owner"))
        icacls(owner, "/grant", "*S-1-3-4:(WDAC)")
        for (
          const [folder, why] of [
            [granting, "S-1-5-32-545 (Users)"],
            [denying, "an entry that denies"],
            [owner, "lets its owner change it"]
          ] as const
        ) {
          const before = yield* AccessList.read(folder)
          const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
          assert.strictEqual(refused.path, folder)
          assert.include(refused.reason, why)
          assert.include(
            refused.reason,
            "xrio changes no folder that was already there: name a folder that does not exist yet"
          )
          assert.notInclude(refused.reason, "icacls")
          assert.deepStrictEqual(yield* AccessList.read(folder), before)
        }
      })
    ))

  it.effect("takes a folder once its user has made it, and what it holds, private, as the refusal says in words", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // Made as a user makes a folder, it takes its list from the user's temporary folder.
        const folder = join(parent, "state")
        const page = join(folder, "cache", "page")
        mkdirSync(join(folder, "cache"), { recursive: true })
        writeFileSync(page, "x")
        const key = join(folder, "key")
        writeFileSync(key, "x")
        icacls(key, "/grant", "*S-1-5-11:(R)")
        const identifier = yield* AccessList.user
        const own = yield* Effect.flip(AccessList.requirePrivate(folder))
        assert.include(own.reason, "no OWNER RIGHTS entry keeps it out")
        assert.include(own.reason, "name a folder that does not exist yet")
        assert.notInclude(own.reason, "icacls")
        // Its user makes it private, as they choose to: here, the private form set and what it took from above dropped.
        icacls(
          folder,
          "/inheritance:r",
          "/grant:r",
          `*${identifier}:(OI)(CI)F`,
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-3-4:(OI)(CI)(RC)"
        )
        assert.isUndefined(AccessList.folderListProblem(yield* AccessList.read(folder), identifier))
        assert.isUndefined(yield* problemAt(page))
        // What the folder holds takes its new list, but the key keeps its grant of its own, which is named.
        const within = yield* Effect.flip(AccessList.requirePrivate(folder))
        assert.include(within.reason, `${key} within it: other users may read it`)
        assert.include(within.reason, "remove it, or let it take its access list from the folder alone, and run again")
        assert.notInclude(within.reason, "icacls")
        icacls(join(folder, "*"), "/reset", "/T")
        yield* AccessList.requirePrivate(folder)
      })
    ))

  it.effect("refuses an entry within a private folder that has a list of its own, though it names this user alone", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const folder = yield* privateFolder(join(parent, "state"))
        const key = join(folder, "key")
        writeFileSync(key, "x")
        yield* AccessList.requirePrivate(folder)
        icacls(key, "/grant", `*${yield* AccessList.user}:(R)`)
        assert.isUndefined(yield* problemAt(key))
        const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
        assert.include(refused.reason, `${key} within it: its access list holds an entry of its own`)
      })
    ))

  it.effect("judges each entry within a folder in one run, none in an empty one, and refuses a junction unread", () =>
    withFolder((root) =>
      Effect.gen(function*() {
        const parent = yield* privateFolder(join(root, "state"))
        assert.isUndefined(yield* AccessList.problemWithin(parent))
        mkdirSync(join(parent, "a b"))
        writeFileSync(join(parent, "a b", "c"), "x")
        writeFileSync(join(parent, "d"), "x")
        assert.isUndefined(yield* AccessList.problemWithin(parent))
        icacls(join(parent, "a b", "c"), "/grant", "*S-1-5-32-545:(R)")
        assert.include(
          yield* AccessList.problemWithin(parent),
          `${
            join(parent, "a b", "c")
          } within it: other users may read it (its access list lets S-1-5-32-545 (Users) read it)`
        )
        rmSync(join(parent, "a b"), { recursive: true })
        // One folder down, so that each is named by its whole path, read through the extended form.
        const inner = join(parent, "inner")
        mkdirSync(inner)
        const outside = mkdtempSync(join(tmpdir(), "access-list-outside-"))
        try {
          symlinkSync(outside, join(inner, "link"), "junction")
          assert.include(
            yield* AccessList.problemWithin(parent),
            `${join(inner, "link")} within it is a link or a junction`
          )
        } finally {
          rmSync(join(inner, "link"), { force: true })
          rmSync(outside, { recursive: true, force: true })
        }
        writeFileSync(win32.toNamespacedPath(join(inner, "key.")), "x")
        assert.include(
          yield* AccessList.problemWithin(parent),
          `${join(inner, "key.")} within it has a name that ends in a period or a space`
        )
        rmSync(win32.toNamespacedPath(join(inner, "key.")))
      })
    ))

  it.effect(
    "reads a listing of more than a megabyte, ending at the first entry not private",
    () =>
      withFolder((root) =>
        Effect.gen(function*() {
          const parent = yield* privateFolder(join(root, "state"))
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
        const folder = yield* privateFolder(join(parent, "state"))
        // Made in the private folder, it takes the folder's list and nothing of its own.
        mkdirSync(join(folder, "cache"))
        yield* AccessList.requirePrivate(folder)
        const log = join(folder, "engine.db-wal")
        writeFileSync(log, "")
        icacls(log, "/grant", "*S-1-1-0:(R)")
        const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
        assert.include(refused.reason, `${log} within it`)
        assert.include(yield* problemAt(log), "S-1-1-0 (Everyone)")
      })
    ))

  it.effect("refuses by its name, before any list is read, an entry named with a last period or space beside one named without", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        for (const name of ["key.", "key "]) {
          const folder = yield* privateFolder(join(parent, name === "key." ? "period" : "space"))
          // A private entry of the name an ordinary path reads, and one of the name as written that Users may read,
          // made through the extended form, which keeps a last period or space.
          writeFileSync(join(folder, "key"), "x")
          const entry = join(folder, name)
          writeFileSync(win32.toNamespacedPath(entry), "x")
          icacls(win32.toNamespacedPath(entry), "/grant", "*S-1-5-32-545:(R)")
          icacls(win32.toNamespacedPath(entry), "/setowner", "*S-1-5-19")
          // Its owner is read as named, not as the entry without its last period or space.
          assert.strictEqual(yield* FolderOwner.ownerOf(entry), "S-1-5-19", JSON.stringify(name))
          const folderList = yield* AccessList.read(folder)
          const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
          assert.strictEqual(refused.path, folder, JSON.stringify(name))
          assert.include(refused.reason, `${entry} within it has a name that ends in a period or a space`)
          assert.include(refused.reason, `remove it by its extended path, ${win32.toNamespacedPath(entry)}`)
          assert.deepStrictEqual(yield* AccessList.read(folder), folderList, JSON.stringify(name))
          assert.deepStrictEqual(readdirSync(folder).toSorted(), ["key", name].toSorted())
          rmSync(win32.toNamespacedPath(entry))
        }
      })
    ))

  it.effect("refuses, changing nothing, a private folder that holds a hard link to a file outside it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const outside = join(parent, "engine.db")
        writeFileSync(outside, "x")
        const folder = yield* privateFolder(join(parent, "state"))
        const link = join(folder, "engine.db")
        linkSync(outside, link)
        const outsideBefore = yield* AccessList.read(outside)
        const folderBefore = yield* AccessList.read(folder)
        const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
        assert.strictEqual(refused.path, folder)
        assert.include(refused.reason, `${link} within it is also a file of another name, a hard link`)
        assert.deepStrictEqual(yield* AccessList.read(outside), outsideBefore)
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
        yield* AccessList.requirePrivate(folder)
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

  it.effect("refuses a file whose own list leaves its owner its rights, though it names no one else", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const file = join(parent, "key")
        writeFileSync(file, "x")
        icacls(file, "/inheritance:r", "/grant:r", `*${yield* AccessList.user}:F`, "*S-1-5-18:F")
        assert.include(yield* problemAt(file), "no OWNER RIGHTS entry keeps it out")
      })
    ))

  it.effect(
    "walks again a folder whose walks stop at an entry another process removes or renames meanwhile",
    () =>
      withFolder((root) =>
        Effect.gen(function*() {
          const parent = yield* privateFolder(join(root, "state"))
          const cache = join(parent, "cache")
          mkdirSync(cache)
          for (let index = 0; index < 5_000; index++) writeFileSync(join(cache, `k${index}.result`), "x")
          // Another process changes what the folder holds as a running Engine changes what it caches, faster: a result
          // written under a partial name and renamed over its file, and another removed, about every 10 ms. At about
          // 45 such changes a second, cacls stopped at a changed entry in 5 of 30 walks of 5,000 files on a hosted
          // runner, so that one walk of 20 stops all but certainly, and ten in a row all but never.
          const churn = join(root, "churn.cjs")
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
    withFolder((root) =>
      Effect.gen(function*() {
        const parent = yield* privateFolder(join(root, "state"))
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
