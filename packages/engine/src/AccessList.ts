// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, PlatformError, Schema } from "effect"
import type { Dirent } from "node:fs"
import { readdir } from "node:fs/promises"
import { win32 } from "node:path"
import {
  type AccessList,
  administratorsGroup,
  type Entry,
  fromWindows,
  genericAll,
  genericExecute,
  genericRead,
  genericRights,
  genericWrite,
  isAdministrator,
  named,
  ownerRights,
  problemOf,
  type SecurityCallFailed,
  system,
  writeDac,
  writeOwner
} from "xrio-contract/windows"
import * as WindowsSecurity from "./WindowsSecurity.ts"

/**
 * Windows keeps no mode bits: who may read or change a folder or a file is
 * its access list, which `0700` and `0600` do not touch, and Node reports a
 * mode there that its list does not decide: on a hosted Windows runner,
 * `0666` for each regular file and folder, whatever its list. This
 * module reads access lists through `node:ffi`, from a handle on each entry,
 * as the entries Windows keeps, and judges them as Linux's checks judge
 * mode bits; it makes a private folder through `node:ffi` too, and reads
 * this user from the process's token (`WindowsSecurity`), starting no program.
 * A file's list is judged, and an entry read, as the contract does it
 * (`problemOf`, `entryWith`, of `xrio-contract/windows`), so that a client holds the key
 * file to what the Engine does; a folder's lists are judged here.
 *
 * `xrio` never changes the list of a folder that was already there, since
 * another account may already have reached it or what it holds, and its
 * owner may have changed what it holds and put it back. It uses such a
 * folder only when it is already private in the one form a folder it makes
 * is given (`folderListProblem`), with each entry within holding exactly the
 * list the folder passes on to it (`entryProblem`), and otherwise refuses
 * it, saying in words what is not private and what a private folder's list
 * is, for the user to name another folder or make this one private once they
 * have checked what it holds (`refusalOf`). An owner may read and change its
 * entry's list whatever the list says, so the owner of a state directory or
 * a browser directory, and of the folder it is in, is read too, from the
 * same handle as its list (`readEntry`), and must be this user, the system
 * or the administrators (`ownerProblemOf`). The private list gives any other
 * owner of what the folder holds nothing but reading the list (OWNER
 * RIGHTS). A folder's list does not keep other accounts from what it holds
 * as a `0700` folder does on Linux: Windows lets any account open a file by
 * its full path through folders it may not list, so each entry within is
 * judged too.
 */

