// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Option, Schema } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, win32 } from "node:path"

/**
 * Windows keeps no mode bits: who may read or change a folder or a file is
 * its access list, which `0700` and `0600` do not touch. This module reads
 * and sets access lists through `icacls`, which every Windows has, as the
 * Security Descriptor Definition Language writes them, and judges them as
 * Linux's checks judge mode bits.
 *
 * It does not read an entry's owner: no program Windows ships gives it in
 * less than about a second. The lists `makePrivate` sets give the owner
 * nothing instead (OWNER RIGHTS), so that one `xrio` does not know cannot
 * read the folder, or what it holds, nor give itself the right to.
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
}

// The standard and generic rights a mask may hold, by the names Windows gives them.
const readControl = 0x00020000
const deleteRight = 0x00010000
const writeDac = 0x00040000
const writeOwner = 0x00080000
const genericAll = 0x10000000
const genericRead = 0x80000000
const genericWrite = 0x40000000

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
  GX: 0x20000000,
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

/** CREATOR OWNER and CREATOR GROUP: placeholders, passed on as the account that makes an entry in a folder. */
const creators: ReadonlySet<string> = new Set(["S-1-3-0", "S-1-3-1"])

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

/**
 * The Administrators group, and `LA`, the alias a list writes for the
 * machine's own administrator account, which is one of them. An
 * administrator may take any entry's ownership, and so its list, so a grant
 * to them opens nothing to anyone who could not reach it already, as on
 * Linux a mode does not keep root out.
 */
const administrators: ReadonlySet<string> = new Set(["S-1-5-32-544", "LA"])

/** `trustee` as a security identifier where its alias names one that is the same on every machine. */
const identifierOf = (trustee: string) => aliases[trustee] ?? trustee

/**
 * The list `text` holds, as `icacls /save` writes it, or `undefined` when
 * it is not a list this module reads: one with an entry of a type, a flag or
 * a right it does not know, so that nothing in it is taken for less than it
 * gives.
 */
export const parse = (text: string): AccessList | undefined => {
  const match = /^D:([A-Z_]*)(.*)$/u.exec(text.trim())
  if (match === null) return undefined
  const [, flags = "", rest = ""] = match
  if (flags.includes("NO_ACCESS_CONTROL")) return rest === "" ? { entries: undefined } : undefined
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
  return { entries }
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
  return { type, inheritOnly: flagNames.includes("IO"), rights: mask, trustee }
}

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
  /** Whether others may read the entry, as long as none may change it: so for the Engine's record and its lock. */
  readonly othersMayRead?: boolean
}

/**
 * Why an entry with `list` is not private to `user`, a security
 * identifier, or `undefined` when it is: an entry allows anyone but the
 * user, the system and the administrators to read or change it, or, unless
 * `othersMayRead`, to read it; an OWNER RIGHTS entry gives the owner more
 * than reading the list; or there is no list at all. A list's entry passed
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
    if (creators.has(identifier) && entry.inheritOnly) continue
    if (identifier === ownerRights) {
      if ((entry.rights & ~readControl) !== 0) changers.add("its owner")
      continue
    }
    const named = groupNames[identifier] === undefined ? identifier : `${identifier} (${groupNames[identifier]})`
    if ((entry.rights & changeRights) !== 0) changers.add(named)
    else if ((entry.rights & readRights) !== 0) readers.add(named)
  }
  if (changers.size > 0) return `others may change it (its access list lets ${[...changers].join(", ")} change it)`
  if (readers.size > 0 && options.othersMayRead !== true) {
    return `other users may read it (its access list lets ${[...readers].join(", ")} read it)`
  }
  return undefined
}

/**
 * Whether `list` gives the owner of its entry nothing but reading the list,
 * by an OWNER RIGHTS entry that holds for the entry itself, as
 * `privateList` does: without one, an owner `xrio` cannot see could always
 * read and change the list, and so give itself any right.
 */
export const keepsOwnerOut = (list: AccessList): boolean =>
  list.entries?.some((entry) => entry.type === "A" && !entry.inheritOnly && identifierOf(entry.trustee) === ownerRights)
    ?? false

/**
 * The path of `name`, a program of Windows' own, in its system folder: by
 * name, `PATH` could find another first, as Git for Windows puts its own
 * `whoami` before Windows'.
 */
const systemProgram = (name: string) => win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", name)

/** Runs `icacls` with `args`, giving what it printed where it failed. */
const icacls = (path: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: () =>
      new Promise<void>((resolve, reject) => {
        execFile(systemProgram("icacls.exe"), [...args], { windowsHide: true }, (error, stdout, stderr) => {
          if (error === null) resolve()
          else reject(new Error(`${stdout}${stderr}`.trim() || error.message))
        })
      }),
    catch: (cause) => new AccessListUnavailable({ path, reason: reasonOf(cause) })
  })

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Runs `use` with a new folder of this user's temporary folder, which
 * `icacls` saves a list to or restores one from, and removes it after.
 */
