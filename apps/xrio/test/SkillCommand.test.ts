// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { AccessList, WindowsEntryCalls, WindowsSecurity } from "@xrio-ai/engine"
import { icacls } from "@xrio-ai/engine/test/Icacls"
import { Effect, Option, Schema } from "effect"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { link, open, readFile, rename, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, sep, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { homeVariableOf, RelativeHome, replacementMeaning } from "xrio-contract"
import { exitCodes } from "../src/ExitCode.ts"
import { rootOf } from "../src/FolderLookup.ts"
import { printableLine } from "../src/Output.ts"
import { SkillPlacing, skillSource, stamped, writtenBy, writtenUnchanged } from "../src/SkillCommand.ts"
import { deniedMark } from "./Denials.ts"
import { xrio } from "./Xrio.ts"

const skill = readFileSync(skillSource, "utf8")
/** The skill file as `xrio skill install` writes it: the repository's, stamped with the digest of what it wrote. */
const installed = stamped(skill)
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url))
const denials = fileURLToPath(new URL("Denials.ts", import.meta.url))
const claude = ".claude/skills/xrio/SKILL.md"
const codex = ".agents/skills/xrio/SKILL.md"

/** The variable that names the home folder on this system. */
const homeVariable = homeVariableOf(process.platform)

/**
 * A case of Linux's and macOS's rule, which reads modes, owners by id and a
 * group's write bit, and follows symbolic links, with Unix sockets and
 * named pipes made as those systems make them: not the rule the command
 * holds on Windows, which reads access lists and follows no link, and has
 * its own cases below.
 */
const posixOnly = it.effect.skipIf(process.platform === "win32")

/**
 * A new folder of the test's own, only this user's, as a home folder or a
 * working directory is, by the path the system resolves, so that what
 * `xrio` says it wrote reads as the test's own path; removed after the test.
 */
const folder = Effect.acquireRelease(
  Effect.sync(() => {
    const made = realpathSync(mkdtempSync(join(tmpdir(), "xrio-skill-")))
    chmodSync(made, 0o700)
    return made
  }),
  (made) =>
    Effect.sync(() => {
      // A folder a test made unwritable is made writable again, so that it can be removed.
      chmodSync(made, 0o700)
      rmSync(made, { recursive: true, force: true })
    })
)

/**
 * Runs `xrio skill install` with `args`, in `home` as the home folder and
 * `cwd` as the working directory, with `CLAUDE_CONFIG_DIR` as `claudeFolder`
 * gives it and unset otherwise, so that no test writes in a folder of the
 * machine's own Claude Code.
 */
const install = (home: string, args: ReadonlyArray<string> = [], cwd = home, claudeFolder?: string) =>
  xrio(["skill", "install", ...args], {
    place: { home, workingDirectory: cwd, platform: process.platform },
    env: { CLAUDE_CONFIG_DIR: claudeFolder }
  })

/** Every entry below `root`, files and folders, by its path from `root`, with its kind. */
const entries = (root: string): ReadonlyArray<string> =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((entry) => {
      const info = lstatSync(join(root, entry))
      // With `/` on every system, as the cases write it.
      return `${info.isDirectory() ? "folder" : info.isSymbolicLink() ? "link" : "file"} ${entry.replaceAll("\\", "/")}`
    })
    .toSorted()

/** The folders on the way to each tool's file, and the file. */
const bothTools = [
  "folder .agents",
  "folder .agents/skills",
  "folder .agents/skills/xrio",
  `file ${codex}`,
  "folder .claude",
  "folder .claude/skills",
  "folder .claude/skills/xrio",
  `file ${claude}`
].toSorted()

/** The frontmatter and `text` of a skill file as another release might hold it, before it is stamped. */
const otherSource = (text: string) =>
  `---\nname: xrio\ndescription: old\nmetadata:\n  written-by: ${writtenBy}\n---\n${text}`

/** A skill file of `text` that an earlier `xrio skill install` would have written, stamped as it wrote it. */
const earlierSkill = (text: string) => stamped(otherSource(text))

