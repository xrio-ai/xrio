// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, PlatformError, Result, Schema } from "effect"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import type { Dirent } from "node:fs"
import { lstat, readdir, rmdir } from "node:fs/promises"
import { win32 } from "node:path"
import { createInterface } from "node:readline"
import * as FolderOwner from "./FolderOwner.ts"

/**
 * Windows keeps no mode bits: who may read or change a folder or a file is
 * its access list, which `0700` and `0600` do not touch, and Node reports a
 * mode there that its list does not decide: on a hosted Windows runner,
 * `0666` for each regular file and folder, whatever its list. This
 * module reads access lists through `cacls`, which every Windows has, as the
 * Security Descriptor Definition Language writes them, and judges them as
 * Linux's checks judge mode bits.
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
 * a browser directory, and of the folder it is in, is read too
 * (`ownerProblem`), through `node:ffi`, and must be this user, the system or
 * the administrators. The private list gives any other owner of what the
 * folder holds nothing but reading the list (OWNER RIGHTS). A folder's list
 * does not keep other accounts from what it holds as a `0700` folder does on
 * Linux: Windows lets any account open a file by its full path through
 * folders it may not list, so each entry within is judged too.
 */

/** An access list cannot be read or set: why, with the entry it is about. */
export class AccessListUnavailable extends Schema.TaggedError<AccessListUnavailable>()("AccessListUnavailable", {
  path: Schema.String,
  reason: Schema.String
}) {}

/** One entry of an access list. */
export interface Entry {
  /** Its type as written, such as `A` for one that allows and `D` for one that denies. */
  readonly type: string
  /** Whether it is only passed on to what is made in a folder, and gives nothing on the folder itself. */
  readonly inheritOnly: boolean
  /** Whether it was taken from the folder above its entry (`ID` among its flags), not given to the entry itself. */
  readonly inherited: boolean
  /** Whether a folder passes it on to the files made in it (`OI`). */
  readonly objectInherit: boolean
  /** Whether a folder passes it on to the folders made in it (`CI`). */
  readonly containerInherit: boolean
  /** Whether what it is passed on to passes it on no further (`NP`). */
  readonly noPropagate: boolean
  /** The condition under which an entry of a conditional type (`XA`, `XD`) holds, as written. */
  readonly condition?: string
  /** The rights it gives or takes, as a mask. */
  readonly rights: number
  /** Whom it is about: a security identifier, as `S-1-5-18`, or an alias of one, as `SY`. */
  readonly trustee: string
}

/**
 * An access list as read: `undefined` entries for an entry that has no list
 * at all, which lets anyone do anything with it.
 */
export interface AccessList {
  readonly entries: ReadonlyArray<Entry> | undefined
  /**
   * Whether it takes nothing from the folder above its entry (`P` among its
   * flags), so that a grant made there later reaches neither the entry nor,
   * for a folder, what it holds.
   */
  readonly protected: boolean
}

// The standard and generic rights a mask may hold, by the names Windows gives them.
const readControl = 0x00020000
const deleteRight = 0x00010000
const writeDac = 0x00040000
const writeOwner = 0x00080000
const genericAll = 0x10000000
const genericRead = 0x80000000
const genericWrite = 0x40000000
const genericExecute = 0x20000000

/** The generic rights, which an entry that holds for a file or folder has in place of the rights they stand for. */
const genericRights = (genericAll | genericRead | genericWrite | genericExecute) >>> 0

// The rights a list may name by two letters: generic, standard, and those of a file or folder, which a list also
// writes by the directory service's names for the same bits, as `icacls` writes a drive's root (`LC`, `DC`). A list
// can name the registry's rights too, which no file's list holds; one that does is not read.
const rightNames: { readonly [Name in string]?: number } = {
  CC: 0x00000001,
  DC: 0x00000002,
  LC: 0x00000004,
  SW: 0x00000008,
  RP: 0x00000010,
  WP: 0x00000020,
  DT: 0x00000040,
  LO: 0x00000080,
  CR: 0x00000100,
  GA: genericAll,
  GR: genericRead,
  GW: genericWrite,
  GX: genericExecute,
  RC: readControl,
  SD: deleteRight,
  WD: writeDac,
  WO: writeOwner,
  FA: 0x001f01ff,
  FR: 0x00120089,
  FW: 0x00120116,
  FX: 0x001200a0
}

/** Reading a file's data or a folder's names, or its extended attributes, or every right. */
const readRights = 0x00000001 | 0x00000008 | genericRead | genericAll

/**
 * Writing or adding to a file, adding to a folder, writing its extended
 * attributes or attributes, removing it or what it holds, changing its list
 * or its owner, or every right.
 */
const changeRights = 0x00000002 | 0x00000004 | 0x00000010 | 0x00000040 | 0x00000100 | deleteRight | writeDac
  | writeOwner | genericWrite | genericAll

