// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The entry of the package's startup snapshot (`dist/snapshot.cjs`, built by
 * `scripts/SnapshotBundle.ts`): Node runs it once, as it builds the snapshot
 * on the user's machine (`StartupSnapshot`), and keeps the modules it loaded,
 * evaluated, in the snapshot, so that a command started from the snapshot
 * neither compiles nor evaluates them again. It loads the command line and
 * the commands that load none of the Engine's runtime, `search` first; any
 * other command's modules load as the command runs, as they do without a
 * snapshot. Nothing a module does as it loads may depend on the moment, the
 * process or its environment, since the snapshot keeps it as it was when it
 * was built: `test/SnapshotEntry.test.ts` holds that.
 *
 * Run without building a snapshot, as that test runs it, it only loads them.
 *
 * @module
 */
import { startupSnapshot } from "node:v8"
import { main } from "./Cli.ts"
import * as CompileCache from "./CompileCache.ts"
// oxlint-disable-next-line import/no-unassigned-import -- loaded for the snapshot to keep, evaluated.
import "./JobCommand.ts"
// oxlint-disable-next-line import/no-unassigned-import -- loaded for the snapshot to keep, evaluated.
import "./MapCommand.ts"
// oxlint-disable-next-line import/no-unassigned-import -- loaded for the snapshot to keep, evaluated.
import "./PlaybookCommand.ts"
// oxlint-disable-next-line import/no-unassigned-import -- loaded for the snapshot to keep, evaluated.
import "./SearchCommand.ts"

if (startupSnapshot.isBuildingSnapshot()) {
  startupSnapshot.setDeserializeMainFunction(() => {
    // As `main.ts` does: the modules a command loads as it runs, and its workers', use the cache.
    CompileCache.enable()
    main()
  })
}