describe("xrio skill install", () => {
  it.effect("writes the skill file for each tool in the home folder, the repository's file with its stamp, and nothing else", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* install(home)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(entries(home), bothTools)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      assert.strictEqual(readFileSync(join(home, codex), "utf8"), installed)
      assert.strictEqual(
        ran.stdout,
        `Claude Code: wrote ${join(home, claude)}\nCodex: wrote ${join(home, codex)}\n`
      )
      assert.strictEqual(ran.stderr, "")
      // No secret: readable by others, as the umask leaves it, and writable by this user alone. Windows keeps no mode.
      if (process.platform !== "win32") {
        assert.strictEqual(statSync(join(home, claude)).mode & 0o022, 0)
        assert.strictEqual(statSync(join(home, ".claude")).mode & 0o022, 0)
      }
    }).pipe(Effect.scoped))

  it.effect.runIf(process.platform === "win32")(
    "names the skill file it wrote whole on Windows, in a folder whose name holds a #",
    () =>
      Effect.gen(function*() {
        // A drive's path reads as a URL's scheme, so a line cleaned as one text would cut it at its `#`.
        const home = join(yield* folder, "home#maps")
        mkdirSync(home)
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stdout, `Claude Code: wrote ${printableLine(join(home, claude))}\n`)
      }).pipe(Effect.scoped)
  )

  it.effect("says a file it wrote is up to date, and writes nothing", () =>
    Effect.gen(function*() {
      const home = yield* folder
      assert.strictEqual((yield* install(home)).code, 0)
      const before = statSync(join(home, claude), { bigint: true })
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `Claude Code: ${join(home, claude)} is up to date\n`)
      const after = statSync(join(home, claude), { bigint: true })
      assert.deepStrictEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs])
    }).pipe(Effect.scoped))

  it.effect("updates a file an earlier xrio skill install wrote, by its mark, without --force", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(codex)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, codex), earlierSkill("An earlier release's text.\n"))
      const ran = yield* install(home, ["--tool", "codex"])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `Codex: updated ${join(home, codex)}\n`)
      assert.strictEqual(readFileSync(join(home, codex), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect("refuses a file it did not write, keeping it as it was, and replaces it with --force", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, claude), "---\nname: xrio\ndescription: the user's own\n---\nMine.\n")
      const refused = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(refused.code, exitCodes.invalid_request)
      assert.strictEqual(refused.stdout, "")
      assert.include(refused.stderr, "the skill for Claude Code was not installed")
      assert.include(refused.stderr, "give --force to replace it")
      assert.strictEqual(
        readFileSync(join(home, claude), "utf8"),
        "---\nname: xrio\ndescription: the user's own\n---\nMine.\n"
      )
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), ["SKILL.md"])
      const forced = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(forced.code, 0, forced.stderr)
      assert.strictEqual(
        forced.stdout,
        `Claude Code: replaced ${join(home, claude)}, a file xrio skill install had not written as it was\n`
      )
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect("refuses an empty file it did not write without --force, as any other", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, claude), "")
      const refused = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(refused.code, exitCodes.invalid_request)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), "")
      const forced = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(forced.code, 0, forced.stderr)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect("refuses a folder in the file's place, with --force too, keeping it and leaving nothing beside it", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, claude), { recursive: true, mode: 0o755 })
      for (const args of [["--tool", "claude"], ["--tool", "claude", "--force"]]) {
        const ran = yield* install(home, args)
        assert.strictEqual(ran.code, exitCodes.invalid_request, args.join(" "))
        assert.include(ran.stderr, `${printableLine(join(home, claude))} is a folder: remove it`)
      }
      assert.isTrue(lstatSync(join(home, claude)).isDirectory())
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), ["SKILL.md"])
    }).pipe(Effect.scoped))

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "ends as an internal failure when the system refuses a write, keeping the file there and leaving nothing beside it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        const skillFolder = join(home, dirname(claude))
        mkdirSync(skillFolder, { recursive: true, mode: 0o755 })
        writeFileSync(join(home, claude), earlierSkill("An earlier release's text.\n"))
        chmodSync(skillFolder, 0o555)
        const ran = yield* install(home, ["--tool", "claude"])
        chmodSync(skillFolder, 0o755)
        assert.strictEqual(ran.code, exitCodes.internal)
        assert.include(ran.stderr, `this user may not write in ${printableLine(skillFolder)}`)
        assert.deepStrictEqual(readdirSync(skillFolder), ["SKILL.md"])
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), earlierSkill("An earlier release's text.\n"))
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a file it wrote that was changed since, keeping the change, and replaces it with --force", () =>
    Effect.gen(function*() {
      const home = yield* folder
      assert.strictEqual((yield* install(home, ["--tool", "claude"])).code, 0)
      const edited = `${installed}\nA note of the user's own.\n`
      writeFileSync(join(home, claude), edited)
      const refused = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(refused.code, exitCodes.invalid_request)
      assert.include(refused.stderr, "was written by xrio skill install and changed since: give --force to replace it")
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), edited)
      const forced = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(forced.code, 0, forced.stderr)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses a file this user may not read without --force, and replaces it with --force",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        writeFileSync(join(home, claude), "unreadable\n", { mode: 0o000 })
        const refused = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(refused.code, exitCodes.invalid_request)
        assert.include(refused.stderr, "is not a skill file xrio skill install wrote")
        const forced = yield* install(home, ["--tool", "claude", "--force"])
        assert.strictEqual(forced.code, 0, forced.stderr)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      }).pipe(Effect.scoped)
  )

  // The warning for a folder its group may write in goes with a file in place, found up to date too; a refusal says
  // its reason alone, since the command put nothing there.
  posixOnly("warns of a folder its group may write in when it finds its file up to date", () =>
    Effect.gen(function*() {
      const home = yield* folder
      assert.strictEqual((yield* install(home, ["--tool", "claude"])).code, 0)
      chmodSync(home, 0o770)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `Claude Code: ${join(home, claude)} is up to date\n`)
      assert.strictEqual(
        ran.stderr,
        `xrio: ${
          printableLine(home)
        } has its group's write bit set: its group can change the skills Claude Code reads there\n`
      )
    }).pipe(Effect.scoped))

  posixOnly(
    "refuses a file it did not write below a folder its group may write in, with no warning",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o770)
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        writeFileSync(join(home, claude), "a person's own skill\n")
        const refused = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(refused.code, exitCodes.invalid_request, refused.stderr)
        assert.strictEqual(refused.stdout, "")
        // The refusal's reason alone, and no warning for the folder its group may write in.
        assert.strictEqual(
          refused.stderr,
          `xrio: the skill for Claude Code was not installed: ${
            printableLine(join(home, claude))
          } is not a skill file xrio skill install wrote: give --force to replace it, or move it away\n`
        )
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), "a person's own skill\n")
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "refuses a skill folder any user may put a file in, a sticky one too, writing nothing in it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        chmodSync(join(home, dirname(claude)), 0o1777)
        const ran = yield* install(home, ["--tool", "claude"])
        chmodSync(join(home, dirname(claude)), 0o755)
        assert.strictEqual(ran.code, exitCodes.invalid_request)
        assert.include(
          ran.stderr,
          `${printableLine(join(home, dirname(claude)))} lets any user put a file in it, a sticky folder too`
        )
        assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "refuses a socket in the file's place without --force, and replaces it with --force",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        // A Unix socket, which listens on no network.
        const server = createServer()
        yield* Effect.acquireRelease(
          Effect.callback<void>((resume) => {
            server.listen(join(home, claude), () => resume(Effect.void))
          }),
          () =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void))
            })
        )
        const refused = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(refused.code, exitCodes.invalid_request, refused.stderr)
        assert.include(refused.stderr, "is not a skill file xrio skill install wrote")
        const forced = yield* install(home, ["--tool", "claude", "--force"])
        assert.strictEqual(forced.code, 0, forced.stderr)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      }).pipe(Effect.scoped)
  )

  it.effect("writes Claude Code's file in the folder CLAUDE_CONFIG_DIR names, and refuses one that is not absolute", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const claudeFolder = yield* folder
      const ran = yield* install(home, ["--tool", "claude"], home, claudeFolder)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `Claude Code: wrote ${join(claudeFolder, "skills", "xrio", "SKILL.md")}\n`)
      assert.deepStrictEqual(entries(home), [])
      const relative = yield* install(home, ["--tool", "claude"], home, "claude-folder")
      assert.strictEqual(relative.code, exitCodes.invalid_request)
      assert.include(
        relative.stderr,
        process.platform === "win32"
          ? "CLAUDE_CONFIG_DIR is not a fully qualified path"
          : "CLAUDE_CONFIG_DIR is not an absolute path"
      )
      // Empty, it is unset; and Codex's folder never moves with it.
      const empty = yield* install(home, [], home, "")
      assert.strictEqual(empty.code, 0, empty.stderr)
      assert.deepStrictEqual(entries(home), bothTools)
    }).pipe(Effect.scoped))

  posixOnly(
    "names a sticky skills folder its group may write in, where its group may add a skill, and no sticky one higher up",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, ".claude", "skills"), { recursive: true, mode: 0o755 })
        chmodSync(join(home, ".claude"), 0o1775)
        chmodSync(join(home, ".claude", "skills"), 0o1775)
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, 0, ran.stderr)
        const skills = join(home, ".claude", "skills")
        assert.strictEqual(
          ran.stderr,
          `xrio: ${
            printableLine(skills)
          } has its group's write bit set: its group can change the skills Claude Code reads there\n`
        )
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses a folder this user may not read in the file's place, with --force too, and keeps it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, claude), { recursive: true, mode: 0o755 })
        chmodSync(join(home, claude), 0o000)
        const ran = yield* install(home, ["--tool", "claude", "--force"])
        chmodSync(join(home, claude), 0o755)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(ran.stderr, `${printableLine(join(home, claude))} is a folder: remove it`)
        assert.isTrue(lstatSync(join(home, claude)).isDirectory())
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "names the skills folder as it was reached, sticky and writable by its group, when the skill's folder is a link",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        const kept = yield* folder
        mkdirSync(join(home, ".claude", "skills"), { recursive: true, mode: 0o755 })
        chmodSync(join(home, ".claude", "skills"), 0o1775)
        mkdirSync(join(kept, "xrio"), { mode: 0o755 })
        symlinkSync(join(kept, "xrio"), join(home, ".claude", "skills", "xrio"))
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(readFileSync(join(kept, "xrio", "SKILL.md"), "utf8"), installed)
        const skills = join(home, ".claude", "skills")
        assert.strictEqual(
          ran.stderr,
          `xrio: ${
            printableLine(skills)
          } has its group's write bit set: its group can change the skills Claude Code reads there\n`
        )
      }).pipe(Effect.scoped)
  )

  posixOnly("names the skill's own folder, sticky and writable by its group", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      chmodSync(join(home, dirname(claude)), 0o1775)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, 0, ran.stderr)
      const own = join(home, dirname(claude))
      assert.strictEqual(
        ran.stderr,
        `xrio: ${
          printableLine(own)
        } has its group's write bit set: its group can change the skills Claude Code reads there\n`
      )
    }).pipe(Effect.scoped))

  it.effect("refuses a home folder or a CLAUDE_CONFIG_DIR whose path holds U+FFFD, and a home folder that does not exist", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const unreadable = yield* install(`${home}/\uFFFD`)
      assert.strictEqual(unreadable.code, exitCodes.invalid_request)
      assert.include(unreadable.stderr, `${homeVariable} holds U+FFFD`)
      const claudeFolder = yield* install(home, ["--tool", "claude"], home, `${home}/\uFFFD`)
      assert.strictEqual(claudeFolder.code, exitCodes.invalid_request)
      assert.include(claudeFolder.stderr, `CLAUDE_CONFIG_DIR holds U+FFFD. ${replacementMeaning}`)
      const missing = yield* install(join(home, "gone"))
      assert.strictEqual(missing.code, exitCodes.invalid_request)
      assert.include(missing.stderr, "a folder on its path does not exist")
      assert.deepStrictEqual(entries(home), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a working directory whose path holds U+FFFD with --project", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* install(home, ["--project"], `${home}/\uFFFD`)
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, `the working directory's path holds U+FFFD. ${replacementMeaning}`)
      assert.deepStrictEqual(entries(home), [])
    }).pipe(Effect.scoped))

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses a folder below the home folder that this user may not look in, by the check of its path, making nothing in it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, ".claude"), { mode: 0o755 })
        chmodSync(join(home, ".claude"), 0o600)
        const ran = yield* install(home, ["--tool", "claude"])
        chmodSync(join(home, ".claude"), 0o755)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(
          ran.stderr,
          `${printableLine(join(home, ".claude"))}: this user may not look in a folder on its path (EACCES)`
        )
        assert.deepStrictEqual(entries(home), ["folder .claude"])
      }).pipe(Effect.scoped)
  )

  it.effect("takes a file that starts with a byte order mark as one it did not write, though the rest is its own", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, claude), `\uFEFF${installed}`)
      const refused = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(refused.code, exitCodes.invalid_request)
      assert.include(refused.stderr, "is not a skill file xrio skill install wrote")
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), `\uFEFF${installed}`)
    }).pipe(Effect.scoped))

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses a skill folder this user may not look in, a check that cannot follow the path, keeping it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        const skillFolder = join(home, dirname(claude))
        mkdirSync(skillFolder, { recursive: true, mode: 0o755 })
        chmodSync(skillFolder, 0o600)
        const ran = yield* install(home, ["--tool", "claude"])
        chmodSync(skillFolder, 0o755)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(ran.stderr, "this user may not look in a folder on its path (EACCES)")
        assert.deepStrictEqual(readdirSync(skillFolder), [])
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "refuses a home folder through .. after a folder this user may not look in, making nothing first",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, "closed"), { mode: 0o755 })
        chmodSync(join(home, "closed"), 0o600)
        const ran = yield* install(`${home}/closed/..`, ["--tool", "claude"])
        chmodSync(join(home, "closed"), 0o755)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(ran.stderr, "this user may not look in a folder on its path (EACCES)")
        assert.deepStrictEqual(entries(home), ["folder closed"])
      }).pipe(Effect.scoped)
  )

  it.effect("stops at the first tool it cannot install for, having said what it did for the ones before", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(codex)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, codex), "the user's own\n")
      const ran = yield* install(home)
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.strictEqual(ran.stdout, `Claude Code: wrote ${join(home, claude)}\n`)
      assert.include(ran.stderr, "the skill for Codex was not installed")
      assert.strictEqual(readFileSync(join(home, codex), "utf8"), "the user's own\n")
    }).pipe(Effect.scoped))

  posixOnly(
    "refuses a link in the file's place, and with --force replaces the link, never what it leads to",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        const elsewhere = join(home, "elsewhere.md")
        writeFileSync(elsewhere, earlierSkill("Reached through a link.\n"))
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        symlinkSync(elsewhere, join(home, claude))
        const refused = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(refused.code, exitCodes.invalid_request)
        assert.isTrue(lstatSync(join(home, claude)).isSymbolicLink())
        const forced = yield* install(home, ["--tool", "claude", "--force"])
        assert.strictEqual(forced.code, 0, forced.stderr)
        assert.isTrue(lstatSync(join(home, claude)).isFile())
        assert.strictEqual(readFileSync(elsewhere, "utf8"), earlierSkill("Reached through a link.\n"))
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(process.platform === "win32")(
    "refuses a named pipe in the file's place without waiting on it, and replaces it with --force",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
        assert.strictEqual(spawnSync("mkfifo", [join(home, claude)]).status, 0)
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, exitCodes.invalid_request)
        assert.include(ran.stderr, "is not a skill file xrio skill install wrote")
        const forced = yield* install(home, ["--tool", "claude", "--force"])
        assert.strictEqual(forced.code, 0, forced.stderr)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      }).pipe(Effect.scoped)
  )

  it.effect("writes for the project in the working directory with --project, for the tool named alone", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const project = yield* folder
      const ran = yield* install(home, ["--project", "--tool", "codex"], project)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.deepStrictEqual(entries(home), [])
      assert.deepStrictEqual(
        entries(project),
        [
          "folder .agents",
          "folder .agents/skills",
          "folder .agents/skills/xrio",
          `file ${codex}`
        ].toSorted()
      )
    }).pipe(Effect.scoped))

  posixOnly(
    "follows a skills folder that is a link to a folder of the user's own, and writes where it leads",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        const kept = yield* folder
        mkdirSync(join(home, ".claude"), { mode: 0o755 })
        symlinkSync(kept, join(home, ".claude", "skills"))
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(ran.stdout, `Claude Code: wrote ${join(kept, "xrio", "SKILL.md")}\n`)
        assert.strictEqual(readFileSync(join(kept, "xrio", "SKILL.md"), "utf8"), installed)
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "refuses a folder on the way that any user may write in without the sticky bit, and makes nothing in it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o707)
        const ran = yield* install(home)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(ran.stderr, `${printableLine(home)} has the write bit set for any user`)
        assert.include(ran.stderr, "install the skill in a folder only you can change")
        assert.deepStrictEqual(entries(home), [])
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "says a folder its group may write in though the line on standard output cannot be written, the file in place",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o770)
        const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
          place: { home, workingDirectory: home, platform: process.platform },
          env: { CLAUDE_CONFIG_DIR: undefined },
          failingStdout: true
        })
        assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
        assert.include(
          ran.stderr,
          `xrio: ${
            printableLine(home)
          } has its group's write bit set: its group can change the skills Claude Code reads there\n`
        )
        assert.include(ran.stderr, "xrio: cannot write to stdout")
      }).pipe(Effect.scoped)
  )

  posixOnly(
    "writes in a folder its group may write in, as a umask of 002 leaves one, and says its group can change it",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o770)
        mkdirSync(join(home, ".claude"), { mode: 0o755 })
        chmodSync(join(home, ".claude"), 0o775)
        const ran = yield* install(home, ["--tool", "claude"])
        assert.strictEqual(ran.code, 0, ran.stderr)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
        assert.strictEqual(
          ran.stderr,
          `xrio: ${
            printableLine(home)
          } has its group's write bit set: its group can change the skills Claude Code reads there\n`
            + `xrio: ${
              printableLine(join(home, ".claude"))
            } has its group's write bit set: its group can change the skills Claude Code reads there\n`
        )
        // The folders it makes itself are never writable by their group.
        assert.strictEqual(statSync(join(home, ".claude", "skills")).mode & 0o022, 0)
      }).pipe(Effect.scoped)
  )

  it.effect("refuses a home folder that is not an absolute path, saying to set it or give --project", () =>
    Effect.gen(function*() {
      const ran = yield* install("relative/home")
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, new RelativeHome({ variable: homeVariable, insteadOf: Option.none() }).reason)
      assert.include(ran.stderr, "give --project")
    }))

  it.skipIf(process.platform === "win32")(
    "writes its file with no network, and nothing outside its home folder",
    () => {
      // Under Node's permission model, without `--allow-net`, every socket and name lookup is refused, and so is
      // every write outside the folder `--allow-fs-write` names. `Denials.ts` reports each refusal, even one the
      // command caught and let go, so the run shows that it tried neither. Reading is allowed everywhere, since the
      // lookup of the home folder reads each folder above it. Node's compile cache, which every command writes in the
      // folder for caches in the home, is off, so that the home holds what the command itself writes; its own test
      // is CompileCache.test.ts.
      const home = realpathSync(mkdtempSync(join(tmpdir(), "xrio-skill-")))
      chmodSync(home, 0o700)
      const underPermission = (args: ReadonlyArray<string>) =>
        spawnSync(
          process.execPath,
          ["--permission", "--allow-fs-read=*", `--allow-fs-write=${home}`, "--import", denials, ...args],
          {
            cwd: home,
            env: { PATH: process.env["PATH"] ?? "", HOME: home, NODE_DISABLE_COMPILE_CACHE: "1" },
            encoding: "utf8"
          }
        )
      try {
        const ran = underPermission([main, "skill", "install"])
        assert.strictEqual(ran.status, 0, ran.stderr)
        assert.notInclude(ran.stderr, deniedMark)
        assert.deepStrictEqual(entries(home), bothTools)
        // The model refuses a socket and reports it, and a write outside the folder: checked here, so that the test
        // fails rather than passes should a later Node stop doing either.
        // The write goes to a folder of the test's own outside the one allowed, which it removes, whatever is left in it.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), "xrio-skill-outside-")))
        try {
          const probe = underPermission([
            "-e",
            `require('net').connect(9, '127.0.0.1').on('error', () => {}); try { require('fs').writeFileSync(${
              JSON.stringify(join(outside, "probe"))
            }, '') } catch {}`
          ])
          assert.include(probe.stderr, `${deniedMark}net`)
          assert.include(probe.stderr, `${deniedMark}fs`)
        } finally {
          rmSync(outside, { recursive: true, force: true })
        }
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    }
  )
})

