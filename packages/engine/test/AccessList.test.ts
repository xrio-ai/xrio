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
import { release, tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { listOf, machineAdministrator } from "xrio-contract/test/Lists"
import { recordedRelease } from "xrio-contract/test/Spellings"
import { user } from "xrio-contract/test/StandIns"
import { fromWindows, keepsOwnerOut, problemOf } from "xrio-contract/windows"
import * as AccessList from "../src/AccessList.ts"
import * as NodeFfi from "../src/NodeFfi.ts"
import * as WindowsSecurity from "../src/WindowsSecurity.ts"
import { icacls } from "./Icacls.ts"

/**
 * The table of the folder that holds a state directory or a browser
 * directory, `ParentAccess.cases.json` in the contract's tests: each folder's
 * list as Windows keeps its entries, and its owner, with the user it is
 * judged for and the Engine's verdict, its list's words before its owner's.
 * The file is plain data, so that the Python SDK's tests hold the Python
 * client's own rule on that folder to the same cases.
 */
const ParentAccessCases = Schema.Struct({
  description: Schema.String,
  user: Schema.String,
  cases: Schema.Array(Schema.Struct({
    name: Schema.String,
    entries: Schema.NullOr(Schema.Array(Schema.Struct({
      type: Schema.Int,
      flags: Schema.Int,
      rights: Schema.Int,
      account: Schema.NullOr(Schema.String)
    }))),
    owner: Schema.String,
    problem: Schema.NullOr(Schema.String)
  }))
})

describe("AccessList.parentListProblem and ownerProblemOf, of a folder that holds one, by the table the Python client reads too", () => {
  it("judges each list and owner in the table as the table says, in its exact words, the list's first", () => {
    const table = Schema.decodeUnknownSync(ParentAccessCases, { onExcessProperty: "error" })(
      JSON.parse(readFileSync(new URL("../../contract/test/ParentAccess.cases.json", import.meta.url), "utf8"))
    )
    // More than 20, so that a table that moved or lost its cases fails here rather than checking none.
    assert.isAbove(table.cases.length, 20)
    for (const { name, entries, owner, problem } of table.cases) {
      const list = fromWindows({
        protected: true,
        entries: entries?.map((entry) => ({ ...entry, account: entry.account ?? undefined }))
      })
      const found = AccessList.parentListProblem(list, table.user) ?? AccessList.ownerProblemOf(owner, table.user)
      assert.strictEqual(found ?? null, problem, name)
    }
  })
})

/** The built-in Administrator of another domain than this user's: an account ending in 500. */
const foreignAdministrator = "S-1-5-21-1111111111-2222222222-3333333333-500"

/** `text`, a list as the tests write it, as the Engine reads it from Windows (`Lists.listOf`). */
const parsed = listOf

/** The two-letter rights the tests' lists name, by the masks they stand for. */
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

/** Whether `entry` is written with its condition: a conditional entry's, where it has one. */
const writesCondition = (entry: typeof WrittenEntry.Type) => entry.type.startsWith("X") && entry.condition !== ""

/** `entry` as a list writes it. */
const writeEntry = (entry: typeof WrittenEntry.Type) =>
  `(${entry.type};${entry.flags.join("")};${
    entry.asMask ? `0x${maskOf(entry.rights).toString(16)}` : entry.rights.join("")
  };;;${entry.trustee}${writesCondition(entry) ? `;${entry.condition}` : ""})`

const Lists = Arbitrary.all({
  control: Arbitrary.schema(Schema.Literals(["", "P", "AI", "PAI", "AR"])),
  entries: Arbitrary.array(Arbitrary.schema(WrittenEntry), { maxLength: 6 })
})

describe("AccessList.privateList, for every user", () => {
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
      const list = listOf(AccessList.privateList(identifier))
      assert.isUndefined(problemOf(list, identifier))
      assert.isUndefined(AccessList.folderListProblem(list, identifier))
      assert.isTrue(keepsOwnerOut(list))
    }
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
    assert.isUndefined(AccessList.passOnProblem(administrator, machineAdministrator))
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
    assert.isUndefined(problemOf(inheriting, user))
    assert.include(AccessList.folderListProblem(inheriting, user), "takes entries from the folder above it")
  })

  it("refuses an entry that denies, whoever it names, as one that passes on a deny of reading to this user", () => {
    for (const deny of [`(D;OIIO;FR;;;${user})`, "(D;;WD;;;WD)", "(D;OICI;FA;;;S-1-5-21-1-2-3-1002)"]) {
      const list = parsed(`D:PAI${deny}(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
      assert.isUndefined(problemOf(list, user), deny)
      assert.include(AccessList.folderListProblem(list, user), "denies", deny)
    }
  })

  it("refuses a grant to anyone but this user, the system, the administrators and OWNER RIGHTS, naming whom", () => {
    // A grant to the creator of what the folder will hold, which problemOf lets pass, is not of a private folder's.
    const list = parsed(`D:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`)
    assert.isUndefined(problemOf(list, user))
    assert.include(AccessList.folderListProblem(list, user), "S-1-3-0")
  })
})

describe("AccessList.folderListProblem, of an entry with a condition", () => {
  it("refuses a conditional grant to this user, the system, the administrators or OWNER RIGHTS, on the folder or passed on", () => {
    for (const trustee of [user, "SY", "BA", "OW"]) {
      for (const flags of ["", "OICI", "OICIIO"]) {
        const entry = `(XA;${flags};FA;;;${trustee};(@User.Project == "a"))`
        const list = parsed(`${AccessList.privateList(user)}${entry}`)
        assert.strictEqual(
          AccessList.folderListProblem(list, user),
          "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which a "
            + "private folder's list does not hold",
          entry
        )
        assert.include(AccessList.refusalOf(list, user), "name a folder that does not exist yet", entry)
      }
    }
  })
})

describe("AccessList, of another domain's Administrator", () => {
  it("refuses a grant to an account ending in 500 on a folder's own list, within it, and by the parent rule", () => {
    const own = AccessList.privateList(user)
    const folder = parsed(`${own}(A;OICI;FR;;;${foreignAdministrator})`)
    assert.strictEqual(
      AccessList.folderListProblem(folder, user),
      `other users may read it (its access list lets ${foreignAdministrator} read it)`
    )
    const toFile = AccessList.passedOn(parsed(own).entries ?? [], "File")
    const within = parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)(A;ID;FA;;;${foreignAdministrator})`)
    assert.include(
      AccessList.entryProblem(within, toFile, user),
      `others may change it (its access list lets ${foreignAdministrator} change it)`
    )
    const parent = parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;;0x4;;;${foreignAdministrator})`)
    assert.strictEqual(
      AccessList.parentListProblem(parent, user),
      `its access list lets ${foreignAdministrator} add, rename or delete what it holds`
    )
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
        ["(A;OICI;0x1301bf;;;AU)", "S-1-5-11 (Authenticated Users)"]
      ] as const
    ) {
      const list = parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)${entry}`)
      assert.include(AccessList.parentListProblem(list, user), named, entry)
    }
    assert.include(AccessList.parentListProblem({ entries: undefined, protected: false }, user), "no access list")
  })

  it("takes a grant to OWNER RIGHTS as the owner's, which its owner's own judgment holds, and refuses another account beside it", () => {
    const ownerRights = parsed(`D:PAI(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`)
    assert.isUndefined(AccessList.parentListProblem(ownerRights, user))
    assert.isUndefined(
      AccessList.parentListProblem(parsed(`D:PAI(A;OICI;FA;;;${user})(A;;0x1;;;OW)(A;;0x4;;;OW)`), user)
    )
    assert.include(
      AccessList.ownerProblemOf("S-1-5-32-545", user),
      "it is owned by S-1-5-32-545 (Users), another account"
    )
    assert.include(
      AccessList.parentListProblem(parsed(`D:PAI(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)(A;;0x2;;;BU)`), user),
      "S-1-5-32-545 (Users)"
    )
  })

  it("refuses one with an entry of another kind that holds for the folder itself, and passes over one passed on alone", () => {
    const own = AccessList.privateList(user)
    assert.include(
      AccessList.parentListProblem(parsed(`${own}(XA;;FA;;;WD;(@User.Project == "a"))`), user),
      "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which may let "
        + "another account add, rename or delete what it holds"
    )
    assert.isUndefined(AccessList.parentListProblem(parsed(`${own}(XA;OICIIO;FA;;;WD;(@User.Project == "a"))`), user))
  })
})

