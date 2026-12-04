// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto"

/**
 * The browser's file inside each build's folder, as the packing tool lays
 * out an archive and `xrio browser update` unpacks it.
 */
export const buildExecutable = "chrome"

/** What the profile names: one file, or each build's in a browser directory, each as the system reads its path. */
export type Attachment =
  | { readonly _tag: "File"; readonly path: string }
  | { readonly _tag: "Builds"; readonly directory: string }

/** The build `xrio browser update` installed in the browser directory, which xrio runs by default. */
export interface Installed {
  readonly version: string
  /** Its executable, as the system reads its path. */
  readonly executablePath: string
}

/** What a browser directory holds of builds, as the system reads their paths. */
export interface Builds {
  /** The build xrio runs by default, if one is installed. */
  readonly installed?: Installed | undefined
  /**
   * Every other build's folder, one folder down, but those `xrio browser
   * update` is still installing, whose names start with a dot, with
   * whether a browser is at its top (`buildExecutable`).
   */
  readonly others: ReadonlyArray<{ readonly folder: string; readonly hasBrowser: boolean }>
}

/**
 * The characters an AppArmor path takes as a pattern or a variable, or that
 * end its quotes, each of which a backslash makes the character itself.
 */
const patternCharacters = /[*?[\]{}^\\"@]/gu

/**
 * The characters `xrio` escapes wherever it writes a path on one line: every
 * control character, the line and paragraph separators, and Unicode's format
 * characters (`Cf`), which show nothing of their own but change how what is
 * around them shows. AppArmor can name a path that holds one, by an escape,
 * but the administrator, who reads the path before running the commands as
 * root, would not see the path the profile names, so no profile is written
 * for it, and no such path is written in its comments.
 */
// oxlint-disable-next-line no-control-regex -- the control characters are what it finds.
const unreadable = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u

/**
 * `path` as AppArmor reads a path that names it alone: quoted, so that a
 * space or a comma stays in it, with each of its `patternCharacters`
 * escaped. Undefined for a path that holds an `unreadable` character.
 */
const quoted = (path: string): string | undefined =>
  unreadable.test(path) ? undefined : `"${path.replace(patternCharacters, (found) => `\\${found}`)}"`

/** The path an attachment is for: the file, or the browser directory. */
const pathOf = (attachment: Attachment) => attachment._tag === "File" ? attachment.path : attachment.directory

/**
 * The profile's name, which is also its file's in `/etc/apparmor.d`:
 * `xrio-browser-` and the first 12 hexadecimal digits of the SHA-256 of the
 * path it is for, so that the profile for one user's browser directory, or
 * one browser, does not replace another's, and the same path gives the same
 * name again, so that the command run again replaces its own profile.
 */
export const profileName = (attachment: Attachment): string =>
  `xrio-browser-${createHash("sha256").update(pathOf(attachment)).digest("hex").slice(0, 12)}`

/** Where an administrator installs the profile for `attachment`. */
export const profileFile = (attachment: Attachment): string => `/etc/apparmor.d/${profileName(attachment)}`

/**
 * The path the profile attaches to, as AppArmor reads it: the file itself,
 * or, for the builds of a browser directory, the browser of each folder one
 * level inside it, as `*` matches every name but crosses no `/`. That covers
 * each installed version and the folder `xrio browser update` starts a new
 * build in before it makes it current, and no folder deeper. Undefined for
 * a path `quoted` refuses.
 */
const attachmentPath = (attachment: Attachment): string | undefined => {
  if (attachment._tag === "File") return quoted(attachment.path)
  const directory = quoted(attachment.directory)
  return directory === undefined ? undefined : `${directory.slice(0, -1)}/*/${buildExecutable}"`
}

/** Whether the profile for `attachment` covers the browser at `executablePath`, as the system reads both paths. */
export const covers = (attachment: Attachment, executablePath: string): boolean => {
  if (attachment._tag === "File") return executablePath === attachment.path
  const inside = attachment.directory.endsWith("/") ? attachment.directory : `${attachment.directory}/`
  if (!executablePath.startsWith(inside)) return false
  const [folder, file, ...deeper] = executablePath.slice(inside.length).split("/")
  return folder !== undefined && folder !== "" && file === buildExecutable && deeper.length === 0
}

/**
 * Xrio Browser's AppArmor profile for `attachment`: user namespaces and
 * nothing else, unconfined otherwise, as Chrome's own packaged profile
 * allows Chrome, with the same place for the host's own additions.
 * Undefined for a path `quoted` refuses.
 */
export const profile = (attachment: Attachment): string | undefined => {
  const path = attachmentPath(attachment)
  const name = profileName(attachment)
  return path === undefined ? undefined : [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile ${name} ${path} flags=(unconfined) {`,
    "  userns,",
    "",
    "  # Site-specific additions and overrides. See local/README for details.",
    `  include if exists <local/${name}>`,
    "}"
  ].join("\n")
}

/** `text` as one word in a POSIX shell: in single quotes, each of its own written as `'\''`, so that quotes pair. */
const shellQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/** `path` named in a comment, quoted for a shell, or, holding an `unreadable` character, said to hold one. */
const named = (path: string, then: string) =>
  unreadable.test(path)
    ? "its path holds a control or format character, so xrio writes no profile for it"
    : `run xrio browser apparmor-profile --browser ${shellQuoted(path)} ${then}`

/**
 * What the profile for a browser directory does not cover, each named with
 * what to do: the build xrio runs now, where its browser is not
 * `buildExecutable` one folder down; any other build there with no browser
 * at its top, which an Engine started before an update may still run; and a
 * build a later `xrio browser update` would install from a release list that
 * names its browser elsewhere, which on a host that restricts user
 * namespaces it cannot install, since it starts each build before making it
 * current and the profile does not cover that build. With no apostrophe of
 * their own, as `why`.
 */
const notCovered = (attachment: Attachment, builds: Builds): ReadonlyArray<string> => {
  if (attachment._tag === "File") return []
  const { installed } = builds
  const now = installed === undefined || covers(attachment, installed.executablePath) ? [] : [
    `The build xrio runs now, ${installed.version}, is not covered, since its browser is not ${buildExecutable} `
    + `one folder down: ${named(installed.executablePath, "for a profile of its own")}.`
  ]
  const others = builds.others.filter(({ hasBrowser }) => !hasBrowser).map(({ folder }) =>
    `The build in ${
      unreadable.test(folder) ? "a folder whose path holds a control or format character" : shellQuoted(folder)
    } has no browser at ${buildExecutable} at its top, so this profile does not cover it either: if an Engine still `
    + "runs it, run xrio browser apparmor-profile with --browser naming its browser, for a profile of its own."
  )
  return [
    ...now,
    ...others,
    `A release list that names its browser anywhere but ${buildExecutable} at the top of its archive gives builds `
    + "this profile does not cover, so on a host that restricts user namespaces xrio browser update cannot install "
    + "one: it starts each build before making it current. For such a build, unpack its archive by hand where only "
    + "root can write, name its browser with --browser, and run this command again for a profile of that file."
  ]
}

/**
 * Why the profile is needed and what it gives, as comments before it: the
 * sandbox's need; that a profile gives user namespaces to whatever file is at
 * the path it names, so whoever can write that file, or replace any folder on
 * the way to it, can have them; and so where the browser sits is the
 * administrator's choice. With no apostrophe, so that a shell that reads no
 * comments, as an interactive zsh by default, opens no quote in them.
 */
const why = (attachment: Attachment, builds: Builds): ReadonlyArray<string> => [
  "The sandbox of Xrio Browser needs unprivileged user namespaces. A host that restricts them with AppArmor, as "
  + "Ubuntu 23.10 and later do, lets a program have them only where a profile allows it. This profile allows user "
  + "namespaces, and nothing else, to "
  + (attachment._tag === "File"
    ? "the file of this browser alone."
    : "the browser of each build in this browser directory, the folders xrio browser update installs builds in and "
      + "starts a new build in, one level down and no deeper."),
  ...notCovered(attachment, builds),
  "A profile gives user namespaces to whatever file is at the path it names, so any user who can write that file, "
  + "or rename or replace a folder on the way to it, can give them to a program of their own. To give them to no "
  + "such program, unpack the archive where only root can write the browser, its folder and every folder above "
  + "them, as in a new folder under /opt; name its browser with --browser, XRIO_BROWSER_PATH or browser in "
  + "xrio.yaml; run this command again for it; and update that browser yourself, since xrio browser update installs "
  + "only in the browser directory.",
  `An administrator installs the profile as ${profileFile(attachment)}, named for the path it is for so that it `
  + "replaces no profile for another, and loads it, with these two commands:"
]

/**
 * What `xrio browser apparmor-profile` writes for `attachment`, given what
 * the browser directory holds of builds, `builds`, for its profile: `why`, as
 * shell comments, then the two commands that install the profile and load
 * it. The whole runs as a script, and pasted into bash. Undefined for a path
 * `quoted` refuses.
 */
export const instructions = (attachment: Attachment, builds: Builds = { others: [] }): string | undefined => {
  const text = profile(attachment)
  const file = profileFile(attachment)
  return text === undefined ? undefined : [
    ...why(attachment, builds).map((paragraph) => `# ${paragraph}`),
    `sudo tee ${file} > /dev/null <<'EOF'`,
    text,
    "EOF",
    `sudo apparmor_parser -r ${file}`
  ].join("\n")
}

/**
 * Why no profile is written on `platform`, if none is: AppArmor is Linux's,
 * and on any other system the browser needs none.
 */
export const refusedOn = (platform: NodeJS.Platform): string | undefined =>
  platform === "linux" ? undefined : "AppArmor is Linux's: the browser needs no profile on this system"

/** Why no profile is written for a path `quoted` refuses, the browser's or the browser directory's. */
export const unreadablePath = (attachment: Attachment): string =>
  `${attachment._tag === "File" ? "The browser's path" : "The browser directory's path"} holds a control or format `
  + "character, and xrio writes no profile for it, since the path the administrator reads would not be the one it "
  + "names"