/** LocalSystem, the account Windows' own services run as. */
const system = "S-1-5-18"

/** OWNER RIGHTS: an entry for it takes the place of what an owner may otherwise always do with an entry. */
const ownerRights = "S-1-3-4"

/**
 * CREATOR OWNER: a placeholder passed on as the account that makes an
 * entry in a folder, which may write there and so is one this module
 * already allows. CREATOR GROUP is not such a one: it is passed on as that
 * account's primary group, which holds other accounts.
 */
const creatorOwner = "S-1-3-0"

/** The aliases a list may write for accounts and groups that are the same on every machine. */
const aliases: { readonly [Alias in string]?: string } = {
  SY: system,
  OW: ownerRights,
  CO: "S-1-3-0",
  CG: "S-1-3-1",
  WD: "S-1-1-0",
  AU: "S-1-5-11",
  IU: "S-1-5-4",
  NU: "S-1-5-2",
  SU: "S-1-5-6",
  BA: "S-1-5-32-544",
  BU: "S-1-5-32-545",
  BG: "S-1-5-32-546",
  PU: "S-1-5-32-547",
  LS: "S-1-5-19",
  NS: "S-1-5-20",
  AN: "S-1-5-7",
  AC: "S-1-15-2-1"
}

/** Words for the groups whose security identifiers a refusal names, so that a reader knows who they are. */
const groupNames: { readonly [Identifier in string]?: string } = {
  "S-1-1-0": "Everyone",
  "S-1-5-11": "Authenticated Users",
  "S-1-5-4": "Interactive",
  "S-1-5-32-545": "Users",
  "S-1-5-32-546": "Guests",
  "S-1-5-7": "Anonymous Logon",
  "S-1-15-2-1": "All Application Packages"
}

/** The Administrators group, the one owner of an entry besides this user and the system that a private folder may have. */
const administratorsGroup = "S-1-5-32-544"

/**
 * The Administrators group, and `LA`, the alias a list writes for the
 * machine's own administrator account, which is one of them. An
 * administrator may take any entry's ownership, and so its list, so a grant
 * to them opens nothing to anyone who could not reach it already, as on
 * Linux a mode does not keep root out.
 */
const administrators: ReadonlySet<string> = new Set([administratorsGroup, "LA"])

/** `trustee` as a security identifier where its alias names one that is the same on every machine. */
const identifierOf = (trustee: string) => aliases[trustee] ?? trustee

/** `identifier`, a security identifier, as a refusal names it: with its group's name where it is a well-known one. */
const named = (identifier: string) =>
  groupNames[identifier] === undefined ? identifier : `${identifier} (${groupNames[identifier]})`

/**
 * Whether `trustee` names `user`, a security identifier: as itself, or, for
 * the machine's own administrator account, whose identifier ends in `-500`,
 * as `LA`, the alias a list writes for that account, as a hosted runner's
 * account is written.
 */
const namesUser = (trustee: string, user: string) =>
  identifierOf(trustee) === user || (trustee === "LA" && /^S-1-5-21-\d+-\d+-\d+-500$/u.test(user))

/**
 * Whether a private folder's list may name `trustee`, a security identifier
 * or `LA`, when it is private to `user`: as this user, the system, the
 * administrators or OWNER RIGHTS.
 */
const mayBeNamed = (trustee: string, user: string) =>
  namesUser(trustee, user) || trustee === system || trustee === ownerRights || administrators.has(trustee)

/**
 * The list `text` holds, as `cacls /S` prints it, or `undefined` when
 * it is not a list this module reads: one with an entry of a type, a flag or
 * a right it does not know, so that nothing in it is taken for less than it
 * gives.
 */
export const parse = (text: string): AccessList | undefined => {
  const match = /^D:([A-Z_]*)(.*)$/u.exec(text.trim())
  if (match === null) return undefined
  const [, flags = "", rest = ""] = match
  if (flags.includes("NO_ACCESS_CONTROL")) return rest === "" ? { entries: undefined, protected: false } : undefined
  if (!/^(P|AI|AR)*$/u.test(flags)) return undefined
  const entries: Array<Entry> = []
  let position = 0
  while (position < rest.length) {
    if (rest[position] !== "(") return undefined
    // An entry with a condition holds parentheses of its own, so its end is found by depth.
    let depth = 0
    let end = position
    for (; end < rest.length; end++) {
      if (rest[end] === "(") depth++
      if (rest[end] === ")") depth--
      if (depth === 0) break
    }
    if (depth !== 0) return undefined
    const entry = entryOf(rest.slice(position + 1, end))
    if (entry === undefined) return undefined
    entries.push(entry)
    position = end + 1
  }
  // Of the flags read, only `P` holds the letter.
  return { entries, protected: flags.includes("P") }
}

