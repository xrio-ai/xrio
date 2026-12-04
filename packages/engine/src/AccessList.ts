// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Option, PlatformError, Result, Schema } from "effect"
import { spawn } from "node:child_process"
import { readdir } from "node:fs/promises"
import { win32 } from "node:path"
import { createInterface } from "node:readline"

/**
 * Windows keeps no mode bits: who may read or change a folder or a file is
 * its access list, which `0700` and `0600` do not touch, and Node reports a
 * mode there that its list does not decide: on a hosted Windows runner,
 * `0666` for each regular file and folder, whatever its list. This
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
 * may not list, so each entry within is only as private as its own list,
 * and one that is not is refused, naming it, and never changed: an entry's
 * own grants may already have let another account read it.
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
  /**
   * Whether a folder passes it on to every file and folder made within it,
   * at any depth: it is passed on to files and to folders, and not to their
   * entries alone.
   */
  readonly passedOnWhole: boolean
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
 * Whether `trustee` names `user`, a security identifier: as itself, or, for
 * the machine's own administrator account, whose identifier ends in `-500`,
 * as `LA`, the alias a list writes for that account, as a hosted runner's
 * account is written.
 */
const namesUser = (trustee: string, user: string) =>
  identifierOf(trustee) === user || (trustee === "LA" && /^S-1-5-21-\d+-\d+-\d+-500$/u.test(user))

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
  return {
    type,
    inheritOnly: flagNames.includes("IO"),
    passedOnWhole: flagNames.includes("OI") && flagNames.includes("CI") && !flagNames.includes("NP"),
    rights: mask,
    trustee
  }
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
  const passedOn = (list.entries ?? []).filter((entry) => entry.type === "A" && entry.passedOnWhole)
  if (!passedOn.some((entry) => namesUser(entry.trustee, user) && givesAll(entry))) {
    return "this user could not open again what is made in it, since it passes on no grant of every right to this "
      + "user to all it holds"
  }
  if (!passedOn.some((entry) => identifierOf(entry.trustee) === ownerRights)) {
    return "what is made in it would leave its owner its rights, since it passes on no OWNER RIGHTS entry to all it holds"
  }
  return undefined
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
 * environment, which holds none of the Engine's settings, such as a
 * proxy's credentials, for a record of a crash to keep. Interrupted, it
 * ends the program, so that none is left running.
 */