/**
 * The worker's reads, as `WindowsEntryCalls.Calls` gives them, but for the
 * read of the skill file's place with its contents, which fails with
 * `reason`: a stand-in for a refusal the runner cannot make, since its
 * elevated process opens a file whose data this user is denied.
 */
const contentsFailWith = (calls: WindowsEntryCalls.Calls, reason: string): WindowsEntryCalls.Calls => ({
  makePrivateFolder: calls.makePrivateFolder,
  read: (path, limit) =>
    limit !== undefined && path.endsWith("\\SKILL.md")
      ? Effect.fail(new AccessList.AccessListUnavailable({ path, reason }))
      : calls.read(path, limit)
})

/**
 * Makes the folder `at` with a list of its own, in the call that makes it,
 * that gives this user and the system every right on the folder alone and
 * passes nothing on: exactly that list, as no `icacls` grant is sure to make.
 */
const madePassingNothing = Effect.fn("SkillCommand.test.madePassingNothing")(function*(at: string) {
  const user = yield* AccessList.user
  yield* WindowsSecurity.makeFolder(at, `D:PAI(A;;FA;;;${user})(A;;FA;;;SY)`)
})

/**
 * Whether this process's token has SeBackupPrivilege enabled, as Windows'
 * own `whoami /priv` reads the token it passes on, with the line it gives for
 * it: a token that has it enabled reads a file past its access list through
 * Node's open, which asks for backup semantics.
 */