/** One entry, its text without the parentheses around it, or `undefined` when it is not one this module reads. */
const entryOf = (text: string): Entry | undefined => {
  const [type = "", flags = "", rights = "", objectType, inheritedType, trustee = "", ...condition] = text.split(";")
  if (!/^(A|D|XA|XD)$/u.test(type) || objectType !== "" || inheritedType !== "" || trustee === "") return undefined
  if (condition.length > 0 && !type.startsWith("X")) return undefined
  const flagNames: ReadonlyArray<string> = flags.match(/../gu) ?? []
  if (flagNames.join("") !== flags || flagNames.some((flag) => !["OI", "CI", "NP", "IO", "ID"].includes(flag))) {
    return undefined
  }
  const mask = rightsOf(rights)
  if (mask === undefined) return undefined
  return {
    type,
    inheritOnly: flagNames.includes("IO"),
    inherited: flagNames.includes("ID"),
    objectInherit: flagNames.includes("OI"),
    containerInherit: flagNames.includes("CI"),
    noPropagate: flagNames.includes("NP"),
    rights: mask,
    trustee,
    ...(condition.length > 0 ? { condition: condition.join(";") } : {})
  }
}

/**
 * Whether a folder passes `entry` on to every file and folder made within
 * it, at any depth: it is passed on to files (`OI`) and to folders (`CI`),
 * and not to their entries alone (`NP`).
 */
const passedOnWhole = (entry: Entry) => entry.objectInherit && entry.containerInherit && !entry.noPropagate

/** Rights written as a number or as two-letter names, as a mask, or `undefined` for a name not known. */
const rightsOf = (text: string): number | undefined => {
  if (/^0x[0-9a-f]+$/iu.test(text) || /^[0-9]+$/u.test(text)) return Number(text)
  const names: ReadonlyArray<string> = text.match(/../gu) ?? []
  if (names.join("") !== text || text === "") return undefined
  let mask = 0
  for (const name of names) {
    const right = Object.hasOwn(rightNames, name) ? rightNames[name] : undefined
    if (right === undefined) return undefined
    mask = (mask | right) >>> 0
  }
  return mask
}

/** How `problemOf` judges a list. */
export interface JudgeOptions {
  /** Whether others may read the entry, as long as none may change it. */
  readonly othersMayRead?: boolean
}

/**
 * Why an entry with `list` is not private to `user`, a security
 * identifier, or `undefined` when it is: an entry allows anyone but the
 * user, the system and the administrators to read or change it, or, unless
 * `othersMayRead`, to read it; an OWNER RIGHTS entry gives the owner more
 * than reading the list, or none keeps the owner out (`keepsOwnerOut`); or
 * there is no list at all. A list's entry passed
 * on to what is made in a folder counts as if it gave its rights on the
 * folder: what the folder will hold is only as private as what it hands on.
 * Entries that deny are no reason to refuse, since they only take rights
 * away. Each grant to another is named by its security identifier, with a
 * group's name where it is a well-known one.
 */
export const problemOf = (list: AccessList, user: string, options: JudgeOptions = {}): string | undefined => {
  if (list.entries === undefined) return "it has no access list, so anyone may read or change it"
  const readers = new Set<string>()
  const changers = new Set<string>()
  for (const entry of list.entries) {
    if (!entry.type.endsWith("A")) continue
    const identifier = identifierOf(entry.trustee)
    if (identifier === user || identifier === system || administrators.has(identifier)) continue
    if (identifier === creatorOwner && entry.inheritOnly) continue
    if (identifier === ownerRights) {
      if ((entry.rights & ~readControl) !== 0) changers.add("its owner")
      continue
    }
    if ((entry.rights & changeRights) !== 0) changers.add(named(identifier))
    else if ((entry.rights & readRights) !== 0) readers.add(named(identifier))
  }
  if (changers.size > 0) return `others may change it (its access list lets ${[...changers].join(", ")} change it)`
  if (readers.size > 0 && options.othersMayRead !== true) {
    return `other users may read it (its access list lets ${[...readers].join(", ")} read it)`
  }
  if (!keepsOwnerOut(list)) {
    return "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
  }
  return undefined
}

/**
 * Whether `list` gives the owner of its entry nothing but reading the list,
 * by an OWNER RIGHTS entry that holds for the entry itself, as
 * `privateList` does and passes on: without one, an owner other than this
 * user could always read and change the list, and so give itself any right.
 */
