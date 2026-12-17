#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import * as CompileCache from "./CompileCache.ts"
import * as StartupSnapshot from "./StartupSnapshot.ts"

// Where a startup snapshot is ready, the command starts from it instead, in this same process, and nothing below
// runs; where none is, this one runs as before and has one built for the next.
StartupSnapshot.start()
// Node compiles a module as it is imported, so the cache is turned on before the rest of `xrio` is: the reason the
// rest is imported here, and not above.
CompileCache.enable()
const { main } = await import("./Cli.ts")
main()
