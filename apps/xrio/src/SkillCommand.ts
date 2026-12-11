// SPDX-License-Identifier: AGPL-3.0-only
import { AccessList, Storage, SystemErrors, WindowsEntryCalls } from "@xrio-dev/engine"
import { Config, Context, Effect, Exit as EffectExit, Option, Ref, Result, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { createHash, randomBytes } from "node:crypto"
import { type BigIntStats, constants } from "node:fs"
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  unlink
} from "node:fs/promises"
import { win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { isFullyQualifiedOn } from "xrio-contract"
import { parse } from "yaml"
import { Place } from "./ConfigFile.ts"
import { Exit, exitCodes } from "./ExitCode.ts"
import { lookUp, type LookupFailed, type Lookups, type PathRefused, reaches, sharedReason } from "./FolderLookup.ts"
import { inHome, replacementCharacter, replacementMeaning } from "./Folders.ts"
import { heldPath, type OwnLine, ownLineParts, OwnLineSchema, warn, writeOwnOutput } from "./Output.ts"
import { readBounded, sameEntry } from "./PrivateFile.ts"

/** The coding tools whose skill folders `xrio skill install` writes to. */
const skillTools = ["claude", "codex"] as const

/** A coding tool whose skill folder `xrio skill install` writes to: `claude`, Claude Code, or `codex`, Codex. */
export type SkillTool = (typeof skillTools)[number]

/** Each tool's name, as a person reads it in a message. */
const toolNames: { readonly [Tool in SkillTool]: string } = { claude: "Claude Code", codex: "Codex" }

/**
 * The folder each tool reads the skill from, below the home folder for the
 * user's own skills, or below the working directory for a project's: a skill
 * is a folder of its name holding `SKILL.md`, in the format both tools read.
 * Claude Code reads `~/.claude/skills`, or `skills` in the folder
 * `CLAUDE_CONFIG_DIR` names, and a project's `.claude/skills`;
 * Codex reads `~/.agents/skills` and a project's `.agents/skills`, as each
 * tool's documentation of skills says.
 */
export const skillFolders: { readonly [Tool in SkillTool]: ReadonlyArray<string> } = {
  claude: [".claude", "skills", "xrio"],
  codex: [".agents", "skills", "xrio"]
}

/** The variable that names Claude Code's own folder, which it reads in place of `~/.claude`. */
const claudeConfigVariable = "CLAUDE_CONFIG_DIR"

/** The name of the file a tool reads in a skill's folder. */
const skillFileName = "SKILL.md"

/** The skill file as the repository holds it, beside this package's source, which `xrio skill install` copies. */
export const skillSource = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url))

/**
 * The value of `metadata.written-by` in the frontmatter of the skill file,
 * which tells a file `xrio skill install` wrote from one it did not.
 */
export const writtenBy = "xrio skill install"

/** The line of the skill file's frontmatter that holds {@link writtenBy}, which the stamp follows. */
const writtenByLine = `  written-by: ${writtenBy}\n`

/** The key, under `metadata`, of the SHA-256 of what `xrio skill install` wrote, without the line that holds it. */
const digestKey = "written-sha256"

/** The most of a file found in the skill's place that is read, to tell whether it is one `xrio` wrote. */
const mostRead = 1024 * 1024

/** The frontmatter a tool reads, between a `---` on the file's first line and the next line that is `---`. */
const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/u

const WrittenByXrio = Schema.Struct({
  metadata: Schema.Struct({ "written-by": Schema.Literal(writtenBy), [digestKey]: Schema.String })
})
const isWrittenByXrio = Schema.is(WrittenByXrio)

/** The SHA-256 of `text`, as UTF-8, in hexadecimal. */
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/** The line `stamped` adds to a skill file's frontmatter for the digest `digest`. */
const digestLine = (digest: string) => `  ${digestKey}: ${digest}\n`

/**
 * `source`, the repository's skill file, as `xrio skill install` writes it:
 * with the SHA-256 of `source` under `metadata`, right after the line that
 * says who wrote it, so that a later run can tell the file it wrote, as it
 * wrote it, from one edited since ({@link writtenUnchanged}). `source` must
 * hold that line once, which a test of the repository's file checks.
 */
export const stamped = (source: string): string =>
  source.replace(writtenByLine, `${writtenByLine}${digestLine(sha256(source))}`)

/**
 * Whether `text`, a skill file's, is one `xrio skill install` wrote and no
 * one has changed since: its frontmatter, read as YAML, gives
 * `metadata.written-by` as {@link writtenBy} and a `metadata.written-sha256`
 * that is the SHA-256 of the file without the line that holds it. A file
 * with no frontmatter, frontmatter that cannot be read as YAML, or any byte
 * changed but in that line is not.
 */
export const writtenUnchanged = (text: string): boolean => {
  const found = frontmatter.exec(text)?.[1]
  if (found === undefined) return false
  const read = Result.try(() => parse(found))
  if (Result.isFailure(read) || !isWrittenByXrio(read.success)) return false
  const digest = read.success.metadata[digestKey]
  const line = `${writtenByLine}${digestLine(digest)}`
  return text.includes(line) && sha256(text.replace(line, writtenByLine)) === digest
}

/**
 * The skill cannot be installed there, for `reason`, in words: its checks
 * refused the path or what is at the skill file's place, or the path cannot
 * be followed as it stands, which the user can fix. No skill file was
 * written for the tool, though folders made on the way may stay, and so may
 * the new file of the run's own, once made, when the system refuses its
 * removal, which `reason` then names.
 */
class SkillRefused extends Schema.TaggedError<SkillRefused>()("SkillRefused", { reason: OwnLineSchema }) {}

/**
 * The skill could not be written, for `reason`, in words, as the system
 * refused a step, as making a folder, writing a file or putting it in
 * place, or refused a lookup for a reason other than how the path stands,
 * as `EIO`; what was at the skill file's place is kept.
 */
class SkillNotWritten extends Schema.TaggedError<SkillNotWritten>()("SkillNotWritten", { reason: OwnLineSchema }) {}

/** A call of the file system's failed with the system's error `code`, when it gave one. */
class SystemCallFailed extends Schema.TaggedError<SystemCallFailed>()("SystemCallFailed", {
  code: Schema.UndefinedOr(Schema.String)
}) {}

/** `effect`, a call of the file system's, failing with `SystemCallFailed` and the system's error code. */
const systemCall = <A>(effect: () => Promise<A>) =>
  Effect.tryPromise({ try: effect, catch: (cause) => new SystemCallFailed({ code: SystemErrors.codeOf(cause) }) })