export const keepsOwnerOut = (list: AccessList): boolean =>
  list.entries?.some((entry) => entry.type === "A" && !entry.inheritOnly && identifierOf(entry.trustee) === ownerRights)
    ?? false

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
  const passedOn = (list.entries ?? []).filter((entry) => entry.type === "A" && passedOnWhole(entry))
  if (!passedOn.some((entry) => namesUser(entry.trustee, user) && givesAll(entry))) {
    return "this user could not open again what is made in it, since it passes on no grant of every right to this "
      + "user to all it holds"
  }
  if (!passedOn.some((entry) => identifierOf(entry.trustee) === ownerRights)) {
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
  if (list.entries.some((entry) => entry.type.endsWith("D"))) {
    return "its access list holds an entry that denies, which may keep this user from what is made in it"
  }
  const others = new Set(
    list.entries.map((entry) => identifierOf(entry.trustee)).filter((trustee) => !mayBeNamed(trustee, user))
  )
  if (others.size > 0) {
    return `its access list names ${[...others].map(named).join(", ")}, where a private folder's names only this `
      + "user, the system, the administrators and OWNER RIGHTS"
  }
  if (
    !list.entries.some((entry) =>
      entry.type === "A" && !entry.inheritOnly && namesUser(entry.trustee, user) && givesAll(entry)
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
      ...(entry.condition === undefined ? {} : { condition: entry.condition }),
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

/** `entry` as one compared with another: its type, its flags, its rights, whom it is about and its condition. */
const entryKey = (entry: Entry) =>
  [
    entry.type,
    entry.inheritOnly,
    entry.inherited,
    entry.objectInherit,
    entry.containerInherit,
    entry.noPropagate,
    entry.rights,
    identifierOf(entry.trustee),
    entry.condition ?? ""
  ].join(";")

/**
 * Why an entry within a private folder, whose list is `list`, is not private
 * to `user`, a security identifier, as all a private folder holds must be,
 * or `undefined` when it is: private to this user (`problemOf`), and with
 * exactly the entries `passed`, which the folder passes on to it
 * (`passedOn`): the same accounts with the same rights, under the same
 * conditions where an entry has one, each inherited, nothing more and
 * nothing less. An entry marked inherited is not therefore
 * the folder's: a file moved in from another folder of the same volume keeps
 * the entries it took there, a deny of this user's reading among them, so
 * that the Engine could not use what it accepted; and an entry of its own may
 * have been given by an account that could change the list before the
 * folder was private.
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
  const accounts = (entries: ReadonlyArray<Entry>) =>
    [...new Set(entries.map((entry) => named(identifierOf(entry.trustee))))].join(", ")
  const differences = [
    ...(extra.some((entry) => entry.type.endsWith("D"))
      ? ["holds an entry that denies, which the folder passes on to nothing"]
      : []),
    ...(extra.length === 0 ? [] : [`holds entries the folder does not pass on to it, for ${accounts(extra)}`]),
    ...(missing.length === 0 ? [] : [`lacks the entries the folder passes on to it for ${accounts(missing)}`])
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
 * Why a folder with `list` lets an account but `user`, a security
 * identifier, the system and the administrators add, rename or delete an
 * entry in it, by an entry of its list that holds for the folder itself,
 * what it takes from above included, or `undefined` when it lets none. Such
 * an account could make a folder in it before `xrio` does, or put one of its
 * own in the place of one it holds, so a state directory or a browser
 * directory is opened only in a folder that lets none.
 */
export const parentListProblem = (list: AccessList, user: string): string | undefined => {
  if (list.entries === undefined) return "it has no access list, so any account may add, rename or delete what it holds"
  const others = new Set(
    list.entries.filter((entry) =>
      entry.type.endsWith("A") && !entry.inheritOnly && (entry.rights & holdingRights) !== 0
    ).map((entry) => identifierOf(entry.trustee)).filter((trustee) =>
      !namesUser(trustee, user) && trustee !== system && !administrators.has(trustee)
    )
  )
  return others.size === 0
    ? undefined
    : `its access list lets ${[...others].map(named).join(", ")} add, rename or delete what it holds`
}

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

/** How many of a program's last lines of output `runProgram` keeps for its failure. */
const keptLines = 20

/** Windows' own folder, where its programs are. */
const systemRoot = () => process.env["SystemRoot"] ?? "C:\\Windows"

/**
 * Runs `name`, a program of Windows' own, with `args`, giving each line it
 * prints to `line`, which ends the run early by giving `false`; then, where
 * it exits with another status than 0 and was not ended early, what it
 * printed as its failure: all it wrote to its errors and the last lines of
 * its output, since a walk of a large folder prints a line for each entry,
 * and the failure is in the last. It is run from Windows' system folder, since by
 * name `PATH` could find another first, as Git for Windows puts its own
 * `whoami` before Windows'; and with Windows' folder alone as its
 * environment, with `environment` beside it, which holds none of the
 * Engine's settings, such as a proxy's credentials, for a record of a crash
 * to keep. Interrupted, it ends the program, so that none is left running.
 */
const runProgram = (
  path: string,
  name: string,
  args: ReadonlyArray<string>,
  line: (text: string) => boolean,
  environment: { readonly [Name in string]: string } = {}
) =>
  Effect.callback<void, AccessListUnavailable>((resume) => {
    const child = spawn(win32.join(systemRoot(), "System32", name), [...args], {
      windowsHide: true,
      env: { ...environment, SystemRoot: systemRoot() },
      stdio: ["ignore", "pipe", "pipe"]
    })
    let ended = false
    const lastLines: Array<string> = []
    let errors = ""
    const end = (effect: Effect.Effect<void, AccessListUnavailable>) => {
      if (!ended) {
        ended = true
        resume(effect)
      }
    }
    createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY }).on("line", (text) => {
      if (ended) return
      if (line(text)) {
        lastLines.push(text)
        if (lastLines.length > keptLines) lastLines.shift()
      } else {
        child.kill()
        end(Effect.void)
      }
    })
    child.stderr.setEncoding("latin1").on("data", (text: string) => (errors = `${errors}${text}`))
    child.on("error", (cause) => end(Effect.fail(new AccessListUnavailable({ path, reason: cause.message }))))
    child.on("close", (code) => {
      const failure = `${errors}${lastLines.join("\n")}`.trim()
      end(
        code === 0
          ? Effect.void
          : Effect.fail(new AccessListUnavailable({ path, reason: failure || `${name} exited with ${code}` }))
      )
    })
    return Effect.sync(() => {
      ended = true
      child.kill()
    })
  })

/**
 * One line `cacls /S` printed: an entry's path, a space and its list in
 * quotes, which a condition in the list may hold quotes of its own within.
 * A path holds no quote on Windows, so the list is what lies between the
 * line's first quote and its last. A name outside ASCII prints as the
 * console's code page writes it, which only the words of a refusal show.
 * `undefined` for a line of no such form.
 */
export const printedList = (line: string): { readonly path: string; readonly text: string } | undefined => {
  const first = line.indexOf(" \"")
  const last = line.trimEnd().lastIndexOf("\"")
  return first < 0 || last <= first + 2 ? undefined : { path: line.slice(0, first), text: line.slice(first + 2, last) }
}

/** `text`, a list `cacls` printed for `path`, parsed, or the failure that it is not one this module reads. */
const parsedAt = (path: string, text: string) => {
  const list = parse(text)
  return list === undefined
    ? Effect.fail(new AccessListUnavailable({ path, reason: "its access list holds an entry xrio does not read" }))
    : Effect.succeed(list)
}

/** The access list of the file or folder at `path`, as `cacls /S` prints it. A link at `path` is followed. */
export const read = Effect.fn("AccessList.read")(function*(path: string) {
  const lines: Array<string> = []
  yield* runProgram(path, "cacls.exe", [path, "/S"], (text) => {
    if (text.trim() !== "") lines.push(text)
    return true
  })
  const [first] = lines
  const printed = first === undefined ? undefined : printedList(first)
  return yield* parsedAt(path, printed?.text ?? "")
})

/** The security identifier of the account this process runs as, read once. */
let currentUser: string | undefined

/** The security identifier of the account this process runs as, as `whoami /user` gives it. */
export const user: Effect.Effect<string, AccessListUnavailable> = Effect.suspend(() => {
  if (currentUser !== undefined) return Effect.succeed(currentUser)
  let printed = ""
  return runProgram("whoami", "whoami.exe", ["/user", "/fo", "csv", "/nh"], (text) => {
    printed = `${printed}${text}`
    return true
  }).pipe(
    Effect.flatMap(() => {
      const identifier = /"(S-1-[0-9-]+)"\s*$/u.exec(printed)?.[1]
      return identifier === undefined
        ? Effect.fail(new AccessListUnavailable({ path: "whoami", reason: "it gave no security identifier" }))
        : Effect.succeed(identifier)
    }),
    Effect.tap((identifier) => Effect.sync(() => (currentUser = identifier)))
  )
}).pipe(Effect.withSpan("AccessList.user"))

/** How many times `problemWithin` walks a folder whose walks stop at an entry within it. */
const walkTries = 10

/**
 * The entry within the folder at `folder` at which a walk of `cacls` stopped,
 * as `line`, the first line it printed that was no entry's list, names it:
 * `cacls` prints an entry's path with no list after it, writes why to its
 * errors and ends the walk when it cannot read the entry's list, as when
 * another process removed or renamed the entry after `cacls` listed it, as a
 * running Engine does with what it caches. `undefined` when the line is no
 * path within the folder.
 */
export const stoppedAt = (folder: string, line: string): string | undefined => {
  const path = line.trim()
  const relative = win32.relative(folder, path)
  const [top] = relative.split("\\")
  return win32.isAbsolute(path) && relative !== "" && top !== ".." && !win32.isAbsolute(relative) ? path : undefined
}

/** What one walk of `cacls` over a folder gave: the first entry not private, or the entry it stopped at. */
type Walk =
  | { readonly _tag: "Judged"; readonly problem: string | undefined }
  | { readonly _tag: "Stopped"; readonly entry: string; readonly why: string }

/**
 * What `lstat` gives of the entry at `path`, absolute, or `undefined` for one
 * removed meanwhile. The path is given in its extended form, which Windows
 * does not normalize, so that an entry whose name ends in a period or a
 * space is read as named (`FolderOwner.ownerWith`): Node 26's `lstat` hands its
 * binding the path as it is given.
 */
const present = (path: string) =>
  Effect.tryPromise({
    try: () =>
      lstat(win32.toNamespacedPath(path)).catch((cause: unknown) =>
        isMissing(cause) ? undefined : Promise.reject(cause)
      ),
    catch: (cause) => new AccessListUnavailable({ path, reason: reasonOf(cause) })
  })

/**
 * Why `entry`, a `readdir` entry within a folder at `path`, is not one a
 * private folder may hold, before any list is read, or `undefined` when it
 * may be: a name that ends in a period or a space, which Windows reads by an
 * ordinary path as the name without it, so that `cacls` would read another
 * entry's list in its place; a link or a junction, which may lead outside
 * the folder; or a file that has another name as well, a hard link, whose
 * names share one list, so that an account that can change the list of a
 * name outside the folder changes this one's too. An entry removed
 * meanwhile, as a running Engine removes what it caches, is passed over.
 */
const nameOrKindProblem = Effect.fn("AccessList.nameOrKindProblem")(function*(entry: Dirent, path: string) {
  if (readAsAnotherName(entry.name)) {
    return `${path} within it has a name that ends in a period or a space, which Windows reads by an ordinary path `
      + `as another name: remove it by its extended path, ${win32.toNamespacedPath(path)}`
  }
  if (entry.isSymbolicLink()) return `${path} within it is a link or a junction, which may lead outside it: remove it`
  if (!entry.isFile()) return undefined
  const info = yield* present(path)
  return info === undefined || info.nlink <= 1 ? undefined : `${path} within it is also a file of another name, a hard `
    + "link, whose access list the other name shares: remove one of its names"
})

/**
 * Whether `name`, one part of a path, ends in a period or a space, which
 * Windows drops from a name it reads by an ordinary path, so that the path
 * names another entry, or none: `cacls`, which reads such a path, would read
 * another entry's list in its place.
 */
export const readAsAnotherName = (name: string) => /[. ]$/u.test(name)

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

/** One walk of the entries within `folder`, as `problemWithin` makes it. */
const walkWithin = Effect.fn("AccessList.walkWithin")(function*(folder: string) {
  // Read through the extended form, which keeps a name's last period or space, so that a folder of such a name is
  // read as named.
  const extended = win32.toNamespacedPath(folder)
  const entries = yield* Effect.tryPromise({
    try: () => readdir(extended, { recursive: true, withFileTypes: true }),
    catch: (cause) => new AccessListUnavailable({ path: folder, reason: reasonOf(cause) })
  })
  for (const entry of entries) {
    const problem = yield* nameOrKindProblem(
      entry,
      win32.join(folder, entry.parentPath.slice(extended.length), entry.name)
    )
    if (problem !== undefined) return { _tag: "Judged", problem } satisfies Walk
  }
  if (entries.length === 0) return { _tag: "Judged", problem: undefined } satisfies Walk
  const identifier = yield* user
  const passing = passedAtDepth((yield* read(folder)).entries ?? [])
  // Each entry's kind and depth, by its path as `readdir` gave it, which cacls names it by unless the console's
  // code page cannot write it.
  const listed = new Map(
    entries.map((entry) => {
      const within = entry.parentPath.slice(extended.length)
      return [
        win32.join(folder, within, entry.name),
        {
          kind: entry.isDirectory() ? "Folder" : "File",
          depth: within.split(win32.sep).filter((part) => part !== "").length + 1
        } as const
      ] as const
    })
  )
  const judged = new Set<string>()
  const problemAt = (path: string, list: AccessList) => {
    const { kind, depth } = listed.get(path) ?? { kind: "File", depth: 1 }
    const problem = entryProblem(list, passing(depth, kind), identifier)
    return problem === undefined ? undefined : `${path} within it: ${problem}: check what it holds, then remove it, or `
      + "let it take its access list from the folder alone, and run again"
  }
  let found: string | undefined
  let unparsed: string | undefined
  const unread: Array<string> = []
  const ran = yield* Effect.result(runProgram(folder, "cacls.exe", [win32.join(folder, "*"), "/T", "/S"], (text) => {
    if (text.trim() === "") return true
    // After a line that is no entry's list, what cacls prints is why it stopped.
    const printed = unread.length === 0 ? printedList(text) : undefined
    if (printed === undefined) {
      if (unread.length < keptLines) unread.push(text.trim())
      return true
    }
    const list = parse(printed.text)
    if (list === undefined) {
      unparsed = printed.path
      return false
    }
    // A path no entry `readdir` gave has, as one the code page wrote otherwise, is judged below by its own.
    if (!listed.has(printed.path)) return true
    judged.add(printed.path)
    found = problemAt(printed.path, list)
    return found === undefined
  }))
  if (unparsed !== undefined) {
    return yield* new AccessListUnavailable({
      path: unparsed,
      reason: "its access list holds an entry xrio does not read"
    })
  }
  if (found !== undefined) return { _tag: "Judged", problem: found } satisfies Walk
  const failure = Result.isFailure(ran) ? ran.failure.reason : undefined
  const [first] = unread
  const entry = first === undefined ? undefined : stoppedAt(folder, first)
  if (entry !== undefined) {
    return { _tag: "Stopped", entry, why: [...unread.slice(1), failure ?? ""].join(" ").trim() } satisfies Walk
  }
  if (first !== undefined) {
    return yield* new AccessListUnavailable({
      path: folder,
      reason: `reading the access lists within it, cacls printed what is no entry's list: ${
        JSON.stringify(unread.join(" "))
      }`
    })
  }
  if (Result.isFailure(ran)) return yield* ran.failure
  // Each entry whose path cacls named otherwise, as one the console's code page cannot write, read by its own path
  // and held to its own kind; one removed meanwhile, as a running Engine removes what it caches, is passed over.
  for (const path of listed.keys()) {
    if (judged.has(path)) continue
    const own = yield* Effect.result(read(path))
    if (Result.isFailure(own)) {
      if ((yield* present(path)) === undefined) continue
      return yield* own.failure
    }
    const problem = problemAt(path, own.success)
    if (problem !== undefined) return { _tag: "Judged", problem } satisfies Walk
  }
  return { _tag: "Judged", problem: undefined } satisfies Walk
})

/**
 * Why an entry within the folder at `folder`, at any depth, is not one a
 * private folder may hold, or `undefined` when none is: the first one found,
 * named by its path, with what to do. Each entry is first judged by its name
 * and kind, with no list read (`nameOrKindProblem`); then each entry's list
 * is read in one run of `cacls <folder>\* /T /S`, which ends at the first
 * entry not private or not holding exactly what the folder passes on to it
 * at its depth (`entryProblem`, `passedOn`), however many the folder holds,
 * and a line of its output that is not an entry's list is a failure, so that
 * no entry goes unjudged; an entry whose path cacls names otherwise, as one
 * the console's code page cannot write, is read on its own, by its path as
 * `readdir` gave it, and held to its own kind. A walk that stops at an entry
 * within the folder (`stoppedAt`) is made again, up to ten times in all,
 * since a running Engine may remove or rename what it holds while a client
 * walks it; then it fails, naming the entry.
 */
export const problemWithin = Effect.fn("AccessList.problemWithin")(function*(folder: string) {
  for (let walk = 1;; walk++) {
    const walked = yield* walkWithin(folder)
    if (walked._tag === "Judged") return walked.problem
    if (walk === walkTries) {
      return yield* new AccessListUnavailable({
        path: folder,
        reason: `cacls stopped at ${walked.entry} within it in each of ${walkTries} walks, not reading its access `
          + `list${walked.why === "" ? "" : `: ${walked.why}`}`
      })
    }
  }
})

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** Whether `cause` is Node's error for an entry that does not exist. */
export const isMissing = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT"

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
 * account owns among it.
 */
export const requirePrivate = Effect.fn("AccessList.requirePrivate")(function*(folder: string) {
  const problem = refusalOf(yield* read(folder), yield* user) ?? (yield* problemWithin(folder))
  return problem === undefined ? undefined : yield* new AccessListUnavailable({ path: folder, reason: problem })
})

/**
 * Why the folder at `folder`, held in a private folder, as a build's folder
 * in the browser directory, is not private as all such a folder holds must
 * be, or `undefined` when it is: its own list exactly what the folder it is
 * in passes on to a folder (`entryProblem`, `passedOn`), and what it holds
 * (`problemWithin`).
 */
export const heldFolderProblem = Effect.fn("AccessList.heldFolderProblem")(function*(folder: string) {
  const above = yield* read(win32.dirname(folder))
  const passed = passedOn(above.entries ?? [], "Folder")
  return entryProblem(yield* read(folder), passed, yield* user) ?? (yield* problemWithin(folder))
})

/**
 * The list `makePrivateFolder` gives a folder for the user whose security
 * identifier is `identifier`: the user and the system may do anything with
 * it and what it holds, an owner may only read the list, whoever it is,
 * and nothing above the folder is passed on to it.
 */
export const privateList = (identifier: string) => `D:PAI(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`

/**
 * What Windows PowerShell runs to make a folder private in the one call that
 * makes it, under a name no one can guess, and move it into place, printing
 * `made`, or `there` when an entry of the folder's name was already there,
 * which it leaves as it is. The paths and the list come from the
 * environment, never as part of this text, so that nothing in a path is
 * ever read as PowerShell. The list is set again once the folder is made,
 * private already, since the call that makes it keeps the list without the
 * mark that its entries are passed on as inherited: what the folder holds
 * would take them as entries of its own. It calls .NET alone and no cmdlet: a cmdlet loads
 * its module first, which with no more environment than Windows' folder
 * took 13 s or more on a hosted runner, where this takes about 0.2 s.
 */
const makeFolderScript = [
  "$ErrorActionPreference = 'Stop'",
  "$security = [System.Security.AccessControl.DirectorySecurity]::new()",
  "$security.SetSecurityDescriptorSddlForm($env:XRIO_FOLDER_LIST)",
  "[void][System.IO.Directory]::CreateDirectory($env:XRIO_STAGED, $security)",
  "[System.IO.Directory]::SetAccessControl($env:XRIO_STAGED, $security)",
  "try {",
  "  [System.IO.Directory]::Move($env:XRIO_STAGED, $env:XRIO_FOLDER)",
  "} catch [System.IO.IOException] {",
  "  [System.IO.Directory]::Delete($env:XRIO_STAGED)",
  "  if ([System.IO.Directory]::Exists($env:XRIO_FOLDER) -or [System.IO.File]::Exists($env:XRIO_FOLDER)) {",
  "    'there'",
  "    exit 0",
  "  }",
  "  throw",
  "}",
  "'made'"
].join("\n")

/**
 * Makes the folder `folder`, which is missing, private to this account in
 * the one call that makes it, with `privateList`'s list: a folder made first
 * and given its list after takes what its parent passes on meanwhile, and
 * under a parent that lets other accounts add to what it holds, as a
 * drive's root does, another account could put an entry in it, such as a
 * key file, before its list is set. `CreateDirectory` with a security
 * descriptor, which .NET gives Windows PowerShell on every Windows, makes
 * it so. Since that call gives back a folder already there as it is, the
 * folder is made under a name no one can guess beside `folder`, and moved
 * into place by `Directory.Move`, which refuses onto any entry already of
 * that name, a file's as a folder's, where a rename would put the folder in
 * a file's place. Gives `true` once it is in place, or `false` when an
 * entry of that name appeared meanwhile, which it leaves as it is and the
 * caller takes as one that was there before.
 */
export const makePrivateFolder = Effect.fn("AccessList.makePrivateFolder")(function*(folder: string) {
  const identifier = yield* user
  const staged = win32.join(win32.dirname(folder), `.xrio-${randomBytes(16).toString("hex")}`)
  let printed = ""
  yield* runProgram(
    folder,
    win32.join("WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-NoLogo",
      "-EncodedCommand",
      Buffer.from(makeFolderScript, "utf16le").toString("base64")
    ],
    (text) => {
      if (text.trim() !== "") printed = text.trim()
      return true
    },
    { XRIO_STAGED: staged, XRIO_FOLDER: folder, XRIO_FOLDER_LIST: privateList(identifier) }
  ).pipe(
    // Where the script ended before its move, as when it was interrupted, the folder it made is removed.
    Effect.onExit(() => printed === "made" ? Effect.void : Effect.promise(() => rmdir(staged).catch(() => undefined)))
  )
  if (printed === "made") return true
  if (printed === "there") return false
  return yield* new AccessListUnavailable({
    path: folder,
    reason: `Windows PowerShell printed ${JSON.stringify(printed)}`
  })
})

/**
 * Why the folder at `folder` lets an account but this one, the system and
 * the administrators add, rename or delete an entry in it
 * (`parentListProblem`), or `undefined` when it lets none.
 */
export const parentProblem = Effect.fn("AccessList.parentProblem")(function*(folder: string) {
  return parentListProblem(yield* read(folder), yield* user)
})

/**
 * Why the file or folder at `path` is not this user's to keep private by its
 * owner (`ownerProblemOf`), or `undefined` when it is. The owner is read
 * through `node:ffi` (`FolderOwner.ownerOf`), so a Node without it fails
 * here, naming the release needed.
 */
export const ownerProblem = Effect.fn("AccessList.ownerProblem")(function*(path: string) {
  const owner = yield* FolderOwner.ownerOf(path).pipe(
    Effect.mapError((error) => new AccessListUnavailable({ path: error.path, reason: error.reason }))
  )
  return ownerProblemOf(owner, yield* user)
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