/** A folder's list that names this user, the system and the administrators, with `entry` beside them. */
const withEntry = (entry: string) => parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)${entry}`)

describe("AccessList.changeListProblem, of a folder on the way to a file that holds no secret", () => {
  it("takes a drive's root and a user's profile above the folders the tool reads, and refuses the root as one of them", () => {
    // A drive's root as Windows installs it: Users read, Authenticated Users add folders to it and pass on Modify.
    const root = parsed(
      `D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`
    )
    assert.isUndefined(AccessList.changeListProblem(root, user, "Above"))
    const profile = parsed(`D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${user})(A;;FR;;;BU)(A;OICIIO;0x1301bf;;;AU)`)
    for (const where of ["Above", "Read"] as const) {
      assert.isUndefined(AccessList.changeListProblem(profile, user, where))
    }
    assert.strictEqual(
      AccessList.changeListProblem(root, user, "Read"),
      "its access list lets S-1-5-11 (Authenticated Users) add a file or a folder to it, write in it or its "
        + "attributes, rename or delete it or what it holds, or change its list or its owner"
    )
  })

  it("refuses a grant to another account to write in it or its attributes, rename or delete, or change its list", () => {
    // Writing data or attributes is how a folder is made a link in place; the rest takes or renames a name.
    for (const rights of ["DC", "RP", "DT", "CR", "SD", "WD", "WO", "GA", "GW", "FA", "FW", "0x1301bf"]) {
      for (const where of ["Above", "Read"] as const) {
        assert.include(
          AccessList.changeListProblem(withEntry(`(A;;${rights};;;WD)`), user, where),
          "S-1-1-0 (Everyone)",
          `${rights}, ${where}`
        )
      }
    }
  })

  it("refuses a grant to add a folder for a folder the tool reads alone", () => {
    assert.isUndefined(AccessList.changeListProblem(withEntry("(A;;LC;;;BU)"), user, "Above"))
    assert.include(
      AccessList.changeListProblem(withEntry("(A;;LC;;;BU)"), user, "Read"),
      "S-1-5-32-545 (Users) add a file or a folder to it"
    )
  })

  it("passes over a read, a grant passed on alone, a deny, and one to OWNER RIGHTS, which the owner's judgment holds", () => {
    for (const entry of ["(A;;FR;;;WD)", "(A;OICIIO;FA;;;WD)", "(D;;FA;;;WD)", "(A;;FA;;;OW)"]) {
      assert.isUndefined(AccessList.changeListProblem(withEntry(entry), user, "Read"), entry)
    }
  })

  it("refuses a folder with no list, or with an entry of another kind that holds for it", () => {
    assert.include(
      AccessList.changeListProblem({ entries: undefined, protected: false }, user, "Above"),
      "it has no access list"
    )
    assert.include(
      AccessList.changeListProblem(withEntry(`(XA;;FR;;;WD;(@User.Project == "a"))`), user, "Above"),
      "an entry with a condition"
    )
    assert.isUndefined(
      AccessList.changeListProblem(withEntry(`(XA;OICIIO;FA;;;WD;(@User.Project == "a"))`), user, "Above")
    )
  })
})

/** A file's list that names this user, the system and the administrators, with `entry` beside them. */
const fileWith = (entry: string) => parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;FA;;;BA)${entry}`)