/** `(<code>)` after a reason, for the system's error code when it gave one, and nothing otherwise. */
const codeWords = (code: string | undefined) => code === undefined ? "" : ` (${code})`

/**
 * `folder` as a line names it: as a path `xrio` holds (`heldPath`) where it
 * is `held`, a folder below the one the user gave that `xrio` chose, and as
 * a text, cleaned with its line, otherwise.
 */
const folderNamed = (folder: string, held: boolean) => held ? heldPath(folder) : folder

/**
 * Why the system refused a step of the writing in `folder`, by its error
 * `code`, in words, never its message; `folder` named as a path `xrio`
 * holds where it is `held` (`folderNamed`).
 */
const writeReason = (code: string | undefined, folder: string, held = false): OwnLine => {
  const named = folderNamed(folder, held)
  switch (code) {
    case "EACCES":
    case "EPERM":
      return ["this user may not write in ", named, codeWords(code)]
    case "EROFS":
      return ["the file system of ", named, " can only be read"]
    case "ENOSPC":
    case "EDQUOT":
      return ["the file system of ", named, ", or this user's share of it, is full"]
    default:
      return ["the writing in ", named, ` failed${codeWords(code)}`]
  }
}

/**
 * `effect`, a step of the writing in `folder`, the skill's own, failing with
 * `SkillNotWritten` for why the system refused it, the folder named as a
 * path `xrio` holds.
 */
const writing = <A>(folder: string, effect: () => Promise<A>) =>
  systemCall(effect).pipe(
    Effect.mapError((error) => new SkillNotWritten({ reason: writeReason(error.code, folder, true) }))
  )

/** `effect`, a read of the file at `path`, failing with `SkillNotWritten` for why the system refused it. */
const reading = <A>(path: string, effect: () => Promise<A>) =>
  systemCall(effect).pipe(
    Effect.mapError((error) =>
      new SkillNotWritten({ reason: [heldPath(path), ` could not be read${codeWords(error.code)}`] })
    )
  )

/** Node's own file system calls, for the path's rule (`FolderLookup`). */
const skillLookups: Lookups = {
  lstat: (path) => lstat(path, { bigint: true }),
  readlink: (path) => readlink(path, { encoding: "buffer" }),
  cwd: () => process.cwd()
}

/**
 * The system's error codes for a path that cannot be followed as it
 * stands, as through a folder that does not exist or that this user may
 * not look in: a refusal the user can fix by the path or its folders.
 */
const pathCodes: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM"])

/** Why the system could not look a path up, by its error `code`, in words, and never the runtime's message. */
const lookupWords = (code: string | undefined) =>
  code === "ENOENT"
    ? "a folder on its path does not exist"
    : code === "ENOTDIR"
    ? "a part of its path is not a folder"
    : code === "ELOOP"
    ? "its path goes through too many symbolic links"
    : code === "ENAMETOOLONG"
    ? "its path is too long"
    : code === "EACCES" || code === "EPERM"
    ? `this user may not look in a folder on its path (${code})`
    : `the lookup failed${codeWords(code)}`

/**
 * A lookup of `path` the system refused with its error `code`: a refusal
 * (`SkillRefused`, code 2) where the code says the path cannot be followed
 * as it stands (`pathCodes`), which the user can fix; and otherwise, as for
 * `EIO`, a step the system refused (`SkillNotWritten`, code 1).
 */
const lookupFailed = (path: string, code: string | undefined) =>
  code !== undefined && pathCodes.has(code)
    ? new SkillRefused({ reason: `${path}: ${lookupWords(code)}` })
    : new SkillNotWritten({ reason: `${path}: ${lookupWords(code)}` })

/**
 * Why the path's rule could not look `path` up (`FolderLookup`): the rule's
 * own refusal, with its reason, as a refusal; or the system's, by its error
 * code (`lookupFailed`).
 */
const notLookedUp = (path: string, error: PathRefused | LookupFailed) =>
  error._tag === "PathRefused"
    ? new SkillRefused({ reason: `${path}: ${error.reason}` })
    : lookupFailed(path, error.code)

/** What to do in place of a folder another user could change. */
const advice = "install the skill in a folder only you can change"

/**
 * `folder` as the file system reaches it, every link followed, with the
 * folders on the way that their group may write in; refused when another
 * user could change a name on the way to it (`lookUp`), since that user
 * could then choose what an agent reads as its instructions. A folder its
 * group may write in is taken: it is a folder the agent's tool reads its
 * skills from, so whoever can write in it can put a skill there with or
 * without `xrio`, and refusing would not keep that group from the skills
 * the tool reads, while a umask of 002 leaves such folders writable by
 * their group. Refusing would close the limits `writeWhole` states, where a
 * member acts between the check and the write; those are stated instead.
 */
const ownFolder = (folder: string) =>
  lookUp(folder, skillLookups, "no secret").pipe(
    Effect.mapError((error) => notLookedUp(folder, error)),
    Effect.flatMap((looked) =>
      "shared" in looked
        ? Effect.fail(new SkillRefused({ reason: sharedReason(looked, advice) }))
        : Effect.succeed(looked)
    )
  )

/** The entry of `path`, a folder the lookup reached, as `lstat` gives it. */
const entryOf = (path: string) =>
  systemCall(() => lstat(path, { bigint: true })).pipe(Effect.mapError(({ code }) => lookupFailed(path, code)))

/**
 * `parts` below `base`, each folder made where it is missing and checked
 * before anything is made in it (`ownFolder`): so a folder is made only in
 * one no other user can change, but the members of a group that may write
 * in it, and a link on the way, as a skills folder kept elsewhere, is
 * followed and checked where it leads. A folder is made `0755`, less the
 * umask, since a skill is no secret, and never writable by its group,
 * whatever the umask.
 *
 * It gives the last folder as the file system reaches it, refused when any
 * user may put an entry in it, as a sticky folder such as `/tmp` lets any
 * user do, since another user could then put a file in the skill file's
 * place before it is written; and the folders on the way that their group
 * may write in, each once, in the order they were reached. Among those are
 * the skill's own folder and the tool's skills folder above it when their
 * group may write in them with the sticky bit set too: there the group's
 * new entries, another skill or a file beside the skill file, are what the
 * tool reads. Higher up, the sticky bit keeps the entries this run makes,
 * as in `/tmp`, from the group.
 */
