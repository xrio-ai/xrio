// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path } from "effect"

/**
 * The browser at `executablePath` behind a script that adds `switches` to
 * every launch, in a directory removed with the scope. Not for Windows.
 */
export const browserWith = (executablePath: string, switches: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const wrapper = path.join(yield* fileSystem.makeTempDirectoryScoped(), "browser")
    const quoted = [executablePath, ...switches].map((word) => `'${word.replaceAll("'", "'\\''")}'`)
    yield* fileSystem.writeFileString(wrapper, `#!/bin/sh\nexec ${quoted.join(" ")} "$@"\n`)
    yield* fileSystem.chmod(wrapper, 0o755)
    return wrapper
  })
