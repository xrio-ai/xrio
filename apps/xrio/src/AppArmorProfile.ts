// SPDX-License-Identifier: AGPL-3.0-only

/** The profile's name, and its file's in `/etc/apparmor.d`. */
export const profileName = "xrio-browser"

/** Where an administrator installs the profile. */
export const profileFile = `/etc/apparmor.d/${profileName}`

/**
 * The browser's file inside each build's folder, as the packing tool lays
 * out an archive and `xrio browser update` unpacks it.
 */
export const buildExecutable = "chrome"

/** What the profile names: one file, or each build's in a browser directory. */
export type Attachment =
  | { readonly _tag: "File"; readonly path: string }
  | { readonly _tag: "Builds"; readonly directory: string }

/**
 * The characters an AppArmor path takes as a pattern or a variable, or that
 * end its quotes, each of which a backslash makes the character itself.
 */
const patternCharacters = /[*?[\]{}^\\"@]/gu

/**
 * `path` as AppArmor reads a path that names it alone: quoted, so that a
 * space or a comma stays in it, with each of its `patternCharacters`
 * escaped. Undefined for a path no profile can name, one holding a
 * character below U+0020 or U+007F.
 */
const quoted = (path: string): string | undefined =>
  // oxlint-disable-next-line no-control-regex -- the characters a profile's text cannot hold.
  /[\u0000-\u001f\u007f]/u.test(path) ? undefined : `"${path.replace(patternCharacters, (found) => `\\${found}`)}"`

/**
 * The path the profile attaches to, as AppArmor reads it: the file itself,
 * or, for the builds of a browser directory, the browser of each folder one
 * level inside it, as `*` matches every name but crosses no `/`. That covers
 * each installed version and the folder `xrio browser update` starts a new
 * build in before it makes it current, and no folder deeper. Undefined where
 * the path cannot be named (`quoted`).
 */
const attachmentPath = (attachment: Attachment): string | undefined => {
  if (attachment._tag === "File") return quoted(attachment.path)
  const directory = quoted(attachment.directory)
  return directory === undefined ? undefined : `${directory.slice(0, -1)}/*/${buildExecutable}"`
}

/**
 * Xrio Browser's AppArmor profile for `attachment`: user namespaces and
 * nothing else, unconfined otherwise, as Chrome's own packaged profile
 * allows Chrome, with the same place for the host's own additions.
 * Undefined where the path cannot be named.
 */
export const profile = (attachment: Attachment): string | undefined => {
  const path = attachmentPath(attachment)
  return path === undefined ? undefined : [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile ${profileName} ${path} flags=(unconfined) {`,
    "  userns,",
    "",
    "  # Site-specific additions and overrides. See local/README for details.",
    `  include if exists <local/${profileName}>`,
    "}"
  ].join("\n")
}

/**
 * Why the profile is needed and what it gives, as comments before it: the
 * sandbox's need; that a profile naming a path in a folder its user can
 * write gives that user's programs user namespaces, whichever path it names,
 * since the user can put a file at any path there; and so where the browser
 * sits is the administrator's choice.
 */
const why = (attachment: Attachment): ReadonlyArray<string> => [
  "Xrio Browser's sandbox needs unprivileged user namespaces. A host that restricts them with AppArmor, as Ubuntu "
  + "23.10 and later do, lets a program have them only where a profile allows it. This profile allows user "
  + "namespaces, and nothing else, to "
  + (attachment._tag === "File"
    ? "this browser's file alone."
    : "the browser of each build in this browser directory, the folders xrio browser update installs builds in and "
      + "starts a new build in, one level down and no deeper."),
  "A profile that names a path in a folder a user can write gives user namespaces to whatever that user puts at "
  + "the path, so where the browser sits decides who gets them. To give them to no user's own files, unpack the "
  + "archive in a folder only root can write, name its browser with --browser, XRIO_BROWSER_PATH or browser in "
  + "xrio.yaml, run this command again for it, and update that browser yourself: xrio browser update installs "
  + "only in the browser directory.",
  "An administrator installs and loads the profile with these two commands:"
]

/**
 * What `xrio browser apparmor-profile` writes for `attachment`: `why`, as
 * shell comments, then the two commands that install the profile and load
 * it, which can be pasted into a shell as they are. Undefined where the
 * path cannot be named.
 */
export const instructions = (attachment: Attachment): string | undefined => {
  const text = profile(attachment)
  return text === undefined ? undefined : [
    ...why(attachment).map((paragraph) => `# ${paragraph}`),
    `sudo tee ${profileFile} > /dev/null <<'EOF'`,
    text,
    "EOF",
    `sudo apparmor_parser -r ${profileFile}`
  ].join("\n")
}