const ownFolders = Effect.fn("SkillCommand.ownFolders")(function*(base: string, parts: ReadonlyArray<string>) {
  // The folders on the way that their group may write in, each told apart by its entry (`sameEntry`), not by its
  // name, since the lookups of the folders below `base` each walk the whole path, by whatever spelling it takes.
  const named: Array<{ readonly name: string; readonly info: BigIntStats }> = []
  const name = Effect.fn("SkillCommand.name")(function*(path: string, entry?: BigIntStats) {
    const info = entry ?? (yield* entryOf(path))
    if (!named.some((each) => sameEntry(each.info, info))) named.push({ name: path, info })
  })
  /**
   * The folder `given`, its path as given, leads to: looked up and checked
   * (`ownFolder`), then found, by the file system by that path, to be the
   * folder the lookup reached, before anything is made in it, with its
   * entry. They differ where a link's text is not where it leads, as one
   * of /proc's, where `..` follows a folder this user may not look in, or
   * where a name on the path changes as the command runs.
   */
  const reach = Effect.fn("SkillCommand.reach")(function*(given: string) {
    const looked = yield* ownFolder(given)
    for (const each of looked.groupWritable) yield* name(each)
    const entry = yield* entryOf(looked.reached)
    const same = yield* reaches(`${given}/.`, entry, skillLookups).pipe(
      Effect.mapError((error) => notLookedUp(given, error))
    )
    if (!same) {
      return yield* new SkillRefused({
        reason: `${given} leads the file system to another folder than its links' text names, or to none, as a `
          + "link of /proc's or a name changed as it ran can: install the skill by a path without such links"
      })
    }
    return { folder: looked.reached, entry }
  })
  let given = base
  let at = yield* reach(given)
  // The tool's skills folder as the lookup reached it, any link to it followed: the folder before the last.
  let skills = at
  for (const part of parts) {
    skills = at
    given = `${given}/${part}`
    const next = `${at.folder}/${part}`
    // A folder there already, or a link to one, is checked as any other; whatever else is there fails the check.
    yield* systemCall(() => mkdir(next, { mode: 0o755 })).pipe(
      Effect.catch(({ code }) =>
        code === "EEXIST" ? Effect.void : Effect.fail(new SkillNotWritten({ reason: writeReason(code, at.folder) }))
      )
    )
    at = yield* reach(given)
  }
  if ((at.entry.mode & 0o002n) !== 0n) {
    return yield* new SkillRefused({
      reason: [heldPath(at.folder), ` lets any user put a file in it, a sticky folder too: ${advice}`]
    })
  }
  // Sticky and writable by their group, the skills folder and the skill's own are named too: there the group's new
  // entries, another skill or a file beside the skill file, are what the tool reads.
  if ((skills.entry.mode & 0o1020n) === 0o1020n) yield* name(skills.folder, skills.entry)
  if ((at.entry.mode & 0o1020n) === 0o1020n) yield* name(at.folder, at.entry)
  return { folder: at.folder, groupWritable: named.map((each) => each.name) }
})

/** Why an access list or an owner could not be read on Windows, for `path`, as a step the system refused. */
const unread = (path: string, held = false) => (error: AccessList.AccessListUnavailable) =>
  new SkillNotWritten({
    reason: [folderNamed(path, held), `: its owner and access list could not be read: ${error.reason}`]
  })

/**
 * The root of a share named as a device path, `\\?\UNC\server\share` or
 * `\\.\UNC\server\share`, which Node's `win32.parse` gives as `\\?\UNC\`
 * alone, the name of no share.
 */
const deviceShareRoot = /^\\\\[?.]\\UNC\\[^\\]+\\[^\\]+\\?/iu

/** `path` without the separators that end it, as two spellings of a root are compared. */
const withoutEndingSeparator = (path: string) => path.replace(/\\+$/u, "")

/** The root of `path`'s drive or share, `path` a full path as Node resolves it: a share's as a device path too. */
export const rootOf = (path: string) => deviceShareRoot.exec(path)?.[0] ?? win32.parse(path).root

/**
 * The drive or share `root`, a root as `rootOf` gives it, names, so that two
 * spellings of one root compare equal: without a device path's prefix, a
 * share's `\\?\UNC\` read as `\\`, without the separators that end it,
 * and in upper case, as Windows reads a drive's letter and a share's name.
 */
const rootKey = (root: string) =>
  withoutEndingSeparator(root).replace(/^\\\\[?.]\\UNC\\/iu, "\\\\").replace(/^\\\\[?.]\\(?=[A-Za-z]:)/u, "")
    .toUpperCase()

/** Every folder from the root of `path`'s drive or share (`rootOf`) down to `path`, the root first. */
const foldersDownTo = (path: string) => {
  const root = rootOf(path)
  const folders: Array<string> = []
  for (let folder = path; withoutEndingSeparator(folder).length > withoutEndingSeparator(root).length;) {
    folders.unshift(folder)
    folder = win32.dirname(folder)
  }
  return [root, ...folders]
}

/**
 * On Windows, the folder `parts` below `base` lead to, each made where it is
 * missing, as `ownFolders` gives it elsewhere. Windows keeps no mode bits, so
 * every folder from the root of `base`'s drive or share down to the skill's
 * own is read from one handle on it, not following it, on the worker thread
 * that keeps a stop from waiting on a file system that stalls
 * (`WindowsEntryCalls.Calls`), and refused when it is a link or a junction,
 * which is not followed: whoever may change one, or the folder it is in,
 * chooses where the tool reads; when its owner is another account than this
 * user, the system and the administrators, or TrustedInstaller, which owns
 * a drive's root as Windows installs it (`AccessList.wayOwnerProblemOf`);
 * when its access list lets another account change it or what it holds,
 * and for the tool's skills folder and the skill's own, which the tool
 * lists, add to it (`AccessList.changeListProblem`); and, for the skill's
 * own, when a file made in it would take a list that lets another account
 * change it, that denies, or none of the folder's (`AccessList.passedToFileProblem`).
 * Which groups this user is in is not read, so a grant of those rights to
 * any group but the administrators refuses the folder, and no folder is named
 * as one its group may write in.
 *
 * `base` is first held to how Windows reads it and Node opens it
 * (`Storage.windowsProblemOf`), so that a pipe's or a device's name is
 * refused before anything opens it; and refused when a part of it ends in a
 * period or a space (`AccessList.readAsAnotherName`), which Windows drops
 * from the part when a prefix of the path that ends there is read, so that
 * the walk would read another folder than the one the install goes through.
 * It is refused, too, where the file system resolves `base` on another
 * drive or share than the one it names, as through a drive letter `subst`
 * gives a folder, or one that names a share: whoever may change a folder
 * above that one, or a junction on the way to it, which the walk from the
 * drive's own root does not see, may change where the drive letter leads.
 * Only the root is compared, so a short name, as `RUNNER~1`, or another
 * case of a name below it, is taken.
 *
 * A missing folder is first judged by the list the folder above would give
 * it (`AccessList.passedToFolder`), so that one that would be refused is not
 * made; then it is made as `mkdir` makes it, and judged again as made.
 * `xrio` changes no folder's list.
 */
