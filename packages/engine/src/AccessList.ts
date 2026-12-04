// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Option, PlatformError, Schema } from "effect"
import { execFile } from "node:child_process"
import { readdir } from "node:fs/promises"
import { win32 } from "node:path"

/**
 * Windows keeps no mode bits: who may read or change a folder or a file is
 * its access list, which `0700` and `0600` do not touch, and Node reports
 * every entry's mode as `0666`, or `0444` for one marked read-only. This
 * module reads access lists through `cacls`, sets them through `icacls`,
 * both of which every Windows has, with no file of their own between, as
 * the Security Descriptor Definition Language writes them, and judges them
 * as Linux's checks judge mode bits.
 *
 * It does not read an entry's owner: no program Windows ships gives it as
 * an identifier fit to compare in less than about a second. The lists
 * `makePrivate` sets give any owner other than this user nothing but
 * reading the list instead (OWNER RIGHTS), so that one `xrio` does not
 * know can neither read the folder, or what it holds, nor give itself the
 * right to; this user keeps its own grant. A folder's list does not keep
 * other accounts from what it holds as a `0700` folder does on Linux:
 * Windows lets any account open a file by its full path through folders it
 * may not list, so each entry within is only as private as its own list.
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
 * The list `text` holds, as `cacls /S` prints it, or `undefined` when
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
  /** Whether others may read the entry, as long as none may change it. */
  readonly othersMayRead?: boolean
  /**
   * Whether an owner `xrio` cannot see may keep the rights an owner always
   * has, to read and change the list: so for a folder about to be given
   * `privateList`'s list, which takes them away.
   */
  readonly ownerMayChange?: boolean
}

/**
 * Why an entry with `list` is not private to `user`, a security
 * identifier, or `undefined` when it is: an entry allows anyone but the
 * user, the system and the administrators to read or change it, or, unless
 * `othersMayRead`, to read it; an OWNER RIGHTS entry gives the owner more
 * than reading the list, or, unless `ownerMayChange`, none keeps the owner
 * out (`keepsOwnerOut`); or there is no list at all. A list's entry passed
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
    const named = groupNames[identifier] === undefined ? identifier : `${identifier} (${groupNames[identifier]})`
    if ((entry.rights & changeRights) !== 0) changers.add(named)
    else if ((entry.rights & readRights) !== 0) readers.add(named)
  }
  if (changers.size > 0) return `others may change it (its access list lets ${[...changers].join(", ")} change it)`
  if (readers.size > 0 && options.othersMayRead !== true) {
    return `other users may read it (its access list lets ${[...readers].join(", ")} read it)`
  }
  if (options.ownerMayChange !== true && !keepsOwnerOut(list)) {
    return "its owner, which xrio does not read, may change its access list, since no OWNER RIGHTS entry keeps it out"
  }
  return undefined
}

/**
 * Whether `list` gives the owner of its entry nothing but reading the list,
 * by an OWNER RIGHTS entry that holds for the entry itself, as
 * `privateList` does and passes on: without one, an owner `xrio` cannot see
 * could always read and change the list, and so give itself any right.
 */
export const keepsOwnerOut = (list: AccessList): boolean =>
  list.entries?.some((entry) => entry.type === "A" && !entry.inheritOnly && identifierOf(entry.trustee) === ownerRights)
    ?? false

/** Windows' own folder, where its programs are. */
const systemRoot = () => process.env["SystemRoot"] ?? "C:\\Windows"

/**
 * Runs `name`, a program of Windows' own, with `args`, giving what it
 * printed, or what it printed as its failure. It is run from Windows'
 * system folder, since by name `PATH` could find another first, as Git for
 * Windows puts its own `whoami` before Windows'; and with Windows' folder
 * alone as its environment, which holds none of the Engine's settings,
 * such as a proxy's credentials, for a record of a crash to keep.
 */
const runProgram = (path: string, name: string, args: ReadonlyArray<string>) =>
  Effect.callback<string, AccessListUnavailable>((resume) => {
    execFile(
      win32.join(systemRoot(), "System32", name),
      [...args],
      { windowsHide: true, encoding: "latin1", env: { SystemRoot: systemRoot() } },
      (error, stdout, stderr) =>
        resume(
          error === null
            ? Effect.succeed(stdout)
            : Effect.fail(new AccessListUnavailable({ path, reason: `${stdout}${stderr}`.trim() || error.message }))
        )
    )
  })

/**
 * The lists `cacls /S` printed, one entry to a line: its path, a space and
 * its list in quotes. A path holds no quote on Windows, so each list is the
 * line's last quoted text. A name outside ASCII prints as the console's code
 * page writes it, which only the words of a refusal show.
 */
const listsOf = (printed: string) =>
  printed.split(/\r?\n/u).flatMap((line) => {
    const found = /^(.*) "([^"]*)"\s*$/u.exec(line)
    return found === null ? [] : [{ path: found[1] ?? "", text: found[2] ?? "" }]
  })

/** `text`, a list `cacls` printed for `path`, parsed, or the failure that it is not one this module reads. */
const parsedAt = (path: string, text: string) => {
  const list = parse(text)
  return list === undefined
    ? Effect.fail(new AccessListUnavailable({ path, reason: "its access list holds an entry xrio does not read" }))
    : Effect.succeed(list)
}