describe("AccessList.trustedInstaller, on the way to a file that holds no secret", () => {
  /** TrustedInstaller's security identifier but its last number, which names another account. */
  const lookalike = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478465"

  it("takes TrustedInstaller by its security identifier as a folder's owner and grantee, as a drive's root has it", () => {
    assert.strictEqual(AccessList.trustedInstaller, "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")
    assert.isUndefined(AccessList.wayOwnerProblemOf(AccessList.trustedInstaller, user))
    for (const where of ["Above", "Read"] as const) {
      assert.isUndefined(
        AccessList.changeListProblem(withEntry(`(A;OICI;FA;;;${AccessList.trustedInstaller})`), user, where)
      )
    }
    assert.isUndefined(AccessList.fileChangeProblem(fileWith(`(A;;FA;;;${AccessList.trustedInstaller})`), user))
  })

  it("refuses an identifier that differs in its last number, and the account's name, which a list never holds", () => {
    for (const owner of [lookalike, "NT SERVICE\\TrustedInstaller"]) {
      assert.include(AccessList.wayOwnerProblemOf(owner, user), `it is owned by ${owner}, another account`)
    }
    assert.include(AccessList.changeListProblem(withEntry(`(A;;FA;;;${lookalike})`), user, "Above"), lookalike)
  })

  it("stays another account wherever a folder is private, as the Engine's own judges read it", () => {
    assert.include(
      AccessList.ownerProblemOf(AccessList.trustedInstaller, user),
      `it is owned by ${AccessList.trustedInstaller}, another account`
    )
    assert.include(
      AccessList.parentListProblem(withEntry(`(A;;FA;;;${AccessList.trustedInstaller})`), user),
      AccessList.trustedInstaller
    )
  })
})

