// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"

/**
 * The programs Chromium on Linux runs for an address it hands to the
 * system: `xdg-settings` to ask which program handles the scheme, which an
 * address an administrator's allowlist names skips, then `xdg-email` for
 * `mailto:` and `xdg-open` for any other. Stand-ins of the
 * same names go first on the browser's `PATH`. Each records that it ran;
 * `xdg-settings` answers as a desktop with a handler for every scheme does,
 * so that nothing but the browser's own decision stops the hand-off.
 */
const programs = ["xdg-open", "xdg-email", "xdg-mime", "gio", "gnome-open", "kde-open", "kde-open5", "exo-open"]

/** Writes the stand-ins into `directory`, and returns the `PATH` that puts them first and the file they record to. */
export const standIns = Effect.fn("ProgramStandIns.standIns")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const calls = `${directory}/calls.log`
  yield* fileSystem.writeFileString(calls, "")
  const record = (name: string) => `echo "${name} $*" >> '${calls}'\n`
  const write = (name: string, body: string) =>
    fileSystem.writeFileString(`${directory}/${name}`, `#!/bin/sh\n${record(name)}${body}exit 0\n`).pipe(
      Effect.andThen(fileSystem.chmod(`${directory}/${name}`, 0o755))
    )
  yield* write("xdg-settings", `case "$1" in check) echo no ;; get) echo mail-reader.desktop ;; esac\n`)
  yield* Effect.forEach(programs, (name) => write(name, ""))
  return { path: `${directory}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, calls }
})