/** The access list of the file or folder at `path`, as `cacls /S` prints it. A link at `path` is followed. */
export const read = Effect.fn("AccessList.read")(function*(path: string) {
  const [printed] = listsOf(yield* runProgram(path, "cacls.exe", [path, "/S"]))
  return yield* parsedAt(path, printed?.text ?? "")
})

/**
 * The access list of each entry within the folder at `folder`, at any
 * depth, with its path as `cacls` printed it, read in one run of
 * `cacls <folder>\* /T /S`: none for an empty folder.
 */
export const readWithin = Effect.fn("AccessList.readWithin")(function*(folder: string) {
  const names = yield* Effect.tryPromise({
    try: () => readdir(folder),
    catch: (cause) => new AccessListUnavailable({ path: folder, reason: reasonOf(cause) })
  })
  if (names.length === 0) return []
  const printed = listsOf(yield* runProgram(folder, "cacls.exe", [win32.join(folder, "*"), "/T", "/S"]))
  return yield* Effect.forEach(
    printed,
    ({ path, text }) => Effect.map(parsedAt(path, text), (list) => ({ path, list }))
  )
})

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** The security identifier of the account this process runs as, read once. */
let currentUser: string | undefined

/** The security identifier of the account this process runs as, as `whoami /user` gives it. */
export const user: Effect.Effect<string, AccessListUnavailable> = Effect.suspend(() =>
  currentUser === undefined
    ? runProgram("whoami", "whoami.exe", ["/user", "/fo", "csv", "/nh"]).pipe(
      Effect.flatMap((printed) => {
        const identifier = /"(S-1-[0-9-]+)"\s*$/u.exec(printed)?.[1]
        return identifier === undefined
          ? Effect.fail(new AccessListUnavailable({ path: "whoami", reason: "it gave no security identifier" }))
          : Effect.succeed(identifier)
      }),
      Effect.tap((identifier) => Effect.sync(() => (currentUser = identifier)))
    )
    : Effect.succeed(currentUser)
).pipe(Effect.withSpan("AccessList.user"))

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
 * Why the folder at `folder` is not private to this account, with all it
 * holds, or `undefined` when it is: its own list judged as `problemOf`
 * judges it, then, unless `within` is false, each entry's within it, the
 * first one not private named by its path.
 */
export const folderProblem = Effect.fn("AccessList.folderProblem")(function*(
  folder: string,
  options: { readonly within?: boolean } = {}
) {
  const identifier = yield* user
  const own = problemOf(yield* read(folder), identifier)
  if (own !== undefined || options.within === false) return own
  for (const entry of yield* readWithin(folder)) {
    const problem = problemOf(entry.list, identifier)
    if (problem !== undefined) return `${entry.path} within it: ${problem}`
  }
  return undefined
})

/**
 * The list `makePrivate` gives a folder for the user whose security
 * identifier is `identifier`: the user and the system may do anything with
 * it and what it holds, an owner may only read the list, whoever it is,
 * and nothing above the folder is passed on to it.
 */
export const privateList = (identifier: string) => `D:PAI(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`

/**
 * Gives the folder at `folder`, as the system resolves it, `privateList`'s
 * list, in place of whatever it had, and every entry within it only what
 * the folder passes on, as `chmod 0700` makes a folder private on Linux:
 * `icacls /reset /T` takes away each entry's own grants, the folder's
 * among them, then the folder is given this user's, the system's and the
 * owner's, and last loses what it took from above. An entry within that
 * cannot be reset fails it. It is then read again, all it holds with it,
 * and fails unless private, naming why.
 */
export const makePrivate = Effect.fn("AccessList.makePrivate")(function*(folder: string) {
  const identifier = yield* user
  yield* runProgram(folder, "icacls.exe", [folder, "/reset", "/T", "/Q"])
  yield* runProgram(folder, "icacls.exe", [
    folder,
    "/grant:r",
    `*${identifier}:(OI)(CI)F`,
    `*${system}:(OI)(CI)F`,
    `*${ownerRights}:(OI)(CI)(RC)`
  ])
  yield* runProgram(folder, "icacls.exe", [folder, "/inheritance:r"])
  const problem = yield* folderProblem(folder)
  return problem === undefined
    ? undefined
    : yield* new AccessListUnavailable({ path: folder, reason: `it could not be made private: ${problem}` })
})

/**
 * Takes away every entry of the access list of the file at `file` but those
 * its folder passes on to it, as `chmod 0600` does on Linux for a file in a
 * folder `makePrivate` made private.
 */
export const resetToFolder = Effect.fn("AccessList.resetToFolder")(function*(file: string) {
  yield* runProgram(file, "icacls.exe", [file, "/reset"])
})

/**
 * Makes the folder at `folder` private to this account, as `makePrivate`
 * does, unless it is already, as `folderProblem` reads it: with all it
 * holds, unless `within` is false, as for a folder only just made in one
 * already private. Setting a list passes it on to every entry the folder
 * holds, which takes as long as the folder is large, so a folder already
 * private is left as it is.
 */
export const ensurePrivate = Effect.fn("AccessList.ensurePrivate")(function*(
  folder: string,
  options: { readonly within?: boolean } = {}
) {
  // A list this module cannot read is replaced as one that is not private.
  const problem = yield* Effect.option(folderProblem(folder, options))
  if (Option.isSome(problem) && problem.value === undefined) return
  yield* makePrivate(folder)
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