const backupPrivilege = (() => {
  if (process.platform !== "win32") return { enabled: false, line: "" }
  const shown = spawnSync(
    join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe"),
    ["/priv", "/fo", "csv", "/nh"],
    { windowsHide: true, encoding: "utf8" }
  )
  const line = shown.stdout.split(/\r?\n/u).find((each) => each.startsWith(`"SeBackupPrivilege",`)) ?? ""
  return { enabled: line.endsWith(`,"Enabled"`), line }
})()

/** Runs Windows' own `subst`, which gives a folder a drive letter, with `args`. */
const subst = (...args: Array<string>) =>
  spawnSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "subst.exe"), args, { windowsHide: true })

/** A drive letter `subst` gives `backing`, a free one, as `X:`, taken away again when the scope closes. */
const substituted = (backing: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const letter = ["X", "W", "V", "U", "T", "S", "R", "Q"].find((each) => !existsSync(`${each}:\\`))
      assert.isDefined(letter)
      const drive = `${letter ?? "X"}:`
      assert.strictEqual(subst(drive, backing).status, 0)
      return drive
    }),
    (drive) => Effect.sync(() => subst(drive, "/D"))
  )

describe.runIf(process.platform === "win32")("xrio skill install on Windows, by the folders' access lists", () => {
  /** Everyone, by its security identifier, as `icacls` takes it. */
  const everyone = "*S-1-1-0"
  /** LOCAL SERVICE, an account that is neither this user, the system nor the administrators. */
  const localService = "S-1-5-19"

  it.effect("refuses a folder on the way that lets Everyone delete what it holds, making nothing below it", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, ".claude"))
      icacls(join(home, ".claude"), "/grant", `${everyone}:(DC)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, ".claude"))
        }: its access list lets S-1-1-0 (Everyone) write in it or its attributes, rename or `
          + "delete it or what it holds"
      )
      assert.deepStrictEqual(entries(home), ["folder .claude"])
    }).pipe(Effect.scoped))

  it.effect("names a refused folder below a home whose name holds a #, whole, with the access list's reason", () =>
    Effect.gen(function*() {
      // The base's name holds a `#`, which a line cleaned as one text would be cut at, its reason with it.
      const home = join(yield* folder, "home#maps")
      mkdirSync(join(home, ".claude"), { recursive: true })
      icacls(join(home, ".claude"), "/grant", `${everyone}:(DC)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, ".claude"))
        }: its access list lets S-1-1-0 (Everyone) write in it or its attributes, rename or delete it or what it holds`
      )
      assert.deepStrictEqual(entries(home), ["folder .claude"])
    }).pipe(Effect.scoped))

  it.effect("refuses a folder on the way that lets Everyone write its attributes, as a link is made in place", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, ".claude"))
      icacls(join(home, ".claude"), "/grant", `${everyone}:(WA)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, `${printableLine(join(home, ".claude"))}: its access list lets S-1-1-0 (Everyone)`)
      assert.deepStrictEqual(entries(home), ["folder .claude"])
    }).pipe(Effect.scoped))

  it.effect("refuses a skill folder that lets Everyone add a file to it, writing nothing in it", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      icacls(join(home, dirname(claude)), "/grant", `${everyone}:(WD)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, dirname(claude)))
        }: its access list lets S-1-1-0 (Everyone) add a file or a folder to it`
      )
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a skills folder that lets Everyone add a folder, a skill of its own, where a folder above may", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // Adding a folder to the folder above the tool's skills folder: another skill could not be put there.
      mkdirSync(join(home, ".claude"))
      icacls(join(home, ".claude"), "/grant", `${everyone}:(AD)`)
      const above = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(above.code, 0, above.stderr)
      rmSync(join(home, ".claude", "skills"), { recursive: true })
      mkdirSync(join(home, ".claude", "skills"))
      icacls(join(home, ".claude", "skills"), "/grant", `${everyone}:(AD)`)
      const skills = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(skills.code, exitCodes.invalid_request)
      assert.include(
        skills.stderr,
        `${
          printableLine(join(home, ".claude", "skills"))
        }: its access list lets S-1-1-0 (Everyone) add a file or a folder to it`
      )
      assert.deepStrictEqual(readdirSync(join(home, ".claude", "skills")), [])
    }).pipe(Effect.scoped))

  it.effect("makes no folder that would take Everyone's right to change it from the folder above", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // Passed on alone, as a drive's root passes Modify on to Authenticated Users: the home folder itself is taken.
      icacls(home, "/grant", `${everyone}:(OI)(CI)(IO)(M)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${printableLine(join(home, ".claude"))}: as made, its access list lets S-1-1-0 (Everyone)`
      )
      assert.deepStrictEqual(entries(home), [])
    }).pipe(Effect.scoped))

  it.effect("writes no skill file that would take Everyone's right to change it from its folder", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      // Passed on to files alone: it holds for no folder on the way, and the skill file would take it.
      icacls(join(home, dirname(claude)), "/grant", `${everyone}:(OI)(IO)(M)`)
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, dirname(claude)))
        }: what it passes on to a file made in it: its access list lets S-1-1-0 `
          + "(Everyone) write to it"
      )
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
    }).pipe(Effect.scoped))

  it.effect("takes a file Everyone may change as one it did not write, though it holds the file it would write", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      writeFileSync(join(home, claude), installed)
      icacls(join(home, claude), "/grant", `${everyone}:(W)`)
      const kept = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(kept.code, exitCodes.invalid_request)
      assert.include(
        kept.stderr,
        `${printableLine(join(home, claude))}: its access list lets S-1-1-0 (Everyone) write to it`
      )
      assert.include(kept.stderr, "give --force to replace it")
      const forced = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(forced.code, 0, forced.stderr)
      // The file that took its place takes its folder's list, which grants Everyone nothing: the next run takes it.
      const again = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(again.stdout, `Claude Code: ${join(home, claude)} is up to date\n`)
    }).pipe(Effect.scoped))

  it.effect("keeps a file whose contents could not be read, with --force too, saying what to do", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      writeFileSync(join(home, claude), "kept\n")
      // The read's refusal of the open, as for a file whose data this user may not read or one in use, and a failure
      // once open: neither tells a refusal of the data from a sharing violation, so neither is replaced unread.
      for (
        const reason of [
          "it is there, but it could not be opened to read its owner, access list and contents, plainly or with backup "
          + "semantics",
          "reading its contents failed"
        ]
      ) {
        const calls = contentsFailWith(yield* WindowsEntryCalls.Calls, reason)
        for (const args of [["--tool", "claude"], ["--tool", "claude", "--force"]]) {
          const ran = yield* install(home, args).pipe(Effect.provideService(WindowsEntryCalls.Calls, calls))
          assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
          assert.include(
            ran.stderr,
            `${
              printableLine(join(home, claude))
            }: its owner, access list and contents could not be read: ${reason}: move it away, `
              + "or make it readable to this user, and run xrio skill install again"
          )
          assert.strictEqual(readFileSync(join(home, claude), "utf8"), "kept\n")
          assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), ["SKILL.md"])
        }
      }
    }).pipe(Effect.scoped))

  it.effect("writes no skill file this user could not read back, leaving nothing in its folder", (context) => {
    // Node's open asks for backup semantics, as libuv makes it, so such a token reads the file past its list.
    context.skip(
      backupPrivilege.enabled,
      `this process's token has SeBackupPrivilege enabled, as whoami /priv reads it: ${backupPrivilege.line}`
    )
    return Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, ".claude", "skills"), { recursive: true })
      const user = yield* AccessList.user
      // Every right on the folder itself, and a write alone passed on to a file made in it: every list's check passes.
      yield* WindowsSecurity.makeFolder(
        join(home, dirname(claude)),
        `D:PAI(A;;FA;;;${user})(A;OIIO;GW;;;${user})(A;;FA;;;SY)`
      )
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
      assert.include(
        ran.stderr,
        `${printableLine(join(home, claude))}: the file written for it could not be read back by this user`
      )
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
    }).pipe(Effect.scoped)
  })

  it.effect("replaces with --force a file link of this user's, never what it leads to, and refuses it without", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const elsewhere = yield* folder
      writeFileSync(join(elsewhere, "target.md"), "target\n")
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      symlinkSync(join(elsewhere, "target.md"), join(home, claude), "file")
      const kept = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(kept.code, exitCodes.invalid_request)
      assert.include(kept.stderr, `${printableLine(join(home, claude))} is not a skill file xrio skill install wrote`)
      const forced = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(forced.code, 0, forced.stderr)
      assert.isTrue(lstatSync(join(home, claude)).isFile())
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      assert.strictEqual(readFileSync(join(elsewhere, "target.md"), "utf8"), "target\n")
    }).pipe(Effect.scoped))

  it.effect("makes no folder and writes no file that would take a list from nothing passed on, or a deny", () =>
    Effect.gen(function*() {
      const home = yield* folder
      yield* madePassingNothing(join(home, ".claude"))
      const folderMade = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(folderMade.code, exitCodes.invalid_request)
      assert.include(
        folderMade.stderr,
        `${printableLine(join(home, ".claude", "skills"))}: as made, it passes on nothing to a folder made in it`
      )
      assert.deepStrictEqual(entries(home), ["folder .claude"])
      rmSync(join(home, ".claude"), { recursive: true })
      mkdirSync(join(home, ".claude", "skills"), { recursive: true })
      yield* madePassingNothing(join(home, dirname(claude)))
      const fileWritten = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(fileWritten.code, exitCodes.invalid_request)
      assert.include(fileWritten.stderr, "it passes on nothing to a file made in it")
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
      rmSync(join(home, ".claude"), { recursive: true })
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      // Reading a file's data denied to Everyone, passed on to files alone: the tool could not read the skill.
      icacls(join(home, dirname(claude)), "/deny", `${everyone}:(OI)(IO)(RD)`)
      const denied = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(denied.code, exitCodes.invalid_request)
      assert.include(denied.stderr, "it passes on to a file made in it an entry that denies")
      assert.deepStrictEqual(readdirSync(join(home, dirname(claude))), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a path with a part that ends in a space, reading neither folder of the two names", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const claudeFolder = yield* folder
      // Two folders, `State ` and `State`, the first made by its extended path, which keeps its space.
      const spaced = `\\\\?\\${join(claudeFolder, "State ")}`
      mkdirSync(spaced)
      mkdirSync(join(claudeFolder, "State"))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(spaced, { recursive: true })))
      const ran = yield* install(home, ["--tool", "claude"], home, `${join(claudeFolder, "State ")}\\home`)
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, `its part "State " ends in a period or a space`)
      assert.deepStrictEqual(readdirSync(spaced), [])
      assert.deepStrictEqual(readdirSync(join(claudeFolder, "State")), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a substituted drive, by its folder or through a junction above it, writing nothing", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const parent = yield* folder
      mkdirSync(join(parent, "target", "claude"), { recursive: true })
      // A junction above the drive's folder, which a walk from the drive's own root does not see.
      symlinkSync(join(parent, "target"), join(parent, "junction"), "junction")
      for (const backing of [join(parent, "target", "claude"), join(parent, "junction", "claude")]) {
        const drive = yield* substituted(backing)
        const ran = yield* install(home, ["--tool", "claude"], home, `${drive}\\`)
        assert.strictEqual(ran.code, exitCodes.invalid_request, ran.stderr)
        assert.include(
          ran.stderr,
          `${drive}\\: its drive stands for ${printableLine(realpathSync.native(join(parent, "target")))}`
        )
        assert.include(ran.stderr, "name the folder by its own path")
        assert.deepStrictEqual(entries(join(parent, "target", "claude")), [])
        yield* Effect.sync(() => subst(drive, "/D"))
      }
    }).pipe(Effect.scoped))

  it.effect("installs by a short name, as RUNNER~1, on the drive it names", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const long = join(home, "a long folder name")
      mkdirSync(long)
      // Windows' own short name of the folder, as `cmd` gives it: its line given as written, since Node would escape
      // the quotes around the path in a way `cmd` does not read.
      const shown = spawnSync(
        join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "cmd.exe"),
        ["/d", "/c", `for %I in ("${long}") do @echo %~sI`],
        { windowsHide: true, windowsVerbatimArguments: true, encoding: "utf8" }
      )
      const short = shown.stdout.trim()
      assert.include(win32.basename(short), "~", shown.stderr)
      const ran = yield* install(home, ["--tool", "claude"], home, short)
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(readFileSync(join(long, "skills", "xrio", "SKILL.md"), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect("refuses a junction on the way, writing nothing where it leads", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const elsewhere = yield* folder
      symlinkSync(elsewhere, join(home, ".claude"), "junction")
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, ".claude"))
        } is a link or a junction, which xrio skill install does not follow on Windows`
      )
      assert.deepStrictEqual(entries(elsewhere), [])
    }).pipe(Effect.scoped))

  it.effect("names a junction it refuses below a folder whose name holds a #, whole, with its reason", () =>
    Effect.gen(function*() {
      // The folder the tool's skills go in, `.claude`, is one xrio chose below the user's: a path it holds.
      const home = join(yield* folder, "home#maps")
      mkdirSync(home)
      const elsewhere = yield* folder
      symlinkSync(elsewhere, join(home, ".claude"), "junction")
      const ran = yield* install(home, ["--tool", "claude"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(
        ran.stderr,
        `${
          printableLine(join(home, ".claude"))
        } is a link or a junction, which xrio skill install does not follow on Windows: install the skill by a path `
          + "without links or junctions"
      )
      assert.deepStrictEqual(entries(elsewhere), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a junction in the file's place as a folder, with --force too, keeping where it leads", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const elsewhere = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      symlinkSync(elsewhere, join(home, claude), "junction")
      const ran = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(ran.code, exitCodes.invalid_request)
      assert.include(ran.stderr, `${printableLine(join(home, claude))} is a folder`)
      assert.isTrue(lstatSync(join(home, claude)).isSymbolicLink())
      assert.deepStrictEqual(entries(elsewhere), [])
    }).pipe(Effect.scoped))

  it.effect("refuses a folder on the way, a file and a file link in the file's place, that another account owns", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(codex)), { recursive: true })
      icacls(join(home, ".agents"), "/setowner", `*${localService}`)
      const folderOwned = yield* install(home, ["--tool", "codex"])
      assert.strictEqual(folderOwned.code, exitCodes.invalid_request)
      assert.include(
        folderOwned.stderr,
        `${printableLine(join(home, ".agents"))}: it is owned by ${localService}, another account`
      )
      mkdirSync(join(home, dirname(claude)), { recursive: true })
      writeFileSync(join(home, claude), "another's\n")
      icacls(join(home, claude), "/setowner", `*${localService}`)
      const fileOwned = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(fileOwned.code, exitCodes.invalid_request)
      assert.include(fileOwned.stderr, `${printableLine(join(home, claude))} is another user's`)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), "another's\n")
      // A file link of another account's, which the rename would replace: refused as the link's, not followed.
      const elsewhere = yield* folder
      writeFileSync(join(elsewhere, "target.md"), "target\n")
      rmSync(join(home, claude))
      symlinkSync(join(elsewhere, "target.md"), join(home, claude), "file")
      icacls(join(home, claude), "/setowner", `*${localService}`, "/L")
      const linkOwned = yield* install(home, ["--tool", "claude", "--force"])
      assert.strictEqual(linkOwned.code, exitCodes.invalid_request)
      assert.include(linkOwned.stderr, `${printableLine(join(home, claude))} is another user's`)
      assert.isTrue(lstatSync(join(home, claude)).isSymbolicLink())
      assert.strictEqual(readFileSync(join(elsewhere, "target.md"), "utf8"), "target\n")
    }).pipe(Effect.scoped))

  it.effect("refuses a CLAUDE_CONFIG_DIR from the current drive's root or its folder, making nothing", () =>
    Effect.gen(function*() {
      const home = yield* folder
      for (const relative of ["\\claude-folder", "C:claude-folder"]) {
        const ran = yield* install(home, ["--tool", "claude"], home, relative)
        assert.strictEqual(ran.code, exitCodes.invalid_request, relative)
        assert.include(ran.stderr, "CLAUDE_CONFIG_DIR is not a fully qualified path", relative)
      }
      assert.deepStrictEqual(entries(home), [])
    }).pipe(Effect.scoped))

  it.effect("writes in a CLAUDE_CONFIG_DIR named in the extended form and through a share, walking to its root", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const claudeFolder = yield* folder
      // The same folder through the drive's administrative share, as a share's path and in the extended form.
      const share = `\\\\localhost\\${claudeFolder.slice(0, 1)}$${claudeFolder.slice(2)}`
      const shares = [share, `\\\\?\\UNC\\${share.slice(2)}`, `\\\\.\\UNC\\${share.slice(2)}`]
      for (const named of [`\\\\?\\${claudeFolder}`, ...shares]) {
        rmSync(join(claudeFolder, "skills"), { recursive: true, force: true })
        const ran = yield* install(home, ["--tool", "claude"], home, named)
        assert.strictEqual(ran.code, 0, `${named}: ${ran.stderr}`)
        assert.strictEqual(readFileSync(join(claudeFolder, "skills", "xrio", "SKILL.md"), "utf8"), installed, named)
      }
    }).pipe(Effect.scoped))

  it.effect("ends with 130 at once when stopped as it reads the file at the skill file's place", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // A stand-in for the worker's read of the skill file's place that never answers, as a share that stops answering
      // would leave the real one.
      const atPlace = Promise.withResolvers<void>()
      const calls = yield* WindowsEntryCalls.Calls
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atPlace.promise
      }).pipe(
        Effect.provideService(WindowsEntryCalls.Calls, {
          makePrivateFolder: calls.makePrivateFolder,
          read: (path, limit) =>
            limit === undefined || !path.endsWith("\\SKILL.md")
              ? calls.read(path, limit)
              : Effect.andThen(Effect.sync(() => atPlace.resolve()), Effect.never)
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), [])
    }).pipe(Effect.scoped))
})