const ownFoldersOnWindows = Effect.fn("SkillCommand.ownFoldersOnWindows")(function*(
  base: string,
  parts: ReadonlyArray<string>
) {
  const problem = yield* Storage.windowsProblemOf(base)
  if (problem !== undefined) return yield* new SkillRefused({ reason: `${base}: ${problem}` })
  const resolved = win32.resolve(base)
  const dropped = resolved.slice(rootOf(resolved).length).split(win32.sep).find(AccessList.readAsAnotherName)
  if (dropped !== undefined) {
    return yield* new SkillRefused({
      reason: `${base}: its part ${JSON.stringify(dropped)} ends in a period or a space, which Windows drops where the `
        + "part ends a path, so that a folder on the way could not be read as itself: name it without that end"
    })
  }
  const user = yield* AccessList.user.pipe(Effect.mapError(unread(base)))
  const calls = yield* WindowsEntryCalls.Calls
  /** Why a folder at `folder`, as `where` places it, whose list is `list`, may not be on the way, if it may not. */
  const listProblem = (list: AccessList.AccessList, where: AccessList.WayFolder, last: boolean) =>
    AccessList.changeListProblem(list, user, where) ?? (last ? AccessList.passedToFileProblem(list, user) : undefined)
  // A folder the walk reaches is `held` below `base`, where `xrio` chose it: the skills folder and the skill's own.
  const refused = (folder: string, why: string, held: boolean) =>
    new SkillRefused({ reason: [folderNamed(folder, held), `: ${why}: ${advice}`] })
  const readAt = Effect.fn("SkillCommand.readAt")(function*(folder: string, held: boolean) {
    return yield* calls.read(folder).pipe(Effect.mapError(unread(folder, held)))
  })
  const judged = Effect.fn("SkillCommand.judged")(function*(
    folder: string,
    read: AccessList.Read | undefined,
    where: AccessList.WayFolder,
    last: boolean,
    held: boolean
  ) {
    const named = folderNamed(folder, held)
    if (read === undefined) return yield* new SkillRefused({ reason: [named, `: ${lookupWords("ENOENT")}`] })
    if (read.reparsePoint) {
      return yield* new SkillRefused({
        reason: [
          named,
          " is a link or a junction, which xrio skill install does not follow on Windows: install the skill by a "
          + "path without links or junctions"
        ]
      })
    }
    if (read.kind !== "Folder") return yield* new SkillRefused({ reason: [named, `: ${lookupWords("ENOTDIR")}`] })
    const why = listProblem(read.list, where, last) ?? AccessList.wayOwnerProblemOf(read.owner, user)
    return why === undefined ? read : yield* refused(folder, why, held)
  })
  let above: AccessList.Read | undefined
  for (const folder of foldersDownTo(resolved)) {
    above = yield* judged(folder, yield* readAt(folder, false), "Above", false, false)
  }
  // A drive letter that stands for a folder, or names a share, resolves on another drive or share.
  const real = yield* systemCall(() => realpath(resolved)).pipe(Effect.mapError(({ code }) => lookupFailed(base, code)))
  if (rootKey(rootOf(real)) !== rootKey(rootOf(resolved))) {
    return yield* new SkillRefused({
      reason: `${base}: its drive stands for ${real}, as a drive subst gives a folder or one that names a share does, `
        + "and whoever may change a folder or a junction on the way to that one may change where it leads: name the "
        + "folder by its own path"
    })
  }
  let folder = resolved
  for (const [index, part] of parts.entries()) {
    const next = win32.join(folder, part)
    // The tool lists its skills folder and the skill's own, the last two.
    const where = index >= parts.length - 2 ? "Read" : "Above"
    const last = index === parts.length - 1
    const found = yield* readAt(next, true)
    if (found === undefined && above !== undefined) {
      // What `mkdir` would give it: refused before it is made, rather than made and left.
      const wouldTake = AccessList.passedToFolder(above.list)
      const why = typeof wouldTake === "string" ? wouldTake : listProblem(wouldTake, where, last)
      if (why !== undefined) return yield* refused(next, `as made, ${why}`, true)
      yield* systemCall(() => mkdir(next)).pipe(
        Effect.catch(({ code }) =>
          code === "EEXIST"
            ? Effect.void
            // The folder it is made in: `base` itself first, which the user gave, and one `xrio` chose after.
            : Effect.fail(new SkillNotWritten({ reason: writeReason(code, folder, index > 0) }))
        )
      )
    }
    above = yield* judged(next, found ?? (yield* readAt(next, true)), where, last, true)
    folder = next
  }
  return folder
})

/**
 * What is at the skill file's place: nothing; a regular file of this user's
 * or root's and its text; a folder; one another user owns; on Windows, a
 * file another account may change, with why (`existingOnWindows`); or
 * anything else, a link, a named pipe or a file this user cannot read among
 * them.
 */
type Existing =
  | { readonly _tag: "Nothing" }
  | { readonly _tag: "File"; readonly text: string }
  | { readonly _tag: "Folder" }
  | { readonly _tag: "Another's" }
  | { readonly _tag: "Changeable"; readonly reason: string }
  | { readonly _tag: "Other" }

/**
 * Closes `file` once its use has ended: on a stop, the close is started and
 * not waited on; otherwise it runs where a stop that comes then can cut it,
 * its own failure let go.
 */
const closedUnlessStopped = (file: FileHandle, exit: EffectExit.Exit<unknown, unknown>) =>
  EffectExit.hasInterrupts(exit)
    ? Effect.sync(() => {
      void file.close().catch(() => undefined)
    })
    : Effect.interruptible(systemCall(() => file.close()).pipe(Effect.ignore))

/**
 * What is at `path`, the skill file's place, opened without following a
 * link and without waiting, so that a named pipe there cannot hold the
 * command, and read through the one handle: a regular file of at most
 * {@link mostRead} bytes, read whole as UTF-8 text, however few bytes each
 * read gives; a folder; a file another user than root owns; or else
 * something `xrio` did not write, a file this user may not read included,
 * which `--force` may still replace. What cannot be opened, as a link, a
 * socket or what this user may not read, is told the same way from its
 * entry.
 */