describe("AccessList.fileChangeProblem and passedToFileProblem, of a file that holds no secret", () => {
  it("takes a file others may read, and refuses one another account may write, append to, delete or take", () => {
    assert.isUndefined(AccessList.fileChangeProblem(fileWith("(A;ID;FR;;;BU)"), user))
    for (const rights of ["DC", "LC", "SD", "WD", "WO", "GW", "GA", "0x1301bf"]) {
      assert.strictEqual(
        AccessList.fileChangeProblem(fileWith(`(A;;${rights};;;BU)`), user),
        "its access list lets S-1-5-32-545 (Users) write to it, rename or delete it, or change its list or its owner",
        rights
      )
    }
  })

  it("refuses a folder that passes on to a file made in it a grant that lets another account change it", () => {
    // Passed on to files alone, so it holds for no folder on the way, and a skill file made in it takes it.
    const passing = withEntry("(A;OIIO;0x1301bf;;;WD)")
    assert.isUndefined(AccessList.changeListProblem(passing, user, "Read"))
    assert.strictEqual(
      AccessList.passedToFileProblem(passing, user),
      "what it passes on to a file made in it: its access list lets S-1-1-0 (Everyone) write to it, rename or "
        + "delete it, or change its list or its owner"
    )
    // A generic write passed on is the file's write, as Windows maps it.
    assert.include(AccessList.passedToFileProblem(withEntry("(A;OIIO;GW;;;BU)"), user), "S-1-5-32-545 (Users)")
    // Passed on to folders alone, it reaches no file.
    assert.isUndefined(AccessList.passedToFileProblem(withEntry("(A;CIIO;FA;;;WD)"), user))
    assert.isUndefined(AccessList.passedToFileProblem(withEntry("(A;OIIO;FR;;;WD)"), user))
  })

  it("refuses a folder that passes nothing on to a file or a folder made in it, or an entry that denies", () => {
    // Protected, with nothing passed on: Windows would give what is made the maker's default list.
    const passesNothing = parsed(`D:PAI(A;;FA;;;${user})(A;;FA;;;SY)`)
    assert.isUndefined(AccessList.changeListProblem(passesNothing, user, "Read"))
    assert.strictEqual(
      AccessList.passedToFileProblem(passesNothing, user),
      "what it passes on to a file made in it: it passes on nothing to a file made in it, so Windows would give the "
        + "file the default access list of the process that makes it, which is not read"
    )
    assert.strictEqual(
      AccessList.passedToFolder(passesNothing),
      "it passes on nothing to a folder made in it, so Windows would give the folder the default access list of the "
        + "process that makes it, which is not read"
    )
    // A deny passed on, of reading a file's data or of anything to a folder, whoever it names.
    assert.include(
      AccessList.passedToFileProblem(withEntry("(D;OIIO;0x1;;;WD)"), user),
      "it passes on to a file made in it an entry that denies"
    )
    assert.include(AccessList.passedToFolder(withEntry("(D;CIIO;FA;;;WD)")), "a folder made in it an entry that denies")
    // A deny of the folder itself alone is passed on to nothing.
    assert.isUndefined(AccessList.passedToFileProblem(withEntry("(D;;FA;;;WD)"), user))
  })

  it("gives the list a folder made in a folder takes, as Windows passes it on", () => {
    const made = AccessList.passedToFolder(withEntry("(A;OICIIO;FR;;;BU)"))
    assert.notStrictEqual(typeof made, "string")
    if (typeof made === "string") return
    assert.isFalse(made.protected)
    assert.isUndefined(AccessList.changeListProblem(made, user, "Read"))
    assert.isUndefined(AccessList.passedToFileProblem(made, user))
    const modify = AccessList.passedToFolder(withEntry("(A;OICIIO;0x1301bf;;;WD)"))
    assert.notStrictEqual(typeof modify, "string")
    if (typeof modify === "string") return
    assert.include(AccessList.changeListProblem(modify, user, "Above"), "S-1-1-0 (Everyone)")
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
    const list = parsed("D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;RC;;;OW)")
    assert.isUndefined(AccessList.refusalOf(list, machineAdministrator))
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
    assert.deepStrictEqual(passed(own, "File"), parsed(`D:AI(A;ID;RC;;;OW)(A;ID;FA;;;SY)(A;ID;FA;;;${user})`).entries)
    assert.deepStrictEqual(
      passed(own, "Folder"),
      parsed(`D:AI(A;OICIID;RC;;;OW)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${user})`).entries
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

  it("refuses an entry with a conditional entry, though its folder passes the very entry on, and whomever it names", () => {
    for (const trustee of ["SY", user, "BA", "OW"]) {
      const conditional = parsed(
        `D:PAI(A;OICI;FA;;;${user})(XA;OICI;FR;;;${trustee};(@User.Project == "a"))(A;OICI;RC;;;OW)`
      )
      const toConditional = AccessList.passedOn(conditional.entries ?? [], "File")
      const same = parsed(`D:AI(A;ID;FA;;;${user})(XA;ID;FR;;;${trustee};(@User.Project == "a"))(A;ID;RC;;;OW)`)
      assert.strictEqual(
        AccessList.entryProblem(same, toConditional, user),
        "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which a "
          + "private folder's list does not hold",
        trustee
      )
    }
  })

  it("refuses an entry its folder's list would leave private, where it grants another account a right", () => {
    const reading = parsed(`D:AI(A;ID;FR;;;BU)(A;ID;FA;;;${user})(A;ID;RC;;;OW)`)
    assert.include(AccessList.entryProblem(reading, toFile, user), "S-1-5-32-545 (Users)")
    assert.include(AccessList.entryProblem({ entries: undefined, protected: false }, toFile, user), "no access list")
  })
})

describe("AccessList.folderListProblem, for every list", () => {
  it.prop(
    "takes no list that denies, holds an entry with a condition, or still takes from the folder above it, for private",
    [Lists],
    ([{ control, entries }]) => {
      const text = `D:${control}${entries.map((entry) => writeEntry(entry)).join("")}`
      const list = listOf(text)
      assert.strictEqual(list.protected, control.includes("P"), text)
      if (!list.protected || entries.some((entry) => entry.type !== "A")) {
        assert.isDefined(AccessList.folderListProblem(list, user), text)
      }
      // An entry with a condition is refused within as well, whatever the folder passes on.
      if (entries.some((entry) => entry.type.startsWith("X"))) {
        assert.isDefined(AccessList.entryProblem(list, list.entries ?? [], user), text)
      }
    },
    { arbitrary: { runs: 500 } }
  )
})

/** Runs `script` in Windows PowerShell, given as its own text, so that nothing between reads it. */
const powershell = (script: string) =>
  execFileSync(
    win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, stdio: "ignore" }
  )

/** Sets the list `text` on the folder or file at `path`, through .NET, as a user may. */
const setList = (path: string, kind: "Directory" | "File", text: string) =>
  powershell(
    [
      "$ErrorActionPreference = 'Stop'",
      `$path = '${path}'`,
      `$security = [System.IO.${kind}]::GetAccessControl($path)`,
      `$security.SetSecurityDescriptorSddlForm('${text}')`,
      `[System.IO.${kind}]::SetAccessControl($path, $security)`
    ].join("\n")
  )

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

/** Why the entry at `path` is not private to this user, by the list read there (`problemOf`). */
const problemAt = (path: string) =>
  Effect.map(
    Effect.all([AccessList.read(path), AccessList.user]),
    ([list, identifier]) => problemOf(list, identifier)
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
    "reads a folder of 8,000 entries with long names, ending at the first entry not private",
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

  it.effect("refuses by its name, before any list is read, an entry named with a last period or space beside one named without, which a read of that name reaches", () =>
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
          // Read by itself, it is read as Windows reads its name, which is the entry of the name without its end.
          assert.deepStrictEqual(
            yield* AccessList.readEntry(entry),
            yield* AccessList.readEntry(join(folder, "key")),
            JSON.stringify(name)
          )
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

  it.effect("takes a private folder holding names this Windows reads as files, and refuses one holding a name it reads as a device", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // A device's name with an extension, or with spaces before it, is a file's name to the release the spellings
        // were recorded on, as it is not to Windows 10; the read takes it as the Windows it runs on reads it, so those
        // names are held only on that release.
        const taken = yield* privateFolder(join(parent, "taken"))
        const byRelease = release() === recordedRelease ? ["AUX .json", "aux.json", "CON"] : []
        for (const name of ["AUX\u00A0.json", ...byRelease]) {
          writeFileSync(win32.toNamespacedPath(join(taken, name)), "{}")
        }
        assert.isUndefined(yield* AccessList.problemWithin(taken))
        // The null device's name is the device's to every Windows.
        const refusedFolder = yield* privateFolder(join(parent, "refused"))
        const entry = join(refusedFolder, "NUL")
        writeFileSync(win32.toNamespacedPath(entry), "{}")
        const refused = yield* Effect.flip(AccessList.requirePrivate(refusedFolder))
        assert.include(refused.reason, "Windows reads it as \\\\.\\NUL, which names no drive and no share")
        rmSync(win32.toNamespacedPath(entry))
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

  it.effect("takes a folder made with the private list in one call alone, and what is made in it, at the next open too", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        const identifier = yield* AccessList.user
        // Made by Windows' own call with the private form's descriptor and nothing set after, the marking that
        // follows it left out, so that its list lacks the mark Windows gives a list passed on automatically, as a
        // failed marking leaves it: what is made in it still takes the folder's entries as inherited, which is what
        // the walk judges. Made in this process, since a first start of Windows PowerShell on a hosted runner took
        // longer than the whole case may.
        const folder = join(parent, "described")
        const functions = (yield* WindowsSecurity.functionsOf(folder, NodeFfi.load(), process.versions.node)).folder
        const unmarked: WindowsSecurity.FolderFunctions = {
          ...functions,
          security: { ...functions.security, SetSecurityInfo: () => 0 }
        }
        assert.isTrue(yield* WindowsSecurity.makeFolderWith(unmarked, folder, AccessList.privateList(identifier)))
        yield* AccessList.requirePrivate(folder)
        writeFileSync(join(folder, "file"), "x")
        mkdirSync(join(folder, "folder"))
        writeFileSync(join(folder, "folder", "file"), "x")
        yield* AccessList.requirePrivate(folder)
        assert.isTrue(((yield* AccessList.read(join(folder, "file"))).entries ?? []).every((entry) => entry.inherited))
      })
    ))

  it.effect("makes a folder private in the one call that makes it, whatever its name holds, and leaves nothing beside it", () =>
    withFolder((parent) =>
      Effect.gen(function*() {
        // A parent that lets other users add to what it holds, as a drive's root does.
        icacls(parent, "/grant", "*S-1-5-32-545:(OI)(CI)(M)")
        // A space, a quote, a dollar sign and a backtick, each made into the folder's name as it is.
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
    "passes over the entries another process removes or renames while a folder is read",
    () =>
      withFolder((root) =>
        Effect.gen(function*() {
          const parent = yield* privateFolder(join(root, "state"))
          const cache = join(parent, "cache")
          mkdirSync(cache)
          for (let index = 0; index < 5_000; index++) writeFileSync(join(cache, `k${index}.result`), "x")
          // Another process changes what the folder holds as a running Engine changes what it caches, faster: a result
          // written under a partial name and renamed over its file, and another removed, about every 10 ms, so that
          // entries listed are gone, or another file, by the time each is read.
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

  it.effect("refuses by its name, before any entry is read, one whose name readdir could not give whole", () =>
    withFolder((root) =>
      Effect.gen(function*() {
        const parent = yield* privateFolder(join(root, "state"))
        // An entry Users may read, which a read of its list would refuse, named before the others.
        writeFileSync(join(parent, "a"), "x")
        icacls(join(parent, "a"), "/grant", "*S-1-5-32-545:(R)")
        // A name of an unpaired surrogate of UTF-16, which Windows keeps and readdir gives with U+FFFD in its place,
        // made through .NET, which writes the name as Windows holds it.
        const surrogate = (verb: string) =>
          powershell(
            [
              "$ErrorActionPreference = 'Stop'",
              `$path = [System.IO.Path]::Combine('${parent}', [string][char]0xD800 + 'key')`,
              verb === "make" ? "[System.IO.File]::WriteAllText($path, 'x')" : "[System.IO.File]::Delete($path)"
            ].join("\n")
          )
        surrogate("make")
        try {
          const listed = readdirSync(parent).find((name) => name !== "a") ?? ""
          assert.include(listed, "\uFFFD")
          const why =
            `${join(parent, listed)} within it has a name that holds U+FFFD, which stands for what could not be `
            + "read whole, so its own name is not known: rename it"
          assert.include((yield* Effect.flip(AccessList.requirePrivate(parent))).reason, why)
          // A sibling of the very name readdir gave, U+FFFD written as itself, which Users may read: refused by the
          // name alike, before either list is read.
          writeFileSync(join(parent, listed), "x")
          icacls(join(parent, listed), "/grant", "*S-1-5-32-545:(R)")
          assert.deepStrictEqual(readdirSync(parent).filter((name) => name === listed).length, 2)
          assert.include((yield* Effect.flip(AccessList.requirePrivate(parent))).reason, why)
          rmSync(join(parent, listed))
        } finally {
          surrogate("remove")
        }
        // A name that holds U+FFFD itself is refused alike, since readdir gives the two the same.
        const named = join(parent, "caf\uFFFD")
        writeFileSync(named, "x")
        assert.include(yield* AccessList.problemWithin(parent), `${named} within it has a name that holds U+FFFD`)
        rmSync(named)
        assert.include(
          yield* AccessList.problemWithin(parent),
          `${join(parent, "a")} within it: other users may read it`
        )
      })
    ))

  it.effect("refuses, changing nothing, a folder or an entry within whose list holds an entry with a condition, whomever it names", () =>
    withFolder((root) =>
      Effect.gen(function*() {
        const identifier = yield* AccessList.user
        const why = "its access list holds an entry with a condition, or of another kind than a plain grant or deny, "
          + "which a private folder's list does not hold"
        // A grant to SYSTEM that holds under a condition, on the private form, which nothing in the form needs.
        const system = yield* privateFolder(join(root, "system"))
        setList(system, "Directory", `${AccessList.privateList(identifier)}(XA;OICI;FA;;;SY;(@User.Project == "a"))`)
        // Grants to Users under conditions around a plain one, as the list a user set may hold them.
        const around = yield* privateFolder(join(root, "around"))
        setList(
          around,
          "Directory",
          `D:PAI(XA;OICI;FR;;;WD;(@User.Project == "a"))(A;OICI;FR;;;BU)(XA;OICI;FR;;;WD;(@User.Project == "b"))`
            + `(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`
        )
        for (const [folder, named] of [[system, why], [around, "S-1-5-32-545 (Users)"]] as const) {
          const before = yield* AccessList.read(folder)
          const refused = yield* Effect.flip(AccessList.requirePrivate(folder))
          assert.strictEqual(refused.path, folder)
          assert.include(refused.reason, named)
          assert.include(refused.reason, "xrio changes no folder that was already there")
          assert.deepStrictEqual(yield* AccessList.read(folder), before)
        }
        // Within a private folder, a file given a grant of its own to this user under a condition.
        const state = yield* privateFolder(join(root, "state"))
        const key = join(state, "key")
        writeFileSync(key, "x")
        yield* AccessList.requirePrivate(state)
        setList(
          key,
          "File",
          `D:AI(XA;;FA;;;${identifier};(@User.Project == "a"))(A;ID;FA;;;${identifier})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`
        )
        const within = yield* Effect.flip(AccessList.requirePrivate(state))
        assert.strictEqual(within.path, state)
        assert.include(within.reason, `${key} within it: ${why}`)
      })
    ))

  it.effect("refuses, naming the entry, a folder that holds a file whose list this user may not read", () =>
    withFolder((root) =>
      Effect.gen(function*() {
        const parent = yield* privateFolder(join(root, "state"))
        writeFileSync(join(parent, "a"), "x")
        const hidden = join(parent, "b")
        writeFileSync(hidden, "x")
        // Reading its list is denied to this user and to its owner, which may otherwise always read it.
        icacls(hidden, "/deny", `*${yield* AccessList.user}:(RC)`, "*S-1-3-4:(RC)")
        // Opened with backup semantics where this account's backup privilege is enabled, as a hosted runner's is, and
        // not opened at all where it is not.
        assert.oneOf((yield* AccessList.problemWithin(parent)) ?? "", [
          `${hidden} within it: this user may not read its access list`,
          `${hidden} within it: it could not be opened to read its access list`
        ])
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
