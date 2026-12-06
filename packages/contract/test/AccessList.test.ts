// SPDX-License-Identifier: MIT
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import { listOf, machineAdministrator } from "./Lists.ts"

/** A user's security identifier, of the form Windows gives a local account's. */
const user = "S-1-5-21-3844424287-2097225502-1594716964-1001"

/** The built-in Administrator of another domain than this user's: an account ending in 500. */
const foreignAdministrator = "S-1-5-21-1111111111-2222222222-3333333333-500"

/** `text`, a list as the tests write it, as `fromWindows` gives one Windows keeps (`Lists.listOf`). */
const parsed = listOf

/**
 * The table of key files' access lists, `FileAccess.cases.json` beside this
 * file: each list as Windows keeps its entries, with the user it is judged
 * for and the Engine's verdict, which is this judge's. The file is plain data, kept
 * beside the other table the clients share, so that the Python SDK's tests
 * hold its own judge of a key file's list to the same cases.
 */
const FileAccessCases = Schema.Struct({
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
    problem: Schema.NullOr(Schema.String)
  }))
})

describe("AccessList.problemOf, of a key file, by the table the Python client reads too", () => {
  it("judges each list in the table as the table says, in its exact words", () => {
    const table = Schema.decodeUnknownSync(FileAccessCases)(
      JSON.parse(
        readFileSync(join(import.meta.dirname, "FileAccess.cases.json"), "utf8")
      )
    )
    // More than 20, so that a table that moved or lost its cases fails here rather than checking none.
    assert.isAbove(table.cases.length, 20)
    for (const { name, entries, problem } of table.cases) {
      const list = AccessList.fromWindows({
        protected: true,
        entries: entries?.map((entry) => ({ ...entry, account: entry.account ?? undefined }))
      })
      assert.strictEqual(AccessList.problemOf(list, table.user) ?? null, problem, name)
    }
  })
})

describe("AccessList.problemOf", () => {
  it("takes the list the Engine gives a private folder, and what a file in it gets, for private", () => {
    const list = parsed(`D:PAI(A;OICI;RC;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;${user})`)
    assert.isUndefined(AccessList.problemOf(list, user))
    assert.isTrue(AccessList.keepsOwnerOut(list))
    const inherited = parsed(`D:AI(A;ID;FA;;;${user})(A;ID;FA;;;SY)(A;ID;RC;;;OW)`)
    assert.isUndefined(AccessList.problemOf(inherited, user))
  })

  it("takes a grant to the Administrators group for none, and no account by the last number of its identifier", () => {
    const list = parsed(`D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;;FA;;;S-1-5-32-544)(A;;FA;;;${user})(A;;RC;;;OW)`)
    assert.isUndefined(AccessList.problemOf(list, user))
    // An account ending in 500, the built-in Administrator of its own domain, this machine's or another's, is named.
    for (const administrator of [machineAdministrator, foreignAdministrator]) {
      const granting = parsed(`D:AI(A;ID;FA;;;SY)(A;;FR;;;${administrator})(A;;FA;;;${user})(A;;RC;;;OW)`)
      assert.strictEqual(
        AccessList.problemOf(granting, user),
        `other users may read it (its access list lets ${administrator} read it)`
      )
    }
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

  it("refuses an entry with a condition, or of another kind, whomever it names, after naming a grant to another", () => {
    const why =
      "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which a "
      + "private folder's list does not hold"
    for (
      const entry of [
        `(XA;;FA;;;SY;(@User.Project == "a"))`,
        `(XA;OICI;FA;;;${user};(@User.Project == "a"))`,
        `(XA;;RC;;;OW;(Member_of {SID(BA)}))`,
        `(XD;;FR;;;WD;(@User.Project == "a"))`,
        "(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;WD)"
      ]
    ) {
      const list = parsed(`D:PAI(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)${entry}`)
      assert.strictEqual(AccessList.problemOf(list, user), why, entry)
      assert.strictEqual(AccessList.problemOf(list, user, { othersMayRead: true }), why, entry)
    }
    // Conditional entries around a plain grant to Users, as a list a user set may hold them: Users named.
    const around = parsed(
      `D:PAI(XA;OICI;FR;;;WD;(@User.Project == "a"))(A;OICI;FR;;;BU)(XA;OICI;FR;;;WD;(@User.Project == "b"))`
        + `(A;OICI;FA;;;${user})(A;OICI;RC;;;OW)`
    )
    assert.strictEqual(
      AccessList.problemOf(around, user),
      "other users may read it (its access list lets S-1-5-32-545 (Users) read it)"
    )
    assert.strictEqual(AccessList.problemOf(around, user, { othersMayRead: true }), why)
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