const existingSkillFile = Effect.fn("SkillCommand.existingSkillFile")(function*(path: string) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const self = process.geteuid?.()
  const calls = yield* SkillPlacing
  return yield* Effect.acquireUseRelease(
    // The open and the close can be stopped, as `writeWhole`'s can, so that a SIGINT or SIGTERM waits on neither.
    Effect.interruptible(systemCall(() => calls.open(path, flags, 0))),
    (file) =>
      Effect.gen(function*() {
        const info = yield* reading(path, () => file.stat())
        if (info.isDirectory()) return { _tag: "Folder" } satisfies Existing
        if (self !== undefined && info.uid !== self && info.uid !== 0) return { _tag: "Another's" } satisfies Existing
        if (!info.isFile()) return { _tag: "Other" } satisfies Existing
        const bytes = yield* readBounded(
          (buffer, offset, length, position) =>
            reading(path, () => file.read(buffer, offset, length, position)).pipe(Effect.map((read) => read.bytesRead)),
          mostRead
        )
        return bytes === undefined ? { _tag: "Other" } satisfies Existing : fileOf(bytes)
      }),
    (file, exit) => closedUnlessStopped(file, exit)
  ).pipe(
    // Only the open fails with `SystemCallFailed`: the reads fail as `SkillNotWritten`. Whatever cannot be opened
    // is told from its entry, as an opened one is from its handle, whichever error the system gives, since that
    // differs by system: a link, which `O_NOFOLLOW` refuses, a socket (`ENXIO` on Linux, `EOPNOTSUPP` on macOS), and
    // what this user may not read.
    Effect.catchTag("SystemCallFailed", ({ code }) =>
      code === "ENOENT"
        ? Effect.succeed<Existing>({ _tag: "Nothing" })
        : systemCall(() => lstat(path, { bigint: true })).pipe(
          Effect.mapError(({ code: looked }) => lookupFailed(path, looked)),
          Effect.flatMap((info) =>
            info.isDirectory()
              ? Effect.succeed<Existing>({ _tag: "Folder" })
              : self !== undefined && info.uid !== BigInt(self) && info.uid !== 0n
              ? Effect.succeed<Existing>({ _tag: "Another's" })
              // A file of this user's or root's that the system did not refuse to open, which could not be opened for
              // another reason, as too many open files: nothing can be told of it, so the run ends rather than refuse
              // or replace it unread. One it refused to open (`EACCES`, `EPERM`) is a file xrio did not write.
              : info.isFile() && code !== "EACCES" && code !== "EPERM"
              ? Effect.fail(new SkillNotWritten({ reason: [heldPath(path), ` could not be opened${codeWords(code)}`] }))
              : Effect.succeed<Existing>({ _tag: "Other" })
          )
        ))
  )
})

/**
 * A regular file's `bytes` as what is at the skill file's place: its text,
 * where they are UTF-8, and otherwise something `xrio` did not write. A byte
 * order mark is kept as the character it is, so that a file that starts with
 * one reads as other text.
 */
const fileOf = (bytes: Uint8Array): Existing => {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  return Result.match(Result.try(() => decoder.decode(bytes)), {
    onFailure: (): Existing => ({ _tag: "Other" }),
    onSuccess: (text): Existing => ({ _tag: "File", text })
  })
}

/**
 * On Windows, what is at `path`, the skill file's place, as
 * `existingSkillFile` tells it elsewhere: read from one handle on the entry
 * itself, never followed, with its owner and, for a regular file, at most one
 * byte past {@link mostRead} of its bytes, on the worker thread that keeps a
 * stop from waiting on a file system that stalls (`WindowsEntryCalls.Calls`).
 * An entry another account than this user, the system and the administrators
 * owns is another's (`AccessList.ownerProblemOf`), a link among them. A
 * folder, or a junction, which Windows takes for one, is a folder, which a
 * file cannot be renamed over. A file link, which `--force` may replace by
 * the rename that puts a file in place, never through it, is something
 * `xrio` did not write. So is a file whose access list lets another account
 * change it (`AccessList.fileChangeProblem`), whatever it holds, since what
 * it holds may change after it is read: one `--force` replaces with a file
 * that takes its folder's list. A file whose contents could not be opened,
 * as one whose data this user may not read, though its entry could be, is
 * A file whose contents could not be read, as one whose data this user may
 * not read, ends the run and is kept, `--force` or not, since the read
 * cannot tell a refusal of its data from a sharing violation of a file in
 * use, which `--force` must not replace unread.
 */
const existingOnWindows = Effect.fn("SkillCommand.existingOnWindows")(function*(path: string) {
  const calls = yield* WindowsEntryCalls.Calls
  const found = yield* calls.read(path, mostRead).pipe(
    Effect.mapError((error) =>
      new SkillNotWritten({
        reason: [
          heldPath(path),
          `: its owner, access list and contents could not be read: ${error.reason}: move it away, or make it `
          + "readable to this user, and run xrio skill install again"
        ]
      })
    )
  )
  if (found === undefined) return { _tag: "Nothing" } satisfies Existing
  const user = yield* AccessList.user.pipe(Effect.mapError(unread(path, true)))
  if (AccessList.ownerProblemOf(found.owner, user) !== undefined) return { _tag: "Another's" } satisfies Existing
  if (found.kind === "Folder") return { _tag: "Folder" } satisfies Existing
  if (found.reparsePoint) return { _tag: "Other" } satisfies Existing
  const changeable = AccessList.fileChangeProblem(found.list, user)
  if (changeable !== undefined) return { _tag: "Changeable", reason: changeable } satisfies Existing
  return found.contents === undefined || found.contents.byteLength > mostRead
    ? { _tag: "Other" } satisfies Existing
    : fileOf(found.contents)
})

/**
 * The file system calls an install makes at the skill file's place: the open
 * of what is there and of the new file, the read of the new file back, and
 * the link, rename and removal that put the new file in place. Node's own,
 * but where a test makes one fail, as an `unlink` with `EIO`, or wait for
 * ever.
 */
export interface PlacingCalls {
  readonly open: (path: string, flags: number, mode: number) => Promise<FileHandle>
  readonly readFile: (path: string) => Promise<Uint8Array>
  readonly link: (existing: string, path: string) => Promise<void>
  readonly rename: (from: string, to: string) => Promise<void>
  readonly unlink: (path: string) => Promise<void>
}