const runProgram = (path: string, name: string, args: ReadonlyArray<string>, line: (text: string) => boolean) =>
  Effect.callback<void, AccessListUnavailable>((resume) => {
    const child = spawn(win32.join(systemRoot(), "System32", name), [...args], {
      windowsHide: true,
      env: { SystemRoot: systemRoot() },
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
 * Why the folder at `folder` is not private to this account itself, as
 * `problemOf` judges its list, or would not make what is made in it so
 * (`passOnProblem`), or `undefined` when it is and would.
 */
const ownProblem = Effect.fn("AccessList.ownProblem")(function*(folder: string) {
  const list = yield* read(folder)
  const identifier = yield* user
  return problemOf(list, identifier) ?? passOnProblem(list, identifier)
})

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

/** One walk of the entries within `folder`, as `problemWithin` makes it. */
const walkWithin = Effect.fn("AccessList.walkWithin")(function*(folder: string, options: JudgeOptions) {
  const entries = yield* Effect.tryPromise({
    try: () => readdir(folder, { recursive: true, withFileTypes: true }),
    catch: (cause) => new AccessListUnavailable({ path: folder, reason: reasonOf(cause) })
  })
  const link = entries.find((entry) => entry.isSymbolicLink())
  if (link !== undefined) {
    const problem = `${
      win32.join(link.parentPath, link.name)
    } within it is a link or a junction, which may lead outside it`
    return { _tag: "Judged", problem } satisfies Walk
  }
  if (entries.length === 0) return { _tag: "Judged", problem: undefined } satisfies Walk
  const identifier = yield* user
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
    const problem = problemOf(list, identifier, options)
    if (problem !== undefined) found = `${printed.path} within it: ${problem}`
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
  return Result.isFailure(ran) ? yield* ran.failure : { _tag: "Judged", problem: undefined } satisfies Walk
})

/**
 * Why an entry within the folder at `folder`, at any depth, is not private
 * to this account, as `problemOf` judges it with `options`, or `undefined`
 * when none is: the first one found, named by its path. Each entry is judged
 * by its whole list, the grants it takes from above among them. A link or a
 * junction within is refused unread, since a walk of the lists would go
 * through it to entries outside the folder. Each entry's list is read in one
 * run of `cacls <folder>\* /T /S`, which ends at the first entry not
 * private, however many the folder holds, and a line of its output that is
 * not an entry's list is a failure, so that no entry goes unjudged. A walk
 * that stops at an entry within the folder (`stoppedAt`) is made again, up
 * to ten times in all, since a running Engine may remove or rename what it
 * holds while a client walks it; then it fails, naming the entry.
 */
export const problemWithin = Effect.fn("AccessList.problemWithin")(function*(
  folder: string,
  options: JudgeOptions = {}
) {
  for (let walk = 1;; walk++) {
    const walked = yield* walkWithin(folder, options)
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

/**
 * Why the folder at `folder` is not private to this account, with all it
 * holds, or `undefined` when it is: its own list judged (`problemOf`,
 * `passOnProblem`), then, unless `within` is false, each entry's within it
 * (`problemWithin`).
 */
export const folderProblem = Effect.fn("AccessList.folderProblem")(function*(
  folder: string,
  options: { readonly within?: boolean } = {}
) {
  const own = yield* ownProblem(folder)
  if (own !== undefined || options.within === false) return own
  return yield* problemWithin(folder)
})

/**
 * The list `makePrivate` gives a folder for the user whose security
 * identifier is `identifier`: the user and the system may do anything with
 * it and what it holds, an owner may only read the list, whoever it is,
 * and nothing above the folder is passed on to it.
 */
export const privateList = (identifier: string) => `D:PAI(A;OICI;FA;;;${identifier})(A;OICI;FA;;;SY)(A;OICI;RC;;;OW)`

/** Runs `icacls` with `args` for `path`. */
const icacls = (path: string, args: ReadonlyArray<string>) => runProgram(path, "icacls.exe", args, () => true)

/**
 * Gives the folder at `folder`, as the system resolves it, `privateList`'s
 * entries and no grant to anyone else but the administrators, as `chmod
 * 0700` makes a folder private on Linux, in steps that each leave it no
 * wider than before: this user's, the system's and the owner's grants are
 * set, which all within it take from it; then what it took from above is
 * dropped, or kept as grants of its own, as `icacls` keeps them under a
 * user's temporary folder on a hosted runner; then each grant of its own to
 * an account but this user, the system and the administrators is removed.
 * An entry within keeps any grant of its own, which `problemWithin`
 * refuses. The folder's own list is then read again, and the call fails
 * unless it is private and passes privacy on.
 */
export const makePrivate = Effect.fn("AccessList.makePrivate")(function*(folder: string) {
  const identifier = yield* user
  yield* icacls(folder, [
    folder,
    "/grant:r",
    `*${identifier}:(OI)(CI)F`,
    `*${system}:(OI)(CI)F`,
    `*${ownerRights}:(OI)(CI)(RC)`
  ])
  yield* icacls(folder, [folder, "/inheritance:r"])
  const others = new Set(
    ((yield* read(folder)).entries ?? []).map((entry) => identifierOf(entry.trustee)).filter((trustee) =>
      trustee !== identifier && trustee !== system && trustee !== ownerRights && !administrators.has(trustee)
    )
  )
  for (const trustee of others) {
    if (!trustee.startsWith("S-")) {
      return yield* new AccessListUnavailable({
        path: folder,
        reason: `it could not be made private: its access list names ${trustee}, which xrio cannot remove by name`
      })
    }
    yield* icacls(folder, [folder, "/remove:g", `*${trustee}`])
  }
  const problem = yield* ownProblem(folder)
  return problem === undefined ? undefined : yield* new AccessListUnavailable({
    path: folder,
    reason: `it could not be made private: ${problem}`
  })
})

/**
 * Makes the folder at `folder` private to this account, as `makePrivate`
 * does, unless its own list already is and passes privacy on. Unless
 * `within` is false, as for a folder only just made in one already private,
 * it fails, naming the entry and changing nothing, when an entry within is
 * not private (`problemWithin`), since another account may already have read
 * it:
 *
 * - before the folder's list is changed, where it is not private: each entry
 *   is judged as it stands, grants it takes from above the folder included,
 *   since `makePrivate` drops those with the folder's, and so the sign that
 *   another account could read the entry. Its owner is not asked about yet,
 *   since what the folder then passes on keeps the owner out;
 * - after, where an entry's own list is all that can still give another
 *   account a right, or leave its owner its own.
 *
 * Setting a list passes it on to every entry the folder holds, which takes
 * as long as the folder is large, so a folder already private is left as it
 * is.
 */
export const ensurePrivate = Effect.fn("AccessList.ensurePrivate")(function*(
  folder: string,
  options: { readonly within?: boolean } = {}
) {
  const judged = options.within !== false
  // A list this module cannot read is replaced as one that is not private.
  const own = yield* Effect.option(ownProblem(folder))
  if (Option.isNone(own) || own.value !== undefined) {
    const before = judged ? yield* problemWithin(folder, { ownerMayChange: true }) : undefined
    if (before !== undefined) {
      return yield* new AccessListUnavailable({
        path: folder,
        reason: `${before}, so another account may have read or changed it: remove it, and xrio makes the folder `
          + "private"
      })
    }
    yield* makePrivate(folder)
  }
  const after = judged ? yield* problemWithin(folder) : undefined
  return after === undefined ? undefined : yield* new AccessListUnavailable({
    path: folder,
    reason: `${after}: give it only what its folder passes on, as icacls /reset does, or remove it`
  })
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