/** A server's or a share's name, or a part of a path: no separator, which Windows' reading of a name excludes. */
const Name = Schema.String.check(Schema.isPattern(/^[^\\/]+$/u))

describe("the root of a path on Windows", () => {
  it.prop(
    "is a share's server and name in either device form, whatever its separators at the end and the parts below",
    [Name, Name, Schema.Boolean, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })), Schema.Array(Name)],
    ([server, shareName, dot, ending, below]) => {
      const share = `\\\\${dot ? "." : "?"}\\UNC\\${server}\\${shareName}`
      const path = `${share}${"\\".repeat(ending)}${below.map((part) => `\\${part}`).join("")}`
      const root = rootOf(path)
      assert.strictEqual(root.replace(/\\$/u, ""), share)
      assert.isTrue(root === share || root === `${share}\\`, root)
    }
  )

  it.prop(
    "is a drive path's root as Node's win32.parse gives it",
    [Schema.String.check(Schema.isPattern(/^[A-Za-z]$/u)), Schema.Array(Name)],
    ([letter, below]) => {
      const path = `${letter}:\\${below.join("\\")}`
      assert.strictEqual(rootOf(path), win32.parse(path).root)
    }
  )
})

describe("the skill file's stamp", () => {
  it("is on the repository's file once it is stamped, and nowhere before", () => {
    assert.isTrue(writtenUnchanged(installed))
    assert.isFalse(writtenUnchanged(skill))
  })

  it.prop("marks a file as written and unchanged whatever its text", [Schema.String], ([text]) => {
    assert.isTrue(writtenUnchanged(earlierSkill(text)))
  })

  it.prop(
    "marks no file once a character is added to any of its lines but the stamp's",
    [Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))],
    ([text, at]) => {
      const lines = earlierSkill(text).split("\n")
      const stamp = lines.findIndex((line) => line.includes("written-sha256"))
      const target = at % lines.length === stamp ? (stamp + 1) % lines.length : at % lines.length
      lines[target] = `${lines[target] ?? ""}x`
      assert.isFalse(writtenUnchanged(lines.join("\n")))
    }
  )

  it("is not read from the body, nor from frontmatter that is not on the file's first line or is no YAML", () => {
    const digest = /written-sha256: ([0-9a-f]+)/u.exec(installed)?.[1] ?? ""
    assert.isFalse(
      writtenUnchanged(`---\nname: xrio\n---\nmetadata:\n  written-by: ${writtenBy}\n  written-sha256: ${digest}\n`)
    )
    assert.isFalse(writtenUnchanged(`\n${installed}`))
    assert.isFalse(writtenUnchanged(installed.replace("metadata:\n", "metadata: [\n")))
    assert.isFalse(writtenUnchanged(installed.replace(`written-by: ${writtenBy}`, `written-by: ${writtenBy} too`)))
  })
})