/** The file system calls an install makes at the skill file's place: Node's own, unless a test gives others. */
export const SkillPlacing = Context.Reference<PlacingCalls>("xrio/xrio/SkillCommand/SkillPlacing", {
  defaultValue: () => ({ open, readFile: (path) => readFile(path), link, rename, unlink })
})

/**
 * Writes `text` to the skill file's place in `folder` whole: first to a new
 * file of this run's own beside it, created only if nothing is there and
 * never through a link, written and closed, a failed close refusing it too,
 * since it can mean a write that did not reach the disk; then put in place
 * so that an agent reads the old file or the new one, never part of one. To
 * an empty place it is linked, which fails if anything has come there since
 * it was found empty, so that nothing is replaced unasked; over a file
 * found there, which `replace` says may go, it is renamed. The new file is
 * removed on every failure the process sees once this run has made it, and
 * a removal the system refuses then is said in the failure's reason. Once
 * it is linked, its first name is removed, one already gone counting as
 * removed; a removal the system refuses then leaves the skill file in
 * place, and gives why the new file's first name is left (`left`), for the
 * command to say with its warnings, before the line that says what it did.
 * A SIGINT or SIGTERM ends it at its next step, the skill file in place
 * whole or not at all, and what it would have said may go unsaid: the new
 * file, if it stays, is `.SKILL.md.<twelve hexadecimal digits>` beside the
 * skill file, which no tool reads as a skill and no later run removes.
 *
 * The new file is read back before it is put in place (`readsBack`), and
 * removed, as on any failure, when it cannot be read or reads back
 * otherwise.
 *
 * It is not synced to the disk before it is put in place: a loss of power
 * just after it can leave the file empty, which the next run refuses as a
 * file it did not write, until it is run with `--force`. That keeps the
 * command to calls Node's permission model allows, which refuses every
 * sync, and which a test runs it under to show that it uses no network.
 *
 * "Whole" is this run's own bytes only where no one else may write in
 * `folder`. The check and the write are not one step, and in a folder its
 * group may write in, a member of the group can act between them, each a
 * stated limit:
 * - a file the member puts at the skill file's place after the check is
 *   overwritten by the rename;
 * - the new file, once closed, can be replaced by the member's own before
 *   it is linked or renamed by its path, which then puts the member's file
 *   in place;
 * - a folder on the way swapped in that instant, as for a link, takes the
 *   new file and its rename to a folder of the member's choosing that this
 *   user may write in, where the rename overwrites a `SKILL.md` the command
 *   never checked.
 */
const writeWhole = Effect.fn("SkillCommand.writeWhole")(function*(
  folder: string,
  text: string,
  replace: boolean,
  onWindows: boolean
) {
  const calls = yield* SkillPlacing
  const separator = onWindows ? win32.sep : "/"
  const path = `${folder}${separator}${skillFileName}`
  const staged = `${folder}${separator}.${skillFileName}.${randomBytes(6).toString("hex")}`
  // Windows has no `O_NOFOLLOW`, which Node leaves undefined there: an exclusive create takes no name already there,
  // a link's included.
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  const unremoved = (code: string | undefined): OwnLine => [
    heldPath(staged),
    ", the file ",
    heldPath(path),
    ` was first written to, could not be removed${codeWords(code)}: remove it`
  ]
  // A name already gone is removed: what is said of a removal the system refuses, if it is refused.
  const unremovedUnlessGone = (code: string | undefined) => code === "ENOENT" ? undefined : unremoved(code)
  // Why the new file is left under its first name when the write fails, if it is: said with the failure.
  const leftOnFailure = yield* Ref.make<OwnLine | undefined>(undefined)
  const removeStaged = systemCall(() => calls.unlink(staged)).pipe(
    Effect.catch(({ code }) => Ref.set(leftOnFailure, unremovedUnlessGone(code)))
  )
  /**
   * Puts the new file in place: linked to an empty place, which fails if anything came there, or renamed over one;
   * once in place, with why the new file's first name, which the system would not remove, is left, if it is.
   */
  const putInPlace: Effect.Effect<OwnLine | undefined, SkillRefused | SkillNotWritten> = replace
    ? writing(folder, () => calls.rename(staged, path)).pipe(Effect.as(undefined))
    : systemCall(() => calls.link(staged, path)).pipe(
      Effect.catch(({ code }) =>
        Effect.fail(
          code === "EEXIST"
            ? new SkillRefused({
              reason: [
                heldPath(path),
                " appeared while the skill was written, and is kept: run xrio skill install again"
              ]
            })
            : code === "EPERM" || code === "EOPNOTSUPP" || code === "ENOTSUP"
            ? new SkillNotWritten({
              reason: [
                heldPath(path),
                ` could not be linked into place${
                  codeWords(code)
                }: its file system may not support hard links, as FAT and exFAT do not, or a policy forbids them; install the skill on another file system`
              ]
            })
            : new SkillNotWritten({ reason: writeReason(code, folder, true) })
        )
      ),
      // Linked, the new file's first name goes: one the system will not remove is said, not left in silence.
      Effect.andThen(
        systemCall(() => calls.unlink(staged)).pipe(
          Effect.as(undefined),
          Effect.catch(({ code }) => Effect.succeed(unremovedUnlessGone(code)))
        )
      )
    )
  const left = yield* Effect.acquireUseRelease(
    // The open can be stopped, so that a SIGINT or SIGTERM does not wait on it: a file it makes after the stop is the
    // staged file a stop may leave.
    Effect.interruptible(writing(folder, () => calls.open(staged, flags, 0o644))),
    (file) =>
      Effect.gen(function*() {
        yield* writing(folder, () => file.writeFile(text))
        yield* writing(folder, () => file.close())
        yield* readsBack(calls, staged, path, text)
        return yield* putInPlace
      }),
    // Run only once this run's open made the new file: closed, its own failure let go, and removed unless put in
    // place, a removal the system refuses said with the failure. On a stop, the close and the removal are started
    // and not waited on, so that the run ends at once; the new file stays if they do not finish first.
    (file, exit) =>
      EffectExit.hasInterrupts(exit)
        ? Effect.sync(() => {
          void file.close().catch(() => undefined).then(() => calls.unlink(staged)).catch(() => undefined)
        })
        // Without a stop, the close and the removal run where one that comes now can cut them.
        : Effect.interruptible(
          systemCall(() => file.close()).pipe(
            Effect.ignore,
            Effect.andThen(EffectExit.isSuccess(exit) ? Effect.void : removeStaged)
          )
        )
  ).pipe(
    Effect.catch((error) =>
      Effect.flatMap(Ref.get(leftOnFailure), (note) =>
        Effect.fail(
          note === undefined
            ? error
            : error._tag === "SkillRefused"
            ? new SkillRefused({ reason: [...ownLineParts(error.reason), "; and ", ...ownLineParts(note)] })
            : new SkillNotWritten({ reason: [...ownLineParts(error.reason), "; and ", ...ownLineParts(note)] })
        ))
    )
  )
  return { path, left }
})