/** An access list cannot be read or set: why, with the entry it is about. */
export class AccessListUnavailable extends Schema.TaggedError<AccessListUnavailable>()("AccessListUnavailable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/** An access list as read, and one of its entries: the contract's, which the judges here take. */
export type { AccessList, Entry }

/**
 * Whether a private folder's list may name `trustee`, a security
 * identifier, when it is private to `user`: as this user, the system, the
 * administrators or OWNER RIGHTS.
 */
const mayBeNamed = (trustee: string, user: string) =>
  trustee === user || trustee === system || trustee === ownerRights || isAdministrator(trustee)

/**
 * Whether a folder passes `entry` on to every file and folder made within
 * it, at any depth: it is passed on to files (`OI`) and to folders (`CI`),
 * and not to their entries alone (`NP`).
 */
const passedOnWhole = (entry: Entry) => entry.objectInherit && entry.containerInherit && !entry.noPropagate

/** Every right a file or folder has, as `FA` writes them. */
const allFileRights = 0x001f01ff

/** Whether `entry` gives every right: each a file has, or the generic right that stands for them all. */
const givesAll = (entry: Entry) => (entry.rights & genericAll) !== 0 || (entry.rights & allFileRights) === allFileRights

/**
 * Why a folder with `list`, private to `user` itself (`problemOf`), would
 * not make what is made in it so, or `undefined` when it would. It must pass
 * on to every file and folder made within it, at any depth, both a grant of
 * every right to `user`, so that the Engine can open again what it made
 * there, and an OWNER RIGHTS entry, so that what it makes there does not
 * leave its owner its rights and get refused as it is read.
 */
export const passOnProblem = (list: AccessList, user: string): string | undefined => {
  const passedOn = (list.entries ?? []).filter((entry) => entry.type === "Allow" && passedOnWhole(entry))
  if (!passedOn.some((entry) => entry.trustee === user && givesAll(entry))) {
    return "this user could not open again what is made in it, since it passes on no grant of every right to this "
      + "user to all it holds"
  }
  if (!passedOn.some((entry) => entry.trustee === ownerRights)) {
    return "what is made in it would leave its owner its rights, since it passes on no OWNER RIGHTS entry to all it holds"
  }
  return undefined
}

/**
 * Why `list`, a folder's own, is not in the one form in which a folder
 * `xrio` opens is private to `user`, a security identifier, or `undefined`
 * when it is. The first reason found is given, and a right another account
 * has, which `problemOf` names, comes first. The form:
 *
 * - private to this user itself (`problemOf`);
 * - protected, so that a grant made later on the folder above reaches
 *   neither the folder nor what it holds;
 * - holding no entry that denies, whoever it names: which groups this user
 *   is in is not read, so a deny of any of them might keep this user from
 *   what the Engine makes in the folder;
 * - granting to no one but this user, the system, the administrators and
 *   OWNER RIGHTS;
 * - making what is made in it private (`passOnProblem`).
 *
 * Each entry within it is judged as well (`entryProblem`).
 */
export const folderListProblem = (list: AccessList, user: string): string | undefined => {
  const own = problemOf(list, user)
  if (own !== undefined || list.entries === undefined) return own
  if (!list.protected) {
    return "it takes entries from the folder above it, so a grant made there later would reach it and all it holds"
  }
  if (list.entries.some((entry) => entry.type === "Deny")) {
    return "its access list holds an entry that denies, which may keep this user from what is made in it"
  }
  const others = new Set(
    list.entries.map((entry) => entry.trustee).filter((trustee) => !mayBeNamed(trustee, user))
  )
  if (others.size > 0) {
    return `its access list names ${[...others].map(named).join(", ")}, where a private folder's names only this `
      + "user, the system, the administrators and OWNER RIGHTS"
  }
  if (
    !list.entries.some((entry) =>
      entry.type === "Allow" && !entry.inheritOnly && entry.trustee === user && givesAll(entry)
    )
  ) {
    return "this user could not make anything in it, since its access list gives this user every right only on what "
      + "it holds, not on the folder itself"
  }
  return passOnProblem(list, user)
}

/** What an entry within a folder is, for what the folder passes on to it. */
export type EntryKind = "File" | "Folder"

/**
 * The rights a file or folder takes for `rights`, which an entry passed on
 * to it holds for it: each generic right as the rights of a file or folder
 * it stands for, which Windows maps alike for both.
 */
const asFileRights = (rights: number) =>
  [
    [genericRead, 0x00120089],
    [genericWrite, 0x00120116],
    [genericExecute, 0x001200a0],
    [genericAll, allFileRights]
  ].reduce(
    (mask, [generic = 0, specific = 0]) => ((rights & generic) === 0 ? mask : (mask | specific) >>> 0),
    (rights & ~genericRights) >>> 0
  )

/**
 * The entries Windows gives a file or a folder, by `kind`, made in a folder
 * whose entries are `entries`, as each is passed on: to a file, each passed
 * on to files (`OI`), holding for it, its generic rights as the rights they
 * stand for; to a folder, each passed on to folders (`CI`), holding for it
 * and, unless it is passed on no further (`NP`), passed on again as it was,
 * which Windows gives as two entries where its rights are generic, one
 * holding for the folder with the rights they stand for and one passing on
 * the generic rights alone; and each passed on to files alone, unless no
 * further, through the folder to what it will hold, holding nothing for the
 * folder itself. A file and a folder take different entries from the same
 * folder, so each is held to its own. Each is inherited (`ID`).
 */
export const passedOn = (entries: ReadonlyArray<Entry>, kind: EntryKind): ReadonlyArray<Entry> =>
  entries.flatMap((entry): ReadonlyArray<Entry> => {
    const holding: Entry = {
      type: entry.type,
      trustee: entry.trustee,
      inherited: true,
      rights: asFileRights(entry.rights),
      inheritOnly: false,
      objectInherit: false,
      containerInherit: false,
      noPropagate: false
    }
    if (kind === "File") return entry.objectInherit ? [holding] : []
    if (!entry.containerInherit) {
      return entry.objectInherit && !entry.noPropagate
        ? [{ ...holding, rights: entry.rights, inheritOnly: true, objectInherit: true }]
        : []
    }
    if (entry.noPropagate) return [holding]
    const onward: Entry = {
      ...holding,
      rights: entry.rights,
      objectInherit: entry.objectInherit,
      containerInherit: true
    }
    return (entry.rights & genericRights) === 0 ? [onward] : [holding, { ...onward, inheritOnly: true }]
  })

/** `entry` as one compared with another: its type, its flags, its rights and whom it is about. */
const entryKey = (entry: Entry) =>
  [
    entry.type,
    entry.inheritOnly,
    entry.inherited,
    entry.objectInherit,
    entry.containerInherit,
    entry.noPropagate,
    entry.rights,
    entry.trustee
  ].join(";")

/** The accounts `entries` are about, each once, as a refusal names them. */
const accountsOf = (entries: ReadonlyArray<Entry>) =>
  [...new Set(entries.map((entry) => named(entry.trustee)))].join(", ")

/**
 * Why an entry within a private folder, whose list is `list`, is not private
 * to `user`, a security identifier, as all a private folder holds must be,
 * or `undefined` when it is: private to this user (`problemOf`), and with
 * exactly the entries `passed`, which the folder passes on to it
 * (`passedOn`): the same accounts with the same rights, each a plain grant
 * and inherited, nothing more and nothing less. An entry marked inherited is
 * not therefore the folder's: a file moved in from another folder of the
 * same volume keeps the entries it took there, a deny of this user's reading
 * among them, so that the Engine could not use what it accepted; and an
 * entry of its own may have been given by an account that could change the
 * list before the folder was private.
 */
export const entryProblem = (list: AccessList, passed: ReadonlyArray<Entry>, user: string): string | undefined => {
  const problem = problemOf(list, user)
  if (problem !== undefined || list.entries === undefined) return problem
  const ending = "where all a private folder holds takes its access list from the folder alone"
  if (list.protected) return `it takes nothing from the folder it is in, ${ending}`
  if (list.entries.some((entry) => !entry.inherited)) return `its access list holds an entry of its own, ${ending}`
  const left = new Map<string, number>()
  for (const entry of passed) left.set(entryKey(entry), (left.get(entryKey(entry)) ?? 0) + 1)
  const extra: Array<Entry> = []
  for (const entry of list.entries) {
    const count = left.get(entryKey(entry)) ?? 0
    if (count > 0) left.set(entryKey(entry), count - 1)
    else extra.push(entry)
  }
  const missing = passed.filter((entry) => {
    const count = left.get(entryKey(entry)) ?? 0
    if (count > 0) left.set(entryKey(entry), count - 1)
    return count > 0
  })
  if (extra.length === 0 && missing.length === 0) return undefined
  const differences = [
    ...(extra.some((entry) => entry.type === "Deny")
      ? ["holds an entry that denies, which the folder passes on to nothing"]
      : []),
    ...(extra.length === 0 ? [] : [`holds entries the folder does not pass on to it, for ${accountsOf(extra)}`]),
    ...(missing.length === 0 ? [] : [`lacks the entries the folder passes on to it for ${accountsOf(missing)}`])
  ]
  return `its access list ${differences.join(", and ")}, ${ending}`
}

/**
 * Adding a file or a folder to a folder, or removing what it holds; or
 * changing the folder's list or its owner, by which an account could give
 * itself either; or every right.
 */
const holdingRights = 0x00000002 | 0x00000004 | 0x00000040 | writeDac | writeOwner | genericWrite | genericAll

/**
 * NT SERVICE\TrustedInstaller, by its fixed security identifier, never its
 * name: the account Windows' own servicing runs as, which owns a drive's root
 * and the system's folders as Windows installs them. Only the system acts as
 * it, so on the way to a file that holds no secret it is one of the system's
 * (`changeListProblem`, `wayOwnerProblemOf`).
 */
export const trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"

/**
 * Whether `trustee`, a security identifier, is an account but `user`, the
 * system and the administrators. A grant to OWNER RIGHTS gives its rights to
 * the entry's owner alone, so it is judged as the owner is
 * (`ownerProblemOf`), which every caller of the judges here judges too: it is
 * none of another account's.
 */
const isAnother = (trustee: string, user: string) =>
  trustee !== user && trustee !== system && trustee !== ownerRights && !isAdministrator(trustee)

/** Whether `trustee` is another account on the way to a file that holds no secret: as `isAnother`, TrustedInstaller aside. */
const isAnotherOnTheWay = (trustee: string, user: string) => trustee !== trustedInstaller && isAnother(trustee, user)

/**
 * The accounts but `user`, the system and the administrators that `entries`
 * grant any of `rights` on the entry they are about, each named once: what
 * holds for the entry itself, what it takes from above included, and not
 * what is only passed on.
 */
const othersGranted = (
  entries: ReadonlyArray<Entry>,
  rights: number,
  user: string,
  another: (trustee: string, user: string) => boolean = isAnother
) =>
  [
    ...new Set(
      entries.filter((entry) => entry.type === "Allow" && !entry.inheritOnly && (entry.rights & rights) !== 0)
        .map((entry) => entry.trustee).filter((trustee) => another(trustee, user))
    )
  ].map(named).join(", ")

/** Why `list` is refused before its grants are read: it has none, or an entry this module does not read. */
const unreadListProblem = (list: AccessList, what: string): string | undefined =>
  list.entries === undefined
    ? `it has no access list, so any account may ${what}`
    : list.entries.some((entry) => entry.type === "Other" && !entry.inheritOnly)
    ? "its access list holds an entry with a condition, or of another kind than a plain grant or deny, which may "
      + `let another account ${what}`
    : undefined

/**
 * Why a folder with `list` lets an account but `user`, a security
 * identifier, the system and the administrators add, rename or delete an
 * entry in it, by an entry of its list that holds for the folder itself,
 * what it takes from above included, or `undefined` when it lets none. Such
 * an account could make a folder in it before `xrio` does, or put one of its
 * own in the place of one it holds, so a state directory or a browser
 * directory is opened only in a folder that lets none. A grant to OWNER
 * RIGHTS is judged as the owner is (`isAnother`).
 */
export const parentListProblem = (list: AccessList, user: string): string | undefined => {
  const unread = unreadListProblem(list, "add, rename or delete what it holds")
  if (unread !== undefined || list.entries === undefined) return unread
  const others = othersGranted(list.entries, holdingRights, user)
  return others === "" ? undefined : `its access list lets ${others} add, rename or delete what it holds`
}

/**
 * Writing a file's data or a folder's new files, and the attributes and
 * extended attributes either keeps, by which a folder or a file can be made
 * a link in place; removing what a folder holds, or the entry itself, which
 * a rename needs too; changing its list or its owner, by which an account
 * could give itself any of these; or every right.
 */
const changingRights = 0x00000002 | 0x00000010 | 0x00000040 | 0x00000100 | 0x00010000 | writeDac | writeOwner
  | genericWrite | genericAll

/** Adding a folder to a folder, or appending to a file, which a generic write gives with the rest. */
const addingRights = 0x00000004

/**
 * Where a folder is on the way to a file that holds no secret: `"Above"` the
 * folder the tool lists, or a folder whose entries the tool reads, the
 * tool's skills folder and the skill's own (`"Read"`).
 */
export type WayFolder = "Above" | "Read"

/**
 * Why a folder with `list`, on the way to a file that holds no secret, as
 * `where` places it (`WayFolder`), lets an account but `user`, a security
 * identifier, the system and the administrators change the way, or
 * `undefined` when it lets none, by an entry that holds for the folder
 * itself, what it takes from above included: write in it or its attributes,
 * rename or delete it or what it holds, or change its list or its owner; and
 * for a folder the tool reads, add a file or a folder to it, which the tool
 * would read as a skill or beside one, or which could take the file's place
 * before it is written. A right to add a folder to a folder above those is
 * no reason to refuse it, as a drive's root gives Authenticated Users: it
 * cannot take the place of a name already on the way. A grant to OWNER
 * RIGHTS is judged as the owner is (`isAnother`), and one to TrustedInstaller
 * is the system's (`trustedInstaller`).
 */
export const changeListProblem = (list: AccessList, user: string, where: WayFolder): string | undefined => {
  const unread = unreadListProblem(list, "change it or what it holds")
  if (unread !== undefined || list.entries === undefined) return unread
  const others = othersGranted(
    list.entries,
    where === "Read" ? changingRights | addingRights : changingRights,
    user,
    isAnotherOnTheWay
  )
  return others === "" ?
    undefined :
    `its access list lets ${others} ${
      where === "Read" ? "add a file or a folder to it, " : ""
    }write in it or its attributes, rename or delete it or what it holds, or change its list or its owner`
}

/**
 * Why a file with `list`, that holds no secret, lets an account but `user`,
 * a security identifier, the system and the administrators change it, or
 * `undefined` when it lets none, by an entry that holds for the file, what
 * it takes from its folder included: write or append to it, its attributes
 * among what it holds, rename or delete it, or change its list or its owner.
 * A grant to OWNER RIGHTS is judged as the owner is (`isAnother`), and one to
 * TrustedInstaller is the system's (`trustedInstaller`).
 */
export const fileChangeProblem = (list: AccessList, user: string): string | undefined => {
  const unread = unreadListProblem(list, "change it")
  if (unread !== undefined || list.entries === undefined) return unread
  const others = othersGranted(
    list.entries.map((entry) => ({ ...entry, rights: asFileRights(entry.rights) })),
    changingRights | addingRights,
    user,
    isAnotherOnTheWay
  )
  return others === "" ?
    undefined :
    `its access list lets ${others} write to it, rename or delete it, or change its list or its owner`
}

/**
 * Why an entry of `kind` made in a folder that passes it `passed` would not
 * take a list this module can judge from the folder alone, or `undefined`
 * when it would: with nothing passed on, Windows gives it the default list of
 * the process that makes it, which is not read here; and an entry that
 * denies, whoever it names, may keep this user, or the tool reading as this
 * user, from what is made, since which groups this user is in is not read.
 */
const passedProblem = (passed: ReadonlyArray<Entry>, kind: "file" | "folder"): string | undefined =>
  passed.length === 0
    ? `it passes on nothing to a ${kind} made in it, so Windows would give the ${kind} the default access list of the `
      + "process that makes it, which is not read"
    : passed.some((entry) => entry.type === "Deny")
    ? `it passes on to a ${kind} made in it an entry that denies, which may keep this user from reading it`
    : undefined

/**
 * Why a file made in a folder with `list` would let another account change
 * it, or might not be readable by this user, or `undefined` when neither:
 * judged by the entries the folder passes on to a file (`passedOn`), which
 * must be some, and none that denies (`passedProblem`), and must let no
 * other account change the file (`fileChangeProblem`). Such a grant holds for
 * no folder on the way, so `changeListProblem` passes it over; and a file
 * made in the folder, as the skill file is, takes it.
 */
export const passedToFileProblem = (list: AccessList, user: string): string | undefined => {
  if (list.entries === undefined) return fileChangeProblem(list, user)
  const passed = passedOn(list.entries, "File")
  const problem = passedProblem(passed, "file") ?? fileChangeProblem({ protected: false, entries: passed }, user)
  return problem === undefined ? undefined : `what it passes on to a file made in it: ${problem}`
}

/**
 * The list a folder made in a folder with `list` takes (`passedOn`), as
 * `changeListProblem` and `passedToFileProblem` judge it, or why it would
 * take none this module can judge (`passedProblem`): so that a folder that
 * would be refused once made is not made.
 */
export const passedToFolder = (list: AccessList): AccessList | string => {
  if (list.entries === undefined) return list
  const passed = passedOn(list.entries, "Folder")
  return passedProblem(passed, "folder") ?? { protected: false, entries: passed }
}

/**
 * Why a folder owned by `owner`, a security identifier, on the way to a file
 * that holds no secret, may be changed by another account, `user` being this
 * user's, or `undefined` when it may not: as `ownerProblemOf`, but that
 * TrustedInstaller, by its security identifier, is the system's
 * (`trustedInstaller`), as Windows gives it a drive's root.
 */
export const wayOwnerProblemOf = (owner: string, user: string): string | undefined =>
  owner === trustedInstaller ? undefined : ownerProblemOf(owner, user)

/**
 * Why an entry owned by `owner`, a security identifier, is not this user's
 * to keep private, `user` being this user's, or `undefined` when it is: its
 * owner must be this user, the system or the Administrators group, since an
 * owner may change the entry's list whatever the list says, and so give
 * itself any right, or put another entry in the place of one the folder
 * holds. An administrator may take any entry's ownership anyway.
 */
export const ownerProblemOf = (owner: string, user: string): string | undefined =>
  owner === user || owner === system || owner === administratorsGroup
    ? undefined
    : `it is owned by ${named(owner)}, another account, which may change its access list whatever the list says`

/**
 * The one private form of a folder's access list, as a refusal says it in
 * words (`folderListProblem`).
 */
const privateForm = "a private folder's access list gives this user every right, on the folder and passed on to all it "
  + "holds; holds an OWNER RIGHTS entry that allows reading the list alone, for the folder itself and passed on to "
  + "all it holds; may give the system "
  + "and the administrators any right; names no other account; holds no entry that denies; and takes nothing from the "
  + "folder above it"

/**
 * What a refusal of a folder that was already there says to do, since
 * `xrio` changes none: name a folder that does not exist yet, which `xrio`
 * makes private from the call that makes it, or make this one private, by
 * the form in words (`privateForm`), and run again. It gives no commands:
 * steps that are right for any list a folder may hold, in an order that
 * never gives another account a right on the way, quoted for any name, serve
 * only a folder a user made by hand, which they know better.
 */
const waysOn = "xrio changes no folder that was already there: name a folder that does not exist yet, and xrio "
  + `makes it private, or check what this one holds, make it private and run again, where ${privateForm}`

/**
 * Why `xrio` does not use a folder whose own list is `list` as one private
 * to `user`, a security identifier, or `undefined` when it may: what in its
 * list is not the one private form (`folderListProblem`), and the ways on
 * (`waysOn`).
 */
export const refusalOf = (list: AccessList, user: string): string | undefined => {
  const problem = folderListProblem(list, user)
  return problem === undefined ? undefined : `${problem}, and ${waysOn}`
}

/** `error`, an entry's security not read, or a call that makes a folder or reads this user failed, as this module's. */
const unreadable = (error: SecurityCallFailed) => new AccessListUnavailable({ path: error.path, reason: error.reason })

/** What the entry at a path is, read from one handle on it (`readEntry`). */
export interface Read {
  /** A file or a folder. */
  readonly kind: "File" | "Folder"
  /** Whether it is a link or a junction, read as itself. */
  readonly reparsePoint: boolean
  /** How many names the file has. */
  readonly links: number
  /** Its owner, a security identifier. */
  readonly owner: string
  /** Its access list. */
  readonly list: AccessList
}

/**
 * What the entry at `path` is, its kind, its names, its owner and its access
 * list, read through `node:ffi` from one handle on the entry itself
 * (`WindowsSecurity.entryOf`), so that a judgment of its owner and its list is
 * of one entry, and a link or a junction at `path` is read as itself, not
 * followed; `undefined` where nothing is there.
 */
export const readEntry = Effect.fn("AccessList.readEntry")(function*(path: string) {
  const found = yield* WindowsSecurity.entryOf(path).pipe(Effect.mapError(unreadable))
  return found === undefined ? undefined : { ...found, list: fromWindows(found.list) } satisfies Read
})

/**
 * A read of what the entry at a path is, as `readEntry` gives it: that
 * function, or the same read made elsewhere, as on a worker thread, where a
 * file system that stalls holds that thread and not the caller's
 * (`WindowsEntryCalls`).
 */
export type EntryRead = (path: string) => Effect.Effect<Read | undefined, AccessListUnavailable>

/** What the file at `path` is, as `readEntry` gives it, with its bytes, read from the same handle. */
export interface ReadFile extends Read {
  /** Its bytes, up to one past the limit asked for; none where it is no regular file, or a link or a junction. */
  readonly contents: Buffer | undefined
}

/**
 * What the entry at `path` is, as `readEntry` gives it, and, where it is a
 * regular file that is no link or junction, its bytes up to one past
 * `limit`, all from one handle on the entry itself (`WindowsSecurity.entryOf`),
 * so that the list judged is the list of the file whose bytes are used, and
 * nothing at `path` is ever followed; `undefined` where nothing is there.
 */
export const readFile = Effect.fn("AccessList.readFile")(function*(path: string, limit: number) {
  const found = yield* WindowsSecurity.entryOf(path, limit).pipe(Effect.mapError(unreadable))
  if (found === undefined) return undefined
  const { contents, ...entry } = found
  return { ...entry, list: fromWindows(found.list), contents } satisfies ReadFile
})

/** The access list of the file or folder at `path`, read by `readAt` (`readEntry`), or a failure where nothing is there. */
export const read = Effect.fn("AccessList.read")(function*(path: string, readAt: EntryRead = readEntry) {
  const found = yield* readAt(path)
  if (found === undefined) return yield* new AccessListUnavailable({ path, reason: "there is no file or folder there" })
  return found.list
})

/** The security identifier of the account this process runs as, read once. */
let currentUser: string | undefined

/** The security identifier of the account this process runs as, read from its token (`WindowsSecurity.user`). */
export const user: Effect.Effect<string, AccessListUnavailable> = Effect.suspend(() =>
  currentUser === undefined
    ? WindowsSecurity.user().pipe(
      Effect.mapError(unreadable),
      Effect.tap((identifier) => Effect.sync(() => (currentUser = identifier)))
    )
    : Effect.succeed(currentUser)
).pipe(Effect.withSpan("AccessList.user"))

/**
 * Whether `name`, one part of a path, ends in a period or a space, which
 * Windows drops from a name it reads by an ordinary path and the extended
 * form keeps, so that the two name different entries, or the ordinary path
 * none. The one test of it, for the names a private folder holds and for the
 * folders the Engine opens and makes (`Storage`).
 */
export const readAsAnotherName = (name: string) => /[. ]$/u.test(name)

/**
 * Why `entry`, a `readdir` entry within a folder at `path`, is not one a
 * private folder may hold, by its name and kind alone, before anything of it
 * is read, or `undefined` when it may be: a name that holds U+FFFD, which
 * `readdir` gives in place of what it could not read whole, as an unpaired
 * surrogate of UTF-16, so that the name may not be the entry's own, and the
 * entry would be asked for by a name it does not have, which finds another
 * entry that holds U+FFFD itself or none; a
 * name that ends in a period or a space, which Windows reads by an ordinary
 * path as the name without it, so that a read by that path would find
 * another entry; or a link or a junction, which may lead outside the folder.
 */
const nameOrLinkProblem = (entry: Dirent, path: string) =>
  entry.name.includes("\uFFFD")
    ? `${path} within it has a name that holds U+FFFD, which may stand for what could not be read whole, so its `
      + "own name may not be the one given, and a name that holds U+FFFD itself reads the same: rename it"
    : readAsAnotherName(entry.name)
    ? `${path} within it has a name that ends in a period or a space, which Windows reads by an ordinary path as `
      + `another name: remove it by its extended path, ${win32.toNamespacedPath(path)}`
    : entry.isSymbolicLink()
    ? `${path} within it is a link or a junction, which may lead outside it: remove it`
    : undefined

/**
 * The entries a folder whose own entries are `entries` passes on to a file
 * or folder, by `kind`, `depth` folders down within it, one at the top: what
 * it passes on to a folder, passed on again down to the entry's (`passedOn`).
 */
const passedAtDepth = (entries: ReadonlyArray<Entry>) => (depth: number, kind: EntryKind) => {
  let above = entries
  for (let level = 1; level < depth; level++) above = passedOn(above, "Folder")
  return passedOn(above, kind)
}

/**
 * Why the entry at `path`, `depth` folders down within a private folder
 * whose entries pass on `passing`, is not one that folder may hold, or
 * `undefined` when it is, or when it is gone meanwhile, as a running Engine
 * removes what it caches: its kind, its names and its list read from one
 * handle on it (`WindowsSecurity.entryOf`); a link or a junction, which may
 * lead outside the folder; a file with another name, a hard link, whose
 * names share one list, so that an account that may change the list of a
 * name outside the folder changes this one's; a list with an entry this
 * module does not read; or a list that is not exactly what the folder passes
 * on to an entry of its kind (`entryProblem`). Each names the entry. An entry
 * whose security cannot be read, still there, refuses the folder too.
 */
const heldProblem = Effect.fn("AccessList.heldProblem")(function*(
  path: string,
  depth: number,
  passing: (depth: number, kind: EntryKind) => ReadonlyArray<Entry>,
  identifier: string,
  readAt: EntryRead
) {
  const found = yield* readAt(path).pipe(
    Effect.map((entry) => ({ entry })),
    Effect.catch((error) => Effect.succeed({ failure: `${path} within it: ${error.reason}` }))
  )
  if ("failure" in found) return found.failure
  return found.entry === undefined
    ? undefined
    : entryJudgment(path, found.entry, passing(depth, found.entry.kind), identifier)
})

/**
 * Why `entry`, what was read of the entry at `path`, within a private folder
 * that passes it `passed`, is not one that folder may hold, or `undefined`
 * when it is (`heldProblem`).
 */
const entryJudgment = (path: string, entry: Read, passed: ReadonlyArray<Entry>, identifier: string) => {
  const within = `${path} within it`
  if (entry.reparsePoint) return `${within} is a link or a junction, which may lead outside it: remove it`
  if (entry.kind === "File" && entry.links > 1) {
    return `${within} is also a file of another name, a hard link, whose access list the other name shares: remove `
      + "one of its names"
  }
  const problem = entryProblem(entry.list, passed, identifier)
  return problem === undefined ? undefined : `${within}: ${problem}: check what it holds, then remove it, or let it `
    + "take its access list from the folder alone, and run again"
}

/**
 * Why an entry within the folder at `folder`, at any depth, is not one a
 * private folder may hold, or `undefined` when none is: the first one found,
 * named by its path, with what to do. The folder is listed once, through its
 * extended path, which keeps a name's last period or space; each entry is
 * first judged by its name and kind, with nothing of it read
 * (`nameOrLinkProblem`); then each is read through one handle on it, and held
 * to exactly the list the folder's own passes on to it at its depth
 * (`heldProblem`, `passedOn`), the folder's own list read once, or given as
 * `own` where the caller read it with the folder's owner. Each read is made
 * by `readAt`, `readEntry` unless the caller gives the same read made
 * elsewhere (`EntryRead`). An entry made after the listing is not read; one
 * gone meanwhile is passed over.
 */
export const problemWithin = Effect.fn("AccessList.problemWithin")(function*(
  folder: string,
  own?: AccessList,
  readAt: EntryRead = readEntry
) {
  const extended = win32.toNamespacedPath(folder)
  const entries = yield* Effect.tryPromise({
    try: () => readdir(extended, { recursive: true, withFileTypes: true }),
    catch: (cause) => new AccessListUnavailable({ path: folder, reason: reasonOf(cause) })
  })
  const paths = entries.map((entry) => {
    const within = entry.parentPath.slice(extended.length)
    return {
      entry,
      path: win32.join(folder, within, entry.name),
      depth: within.split(win32.sep).filter((part) => part !== "").length + 1
    }
  })
  for (const { entry, path } of paths) {
    const problem = nameOrLinkProblem(entry, path)
    if (problem !== undefined) return problem
  }
  if (paths.length === 0) return undefined
  const identifier = yield* user
  const passing = passedAtDepth((own ?? (yield* read(folder, readAt))).entries ?? [])
  for (const { path, depth } of paths) {
    const problem = yield* heldProblem(path, depth, passing, identifier, readAt)
    if (problem !== undefined) return problem
  }
  return undefined
})

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Fails, changing nothing, unless the folder at `folder`, which was already
 * there, is private to this account with all it holds: its own list in the
 * one private form, or the failure says what in it is not, and the ways on
 * (`refusalOf`); then each entry within as a private folder may hold it
 * (`problemWithin`). As `chmod 0700` would make such a folder private on
 * Linux, but Windows lets any account open a file by its full path through
 * a folder it cannot list, so what a folder not yet private holds may
 * already have been read or changed; and changing a list passes it on to
 * what the folder holds, a hard link's other name and an entry another
 * account owns among it. `own` is the folder's own list where the caller
 * read it with the folder's owner, from one handle (`readEntry`); `readAt`
 * makes each read, as `problemWithin` says.
 */
export const requirePrivate = Effect.fn("AccessList.requirePrivate")(function*(
  folder: string,
  own?: AccessList,
  readAt: EntryRead = readEntry
) {
  const found = yield* privateFolderProblem(folder, own, readAt)
  const problem = found === undefined
    ? undefined
    : found._tag === "OwnList"
    ? `${found.problem}, and ${waysOn}`
    : found.problem
  return problem === undefined ? undefined : yield* new AccessListUnavailable({ path: folder, reason: problem })
})

/**
 * Why the folder at `folder` is not private to this account with all it
 * holds, without the words a caller adds, or `undefined` where it is: the
 * one judgment `requirePrivate` makes, and a caller that words its refusal
 * otherwise makes too. `OwnList` where its own list is not in the one
 * private form (`folderListProblem`); `Within` where an entry within it is
 * not one a private folder may hold (`problemWithin`). `own` and `readAt` are
 * as `requirePrivate` takes them.
 */
export const privateFolderProblem = Effect.fn("AccessList.privateFolderProblem")(function*(
  folder: string,
  own?: AccessList,
  readAt: EntryRead = readEntry
) {
  const list = own ?? (yield* read(folder, readAt))
  const ownProblem = folderListProblem(list, yield* user)
  if (ownProblem !== undefined) return { _tag: "OwnList", problem: ownProblem } as const
  const within = yield* problemWithin(folder, list, readAt)
  return within === undefined ? undefined : { _tag: "Within", problem: within } as const
})

/**
 * The entries the folder that holds `path`, a private folder, passes on to
 * what it holds at each depth (`passedAtDepth`), its own list read once, by
 * `readAt`.
 */
const passingAbove = Effect.fn("AccessList.passingAbove")(function*(path: string, readAt: EntryRead) {
  return passedAtDepth((yield* read(win32.dirname(path), readAt)).entries ?? [])
})

/**
 * Why `entry`, what was read of the entry at `path`, as the browser
 * directory's default file with its bytes (`readFile`), is not one the
 * private folder it is in may hold, or `undefined` when it is: judged as the
 * walk judges an entry within it, one folder down: no link or junction, one
 * name, and a list exactly what the folder passes on to an entry of its
 * kind. What is judged is the entry given, not the name read again. The
 * folder's own list is read by `readAt`, which the caller gives, as an
 * Engine that serves reads it on a worker (`EntryRead`).
 */
export const heldEntryJudgment = Effect.fn("AccessList.heldEntryJudgment")(
  function*(path: string, entry: Read, readAt: EntryRead) {
    const passing = yield* passingAbove(path, readAt)
    return entryJudgment(path, entry, passing(1, entry.kind), yield* user)
  }
)

/**
 * Why the folder at `folder`, held in a private folder, as a build's folder
 * in the browser directory, is not private as all such a folder holds must
 * be, or `undefined` when it is: read as an entry within the folder it is
 * in, one folder down (`heldProblem`), and then what it holds
 * (`problemWithin`). Each entry is read by `readAt`, which the caller gives,
 * as `heldEntryJudgment`'s.
 */
export const heldFolderProblem = Effect.fn("AccessList.heldFolderProblem")(
  function*(folder: string, readAt: EntryRead) {
    return (yield* heldProblem(folder, 1, yield* passingAbove(folder, readAt), yield* user, readAt))
      ?? (yield* problemWithin(folder, undefined, readAt))
  }
)

/**
 * The list `makePrivateFolder` gives a folder for the user whose security
 * identifier is `identifier`: the user and the system may do anything with
 * it and what it holds, an owner may only read the list, whoever it is,
 * and nothing above the folder is passed on to it. Its entries are in the
 * order .NET and `icacls` write them, by account, so that what is made in
 * such a folder takes its entries in the order a folder whose list a user
 * set with them passes on.
 */
export const privateList = (identifier: string) => `D:PAI(A;OICI;RC;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;${identifier})`

/**
 * Makes the folder `folder`, which is missing and whose parent is there,
 * private to this account in the one call that makes it, with
 * `privateList`'s list (`WindowsSecurity.makeFolder`): a folder made first and
 * given its list after takes what its parent passes on meanwhile, and under
 * a parent that lets other accounts add to what it holds, as a drive's root
 * does, another account could put an entry in it, such as a key file, before
 * its list is set. The call never takes an entry already of that name, a
 * folder's or a file's, and leaves it as it is. The list is then marked as
 * one Windows passes on automatically, so that a later change of it, as by
 * `icacls`, keeps what the folder holds taking its entries from the folder.
 * Gives `true` once the folder is made, or `false` when an entry of that
 * name appeared meanwhile, which the caller takes as one that was there
 * before. No program is started.
 */
export const makePrivateFolder = Effect.fn("AccessList.makePrivateFolder")(function*(folder: string) {
  const identifier = yield* user
  return yield* WindowsSecurity.makeFolder(folder, privateList(identifier)).pipe(Effect.mapError(unreadable))
})

/** An access list that could not be read or set as a failure of the file system, as `chmod`'s would be. */
export const asPlatformError = (module: string, method: string) => (error: AccessListUnavailable) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module,
    method,
    pathOrDescriptor: error.path,
    description: error.reason
  })