/** A system call's failure with `code`, as Node gives one. */
const failure = (code: string) => Object.assign(new Error(code), { code })

describe("xrio skill install, where the system refuses a call that puts the file in place", () => {
  it.effect("removes the new file and refuses it when it cannot be read back, or reads back otherwise", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const skillFolder = join(home, dirname(claude))
      const refused = yield* install(home, ["--tool", "claude"]).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile: () => Promise.reject(failure("EACCES")),
          link,
          rename,
          unlink
        })
      )
      assert.strictEqual(refused.code, exitCodes.invalid_request, refused.stderr)
      assert.include(
        refused.stderr,
        `${printableLine(join(home, claude))}: the file written for it could not be read back by this user (EACCES)`
      )
      assert.deepStrictEqual(readdirSync(skillFolder), [])
      const otherwise = yield* install(home, ["--tool", "claude"]).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile: () => Promise.resolve(new TextEncoder().encode("other\n")),
          link,
          rename,
          unlink
        })
      )
      assert.strictEqual(otherwise.code, exitCodes.internal, otherwise.stderr)
      assert.include(
        otherwise.stderr,
        `${printableLine(join(home, claude))}: the file written for it reads back otherwise`
      )
      assert.deepStrictEqual(readdirSync(skillFolder), [])
      assert.strictEqual(refused.stdout + otherwise.stdout, "")
    }).pipe(Effect.scoped))

  posixOnly(
    "says what it did and the file it left, with its group's warning, when the new file's first name cannot go",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o770)
        const ran = yield* install(home, ["--tool", "claude"]).pipe(
          Effect.provideService(SkillPlacing, {
            open,
            readFile,
            link,
            rename,
            unlink: () => Promise.reject(failure("EIO"))
          })
        )
        assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
        assert.strictEqual(ran.stdout, `Claude Code: wrote ${join(home, claude)}\n`)
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
        assert.notInclude(ran.stderr, "was not installed")
        assert.include(
          ran.stderr,
          `xrio: ${
            printableLine(home)
          } has its group's write bit set: its group can change the skills Claude Code reads there\n`
        )
        // The file left, beside the skill file: the line names it by its whole path.
        const skillFolder = join(home, ".claude", "skills", "xrio")
        const left = entries(skillFolder).filter((entry) => entry !== "file SKILL.md")
        assert.lengthOf(left, 1)
        const name = /^file (\.SKILL\.md\.[0-9a-f]{12})$/u.exec(left[0] ?? "")?.[1] ?? ""
        assert.notStrictEqual(name, "")
        assert.isTrue(
          ran.stderr.endsWith(
            `xrio: ${printableLine(join(skillFolder, name))}, the file ${
              printableLine(join(skillFolder, "SKILL.md"))
            } was first written to, could not be removed (EIO): remove it\n`
          ),
          ran.stderr
        )
      }).pipe(Effect.scoped)
  )

  it.effect("names the file it left though the line on standard output cannot be written", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        failingStdout: true
      }).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link,
          rename,
          unlink: () => Promise.reject(failure("EIO"))
        })
      )
      assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
      assert.match(ran.stderr, /could not be removed \(EIO\): remove it\n/u)
      assert.include(ran.stderr, "xrio: cannot write to stdout")
    }).pipe(Effect.scoped))

  it.effect("says a file system that cannot link a file, as FAT cannot, and leaves no file", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* install(home, ["--tool", "claude"]).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link: () => Promise.reject(failure("EPERM")),
          rename,
          unlink
        })
      )
      assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
      assert.include(ran.stderr, "could not be linked into place (EPERM): its file system may not support hard links")
      assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), [])
    }).pipe(Effect.scoped))

  it.effect("counts a first name already gone once the file is linked as removed, and says nothing of it", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* install(home, ["--tool", "claude"]).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link,
          rename,
          unlink: (path) => unlink(path).then(() => Promise.reject(failure("ENOENT")))
        })
      )
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.strictEqual(ran.stdout, `Claude Code: wrote ${join(home, claude)}\n`)
      assert.notInclude(ran.stderr, "could not be removed")
      assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), ["file SKILL.md"])
    }).pipe(Effect.scoped))

  posixOnly(
    "tries the line naming the file left though a group's warning before it cannot be written",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        chmodSync(home, 0o770)
        const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
          place: { home, workingDirectory: home, platform: process.platform },
          env: { CLAUDE_CONFIG_DIR: undefined },
          failingStderrWith: "has its group's write bit set"
        }).pipe(
          Effect.provideService(SkillPlacing, {
            open,
            readFile,
            link,
            rename,
            unlink: () => Promise.reject(failure("EIO"))
          })
        )
        assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
        // The warning could not be written; the line naming the file left is written all the same, and the run then
        // ends as a line that could not be written ends it, its line on standard output not written.
        assert.strictEqual(ran.stdout, "")
        assert.match(
          ran.stderr,
          /\nxrio: .*[\\/]\.SKILL\.md\.[0-9a-f]{12}, the file .* could not be removed \(EIO\): remove it\n$/u
        )
        assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
      }).pipe(Effect.scoped)
  )

  // A SIGINT or SIGTERM ends a run with 130 at its next step, and what it would have said may go unsaid; it never
  // leaves the skill file in part, nor replaces a file xrio did not write without --force.
  it.effect("ends with 130 and leaves no skill file, when stopped as it links", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // The link waits until the run is stopped there, as SIGINT would stop it, and the new file's removal is refused.
      const atLink = Promise.withResolvers<void>()
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atLink.promise
      }).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link: () => {
            atLink.resolve()
            return new Promise<void>(() => {})
          },
          rename,
          unlink: () => Promise.reject(failure("EIO"))
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      // No skill file, and the new file of the run's own, which no tool reads, left beside its place.
      const left = entries(join(home, ".claude", "skills", "xrio"))
      assert.lengthOf(left, 1)
      assert.match(left[0] ?? "", /^file \.SKILL\.md\.[0-9a-f]{12}$/u)
    }).pipe(Effect.scoped))

  it.effect("ends with 130 at once when stopped as it links, its cleanup not waited on", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // The link and the removal of the new file each wait for ever: the run must end without either.
      const atLink = Promise.withResolvers<void>()
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atLink.promise
      }).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link: () => {
            atLink.resolve()
            return new Promise<void>(() => {})
          },
          rename,
          unlink: () => new Promise<void>(() => {})
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.isFalse(existsSync(join(home, claude)))
    }).pipe(Effect.scoped))

  it.effect("ends with 130 at once when stopped as it opens the new file, the open not waited on", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // The look at the skill file's place finds nothing there; the open of the new file beside it waits for ever.
      const atOpen = Promise.withResolvers<void>()
      const opened: Array<string> = []
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atOpen.promise
      }).pipe(
        Effect.provideService(SkillPlacing, {
          readFile,
          open: (path, flags, mode) => {
            opened.push(path)
            if (path.endsWith(`${sep}SKILL.md`)) return open(path, flags, mode)
            atOpen.resolve()
            return new Promise(() => {})
          },
          link,
          rename,
          unlink
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), [])
      // The stop came at the open of the new file, after the look at the skill file's place, which on Windows reads
      // it through its worker instead.
      assert.lengthOf(opened, process.platform === "win32" ? 1 : 2)
      assert.match(opened.at(-1) ?? "", /[\\/]\.SKILL\.md\.[0-9a-f]{12}$/u)
    }).pipe(Effect.scoped))

  it.effect("ends with 130 at once when stopped as it removes the new file after a failed link", () =>
    Effect.gen(function*() {
      const home = yield* folder
      // The link is refused, and the removal of the new file that follows waits for ever: the stop comes there.
      const atRemoval = Promise.withResolvers<void>()
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atRemoval.promise
      }).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link: () => Promise.reject(failure("EPERM")),
          rename,
          unlink: () => {
            atRemoval.resolve()
            return new Promise<void>(() => {})
          }
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.isFalse(existsSync(join(home, claude)))
    }).pipe(Effect.scoped))

  posixOnly(
    "ends with 130 at once when stopped as it opens the file at the skill file's place",
    () =>
      Effect.gen(function*() {
        const home = yield* folder
        // The look at what is at the skill file's place waits for ever, as on a mount that stops answering.
        const atPlace = Promise.withResolvers<void>()
        const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
          place: { home, workingDirectory: home, platform: process.platform },
          env: { CLAUDE_CONFIG_DIR: undefined },
          interruptedAt: atPlace.promise
        }).pipe(
          Effect.provideService(SkillPlacing, {
            readFile,
            open: (path, flags, mode) => {
              if (!path.endsWith("/SKILL.md")) return open(path, flags, mode)
              atPlace.resolve()
              return new Promise(() => {})
            },
            link,
            rename,
            unlink
          })
        )
        assert.strictEqual(ran.code, 130, ran.stderr)
        assert.strictEqual(ran.stdout, "")
        assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), [])
      }).pipe(Effect.scoped)
  )

  posixOnly("ends with 130, the skill file whole, when stopped as it warns of its group", () =>
    Effect.gen(function*() {
      const home = yield* folder
      chmodSync(home, 0o770)
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAtStderr: "has its group's write bit set"
      })
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), installed)
    }).pipe(Effect.scoped))

  it.effect("keeps whole the file it was to replace, when stopped as it renames", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, claude), "a person's own skill\n")
      const atRename = Promise.withResolvers<void>()
      const ran = yield* xrio(["skill", "install", "--tool", "claude", "--force"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAt: atRename.promise
      }).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link,
          rename: () => {
            atRename.resolve()
            return new Promise<void>(() => {})
          },
          unlink
        })
      )
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), "a person's own skill\n")
    }).pipe(Effect.scoped))

  it.effect("ends with 130 when stopped as it says it refuses a file it did not write, which it keeps", () =>
    Effect.gen(function*() {
      const home = yield* folder
      mkdirSync(join(home, dirname(claude)), { recursive: true, mode: 0o755 })
      writeFileSync(join(home, claude), "a person's own skill\n")
      const ran = yield* xrio(["skill", "install", "--tool", "claude"], {
        place: { home, workingDirectory: home, platform: process.platform },
        env: { CLAUDE_CONFIG_DIR: undefined },
        interruptedAtStderr: "is not a skill file xrio skill install wrote"
      })
      assert.strictEqual(ran.code, 130, ran.stderr)
      assert.strictEqual(readFileSync(join(home, claude), "utf8"), "a person's own skill\n")
      assert.deepStrictEqual(entries(join(home, ".claude", "skills", "xrio")), ["file SKILL.md"])
    }).pipe(Effect.scoped))

  it.effect("names the file it left with the failure, when a link fails and the new file cannot be removed", () =>
    Effect.gen(function*() {
      const home = yield* folder
      const ran = yield* install(home, ["--tool", "claude"]).pipe(
        Effect.provideService(SkillPlacing, {
          open,
          readFile,
          link: () => Promise.reject(failure("EPERM")),
          rename,
          unlink: () => Promise.reject(failure("EACCES"))
        })
      )
      assert.strictEqual(ran.code, exitCodes.internal, ran.stderr)
      assert.strictEqual(ran.stdout, "")
      const skillFolder = join(home, ".claude", "skills", "xrio")
      // The file left, and no skill file: the line names it by its whole path.
      const left = entries(skillFolder)
      assert.lengthOf(left, 1)
      const name = /^file (\.SKILL\.md\.[0-9a-f]{12})$/u.exec(left[0] ?? "")?.[1] ?? ""
      assert.notStrictEqual(name, "")
      assert.include(ran.stderr, "could not be linked into place (EPERM): ")
      assert.isTrue(
        ran.stderr.endsWith(
          `; and ${printableLine(join(skillFolder, name))}, the file ${
            printableLine(join(skillFolder, "SKILL.md"))
          } was first written to, could not be removed (EACCES): remove it\n`
        ),
        ran.stderr
      )
    }).pipe(Effect.scoped))
})