/**
 * The new file at `staged`, for the skill file's place `path`, read back
 * whole through `calls` and compared with `text`, the bytes written: on
 * Windows a folder may pass on to a file made in it a list that lets this
 * user write it but not read it, which the lists' checks do not tell, since
 * which groups this user is in is not read; elsewhere a umask may leave it
 * no read bit for its owner. A file this user may not read is a refusal; one
 * that cannot be read for another reason, or reads back otherwise, a step
 * that failed.
 *
 * Node's open, as libuv makes it on Windows, asks for backup semantics on
 * every file, so that it can open a folder too: a process whose token has
 * SeBackupPrivilege enabled reads the file past its list, and the read-back
 * passes there for a file the tool, run without that privilege, cannot
 * read. That is a stated limit.
 */
const readsBack = Effect.fn("SkillCommand.readsBack")(function*(
  calls: PlacingCalls,
  staged: string,
  path: string,
  text: string
) {
  const bytes = yield* systemCall(() => calls.readFile(staged)).pipe(
    Effect.mapError(({ code }) =>
      code === "EACCES" || code === "EPERM"
        ? new SkillRefused({
          reason: [
            heldPath(path),
            `: the file written for it could not be read back by this user${
              codeWords(code)
            }, as the access list or mode it took does not let this user read it: ${advice}`
          ]
        })
        : new SkillNotWritten({
          reason: [heldPath(path), `: the file written for it could not be read back${codeWords(code)}`]
        })
    )
  )
  if (!Buffer.from(bytes).equals(Buffer.from(text, "utf8"))) {
    return yield* new SkillNotWritten({ reason: [heldPath(path), ": the file written for it reads back otherwise"] })
  }
  return undefined
})

/** What `xrio skill install` did for one tool. */
type Outcome = "written" | "updated" | "replaced" | "unchanged"

/**
 * Installs `text`, the stamped skill file (`stamped`), for `tool` below
 * `base`, the home folder or the working directory: its folders made where
 * missing, each checked first (`ownFolders`), and the file written whole
 * (`writeWhole`), unless the one there is already the same. A file there
 * that `xrio skill install` wrote and no one has changed since
 * ({@link writtenUnchanged}) is updated; anything else at its place, a file
 * it wrote that was edited since included, is replaced only when `force`
 * says so, and otherwise refused. A folder there, and a file another user
 * owns, are refused either way: a file cannot be renamed over a folder, and
 * another user may change that file again.
 */
const installSkill = Effect.fn("SkillCommand.installSkill")(function*(
  where: Where,
  text: string,
  force: boolean
): Effect.fn.Return<
  {
    readonly path: string
    readonly outcome: Outcome
    readonly groupWritable: ReadonlyArray<string>
    readonly left?: OwnLine | undefined
  },
  SkillRefused | SkillNotWritten
> {
  const { platform } = yield* Place
  if (platform === "win32") {
    return yield* placeIn(yield* ownFoldersOnWindows(where.base, where.parts), [], text, force, true)
  }
  const { folder, groupWritable } = yield* ownFolders(where.base, where.parts)
  return yield* placeIn(folder, groupWritable, text, force, false)
})

/** `installSkill`'s step once its folders are found: the file at `folder`'s skill file's place, looked at and written. */
const placeIn = Effect.fn("SkillCommand.placeIn")(function*(
  folder: string,
  groupWritable: ReadonlyArray<string>,
  text: string,
  force: boolean,
  onWindows: boolean
) {
  const place = `${folder}${onWindows ? win32.sep : "/"}${skillFileName}`
  const existing = yield* (onWindows ? existingOnWindows(place) : existingSkillFile(place))
  switch (existing._tag) {
    case "Folder":
      return yield* new SkillRefused({
        reason: [heldPath(place), " is a folder: remove it, and run xrio skill install again"]
      })
    case "Another's":
      return yield* new SkillRefused({ reason: [heldPath(place), ` is another user's: ${advice}`] })
    case "File":
      if (existing.text === text) return { path: place, outcome: "unchanged" as const, groupWritable }
      break
    default:
      break
  }
  const ours = existing._tag === "File" && writtenUnchanged(existing.text)
  if (existing._tag !== "Nothing" && !ours && !force) {
    return yield* new SkillRefused({
      reason: [
        heldPath(place),
        existing._tag === "Changeable"
          ? `: ${existing.reason}, so it may not hold what it holds now: give --force to replace it with a file `
            + "that takes its folder's access list, or move it away"
          : existing._tag === "File" && frontmatter.test(existing.text) && existing.text.includes(writtenByLine)
          ? " was written by xrio skill install and changed since: give --force to replace it, or move it away"
          : " is not a skill file xrio skill install wrote: give --force to replace it, or move it away"
      ]
    })
  }
  const { path, left } = yield* writeWhole(folder, text, existing._tag !== "Nothing", onWindows)
  const outcome: Outcome = existing._tag === "Nothing" ? "written" : ours ? "updated" : "replaced"
  return { path, outcome, groupWritable, left }
})

/** The warning for each folder in `folders` its group may write in, for `tool`. */
const groupWarnings = (tool: SkillTool, folders: ReadonlyArray<string>) =>
  folders.map((folder) =>
    `${folder} has its group's write bit set: its group can change the skills ${toolNames[tool]} reads there`
  )

/** Each of `lines` said on standard error, each tried whether or not one before it could be written: the first failure. */
const sayEach = (lines: ReadonlyArray<OwnLine>) =>
  Effect.map(
    Effect.forEach(lines, (line) => Effect.exit(warn(line))),
    (said) => said.find(EffectExit.isFailure)
  )

/** The line `xrio skill install` writes for what it did for one tool. */
const outcomeLine = (tool: SkillTool, path: string, outcome: Outcome): OwnLine => {
  const name = toolNames[tool]
  switch (outcome) {
    case "written":
      return [`${name}: wrote `, heldPath(path)]
    case "updated":
      return [`${name}: updated `, heldPath(path)]
    case "replaced":
      return [`${name}: replaced `, heldPath(path), ", a file xrio skill install had not written as it was"]
    case "unchanged":
      return [`${name}: `, heldPath(path), " is up to date"]
    default:
      return outcome satisfies never
  }
}

