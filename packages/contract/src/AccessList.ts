// SPDX-License-Identifier: MIT
import type { List } from "./EntrySecurity.ts"

/**
 * Windows keeps no mode bits: who may read or change a file is its access
 * list, which `0600` does not touch. This module gives an access list as
 * Windows keeps it (`List`, as the read gives it) in terms a judge reads
 * (`fromWindows`), and judges whether the list keeps a file private to one
 * user (`problemOf`), as Linux's checks judge mode bits: what the Engine
 * holds a file of its own to, such as its key file, and what a client holds
 * the key file to before it reads it. The accounts and rights it names are
 * exported, so that a judge of a folder's list names the same ones.
 */

/** One entry of an access list, as Windows keeps it. */
export interface Entry {
  /**
   * A plain grant (`Allow`), a plain deny (`Deny`), or any other (`Other`):
   * one with a condition, one for an object, or one of a type this module
   * does not know, whose account is not read and which no private form holds.
   */
  readonly type: "Allow" | "Deny" | "Other"
  /** Whether it is only passed on to what is made in a folder, and gives nothing on the folder itself. */
  readonly inheritOnly: boolean
  /** Whether it was taken from the folder above its entry, not given to the entry itself. */
  readonly inherited: boolean
  /** Whether a folder passes it on to the files made in it. */
  readonly objectInherit: boolean
  /** Whether a folder passes it on to the folders made in it. */
  readonly containerInherit: boolean
  /** Whether what it is passed on to passes it on no further. */
  readonly noPropagate: boolean
  /** The rights it gives or takes, as a mask. */
  readonly rights: number
  /** Whom it is about, a security identifier as Windows writes one, as `S-1-5-18`; for an `Other`, none (empty). */
  readonly trustee: string
}

/**
 * An access list as read: `undefined` entries for an entry that has no list
 * at all, which lets anyone do anything with it.
 */
export interface AccessList {
  readonly entries: ReadonlyArray<Entry> | undefined
  /**
   * Whether it takes nothing from the folder above its entry, so that a
   * grant made there later reaches neither the entry nor, for a folder, what
   * it holds.
   */
  readonly protected: boolean
}

// An entry's flags, as Windows keeps them (`winnt.h`).
const OBJECT_INHERIT = 0x01
const CONTAINER_INHERIT = 0x02
const NO_PROPAGATE_INHERIT = 0x04
const INHERIT_ONLY = 0x08
const INHERITED = 0x10

/** `list`, as Windows keeps it (`List`, as the read gives it), in this module's terms. */
export const fromWindows = (list: List): AccessList => ({
  protected: list.protected,
  entries: list.entries?.map((entry) => ({
    type: entry.type === 0 ? "Allow" : entry.type === 1 ? "Deny" : "Other",
    inheritOnly: (entry.flags & INHERIT_ONLY) !== 0,
    inherited: (entry.flags & INHERITED) !== 0,
    objectInherit: (entry.flags & OBJECT_INHERIT) !== 0,
    containerInherit: (entry.flags & CONTAINER_INHERIT) !== 0,
    noPropagate: (entry.flags & NO_PROPAGATE_INHERIT) !== 0,
    rights: entry.rights,
    trustee: entry.account ?? ""
  }))
})

// The standard and generic rights a mask may hold, by the names Windows gives them.
const readControl = 0x00020000
const deleteRight = 0x00010000
/** Changing an entry's access list (`WRITE_DAC`). */
export const writeDac = 0x00040000
/** Changing an entry's owner (`WRITE_OWNER`). */
export const writeOwner = 0x00080000
/** Every right (`GENERIC_ALL`), which an entry passed on holds for a file or folder as all of a file's rights. */
export const genericAll = 0x10000000
/** Reading (`GENERIC_READ`), which an entry passed on holds for a file or folder as the rights it stands for. */
export const genericRead = 0x80000000
/** Writing (`GENERIC_WRITE`), which an entry passed on holds for a file or folder as the rights it stands for. */
export const genericWrite = 0x40000000
/** Running (`GENERIC_EXECUTE`), which an entry passed on holds for a file or folder as the rights it stands for. */
export const genericExecute = 0x20000000

/** The generic rights, which an entry that holds for a file or folder has in place of the rights they stand for. */
export const genericRights = (genericAll | genericRead | genericWrite | genericExecute) >>> 0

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
export const system = "S-1-5-18"

/** OWNER RIGHTS: an entry for it takes the place of what an owner may otherwise always do with an entry. */
export const ownerRights = "S-1-3-4"

/**
 * CREATOR OWNER: a placeholder passed on as the account that makes an
 * entry in a folder, which may write there and so is one this module
 * already allows. CREATOR GROUP is not such a one: it is passed on as that
 * account's primary group, which holds other accounts.
 */
const creatorOwner = "S-1-3-0"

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
export const administratorsGroup = "S-1-5-32-544"

/**
 * Whether `identifier` is the administrators': the Administrators group of
 * this machine, and no account by the last number of its identifier, since
 * an account ending in `-500`, the built-in Administrator of its own domain,
 * may be of another domain than this machine's. An administrator may take
 * any entry's ownership, and so its list, so a grant to the group opens
 * nothing to anyone who could not reach it already, as on Linux a mode does
 * not keep root out.
 */
export const isAdministrator = (identifier: string) => identifier === administratorsGroup

/** `identifier`, a security identifier, as a refusal names it: with its group's name where it is a well-known one. */
export const named = (identifier: string) =>
  groupNames[identifier] === undefined ? identifier : `${identifier} (${groupNames[identifier]})`

/**
 * Why a list that holds an entry of another type than a plain grant or deny
 * is refused: one with a condition, one for an object, or one of a type this
 * module does not know, whose account is not read, nor what it allows read.
 */
const otherEntry = "its access list holds an entry with a condition, or of another kind than a plain grant or deny, "
  + "which a private folder's list does not hold"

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
 * there is no list at all; or it holds an entry of another type than a
 * plain grant or deny (`otherEntry`), which is given after any grant to
 * another, so that such a grant beside it is named. A list's entry passed on
 * to what is made in a folder counts as if it gave its rights on the folder:
 * what the folder will hold is only as private as what it hands on. Entries
 * that deny are no reason to refuse, since they only take rights away. Each
 * grant to another is named by its security identifier, with a group's name
 * where it is a well-known one.
 */
export const problemOf = (list: AccessList, user: string, options: JudgeOptions = {}): string | undefined => {
  if (list.entries === undefined) return "it has no access list, so anyone may read or change it"
  const readers = new Set<string>()
  const changers = new Set<string>()
  for (const entry of list.entries) {
    if (entry.type !== "Allow") continue
    const identifier = entry.trustee
    if (identifier === user || identifier === system || isAdministrator(identifier)) continue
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
  if (list.entries.some((entry) => entry.type === "Other")) return otherEntry
  if (!keepsOwnerOut(list)) {
    return "its owner may change its access list, since no OWNER RIGHTS entry keeps it out"
  }
  return undefined
}

/**
 * Whether `list` holds an OWNER RIGHTS grant that holds for the entry
 * itself, as the list the Engine gives a private folder does and passes on,
 * which takes the place of what the entry's owner may otherwise always do:
 * without one, an owner other than this user could always read and change
 * the list, and so give itself any right. What that grant gives is judged
 * by `problemOf`, which refuses one that gives more than reading the list.
 */
export const keepsOwnerOut = (list: AccessList): boolean =>
  list.entries?.some((entry) => entry.type === "Allow" && !entry.inheritOnly && entry.trustee === ownerRights)
    ?? false