const withScratch = <A>(path: string, use: (folder: string) => Effect.Effect<A, AccessListUnavailable>) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "xrio-access-")),
      catch: (cause) => new AccessListUnavailable({ path, reason: reasonOf(cause) })
    }),
    use,
    (folder) => Effect.promise(() => rm(folder, { recursive: true, force: true }))
  )

/**
 * The access list of the file or folder at `path`, as `icacls /save`
 * writes it to a file: the entry's name on one line and its list on the
 * next, in UTF-16. A link at `path` is followed.
 */
export const read = Effect.fn("AccessList.read")(function*(path: string) {
  const text = yield* withScratch(path, (folder) =>
    Effect.gen(function*() {
      const saved = join(folder, "list")
      yield* icacls(path, [path, "/save", saved])
      return yield* Effect.tryPromise({
        try: () => readFile(saved).then((bytes) => bytes.toString("utf16le")),
        catch: (cause) => new AccessListUnavailable({ path, reason: reasonOf(cause) })
      })
    }))
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u)
  const list = parse(lines[1] ?? "")
  if (list === undefined) {
    return yield* new AccessListUnavailable({ path, reason: "its access list holds an entry xrio does not read" })
  }
  return list
})

/** The security identifier of the account this process runs as, read once. */
let currentUser: string | undefined

/** The security identifier of the account this process runs as, as `whoami /user` gives it. */
export const user: Effect.Effect<string, AccessListUnavailable> = Effect.suspend(() =>
  currentUser === undefined
    ? Effect.tryPromise({
      try: () =>
        new Promise<string>((resolve, reject) => {
          execFile(
            systemProgram("whoami.exe"),
            ["/user", "/fo", "csv", "/nh"],
            { windowsHide: true },
            (error, stdout) => {
              const identifier = /"(S-1-[0-9-]+)"\s*$/u.exec(stdout)?.[1]
              if (error === null && identifier !== undefined) resolve(identifier)
              else reject(error ?? new Error("whoami gave no security identifier"))
            }
          )
        }),
      catch: (cause) => new AccessListUnavailable({ path: "whoami", reason: reasonOf(cause) })
    }).pipe(Effect.tap((identifier) => Effect.sync(() => (currentUser = identifier))))
    : Effect.succeed(currentUser)
)

/**
 * Why the file or folder at `path` is not private to this account
 * (`problemOf`), or `undefined` when it is.
 */
export const privacyProblem = Effect.fn("AccessList.privacyProblem")(function*(
  path: string,
  options: JudgeOptions = {}
) {
  return problemOf(yield* read(path), yield* user, options)
})

/**
 * The list `makePrivate` gives a folder for the user whose security
 * identifier is `identifier`: the user and the system
 * may do anything with it and what it holds, the owner may only read the
 * list, whoever it is, and nothing above the folder is passed on to it.
 */
export const privateList = (identifier: string) => `D:PAI(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`

/**
 * Gives the folder at `folder`, as the system resolves it, `privateList`'s
 * list, in place of whatever it had, and each entry within it the part it
 * passes on, as `chmod 0700` makes a folder private on Linux. It is set as
 * `icacls /restore` sets a list saved from the folder above, whole, so that
 * no entry the folder had before is kept, as `/grant` keeps them.
 */
export const makePrivate = Effect.fn("AccessList.makePrivate")(function*(folder: string) {
  const name = basename(folder)
  if (name === "") return yield* new AccessListUnavailable({ path: folder, reason: "it is the root of a drive" })
  const text = `\uFEFF${name}\r\n${privateList(yield* user)}\r\n`
  return yield* withScratch(folder, (scratch) =>
    Effect.gen(function*() {
      const saved = join(scratch, "list")
      yield* Effect.tryPromise({
        try: () => writeFile(saved, Buffer.from(text, "utf16le")),
        catch: (cause) => new AccessListUnavailable({ path: folder, reason: reasonOf(cause) })
      })
      yield* icacls(folder, [dirname(folder), "/restore", saved])
    }))
})

/**
 * Takes away every entry of the access list of the file at `file` but those
 * its folder passes on to it, as `chmod 0600` does on Linux for a file in a
 * folder `makePrivate` made private.
 */
export const inheritOnly = Effect.fn("AccessList.inheritOnly")(function*(file: string) {
  yield* icacls(file, [file, "/reset"])
})

/**
 * Makes the folder at `folder` private to this account, as `makePrivate`
 * does, unless it is already: no one else may read or change it
 * (`problemOf`) and its owner is kept out (`keepsOwnerOut`), as a folder
 * within one `makePrivate` made is by what it passes on. Setting a list
 * passes it on to every entry the folder holds, which takes as long as
 * the folder is large, so a folder already private is left as it is.
 */
export const ensurePrivate = Effect.fn("AccessList.ensurePrivate")(function*(folder: string) {
  // A list this module cannot read is replaced as one that is not private.
  const list = yield* Effect.option(read(folder))
  if (Option.isSome(list) && problemOf(list.value, yield* user) === undefined && keepsOwnerOut(list.value)) return
  yield* makePrivate(folder)
})