/**
 * Ends the command, saying on standard error that `what` was not installed
 * and why: with the code of an invalid request for a refusal the user can
 * fix, and of an internal failure for a step the system refused.
 */
const stopFor = (what: string, error: SkillRefused | SkillNotWritten) =>
  Effect.andThen(
    warn([`${what} was not installed: `, ...ownLineParts(error.reason)]),
    Effect.fail(
      new Exit({ code: error._tag === "SkillRefused" ? exitCodes.invalid_request : exitCodes.internal })
    )
  )

/** Where a tool's skill goes: a folder that must exist, and the folders below it, made where missing. */
interface Where {
  readonly base: string
  readonly parts: ReadonlyArray<string>
}

/**
 * Where `tool`'s skill goes: for `project`, below the working directory;
 * otherwise below the home folder, or, for Claude Code, below the folder
 * `CLAUDE_CONFIG_DIR` names when it is set and not empty, which Claude Code
 * reads in place of `~/.claude`, its personal skills among what it holds.
 * Refused (`SkillRefused`) where that folder's path is not absolute or holds
 * U+FFFD, which may stand for bytes that were not UTF-8 (`replacementMeaning`).
 */
const whereFor = Effect.fn("SkillCommand.whereFor")(function*(tool: SkillTool, project: boolean) {
  const { workingDirectory, home, platform } = yield* Place
  const parts = skillFolders[tool]
  if (project) {
    return workingDirectory.includes(replacementCharacter)
      ? yield* new SkillRefused({ reason: `the working directory's path holds U+FFFD. ${replacementMeaning}` })
      : { base: workingDirectory, parts } satisfies Where
  }
  if (tool === "claude") {
    const named = yield* Config.option(Config.String(claudeConfigVariable)).pipe(
      Effect.mapError(() => new SkillRefused({ reason: `${claudeConfigVariable} cannot be read` }))
    )
    const folder = Option.filter(named, (value) => value !== "")
    if (Option.isSome(folder)) {
      // Fully qualified on Windows, where `\folder` and `C:folder` are read from the current drive or its folder.
      if (!isFullyQualifiedOn(platform, folder.value)) {
        return yield* new SkillRefused({
          reason: platform === "win32"
            ? `${claudeConfigVariable} is not a fully qualified path, from a drive's letter and its separator or a `
              + "share's server and name: set it to Claude Code's folder by its full path, or unset it"
            : `${claudeConfigVariable} is not an absolute path: set it to Claude Code's folder by its absolute path, or unset it`
        })
      }
      if (folder.value.includes(replacementCharacter)) {
        return yield* new SkillRefused({ reason: `${claudeConfigVariable} holds U+FFFD. ${replacementMeaning}` })
      }
      return { base: folder.value, parts: parts.slice(1) } satisfies Where
    }
  }
  return yield* inHome(platform, home, [], Option.none()).pipe(
    Effect.mapError((error) =>
      new SkillRefused({ reason: error.advice("give --project to install it in the working directory") })
    ),
    Effect.map((base): Where => ({ base, parts }))
  )
})

const skillFlags = {
  tool: Flag.Literals("tool", skillTools).pipe(
    Flag.atLeast(0),
    Flag.withDescription(
      "Which tool to install the skill for: claude, in .claude/skills/xrio, or for this user in CLAUDE_CONFIG_DIR's skills/xrio when it is set and not empty, or codex, in .agents/skills/xrio; may be repeated, and both by default"
    )
  ),
  project: Flag.Boolean("project").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Install the skill for the project in the working directory, in its own folders, rather than for this user, in the home folder"
    )
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Replace a file at the skill's place that xrio skill install did not write, or that was changed since it wrote it"
    )
  )
}

/**
 * `xrio skill install`: writes the skill file, which teaches a coding agent
 * to use `xrio`, where each tool asked for reads it, and says on standard
 * output what it did for each, and on standard error each folder on the way
 * that its group may write in. It writes files and nothing else. A refusal,
 * such as a folder another user could change or a file it did not write, or
 * a path that cannot be followed as it stands, ends it with the code of an invalid request (`SkillRefused`); a
 * step the system refuses, or a lookup it refuses for another reason, with
 * that of an internal failure (`SkillNotWritten`); either once what it did
 * for the tools before is written.
 */
const install = Command.make("install", skillFlags, ({ tool, project, force }) =>
  Effect.gen(function*() {
    const source = yield* Effect.tryPromise({
      try: () => readFile(skillSource, "utf8"),
      catch: (cause) =>
        new SkillNotWritten({
          reason: `its source, ${skillSource}, cannot be read${codeWords(SystemErrors.codeOf(cause))}`
        })
    }).pipe(Effect.catch((error) => stopFor("the skill", error)))
    const text = stamped(source)
    const tools: ReadonlyArray<SkillTool> = tool.length === 0 ? skillTools : [...new Set(tool)]
    for (const each of tools) {
      // A SIGINT or SIGTERM ends the run with 130 at its next step, and what it would have said after that step may
      // go unsaid: the lines below, a staged file left among them. No line here holds a stopped run.
      const { path, outcome, groupWritable, left } = yield* whereFor(each, project).pipe(
        Effect.flatMap((where) => installSkill(where, text, force)),
        // A refusal or a failure before the file is in place says its reason alone: the warning for a folder its
        // group may write in goes with a file in place.
        Effect.catch((error) => stopFor(`the skill for ${toolNames[each]}`, error))
      )
      // The warnings first, so that a line on standard output that cannot be written does not keep them back, then a
      // file of this run's own left beside the skill file; a line that could not be written ends the run once each
      // has been tried.
      const failed = yield* sayEach([...groupWarnings(each, groupWritable), ...(left === undefined ? [] : [left])])
      if (failed !== undefined) return yield* Effect.failCause(failed.cause)
      yield* writeOwnOutput(outcomeLine(each, path, outcome))
      if (left !== undefined) return yield* new Exit({ code: exitCodes.internal })
    }
    return undefined
  })).pipe(
    Command.withDescription(
      "Write the skill file that teaches a coding agent to use xrio where Claude Code or Codex reads it, for this user or the project in the working directory; nothing else is written or sent"
    )
  )

/** `xrio skill`: the agent skill file. */
export const skillCommand = Command.make("skill").pipe(
  Command.withDescription("Install the skill file that teaches a coding agent to use xrio"),
  Command.withSubcommands([install])
)
