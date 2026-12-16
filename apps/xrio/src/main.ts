#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import * as CompileCache from "./CompileCache.ts"

// Node compiles a module as it is imported, so the cache is turned on before the rest of `xrio` is: the reason the
// rest is imported here, and not above.
CompileCache.enable()
const { main } = await import("./Cli.ts")
main()
